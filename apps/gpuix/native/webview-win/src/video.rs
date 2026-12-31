//! A video in a reply (`src/transcript/videoPlayer.ts`) on Windows, and its thumbnail: the counterpart of `video.m`.
//! Windows' own media engine decodes and plays it. The window asks for its newest frame each time it may draw
//! ([`Shared::serial`]), and only while one can come; `<videosurface>` in the GPUIX fork (`videosurface.rs`) opens that
//! frame's texture on the window's own device and draws it in its scene, through the C functions at the end of `lib.rs`.
//! The engine has a device of its own on the same adapter, so nothing it does touches the one that draws the window.
//! (`MediaPlayer` hands over frames too, but its thread looks for the next one without pause, a whole core even at rest.)
//!
//! One thread owns the engines: commands, frames and the engines' events reach it as [`Order`]s.

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use windows::Win32::Foundation::{E_FAIL, E_INVALIDARG, GENERIC_WRITE, HANDLE, HMODULE, LUID, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory4, IDXGIKeyedMutex, IDXGIResource};
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize};
use windows::core::{BSTR, GUID, HRESULT, HSTRING, Interface, Result, implement};

use crate::emit;
use crate::policy::video_address;

const TICKS: f64 = 10_000_000.0;
/// The longest side of the frames: larger ones are scaled down by the player, as nothing shows them larger.
const LARGEST: u32 = 2560;
/// How often the controls hear where a playing video is.
const REPORT: Duration = Duration::from_millis(100);
/// How long a frame may take to come once a seek or the video ended.
const SETTLE: Duration = Duration::from_millis(500);

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A frame as the window's renderer takes it. `KybernVideoFrame` in `video.m`; `Frame` in `videosurface.rs`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Frame {
    serial: u64,
    /// The shared handle of a BGRA texture with a keyed mutex, taken and left at key 0.
    handle: *mut c_void,
    /// Names the texture; a handle may come back as another one's.
    texture: u64,
    width: f32,
    height: f32,
    turn: [f32; 4],
}
// SAFETY: the handle is a number to every thread.
unsafe impl Send for Frame {}

/// The engine's device, on the adapter that draws the window.
struct Device {
    adapter: i64,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    manager: IMFDXGIDeviceManager,
}

impl Device {
    /// On the adapter `luid`, or, until a window has told its own, on the first one, which GPUI takes too.
    fn new(luid: i64) -> Result<Self> {
        unsafe {
            let factory: IDXGIFactory4 = CreateDXGIFactory1()?;
            let adapter: IDXGIAdapter1 = match luid {
                0 => factory.EnumAdapters1(0)?,
                luid => factory.EnumAdapterByLuid(LUID { LowPart: luid as u32, HighPart: (luid >> 32) as i32 })?,
            };
            let on = adapter.GetDesc1()?.AdapterLuid;
            let make = |flags| -> Result<(ID3D11Device, ID3D11DeviceContext)> {
                let (mut device, mut context) = (None, None);
                D3D11CreateDevice(
                    &adapter,
                    D3D_DRIVER_TYPE_UNKNOWN,
                    HMODULE::default(),
                    flags,
                    Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1]),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )?;
                Ok((device.ok_or(E_FAIL)?, context.ok_or(E_FAIL)?))
            };
            // Without a video processor of its own the adapter still draws frames decoded in memory.
            let (device, context) = make(D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT)
                .or_else(|_| make(D3D11_CREATE_DEVICE_BGRA_SUPPORT))?;
            // The engine draws from threads of its own.
            let _ = device.cast::<ID3D11Multithread>()?.SetMultithreadProtected(true);
            let (mut token, mut manager) = (0, None);
            MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
            let manager = manager.ok_or(E_FAIL)?;
            manager.ResetDevice(&device, token)?;
            Ok(Device { adapter: ((on.HighPart as i64) << 32) | on.LowPart as i64, device, context, manager })
        }
    }
}

struct Slot {
    texture: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
    handle: HANDLE,
    id: u64,
}

/// The textures of one size: the one the engine draws into, and two that take turns being the newest, so the window never
/// waits for a frame that is still being drawn.
struct Frames {
    size: (u32, u32),
    target: ID3D11Texture2D,
    slots: [Slot; 2],
    newest: usize,
}

impl Frames {
    fn new(device: &ID3D11Device, size: (u32, u32)) -> Result<Self> {
        let texture = |shared: bool| -> Result<ID3D11Texture2D> {
            let mut texture = None;
            unsafe {
                device.CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Width: size.0,
                        Height: size.1,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                        Usage: D3D11_USAGE_DEFAULT,
                        BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                        CPUAccessFlags: 0,
                        MiscFlags: if shared { D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX.0 as u32 } else { 0 },
                    },
                    None,
                    Some(&mut texture),
                )?;
            }
            Ok(texture.ok_or(E_FAIL)?)
        };
        let slot = || -> Result<Slot> {
            static IDS: AtomicU64 = AtomicU64::new(1);
            let texture = texture(true)?;
            Ok(Slot {
                mutex: texture.cast()?,
                handle: unsafe { texture.cast::<IDXGIResource>()?.GetSharedHandle()? },
                id: IDS.fetch_add(1, Ordering::Relaxed),
                texture,
            })
        };
        Ok(Frames { size, target: texture(false)?, slots: [slot()?, slot()?], newest: 0 })
    }

    /// The engine's current frame, as the newest one.
    fn take(&mut self, engine: &IMFMediaEngine, context: &ID3D11DeviceContext, serial: u64) -> Result<Frame> {
        let (width, height) = self.size;
        let slot = &self.slots[1 - self.newest];
        unsafe {
            engine.TransferVideoFrame(&self.target, None, &RECT { left: 0, top: 0, right: width as i32, bottom: height as i32 }, None)?;
            // Only the window can hold it, for as long as one draw takes. A timeout is a positive code, so not `?`.
            let held = (Interface::vtable(&slot.mutex).AcquireSync)(Interface::as_raw(&slot.mutex), 0, 100);
            if held != HRESULT(0) {
                return Err(E_FAIL.into());
            }
            context.CopyResource(&slot.texture, &self.target);
            slot.mutex.ReleaseSync(0)?;
        }
        self.newest = 1 - self.newest;
        Ok(Frame {
            serial,
            handle: slot.handle.0,
            texture: slot.id,
            width: width as f32,
            height: height as f32,
            turn: [1.0, 0.0, 0.0, 1.0],
        })
    }
}

/// What the window reads, from its own thread.
pub struct Shared {
    id: String,
    generation: Value,
    /// The adapter that draws the window; 0 until it has asked for a frame.
    adapter: AtomicI64,
    /// A new frame can come: it plays, or was moved.
    live: AtomicBool,
    /// The window waits for an answer already.
    asked: AtomicBool,
    newest: Mutex<Option<Frame>>,
    serial: AtomicU64,
}

/// The adapter that drew the last video: the next one starts there.
static ADAPTER: AtomicI64 = AtomicI64::new(0);

impl Shared {
    fn new(id: &str, generation: Value) -> Self {
        Shared {
            id: id.to_owned(),
            generation,
            adapter: AtomicI64::new(0),
            live: AtomicBool::new(false),
            asked: AtomicBool::new(false),
            newest: Mutex::new(None),
            serial: AtomicU64::new(0),
        }
    }

    /// Another number for every frame. The window compares it each time it may draw, and that is what looks for the next frame.
    pub fn serial(&self) -> u64 {
        if self.live.load(Ordering::Acquire) && !self.asked.swap(true, Ordering::AcqRel) {
            send(Order::Frame(self.id.clone()));
        }
        self.serial.load(Ordering::Acquire)
    }

    pub fn newest(&self) -> Option<Frame> {
        *locked(&self.newest)
    }

    /// The window draws on this adapter.
    pub fn draws_on(&self, luid: i64) {
        if self.adapter.swap(luid, Ordering::AcqRel) != luid {
            ADAPTER.store(luid, Ordering::Release);
            send(Order::Adapter(self.id.clone()));
        }
    }
}

/// The engine's events come on its threads and may not call it back: they wait their turn like commands.
#[implement(IMFMediaEngineNotify)]
struct Notify {
    id: String,
    engine: u64,
}

impl IMFMediaEngineNotify_Impl for Notify_Impl {
    fn EventNotify(&self, event: u32, param: usize, _: u32) -> Result<()> {
        send(Order::Event { id: self.id.clone(), engine: self.engine, event: MF_MEDIA_ENGINE_EVENT(event as i32), param });
        Ok(())
    }
}

struct Engine {
    /// Tells its events from those of the engine before it.
    number: u64,
    engine: IMFMediaEngine,
    device: Device,
}
// SAFETY: the engine is free threaded; it moves to another thread only to shut down.
unsafe impl Send for Engine {}

impl Engine {
    /// A paused one for `url`.
    fn new(id: &str, url: &str) -> Result<Self> {
        static NUMBERS: AtomicU64 = AtomicU64::new(1);
        let number = NUMBERS.fetch_add(1, Ordering::Relaxed);
        // The adapter may be gone since it drew the last video.
        let device = Device::new(ADAPTER.load(Ordering::Acquire)).or_else(|_| Device::new(0))?;
        unsafe {
            let mut attributes = None;
            MFCreateAttributes(&mut attributes, 3)?;
            let attributes = attributes.ok_or(MF_E_NOT_INITIALIZED)?;
            let notify: IMFMediaEngineNotify = Notify { id: id.to_owned(), engine: number }.into();
            attributes.SetUnknown(&MF_MEDIA_ENGINE_CALLBACK, &notify)?;
            attributes.SetUnknown(&MF_MEDIA_ENGINE_DXGI_MANAGER, &device.manager)?;
            attributes.SetUINT32(&MF_MEDIA_ENGINE_VIDEO_OUTPUT_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM.0 as u32)?;
            let factory: IMFMediaEngineClassFactory = CoCreateInstance(&CLSID_MFMediaEngineClassFactory, None, CLSCTX_INPROC_SERVER)?;
            let engine = factory.CreateInstance(0, &attributes)?;
            engine.SetSource(&BSTR::from(url))?;
            Ok(Engine { number, engine, device })
        }
    }

    /// Shutting down waits for the pipeline: nothing else does.
    fn close(self) {
        std::thread::spawn(move || {
            let whole = self;
            let _ = unsafe { whole.engine.Shutdown() };
        });
    }
}

struct Video {
    url: String,
    shared: Arc<Shared>,
    engine: Engine,
    frames: Option<Frames>,
    /// Asked to play: until it does, it is waiting, not paused.
    wanted: bool,
    ended: bool,
    failed: Option<String>,
    /// Where a seek is on its way to, shown until it is there: the engine still says the old time meanwhile.
    seeking: Option<f64>,
    /// Frames may come until then though it doesn't play.
    settles: Option<Instant>,
}

impl Video {
    fn open(shared: Arc<Shared>, url: String) -> Result<Self> {
        if !video_address(&url) {
            return Err(E_INVALIDARG.into());
        }
        let engine = Engine::new(&shared.id, &url)?;
        Ok(Video { url, shared, engine, frames: None, wanted: false, ended: false, failed: None, seeking: None, settles: None })
    }

    /// `{op: "video", action: play | pause | mute {muted} | seek {time}}`.
    fn command(&mut self, command: &Map<String, Value>) -> Result<()> {
        let engine = self.engine.engine.clone();
        match command.get("action").and_then(Value::as_str).unwrap_or_default() {
            "play" => {
                if self.ended {
                    self.seek(0.0)?;
                }
                self.wanted = true;
                unsafe { engine.Play()? };
            }
            "pause" => {
                self.wanted = false;
                unsafe { engine.Pause()? };
            }
            "mute" => unsafe { engine.SetMuted(command.get("muted").and_then(Value::as_bool).unwrap_or(false))? },
            "seek" => self.seek(command.get("time").and_then(Value::as_f64).unwrap_or(0.0).max(0.0))?,
            _ => return Ok(()),
        }
        self.report();
        Ok(())
    }

    fn seek(&mut self, seconds: f64) -> Result<()> {
        self.ended = false;
        self.seeking = Some(seconds);
        unsafe { self.engine.engine.SetCurrentTime(seconds) }
    }

    fn event(&mut self, event: MF_MEDIA_ENGINE_EVENT, param: usize) {
        match event {
            MF_MEDIA_ENGINE_EVENT_ENDED => {
                self.ended = true;
                self.wanted = false;
                self.settles = Some(Instant::now() + SETTLE);
            }
            MF_MEDIA_ENGINE_EVENT_SEEKED => {
                self.seeking = None;
                self.settles = Some(Instant::now() + SETTLE);
            }
            MF_MEDIA_ENGINE_EVENT_ERROR => self.fail(match MF_MEDIA_ENGINE_ERR(param as i32) {
                MF_MEDIA_ENGINE_ERR_NETWORK => "The video stopped arriving.",
                _ => "Windows can’t play this video.",
            }),
            MF_MEDIA_ENGINE_EVENT_LOADEDMETADATA
            | MF_MEDIA_ENGINE_EVENT_DURATIONCHANGE
            | MF_MEDIA_ENGINE_EVENT_FORMATCHANGE
            | MF_MEDIA_ENGINE_EVENT_PLAYING
            | MF_MEDIA_ENGINE_EVENT_PAUSE
            | MF_MEDIA_ENGINE_EVENT_WAITING
            | MF_MEDIA_ENGINE_EVENT_CANPLAY => {}
            _ => return,
        }
        self.report();
    }

    fn fail(&mut self, message: &str) {
        self.failed = Some(message.to_owned());
        self.wanted = false;
        let _ = unsafe { self.engine.engine.Pause() };
    }

    fn size(&self) -> (u32, u32) {
        let (mut width, mut height) = (0, 0);
        let _ = unsafe { self.engine.engine.GetNativeVideoSize(Some(&mut width), Some(&mut height)) };
        (width, height)
    }

    /// Makes the engine's current frame the newest one, if it is another one.
    fn take(&mut self) {
        let engine = &self.engine.engine;
        let mut time = 0;
        // Not the wrapper: "no new frame" is a success to it.
        if unsafe { (Interface::vtable(engine).OnVideoStreamTick)(Interface::as_raw(engine), &mut time) } != HRESULT(0) {
            return;
        }
        let (width, height) = self.size();
        if width == 0 || height == 0 {
            return;
        }
        let largest = width.max(height);
        let fit = |side: u32| if largest > LARGEST { (side as u64 * LARGEST as u64 / largest as u64).max(1) as u32 } else { side };
        let size = (fit(width), fit(height));
        if self.frames.as_ref().is_none_or(|frames| frames.size != size) {
            match Frames::new(&self.engine.device.device, size) {
                Ok(made) => self.frames = Some(made),
                Err(error) => {
                    eprintln!("[kybern-webview] video: {error:?}");
                    self.fail("This computer’s graphics can’t show the video in Kybern.");
                    self.report();
                    return;
                }
            }
        }
        let serial = self.shared.serial.load(Ordering::Acquire) + 1;
        let Some(frames) = self.frames.as_mut() else { return };
        match frames.take(&self.engine.engine, &self.engine.device.context, serial) {
            Ok(frame) => {
                *locked(&self.shared.newest) = Some(frame);
                self.shared.serial.store(serial, Ordering::Release);
            }
            Err(error) => {
                eprintln!("[kybern-webview] video frame: {error:?}");
                // The driver restarted, or the adapter went away.
                if unsafe { self.engine.device.device.GetDeviceRemovedReason() }.is_err() {
                    self.reopen();
                }
            }
        }
    }

    /// Goes on where it was, on the adapter that draws the window now.
    fn reopen(&mut self) {
        let old = &self.engine.engine;
        let (at, muted) = (self.seeking.unwrap_or_else(|| unsafe { old.GetCurrentTime() }), unsafe { old.GetMuted() }.as_bool());
        match Engine::new(&self.shared.id, &self.url) {
            Ok(engine) => {
                std::mem::replace(&mut self.engine, engine).close();
                self.frames = None;
                let engine = &self.engine.engine;
                let _ = unsafe { engine.SetMuted(muted) };
                if self.wanted {
                    let _ = unsafe { engine.Play() };
                }
                let _ = self.seek(at);
            }
            Err(error) => {
                eprintln!("[kybern-webview] video: {error:?}");
                self.fail("This computer’s graphics can’t show the video in Kybern.");
            }
        }
        self.report();
    }

    /// What the controls show: sent when playback changes and ten times a second while it runs.
    fn report(&self) {
        let engine = &self.engine.engine;
        let known = |seconds: f64| if seconds.is_finite() { seconds.max(0.0) } else { 0.0 };
        let (width, height) = self.size();
        let state = if self.failed.is_some() {
            "failed"
        } else if self.ended {
            "ended"
        } else if !self.wanted {
            "paused"
        } else if unsafe { engine.GetReadyState() } >= MF_MEDIA_ENGINE_READY_HAVE_FUTURE_DATA.0 as u16
            && !unsafe { engine.IsSeeking() }.as_bool()
        {
            "playing"
        } else {
            "waiting"
        };
        emit(json!({"id": self.shared.id, "generation": self.shared.generation, "type": "video", "state": state,
            "time": self.seeking.unwrap_or_else(|| known(unsafe { engine.GetCurrentTime() })),
            "duration": known(unsafe { engine.GetDuration() }), "muted": unsafe { engine.GetMuted() }.as_bool(),
            "width": width, "height": height, "message": self.failed.clone().unwrap_or_default()}));
    }

    /// Whether the window has to look for frames.
    fn settle(&mut self) {
        if self.settles.is_some_and(|until| until < Instant::now()) {
            self.settles = None;
        }
        let live = self.failed.is_none() && (self.wanted || self.seeking.is_some() || self.settles.is_some());
        self.shared.live.store(live, Ordering::Release);
    }

    fn close(self) {
        self.shared.live.store(false, Ordering::Release);
        *locked(&self.shared.newest) = None;
        let _ = unsafe { self.engine.engine.Pause() };
        self.engine.close();
    }
}

enum Order {
    Open(Arc<Shared>, String),
    Command(String, Map<String, Value>),
    /// The window may draw one.
    Frame(String),
    /// The window draws on another adapter now.
    Adapter(String),
    Event {
        id: String,
        engine: u64,
        event: MF_MEDIA_ENGINE_EVENT,
        param: usize,
    },
    Close(String),
}

fn send(order: Order) {
    static ORDERS: OnceLock<mpsc::Sender<Order>> = OnceLock::new();
    let _ = ORDERS
        .get_or_init(|| {
            let (sender, orders) = mpsc::channel();
            let _ = std::thread::Builder::new().name("kybern-videos".into()).spawn(move || run(orders));
            sender
        })
        .send(order);
}

fn run(orders: mpsc::Receiver<Order>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let _ = MFStartup(MF_VERSION, 0);
    }
    let mut players: HashMap<String, Video> = HashMap::new();
    let mut told = Instant::now();
    loop {
        let order = if players.values().any(|video| video.wanted) {
            match orders.recv_timeout(REPORT.saturating_sub(told.elapsed())) {
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
                order => order.ok(),
            }
        } else {
            let Ok(order) = orders.recv() else { return };
            Some(order)
        };
        match order {
            Some(Order::Open(shared, url)) => match Video::open(shared.clone(), url) {
                Ok(video) => {
                    players.insert(shared.id.clone(), video);
                }
                Err(error) => emit(json!({"id": shared.id, "generation": shared.generation, "type": "failed", "message": error.message()})),
            },
            Some(Order::Command(id, command)) => {
                if let Some(video) = players.get_mut(&id) {
                    if let Err(error) = video.command(&command) {
                        eprintln!("[kybern-webview] video: {error:?}");
                    }
                    video.settle();
                }
            }
            Some(Order::Frame(id)) => {
                if let Some(video) = players.get_mut(&id) {
                    video.shared.asked.store(false, Ordering::Release);
                    video.take();
                    video.settle();
                }
            }
            Some(Order::Adapter(id)) => {
                if let Some(video) =
                    players.get_mut(&id).filter(|video| video.engine.device.adapter != video.shared.adapter.load(Ordering::Acquire))
                {
                    video.reopen();
                    video.settle();
                }
            }
            Some(Order::Event { id, engine, event, param }) => {
                if let Some(video) = players.get_mut(&id).filter(|video| video.engine.number == engine) {
                    video.event(event, param);
                    video.settle();
                }
            }
            Some(Order::Close(id)) => {
                if let Some(video) = players.remove(&id) {
                    video.close();
                }
            }
            None => {}
        }
        if told.elapsed() >= REPORT {
            told = Instant::now();
            players.values().filter(|video| video.wanted).for_each(Video::report);
        }
    }
}

/// By id. Filled before the player exists: the element that draws a video may come first.
static VIDEOS: Mutex<Option<HashMap<String, Arc<Shared>>>> = Mutex::new(None);

pub fn find(id: &str) -> Option<Arc<Shared>> {
    locked(&VIDEOS).as_ref()?.get(id).cloned()
}

/// Runs a command that is about a video; gives back one that is not.
pub fn command(command: Map<String, Value>) -> Option<Map<String, Value>> {
    let text = |key: &str| command.get(key).and_then(Value::as_str).unwrap_or("").to_owned();
    let (op, id) = (text("op"), text("id"));
    match op.as_str() {
        "videoCreate" => {
            let shared = Arc::new(Shared::new(&id, command.get("generation").cloned().unwrap_or(Value::Null)));
            locked(&VIDEOS).get_or_insert_default().insert(id, shared.clone());
            send(Order::Open(shared, text("url")));
        }
        "video" => send(Order::Command(id, command)),
        "destroy" => {
            if locked(&VIDEOS).as_mut().and_then(|videos| videos.remove(&id)).is_none() {
                return Some(command);
            }
            send(Order::Close(id));
        }
        _ => return Some(command),
    }
    None
}

/// One frame of a video as a JPEG at `path`, at most `width` wide, and its size and length: the reply's thumbnail. A frame a
/// little way in: many videos open on black. Waits for the file; call it on a thread of its own.
pub fn poster(url: &str, path: &Path, width: u32) -> std::result::Result<Value, String> {
    if !video_address(url) {
        return Err("Not a video address.".into());
    }
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let made = MFStartup(MF_VERSION, 0).and_then(|()| {
            let made = frame(url, path, width);
            let _ = MFShutdown();
            made
        });
        CoUninitialize();
        made.map_err(|error| error.message().to_string())
    }
}

const VIDEO: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;

unsafe fn frame(url: &str, path: &Path, width: u32) -> Result<Value> {
    unsafe {
        let mut attributes = None;
        MFCreateAttributes(&mut attributes, 1)?;
        let attributes = attributes.ok_or(MF_E_NOT_INITIALIZED)?;
        attributes.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1)?;
        let reader = MFCreateSourceReaderFromURL(&HSTRING::from(url), &attributes)?;
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        reader.SetStreamSelection(VIDEO, true)?;
        let native = reader.GetNativeMediaType(VIDEO, 0)?;
        let turned = native.GetUINT32(&MF_MT_VIDEO_ROTATION).unwrap_or(0);
        let rgb = MFCreateMediaType()?;
        rgb.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        rgb.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)?;
        reader.SetCurrentMediaType(VIDEO, None, &rgb)?;
        let length = reader.GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE.0 as u32, &MF_PD_DURATION).ok();
        let duration = length.and_then(|v| u64::try_from(&v).ok()).unwrap_or(0) as f64 / TICKS;
        let at = ((duration / 4.0).min(3.0) * TICKS) as i64;
        reader.SetCurrentPosition(&GUID::zeroed(), &PROPVARIANT::from(at))?;
        // The reader starts at the keyframe before `at`: read on until the frame itself, or the last one there is.
        let mut picked = None;
        loop {
            let (mut flags, mut time, mut sample) = (0u32, 0i64, None);
            reader.ReadSample(VIDEO, 0, None, Some(&mut flags), Some(&mut time), Some(&mut sample))?;
            if let Some(sample) = sample {
                picked = Some(sample);
                if time >= at {
                    break;
                }
            }
            if flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 | MF_SOURCE_READERF_ERROR.0) as u32 != 0 {
                break;
            }
        }
        let sample: IMFSample = picked.ok_or(MF_E_END_OF_STREAM)?;
        let format = reader.GetCurrentMediaType(VIDEO)?;
        let size = format.GetUINT64(&MF_MT_FRAME_SIZE)?;
        let (full_width, full_height) = ((size >> 32) as u32, size as u32);
        let stride = format.GetUINT32(&MF_MT_DEFAULT_STRIDE).map_or(full_width as i32 * 4, |s| s as i32);
        let row = stride.unsigned_abs() as usize;
        let buffer = sample.ConvertToContiguousBuffer()?;
        let (mut data, mut bytes) = (std::ptr::null_mut(), 0u32);
        buffer.Lock(&mut data, None, Some(&mut bytes))?;
        let whole = std::slice::from_raw_parts(data, bytes as usize);
        // A negative stride is a bottom-up picture.
        let upright: Vec<u8> =
            if stride < 0 { whole.chunks_exact(row).take(full_height as usize).rev().flatten().copied().collect() } else { whole.to_vec() };
        let _ = buffer.Unlock();
        if upright.len() < row * full_height as usize {
            return Err(MF_E_INVALIDMEDIATYPE.into());
        }

        let wic: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
        let bitmap = wic.CreateBitmapFromMemory(full_width, full_height, &GUID_WICPixelFormat32bppBGR, row as u32, &upright)?;
        // Codecs pad to whole blocks (1920 × 1088): only the part that is the picture.
        let (shown_width, shown_height) = display_size(&format).or_else(|| display_size(&native)).unwrap_or((full_width, full_height));
        let clipper = wic.CreateBitmapClipper()?;
        let (shown_width, shown_height) = (shown_width.min(full_width), shown_height.min(full_height));
        clipper.Initialize(&bitmap, &WICRect { X: 0, Y: 0, Width: shown_width as i32, Height: shown_height as i32 })?;
        let mut source: IWICBitmapSource = clipper.cast()?;
        // Filmed on a turned phone, and the processor did not turn it already.
        let turn = match turned {
            90 => WICBitmapTransformRotate90,
            180 => WICBitmapTransformRotate180,
            270 => WICBitmapTransformRotate270,
            _ => WICBitmapTransformRotate0,
        };
        if turn != WICBitmapTransformRotate0 && format.GetUINT32(&MF_MT_VIDEO_ROTATION).unwrap_or(0) == turned {
            let rotator = wic.CreateBitmapFlipRotator()?;
            // Rotating reads the source in columns: from memory, not through the clipper.
            let memory = wic.CreateBitmapFromSource(&source, WICBitmapCacheOnLoad)?;
            rotator.Initialize(&memory, turn)?;
            source = rotator.cast()?;
        }
        let (mut from_width, mut from_height) = (0, 0);
        source.GetSize(&mut from_width, &mut from_height)?;
        let to_width = width.clamp(1, from_width.max(1));
        let to_height = ((from_height as u64 * to_width as u64) / from_width.max(1) as u64).max(1) as u32;
        let scaler = wic.CreateBitmapScaler()?;
        scaler.Initialize(&source, to_width, to_height, WICBitmapInterpolationModeFant)?;

        let stream = wic.CreateStream()?;
        stream.InitializeFromFilename(&HSTRING::from(path), GENERIC_WRITE.0)?;
        let encoder = wic.CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())?;
        encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;
        let mut page = None;
        encoder.CreateNewFrame(&mut page, std::ptr::null_mut())?;
        let page = page.ok_or(MF_E_NOT_INITIALIZED)?;
        page.Initialize(None)?;
        page.SetSize(to_width, to_height)?;
        page.SetPixelFormat(&mut GUID_WICPixelFormat24bppBGR.clone())?;
        page.WriteSource(&scaler, std::ptr::null())?;
        page.Commit()?;
        encoder.Commit()?;
        Ok(json!({"width": to_width, "height": to_height, "duration": duration}))
    }
}

unsafe fn display_size(format: &IMFMediaType) -> Option<(u32, u32)> {
    let mut area = MFVideoArea::default();
    let bytes = unsafe { std::slice::from_raw_parts_mut((&raw mut area).cast::<u8>(), size_of::<MFVideoArea>()) };
    unsafe { format.GetBlob(&MF_MT_MINIMUM_DISPLAY_APERTURE, bytes, None) }.ok()?;
    (area.Area.cx > 0 && area.Area.cy > 0).then_some((area.Area.cx as u32, area.Area.cy as u32))
}

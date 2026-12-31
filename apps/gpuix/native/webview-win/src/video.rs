//! A video in a reply (`src/transcript/videoPlayer.ts`) on Windows, and its thumbnail: the counterpart of `video.m`.
//! Windows' own `MediaPlayer` decodes and plays it and hands over each frame (its frame server mode). The frames are
//! textures `<videosurface>` in the GPUIX fork (`videosurface.rs`) opens on the window's own device and draws in its scene;
//! the C functions at the end of `lib.rs` lead there. The player has a device of its own on the same adapter, so nothing
//! it does touches the one that draws the window.
//!
//! Commands run on one thread of their own, in order; the player's events come on its threads; [`emit`] takes them from any.

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, mpsc};

use serde_json::{Map, Value, json};
use windows::Foundation::{TimeSpan, TypedEventHandler, Uri};
use windows::Graphics::DirectX::Direct3D11::IDirect3DSurface;
use windows::Media::Core::MediaSource;
use windows::Media::Playback::{MediaPlaybackState, MediaPlayer};
use windows::System::Threading::{ThreadPoolTimer, TimerElapsedHandler};
use windows::Win32::Foundation::{E_FAIL, GENERIC_WRITE, HANDLE, HMODULE, LUID};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory4, IDXGIKeyedMutex, IDXGIResource, IDXGISurface};
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize};
use windows::Win32::System::WinRT::Direct3D11::CreateDirect3D11SurfaceFromDXGISurface;
use windows::core::{GUID, HRESULT, HSTRING, Interface, Result};

use crate::emit;
use crate::policy::video_address;

const TICKS: f64 = 10_000_000.0;
/// The longest side of the frames: larger ones are scaled down by the player, as nothing shows them larger.
const LARGEST: u32 = 2560;
const fn span(milliseconds: i64) -> TimeSpan {
    TimeSpan { Duration: milliseconds * 10_000 }
}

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

struct Slot {
    texture: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
    handle: HANDLE,
    id: u64,
}

/// The textures of one size on one adapter: the one the player draws into, and two that take turns being the newest, so
/// the window never waits for a frame that is still being drawn.
struct Frames {
    adapter: i64,
    size: (u32, u32),
    context: ID3D11DeviceContext,
    target: ID3D11Texture2D,
    surface: IDirect3DSurface,
    slots: [Slot; 2],
    newest: usize,
}
// SAFETY: the device is multithread protected, and the frames are only used under their lock.
unsafe impl Send for Frames {}

impl Frames {
    fn new(luid: i64, size: (u32, u32)) -> Result<Self> {
        unsafe {
            let factory: IDXGIFactory4 = CreateDXGIFactory1()?;
            let adapter: IDXGIAdapter1 = factory.EnumAdapterByLuid(LUID { LowPart: luid as u32, HighPart: (luid >> 32) as i32 })?;
            let (mut device, mut context) = (None, None);
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1]),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
            let (device, context): (ID3D11Device, ID3D11DeviceContext) = (device.ok_or(E_FAIL)?, context.ok_or(E_FAIL)?);
            // The player draws from its own threads.
            let _ = device.cast::<ID3D11Multithread>()?.SetMultithreadProtected(true);
            let texture = |shared: bool| -> Result<ID3D11Texture2D> {
                let mut texture = None;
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
                Ok(texture.ok_or(E_FAIL)?)
            };
            let slot = || -> Result<Slot> {
                static IDS: AtomicU64 = AtomicU64::new(1);
                let texture = texture(true)?;
                Ok(Slot {
                    mutex: texture.cast()?,
                    handle: texture.cast::<IDXGIResource>()?.GetSharedHandle()?,
                    id: IDS.fetch_add(1, Ordering::Relaxed),
                    texture,
                })
            };
            let target = texture(false)?;
            let surface = CreateDirect3D11SurfaceFromDXGISurface(&target.cast::<IDXGISurface>()?)?.cast()?;
            Ok(Frames { adapter: luid, size, context, target, surface, slots: [slot()?, slot()?], newest: 0 })
        }
    }

    /// The player's current frame, as the newest one.
    fn take(&mut self, player: &MediaPlayer, serial: u64) -> Result<Frame> {
        player.CopyFrameToVideoSurface(&self.surface)?;
        let next = 1 - self.newest;
        let slot = &self.slots[next];
        unsafe {
            // Only the window can hold it, for as long as one draw takes. A timeout is a positive code, so not `?`.
            let held = (Interface::vtable(&slot.mutex).AcquireSync)(Interface::as_raw(&slot.mutex), 0, 100);
            if held != HRESULT(0) {
                return Err(E_FAIL.into());
            }
            self.context.CopyResource(&slot.texture, &self.target);
            slot.mutex.ReleaseSync(0)?;
        }
        self.newest = next;
        Ok(Frame {
            serial,
            handle: slot.handle.0,
            texture: slot.id,
            width: self.size.0 as f32,
            height: self.size.1 as f32,
            turn: [1.0, 0.0, 0.0, 1.0],
        })
    }
}

/// What the player's threads, the commands and the window share.
pub struct Shared {
    id: String,
    generation: Value,
    /// Asked to play: until it does, it is waiting, not paused.
    wanted: AtomicBool,
    ended: AtomicBool,
    closed: AtomicBool,
    failed: Mutex<Option<String>>,
    /// Where a seek is on its way to, shown until it is there: the player still says the old time meanwhile.
    seeking: Mutex<Option<f64>>,
    reports: AtomicU64,
    /// The newest report sent.
    told: Mutex<u64>,
    /// The adapter that draws the window; 0 until the window has asked for a frame.
    adapter: AtomicI64,
    frames: Mutex<Option<Frames>>,
    newest: Mutex<Option<Frame>>,
    serial: AtomicU64,
}

impl Shared {
    fn new(id: &str, generation: Value) -> Self {
        Shared {
            id: id.to_owned(),
            generation,
            wanted: AtomicBool::new(false),
            ended: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            failed: Mutex::new(None),
            seeking: Mutex::new(None),
            reports: AtomicU64::new(0),
            told: Mutex::new(0),
            adapter: AtomicI64::new(0),
            frames: Mutex::new(None),
            newest: Mutex::new(None),
            serial: AtomicU64::new(0),
        }
    }

    /// A counter the window compares: another number for every frame.
    pub fn serial(&self) -> u64 {
        self.serial.load(Ordering::Acquire)
    }

    pub fn newest(&self) -> Option<Frame> {
        *locked(&self.newest)
    }

    /// The window draws on this adapter. The frame of a paused video is made again for a new one.
    pub fn draws_on(&self, luid: i64) {
        if self.adapter.swap(luid, Ordering::AcqRel) != luid {
            send(Order::Frame(self.id.clone()));
        }
    }

    /// Makes the player's current frame the newest one.
    fn take(&self, player: &MediaPlayer) {
        let adapter = self.adapter.load(Ordering::Acquire);
        if adapter == 0 || self.closed.load(Ordering::Acquire) {
            return;
        }
        let Ok(session) = player.PlaybackSession() else { return };
        let (width, height) = (session.NaturalVideoWidth().unwrap_or(0), session.NaturalVideoHeight().unwrap_or(0));
        if width == 0 || height == 0 {
            return;
        }
        let largest = width.max(height);
        let fit = |side: u32| if largest > LARGEST { (side as u64 * LARGEST as u64 / largest as u64).max(1) as u32 } else { side };
        let size = (fit(width), fit(height));
        let mut frames = locked(&self.frames);
        if frames.as_ref().is_none_or(|f| f.adapter != adapter || f.size != size) {
            match Frames::new(adapter, size) {
                Ok(made) => *frames = Some(made),
                Err(error) => {
                    eprintln!("[kybern-webview] video: {error:?}");
                    self.fail(player, "This computer’s graphics can’t show the video in Kybern.".into());
                    return;
                }
            }
        }
        let serial = self.serial.load(Ordering::Acquire) + 1;
        match frames.as_mut().map(|frames| frames.take(player, serial)) {
            Some(Ok(frame)) => {
                let mut newest = locked(&self.newest);
                // Closed meanwhile: nothing keeps it.
                if !self.closed.load(Ordering::Acquire) {
                    *newest = Some(frame);
                    self.serial.store(serial, Ordering::Release);
                }
            }
            Some(Err(error)) => {
                // The driver restarted or the adapter went away: the next frame gets new textures.
                eprintln!("[kybern-webview] video frame: {error:?}");
                *frames = None;
            }
            None => {}
        }
    }

    fn fail(&self, player: &MediaPlayer, message: String) {
        *locked(&self.failed) = Some(message);
        let _ = player.Pause();
        self.report(player);
    }

    /// What the controls show: sent when playback changes and ten times a second while it runs. From several threads: one that
    /// read the player before another did must not have the last word.
    fn report(&self, player: &MediaPlayer) {
        let turn = self.reports.fetch_add(1, Ordering::AcqRel) + 1;
        let Ok(session) = player.PlaybackSession() else { return };
        let seconds = |span: Result<TimeSpan>| span.map_or(0.0, |s| (s.Duration as f64 / TICKS).max(0.0));
        let failed = locked(&self.failed).clone();
        let state = if failed.is_some() {
            "failed"
        } else if self.ended.load(Ordering::Acquire) {
            "ended"
        } else if !self.wanted.load(Ordering::Acquire) {
            // The player goes on saying it plays for a moment after `Pause`.
            "paused"
        } else if session.PlaybackState() == Ok(MediaPlaybackState::Playing) {
            "playing"
        } else {
            "waiting"
        };
        let time = (*locked(&self.seeking)).unwrap_or_else(|| seconds(session.Position()));
        let report = json!({"id": self.id, "generation": self.generation, "type": "video", "state": state, "time": time,
            "duration": seconds(session.NaturalDuration()), "muted": player.IsMuted().unwrap_or(false),
            "width": session.NaturalVideoWidth().unwrap_or(0), "height": session.NaturalVideoHeight().unwrap_or(0),
            "message": failed.unwrap_or_default()});
        let mut told = locked(&self.told);
        if *told < turn {
            *told = turn;
            emit(report);
        }
    }
}

struct Video {
    player: MediaPlayer,
    timer: ThreadPoolTimer,
    shared: Arc<Shared>,
}

impl Video {
    /// A paused player for `url`.
    fn open(shared: Arc<Shared>, url: &str) -> Result<Self> {
        if !video_address(url) {
            return Err(windows::Win32::Foundation::E_INVALIDARG.into());
        }
        let player = MediaPlayer::new()?;
        // The media keys and Windows' own media panel stay with the person's music.
        player.CommandManager()?.SetIsEnabled(false)?;
        player.SetAutoPlay(false)?;
        player.SetIsVideoFrameServerEnabled(true)?;
        let on = shared.clone();
        player.VideoFrameAvailable(&TypedEventHandler::new(move |player: windows::core::Ref<MediaPlayer>, _| {
            player.as_ref().inspect(|player| on.take(player));
            Ok(())
        }))?;
        let on = shared.clone();
        player.MediaEnded(&TypedEventHandler::new(move |player: windows::core::Ref<MediaPlayer>, _| {
            on.ended.store(true, Ordering::Release);
            on.wanted.store(false, Ordering::Release);
            player.as_ref().inspect(|player| on.report(player));
            Ok(())
        }))?;
        let on = shared.clone();
        player.MediaFailed(&TypedEventHandler::new(
            move |player: windows::core::Ref<MediaPlayer>,
                  args: windows::core::Ref<windows::Media::Playback::MediaPlayerFailedEventArgs>| {
                let detail = args.as_ref().and_then(|a| a.ErrorMessage().ok()).map(|m| m.to_string()).filter(|m| !m.is_empty());
                player.as_ref().inspect(|player| on.fail(player, detail.unwrap_or_else(|| "Windows can’t play this video.".into())));
                Ok(())
            },
        ))?;
        let session = player.PlaybackSession()?;
        let (on, of) = (shared.clone(), player.clone());
        session.PlaybackStateChanged(&TypedEventHandler::new(move |_, _| {
            on.report(&of);
            Ok(())
        }))?;
        let (on, of) = (shared.clone(), player.clone());
        session.NaturalVideoSizeChanged(&TypedEventHandler::new(move |_, _| {
            on.report(&of);
            Ok(())
        }))?;
        let (on, of) = (shared.clone(), player.clone());
        session.SeekCompleted(&TypedEventHandler::new(move |_, _| {
            *locked(&on.seeking) = None;
            on.report(&of);
            Ok(())
        }))?;
        let (on, of) = (shared.clone(), player.clone());
        let timer = ThreadPoolTimer::CreatePeriodicTimer(
            &TimerElapsedHandler::new(move |_| {
                if of.PlaybackSession()?.PlaybackState()? == MediaPlaybackState::Playing {
                    on.report(&of);
                }
                Ok(())
            }),
            span(100),
        )?;
        player.SetSource(&MediaSource::CreateFromUri(&Uri::CreateUri(&HSTRING::from(url))?)?)?;
        Ok(Video { player, timer, shared })
    }

    /// `{op: "video", action: play | pause | mute {muted} | seek {time}}`.
    fn command(&self, command: &Map<String, Value>) -> Result<()> {
        let shared = &self.shared;
        let to = |seconds: f64| {
            shared.ended.store(false, Ordering::Release);
            *locked(&shared.seeking) = Some(seconds);
            self.player.PlaybackSession()?.SetPosition(TimeSpan { Duration: (seconds * TICKS) as i64 })
        };
        match command.get("action").and_then(Value::as_str).unwrap_or_default() {
            "play" => {
                if shared.ended.load(Ordering::Acquire) {
                    to(0.0)?;
                }
                shared.wanted.store(true, Ordering::Release);
                self.player.Play()?;
            }
            "pause" => {
                shared.wanted.store(false, Ordering::Release);
                self.player.Pause()?;
            }
            "mute" => self.player.SetIsMuted(command.get("muted").and_then(Value::as_bool).unwrap_or(false))?,
            "seek" => to(command.get("time").and_then(Value::as_f64).unwrap_or(0.0).max(0.0))?,
            _ => return Ok(()),
        }
        shared.report(&self.player);
        Ok(())
    }

    fn close(self) {
        self.shared.closed.store(true, Ordering::Release);
        let _ = self.timer.Cancel();
        let _ = self.player.Pause();
        // Closing waits for the pipeline: the next video does not.
        std::thread::spawn(move || {
            let _ = self.player.Close();
            *locked(&self.shared.newest) = None;
            *locked(&self.shared.frames) = None;
        });
    }
}

enum Order {
    Open(Arc<Shared>, String),
    Command(String, Map<String, Value>),
    /// The window draws on another adapter now.
    Frame(String),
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
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let mut players: HashMap<String, Video> = HashMap::new();
    for order in orders {
        match order {
            Order::Open(shared, url) => match Video::open(shared.clone(), &url) {
                Ok(video) => {
                    players.insert(shared.id.clone(), video);
                }
                Err(error) => emit(json!({"id": shared.id, "generation": shared.generation, "type": "failed", "message": error.message()})),
            },
            Order::Command(id, command) => {
                if let Some(Err(error)) = players.get(&id).map(|video| video.command(&command)) {
                    eprintln!("[kybern-webview] video: {error:?}");
                }
            }
            Order::Frame(id) => {
                if let Some(video) = players.get(&id) {
                    video.shared.take(&video.player);
                }
            }
            Order::Close(id) => {
                if let Some(video) = players.remove(&id) {
                    video.close();
                }
            }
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

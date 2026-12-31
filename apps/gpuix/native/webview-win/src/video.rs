//! A video in a reply (`src/transcript/videoPlayer.ts`): the Windows half of `webview.m`'s `videoCreate`, `video` and
//! `poster`. Windows' own `MediaPlayer` decodes and plays it; its frames are a composition surface on a sprite in the
//! document's `web` visual, so placing, clipping, occlusion and `destroy` are the ones web pages have. The player's events
//! come on its own threads; [`emit`] takes them from any.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};
use windows::Foundation::{Size, TimeSpan, TypedEventHandler, Uri};
use windows::Media::Core::MediaSource;
use windows::Media::Playback::{MediaPlaybackState, MediaPlayer, MediaPlayerSurface};
use windows::System::Threading::{ThreadPoolTimer, TimerElapsedHandler};
use windows::UI::Color;
use windows::UI::Composition::{CompositionStretch, Compositor, ContainerVisual, SpriteVisual};
use windows::Win32::Foundation::GENERIC_WRITE;
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize};
use windows::core::{GUID, HSTRING, Interface, Result};
use windows_numerics::Vector2;

use crate::emit;
use crate::policy::video_address;

const TICKS: f64 = 10_000_000.0;
const fn span(milliseconds: i64) -> TimeSpan {
    TimeSpan { Duration: milliseconds * 10_000 }
}

/// What the player's threads and the host share.
struct Shared {
    id: String,
    generation: Value,
    /// Asked to play: until it does, it is waiting, not paused.
    wanted: AtomicBool,
    ended: AtomicBool,
    placed: AtomicBool,
    failed: Mutex<Option<String>>,
    /// Where a seek is on its way to, shown until it is there: the player still says the old time meanwhile.
    seeking: Mutex<Option<f64>>,
    reports: AtomicU64,
    /// The newest report sent.
    told: Mutex<u64>,
}

impl Shared {
    /// What the controls show: sent when playback changes and ten times a second while it runs. From several threads: one that
    /// read the player before another did must not have the last word.
    fn report(&self, player: &MediaPlayer) {
        let turn = self.reports.fetch_add(1, Ordering::AcqRel) + 1;
        let Ok(session) = player.PlaybackSession() else { return };
        let seconds = |span: Result<TimeSpan>| span.map_or(0.0, |s| (s.Duration as f64 / TICKS).max(0.0));
        let failed = self.failed.lock().ok().and_then(|f| f.clone());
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
        let time = self.seeking.lock().ok().and_then(|s| *s).unwrap_or_else(|| seconds(session.Position()));
        let report = json!({"id": self.id, "generation": self.generation, "type": "video", "state": state, "time": time,
            "duration": seconds(session.NaturalDuration()), "muted": player.IsMuted().unwrap_or(false),
            "width": session.NaturalVideoWidth().unwrap_or(0), "height": session.NaturalVideoHeight().unwrap_or(0),
            "message": failed.unwrap_or_default()});
        if let Ok(mut told) = self.told.lock()
            && *told < turn
        {
            *told = turn;
            emit(report);
        }
    }
}

pub struct Video {
    player: MediaPlayer,
    surface: MediaPlayerSurface,
    picture: SpriteVisual,
    ground: SpriteVisual,
    size: (i32, i32),
    timer: ThreadPoolTimer,
    shared: Arc<Shared>,
}

impl Video {
    /// A paused player for `url`, its picture filling `web`.
    pub fn open(id: &str, generation: &Value, url: &str, compositor: &Compositor, web: &ContainerVisual) -> Result<Self> {
        if !video_address(url) {
            return Err(windows::Win32::Foundation::E_INVALIDARG.into());
        }
        let player = MediaPlayer::new()?;
        // The media keys and Windows' own media panel stay with the person's music.
        player.CommandManager()?.SetIsEnabled(false)?;
        player.SetAutoPlay(false)?;
        let shared = Arc::new(Shared {
            id: id.to_owned(),
            generation: generation.clone(),
            wanted: AtomicBool::new(false),
            ended: AtomicBool::new(false),
            placed: AtomicBool::new(false),
            failed: Mutex::new(None),
            seeking: Mutex::new(None),
            reports: AtomicU64::new(0),
            told: Mutex::new(0),
        });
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
                if let Ok(mut failed) = on.failed.lock() {
                    *failed = Some(detail.unwrap_or_else(|| "Windows can’t play this video.".into()));
                }
                player.as_ref().inspect(|player| on.report(player));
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
            if let Ok(mut seeking) = on.seeking.lock() {
                *seeking = None;
            }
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
        let surface = player.GetSurface(compositor)?;
        let brush = compositor.CreateSurfaceBrushWithSurface(&surface.CompositionSurface()?)?;
        brush.SetStretch(CompositionStretch::Uniform)?;
        let ground = compositor.CreateSpriteVisual()?;
        ground.SetBrush(&compositor.CreateColorBrushWithColor(Color { A: 255, R: 0, G: 0, B: 0 })?)?;
        let picture = compositor.CreateSpriteVisual()?;
        picture.SetBrush(&brush)?;
        // Beside each other: a visual's children are drawn over it.
        web.Children()?.InsertAtTop(&ground)?;
        web.Children()?.InsertAtTop(&picture)?;
        player.SetSource(&MediaSource::CreateFromUri(&Uri::CreateUri(&HSTRING::from(url))?)?)?;
        Ok(Video { player, surface, picture, ground, size: (0, 0), timer, shared })
    }

    /// `width` and `height` in device pixels: the surface is drawn at that size, so nothing is scaled twice.
    pub fn resize(&mut self, width: i32, height: i32) {
        if self.size == (width, height) || width <= 0 || height <= 0 {
            return;
        }
        let (w, h) = (width as f32, height as f32);
        let size = Vector2 { X: w, Y: h };
        let _ = self.ground.SetSize(size);
        if self.picture.SetSize(size).is_ok() && self.player.SetSurfaceSize(Size { Width: w, Height: h }).is_ok() {
            self.size = (width, height);
        }
    }

    pub fn placed(&self, placed: bool) {
        if self.shared.placed.swap(placed, Ordering::AcqRel) == placed || placed {
            return;
        }
        // Gone from the screen: it stops. Moving between the reply and the large player hides it only for a moment.
        let (shared, player) = (self.shared.clone(), self.player.clone());
        let _ = ThreadPoolTimer::CreateTimer(
            &TimerElapsedHandler::new(move |_| {
                if !shared.placed.load(Ordering::Acquire) && shared.wanted.swap(false, Ordering::AcqRel) {
                    player.Pause()?;
                    shared.report(&player);
                }
                Ok(())
            }),
            span(400),
        );
    }

    /// `{op: "video", action: play | pause | mute {muted} | seek {time}}`.
    pub fn command(&self, command: &Map<String, Value>) -> Result<()> {
        let shared = &self.shared;
        let to = |seconds: f64| {
            shared.ended.store(false, Ordering::Release);
            if let Ok(mut seeking) = shared.seeking.lock() {
                *seeking = Some(seconds);
            }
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

    pub fn close(self) {
        let _ = self.timer.Cancel();
        let _ = self.player.Pause();
        // Closing waits for the pipeline: not on the window's thread.
        let (player, surface) = (self.player, self.surface);
        std::thread::spawn(move || {
            let _ = surface.Close();
            let _ = player.Close();
        });
    }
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

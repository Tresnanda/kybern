//! Any picture as a project logo: a 128 px square PNG, whole (never cropped) and as large as it fits, that can be
//! read on a light background and, when it needs another version there, on a dark one.
//!
//! A black mark on transparency would vanish on a dark theme. Rather than put every logo in a box, the mark itself
//! is redrawn for that background: ink without a hue is turned over (black becomes white, and white parts inside it
//! become black), ink with a hue keeps it and only gets lighter or darker. Logos that can be read on both, such as
//! a mark on its own tile, stay as they are.
//!
//! Files come from repositories, so they are untrusted: SVGs are drawn here without external or embedded resources,
//! and every decode is bounded.

use std::io::Cursor;

use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};

use super::MAX_BYTES;
use crate::link_icon::{self, Ink};

/// Edge of a logo.
pub const EDGE: u32 = 128;
/// Edge a picture is worked on at, so what is left after trimming still fills `EDGE`.
const WORK_EDGE: u32 = 512;
/// Alpha below this is a shadow or a soft edge, not the logo.
const VISIBLE: u8 = 24;
/// The corner of a logo that fills its square, as a share of the edge: an app icon's.
const CORNER: f32 = 0.22;
/// Mean OKLab chroma from which ink counts as having a hue.
const HUED: f32 = 0.05;
/// Mean OKLab lightness hued ink is moved to: at least 3:1 on Kybern's dark and light surfaces.
const ON_DARK: f32 = 0.72;
const ON_LIGHT: f32 = 0.58;

/// How far a black tile is lifted off a dark background, and a white one lowered on a light one.
const TILE_ON_DARK: f32 = 0.36;
const TILE_ON_LIGHT: f32 = 0.14;

/// A logo ready to keep.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Logo {
    /// PNG for a light background.
    pub light: Vec<u8>,
    /// PNG for a dark background, when the first one can't be read there.
    pub dark: Option<Vec<u8>>,
}

/// A logo with what comparing it to others takes.
pub struct Derived {
    pub logo: Logo,
    pub light: RgbaImage,
    pub dark: RgbaImage,
    /// Long edge over short edge of what is visible.
    pub aspect: f32,
}

/// `None` for anything that isn't a picture Kybern reads, is too large, or shows nothing.
pub fn derive(bytes: &[u8]) -> Option<Derived> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let (light, dark) = if link_icon::is_svg(bytes) {
        let (light, dark) = link_icon::svg_variants(std::str::from_utf8(bytes).ok()?);
        let draw = |svg: &str| link_icon::rasterize_at(svg, WORK_EDGE, MAX_BYTES as usize);
        (draw(&light)?, dark.and_then(|dark| draw(&dark)))
    } else {
        (raster(bytes)?, None)
    };
    let (light, aspect) = square(&light)?;
    let dark = dark.and_then(|dark| square(&dark)).map_or_else(|| light.clone(), |(dark, _)| dark);
    let on_light = readable(&light, false)?;
    let on_dark = readable(&dark, true)?;
    let logo = Logo { light: png(&on_light)?, dark: if on_dark == on_light { None } else { Some(png(&on_dark)?) } };
    Some(Derived { logo, light: on_light, dark: on_dark, aspect })
}

/// A logo another part of Kybern derived, taken in again: re-encoded, so nothing but its pixels is kept.
pub fn accept(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() as u64 > MAX_BYTES || image::guess_format(bytes).ok()? != ImageFormat::Png {
        return None;
    }
    let image = raster(bytes)?;
    (image.dimensions() == (EDGE, EDGE)).then(|| png(&image)).flatten()
}

fn raster(bytes: &[u8]) -> Option<RgbaImage> {
    let image = crate::thumbnail::decode_logo(bytes).ok()?;
    let image = if image.width().max(image.height()) > WORK_EDGE {
        image.resize(WORK_EDGE, WORK_EDGE, image::imageops::FilterType::Triangle)
    } else {
        image
    };
    Some(image.to_rgba8())
}

fn png(image: &RgbaImage) -> Option<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(image.clone()).write_to(&mut out, ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

/// The visible part, centred in a square it fills, and its aspect.
fn square(image: &RgbaImage) -> Option<(RgbaImage, f32)> {
    let (mut left, mut top, mut right, mut bottom) = (u32::MAX, u32::MAX, 0, 0);
    for (x, y, pixel) in image.enumerate_pixels() {
        if pixel.0[3] >= VISIBLE {
            (left, top) = (left.min(x), top.min(y));
            (right, bottom) = (right.max(x + 1), bottom.max(y + 1));
        }
    }
    if left >= right || top >= bottom {
        return None;
    }
    let (width, height) = (right - left, bottom - top);
    let visible = image::imageops::crop_imm(image, left, top, width, height).to_image();
    let (long, short) = (width.max(height) as f32, width.min(height) as f32);
    let scale = EDGE as f32 / long;
    let fit = |edge: u32| ((edge as f32 * scale).round() as u32).clamp(1, EDGE);
    let resized = resize(&visible, fit(width), fit(height));
    let mut out = RgbaImage::new(EDGE, EDGE);
    let (dx, dy) = ((EDGE - resized.width()) / 2, (EDGE - resized.height()) / 2);
    image::imageops::replace(&mut out, &resized, i64::from(dx), i64::from(dy));
    if long / short < 1.03 && fills_its_square(&visible) {
        round(&mut out);
    }
    Some((out, long / short))
}

/// Resized with its alpha multiplied in, so the colour of invisible pixels never bleeds into the edge.
fn resize(image: &RgbaImage, width: u32, height: u32) -> RgbaImage {
    let mut premultiplied = image::Rgba32FImage::from_fn(image.width(), image.height(), |x, y| {
        let [r, g, b, a] = image.get_pixel(x, y).0.map(|c| f32::from(c) / 255.0);
        Rgba([r * a, g * a, b * a, a])
    });
    if (width, height) != image.dimensions() {
        premultiplied = image::imageops::resize(&premultiplied, width, height, image::imageops::FilterType::CatmullRom);
    }
    RgbaImage::from_fn(width, height, |x, y| {
        let [r, g, b, a] = premultiplied.get_pixel(x, y).0;
        if a <= 0.0 {
            return Rgba([0, 0, 0, 0]);
        }
        let byte = |c: f32| (c.clamp(0.0, 1.0) * 255.0).round() as u8;
        Rgba([byte(r / a), byte(g / a), byte(b / a), byte(a)])
    })
}

/// A picture that paints all four corners: an app icon before the system rounds it, or a photo.
fn fills_its_square(image: &RgbaImage) -> bool {
    let (right, bottom) = (image.width() - 1, image.height() - 1);
    [(0, 0), (right, 0), (0, bottom), (right, bottom)].iter().all(|(x, y)| image.get_pixel(*x, *y).0[3] >= 250)
}

fn round(image: &mut RgbaImage) {
    let edge = image.width() as f32;
    let radius = edge * CORNER;
    for (x, y, pixel) in image.enumerate_pixels_mut() {
        let (cx, cy) = (x as f32 + 0.5, y as f32 + 0.5);
        let (dx, dy) = ((radius - cx).max(cx - (edge - radius)).max(0.0), (radius - cy).max(cy - (edge - radius)).max(0.0));
        let inside = (radius - (dx * dx + dy * dy).sqrt() + 0.5).clamp(0.0, 1.0);
        pixel.0[3] = (f32::from(pixel.0[3]) * inside).round() as u8;
    }
}

/// The logo as it is when it can be read on that background, else redrawn for it. `None` when it is blank.
fn readable(image: &RgbaImage, dark_background: bool) -> Option<RgbaImage> {
    let tone = link_icon::tone(image)?;
    if tone.ink == if dark_background { Ink::Dark } else { Ink::Light } {
        return Some(redrawn(image, dark_background));
    }
    // A mark on a tile of the background's own colour reads, but floats: its shape is gone.
    let solid = image.pixels().filter(|p| p.0[3] >= 128).count() as f32 / (EDGE * EDGE) as f32;
    let melts = if dark_background { tone.luminance < 0.18 } else { tone.luminance > 0.6 };
    if tone.ink == Ink::Mixed && solid >= 0.6 && melts {
        let lift = |l: f32| if dark_background { l + TILE_ON_DARK * (1.0 - l).powi(3) } else { l - TILE_ON_LIGHT * l.powi(6) };
        return Some(relit(image, lift));
    }
    Some(image.clone())
}

fn redrawn(image: &RgbaImage, dark_background: bool) -> RgbaImage {
    let (mut weight, mut lightness, mut chroma) = (0.0, 0.0, 0.0);
    for pixel in image.pixels().filter(|p| p.0[3] > 0) {
        let alpha = f32::from(pixel.0[3]) / 255.0;
        let [l, a, b] = oklab(pixel.0);
        weight += alpha;
        lightness += alpha * l;
        chroma += alpha * a.hypot(b);
    }
    let shift = if dark_background { ON_DARK } else { ON_LIGHT } - lightness / weight;
    let hued = chroma / weight >= HUED;
    relit(image, |l| if hued { l + shift } else { 1.0 - l })
}

/// The same hues at another lightness.
fn relit(image: &RgbaImage, lightness: impl Fn(f32) -> f32) -> RgbaImage {
    let mut out = image.clone();
    for pixel in out.pixels_mut().filter(|p| p.0[3] > 0) {
        let [l, a, b] = oklab(pixel.0);
        let [r, g, b] = srgb(lightness(l).clamp(0.0, 1.0), a, b);
        pixel.0 = [r, g, b, pixel.0[3]];
    }
    out
}

fn oklab([r, g, b, _]: [u8; 4]) -> [f32; 3] {
    let linear = |c: u8| {
        let c = f32::from(c) / 255.0;
        if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    };
    let (r, g, b) = (linear(r), linear(g), linear(b));
    let l = (0.412_221_46 * r + 0.536_332_55 * g + 0.051_445_995 * b).cbrt();
    let m = (0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b).cbrt();
    let s = (0.088_302_46 * r + 0.281_718_85 * g + 0.629_978_7 * b).cbrt();
    [
        0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
        1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
    ]
}

/// Back to sRGB, with less chroma where the colour would not exist at that lightness.
fn srgb(l: f32, a: f32, b: f32) -> [u8; 3] {
    let at = |chroma: f32| {
        let (a, b) = (a * chroma, b * chroma);
        let x = (l + 0.396_337_78 * a + 0.215_803_76 * b).powi(3);
        let y = (l - 0.105_561_346 * a - 0.063_854_17 * b).powi(3);
        let z = (l - 0.089_484_18 * a - 1.291_485_5 * b).powi(3);
        [
            4.076_741_7 * x - 3.307_711_6 * y + 0.230_969_94 * z,
            -1.268_438 * x + 2.609_757_4 * y - 0.341_319_38 * z,
            -0.004_196_086_3 * x - 0.703_418_6 * y + 1.707_614_7 * z,
        ]
    };
    let exists = |rgb: &[f32; 3]| rgb.iter().all(|c| (-0.001..=1.001).contains(c));
    let mut rgb = at(1.0);
    if !exists(&rgb) {
        let (mut low, mut high) = (0.0, 1.0);
        for _ in 0..8 {
            let middle = (low + high) / 2.0;
            if exists(&at(middle)) { low = middle } else { high = middle }
        }
        rgb = at(low);
    }
    rgb.map(|c| {
        let c = c.clamp(0.0, 1.0);
        let c = if c <= 0.003_130_8 { c * 12.92 } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 };
        (c * 255.0).round() as u8
    })
}

/// Whether two logos are the same drawing for a person: the same picture on either background, at the size of a glyph.
pub fn looks_same(a: &Derived, b: &Derived) -> bool {
    near(&a.light, &b.light) || near(&a.dark, &b.dark)
}

fn near(a: &RgbaImage, b: &RgbaImage) -> bool {
    const SMALL: u32 = 16;
    let (a, b) = (resize(a, SMALL, SMALL), resize(b, SMALL, SMALL));
    let premultiplied = |p: &Rgba<u8>| {
        let alpha = f32::from(p.0[3]) / 255.0;
        [f32::from(p.0[0]) * alpha, f32::from(p.0[1]) * alpha, f32::from(p.0[2]) * alpha, f32::from(p.0[3])]
    };
    let sum: f32 = a
        .pixels()
        .zip(b.pixels())
        .map(|(a, b)| premultiplied(a).iter().zip(premultiplied(b)).map(|(a, b)| (a - b).abs()).sum::<f32>())
        .sum();
    sum / (SMALL * SMALL * 4) as f32 <= 10.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn svg(body: &str) -> Vec<u8> {
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">{body}</svg>"#).into_bytes()
    }

    fn middle(png: &[u8]) -> [u8; 4] {
        image::load_from_memory(png).unwrap().to_rgba8().get_pixel(EDGE / 2, EDGE / 2).0
    }

    #[test]
    fn ink_that_would_vanish_is_redrawn_and_a_mark_on_its_own_tile_keeps_both() {
        let black = derive(&svg(r##"<circle cx="50" cy="50" r="20" fill="#000"/>"##)).unwrap().logo;
        assert_eq!(middle(&black.light), [0, 0, 0, 255]);
        assert_eq!(middle(black.dark.as_ref().unwrap()), [255, 255, 255, 255]);
        let white = derive(&svg(r##"<circle cx="50" cy="50" r="20" fill="#fff"/>"##)).unwrap().logo;
        assert_eq!(middle(&white.light), [0, 0, 0, 255]);
        assert_eq!(middle(white.dark.as_ref().unwrap()), [255, 255, 255, 255]);
        // Navy stays blue: only its lightness moves.
        let navy = middle(derive(&svg(r##"<circle cx="50" cy="50" r="20" fill="#0a1a5c"/>"##)).unwrap().logo.dark.as_ref().unwrap());
        assert!(navy[2] > 200 && navy[2] > navy[0] + 60, "{navy:?}");
        // A mid blue reads on either background.
        assert_eq!(derive(&svg(r##"<circle cx="50" cy="50" r="40" fill="#2f7cf6"/>"##)).unwrap().logo.dark, None);
        // A white mark on a black tile keeps both; the tile only comes off the background.
        let tile =
            derive(&svg(r##"<rect width="100" height="100" rx="20" fill="#000"/><circle cx="50" cy="50" r="20" fill="#fff"/>"##)).unwrap();
        assert_eq!((tile.light.get_pixel(64, 8).0, tile.dark.get_pixel(64, 64).0), ([0, 0, 0, 255], [255, 255, 255, 255]));
        assert!((0x30..0x50).contains(&tile.dark.get_pixel(64, 8).0[0]), "{:?}", tile.dark.get_pixel(64, 8));
    }

    #[test]
    fn an_svg_that_adapts_is_drawn_as_it_wants_for_each_background() {
        let logo = derive(&svg(
            "<style>circle{fill:#b00020}@media (prefers-color-scheme: dark){circle{fill:#ffd0d8}}</style><circle cx=\"50\" cy=\"50\" r=\"30\"/>",
        ))
        .unwrap()
        .logo;
        assert_eq!(middle(&logo.light), [0xb0, 0x00, 0x20, 255]);
        assert_eq!(middle(logo.dark.as_ref().unwrap()), [0xff, 0xd0, 0xd8, 255]);
    }

    #[test]
    fn margins_go_and_nothing_is_cropped() {
        // A wide mark in the middle of a large empty box fills the width and keeps its shape.
        let wide = derive(&svg(r##"<rect x="30" y="45" width="40" height="20" fill="#2f7cf6"/>"##)).unwrap();
        assert!((wide.aspect - 2.0).abs() < 0.05, "{}", wide.aspect);
        let alpha = |x, y| wide.light.get_pixel(x, y).0[3];
        assert!(alpha(1, 64) > 200 && alpha(126, 64) > 200);
        assert_eq!((alpha(64, 20), alpha(64, 108)), (0, 0));
        // A picture that fills its square gets an app icon's corners.
        let tile = derive(&svg(r##"<rect width="100" height="100" fill="#2f7cf6"/>"##)).unwrap();
        assert_eq!((tile.light.get_pixel(0, 0).0[3], tile.light.get_pixel(64, 0).0[3]), (0, 255));
    }

    #[test]
    fn hostile_pictures_are_refused() {
        // Nested references that would draw 10^6 shapes, with and without a namespace prefix.
        for prefix in ["", "s:"] {
            let mut bomb = String::from(r##"<rect id="a0" width="1" height="1"/>"##);
            for level in 1..=6 {
                let uses = format!(r##"<{prefix}use href="#a{}" xlink:href="#a{}"/>"##, level - 1, level - 1).repeat(12);
                bomb.push_str(&format!(r#"<{prefix}g id="a{level}">{uses}</{prefix}g>"#));
            }
            let bomb = format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 9 9">{bomb}</svg>"#
            );
            assert!(derive(bomb.as_bytes()).is_none(), "{prefix}");
        }
        // Resources outside the file, or embedded in it, draw nothing.
        for href in ["file:///etc/passwd", "http://127.0.0.1:1/x.png", "data:image/png;base64,iVBORw0KGgo="] {
            assert!(derive(&svg(&format!(r#"<image href="{href}" width="100" height="100"/>"#))).is_none());
        }
        // A PNG header that claims 60000×60000 pixels, an empty file, text, and more than 2 MB.
        let mut huge = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\xea\x60\0\0\xea\x60\x08\x06\0\0\0".to_vec();
        huge.extend([0; 64]);
        for bytes in [huge, Vec::new(), b"<svg".to_vec(), b"hello".to_vec(), vec![b' '; MAX_BYTES as usize + 1]] {
            assert!(derive(&bytes).is_none());
        }
    }

    #[test]
    fn a_dark_and_a_light_version_of_one_mark_look_the_same() {
        let mark = |fill: &str| derive(&svg(&format!(r#"<path d="M50 10 90 90H10Z" fill="{fill}"/>"#))).unwrap();
        assert!(looks_same(&mark("#000"), &mark("#fff")));
        assert!(!looks_same(&mark("#2f7cf6"), &mark("#e5484d")));
        let other = derive(&svg(r##"<circle cx="50" cy="50" r="40" fill="#000"/>"##)).unwrap();
        assert!(!looks_same(&mark("#000"), &other));
    }
}

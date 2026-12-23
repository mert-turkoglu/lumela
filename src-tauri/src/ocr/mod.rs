//! On-device text recognition behind one interface, with a native engine per OS:
//! Windows.Media.Ocr, macOS Vision, tesseract on Linux.

use image::RgbaImage;
use serde::Serialize;

#[cfg(windows)]
mod windows;
#[cfg(target_os = "macos")]
mod macos;
// Also built for tests elsewhere, so tesseract can be tried on any OS (LUMELA_TEST_TESSERACT=1).
#[cfg(any(target_os = "linux", test))]
mod linux;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod tsv;
#[cfg_attr(not(windows), allow(dead_code))]
mod bands;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Word {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Line {
    pub text: String,
    pub words: Vec<Word>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct OcrResult {
    pub lines: Vec<Line>,
}

impl OcrResult {
    /// Multiplies every box by `factor` (used when the engine saw a resized image).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn scaled(mut self, factor: f32) -> Self {
        for w in self.lines.iter_mut().flat_map(|l| l.words.iter_mut()) {
            w.x *= factor;
            w.y *= factor;
            w.w *= factor;
            w.h *= factor;
        }
        self
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct OcrLanguage {
    pub tag: String,
    pub name: String,
}

pub trait OcrEngine {
    /// Recognises text; boxes are in `image` pixel coordinates.
    fn recognize(&self, image: &RgbaImage, language: Option<&str>) -> Result<OcrResult, String>;
    fn languages(&self) -> Result<Vec<OcrLanguage>, String>;
}

struct Unsupported;
impl OcrEngine for Unsupported {
    fn recognize(&self, _: &RgbaImage, _: Option<&str>) -> Result<OcrResult, String> {
        Err("Text recognition is not supported on this platform".into())
    }
    fn languages(&self) -> Result<Vec<OcrLanguage>, String> {
        Ok(vec![])
    }
}

/// The engine for the current platform.
pub fn engine() -> Box<dyn OcrEngine + Send> {
    #[cfg(windows)]
    return Box::new(windows::WindowsOcr);
    #[cfg(target_os = "macos")]
    return Box::new(macos::VisionOcr);
    #[cfg(target_os = "linux")]
    return Box::new(linux::Tesseract);
    #[allow(unreachable_code)]
    Box::new(Unsupported)
}

/// Engines that read small text much better when it is drawn larger. Vision copes on its own.
pub(crate) const UPSCALE_SMALL: bool = cfg!(not(target_os = "macos"));
/// Images up to this size (longest side) are doubled for those engines; past it the text is
/// usually large enough already, and the engine would take long on the bigger image.
const UPSCALE_MAX_SIDE: u32 = 1600;
/// Engines that skip some long runs without spaces entirely (#30); those runs are read again
/// in pieces.
pub(crate) const READ_MISSED_RUNS: bool = cfg!(windows);
/// Share of dark pixels from which light-on-dark text gets its own pass on the inverted image.
const DARK_SHARE: f32 = 0.15;

/// Text recognition as the app runs it: the platform engine, helped with what engines miss
/// most. Small images are enlarged on engines that need it, and when a good part of the image
/// is dark (dark themes, a dark sidebar), the inverted image is read too and the lines found
/// only there are added: some engines barely read light text on a dark background.
pub fn recognize(image: &RgbaImage, language: Option<&str>) -> Result<OcrResult, String> {
    let mut result = recognize_with(engine().as_ref(), image, language, UPSCALE_SMALL)?;
    if READ_MISSED_RUNS {
        bands::read_missed(engine().as_ref(), image, language, &mut result)?;
    }
    Ok(result)
}

/// The pass for long runs the engine skipped, for the platform tests.
#[cfg(test)]
pub(crate) fn read_missed(engine: &dyn OcrEngine, image: &RgbaImage, language: Option<&str>, found: &mut OcrResult) -> Result<(), String> {
    bands::read_missed(engine, image, language, found)
}

pub(crate) fn recognize_with(
    engine: &dyn OcrEngine,
    image: &RgbaImage,
    language: Option<&str>,
    upscale_small: bool,
) -> Result<OcrResult, String> {
    let factor = if upscale_small && image.width().max(image.height()) <= UPSCALE_MAX_SIDE { 2 } else { 1 };
    let big;
    let img = if factor > 1 {
        big = image::imageops::resize(
            image,
            image.width() * factor,
            image.height() * factor,
            image::imageops::FilterType::CatmullRom,
        );
        &big
    } else {
        image
    };
    let mut result = engine.recognize(img, language)?;
    if dark_share(img) >= DARK_SHARE {
        let mut inv = img.clone();
        image::imageops::invert(&mut inv);
        add_new_lines(&mut result, engine.recognize(&inv, language)?);
    }
    Ok(result.scaled(1.0 / factor as f32))
}

/// Share of pixels darker than mid grey, from a sample of the image.
fn dark_share(image: &RgbaImage) -> f32 {
    let (mut dark, mut total) = (0u32, 0u32);
    for p in image.pixels().step_by(7) {
        let [r, g, b, _] = p.0;
        let lum = 0.2126 * r as f32 + 0.7152 * g as f32 + 0.0722 * b as f32;
        total += 1;
        if lum < 110.0 {
            dark += 1;
        }
    }
    if total == 0 { 0.0 } else { dark as f32 / total as f32 }
}

fn overlaps(a: &Word, b: &Word) -> bool {
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/// Adds the lines of `extra` that no word of `base` overlaps, each after the last line of
/// `base` that starts above it, so lines stay in reading order for text that wraps.
fn add_new_lines(base: &mut OcrResult, extra: OcrResult) {
    let top = |l: &Line| l.words.iter().map(|w| w.y).fold(f32::MAX, f32::min);
    for line in extra.lines {
        let seen = line.words.iter().any(|w| base.lines.iter().flat_map(|l| &l.words).any(|b| overlaps(w, b)));
        if line.words.is_empty() || seen {
            continue;
        }
        let y = top(&line);
        let at = base.lines.iter().rposition(|l| top(l) <= y).map_or(0, |i| i + 1);
        base.lines.insert(at, line);
    }
}

/// tesseract, for trying it in tests on any OS.
#[cfg(test)]
pub(crate) fn tesseract() -> Box<dyn OcrEngine + Send> {
    Box::new(linux::Tesseract)
}

/// Downscales so the longest side is at most `max`; returns the image and the factor
/// to multiply boxes by to get back to the original size. Used by engines with an
/// input size limit (Windows.Media.Ocr).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn fit_for_engine(image: &RgbaImage, max: u32) -> (std::borrow::Cow<'_, RgbaImage>, f32) {
    let longest = image.width().max(image.height());
    if longest <= max {
        return (std::borrow::Cow::Borrowed(image), 1.0);
    }
    let s = max as f32 / longest as f32;
    let (w, h) = (((image.width() as f32) * s).round() as u32, ((image.height() as f32) * s).round() as u32);
    let small = image::imageops::resize(image, w.max(1), h.max(1), image::imageops::FilterType::Triangle);
    (std::borrow::Cow::Owned(small), 1.0 / s)
}

/// Splits a line box into word boxes proportionally to the characters (spaces included).
/// Used by engines that only report line boxes.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn split_words(text: &str, x: f32, y: f32, w: f32, h: f32) -> Vec<Word> {
    let total = text.chars().count().max(1) as f32;
    let mut out = Vec::new();
    let mut offset = 0usize;
    for part in text.split(' ') {
        let len = part.chars().count();
        if len > 0 {
            out.push(Word { text: part.to_string(), x: x + w * (offset as f32 / total), y, w: w * (len as f32 / total), h });
        }
        offset += len + 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_words_by_character_share() {
        let w = split_words("ab cd", 0.0, 0.0, 50.0, 10.0);
        assert_eq!(w.len(), 2);
        let r = |v: f32| v.round();
        assert_eq!((r(w[0].x), r(w[0].w)), (0.0, 20.0));
        assert_eq!((r(w[1].x), r(w[1].w)), (30.0, 20.0));
    }

    #[test]
    fn fit_keeps_small_images() {
        let img = RgbaImage::new(100, 50);
        let (out, f) = fit_for_engine(&img, 200);
        assert_eq!((out.width(), f), (100, 1.0));
    }

    #[test]
    fn fit_downscales_and_reports_factor() {
        let img = RgbaImage::new(4000, 1000);
        let (out, f) = fit_for_engine(&img, 2000);
        assert_eq!((out.width(), out.height()), (2000, 500));
        assert_eq!(f, 2.0);
    }

    fn word(text: &str, x: f32, y: f32) -> Word {
        Word { text: text.into(), x, y, w: 40.0, h: 10.0 }
    }
    fn line_of(words: Vec<Word>) -> Line {
        Line { text: words.iter().map(|w| w.text.clone()).collect::<Vec<_>>().join(" "), words }
    }

    #[test]
    fn lines_found_only_on_the_inverted_image_are_added_in_order() {
        let mut base = OcrResult { lines: vec![line_of(vec![word("top", 0.0, 0.0)]), line_of(vec![word("bottom", 0.0, 100.0)])] };
        let extra = OcrResult {
            lines: vec![
                line_of(vec![word("top-again", 5.0, 2.0)]),
                line_of(vec![word("middle", 300.0, 50.0)]),
            ],
        };
        add_new_lines(&mut base, extra);
        let texts: Vec<&str> = base.lines.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(texts, vec!["top", "middle", "bottom"]);
    }

    /// Records what it was given and answers with a fixed result.
    struct Fake {
        seen: std::sync::Mutex<Vec<(u32, u32, u8)>>,
    }
    impl OcrEngine for Fake {
        fn recognize(&self, image: &RgbaImage, _: Option<&str>) -> Result<OcrResult, String> {
            self.seen.lock().unwrap().push((image.width(), image.height(), image.get_pixel(0, 0).0[0]));
            Ok(OcrResult { lines: vec![line_of(vec![word("w", 20.0, 20.0)])] })
        }
        fn languages(&self) -> Result<Vec<OcrLanguage>, String> {
            Ok(vec![])
        }
    }

    #[test]
    fn small_images_are_enlarged_and_boxes_scaled_back() {
        let fake = Fake { seen: Default::default() };
        let light = RgbaImage::from_pixel(100, 50, image::Rgba([250, 250, 250, 255]));
        let r = recognize_with(&fake, &light, None, true).unwrap();
        assert_eq!(*fake.seen.lock().unwrap(), vec![(200, 100, 250)]);
        assert_eq!(r.lines[0].words[0], Word { text: "w".into(), x: 10.0, y: 10.0, w: 20.0, h: 5.0 });
        let big = RgbaImage::from_pixel(2000, 50, image::Rgba([250, 250, 250, 255]));
        recognize_with(&fake, &big, None, true).unwrap();
        recognize_with(&fake, &light, None, false).unwrap();
        assert_eq!(fake.seen.lock().unwrap()[1..], [(2000, 50, 250), (100, 50, 250)]);
    }

    #[test]
    fn dark_images_are_also_read_inverted() {
        let fake = Fake { seen: Default::default() };
        let dark = RgbaImage::from_pixel(100, 50, image::Rgba([30, 30, 30, 255]));
        recognize_with(&fake, &dark, None, false).unwrap();
        assert_eq!(*fake.seen.lock().unwrap(), vec![(100, 50, 30), (100, 50, 225)]);
    }

    #[test]
    fn scaled_multiplies_boxes() {
        let r = OcrResult {
            lines: vec![Line { text: "a".into(), words: vec![Word { text: "a".into(), x: 1.0, y: 2.0, w: 3.0, h: 4.0 }] }],
        }
        .scaled(2.0);
        assert_eq!(r.lines[0].words[0], Word { text: "a".into(), x: 2.0, y: 4.0, w: 6.0, h: 8.0 });
    }
}

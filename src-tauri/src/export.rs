//! Output: clipboard, file naming and saving.

use std::path::{Path, PathBuf};

use chrono::{DateTime, Local};
use image::RgbaImage;

pub fn copy_to_clipboard(image: &RgbaImage) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    cb.set_image(arboard::ImageData {
        width: image.width() as usize,
        height: image.height() as usize,
        bytes: std::borrow::Cow::Borrowed(image.as_raw()),
    })
    .map_err(|e| e.to_string())
}

pub fn read_clipboard() -> Result<RgbaImage, String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    let data = cb.get_image().map_err(|_| "There is no image on the clipboard".to_string())?;
    RgbaImage::from_raw(data.width as u32, data.height as u32, data.bytes.into_owned())
        .ok_or_else(|| "Could not read the clipboard image".to_string())
}

/// Lossless PNG optimisation (oxipng preset 2: good size win, fast enough for 4K).
/// Falls back to the input if optimisation fails or does not help.
pub fn compress_png(png: &[u8]) -> Vec<u8> {
    match oxipng::optimize_from_memory(png, &oxipng::Options::from_preset(2)) {
        Ok(out) if out.len() < png.len() => out,
        _ => png.to_vec(),
    }
}

/// Default quality for lossy formats (what JPEG always used before it could be chosen).
pub const DEFAULT_QUALITY: f32 = 92.0;

/// Quality from the `quality` header: 1–100, the default when missing or not a number.
pub fn parse_quality(s: Option<&str>) -> f32 {
    match s.and_then(|v| v.trim().parse::<f32>().ok()) {
        Some(q) if q.is_finite() => q.clamp(1.0, 100.0),
        _ => DEFAULT_QUALITY,
    }
}

/// The file extensions `save_bytes` writes; anything else becomes `png`.
pub fn safe_ext(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        _ => "png",
    }
}

/// Lossy WebP from RGBA pixels, for webviews that cannot encode WebP themselves
/// (WKWebView on macOS, WebKitGTK on Linux). `quality` is 1–100.
pub fn encode_webp(rgba: &[u8], width: u32, height: u32, quality: f32) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("empty image".into());
    }
    if rgba.len() as u64 != width as u64 * height as u64 * 4 {
        return Err("size mismatch".into());
    }
    // WebP is limited to 16383 pixels a side.
    if width > 16383 || height > 16383 {
        return Err("The image is too large for WebP (16383 pixels a side at most)".into());
    }
    let encoded = webp::Encoder::from_rgba(rgba, width, height).encode(quality.clamp(1.0, 100.0));
    Ok(encoded.to_vec())
}

pub fn default_save_dir() -> PathBuf {
    dirs::picture_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(std::env::temp_dir)
        .join("Lumela")
}

/// Expands `{date}` and `{time}` in a file name template and appends the extension.
pub fn file_name(template: &str, now: DateTime<Local>, ext: &str) -> String {
    let t = if template.trim().is_empty() { "Lumela {date} at {time}" } else { template };
    let name = t
        .replace("{date}", &now.format("%Y-%m-%d").to_string())
        .replace("{time}", &now.format("%H.%M.%S").to_string());
    let safe: String = name
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '-' } else { c })
        .collect();
    format!("{}.{}", safe.trim(), ext)
}

/// Returns `dir/name`, or `dir/stem (n).ext` if that file already exists.
pub fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("image");
    let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("png");
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}).{ext}")))
        .find(|c| !c.exists())
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use image::ImageEncoder;

    #[test]
    fn file_name_expands_template() {
        let now = Local.with_ymd_and_hms(2026, 11, 10, 9, 5, 7).unwrap();
        assert_eq!(file_name("Shot {date} {time}", now, "png"), "Shot 2026-11-10 09.05.07.png");
        assert_eq!(file_name("", now, "jpg"), "Lumela 2026-11-10 at 09.05.07.jpg");
        assert_eq!(file_name("a:b?", now, "png"), "a-b-.png");
    }

    #[test]
    fn compress_png_shrinks_and_keeps_pixels() {
        // A flat image saved without compression effort has lots of room to shrink.
        let img = image::RgbaImage::from_pixel(300, 200, image::Rgba([40, 120, 200, 255]));
        let mut raw = Vec::new();
        image::codecs::png::PngEncoder::new_with_quality(
            &mut raw,
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::NoFilter,
        )
        .write_image(img.as_raw(), 300, 200, image::ExtendedColorType::Rgba8)
        .unwrap();
        let out = compress_png(&raw);
        assert!(out.len() < raw.len(), "{} >= {}", out.len(), raw.len());
        let decoded = image::load_from_memory(&out).unwrap().to_rgba8();
        assert_eq!(decoded, img);
    }

    #[test]
    fn compress_png_returns_input_on_garbage() {
        assert_eq!(compress_png(b"not a png"), b"not a png".to_vec());
    }

    #[test]
    fn quality_header_is_clamped_with_a_default() {
        assert_eq!(parse_quality(None), 92.0);
        assert_eq!(parse_quality(Some("")), 92.0);
        assert_eq!(parse_quality(Some("abc")), 92.0);
        assert_eq!(parse_quality(Some("NaN")), 92.0);
        assert_eq!(parse_quality(Some("75")), 75.0);
        assert_eq!(parse_quality(Some(" 80 ")), 80.0);
        assert_eq!(parse_quality(Some("0")), 1.0);
        assert_eq!(parse_quality(Some("250")), 100.0);
    }

    #[test]
    fn only_known_extensions_are_written() {
        assert_eq!(safe_ext("png"), "png");
        assert_eq!(safe_ext("jpg"), "jpg");
        assert_eq!(safe_ext("JPEG"), "jpg");
        assert_eq!(safe_ext("webp"), "webp");
        assert_eq!(safe_ext("WebP"), "webp");
        assert_eq!(safe_ext("exe"), "png");
        assert_eq!(safe_ext("png/../x"), "png");
        assert_eq!(safe_ext(""), "png");
    }

    /// Noisy pixels, so the encoder has detail to trade for size.
    fn noisy(w: u32, h: u32) -> Vec<u8> {
        let mut seed = 1u32;
        (0..w * h * 4)
            .map(|i| {
                if i % 4 == 3 {
                    return 255;
                }
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                (seed >> 16) as u8
            })
            .collect()
    }

    #[test]
    fn encode_webp_writes_a_webp_that_decodes_at_the_same_size() {
        let (w, h) = (64, 40);
        let out = encode_webp(&noisy(w, h), w, h, 92.0).unwrap();
        assert_eq!(&out[0..4], b"RIFF");
        assert_eq!(&out[8..12], b"WEBP");
        let img = image::load_from_memory_with_format(&out, image::ImageFormat::WebP).unwrap();
        assert_eq!((img.width(), img.height()), (w, h));
    }

    #[test]
    fn encode_webp_quality_changes_the_size() {
        let (w, h) = (128, 128);
        let px = noisy(w, h);
        let low = encode_webp(&px, w, h, 50.0).unwrap().len();
        let high = encode_webp(&px, w, h, 100.0).unwrap().len();
        assert!(low < high, "quality 50 gave {low} bytes, 100 gave {high}");
    }

    #[test]
    fn encode_webp_keeps_flat_colours_close() {
        let px: Vec<u8> = [200u8, 40, 90, 255].repeat(32 * 32);
        let out = encode_webp(&px, 32, 32, 92.0).unwrap();
        let img = image::load_from_memory(&out).unwrap().to_rgba8();
        let p = img.get_pixel(16, 16).0;
        for (a, b) in p.iter().zip([200u8, 40, 90, 255]) {
            assert!(a.abs_diff(b) <= 6, "{p:?}");
        }
    }

    #[test]
    fn encode_webp_rejects_bad_input() {
        assert!(encode_webp(&[0; 15], 2, 2, 90.0).is_err());
        assert!(encode_webp(&[], 0, 0, 90.0).is_err());
        assert!(encode_webp(&vec![0; 4 * 16384], 16384, 1, 90.0).is_err());
    }

    #[test]
    fn unique_path_appends_counter() {
        let dir = std::env::temp_dir().join(format!("lml-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("x.png"), b"1").unwrap();
        std::fs::write(dir.join("x (1).png"), b"1").unwrap();
        assert_eq!(unique_path(&dir, "x.png"), dir.join("x (2).png"));
        assert_eq!(unique_path(&dir, "y.png"), dir.join("y.png"));
        std::fs::remove_dir_all(&dir).ok();
    }
}

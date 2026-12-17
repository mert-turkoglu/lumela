//! Pinned screenshots: small always-on-top windows showing a rendered result.

use std::collections::HashMap;

use image::RgbaImage;

/// Window labels of pins start with this; the capability for pin windows matches `pin-*`.
pub const LABEL_PREFIX: &str = "pin-";

pub fn label(n: u64) -> String {
    format!("{LABEL_PREFIX}{n}")
}

pub fn is_pin(label: &str) -> bool {
    label.strip_prefix(LABEL_PREFIX).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Pixels of the open pins, by window label.
#[derive(Default)]
pub struct Pins {
    images: HashMap<String, RgbaImage>,
    next: u64,
}

impl Pins {
    /// Stores an image under a new label and returns the label.
    pub fn add(&mut self, image: RgbaImage) -> String {
        self.next += 1;
        let l = label(self.next);
        self.images.insert(l.clone(), image);
        l
    }
    pub fn get(&self, label: &str) -> Option<&RgbaImage> {
        self.images.get(label)
    }
    pub fn remove(&mut self, label: &str) -> Option<RgbaImage> {
        self.images.remove(label)
    }
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.images.len()
    }
}

/// Smallest side of a pin window, in logical pixels.
pub const MIN_SIDE: f64 = 48.0;
/// A new pin takes at most this share of the monitor's logical size.
pub const MAX_SHARE: f64 = 0.4;

/// Initial logical size of a pin: the image at its natural size on a display with `scale`
/// (device pixels per logical pixel), shrunk to MAX_SHARE of the monitor, keeping the ratio.
pub fn initial_size(img_w: u32, img_h: u32, scale: f64, monitor_w: f64, monitor_h: f64) -> (f64, f64) {
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    let (w, h) = (img_w.max(1) as f64 / scale, img_h.max(1) as f64 / scale);
    let fit = (monitor_w * MAX_SHARE / w).min(monitor_h * MAX_SHARE / h).min(1.0);
    let fit = if fit.is_finite() && fit > 0.0 { fit } else { 1.0 };
    // Grow a very thin result towards MIN_SIDE on its short side so it can be grabbed, but not
    // past its own size or the monitor (the window's minimum size covers the rest).
    let grow = (MIN_SIDE / (w * fit).min(h * fit))
        .max(1.0)
        .min(1.0 / fit)
        .min((monitor_w / (w * fit)).min(monitor_h / (h * fit)).max(1.0));
    ((w * fit * grow).round(), (h * fit * grow).round())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_numbered_and_recognised() {
        assert_eq!(label(3), "pin-3");
        assert!(is_pin("pin-1") && is_pin("pin-42"));
        for l in ["main", "settings", "overlay", "pin-", "pin-x", "pin-1a", "xpin-1"] {
            assert!(!is_pin(l), "{l}");
        }
    }

    #[test]
    fn several_pins_are_kept_apart_and_removed() {
        let mut p = Pins::default();
        let a = p.add(RgbaImage::new(2, 2));
        let b = p.add(RgbaImage::new(3, 1));
        assert_ne!(a, b);
        assert_eq!(p.len(), 2);
        assert_eq!(p.get(&b).unwrap().dimensions(), (3, 1));
        assert!(p.remove(&a).is_some());
        assert!(p.get(&a).is_none() && p.remove(&a).is_none());
        // Labels are not reused after a pin closes.
        assert_eq!(p.add(RgbaImage::new(1, 1)), "pin-3");
    }

    #[test]
    fn a_small_image_opens_at_its_natural_size() {
        assert_eq!(initial_size(400, 300, 1.0, 1920.0, 1080.0), (400.0, 300.0));
        // On a 2× display 800 device pixels are 400 logical ones.
        assert_eq!(initial_size(800, 600, 2.0, 1512.0, 982.0), (400.0, 300.0));
    }

    #[test]
    fn a_large_image_is_shrunk_to_part_of_the_screen_keeping_its_ratio() {
        let (w, h) = initial_size(2880, 1800, 1.0, 1920.0, 1080.0);
        assert!(w <= 1920.0 * MAX_SHARE + 0.5 && h <= 1080.0 * MAX_SHARE + 0.5, "{w}×{h}");
        assert!(((w / h) - 1.6).abs() < 0.01, "{w}×{h}");
    }

    #[test]
    fn a_thin_image_is_made_taller_within_the_screen() {
        let (w, h) = initial_size(2000, 100, 1.0, 1920.0, 1080.0);
        assert_eq!((w, h), (960.0, 48.0));
        let (w, h) = initial_size(4000, 40, 1.0, 1920.0, 1080.0);
        assert!(w <= 1920.0 && h > 7.68 * 2.0, "{w}×{h}");
        // Tiny images are not blown up past their own size.
        assert_eq!(initial_size(20, 10, 1.0, 1920.0, 1080.0), (20.0, 10.0));
    }

    #[test]
    fn bad_scale_or_monitor_falls_back() {
        assert_eq!(initial_size(400, 300, 0.0, 1920.0, 1080.0), (400.0, 300.0));
        assert_eq!(initial_size(400, 300, f64::NAN, 0.0, 0.0), (400.0, 300.0));
    }
}

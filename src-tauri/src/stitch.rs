//! Stitches the frames of a scrolling capture into one tall image.
//!
//! Each frame is lined up with the one before it by finding the vertical scroll offset at which
//! their rows overlap. Rows that are identical in every frame at the top (sticky header) and at
//! the bottom (sticky footer) are kept once instead of being repeated.
//!
//! Matching works on small per-row "signatures" (average brightness of 32 column buckets), so a
//! blinking cursor or a hover effect does not break the alignment, and it stays fast for tall
//! frames. Frames are expected to have the same size; frames with another size are skipped.
//!
//! Known limits: content that repeats exactly (long blank areas, periodic patterns) can be
//! ambiguous, in which case the smallest scroll that fits is used. When two frames share no
//! recognisable overlap (scrolled further than one frame height) the new frame is appended as is.

use image::RgbaImage;

/// Tallest result in pixels. Taller captures are cut off so the editor canvas can still show them.
pub const MAX_HEIGHT: u32 = 32_000;

/// Columns are averaged into at most this many buckets per row when comparing rows.
const SIGNATURE_BUCKETS: usize = 32;
/// Largest accepted average brightness difference per bucket over the overlapping rows.
const TOLERANCE_PER_BUCKET: f64 = 2.0;
/// A larger scroll only replaces a smaller one if it fits better by more than this (per row).
const TIE_EPSILON: f64 = 1.0;

/// Stitches `frames` (top of the page first) into one image of at most [`MAX_HEIGHT`] rows.
#[allow(dead_code)] // until the scrolling capture flow uses it
pub fn stitch(frames: &[RgbaImage]) -> RgbaImage {
    stitch_with_max_height(frames, MAX_HEIGHT)
}

/// Like [`stitch`] with a custom height limit.
pub fn stitch_with_max_height(frames: &[RgbaImage], max_height: u32) -> RgbaImage {
    // The first frame with pixels sets the size. An empty frame (a window that was still
    // opening) must not hide the frames after it.
    let Some(first) = frames.iter().find(|f| f.width() > 0 && f.height() > 0) else {
        return frames.first().cloned().unwrap_or_else(|| RgbaImage::new(0, 0));
    };
    let (width, height) = first.dimensions();

    // Keep frames of the same size and drop frames equal to the previous one (the end of the
    // page, or a scroll that did not move anything).
    let mut usable: Vec<&RgbaImage> = Vec::new();
    for frame in frames {
        if frame.dimensions() != (width, height) {
            continue;
        }
        if usable.last().is_some_and(|last| last.as_raw() == frame.as_raw()) {
            continue;
        }
        usable.push(frame);
    }

    let w = width as usize;
    let h = height as usize;
    let row_len = w * 4;
    let max_rows = max_height as usize;

    let (mut header, mut footer) = sticky_rows(&usable, w, h);
    if (header + footer) * 4 > h * 3 {
        // Almost nothing scrolls: more likely identical backgrounds than real sticky bars.
        header = 0;
        footer = 0;
    }
    let region = h - header - footer;
    let min_overlap = (region / 8).max(4).min(region);

    let buckets = SIGNATURE_BUCKETS.min(w);
    let signatures: Vec<Vec<u16>> = usable
        .iter()
        .map(|frame| signatures(frame, header, region, buckets))
        .collect();

    let content_cap = if max_rows > footer { max_rows - footer } else { max_rows };
    let mut out: Vec<u8> = Vec::new();

    // Header and the whole scrolling part of the first frame.
    push_rows(&mut out, usable[0], 0, header + region, content_cap);
    for i in 1..usable.len() {
        let scroll = find_scroll(&signatures[i - 1], &signatures[i], region, buckets, min_overlap)
            .unwrap_or(region);
        // The first `region - scroll` rows repeat the previous frame; only the rest is new.
        push_rows(&mut out, usable[i], header + region - scroll, header + region, content_cap);
    }
    if footer > 0 && out.len() / row_len + footer <= max_rows {
        push_rows(&mut out, usable[usable.len() - 1], h - footer, h, max_rows);
    }

    let total = out.len() / row_len;
    RgbaImage::from_raw(width, total as u32, out).expect("buffer length matches dimensions")
}

/// Appends rows `from..to` of `frame` while the output stays within `cap` rows.
fn push_rows(out: &mut Vec<u8>, frame: &RgbaImage, from: usize, to: usize, cap: usize) {
    let row_len = frame.width() as usize * 4;
    let have = out.len() / row_len;
    let to = to.min(from + cap.saturating_sub(have));
    if to > from {
        out.extend_from_slice(&frame.as_raw()[from * row_len..to * row_len]);
    }
}

/// Rows at the top and at the bottom that are identical in every pair of neighbouring frames.
fn sticky_rows(frames: &[&RgbaImage], w: usize, h: usize) -> (usize, usize) {
    let row_len = w * 4;
    fn row(img: &RgbaImage, y: usize, row_len: usize) -> &[u8] {
        &img.as_raw()[y * row_len..(y + 1) * row_len]
    }
    let mut header = h;
    let mut footer = h;
    for pair in frames.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        let top = (0..h).take_while(|&y| row(a, y, row_len) == row(b, y, row_len)).count();
        let bottom = (0..h).take_while(|&y| row(a, h - 1 - y, row_len) == row(b, h - 1 - y, row_len)).count();
        header = header.min(top);
        footer = footer.min(bottom);
    }
    if frames.len() < 2 {
        return (0, 0);
    }
    (header, footer)
}

/// One signature per row of the scrolling region: the average brightness of each column bucket.
fn signatures(img: &RgbaImage, first_row: usize, rows: usize, buckets: usize) -> Vec<u16> {
    let w = img.width() as usize;
    let raw = img.as_raw();
    let mut out = Vec::with_capacity(rows * buckets);
    for y in first_row..first_row + rows {
        let row = &raw[y * w * 4..(y + 1) * w * 4];
        for b in 0..buckets {
            let (x0, x1) = (b * w / buckets, (b + 1) * w / buckets);
            let mut sum = 0u32;
            for px in row[x0 * 4..x1 * 4].as_chunks::<4>().0 {
                sum += (px[0] as u32 * 299 + px[1] as u32 * 587 + px[2] as u32 * 114) / 1000;
            }
            out.push((sum / (x1 - x0).max(1) as u32) as u16);
        }
    }
    out
}

/// How many rows `next` is scrolled down compared with `prev`: row `r` of `next` shows row
/// `r + scroll` of `prev`. `0` means nothing moved. `None` if no scroll matches well enough.
fn find_scroll(
    prev: &[u16],
    next: &[u16],
    region: usize,
    buckets: usize,
    min_overlap: usize,
) -> Option<usize> {
    let tolerance = buckets as f64 * TOLERANCE_PER_BUCKET;
    let mut best: Option<(usize, f64)> = None;
    'candidates: for scroll in 0..=region - min_overlap {
        let overlap = region - scroll;
        let limit = best.map_or(tolerance, |(_, score)| score - TIE_EPSILON);
        if limit < 0.0 {
            break; // already an exact match, nothing can fit better
        }
        let budget = limit * overlap as f64;
        let mut sum = 0u64;
        for r in 0..overlap {
            let a = &prev[(scroll + r) * buckets..(scroll + r + 1) * buckets];
            let b = &next[r * buckets..(r + 1) * buckets];
            sum += a.iter().zip(b).map(|(x, y)| x.abs_diff(*y) as u64).sum::<u64>();
            if sum as f64 > budget {
                continue 'candidates;
            }
        }
        best = Some((scroll, sum as f64 / overlap as f64));
    }
    best.map(|(scroll, _)| scroll)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    const W: u32 = 48;

    /// A page of `height` rows with pseudo random, distinct content.
    fn page(height: u32, seed: u64) -> RgbaImage {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut img = RgbaImage::new(W, height);
        for px in img.pixels_mut() {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let v = state.to_le_bytes();
            *px = Rgba([v[0], v[1], v[2], 255]);
        }
        img
    }

    fn rows(img: &RgbaImage, from: u32, count: u32) -> RgbaImage {
        image::imageops::crop_imm(img, 0, from, img.width(), count).to_image()
    }

    fn concat(parts: &[RgbaImage]) -> RgbaImage {
        let mut raw = Vec::new();
        let mut h = 0;
        for p in parts {
            raw.extend_from_slice(p.as_raw());
            h += p.height();
        }
        RgbaImage::from_raw(W, h, raw).unwrap()
    }

    fn same(a: &RgbaImage, b: &RgbaImage) -> bool {
        a.dimensions() == b.dimensions() && a.as_raw() == b.as_raw()
    }

    #[test]
    fn no_frames_gives_empty_image() {
        assert_eq!(stitch(&[]).dimensions(), (0, 0));
    }

    #[test]
    fn single_frame_is_returned_unchanged() {
        let f = page(60, 1);
        assert!(same(&stitch(std::slice::from_ref(&f)), &f));
    }

    #[test]
    fn two_overlapping_frames() {
        let p = page(160, 2);
        let out = stitch(&[rows(&p, 0, 100), rows(&p, 60, 100)]);
        assert!(same(&out, &p));
    }

    #[test]
    fn many_frames_with_different_scroll_amounts() {
        let p = page(460, 3);
        let starts = [0, 70, 120, 200, 280, 360];
        let frames: Vec<_> = starts.iter().map(|&y| rows(&p, y, 100)).collect();
        assert!(same(&stitch(&frames), &p));
    }

    #[test]
    fn sticky_header_and_footer_are_kept_once() {
        let content = page(400, 4);
        let header = page(12, 5);
        let footer = page(8, 6);
        let region = 80;
        let frame = |y: u32| concat(&[header.clone(), rows(&content, y, region), footer.clone()]);
        let frames = [frame(0), frame(50), frame(110), frame(170)];
        let out = stitch(&frames);
        let expected = concat(&[header.clone(), rows(&content, 0, 170 + region), footer.clone()]);
        assert!(same(&out, &expected));
    }

    #[test]
    fn identical_frames_at_the_end_add_nothing() {
        let p = page(200, 7);
        let last = rows(&p, 100, 100);
        let out = stitch(&[rows(&p, 0, 100), rows(&p, 60, 100), last.clone(), last.clone(), last]);
        assert!(same(&out, &p));
    }

    #[test]
    fn short_final_scroll_at_the_end_of_the_page() {
        let p = page(190, 8);
        // The last frame only moved 10 rows because the page ended.
        let out = stitch(&[rows(&p, 0, 100), rows(&p, 80, 100), rows(&p, 90, 100)]);
        assert!(same(&out, &p));
    }

    #[test]
    fn blank_stretches_do_not_break_alignment() {
        let mut p = page(290, 9);
        for y in 90..130 {
            for x in 0..W {
                p.put_pixel(x, y, Rgba([255, 255, 255, 255]));
            }
        }
        let out = stitch(&[rows(&p, 0, 100), rows(&p, 40, 100), rows(&p, 110, 100), rows(&p, 190, 100)]);
        assert!(same(&out, &p));
    }

    #[test]
    fn small_changes_inside_the_overlap_are_tolerated() {
        let p = page(160, 10);
        let mut second = rows(&p, 60, 100);
        second.put_pixel(3, 10, Rgba([0, 0, 0, 255])); // e.g. a blinking cursor
        let out = stitch(&[rows(&p, 0, 100), second]);
        assert_eq!(out.dimensions(), p.dimensions());
    }

    #[test]
    fn frames_without_overlap_are_appended() {
        let a = page(50, 11);
        let b = page(50, 12);
        let out = stitch(&[a.clone(), b.clone()]);
        assert!(same(&out, &concat(&[a, b])));
    }

    #[test]
    fn frames_of_another_size_are_skipped() {
        let p = page(160, 13);
        let odd = RgbaImage::new(W, 30);
        let out = stitch(&[rows(&p, 0, 100), odd, rows(&p, 60, 100)]);
        assert!(same(&out, &p));
    }

    #[test]
    fn result_is_cut_at_the_maximum_height() {
        let p = page(500, 14);
        let frames: Vec<_> = [0, 80, 160, 240, 320, 400].iter().map(|&y| rows(&p, y, 100)).collect();
        let out = stitch_with_max_height(&frames, 250);
        assert_eq!(out.height(), 250);
        assert!(same(&out, &rows(&p, 0, 250)));
    }

    // ---- inputs at the edges

    fn solid(width: u32, height: u32, v: u8) -> RgbaImage {
        RgbaImage::from_pixel(width, height, Rgba([v, v, v, 255]))
    }

    /// Adds `delta` (wrapping inside 0..=255 is avoided) to every colour channel.
    fn shifted(img: &RgbaImage, delta: i16) -> RgbaImage {
        let mut out = img.clone();
        for px in out.pixels_mut() {
            for c in 0..3 {
                px[c] = (px[c] as i16 + delta).clamp(0, 255) as u8;
            }
        }
        out
    }

    #[test]
    fn a_first_frame_without_pixels_is_returned_as_is() {
        let empty = RgbaImage::new(0, 0);
        assert_eq!(stitch(&[empty]).dimensions(), (0, 0));
        let flat = RgbaImage::new(W, 0);
        assert_eq!(stitch(&[flat]).dimensions(), (W, 0));
    }

    #[test]
    fn empty_frames_before_real_ones_are_skipped() {
        // A capture can produce an empty frame first (window still opening). It must not hide
        // the frames that follow.
        let p = page(160, 20);
        let out = stitch(&[RgbaImage::new(0, 0), rows(&p, 0, 100), rows(&p, 60, 100)]);
        assert!(same(&out, &p));
        let out = stitch(&[RgbaImage::new(W, 0), rows(&p, 0, 100), rows(&p, 60, 100)]);
        assert!(same(&out, &p));
    }

    #[test]
    fn only_identical_frames_give_one_frame() {
        let f = page(80, 21);
        assert!(same(&stitch(&[f.clone(), f.clone(), f.clone()]), &f));
    }

    #[test]
    fn a_repeated_frame_in_the_middle_adds_nothing() {
        let p = page(220, 22);
        let a = rows(&p, 0, 100);
        let b = rows(&p, 60, 100);
        let c = rows(&p, 120, 100);
        let out = stitch(&[a, b.clone(), b.clone(), c]);
        assert!(same(&out, &p));
    }

    #[test]
    fn frames_narrower_than_the_signature_buckets() {
        // Fewer columns than SIGNATURE_BUCKETS: one bucket per column.
        let full = page(160, 23);
        let p = image::imageops::crop_imm(&full, 0, 0, 5, 160).to_image();
        let part = |y| image::imageops::crop_imm(&p, 0, y, 5, 100).to_image();
        let out = stitch(&[part(0), part(60)]);
        assert!(same(&out, &p));
    }

    #[test]
    fn widths_that_do_not_divide_into_buckets() {
        let mut state = 0x1234_5678_u64;
        let mut p = RgbaImage::new(101, 170);
        for px in p.pixels_mut() {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let v = state.to_le_bytes();
            *px = Rgba([v[0], v[1], v[2], 255]);
        }
        let part = |y| image::imageops::crop_imm(&p, 0, y, 101, 100).to_image();
        assert!(same(&stitch(&[part(0), part(70)]), &p));
    }

    #[test]
    fn a_one_row_scroll_is_found() {
        let p = page(101, 24);
        assert!(same(&stitch(&[rows(&p, 0, 100), rows(&p, 1, 100)]), &p));
    }

    #[test]
    fn the_smallest_overlap_that_is_still_matched() {
        // region = 100, min_overlap = 100 / 8 = 12: a scroll of 88 still lines up.
        let p = page(188, 25);
        assert!(same(&stitch(&[rows(&p, 0, 100), rows(&p, 88, 100)]), &p));
    }

    #[test]
    fn an_overlap_below_the_minimum_is_appended() {
        // Scroll of 97 leaves 3 shared rows, below the 12 needed: the frame is added whole.
        let p = page(197, 26);
        let a = rows(&p, 0, 100);
        let b = rows(&p, 97, 100);
        let out = stitch(&[a.clone(), b.clone()]);
        assert!(same(&out, &concat(&[a, b])));
    }

    #[test]
    fn tiny_frames_still_stitch() {
        // Height 6: the minimum overlap of 4 rows is used.
        let p = page(8, 27);
        assert!(same(&stitch(&[rows(&p, 0, 6), rows(&p, 2, 6)]), &p));
    }

    #[test]
    fn a_sticky_header_alone() {
        let content = page(300, 28);
        let header = page(10, 29);
        let frame = |y: u32| concat(&[header.clone(), rows(&content, y, 90)]);
        let out = stitch(&[frame(0), frame(70), frame(140)]);
        assert!(same(&out, &concat(&[header.clone(), rows(&content, 0, 230)])));
    }

    #[test]
    fn a_sticky_footer_alone() {
        let content = page(300, 30);
        let footer = page(10, 31);
        let frame = |y: u32| concat(&[rows(&content, y, 90), footer.clone()]);
        let out = stitch(&[frame(0), frame(70), frame(140)]);
        assert!(same(&out, &concat(&[rows(&content, 0, 230), footer.clone()])));
    }

    #[test]
    fn a_footer_is_kept_when_the_height_limit_cuts_the_content() {
        let content = page(400, 32);
        let header = page(10, 33);
        let footer = page(10, 34);
        let frame = |y: u32| concat(&[header.clone(), rows(&content, y, 80), footer.clone()]);
        let frames = [frame(0), frame(60), frame(120), frame(180)];
        let out = stitch_with_max_height(&frames, 150);
        assert_eq!(out.height(), 150);
        assert!(same(&out, &concat(&[header.clone(), rows(&content, 0, 130), footer.clone()])));
    }

    #[test]
    fn a_limit_smaller_than_one_frame_cuts_the_first_frame() {
        let p = page(160, 35);
        let out = stitch_with_max_height(&[rows(&p, 0, 100), rows(&p, 60, 100)], 40);
        assert!(same(&out, &rows(&p, 0, 40)));
    }

    #[test]
    fn a_zero_limit_gives_an_empty_image_of_the_frame_width() {
        let p = page(160, 36);
        let out = stitch_with_max_height(&[rows(&p, 0, 100), rows(&p, 60, 100)], 0);
        assert_eq!(out.dimensions(), (W, 0));
    }

    #[test]
    fn the_default_limit_is_max_height() {
        // Enough tall, non-overlapping frames to pass 32 000 rows.
        let frames: Vec<_> = (0..70).map(|i| page(500, 100 + i)).collect();
        let out = stitch(&frames);
        assert_eq!(out.height(), MAX_HEIGHT);
        assert!(same(&rows(&out, 0, 500), &frames[0]));
    }

    #[test]
    fn mostly_identical_frames_are_not_taken_for_sticky_bars() {
        // Only 10 of 100 rows differ: header + footer would be 90 % of the frame, above the 75 %
        // guard, so nothing is treated as sticky and the frames line up as content.
        let bg = solid(W, 100, 240);
        let mut a = bg.clone();
        let mut b = bg.clone();
        let noise = page(10, 37);
        image::imageops::replace(&mut a, &noise, 0, 45);
        image::imageops::replace(&mut b, &noise, 0, 40);
        let out = stitch(&[a.clone(), b]);
        assert_eq!(out.width(), W);
        assert!(out.height() >= 100, "the first frame is always kept");
        assert!(same(&rows(&out, 0, 100), &a));
    }

    #[test]
    fn uniform_brightness_noise_is_tolerated() {
        // A frame re-encoded slightly brighter (±2 per channel) still lines up.
        let p = page(160, 38);
        let out = stitch(&[rows(&p, 0, 100), shifted(&rows(&p, 60, 100), 2)]);
        assert_eq!(out.dimensions(), (W, 160));
        assert!(same(&rows(&out, 0, 100), &rows(&p, 0, 100)));
    }

    #[test]
    fn a_large_change_in_the_overlap_is_not_aligned() {
        // Every pixel of the second frame is much brighter: no scroll fits, so it is appended.
        let p = page(160, 39);
        let a = rows(&p, 0, 100);
        let b = shifted(&rows(&p, 60, 100), 120);
        let out = stitch(&[a.clone(), b.clone()]);
        assert!(same(&out, &concat(&[a, b])));
    }

    #[test]
    fn alpha_does_not_affect_alignment() {
        let p = page(160, 40);
        let mut b = rows(&p, 60, 100);
        for px in b.pixels_mut() {
            px[3] = 128;
        }
        let out = stitch(&[rows(&p, 0, 100), b]);
        assert_eq!(out.height(), 160);
    }

    #[test]
    fn scrolling_back_up_does_not_panic() {
        // Not supported yet (the manual-scroll step will handle it): the frame is appended.
        let p = page(160, 41);
        let out = stitch(&[rows(&p, 60, 100), rows(&p, 0, 100)]);
        assert_eq!(out.width(), W);
        assert!(out.height() >= 100);
    }

    #[test]
    fn output_is_independent_of_frames_of_other_widths() {
        let p = page(160, 42);
        let wide = RgbaImage::new(W * 2, 100);
        let out = stitch(&[rows(&p, 0, 100), wide, rows(&p, 60, 100)]);
        assert!(same(&out, &p));
    }

    #[test]
    fn signatures_average_each_bucket() {
        // Two columns black, two columns white, two buckets: averages 0 and 255.
        let mut img = RgbaImage::new(4, 1);
        for x in 2..4 {
            img.put_pixel(x, 0, Rgba([255, 255, 255, 255]));
        }
        assert_eq!(signatures(&img, 0, 1, 2), vec![0, 255]);
    }

    #[test]
    fn signatures_weigh_green_more_than_red_and_blue() {
        let mut img = RgbaImage::new(3, 1);
        img.put_pixel(0, 0, Rgba([255, 0, 0, 255]));
        img.put_pixel(1, 0, Rgba([0, 255, 0, 255]));
        img.put_pixel(2, 0, Rgba([0, 0, 255, 255]));
        let s = signatures(&img, 0, 1, 3);
        assert!(s[1] > s[0] && s[0] > s[2], "{s:?}");
    }

    #[test]
    fn find_scroll_prefers_the_smallest_exact_match() {
        // A repeating pattern matches at 0 and at its period; the smaller scroll wins.
        let buckets = 1;
        let prev: Vec<u16> = (0..20).map(|i| (i % 5) as u16 * 40).collect();
        assert_eq!(find_scroll(&prev, &prev, 20, buckets, 4), Some(0));
    }

    #[test]
    fn find_scroll_returns_none_without_a_match() {
        let prev: Vec<u16> = (0..20).map(|i| i as u16 * 10).collect();
        let next: Vec<u16> = (0..20).map(|i| 1000 + i as u16 * 7).collect();
        assert_eq!(find_scroll(&prev, &next, 20, 1, 4), None);
    }

    #[test]
    fn sticky_rows_needs_two_frames() {
        let f = page(20, 43);
        assert_eq!(sticky_rows(&[&f], W as usize, 20), (0, 0));
    }
}

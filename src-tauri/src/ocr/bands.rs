//! A second chance for text the engine returned nothing for.
//!
//! Windows.Media.Ocr reads no text at all for some long runs without spaces, such as
//! `ANTHROPIC_API_KEY=sk-ant-api03-…` in a `.env` file (#30), even cut out on its own. Shorter
//! runs read fine. So: find the runs of ink that no recognised word covers, cut each into
//! pieces of a few characters at the gaps between glyphs, read the pieces one by one and join
//! what they say back into one word.
//!
//! Other runs it reads only in part: `SECRET_KEY=not-a-real-secret-42` came back as "rea I—sec
//! ret—42", without the label that says it is a secret. Those are read again whole.

use image::{Rgba, RgbaImage};

use super::{Line, OcrEngine, OcrResult, Word};

/// A piece is at most this many times the text height wide (about 12–20 characters).
const PIECE_HEIGHTS: f32 = 9.0;
/// A last piece narrower than this many text heights is too little for the engine to read.
const MIN_PIECE_HEIGHTS: f32 = 2.5;
/// Gaps at least this share of the text height split a band into runs (words).
const WORD_GAP: f32 = 0.45;
/// Runs narrower than this many text heights are left alone: short words the engine skipped
/// are rarely secrets, and reading them costs a call each.
const MIN_RUN_HEIGHTS: f32 = 6.0;
/// A run some words do cover is read again when a stretch of it at least this many text heights
/// wide (about four characters) is under none of them.
const MIN_GAP_HEIGHTS: f32 = 2.5;
/// Upper bound on the extra engine calls for one image.
const MAX_PIECES: usize = 160;
/// Bands outside this height are not text (rules, borders, pictures).
const MIN_BAND: u32 = 6;
const MAX_BAND: u32 = 120;
/// Pieces are enlarged so their text is about this tall: engines that need the main pass's
/// upscaling need it here too.
const PIECE_TEXT_HEIGHT: f32 = 40.0;
/// How a piece is shown to the engine, as (text height, margin in text heights), until one gives text.
/// Which piece Windows reads as nothing changes with size and margin, without a pattern that says which
/// is best.
const ATTEMPTS: [(f32, f32); 3] = [(PIECE_TEXT_HEIGHT, 0.5), (28.0, 1.5), (60.0, 0.5)];

fn lum(p: &Rgba<u8>) -> f32 {
    0.2126 * p.0[0] as f32 + 0.7152 * p.0[1] as f32 + 0.0722 * p.0[2] as f32
}

/// The most common luminance in a sample of the image, taken as its background.
fn background(img: &RgbaImage) -> f32 {
    let mut hist = [0u32; 32];
    for p in img.pixels().step_by(5) {
        hist[(lum(p) as usize / 8).min(31)] += 1;
    }
    let (i, _) = hist.iter().enumerate().max_by_key(|(_, n)| **n).unwrap();
    i as f32 * 8.0 + 4.0
}

/// Pixel by pixel: does it stand out from the background?
fn ink_map(img: &RgbaImage, bg: f32) -> Vec<bool> {
    img.pixels().map(|p| (lum(p) - bg).abs() > 60.0).collect()
}

/// Horizontal bands of rows that hold ink: (top, bottom exclusive).
pub(crate) fn text_bands(ink: &[bool], w: u32, h: u32) -> Vec<(u32, u32)> {
    let row = |y: u32| &ink[(y * w) as usize..((y + 1) * w) as usize];
    let mut streaks: Vec<(u32, u32)> = Vec::new();
    let mut start = None;
    for y in 0..=h {
        let on = y < h && row(y).iter().filter(|b| **b).count() >= 2;
        match (on, start) {
            (true, None) => start = Some(y),
            (false, Some(s)) => {
                streaks.push((s, y));
                start = None;
            }
            _ => {}
        }
    }
    // In small text a blank row separates "_" from the letters. Without it, SECRET_KEY=value is two runs.
    // A longer line there is an underline or a border, not a character.
    let underscores = |s: (u32, u32), th: u32| {
        let longest = (s.0..s.1).flat_map(|y| row(y).split(|b| !b).map(|r| r.len())).max().unwrap_or(0);
        s.1 - s.0 <= (th / 5).max(1) && longest as u32 <= th * 2
    };
    let mut bands: Vec<(u32, u32)> = Vec::new();
    for s in streaks {
        if let Some(b) = bands.last_mut() {
            let th = b.1 - b.0;
            if s.0 - b.1 <= (th / 5).max(1) && underscores(s, th) {
                b.1 = s.1;
                continue;
            }
        }
        if (MIN_BAND..=MAX_BAND).contains(&(s.1 - s.0)) {
            bands.push(s);
        }
    }
    bands
}

/// Columns of the band that hold ink.
fn column_ink(ink: &[bool], w: u32, band: (u32, u32)) -> Vec<u32> {
    (0..w).map(|x| (band.0..band.1).filter(|&y| ink[(y * w + x) as usize]).count() as u32).collect()
}

/// Runs of ink in a band split at gaps of at least `gap` columns: (left, right exclusive).
pub(crate) fn runs(cols: &[u32], gap: u32) -> Vec<(u32, u32)> {
    let mut out: Vec<(u32, u32)> = Vec::new();
    let mut blank = u32::MAX;
    for (x, &n) in cols.iter().enumerate() {
        let x = x as u32;
        if n == 0 {
            blank = blank.saturating_add(1);
            continue;
        }
        match out.last_mut() {
            Some(r) if blank < gap => r.1 = x + 1,
            _ => out.push((x, x + 1)),
        }
        blank = 0;
    }
    out
}

/// Cut points splitting `run` into pieces at most `max` wide, each at the emptiest column
/// in the last third of the piece, so cuts fall between glyphs.
pub(crate) fn cut_points(cols: &[u32], run: (u32, u32), max: u32) -> Vec<u32> {
    let mut cuts = Vec::new();
    let mut from = run.0;
    while run.1 - from > max {
        let lo = from + max * 2 / 3;
        let hi = from + max;
        let cut = (lo..hi).min_by_key(|&x| (cols[x as usize], hi - x)).unwrap();
        cuts.push(cut);
        from = cut;
    }
    cuts
}

/// Dark text on a light background, enlarged to about `target` px: what the engines
/// read best (the main pass gets there with its upscaling and its inverted pass).
pub(crate) fn prepare_piece(mut piece: RgbaImage, bg: f32, text_height: f32, target: f32) -> RgbaImage {
    if bg < 128.0 {
        image::imageops::invert(&mut piece);
    }
    let f = (target / text_height).clamp(1.0, 4.0);
    if f <= 1.0 {
        return piece;
    }
    let (w, h) = ((piece.width() as f32 * f).round() as u32, (piece.height() as f32 * f).round() as u32);
    image::imageops::resize(&piece, w, h, image::imageops::FilterType::CatmullRom)
}

fn overlaps_x(w: &Word, top: f32, bottom: f32, l: f32, r: f32) -> bool {
    w.y < bottom && top < w.y + w.h && w.x < r && l < w.x + w.w
}

/// The stretches of a run's ink that are under none of `words`: (left, right exclusive). Gaps between
/// glyphs are part of a stretch, blank columns at its ends are not.
pub(crate) fn uncovered(cols: &[u32], run: (u32, u32), words: &[(f32, f32)]) -> Vec<(u32, u32)> {
    let mut out: Vec<(u32, u32)> = Vec::new();
    let mut open = false;
    for x in run.0..run.1 {
        let mid = x as f32 + 0.5;
        if words.iter().any(|w| w.0 <= mid && mid <= w.1) {
            open = false;
        } else if cols[x as usize] > 0 {
            match out.last_mut() {
                Some(s) if open => s.1 = x + 1,
                _ => out.push((x, x + 1)),
            }
            open = true;
        }
    }
    out
}

fn total(stretches: &[(u32, u32)]) -> u32 {
    stretches.iter().map(|s| s.1 - s.0).sum()
}

/// Puts the words read for a run in place of the ones the engine gave for part of it, in the
/// line they were in, so a label or value next to the run stays on the same line.
fn replace_words(found: &mut OcrResult, old: &[(usize, usize)], new: Vec<Word>) {
    let at = old[0].0;
    for &(l, k) in old.iter().rev() {
        found.lines[l].words.remove(k);
    }
    let line = &mut found.lines[at];
    line.words.extend(new);
    line.words.sort_by(|a, b| a.x.total_cmp(&b.x));
    for line in &mut found.lines {
        line.text = line.words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
    }
    found.lines.retain(|l| !l.words.is_empty());
}

/// Reads stretches of a band piece by piece, within a budget of engine calls.
struct PieceReader<'a> {
    engine: &'a dyn OcrEngine,
    img: &'a RgbaImage,
    language: Option<&'a str>,
    /// Background luminance, and a pixel of it.
    bg: f32,
    bg_px: Rgba<u8>,
    budget: usize,
}

impl PieceReader<'_> {
    /// The text between two columns of a band, without spaces; empty when no attempt gives any.
    fn read_piece(&mut self, band: (u32, u32), l: u32, r: u32) -> Result<String, String> {
        let th = (band.1 - band.0) as f32;
        let piece = image::imageops::crop_imm(self.img, l, band.0, r - l, band.1 - band.0).to_image();
        for (target, pad) in ATTEMPTS {
            if self.budget == 0 {
                break;
            }
            self.budget -= 1;
            let margin = (th * pad).ceil() as u32;
            let mut padded = RgbaImage::from_pixel(piece.width() + 2 * margin, piece.height() + 2 * margin, self.bg_px);
            image::imageops::replace(&mut padded, &piece, margin as i64, margin as i64);
            let read = self.engine.recognize(&prepare_piece(padded, self.bg, th, target), self.language)?;
            let text: String = read.lines.iter().flat_map(|ln| ln.text.chars()).filter(|c| !c.is_whitespace()).collect();
            if !text.is_empty() {
                return Ok(text);
            }
        }
        Ok(String::new())
    }

    /// The words of one run of ink, or None when the budget does not reach for it.
    fn read_run(&mut self, cols: &[u32], band: (u32, u32), run: (u32, u32)) -> Result<Option<Vec<Word>>, String> {
        let th = (band.1 - band.0) as f32;
        let mut edges = vec![run.0];
        edges.extend(cut_points(cols, run, (th * PIECE_HEIGHTS) as u32));
        edges.push(run.1);
        // A last piece of a character or two often reads as nothing: share the last two pieces evenly.
        if let [.., from, cut, to] = edges[..]
            && ((to - cut) as f32) < th * MIN_PIECE_HEIGHTS
        {
            let at = edges.len() - 2;
            edges[at] = cut_points(cols, (from, to), (to - from) * 3 / 5)[0];
        }
        if edges.len() - 1 > self.budget {
            return Ok(None);
        }
        // What each stretch of the run reads as: None where the engine gives nothing.
        let mut parts: Vec<(u32, u32, Option<String>)> = Vec::new();
        for pair in edges.windows(2) {
            let part = self.read_piece(band, pair[0], pair[1])?;
            if !part.is_empty() {
                parts.push((pair[0], pair[1], Some(part)));
            } else if pair[1] - pair[0] > th as u32 * 2 {
                // The engine skips some pieces too; try the two halves, cut between glyphs.
                let mid = cut_points(cols, (pair[0], pair[1]), (pair[1] - pair[0]) * 2 / 3)[0];
                for (a, b) in [(pair[0], mid), (mid, pair[1])] {
                    let half = self.read_piece(band, a, b)?;
                    parts.push((a, b, (!half.is_empty()).then_some(half)));
                }
            } else {
                parts.push((pair[0], pair[1], None));
            }
        }
        // Stretches read in a row form one word. A stretch read as nothing splits the word
        // there: on Windows that is typically the KEY= part of KEY=value, while the value,
        // the secret, reads fine (#30).
        let words = parts
            .split(|p| p.2.is_none())
            .filter(|g| !g.is_empty())
            .map(|group| {
                let (gl, gr) = (group[0].0 as f32, group[group.len() - 1].1 as f32);
                let text: String = group.iter().filter_map(|p| p.2.as_deref()).collect();
                Word { text, x: gl, y: band.0 as f32, w: gr - gl, h: th }
            })
            .collect();
        Ok(Some(words))
    }
}

/// Reads the long runs of ink that the words of `found` leave out, whole or in part, piece by
/// piece. A run no word covers gives a line of its own; one that was read in part gets the new
/// words in place of the old when they cover more of it. Pieces are cut at the gaps between glyphs and read
/// with a margin of background around them.
pub(crate) fn read_missed(engine: &dyn OcrEngine, img: &RgbaImage, language: Option<&str>, found: &mut OcrResult) -> Result<(), String> {
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Ok(());
    }
    let bg = background(img);
    let ink = ink_map(img, bg);
    let bg_px = img.pixels().step_by(5).find(|p| (lum(p) - bg).abs() <= 4.0).copied().unwrap_or(Rgba([255, 255, 255, 255]));
    let mut reader = PieceReader { engine, img, language, bg, bg_px, budget: MAX_PIECES };
    for band in text_bands(&ink, w, h) {
        let th = (band.1 - band.0) as f32;
        let cols = column_ink(&ink, w, band);
        let mut words = Vec::new();
        for run in runs(&cols, ((th * WORD_GAP).round() as u32).max(2)) {
            let (l, r) = (run.0 as f32, run.1 as f32);
            if r - l < th * MIN_RUN_HEIGHTS {
                continue;
            }
            // The words that already cover part of the run, as (line, word).
            let old: Vec<(usize, usize)> = found
                .lines
                .iter()
                .enumerate()
                .flat_map(|(i, ln)| ln.words.iter().enumerate().map(move |(k, wd)| (i, k, wd)))
                .filter(|(_, _, wd)| overlaps_x(wd, band.0 as f32, band.1 as f32, l, r))
                .map(|(i, k, _)| (i, k))
                .collect();
            let spans = |words: &mut dyn Iterator<Item = &Word>| words.map(|w| (w.x, w.x + w.w)).collect::<Vec<_>>();
            let old_spans = spans(&mut old.iter().map(|&(i, k)| &found.lines[i].words[k]));
            let left_out = uncovered(&cols, run, &old_spans);
            let wide = |s: &&(u32, u32)| (s.1 - s.0) as f32 >= th * MIN_GAP_HEIGHTS;
            if !old.is_empty() {
                // A word that reaches well outside the run is not only this run's text: leave it.
                let own = old_spans.iter().all(|s| s.0 >= l - th && s.1 <= r + th);
                if !own || !left_out.iter().any(|s| wide(&s)) {
                    continue;
                }
            }
            let mut read_run = |run| reader.read_run(&cols, band, run);
            let Some(read) = read_run(run)? else { return Ok(()) };
            if old.is_empty() {
                words.extend(read);
            } else if total(&uncovered(&cols, run, &spans(&mut read.iter()))) < total(&left_out) {
                replace_words(found, &old, read);
            } else {
                // Not better as a whole: keep the words, and read only what they leave out.
                let mut extra = Vec::new();
                for &stretch in left_out.iter().filter(wide) {
                    let Some(read) = read_run(stretch)? else { break };
                    extra.extend(read);
                }
                let line = &mut found.lines[old[0].0];
                line.words.extend(extra);
                line.words.sort_by(|a, b| a.x.total_cmp(&b.x));
                line.text = line.words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
            }
        }
        if !words.is_empty() {
            let line = Line { text: words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" "), words };
            super::add_new_lines(found, OcrResult { lines: vec![line] });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ocr::OcrLanguage;

    /// Draws a "glyph" as a filled block, 6 px wide and 12 high, with 3 px between glyphs and
    /// 10 px between words. Returns the image.
    fn render(lines: &[(&str, u32)], w: u32, h: u32, fg: u8, bg: u8) -> RgbaImage {
        let mut img = RgbaImage::from_pixel(w, h, Rgba([bg, bg, bg, 255]));
        for &(text, y) in lines {
            let mut x = 10;
            for c in text.chars() {
                if c == ' ' {
                    x += 10;
                    continue;
                }
                for dy in 0..12 {
                    for dx in 0..6 {
                        img.put_pixel(x + dx, y + dy, Rgba([fg, fg, fg, 255]));
                    }
                }
                x += 9;
            }
        }
        img
    }

    /// Reads glyph blocks back as 'x', one word per run, but returns nothing for any word longer
    /// than `limit` glyphs: the Windows behaviour in #30. Records the widths it was given.
    struct Picky {
        limit: usize,
        seen: std::sync::Mutex<Vec<u32>>,
    }
    impl OcrEngine for Picky {
        fn recognize(&self, img: &RgbaImage, _: Option<&str>) -> Result<OcrResult, String> {
            self.seen.lock().unwrap().push(img.width());
            let bg = background(img);
            let ink = ink_map(img, bg);
            let mut lines = Vec::new();
            for band in text_bands(&ink, img.width(), img.height()) {
                let cols = column_ink(&ink, img.width(), band);
                let mut words = Vec::new();
                for run in runs(&cols, 8) {
                    let glyphs = runs(&cols[run.0 as usize..run.1 as usize], 1).len();
                    if glyphs <= self.limit {
                        words.push(Word { text: "x".repeat(glyphs), x: run.0 as f32, y: band.0 as f32, w: (run.1 - run.0) as f32, h: 12.0 });
                    }
                }
                if !words.is_empty() {
                    lines.push(Line { text: words.iter().map(|w| w.text.clone()).collect::<Vec<_>>().join(" "), words });
                }
            }
            Ok(OcrResult { lines })
        }
        fn languages(&self) -> Result<Vec<OcrLanguage>, String> {
            Ok(vec![])
        }
    }

    #[test]
    fn bands_and_runs_follow_the_ink() {
        let img = render(&[("ab cd", 10), ("efghij", 40)], 200, 70, 20, 240);
        let ink = ink_map(&img, background(&img));
        assert_eq!(text_bands(&ink, 200, 70), vec![(10, 22), (40, 52)]);
        let cols = column_ink(&ink, 200, (10, 22));
        // Two words of two glyphs: 10..25, then 10 px for the space: 38..53.
        assert_eq!(runs(&cols, 5), vec![(10, 25), (38, 53)]);
        assert_eq!(runs(&cols, 1).len(), 4);
    }

    #[test]
    fn an_underscore_below_the_letters_is_part_of_the_line() {
        // Two runs of glyphs with a "_" between them, one blank row under the letters.
        let draw = |from: u32, to: u32| {
            let mut img = render(&[("xxxx xxxx", 10)], 200, 40, 20, 240);
            for x in from..to {
                img.put_pixel(x, 23, Rgba([20, 20, 20, 255]));
            }
            img
        };
        // Glyphs at 10..43 and 56..89.
        let img = draw(45, 54);
        let ink = ink_map(&img, background(&img));
        assert_eq!(text_bands(&ink, 200, 40), vec![(10, 24)]);
        assert_eq!(runs(&column_ink(&ink, 200, (10, 24)), 6), vec![(10, 89)], "one run, as in SECRET_KEY");
        // An underline is not a character: the words stay apart.
        let img = draw(10, 89);
        assert_eq!(text_bands(&ink_map(&img, background(&img)), 200, 40), vec![(10, 22)]);
    }

    #[test]
    fn cuts_fall_between_glyphs() {
        let img = render(&[("x".repeat(40).as_str(), 10)], 420, 40, 20, 240);
        let ink = ink_map(&img, background(&img));
        let cols = column_ink(&ink, 420, (10, 22));
        let run = runs(&cols, 5)[0];
        let cuts = cut_points(&cols, run, 100);
        assert!(cuts.len() >= 3, "{cuts:?}");
        for c in &cuts {
            assert_eq!(cols[*c as usize], 0, "cut at {c} goes through a glyph");
        }
        let mut edges = vec![run.0];
        edges.extend(&cuts);
        edges.push(run.1);
        assert!(edges.windows(2).all(|p| p[1] - p[0] <= 100 && p[1] > p[0]), "{edges:?}");
    }

    #[test]
    fn a_long_word_the_engine_skips_is_read_in_pieces() {
        // "KEY=value" as 36 glyphs, below a short word the engine reads fine.
        let img = render(&[("abc", 10), ("x".repeat(36).as_str(), 40)], 400, 70, 230, 30);
        let engine = Picky { limit: 20, seen: Default::default() };
        let mut found = engine.recognize(&img, None).unwrap();
        assert_eq!(found.lines.len(), 1, "the long line is missed at first");
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines.len(), 2);
        let line = &found.lines[1];
        assert_eq!(line.text, "x".repeat(36), "pieces are joined back into one word");
        let w = &line.words[0];
        assert_eq!((w.x, w.y, w.w, w.h), (10.0, 40.0, 321.0, 12.0));
        // Pieces of at most 9 text heights plus the margin, enlarged to 40 px text, went to the engine.
        let f = PIECE_TEXT_HEIGHT / 12.0;
        assert!(engine.seen.lock().unwrap()[1..].iter().all(|&px| px as f32 <= (108.0 + 12.0) * f + 1.0), "{:?}", engine.seen.lock().unwrap());
    }

    #[test]
    fn text_already_read_is_not_read_again() {
        let img = render(&[("x".repeat(30).as_str(), 10)], 400, 40, 20, 240);
        let engine = Picky { limit: 100, seen: Default::default() };
        let mut found = engine.recognize(&img, None).unwrap();
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines.len(), 1);
        assert_eq!(engine.seen.lock().unwrap().len(), 1, "no extra engine call");
    }

    #[test]
    fn short_words_and_unreadable_pieces_are_left_alone() {
        // Short skipped words are not worth a call; pieces that read as nothing add nothing.
        let img = render(&[("abc", 10), ("x".repeat(36).as_str(), 40)], 400, 70, 20, 240);
        let engine = Picky { limit: 0, seen: Default::default() };
        let mut found = OcrResult::default();
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert!(found.lines.is_empty());
        // Only the long run was tried: each of its 3 pieces, and each one's two halves, every way there is.
        assert_eq!(engine.seen.lock().unwrap().len(), 9 * ATTEMPTS.len());
    }

    /// Reads like Picky but returns nothing for the first piece and for its first half, however they are
    /// shown: like Windows with the HF_TOKEN= of HF_TOKEN=hf_… (#30). Calls go piece 1, its halves, piece 2…
    struct Blind(Picky);
    impl OcrEngine for Blind {
        fn recognize(&self, img: &RgbaImage, l: Option<&str>) -> Result<OcrResult, String> {
            if self.0.seen.lock().unwrap().len() < 2 * ATTEMPTS.len() {
                self.0.seen.lock().unwrap().push(img.width());
                return Ok(OcrResult::default());
            }
            self.0.recognize(img, l)
        }
        fn languages(&self) -> Result<Vec<OcrLanguage>, String> {
            Ok(vec![])
        }
    }

    #[test]
    fn a_name_the_engine_cannot_read_leaves_the_value() {
        // Piece 1 reads as nothing, and so does its first half; the rest reads.
        let img = render(&[("x".repeat(36).as_str(), 10)], 400, 40, 20, 240);
        let engine = Blind(Picky { limit: 100, seen: Default::default() });
        let mut found = OcrResult::default();
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines.len(), 1);
        let line = &found.lines[0];
        assert_eq!(line.words.len(), 1, "{line:?}");
        let w = &line.words[0];
        // The word starts where the readable half starts and runs to the end of the run.
        assert!(w.x > 10.0 && w.x < 10.0 + 108.0 && w.x + w.w == 331.0, "{w:?}");
        assert!(w.text.len() < 36 && w.text.len() > 24 && w.text.chars().all(|c| c == 'x'), "{w:?}");
    }

    #[test]
    fn a_piece_the_engine_skips_is_read_as_two_halves() {
        // Pieces of 9 text heights hold 12 glyphs; this engine reads at most 8 at a time.
        let img = render(&[("x".repeat(36).as_str(), 10)], 400, 40, 20, 240);
        let engine = Picky { limit: 8, seen: Default::default() };
        let mut found = OcrResult::default();
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines.len(), 1);
        assert_eq!(found.lines[0].text, "x".repeat(36));
    }

    /// Reads like Picky but returns nothing for fewer than 3 glyphs, as Windows did with the last "o" of a value.
    struct NoCrumbs(Picky);
    impl OcrEngine for NoCrumbs {
        fn recognize(&self, img: &RgbaImage, l: Option<&str>) -> Result<OcrResult, String> {
            let read = self.0.recognize(img, l)?;
            let glyphs: usize = read.lines.iter().map(|l| l.text.len()).sum();
            Ok(if glyphs >= 3 { read } else { OcrResult::default() })
        }
        fn languages(&self) -> Result<Vec<OcrLanguage>, String> {
            Ok(vec![])
        }
    }

    #[test]
    fn no_length_leaves_a_last_piece_too_short_to_read() {
        for n in 12..60 {
            let img = render(&[("x".repeat(n).as_str(), 10)], 600, 40, 20, 240);
            let engine = NoCrumbs(Picky { limit: 100, seen: Default::default() });
            let mut found = OcrResult::default();
            read_missed(&engine, &img, None, &mut found).unwrap();
            assert_eq!(found.lines[0].text, "x".repeat(n), "{n} glyphs");
        }
    }

    /// Reads only images of one height: a piece another size or margin would have given.
    struct OneSize(Picky, u32);
    impl OcrEngine for OneSize {
        fn recognize(&self, img: &RgbaImage, l: Option<&str>) -> Result<OcrResult, String> {
            let read = self.0.recognize(img, l)?;
            Ok(if img.height() == self.1 { read } else { OcrResult::default() })
        }
        fn languages(&self) -> Result<Vec<OcrLanguage>, String> {
            Ok(vec![])
        }
    }

    #[test]
    fn a_piece_read_as_nothing_is_shown_in_other_sizes() {
        let img = render(&[("x".repeat(30).as_str(), 10)], 400, 40, 20, 240);
        for (target, pad) in ATTEMPTS {
            // Text 12 px high plus the margins, enlarged.
            let height = ((12.0 + 2.0 * (12.0 * pad).ceil()) * (target / 12.0).min(4.0)).round() as u32;
            let engine = OneSize(Picky { limit: 100, seen: Default::default() }, height);
            let mut found = OcrResult::default();
            read_missed(&engine, &img, None, &mut found).unwrap();
            assert_eq!(found.lines.first().map(|l| l.text.clone()), Some("x".repeat(30)), "{target} {pad}");
        }
    }

    #[test]
    fn unreadable_text_costs_a_bounded_number_of_calls() {
        let line = "x".repeat(100);
        let lines: Vec<(&str, u32)> = (0..30).map(|i| (line.as_str(), 10 + 20 * i)).collect();
        let img = render(&lines, 1000, 620, 20, 240);
        let engine = Picky { limit: 0, seen: Default::default() };
        read_missed(&engine, &img, None, &mut OcrResult::default()).unwrap();
        assert!(engine.seen.lock().unwrap().len() <= MAX_PIECES, "{}", engine.seen.lock().unwrap().len());
    }

    /// The words of one line at y 10, as (text, x, width).
    fn found_line(words: &[(&str, f32, f32)]) -> OcrResult {
        let words: Vec<Word> = words.iter().map(|&(t, x, w)| Word { text: t.into(), x, y: 10.0, w, h: 12.0 }).collect();
        OcrResult { lines: vec![Line { text: words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" "), words }] }
    }

    #[test]
    fn uncovered_ink_comes_in_stretches() {
        // Glyphs of 2 columns with 1 between: ink at 0,1 3,4 6,7 9,10.
        let cols: Vec<u32> = (0..12).map(|x| (x % 3 != 2) as u32).collect();
        assert_eq!(uncovered(&cols, (0, 11), &[]), vec![(0, 11)]);
        assert_eq!(uncovered(&cols, (0, 11), &[(0.0, 11.0)]), vec![]);
        assert_eq!(uncovered(&cols, (0, 11), &[(3.0, 5.0)]), vec![(0, 2), (6, 11)]);
        // Two words with nothing but the gap between glyphs left out.
        assert_eq!(uncovered(&cols, (0, 11), &[(0.0, 5.0), (6.0, 11.0)]), vec![]);
    }

    #[test]
    fn a_run_read_only_in_part_is_read_again_whole() {
        // As Windows did with SECRET_KEY=not-a-real-secret-42: only the end of the run came back.
        let img = render(&[("x".repeat(30).as_str(), 10)], 400, 40, 20, 240);
        let engine = Picky { limit: 20, seen: Default::default() };
        let mut found = found_line(&[("rea", 163.0, 40.0), ("ret-42", 210.0, 67.0)]);
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines.len(), 1, "{found:?}");
        assert_eq!(found.lines[0].text, "x".repeat(30), "the new words take the place of the old ones");
        assert_eq!((found.lines[0].words[0].x, found.lines[0].words[0].w), (10.0, 267.0));
    }

    #[test]
    fn words_beside_a_run_read_in_part_stay_on_its_line() {
        // "abc" and a long run on one line; the run was read in part.
        let img = render(&[(format!("abc {}", "x".repeat(30)).as_str(), 10)], 400, 40, 20, 240);
        let engine = Picky { limit: 20, seen: Default::default() };
        let mut found = found_line(&[("abc", 10.0, 24.0), ("ret-42", 247.0, 67.0)]);
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines.len(), 1);
        assert_eq!(found.lines[0].text, format!("abc {}", "x".repeat(30)));
    }

    #[test]
    fn a_run_read_in_part_keeps_its_words_when_reading_again_does_not_help() {
        let img = render(&[("x".repeat(30).as_str(), 10)], 400, 40, 20, 240);
        let engine = Picky { limit: 0, seen: Default::default() };
        let mut found = found_line(&[("ret-42", 210.0, 67.0)]);
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines[0].text, "ret-42");
        assert!(!engine.seen.lock().unwrap().is_empty(), "it was tried");
    }

    /// Reads like Picky, but only images narrower than `1`: a run it cannot read whole, but the end of it can.
    struct Narrow(Picky, u32);
    impl OcrEngine for Narrow {
        fn recognize(&self, img: &RgbaImage, l: Option<&str>) -> Result<OcrResult, String> {
            let read = self.0.recognize(img, l)?;
            Ok(if img.width() < self.1 { read } else { OcrResult::default() })
        }
        fn languages(&self) -> Result<Vec<OcrLanguage>, String> {
            Ok(vec![])
        }
    }

    #[test]
    fn only_the_end_a_word_leaves_out_is_read_when_the_whole_does_not_help() {
        // As Windows did with STAGE_SMTP_PASSWORD=letmein_please: "_please" was missing, and the
        // run read again whole gave nothing better. Here pieces and halves of the run are too wide to read,
        // the 5 glyphs left out are not.
        let img = render(&[("x".repeat(24).as_str(), 10)], 400, 40, 20, 240);
        let engine = Narrow(Picky { limit: 100, seen: Default::default() }, 190);
        let mut found = found_line(&[("PASSWORD-Ietmein", 10.0, 170.0)]);
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines.len(), 1);
        assert_eq!(found.lines[0].text, "PASSWORD-Ietmein xxxxx");
        assert_eq!((found.lines[0].words[1].x, found.lines[0].words[1].w), (181.0, 42.0));
    }

    #[test]
    fn a_run_missing_only_a_character_or_two_is_not_read_again() {
        let img = render(&[("x".repeat(30).as_str(), 10)], 400, 40, 20, 240);
        let engine = Picky { limit: 100, seen: Default::default() };
        // The first two glyphs (24 px of ink and gap) are outside the word's box.
        let mut found = found_line(&[("almost-all", 28.0, 249.0)]);
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines[0].text, "almost-all");
        assert!(engine.seen.lock().unwrap().is_empty(), "no engine call");
    }

    #[test]
    fn a_word_that_reaches_outside_the_run_is_left_alone() {
        let img = render(&[(format!("{} abcdefgh", "x".repeat(20)).as_str(), 10)], 400, 40, 20, 240);
        let engine = Picky { limit: 100, seen: Default::default() };
        let mut found = found_line(&[("across", 150.0, 130.0)]);
        read_missed(&engine, &img, None, &mut found).unwrap();
        assert_eq!(found.lines[0].text, "across");
    }

    #[test]
    fn pieces_become_dark_on_light_and_larger() {
        let dark = RgbaImage::from_pixel(20, 10, Rgba([30, 30, 30, 255]));
        let p = prepare_piece(dark, 30.0, 10.0, 40.0);
        assert_eq!(p.dimensions(), (80, 40));
        assert_eq!(p.get_pixel(5, 5).0[0], 225);
        let light = RgbaImage::from_pixel(20, 10, Rgba([240, 240, 240, 255]));
        assert_eq!(prepare_piece(light.clone(), 240.0, 10.0, 40.0).get_pixel(5, 5).0[0], 240);
        // Large text is left at its size; tiny text is enlarged at most four times.
        assert_eq!(prepare_piece(light.clone(), 240.0, 50.0, 40.0).dimensions(), (20, 10));
        assert_eq!(prepare_piece(light, 240.0, 5.0, 40.0).dimensions(), (80, 40));
    }

    #[test]
    fn blank_and_empty_images_cost_nothing() {
        let engine = Picky { limit: 0, seen: Default::default() };
        let mut found = OcrResult::default();
        read_missed(&engine, &RgbaImage::from_pixel(300, 100, Rgba([255; 4])), None, &mut found).unwrap();
        read_missed(&engine, &RgbaImage::new(0, 0), None, &mut found).unwrap();
        assert!(engine.seen.lock().unwrap().is_empty() && found.lines.is_empty());
    }
}

#[cfg(test)]
mod fixture {
    use super::*;

    /// Writes the pieces the pass would read from the dark-theme fixture's `.env` lines to
    /// $LUMELA_DUMP_PIECES, to look at; and checks the lines from #30 are found and cut.
    #[test]
    fn the_env_lines_of_the_dark_fixture_are_cut_into_pieces() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/redact/dark-theme.png");
        let img = image::open(path).unwrap().to_rgba8();
        let (w, h) = img.dimensions();
        let ink = ink_map(&img, background(&img));
        let bands = text_bands(&ink, w, h);
        // The ANTHROPIC_API_KEY line (y 41..57 in cases.json) is a band of its own.
        let band = *bands.iter().find(|b| b.0 <= 49 && 49 < b.1).unwrap_or_else(|| panic!("{bands:?}"));
        let th = (band.1 - band.0) as f32;
        let cols = column_ink(&ink, w, band);
        let rs = runs(&cols, ((th * WORD_GAP).round() as u32).max(2));
        let long = *rs.iter().max_by_key(|r| r.1 - r.0).unwrap();
        assert!(long.0 < 172 && long.1 >= 172 + 278 - 4, "the key is in one run: {rs:?} band {band:?}");
        let cuts = cut_points(&cols, long, (th * PIECE_HEIGHTS) as u32);
        assert!(cuts.len() >= 2, "{cuts:?}");
        // On Windows: every long line read by this pass alone, so a failure says what was read.
        #[cfg(windows)]
        {
            let engine = crate::ocr::engine();
            let mut found = OcrResult::default();
            read_missed(engine.as_ref(), &img, Some("en-US"), &mut found).unwrap();
            let lines: Vec<&str> = found.lines.iter().map(|l| l.text.as_str()).collect();
            // What each piece and half of the HF_TOKEN line reads on its own.
            let hf = *bands.iter().find(|b| b.0 <= 72 && 72 < b.1).unwrap();
            let t = (hf.1 - hf.0) as f32;
            let c = column_ink(&ink, w, hf);
            let run = *runs(&c, ((t * WORD_GAP).round() as u32).max(2)).iter().max_by_key(|r| r.1 - r.0).unwrap();
            let mut edges = vec![run.0];
            edges.extend(cut_points(&c, run, (t * PIECE_HEIGHTS) as u32));
            edges.push(run.1);
            let bg = background(&img);
            let read = |l: u32, r: u32| {
                let piece = image::imageops::crop_imm(&img, l, hf.0, r - l, hf.1 - hf.0).to_image();
                let m = (t / 2.0).ceil() as u32;
                let mut padded = RgbaImage::from_pixel(piece.width() + 2 * m, piece.height() + 2 * m, *img.get_pixel(2, hf.0));
                image::imageops::replace(&mut padded, &piece, m as i64, m as i64);
                let res = engine.recognize(&prepare_piece(padded, bg, t, PIECE_TEXT_HEIGHT), Some("en-US")).unwrap();
                format!("{l}..{r}: {:?}", res.lines.iter().map(|x| x.text.clone()).collect::<Vec<_>>())
            };
            let mut report = Vec::new();
            for p in edges.windows(2) {
                report.push(read(p[0], p[1]));
                let mid = cut_points(&c, (p[0], p[1]), (p[1] - p[0]) * 2 / 3)[0];
                report.push(format!("  halves {} | {}", read(p[0], mid), read(mid, p[1])));
            }
            for key in ["ant", "hf_Tq8Lm2Xv9Kd4Wp7Rb3Nc6Hz5Jf", "npm_Vb3"] {
                assert!(lines.iter().any(|l| l.contains(key)), "{key} not read; read {lines:?}; HF pieces:\n{}", report.join("\n"));
            }
        }
        if let Some(dir) = std::env::var_os("LUMELA_DUMP_PIECES") {
            let mut edges = vec![long.0];
            edges.extend(&cuts);
            edges.push(long.1);
            for (i, p) in edges.windows(2).enumerate() {
                image::imageops::crop_imm(&img, p[0], band.0, p[1] - p[0], band.1 - band.0)
                    .to_image()
                    .save(std::path::Path::new(&dir).join(format!("piece-{i}.png")))
                    .unwrap();
            }
        }
    }
}

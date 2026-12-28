//! Finds sensitive text (emails, card numbers, IBANs, national ID numbers, IP addresses, API keys, phone
//! numbers, and the
//! person's own words such as company or customer names) in OCR output and returns the boxes to cover.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::ops::RangeInclusive;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::ocr::{Line, OcrResult, Word};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Category {
    Email,
    CreditCard,
    Iban,
    NationalId,
    IpAddress,
    ApiKey,
    Phone,
    CustomWord,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Categories {
    pub emails: bool,
    pub credit_cards: bool,
    /// Missing in settings saved before IBANs were detected.
    #[serde(default = "enabled")]
    pub ibans: bool,
    /// Turkish identity numbers (T.C. Kimlik No). Missing in settings saved before they were detected.
    #[serde(default = "enabled")]
    pub national_ids: bool,
    pub ip_addresses: bool,
    pub api_keys: bool,
    /// Phone numbers, found only with a country code or a label such as "Phone:". Off unless asked for,
    /// since a run of digits is often something else; missing in settings saved before they were detected.
    #[serde(default)]
    pub phones: bool,
    /// Words and phrases to cover wherever they appear, one entry each ("Acme Corp"). Empty
    /// entries are ignored. Missing in settings saved before the list existed.
    #[serde(default)]
    pub custom_words: Vec<String>,
}

impl Default for Categories {
    fn default() -> Self {
        Self {
            emails: true,
            credit_cards: true,
            ibans: true,
            national_ids: true,
            ip_addresses: true,
            api_keys: true,
            phones: false,
            custom_words: Vec::new(),
        }
    }
}

fn enabled() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Hit {
    pub category: Category,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

static EMAIL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}").unwrap());
static KEY_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(sk|pk|rk)[-_](live|test|proj)?[-_]?[A-Za-z0-9_-]{12,}",
        r"|^gh[pousr]_[A-Za-z0-9]{20,}|^github_pat_[A-Za-z0-9_]{20,}",
        r"|^xox[abposr]-[A-Za-z0-9-]{10,}",
        r"|^AKIA[0-9A-Z]{16}$|^AIza[0-9A-Za-z_-]{30,}",
        r"|^glpat-[A-Za-z0-9_-]{16,}|^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
        r"|^sk-ant-[A-Za-z0-9_-]{12,}|^hf_[A-Za-z0-9]{20,}|^npm_[A-Za-z0-9]{20,}|^pypi-[A-Za-z0-9_-]{20,}",
        r"|^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|^dop_v1_[a-f0-9]{32,}",
    ))
    .unwrap()
});

/// Text after a word-like "label:" or "label=" prefix, without surrounding punctuation.
/// Only alphabetic labels are removed, so IPv6 addresses and "host:port" stay intact.
fn token(text: &str) -> &str {
    let t = match text.find([':', '=']) {
        Some(i) if i > 0 && text[..i].chars().all(|c| c.is_alphabetic() || c == '_' || c == '-') => &text[i + 1..],
        _ => text,
    };
    t.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | '(' | ')' | '[' | ']' | '<' | '>' | '`'))
}

fn is_ip(text: &str) -> bool {
    let t = text.trim_matches(|c: char| !c.is_ascii_hexdigit() && c != ':' && c != '.');
    // Strip a port from IPv4 ("10.0.0.1:8080").
    let v4 = t.split(':').next().unwrap_or(t);
    if v4.matches('.').count() == 3 && v4.parse::<Ipv4Addr>().is_ok() {
        return true;
    }
    t.matches(':').count() >= 2 && t.parse::<Ipv6Addr>().is_ok()
}

/// Shannon entropy in bits per character.
fn entropy(s: &str) -> f64 {
    let mut counts = [0u32; 256];
    for b in s.bytes() {
        counts[b as usize] += 1;
    }
    let n = s.len() as f64;
    counts.iter().filter(|&&c| c > 0).map(|&c| {
        let p = c as f64 / n;
        -p * p.log2()
    }).sum()
}

/// A key with a prefix we do not know, or one OCR misread ("gipat-…" for "glpat-…"): up to two
/// short prefix parts ending in `-` or `_`, then a long random part.
static PREFIXED_RANDOM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[A-Za-z0-9]{1,10}[-_]){1,2}([A-Za-z0-9]{16,})$").unwrap());

fn random_part(s: &str) -> bool {
    s.chars().any(|c| c.is_ascii_digit())
        && s.chars().any(|c| c.is_ascii_uppercase())
        && s.chars().any(|c| c.is_ascii_lowercase())
        && entropy(s) >= 3.5
}

fn is_api_key(text: &str) -> bool {
    let t = token(text);
    if KEY_PREFIX.is_match(t) {
        return true;
    }
    if let Some(c) = PREFIXED_RANDOM.captures(t)
        && random_part(&c[1])
    {
        return true;
    }
    // Long random-looking tokens: letters and digits mixed, high entropy, no spaces.
    t.len() >= 28
        && t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '+' | '/'))
        && t.chars().any(|c| c.is_ascii_digit())
        && t.chars().any(|c| c.is_ascii_uppercase())
        && t.chars().any(|c| c.is_ascii_lowercase())
        && entropy(t) >= 3.8
}

pub fn luhn(digits: &str) -> bool {
    let mut sum = 0;
    for (i, c) in digits.chars().rev().enumerate() {
        let Some(mut d) = c.to_digit(10) else { return false };
        if i % 2 == 1 {
            d *= 2;
            if d > 9 {
                d -= 9;
            }
        }
        sum += d;
    }
    !digits.is_empty() && sum % 10 == 0
}

type CardPrefix = (u32, u32, &'static [(usize, usize)]);

/// Prefixes (IIN) of the card networks and the lengths each issues: `(first, last, lengths)`, where
/// `first..=last` are prefixes of the same digit count and `lengths` are `(min, max)` ranges. About one in
/// ten random numbers passes Luhn, so a card number also needs a prefix and length some network uses, or
/// order and tracking numbers get covered. A real card matters more than a spared box, so where sources
/// differ the wider range is used. Maestro's 50 and 56 to 69 also take in Discover, UnionPay and the rest
/// of that range. From Wikipedia's "Payment card number" (December 2026). Left out: UATP (a leading 1),
/// Uzcard 8600, Humo 9860, Napas 9704 and China T-Union 31, which are rare in screenshots.
const CARD_PREFIXES: &[CardPrefix] = &[
    (4, 4, &[(13, 13), (16, 16), (19, 19)]), // Visa
    (51, 55, &[(16, 16)]),                   // Mastercard
    (2221, 2720, &[(16, 16)]),               // Mastercard, 2-series
    (34, 34, &[(15, 15)]),                   // American Express
    (37, 37, &[(15, 15)]),                   // American Express
    (3528, 3589, &[(16, 19)]),               // JCB
    (30, 30, &[(14, 19)]),                   // Diners Club
    (36, 36, &[(14, 19)]),                   // Diners Club
    (38, 39, &[(14, 19)]),                   // Diners Club
    (50, 50, &[(12, 19)]),                   // Maestro
    (56, 69, &[(12, 19)]),                   // Maestro, Discover, UnionPay, ...
    (2200, 2205, &[(16, 19)]),               // Mir
    (9792, 9792, &[(16, 16)]),               // Troy
    (81, 82, &[(16, 16)]),                   // RuPay
];

/// Whether `digits` start with a prefix some card network issues, at a length that network uses.
fn card_prefix_ok(digits: &str) -> bool {
    CARD_PREFIXES.iter().any(|&(first, last, lengths)| {
        let prefix = digits.get(..first.ilog10() as usize + 1).and_then(|p| p.parse::<u32>().ok());
        prefix.is_some_and(|p| (first..=last).contains(&p)) && lengths.iter().any(|&(min, max)| (min..=max).contains(&digits.len()))
    })
}

fn union(words: &[&Word]) -> (f32, f32, f32, f32) {
    let x0 = words.iter().map(|w| w.x).fold(f32::MAX, f32::min);
    let y0 = words.iter().map(|w| w.y).fold(f32::MAX, f32::min);
    let x1 = words.iter().map(|w| w.x + w.w).fold(f32::MIN, f32::max);
    let y1 = words.iter().map(|w| w.y + w.h).fold(f32::MIN, f32::max);
    (x0, y0, x1 - x0, y1 - y0)
}

fn hit(category: Category, words: &[&Word]) -> Hit {
    let (x, y, w, h) = union(words);
    Hit { category, x, y, w, h }
}

/// ISO 13616 check: move the first four characters to the end, turn letters into numbers
/// (A = 10 … Z = 35) and the result mod 97 must be 1.
pub fn iban_valid(iban: &str) -> bool {
    let b = iban.as_bytes();
    if !(15..=34).contains(&b.len())
        || !b[..2].iter().all(u8::is_ascii_uppercase)
        || !b[2..4].iter().all(u8::is_ascii_digit)
        || !b.iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return false;
    }
    let mut rem = 0u32;
    for &c in b[4..].iter().chain(&b[..4]) {
        let v = if c.is_ascii_digit() { (c - b'0') as u32 } else { (c - b'A') as u32 + 10 };
        rem = if v >= 10 { (rem * 100 + v) % 97 } else { (rem * 10 + v) % 97 };
    }
    rem == 1
}

/// Index ranges of words that together make one number (a card or an IBAN).
type Runs = Vec<RangeInclusive<usize>>;

/// Runs of words, starting at a word whose text passes `start`, made of words that `piece`
/// turns into characters, ending at the longest prefix that `valid` accepts. Words already
/// covered end a run. Returns the index ranges of the runs.
fn grouped_runs(
    words: &[Word],
    used: &[bool],
    max_len: usize,
    start: impl Fn(&str) -> bool,
    piece: impl Fn(&str) -> Option<String>,
    valid: impl Fn(&str) -> bool,
) -> Runs {
    let mut out = Vec::new();
    let mut i = 0;
    while i < words.len() {
        let mut best: Option<usize> = None;
        if !used[i] && start(token(&words[i].text)) {
            let mut acc = String::new();
            for (j, w) in words.iter().enumerate().skip(i) {
                // The number may end a sentence: "… 0130 00."
                let Some(p) = (!used[j]).then(|| piece(token(&w.text).trim_end_matches(['.', ':']))).flatten() else { break };
                acc.push_str(&p);
                if acc.len() > max_len {
                    break;
                }
                if valid(&acc) {
                    best = Some(j);
                }
            }
        }
        match best {
            Some(j) => {
                out.push(i..=j);
                i = j + 1;
            }
            None => i += 1,
        }
    }
    out
}

/// A group of a number as OCR may read it: "OO" or "1O3" for "00" and "103". Only words made
/// of nothing but digits and O's change, so letters in an IBAN ("WEST") stay as they are.
fn number_group(t: &str) -> std::borrow::Cow<'_, str> {
    if t.contains(['O', 'o']) && t.chars().all(|c| c.is_ascii_digit() || c == 'O' || c == 'o') {
        t.replace(['O', 'o'], "0").into()
    } else {
        t.into()
    }
}

/// Card numbers are often split into groups ("4111 1111 1111 1111"): look for runs of
/// digit-only words whose digits pass the Luhn check and start like a card network's numbers.
fn card_hits(words: &[Word], used: &[bool]) -> Runs {
    grouped_runs(
        words,
        used,
        19,
        |_| true,
        |t| {
            let t = number_group(t);
            (!t.is_empty() && t.chars().all(|c| c.is_ascii_digit() || c == '-')).then(|| t.replace('-', ""))
        },
        |acc| (13..=19).contains(&acc.len()) && luhn(acc) && card_prefix_ok(acc),
    )
}

/// IBANs are usually printed in groups of four ("DE89 3704 0044 0532 0130 00"): a run that
/// starts with the country code and check digits and passes the mod-97 check. Letters are
/// compared in capitals, since OCR sometimes reads one in lower case.
fn iban_hits(words: &[Word], used: &[bool]) -> Runs {
    grouped_runs(
        words,
        used,
        34,
        |t| {
            let b = t.as_bytes();
            b.len() >= 4 && b[..2].iter().all(u8::is_ascii_alphabetic) && b[2..4].iter().all(u8::is_ascii_digit)
        },
        |t| (!t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric())).then(|| number_group(t).to_ascii_uppercase()),
        iban_valid,
    )
}

/// Turkish identity number (T.C. Kimlik No): 11 digits, the first not 0. The 10th digit is
/// `((d1 + d3 + d5 + d7 + d9) * 7 - (d2 + d4 + d6 + d8)) mod 10` and the 11th is the sum of the first ten
/// digits mod 10, so about one in a hundred random 11-digit numbers passes.
pub fn national_id_tr(digits: &str) -> bool {
    let Some(d) = digits.chars().map(|c| c.to_digit(10)).collect::<Option<Vec<u32>>>() else { return false };
    if d.len() != 11 || d[0] == 0 {
        return false;
    }
    let odd = (d[0] + d[2] + d[4] + d[6] + d[8]) as i32;
    let even = (d[1] + d[3] + d[5] + d[7]) as i32;
    d[9] as i32 == (odd * 7 - even).rem_euclid(10) && d[10] == d[..10].iter().sum::<u32>() % 10
}

/// National ID numbers are written in one word or in groups ("100 000 001 46"): runs of digit-only words
/// that make exactly 11 digits and pass the check. Longer runs are other numbers and are left alone.
fn national_id_hits(words: &[Word], used: &[bool]) -> Runs {
    grouped_runs(
        words,
        used,
        11,
        |_| true,
        |t| {
            // OCR sometimes adds a stray mark to the end of a number ("10000000146š").
            let t = number_group(t.trim_end_matches(|c: char| !c.is_ascii()));
            (!t.is_empty() && t.chars().all(|c| c.is_ascii_digit())).then(|| t.into_owned())
        },
        national_id_tr,
    )
}

/// An IBAN that starts at the end of line `a` and continues at the start of line `b`, which
/// sits right under it: the boxes to add on each line, as word indices.
fn wrapped_iban(
    a: &[Word],
    used_a: &[bool],
    b: &[Word],
    used_b: &[bool],
) -> Option<(RangeInclusive<usize>, RangeInclusive<usize>)> {
    let (Some(last), Some(first)) = (a.last(), b.first()) else { return None };
    if !wraps_onto(last, first) {
        return None;
    }
    let words: Vec<Word> = a.iter().chain(b).cloned().collect();
    let used: Vec<bool> = used_a.iter().chain(used_b).copied().collect();
    let r = iban_hits(&words, &used).into_iter().find(|r| *r.start() < a.len() && *r.end() >= a.len())?;
    Some((*r.start()..=a.len() - 1, 0..=*r.end() - a.len()))
}

fn tokenish(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '+' | '/' | '='))
}

/// A piece of a key rather than a word: it has a digit, or capitals after the first letter.
fn looks_random(text: &str) -> bool {
    text.chars().any(|c| c.is_ascii_digit())
        || (text.chars().skip(1).any(|c| c.is_ascii_uppercase()) && text.chars().any(|c| c.is_ascii_lowercase()))
}

/// The start of another setting ("LOG_LEVEL=debug", also with the "=" read as a dash), not the rest of a key.
fn starts_a_setting(text: &str) -> bool {
    static SETTING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z][A-Z_]{3,}[-=–—][a-z]").unwrap());
    SETTING.is_match(text)
}

/// Indices of `words[k]` and the token-like pieces right after it on the same line.
/// OCR often splits a long key into pieces ("…vXz1 aBc").
fn with_adjacent_pieces(words: &[Word], k: usize) -> Vec<usize> {
    let mut out = vec![k];
    let mut last = &words[k];
    for (j, next) in words.iter().enumerate().skip(k + 1) {
        let gap = next.x - (last.x + last.w);
        if gap > last.h * 0.8 || !tokenish(&next.text) {
            break;
        }
        out.push(j);
        last = next;
    }
    out
}

/// True when `b`, the first word of a line, sits right under the line that ends with `a`
/// and starts further left: what a key looks like when it wraps. Boxes of digits are only as
/// tall as the digits, so the gap to the next line can be well over one box height.
fn wraps_onto(a: &Word, b: &Word) -> bool {
    let h = a.h.max(b.h);
    let gap = b.y - (a.y + a.h);
    b.y > a.y && gap >= -h * 0.2 && gap <= h * 1.5 && b.x < a.x
}

/// Whether line `i` runs to the edge its text wraps at: no line of the same block reaches further. The block is
/// the lines above and below without a large gap between them, leaving out other columns (`left` is where this
/// one starts). A line of a few words says nothing about an edge, so it does not count.
fn runs_to_the_edge(lines: &[Line], i: usize, left: f32) -> bool {
    let words = &lines[i].words;
    let (Some(first), Some(last)) = (words.first(), words.last()) else { return false };
    let right = last.x + last.w;
    let chars = words.iter().map(|w| w.text.chars().count() + 1).sum::<usize>() - 1;
    if chars < 20 {
        return false;
    }
    let char_w = (right - first.x) / chars as f32;
    let reaches_further = |order: &mut dyn Iterator<Item = usize>| {
        let mut prev = last;
        for l in order.map(|k| &lines[k].words) {
            let (Some(start), Some(end)) = (l.first(), l.last()) else { continue };
            let h = prev.h.max(start.h);
            if start.x >= right || start.x < left - 3.0 * h {
                continue;
            }
            // Up to one empty line in between.
            if (start.y - (prev.y + prev.h)).max(prev.y - (start.y + start.h)) > 4.0 * h {
                return false;
            }
            if end.x + end.w > right + 1.5 * char_w {
                return true;
            }
            prev = start;
        }
        false
    };
    !reaches_further(&mut (0..i).rev()) && !reaches_further(&mut (i + 1..lines.len()))
}

/// Text that clearly starts something new under a secret: a setting ("LOG_LEVEL=debug", `"user":`, "APP_NAME"
/// with its "=" lost), a prompt ("$", "user@demo:~$", "C:\>"), a path from home, a link, a bracket or a rule.
/// Passwords have symbols too ("p@ss", "#2026", "!!"), so a symbol alone does not make text something else.
fn starts_something_new(text: &str) -> bool {
    static NEW: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            // "name=value" and "name:", but not the "=" base64 ends with ("Zm9v==").
            r#"^[{\[(]*["']?[^\W\d][\w.-]*["']?(?::|=+[^=])"#,
            r"|^[A-Z][A-Z0-9]*_[A-Z]|^[A-Z][A-Z_]{3,}[-=–—][a-z]",
            // "user@host" and then what a prompt has after it, also when OCR misreads part of that.
            r"|^\[?[\w.-]+@[\w.-]+(?::|\W?~|.{0,3}[$#%>]$)|^~(?:/|$)",
        ))
        .unwrap()
    });
    let only_symbols = !text.chars().any(char::is_alphanumeric);
    (only_symbols && !text.chars().all(|c| "!?&*+=@^".contains(c))) || NEW.is_match(text)
}

/// The last word of the rest of a secret, when the secret that ends line `i` goes on at the start of the next
/// line: the first line runs to the edge and the next one starts with text that is not something of its own.
/// Unlike a key found by its looks, the rest can be any one word here ("staple", "42"). It can also be a button
/// ("Copy"): covering that by mistake costs less than leaving half a password visible.
fn wrapped_rest(lines: &[Line], i: usize, max_gap: f32) -> Option<usize> {
    let (la, lb) = (&lines[i].words, &lines[i + 1].words);
    let (a, b) = (la.last()?, lb.first()?);
    let closing = |t: &str| t.trim_end_matches([',', ';', ')', '}']).ends_with(['"', '\'', '`']);
    let h = a.h.max(b.h);
    // At the start of the line (or further left, for an indented one), or in a column of its own under itself.
    let flush = b.x <= la[0].x + 0.5 * h;
    let hanging = !flush && (b.x - a.x).abs() <= 0.5 * h;
    let gap = b.y - (a.y + a.h);
    let under = (flush || hanging) && b.y > a.y && gap >= -0.2 * h && gap <= 1.5 * h;
    if !under || closing(&a.text) || starts_something_new(&b.text) || !runs_to_the_edge(lines, i, la[0].x.min(b.x)) {
        return None;
    }
    let end = value_end(lb, 0, &[], max_gap);
    // The quote that closes the value is proof enough, whatever comes after it.
    if closing(&b.text) && !b.text.starts_with(['"', '\'', '`']) {
        return Some(0);
    }
    // More words after it are a sentence or other output.
    (end + 1 == lb.len()).then_some(end)
}

/// The widest gap OCR leaves inside an address it split, in line heights. Tesseract gives up to 0.41 next to a dot
/// in a fixed-width font. A space can be as narrow, so the pieces also have to make sense together.
const ADDRESS_GAP: f32 = 0.5;

static COMMON_TLD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(?:com|org|net|edu|gov|info|dev|app|io|[a-z]{2})$").unwrap());

/// The words of the email address that has its `@` in word `k`. OCR can split one at any dot and next to a thin
/// letter ("j", "ane.", "doe@examp", "le.", "com").
fn email_run(words: &[Word], k: usize, used: &[bool]) -> Option<RangeInclusive<usize>> {
    static WHOLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^(?:{})$", EMAIL.as_str())).unwrap());
    if !words[k].text.contains('@') {
        return None;
    }
    let whole = |joined: &str| {
        let t = token(joined).trim_end_matches('.');
        WHOLE.is_match(t.rsplit(['=', ':']).next().unwrap_or(t))
    };
    let mut end = EMAIL.is_match(&words[k].text).then_some(k);
    let mut joined = words[k].text.clone();
    for j in k + 1..words.len().min(k + 6) {
        // "j@mail.", "example." is whole only by chance: "org" comes next. After "com." only a country can.
        let next = &words[j].text;
        let country = next.len() == 2 && next.chars().all(|c| c.is_ascii_lowercase());
        let done = whole(&joined) && (!joined.ends_with('.') || (COMMON_TLD.is_match(joined.trim_end_matches('.')) && !country));
        // Measured against the first piece too: a piece can be as small as its full stop.
        let h = words[k].h.max(words[j - 1].h).max(words[j].h);
        if done || used[j] || words[j].x - (words[j - 1].x + words[j - 1].w) > ADDRESS_GAP * h {
            break;
        }
        joined.push_str(next);
        if whole(&joined) {
            end = Some(j);
        }
    }
    let end = end?;
    let local = |c: char| c.is_ascii_alphanumeric() || "._%+-".contains(c);
    let joint = ['.', '_', '-', '+'];
    let mut start = k;
    // The part before the "@": a piece that ends in a dot or the like, or one whose box runs into the next piece.
    // Another word before the address does neither.
    while start > 0 && start + 5 > k && !used[start - 1] && words[start].text.starts_with(local) {
        let (a, b) = (&words[start - 1], &words[start]);
        let gap = b.x - (a.x + a.w);
        let split = (a.text.ends_with(joint) || b.text.starts_with(joint)) && gap <= ADDRESS_GAP * a.h.max(b.h);
        // "EMAIL=j", "ane.doe@…": a value that starts right before the next piece.
        let value = a.text.rsplit_once(['=', ':']).is_some_and(|(name, v)| !name.is_empty() && !v.is_empty() && v.len() <= 2);
        let split = split || (value && gap <= ADDRESS_GAP * a.h.max(b.h));
        if !a.text.ends_with(local) || !(split || gap < 0.0) {
            break;
        }
        start -= 1;
    }
    Some(start..=end)
}

/// The digits and dots of (a piece of) an IPv4 address, after a label and with misread digits put right: Windows
/// reads "DB_HOST=10.24.8.130" as "DB HOST-IO. 24.8.130", tesseract the 0 of some fonts as "@". `None` for other text.
fn ip_piece(text: &str) -> Option<String> {
    let t = token(text);
    let t = t.rsplit_once(['=', '-', '–', '—']).filter(|(name, _)| name.starts_with(char::is_alphabetic)).map_or(t, |(_, v)| v);
    let digits: String = t
        .chars()
        .map(|c| match c {
            'O' | 'o' | 'Ø' | '@' => '0',
            'I' | 'l' | '|' => '1',
            _ => c,
        })
        .collect();
    let ok = digits.starts_with(|c: char| c.is_ascii_digit() || c == '.') && digits.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | ':' | ','));
    ok.then_some(digits)
}

/// The last word of the IPv4 address that starts in word `k`, also when OCR split it at its dots ("10.", "24.8.130").
fn ip_run(words: &[Word], k: usize, used: &[bool]) -> Option<usize> {
    if is_ip(token(&words[k].text)) {
        return Some(k);
    }
    let mut joined = ip_piece(&words[k].text)?;
    if is_ip(&joined) {
        return Some(k);
    }
    // "1." on its own is the number of a list item ("1. 2.14.3 released").
    if words[k].text.len() == 2 {
        return None;
    }
    for j in k + 1..words.len().min(k + 7) {
        let (a, b) = (&words[j - 1], &words[j]);
        let piece = ip_piece(&b.text)?;
        let split = joined.ends_with('.') || piece.starts_with('.');
        if used[j] || !split || b.x - (a.x + a.w) > ADDRESS_GAP * words[k].h.max(a.h).max(b.h) {
            return None;
        }
        joined.push_str(&piece);
        if is_ip(&joined) {
            return Some(j);
        }
    }
    None
}

/// Puts lines together that OCR cut at a dot inside an address ("ping 192.168.10." and "24 64 bytes" are two lines
/// in the same row for Windows). `None` when there is nothing to join.
fn join_cut_lines(ocr: &OcrResult) -> Option<OcrResult> {
    let follows = |a: &Line, b: &Line| {
        let (Some(a), Some(b)) = (a.words.last(), b.words.first()) else { return false };
        let (h, gap) = (a.h.max(b.h), b.x - (a.x + a.w));
        let row = ((a.y + a.h / 2.0) - (b.y + b.h / 2.0)).abs() < 0.5 * h;
        row && (-0.2 * h..=ADDRESS_GAP * h).contains(&gap) && (a.text.ends_with('.') || b.text.starts_with('.'))
    };
    let mut joined: Option<OcrResult> = None;
    let mut i = 0;
    while i < joined.as_ref().unwrap_or(ocr).lines.len() {
        let lines = &joined.as_ref().unwrap_or(ocr).lines;
        let Some(j) = (0..lines.len()).find(|&j| j != i && follows(&lines[i], &lines[j])) else {
            i += 1;
            continue;
        };
        let out = joined.get_or_insert_with(|| ocr.clone());
        let rest = out.lines.remove(j);
        i -= usize::from(j < i);
        out.lines[i].text = format!("{} {}", out.lines[i].text, rest.text);
        out.lines[i].words.extend(rest.words);
    }
    joined
}

/// Words that say the number after them is a phone number.
const PHONE_LABELS: &[&str] = &[
    "phone", "tel", "telephone", "mobile", "mob", "cellphone", "gsm", "whatsapp", "fax", "telefon", "telefonu",
    "telefone", "telefono", "tlf", "cep", "handy", "mobil", "téléphone", "tél",
];
/// Words that may sit between a label and the number ("Phone number: …").
const PHONE_FILLERS: &[&str] = &["number", "no", "nr", "num", "numara", "numarası"];

/// Dates, IPv4 addresses and versions, and figures grouped in thousands ("1.234.567", also with a sign in
/// front: "+20.000.000"): digit groups that are not phone numbers, even after a label.
static NOT_A_PHONE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^\d{4}[-./]\d{1,2}[-./]\d{1,2}$",
        r"|^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$",
        r"|^\d{1,3}(?:\.\d{1,3}){3}$",
        r"|^\d{1,3}(?:\.\d{3}){2,}$",
    ))
    .unwrap()
});

/// A `+` and a first group that cannot be a country code, with more groups after it ("+1234 5678", "+12 345 678",
/// "+3 1234 5678"): a count, a diff stat or a figure. Codes have 1 to 3 digits, and the only ones that start
/// with a 1 or a 7 are "+1" and "+7", so a lone digit must be one of those. One long group ("+905321234567")
/// is the whole number and is not checked.
fn not_a_country_code(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix('+') else { return false };
    let mut groups = rest.split(|c: char| !c.is_ascii_digit()).filter(|g| !g.is_empty());
    let (Some(first), Some(_)) = (groups.next(), groups.next()) else { return false };
    let valid = match first.len() {
        1 => matches!(first, "1" | "7"),
        2 | 3 => !first.starts_with(['1', '7']),
        _ => false,
    };
    !valid
}

fn word_in(text: &str, list: &[&str]) -> bool {
    let t = text.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
    list.contains(&t.as_str())
}

/// What a word adds to a phone number: digits with the separators numbers are written with, a `+` only first.
fn phone_piece(text: &str) -> Option<&str> {
    let t = text.trim_end_matches(['.', ',', ';', ':']);
    let ok = t.chars().any(|c| c.is_ascii_digit())
        && t.char_indices().all(|(i, c)| c.is_ascii_digit() || matches!(c, '(' | ')' | '-' | '.' | '/') || (c == '+' && i == 0));
    ok.then_some(t)
}

/// A group sitting right beside the one before it: up to four digits, or any length in a number with a country
/// code ("+49 30 12345678", "+44 7700 900123"), where the 15 digit limit ends the number.
fn phone_group(prev: &Word, w: &Word, piece: &str, plus: bool) -> bool {
    let beside = w.x - (prev.x + prev.w) <= prev.h.max(w.h);
    beside && !piece.starts_with('+') && (plus || piece.split(|c: char| !c.is_ascii_digit()).all(|g| g.len() <= 4))
}

/// The rest of a word after an attached label ("Tel:+90 …" gives "+90").
fn after_label(text: &str) -> Option<&str> {
    let (label, rest) = text.split_once([':', '='])?;
    (!label.is_empty() && label.chars().all(|c| c.is_alphabetic() || c == '.') && word_in(label, PHONE_LABELS)).then_some(rest)
}

/// Where a phone number starts at word `i`: the index of its first word, that word's text from the number on,
/// and whether a label vouched for it. The label is the word before the number, or sits in front of it in the
/// same word. Without one the number needs a `+` and a country code.
fn phone_start<'a>(words: &'a [Word], used: &[bool], i: usize) -> Option<(usize, &'a str, bool)> {
    let t = words[i].text.as_str();
    if let Some(p) = after_label(t).and_then(phone_piece) {
        return Some((i, p, true));
    }
    if word_in(t, PHONE_LABELS) {
        let j = if words.get(i + 1).is_some_and(|w| word_in(&w.text, PHONE_FILLERS)) { i + 2 } else { i + 1 };
        let w = words.get(j)?;
        let p = phone_piece(&w.text)?;
        let beside = w.x - (words[j - 1].x + words[j - 1].w) <= words[j - 1].h.max(w.h);
        return (!used[j] && beside).then_some((j, p, true));
    }
    phone_piece(t).filter(|p| p.starts_with('+')).map(|p| (i, p, false))
}

/// Phone numbers, as runs of words. A number is written in groups ("+44 20 7946 0958", "(555) 123-4567") of up to
/// four digits, or longer ones after a country code, and has 7 to 15 digits in all (E.164 allows at most 15); a
/// country code alone needs 8. Dates, versions, IPs and thousands-grouped figures are not numbers. A run ends at
/// the longest prefix that passes.
fn phone_hits(words: &[Word], used: &[bool]) -> Runs {
    let mut out = Vec::new();
    let mut i = 0;
    while i < words.len() {
        let start = if used[i] { None } else { phone_start(words, used, i) };
        let Some((first, text, labelled)) = start else {
            i += 1;
            continue;
        };
        let min = if labelled { 7 } else { 8 };
        let (mut digits, mut raw, mut best) = (0, String::new(), None);
        // One long group ("+905321234567") is the whole number.
        let solid = phone_piece(text).is_some_and(|p| p.split(|c: char| !c.is_ascii_digit()).any(|g| g.len() > 4));
        for k in first..words.len() {
            let t = if k == first { text } else { words[k].text.as_str() };
            let Some(p) = phone_piece(t) else { break };
            if used[k] || (k > first && (solid || !phone_group(&words[k - 1], &words[k], p, text.starts_with('+')))) {
                break;
            }
            digits += p.chars().filter(char::is_ascii_digit).count();
            if digits > 15 {
                break;
            }
            if k > first {
                raw.push(' ');
            }
            raw.push_str(p);
            if digits >= min && !NOT_A_PHONE.is_match(raw.trim_start_matches('+')) && !not_a_country_code(&raw) {
                best = Some(k);
            }
        }
        match best {
            Some(end) => {
                out.push(first..=end);
                i = end + 1;
            }
            None => i += 1,
        }
    }
    out
}

static KEY_BEGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)BEGIN\b[A-Z0-9 ]{0,30}PRIVATE\s+KEY").unwrap());
static KEY_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bEND\b[A-Z0-9 ]{0,30}PRIVATE\s+KEY").unwrap());

/// Inside a key, any line that says "PRIVATE KEY" closes it: OCR may read the dashes and "END" as something
/// else ("-—00 OPENSSH PRIVATE KEY-"), and base64 has no spaces, so a body line never says it.
static KEY_CLOSE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)PRIVATE\s+KEY").unwrap());

/// The lines of each private key between its `-----BEGIN … PRIVATE KEY-----` and `-----END … PRIVATE KEY-----`
/// lines, which stay visible. Every word of those lines belongs to the key, whatever OCR made of it, so
/// they are covered whole instead of word by word. A key whose END line is outside the capture goes on to
/// the end of the OCR result.
fn private_key_blocks(lines: &[Line]) -> Vec<std::ops::Range<usize>> {
    let text: Vec<String> = lines.iter().map(|l| l.words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ")).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if KEY_BEGIN.is_match(&text[i]) && !KEY_END.is_match(&text[i]) {
            let end = (i + 1..lines.len()).find(|&j| KEY_CLOSE.is_match(&text[j])).unwrap_or(lines.len());
            out.push(i + 1..end);
            i = end;
        } else {
            i += 1;
        }
    }
    out
}

/// Names that say the value after them is a secret: a password, secret, token or key, with any prefix
/// ("DB_PASSWORD", "client-secret", "X-API-Key") and in any case.
static SECRET_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^(?:[a-z0-9]+[_.-])*",
        // OCR can drop the "_" ("DBPASSWORD", "AWSSECRETACCESSKEY"), and some names have none ("clientSecret").
        r"(?:[a-z0-9]*(?:password|passwd|secret|(?:secret|api|access|private)[_-]?key)",
        r"|pwd|(?:access|admin|api|auth|bearer|bot|id|refresh|session)?token)$",
    ))
    .unwrap()
});

/// The Turkish names for a password, "şifre" and "parola", with any prefix ("DB_SIFRE") and the endings forms use
/// ("Şifreniz:", "Wi-Fi şifresi:"). Not "şifreleme" (encryption), "şifreli" (encrypted) or "şifreler" (passwords).
/// Matched on [`plain_letters`]. An engine set to English reads the "ş" as "s" or as some sign ("$", "9", "#", "*"),
/// but another letter makes it another word (Italian "cifre").
static TURKISH_SECRET_LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[a-z0-9]+[_.-])*(?:(?:[a-z0-9]*s|\P{L}?)ifre|[a-z0-9]*parola)(?:m|n|si|niz|miz)?$").unwrap());

/// Lower case without the marks of Turkish letters ("ŞİFRE" and "Şifre" give "sifre"), also when the mark is a
/// character of its own.
fn plain_letters(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .map(|c| match c {
            'ş' | 'ș' => 's',
            'ı' => 'i',
            _ => c,
        })
        .collect()
}

/// Whether `name` says on its own that the value after it is a secret.
fn is_secret_name(name: &str) -> bool {
    SECRET_LABEL.is_match(name) || almost_password(name) || {
        let name = plain_letters(name);
        // "Deşifre" is "deciphered".
        TURKISH_SECRET_LABEL.is_match(&name) && !name.starts_with("desifre")
    }
}

/// Whether a name ends in "password" with one letter misread or lost, as Windows does with small capitals
/// ("DBPASSIORD", "SMTPPASSWRD"). A letter too many is not accepted: "passwords" is another word.
fn almost_password(name: &str) -> bool {
    const WORD: &[u8] = b"password";
    let name = name.to_ascii_lowercase();
    let b = name.as_bytes();
    let misread = b.len() >= WORD.len() && b[b.len() - WORD.len()..].iter().zip(WORD).filter(|(a, b)| a != b).count() <= 1;
    let lost = b.len() >= WORD.len() - 1 && {
        let tail = &b[b.len() - (WORD.len() - 1)..];
        (0..WORD.len()).any(|skip| WORD.iter().enumerate().filter(|(i, _)| *i != skip).map(|(_, c)| c).eq(tail))
    };
    misread || lost
}

/// Whether `name`, the text before the `:` or `=` in word `k`, is a label, on its own or together with the
/// words right before it: OCR reads the "_" of "SECRET_KEY" as a space, and people write "API key:".
fn is_secret_label(words: &[Word], k: usize, name: &str) -> bool {
    // At the start: a "_" when OCR splits a name before it ("AWS _SECRET_ACCESS_KEY"), the "+" of a diff, "$" or "--".
    let clean = |t: &str| {
        t.trim_start_matches(|c: char| !c.is_alphanumeric()).trim_end_matches(['"', '\'', '`', ']', ')']).to_string()
    };
    let mut label = clean(name);
    if is_secret_name(&label) {
        return true;
    }
    // "KEY=value" in capitals is a .env line, often one whose first part ("SECRET_") OCR did not read.
    if label == "KEY" && words[k].text.contains("KEY=") {
        return true;
    }
    // Only the two-part names need the word before: "KEY" alone says nothing, "SECRET KEY" does.
    if !label.eq_ignore_ascii_case("key") || k == 0 {
        return false;
    }
    let (a, b) = (&words[k - 1], &words[k]);
    if b.x - (a.x + a.w) > a.h.max(b.h) {
        return false;
    }
    label = format!("{}_{label}", clean(&a.text));
    SECRET_LABEL.is_match(&label)
}

/// Where the "-" is that OCR read for the "=" of a line like "SMTP_PASSWORD=letmein": after a label all in
/// capitals, as in a .env file, with a value that is not. "password-reset" and "PASSWORD-RESET" stay words.
fn misread_separator(text: &str) -> Option<usize> {
    text.char_indices().filter(|(_, c)| matches!(c, '-' | '–' | '—')).map(|(i, _)| i).find(|&i| {
        let (name, value) = (&text[..i], &text[i..]);
        !name.chars().any(char::is_lowercase)
            && value.chars().any(|c| c.is_lowercase() || c.is_ascii_digit())
            && is_secret_name(name)
    })
}

/// Whether a value after a label is worth a box: not empty, not a row of mask characters ("********",
/// "••••"), and not a placeholder ("null", "<token>", "${DB_PASSWORD}").
fn secret_value_ok(value: &str) -> bool {
    let v = value.trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | ',' | ';'));
    let lower = v.to_lowercase();
    let wrapped = [("<", ">"), ("[", "]"), ("{", "}"), ("${", "}"), ("%", "%")].iter().any(|(a, b)| lower.starts_with(a) && lower.ends_with(b));
    v.chars().any(char::is_alphanumeric)
        && !wrapped
        && !lower.starts_with('$')
        && !matches!(lower.as_str(), "null" | "none" | "nil" | "undefined" | "true" | "false" | "redacted")
}

/// The last word of a value that starts in word `first`. OCR sometimes puts a space after a "-" or "_" inside a
/// value ("open-sesame- 77"), or gives one run of text as several words, closer together than any space (up to
/// `max_gap` line heights).
fn value_end(words: &[Word], first: usize, used: &[bool], max_gap: f32) -> usize {
    let mut last = first;
    while last + 1 < words.len() && !used.get(last + 1).is_some_and(|&u| u) {
        let (a, b) = (&words[last], &words[last + 1]);
        let gap = word_gap(a, b);
        // "-p" and "--region" after a space are the next option of a command.
        let option = OPTION.is_match(&b.text) && (is_space(a, b) || wide_as_others(words, last));
        let dash = a.text.ends_with(['-', '_', '—', '–']) || (b.text.starts_with(['-', '_', '—', '–']) && !option);
        let link = ["http://", "https://"].iter().any(|p| b.text.starts_with(p));
        if !((gap <= max_gap && !is_space(a, b)) || (dash && gap <= 1.0)) || option || link || closes_quote(words, last) {
            break;
        }
        last += 1;
    }
    last
}

/// An option of a command: "-p" or "--region", also with the "--" read as one dash.
static OPTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:-[A-Za-z]$|(?:--|[—–]-?)[A-Za-z])").unwrap());

/// Whether the gap after word `i` is like the others on its line. Vision's boxes are so wide that its spaces are
/// only a few pixels, so a narrow gap is no proof that a word was split.
fn wide_as_others(words: &[Word], i: usize) -> bool {
    let mut gaps: Vec<f32> = words.windows(2).map(|p| word_gap(&p[0], &p[1])).collect();
    let gap = gaps[i];
    gaps.sort_by(f32::total_cmp);
    gaps.len() >= 3 && gap >= 0.6 * gaps[gaps.len() / 2]
}

/// Whether word `i` ends with the second quote of a pair opened on this line. What comes after it is not part of
/// the value, however close OCR puts it (`-H "Cookie: a=b" https://example.com`). OCR mixes up the kinds of quote,
/// so they all count as one.
fn closes_quote(words: &[Word], i: usize) -> bool {
    let is_quote = |c: &char| matches!(c, '"' | '\'' | '“' | '”' | '‘' | '’');
    let count = words[..=i].iter().flat_map(|w| w.text.chars()).filter(is_quote).count();
    words[i].text.ends_with(|c| is_quote(&c)) && count >= 2 && count % 2 == 0
}

/// The widest gap inside one run of text. A space in a UI font can be hardly wider.
const SPLIT_GAP: f32 = 0.3;
/// The same after "NAME=value": those lines are in a fixed-width font, where a space is at least 0.7. Tesseract
/// splits such values with gaps of 0.31 and more ("fake-va lue").
const SPLIT_GAP_SETTING: f32 = 0.5;

/// The space between two words on a line, in line heights.
fn word_gap(a: &Word, b: &Word) -> f32 {
    (b.x - (a.x + a.w)) / a.h.max(b.h)
}

/// Whether the gap between two words is a space of a fixed-width font: about as wide as a character. Engines draw
/// boxes of different heights, so [`word_gap`] alone does not tell.
fn is_space(a: &Word, b: &Word) -> bool {
    let chars = a.text.chars().count() + b.text.chars().count();
    word_gap(a, b) > SPLIT_GAP && b.x - (a.x + a.w) > 0.85 * (a.w + b.w) / chars.max(1) as f32
}

/// Whether a value stands out from normal words, for a label without a `:` or `=`: with a digit, two separators
/// ("keyboard-cat-demo") or random characters. Not a number, a date, a link, a word like "Required" or the next
/// label ("City:Ankara", "LOG_LEVEL=debug").
fn stands_out(value: &str) -> bool {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[_.-]*\p{L}[\p{L}_.-]*[:=][^=]").unwrap());
    let v = unquoted(value);
    secret_value_ok(v)
        && v.chars().count() >= 6
        && v.contains(char::is_alphabetic)
        && !v.contains("://")
        && !NAMED.is_match(v)
        && (v.contains(|c: char| c.is_ascii_digit()) || v.matches(['-', '_', '—', '–']).count() >= 2 || looks_random(v))
}

/// Secrets inside a link or after `curl -u`.
static LINK_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        // "postgres://user:password@host": to the last "@", so a password can have one.
        r"(?i)[a-z][a-z0-9+.-]*:/{1,2}[^\s/@:]*:(?P<url>[^\s/]+)@[^\s@]",
        r#"|[?&](?P<name>[a-z0-9_.-]+)=(?P<query>[^\s&"'#]+)"#,
        // Windows reads "curl" as "curt", and "curl.exe" can be split.
        r#"|\bcur[lti1](?:\.\s?exe)?\s(?:.*\s)?(?:[-—–]u|[-—–]{1,2}user)[\s=]+["']?[^\s:"']+:(?P<curl>[^\s"']+)"#,
    ))
    .unwrap()
});

/// The words a secret in a link is in, and the x where it starts and ends. Looked for in the words as OCR gives
/// them, and then with the ones close together as one: a link can be split ("redis://: secret@cache"), and in
/// Vision's boxes a space is not wider than such a split.
fn link_secret_hits(words: &[Word]) -> Vec<(RangeInclusive<usize>, f32, f32)> {
    let mut out = link_secrets_in(words, false);
    for (run, x0, x1) in link_secrets_in(words, true) {
        if !out.iter().any(|(r, ..)| r.start() <= run.end() && run.start() <= r.end()) {
            out.push((run, x0, x1));
        }
    }
    out
}

fn link_secrets_in(words: &[Word], join: bool) -> Vec<(RangeInclusive<usize>, f32, f32)> {
    // The line as text, and for each byte its word and the x and width of its character.
    let mut text = String::new();
    let mut at: Vec<(usize, f32, f32)> = Vec::new();
    let (mut x, mut char_w) = (0.0, 0.0);
    for (k, w) in words.iter().enumerate() {
        if k > 0 && (!join || word_gap(&words[k - 1], w) > SPLIT_GAP_SETTING || is_space(&words[k - 1], w)) {
            text.push(' ');
            at.push((k, w.x, 0.0));
        }
        // Tesseract can give a word a box that runs over the next ones: then the characters are spread over all.
        if k == 0 || words[k - 1].x + words[k - 1].w <= w.x + 0.5 * w.h {
            let (mut end, mut chars) = (k + 1, w.text.chars().count());
            let mut right = w.x + w.w;
            while end < words.len() && words[end].x + 0.5 * words[end].h < right {
                right = right.max(words[end].x + words[end].w);
                chars += words[end].text.chars().count() + 1;
                end += 1;
            }
            (x, char_w) = (w.x, (right - w.x) / chars.max(1) as f32);
        } else {
            x += char_w;
        }
        for c in w.text.chars() {
            text.push(c);
            at.extend(std::iter::repeat_n((k, x, char_w), c.len_utf8()));
            x += char_w;
        }
    }
    LINK_SECRET
        .captures_iter(&text)
        .filter_map(|c| {
            let named = c.name("name").is_none_or(|n| n.as_str().eq_ignore_ascii_case("key") || is_secret_name(n.as_str()));
            let m = c.name("url").or(c.name("query")).or(c.name("curl")).filter(|m| named && secret_value_ok(m.as_str()))?;
            let ((first, x0, w0), (last, x1, w1)) = (at[m.start()], at[m.end() - 1]);
            // A character of margin inside the words: the ":" and "@" around it say nothing.
            let (a, b) = (&words[first], &words[last]);
            Some((first..=last, (x0 - w0).max(a.x), (x1 + 2.0 * w1).min(b.x + b.w)))
        })
        .collect()
}

/// A piece of a line with space around it, as in a table or a form: its line, words and place.
struct Cell {
    line: usize,
    words: RangeInclusive<usize>,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
}

fn cells(lines: &[Line]) -> Vec<Cell> {
    let mut out = Vec::new();
    for (line, l) in lines.iter().enumerate() {
        let mut first = 0;
        for k in 0..l.words.len() {
            if k + 1 == l.words.len() || word_gap(&l.words[k], &l.words[k + 1]) > 1.0 {
                let (x, y, w, h) = union(&l.words[first..=k].iter().collect::<Vec<_>>());
                out.push(Cell { line, words: first..=k, x, y, w, h });
                first = k + 1;
            }
        }
    }
    out
}

/// What a cell is the label of, when it is only a name: "API key", "DB_PASSWORD", "Cookie", "Password *".
fn cell_label(words: &[Word]) -> Option<Label> {
    let mut words: Vec<Word> = words
        .iter()
        .map(|w| {
            // A whole word can be read in look-alike letters ("АРІ key").
            let text: String = w.text.chars().map(|c| latin_lookalike(c).unwrap_or(c)).collect();
            Word { text: text.trim_end_matches([':', '*']).to_string(), ..w.clone() }
        })
        .collect();
    words.retain(|w| !w.text.is_empty());
    let k = words.len().checked_sub(1).filter(|&k| k < 3)?;
    label_kind(&words, k, &words[k].text)
}

/// Values in a table or a form, where the label has no `:` or `=`: in the next column of the same row, or right
/// below the label. Only values that do not look like normal text, see [`stands_out`].
fn cell_secret_hits(lines: &[Line], used: &[Vec<bool>]) -> Vec<(usize, RangeInclusive<usize>)> {
    let cells = cells(lines);
    let words = |c: &Cell| &lines[c.line].words[c.words.clone()];
    let labels: Vec<Option<Label>> = cells.iter().map(|c| cell_label(words(c))).collect();
    let value = |kind: Label, c: &Cell| -> Option<RangeInclusive<usize>> {
        let (all, used, first) = (&lines[c.line].words, &used[c.line], *c.words.start());
        let text = &all[first].text;
        let run = match kind {
            Label::Secret => stands_out(text).then(|| first..=value_end(all, first, used, SPLIT_GAP))?,
            Label::Auth if is_auth_scheme(text) => {
                let ok = c.words.contains(&(first + 1)) && secret_value_ok(&all[first + 1].text);
                ok.then(|| first + 1..=value_end(all, first + 1, used, SPLIT_GAP))?
            }
            Label::Auth => stands_out(text).then_some(first..=first)?,
            Label::Cookie { set } => {
                // OCR can split a pair or read its "=" as a dash, so all of the cell is taken.
                let is_pair = c.words.clone().any(|k| all[k].text.contains(['=', ';']));
                let end = c.words.clone().find(|&k| set && all[k].text.ends_with(';'));
                is_pair.then(|| first..=end.unwrap_or(*c.words.end()))?
            }
        };
        (!used[run.clone()].iter().any(|&u| u)).then_some(run)
    };
    // A made-up value can end like a name ("not-a-real-secret"), but a name with a "_" is the next label.
    let can_be_value = |i: usize| labels[i].is_none() || words(&cells[i]).iter().all(|w| w.text.contains('-') && !w.text.contains('_'));
    let mut out = Vec::new();
    let mut taken = vec![false; cells.len()];
    // Rows first, so that a value is not taken for the label of the one below it.
    for below in [false, true] {
        let mut done = Vec::new();
        for (n, l) in cells.iter().enumerate() {
            let Some(kind) = labels[n].filter(|_| !taken[n] && !used[l.line][*l.words.start()]) else { continue };
            let middle = l.y + l.h / 2.0;
            let others = (0..cells.len()).filter(|&i| i != n && can_be_value(i));
            let found = if below {
                others
                    .filter(|&i| {
                        let c = &cells[i];
                        (c.x - l.x).abs() < 1.5 * l.h && c.y > middle && c.y - (l.y + l.h) < 2.0 * l.h
                    })
                    .min_by(|&a, &b| cells[a].y.total_cmp(&cells[b].y))
            } else {
                others
                    .filter(|&i| {
                        let c = &cells[i];
                        // The boxes of a label and its value can touch.
                        let away = c.x - (l.x + l.w);
                        away > -0.5 * l.h && away < 40.0 * l.h && (c.y + c.h / 2.0 - middle).abs() < 0.6 * l.h.max(c.h)
                    })
                    .min_by(|&a, &b| cells[a].x.total_cmp(&cells[b].x))
            };
            if let Some((i, run)) = found.and_then(|i| Some((i, value(kind, &cells[i])?))) {
                done.extend([n, i]);
                out.push((cells[i].line, run));
            }
        }
        done.into_iter().for_each(|i| taken[i] = true);
    }
    out
}

/// The header that carries credentials, also as "HTTP_AUTHORIZATION" or "Proxy-Authorization".
static AUTH_HEADER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:[a-z0-9]+[_-])*authori[sz]ation$").unwrap());
/// The headers that carry cookies.
static COOKIE_HEADER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:http_)?(set[_-]?)?cookie$").unwrap());

/// What a name in front of a `:` or `=` says about the text after it.
#[derive(Clone, Copy, PartialEq)]
enum Label {
    /// The value is a secret.
    Secret,
    /// A scheme and then the credentials ("Bearer abc123").
    Auth,
    /// "name=value" pairs, or only one with attributes after it in a "Set-Cookie".
    Cookie { set: bool },
}

fn label_kind(words: &[Word], k: usize, name: &str) -> Option<Label> {
    if is_secret_label(words, k, name) {
        return Some(Label::Secret);
    }
    let name = unquoted(name);
    if AUTH_HEADER.is_match(name) {
        return Some(Label::Auth);
    }
    COOKIE_HEADER.captures(name).map(|c| Label::Cookie { set: c.get(1).is_some() })
}

fn unquoted(text: &str) -> &str {
    text.trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | ',' | ';'))
}

/// The word between "Authorization:" and the credentials.
fn is_auth_scheme(text: &str) -> bool {
    matches!(unquoted(text).to_ascii_lowercase().as_str(), "bearer" | "basic" | "token" | "apikey")
}

/// The scope of a PowerShell variable.
static SCOPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^\$(?:env|global|script|local|private):").unwrap());

/// The words a value after a label is in, the x where it starts, and the gap allowed inside it.
struct LabelledValue {
    first: usize,
    last: usize,
    x0: f32,
    max_gap: f32,
}

/// Values after a label such as `password:` or `DB_PASSWORD=`, with the label and the `:` or `=` left out
/// of the box: the first and last word holding the value and the x where the value starts. The value is in the
/// same word ("DB_PASSWORD=x", `"secret":"x"`) or in the next one ("password: x", "password = x"). A label
/// needs its `:` or `=`, so "Forgot password?" is not one, and a value far from its label is not its value.
fn labelled_secret_hits(words: &[Word], used: &[bool]) -> Vec<LabelledValue> {
    // The value that starts `skip` characters into word `j`, or at the start of word `j` after a separator.
    let value_at = |j: usize, skip: usize| -> Option<(usize, usize)> {
        let value: String = words.get(j)?.text.chars().skip(skip).collect();
        (!used[j] && secret_value_ok(&value)).then_some((j, skip))
    };
    let near = |a: usize, b: usize| words[b].x - (words[a].x + words[a].w) <= 3.0 * words[a].h.max(words[b].h);
    let mut out = Vec::new();
    for (k, w) in words.iter().enumerate() {
        if used[k] {
            continue;
        }
        // OCR can read the "-" of a list or a diff as "=" ("=password: x").
        // The name in PowerShell's "$env:DB_PASSWORD" comes after the first ":".
        let scope = SCOPE.find(&w.text).map_or(0, |m| m.end());
        let name_at = scope + w.text[scope..].find(char::is_alphanumeric).unwrap_or(0);
        let sep_at = w.text[name_at..].find([':', '=']).map(|i| i + name_at).or_else(|| misread_separator(&w.text));
        let (label, rest) = match sep_at {
            Some(i) => (&w.text[scope..i], Some(i)),
            None => (&w.text[scope..], None),
        };
        let Some(kind) = label_kind(words, k, label) else { continue };
        let dash = rest.is_some_and(|i| !w.text[i..].starts_with([':', '=']));
        let is_sep = |c: char| matches!(c, ':' | '=' | '>') || (dash && matches!(c, '-' | '–' | '—'));
        let found = match rest {
            // "label:value", "label:" and then the value as the next word
            Some(i) => {
                let after = &w.text[i..];
                let value_start = w.text[..i].chars().count() + after.chars().take_while(|&c| is_sep(c)).count();
                if after.trim_start_matches(is_sep).is_empty() {
                    (k + 1 < words.len() && near(k, k + 1)).then(|| value_at(k + 1, 0)).flatten()
                } else {
                    value_at(k, value_start)
                }
            }
            // "label" and then a word of its own, or one that starts with the separator
            None if k + 1 < words.len() && near(k, k + 1) && words[k + 1].text.starts_with(is_sep) => {
                let sep = &words[k + 1].text;
                let skip = sep.chars().take_while(|&c| is_sep(c)).count();
                if sep.chars().count() == skip {
                    (k + 2 < words.len() && near(k + 1, k + 2)).then(|| value_at(k + 2, 0)).flatten()
                } else {
                    value_at(k + 1, skip)
                }
            }
            None if k + 1 < words.len() && near(k, k + 1) && kind == Label::Secret => {
                let next = &words[k + 1].text;
                if w.text.starts_with("--") || w.text.starts_with(['—', '–']) {
                    // "--token abc", but not "--token --verbose"
                    value_at(k + 1, 0).filter(|_| !next.starts_with(['-', '—', '–']))
                } else if next == "is" && k + 2 < words.len() && near(k + 1, k + 2) && stands_out(&words[k + 2].text) {
                    // "the token is abc-123-x", but not "the password is wrong"
                    value_at(k + 2, 0)
                } else if next.chars().count() >= 8
                    && stands_out(next)
                    && (next.contains(|c: char| c.is_ascii_digit()) || next.trim_end_matches([';', ',']).ends_with(['"', '\'']))
                {
                    // "token abc-1234", or a "=" that OCR did not read
                    value_at(k + 1, 0)
                } else {
                    None
                }
            }
            None => None,
        };
        let Some((mut first, mut skip)) = found else { continue };
        let value: String = words[first].text.chars().skip(skip).collect();
        let next = Some(first + 1).filter(|&n| n < words.len() && near(first, n));
        // Where to look for the end of the value: past the scheme or the other cookies.
        let mut from = first;
        match kind {
            Label::Auth if is_auth_scheme(&value) => {
                let credentials = next.and_then(|n| value_at(n, 0)).filter(|&(n, _)| !is_auth_scheme(&words[n].text));
                let Some(found) = credentials else { continue };
                (first, skip) = found;
                from = first;
            }
            // "Authorization: required" is about the header.
            Label::Auth if !looks_random(&value) => continue,
            Label::Secret if unquoted(&value).eq_ignore_ascii_case("bearer") => {
                let Some((n, _)) = next.and_then(|n| value_at(n, 0)) else { continue };
                from = n;
            }
            Label::Cookie { .. } if !value.contains('=') => continue,
            Label::Cookie { set: false } => {
                while from + 1 < words.len() && !used[from + 1] && near(from, from + 1) && words[from + 1].text.contains(['=', ';']) && !closes_quote(words, from) {
                    from += 1;
                }
            }
            _ => {}
        }
        let setting = first == k && rest.is_some_and(|i| w.text[i..].starts_with('='));
        let max_gap = if setting { SPLIT_GAP_SETTING } else { SPLIT_GAP };
        let last = value_end(words, from, used, max_gap);
        // Characters from the start of the value's first word, counting a space where there is one.
        let chars = words[first..=last].iter().map(|w| w.text.chars().count()).sum::<usize>()
            + words[first..=last].windows(2).filter(|p| word_gap(&p[0], &p[1]) > max_gap).count();
        // Where the value starts is worked out over all those words: the box of each one alone can be well off
        // (tesseract). Half a character of margin, so a value that starts a little early is still covered.
        let w = &words[first];
        let char_w = (words[last].x + words[last].w - w.x) / chars.max(1) as f32;
        let x0 = if skip == 0 { w.x } else { (w.x + char_w * (skip as f32 - 0.5)).max(w.x) };
        out.push(LabelledValue { first, last, x0, max_gap });
    }
    // "Bearer abc123" without its header: only a value that does not look like a word.
    for k in 0..words.len().saturating_sub(1) {
        let v = unquoted(&words[k + 1].text);
        let random = v.len() >= 6 && looks_random(v) && v.chars().any(char::is_alphabetic) && secret_value_ok(v);
        let taken = used[k] || used[k + 1] || out.iter().any(|o: &LabelledValue| (o.first..=o.last).contains(&(k + 1)));
        if unquoted(&words[k].text).eq_ignore_ascii_case("bearer") && random && !taken && near(k, k + 1) {
            let last = value_end(words, k + 1, used, SPLIT_GAP);
            out.push(LabelledValue { first: k + 1, last, x0: words[k + 1].x, max_gap: SPLIT_GAP });
        }
    }
    out
}

/// The custom word list as words, cleaned like the OCR words ("Acme Corp." is `["acme", "corp"]`),
/// longer phrases first, so "Acme Corp" is one box rather than "Acme" and "Corp" apart.
fn custom_entries(words: &[String]) -> Vec<Vec<String>> {
    let mut entries: Vec<Vec<String>> = words
        .iter()
        .map(|entry| entry.split_whitespace().map(bare).filter(|w| !w.is_empty()).collect::<Vec<_>>())
        .filter(|entry| !entry.is_empty())
        .collect();
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.len()));
    entries
}

/// An OCR word without surrounding punctuation, lowercased.
fn bare(text: &str) -> String {
    text.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase()
}

/// True when the OCR word is `entry`, or one of the pieces it splits into on `-` `_` `.` `/` `@` `:`
/// is: "acme" matches "acme-prod-db" and "db.acme.local", but not "pacme" or "acmesoft".
fn word_matches(text: &str, entry: &str) -> bool {
    bare(text) == entry || text.split(['-', '_', '.', '/', '@', ':']).any(|piece| bare(piece) == entry)
}

/// The custom word hits on one line, skipping words another category already covers. A
/// multi-word entry is the same words next to each other on the line, compared whole.
fn custom_word_hits(words: &[Word], entries: &[Vec<String>], used: &mut [bool]) -> Vec<Hit> {
    let mut out = Vec::new();
    for entry in entries {
        if entry.len() > words.len() {
            continue;
        }
        for k in 0..=words.len() - entry.len() {
            let span = k..k + entry.len();
            if used[span.clone()].iter().any(|&u| u) {
                continue;
            }
            let found = if entry.len() == 1 {
                word_matches(&words[k].text, &entry[0])
            } else {
                words[span.clone()].iter().zip(entry).all(|(w, e)| bare(&w.text) == *e)
            };
            if found {
                used[span.clone()].fill(true);
                out.push(hit(Category::CustomWord, &words[span].iter().collect::<Vec<_>>()));
            }
        }
    }
    out
}

/// The Latin letter a Cyrillic or Greek one looks the same as.
fn latin_lookalike(c: char) -> Option<char> {
    Some(match c {
        'А' | 'Α' => 'A', 'В' | 'Β' => 'B', 'С' => 'C', 'Е' | 'Ε' => 'E', 'Н' | 'Η' => 'H', 'І' | 'Ι' => 'I',
        'Ј' => 'J', 'К' | 'Κ' => 'K', 'М' | 'Μ' => 'M', 'Ν' => 'N', 'О' | 'Ο' => 'O', 'Р' | 'Ρ' => 'P',
        'Ѕ' => 'S', 'Т' | 'Τ' => 'T', 'Х' | 'Χ' => 'X', 'У' | 'Υ' => 'Y', 'Ζ' => 'Z',
        'а' => 'a', 'с' => 'c', 'е' => 'e', 'һ' => 'h', 'і' => 'i', 'ј' => 'j', 'о' | 'ο' => 'o', 'р' | 'ρ' => 'p',
        'ѕ' => 's', 'х' => 'x', 'у' => 'y', 'ν' => 'v',
        // Digits read as look-alike letters: Cyrillic Ze for 3, a slashed O for 0.
        'З' | 'з' => '3', 'Ø' | 'ø' => '0',
        // Dashes OCR reads in place of a hyphen ("sk—ant—api03").
        '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
        _ => return None,
    })
}

/// OCR engines sometimes read a Latin letter inside a key as its Cyrillic or Greek twin
/// ("B7nP4wRt5YсЕ6uHs"), or a hyphen as a dash, which would hide the key from the
/// ASCII-only checks. Words that
/// mix such letters with ASCII letters or digits are read as Latin; words written wholly in
/// another script are left alone.
fn fold_lookalikes(text: &str) -> Option<String> {
    let mixed = text.chars().any(|c| c.is_ascii_alphanumeric()) && text.chars().any(|c| latin_lookalike(c).is_some());
    mixed.then(|| text.chars().map(|c| latin_lookalike(c).unwrap_or(c)).collect())
}

/// Adds a hit for each run of `words` and marks its words as covered.
fn cover(
    hits: &mut Vec<Hit>,
    used: &mut [bool],
    words: &[Word],
    category: Category,
    runs: impl IntoIterator<Item = RangeInclusive<usize>>,
) {
    for r in runs {
        used[r.clone()].fill(true);
        hits.push(hit(category, &words[r].iter().collect::<Vec<_>>()));
    }
}

pub fn detect(ocr: &OcrResult, cats: Categories) -> Vec<Hit> {
    let joined = join_cut_lines(ocr);
    let ocr = joined.as_ref().unwrap_or(ocr);
    let mut folded = None;
    for (i, line) in ocr.lines.iter().enumerate() {
        for (j, w) in line.words.iter().enumerate() {
            if let Some(t) = fold_lookalikes(&w.text) {
                folded.get_or_insert_with(|| ocr.clone()).lines[i].words[j].text = t;
            }
        }
    }
    let ocr = folded.as_ref().unwrap_or(ocr);
    let custom = custom_entries(&cats.custom_words);
    let mut hits = Vec::new();
    // Per line, which words are covered by an API key hit (used to follow wrapped keys).
    let mut key_words: Vec<Vec<bool>> = Vec::with_capacity(ocr.lines.len());
    // Lines that end with the value of a label ("DB_PASSWORD=…"), or with more of one: the gap allowed inside it.
    let mut ends_in_value: Vec<Option<f32>> = vec![None; ocr.lines.len()];
    // Per line, which words are already covered by any hit.
    let mut used_lines: Vec<Vec<bool>> = ocr.lines.iter().map(|l| vec![false; l.words.len()]).collect();

    // Private keys first: every line of their body is part of the key, however it looks.
    let mut key_block = vec![false; ocr.lines.len()];
    if cats.api_keys {
        for block in private_key_blocks(&ocr.lines) {
            // Every box is as wide as the key's widest line: OCR can drop the end of a line.
            let words = || ocr.lines[block.clone()].iter().flat_map(|l| &l.words);
            let left = words().map(|w| w.x).fold(f32::MAX, f32::min);
            let right = words().map(|w| w.x + w.w).fold(f32::MIN, f32::max);
            for i in block.clone() {
                key_block[i] = true;
                let line = &ocr.lines[i].words;
                if !line.is_empty() {
                    used_lines[i].fill(true);
                    let h = hit(Category::ApiKey, &line.iter().collect::<Vec<_>>());
                    hits.push(Hit { x: left, w: right - left, ..h });
                }
            }
        }
    }

    // IBANs next, also across lines: their digit groups could otherwise pass as a card number.
    if cats.ibans {
        for (line, used) in ocr.lines.iter().zip(used_lines.iter_mut()) {
            let runs = iban_hits(&line.words, used);
            cover(&mut hits, used, &line.words, Category::Iban, runs);
        }
        for i in 0..ocr.lines.len().saturating_sub(1) {
            let (a, b) = (&ocr.lines[i].words, &ocr.lines[i + 1].words);
            if let Some((ra, rb)) = wrapped_iban(a, &used_lines[i], b, &used_lines[i + 1]) {
                cover(&mut hits, &mut used_lines[i], a, Category::Iban, [ra]);
                cover(&mut hits, &mut used_lines[i + 1], b, Category::Iban, [rb]);
            }
        }
    }

    for (i, (line, used)) in ocr.lines.iter().zip(used_lines.iter_mut()).enumerate() {
        let mut keys = vec![false; line.words.len()];
        if cats.credit_cards {
            let runs = card_hits(&line.words, used);
            cover(&mut hits, used, &line.words, Category::CreditCard, runs);
        }
        // National IDs after cards: the last groups of a long card number can pass as an ID on their own
        // ("4111 1111 1111 1111 110").
        if cats.national_ids {
            let runs = national_id_hits(&line.words, used);
            cover(&mut hits, used, &line.words, Category::NationalId, runs);
        }
        // Before emails: "postgres://user:password@host.com" looks like one.
        if cats.api_keys {
            for (run, x0, x1) in link_secret_hits(&line.words) {
                if used[run.clone()].iter().any(|&u| u) || line.words[run.clone()].iter().any(|w| is_api_key(&w.text)) {
                    continue;
                }
                used[run.clone()].fill(true);
                hits.push(Hit { x: x0, w: x1 - x0, ..hit(Category::ApiKey, &line.words[run].iter().collect::<Vec<_>>()) });
            }
        }
        for k in 0..line.words.len() {
            let w = &line.words[k];
            if used[k] {
                continue;
            }
            if cats.emails && let Some(run) = email_run(&line.words, k, used) {
                cover(&mut hits, used, &line.words, Category::Email, [run]);
                continue;
            }
            if cats.ip_addresses && let Some(end) = ip_run(&line.words, k, used) {
                cover(&mut hits, used, &line.words, Category::IpAddress, std::iter::once(k..=end));
                continue;
            }
            let category = if cats.ip_addresses && is_ip(token(&w.text)) {
                Some(Category::IpAddress)
            } else if cats.api_keys && is_api_key(&w.text) {
                Some(Category::ApiKey)
            } else {
                None
            };
            if let Some(c) = category {
                let idx = if c == Category::ApiKey { with_adjacent_pieces(&line.words, k) } else { vec![k] };
                for &j in &idx {
                    used[j] = true;
                    keys[j] = c == Category::ApiKey;
                }
                hits.push(hit(c, &idx.iter().map(|&j| &line.words[j]).collect::<Vec<_>>()));
            }
        }
        // Values after "password:" and the like, last of these so that what another category found stays.
        if cats.api_keys {
            for LabelledValue { first, last, x0, max_gap } in labelled_secret_hits(&line.words, used) {
                used[first..=last].fill(true);
                if last + 1 == line.words.len() {
                    ends_in_value[i] = Some(max_gap);
                }
                let h = hit(Category::ApiKey, &line.words[first..=last].iter().collect::<Vec<_>>());
                hits.push(Hit { x: x0, w: h.x + h.w - x0, ..h });
            }
        }
        if cats.phones {
            let runs = phone_hits(&line.words, used);
            cover(&mut hits, used, &line.words, Category::Phone, runs);
        }
        if !custom.is_empty() {
            hits.extend(custom_word_hits(&line.words, &custom, used));
        }
        key_words.push(keys);
    }

    if cats.api_keys {
        for (i, run) in cell_secret_hits(&ocr.lines, &used_lines) {
            if used_lines[i][run.clone()].iter().any(|&u| u) {
                continue;
            }
            let words = &ocr.lines[i].words;
            if run.end() + 1 == words.len() {
                ends_in_value[i] = Some(SPLIT_GAP);
            }
            cover(&mut hits, &mut used_lines[i], words, Category::ApiKey, [run]);
        }
    }

    // A key or a labelled value that does not fit on one line continues at the start of the next one.
    if cats.api_keys {
        for i in 0..ocr.lines.len().saturating_sub(1) {
            let (la, lb) = (&ocr.lines[i].words, &ocr.lines[i + 1].words);
            let (Some(a), Some(b)) = (la.last(), lb.first()) else { continue };
            let ai = la.len() - 1;
            if key_block[i] || key_block[i + 1] || key_words[i + 1][0] {
                continue;
            }
            let tail = token(&a.text);
            let a_is_key = key_words[i][ai];
            // By its looks: more of a key, or two halves that are a key together.
            let looks_like_more = wraps_onto(a, b)
                && tokenish(tail)
                && tokenish(&b.text)
                && looks_random(&b.text)
                && (a_is_key || (!starts_a_setting(&b.text) && is_api_key(&format!("{tail}{}", b.text))));
            let idx = if looks_like_more {
                with_adjacent_pieces(lb, 0)
            } else if (a_is_key || ends_in_value[i].is_some())
                && !used_lines[i + 1][0]
                && let Some(end) = wrapped_rest(&ocr.lines, i, ends_in_value[i].unwrap_or(SPLIT_GAP))
            {
                (0..=end).collect()
            } else {
                continue;
            };
            if !a_is_key && ends_in_value[i].is_none() {
                key_words[i][ai] = true;
                hits.push(hit(Category::ApiKey, &[a]));
            }
            // The rest is followed the same way, so a secret can go on over any number of lines.
            if a_is_key || ends_in_value[i].is_none() {
                for &j in &idx {
                    key_words[i + 1][j] = true;
                }
            }
            if idx.len() == lb.len() {
                ends_in_value[i + 1] = ends_in_value[i + 1].or(ends_in_value[i]);
            }
            hits.push(hit(Category::ApiKey, &idx.iter().map(|&j| &lb[j]).collect::<Vec<_>>()));
        }
    }
    hits
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ocr::Line;

    fn line(words: &[&str]) -> Line {
        let mut x = 0.0;
        let words: Vec<Word> = words
            .iter()
            .map(|t| {
                let w = Word { text: t.to_string(), x, y: 10.0, w: t.len() as f32 * 10.0, h: 20.0 };
                x += w.w + 10.0;
                w
            })
            .collect();
        Line { text: String::new(), words }
    }

    fn cats_found(words: &[&str]) -> Vec<Category> {
        detect(&OcrResult { lines: vec![line(words)] }, Categories::default()).into_iter().map(|h| h.category).collect()
    }


    /// Lines one under the other, so each has its own y.
    fn stacked(lines: &[&[&str]]) -> OcrResult {
        let lines = lines
            .iter()
            .enumerate()
            .map(|(i, words)| {
                let mut l = line(words);
                l.words.iter_mut().for_each(|w| w.y += 40.0 * i as f32);
                l
            })
            .collect();
        OcrResult { lines }
    }

    fn word_covered(hits: &[Hit], w: &Word) -> bool {
        hits.iter().any(|h| covers(h, w))
    }

    fn line_covered(hits: &[Hit], l: &Line) -> bool {
        !l.words.is_empty() && l.words.iter().all(|w| word_covered(hits, w))
    }

    fn line_untouched(hits: &[Hit], l: &Line) -> bool {
        l.words.iter().all(|w| !hits.iter().any(|h| h.y < w.y + w.h && h.y + h.h > w.y && h.x < w.x + w.w && h.x + h.w > w.x))
    }

    #[test]
    fn private_key_body_is_covered_between_begin_and_end() {
        let ocr = stacked(&[
            &["$", "cat", "id_demo"],
            &["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"],
            &["ZmFrZS1rZXktZm9yLWx1bWVsYS10ZXN0cy1vbmx5LW5vdC1h"],
            &["dGhpcy1pcy1mYWtl", "AAAA", "ZGVtbw"], // split into words
            &["b3Bl|nNzaC1r#Zrt", "l1I0O", "x"],   // OCR noise: nothing here looks like a key
            &["Zm9v=="],                           // a short last line
            &["-----END", "OPENSSH", "PRIVATE", "KEY-----"],
            &["$"],
        ]);
        let hits = detect(&ocr, Categories::default());
        for i in [2, 3, 4, 5] {
            assert!(line_covered(&hits, &ocr.lines[i]), "line {i} not covered: {hits:?}");
        }
        // The BEGIN and END lines and everything around the key stay as they are.
        for i in [0, 1, 6, 7] {
            assert!(line_untouched(&hits, &ocr.lines[i]), "line {i} covered: {hits:?}");
        }
        assert!(hits.len() == 4 && hits.iter().all(|h| h.category == Category::ApiKey), "{hits:?}");
    }

    #[test]
    fn private_key_whose_end_line_is_outside_the_capture_is_covered_to_the_end() {
        let ocr = stacked(&[
            &["Key:"],
            &["-----BEGIN", "RSA", "PRIVATE", "KEY-----"],
            &["ZmFrZS1rZXktZm9y", "ZGVtbw"],
            &["x1"],
        ]);
        let hits = detect(&ocr, Categories::default());
        assert!(line_covered(&hits, &ocr.lines[2]) && line_covered(&hits, &ocr.lines[3]), "{hits:?}");
        assert!(line_untouched(&hits, &ocr.lines[0]) && line_untouched(&hits, &ocr.lines[1]), "{hits:?}");
    }

    #[test]
    fn a_private_key_ends_at_an_end_line_ocr_misread() {
        // As Windows reads it: the dashes and "END" come out as something else.
        let ocr = stacked(&[
            &["-—BEGIN", "OPENSSH", "PRIVATE", "KEY—"],
            &["ZmFrZS1h"],
            &["-—00", "OPENSSH", "PRIVATE", "KEY-"],
            &["user@demo:•"],
        ]);
        let hits = detect(&ocr, Categories::default());
        assert!(line_covered(&hits, &ocr.lines[1]), "{hits:?}");
        assert!([0, 2, 3].iter().all(|&i| line_untouched(&hits, &ocr.lines[i])), "{hits:?}");
    }

    #[test]
    fn private_key_boxes_are_as_wide_as_the_widest_line() {
        // OCR dropped the end of the second line; its box still reaches as far as the first one's.
        let ocr = stacked(&[&["-----BEGIN", "PRIVATE", "KEY-----"], &["ZmFrZS1h", "ZmFrZS1hZmFrZS1h"], &["ZmFrZS1h"]]);
        let hits = detect(&ocr, Categories::default());
        assert!(hits.len() == 2 && hits[0].x == hits[1].x && hits[0].w == hits[1].w, "{hits:?}");
    }

    #[test]
    fn two_private_keys_and_the_text_between_them() {
        let ocr = stacked(&[
            &["-----BEGIN", "PRIVATE", "KEY-----"],
            &["ZmFrZS1h"],
            &["-----END", "PRIVATE", "KEY-----"],
            &["a", "note", "between"],
            &["-----BEGIN", "ENCRYPTED", "PRIVATE", "KEY-----"],
            &["ZmFrZS1i"],
            &["-----END", "ENCRYPTED", "PRIVATE", "KEY-----"],
        ]);
        let hits = detect(&ocr, Categories::default());
        assert!(line_covered(&hits, &ocr.lines[1]) && line_covered(&hits, &ocr.lines[5]), "{hits:?}");
        for i in [0, 2, 3, 4, 6] {
            assert!(line_untouched(&hits, &ocr.lines[i]), "line {i} covered: {hits:?}");
        }
    }

    #[test]
    fn only_private_keys_cover_a_block() {
        for kind in [&["PUBLIC", "KEY-----"][..], &["CERTIFICATE-----"], &["SSH2", "PUBLIC", "KEY-----"]] {
            let mut begin = vec!["-----BEGIN"];
            begin.extend_from_slice(kind);
            let ocr = stacked(&[&begin, &["QUJDREVG"], &["-----END", "CERTIFICATE-----"]]);
            assert!(detect(&ocr, Categories::default()).is_empty(), "{kind:?}");
        }
        // A short base64 line on its own is not a key.
        assert!(cats_found(&["ZmFrZS1h"]).is_empty());
    }

    #[test]
    fn private_key_blocks_follow_the_api_key_switch() {
        let ocr = stacked(&[&["-----BEGIN", "PRIVATE", "KEY-----"], &["ZmFrZS1h"], &["-----END", "PRIVATE", "KEY-----"]]);
        assert!(detect(&ocr, Categories { api_keys: false, ..Default::default() }).is_empty());
    }

    #[test]
    fn a_key_line_is_not_joined_to_the_end_line_as_a_wrapped_key() {
        // The last body line and "-----END" could pass for a key split over two lines; they are not.
        let ocr = stacked(&[
            &["-----BEGIN", "PRIVATE", "KEY-----"],
            &["aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI3kM5oQ7sU9wY1"],
            &["-----END", "PRIVATE", "KEY-----"],
        ]);
        let hits = detect(&ocr, Categories::default());
        assert!(hits.len() == 1 && line_covered(&hits, &ocr.lines[1]) && line_untouched(&hits, &ocr.lines[2]), "{hits:?}");
    }

    /// The boxes for one line of words, and that line.
    fn secret_hits(words: &[&str]) -> (Line, Vec<Hit>) {
        let l = line(words);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        (l, hits)
    }

    #[test]
    fn the_value_after_a_label_is_covered_and_the_label_is_not() {
        // (the words, the index of the word the value is in)
        for (words, value) in [
            (&["password:", "hunter2"][..], 1),
            (&["Password", ":", "hunter2"], 2),
            (&["password", "=", "hunter2"], 2),
            (&["password", "=hunter2"], 1),
            (&["DB_PASSWORD=Tr0ub4dor&3"], 0),
            (&["DBPASSWORD=Tr0ub4dor&3"], 0), // the "_" lost by OCR
            (&["clientSecret:", "abc123"], 1),
            // As Windows reads .env files: "_" as a space or lost, one letter of a name wrong or missing.
            (&["SECRET", "KEY=abc123"], 1),
            (&["AWS", "SECRET", "ACCESS", "KEY=abc123"], 3),
            (&["API", "key:", "abc123"], 2),
            (&["KEY=not-a-real-secret-42"], 0),
            (&["AWSSECRETACCESSKEY=abc123"], 0),
            (&["AWS", "_SECRET_ACCESS_KEY=abc123"], 1),
            (&["accessToken:", "abc123"], 1),
            (&["DBPASSIORD=abc123"], 0),
            (&["SMTPPASSWRD=abc123"], 0),
            (&["PASSUORD=abc123"], 0),
            (&["DB_PASSWORD:", "Tr0ub4dor&3"], 1),
            (&["\"secret\":", "\"abc123\","], 1),
            (&["\"secret\":\"abc123\","], 0),
            (&["client-secret:", "abc123"], 1),
            (&["X-API-Key:", "abc123"], 1),
            (&["api_key", "=", "'abc123'"], 2),
            (&["APIKEY=abc123"], 0),
            (&["access_key:", "abc123"], 1),
            (&["SECRET_KEY=abc123"], 0),
            (&["pwd=abc123"], 0),
            (&["passwd:", "abc123"], 1),
            (&["refresh_token:", "abc123"], 1),
        ] {
            let (l, hits) = secret_hits(words);
            assert!(hits.len() == 1 && hits[0].category == Category::ApiKey, "{words:?}: {hits:?}");
            let v = &l.words[value];
            assert!((hits[0].x + hits[0].w - (v.x + v.w)).abs() < 0.5 && hits[0].x >= v.x - 0.5, "{words:?}: the box does not end the value: {hits:?}");
            // The label stays visible: in words of its own, and in the same word apart from a margin of half a character.
            for (i, w) in l.words.iter().enumerate().filter(|(i, _)| *i < value) {
                assert!(!word_covered(&hits, w), "{words:?}: label word {i} covered: {hits:?}");
            }
            if words[value].contains(['=', ':']) && !words[value].starts_with(['=', ':']) {
                let sep = words[value].find(['=', ':']).unwrap();
                let char_w = v.w / words[value].chars().count() as f32;
                assert!(hits[0].x >= v.x + sep as f32 * char_w - char_w, "{words:?}: the box starts too early: {hits:?}");
            }
        }
    }

    #[test]
    fn the_value_after_a_turkish_label_is_covered_and_the_label_is_not() {
        for label in [
            "Şifre", "şifre", "ŞİFRE", "ŞIFRE", "Sifre", "sifre", "SIFRE", "SİFRE", "S\u{327}ifre", "S\u{327}I\u{307}FRE", "$ifre", "5ifre",
            // As Windows reads them with English text recognition.
            "9ifreniz", "*ifreniz", "#ifresi", "*ifresi", "$iFRE", "DB_$IFRE", "ifre",
            "Şifrem", "Şifren", "Şifreniz", "Şifremiz", "şifresi", "Parola", "parola", "PAROLA", "Parolam", "Parolan", "Parolanız",
            "PAROLANIZ", "Parolamız", "DB_SIFRE", "db_şifre", "DBSIFRE", "SMTP_PAROLA", "smtp.parola", "wifi-sifresi",
        ] {
            for (words, value) in [
                (vec![format!("{label}:"), "Ankara2024".into()], 1),
                (vec![label.to_string(), ":".into(), "Ankara2024".into()], 2),
                (vec!["Yeni".into(), format!("{label}:"), "ankara".into()], 2),
                (vec![format!("{label}=Ankara2024")], 0),
                (vec![format!("\"{label}\":"), "\"Ankara2024\",".into()], 1),
            ] {
                let words: Vec<&str> = words.iter().map(String::as_str).collect();
                let (l, hits) = secret_hits(&words);
                assert!(hits.len() == 1 && hits[0].category == Category::ApiKey, "{words:?}: {hits:?}");
                let v = &l.words[value];
                assert!((hits[0].x + hits[0].w - (v.x + v.w)).abs() < 0.5 && hits[0].x >= v.x - 0.5, "{words:?}: {hits:?}");
                assert!(l.words[..value].iter().all(|w| !word_covered(&hits, w)), "{words:?}: {hits:?}");
            }
        }
    }

    #[test]
    fn turkish_text_about_passwords_is_not_a_label() {
        for words in [
            &["Şifre", "sıfırlama"][..],
            &["Şifremi", "unuttum"],
            &["Şifrenizi", "mi", "unuttunuz?"],
            &["Şifre:"],
            &["Şifre:", "********"],
            &["Parola:", "••••••"],
            &["Şifreleme:", "AES-256"],
            &["Şifreli:", "evet"],
            &["Şifreler:", "12"],
            &["Parolalar:", "12"],
            &["Parola", "uzunluğu:", "8"],
            &["SIFRELEME=aes"],
            &["Deşifre", "edildi"],
            &["Deşifre:", "evet"],
            &["Cifre:", "12"],
            &["$ifreleme:", "AES-256"],
            &["Parolayı", "değiştir"],
            &["parola-sifirlama"],
            &["Şehir:", "Ankara"],
        ] {
            let (_, hits) = secret_hits(words);
            assert!(hits.is_empty(), "{words:?}: {hits:?}");
        }
    }

    #[test]
    fn a_turkish_password_that_wraps_is_covered_and_the_next_label_is_not() {
        for next in ["Şehir:Ankara", "Şehir: Ankara", "İl:", "Ülke=TR"] {
            let ocr = terminal(&["Wi-Fi şifresi: misafir-agi-uydur", "ma-parola", next]);
            let hits = detect(&ocr, Categories::default());
            assert!(line_covered(&hits, &ocr.lines[1]), "{next}: {hits:?}");
            assert!(line_untouched(&hits, &ocr.lines[2]), "{next}: {hits:?}");
            let ocr = terminal(&["Wi-Fi şifresi: misafir-agi-uydurma", next]);
            assert!(line_untouched(&detect(&ocr, Categories::default()), &ocr.lines[1]), "{next}");
        }
    }

    #[test]
    fn an_equals_sign_read_as_a_dash_still_separates_label_and_value() {
        for word in ["SMTPPASSWORD-Ietmein_please", "DB_PASSWORD—hunter2", "JWT_SECRET-abc-def"] {
            let (l, hits) = secret_hits(&[word]);
            assert!(hits.len() == 1 && hits[0].category == Category::ApiKey, "{word}: {hits:?}");
            let (w, char_w) = (&l.words[0], l.words[0].w / word.chars().count() as f32);
            let dash = word.chars().position(|c| matches!(c, '-' | '—')).unwrap() as f32;
            // From about the dash to the end of the word.
            assert!((hits[0].x - (w.x + (dash + 0.5) * char_w)).abs() < 1.0, "{word}: {hits:?}");
            assert!((hits[0].x + hits[0].w - (w.x + w.w)).abs() < 0.5, "{word}: {hits:?}");
        }
    }

    #[test]
    fn a_value_ocr_split_at_a_dash_is_covered_to_its_end() {
        for words in [&["ADMIN_TOKEN=open-sesame-", "77"][..], &["password:", "open", "-sesame-", "77"]] {
            let (l, hits) = secret_hits(words);
            assert!(word_covered(&hits, l.words.last().unwrap()), "{words:?}: {hits:?}");
        }
        // Without a dash at the split, the next word is other text.
        let (l, hits) = secret_hits(&["password:", "hunter2", "expires"]);
        assert!(hits.len() == 1 && !word_covered(&hits, &l.words[2]), "{hits:?}");
    }

    /// Words with the boxes OCR gave them, as (text, x, right edge).
    fn boxed(words: &[(&str, f32, f32)]) -> Line {
        let words: Vec<Word> = words.iter().map(|&(t, x, r)| Word { text: t.into(), x, y: 10.0, w: r - x, h: 16.0 }).collect();
        Line { text: words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" "), words }
    }

    #[test]
    fn a_value_in_several_words_is_one_box_from_its_first_letter() {
        // Boxes as tesseract gives them on env-dark-125.png: the first word reaches over part of the second.
        for (l, value) in [
            (boxed(&[("SMTP_PASSWORD=letmein_", 23.0, 272.0), ("please", 275.0, 292.0)]), 157.0),
            (boxed(&[("DB_PASSWORD=f", 23.0, 157.0), ("ake", 159.0, 176.0), ("-password-123", 179.0, 302.0)]), 138.0),
        ] {
            let end = l.words.last().map(|w| w.x + w.w).unwrap();
            let hits = detect(&OcrResult { lines: vec![l] }, Categories::default());
            assert_eq!(hits.len(), 1, "{hits:?}");
            assert!(hits[0].x <= value && hits[0].x > value - 15.0, "starts at {} for {value}", hits[0].x);
            assert!((hits[0].x + hits[0].w - end).abs() < 0.5, "{hits:?}");
        }
    }

    #[test]
    fn a_setting_split_by_a_gap_narrower_than_a_space_is_covered_whole() {
        // Boxes as tesseract gives them on wrap-words-125.png: 8 px inside the value, where a space takes 12.
        let mut l = boxed(&[("SMTP_PASSWORD=fake-va", 17.0, 238.0), ("Lue-for-a-test", 246.0, 390.0), ("later", 402.0, 450.0)]);
        l.words[0].h = 26.0;
        l.words[1].h = 18.0;
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert!(hits.len() == 1 && word_covered(&hits, &l.words[1]) && !word_covered(&hits, &l.words[2]), "{hits:?}");
        // In running text that gap can be a space.
        let l = boxed(&[("password:", 17.0, 90.0), ("hunter2", 96.0, 150.0), ("expires", 156.0, 210.0)]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert!(word_covered(&hits, &l.words[1]) && !word_covered(&hits, &l.words[2]), "{hits:?}");
    }

    #[test]
    fn a_key_label_far_to_the_left_is_not_joined() {
        let mut l = line(&["Secret", "key:", "abc123"]);
        l.words[1].x += 200.0;
        l.words[2].x += 200.0;
        assert!(detect(&OcrResult { lines: vec![l] }, Categories::default()).is_empty());
    }

    #[test]
    fn the_next_setting_is_not_the_rest_of_a_value() {
        // Together the value and the line under it look like one long random key.
        let mut ocr = stacked(&[&["DEV_JWT", "SECRET=made-up-va1ue-on1y"], &["DEVLOGLEVEL-debug"]]);
        ocr.lines[1].words[0].y = ocr.lines[0].words[0].y + 25.0;
        let hits = detect(&ocr, Categories::default());
        assert!(line_untouched(&hits, &ocr.lines[1]), "{hits:?}");
        assert_eq!(hits.len(), 1, "only the value itself: {hits:?}");
    }

    #[test]
    fn a_label_without_a_real_value_is_not_covered() {
        for words in [
            &["password:"][..],
            &["Enter", "your", "password:"],
            &["password:", "********"],
            &["Password", ":", "••••••"],
            &["password:", "\"\""],
            &["password:", "null"],
            &["token:", "<token>"],
            &["password:", "${DB_PASSWORD}"],
            &["secret:", "[REDACTED]"],
            &["password:", "true"],
            // Not labels: no ":" or "=", or more than a label and a prefix.
            &["Forgot", "password?"],
            &["Change", "password"],
            &["Password", "reset", "link"],
            &["token", "ring", "network"],
            &["password_min_length:", "8"],
            &["secrets:", "abc123"],
            &["key:", "abc123"],
            &["Foreign", "key:", "user_id"],
            &["PASSWORD", "MIN", "LENGTH=8"],
            &["passport:", "abc123"],
            &["passwords:", "abc123"],
            &["maxtoken:", "4096"],
            // A "-" is only the "=" of a .env line after a name in capitals, before a value that is not.
            &["password-reset"],
            &["PASSWORD-RESET"],
            &["token-based"],
            &["SECRET-"],
            &["passwords", "=", "abc123"],
            &["http://example.com/password", "abc123"],
        ] {
            let (_, hits) = secret_hits(words);
            assert!(hits.is_empty(), "{words:?}: {hits:?}");
        }
    }

    #[test]
    fn a_value_far_from_its_label_is_not_its_value() {
        // In a table the columns can be far apart, so there it depends on what the value looks like.
        for (value, away, covered) in [("hunter2", 400.0, true), ("settings", 400.0, false), ("hunter2", 1000.0, false)] {
            let mut l = line(&["password:", value]);
            l.words[1].x += away;
            let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
            assert_eq!(word_covered(&hits, &l.words[1]), covered, "{value} at {away}: {hits:?}");
        }
    }

    #[test]
    fn what_another_category_found_after_a_label_stays_that_category() {
        assert_eq!(cats_found(&["password:", "jane@example.com"]), vec![Category::Email]);
        assert_eq!(cats_found(&["token=ghp_1234567890abcdefghijABCDEFGHIJ"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["API_KEY:", "sk-live-9fJ2kLm8QpRt5vXz1aBc"]), vec![Category::ApiKey]);
    }

    #[test]
    fn labelled_values_follow_the_api_key_switch() {
        let l = line(&["password:", "hunter2"]);
        assert!(detect(&OcrResult { lines: vec![l] }, Categories { api_keys: false, ..Default::default() }).is_empty());
    }

    /// Words as (text, x, y), each on a line of its own as in a table, 10 px a character and 20 px high.
    fn placed(items: &[(&str, f32, f32)]) -> OcrResult {
        let lines = items
            .iter()
            .map(|&(text, x, y)| {
                let mut at = x;
                let words = text
                    .split(' ')
                    .map(|t| {
                        let w = Word { text: t.into(), x: at, y, w: t.chars().count() as f32 * 10.0, h: 20.0 };
                        at += w.w + 8.0;
                        w
                    })
                    .collect();
                Line { text: text.into(), words }
            })
            .collect();
        OcrResult { lines }
    }

    /// The texts of the words that are covered.
    fn covered_words(ocr: &OcrResult) -> Vec<String> {
        let hits = detect(ocr, Categories::default());
        ocr.lines.iter().flat_map(|l| &l.words).filter(|w| word_covered(&hits, w)).map(|w| w.text.clone()).collect()
    }

    #[test]
    fn a_value_in_the_next_column_is_covered() {
        for name in ["DATABASE_PASSWORD", "API key", "Client secret", "X-Api-Key", "АРІ key", "Password *", "Şifre", "token:"] {
            for value in ["fake-password-123", "keyboard-cat-demo", "Autumn2026"] {
                let ocr = placed(&[("Region", 0.0, 0.0), ("eu-west-1", 400.0, 0.0), (name, 0.0, 40.0), (value, 400.0, 43.0), ("Port", 0.0, 80.0), ("app-8080-x", 400.0, 80.0)]);
                assert_eq!(covered_words(&ocr), [value], "{name}");
            }
        }
        let headers = placed(&[
            ("Authorization", 0.0, 0.0), ("Bearer madeup", 300.0, 0.0),
            ("Cookie", 0.0, 40.0), ("sid=x; theme=dark", 300.0, 40.0),
            ("Set-Cookie", 0.0, 80.0), ("id=y; Path=/", 300.0, 80.0),
        ]);
        assert_eq!(covered_words(&headers), ["madeup", "sid=x;", "theme=dark", "id=y;"]);
        // As Windows reads it, and a column about cookies.
        let ocr = placed(&[("Cookie", 0.0, 0.0), ("Sid—abcl 23demo; theme—dark", 300.0, 0.0)]);
        assert_eq!(covered_words(&ocr), ["Sid—abcl", "23demo;", "theme—dark"]);
        assert!(covered_words(&placed(&[("Cookie", 0.0, 0.0), ("Keeps you signed in", 300.0, 0.0)])).is_empty());
    }

    #[test]
    fn a_value_in_the_next_column_is_covered_when_ocr_gives_the_row_as_one_line() {
        let mut ocr = placed(&[("Password", 0.0, 0.0), ("made-up-value", 300.0, 0.0)]);
        let value = ocr.lines.pop().unwrap();
        ocr.lines[0].words.extend(value.words);
        assert_eq!(covered_words(&ocr), ["made-up-value"]);
    }

    #[test]
    fn a_value_below_its_label_is_covered() {
        let form = placed(&[
            ("Store name", 0.0, 0.0), ("demo-shop-42", 10.0, 35.0),
            ("API key", 0.0, 80.0), ("demo-key-in-form", 10.0, 115.0),
            ("Password", 0.0, 160.0), ("Autumn2026demo", 10.0, 195.0),
            ("Save changes", 10.0, 240.0),
        ]);
        assert_eq!(covered_words(&form), ["demo-key-in-form", "Autumn2026demo"]);
        // Values that end like a label, one below the other.
        let rows = placed(&[
            ("STRIPE_SECRET", 0.0, 0.0), ("not-a-real-secret", 300.0, 0.0),
            ("REGION", 0.0, 35.0), ("eu-west-1", 300.0, 35.0),
        ]);
        assert_eq!(covered_words(&rows), ["not-a-real-secret"]);
        // Two labels next to each other, each with its value below.
        let columns = placed(&[("API key", 0.0, 0.0), ("Password", 300.0, 0.0), ("made-up-1", 5.0, 35.0), ("made-up-2", 305.0, 35.0)]);
        assert_eq!(covered_words(&columns), ["made-up-1", "made-up-2"]);
    }

    #[test]
    fn normal_text_next_to_or_below_a_label_is_left_alone() {
        for value in ["Required", "Change", "Never expires", "12", "2026-12-27", "••••••••", "<your-token-1>", "Two-factor", "Sign in", "https://example.com/v2"] {
            let ocr = placed(&[("Password", 0.0, 0.0), (value, 300.0, 0.0), (value, 0.0, 35.0)]);
            assert!(covered_words(&ocr).is_empty(), "{value}: {:?}", covered_words(&ocr));
        }
        // Too far below, or in another column.
        let ocr = placed(&[("Password", 0.0, 0.0), ("build-42-ok", 0.0, 90.0), ("build-43-ok", 100.0, 35.0)]);
        assert!(covered_words(&ocr).is_empty());
        // A sentence that ends in a label, and a setting that only starts with one.
        for label in ["Did you reset the password", "PASSWORD_MIN_LENGTH", "Password policy", "Cookie policy", "Public key"] {
            let ocr = placed(&[(label, 0.0, 0.0), ("demo-value-42", 600.0, 0.0), ("demo-value-43", 0.0, 35.0)]);
            assert!(covered_words(&ocr).is_empty(), "{label}: {:?}", covered_words(&ocr));
        }
    }

    /// The characters of a line of fixed-width text that are covered, 8 px each.
    fn covered_text(text: &str) -> String {
        let hits = detect(&terminal(&[text]), Categories::default());
        let mid = |i: usize| i as f32 * 8.0 + 4.0;
        text.chars().enumerate().filter(|&(i, _)| hits.iter().any(|h| h.x <= mid(i) && mid(i) <= h.x + h.w)).map(|(_, c)| c).collect()
    }

    #[test]
    fn the_password_in_a_link_is_covered_and_the_host_is_not() {
        for (text, secret) in [
            ("psql postgres://shop:madeup@db.local:5432/shop", "madeup"),
            ("DATABASE_URL=mysql://root:p@ss@db.example.com/x", "p@ss"),
            ("redis://:cache-demo@cache:6379", "cache-demo"),
            ("git clone https://demo:made-up@example.com/a.git", "made-up"),
            ("https://example.com/hook?id=4&token=madeup&x=1", "madeup"),
            ("GET /v1/items?api_key=madeup HTTP/1.1", "madeup"),
            ("https://example.com/maps?key=madeup", "madeup"),
            ("curl -u admin:madeup https://example.com", "madeup"),
            ("curl -s --user 'admin:madeup' https://example.com", "madeup"),
            ("PS C:\\demo> curt. exe —u admin:madeup http://localhost", "madeup"),
        ] {
            let covered = covered_text(text);
            // One character on each side can be under the box.
            assert!(covered.contains(secret) && covered.chars().count() <= secret.chars().count() + 2, "{text}: {covered:?}");
        }
    }

    #[test]
    fn a_secret_in_a_link_is_covered_whatever_the_gaps_are() {
        // 2 px between words, as Vision gives them for a space and for a link it splits.
        let l = boxed(&[("curl", 0.0, 32.0), ("-u", 34.0, 50.0), ("admin:madeup", 52.0, 148.0), ("example.com", 150.0, 240.0)]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert!(hits.len() == 1 && hits[0].x > 90.0 && hits[0].x < 101.0 && hits[0].x + hits[0].w <= 148.0, "{hits:?}");
        // A box that runs over the words after it, as tesseract gives it. The password is at 128..224.
        let l = boxed(&[("postgres://shop:made-up-pass@db.", 0.0, 380.0), ("local:", 256.0, 304.0), ("5432/shop", 304.0, 376.0)]);
        let hits = detect(&OcrResult { lines: vec![l] }, Categories::default());
        assert!(hits.len() == 1 && hits[0].x <= 128.0 && hits[0].x > 110.0 && hits[0].x + hits[0].w >= 224.0, "{hits:?}");
        let l = boxed(&[("redis://:", 0.0, 72.0), ("cache-demo@cache:6379", 74.0, 242.0)]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert!(hits.len() == 1 && hits[0].x <= 74.0 && hits[0].x + hits[0].w < 172.0, "{hits:?}");
    }

    #[test]
    fn links_without_a_secret_are_left_alone() {
        for text in [
            "http://localhost:3000/@demo/shop",
            "https://example.com:8080/a?page=2&sort=name",
            "postgres://shop:${DB_PASS}@db/shop",
            "postgres://shop:<password>@db/shop",
            "docker run -u 1000:1000 -p 5432:5432 demo",
            "https://example.com/?token=",
        ] {
            let covered = covered_text(text);
            assert!(!covered.contains(['3', '8', 'D', 'p', '1', '2']), "{text}: {covered:?}");
        }
    }

    #[test]
    fn secrets_in_commands_and_sentences_are_covered() {
        assert_only_covered(&["deploy", "--token", "madeup", "--region", "eu-west-1"], 2, 2);
        assert_only_covered(&["login", "--password", "hello", "-v"], 2, 2);
        assert_only_covered(&["the", "token", "is", "tok-demo-8841", "ok"], 3, 3);
        assert_only_covered(&["+api_token:", "madeup"], 1, 1);
        assert_only_covered(&["=password:", "madeup"], 1, 1);
        assert_only_covered(&["#", "$password", "=", "'madeup';"], 3, 3);
        assert_only_covered(&["const", "client_secret", "*just-made-this-up';"], 2, 2);
        assert_only_covered(&["$env:DB_PASSWORD", "=", "\"madeup\""], 2, 2);
        assert_only_covered(&["$env:API_TOKEN=", "madeup"], 1, 1);
        for words in [
            &["$env:PATH", "=", "\"madeup-1\""][..],
            &["--password-stdin", "demo-1234"],
            &["--token", "--verbose"],
            &["the", "password", "is", "wrong"],
            &["the", "password", "is", "case-sensitive"],
            &["reset", "the", "password", "yesterday"],
            &["password", "manager"],
            &["token", "bucket-rate-limiter"],
            &["PASSWORD", "_MIN_LENGTH=8"],
        ] {
            let (_, hits) = secret_hits(words);
            assert!(hits.is_empty(), "{words:?}: {hits:?}");
        }
    }

    #[test]
    fn a_space_ends_a_setting_also_when_the_boxes_are_tall() {
        // 8 px a character, but boxes of 20 px: a space is only 0.4 of the height.
        let mut x = 0.0;
        let words: Vec<Word> = ["DB_PASSWORD=", "made-up", "-p", "5432:5432", "postgres:16"]
            .iter()
            .map(|t| {
                let w = Word { text: t.to_string(), x, y: 0.0, w: t.len() as f32 * 8.0, h: 20.0 };
                x += w.w + if t.ends_with('=') { 0.0 } else { 8.0 };
                w
            })
            .collect();
        let hits = detect(&OcrResult { lines: vec![Line { text: String::new(), words: words.clone() }] }, Categories::default());
        assert_eq!(words.iter().map(|w| word_covered(&hits, w)).collect::<Vec<_>>(), [false, true, false, false, false]);
        // Boxes as Vision gives them: only 2 px between any two words. The next option still ends the value.
        let l = boxed(&[
            ("deploy", 218.0, 275.0), ("--token", 277.0, 341.0), ("made-up-7", 344.0, 487.0),
            ("--region", 489.0, 560.0), ("eu-west-1", 562.0, 649.0),
        ]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert_eq!(l.words.iter().map(|w| word_covered(&hits, w)).collect::<Vec<_>>(), [false, false, true, false, false]);
    }

    /// Every word from `first` to `last` is covered, and none of the others.
    fn assert_only_covered(words: &[&str], first: usize, last: usize) {
        let (l, hits) = secret_hits(words);
        for (i, w) in l.words.iter().enumerate() {
            assert_eq!(word_covered(&hits, w), (first..=last).contains(&i), "{words:?}, word {i}: {hits:?}");
        }
    }

    #[test]
    fn the_credentials_of_an_authorization_header_are_covered() {
        for value in ["abc123-demo", "madeupvalueonlyletters", "x", "ZGVtbzpkZW1v", "ZGVtbw==", "a.b-c_d~e+f/g="] {
            for scheme in ["Bearer", "bearer", "BEARER", "Basic", "basic", "Token", "ApiKey"] {
                let quoted = format!("{value}\"");
                let ticked = format!("{value}',");
                let open = format!("\"{scheme}");
                assert_only_covered(&["Authorization:", scheme, value], 2, 2);
                assert_only_covered(&["authorization", ":", scheme, value], 3, 3);
                assert_only_covered(&["Proxy-Authorization:", scheme, value, "HTTP/1.1"], 2, 2);
                assert_only_covered(&["curl", "-H", "\"Authorization:", scheme, &quoted, "https://example.com"], 4, 4);
                assert_only_covered(&["curl", "-H", "'Authorization:", scheme, &ticked], 4, 4);
                assert_only_covered(&["\"Authorization\":", &open, &quoted], 2, 2);
                assert_only_covered(&[&format!("HTTP_AUTHORIZATION={scheme}"), value], 1, 1);
                assert_only_covered(&[&format!("Authorization:{scheme}"), value], 1, 1);
            }
        }
        // Without a scheme, a value that looks like one.
        assert_only_covered(&["Authorization:", "abc123demo"], 1, 1);
    }

    #[test]
    fn a_link_after_a_header_is_not_part_of_its_value() {
        // Boxes as Vision gives them, 2 to 8 px apart. It read the closing `"` as `'`.
        for (value, link) in [("demo-abc123'", "https://example.com/orders"), ("demo-abc123", "https://example.com/orders"), ("demo-abc123'", "localhost:3000/a")] {
            let mut l = boxed(&[
                ("curl", 557.0, 669.0), ("-H", 675.0, 743.0), ("\"Authorization:", 750.0, 1118.0), ("Bearer", 1125.0, 1287.0),
                (value, 1294.0, 1600.0), (link, 1607.0, 2243.0),
            ]);
            let mut next = boxed(&[("{\"orders\":", 557.0, 796.0), ("12,", 865.0, 953.0)]);
            l.words.iter_mut().for_each(|w| w.h = 50.0);
            next.words.iter_mut().for_each(|w| (w.h, w.y) = (50.0, w.y + 72.0));
            let hits = detect(&OcrResult { lines: vec![l.clone(), next.clone()] }, Categories::default());
            let covered: Vec<bool> = l.words.iter().map(|w| word_covered(&hits, w)).collect();
            assert_eq!(covered, [false, false, false, false, true, false], "{value} {link}: {hits:?}");
            assert!(line_untouched(&hits, &next), "{hits:?}");
        }
    }

    #[test]
    fn a_closing_quote_ends_a_value() {
        // Words given with their x and width: OCR can leave almost no gap at a space.
        let covered = |words: &[(&str, f32, f32)]| -> Vec<bool> {
            let words: Vec<Word> = words
                .iter()
                .map(|&(text, x, w)| Word { text: text.into(), x, y: 10.0, w, h: 20.0 })
                .collect();
            let text = words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
            let ocr = OcrResult { lines: vec![Line { text, words: words.clone() }] };
            let hits = detect(&ocr, Categories::default());
            words.iter().map(|w| word_covered(&hits, w)).collect()
        };
        for quote in ['"', '\''] {
            let open = format!("{quote}password:");
            let close = format!("demo-value{quote}");
            assert_eq!(covered(&[(&open, 0.0, 100.0), (&close, 110.0, 110.0), ("next", 223.0, 40.0)]), [false, true, false]);
            // Without an opening quote it can be a character of the password.
            assert_eq!(covered(&[("password:", 0.0, 100.0), (&close, 110.0, 110.0), ("next", 223.0, 40.0)]), [false, true, true]);
        }
    }

    #[test]
    fn a_bearer_token_is_covered_after_other_labels_and_alone() {
        assert_only_covered(&["token:", "Bearer", "madeup-value"], 1, 2);
        assert_only_covered(&["API_TOKEN:", "\"Bearer", "madeup-value\""], 1, 2);
        assert_only_covered(&["Bearer", "abc123demo"], 1, 1);
        assert_only_covered(&["headers", "'Bearer", "abc123demo'"], 2, 2);
    }

    #[test]
    fn the_values_of_a_cookie_header_are_covered() {
        assert_only_covered(&["Cookie:", "session=abc123demo"], 1, 1);
        assert_only_covered(&["cookie:", "sid=madeup;", "theme=dark;", "csrf=x"], 1, 3);
        assert_only_covered(&["curl", "-H", "\"Cookie:", "sid=madeup;", "a=b\"", "https://example.com"], 3, 4);
        assert_only_covered(&["\"Cookie\":", "\"sid=madeup\""], 1, 1);
        // The attributes of a new cookie are not secrets.
        assert_only_covered(&["Set-Cookie:", "sid=madeup;", "Path=/;", "HttpOnly"], 1, 1);
    }

    #[test]
    fn text_about_authorization_and_cookies_is_left_alone() {
        for words in [
            &["Authorization:", "required"][..],
            &["Authorization:", "Bearer"],
            &["Authorization:", "Bearer", "<token>"],
            &["Authorization:", "Bearer", "$TOKEN"],
            &["Authorization:", "`Bearer", "${token}`"],
            &["Authorization:", "Bearer", "token"],
            &["Authorization", "header", "missing"],
            &["Authorization:", "Digest"],
            &["Bearer", "token", "authentication"],
            &["Bearer", "2.0"],
            &["Basic", "plan", "x2"],
            &["Basic", "auth"],
            &["Cookie:", "settings"],
            &["Cookie", "policy"],
            &["Cookies:", "accept=all"],
        ] {
            let (_, hits) = secret_hits(words);
            assert!(hits.is_empty(), "{words:?}: {hits:?}");
        }
    }

    #[test]
    fn wrapped_credentials_of_a_header_are_covered() {
        for (text, first) in [
            ("Authorization: Bearer correct-horse-battery-staple-fake", 22),
            ("Authorization: Basic bWFkZXVwOm5vdGFyZWFscGFzc3dvcmQ", 21),
            ("curl -H \"Authorization: Bearer made-up-value-for-tests\"", 31),
        ] {
            for cols in first + 1..text.chars().count() {
                let rows = wrap(text, cols);
                let mut all: Vec<&str> = rows.iter().map(String::as_str).collect();
                all.push("user@demo:~$");
                let ocr = terminal(&all);
                let hits = detect(&ocr, Categories::default());
                for l in ocr.lines[1..rows.len()].iter().filter(|l| l.text != "\"") {
                    assert!(line_covered(&hits, l), "{text} at {cols} columns, {:?}: {hits:?}", l.text);
                }
                assert!(line_untouched(&hits, ocr.lines.last().unwrap()), "{text} at {cols}: {hits:?}");
            }
        }
    }

    #[test]
    fn luhn_check() {
        assert!(luhn("4111111111111111"));
        assert!(!luhn("4111111111111112"));
    }

    #[test]
    fn cards_of_every_network_are_found() {
        // Public test numbers, and made-up ones (Luhn completed) for the networks that have none.
        for card in [
            &["4242", "4242", "4242", "4242"][..],   // Visa
            &["4222222222222"],                     // Visa, 13 digits
            &["4111", "1111", "1111", "1111", "110"], // Visa, 19 digits
            &["5555", "5555", "5555", "4444"],      // Mastercard
            &["2223", "0031", "2200", "3222"],      // Mastercard, 2-series
            &["3782", "822463", "10005"],           // American Express
            &["3714", "496353", "98431"],           // American Express
            &["6011", "1111", "1111", "1117"],      // Discover
            &["3530", "1113", "3330", "0000"],      // JCB
            &["3056", "9309", "0259", "04"],        // Diners Club, 30
            &["3852", "0000", "0232", "37"],        // Diners Club, 38
            &["6200", "0000", "0000", "0005"],      // UnionPay
            &["6200", "0000", "0000", "0000", "000"], // UnionPay, 19 digits
            &["6759", "6498", "2643", "3694"],      // Maestro
            &["5018", "0000", "0000", "0009"],      // Maestro
            &["2200", "0000", "0000", "0053"],      // Mir
            &["9792", "0000", "0000", "0003"],      // Troy
            &["8111", "1111", "1111", "1112"],      // RuPay
        ] {
            // One box over all the groups: a shorter run of the same words would leave the end uncovered.
            let l = line(card);
            let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
            assert!(hits.len() == 1 && hits[0].category == Category::CreditCard, "{card:?}: {hits:?}");
            assert!(l.words.iter().all(|w| covers(&hits[0], w)), "{card:?} not covered to the end: {hits:?}");
        }
    }

    #[test]
    fn luhn_valid_numbers_that_no_card_network_issues_are_not_cards() {
        for words in [
            // Prefixes no network uses: 0, 1, 7, 8 and 9 (RuPay has 81 and 82, Troy 9792).
            &["1234", "5678", "9012", "3452"][..],
            &["7234", "5678", "9012", "3459"],
            &["8333", "4567", "8901", "2346"],
            &["9000", "0000", "0000", "0001"],
            &["0123", "4567", "8901", "2347"],
            &["9123", "4567", "8901", "2345", "672"],
            // A prefix a network uses, at a length it does not use.
            &["4242", "4242", "4242", "424"],
            &["4242", "4242", "4242", "42"],
            &["3782", "8224", "6310", "0052"],
            &["5555", "5555", "5555", "442"],
        ] {
            assert!(cats_found(words).is_empty(), "{words:?} is no card: {:?}", cats_found(words));
        }
    }

    #[test]
    fn finds_each_category() {
        assert_eq!(cats_found(&["Email:", "jane.doe@example.com"]), vec![Category::Email]);
        assert_eq!(cats_found(&["Server", "IP:", "192.168.10.24"]), vec![Category::IpAddress]);
        assert_eq!(cats_found(&["host", "fe80::1ff:fe23:4567:890a"]), vec![Category::IpAddress]);
        assert_eq!(cats_found(&["API", "key:", "sk-live-9fJ2kLm8QpRt5vXz1aBc"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["AKIAIOSFODNN7EXAMPLE"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["token=ghp_1234567890abcdefghijABCDEFGHIJ"]), vec![Category::ApiKey]);
        // Made-up keys in each provider's format.
        assert_eq!(cats_found(&["ANTHROPIC_API_KEY=sk-ant-api03-fakeKEY123abc"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["hf_fakefakefake1234567890"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["npm_fakefakefake1234567890"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["pypi-fakefakefake1234567890"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["SG.fakefakefake123456.fakefakefake123456"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["dop_v1_0123456789abcdef0123456789abcdef"]), vec![Category::ApiKey]);
    }

    #[test]
    fn iban_check() {
        // Public example IBANs, not real accounts.
        for iban in ["DE89370400440532013000", "GB82WEST12345698765432", "NL91ABNA0417164300", "FR1420041010050500013M02606"] {
            assert!(iban_valid(iban), "{iban}");
        }
        for iban in ["DE89370400440532013001", "GB82WEST12345698765433", "DE8937040044", "de89370400440532013000"] {
            assert!(!iban_valid(iban), "{iban}");
        }
    }

    #[test]
    fn finds_iban_whole_and_grouped() {
        assert_eq!(cats_found(&["IBAN:", "DE89370400440532013000"]), vec![Category::Iban]);
        assert_eq!(cats_found(&["IBAN:DE89370400440532013000,"]), vec![Category::Iban]);
        let l = line(&["IBAN", "DE89", "3704", "0044", "0532", "0130", "00", "BIC"]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].category, Category::Iban);
        assert!(covers(&hits[0], &l.words[1]) && covers(&hits[0], &l.words[6]));
        assert!(!covers(&hits[0], &l.words[7]));
    }

    #[test]
    fn invalid_iban_is_ignored() {
        // The digits after a wrong check may still pass as a card number; just not as an IBAN.
        assert!(!cats_found(&["DE89", "3704", "0044", "0532", "0130", "01"]).contains(&Category::Iban));
        assert!(cats_found(&["Order", "AB12", "3456"]).is_empty());
    }

    #[test]
    fn national_id_tr_check() {
        // Made-up numbers that pass the check (10000000146 is the usual test value), never a real person's.
        for id in ["10000000146", "12345678950", "13579135790", "27182818254", "31415926562", "42424242420"] {
            assert!(national_id_tr(id), "{id}");
        }
        for id in [
            "10000000147", // wrong 11th digit
            "10000000156", // wrong 10th digit
            "13579135756", // 10th digit without taking the even-position digits off, 11th digit to match
            "27182818265",
            "05321234567", // starts with 0, like a Turkish mobile number written with its 0
            "00000000000",
            "12345678901",
            "1000000014",   // too short
            "100000001466", // too long
            "1000000014a",
            "",
        ] {
            assert!(!national_id_tr(id), "{id}");
        }
    }

    #[test]
    fn national_id_is_found_whole_or_in_groups() {
        // (the words, how many of them at the end are the number)
        for (words, digit_words) in [
            (&["T.C.", "Kimlik", "No:", "10000000146"][..], 1),
            (&["10000000146."][..], 1),
            (&["Kimlik", "100", "000", "001", "46"][..], 4), // OCR may split the digits
            (&["No", "1000", "0000", "146"][..], 3),
            (&["1000000O146"][..], 1), // an O read for a 0
            (&["10000000146š"][..], 1), // a stray mark after it
        ] {
            let l = line(words);
            let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
            assert!(hits.len() == 1 && hits[0].category == Category::NationalId, "{words:?}: {hits:?}");
            // The label stays visible: only the digits are covered.
            let (label, digits) = l.words.split_at(l.words.len() - digit_words);
            assert!(digits.iter().all(|w| covers(&hits[0], w)), "{words:?} not covered: {hits:?}");
            assert!(label.iter().all(|w| !covers(&hits[0], w)), "{words:?}: label covered: {hits:?}");
        }
    }

    #[test]
    fn eleven_digits_that_fail_the_check_are_not_national_ids() {
        for words in [
            &["Order", "12345678901"][..],
            &["Ref", "11111111111"],
            &["Phone", "05321234567"], // the number with its leading 0
            &["Order", "123", "456", "789", "01"],
            &["123456789501"], // 12 digits: the first 11 pass, but this is another number
        ] {
            assert!(cats_found(words).is_empty(), "{words:?}: {:?}", cats_found(words));
        }
        // A valid number followed by more digits: only the 11 digits are covered.
        let l = line(&["10000000146", "12"]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert!(hits.len() == 1 && covers(&hits[0], &l.words[0]) && !covers(&hits[0], &l.words[1]), "{hits:?}");
    }

    #[test]
    fn national_id_and_card_on_one_line_are_found_apart() {
        let words = ["TC", "10000000146", "Card", "4111", "1111", "1111", "1111"];
        assert_eq!(cats_found(&words), vec![Category::CreditCard, Category::NationalId]);
    }

    #[test]
    fn national_ids_can_be_turned_off() {
        let cats = Categories { national_ids: false, ..Default::default() };
        assert!(detect(&OcrResult { lines: vec![line(&["10000000146"])] }, cats).is_empty());
    }

    #[test]
    fn ibans_can_be_turned_off() {
        let cats = Categories { ibans: false, ..Default::default() };
        assert!(detect(&OcrResult { lines: vec![line(&["DE89370400440532013000"])] }, cats).is_empty());
    }

    #[test]
    fn key_prefixes_do_not_flag_ordinary_words() {
        // Words that share a prefix with a key format but are too short or are plain words.
        for w in [
            "hf_hub", "npm_install", "npm_config_cache", "pypi-server", "SG.Main", "SG.example.com", "dop_v1_abc",
            "sk-ant-", "sk-ant-api03", "hf_", "npm_",
        ] {
            assert!(cats_found(&[w]).is_empty(), "{w} should not be a key");
        }
        assert!(cats_found(&["Run", "npm", "install", "and", "pip", "install", "huggingface_hub"]).is_empty());
    }

    #[test]
    fn ibans_of_other_lengths_and_countries() {
        // Public example IBANs: the shortest (Norway, 15) and long ones (Malta 31, Saint Lucia 32).
        for iban in ["NO9386011117947", "MT84MALT011000012345MTLCAST001S", "LC55HEMM000100010012001200023015"] {
            assert!(iban_valid(iban), "{iban}");
            assert_eq!(cats_found(&[iban]), vec![Category::Iban], "{iban}");
        }
    }

    #[test]
    fn iban_read_partly_in_lower_case_is_found() {
        assert_eq!(cats_found(&["De89370400440532013000"]), vec![Category::Iban]);
        assert_eq!(cats_found(&["gb82", "West", "1234", "5698", "7654", "32"]), vec![Category::Iban]);
    }

    #[test]
    fn iban_box_ends_at_the_last_valid_group() {
        // A trailing reference number after the IBAN stays outside the box.
        let l = line(&["DE89", "3704", "0044", "0532", "0130", "00.", "Ref", "1234"]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert!(covers(&hits[0], &l.words[5]) && !covers(&hits[0], &l.words[6]));
    }

    #[test]
    fn iban_and_card_on_one_line_are_found_apart() {
        let l = line(&["IBAN", "DE89", "3704", "0044", "0532", "0130", "00", "Card", "4111", "1111", "1111", "1111"]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert_eq!(hits.iter().map(|h| h.category).collect::<Vec<_>>(), vec![Category::Iban, Category::CreditCard]);
        assert!(covers(&hits[0], &l.words[6]) && !covers(&hits[0], &l.words[8]));
        assert!(covers(&hits[1], &l.words[8]) && covers(&hits[1], &l.words[11]));
    }

    #[test]
    fn iban_wrapped_onto_the_next_line_is_covered() {
        let a = line(&["Pay", "to", "IBAN", "DE89", "3704", "0044"]);
        let b = next_line(&a, &["0532", "0130", "00", "by", "Friday"]);
        let hits = detect(&OcrResult { lines: vec![a.clone(), b.clone()] }, Categories::default());
        assert!(hits.iter().all(|h| h.category == Category::Iban), "{hits:?}");
        for w in [&a.words[3], &a.words[5], &b.words[0], &b.words[2]] {
            assert!(hits.iter().any(|h| covers(h, w)), "{} not covered: {hits:?}", w.text);
        }
        for w in [&a.words[2], &b.words[3]] {
            assert!(!hits.iter().any(|h| covers(h, w)), "{} covered: {hits:?}", w.text);
        }
    }

    #[test]
    fn unrelated_next_line_does_not_complete_an_iban() {
        // The same pieces, but the second line is not under the first: no wrap.
        let a = line(&["DE89", "3704", "0044"]);
        let mut b = next_line(&a, &["0532", "0130", "00"]);
        for w in &mut b.words {
            w.y += 200.0;
        }
        assert!(detect(&OcrResult { lines: vec![a, b] }, Categories::default()).is_empty());
    }

    #[test]
    fn key_read_with_cyrillic_lookalikes_is_found() {
        // What macOS Vision returned for a wrapped key: "с" and "Е" are Cyrillic.
        let a = line(&["Session", "token:", "a8F3kQ9zTm2Xv7Tq"]);
        let b = next_line(&a, &["B7nP4wRt5Y\u{0441}\u{0415}6uHs"]);
        let hits = detect(&OcrResult { lines: vec![a.clone(), b.clone()] }, Categories::default());
        assert!(hits.iter().any(|h| h.category == Category::ApiKey && covers(h, &a.words[2])), "{hits:?}");
        assert!(hits.iter().any(|h| h.category == Category::ApiKey && covers(h, &b.words[0])), "{hits:?}");
        assert_eq!(cats_found(&["sk-live-9fJ2kLm8QpRt5vXz1a\u{0412}c"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["jane.d\u{043E}e@example.com"]), vec![Category::Email]);
    }

    #[test]
    fn key_with_dashes_read_for_hyphens_is_found() {
        assert_eq!(cats_found(&["ANTHROPIC_API_KEY=sk\u{2014}ant\u{2014}api03-Qx7Wd2Lm9Rt4Kp8Vb3Nz"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["sk\u{2013}live\u{2013}9fJ2kLm8QpRt5vXz1aBc"]), vec![Category::ApiKey]);
        // A dash between words is not touched.
        assert_eq!(fold_lookalikes("\u{2014}"), None);
    }

    #[test]
    fn key_with_an_unknown_or_misread_prefix_is_found() {
        assert_eq!(cats_found(&["Token:", "gipat-Wd9Lm4Rt8Kp6Hc5Qx2Vb"]), vec![Category::ApiKey]);
        assert_eq!(cats_found(&["acme_live_Q7xWd2Lm9Rt4Kp8V"]), vec![Category::ApiKey]);
        // Identifiers with a long but ordinary tail are not keys.
        for w in ["user_profile_settings", "react-dom_development", "build-2026_11_30T10", "v1_ABCDEFGHIJKLMNOP"] {
            assert!(cats_found(&[w]).is_empty(), "{w}");
        }
    }

    #[test]
    fn an_email_split_before_its_at_sign_is_covered_whole() {
        // Boxes as tesseract gives them at 100% and 200%: the first one runs over the rest of the line.
        let after = |l: &Line| {
            let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
            l.words.iter().map(|w| word_covered(&hits, w)).collect::<Vec<_>>()
        };
        let mut l = boxed(&[("ALERT_EMAIL=j", 104.0, 873.0), ("ane.", 425.0, 510.0), ("doe@examp", 527.0, 718.0), ("Le.", 736.0, 795.0), ("com", 810.0, 873.0), ("later", 900.0, 1000.0)]);
        l.words.iter_mut().for_each(|w| w.h = 44.0);
        assert_eq!(after(&l), [true, true, true, true, true, false]);
        let mut l = boxed(&[("to", 0.0, 24.0), ("jane.", 36.0, 96.0), ("doe@example.com", 101.0, 280.0)]);
        l.words.iter_mut().for_each(|w| w.h = 22.0);
        assert_eq!(after(&l), [false, true, true]);
        // A word before the address is not part of it, however narrow the space is.
        for word in ["mail", "From:", "Email", "(cc)"] {
            let l = boxed(&[(word, 0.0, 40.0), ("jane.doe@example.com", 42.0, 240.0)]);
            assert_eq!(after(&l), [false, true], "{word}");
        }
        // Nor is what comes after it.
        let l = boxed(&[("jane.doe@example.com", 0.0, 200.0), ("info.net", 206.0, 280.0)]);
        assert_eq!(after(&l), [true, false]);
    }

    #[test]
    fn an_ip_address_split_at_its_dots_is_covered() {
        let after = |items: &[(&str, f32, f32)]| {
            let mut l = boxed(items);
            l.words.iter_mut().for_each(|w| w.h = 40.0);
            detect(&OcrResult { lines: vec![l.clone()] }, Categories::default()).iter().map(|h| (h.category, h.x, h.x + h.w)).collect::<Vec<_>>()
        };
        assert_eq!(after(&[("DB_HOST=10.", 0.0, 264.0), ("24.8.130", 280.0, 470.0)]), [(Category::IpAddress, 0.0, 470.0)]);
        assert_eq!(after(&[("ping", 0.0, 90.0), ("192.", 114.0, 200.0), ("168.", 216.0, 300.0), ("10.24", 312.0, 420.0), ("64", 450.0, 490.0)]), [(Category::IpAddress, 114.0, 420.0)]);
        // As Windows and tesseract read them.
        assert_eq!(after(&[("DB", 0.0, 40.0), ("HOST-IO.", 50.0, 264.0), ("24.8.130", 280.0, 470.0)]), [(Category::IpAddress, 50.0, 470.0)]);
        assert_eq!(after(&[("DB_HOST=1@.24.8.130", 0.0, 264.0)]), [(Category::IpAddress, 0.0, 264.0)]);
        // Versions, lists, prices and numbers with a real space are not addresses.
        for items in [
            &[("1.", 0.0, 40.0), ("2.14.3", 56.0, 180.0), ("released", 200.0, 380.0)][..],
            &[("v2.", 0.0, 60.0), ("14.3.1", 70.0, 180.0)],
            &[("999.", 0.0, 80.0), ("24.8.130", 90.0, 280.0)],
            &[("10.", 0.0, 60.0), ("24.8.130", 100.0, 280.0)],
            &[("10", 0.0, 50.0), ("24.8.130", 60.0, 280.0)],
        ] {
            let hits = after(items);
            assert!(hits.is_empty(), "{items:?}: {hits:?}");
        }
    }

    #[test]
    fn an_address_split_the_way_windows_does_is_covered_whole() {
        let covered = |lines: &[&[(&str, f32, f32)]]| {
            let lines: Vec<Line> = lines
                .iter()
                .map(|items| {
                    let mut l = boxed(items);
                    l.words.iter_mut().for_each(|w| w.h = 40.0);
                    l
                })
                .collect();
            covered_words(&OcrResult { lines })
        };
        assert_eq!(covered(&[&[("From:", 0.0, 100.0), ("j.smith@mail.", 120.0, 380.0), ("example.", 396.0, 550.0), ("org", 566.0, 620.0), ("Mon", 645.0, 700.0)]]), ["j.smith@mail.", "example.", "org"]);
        assert_eq!(covered(&[&[("a@example.com.", 0.0, 280.0), ("tr", 296.0, 330.0)]]), ["a@example.com.", "tr"]);
        assert_eq!(covered(&[&[("a@example.com.", 0.0, 280.0), ("thanks", 296.0, 400.0)]]), ["a@example.com."]);
        assert_eq!(covered(&[&[("ALERT_EMAIL=j", 0.0, 260.0), ("ane.doe@example.", 272.0, 590.0), ("com", 606.0, 660.0)]]), ["ALERT_EMAIL=j", "ane.doe@example.", "com"]);
        // One row given as two lines, in either order.
        let (a, b): (&[_], &[_]) = (&[("ping", 0.0, 90.0), ("192.168.10.", 114.0, 340.0)], &[("24", 352.0, 396.0), ("64", 420.0, 460.0), ("bytes", 480.0, 590.0)]);
        assert_eq!(covered(&[a, b]), ["192.168.10.", "24"]);
        assert_eq!(covered(&[b, a]), ["24", "192.168.10."]);
        // Two columns are not joined.
        assert!(covered(&[a, &[("24", 380.0, 420.0)]]).is_empty());
    }

    #[test]
    fn misread_digits_do_not_make_other_text_an_address() {
        for text in ["IO.lO.Ol", "lol.lol", "v2.14.3", "1.2.3", "hello.world.foo.bar", "2026.12.27", "O.o"] {
            let (_, hits) = secret_hits(&[text]);
            assert!(hits.is_empty(), "{text}: {hits:?}");
        }
    }

    #[test]
    fn email_split_into_touching_pieces_is_one_box() {
        let mut l = line(&["ALERT_EMAIL=ops@examp", "le.", "org", "today"]);
        // OCR pieces right against each other; "today" is a real word apart.
        l.words[1].x = l.words[0].x + l.words[0].w + 2.0;
        l.words[2].x = l.words[1].x + l.words[1].w + 3.0;
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].category, Category::Email);
        assert!(covers(&hits[0], &l.words[0]) && covers(&hits[0], &l.words[2]) && !covers(&hits[0], &l.words[3]));
        // Words with real spaces between them are not joined into an address.
        assert!(cats_found(&["write", "to", "ops@", "example", "org"]).is_empty());
    }

    #[test]
    fn wrapped_iban_with_short_digit_boxes_is_covered() {
        // Digit boxes are short: the next line is more than one box height below.
        let a = line(&["IBAN", "DE89", "3704", "0044", "0532", "0"]);
        let mut b = next_line(&a, &["130", "00", "by", "Friday."]);
        for w in &mut b.words {
            w.y = a.words[0].y + a.words[0].h + 25.0;
        }
        let hits = detect(&OcrResult { lines: vec![a.clone(), b.clone()] }, Categories::default());
        assert!(hits.iter().any(|h| h.category == Category::Iban && covers(h, &a.words[1])), "{hits:?}");
        assert!(hits.iter().any(|h| h.category == Category::Iban && covers(h, &b.words[1])), "{hits:?}");
    }

    #[test]
    fn zeros_read_as_letter_o_in_number_groups() {
        assert_eq!(cats_found(&["IBAN", "DE89", "37O4", "0044", "0532", "0130", "OO"]), vec![Category::Iban]);
        // 4000 0566 5566 5556, a public test card number.
        assert_eq!(cats_found(&["4OOO", "O566", "5566", "5556"]), vec![Category::CreditCard]);
        assert_eq!(cats_found(&["4111", "1111", "1111", "1111", "Order", "OO"]), vec![Category::CreditCard]);
        // Letters in an IBAN are not touched: "BOOK" stays BOOK, and mod-97 still decides.
        assert_eq!(number_group("BOOK"), "BOOK");
        assert_eq!(number_group("1O3"), "103");
    }

    #[test]
    fn key_with_cyrillic_ze_for_three_is_found() {
        assert_eq!(cats_found(&["HF_\u{0422}O\u{041A}EN=hf_Tq8Lm2\u{0425}v9Kd4Wp7Rb\u{0417}Nc6Hz5Jf"]), vec![Category::ApiKey]);
    }

    #[test]
    fn words_in_another_script_are_left_alone() {
        assert_eq!(fold_lookalikes("Сервер"), None);
        assert_eq!(fold_lookalikes("Ελλάδα"), None);
        assert_eq!(fold_lookalikes("B7nP4wRt5YсЕ6uHs").as_deref(), Some("B7nP4wRt5YcE6uHs"));
        // A custom word in Cyrillic still matches as typed.
        let l = line(&["Клиент", "Сервер"]);
        assert_eq!(custom_found(&l, &["сервер"]), vec!["Сервер"]);
    }

    #[test]
    fn card_number_at_the_end_of_a_sentence_is_found() {
        assert_eq!(cats_found(&["Paid", "with", "4111", "1111", "1111", "1111."]), vec![Category::CreditCard]);
        assert_eq!(cats_found(&["IBAN:", "DE89370400440532013000."]), vec![Category::Iban]);
    }

    #[test]
    fn grouped_card_number_is_one_box() {
        let l = line(&["Card:", "4111", "1111", "1111", "1111", "exp"]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].category, Category::CreditCard);
        assert_eq!(hits[0].x, l.words[1].x);
        assert_eq!(hits[0].x + hits[0].w, l.words[4].x + l.words[4].w);
    }

    #[test]
    fn split_api_key_is_covered_whole() {
        let mut l = line(&["key:", "sk-live-9fJ2kLm8QpRt5vXz1", "aBc", "Save"]);
        // OCR puts the stray piece right next to the key; "Save" is far away.
        l.words[2].x = l.words[1].x + l.words[1].w + 4.0;
        l.words[3].x = l.words[2].x + l.words[2].w + 200.0;
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, Categories::default());
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].x + hits[0].w, l.words[2].x + l.words[2].w);
    }

    /// A second line starting at the left margin, just below `first`.
    fn next_line(first: &Line, words: &[&str]) -> Line {
        let mut l = line(words);
        for w in &mut l.words {
            w.y = first.words[0].y + first.words[0].h + 6.0;
        }
        l
    }

    fn covers(h: &Hit, w: &Word) -> bool {
        w.x >= h.x - 0.5 && w.x + w.w <= h.x + h.w + 0.5 && w.y >= h.y - 0.5 && w.y + w.h <= h.y + h.h + 0.5
    }

    #[test]
    fn wrapped_key_tail_on_next_line_is_covered() {
        // The first part is a key on its own; the short tail wraps to the next line.
        let a = line(&["API", "key:", "sk-live-9fJ2kLm8QpRt"]);
        let b = next_line(&a, &["5vXz1aBcQ7", "is", "active"]);
        let hits = detect(&OcrResult { lines: vec![a.clone(), b.clone()] }, Categories::default());
        assert!(hits.iter().any(|h| h.category == Category::ApiKey && covers(h, &a.words[2])), "{hits:?}");
        assert!(hits.iter().any(|h| h.category == Category::ApiKey && covers(h, &b.words[0])), "{hits:?}");
    }

    #[test]
    fn key_split_into_two_short_halves_across_lines_is_covered() {
        // Neither half is long enough to look like a key alone; together they are.
        let a = line(&["token:", "a8F3kQ9zLm2Xv7Tq"]);
        let b = next_line(&a, &["B7nP0wRt5YcE4uHs"]);
        let hits = detect(&OcrResult { lines: vec![a.clone(), b.clone()] }, Categories::default());
        assert!(hits.iter().any(|h| covers(h, &a.words[1])), "{hits:?}");
        assert!(hits.iter().any(|h| covers(h, &b.words[0])), "{hits:?}");
    }

    /// Lines as a terminal draws them: every character is as wide as the others, and lines are close together.
    fn terminal(lines: &[&str]) -> OcrResult {
        let lines = lines
            .iter()
            .enumerate()
            .map(|(row, text)| {
                let mut words = Vec::new();
                let mut col = 0;
                for part in text.split(' ') {
                    let n = part.chars().count();
                    if n > 0 {
                        words.push(Word { text: part.into(), x: col as f32 * 8.0, y: row as f32 * 20.0, w: n as f32 * 8.0, h: 13.0 });
                    }
                    col += n + 1;
                }
                Line { text: text.to_string(), words }
            })
            .collect();
        OcrResult { lines }
    }

    /// Text cut into lines of `cols` characters, as a terminal that is too narrow for it does.
    fn wrap(text: &str, cols: usize) -> Vec<String> {
        text.chars().collect::<Vec<_>>().chunks(cols).map(|c| c.iter().collect()).collect()
    }

    #[test]
    fn the_rest_of_a_wrapped_secret_is_covered_wherever_the_line_breaks() {
        // Every width that leaves at least one character of the value on the first line.
        for (label, value) in [
            ("DB_PASSWORD=", "correct-horse-battery-staple-fake"),
            ("password: ", "mycatisnamedfluffyandlikesfish"),
            ("client_secret: ", "Tr0ub4dor&3!fake%value+42x"),
            ("ACCESS_TOKEN=", "madeupvaluethatisonlylettersinside"),
            ("OPENAI_API_KEY=", "sk-live-9fJ2kLm8QpRt5vXz1abcdefgh"),
            ("ADMIN_PASSWORD=", "My(Fake)P@ss#2026!Horse~Battery%Staple!!"),
            ("jwt_secret: ", "NotARealSecretJustCapitalisedWords"),
            ("\"password\": \"", "Open-Sesame-Fake-Password-77\","),
        ] {
            let text = format!("{label}{value}");
            for cols in 22..text.len() {
                let rows = wrap(&text, cols);
                let mut all = vec!["$ cat settings"];
                all.extend(rows.iter().map(String::as_str));
                all.push("user@demo:~$");
                let ocr = terminal(&all);
                let hits = detect(&ocr, Categories::default());
                // A line with only the closing quote and comma holds nothing of the value.
                for l in ocr.lines[2..=rows.len()].iter().filter(|l| !l.text.chars().all(|c| "\",".contains(c))) {
                    assert!(line_covered(&hits, l), "{text} at {cols} columns, {:?} not covered: {hits:?}", l.text);
                }
                for l in [&ocr.lines[0], ocr.lines.last().unwrap()] {
                    assert!(line_untouched(&hits, l), "{text} at {cols} columns, {:?} covered: {hits:?}", l.text);
                }
            }
        }
    }

    #[test]
    fn a_secret_wrapped_over_several_lines_is_covered_to_its_end() {
        let ocr = terminal(&[
            "$ printenv",
            "SESSION_SECRET=onlylettersinthis",
            "madeupsecretsothatnothinglooksra",
            "ndomaboutit",
            "LOG_LEVEL=debug",
        ]);
        let hits = detect(&ocr, Categories::default());
        assert!(line_covered(&hits, &ocr.lines[2]) && line_covered(&hits, &ocr.lines[3]), "{hits:?}");
        assert!(line_untouched(&hits, &ocr.lines[0]) && line_untouched(&hits, &ocr.lines[4]), "{hits:?}");
    }

    #[test]
    fn a_wrapped_quoted_secret_is_covered_up_to_its_closing_quote() {
        let ocr = terminal(&["curl -d \"password=correct-horse-batt", "ery-staple\" https://example.com/login"]);
        let hits = detect(&ocr, Categories::default());
        assert!(word_covered(&hits, &ocr.lines[1].words[0]), "{hits:?}");
        assert!(!word_covered(&hits, &ocr.lines[1].words[1]), "{hits:?}");
    }

    #[test]
    fn a_secret_wrapped_inside_its_own_column_is_covered() {
        // The label is in a column of its own, so the value goes on under itself and not under the label.
        let ocr = terminal(&["API key:      sk-live-9fJ2kLm8QpRt5vXz", "              7aBcQ3Wd"]);
        let hits = detect(&ocr, Categories::default());
        assert!(line_covered(&hits, &ocr.lines[1]), "{hits:?}");
    }

    #[test]
    fn a_line_after_a_secret_that_is_not_its_rest_is_left_alone() {
        let secret = "DB_PASSWORD=correct-horse-battery";
        for next in [
            "LOG_LEVEL=debug", "LOGLEVEL-debug", "APP_NAME", "database:", "user: demo", "\"user\": \"demo\"", "port=5432",
            "$ ls", "$", "# comment", "user@demo:~$", "[user@demo app]$", "~/app", "PS C:\\Users\\demo>", "C:\\Users\\demo>",
            "}", "---", "// end", "Connected to the server", "3 attempts left", "2026-12-25 10:00 started",
            "https://example.com/docs",
        ] {
            let ocr = terminal(&[secret, next]);
            let hits = detect(&ocr, Categories::default());
            assert!(line_untouched(&hits, &ocr.lines[1]), "{next:?}: {hits:?}");
            assert_eq!(hits.len(), 1, "{next:?}: {hits:?}");
        }
    }

    #[test]
    fn a_secret_that_ends_before_the_edge_has_no_rest() {
        // Another line reaches further, so the value ended on its own and "localhost" is something else.
        for lines in [
            &["DB_PASSWORD=correct-horse-battery", "localhost", "a much longer line of output from the same program"][..],
            &["a much longer line of output from the same program", "DB_PASSWORD=correct-horse-battery", "localhost"],
            // Too short to have run into any edge.
            &["password: hunter2", "localhost"],
            // Closed by its quote.
            &["\"password\": \"correct-horse-battery\"", "localhost"],
            &["\"password\": \"correct-horse-battery\",", "localhost"],
            // The line goes on after the value.
            &["password: correct-horse-battery (changed)", "localhost"],
        ] {
            let ocr = terminal(lines);
            let hits = detect(&ocr, Categories::default());
            let next = ocr.lines.iter().find(|l| l.text == "localhost").unwrap();
            assert!(line_untouched(&hits, next), "{lines:?}: {hits:?}");
        }
        // Far below, it is not the next line of the same text.
        let mut ocr = terminal(&["DB_PASSWORD=correct-horse-battery", "staple"]);
        ocr.lines[1].words[0].y += 60.0;
        assert!(line_untouched(&detect(&ocr, Categories::default()), &ocr.lines[1]));
    }

    #[test]
    fn a_rest_that_could_be_something_else_is_covered_too() {
        // One word under a secret that fills its line: covering a button by mistake costs less than leaving
        // half a password visible.
        for rest in [
            "Staple", "Copy", "Cancel", "STAPLE", "ok", "x", "7", "42", "2026", "#2026", "#comment", "p@ssw0rd", "@home", "(abc",
            "abc)", "~tilde", "--dashes", "//slashes", "/etc", "!!", "!", "?", "==", "&x", "%41", "a.b.c", "Ünlü", "şifre", "x$", "don't",
        ] {
            for before in [&[][..], &["$ cat settings"], &["some output that ends at the edge", ""]] {
                for after in [&[][..], &["LOG_LEVEL=debug"], &["user@demo:~$"], &["", "Connected to the server"]] {
                    let mut all = before.to_vec();
                    all.push("DB_PASSWORD=correct-horse-battery");
                    all.push(rest);
                    all.extend(after);
                    let ocr = terminal(&all);
                    let hits = detect(&ocr, Categories::default());
                    let at = before.len() + 1;
                    assert!(line_covered(&hits, &ocr.lines[at]), "{all:?}: {rest:?} not covered: {hits:?}");
                    for (i, l) in ocr.lines.iter().enumerate().filter(|(i, _)| *i != at && *i + 1 != at) {
                        assert!(line_untouched(&hits, l), "{all:?}: line {i} covered: {hits:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_rest_in_a_column_of_its_own_can_be_any_word() {
        for rest in ["Staple", "staple", "7aBcQ3Wd"] {
            let next = format!("            {rest}");
            let ocr = terminal(&["Password:   correct-horse-battery", &next]);
            assert!(line_covered(&detect(&ocr, Categories::default()), &ocr.lines[1]), "{rest}");
        }
    }

    #[test]
    fn a_prompt_as_ocr_misreads_it_is_not_the_rest_of_a_secret() {
        // As macOS Vision and Windows read "user@demo:~$".
        for prompt in ["user@demo:\u{bf}$", "user@demo\u{1ea1}\u{1ea0}$", "user@demo:pv$", "use r@demo :", "root@host:/#", "me@mac~%"] {
            let ocr = terminal(&["DB_PASSWORD=correct-horse-battery", prompt]);
            assert!(line_untouched(&detect(&ocr, Categories::default()), &ocr.lines[1]), "{prompt}");
        }
    }

    /// Known limit: a rest that reads as a setting of its own is left alone, as the next line of a .env file is.
    #[test]
    fn a_rest_that_looks_like_a_setting_is_not_covered() {
        for rest in ["abc=def", "abc:def", "MY_VALUE"] {
            let ocr = terminal(&["DB_PASSWORD=correct-horse-battery", rest]);
            assert!(line_untouched(&detect(&ocr, Categories::default()), &ocr.lines[1]), "{rest}");
        }
    }

    #[test]
    fn the_rest_of_a_wrapped_secret_follows_the_api_key_switch() {
        let ocr = terminal(&["DB_PASSWORD=correct-horse-battery", "staple"]);
        assert!(detect(&ocr, Categories { api_keys: false, ..Default::default() }).is_empty());
    }

    #[test]
    fn ordinary_next_line_is_not_swallowed() {
        let a = line(&["API", "key:", "sk-live-9fJ2kLm8QpRt5vXz1aBc"]);
        let b = next_line(&a, &["Created", "yesterday"]);
        let hits = detect(&OcrResult { lines: vec![a.clone(), b.clone()] }, Categories::default());
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert!(!hits.iter().any(|h| covers(h, &b.words[0])));
    }

    #[test]
    fn ignores_ordinary_text() {
        assert!(cats_found(&["Version", "1.2.3", "released", "on", "2026-11-10", "build", "12345"]).is_empty());
        assert!(cats_found(&["Account", "settings"]).is_empty());
        assert!(cats_found(&["4111", "1111", "1111", "1112"]).is_empty());
        assert!(cats_found(&["Order", "AB12", "CDEF", "GHJK", "LMNP"]).is_empty());
        // Luhn-valid by chance, but no card network issues numbers like these.
        assert!(cats_found(&["Order", "3456", "7890", "1234", "56"]).is_empty());
        assert!(cats_found(&["Order", "AB12", "3456", "7890", "1234", "56"]).is_empty());
        assert!(cats_found(&["Tracking", "1000", "0000", "0000", "08"]).is_empty());
        assert!(cats_found(&["Invoice", "7777", "7777", "7777", "73"]).is_empty());
        assert!(cats_found(&["ISO", "8601", "and", "UTF8", "text"]).is_empty());
    }

    /// End to end on the real platform OCR engine (Windows.Media.Ocr, macOS Vision,
    /// tesseract on Linux). CI runs it on all three.
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    #[test]
    fn platform_ocr_finds_all_categories_in_fixture() {
        use crate::ocr::recognize;
        let lang = if cfg!(target_os = "linux") { "eng" } else { "en-US" };
        let img = image::open(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/sensitive.png")).unwrap().to_rgba8();
        let ocr = recognize(&img, Some(lang)).or_else(|_| recognize(&img, None)).unwrap();
        let mut found: Vec<Category> = detect(&ocr, Categories::default()).into_iter().map(|h| h.category).collect();
        found.sort_by_key(|c| *c as u8);
        found.dedup();
        assert_eq!(
            found,
            vec![Category::Email, Category::CreditCard, Category::IpAddress, Category::ApiKey],
            "OCR lines: {:?}",
            ocr.lines.iter().map(|l| &l.text).collect::<Vec<_>>()
        );
    }

    /// Keys that wrap onto the next line, read by the real platform OCR engine.
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    #[test]
    fn platform_ocr_covers_wrapped_keys_in_fixture() {
        use crate::ocr::recognize;
        let lang = if cfg!(target_os = "linux") { "eng" } else { "en-US" };
        let img = image::open(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/wrapped-key.png")).unwrap().to_rgba8();
        let ocr = recognize(&img, Some(lang)).or_else(|_| recognize(&img, None)).unwrap();
        let hits = detect(&ocr, Categories::default());
        let lines: Vec<&String> = ocr.lines.iter().map(|l| &l.text).collect();
        // Each piece of both keys, on both lines, must be under an API key box.
        for piece in ["9fJ2", "5vXz", "a8F3", "B7nP"] {
            let words: Vec<&Word> = ocr.lines.iter().flat_map(|l| &l.words).filter(|w| w.text.contains(piece)).collect();
            assert!(!words.is_empty(), "OCR did not read {piece}: {lines:?}");
            for w in words {
                assert!(
                    hits.iter().any(|h| h.category == Category::ApiKey && covers(h, w)),
                    "{piece} ({:?}) is not covered. OCR lines: {lines:?}, hits: {hits:?}",
                    w.text
                );
            }
        }
    }

    /// Synthetic screenshots from scripts/redact-fixtures.mjs (small text, dark and mixed
    /// themes, scaled displays, text cut off at the edge, wrapped values, a contact card with phone numbers
    /// and lookalike decoys), read the way the app
    /// reads them (`ocr::recognize`). Every secret's pixels must end up under boxes of its
    /// category, however the engine spells the text. All misses are listed together, with
    /// what OCR read. Set LUMELA_TEST_TESSERACT=1 to also run tesseract on macOS or Windows.
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    #[test]
    fn platform_ocr_covers_secrets_in_synthetic_screenshots() {
        use crate::ocr::{engine, recognize_with, OcrEngine, UPSCALE_SMALL};
        use std::collections::BTreeMap;

        #[derive(Deserialize)]
        struct Secret {
            category: Category,
            text: String,
            /// x, y, width, height in image pixels; one per line the secret is drawn on.
            rects: Vec<[f32; 4]>,
            /// Engine name to why it still misses this secret.
            #[serde(default)]
            known_misses: BTreeMap<String, String>,
        }
        #[derive(Deserialize)]
        struct Decoy {
            text: String,
            rects: Vec<[f32; 4]>,
        }
        #[derive(Deserialize)]
        struct Case {
            file: String,
            about: String,
            secrets: Vec<Secret>,
            /// Plain text that looks a little like a secret: no box of any category may cover it.
            #[serde(default)]
            decoys: Vec<Decoy>,
        }

        let platform = if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "vision" } else { "tesseract" };
        let mut engines: Vec<(&str, Box<dyn OcrEngine + Send>, bool, &str)> =
            vec![(platform, engine(), UPSCALE_SMALL, if platform == "tesseract" { "eng" } else { "en-US" })];
        if platform != "tesseract" && std::env::var_os("LUMELA_TEST_TESSERACT").is_some() {
            engines.push(("tesseract", crate::ocr::tesseract(), true, "eng"));
            // LUMELA_TEST_TESSERACT=only leaves the platform's engine out.
            if std::env::var("LUMELA_TEST_TESSERACT").is_ok_and(|v| v == "only") {
                engines.remove(0);
            }
        }

        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/redact");
        let cases: Vec<Case> = serde_json::from_str(&std::fs::read_to_string(format!("{dir}/cases.json")).unwrap()).unwrap();
        assert!(!cases.is_empty());
        let mut failures = Vec::new();
        // LUMELA_TEST_FIXTURES=wrap- runs only the files whose name starts with "wrap-".
        let only = std::env::var("LUMELA_TEST_FIXTURES").unwrap_or_default();
        for (name, engine, upscale, lang) in &engines {
            for case in cases.iter().filter(|c| c.file.starts_with(&only)) {
                let img = image::open(format!("{dir}/{}", case.file)).unwrap().to_rgba8();
                let mut ocr = recognize_with(engine.as_ref(), &img, Some(lang), *upscale)
                    .or_else(|_| recognize_with(engine.as_ref(), &img, None, *upscale))
                    .unwrap_or_else(|e| panic!("[{name}] {}: {e}", case.file));
                // As the app runs it: the platform's engine gets the second pass for long runs.
                if *name == platform && crate::ocr::READ_MISSED_RUNS {
                    crate::ocr::read_missed(engine.as_ref(), &img, Some(lang), &mut ocr).unwrap();
                }
                let hits = detect(&ocr, phone_cats());
                let mut misses = Vec::new();
                for decoy in &case.decoys {
                    for &[x, y, w, h] in &decoy.rects {
                        let covered = covered_width(&hits, x, y, w, h);
                        if covered > 0.35 * h {
                            misses.push(format!("{:?} is not a secret but {covered:.0} of {w:.0} px on the line x={x:.0}..{:.0} y={y:.0} is covered", decoy.text, x + w));
                        }
                    }
                }
                for secret in &case.secrets {
                    for &[x, y, w, h] in &secret.rects {
                        let uncovered = uncovered_width(&hits, secret.category, x, y, w, h);
                        // Up to about a third of a character at the ends is the engine's box being tight.
                        if uncovered > 0.35 * h {
                            if let Some(why) = secret.known_misses.get(*name) {
                                eprintln!("[{name}] {}: known miss for {:?} ({why})", case.file, secret.text);
                                continue;
                            }
                            misses.push(format!(
                                "{:?} {:?}: {uncovered:.0} of {w:.0} px uncovered on the line x={x:.0}..{:.0} y={y:.0}, boxes {:?}",
                                secret.category,
                                secret.text,
                                x + w,
                                hits.iter()
                                    .filter(|b| b.category == secret.category && b.y <= y + h / 2.0 && y + h / 2.0 <= b.y + b.h)
                                    .map(|b| (b.x.round(), (b.x + b.w).round()))
                                    .collect::<Vec<_>>()
                            ));
                        }
                    }
                }
                if misses.is_empty() {
                    continue;
                }
                let lines: Vec<&String> = ocr.lines.iter().map(|l| &l.text).collect();
                failures.push(format!("[{name}] {} ({}):\n  {}\n  OCR read: {lines:?}", case.file, case.about, misses.join("\n  ")));
            }
        }
        assert!(failures.is_empty(), "\n{}", failures.join("\n"));
    }

    /// How much of the line from (x, y) of width `w` and height `h`, taken through its middle,
    /// a box of any category covers.
    fn covered_width(hits: &[Hit], x: f32, y: f32, w: f32, h: f32) -> f32 {
        let mid = y + h / 2.0;
        hits.iter()
            .filter(|b| b.y <= mid && mid <= b.y + b.h)
            .map(|b| ((b.x + b.w).min(x + w) - b.x.max(x)).max(0.0))
            .fold(0.0, f32::max)
    }

    /// How much of the line from (x, y) of width `w` and height `h`, taken through its middle,
    /// no box of `category` covers.
    fn uncovered_width(hits: &[Hit], category: Category, x: f32, y: f32, w: f32, h: f32) -> f32 {
        let mid = y + h / 2.0;
        let mut spans: Vec<(f32, f32)> = hits
            .iter()
            .filter(|b| b.category == category && b.y <= mid && mid <= b.y + b.h)
            .map(|b| (b.x.max(x), (b.x + b.w).min(x + w)))
            .filter(|(a, b)| b > a)
            .collect();
        spans.sort_by(|a, b| a.0.total_cmp(&b.0));
        let (mut covered, mut end) = (0.0, x);
        for (a, b) in spans {
            if b > end {
                covered += b - a.max(end);
                end = b;
            }
        }
        w - covered
    }

    #[test]
    fn respects_disabled_categories() {
        let cats = Categories { emails: false, ..Default::default() };
        let r = detect(&OcrResult { lines: vec![line(&["a@b.com"])] }, cats);
        assert!(r.is_empty());
    }

    fn custom(words: &[&str]) -> Categories {
        Categories { custom_words: words.iter().map(|w| w.to_string()).collect(), ..Default::default() }
    }

    /// The texts of the words under custom word boxes.
    fn custom_found(l: &Line, words: &[&str]) -> Vec<String> {
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, custom(words));
        hits.iter()
            .filter(|h| h.category == Category::CustomWord)
            .map(|h| l.words.iter().filter(|w| covers(h, w)).map(|w| w.text.as_str()).collect::<Vec<_>>().join(" "))
            .collect()
    }

    #[test]
    fn custom_word_is_found_whole_and_case_insensitive() {
        let l = line(&["Invoice", "for", "ACME,", "sent", "to", "acme"]);
        assert_eq!(custom_found(&l, &["Acme"]), vec!["ACME,", "acme"]);
    }

    #[test]
    fn custom_word_matches_a_piece_between_separators() {
        let l = line(&["acme-prod-db", "db.acme.local", "ops@acme", "acme_staging", "acme:443"]);
        assert_eq!(
            custom_found(&l, &["acme"]),
            vec!["acme-prod-db", "db.acme.local", "ops@acme", "acme_staging", "acme:443"]
        );
    }

    #[test]
    fn custom_word_does_not_match_inside_another_word() {
        assert!(custom_found(&line(&["pacme", "acmesoft", "acmeprod-db"]), &["acme"]).is_empty());
    }

    #[test]
    fn multi_word_entry_is_one_box_over_adjacent_words() {
        let l = line(&["Signed", "by", "Acme", "corp.", "today", "and", "Acme", "alone"]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, custom(&["Acme Corp"]));
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert!(covers(&hits[0], &l.words[2]) && covers(&hits[0], &l.words[3]));
        assert!(!covers(&hits[0], &l.words[6]));
    }

    #[test]
    fn longer_entries_win_and_words_are_covered_once() {
        let l = line(&["Acme", "Corp", "and", "Acme"]);
        assert_eq!(custom_found(&l, &["Acme", "Acme Corp"]), vec!["Acme Corp", "Acme"]);
    }

    #[test]
    fn punctuation_around_an_entry_is_ignored() {
        let l = line(&["Acme", "Corp", "and", "acme", "kept", "secret."]);
        assert_eq!(custom_found(&l, &["Acme Corp.", "@acme", "(secret)"]), vec!["Acme Corp", "acme", "secret."]);
        assert!(custom_found(&l, &["--", "\"\""]).is_empty());
    }

    #[test]
    fn empty_and_blank_entries_are_ignored() {
        assert!(custom_found(&line(&["anything", "here"]), &["", "   "]).is_empty());
    }

    #[test]
    fn a_word_another_category_found_is_not_counted_twice() {
        let hits = detect(&OcrResult { lines: vec![line(&["jane@acme.com"])] }, custom(&["acme"]));
        assert_eq!(hits.iter().map(|h| h.category).collect::<Vec<_>>(), vec![Category::Email]);
    }

    #[test]
    fn settings_saved_before_the_list_still_load() {
        let cats: Categories =
            serde_json::from_str(r#"{"emails":true,"creditCards":false,"ipAddresses":true,"apiKeys":true}"#).unwrap();
        assert!(cats.custom_words.is_empty());
        assert!(cats.ibans);
        assert!(cats.national_ids);
        assert!(!cats.credit_cards);
        // Phone numbers stay off for settings saved before they were detected.
        assert!(!cats.phones);
    }

    /// Not a check: writes what the app reads and finds on an image, for the README pictures (scripts/docs-scene.mjs).
    #[test]
    #[ignore]
    fn writes_what_auto_redact_finds() {
        let img = image::open(std::env::var("LUMELA_SCENE").unwrap()).unwrap().to_rgba8();
        let platform = crate::ocr::engine();
        let read = |engine: &dyn crate::ocr::OcrEngine, lang| {
            let mut ocr = crate::ocr::recognize_with(engine, &img, Some(lang), crate::ocr::UPSCALE_SMALL)?;
            if crate::ocr::READ_MISSED_RUNS {
                crate::ocr::read_missed(engine, &img, Some(lang), &mut ocr)?;
            }
            Ok::<_, String>(ocr)
        };
        // macOS Vision sometimes fails on every image for a while.
        let ocr = read(platform.as_ref(), "en-US").or_else(|_| read(crate::ocr::tesseract().as_ref(), "eng")).unwrap();
        let found = serde_json::json!({ "hits": detect(&ocr, Categories::default()), "ocr": ocr });
        std::fs::write(std::env::var("LUMELA_SCENE_OUT").unwrap(), found.to_string()).unwrap();
    }

    fn phone_cats() -> Categories {
        Categories { phones: true, ..Default::default() }
    }

    /// The texts under phone number boxes, one string per box, with phone numbers turned on.
    fn phones_in(l: &Line) -> Vec<String> {
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, phone_cats());
        hits.iter()
            .filter(|h| h.category == Category::Phone)
            .map(|h| l.words.iter().filter(|w| covers(h, w)).map(|w| w.text.as_str()).collect::<Vec<_>>().join(" "))
            .collect()
    }

    fn phones(words: &[&str]) -> Vec<String> {
        phones_in(&line(words))
    }

    // The numbers below are reserved for fiction: +44 20 7946 0xxx, 555-01xx, and Turkish-style made-up ones.

    #[test]
    fn phone_with_a_country_code_is_found_in_any_grouping() {
        assert_eq!(phones(&["Call", "+90", "532", "123", "45", "67", "now"]), vec!["+90 532 123 45 67"]);
        assert_eq!(phones(&["+44", "20", "7946", "0958"]), vec!["+44 20 7946 0958"]);
        assert_eq!(phones(&["+905321234567"]), vec!["+905321234567"]);
        assert_eq!(phones(&["+1-555-0100"]), vec!["+1-555-0100"]);
        // A country code of one to three digits, and a long first group when it is the whole number.
        assert_eq!(phones(&["+353", "1", "234", "5678"]), vec!["+353 1 234 5678"]);
        assert_eq!(phones(&["+1", "555", "0100"]), vec!["+1 555 0100"]);
        assert_eq!(phones(&["+7", "495", "123", "45", "67"]), vec!["+7 495 123 45 67"]);
        assert_eq!(phones(&["+44", "(0)", "20", "7946", "0958"]), vec!["+44 (0) 20 7946 0958"]);
        // After a country code the groups can be long: a German landline, a UK mobile, a Spanish number in one piece.
        assert_eq!(phones(&["+49", "30", "12345678"]), vec!["+49 30 12345678"]);
        assert_eq!(phones(&["+44", "7700", "900123"]), vec!["+44 7700 900123"]);
        assert_eq!(phones(&["+34", "912345678"]), vec!["+34 912345678"]);
        assert_eq!(phones(&["+91", "9876543210"]), vec!["+91 9876543210"]);
        assert_eq!(phones(&["Phone:", "+49", "30", "12345678"]), vec!["+49 30 12345678"]);
        // A full stop that ends the sentence is not part of the number but its word is covered.
        assert_eq!(phones(&["Reach", "us", "+44", "20", "7946", "0958."]), vec!["+44 20 7946 0958."]);
    }

    #[test]
    fn phone_after_a_label_is_found_without_a_country_code() {
        assert_eq!(phones(&["Phone:", "(555)", "123-4567"]), vec!["(555) 123-4567"]);
        assert_eq!(phones(&["Tel", "0532", "123", "45", "67"]), vec!["0532 123 45 67"]);
        assert_eq!(phones(&["Mobile:", "555-0123"]), vec!["555-0123"]);
        assert_eq!(phones(&["GSM:", "5321234567"]), vec!["5321234567"]);
        assert_eq!(phones(&["Telefon:", "0532", "123", "45", "67"]), vec!["0532 123 45 67"]);
        assert_eq!(phones(&["Cep", "Telefonu:", "0532", "123", "45", "67"]), vec!["0532 123 45 67"]);
        assert_eq!(phones(&["Phone", "number:", "555", "0100"]), vec!["555 0100"]);
        assert_eq!(phones(&["Phone:", "+44", "20", "7946", "0958"]), vec!["+44 20 7946 0958"]);
        assert_eq!(phones(&["Tél:", "01", "23", "45", "67", "89"]), vec!["01 23 45 67 89"]);
        assert_eq!(phones(&["TÉL.", "0123456789"]), vec!["0123456789"]);
    }

    #[test]
    fn phone_label_in_the_same_word_is_found() {
        let l = line(&["Tel:+905321234567", "Phone:555-0100,"]);
        assert_eq!(phones_in(&l), vec!["Tel:+905321234567", "Phone:555-0100,"]);
        assert_eq!(phones(&["Tél:0123456789"]), vec!["Tél:0123456789"]);
    }

    #[test]
    fn a_label_is_not_covered_only_the_number() {
        let l = line(&["Phone:", "555", "0100", "Fax:", "555", "0101"]);
        let hits = detect(&OcrResult { lines: vec![l.clone()] }, phone_cats());
        assert_eq!(hits.len(), 2, "{hits:?}");
        assert!(!covers(&hits[0], &l.words[0]) && covers(&hits[0], &l.words[1]) && covers(&hits[0], &l.words[2]));
        assert!(!covers(&hits[1], &l.words[3]) && covers(&hits[1], &l.words[5]));
    }

    #[test]
    fn digits_without_a_label_or_country_code_are_not_a_phone_number() {
        for w in [
            &["Call", "0532", "123", "45", "67"][..],
            &["(555)", "123-4567"],
            &["555-0123"],
            &["5321234567"],
            &["Order", "20261130", "1234", "5678"],
            &["Invoice", "10045672"],
        ] {
            assert!(phones(w).is_empty(), "{w:?} should not be a phone number: {:?}", phones(w));
        }
    }

    #[test]
    fn dates_times_versions_money_and_ids_are_not_phone_numbers() {
        for w in [
            // Not labelled, so they need a country code, and none has one.
            &["Date:", "2026-11-30"][..],
            &["Due", "30.11.2026"],
            &["Due", "11/30/2026"],
            &["Time", "12:30:45"],
            &["Version", "v1.2.3"],
            &["Build", "1.2.3.4"],
            &["Total:", "1.234,56", "EUR"],
            &["Price", "1.234.567"],
            &["Order", "#12345678"],
            &["Session", "id", "20261130123045"],
            &["Tel", "support", "is", "open", "9", "to", "5"],
            // Labelled, but not a phone number.
            &["Phone:", "2026-11-30"],
            &["Tel:", "30.11.2026"],
            &["Phone:", "10.24.8.130"],
            &["Phone:", "1.234.567"],
            &["Phone:", "123456"],
            &["Phone:", "12345678901234567"],
            &["Phone:", "none"],
            // A plus that is not a country code.
            &["Score", "+12", "and", "+3"],
            &["x", "+1.5"],
            // Thousands-grouped figures with a sign in front.
            &["Revenue", "+20.000.000", "TL"],
            &["+12.345.678"],
            &["Phone:", "+20.000.000"],
            // A first group after the plus longer than a country code: diff stats and dashboards.
            &["Delta", "+1234", "5678"],
            &["Delta", "+1234", "5678", "9012"],
            &["Phone:", "+1234", "5678"],
            // A first group that is not a country code: no code of one digit but 1 and 7, none starting with 1 or 7 otherwise.
            &["+12", "345", "678"],
            &["+100", "200", "300"],
            &["Score:", "+3", "1234", "5678"],
            &["Phone:", "+12", "345", "678"],
            &["+71", "234", "5678"],
            // "cell" is not a label: spreadsheet text.
            &["Cell", "1234", "5678"],
            &["Cell:", "1234", "5678"],
        ] {
            assert!(phones(w).is_empty(), "{w:?} should not be a phone number: {:?}", phones(w));
        }
    }

    #[test]
    fn a_number_stops_before_what_follows_it() {
        // More than 15 digits would not be a phone number: the last group is left out.
        assert_eq!(phones(&["+44", "20", "7946", "0958", "2026"]), vec!["+44 20 7946 0958"]);
        // Other words end the number, and a long group is not one of its groups.
        assert_eq!(phones(&["Tel", "555", "0100", "ext", "12"]), vec!["555 0100"]);
        assert_eq!(phones(&["Tel", "555", "0100", "12345"]), vec!["555 0100"]);
        // Without a country code a long group is still not part of the number.
        assert_eq!(phones(&["Phone:", "030", "1234", "12345678"]), vec!["030 1234"]);
        // A number with a country code stops at 15 digits, however its groups are cut.
        assert_eq!(phones(&["+49", "30", "12345678", "20261130"]), vec!["+49 30 12345678"]);
        assert_eq!(phones(&["+44", "20", "7946", "0958", "Ref", "1234"]), vec!["+44 20 7946 0958"]);
        // A second country code starts another number.
        assert_eq!(phones(&["+44", "20", "7946", "0958", "+90", "532", "123", "45", "67"]).len(), 2);
    }

    #[test]
    fn a_number_is_not_joined_to_a_group_in_another_column() {
        let mut l = line(&["Phone:", "555", "0100", "2026"]);
        l.words[3].x += 300.0;
        assert_eq!(phones_in(&l), vec!["555 0100"]);
    }

    #[test]
    fn a_number_far_from_its_label_is_not_labelled() {
        let mut l = line(&["Phone", "555", "0100"]);
        for w in &mut l.words[1..] {
            w.x += 300.0;
        }
        assert!(phones_in(&l).is_empty());
    }

    #[test]
    fn phone_numbers_are_off_unless_asked_for() {
        assert!(!Categories::default().phones);
        let l = line(&["Phone:", "555", "0100", "+44", "20", "7946", "0958"]);
        assert!(detect(&OcrResult { lines: vec![l] }, Categories::default()).is_empty());
    }

    #[test]
    fn other_categories_keep_what_they_found() {
        // A card number, an IP address and an email after a label stay what they are.
        let l = line(&["Phone:", "4111", "1111", "1111", "1111"]);
        let hits = detect(&OcrResult { lines: vec![l] }, phone_cats());
        assert_eq!(hits.iter().map(|h| h.category).collect::<Vec<_>>(), vec![Category::CreditCard]);
        let hits = detect(&OcrResult { lines: vec![line(&["Phone:", "10.24.8.130"])] }, phone_cats());
        assert_eq!(hits.iter().map(|h| h.category).collect::<Vec<_>>(), vec![Category::IpAddress]);
        let hits = detect(&OcrResult { lines: vec![line(&["Tel:", "jane@example.com"])] }, phone_cats());
        assert_eq!(hits.iter().map(|h| h.category).collect::<Vec<_>>(), vec![Category::Email]);
    }

    #[test]
    fn a_contact_card_gets_a_box_per_number_and_nothing_else() {
        let l = line(&["Jane", "Doe", "Phone:", "+44", "20", "7946", "0958", "Date:", "2026-11-30", "Total:", "1.234,56"]);
        assert_eq!(phones_in(&l), vec!["+44 20 7946 0958"]);
    }

    #[test]
    fn the_phone_category_is_called_phone_in_json() {
        assert_eq!(serde_json::to_string(&Category::Phone).unwrap(), "\"phone\"");
        let cats: Categories = serde_json::from_str(r#"{"emails":true,"creditCards":true,"ipAddresses":true,"apiKeys":true,"phones":true}"#).unwrap();
        assert!(cats.phones);
    }
}

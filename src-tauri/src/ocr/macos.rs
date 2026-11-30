//! macOS Vision (VNRecognizeTextRequest). Vision returns line boxes; each word's box comes
//! from `boundingBoxForRange:`, falling back to the line box split by character share.

use std::io::Cursor;

use image::RgbaImage;
use objc2::AnyThread;
use objc2_foundation::{NSArray, NSData, NSDictionary, NSRange, NSString};
use objc2_vision::{
    VNImageRequestHandler, VNRecognizeTextRequest, VNRecognizedText, VNRequest, VNRequestTextRecognitionLevel,
};

use super::{split_words, Line, OcrEngine, OcrLanguage, OcrResult, Word};

/// Word boxes from Vision itself. Splitting the line by character count puts the boxes
/// off by up to a character on proportional fonts ("API key:" is narrower than its share),
/// which can leave the first letter of a secret outside its box.
fn word_boxes(best: &VNRecognizedText, text: &str, line: (f32, f32, f32, f32), iw: f32, ih: f32) -> Vec<Word> {
    let (lx, ly, lw, lh) = line;
    let mut out = split_words(text, lx, ly, lw, lh);
    // UTF-16 offset of each word, which is what NSRange counts.
    let mut offset = 0usize;
    let mut k = 0;
    for part in text.split(' ') {
        let len = part.encode_utf16().count();
        if len > 0 {
            if let Ok(obs) = unsafe { best.boundingBoxForRange_error(NSRange::new(offset, len)) } {
                let b = unsafe { obs.boundingBox() };
                let (w, h) = (b.size.width as f32 * iw, b.size.height as f32 * ih);
                if w > 0.0 && h > 0.0 {
                    let word = &mut out[k];
                    word.x = b.origin.x as f32 * iw;
                    word.w = w;
                    word.y = ih - b.origin.y as f32 * ih - h;
                    word.h = h;
                }
            }
            k += 1;
        }
        offset += len + 1;
    }
    out
}

pub struct VisionOcr;

impl OcrEngine for VisionOcr {
    fn recognize(&self, image: &RgbaImage, language: Option<&str>) -> Result<OcrResult, String> {
        let mut png = Vec::new();
        image
            .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        let data = NSData::with_bytes(&png);
        let handler = VNImageRequestHandler::initWithData_options(VNImageRequestHandler::alloc(), &data, &NSDictionary::new());

        let request = VNRecognizeTextRequest::new();
        request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
        request.setUsesLanguageCorrection(true);
        if let Some(tag) = language.filter(|l| !l.is_empty()) {
            request.setRecognitionLanguages(&NSArray::from_retained_slice(&[NSString::from_str(tag)]));
        }
        // VNRecognizeTextRequest → VNImageBasedRequest → VNRequest via Deref.
        let as_request: &VNRequest = &request;
        handler
            .performRequests_error(&NSArray::from_slice(&[as_request]))
            .map_err(|e| format!("Vision error: {}", e.localizedDescription()))?;

        let (iw, ih) = (image.width() as f32, image.height() as f32);
        let mut lines = Vec::new();
        if let Some(results) = request.results() {
            for obs in results.iter() {
                let Some(best) = obs.topCandidates(1).firstObject() else { continue };
                let text = best.string().to_string();
                // Normalised, origin bottom-left → pixels, origin top-left.
                let b = unsafe { obs.boundingBox() };
                let (x, w) = (b.origin.x as f32 * iw, b.size.width as f32 * iw);
                let h = b.size.height as f32 * ih;
                let y = ih - (b.origin.y as f32 * ih) - h;
                lines.push(Line { words: word_boxes(&best, &text, (x, y, w, h), iw, ih), text });
            }
        }
        Ok(OcrResult { lines })
    }

    fn languages(&self) -> Result<Vec<OcrLanguage>, String> {
        let request = VNRecognizeTextRequest::new();
        let langs = unsafe { request.supportedRecognitionLanguagesAndReturnError() }
            .map_err(|e| format!("Vision error: {}", e.localizedDescription()))?;
        Ok(langs.iter().map(|s| OcrLanguage { tag: s.to_string(), name: s.to_string() }).collect())
    }
}

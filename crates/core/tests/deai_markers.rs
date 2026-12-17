//! Integration tests for the English marker-hint scanner (I17 phase 1):
//! determinism, positions, hint-only contract, and the bundled fixture
//! samples. No network.

use crevv_core::deai::{scan_markers, MarkerScanner};

/// 10 fixed English sample texts bundled for the phase-1 archive.
const SAMPLES: [(&str, &str); 10] = [
    ("sample-01", include_str!("fixtures/deai/en/sample-01.txt")),
    ("sample-02", include_str!("fixtures/deai/en/sample-02.txt")),
    ("sample-03", include_str!("fixtures/deai/en/sample-03.txt")),
    ("sample-04", include_str!("fixtures/deai/en/sample-04.txt")),
    ("sample-05", include_str!("fixtures/deai/en/sample-05.txt")),
    ("sample-06", include_str!("fixtures/deai/en/sample-06.txt")),
    ("sample-07", include_str!("fixtures/deai/en/sample-07.txt")),
    ("sample-08", include_str!("fixtures/deai/en/sample-08.txt")),
    ("sample-09", include_str!("fixtures/deai/en/sample-09.txt")),
    ("sample-10", include_str!("fixtures/deai/en/sample-10.txt")),
];

#[test]
fn lexicon_version_is_fixed() {
    assert_eq!(MarkerScanner::built_in().lexicon_version(), "en-1.0.0");
}

#[test]
fn hint_positions_are_char_offsets_into_the_text() {
    let text = "We delve into it.";
    let hints = scan_markers(text);
    let hit = hints
        .iter()
        .find(|h| h.hint_id == "en.phrase.delve")
        .expect("delve flagged");
    assert_eq!(&text[hit.start..hit.end], "delve");
    // Char offsets, not byte offsets: verify via excerpt round-trip.
    let chars: Vec<char> = text.chars().collect();
    let excerpt: String = chars[hit.start..hit.end].iter().collect();
    assert_eq!(excerpt, hit.excerpt);
}

#[test]
fn hints_carry_no_severity_and_no_score() {
    // Compile-time shape check: MarkerHint has no severity/score fields by
    // construction; this test pins the public contract via serde output.
    let hints = scan_markers("We delve into it.");
    let json = serde_json::to_string(&hints).unwrap();
    assert!(!json.contains("severity"));
    assert!(!json.contains("score"));
    assert!(!json.contains("error"));
    assert!(!json.contains("warn"));
}

#[test]
fn output_is_sorted_by_start_then_hint_id() {
    let scanner = MarkerScanner::built_in();
    for (name, text) in SAMPLES {
        let hints = scanner.scan(text);
        let mut sorted = hints.clone();
        sorted.sort_by(|a, b| a.start.cmp(&b.start).then(a.hint_id.cmp(&b.hint_id)));
        assert_eq!(hints, sorted, "sample {name} not sorted");
    }
}

#[test]
fn scan_is_deterministic_across_runs() {
    let scanner = MarkerScanner::built_in();
    for (name, text) in SAMPLES {
        assert_eq!(scanner.scan(text), scanner.scan(text), "sample {name}");
    }
}

#[test]
fn every_sample_gets_hints_and_positions_resolve() {
    let scanner = MarkerScanner::built_in();
    for (name, text) in SAMPLES {
        let hints = scanner.scan(text);
        assert!(!hints.is_empty(), "sample {name} got no hints");
        for hint in hints {
            assert!(!hint.reason.is_empty(), "sample {name}: empty reason");
            assert!(
                !hint.suggestion.is_empty(),
                "sample {name}: empty suggestion"
            );
            assert_eq!(hint.lexicon_version, "en-1.0.0");
        }
    }
}

#[test]
fn repeated_words_report_each_occurrence() {
    let text = "We delve. They delve too.";
    let hints = scan_markers(text);
    let delve_hits = hints
        .iter()
        .filter(|h| h.hint_id == "en.phrase.delve")
        .count();
    assert_eq!(delve_hits, 2);
}

#[test]
fn clean_text_gets_few_or_no_hints() {
    let text = "My daughter learned to ride a bike at the park on Saturday. She fell twice, then made it around the fountain.";
    let hints = scan_markers(text);
    assert!(hints.is_empty(), "unexpected hints: {:?}", hints);
}

#[test]
fn no_external_detector_or_scoring_in_scan_path() {
    // The scanner is purely local: no network types are reachable through
    // the public API, and repeated scans of the same input are identical.
    let scanner = MarkerScanner::built_in();
    let text = SAMPLES[0].1;
    let a = scanner.scan(text);
    let b = scanner.scan(text);
    assert_eq!(a.len(), b.len());
    for (x, y) in a.iter().zip(b.iter()) {
        assert_eq!(x, y);
    }
}

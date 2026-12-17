//! Sample archiving tool for the deai marker lexicon (I17 phase 1).
//!
//! Reads fixed English sample texts, runs the marker scan on each (and on a
//! supplied directory of offline rewrites when present), and prints the raw
//! JSON needed for the phase-1 archive: lexicon version, per-sample raw
//! hints, hint counts, word counts, and hints per 100 words.
//!
//! Usage:
//!   crevv-deai-sample <samples-dir> [rewrites-dir]
//!
//! No network, no keys, no storage writes.

use std::path::PathBuf;
use std::process::ExitCode;

use crevv_core::deai::{build_preview, scan_markers, MarkerScanner};

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let samples_dir = match args.next() {
        Some(dir) => PathBuf::from(dir),
        None => {
            eprintln!("usage: crevv-deai-sample <samples-dir> [rewrites-dir]");
            return ExitCode::from(2);
        }
    };
    let rewrites_dir = args.next().map(PathBuf::from);

    let scanner = MarkerScanner::built_in();
    let mut sample_paths: Vec<PathBuf> = match std::fs::read_dir(&samples_dir) {
        Ok(entries) => entries
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "txt"))
            .collect(),
        Err(err) => {
            eprintln!("cannot read samples dir {}: {err}", samples_dir.display());
            return ExitCode::from(2);
        }
    };
    sample_paths.sort();

    let mut report = serde_json::json!({
        "lexicon_version": scanner.lexicon_version(),
        "scanner": "deai-en-markers",
    });

    let mut samples = Vec::new();
    for path in &sample_paths {
        let name = path
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let Ok(text) = std::fs::read_to_string(path) else {
            eprintln!("cannot read sample {}", path.display());
            return ExitCode::from(2);
        };
        let hints = scan_markers(&text);
        let words = text.split_whitespace().count();
        let mut entry = serde_json::json!({
            "sample": name,
            "word_count": words,
            "hint_count": hints.len(),
            "hints_per_100_words": round2(hints.len() as f64 * 100.0 / words.max(1) as f64),
            "raw_hints": hints,
        });

        if let Some(rewrites_dir) = &rewrites_dir {
            let rewrite_path = rewrites_dir.join(format!("{name}.txt"));
            match std::fs::read_to_string(&rewrite_path) {
                Ok(rewritten) => {
                    let preview = build_preview(&text, &rewritten);
                    let after_words = rewritten.split_whitespace().count();
                    entry["rewrite_source"] = serde_json::json!(
                        "offline fixture supplied on the command line (not a live model run)"
                    );
                    entry["rewritten_word_count"] = serde_json::json!(after_words);
                    entry["after"] = serde_json::json!({
                        "hint_count": preview.markers_after.len(),
                        "hints_per_100_words": round2(
                            preview.markers_after.len() as f64 * 100.0 / after_words.max(1) as f64
                        ),
                        "raw_hints": preview.markers_after,
                        "added_numbers": preview.added_numbers,
                        "added_names": preview.added_names,
                        "added_claims": preview.added_claims,
                    });
                }
                Err(err) => {
                    entry["rewrite_note"] = serde_json::json!(format!(
                        "no rewrite at {}: {err}",
                        rewrite_path.display()
                    ));
                }
            }
        }
        samples.push(entry);
    }
    report["samples"] = serde_json::json!(samples);

    println!(
        "{}",
        serde_json::to_string_pretty(&report).expect("report json")
    );
    ExitCode::SUCCESS
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

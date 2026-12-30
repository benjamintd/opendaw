//! Command results and terminal-safe text rendering.

use serde_json::Value;
use std::fmt::Write as _;

/// A successful command: `data` for `--json`, `text` for humans.
#[derive(Clone, Debug)]
pub struct Output {
    pub data: Value,
    pub text: String,
}

impl Output {
    pub fn new(data: Value, text: impl Into<String>) -> Self {
        Self {
            data,
            text: text.into(),
        }
    }

    /// Uses an indented rendering of `data` as the human text.
    pub fn tree(data: Value) -> Self {
        let mut text = String::new();
        write_tree(&mut text, &data, 0);
        Self { data, text }
    }
}

/// Escapes control characters: names and labels come from collaborators.
pub fn safe(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_control() {
            out.extend(c.escape_default());
        } else {
            out.push(c);
        }
    }
    out
}

/// `1 clip`, `2 clips`.
pub fn counted(n: usize, noun: &str) -> String {
    format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
}

fn scalar(value: &Value) -> String {
    match value {
        Value::String(s) => safe(s),
        Value::Null => "-".to_string(),
        Value::Number(n) if n.is_f64() => {
            let rounded = (n.as_f64().unwrap_or(0.0) * 10_000.0).round() / 10_000.0;
            (rounded + 0.0).to_string()
        }
        other => other.to_string(),
    }
}

pub fn write_tree(out: &mut String, value: &Value, depth: usize) {
    let pad = "  ".repeat(depth);
    let nested = |v: &Value| match v {
        Value::Object(m) => !m.is_empty(),
        Value::Array(a) => a.iter().any(|x| x.is_object() || x.is_array()),
        _ => false,
    };
    match value {
        Value::Object(map) => {
            for (key, v) in map {
                if nested(v) {
                    let _ = writeln!(out, "{pad}{key}:");
                    write_tree(out, v, depth + 1);
                } else if let Value::Array(items) = v {
                    let line: Vec<String> = items.iter().map(scalar).collect();
                    let _ = writeln!(out, "{pad}{key}: [{}]", line.join(", "));
                } else {
                    let _ = writeln!(out, "{pad}{key}: {}", scalar(v));
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                match item {
                    Value::Object(m) if !m.values().any(nested) => {
                        let line: Vec<String> = m
                            .iter()
                            .map(|(k, v)| format!("{k}={}", scalar(v)))
                            .collect();
                        let _ = writeln!(out, "{pad}- {}", line.join(" "));
                    }
                    Value::Object(_) | Value::Array(_) => {
                        let _ = writeln!(out, "{pad}-");
                        write_tree(out, item, depth + 1);
                    }
                    other => {
                        let _ = writeln!(out, "{pad}- {}", scalar(other));
                    }
                }
            }
        }
        other => {
            let _ = writeln!(out, "{pad}{}", scalar(other));
        }
    }
}

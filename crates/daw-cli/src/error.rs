//! Uniform error type behind the `--json` envelope and the exit codes (ADR 0005 §2.3.B).

use serde_json::{Value, json};
use std::fmt;

/// Longest message or list we ever print; remote and file content is untrusted.
const MAX_MESSAGE_CHARS: usize = 2_000;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Exit {
    /// Network, runtime or I/O failure.
    Runtime = 1,
    /// Validation, usage or dirty workspace.
    Invalid = 2,
    /// Missing, rejected or insufficient credentials.
    Auth = 3,
    /// Missing or corrupt audio chunk.
    Chunk = 4,
}

#[derive(Clone, Debug)]
pub struct CliError {
    pub exit: Exit,
    pub code: String,
    pub message: String,
    pub details: Value,
}

pub type Result<T> = std::result::Result<T, CliError>;

impl CliError {
    pub fn new(exit: Exit, code: &str, message: impl Into<String>) -> Self {
        let message: String = message.into();
        Self {
            exit,
            code: code.to_string(),
            message: truncate_chars(&message, MAX_MESSAGE_CHARS),
            details: json!({}),
        }
    }

    pub fn runtime(code: &str, message: impl Into<String>) -> Self {
        Self::new(Exit::Runtime, code, message)
    }

    pub fn invalid(code: &str, message: impl Into<String>) -> Self {
        Self::new(Exit::Invalid, code, message)
    }

    pub fn auth(message: impl Into<String>) -> Self {
        Self::new(Exit::Auth, "unauthenticated", message)
    }

    pub fn chunk(code: &str, message: impl Into<String>) -> Self {
        Self::new(Exit::Chunk, code, message)
    }

    pub fn io(what: &str, error: &std::io::Error) -> Self {
        Self::runtime("io", format!("{what}: {error}"))
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = details;
        self
    }

    pub fn envelope(&self) -> Value {
        json!({
            "ok": false,
            "error": { "code": self.code, "message": self.message, "details": self.details },
        })
    }
}

impl fmt::Display for CliError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} [{}]", self.message, self.code)
    }
}

impl std::error::Error for CliError {}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    match s.char_indices().nth(max_chars) {
        Some((end, _)) => format!("{}…", &s[..end]),
        None => s.to_string(),
    }
}

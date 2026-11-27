//! One error type for every command; the frontend gets its message as a string.

use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("config: {0}")]
    Config(String),
    #[error("{0} is outside the document folders")]
    OutsideDocs(String),
    #[error("not a markdown file: {0}")]
    NotMarkdown(String),
    #[error("no colour scheme named \"{0}\"")]
    NoTheme(String),
    #[error("terminal {0} is not running")]
    NoSession(u32),
    #[error("terminal: {0}")]
    Pty(String),
    #[error("{0}")]
    Extension(String),
}

impl Serialize for Error {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

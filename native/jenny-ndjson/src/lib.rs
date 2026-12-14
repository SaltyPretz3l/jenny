//! Bounded newline-delimited line readers and splitters for Jenny's native helpers.
//!
//! Provides:
//! - [`read_line_bounded`] for synchronous [`std::io::BufRead`] streams (`jenny-computer`),
//! - [`LineSplitter`] for push-based chunk streams (`jenny-toolchain`),
//! - [`async_zeroize::ZeroizingLineReader`] (behind features `async` + `zeroize`) for
//!   secret-bearing async control streams (`jenny-team-bridge`).

#![deny(unsafe_op_in_unsafe_fn)]
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::io::BufRead;

/// What one bounded synchronous read produced.
#[derive(Debug, PartialEq, Eq)]
pub enum LineRead {
    /// End of input with nothing pending.
    Eof,
    /// One line, line feed (and a carriage return before it) removed.
    Line(Vec<u8>),
    /// A line longer than the cap; it was read to its end and thrown away.
    TooLong,
}

/// Read one line of at most `cap` bytes without ever holding more than `cap` bytes of it.
pub fn read_line_bounded<R: BufRead>(input: &mut R, cap: usize) -> std::io::Result<LineRead> {
    let mut line = Vec::new();
    let mut too_long = false;
    let mut saw_any = false;
    loop {
        let chunk = input.fill_buf()?;
        if chunk.is_empty() {
            if !saw_any {
                return Ok(LineRead::Eof);
            }
            break;
        }
        saw_any = true;
        let (taken, done) = match chunk.iter().position(|&b| b == b'\n') {
            Some(pos) => (pos, true),
            None => (chunk.len(), false),
        };
        if !too_long {
            let part = chunk.get(..taken).unwrap_or_default();
            if line.len() + part.len() > cap {
                too_long = true;
                line.clear();
            } else {
                line.extend_from_slice(part);
            }
        }
        input.consume(if done { taken + 1 } else { taken });
        if done {
            break;
        }
    }
    if too_long {
        return Ok(LineRead::TooLong);
    }
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    Ok(LineRead::Line(line))
}

/// One frame emitted by [`LineSplitter`].
#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    Line(String),
    NotUtf8,
    TooLarge,
}

/// Splits a byte stream into UTF-8 frames, refusing any line longer than `max_bytes`.
///
/// Empty lines are skipped. An oversized line yields one [`Frame::TooLarge`] and the rest of that
/// line is dropped.
pub struct LineSplitter {
    max_bytes: usize,
    buffer: Vec<u8>,
    discarding: bool,
}

impl LineSplitter {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            buffer: Vec::new(),
            discarding: false,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<Frame> {
        let mut frames = Vec::new();
        for &byte in chunk {
            if byte == b'\n' {
                if self.discarding {
                    self.discarding = false;
                } else {
                    let mut line = std::mem::take(&mut self.buffer);
                    if line.last() == Some(&b'\r') {
                        line.pop();
                    }
                    if !line.is_empty() {
                        frames.push(match String::from_utf8(line) {
                            Ok(text) => Frame::Line(text),
                            Err(_) => Frame::NotUtf8,
                        });
                    }
                }
                continue;
            }
            if self.discarding {
                continue;
            }
            if self.buffer.len() >= self.max_bytes {
                self.buffer.clear();
                self.discarding = true;
                frames.push(Frame::TooLarge);
                continue;
            }
            self.buffer.push(byte);
        }
        frames
    }
}

#[cfg(all(feature = "async", feature = "zeroize"))]
pub mod async_zeroize {
    //! Async bounded line reader that pre-allocates a [`zeroize::Zeroizing`] buffer so secret
    //! lines never reallocate and leave copies behind in freed heap memory.

    use tokio::io::{AsyncBufRead, AsyncBufReadExt};
    use zeroize::Zeroizing;

    /// One step of reading a secret-bearing control input.
    pub enum ZeroizingLineRead {
        Line(Zeroizing<Vec<u8>>),
        Eof,
        TooLong,
    }

    /// Reads `\n`-terminated lines of at most `max_bytes` bytes. A trailing `\r` is dropped.
    /// End of input in the middle of a line counts as end of input.
    pub struct ZeroizingLineReader<R> {
        input: R,
        max_bytes: usize,
    }

    impl<R: AsyncBufRead + Unpin> ZeroizingLineReader<R> {
        pub fn new(input: R, max_bytes: usize) -> Self {
            Self { input, max_bytes }
        }

        pub async fn next_line(&mut self) -> ZeroizingLineRead {
            // Reserved up front so the buffer never reallocates and leaves secret copies behind.
            let mut line = Zeroizing::new(Vec::with_capacity(self.max_bytes + 1));
            loop {
                let chunk = match self.input.fill_buf().await {
                    Ok(chunk) => chunk,
                    Err(_) => return ZeroizingLineRead::Eof,
                };
                if chunk.is_empty() {
                    return ZeroizingLineRead::Eof;
                }
                let (take, complete) = match chunk.iter().position(|byte| *byte == b'\n') {
                    Some(index) => (index, true),
                    None => (chunk.len(), false),
                };
                if line.len() + take > self.max_bytes {
                    return ZeroizingLineRead::TooLong;
                }
                line.extend_from_slice(chunk.get(..take).unwrap_or_default());
                let consumed = if complete { take + 1 } else { take };
                self.input.consume(consumed);
                if complete {
                    if line.last() == Some(&b'\r') {
                        line.pop();
                    }
                    return ZeroizingLineRead::Line(line);
                }
            }
        }
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn bounded_reader_splits_lines_and_drops_overlong_ones() {
        let mut input = Cursor::new(b"ab\r\n\nxxxxxxxxxx\ncd".to_vec());
        assert_eq!(
            read_line_bounded(&mut input, 4).unwrap(),
            LineRead::Line(b"ab".to_vec())
        );
        assert_eq!(
            read_line_bounded(&mut input, 4).unwrap(),
            LineRead::Line(Vec::new())
        );
        assert_eq!(read_line_bounded(&mut input, 4).unwrap(), LineRead::TooLong);
        assert_eq!(
            read_line_bounded(&mut input, 4).unwrap(),
            LineRead::Line(b"cd".to_vec())
        );
        assert_eq!(read_line_bounded(&mut input, 4).unwrap(), LineRead::Eof);
    }

    #[test]
    fn splitter_handles_chunks_oversized_and_invalid_utf8() {
        let mut splitter = LineSplitter::new(8);
        assert!(splitter.push(b"{\"a\":").is_empty());
        assert_eq!(
            splitter.push(b"1}\r\n\n"),
            vec![Frame::Line("{\"a\":1}".into())]
        );
        assert_eq!(splitter.push(b"0123456789"), vec![Frame::TooLarge]);
        assert_eq!(
            splitter.push(b"tail\nnext\n"),
            vec![Frame::Line("next".into())]
        );
        assert_eq!(splitter.push(&[0xff, b'\n']), vec![Frame::NotUtf8]);
    }
}

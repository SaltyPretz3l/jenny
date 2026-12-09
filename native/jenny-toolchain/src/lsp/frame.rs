//! Content-Length framing, the base protocol language servers speak on their standard
//! streams: `Content-Length: <n>\r\n\r\n` and then `n` bytes of JSON.
//!
//! The server is untrusted here: a header block longer than [`MAX_HEADER_BYTES`], a
//! missing or unreadable length, or a body longer than [`MAX_BODY_BYTES`] ends the read
//! with [`Incoming::Violation`], and the session is stopped by its supervisor.

use std::io::{self, BufRead, Write};

/// The longest header block read before the blank line.
pub const MAX_HEADER_BYTES: usize = 8 * 1024;
/// The largest body read into memory. A body the line channel cannot carry (1 MiB) is
/// still read whole so the stream stays in step; the caller then drops or answers it.
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum Incoming {
    Body(Vec<u8>),
    /// The stream ended between frames.
    End,
    /// The stream ended inside a frame, or the frame broke a bound above.
    Violation,
}

/// Reads one frame. Blocks until a whole frame, the end of the stream or a violation.
pub fn read_frame(reader: &mut impl BufRead) -> Incoming {
    let mut length: Option<usize> = None;
    let mut header_bytes = 0usize;
    let mut seen_any = false;
    loop {
        let mut line = Vec::new();
        let read = match read_header_line(reader, &mut line, MAX_HEADER_BYTES - header_bytes) {
            Ok(read) => read,
            Err(_) => return Incoming::Violation,
        };
        if read == 0 {
            return if seen_any {
                Incoming::Violation
            } else {
                Incoming::End
            };
        }
        seen_any = true;
        header_bytes += read;
        if !line.ends_with(b"\n") {
            // The cap was reached, or the stream ended inside the header.
            return Incoming::Violation;
        }
        let text = trim_line(&line);
        if text.is_empty() {
            break;
        }
        if let Some(value) = header_value(text, b"content-length") {
            match std::str::from_utf8(value)
                .ok()
                .and_then(|digits| digits.parse::<usize>().ok())
            {
                Some(parsed) if parsed <= MAX_BODY_BYTES => length = Some(parsed),
                _ => return Incoming::Violation,
            }
        }
        if header_bytes >= MAX_HEADER_BYTES {
            return Incoming::Violation;
        }
    }
    let Some(length) = length else {
        return Incoming::Violation;
    };
    let mut body = vec![0u8; length];
    match reader.read_exact(&mut body) {
        Ok(()) => Incoming::Body(body),
        Err(_) => Incoming::Violation,
    }
}

/// Reads up to and including the next `\n`, at most `limit` bytes.
fn read_header_line(
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
    limit: usize,
) -> io::Result<usize> {
    let mut total = 0usize;
    while total < limit {
        let available = match reader.fill_buf() {
            Ok(available) => available,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if available.is_empty() {
            break;
        }
        let room = limit - total;
        let window = &available[..available.len().min(room)];
        let (take, done) = match window.iter().position(|byte| *byte == b'\n') {
            Some(index) => (index + 1, true),
            None => (window.len(), false),
        };
        line.extend_from_slice(&window[..take]);
        reader.consume(take);
        total += take;
        if done {
            break;
        }
    }
    Ok(total)
}

fn trim_line(line: &[u8]) -> &[u8] {
    let mut end = line.len();
    while end > 0 && (line[end - 1] == b'\n' || line[end - 1] == b'\r') {
        end -= 1;
    }
    &line[..end]
}

/// The value of `name: value` when the line is that header (name matched without case).
fn header_value<'a>(line: &'a [u8], name: &[u8]) -> Option<&'a [u8]> {
    let colon = line.iter().position(|byte| *byte == b':')?;
    if !line[..colon].eq_ignore_ascii_case(name) {
        return None;
    }
    let value = &line[colon + 1..];
    let start = value
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(value.len());
    let end = value
        .iter()
        .rposition(|byte| !byte.is_ascii_whitespace())
        .map_or(start, |index| index + 1);
    Some(&value[start..end])
}

/// One frame around `body`, header first.
pub fn encode(body: &[u8]) -> Vec<u8> {
    let mut frame = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
    frame.extend_from_slice(body);
    frame
}

/// Writes one frame and flushes it.
pub fn write_frame(writer: &mut impl Write, frame: &[u8]) -> io::Result<()> {
    writer.write_all(frame)?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufReader, Cursor, Read};

    /// Hands out one byte per read, as a slow pipe would.
    struct Trickle(Cursor<Vec<u8>>);

    impl Read for Trickle {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let one = buffer.len().min(1);
            self.0.read(&mut buffer[..one])
        }
    }

    fn frames(bytes: &[u8]) -> Vec<Incoming> {
        let mut reader = BufReader::new(Cursor::new(bytes.to_vec()));
        let mut out = Vec::new();
        loop {
            let next = read_frame(&mut reader);
            let stop = !matches!(next, Incoming::Body(_));
            out.push(next);
            if stop {
                return out;
            }
        }
    }

    #[test]
    fn reads_frames_back_to_back_and_ends_between_them() {
        let mut bytes = encode(b"{\"a\":1}");
        bytes.extend_from_slice(&encode(b"{}"));
        assert_eq!(
            frames(&bytes),
            vec![
                Incoming::Body(b"{\"a\":1}".to_vec()),
                Incoming::Body(b"{}".to_vec()),
                Incoming::End
            ]
        );
    }

    #[test]
    fn reads_a_frame_that_arrives_one_byte_at_a_time() {
        let bytes = encode(b"{\"slow\":true}");
        let mut reader = BufReader::with_capacity(1, Trickle(Cursor::new(bytes)));
        assert_eq!(
            read_frame(&mut reader),
            Incoming::Body(b"{\"slow\":true}".to_vec())
        );
        assert_eq!(read_frame(&mut reader), Incoming::End);
    }

    #[test]
    fn takes_other_headers_any_case_and_bare_newlines() {
        let bytes = b"content-type: application/vscode-jsonrpc; charset=utf-8\r\nCONTENT-LENGTH:  2 \r\n\r\n{}";
        assert_eq!(frames(bytes)[0], Incoming::Body(b"{}".to_vec()));
        assert_eq!(
            frames(b"Content-Length: 2\n\n{}")[0],
            Incoming::Body(b"{}".to_vec())
        );
    }

    #[test]
    fn a_cut_or_malformed_frame_is_a_violation() {
        assert_eq!(
            frames(b"Content-Length: 10\r\n\r\n{}"),
            vec![Incoming::Violation]
        );
        assert_eq!(frames(b"Content-Length: 2\r\n"), vec![Incoming::Violation]);
        assert_eq!(frames(b"Content-Len"), vec![Incoming::Violation]);
        assert_eq!(frames(b"\r\n{}"), vec![Incoming::Violation]);
        assert_eq!(
            frames(b"Content-Length: two\r\n\r\n{}"),
            vec![Incoming::Violation]
        );
        assert_eq!(
            frames(b"Content-Length: -1\r\n\r\n{}"),
            vec![Incoming::Violation]
        );
    }

    #[test]
    fn bounds_the_header_and_the_body() {
        let long = format!(
            "X-Pad: {}\r\nContent-Length: 2\r\n\r\n{{}}",
            "p".repeat(MAX_HEADER_BYTES)
        );
        assert_eq!(frames(long.as_bytes()), vec![Incoming::Violation]);
        let endless = vec![b'h'; MAX_HEADER_BYTES * 2];
        assert_eq!(frames(&endless), vec![Incoming::Violation]);
        let huge = format!("Content-Length: {}\r\n\r\n", MAX_BODY_BYTES + 1);
        assert_eq!(frames(huge.as_bytes()), vec![Incoming::Violation]);
    }

    #[test]
    fn encodes_the_byte_length() {
        assert_eq!(
            encode("é".as_bytes()),
            b"Content-Length: 2\r\n\r\n\xc3\xa9".to_vec()
        );
    }
}

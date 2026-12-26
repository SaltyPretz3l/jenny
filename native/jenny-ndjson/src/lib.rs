//! Bounded newline-delimited line readers and splitters for Jenny's native helpers.
//!
//! Provides:
//! - [`read_line_bounded`] for synchronous [`std::io::BufRead`] streams (`jenny-computer`),
//! - [`LineSplitter`] for push-based chunk streams (`jenny-toolchain`),
//! - [`async_zeroize::ZeroizingLineReader`] and [`async_zeroize::ZeroizingStdin`] (behind
//!   features `async` + `zeroize`) for secret-bearing async control streams
//!   (`jenny-team-bridge`).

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

    use std::io::{self, Read};
    use std::pin::Pin;
    use std::task::{Context, Poll};

    use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, ReadBuf};
    use tokio::sync::mpsc;
    use zeroize::{Zeroize, Zeroizing};

    /// One step of reading a secret-bearing control input.
    pub enum ZeroizingLineRead {
        Line(Zeroizing<Vec<u8>>),
        Eof,
        /// A line over the cap; it was read to its end and thrown away.
        TooLong,
        /// The input failed; this is not end of input.
        Error,
    }

    /// Reads `\n`-terminated lines of at most `max_bytes` bytes. A trailing `\r` is dropped.
    /// End of input in the middle of a line counts as end of input. A line that is too long is
    /// dropped to its end, so the next call starts on a fresh line.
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
                    Err(_) => return ZeroizingLineRead::Error,
                };
                if chunk.is_empty() {
                    return ZeroizingLineRead::Eof;
                }
                let (take, complete) = match chunk.iter().position(|byte| *byte == b'\n') {
                    Some(index) => (index, true),
                    None => (chunk.len(), false),
                };
                if line.len() + take > self.max_bytes {
                    drop(line);
                    return self.discard_line(take, complete).await;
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

        /// Drops the rest of an over-long line, up to and including its newline, so the stream
        /// is not left in the middle of it. `take` bytes of the current chunk belong to it.
        async fn discard_line(&mut self, take: usize, complete: bool) -> ZeroizingLineRead {
            self.input.consume(if complete { take + 1 } else { take });
            let mut ended = complete;
            while !ended {
                let chunk = match self.input.fill_buf().await {
                    Ok(chunk) => chunk,
                    Err(_) => return ZeroizingLineRead::Error,
                };
                if chunk.is_empty() {
                    break;
                }
                let consumed = match chunk.iter().position(|byte| *byte == b'\n') {
                    Some(index) => {
                        ended = true;
                        index + 1
                    }
                    None => chunk.len(),
                };
                self.input.consume(consumed);
            }
            ZeroizingLineRead::TooLong
        }
    }

    /// Bytes read per chunk from the source.
    const CHUNK_BYTES: usize = 4096;
    /// Chunks that may wait for the async side; the reader thread blocks beyond this.
    const CHUNKS_IN_FLIGHT: usize = 4;

    /// One chunk from the source; an empty one is end of input.
    type Chunk = io::Result<Zeroizing<Vec<u8>>>;

    /// An [`AsyncBufRead`] over chunks handed over by a reader thread. Each chunk is a
    /// [`Zeroizing`] buffer, wiped as soon as it is consumed, so no intermediate buffer is
    /// freed with the secrets still in it.
    pub struct ChunkedInput {
        chunks: mpsc::Receiver<Chunk>,
        current: Zeroizing<Vec<u8>>,
        position: usize,
        ended: bool,
    }

    impl ChunkedInput {
        /// Reads from `chunks` until a sender delivers an empty chunk or an error, or goes away.
        pub fn new(chunks: mpsc::Receiver<Chunk>) -> Self {
            Self {
                chunks,
                current: Zeroizing::new(Vec::new()),
                position: 0,
                ended: false,
            }
        }

        /// Starts a thread that reads `source` unbuffered into a fixed buffer and sends each
        /// piece on. The thread ends with the input, an error, or when this value is dropped.
        pub fn from_reader<R: Read + Send + 'static>(source: R) -> Self {
            let (tx, rx) = mpsc::channel(CHUNKS_IN_FLIGHT);
            let failed = tx.clone();
            let spawned = std::thread::Builder::new()
                .name("jenny-stdin".into())
                .spawn(move || pump(source, tx));
            if let Err(error) = spawned {
                let _ = failed.try_send(Err(error));
            }
            Self::new(rx)
        }
    }

    fn pump<R: Read>(mut source: R, chunks: mpsc::Sender<Chunk>) {
        let mut buffer = Zeroizing::new(vec![0u8; CHUNK_BYTES]);
        loop {
            let sent = match source.read(buffer.as_mut_slice()) {
                Ok(0) => {
                    let _ = chunks.blocking_send(Ok(Zeroizing::new(Vec::new())));
                    return;
                }
                Ok(read) => {
                    let mut chunk = Zeroizing::new(Vec::with_capacity(read));
                    let used = buffer.get_mut(..read).unwrap_or_default();
                    chunk.extend_from_slice(used);
                    used.zeroize();
                    chunks.blocking_send(Ok(chunk))
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    let _ = chunks.blocking_send(Err(error));
                    return;
                }
            };
            if sent.is_err() {
                return;
            }
        }
    }

    impl AsyncBufRead for ChunkedInput {
        fn poll_fill_buf(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<&[u8]>> {
            let this = self.get_mut();
            if this.position >= this.current.len() && !this.ended {
                match this.chunks.poll_recv(cx) {
                    Poll::Pending => return Poll::Pending,
                    // The consumed chunk is replaced here, which wipes it.
                    Poll::Ready(Some(Ok(chunk))) => {
                        this.ended = chunk.is_empty();
                        this.current = chunk;
                        this.position = 0;
                    }
                    Poll::Ready(Some(Err(error))) => {
                        this.ended = true;
                        this.current = Zeroizing::new(Vec::new());
                        this.position = 0;
                        return Poll::Ready(Err(error));
                    }
                    Poll::Ready(None) => this.ended = true,
                }
            }
            Poll::Ready(Ok(this.current.get(this.position..).unwrap_or_default()))
        }

        fn consume(self: Pin<&mut Self>, amount: usize) {
            let this = self.get_mut();
            this.position = this.position.saturating_add(amount).min(this.current.len());
        }
    }

    impl AsyncRead for ChunkedInput {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            let available = match self.as_mut().poll_fill_buf(cx) {
                Poll::Ready(Ok(available)) => available,
                Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                Poll::Pending => return Poll::Pending,
            };
            let count = available.len().min(buf.remaining());
            buf.put_slice(available.get(..count).unwrap_or_default());
            self.consume(count);
            Poll::Ready(Ok(()))
        }
    }

    /// The process's standard input without tokio's or std's staging buffers, which are freed
    /// unzeroed. Reading blocks a dedicated thread, so a process using this exits without
    /// dropping its runtime. What the operating system's pipe holds is outside its reach.
    pub struct ZeroizingStdin(ChunkedInput);

    /// Standard input as a file that is never closed; `None` when the process has none.
    #[cfg(any(unix, windows))]
    struct StdinFile(Option<std::mem::ManuallyDrop<std::fs::File>>);

    #[cfg(any(unix, windows))]
    impl Read for StdinFile {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            match &mut self.0 {
                Some(file) => file.read(buf),
                None => Ok(0),
            }
        }
    }

    #[cfg(any(unix, windows))]
    impl ZeroizingStdin {
        #[allow(clippy::new_without_default)]
        pub fn new() -> Self {
            #[cfg(unix)]
            {
                // SAFETY: descriptor 0 is the process's standard input; `ManuallyDrop` keeps this
                // `File` from ever closing it.
                let file: std::fs::File = unsafe { std::os::unix::io::FromRawFd::from_raw_fd(0) };
                Self(ChunkedInput::from_reader(StdinFile(Some(
                    std::mem::ManuallyDrop::new(file),
                ))))
            }
            #[cfg(windows)]
            {
                Self::from_handle(std::os::windows::io::AsRawHandle::as_raw_handle(
                    &io::stdin(),
                ))
            }
        }

        #[cfg(windows)]
        pub(super) fn from_handle(handle: std::os::windows::io::RawHandle) -> Self {
            // A detached process has no standard input: NULL, or INVALID_HANDLE_VALUE (-1). Neither
            // is an open file, so none is made from it (JB-533).
            let present = !handle.is_null() && handle as isize != -1;
            let file = present.then(|| {
                // SAFETY: the handle is the process's own standard input handle, valid for the
                // life of the process; `ManuallyDrop` keeps this `File` from ever closing it.
                let file: std::fs::File =
                    unsafe { std::os::windows::io::FromRawHandle::from_raw_handle(handle) };
                std::mem::ManuallyDrop::new(file)
            });
            Self(ChunkedInput::from_reader(StdinFile(file)))
        }
    }

    #[cfg(any(unix, windows))]
    impl AsyncBufRead for ZeroizingStdin {
        fn poll_fill_buf(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<&[u8]>> {
            Pin::new(&mut self.get_mut().0).poll_fill_buf(cx)
        }

        fn consume(self: Pin<&mut Self>, amount: usize) {
            Pin::new(&mut self.get_mut().0).consume(amount);
        }
    }

    #[cfg(any(unix, windows))]
    impl AsyncRead for ZeroizingStdin {
        fn poll_read(
            self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            Pin::new(&mut self.get_mut().0).poll_read(cx, buf)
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

#[cfg(all(test, feature = "async", feature = "zeroize"))]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
mod async_zeroize_tests {
    use super::async_zeroize::*;
    use std::io;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::{AsyncBufRead, AsyncRead, AsyncReadExt, BufReader, ReadBuf};
    use tokio::sync::mpsc;
    use zeroize::Zeroizing;

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn line(read: ZeroizingLineRead) -> Vec<u8> {
        match read {
            ZeroizingLineRead::Line(line) => line.to_vec(),
            ZeroizingLineRead::Eof => panic!("expected a line, got end of input"),
            ZeroizingLineRead::TooLong => panic!("expected a line, got too long"),
            ZeroizingLineRead::Error => panic!("expected a line, got an error"),
        }
    }

    /// A too-long line spans several tiny reads; the next call must start on the next line.
    #[test]
    fn a_too_long_line_is_discarded_to_its_newline() {
        block_on(async {
            let input = BufReader::with_capacity(4, &b"xxxxxxxxxxxxxxxx\nok\n"[..]);
            let mut reader = ZeroizingLineReader::new(input, 8);
            assert!(matches!(
                reader.next_line().await,
                ZeroizingLineRead::TooLong
            ));
            assert_eq!(line(reader.next_line().await), b"ok");
            assert!(matches!(reader.next_line().await, ZeroizingLineRead::Eof));
        });
    }

    /// A too-long line that ends the input leaves nothing to read.
    #[test]
    fn a_too_long_last_line_then_end_of_input() {
        block_on(async {
            let input = BufReader::with_capacity(4, &b"xxxxxxxxxxxxxxxx"[..]);
            let mut reader = ZeroizingLineReader::new(input, 8);
            assert!(matches!(
                reader.next_line().await,
                ZeroizingLineRead::TooLong
            ));
            assert!(matches!(reader.next_line().await, ZeroizingLineRead::Eof));
        });
    }

    /// An input whose reads fail.
    struct Failing;

    impl AsyncRead for Failing {
        fn poll_read(
            self: Pin<&mut Self>,
            _: &mut Context<'_>,
            _: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            Poll::Ready(Err(io::Error::other("broken pipe")))
        }
    }

    impl AsyncBufRead for Failing {
        fn poll_fill_buf(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<&[u8]>> {
            Poll::Ready(Err(io::Error::other("broken pipe")))
        }

        fn consume(self: Pin<&mut Self>, _: usize) {}
    }

    #[test]
    fn a_failing_input_is_an_error_and_not_end_of_input() {
        block_on(async {
            let mut reader = ZeroizingLineReader::new(Failing, 8);
            assert!(matches!(reader.next_line().await, ZeroizingLineRead::Error));
        });
    }

    /// A failure while dropping the rest of a too-long line is still a failure.
    #[test]
    fn a_failure_after_a_too_long_start_is_an_error() {
        block_on(async {
            let (tx, rx) = mpsc::channel(4);
            tx.send(Ok(Zeroizing::new(b"xxxxxxxxxxxx".to_vec())))
                .await
                .unwrap();
            tx.send(Err(io::Error::other("gone"))).await.unwrap();
            let mut reader = ZeroizingLineReader::new(ChunkedInput::new(rx), 8);
            assert!(matches!(reader.next_line().await, ZeroizingLineRead::Error));
        });
    }

    /// JB-533: a detached process has no standard input; that reads as end of input, as std's does.
    #[cfg(windows)]
    #[test]
    fn a_missing_standard_input_is_end_of_input() {
        // NULL and INVALID_HANDLE_VALUE.
        for handle in [std::ptr::null_mut(), -1_isize as *mut std::ffi::c_void] {
            block_on(async {
                let mut reader = ZeroizingLineReader::new(ZeroizingStdin::from_handle(handle), 8);
                assert!(matches!(reader.next_line().await, ZeroizingLineRead::Eof));
            });
        }
    }

    fn chunk(bytes: &[u8]) -> io::Result<Zeroizing<Vec<u8>>> {
        Ok(Zeroizing::new(bytes.to_vec()))
    }

    /// Lines come out whole across chunk boundaries, and a closed channel is end of input.
    #[test]
    fn chunked_input_yields_lines_across_chunks_then_eof() {
        block_on(async {
            let (tx, rx) = mpsc::channel(8);
            for part in [&b"al"[..], b"pha\nbe", b"ta\r\n", b"gam"] {
                tx.send(chunk(part)).await.unwrap();
            }
            drop(tx);
            let mut reader = ZeroizingLineReader::new(ChunkedInput::new(rx), 16);
            assert_eq!(line(reader.next_line().await), b"alpha");
            assert_eq!(line(reader.next_line().await), b"beta");
            assert!(matches!(reader.next_line().await, ZeroizingLineRead::Eof));
            assert!(matches!(reader.next_line().await, ZeroizingLineRead::Eof));
        });
    }

    /// An empty chunk is end of input even while the sender is alive; an error is delivered
    /// once, then the input reads as ended.
    #[test]
    fn chunked_input_ends_on_an_empty_chunk_and_reports_an_error_once() {
        block_on(async {
            let (tx, rx) = mpsc::channel(8);
            tx.send(chunk(b"")).await.unwrap();
            let mut input = ChunkedInput::new(rx);
            let mut rest = Vec::new();
            input.read_to_end(&mut rest).await.unwrap();
            assert!(rest.is_empty());

            let (tx, rx) = mpsc::channel(8);
            tx.send(chunk(b"ab")).await.unwrap();
            tx.send(Err(io::Error::other("boom"))).await.unwrap();
            let mut input = ChunkedInput::new(rx);
            let mut two = [0u8; 2];
            input.read_exact(&mut two).await.unwrap();
            assert_eq!(&two, b"ab");
            assert!(input.read_exact(&mut two).await.is_err());
            assert_eq!(input.read(&mut two).await.unwrap(), 0);
        });
    }

    /// Partial reads through `AsyncRead` hand out a chunk in pieces without losing bytes.
    #[test]
    fn chunked_input_reads_a_chunk_in_pieces() {
        block_on(async {
            let (tx, rx) = mpsc::channel(8);
            tx.send(chunk(b"abcdef")).await.unwrap();
            tx.send(chunk(b"gh")).await.unwrap();
            drop(tx);
            let mut input = ChunkedInput::new(rx);
            let mut out = Vec::new();
            let mut piece = [0u8; 4];
            loop {
                let count = input.read(&mut piece).await.unwrap();
                if count == 0 {
                    break;
                }
                out.extend_from_slice(&piece[..count]);
            }
            assert_eq!(out, b"abcdefgh");
        });
    }

    /// The reader thread splits a source into bounded chunks and ends with it.
    #[test]
    fn from_reader_pumps_a_source_through_a_thread() {
        block_on(async {
            let mut text = Vec::new();
            for index in 0..2000 {
                text.extend_from_slice(format!("line-{index}\n").as_bytes());
            }
            let mut reader =
                ZeroizingLineReader::new(ChunkedInput::from_reader(io::Cursor::new(text)), 32);
            for index in 0..2000 {
                assert_eq!(
                    line(reader.next_line().await),
                    format!("line-{index}").as_bytes()
                );
            }
            assert!(matches!(reader.next_line().await, ZeroizingLineRead::Eof));
        });
    }

    struct FailsAfter(Vec<u8>);

    impl io::Read for FailsAfter {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.0.is_empty() {
                return Err(io::Error::other("read failed"));
            }
            let count = self.0.len().min(buf.len());
            buf[..count].copy_from_slice(&self.0[..count]);
            self.0.drain(..count);
            Ok(count)
        }
    }

    /// A failing source gives its bytes, then an error, not a quiet end of input.
    #[test]
    fn from_reader_delivers_a_read_error() {
        block_on(async {
            let mut reader = ZeroizingLineReader::new(
                ChunkedInput::from_reader(FailsAfter(b"one\ntwo".to_vec())),
                16,
            );
            assert_eq!(line(reader.next_line().await), b"one");
            assert!(matches!(reader.next_line().await, ZeroizingLineRead::Error));
        });
    }
}

//! Bulk streams yield to ordinary streams: a model part on its way does not slow chat.
//!
//! Two things are measured on this crate's loopback harness. Priority: what flat-out
//! streams carry while a large ordinary payload is on its way, with those streams ordinary
//! and then bulk, on the same connection. Bytes, not time: on a busy machine the CPU sets
//! the time, whichever stream goes first. Flow-control credit: priority
//! frees none, so the member's cap on open bulk streams is what lets a small request
//! through beside bulk streams whose reader has stopped.
//!
//! The tests take turns ([`SERIAL`]): each floods the CPU and the bounds are about time.

mod common;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::task::JoinHandle;

const CHUNK: usize = 64 * 1024;
const PAYLOAD: usize = 8 * 1024 * 1024;
const HOST_PREAMBLE: usize = 72;
/// Well past a busy machine: the test is about bytes, not time.
const PAYLOAD_WAIT: Duration = Duration::from_secs(60);

/// One test at a time in this binary.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Copy, PartialEq)]
enum Way {
    /// Member to host: the member bridge's send half decides.
    Up,
    /// Host to member: the host bridge's send half decides.
    Down,
}

/// Writes without end until the far side goes away.
fn flood(mut socket: TcpStream) -> JoinHandle<()> {
    tokio::spawn(async move {
        let chunk = vec![7u8; CHUNK];
        while socket.write_all(&chunk).await.is_ok() {}
    })
}

/// Reads as fast as it can and adds what arrives to `moved`.
fn drain(mut socket: TcpStream, moved: Arc<AtomicU64>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut buf = vec![0u8; CHUNK];
        while let Ok(read @ 1..) = socket.read(&mut buf).await {
            moved.fetch_add(read as u64, Ordering::Relaxed);
        }
    })
}

/// Streams that carry bytes one way without end. Dropping it ends them.
struct Load {
    tasks: Vec<JoinHandle<()>>,
    /// The bytes the readers have got so far.
    moved: Arc<AtomicU64>,
}

impl Drop for Load {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

async fn load(pair: &mut Pair, port: u16, streams: usize, way: Way) -> Load {
    let mut tasks = Vec::new();
    let moved = Arc::new(AtomicU64::new(0));
    for _ in 0..streams {
        let mut near = client(port, &pair.launch).await;
        near.write_all(b"P").await.expect("first request byte");
        let far = pair.http.next_socket().await;
        let (writer, reader) = match way {
            Way::Up => (near, far),
            Way::Down => (far, near),
        };
        tasks.push(flood(writer));
        tasks.push(drain(reader, moved.clone()));
    }
    // Let the streams fill their windows before anything is measured.
    tokio::time::sleep(Duration::from_millis(300)).await;
    Load { tasks, moved }
}

/// One exchange on the ordinary port: `up` bytes to the host, `down` bytes back.
async fn exchange(pair: &mut Pair, up: usize, down: usize) -> Duration {
    let started = Instant::now();
    let mut near = client(pair.port, &pair.launch).await;
    let request = tokio::spawn(async move {
        near.write_all(&vec![b'G'; up]).await.expect("request");
        let mut answer = vec![0u8; down];
        near.read_exact(&mut answer).await.expect("answer");
    });
    let mut far = pair.http.next_socket().await;
    let mut seen = vec![0u8; HOST_PREAMBLE + up];
    far.read_exact(&mut seen)
        .await
        .expect("request at the host");
    far.write_all(&vec![b'A'; down]).await.expect("answer");
    within("the exchange", request).await.expect("request task");
    started.elapsed()
}

async fn median(pair: &mut Pair, tries: usize, up: usize, down: usize) -> Duration {
    let mut times = Vec::new();
    for _ in 0..tries {
        times.push(exchange(pair, up, down).await);
    }
    times.sort();
    times[tries / 2]
}

/// Eight bulk sockets that each carry bytes one way to a reader that never reads. Six
/// become streams (the member's bulk cap) and sit at their flow-control limit; returns
/// what must stay open, and how many reached the host.
async fn stalled_bulk(pair: &mut Pair, way: Way) -> (Load, Vec<TcpStream>, usize) {
    let mut tasks = Vec::new();
    let mut idle = Vec::new();
    let before = pair.http.count();
    let mut near = Vec::new();
    for _ in 0..8 {
        let mut socket = client(pair.bulk_port, &pair.launch).await;
        socket.write_all(b"P").await.expect("first request byte");
        near.push(socket);
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let reached = pair.http.count() - before;
    let mut far = Vec::new();
    for _ in 0..reached {
        far.push(pair.http.next_socket().await);
    }
    let (writers, readers) = match way {
        Way::Up => (near, far),
        Way::Down => (far, near),
    };
    tasks.extend(writers.into_iter().map(flood));
    idle.extend(readers);
    // Let every stream fill its window and the sockets' buffers.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let moved = Arc::new(AtomicU64::new(0));
    (Load { tasks, moved }, idle, reached)
}

/// The slice's purpose. With the bulk cap removed all eight sockets become streams, their
/// windows hold the whole connection window, and the small request never completes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn small_request_completes_beside_stalled_bulk_streams() {
    let _turn = SERIAL.lock().await;
    for way in [Way::Up, Way::Down] {
        let mut pair = pair().await;
        let (_load, _idle, reached) = stalled_bulk(&mut pair, way).await;
        let took = median(&mut pair, 5, 64, 64).await;
        println!("small request beside {reached} stalled bulk streams: median {took:?}");
        assert_eq!(reached, 6, "the bulk cap");
        assert!(took < Duration::from_millis(500), "median {took:?}");
    }
}

/// Sends [`PAYLOAD`] one way on the ordinary port beside `running`; returns how many bytes the
/// load's readers got for each payload byte, from the payload's first byte to its last.
async fn load_share(pair: &mut Pair, way: Way, running: &Load) -> f64 {
    let mut near = client(pair.port, &pair.launch).await;
    near.write_all(b"G").await.expect("first request byte");
    let mut far = pair.http.next_socket().await;
    let mut head = [0u8; HOST_PREAMBLE + 1];
    far.read_exact(&mut head)
        .await
        .expect("request at the host");
    let (mut writer, mut reader) = match way {
        Way::Up => (near, far),
        Way::Down => (far, near),
    };
    let sending = tokio::spawn(async move {
        writer
            .write_all(&vec![b'A'; PAYLOAD])
            .await
            .expect("payload");
        writer
    });
    let mut payload = vec![0u8; PAYLOAD];
    let measured = tokio::time::timeout(PAYLOAD_WAIT, async {
        reader
            .read_exact(&mut payload[..1])
            .await
            .expect("first byte");
        let before = running.moved.load(Ordering::Relaxed);
        reader
            .read_exact(&mut payload[1..])
            .await
            .expect("the rest");
        let moved = running.moved.load(Ordering::Relaxed) - before;
        drop(sending.await.expect("payload task"));
        moved as f64 / PAYLOAD as f64
    });
    measured.await.expect("the payload arrives")
}

/// The same load on the ordinary port and on the bulk port, turn about, until bulk-class load
/// has carried at most 60% of what ordinary-class load carries beside the same payload.
/// Streams of one class take turns, so three carry three bytes for each payload byte. A busy
/// machine feeds the payload too slowly and bulk streams fill the gaps: that hides the
/// priority but cannot fake it, so one clear round is enough.
async fn bulk_yields(way: Way) {
    let mut pair = pair().await;
    let mut ordinary = Vec::new();
    let mut bulk = Vec::new();
    for round in 1..=12 {
        for (port, shares) in [(pair.port, &mut ordinary), (pair.bulk_port, &mut bulk)] {
            let running = load(&mut pair, port, 3, way).await;
            shares.push(load_share(&mut pair, way, &running).await);
            drop(running);
            pair.host
                .wait_for("the load's streams to end", |line| {
                    line["t"] == "stats" && line["streams"] == 0
                })
                .await;
        }
        ordinary.sort_by(f64::total_cmp);
        bulk.sort_by(f64::total_cmp);
        if round >= 3 && bulk[0] <= ordinary[ordinary.len() / 2] * 0.6 {
            println!(
                "load bytes per payload byte: ordinary-class {ordinary:.2?}, bulk-class {bulk:.2?}"
            );
            return;
        }
    }
    panic!("bulk streams did not yield: ordinary-class {ordinary:.2?}, bulk-class {bulk:.2?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ordinary_upload_overtakes_bulk_uploads() {
    let _turn = SERIAL.lock().await;
    bulk_yields(Way::Up).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ordinary_download_overtakes_bulk_downloads() {
    let _turn = SERIAL.lock().await;
    bulk_yields(Way::Down).await;
}

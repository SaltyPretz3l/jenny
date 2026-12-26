//! The host's accept loop: the retry for an unproven source, then the handshake slots and the
//! admission tables before any handshake is spent (`docs/plans/TEAM_INTERNET_SPEC.md`, I7).

use std::sync::Arc;
use std::time::Duration;

use iroh::endpoint::{Incoming, IncomingAddr};
use iroh::Endpoint;
use tokio::sync::watch;
use tokio::task::JoinSet;

use crate::admission::{slots_full, Flight, SlotClass};
use crate::host::{stopping, Shared, SHUTDOWN_GRACE};
use crate::host_conn;

/// How long a handshake may hold one of the handshake slots.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) async fn accept_loop(
    shared: Arc<Shared>,
    endpoint: Endpoint,
    mut stop: watch::Receiver<bool>,
) {
    let mut connections = JoinSet::new();
    loop {
        let stop_for_task = stop.clone();
        tokio::select! {
            biased;
            _ = stopping(&mut stop) => break,
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { break };
                // A source that has not proved its address costs one round trip and no slot,
                // so spoofed Initials cannot hold the handshake slots.
                let incoming = if incoming.remote_addr_validated() {
                    incoming
                } else {
                    // noq refuses a retry only for a source already validated by a retry token
                    // (`noq-proto-1.4.0/src/endpoint.rs:751-758`, `:1290-1294`): unreachable here.
                    if let Err(error) = incoming.retry() {
                        error.into_incoming().ignore();
                    }
                    continue;
                };
                // Counted only once the source is validated, so a spoofed address cannot
                // spend a real member's rate.
                let remote = incoming.remote_addr();
                let admitted = {
                    let mut state = shared.lock();
                    let now = std::time::Instant::now();
                    let max = shared.limits.max_handshakes;
                    // Relayed dials, known keys or not, draw on the relayed share, each kind in
                    // its own part (review C3, JB-255). A source already holding its share of
                    // handshakes in flight is treated as a full host (JB-237): it spends no
                    // rate, and one stalling host cannot take every slot.
                    let class = state.admission.slot_class(&remote);
                    let slot_full = slots_full(class, state.held, max);
                    let busy = state.admission.source_busy(&remote, max);
                    let go = !state.stopping
                        && state.admission.before_handshake(&remote, slot_full || busy, now);
                    if go {
                        state.held.take(class);
                        Some((class, state.admission.begin_flight(&remote)))
                    } else {
                        // A busy source is counted only in the summary: the stats line moves when
                        // the host itself is full, not on each dial of one flooding source.
                        if slot_full && !state.stopping {
                            state.refused_connections += 1;
                            shared.publish(&state);
                        }
                        None
                    }
                };
                let Some((class, flight)) = admitted else {
                    // Ignored, not refused: a refusal would read as host_refused to a member.
                    // The summary line counts it.
                    incoming.ignore();
                    continue;
                };
                let claimed = match &remote {
                    IncomingAddr::Relay { endpoint_id, .. } => Some(*endpoint_id.as_bytes()),
                    _ => None,
                };
                let slot = HandshakeSlot { shared: shared.clone(), class, flight };
                let task = handshake(shared.clone(), incoming, slot, claimed, stop_for_task);
                connections.spawn(task);
            }
        }
    }
    // Every live connection has its Close signal; give each a bounded time to report.
    let drained = tokio::time::timeout(SHUTDOWN_GRACE, async {
        while connections.join_next().await.is_some() {}
    })
    .await;
    if drained.is_err() {
        connections.shutdown().await;
    }
}

/// Holds one handshake slot of its class, and its source's count in flight, until dropped.
struct HandshakeSlot {
    shared: Arc<Shared>,
    class: SlotClass,
    flight: Flight,
}

impl Drop for HandshakeSlot {
    fn drop(&mut self) {
        let mut state = self.shared.lock();
        state.held.give(self.class);
        state.admission.end_flight(self.flight);
    }
}

/// Finishes the handshake (a failed one is a connection that never existed), then runs
/// the connection. The caller already counted the handshake slot. `claimed` is the key a
/// relay named for a relayed dial.
async fn handshake(
    shared: Arc<Shared>,
    incoming: Incoming,
    slot: HandshakeSlot,
    claimed: Option<[u8; 32]>,
    mut stop: watch::Receiver<bool>,
) {
    let conn = tokio::select! {
        biased;
        _ = stopping(&mut stop) => None,
        conn = tokio::time::timeout(HANDSHAKE_TIMEOUT, incoming) => conn.ok().and_then(Result::ok),
    };
    drop(slot);
    if let Some(conn) = conn {
        host_conn::run_connection(shared, conn, claimed).await;
    }
}

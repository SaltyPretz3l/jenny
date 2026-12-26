//! The optional `bind_ip` of a host `start` (the pairing bridge): one IPv4 address, no IPv6
//! socket. The sockets themselves are read from the endpoint in `src/host.rs`; here the binary's
//! control lines show them.

mod common;

use common::*;
use jenny_team_bridge::RunOptions;
use serde_json::{json, Value};

async fn host_with_bind_ip(options: RunOptions, bind_ip: &str, port: u16) -> (Bridge, Value) {
    let mut host = Bridge::host_with(options);
    let mut start = host_start(&random32(), &random32(), 9, host_limits());
    start["direct_port"] = json!(port);
    start["bind_ip"] = json!(bind_ip);
    host.send(start).await;
    let line = host.next().await;
    (host, line)
}

/// Only a private (RFC 1918) address is a pairing bridge address; the check is the bridge's own.
#[tokio::test]
async fn a_bind_ip_that_is_not_private_is_start_invalid() {
    for bind_ip in ["8.8.8.8", "100.64.0.1", "127.0.0.1", "169.254.1.1"] {
        let (_host, line) = host_with_bind_ip(options(), bind_ip, free_udp_port()).await;
        assert_eq!(
            line,
            json!({ "t": "error", "reason": "start_invalid" }),
            "{bind_ip}"
        );
    }
}

/// `loopback_only` wins over `bind_ip`: an address that is not loopback still binds loopback.
#[tokio::test]
async fn loopback_only_wins_over_bind_ip() {
    let mut start = host_start(&random32(), &random32(), 9, host_limits());
    start["bind_ip"] = json!("192.168.1.20");
    let (mut host, port, ready) = host_on_free_port(options, start).await;
    assert_eq!(ready["addresses"], json!([format!("127.0.0.1:{port}")]));
    assert_eq!(ready["bind_ip"], 1, "the bridge says it reads bind_ip");
    host.stop_until_stopped().await;
}

/// An address this machine does not own cannot be bound: `bind_failed`, as for any bind.
#[tokio::test]
async fn an_address_the_machine_lacks_is_bind_failed() {
    let (_host, line) =
        host_with_bind_ip(RunOptions::default(), "10.254.253.77", free_udp_port()).await;
    assert_eq!(line, json!({ "t": "error", "reason": "bind_failed" }));
}

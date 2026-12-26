//! The typed control messages and their validation.

use std::net::{Ipv4Addr, SocketAddr};

use serde_json::Value;
use zeroize::Zeroizing;

use crate::admission::{
    DROP_GRACE_MS, MAX_HANDSHAKES_PER_SOURCE, MAX_KNOWN_KEYS, MAX_WAITING, REFUSED_COOLDOWN_MS,
};
use crate::control::{field, parse_message, Message, Reason};
pub use crate::relay::RelayStart;

/// The most addresses a member `start` may carry.
pub const MAX_ADDRESSES: usize = 16;

pub struct HostLimits {
    pub max_connections: u32,
    pub max_streams_per_connection: u32,
    pub max_streams_total: u32,
    pub max_handshakes: u32,
    pub admit_timeout_ms: u32,
    /// How long a dropped key's admitted connections drain, at most [`DROP_GRACE_MS`].
    pub drop_grace_ms: u32,
    /// Connections waiting for an admit answer (I7).
    pub max_waiting: u32,
    /// Handshakes per source in each rate window (I7).
    pub max_handshakes_per_source: u32,
    /// How long a refused key is refused without asking the parent (I7).
    pub refused_cooldown_ms: u32,
}

/// `start` in host mode. No `Debug`: it carries secrets.
pub struct HostStart {
    pub secret_key: Zeroizing<[u8; 32]>,
    pub boot_secret: Zeroizing<[u8; 32]>,
    pub alpn: Vec<u8>,
    pub loopback_port: u16,
    pub direct_port: Option<u16>,
    pub limits: HostLimits,
    /// Optional `loopback_only` (default false): bind loopback sockets only. Used by
    /// the real-binary tests so no socket listens on a real interface.
    pub loopback_only: bool,
    /// The required `internet` field: `null` (false) or `{ "map_port": true }` (true), which
    /// asks the router to forward `direct_port` (TEAM_INTERNET_SPEC I5).
    pub map_port: bool,
    /// The optional `relay` field: `None` for absent or `null`.
    pub relay: Option<RelayStart>,
    /// The optional `bind_ip` field (the pairing bridge): bind this IPv4 address only, with no
    /// IPv6 socket. Needs `direct_port`; refused with `internet` or a `relay`. `None` binds as before.
    pub bind_ip: Option<Ipv4Addr>,
}

pub struct MemberLimits {
    pub max_preamble_sockets: u32,
    pub max_streams: u32,
    pub preamble_timeout_ms: u32,
    pub connect_timeout_ms: u32,
}

/// `start` in member mode. No `Debug`: it carries secrets.
pub struct MemberStart {
    pub secret_key: Zeroizing<[u8; 32]>,
    pub host_key: [u8; 32],
    pub addresses: Vec<SocketAddr>,
    pub alpn: Vec<u8>,
    pub launch_secret: Zeroizing<[u8; 32]>,
    pub limits: MemberLimits,
    /// Optional `loopback_only` (default false), as for the host.
    pub loopback_only: bool,
    /// The optional `relay` field, as for the host.
    pub relay: Option<RelayStart>,
}

/// What an `admit_answer` says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdmitKind {
    Device,
    Invite,
}

impl AdmitKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AdmitKind::Device => "device",
            AdmitKind::Invite => "invite",
        }
    }
}

/// Host input after `start`.
#[derive(Debug, PartialEq, Eq)]
pub enum HostCommand {
    /// `kind` is `None` for `null` or any value other than `device` or `invite`.
    AdmitAnswer {
        conn: u64,
        kind: Option<AdmitKind>,
    },
    Drop {
        key: [u8; 32],
    },
    /// `known_keys` (review C3): the parent's admitted device keys and live invite keys, at
    /// most [`MAX_KNOWN_KEYS`], replacing the last set. Public keys, no secret.
    KnownKeys {
        keys: Vec<[u8; 32]>,
    },
    Stop,
}

/// Member input after `start`.
#[derive(Debug, PartialEq, Eq)]
pub enum MemberCommand {
    Stop,
}

/// Reads the first line as a `start` message. A line that is not a message at all, or a
/// message other than `start`, is `protocol_invalid`; a bad `start` is `start_invalid`.
fn start_message(line: &[u8]) -> Result<Message, Reason> {
    let message = parse_message(line)?;
    if message.t != "start" {
        return Err(Reason::ProtocolInvalid);
    }
    Ok(message)
}

/// A positive limit no larger than `ceiling`, its default: a `start` line may lower it only.
fn capped(fields: &serde_json::Map<String, Value>, name: &str, ceiling: u32) -> Result<u32, ()> {
    let value = field::limit(fields, name)?;
    if value <= ceiling {
        Ok(value)
    } else {
        Err(())
    }
}

/// The required `internet` field: `null`, or an object holding exactly `"map_port": true`.
/// Port mapping needs the direct port it forwards. Any other shape is invalid.
fn map_port(fields: &serde_json::Map<String, Value>, direct_port: Option<u16>) -> Result<bool, ()> {
    match fields.get("internet") {
        Some(Value::Null) => Ok(false),
        Some(Value::Object(internet))
            if internet.len() == 1
                && internet.get("map_port") == Some(&Value::Bool(true))
                && direct_port.is_some() =>
        {
            Ok(true)
        }
        _ => Err(()),
    }
}

/// The optional `bind_ip` field: absent or `null` is `None`; otherwise a string holding one IPv4
/// literal that is a private (RFC 1918) address, and a `direct_port` to bind it on. The pairing
/// bridge is for the local network, so a public, loopback or link-local address is invalid, as it
/// is for the parent that sends it.
fn bind_ip(
    fields: &serde_json::Map<String, Value>,
    direct_port: Option<u16>,
) -> Result<Option<Ipv4Addr>, ()> {
    match fields.get("bind_ip") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if direct_port.is_some() => {
            let ip: Ipv4Addr = text.parse().map_err(|_| ())?;
            if !ip.is_private() {
                return Err(());
            }
            Ok(Some(ip))
        }
        _ => Err(()),
    }
}

/// An optional boolean field: absent is false, anything but a boolean is invalid.
fn optional_bool(fields: &serde_json::Map<String, Value>, name: &str) -> Result<bool, ()> {
    match fields.get(name) {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(()),
    }
}

pub fn parse_host_start(line: &[u8]) -> Result<HostStart, Reason> {
    let mut message = start_message(line)?;
    host_start_fields(&mut message).map_err(|_| Reason::StartInvalid)
}

fn host_start_fields(message: &mut Message) -> Result<HostStart, ()> {
    let fields = &mut message.fields;
    field::mode(fields, "host")?;
    let alpn = field::alpn(fields)?;
    let loopback_port = field::port(fields, "loopback_port")?;
    let direct_port = field::optional_port(fields, "direct_port")?;
    let loopback_only = optional_bool(fields, "loopback_only")?;
    let map_port = map_port(fields, direct_port)?;
    let relay = crate::relay::parse(fields)?;
    let bind_ip = bind_ip(fields, direct_port)?;
    // The pairing bridge has a fixed port and no port mapping and no relay.
    if bind_ip.is_some() && (map_port || relay.is_some()) {
        return Err(());
    }
    let limits = field::object(fields, "limits")?;
    let limits = HostLimits {
        max_connections: field::limit(&limits, "max_connections")?,
        max_streams_per_connection: field::limit(&limits, "max_streams_per_connection")?,
        max_streams_total: field::limit(&limits, "max_streams_total")?,
        max_handshakes: field::limit(&limits, "max_handshakes")?,
        admit_timeout_ms: field::limit(&limits, "admit_timeout_ms")?,
        drop_grace_ms: capped(&limits, "drop_grace_ms", DROP_GRACE_MS)?,
        max_waiting: capped(&limits, "max_waiting", MAX_WAITING)?,
        max_handshakes_per_source: capped(
            &limits,
            "max_handshakes_per_source",
            MAX_HANDSHAKES_PER_SOURCE,
        )?,
        refused_cooldown_ms: capped(&limits, "refused_cooldown_ms", REFUSED_COOLDOWN_MS)?,
    };
    let secret_key = field::take_b64_32(fields, "secret_key")?;
    let boot_secret = field::take_b64_32(fields, "boot_secret")?;
    Ok(HostStart {
        secret_key,
        boot_secret,
        alpn,
        loopback_port,
        direct_port,
        limits,
        loopback_only,
        map_port,
        relay,
        bind_ip,
    })
}

pub fn parse_member_start(line: &[u8]) -> Result<MemberStart, Reason> {
    let mut message = start_message(line)?;
    member_start_fields(&mut message).map_err(|_| Reason::StartInvalid)
}

fn member_start_fields(message: &mut Message) -> Result<MemberStart, ()> {
    let fields = &mut message.fields;
    field::mode(fields, "member")?;
    let alpn = field::alpn(fields)?;
    let loopback_only = optional_bool(fields, "loopback_only")?;
    let relay = crate::relay::parse(fields)?;
    let addresses = match fields.get("addresses") {
        Some(Value::Array(items)) if items.len() <= MAX_ADDRESSES => items
            .iter()
            .map(|item| {
                item.as_str()
                    .and_then(|text| text.parse::<SocketAddr>().ok())
            })
            .collect::<Option<Vec<_>>>()
            .ok_or(())?,
        _ => return Err(()),
    };
    let limits = field::object(fields, "limits")?;
    let limits = MemberLimits {
        max_preamble_sockets: field::limit(&limits, "max_preamble_sockets")?,
        max_streams: field::limit(&limits, "max_streams")?,
        preamble_timeout_ms: field::limit(&limits, "preamble_timeout_ms")?,
        connect_timeout_ms: field::limit(&limits, "connect_timeout_ms")?,
    };
    let host_key = *field::take_b64_32(fields, "host_key")?;
    // The host key must be a valid Ed25519 point, or no dial could ever authenticate it.
    iroh::PublicKey::from_bytes(&host_key).map_err(|_| ())?;
    let secret_key = field::take_b64_32(fields, "secret_key")?;
    let launch_secret = field::take_b64_32(fields, "launch_secret")?;
    Ok(MemberStart {
        secret_key,
        host_key,
        addresses,
        alpn,
        launch_secret,
        limits,
        loopback_only,
        relay,
    })
}

pub fn parse_host_command(line: &[u8]) -> Result<HostCommand, Reason> {
    let mut message = parse_message(line)?;
    let fields = &mut message.fields;
    let invalid = |_| Reason::ProtocolInvalid;
    match message.t.as_str() {
        "admit_answer" => {
            let conn = field::u64_of(fields, "conn").map_err(invalid)?;
            let kind = match fields.get("kind") {
                Some(Value::String(kind)) if kind == "device" => Some(AdmitKind::Device),
                Some(Value::String(kind)) if kind == "invite" => Some(AdmitKind::Invite),
                // Fail closed: null or any other value refuses.
                Some(_) => None,
                None => return Err(Reason::ProtocolInvalid),
            };
            Ok(HostCommand::AdmitAnswer { conn, kind })
        }
        "drop" => {
            let key = *field::take_b64_32(fields, "key").map_err(invalid)?;
            Ok(HostCommand::Drop { key })
        }
        "known_keys" => {
            let keys = match fields.get("keys") {
                Some(Value::Array(items)) if items.len() <= MAX_KNOWN_KEYS => items
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .and_then(|text| field::decode_b64_32(text).ok())
                            .map(|key| *key)
                    })
                    .collect::<Option<Vec<_>>>()
                    .ok_or(Reason::ProtocolInvalid)?,
                _ => return Err(Reason::ProtocolInvalid),
            };
            Ok(HostCommand::KnownKeys { keys })
        }
        "stop" => Ok(HostCommand::Stop),
        _ => Err(Reason::ProtocolInvalid),
    }
}

pub fn parse_member_command(line: &[u8]) -> Result<MemberCommand, Reason> {
    let message = parse_message(line)?;
    match message.t.as_str() {
        "stop" => Ok(MemberCommand::Stop),
        _ => Err(Reason::ProtocolInvalid),
    }
}

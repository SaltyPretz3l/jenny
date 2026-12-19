//! `input.type` and `input.key`. Text goes by character (`KEYEVENTF_UNICODE`), never through the
//! clipboard, in batches of at most 32 characters, sent one key at a time with a short gap and each key
//! checked just before it goes (JB-036: a dialog or another program can take the front mid-batch); a line
//! feed is the Enter key and a tab the Tab key. Keys go by hardware scan code. A held key is let go as
//! soon as another window comes to the front (JB-040).

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::args::{parse_hold, text_batches, Mods};
use super::check::{
    check_chord, check_keyboard, check_text, parse_chord, parse_expect, Chord, Screen,
};
use super::held::Ev;
use super::inject::{release_all, send};
use super::keys::{code_of_key, modifier_codes, presses, releases, KeyCode};
use super::screen::WinScreen;
use super::watch::gate;
use crate::protocol::{ErrorCode, ProtoError, Request};

/// How often a held key looks at the owner's latch and the window in front.
const HOLD_POLL: Duration = Duration::from_millis(10);
/// The gap after each typed character. Sent all at once, Windows 11 Notepad repeated the last letter
/// before a line break (Sitting B), so each key goes in its own call with a short gap.
const CHAR_GAP: Duration = Duration::from_millis(6);
/// The longer gap after Enter or Tab, which can move the focus or start a new line.
const KEY_GAP: Duration = Duration::from_millis(40);
/// What a typed character may take, its check included, and 60 ms more for Enter or Tab: the host waits
/// that long (`helperTimeoutMs` in services/computer-use/parse-input.js), so typing stops before the host
/// gives up rather than going on unseen.
// Leave two seconds of the host's 10 s allowance for the final UIA probe and reply.
const STARTUP_MS: u64 = 8_000;
const CHAR_BUDGET_MS: u64 = 80;
const BREAK_BUDGET_MS: u64 = 60;

fn text_events(text: &str, enter: KeyCode, tab: KeyCode) -> Vec<Ev> {
    let mut out = Vec::with_capacity(text.len() * 2);
    let mut units = [0u16; 2];
    for c in text.chars() {
        match c {
            '\n' => out.extend([enter.ev(true), enter.ev(false)]),
            '\t' => out.extend([tab.ev(true), tab.ev(false)]),
            _ => {
                for unit in c.encode_utf16(&mut units).iter() {
                    out.push(Ev::Unicode {
                        unit: *unit,
                        down: true,
                    });
                    out.push(Ev::Unicode {
                        unit: *unit,
                        down: false,
                    });
                }
            }
        }
    }
    out
}

/// Run the chunked typing loop over `events`, grouping UTF-16 surrogate pairs
/// (JB-140) and enforcing the overall deadline budget (JB-149).
fn send_text_events<FCheck, FNow, FSend, FSleep>(
    events: &[Ev],
    deadline: Instant,
    sent: &mut usize,
    mut check: FCheck,
    mut now: FNow,
    mut emit: FSend,
    mut pause: FSleep,
) -> Result<(), ProtoError>
where
    FCheck: FnMut() -> Result<(), ProtoError>,
    FNow: FnMut() -> Instant,
    FSend: FnMut(&[Ev]) -> Result<(), ProtoError>,
    FSleep: FnMut(Duration),
{
    // Each logical character is one key pair (2 events), or two surrogate pairs (4 events)
    // for characters outside the BMP: check once and send both surrogate halves together (JB-140).
    let mut i = 0;
    while i < events.len() {
        let is_high_surrogate = matches!(
            events.get(i),
            Some(Ev::Unicode {
                unit: 0xD800..=0xDBFF,
                ..
            })
        );
        let step = if is_high_surrogate && i + 4 <= events.len() {
            4
        } else {
            2
        };
        let Some(chunk) = events.get(i..(i + step).min(events.len())) else {
            break;
        };
        let progress = |mut err: ProtoError| {
            err.typed = Some(*sent);
            err
        };
        check().map_err(progress)?;
        if now() >= deadline {
            // JB-149: report the overall typing budget expiry accurately rather than as focus_unknown.
            return Err(progress(ProtoError::new(
                ErrorCode::Internal,
                "typing exceeded its time budget before all characters were sent",
            )));
        }
        emit(chunk).map_err(progress)?;
        *sent += 1;
        let key = matches!(chunk.first(), Some(Ev::Key { .. }));
        pause(if key { KEY_GAP } else { CHAR_GAP });
        i += step;
    }
    Ok(())
}

/// `input.type`.
pub fn type_text(req: &Request) -> Result<Value, ProtoError> {
    let expect = parse_expect(req)?;
    let text = req.str_arg("text")?;
    let typed = check_text(text)?;
    let enter = code_of_key("enter")?;
    let tab = code_of_key("tab")?;
    let screen = WinScreen;
    let breaks = text.chars().filter(|c| matches!(c, '\n' | '\t')).count() as u64;
    let deadline = Instant::now()
        + Duration::from_millis(
            STARTUP_MS + CHAR_BUDGET_MS * typed as u64 + BREAK_BUDGET_MS * breaks,
        );
    let mut sent = 0;
    for batch in text_batches(text) {
        let events = text_events(batch, enter, tab);
        send_text_events(
            &events,
            deadline,
            &mut sent,
            || check_keyboard(gate(), &screen, &expect),
            Instant::now,
            send,
            std::thread::sleep,
        )?;
    }
    Ok(json!({"typed": typed}))
}

fn owner_active() -> ProtoError {
    ProtoError::refused("owner_active", "the owner is using the keyboard or mouse")
}

/// `input.key`: the chord's modifiers, then its key; held for `hold_ms` while the latch stays clear;
/// released in reverse order. `stop_chord` is the Stop chord in use, never sent.
pub fn key(req: &Request, stop_chord: Option<&Chord>) -> Result<Value, ProtoError> {
    let expect = parse_expect(req)?;
    let chord = parse_chord(req.str_arg("chord")?)?;
    let hold_ms = parse_hold(req)?;
    let mut codes = modifier_codes(Mods::of_chord(&chord))?;
    codes.push(code_of_key(chord.key)?);
    let mut batch = presses(&codes);
    if hold_ms == 0 {
        batch.extend(releases(&codes));
    }
    let screen = WinScreen;
    check_keyboard(gate(), &screen, &expect)?;
    check_chord(&chord, stop_chord)?;
    let front = screen.foreground_root();
    send(&batch)?;
    if hold_ms > 0 {
        let end = Instant::now() + Duration::from_millis(hold_ms);
        loop {
            let now = Instant::now();
            if now >= end {
                break;
            }
            std::thread::sleep(HOLD_POLL.min(end - now));
            if gate().owner_active {
                release_all();
                return Err(owner_active());
            }
            // No window in front for a moment, as during a switch, is not a change.
            let now_front = screen.foreground_root();
            if now_front.is_some() && now_front != front {
                release_all();
                return Err(ProtoError::refused(
                    "focus_moved",
                    "another window came to the front while the key was held",
                ));
            }
        }
        release_all();
    }
    Ok(json!({}))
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

    #[test]
    fn text_becomes_character_pairs_with_enter_and_tab_as_keys() {
        let enter = KeyCode {
            scan: 0x1C,
            extended: false,
        };
        let tab = KeyCode {
            scan: 0x0F,
            extended: false,
        };
        let evs = text_events("a\n\t😀", enter, tab);
        assert_eq!(evs.len(), 2 + 2 + 2 + 4);
        assert_eq!(
            evs[0],
            Ev::Unicode {
                unit: 0x61,
                down: true
            }
        );
        assert_eq!(evs[2], enter.ev(true));
        assert_eq!(evs[5], tab.ev(false));
        assert_eq!(
            evs[6],
            Ev::Unicode {
                unit: 0xD83D,
                down: true
            }
        );
    }

    #[test]
    fn jb140_surrogate_pair_is_sent_as_one_four_event_chunk_and_counted_once() {
        let enter = KeyCode {
            scan: 0x1C,
            extended: false,
        };
        let tab = KeyCode {
            scan: 0x0F,
            extended: false,
        };
        let evs = text_events("a😀b", enter, tab);
        let mut chunks: Vec<usize> = Vec::new();
        let mut sent = 0;
        let base = Instant::now();
        let deadline = base + Duration::from_secs(10);
        send_text_events(
            &evs,
            deadline,
            &mut sent,
            || Ok(()),
            || base,
            |chunk| {
                chunks.push(chunk.len());
                Ok(())
            },
            |_| {},
        )
        .unwrap();
        assert_eq!(chunks, vec![2, 4, 2]);
        assert_eq!(sent, 3);
    }

    #[test]
    fn jb149_expired_budget_returns_internal_error_with_sent_count() {
        let enter = KeyCode {
            scan: 0x1C,
            extended: false,
        };
        let tab = KeyCode {
            scan: 0x0F,
            extended: false,
        };
        let evs = text_events("abc", enter, tab);
        let base = Instant::now();
        let deadline = base + Duration::from_millis(10);
        let mut ticks = 0usize;
        let mut sent = 0;
        let err = send_text_events(
            &evs,
            deadline,
            &mut sent,
            || Ok(()),
            || {
                ticks += 1;
                if ticks >= 2 {
                    deadline
                } else {
                    base
                }
            },
            |_| Ok(()),
            |_| {},
        )
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(err.message.contains("time budget"));
        assert_eq!(err.typed, Some(1));
    }
}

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
use crate::protocol::{ProtoError, Request};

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
        // Each pair is one key's down and up (a character outside the basic plane is two pairs).
        for pair in events.chunks(2) {
            let progress = |mut err: ProtoError| {
                err.typed = Some(sent);
                err
            };
            check_keyboard(gate(), &screen, &expect).map_err(progress)?;
            if Instant::now() >= deadline {
                return Err(progress(ProtoError::refused(
                    "focus_unknown",
                    "Windows took too long to say whether the focused field is a password field",
                )));
            }
            send(pair).map_err(progress)?;
            // Count a supplementary character only once its low surrogate has gone.
            if !matches!(
                pair.first(),
                Some(Ev::Unicode {
                    unit: 0xD800..=0xDBFF,
                    ..
                })
            ) {
                sent += 1;
            }
            let key = matches!(pair.first(), Some(Ev::Key { .. }));
            std::thread::sleep(if key { KEY_GAP } else { CHAR_GAP });
        }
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
}

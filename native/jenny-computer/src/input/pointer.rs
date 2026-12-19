//! `input.move`, `input.click`, `input.scroll` and `input.drag`. Every argument is read first; then each
//! injected batch is sent right after the check that covers it. The router lets go of anything still
//! held when the operation returns, on success and on every error.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::args::{
    drag_steps, parse_button, parse_click_hold, parse_count, parse_duration, parse_modifiers,
    parse_scroll,
};
use super::check::{
    check_pointer, check_step, parse_expect, parse_point, parse_scale, Expect, PicturePoint,
    Screen, ScreenPoint,
};
use super::held::{Button, Ev};
use super::inject::{move_verified, release_all, send};
use super::keys::{modifier_codes, presses, releases};
use super::screen::WinScreen;
use super::watch::gate;
use crate::protocol::{ErrorCode, ProtoError, Request};

/// How many times the pointer is aimed again when the window moves between the move and the press.
const AIM_TRIES: usize = 3;
/// How often a held click polls the owner latch, focus, target validity, and stdin liveness.
const HOLD_POLL: Duration = Duration::from_millis(10);

fn screen_json(p: ScreenPoint) -> Value {
    json!({"x": p.x, "y": p.y})
}

fn internal(message: &str) -> ProtoError {
    ProtoError::new(ErrorCode::Internal, message)
}

fn first(points: &[ScreenPoint]) -> Result<ScreenPoint, ProtoError> {
    points
        .first()
        .copied()
        .ok_or_else(|| internal("the check mapped no point"))
}

fn button(button: Button, down: bool) -> Ev {
    Ev::Button { button, down }
}

/// The pointer on the point's pixel, then the check again: the second check is the one right before the
/// caller's batch, and it must map the point where the pointer already is.
fn aim(
    screen: &WinScreen,
    expect: &Expect,
    scale: f64,
    point: PicturePoint,
) -> Result<ScreenPoint, ProtoError> {
    for _ in 0..AIM_TRIES {
        let target = first(&check_pointer(gate(), screen, expect, scale, &[point])?)?;
        move_verified(target)?;
        let again = first(&check_pointer(gate(), screen, expect, scale, &[point])?)?;
        if again == target {
            return Ok(target);
        }
    }
    Err(internal("the window kept moving under the point"))
}

/// `input.move`.
pub fn move_to(req: &Request) -> Result<Value, ProtoError> {
    let expect = parse_expect(req)?;
    let scale = parse_scale(req)?;
    let point = parse_point(req, "point")?;
    let screen = WinScreen;
    let target = first(&check_pointer(gate(), &screen, &expect, scale, &[point])?)?;
    move_verified(target)?;
    Ok(json!({"screen": screen_json(target)}))
}

/// Non-blocking check whether a piped stdin has disconnected (parent closed/died).
fn stdin_broken_pipe() -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{
        GetLastError, ERROR_BROKEN_PIPE, ERROR_INVALID_HANDLE, ERROR_NO_DATA,
        ERROR_PIPE_NOT_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_PIPE};
    use windows_sys::Win32::System::Pipes::PeekNamedPipe;

    let handle = std::io::stdin().as_raw_handle() as HANDLE;
    // SAFETY: GetFileType only queries the standard handle. A console,
    // redirected file or absent stdin has no parent pipe to monitor.
    if handle.is_null()
        || handle == INVALID_HANDLE_VALUE
        || unsafe { GetFileType(handle) } != FILE_TYPE_PIPE
    {
        return false;
    }
    let mut avail: u32 = 0;
    // SAFETY: valid handle and out-pointer; zero-byte peek only tests pipe liveness.
    let ok = unsafe {
        PeekNamedPipe(
            handle,
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &raw mut avail,
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        return false;
    }
    // SAFETY: reads thread-local last error set by `PeekNamedPipe` above (JB-150).
    let err = unsafe { GetLastError() };
    matches!(
        err,
        ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_NO_DATA | ERROR_INVALID_HANDLE
    )
}

/// Wait for `hold_ms` while polling abort/interrupt conditions, calling `release` on every exit.
fn wait_held_click<FCheck, FSleep, FRelease>(
    hold_ms: u64,
    mut check_continue: FCheck,
    mut sleep_step: FSleep,
    mut release: FRelease,
) -> Result<(), ProtoError>
where
    FCheck: FnMut() -> Result<(), ProtoError>,
    FSleep: FnMut(Duration),
    FRelease: FnMut(),
{
    let end = Instant::now() + Duration::from_millis(hold_ms);
    let outcome = loop {
        let now = Instant::now();
        if now >= end {
            break Ok(());
        }
        sleep_step(HOLD_POLL.min(end - now));
        if let Err(err) = check_continue() {
            break Err(err);
        }
    };
    release();
    outcome
}

fn check_held_click_focus(
    front: &mut Option<u64>,
    now_front: Option<u64>,
    granted_hwnd: u64,
) -> Result<(), ProtoError> {
    if now_front == Some(granted_hwnd) {
        *front = now_front;
        return Ok(());
    }
    if now_front.is_some() && now_front != *front {
        return Err(ProtoError::refused(
            "focus_moved",
            "another window came to the front while the button was held",
        ));
    }
    Ok(())
}

/// `input.click`: the modifiers, every press and release of `count` clicks and the modifiers' release in
/// one batch, so Windows sees a double or triple click. When `hold_ms > 0` (single left click only),
/// holds the button down for `hold_ms`, rechecking target/focus/owner/disconnect and releasing on every exit.
pub fn click(req: &Request) -> Result<Value, ProtoError> {
    let expect = parse_expect(req)?;
    let scale = parse_scale(req)?;
    let point = parse_point(req, "point")?;
    let which = parse_button(req)?;
    let count = parse_count(req)?;
    let hold_ms = parse_click_hold(req, which, count)?;
    let mods = modifier_codes(parse_modifiers(req)?)?;
    let screen = WinScreen;
    let target = aim(&screen, &expect, scale, point)?;
    if hold_ms == 0 {
        let mut batch = presses(&mods);
        for _ in 0..count {
            batch.push(button(which, true));
            batch.push(button(which, false));
        }
        batch.extend(releases(&mods));
        send(&batch)?;
        return Ok(json!({"screen": screen_json(target)}));
    }

    let mut press_batch = presses(&mods);
    press_batch.push(button(which, true));
    // Recheck the granted target immediately before pressing.
    check_step(gate(), &screen, &expect, target)?;
    let mut front = screen.foreground_root();
    send(&press_batch)?;
    wait_held_click(
        hold_ms,
        || {
            if gate().owner_active {
                return Err(ProtoError::refused(
                    "owner_active",
                    "the owner is using the keyboard or mouse",
                ));
            }
            if stdin_broken_pipe() {
                return Err(internal("host disconnected while the button was held"));
            }
            check_held_click_focus(&mut front, screen.foreground_root(), expect.hwnd)?;
            check_step(gate(), &screen, &expect, target)
        },
        std::thread::sleep,
        || {
            release_all();
        },
    )?;
    Ok(json!({"screen": screen_json(target)}))
}

/// `input.scroll`: `dy` and `dx` notches in one batch.
pub fn scroll(req: &Request) -> Result<Value, ProtoError> {
    let expect = parse_expect(req)?;
    let scale = parse_scale(req)?;
    let point = parse_point(req, "point")?;
    let (dy, dx) = parse_scroll(req)?;
    let delta = |notches: i32| notches * 120;
    let mut batch = Vec::new();
    if dy != 0 {
        batch.push(Ev::Wheel {
            horizontal: false,
            delta: delta(dy),
        });
    }
    if dx != 0 {
        batch.push(Ev::Wheel {
            horizontal: true,
            delta: delta(dx),
        });
    }
    let screen = WinScreen;
    let target = aim(&screen, &expect, scale, point)?;
    send(&batch)?;
    Ok(json!({"screen": screen_json(target)}))
}

/// `input.drag`: press at `from`, step along the line at most 16 ms apart, release at `to`. Every step is
/// checked again (the window, the point inside it, the program under it, the owner's latch); a refused
/// step stops the drag and the router lets go of the button and the modifiers.
pub fn drag(req: &Request) -> Result<Value, ProtoError> {
    let expect = parse_expect(req)?;
    let scale = parse_scale(req)?;
    let from = parse_point(req, "from")?;
    let to = parse_point(req, "to")?;
    let which = parse_button(req)?;
    let mods = modifier_codes(parse_modifiers(req)?)?;
    let duration_ms = parse_duration(req)?;
    let screen = WinScreen;

    let ends = check_pointer(gate(), &screen, &expect, scale, &[from, to])?;
    let (Some(&start), Some(&end)) = (ends.first(), ends.get(1)) else {
        return Err(internal("the check mapped no points"));
    };
    let (steps, wait) = drag_steps(start, end, duration_ms);
    move_verified(start)?;

    let mut press = presses(&mods);
    press.push(button(which, true));
    check_step(gate(), &screen, &expect, start)?;
    send(&press)?;

    let last = steps.len().saturating_sub(1);
    for (i, step) in steps.iter().enumerate() {
        std::thread::sleep(wait);
        let mut batch = vec![Ev::Move {
            x: step.x,
            y: step.y,
        }];
        if i == last {
            batch.push(button(which, false));
            batch.extend(releases(&mods));
        }
        check_step(gate(), &screen, &expect, *step)?;
        send(&batch)?;
    }
    Ok(json!({"from": screen_json(start), "to": screen_json(end)}))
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
    fn held_click_releases_on_normal_completion() {
        let mut released = 0;
        let mut sleeps = 0;
        let res = wait_held_click(
            25,
            || Ok(()),
            |d| {
                sleeps += 1;
                std::thread::sleep(d);
            },
            || released += 1,
        );
        assert!(res.is_ok());
        assert_eq!(released, 1);
        assert!(sleeps >= 1);
    }

    #[test]
    fn held_click_allows_granted_window_activation_and_refuses_other_window_focus() {
        let mut front = Some(100_u64);
        // Pressing on a visible, non-foreground granted window activates it; not focus_moved.
        assert!(check_held_click_focus(&mut front, Some(200), 200).is_ok());
        assert_eq!(front, Some(200));
        // Staying on the granted window continues cleanly.
        assert!(check_held_click_focus(&mut front, Some(200), 200).is_ok());
        // A different window coming to the front still refuses with focus_moved.
        let err = check_held_click_focus(&mut front, Some(300), 200).unwrap_err();
        assert_eq!(err.reason, Some("focus_moved"));
    }

    #[test]
    fn held_click_interrupts_and_releases_on_owner_focus_or_disconnect_errors() {
        for err in [
            ProtoError::refused("owner_active", "owner"),
            ProtoError::refused("focus_moved", "focus"),
            ProtoError::refused("window_gone", "gone"),
            internal("host disconnected while the button was held"),
        ] {
            let mut released = 0;
            let expected_code = err.code;
            let expected_reason = err.reason;
            let res = wait_held_click(500, || Err(err.clone()), |_| {}, || released += 1);
            let got = res.unwrap_err();
            assert_eq!(got.code, expected_code);
            assert_eq!(got.reason, expected_reason);
            assert_eq!(
                released, 1,
                "must always release held button on every failure exit"
            );
        }
    }
}

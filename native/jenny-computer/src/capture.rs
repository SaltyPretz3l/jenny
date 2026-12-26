//! One frame of one window with Windows' own capture, scaled and PNG-encoded under a byte cap.
//! Built by lane H2 (row 197).
//!
//! `image` holds the pure picture logic (pixel conversion, client crop, box downscale, PNG under a
//! cap, signature); `wgc` holds the Windows part (Windows.Graphics.Capture and Direct3D 11).

mod image;
#[cfg(windows)]
mod wgc;

use base64::Engine;
use serde_json::{json, Value};

use crate::protocol::{ErrorCode, ProtoError, Request};
use image::{FitError, Mark, Rect, Rgba};

pub const BUILT: bool = true;

const DEFAULT_LONG_EDGE: u64 = 1568;
const DEFAULT_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// Which part of the window the picture shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Area {
    /// The drawn bounds, title bar included.
    Bounds,
    /// Only the client area.
    Client,
}

/// One captured frame, and for `area: "client"` the drawn bounds and client rectangle read
/// beside it (both in screen pixels).
struct Grabbed {
    frame: Rgba,
    geometry: Option<(Rect, Rect)>,
}

#[cfg(not(windows))]
mod wgc {
    use super::Grabbed;
    use crate::protocol::ProtoError;

    pub fn grab(_hwnd: u64, _want_client: bool) -> Result<Grabbed, ProtoError> {
        Err(ProtoError::not_available())
    }
}

fn parse_area(value: Option<&str>) -> Result<Area, ProtoError> {
    match value {
        None | Some("bounds") => Ok(Area::Bounds),
        Some("client") => Ok(Area::Client),
        Some(_) => Err(ProtoError::bad_request(
            "area must be \"bounds\" or \"client\"",
        )),
    }
}

fn capture_failed(message: &str) -> ProtoError {
    ProtoError::new(ErrorCode::CaptureFailed, message)
}

/// The window a computer-use picture was taken of must still be the granted program's (a closed window's
/// handle can be given to another program's window) and must not run as administrator. Asked after the
/// frame, which is then thrown away.
#[cfg(all(windows, feature = "input"))]
fn check_program(hwnd: u64, program: &str) -> Result<(), ProtoError> {
    use crate::input::identify::identify;
    judge_program(&identify(hwnd).identity(), program)
}

/// Whether a picture of a window that is `now` this program's may be handed out under a grant for `program`.
#[cfg(all(windows, feature = "input"))]
fn judge_program(now: &crate::input::check::Identity, program: &str) -> Result<(), ProtoError> {
    use crate::input::check::normalize_path;
    let same = now.program.as_deref().map(normalize_path) == Some(normalize_path(program));
    if !same {
        return Err(ProtoError::new(
            ErrorCode::NoSuchWindow,
            "the window belongs to another program now",
        ));
    }
    if now.elevated {
        return Err(ProtoError::refused(
            "elevated",
            "the window runs as administrator",
        ));
    }
    Ok(())
}

#[cfg(not(all(windows, feature = "input")))]
fn check_program(_hwnd: u64, _program: &str) -> Result<(), ProtoError> {
    Err(ProtoError::not_built("capture with a program"))
}

fn parse_mark(req: &Request) -> Result<Option<Mark>, ProtoError> {
    let Some(value) = req.args.get("mark") else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(map) = value.as_object() else {
        return Err(ProtoError::bad_request("mark must be a point"));
    };
    let x = map
        .get("x")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());
    let y = map
        .get("y")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());
    // Optional: the size of the picture the point was chosen on (JB-531).
    let size = |key: &str| match map.get(key) {
        None => Ok(None),
        Some(value) => value
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .map(Some)
            .ok_or_else(|| ProtoError::bad_request("mark width and height must be integers")),
    };
    let frame = size("width")?.zip(size("height")?);
    match (x, y) {
        (Some(x), Some(y)) => Ok(Some(Mark { x, y, frame })),
        _ => Err(ProtoError::bad_request(
            "mark must have non-negative integer x and y",
        )),
    }
}

/// `capture`.
pub fn capture(req: &Request) -> Result<Value, ProtoError> {
    let hwnd = req.hwnd_arg()?;
    let max_long_edge = req.u64_arg("max_long_edge", DEFAULT_LONG_EDGE, 64, 4096)?;
    let max_bytes = req.u64_arg("max_bytes", DEFAULT_MAX_BYTES, 65_536, DEFAULT_MAX_BYTES)?;
    let area = parse_area(req.opt_str_arg("area")?)?;
    let program = req.opt_str_arg("program")?;
    let mark = parse_mark(req)?;
    let grabbed = wgc::grab(hwnd, area == Area::Client)?;
    if let Some(program) = program {
        check_program(hwnd, program)?;
    }
    finish(
        grabbed,
        area,
        max_long_edge as u32,
        max_bytes as usize,
        mark,
    )
}

/// Crop, scale, encode under the cap and build the result.
fn finish(
    grabbed: Grabbed,
    area: Area,
    max_long_edge: u32,
    max_bytes: usize,
    mark: Option<Mark>,
) -> Result<Value, ProtoError> {
    let frame_width = grabbed.frame.width;
    let picture = match (area, grabbed.geometry) {
        (Area::Client, Some((bounds, client))) => {
            let crop = image::client_crop(frame_width, grabbed.frame.height, bounds, client)
                .ok_or_else(|| capture_failed("client area is empty"))?;
            image::crop_pixels(&grabbed.frame, crop)
                .ok_or_else(|| capture_failed("client area is empty"))?
        }
        (Area::Client, None) => return Err(capture_failed("client area is unknown")),
        (Area::Bounds, _) => grabbed.frame,
    };
    // The width of the picture that is fitted: the cropped one for the client area.
    let source_width = picture.width;
    let fitted = image::fit_png(&picture, max_long_edge, max_bytes).map_err(|e| match e {
        FitError::TooLarge => ProtoError::new(
            ErrorCode::TooLarge,
            "picture does not fit max_bytes even at the smallest size",
        ),
        FitError::Encode => ProtoError::new(ErrorCode::Internal, "png encoding failed"),
    })?;
    // Signature always hashes the unmarked pixels so moving the crosshair never fakes a screen change.
    let sig = image::signature(&fitted.picture.data);
    let (png, marked) = if let Some(mark) = mark {
        // On a picture of another size the point is on other pixels: draw nothing (JB-531).
        let size = (fitted.picture.width, fitted.picture.height);
        let same_picture = mark.frame.is_none_or(|frame| frame == size);
        if same_picture && mark.x < size.0 && mark.y < size.1 {
            let mut copy = fitted.picture.clone();
            image::draw_crosshair(&mut copy, mark);
            match image::encode_png(&copy) {
                Ok(bytes) if bytes.len() <= max_bytes => (bytes, true),
                _ => (fitted.png, false),
            }
        } else {
            (fitted.png, false)
        }
    } else {
        (fitted.png, false)
    };
    let scale = f64::from(fitted.picture.width) / f64::from(source_width.max(1));
    Ok(json!({
        "png_base64": base64::engine::general_purpose::STANDARD.encode(&png),
        "width": fitted.picture.width,
        "height": fitted.picture.height,
        "scale": scale,
        "signature": sig,
        "marked": marked,
    }))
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
    use crate::protocol::parse_request;

    fn call(args: &str) -> Result<Value, ProtoError> {
        let line = format!(r#"{{"id":1,"op":"capture"{args}}}"#);
        capture(&parse_request(&line).unwrap())
    }

    #[test]
    fn bad_arguments_are_bad_requests() {
        for args in [
            r#","hwnd":1,"area":"screen""#,
            r#","hwnd":1,"area":3"#,
            r#","hwnd":1,"program":3"#,
            r#","hwnd":1,"max_long_edge":63"#,
            r#","hwnd":1,"max_long_edge":4097"#,
            r#","hwnd":1,"max_bytes":65535"#,
            r#","hwnd":1,"max_bytes":2097153"#,
            r#","hwnd":1,"mark":"here""#,
            r#","hwnd":1,"mark":{"x":-1,"y":2}"#,
            r#","hwnd":"1""#,
            "",
        ] {
            assert_eq!(
                call(args).unwrap_err().code,
                ErrorCode::BadRequest,
                "{args}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_handle_that_is_no_window_is_no_such_window() {
        let err = call(r#","hwnd":1"#).unwrap_err();
        assert_eq!(err.code, ErrorCode::NoSuchWindow);
        let err =
            call(r#","hwnd":1,"area":"client","max_long_edge":64,"max_bytes":65536"#).unwrap_err();
        assert_eq!(err.code, ErrorCode::NoSuchWindow);
    }

    #[cfg(all(windows, feature = "input"))]
    #[test]
    fn a_picture_is_handed_out_only_for_the_granted_program_that_is_not_elevated() {
        use crate::input::check::Identity;
        let who = |program: Option<&str>, elevated| Identity {
            pids: vec![7],
            program: program.map(str::to_owned),
            elevated,
        };
        let granted = r"C:\Games\Game.exe";
        assert!(judge_program(&who(Some(r"c:\games\game.exe"), false), granted).is_ok());
        for program in [Some(r"c:\games\other.exe"), None] {
            let err = judge_program(&who(program, false), granted).unwrap_err();
            assert_eq!(err.code, ErrorCode::NoSuchWindow);
        }
        // JB-456: an administrator's window is refused though the program is the granted one.
        let err = judge_program(&who(Some(r"c:\games\game.exe"), true), granted).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
    }

    fn gradient(width: u32, height: u32) -> Rgba {
        let mut data = Vec::new();
        for y in 0..height {
            for x in 0..width {
                data.extend_from_slice(&[(x % 256) as u8, (y % 256) as u8, 7, 255]);
            }
        }
        Rgba {
            width,
            height,
            data,
        }
    }

    fn decode(result: &Value) -> (png::OutputInfo, Vec<u8>) {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(result["png_base64"].as_str().unwrap())
            .unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .unwrap();
        let mut buf = vec![0u8; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut buf).unwrap();
        buf.truncate(info.buffer_size());
        (info, buf)
    }

    #[test]
    fn a_bounds_result_has_the_documented_fields() {
        let frame = gradient(200, 100);
        let grabbed = Grabbed {
            frame: frame.clone(),
            geometry: None,
        };
        let result = finish(grabbed, Area::Bounds, 100, 2 * 1024 * 1024, None).unwrap();
        assert_eq!(result["width"], 100);
        assert_eq!(result["height"], 50);
        assert_eq!(result["scale"].as_f64().unwrap(), 0.5);
        let (info, pixels) = decode(&result);
        assert_eq!((info.width, info.height), (100, 50));
        assert_eq!(
            result["signature"].as_str().unwrap(),
            image::signature(&pixels)
        );
        // Same pixels, same signature.
        let again = finish(
            Grabbed {
                frame: frame.clone(),
                geometry: None,
            },
            Area::Bounds,
            100,
            2 * 1024 * 1024,
            None,
        )
        .unwrap();
        assert_eq!(again["signature"], result["signature"]);
        // A click mark alters the encoded PNG pixels without changing the unmarked screen signature.
        let marked = finish(
            Grabbed {
                frame,
                geometry: None,
            },
            Area::Bounds,
            100,
            2 * 1024 * 1024,
            Some(Mark {
                x: 50,
                y: 25,
                frame: None,
            }),
        )
        .unwrap();
        assert_eq!(marked["signature"], result["signature"]);
        let (_minfo, marked_pixels) = decode(&marked);
        assert_ne!(marked_pixels, pixels);
    }

    #[test]
    fn a_client_result_is_cropped_and_scales_against_the_cropped_picture() {
        let bounds = Rect {
            x: 10,
            y: 10,
            width: 200,
            height: 100,
        };
        let client = Rect {
            x: 12,
            y: 40,
            width: 196,
            height: 69,
        };
        let grabbed = Grabbed {
            frame: gradient(200, 100),
            geometry: Some((bounds, client)),
        };
        let result = finish(grabbed, Area::Client, 4096, 2 * 1024 * 1024, None).unwrap();
        assert_eq!(result["width"], 196);
        assert_eq!(result["height"], 69);
        // Nothing was downscaled, so the picture has one pixel per screen pixel.
        assert_eq!(result["scale"].as_f64().unwrap(), 1.0);
        let (info, pixels) = decode(&result);
        assert_eq!((info.width, info.height), (196, 69));
        // The top-left picture pixel is frame pixel (2, 30).
        assert_eq!(pixels[..4], [2, 30, 7, 255]);
    }

    #[test]
    fn a_downscaled_client_result_scales_against_the_cropped_width() {
        let bounds = Rect {
            x: 10,
            y: 10,
            width: 200,
            height: 100,
        };
        let client = Rect {
            x: 12,
            y: 40,
            width: 196,
            height: 69,
        };
        let grabbed = Grabbed {
            frame: gradient(200, 100),
            geometry: Some((bounds, client)),
        };
        // The 196-wide crop is fitted to 98 wide: half a picture pixel per screen pixel.
        let result = finish(grabbed, Area::Client, 98, 2 * 1024 * 1024, None).unwrap();
        assert_eq!(result["width"], 98);
        assert_eq!(result["scale"].as_f64().unwrap(), 0.5);
        assert_eq!(result["marked"], false);

        // In-bounds mark sets marked=true; out-of-bounds mark leaves marked=false.
        let in_bounds = finish(
            Grabbed {
                frame: gradient(120, 80),
                geometry: None,
            },
            Area::Bounds,
            120,
            2 * 1024 * 1024,
            Some(Mark {
                x: 40,
                y: 30,
                frame: None,
            }),
        )
        .unwrap();
        assert_eq!(in_bounds["marked"], true);
        let oob = finish(
            Grabbed {
                frame: gradient(120, 80),
                geometry: None,
            },
            Area::Bounds,
            120,
            2 * 1024 * 1024,
            Some(Mark {
                x: 120,
                y: 30,
                frame: None,
            }),
        )
        .unwrap();
        assert_eq!(oob["marked"], false);
    }

    #[test]
    fn a_mark_for_a_picture_of_another_size_is_not_drawn() {
        let marked = |mark: &str| {
            let line = format!(r#"{{"id":1,"op":"capture","hwnd":1,"mark":{mark}}}"#);
            let mark = parse_mark(&parse_request(&line).unwrap()).unwrap();
            let grabbed = Grabbed {
                frame: gradient(120, 80),
                geometry: None,
            };
            finish(grabbed, Area::Bounds, 120, 2 * 1024 * 1024, mark).unwrap()["marked"] == true
        };
        assert!(marked(r#"{"x":40,"y":30}"#));
        assert!(marked(r#"{"x":40,"y":30,"width":120,"height":80}"#));
        // JB-531: the window was resized, so the point is on other pixels now.
        assert!(!marked(r#"{"x":40,"y":30,"width":200,"height":80}"#));
        assert!(!marked(r#"{"x":40,"y":30,"width":120,"height":100}"#));
    }

    #[test]
    fn an_empty_client_area_is_capture_failed_and_a_tiny_cap_is_too_large() {
        let bounds = Rect {
            x: 0,
            y: 0,
            width: 200,
            height: 100,
        };
        let outside = Rect {
            x: 500,
            y: 500,
            width: 10,
            height: 10,
        };
        let err = finish(
            Grabbed {
                frame: gradient(200, 100),
                geometry: Some((bounds, outside)),
            },
            Area::Client,
            4096,
            2 * 1024 * 1024,
            None,
        )
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::CaptureFailed);
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let data = (0..400 * 400 * 4)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                (state >> 24) as u8
            })
            .collect();
        let noisy = Rgba {
            width: 400,
            height: 400,
            data,
        };
        let err = finish(
            Grabbed {
                frame: noisy,
                geometry: None,
            },
            Area::Bounds,
            400,
            100,
            None,
        )
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::TooLarge);
    }
}

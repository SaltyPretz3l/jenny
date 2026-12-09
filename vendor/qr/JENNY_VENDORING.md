# QR libraries, vendored for Jenny

Jenny shows a team invite as a picture and reads an invite out of a picture (row 218 part B). The
module `renderer/team/renderer-team-qr.js` loads these two browser scripts the first time either is
needed (`scriptLoaderUtils.ensureScript`), never at startup.

Plan: `docs/plans/TEAM_EASY_JOIN_2026-12-06.md`, section "B. QR code and picture".

## No vendored file is edited

`qrcode.js` and `jsQR.js` are upstream's built files from the npm tarballs, copied byte for byte
(copy files, do not let an editor or `git` rewrite line endings; both use LF). The two `LICENSE-*` files
are upstream's licence texts. Jenny's drawing, test rasterizer and reader logic live in
`renderer/team/renderer-team-qr.js`. If a change ever needs an edit to a file here, stop and decide that
deliberately; do not patch in place.

## Files

| File | Upstream | Version | Licence | sha256 |
|---|---|---|---|---|
| `qrcode.js` | npm `qrcode-generator`, `dist/qrcode.js` (https://github.com/kazuhikoarase/qrcode-generator, Kazuhiko Arase) | 2.0.4 | MIT | `79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c` |
| `jsQR.js` | npm `jsqr`, `dist/jsQR.js` (https://github.com/cozmo/jsQR) | 1.4.0 | Apache-2.0 | `bc40c8a15196236b2314db0856f72ca0b49980cd5413b8c852a7349f5fee0859` |
| `LICENSE-qrcode-generator` | the MIT text with the copyright line from `qrcode.js`'s header (the npm package ships no licence file) | | MIT | |
| `LICENSE-jsQR` | upstream's `LICENSE` | | Apache-2.0 | |

Both scripts are UMD-style: a classic `<script>` sets the globals `qrcode` and `jsQR`; Node `require` returns them.
Credited in Settings > About ("Built with").

## Things the module relies on

- `qrcode.stringToBytesFuncs['UTF-8']` exists; the module selects it so an invite is encoded as UTF-8 (an invite is ASCII).
- jsQR reads round modules at some picture scales and not at others (measured in `tests/renderer-team-qr.test.js`), so the module checks the styled picture at three scales before offering it and reads a picture at several sizes.

## Re-sync recipe

1. Unpack the new npm tarballs somewhere outside the repository.
2. Copy `dist/qrcode.js` and `dist/jsQR.js` over these files byte for byte, and update the versions and hashes above.
3. Run `node scripts/run-node-tests-safe.js tests/renderer-team-qr.test.js`. The read test is the point: if the styled picture no longer reads back, the module offers the plain one and the test names which invite and scale changed.

// new-test-file: a new surface (the invite-as-picture module, renderer/team/renderer-team-qr.js).
const test = require('node:test');
const assert = require('node:assert/strict');

const qr = require('../renderer/team/renderer-team-qr.js');

qr.withLibraries({ qrcode: require('../vendor/qr/qrcode.js'), jsQR: require('../vendor/qr/jsQR.js') });

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// A realistic invite: the prefix plus base64url-like characters from a seeded generator.
function sampleInvite(length, prefix, seed) {
  let state = seed >>> 0;
  let out = prefix;
  while (out.length < length) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += ALPHABET[state >>> 26];
  }
  return out;
}

const INVITES = {
  190: sampleInvite(190, 'jteam1_', 7),
  512: sampleInvite(512, 'jteam2_', 11),
};

// Box-filter a picture down to a target width (a chat app's thumbnail).
function boxDownscale(picture, targetWidth) {
  const k = picture.width / targetWidth;
  const width = targetWidth;
  const height = Math.round(picture.height / k);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.floor(x * k);
      const x1 = Math.max(x0 + 1, Math.min(picture.width, Math.floor((x + 1) * k)));
      const y0 = Math.floor(y * k);
      const y1 = Math.max(y0 + 1, Math.min(picture.height, Math.floor((y + 1) * k)));
      const sum = [0, 0, 0];
      let count = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        for (let xx = x0; xx < x1; xx += 1) {
          const at = (yy * picture.width + xx) * 4;
          sum[0] += picture.data[at]; sum[1] += picture.data[at + 1]; sum[2] += picture.data[at + 2];
          count += 1;
        }
      }
      const out = (y * width + x) * 4;
      data[out] = sum[0] / count; data[out + 1] = sum[1] / count; data[out + 2] = sum[2] / count; data[out + 3] = 255;
    }
  }
  return { width, height, data };
}

function reads(styled, text, how) {
  const result = qr.inviteShapes(text, { styled });
  if (how === 'thumb') return qr.decodePixels(boxDownscale(qr.rasterize(result, 4), 240)) === text;
  return qr.decodePixels(qr.rasterize(result, how)) === text;
}

test('the styled picture reads back at 4, 3 and 2 px per module and as a 240 px thumbnail, or drawInvite falls back', () => {
  const rows = [];
  for (const length of [190, 512]) {
    const text = INVITES[length];
    const styledRead = {};
    for (const how of [4, 3, 2, 'thumb']) {
      const styled = reads(true, text, how);
      const plain = reads(false, text, how);
      styledRead[how] = styled;
      rows.push(`invite ${length} | ${how === 'thumb' ? '240px' : `${how}px/module`} | styled ${styled ? 'pass' : 'FAIL'} | plain ${plain ? 'pass' : 'FAIL'}`);
      // A thumbnail too small for the invite fails the plain code as well; that is the invite's size, not the style.
      if (how === 'thumb') assert.ok(styled || !plain, `the plain code reads the ${length}-character thumbnail that the styled one misses`);
    }
    // The owner's rule: when the styled picture does not read back at a size, the plain code is offered instead.
    const expected = styledRead[4] && styledRead[3] && styledRead[2];
    assert.equal(qr.drawInvite(text, { label: 'x' }).styled, expected, `drawInvite for the ${length}-character invite`);
  }
  console.log(['# QR read table (one decode, no retry)', ...rows.map((r) => `# ${r}`)].join(String.fromCharCode(10)));
});

test('drawInvite returns the styled picture for a typical 190-character invite', () => {
  const drawn = qr.drawInvite(INVITES[190], { label: 'The invite as a QR code' });
  assert.equal(drawn.styled, true);
  assert.match(drawn.svg, /^<svg /);
  assert.match(drawn.svg, /team-qr__svg--styled/);
});

test('drawInvite keeps the styled picture for typical invites of both sizes (the liquid look reads at every scale)', () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    assert.equal(qr.drawInvite(sampleInvite(190, 'jteam1_', seed * 977), { label: 'x' }).styled, true, `190 characters, seed ${seed}`);
  }
  assert.equal(qr.drawInvite(INVITES[512], { label: 'x' }).styled, true);
});

test('drawInvite falls back to the plain picture when the styled one does not read back', () => {
  const saved = qr.withLibraries({ qrcode: require('../vendor/qr/qrcode.js'), jsQR: () => null });
  try {
    const drawn = qr.drawInvite(INVITES[190], { label: 'x' });
    assert.equal(drawn.styled, false);
    assert.match(drawn.svg, /crispEdges/);
    assert.doesNotMatch(drawn.svg, /team-qr__svg--styled/);
  } finally {
    qr.withLibraries(saved);
  }
});

test('the shapes: styled uses error correction H with a centre mark and three rings; plain uses M and square modules', () => {
  const styled = qr.inviteShapes(INVITES[190], { styled: true });
  const plain = qr.inviteShapes(INVITES[190], { styled: false });
  assert.equal(styled.ec, 'H');
  assert.equal(plain.ec, 'M');
  assert.equal(styled.shapes[0].kind, 'paper');
  assert.equal(styled.shapes[0].fill, '#f6f3ec');
  assert.equal(plain.shapes[0].fill, '#ffffff');
  assert.equal(styled.shapes.filter((s) => s.kind === 'ring').length, 3);
  assert.equal(styled.shapes.filter((s) => s.kind === 'text').length, 1);
  assert.ok(styled.shapes.every((s) => s.kind !== 'circle' || s.r === 0.5));
  // The liquid look: bars join runs of dark neighbours, so a bar never sits over a finder or the centre mark.
  const bars = styled.shapes.filter((s) => s.kind === 'rect' && s.rx === 0);
  assert.ok(bars.length > 50);
  assert.ok(bars.every((s) => Math.min(s.w, s.h) < 1 && Math.max(s.w, s.h) >= 1));
  assert.equal(plain.shapes.filter((s) => s.kind === 'rect' && s.rx === 0 && (s.w !== 1 || s.h !== 1)).length, 0);
  assert.equal(plain.shapes.filter((s) => s.kind === 'circle' || s.kind === 'ring' || s.kind === 'text').length, 0);
  assert.ok(plain.shapes.filter((s) => s.kind === 'rect').every((s) => s.rx === 0 && s.w === 1 && s.h === 1));
  assert.equal(styled.size, (styled.version * 4 + 17) + 8);
  const mid = Math.floor((styled.size - 8) / 2) + 4;
  const nearCentre = styled.shapes.filter((s) => s.kind === 'circle' && Math.abs(s.cx - (mid + 0.5)) < 4 && Math.abs(s.cy - (mid + 0.5)) < 4);
  assert.equal(nearCentre.length, 0, 'no data module is drawn under the centre mark');
});

test('shapesToSvg escapes the label, sets explicit colours and the right shape rendering', () => {
  const result = qr.inviteShapes(INVITES[190], { styled: true });
  const svg = qr.shapesToSvg(result, { label: 'A "quoted" <label> & more' });
  assert.match(svg, /aria-label="A &quot;quoted&quot; &lt;label&gt; &amp; more"/);
  assert.match(svg, /class="team-qr__svg team-qr__svg--styled"/);
  assert.match(svg, new RegExp(`viewBox="0 0 ${result.size} ${result.size}"`));
  assert.match(svg, /role="img"/);
  assert.match(svg, /shape-rendering="geometricPrecision"/);
  const elements = svg.match(/<(rect|circle|text|path)\b[^>]*>/g);
  assert.ok(elements.length >= 5);
  assert.ok(elements.every((tag) => /fill="(#[0-9a-f]{6}|none)"/.test(tag)), 'every drawn element names its fill');
  assert.ok(!/currentColor|var\(/.test(svg));
  const ring = svg.match(/<rect\b[^>]*stroke=[^>]*>/);
  assert.match(ring[0], /stroke="#[0-9a-f]{6}"/);
  const plain = qr.shapesToSvg(qr.inviteShapes(INVITES[190], { styled: false }), { label: 'x' });
  assert.match(plain, /shape-rendering="crispEdges"/);
  assert.doesNotMatch(plain, /team-qr__svg--styled/);
});

test('the styled picture is a handful of elements, not thousands (dots, bars and squares share paths)', () => {
  const result = qr.inviteShapes(INVITES[190], { styled: true });
  const svg = qr.shapesToSvg(result, { label: 'x' });
  assert.ok(svg.length < 60 * 1024, `the styled SVG is ${svg.length} bytes`);
  const elements = svg.match(/<(?!\/)[a-z]+/g);
  assert.ok(elements.length <= 12, `${elements.length} elements`);
  const dots = svg.match(/<path d="([^"]*)" fill="none" stroke="#17161c" stroke-width="1" stroke-linecap="round"\/>/);
  assert.ok(dots, 'the dots are one round-capped path');
  assert.equal((dots[1].match(/h0/g) || []).length, result.shapes.filter((x) => x.kind === 'circle').length);
  assert.ok(/<path d="M[^"]*z" fill="#17161c"\/>/.test(svg), 'the bars are one filled path');
  assert.ok(!/NaN|undefined|\de-\d/.test(svg));
  const plain = qr.shapesToSvg(qr.inviteShapes(INVITES[190], { styled: false }), { label: 'x' });
  assert.equal((plain.match(/<path /g) || []).length, 1);
  assert.equal(plain.match(/<(?!\/)[a-z]+/g).length, 3);
});

test('an invite over 512 characters is refused', () => {
  assert.throws(() => qr.inviteShapes(`jteam1_${'a'.repeat(506)}`, { styled: true }), { name: 'RangeError', message: 'invite_too_long' });
  assert.doesNotThrow(() => qr.inviteShapes(INVITES[512], { styled: true }));
});

test('rasterize returns an opaque RGBA buffer of the right size', () => {
  const result = qr.inviteShapes(INVITES[190], { styled: false });
  const picture = qr.rasterize(result, 3);
  assert.equal(picture.width, result.size * 3);
  assert.equal(picture.height, result.size * 3);
  assert.equal(picture.data.length, picture.width * picture.height * 4);
  assert.ok(picture.data instanceof Uint8ClampedArray);
  assert.deepEqual(Array.from(picture.data.slice(0, 4)), [255, 255, 255, 255]);
});

function blobLike(size, type) { return { size, type }; }

// A plain picture of any text, straight from the encoder (the module itself refuses text over 512 characters).
function rawPicture(text) {
  const code = require('../vendor/qr/qrcode.js')(0, 'L');
  code.addData(text, 'Byte');
  code.make();
  const n = code.getModuleCount() + 8;
  const width = n * 4;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < width; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const r = Math.floor(y / 4) - 4;
      const c = Math.floor(x / 4) - 4;
      if (r >= 0 && c >= 0 && r < n - 8 && c < n - 8 && code.isDark(r, c)) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
    }
  }
  return { width, height: width, data };
}

test('readPicture refuses a picture over 10 MiB or of another type before decoding', async () => {
  const never = async () => { throw new Error('must not decode'); };
  assert.deepEqual(await qr.readPicture(blobLike(10 * 1024 * 1024 + 1, 'image/png'), { pixels: never }), { ok: false, reason: 'too_large' });
  assert.deepEqual(await qr.readPicture(blobLike(1000, 'application/pdf'), { pixels: never }), { ok: false, reason: 'not_image' });
  assert.deepEqual(await qr.readPicture(blobLike(1000, ''), { pixels: never }), { ok: false, reason: 'not_image' });
  assert.deepEqual(await qr.readPicture(null, { pixels: never }), { ok: false, reason: 'not_image' });
});

test('readPicture reads an invite, refuses other text, a blank picture and a failing decode, and never throws', async () => {
  const pictureOf = (text) => ({ pixels: async () => qr.rasterize(qr.inviteShapes(text, { styled: true }), 3) });
  const png = blobLike(2000, 'image/png');
  assert.deepEqual(await qr.readPicture(png, pictureOf(INVITES[190])), { ok: true, text: INVITES[190] });
  assert.deepEqual(await qr.readPicture(png, pictureOf('https://example.com/hello')), { ok: false, reason: 'not_invite' });
  assert.deepEqual(await qr.readPicture(png, { pixels: async () => rawPicture(`jteam1_${'a'.repeat(600)}`) }), { ok: false, reason: 'not_invite' });
  const blank = { width: 50, height: 50, data: new Uint8ClampedArray(50 * 50 * 4).fill(255) };
  assert.deepEqual(await qr.readPicture(png, { pixels: async () => blank }), { ok: false, reason: 'no_code' });
  assert.deepEqual(await qr.readPicture(png, { pixels: async () => { const e = new Error('big'); e.reason = 'too_large'; throw e; } }), { ok: false, reason: 'too_large' });
  assert.deepEqual(await qr.readPicture(png, { pixels: async () => { throw new Error('boom'); } }), { ok: false, reason: 'not_image' });
});

test('readPicture finds a styled code at a scale the decoder misses once, by trying smaller sizes', async () => {
  const png = blobLike(2000, 'image/png');
  for (const length of [190, 512]) {
    for (const px of [4, 8]) {
      const picture = qr.rasterize(qr.inviteShapes(INVITES[length], { styled: true }), px);
      assert.deepEqual(await qr.readPicture(png, { pixels: async () => picture }), { ok: true, text: INVITES[length] }, `${length} at ${px} px per module`);
    }
  }
});

test('ensure loads both libraries as globals while Monaco\'s AMD define is present, then restores define.amd', async () => {
  const previous = { loader: globalThis.scriptLoaderUtils, define: globalThis.define, qrcode: globalThis.qrcode, jsQR: globalThis.jsQR };
  const saved = qr.withLibraries(null);
  const amd = { jQuery: true };
  let anonymousDefines = 0;
  const define = function fakeDefine() { anonymousDefines += 1; };
  define.amd = amd;
  const seen = [];
  globalThis.define = define;
  delete globalThis.qrcode;
  delete globalThis.jsQR;
  // Stands in for a classic <script>: the UMD wrappers read the global define, as they do in the page.
  globalThis.scriptLoaderUtils = {
    ensureScript: async ({ src, isReady }) => {
      seen.push(globalThis.define.amd);
      if (globalThis.define.amd) { anonymousDefines += 1; return false; }
      if (src.endsWith('qrcode.js')) globalThis.qrcode = require('../vendor/qr/qrcode.js');
      if (src.endsWith('jsQR.js')) globalThis.jsQR = require('../vendor/qr/jsQR.js');
      return isReady();
    },
  };
  try {
    assert.equal(await qr.ensure(), true);
    assert.deepEqual(seen, [undefined, undefined]);
    assert.equal(anonymousDefines, 0);
    assert.equal(globalThis.define.amd, amd);
  } finally {
    for (const [key, value] of Object.entries({ scriptLoaderUtils: previous.loader, define: previous.define, qrcode: previous.qrcode, jsQR: previous.jsQR })) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
    qr.withLibraries(saved);
  }
});

test('ensure restores define.amd when a library fails to load', async () => {
  const previous = { loader: globalThis.scriptLoaderUtils, define: globalThis.define };
  const saved = qr.withLibraries(null);
  const amd = {};
  const define = function fakeDefine() {};
  define.amd = amd;
  globalThis.define = define;
  globalThis.scriptLoaderUtils = { ensureScript: async () => { throw new Error('offline'); } };
  try {
    assert.equal(await qr.ensure(), false);
    assert.equal(globalThis.define.amd, amd);
  } finally {
    for (const [key, value] of Object.entries({ scriptLoaderUtils: previous.loader, define: previous.define })) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
    qr.withLibraries(saved);
  }
});

test('ensure resolves false when the script loader is not there', async () => {
  const previous = globalThis.scriptLoaderUtils;
  const saved = qr.withLibraries(null);
  delete globalThis.scriptLoaderUtils;
  try {
    assert.equal(await qr.ensure(), false);
  } finally {
    if (previous) globalThis.scriptLoaderUtils = previous;
    qr.withLibraries(saved);
  }
});

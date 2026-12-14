/* A team invite as a picture, and an invite read back out of one (row 218 part B; owner pick D2 A, 2026-12-06).
 * Draws the invite in Jenny's own style (round modules, rounded finders, a "J" in the middle) with a plain square
 * fallback, makes a PNG of it, and reads a picture someone sends. Two vendored libraries do the coding and decoding
 * (vendor/qr/, loaded on first use): the shapes, SVG and test rasterizer are ours. The picture is dark on light in
 * every theme, so each element names its own colours. drawInvite reads its styled picture back before offering it
 * and falls back to the plain one when the read fails. A picture handed to readPicture is untrusted: size and type
 * are checked before decoding, and the text found is only a candidate invite (the main process validates it). */
(function (root, factory) {
  const api = factory(root);
  root.jennyTeamQr = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  const MAX_INVITE_CHARS = 512;
  const MAX_BYTES = 10 * 1024 * 1024;
  const MAX_SIDE = 8192;
  const READ_SIDE = 1000;
  const READ_BUDGET_MS = 1500; // a picture with no code gives up after this, so a busy photo cannot freeze the page
  const TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'];
  const INK = '#17161c';
  const PAPER = '#f6f3ec';
  const EYE = '#2f6f8f';
  const QUIET = 4;
  const BAR = 0.7;
  let libs = null;

  function withLibraries(next) {
    const before = libs;
    libs = next && next.qrcode && next.jsQR ? { qrcode: next.qrcode, jsQR: next.jsQR } : null;
    if (libs && libs.qrcode.stringToBytesFuncs) libs.qrcode.stringToBytes = libs.qrcode.stringToBytesFuncs['UTF-8'];
    return before;
  }

  function inviteShapes(text, options) {
    const styled = Boolean(options && options.styled);
    const value = String(text);
    if (value.length > MAX_INVITE_CHARS) throw new RangeError('invite_too_long');
    if (!libs) throw new Error('qr_libraries_missing');
    const ec = styled ? 'H' : 'M';
    const code = libs.qrcode(0, ec);
    try {
      code.addData(value, 'Byte');
      code.make();
    } catch (error) {
      throw new RangeError('invite_too_long', { cause: error });
    }
    const n = code.getModuleCount();
    const size = n + QUIET * 2;
    const mid = Math.floor(n / 2);
    const shapes = [{ kind: 'paper', w: size, h: size, rx: styled ? 3 : 0, fill: styled ? PAPER : '#ffffff' }];
    const inFinder = (r, c) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
    const inMark = (r, c) => Math.abs(r - mid) <= 4 && Math.abs(c - mid) <= 4;
    const dark = styled ? INK : '#000000';
    const on = (r, c) => r >= 0 && c >= 0 && r < n && c < n && code.isDark(r, c) && !(styled && (inFinder(r, c) || inMark(r, c)));
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c < n; c += 1) {
        if (!on(r, c)) continue;
        shapes.push(styled
          ? { kind: 'circle', cx: c + QUIET + 0.5, cy: r + QUIET + 0.5, r: 0.5, fill: dark }
          : { kind: 'rect', x: c + QUIET, y: r + QUIET, w: 1, h: 1, rx: 0, fill: dark });
      }
    }
    // The "liquid" look: a bar joins each run of dark neighbours, across and down, so the binarizer gets ink between dots.
    for (let line = 0; styled && line < n; line += 1) {
      [false, true].forEach((down) => {
        for (let from = 0; from < n; from += 1) {
          let to = from;
          while (on(down ? to + 1 : line, down ? line : to + 1) && on(down ? from : line, down ? line : from)) to += 1;
          if (to > from) {
            const a = from + QUIET + 0.5;
            const b = line + QUIET + 0.5 - BAR / 2;
            shapes.push(down ? { kind: 'rect', x: b, y: a, w: BAR, h: to - from, rx: 0, fill: dark } : { kind: 'rect', x: a, y: b, w: to - from, h: BAR, rx: 0, fill: dark });
          }
          from = to;
        }
      });
    }
    if (styled) {
      [[0, 0], [0, n - 7], [n - 7, 0]].forEach(([r, c]) => {
        const x = c + QUIET;
        const y = r + QUIET;
        shapes.push({ kind: 'ring', x: x + 0.5, y: y + 0.5, w: 6, h: 6, rx: 1.8, stroke: INK, width: 1 });
        shapes.push({ kind: 'rect', x: x + 2, y: y + 2, w: 3, h: 3, rx: 0.9, fill: EYE });
      });
      const m = mid + QUIET + 0.5;
      shapes.push({ kind: 'rect', x: m - 4, y: m - 4, w: 8, h: 8, rx: 2.2, fill: INK });
      shapes.push({ kind: 'text', x: m, y: m + 2.1, text: 'J', size: 6, fill: PAPER });
    }
    return { size, ec, version: (n - 17) / 4, styled, shapes };
  }

  const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (value) => String(value).replace(/[&<>"']/g, (ch) => ENTITIES[ch]);
  const num = (value) => String(Math.round(value * 1000) / 1000);

  function shapeMarkup(s) {
    const box = (x, y, w, h, rx) => `x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" rx="${num(rx)}"`;
    if (s.kind === 'paper') return `<rect ${box(0, 0, s.w, s.h, s.rx)} fill="${esc(s.fill)}"/>`;
    if (s.kind === 'rect') return `<rect ${box(s.x, s.y, s.w, s.h, s.rx)} fill="${esc(s.fill)}"/>`;
    if (s.kind === 'ring') return `<rect ${box(s.x, s.y, s.w, s.h, s.rx)} fill="none" stroke="${esc(s.stroke)}" stroke-width="${num(s.width)}"/>`;
    return `<text x="${num(s.x)}" y="${num(s.y)}" font-size="${num(s.size)}" text-anchor="middle" font-family="Georgia, serif" font-weight="600" fill="${esc(s.fill)}">${esc(s.text)}</text>`;
  }

  // Short number: at most 3 decimals, no trailing zeros, no leading zero (".5").
  const short = (value) => num(value).replace(/^(-?)0\./, '$1.');

  // One path per kind of mark: a dot is a zero-length stroke with round caps (half the bytes of two arcs), a
  // plain-cornered rect a closed square. Each subpath starts with a move relative to the last one.
  function marks(shapes) {
    const groups = new Map();
    shapes.forEach((s) => {
      const dot = s.kind === 'circle';
      if (!dot && !(s.kind === 'rect' && s.rx === 0)) return;
      const key = [dot ? 'dot' : 'box', s.fill, dot ? s.r : ''].join('|');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(dot ? [s.cx, s.cy, 'h0'] : [s.x, s.y, `h${short(s.w)}v${short(s.h)}h${short(-s.w)}z`]);
    });
    const parts = [];
    groups.forEach((list, key) => {
      const [kind, fill, r] = key.split('|');
      let px = 0;
      let py = 0;
      const d = list.map(([x, y, tail], i) => {
        const dx = Number(num(x - px));
        const dy = Number(num(y - py));
        px += dx;
        py += dy;
        return `${i ? 'm' : 'M'}${short(i ? dx : px)} ${short(i ? dy : py)}${tail}`;
      }).join('');
      parts.push(kind === 'dot'
        ? `<path d="${d}" fill="none" stroke="${esc(fill)}" stroke-width="${short(r * 2)}" stroke-linecap="round"/>`
        : `<path d="${d}" fill="${esc(fill)}"/>`);
    });
    return parts.join('');
  }

  function shapesToSvg(result, options) {
    const label = options && options.label ? options.label : '';
    const klass = `team-qr__svg${result.styled ? ' team-qr__svg--styled' : ''}`;
    const rendering = result.styled ? 'geometricPrecision' : 'crispEdges';
    return `<svg xmlns="http://www.w3.org/2000/svg" class="${klass}" viewBox="0 0 ${num(result.size)} ${num(result.size)}" role="img"`
      + ` aria-label="${esc(label)}" shape-rendering="${rendering}">${shapeMarkup(result.shapes[0])}${marks(result.shapes)}${result.shapes.slice(1).filter((s) => s.kind !== 'circle' && !(s.kind === 'rect' && s.rx === 0)).map(shapeMarkup).join('')}</svg>`;
  }

  function inRound(px, py, x, y, w, h, r) {
    if (px < x || py < y || px > x + w || py > y + h) return false;
    const dx = px - Math.min(Math.max(px, x + r), x + w - r);
    const dy = py - Math.min(Math.max(py, y + r), y + h - r);
    return dx * dx + dy * dy <= r * r;
  }

  // Bounds and a point test for each shape that draws; text draws as nothing (the worst case for a reader).
  function area(s) {
    if (s.kind === 'paper') return { b: [0, 0, s.w, s.h], hit: (x, y) => inRound(x, y, 0, 0, s.w, s.h, s.rx), color: s.fill };
    if (s.kind === 'circle') return { b: [s.cx - s.r, s.cy - s.r, s.cx + s.r, s.cy + s.r], hit: (x, y) => (x - s.cx) ** 2 + (y - s.cy) ** 2 <= s.r * s.r, color: s.fill };
    if (s.kind === 'rect') return { b: [s.x, s.y, s.x + s.w, s.y + s.h], hit: (x, y) => inRound(x, y, s.x, s.y, s.w, s.h, s.rx), color: s.fill };
    if (s.kind !== 'ring') return null;
    const h = s.width / 2;
    return {
      b: [s.x - h, s.y - h, s.x + s.w + h, s.y + s.h + h],
      hit: (x, y) => inRound(x, y, s.x - h, s.y - h, s.w + s.width, s.h + s.width, s.rx + h)
        && !inRound(x, y, s.x + h, s.y + h, s.w - s.width, s.h - s.width, Math.max(0, s.rx - h)),
      color: s.stroke,
    };
  }

  // Reference rasterizer: 4x4 samples per pixel, opaque white behind the paper.
  function rasterize(result, pxPerModule) {
    const SS = 4;
    const ppm = Math.max(1, Math.round(pxPerModule));
    const width = result.size * ppm;
    const hi = width * SS;
    const k = ppm * SS;
    const buf = new Uint32Array(hi * hi).fill(0xffffff);
    result.shapes.forEach((shape) => {
      const a = area(shape);
      if (!a) return;
      const rgb = parseInt(String(a.color).slice(1), 16);
      const x0 = Math.max(0, Math.floor(a.b[0] * k));
      const x1 = Math.min(hi, Math.ceil(a.b[2] * k));
      for (let j = Math.max(0, Math.floor(a.b[1] * k)); j < Math.min(hi, Math.ceil(a.b[3] * k)); j += 1) {
        for (let i = x0; i < x1; i += 1) {
          if (a.hit((i + 0.5) / k, (j + 0.5) / k)) buf[j * hi + i] = rgb;
        }
      }
    });
    const data = new Uint8ClampedArray(width * width * 4);
    for (let y = 0; y < width; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let j = 0; j < SS; j += 1) {
          for (let i = 0; i < SS; i += 1) {
            const v = buf[(y * SS + j) * hi + x * SS + i];
            r += v >> 16; g += (v >> 8) & 255; b += v & 255;
          }
        }
        const at = (y * width + x) * 4;
        data[at] = r / (SS * SS); data[at + 1] = g / (SS * SS); data[at + 2] = b / (SS * SS); data[at + 3] = 255;
      }
    }
    return { width, height: width, data };
  }

  function decodePixels(picture, inversionAttempts = 'attemptBoth') {
    try {
      const found = libs.jsQR(picture.data, picture.width, picture.height, { inversionAttempts });
      return found ? found.data : null;
    } catch (_error) {
      return null;
    }
  }

  // jsQR reads round modules at some picture scales and not at others, so the styled picture must read at all three.
  function drawInvite(text, options) {
    const styled = inviteShapes(text, { styled: true });
    if ([2, 3, 4].every((px) => decodePixels(rasterize(styled, px)) === String(text))) return { svg: shapesToSvg(styled, options), styled: true };
    return { svg: shapesToSvg(inviteShapes(text, { styled: false }), options), styled: false };
  }

  // Half the size, each pixel the mean of four.
  function halve(picture) {
    const width = picture.width >> 1;
    const height = picture.height >> 1;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        for (let ch = 0; ch < 3; ch += 1) {
          const at = (2 * y * picture.width + 2 * x) * 4 + ch;
          const row = picture.width * 4;
          data[(y * width + x) * 4 + ch] = (picture.data[at] + picture.data[at + 4] + picture.data[at + row] + picture.data[at + row + 4]) / 4;
        }
        data[(y * width + x) * 4 + 3] = 255;
      }
    }
    return { width, height, data };
  }

  // The same picture at full size, then halved while at least 150 px remain: a reader misses round modules at some scales.
  // An invite picture is dark ink on light paper, so no inverted pass; the page gets a turn between passes, and a picture
  // with no code stops after READ_BUDGET_MS.
  async function decodeAtScales(picture) {
    const until = Date.now() + READ_BUDGET_MS;
    let current = picture;
    for (;;) {
      const text = decodePixels(current, 'dontInvert');
      if (text !== null || Math.min(current.width, current.height) < 300 || Date.now() > until) return text;
      await new Promise((resolve) => setTimeout(resolve, 0));
      current = halve(current);
    }
  }

  // Once an editor has opened, Monaco's loader owns window.define with define.amd, and both libraries' UMD wrappers
  // then call an anonymous define instead of setting their globals: the second one throws and jsQR is never set. The
  // marker is hidden for these two loads only (Monaco's own modules still call define), as the docx loader does.
  function ensure() {
    if (libs) return Promise.resolve(true);
    const loader = root.scriptLoaderUtils;
    if (!loader || typeof loader.ensureScript !== 'function') return Promise.resolve(false);
    const define = typeof root.define === 'function' ? root.define : null;
    const amd = define ? define.amd : undefined;
    if (amd) define.amd = undefined;
    const restore = () => { if (amd && define.amd === undefined) define.amd = amd; };
    return Promise.all([
      loader.ensureScript({ src: 'vendor/qr/qrcode.js', isReady: () => typeof root.qrcode === 'function' }),
      loader.ensureScript({ src: 'vendor/qr/jsQR.js', isReady: () => typeof root.jsQR === 'function' }),
    ]).then(([encoder, decoder]) => {
      restore();
      if (!encoder || !decoder) return false;
      withLibraries({ qrcode: root.qrcode, jsQR: root.jsQR });
      return true;
    }).catch(() => { restore(); return false; });
  }

  function toPngBlob(svgMarkup, sizePx) {
    const side = Math.max(64, Math.min(4096, Math.round(Number(sizePx)) || 640));
    const sized = String(svgMarkup).replace('<svg ', `<svg width="${side}" height="${side}" `);
    return new Promise((resolve, reject) => {
      const image = new root.Image();
      image.onload = () => {
        try {
          const canvas = root.document.createElement('canvas');
          canvas.width = side;
          canvas.height = side;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, side, side);
          ctx.drawImage(image, 0, 0, side, side);
          canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('png_failed'))), 'image/png');
        } catch (error) {
          reject(error);
        }
      };
      image.onerror = () => reject(new Error('svg_failed'));
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sized)}`;
    });
  }

  function refuse(reason) {
    const error = new Error(reason);
    error.reason = reason;
    return error;
  }

  // Decode the picture, refuse an oversize one, and read at most READ_SIDE px on the long side.
  async function readPixels(blob) {
    let bitmap;
    try {
      bitmap = await root.createImageBitmap(blob);
    } catch (_error) {
      throw refuse('not_image');
    }
    try {
      if (!bitmap.width || !bitmap.height) throw refuse('not_image');
      if (bitmap.width > MAX_SIDE || bitmap.height > MAX_SIDE) throw refuse('too_large');
      const scale = Math.min(1, READ_SIDE / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = root.document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap, 0, 0, w, h);
      return ctx.getImageData(0, 0, w, h);
    } finally {
      if (typeof bitmap.close === 'function') bitmap.close();
    }
  }

  // `hooks.pixels` replaces the decode step (a test seam).
  async function readPicture(blob, hooks) {
    try {
      if (!blob || !(blob.size >= 0)) return { ok: false, reason: 'not_image' };
      if (blob.size > MAX_BYTES) return { ok: false, reason: 'too_large' };
      if (!TYPES.includes(blob.type)) return { ok: false, reason: 'not_image' };
      const read = hooks && typeof hooks.pixels === 'function' ? hooks.pixels : readPixels;
      const text = await decodeAtScales(await read(blob));
      if (text === null) return { ok: false, reason: 'no_code' };
      const invite = text.trim();
      if (invite.length > MAX_INVITE_CHARS || !/^jteam[12]_/.test(invite)) return { ok: false, reason: 'not_invite' };
      return { ok: true, text: invite };
    } catch (error) {
      return { ok: false, reason: error && error.reason === 'too_large' ? 'too_large' : 'not_image' };
    }
  }

  return { MAX_INVITE_CHARS, inviteShapes, shapesToSvg, rasterize, decodePixels, drawInvite, ensure, toPngBlob, readPicture, withLibraries };
});

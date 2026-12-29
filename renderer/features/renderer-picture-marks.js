/* renderer/features/renderer-picture-marks.js: the marks a person puts on a picture before it is sent (row 279).
 * Geometry, painting and export only; the editor owns the DOM. A mark is { type, a: [x, y], b: [x, y], text? } in picture
 * pixels; `text` has no `b`. A cover is painted solid, on whole pixels rounded outward, so no edge keeps a trace of what
 * is under it. The export is a new picture: nothing of a covered or cropped part is in it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererPictureMarks = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TYPES = Object.freeze(['crop', 'cover', 'arrow', 'box', 'text']);
  const MARK_COLOUR = '#ff3b3b';
  const EDGE_COLOUR = '#ffffff';
  const MIN_SIZE = 8;
  const MAX_TEXT = 80;
  const JPEG_QUALITIES = [0.92, 0.8, 0.6]; // the next one only when the file passes the size limit
  const MAX_BYTES = 10_000_000; // services/attachment-asset-store.js MAX_IMAGE_SIZE_BYTES

  const clone = (marks) => (Array.isArray(marks) ? marks : []).map((mark) => ({ ...mark, a: [...mark.a], ...(mark.b ? { b: [...mark.b] } : {}) }));
  const clamp = (value, max) => Math.max(0, Math.min(max, value));
  // Strokes and words keep their look on a large capture.
  const unit = (size) => Math.max(1, Math.max(size.width, size.height) / 1280);

  function rect(mark) {
    if (!mark.b) return { x: mark.a[0], y: mark.a[1], width: 0, height: 0 };
    return { x: Math.min(mark.a[0], mark.b[0]), y: Math.min(mark.a[1], mark.b[1]), width: Math.abs(mark.b[0] - mark.a[0]), height: Math.abs(mark.b[1] - mark.a[1]) };
  }

  function wholePixels(mark, size) {
    const box = rect(mark);
    const x = clamp(Math.floor(box.x), size.width); const y = clamp(Math.floor(box.y), size.height);
    return { x, y, width: clamp(Math.ceil(box.x + box.width), size.width) - x, height: clamp(Math.ceil(box.y + box.height), size.height) - y };
  }

  function bounds(mark, size) {
    if (mark.type !== 'text') return rect(mark);
    const u = unit(size);
    return { x: mark.a[0], y: mark.a[1] - 30 * u, width: Math.max(1, String(mark.text || '').length) * 17 * u, height: 38 * u };
  }

  // Too small to be meant: a click, not a drag. An arrow counts by its length, and a cover by its longer side: a thin one
  // over a line of small text is meant.
  function isMeant(mark, size) {
    if (mark.type === 'text') return Boolean(String(mark.text || '').trim());
    const box = rect(mark); const least = MIN_SIZE * unit(size);
    if (mark.type === 'arrow') return Math.hypot(box.width, box.height) >= least;
    if (mark.type === 'cover') return Math.max(box.width, box.height) >= least && Math.min(box.width, box.height) >= 1;
    return box.width >= least && box.height >= least;
  }

  function hit(marks, point, size) {
    const slack = 6 * unit(size);
    for (let index = marks.length - 1; index >= 0; index -= 1) {
      const box = bounds(marks[index], size);
      if (marks[index].type !== 'crop' && point[0] >= box.x - slack && point[0] <= box.x + box.width + slack
        && point[1] >= box.y - slack && point[1] <= box.y + box.height + slack) return index;
    }
    return -1;
  }

  function move(mark, dx, dy, size) {
    const box = rect(mark);
    const x = clamp(box.x + dx, size.width - box.width) - box.x; const y = clamp(box.y + dy, size.height - box.height) - box.y;
    return { ...mark, a: [mark.a[0] + x, mark.a[1] + y], ...(mark.b ? { b: [mark.b[0] + x, mark.b[1] + y] } : {}) };
  }

  function resize(mark, dx, dy, size) {
    if (!mark.b) return mark;
    const next = { ...mark, b: [clamp(mark.b[0] + dx, size.width), clamp(mark.b[1] + dy, size.height)] };
    return isMeant(next, size) ? next : mark;
  }

  // A mark in the middle, for the keyboard.
  function middle(type, size) {
    const w = size.width; const h = size.height;
    if (type === 'crop') return { type, a: [Math.round(w * 0.1), Math.round(h * 0.1)], b: [Math.round(w * 0.9), Math.round(h * 0.9)] };
    return { type, a: [Math.round(w * 0.4), Math.round(h * 0.45)], b: [Math.round(w * 0.6), Math.round(h * 0.55)] };
  }

  // There is one crop: a new one takes the old one's place.
  const add = (marks, mark) => [...(mark.type === 'crop' ? marks.filter((entry) => entry.type !== 'crop') : marks), mark];

  function strokeArrow(ctx, mark, u) {
    const [ax, ay] = mark.a; const [bx, by] = mark.b;
    const angle = Math.atan2(by - ay, bx - ax); const head = 26 * u;
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
    for (const turn of [2.6, -2.6]) { ctx.moveTo(bx, by); ctx.lineTo(bx + head * Math.cos(angle + turn), by + head * Math.sin(angle + turn)); }
    ctx.stroke();
  }

  function paintMark(ctx, mark, size) {
    const u = unit(size);
    if (mark.type === 'cover') {
      const box = wholePixels(mark, size);
      ctx.fillStyle = '#000000';
      ctx.fillRect(box.x, box.y, box.width, box.height);
      return;
    }
    ctx.lineJoin = ctx.lineCap = 'round';
    if (mark.type === 'text') {
      ctx.font = `600 ${32 * u}px system-ui, sans-serif`;
      ctx.lineWidth = 7 * u; ctx.strokeStyle = EDGE_COLOUR; ctx.strokeText(mark.text, mark.a[0], mark.a[1]);
      ctx.fillStyle = MARK_COLOUR; ctx.fillText(mark.text, mark.a[0], mark.a[1]);
      return;
    }
    const box = rect(mark);
    for (const [colour, width] of [[EDGE_COLOUR, 9], [MARK_COLOUR, 5]]) {
      ctx.strokeStyle = colour; ctx.lineWidth = width * u;
      if (mark.type === 'arrow') strokeArrow(ctx, mark, u);
      else ctx.strokeRect(box.x, box.y, box.width, box.height);
    }
  }

  const cropOf = (marks, size) => {
    const crop = marks.find((mark) => mark.type === 'crop');
    return crop ? wholePixels(crop, size) : { x: 0, y: 0, width: size.width, height: size.height };
  };

  /* The editor's view: the picture, the marks, what the crop drops dimmed, and the selected mark outlined. */
  function paintEditor(ctx, picture, size, marks, selected = -1) {
    const u = unit(size);
    ctx.clearRect(0, 0, size.width, size.height);
    ctx.drawImage(picture, 0, 0);
    marks.filter((mark) => mark.type !== 'crop').forEach((mark) => paintMark(ctx, mark, size));
    if (marks.some((mark) => mark.type === 'crop')) {
      const box = cropOf(marks, size);
      ctx.fillStyle = 'rgba(14, 16, 20, 0.72)';
      ctx.fillRect(0, 0, size.width, box.y);
      ctx.fillRect(0, box.y + box.height, size.width, size.height - box.y - box.height);
      ctx.fillRect(0, box.y, box.x, box.height);
      ctx.fillRect(box.x + box.width, box.y, size.width - box.x - box.width, box.height);
      ctx.strokeStyle = EDGE_COLOUR; ctx.lineWidth = 2 * u; ctx.strokeRect(box.x, box.y, box.width, box.height);
    }
    if (marks[selected]) {
      const box = bounds(marks[selected], size); const gap = 8 * u;
      ctx.strokeStyle = '#9bcaff'; ctx.lineWidth = 2 * u; ctx.strokeRect(box.x - gap, box.y - gap, box.width + 2 * gap, box.height + 2 * gap);
    }
  }

  // At once: toBlob and convertToBlob wait for an idle page, up to 6.8 s when measured.
  // Null when the file would pass the size limit.
  function encode(canvas, type, quality, maxBytes) {
    const [head, body] = canvas.toDataURL(type, quality).split(',');
    if (!body || !head.startsWith(`data:${type};`)) throw new Error('The picture could not be written.');
    if (body.length * 0.75 - 2 > maxBytes) return null;
    const letters = atob(body); const bytes = new Uint8Array(letters.length);
    for (let at = 0; at < letters.length; at += 1) bytes[at] = letters.charCodeAt(at); // Uint8Array.from takes 50 times as long
    return bytes;
  }

  /* The picture that is sent: a JPEG stays one; anything else is a PNG, or a JPEG when the PNG passes the size limit. */
  function exportPicture({ picture, size, marks, mimeType, createCanvas, maxBytes = MAX_BYTES }) {
    const box = cropOf(marks, size);
    const canvas = createCanvas();
    canvas.width = box.width; canvas.height = box.height;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('The picture could not be drawn.');
      const draw = (opaque) => {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, box.width, box.height);
        if (opaque) { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, box.width, box.height); }
        ctx.setTransform(1, 0, 0, 1, -box.x, -box.y);
        ctx.drawImage(picture, 0, 0);
        marks.filter((mark) => mark.type !== 'crop').forEach((mark) => paintMark(ctx, mark, size));
      };
      if (mimeType !== 'image/jpeg') {
        draw(false);
        const bytes = encode(canvas, 'image/png', undefined, maxBytes);
        if (bytes) return { bytes, mimeType: 'image/png' };
      }
      draw(true);
      for (const quality of JPEG_QUALITIES) {
        const bytes = encode(canvas, 'image/jpeg', quality, maxBytes);
        if (bytes) return { bytes, mimeType: 'image/jpeg' };
      }
      throw new Error('The picture is too large to save.');
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  return { TYPES, MAX_TEXT, add, clone, cropOf, exportPicture, hit, isMeant, middle, move, paintEditor, resize, unit };
});

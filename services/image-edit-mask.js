'use strict';

// Row 267: area-only edits. A region (validated by image-edit-reference.js) becomes two masks at
// the edit size: `area`, the pixels sd.cpp may repaint (`--mask`, white = change), and `alpha`,
// the weight of the render when it is laid back over the original. Inside the region alpha is
// 255; it falls to 0 over a feather band; past the band the original pixels are kept unchanged,
// whatever the model did there.

function outline(region) {
  if (region.kind === 'freehand') return [...region.points, region.points[0]];
  const [[x1, y1], [x2, y2]] = region.points;
  if (region.kind === 'box') return [[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]];
  return Array.from({ length: 129 }, (_, index) => {
    const angle = index * Math.PI / 64;
    return [(x1 + x2) / 2 + (x2 - x1) / 2 * Math.cos(angle), (y1 + y2) / 2 + (y2 - y1) / 2 * Math.sin(angle)];
  });
}

// Even-odd fill of the closed outline, sampled at pixel centres.
function fillRegion(region, width, height) {
  const points = outline(region);
  const filled = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const cy = y + 0.5;
    const crossings = [];
    for (let index = 1; index < points.length; index++) {
      const [ax, ay] = points[index - 1]; const [bx, by] = points[index];
      if ((ay <= cy) !== (by <= cy)) crossings.push(ax + (cy - ay) * (bx - ax) / (by - ay));
    }
    crossings.sort((a, b) => a - b);
    for (let index = 0; index + 1 < crossings.length; index += 2) {
      const from = Math.max(0, Math.ceil(crossings[index] - 0.5));
      const to = Math.min(width - 1, Math.floor(crossings[index + 1] - 0.5));
      if (to >= from) filled.fill(255, y * width + from, y * width + to + 1);
    }
  }
  return filled;
}

// One running-sum pass along every row (horizontal) or column of a w x h mask, window 2r+1.
// `clamp` repeats the border sample past the edge (blur: a region at the border stays fully
// edited); otherwise past the edge counts as empty (grow).
function boxPass(source, width, height, radius, horizontal, finish, clamp) {
  const out = new Uint8Array(source.length);
  const outer = horizontal ? height : width; const inner = horizontal ? width : height;
  const step = horizontal ? 1 : width; const lineStep = horizontal ? width : 1;
  for (let a = 0; a < outer; a++) {
    const base = a * lineStep; const first = source[base]; const last = source[base + (inner - 1) * step];
    let sum = 0;
    for (let b = -radius; b <= radius; b++) {
      sum += b < 0 ? (clamp ? first : 0) : b < inner ? source[base + b * step] : (clamp ? last : 0);
    }
    for (let b = 0; b < inner; b++) {
      out[base + b * step] = finish(sum);
      const add = b + radius + 1; const drop = b - radius;
      sum += (add < inner ? source[base + add * step] : (clamp ? last : 0))
        - (drop >= 0 ? source[base + drop * step] : (clamp ? first : 0));
    }
  }
  return out;
}

// Square max filter (grow by `radius`) and box blur, each as two one-dimensional passes.
function grow(mask, width, height, radius) {
  const any = (sum) => (sum ? 255 : 0);
  return boxPass(boxPass(mask, width, height, radius, true, any, false), width, height, radius, false, any, false);
}
function blur(mask, width, height, radius) {
  const mean = (sum) => Math.round(sum / (2 * radius + 1));
  return boxPass(boxPass(mask, width, height, radius, true, mean, true), width, height, radius, false, mean, true);
}

// alpha: the region grown by `half`, blurred by `half`, so it is 255 everywhere in the region and
// reaches 0 two `half` outside it. The repaint mask is every pixel where alpha is above 0 (the
// blur keeps a single set pixel above 0 for windows up to 2 * 127 + 1, far past the edit sizes).
function featherMask(region, width, height) {
  const half = Math.max(1, Math.ceil(Math.min(width, height) / 200));
  return { alpha: blur(grow(fillRegion(region, width, height), width, height, half), width, height, half), band: 2 * half };
}

// sd.cpp mask: opaque white where the model may repaint, opaque black elsewhere. White and black
// are the same bytes in RGBA and BGRA order.
function maskPng(alpha, width, height, nativeImage) {
  const bitmap = Buffer.alloc(width * height * 4);
  for (let index = 0; index < alpha.length; index++) {
    const value = alpha[index] ? 255 : 0;
    bitmap[index * 4] = value; bitmap[index * 4 + 1] = value; bitmap[index * 4 + 2] = value; bitmap[index * 4 + 3] = 255;
  }
  return nativeImage.createFromBitmap(bitmap, { width, height }).toPNG();
}

// Weighted mix of two same-size bitmaps (same channel order); alpha 0 keeps the original bytes.
function composite(original, edited, alpha) {
  const out = Buffer.from(original);
  for (let index = 0; index < alpha.length; index++) {
    const weight = alpha[index];
    if (weight === 0) continue;
    for (let channel = 0; channel < 4; channel++) {
      const at = index * 4 + channel;
      out[at] = weight === 255 ? edited[at] : Math.round((edited[at] * weight + original[at] * (255 - weight)) / 255);
    }
  }
  return out;
}

// The pieces an area-only edit needs for one source picture (already at the edit size).
function maskedEdit(image, region, nativeImage) {
  const { width, height } = image.getSize();
  const original = image.toBitmap();
  if (original.length !== width * height * 4) throw new Error('image_edit_source_invalid');
  const { alpha } = featherMask(region, width, height);
  return {
    png: maskPng(alpha, width, height, nativeImage),
    // Lays the render over the original; throws when the render is not the edit size.
    apply(editedPng) {
      const edited = nativeImage.createFromBuffer(editedPng);
      const size = edited.getSize();
      const bitmap = edited.toBitmap();
      if (edited.isEmpty() || size.width !== width || size.height !== height || bitmap.length !== original.length) {
        throw new Error('image_output_invalid');
      }
      return nativeImage.createFromBitmap(composite(original, bitmap, alpha), { width, height }).toPNG();
    },
  };
}

module.exports = { fillRegion, featherMask, composite, maskedEdit };

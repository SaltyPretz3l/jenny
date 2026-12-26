'use strict';

const { readPngStructure } = require('./backend/png-validator');
const modelSets = require('./image-model-sets');
const path = require('node:path');
const { MAX_BINARY_ARTIFACT_BYTES: MAX_BYTES } = require('./artifact-workspace-service');
const MAX_PIXELS = 4 * 1024 * 1024;
const ID = /^[a-zA-Z0-9_-]{1,240}$/;
// Artifact ids start with `artifact_`, so an attachment id never names an artifact.
const { IMAGE_ATTACHMENT_ID } = require('./attachment-asset-store');
const { jpegDimensions } = require('./attachment-video-group');
const { maskedEdit } = require('./image-edit-mask');

function validateRegion(region, width, height) {
  if (region === undefined || region === null) return null;
  if (!region || !['box', 'ellipse', 'freehand'].includes(region.kind) || !Array.isArray(region.points)
    || region.points.length < (region.kind === 'freehand' ? 3 : 2)
    || region.points.length > (region.kind === 'freehand' ? 128 : 2)) throw new Error('image_edit_invalid_region');
  const points = region.points.map((point) => {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)
      || point[0] < 0 || point[1] < 0 || point[0] > width || point[1] > height) throw new Error('image_edit_invalid_region');
    return point.map(Math.round);
  });
  const xs = points.map((p) => p[0]); const ys = points.map((p) => p[1]);
  if (Math.max(...xs) - Math.min(...xs) < 4 || Math.max(...ys) - Math.min(...ys) < 4) throw new Error('image_edit_invalid_region');
  return { kind: region.kind, points };
}

async function readArtifactPng(artifactService, sessionId, artifactId) {
  const result = await artifactService.readArtifact(sessionId, artifactId);
  const prefix = 'data:image/png;base64,';
  const data = result?.asset_data_url;
  if (result?.artifact?.artifact_kind !== 'image' || typeof data !== 'string' || !data.startsWith(prefix)
    || data.length > Math.ceil(MAX_BYTES / 3) * 4 + prefix.length) throw new Error('image_edit_source_invalid');
  return Buffer.from(data.slice(prefix.length), 'base64');
}

// An image the user attached in this chat. `resolveAttachment` looks the id up in this
// session's own persisted messages and returns its real path inside the managed asset
// store (chat-image-file-actions.js), so another chat's id or a file path finds nothing.
// A PNG is used as stored; a JPEG is re-encoded to PNG. Both are sized from their headers
// (png-validator, the JPEG frame header) before anything is decoded; other formats are refused.
async function readAttachmentPng({ resolveAttachment, sessionId, attachmentId, nativeImage, fs }) {
  const found = typeof resolveAttachment === 'function' ? resolveAttachment(sessionId, attachmentId) : null;
  if (!found?.path) throw new Error('image_edit_source_invalid');
  const raw = await fs.promises.readFile(found.path).catch(() => { throw new Error('image_edit_source_invalid'); });
  if (raw.length > MAX_BYTES) throw new Error('image_edit_source_oversized');
  const structure = readPngStructure(raw);
  if (structure.ok) {
    if (structure.width * structure.height > MAX_PIXELS) throw new Error('image_edit_source_oversized');
    return raw;
  }
  const size = jpegDimensions(raw);
  if (!size || !(size.width * size.height > 0)) throw new Error('image_edit_source_format');
  if (size.width * size.height > MAX_PIXELS) throw new Error('image_edit_source_oversized');
  const image = nativeImage.createFromBuffer(raw);
  if (image.isEmpty()) throw new Error('image_edit_source_format');
  const converted = image.toPNG();
  if (converted.length > MAX_BYTES) throw new Error('image_edit_source_oversized');
  return converted;
}

// The supported size an attached image is fitted to: the caller's size when it is supported,
// else the one closest in aspect ratio (ties go to the larger area).
function pickFitSize(width, height, sizes, preferred) {
  const candidates = sizes.map((value) => /^(\d{1,5})x(\d{1,5})$/.exec(value)).filter(Boolean)
    .map((match) => ({ width: Number(match[1]), height: Number(match[2]) }));
  const asked = preferred && candidates.find((c) => c.width === preferred.width && c.height === preferred.height);
  if (asked) return asked;
  const ratio = Math.log(width / height);
  const distance = (c) => Math.abs(Math.log(c.width / c.height) - ratio);
  return candidates.reduce((best, c) => (!best || distance(c) < distance(best) - 1e-9
    || (Math.abs(distance(c) - distance(best)) <= 1e-9 && c.width * c.height > best.width * best.height) ? c : best), null);
}

// Scale to fit inside `target` keeping the aspect ratio, centred on opaque white bars (letterbox):
// nothing is cropped or stretched. White is the same bytes in RGBA and BGRA order.
function fitImage(image, target, nativeImage) {
  const { width, height } = image.getSize();
  const scale = Math.min(target.width / width, target.height / height);
  const w = Math.min(target.width, Math.max(1, Math.round(width * scale)));
  const h = Math.min(target.height, Math.max(1, Math.round(height * scale)));
  const offsetX = Math.floor((target.width - w) / 2);
  const offsetY = Math.floor((target.height - h) / 2);
  const scaled = image.resize({ width: w, height: h, quality: 'best' }).toBitmap();
  if (scaled.length !== w * h * 4) throw new Error('image_edit_source_invalid');
  const canvas = Buffer.alloc(target.width * target.height * 4, 255);
  for (let y = 0; y < h; y++) scaled.copy(canvas, ((offsetY + y) * target.width + offsetX) * 4, y * w * 4, (y + 1) * w * 4);
  return { image: nativeImage.createFromBitmap(canvas, { width: target.width, height: target.height }),
    scaleX: w / width, scaleY: h / height, offsetX, offsetY, letterboxed: w !== target.width || h !== target.height };
}

// A region drawn on the original picture, moved onto the fitted one.
function mapRegion(region, fit, target) {
  return { kind: region.kind, points: region.points.map(([x, y]) => [
    Math.min(target.width, Math.round(x * fit.scaleX + fit.offsetX)),
    Math.min(target.height, Math.round(y * fit.scaleY + fit.offsetY))]) };
}

// `sizes` (the model set's supported sizes) fits an attached image that is not already one of
// them; a generated artifact keeps the exact-size rule. The edit's output stays at the fitted size.
async function readEditReference({ artifactService, resolveAttachment, sessionId, artifactId, region, nativeImage,
  sizes = [], preferredSize = null, fs = require('node:fs') }) {
  if (!ID.test(artifactId || '')) throw new Error('image_edit_source_invalid');
  const bytes = IMAGE_ATTACHMENT_ID.test(artifactId)
    ? await readAttachmentPng({ resolveAttachment, sessionId, attachmentId: artifactId, nativeImage, fs })
    : await readArtifactPng(artifactService, sessionId, artifactId);
  const structure = readPngStructure(bytes);
  if (!structure.ok || bytes.length > MAX_BYTES || structure.width * structure.height > MAX_PIXELS) throw new Error('image_edit_source_invalid');
  const selection = validateRegion(region, structure.width, structure.height);
  const image = nativeImage.createFromBuffer(bytes);
  const size = image.getSize();
  if (image.isEmpty() || size.width !== structure.width || size.height !== structure.height) throw new Error('image_edit_source_invalid');
  const target = IMAGE_ATTACHMENT_ID.test(artifactId) && Array.isArray(sizes) && sizes.length
    && !sizes.includes(`${size.width}x${size.height}`) ? pickFitSize(size.width, size.height, sizes, preferredSize) : null;
  // Row 267: a region edit sends the clean picture plus a mask (image-edit-mask.js); the render is
  // laid back over the original so nothing outside the region changes.
  if (!target) {
    return { buffer: bytes, width: size.width, height: size.height, artifactId, region: selection,
      ...(selection ? { mask: maskedEdit(image, selection, nativeImage) } : {}) };
  }
  const fit = fitImage(image, target, nativeImage);
  const mapped = selection ? mapRegion(selection, fit, target) : null;
  const buffer = fit.image.toPNG();
  if (buffer.length > MAX_BYTES) throw new Error('image_edit_source_oversized');
  return { buffer, width: target.width, height: target.height, artifactId, region: mapped,
    ...(mapped ? { mask: maskedEdit(fit.image, mapped, nativeImage) } : {}),
    fitted: { from: { width: size.width, height: size.height }, letterboxed: fit.letterboxed } };
}

const capabilityCache = new WeakMap();
async function imageEditingAvailable(backendService) {
  if (!backendService) return { imageEditing: false, imageEditSizes: [] };
  const cached = capabilityCache.get(backendService);
  if (cached && Date.now() < cached.expires) return cached.value;
  const value = await resolveEditingCapabilities(backendService);
  capabilityCache.set(backendService, { value, expires: Date.now() + 1000 });
  return value;
}
async function resolveEditingCapabilities(backendService) {
  try {
    const storePath = path.join(backendService.options.userDataPath, 'image-models.json');
    const id = modelSets.listModelSets({ storePath }).default_id;
    const resolved = modelSets.resolveModelSet(id, { storePath });
    const family = resolved.ok && modelSets.loadFamilies().families[resolved.set.family];
    const available = Boolean(family?.vision_flag && resolved.paths.vision_projector && (await backendService.imageEngine.resolveExecutable())?.ok);
    return { imageEditing: available, imageEditSizes: available ? family.resolutions : [] };
  } catch (_error) { return { imageEditing: false, imageEditSizes: [] }; }
}

module.exports = { MAX_BYTES, pickFitSize, validateRegion, readEditReference, imageEditingAvailable };

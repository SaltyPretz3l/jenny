/* renderer/shared/viewport-camera-math.js — shared pure 2D affine viewport
 * camera math for pannable/zoomable canvases (Workspace File Map transform
 * controller and Board canvas surface). Zero DOM dependencies. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.jennyViewportCameraMath = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function finiteNumber(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }

  function clampScale(scale, minScale, maxScale, fallback) {
    const lo = finiteNumber(minScale, 0.1);
    const hi = Math.max(lo, finiteNumber(maxScale, 4));
    const value = finiteNumber(scale, finiteNumber(fallback, 1));
    return Math.max(lo, Math.min(hi, value));
  }

  function clientToContent(point, camera, rect) {
    const rl = finiteNumber(rect && rect.left, 0);
    const rt = finiteNumber(rect && rect.top, 0);
    const scale = finiteNumber(camera && camera.scale, 1) || 1;
    const x = finiteNumber(camera && camera.x, 0);
    const y = finiteNumber(camera && camera.y, 0);
    return {
      x: (point.x - rl - x) / scale,
      y: (point.y - rt - y) / scale,
    };
  }

  function contentToClient(point, camera, rect) {
    const rl = finiteNumber(rect && rect.left, 0);
    const rt = finiteNumber(rect && rect.top, 0);
    const scale = finiteNumber(camera && camera.scale, 1) || 1;
    const x = finiteNumber(camera && camera.x, 0);
    const y = finiteNumber(camera && camera.y, 0);
    return {
      x: (point.x * scale) + x + rl,
      y: (point.y * scale) + y + rt,
    };
  }

  function zoomTowardPoint(camera, clientPoint, nextScale, rect, limits) {
    const scale = clampScale(nextScale, limits && limits.minScale, limits && limits.maxScale, camera && camera.scale);
    const anchor = clientToContent(clientPoint, camera, rect);
    const rl = finiteNumber(rect && rect.left, 0);
    const rt = finiteNumber(rect && rect.top, 0);
    return {
      scale,
      x: clientPoint.x - rl - (anchor.x * scale),
      y: clientPoint.y - rt - (anchor.y * scale),
    };
  }

  function normalizeBounds(bounds) {
    if (!bounds || typeof bounds !== 'object') {
      return null;
    }
    if (Number.isFinite(bounds.minX) && Number.isFinite(bounds.minY)
      && Number.isFinite(bounds.maxX) && Number.isFinite(bounds.maxY)) {
      return {
        minX: bounds.minX,
        minY: bounds.minY,
        maxX: bounds.maxX,
        maxY: bounds.maxY,
      };
    }
    if (Number.isFinite(bounds.x) && Number.isFinite(bounds.y)
      && Number.isFinite(bounds.w) && Number.isFinite(bounds.h)) {
      if (bounds.w <= 0 && bounds.h <= 0) {
        return null;
      }
      return {
        minX: bounds.x,
        minY: bounds.y,
        maxX: bounds.x + bounds.w,
        maxY: bounds.y + bounds.h,
      };
    }
    return null;
  }

  function computeFitTransform(options) {
    const opts = options || {};
    const box = normalizeBounds(opts.bounds);
    const vw = finiteNumber(opts.viewport && opts.viewport.width, 0);
    const vh = finiteNumber(opts.viewport && opts.viewport.height, 0);
    const requirePositiveViewport = opts.requirePositiveViewport !== false;
    if (!box || (requirePositiveViewport && (vw <= 0 || vh <= 0))) {
      return null;
    }
    const contentW = Math.max(1, box.maxX - box.minX);
    const contentH = Math.max(1, box.maxY - box.minY);
    const pad = Math.max(0, finiteNumber(opts.padding, 0));
    const rawInset = Math.max(0, finiteNumber(opts.topInset, 0));
    const inset = vh > 0 ? Math.min(rawInset, vh / 2) : 0;
    const minUsable = finiteNumber(opts.minUsableSize, 0);
    const usableW = Math.max(minUsable, vw - (2 * pad));
    const usableH = Math.max(minUsable, vh - inset - (2 * pad));
    const fillRatio = finiteNumber(opts.fillRatio, 1);
    const rawScale = Math.min(usableW / contentW, usableH / contentH) * fillRatio;
    const maxFitScale = finiteNumber(opts.maxFitScale, 0);
    const boundedScale = maxFitScale > 0 ? Math.min(maxFitScale, rawScale) : rawScale;
    const scale = clampScale(boundedScale, opts.minScale, opts.maxScale, 1);
    const cx = box.minX + (contentW / 2);
    const cy = box.minY + (contentH / 2);
    return {
      scale,
      x: (vw / 2) - (cx * scale),
      y: inset + ((vh - inset) / 2) - (cy * scale),
    };
  }

  return {
    clampScale,
    clientToContent,
    contentToClient,
    zoomTowardPoint,
    computeFitTransform,
  };
});

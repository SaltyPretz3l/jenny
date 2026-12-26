'use strict';

const { hostFailure } = require('./api-contract');
const { json, sendHostFailure } = require('./http-server');
const { downloadDisposition } = require('./download-headers');
const { projectMessage } = require('./session-snapshots');
const { createRouteDenier } = require('./team/route-guard');
const { SINGLE_OWNER_MEMBER_ID } = require('./team/authorize');
const { readBodyBytes } = require('../services/host/http-primitives');

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_UPLOAD_BYTES = 1_000_000;
const UPLOAD_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'text/plain']);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const ID_PATTERN_BODY = '[A-Za-z0-9_-]{1,128}';

function authorized(ctx) {
  return typeof ctx.authorized === 'function' ? ctx.authorized() === true : ctx.authorized === true;
}


function contentType(request) {
  return String(request?.headers?.['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
}

async function readBody(request, maximum) {
  try {
    return await readBodyBytes(request || [], maximum, { preloaded: true });
  } catch {
    return null;
  }
}

function decodeDisplayName(value) {
  if (value === undefined) return '';
  try { return decodeURIComponent(String(value)); } catch (_error) { return null; }
}

function routeIds(pathname, suffix) {
  const pattern = new RegExp(`^/api/v1/sessions/(${ID_PATTERN_BODY})/${suffix}/(${ID_PATTERN_BODY})$`, 'u');
  return pattern.exec(pathname);
}

/**
 * Handle the bounded attachment and canonical message routes.
 * Returns false when `pathname` is outside this route family.
 */
function createAssetRoutes({ commands, guardRequired = false } = {}) {
  if (!commands || typeof commands.upload !== 'function'
    || typeof commands.readAttachment !== 'function' || typeof commands.readMessage !== 'function') {
    throw new TypeError('Asset routes require the asset command surface.');
  }
  const denied = createRouteDenier({ guardRequired, send: sendHostFailure });

  return async function assetRoutes(ctx = {}) {
    const method = String(ctx.request?.method || '').toUpperCase();
    const pathname = String(ctx.pathname || '');
    const isUpload = pathname === '/api/v1/attachments' && method === 'POST';
    const attachmentMatch = method === 'GET' ? routeIds(pathname, 'attachments') : null;
    const messageMatch = method === 'GET' ? routeIds(pathname, 'messages') : null;
    if (!isUpload && !attachmentMatch && !messageMatch) return false;
    if (!authorized(ctx)) {
      sendHostFailure(ctx.response, hostFailure('forbidden', 'client_required'), ctx.requestId);
      return true;
    }
    if (isUpload) {
      if (denied(ctx, 'asset.upload', { kind: 'session', id: '' })) return true;
      const type = contentType(ctx.request);
      if (!UPLOAD_TYPES.has(type)) {
        sendHostFailure(ctx.response, hostFailure('invalid', 'mime_type_unsupported'), ctx.requestId);
        return true;
      }
      const bytes = await readBody(ctx.request, type === 'text/plain' ? MAX_TEXT_UPLOAD_BYTES : MAX_UPLOAD_BYTES);
      if (!bytes) {
        sendHostFailure(ctx.response, hostFailure('limit', 'attachment_size_limit'), ctx.requestId);
        return true;
      }
      // Authorization is intentionally checked again after consuming the body.
      if (!authorized(ctx)) {
        sendHostFailure(ctx.response, hostFailure('forbidden', 'client_required'), ctx.requestId);
        return true;
      }
      if (denied(ctx, 'asset.upload', { kind: 'session', id: '' })) return true;
      const displayName = decodeDisplayName(ctx.request?.headers?.['x-file-name']);
      if (displayName === null) {
        sendHostFailure(ctx.response, hostFailure('invalid', 'display_name_invalid'), ctx.requestId);
        return true;
      }
      // A team member's staged files count against their own share; the single owner has none (JB-232).
      const memberId = typeof ctx.actor?.member_id === 'string' && ctx.actor.member_id !== SINGLE_OWNER_MEMBER_ID
        ? ctx.actor.member_id : undefined;
      const result = await commands.upload({ deviceId: ctx.deviceId, memberId, bytes, displayName, mimeType: type });
      if (!authorized(ctx)) { sendHostFailure(ctx.response, hostFailure('forbidden', 'client_required'), ctx.requestId); return true; }
      if (denied(ctx, 'asset.upload', { kind: 'session', id: '' })) return true;
      if (!result.ok) sendHostFailure(ctx.response, result, ctx.requestId);
      else json(ctx.response, 201, result);
      return true;
    }
    const sessionId = attachmentMatch?.[1] || messageMatch?.[1];
    const valueId = attachmentMatch?.[2] || messageMatch?.[2];
    if (!ID_PATTERN.test(sessionId) || !ID_PATTERN.test(valueId)) {
      sendHostFailure(ctx.response, hostFailure('invalid', 'reference_invalid'), ctx.requestId);
      return true;
    }
    const readResource = { kind: 'session', id: sessionId };
    if (denied(ctx, 'session.read', readResource)) return true;
    if (attachmentMatch) {
      const result = await commands.readAttachment(sessionId, valueId);
      if (!authorized(ctx)) { sendHostFailure(ctx.response, hostFailure('forbidden', 'client_required'), ctx.requestId); return true; }
      if (denied(ctx, 'session.read', readResource)) return true;
      if (!result.ok) { sendHostFailure(ctx.response, result, ctx.requestId); return true; }
      const type = String(result.attachment?.mime_type || '').toLowerCase();
      if (!UPLOAD_TYPES.has(type)) {
        sendHostFailure(ctx.response, hostFailure('forbidden', 'attachment_type_forbidden'), ctx.requestId);
        return true;
      }
      const name = String(result.attachment?.display_name || 'attachment').replace(/[\r\n"]/gu, '_').slice(0, 240);
      ctx.response.setHeader('Cache-Control', 'no-store');
      ctx.response.setHeader('X-Content-Type-Options', 'nosniff');
      ctx.response.setHeader('Content-Type', type);
      ctx.response.setHeader('Content-Length', String(result.bytes.length));
      ctx.response.setHeader('Content-Disposition', downloadDisposition(name));
      ctx.response.end(result.bytes);
      return true;
    }
    const result = await commands.readMessage(sessionId, valueId);
      if (!authorized(ctx)) { sendHostFailure(ctx.response, hostFailure('forbidden', 'client_required'), ctx.requestId); return true; }
    if (denied(ctx, 'session.read', readResource)) return true;
    if (!result.ok) { sendHostFailure(ctx.response, result, ctx.requestId); return true; }
    const message = projectMessage(result.message);
    if (!message) {
      sendHostFailure(ctx.response, hostFailure('unavailable', 'message_projection_failed'), ctx.requestId);
      return true;
    }
    json(ctx.response, 200, { ok: true, message });
    return true;
  };
}

module.exports = { createAssetRoutes };

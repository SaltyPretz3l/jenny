'use strict';

// A real team host start with project files (server/team/team-main.js over the fake transport and backend), and the
// two ways a test talks to it: one command through the router, one raw request through the route chain. Shared by
// team-project-files-host.test.js and team-project-import-host.test.js.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const { STAGING_DIR } = require('../../../server/team/team-project-files');
const { createRouteGuard } = require('../../../server/team/route-guard');
const { createTeamHostFixture } = require('./team-host-fixture');

// A team host with a projects root and an in-memory application project service (as team-startup-fanout's
// projectsHost), its project files built for this platform.
function filesHost(t) {
  const fx = createTeamHostFixture(t);
  const projectsRoot = path.join(fs.realpathSync.native(fx.root), 'team-host', 'projects');
  fs.mkdirSync(projectsRoot, { recursive: true });
  // The profile by its native real path: a Windows runner's temp folder is an 8.3 alias, which the staging root refuses.
  fx.writeConfig({ team: { projects_root: projectsRoot }, extra: { user_data_path: fs.realpathSync.native(fx.profile) } });
  const records = new Map();
  let next = 0;
  const app = {
    createProject: ({ name }) => {
      const id = `project_${String(next += 1).padStart(32, '0')}`;
      records.set(id, { id, name, root_path: null, root_revision: 0 });
      return { ok: true, project: { ...records.get(id) } };
    },
    bindProjectRoot: ({ project_id: id, root_path: rootPath, expected_root_revision: expected }) => {
      const record = records.get(id);
      if (!record || record.root_revision !== expected) return { ok: false, error: { reason: 'stale_root_revision' } };
      Object.assign(record, { root_path: rootPath, root_revision: expected + 1 });
      return { ok: true, project: { ...record } };
    },
    listProjects: () => ({ ok: true, projects: [...records.values()].map((record) => ({ ...record })) }),
  };
  const projectService = { remove: (id) => (records.delete(id) ? { ok: true } : { ok: false, reason: 'project_not_found' }) };
  const createBackend = (options) => {
    const composition = fx.createBackend(options);
    Object.assign(composition.backend, { projectApplicationService: app, projectService });
    return composition;
  };
  const start = () => fx.start(null, { createBackend });
  return { fx, projectsRoot, start, staging: path.join(fx.profile, STAGING_DIR) };
}

// One command through the host's router as the seeded member.
function sendAs(context, seat, operation, params, kept = null) {
  const auth = kept ?? context.clients.register(seat.device_id);
  return context.router.dispatch({ api_version: 1, operation, request_id: `request_${crypto.randomUUID()}`,
    client_id: auth.client_id, boot_epoch: context.bootEpoch, params },
  { deviceId: seat.device_id, clientToken: auth.client_token, isAuthenticated: () => true,
    actor: { member_id: seat.member_id, device_id: seat.device_id } });
}

// One raw PUT (or GET, which answers the raw bytes) through the host's whole route chain (context.assetRoutes), as
// the team HTTP server hands it over.
async function putThroughHost(context, seat, pathname, body, method = 'PUT') {
  const request = Readable.from([body]);
  request.method = method;
  request.headers = { 'content-length': String(body.length) };
  const answer = { status: null, chunks: [] };
  const response = { headersSent: false, setHeader() {}, writeHead(status) { answer.status = status; response.headersSent = true; },
    end(chunk) { if (chunk) answer.chunks.push(Buffer.from(chunk)); }, destroy() {} };
  const actor = { member_id: seat.member_id, device_id: seat.device_id };
  const handled = await context.assetRoutes({ request, response, pathname, deviceId: seat.device_id, clientId: 'client_x',
    authorized: () => true, requestId: 'request_host_put', actor, guard: createRouteGuard({ authorize: context.authorize, actor,
      requestId: 'request_host_put' }) });
  const bytes = Buffer.concat(answer.chunks);
  return { handled, status: answer.status, bytes, json: method === 'GET' ? null : JSON.parse(bytes.toString('utf8') || 'null') };
}

module.exports = { filesHost, putThroughHost, sendAs };

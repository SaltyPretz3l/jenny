'use strict';

// Ephemeral loopback servers used strictly during owner-run demo captures:
//   - startFixtureWebServer(workspaceDir): serves <workspace>/web/ from disk on
//     127.0.0.1:0 so the live-browser-loop scene can open, inspect, edit, and
//     reload a real local app with zero external network traffic.
//   - startMockLocalLlmServer({ modelId, replies }): minimal loopback
//     OpenAI-compatible endpoint on 127.0.0.1:0 so the team-collab scene can
//     enable real Team GPU sharing and stream a deterministic @Jenny answer
//     through a real deployed loopback Team host.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
});

function resolveContainedFile(rootDir, requestPath) {
  const cleanPath = String(requestPath || '/').split('?')[0].split('#')[0];
  const relative = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, relative);
  if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null;
  }
  return candidate;
}

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      resolve(address && typeof address === 'object' ? address.port : 0);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

async function startFixtureWebServer(workspaceDir) {
  const webRoot = path.join(String(workspaceDir || ''), 'web');
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    const target = resolveContainedFile(webRoot, req.url);
    if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const body = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  const port = await listenLoopback(server);
  return {
    port,
    url: `http://127.0.0.1:${port}/`,
    close: () => closeServer(server),
  };
}

function splitWords(text) {
  return String(text || '').match(/\S+\s*/g) || [];
}

async function startMockLocalLlmServer({
  modelId = 'qwen4-35b-a3b',
  replies = [
    'Checked `src/parser.js`: currency-prefix parsing stays clean if we strip a leading `$` before splitting commas. Ready to apply once approved under Second Eyes.',
  ],
  responder = null,
  chunkDelayMs = 28,
  // Optional pause before the first streamed word (a model 'thinking'); 0 keeps other demos unchanged.
  firstTokenDelayMs = 0,
} = {}) {
  let turnIndex = 0;
  const server = http.createServer((req, res) => {
    const pathname = String(req.url || '/').split('?')[0];
    if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
      const payload = JSON.stringify({
        object: 'list',
        data: [{ id: modelId, object: 'model', owned_by: 'local' }],
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(payload);
      return;
    }
    if (req.method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch (_error) {
          // Keep default empty object on malformed JSON.
        }
        const currentTurn = turnIndex;
        turnIndex += 1;
        const custom = typeof responder === 'function' ? responder(parsed, { turnIndex: currentTurn }) : null;
        const replyText = custom && typeof custom === 'object'
          ? String(custom.content || '')
          : (typeof custom === 'string' ? custom : (replies[currentTurn % replies.length] || 'Done.'));
        const toolCalls = custom && Array.isArray(custom.tool_calls) && custom.tool_calls.length > 0
          ? custom.tool_calls
          : null;
        const created = Math.floor(Date.now() / 1000);
        const completionId = `chatcmpl_demo_${turnIndex}`;
        if (parsed.stream === false) {
          const message = { role: 'assistant', content: replyText };
          if (toolCalls) {
            message.tool_calls = toolCalls.map((call, index) => ({
              id: call.id || `call_demo_${turnIndex}_${index}`,
              type: 'function',
              function: {
                name: call.name,
                arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}),
              },
            }));
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            id: completionId,
            object: 'chat.completion',
            created,
            model: modelId,
            choices: [{ index: 0, message, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
          }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const words = splitWords(replyText);
        let cursor = 0;
        const writeChunk = (delta, finishReason = null) => {
          const frame = {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelId,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          };
          res.write(`data: ${JSON.stringify(frame)}\n\n`);
        };
        writeChunk({ role: 'assistant', content: '' });
        const step = () => {
          if (res.writableEnded) return;
          if (cursor < words.length) {
            writeChunk({ content: words[cursor] });
            cursor += 1;
            setTimeout(step, Math.max(0, Number(chunkDelayMs) || 0));
            return;
          }
          if (toolCalls) {
            toolCalls.forEach((call, index) => {
              writeChunk({
                tool_calls: [{
                  index,
                  id: call.id || `call_demo_${turnIndex}_${index}`,
                  type: 'function',
                  function: {
                    name: call.name,
                    arguments: typeof call.arguments === 'string'
                      ? call.arguments
                      : JSON.stringify(call.arguments || {}),
                  },
                }],
              });
            });
            writeChunk({}, 'tool_calls');
          } else {
            writeChunk({}, 'stop');
          }
          res.write('data: [DONE]\n\n');
          res.end();
        };
        setTimeout(step, Math.max(0, Number(firstTokenDelayMs) || 0));
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  const port = await listenLoopback(server);
  return {
    port,
    modelId,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => closeServer(server),
  };
}

module.exports = {
  resolveContainedFile,
  startFixtureWebServer,
  startMockLocalLlmServer,
};

// Finds every `chat-stream` payload type a directory of CommonJS files can emit,
// by parsing them with acorn. Read by tests/timeline-event-matrix.test.js.
//
// Emit sites are:
//   - a call whose callee ends in `emit` with first argument 'chat-stream';
//   - a call to `emitChatStream` / `ctx.emitChatStream`;
//   - a call to a same-file function that forwards one of its parameters to a
//     site above (a wrapper);
//   - a call to a port: a property whose function body ends in a site above and
//     which is handed to a factory or constructor `require`d from a sibling file;
//   - an object given as a `rendererPayload:` property (the terminal
//     coordinator emits it later).
// A site whose `type` cannot be read from the syntax is reported as dynamic. Not seen: a spread after
// `type` that replaces it. Nearly every emit site ends in `...identity`, so those are trusted.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

function listJsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : listJsFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  }).sort();
}

function walk(node, visit, ancestors = []) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, ancestors);
  ancestors.push(node);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child.type === 'string') walk(child, visit, ancestors);
    }
  }
  ancestors.pop();
}

function parseFile(file) {
  const tree = acorn.parse(fs.readFileSync(file, 'utf8'), {
    ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: true,
  });
  const calls = [];
  const rendererPayloads = [];
  const declarators = [];
  const typeWrites = [];
  walk(tree, (node, ancestors) => {
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      calls.push({ node, ancestors: [...ancestors] });
    } else if (node.type === 'Property' && keyName(node) === 'rendererPayload'
        && node.value.type === 'ObjectExpression') {
      rendererPayloads.push({ node: node.value, ancestors: [...ancestors] });
    } else if (node.type === 'VariableDeclarator') {
      declarators.push({ node, ancestors: [...ancestors] });
    } else if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression'
        && calleeName(node.left) === 'type' && node.left.object.type === 'Identifier') {
      typeWrites.push({ name: node.left.object.name, scope: enclosingFunction(ancestors) });
    }
  });
  return { file, calls, rendererPayloads, declarators, typeWrites };
}

function keyName(property) {
  if (property.computed) return '';
  return property.key.type === 'Identifier' ? property.key.name : String(property.key.value);
}

function calleeName(callee) {
  if (callee.type === 'ChainExpression') return calleeName(callee.expression);
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression') return callee.computed ? String(callee.property.value || '') : callee.property.name;
  return '';
}

function enclosingFunction(ancestors) {
  return [...ancestors].reverse().find((node) => FUNCTION_TYPES.has(node.type)) || null;
}

// The nearest `const name = ...` written before `use` in the same function.
function localConst(parsed, name, use) {
  const scope = enclosingFunction(use.ancestors);
  const found = parsed.declarators.filter(({ node, ancestors }) => (
    node.id.type === 'Identifier' && node.id.name === name && node.start < use.node.start
    && ancestors[ancestors.length - 1].kind === 'const'
    && enclosingFunction(ancestors) === scope
  )).pop();
  return found ? found.node.init : null;
}

// -> array of type strings, or null when any branch cannot be read.
function literalTypes(expression) {
  if (expression.type === 'Literal' && typeof expression.value === 'string') return [expression.value];
  if (expression.type !== 'ConditionalExpression') return null;
  const left = literalTypes(expression.consequent);
  const right = literalTypes(expression.alternate);
  return left && right ? [...left, ...right] : null;
}

function payloadTypes(parsed, expression, use, seen = new Set()) {
  if (!expression) return null;
  if (expression.type === 'Identifier') {
    if (seen.has(expression.name)) return null;
    seen.add(expression.name);
    // `payload.type = ...` after the literal: the literal is not the last word.
    const scope = enclosingFunction(use.ancestors);
    if (parsed.typeWrites.some((write) => write.name === expression.name && write.scope === scope)) return null;
    const init = localConst(parsed, expression.name, use);
    return init && init.type === 'ObjectExpression' ? payloadTypes(parsed, init, use, seen) : null;
  }
  if (expression.type !== 'ObjectExpression') return null;
  const own = expression.properties.filter((p) => p.type === 'Property' && keyName(p) === 'type').pop();
  if (own) return literalTypes(own.value);
  for (const spread of expression.properties.filter((p) => p.type === 'SpreadElement')) {
    const types = payloadTypes(parsed, spread.argument, use, seen);
    if (types) return types;
  }
  return null;
}

// Index of the enclosing function's parameter that the payload is, or spreads.
function forwardedParameter(expression, fn) {
  const names = expression.type === 'Identifier' ? [expression.name]
    : (expression.properties || []).filter((p) => p.type === 'SpreadElement' && p.argument.type === 'Identifier')
      .map((p) => p.argument.name);
  return (fn?.params || []).findIndex((param) => param.type === 'Identifier' && names.includes(param.name));
}

function directSite({ node }) {
  if (node.type !== 'CallExpression') return null;
  const name = calleeName(node.callee);
  if (name.toLowerCase().endsWith('emit') && node.arguments[0]?.value === 'chat-stream') {
    return { payload: node.arguments[1] };
  }
  return name === 'emitChatStream' ? { payload: node.arguments[0] } : null;
}

function functionName(fn, ancestors) {
  if (fn.id) return fn.id.name;
  const parent = ancestors[ancestors.indexOf(fn) - 1];
  return parent?.type === 'VariableDeclarator' ? parent.id.name : '';
}

// A port is a function that is an object property: the property name is what the
// receiving module calls. Returns { property, target } when the object goes to a
// factory or constructor required from a sibling file.
function portOf(parsed, fn, ancestors) {
  const at = ancestors.indexOf(fn);
  const property = ancestors[at - 1];
  const object = ancestors[at - 2];
  const call = ancestors[at - 3];
  if (property?.type !== 'Property' || object?.type !== 'ObjectExpression') return null;
  if (!['CallExpression', 'NewExpression'].includes(call?.type)) return null;
  const factory = calleeName(call.callee);
  const binding = parsed.declarators.find(({ node }) => (
    node.id.type === 'ObjectPattern' && node.init?.callee?.name === 'require'
    && node.id.properties.some((p) => p.type === 'Property' && p.value.name === factory)
  ));
  const specifier = binding?.node.init.arguments[0]?.value;
  if (!specifier || !specifier.startsWith('.')) return null;
  const target = path.resolve(path.dirname(parsed.file), specifier);
  return { property: keyName(property), target: target.endsWith('.js') ? target : `${target}.js` };
}

function scanChatStreamTypes({ root, dir = 'services' }) {
  const parsedByFile = new Map(listJsFiles(path.join(root, dir)).map((file) => [path.resolve(file), parseFile(file)]));
  const types = new Map();
  const dynamic = [];
  const ports = [];
  const relative = (file) => path.relative(root, file).split(path.sep).join('/');

  const record = (parsed, use, payload, reason) => {
    const found = payloadTypes(parsed, payload, use);
    if (!found) {
      dynamic.push({ file: relative(parsed.file), line: use.node.loc.start.line, reason });
      return false;
    }
    for (const type of found) {
      const files = types.get(type) || [];
      if (!files.includes(relative(parsed.file))) files.push(relative(parsed.file));
      types.set(type, files);
    }
    return true;
  };

  for (const parsed of parsedByFile.values()) {
    const wrappers = new Map();
    for (const use of parsed.calls) {
      const site = directSite(use);
      if (!site) continue;
      const fn = enclosingFunction(use.ancestors);
      if (fn) {
        const port = portOf(parsed, fn, use.ancestors);
        if (port) ports.push(port);
      }
      if (record(parsed, use, site.payload, 'type is not a literal at the emit call')) continue;
      const index = site.payload && fn ? forwardedParameter(site.payload, fn) : -1;
      const name = index >= 0 ? functionName(fn, use.ancestors) : '';
      // `emitChatStream` itself is already matched by name at every caller.
      if (name && name !== 'emitChatStream') wrappers.set(name, index);
    }
    for (const use of parsed.calls) {
      const index = wrappers.get(calleeName(use.node.callee));
      if (index !== undefined && !directSite(use)) {
        record(parsed, use, use.node.arguments[index], 'type is not a literal at a wrapper call');
      }
    }
    for (const use of parsed.rendererPayloads) {
      record(parsed, use, use.node, 'rendererPayload type is not a literal');
    }
  }

  for (const { property, target } of ports) {
    const parsed = parsedByFile.get(target);
    for (const use of parsed ? parsed.calls : []) {
      if (calleeName(use.node.callee) === property) {
        record(parsed, use, use.node.arguments[0], 'type is not a literal at a port call');
      }
    }
  }

  return { types, dynamic };
}

module.exports = { scanChatStreamTypes };

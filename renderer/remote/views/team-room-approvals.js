'use strict';

// What a team approval card says and when Allow once is offered (row 229, R4.2): the file when the row names one, else the
// tool in words; Allow once only over an exact text shown whole.
// Commands and file changes are allowed from here only over their whole exact text.
const COMMAND_TOOLS = new Set(['run_command', 'run_temp_script', 'python_execute', 'monitor', 'terminal_run', 'edit_file', 'write_file']);

function toolWords(name) {
  return String(name || '').replace(/_/g, ' ').trim();
}

function baseName(path) {
  const parts = String(path || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

// What Jenny wants: the file when the row names one, else the tool in words.
function approvalTitle(row, jt) {
  const pathField = row.exact && Array.isArray(row.exact.fields) && row.exact.fields.find((item) => item.name === 'path');
  const file = pathField ? baseName(pathField.text) : '';
  if (row.tool_name === 'run_command') return jt('remote.pwa.inbox.runCommand', 'Run a command');
  if (row.tool_name === 'edit_file') return file ? jt('remote.pwa.inbox.editFile', 'Edit {file}', { file }) : jt('remote.pwa.inbox.editAFile', 'Edit a file');
  if (row.tool_name === 'write_file') return file ? jt('remote.pwa.inbox.writeFile', 'Write {file}', { file }) : jt('remote.pwa.inbox.writeAFile', 'Write a file');
  return jt('remote.pwa.inbox.useTool', 'Use {tool}', { tool: toolWords(row.tool_name) });
}

// Allow once is offered only over text shown whole; a command with no exact text is never allowed from here.
function allowBlocked(row) {
  if (row.exact) return row.exact.complete !== true;
  return COMMAND_TOOLS.has(row.tool_name);
}

module.exports = { allowBlocked, approvalTitle };

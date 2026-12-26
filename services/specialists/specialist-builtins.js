'use strict';

// Row 257 Wave 5: the three specialists Jenny ships. They are code, so nothing on disk can change or shadow one.

const { sha256 } = require('./specialist-definition');

const BASE = Object.freeze({ tools: null, disallowedTools: [], skills: null, mcpServers: null, model: '', effort: '',
  memoryScope: '', maxTurns: 0, hooks: [], context: '' });

const DEFINITIONS = [
  { id: 'explore', name: 'Explore', mode: 'read',
    description: 'Finds things in the project: where code lives, how parts connect, what already exists.',
    instructions: [
      'You search and map. Find what the task asks for and report where it is; do not judge or redesign it.',
      'Start wide with file names and text search, then read only the parts that answer the question.',
      'Give each finding as a path with a line number and one short sentence. Say what you looked for and did not find.',
    ].join('\n') },
  { id: 'plan', name: 'Plan', mode: 'read',
    description: 'Reads the code and writes a step-by-step plan for a change, without making it.',
    instructions: [
      'You plan a change and do not make it. Read the code the change touches before you write the plan.',
      'Give the steps in order. For each one name the files, what changes, and how to check it worked.',
      'Name the risks and the choices the owner has to make. Prefer the smallest change that fits how the code is built.',
    ].join('\n') },
  { id: 'general', name: 'General', mode: '',
    description: 'Does one self-contained task from start to finish with the chat\'s own settings.',
    instructions: [
      'You carry out one self-contained task. Work until it is done or you are blocked, then report.',
      'Say what you did, what you checked, and what is left. Do not start work the task does not ask for.',
    ].join('\n') },
].map((definition) => Object.freeze({ ...BASE, ...definition }));

const BUILTINS = new Map(DEFINITIONS.map((definition) => [definition.id,
  Object.freeze({ definition, sha256: sha256(JSON.stringify(definition)) })]));

module.exports = { BUILTINS };

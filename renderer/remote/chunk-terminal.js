'use strict';

// Loaded only when the terminal is opened (remote-chunk.js). Only its reading of a terminal's output is used: the page
// draws the rows itself, since the library's own drawing writes style elements, which the page's policy refuses.
const { Terminal } = require('@xterm/xterm');

globalThis.jennyRemoteChunks = { ...globalThis.jennyRemoteChunks, terminal: { Terminal } };

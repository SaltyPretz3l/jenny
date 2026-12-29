'use strict';

// Loaded only when a picture is first marked up (remote-chunk.js): the desktop's Mark up editor and its export, not a
// copy of them.
const { createPictureMarkup } = require('../features/renderer-picture-markup');
const { markUpBlob } = require('../features/renderer-picture-markup-blob');

globalThis.jennyRemoteChunks = { ...globalThis.jennyRemoteChunks, markup: { createPictureMarkup, markUpBlob } };

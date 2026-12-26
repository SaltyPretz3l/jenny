'use strict';

// Scripts of this page that most visits never need: the PDF reader and the terminal. Each is a file of its own on the PC
// (chunk-<name>.js, in the closed table of services/remote/remote-static.js) that puts itself on
// `globalThis.jennyRemoteChunks`. Asked for once; one that did not arrive is asked for again the next time.
const EVERY_MS = 30;
const WAIT_MS = 20000;
const loading = new Map();

function loadChunk(doc, name) {
  const win = doc.defaultView;
  const ready = () => win.jennyRemoteChunks?.[name];
  if (ready()) return Promise.resolve(ready());
  if (loading.has(name)) return loading.get(name);
  const asked = new Promise((resolve, reject) => {
    const script = doc.createElement('script');
    const fail = () => { script.remove(); reject(new Error(`chunk ${name}`)); };
    script.src = `/chunk-${name}.js`;
    script.addEventListener('error', fail);
    script.addEventListener('load', () => {
      const until = Date.now() + WAIT_MS;
      // A script may finish setting itself up a moment after it has run.
      const look = () => {
        if (ready()) resolve(ready());
        else if (Date.now() > until) fail();
        else win.setTimeout(look, EVERY_MS);
      };
      look();
    });
    doc.head.append(script);
  }).finally(() => { loading.delete(name); });
  loading.set(name, asked);
  return asked;
}

module.exports = { loadChunk };

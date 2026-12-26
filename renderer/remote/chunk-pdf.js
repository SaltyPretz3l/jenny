'use strict';

// Loaded only when a PDF is opened (remote-chunk.js). The legacy build is the one that runs on older phones too.
import('pdfjs-dist/legacy/build/pdf.mjs').then((pdfjs) => {
  // One worker for every PDF: nothing may be cached, so a new one each time would fetch it again.
  pdfjs.GlobalWorkerOptions.workerPort = new Worker('/chunk-pdf-worker.js', { type: 'module' });
  globalThis.jennyRemoteChunks = { ...globalThis.jennyRemoteChunks, pdf: pdfjs };
});

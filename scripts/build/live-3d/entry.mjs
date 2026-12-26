// Owns the public surface of live-3d.bundle.js (global `jennyLive3d`). The third argument replaces the
// GPU-bound pieces in tests; it is not part of the contract.

export { createView as createModelView } from './view.mjs';

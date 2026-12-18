'use strict';

// Attaches desktop-only subagent A+B control service onto backendService (row 257 Wave 0).
// Kept out of backend-service-wiring.js so that file stays under its 600-line cap.

const { createSubagentControlService } = require('../backend/subagent-control-service');

function attachSubagentControl(backendService, { sendBridgeEvent, log } = {}) {
  if (!backendService || backendService.hostMode === 'server') return null;
  const emit = (event) => {
    try { sendBridgeEvent?.('subagentControl.onChanged', event); } catch { /* advisory */ }
  };
  const control = createSubagentControlService({ backendService, emit, log });
  backendService.subagentControl = control;
  return control;
}

module.exports = { attachSubagentControl };

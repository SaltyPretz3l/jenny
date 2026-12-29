'use strict';

const { InferenceOperations } = require('./inference-operations');
const { ToolResourceOperations, rejectOperation } = require('./resource-operations');

// The typed edits the owner's one confirmation covers; a delete or a move is asked each time instead.
const SHARED_EDITS = new Set(['write_file', 'edit_file']);

// Request-owned admission projects both producers through the same terminal
// barrier. Neither a returned chat response nor a stopped reader releases tools.
class RuntimeOperations {
  constructor({ inference, tools, children = null, helper = null, helperWrite = null, helperSpecialist = null,
    helperFork = false, helperPeers = false, helperWeb = false, sharedEditAllowed = null }) {
    this.children = children;
    this.helper = helper; // Row 257 1B: the helper identity of a helper session's own request, else null.
    this.helperWrite = helperWrite; // Row 257 Wave 4: where a writing helper writes, else null.
    this.helperSpecialist = helperSpecialist; // Row 257 Wave 5: the specialist it runs as, else null.
    this.helperPeers = helperPeers; // Row 257 Wave 6: it may message the other helpers of its run.
    this.helperWeb = helperWeb; // Row 286: it reads only and may use the web tools its chat has.
    this.helperFork = helperFork; // Row 257 Wave 6: its transcript starts with a copy of the chat.
    this.sharedEditAllowed = sharedEditAllowed; // whether the owner let that helper edit the project folder (D8)
    this.inference = new InferenceOperations(inference);
    this.tools = new ToolResourceOperations(tools);
  }

  handle(params) {
    if (params?.kind === 'tool' && params.phase === 'admit' && this.helperWrite?.kind === 'shared'
      && SHARED_EDITS.has(params.tool_name) && this.sharedEditAllowed?.() !== true) {
      return rejectOperation(params.operation_id, 'helper_folder_not_confirmed');
    }
    return params?.kind === 'tool'
      ? this.tools.handle(params) : this.inference.handle(params);
  }

  reserveInitial() { return this.inference.reserveInitial(); }

  // What this request's latest waiting model admit waits behind, or null.
  inferenceWait() { return this.inference.wait; }

  enableContinuation() { return this.tools.enableContinuation(); }

  snapshot() {
    const inference = this.inference.snapshot();
    const tools = this.tools.snapshot();
    return Object.freeze({
      closed: inference.closed && tools.closed,
      active: inference.active + tools.active,
      reserved: (inference.reserved || 0) + (tools.reserved || 0),
      quarantined: inference.quarantined + tools.quarantined,
      inference,
      tools,
    });
  }

  close(options) {
    this.children?.close();
    this.inference.close(options);
    this.tools.close(options);
    return this.snapshot();
  }
}

module.exports = { RuntimeOperations };

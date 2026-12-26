// Owns when a frame is drawn: once per request, and again only while the last draw said it has more to do.
// A still model therefore costs no GPU time.

export function createDrawScheduler({ requestFrame, cancelFrame, draw, canDraw }) {
  let pending = null;
  let disposed = false;

  function stop() {
    if (pending !== null) cancelFrame(pending);
    pending = null;
  }

  function request() {
    if (disposed || pending !== null || !canDraw()) return;
    pending = requestFrame(run);
  }

  function run(time) {
    pending = null;
    if (disposed || !canDraw()) return;
    if (draw(time)) request();
  }

  return {
    request,
    stop,
    dispose() {
      stop();
      disposed = true;
    },
  };
}

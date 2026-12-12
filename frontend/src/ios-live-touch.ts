export type LiveTouch = { action: 'touch'; phase: 'down' | 'move' | 'up'; gestureId: string; x: number; y: number; landscape?: boolean };
type Send = (event: LiveTouch) => Promise<boolean>;

// The session serializes requests. Keep only the newest waiting move and put
// the release into that queue before a subsequent finger can go down.
export function beginIosTouch(x: number, y: number, send: Send, landscape = false) {
  const gestureId = crypto.randomUUID();
  let latest: LiveTouch | undefined;
  let busy = false, ended = false;
  let lastSent = -Infinity;
  let trailing: number | undefined;
  let heartbeat: number | undefined;
  function stop() {
    ended = true;
    latest = undefined;
    window.clearTimeout(trailing);
    window.clearInterval(heartbeat);
  }
  function flush() {
    if (busy || ended || !latest || trailing !== undefined) return;
    const remaining = lastSent + 8 - performance.now();
    if (remaining > 0) {
      trailing = window.setTimeout(() => { trailing = undefined; flush(); }, Math.ceil(remaining));
      return;
    }
    const event = latest;
    latest = undefined;
    void deliver(event);
  }
  async function deliver(event: LiveTouch) {
    busy = true;
    if (event.phase === 'move') lastSent = performance.now();
    try {
      if (!await send(event)) stop();
    } catch { stop(); }
    finally { busy = false; flush(); }
  }
  function move() {
    latest = { action: 'touch', phase: 'move', gestureId, x, y };
    flush();
  }
  // The simulator releases abandoned fingers after two seconds. A deliberate
  // stationary hold must survive that timeout while the page has control.
  heartbeat = window.setInterval(() => { if (!ended && performance.now() - lastSent >= 750) move(); }, 750);
  void deliver({ action: 'touch', phase: 'down', gestureId, x, y, ...(landscape && { landscape }) });
  return (phase: 'move' | 'up', nextX: number, nextY: number) => {
    if (ended) return;
    x = nextX;
    y = nextY;
    if (phase === 'up') {
      stop();
      void send({ action: 'touch', phase, gestureId, x, y }).catch(() => {});
    } else move();
  };
}

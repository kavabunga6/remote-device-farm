// H.264 viewers can decode deltas immediately. MP4 viewers and recordings
// need frequent keyframes because FFmpeg seals each fragment at the next IDR.
export function keyframeSchedule(request, now = performance.now.bind(performance)) {
  let lastKey = -Infinity, lastRequest = -Infinity, lastFrame = -Infinity;
  let contactAt, contactUntil = 0, lastRecovery = -Infinity;
  let fragmented = true;
  let joining = true;

  function tick() {
    const time = now();
    // A large forced IDR shares the uplink with input acknowledgements.
    // Give flowing deltas room, but resample a silent display during a drag.
    if (time > contactUntil) contactAt = undefined;
    // Do not put an idle refresh immediately in front of the first move.
    // Keep an upper bound below the player's 2.8 s watchdog even on a hold.
    const flowing = time - lastFrame < 120;
    const interval = fragmented ? 250 : contactAt !== undefined || flowing ? 1900 : 1050;
    const stalled = contactAt !== undefined && time - contactAt >= 240 &&
      time - lastFrame >= 240 && time - lastRecovery >= 600;
    if (time - lastRequest < 150 || (!joining && !stalled && time - lastKey < interval)) return;
    if (stalled) lastRecovery = time;
    lastRequest = time;
    request();
  }
  return {
    tick,
    frame(key) {
      lastFrame = now();
      if (key) { lastKey = lastFrame; joining = false; }
    },
    // Private stdin pipe. Touch activity expires even if the viewer vanishes.
    // Uppercase requests a fresh IDR for a new viewer. Never replay a stale IDR.
    update(bytes) {
      for (const byte of bytes.toString('ascii')) {
        if (byte === 't') { contactAt ??= now(); contactUntil = now() + 450; continue; }
        fragmented = byte === 'M' || byte === 'm';
        if (byte === 'M' || byte === 'L') joining = true;
      }
      tick();
    },
  };
}

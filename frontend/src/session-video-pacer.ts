type PendingFrame = { frame: VideoFrame; arrived: number; pts: number | null };

// Preserve two refreshes of headroom for 60 Hz bursts. There is no prefill:
// the first frame and any lone frame are always shown on the next refresh.
const MAX_FRAMES = 3;
// Three 60 Hz periods including alignment to the next display refresh.
const MAX_WAIT_MS = 51;
const IDLE_MS = 200;

/** Owns decoded NVENC frames until the next display refresh. Never skip
 * compressed H.264 deltas here: subsequent frames can reference them. */
export class SessionVideoPacer {
  private queue: PendingFrame[] = [];
  private raf: number | null = null;
  private lastPts: number | null = null;
  private lastArrival = 0;
  private interactiveUntil = 0;

  constructor(private readonly draw: (frame: VideoFrame) => void, private readonly refresh: () => void) {
    document.addEventListener('visibilitychange', this.visibility);
  }

  private visibility = () => {
    this.clear();
    if (!document.hidden) this.refresh();
  };

  clear(): void {
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    for (const { frame } of this.queue) frame.close();
    this.queue.length = 0;
    this.lastPts = null;
  }

  dispose(): void {
    document.removeEventListener('visibilitychange', this.visibility);
    this.clear();
  }

  input(): void {
    this.interactiveUntil = performance.now() + 120;
  }

  enqueue(frame: VideoFrame): void {
    if (document.hidden) { frame.close(); return; }
    const now = performance.now();
    // PTS is in microseconds on the encoder's clock, never wall time.
    const pts = Number.isSafeInteger(frame.timestamp) && frame.timestamp >= 0 ? frame.timestamp / 1000 : null;
    const previous = this.lastPts;
    if (previous !== null && pts !== null) {
      const elapsed = now - this.lastArrival;
      const delta = pts - previous;
      if (elapsed > IDLE_MS || delta > IDLE_MS || delta < 0) this.clear();
      else if (delta === 0 && pts > 0) { frame.close(); return; }
    }
    this.lastPts = pts;
    this.lastArrival = now;
    if (this.queue.length === MAX_FRAMES) this.queue.shift()!.frame.close();
    this.queue.push({ frame, arrived: now, pts });
    this.raf ??= requestAnimationFrame(this.present);
  }

  private present = () => {
    this.raf = null;
    if (document.hidden) { this.clear(); return; }
    const now = performance.now();
    // Age alone cannot detect an old burst arriving together. Also bound
    // distance to the latest source timestamp, and bypass buffering on input.
    while (this.queue.length > 1) {
      const oldest = this.queue[0];
      const behind = oldest.pts !== null && this.lastPts !== null ? this.lastPts - oldest.pts : 0;
      if (now >= this.interactiveUntil && now - oldest.arrived <= MAX_WAIT_MS && behind <= MAX_WAIT_MS) break;
      this.queue.shift()!.frame.close();
    }
    const next = this.queue.shift();
    if (next) this.draw(next.frame);
    if (this.queue.length) this.raf = requestAnimationFrame(this.present);
  };
}

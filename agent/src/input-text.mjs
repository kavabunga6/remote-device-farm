import { setTimeout as delay } from 'node:timers/promises';

// SDK Ctrl+V and scrcpy KEYCODE_PASTE finish asynchronously. Chrome can
// still be opening its editor. Delay the next clipboard write, not the first
// key: a socket acknowledgement does not confirm the app consumed the clip.
const FIRST_PASTE_INTERVAL_MS = 260;
const PASTE_INTERVAL_MS = 110;
const IDLE_INTERVAL_MS = 500;
const singlePrintableKey = /^[^\p{Cc}\p{Cs}]$/u;

export class InputText {
  constructor(now, wait = delay, nextPaste = -Infinity) {
    this.now = now;
    this.wait = wait;
    this.nextPaste = nextPaste;
    this.field = 0;
    this.lastField = -1;
  }

  // The input gate already owns ordering, freshness, cancellation and limits.
  // Join only contiguous, not-yet-dispatched keys with the same authority.
  // The original deadline must be at least as strict as every joined one.
  enqueue(params, meta, peer) {
    const tail = this.tail;
    this.tail = null;
    if (params?.kind === 'tap' || (params?.kind === 'touch' && params.action === 'down') ||
        (params?.kind === 'key' && (params.keyCode === 61 || params.keyCode === 66))) this.field++;
    const value = params?.text;
    if (params?.kind !== 'text' || typeof value !== 'string' || !value) return null;

    const single = singlePrintableKey.test(value);
    if (single && tail?.peer === peer && tail.generation === peer.generation &&
        tail.lastSeq + 1 === meta.seq && tail.deadline <= meta.deadline && tail.text.length + value.length <= 1000) {
      tail.text += value;
      tail.count++;
      tail.lastSeq = meta.seq;
      this.tail = tail;
      return tail;
    }
    // A trailing space or digit stays in its pending Unicode word. Pure
    // ASCII keystrokes still go directly through the keyboard, without paste.
    if (/^[ -~]$/.test(value)) return null;
    // A queued clip can expire before dispatch. Only a completed operation
    // can warm this field, even when a later focus change is already queued.
    const group = { text: value, count: 1, deadline: meta.deadline, field: this.field };
    if (single) {
      Object.assign(group, { peer, generation: peer.generation, lastSeq: meta.seq });
      this.tail = group;
    }
    return group;
  }

  remaining() { return Math.min(FIRST_PASTE_INTERVAL_MS, this.nextPaste - this.now()); }

  async ready(group) {
    const ms = this.remaining();
    if (ms > 0) await this.wait(ms);
    this.seal(group);
  }

  seal(group) {
    if (this.tail === group) this.tail = null;
  }

  sent(group, completed) {
    const now = this.now();
    const cold = !completed || group.field !== this.lastField || now - this.nextPaste >= IDLE_INTERVAL_MS;
    this.lastField = completed ? group.field : -1;
    this.nextPaste = now + (cold ? FIRST_PASTE_INTERVAL_MS : PASTE_INTERVAL_MS);
  }
}

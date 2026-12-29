import { once } from 'node:events';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { agentMessage } from './messages.mjs';
import { SocketReader } from './scrcpy-reader.mjs';

const RETRY_MS = 200;
export const PASTE_RECEIPT_BYTES = 9;

export async function within(promise, timeoutMs, label, signal) {
  let timer, cancel;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(agentMessage('agent.operationTimeout', { p0: label }))), timeoutMs);
    if (!signal) return;
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}

export async function connectPort(port, timeoutMs = 15000, signal) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  do {
    signal?.throwIfAborted();
    const socket = net.connect({ port, host: '127.0.0.1' });
    try {
      await within(once(socket, 'connect'), Math.max(1, deadline - Date.now()), 'scrcpy connect', signal);
      signal?.throwIfAborted();
      socket.setNoDelay(true);
      return socket;
    } catch (error) {
      socket.destroy();
      signal?.throwIfAborted();
      lastError = error;
      if (Date.now() >= deadline) break;
      await delay(Math.min(RETRY_MS, deadline - Date.now()), undefined, { signal });
    }
  } while (Date.now() < deadline);
  throw lastError;
}

// ADB can accept TCP before the device-side socket exists. Only the dummy byte
// confirms the remote server has accepted the connection.
export async function connectVideoPortWithHandshake(port, timeoutMs = 15000, signal, maxBufferBytes) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  do {
    let socket;
    try {
      socket = await connectPort(port, Math.max(1, deadline - Date.now()), signal);
      const reader = new SocketReader(socket, maxBufferBytes);
      const timeout = Math.min(2000, Math.max(1, deadline - Date.now()));
      const dummy = await within(reader.read(1), timeout, 'scrcpy handshake', signal);
      signal?.throwIfAborted();
      if (dummy[0] !== 0) throw new Error(agentMessage('agent.dummyByte', { p0: dummy[0] }));
      return { socket, reader };
    } catch (error) {
      socket?.destroy();
      signal?.throwIfAborted();
      lastError = error;
      if (Date.now() >= deadline) break;
      await delay(Math.min(RETRY_MS, deadline - Date.now()), undefined, { signal });
    }
  } while (Date.now() < deadline);
  throw new Error(agentMessage('agent.handshakeFailed', { p0: lastError?.message ?? '' }));
}

// Forward mode requires exactly this order. A failed handshake owns and closes
// every partial socket until the whole set is transferred to the stream.
export async function openScrcpyChannels(port, { controlOnly, audioOnly }, signal) {
  // The control-only handshake adds one dummy byte to a single paste receipt.
  const first = await connectVideoPortWithHandshake(port, controlOnly ? 3000 : undefined, signal,
    controlOnly ? PASTE_RECEIPT_BYTES + 1 : undefined);
  if (controlOnly) return { control: first.reader };
  if (audioOnly) return { audio: first.reader };
  let audio, control;
  try {
    audio = new SocketReader(await connectPort(port, undefined, signal));
    control = new SocketReader(await connectPort(port, undefined, signal), PASTE_RECEIPT_BYTES);
    return { video: first.reader, audio, control };
  } catch (error) {
    first.socket.destroy();
    audio?.socket.destroy();
    control?.socket.destroy();
    throw error;
  }
}

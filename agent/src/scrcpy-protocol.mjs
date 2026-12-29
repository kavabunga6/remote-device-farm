import { agentMessage } from './messages.mjs';
import { MAX_PACKET_BYTES, SocketReader } from './scrcpy-reader.mjs';
import { isStreamMaxSize, sdStreamSide } from './stream-resolution.mjs';

export { SocketReader };
export { connectPort, connectVideoPortWithHandshake, within } from './scrcpy-sockets.mjs';

const SCRCPY_VERSION = '5.1';
export const RESET_VIDEO_CONTROL_MESSAGE = Buffer.from([17]); // scrcpy v5.1 RESET_VIDEO
export const DEFAULT_SCRCPY_FPS = 60;
export const HIGH_SCRCPY_FPS = 120;

export function scrcpyDisplayInfo(output) {
  const display = String(output).split('\n').find(line =>
    /^\s*Display id 0:\s+DisplayInfo\{/.test(line) ||
    (/^\s*mBaseDisplayInfo=DisplayInfo\{/.test(line) && /,\s*displayId 0[,}]/.test(line)));
  if (!display) return null;

  const activeMode = /,\s*mode (\d+)\b/.exec(display)?.[1];
  const modeList = /,\s*(?:modes|supportedModes)\s*\[((?:\s*\{[^{}]*\},?)*)\s*\]/.exec(display)?.[1] ?? '';
  const modes = [...modeList.matchAll(/\{id=(\d+),\s*width=(\d+),\s*height=(\d+),\s*(?:fps|refreshRate)=(\d+(?:\.\d+)?)\b/g)];
  const current = modes.find(mode => mode[1] === activeMode);
  // scrcpy captures the logical display ("real" in DisplayInfo), which can
  // differ from the physical refresh mode after a wm size override.
  const real = /,\s*real (\d+) x (\d+)\b/.exec(display);
  if (current) {
    const [, , width, height] = current;
    const highRate = modes.some(mode => mode[2] === width && mode[3] === height && Number(mode[4]) >= 119.5);
    return { width: Number(real?.[1] ?? width), height: Number(real?.[2] ?? height),
      fps: highRate ? HIGH_SCRCPY_FPS : DEFAULT_SCRCPY_FPS };
  }
  const renderRate = /,\s*renderFrameRate (\d+(?:\.\d+)?)\b/.exec(display)?.[1];
  if (renderRate == null) return null;
  const fps = Number(renderRate) >= 119.5 ? HIGH_SCRCPY_FPS : DEFAULT_SCRCPY_FPS;
  return real ? { width: Number(real[1]), height: Number(real[2]), fps } : { fps };
}

export function scrcpyDisplayFps(output) {
  return scrcpyDisplayInfo(output)?.fps ?? null;
}

function serverCommand(serial, deviceServerPath, scid) {
  return ['-s', serial, 'shell', 'CLASSPATH=' + deviceServerPath, 'app_process', '/',
    'com.genymobile.scrcpy.Server', SCRCPY_VERSION, 'scid=' + scid.toString(16).padStart(8, '0'),
    'tunnel_forward=true', 'send_device_meta=false', 'send_dummy_byte=true'];
}

export function scrcpyControlArgs(serial, deviceServerPath, scid) {
  return [...serverCommand(serial, deviceServerPath, scid), 'log_level=warn', 'video=false', 'audio=false',
    'control=true', 'clipboard_autosync=false', 'power_on=false', 'cleanup=false'];
}

export function scrcpyServerArgs(serial, deviceServerPath, scid, audioCodec, audioOnly = false, maxFps = DEFAULT_SCRCPY_FPS, streamMaxSize, sdDisplay) {
  const command = serverCommand(serial, deviceServerPath, scid);
  if (audioOnly) return [...command, 'log_level=verbose', 'video=false', 'audio=true', 'control=false', 'audio_codec=' + audioCodec];
  // These arguments reach adb shell. Never interpolate unchecked values from a session.
  if (streamMaxSize !== undefined && !isStreamMaxSize(streamMaxSize)) throw new Error('invalid_stream_max_size');
  const prediction = sdDisplay && sdStreamSide(sdDisplay);
  // A fitting display needs no cap, including if its side isn't a multiple of 8.
  const autoSize = prediction && prediction !== Math.max(sdDisplay.width, sdDisplay.height) ? prediction : 0;
  return [...command, 'log_level=verbose', 'control=true', 'clipboard_autosync=false',
    'video_codec=h264', 'audio_codec=' + audioCodec,
    'max_size=' + (streamMaxSize ?? autoSize), ...(streamMaxSize === undefined ? [] : ['downsize_on_error=false']),
    `max_fps=${maxFps === HIGH_SCRCPY_FPS ? HIGH_SCRCPY_FPS : DEFAULT_SCRCPY_FPS}`, 'video_bit_rate=6000000',
    'video_codec_options=i-frame-interval:int=1'];
}

export function parseMediaHeader(header) {
  if (!Buffer.isBuffer(header) || header.length !== 12) throw new Error(agentMessage('agent.653f16499e77'));
  const packetSize = header.readUInt32BE(8);
  if (packetSize > MAX_PACKET_BYTES) throw new Error(agentMessage('agent.55b0b1c11639'));
  const ptsAndFlags = header.readBigUInt64BE(0);
  return {
    session: Boolean(ptsAndFlags & (1n << 63n)),
    config: Boolean(ptsAndFlags & (1n << 62n)),
    keyframe: Boolean(ptsAndFlags & (1n << 61n)),
    timestamp: Number(ptsAndFlags & ((1n << 61n) - 1n)),
    packetSize,
  };
}

export function parseAudioCodecHeader(header, requestedCodec) {
  if (!Buffer.isBuffer(header) || header.length !== 4) throw new Error(agentMessage('agent.b8ca0338ba26'));
  const status = header.readUInt32BE(0);
  if (status === 0) return { available: false, codec: null };
  if (status === 1) {
    const error = new Error(agentMessage('agent.codecFailed', { p0: requestedCodec }));
    error.code = 'SCRCPY_AUDIO_CODEC_ERROR';
    throw error;
  }
  const codec = header.toString('ascii').replace(/^\0+/, '');
  if (codec !== requestedCodec) throw new Error(agentMessage('agent.codecUnexpected', { p0: codec }));
  return { available: true, codec };
}

export function shouldRetryAac(error) {
  return error?.code === 'SCRCPY_AUDIO_CODEC_ERROR' ||
    /Could not create default audio encoder for opus|Failed to initialize audio\/opus/i.test(error?.message || '');
}

// scrcpy v5.1 INJECT_TOUCH_EVENT: type, action, pointer id, position,
// fixed-point pressure and two button masks (32 bytes, network byte order).
export function encodeTouchEvent({ action, x, y, pointerId = 0 }, width, height) {
  const actions = { down: 0, up: 1, move: 2 };
  if (!Object.hasOwn(actions, action)) throw new Error(agentMessage('agent.45a7afcab5b9'));
  if (!Number.isInteger(pointerId) || pointerId < 0 || pointerId > 9) throw new Error(agentMessage('agent.f4309a285e65'));
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192) {
    throw new Error(agentMessage('agent.fc8ecbf72def'));
  }
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
    throw new Error(agentMessage('agent.51d321a3854e'));
  }
  const message = Buffer.alloc(32);
  message[0] = 2;
  message[1] = actions[action];
  message.writeBigUInt64BE(BigInt(pointerId), 2);
  message.writeInt32BE(x, 10);
  message.writeInt32BE(y, 14);
  message.writeUInt16BE(width, 18);
  message.writeUInt16BE(height, 20);
  message.writeUInt16BE(action === 'up' ? 0 : 0xffff, 22);
  return message;
}

// scrcpy v5.1 control_msg.c: INJECT_KEYCODE is 14 bytes. Send the down/up
// pair in one write so other input cannot leave the key pressed between them.
export function encodeKeyPress(keyCode) {
  const code = Number(keyCode);
  if (!Number.isInteger(code) || code < 1 || code > 300) throw new Error(agentMessage('agent.690472e46a6e'));
  const message = Buffer.alloc(28);
  for (const [offset, action] of [[0, 0], [14, 1]]) {
    message[offset] = 0;
    message[offset + 1] = action;
    message.writeUInt32BE(code, offset + 2);
    // repeat and metastate remain zero, matching adb shell input keyevent.
  }
  return message;
}

function validateText(text) {
  if (typeof text !== 'string' || text.length > 1000 || /[\r\n\0]/.test(text)) throw new Error(agentMessage('agent.f4e60ac952ee'));
}

// Android's virtual keyboard map cannot generate arbitrary Unicode key codes.
// scrcpy SET_CLIPBOARD with paste requests one Android paste in the same message.
// A nonzero sequence requests an acknowledgement, never clipboard contents.
export function encodeLiveText(text, sequence = 0n) {
  validateText(text);
  if (/^[ -~]*$/.test(text)) return encodeTextInput(text);
  const bytes = Buffer.from(text, 'utf8');
  const message = Buffer.alloc(14 + bytes.length);
  message[0] = 9;
  message.writeBigUInt64BE(sequence, 1);
  message[9] = 1;
  message.writeUInt32BE(bytes.length, 10);
  bytes.copy(message, 14);
  return message;
}

export function encodeTextInput(text) {
  validateText(text);
  const packets = [];
  let parts = [];
  let length = 0;
  const flush = () => {
    if (!length) return;
    const header = Buffer.alloc(5);
    header[0] = 1; // INJECT_TEXT: byte length followed by unescaped UTF-8.
    header.writeUInt32BE(length, 1);
    packets.push(header, ...parts);
    parts = [];
    length = 0;
  };
  // v5.1 limits each INJECT_TEXT payload to 300 bytes. Preserve complete
  // code points and the existing 1000-character API limit without truncation.
  for (const character of text) {
    const bytes = Buffer.from(character, 'utf8');
    if (length + bytes.length > 300) flush();
    parts.push(bytes);
    length += bytes.length;
  }
  flush();
  return Buffer.concat(packets);
}

import WebSocket from 'ws';
import { createResourceAgentConnection } from './resource-agent-connection.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function browserChannels({ config, runtime, logger, getConnection }) {
  const media = new Map();
  function retireGeneration(state) {
    if (state.generation === undefined) return;
    state.retired.add(state.generation);
    if (state.retired.size > 8) state.retired.delete(state.retired.values().next().value);
  }

  function sendMedia(event) {
    const connection = getConnection();
    if (connection?.readyState !== WebSocket.OPEN ||
        !['video-config', 'video-frame', 'video-error'].includes(event?.type) ||
        typeof event.sessionId !== 'string' || !event.sessionId || event.sessionId.length > 64) return false;
    const { generation } = event;
    if (generation !== undefined && (typeof generation !== 'string' || !uuid.test(generation))) return false;
    if (event.type === 'video-config' && (event.codec !== 'h264' ||
        ![[1280, 720], [1600, 900], [1920, 1080]].some(([w, h]) => event.width === w && event.height === h) ||
        (event.frameRate !== undefined && (!Number.isInteger(event.frameRate) || event.frameRate < 15 || event.frameRate > 60)) ||
        typeof event.data !== 'string' || !event.data.length || event.data.length > 192 * 1024)) return false;
    let state = media.get(event.sessionId);
    if (!state) {
      if (media.size >= config.maxPending) return false;
      state = { needsKeyframe: true, retired: new Set() };
      media.set(event.sessionId, state);
    }
    if (state.retired.has(generation) || (generation === undefined && (state.generation !== undefined || state.retired.size))) return false;
    if (generation !== state.generation) {
      if (event.type !== 'video-config' && !(event.type === 'video-error' && state.generation === undefined && !state.terminal)) return false;
      retireGeneration(state);
      state.generation = generation;
      state.config = undefined;
      state.needsKeyframe = true;
      state.terminal = false;
    }
    if (state.terminal) return false;
    if (event.type === 'video-error') {
      state.terminal = true;
      state.config = undefined;
      try {
        connection.send(JSON.stringify({ type: 'video-error', sessionId: event.sessionId,
          ...(generation === undefined ? {} : { generation }), reason: 'browser_video_unavailable' }), () => {});
        return true;
      } catch { return false; }
    }
    if (event.type === 'video-config') { state.config = event; return true; }
    if (connection.bufferedAmount >= 256 * 1024 || (state.needsKeyframe && !event.keyframe)) {
      state.needsKeyframe = true;
      return false;
    }
    if (event.keyframe && !state.config) return false;
    try {
      state.needsKeyframe = false;
      const failed = error => { if (error) state.needsKeyframe = true; };
      // No application media queue: control/results always send directly. A dropped
      // delta invalidates its dependents; resume only with config followed by IDR.
      if (event.keyframe) connection.send(JSON.stringify(state.config), failed);
      connection.send(JSON.stringify(event), failed);
      return !state.needsKeyframe;
    } catch { state.needsKeyframe = true; return false; }
  }

  runtime.setMediaEmitter?.(sendMedia);
  runtime.setDevtoolsEmitter?.(event => {
    const connection = getConnection();
    if (connection?.readyState !== WebSocket.OPEN || connection.bufferedAmount >= 16 * 1024 * 1024 ||
        !['devtools-data', 'devtools-closed'].includes(event?.type) || !uuid.test(event.sessionId ?? '') || !uuid.test(event.channelId ?? '') ||
        (event.type === 'devtools-data' && (typeof event.data !== 'string' || Buffer.byteLength(event.data) > 8 * 1024 * 1024))) return false;
    const data = JSON.stringify(event);
    if (connection.bufferedAmount + Buffer.byteLength(data) > 16 * 1024 * 1024) return false;
    try { connection.send(data, error => { if (error) connection.terminate(); }); return true; }
    catch { connection.terminate(); return false; }
  });

  function stopMedia() {
    runtime.stopDevtools?.();
    media.clear();
    try { Promise.resolve(runtime.stopMedia?.()).catch(() => logger.warn('browser_video_cleanup_pending')); }
    catch { logger.warn('browser_video_cleanup_pending'); }
  }

  return {
    stop: stopMedia,
    report(message) {
      if (Array.isArray(message.activeSessions)) {
        const active = new Set(message.activeSessions.map(session => session.sessionId));
        for (const id of media.keys()) if (!active.has(id)) media.delete(id);
      }
    },
    command(message) {
      if (['stop', 'kill', 'stream-stop', 'stream-start'].includes(message.action)) {
        const state = media.get(message.sessionId);
        if (state && (state.generation !== undefined || state.retired.size)) {
          const starting = message.action === 'stream-start' && message.params?.relayMedia !== false;
          if (!starting || state.terminal) { retireGeneration(state); state.generation = undefined; }
          state.config = undefined;
          state.needsKeyframe = true;
          state.terminal = !starting;
        } else media.delete(message.sessionId);
      }
    },
    errorCode(action, error) {
      if (typeof action === 'string' && action.startsWith('devtools-') && error?.code === 'browser_devtools_unavailable')
        return 'browser_devtools_unavailable';
    },
  };
}

export function createBrowserAgentConnection(options) {
  return createResourceAgentConnection({ ...options, channels: browserChannels });
}

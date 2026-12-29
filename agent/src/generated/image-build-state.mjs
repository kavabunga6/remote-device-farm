// Wire states shared by the broker, the web UI and the standalone agent.
// Cancellation is pending until the worker has confirmed the terminal state.
export const MAX_IMAGE_JOBS = 50;
export const validImageJobId = id => typeof id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(id);
const cancellable = new Set(['queued', 'building', 'validating', 'pushing']);
const terminal = new Set(['cancelled', 'done', 'failed']);

export const canCancelImageBuild = state => cancellable.has(state);
export const activeImageBuild = state => state === 'cancelling' || canCancelImageBuild(state);
export const finishedImageBuild = state => terminal.has(state);
export const validImageBuildState = state => activeImageBuild(state) || finishedImageBuild(state);

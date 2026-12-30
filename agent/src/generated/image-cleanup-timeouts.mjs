// The batch owns one deadline, including rechecks and every Docker alias.
// Leave time to return the final result over IPC, then over the broker link.
export const CACHE_CLEANUP_TIMEOUT_MS = 24 * 60 * 60_000;
export const CACHE_CLEANUP_IPC_MS = CACHE_CLEANUP_TIMEOUT_MS + 60_000;
export const CACHE_CLEANUP_RPC_MS = CACHE_CLEANUP_IPC_MS + 60_000;

// Inventory reads fetch images then containers. Keep all transport deadlines
// above both Docker calls without making the browser wait for a deletion.
export const CACHE_LIST_DOCKER_MS = 2 * 60_000;
export const CACHE_LIST_IPC_MS = 2 * CACHE_LIST_DOCKER_MS + 20_000;
export const CACHE_LIST_RPC_MS = CACHE_LIST_IPC_MS + 10_000;
export const CACHE_LIST_HTTP_MS = CACHE_LIST_RPC_MS + 30_000;

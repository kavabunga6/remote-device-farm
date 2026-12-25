/** One key per logical request. Local HTTP origins may lack randomUUID. */
export function requestKey(): string {
  return crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
}

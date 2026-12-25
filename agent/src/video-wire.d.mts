export const VIDEO_PROTOCOL: 'rdf.video.v1';
export function encodeVideoFrame(event: Record<string, unknown>): Buffer | undefined;
export function decodeVideoFrame(packet: Buffer): Record<string, unknown> | undefined;
export function legacyVideoJson(event: Record<string, unknown>): string;

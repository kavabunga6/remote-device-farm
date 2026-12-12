export const IOS_BINARY: 'ios-h264-v1';
export const IOS_CHUNK_BYTES: number;
export const IOS_READ_AHEAD: number;
export function decodeIosReply(packet: Buffer): { id: string; data: Buffer } | undefined;
export function encodeIosReply(message: {id: string; action: string; params?: Record<string, unknown>}, result: {data?: unknown}): Buffer | undefined;

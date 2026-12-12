export function validIosControl(params: unknown): params is { action: 'connect' | 'tap' | 'swipe' | 'touch' | 'home' | 'settings' | 'text' | 'rotate' } & Record<string, unknown>;

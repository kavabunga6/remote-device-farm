export type ImageBuildState = 'queued' | 'building' | 'validating' | 'pushing' | 'cancelling' | 'cancelled' | 'done' | 'failed';
export const MAX_IMAGE_JOBS: number;
export function validImageJobId(id: unknown): id is string;
export function canCancelImageBuild(state: unknown): boolean;
export function activeImageBuild(state: unknown): boolean;
export function finishedImageBuild(state: unknown): boolean;
export function validImageBuildState(state: unknown): state is ImageBuildState;

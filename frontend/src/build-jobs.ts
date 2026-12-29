import type { BuildJob, BuildSnapshot, CatalogImage } from './images-api';

const cancellable = new Set<BuildJob['state']>(['queued', 'building', 'validating', 'pushing']);
export function canCancelBuild(job: BuildJob) {
  return cancellable.has(job.state);
}

export function activeBuild(job: BuildJob) {
  return job.state === 'cancelling' || canCancelBuild(job);
}

// The builder retains completed jobs across removals and registry changes.
// Only the catalog for the selected registry can confirm an available image.
export function catalogBuild(image: CatalogImage, job: BuildJob | undefined, address: string | null, checking: boolean) {
  const active = !!job && activeBuild(job);
  const completed = job?.state === 'done';
  const state = checking && completed ? 'checking' : job?.state === 'cancelling' ? 'cancelling'
    : active ? 'building' : job?.state === 'failed' || job?.state === 'cancelled' ? job.state
      : image.built ? 'built' : 'missing';
  const historyOnly = completed && (!image.built || checking || (!!job.digest && job.digest !== image.digest));
  const needsProfile = image.built && !active && !checking && !image.profiles.length;
  const disabledProfiles = image.built && !active && !checking ? image.profiles.filter(profile => !profile.enabled) : [];
  const reference = needsProfile && address && image.tag && image.digest && /^sha256:[0-9a-f]{64}$/.test(image.digest)
    ? address + '/rdf-emulator:' + image.tag + '@' + image.digest : undefined;
  return { state, active, statusJob: completed ? undefined : job, historyOnly, needsProfile, disabledProfiles, reference };
}

// Reject incomplete responses as a whole so they cannot erase the last known queue.
function validJobs(jobs: unknown): jobs is BuildJob[] {
  if (!Array.isArray(jobs)) return false;
  const ids = new Set<string>();
  for (const job of jobs) {
    if (!job || typeof job.id !== 'string' || !job.id || ids.has(job.id) ||
        typeof job.package !== 'string' || !job.package ||
        !(activeBuild(job) || ['done', 'cancelled', 'failed'].includes(job.state)) ||
        (job.log != null && (!Array.isArray(job.log) || job.log.some((line: unknown) => typeof line !== 'string')))) return false;
    ids.add(job.id);
  }
  return true;
}

export function validBuildSnapshot(snapshot: BuildSnapshot, pinnedHost?: string) {
  if (!snapshot || !validJobs(snapshot.jobs)) return false;
  const { builder, jobs, recorded } = snapshot;
  if (pinnedHost) return builder?.id === pinnedHost;
  if (!Array.isArray(recorded) || !recorded.every(id => typeof id === 'string')) return false;
  return builder === null ? !jobs.length && !recorded.length :
    typeof builder?.id === 'string' && !!builder.id && typeof builder.name === 'string';
}

// The agent returns newest first. Show running work first and waiters in FIFO order.
// Distinct attempts may have the same package, so selection and positions use job IDs.
export function buildQueue(jobs: readonly BuildJob[]) {
  const running: BuildJob[] = [], waiting: BuildJob[] = [];
  const positions = new Map<string, number>();
  for (let i = jobs.length - 1; i >= 0; i--) {
    const job = jobs[i];
    if (job.state === 'queued') positions.set(job.id, waiting.push(job));
    else if (activeBuild(job)) running.push(job);
  }
  return { jobs: running.concat(waiting), positions };
}

// A slow cancel response must not restore a job already completed by a poll,
// nor replace the snapshot of another job cancelled at the same time.
export function applyBuildUpdate(jobs: BuildJob[], update: BuildJob): BuildJob[] {
  return jobs.map(job => job.id === update.id && activeBuild(job) ? update : job);
}

export type BuildPublication = { jobs: BuildJob[]; registered: boolean };

// Inventory reads supersede each other. Keep all pending manifests and
// the need to refresh profiles until one current read has finished.
export function mergePublication(pending?: BuildPublication, next?: BuildPublication) {
  if (!pending || !next) return pending ?? next;
  const jobs = new Map([...pending.jobs, ...next.jobs].map(job => [job.digest || job.id, job]));
  return { jobs: [...jobs.values()], registered: pending.registered || next.registered };
}

// A successful push changes the registry. The later server receipt changes the
// catalog and profile links. Coalesce both events if they arrive in one poll.
export function buildPublication(previous: BuildSnapshot | null, next: BuildSnapshot): BuildPublication | undefined {
  if (!next.builder) return;
  const prior = previous?.builder?.id === next.builder.id ? previous : null;
  const done = new Set(prior?.jobs.filter(job => job.state === 'done').map(job => job.id));
  const known = new Set(prior?.recorded);
  const receipts = new Set(next.recorded);
  const observed = Date.parse(next.observedAt);
  const jobs = next.jobs.filter(job => {
    if (job.state !== 'done') return false;
    // The first status can arrive after a concurrent first inventory read.
    // Avoid re-reading the whole repository for historical builds on every visit.
    if (!previous) return !!job.finishedAt && Math.abs(observed - Date.parse(job.finishedAt)) <= 20_000;
    return !done.has(job.id) || (receipts.has(job.id) && !known.has(job.id));
  });
  if (jobs.length) return { jobs, registered: jobs.some(job => receipts.has(job.id)) };
}

// The server reconciles a push every 15 seconds. Keep checking briefly after
// the last active job leaves the queue, even when the initial snapshot was late.
export function waitingForReceipt(snapshot: BuildSnapshot) {
  const receipts = new Set(snapshot.recorded);
  return snapshot.jobs.some(job => job.state === 'done' && !receipts.has(job.id));
}

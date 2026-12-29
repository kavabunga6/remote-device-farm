import { t } from './i18n';
import type { Host, Profile, SessionLaunchOptions } from './api';
import { effectiveLaunchProfile, LAUNCH_RESOURCE_LIMITS, launchResourceError } from './launch-options';
import { effectiveProfileMemory } from './profile-catalog';
import { memoryLabel } from './profile-metadata';
import { emulatorCpu } from './node-capacity';

export type LaunchMode = 'software' | 'nvidia';
export type LaunchIssue = { code: string; message: string; remedy: string; href?: string; action?: string };
export type LaunchReadiness = {
  state: 'ready' | 'busy' | 'blocked';
  issues: LaunchIssue[];
  host?: Host;
  nodes: Array<{ host: Host; issues: LaunchIssue[] }>;
};

export const profileSettingsHref = (id: string): string =>
  '#/admin/profiles?profile=' + encodeURIComponent(id);
const nodeSettingsHref = (id: string): string => '#/admin/nodes?host=' + encodeURIComponent(id);
const hasImage = (image: string | null | undefined): boolean => Boolean(image?.trim());
export const hostSupportsGpu = (host: Host, support: 'cuda' | 'gpu'): boolean => host.gpuCapabilities
  ? host.gpuCapabilities.includes(support)
  : support === 'cuda' ? host.nvidiaGpuAvailable === true : host.driGpuAvailable === true;
export const hostGpuBackend = (host: Host): 'cuda' | 'gpu' | null =>
  hostSupportsGpu(host, 'cuda') ? 'cuda' : hostSupportsGpu(host, 'gpu') ? 'gpu' : null;
const freeSlots = (host: Host): number => Math.max(0, host.maxSessions - host.activeSessions);
const nodeIssue = (host: Host, code: string, message: string, remedy: string): LaunchIssue =>
  ({ code, message, remedy, href: nodeSettingsHref(host.id), get action() { return t('ui.d72a02dc6d33'); } });
const named = (host: Host, issue: LaunchIssue): LaunchIssue => ({ ...issue, message: host.name + ': ' + issue.message });

export function profileLaunchIssues(profile: Profile | undefined, mode: LaunchMode, options: SessionLaunchOptions = {}): LaunchIssue[] {
  if (!profile) return [{ code: 'profile_missing', message: t('ui.ec94bd140d72'), remedy: t('ui.da553d61a88a') }];
  const issues: LaunchIssue[] = [];
  const issue = (code: string, message: string, remedy: string): LaunchIssue =>
    ({ code, message, remedy, href: profileSettingsHref(profile.id), action: t('ui.bb491331425a') });
  if (profile.enabled === false) issues.push(issue('profile_disabled', t('ui.49cd221882bd'),
    t('ui.8e3cfbea6fb8')));
  if (!hasImage(profile.image)) issues.push(issue('profile_image_missing',
    t('ui.6121d4951101'),
    t('ui.531013f899d7')));
  const effective = effectiveLaunchProfile(profile, options);
  const memory = effectiveProfileMemory(effective, mode);
  const { cpu, memoryMb } = LAUNCH_RESOURCE_LIMITS;
  if (!Number.isInteger(effective.cpu) || Number(effective.cpu) < cpu.min || Number(effective.cpu) > cpu.max ||
      !Number.isInteger(memory) || Number(memory) < memoryMb.min || Number(memory) > memoryMb.max) issues.push(issue('profile_resources_invalid',
    t('ui.3fcee739ef45'),
    t('ui.9ab933f6d811')));
  const resourceError = launchResourceError(profile, options, true);
  if (resourceError) issues.push(issue('launch_resources_invalid', resourceError, t('ui.4b179cc33c5b')));
  return issues;
}

// Match assertProfileHostArchitecture on the server. Empty legacy metadata does not invent a restriction.
function architectureMatches(profile: Profile, host: Host): boolean {
  const architecture = host.architecture?.toLowerCase() ?? '';
  const accepted = ['x64', 'x86_64', 'amd64'].includes(architecture) ? ['x86', 'x86_64']
    : ['arm64', 'aarch64'].includes(architecture) ? ['arm64-v8a'] : null;
  const abis = profile.abi?.split(',').map(value => value.trim()).filter(Boolean) ?? [];
  return !accepted || !abis.length || abis.some(abi => accepted.includes(abi));
}

/** Compatibility and availability; occupied slots are handled separately so a valid request can queue. */
export function hostLaunchIssues(profile: Profile | undefined, host: Host, mode: LaunchMode, privileged = false, options: SessionLaunchOptions = {}): LaunchIssue[] {
  return issuesForHost(profile && effectiveLaunchProfile(profile, options), host, mode, privileged, options, emulatorCpu(host));
}

function issuesForHost(effective: Profile | undefined, host: Host, mode: LaunchMode, privileged: boolean,
  options: SessionLaunchOptions, cpu: ReturnType<typeof emulatorCpu>): LaunchIssue[] {
  const issues: LaunchIssue[] = [];
  if (host.providers?.some(provider => provider.kind === 'emulator' && provider.status === 'unavailable')) {
    issues.push(nodeIssue(host, 'provider_unavailable', t('api.provider_unavailable'), t('providers.unavailableHint')));
  }
  if (host.disabled) issues.push(nodeIssue(host, 'host_disabled', t('ui.da96a62f49ba'),
    t('ui.6c3bb15db73e')));
  if (host.status !== 'online') issues.push(nodeIssue(host, 'host_offline', t('ui.e97506a30a79'),
    t('ui.3e3a7539d9bf')));
  // Older inventories may omit the timestamp. The server always checks freshness and the live connection.
  else if (host.lastSeenAt) {
    const heartbeat = Date.parse(host.lastSeenAt);
    if (!Number.isFinite(heartbeat) || Date.now() - heartbeat > 45_000) issues.push(nodeIssue(host, 'host_stale',
      t('ui.c60b86dd667f'), t('ui.2c7a71467af3')));
  }
  if (host.status === 'online' && !host.disabled && host.maxSessions <= 0) issues.push(nodeIssue(host, 'host_no_capacity',
    t('ui.c9ea189dc21c'), t('ui.04657fbe0f52')));
  if (effective && !architectureMatches(effective, host)) issues.push(nodeIssue(host, 'host_architecture',
    t('copy.launch-readiness.b5b64f92', { p0: effective.abi, p1: host.architecture }),
    t('ui.532ef516e6e1')));
  if (mode === 'nvidia' && !hostGpuBackend(host)) issues.push(nodeIssue(host, 'host_gpu_unavailable',
    t('ui.b50c5958d488'),
    t('ui.ebc7be492d72')));
  if (effective) {
    const memory = effectiveProfileMemory(effective, mode);
    if (cpu && effective.cpu != null && effective.cpu > cpu.budget) {
      issues.push({ code: 'host_cpu_exceeded', message: t('api.host_cpu_exceeded', { p0: cpu.budget }), remedy: t('cpu.reduce') });
    } else if ((effective.cpu != null && effective.cpu > host.slotCpu) || (memory != null && memory > host.slotMemoryMb)) {
      issues.push(nodeIssue(host, 'host_resources',
        t('ui.58a6a639ad19', { p0: mode === 'nvidia' ? t('ui.47cac4fd3319') : '', p1: effective.cpu ?? '—', p2: memoryLabel(memory), p3: host.slotCpu, p4: memoryLabel(host.slotMemoryMb) }),
        t('ui.cd2862dea854')));
    }
  }
  if (options.proxyOnly && !host.androidProxyOnly) issues.push(nodeIssue(host, 'android_proxy_unavailable',
    t('androidProxy.unsupported'), t('androidProxy.upgrade')));
  if ((options.quickBoot || options.snapshots) && !host.androidSnapshots) issues.push(nodeIssue(host, 'snapshots_unavailable',
    t('boot.unavailable'), t('boot.upgrade')));
  if (options.display && host.androidCustomDisplay !== true) issues.push(nodeIssue(host, 'display_unavailable',
    t('display.unsupported'), t('display.upgrade')));
  if (options.model && host.androidHardwareModels !== true) issues.push(nodeIssue(host, 'hardware_unavailable',
    t('hardware.unsupported'), t('hardware.upgrade')));
  if (privileged && host.privilegedEmulatorsAllowed !== true) issues.push(nodeIssue(host, 'host_privileged_unavailable',
    t('ui.7323446f47d6'),
    t('ui.bfd5b7899496')));
  // policyPending alone is not a server admission failure: continue using the reported effective slots.
  return issues;
}

const busyIssue = (host: Host): LaunchIssue => ({ code: 'slots_busy', get message() { return t('ui.5293ac418993'); },
  get remedy() { return t('ui.1f0e24903ccc'); }, href: nodeSettingsHref(host.id), get action() { return t('ui.d72a02dc6d33'); } });

// In automatic mode raising CPU can move the launch to a larger node. Keep
// occupied nodes eligible for the queue, but never offer an impossible size.
export function launchCpuLimit(readiness: LaunchReadiness, manualHost?: Host, memoryMb = 0) {
  const candidates = manualHost ? [manualHost] : readiness.nodes
    .filter(node => memoryMb <= node.host.slotMemoryMb && node.issues.every(issue =>
      ['host_resources', 'host_cpu_exceeded', 'host_cpu_busy', 'slots_busy'].includes(issue.code)))
    .map(node => node.host);
  if (!candidates.length && readiness.host) candidates.push(readiness.host);
  const { max } = LAUNCH_RESOURCE_LIMITS.cpu;
  return candidates.length ? Math.max(...candidates.map(host =>
    Math.min(max, host.slotCpu, emulatorCpu(host)?.budget ?? max))) : max;
}

export function launchReadiness(profile: Profile | undefined, hosts: Host[], mode: LaunchMode,
  hostId = '', privileged = false, options: SessionLaunchOptions = {}): LaunchReadiness {
  const profileIssues = profileLaunchIssues(profile, mode, options);
  const effective = profile && effectiveLaunchProfile(profile, options);
  const requested = effective?.cpu ?? 0;
  const evaluated = hosts.map(host => {
    const cpu = emulatorCpu(host);
    const issues = issuesForHost(effective, host, mode, privileged, options, cpu);
    const busy = cpu && requested > cpu.free
      ? { code: 'host_cpu_busy', message: t('api.host_cpu_busy', { p0: cpu.free }), remedy: t('ui.1f0e24903ccc') }
      : freeSlots(host) <= 0 ? busyIssue(host) : undefined;
    return { host, issues, busy };
  });
  const nodes = evaluated.map(({ host, issues, busy }) => ({ host,
    issues: (issues.length || !busy ? issues : [busy]).map(issue => named(host, issue)) }));
  const candidates = hostId ? evaluated.filter(entry => entry.host.id === hostId) : evaluated;
  if (!candidates.length) {
    const issue: LaunchIssue = hostId
      ? { code: 'host_missing', message: t('ui.d3b726d16fb7'), remedy: t('ui.a0d0a90f90d5'), href: '#/admin/nodes', action: t('ui.1331496bcf5d') }
      : { code: 'hosts_missing', message: t('ui.44b27e4b1942'), remedy: t('ui.056f460bb0fc'), href: '#/admin/nodes', action: t('ui.1331496bcf5d') };
    return { state: 'blocked', issues: [...profileIssues, issue], nodes };
  }
  const compatible = candidates.filter(entry => !entry.issues.length);
  const ready = compatible.find(entry => !entry.busy);
  if (!profileIssues.length && ready) return { state: 'ready', issues: [], host: ready.host, nodes };
  const waiting = compatible[0];
  if (!profileIssues.length && waiting?.busy) return { state: 'busy', issues: [named(waiting.host, waiting.busy)], host: waiting.host, nodes };
  const gpuCandidates = mode === 'nvidia' ? candidates.filter(entry => hostGpuBackend(entry.host)) : [];
  const closest = (gpuCandidates.length ? gpuCandidates : candidates).reduce((best, entry) => entry.issues.length < best.issues.length ? entry : best);
  return { state: 'blocked', issues: [...profileIssues, ...closest.issues.map(issue => named(closest.host, issue))], host: closest.host, nodes };
}

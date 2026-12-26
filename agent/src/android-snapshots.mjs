import { execInContainer, runSnapshotConsole } from './emu-console.mjs';
import { verifyDisk } from './virtual-disk.mjs';
import { SNAPSHOT_LIMIT, validSnapshotName, validateSnapshotCommand } from './snapshot-options.mjs';

// Check the actual AVD filesystem, not the free space in the agent container.
// A partially saved directory is never permission to overwrite an existing name.
const READ_INDEX = `
set -eu
export LC_ALL=C
root=/rdf-data/device/avd/rdf.avd/snapshots
for part in /rdf-data/device /rdf-data/device/avd /rdf-data/device/avd/rdf.avd "$root"; do
  [[ ! -L "$part" && ( ! -e "$part" || -d "$part" ) ]]
done
df -Pk /rdf-data | awk 'NR == 2 { print $4 }'
if [[ -L /android-home/.rdf-snapshot-readonly || -e /android-home/.rdf-snapshot-readonly ]]; then
  echo readonly
else
  echo writable
fi
shopt -s nullglob
for dir in "$root"/rdf_*; do
  name=\${dir##*/rdf_}
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$ ]] || continue
  state=partial
  # The console saves named snapshots with ram.bin. A mapped Quick Boot
  # image alone does not establish that the named snapshot is complete.
  if [[ ! -L "$dir" && -d "$dir" && ! -L "$dir/ram.img" && ! -L "$dir/ram.img.dirty" && ! -e "$dir/ram.img.dirty" ]]; then
    state=complete
    for file in "$dir/snapshot.pb" "$dir/ram.bin" "$dir/textures.bin"; do
      if [[ -L "$file" || ! -f "$file" || ! -s "$file" ]]; then state=partial; break; fi
    done
  fi
  bytes=""
  if [[ "$state" == complete && "\${1:-}" == 1 ]]; then
    # Allocation is optional telemetry. Keep it out of mutation and verification paths.
    if usage=$(timeout -k 0.1 0.35 du -sx -B1 -- "$dir" 2>/dev/null); then
      bytes=" \${usage%%[[:space:]]*}"
    fi
  fi
  printf '%s %s%s\\n' "$state" "$name" "$bytes"
done
`;

async function inventory(docker, id, budget, includeSizes = false) {
  const consoleText = await runSnapshotConsole(docker, id, { action: 'list' }, budget(5000));
  const result = await execInContainer(docker, id, ['bash', '-c', READ_INDEX, 'rdf-index', includeSizes ? '1' : '0'], [], budget(4000), 1024);
  if (result.exitCode !== 0 || result.truncated) throw new Error('snapshot_unconfirmed');
  const [free, mode, ...rows] = result.stdout.trimEnd().split('\n');
  const freeKiB = Number(free);
  if (!['readonly', 'writable'].includes(mode) || !Number.isSafeInteger(freeKiB) || !/^\d+$/.test(free)) {
    throw new Error('snapshot_unconfirmed');
  }
  // An interrupted save can leave the console and volume out of sync. Either
  // source reserves the name and quota, but only their intersection is usable.
  const listed = new Set([...consoleText.matchAll(/(?<![A-Za-z0-9_-])rdf_([A-Za-z0-9_-]+)/g)].map(m => m[1]));
  const reserved = new Set(listed);
  const names = [];
  const sizes = [];
  for (const row of rows) {
    const [state, name, used, extra] = row.split(' ');
    if (extra !== undefined || (used !== undefined && (!includeSizes || !/^\d+$/.test(used) ||
        !Number.isSafeInteger(Number(used)))) || !['complete', 'partial'].includes(state) || !validSnapshotName(name)) {
      throw new Error('snapshot_unconfirmed');
    }
    reserved.add(name);
    if (state === 'complete' && listed.has(name)) {
      names.push(name);
      if (used !== undefined) sizes.push([name, Number(used)]);
    }
  }
  return { names: names.sort(), reserved, freeKiB, mode, sizes };
}

async function writer(control, { sessionId, containerId, virtualDevice }) {
  const { config, docker } = control;
  const id = await control.runningContainerId(sessionId, () => 'snapshot_unavailable');
  if (id !== containerId || !virtualDevice) throw new Error('snapshot_unavailable');
  const detail = await docker.inspect(id);
  const env = detail.Config?.Env ?? [];
  if (detail.Id !== id || !detail.State?.Running || detail.Config?.Labels?.['remote-device-farm.session'] !== sessionId ||
      !env.includes('RDF_SNAPSHOTS=1')) throw new Error('snapshot_unavailable');
  await verifyDisk(docker, detail, config.agentId, virtualDevice, config.trustedPrefixes);
  const ramMb = Number(env.find(value => value.startsWith('RDF_RAM_MB='))?.slice('RDF_RAM_MB='.length));
  if (!Number.isInteger(ramMb) || ramMb < 1024 || ramMb > 65536) throw new Error('snapshot_unavailable');
  // Keep the 1 GiB volume floor plus space for a Quick Boot save on exit.
  return { id, requiredKiB: (1024 + ramMb * (env.includes('RDF_QUICK_BOOT=1') ? 2 : 1)) * 1024 };
}

// Called under the same session lock as stop. Never replay a mutation on
// timeout or a lost confirmation; a subsequent list reconciles the result.
export async function androidSnapshots(control, request, signal) {
  const { params } = request;
  const { action, name } = validateSnapshotCommand(params);
  // Writing a multi-GiB VM can take longer than ordinary console commands.
  const deadline = Date.now() + (action === 'save' ? 125_000 : 50_000);
  const budget = maximum => {
    signal?.throwIfAborted();
    const left = Math.min(maximum, deadline - Date.now());
    if (left < 3000) throw new Error('snapshot_unconfirmed');
    return left;
  };
  const { docker } = control;
  const { id, requiredKiB } = await writer(control, request);
  const { names, reserved, freeKiB, mode, sizes } = await inventory(docker, id, budget, action === 'list');
  if (action === 'list') return { snapshots: names, ...(sizes.length && { snapshotSizes: Object.fromEntries(sizes) }) };
  if (action === 'save') {
    if (mode === 'readonly') throw new Error('snapshot_unavailable');
    if (names.includes(name)) throw new Error('snapshot_exists');
    if (reserved.has(name)) throw new Error('snapshot_unconfirmed');
    if (reserved.size >= SNAPSHOT_LIMIT) throw new Error('snapshot_limit');
    if (freeKiB < requiredKiB) throw new Error('snapshot_space');
  } else if (!names.includes(name)) throw new Error('snapshot_missing');
  await runSnapshotConsole(docker, id, params, budget(action === 'save' ? 105_000 : 30_000));
  const after = await inventory(docker, id, budget);
  if (action === 'save' ? !after.names.includes(name) : after.reserved.has(name)) throw new Error('snapshot_unconfirmed');
  return { ok: true };
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { canResume, confirmedDiskStart } from '../src/recovery-identity.js';

test('direct replies and recovery reports require the same disk, owner, image and boot proof', () => {
  const identity = { id: 'disk', ownerId: 'owner', imageDigest: 'sha256:' + 'b'.repeat(64) };
  const lease = {
    id: 'lease', host_id: 'node', state: 'starting' as const, owner_user_id: identity.ownerId,
    disk_mode: 'saved', launch_image: 'registry/rdf-emulator@' + identity.imageDigest,
  };
  const binding = {
    request_id: lease.id, owner_user_id: identity.ownerId, disk_id: identity.id, pinned_image: lease.launch_image,
  };
  const proofs = [
    identity, undefined, null, {}, { ...identity, id: 'other' }, { ...identity, ownerId: 'other' },
    { ...identity, imageDigest: 'sha256:' + 'c'.repeat(64) },
  ];
  for (const virtualDevice of proofs) {
    for (let flags = 0; flags < 16; flags++) {
      const report = {
        virtualDevice, networkEnabled: null, bootReady: !(flags & 1), preparing: !!(flags & 2),
        recoveryPending: !!(flags & 4), containerId: flags & 8 ? '' : 'container',
      };
      const allowed = virtualDevice === identity && flags === 0;
      assert.equal(confirmedDiskStart(identity, report), allowed);
      assert.equal(canResume(lease, report, binding), allowed);
    }
  }
  for (const length of [0, 1, 63, 65]) {
    const invalid = { ...identity, imageDigest: 'sha256:' + 'b'.repeat(length) };
    assert.equal(confirmedDiskStart(invalid, { virtualDevice: invalid, bootReady: true, containerId: 'container' }), false);
  }
});

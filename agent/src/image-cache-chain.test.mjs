import assert from 'node:assert/strict';
import test from 'node:test';
import { ImageCache } from './image-cache.mjs';
import { validateControlRequest } from './control-ipc.mjs';
import { AgentControl } from './agent-control.mjs';
import { EmulatorProvider } from './providers/emulator.mjs';
import { ProviderRegistry } from './providers/registry.mjs';
import { dispatchNodeAction } from './command-dispatch.mjs';

const sha = n => 'sha256:' + n.toString(16).padStart(64, '0');
const config = { agentId: 'cache-graph', slots: 1, allowedPrefixes: [] };
const label = { 'remote-device-farm.contract': 'emulator-v1', 'remote-device-farm.system-image': 'system-images;android-36;default;x86_64' };

function fixture(parents) {
  const images = parents.map((parent, i) => ({
    Id: sha(i), ParentId: parent == null ? '' : sha(parent), Labels: label, Size: 1000 + i,
    RepoTags: i === 0 ? ['external:base'] : [], RepoDigests: [],
  }));
  const containers = [], deleted = [];
  const docker = {
    async request(method, path) {
      if (path === '/containers/json?all=true') return containers;
      if (path.startsWith('/images/json?')) {
        const query = new URL(path, 'http://docker').searchParams;
        assert.deepEqual(JSON.parse(query.get('filters')), { label: ['remote-device-farm.contract=emulator-v1'] });
        return images.filter(row => query.get('all') === 'true' || row.RepoTags.length || !images.some(other => other.ParentId === row.Id));
      }
      assert.equal(method, 'DELETE');
      assert.ok(path.endsWith('?force=false&noprune=true'));
      const id = decodeURIComponent(path.split('/')[2].split('?')[0]);
      const index = images.findIndex(row => row.Id === id);
      assert.notEqual(index, -1);
      assert.ok(!images.some(other => other.ParentId === id));
      deleted.push(id);
      if (!docker.keep) images.splice(index, 1);
      return [{ Untagged: id }];
    },
  };
  return { cache: new ImageCache(docker), docker, images, deleted, containers };
}

test('four exposed images lead to six hidden parents and a protected base without a recursive Docker delete', async () => {
  const f = fixture([null, 0, 1, 2, 3, 0, 0, 0, 7, 8, 9]);
  f.images.push({ ...f.images[0], Id: sha(100), Labels: {} });
  const first = await f.cache.list();
  assert.deepEqual(first.items.map(i => i.id), [0, 4, 5, 6, 10].map(sha));
  assert.deepEqual(first.intermediates.map(i => i.id), [1, 2, 3, 7, 8, 9].map(sha));
  assert.equal(first.items[1].parentId, sha(3));
  assert.deepEqual(first.items[0].blockers, ['foreignAlias']);
  await assert.rejects(f.cache.remove([sha(3)], []));
  for (const n of [4, 5, 6, 10, 3, 9, 2, 8, 1, 7]) {
    const id = sha(n);
    assert.deepEqual(await f.cache.remove([id], [], undefined, undefined, true), { removed: [id], failed: [] });
  }
  assert.deepEqual((await f.cache.list()).items.map(i => i.id), [sha(0)]);
  assert.deepEqual(f.images.map(i => i.Id), [sha(0), sha(100)]);
  assert.equal(new Set(f.deleted).size, 10);
});

test('container names cannot spoof the workload and a role never authorizes removal', async () => {
  for (const [role, session, managed, expected, readAhead] of [
    ['image-validation', null, true, 'read-ahead', 'true'], ['other', null, true, undefined, 'true'],
    ['image-validation', null, true, 'image-validation'], [undefined, 'session-1', true, 'emulator'],
    ['other', 'session-2', true, undefined], [undefined, 'session-3', false, undefined],
    [undefined, null, true, undefined], ['shared-xorg', 'session-4', true, undefined],
  ]) {
    const f = fixture([null, 0]);
    f.containers.push({ ImageID: sha(1), Id: 'holder', Names: ['/rdf-xorg-misleading-name'], State: 'exited', Labels: {
      'remote-device-farm.role': role, 'remote-device-farm.managed': String(managed),
      'remote-device-farm.session': session, secret: 'private-label',
      'remote-device-farm.read-ahead': readAhead,
    } });
    const item = (await f.cache.list()).items[1];
    assert.equal(item.containerDetails[0].workload, expected);
    assert.equal(item.containerDetails[0].sharedXorg, role === 'shared-xorg');
    assert.ok(!JSON.stringify(item).includes('private-label'));
    await assert.rejects(f.cache.remove([sha(1)], []));
    assert.deepEqual(f.deleted, []);
  }
});

test('the inventory returns only the display fields of a container and protects manifest IDs even with no RepoDigests', async () => {
  const f = fixture([null, 0]);
  const task = { ImageID: sha(1), Id: 'a'.repeat(64), State: 'running', Names: ['/shared-display'],
    Labels: { 'remote-device-farm.role': 'shared-xorg', private: 'private-label' }, Command: 'private-command' };
  f.containers.push(task);
  const list = await f.cache.list(['another.registry/rdf-emulator:v@' + sha(1)]);
  assert.deepEqual(list.items[1].blockers, ['container', 'reference']);
  assert.deepEqual(list.items[1].containerDetails, [{ id: task.Id, name: 'shared-display', running: true, sharedXorg: true }]);
  assert.ok(!JSON.stringify(list).includes('private-'));
  f.images[1].RepoTags = ['registry/rdf-emulator@' + sha(555)];
  assert.deepEqual((await f.cache.list(['mirror/rdf-emulator:old@' + sha(555)])).items[1].blockers, ['container', 'reference']);
});

test('a Docker success with the ID still present stops the batch and leaves usage intact', async () => {
  const f = fixture([null, 0, 0]);
  f.docker.keep = true;
  const ids = [sha(1), sha(2)];
  assert.deepEqual(await f.cache.remove(ids, []), { removed: [], failed: ids });
  assert.deepEqual(f.deleted, [sha(1)]);
  assert.ok(f.cache.usage[sha(1)]);
});

test('malformed post-delete inventories are never accepted as confirmation', async () => {
  for (const reply of [null, {}, [{}], [{ Id: 'not-an-image' }]]) {
    const f = fixture([null, 0]);
    const request = f.docker.request;
    f.docker.request = (method, path) => path.startsWith('/images/json?all=true') ? reply : request(method, path);
    assert.deepEqual(await f.cache.remove([sha(1)], []), { removed: [], failed: [sha(1)] });
    assert.deepEqual(f.deleted, [sha(1)]);
    assert.ok(f.cache.usage[sha(1)]);
  }
});

test('an intermediate gaining a farm tag cannot be deleted through a broker action or an IPC type mismatch', async () => {
  const f = fixture([null, 0]);
  f.images[1].RepoTags = ['registry/rdf-emulator:current'];
  const ids = [sha(1)], protectedRefs = [];
  for (const value of [0, 'true', [], null]) {
    assert.throws(() => validateControlRequest({ op: 'imageCacheRemove', ids, protectedRefs, untaggedOnly: value }));
  }
  const control = new AgentControl(config, f.docker);
  const link = { imageCacheRemove: (ids, protectedRefs, options) => {
    const request = { op: 'imageCacheRemove', ids, protectedRefs, untaggedOnly: options.untaggedOnly };
    validateControlRequest(request);
    return control.handle(request);
  } };
  const registry = new ProviderRegistry([new EmulatorProvider({ control: link, config })]);
  const wire = { untaggedIds: ids, protectedRefs };
  await assert.rejects(dispatchNodeAction('image-cache-remove', wire, { registry }));
  // A pre-upgrade provider would drop the field. Its IPC request must be invalid.
  assert.throws(() => validateControlRequest({ op: 'imageCacheRemove', ids: wire.ids, protectedRefs }));
  await assert.rejects(dispatchNodeAction('image-cache-remove', { ...wire, ids }, { registry }));
  assert.deepEqual(f.deleted, []);
});

test('generated reference changes between approval and execution keep the image intact', async () => {
  for (let seed = 0; seed < 24; seed++) {
    const f = fixture([null, 0]);
    const row = f.images[1], id = row.Id;
    row.RepoTags = ['registry/rdf-emulator:approved-' + seed];
    row.RepoDigests = ['registry/rdf-emulator@' + sha(42), 'registry/rdf-emulator@' + sha(43)];
    const revision = (await f.cache.list()).items.find(image => image.id === id).removalRevision;
    assert.match(revision, /^[a-f0-9]{64}$/);
    const control = new AgentControl(config, f.docker);
    const link = { imageCacheRemove: (ids, protectedRefs, options) => {
      const request = { op: 'imageCacheRemove', ids, protectedRefs, revision: options.revision };
      validateControlRequest(request);
      return control.handle(request);
    } };
    const registry = new ProviderRegistry([new EmulatorProvider({ control: link, config })]);
    const remove = params => dispatchNodeAction('image-cache-remove', params, { registry });
    const command = { approved: { id, revision }, protectedRefs: [] };
    await assert.rejects(remove({ ...command, ids: [id] }));
    await assert.rejects(remove({ ...command, approved: { id, revision: revision.slice(1) } }));
    const mutation = seed % 6;
    if (mutation === 1) row.RepoTags[0] = 'registry/rdf-emulator:replaced';
    if (mutation === 2) row.RepoTags.length = 0;
    if (mutation === 3) row.RepoDigests.push('registry/rdf-emulator@' + sha(44));
    if (mutation === 4) row.RepoDigests.length = 0;
    if (mutation === 5) row.RepoDigests.reverse();
    if (mutation === 0 || mutation === 5) {
      assert.deepEqual((await remove(command)).removed, [id]);
      assert.deepEqual(f.deleted, [id]);
    } else {
      await assert.rejects(remove(command));
      assert.deepEqual(f.deleted, []);
    }
  }
});

test('multiple mutable farm tags are protected instead of being removed one by one', async () => {
  const f = fixture([null, 0]);
  f.images[1].RepoTags = ['registry/rdf-emulator:old', 'registry/rdf-emulator:latest'];
  assert.deepEqual((await f.cache.list()).items[1].blockers, ['foreignAlias']);
  await assert.rejects(f.cache.remove([sha(1)], []));
  assert.deepEqual(f.deleted, []);
});

test('a tag moved while Docker was enumerating containers never triggers deletion on either ID', async () => {
  const f = fixture([null, 0, 0]);
  const tag = 'registry/rdf-emulator:old';
  f.images[1].RepoTags = [tag];
  const request = f.docker.request;
  let inventories = 0;
  f.docker.request = (method, path) => {
    if (path.startsWith('/containers/json') && ++inventories === 2) {
      f.images[1].RepoTags = [];
      f.images[2].RepoTags = [tag];
    }
    return request(method, path);
  };
  assert.deepEqual(await f.cache.remove([sha(1)], []), { removed: [], failed: [sha(1)] });
  assert.deepEqual(f.deleted, []);
});

test('generated late tags, digest links, containers and new children block each intermediate at the last recheck', async () => {
  let seed = 0x5da7;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let run = 0; run < 64; run++) {
    const f = fixture([null, 0, 1]);
    await f.cache.list();
    await f.cache.remove([sha(2)], []);
    let scans = 0;
    const request = f.docker.request;
    const mode = next() % 4;
    f.docker.request = async (method, path) => {
      if (path.startsWith('/containers/json?') && ++scans === 2) {
        if (mode === 0) f.images[1].RepoTags.push('registry/rdf-emulator:v' + run);
        if (mode === 1) f.images[1].RepoDigests.push('registry/rdf-emulator@' + sha(600 + run));
        if (mode === 2) f.containers.push({ Id: 'stopped-' + run, ImageID: sha(1), State: 'exited' });
        if (mode === 3) f.images.push({ ...f.images[1], Id: sha(1000 + run), ParentId: sha(1), Labels: {} });
      }
      return request(method, path);
    };
    assert.deepEqual(await f.cache.remove([sha(1)], [], undefined, undefined, true), { removed: [], failed: [sha(1)] });
    assert.deepEqual(f.deleted, [sha(2)]);
  }
});

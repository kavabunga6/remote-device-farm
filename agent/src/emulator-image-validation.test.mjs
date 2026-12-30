import test from 'node:test';
import assert from 'node:assert/strict';
import {EmulatorImageValidator,imageCheckResult} from './emulator-image-validation.mjs';
import {AgentControl} from './agent-control.mjs';
import { emulatorRadios, RADIO_LABEL, RADIO_VERSION } from './emulator-radios.mjs';

const evidence={version:1,...Object.fromEntries(['bootCompleted','adbSecure','unauthorizedAdb','rendererVerified','deviceVerified','resourcesVerified'].map(k=>[k,true]))};
const entry={package:'system-images;android-34;google_apis;x86_64',device:'phone'};
function fakeDocker({output='RDF_VALIDATION '+JSON.stringify(evidence),exitCode=0,cleanupFails=false,labels={}}={}) {
  let body,network,exists=false,networkExists=false;const calls=[];
  return {calls,get body(){return body;},get network(){return network;},
    async inspect(id) {if(!exists)throw new Error('No such container');return {Id:'checker-id',Config:{Labels:body.Labels}};},
    async listManaged(){return [];},
    async request(method,path,value,options={}) {
      calls.push({method,path,body:value,options});
      if(path.startsWith('/images/'))return {Id:'sha256:immutable',Config:{Labels:{'remote-device-farm.contract':'emulator-v1','remote-device-farm.system-image':entry.package,...labels}}};
      if(path==='/networks/create'){network=value;networkExists=true;return {Id:'network-id'};}
      if(path.startsWith('/networks?'))return [];
      if(path==='/networks/network-id'&&method==='GET'){if(!networkExists)throw new Error('404');return {Id:'network-id',Labels:network.Labels,Containers:{}};}
      if(path.startsWith('/containers/create')){body=value;exists=true;return {Id:'checker-id'};}
      if(path.endsWith('/wait'))return {StatusCode:exitCode};
      if(path.includes('/logs'))return Buffer.from(output);
      if(method==='DELETE'&&path.startsWith('/containers/')){if(cleanupFails)throw new Error('Docker cleanup failed');exists=false;}
      if(method==='DELETE'&&path.startsWith('/networks/'))networkExists=false;
      return {};
    }};
}

test('missing, partial and non-current runtime results fail closed with concrete diagnostics',()=>{
  for(const text of ['','RDF_VALIDATION {}','RDF_VALIDATION {bad','RDF_VALIDATION '+JSON.stringify({...evidence,unauthorizedAdb:false})])assert.throws(()=>imageCheckResult(text),error=>error.code==='image_invalid');
  assert.throws(()=>imageCheckResult('ERROR | image.validation: untrusted ADB key received device access'),/untrusted ADB/);
});

test('checker uses immutable image and isolated bounded resources, and removes only its own artifacts',async()=>{
  const docker=fakeDocker();const checker=new EmulatorImageValidator({docker,agentId:'builder'});
  const result=await checker.run('registry/image:34',{entry});
  assert.equal(result.adbSecure,true);assert.equal(result.imageId,'sha256:immutable');
  assert.equal(docker.body.Image,'sha256:immutable');
  assert(docker.body.Env.includes('RDF_EXTRA_ARGS=-adb-path /bin/false'), 'Validation must use the same ADB policy as real sessions');
  assert(docker.body.Cmd[1].includes('USB debugging confirmation is visible at startup'));
  assert(docker.body.Cmd[1].indexOf('USB debugging confirmation is visible at startup')<docker.body.Cmd[1].indexOf('adb_call stranger connect'));assert.equal(docker.network.Internal,true);
  assert.equal(docker.body.HostConfig.Memory,6144*1048576);
  assert.equal(docker.body.HostConfig.NanoCpus,4e9);
  assert.ok(!docker.body.HostConfig.PortBindings);
  assert.equal(docker.body.Labels['remote-device-farm.session'],undefined);
  assert.deepEqual(docker.calls.filter(c=>c.method==='DELETE').map(c=>c.path),['/containers/checker-id?force=1&v=1','/networks/network-id']);
});

test('validation runs the new radio path and retains the independent authentication challenge', async () => {
  const report = 'RDF_RADIOS Wi-Fi=confirmed Bluetooth=unconfirmed SIM=confirmed';
  const output = report + '\r\nRDF_VALIDATION ' + JSON.stringify(evidence);
  const docker = fakeDocker({ output, labels: { [RADIO_LABEL]: RADIO_VERSION } });
  const lines = [];
  await new EmulatorImageValidator({ docker, agentId: 'builder' }).run('registry/image:34', { entry, onLine: line => lines.push(line) });
  assert.equal(lines.at(-1), report);
  const { Env, Cmd } = docker.body;
  const serial = Env.find(value => value.startsWith('RDF_EXTRA_ARGS='))
    .match(/^RDF_EXTRA_ARGS=-android-serialno (RDF[A-F0-9]{16}) -adb-path \/bin\/false$/)[1];
  const radios = emulatorRadios(serial);
  assert.ok(Env.includes('RDF_RADIO_ADB_PORT=' + radios.adbPort));
  assert.ok(Env.includes('RDF_RADIO_BT=' + radios.bluetooth));
  assert.ok(Env.includes('RDF_RADIO_PHONE=' + radios.phone));
  assert.ok(Cmd[1].includes('rdf-adb-auth-gate --probe "${RDF_RADIO_ADB_PORT:-5557}"'));
  assert.ok(Cmd[1].includes('adb_call stranger connect'));
  assert.ok(Cmd[1].includes('internal ADB listener is not confined to loopback'));
});

test('validation only forwards recognized radio outcomes, never raw identifiers', async () => {
  for (const extra of ['raw', 'SIM=123', 'Wi-Fi=confirmed Bluetooth=confirmed SIM=omitted secret']) {
    const output = 'RDF_RADIOS ' + extra + '\nRDF_VALIDATION ' + JSON.stringify(evidence);
    const docker = fakeDocker({ output, labels: { [RADIO_LABEL]: RADIO_VERSION } });
    const lines = [];
    await new EmulatorImageValidator({ docker, agentId: 'builder' }).run('registry/image:34', { entry, onLine: line => lines.push(line) });
    assert.equal(lines.at(-1), 'RDF_RADIOS unconfirmed');
  }
});

test('image checks use the same explicit form as launches, including a 1440x3200 phone', async () => {
  for (const deviceModel of ['Phone', 'Tablet']) {
    for (const resolution of ['1080x2400', '1440x3200', '2560x1600']) {
      const docker = fakeDocker();
      await new EmulatorImageValidator({ docker, agentId: 'builder' }).run('registry/image:34', {
        entry, profile: { android: { deviceModel, resolution } },
      });
      assert(docker.body.Env.includes('RDF_DEVICE=' + deviceModel.toLowerCase()));
      assert(docker.body.Env.includes('RDF_SCREEN=' + resolution));
    }
  }
});

test('bad image, nonzero checker exit, and cleanup failure cannot become successful validation',async()=>{
  for(const options of [{output:'ERROR | image.validation: boot failed',exitCode:64},{exitCode:64},{cleanupFails:true}]) {
    const docker=fakeDocker(options);const checker=new EmulatorImageValidator({docker,agentId:'builder'});
    await assert.rejects(checker.run('registry/image:34',{entry}));
    assert.ok(docker.calls.some(c=>c.method==='DELETE'&&c.path.includes('checker-id')));
  }
});

test('cleanup refuses containers and networks without matching ownership',async()=>{
  const docker=fakeDocker();const checker=new EmulatorImageValidator({docker,agentId:'builder'});
  docker.inspect=async()=>({Id:'unrelated',Config:{Labels:{}}});
  await assert.rejects(checker.cleanup('unrelated','our-check'),/unrelated/);
  docker.request=async(method,path)=>{assert.equal(method,'GET');return {Id:'unrelated',Labels:{}};};
  await assert.rejects(checker.cleanupNetwork('unrelated','our-check'),/unrelated/);
});

test('a Docker ID containing 404 is not proof of cleanup', async () => {
  for (const statusCode of [undefined, 403, 409, 500, 503]) {
    const docker = fakeDocker();
    const checker = new EmulatorImageValidator({ docker, agentId: 'builder' });
    const error = Object.assign(new Error('failed to inspect 01ab404cd'), { statusCode });
    docker.inspect = docker.request = async () => { throw error; };
    await assert.rejects(checker.cleanup('01ab404cd', 'our-check'), error);
    await assert.rejects(checker.cleanupNetwork('01ab404cd', 'our-check'), error);
  }
});

test('slow first unpack, start and Android verification have independent budgets and never retry a POST', async () => {
  const stages = [
    ['/containers/create', 15, 'image_check_create_timeout'],
    ['/containers/checker-id/start', 5, 'image_check_start_timeout'],
    ['/containers/checker-id/wait', 11, 'image_check_boot_timeout'],
  ];
  for (const [prefix, minutes, code] of stages) {
    for (const elapsed of [59_999, 60_001, minutes * 60_000 - 1, minutes * 60_000, minutes * 60_000 + 1]) {
      const docker = fakeDocker();
      const request = docker.request.bind(docker);
      docker.request = async (method, path, body, options) => {
        const reply = await request(method, path, body, options);
        if (method === 'POST' && path.startsWith(prefix)) {
          assert.equal(options.timeoutMs, minutes * 60_000);
          if (elapsed >= options.timeoutMs) throw new Error('Docker API request timed out');
        }
        return reply;
      };
      const run = new EmulatorImageValidator({ docker, agentId: 'builder' }).run('image', { entry });
      if (elapsed >= minutes * 60_000) {
        await assert.rejects(run, { code });
        assert.ok(!docker.calls.some(call => call.path.includes('/logs?')));
      } else {
        assert.equal((await run).adbSecure, true);
      }
      assert.equal(docker.calls.filter(call => call.path.startsWith(prefix)).length, 1);
      assert.deepEqual(docker.calls.filter(call => call.method === 'DELETE').map(call => call.path),
        ['/containers/checker-id?force=1&v=1', '/networks/network-id']);
    }
  }
});

test('a late create after cancellation is cleaned by immutable ID without booting or deleting a replacement', async () => {
  for (const visibleAfter of [0, 1, 2, 4, Infinity]) {
    for (const owned of [true, false]) {
      const docker = fakeDocker();
      const checker = new EmulatorImageValidator({ docker, agentId: 'builder' });
      const abort = new AbortController();
      const request = docker.request.bind(docker);
      const inspect = docker.inspect.bind(docker);
      let probes = 0, deleted = false, reconciliation;
      docker.request = async (method, path, ...args) => {
        const reply = await request(method, path, ...args);
        if (path.startsWith('/containers/create')) {
          abort.abort(new Error('preempted'));
          throw new Error('connection lost');
        }
        if (method === 'DELETE' && path.startsWith('/containers/')) deleted = true;
        return reply;
      };
      docker.inspect = async id => {
        if (!deleted && probes++ < visibleAfter) {
          if (probes === 2) throw Object.assign(new Error('busy'), { statusCode: 503 });
          throw Object.assign(new Error('missing'), { statusCode: 404 });
        }
        const details = await inspect(id);
        if (!owned) details.Config.Labels = { ...details.Config.Labels, 'remote-device-farm.agent': 'another-agent' };
        return details;
      };
      const reconcile = checker.reconcileLateCreate.bind(checker);
      checker.reconcileLateCreate = (name, identity) => {
        assert.match(name, /^rdf-image-check-/);
        reconciliation = reconcile(name, identity, async () => {});
        return reconciliation;
      };
      const run = checker.run('image', { entry, signal: abort.signal });
      if (!owned && !visibleAfter) await assert.rejects(run, { code: 'image_check_cleanup' });
      else await assert.rejects(run, /preempted/);
      if (visibleAfter && !owned && Number.isFinite(visibleAfter)) await assert.rejects(reconciliation, /unrelated/);
      else await reconciliation;
      assert.equal(deleted, owned && Number.isFinite(visibleAfter));
      assert.ok(probes <= 6);
      assert.ok(!docker.calls.some(call => call.path.endsWith('/start')));
      assert.ok(docker.calls.filter(call => call.method === 'DELETE' && call.path.startsWith('/containers/'))
        .every(call => call.path === '/containers/checker-id?force=1&v=1'));
    }
  }
});

test('cleanup failures propagate even when validation was preempted by a user start',async()=>{
  const control=Object.create(AgentControl.prototype);
  Object.assign(control,{config:{agentId:'builder'},preparing:new Map(),startQueue:Promise.resolve(),imageCheckFlight:null,imageCheckController:null,
    hostInfo:async()=>({kvm:true}),capacity:async()=>({occupied:[],host:{memoryAvailableMb:16000}}),
    imageValidator:{run:async()=>{control.imageCheckController.abort(new Error('preempted'));const error=new Error('cleanup failed');error.code='image_check_cleanup';throw error;}}});
  await assert.rejects(control.verifyArtifact('image',{entry,signal:new AbortController().signal,onLine:()=>{}}),error=>error.code==='image_check_cleanup');
});

test('one shared checker covers all generated device variants and available hardware modes',async()=>{
  const control=Object.create(AgentControl.prototype),calls=[];
  Object.assign(control,{config:{agentId:'builder'},preparing:new Map(),startQueue:Promise.resolve(),
    hostInfo:async()=>({kvm:true,nvidiaRuntime:true,driGpu:true}),capacity:async()=>({occupied:[],host:{memoryAvailableMb:16000}}),
    imageValidator:{run:async(image,options)=>{calls.push({image,...options});return {...evidence,imageId:'sha256:immutable'};}}});
  const profiles=[{id:'phone',resources:{memoryMb:6144}},{id:'tablet',resources:{memoryMb:6144}}];
  const result=await control.verifyArtifact('registry/image:34',{entry,profiles,signal:new AbortController().signal,onLine:()=>{}});
  assert.deepEqual(calls.map(c=>c.mode??'off'),['off','off','nvidia','dri']);
  assert.deepEqual(calls.slice(0,2).map(c=>c.profile.id),['phone','tablet']);
  assert.ok(calls.slice(1).every(c=>c.image==='sha256:immutable'));
  assert.equal(result.profiles.length,2);assert.equal(result.checks.nvidia.adbSecure,true);
});

test('validation waits on an occupied builder and can be cancelled without creating anything',async()=>{
  const control=Object.create(AgentControl.prototype),abort=new AbortController();let waited=false;
  Object.assign(control,{preparing:new Map(),hostInfo:async()=>({kvm:true}),capacity:async()=>({occupied:[{}],host:{memoryAvailableMb:16000}}),imageValidator:{run:async()=>{throw new Error('must not run');}}});
  const pending=control.verifyArtifact('image',{entry,signal:abort.signal,onLine:()=>{waited=true;queueMicrotask(()=>abort.abort(new Error('test cancelled')));}});
  await assert.rejects(pending,/test cancelled|aborted/);assert.equal(waited,true);
});

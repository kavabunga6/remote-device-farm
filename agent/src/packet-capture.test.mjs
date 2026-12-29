import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {PcapWriter,PACKET_FILTER} from './packet-capture-worker.mjs';
import {packetCaptureSpec,removePacketCaptures} from './packet-capture.mjs';
const header=()=>{const b=Buffer.alloc(24);b.writeUInt32LE(0xa1b2c3d4);b.writeUInt16LE(2,4);b.writeUInt16LE(4,6);b.writeUInt32LE(65535,16);b.writeUInt32LE(276,20);return b;};
const packet=bytes=>{const b=Buffer.alloc(16);b.writeUInt32LE(bytes.length,8);b.writeUInt32LE(bytes.length,12);return Buffer.concat([b,bytes]);};
test('packet framing preserves split records and stops at a complete packet within its byte bound',()=>{
  const chunks=[];let stopped=0;const p=packet(Buffer.from('hello'));
  const writer=new PcapWriter(x=>chunks.push(Buffer.from(x)),()=>stopped++,24+p.length);
  const data=Buffer.concat([header(),p,p]);for(let i=0;i<data.length;i+=3)writer.accept(data.subarray(i,i+3));
  assert.equal(stopped,1);assert.equal(writer.records,1);assert.deepEqual(Buffer.concat(chunks),Buffer.concat([header(),p]));
  const bad=new PcapWriter(()=>{},()=>{});assert.throws(()=>bad.accept(Buffer.alloc(24)),/header/);
  const oversized=packet(Buffer.from('a'));oversized.writeUInt32LE(65536,8);const invalid=new PcapWriter(()=>{},()=>{});assert.throws(()=>invalid.accept(Buffer.concat([header(),oversized])),/packet_size/);
});
test('packet helper has bounded capabilities in its exact emulator namespace and no host access or raw Docker logs',()=>{
  const spec=packetCaptureSpec('sha256:'+'a'.repeat(64),'b'.repeat(64),'session-1234','agent','c'.repeat(32));
  assert.deepEqual(spec.HostConfig.CapDrop,['ALL']);assert.deepEqual(spec.HostConfig.CapAdd,['NET_RAW','SETGID']);
  assert.equal(spec.HostConfig.NetworkMode,'container:'+'b'.repeat(64));assert.deepEqual(spec.HostConfig.Binds,[]);
  assert.equal(spec.HostConfig.ReadonlyRootfs,true);assert.equal(spec.HostConfig.LogConfig.Type,'none');
  assert.equal(spec.HostConfig.Memory,128*1024*1024);assert.equal(spec.HostConfig.NanoCpus,250000000);assert.equal(spec.HostConfig.PidsLimit,32);
  assert.deepEqual(spec.HostConfig.SecurityOpt,['no-new-privileges']);assert.ok(!spec.HostConfig.Privileged&&!spec.HostConfig.PidMode&&!spec.HostConfig.PortBindings);
  for(const port of [5554,5555,5556,8554,8555,18889])assert.ok(PACKET_FILTER.includes('port '+port));
  assert.ok(PACKET_FILTER.startsWith('not ((tcp and (ip host 127.0.0.1 or ip6 host ::1)) or '));
  assert.throws(()=>packetCaptureSpec('image:latest','b'.repeat(64),'session-1234','agent','c'.repeat(32)));
});
test('offline PCAP drops loopback ADB but keeps external TCP on the same ports', t => {
  // LINKTYPE_RAW, synthetic packets only. Never open a live interface.
  const raw = header();
  raw.writeUInt32LE(101, 20);
  const packets = [raw], expected = [];
  for (const v6 of [false, true]) for (const local of [false, true]) {
    for (const port of [5555, 5557, 20001, 26615, 32767]) for (const incoming of [false, true]) {
      const ip = Buffer.alloc(v6 ? 40 : 20), tcp = Buffer.alloc(20);
      if (v6) {
        ip[0] = 0x60; ip.writeUInt16BE(tcp.length, 4); ip[6] = 6;
        if (!local || incoming) ip.writeUInt32BE(0x20010db8, 8);
        if (!local || !incoming) ip.writeUInt32BE(0x20010db8, 24);
        ip[23] = ip[39] = 1;
      } else {
        ip[0] = 0x45; ip.writeUInt16BE(ip.length + tcp.length, 2); ip[9] = 6;
        ip.writeUInt32BE(local && !incoming ? 0x7f000001 : 0xc0000201, 12);
        ip.writeUInt32BE(local && incoming ? 0x7f000001 : 0xc0000202, 16);
      }
      tcp.writeUInt16BE(incoming ? port : 50000, 0);
      tcp.writeUInt16BE(incoming ? 50000 : port, 2);
      tcp[12] = 0x50;
      const record = packet(Buffer.concat([ip, tcp]));
      packets.push(record);
      if (!local && port !== 5555) expected.push(record);
    }
  }
  const result = spawnSync('tcpdump', ['-nn', '-r', '-', '-w', '-', PACKET_FILTER],
    { input: Buffer.concat(packets), timeout: 5000 });
  if (result.error?.code === 'ENOENT') return t.skip('offline filter compiler requires tcpdump');
  assert.equal(result.status, 0, result.error?.message ?? result.stderr.toString());
  assert.deepEqual(result.stdout.subarray(24), Buffer.concat(expected));
});
test('capture cleanup refuses mismatched ownership or network namespaces',async()=>{
  let deleted=0;
  const docker={request:async(method)=>{if(method==='GET')return [{Id:'capture'}];deleted++;},inspect:async()=>({Id:'capture',Config:{Labels:{'remote-device-farm.capture':'true','remote-device-farm.session':'other','remote-device-farm.agent':'agent','remote-device-farm.capture.parent':'parent'}},HostConfig:{NetworkMode:'host'}})};
  await assert.rejects(removePacketCaptures(docker,'session-1234','agent'));assert.equal(deleted,0);
  docker.inspect=async()=>({Id:'capture',Config:{Labels:{'remote-device-farm.capture':'true','remote-device-farm.session':'session-1234','remote-device-farm.agent':'agent','remote-device-farm.capture.parent':'parent'}},HostConfig:{NetworkMode:'container:parent'}});
  await removePacketCaptures(docker,'session-1234','agent');assert.equal(deleted,1);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import Ajv from 'ajv';
import * as server from '../src/generated/device-contract.js';
import * as frontend from '../../frontend/src/generated/device-contract.js';
import * as agent from '../../agent/src/generated/device-contract.mjs';
import * as mcp from '../../integrations/mcp/src/device-contract.mjs';
import { readContract, schemaValidator } from './support/openapi-contract.mjs';

const schema = JSON.parse(readFileSync(new URL('../../shared/device-contract.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv({ strict: false, allErrors: true }).compile({
  ...schema, $ref: '#/definitions/DeviceDescriptor',
});
const phone = { kind: 'usb-android', platform: 'android', id: 'phone-1', model: 'Phone', state: 'free', reason: null };
const consumers = [server, frontend, agent, mcp];
const { normalizeProviderStatuses, normalizeCapabilities, normalizePhysicalDevices, physicalDevicesFromProviderReports } = server;
const resources = [
  { ...phone, kind: 'browser', platform: 'web', id: 'browser-1', capabilities: ['webdriver'] },
  { ...phone, kind: 'ios-simulator', platform: 'ios', id: 'simulator-1', capabilities: ['webdriver'] },
];

test('generated device consumers and OpenAPI stay synchronized with the authoritative schema', () => {
  execFileSync(process.execPath, ['scripts/sync-device-contract.mjs', '--check'], { cwd: new URL('../../', import.meta.url), stdio: 'pipe' });
});

test('provider, API and MCP normalize the same legacy and enriched inventory without leaking unknown fields', () => {
  const devices = [phone, { ...phone, id: 'second', osVersion: '16', sdkLevel: 36,
    capabilities: ['video', 'audio', 'shell', 'shell', 'unknown-action'],
    capabilityReasons: { audio: 'android-version-unsupported', shell: 'not-supported', files: 'device secret', admin: 'not-supported' },
    password: 'device-controlled-secret', state: 'unrecognized-state' }];
  const expected = [phone, { ...phone, id: 'second', state: 'unverified', osVersion: '16', sdkLevel: 36,
    capabilities: ['video', 'audio', 'shell'], capabilityReasons: { audio: 'android-version-unsupported', shell: 'not-supported' } }];
  for (const consumer of consumers) {
    const normalized = consumer.normalizePhysicalDevices(devices);
    assert.deepEqual(normalized, expected);
    for (const device of normalized) assert.ok(validate(device), JSON.stringify(validate.errors));
    const doc = readContract();
    const hostDevices = schemaValidator(doc)(doc.components.schemas.getHostsResponseHostsItem.properties.devices);
    assert.ok(hostDevices(normalized), JSON.stringify(hostDevices.errors));
  }
});

test('unknown platforms, provider kinds and capacity records never become rentable devices', () => {
  assert.deepEqual(normalizePhysicalDevices([null, [], 'phone', { id: 'slots' },
    { ...phone, kind: 'emulator' }, { ...phone, platform: 'other-platform' },
    { ...phone, id: 'bad\nserial' }, { ...phone, id: ' ' }]), []);
  assert.deepEqual(physicalDevicesFromProviderReports([{ kind: 'usb-android', platform: 'other-platform', devices: [phone] }]), []);
  assert.deepEqual(physicalDevicesFromProviderReports([{ kind: 'usb-android', devices: [{ id: 'legacy', state: 'free' }] }]),
    [{ ...phone, id: 'legacy', model: null }]);
  assert.deepEqual(normalizeCapabilities(['files', '__proto__', 'admin', 1, 'video', 'files']), ['files', 'video']);
});

test('only known legacy emulator records get compatibility capabilities', () => {
  for (const consumer of consumers) {
    for (const kind of ['usb-android', 'browser', 'ios-simulator']) {
      assert.deepEqual(consumer.sessionCapabilities(kind, null), []);
      assert.deepEqual(consumer.sessionCapabilities(kind, undefined), []);
      assert.deepEqual(consumer.sessionCapabilities(kind, ['webdriver', 'unknown', 'webdriver']), ['webdriver']);
    }
    assert.deepEqual(consumer.sessionCapabilities('unknown', ['shell', 'webdriver']), []);
    assert.deepEqual(consumer.sessionCapabilities('emulator', null), [
      'video', 'touch', 'keys', 'rotate', 'files', 'install', 'shell', 'logs',
      'device-info', 'env', 'network', 'screenshot', 'tunnel', 'ui',
    ]);
    assert.deepEqual(consumer.sessionCapabilities('emulator', []), []);
    assert.deepEqual(consumer.sessionCapabilities('emulator', ['audio', 'webdriver']), ['audio', 'webdriver']);
    assert.deepEqual(consumer.normalizePhysicalDevices([{ kind: 'usb-android', id: 'legacy', state: 'free' }]),
      [{ ...phone, id: 'legacy', model: null }]);
  }
});

test('inventory-backed automation resources retain their platform and explicit capabilities in every consumer', () => {
  const doc = readContract();
  const valid = schemaValidator(doc)(doc.components.schemas.getHostsResponseHostsItem.properties.devices);
  for (const consumer of consumers) {
    assert.deepEqual(consumer.DEVICE_KINDS, ['emulator', 'usb-android', 'browser', 'ios-simulator']);
    assert.deepEqual(consumer.PHYSICAL_DEVICE_KINDS, ['usb-android', 'browser', 'ios-simulator']);
    assert.deepEqual(consumer.DEVICE_PLATFORMS, ['android', 'web', 'ios']);
    assert.ok(consumer.DEVICE_CAPABILITIES.includes('webdriver'));
    assert.deepEqual(consumer.normalizePhysicalDevices(resources), resources);
    assert.deepEqual(consumer.physicalDevicesFromProviderReports(resources.map(resource => ({
      kind: resource.kind, platform: resource.platform, status: 'ready', devices: [resource],
    }))), resources);
    assert.deepEqual(consumer.physicalDevicesFromProviderReports(resources.map(resource => ({
      kind: resource.kind, devices: [{ id: resource.id, model: resource.model, state: 'free', capabilities: ['webdriver'] }],
    }))), resources);
    assert.ok(valid(resources), JSON.stringify(valid.errors));
    for (const resource of resources) assert.ok(validate(resource), JSON.stringify(validate.errors));
  }
});

test('unknown and mismatched resource identities fail closed in inventory, reports, health and schemas', () => {
  const doc = readContract();
  const validStatus = schemaValidator(doc)(doc.components.schemas.DeviceProviderStatus);
  const validDevices = schemaValidator(doc)(doc.components.schemas.getHostsResponseHostsItem.properties.devices);
  const mappings = [phone, ...resources];
  for (const consumer of consumers) {
    assert.equal(consumer.devicePlatform('emulator'), 'android');
    for (const unknown of ['unknown', '__proto__', 'constructor', null, undefined, {}, 1]) {
      assert.equal(consumer.devicePlatform(unknown), null);
      assert.deepEqual(consumer.normalizePhysicalDevices([{ ...phone, kind: unknown }]), []);
      assert.deepEqual(consumer.normalizeProviderStatuses([{ kind: unknown, status: 'ready' }]), []);
      assert.deepEqual(consumer.physicalDevicesFromProviderReports([{ kind: unknown, devices: [phone] }]), []);
    }
    for (const resource of mappings) {
      assert.equal(consumer.devicePlatform(resource.kind), resource.platform);
      const status = { kind: resource.kind, platform: resource.platform, status: 'ready', code: null };
      assert.deepEqual(consumer.normalizeProviderStatuses([status]), [status]);
      assert.ok(validStatus(status), JSON.stringify(validStatus.errors));
      assert.deepEqual(consumer.physicalDevicesFromProviderReports([{ ...status, status: 'unavailable', devices: [resource] }]), []);
      for (const platform of ['android', 'web', 'ios', 'unknown'].filter(value => value !== resource.platform)) {
        const mismatched = { ...resource, platform };
        assert.deepEqual(consumer.normalizePhysicalDevices([mismatched]), []);
        assert.deepEqual(consumer.normalizeProviderStatuses([{ ...status, platform }]), []);
        assert.deepEqual(consumer.physicalDevicesFromProviderReports([{ ...status, platform, devices: [resource] }]), []);
        assert.deepEqual(consumer.physicalDevicesFromProviderReports([{ ...status, devices: [mismatched] }]), []);
        assert.equal(validate(mismatched), false);
        assert.equal(validDevices([mismatched]), false);
        assert.equal(validStatus({ ...status, platform }), false);
      }
      for (const kind of ['emulator', 'unknown', ...mappings.map(value => value.kind)].filter(value => value !== resource.kind)) {
        assert.deepEqual(consumer.physicalDevicesFromProviderReports([{ ...status, devices: [{ ...resource, kind }] }]), []);
      }
    }
    assert.deepEqual(consumer.normalizeProviderStatuses([{ kind: 'emulator', platform: 'web', status: 'ready' }]), []);
  }
});

test('provider health has the same bounded schema in every consumer and OpenAPI', () => {
  const input = [
    { kind: 'emulator', platform: 'android', status: 'ready', code: null },
    { kind: 'usb-android', platform: 'android', status: 'unavailable', code: 'inventory-unavailable', diagnostic: 'private-data' },
    { kind: 'unknown', status: 'ready' },
    { kind: 'usb-android', status: 'ready' },
  ];
  const expected = [
    { kind: 'emulator', platform: 'android', status: 'ready', code: null },
    { kind: 'usb-android', platform: 'android', status: 'unavailable', code: 'inventory-unavailable' },
  ];
  const doc = readContract();
  const valid = schemaValidator(doc)(doc.components.schemas.DeviceProviderStatus);
  for (const consumer of consumers) {
    assert.deepEqual(consumer.normalizeProviderStatuses(input), expected);
    for (const status of consumer.normalizeProviderStatuses(input)) assert.ok(valid(status), JSON.stringify(valid.errors));
  }
  assert.deepEqual(normalizeProviderStatuses([{ kind: 'emulator', status: 'device-controlled', code: 'private-data' }]),
    [{ kind: 'emulator', platform: 'android', status: 'unknown', code: null }]);
});

test('browser profile metadata survives all generated consumers and the OpenAPI contract', () => {
  const valid = schemaValidator(readContract())(readContract().components.schemas.DeviceDescriptor);
  for (const consumer of consumers) {
    for (const browserName of ['chromium', 'chrome', 'firefox', 'edge']) {
      const metadata = { browserName, browserVersion: '130.0', browserProfile: 'lab-130' };
      const device = { ...resources[0], ...metadata };
      assert.deepEqual(consumer.normalizePhysicalDevices([device]), [device]);
      assert.deepEqual(consumer.physicalDevicesFromProviderReports([{ kind: 'browser', platform: 'web', devices: [device] }]), [device]);
      assert.deepEqual(consumer.normalizeDeviceMetadata(metadata), { ...metadata, osVersion: null, sdkLevel: null, capabilityReasons: {} });
      assert.ok(validate(device), JSON.stringify(validate.errors));
      assert.ok(valid(device), JSON.stringify(valid.errors));
      for (const platform of ['android', 'ios', 'unknown'])
        assert.deepEqual(consumer.normalizePhysicalDevices([{ ...device, platform }]), []);
      assert.equal(consumer.normalizePhysicalDevices([{ ...phone, ...metadata }])[0].browserName, undefined);
      assert.equal(consumer.normalizeDeviceMetadata({ ...metadata, kind: 'usb-android' }).browserName, undefined);
      assert.equal(consumer.normalizeDeviceMetadata({ ...metadata, platform: 'android' }).browserName, undefined);
    }
    const bounded = consumer.normalizeDeviceMetadata({ browserName: 'safari', browserVersion: 'v'.repeat(101), browserProfile: 'p'.repeat(41) });
    assert.equal(bounded.browserName, undefined);
    assert.equal(bounded.browserVersion?.length, 100);
    assert.equal(bounded.browserProfile?.length, 40);
    assert.deepEqual(consumer.normalizePhysicalDevices([{ ...resources[0], browserName: false, browserVersion: false, browserProfile: null }]), [resources[0]]);
  }
  for (const bad of [{ browserName: 'safari' }, { browserName: false }, { browserVersion: 'v'.repeat(101) },
    { browserProfile: 'p'.repeat(41) }, { browserVersion: null }, { browserProfile: 1 }]) {
    assert.equal(validate({ ...resources[0], ...bad }), false);
    assert.equal(valid({ ...resources[0], ...bad }), false);
  }
});

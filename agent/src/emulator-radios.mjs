import { createHash } from 'node:crypto';

// Only rebuilt launchers understand the variable loopback endpoint. Keep a
// separate marker on the disk so an agent upgrade never renumbers an old AVD.
export const RADIO_LABEL = 'remote-device-farm.avd-radios';
export const RADIO_VERSION = 'v1';

export function supportsEmulatorRadios(image) {
  const labels = image.Config?.Labels;
  return labels?.['remote-device-farm.contract'] === 'emulator-v1' && labels[RADIO_LABEL] === RADIO_VERSION;
}

// The serial is synthetic and stable for the disk's lifetime. Use separate
// slices of a domain-specific digest, never an owner, host or real SIM record.
export function emulatorRadios(serial) {
  if (typeof serial !== 'string' || !/^RDF[A-F0-9]{16}$/.test(serial)) throw new Error('invalid_emulator_id');
  const bytes = createHash('sha256').update('rdf-avd-radios-v1\0').update(serial).digest();
  // AEMU sets the virtual WLAN radio prefix to adb_port - 1. Its listener
  // is loopback-only. Stay below the usual Linux ephemeral range and away
  // from the management, console, capture and gRPC ports.
  const adbPort = 20001 + 2 * (bytes.readUInt32BE(0) % 6384);
  // Keep the address locally administered and unicast in either byte
  // order. SDK releases differ in how they present the controller address.
  bytes[8] = (bytes[8] & 0xfc) | 0x02;
  const bluetooth = '06:' + bytes.subarray(4, 9).toString('hex').toUpperCase().match(/../g).join(':');
  // Google's emulator uses the 1555521 prefix for simulated lines.
  const phone = '1555521' + String(bytes.readUInt32BE(9) % 10000).padStart(4, '0');
  return { adbPort, bluetooth, phone };
}

export function validateRadioEnvironment(body, image) {
  if (!supportsEmulatorRadios(image)) return;
  if ([...(image.Config.Env ?? []), ...body.Env].some(value => /^RDF_RADIO_/i.test(value))) {
    throw new Error('invalid_emulator_id');
  }
}

export function configureEmulatorRadios(body, image, serial, disk) {
  if (!supportsEmulatorRadios(image) || !serial || (disk && !disk.hasRadios)) return;
  const { adbPort, bluetooth, phone } = emulatorRadios(serial);
  body.Env.push('RDF_RADIO_ADB_PORT=' + adbPort, 'RDF_RADIO_BT=' + bluetooth);
  if (body.Env.includes('RDF_DEVICE=phone')) body.Env.push('RDF_RADIO_PHONE=' + phone);
}

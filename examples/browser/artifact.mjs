import { writeFile } from 'node:fs/promises';
import { ClientError, MAX_RESPONSE_BYTES } from './client.mjs';

export async function screenshotArtifact(encoded, output) {
  if (typeof encoded !== 'string' || encoded.length > MAX_RESPONSE_BYTES - 12 || encoded.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new ClientError('Invalid screenshot response');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > 4.5 * 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new ClientError('Invalid PNG screenshot');
  }
  if (output) {
    try { await writeFile(output, bytes, { flag: 'wx', mode: 0o600 }); }
    catch { throw new ClientError('Screenshot could not be written exclusively to the requested path'); }
    console.log('Screenshot written to the requested path.');
  } else console.log('Screenshot received; set SCREENSHOT_PATH to write a PNG.');
}

import { readFile, lstat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseImage, fail, taggedImage, validateLock, verifyArtifacts, exactVersion } from './worker-lock.mjs';
import { prepareWorker } from './prepare-worker.mjs';

const workerDirectory = dirname(fileURLToPath(import.meta.url));

export function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (!['--browser', '--image', '--version', '--lock', '--artifacts', '--base-image', '--prepare', '--dry-run'].includes(name) || name in options) fail('Unknown or duplicate option');
    if (['--prepare', '--dry-run'].includes(name)) options[name] = true;
    else {
      const value = args[++index];
      if (!value || value.startsWith('--') || /[\x00-\x1f\x7f]/.test(value)) fail('Missing or invalid option value');
      options[name] = value;
    }
  }
  if (!['chromium', 'firefox', 'chrome', 'edge'].includes(options['--browser'])) fail('Supported --browser required');
  if (!taggedImage(options['--image'])) fail('--image requires an explicit non-latest build tag; deploy by resulting digest');
  const vendor = ['chrome', 'edge'].includes(options['--browser']);
  if (vendor && (!exactVersion(options['--version']) || !options['--lock'] || !options['--artifacts'])) fail('Vendor build requires --version exact, --lock and --artifacts');
  if (!vendor && ['--version', '--lock', '--artifacts', '--prepare', '--base-image'].some(key => key in options)) fail('Vendor-only options are not supported for distribution browsers');
  if (options['--base-image'] && (!options['--prepare'] || !baseImage(options['--base-image']))) fail('--base-image requires --prepare and a Debian bookworm base/digest');
  if (options['--prepare'] && options['--dry-run']) fail('--prepare and --dry-run are mutually exclusive');
  return options;
}

export function dockerArgs(options, lock, display = false) {
  const browser = options['--browser'];
  const args = ['build', ...(lock ? ['--platform=linux/amd64'] : []), '--file', browser === 'chromium' ? 'Dockerfile' : `Dockerfile.${browser}`, '--tag', options['--image']];
  if (lock) args.push('--build-context', `vendor=${display ? '<artifacts>' : resolve(options['--artifacts'])}`,
    '--build-arg', `BROWSER_VERSION=${lock.version}`, '--build-arg', `BROWSER_SHA256=${lock.browserSha256}`,
    '--build-arg', `DRIVER_SHA256=${lock.driverSha256}`, '--build-arg', `BASE_IMAGE=${lock.baseImage ?? 'debian:bookworm-slim'}`);
  return [...args, '.'];
}

export async function main(args, { fetcher, run = spawn, log = console.log } = {}) {
  const options = parseOptions(args);
  let lock;
  if (options['--lock']) {
    try {
      const stat = await lstat(options['--lock']);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) fail('Invalid lock file');
      lock = validateLock(JSON.parse(await readFile(options['--lock'], 'utf8')), options['--browser'], options['--version']);
    } catch (error) {
      if (error.code !== 'ENOENT' || !options['--prepare']) throw error;
    }
    if (options['--prepare']) {
      if (lock && options['--base-image']) fail('Existing lock base image cannot be overridden');
      await prepareWorker({ browser: options['--browser'], version: options['--version'], lock,
        lockPath: resolve(options['--lock']), artifacts: resolve(options['--artifacts']), baseImage: options['--base-image'] }, fetcher);
      log(lock ? 'Prepared artifacts verified against operator lock.' : 'Created enrollment lock. Review hashes independently; computed hashes are not upstream signatures.');
      return;
    }
    await verifyArtifacts(resolve(options['--artifacts']), lock);
  }
  if (options['--dry-run']) {
    log(JSON.stringify(['docker', ...dockerArgs(options, lock, true)]));
    return;
  }
  await new Promise((accept, reject) => {
    const child = run('docker', dockerArgs(options, lock), { cwd: workerDirectory, shell: false, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? accept() : reject(new Error('Docker build failed')));
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    // Do not expose local paths, environment values or transport exception details.
    console.error('Worker image operation failed. Check flags, exact version, trusted lock, artifact hashes and Docker prerequisites.');
    process.exitCode = 1;
  });
}

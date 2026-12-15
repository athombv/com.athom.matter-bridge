import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { compatibilityReport } from './compatibility-report.mjs';

const { values } = parseArgs({
  options: {
    'backend-path': { type: 'string', default: '../node-homey-os' },
    'backend-node': { type: 'string', default: process.env.HOMEY_BACKEND_NODE || process.execPath },
    'allow-backend-revision-mismatch': { type: 'boolean' },
  },
});
if (process.env.MAPPING_CASE) {
  throw new Error('Unset MAPPING_CASE to verify every mapping.');
}

const output = resolve('output/verification');
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(output, 'run-'));
console.log(`Verification logs: ${directory}`);

async function run(name, args) {
  const log = await open(join(directory, `${name}.log`), 'w');
  try {
    console.log(`Running ${name}…`);
    const child = spawn(process.execPath, args, {
      env: { ...process.env, BRIDGE_VERIFICATION_DIR: directory },
      stdio: ['ignore', log.fd, log.fd],
    });
    const [code] = await once(child, 'close');
    console.log(`${name}: ${code === 0 ? 'PASS' : 'FAIL'}`);
    return [name, code === 0];
  } catch (error) {
    await log.writeFile(String(error));
    return [name, false];
  } finally {
    await log.close();
  }
}

async function evidence(path) {
  try {
    return JSON.parse(await readFile(join(directory, path), 'utf8'));
  } catch (error) {
    console.error(`Missing or invalid evidence in ${path}: ${error.message}`);
    return null;
  }
}

const stages = await Promise.all([
  run('contracts', ['tests/mappings/report.mjs']),
  run('backend', [
    'tests/mappings/backend.mjs',
    '--backend-path', values['backend-path'],
    '--backend-node', values['backend-node'],
    ...(values['allow-backend-revision-mismatch'] ? ['--allow-backend-revision-mismatch'] : []),
  ]),
  run('mappings', ['scripts/integration/run.mjs', 'test', '--scenario', 'mappings']),
  run('roundtrip', ['scripts/integration/run.mjs', 'test', '--scenario', 'roundtrip']),
]);
const { passed, markdown } = compatibilityReport({
  stages: Object.fromEntries(stages),
  contracts: await evidence('contracts.json'),
  backend: await evidence('backend.json'),
  mappings: await evidence('mappings/mappings.json'),
  mappingRun: await evidence('mappings/result.json'),
  roundtrip: await evidence('roundtrip/result.json'),
});
const report = join(directory, 'compatibility.md');
await writeFile(report, markdown);
console.log(`${passed ? 'PASS' : 'FAIL'}: ${report}`);
process.exitCode = passed ? 0 : 1;

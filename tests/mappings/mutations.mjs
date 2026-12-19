import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, writeFile, mkdir, rm, symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { TestEvidence } from './TestEvidence.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const artifacts = join(root, 'tests/mappings/artifacts');
await mkdir(artifacts, { recursive: true });
await rm(join(artifacts, 'mutations.json'), { force: true });
const mutations = [
  {
    id: 'cancelled-lighting-tick',
    mapping: 'socket',
    suite: 'mapping-matter18.test.mjs',
    from: 'get timedOnTimer() {',
    to: 'get unusedTimedOnTimer() {',
    testName: 'socket',
    evidence: 'Cancelled timer sent an Off command',
  },
  {
    id: 'inactive-xy-overwrites-saturation',
    mapping: 'light-extended-color',
    suite: 'mapping-light-controls.test.mjs',
    from: '...activeXy(),',
    to: '...sourceXy(),',
    testName: 'saturation reports preserve hue without publishing inactive XY coordinates',
    evidence: 'Saturation changed inactive X',
  },
  {
    id: 'movement-does-not-write-homey',
    mapping: 'light-extended-color',
    suite: 'mapping-command-reliability.test.mjs',
    file: 'lib/mappings/HomeyTransitions.mjs',
    from: 'await this.#write(behavior, changes);',
    to: '// Mutated: update only Matter state.',
    evidence: 'step: expected source write',
  },
  {
    id: 'scene-recall-swallows-source-failure',
    mapping: 'light-extended-color',
    suite: 'mapping-command-reliability.test.mjs',
    from: '        if (error) {\n          throw error;\n        }',
    to: '        // Mutated: ignore a failed source scene application.',
    evidence: 'Missing expected rejection.',
  },
  {
    id: 'stale-capability-metadata',
    mapping: 'fan-speed',
    suite: 'mapping-fan.test.mjs',
    file: 'lib/mappings/CapabilityGroups.mjs',
    from: 'get() {\n            return source.capabilitiesObj[id];\n          },',
    to: 'value: source.capabilitiesObj[id],',
    evidence: 'did not become 50',
  },
  {
    id: 'wrong-electrical-scale',
    mapping: 'electrical-channels',
    file: 'lib/mappings/PowerTelemetry.mjs',
    from: 'Math.round(value * 1000)',
    to: 'Math.round(value)',
    evidence: 'electrical-channels/measure_power initial',
  },
  {
    id: 'lost-channel-command-routing',
    mapping: 'sub-light-extended-color',
    suite: 'mapping-channels.test.mjs',
    file: 'lib/mappings/CapabilityGroups.mjs',
    from: 'source.setCapabilityValue({ ...write, capabilityId })',
    to: 'source.setCapabilityValue(write)',
    testName: 'a secondary channel write preserves its Homey capability suffix',
    evidence: 'Dim write lost its channel suffix',
  },
  {
    id: 'unrealistic-color-temperature-range',
    mapping: 'light-extended-color',
    suite: 'mapping-light-controls.test.mjs',
    from: '#minColorTemperatureMireds = 153;',
    to: '#minColorTemperatureMireds = 1;',
    evidence: '1 !== 153',
  },
  {
    id: 'discarded-light-transition-duration',
    mapping: 'light-extended-color',
    suite: 'mapping-light-controls.test.mjs',
    from: 'write.opts = { duration: durationMs };',
    to: 'write.opts = { duration: 0 };',
    evidence: 'moveToLevel/dim',
  },
  {
    id: 'unclassified-advertised-attribute',
    mapping: 'socket',
    removeAttribute: true,
    evidence: 'Unclassified advertised attribute',
  },
  {
    id: 'removed-command-contract',
    mapping: 'socket',
    file: 'tests/mappings/manifest.mjs',
    from: "  command('OnOff', 'off', {}, { onoff: false }),",
    to: '',
    evidence: 'Declared tested command has no contract',
  },
  {
    id: 'wrong-power-unit',
    mapping: 'socket',
    from: 'Math.round(value * 1000)',
    to: 'Math.round(value)',
    evidence: 'socket/measure_power initial',
  },
  {
    id: 'inverted-lock',
    mapping: 'lock-true',
    from: 'return value ? DoorLock.LockState.Locked : DoorLock.LockState.Unlocked;',
    to: 'return value ? DoorLock.LockState.Unlocked : DoorLock.LockState.Locked;',
    evidence: 'lock-true/locked initial',
  },
  {
    id: 'duplicate-shared-setpoint',
    mapping: 'thermostat-off-heat-cool-auto',
    from: 'sharedWrites.set(context.transaction, value);',
    to: '// Mutated: forward both changes to the shared target.',
    evidence: 'unexpected Homey write count for occupiedHeatingSetpoint',
  },
  {
    id: 'fractional-setpoint-loss',
    mapping: 'thermostat-off-heat',
    from: 'thermostat.occupiedHeatingSetpoint = target;',
    to: 'thermostat.occupiedHeatingSetpoint = Math.round(target / 100) * 100;',
    evidence: 'target_temperature initial',
  },
  {
    id: 'missing-subscription-update',
    mapping: 'socket',
    from: 'await update(value);',
    to: 'return;',
    evidence: 'Subscription',
  },
  {
    id: 'stale-restored-state',
    mapping: 'socket',
    suite: 'mapping-upgrade.test.mjs',
    from: 'await update(value ?? initialValues[capabilityId] ?? null);',
    to: 'continue;',
    evidence: 'after offline source change',
  },
  {
    id: 'close-during-report',
    mapping: 'light-dimmable',
    suite: 'device-reshare.test.mjs',
    from: 'await Promise.all(pending);',
    to: '// Mutated: close the endpoint while a report is in progress.',
    testName: 'unsharing waits for a Homey report already writing to Matter',
    evidence: 'Error in capability instance callback',
  },
  {
    id: 'stale-ac-power',
    mapping: 'airconditioning',
    suite: 'mapping-air-conditioner.test.mjs',
    from: 'power.state.onOff = value !== Thermostat.SystemMode.Off;',
    to: '// Mutated: wait for the separate Homey power report.',
    testName: 'Tuya AC keeps Auto active when mode is reported before power',
    evidence: 'false !== true',
  },
  {
    id: 'unknown-boolean-reported-as-known',
    mapping: 'alarm_occupancy',
    suite: 'mapping-availability.test.mjs',
    from: 'initialized && available && !unknownReading',
    to: 'initialized && available',
    evidence: 'Unknown boolean must be unavailable',
  },
  {
    id: 'inverted-water-alarm',
    mapping: 'alarm_water',
    from: 'await endpoint.set({ booleanState: { stateValue: value } });',
    to: 'await endpoint.set({ booleanState: { stateValue: !value } });',
    evidence: 'alarm_water/alarm_water initial',
  },
  {
    id: 'wrong-energy-unit',
    mapping: 'meter_power',
    file: 'lib/mappings/PowerTelemetry.mjs',
    from: 'Math.round(value * 1000000)',
    to: 'Math.round(value * 1000)',
    evidence: 'meter_power/meter_power initial',
  },
  {
    id: 'wrong-battery-scale',
    mapping: 'measure_battery',
    file: 'lib/mappings/PowerTelemetry.mjs',
    from: 'Math.round(Math.max(0, Math.min(100, value)) * 2)',
    to: 'Math.round(Math.max(0, Math.min(100, value)))',
    evidence: 'measure_battery/measure_battery initial',
  },
  {
    id: 'wrong-fan-scale',
    mapping: 'fan-speed',
    file: 'lib/mappings/FanMapping.mjs',
    from: 'Math.min(1, value)',
    to: 'Math.min(1, value / 2)',
    evidence: 'fan-speed/fan_speed initial',
  },
  {
    id: 'conflicting-color-mode',
    mapping: 'light-extended-temperature',
    from: 'this.state.enhancedColorMode = endpointProperties.colorControl.enhancedColorMode;',
    to: 'this.state.enhancedColorMode = 1;',
    evidence: 'Color mode attributes must agree',
    also: [
      'enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,',
      'enhancedColorMode: 1,',
    ],
  },
];
const results = [];
for (const mutation of mutations) {
  const directory = await mkdtemp(join(tmpdir(), 'bridge-mutation-'));
  try {
    await cp(join(root, 'lib'), join(directory, 'lib'), { recursive: true });
    await cp(join(root, 'tests'), join(directory, 'tests'), {
      recursive: true,
      filter: (path) => {
        return resolve(path) !== artifacts;
      },
    });
    await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir');
    if (mutation.removeAttribute) {
      const path = join(directory, 'tests/mappings/matter-surface.json');
      const catalog = JSON.parse(await readFile(path, 'utf8'));
      delete catalog.clusters.ElectricalPowerMeasurement.attributes['0'];
      await writeFile(path, JSON.stringify(catalog));
    } else {
      const server = join(directory, mutation.file ?? 'lib/MatterBridgeServer.mjs');
      let source = await readFile(server, 'utf8');
      assert.ok(source.includes(mutation.from), `Mutation target moved: ${mutation.id}`);
      source = source.replaceAll(mutation.from, mutation.to);
      if (mutation.also) {
        assert.ok(source.includes(mutation.also[0]), `Mutation target moved: ${mutation.id}`);
        source = source.replaceAll(...mutation.also);
      }
      await writeFile(server, source);
    }

    const failuresFile = join(directory, 'failures.jsonl');
    const result = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--test', '--test-reporter=tap', '--test-reporter-destination=stdout',
          `--test-reporter=${join(directory, 'tests/mappings/mutation-reporter.mjs')}`,
          `--test-reporter-destination=${failuresFile}`,
          join(directory, 'tests', mutation.suite ?? 'mapping-behavior.test.mjs'),
        ],
        {
          cwd: directory,
          env: { ...process.env, MAPPING_CASE: mutation.mapping },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let output = '';
      const capture = (chunk) => {
        output += chunk;
      };
      child.stdout.on('data', capture);
      child.stderr.on('data', capture);
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 120000);
      child.on('error', (cause) => {
        clearTimeout(timer);
        reject(cause);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, output });
      });
    });
    const failures = (await readFile(failuresFile, 'utf8')).split('\n').filter(Boolean).map((line) => {
      return JSON.parse(line);
    });
    const detected = TestEvidence.detectsMutation(result, mutation, failures);
    await writeFile(join(artifacts, `mutation-${mutation.id}.log`), result.output);
    results.push({ id: mutation.id, detected, evidence: mutation.evidence });
    console.log(`${detected ? 'DETECTED' : 'NOT DETECTED'} ${mutation.id}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
await writeFile(
  join(artifacts, 'mutations.json'),
  JSON.stringify(
    { runtime: process.version, completedAt: new Date().toISOString(), results },
    null,
    2,
  ) + '\n',
);
assert.ok(
  results.every((result) => {
    return result.detected;
  }),
  'Mutation checks did not detect every seeded defect',
);

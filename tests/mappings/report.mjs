import { artifacts as directory } from './artifacts.mjs';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { mkdir, readdir, writeFile, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { mappingCoverage } from './coverage.mjs';
import { mappings } from './manifest.mjs';
import { TestEvidence } from './TestEvidence.mjs';

if (process.env.MAPPING_CASE) {
  throw new Error('The acceptance report requires every mapping; unset MAPPING_CASE.');
}

const surfaceFile = new URL('surface.json', directory);
await mkdir(directory, { recursive: true });
await rm(surfaceFile, { force: true });

const evidence = new TestEvidence();
let failed = false;
// Keep the report's suite selection in sync with npm run test:mappings.
const tests = new URL('../', import.meta.url);
const files = (await readdir(tests)).filter((name) => {
  return name.startsWith('mapping-') && name.endsWith('.test.mjs');
}).sort().map((name) => {
  return fileURLToPath(new URL(name, tests));
});
const stream = run({ concurrency: 3, files });
stream.on('test:pass', (result) => {
  evidence.record('test:pass', result);
});
stream.on('test:fail', (result) => {
  evidence.record('test:fail', result);
});
stream.compose(spec).pipe(process.stdout);
await new Promise((resolve, reject) => {
  stream.on('end', resolve);
  stream.on('error', reject);
});

const results = mappings.map(({ id }) => {
  return { id, status: evidence.require(id) };
});
const summary = results.map(({ id, status }) => {
  return `| ${id} | ${status} |`;
});
const coverage = await mappingCoverage();
let surface = { counts: {}, entries: [] };
try {
  surface = JSON.parse(await readFile(surfaceFile, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') {
    throw error;
  }
  failed = true;
}
const phases = [
  'off lights honor ExecuteIfOff for direct brightness and color commands',
  'aggregate power does not create an extra switch alongside independent channels',
  'a device becoming ready during startup is initialized exactly once',
  'a paired controller sees all parts before delayed drivers supply capability metadata',
  'a successful individual lookup restores a shared device omitted from the startup list',
  'a late driver can change capabilities without leaving a stale control behind',
  'a paired upgrade without saved mappings waits for driver metadata before starting Matter',
  'a completed close that reports an error still allows immediate re-sharing',
  'an unfinished close keeps the selection available for retry',
  'unsharing during the last controller reset removes the endpoint and permits sharing again',
  'bridge mapping contracts through a Matter controller',
  'every mapping restores current Homey state with an existing pairing',
  '0.9.0 storage retains paired endpoints alongside new variants',
  'legacy color values outside current limits restore the paired light before validation',
  'Homey renames reach the controller without replacing the device',
  'restart refreshes a persisted Matter name from Homey',
  'names follow Homey through delayed readiness and disable/re-enable',
  'unknown boolean readings stay unavailable until a known reading arrives',
  'new Homey light groups and virtual sockets work before their first command',
  'water and contact sensors stay reachable without a battery alarm reading',
  'Tuya AC keeps Auto controls apart while Homey mode confirmation is delayed',
  'Tuya AC keeps the active target when a rounded report arrives before Auto',
  'Tuya AC sends only the active setpoint when both arrive before Auto',
  'write-only power cannot block measurements or a readable sibling switch',
  'losing readable socket power preserves the existing power and energy meters',
  'dim and thermostat controls work independently of write-only power',
  'Tuya AC applies an explicit target sent in the same write as Auto',
  'Tuya AC preserves Auto when power arrives before the mode report',
  'Tuya AC keeps Auto active when mode is reported before power',
  'Tuya AC rolls back power and mode together when starting fails',
  'Tuya Local AC exposes cooling and auto and uses its separate power switch',
  'Tuya AC syncs Auto from either side and restores it after power cycling',
  'Tuya AC links both Auto controls to one target across reports and restart',
  'Tuya AC upgrades a paired heating-only endpoint and preserves its selected mode',
  'standard thermostat modes take precedence and Gree controls reach Homey',
  'mixed water sensors follow source availability without inventing readings',
  'bulk additions preserve endpoint structure and report power and water changes',
  'existing on/off fan upgrades in place and handles official speed, off and unknown readings',
  'removing custom speed preserves a paired fan on/off endpoint',
  'a secondary channel write preserves its Homey capability suffix',
  'independent light channels route full capability IDs and retain identity after restart',
  're-sharing after another device and a restart preserves both thermostat channels',
  'saturation reports preserve hue without publishing inactive XY coordinates',
  'light feedback never echoes a dim command and explicit stops target the active mode',
  'energy and battery additions preserve existing socket endpoints and pairing',
  'battery percentage clamps limits without turning unknown into zero',
  'step and individual color commands reach Homey and propagate source rejections',
  'continuous brightness and color movement stops issuing Homey writes after Stop',
  'cover commands reject unavailable source operations and timed unlock is not advertised',
  'scene recall applies stored source state and propagates Homey failures',
  'Identify explicitly advertises no physical identification and maintains its countdown',
  'independent channel movement cleans up on disable and works after re-enabling',
  'a cover with position and movement capabilities preserves its endpoint and can stop',
  'brightness limits couple on/off through Homey and honor execution while off',
  'an unchanged hue target still switches the physical color mode and preserves rejected state',
  'Matter 1.6.1 validates every manifest variant without hiding conformance warnings',
  'XY color commands preserve existing light identity and control the source',
  'lighting feature commands control the source and preserve rejection behavior',
  'privacy-enabled group commands reach only group members before and after restart',
  'Matter.js migrates legacy resumption records and loads the original persisted subscription',
  '0.18.0 storage reconnects without pairing and retains names, identities and reports',
  '0.17.9 pairing, controller cache, groups and scenes survive the 0.18 upgrade',
  'lock commands retain Homey control while honoring the SDK operating-mode checks',
  'lock state changes only after Homey confirms physical completion',
  'queued lighting ticks cannot switch off a device or shorten a replacement countdown',
  'lighting timers respect manual control and command rejection on every mapping',
  'dim-only light channels switch their own source and retain paired endpoints',
  'read-only fan speed still permits writable Off controls',
  'auto thermostat forwards both targets when a command crosses the deadband',
  'Fahrenheit thermostat reports, limits and controller commands use hundredths of Celsius on Matter',
  'each temperature channel uses its own units, including a separate cooling target',
  'existing pairings recover from Fahrenheit values stored as Celsius without writing to Homey',
  'shutdown attempts every subscription and closes Matter despite cleanup failures',
  'disable cleans remaining resources after a rejected destroy and allows re-enabling',
  'acceptance evidence rejects skipped, todo, missing and failing tests',
  'filtered acceptance reports fail before running or replacing full-report artifacts',
  'historical fixture generators refuse the current SDK without replacing evidence',
  'backend reverse control enforces the declared channel-specific quantization allowance',
].map((name) => {
  return `| ${name} | ${evidence.require(name)} |`;
});
const surfaceRows = surface.entries.map((entry) => {
  if (entry.test) {
    evidence.require(entry.test);
  }
  return `| ${entry.cluster}.${entry.name} | ${entry.kind} | ${entry.status} | ${entry.reason} |`;
});
failed ||= evidence.failed;
const report = [
  `# Mapping test report`,
  '',
  `Runtime: ${process.version}. Result: ${failed ? 'FAIL' : 'PASS'}.`,
  '',
  '| Phase | Result |',
  '| --- | --- |',
  ...phases,
  '',
  '| Variant | Result |',
  '| --- | --- |',
  ...summary,
  '',
  coverage,
  '',
  '## Advertised Matter surface',
  '',
  'Classifications describe coverage responsibilities. Delegated behavior and explicit gaps are not counted as independently tested. Physical controller checks remain a separate release gate.',
  '',
  `Observed members: ${surface.counts.tested ?? 0} tested, ${surface.counts.delegated ?? 0} delegated, ${surface.counts.gap ?? 0} gaps. An empty inventory means the surface audit did not complete.`,
  '',
  '| Member | Kind | Classification | Evidence / limitation |',
  '| --- | --- | --- | --- |',
  ...surfaceRows,
  '',
].join('\n');
await writeFile(new URL('report.md', directory), report);
await writeFile(new URL('contracts.json', directory), JSON.stringify({ results }, null, 2));
console.log(`Report: ${fileURLToPath(new URL('report.md', directory))}`);
process.exitCode = failed ? 1 : 0;

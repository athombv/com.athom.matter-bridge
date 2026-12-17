import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { mappingProfiles } from '../../scripts/integration/mapping-profiles.mjs';
import { createBridge } from './support/bridge.mjs';
import { HomeyMatterController } from './support/HomeyMatterController.mjs';
import { eventually } from './support/eventually.mjs';

test('Homey imports each mapping and round-trips its capabilities', { timeout: 540000, concurrency: 6 }, async (t) => {
  const types = Object.keys(mappingProfiles);
  const { homey, devices, byType } = await createBridge(t, { types, commission: false });
  const controller = new HomeyMatterController(homey);
  t.after(async () => { await controller.close(); });

  for (const device of devices) {
    await homey.share(device.id, true);
  }
  await controller.connect((message) => { t.diagnostic(message); });

  const all = Object.values(await homey.request('/manager/devices/device'));
  const imported = all.filter((device) => { return device.flags.includes('matter'); });
  const results = [];
  t.after(async () => {
    await writeFile('/output/mappings.json', JSON.stringify({ version: homey.version, results }, null, 2));
  });

  const testPromises = types.map((type) => {
    const profile = mappingProfiles[type];
    const source = byType[type];
    return t.test(profile.id, async () => {
      const result = { id: profile.id, status: 'FAIL', reports: [], commands: [] };
      results.push(result);
      const copies = imported.filter((device) => { return device.name === source.name; });
      assert.equal(copies.length, 1, `${profile.id}: expected one imported device`);
      const [copy] = copies;
      assert.equal(source.class, profile.class);
      assert.equal(source.virtualClass ?? null, profile.virtualClass ?? null);
      assert.deepEqual([...source.capabilities].sort(), Object.keys(profile.values).sort());
      await checkMapping(homey, source, copy, profile, result);
      result.status = 'PASS';
    });
  });
  await Promise.all(testPromises);
  assert.equal(results.length, types.length);
});

// Independent Homey-facing vectors. Use interior values to catch scaling and
// color conversion errors that endpoints at zero or full scale can conceal.
const vectors = {
  onoff: [false],
  dim: [0.25, 0.75],
  light_hue: [0.25],
  light_saturation: [0.25, 0.75, 0.5],
  light_temperature: [0.25, 0.75],
  light_mode: ['temperature', 'color'],
  target_temperature: [22.5, 23.5],
  thermostat_mode: ['off'],
  windowcoverings_set: [0.75, 0.5],
  windowcoverings_state: ['down', 'up'],
  locked: [false, true],
  fan_speed: [0.25, 0.75],
  measure_power: [7.25],
  meter_power: [2.125],
  measure_voltage: [225.5],
  measure_current: [2.5],
  measure_battery: [54],
  measure_temperature: [19.5],
  measure_humidity: [52],
  measure_luminance: [1000],
  measure_co: [8],
  measure_co2: [450],
  measure_pm1: [17],
  measure_pm10: [18],
  measure_pm25: [19],
  alarm_motion: [true],
  alarm_occupancy: [true],
  alarm_smoke: [false, true],
  alarm_contact: [true],
  alarm_water: [true],
  alarm_battery: [true],
};

function matches(value, expected, base) {
  const tolerance = { dim: 1 / 254, light_hue: 1 / 254, light_saturation: 1 / 254, light_temperature: 1 / 247 };
  if (typeof value === 'number' && typeof expected === 'number') {
    return Math.abs(value - expected) <= (tolerance[base] ?? 0);
  }
  return value === expected;
}

function importedCapability(copy, id, profile) {
  const [base] = id.split('.');
  if (base === 'alarm_occupancy') {
    return 'alarm_motion';
  }
  if (id === 'meter_power.exported') {
    return id;
  }
  if (profile.id !== 'electrical-channels') {
    return base;
  }

  // This fixture creates two independent electrical endpoints in primary/secondary
  // order. The unqualified measure_power on the imported device is their sum.
  const channels = copy.capabilities.filter((name) => {
    return name.startsWith(`${base}.matter-`) && name.endsWith('-144');
  });
  assert.equal(channels.length, 2, `Missing ${base} channels in ${copy.capabilities}`);
  channels.sort((left, right) => { return left.localeCompare(right, 'en', { numeric: true }); });
  return channels[id.endsWith('.secondary') ? 1 : 0];
}

async function checkMapping(homey, source, copy, profile, result) {
  const capabilities = Object.keys(profile.values);
  for (const id of capabilities) {
    const [base] = id.split('.');
    const imported = importedCapability(copy, id, profile);
    const values = vectors[base];
    assert.ok(values, `Missing vector for ${id}`);
    assert.ok(copy.capabilities.includes(imported), `${id} missing in ${copy.capabilities}`);
    const label = `${profile.id} ${id} → ${imported}`;

    if (id === 'target_temperature.cool' && profile.values.target_temperature !== undefined) {
      // Homey exposes one setpoint selected by the current mode.
      await homey.report(source, { thermostat_mode: 'cool' });
      await eventually(label, async () => { return await homey.value(copy.id, 'thermostat_mode'); }, 'cool');
    }

    // Pairing can finish before the first subscription report. An unset
    // imported value cannot tell us which boolean transition to exercise.
    if (profile.values[id] !== null) {
      await eventually(`${label} initial subscription`, async () => {
        const value = await homey.value(copy.id, imported);
        if (base === 'onoff') {
          return value === profile.values[id];
        }
        return value !== null && value !== undefined;
      }, true, 15000);
    }

    await homey.control(source, { operation: 'clear-commands' });
    const before = await homey.value(copy.id, imported);
    const repeatInitial = base === 'light_saturation' || base === 'alarm_smoke';
    const reports = values.filter((value, index) => {
      return (repeatInitial && index > 0) || !matches(before, value, base);
    });
    assert.ok(reports.length, `${label} needs a changed value`);

    for (const report of reports) {
      await homey.report(source, { [id]: report });
      await eventually(`${label} report`, async () => {
        return await homey.value(copy.id, imported);
      }, report, 15000);
      if (base === 'light_saturation') {
        assert.equal(await homey.value(copy.id, 'light_hue'), 0.5, 'Saturation alone must preserve hue');
      }
    }

    const after = await homey.fixture(source);
    assert.deepEqual(after.commands, [], `${label} reports must not cause commands`);
    result.reports.push(id);

    if (profile.commands[id]) {
      const command = reverseValue(profile, id, base, after.values[id]);
      assert.notEqual(after.values[id], command, `${label} must exercise a real command`);
      await homey.set(copy.id, imported, command);
      await eventually(`${label} command must reach its driver`, async () => {
        const snapshot = await homey.fixture(source);
        const accepted = snapshot.commands.some((entry) => {
          return entry.capability === id && entry.accepted && matches(entry.value, command, base);
        });
        return accepted && matches(snapshot.values[id], command, base);
      }, true);
      result.commands.push(id);
    }
  }
}

function reverseValue(profile, id, base, reported) {
  if (base === 'light_mode' || base === 'light_saturation' || base === 'locked') {
    return vectors[base].find((value) => { return value !== reported; });
  }
  return profile.values[id];
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';

test('Fahrenheit thermostat reports, limits and controller commands use hundredths of Celsius on Matter', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'us', class: 'thermostat', capabilities: {
      target_temperature: { value: 69, units: '°F', min: 50, max: 86, setable: true },
      measure_temperature: { value: 68, units: '°F' },
      thermostat_mode: { value: 'cool', setable: true, values: [{ id: 'heat' }, { id: 'cool' }] },
    },
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.us;
  const endpoint = harness.endpoint(device.id);
  for (const [attribute, expected] of Object.entries({
    occupiedHeatingSetpoint: 2056, occupiedCoolingSetpoint: 2056, localTemperature: 2000,
    minHeatSetpointLimit: 1000, absMaxHeatSetpointLimit: 3000,
    absMinCoolSetpointLimit: 1000, maxCoolSetpointLimit: 3000,
  })) {
    assert.equal(await harness.read(endpoint, 'Thermostat', attribute), expected, attribute);
  }

  device.emit('measure_temperature', null);
  await harness.expectReport(endpoint, 'Thermostat', 'localTemperature', null);
  device.emit('measure_temperature', 77);
  device.emit('target_temperature', 72);
  await harness.expectReport(endpoint, 'Thermostat', 'localTemperature', 2500);
  await harness.expectReport(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2222);
  await harness.expectReport(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2222);
  assert.deepEqual(device.writes, []);

  await harness.write(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2250);
  await harness.write(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2100);
  assert.deepEqual(device.writes, [
    { capabilityId: 'target_temperature', value: 72.5 },
    { capabilityId: 'target_temperature', value: 69.8 },
  ]);
});

test('each temperature channel uses its own units, including a separate cooling target', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'ac', class: 'airconditioning', capabilities: {
      target_temperature: { value: 19, units: '°C', min: 10, max: 30, setable: true },
      'target_temperature.cool': { value: 77, units: '°F', min: 59, max: 86, setable: true },
      thermostat_mode: { value: 'cool', setable: true, values: [{ id: 'heat' }, { id: 'cool' }] },
      'measure_temperature.outdoor': { value: 14, units: '°F' },
    },
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.ac;
  const endpoint = harness.endpoint(device.id);
  const sensor = harness.endpoint(device.id, 'channel:outdoor:measure_temperature');
  assert.equal(await harness.read(endpoint, 'Thermostat', 'occupiedHeatingSetpoint'), 1900);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'occupiedCoolingSetpoint'), 2500);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'minCoolSetpointLimit'), 1500);
  assert.equal(await harness.read(sensor, 'TemperatureMeasurement', 'measuredValue'), -1000);

  device.emit('measure_temperature.outdoor', 32);
  device.emit('target_temperature.cool', 75);
  await harness.expectReport(sensor, 'TemperatureMeasurement', 'measuredValue', 0);
  await harness.expectReport(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2389);
  await harness.write(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2400);
  assert.deepEqual(device.writes, [{ capabilityId: 'target_temperature.cool', value: 75.2 }]);
});

test('existing pairings recover from Fahrenheit values stored as Celsius without writing to Homey', { timeout: 30000 }, async (t) => {
  // Seed the previous release's unconverted state before supplying the API unit on restart.
  const harness = await BridgeHarness.create([{
    id: 'legacy', class: 'thermostat', capabilities: {
      target_temperature: { value: 69, min: 50, max: 86, setable: true },
    },
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.legacy;
  const endpoint = harness.endpoint(device.id);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'occupiedHeatingSetpoint'), 6900);
  await harness.restart(() => {
    device.capabilitiesObj.target_temperature.units = '°F';
  });
  assert.equal(harness.endpoint(device.id), endpoint);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'occupiedHeatingSetpoint'), 2056);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'minHeatSetpointLimit'), 1000);
  assert.deepEqual(device.writes, []);
  await harness.write(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2200);
  assert.deepEqual(device.writes, [{ capabilityId: 'target_temperature', value: 71.6 }]);
});

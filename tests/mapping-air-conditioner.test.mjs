import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MatterBridgeServer } from '../lib/MatterBridgeServer.mjs';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';

const tuya = {
  id: 'tuya',
  class: 'airconditioning',
  driverId: 'homey:app:com.tuyalocal:air_conditioner',
  capabilities: {
    onoff: { value: false, setable: true },
    target_temperature: { value: 23, min: 16, max: 31, units: '°C', setable: true },
    measure_temperature: { value: 23.9, units: '°C' },
    ac_mode: {
      type: 'enum', value: 'cool', setable: true,
      values: ['auto', 'cool', 'dehumidify', 'fan', 'heat'].map((id) => { return { id }; }),
    },
  },
};

test('Tuya Local AC exposes cooling and auto and uses its separate power switch', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([tuya]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  const endpoint = harness.endpoint(device.id);
  const mode = async (value) => {
    await harness.expectReport(endpoint, 'Thermostat', 'systemMode', value);
    assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), value);
  };

  assert.equal(await harness.read(endpoint, 'Thermostat', 'controlSequenceOfOperation'), 4);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'occupiedCoolingSetpoint'), 2300);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'minCoolSetpointLimit'), 1600);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'maxCoolSetpointLimit'), 3100);
  await mode(0);
  assert.ok(MatterBridgeServer.getDeviceSupport(device).supportedCapabilities.includes('ac_mode'));
  assert.deepEqual(device.writes, []);

  await harness.write(endpoint, 'Thermostat', 'systemMode', 3);
  await mode(3);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', true);
  await harness.write(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2100);
  await harness.expectReport(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2100);
  await harness.write(endpoint, 'Thermostat', 'systemMode', 1);
  await mode(1);
  await harness.write(endpoint, 'Thermostat', 'systemMode', 0);
  await mode(0);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', false);
  assert.deepEqual(device.writes, [
    { capabilityId: 'onoff', value: true },
    { capabilityId: 'target_temperature', value: 21 },
    { capabilityId: 'ac_mode', value: 'auto' },
    { capabilityId: 'onoff', value: false },
  ]);

  device.emit('ac_mode', 'heat');
  device.emit('onoff', true);
  await mode(4);
  device.emit('ac_mode', 'cool');
  await mode(3);
  device.emit('onoff', false);
  await mode(0);
  assert.equal(device.writes.length, 4);

  device.rejectWrites = true;
  await assert.rejects(harness.write(endpoint, 'Thermostat', 'systemMode', 4));
  await mode(0);
  device.rejectWrites = false;
  await harness.write(endpoint, 'Thermostat', 'systemMode', 4);
  await mode(4);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', true);
  assert.deepEqual(device.writes.slice(4), [
    { capabilityId: 'ac_mode', value: 'heat' },
    { capabilityId: 'onoff', value: true },
  ]);
  assert.deepEqual(harness.errors, []);
});

test('Tuya AC upgrades a paired heating-only endpoint and preserves its selected mode', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{ ...tuya, driverId: 'other' }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  const endpoint = harness.endpoint(device.id);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'controlSequenceOfOperation'), 2);
  assert.ok(MatterBridgeServer.getDeviceSupport(device).unsupportedCapabilities.includes('ac_mode'));

  await harness.restart(() => {
    device.driverId = tuya.driverId;
    device.capabilitiesObj.onoff.value = true;
  });
  assert.equal(harness.endpoint(device.id), endpoint);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), 3);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'occupiedCoolingSetpoint'), 2300);
  assert.deepEqual(device.writes, []);

  await harness.invoke(endpoint, 'OnOff', 'off', {});
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 0);
  await harness.invoke(endpoint, 'OnOff', 'on', {});
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 3);
  assert.deepEqual(device.writes, [
    { capabilityId: 'onoff', value: false },
    { capabilityId: 'onoff', value: true },
  ]);
  assert.deepEqual(harness.errors, []);
});

test('standard thermostat modes take precedence and Gree controls reach Homey', { timeout: 30000 }, async (t) => {
  const thermostatMode = {
    type: 'enum', value: 'cool', setable: true,
    values: ['auto', 'cool', 'heat', 'dry', 'fan_only', 'off'].map((id) => { return { id }; }),
  };
  const capabilities = {
    onoff: { value: true, setable: true },
    measure_temperature: { value: 21, units: '°C' },
    target_temperature: { value: 23, min: 16, max: 30, setable: true },
    thermostat_mode: thermostatMode,
    fan_speed: { type: 'enum', value: 'auto', setable: true },
  };
  const support = MatterBridgeServer.getDeviceSupport({
    ...tuya, capabilitiesObj: { ...tuya.capabilities, thermostat_mode: thermostatMode },
  });
  assert.ok(support.unsupportedCapabilities.includes('ac_mode'));
  assert.ok(support.supportedCapabilities.includes('thermostat_mode'));

  const harness = await BridgeHarness.create([{
    id: 'gree', class: 'airconditioning', driverId: 'homey:app:com.gree:gree_cooper_hunter_hvac', capabilities,
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.gree;
  const endpoint = harness.endpoint(device.id);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), 3);
  await harness.write(endpoint, 'Thermostat', 'systemMode', 4);
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 4);
  await harness.write(endpoint, 'Thermostat', 'systemMode', 1);
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 1);
  await harness.invoke(endpoint, 'OnOff', 'off', {});
  await harness.expectReport(endpoint, 'OnOff', 'onOff', false);
  await harness.invoke(endpoint, 'OnOff', 'on', {});
  await harness.expectReport(endpoint, 'OnOff', 'onOff', true);
  device.emit('thermostat_mode', 'cool');
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 3);
  assert.deepEqual(device.writes, [
    { capabilityId: 'thermostat_mode', value: 'heat' },
    { capabilityId: 'thermostat_mode', value: 'auto' },
    { capabilityId: 'onoff', value: false },
    { capabilityId: 'onoff', value: true },
  ]);
  assert.deepEqual(harness.errors, []);
});

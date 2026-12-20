import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Write } from '@matter/main/protocol';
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
  await checkTargets(harness, endpoint, 1900, 2100);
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

test('Tuya AC syncs Auto from either side and restores it after power cycling', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([tuya]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  const endpoint = harness.endpoint(device.id);
  await harness.write(endpoint, 'Thermostat', 'systemMode', 1);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', true);
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 1);
  await checkTargets(harness, endpoint, 2200, 2400);
  assert.deepEqual(device.writes, [
    { capabilityId: 'ac_mode', value: 'auto' },
    { capabilityId: 'onoff', value: true },
  ]);
  device.writes.length = 0;
  device.emit('ac_mode', 'cool');
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 3);
  await checkTargets(harness, endpoint, 2100, 2300);
  device.emit('ac_mode', 'auto');
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 1);
  await checkTargets(harness, endpoint, 2200, 2400);
  device.emit('onoff', false);
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 0);
  device.emit('onoff', true);
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 1);
  await checkTargets(harness, endpoint, 2200, 2400);
  assert.deepEqual(device.writes, []);
  assert.deepEqual(harness.errors, []);
});

async function checkTargets(harness, endpoint, low, high) {
  for (const [attribute, expected] of [['occupiedHeatingSetpoint', low], ['occupiedCoolingSetpoint', high]]) {
    await harness.expectReport(endpoint, 'Thermostat', attribute, expected);
    assert.equal(await harness.read(endpoint, 'Thermostat', attribute), expected);
  }
}

test('Tuya AC keeps the active target when a rounded report arrives before Auto', { timeout: 30000 }, async (t) => {
  const fixture = structuredClone(tuya);
  fixture.capabilities.onoff.value = true;
  fixture.capabilities.target_temperature.value = 22;
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  device.reportWrites = false;
  const endpoint = harness.endpoint(device.id);

  // The controller can read both limits while the AC is still cooling.
  await checkTargets(harness, endpoint, 2000, 2200);
  await harness.write(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2450);
  device.emit('target_temperature', 25);
  await checkTargets(harness, endpoint, 2300, 2500);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), 3);

  device.emit('ac_mode', 'auto');
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 1);
  await checkTargets(harness, endpoint, 2400, 2600);
  await harness.write(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2200);
  device.emit('target_temperature', 23);
  await checkTargets(harness, endpoint, 2200, 2400);

  device.emit('ac_mode', 'heat');
  await checkTargets(harness, endpoint, 2300, 2500);
  device.emit('target_temperature', 30);
  await checkTargets(harness, endpoint, 3000, 3100);
  device.emit('ac_mode', 'cool');
  await checkTargets(harness, endpoint, 2800, 3000);
  device.emit('target_temperature', 17);
  await checkTargets(harness, endpoint, 1600, 1700);
  assert.deepEqual(device.writes, [
    { capabilityId: 'target_temperature', value: 24.5 },
    { capabilityId: 'target_temperature', value: 23 },
  ]);
  assert.deepEqual(harness.errors, []);
});

test('Tuya AC sends only the active setpoint when both arrive before Auto', { timeout: 30000 }, async (t) => {
  const fixture = structuredClone(tuya);
  fixture.capabilities.onoff.value = true;
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  device.reportWrites = false;
  const endpoint = harness.endpoint(device.id);
  const cluster = BridgeHarness.cluster('Thermostat').Cluster;
  const attribute = (attributes, value) => {
    return Write.Attribute({ endpoint, cluster, attributes, value });
  };

  for (const [mode, expectedMode, target] of [['cool', 3, 24.5], ['heat', 4, 22]]) {
    device.emit('ac_mode', mode);
    await harness.expectReport(endpoint, 'Thermostat', 'systemMode', expectedMode);
    const result = await harness.peer.interaction.write(Write(
      attribute('occupiedHeatingSetpoint', 2200),
      attribute('occupiedCoolingSetpoint', 2450),
      attribute('systemMode', 1),
    ));
    assert.deepEqual(result.map((response) => { return response.status; }), [0, 0, 0]);
    await checkTargets(harness, endpoint, target * 100 - 100, target * 100 + 100);
    assert.deepEqual(device.writes.splice(0), [
      { capabilityId: 'target_temperature', value: target },
      { capabilityId: 'ac_mode', value: 'auto' },
    ]);
  }
  assert.deepEqual(harness.errors, []);
});

test('Tuya AC links both Auto controls to one target across reports and restart', { timeout: 30000 }, async (t) => {
  const fixture = structuredClone(tuya);
  fixture.capabilities.onoff.value = true;
  fixture.capabilities.ac_mode.value = 'auto';
  fixture.capabilities.target_temperature.value = 27;
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  const endpoint = harness.endpoint(device.id);
  const heat = 'occupiedHeatingSetpoint';
  const cool = 'occupiedCoolingSetpoint';

  await checkTargets(harness, endpoint, 2600, 2800);
  for (const [target, low, high] of [[16, 1600, 1700], [31, 3000, 3100], [27, 2600, 2800]]) {
    device.emit('target_temperature', target);
    await checkTargets(harness, endpoint, low, high);
  }
  await harness.restart();
  assert.equal(harness.endpoint(device.id), endpoint);
  await checkTargets(harness, endpoint, 2600, 2800);
  assert.deepEqual(device.writes, []);

  device.rejectWrites = true;
  await assert.rejects(harness.write(endpoint, 'Thermostat', heat, 2500));
  await checkTargets(harness, endpoint, 2600, 2800);
  device.rejectWrites = false;
  await harness.write(endpoint, 'Thermostat', heat, 2500);
  await checkTargets(harness, endpoint, 2500, 2700);
  await harness.write(endpoint, 'Thermostat', cool, 2900);
  await checkTargets(harness, endpoint, 2700, 2900);

  // Both attributes may be written together, including a wider range than the AC can represent.
  const cluster = BridgeHarness.cluster('Thermostat').Cluster;
  for (const [low, high] of [[2400, 2600], [2300, 3000]]) {
    const result = await harness.peer.interaction.write(Write(
      Write.Attribute({ endpoint, cluster, attributes: heat, value: low }),
      Write.Attribute({ endpoint, cluster, attributes: cool, value: high }),
    ));
    assert.deepEqual(result.map((response) => { return response.status; }), [0, 0]);
    await checkTargets(harness, endpoint, low, low + 200);
  }
  await harness.write(endpoint, 'Thermostat', heat, 3100);
  await checkTargets(harness, endpoint, 3000, 3100);
  await harness.write(endpoint, 'Thermostat', cool, 1600);
  await checkTargets(harness, endpoint, 1600, 1700);
  assert.deepEqual(device.writes, [26, 28, 25, 24, 31, 16].map((value) => {
    return { capabilityId: 'target_temperature', value };
  }));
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

test('Tuya AC keeps Auto controls apart while Homey mode confirmation is delayed', { timeout: 30000 }, async (t) => {
  const fixture = structuredClone(tuya);
  fixture.capabilities.onoff.value = true;
  fixture.capabilities.target_temperature.value = 27;
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  const endpoint = harness.endpoint(device.id);
  device.reportWrites = false;

  await harness.write(endpoint, 'Thermostat', 'systemMode', 1);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), 1);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'occupiedHeatingSetpoint'), 2600);
  await checkTargets(harness, endpoint, 2600, 2800);
  device.emit('target_temperature', 25);
  await checkTargets(harness, endpoint, 2400, 2600);
  device.emit('onoff', true);
  device.emit('measure_temperature', 24);
  await harness.expectReport(endpoint, 'Thermostat', 'localTemperature', 2400);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), 1);
  await checkTargets(harness, endpoint, 2400, 2600);
  device.emit('ac_mode', 'auto');
  await harness.write(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2300);
  device.emit('target_temperature', 24);
  await checkTargets(harness, endpoint, 2300, 2500);
  await harness.write(endpoint, 'Thermostat', 'systemMode', 3);
  await checkTargets(harness, endpoint, 2200, 2400);
  assert.deepEqual(device.writes, [
    { capabilityId: 'ac_mode', value: 'auto' },
    { capabilityId: 'target_temperature', value: 24 },
    { capabilityId: 'ac_mode', value: 'cool' },
  ]);
  assert.deepEqual(harness.errors, []);
});

test('Tuya AC applies an explicit target sent in the same write as Auto', { timeout: 30000 }, async (t) => {
  const fixture = structuredClone(tuya);
  fixture.capabilities.onoff.value = true;
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  device.reportWrites = false;
  const endpoint = harness.endpoint(device.id);
  const cluster = BridgeHarness.cluster('Thermostat').Cluster;
  const results = await harness.peer.interaction.write(Write(
    Write.Attribute({ endpoint, cluster, attributes: 'systemMode', value: 1 }),
    Write.Attribute({ endpoint, cluster, attributes: 'occupiedCoolingSetpoint', value: 2700 }),
  ));
  assert.deepEqual(results.map((result) => { return result.status; }), [0, 0]);
  await checkTargets(harness, endpoint, 2500, 2700);
  assert.deepEqual(device.writes, [
    { capabilityId: 'ac_mode', value: 'auto' },
    { capabilityId: 'target_temperature', value: 26 },
  ]);
  assert.deepEqual(harness.errors, []);
});

test('Tuya AC preserves Auto when power arrives before the mode report', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([tuya]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  device.reportWrites = false;
  const endpoint = harness.endpoint(device.id);
  await harness.write(endpoint, 'Thermostat', 'systemMode', 1);
  device.emit('onoff', true);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', true);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), 1);
  await checkTargets(harness, endpoint, 2200, 2400);
  device.emit('ac_mode', 'heat');
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 4);
  await checkTargets(harness, endpoint, 2300, 2500);
  assert.deepEqual(device.writes, [
    { capabilityId: 'ac_mode', value: 'auto' },
    { capabilityId: 'onoff', value: true },
  ]);
  assert.deepEqual(harness.errors, []);
});

test('Tuya AC keeps Auto active when mode is reported before power', { timeout: 30000 }, async (t) => {
  const fixture = structuredClone(tuya);
  fixture.capabilities.target_temperature.value = 26;
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  const endpoint = harness.endpoint(device.id);
  device.reportWrites = false;

  await harness.write(endpoint, 'Thermostat', 'systemMode', 1);
  device.emit('ac_mode', 'auto');
  device.emit('target_temperature', 26);
  device.emit('measure_temperature', 23.5);
  await harness.expectReport(endpoint, 'Thermostat', 'localTemperature', 2350);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), 1);
  assert.equal(await harness.read(endpoint, 'OnOff', 'onOff'), true);
  await checkTargets(harness, endpoint, 2500, 2700);

  await harness.write(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2200);
  device.emit('target_temperature', 23);
  device.emit('onoff', true);
  await checkTargets(harness, endpoint, 2200, 2400);
  assert.deepEqual(device.writes, [
    { capabilityId: 'ac_mode', value: 'auto' },
    { capabilityId: 'onoff', value: true },
    { capabilityId: 'target_temperature', value: 23 },
  ]);
  device.emit('onoff', false);
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 0);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', false);
  assert.deepEqual(harness.errors, []);
});

test('Tuya AC rolls back power and mode together when starting fails', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([tuya]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.tuya;
  const endpoint = harness.endpoint(device.id);
  const write = device.setCapabilityValue.bind(device);
  device.setCapabilityValue = async (command) => {
    if (command.capabilityId === 'onoff') {
      throw new Error('AC rejected power on');
    }
    await write(command);
  };

  await assert.rejects(harness.write(endpoint, 'Thermostat', 'systemMode', 1));
  assert.equal(await harness.read(endpoint, 'OnOff', 'onOff'), false);
  assert.equal(await harness.read(endpoint, 'Thermostat', 'systemMode'), 0);
  assert.deepEqual(device.writes, [{ capabilityId: 'ac_mode', value: 'auto' }]);

  // A remembered mode alone does not power on the AC.
  device.emit('ac_mode', 'cool');
  device.emit('onoff', true);
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 3);
  device.emit('ac_mode', 'auto');
  await harness.expectReport(endpoint, 'Thermostat', 'systemMode', 1);
  await checkTargets(harness, endpoint, 2200, 2400);
  assert.equal(device.attempts, 1);
  assert.deepEqual(harness.errors, []);
});

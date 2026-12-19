import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { MatterBridgeServer } from '../lib/MatterBridgeServer.mjs';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';
import { mappings } from './mappings/manifest.mjs';

test('dim-only light channels switch their own source and retain paired endpoints', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'dim-channel', class: 'light', capabilities: {
      onoff: { value: true, setable: true },
      'dim.secondary': { value: 0.6, setable: true },
    },
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices['dim-channel'];
  const main = harness.endpoint(device.id);
  const secondary = harness.endpoint(device.id, 'channel:secondary:main');
  assert.equal(await harness.read(secondary, 'OnOff', 'onOff'), true);

  await harness.invoke(secondary, 'OnOff', 'off', {});
  await harness.expectReport(secondary, 'OnOff', 'onOff', false);
  await harness.invoke(secondary, 'OnOff', 'on', {});
  await harness.expectReport(secondary, 'OnOff', 'onOff', true);
  assert.deepEqual(device.writes, [
    { capabilityId: 'dim.secondary', value: 0 },
    { capabilityId: 'dim.secondary', value: 0.6 },
  ]);
  assert.equal(await harness.read(main, 'OnOff', 'onOff'), true);

  device.rejectWrites = true;
  await assert.rejects(harness.invoke(secondary, 'OnOff', 'off', {}));
  device.rejectWrites = false;
  assert.equal(await harness.read(secondary, 'OnOff', 'onOff'), true);
  device.emit('dim.secondary', 0);
  await harness.expectReport(secondary, 'OnOff', 'onOff', false);
  device.emit('dim.secondary', 0.25);
  await harness.expectReport(secondary, 'OnOff', 'onOff', true);
  await harness.restart();
  assert.equal(harness.endpoint(device.id), main);
  assert.equal(harness.endpoint(device.id, 'channel:secondary:main'), secondary);
  await harness.invoke(secondary, 'OnOff', 'toggle', {});
  await harness.expectReport(secondary, 'OnOff', 'onOff', false);
  await harness.restart();
  await harness.invoke(secondary, 'OnOff', 'on', {});
  await harness.expectReport(secondary, 'OnOff', 'onOff', true);
  assert.deepEqual(device.writes.at(-1), { capabilityId: 'dim.secondary', value: 0.25 });
  assert.equal(await harness.read(main, 'OnOff', 'onOff'), true);
  assert.deepEqual(harness.errors, []);
});

test('dim-only channels remember independent levels when Homey switches them off', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'two-dimmers', class: 'light', capabilities: {
      dim: { value: 0.37, setable: true },
      'dim.other': { value: 0.62, setable: true },
    },
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices['two-dimmers'];
  const main = harness.endpoint(device.id);
  const other = harness.endpoint(device.id, 'channel:other:main');
  device.emit('dim', 0);
  device.emit('dim.other', 0);
  await harness.expectReport(main, 'OnOff', 'onOff', false);
  await harness.expectReport(other, 'OnOff', 'onOff', false);

  await harness.restart();
  assert.deepEqual(device.writes, []);
  await harness.invoke(main, 'OnOff', 'on', {});
  await harness.invoke(other, 'OnOff', 'on', {});
  await harness.expectReport(main, 'OnOff', 'onOff', true);
  await harness.expectReport(other, 'OnOff', 'onOff', true);
  assert.deepEqual(device.writes, [
    { capabilityId: 'dim', value: 0.37 },
    { capabilityId: 'dim.other', value: 0.62 },
  ]);
});

test('read-only fan speed still permits writable Off controls', { timeout: 15000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'readonly-fan', class: 'fan', capabilities: {
      onoff: { value: true, setable: true }, fan_speed: { value: 0.5, setable: false },
    },
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices['readonly-fan'];
  const endpoint = harness.endpoint(device.id);
  for (const attribute of ['fanMode', 'percentSetting']) {
    await harness.write(endpoint, 'FanControl', attribute, 0);
    await harness.expectReport(endpoint, 'OnOff', 'onOff', false);
    assert.equal(device.capabilitiesObj.fan_speed.value, 0.5);
    device.emit('onoff', true);
    await harness.expectReport(endpoint, 'FanControl', 'percentCurrent', 50);
  }
  assert.deepEqual(device.writes, [
    { capabilityId: 'onoff', value: false }, { capabilityId: 'onoff', value: false },
  ]);
  await assert.rejects(harness.write(endpoint, 'FanControl', 'percentSetting', 75));
  device.capabilitiesObj.onoff.setable = false;
  await assert.rejects(harness.write(endpoint, 'FanControl', 'fanMode', 0));
  assert.equal(await harness.read(endpoint, 'OnOff', 'onOff'), true);
});

test('auto thermostat forwards both targets when a command crosses the deadband', { timeout: 15000 }, async (t) => {
  const fixture = {
    id: 'auto-deadband', class: 'thermostat', capabilities: {
      target_temperature: { value: 20, min: 16, max: 30, setable: true },
      'target_temperature.cool': { value: 22, min: 16, max: 30, setable: true },
      thermostat_mode: { value: 'auto', setable: true, values: [{ id: 'heat' }, { id: 'cool' }, { id: 'auto' }] },
    },
  };
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices[fixture.id];
  const endpoint = harness.endpoint(device.id);
  // This bridge declares a zero deadband; even that requires moving the opposite target
  // when heating crosses above cooling or cooling crosses below heating.
  for (const [mode, amount, heat, cool] of [[0, 30, 23, 23], [1, -30, 20, 20]]) {
    device.writes.length = 0;
    await harness.invoke(endpoint, 'Thermostat', 'setpointRaiseLower', { mode, amount });
    await harness.expectReport(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', heat * 100);
    await harness.expectReport(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', cool * 100);
    assert.equal(device.writes.length, 2, 'Each separate target must be written exactly once');
    assert.deepEqual(Object.fromEntries(device.writes.map((write) => {
      return [write.capabilityId, write.value];
    })), { target_temperature: heat, 'target_temperature.cool': cool });
    assert.equal(device.capabilitiesObj.target_temperature.value, heat);
    assert.equal(device.capabilitiesObj['target_temperature.cool'].value, cool);
  }
  assert.deepEqual(harness.errors, []);
});

test('a shared thermostat target is written once per controller transaction', { timeout: 15000 }, async (t) => {
  const fixture = {
    id: 'shared-target', class: 'thermostat', capabilities: {
      target_temperature: { value: 20, min: 16, max: 30, setable: true },
      thermostat_mode: { value: 'auto', setable: true, values: [{ id: 'heat' }, { id: 'cool' }, { id: 'auto' }] },
    },
  };
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices[fixture.id];
  const endpoint = harness.endpoint(device.id);

  // Both setpoints change together. Returning to the same target in a later
  // transaction must still reach Homey, including after a driver rejection.
  device.rejectWrites = true;
  await assert.rejects(harness.write(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2200));
  assert.equal(device.attempts, 1);
  device.rejectWrites = false;

  await harness.write(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2200);
  await harness.expectReport(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2200);
  for (const amount of [-20, 20]) {
    await harness.invoke(endpoint, 'Thermostat', 'setpointRaiseLower', { mode: 2, amount });
    const expected = amount < 0 ? 2000 : 2200;
    await harness.expectReport(endpoint, 'Thermostat', 'occupiedHeatingSetpoint', expected);
    await harness.expectReport(endpoint, 'Thermostat', 'occupiedCoolingSetpoint', expected);
  }
  assert.deepEqual(device.writes, [
    { capabilityId: 'target_temperature', value: 22 },
    { capabilityId: 'target_temperature', value: 20 },
    { capabilityId: 'target_temperature', value: 22 },
  ]);
  assert.deepEqual(harness.errors, []);
});

test('shutdown attempts every subscription and closes Matter despite cleanup failures', async () => {
  const server = new MatterBridgeServer({ api: { devices: new EventEmitter() }, debug: () => {} });
  const calls = [];
  const failures = [new Error('first subscription'), new Error('second subscription')];
  server.deviceCapabilityInstances = { a: {
    first: { async destroy() { calls.push('first'); throw failures[0]; } },
    second: { async destroy() { calls.push('second'); throw failures[1]; } },
    third: { async destroy() { calls.push('third'); } },
  } };
  server.serverNode = { async close() { calls.push('server'); } };
  await assert.rejects(server.stop(), (error) => {
    assert.deepEqual(error.errors, failures);
    return true;
  });
  assert.deepEqual(calls, ['first', 'second', 'third', 'first', 'second', 'server']);
  assert.deepEqual(server.deviceCapabilityInstances, {});
  assert.equal(server.serverNode, null);
});

test('disable cleans remaining resources after a rejected destroy and allows re-enabling', { timeout: 15000 }, async (t) => {
  const fixture = mappings.find((item) => { return item.id === 'socket'; });
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.socket;
  const instance = harness.bridge.deviceCapabilityInstances.socket.onoff;
  const destroy = instance.destroy.bind(instance);
  instance.destroy = async () => {
    await destroy();
    throw new Error('Cleanup reported a failure');
  };
  await harness.bridge.disableDevice(device.id);
  assert.equal(harness.bridge.deviceEndpoints.socket, undefined);
  assert.equal(harness.bridge.deviceEndpointInstances.socket, undefined);
  assert.equal(harness.bridge.deviceCapabilityInstances.socket, undefined);
  for (const listeners of device.listeners.values()) {
    assert.equal(listeners.size, 0);
  }
  await harness.bridge.enableDevice(device.id);
  await harness.invoke(harness.endpoint(device.id), 'OnOff', 'off', {});
  await harness.expectReport(harness.endpoint(device.id), 'OnOff', 'onOff', false);
  for (const listeners of device.listeners.values()) {
    assert.equal(listeners.size, 1);
  }
});

test('a failed unsubscribe before removal does not leave duplicate listeners after re-sharing', { timeout: 15000 }, async (t) => {
  const fixture = mappings.find((item) => { return item.id === 'socket'; });
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.socket;
  const instance = harness.bridge.deviceCapabilityInstances.socket.onoff;
  const [oldListener] = device.listeners.get('onoff');
  const destroy = instance.destroy.bind(instance);
  let attempts = 0;
  instance.destroy = async () => {
    attempts++;
    if (attempts === 1) {
      throw new Error('Unsubscribe failed before removing the listener');
    }

    await destroy();
  };

  await harness.bridge.disableDevice(device.id);
  await harness.bridge.enableDevice(device.id);
  assert.equal(device.listeners.get('onoff').size, 1);
  assert.equal(attempts, 2);
  const errorCount = harness.errors.length;
  oldListener(false);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(harness.errors.length, errorCount);
  assert.equal(await harness.read(harness.endpoint(device.id), 'OnOff', 'onOff'), true);
  device.emit('onoff', false);
  await harness.expectReport(harness.endpoint(device.id), 'OnOff', 'onOff', false);
});

async function recommission(harness) {
  harness.peer = await harness.controller.peers.commission({
    passcode: harness.options.passcode,
    longDiscriminator: harness.options.discriminator,
    timeout: 10000,
    onAttestationFailure: true,
  });
  await harness.peer.start();
  await harness.subscribe();
}

test('pairing again after the last fabric leaves restores source values and controller writes', { timeout: 45000 }, async (t) => {
  const fixtures = mappings.filter((fixture) => {
    return ['thermostat-off-heat', 'fan-speed', 'socket-with-energy'].includes(fixture.id);
  });
  const harness = await BridgeHarness.create(fixtures);
  t.after(async () => { await harness.close(); });
  const server = harness.bridge.serverNode;
  const thermostat = harness.devices['thermostat-off-heat'];
  const fan = harness.devices['fan-speed'];
  const socket = harness.devices['socket-with-energy'];

  thermostat.emit('target_temperature', 23);
  await harness.expectReport(harness.endpoint(thermostat.id), 'Thermostat', 'occupiedHeatingSetpoint', 2300);
  await harness.subscription.close();
  await harness.readInteraction.close();
  const online = new Promise((resolve) => {
    server.lifecycle.online.once(() => { resolve(); });
  });
  await harness.peer.decommission();
  await online;
  assert.equal(server.lifecycle.isCommissioned, false);

  await recommission(harness);

  const climate = harness.endpoint(thermostat.id);
  const speed = harness.endpoint(fan.id);
  const energy = harness.endpoint(socket.id, 'energy');
  assert.equal(await harness.read(climate, 'Thermostat', 'occupiedHeatingSetpoint'), 2300);
  assert.equal(await harness.read(speed, 'FanControl', 'percentCurrent'), 50);
  assert.deepEqual(await harness.read(energy, 'ElectricalEnergyMeasurement', 'cumulativeEnergyImported'), { energy: 1250000 });
  assert.equal(thermostat.attempts + fan.attempts + socket.attempts, 0);

  await harness.invoke(climate, 'Thermostat', 'setpointRaiseLower', { mode: 0, amount: -5 });
  await harness.write(climate, 'Thermostat', 'systemMode', 0);
  await harness.write(speed, 'FanControl', 'percentSetting', 25);
  assert.deepEqual(thermostat.writes, [
    { capabilityId: 'target_temperature', value: 22.5 },
    { capabilityId: 'thermostat_mode', value: 'off' },
  ]);
  assert.deepEqual(fan.writes, [{ capabilityId: 'fan_speed', value: 0.25 }]);
  assert.deepEqual(harness.errors, []);
});

test('unsharing during the last controller reset removes the endpoint and permits sharing again', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'socket', class: 'socket', capabilities: { onoff: { value: true, setable: true } },
  }]);
  t.after(async () => { await harness.close(); });
  const { bridge, devices: { socket } } = harness;
  const server = bridge.serverNode;
  await harness.subscription.close();
  await harness.readInteraction.close();

  // At this point child endpoints are inactive and the node has yet to restart them.
  let removal;
  server.lifecycle.reset.once(() => {
    removal = bridge.disableDevice(socket.id);
  });
  const online = new Promise((resolve) => {
    server.lifecycle.online.once(() => { resolve(); });
  });
  await harness.peer.decommission();
  await online;
  assert.ok(removal);
  await removal;
  assert.deepEqual(harness.errors, []);
  assert.equal(bridge.deviceEndpoints[socket.id], undefined);
  assert.equal(bridge.deviceEndpointInstances[socket.id], undefined);
  assert.equal(socket.listeners.get('onoff').size, 0);

  await bridge.enableDevice(socket.id);
  await recommission(harness);
  const endpoint = harness.endpoint(socket.id);
  assert.equal(await harness.read(endpoint, 'OnOff', 'onOff'), true);
  assert.equal(socket.listeners.get('onoff').size, 1);
  assert.deepEqual(socket.writes, []);
  assert.deepEqual(harness.errors, []);
});

test('a device becoming ready during startup is initialized exactly once', { timeout: 30000 }, async (t) => {
  class StartupBridge extends MatterBridgeServer {
    async __initEndpoint(device) {
      if (device.id === 'second') {
        const first = await this.api.devices.getDevice({ id: 'first' });
        first.ready = true;
        this.api.devices.emit('device.update', first);
      }
      await super.__initEndpoint(device);
    }
  }

  const socket = { class: 'socket', capabilities: { onoff: { value: false, setable: true } } };
  const harness = await BridgeHarness.create([
    { ...socket, id: 'first', ready: false }, { ...socket, id: 'second' },
  ], { serverClass: StartupBridge });
  t.after(async () => { await harness.close(); });
  const parent = harness.bridge.deviceEndpoints.first.number;
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), true);
  const first = harness.devices.first;
  assert.equal(first.listeners.get('onoff').size, 1);
  assert.deepEqual(first.writes, []);
  first.emit('onoff', true);
  await harness.expectReport(harness.endpoint(first.id), 'OnOff', 'onOff', true);
  assert.deepEqual(harness.errors, []);
});

test('a completed close that reports an error still allows immediate re-sharing', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'socket', class: 'socket', capabilities: { onoff: { value: false, setable: true } },
  }]);
  t.after(async () => { await harness.close(); });
  const { bridge } = harness;
  const parent = bridge.deviceEndpoints.socket;
  const child = harness.endpoint('socket');
  const close = parent.close.bind(parent);
  parent.close = async () => {
    await close();
    throw new Error('Teardown reported an error after removal');
  };
  await bridge.disableDevice('socket');
  await bridge.enableDevice('socket');
  assert.equal(bridge.deviceEndpoints.socket.number, parent.number);
  assert.equal(harness.endpoint('socket'), child);
  assert.equal(harness.devices.socket.listeners.get('onoff').size, 1);
  await harness.invoke(child, 'OnOff', 'on', {});
  await harness.expectReport(child, 'OnOff', 'onOff', true);
});

test('an unfinished close keeps the selection available for retry', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'socket', class: 'socket', capabilities: { onoff: { value: false, setable: true } },
  }]);
  t.after(async () => { await harness.close(); });
  const { bridge } = harness;
  const parent = bridge.deviceEndpoints.socket;
  const close = parent.close.bind(parent);
  parent.close = async () => {
    throw new Error('Close interrupted before destruction');
  };
  await assert.rejects(bridge.disableDevice('socket'), /Failed to clean up/);
  assert.equal(bridge.enabledDeviceIds.has('socket'), true);
  assert.equal(bridge.deviceEndpoints.socket, parent);

  parent.close = close;
  await bridge.disableDevice('socket');
  assert.equal(bridge.enabledDeviceIds.has('socket'), false);
  assert.equal(bridge.deviceEndpoints.socket, undefined);
});

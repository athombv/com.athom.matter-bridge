import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';
import { mappings } from './mappings/manifest.mjs';

const fixture = mappings.find((mapping) => {
  return mapping.id === 'light-extended-color';
});

test('saturation reports preserve hue without publishing inactive XY coordinates', async (t) => {
  const lights = mappings.filter((mapping) => {
    return mapping.id.includes('light-extended');
  });
  const harness = await BridgeHarness.create(lights);
  t.after(async () => { await harness.close(); });

  for (const light of lights) {
    const endpoint = harness.endpoint(light.id, light.endpoints[0].id);
    const device = harness.devices[light.id];
    const capability = light.capabilitySuffix ? 'light_saturation.secondary' : 'light_saturation';
    const x = await harness.read(endpoint, 'ColorControl', 'currentX');
    const y = await harness.read(endpoint, 'ColorControl', 'currentY');

    for (const [value, encoded] of [[0.25, 64], [0.75, 191], [0.5, 127]]) {
      device.emit(capability, value);
      await harness.expectReport(endpoint, 'ColorControl', 'currentSaturation', encoded);
      assert.equal(await harness.read(endpoint, 'ColorControl', 'currentHue'), 127);
      assert.equal(await harness.read(endpoint, 'ColorControl', 'currentX'), x, 'Saturation changed inactive X');
      assert.equal(await harness.read(endpoint, 'ColorControl', 'currentY'), y, 'Saturation changed inactive Y');
    }
    assert.deepEqual(device.writes, []);
  }
});

test('normalized light temperatures use a realistic, reversible fallback range', { timeout: 45000 }, async (t) => {
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => {
    await harness.close();
  });
  const endpoint = harness.endpoint(fixture.id);
  const device = harness.devices[fixture.id];
  assert.equal(await harness.read(endpoint, 'ColorControl', 'colorTempPhysicalMinMireds'), 153);
  assert.equal(await harness.read(endpoint, 'ColorControl', 'colorTempPhysicalMaxMireds'), 400);

  for (const [normalized, mireds] of [[0, 153], [0.25, 215], [0.5, 277], [1, 400]]) {
    device.emit('light_temperature', normalized);
    await harness.expectReport(endpoint, 'ColorControl', 'colorTemperatureMireds', mireds);
  }

  await harness.invoke(endpoint, 'ColorControl', 'moveToColorTemperature', {
    colorTemperatureMireds: 277, transitionTime: 0, optionsMask: {}, optionsOverride: {},
  });
  assert.equal(device.writes.find((write) => {
    return write.capabilityId === 'light_temperature';
  }).value, 124 / 247);
  await harness.restart();
  assert.equal(harness.endpoint(fixture.id), endpoint);
  assert.equal(await harness.read(endpoint, 'ColorControl', 'colorTempPhysicalMinMireds'), 153);
  assert.equal(await harness.read(endpoint, 'ColorControl', 'colorTemperatureMireds'), 277);
});

test('light commands forward transition durations to the source in milliseconds', { timeout: 45000 }, async (t) => {
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => {
    await harness.close();
  });
  const endpoint = harness.endpoint(fixture.id);
  const device = harness.devices[fixture.id];
  const commands = [
    ['LevelControl', 'moveToLevel', { level: 100, transitionTime: 15, optionsMask: {}, optionsOverride: {} }, ['dim'], 1500],
    ['LevelControl', 'moveToLevelWithOnOff', { level: 150, transitionTime: 20, optionsMask: {}, optionsOverride: {} }, ['onoff', 'dim'], 2000],
    ['ColorControl', 'moveToHueAndSaturation', { hue: 20, saturation: 40, transitionTime: 30, optionsMask: {}, optionsOverride: {} }, ['light_hue', 'light_saturation'], 3000],
    ['ColorControl', 'moveToColorTemperature', { colorTemperatureMireds: 215, transitionTime: 5, optionsMask: {}, optionsOverride: {} }, ['light_temperature'], 500],
    ['LevelControl', 'moveToLevel', { level: 50, transitionTime: 0, optionsMask: {}, optionsOverride: {} }, ['dim'], 0],
    ['LevelControl', 'moveToLevel', { level: 70, transitionTime: null, optionsMask: {}, optionsOverride: {} }, ['dim'], 0],
    ['LevelControl', 'moveToLevelWithOnOff', { level: 0, transitionTime: 20, optionsMask: {}, optionsOverride: {} }, ['onoff', 'dim'], 2000],
  ];

  for (const [cluster, name, fields, capabilities, duration] of commands) {
    device.writes.length = 0;
    await harness.invoke(endpoint, cluster, name, fields);

    for (const capabilityId of capabilities) {
      const write = device.writes.find((item) => {
        return item.capabilityId === capabilityId;
      });
      assert.deepEqual(write?.opts, { duration }, `${name}/${capabilityId}`);
    }
    for (const write of device.writes) {
      if (!capabilities.includes(write.capabilityId)) {
        assert.equal(write.opts, undefined, 'Mode writes do not receive a fade duration');
      }
    }
  }

  // Wait for the final level command's Off report before checking the next On report.
  await harness.expectReport(endpoint, 'OnOff', 'onOff', false);
  device.emit('onoff', true);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', true);
  device.rejectWrites = true;
  await assert.rejects(harness.invoke(endpoint, 'LevelControl', 'moveToLevel', {
    level: 90, transitionTime: 10, optionsMask: {}, optionsOverride: {},
  }));
  assert.deepEqual(harness.errors, []);
});

test('light feedback never echoes a dim command and explicit stops target the active mode', async (t) => {
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const endpoint = harness.endpoint(fixture.id);
  const device = harness.devices[fixture.id];
  const options = { optionsMask: {}, optionsOverride: {} };

  device.emit('onoff', false);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', false);
  device.emit('onoff', true);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', true);
  assert.deepEqual(device.writes, [], 'Off feedback must not write a second dim value');

  await harness.invoke(endpoint, 'LevelControl', 'stop', options);
  assert.deepEqual(device.writes, [{ capabilityId: 'dim', value: 0.5, opts: { duration: 0 } }]);

  const stop = { ...options, moveMode: 0, rate: 0 };
  const stopTemperature = { ...stop, colorTemperatureMinimumMireds: 153, colorTemperatureMaximumMireds: 400 };
  device.writes.length = 0;
  await harness.invoke(endpoint, 'ColorControl', 'moveColorTemperature', stopTemperature);
  assert.deepEqual(device.writes, [], 'Inactive temperature stop must leave hue and saturation alone');
  assert.equal(await harness.read(endpoint, 'ColorControl', 'colorMode'), 0);

  device.emit('light_mode', 'temperature');
  await harness.expectReport(endpoint, 'ColorControl', 'colorMode', 2);
  await harness.invoke(endpoint, 'ColorControl', 'moveHue', stop);
  await harness.invoke(endpoint, 'ColorControl', 'moveSaturation', stop);
  assert.deepEqual(device.writes, [], 'Inactive hue and saturation stops must leave temperature alone');
  assert.equal(await harness.read(endpoint, 'ColorControl', 'colorMode'), 2);

  await harness.invoke(endpoint, 'ColorControl', 'moveColorTemperature', stopTemperature);
  assert.deepEqual(device.writes, [{ capabilityId: 'light_temperature', value: 0.5, opts: { duration: 0 } }]);
});

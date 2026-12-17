import assert from 'node:assert/strict';
import { DeviceTypeConformanceService } from '@matter/main';
import { test } from 'node:test';
import { MatterBridgeServer } from '../lib/MatterBridgeServer.mjs';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';

const vacuum = {
  id: 'robot',
  class: 'vacuumcleaner',
  capabilities: {
    vacuumcleaner_state: {
      type: 'enum', value: 'docked', setable: true,
      values: ['cleaning', 'spot_cleaning', 'docked', 'charging', 'stopped'].map((id) => { return { id }; }),
    },
    onoff: { value: false, setable: true },
    measure_battery: { value: 83 },
  },
};

test('robot vacuum reports state and accepts clean, stop and dock commands', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([vacuum], { bridgeOptions: { nativeVacuumIds: new Set(['robot']) } });
  t.after(async () => { await harness.close(); });
  const robot = harness.devices.robot;
  const endpoint = harness.endpoint(robot.id, 'vacuum');
  const node = harness.bridge.serverNode;
  const verdict = node.env.get(DeviceTypeConformanceService).validateNodeScope(node, { refuse: false });
  for (const [part, violations] of verdict) {
    assert.deepEqual(violations.filter((item) => { return !item.assertedAtRoot; }), [], part.toString());
  }
  const types = await harness.read(endpoint, 'Descriptor', 'deviceTypeList');
  assert.equal(types[0].deviceType, 0x74);
  const modes = await harness.read(endpoint, 'RvcRunMode', 'supportedModes');
  assert.deepEqual(modes.map(({ mode, modeTags }) => {
    return [mode, modeTags[0].value];
  }), [[0, 0x4000], [1, 0x4001]]);
  const battery = harness.endpoint(robot.id, 'battery');
  assert.equal(await harness.read(battery, 'PowerSource', 'batPercentRemaining'), 166);
  robot.emit('measure_battery', 82);
  await harness.expectReport(battery, 'PowerSource', 'batPercentRemaining', 164);
  assert.deepEqual(await harness.read(endpoint, 'RvcOperationalState', 'acceptedCommandList'), [0x80]);
  const checkState = async (mode, state) => {
    await harness.expectReport(endpoint, 'RvcRunMode', 'currentMode', mode);
    await harness.expectReport(endpoint, 'RvcOperationalState', 'operationalState', state);
  };
  const changeMode = async (newMode) => {
    const [response] = await harness.invoke(endpoint, 'RvcRunMode', 'changeToMode', { newMode });
    return response.data.status;
  };
  const dock = async () => {
    const [response] = await harness.invoke(endpoint, 'RvcOperationalState', 'goHome');
    return response.data.commandResponseState.errorStateId;
  };
  await checkState(0, 66);
  assert.equal(await dock(), 0);
  assert.equal(await changeMode(9), 1);
  assert.equal(robot.attempts, 0);
  assert.equal(await changeMode(1), 0);
  await checkState(1, 1);
  assert.equal(await changeMode(0), 0);
  await checkState(0, 0);
  robot.emit('vacuumcleaner_state', 'spot_cleaning');
  await checkState(1, 1);
  robot.rejectWrites = true;
  assert.equal(await changeMode(0), 2);
  assert.equal(await dock(), 2);
  await checkState(1, 1);
  robot.rejectWrites = false;
  robot.reportWrites = false;
  assert.equal(await dock(), 0);
  assert.equal(await harness.read(endpoint, 'RvcOperationalState', 'operationalState'), 1);
  robot.emit('vacuumcleaner_state', 'charging');
  await checkState(0, 65);
  assert.deepEqual(robot.writes, [
    { capabilityId: 'vacuumcleaner_state', value: 'cleaning' },
    { capabilityId: 'vacuumcleaner_state', value: 'stopped' },
    { capabilityId: 'vacuumcleaner_state', value: 'docked' },
  ]);
  await harness.restart(() => { robot.emit('vacuumcleaner_state', 'cleaning'); });
  assert.equal(harness.endpoint(robot.id, 'vacuum'), endpoint);
  await checkState(1, 1);
  assert.equal(robot.attempts, 5);
});

test('vacuum sharing preserves existing sockets and requires a writable standard state', async (t) => {
  const harness = await BridgeHarness.create([vacuum]);
  t.after(async () => { await harness.close(); });
  const robot = harness.devices.robot;
  const socket = harness.endpoint(robot.id);
  assert.equal(await harness.read(socket, 'OnOff', 'onOff'), false);
  await harness.restart();
  assert.equal(harness.endpoint(robot.id), socket);
  assert.deepEqual(MatterBridgeServer.getDeviceSupport(robot).supportedCapabilities, ['onoff', 'measure_battery']);
  assert.deepEqual(MatterBridgeServer.getDeviceSupport(robot, 'native').supportedCapabilities,
    ['vacuumcleaner_state', 'measure_battery']);
  await harness.bridge.disableDevice(robot.id);
  await assert.rejects(harness.bridge.enableDevice(robot.id, 'unknown'), /switching vacuum controls/);
  await harness.bridge.enableDevice(robot.id, 'native');
  assert.notEqual(harness.endpoint(robot.id, 'vacuum'), socket);
  await harness.bridge.disableDevice(robot.id);
  await harness.bridge.enableDevice(robot.id, 'socket');
  const restored = harness.endpoint(robot.id);
  assert.equal(await harness.read(restored, 'OnOff', 'onOff'), false);
  await harness.restart();
  assert.equal(harness.endpoint(robot.id), restored);
  assert.equal(robot.attempts, 0);

  const state = robot.capabilitiesObj.vacuumcleaner_state;
  for (const invalid of [{ setable: false }, { getable: false }, { values: [{ id: 'cleaning' }] }]) {
    const device = { class: 'vacuumcleaner', capabilitiesObj: { vacuumcleaner_state: { ...state, ...invalid } } };
    assert.equal(MatterBridgeServer.getDeviceSupport(device, 'native').canShare, false);
  }
});

test('a state-only vacuum remains unreachable until its first valid reading', async (t) => {
  const fixture = structuredClone(vacuum);
  delete fixture.capabilities.onoff;
  fixture.capabilities.vacuumcleaner_state.value = null;
  const harness = await BridgeHarness.create([fixture]);
  t.after(async () => { await harness.close(); });
  const robot = harness.devices.robot;
  const parent = harness.bridge.deviceEndpoints.robot.number;
  const endpoint = harness.endpoint(robot.id, 'vacuum');
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', false);
  const [response] = await harness.invoke(endpoint, 'RvcRunMode', 'changeToMode', { newMode: 1 });
  assert.equal(response.data.status, 3);
  robot.emit('vacuumcleaner_state', 'docked');
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', true);
  await harness.expectReport(endpoint, 'RvcOperationalState', 'operationalState', 66);
  robot.emit('vacuumcleaner_state', 'unknown');
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', false);
  assert.equal(await harness.read(endpoint, 'RvcOperationalState', 'operationalState'), 66);
  assert.equal(robot.attempts, 0);
});

import assert from 'node:assert/strict';
import { APP_ID } from '../../../scripts/integration/config.mjs';
import { eventually } from './eventually.mjs';

// Paired after commissioning to exercise discovery on a running bridge.
export const vacuumProfile = {
  class: 'vacuumcleaner',
  values: { vacuumcleaner_state: 'docked', onoff: false, measure_battery: 84 },
  commands: { vacuumcleaner_state: true, onoff: true },
};

export async function addNativeVacuum(homey) {
  const device = await homey.createDevice('vacuum', 'Lab robot', vacuumProfile);
  const selection = async () => {
    const list = await homey.request(`/app/${APP_ID}/devices`);
    return list.find((entry) => { return entry.id === device.id; });
  };
  await eventually('The vacuum should default to socket controls', async () => {
    return (await selection())?.vacuumMode;
  }, 'socket');
  await homey.request(`/app/${APP_ID}/devices/enable`, {
    method: 'POST', body: { deviceId: device.id, vacuumMode: 'native' },
  });
  const selected = await selection();
  assert.equal(selected.vacuumMode, 'native');
  assert.ok(selected.support.supportedCapabilities.some(({ id }) => { return id === 'vacuumcleaner_state'; }));
  assert.ok(selected.support.unsupportedCapabilities.some(({ id }) => { return id === 'onoff'; }));
  return device;
}

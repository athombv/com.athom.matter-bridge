import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Environment, Logger } from '@matter/main';
import { ManualPairingCodeCodec, QrPairingCodeCodec } from '@matter/main/types';
import { MatterBridgeServer } from '../lib/MatterBridgeServer.mjs';

Logger.level = 'error';
const directory = await mkdtemp(join(tmpdir(), 'matter-initial-pairing-'));
after(async () => {
  await Environment.default.runtime.close();
  await rm(directory, { recursive: true, force: true });
});

async function readPairing(uniqueId, options = {}) {
  const bridge = new MatterBridgeServer({
    api: {
      drivers: { connect: async () => {}, getDrivers: async () => {} },
      devices: { connect: async () => {}, getDevices: async () => { return {}; }, on() {}, off() {} },
    },
    debug() {},
    deviceName: 'Test bridge', vendorName: 'Test', vendorId: 65521,
    productName: 'Test bridge', productId: 32768, uniqueId, serialNumber: uniqueId,
    storageServiceLocation: directory, port: 0,
    ...options,
  });

  try {
    await bridge.start();
    const state = await bridge.getState();
    const [qr] = QrPairingCodeCodec.decode(state.qrPairingCode);
    const manual = ManualPairingCodeCodec.decode(state.manualPairingCode);
    assert.equal(qr.passcode, manual.passcode);
    assert.notEqual(qr.passcode, 20202021);
    return { passcode: qr.passcode, discriminator: qr.discriminator };
  } finally {
    await bridge.stop();
  }
}

test('fresh bridges have individual initial codes that survive restarts', async () => {
  const first = await readPairing('first');
  const second = await readPairing('second');
  assert.notEqual(first.passcode, second.passcode);
  assert.deepEqual(await readPairing('first'), first);
});

test('a shared passcode restored from Matter storage is replaced once', async () => {
  const path = join(directory, 'legacy');
  await mkdir(path);
  await writeFile(join(path, 'root.commissioning.passcode'), '20202021');
  await writeFile(join(path, 'root.commissioning.discriminator'), '3840');

  const upgraded = await readPairing('legacy');
  assert.equal(upgraded.discriminator, 3840);
  assert.deepEqual(await readPairing('legacy'), upgraded);
});

test('custom commissioning settings are preserved', async () => {
  const options = { passcode: 34567812, discriminator: 2011 };
  assert.deepEqual(await readPairing('custom', options), options);
});

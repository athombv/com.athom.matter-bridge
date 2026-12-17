import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ControllerBehavior, Environment, Logger, ServerNode } from '@matter/main';
import { ManualPairingCodeCodec, QrCode, QrPairingCodeCodec } from '@matter/main/types';
import { MatterBridgeServer } from '../lib/MatterBridgeServer.mjs';
import { displayStandalonePairingCodes } from '../lib/StandalonePairing.mjs';

Logger.level = 'error';
const directory = await mkdtemp(join(tmpdir(), 'matter-initial-pairing-'));
after(async () => {
  await Environment.default.runtime.close();
  await rm(directory, { recursive: true, force: true });
});

function createBridge(uniqueId, options = {}) {
  return new MatterBridgeServer({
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
}

async function readPairing(uniqueId, options = {}) {
  const bridge = createBridge(uniqueId, options);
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

test('only an interactive terminal displays the new codes after the last controller is removed', { timeout: 30000 }, async (t) => {
  const bridge = createBridge('standalone');
  t.after(async () => { await bridge.stop(); });
  await bridge.start();
  const node = bridge.serverNode;
  const output = [];
  const redirected = [];
  const terminal = { isTTY: true, write: (text) => { output.push(text); } };
  displayStandalonePairingCodes(node, { isTTY: false, write: (text) => { redirected.push(text); } });
  displayStandalonePairingCodes(node, terminal);

  const initial = await bridge.getState();
  assert.equal(output.length, 1);
  assert.ok(output[0].includes(initial.manualPairingCode));
  assert.ok(output[0].includes(QrCode.get(initial.qrPairingCode)));

  const controller = await ServerNode.create(ServerNode.RootEndpoint.with(ControllerBehavior), {
    id: 'terminal-controller', network: { port: 0 },
  });
  t.after(async () => { await controller.close(); });
  const [code] = QrPairingCodeCodec.decode(initial.qrPairingCode);
  const peer = await controller.peers.commission({
    passcode: code.passcode, longDiscriminator: code.discriminator,
    timeout: 10000, onAttestationFailure: true,
  });
  await peer.start();
  assert.equal(node.lifecycle.isCommissioned, true);

  const pairedOutput = [];
  displayStandalonePairingCodes(node, { isTTY: true, write: (text) => { pairedOutput.push(text); } });
  assert.equal(pairedOutput.length, 0);

  const online = new Promise((resolve) => {
    node.lifecycle.online.once(() => { resolve(); });
  });
  await peer.decommission();
  await online;

  const replacement = await bridge.getState();
  assert.notEqual(replacement.manualPairingCode, initial.manualPairingCode);
  assert.equal(output.length, 2);
  assert.ok(output[1].includes(replacement.manualPairingCode));
  assert.ok(output[1].includes(QrCode.get(replacement.qrPairingCode)));
  assert.deepEqual(pairedOutput, [output[1]]);
  assert.equal(redirected.length, 0);
});

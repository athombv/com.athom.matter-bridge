import { QrCode } from '@matter/main/types';

export function displayStandalonePairingCodes(node, output = process.stdout) {
  if (!output.isTTY) return;

  function displayCodes() {
    if (node.lifecycle.isCommissioned) return;

    const { qrPairingCode, manualPairingCode } = node.state.commissioning.pairingCodes;
    output.write(`${QrCode.get(qrPairingCode)}\nManual pairing code: ${manualPairingCode}\n`);
  }

  // Removing the last controller resets the same node and brings it online with new codes.
  node.lifecycle.online.on(displayCodes);
  displayCodes();
}

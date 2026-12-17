import { CommissioningServer, Crypto } from '@matter/main';
import { PaseClient } from '@matter/main/protocol';

export class InitialCommissioningServer extends CommissioningServer {
  static legacyPasscode = 20202021;

  initialize() {
    super.initialize();

    // Matter.js restores its own storage before initialization. Replace the
    // shared PIN before advertising, even if it survived in that store.
    while (this.state.passcode === InitialCommissioningServer.legacyPasscode) {
      this.state.passcode = PaseClient.generateRandomPasscode(this.env.get(Crypto));
    }
  }

  initiateCommissioning() {
    // The SDK's default prints the PIN, QR code and a QR URL to the app log.
    // Homey settings and the interactive standalone terminal display them instead.
  }
}

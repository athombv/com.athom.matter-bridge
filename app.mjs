import { Logger, LogLevel } from '@matter/main';
import MatterBridgeApp from './lib/MatterBridgeApp.mjs';

// Keep protocol traces available when Homey launches the app in debug mode.
if (process.env.DEBUG !== '1') {
  Logger.level = LogLevel.WARN;
}

export default MatterBridgeApp;

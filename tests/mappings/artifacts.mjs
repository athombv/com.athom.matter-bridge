import { pathToFileURL } from 'node:url';
import { resolve, sep } from 'node:path';

export const artifacts = process.env.BRIDGE_VERIFICATION_DIR
  ? pathToFileURL(resolve(process.env.BRIDGE_VERIFICATION_DIR) + sep)
  : new URL('./artifacts/', import.meta.url);

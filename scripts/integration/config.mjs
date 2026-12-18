import fixtureManifest from '../../tests/fixtures/homey-app/app.json' with { type: 'json' };

// Test-only identity. Never use an activated household Homey as a seed.
export const TEST_USERNAME = 'bridge-test';
export const TEST_PASSWORD = 'bridge-test';
export const SHS_IMAGE = 'ghcr.io/athombv/homey-shs:latest';
export const APP_ID = 'com.athom.matter-bridge';
export const FIXTURE_APP_ID = fixtureManifest.id;

// Re-discovery of a returning endpoint needs the newer Home Assistant adapter.
export const homeAssistantVersions = new Map([
  ['home-assistant', '2026.9.2'],
  ['home-assistant-reshare', '2026.12.2'],
]);

export function usesMappingProfiles(scenario) {
  return scenario === 'mappings' || homeAssistantVersions.has(scenario);
}

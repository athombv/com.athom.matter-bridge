import assert from 'node:assert/strict';
import test from 'node:test';
import { compatibilityReport } from '../scripts/compatibility-report.mjs';
import { mappingProfiles } from '../scripts/integration/mapping-profiles.mjs';
import { backendReference } from './mappings/manifest.mjs';

function completedRun() {
  const profiles = Object.values(mappingProfiles);

  return {
    stages: { contracts: true, backend: true, mappings: true, roundtrip: true },
    contracts: { results: profiles.map(({ id }) => { return { id, status: 'PASS' }; }) },
    backend: {
      revision: backendReference.revision,
      modified: false,
      results: profiles.map(({ id }) => { return { id, status: 'PASS' }; }),
    },
    mappings: {
      results: profiles.map((profile) => {
        return {
          id: profile.id,
          status: 'PASS',
          reports: Object.keys(profile.values),
          commands: Object.keys(profile.commands),
        };
      }),
    },
    mappingRun: { outcome: 'PASS' },
    roundtrip: { outcome: 'PASS' },
  };
}

test('compatibility requires successful stages and exactly one complete result per mapping', () => {
  const run = completedRun();
  const report = compatibilityReport(run);
  assert.equal(report.passed, true);
  assert.match(report.markdown, /light-extended-color \| PASS \| PASS \| PASS/);

  for (const stage of Object.keys(run.stages)) {
    const stages = { ...run.stages, [stage]: false };
    assert.equal(compatibilityReport({ ...run, stages }).passed, false, stage);
  }

  for (const key of ['contracts', 'backend', 'mappings', 'mappingRun', 'roundtrip']) {
    assert.equal(compatibilityReport({ ...run, [key]: null }).passed, false, key);
  }

  for (const key of ['contracts', 'backend', 'mappings']) {
    const duplicate = completedRun();
    duplicate[key].results[0] = duplicate[key].results[1];
    assert.equal(compatibilityReport(duplicate).passed, false, key);

    const skipped = completedRun();
    skipped[key].results[0].status = 'SKIP';
    assert.equal(compatibilityReport(skipped).passed, false, key);
  }
});

test('missing source reports or reverse commands fail even with a passing SHS result', () => {
  for (const key of ['reports', 'commands']) {
    const run = completedRun();
    const light = run.mappings.results.find(({ id }) => { return id === 'light-extended-color'; });
    light[key] = light[key].filter((id) => { return id !== 'light_saturation'; });

    const report = compatibilityReport(run);
    assert.equal(report.passed, false, key);
    assert.match(report.markdown, /light-extended-color \| PASS \| PASS \| FAIL/);
  }
});

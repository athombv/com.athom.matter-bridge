import { mappingProfiles } from './integration/mapping-profiles.mjs';
import { backendReference } from '../tests/mappings/manifest.mjs';

function sameIds(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length
    && expected.every((id) => { return actual.includes(id); });
}

function resultFor(data, id) {
  if (!Array.isArray(data?.results)) {
    return undefined;
  }
  const matches = data.results.filter((entry) => { return entry.id === id; });
  return matches.length === 1 ? matches[0] : undefined;
}

export function compatibilityReport({ stages, contracts, backend, mappings, mappingRun, roundtrip }) {
  const profiles = Object.values(mappingProfiles);
  const ids = profiles.map((profile) => { return profile.id; });
  const checks = { ...stages };
  for (const [name, data] of Object.entries({ contracts, backend, mappings })) {
    checks[name] &&= Array.isArray(data?.results)
      && sameIds(data.results.map((entry) => { return entry.id; }), ids);
  }
  checks.mappings &&= mappingRun?.outcome === 'PASS';
  checks.roundtrip &&= roundtrip?.outcome === 'PASS';

  let reports = 0;
  let commands = 0;
  const rows = profiles.map((profile) => {
    const { id } = profile;
    const contract = resultFor(contracts, id)?.status ?? 'MISSING';
    const comparison = resultFor(backend, id)?.status ?? 'MISSING';
    const imported = resultFor(mappings, id);
    const complete = imported?.status === 'PASS'
      && sameIds(imported.reports, Object.keys(profile.values))
      && sameIds(imported.commands, Object.keys(profile.commands));
    checks.contracts &&= contract === 'PASS';
    checks.backend &&= comparison === 'PASS';
    checks.mappings &&= complete;
    if (complete) {
      reports += imported.reports.length;
      commands += imported.commands.length;
    }
    const shs = complete ? `PASS | ${imported.reports.length} | ${imported.commands.length}` : 'FAIL | — | —';
    return `| ${id} | ${contract} | ${comparison} | ${shs} |`;
  });
  const names = ['contracts', 'backend', 'mappings', 'roundtrip'];
  const passed = names.every((name) => { return checks[name]; });
  const pinned = backend?.revision === backendReference.revision && backend.modified === false;
  const source = mappingRun?.source;
  const markdown = [
    `# Matter Bridge compatibility — ${passed ? 'PASS' : 'FAIL'}`,
    '',
    `Bridge ${source?.commit ?? 'unknown'}${source?.dirty ? ' with local edits' : ''}. Node ${process.version}.`,
    `Homey OS ${backend?.revision ?? 'unknown'}${backend?.modified ? ' with local edits' : ''} (${pinned ? 'pinned' : 'unverified or exploratory'}). Backend Node ${backend?.backendNode ?? 'unknown'}.`,
    `SHS ${mappings?.version ?? 'unknown'} · ${mappingRun?.image ?? 'unknown image'}.`,
    '',
    '| Check and log | Result |',
    '| --- | --- |',
    ...names.map((name) => { return `| [${name}](${name}.log) | ${checks[name] ? 'PASS' : 'FAIL'} |`; }),
    '',
    `SHS verified ${reports} source capabilities and ${commands} reverse controls across passing variants.`,
    'See the [protocol coverage](report.md) and [backend differences and allowances](backend.json).',
    'Apple Home, Google Home, Home Assistant and physical devices require separate checks.',
    '',
    '| Mapping | Matter | Homey OS | SHS | Reports | Controls |',
    '| --- | --- | --- | --- | ---: | ---: |',
    ...rows,
    '',
  ].join('\n');
  return { passed, markdown };
}

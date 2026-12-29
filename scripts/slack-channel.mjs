import { createHash } from 'node:crypto';
import { community } from './community-replies.mjs';

export const repo = 'https://github.com/athombv/com.athom.matter-bridge';
export const store = 'https://homey.app/en-us/app/com.athom.matter-bridge/';
export const developer = 'https://tools.developer.homey.app/apps/app/com.athom.matter-bridge';
export const channels = {
  stable: { name: 'Stable', url: store, icon: '🟢' },
  test: { name: 'Test', url: `${store}test/`, icon: '🟠' },
};

export function channelContent(data) {
  const test = data.test?.version ?? '—';

  return {
    topic: `🟢 Stable ${data.stable.version}   ·   🟠 Test ${test}   ·   🔵 Master ${data.master}`,
    overview: overviewCanvas(data),
    issues: issuesCanvas(data.issues),
  };
}

function overviewCanvas(data) {
  const lines = [
    '## Matter Bridge',
    '',
    '| Channel | Version | Build | Updated |',
    '| --- | --- | --- | --- |',
  ];

  for (const [track, { icon, url, name }] of Object.entries(channels)) {
    const build = data[track];

    if (!build) {
      lines.push(`| ${icon} ${name} | No separate build | — | — |`);
      continue;
    }

    const version = `[v${build.version}](${url})`;
    const link = `[#${build.id}](${developer}/build/${build.id})`;
    lines.push(`| ${icon} ${name} | ${version} | ${link} | ${calendarDate(build.date)} |`);
  }

  lines.push(`| 🔵 Master | [v${data.master}](${repo}/tree/master) | — | — |`);

  const release = data.test ?? data.stable;
  const track = data.test ? 'Test' : 'Stable';
  let status = 'No separate test build';

  if (data.test?.certification) {
    status = `Certification ${data.test.certification} for v${release.version}`;
  } else if (data.test) {
    status = `Collecting feedback on v${release.version}`;
  }

  const pulls = data.pulls;
  const stats = [
    `[${issueCount(data.issues.totalCount)}](${repo}/issues)`,
    `[${pulls.totalCount} open ${pulls.totalCount === 1 ? 'PR' : 'PRs'}](${repo}/pulls)`,
  ];
  lines.push('', '## Release status', '', status, '', stats.join('   ·   '));

  if (release.commit && data.validation) {
    const run = `${repo}/actions/runs/${data.validation.id}`;
    lines.push('', `Validate Homey App · v${release.version} · [${data.validation.status}](${run})`);
  }

  const comparisons = [];
  if (data.stable.commit && data.test?.commit) {
    comparisons.push(`[Changes since stable](${repo}/compare/v${data.stable.version}...v${data.test.version})`);
  }
  if (release.commit) {
    comparisons.push(`[Changes since ${track.toLowerCase()}](${repo}/compare/v${release.version}...master)`);
  }
  if (comparisons.length) {
    lines.push('', comparisons.join('   ·   '));
  }

  if (pulls.nodes.length) {
    lines.push('', '## Open pull requests', '', '| PR | Title | Status |', '| --- | --- | --- |');
    for (const pull of pulls.nodes) {
      const link = `[#${pull.number}](${repo}/pull/${pull.number})`;
      lines.push(`| ${link} | ${tableTitle(pull.title)} | ${pull.isDraft ? 'Draft' : 'Open'} |`);
    }
    if (pulls.totalCount > pulls.nodes.length) {
      lines.push('', `[View all ${pulls.totalCount} pull requests](${repo}/pulls)`);
    }
  }

  const links = [
    `[App Store](${store})`, `[Developer Tools](${developer})`, `[Community](${community})`,
    `[GitHub](${repo})`, `[Actions](${repo}/actions)`, `[Releases](${repo}/releases)`,
  ];
  const notes = release.notes.split(/\n\s*\n/).map(plainText);

  lines.push('', `## ${track} release notes · v${release.version}`, '',
    notes.join('\n\n'), '', '## Quick links', '', links.join('   ·   '), '',
    '_Updated automatically from the Homey App Store and GitHub._');

  return lines.join('\n');
}

// Keep each issue in one group even when a status and a feature label coexist.
const groups = new Map([
  ['needs investigation', '🔴 Needs investigation'],
  ['in progress', '🔵 In progress'],
  ['awaiting feedback', '🟠 Awaiting feedback'],
  ['fixed in test', '🟢 Fixed in test'],
  ['enhancement', '🟣 Enhancement'],
]);

function issuesCanvas({ totalCount, nodes }) {
  const overflow = totalCount > nodes.length ? ` · Showing the ${nodes.length} most recently updated` : '';
  const lines = [
    `## ${issueCount(totalCount)}${overflow}`,
    '',
    `[View all on GitHub](${repo}/issues)   ·   [Open a new issue](${repo}/issues/new/choose)`,
  ];

  if (nodes.length) {
    lines.push('', '| Status | Issue | Title | Last activity |', '| --- | --- | --- | --- |');
    const rows = Map.groupBy(nodes, (issue) => {
      const labels = issue.labels.map(({ name }) => {
        return name.toLowerCase();
      });
      for (const [label, status] of groups) {
        if (labels.includes(label)) {
          return status;
        }
      }
      return 'Untriaged';
    });

    for (const status of ['Untriaged', ...groups.values()]) {
      for (const issue of rows.get(status) ?? []) {
        const link = `[#${issue.number}](${repo}/issues/${issue.number})`;
        const updated = calendarDate(issue.activity);
        lines.push(`| ${status} | ${link} | ${tableTitle(issue.title)} | ${updated} |`);
      }
    }
  }

  lines.push('', '_Last activity shows the latest comment or the opening date. Manage status labels on GitHub._');
  return lines.join('\n');
}

function tableTitle(title) {
  const characters = Array.from(title.trim());
  const short = characters.length > 120 ? characters.slice(0, 119).join('') + '…' : title;
  return plainText(short);
}

// Keep external text on one line and out of Markdown links, table delimiters and Slack mentions.
function plainText(value) {
  return value.trim().replace(/\s+/gu, ' ')
    .replaceAll('|', '｜').replaceAll('<', '‹').replaceAll('>', '›')
    .replace(/([\\`*_~[\]#])/g, '\\$1');
}

export function issueCount(count) {
  return `${count} open ${count === 1 ? 'issue' : 'issues'}`;
}

export function calendarDate(date) {
  return new Date(date).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

// Keep independent receipts in the pin's links block. Only acknowledge successful writes,
// so a failed tab can retry without replaying releases or rewriting the other tab.
export async function syncChannel(data, channel, ids, request, previous, payload) {
  if (ids.overview === ids.issues || !/^F[A-Z0-9]+$/.test(ids.overview) || !/^F[A-Z0-9]+$/.test(ids.issues)) {
    throw new Error('Expected two distinct Slack canvas IDs.');
  }

  const prior = previous?.blocks.find((block) => {
    return block.block_id?.startsWith('matter-bridge.tabs.');
  });
  const receipts = prior?.block_id.split('.').slice(2) ?? [];
  const content = channelContent(data);
  const failures = [];

  for (const [index, name] of ['topic', 'overview', 'issues'].entries()) {
    const target = name === 'topic' ? channel : ids[name];
    const value = content[name];
    const digest = createHash('sha256').update(target).update(value).digest('hex');

    if (receipts[index] === digest) {
      continue;
    }

    try {
      let result;

      if (name === 'topic') {
        const { channel: current } = await request('conversations.info', { channel });

        const topic = current.topic.value
          .replace(':large_green_circle:', '🟢')
          .replace(':large_orange_circle:', '🟠')
          .replace(':large_blue_circle:', '🔵');

        if (topic !== value) {
          result = await request('conversations.setTopic', { channel, topic: value });
        }
      } else {
        const document = { type: 'markdown', markdown: value };
        result = await request('canvases.edit', {
          canvas_id: target,
          changes: [{ operation: 'replace', document_content: document }],
        });
      }

      if (result?.pendingPermission) {
        console.warn(`::warning::Slack permission pending for ${name}. Will retry on the next refresh.`);
        continue;
      }

      receipts[index] = digest;
    } catch (error) {
      failures.push(error);
    }
  }

  const links = payload.blocks.find((block) => {
    return block.type === 'context';
  });
  links.block_id = `matter-bridge.tabs.${receipts.join('.')}`;
  return failures;
}

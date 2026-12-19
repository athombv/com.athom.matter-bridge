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
    '| Channel | Version | Build | Published |',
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

  const rating = data.reviews && data.rating ? ` · ${data.rating}/5` : '';
  const stats = [
    `[${issueCount(data.issues.totalCount)}](${repo}/issues)`,
    `[${data.pulls} open ${data.pulls === 1 ? 'PR' : 'PRs'}](${repo}/pulls)`,
    `[${data.stars} ${data.stars === 1 ? 'star' : 'stars'}](${repo}/stargazers)`,
    `[${data.reviews} ${data.reviews === 1 ? 'review' : 'reviews'}${rating}](${store})`,
  ];
  const links = [
    `[App Store](${store})`, `[Developer Tools](${developer})`, `[Community](${community})`,
    `[GitHub](${repo})`, `[Actions](${repo}/actions)`, `[Releases](${repo}/releases)`,
  ];
  const release = data.test ?? data.stable;
  const track = data.test ? 'Test' : 'Stable';
  const notes = release.notes.split(/\n\s*\n/).map(plainText);

  lines.push('', stats.join('   ·   '), '', `## ${track} release notes · v${release.version}`, '',
    notes.join('\n\n'), '', '## Quick links', '', links.join('   ·   '), '',
    '_Updated automatically from the Homey App Store and GitHub._');

  return lines.join('\n');
}

function issuesCanvas({ totalCount, nodes }) {
  const overflow = totalCount > nodes.length ? ` · Showing the newest ${nodes.length}` : '';
  const lines = [
    `## ${issueCount(totalCount)}${overflow}`,
    '',
    `[View all on GitHub](${repo}/issues)   ·   [Open a new issue](${repo}/issues/new/choose)`,
  ];

  if (nodes.length) {
    lines.push('', '| Issue | Title | Opened | Comments |', '| --- | --- | --- | --- |');

    for (const issue of nodes) {
      const link = `[#${issue.number}](${repo}/issues/${issue.number})`;
      const title = plainText(issue.title);
      lines.push(`| ${link} | ${title} | ${calendarDate(issue.createdAt)} | ${issue.comments.totalCount} |`);
    }
  }

  lines.push('', '_Updated automatically. Edit issues on GitHub._');
  return lines.join('\n');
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

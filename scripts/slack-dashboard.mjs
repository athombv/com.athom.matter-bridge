import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const repo = 'https://github.com/athombv/com.athom.matter-bridge';
const store = 'https://homey.app/en-us/app/com.athom.matter-bridge/';
const developer = 'https://tools.developer.homey.app/apps/app/com.athom.matter-bridge';
const channels = {
  stable: { name: 'Stable', url: store, icon: '🟢' },
  test: { name: 'Test', url: `${store}test/`, icon: '🟠' },
};
const marker = 'matter-bridge.dashboard.';

if (import.meta.main) {
  const { SLACK_CHANNEL, SLACK_TOKEN } = process.env;

  if (!SLACK_TOKEN || !/^C[A-Z0-9]+$/.test(SLACK_CHANNEL ?? '')) {
    throw new Error('Missing Slack dashboard configuration.');
  }

  const data = JSON.parse(readFileSync(0, 'utf8'));
  const result = await refresh(data, SLACK_CHANNEL, slack);

  console.log(`Dashboard ${result}.`);
}

export async function refresh(data, channel, request) {
  const { bot_id: bot } = await request('auth.test', {});

  if (!bot) {
    throw new Error('Expected a Slack bot.');
  }

  const { items } = await request('pins.list', { channel });
  const matches = items.filter(({ message }) => {
    return message?.bot_id === bot && message.blocks?.[0]?.block_id?.startsWith(marker);
  });

  if (matches.length > 1) {
    throw new Error('Multiple dashboard pins found.');
  }

  const pinned = matches[0]?.message;
  const previous = pinned ?? (await findMessage(request, channel, bot, marker));
  const payload = dashboard(data);
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const key = `${marker}${data.stable.id}.${data.test?.id ?? 0}.${hash}.`;
  const priorKey = previous?.blocks[0].block_id;
  let ts = previous?.ts;
  let result = 'unchanged';

  if (!priorKey?.startsWith(key)) {
    // Seed silently. Only announce changes from a known Store snapshot.
    if (previous) {
      await announceChanges(data, previous, request, channel, bot);
    }

    ts = await publish(request, channel, payload, key, ts);
    result = previous ? 'updated' : 'created';
  }

  if (!pinned) {
    await request('pins.add', { channel, timestamp: ts });
    return `${result} and pinned`;
  }

  return result;
}

async function announceChanges(data, previous, request, channel, bot) {
  const priorKey = previous.blocks[0].block_id;
  const [stable, test] = priorKey.slice(marker.length).split('.');
  const prior = { stable, test };

  for (const [track, details] of Object.entries(channels)) {
    const build = data[track];

    if (!build || String(build.id) === prior[track]) {
      continue;
    }

    // A previous attempt may have posted the release before the pin update failed.
    const release = `matter-bridge.release.${track}.${build.id}.`;
    const sent = await findMessage(request, channel, bot, release, previous.ts);

    if (!sent) {
      await publish(request, channel, announcement(details, build), release);
    }
  }
}

async function findMessage(request, channel, bot, prefix, oldest) {
  let cursor = '';

  do {
    const page = await request('conversations.history', { channel, cursor, oldest, limit: 100 });
    const match = page.messages.find((message) => {
      return message.bot_id === bot && message.blocks?.[0]?.block_id?.startsWith(prefix);
    });

    if (match) {
      return match;
    }

    cursor = page.response_metadata?.next_cursor;

    if (page.has_more && !cursor) {
      throw new Error('Incomplete Slack history.');
    }
  } while (cursor);
}

async function publish(request, channel, payload, key, ts) {
  payload.blocks[0].block_id = key + randomUUID();
  const response = await request(ts ? 'chat.update' : 'chat.postMessage', {
    channel, ts, ...payload, unfurl_links: false, unfurl_media: false,
  });

  if (response.channel !== channel || !response.ts || (ts && response.ts !== ts)) {
    throw new Error('Unexpected Slack message confirmation.');
  }

  return response.ts;
}

function dashboard(data) {
  const versions = [];

  for (const [track, { icon, url, name }] of Object.entries(channels)) {
    const build = data[track];

    if (!build) {
      versions.push(`${icon} *${name}*   No separate build`);
      continue;
    }

    versions.push(`${icon} *${name}*   <${url}|v${build.version}>   ·   Build ${build.id}   ·   ${build.date}`);
  }

  versions.push(`🔵 *Master*   <${repo}/tree/master|v${data.master}>`);
  const rating = data.rating ? `   ·   ${data.rating}/5` : '';
  const stats = [
    `<${repo}/issues|${data.issues} open issues>`,
    `<${repo}/pulls|${data.pulls} open PRs>`,
    `${data.stars} stars`,
    `${data.reviews} reviews${rating}`,
  ];
  const links = [
    `<${developer}|Developer Tools>`,
    '<https://community.homey.app/t/163644|Community>',
    `<${repo}|GitHub>`,
    `<${repo}/actions|Actions>`,
    `<${repo}/releases|Releases>`,
  ];
  const latest = data.test ?? data.stable;
  const track = data.test ? 'test' : 'stable';

  return {
    text: `Matter Bridge · Stable v${data.stable.version} · Test ${data.test?.version ?? 'unavailable'} · Master v${data.master}`,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Matter Bridge' } },
      section(versions.join('\n')),
      section(stats.join('   ·   ')),
      { type: 'divider' },
      section(`*Latest ${track} release   ·   v${latest.version}*`),
      releaseNotes(latest),
      { type: 'context', elements: [{ type: 'mrkdwn', text: links.join('   ·   ') }] },
    ],
  };
}

function announcement({ icon, name, url }, build) {
  const title = `${icon} Matter Bridge v${build.version} is available on ${name}`;

  return {
    text: title,
    blocks: [
      section(`*${title}*   ·   <${url}|Install build ${build.id}>`),
      releaseNotes(build),
    ],
  };
}

function section(text) {
  return { type: 'section', text: { type: 'mrkdwn', text, verbatim: true } };
}

// Keep Store content out of Slack markup and mention parsing.
function releaseNotes({ notes }) {
  const text = notes.length > 2900 ? `${notes.slice(0, 2899)}…` : notes;

  return { type: 'section', text: { type: 'plain_text', text } };
}

async function slack(method, params) {
  const url = new URL(`https://slack.com/api/${method}`);
  const read = method === 'pins.list' || method === 'conversations.history';

  if (read) {
    for (const [name, value] of Object.entries(params)) {
      if (value) {
        url.searchParams.set(name, value);
      }
    }
  }

  const response = await fetch(url, {
    method: read ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${process.env.SLACK_TOKEN}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: read ? undefined : JSON.stringify(params),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw new Error(`${method} failed with HTTP ${response.status}.`);
  }

  // Public CI logs must never include a Slack response or a request URL.
  const result = await response.json().catch(() => {
    throw new Error(`${method} returned invalid JSON.`);
  });

  if (!result.ok && !(method === 'pins.add' && result.error === 'already_pinned')) {
    throw new Error(`${method} failed.`);
  }

  return result;
}

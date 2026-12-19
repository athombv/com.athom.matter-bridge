import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const repo = 'https://github.com/athombv/com.athom.matter-bridge';
const sender = {
  username: 'Matter Bridge',
  icon_url: 'https://raw.githubusercontent.com/athombv/com.athom.matter-bridge/master/.github/assets/matter-bridge.png',
};
const marker = 'matter-bridge.dashboard.';

if (import.meta.main) {
  const { SLACK_CHANNEL, SLACK_TOKEN } = process.env;

  if (!SLACK_TOKEN || !/^C[A-Z0-9]+$/.test(SLACK_CHANNEL ?? '')) {
    throw new Error('Missing Slack dashboard configuration.');
  }

  const data = JSON.parse(readFileSync(0, 'utf8'));

  if (process.argv[2] === '--issue') {
    const result = await announceIssue(data, SLACK_CHANNEL, slack);
    console.log(`Issue announcement ${result}.`);
  } else {
    const result = await refresh(data, SLACK_CHANNEL, slack);
    console.log(`Dashboard ${result}.`);
  }
}

export async function announceIssue(event, channel, request) {
  const { issue } = event;

  if (event.action !== 'opened' || event.repository?.full_name !== 'athombv/com.athom.matter-bridge') {
    throw new Error('Expected an issue opening in the upstream repository.');
  }

  if (issue?.pull_request || !Number.isSafeInteger(issue?.number) || issue.number < 1) {
    throw new Error('Invalid issue number.');
  }

  if (typeof issue.title !== 'string' || !issue.title.trim()) {
    throw new Error('Missing issue title.');
  }

  const created = Date.parse(issue.created_at);

  if (!Number.isFinite(created)) {
    throw new Error('Invalid issue date.');
  }

  const bot = await botId(request);
  const key = `matter-bridge.issue.${issue.number}.`;
  const oldest = Math.floor(created / 1000) - 60;
  const sent = await findMessage(request, channel, bot, key, oldest);

  if (sent) {
    return 'already posted';
  }

  const url = `${repo}/issues/${issue.number}`;
  const author = issue.user?.login;
  const byline = typeof author === 'string' && /^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(author)
    ? `   ·   ${author}`
    : '';
  const title = issue.title.trim().slice(0, 512);
  const payload = {
    text: `Matter Bridge · New issue #${issue.number}`,
    blocks: [
      section(`🟢 *<${url}|New issue #${issue.number}>*${byline}`),
      { type: 'section', text: { type: 'plain_text', text: title, emoji: false } },
    ],
  };

  await publish(request, channel, payload, key);
  return 'posted';
}

async function botId(request) {
  const { bot_id: bot } = await request('auth.test', {});

  if (!bot) {
    throw new Error('Expected a Slack bot.');
  }

  return bot;
}

export async function refresh(data, channel, request) {
  const payload = dashboard(data);
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const key = `${marker}issues.${hash}.`;
  const bot = await botId(request);
  const { items } = await request('pins.list', { channel });
  const matches = items.filter(({ message }) => {
    return message?.bot_id === bot && message.blocks?.[0]?.block_id?.startsWith(marker);
  });

  if (matches.length > 1) {
    throw new Error('Multiple dashboard pins found.');
  }

  const pinned = matches[0]?.message;
  const previous = pinned ?? (await findMessage(request, channel, bot, marker));

  let ts = previous?.ts;
  let result = 'unchanged';

  if (!previous?.blocks[0].block_id.startsWith(key)) {
    ts = await publish(request, channel, payload, key, ts);
    result = previous ? 'updated' : 'created';
  }

  if (!pinned) {
    await request('pins.add', { channel, timestamp: ts });
    return `${result} and pinned`;
  }

  return result;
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
    channel,
    ...(ts ? { ts } : sender),
    ...payload,
    unfurl_links: false,
    unfurl_media: false,
  });

  if (response.channel !== channel || !response.ts || (ts && response.ts !== ts)) {
    throw new Error('Unexpected Slack message confirmation.');
  }

  return response.ts;
}

function dashboard({ totalCount, nodes }) {
  if (!Number.isSafeInteger(totalCount) || totalCount < 0 || !Array.isArray(nodes)) {
    throw new Error('Invalid open issue list.');
  }

  if (nodes.length !== Math.min(totalCount, 50)) {
    throw new Error('Incomplete open issue list.');
  }

  const summary = `${totalCount} open ${totalCount === 1 ? 'issue' : 'issues'}`;
  const overflow = totalCount > nodes.length ? `   ·   Showing the newest ${nodes.length}` : '';
  const text = `Matter Bridge · ${summary}`;
  const blocks = [section(`*<${repo}/issues|${summary}>*${overflow}`)];

  if (!nodes.length) {
    return { text, blocks };
  }

  const rows = [['Issue', 'Title', 'Opened', 'Comments'].map(cell)];

  for (const issue of nodes) {
    if (!Number.isSafeInteger(issue.number) || issue.number < 1) {
      throw new Error('Invalid issue number.');
    }

    if (typeof issue.title !== 'string' || !issue.title.trim()) {
      throw new Error('Missing issue title.');
    }

    if (!Number.isFinite(Date.parse(issue.createdAt)) || !Number.isSafeInteger(issue.comments?.totalCount)) {
      throw new Error('Incomplete issue details.');
    }

    // Bound the table size and keep user content out of Slack markup.
    const characters = Array.from(issue.title.trim());
    const title = characters.length > 120 ? characters.slice(0, 119).join('') + '…' : issue.title.trim();
    rows.push([
      linkCell(`${repo}/issues/${issue.number}`, `#${issue.number}`),
      cell(title),
      cell(calendarDate(issue.createdAt)),
      cell(String(issue.comments.totalCount)),
    ]);
  }

  blocks.push({
    type: 'table',
    column_settings: [{}, { is_wrapped: true }, {}, { align: 'right' }],
    rows,
  });
  return { text, blocks };
}

function cell(text) {
  return { type: 'raw_text', text };
}

function linkCell(url, text) {
  const link = { type: 'link', url, text };

  return { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [link] }] };
}

function calendarDate(date) {
  return new Date(date).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

function section(text) {
  return { type: 'section', text: { type: 'mrkdwn', text, verbatim: true } };
}

async function slack(method, params) {
  const url = new URL(`https://slack.com/api/${method}`);
  const read = ['pins.list', 'conversations.history'].includes(method);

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

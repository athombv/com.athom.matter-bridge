import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { community, topicId } from './community-replies.mjs';
import { replyPreview } from './reply-preview.mjs';

const repo = 'https://github.com/athombv/com.athom.matter-bridge';
const store = 'https://homey.app/en-us/app/com.athom.matter-bridge/';
const developer = 'https://tools.developer.homey.app/apps/app/com.athom.matter-bridge';
const sender = {
  username: 'Matter Bridge',
  icon_url: 'https://raw.githubusercontent.com/athombv/com.athom.matter-bridge/master/.github/assets/matter-bridge.png',
};
const channels = {
  stable: { name: 'Stable', url: store, icon: '🟢' },
  test: { name: 'Test', url: `${store}test/`, icon: '🟠' },
};
const marker = 'matter-bridge.dashboard.';
const replyMarker = `matter-bridge.community.${topicId}.`;
// The opening post and the author's follow-up were already live when alerts started.
const lastExistingPost = 809241;

if (import.meta.main) {
  const { SLACK_CHANNEL, SLACK_TOKEN } = process.env;

  if (!SLACK_TOKEN || !/^C[A-Z0-9]+$/.test(SLACK_CHANNEL ?? '')) {
    throw new Error('Missing Slack dashboard configuration.');
  }

  const command = process.argv[2];

  if (command === '--last-reply') {
    console.log(await lastReply(SLACK_CHANNEL, slack));
  } else {
    const data = JSON.parse(readFileSync(0, 'utf8'));

    if (command === '--issue') {
      const result = await announceIssue(data, SLACK_CHANNEL, slack);
      console.log(`Issue announcement ${result}.`);
    } else if (command === '--community') {
      const count = await announceReplies(data, SLACK_CHANNEL, slack);
      console.log(`Community replies announced: ${count}.`);
    } else {
      const result = await refresh(data, SLACK_CHANNEL, slack);
      console.log(`Dashboard ${result}.`);
    }
  }
}

export async function lastReply(channel, request) {
  const state = await dashboardState(channel, request);
  return state.postId;
}

export async function announceReplies(replies, channel, request) {
  if (!replies.length) {
    return 0;
  }

  const { bot, previous, versionKey, postId } = await dashboardState(channel, request);

  if (!previous) {
    throw new Error('Refresh the missing dashboard before announcing replies.');
  }

  let progress = postId;
  let sent = 0;

  for (const reply of replies) {
    if (!Number.isSafeInteger(reply.id) || !Number.isSafeInteger(reply.number)) {
      throw new Error('Invalid Community reply.');
    }

    if (reply.id <= progress) {
      continue;
    }

    // Only the first outstanding send could have succeeded just before a
    // failed pin update. Acknowledge it without posting it a second time.
    const key = `${replyMarker}${reply.id}.`;
    let alreadySent = false;

    if (progress === postId) {
      const latest = await findMessage(request, channel, bot, replyMarker, { oldest: previous.ts });
      alreadySent = latest?.blocks[0].block_id.startsWith(key);
    }

    if (!alreadySent) {
      if (sent > 0) {
        await delay(1100);
      }

      await publish(request, channel, replyMessage(reply), key);
      sent++;
    }

    const pin = { text: previous.text, blocks: structuredClone(previous.blocks) };
    await publish(request, channel, pin, dashboardKey(versionKey, reply.id), previous.ts);
    progress = reply.id;
  }

  return sent;
}

function replyMessage(reply) {
  const title = `Homey Community reply #${reply.number}`;
  const heading = [
    { type: 'text', text: '💬 ' },
    { type: 'text', text: reply.author, style: { bold: true } },
    { type: 'text', text: ' replied on ' },
    { type: 'link', url: `${community}/${reply.number}`, text: `Homey Community · #${reply.number}` },
  ];
  const blocks = [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: heading }] }];

  if (reply.preview) {
    blocks.push({ type: 'section', text: { type: 'plain_text', text: reply.preview, emoji: false } });
  }

  return { text: title, blocks };
}

export async function announceIssue(event, channel, request) {
  const { issue, comment } = event;
  const isComment = event.action === 'created';
  const isStateChange = event.action === 'closed' || event.action === 'reopened';

  if (event.repository?.full_name !== 'athombv/com.athom.matter-bridge') {
    throw new Error('Expected an issue from the upstream repository.');
  }

  if (!isComment && !isStateChange && event.action !== 'opened' && event.action !== 'backfill') {
    throw new Error('Expected an issue event or a new comment.');
  }

  if (issue?.pull_request || !Number.isSafeInteger(issue?.number) || issue.number < 1) {
    throw new Error('Invalid issue number.');
  }

  if (typeof issue.title !== 'string' || !issue.title.trim()) {
    throw new Error('Missing issue title.');
  }

  if (issue.state !== 'open' && issue.state !== 'closed') {
    throw new Error('Invalid issue state.');
  }

  const created = Date.parse(issue.created_at);

  if (!Number.isFinite(created)) {
    throw new Error('Invalid issue date.');
  }

  if (isComment) {
    if (!Number.isSafeInteger(comment?.id) || comment.id < 1) {
      throw new Error('Invalid comment ID.');
    }

    if (typeof comment.user?.login !== 'string' || !comment.user.login.trim()) {
      throw new Error('Invalid comment author.');
    }

    if (typeof comment.body !== 'string') {
      throw new Error('Invalid comment body.');
    }
  }

  const bot = await botId(request);
  const key = `matter-bridge.issue.${issue.number}.`;
  const oldest = Math.floor(created / 1000) - 60;
  const parent = await findMessage(request, channel, bot, key, { oldest });

  if (parent && isStateChange) {
    const payload = issueMessage(issue, 'Issue');

    if (parent.text !== payload.text) {
      await publish(request, channel, payload, key, parent.ts);
      return 'updated';
    }
  }

  if (parent && !isComment) {
    return 'already posted';
  }

  let parentTs = parent?.ts;

  if (!parentTs) {
    if (issue.state === 'closed' && !isComment) {
      return 'skipped missing closed issue';
    }

    const label = event.action === 'opened' ? 'New issue' : 'Issue';
    parentTs = await publish(request, channel, issueMessage(issue, label), key);
  }

  if (isComment) {
    const commentKey = `matter-bridge.issue-comment.${issue.number}.${comment.id}.`;

    if (parent) {
      const sent = await findMessage(request, channel, bot, commentKey, { threadTs: parentTs });

      if (sent) {
        return 'already posted';
      }
    }

    const payload = commentMessage(issue, comment, parentTs);
    await publish(request, channel, payload, commentKey);
  }

  return 'posted';
}

function issueMessage(issue, label) {
  const url = `${repo}/issues/${issue.number}`;
  const status = issue.state === 'closed' ? 'Closed' : 'Open';
  const icon = issue.state === 'closed' ? '🟣' : '🟢';
  const author = issue.user?.login;
  const byline = typeof author === 'string' && /^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(author)
    ? `   ·   ${author}`
    : '';
  const title = issue.title.trim().slice(0, 512);
  const opened = calendarDate(issue.created_at);

  // Only the canonical issue link and a validated login enter Slack markup.
  return {
    text: `Matter Bridge · ${label} #${issue.number} · ${status}`,
    blocks: [
      section(`${icon} *<${url}|${label} #${issue.number}>*   ·   ${status}${byline}   ·   Opened ${opened}`),
      { type: 'section', text: { type: 'plain_text', text: title, emoji: false } },
    ],
  };
}

function commentMessage(issue, comment, parentTs) {
  const url = `${repo}/issues/${issue.number}#issuecomment-${comment.id}`;
  const heading = [
    { type: 'text', text: comment.user.login, style: { bold: true } },
    { type: 'text', text: ' ' },
    { type: 'link', url, text: `commented on #${issue.number}` },
  ];

  if (Number.isFinite(Date.parse(comment.created_at))) {
    heading.push({ type: 'text', text: `   ·   ${calendarDate(comment.created_at)}` });
  }

  const blocks = [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: heading }] }];
  const preview = replyPreview(comment.body);

  if (preview) {
    blocks.push({ type: 'section', text: { type: 'plain_text', text: preview, emoji: false } });
  }

  return {
    thread_ts: parentTs,
    reply_broadcast: false,
    text: `New GitHub comment on Matter Bridge issue #${issue.number}`,
    blocks,
  };
}

async function botId(request) {
  const { bot_id: bot } = await request('auth.test', {});

  if (!bot) {
    throw new Error('Expected a Slack bot.');
  }

  return bot;
}

async function dashboardState(channel, request) {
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

  // Preserve the original Store build IDs and content hash across reply updates.
  const key = previous?.blocks[0].block_id;
  const parts = key?.slice(marker.length).match(/^(\d+\.\d+\.[a-f0-9]{64}\.)(?:post-(\d+)\.)?[^.]+$/);

  if (previous && !parts) {
    throw new Error('Invalid dashboard marker.');
  }

  const versionKey = parts ? marker + parts[1] : undefined;
  let postId;

  if (parts?.[2]) {
    postId = Number(parts[2]);
  } else {
    // Migrate an older dashboard or recover after the entire message was deleted.
    const latest = await findMessage(request, channel, bot, replyMarker);
    const replyKey = latest?.blocks[0].block_id;
    postId = replyKey ? Number(replyKey.slice(replyMarker.length).split('.')[0]) : lastExistingPost;
  }

  if (!Number.isSafeInteger(postId) || postId < lastExistingPost) {
    throw new Error('Invalid Community post ID in Slack.');
  }

  return { bot, pinned, previous, versionKey, postId };
}

function dashboardKey(versionKey, postId) {
  return `${versionKey}post-${postId}.`;
}

export async function refresh(data, channel, request) {
  const { bot, pinned, previous, postId } = await dashboardState(channel, request);
  const payload = dashboard(data);
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const versionKey = `${marker}${data.stable.id}.${data.test?.id ?? 0}.${hash}.`;
  const key = dashboardKey(versionKey, postId);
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
    const sent = await findMessage(request, channel, bot, release, { oldest: previous.ts });

    if (!sent) {
      await publish(request, channel, announcement(details, build), release);
    }
  }
}

async function findMessage(request, channel, bot, prefix, { oldest, threadTs } = {}) {
  const method = threadTs ? 'conversations.replies' : 'conversations.history';
  let cursor = '';

  do {
    const page = await request(method, { channel, cursor, oldest, ts: threadTs, limit: 100 });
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

function dashboard(data) {
  const stats = [];

  if (data.issues) {
    stats.push(`🐛 <${repo}/issues|${data.issues} open ${data.issues === 1 ? 'issue' : 'issues'}>`);
  }

  if (data.pulls) {
    stats.push(`🔀 <${repo}/pulls|${data.pulls} open ${data.pulls === 1 ? 'PR' : 'PRs'}>`);
  }

  if (data.stars) {
    stats.push(`⭐ <${repo}/stargazers|${data.stars} ${data.stars === 1 ? 'star' : 'stars'}>`);
  }

  if (data.reviews) {
    const rating = data.rating ? ` · ${data.rating}/5` : '';
    stats.push(`<${store}|${data.reviews} ${data.reviews === 1 ? 'review' : 'reviews'}${rating}>`);
  }

  const links = [
    `<${store}|App Store>`,
    `<${developer}|Developer Tools>`,
    `<${community}|Community>`,
    `<${repo}|GitHub>`,
    `<${repo}/actions|Actions>`,
    `<${repo}/releases|Releases>`,
  ];
  const blocks = [versionTable(data)];

  if (stats.length) {
    blocks.push(section(stats.join('     ')));
  }

  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: links.join('   ·   ') }] });

  const test = data.test ? `v${data.test.version}` : 'no separate build';

  return {
    text: `Matter Bridge · Stable v${data.stable.version} · Test ${test} · Master v${data.master}`,
    blocks,
  };
}

function versionTable(data) {
  const rows = [['Channel', 'Version', 'Build', 'Published'].map(cell)];

  for (const [track, { icon, url, name }] of Object.entries(channels)) {
    const build = data[track];
    const label = cell(`${icon} ${name}`);

    if (!build) {
      rows.push([label, cell('No separate build'), cell('—'), cell('—')]);
      continue;
    }

    rows.push([
      label,
      linkCell(url, `v${build.version}`),
      linkCell(`${developer}/build/${build.id}`, `#${build.id}`),
      cell(publishedDate(build.date)),
    ]);
  }

  rows.push([cell('🔵 Master'), linkCell(`${repo}/tree/master`, `v${data.master}`), cell('—'), cell('—')]);

  return { type: 'table', rows };
}

function cell(text) {
  return { type: 'raw_text', text };
}

function linkCell(url, text) {
  const link = { type: 'link', url, text };

  return { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [link] }] };
}

function publishedDate(date) {
  if (date === new Date().toISOString().slice(0, 10)) {
    return 'Today';
  }

  return calendarDate(date);
}

function calendarDate(date) {
  return new Date(date).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

function announcement({ name, url }, build) {
  const testing = name === 'Test';
  const status = testing ? 'is available for testing' : 'is now on Stable';
  const title = `${testing ? '🧪' : '🚀'} Matter Bridge v${build.version} ${status}`;
  const install = testing ? 'Install test version' : 'Install stable version';
  const details = `Build #${build.id}   ·   ${publishedDate(build.date)}`;

  return {
    text: title,
    blocks: [
      section(`*${title}*`),
      releaseNotes(build),
      {
        type: 'actions',
        elements: [
          { ...button(install, url), style: 'primary' },
          button('View releases', `${repo}/releases`),
          button('Give feedback', community),
        ],
      },
      { type: 'context', elements: [{ type: 'plain_text', text: details }] },
    ],
  };
}

function button(text, url) {
  return { type: 'button', text: { type: 'plain_text', text }, url };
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
  const read = ['pins.list', 'conversations.history', 'conversations.replies'].includes(method);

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

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { githubAlert, pullAlert } from './slack-events.mjs';
import { community, topicId } from './community-replies.mjs';
import { calendarDate, channels, developer, repo, store, syncChannel } from './slack-channel.mjs';

const sender = {
  username: 'Matter Bridge',
  icon_url: 'https://raw.githubusercontent.com/athombv/com.athom.matter-bridge/master/.github/assets/matter-bridge.png',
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

    if (command === '--github') {
      const result = await announceGitHub(process.env.GITHUB_EVENT_NAME, data, SLACK_CHANNEL, slack);
      console.log(`GitHub announcement ${result}.`);
    } else if (command === '--community') {
      const count = await announceReplies(data, SLACK_CHANNEL, slack);
      console.log(`Community replies announced: ${count}.`);
    } else {
      const overview = process.env.SLACK_OVERVIEW_CANVAS;
      const issues = process.env.SLACK_ISSUES_CANVAS;
      const tabs = overview && issues ? { overview, issues } : undefined;
      const result = await refresh(data, SLACK_CHANNEL, slack, tabs);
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

  const { bot, previous, versionKey, postId, lastPull } = await dashboardState(channel, request);

  if (!versionKey) {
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
    await publish(request, channel, pin, dashboardKey(versionKey, reply.id, lastPull), previous.ts);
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

export async function announceGitHub(name, event, channel, request) {
  const alert = githubAlert(name, event);
  if (!alert) {
    return 'ignored';
  }

  const { bot_id: bot } = await botIdentity(request);
  return await sendAlert(alert, channel, request, bot);
}

async function sendAlert(alert, channel, request, bot) {
  const parent = await findMessage(request, channel, bot, alert.key, { oldest: alert.oldest });
  if (!alert.reply) {
    if (parent) {
      return 'already posted';
    }

    await publish(request, channel, alert.payload, alert.key);
    return 'posted';
  }

  // An older issue may predate the dashboard. Create its parent only on the first reply.
  const { key, payload } = alert.reply;
  let thread = parent?.ts;
  if (thread) {
    const sent = await findMessage(request, channel, bot, key, { thread });
    if (sent) {
      return 'already posted';
    }
  } else {
    thread = await publish(request, channel, alert.payload, alert.key);
  }

  await publish(request, channel, { ...payload, thread_ts: thread }, key);
  return 'posted';
}

async function botIdentity(request) {
  const identity = await request('auth.test', {});

  if (!identity.bot_id) {
    throw new Error('Expected a Slack bot.');
  }

  return identity;
}

async function dashboardState(channel, request) {
  const { bot_id: bot, team_id: team, url } = await botIdentity(request);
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
  const parts = key?.slice(marker.length).match(/^(\d+\.\d+\.[a-f0-9]{64}\.)(?:post-(\d+)\.)?(?:pr-(\d+)\.)?[^.]+$/);

  // The issues-only pin has no Store or Community state. Recover reply progress
  // from channel history and seed the Store versions without announcing them.
  const issuesOnly = key?.startsWith(marker + 'issues.');

  if (previous && !parts && !issuesOnly) {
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

  const lastPull = parts?.[3] === undefined ? undefined : Number(parts[3]);

  if (lastPull !== undefined && !Number.isSafeInteger(lastPull)) {
    throw new Error('Invalid pull request number in Slack.');
  }

  return { bot, team, url, pinned, previous, versionKey, postId, lastPull };
}

function dashboardKey(versionKey, postId, lastPull) {
  const progress = lastPull === undefined ? '' : `pr-${lastPull}.`;
  return `${versionKey}post-${postId}.${progress}`;
}

export async function refresh(data, channel, request, tabs) {
  const { bot, team, url, pinned, previous, postId, lastPull, versionKey: priorKey } = await dashboardState(channel, request);
  if (tabs && (!/^T[A-Z0-9]+$/.test(team ?? '') || !/^https:\/\/[a-z0-9-]+\.slack\.com\/$/.test(url ?? ''))) {
    throw new Error('Invalid Slack workspace for canvas links.');
  }

  const payload = dashboard(data, tabs, `${url}docs/${team}`);
  const failures = tabs ? await syncChannel(data, channel, tabs, request, previous, payload) : [];
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const versionKey = `${marker}${data.stable.id}.${data.test?.id ?? 0}.${hash}.`;
  const newestPull = Math.max(lastPull ?? 0, data.recentPulls.at(-1)?.number ?? 0);
  const key = dashboardKey(versionKey, postId, newestPull);
  let ts = previous?.ts;
  let result = 'unchanged';

  if (!previous?.blocks[0].block_id.startsWith(key)) {
    // Seed silently. Only announce changes from a known Store snapshot.
    if (priorKey) {
      await announceChanges(data, previous, request, channel, bot);
    }

    // Seed existing PRs silently on migration. Save progress only after Slack confirms delivery.
    for (const pull of data.recentPulls) {
      if (lastPull === undefined || pull.number <= lastPull) {
        continue;
      }

      const alert = pullAlert(pull);
      if (alert) {
        await sendAlert(alert, channel, request, bot);
      }
    }

    ts = await publish(request, channel, payload, key, ts);
    result = previous ? 'updated' : 'created';
  }

  if (!pinned) {
    await request('pins.add', { channel, timestamp: ts });
    result = `${result} and pinned`;
  }

  if (failures.length) {
    throw new AggregateError(failures, 'Failed to refresh the channel topic or tabs.');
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

async function findMessage(request, channel, bot, prefix, { oldest, thread } = {}) {
  const method = thread ? 'conversations.replies' : 'conversations.history';
  let cursor = '';

  do {
    const page = await request(method, { channel, cursor, oldest, ts: thread, limit: 100 });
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

function dashboard(data, tabs, workspace) {
  const versions = [`🟢 Stable <${store}|v${data.stable.version}>`];
  if (data.test) {
    versions.push(`🟠 Test <${channels.test.url}|v${data.test.version}>`);
  }

  const links = [];
  if (tabs) {
    links.push(`<${workspace}/${tabs.overview}|Overview>`, `<${workspace}/${tabs.issues}|Issues>`);
  } else {
    links.push(`<${repo}/issues|Issues>`);
  }
  links.push(`<${repo}|GitHub>`, `<${community}|Community>`, `<${developer}|Developer Tools>`);

  const test = data.test ? ` · Test v${data.test.version}` : '';
  return {
    text: `Matter Bridge · Stable v${data.stable.version}${test}`,
    blocks: [
      section(`*Matter Bridge*\n${versions.join('   ·   ')}`),
      { type: 'context', elements: [{ type: 'mrkdwn', text: links.join('   ·   ') }] },
    ],
  };
}

function announcement({ name, url }, build) {
  const testing = name === 'Test';
  const status = testing ? 'is available for testing' : 'is now on Stable';
  const title = `${testing ? '🧪' : '🚀'} Matter Bridge v${build.version} ${status}`;
  const install = testing ? 'Install test version' : 'Install stable version';
  const compare = build.commit && build.previousTag;
  const changes = compare ? `${repo}/compare/${build.previousTag}...v${build.version}` : `${repo}/releases`;
  // The first paragraph describes this test build. Stable notes cover the whole release.
  const notes = testing ? build.notes.split(/\n\s*\n/, 1)[0] : build.notes;
  const details = `Build #${build.id}   ·   ${calendarDate(build.date)}`;

  return {
    text: title,
    blocks: [
      section(`*${title}*`),
      releaseNotes(notes),
      {
        type: 'actions',
        elements: [
          { ...button(install, url), style: 'primary' },
          button(compare ? 'View changes' : 'View releases', changes),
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
function releaseNotes(notes) {
  const text = notes.length > 2900 ? `${notes.slice(0, 2899)}…` : notes;

  return { type: 'section', text: { type: 'plain_text', text } };
}

async function slack(method, params) {
  const url = new URL(`https://slack.com/api/${method}`);
  const read = ['pins.list', 'conversations.history', 'conversations.replies', 'conversations.info'].includes(method);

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

  if (result.error === 'missing_scope' && ['conversations.setTopic', 'canvases.edit'].includes(method)) {
    return { pendingPermission: true };
  }

  if (!result.ok && !(method === 'pins.add' && result.error === 'already_pinned')) {
    throw new Error(`${method} failed.`);
  }

  return result;
}

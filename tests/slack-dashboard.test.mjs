import assert from 'node:assert/strict';
import test from 'node:test';

import { snapshot } from '../scripts/dashboard-data.mjs';
import { announceIssue, announceReplies, lastReply, refresh } from '../scripts/slack-dashboard.mjs';

const id = 'com.athom.matter-bridge';
const store = {
  id,
  liveVersion: '1.0.0',
  liveBuild: { id: 1, version: '1.0.0', state: 'live', stateChangedAt: '2026-03-01' },
  testVersion: '1.1.0',
  testBuild: {
    id: 2, version: '1.1.0', state: 'test', stateChangedAt: '2026-04-01',
    changelog: { en: '<!channel> Test build' },
  },
};
const github = {
  object: { text: JSON.stringify({ id, version: '1.2.0' }) },
  issues: { totalCount: 4 },
  pullRequests: { totalCount: 2 },
  stargazerCount: 5,
};
const data = snapshot(store, [], github);

function workspace() {
  const messages = [];
  const pins = new Set();
  const channel = 'channel';

  async function request(method, body) {
    switch (method) {
      case 'auth.test':
        return { bot_id: 'bot' };
      case 'pins.list':
        return {
          items: Array.from(pins, (ts) => {
            const message = messages.find((item) => {
              return item.ts === ts;
            });

            return { message };
          }),
        };
      case 'conversations.history':
        return {
          messages: messages.filter((message) => {
            return !message.thread_ts;
          }),
        };
      case 'conversations.replies':
        assert.ok(body.ts);
        return {
          messages: messages.filter((message) => {
            return message.ts === body.ts || message.thread_ts === body.ts;
          }),
        };
      case 'pins.add':
        pins.add(body.timestamp);
        return {};
      case 'chat.postMessage': {
        const ts = String(messages.length + 1);
        messages.push({ ...body, ts, bot_id: 'bot' });
        return { channel, ts };
      }
      case 'chat.update': {
        const target = messages.find((item) => {
          return item.ts === body.ts;
        });
        Object.assign(target, body);
        return { channel, ts: body.ts };
      }
      default:
        assert.fail(method);
    }
  }

  return { messages, pins, channel, request };
}

test('first refresh pins a compact table and leaves an unchanged pin alone', async () => {
  const { messages, pins, channel, request } = workspace();
  assert.equal(await refresh(data, channel, request), 'created and pinned');
  assert.equal(await refresh(data, channel, request), 'unchanged');
  assert.equal(messages.length, 1);
  assert.ok(pins.has(messages[0].ts));

  const [message] = messages;
  const [table, stats, links] = message.blocks;
  assert.equal(message.username, 'Matter Bridge');
  assert.match(message.icon_url, /matter-bridge\.png$/);
  assert.equal(table.type, 'table');
  assert.equal(table.rows.length, 4);
  assert.equal(table.rows[1][1].elements[0].elements[0].text, 'v1.0.0');
  assert.equal(table.rows[2][2].elements[0].elements[0].text, '#2');
  assert.match(table.rows[2][3].text, /1 Apr 2026|Today/);
  assert.match(stats.text.text, /stargazers/);
  assert.match(links.elements[0].text, /Community/);
  assert.doesNotMatch(JSON.stringify(message), /Test build|0 reviews/);
  assert.match(JSON.stringify(messages[0]), /4 open issues/);
  assert.match(JSON.stringify(messages[0]), /2 open PRs/);
  assert.match(JSON.stringify(messages[0]), /v1\.2\.0/);
});

test('stat changes update in place and a missing pin is restored without touching other bots', async () => {
  const { messages, pins, channel, request } = workspace();
  await refresh(data, channel, request);
  const other = { ...messages[0], bot_id: 'other', ts: 'other' };
  messages.push(other);
  pins.clear();
  pins.add(other.ts);

  const changed = { ...data, issues: 9 };
  assert.equal(await refresh(changed, channel, request), 'updated and pinned');
  assert.deepEqual([...pins], ['other', '1']);
  assert.equal(messages.length, 2);
  assert.match(JSON.stringify(messages[0]), /9 open issues/);
  assert.match(JSON.stringify(other), /4 open issues/);
});

test('a new test and its stable promotion each get one announcement, even after an interrupted update', async () => {
  const { messages, channel, request } = workspace();
  const initial = snapshot({ ...store, testVersion: null, testBuild: null }, [], github);
  await refresh(initial, channel, request);

  await assert.rejects(refresh(data, channel, async (method, body) => {
    if (method === 'chat.update') {
      throw new Error('interrupted');
    }

    return await request(method, body);
  }), /interrupted/);

  await refresh(data, channel, request);
  assert.equal(messages.length, 2);
  assert.match(messages[1].text, /v1\.1\.0 is available for testing/);
  const [, notes, actions] = messages[1].blocks;
  assert.equal(notes.text.type, 'plain_text');
  assert.equal(notes.text.text, store.testBuild.changelog.en);
  assert.equal(actions.type, 'actions');
  assert.match(actions.elements[0].url, /\/test\/$/);
  assert.equal(actions.elements.length, 3);

  const promoted = { ...data, stable: data.test, test: null };
  await refresh(promoted, channel, request);
  await refresh(promoted, channel, request);
  assert.equal(messages.length, 3);
  assert.match(messages[2].text, /v1\.1\.0 is now on Stable/);
  assert.match(JSON.stringify(messages[0]), /No separate build/);
});

test('inconsistent Store states and invalid versions are rejected before publishing', () => {
  assert.throws(() => {
    snapshot({ ...store, testBuild: null }, [], github);
  }, /Inconsistent test/);
  assert.throws(() => {
    snapshot({ ...store, liveVersion: '2.0.0' }, [], github);
  }, /Inconsistent live/);
  assert.throws(() => {
    snapshot(store, [], { ...github, object: { text: JSON.stringify({ id, version: '<!channel>' }) } });
  }, /Invalid app version/);
});

const opened = {
  action: 'opened',
  repository: { full_name: 'athombv/com.athom.matter-bridge' },
  issue: {
    number: 42,
    state: 'open',
    created_at: '2026-03-01T10:00:00Z',
    title: '<!channel> <https://example.com|view> *hello*',
    body: 'Private diagnostic details',
    user: { login: 'example-user' },
  },
};

test('new issues link to GitHub once with untrusted titles in plain text and no body', async () => {
  const { messages, pins, channel, request } = workspace();
  assert.equal(await announceIssue(opened, channel, request), 'posted');
  assert.equal(await announceIssue(opened, channel, request), 'already posted');
  assert.equal(messages.length, 1);
  assert.equal(pins.size, 0);

  const [message] = messages;
  const [heading, title] = message.blocks;
  assert.equal(message.username, 'Matter Bridge');
  assert.match(heading.text.text, /github\.com\/athombv\/com\.athom\.matter-bridge\/issues\/42\|New issue #42/);
  assert.match(heading.text.text, /example-user/);
  assert.equal(title.text.type, 'plain_text');
  assert.equal(title.text.text, opened.issue.title);
  assert.doesNotMatch(message.text, /<!channel>/);
  assert.doesNotMatch(JSON.stringify(message), /Private diagnostic details/);
  assert.equal(message.unfurl_links, false);

  const another = { ...opened, issue: { ...opened.issue, number: 43 } };
  assert.equal(await announceIssue(another, channel, request), 'posted');
  assert.equal(messages.length, 2);
});

test('reject other repositories, pull requests, edits and invalid numbers before accessing Slack', async () => {
  const events = [
    { ...opened, repository: { full_name: 'fork/com.athom.matter-bridge' } },
    { ...opened, issue: { ...opened.issue, pull_request: {} } },
    { ...opened, action: 'edited' },
    { ...opened, issue: { ...opened.issue, number: '42' } },
  ];

  for (const event of events) {
    await assert.rejects(announceIssue(event, 'channel', assert.fail), /Expected an issue|Invalid issue number/);
  }
});

test('dashboard migrates progress once and preserves it when announcements disappear', async () => {
  const { messages, pins, channel, request } = workspace();
  await refresh(data, channel, request);
  const [pin] = messages;
  const initial = await lastReply(channel, request);
  const legacy = pin.blocks[0].block_id.replace(`post-${initial}.`, '');
  pin.blocks[0].block_id = legacy;
  messages.push({
    bot_id: 'bot',
    blocks: [{ block_id: `matter-bridge.community.163644.${initial + 1}.legacy` }],
  });

  assert.equal(await refresh(data, channel, request), 'updated');
  assert.equal(messages.length, 2);
  messages.pop();

  async function withoutHistory(method, body) {
    assert.notEqual(method, 'conversations.history');
    return await request(method, body);
  }

  assert.equal(await lastReply(channel, withoutHistory), initial + 1);
  const changed = { ...data, issues: 8 };
  assert.equal(await refresh(changed, channel, withoutHistory), 'updated');
  assert.equal(await lastReply(channel, withoutHistory), initial + 1);

  pins.clear();
  assert.equal(await refresh(changed, channel, request), 'unchanged and pinned');
  assert.equal(await lastReply(channel, withoutHistory), initial + 1);
  assert.equal(messages.length, 1);
});

test('retry after Slack accepts a reply but the pin update fails never resends it', async () => {
  const { messages, channel, request } = workspace();
  await refresh(data, channel, request);
  const initial = await lastReply(channel, request);
  const replies = [{ id: initial + 1, number: 3, author: 'Author', preview: 'Hello' }];
  const [pin] = messages;
  const original = structuredClone(pin);

  await assert.rejects(announceReplies(replies, channel, async (method, body) => {
    if (method === 'chat.update') {
      throw new Error('interrupted');
    }

    return await request(method, body);
  }), /interrupted/);

  assert.equal(messages.length, 2);
  assert.equal(await lastReply(channel, request), initial);
  assert.equal(await announceReplies(replies, channel, request), 0);
  assert.equal(messages.length, 2);
  assert.equal(await lastReply(channel, request), initial + 1);
  assert.notEqual(pin.blocks[0].block_id, original.blocks[0].block_id);
  original.blocks[0].block_id = pin.blocks[0].block_id;
  assert.deepEqual(pin, original);
  assert.equal(await refresh(data, channel, request), 'unchanged');

  messages.pop();
  assert.equal(await announceReplies(replies, channel, request), 0);
  assert.equal(messages.length, 1);
  const promoted = { ...data, stable: data.test, test: null };
  await refresh(promoted, channel, request);
  assert.match(messages[1].text, /is now on Stable/);
  assert.equal(await lastReply(channel, request), initial + 1);
});

test('deleting the entire pin recovers the last surviving announcement without replaying it', async () => {
  const { messages, pins, channel, request } = workspace();
  await refresh(data, channel, request);
  const id = (await lastReply(channel, request)) + 1;
  const replies = [{ id, number: 3, author: 'Author', preview: 'Hello' }];
  assert.equal(await announceReplies(replies, channel, request), 1);

  pins.clear();
  messages.shift();
  messages[0].ts = 'older-announcement';
  assert.equal(await refresh(data, channel, request), 'created and pinned');
  assert.equal(await lastReply(channel, request), id);
  assert.equal(await announceReplies(replies, channel, request), 0);
  assert.equal(messages.length, 2);
});

const commented = {
  ...opened,
  action: 'created',
  comment: {
    id: 9876543210,
    created_at: '2026-03-03T11:00:00Z',
    user: { login: 'another-user' },
    body: '> quoted text\n\n<!channel> **It works** @here\n```\nsample log\n```',
    html_url: 'https://example.org/untrusted',
  },
};

test('comments are posted once inside the original issue thread with a direct link and safe preview', async () => {
  const { messages, channel, request } = workspace();
  await announceIssue(opened, channel, request);
  const [parent] = messages;
  await announceIssue({ ...opened, issue: { ...opened.issue, number: 420 } }, channel, request);

  assert.equal(await announceIssue(commented, channel, request), 'posted');
  assert.equal(await announceIssue(commented, channel, request), 'already posted');
  assert.equal(messages.length, 3);

  const reply = messages[2];
  assert.equal(reply.thread_ts, parent.ts);
  assert.equal(reply.reply_broadcast, false);
  assert.equal(reply.unfurl_links, false);
  const [heading, preview] = reply.blocks;
  const elements = heading.elements[0].elements;
  assert.equal(elements[0].type, 'text');
  assert.equal(elements[0].text, 'another-user');
  assert.equal(elements[2].url, 'https://github.com/athombv/com.athom.matter-bridge/issues/42#issuecomment-9876543210');
  assert.equal(preview.text.type, 'plain_text');
  assert.equal(preview.text.text, 'It works @here');
  assert.doesNotMatch(JSON.stringify(reply), /sample log|quoted text|example.org|<!channel>/);

  const next = { ...commented, comment: { ...commented.comment, id: 9876543211, body: '![img](https://example.org)' } };
  assert.equal(await announceIssue(next, channel, request), 'posted');
  assert.equal(messages[3].thread_ts, parent.ts);
  assert.equal(messages[3].blocks.length, 1);
});

test('rejects PR comments, edits, deletions and malformed comments before using Slack', async () => {
  const events = [
    { ...commented, issue: { ...opened.issue, pull_request: {} } },
    { ...commented, action: 'edited' },
    { ...commented, action: 'deleted' },
    { ...commented, comment: null },
    { ...commented, comment: { ...commented.comment, id: '1' } },
    { ...commented, comment: { ...commented.comment, body: null } },
    { ...commented, comment: { ...commented.comment, user: null } },
  ];

  for (const event of events) {
    await assert.rejects(announceIssue(event, 'channel', assert.fail), /Expected an issue|Invalid issue|Invalid comment/);
  }
});

test('the first comment creates a parent for an older issue and a failed reply can resume under it', async () => {
  const { messages, channel, request } = workspace();
  await assert.rejects(announceIssue(commented, channel, async (method, body) => {
    if (method === 'chat.postMessage' && body.thread_ts) {
      throw new Error('interrupted');
    }

    return await request(method, body);
  }), /interrupted/);

  assert.equal(messages.length, 1);
  const [parent] = messages;
  assert.match(parent.blocks[0].text.text, /issues\/42\|Issue #42>/);
  assert.equal(parent.blocks[1].text.text, opened.issue.title);
  assert.doesNotMatch(JSON.stringify(parent), /New issue|It works|Private diagnostic details/);
  assert.equal(await announceIssue(commented, channel, request), 'posted');
  assert.equal(await announceIssue(opened, channel, request), 'already posted');
  assert.equal(await announceIssue(commented, channel, request), 'already posted');
  assert.equal(messages.length, 2);
  assert.equal(messages[1].thread_ts, parent.ts);
});

test('thread lookup paginates and only trusts markers from our bot under the matching parent', async () => {
  const { messages, channel, request } = workspace();
  await announceIssue(commented, channel, request);
  const [parent, reply] = messages;
  const pages = [];

  const result = await announceIssue(commented, channel, async (method, body) => {
    if (method !== 'conversations.replies') {
      return await request(method, body);
    }

    assert.equal(body.ts, parent.ts);
    pages.push(body.cursor);

    if (!body.cursor) {
      return {
        messages: [parent, { ...reply, bot_id: 'another-bot' }],
        has_more: true,
        response_metadata: { next_cursor: 'more' },
      };
    }

    return { messages: [reply] };
  });

  assert.deepEqual(pages, ['', 'more']);
  assert.equal(result, 'already posted');
  assert.equal(messages.length, 2);
});

test('close and reopen edit the original issue in place and preserve threaded comments', async () => {
  const { messages, channel, request } = workspace();
  await announceIssue(opened, channel, request);
  await announceIssue(commented, channel, request);
  const [parent, reply] = messages;
  const ts = parent.ts;
  const closed = { ...opened, action: 'closed', issue: { ...opened.issue, state: 'closed' } };

  assert.equal(await announceIssue(closed, channel, request), 'updated');
  assert.match(parent.blocks[0].text.text, /🟣 .*Issue #42.*Closed.*example-user/);
  assert.match(parent.text, /Closed$/);
  assert.equal(parent.blocks[1].text.text, opened.issue.title);
  assert.equal(await announceIssue(closed, channel, request), 'already posted');
  assert.equal(await announceIssue({ ...opened, action: 'reopened' }, channel, request), 'updated');
  assert.match(parent.blocks[0].text.text, /🟢 .*Issue #42.*Open/);
  assert.equal(parent.ts, ts);
  assert.equal(reply.thread_ts, ts);
  assert.equal(await announceIssue(commented, channel, request), 'already posted');
  assert.equal(messages.length, 2);
});

test('backfill creates one open parent and a delayed close uses the current GitHub state', async () => {
  const { messages, channel, request } = workspace();
  const backfill = { ...opened, action: 'backfill' };
  assert.equal(await announceIssue(backfill, channel, request), 'posted');
  assert.equal(await announceIssue(backfill, channel, request), 'already posted');
  assert.equal(await announceIssue(commented, channel, request), 'posted');
  assert.equal(await announceIssue({ ...opened, action: 'closed' }, channel, request), 'already posted');
  assert.equal(messages.length, 2);
  assert.match(messages[0].text, /Issue #42 · Open/);
  assert.match(messages[0].blocks[0].text.text, /Opened 1 Mar 2026/);
  assert.match(messages[1].blocks[0].elements[0].elements[3].text, /3 Mar 2026/);
  assert.doesNotMatch(messages[0].text, /New issue/);
  assert.equal(messages[1].thread_ts, messages[0].ts);
});

test('missing closed issues stay quiet and invalid states cannot edit Slack', async () => {
  const { messages, channel, request } = workspace();
  const closed = { ...opened, action: 'closed', issue: { ...opened.issue, state: 'closed' } };
  await announceIssue(closed, channel, request);
  assert.equal(messages.length, 0);
  await announceIssue({ ...opened, action: 'reopened' }, channel, request);
  assert.match(messages[0].text, /Open$/);
  const invalid = { ...closed, issue: { ...closed.issue, state: 'invalid' } };
  await assert.rejects(announceIssue(invalid, channel, assert.fail), /Invalid issue state/);
});

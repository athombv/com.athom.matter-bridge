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
const issue = {
  number: 42,
  title: '<!channel> **Lighting**',
  createdAt: '2026-03-01T10:00:00Z',
  comments: { totalCount: 3 },
};
const github = {
  object: { text: JSON.stringify({ id, version: '1.2.0' }) },
  issues: { totalCount: 1, nodes: [issue] },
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
        return { messages };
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

test('one linked row per open issue, newest first, with untrusted titles in plain text', async () => {
  const { messages, pins, channel, request } = workspace();
  const older = { ...issue, number: 7, createdAt: '2025-11-13T23:45:00Z' };
  const issues = { ...data, issues: { totalCount: 2, nodes: [issue, older] } };
  assert.equal(await refresh(issues, channel, request), 'created and pinned');
  assert.equal(await refresh(issues, channel, request), 'unchanged');
  assert.equal(messages.length, 1);
  const [pin] = messages;
  assert.ok(pins.has(pin.ts));
  assert.equal(pin.username, 'Matter Bridge');
  assert.match(pin.icon_url, /matter-bridge\.png$/);
  assert.equal(pin.blocks.length, 5);
  const [summary, table] = pin.blocks.slice(-2);
  assert.match(summary.text.text, /issues\|2 open issues/);
  assert.equal(table.type, 'table');
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[1][0].elements[0].elements[0].url, 'https://github.com/athombv/com.athom.matter-bridge/issues/42');
  assert.deepEqual(table.rows[1][1], { type: 'raw_text', text: issue.title });
  assert.equal(table.rows[1][2].text, '1 Mar 2026');
  assert.equal(table.rows[1][3].text, '3');
  assert.equal(table.rows[2][0].elements[0].elements[0].text, '#7');
  assert.doesNotMatch(pin.text, /<!channel>/);
});

test('migrates the existing dashboard in place and updates silently through zero and reopened issues', async () => {
  const { messages, pins, channel, request } = workspace();
  const pin = {
    ts: 'original',
    bot_id: 'bot',
    blocks: [{ type: 'section', block_id: `matter-bridge.dashboard.issues.${'a'.repeat(64)}.uuid` }],
  };
  messages.push(pin);
  pins.add(pin.ts);
  assert.equal(await refresh(data, channel, request), 'updated');
  assert.match(pin.text, /Stable v1\.0\.0 · Test v1\.1\.0 · Master v1\.2\.0 · 1 open issue$/);
  assert.equal(messages.length, 1);
  assert.equal(await lastReply(channel, request), 809241);
  const statuses = structuredClone(pin.blocks.slice(0, 3));
  const edited = { ...issue, title: 'Updated title', comments: { totalCount: 4 } };
  assert.equal(await refresh({ ...data, issues: { totalCount: 1, nodes: [edited] } }, channel, request), 'updated');
  assert.equal(pin.blocks.at(-1).rows[1][1].text, edited.title);
  assert.equal(pin.blocks.at(-1).rows[1][3].text, '4');
  assert.equal(await refresh({ ...data, issues: { totalCount: 0, nodes: [] } }, channel, request), 'updated');
  assert.equal(pin.blocks.length, 4);
  statuses[0].block_id = pin.blocks[0].block_id;
  assert.deepEqual(pin.blocks.slice(0, 3), statuses);
  assert.match(pin.text, /0 open issues/);
  assert.equal(await refresh(data, channel, request), 'updated');
  assert.equal(messages.length, 1);
  assert.deepEqual([...pins], ['original']);
});

test('restores a removed pin without touching other bots or announcing issues', async () => {
  const { messages, pins, channel, request } = workspace();
  await refresh(data, channel, request);
  const other = { ...messages[0], bot_id: 'other', ts: 'other' };
  messages.push(other);
  pins.clear();
  pins.add(other.ts);

  assert.equal(await refresh(data, channel, request), 'unchanged and pinned');
  assert.deepEqual([...pins], ['other', '1']);
  assert.equal(messages.length, 2);
});

test('large lists show the GitHub total and bound title and table length', async () => {
  const { messages, channel, request } = workspace();
  const nodes = Array.from({ length: 50 }, (_, index) => {
    return { ...issue, number: 60 - index, title: 'A'.repeat(250) };
  });
  await refresh({ ...data, issues: { totalCount: 60, nodes } }, channel, request);
  const [summary, table] = messages[0].blocks.slice(-2);
  assert.match(summary.text.text, /60 open issues.*newest 50/);
  assert.equal(table.rows.length, 51);
  assert.equal(table.rows[1][1].text.length, 120);
});

test('incomplete issue lists fail before accessing Slack', async () => {
  await assert.rejects(refresh({ ...data, issues: { totalCount: 12, nodes: [] } }, 'channel', assert.fail), /Incomplete/);
  const invalid = { totalCount: 1, nodes: [{ ...issue, number: '1' }] };
  await assert.rejects(refresh({ ...data, issues: invalid }, 'channel', assert.fail), /Invalid/);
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
    { ...opened, action: 'created', comment: { id: 123 } },
    { ...opened, action: 'closed' },
    { ...opened, action: 'reopened' },
    { ...opened, issue: { ...opened.issue, number: '42' } },
  ];

  for (const event of events) {
    await assert.rejects(announceIssue(event, 'channel', assert.fail), /Expected an issue|Invalid issue number/);
  }
});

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
  assert.match(JSON.stringify(messages[0]), /1 open issue/);
  assert.match(JSON.stringify(messages[0]), /2 open PRs/);
  assert.match(JSON.stringify(messages[0]), /v1\.2\.0/);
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
  const changed = { ...data, stars: 8 };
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

const tabs = { overview: 'FOVERVIEW', issues: 'FISSUES' };

function channelWorkspace() {
  const slack = workspace();
  const topics = [];
  const edits = [];
  let topic = ':large_green_circle: Stable 1.0.0   ·   :large_orange_circle: Test 1.1.0   ·   :large_blue_circle: Master 1.2.0';

  async function request(method, body) {
    switch (method) {
      case 'conversations.info':
        return { channel: { topic: { value: topic } } };
      case 'conversations.setTopic':
        topic = body.topic;
        topics.push(topic);
        return {};
      case 'canvases.edit': {
        const [change] = body.changes;
        assert.equal(change.operation, 'replace');
        assert.equal(change.document_content.type, 'markdown');
        edits.push({ id: body.canvas_id, content: change.document_content.markdown });
        return {};
      }
      default:
        return await slack.request(method, body);
    }
  }

  return { ...slack, request, topics, edits };
}

test('syncs existing tabs independently and only posts a topic change for a different version', async () => {
  const { channel, request, topics, edits, messages } = channelWorkspace();
  await refresh(data, channel, request);
  await refresh(data, channel, request, tabs);
  assert.equal(await refresh(data, channel, request, tabs), 'unchanged');
  assert.equal(topics.length, 0);
  assert.equal(edits.length, 2);
  assert.equal(edits[0].id, tabs.overview);
  assert.match(edits[0].content, /Test release notes · v1\.1\.0/);
  assert.match(edits[0].content, /2 open PRs/);
  assert.doesNotMatch(edits[0].content, /<!channel>/);
  assert.equal(edits[1].id, tabs.issues);
  assert.match(edits[1].content, /issues\/42\)/);
  assert.doesNotMatch(edits[1].content, /<!channel>/);

  const changed = { ...issue, title: 'A | B\n![](@U123) <@U123> [click](https://example.org)' };
  const edited = { ...data, issues: { totalCount: 1, nodes: [changed] } };
  await refresh(edited, channel, request, tabs);
  assert.equal(edits.length, 3);
  assert.equal(edits[2].id, tabs.issues);
  assert.doesNotMatch(edits[2].content, /A \||!\[\]|<@|\[click\]\(https:\/\/example/);

  await refresh({ ...edited, master: '2.0.0' }, channel, request, tabs);
  assert.equal(edits.length, 4);
  assert.equal(edits[3].id, tabs.overview);
  assert.deepEqual(topics, ['🟢 Stable 1.0.0   ·   🟠 Test 1.1.0   ·   🔵 Master 2.0.0']);
  assert.equal(messages.length, 1);
});

test('a failed tab retries independently while the pin, alerts and Community progress keep working', async () => {
  const { channel, request, topics, edits, messages } = channelWorkspace();
  const initial = await lastReply(channel, request);
  const empty = { ...data, issues: { totalCount: 0, nodes: [] }, test: null };
  await assert.rejects(refresh(empty, channel, async (method, body) => {
    if (method === 'canvases.edit' && body.canvas_id === tabs.issues) {
      throw new Error('unavailable');
    }

    return await request(method, body);
  }, tabs), AggregateError);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /0 open issues/);
  assert.match(edits[0].content, /Stable release notes/);
  assert.match(topics[0], /Test —/);
  const reply = { id: initial + 1, number: 3, author: 'Author', preview: 'Hello' };
  await announceReplies([reply], channel, request);
  await refresh(empty, channel, request, tabs);
  assert.equal(await lastReply(channel, request), initial + 1);
  assert.equal(topics.length, 1);
  assert.equal(edits.length, 2);
  assert.equal(edits[1].id, tabs.issues);
  assert.match(edits[1].content, /0 open issues/);
  assert.equal(messages.length, 2);
});

test('pending Slack approval leaves the pin active and the tabs eligible for the next refresh', async () => {
  const { channel, request, messages, edits } = channelWorkspace();
  const result = await refresh(data, channel, async (method, body) => {
    if (method === 'canvases.edit') {
      return { pendingPermission: true };
    }

    return await request(method, body);
  }, tabs);
  assert.equal(result, 'created and pinned');
  assert.equal(edits.length, 0);
  assert.equal(await refresh(data, channel, request, tabs), 'updated');
  assert.equal(edits.length, 2);
  assert.equal(messages.length, 1);
});

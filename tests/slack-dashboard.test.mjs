import assert from 'node:assert/strict';
import test from 'node:test';

import { snapshot, validationFor } from '../scripts/dashboard-data.mjs';
import { announceGitHub, announceReplies, lastReply, refresh } from '../scripts/slack-dashboard.mjs';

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
const sourceIssue = {
  number: 42,
  title: '<!channel> **Lighting**',
  createdAt: '2026-03-01T10:00:00Z',
  comments: { nodes: [] }, labels: { nodes: [] },
};
const externalPull = {
  number: 51, title: '<!channel> Blinds', isDraft: false, state: 'OPEN',
  createdAt: '2026-03-01T10:00:00Z', authorAssociation: 'FIRST_TIME_CONTRIBUTOR',
  author: { login: 'contributor', __typename: 'User' },
};
const github = {
  recentPulls: { totalCount: 1, nodes: [externalPull] },
  object: { text: JSON.stringify({ id, version: '1.2.0' }) },
  issues: { totalCount: 1, nodes: [sourceIssue] },
  pullRequests: { totalCount: 2, nodes: [
    { number: 51, title: 'Robot vacuum', isDraft: true },
    { number: 45, title: 'Blinds | <!channel>', isDraft: false },
  ] },
  releases: { nodes: [
    { tagName: 'v1.0.0', description: 'Homey build 1', tagCommit: { oid: 'a'.repeat(40) } },
    { tagName: 'v1.1.0', description: 'Homey build 2', tagCommit: { oid: 'b'.repeat(40) }, isPrerelease: true },
  ] },
};
const data = snapshot(store, github);
const [issue] = data.issues.nodes;

function workspace() {
  const messages = [];
  const pins = new Set();
  const channel = 'channel';

  async function request(method, body) {
    switch (method) {
      case 'auth.test':
        return { bot_id: 'bot', team_id: 'T123', url: 'https://example.slack.com/' };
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
        return { messages: messages.filter((message) => { return !message.thread_ts; }) };
      case 'conversations.replies':
        return { messages: messages.filter((message) => { return message.thread_ts === body.ts; }) };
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

test('the compact pin links to the two canvases and does not duplicate their content', async () => {
  const { messages, pins, channel, request } = channelWorkspace();
  assert.equal(await refresh(data, channel, request, tabs), 'created and pinned');
  assert.equal(await refresh(data, channel, request, tabs), 'unchanged');
  assert.equal(messages.length, 1);
  const [pin] = messages;
  assert.ok(pins.has(pin.ts));
  assert.equal(pin.username, 'Matter Bridge');
  assert.match(pin.icon_url, /matter-bridge\.png$/);
  assert.equal(pin.blocks.length, 2);
  assert.equal(pin.text, 'Matter Bridge · Stable v1.0.0 · Test v1.1.0');
  assert.match(pin.blocks[0].text.text, /Stable .*Test/);
  const links = pin.blocks[1].elements[0].text;
  assert.match(links, /https:\/\/example.slack.com\/docs\/T123\/FOVERVIEW\|Overview/);
  assert.match(links, /T123\/FISSUES\|Issues/);
  assert.match(links, /GitHub.*Community.*Developer Tools/);
  assert.doesNotMatch(JSON.stringify(pin), /<!channel>|"table"|stargazers|open issues|reviews|Test build/);
});

test('migrates the issues-only pin in place without announcing previous builds', async () => {
  const { messages, pins, channel, request, edits } = channelWorkspace();
  const pin = {
    ts: 'original',
    bot_id: 'bot',
    blocks: [{ type: 'section', block_id: `matter-bridge.dashboard.issues.${'a'.repeat(64)}.uuid` }],
  };
  messages.push(pin);
  pins.add(pin.ts);
  assert.equal(await refresh(data, channel, request, tabs), 'updated');
  assert.equal(await lastReply(channel, request), 809241);
  const empty = { ...data, issues: { totalCount: 0, nodes: [] } };
  assert.equal(await refresh(empty, channel, request, tabs), 'updated');
  assert.match(edits.at(-1).content, /0 open issues/);
  assert.equal(await refresh(data, channel, request, tabs), 'updated');
  assert.match(edits.at(-1).content, /1 open issue/);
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
  const { request, channel, edits } = channelWorkspace();
  const nodes = Array.from({ length: 50 }, (_, index) => {
    return { ...issue, number: 60 - index, title: 'A'.repeat(250) };
  });
  await refresh({ ...data, issues: { totalCount: 60, nodes } }, channel, request, tabs);
  const table = edits[1].content;
  assert.match(table, /60 open issues.*50 most recently updated/);
  assert.equal(table.match(/Untriaged/g).length, 50);
  assert.match(table, /A{119}…/);
});

test('incomplete issue lists and invalid identifiers fail before reaching Slack', () => {
  assert.throws(() => {
    snapshot(store, { ...github, issues: { totalCount: 12, nodes: [] } });
  }, /Incomplete/);
  assert.throws(() => {
    snapshot(store, { ...github, issues: { totalCount: 1, nodes: [{ ...sourceIssue, number: '1' }] } });
  }, /Invalid/);
});

test('groups issues once by status and sorts by actual conversation activity', async () => {
  const { channel, request, edits } = channelWorkspace();
  const nodes = [
    { ...sourceIssue, number: 7, labels: { nodes: [{ name: 'enhancement' }] } },
    { ...sourceIssue, number: 8, labels: { nodes: [{ name: 'Awaiting Feedback' }] } },
    { ...sourceIssue, number: 9, labels: { nodes: [{ name: 'enhancement' }, { name: 'awaiting feedback' }] },
      comments: { nodes: [{ createdAt: '2026-03-16T00:00:00Z' }] } },
    { ...sourceIssue, number: 10, labels: { nodes: [{ name: 'in progress' }] } },
    { ...sourceIssue, number: 11, labels: { nodes: [{ name: 'needs investigation' }] } },
    { ...sourceIssue, number: 12, labels: { nodes: [{ name: 'fixed in test' }] } },
    sourceIssue,
  ];
  const result = snapshot(store, { ...github, issues: { totalCount: nodes.length, nodes } });
  await refresh(result, channel, request, tabs);
  const table = edits[1].content;
  assert.deepEqual(table.match(/#\d+/g), ['#42', '#11', '#10', '#9', '#8', '#12', '#7']);
  assert.match(table, /Awaiting feedback .*#9.*16 Mar 2026/);
  assert.match(table, /Enhancement .*#7.*1 Mar 2026/);
  assert.match(table, /Fixed in test .*#12/);
  assert.doesNotMatch(table, /<!channel>/);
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
  assert.equal(await announceGitHub('issues', opened, channel, request), 'posted');
  assert.equal(await announceGitHub('issues', opened, channel, request), 'already posted');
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
  assert.equal(await announceGitHub('issues', another, channel, request), 'posted');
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
    await assert.rejects(announceGitHub('issues', event, 'channel', assert.fail), /Expected the upstream|Unexpected GitHub|Invalid issue/);
  }
});

test('a new test and its stable promotion each get one announcement, even after an interrupted update', async () => {
  const { messages, channel, request } = workspace();
  const initial = snapshot({ ...store, testVersion: null, testBuild: null }, github);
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
  assert.doesNotMatch(JSON.stringify(messages[0]), /Test/);
});

test('certification updates only the overview until the same test build goes live', async () => {
  const { channel, request, messages, edits, topics } = channelWorkspace();
  await refresh(data, channel, request, tabs);
  const check = { id: 11, head_sha: data.test.commit, conclusion: 'success' };

  for (const [state, expected] of [
    ['in_review', 'Certification in review'],
    ['test', 'Collecting feedback'],
    ['in_review', 'Certification in review'],
    ['reviewed_approved', 'Certification approved'],
  ]) {
    const testBuild = { ...store.testBuild, state, stateChangedAt: '2026-04-02' };
    const current = snapshot({ ...store, testBuild }, github);
    current.validation = validationFor(current.test, check);
    const before = edits.length;

    await refresh(current, channel, request, tabs);
    assert.equal(await refresh(current, channel, request, tabs), 'unchanged');

    assert.equal(edits.length, before + 1);
    assert.equal(edits.at(-1).id, tabs.overview);
    const overview = edits.at(-1).content;
    assert.ok(overview.includes(expected));
    assert.match(overview, /Updated \|/);
    assert.match(overview, /2 Apr 2026/);
    assert.match(overview, /\[Passed\].*actions\/runs\/11/);
    assert.match(overview, /compare\/v1\.0\.0\.\.\.v1\.1\.0/);
    assert.equal(topics.length, 0);
    assert.equal(messages.length, 1);
  }

  const liveBuild = { ...store.testBuild, state: 'live', stateChangedAt: '2026-04-03' };
  const promoted = snapshot({
    ...store, liveBuild, liveVersion: liveBuild.version, testBuild: null, testVersion: null,
  }, github);

  await refresh(promoted, channel, request, tabs);
  await refresh(promoted, channel, request, tabs);

  assert.equal(messages.length, 2);
  assert.match(messages[1].text, /v1\.1\.0 is now on Stable/);
  assert.match(edits.at(-1).content, /No separate test build/);
});

test('rejected builds stay on Test until replaced without repeating the announcement', async () => {
  const { channel, request, messages, edits } = channelWorkspace();
  await refresh(data, channel, request, tabs);
  const testBuild = { ...store.testBuild, state: 'reviewed_rejected' };

  await refresh(snapshot({ ...store, testBuild }, github), channel, request, tabs);

  assert.match(edits.at(-1).content, /Certification rejected/);
  assert.match(messages[0].text, /Test v1\.1\.0/);
  assert.equal(messages.length, 1);

  const next = { ...store.testBuild, id: 3, version: '1.1.1' };
  const replacement = snapshot({ ...store, testBuild: next, testVersion: next.version }, github);

  await refresh(replacement, channel, request, tabs);
  await refresh(replacement, channel, request, tabs);

  assert.equal(messages.length, 2);
  assert.match(messages[1].text, /v1\.1\.1 is available for testing/);
});

test('inconsistent Store states and invalid versions are rejected before publishing', () => {
  for (const state of ['waiting_for_files', 'processing', 'processing_failed', 'draft', 'superseded', 'live', 'unknown', undefined]) {
    assert.throws(() => {
      snapshot({ ...store, testBuild: { ...store.testBuild, state } }, github);
    }, /Inconsistent test/);
  }

  assert.throws(() => {
    snapshot({ ...store, liveBuild: { ...store.liveBuild, state: 'reviewed_approved' } }, github);
  }, /Inconsistent live/);
  assert.throws(() => {
    snapshot({ ...store, testVersion: '1.1.1', testBuild: { ...store.testBuild, state: 'in_review' } }, github);
  }, /Inconsistent test/);
  assert.throws(() => {
    snapshot({ ...store, testBuild: null }, github);
  }, /Inconsistent test/);
  assert.throws(() => {
    snapshot({ ...store, liveVersion: '2.0.0' }, github);
  }, /Inconsistent live/);
  assert.throws(() => {
    snapshot(store, { ...github, object: { text: JSON.stringify({ id, version: '<!channel>' }) } });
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
  const changed = { ...data, stable: { ...data.stable, version: '1.0.1' } };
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
  assert.doesNotMatch(messages[0].text, /Test/);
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

test('the overview connects validation and comparisons to the Store build and shows open PRs', async () => {
  const { channel, request, edits } = channelWorkspace();
  const check = { id: 11, head_sha: data.test.commit, conclusion: 'success' };
  const validation = validationFor(data.test, check);
  await refresh({ ...data, validation }, channel, request, tabs);
  const overview = edits[0].content;
  assert.match(overview, /Collecting feedback on v1\.1\.0/);
  assert.match(overview, /\[Passed\].*actions\/runs\/11/);
  assert.match(overview, /compare\/v1\.0\.0\.\.\.v1\.1\.0/);
  assert.match(overview, /compare\/v1\.1\.0\.\.\.master/);
  assert.match(overview, /pull\/51\).*Robot vacuum.*Draft/);
  assert.match(overview, /pull\/45\).*Blinds.*Open/);
  assert.doesNotMatch(overview, /reviews|stars|<!channel>|Blinds \|/);

  assert.equal(validationFor(data.test, { ...check, head_sha: data.stable.commit }), null);
  const republished = snapshot({ ...store, testBuild: { ...store.testBuild, id: 22 } }, github);
  assert.equal(republished.test.commit, undefined);
  assert.equal(validationFor(republished.test, check), null);
  await refresh(republished, channel, request, tabs);
  assert.doesNotMatch(edits.at(-1).content, /Validate Homey App|compare\//);
});

test('test alerts show only this build, stable keeps the cumulative notes, and dates stay absolute', async () => {
  const { messages, request, channel } = workspace();
  const updated = { ...data, test: {
    ...data.test, notes: 'Fixed re-sharing.\n\nOlder improvements.', date: new Date().toISOString().slice(0, 10),
  } };
  await refresh({ ...data, test: null }, channel, request);
  await refresh(updated, channel, request);
  const [, notes, actions, footer] = messages[1].blocks;
  assert.equal(notes.text.text, 'Fixed re-sharing.');
  assert.match(actions.elements[1].url, /compare\/v1\.0\.0\.\.\.v1\.1\.0$/);
  assert.doesNotMatch(footer.elements[0].text, /Today/);
  await refresh({ ...updated, stable: updated.test, test: null }, channel, request);
  assert.equal(messages[2].blocks[1].text.text, updated.test.notes);
});

const reporter = { id: 123, type: 'User', login: 'example-user' };
const feedback = {
  ...opened,
  action: 'created',
  issue: { ...opened.issue, user: reporter },
  comment: { id: 99, user: reporter, author_association: 'NONE', body: 'It works! <!channel>\n```\nDevice diagnostics\n```' },
};

test('reporter feedback uses the issue thread, skips duplicates and recovers older issues', async () => {
  for (const existing of [true, false]) {
    const { channel, messages, request } = workspace();
    if (existing) {
      await announceGitHub('issues', opened, channel, request);
    }
    assert.equal(await announceGitHub('issue_comment', feedback, channel, request), 'posted');
    assert.equal(await announceGitHub('issue_comment', feedback, channel, request), 'already posted');
    assert.equal(messages.length, 2);
    const [parent, reply] = messages;
    assert.equal(reply.thread_ts, parent.ts);
    assert.equal(reply.reply_broadcast, false);
    assert.match(reply.blocks[0].text.text, /issues\/42#issuecomment-99/);
    assert.equal(reply.blocks[1].text.type, 'plain_text');
    assert.equal(reply.blocks[1].text.text, 'It works!');
    assert.doesNotMatch(JSON.stringify(reply), /Device diagnostics/);
    const next = { ...feedback, comment: { ...feedback.comment, id: 100 } };
    await announceGitHub('issue_comment', next, channel, request);
    assert.equal(messages[2].thread_ts, parent.ts);
  }
});

test('ignore PR comments, maintainers, bots, and replies from other GitHub users', async () => {
  const { issue, comment } = feedback;
  for (const change of [
    { issue: { ...issue, pull_request: {} } },
    { comment: { ...comment, author_association: 'MEMBER' } },
    { comment: { ...comment, author_association: 'COLLABORATOR' } },
    { comment: { ...comment, user: { ...reporter, type: 'Bot' } } },
    { comment: { ...comment, user: { ...reporter, id: 999 } } },
  ]) {
    assert.equal(await announceGitHub('issue_comment', { ...feedback, ...change }, 'channel', assert.fail), 'ignored');
  }
});

test('refresh seeds older PRs and only announces new open external PRs once in order', async () => {
  const { channel, messages, request } = workspace();
  await refresh(data, channel, request);
  assert.equal(messages.length, 1);

  const nodes = [
    { ...externalPull, number: 57, state: 'CLOSED' },
    { ...externalPull, number: 56, author: { __typename: 'Bot' } },
    { ...externalPull, number: 55, authorAssociation: 'OWNER' },
    { ...externalPull, number: 54, authorAssociation: 'MEMBER' },
    { ...externalPull, number: 53 },
    { ...externalPull, number: 52, isDraft: true },
    externalPull,
  ];
  const updated = snapshot(store, { ...github, recentPulls: { totalCount: nodes.length, nodes } });

  assert.equal(await refresh(updated, channel, request), 'updated');
  assert.equal(messages.length, 3);
  assert.match(messages[1].blocks[0].text.text, /pull\/52\|New pull request #52.*contributor/);
  assert.equal(messages[1].blocks[1].text.type, 'plain_text');
  assert.match(messages[2].blocks[0].text.text, /pull\/53\|New pull request #53/);

  await announceReplies([{ id: 810001, number: 3, author: 'Tester', preview: 'Hello' }], channel, request);
  assert.equal(await refresh(data, channel, request), 'unchanged');
  const reopened = { ...updated, recentPulls: [{ ...externalPull, number: 57 }] };
  assert.equal(await refresh(reopened, channel, request), 'unchanged');
  assert.equal(messages.length, 4);
  assert.equal(await lastReply(channel, request), 810001);
});

test('retry after a PR announcement and failed pin update does not repeat the message', async () => {
  const { channel, messages, request } = workspace();
  await refresh({ ...data, recentPulls: [] }, channel, request);

  await assert.rejects(refresh(data, channel, async (method, body) => {
    if (method === 'chat.update') {
      throw new Error('interrupted');
    }

    return await request(method, body);
  }), /interrupted/);

  assert.equal(messages.length, 2);
  assert.equal(await refresh(data, channel, request), 'updated');
  assert.equal(await refresh(data, channel, request), 'unchanged');
  assert.equal(messages.length, 2);
});

test('failed release alerts link to the attempt and ignore successes and unrelated workflows', async () => {
  const { channel, messages, request } = workspace();
  const run = {
    id: 999, run_attempt: 2, name: 'Publish Homey App', conclusion: 'failure', created_at: opened.issue.created_at,
  };
  const event = { action: 'completed', repository: opened.repository, workflow_run: run };
  await announceGitHub('workflow_run', event, channel, request);
  await announceGitHub('workflow_run', event, channel, request);
  assert.equal(messages.length, 1);
  assert.match(messages[0].blocks[0].text.text, /actions\/runs\/999\/attempts\/2\|Publish Homey App failed/);
  for (const change of [{ conclusion: 'success' }, { conclusion: 'cancelled' }, { name: 'Other workflow' }]) {
    const ignored = { ...event, workflow_run: { ...run, ...change } };
    assert.equal(await announceGitHub('workflow_run', ignored, channel, assert.fail), 'ignored');
  }
});

test('other external testers can follow up on an issue awaiting feedback', async () => {
  const { channel, request, messages } = workspace();
  const issue = { ...feedback.issue, labels: [{ name: 'awaiting feedback' }] };
  const comment = { ...feedback.comment, user: { ...reporter, id: 887 } };
  const event = { ...feedback, issue, comment };
  assert.equal(await announceGitHub('issue_comment', event, channel, request), 'posted');
  assert.equal(messages[1].thread_ts, messages[0].ts);
  const own = { ...comment, author_association: 'MEMBER' };
  assert.equal(await announceGitHub('issue_comment', { ...event, comment: own }, channel, assert.fail), 'ignored');
});

test('retry after an interrupted thread post reuses the parent and checks later pages for duplicates', async () => {
  const { channel, request, messages } = workspace();
  await assert.rejects(announceGitHub('issue_comment', feedback, channel, async (method, body) => {
    if (method === 'chat.postMessage' && body.thread_ts) {
      throw new Error('interrupted');
    }
    return await request(method, body);
  }), /interrupted/);
  assert.equal(messages.length, 1);
  assert.equal(await announceGitHub('issue_comment', feedback, channel, request), 'posted');
  const result = await announceGitHub('issue_comment', feedback, channel, async (method, body) => {
    if (method === 'conversations.replies' && !body.cursor) {
      assert.equal(body.ts, messages[0].ts);
      return { messages: [messages[0]], has_more: true, response_metadata: { next_cursor: 'more' } };
    }
    return await request(method, body);
  });
  assert.equal(result, 'already posted');
  assert.equal(messages.length, 2);
});

test('the previous full dashboard migrates without repeating releases or losing the Community cursor', async () => {
  const { channel, request, messages, pins } = channelWorkspace();
  const previous = {
    ts: 'original',
    bot_id: 'bot',
    blocks: [
      { type: 'table', block_id: `matter-bridge.dashboard.1.2.${'a'.repeat(64)}.post-810001.uuid` },
      { type: 'context', block_id: 'matter-bridge.tabs.old.old.old' },
      { type: 'table' },
    ],
  };
  messages.push(previous);
  pins.add(previous.ts);
  assert.equal(await refresh(data, channel, request, tabs), 'updated');
  assert.equal(await refresh(data, channel, request, tabs), 'unchanged');
  assert.equal(await lastReply(channel, request), 810001);
  assert.equal(messages.length, 1);
  assert.deepEqual([...pins], ['original']);
  assert.equal(previous.blocks.length, 2);
});

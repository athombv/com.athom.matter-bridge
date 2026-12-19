import assert from 'node:assert/strict';
import test from 'node:test';

import { announceIssue, refresh } from '../scripts/slack-dashboard.mjs';

const issue = {
  number: 42,
  title: '<!channel> **Lighting**',
  createdAt: '2026-03-01T10:00:00Z',
  comments: { totalCount: 3 },
};
const data = { totalCount: 1, nodes: [issue] };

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
  const issues = { totalCount: 2, nodes: [issue, older] };
  assert.equal(await refresh(issues, channel, request), 'created and pinned');
  assert.equal(await refresh(issues, channel, request), 'unchanged');
  assert.equal(messages.length, 1);
  const [pin] = messages;
  assert.ok(pins.has(pin.ts));
  assert.equal(pin.username, 'Matter Bridge');
  assert.match(pin.icon_url, /matter-bridge\.png$/);
  assert.equal(pin.blocks.length, 2);
  const [summary, table] = pin.blocks;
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
    blocks: [{ type: 'table', block_id: 'matter-bridge.dashboard.1.2.old.post-123.uuid' }],
  };
  messages.push(pin);
  pins.add(pin.ts);
  assert.equal(await refresh(data, channel, request), 'updated');
  assert.match(pin.text, /1 open issue$/);
  const edited = { ...issue, title: 'Updated title', comments: { totalCount: 4 } };
  assert.equal(await refresh({ ...data, nodes: [edited] }, channel, request), 'updated');
  assert.equal(pin.blocks[1].rows[1][1].text, edited.title);
  assert.equal(pin.blocks[1].rows[1][3].text, '4');
  assert.equal(await refresh({ totalCount: 0, nodes: [] }, channel, request), 'updated');
  assert.equal(pin.blocks.length, 1);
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
  await refresh({ totalCount: 60, nodes }, channel, request);
  const [summary, table] = messages[0].blocks;
  assert.match(summary.text.text, /60 open issues.*newest 50/);
  assert.equal(table.rows.length, 51);
  assert.equal(table.rows[1][1].text.length, 120);
});

test('incomplete issue lists fail before accessing Slack', async () => {
  await assert.rejects(refresh({ totalCount: 12, nodes: [] }, 'channel', assert.fail), /Incomplete/);
  await assert.rejects(refresh({ totalCount: 1, nodes: [{ ...issue, number: '1' }] }, 'channel', assert.fail), /Invalid/);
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

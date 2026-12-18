import assert from 'node:assert/strict';
import test from 'node:test';

import { snapshot } from '../scripts/dashboard-data.mjs';
import { refresh } from '../scripts/slack-dashboard.mjs';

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

test('first refresh pins one snapshot, keeps notes plain and leaves unchanged pins alone', async () => {
  const { messages, pins, channel, request } = workspace();
  assert.equal(await refresh(data, channel, request), 'created and pinned');
  assert.equal(await refresh(data, channel, request), 'unchanged');
  assert.equal(messages.length, 1);
  assert.ok(pins.has(messages[0].ts));

  const notes = messages[0].blocks.find((block) => {
    return block.text?.text === store.testBuild.changelog.en;
  });
  assert.equal(notes.text.type, 'plain_text');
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
  assert.match(messages[1].text, /v1\.1\.0 is available on Test/);

  const promoted = { ...data, stable: data.test, test: null };
  await refresh(promoted, channel, request);
  await refresh(promoted, channel, request);
  assert.equal(messages.length, 3);
  assert.match(messages[2].text, /v1\.1\.0 is available on Stable/);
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

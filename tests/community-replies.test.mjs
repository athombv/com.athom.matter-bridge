import assert from 'node:assert/strict';
import test from 'node:test';

import { readReplies } from '../scripts/community-replies.mjs';
import { announceReplies, lastReply } from '../scripts/slack-dashboard.mjs';

function reply(id, number, fields = {}) {
  return {
    id,
    topic_id: 163644,
    post_number: number,
    post_type: 1,
    hidden: false,
    username: 'ForumUser',
    raw: 'A **new** reply',
    ...fields,
  };
}

function forum(posts) {
  return async (url) => {
    assert.equal(url.origin, 'https://community.homey.app');

    if (url.pathname === '/t/163644.json') {
      const stream = posts.map((post) => {
        return post.id;
      });

      return { id: 163644, post_stream: { stream } };
    }

    assert.equal(url.pathname, '/t/163644/posts.json');
    assert.equal(url.searchParams.get('include_raw'), 'true');
    const ids = url.searchParams.getAll('post_ids[]').map(Number);
    assert.ok(ids.length <= 20);
    const selected = posts.filter((post) => {
      return ids.includes(post.id);
    });

    return { post_stream: { posts: selected } };
  };
}

test('reads public replies in order, ignoring edits, system posts and removed content', async () => {
  const posts = [
    reply(100, 1),
    reply(101, 2, { raw: 'Edited earlier reply' }),
    reply(107, 8),
    reply(102, 3, { hidden: true }),
    reply(103, 4, { deleted_at: 'yesterday' }),
    reply(104, 5, { user_deleted: true }),
    reply(105, 6, { post_type: 2 }),
    reply(106, 7),
  ];
  const replies = await readReplies(101, forum(posts));
  assert.deepEqual(replies, [
    { id: 106, number: 7, author: 'ForumUser', preview: 'A new reply' },
    { id: 107, number: 8, author: 'ForumUser', preview: 'A new reply' },
  ]);
  assert.deepEqual(await readReplies(107, forum(posts)), []);
});

test('previews omit quotes, code, images and link targets and respect the character limit', async () => {
  const raw = [
    '[quote="Another user"]', 'quoted', '[/quote]',
    '> quoted', '```json', 'device export', '```',
    '![photo](upload://abc.jpg)', '[Thermostat](https://example.org) works.',
    '🙂'.repeat(300),
  ].join('\n');
  const [post] = await readReplies(100, forum([reply(101, 3, { raw })]));
  assert.match(post.preview, /^Thermostat works\. 🙂+…$/u);
  assert.equal(Array.from(post.preview).length, 240);
});

test('skips an entire system page and catches up on the next batch without gaps', async () => {
  const posts = Array.from({ length: 41 }, (_, index) => {
    return reply(101 + index, index + 2, { post_type: index < 20 ? 3 : 1 });
  });
  const first = await readReplies(100, forum(posts));
  assert.equal(first.length, 20);
  assert.equal(first[0].id, 121);
  const remaining = await readReplies(first.at(-1).id, forum(posts));
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, 141);
});

test('an incomplete page cannot advance past a missing reply or publish another topic', async () => {
  await assert.rejects(readReplies(100, forum([reply(101, 2, { topic_id: 2 })])), /Incomplete/);
  await assert.rejects(readReplies(100, async (url) => {
    if (url.pathname.endsWith('/posts.json')) {
      return { post_stream: { posts: [reply(102, 3)] } };
    }

    return { id: 163644, post_stream: { stream: [101, 102] } };
  }), /Incomplete/);
});

test('Slack resumes after an interrupted batch and uses only plain text for user content', async () => {
  const messages = [];
  const pin = {
    ts: '0',
    bot_id: 'our-bot',
    text: 'Matter Bridge',
    blocks: [{ type: 'table', block_id: `matter-bridge.dashboard.1.2.${'a'.repeat(64)}.legacy` }],
  };
  let interrupted = false;

  async function request(method, body) {
    if (method === 'auth.test') {
      return { bot_id: 'our-bot' };
    }

    if (method === 'pins.list') {
      return { items: [{ message: pin }] };
    }

    if (method === 'chat.update') {
      assert.equal(body.ts, pin.ts);
      pin.blocks = body.blocks;
      return { channel: body.channel, ts: pin.ts };
    }

    if (method === 'conversations.history') {
      return { messages };
    }

    assert.equal(method, 'chat.postMessage');

    if (messages.length === 1 && !interrupted) {
      interrupted = true;
      throw new Error('interrupted');
    }

    const ts = String(messages.length + 1);
    messages.unshift({ ...body, bot_id: 'our-bot', ts });
    return { channel: body.channel, ts };
  }

  const initial = await lastReply('channel', request);
  const posts = [
    reply(initial, 2),
    reply(initial + 1, 3, { username: '<!here>', raw: '@channel Hello' }),
    reply(initial + 2, 4, { raw: '![img](upload://photo.jpg)' }),
  ];
  const pending = await readReplies(initial, forum(posts));
  await assert.rejects(announceReplies(pending, 'channel', request), /interrupted/);
  const [message] = messages;
  const heading = message.blocks[0].elements[0].elements;
  assert.equal(heading[1].type, 'text');
  assert.equal(heading[1].text, '<!here>');
  assert.equal(heading[3].url, 'https://community.homey.app/t/163644/3');
  assert.equal(message.blocks[1].text.type, 'plain_text');
  assert.equal(message.blocks[1].text.text, '@channel Hello');
  assert.doesNotMatch(message.text, /@channel|<!here>/);
  assert.equal(message.unfurl_links, false);

  const after = await lastReply('channel', request);
  assert.equal(after, initial + 1);
  const retry = await readReplies(after, forum(posts));
  assert.equal(retry.length, 1);
  await announceReplies(retry, 'channel', request);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].blocks.length, 1);
  assert.equal(await lastReply('channel', request), initial + 2);
});

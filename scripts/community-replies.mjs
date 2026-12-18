import { readFileSync } from 'node:fs';

export const topicId = 163644;
export const community = `https://community.homey.app/t/${topicId}`;

if (import.meta.main) {
  const after = Number(readFileSync(0, 'utf8').trim());
  const replies = await readReplies(after);

  console.log(JSON.stringify(replies));
}

export async function readReplies(after, read = readPublicJson) {
  if (!Number.isSafeInteger(after) || after < 1) {
    throw new Error('Invalid Community post ID.');
  }

  // The topic has a full stream of IDs but only one page of post bodies.
  const data = await read(new URL(`${community}.json`));
  const stream = data.post_stream?.stream;

  if (data.id !== topicId || !Array.isArray(stream) || !stream.every(Number.isSafeInteger)) {
    throw new Error('Unexpected Community topic.');
  }

  const pending = stream.filter((id) => {
    return id > after;
  }).sort((a, b) => {
    return a - b;
  });

  // Process one batch of replies per run. A page of only system posts must
  // never prevent us from reaching the next public reply.
  for (let offset = 0; offset < pending.length; offset += 20) {
    const replies = await readPage(pending.slice(offset, offset + 20), read);

    if (replies.length) {
      return replies;
    }
  }

  return [];
}

async function readPage(ids, read) {
  const url = new URL(`${community}/posts.json`);
  url.searchParams.set('include_raw', 'true');

  for (const id of ids) {
    url.searchParams.append('post_ids[]', id);
  }

  const page = await read(url);
  const posts = page.post_stream.posts;
  const replies = [];

  for (const id of ids) {
    const post = posts.find((item) => {
      return item.id === id;
    });

    if (post?.topic_id !== topicId || !Number.isSafeInteger(post.post_number)) {
      throw new Error('Incomplete Community page.');
    }

    const isReply = post.post_number > 1 && post.post_type === 1;
    const visible = post.hidden === false && !post.user_deleted && !post.deleted_at;

    if (!isReply || !visible) {
      continue;
    }

    if (typeof post.username !== 'string' || typeof post.raw !== 'string') {
      throw new Error('Missing public reply data.');
    }

    replies.push({
      id,
      number: post.post_number,
      author: post.username,
      preview: preview(post.raw),
    });
  }

  return replies;
}

function preview(raw) {
  // Skip quoted posts, fenced logs and attachments. Never render forum HTML in Slack.
  const prose = [];
  let quotes = 0;
  let fence;

  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();

    if (fence) {
      if (text.startsWith(fence)) {
        fence = undefined;
      }
      continue;
    }

    if (text.startsWith('```') || text.startsWith('~~~')) {
      fence = text.slice(0, 3);
      continue;
    }

    if (/^\[quote[=\]]/i.test(text)) {
      quotes++;
    }

    if (quotes) {
      if (/\[\/quote\]/i.test(text)) {
        quotes--;
      }
      continue;
    }

    if (!text || text.startsWith('>') || text.startsWith('<') || text.includes('upload://')) {
      continue;
    }

    const clean = text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/gi, '')
      .replace(/<[^>]*>/g, '')
      .replace(/\*\*|`/g, '')
      .trim();

    if (clean) {
      prose.push(clean);
    }
  }

  const excerpt = Array.from(prose.join(' ').replace(/\s+/g, ' ').trim());

  if (excerpt.length > 240) {
    return `${excerpt.slice(0, 239).join('').trimEnd()}…`;
  }

  return excerpt.join('');
}

async function readPublicJson(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });

  if (!response.ok) {
    throw new Error(`Community request failed with HTTP ${response.status}.`);
  }

  return await response.json();
}

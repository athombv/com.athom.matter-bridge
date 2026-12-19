export function replyPreview(raw) {
  // Skip quoted posts, fenced logs and attachments. Never render user HTML in Slack.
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

    if (!text || text.startsWith('>') || text.includes('upload://')) {
      continue;
    }

    const clean = text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]*>/g, '')
      .replace(/https?:\/\/\S+/gi, '')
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

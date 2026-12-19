import { repo } from './slack-channel.mjs';
import { replyPreview } from './reply-preview.mjs';

const releaseWorkflows = new Set([
  'Update Homey App Version',
  'Publish Homey App',
  'Sync GitHub release with Homey',
]);

// Only external contributors should trigger PR and reporter alerts.
function external(item) {
  const internal = ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(item.author_association);
  return item.user?.type === 'User' && !!item.author_association && !internal;
}

export function pullAlert(pull) {
  const { number, title, createdAt, author, authorAssociation } = pull;
  const user = { login: author?.login, type: author?.__typename };

  if (pull.state !== 'OPEN' || !external({ user, author_association: authorAssociation })) {
    return null;
  }

  return opening({ number, title, user, created_at: createdAt }, 'pull', 'New pull request');
}

export function githubAlert(name, event) {
  if (event.repository?.full_name !== 'athombv/com.athom.matter-bridge') {
    throw new Error('Expected the upstream repository.');
  }

  if (name === 'workflow_run') {
    return failureAlert(event);
  }

  const { issue, comment } = event;
  if (name === 'issues' && event.action === 'opened' && !issue?.pull_request) {
    return opening(issue, 'issue', 'New issue');
  }

  if (name !== 'issue_comment' || event.action !== 'created') {
    throw new Error('Unexpected GitHub event.');
  }

  if (issue.pull_request || !external(comment)) {
    return null;
  }

  // Several testers can be following up on the same device report.
  const reporter = Number.isSafeInteger(issue.user?.id) && issue.user.id === comment.user.id;
  const awaitingFeedback = issue.labels?.some((label) => {
    return label.name.toLowerCase() === 'awaiting feedback';
  });
  if (!reporter && !awaitingFeedback) {
    return null;
  }

  if (!Number.isSafeInteger(comment.id) || comment.id < 1 || typeof comment.body !== 'string') {
    throw new Error('Invalid issue comment.');
  }

  const alert = opening(issue, 'issue', 'Issue');
  const url = `${repo}/issues/${issue.number}#issuecomment-${comment.id}`;
  const preview = replyPreview(comment.body);
  const title = `New feedback on #${issue.number}`;
  const blocks = [heading(`💬 *<${url}|${title}>*`)];
  if (preview) {
    blocks.push(plain(preview));
  }

  alert.reply = {
    key: `matter-bridge.issue-comment.${issue.number}.${comment.id}.`,
    payload: { text: title, blocks, reply_broadcast: false },
  };
  return alert;
}

function opening(item, kind, label) {
  if (!Number.isSafeInteger(item?.number) || item.number < 1 || typeof item.title !== 'string' || !item.title.trim()) {
    throw new Error(`Invalid ${kind} details.`);
  }

  const pull = kind === 'pull';
  const path = pull ? 'pull' : 'issues';
  const icon = pull ? '🔀' : '🟢';
  const title = `${label} #${item.number}`;
  const url = `${repo}/${path}/${item.number}`;
  const author = item.user?.login;
  const byline = /^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(author ?? '') ? `   ·   ${author}` : '';

  return {
    key: `matter-bridge.${kind}.${item.number}.`,
    oldest: historyStart(item.created_at),
    payload: {
      text: `Matter Bridge · ${title}`,
      blocks: [heading(`${icon} *<${url}|${title}>*${byline}`), plain(item.title.trim().slice(0, 512))],
    },
  };
}

function failureAlert(event) {
  const run = event.workflow_run;
  if (event.action !== 'completed' || run.conclusion !== 'failure' || !releaseWorkflows.has(run.name)) {
    return null;
  }

  if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
    throw new Error('Invalid release workflow run.');
  }

  const url = `${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`;
  const title = `${run.name} failed`;
  return {
    key: `matter-bridge.failure.${run.id}.${run.run_attempt}.`,
    oldest: historyStart(run.created_at),
    payload: { text: title, blocks: [heading(`🔴 *<${url}|${title}>*`)] },
  };
}

function historyStart(date) {
  const created = Date.parse(date);
  if (!Number.isFinite(created)) {
    throw new Error('Invalid GitHub creation date.');
  }
  return Math.floor(created / 1000) - 60;
}

function heading(text) {
  return { type: 'section', text: { type: 'mrkdwn', text, verbatim: true } };
}

function plain(text) {
  return { type: 'section', text: { type: 'plain_text', text, emoji: false } };
}

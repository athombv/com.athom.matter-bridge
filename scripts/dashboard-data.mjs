import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const app = 'com.athom.matter-bridge';
const store = `https://apps-api.athom.com/api/v1/app/${app}`;

// The Store keeps the same build on Test throughout certification.
const certificationStates = new Map([
  ['in_review', 'in review'],
  ['reviewed_approved', 'approved'],
  ['reviewed_rejected', 'rejected'],
]);

if (import.meta.main) {
  const [data, github] = await Promise.all([readStore(), readRepository()]);
  const result = snapshot(data, github);
  const release = result.test ?? result.stable;

  if (release.commit) {
    // A CI outage must not suppress a Store announcement.
    try {
      const path = `repos/athombv/${app}/actions/workflows/homey-app-validate.yml/runs`;
      const { stdout } = await run('gh', ['api', `${path}?event=push&head_sha=${release.commit}&per_page=1`], { timeout: 20000 });
      const [check] = JSON.parse(stdout).workflow_runs;
      result.validation = validationFor(release, check);
    } catch {
      console.warn('::warning::Could not read validation for the published build.');
    }
  }

  console.log(JSON.stringify(result));
}

async function readStore() {
  const response = await fetch(store, { redirect: 'error', signal: AbortSignal.timeout(20000) });

  if (!response.ok) {
    throw new Error(`Store request failed with HTTP ${response.status}.`);
  }

  return await response.json();
}

async function readRepository() {
  const query = `{
    repository(owner: "athombv", name: "${app}") {
      issues(first: 50, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
        totalCount
        nodes {
          number title createdAt
          comments(last: 1) { nodes { createdAt } }
          labels(first: 50) { nodes { name } }
        }
      }
      pullRequests(first: 10, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
        totalCount
        nodes { number title isDraft }
      }
      recentPulls: pullRequests(first: 50, orderBy: {field: CREATED_AT, direction: DESC}) {
        totalCount
        nodes { number title isDraft state createdAt authorAssociation author { __typename login } }
      }
      releases(first: 50, orderBy: {field: CREATED_AT, direction: DESC}) {
        nodes { tagName tagCommit { oid } description isDraft isPrerelease }
      }
      object(expression: "master:app.json") { ... on Blob { text } }
    }
  }`;
  const { stdout } = await run('gh', ['api', 'graphql', '-f', `query=${query}`], { timeout: 20000 });

  return JSON.parse(stdout).data.repository;
}

export function snapshot(data, github) {
  const manifest = JSON.parse(github.object.text);

  if (data.id !== app || manifest.id !== app) {
    throw new Error('Unexpected app identity.');
  }

  // Label changes also move GitHub's updatedAt. Use the actual discussion instead.
  const issues = {
    totalCount: github.issues.totalCount,
    nodes: github.issues.nodes.map(({ number, title, createdAt, comments, labels }) => {
      const activity = comments.nodes[0]?.createdAt ?? createdAt;
      return { number, title, activity, labels: labels.nodes };
    }),
  };
  validateList(issues, 50, 'issue');
  issues.nodes.sort((a, b) => {
    return Date.parse(b.activity) - Date.parse(a.activity);
  });
  validateList(github.pullRequests, 10, 'pull request');
  validateList(github.recentPulls, 50, 'pull request');

  // Include closed PRs so a later reopen cannot look like a new contribution.
  const recentPulls = github.recentPulls.nodes.toSorted((a, b) => {
    return a.number - b.number;
  });

  const releases = github.releases.nodes.filter((release) => {
    return !release.isDraft && /^v\d+\.\d+\.\d+$/.test(release.tagName) && /^[a-f0-9]{40}$/.test(release.tagCommit?.oid);
  });

  return {
    stable: build(data.liveBuild, 'live', data.liveVersion, releases),
    test: data.testBuild == null && !data.testVersion ? null : build(data.testBuild, 'test', data.testVersion, releases),
    master: version(manifest.version),
    issues,
    pulls: github.pullRequests,
    recentPulls,
  };
}

function validateList({ totalCount, nodes }, limit, kind) {
  if (!Number.isSafeInteger(totalCount) || totalCount < 0 || nodes?.length !== Math.min(totalCount, limit)) {
    throw new Error(`Incomplete ${kind} list.`);
  }

  for (const item of nodes) {
    if (!Number.isSafeInteger(item.number) || item.number < 1 || typeof item.title !== 'string' || !item.title.trim()) {
      throw new Error(`Invalid ${kind}.`);
    }

    if (kind === 'issue' && (!Number.isFinite(Date.parse(item.activity)) || !Array.isArray(item.labels))) {
      throw new Error('Incomplete issue details.');
    }
    if (kind === 'pull request' && typeof item.isDraft !== 'boolean') {
      throw new Error('Incomplete pull request details.');
    }
  }
}

function build(value, channel, expectedVersion, releases) {
  const certification = channel === 'test' ? certificationStates.get(value?.state) : undefined;
  const onChannel = value?.state === channel || certification !== undefined;

  if (!onChannel || value.version !== expectedVersion) {
    throw new Error(`Inconsistent ${channel} Store build.`);
  }

  if (!Number.isSafeInteger(value.id) || value.id < 1) {
    throw new Error(`Invalid ${channel} build number.`);
  }

  const date = new Date(value.stateChangedAt).toISOString().slice(0, 10);
  const notes = value.changelog?.en?.trim() || 'No release notes available.';
  const result = { id: value.id, version: version(value.version), date, notes };

  if (certification) {
    result.certification = certification;
  }

  // A version string alone cannot identify the uploaded commit.
  const current = releases.find((release) => {
    return release.tagName === `v${value.version}` && release.description?.split(/\r?\n/).includes(`Homey build ${value.id}`);
  });
  if (!current) {
    return result;
  }

  result.commit = current.tagCommit.oid;
  let previousId = 0;
  for (const release of releases) {
    if (channel === 'live' && release.isPrerelease) {
      continue;
    }

    const id = Number(release.description?.match(/^Homey build (\d+)$/m)?.[1]);
    if (id > previousId && id < value.id) {
      previousId = id;
      result.previousTag = release.tagName;
    }
  }

  return result;
}

export function validationFor(release, check) {
  if (!release.commit || check?.head_sha !== release.commit || !Number.isSafeInteger(check.id) || check.id < 1) {
    return null;
  }

  const conclusion = check.conclusion ?? check.status;
  const status = {
    success: 'Passed', failure: 'Failed', cancelled: 'Cancelled', timed_out: 'Timed out',
    queued: 'Queued', in_progress: 'Running', skipped: 'Skipped',
  }[conclusion];
  return { id: check.id, status: status ?? 'Unknown' };
}

function version(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) {
    throw new Error('Invalid app version.');
  }

  return value;
}

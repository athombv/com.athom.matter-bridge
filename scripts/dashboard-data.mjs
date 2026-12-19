import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const app = 'com.athom.matter-bridge';
const store = `https://apps-api.athom.com/api/v1/app/${app}`;

if (import.meta.main) {
  const [data, reviews, github] = await Promise.all([
    readStore(store),
    readStore(`${store}/review`),
    readRepository(),
  ]);

  console.log(JSON.stringify(snapshot(data, reviews, github)));
}

async function readStore(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });

  if (!response.ok) {
    throw new Error(`Store request failed with HTTP ${response.status}.`);
  }

  return await response.json();
}

async function readRepository() {
  const query = `{
    repository(owner: "athombv", name: "${app}") {
      issues(first: 50, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
        totalCount
        nodes { number title createdAt comments { totalCount } }
      }
      pullRequests(states: OPEN) { totalCount }
      stargazerCount
      object(expression: "master:app.json") { ... on Blob { text } }
    }
  }`;
  const { stdout } = await run('gh', ['api', 'graphql', '-f', `query=${query}`], { timeout: 20000 });

  return JSON.parse(stdout).data.repository;
}

export function snapshot(data, reviews, github) {
  const manifest = JSON.parse(github.object.text);

  if (data.id !== app || manifest.id !== app) {
    throw new Error('Unexpected app identity.');
  }

  if (!Array.isArray(reviews)) {
    throw new Error('Missing Store reviews.');
  }

  const counts = [github.issues.totalCount, github.pullRequests.totalCount, github.stargazerCount];

  if (!counts.every(Number.isSafeInteger)) {
    throw new Error('Missing GitHub statistics.');
  }

  return {
    stable: build(data.liveBuild, 'live', data.liveVersion),
    test: data.testBuild == null && !data.testVersion ? null : build(data.testBuild, 'test', data.testVersion),
    master: version(manifest.version),
    issues: github.issues,
    pulls: github.pullRequests.totalCount,
    stars: github.stargazerCount,
    reviews: reviews.length,
    rating: Number.isFinite(data.rating) ? data.rating.toFixed(1) : null,
  };
}

function build(value, state, expectedVersion) {
  if (value?.state !== state || value.version !== expectedVersion) {
    throw new Error(`Inconsistent ${state} Store build.`);
  }

  if (!Number.isSafeInteger(value.id) || value.id < 1) {
    throw new Error(`Invalid ${state} build number.`);
  }

  const date = new Date(value.stateChangedAt).toISOString().slice(0, 10);
  const notes = value.changelog?.en?.trim() || 'No release notes available.';

  return { id: value.id, version: version(value.version), date, notes };
}

function version(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) {
    throw new Error('Invalid app version.');
  }

  return value;
}

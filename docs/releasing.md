# Releasing Matter Bridge

## Prepare the candidate

1. Check both Homey App Store channels. Record the current test and stable versions
   so you know which upgrades to exercise and which channel should stay unchanged.
2. Set the app version in `.homeycompose/app.json` and add a user-facing entry
   for that version in `.homeychangelog.json`. Run `homey app build` and review
   the generated `app.json` alongside the source manifest.
3. Record the candidate commit. Run the checks below against that revision
   from a clean checkout. The SHS runner packages local edits and untracked
   source files by default.

The manual [version workflow](../.github/workflows/homey-app-version.yml)
bumps the version and pushes the preparation commit. Skip it if the version
has already been set. Tags and GitHub releases follow Store publication.

## Verify the candidate

Follow the [runtime requirements](../README.md#runtime-and-tests) and
[SHS prerequisites](integration-testing.md#requirements-and-first-run).
Leave `MAPPING_CASE` unset for all release checks.

| Check | How to run it |
| --- | --- |
| App and protocol tests | Run `npm ci` and `npm test` on Node.js 22. |
| Packaging | Run `homey app build` and `homey app validate --level verified`. Check that the build excludes tests, scripts, docs, local output and `AGENTS.md`. |
| Mapping coverage | Run `npm run test:mappings:report` and `npm run test:mappings:mutations`. Check that every seeded defect was detected. |
| Installed app | Run every scenario in the [SHS workflow](../.github/workflows/integration.yml) on the candidate. Locally, use `npm run test:integration -- --scenario NAME` for each one. The default runs only smoke. |
| Homey OS comparison | With access to the pinned backend, run the [combined verification](integration-testing.md#combined-compatibility-report) using Node.js 24 for the backend. Record any other revision as exploratory. |

`npm run verify` includes the mapping report, backend comparison and the
`mappings` and `roundtrip` SHS scenarios. Reuse those results for the same
candidate. Run the remaining checks separately, including `upgrade` and
`home-assistant`. Record unavailable checks and any cleanup failures.

Check the [baseline commit packaged by the runner](../scripts/integration/run.mjs)
and the [upgrade assertions](../tests/integration/upgrade.test.mjs) before describing
the upgrade path tested. For pairing changes, check both an existing pairing and
a bridge that has never been paired.

## Publish and verify the requested channel

1. Upload the tested candidate once. The [publish workflow](../.github/workflows/homey-app-publish.yml)
   requires the repository's `HOMEY_PAT` secret. For a local upload, check the
   version and changelog and make sure any ignored `env.json` contains only
   values intended for publication. The CLI submits those values with the build.
   Run `homey app publish` and **answer No to the version bump**. The
   [interactive prompt defaults to Yes](https://github.com/athombv/node-homey/blob/v4.4.4/lib/App.js#L1471-L1494).
   Record the build ID alongside the full upload commit SHA (`git rev-parse HEAD`).
   Verify the version and changelog in Homey Developer Tools before selecting
   the requested channel.
2. Confirm the build is available on that channel in the App Store. After a
   test release, verify that stable still points to the previous stable build.
3. For an authorized live check, record the pairing, selected devices, controller
   entities and existing unavailable states before updating. Install the Store
   build in place. Avoid `--clean`, removing the bridge or pairing it again.
4. Confirm the installed version and channel. Compare the same devices and
   entities by identity, check for duplicates or new unavailable states, and
   confirm fresh reports after startup. Use the [physical checks](../tests/mappings/PHYSICAL-CHECKS.md)
   for authorized device commands. For multi-admin changes, repeat the checks
   with both controllers after restarting the bridge.
5. Compare unexpected behavior with [known controller issues](../tests/mappings/CONTROLLER-ISSUES.md).
   Record which platforms and device families were exercised before deciding
   whether to promote the tested build to stable.

For an authorized announcement, use `homeyCommunityTopicId` in the manifest
to find the official topic. Keep setup instructions in the first post and
testing requests in the second. Label features available only on the test
channel and verify the public links after editing.

## Sync GitHub releases

After confirming the Store channel, run [Sync GitHub release with Homey](../.github/workflows/github-release.yml)
from `master`. Choose `test` or `stable`, enter the build number and the full
SHA recorded at upload, and leave **Publish on GitHub** unchecked for a preview.
The [public Store API](https://apps-api.athom.com/api/v1/app/com.athom.matter-bridge)
identifies the build and changelog but does not provide a Git SHA. Multiple
commits can share the same app version. Use the upload record, even if the
current branch still reports the same version.

Review the summary. When authorized to publish on GitHub, repeat with the
same inputs and **Publish on GitHub** checked. Verify the [releases page](https://github.com/athombv/com.athom.matter-bridge/releases)
and the commit behind the tag.

- **Test** creates `vX.Y.Z` as a prerelease. Latest stays on stable.
- **Stable** promotes the same build and tag to Latest. It can also create a
  release for a live build that never had a GitHub prerelease.
- Keep the `Homey build N` line in the release notes when editing them. The
  workflow checks it before promotion. It refuses to move an existing tag,
  downgrade a stable release or republish a superseded Store build.

Publishing on GitHub also requests an immediate [Slack dashboard refresh](../.github/workflows/slack-dashboard.yml).
Previews skip this step. The dashboard announces each new Store build once per
channel and still checks the Store twice an hour. If the refresh fails, rerun
the Slack workflow. The release workflow never uploads an app or switches Store channels.

## Maintain the Slack dashboard

The [Slack workflow](../.github/workflows/slack-dashboard.yml) updates a single pin
and two existing canvases. Manage the issue labels and pull requests on GitHub.
Manual edits to generated canvas content can be overwritten on the next change.
In each canvas tab’s **Canvas options**, select **Don’t post canvas updates to
channel** to avoid duplicate notices. **Open by default for everyone** on Overview
is independent of this setting.

- Put the changes specific to a new test build in the first paragraph of its
  English Store changelog. Slack uses that paragraph for test announcements.
  Stable announcements and Overview use the complete changelog.
- Overview keeps the test build visible during review and after approval or
  rejection. **Updated** shows the last Store state change. Withdrawing a
  submission returns the build to testing. None of these transitions repeats
  the test announcement. Promotion to stable gets its own announcement.
- Overview shows validation only when the GitHub release tag and Homey build
  number match the Store and the workflow ran on that exact commit. This covers
  the **Validate Homey App** workflow. Controller testing is a separate check.
- The Issues canvas groups the 50 most recently updated open issues. Last activity
  uses the newest comment or the opening date, so applying a label does not
  count as feedback. Use one status per issue. Unmatched issues appear first
  under **Untriaged**. When labels overlap, the first match below wins.

| GitHub label | When to use it |
| --- | --- |
| `needs investigation` | Reproduce the report or decide how the feature should work. |
| `in progress` | Someone is working on the change. |
| `awaiting feedback` | A tester needs to confirm behavior or provide details. |
| `fixed in test` | The fix is available on the test channel and awaits stable. |
| `enhancement` | A feature request has no active work yet. |

New issues and failed version, publish or release runs get a channel message.
The dashboard also checks the 50 newest pull requests on each refresh. It
announces new external PRs that are still open, skipping existing PRs on the
first refresh. PR validation requests and pushes to master trigger a refresh.
The twice-hourly schedule picks up other changes, including edits and closures.
Slack reads PR metadata from GitHub and runs only the dashboard code on master.

External issue authors’ replies go to the corresponding
thread. On issues marked `awaiting feedback`, other external testers can reply
too. The first qualifying reply to an older issue creates a parent if needed.
Member, collaborator, bot and PR comments do not generate alerts. Community
replies continue to be checked hourly.

Run `node --test tests/slack-dashboard.test.mjs tests/community-replies.test.mjs`
for simulated Slack requests. With the GitHub CLI signed in,
`node scripts/dashboard-data.mjs` reads current public data without writing to Slack.

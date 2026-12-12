# Releasing

This project uses [Changesets](https://github.com/changesets/changesets) for
versioning, and the org-wide [`paritytech/npm_publish_automation`](https://github.com/paritytech/npm_publish_automation)
for the actual `npm publish`. The package is **never** published from a personal
account or directly from this repo's CI — the publish always runs in the
automation repo's `publish.yml`, which authenticates to npm with
[trusted publishing](https://github.com/paritytech/npm_publish_automation#3-how-the-publish-authenticates-npm-trusted-publishing)
instead of a stored token. This gives us a single, auditable publishing path for
all Parity packages.

## Adding a changeset

Before merging a PR that should result in a version bump, add a changeset:

```sh
bun changeset
```

Follow the prompts to pick the bump type (`patch`/`minor`/`major`) and describe
the change. Commit the generated `.changeset/*.md` file with your PR.

## How a release happens

Two workflows drive it:

1. **`.github/workflows/release.yml`** runs on every push to `main`. Via
   [`changesets/action`](https://github.com/changesets/action) it:
   - opens (or updates) a **"chore: version packages"** PR that consumes the
     pending changesets, bumps `package.json` and updates `CHANGELOG.md`;
   - once that PR is merged and no changesets remain, creates a **GitHub
     Release** for the new `vX.Y.Z` tag and dispatches `npm-release.yml`.

2. **`.github/workflows/npm-release.yml`** is dispatched by `release.yml` from
   `main`, right after it tags `main`'s HEAD (its `on: release` trigger only
   fires for releases created by hand). It refuses to run unless the checkout is
   the tagged commit, then builds,
   `npm pack`s the tarball, uploads it as an artifact, and dispatches
   `paritytech/npm_publish_automation`'s `publish.yml`, passing this repo and the
   run id. That automation downloads the tarball and runs the real `npm publish`
   under the `latest` dist-tag.

**A green `npm-release.yml` run only means the hand-off was dispatched.** Whether
the version reached npm is decided in the automation's `publish.yml` run, and a
failure there shows up nowhere in this repo. v1.25.1 got a GitHub Release and a
green run here, but never reached npm.

### Normal flow

1. Open PRs with changesets attached.
2. Merge them into `main`.
3. Review and merge the auto-created **"chore: version packages"** PR. Before
   the first release after the switch to trusted publishing, or if the trusted
   publisher was revoked or has expired, check the
   [prerequisites](#prerequisites) first.
4. The GitHub Release and the hand-off to the automation happen automatically.
   Watch both runs; the second one is the actual publish (it is named
   `Publish paritytech/polkadot-cli (<run id>)`):
   - <https://github.com/paritytech/polkadot-cli/actions/workflows/npm-release.yml>
   - <https://github.com/paritytech/npm_publish_automation/actions/workflows/publish.yml>
5. **Verify on npm — the release is not done until this passes:**
   `npm view polkadot-cli dist-tags` must show the new version as `latest`.
   If it doesn't, open that `publish.yml` run and see
   [Re-running a publish](#re-running-a-publish-without-a-new-tag).

### Re-running a publish without a new tag

If a version has a GitHub Release but never reached npm (either
`npm-release.yml` or the automation's `publish.yml` failed), fix the cause
first — for a `publish.yml` failure that is usually a missing or expired
trusted publisher, see the
[automation's troubleshooting](https://github.com/paritytech/npm_publish_automation#troubleshooting).
Then re-run the hand-off from **the tag**, not from `main`:

```sh
gh workflow run npm-release.yml --ref vX.Y.Z -f tag=vX.Y.Z
```

The workflow packs whatever ref it is started from, so it stops if that is not
the tagged commit: started from a `main` that has moved on, it would otherwise
publish newer code under the old version number. Tags cut before the switch to
trusted publishing carry a workflow without the `trusted_publishing` input;
GitHub rejects their dispatch with a 422, which turns the run here red. Ship
their changes in a new release instead. The automation skips versions already
on the registry, so a re-run is safe.

## Pre-releases (betas)

To test a feature in the wild before a real `main` release, publish a beta from
its branch with **`.github/workflows/beta-release.yml`**. It uses the same
company publishing path as `npm-release.yml` (the publish runs inside the
automation repo, via trusted publishing) — the only difference is the `beta`
dist-tag, so `latest` and normal installs are never touched.

1. Make sure the branch has at least one changeset (`bun changeset`).
   `changeset version --snapshot` only bumps packages that have a pending
   changeset.
2. Run it against the branch:

   ```sh
   gh workflow run beta-release.yml --ref my-feature-branch
   ```

   (or **Actions → Beta Release → Run workflow**, then pick the branch).
3. The snapshot version looks like `0.0.0-beta-<timestamp>`. Because it sorts
   below every real version, no `@latest` or semver-range install picks it up by
   accident. As with a normal release, a green run here only means the hand-off
   happened: `npm view polkadot-cli dist-tags` must show it under the dist-tag
   you passed (default `beta`). Install
   it explicitly:

   ```sh
   npm i polkadot-cli@beta        # newest beta
   npm i polkadot-cli@0.0.0-beta-<timestamp>   # a specific one
   ```

Nothing is committed back to the branch — the version bump only lives inside the
CI run.

## Prerequisites

For the automated flow to work, these must be in place (see the PR that
introduced this flow for the checklist):

- `paritytech/polkadot-cli` is mapped to the `polkadot-cli` npm package in
  `paritytech/npm_publish_automation`'s `packages.ts`.
- A **trusted publisher** for `polkadot-cli` is configured on npmjs.com, pointing
  at the automation's `publish.yml`; the fields are in the
  [automation README](https://github.com/paritytech/npm_publish_automation#3-how-the-publish-authenticates-npm-trusted-publishing).
  A freshly created one expires unless it publishes within 48 hours, so set it
  up right before a release, not ahead of time. An npm maintainer of
  `polkadot-cli` with 2FA does this, with npm 11.15 or newer:

  ```sh
  npm trust github polkadot-cli \
    --repository paritytech/npm_publish_automation \
    --file publish.yml --environment npm-publish --allow-publish
  ```
- The org-level `NPM_PUBLISH_AUTOMATION_TOKEN` secret is available to this repo.
- GitHub Actions is allowed to create pull requests (Settings → Actions →
  General → Workflow permissions).

# Releasing

Releases are published from a version tag. The tag triggers [`release.yml`](../.github/workflows/release.yml), which:

1. checks that the tag is `v` plus the `version` in `package.json`, and that `CHANGELOG.md` has a non-empty section for that version;
2. runs the whole CI ([`ci.yml`](../.github/workflows/ci.yml)) on Windows, macOS and Linux, against the oldest supported VS Code and the current one;
3. publishes a GitHub Release with that version's changelog section as its notes and the `.vsix` that CI built and tested attached;
4. if the repository variable `PUBLISH_STORES` is `true`, publishes that same `.vsix` to the VS Code Marketplace and to Open VSX (see [Marketplace and Open VSX](#marketplace-and-open-vsx)).

Nothing is published if any step before it fails. Versions must be plain `major.minor.patch` (no `-beta.1`), because the stores accept nothing else; the version check refuses other versions. The listing shows a **Preview** badge while `"preview": true` is set in `package.json`.

## Steps

1. Make sure `main` is green in CI.
2. Pick the version ([semantic versioning](https://semver.org/); while the major version is 0, a minor bump may break things).
3. Set the version in `package.json` and `package-lock.json`: `npm version <version> --no-git-tag-version`.
4. In `CHANGELOG.md`, rename `## Unreleased` to `## <version> — <YYYY-MM-DD>`, and start a new empty `## Unreleased` above it if you like.
5. If dependencies changed, run `npm run notices` and commit `THIRD_PARTY_NOTICES.md`. (`npm run package` refuses to build when it is out of date.) If features or settings changed, update both `README.md` (the GitHub page) and `docs/extension-page.md` (the page shown inside VS Code, which can't use the README's SVG images).
6. Check locally: `npm run check` and `npm run package`.
7. Commit, then tag and push:

   ```bash
   git commit -am "Release <version>"
   git tag v<version>
   git push origin main v<version>
   ```

8. Watch the **Release** workflow in the Actions tab. When it finishes, the release is under **Releases** with the `.vsix` attached and, with store publishing on, the new version appears on the Marketplace and Open VSX within a few minutes (the Marketplace runs its own checks first).

## If a release fails

- **Version or notes check failed, or CI failed:** nothing was published. Fix the problem on `main`, then move the tag to the fixed commit: `git tag -f v<version>` and `git push -f origin v<version>`.
- **A store job failed after the GitHub Release was published:** fix the cause (usually the store setup below) and use **Re-run failed jobs** on that workflow run. A store that already has the version skips it (`--skip-duplicate`).
- **Never reuse a version that reached a store.** The stores don't let you replace a published version. If a published version is broken, bump the patch version (0.4.0 → 0.4.1) and release again.

## Marketplace and Open VSX

The `marketplace` and `openvsx` jobs in `release.yml` use **trusted publishing**: the job asks GitHub for a short-lived token that proves which repository, workflow and environment it runs in, and each store exchanges it for a publishing token valid for a few minutes. No store token is stored in the repository, so there is nothing to leak or renew. Both jobs are skipped until you finish the one-time setup and turn them on.

### One-time setup

1. **Marketplace publisher.** Sign in at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage) with a Microsoft account and create a publisher whose ID is exactly `iliketocode2` (the `"publisher"` in `package.json`).
2. **Marketplace trusted publishing.** In that publisher's settings, add a trusted publishing policy for GitHub Actions: owner `iliketocode2`, repository `OpenUI-Plugin`, workflow file `release.yml`, environment `marketplace`. Microsoft's guide: [Trusted Publishing for the Visual Studio Marketplace](https://developer.microsoft.com/blog/trusted-publishing-visual-studio-marketplace/).
3. **Open VSX account.** Sign in at [open-vsx.org](https://open-vsx.org) with GitHub, link an Eclipse account and sign the Eclipse Foundation Open VSX Publisher Agreement (publishing fails without it), then create the namespace `iliketocode2` and claim its ownership through the [namespace-claim process](https://github.com/EclipseFdn/open-vsx.org/wiki/Namespace-Access).
4. **Open VSX trusted publisher.** In your Open VSX settings, add a trusted publisher for the same repository, workflow file and environment. If you'd rather use a token, create an access token there and save it as the secret `OVSX_PAT` in the `marketplace` environment; the job uses it when it is set. Open VSX's guide: [Publishing Extensions](https://github.com/eclipse/openvsx/wiki/Publishing-Extensions).
5. **GitHub environment.** In the repository's **Settings → Environments**, create `marketplace`. Under **Deployment branches and tags**, allow only tags matching `v*.*.*`, so no other workflow run can publish. Optionally add yourself as a required reviewer, so every store publish waits for your click.
6. **Turn it on.** In **Settings → Secrets and variables → Actions → Variables**, add the repository variable `PUBLISH_STORES` with the value `true`.

### The first publish

The next tag after the setup publishes to both stores. Versions that were released before it (such as 0.3.0) stay on GitHub only; release a new version rather than re-running an old release.

If you'd rather publish the first version by hand, download the `.vsix` from the GitHub Release and upload it at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage) (**New extension → Visual Studio Code**), and at [open-vsx.org](https://open-vsx.org) under **Publish**. Later versions can then come from CI.

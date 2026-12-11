# Release

```sh
GITHUB_TOKEN=$(gh auth token) npm run release -- minor|patch
```

- Run it with npm, not yarn 1: yarn sets `npm_config_registry` to registry.yarnpkg.com and `npm whoami` fails.
- Pass the increment explicitly: release-it does not read conventional commits.
- release-it (`.release-it.json`) runs `npm run lint` first (`before:init`), which needs the `swiftlint` binary
  (without it Swift is skipped silently, see `docs/platforms/native.md`), then the build (`after:bump`), commits
  `chore: release X`, tags `vX`, publishes to npm and creates the GitHub Release.

## npm 2FA by passkey or security key

With no OTP to type, release-it cannot publish:

1. Run the release with `--no-npm.publish` (commit, tag and GitHub Release only).
2. From the release commit, run `npm publish` and approve the `npmjs.com/auth/cli/...` URL in the browser.
3. Check the new version is `latest`: `npm view @cantoo/capacitor-llama dist-tags --prefer-online`.

When the publish fails after the tag and GitHub Release exist, rerun only `npm publish` from the release commit: a
new `npm run release` would bump to the next version. The first 0.2.0 run got its tag and GitHub Release but no
package that way.

## Native artifacts

The npm release does not rebuild the Android `jniLibs` or `capllama.xcframework`: they come from a separate GitHub
release (tag `v0.0.4`), needed only when `cpp/` or the JNI changes. See the Rules of
[`platforms/native.md`](platforms/native.md#rules).

## See also

- Release follow-ups: [Consumer (cantoo-monorepo) and release](follow-ups.md#consumer-cantoo-monorepo-and-release).

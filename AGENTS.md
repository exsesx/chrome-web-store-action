# Chrome Web Store upload action

A JavaScript action with no build step and no dependencies: GitHub runs `main.js` on its Node 24 runtime, so `upload.js` uses only `node:` modules and `fetch`. Run `bun test` before any commit.

## Releasing

`exsesx/alternate-tab` and `exsesx/helium-new-tab` pin `@v1`, so moving that tag changes their next store release.

1. Push to `main` and wait for CI, which also runs the action on the real runtime.
2. Tag the commit `v1.x.y` and push the tag.
3. Move the major tag: `git tag -f v1 && git push -f origin v1`. Ask the user first.
4. Run the **Chrome Web Store** workflow with `status_only=true` in one consumer repository to confirm the new version works with real credentials.

A change to an input, the output, or the default of uploading without publishing is breaking: release it as `v2` and leave `v1` in place.

## Constraints

- Never log tokens, keys, or OAuth response bodies. Store API errors may show only `error.message`.
- Uploading must stay the default; publishing and status checks are opt-in.
- A real upload cannot be tested in CI. It needs a store item, a higher version, and no version in review.
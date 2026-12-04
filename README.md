# Chrome Web Store upload action

Uploads an extension package to the Chrome Web Store through the official API (V2). It can also submit the upload for review, or only report the item's status. It authenticates with a Google Cloud service account and has no dependencies.

## Usage

```yaml
- uses: exsesx/chrome-web-store-action@v1
  with:
    zip: release/my-extension.zip
    publish: false
    publisher-id: ${{ vars.CWS_PUBLISHER_ID }}
    extension-id: ${{ vars.CWS_EXTENSION_ID }}
    service-account-json: ${{ secrets.CWS_SERVICE_ACCOUNT_JSON }}
```

To check credentials or a review without uploading anything, set `status-only: true` and leave out `zip`. The step prints the item's status as JSON.

## Inputs

| Input | Required | Description |
| --- | --- | --- |
| `service-account-json` | yes | JSON key of the service account linked to the publisher. Pass it from a secret. |
| `publisher-id` | yes | Publisher ID from the Developer Dashboard (**Publisher > Settings**). |
| `extension-id` | yes | The item's 32-character store ID. It differs from the ID of an unpacked local copy. |
| `zip` | unless `status-only` | Path to the package to upload. |
| `publish` | no | `true` submits the uploaded version for review. Default `false`. |
| `status-only` | no | `true` reports the item's status and uploads nothing. Default `false`. |

## Output

`state` is `UPLOADED` after an upload. After publishing, it is the submission state Google returns. With `status-only`, it is the state of the submitted revision, or of the published one when nothing is in review (for example `PENDING_REVIEW` or `PUBLISHED`).

## Behavior

- An upload must carry a higher manifest version than the store's last one, and Google refuses uploads while a version is in review.
- The action waits up to a minute for Google to process the upload and never publishes after a failed upload.
- Errors include Google's explanation for a refused store request. Tokens, keys, and OAuth response bodies never reach the log.
- A failed or interrupted run may still have reached Google. Run it again with `status-only: true` before retrying an upload.

## One-time Google setup

1. Upload the first version of the extension by hand in the [Developer Dashboard](https://chrome.google.com/webstore/devconsole). The API cannot create items.
2. In a Google Cloud project, enable the Chrome Web Store API and create a service account. It needs no roles.
3. In the Developer Dashboard, add the service account's email under **Settings > Service account**. A publisher links one service account, and it can manage every item the publisher owns.
4. Create a JSON key for the service account and save its contents as a repository secret.

Google's [service account guide](https://developer.chrome.com/docs/webstore/service-accounts) covers steps 2 to 4.

## Development

Run `bun test`. The code uses only Node APIs, because GitHub runs the action on its Node 24 runtime.
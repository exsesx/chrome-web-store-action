import { createPrivateKey, sign } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const STORE_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const INPUTS = ["service-account-json", "publisher-id", "extension-id", "zip", "publish", "status-only"];

function serviceAccountAssertion(value) {
  let account;

  try {
    account = JSON.parse(value);
  } catch {
    throw new Error("service-account-json must contain valid JSON");
  }

  if (
    account?.type !== "service_account" ||
    typeof account.client_email !== "string" ||
    !account.client_email.trim() ||
    typeof account.private_key !== "string"
  ) {
    throw new Error("service-account-json must contain a service account email and private key");
  }

  let privateKey;

  try {
    privateKey = createPrivateKey(account.private_key);

    if (privateKey.asymmetricKeyType !== "rsa") {
      throw new Error("Expected an RSA key");
    }
  } catch {
    throw new Error("service-account-json must contain a valid RSA private key");
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: account.client_email,
    scope: STORE_SCOPE,
    aud: TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + 3600,
  };
  const message = [header, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const signature = sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url");

  return `${message}.${signature}`;
}

// Google's store API explains a refusal in error.message without echoing credentials. OAuth
// responses can carry tokens, so their bodies stay out of CI logs.
async function requestFailure(response, explain) {
  let reason;

  if (explain) {
    reason = await response.json().then(
      (body) => body?.error?.message,
      () => undefined,
    );
  }

  const detail = typeof reason === "string" ? `: ${reason.replace(/\s+/g, " ").slice(0, 500)}` : "";

  return new Error(`Chrome Web Store request failed: HTTP ${response.status}${detail}`);
}

// Official API v2. Upload-only unless publication is explicitly selected; status-only reports
// the item's state and uploads nothing. Resolves to the state reported as the action's output.
export async function uploadToStore({ archive, inputs, request = fetch, wait = sleep }) {
  for (const key of ["service-account-json", "publisher-id", "extension-id"]) {
    if (!inputs[key]) {
      throw new Error(`Missing input ${key}`);
    }
  }

  async function json(url, options) {
    const response = await request(url, { ...options, signal: AbortSignal.timeout(60000) });

    if (!response.ok) {
      throw await requestFailure(response, url !== TOKEN_URL);
    }

    return response.json();
  }

  const token = await json(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: serviceAccountAssertion(inputs["service-account-json"]),
    }),
  });

  if (typeof token.access_token !== "string" || !token.access_token) {
    throw new Error("OAuth response did not include an access token");
  }

  const headers = { Authorization: `Bearer ${token.access_token}` };
  const item = `publishers/${encodeURIComponent(inputs["publisher-id"])}/items/${encodeURIComponent(inputs["extension-id"])}`;
  const api = `https://chromewebstore.googleapis.com/v2/${item}`;

  if (inputs["status-only"] === "true") {
    const status = await json(`${api}:fetchStatus`, { headers });
    delete status.publicKey;
    console.log(JSON.stringify(status, null, 2));

    return status.submittedItemRevisionStatus?.state ?? status.publishedItemRevisionStatus?.state;
  }

  const upload = await json(`https://chromewebstore.googleapis.com/upload/v2/${item}:upload`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/zip" },
    body: archive,
  });

  let state = upload.uploadState;

  for (
    let attempt = 0;
    ["IN_PROGRESS", "UPLOAD_IN_PROGRESS"].includes(state) && attempt < 20;
    attempt++
  ) {
    await wait(3000);

    const status = await json(`${api}:fetchStatus`, { headers });
    state = status.lastAsyncUploadState;
  }

  if (state !== "SUCCEEDED") {
    throw new Error(
      `Upload did not succeed (${state || "unknown"}); check the Developer Dashboard`,
    );
  }

  if (inputs.publish !== "true") {
    console.log("Uploaded successfully. Not submitted for review.");

    return "UPLOADED";
  }

  const submission = await json(`${api}:publish`, { method: "POST", headers });

  console.log(
    "Submitted for review. Check the Developer Dashboard for review and publication status.",
  );

  return submission.state ?? "SUBMITTED";
}

// GitHub passes each input as INPUT_<NAME>, uppercased with hyphens kept.
export async function run({ env = process.env, read = readFile, request, wait } = {}) {
  const inputs = Object.fromEntries(
    INPUTS.map((name) => [name, (env[`INPUT_${name.toUpperCase()}`] ?? "").trim()]),
  );
  let archive;

  if (inputs["status-only"] !== "true") {
    if (!inputs.zip) {
      throw new Error("Missing input zip");
    }

    const bytes = await read(inputs.zip).catch(() => {
      throw new Error(`Cannot read the package at ${inputs.zip}`);
    });
    archive = new Blob([bytes]);
  }

  const state = await uploadToStore({ archive, inputs, request, wait });

  if (state && env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, `state=${state}\n`);
  }

  return state;
}
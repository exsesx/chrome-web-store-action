import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, uploadToStore } from "./upload.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const account = {
  type: "service_account",
  client_email: "test-publisher@test-project.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
};
const inputs = {
  "service-account-json": JSON.stringify(account),
  "publisher-id": "test-publisher",
  "extension-id": "test-item",
};

function fixture(responses) {
  const calls = [];

  return {
    calls,
    request: async (url, options) => {
      calls.push({ url, ...options, method: options.method || "GET" });

      const response = responses.shift();

      if (!response) {
        throw new Error("Unexpected extra API call");
      }

      return Response.json(response.body || response, { status: response.status || 200 });
    },
  };
}

test("service account signs a scoped JWT and uses the exchanged access token", async () => {
  const mock = fixture([{ access_token: "test-token" }, { uploadState: "SUCCEEDED" }]);
  const startedAt = Math.floor(Date.now() / 1000);

  await uploadToStore({ archive: new Blob(["test"]), inputs, request: mock.request });

  const tokenRequest = mock.calls[0];
  expect(tokenRequest.url).toBe("https://oauth2.googleapis.com/token");
  expect(tokenRequest.method).toBe("POST");
  expect(tokenRequest.body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");

  const [header, payload, signature] = tokenRequest.body.get("assertion").split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());

  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
    alg: "RS256",
    typ: "JWT",
  });
  expect(claims.iss).toBe(account.client_email);
  expect(claims.aud).toBe("https://oauth2.googleapis.com/token");
  expect(claims.scope).toBe("https://www.googleapis.com/auth/chromewebstore");
  expect(claims.iat).toBeGreaterThanOrEqual(startedAt);
  expect(claims.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  expect(claims.exp - claims.iat).toBe(3600);
  expect(
    verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  expect(mock.calls[1].headers.Authorization).toBe("Bearer test-token");
});

test("store upload defaults to upload-only", async () => {
  const mock = fixture([{ access_token: "test-token" }, { uploadState: "SUCCEEDED" }]);

  await uploadToStore({ archive: new Blob(["test"]), inputs, request: mock.request });

  expect(mock.calls.map((call) => call.url.split(":").at(-1))).toEqual([
    "//oauth2.googleapis.com/token",
    "upload",
  ]);
});

test("publication waits for asynchronous upload success", async () => {
  for (const state of ["IN_PROGRESS", "UPLOAD_IN_PROGRESS"]) {
    const mock = fixture([
      { access_token: "test-token" },
      { uploadState: state },
      { lastAsyncUploadState: "SUCCEEDED" },
      { state: "PENDING_REVIEW" },
    ]);

    await uploadToStore({
      archive: new Blob(["test"]),
      inputs: { ...inputs, "publish": "true" },
      request: mock.request,
      wait: async () => {},
    });

    expect(mock.calls.slice(1).map((call) => [call.url.split(":").at(-1), call.method])).toEqual([
      ["upload", "POST"],
      ["fetchStatus", "GET"],
      ["publish", "POST"],
    ]);
  }
});

test("failed uploads never publish and errors never expose response bodies", async () => {
  for (const response of [
    { uploadState: "FAILED" },
    { status: 401, body: { secret: "private-response" } },
  ]) {
    const mock = fixture([{ access_token: "test-token" }, response]);

    try {
      await uploadToStore({
        archive: new Blob(["test"]),
        inputs: { ...inputs, "publish": "true" },
        request: mock.request,
      });

      throw new Error("Expected rejection");
    } catch (error) {
      expect(error.message).not.toBe("Expected rejection");
      expect(error.message).not.toContain("private-response");
    }

    expect(mock.calls).toHaveLength(2);
  }
});

test("a refused store request reports Google's explanation", async () => {
  const mock = fixture([
    { access_token: "test-token" },
    { uploadState: "SUCCEEDED" },
    {
      status: 400,
      body: {
        error: { code: 400, message: "Item is\n not publishable.", status: "FAILED_PRECONDITION" },
      },
    },
  ]);

  await expect(
    uploadToStore({
      archive: new Blob(["test"]),
      inputs: { ...inputs, "publish": "true" },
      request: mock.request,
    }),
  ).rejects.toThrow("Chrome Web Store request failed: HTTP 400: Item is not publishable.");
});

test("status-only reports the item without its public key and uploads nothing", async () => {
  const mock = fixture([
    { access_token: "test-token" },
    {
      itemId: "test-item",
      publicKey: "private-public-key",
      lastAsyncUploadState: "SUCCEEDED",
      submittedItemRevisionStatus: { state: "PENDING_REVIEW" },
    },
  ]);
  const log = spyOn(console, "log").mockImplementation(() => {});
  let output;

  try {
    await uploadToStore({
      archive: new Blob(["test"]),
      inputs: { ...inputs, "status-only": "true", "publish": "true" },
      request: mock.request,
    });
    output = log.mock.calls.flat().join("");
  } finally {
    log.mockRestore();
  }

  expect(mock.calls.slice(1).map((call) => [call.url.split(":").at(-1), call.method])).toEqual([
    ["fetchStatus", "GET"],
  ]);
  expect(output).toContain("PENDING_REVIEW");
  expect(output).not.toContain("private-public-key");
});

test("missing store credentials fail before making requests", async () => {
  for (const key of ["service-account-json", "publisher-id", "extension-id"]) {
    const mock = fixture([]);

    await expect(
      uploadToStore({ archive: new Blob(), inputs: { ...inputs, [key]: "" }, request: mock.request }),
    ).rejects.toThrow(`Missing input ${key}`);

    expect(mock.calls).toHaveLength(0);
  }
});

test("invalid service account credentials fail without exposing their contents", async () => {
  for (const value of [
    "private-credential-content",
    "null",
    JSON.stringify({ ...account, type: "authorized_user" }),
    JSON.stringify({ ...account, client_email: "" }),
    JSON.stringify({ ...account, private_key: "private-credential-content" }),
  ]) {
    const mock = fixture([]);

    try {
      await uploadToStore({
        archive: new Blob(),
        inputs: { ...inputs, "service-account-json": value },
        request: mock.request,
      });

      throw new Error("Expected rejection");
    } catch (error) {
      expect(error.message).toContain("service-account-json must contain");
      expect(error.message).not.toContain("private-credential-content");
      expect(error.message).not.toContain(account.private_key);
    }

    expect(mock.calls).toHaveLength(0);
  }
});

test("authentication failures stop before uploading or publishing", async () => {
  for (const response of [
    { status: 401, body: { error: "private-response" } },
    { body: { token_type: "Bearer" } },
  ]) {
    const mock = fixture([response]);

    try {
      await uploadToStore({
        archive: new Blob(),
        inputs: { ...inputs, "publish": "true" },
        request: mock.request,
      });

      throw new Error("Expected rejection");
    } catch (error) {
      expect(error.message).not.toBe("Expected rejection");
      expect(error.message).not.toContain("private-response");
    }

    expect(mock.calls).toHaveLength(1);
  }
});

test("status-only resolves to the submitted revision's state", async () => {
  const mock = fixture([
    { access_token: "test-token" },
    { submittedItemRevisionStatus: { state: "PENDING_REVIEW" }, publishedItemRevisionStatus: { state: "PUBLISHED" } },
  ]);
  const log = spyOn(console, "log").mockImplementation(() => {});

  try {
    const state = await uploadToStore({ inputs: { ...inputs, "status-only": "true" }, request: mock.request });

    expect(state).toBe("PENDING_REVIEW");
  } finally {
    log.mockRestore();
  }
});

const actionEnv = {
  "INPUT_SERVICE-ACCOUNT-JSON": inputs["service-account-json"],
  "INPUT_PUBLISHER-ID": "test-publisher",
  "INPUT_EXTENSION-ID": "test-item",
  "INPUT_PUBLISH": "false",
  "INPUT_STATUS-ONLY": "false",
};

test("the action reads its inputs, uploads the zip and writes the state output", async () => {
  const mock = fixture([{ access_token: "test-token" }, { uploadState: "SUCCEEDED" }]);
  const output = join(tmpdir(), `cws-action-output-${process.pid}`);
  const log = spyOn(console, "log").mockImplementation(() => {});

  try {
    const state = await run({
      env: { ...actionEnv, INPUT_ZIP: " release/item.zip ", GITHUB_OUTPUT: output },
      read: async (path) => Buffer.from(`bytes of ${path}`),
      request: mock.request,
    });

    expect(state).toBe("UPLOADED");
    expect(await mock.calls[1].body.text()).toBe("bytes of release/item.zip");
    expect(mock.calls[1].url).toContain("publishers/test-publisher/items/test-item:upload");
    expect(await readFile(output, "utf8")).toBe("state=UPLOADED\n");
  } finally {
    log.mockRestore();
    await rm(output, { force: true });
  }
});

test("the action needs a readable zip unless it only reports status", async () => {
  const mock = fixture([]);

  await expect(run({ env: actionEnv, request: mock.request })).rejects.toThrow("Missing input zip");
  await expect(
    run({ env: { ...actionEnv, INPUT_ZIP: "missing.zip" }, request: mock.request }),
  ).rejects.toThrow("Cannot read the package at missing.zip");

  expect(mock.calls).toHaveLength(0);
});
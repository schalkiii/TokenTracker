const assert = require("node:assert/strict");
const { test } = require("node:test");

// require() must stay side-effect free: the CLI entry only runs under
// require.main, so tests can exercise the helpers without rotating devices.
const { decodeJwtSub, waitForLocalServer } = require("../scripts/rotate-cloud-devices.cjs");

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

test("decodeJwtSub returns the sub claim of a valid access token", () => {
  assert.equal(decodeJwtSub(`h.${b64url({ sub: "owner-1" })}.s`), "owner-1");
});

test("decodeJwtSub returns an empty string when sub is missing or not a string", () => {
  assert.equal(decodeJwtSub(`h.${b64url({ exp: 123 })}.s`), "");
  assert.equal(decodeJwtSub(`h.${b64url({ sub: 42 })}.s`), "");
});

test("decodeJwtSub returns an empty string for malformed input", () => {
  assert.equal(decodeJwtSub(""), "");
  assert.equal(decodeJwtSub("not-a-jwt"), "");
  assert.equal(decodeJwtSub(`a.${"!".repeat(8)}.b`), "");
  assert.equal(decodeJwtSub(null), "");
  assert.equal(decodeJwtSub(undefined), "");
});

test("waitForLocalServer resolves true once the local server answers", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 200 });

  try {
    assert.equal(await waitForLocalServer("http://127.0.0.1:7681", 0), true);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("waitForLocalServer gives up after the deadline without throwing", async () => {
  const previousFetch = globalThis.fetch;
  const previousError = console.error;
  const errors = [];
  let probes = 0;
  globalThis.fetch = async () => {
    probes += 1;
    throw new Error("ECONNREFUSED");
  };
  console.error = (...args) => errors.push(args.join(" "));

  try {
    assert.equal(await waitForLocalServer("http://127.0.0.1:7681", 0), false);
    assert.equal(probes, 1);
    assert.match(errors[0] ?? "", /未在 0 分钟内就绪/);
  } finally {
    globalThis.fetch = previousFetch;
    console.error = previousError;
  }
});

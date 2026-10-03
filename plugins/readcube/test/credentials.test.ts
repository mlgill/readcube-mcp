import test from "node:test";
import assert from "node:assert/strict";
import { decodeServiceToken, makeCredentialProvider } from "../src/credentials.js";

const itemId = "a".repeat(26);
const login = JSON.stringify({ fields: [{ purpose: "USERNAME", value: "test@example.invalid" }, { purpose: "PASSWORD", value: "fixture" }] });
test("automation reader token is isolated to the op child environment", async () => {
  const environment = { USER: "fixture", PATH: "/fixture", UNRELATED_SECRET: "omit", OP_SERVICE_ACCOUNT_TOKEN: "omit" };
  const commands: string[] = [];
  const provider = makeCredentialProvider(async (command, args, options) => {
    commands.push(command);
    assert.equal(options.env.UNRELATED_SECRET, undefined);
    assert.ok(!args.includes("ops_fixture"));
    if (command === "/usr/bin/security") {
      assert.equal(options.env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
      return { stdout: "ops_fixture\n" };
    }
    assert.equal(options.env.OP_SERVICE_ACCOUNT_TOKEN, "ops_fixture");
    return { stdout: login };
  }, environment, "darwin");
  assert.deepEqual(await provider(itemId, itemId), { email: "test@example.invalid", password: "fixture" });
  assert.deepEqual(commands, ["/usr/bin/security", "op"]);
  assert.equal(environment.OP_SERVICE_ACCOUNT_TOKEN, "omit");
});
test("only a missing Keychain entry permits desktop fallback", async () => {
  for (const code of [44, 36, 128]) {
    let calls = 0;
    const provider = makeCredentialProvider(async (command, _args, options) => {
      calls++;
      if (command === "/usr/bin/security") throw Object.assign(new Error("private failure"), { code });
      assert.equal(options.env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
      return { stdout: login };
    }, { USER: "fixture" }, "darwin");
    if (code === 44) { await provider(itemId, itemId); assert.equal(calls, 2); }
    else { await assert.rejects(provider(itemId, itemId), /^Error: credential_access_failed$/); assert.equal(calls, 1); }
  }
});
test("token decoding and errors never return private diagnostics", async () => {
  assert.equal(decodeServiceToken(Buffer.from("ops_fixture").toString("hex")), "ops_fixture");
  assert.throws(() => decodeServiceToken("invalid"), /credential_access_failed/);
  let calls = 0;
  const provider = makeCredentialProvider(async () => { calls++; return { stdout: "invalid" }; }, { USER: "fixture" }, "darwin");
  await assert.rejects(provider(itemId, itemId), /^Error: credential_access_failed$/);
  assert.equal(calls, 1);
  await assert.rejects(provider("bad", itemId), /credential_reference_invalid/);
  assert.equal(calls, 1);
});

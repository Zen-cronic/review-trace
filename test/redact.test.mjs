import { test } from "node:test";
import assert from "node:assert/strict";
import { redact } from "../lib/engine.mjs";

const opts = { home: "/home/dev", user: "dev", terms: [] };

// Fake secret shapes are built by concatenation so no key-like string sits in this file.
const fake = {
  sk: "sk-" + "proj" + "Ab12Cd34Ef56Gh78Ij90Kl12Mn34",
  ghp: "ghp" + "_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8",
  akia: "AK" + "IA" + "ABCDEFGHIJKLMNOP",
  xox: "xo" + "xb-" + "123456789012-abcdefABCDEF123456",
  pemBody: "MIIEv" + "QIBADANBgkqhkiG9w0BAQEFAASC",
  value: "s3cr3t" + "Value" + "9876",
};

// A short form for failure messages, never the whole text.
const brief = (s) => (typeof s === "string" ? s.slice(0, 80) : typeof s);

test("R9: the home directory path becomes ~", () => {
  assert.equal(redact("open /home/dev/project/a.txt now", opts), "open ~/project/a.txt now");
});

test("R9: the username elsewhere becomes <user>", () => {
  assert.equal(redact("/home/dev/x was run by dev today", opts), "~/x was run by <user> today");
});

test("R9: email addresses become <email>", () => {
  assert.equal(redact("contact someone@example.com please", opts), "contact <email> please");
});

for (const [name, secret] of [
  ["sk-", fake.sk],
  ["ghp_", fake.ghp],
  ["AKIA", fake.akia],
  ["xox?-", fake.xox],
]) {
  test(`R9: a ${name} token shape is replaced with <redacted>`, () => {
    const out = redact(`token is ${secret} end`, opts);
    assert.ok(!out.includes(secret), `secret survived: ${brief(out.replace(secret, "[SECRET]"))}`);
    assert.ok(out.includes("<redacted>"), brief(out));
    assert.ok(out.startsWith("token is ") && out.endsWith(" end"), "surrounding text changed");
  });
}

test("R9: a PEM private-key block is replaced with <redacted>", () => {
  const pem = "-----BEGIN " + "PRIVATE KEY-----\n" + fake.pemBody + "\n" + fake.pemBody + "\n-----END " + "PRIVATE KEY-----";
  const out = redact(`before\n${pem}\nafter`, opts);
  assert.ok(!out.includes(fake.pemBody), "key body survived");
  assert.ok(out.includes("<redacted>"), brief(out));
  assert.ok(out.startsWith("before") && out.endsWith("after"), "surrounding text changed");
});

test("R9 DERIVED: an RSA PEM private-key block is replaced too", () => {
  const pem = "-----BEGIN RSA " + "PRIVATE KEY-----\n" + fake.pemBody + "\n-----END RSA " + "PRIVATE KEY-----";
  const out = redact(pem, opts);
  assert.ok(!out.includes(fake.pemBody), "key body survived");
  assert.ok(out.includes("<redacted>"), brief(out));
});

for (const key of ["GITHUB_TOKEN", "OPENAI_API_KEY", "CLIENT_SECRET", "DB_PASSWORD", "SENTRY_DSN"]) {
  test(`R9: a ${key}=value line keeps the key and replaces the value with <redacted>`, () => {
    const out = redact(`${key}=${fake.value}\nNEXT=1`, opts);
    assert.ok(!out.includes(fake.value), "value survived");
    assert.ok(out.includes(`${key}=<redacted>`), brief(out));
    assert.ok(out.includes("NEXT=1"), "next line changed");
  });
}

test("R9: a DSN value that looks like an email is still fully redacted", () => {
  const dsn = "https://" + "pubkey" + "123abc@o42.ingest.example.invalid/7";
  const out = redact(`SENTRY_DSN=${dsn}`, opts);
  assert.ok(!out.includes("pubkey123abc"), "dsn key survived");
  assert.ok(!out.includes("o42.ingest"), "dsn host survived");
  assert.ok(out.includes("SENTRY_DSN=<redacted>"), brief(out));
});

test("R9 DERIVED: a quoted secret value is redacted", () => {
  const out = redact(`API_KEY="${fake.value}"`, opts);
  assert.ok(!out.includes(fake.value), "value survived");
  assert.ok(out.includes("<redacted>"), brief(out));
});

test("R9 DERIVED: a KEY=value line whose key names no secret is left alone", () => {
  assert.equal(redact("NODE_ENV=production\nPORT=4321", opts), "NODE_ENV=production\nPORT=4321");
});

test("R9: private terms are replaced case-insensitively with <private>", () => {
  const out = redact("the Project Falcon plan, project falcon and PROJECT FALCON", { ...opts, terms: ["Project Falcon"] });
  assert.equal(out, "the <private> plan, <private> and <private>");
});

test("R9: each private term is replaced", () => {
  const out = redact("alpha meets Bravo", { ...opts, terms: ["alpha", "bravo"] });
  assert.equal(out, "<private> meets <private>");
});

test("R9 DERIVED: private terms with regex characters are matched literally", () => {
  const out = redact("acme.corp (beta) and acmeXcorp (beta)", { ...opts, terms: ["acme.corp (beta)"] });
  assert.equal(out, "<private> and acmeXcorp (beta)");
});

test("R9 DERIVED: an empty private term changes nothing", () => {
  assert.equal(redact("plain words", { ...opts, terms: [""] }), "plain words");
});

test("R9: private terms run before emails", () => {
  const out = redact("mail someone@example.com", { ...opts, terms: ["someone@example.com"] });
  assert.equal(out, "mail <private>");
});

test("R9: the home path is replaced before the username", () => {
  assert.equal(redact("/home/dev/notes.md", opts), "~/notes.md");
});

test("R9 DERIVED: every occurrence is replaced, not just the first", () => {
  const out = redact("someone@example.com and other@example.com, /home/dev/a and /home/dev/b", opts);
  assert.equal(out, "<email> and <email>, ~/a and ~/b");
});

test("R9 DERIVED: text with nothing private is returned unchanged", () => {
  assert.equal(redact("git diff shows 3 files changed", opts), "git diff shows 3 files changed");
});

test("R9: non-string input returns an empty string", () => {
  for (const input of [null, undefined, 42, { a: 1 }, ["x"]]) {
    assert.equal(redact(input, opts), "", `input ${brief(JSON.stringify(input))}`);
  }
});

test("R9 DERIVED: redact works when home and user are not given", () => {
  assert.equal(redact("mail someone@example.com", { terms: [] }), "mail <email>");
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import test from "node:test";

// This repository is public: machine and account identifiers must stay out of it. The test reads every tracked
// text file and names the file and match for each home-directory path, personal e-mail address, tailnet host,
// private IPv4 address or password-manager item identifier.

const HOME_PATH = /(?:\/Users|\/home)\/(?!example\b)[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\(?!example\b)[A-Za-z0-9._-]+/g;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const TAILNET_HOST = /\b[a-z0-9-]+\.ts\.net\b/g;
// Password-manager item and vault identifiers are 26 characters of lowercase letters and the digits 2-7 (base32).
// Requiring a digit and a letter and no adjacent identifier character keeps ordinary words, hex hashes and
// all-letter placeholders from matching.
const ITEM_ID = /(?<![A-Za-z0-9_])(?=[a-z2-7]*[2-7])(?=[a-z2-7]*[a-z])[a-z2-7]{26}(?![A-Za-z0-9_])/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]*\d)/g;

// Given as (first octets, prefix length) so that this file contains no dotted-quad address of its own.
// Loopback (127/8) is not listed: it names no machine, and documentation uses it for "this computer".
const PRIVATE_NETWORKS: Array<[number[], number]> = [
  [[10], 8],
  [[172, 16], 12],
  [[192, 168], 16],
  [[100, 64], 10],
  [[169, 254], 16],
];
// Domains reserved for examples (RFC 2606, RFC 6761).
const RESERVED_DOMAINS = ["example.com", "example.org", "example.net", "example.invalid", "example.test"];
// Mailboxes that are not people: provider no-reply addresses and the SSH remote form of a GitHub URL.
const ALLOWED_ADDRESSES = new Set(["noreply@anthropic.com", "noreply@github.com", "git@github.com"]);

type Kind =
  | "home directory path"
  | "personal e-mail address"
  | "tailnet host name"
  | "private IPv4 address"
  | "password-manager item identifier";

// Fixtures that must stay. Each entry allows one kind of match, in one file, for the stated reason; nothing is
// allowed by loosening a pattern. `values` lists the exact matches that are allowed.
const ALLOWLIST: Array<{ file: string; kind: Kind; values: string[]; reason: string }> = [
  {
    file: "plugins/readcube/test/acquisition.test.ts",
    kind: "private IPv4 address",
    values: ["10.1.1.1", "192.168.1.1", "169.254.169.254", "100.100.100.100"],
    reason:
      "inputs that the outbound-request address guard must refuse: private, link-local (cloud metadata) and carrier-grade NAT addresses",
  },
  {
    file: "plugins/readcube/test/attachment.test.ts",
    kind: "personal e-mail address",
    values: ["pass@sync.readcube.com"],
    reason:
      "not an address: the userinfo part of the URL https://user:pass@sync.readcube.com/file, which the download guard must refuse",
  },
];

function ipv4InPrivateRange(text: string): boolean {
  if (!isIPv4(text)) return false;
  const octets = text.split(".").map(Number);
  return PRIVATE_NETWORKS.some(([prefix, bits]) => {
    const address = octets.reduce((sum, octet) => sum * 256 + octet, 0),
      base = prefix
        .concat([0, 0, 0])
        .slice(0, 4)
        .reduce((sum, octet) => sum * 256 + octet, 0);
    const size = 2 ** (32 - bits);
    return address >= base && address < base + size;
  });
}

function isPersonalAddress(address: string, domain: string): boolean {
  const lower = domain.toLowerCase();
  if (ALLOWED_ADDRESSES.has(address.toLowerCase())) return false;
  return !RESERVED_DOMAINS.some((reserved) => lower === reserved || lower.endsWith(`.${reserved}`));
}

export function findingsIn(text: string): Array<{ kind: Kind; value: string }> {
  const found: Array<{ kind: Kind; value: string }> = [];
  for (const match of text.matchAll(HOME_PATH)) found.push({ kind: "home directory path", value: match[0] });
  for (const match of text.matchAll(EMAIL))
    if (isPersonalAddress(match[0], match[1]!)) found.push({ kind: "personal e-mail address", value: match[0] });
  for (const match of text.matchAll(TAILNET_HOST)) found.push({ kind: "tailnet host name", value: match[0] });
  for (const match of text.matchAll(ITEM_ID)) found.push({ kind: "password-manager item identifier", value: match[0] });
  for (const match of text.matchAll(IPV4))
    if (ipv4InPrivateRange(match[0])) found.push({ kind: "private IPv4 address", value: match[0] });
  return found;
}

// Tracked files except the committed bundle, the lock file and the generated notices file, which hold dependency code, hashes and
// third-party license texts (with their authors' names and addresses) rather than this project's text, and this file, whose
// allowlist necessarily spells out the allowed values.
function trackedTextFiles(): Array<{ name: string; text: string }> {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const names = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const files: Array<{ name: string; text: string }> = [];
  for (const name of names) {
    if (
      name.startsWith("plugins/readcube/dist/") ||
      name.endsWith("package-lock.json") ||
      name === "plugins/readcube/THIRD_PARTY_NOTICES.md" ||
      name === "plugins/readcube/test/no-private-material.test.ts"
    )
      continue;
    let data: Buffer;
    try {
      data = readFileSync(join(root, name));
    } catch {
      continue;
    } // tracked but deleted in the working tree
    if (data.includes(0)) continue;
    files.push({ name, text: data.toString("utf8") });
  }
  return files;
}

test("no tracked text file names a personal home directory, e-mail address, tailnet host, private address or password-manager item", () => {
  const problems: string[] = [];
  for (const { name, text } of trackedTextFiles()) {
    for (const { kind, value } of findingsIn(text)) {
      if (ALLOWLIST.some((entry) => entry.file === name && entry.kind === kind && entry.values.includes(value)))
        continue;
      problems.push(`${name}: ${kind}: ${value}`);
    }
  }
  assert.deepEqual(problems, [], "private material in tracked files");
});

// A guard that matches nothing passes silently, so one test plants each class (built from fragments so this file
// holds none of them) and checks that placeholders and allowed addresses stay clear.
test("the guard flags each class of private string and accepts placeholders", () => {
  const planted: Record<Kind, string> = {
    "home directory path": ["/Users", "alice", "work"].join("/"),
    "personal e-mail address": ["alice", "lab.org"].join("@"),
    "tailnet host name": ["laptop", "tail1234", "ts", "net"].join("."),
    "private IPv4 address": [192, 168, 1, 20].join("."),
    "password-manager item identifier": "abcdefghijklmnopqrst" + "234567",
  };
  for (const [kind, value] of Object.entries(planted))
    assert.deepEqual(
      findingsIn(`see ${value} here`).map((f) => f.kind),
      [kind],
      kind,
    );
  for (const range of [
    [10, 0, 0, 1],
    [172, 16, 0, 1],
    [172, 31, 255, 254],
    [100, 64, 0, 1],
    [169, 254, 169, 254],
  ])
    assert.equal(findingsIn(range.join(".")).length, 1, range.join("."));
  const clean = [
    ["/Users", "example", "x"].join("/"),
    ["a", "example.com"].join("@"),
    ["noreply", "anthropic.com"].join("@"),
    [172, 32, 0, 1].join("."),
    [8, 8, 8, 8].join("."),
    [127, 0, 0, 1].join("."),
    "a".repeat(26),
  ];
  for (const value of clean) assert.deepEqual(findingsIn(value), [], value);
});

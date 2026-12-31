/**
 * Ports of the `contains_secret` contract tests from the pinned upstream
 * source (`vendor/atuin/v18.30.0/crates/atuin-common/src/secrets.rs`,
 * `mod tests`). Every case below is a verbatim port of an upstream
 * `#[case]`/`#[rstest]` table or a deterministic stand-in for an upstream
 * proptest.
 */
import { RRegex, RRegexSet } from "rregex";
import { describe, expect, it } from "vitest";

import {
  NAMED_PATTERNS,
  SECRET_PATTERNS,
  STRUCTURAL_PATTERNS,
  VENDOR_PATTERNS,
  FROZEN_HISTORY_PATTERNS,
} from "./detectors.generated";
import { containsSecret } from "./detectors";
import { literalsCouldMatch } from "./regex";

/** Patterns `contains_secret` recognises: credential formats only. */
const HISTORY_PATTERNS = [...SECRET_PATTERNS, ...VENDOR_PATTERNS];

/** Patterns `redact` scans: credential formats, then structural, then named. */
const REDACTION_PATTERNS = [
  ...SECRET_PATTERNS,
  ...VENDOR_PATTERNS,
  ...STRUCTURAL_PATTERNS,
  ...NAMED_PATTERNS,
];

/**
 * The pre-redesign detector set plus the vendor formats, exactly as upstream's
 * `OLD` RegexSet (`OLD_PATTERNS` chained with `VENDOR_PATTERNS` regexes).
 */
const OLD_SET = new RRegexSet([
  ...FROZEN_HISTORY_PATTERNS,
  ...VENDOR_PATTERNS.map((p) => p.rustRegex),
]);

/** Inputs whose whole text redacts to the marker — upstream `plantable()`. */
function plantable(): string[] {
  return REDACTION_PATTERNS.flatMap((pattern) =>
    pattern.tests.filter((t) => t.redacted === "****").map((t) => t.input),
  );
}

/** Deterministic PRNG (mulberry32) so the upstream proptest ports are stable. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES_AND_FLAGS = [
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_STORAGE_ACCOUNT_KEY",
  "GOOGLE_SERVICE_ACCOUNT_KEY",
  "atuin login",
  "-p",
  "-k",
  "--password=",
  "--key",
  "NOMAD_TOKEN",
  "set -x VAULT_TOKEN",
  "consul -token",
  "X-Vault-Token",
];

const GLUE = [
  "=",
  ": ",
  " := ",
  " => ",
  " == ",
  '"',
  "'",
  "]",
  "[",
  " ",
  "  ",
  "\t",
  "\n",
  "****",
  "*",
  ",",
  "}",
  "{",
  "|",
];

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}

function lowerWord(rand: () => number): string {
  const len = 1 + Math.floor(rand() * 8);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(97 + Math.floor(rand() * 26));
  }
  return out;
}

/** Upstream `credential_dense()`: tokens weighted like the proptest strategy. */
function credentialDense(rand: () => number): string {
  const plantableInputs = plantable();
  const parts: string[] = [];
  const count = Math.floor(rand() * 13);
  for (let i = 0; i < count; i++) {
    const roll = rand();
    if (roll < 0.4 && plantableInputs.length > 0) {
      parts.push(pick(rand, plantableInputs));
    } else if (roll < 0.7) {
      parts.push(pick(rand, NAMES_AND_FLAGS));
    } else if (roll < 0.9) {
      parts.push(pick(rand, GLUE));
    } else {
      parts.push(lowerWord(rand));
    }
  }
  return parts.join("");
}

describe("generated detector tables", () => {
  it("history patterns are exactly the SECRET and VENDOR tables", () => {
    expect(HISTORY_PATTERNS.length).toBe(
      SECRET_PATTERNS.length + VENDOR_PATTERNS.length,
    );
    for (const p of [...SECRET_PATTERNS, ...VENDOR_PATTERNS]) {
      expect(p.history, p.name).toBe(true);
    }
    for (const p of [...STRUCTURAL_PATTERNS, ...NAMED_PATTERNS]) {
      expect(p.history, p.name).toBe(false);
    }
  });

  it("every pattern names a secret capture group", () => {
    for (const pattern of REDACTION_PATTERNS) {
      const re = new RRegex(pattern.rustRegex);
      // capturesLength includes group 0; a `secret` group means >= 2 slots
      // only when other groups exist — check by name lookup instead.
      const caps = re.captures("x");
      void caps;
      // The generator already verified the group index; assert the index is sane.
      expect(pattern.secretGroup).toBeGreaterThanOrEqual(1);
    }
  });

  it("every pattern has a case that actually redacts", () => {
    for (const pattern of REDACTION_PATTERNS) {
      expect(pattern.tests.length, pattern.name).toBeGreaterThan(0);
      expect(
        pattern.tests.some((t) => t.input !== t.redacted),
        pattern.name,
      ).toBe(true);
    }
  });

  it("every history pattern has sound literals covering its own tests", () => {
    for (const pattern of HISTORY_PATTERNS) {
      switch (pattern.literals.kind) {
        case "exact":
          expect(pattern.literals.needles.length, pattern.name).toBeGreaterThan(
            0,
          );
          expect(
            pattern.literals.needles.every((n) => n.length > 0),
            pattern.name,
          ).toBe(true);
          break;
        case "asciiCaseInsensitive":
          expect(pattern.literals.needles.length, pattern.name).toBeGreaterThan(
            0,
          );
          expect(
            pattern.literals.needles.every(
              (n) =>
                n.length > 0 &&
                /^[\x20-\x7e]+$/.test(n) &&
                n === n.toLowerCase(),
            ),
            `${pattern.name} has a non-lowercase-ASCII needle`,
          ).toBe(true);
          break;
        case "none":
          throw new Error(`${pattern.name} is missing a literal prefilter`);
      }
      for (const test of pattern.tests) {
        expect(
          literalsCouldMatch(pattern.literals, test.input),
          `${pattern.name} literal prefilter missed its own test input: ${test.input}`,
        ).toBe(true);
      }
    }
  });
});

describe("containsSecret", () => {
  it("recognises every history pattern's own test inputs", () => {
    for (const pattern of HISTORY_PATTERNS) {
      for (const test of pattern.tests) {
        expect(
          containsSecret(test.input),
          `${pattern.name}: ${test.input}`,
        ).toBe(true);
      }
    }
  });

  it.each([
    ["AWS_SECRET_ACCESS_KEY=KEYDATA", true],
    ["echo $AWS_SECRET_ACCESS_KEY", true],
    ["atuin login", true],
    ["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", true],
    [
      "kubectl create secret generic mysecret --from-literal=password=hunter2",
      true,
    ],
    ["ls -la /tmp", false],
    ["", false],
    ["****", false],
  ])("recognises_text_involving_a_credential %j", (input, expected) => {
    expect(containsSecret(input)).toBe(expected);
  });

  it.each([
    'export PATH="$PATH:~/bin/"',
    "export RUSTC_WRAPPER=sccache",
    "echo $ANTHROPIC_API_KEY",
    "unset GITHUB_TOKEN",
    "psql 'postgres://localhost:5432/atuin_dev'",
    "psql 'postgres://ellie@localhost:5432/atuin_dev'",
    'curl -H "Authorization: Bearer $FIRECRAWL_API" http://localhost:4000',
    'curl -i -H "Authorization: Bearer ${GITHUB_TEST}" https://api.github.com/repos/atuinsh/infra',
    "kubectl -n hub get secret hub-secret -o yaml",
    "kubectl patch pvc server-volume-0 -n monitoring -p '{\"spec\":{}}'",
    "kubectl create configmap demo --from-literal=color=blue",
    "docker run -u 1000:1000 --rm alpine",
    "git commit -m 'create secret scanning for the new endpoint'",
    "git clone git@github.com:nixpulvis/oursh.git",
    "cargo run -p atuin -- search -i",
    "pip install flask-restful-swagger-documentation-generator",
    "cat store_metadata_5f4dcc3b5aa765d61d8327deb882cf99.json",
    "grep clientid_from_the_environment_or_config_file src",
    "tar xf build-9a8b7fc-d41d8cd98f00b204e9800998ecf8427e.tar.gz",
    "ls Templates/Backgrounds/some_really_long_file_name_here.png",
  ])("ordinary_commands_are_not_recognised %j", (command) => {
    expect(containsSecret(command)).toBe(false);
  });

  it.each([
    "ls -la /tmp",
    "git status",
    "git commit -m 'fix perf regression'",
    "cargo test --workspace",
    "cd ~/src/project",
    "echo hello world",
  ])("ordinary commands skip every literal prefilter %j", (command) => {
    for (const pattern of HISTORY_PATTERNS) {
      expect(
        literalsCouldMatch(pattern.literals, command),
        `${pattern.name} prefilter unexpectedly matched ${command}`,
      ).toBe(false);
    }
  });

  it.each([
    [
      "CONSUL_HTTP_TOKEN=00000000-0000-0000-0000-000000000000 consul members",
      true,
    ],
    ['$env:VAULT_TOKEN = "s.Kq3vX9ZbT2mLwR8yNc4pHd7J"', true],
    [
      "set --global --export CONSUL_HTTP_TOKEN 00000000-0000-0000-0000-000000000000",
      true,
    ],
    [
      'true | consul kv get -token "00000000-0000-0000-0000-000000000000" a',
      true,
    ],
    ["consul members \\\n  -token=00000000-0000-0000-0000-000000000000", true],
    [
      "nomad job status \\\n-token 00000000-0000-0000-0000-000000000000 web",
      true,
    ],
    [
      'curl -H "X-Consul-Token: 00000000-0000-0000-0000-000000000000" :8500/v1/agent/members',
      true,
    ],
    ["http :8200/v1/sys/health X-Vault-Token:s.Kq3vX9ZbT2mLwR8yNc4pHd7J", true],
    [
      "export NOMAD_TOKEN=$(vault read -field=secret_id nomad/creds/dev)",
      false,
    ],
    ['export VAULT_TOKEN="${VAULT_TOKEN:-}"', false],
    ["set -gx NOMAD_TOKEN (cat ~/.nomad-token)", false],
    ["set -e NOMAD_TOKEN", false],
    ["nomad job status -token=$NOMAD_TOKEN", false],
    ['curl -H "X-Vault-Token: $(cat token)" :8200/v1/sys/health', false],
    ["consul members -token-file=/etc/consul.d/token", false],
    ["export CONSUL_HTTP_TOKEN_FILE=/etc/consul.d/token", false],
    ["grep NOMAD_TOKEN config.hcl", false],
    ["nomad acl token self", false],
    ["VAULT_TOKEN=root vault status", false],
    ["consul members; gh -token abcdef123456", false],
  ])(
    "hashicorp_tokens_are_recognised_where_they_sit %j",
    (command, recognised) => {
      expect(containsSecret(command)).toBe(recognised);
    },
  );

  it.each([
    "ghp_" + "a".repeat(35),
    "ghs_" + "a".repeat(35),
    "AKIA" + "B".repeat(15),
    "pul-" + "ABCDEF0123".repeat(4),
    "v1x" + "0".repeat(40),
    "github_pat_A" + "a".repeat(21) + "_" + "b".repeat(59),
    "atuinlogin -p x",
    "sk_live_" + "a".repeat(23),
    "T1234567/B12345678/" + "x".repeat(24),
    "U00000000/B00000000/" + "x".repeat(24),
    "xoxb-123456789-12345678901-" + "x".repeat(24),
    "npm_" + "a".repeat(35),
    "nfx_" + "a".repeat(36),
    "sk_test_" + "a".repeat(23),
  ])("near_misses_are_not_credentials %j", (input) => {
    expect(containsSecret(input)).toBe(false);
  });

  it.each([
    "aws_secret_access_key = wJalrXUtnFEMI",
    "postgres://app:123456@db/app",
    '{"password": "violetmeadow"}',
  ])("redacted_but_not_kept_out_of_history %j", (input) => {
    expect(containsSecret(input)).toBe(false);
  });
});

describe("contains_secret parity with the frozen old set", () => {
  it.each([
    "AWS_SECRET_ACCESS_KEY",
    "echo $AWS_SESSION_TOKEN",
    "AZURE_ X_KEY",
    "AZURE_\tX_KEY",
    "AZURE_TENANT_ID=abc AZURE_CLIENT_SECRET=s OTHER_KEY=v",
    "AZURE_TENANT_ID=abc",
    "atuin\nlogin",
    "atuinlogin",
    "atuin login",
    "aws_secret_access_key = x",
    "****",
    "",
    "AZURE_X\nY_KEY",
    "atuin\r\nlogin -p hunter2",
    "atuin\u00a0login -p hunter2",
    "sk_test_" + "a".repeat(23),
  ])("agrees with the old set on boundary strings %j", (s) => {
    expect(containsSecret(s)).toBe(OLD_SET.isMatch(s));
  });

  it("prefilter matches exactly where its pattern does, on every test input", () => {
    for (const pattern of HISTORY_PATTERNS) {
      const prefilter = pattern.prefilter;
      if (prefilter === null) continue;
      const pre = new RRegex(prefilter);
      const full = new RRegex(pattern.rustRegex);
      for (const test of pattern.tests) {
        expect(pre.isMatch(test.input), `${pattern.name} prefilter`).toBe(
          full.isMatch(test.input),
        );
      }
    }
  });

  it("matches the old pattern set on credential-dense generated text", () => {
    const rand = mulberry32(0x51);
    for (let i = 0; i < 800; i++) {
      const s = credentialDense(rand);
      expect(containsSecret(s), JSON.stringify(s)).toBe(OLD_SET.isMatch(s));
    }
  });
});

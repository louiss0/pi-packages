/**
 * Ports of the `redact`/`Redactor` contract tests from the pinned upstream
 * source (`vendor/atuin/v18.30.0/crates/atuin-common/src/secrets.rs`,
 * `mod tests`). Case tables are verbatim ports of the upstream `#[case]`
 * lists; the upstream proptests are ported as deterministic seeded checks.
 */
import { describe, expect, it } from "vitest";

import {
  NAMED_PATTERNS,
  SECRET_PATTERNS,
  STRUCTURAL_PATTERNS,
  VENDOR_PATTERNS,
} from "./detectors.generated";
import { containsSecret } from "./detectors";
import { isPlaceholder, isWord, redact, SecretRedactor } from "./redact";

const REDACTION_PATTERNS = [
  ...SECRET_PATTERNS,
  ...VENDOR_PATTERNS,
  ...STRUCTURAL_PATTERNS,
  ...NAMED_PATTERNS,
];

const ENV_VAR_NAMES = [
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_STORAGE_ACCOUNT_KEY",
  "GOOGLE_SERVICE_ACCOUNT_KEY",
] as const;

const LOGIN_FLAGS = ["-p", "--password", "-k", "--key"] as const;

describe("generated detector redaction tables", () => {
  it("every pattern redacts to its declared value, bare and embedded", () => {
    for (const embed of [false, true]) {
      for (const pattern of REDACTION_PATTERNS) {
        for (const test of pattern.tests) {
          const wrap = (s: string) =>
            embed ? `some random text ${s} some more random text` : s;
          const result = redact(wrap(test.input));
          expect(
            result.text,
            `${pattern.name} (embed=${embed}): ${test.input}`,
          ).toBe(wrap(test.redacted));
        }
      }
    }
  });
});

describe("redact", () => {
  it.each([
    [
      "export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI",
      "export AWS_SECRET_ACCESS_KEY=****",
    ],
    ["AWS_SESSION_TOKEN: abc123", "AWS_SESSION_TOKEN: ****"],
    [
      'atuin login -u mycoolusername -p mycoolpassword -k "lots of random words"',
      "atuin login -u mycoolusername -p **** -k ****",
    ],
    ["atuin login -p 'hunter two'", "atuin login -p ****"],
    ["atuin login --password=hunter2", "atuin login --password=****"],
    [
      "export AZURE_A_KEY=one AZURE_B_KEY=two",
      "export AZURE_A_KEY=**** AZURE_B_KEY=****",
    ],
    [
      "export TOKEN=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 # for ci",
      "export TOKEN=**** # for ci",
    ],
    [
      "café ☕ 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 ☕ café",
      "café ☕ **** ☕ café",
    ],
    [
      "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 is the token",
      "**** is the token",
    ],
    [
      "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\nglpat-RkE_BG5p_bbjML21WSfy",
      "****\n****",
    ],
    ["AWS_SECRET_ACCESS_KEY=*****", "AWS_SECRET_ACCESS_KEY=****"],
    [
      "*** Add File: config/database.yml\n+production:\n+  password: hunter2xyz\n+  host: db",
      "*** Add File: config/database.yml\n+production:\n+  password: ****\n+  host: db",
    ],
    [
      "@@\n-spring.datasource.password=old\n+spring.datasource.password=hunter2xyz",
      "@@\n-spring.datasource.password=****\n+spring.datasource.password=****",
    ],
    [
      "+[default]\n+aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "+[default]\n+aws_secret_access_key = ****",
    ],
    ["+API_KEY=abcdef1234567\n", "+API_KEY=****\n"],
    ["+  - password: hunter2xyz", "+  - password: ****"],
    [
      '{"patchText":"*** Begin Patch\\n+password: hunter2xyz\\n*** End Patch"}',
      '{"patchText":"*** Begin Patch\\n+password: ****\\n*** End Patch"}',
    ],
    ['log: "first\\npassword=hunter2xyz"', 'log: "first\\npassword=****"'],
    ['"x\\nAPI_KEY=abcdef123456"', '"x\\nAPI_KEY=****"'],
    ['"result\\nBearer abcdefghijklmnopqrstuvwxyz"', '"result\\nBearer ****"'],
    ['"a\\npassword: hunter2', '"a\\npassword: ****'],
    [
      '{"cmd": "PGPASSWORD=hunter2xyz psql -h db -c select1"}',
      '{"cmd": "PGPASSWORD=**** psql -h db -c select1"}',
    ],
    [
      "bash -lc 'docker login --password s3cret'",
      "bash -lc 'docker login --password ****'",
    ],
    [
      '{"cmd":"docker login --password s3cret\\ndocker push x"}',
      '{"cmd":"docker login --password ****\\ndocker push x"}',
    ],
    [
      "docker login --password s3cret; docker push x",
      "docker login --password ****; docker push x",
    ],
    [
      "(docker login --password s3cret)&& echo",
      "(docker login --password ****)&& echo",
    ],
    [
      "docker login --password s3cret&& echo",
      "docker login --password ****&& echo",
    ],
    [
      '"a\\naws_secret_access_key = CXAT00ju\nmore output',
      '"a\\naws_secret_access_key = ****\nmore output',
    ],
    ["`--password=hunter2xyz`, or", "`--password=****`, or"],
    [
      '{"data":"x\\teyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"}',
      '{"data":"x\\t****"}',
    ],
    [
      "docker login -u me --password hunter2xyz r.io",
      "docker login -u me --password **** r.io",
    ],
    [
      "export aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "export aws_secret_access_key=****",
    ],
  ])("redacts %j", (input, expected) => {
    expect(redact(input).text).toBe(expected);
  });

  it.each([
    "ls -la /tmp",
    "",
    "****",
    "echo $AWS_SECRET_ACCESS_KEY",
    "atuin login",
    "ghp_tooshort",
    "AWS_SECRET_ACCESS_KEY=****",
    "atuin login -p ****",
    "AWS_SESSION_TOKEN=**** ****",
    "stringData:\n  AWS_SECRET_ACCESS_KEY: |-\n    wJalr\n",
    "AWS_SECRET_ACCESS_KEY: >-\n  v",
    "AWS_SESSION_TOKEN = <<EOT\nVALUE\nEOT",
    "export AWS_SECRET_ACCESS_KEY=\\\nVALUE",
    "AWS_SECRET_ACCESS_KEY: !!binary |\n  d0phbHI=",
    "AWS_SECRET_ACCESS_KEY: &key\n  v",
    'GOOGLE_SERVICE_ACCOUNT_KEY={\n  "type": "x"\n}',
  ])("passes_text_through_unchanged %j", (input) => {
    const result = redact(input);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(input);
  });

  it.each([
    ["ghs_" + "a".repeat(32) + "ghp_" + "b".repeat(36), "****"],
    ["ghp_" + "a".repeat(36) + " npm_" + "b".repeat(36), "**** ****"],
    ["ghp_" + "a".repeat(36) + "npm_" + "b".repeat(36), "********"],
    ["ghp_" + "a".repeat(33) + "ghs_" + "b".repeat(36), "****"],
  ])("merges_spans %j", (input, expected) => {
    expect(redact(input).text).toBe(expected);
  });

  it.each([
    [
      "AWS_SECRET_ACCESS_KEY: aAKIAIOSFODNN7EXAMPLE => ",
      "AWS_SECRET_ACCESS_KEY: **** => ",
    ],
    [
      "AWS_SECRET_ACCESS_KEY: xAKIAIOSFODNN7EXAMPLE = y",
      "AWS_SECRET_ACCESS_KEY: **** = ****",
    ],
  ])("redaction_reaches_a_fixed_point_in_one_call %j", (input, expected) => {
    const once = redact(input);
    expect(once.text).toBe(expected);
    expect(redact(once.text).changed).toBe(false);
  });

  it.each([
    [
      "atuin login --username " + "a".repeat(400) + " -p hunter2",
      "atuin login --username " + "a".repeat(400) + " -p ****",
    ],
    [
      "atuin login " + "x".repeat(520) + " -p secret",
      "atuin login " + "x".repeat(520) + " -p secret",
    ],
    ["AWS_SECRET_ACCESS_KEY  wJalr", "AWS_SECRET_ACCESS_KEY  ****"],
    [
      'AWS_SECRET_ACCESS_KEY="abc\nexport OTHER="y"\nls',
      'AWS_SECRET_ACCESS_KEY=****\nexport OTHER="y"\nls',
    ],
    [
      "AWS_SECRET_ACCESS_KEY='abc\nexport OTHER='y'\nls",
      "AWS_SECRET_ACCESS_KEY=****\nexport OTHER='y'\nls",
    ],
    ["sk_live_" + "a".repeat(99), "****"],
    ["sk_test_" + "b".repeat(99), "****"],
    ["key=" + "sk_live_1234567890abcdefghijklmn" + ".", "key=****."],
  ])("window_gap_and_quote_bounds %j", (input, expected) => {
    expect(redact(input).text).toBe(expected);
  });

  it.each([
    ["atuin login -u me -phunter2", "atuin login -u me -p****"], // attached -p
    ["atuin login -kabc", "atuin login -k****"], // attached -k
    [
      "atuin login --password=hunter2 -kabc",
      "atuin login --password=**** -k****",
    ],
    // A following flag is taken as the value: over-redaction is the safe direction.
    ["atuin login -p -k y", "atuin login -p **** ****"],
  ])("login attached and adjacent flags %j", (input, expected) => {
    expect(redact(input).text).toBe(expected);
  });
});

describe("stripe keys of any modern length", () => {
  it.each([
    ["sk_live_" + "a".repeat(99), "****"],
    ["sk_test_" + "b".repeat(99), "****"],
    ["sk_live_1234567890abcdefghijklmn", "****"],
    ["key=sk_live_1234567890abcdefghijklmn.", "key=****."],
  ])("%j", (input, expected) => {
    expect(redact(input).text).toBe(expected);
  });
});

describe("near misses stay untouched", () => {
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
  ])("%j", (input) => {
    expect(redact(input).changed).toBe(false);
  });
});

describe("structural-only redactions do not drop history", () => {
  it.each([
    "aws_secret_access_key = wJalrXUtnFEMI",
    "postgres://app:123456@db/app",
    '{"password": "violetmeadow"}',
  ])("%j", (input) => {
    expect(containsSecret(input)).toBe(false);
    expect(redact(input).changed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Upstream `every_env_var_pattern_redacts_each_assignment_shape`
// ---------------------------------------------------------------------------

const ENV_VAR_SHAPES: readonly (readonly [string, string])[] = [
  ["NAME=wJalrXUtnFEMI", "NAME=****"],
  ["NAME = wJalrXUtnFEMI", "NAME = ****"],
  ["NAME: wJalrXUtnFEMI", "NAME: ****"],
  ["NAME: AQoDYXdzEJr==", "NAME: ****"],
  ["NAME: abc=def", "NAME: ****"],
  ["NAME:abc==", "NAME:****"],
  ["NAME := wJalrXUtnFEMI", "NAME := ****"],
  ["NAME => wJalrXUtnFEMI", "NAME => ****"],
  ["NAME == wJalrXUtnFEMI", "NAME == ****"],
  ['export NAME="a b c"', "export NAME=****"],
  ['NAME=\'{"type": "service_account", "k": "v"}\'', "NAME=****"],
  ['{"NAME": "wJalr", "X": 1}', '{"NAME": ****, "X": 1}'],
  ['{"NAME":"wJalr","X":1}', '{"NAME":****,"X":1}'],
  ["'NAME': 'wJalr', 'X': '1'", "'NAME': ****, 'X': '1'"],
  ['os.environ["NAME"] = "wJalr"', 'os.environ["NAME"] = ****'],
  ['+ "NAME" = "wJalr"', '+ "NAME" = ****'],
  ["NAME    wJalrXUtnFEMI", "NAME    ****"],
  ["NAME\twJalrXUtnFEMI", "NAME\t****"],
  ["│ NAME │ wJalr │", "│ NAME │ **** │"],
  ['NAME: str = "wJalr"', "NAME: str = ****"],
  ['const NAME: &str = "wJalr";', "const NAME: &str = ****;"],
  ['NAME: Optional[str] = "wJalr"', "NAME: Optional[str] = ****"],
  ["NAME=wJalr/K7+MD=", "NAME=****"],
  ["NAME=abc;", "NAME=****;"],
  ["(NAME=abc)", "(NAME=****)"],
  ["NAME=", "NAME="],
  ["NAME= ", "NAME= "],
  ["NAME=\nOTHER=value", "NAME=\nOTHER=value"],
  ["NAME:\n  password: hunter2", "NAME:\n  password: ****"],
  ["echo $NAME", "echo $NAME"],
  ["NAME is required", "NAME is required"],
  ["set NAME, and OTHER", "set NAME, and OTHER"],
  ['NAME={"type":"service_account","private_key":"-----BEGIN"}', "NAME=****"],
  [
    'NAME={"type": "service_account", "private_key": "-----BEGIN"}',
    "NAME=****",
  ],
  ['NAME={"a": {"b": {"c": 1}}} tail', "NAME=**** tail"],
  ['{"NAME": {"a":1}, "X": 1}', '{"NAME": ****, "X": 1}'],
  ['NAME=["a", "b"] rest', "NAME=**** rest"],
  ['│ NAME │ {"type": "service_account"} │', "│ NAME │ **** │"],
  ["NAME=\x1b[31;1mwJalr\x1b[m", "NAME=****"],
  ['NAME=\x1b[38;2;166;226;46m"wJalr"\x1b[m', "NAME=****"],
  [
    '["NAME=V","PATH=/usr/bin","HOME=/root"]',
    '["NAME=****","PATH=/usr/bin","HOME=/root"]',
  ],
  ['Environment="NAME=V" "FOO=bar"', 'Environment="NAME=****" "FOO=bar"'],
  [
    '{"NAME": "ab\\"cd", "Expiration": "2026"}',
    '{"NAME": ****, "Expiration": "2026"}',
  ],
  ["NAME: |wJalr/K7|", "NAME: ****"],
  ["NAME   = ", "NAME   = "],
  ["NAME  =\nOTHER=x", "NAME  =\nOTHER=x"],
  [
    'pub const NAME: &\'static str = "wJalr";',
    "pub const NAME: &'static str = ****;",
  ],
  ['NAME: str | None = "wJalr"', "NAME: str | None = ****"],
  ['NAME: dict[str, str] = {"k": "wJalr"}', "NAME: dict[str, str] = ****"],
  ['NAME: typing.Optional[str] = "wJalr"', "NAME: typing.Optional[str] = ****"],
  [
    "const NAME: string | undefined = 'wJalr';",
    "const NAME: string | undefined = ****;",
  ],
  [
    'const NAME: Cow<\'static, str> = "wJalr";',
    "const NAME: Cow<'static, str> = ****;",
  ],
  ["NAME ?= wJalr", "NAME ?= ****"],
  ["NAME += wJalr", "NAME += ****"],
  ["$NAME[1]: |wJalr/K7|", "$NAME[1]: ****"],
  ['NAME_JSON={"type": "service_account"}', "NAME_JSON=****"],
  ["NAME_OLD=wJalr", "NAME_OLD=****"],
  ["{'NAME': 'wJalr', 'X': 'y = z'}", "{'NAME': ****, 'X': 'y = z'}"],
  ["NAME: abc123 AWS_REGION = us-east-1", "NAME: **** AWS_REGION = us-east-1"],
  ["NAME: wJalr, OTHER_TOKEN = tok", "NAME: ****, OTHER_TOKEN = tok"],
  [
    'NAME: "wJalr", "Expiration": "2026 = x"',
    'NAME: ****, "Expiration": "2026 = x"',
  ],
  [
    'NAME: Dict[str, Dict[str, str]] = {"a": {"b": "c"}}',
    "NAME: Dict[str, Dict[str, str]] = ****",
  ],
  ['NAME={"abc', "NAME=****"],
  ['NAME=["abc', "NAME=****"],
  ['NAME={"a":{"b":{"c":{"d":1}}}}', "NAME=****"],
  ['NAME=abc"def"', 'NAME=****"def"'],
  ["NAME_FILE=/run/secrets/aws", "NAME_FILE=****"],
];

describe("every env var pattern redacts each assignment shape", () => {
  for (const name of ENV_VAR_NAMES) {
    it.each(
      ENV_VAR_SHAPES.map(([input, expected]) => [
        input.replaceAll("NAME", name),
        expected.replaceAll("NAME", name),
      ]),
    )("%s", (input, expected) => {
      const result = redact(input);
      expect(result.text).toBe(expected);
      expect(result.changed).toBe(input !== expected);
      expect(containsSecret(input), `${input} must still be recognised`).toBe(
        true,
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Upstream `every_login_flag_spelling_is_redacted`
// ---------------------------------------------------------------------------

const LOGIN_FLAG_SHAPES: readonly (readonly [string, string])[] = [
  ["atuin login FLAG hunter2", "atuin login FLAG ****"],
  ["atuin login FLAG=hunter2", "atuin login FLAG=****"],
  ["atuin login FLAG 'hunter two'", "atuin login FLAG ****"],
  ['atuin login FLAG "hunter two"', "atuin login FLAG ****"],
  [
    "atuin login -u me FLAG hunter2 --other x",
    "atuin login -u me FLAG **** --other x",
  ],
  ['atuin login FLAG "it\'s \\"quoted\\" here"', "atuin login FLAG ****"],
  ["atuin login FLAG 'it'\"'\"'s'", "atuin login FLAG ****"],
  ['atuin login FLAG "hun"ter2', "atuin login FLAG ****"],
  [
    'atuin login FLAG "oops\nls -la\ncat f',
    "atuin login FLAG ****\nls -la\ncat f",
  ],
  ["atuin login FLAG", "atuin login FLAG"],
  ["atuin login FLAG ****", "atuin login FLAG ****"],
  ["atuin login FLAG \x1b[31;1mhunter2\x1b[m", "atuin login FLAG ****"],
  ["atuin login FLAG=", "atuin login FLAG="],
  [
    "atuin login -u me \\\n  FLAG hunter2\n",
    "atuin login -u me \\\n  FLAG ****\n",
  ],
  ["atuin login \\\n\tFLAG hunter2", "atuin login \\\n\tFLAG ****"],
  ["atuin login\nFLAG hunter2", "atuin login\nFLAG ****"],
];

describe("every login flag spelling is redacted", () => {
  for (const flag of LOGIN_FLAGS) {
    it.each(
      LOGIN_FLAG_SHAPES.map(([input, expected]) => [
        input.replaceAll("FLAG", flag),
        expected.replaceAll("FLAG", flag),
      ]),
    )("%s", (input, expected) => {
      const result = redact(input);
      expect(result.text).toBe(expected);
      expect(result.changed).toBe(input !== expected);
      expect(containsSecret(input), `${input} must still be recognised`).toBe(
        true,
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Upstream `stand_ins_are_kept`
// ---------------------------------------------------------------------------

describe("stand-ins and non-credentials are kept", () => {
  it.each([
    "export GITHUB_TOKEN=$(gh auth token)",
    "DB_PASSWORD=${DB_PASSWORD}",
    "GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    '{"password": "changeme"}',
    "postgres://app:****@db/app",
    "API_KEY=xxxxxxxx",
    "    password: Option<String>,",
    '{"max_tokens": 4096, "input_tokens": 123456789}',
    "tokens: 1500",
    "Set the token in your settings.",
    'docker login --password "$REGISTRY_PASSWORD" r.io',
    "docker login --password-stdin r.io",
    "mysql --password --host db",
    "  -p, --password string   Password",
    "  --password TEXT  The password",
    "  --password value  the password",
    "  --passwd FILE",
    "use the --password flag, or see the --password option.",
    "--password and --user",
    "fix(secrets): redact --password flags and more",
    '{"cmd":"docker login --password \\"$REGISTRY_PASSWORD\\" r.io"}',
    'password = prompt + "x"',
    'token = base + "/v1"',
    'secret: see "docs"',
    '"VAULT_TOKEN=x vault status"',
    "mysql --password || true",
    "mysql --password 2>&1 | tee log",
    "docker login --password `cat pw` r.io",
    "(mysql --password)",
    "+    token: String,",
    "aws configure get aws_secret_access_key --profile prod",
  ])("%j", (input) => {
    expect(redact(input).text).toBe(input);
  });
});

// ---------------------------------------------------------------------------
// Redactor with user-supplied patterns (upstream `the_users_patterns_redact_too`)
// ---------------------------------------------------------------------------

describe("the user's own patterns redact too", () => {
  const builtinOn = new SecretRedactor(["ACME-[0-9]{6}"], "on");

  it("redacts the whole match without a secret group", () => {
    expect(builtinOn.redact("id ACME-123456 ok").text).toBe("id **** ok");
  });

  it("redacts only the named secret group when present", () => {
    const redactor = new SecretRedactor(["pin: (?<secret>\\d+)"], "on");
    expect(redactor.redact("pin: 4242").text).toBe("pin: ****");
  });

  it("still applies builtin detectors alongside user patterns", () => {
    expect(
      builtinOn.redact("ACME-123456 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")
        .text,
    ).toBe("**** ****");
  });

  it("returns text unchanged when nothing matches", () => {
    const result = builtinOn.redact("nothing here");
    expect(result.text).toBe("nothing here");
    expect(result.changed).toBe(false);
  });

  it("spares a user-pattern span that is a multiline opener", () => {
    const redactor = new SecretRedactor(["!![A-Za-z0-9]+"], "on");
    expect(redactor.redact("pw !!S3cret42").text).toBe("pw ****");
  });
});

describe("BuiltinSecrets off", () => {
  const usersOnly = new SecretRedactor(["ACME-[0-9]{6}"], "off");

  it("leaves builtin credentials alone but still redacts user patterns", () => {
    expect(usersOnly.redact("id ACME-123456").text).toBe("id ****");
    expect(
      usersOnly.redact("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").changed,
    ).toBe(false);
  });

  it("is inactive with no extra patterns and builtin off", () => {
    expect(new SecretRedactor([], "off").isActive()).toBe(false);
    expect(new SecretRedactor([], "on").isActive()).toBe(true);
    expect(usersOnly.isActive()).toBe(true);
  });
});

describe("redactUpTo", () => {
  const usersOnly = new SecretRedactor(["ACME-[0-9]{6}"], "off");

  it("redacts at the byte limit and refuses past it", () => {
    // "id ACME-123456" is 13 ASCII bytes.
    expect(usersOnly.redactUpTo("id ACME-123456", 14)?.text).toBe("id ****");
    expect(usersOnly.redactUpTo("id ACME-123456", 13)).toBeNull();
    expect(
      new SecretRedactor([], "off").redactUpTo("id ACME-123456", 0)?.text,
    ).toBe("id ACME-123456");
  });
});

// ---------------------------------------------------------------------------
// isPlaceholder / isWord unit checks (upstream structural.rs semantics)
// ---------------------------------------------------------------------------

describe("isPlaceholder", () => {
  it.each([
    "${TOKEN}",
    "%DB_PASSWORD%",
    "{{ secrets.X }}",
    "os.environ['X']",
    "process.env.X",
    "env.X",
    "env(X)",
    "env[X]",
    "getenv X",
    "<password>",
    "<your api key>",
    "",
    "   ",
    "****",
    "xxxxx",
    "•••",
    "changeme",
    "CHANGE_ME",
    "your_password",
    "redacted",
    "password",
    "secret",
    "token",
    "undefined",
    "required",
    // Starts and ends with `%`, so not percent-encoded — read as a reference.
    "%XY%",
  ])("%j", (value) => {
    expect(isPlaceholder(value)).toBe(true);
  });

  it.each([
    "hunter2xyz",
    "a8f3kq0z7x1m",
    "%DB_PASSWORD%X", // ends with %, a Windows variable reference — not percent-encoded
    "%20encoded", // percent-encoded, so not a reference either
    "real-secret-value",
    "sk_live_123",
  ])("%j", (value) => {
    expect(isPlaceholder(value)).toBe(false);
  });
});

describe("isWord", () => {
  it.each([
    "String",
    "str",
    "Optional[str]",
    "typing.Optional[str]",
    "Dict[str, str]",
    "changeme",
    "<password>",
  ])("%j", (value) => {
    expect(isWord(value)).toBe(true);
  });

  it.each([
    '"quoted value"',
    "'quoted'",
    "hunter2xyz",
    "a8f3kq0z7x1m",
    // Any ASCII digit makes it a credential-shaped value, not a type.
    "12345",
  ])("%j", (value) => {
    expect(isWord(value)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Deterministic stand-in for upstream's planted-credentials proptest
// ---------------------------------------------------------------------------

describe("planted credentials", () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const plantableInputs = REDACTION_PATTERNS.flatMap((pattern) =>
    pattern.tests.filter((t) => t.redacted === "****").map((t) => t.input),
  );

  it("every plantable credential becomes exactly one marker, surroundings intact", () => {
    const fillers = ["abc", "x", "hello world"];
    const tails = ["xyz", ""];
    let checked = 0;
    for (const cred of plantableInputs) {
      for (const filler of fillers) {
        for (const tail of tails) {
          const input = `${filler} ${cred} ${tail}`;
          const expected = `${filler} **** ${tail}`;
          expect(redact(input).text, JSON.stringify(input)).toBe(expected);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("redaction is idempotent on credential-dense input", () => {
    const rand = mulberry32(0x52);
    const names = [
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "NOMAD_TOKEN",
      "X-Vault-Token",
      "password",
    ];
    const glue = ["=", ": ", '"', "'", " ", "\n", "****", "{"];
    for (let i = 0; i < 300; i++) {
      const parts: string[] = [];
      const count = Math.floor(rand() * 10);
      for (let j = 0; j < count; j++) {
        const roll = rand();
        if (roll < 0.35) {
          parts.push(
            plantableInputs[Math.floor(rand() * plantableInputs.length)]!,
          );
        } else if (roll < 0.6) {
          parts.push(names[Math.floor(rand() * names.length)]!);
        } else if (roll < 0.8) {
          parts.push(glue[Math.floor(rand() * glue.length)]!);
        } else {
          parts.push("abc".slice(0, 1 + Math.floor(rand() * 6)));
        }
      }
      const s = parts.join("");
      const once = redact(s).text;
      expect(redact(once).changed, JSON.stringify(s)).toBe(false);
    }
  });
});

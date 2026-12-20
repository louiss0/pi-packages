import { describe, expect, it } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { type FamilyProfile, validateProfile } from "#src/models/profiles";
import { SHIPPED_PROFILES } from "#src/models/profiles";
import { type RoutingContext, routeModel } from "#src/models/router";
import { SHIPPED_STRATEGIES, strategiesByFamily } from "#src/models/strategy";

const strategies = strategiesByFamily(SHIPPED_STRATEGIES);

/** A model in the catalogue's shape. */
function model(provider: string, id: string): Model<any> {
  return { provider, id, name: id } as Model<any>;
}

/** A routing context over the given available models and profiles. */
function context(
  available: Model<any>[],
  profiles: FamilyProfile[] = SHIPPED_PROFILES as FamilyProfile[],
): RoutingContext {
  return {
    available,
    profiles: new Map(profiles.map((profile) => [profile.family, profile])),
    strategies,
  };
}

/** The profiles the package ships, as a map. */
function shippedProfiles(): Map<string, FamilyProfile> {
  return new Map(
    (SHIPPED_PROFILES as FamilyProfile[]).map((profile) => [
      profile.family,
      profile,
    ]),
  );
}

describe("the shipped profiles", () => {
  it("are valid against the shipped strategies", () => {
    for (const profile of SHIPPED_PROFILES as FamilyProfile[]) {
      expect({
        family: profile.family,
        problems: validateProfile(profile, strategies.get(profile.family)),
      }).toEqual({ family: profile.family, problems: [] });
    }
  });

  it("cover the nine agreed families", () => {
    expect([...shippedProfiles().keys()].sort()).toEqual([
      "claude",
      "deepseek",
      "gemini",
      "glm",
      "gpt",
      "hy",
      "mimo",
      "minimax",
      "qwen",
    ]);
  });
});

describe("validateProfile", () => {
  it.each([
    { family: "gpt", group: "size", tiers: [] },
    { family: "gpt", group: "size", tiers: [{ tier: "sol" }] },
    {
      family: "gpt",
      group: "size",
      tiers: [
        { tier: "sol", size: "L" },
        { tier: "sol", size: "M" },
      ],
    },
    { family: "gpt", group: "size", tiers: [{ tier: "gpt-7-sol", size: "L" }] },
    { family: "gpt", group: "size", tiers: [{ tier: "7", size: "L" }] },
  ] as FamilyProfile[])("rejects unusable family ladders: %j", (profile) => {
    expect(
      validateProfile(profile, strategies.get(profile.family)).length,
    ).toBeGreaterThan(0);
  });
});

describe("routeModel", () => {
  it("keeps review at the parent's size instead of stepping down", () => {
    const parent = model("anthropic", "claude-opus-4-5");
    const outcome = routeModel(
      parent,
      context([parent, model("anthropic", "claude-sonnet-4-5")]),
      "reviewer",
    );
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect(outcome.modelId).toBe("claude-opus-4-5");
    expect(outcome.reason).toContain("reviewer targets L");
  });

  it.each([
    ["worker", "claude-opus-4-5", "claude-sonnet-4-5", "M"],
    ["researcher", "claude-opus-4-5", "claude-haiku-4-5", "S"],
    ["explore", "claude-sonnet-4-5", "claude-haiku-4-5", "S"],
    ["debug", "claude-haiku-4-5", "claude-sonnet-4-5", "M"],
    ["reviewer", "claude-sonnet-4-5", "claude-sonnet-4-5", "M"],
    ["worker", "claude-haiku-4-5", "claude-haiku-4-5", "S"],
    ["custom-editor", "claude-opus-4-5", "claude-sonnet-4-5", "M"],
    ["reviewer", "claude-opus-4-5-20251101", "claude-opus-4-5", "L"],
  ])("%s from %s selects %s (size %s)", (role, parentId, expected, target) => {
    const available = [
      "claude-opus-4-5",
      "claude-sonnet-4-5",
      "claude-haiku-4-5",
    ].map((id) => model("anthropic", id));
    const outcome = routeModel(
      model("anthropic", parentId),
      context(available),
      role,
    );
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect([outcome.provider, outcome.modelId]).toEqual([
      "anthropic",
      expected,
    ]);
    expect(outcome.reason).toContain(`${role} targets ${target}`);
  });

  it.each([
    ["openai", "gpt-6-astra", "worker", "gpt-6-sol", "L"],
    ["openai", "gpt-6-astra", "reviewer", "gpt-6-astra", "XL"],
    ["anthropic", "claude-fable-7", "worker", "claude-opus-7", "L"],
    ["anthropic", "claude-fable-7", "reviewer", "claude-fable-7", "XL"],
    ["anthropic", "claude-fable-7", "debug", "claude-sonnet-7", "M"],
    ["anthropic", "claude-fable-7", "explore", "claude-haiku-7", "S"],
    ["anthropic", "claude-fable-7", "researcher", "claude-haiku-7", "S"],
    ["anthropic", "claude-fable-7", "custom-editor", "claude-opus-7", "L"],
    ["openai", "gpt-6-sol", "reviewer", "gpt-6-sol", "L"],
    ["openai", "gpt-5.6-luna", "debug", "gpt-5.6-terra", "M"],
    ["openai", "gpt-5.6-terra", "debug", "gpt-5.6-terra", "M"],
    ["openai", "gpt-5.4", "researcher", "gpt-5.4-luna", "S"],
    ["openai", "gpt-5.4-nano", "worker", "gpt-5.4-luna", "S"],
    ["qwen-token-plan", "qwen3.7-max", "worker", "qwen3.7-plus", "M"],
    ["minimax", "MiniMax-M3.1", "debug", "MiniMax-M3.1-flash", "worker"],
    [
      "minimax",
      "MiniMax-M3.1-flash",
      "reviewer",
      "MiniMax-M3.1-highspeed",
      "planner",
    ],
    ["xiaomi", "mimo-v2.6-pro", "worker", "mimo-v2.6-flash", "worker"],
    [
      "xiaomi",
      "mimo-v2.6-flash",
      "reviewer",
      "mimo-v2.6-pro-ultraspeed",
      "planner",
    ],
    ["zai", "glm-5.3", "worker", "glm-5.3-flash", "worker"],
    ["zai", "glm-5.3-flash", "reviewer", "glm-5.3", "planner"],
    ["tencent", "hy3", "worker", "hy3-flash", "worker"],
    ["tencent", "hy3-flash", "reviewer", "hy3", "planner"],
    ["tencent", "hy4", "worker", "hy4-flash", "worker"],
    ["tencent", "hy4-flash", "reviewer", "hy4", "planner"],
    ["deepseek", "deepseek-v4-pro", "reviewer", "deepseek-v4-pro", "planner"],
  ])(
    "%s/%s routes %s to %s (%s)",
    (provider, parentId, role, expected, target) => {
      // Materialize this test's exact release, not a runtime release catalogue.
      const strategy = [...strategies.values()].find((candidate) =>
        candidate.belongs(parentId),
      );
      const version = strategy?.parse(parentId)?.version;
      if (!strategy || !version) throw new Error("Unparseable fixture");
      const available = (
        shippedProfiles().get(strategy.family)?.tiers ?? []
      ).map((tier) => model(provider, strategy.construct(version, tier.tier)));
      const outcome = routeModel(
        model(provider, parentId),
        context(available),
        role,
      );
      expect(outcome.kind).toBe("routed");
      if (outcome.kind !== "routed") return;
      expect([outcome.provider, outcome.modelId]).toEqual([provider, expected]);
      expect(outcome.reason).toContain(`${role} targets ${target}`);
    },
  );

  it.each(["worker", "explore", "researcher", "debug"])(
    "retains DeepSeek when %s has no worker role",
    (role) => {
      const parent = model("deepseek", "deepseek-v4-pro");
      const outcome = routeModel(parent, context([parent]), role);
      expect(outcome.kind).toBe("retained");
      if (outcome.kind !== "retained") return;
      expect(outcome.model).toBe(parent);
      expect(outcome.reason).toContain(`${role} targets worker`);
    },
  );

  it.each([
    ["worker", ["claude-fable-7", "claude-sonnet-7"], "claude-sonnet-7", "L"],
    ["reviewer", ["claude-opus-7", "claude-sonnet-7"], "claude-opus-7", "XL"],
  ])(
    "falls back below an unavailable XL-parent %s target",
    (role, ids, expected, target) => {
      const outcome = routeModel(
        model("anthropic", "claude-fable-7"),
        context(ids.map((id) => model("anthropic", id))),
        role,
      );
      expect(outcome).toMatchObject({ kind: "routed", modelId: expected });
      expect(outcome.reason).toContain(`${role} targets ${target}`);
    },
  );

  it("does not fall back upward to XL for a lower-size target", () => {
    const parent = model("anthropic", "claude-fable-7");
    expect(routeModel(parent, context([parent]), "worker")).toMatchObject({
      kind: "retained",
      model: parent,
      reason: expect.stringContaining("worker targets L"),
    });
  });

  it("walks down versions when the parent's version has no target", () => {
    const parent = model("anthropic", "claude-fable-7");
    expect(
      routeModel(
        parent,
        context([model("anthropic", "claude-opus-6")]),
        "worker",
      ),
    ).toMatchObject({
      kind: "routed",
      modelId: "claude-opus-6",
      tier: "claude 6 tier opus",
    });
  });

  it("keeps walking majors until a runnable version is found", () => {
    const parent = model("anthropic", "claude-fable-7");
    expect(
      routeModel(
        parent,
        context([model("anthropic", "claude-opus-5")]),
        "worker",
      ),
    ).toMatchObject({
      kind: "routed",
      modelId: "claude-opus-5",
      tier: "claude 5 tier opus",
    });
  });

  it("restarts previous majors at the parent's own minor", () => {
    const parent = model("openai", "gpt-6.0-sol");
    expect(
      routeModel(parent, context([model("openai", "gpt-5.9-terra")]), "worker"),
    ).toMatchObject({ kind: "retained", model: parent });
    expect(
      routeModel(parent, context([model("openai", "gpt-5.0-terra")]), "worker"),
    ).toMatchObject({ kind: "routed", modelId: "gpt-5.0-terra" });
  });

  it("steps down one size in the parent's own version", () => {
    const outcome = routeModel(
      model("openai", "gpt-5.6-sol"),
      context([
        model("openai", "gpt-5.6-sol"),
        model("openai", "gpt-5.6-terra"),
      ]),
    );
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect(outcome.modelId).toBe("gpt-5.6-terra");
    expect(outcome.tier).toBe("gpt 5.6 tier terra");
  });

  it("constructs the exact base identity rather than a dated snapshot", () => {
    const outcome = routeModel(
      model("anthropic", "claude-opus-4-5"),
      context([
        model("anthropic", "claude-opus-4-5"),
        model("anthropic", "claude-sonnet-4-5"),
        model("anthropic", "claude-sonnet-4-5-20250929"),
      ]),
    );
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect(outcome.modelId).toBe("claude-sonnet-4-5");
  });

  it("walks past a tier the session cannot run", () => {
    const outcome = routeModel(
      model("openai", "gpt-5.6-sol"),
      context([
        model("openai", "gpt-5.6-sol"),
        model("openai", "gpt-5.6-luna"),
      ]),
    );
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect(outcome.modelId).toBe("gpt-5.6-luna");
  });

  it("never routes through obsolete tier-level fallbacks", () => {
    const parent = model("openai", "gpt-6.1-sol");
    const otherVersion = model("openai", "gpt-6-luna");
    const legacyLinks = { fallbacks: [{ version: "6", tier: "luna" }] };
    const profile: FamilyProfile = {
      family: "gpt",
      group: "size",
      tiers: [
        { tier: "sol", size: "L", ...legacyLinks },
        { tier: "luna", size: "S" },
      ],
    };
    const outcome = routeModel(
      parent,
      context([parent, otherVersion], [profile]),
      "worker",
    );
    expect(outcome.kind).toBe("retained");
    if (outcome.kind !== "retained") return;
    expect(outcome.model).toBe(parent);
    expect(outcome.reason).toContain("6.1");
  });

  it("never invents a route the version walk does not produce", () => {
    const profile: FamilyProfile = {
      family: "gpt",
      group: "size",
      tiers: [
        { tier: "sol", size: "L" },
        { tier: "luna", size: "S" },
      ],
    };
    const outcome = routeModel(
      model("openai", "gpt-6.1-sol"),
      context(
        [model("openai", "gpt-6.1-sol"), model("openai", "gpt-6-luna")],
        [profile],
      ),
    );
    expect(outcome.kind).toBe("retained");
  });

  it("keeps the parent's model when no target or cheaper rung is runnable", () => {
    const parent = model("anthropic", "claude-opus-4-5");
    const outcome = routeModel(parent, context([parent]));
    expect(outcome.kind).toBe("retained");
    if (outcome.kind !== "retained") return;
    expect(outcome.model).toBe(parent);
    expect(outcome.reason).toContain("worker targets M");
    expect(outcome.reason).toContain("keeping claude-opus-4-5");
  });

  it("keeps the parent's model when its family has no profile", () => {
    const parent = model("openai", "gpt-6.1-sol");
    const outcome = routeModel(parent, context([parent], []));
    expect(outcome.kind).toBe("retained");
    if (outcome.kind !== "retained") return;
    expect(outcome.reason).toContain("no profile");
  });

  it("retains when a new version has no runnable target", () => {
    const parent = model("openai", "gpt-4.1");
    const outcome = routeModel(parent, context([parent]));
    expect(outcome.kind).toBe("retained");
    if (outcome.kind !== "retained") return;
    expect(outcome.reason).toContain(
      "no runnable target or cheaper tier in gpt 4.1",
    );
  });

  it("keeps a parent it cannot place in a family", () => {
    const parent = model("acme", "wonder-model-9");
    const outcome = routeModel(parent, context([parent]), "worker");
    expect(outcome.kind).toBe("retained");
    if (outcome.kind !== "retained") return;
    expect(outcome.model).toBe(parent);
    expect(outcome.reason).toContain("worker targets");
    expect(outcome.reason).toContain("unknown family");
  });

  it("keeps the parent's model when there is no parent", () => {
    const outcome = routeModel(undefined, context([]), "reviewer");
    expect(outcome.kind).toBe("retained");
    if (outcome.kind === "retained")
      expect(outcome.reason).toContain("reviewer targets");
  });

  it("steps down a Claude line within its version", () => {
    const outcome = routeModel(
      model("anthropic", "claude-opus-5"),
      context([
        model("anthropic", "claude-opus-5"),
        model("anthropic", "claude-sonnet-5"),
      ]),
    );
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect(outcome.modelId).toBe("claude-sonnet-5");
  });

  it.each([
    ["worker", "gemini-2.5-hydrogen", "S"],
    ["explore", "gemini-2.5-hydrogen", "S"],
    ["researcher", "gemini-2.5-hydrogen", "S"],
    ["debug", "gemini-2.5-argon", "M"],
    ["custom-role", "gemini-2.5-hydrogen", "S"],
  ])("%s selects the Gemini chemical size target", (role, expected, size) => {
    const parent = model("google", "gemini-2.5-hydrogen");
    const outcome = routeModel(
      parent,
      context([
        model("google", "gemini-2.5-krypton"),
        model("google", "gemini-2.5-carbon"),
        model("google", "gemini-2.5-argon"),
        parent,
      ]),
      role,
    );
    expect(outcome).toMatchObject({ kind: "routed", modelId: expected });
    expect(outcome.reason).toContain(`${role} targets ${size}`);
  });

  it("routes a Krypton worker to same-version Carbon", () => {
    const parent = model("google", "gemini-4-krypton");
    expect(
      routeModel(
        parent,
        context([
          parent,
          model("google", "gemini-4-carbon"),
          model("google", "gemini-5-carbon"),
        ]),
        "worker",
      ),
    ).toMatchObject({ kind: "routed", modelId: "gemini-4-carbon" });
  });

  it.each([
    "gemini-2.5-pro-preview",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
  ])("retains unsupported Gemini Pro or Flash parent %s", (parentId) => {
    const parent = model("google", parentId);
    const outcome = routeModel(
      parent,
      context([
        parent,
        model("google", "gemini-2.5-pro"),
        model("google", "gemini-2.5-flash-lite"),
        model("google", "gemini-2.5-hydrogen"),
      ]),
      "worker",
    );
    expect(outcome).toMatchObject({ kind: "retained", model: parent });
    expect(outcome.reason).toContain("unknown family");
  });

  it.each([
    ["minimax", "MiniMax-M3", "worker", "MiniMax-M3.1-flash", "worker"],
    ["minimax", "MiniMax-M2.7", "explore", "MiniMax-M3.1-flash", "worker"],
  ])(
    "%s/%s retains rather than crossing versions for %s",
    (provider, parentId, role, otherVersionId, target) => {
      const parent = model(provider, parentId);
      const outcome = routeModel(
        parent,
        context([parent, model(provider, otherVersionId)]),
        role,
      );
      expect(outcome.kind).toBe("retained");
      if (outcome.kind !== "retained") return;
      expect(outcome.model).toBe(parent);
      expect(outcome.reason).toContain(`${role} targets ${target}`);
    },
  );

  it.each([
    ["qwen-token-plan", "qwen3.7-max", "worker", "qwen3.6-plus", "M"],
    ["qwen-token-plan", "qwen3.7-plus", "worker", "qwen3.6-flash", "S"],
    ["openai", "gpt-6.1-sol", "worker", "gpt-6.0-terra", "M"],
    ["openai", "gpt-6.1-sol", "worker", "gpt-5.1-terra", "M"],
    ["openai", "gpt-6.1-astra", "debug", "gpt-6.0-terra", "M"],
    ["openai", "gpt-6.1-astra", "debug", "gpt-5.1-terra", "M"],
  ])(
    "%s/%s walks down versions for %s to %s (%s)",
    (provider, parentId, role, expected, target) => {
      const parent = model(provider, parentId);
      const outcome = routeModel(
        parent,
        context([parent, model(provider, expected)]),
        role,
      );
      expect(outcome.kind).toBe("routed");
      if (outcome.kind !== "routed") return;
      expect([outcome.provider, outcome.modelId]).toEqual([provider, expected]);
      expect(outcome.reason).toContain(`${role} targets ${target}`);
      expect(outcome.reason).toContain("below");
    },
  );

  it("retains a bare Gemini parent whose tier is unknown", () => {
    const parent = model("google", "gemini-3");
    expect(
      routeModel(
        parent,
        context([parent, model("google", "gemini-3-hydrogen")]),
        "explore",
      ),
    ).toMatchObject({ kind: "retained", model: parent });
  });

  it("tries a cheaper rung in the same version when the target is unavailable", () => {
    const parent = model("openai", "gpt-5.4-pro");
    const outcome = routeModel(
      parent,
      context([
        parent,
        model("openai", "gpt-5.4-nano"),
        model("openai", "gpt-5.5-pro"),
      ]),
      "worker",
    );
    expect(outcome.kind).toBe("routed");
    if (outcome.kind !== "routed") return;
    expect([outcome.provider, outcome.modelId]).toEqual([
      "openai",
      "gpt-5.4-nano",
    ]);
    expect(outcome.reason).toContain("worker targets S");
  });

  it("borrows a chemical model from a lower version when it is reachable", () => {
    const parent = model("google", "gemini-3.7-krypton");
    const outcome = routeModel(
      parent,
      context([model("google", "gemini-2.5-carbon")]),
      "worker",
    );
    expect(outcome).toMatchObject({
      kind: "routed",
      modelId: "gemini-2.5-carbon",
    });
    if (outcome.kind !== "routed") return;
    expect(outcome.reason).toContain("worker targets L");
  });

  it("never chooses a model the session cannot run", () => {
    const outcome = routeModel(
      model("openai", "gpt-5.6-sol"),
      context([model("openai", "gpt-5.6-sol")]),
    );
    expect(outcome.kind).toBe("retained");
  });
});

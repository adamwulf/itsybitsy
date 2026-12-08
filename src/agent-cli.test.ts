import { test, expect, describe } from "bun:test";
import { kernelSandboxStatus, metadataCliOrClaude, resolveCli, isCodexModel, parseModel, mapEffortForCodex, mapEffortForAgy, agySlugHasEffort, isAgyDefaultModel, AGY_DEFAULT_MODEL, KNOWN_CLIS, type AgentCli } from "./agent-cli";
import { isValidModel } from "./validation";

describe("parseModel", () => {
  describe("split on first colon, model is greedy-to-end (SPEC §5.1)", () => {
    test("simple claude alias", () => {
      expect(parseModel("claude:opus")).toEqual({ cli: "claude", model: "opus" });
    });

    test("dotted-dashed full claude model name", () => {
      expect(parseModel("claude:claude-opus-4-7")).toEqual({
        cli: "claude",
        model: "claude-opus-4-7",
      });
    });

    test("codex model", () => {
      expect(parseModel("codex:gpt-5.1-codex")).toEqual({
        cli: "codex",
        model: "gpt-5.1-codex",
      });
    });

    test("Fugu selector", () => {
      expect(parseModel("fugu:fugu-ultra")).toEqual({ cli: "fugu", model: "fugu-ultra" });
    });

    test("LM Studio selects Codex and preserves the server's model ID", () => {
      const model = "LMStudio :Vendor/Model @ local:2";
      expect(parseModel(model)).toEqual({ cli: "lmstudio", model: "Vendor/Model @ local:2" });
      expect(isCodexModel(model)).toBe(true);
      expect(isValidModel(model)).toBe(true);
    });

    test.each(["lmstudio:", "lmstudio: ", "lmstudio:vendor\nmodel", "lmstudio:bad\u001b[0m", "lmstudio:,a", "lmstudio:a, ,b", "lmstudio:a,"])(
      "rejects an invalid LM Studio model ID (%s)", (model) => {
        expect(() => parseModel(model)).toThrow(/Invalid LM Studio model ID/);
      },
    );

    test("codex prefix variants", () => {
      expect(parseModel("codex:gpt-5-codex")).toEqual({
        cli: "codex",
        model: "gpt-5-codex",
      });
      expect(parseModel("codex:o3")).toEqual({ cli: "codex", model: "o3" });
      expect(parseModel("codex:o3-mini")).toEqual({ cli: "codex", model: "o3-mini" });
      expect(parseModel("codex:o4-mini")).toEqual({ cli: "codex", model: "o4-mini" });
    });

    test("greedy model preserves embedded colons (split on FIRST colon only)", () => {
      expect(parseModel("claude:weird:value")).toEqual({
        cli: "claude",
        model: "weird:value",
      });
      expect(parseModel("codex:a:b:c")).toEqual({
        cli: "codex",
        model: "a:b:c",
      });
    });

    test("cli half taken literally — boundary-aware prefix logic deleted; the cli is the cli", () => {
      // The old prefix table would have routed `o35`/`o3x` to claude. Now they
      // are simply the model half of a `codex:` qualified string — the cli is
      // explicitly "codex" so there is no inference at all.
      expect(parseModel("codex:o35")).toEqual({ cli: "codex", model: "o35" });
      expect(parseModel("codex:o3x")).toEqual({ cli: "codex", model: "o3x" });
      expect(parseModel("codex:gpt-5-codexx")).toEqual({
        cli: "codex",
        model: "gpt-5-codexx",
      });
    });

    test("model half is preserved verbatim (case sensitive)", () => {
      expect(parseModel("claude:Sonnet").model).toBe("Sonnet");
      expect(parseModel("codex:GPT-5-Codex").model).toBe("GPT-5-Codex");
    });
  });

  describe("cli half is case-insensitive + whitespace-trimmed; model half is not", () => {
    test("uppercase cli", () => {
      expect(parseModel("CLAUDE:opus")).toEqual({ cli: "claude", model: "opus" });
      expect(parseModel("CODEX:o3")).toEqual({ cli: "codex", model: "o3" });
    });

    test("mixed-case cli", () => {
      expect(parseModel("Claude:opus")).toEqual({ cli: "claude", model: "opus" });
      expect(parseModel("Codex:o3-mini")).toEqual({ cli: "codex", model: "o3-mini" });
    });

    test("whitespace around the cli is trimmed", () => {
      expect(parseModel("  claude:opus")).toEqual({ cli: "claude", model: "opus" });
      expect(parseModel("\tcodex:o3")).toEqual({ cli: "codex", model: "o3" });
    });

    test("whitespace INSIDE / AFTER the model half is preserved verbatim", () => {
      // The model half is sliced from the first colon to end of string; only
      // the cli half is trimmed.
      expect(parseModel("claude: opus")).toEqual({ cli: "claude", model: " opus" });
      expect(parseModel("codex:gpt ")).toEqual({ cli: "codex", model: "gpt " });
    });
  });

  describe("throws on bare names (D1/D5: no back-compat)", () => {
    const bareNames = [
      "opus",
      "sonnet",
      "haiku",
      "claude-opus-4-8",
      "claude-sonnet-4-6",
      "claude-haiku-4-5-20251001",
      "gpt-5-codex",
      "gpt-5.1-codex",
      "o3",
      "o3-mini",
      "o4-mini",
      "gpt-4",
      "gemini-pro",
      "totally-made-up-model",
    ];
    for (const m of bareNames) {
      test(`'${m}' throws (missing colon)`, () => {
        expect(() => parseModel(m)).toThrow();
      });
    }
  });

  describe("throws on missing colon", () => {
    test("empty string throws", () => {
      expect(() => parseModel("")).toThrow();
    });
    test("whitespace-only throws", () => {
      expect(() => parseModel("   ")).toThrow();
    });
    test("bare alphanumeric throws", () => {
      expect(() => parseModel("opus")).toThrow();
    });
  });

  describe("throws on malformed cli", () => {
    test("cli starting with a digit throws", () => {
      expect(() => parseModel("1bad:foo")).toThrow(/Malformed CLI/);
    });
    test("cli starting with a dash throws", () => {
      expect(() => parseModel("-bad:foo")).toThrow(/Malformed CLI/);
    });
    test("cli containing a dot throws (dot is not in the cli alphabet)", () => {
      expect(() => parseModel("c.l.i:foo")).toThrow(/Malformed CLI/);
    });
    test("empty cli (string starts with colon) throws", () => {
      expect(() => parseModel(":foo")).toThrow(/Malformed CLI/);
    });
  });

  describe("throws on unknown cli (D6: hard-reject)", () => {
    test("gemini:foo throws with the D6 message", () => {
      expect(() => parseModel("gemini:foo")).toThrow(
        /Unknown CLI 'gemini' in model 'gemini:foo'; known: claude, codex/,
      );
    });
    test("openai:gpt-4 throws", () => {
      expect(() => parseModel("openai:gpt-4")).toThrow(/Unknown CLI 'openai'/);
    });
    test("aider:foo throws", () => {
      expect(() => parseModel("aider:foo")).toThrow(/Unknown CLI 'aider'/);
    });
    test("d6 message lists known CLIs", () => {
      expect(() => parseModel("anthropic:opus")).toThrow(/known: claude, codex/);
    });
  });

  describe("KNOWN_CLIS membership", () => {
    test("contains all model selector prefixes", () => {
      expect(KNOWN_CLIS).toEqual(new Set(["claude", "codex", "fugu", "agy", "lmstudio"]));
    });
  });

  describe("agy selector (SPEC-ANTIGRAVITY-CLI.md D1)", () => {
    test("parseModel resolves an agy Gemini slug verbatim", () => {
      expect(parseModel("agy:gemini-3.7-flash-low")).toEqual({
        cli: "agy",
        model: "gemini-3.7-flash-low",
      });
    });
    test("parseModel resolves an agy Claude-backed slug verbatim", () => {
      expect(parseModel("agy:claude-sonnet-4-6")).toEqual({
        cli: "agy",
        model: "claude-sonnet-4-6",
      });
    });
    test("the unknown-cli message lists agy", () => {
      expect(() => parseModel("gemini:foo")).toThrow(/known: claude, codex, fugu, agy/);
    });
    test("resolveCli returns agy for an agy string", () => {
      expect(resolveCli("agy:gemini-3.1-pro-high")).toBe("agy");
    });
    test("isCodexModel is false for an agy string", () => {
      expect(isCodexModel("agy:gemini-3.7-flash-low")).toBe(false);
    });
  });
});

describe("resolveCli (thin wrapper over parseModel)", () => {
  describe("returns claude for qualified claude strings", () => {
    const claudeModels = [
      "claude:claude",
      "claude:opus",
      "claude:sonnet",
      "claude:haiku",
      "claude:claude-opus-4-8",
      "claude:claude-sonnet-4-6",
      "claude:claude-haiku-4-5-20251001",
    ];
    for (const model of claudeModels) {
      test(`'${model}' -> claude`, () => {
        expect(resolveCli(model)).toBe("claude");
      });
    }
  });

  describe("returns codex for qualified codex strings", () => {
    const codexModels = [
      "codex:gpt-5-codex",
      "codex:gpt-5.1-codex",
      "codex:gpt-5.1-codex-max",
      "codex:gpt-5.1-codex-min",
      "codex:gpt-5.1-codex-mini",
      "codex:o3",
      "codex:o3-mini",
      "codex:o3-pro",
      "codex:o4-mini",
      "codex:o4-mini-high",
      "codex:o4-mini-2025-04-16",
      "codex:o35",
      "codex:gpt-5-codexx",
    ];
    for (const model of codexModels) {
      test(`'${model}' -> codex`, () => {
        expect(resolveCli(model)).toBe("codex");
      });
    }
  });

  describe("throws on bare names (no back-compat)", () => {
    const bare = ["opus", "sonnet", "gpt-5-codex", "o3", ""];
    for (const m of bare) {
      test(`'${JSON.stringify(m)}' throws`, () => {
        expect(() => resolveCli(m)).toThrow();
      });
    }
  });

  describe("case-insensitive cli", () => {
    const cases: ReadonlyArray<[string, AgentCli]> = [
      ["CLAUDE:opus", "claude"],
      ["Codex:o3", "codex"],
      ["CoDeX:GPT-5-Codex", "codex"],
    ];
    for (const [input, expected] of cases) {
      test(`'${input}' -> ${expected}`, () => {
        expect(resolveCli(input)).toBe(expected);
      });
    }
  });

  test("return type is the AgentCli union", () => {
    const cli: AgentCli = resolveCli("claude:opus");
    expect(cli === "claude" || cli === "codex").toBe(true);
  });
});

describe("isCodexModel (thin wrapper over parseModel)", () => {
  test("true for qualified codex models", () => {
    expect(isCodexModel("codex:gpt-5-codex")).toBe(true);
    expect(isCodexModel("codex:o3")).toBe(true);
    expect(isCodexModel("codex:o3-mini")).toBe(true);
    expect(isCodexModel("codex:o4-mini")).toBe(true);
    expect(isCodexModel("codex:gpt-5.1-codex-max")).toBe(true);
  });

  test("false for qualified claude models", () => {
    expect(isCodexModel("claude:opus")).toBe(false);
    expect(isCodexModel("claude:sonnet")).toBe(false);
    expect(isCodexModel("claude:claude-opus-4-8")).toBe(false);
  });

  test("throws on bare names", () => {
    expect(() => isCodexModel("opus")).toThrow();
    expect(() => isCodexModel("gpt-5-codex")).toThrow();
    expect(() => isCodexModel("o3")).toThrow();
    expect(() => isCodexModel("")).toThrow();
  });

  test("throws on unknown cli", () => {
    expect(() => isCodexModel("gemini:foo")).toThrow(/Unknown CLI 'gemini'/);
  });

  test("case-insensitive cli", () => {
    expect(isCodexModel("CODEX:o3")).toBe(true);
    expect(isCodexModel("CLAUDE:opus")).toBe(false);
  });
});

describe("isCodexModel and resolveCli agree on qualified inputs", () => {
  const samples = [
    "claude:opus",
    "claude:sonnet",
    "claude:claude-opus-4-8",
    "codex:gpt-5-codex",
    "codex:gpt-5.1-codex",
    "codex:gpt-5.1-codex-max",
    "codex:gpt-5.1-codex-mini",
    "codex:o3",
    "codex:o3-mini",
    "codex:o3-pro",
    "codex:o4-mini",
    "codex:o35",
    "codex:gpt-5-codexx",
    "CODEX:O3",
    "Claude:opus",
  ];
  for (const model of samples) {
    test(`consistent for '${model}'`, () => {
      const expected: AgentCli = isCodexModel(model) ? "codex" : "claude";
      expect(resolveCli(model)).toBe(expected);
    });
  }
});

describe("mapEffortForCodex — collapse the itsybitsy 5-level scale to codex's low/medium/high", () => {
  test("low and medium pass through unchanged", () => {
    expect(mapEffortForCodex("low")).toBe("low");
    expect(mapEffortForCodex("medium")).toBe("medium");
  });

  test("high, xhigh, and max all map to codex 'high' (codex has no xhigh/max)", () => {
    expect(mapEffortForCodex("high")).toBe("high");
    expect(mapEffortForCodex("xhigh")).toBe("high");
    expect(mapEffortForCodex("max")).toBe("high");
  });

  test("the default effort ('xhigh') lands on codex 'high'", () => {
    // Belt-and-suspenders: the shared default is xhigh, so a codex agent with
    // no explicit override must resolve to codex 'high'.
    expect(mapEffortForCodex("xhigh")).toBe("high");
  });

  test("unrecognized input falls back to 'high'", () => {
    // Never expected to fire (callers validate with isValidEffort first), but
    // the mapping must be total — an unmapped value must not become undefined.
    expect(mapEffortForCodex("")).toBe("high");
    expect(mapEffortForCodex("bogus")).toBe("high");
  });
});

describe("mapEffortForAgy — same collapse table as codex (SPEC-ANTIGRAVITY-CLI.md D1)", () => {
  test("low and medium pass through unchanged", () => {
    expect(mapEffortForAgy("low")).toBe("low");
    expect(mapEffortForAgy("medium")).toBe("medium");
  });
  test("high, xhigh, and max all map to 'high'", () => {
    expect(mapEffortForAgy("high")).toBe("high");
    expect(mapEffortForAgy("xhigh")).toBe("high");
    expect(mapEffortForAgy("max")).toBe("high");
  });
  test("unrecognized input falls back to 'high' (mapping is total)", () => {
    expect(mapEffortForAgy("")).toBe("high");
    expect(mapEffortForAgy("bogus")).toBe("high");
  });
  test("agrees with mapEffortForCodex on every itsybitsy level", () => {
    for (const level of ["low", "medium", "high", "xhigh", "max", "", "bogus"]) {
      expect(mapEffortForAgy(level)).toBe(mapEffortForCodex(level));
    }
  });
});

describe("agySlugHasEffort — detect a trailing -low/-medium/-high on an agy slug", () => {
  test("true for Gemini slugs that encode effort", () => {
    expect(agySlugHasEffort("gemini-3.7-flash-low")).toBe(true);
    expect(agySlugHasEffort("gemini-3.7-flash-medium")).toBe(true);
    expect(agySlugHasEffort("gemini-3.1-pro-high")).toBe(true);
  });
  test("false for slugs without a trailing effort segment", () => {
    expect(agySlugHasEffort("claude-sonnet-4-6")).toBe(false);
    expect(agySlugHasEffort("claude-opus-4-6-thinking")).toBe(false);
    expect(agySlugHasEffort("gemini-3.7-flash")).toBe(false);
  });
  test("only matches at the END of the slug", () => {
    // A `-high` in the middle must not count — only a trailing segment does.
    expect(agySlugHasEffort("high-context-model")).toBe(false);
    expect(agySlugHasEffort("low-latency-pro")).toBe(false);
  });
});

describe("isAgyDefaultModel — the agy:default sentinel (no --model/--effort)", () => {
  test("true only for the exact 'default' model half", () => {
    expect(isAgyDefaultModel(AGY_DEFAULT_MODEL)).toBe(true);
    expect(isAgyDefaultModel("default")).toBe(true);
  });
  test("false for any real slug (case-sensitive, no substring match)", () => {
    expect(isAgyDefaultModel("gemini-3.7-flash-low")).toBe(false);
    expect(isAgyDefaultModel("Default")).toBe(false);
    expect(isAgyDefaultModel("default-model")).toBe(false);
    expect(isAgyDefaultModel("")).toBe(false);
  });
  test("the sentinel round-trips through parseModel as agy:default", () => {
    const parsed = parseModel(`agy:${AGY_DEFAULT_MODEL}`);
    expect(parsed.cli).toBe("agy");
    expect(parsed.model).toBe("default");
    expect(isAgyDefaultModel(parsed.model)).toBe(true);
  });
});


describe("kernelSandboxStatus", () => {
  test.each(["claude:opus", "codex:gpt-5", "fugu:fugu", "agy:default"])("%s defaults omission on and preserves explicit false", (model) => {
    expect(kernelSandboxStatus({ model })).toBe("enabled");
    expect(kernelSandboxStatus({ model, sandbox: {} })).toBe("enabled");
    expect(kernelSandboxStatus({ model, sandbox: { enabled: true } })).toBe("enabled");
    expect(kernelSandboxStatus({ model, sandbox: { enabled: false } })).toBe("disabled");
  });
  test("the global coordinator remains disabled", () => {
    expect(kernelSandboxStatus({ id: "@system", model: "claude:opus" })).toBe("disabled");
  });
});

describe("metadataCliOrClaude", () => {
  // The decision the six replaced copies made (classifyAgentCli in watchdog.ts
  // and agent-actions.ts; the dashboard and per-repo coordinator pane's Codex
  // and agy checks): parseModel's CLI, or Claude when the model is absent or
  // parseModel throws.
  function replacedDecision(model: string | null | undefined): AgentCli {
    if (!model) return "claude";
    try {
      return parseModel(model).cli;
    } catch {
      return "claude";
    }
  }

  const cases: Array<[string, string | null | undefined, AgentCli]> = [
    ["absent", undefined, "claude"],
    ["absent", null, "claude"],
    ["absent", "", "claude"],
    ["absent", "null", "claude"],
    ["bare", "sonnet", "claude"],
    ["bare", "opus", "claude"],
    ["bare", "claude-opus-4-7", "claude"],
    ["bare", "unknown", "claude"],
    ["qualified", "claude:opus", "claude"],
    ["qualified", "codex:gpt-5.1-codex", "codex"],
    ["qualified", "fugu:fugu-ultra", "fugu"],
    ["qualified", "agy:default", "agy"],
    ["qualified", " Codex :o3", "codex"],
    ["qualified", "claude:weird:value", "claude"],
    ["unparseable", "gemini:foo", "claude"],
    ["unparseable", "1bad:x", "claude"],
    ["unparseable", ":opus", "claude"],
    ["unparseable", "has space", "claude"],
  ];

  test.each(cases)("%s model %p is %s, as the replaced copies decided", (_kind, model, cli) => {
    expect(metadataCliOrClaude(model)).toBe(cli);
    expect(metadataCliOrClaude(model)).toBe(replacedDecision(model));
  });

  test("a model that is not a string is Claude", () => {
    for (const model of [42, {}, ["codex:o3"], true]) expect(metadataCliOrClaude(model)).toBe("claude");
  });
});

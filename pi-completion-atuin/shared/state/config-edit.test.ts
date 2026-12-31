import { describe, expect, it } from "vitest";

import { planSyncConfigUpdate, tomlBasicString } from "./config-edit";

describe("planSyncConfigUpdate", () => {
  it("returns unchanged content when no updates are requested", () => {
    const content = 'sync_address = "https://api.atuin.sh"\n';
    const plan = planSyncConfigUpdate(content, {});
    expect(plan.changed).toBe(false);
    expect(plan.content).toBe(content);
    expect(plan.applied).toEqual([]);
  });

  it("updates an existing sync_address in place, preserving comments", () => {
    const content = [
      "# Atuin configuration",
      'sync_address = "https://old.example.com" # keep me',
      'sync_protocol = "auto"',
      "",
      "[sync]",
      'mode = "full"',
      "",
    ].join("\n");
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://new.example.com",
    });
    expect(plan.changed).toBe(true);
    expect(plan.applied).toEqual([
      {
        key: "sync_address",
        action: "updated",
        previous: "https://old.example.com",
      },
    ]);
    expect(plan.content).toContain(
      'sync_address = "https://new.example.com" # keep me',
    );
    expect(plan.content).toContain('sync_protocol = "auto"');
    expect(plan.content).toContain("[sync]");
    expect(plan.content).toContain('mode = "full"');
    expect(plan.content.startsWith("# Atuin configuration")).toBe(true);
  });

  it("updates both keys and preserves trailing comment on each", () => {
    const content = [
      'sync_address = "https://a.example.com"',
      'sync_protocol = "hub" # protocol choice',
    ].join("\n");
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://b.example.com/",
      syncProtocol: "legacy",
    });
    expect(plan.content).toBe(
      [
        'sync_address = "https://b.example.com/"',
        'sync_protocol = "legacy" # protocol choice',
      ].join("\n"),
    );
  });

  it("inserts missing keys before the first table header", () => {
    const content = [
      "# top comment",
      "",
      "[sync]",
      'mode = "full"',
      "",
      "[daemon]",
      "enabled = true",
      "",
    ].join("\n");
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://self.example.com",
      syncProtocol: "legacy",
    });
    const lines = plan.content.split("\n");
    const addrIdx = lines.indexOf('sync_address = "https://self.example.com"');
    const protoIdx = lines.indexOf('sync_protocol = "legacy"');
    const tableIdx = lines.indexOf("[sync]");
    expect(addrIdx).toBeGreaterThanOrEqual(0);
    expect(protoIdx).toBe(addrIdx + 1);
    expect(tableIdx).toBeGreaterThan(protoIdx);
    expect(plan.applied.map((a) => a.action)).toEqual(["inserted", "inserted"]);
  });

  it("appends missing keys at EOF when the file has no tables", () => {
    const content = 'filter_mode = "none"\n';
    const plan = planSyncConfigUpdate(content, {
      syncProtocol: "legacy",
    });
    expect(plan.content).toBe(
      'filter_mode = "none"\nsync_protocol = "legacy"\n',
    );
  });

  it("appends to an empty file", () => {
    const plan = planSyncConfigUpdate("", {
      syncAddress: "https://self.example.com",
    });
    expect(plan.content).toBe('sync_address = "https://self.example.com"\n');
  });

  it("does not rewrite keys inside table sections", () => {
    const content = [
      "[sync]",
      'sync_address = "https://inside-table.example.com"',
      "",
    ].join("\n");
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://root.example.com",
    });
    // The in-table key is a different TOML key; a root-level key is inserted
    // before the first table header.
    expect(plan.content).toContain(
      'sync_address = "https://inside-table.example.com"',
    );
    const lines = plan.content.split("\n");
    expect(lines[0]).toBe('sync_address = "https://root.example.com"');
    expect(lines[1]).toBe("[sync]");
  });

  it("does not rewrite dotted keys that merely end in a target name", () => {
    const content = 'sync.sync_address = "https://dotted.example.com"\n';
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://root.example.com",
    });
    expect(plan.content).toContain(
      'sync.sync_address = "https://dotted.example.com"',
    );
    expect(plan.content).toContain('sync_address = "https://root.example.com"');
  });

  it("ignores commented-out target keys", () => {
    const content = '# sync_address = "https://commented.example.com"\n';
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://real.example.com",
    });
    expect(plan.content).toContain(
      '# sync_address = "https://commented.example.com"',
    );
    expect(plan.content).toContain('sync_address = "https://real.example.com"');
  });

  it("ignores target lookalikes inside multiline strings", () => {
    const content = [
      'notes = """',
      'sync_address = "https://inside-string.example.com"',
      '"""',
      "",
    ].join("\n");
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://real.example.com",
    });
    expect(plan.content).toContain(
      'sync_address = "https://inside-string.example.com"',
    );
    expect(plan.content).toContain('sync_address = "https://real.example.com"');
  });

  it("does not mistake array elements for table headers", () => {
    const content = [
      "items = [",
      '  "a",',
      "  [1, 2],",
      "]",
      'sync_protocol = "auto"',
      "",
    ].join("\n");
    const plan = planSyncConfigUpdate(content, {
      syncProtocol: "legacy",
    });
    expect(plan.content).toContain('sync_protocol = "legacy"');
    expect(plan.content).not.toContain('sync_protocol = "auto"');
  });

  it("leaves literal-string values rewritable and reports previous value", () => {
    const content = "sync_address = 'https://literal.example.com'\n";
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://new.example.com",
    });
    expect(plan.content).toBe('sync_address = "https://new.example.com"\n');
    expect(plan.applied[0]?.previous).toBe("https://literal.example.com");
  });

  it("leaves non-string target values untouched with a note", () => {
    const content = "sync_address = 42\n";
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://new.example.com",
    });
    expect(plan.changed).toBe(false);
    expect(plan.content).toBe(content);
    expect(plan.notes.some((n) => n.includes("sync_address"))).toBe(true);
  });

  it("is a no-op when the desired value is already present", () => {
    const content = 'sync_address = "https://same.example.com"\n';
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://same.example.com",
    });
    expect(plan.changed).toBe(false);
    expect(plan.content).toBe(content);
    expect(plan.applied).toEqual([]);
  });

  it("handles CRLF line endings", () => {
    const content =
      'sync_address = "https://old.example.com"\r\nfilter_mode = "none"\r\n';
    const plan = planSyncConfigUpdate(content, {
      syncAddress: "https://new.example.com",
    });
    expect(plan.content).toBe(
      'sync_address = "https://new.example.com"\r\nfilter_mode = "none"\r\n',
    );
  });
});

describe("tomlBasicString", () => {
  it("escapes quotes, backslashes, and control characters", () => {
    expect(tomlBasicString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(tomlBasicString("line\nbreak")).toBe('"line\\nbreak"');
    expect(tomlBasicString("")).toBe('"\\u0001"');
  });
});

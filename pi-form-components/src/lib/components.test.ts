import { describe, expect, it, vi } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { Form, LabelledInput, MaskedInput, MultiSelect } from "./components";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;
const tui = { requestRender: vi.fn() } as unknown as TUI;
const items = ["read", "write", "edit"].map((value) => ({
  value,
  label: value,
}));

describe("embedded multiselect fields", () => {
  it("preselects existing values and ignores duplicates or absent items", () => {
    const field = new MultiSelect(
      "tools",
      { items, initialValues: ["read", "read", "missing", "edit"] },
      tui,
      theme,
      vi.fn(),
    );
    expect(field.value).toBe("read,edit");
    expect(field.render(80).join("\n")).toContain("[x] read");
  });
  it("does not discard selections on invalidation", () => {
    const field = new MultiSelect(
      "tools",
      { items, initialValues: ["read"] },
      tui,
      theme,
      vi.fn(),
    );
    field.handleInput("\x1b[B");
    field.handleInput(" ");
    field.invalidate();
    expect(field.value).toBe("read,write");
    field.handleInput(" ");
    expect(field.value).toBe("read");
  });
  it("keeps arrows inside a multiselect while Tab moves to the next form field", () => {
    const fieldDone = vi.fn();
    const done = vi.fn();
    const field = new MultiSelect(
      "tools",
      { items, initialValues: ["read"], itemLimit: 2 },
      tui,
      theme,
      fieldDone,
    );
    const form = new Form<{ tools: string; name: string }>(
      {
        title: "Agent",
        fields: [field, new LabelledInput("name", theme)],
        parse: () => undefined,
      },
      tui,
      done,
    );
    form.focused = true;
    form.handleInput("\x1b[B");
    form.handleInput(" ");
    form.handleInput("\t");
    form.handleInput("reviewer");
    form.handleInput("\r");
    expect(done).toHaveBeenCalledExactlyOnceWith({
      tools: "read,write",
      name: "reviewer",
    });
    expect(fieldDone).not.toHaveBeenCalled();
  });
  it("still supports standalone confirmation and whole-form cancellation", () => {
    const done = vi.fn();
    const field = new MultiSelect(
      "tools",
      { items, initialValues: ["edit"] },
      tui,
      theme,
      done,
    );
    field.handleInput("\r");
    expect(done).toHaveBeenCalledExactlyOnceWith(["edit"]);
    const formDone = vi.fn();
    const form = new Form<{ tools: string }>(
      { title: "Agent", fields: [field], parse: () => undefined },
      tui,
      formDone,
    );
    form.handleInput("\x1b");
    expect(formDone).toHaveBeenCalledExactlyOnceWith(null);
  });
});

describe("MaskedInput", () => {
  function type(input: MaskedInput, text: string) {
    for (const character of text) {
      input.handleInput(character);
    }
  }

  it("never echoes the secret while typing", () => {
    const input = new MaskedInput("token", theme);

    type(input, "s3cr3t");

    const output = input.render(80).join("\n");
    expect(input.value).toBe("s3cr3t");
    expect(output).toContain("token");
    expect(output).toContain("••••••");
    expect(output).not.toContain("s3cr3t");
  });

  it("masks values set programmatically", () => {
    const input = new MaskedInput("api-key", theme, "hunter2");

    const output = input.render(80).join("\n");
    expect(input.value).toBe("hunter2");
    expect(output).toContain("•••••••");
    expect(output).not.toContain("hunter2");
  });

  it("keeps editing semantics while masked", () => {
    const input = new MaskedInput("password", theme);

    type(input, "ac");
    input.handleInput("\x1b[D");
    type(input, "b");
    input.handleInput("\x7f");
    type(input, "X");

    expect(input.value).toBe("aXc");
    const output = input.render(80).join("\n");
    expect(output).toContain("•••");
    expect(output).not.toContain("aXc");
  });

  it("supports reveal only through the explicit setter", () => {
    const input = new MaskedInput("secret", theme, "s3cr3t");

    expect(input.revealed).toBe(false);
    input.setRevealed(true);
    expect(input.render(80).join("\n")).toContain("s3cr3t");

    input.setRevealed(false);
    const masked = input.render(80).join("\n");
    expect(masked).toContain("••••••");
    expect(masked).not.toContain("s3cr3t");
  });

  it("can start revealed through options", () => {
    const input = new MaskedInput("secret", theme, "shown", {
      revealed: true,
    });

    expect(input.render(80).join("\n")).toContain("shown");
  });

  it("honours a custom mask character", () => {
    const input = new MaskedInput("pin", theme, "1234", {
      maskCharacter: "*",
    });

    const output = input.render(80).join("\n");
    expect(output).toContain("****");
    expect(output).not.toContain("1234");
  });

  it("renders focus and error states like other labelled fields", () => {
    const input = new MaskedInput("token", theme);

    input.setFocused(true);
    input.setError(["Token is required"]);

    const output = input.render(80).join("\n");
    expect(output).toContain("› token");
    expect(output).toContain("Token is required");
  });

  it("submits the real secret through an enclosing form", () => {
    const done = vi.fn();
    const secretField = new MaskedInput("token", theme);
    const form = new Form<{ token: string }>(
      {
        title: "Login",
        fields: [secretField],
        parse: () => undefined,
      },
      tui,
      done,
    );
    form.focused = true;

    type(secretField, "s3cr3t");
    const rendered = form.render(80).join("\n");
    expect(rendered).not.toContain("s3cr3t");

    form.handleInput("\r");
    expect(done).toHaveBeenCalledExactlyOnceWith({ token: "s3cr3t" });
  });
});

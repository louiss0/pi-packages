import { Theme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Input,
  Key,
  matchesKey,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import fs from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { vi } from "vitest";
import {
  createExternalEditorFactory,
  itemChoiceStyle,
  matchesPickerFilter,
  MultiSelect,
  Picker,
} from "./components";

vi.mock("@earendil-works/pi-tui", async () => {
  const module = await vi.importActual<typeof import("@earendil-works/pi-tui")>(
    "@earendil-works/pi-tui",
  );

  return {
    ...module,
    matchesKey: (data: string, key: string) => data === key,
  };
});

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  default: {
    readFile: vi.fn(),
  },
}));

function getRenderedContentLines(lines: string[]) {
  return lines.filter((line) => line.trim().length > 0);
}

/**
 * Pi's Theme reads every color token in its constructor, so a partial set throws. The
 * `satisfies` keeps these sets exhaustive: a token added upstream fails typecheck here
 * instead of failing every test at runtime.
 */
const themeForegroundColors = {
  accent: "#00ffff",
  border: "#888888",
  borderAccent: "#00ffff",
  borderMuted: "#888888",
  success: "#00ff00",
  error: "#ff0000",
  warning: "#ffaa00",
  muted: "#888888",
  dim: "#888888",
  text: "#ffffff",
  thinkingText: "#ffffff",
  userMessageText: "#ffffff",
  customMessageText: "#ffffff",
  customMessageLabel: "#888888",
  toolTitle: "#ffffff",
  toolOutput: "#ffffff",
  mdHeading: "#00ffff",
  mdLink: "#00ffff",
  mdLinkUrl: "#888888",
  mdCode: "#ffffff",
  mdCodeBlock: "#ffffff",
  mdCodeBlockBorder: "#888888",
  mdQuote: "#ffffff",
  mdQuoteBorder: "#888888",
  mdHr: "#888888",
  mdListBullet: "#00ffff",
  toolDiffAdded: "#00ff00",
  toolDiffRemoved: "#ff0000",
  toolDiffContext: "#888888",
  syntaxComment: "#888888",
  syntaxKeyword: "#00ffff",
  syntaxFunction: "#00ffff",
  syntaxVariable: "#ffffff",
  syntaxString: "#00ff88",
  syntaxNumber: "#ffaa00",
  syntaxType: "#00ffff",
  syntaxOperator: "#ffffff",
  syntaxPunctuation: "#888888",
  thinkingOff: "#888888",
  thinkingMinimal: "#888888",
  thinkingLow: "#8888ff",
  thinkingMedium: "#8888ff",
  thinkingHigh: "#aa88ff",
  thinkingXhigh: "#aa88ff",
} satisfies ConstructorParameters<typeof Theme>[0];

const themeBackgroundColors = {
  selectedBg: "#333333",
  userMessageBg: "#222222",
  customMessageBg: "#222222",
  toolPendingBg: "#333333",
  toolSuccessBg: "#333333",
  toolErrorBg: "#333333",
} satisfies ConstructorParameters<typeof Theme>[1];

function createTheme() {
  return new Theme(themeForegroundColors, themeBackgroundColors, "truecolor");
}

function createTui() {
  return {
    requestRender: vi.fn(),
  } as unknown as TUI & { requestRender: ReturnType<typeof vi.fn> };
}

function createItems(count: number) {
  return Array.from(
    { length: count },
    (_, index) => `cmd-${String(index + 1).padStart(2, "0")}`,
  );
}

import {
  ConfirmationBox,
  Form,
  type FormField,
  LabelledInput,
  Parse,
} from "./components";

describe("shared/components", () => {
  function createTui() {
    return {
      requestRender: vi.fn(),
    } as unknown as TUI;
  }

  describe("MultiSelect", () => {
    it("renders items using SelectList-style highlighting", () => {
      const multiSelect = new MultiSelect(
        "fruits",
        {
          title: "What fruits do you like?",
          items: [
            { value: "apple", label: "Apple", description: "Crisp" },
            { value: "banana", label: "Banana", description: "Sweet" },
            { value: "orange", label: "Orange", description: "Citrus" },
          ],
        },
        createTui(),
        createTheme(),
        vi.fn(),
      );

      const lines = multiSelect.render(80);
      const contentLines = getRenderedContentLines(lines);

      expect(lines.join("\n")).toContain("What fruits do you like?");
      expect(contentLines[2]).toContain("[ ] Apple");
      expect(contentLines[3]).toContain("[ ] Banana");
      expect(contentLines[4]).toContain("[ ] Orange");
      expect(contentLines[3]).toContain("Sweet");
    });

    it("toggles the highlighted item when the user presses space", () => {
      const multiSelect = new MultiSelect(
        "fruits",
        {
          title: "What fruits do you like?",
          items: [
            { value: "apple", label: "Apple" },
            { value: "banana", label: "Banana" },
            { value: "orange", label: "Orange" },
          ],
        },
        createTui(),
        createTheme(),
        vi.fn(),
      );

      multiSelect.handleInput(Key.space);

      const lines = multiSelect.render(80).join("\n");
      expect(lines).toContain("[x] Apple");
      expect(lines).toContain("[ ] Banana");
      expect(lines).toContain("[ ] Orange");
    });

    it("changes focus when the user presses down once", () => {
      const multiSelect = new MultiSelect(
        "fruits",
        {
          title: "What fruits do you like?",
          items: [
            { value: "apple", label: "Apple" },
            { value: "banana", label: "Banana" },
            { value: "orange", label: "Orange" },
          ],
        },
        createTui(),
        createTheme(),
        vi.fn(),
      );

      multiSelect.handleInput(Key.down);

      const lines = getRenderedContentLines(multiSelect.render(80));
      expect(lines.join("\n")).toContain("What fruits do you like?");
      expect(lines[2]).toContain("[ ] Apple");
      expect(lines[3]).toContain("[ ] Banana");
      expect(lines[4]).toContain("[ ] Orange");
    });

    it("changes focus when the user presses down twice then up once", () => {
      const multiSelect = new MultiSelect(
        "shows",
        {
          title: "What shows are you into?",
          items: [
            { value: "GoT", label: "Game of Thrones" },
            { value: "pokemon", label: "Pokemon" },
            {
              value: "orange-is-the-new-black",
              label: "Orange Is The New Black",
            },
          ],
        },
        createTui(),
        createTheme(),
        vi.fn(),
      );

      multiSelect.handleInput(Key.down);
      multiSelect.handleInput(Key.down);
      multiSelect.handleInput(Key.up);

      const lines = getRenderedContentLines(multiSelect.render(80));
      expect(lines.join("\n")).toContain("What shows are you into?");
      expect(lines[2]).toContain("[ ] Game of Thrones");
      expect(lines[3]).toContain("[ ] Pokemon");
      expect(lines[4]).toContain("[ ] Orange Is The New Black");
    });

    it("allows selecting multiple items while preserving item descriptions", () => {
      const multiSelect = new MultiSelect(
        "iceCream",
        {
          title: "What ice cream do you like?",
          items: [
            { value: "strawberry", label: "Strawberry", description: "Berry" },
            { value: "vanilla", label: "Vanilla", description: "Classic" },
            { value: "caramel", label: "Caramel", description: "Rich" },
            { value: "banana", label: "Banana", description: "Fruit" },
          ],
        },
        createTui(),
        createTheme(),
        vi.fn(),
      );

      multiSelect.handleInput(Key.space);
      multiSelect.handleInput(Key.down);
      multiSelect.handleInput(Key.space);
      multiSelect.handleInput(Key.down);
      multiSelect.handleInput(Key.down);
      multiSelect.handleInput(Key.space);

      const lines = getRenderedContentLines(multiSelect.render(80));
      expect(lines.join("\n")).toContain("What ice cream do you like?");
      expect(lines[2]).toContain("[x] Strawberry");
      expect(lines[3]).toContain("[x] Vanilla");
      expect(lines[4]).toContain("[ ] Caramel");
      expect(lines[5]).toContain("[x] Banana");
      expect(lines[5]).toContain("Fruit");
    });

    it("submits the selected values in toggle order", () => {
      const done = vi.fn();
      const multiSelect = new MultiSelect(
        "fruits",
        {
          title: "What fruits do you like?",
          items: [
            { value: "apple", label: "Apple" },
            { value: "banana", label: "Banana" },
            { value: "orange", label: "Orange" },
          ],
        },
        createTui(),
        createTheme(),
        done,
      );

      multiSelect.handleInput(Key.space);
      multiSelect.handleInput(Key.down);
      multiSelect.handleInput(Key.space);
      multiSelect.handleInput(Key.enter);

      expect(done).toHaveBeenCalledWith(["apple", "banana"]);
    });

    describe("rendering choice styles", () => {
      it.for(itemChoiceStyle)(
        "renders the unselected marker for %s",
        (style) => {
          const multiSelect = new MultiSelect(
            "iceCream",
            {
              title: "Ice cream",
              items: [
                { value: "strawberry", label: "Strawberry" },
                { value: "vanilla", label: "Vanilla" },
              ],
              itemChoiceStyle: style,
            },
            createTui(),
            createTheme(),
            vi.fn(),
          );

          const lines = multiSelect.render(80).join("\n");
          expect(lines).toContain(
            `${multiSelect.itemChoiceStyleRecord[style].unselected} Vanilla`,
          );
        },
      );
    });
  });

  describe("LabelledInput", () => {
    it("renders the label, typed value, and error messages", () => {
      const input = new LabelledInput("name", createTheme());

      input.setLabelTextPrefix("› ");
      input.setFocused(true);
      input.handleInput("t");
      input.handleInput("e");
      input.handleInput("s");
      input.handleInput("t");
      input.setError(["Name is required", "Must be lowercase"]);

      const lines = input.render(45).join("\n");

      expect(lines).toContain("› name");
      expect(lines).toContain("test");
      expect(lines).toContain("Name is required");
      expect(lines).toContain("Must be lowercase");
    });

    it("clears error messages", () => {
      const input = new LabelledInput("description", createTheme());

      input.setError(["Description is required"]);
      input.clearError();

      expect(input.render(45).join("\n")).not.toContain(
        "Description is required",
      );
    });
  });

  describe("ConfirmationBox", () => {
    it("renders unchecked by default", () => {
      const theme = createTheme();
      const checkbox = new ConfirmationBox(
        "confirm",
        theme,
        "Do you want to fill in the next fields?",
      );
      const lines = checkbox.render(80).join("\n");

      expect(lines).toContain(`  ${theme.getFgAnsi("accent")} [ ]`);
      expect(lines).toContain(" Do you want to fill in the next fields?");
    });

    it("accepts the display message as the second parameter", () => {
      const theme = createTheme();
      const checkbox = new ConfirmationBox(
        "confirm",
        theme,
        "Use advanced options?",
      );
      const lines = checkbox.render(80).join("\n");

      expect(lines).toContain(" Use advanced options?");
      expect(lines).not.toContain(" Do you want to fill in the next fields?");
    });

    it("renders the focused prefix when focused", () => {
      const theme = createTheme();
      const checkbox = new ConfirmationBox(
        "confirm",
        theme,
        "Do you want to fill in the next fields?",
      );

      checkbox.setFocused(true);

      const lines = checkbox.render(80).join("\n");

      expect(lines).toContain(`> ${theme.getFgAnsi("accent")} [ ]`);
      expect(lines).toContain(" Do you want to fill in the next fields?");
    });

    it("toggles to confirmed when space is pressed", () => {
      const theme = createTheme();
      const checkbox = new ConfirmationBox(
        "confirm",
        theme,
        "Do you want to fill in the next fields?",
      );

      checkbox.setFocused(true);
      checkbox.handleInput(Key.space);

      const lines = checkbox.render(80).join("\n");

      expect(lines).toContain(`> ${theme.getFgAnsi("accent")} [x]`);
      expect(lines).toContain(" Do you want to fill in the next fields?");
    });

    it("toggles back to unchecked when space is pressed twice", () => {
      const theme = createTheme();
      const checkbox = new ConfirmationBox(
        "confirm",
        theme,
        "Do you want to fill in the next fields?",
      );

      checkbox.handleInput(Key.space);
      checkbox.handleInput(Key.space);

      const lines = checkbox.render(80).join("\n");

      expect(lines).toContain(`  ${theme.getFgAnsi("accent")} [ ]`);
      expect(lines).toContain(" Do you want to fill in the next fields?");
    });

    it("confirms the box without toggling it back off", () => {
      const theme = createTheme();
      const checkbox = new ConfirmationBox(
        "confirm",
        theme,
        "Do you want to fill in the next fields?",
      );

      checkbox.confirm();
      checkbox.confirm();

      const lines = checkbox.render(80).join("\n");

      expect(lines).toContain(`  ${theme.getFgAnsi("accent")} [x]`);
      expect(lines).toContain(" Do you want to fill in the next fields?");
    });

    it("the checkbox is colored", () => {
      const theme = createTheme();
      const checkbox = new ConfirmationBox(
        "confirm",
        theme,
        "Do you want to fill in the next fields?",
      );
      const lines = checkbox.render(45).join("\n");

      expect(lines).toContain(`${theme.getFgAnsi("accent")} [ ]`);
      expect(lines).not.toContain(
        `${theme.getFgAnsi("accent")} [ ] Do you want to fill in the next fields?`,
      );
    });
  });

  describe("Form", () => {
    class TestField extends Container implements FormField {
      inputs: string[] = [];
      focusedStates: boolean[] = [];
      focused = false;
      #name: string;
      #errorText = new Text("");
      constructor(name: string) {
        super();
        this.#name = name;

        this.addChild(new Text(this.#name));
        this.addChild(new Input());
        this.addChild(this.#errorText);
      }

      setError(messages: string[]) {
        this.#errorText.setText(messages.join("\n"));
      }

      clearError() {
        this.#errorText.setText("");
      }

      get name() {
        return this.#name;
      }

      get value() {
        return this.inputs.join();
      }

      setFocused(focused: boolean) {
        this.focused = focused;
        this.focusedStates.push(focused);
      }

      handleInput(data: string) {
        this.inputs.push(data);
      }
    }

    class TestConfirmationBox extends Container implements FormField {
      #value = false;
      focusedStates: boolean[] = [];
      focused = false;
      #name: string;
      #errorText = new Text("");
      constructor(name: string, message: string) {
        super();
        this.#name = name;

        this.addChild(new Text(this.#name));
        this.addChild(new Text(`[] ${message}`));
        this.addChild(this.#errorText);
      }

      get name() {
        return this.#name;
      }

      get value() {
        return this.#value;
      }

      setFocused(focused: boolean) {
        this.focused = focused;
        this.focusedStates.push(focused);
      }

      handleInput(data: string) {
        if (matchesKey(data, Key.space)) {
          this.#value = !this.#value;
        }
      }

      setError(messages: string[]) {
        this.#errorText.setText(messages.join("\n"));
      }

      clearError() {
        this.#errorText.setText("");
      }
    }

    function createForm(
      title: string,
      fields: FormField[],
      options: {
        parse?: Parse<Record<string, string | number | boolean>>;
        footer?: string;
        spacing?: number;
      } = {
        parse: () => undefined,
        footer: undefined,
      },
    ) {
      const tui = createTui();
      const done = vi.fn();
      const parse = vi.fn(options.parse);
      const form = new Form(
        {
          title,
          fields,
          footer: options.footer,
          parse,
          spacing: options.spacing,
        },
        tui,
        done,
      );

      form.focused = true;

      return { form, tui, done, parse };
    }

    it("renders the form with errors when submitted with invalid input", () => {
      const errorFields = { "field-1": ["Name is required"] };
      const { form, done, parse } = createForm(
        "Title",
        [new TestField("field-1")],
        {
          parse: () => errorFields,
        },
      );

      form.handleInput(Key.enter);

      expect(parse).toHaveBeenCalledWith({ "field-1": "" });
      expect(done).not.toHaveBeenCalled();

      const lines = form.render(45).join("\n");
      for (const messages of Object.values(errorFields)) {
        for (const message of messages) {
          expect(lines.includes(message)).toBeTruthy();
        }
      }
    });

    it("submits a object with the correct values based on names ", () => {
      const { form, done } = createForm("Title", [
        new TestField("field-1"),
        new TestField("field-2"),
      ]);

      form.handleInput("a");
      form.handleInput(Key.enter);
      form.handleInput("b");
      form.handleInput(Key.enter);

      expect(done).toHaveBeenCalledWith({ "field-1": "a", "field-2": "b" });
    });

    it("submits a object with the correct values based on names with booleans", () => {
      const { form, done } = createForm("Title", [
        new TestField("field-1"),
        new TestField("field-2"),
        new TestConfirmationBox("field-3", "Confirm"),
      ]);

      form.handleInput("a");
      form.handleInput(Key.enter);
      form.handleInput("b");
      form.handleInput(Key.enter);
      form.handleInput(Key.enter);

      expect(done).toHaveBeenCalledWith({
        "field-1": "a",
        "field-2": "b",
        "field-3": false,
      });
    });

    it("submits a object with the correct values based on names with that have changed", () => {
      const { form, done } = createForm("Title", [
        new TestField("field-1"),
        new TestField("field-2"),
        new TestConfirmationBox("field-3", "Confirm"),
      ]);

      form.handleInput("a");
      form.handleInput(Key.enter);
      form.handleInput("b");
      form.handleInput(Key.enter);
      form.handleInput(Key.space);
      form.handleInput(Key.enter);

      expect(done).toHaveBeenCalledWith({
        "field-1": "a",
        "field-2": "b",
        "field-3": true,
      });
    });

    it("revalidates field errors while editing after an invalid submit", () => {
      const firstField = new TestField("field-1");
      const secondField = new TestField("field-2");
      const { form } = createForm("Title", [firstField, secondField], {
        parse: (values) => {
          const errors: Record<string, string[]> = {};

          if (values["field-1"] === "") {
            errors["field-1"] = ["Field 1 is required"];
          }

          if (values["field-2"] === "") {
            errors["field-2"] = ["Field 2 is required"];
          }

          return Object.keys(errors).length > 0 ? errors : undefined;
        },
      });

      form.handleInput(Key.enter);
      form.handleInput(Key.enter);

      expect(form.render(45).join("\n")).toContain("Field 1 is required");
      expect(form.render(45).join("\n")).toContain("Field 2 is required");

      form.handleInput(Key.up);
      form.handleInput("a");

      const lines = form.render(45).join("\n");
      expect(lines).not.toContain("Field 1 is required");
      expect(lines).toContain("Field 2 is required");
    });

    it("renders the title centered", () => {
      const { form } = createForm("Title", []);

      const lines = form.render(45);
      const firstLine = lines[0];

      expect(firstLine).toContain("Title");

      const centeredTextRegex = /\s+\S+\s+/;
      expect(firstLine).toMatch(centeredTextRegex);
    });

    it("renders the footer", () => {
      const { form } = createForm("Title", [], { footer: "Footer" });

      const lines = form.render(45);

      expect(lines.at(-1)).toContain("Footer");
    });

    it("renders multiline footers as separate lines", () => {
      const { form } = createForm("Title", [], {
        footer: "Footer line 1\nFooter line 2",
      });

      const lines = form.render(45);

      expect(lines).toContain("Footer line 1");
      expect(lines).toContain("Footer line 2");
      expect(lines.some((line) => line.includes("\n"))).toBe(false);
    });

    it("renders the title and footer once", () => {
      const { form } = createForm("Title", [], { footer: "Footer" });

      const lines = form.render(45);

      expect(lines.filter((line) => line.includes("Title"))).toHaveLength(1);
      expect(lines.filter((line) => line.includes("Footer"))).toHaveLength(1);
    });

    it("renders the default spacing between all children", () => {
      const { form } = createForm("Title", [
        new TestField("field-1"),
        new TestField("field-2"),
      ]);

      const lines = form.render(45);
      const emptyLineCount = lines.filter((line) => line === "").length;

      expect(emptyLineCount).toBe(4);
    });

    it("renders custom spacing between all children", () => {
      const { form } = createForm(
        "Title",
        [new TestField("field-1"), new TestField("field-2")],
        { footer: "Footer", spacing: 1 },
      );

      const lines = form.render(45);
      const emptyLineCount = lines.filter((line) => line === "").length;

      expect(emptyLineCount).toBe(3);
    });

    it("focuses the first field when the form becomes focused", () => {
      const firstField = new TestField("");
      createForm("Title", [firstField]);

      expect(firstField.focused).toBe(true);
    });

    it("delegates regular input to the active field", () => {
      const firstField = new TestField("");
      const secondField = new TestField("");
      const { form } = createForm("Title", [firstField, secondField]);

      form.handleInput("a");

      expect(firstField.inputs).toEqual(["a"]);
      expect(secondField.inputs).toEqual([]);
    });

    it("moves focus forward on enter and tab", () => {
      const firstField = new TestField("");
      const secondField = new TestField("");

      const { form, tui } = createForm("Title", [firstField, secondField]);

      form.handleInput(Key.enter);

      expect(firstField.focused).toBe(false);
      expect(secondField.focused).toBe(true);

      form.handleInput(Key.tab);

      expect(firstField.focused).toBe(true);
      expect(secondField.focused).toBe(false);
      expect(tui.requestRender).toHaveBeenCalled();
    });

    it("moves focus backward on shift tab and up", () => {
      const firstField = new TestField("");
      const secondField = new TestField("");

      const { form } = createForm("Title", [firstField, secondField]);

      form.handleInput(Key.tab);
      form.handleInput(Key.shift("tab"));
      expect(firstField.focused).toBe(true);
      expect(secondField.focused).toBe(false);

      form.handleInput(Key.down);
      form.handleInput(Key.up);
      expect(firstField.focused).toBe(true);
      expect(secondField.focused).toBe(false);
    });

    it("submits when enter is pressed on the last field", () => {
      const { form, done } = createForm("Title", [new TestField("")]);

      form.handleInput(Key.tab);
      form.handleInput(Key.enter);

      expect(done).toHaveBeenCalledTimes(1);

      expect(done).not.toHaveBeenCalledWith(null);
    });

    it("cancels on escape", () => {
      const { form, done } = createForm("Title", [new TestField("")]);

      form.handleInput(Key.escape);

      expect(done).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledWith(null);
    });
  });
});

describe("createExternalEditorFactory", () => {
  function createEditorChild() {
    const listeners = new Map<string, (...args: Array<unknown>) => void>();

    return {
      emit(event: string, ...args: Array<unknown>) {
        listeners.get(event)?.(...args);
      },
      on(event: string, listener: (...args: Array<unknown>) => void) {
        listeners.set(event, listener);
        return this;
      },
    };
  }

  async function openExternalEditor(editorCommand: string) {
    const done = vi.fn<(result: unknown) => void>();
    const result = new Promise<unknown>((resolve) => {
      done.mockImplementation(resolve);
    });

    const component = createExternalEditorFactory(
      editorCommand,
      "/tmp/example.md",
    )(createTui(), createTheme(), {} as never, done);

    await Promise.resolve();
    await Promise.resolve();

    return { component, done, result };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the popup with file and editor details", async () => {
    vi.mocked(fs.readFile)
      .mockResolvedValueOnce("before")
      .mockResolvedValueOnce("after");
    vi.mocked(spawnSync).mockReturnValue({
      stdout: Buffer.from("--wait"),
    } as never);

    const child = createEditorChild();
    vi.mocked(spawn).mockReturnValue(child as never);

    const { component, result } = await openExternalEditor("code");
    const output = component.render(80).join("\n");

    expect(output).toContain("Editing file: /tmp/example.md");
    expect(output).toContain("Editor: code");
    expect(output).toContain("Close the editor to return to Pi.");

    child.emit("close", 0);

    await expect(result).resolves.toEqual({
      after: "after",
      before: "before",
      changed: true,
    });
  });

  it("reports an invalid editor command", async () => {
    const { result } = await openExternalEditor("   ");

    await expect(result).resolves.toMatchObject({
      message: "Invalid editor command:    ",
      name: "ExternalEditorError",
    });
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("appends --wait when the editor supports it", async () => {
    vi.mocked(fs.readFile)
      .mockResolvedValueOnce("before")
      .mockResolvedValueOnce("after");
    vi.mocked(spawnSync).mockReturnValue({
      stdout: Buffer.from("--wait"),
    } as never);

    const child = createEditorChild();
    vi.mocked(spawn).mockReturnValue(child as never);

    const { result } = await openExternalEditor("code --reuse-window");

    child.emit("close", 0);
    await result;

    expect(spawn).toHaveBeenCalledWith(
      "code",
      ["--reuse-window", "/tmp/example.md", "--wait"],
      expect.objectContaining({ shell: true, stdio: "inherit" }),
    );
  });

  it("appends -w when the editor exposes the short wait flag", async () => {
    vi.mocked(fs.readFile)
      .mockResolvedValueOnce("before")
      .mockResolvedValueOnce("after");
    vi.mocked(spawnSync).mockReturnValue({
      stdout: Buffer.from("-w"),
    } as never);

    const child = createEditorChild();
    vi.mocked(spawn).mockReturnValue(child as never);

    const { result } = await openExternalEditor("hx");

    child.emit("close", 0);
    await result;

    expect(spawn).toHaveBeenCalledWith(
      "hx",
      ["/tmp/example.md", "-w"],
      expect.objectContaining({ shell: true, stdio: "inherit" }),
    );
  });

  it("does not duplicate an existing wait flag", async () => {
    vi.mocked(fs.readFile)
      .mockResolvedValueOnce("before")
      .mockResolvedValueOnce("after");
    vi.mocked(spawnSync).mockReturnValue({
      stdout: Buffer.from("--wait"),
    } as never);

    const child = createEditorChild();
    vi.mocked(spawn).mockReturnValue(child as never);

    const { result } = await openExternalEditor("code --wait");

    child.emit("close", 0);
    await result;

    expect(spawn).toHaveBeenCalledWith(
      "code",
      ["--wait", "/tmp/example.md"],
      expect.objectContaining({ shell: true, stdio: "inherit" }),
    );
  });

  it("reports when the file content is unchanged", async () => {
    vi.mocked(fs.readFile)
      .mockResolvedValueOnce("same")
      .mockResolvedValueOnce("same");
    vi.mocked(spawnSync).mockReturnValue({ stdout: Buffer.from("") } as never);

    const child = createEditorChild();
    vi.mocked(spawn).mockReturnValue(child as never);

    const { result } = await openExternalEditor("code");

    child.emit("close", 0);

    await expect(result).resolves.toEqual({
      after: "same",
      before: "same",
      changed: false,
    });
  });

  it("wraps child process errors in an ExternalEditorError", async () => {
    vi.mocked(fs.readFile).mockResolvedValueOnce("before");
    vi.mocked(spawnSync).mockReturnValue({ stdout: Buffer.from("") } as never);

    const child = createEditorChild();
    vi.mocked(spawn).mockReturnValue(child as never);

    const { result } = await openExternalEditor("code");

    child.emit("error", new Error("boom"));

    await expect(result).resolves.toMatchObject({
      message: "Spawn error",
      name: "ExternalEditorError",
    });
  });
});

describe("Picker", () => {
  const done = vi.fn();

  it("loads more items when selection reaches the bottom of the loaded window", () => {
    const tui = createTui();
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: createItems(20),
        itemLimit: 5,
        lazyLoadStep: 5,
      },
      createTheme(),
      tui,
      done,
    );

    expect(picker.render(120).join("\n")).toContain("5 loaded items");

    for (let index = 0; index < 4; index += 1) {
      picker.handleInput(Key.down);
    }

    const output = picker.render(120).join("\n");

    expect(output).toContain("10 loaded items");
    expect(output).toContain("cmd-06");
    expect(tui.requestRender).toHaveBeenCalled();
  });

  it("filters across all items, not only the loaded window", () => {
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: createItems(20),
        itemLimit: 5,
        lazyLoadStep: 5,
      },
      createTheme(),
      createTui(),
      done,
    );

    for (const character of "cmd-12") {
      picker.handleInput(character);
    }

    const output = picker.render(120).join("\n");

    expect(output).toContain("Filter: cmd-12");
    expect(output).toContain("cmd-12");
    expect(output).not.toContain("No matching commands");
  });

  it("matches a lowercase filter anywhere in item text case-insensitively", () => {
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["Git push origin main", "git status"],
        itemLimit: 5,
      },
      createTheme(),
      createTui(),
      done,
    );

    for (const character of "push") {
      picker.handleInput(character);
    }

    const output = picker.render(120).join("\n");

    expect(output).toContain("Git push origin main");
    expect(output).not.toContain("git status");
  });

  it("matches an uppercase-containing filter case-sensitively", () => {
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["git Push origin main", "git push origin main"],
        itemLimit: 5,
      },
      createTheme(),
      createTui(),
      done,
    );

    for (const character of "Push") {
      picker.handleInput(character);
    }

    const output = picker.render(120).join("\n");

    expect(output).toContain("git Push origin main");
    expect(output).not.toContain("git push origin main");
  });

  it("removes items by value and reports whether anything was removed", () => {
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["one", "two", "three"],
        itemLimit: 5,
      },
      createTheme(),
      createTui(),
      done,
    );

    expect(picker.removeItem("two")).toBe(true);
    expect(picker.removeItem("missing")).toBe(false);

    const output = picker.render(120).join("\n");
    expect(output).not.toContain("two");
    expect(output).toContain("one");
    expect(output).toContain("three");
  });

  it("uses an injected matcher to filter and order items", () => {
    const matchItems = vi.fn((items: ReadonlyArray<string>, query: string) =>
      items.filter((item) => item.includes(query)).reverse(),
    );
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["cmd-one", "cmd-two", "other"],
        itemLimit: 5,
        matchItems,
      },
      createTheme(),
      createTui(),
      done,
    );

    for (const character of "cmd") {
      picker.handleInput(character);
    }

    expect(matchItems).toHaveBeenCalledWith(
      ["cmd-one", "cmd-two", "other"],
      "cmd",
    );

    const output = picker.render(120).join("\n");
    expect(output.indexOf("cmd-two")).toBeLessThan(output.indexOf("cmd-one"));
    expect(output).not.toContain("other");
  });

  it("does not consult the injected matcher until a filter is typed", () => {
    const matchItems = vi.fn(() => [] as string[]);
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: createItems(10),
        itemLimit: 5,
        matchItems,
      },
      createTheme(),
      createTui(),
      done,
    );

    picker.render(120);
    expect(matchItems).not.toHaveBeenCalled();
    expect(picker.render(120).join("\n")).toContain("cmd-01");
  });

  it("renders custom row labels and descriptions", () => {
    const picker = new Picker(
      "history",
      {
        title: "History",
        items: ["git status", "git push"],
        itemLimit: 5,
        describeItem: (item, index) => ({
          label: `L:${item}`,
          description: `seen ${index + 1}`,
        }),
      },
      createTheme(),
      createTui(),
      done,
    );

    const output = picker.render(120).join("\n");

    expect(output).toContain("L:git status");
    expect(output).toContain("seen 1");
    expect(output).toContain("L:git push");
    expect(output).toContain("seen 2");
  });

  it("falls back to the item text and position for partial descriptions", () => {
    const picker = new Picker(
      "history",
      {
        title: "History",
        items: ["git status", "git push"],
        itemLimit: 5,
        describeItem: () => ({}),
      },
      createTheme(),
      createTui(),
      done,
    );

    const output = picker.render(120).join("\n");

    expect(output).toContain("git status");
    expect(output).toContain("git push");
  });

  it("lets consumers intercept input before built-in handling", () => {
    const action = vi.fn(() => true);
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["alpha", "beta"],
        itemLimit: 5,
        handleAction: action,
      },
      createTheme(),
      createTui(),
      done,
    );

    picker.handleInput("x");

    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0]?.[0]).toBe("x");
    expect(action.mock.calls[0]?.[1]).toBe(picker);

    const output = picker.render(120).join("\n");
    expect(output).not.toContain("Filter: x");
    expect(output).toContain("alpha");
    expect(output).toContain("beta");
  });

  it("falls through to default handling when the action declines input", () => {
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["alpha", "beta"],
        itemLimit: 5,
        handleAction: () => false,
      },
      createTheme(),
      createTui(),
      done,
    );

    for (const character of "alph") {
      picker.handleInput(character);
    }

    const output = picker.render(120).join("\n");
    expect(output).toContain("Filter: alph");
    expect(output).toContain("alpha");
    expect(output).not.toContain("beta");
  });

  it("applies async matcher results once they resolve", async () => {
    const matchItems = vi.fn(
      (items: ReadonlyArray<string>, query: string) =>
        new Promise<Array<string>>((resolve) => {
          setTimeout(
            () => resolve(items.filter((item) => item.includes(query))),
            0,
          );
        }),
    );
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["alpha", "beta", "alpine"],
        itemLimit: 5,
        matchItems,
      },
      createTheme(),
      createTui(),
      done,
    );

    for (const character of "alp") {
      picker.handleInput(character);
    }

    // Pending: the filter is registered but rows are not resolved yet.
    expect(picker.render(120).join("\n")).toContain("Filter: alp");

    await vi.waitFor(() => {
      const output = picker.render(120).join("\n");
      expect(output).toContain("alpha");
      expect(output).toContain("alpine");
      expect(output).not.toContain("beta");
    });
    expect(matchItems).toHaveBeenCalledWith(["alpha", "beta", "alpine"], "alp");
  });

  it("keeps previous async matches visible while a new search is pending", async () => {
    const resolvers: Array<(items: string[]) => void> = [];
    const matchItems = vi.fn(
      () =>
        new Promise<Array<string>>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["alpha", "alpine", "beta", "gamma"],
        itemLimit: 5,
        matchItems,
      },
      createTheme(),
      createTui(),
      done,
    );

    picker.handleInput("a");
    resolvers[0]!(["alpha"]);
    await vi.waitFor(() => {
      expect(picker.render(120).join("\n")).toContain("alpha");
    });

    picker.handleInput("l");
    // Still showing the previous result set until the new query resolves.
    expect(picker.render(120).join("\n")).toContain("alpha");
    expect(picker.render(120).join("\n")).not.toContain("beta");

    resolvers[1]!(["alpine"]);
    await vi.waitFor(() => {
      const output = picker.render(120).join("\n");
      expect(output).toContain("Filter: al");
      expect(output).toContain("alpine");
      expect(output).not.toContain("alpha");
    });
  });

  it("ignores stale async matcher results from superseded queries", async () => {
    const resolvers: Array<(items: string[]) => void> = [];
    const matchItems = vi.fn(
      () =>
        new Promise<Array<string>>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["alpha", "beta", "alpine"],
        itemLimit: 5,
        matchItems,
      },
      createTheme(),
      createTui(),
      done,
    );

    picker.handleInput("a");
    picker.handleInput("l");
    picker.handleInput("p");

    // Resolve the newest query first, then the stale ones out of order.
    resolvers[2]!(["alpine"]);
    resolvers[0]!(["alpha"]);
    resolvers[1]!(["beta"]);

    await vi.waitFor(() => {
      const output = picker.render(120).join("\n");
      expect(output).toContain("Filter: alp");
      expect(output).toContain("alpine");
    });
    // Give stale resolutions a chance to (wrongly) apply.
    await new Promise((resolve) => setImmediate(resolve));
    const output = picker.render(120).join("\n");
    expect(output).toContain("alpine");
    expect(output).not.toContain("beta");
    expect(output).not.toContain("alpha");
  });

  it("treats a rejected async matcher as an empty result set", async () => {
    const matchItems = vi.fn(
      () => Promise.reject(new Error("search failed")) as Promise<string[]>,
    );
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["alpha", "beta"],
        itemLimit: 5,
        matchItems,
      },
      createTheme(),
      createTui(),
      done,
    );

    picker.handleInput("a");
    await vi.waitFor(() => {
      expect(picker.render(120).join("\n")).toContain("No matching commands");
    });
  });

  it("re-runs the matcher when items are removed under an active filter", async () => {
    const matchItems = vi.fn((items: ReadonlyArray<string>, query: string) =>
      Promise.resolve(items.filter((item) => item.includes(query))),
    );
    const picker = new Picker(
      "commands",
      {
        title: "Commands",
        items: ["alpha", "alpine", "beta"],
        itemLimit: 5,
        matchItems,
      },
      createTheme(),
      createTui(),
      done,
    );

    picker.handleInput("alp");
    await vi.waitFor(() => {
      expect(picker.render(120).join("\n")).toContain("alpine");
    });

    picker.removeItem("alpine");
    await vi.waitFor(() => {
      const output = picker.render(120).join("\n");
      expect(output).toContain("alpha");
      expect(output).not.toContain("alpine");
    });
  });

  it("supports action-driven row removal such as a delete chord", () => {
    let armed = false;
    const chordDone = vi.fn();
    const picker = new Picker<string>(
      "history",
      {
        title: "History",
        items: ["one", "two", "three"],
        itemLimit: 5,
        handleAction(data, target) {
          if (data === Key.ctrl("a")) {
            armed = true;
            return true;
          }
          if (armed && data === "d") {
            armed = false;
            target.removeItem(target.value as string);
            return true;
          }
          return false;
        },
      },
      createTheme(),
      createTui(),
      chordDone,
    );

    picker.handleInput(Key.ctrl("a"));
    picker.handleInput("d");

    const output = picker.render(120).join("\n");
    expect(output).not.toContain("one");
    expect(output).toContain("two");
    expect(output).toContain("three");
    expect(chordDone).not.toHaveBeenCalled();
  });
});

describe("matchesPickerFilter", () => {
  it("matches lowercase filters case-insensitively anywhere in the item", () => {
    expect(matchesPickerFilter("Git Push Origin", "push")).toBe(true);
    expect(matchesPickerFilter("git status", "STATUS")).toBe(false);
    expect(matchesPickerFilter("plain", "xyz")).toBe(false);
  });

  it("matches filters containing uppercase characters case-sensitively", () => {
    expect(matchesPickerFilter("git Push origin", "Push")).toBe(true);
    expect(matchesPickerFilter("git push origin", "Push")).toBe(false);
    expect(matchesPickerFilter("Git Push", "Git")).toBe(true);
  });
});

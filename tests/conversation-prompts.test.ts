import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import width from "fast-string-width";
import { describe, expect, it } from "vitest";
import { backspace, fit, wrap } from "../src/ui/terminal.js";
import {
  confirmConversationDeletion,
  selectConversationAgent,
  selectConversations
} from "../src/ui/conversation-prompts.js";

describe("conversation prompts", () => {
  const list = {
    message: "Select conversations to preview", pageSize: 3,
    choices: [
      { name: "Report", value: "first", description: "Workspace: /work/台北" },
      { name: "Report", value: "second", description: "Workspace: /work/team A" },
      { name: "資料", value: "locked", disabled: "Unsafe format" },
      { name: "Report", value: "fourth", description: "Workspace: /work/team B" },
      { name: "Daily notes", value: "fifth" },
      { name: "a i y 1 資料", value: "sixth" },
      { name: "Last page", value: "last" }
    ]
  };

  it.each([
    { term: "台北", expected: "first" },
    { term: "TEAM b", expected: "fourth" },
    { term: "fiFTh", expected: "fifth" },
    { term: "a i y 1 資料", expected: "sixth" },
    { term: "ＦＩＦＴＨ", expected: "fifth" }
  ])("edits /$term as text without toggling or submitting until the filter is applied", async ({ term, expected }) => {
    await expect(runPrompt(selectConversations, list, ["/", term, "\r", " ", "\r"], true)).resolves.toEqual([expected]);
  });

  it("keeps prior selections outside the filter and only inverts matching enabled rows", async () => {
    const keys = ["1", "/", "team", "\r", "a", "i", "2", "\r"];
    await expect(runPrompt(selectConversations, list, keys)).resolves.toEqual(["first", "fourth"]);
  });

  it("matches actual metadata, never the field labels or provider prefixes", async () => {
    const choices = ["alpha", "beta"].map((id) => ({
      name: id, title: id, id, value: "grok:" + id, workspace: "/work/" + id,
      description: "ID: " + id + " | Workspace: /work/" + id
    }));
    for (const term of ["workspace", "id:", "grok"]) {
      const output = await renderList({ ...list, choices }, ["/", term, "\r"]);
      expect(output).toContain("No matches");
    }
  });

  it("keeps a distinguishing suffix in a long workspace search", async () => {
    const prefix = "/work/" + "x".repeat(250);
    const choices = ["A", "B"].map((value) => ({ value, name: value, description: prefix + value }));
    const keys = ["/", "\x1b[200~" + prefix + "A\x1b[201~", "\r", "a", "\r"];
    await expect(runPrompt(selectConversations, { ...list, choices }, keys)).resolves.toEqual(["A"]);
  });

  it("keeps a paste inside the search even across input chunks and newlines", async () => {
    const keys = ["/", "\x1b[200~team\n", "A\x1b[201~", "\r", " ", "\r"];
    await expect(runPrompt(selectConversations, list, keys)).resolves.toEqual(["second"]);
  });

  it("rejects an oversized paste without applying a partial search or a shortcut", async () => {
    const keys = ["/", "\x1b[200~" + "n".repeat(4097) + "\x1b[201~", "\r", "a", "\x15", "fifth", "\r", " ", "\r"];
    await expect(runPrompt(selectConversations, list, keys)).resolves.toEqual(["fifth"]);
  });

  it.each(["\x03", "\r"])("turns off bracketed paste and removes resize listeners on completion or interruption", async (key) => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
    let text = "";
    output.on("data", (value) => { text += value.toString(); });
    const answer = confirmConversationDeletion({ message: "Delete?" }, { input, output });
    await nextTurn();
    input.write(key);
    if (key === "\x03") await expect(answer).rejects.toMatchObject({ name: "ExitPromptError" });
    else await expect(answer).resolves.toBe(false);
    expect(output.listenerCount("resize")).toBe(0);
    if (process.env.TERM !== "dumb") expect(text).toMatch(/\x1b\[\?2004h.*\x1b\[\?2004l/s);
  });

  it("ignores bracketed paste in lists and destructive prompts", async () => {
    const paste = ["\x1b[200~", "1 ay\n", "\x1b[201~"];
    await expect(runPrompt(selectConversations, list, [...paste, "2", "\r"])).resolves.toEqual(["second"]);
    await expect(runPrompt(selectConversationAgent, {
      message: "Agent", choices: [{ name: "Codex", value: "codex" }, { name: "Copilot", value: "copilot" }]
    }, [...paste, "2"])).resolves.toBe("copilot");
    await expect(runPrompt(confirmConversationDeletion, { message: "Delete?" },
      ["\x1b[200~y\x1b[201~", "n"], true)).resolves.toBe(false);
  });

  it("never accepts a pasted or premature y when the confirmation has more pages", async () => {
    const message = ["Delete 48 conversations?", ...Array.from({ length: 48 }, (_, i) => "Thread " + i)].join("\n");
    await expect(runPrompt(confirmConversationDeletion, { message }, ["y", "n"])).resolves.toBe(false);
    await expect(runPrompt(confirmConversationDeletion, { message }, ["\x1b[F", "y"])).resolves.toBe(true);
    await expect(runPrompt(confirmConversationDeletion, { message }, ["\x1b[F", "\x1b[H", "\r"])).resolves.toBe(false);
  });

  it("keeps each conversation together on review pages when it fits", async () => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { columns: 64, rows: 8 });
    let text = "";
    output.on("data", (value) => { text += value.toString(); });
    const message = "Delete both?\n1. A\nWorkspace: archive\nID: one\n\n2. A\nWorkspace: current\nID: two";
    const answer = confirmConversationDeletion({ message }, { input, output });
    await nextTurn();
    const first = stripVTControlCharacters(text);
    text = "";
    input.write("\x1b[C");
    await nextTurn();
    const last = stripVTControlCharacters(text);
    input.write("n");
    await expect(answer).resolves.toBe(false);
    expect(first).toContain("ID: one");
    expect(first).not.toContain("2. A");
    expect(first).toContain("1/2");
    expect(first).not.toContain("y Confirm");
    expect(last).toContain("2. A\nWorkspace: current\nID: two");
    expect(last).toContain("y Confirm");
  });

  it("keeps the focused row, action and escape hints on a resized, colorless terminal", async () => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { columns: 92, rows: 24 });
    let text = "";
    output.on("data", (value) => { text += value.toString(); });
    const choices = Array.from({ length: 80 }, (_, i) => ({
      value: String(i), name: "台北市家庭統計👨‍👩‍👧‍👦".repeat(7), id: "thread-" + i,
      date: "2026/12/25 01:00", size: "20 B", workspace: "/work/大安區/調查"
    }));
    const answer = selectConversations({ ...list, pageSize: 18, choices, preview: true }, { input, output });
    await nextTurn();
    input.write("\x1b[F /台北\r");
    await nextTurn();
    input.write("\x1b[F");
    await nextTurn();
    text = "";
    output.columns = 40;
    output.rows = 12;
    output.emit("resize");
    await nextTurn();
    const frame = stripVTControlCharacters(text);
    input.write("\r");
    await expect(answer).resolves.toEqual(["79"]);
    expect(output.listenerCount("resize")).toBe(0);
    expect(frame).toMatch(/❯ \[x\]\s+80/);
    expect(frame).toContain("Enter Preview");
    expect(frame).toContain("Esc Clear");
    expect(frame.split("\n").length).toBeLessThan(output.rows);
    for (const row of frame.split("\n")) expect(width(row)).toBeLessThan(output.columns);
  });

  it("keeps hidden choices when clearing matches and never includes blocked rows", async () => {
    const keys = ["1", "/", "資料", "\r", "a", "a", "\r"];
    await expect(runPrompt(selectConversations, list, keys)).resolves.toEqual(["first"]);
  });

  it("can cancel a search edit, clear an applied filter, then go back without submitting", async () => {
    await expect(runPrompt(selectConversations, list, ["/", "team", "\r", "/", "x", "\x1b", "\x1b", "\x1b"])).resolves.toBeUndefined();
  });

  it("does not submit a hidden selection on an empty match list and can recover with Backspace", async () => {
    const keys = ["1", "/", "fifthx", "\r", "\r", "/", "\x7f", "\r", " ", "\r"];
    await expect(runPrompt(selectConversations, list, keys)).resolves.toEqual(["first", "fifth"]);
  });

  it("moves by pages and to the ends without losing earlier choices", async () => {
    const keys = ["\x1b[6~", " ", "\x1b[F", " ", "\x1b[5~", " ", "\x1b[H", " ", "\r"];
    await expect(runPrompt(selectConversations, list, keys)).resolves.toEqual(["first", "last"]);
  });

  it("only formats the visible rows when navigating a large unfiltered list", async () => {
    let reads = 0;
    const choices = Array.from({ length: 5000 }, (_, i) => ({
      value: "thread-" + i,
      get name() { reads++; return "台北市工作記錄 · Compare population counts from two censuses"; }
    }));
    const keys = Array<string>(20).fill("\x1b[B");
    await expect(runPrompt(selectConversations, { ...list, choices, pageSize: 18 }, [...keys, " ", "\r"]))
      .resolves.toEqual(["thread-20"]);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(18 * (keys.length + 3));
  });

  it("opens details without activating list shortcuts and returns to the same item", async () => {
    const keys = ["\x1b[B", "\t", "a", "y", "1", " ", "\t", " ", "\r"];
    await expect(runPrompt(selectConversations, list, keys)).resolves.toEqual(["second"]);
  });

  it("shows selection counts, hidden matches and a recovery path for an empty filter", async () => {
    const output = await renderList(list, ["1", "/", "team", "\r", "/", "nothing", "\r"]);
    expect(output).toContain("1 selected");
    expect(output).toMatch(/1 hidden|1 outside/i);
    expect(output).toContain("No matches");
    expect(output).toMatch(/Esc (clear|reset)/i);
  });

  it("lets users browse read-only rows with one reason and no select-all hint", async () => {
    const choices = Array.from({ length: 18 }, (_, index) => ({
      name: "Unavailable " + index, value: String(index), disabled: "A shared index prevents deletion"
    }));
    const output = await renderList({ ...list, choices }, []);
    expect(output).toMatch(/read.only|browse only/i);
    expect(output.match(/A shared index prevents deletion/g)).toHaveLength(1);
    expect(output).not.toMatch(/a All|i Invert|Space Toggle/);
    const info = await renderList({ ...list, choices }, ["\t"]);
    expect(info).not.toMatch(/Invert matches|submits all selected|toggles a numbered row/);
  });
  it.each([
    { keys: ["\u001b[A", "y"], expected: "copilot" },
    { keys: ["\u001b[B", "\u001b[B", "\r"], expected: "codex" },
    { keys: ["2"], expected: "copilot" },
    { keys: ["\u001b"], expected: undefined }
  ])("selects or exits the Agent menu with $keys", async ({ keys, expected }) => {
    await expect(runPrompt(selectConversationAgent, {
      message: "Select an agent",
      choices: [
        { name: "Codex", value: "codex" },
        { name: "Copilot", value: "copilot" }
      ]
    }, keys)).resolves.toBe(expected);
  });

  it("does not select an Agent with Alt+y", async () => {
    await expect(runPrompt(selectConversationAgent, {
      message: "Select an agent",
      choices: [
        { name: "Codex", value: "codex" },
        { name: "Copilot", value: "copilot" }
      ]
    }, ["\u001by", "2"], true)).resolves.toBe("copilot");
  });

  it("loops through conversations and submits the selection with y", async () => {
    const answer = runPrompt(selectConversations, {
      message: "Select conversations",
      choices: [
        { name: "First conversation", value: "first" },
        { name: "Last conversation", value: "last" }
      ],
      pageSize: 2
    }, ["\u001b[A", " ", "y"]);

    await expect(answer).resolves.toEqual(["last"]);
  });

  it("returns from the conversation prompt with Esc", async () => {
    const answer = runPrompt(selectConversations, {
      message: "Select conversations",
      choices: [{ name: "Conversation", value: "thread" }],
      pageSize: 1
    }, ["\u001b"]);

    await expect(answer).resolves.toBeUndefined();
  });

  it.each([
    { keys: ["\r"], expected: [] },
    { keys: [" ", "1", "\r"], expected: [] },
    { keys: ["\u0001", "\r"], expected: [] },
    { keys: ["\u001bi", "\r"], expected: [] },
    { keys: ["a", "\r"], expected: ["second", "third"] },
    { keys: ["a", "a", "\r"], expected: [] },
    { keys: ["2", "i", "\r"], expected: ["third"] }
  ])("preserves optional selection and disabled conversations with $keys", async ({ keys, expected }) => {
    await expect(runPrompt(selectConversations, {
      message: "Select conversations",
      choices: [
        { name: "Unavailable", value: "blocked", disabled: "Data cannot be verified" },
        { name: "Second conversation", value: "second" },
        { name: "Third conversation", value: "third" }
      ],
      pageSize: 3
    }, keys)).resolves.toEqual(expected);
  });

  it("rejects a confirmation interrupted by terminal EOF", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = new PassThrough();
    output.resume();
    const answer = confirmConversationDeletion({ message: "Move to Trash?" }, { input, output });
    await nextTurn();
    input.end();
    await expect(answer).rejects.toMatchObject({ name: "ExitPromptError" });
  });

  it.each([
    { key: "y", expected: true },
    { key: "n", expected: false },
    { key: "\u001b", expected: false },
    { key: "\r", expected: false }
  ])("confirms only with an explicit y ($key)", async ({ key, expected }) => {
    await expect(runPrompt(confirmConversationDeletion, {
      message: "Delete this conversation?"
    }, [key])).resolves.toBe(expected);
  });

  it.each([
    { keys: ["n", "y"], expected: false },
    { keys: ["y", "n"], expected: true },
    { keys: ["\r", "y"], expected: false }
  ])("ignores keys after the confirmation settles with $keys in one turn", async ({ keys, expected }) => {
    await expect(runPrompt(confirmConversationDeletion, {
      message: "Delete this conversation?"
    }, keys, true)).resolves.toBe(expected);
  });

  it.each([
    { keys: ["\u001by", "n"], expected: false },
    { keys: ["\u001by", "\r"], expected: false }
  ])("does not treat Alt+y as confirmation with $keys", async ({ keys, expected }) => {
    await expect(runPrompt(confirmConversationDeletion, {
      message: "Delete this conversation?"
    }, keys, true)).resolves.toBe(expected);
  });
});

describe("terminal columns and graphemes", () => {
  it.each(["名", "e\u0301", "👩‍💻", "🇹🇼"])("respects boundaries for %s", (glyph) => {
    expect(backspace("A" + glyph)).toBe("A");
    expect(fit("A" + glyph + "BCD", 2)).toBe("A…");
    expect(fit("BCD" + glyph + "A", 2, true)).toBe("…A");
    expect(wrap("A" + glyph + "BCD", 2).join("")).toBe("A" + glyph + "BCD");
  });

  it("wraps short words without cutting them in half and keeps long identifiers intact", () => {
    expect(wrap("Keep memories.", 10).map((row) => row.trim())).toEqual(["Keep", "memories."]);
    expect(wrap("2. 合併人口調查資料", 9)[0]).toBe("2. 合併人");
    expect(wrap("Title item integer", 10)[1]).toBe("integer");
    const key = "台北工作區/12345678-1234-1234-1234-123456789012";
    const rows = wrap(key, 12);
    expect(rows.join("")).toBe(key);
    expect(rows.every((row) => width(row) <= 12)).toBe(true);
  });
});

async function renderList(options: Parameters<typeof selectConversations>[0], keys: string[]): Promise<string> {
  const input = new PassThrough();
  const output = Object.assign(new PassThrough(), { columns: 64, rows: 15 });
  let text = "";
  output.on("data", (value) => { text += value.toString(); });
  const answer = selectConversations(options, { input, output });
  await nextTurn();
  for (const key of keys) {
    input.write(key);
    await nextTurn();
  }
  const result = stripVTControlCharacters(text);
  input.write("\x03");
  await expect(answer).rejects.toMatchObject({ name: "ExitPromptError" });
  return result;
}

async function runPrompt<Config, Value>(
  prompt: (config: Config, context?: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
  }) => Promise<Value>,
  config: Config,
  keys: string[],
  batch = false
): Promise<Value> {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const answer = prompt(config, { input, output });
  await nextTurn();
  for (const key of keys) {
    input.write(key);
    // Esc 與 Alt 組合鍵共用前綴，readline 等待 500 ms 才能辨識單獨的 Esc。
    if (!batch && key === "\x1b") await new Promise((resolve) => setTimeout(resolve, 540));
    else if (!batch) await nextTurn();
  }
  if (batch) await nextTurn();
  return answer;
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

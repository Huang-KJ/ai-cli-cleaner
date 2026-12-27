import { createPrompt, isEnterKey, isSpaceKey, useMemo, usePrefix, useState } from "@inquirer/core";
import type { ProviderId } from "../cleaners/types.js";
import { backspace, columns, fit, move, pageStart, queryLimit, useKeys, useScreen, wrap, type Key, type Screen } from "./terminal.js";

interface ConversationPromptChoice<Value> {
  name: string;
  value: Value;
  description?: string;
  disabled?: boolean | string;
}

interface ConversationChoice extends ConversationPromptChoice<string> {
  title?: string;
  date?: string;
  size?: string;
  id?: string;
  workspace?: string;
}

export interface ConversationCheckboxPromptOptions {
  message: string;
  choices: ConversationChoice[];
  pageSize: number;
  heading?: string;
  preview?: boolean;
  backLabel?: string;
  readOnlyHint?: string;
}

export interface ConversationConfirmPromptOptions {
  message: string;
  details?: string[];
}

export interface ConversationAgentPromptOptions {
  message: string;
  choices: Pick<ConversationPromptChoice<ProviderId>, "name" | "value">[];
}

type Context = Parameters<ReturnType<typeof createPrompt>>[1];
type OnScreen = { output: Screen };

function plain(key: Key): boolean {
  // readline 將單獨的 Esc 也標記為 meta，不能與 Alt 組合鍵一起忽略。
  return !key.ctrl && (!key.meta || key.name === "escape");
}

const agentPrompt = createPrompt<ProviderId | undefined, ConversationAgentPromptOptions & OnScreen>((config, done) => {
  const [active, setActive] = useState(0);
  const [answer, setAnswer] = useState<string>();
  const { columns: cells, rows, paint } = useScreen(config.output);
  const count = config.choices.length;
  const height = Math.max(1, rows - 2);
  const prefix = usePrefix({ status: answer === undefined ? "idle" : "done" });

  useKeys((key) => {
    if (!plain(key)) return;
    if (key.name === "escape") {
      setAnswer("Exit");
      done(undefined);
    } else if (isEnterKey(key) || key.name === "y" || /^[1-9]$/.test(key.name)) {
      const choice = config.choices[/^[1-9]$/.test(key.name) ? Number(key.name) - 1 : active];
      if (!choice) return;
      setAnswer(choice.name);
      done(choice.value);
    } else setActive(move(key.name, active, count, height));
  });

  if (answer !== undefined) return `${prefix} ${config.message} ${answer}`;
  const first = pageStart(active, count, height);
  const page = config.choices.slice(first, first + height).map((choice, index) => {
    const selected = first + index === active;
    const label = fit(`${selected ? "❯" : " "} ${first + index + 1}. ${choice.name}`, cells);
    return selected ? paint(label, "cyan") : label;
  });
  const keys = cells >= 48 ? `↑↓ Move   Enter/y Select   1–${Math.min(count, 9)} Choose   Esc Exit` : "↑↓ Move  Enter Choose  Esc Exit";
  return [fit(`${prefix} ${config.message}`, cells), ...page, fit(keys, cells)].join("\n");
});

export function selectConversationAgent(config: ConversationAgentPromptOptions, context?: Context) {
  return agentPrompt({ ...config, output: context?.output ?? process.stdout }, context);
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

function reason(item: ConversationChoice): string {
  return typeof item.disabled === "string" ? item.disabled : "This conversation cannot be selected.";
}

function detailText(item: ConversationChoice, readOnly: boolean): string {
  return [
    item.name, item.description, item.disabled ? "Unavailable: " + reason(item) : undefined,
    "", "Keyboard", "↑↓ Move   ←→ Page   Home/End First/last",
    "/ Find by title, ID, date or workspace",
    "Enter applies a filter. Esc clears it.",
    "Ctrl+U clears the search while editing.",
    ...(readOnly ? [] : [
      "Space or 1–9 toggles a numbered row.",
      "a Select/clear all matches   i Invert matches",
      "Enter/y submits all selected conversations, including hidden ones."
    ])
  ].filter((line) => line !== undefined).join("\n");
}

function listRow(item: ConversationChoice, number: number, digits: number, focus: boolean, checked: boolean, cells: number): string {
  const mark = item.disabled ? "[-]" : checked ? "[x]" : "[ ]";
  const lead = `${focus ? "❯" : " "} ${mark} ${String(number).padStart(digits)}  `;
  const size = item.size === "size unknown" ? "unknown" : item.size;
  const meta = cells >= 60 && item.date && size ? `${item.date.padEnd(16)}  ${size.padStart(8)}` : "";
  const room = cells - lead.length - (meta ? meta.length + 2 : 0);
  const label = lead + fit(item.title ?? item.name, room, !!item.id && item.id === item.title);
  return meta ? columns(label, meta, cells) : fit(label, cells);
}

function helpText(cells: number, readOnly: boolean, preview: boolean, filtered: boolean, back: string): string[] {
  const escape = filtered ? "Clear" : back;
  if (readOnly) return [cells >= 46 ? `↑↓ Move   / Find   Tab Details   Esc ${escape}`
    : cells >= 36 ? `↑↓ Move  / Find  Tab Info  Esc ${escape}` : `↑↓  / Find  Tab Info  Esc ${escape}`];
  const action = preview ? "Preview" : "Review";
  if (cells >= 74) return [
    "↑↓ Move   ←→ Page   Space Toggle   / Find   Tab Details",
    `a ${filtered ? "All matches" : "All"}   i Invert   1–9 Toggle   Enter/y ${action}   Esc ${escape}`
  ];
  if (cells >= 39) return [
    "↑↓ Move  Space Mark  / Find  Tab Info",
    `${filtered ? "a All matches" : "a All  i Flip"}  Enter ${action}  Esc ${escape}`
  ];
  return ["↑↓ Move  Space Mark  / Find", `Enter ${action}  Esc ${escape}  Tab ?`];
}

const checkboxPrompt = createPrompt<string[] | undefined, ConversationCheckboxPromptOptions & OnScreen>((config, done) => {
  const screen = useScreen(config.output);
  const { columns: cells, rows, paint } = screen;
  const [checked, setChecked] = useState(() => new Set<number>());
  const [active, setActive] = useState(0);
  const [answer, setAnswer] = useState<string>();
  const [filter, setFilter] = useState("");
  const [draft, setDraft] = useState<string>();
  const [infoPage, setInfoPage] = useState<number>();
  const [notice, setNotice] = useState<string>();
  const prefix = usePrefix({ status: answer === undefined ? "idle" : "done" });
  const editing = draft !== undefined;
  const hasFilter = editing || Boolean(filter);
  const query = normalize(draft ?? filter).trim();
  const { choices } = config;
  // 選取狀態以原始位置為準。過濾和移動焦點不改變回傳順序或對話歸屬。
  const all = useMemo(() => choices.map((_, index) => index), [choices]);
  const readOnly = useMemo(() => choices.every((choice) => choice.disabled), [choices]);
  // 實際欄位不含介面標籤或代理前綴。只在搜尋期間建索引，避免每個按鍵重做字串正規化。
  const search = useMemo(() => hasFilter ? choices.map((item) => normalize(
    (item.title !== undefined ? [item.title, item.id, item.workspace, item.date]
      : [item.name, item.value, item.description]).join(" ")
  )) : undefined, [choices, hasFilter]);
  const matched = useMemo(() => {
    if (!query || !search) return all;
    const words = query.split(/\s+/u);
    return all.filter((index) => words.every((word) => search[index]!.includes(word)));
  }, [all, query, search]);
  const hidden = useMemo(() => query && checked.size
    ? checked.size - matched.reduce((n, index) => n + Number(checked.has(index)), 0) : 0, [matched, checked]);
  const cursor = editing ? 0 : active;
  const item = choices[matched[cursor] ?? -1];
  const compact = rows < 10;
  const help = editing ? [cells >= 49 ? "Enter Apply   Ctrl+U Clear   Esc Cancel" : "Enter Apply  Esc Cancel"]
    : helpText(cells, readOnly, !!config.preview, !!filter, config.backLabel ?? "Back");
  const details: string[] = [];
  if (item && !editing) {
    if (!compact && cells < 60 && item.date) details.push(`${item.date}   ${item.size}`);
    if (item.id) details.push("ID: " + fit(item.id, cells - 4, true));
    else if (item.description) details.push(item.description);
    if (!compact && item.workspace) details.push("Workspace: " + fit(item.workspace, cells - 11, true));
    if (readOnly && config.readOnlyHint) {
      details.push("Shared data blocks individual deletion.");
      if (!compact && cells >= config.readOnlyHint.length) {
        details.push(cells >= 50 ? "Full preview: " + config.readOnlyHint : config.readOnlyHint);
      }
    } else if (item.disabled) details.push("Unavailable: " + reason(item));
  }
  const infoRows = Math.max(1, rows - 2);
  const info = useMemo(() => item && infoPage !== undefined ? wrap(detailText(item, readOnly), cells) : [],
    [item, infoPage !== undefined, cells, readOnly]);
  const infoPages = Math.max(1, Math.ceil(info.length / infoRows));
  const gap = rows >= 17 && details.length > 0;
  const available = rows - 2 - help.length - Number(hasFilter) - Number(!!notice) - Number(gap);
  const detailLines = available <= 1 ? [] : details.slice(1 - available);
  const height = Math.max(1, Math.min(config.pageSize, available - detailLines.length));
  const start = pageStart(cursor, matched.length, height);

  const addText = (text: string): void => {
    if (draft === undefined || notice) return;
    if (draft.length + text.length > queryLimit) setNotice("Query too long. Ctrl+U to clear.");
    else if (/[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Bidi_Control}]/u.test(text)) setNotice("Invalid text. Ctrl+U to clear.");
    else setDraft(draft + text);
  };
  useKeys((key) => {
    if (infoPage !== undefined) {
      if (key.name === "escape" || key.name === "tab" || isEnterKey(key)) setInfoPage(undefined);
      else if (plain(key)) setInfoPage(move(key.name, Math.min(infoPage, infoPages - 1), infoPages, 1));
      return;
    }
    if (draft !== undefined) {
      if (key.name === "escape") {
        setDraft(undefined);
        setNotice(undefined);
      } else if (key.ctrl && key.name === "u") {
        setNotice(undefined);
        setDraft("");
      } else if (key.name === "backspace") {
        setNotice(undefined);
        setDraft(backspace(draft));
      } else if (notice) return;
      else if (isEnterKey(key)) {
        setFilter(draft.trim());
        setActive(0);
        setDraft(undefined);
      } else if (plain(key) && key.sequence && !/[\x00-\x1f\x7f]/u.test(key.sequence)) addText(key.sequence);
      return;
    }
    if (!plain(key)) return;
    setNotice(undefined);
    if (key.name === "escape") {
      if (filter) {
        setActive(matched[active] ?? 0);
        setFilter("");
      } else {
        setAnswer("Selection cancelled");
        done(undefined);
      }
    } else if (key.sequence === "/") {
      setDraft(filter);
    } else if (key.name === "tab" && item) {
      setInfoPage(0);
    } else if (!matched.length) {
      return;
    } else if (isEnterKey(key) || key.name === "y") {
      const values = all.filter((index) => checked.has(index) && !choices[index]!.disabled)
        .map((index) => choices[index]!.value);
      setAnswer(readOnly ? "Browse complete" : `${values.length} selected`);
      done(values);
    } else if (isSpaceKey(key) || /^[1-9]$/.test(key.name)) {
      const row = isSpaceKey(key) ? active : Number(key.name) - 1;
      const index = matched[row];
      if (index === undefined) return;
      setActive(row);
      if (choices[index]!.disabled) {
        setNotice("Unavailable. Tab shows the reason.");
        return;
      }
      const next = new Set(checked);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      setChecked(next);
    } else if (!readOnly && (key.name === "a" || key.name === "i")) {
      const select = matched.some((index) => !choices[index]!.disabled && !checked.has(index));
      const next = new Set(checked);
      for (const index of matched) {
        if (choices[index]!.disabled) continue;
        if (key.name === "a" ? select : !checked.has(index)) next.add(index);
        else next.delete(index);
      }
      setChecked(next);
    } else setActive(move(key.name, active, matched.length, height));
  }, editing ? addText : undefined);

  if (answer !== undefined) return columns(`${prefix} ${config.heading ?? config.message}`, answer, cells);
  if (infoPage !== undefined) {
    const page = Math.min(infoPage, infoPages - 1);
    return [
      paint(columns("Conversation details", `${page + 1}/${infoPages}`, cells), "cyan"),
      ...info.slice(page * infoRows, (page + 1) * infoRows),
      fit(infoPages > 1 ? "←→ Page   Tab/Esc Back" : "Tab/Esc Back", cells)
    ].join("\n");
  }

  const heading = config.heading ?? config.message;
  const count = readOnly ? "Browse only" : `${checked.size} selected`;
  const position = query ? `${matched.length} ${matched.length === 1 ? "match" : "matches"} · ${all.length} total`
    : readOnly ? `${all.length} conversations` : `${cursor + 1} of ${all.length}`;
  const note = hidden ? `${hidden} hidden` : readOnly ? "0 selectable"
    : cells >= 60 && item?.date ? `${"Updated".padEnd(16)}  ${"Size".padStart(8)}` : "";
  const body = [
    paint(columns(`${prefix} ${heading}`, count, cells), "bold"),
    note ? columns(position, note, cells) : fit(position, cells)
  ];
  if (hasFilter && !editing) body.push(paint("Filter: " + fit(filter, cells - 8, true), "cyan"));
  if (!matched.length) body.push(fit("No matches. Edit or clear the filter.", cells));
  const digits = String(matched.length).length;
  for (let row = start; row < Math.min(matched.length, start + height); row++) {
    const index = matched[row]!;
    const choice = choices[index]!;
    const label = listRow(choice, row + 1, digits, row === cursor, checked.has(index), cells);
    body.push(row === cursor ? paint(label, "cyan") : checked.has(index) ? paint(label, "green") : label);
  }
  if (gap) body.push("");
  for (const line of detailLines) body.push(fit(line, cells));
  if (notice) body.push(paint(fit(notice, cells), "yellow"));
  if (!matched.length && !editing) body.push(fit("/ Edit   Esc Clear", cells));
  else body.push(...help.map((line) => fit(line, cells)));
  if (editing) body.push(paint("Find: " + fit(draft, cells - 6, true), "cyan"));
  return body.join("\n");
});

export function selectConversations(config: ConversationCheckboxPromptOptions, context?: Context) {
  return checkboxPrompt({ ...config, output: context?.output ?? process.stdout }, context);
}

// 每段是一筆對話或一則警告，放得下時讓名稱、工作目錄及識別碼留在同一頁。
function reviewPages(paragraphs: string[], cells: number, room: number): string[][] {
  const blocks = paragraphs.map((text) => wrap(text, cells));
  if (blocks.reduce((sum, block) => sum + block.length, 0) <= room) return [blocks.flat()];
  const height = Math.max(1, room - 1);
  const pages: string[][] = [[]];
  for (const block of blocks) {
    let page = pages.at(-1)!;
    if (page.length && page.length + block.length > height) {
      page = [];
      pages.push(page);
    }
    for (const row of block) {
      if (page.length === height) {
        page = [];
        pages.push(page);
      }
      page.push(row);
    }
  }
  return pages;
}

const confirmPrompt = createPrompt<boolean, ConversationConfirmPromptOptions & OnScreen>((config, done) => {
  const [answer, setAnswer] = useState<boolean>();
  const [page, setPage] = useState(0);
  const { columns: cells, rows, paint } = useScreen(config.output);
  const prefix = usePrefix({ status: answer === undefined ? "idle" : "done" });
  const question = config.message.split("\n", 1)[0]!;
  const title = wrap(`${prefix} ${question}`, cells);
  const room = rows - title.length - 1;
  const review = useMemo(() => {
    const items = config.message.slice(question.length + 1);
    return reviewPages([...(items ? items.split("\n\n") : []), ...config.details ?? []], cells, room);
  }, [config.message, config.details, cells, room]);
  const pages = review.length;
  const current = Math.min(page, pages - 1);
  const tooSmall = cells < 24 || room < 0 || (pages > 1 ? room < 2 : review[0]!.length > room);
  const canConfirm = !tooSmall && current === pages - 1;
  useKeys((key) => {
    const finish = (value: boolean): void => {
      setAnswer(value);
      done(value);
    };
    if (key.name === "escape" || key.name === "n" || isEnterKey(key)) finish(false);
    else if (canConfirm && plain(key) && key.name === "y") finish(true);
    else if (plain(key)) setPage(move(key.name, current, pages, 1));
  });
  if (answer !== undefined) return wrap(`${prefix} ${question} ${answer ? "Yes" : "No"}`, cells).join("\n");
  if (tooSmall) return "Resize to review.\nEsc Cancel";
  const keys = !canConfirm ? "→ Next  Enter/n/Esc Cancel"
    : cells >= 39 ? "y Confirm    Enter/n/Esc Cancel  (y/N)" : "y Confirm  Enter/Esc No";
  return [
    paint(title.join("\n"), "bold"),
    ...review[current]!,
    ...(pages > 1 ? [paint(fit(`←→ Review ${current + 1}/${pages}   End Last`, cells), "yellow")] : []),
    fit(keys, cells)
  ].join("\n");
});

export function confirmConversationDeletion(config: ConversationConfirmPromptOptions, context?: Context) {
  return confirmPrompt({ ...config, output: context?.output ?? process.stdout }, context);
}

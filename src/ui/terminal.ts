import { useEffect, useKeypress, useRef, useState, type KeypressEvent } from "@inquirer/core";
import { styleText } from "node:util";
import width from "fast-string-width";

export type Screen = NodeJS.WritableStream & { rows?: number; columns?: number; isTTY?: boolean };
export type Key = KeypressEvent & { sequence?: string; meta?: boolean };
const glyphs = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const queryLimit = 4096;

// readline 將有括號標記的貼上拆成多個按鍵。整段只交給輸入欄，不能切換選取或確認刪除。
export function useKeys(onKey: (key: Key) => void, onPaste?: (text: string) => void): void {
  const paste = useRef<string | undefined>(undefined);
  useKeypress((key: Key, rl) => {
    rl.clearLine(0);
    if (key.name === "paste-start") {
      paste.current = "";
    } else if (key.name === "paste-end") {
      const text = paste.current;
      paste.current = undefined;
      if (text) onPaste?.(text);
    } else if (paste.current !== undefined) {
      if (onPaste && paste.current.length <= queryLimit) {
        paste.current += (key.sequence ?? "").replace(/[\r\n\t]/g, " ");
      }
    } else onKey(key);
  });
}

// 尺寸以提示實際寫入的終端為準。預留最右一欄與最後一列，避免自動換行捲走焦點。
export function useScreen(output: Screen) {
  const [, refresh] = useState(0);
  useEffect(() => {
    const resize = () => refresh((n) => n + 1);
    const bracketed = output.isTTY && process.env.TERM !== "dumb";
    if (bracketed) output.write("\x1b[?2004h");
    output.on("resize", resize);
    return () => {
      output.removeListener("resize", resize);
      if (bracketed) output.write("\x1b[?2004l");
    };
  }, [output]);
  const color = output.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
  return {
    columns: Math.max(1, (output.columns || 80) - 1),
    rows: Math.max(1, (output.rows || 24) - 1),
    paint: (text: string, style: "cyan" | "green" | "yellow" | "bold") =>
      color ? styleText(style, text, { validateStream: false }) : text
  };
}

export function backspace(text: string): string {
  if (!text) return "";
  return text.slice(0, glyphs.segment(text).containing(text.length - 1)!.index);
}

// 以終端顯示欄數量寬，截斷時保留整個字素。工作目錄與輸入中的查詢優先保留尾端。
export function fit(text: string, cells: number, tail = false): string {
  if (cells < 1) return "";
  if (width(text) <= cells) return text;
  const parts = glyphs.segment(text);
  let remaining = cells - 1;
  if (tail) {
    let begin = text.length;
    while (begin > 0) {
      const part = parts.containing(begin - 1)!;
      remaining -= width(part.segment);
      if (remaining < 0) break;
      begin = part.index;
    }
    return "…" + text.slice(begin);
  }
  for (const part of parts) {
    remaining -= width(part.segment);
    if (remaining < 0) return text.slice(0, part.index) + "…";
  }
  return text;
}

export function columns(left: string, right: string, cells: number): string {
  const space = cells - width(right);
  if (space < 4) return fit(right, cells);
  const label = fit(left, space - 2);
  return label + " ".repeat(space - width(label)) + right;
}

// 詳細資訊與確認畫面只換行，不省略名稱、風險或識別碼。
export function wrap(text: string, cells: number): string[] {
  const result: string[] = [];
  for (const line of text.split("\n")) {
    if (width(line) <= cells) {
      result.push(line);
      continue;
    }
    let row = "";
    let used = 0;
    for (const { segment } of glyphs.segment(line)) {
      const size = width(segment);
      if (row && used + size > cells) {
        const space = row.lastIndexOf(" ");
        const split = space > 0 && size === 1 && segment !== " " ? space + 1 : row.length;
        result.push(row.slice(0, split));
        row = row.slice(split);
        used = width(row);
        if (row && used + size > cells) {
          result.push(row);
          row = "";
          used = 0;
        }
        if (segment === " ") continue;
      }
      row += segment;
      used += size;
    }
    result.push(row);
  }
  return result;
}

export function move(key: string, active: number, total: number, step: number): number {
  if (!total) return 0;
  switch (key) {
    case "up": return (active + total - 1) % total;
    case "down": return (active + 1) % total;
    case "home": return 0;
    case "end": return total - 1;
    case "pageup": case "left": return Math.max(0, active - step);
    case "pagedown": case "right": return Math.min(total - 1, active + step);
    default: return active;
  }
}

export function pageStart(active: number, total: number, rows: number): number {
  return Math.max(0, Math.min(active - Math.floor(rows / 2), total - rows));
}

import { inject, vi } from "vitest";
import { fixtureTemp, fixtureTrash } from "./fixture-trash.js";

process.env.AI_CLEANER_FIXTURE_TRASH = inject("fixtureTrash");
// 測試的家目錄由各案例建立，不能沿用呼叫端指向其他家目錄的設定。
for (const name of ["CLAUDE_CONFIG_DIR", "CLAUDE_USER_DATA_DIR", "CODEX_HOME", "COPILOT_HOME", "GROK_HOME", "OPENCODE_DB"]) {
  delete process.env[name];
}

// 只替換暫存副本清理邊界；正式垃圾桶模組仍由原測試直接驗證。
vi.mock("../../src/fs/temporary.js", () => ({
  createTemporaryDirectory: fixtureTemp,
  discardTemporary: async (paths: string[]) => {
    for (const source of paths) await fixtureTrash(source, { force: true, recursive: true });
  }
}));

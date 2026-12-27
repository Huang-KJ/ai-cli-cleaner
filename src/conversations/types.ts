import type { ProviderId } from "../cleaners/types.js";
import type { OpenFileCheckFn, TrashFn } from "../cleaners/clean.js";
import type { CodexMetadataPaths } from "./codex-paths.js";

export interface AntigravityMetadata {
  kind: "antigravity";
  summaryDatabase?: string;
  historyFile?: string;
  lastConversationsFile?: string;
}

export type ConversationDeleteStrategy =
  | {
      kind: "local";
      metadata?:
        | AntigravityMetadata
        | ({ kind: "codex" } & CodexMetadataPaths)
        | {
            kind: "copilot";
            sessionStoreDatabase?: string;
          };
    }
  | {
      kind: "indexed";
    };

// 只隨本次選取傳遞，避免把內部版本資料寫入 JSON 或日誌。
export const reviewed = Symbol("reviewed");
export interface ConversationRecord {
  [reviewed]?: { files: string[]; rows?: string; memories?: string };
  key: string;
  providerId: ProviderId;
  providerName: string;
  id: string;
  title: string;
  parentId?: string;
  updatedAt?: string;
  workspace?: string;
  sizeBytes: number;
  sizeKnown?: boolean;
  dataPaths: string[];
  guardPaths: string[];
  deleteStrategy: ConversationDeleteStrategy;
  disabledReason?: string;
  warnings: string[];
}

export interface ConversationDiscovery {
  conversations: ConversationRecord[];
  warnings: string[];
}

export interface DeletionFailureDetails {
  deletedPaths?: string[];
  metadataChanged?: boolean;
  recoveryPath?: string;
}

export type DeletionError = Error & DeletionFailureDetails;

// 預檢期間一般檔案遭外部程式改寫或替換；從頭重新準備可能通過。連結、型別與權限變動不屬於此類。
export class PreflightChangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreflightChangeError";
  }
}

export interface ConversationDeleteFailure extends DeletionFailureDetails {
  conversation: ConversationRecord;
  error: Error;
}

export interface ConversationDeleteResult {
  deleted: ConversationRecord[];
  previewed: ConversationRecord[];
  failures: ConversationDeleteFailure[];
}

export interface DeleteConversationOptions {
  dryRun?: boolean;
  includeMemories?: boolean;
  home?: string;
  checkOpenPaths: OpenFileCheckFn;
  trash: TrashFn;
}

// ID 會用於路徑及資料庫查詢；拒絕路徑穿越、選項與控制字元。
export function assertConversationId(id: string): void {
  if (!id || id === "." || id === ".." || /^-/.test(id) || /[/\\\x00-\x20\x7f]/.test(id)) {
    throw new Error(`Invalid conversation ID: ${JSON.stringify(id)}`);
  }
}

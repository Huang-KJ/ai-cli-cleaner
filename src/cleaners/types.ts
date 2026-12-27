import type { ProviderId } from "./roots.js";
export type { ProviderId };

export interface CleanerManifest {
  id: ProviderId;
  name: string;
  deletePatterns: string[];
  // 這些清理目標必須是一般檔案，不能把同名目錄整批搬走。
  fileOnlyPatterns?: string[];
  // 預覽與搬移前都須比對內容的索引檔案。
  contentCheckPatterns?: string[];
  // 明確選擇包含記憶時，才合併這些清理路徑。
  memoryDeletePatterns?: string[];
  // 保留每個專案的指定子目錄，僅清理其餘直接子項。
  protectedChildRoots?: { root: string; childNames: string[] }[];
  datedDirectoryRoots?: string[];
  preservedPaths: string[];
}

export interface ScanEntry {
  providerId: ProviderId;
  providerName: string;
  pattern: string;
  path: string;
  exists: boolean;
  sizeBytes: number;
  identity?: ScanPathIdentity;
  contentDigest?: string;
  preservationGuards?: PreservationGuard[];
  sqliteGroup?: {
    basePath: string;
    members: string[];
    complete: boolean;
  };
  error?: Error;
}

export interface PreservationGuard {
  path: string;
  canonicalPath: string;
  identity?: { device: number; inode: number; kind: "directory" | "file" | "symlink" | "other" };
}

export interface ScanPathIdentity {
  device: number;
  inode: number;
  modifiedMs: number;
  changedMs?: number;
  sizeBytes: number;
  kind: "directory" | "file" | "symlink" | "other";
  canonicalPath?: string;
  treeFingerprint?: string;
  reviewDigest?: string;
}

export interface CleanFailure {
  entry: ScanEntry;
  error: Error;
}

export interface CleanResult {
  deleted: ScanEntry[];
  scanErrors: ScanEntry[];
  failures: CleanFailure[];
}

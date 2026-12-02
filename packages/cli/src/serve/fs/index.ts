/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` のワークスペース・ファイルシステム境界モジュール（serve/fs/）の
// 公開窓口（バレルファイル / barrel）。サブモジュールの公開 API をまとめて再エクスポートする。
// - paths.ts: パスの正規化とワークスペース外への脱出防止（resolveWithinWorkspace 等）
// - errors.ts: 型付きエラー FsError と種類（FsErrorKind）
// - policy.ts: サイズ上限、バイナリ判定、無視リスト、信頼判定などのポリシー
// - audit.ts: 監査イベント（fs.access / fs.denied）の発行
// - workspace-file-system.ts: 上記を組み合わせた読み書き本体（オーケストレーター）とファクトリー
// - text-cursor.ts: readText のページング用カーソル文字列の長さ上限（MAX_TEXT_CURSOR_CHARS）
// 主な利用元: serve/server/fs-factory.ts、serve/server.ts、serve/acp-http/dispatch.ts、
// serve/routes/workspace-file-read.ts・workspace-file-write.ts など。
// `type X` 付きの再エクスポートは型のみ（実行時には消える）で、Java の import と違い ESM では
// 値と型を区別して扱う（verbatimModuleSyntax 設定のため）。

export {
  canonicalizeWorkspace,
  canonicalizeWorkspaces,
  hasSuspiciousPathPattern,
  resolveWithinWorkspace,
  type Intent,
  type ResolvedPath,
} from './paths.js';
export {
  FsError,
  isFsError,
  type FsErrorKind,
  type FsErrorStatus,
} from './errors.js';
export {
  MAX_READ_BYTES,
  MAX_WRITE_BYTES,
  MAX_UPLOAD_BYTES,
  BINARY_PROBE_BYTES,
  assertTrustedForIntent,
  detectBinary,
  enforceReadBytesSize,
  enforceReadSize,
  enforceWriteSize,
  shouldIgnore,
  type IgnoreVerdict,
  type ReadSizeOutcome,
} from './policy.js';
export {
  FS_ACCESS_EVENT_TYPE,
  FS_DENIED_EVENT_TYPE,
  createAuditPublisher,
  type AuditContext,
  type AuditPublisher,
  type CreateAuditPublisherDeps,
  type FsAccessAuditPayload,
  type FsDeniedAuditPayload,
} from './audit.js';
export {
  OWNER_ONLY_NEW_FILE_MODE,
  createWorkspaceFileSystemFactory,
  isContentHash,
  resolveNewFileModeBits,
  type ContentHash,
  type CreateWorkspaceFileSystemFactoryDeps,
  type NewFileModePolicy,
  type FsEntry,
  type FsStat,
  type GlobOptions,
  type ListOptions,
  type ReadBytesOptions,
  type ReadBytesOutcome,
  type ReadMeta,
  type ReadTextOptions,
  type RequestContext,
  type SameHostToolTextWriteRequest,
  type WorkspaceFileSystem,
  type WorkspaceFileSystemFactory,
  type WriteMode,
  type WriteOutcome,
  type WriteTextAtomicOptions,
  type WriteTextAtomicOutcome,
} from './workspace-file-system.js';
export { MAX_TEXT_CURSOR_CHARS } from './text-cursor.js';

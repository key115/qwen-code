/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Multimodal media memory (upstream design M). The service below is the
 * ONLY entry point: collection writes happen exclusively from the omni
 * harness (M §14 — no daemon, no MCP surface), and Stage B recall reads
 * go through the same facade. Store/type modules are internal except for
 * the record types recall consumers need.
 *
 * 日本語
 * マルチモーダルのメディアメモリ（上流設計 M）。以下のサービスが「唯一の」入口である。
 * 収集の書き込みは omni ハーネスからのみ行われ（M §14 — デーモンも MCP 経由の公開もない）、
 * Stage B のリコール読み出しも同じファサードを経由する。ストア / 型のモジュールは内部扱いで、
 * 公開するのはリコールの利用者が必要とするレコード型だけ。
 *
 * 【補足】このファイルの役割: media-memory モジュールのバレル（再エクスポート専用ファイル）。
 * 外部のうち packages/core/src/omni/ 配下（memory-recall.ts、memory-side-query.ts、
 * recall-media-memory-tool.ts、policy/orchestrator.ts など）は主にここから import する。
 * ただし config/config.ts（config.js / registry.js）や omni/gc.ts（store.js など）は個別モジュールを直接 import している。
 * `type` 付きの export は型のみの再エクスポートで、実行時には消える（verbatimModuleSyntax 対応）。
 * 内訳: service.ts（収集・書き込み）、registry.ts（セッション内のメディアハンドル管理）、
 * recall.ts（読み出し）、config.ts（設定の正規化）、types.ts（レコード型）。store.ts はここから再エクスポートしない。
 */

export {
  MediaMemoryService,
  DEFAULT_MAX_INLINE_TEXT_BYTES,
  MEDIA_DETECTOR_VERSION,
  type MediaMemoryBinding,
  type PolicyOutputInput,
  type PolicyMediaOutputInput,
  type PolicyTextOutputInput,
  type PolicySucceededInput,
  type PolicySucceededCommit,
  type ReusableExecutionOutputs,
  type ReusableOutputRecord,
} from './service.js';
export {
  MediaResourceRegistry,
  type MediaResourceBinding,
  type OmniMediaRegistryView,
} from './registry.js';
export {
  MediaMemoryRecallService,
  MediaMemoryRecallRejection,
  type MediaMemoryCandidateSummary,
  type MediaMemoryRecallRequest,
  type MediaMemoryRecallResult,
  type MediaMemoryRecallFile,
  type MediaMemoryRecallEntry,
  type MediaMemoryRecallGap,
  type MediaMemoryRecallProvenance,
  type MediaMemoryRecallAdvisor,
  type MediaMemoryNextPolicyAction,
} from './recall.js';
export {
  OmniMemoryConfigError,
  DEFAULT_OMNI_MEMORY_CONFIG,
  OMNI_MEMORY_RECALL_KINDS,
  normalizeOmniMemoryConfig,
  type NormalizedOmniMemoryConfig,
  type NormalizedOmniMemoryCollection,
  type NormalizedOmniMemoryRecall,
  type NormalizedOmniMemorySideQuery,
  type OmniMemoryConfigView,
  type OmniMemoryRecallKind,
  type RawOmniMemorySettings,
} from './config.js';
export type {
  FileRecognizedCommit,
  FileRecognizedEvent,
  KnownMediaMemoryRole,
  MediaArtifactRef,
  MediaChannel,
  MediaCoverage,
  MediaExecutionOrigin,
  MediaFileId,
  MediaFileOrigin,
  MediaFileRecord,
  MediaFileVersionId,
  MediaFileVersionRecord,
  MediaMemoryEntryId,
  MediaMemorySnapshot,
  MediaPolicyExecutionRecord,
  MediaScope,
  MediaVersionRecognition,
  MediaVersionSource,
  NormalizedPolicyOutput,
  PolicyExecutionId,
} from './types.js';

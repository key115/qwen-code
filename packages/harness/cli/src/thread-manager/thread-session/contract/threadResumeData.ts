/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Entry,
  FileHistorySnapshot,
  LlmGenerationConfig,
  Message,
  TranscriptResumeReadState,
  TranscriptWorktreeSession,
} from '@qwen-code/core';

// 【補足】このファイルの役割: resume / fork でセッションを開く際に、transcript（会話記録）から
// 読み出した復元用データを 1 つにまとめた型。threadManager がセッションオープン時に組み立て、
// ThreadSession 側が会話履歴（messages）、ファイル履歴、モデル設定の復元に使う。
// `readonly` / `readonly T[]` は書き換え禁止を型で表すもので、Java の final + 不変リストに相当。
// `T | null` と `?`（undefined）を使い分けており、null は「明示的に無し」、省略は「不明・未指定」を表す。
export interface ThreadResumeData {
  // 【補足】fork 時に新 transcript へ書き写すエントリ群（fork でない resume では省略）。
  readonly forkTranscriptEntries?: readonly Entry[];
  readonly resumeState: TranscriptResumeReadState;
  readonly messages: readonly Message[];
  readonly fileHistorySnapshots: readonly FileHistorySnapshot[];
  readonly sourceSessionId: string;
  /** 源会话最后一次真实模型响应的模型；优先取 runtimeConfig，缺失时从消息投影。 （fork 元セッションで最後に実際にモデルが応答したときのモデル。runtimeConfig を優先し、無ければメッセージから投影する。） */
  readonly model?: string;
  readonly reasoningEffort?: string | null;
  readonly contextWindow?: number | null;
  readonly generation?: LlmGenerationConfig | null;
  /** 源会话的工作区目录（fork 产物与 SessionState 的目录事实）。 （fork 元セッションのワークスペースディレクトリ。fork 結果と SessionState が持つディレクトリ情報の事実。） */
  readonly directories?: readonly string[];
  /** 目标 fork 的 worktree 状态；null 表示落在普通目录。 （fork 先の worktree 状態。null は通常のディレクトリに配置されることを表す。） */
  readonly worktreeSession?: TranscriptWorktreeSession | null;
}

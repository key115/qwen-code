/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  TranscriptSessionInfo,
  TranscriptWorktreeSession,
} from '@qwen-code/core';

// 【補足】このファイルの役割: セッションを fork（既存会話の複製から新セッションを開始）する際の
// リクエスト型 ThreadForkRequest を定義する。入口（daemon / SDK 接続層）が組み立て、
// threadManager.ts の fork 処理と open/createForkTranscript.ts の createFork 系処理が受け取る。
// 省略可能（`?`）なフィールドは「入口が解決済みなら渡す、無ければ Manager 側で既定値を補う」という設計。

/**
 * 入口翻译好的 fork 意图，Manager 只执行，不再从 `CliArgs` 反推 fork 语义。
 * daemon / SDK 胶水只填 `sourceSessionId` 与 `sourceTranscriptPath`，能解析的入口可以
 * 补上源 project bucket、已解析的会话信息与 worktree 目标，复用同一套 `createFork`。
 *
 * 日本語
 * 入口側で翻訳済みの fork の意図。Manager はこれを実行するだけで、`CliArgs` から fork の
 * 意味を逆算することはもうしない。daemon / SDK のつなぎ層は `sourceSessionId` と
 * `sourceTranscriptPath` だけを埋め、解決できる入口は fork 元の project bucket、解決済みの
 * セッション情報、worktree の行き先も補って、同じ `createFork` を再利用できる。
 */
export interface ThreadForkRequest {
  readonly sourceSessionId: string;
  /** 源 transcript 绝对路径；入口解析，缺失时由 Manager 拒绝。 （fork 元 transcript の絶対パス。入口で解決し、無ければ Manager が拒否する。） */
  readonly sourceTranscriptPath?: string;
  /** 源 transcript 所属的 project bucket；缺省按入口给的 target project root。 （fork 元 transcript が属する project bucket。省略時は入口が渡した target project root を使う。） */
  readonly sourceProjectRoot?: string;
  /** 入口已解析的源会话信息（worktree / artifact root 等）；缺省由 Manager 投影。 （入口が解決済みの fork 元セッション情報（worktree / artifact root など）。省略時は Manager が投影して求める。） */
  readonly sourceSessionInfo?: TranscriptSessionInfo;
  /** fork 产物的 project bucket；缺省按 cwd 的 realpath。 （fork 結果の project bucket。省略時は cwd の realpath を使う。） */
  readonly targetProjectRoot?: string;
  /** fork 产物的工作目录；缺省按 target project root 或目标 worktree。 （fork 結果の作業ディレクトリ。省略時は target project root または対象 worktree。） */
  readonly targetCwd?: string;
  /** fork 是否接管源 worktree；缺省 null（不接管）。 （fork が fork 元の worktree を引き継ぐか。省略時は null（引き継がない）。） */
  readonly targetWorktreeSession?: TranscriptWorktreeSession | null;
  /** 新会话标题；缺省沿用源标题。 （新セッションのタイトル。省略時は fork 元のタイトルを引き継ぐ。） */
  readonly targetTitle?: string;
  // 【補足】resumeSessionAt / resumeDropsTurn は CLI の --resume-session-at / --resume-drops-turn に対応し、
  // fork 元の履歴をどの entry UUID まで引き継ぐか、切り詰めで捨てるターンが想定どおりかを指定する。
  // 詳細は open/createForkTranscript.ts の createForkTranscript() の引数コメントを参照。
  readonly resumeSessionAt?: string;
  readonly resumeDropsTurn?: string;
  /** checkpoint 迁移的严格模式。 （checkpoint（ファイル履歴スナップショット）移行の厳格モード。） */
  readonly strictFileHistoryRestore?: boolean;
}

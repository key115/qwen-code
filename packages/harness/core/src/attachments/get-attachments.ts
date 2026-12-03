/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview getAttachments() and getAttachmentMessages() — the main
 * attachment aggregation functions.
 *
 * getAttachments() orchestrates all generators in three layers:
 *   Layer 1 (sequential): user input processing (@mentions)
 *   Layer 2 (parallel):   state-based generators (changed files, skills, date)
 *   Layer 3 (parallel):   main-thread-only generators (IDE context)
 *
 * A 10-second absolute timeout applies to all generators. Failed generators
 * are silently discarded (silent degradation via maybe()).
 *
 * 日本語
 * getAttachments() と getAttachmentMessages() — 添付（attachment）を集約するメイン関数。
 *
 * getAttachments() はすべてのジェネレーターを 3 層で統括する:
 *   Layer 1（逐次）: ユーザー入力の処理（@メンション）
 *   Layer 2（並列）: 状態ベースのジェネレーター（変更ファイル、スキル、日付）
 *   Layer 3（並列）: メインスレッド専用のジェネレーター（IDE コンテキスト）
 *
 * すべてのジェネレーターに 10 秒の絶対タイムアウトがかかる。失敗したジェネレーターは
 * 黙って破棄される（maybe() による静かな縮退（silent degradation））。
 *
 * 【注意: 実装との差異】現在の実装には独立した Layer 3 は存在せず、Layer 1 と
 * Layer 2 の 2 段構成になっている（メインスレッド専用のもの（auto mode・goal state）は
 * Layer 2 の配列内で isMainThread により切り替えている）。また、キュー済みコマンドの
 * 添付（queuedCommandAttachmentsPromise）だけは 10 秒タイムアウトの対象外。
 */

// 【補足】このファイルの役割:
// - 1 ターン分の「添付」（モデルへ <system-reminder> などとして追加で渡す文脈情報）を
//   各ジェネレーター（generators/ 配下）から集めて 1 つの配列にまとめる、添付パイプラインの入口。
// - 主な呼び出し元:
//   - input/processor.ts — 人間のターン（ユーザーが入力したプロンプト。input は文字列）
//   - event-bus/llm/request-preparation.ts — ツール実行後の継続ターン（input === null。
//     「inter-turn」と呼ばれる）
// - 生成された Attachment は factory.ts の createAttachmentMessage() で
//   AttachmentMessage（トランスクリプトに残るメッセージ）に包まれ、送信時に
//   normalize.ts で各添付クラスの toUserMessages() によりプロバイダー向けメッセージへ変換される。
// - 個々の添付の形と文面は models/*.ts、生成ロジックは generators/*.ts にある。

import type { Config } from '../config/config.js';
import { noteHumanTurn } from '../messaging/outbound-tracking.js';
import { PlanModeExitAttachment } from './models/plan-attachments.js';
import { createAttachmentMessage } from './factory.js';
import {
  maybe,
  withTimeout,
  type AttachmentGeneratorDiagnostics,
} from './maybe.js';
import {
  processAtMentionedFiles,
  getChangedFiles,
} from './generators/file-generators.js';
import {
  getSkillListingAttachments,
  type SkillListingConfig,
} from './generators/skill-generators.js';
import { getDateChangeAttachments } from './generators/system-generators.js';
import { getEnvironmentAttachments } from './generators/environment-generators.js';
import {
  seedStaticMemoryPaths,
  getRelevantMemoriesAttachments,
} from './generators/memory-generators.js';
import {
  getPlanModeAttachments,
  getPlanModeReentryAttachment,
  getPlanModeExitAttachment,
  getPlanModeInterTurnAttachment,
  getVerifyPlanReminderAttachment,
} from './generators/plan-generators.js';
import {
  getAutoModeAttachments,
  getAutoModeExitAttachment,
  getUltraEffortAttachments,
} from './generators/auto-mode-generators.js';
import { getGoalStateAttachment } from './generators/goal-generators.js';
import { drainHookOutputAttachments } from './generators/hook-generators.js';
import { getTeamContextAttachment } from './generators/team-generators.js';
import { processMcpResourceMentions } from './generators/mcp-resource-generators.js';
import { getMcpInstructionsDeltaAttachments } from './generators/mcp-generators.js';
import { getLazyMcpReminderAttachments } from './generators/mcp-lazy-generator.js';
import {
  getAvailableAgentTypeNames,
  getAgentListingDeltaAttachments,
  processAgentMentions,
} from './generators/agent-generators.js';
import { processPeerMentions } from './generators/peer-mention-generators.js';
import { getWorkflowKeywordReminderAttachments } from './generators/workflow-generators.js';
import {
  drainPostCompactRestoreAttachments,
  drainPostCompactPlanAttachment,
  drainPendingPostCompactDeltaAttachments,
} from './generators/restore-generators.js';
import { getTodoReminderAttachments } from './generators/todo-generators.js';
import { getTaskReminderAttachments } from './generators/task-generators.js';
import type { TaskStore } from '../tasks/task-store.js';
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
  createToolFileStateCache,
} from '../utils/fileStateCache.js';
import { getAgentContext } from '../utils/agentContext.js';
import {
  emitSessionPhaseFinished,
  emitSessionPhaseStarted,
} from '../utils/diagnosticInterceptors.js';

import {
  type Attachment,
  type AttachmentMessage,
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  type QueuedCommand,
  QueuedCommandAttachment,
} from './types.js';
import type { Message } from '../protocol/index.js';
import type {
  ModelInputContentBlock,
  ModelStreamUserContent,
} from '../provider/modelStreamRequest.js';
import type { PastedContent } from '../input/types.js';
import type { SkillDefinition } from '@qwen-code/resource';
import type { PlanStateManager } from '../plan/planStateManager.js';
import {
  preparePastedImage,
  resizePastedImage,
} from '../input/image-pipeline.js';
import { mapWithConcurrency } from '../utils/generators.js';
import { runLogger } from '../utils/runLogger.js';
import { API_MAX_MEDIA_PER_REQUEST } from '../utils/constants.js';
import type { ImagePreparationContext } from '../hooks/imagePrepare.js';

/** Absolute timeout for optional attachment generators (ms). （任意の添付ジェネレーターに適用する絶対タイムアウト（ミリ秒）） */
// 【補足】10_000 の `_` は数値区切り文字（Java の 10_000 と同じ）。
const ATTACHMENT_TIMEOUT_MS = 10_000;

/** Options for getAttachments(). （getAttachments() のオプション） */
// 【補足】全プロパティが `?`（省略可能）。getAttachments() 内の分割代入で既定値を補う。
// Java でいえば「ビルダーで任意項目だけ設定するパラメーターオブジェクト」に近い。
export interface GetAttachmentsOptions {
  /**
   * Whether this is the main thread (affects IDE attachment generation).
   * Subagents should pass false to skip IDE-only generators.
   * @default true
   *
   * 日本語
   * メインスレッドかどうか（IDE 添付の生成に影響する）。
   * サブエージェントは false を渡して IDE 専用ジェネレーターをスキップすべき。
   * 【注意: 実装との差異】このファイルに IDE 添付のジェネレーターは無く、実際には
   * auto mode のリマインダー／終了通知と goal state リマインダーを出すかどうかの判定に使われる。
   */
  isMainThread?: boolean;

  /** Skip skill discovery/listing generation. （スキルの探索・一覧生成をスキップする） */
  skipSkillDiscovery?: boolean;

  /** Whether this is the first turn for this agent (affects skill delta). （このエージェントにとって最初のターンか（スキル一覧の差分計算に影響）） */
  isInitialTurn?: boolean;

  /**
   * Whether the write_todos tool is currently enabled for this session.
   * When false or omitted, todo_reminder generation is skipped.
   *
   * 日本語
   * このセッションで write_todos ツールが現在有効かどうか。
   * false または省略時は todo_reminder の生成をスキップする。
   */
  isTodoToolEnabled?: boolean;

  /**
   * Whether TaskUpdate is present in the current model-visible tool set.
   * Task reminders are not useful when the model cannot update task state.
   *
   * 日本語
   * モデルから見えるツール一覧に TaskUpdate が含まれているかどうか。
   * モデルがタスク状態を更新できないなら、タスクのリマインダーは役に立たない。
   */
  isTaskUpdateToolEnabled?: boolean;

  /** Persistent task store used for task reminders. （タスクリマインダーに使う永続タスクストア） */
  // 【補足】Pick<TaskStore, 'listTasks'> は「TaskStore のうち listTasks だけを持つ型」。
  // 必要なメソッドだけに依存させることで、テストでは listTasks だけのスタブを渡せる。
  taskStore?: Pick<TaskStore, 'listTasks'>;

  /** Configuration for skill listing generation. （スキル一覧生成の設定） */
  skillListingConfig?: SkillListingConfig;

  /** Raw user input before slash/command expansion; used by keyword reminders. （スラッシュコマンド展開前の生のユーザー入力。キーワードリマインダーで使う） */
  preExpansionInput?: string | null;

  /**
   * Whether a human typed this prompt into the local interactive composer.
   *
   * Gates peer-session `@`-mentions, which edit turn content and cost a peer
   * enumeration. Unlike its neighbours here, this defaults to **false**: new
   * capabilities ship TUI-first, and a surface added later should get nothing
   * until someone opts it in rather than inheriting it by omission.
   *
   * Distinct from `isMainThread` even though the two coincide at today's shared
   * call site: that one asks "is this the main agent rather than a sub-agent",
   * this one asks "did a human type it locally".
   *
   * 日本語
   * 人間がローカルの対話型入力欄（composer）にこのプロンプトを打ち込んだかどうか。
   *
   * ピアセッション（同じマシンで動く別の Qwen Code セッション）への `@` メンションを
   * 有効にするかの関門。これはターンの内容を書き換え、ピアの列挙というコストもかかる。
   * 周りのオプションと違い既定値は **false**。新機能はまず TUI で出荷するので、後から
   * 追加された入口（SDK など）は省略によって自動的に引き継ぐのではなく、誰かが明示的に
   * 有効化するまで何も得ないようにしている。
   *
   * 現在の共通の呼び出し箇所では `isMainThread` と値が一致するが別物である。
   * あちらは「サブエージェントではなくメインエージェントか」、こちらは
   * 「人間がローカルで入力したか」を問う。
   *
   * @default false
   */
  isTuiPrompt?: boolean;

  /** Current prompt explicitly ignored the local UltraCode keyword. （現在のプロンプトがローカルの UltraCode キーワードを明示的に無視した） */
  suppressWorkflowKeyword?: boolean;

  /** Current effective preference for the local-TUI keyword trigger. （ローカル TUI のキーワードトリガーに関する現在有効な設定） */
  workflowKeywordTriggerEnabled?: boolean;

  /** Derived live UltraCode state for persistent enter/sparse/exit reminders. （開始・簡易・終了の継続リマインダー用に導出した、現在の UltraCode 状態） */
  ultracodeActive?: boolean;

  /**
   * This is a non-meta prompt submitted by a user to the primary session.
   * UltraCode session reminders are never emitted for internal continuations.
   *
   * 日本語
   * これはユーザーがメインセッションに送信した、メタではない（内部生成でない）プロンプトである。
   * UltraCode のセッションリマインダーは内部的な継続ターンでは決して出さない。
   */
  ultracodeRegularUserPrompt?: boolean;

  /** Model context for queued input's internal image preparation hook. （キュー済み入力の内部画像準備フックに渡すモデルのコンテキスト） */
  imagePreparation?: ImagePreparationContext;

  /** Abort signal for queued-command image resize/upload work. （キュー済みコマンドの画像リサイズ・アップロード処理用の中断シグナル（AbortSignal）） */
  signal?: AbortSignal;

  /** Session diagnostics correlation for attachment generator timing. （添付ジェネレーターの所要時間を、セッション診断と紐付けるための情報） */
  diagnostics?: AttachmentGeneratorDiagnostics;
}

/**
 * Aggregate all attachment generators and return the combined list.
 *
 * @param input - User input text (null for tool-call-continuation turns)
 * @param ctx - Tool use context (readFileState, agentId, cwd, etc.)
 * @param queuedCommands - Commands queued for this agent
 * @param skills - Current skill list from SkillManager (null to skip)
 * @param options - Generation options
 * @param externalContext - External system references (memory, plan mode, agents, etc.)
 * @param planStateManager - Session-scoped plan lifecycle state (optional; plan attachments
 *                           are skipped when not provided)
 * @param messages - Current conversation history (used to derive plan attachment count)
 *
 * 日本語
 * すべての添付ジェネレーターを集約し、結合した一覧を返す。
 * 各 @param の訳:
 * - input: ユーザーの入力テキスト（ツール呼び出し後の継続ターンでは null）
 * - ctx: ツール使用コンテキスト（readFileState、agentId、cwd など。ターンをまたいで保持される可変状態）
 * - queuedCommands: このエージェント宛てにキューされたコマンド
 * - skills: SkillManager から得た現在のスキル一覧（null ならスキップ）
 * - options: 生成オプション
 * - externalContext: 外部システムへの参照（メモリ、プランモード、エージェントなど）
 * - planStateManager: セッション単位のプランのライフサイクル状態（任意。未指定ならプラン関連の添付はスキップ）
 * - messages: 現在の会話履歴（プラン添付の回数の導出などに使う）
 *
 * 【補足】処理の流れ:
 *   1. Layer 1（input !== null のときのみ）: @ファイル・@エージェント・@MCP リソースのメンションを解決。
 *   2. inter-turn（input === null）なら、プランモードの終了通知／短いリマインダーを差し込む。
 *      人間のターンなら、ターン途中でのみ意味を持つフラグをリセットする。
 *   3. @メンションされたパスについて AGENTS.md の JIT（遅延）探索を行う。
 *   4. Layer 2: 多数のジェネレーターを並列に起動し、Promise.all で待つ
 *      （キュー済みコマンド以外は 10 秒で打ち切り、[] 扱い）。
 *   5. 配列の順序どおりに結果を連結して返す（並列でも出力順は固定）。
 */
export async function getAttachments(
  input: string | null,
  ctx: AttachmentToolUseContext,
  queuedCommands: QueuedCommand[],
  skills: SkillDefinition[] | null,
  options: GetAttachmentsOptions = {},
  externalContext?: AttachmentExternalContext,
  planStateManager?: PlanStateManager,
  messages?: readonly Message[],
): Promise<Attachment[]> {
  // 【補足】オブジェクトの分割代入（destructuring）。`= true` などは「プロパティが
  // undefined のときの既定値」。Java にはない構文で、options.isMainThread ?? true と同等。
  const {
    isMainThread = true,
    skipSkillDiscovery = false,
    isInitialTurn = false,
    isTodoToolEnabled = false,
    isTaskUpdateToolEnabled = false,
    skillListingConfig,
    preExpansionInput,
    isTuiPrompt = false,
    suppressWorkflowKeyword = false,
    workflowKeywordTriggerEnabled = true,
    ultracodeActive = false,
    ultracodeRegularUserPrompt = false,
    imagePreparation = {},
    signal,
    diagnostics,
  } = options;
  const results: Attachment[] = [];
  const startedAt = Date.now();
  // 【補足】診断（diagnostics）用のフェーズ開始イベント。sessionId があるときだけ発行し、
  // 関数末尾の emitSessionPhaseFinished() と対になって所要時間を記録する。
  if (diagnostics?.sessionId) {
    emitSessionPhaseStarted({
      sessionId: diagnostics.sessionId,
      phase: 'input.attachments.collect',
      data: {
        turn_id: diagnostics.turnId,
        loop_id: diagnostics.loopId,
        attachment_phase: diagnostics.phase,
        has_input: input !== null,
        is_main_thread: isMainThread,
        is_initial_turn: isInitialTurn,
      },
    });
  }

  // ── Layer 1: User input attachments (sequential, must run first) ──
  // @file mentions update readFileState which Layer 2 uses for dedup.
  //
  // 日本語
  // ── Layer 1: ユーザー入力由来の添付（逐次実行。最初に走らせる必要がある）──
  // @ファイルメンションは readFileState を更新し、Layer 2 はそれを重複排除（dedup）に使う。

  /**
   * The peer-mention pass, bound to Layer 1's finished output.
   *
   * Deferred to Layer 2 rather than awaited here, because it is the one Layer-1
   * task whose cost is I/O nobody is waiting on: a registry read plus a
   * 250 ms-capped connect per peer. Running it inline made that additive on
   * every human TUI turn; running it alongside changed-files and skills hides
   * it behind work already in flight.
   *
   * Precedence is unaffected. The closure captures `atMentions` and
   * `agentMentions` *after* both have resolved, so the peer parser still sees
   * the complete set of tokens the earlier passes claimed — Layer 2 runs after
   * Layer 1, and only its own tasks run concurrently with each other.
   *
   * 日本語
   * ピアメンションの処理。Layer 1 の完了済み出力に紐付けた関数として保持する。
   *
   * ここで await せず Layer 2 に回すのは、Layer 1 の中でこれだけが「誰も待っていない I/O」
   * にコストがかかる処理だから（レジストリの読み取り＋ピアごとに最大 250ms の接続）。
   * ここで直列に実行すると人間の TUI ターンごとにその時間が加算されるが、変更ファイルや
   * スキルの処理と並べて走らせれば、すでに進行中の処理の陰に隠せる。
   *
   * 優先順位は変わらない。クロージャは `atMentions` と `agentMentions` が両方確定した
   * *後* にそれらを捕捉するので、ピアのパーサーは先行処理が確保したトークンの完全な集合を
   * 参照できる — Layer 2 は Layer 1 の後に走り、並行するのは Layer 2 内のタスク同士だけである。
   */
  // 【補足】型 `(() => Promise<Attachment[]>) | undefined` は「引数なしで Promise を返す関数、
  // または undefined」。Java の Supplier<CompletableFuture<...>> を null 許容で持つイメージ。
  let peerMentionPass: (() => Promise<Attachment[]>) | undefined;

  if (input !== null) {
    // 【補足】@エージェント名 のメンションは同期的に解決し、その名前集合を
    // processAtMentionedFiles() に渡して「ファイル名としては扱わない」ようにする。
    const agentMentions = processAgentMentions(input, externalContext);
    const agentNames = new Set(agentMentions.map((a) => a.agentType));
    // 【補足】@ファイルと @MCP リソースは互いに独立なので Promise.all で並行に解決する。
    // 配列の分割代入 `[a, b] =` で 2 つの結果を順に受け取る。
    const [atMentions, mcpResources] = await Promise.all([
      withTimeout(
        'processAtMentionedFiles',
        () => processAtMentionedFiles(input, ctx, agentNames, signal),
        ATTACHMENT_TIMEOUT_MS,
        diagnostics,
      ),
      // MCP timeouts are per resource, preserving other successes.
      // MCP のタイムアウトはリソースごとに適用され、他の成功分は保持される。
      processMcpResourceMentions(input, externalContext, signal),
    ]);
    results.push(...atMentions, ...agentMentions, ...mcpResources);

    // 【補足】ピアメンションはローカル TUI で人間が入力したときだけ。ここでは実行せず
    // クロージャを用意しておき、後述の layer2Promises の先頭で実行する。
    if (isTuiPrompt) {
      const mentionText = input;
      const claimed = [...atMentions, ...agentMentions];
      peerMentionPass = () =>
        processPeerMentions(mentionText, ctx.cwd, claimed);
    }
  }

  // ── Inter-turn path: inject plan_mode reminder between tool rounds ──
  // input === null means this is called from agent-loop after a tool round.
  //
  // 日本語
  // ── inter-turn 経路: ツール実行ラウンドの合間に plan_mode リマインダーを差し込む ──
  // input === null は、ツール実行ラウンドの後にエージェントループから呼ばれたことを意味する。
  if (input === null) {
    // 【補足】planModeJustEntered / JustExited は enter/exit_plan_mode ツールが ctx に立てる
    // 一回限りのフラグ。読んだ直後に false に戻して「消費」する（2 回処理しないため）。
    const justEntered = ctx.planModeJustEntered ?? false;
    ctx.planModeJustEntered = false;

    const justExited = ctx.planModeJustExited ?? false;
    ctx.planModeJustExited = false;

    if (justExited) {
      // Inject plan_mode_exit immediately so the model knows it can start coding
      // without waiting for the next human turn. Also disarm the planStateManager
      // exit flag so the human-turn path doesn't emit a second plan_mode_exit.
      //
      // 日本語
      // plan_mode_exit を即座に差し込み、次の人間のターンを待たずにコーディングを
      // 始めてよいことをモデルに知らせる。あわせて planStateManager 側の終了フラグも解除し、
      // 人間のターンの経路で 2 回目の plan_mode_exit が出ないようにする。
      if (planStateManager) {
        planStateManager.consumeExitAttachmentFlag();
      }
      const planFilePath = ctx.currentPlanFilePath ?? '';
      results.push(
        new PlanModeExitAttachment({
          type: 'plan_mode_exit' as const,
          planFilePath,
          // Performance trade-off: assume the plan file exists when we have a path,
          // since it was just written by the model during plan mode. This avoids a
          // fileExistsSync() call on the inter-turn hot path. The human-turn path
          // (getPlanModeExitAttachment) performs a real filesystem check.
          //
          // 日本語
          // 性能上のトレードオフ: パスがあればプランファイルは存在するものとみなす
          // （プランモード中にモデルが書いたばかりのため）。これで inter-turn のホットパスでの
          // fileExistsSync() 呼び出しを避けている。人間のターンの経路
          // （getPlanModeExitAttachment）は実際にファイルシステムを確認する。
          planExists: planFilePath.length > 0,
        }),
      );
    } else {
      // Emit at most one inter-turn plan reminder per assistant turn.
      // inter-turn のプランリマインダーは、アシスタントの 1 ターンにつき最大 1 回だけ出す。
      const alreadyEmitted = ctx.interTurnSparseEmittedThisTurn ?? false;
      if (!alreadyEmitted) {
        const isPlanActive = planStateManager?.isActive ?? false;
        const interTurnAttachments = getPlanModeInterTurnAttachment(
          isPlanActive,
          ctx.isMainAgent,
          ctx.currentPlanFilePath,
          justEntered,
          // Only resolve the policy-filtered listing when the reminder will
          // actually be emitted — the generator returns [] otherwise.
          // ポリシーで絞り込んだエージェント一覧は、リマインダーが実際に出るときだけ
          // 解決する — それ以外ではジェネレーターは [] を返すため。
          isPlanActive
            ? getAvailableAgentTypeNames(externalContext)
            : undefined,
          ctx.config?.isAsyncUserInteractionEnabled() === true,
        );
        // Only set the guard flag when we actually emitted something.
        // getPlanModeInterTurnAttachment returns [] when not in plan mode,
        // and setting the flag on an empty return would block a later
        // emission after EnterPlanMode runs mid-turn.
        //
        // 日本語
        // ガード用フラグは実際に何かを出したときだけ立てる。
        // getPlanModeInterTurnAttachment はプランモード外なら [] を返すので、空のときに
        // フラグを立てると、ターン途中で EnterPlanMode が実行された後の出力を妨げてしまう。
        if (interTurnAttachments.length > 0) {
          ctx.interTurnSparseEmittedThisTurn = true;
        }
        results.push(...interTurnAttachments);
      }
    }
  } else {
    // Human-turn boundary: clear flags that are only meaningful mid-turn.
    // Handles the edge case where enter/exit_plan_mode was the last tool call
    // in a turn — no inter-turn injection ran to consume the flag.
    //
    // 日本語
    // 人間のターンの境界: ターン途中でのみ意味を持つフラグをクリアする。
    // enter/exit_plan_mode がターンの最後のツール呼び出しだった場合（inter-turn の差し込みが
    // 走らずフラグが消費されなかった）という端のケースに対処する。
    ctx.planModeJustEntered = false;
    ctx.planModeJustExited = false;
    ctx.interTurnSparseEmittedThisTurn = false;
  }

  // ── Layer 2: Thread-safe attachments (parallel) ──
  // ── Layer 2: 並行実行しても安全な添付（並列）──

  // Plan generators only run on human turns (input !== null) and when
  // planStateManager is provided. Inter-turn plan reminders use the
  // lightweight getPlanModeInterTurnAttachment() path above.
  //
  // 日本語
  // プラン関連のジェネレーターは、人間のターン（input !== null）かつ planStateManager が
  // 渡されたときだけ実行する。inter-turn のプランリマインダーは上の軽量な
  // getPlanModeInterTurnAttachment() 経路を使う。
  // 【補足】`!!x` は値を boolean に変換する JavaScript の慣用句（undefined → false）。
  const shouldRunPlanGenerators = input !== null && !!planStateManager;

  // Seed static memory paths for JIT dedup before async generators run.
  // 非同期ジェネレーターが走る前に、JIT 探索の重複排除用に静的メモリのパスを登録しておく。
  seedStaticMemoryPaths(ctx, externalContext);

  // ── JIT AGENTS.md discovery for @-mentioned file paths ──
  // MUST run AFTER seedStaticMemoryPaths and BEFORE Layer 2's
  // getRelevantMemoriesAttachments. Otherwise the first-turn seed would
  // absorb the just-discovered JIT path into loadedNestedMemoryPaths and
  // cause the relevant_memories generator to suppress it.
  // Aligned with CC: only Read tool and @-mentions trigger JIT discovery.
  //
  // 日本語
  // ── @メンションされたファイルパスに対する AGENTS.md の JIT（必要時）探索 ──
  // 必ず seedStaticMemoryPaths の「後」、かつ Layer 2 の getRelevantMemoriesAttachments の
  // 「前」に実行すること。そうしないと、初回ターンのシードが今見つけた JIT パスを
  // loadedNestedMemoryPaths に吸収してしまい、relevant_memories ジェネレーターが
  // それを出さなくなる。
  // CC（Claude Code）に合わせ、JIT 探索を起こすのは Read ツールと @メンションだけ。
  const mgr = externalContext?.memoryContextManager;
  if (mgr?.discoverContext && input !== null) {
    // Only successfully resolved files can trigger nested memory discovery.
    // 解決に成功したファイルだけが、入れ子のメモリ探索を起こせる。
    // 【補足】ファイル系の添付は filename、ディレクトリ添付は path を持つので、
    // それぞれからパスを取り出し、Set で重複を除いてから配列に戻している。
    const mentionedPaths = [
      ...new Set(
        results.flatMap((a) =>
          'filename' in a
            ? [a.filename]
            : a.type === 'directory'
              ? [a.path]
              : [],
        ),
      ),
    ];
    if (mentionedPaths.length > 0) {
      // 【補足】Promise.allSettled は一部が失敗しても全件の完了を待ち、例外を投げない。
      // 探索の失敗で添付収集全体が止まらないようにするため。
      // discoverContext! の `!` は「ここでは undefined でない」と型チェッカーに伝える非 null 表明。
      await Promise.allSettled(
        mentionedPaths.map((p) => mgr.discoverContext!(p, [ctx.cwd])),
      );
    }
  }

  // Queued commands are durable user input, not optional ambient context.
  // Start their image work alongside the other generators, but do not subject
  // it to ATTACHMENT_TIMEOUT_MS below: timing it out would return no attachment
  // while agent-loop still consumes the queued command.
  //
  // 日本語
  // キュー済みコマンドは、任意の周辺文脈ではなく失われてはならないユーザー入力である。
  // 画像処理は他のジェネレーターと同時に開始するが、下の ATTACHMENT_TIMEOUT_MS は適用しない。
  // タイムアウトさせると添付が返らないのに、エージェントループ側ではキュー済みコマンドを
  // 消費済みとして扱ってしまう（＝ユーザー入力が消える）ため。
  // 【補足】ここでは await せず Promise のまま保持し、layer2Promises に入れて並列に待つ。
  // failureMode: 'throw' は画像準備フックの失敗を例外として上げさせる指定（各画像の
  // catch で文字列に置き換える）。
  const queuedCommandAttachmentsPromise = buildQueuedCommandAttachments(
    queuedCommands,
    {
      agentId: ctx.agentId,
      isMainAgent: ctx.isMainAgent,
      imagePreparation: { config: ctx.config, ...imagePreparation, failureMode: 'throw' },
      signal,
    },
  );

  // 【補足】プランモードの添付。再突入通知（reentry）が出るならそれだけを返し、
  // 出ないときに定期リマインダー（getPlanModeAttachments）を評価する。
  // `(() => {...})()` は即時実行関数（IIFE）。中身は同期処理で、Promise.resolve で包んで
  // 他のジェネレーターと同じ Promise<Attachment[]> の形にそろえている。
  const planModePromise: Promise<Attachment[]> = shouldRunPlanGenerators
    ? Promise.resolve(
        (() => {
          const reentry = getPlanModeReentryAttachment(
            ctx,
            externalContext,
            planStateManager,
          );
          if (reentry.length > 0) return reentry;
          return getPlanModeAttachments(
            ctx,
            externalContext,
            planStateManager,
            messages,
          );
        })(),
      )
    : Promise.resolve([]);

  // Re-announcements deferred by a mid-tool compaction. Drained on the first
  // pass of either kind, because a cancelled tool skips the continuation and
  // goes straight to the next human turn. On a human turn the plan generator
  // owns the plan_mode reminder, so a queued copy is dropped when it emitted.
  //
  // 日本語
  // ツール実行途中に起きたコンパクション（会話履歴の圧縮）で先送りされた再告知。
  // どちらの種類（人間のターン / inter-turn）でも最初の呼び出しで取り出す。ツールが
  // キャンセルされると継続ターンを経ずに次の人間のターンへ直接進むため。
  // 人間のターンでは plan_mode リマインダーはプランジェネレーターが担当するので、
  // そちらが出力した場合はキューにあった plan_mode の写しを捨てる。
  const deferredPostCompactDeltas =
    drainPendingPostCompactDeltaAttachments(ctx);
  const deferredPostCompactDeltasPromise = planModePromise.then((planMode) =>
    planMode.length > 0
      ? deferredPostCompactDeltas.filter((a) => a.type !== 'plan_mode')
      : deferredPostCompactDeltas,
  );

  // 【補足】Layer 2 の全ジェネレーターを Promise の配列として並べる。配列の順序が
  // そのまま最終的な添付の順序になる（Promise.all は完了順ではなく配列順で結果を返す）。
  // 条件を満たさない項目は Promise.resolve([]) を置いて位置をそろえている。
  // maybe() で包んだものは例外時に [] になる（失敗を握りつぶす縮退）。
  const layer2Promises: Array<Promise<Attachment[]>> = [
    // Peer @-mentions. First in the array so the attachment keeps the position
    // it had when this ran inline — directly after Layer 1's own output.
    // `withTimeout` is a stall backstop, not the cost bound; that is the
    // per-probe budget inside listAllPeers().
    //
    // 日本語
    // ピアへの @メンション。インラインで実行していた頃と同じ位置（Layer 1 の出力の直後）を
    // 保つため、配列の先頭に置く。`withTimeout` は停止に備えた最後の安全策であってコストの
    // 上限ではない。コストの上限は listAllPeers() 内部のピアごとの接続確認の予算が担う。
    // 【補足】`...(cond ? [x] : [])` は条件付きで要素を 1 つ追加するスプレッド構文の慣用句。
    ...(peerMentionPass
      ? [
          withTimeout(
            'processPeerMentions',
            peerMentionPass,
            ATTACHMENT_TIMEOUT_MS,
            diagnostics,
          ),
        ]
      : []),

    // Ahead of the generators so fresh deltas follow the re-announced baseline.
    // 各ジェネレーターより前に置き、新しい差分が再告知された基準の後に続くようにする。
    deferredPostCompactDeltasPromise,

    // Changed files (external modifications since last read)
    // 変更されたファイル（最後に読んでから外部で変更されたもの）
    maybe(
      'getChangedFiles',
      async () => getChangedFiles(ctx),
      diagnostics,
    ),

    // Skill listing (delta-based)
    // スキル一覧（差分ベース）
    !skipSkillDiscovery && skills !== null
      ? maybe(
          'getSkillListingAttachments',
          () =>
            getSkillListingAttachments(
              ctx,
              skills,
              isInitialTurn,
              skillListingConfig,
            ),
          diagnostics,
        )
      : Promise.resolve([]),

    // Environment changes on both human turns and tool continuations.
    // 環境（作業ディレクトリ・OS など）の変化。人間のターンとツール後の継続の両方で見る。
    maybe(
      'getEnvironmentAttachments',
      () => getEnvironmentAttachments(ctx, messages),
      diagnostics,
    ),

    // Date change detection
    // 日付変更の検出
    maybe(
      'getDateChangeAttachments',
      () => getDateChangeAttachments(ctx, messages),
      diagnostics,
    ),

    // Queued commands for this agent (async: resizes and uploads images)
    // このエージェント宛てのキュー済みコマンド（非同期: 画像のリサイズとアップロードを行う）
    queuedCommandAttachmentsPromise,

    // Memory: newly discovered JIT memory files (delta by path set)
    // メモリ: 新たに JIT 探索で見つかったメモリファイル（パス集合による差分）
    maybe(
      'getRelevantMemoriesAttachments',
      () => getRelevantMemoriesAttachments(ctx, externalContext),
      diagnostics,
    ),

    // Plan mode: periodic throttled reminder OR one-shot reentry notification — human-turn only.
    // Inter-turn plan reminders are handled by getPlanModeInterTurnAttachment().
    // Reentry and normal plan_mode are mutually exclusive: if reentry fires, skip the
    // periodic reminder (plan_mode_reentry already contains all necessary context).
    //
    // 日本語
    // プランモード: 間引きされた定期リマインダー、または一回限りの再突入通知 — 人間のターンのみ。
    // inter-turn のプランリマインダーは getPlanModeInterTurnAttachment() が扱う。
    // 再突入通知と通常の plan_mode は排他的: 再突入が出たら定期リマインダーは省く
    // （plan_mode_reentry が必要な文脈をすべて含んでいるため）。
    planModePromise,

    // Plan mode: one-shot exit notification — human-turn only.
    // プランモード: 一回限りの終了通知 — 人間のターンのみ。
    shouldRunPlanGenerators
      ? Promise.resolve(
          getPlanModeExitAttachment(ctx, externalContext, planStateManager),
        )
      : Promise.resolve([]),

    // Verify plan reminder: every 10 turns post plan-mode exit — human-turn only.
    // プラン検証リマインダー: プランモード終了後 10 ターンごと — 人間のターンのみ。
    shouldRunPlanGenerators
      ? Promise.resolve(getVerifyPlanReminderAttachment(planStateManager))
      : Promise.resolve([]),

    // Auto mode: periodic throttled reminder — human-turn only. Auto mode has no
    // confirmation dialog, so this is the only thing left telling the model it is
    // running unattended.
    //
    // 日本語
    // オートモード: 間引きされた定期リマインダー — 人間のターンのみ。オートモードには
    // 確認ダイアログが無いので、モデルに「無人で動いている」と伝えるのはこれだけになる。
    input !== null && isMainThread
      ? Promise.resolve(
          getAutoModeAttachments(ctx.permission?.getPermissionMode(), messages),
        )
      : Promise.resolve([]),

    // Auto mode: one-shot exit notification — human-turn only.
    // オートモード: 一回限りの終了通知 — 人間のターンのみ。
    input !== null && isMainThread
      ? Promise.resolve(
          getAutoModeExitAttachment(
            ctx.config?.permission?.autoClassifier,
            ctx.permission?.getSessionId(),
            ctx.permission?.getPermissionMode(),
          ),
        )
      : Promise.resolve([]),

    // UltraCode session reminders are explicitly enabled by the primary
    // CLI/headless input path. They are never inferred from transport text.
    //
    // 日本語
    // UltraCode のセッションリマインダーは、メインの CLI／ヘッドレス入力経路が明示的に
    // 有効化したときだけ出す。送られてきたテキストから推測することは決してない。
    input !== null && ultracodeRegularUserPrompt
      ? Promise.resolve(getUltraEffortAttachments(ultracodeActive, messages))
      : Promise.resolve([]),

    // Goal state reminder — main thread only, on BOTH human turns and
    // inter-turn (input === null) rounds. The goal loop advances almost
    // entirely through non-human turns driven by the Stop hook, so gating this
    // on human turns would hide the turn budget for the whole loop. Injected
    // here (message layer) instead of the system prompt so the per-turn
    // counter never invalidates the prompt cache.
    //
    // 日本語
    // ゴール状態のリマインダー — メインスレッドのみ。人間のターンと inter-turn
    // （input === null）のラウンドの「両方」で出す。ゴールループはほぼ全体が Stop フックに
    // 駆動される非人間ターンで進むため、人間のターンに限定するとループ全体でターン予算が
    // 見えなくなる。システムプロンプトではなくここ（メッセージ層）で差し込むのは、
    // ターンごとのカウンターでプロンプトキャッシュを無効化しないため。
    isMainThread
      ? Promise.resolve(getGoalStateAttachment(ctx.config))
      : Promise.resolve([]),

    // Hook outputs (queue drain — synchronous)
    // フックの出力（キューから取り出す — 同期処理）
    Promise.resolve(drainHookOutputAttachments(ctx)),

    // Team context (delta by hash)
    // チーム（サブエージェント群）の状況（ハッシュによる差分）
    maybe(
      'getTeamContextAttachment',
      () => getTeamContextAttachment(ctx, externalContext),
      diagnostics,
    ),

    // Post-compact deferred injection (tool-tail scenario).
    // When compaction fires while a tool_use is pending (hasPendingToolTail),
    // recovery attachments are queued on ctx rather than injected synchronously.
    // Drained here on the first inter-turn pass after the tool_result arrives.
    //
    // 日本語
    // コンパクション後の遅延注入（ツール末尾シナリオ）。
    // tool_use が保留中（hasPendingToolTail）にコンパクションが起きた場合、復元用の添付は
    // その場で同期的に差し込まず ctx にキューしておく。tool_result が届いた後の最初の
    // inter-turn の呼び出しで、ここから取り出す。
    // 【補足】tool_use と tool_result の間にメッセージを挟むと API がエラーにするため、
    // このような先送りが必要になる【推測】。
    Promise.resolve(
      input === null
        ? [
            ...drainPostCompactRestoreAttachments(ctx),
            ...drainPostCompactPlanAttachment(ctx),
          ]
        : [],
    ),

    // MCP instructions delta (delta by server name set)
    // MCP サーバーの instructions の差分（サーバー名集合による差分）
    Promise.resolve(getMcpInstructionsDeltaAttachments(ctx, externalContext)),

    // Lazy MCP loading: full catalog once, then only tool additions/removals.
    // Kept outside the cacheable prefix so catalog changes do not break the
    // prompt cache.
    //
    // 日本語
    // MCP の遅延読み込み: 最初に全カタログを 1 回、その後はツールの追加・削除だけを伝える。
    // キャッシュ可能な先頭部分（システムプロンプト等）の外に置くことで、カタログが変わっても
    // プロンプトキャッシュを壊さない。
    Promise.resolve(getLazyMcpReminderAttachments(ctx, externalContext)),

    // Agent listing delta (initial full list + incremental add/remove)
    // エージェント一覧の差分（初回は全件、以降は追加・削除の増分）
    Promise.resolve(getAgentListingDeltaAttachments(ctx, externalContext)),

    // Workflow opt-in reminder: only when a local TUI prompt contains the
    // standalone UltraCode keyword and the Workflow tool is enabled this turn.
    //
    // 日本語
    // Workflow のオプトイン・リマインダー: ローカル TUI のプロンプトに単独の UltraCode
    // キーワードが含まれ、かつこのターンで Workflow ツールが有効なときだけ出す。
    isTuiPrompt && workflowKeywordTriggerEnabled && !suppressWorkflowKeyword
      ? Promise.resolve(
          getWorkflowKeywordReminderAttachments(
            preExpansionInput === undefined ? input : preExpansionInput,
            externalContext,
          ),
        )
      : Promise.resolve([]),

    // Todo reminder: throttled injection when write_todos hasn't been called
    // recently. Fires on both human-turn boundaries (input !== null) and
    // inter-turn boundaries (input === null) so compaction-resume sessions
    // are covered even when the first assistant turn is in agent-loop.
    //
    // 日本語
    // Todo リマインダー: write_todos がしばらく呼ばれていないときに間引いて差し込む。
    // 人間のターン境界（input !== null）と inter-turn 境界（input === null）の両方で発火する
    // ので、コンパクション後に再開したセッションで最初のアシスタントターンが
    // エージェントループ内にある場合もカバーできる。
    Promise.resolve(
      getTodoReminderAttachments(
        messages,
        isTodoToolEnabled,
        ctx.lastKnownTodos,
      ),
    ),

    // Persistent task state is read from disk so reminders survive
    // compaction, resume, and updates made by another process.
    // 永続タスクの状態はディスクから読むので、リマインダーはコンパクション・再開・
    // 別プロセスによる更新を経ても正しく保たれる。
    getTaskReminderAttachments(
      messages,
      options.taskStore,
      isTaskUpdateToolEnabled,
    ),
  ];

  // 【補足】各 Promise を「本体」と「10 秒後に [] で解決するタイマー」の Promise.race に
  // かける（先に終わった方を採用）。キュー済みコマンドだけは失ってはいけない入力なので
  // race にかけない（内部で 30 秒の画像処理タイムアウトを別途持つ）。
  // なお race に負けた本体の処理はキャンセルされず、裏で走り続けて結果が捨てられる。
  const layer2Results = await Promise.all(
    layer2Promises.map((promise) => {
      if (promise === queuedCommandAttachmentsPromise) {
        return promise;
      }
      return Promise.race([
        promise,
        new Promise<Attachment[]>((resolve) =>
          setTimeout(() => resolve([]), ATTACHMENT_TIMEOUT_MS),
        ),
      ]);
    }),
  );

  for (const layerResult of layer2Results) {
    results.push(...layerResult);
  }

  if (diagnostics?.sessionId) {
    emitSessionPhaseFinished({
      sessionId: diagnostics.sessionId,
      phase: 'input.attachments.collect',
      durationMs: Date.now() - startedAt,
      success: true,
      data: {
        turn_id: diagnostics.turnId,
        loop_id: diagnostics.loopId,
        attachment_phase: diagnostics.phase,
        count: results.length,
      },
    });
  }
  return results;
}

/**
 * Collect all attachment messages for a turn and return them as an array.
 *
 * This is the primary API for the QueryEngine integration.
 *
 * 日本語
 * 1 ターン分の添付メッセージをすべて集め、配列として返す。
 *
 * QueryEngine と統合する際の主要 API である。
 * 【補足】getAttachments() の結果を createAttachmentMessage() で AttachmentMessage
 * （uuid とタイムスタンプを持つトランスクリプト用メッセージ）に包むだけの薄いラッパー。
 * 呼び出し元: input/processor.ts（人間のターン）、event-bus/llm/request-preparation.ts（inter-turn）。
 */
export async function getAttachmentMessages(
  input: string | null,
  ctx: AttachmentToolUseContext,
  queuedCommands: QueuedCommand[],
  skills: SkillDefinition[] | null,
  options: GetAttachmentsOptions = {},
  externalContext?: AttachmentExternalContext,
  planStateManager?: PlanStateManager,
  messages?: readonly Message[],
): Promise<AttachmentMessage[]> {
  const attachments = await getAttachments(
    input,
    ctx,
    queuedCommands,
    skills,
    options,
    externalContext,
    planStateManager,
    messages,
  );

  return attachments.map(createAttachmentMessage);
}

// ── Helpers ──
// ── ヘルパー ──

/** Bounded concurrency for queued-command image resize/upload. （キュー済みコマンドの画像リサイズ・アップロードの同時実行数の上限） */
const QUEUED_IMAGE_CONCURRENCY = 3;
/** Maximum wall time for all queued-command image work in one drain. （1 回の取り出しにおける、キュー済みコマンドの画像処理全体の最大実時間） */
const QUEUED_IMAGE_PROCESSING_TIMEOUT_MS = 30_000;

// 【補足】buildQueuedCommandAttachments() 用のオプション。getAttachments() から
// ctx の agentId / isMainAgent と画像準備コンテキストが渡される。
interface BuildQueuedCommandAttachmentsOptions {
  agentId?: string;
  isMainAgent?: boolean;
  /** Uses the same internal image preparation hook as normal submission. （通常の送信と同じ内部画像準備フックを使う） */
  imagePreparation?: ImagePreparationContext;
  signal?: AbortSignal;
}

/**
 * Convert queued commands into QueuedCommandAttachment objects.
 *
 * Async because images must be resized and uploaded before being sent to the
 * model. TUI images arrive through `pastedContents`, while SDK multimodal
 * messages carry image blocks directly in `prompt`. Both forms must mirror the
 * normal (idle) submit path: otherwise a mid-turn queued image can travel as a
 * multi-megabyte inline base64 block, which the provider gateway rejects with a
 * non-retryable 400 and which then poisons the whole session history.
 *
 * Only returns commands targeted at the current agent (or unaddressed ones).
 *
 * 日本語
 * キュー済みコマンドを QueuedCommandAttachment オブジェクトに変換する。
 *
 * 画像はモデルに送る前にリサイズとアップロードが必要なので非同期になっている。
 * TUI の画像は `pastedContents` 経由で届き、SDK のマルチモーダルメッセージは画像ブロックを
 * `prompt` に直接持つ。どちらも通常の（アイドル時の）送信経路と同じ処理を通す必要がある。
 * そうしないと、ターン途中でキューされた画像が数 MB のインライン base64 ブロックのまま
 * 送られ、プロバイダーのゲートウェイがリトライ不能な 400 で拒否し、さらにセッション履歴
 * 全体を汚染（以後のリクエストが毎回失敗）してしまう。
 *
 * 現在のエージェント宛て（または宛先なし）のコマンドだけを返す。
 */
async function buildQueuedCommandAttachments(
  commands: QueuedCommand[],
  options: BuildQueuedCommandAttachmentsOptions = {},
): Promise<QueuedCommandAttachment[]> {
  const {
    agentId,
    isMainAgent = true,
    imagePreparation = {},
    signal,
  } = options;
  // 【補足】宛先の絞り込み: メインエージェントは「宛先なし」または自分宛て、
  // サブエージェントは明示的に自分宛てのものだけを受け取る。
  const filtered = commands.filter((cmd) =>
    isMainAgent
      ? cmd.targetAgentId === undefined || cmd.targetAgentId === agentId
      : cmd.targetAgentId === agentId,
  );
  const hasQueuedImages = filtered.some(
    (cmd) =>
      cmd.pastedContents !== undefined || hasBase64ImageBlock(cmd.prompt),
  );
  // 【補足】画像があるときだけ 30 秒のタイムアウト用 AbortController を作る。
  // 呼び出し元の signal（ターン全体の中断）とは AbortSignal.any で合成し、どちらかが
  // 中断されれば画像処理を止める。unref() はこのタイマーが Node.js プロセスの終了を
  // 妨げないようにする指定。タイマーは finally で必ず解除する。
  const imageTimeoutController = hasQueuedImages
    ? new AbortController()
    : undefined;
  const imageTimeout = imageTimeoutController
    ? setTimeout(() => {
        imageTimeoutController.abort(
          new Error(
            `queued image processing timed out after ${QUEUED_IMAGE_PROCESSING_TIMEOUT_MS}ms`,
          ),
        );
      }, QUEUED_IMAGE_PROCESSING_TIMEOUT_MS)
    : undefined;
  imageTimeout?.unref?.();
  const imageProcessingSignal = imageTimeoutController
    ? signal
      ? AbortSignal.any([signal, imageTimeoutController.signal])
      : imageTimeoutController.signal
    : signal;

  const results: QueuedCommandAttachment[] = [];
  try {
    for (const cmd of filtered) {
      // Extract image paste IDs for downstream rendering.
      // 後段の表示（UI）用に、貼り付け画像の ID を取り出す。
      const imagePasteIds = cmd.pastedContents
        ? Object.keys(cmd.pastedContents)
            .map(Number)
            .filter((id) => !isNaN(id))
        : undefined;

      // Normalize SDK image blocks that bypass the normal idle submit path.
      // 通常のアイドル時送信経路を通らない SDK の画像ブロックを正規化する。
      let prompt: ModelStreamUserContent = cmd.prompt;
      if (!cmd.pastedContents && hasBase64ImageBlock(prompt)) {
        prompt = await buildQueuedSdkPromptBlocks(
          prompt,
          imagePreparation,
          imageProcessingSignal,
          signal,
        );
      }

      // 从 TUI 粘贴内容生成标准图片块。
      // （中国語コメントの訳）TUI の貼り付け内容から標準の画像ブロックを生成する。
      if (cmd.pastedContents) {
        const imageBlocks = await buildQueuedImageBlocks(
          cmd.pastedContents,
          imagePreparation,
          imageProcessingSignal,
          signal,
        );
        if (imageBlocks.length > 0) {
          // 合并文本与标准图片块。
          // （中国語コメントの訳）テキストと標準の画像ブロックを結合する。
          const textValue = typeof cmd.prompt === 'string' ? cmd.prompt : '';
          prompt = [{ type: 'text' as const, text: textValue }, ...imageBlocks];
        }
      }

      results.push(
        new QueuedCommandAttachment({
          type: 'queued_command' as const,
          prompt,
          displaySummary: cmd.displaySummary,
          displayColor: cmd.displayColor,
          source_uuid: cmd.uuid ?? cmd.source_uuid,
          commandMode: cmd.commandMode,
          origin: cmd.origin,
          isMeta: cmd.isMeta,
          ...(cmd.isUserDecision ? { isUserDecision: true } : {}),
          ...(imagePasteIds?.length ? { imagePasteIds } : {}),
        }),
      );
      // A message the user typed mid-turn resets the reply-loop count, the
      // same as one submitted between turns (see input/executor.ts).
      //
      // 日本語
      // ユーザーがターン途中に入力したメッセージは、ターンの合間に送信されたものと同様に
      // 返信ループのカウントをリセットする（input/executor.ts を参照）。
      // 【補足】メタ・ブリッジ経由・タスク通知・人間以外の発信元のものは対象外。
      if (
        isMainAgent &&
        cmd.targetAgentId === undefined &&
        cmd.isMeta !== true &&
        !cmd.bridgeOrigin &&
        cmd.commandMode !== 'task-notification' &&
        (cmd.origin === undefined || cmd.origin.kind === 'human')
      ) {
        noteHumanTurn();
      }
    }
    return results;
  } finally {
    if (imageTimeout) {
      clearTimeout(imageTimeout);
    }
  }
}

// 【補足】prompt に base64 の画像ブロックが含まれるかを判定する。戻り値型
// `prompt is readonly ModelInputContentBlock[]` は「ユーザー定義型ガード」で、true を返した
// 分岐では TypeScript が prompt を配列型として扱えるようになる（Java の instanceof による
// パターンマッチに近い効果を関数で実現するもの）。
function hasBase64ImageBlock(
  prompt: ModelStreamUserContent,
): prompt is readonly ModelInputContentBlock[] {
  return (
    typeof prompt !== 'string' &&
    prompt.some(
      (block) => block.type === 'image' && block.source.type === 'base64',
    )
  );
}

/**
 * Normalize inline SDK images embedded in a queued rich prompt.
 *
 * SDK messages do not populate `pastedContents`, so mid-turn commands never
 * pass through `processUserInput()` stage 0. Process each inline image here and
 * preserve the original content-block order. Per-image failures degrade to
 * text so an invalid or failed upload cannot poison the persisted session.
 *
 * 日本語
 * キューされたリッチプロンプトに埋め込まれた SDK のインライン画像を正規化する。
 *
 * SDK のメッセージは `pastedContents` を持たないので、ターン途中のコマンドは
 * `processUserInput()` のステージ 0 を通らない。そこで各インライン画像をここで処理し、
 * 元のコンテンツブロックの順序を保つ。画像ごとの失敗はテキストに縮退させ、不正な画像や
 * アップロード失敗が保存済みセッションを汚染しないようにする。
 * 【補足】signal は 30 秒タイムアウトと合成した中断シグナル、parentSignal は
 * ターン全体の中断シグナル。catch 内で parentSignal だけを再チェックし、ユーザーによる
 * 中断なら例外を上に伝え、タイムアウトや個別失敗なら「処理できなかった」旨のテキストを返す。
 */
async function buildQueuedSdkPromptBlocks(
  blocks: readonly ModelInputContentBlock[],
  imagePreparation: ImagePreparationContext,
  signal?: AbortSignal,
  parentSignal?: AbortSignal,
): Promise<ModelInputContentBlock[]> {
  let imageOrdinal = 0;
  const indexedBlocks = blocks.map((block) => ({
    block,
    imageOrdinal: block.type === 'image' ? ++imageOrdinal : undefined,
  }));

  return mapWithConcurrency(
    indexedBlocks,
    QUEUED_IMAGE_CONCURRENCY,
    async ({ block, imageOrdinal }): Promise<ModelInputContentBlock> => {
      if (block.type !== 'image' || block.source.type !== 'base64') {
        return block;
      }

      try {
        signal?.throwIfAborted();
        const { block: normalized } = await resizePastedImage(
          {
            id: imageOrdinal!,
            type: 'image',
            content: block.source.data,
            mediaType: block.source.mediaType,
          },
          undefined,
          signal,
          imagePreparation,
        );
        signal?.throwIfAborted();
        return normalized;
      } catch (error) {
        parentSignal?.throwIfAborted();
        const detail = error instanceof Error ? error.message : String(error);
        runLogger.warn(
          `[queued-command] Replacing unprocessable SDK image #${imageOrdinal}: ${detail}`,
        );
        return {
          type: 'text',
          text: `[Image #${imageOrdinal} could not be processed: ${detail}]`,
        };
      }
    },
  );
}

/**
 * Normalize the pasted images of one queued command into API-ready blocks.
 *
 * Runs the same stages as the normal submit path: materialize deferred local
 * paths, enforce the per-request media cap, then resize + upload each image.
 * Internal-provider images must leave as `source.type: 'url'`; falling back to
 * base64 after a failed upload would recreate the poisoned-session failure
 * this path exists to prevent.
 *
 * Per-image failures are isolated: the offending image is replaced by a short
 * text note instead of being emitted as a raw base64 payload, so one bad paste
 * can neither reject the whole attachment batch nor break the request.
 *
 * 日本語
 * 1 つのキュー済みコマンドに含まれる貼り付け画像を、API にそのまま送れるブロックへ正規化する。
 *
 * 通常の送信経路と同じ段階を実行する: 遅延していたローカルパスの実体化、リクエストあたりの
 * メディア数上限の適用、各画像のリサイズ＋アップロード。内部プロバイダー向けの画像は
 * `source.type: 'url'` として送り出す必要があり、アップロード失敗後に base64 へ
 * フォールバックすると、この経路が防ぐために存在する「セッション汚染」障害を再現してしまう。
 *
 * 画像ごとの失敗は分離される: 問題の画像は生の base64 データとして出す代わりに短い
 * テキスト注記で置き換えるので、1 枚の不良な貼り付けで添付全体が拒否されたり
 * リクエストが壊れたりしない。
 */
async function buildQueuedImageBlocks(
  pastedContents: Record<number, PastedContent>,
  imagePreparation: ImagePreparationContext,
  signal?: AbortSignal,
  parentSignal?: AbortSignal,
): Promise<ModelInputContentBlock[]> {
  let imageEntries = Object.values(pastedContents).filter(
    (content): content is PastedContent & { type: 'image' } =>
      content.type === 'image',
  );
  if (imageEntries.length === 0) {
    return [];
  }

  if (imageEntries.length > API_MAX_MEDIA_PER_REQUEST) {
    runLogger.warn(
      `[queued-command] Too many images (${imageEntries.length}), ` +
        `truncating to ${API_MAX_MEDIA_PER_REQUEST}`,
    );
    imageEntries = imageEntries.slice(0, API_MAX_MEDIA_PER_REQUEST);
  }

  const blocks = await mapWithConcurrency(
    imageEntries,
    QUEUED_IMAGE_CONCURRENCY,
    async (img): Promise<ModelInputContentBlock> => {
      try {
        signal?.throwIfAborted();
        // Resolve each deferred source independently so one missing local file
        // cannot discard every other image in the queued command.
        // 遅延ソースは画像ごとに独立して解決し、ローカルファイルが 1 つ欠けていても
        // そのキュー済みコマンドの他の画像がすべて捨てられることのないようにする。
        const materialized = await preparePastedImage(img, signal);
        signal?.throwIfAborted();
        const { block } = await resizePastedImage(
          materialized,
          undefined,
          signal,
          imagePreparation,
        );
        // Preparation failures degrade this queued image to text below.
        // 準備の失敗は、下の catch でこのキュー済み画像をテキストに縮退させる。
        signal?.throwIfAborted();
        return block;
      } catch (error) {
        // Parent cancellation must abort the turn and leave queue lifecycle
        // handling to agent-loop; only the local 30-second deadline degrades
        // the remaining images to text so the queued command can continue.
        //
        // 日本語
        // 親（ターン全体）のキャンセルはターンを中断させ、キューのライフサイクル処理は
        // エージェントループに任せなければならない。ローカルの 30 秒期限だけが、残りの画像を
        // テキストに縮退させてキュー済みコマンドの処理を続行させる。
        parentSignal?.throwIfAborted();
        const detail = error instanceof Error ? error.message : String(error);
        runLogger.warn(
          `[queued-command] Replacing unprocessable pasted image #${img.id}: ${detail}`,
        );
        return {
          type: 'text' as const,
          text: `[Image #${img.id} could not be processed: ${detail}]`,
        };
      }
    },
  );

  return blocks;
}

/**
 * Create a ToolUseContext for use with the attachment pipeline.
 *
 * This is a convenience factory. In practice the QueryEngine will
 * maintain a long-lived context and pass it here.
 *
 * 日本語
 * 添付パイプラインで使う ToolUseContext（AttachmentToolUseContext）を作る。
 *
 * これは簡便なファクトリー。実際には QueryEngine が長寿命のコンテキストを保持し、
 * それをここ（getAttachments 等）に渡す。
 * 【補足】返すオブジェクトは「差分（delta）計算のために、これまでにモデルへ告知した内容」を
 * 覚えておく可変状態の入れ物。各 Set/Map（sentSkillNames、announcedMcpInstructionServers など）
 * は各ジェネレーターが前回との差分を出すために読み書きし、セッション再開時は
 * transcript-state.ts がトランスクリプトから復元する。
 */
export function createAttachmentContext(
  cwd: string,
  agentId?: string,
  options: { isMainAgent?: boolean; config?: Config } = {},
): AttachmentToolUseContext {
  return {
    config: options.config,
    permission: options.config?.permission,
    fileReadState: createToolFileStateCache(),
    readFileState: createFileStateCacheWithSizeLimit(
      READ_FILE_STATE_CACHE_SIZE,
    ),
    agentId,
    // True when called from the top-level QueryEngine (not a sub-agent).
    // getAgentContext() is only defined inside runWithAgentContext(), which
    // sub-agents set up in local-invocation.ts. The main session never calls it.
    //
    // 日本語
    // トップレベルの QueryEngine（サブエージェントではない）から呼ばれた場合に true。
    // getAgentContext() は runWithAgentContext() の内側でのみ定義され、それはサブエージェントが
    // local-invocation.ts で設定する。メインセッションはそれを呼ばない。
    // 【補足】runWithAgentContext() は utils/agentContext.ts の AsyncLocalStorage（非同期処理を
    // またいで値を引き継ぐ Node.js の仕組み。Java の ThreadLocal に近い）を使っている。
    isMainAgent: options.isMainAgent ?? getAgentContext() === undefined,
    cwd,
    isFirstTurnSeedDone: false,
    loadedNestedMemoryPaths: new Set(),
    sentSkillNames: new Map(),
    announcedMcpInstructionServers: new Set(),
    announcedLazyMcpTools: new Set(),
    // Agent listing delta tracking
    // エージェント一覧の差分追跡用
    announcedAgentTypes: new Set(),
    announcedAgentDescriptions: new Map(),
    seenSessionStartHookOutputs: new Set(),
    // Event queues
    // イベントキュー（フック出力やコンパクション後の復元添付を次の呼び出しまで溜めておく）
    pendingHookOutputs: [],
    pendingHookAttachments: [],
    postCompactCandidates: null,
    postCompactPlanAttachment: null,
    pendingPostCompactDeltaAttachments: null,
  };
}

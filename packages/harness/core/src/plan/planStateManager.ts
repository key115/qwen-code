/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Session-scoped plan state manager.
 *
 * PlanStateManager is the single source of truth for all plan mode lifecycle
 * state within a session. It is instantiated by Config and lives as long as
 * the session.
 *
 * Responsibilities:
 *   1. Mode transition tracking  — enter / exit
 *   2. Attachment flag management — exit notification (one-shot), reentry detection
 *   3. Plan file slug management  — per-session wordSlug → file path resolution
 *
 * Design:
 *   - No global singleton. Config holds the instance; tests create their own.
 *   - All flag-consuming methods (consumeExitAttachmentFlag, consumeReentryFlag)
 *     are one-shot: they read the flag, reset it, and return the old value.
 *   - enter() clears the pending exit flag to guard against rapid toggle races:
 *       exit() sets flag → enter() before next turn → flag cleared → no stale notification.
 *
 * 日本語
 * セッション単位のプラン状態マネージャー。
 *
 * PlanStateManager は、1 セッション内のプランモード（plan mode）のライフサイクル状態すべてについて
 * 唯一の信頼できる情報源（single source of truth）である。Config がインスタンスを生成し、
 * セッションと同じ期間だけ生存する。
 *
 * 責務:
 *   1. モード遷移の追跡 — 開始（enter）/ 終了（exit）
 *   2. アタッチメント用フラグの管理 — 終了通知（1 回限り）、再開（reentry）の検出
 *   3. プランファイルのスラッグ管理 — セッションごとの単語スラッグ → ファイルパスの解決
 *
 * 設計:
 *   - グローバルなシングルトンにしない。Config がインスタンスを持ち、テストは自前で生成する。
 *   - フラグを消費するメソッド（consumeExitAttachmentFlag, consumeReentryFlag）はすべて 1 回限り:
 *     フラグを読み、リセットし、古い値を返す。
 *   - enter() は保留中の終了フラグをクリアし、素早い切り替えによる競合を防ぐ:
 *       exit() がフラグを立てる → 次のターン前に enter() → フラグがクリアされる → 古い通知は出ない。
 */

// 【補足】「アタッチメント（attachment）」とは、次のターンで LLM に送るメッセージへ自動で添付される
// システム的な追加情報（例: 「プランモードを終了しました」「プランモードに再突入しました」）のこと。
// フラグを消費する側: packages/harness/core/src/attachments/generators/plan-generators.ts。
// プランファイルのパス取得: packages/harness/cli/src/ui/commands/planCommand.ts など。
// /resume 時のプラン引き継ぎ: packages/harness/cli/src/ui/hooks/useSessionResume.ts など。
// インスタンス生成: packages/harness/core/src/config/config.ts。

import {
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
} from '../tools/tool-names.js';

import * as path from 'node:path';
import * as fsPromises from 'node:fs/promises';
import type { Message } from '../protocol/transcript/message.js';
import { fileExistsSync } from '../utils/fsOperations.js';
import { isSubpath, resolveToRealPath } from '../utils/paths.js';
import { isPayloadResult } from '../tools/tools.js';
import { ADJECTIVES, NOUNS, ANIMALS } from './words.js';
import { runLogger } from '../utils/runLogger.js';

// ─── Constants ────────────────────────────────────────────────────────────────
// 定数（スラッグ生成の再試行上限）

/** Maximum attempts to find a non-colliding slug. （衝突しないスラッグを探す最大試行回数） */
const MAX_SLUG_RETRIES = 10;

// ─── Types ────────────────────────────────────────────────────────────────────
// 型定義

/**
 * Controls how concise / structured the Phase 4 plan instructions are.
 *
 *   control  — full context section + approach + critical files + reused functions + verification (default)
 *   trim     — one-line context + file list + reusable functions + single verification command
 *   cut      — no context, one line per file change, single verification command, good plans < 40 lines
 *   cap      — no context/prose, one bullet per file (file:line), single verification command, hard 40-line limit
 *
 * 日本語
 * フェーズ 4（最終プラン作成）の指示をどれだけ簡潔・構造的にするかを制御する。
 *
 *   control  — 背景の全セクション＋方針＋重要ファイル＋再利用する関数＋検証（既定）
 *   trim     — 1 行の背景＋ファイル一覧＋再利用可能な関数＋検証コマンド 1 つ
 *   cut      — 背景なし、ファイル変更ごとに 1 行、検証コマンド 1 つ、良いプランは 40 行未満
 *   cap      — 背景・説明文なし、ファイルごとに箇条書き 1 つ（file:line）、検証コマンド 1 つ、40 行の厳格な上限
 * 【補足】LLM に送るシステムリマインダー（プランモードの手順説明）の文面バリエーションで、
 * 実験的に切り替えられるようにしている。【推測】
 */
export type PlanPhase4Variant = 'control' | 'trim' | 'cut' | 'cap';

// ─── PlanStateManager ─────────────────────────────────────────────────────────
// プラン状態マネージャー本体

export class PlanStateManager {
  // ── Mode transition state ──
  // モード遷移の状態
  /**
   * Plan is an independent work state, not a permission mode value. Active
   * state is tracked here so callers probe planStateManager.isActive instead
   * of checking config.getPermissionMode() === 'plan'.
   *
   * Maintained in lockstep with enter()/exit(). Config.setPermissionMode
   * also drives enter()/exit() — both paths converge to the same flag.
   *
   * 日本語
   * プランは独立した「作業状態」であり、権限モードの値ではない。有効かどうかはここで追跡するので、
   * 呼び出し側は config.getPermissionMode() === 'plan' ではなく planStateManager.isActive を調べる。
   *
   * enter()/exit() と常に連動して更新される。Config.setPermissionMode も enter()/exit() を呼ぶので、
   * どちらの経路でも同じフラグに収束する。
   * 【補足】先頭の `_` は「private なバッキングフィールド」という慣習。外部には getter（isActive）で公開する。
   */
  private _isActive = false;

  // ── Attachment flag state ──
  // アタッチメント用フラグの状態
  /** True after the first exit; stays true for the session lifetime. （初回の終了後に true になり、セッション中ずっと true のまま） */
  private _hasExitedPlanModeInSession = false;
  /** One-shot flag: triggers plan_mode_exit attachment on next turn. （1 回限りのフラグ: 次のターンで plan_mode_exit アタッチメントを出す） */
  private _needsPlanModeExitAttachment = false;
  /** One-shot flag: triggers plan_mode_reentry attachment on next turn. （1 回限りのフラグ: 次のターンで plan_mode_reentry アタッチメントを出す） */
  private _reentryPending = false;

  // ── Interview Phase ──
  // インタビューフェーズ
  /**
   * When true, the plan_mode full reminder uses the iterative interview-phase
   * workflow (explore → update plan → ask user → repeat) instead of the 5-phase
   * workflow. Enabled via ENV_PLAN_MODE_INTERVIEW_PHASE=true env var.
   *
   * 日本語
   * true のとき、plan_mode の完全版リマインダーは 5 フェーズのワークフローではなく、反復的な
   * インタビューフェーズのワークフロー（調査 → プラン更新 → ユーザーに質問 → 繰り返し）を使う。
   * 環境変数 ENV_PLAN_MODE_INTERVIEW_PHASE=true で有効になる。
   */
  private _interviewPhaseEnabled = false;

  // ── Phase 4 Variant ──
  // フェーズ 4 のバリエーション
  /**
   * Controls which Phase 4 (Final Plan) instruction variant is emitted.
   * Defaults to 'control' (full instructions). Configurable via
   * ENV_PLAN_PHASE4_VARIANT env var.
   *
   * 日本語
   * フェーズ 4（最終プラン）の指示のどのバリエーションを出すかを制御する。
   * 既定は 'control'（完全な指示）。環境変数 ENV_PLAN_PHASE4_VARIANT で設定できる。
   */
  private _phase4Variant: PlanPhase4Variant = 'control';

  // ── Verify Plan Reminder ──
  // プラン検証リマインダー
  /**
   * Number of human turns elapsed since the last plan mode exit.
   * Used to fire a verify_plan_reminder every 10 human turns post-exit.
   *
   * 日本語
   * 最後にプランモードを終了してから経過した人間のターン数。
   * 終了後 10 ターンごとに verify_plan_reminder（プランどおり実装できているか確認を促す）を出すのに使う。
   */
  private _turnsSincePlanExit = 0;

  // ── Slug management ──
  // スラッグ管理
  /** Maps sessionId → wordSlug. （sessionId → 単語スラッグ の対応表） */
  private readonly slugCache = new Map<string, string>();

  // ─── Mode Transition API ────────────────────────────────────────────────────
  // モード遷移 API

  /**
   * Call when entering plan mode.
   *
   * Clears the pending exit attachment flag to prevent a stale notification
   * if the user toggles enter→exit→enter without an intervening agent turn.
   * Sets the reentry flag if this session has previously exited plan mode.
   *
   * 日本語
   * プランモードに入るときに呼ぶ。
   *
   * ユーザーがエージェントのターンを挟まずに 開始→終了→開始 と切り替えた場合に古い通知が出ないよう、
   * 保留中の終了アタッチメントフラグをクリアする。このセッションで以前にプランモードを終了していれば、
   * 再開（reentry）フラグを立てる。
   *
   */
  enter(): void {
    this._isActive = true;
    // Guard: if we were about to emit plan_mode_exit but re-entered before
    // the attachment turn ran, cancel the exit notification.
    // ガード: plan_mode_exit を出す予定だったが、アタッチメントのターンが来る前に再び入った場合は終了通知を取り消す。
    this._needsPlanModeExitAttachment = false;
    // Reentry: only if this session has previously exited plan mode.
    // 再開: このセッションで以前にプランモードを終了している場合のみ。
    if (this._hasExitedPlanModeInSession) {
      this._reentryPending = true;
    }
  }

  /**
   * Call when exiting plan mode.
   *
   * Marks that the session has exited plan mode and schedules a one-shot
   * plan_mode_exit attachment for the next agent turn.
   *
   * 日本語
   * プランモードを終了するときに呼ぶ。
   *
   * セッションがプランモードを終了したことを記録し、次のエージェントのターンで 1 回限りの
   * plan_mode_exit アタッチメントを出すよう予約する。
   */
  exit(): void {
    this._isActive = false;
    this._needsPlanModeExitAttachment = true;
    this._hasExitedPlanModeInSession = true;
    // Reset so the verify_plan_reminder fires exactly 10 turns after this exit,
    // not 10 turns since some prior exit.
    // 以前の終了からではなく、今回の終了からちょうど 10 ターン後に verify_plan_reminder が出るようリセットする。
    this._turnsSincePlanExit = 0;
  }

  /**
   * Whether plan mode is currently active in this session.
   *
   * This is the canonical source of truth for "is plan running?".
   * Prefer it over checking Config.getPermissionMode() === 'plan'.
   *
   * 日本語
   * このセッションで現在プランモードが有効かどうか。
   *
   * 「プランが動いているか」を判定する正式な情報源。Config.getPermissionMode() === 'plan' より
   * こちらを使うこと。
   * 【補足】`get` は getter。呼び出し側はメソッド呼び出しではなく `manager.isActive` とプロパティのように読む。
   */
  get isActive(): boolean {
    return this._isActive;
  }

  /** Whether plan mode has been exited at least once in this session. （このセッションで少なくとも 1 回プランモードを終了したか） */
  get hasExitedPlanModeInSession(): boolean {
    return this._hasExitedPlanModeInSession;
  }

  /** Whether the iterative interview-phase workflow is enabled. （反復的なインタビューフェーズのワークフローが有効か） */
  get interviewPhaseEnabled(): boolean {
    return this._interviewPhaseEnabled;
  }

  /**
   * Enable the iterative interview-phase planning workflow.
   * Called during Config construction when ENV_PLAN_MODE_INTERVIEW_PHASE=true.
   *
   * 日本語
   * 反復的なインタビューフェーズのプランニングワークフローを有効にする。
   * ENV_PLAN_MODE_INTERVIEW_PHASE=true のとき、Config の構築中に呼ばれる。
   */
  enableInterviewPhase(): void {
    this._interviewPhaseEnabled = true;
  }

  /** The Phase 4 plan instruction variant to use in full reminders. （完全版リマインダーで使うフェーズ 4 の指示バリエーション） */
  get phase4Variant(): PlanPhase4Variant {
    return this._phase4Variant;
  }

  /**
   * Set the Phase 4 plan instruction variant.
   * Called during Config construction when ENV_PLAN_PHASE4_VARIANT is set.
   *
   * 日本語
   * フェーズ 4 のプラン指示バリエーションを設定する。
   * ENV_PLAN_PHASE4_VARIANT が設定されているとき、Config の構築中に呼ばれる。
   */
  setPhase4Variant(variant: PlanPhase4Variant): void {
    this._phase4Variant = variant;
  }

  // ─── Verify Plan Reminder API ────────────────────────────────────────────────
  // プラン検証リマインダー API

  /**
   * Increment the turns-since-plan-exit counter.
   * Called once per human turn when plan mode is NOT active but has been
   * exited at least once in the session.
   *
   * 日本語
   * 「プラン終了からのターン数」カウンターを 1 増やす。
   * プランモードが有効でなく、かつセッション中に少なくとも 1 回終了している場合に、人間のターンごとに 1 回呼ばれる。
   */
  incrementTurnsSincePlanExit(): void {
    if (this._hasExitedPlanModeInSession) {
      this._turnsSincePlanExit++;
    }
  }

  /**
   * Returns true if a verify_plan_reminder should be emitted this turn.
   * Fires on every 10th human turn after plan mode exit.
   *
   * 日本語
   * このターンで verify_plan_reminder を出すべきなら true を返す。
   * プランモード終了後、人間のターン 10 回ごと（10, 20, 30…）に発火する。
   * 【補足】呼び出し元: packages/harness/core/src/attachments/generators/plan-generators.ts
   */
  shouldSendVerifyReminder(): boolean {
    return (
      this._hasExitedPlanModeInSession &&
      this._turnsSincePlanExit > 0 &&
      this._turnsSincePlanExit % 10 === 0
    );
  }

  // ─── Attachment Flag API ────────────────────────────────────────────────────
  // アタッチメント用フラグ API

  /**
   * Consume the plan_mode_exit attachment flag.
   *
   * Returns true (and resets to false) if a plan_mode_exit attachment
   * should be emitted this turn. Subsequent calls return false until
   * exit() is called again.
   *
   * 日本語
   * plan_mode_exit アタッチメントのフラグを消費する。
   *
   * このターンで plan_mode_exit アタッチメントを出すべきなら true を返し（フラグは false に戻す）、
   * 以降は exit() が再び呼ばれるまで false を返す。
   * 【補足】「読んだら消える」ので、同じ通知が LLM に二重に送られない。
   */
  consumeExitAttachmentFlag(): boolean {
    const val = this._needsPlanModeExitAttachment;
    this._needsPlanModeExitAttachment = false;
    return val;
  }

  /**
   * Consume the plan_mode_reentry flag.
   *
   * Returns true (and resets to false) if a plan_mode_reentry attachment
   * should be emitted this turn. Subsequent calls return false until
   * enter() is called again after a prior exit.
   *
   * 日本語
   * plan_mode_reentry のフラグを消費する。
   *
   * このターンで plan_mode_reentry アタッチメントを出すべきなら true を返し（フラグは false に戻す）、
   * 以降は、終了を経たうえで enter() が再び呼ばれるまで false を返す。
   */
  consumeReentryFlag(): boolean {
    const val = this._reentryPending;
    this._reentryPending = false;
    return val;
  }

  // ─── Slug Management API ────────────────────────────────────────────────────
  // スラッグ管理 API

  /**
   * Get (or lazily generate) the plan file slug for a session.
   *
   * The slug takes the form: {adjective}-{noun}-{animal}
   * e.g. "tender-juggling-karp"
   *
   * On first call, a random slug is generated; if the file already exists,
   * up to MAX_SLUG_RETRIES attempts are made to find a collision-free slug.
   * The result is cached for the lifetime of this manager.
   *
   * 日本語
   * セッションのプランファイル用スラッグを取得する（なければ遅延生成する）。
   *
   * スラッグの形式は {形容詞}-{名詞}-{動物}、例: "tender-juggling-karp"。
   *
   * 初回呼び出しでランダムなスラッグを生成し、同名ファイルがすでに存在すれば最大 MAX_SLUG_RETRIES 回
   * まで衝突しないスラッグを探す。結果はこのマネージャーが生きている間キャッシュされる。
   *
   * @param sessionId  The current session identifier. （現在のセッション ID）
   * @param plansDir   Absolute path to the plans directory (used for collision checks). （プランディレクトリの絶対パス。衝突チェックに使う）
   */
  getPlanSlug(sessionId: string, plansDir: string): string {
    let slug = this.slugCache.get(sessionId);
    if (slug) return slug;

    slug = this.resolveUniqueSlug(plansDir, `session=${sessionId}`);
    this.slugCache.set(sessionId, slug);
    return slug;
  }

  /**
   * Return the absolute path to the plan file for a session.
   *
   * Main session: {plansDir}/{slug}.md
   * Sub-agent:    {plansDir}/{slug}-agent-{agentId}.md
   *
   * 日本語
   * セッションのプランファイルの絶対パスを返す。
   *
   * メインセッション: {plansDir}/{slug}.md
   * サブエージェント: {plansDir}/{slug}-agent-{agentId}.md
   * 【補足】サブエージェントも親と同じスラッグを使い、ファイル名で区別する。
   *
   * @param plansDir  Absolute path to the plans directory. （プランディレクトリの絶対パス）
   * @param sessionId The current session identifier. （現在のセッション ID）
   * @param agentId   Optional sub-agent identifier. （サブエージェントの ID。省略可）
   */
  getPlanFilePath(
    plansDir: string,
    sessionId: string,
    agentId?: string,
  ): string {
    const slug = this.getPlanSlug(sessionId, plansDir);
    const filename = agentId ? `${slug}-agent-${agentId}.md` : `${slug}.md`;
    return path.join(plansDir, filename);
  }

  /**
   * Restore a known slug for a session (used during /resume).
   *
   * 日本語
   * セッションの既知のスラッグを復元する（/resume 時に使う）。
   *
   * @param sessionId The session to restore. （復元するセッション）
   * @param slug      The previously generated slug. （以前に生成されたスラッグ）
   */
  setPlanSlug(sessionId: string, slug: string): void {
    this.slugCache.set(sessionId, slug);
  }

  /**
   * Clear the cached slug for a session (called on /clear).
   * The next call to getPlanSlug() will generate a fresh slug.
   *
   * 日本語
   * セッションのキャッシュ済みスラッグを消す（/clear 時に呼ばれる）。
   * 次に getPlanSlug() を呼ぶと新しいスラッグが生成される。
   *
   * @param sessionId  Session to clear. If omitted, clears all sessions. （消す対象のセッション。省略時は全セッション）
   */
  clearPlanSlug(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.slugCache.delete(sessionId);
    } else {
      this.slugCache.clear();
    }
  }

  // ─── Session Continuity ─────────────────────────────────────────────────────
  // セッションの継続（/resume 対応）

  /**
   * Copy the plan file from a resumed session into the target session's slug.
   *
   * Priority order (stops at the first successful source):
   *   1. Filesystem: read the source session's slug file directly from plansDir.
   *      The source slug is in-memory only, so it is first recovered from the
   *      EnterPlanMode tool result text (`**Plan file**: ...`) emitted by
   *      enter-plan-mode.ts. This restores continuity after a hard process kill.
   *   2. Transcript: find the most recent plan_file_reference attachment
   *   3. Transcript: find the exit_plan_mode tool input planContent field
   *
   * 日本語
   * 再開（resume）元のセッションのプランファイルを、再開先セッションのスラッグにコピーする。
   *
   * 優先順位（最初に成功した取得元で止まる）:
   *   1. ファイルシステム: 再開元セッションのスラッグのファイルを plansDir から直接読む。
   *      再開元のスラッグはメモリ上にしかないので、まず enter-plan-mode.ts が出力した EnterPlanMode
   *      ツール結果のテキスト（`**Plan file**: ...`）から復元する。これにより、プロセスが強制終了された
   *      後でも継続性が回復する。
   *   2. トランスクリプト: 最新の plan_file_reference アタッチメントを探す
   *   3. トランスクリプト: exit_plan_mode ツール入力の planContent フィールドを探す
   * 【注意: 実装との差異】1 のスラッグ復元は、実装（extractPlanSlugFromMessages）ではツール結果の
   * テキストではなく、構造化されたペイロード（toolUseResult.payload の planFilePath）から行っている。
   * 【補足】呼び出し元: packages/harness/cli/src/ui/hooks/useSessionResume.ts、
   * packages/harness/cli/src/utils/resumeSessionData.ts など。失敗しても例外は投げない（再開を妨げないため）。
   *
   * @param messages      Transcript messages from the resumed session. （再開元セッションのトランスクリプトのメッセージ）
   * @param sourceSessionId  Session ID of the session being resumed. （再開元セッションの ID）
   * @param targetSessionId  Session ID of the new (current) session. （新しい（現在の）セッションの ID）
   * @param plansDir      Absolute path to the plans directory. （プランディレクトリの絶対パス）
   */
  async copyPlanForResume(
    messages: readonly Message[],
    sourceSessionId: string,
    targetSessionId: string,
    plansDir: string,
  ): Promise<void> {
    // 0. Recover the source session's slug from the most recent successful
    //    EnterPlanMode tool_result's structured payload, if any. Without this,
    //    getPlanFilePath() below would mint a fresh random slug whose file
    //    never existed on disk, defeating the filesystem fallback.
    // 0. 最新の成功した EnterPlanMode の tool_result の構造化ペイロードから、再開元セッションの
    //    スラッグを（あれば）復元する。これがないと、下の getPlanFilePath() がディスク上に存在しない
    //    新しいランダムなスラッグを作ってしまい、ファイルシステムからの取得が機能しなくなる。
    if (!this.slugCache.has(sourceSessionId)) {
      const recoveredSlug = extractPlanSlugFromMessages(messages, plansDir);
      if (recoveredSlug) {
        this.slugCache.set(sourceSessionId, recoveredSlug);
      }
    }

    // 1. Try to read from filesystem using the source session's slug.
    // 1. 再開元セッションのスラッグを使ってファイルシステムから読む。
    const sourcePlanPath = this.getPlanFilePath(plansDir, sourceSessionId);
    let planContent: string | undefined;
    try {
      planContent = await fsPromises.readFile(sourcePlanPath, 'utf-8');
    } catch {
      // File may not exist — continue to transcript fallback.
      // ファイルが存在しない場合がある — トランスクリプトからの取得に進む。
    }

    // 2. Search transcript for plan_file_reference attachment.
    // 2. トランスクリプトから plan_file_reference アタッチメントを探す（新しい順）。
    if (!planContent) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg.type === 'attachment') {
          // 【補足】Message 型には attachment の詳細な型がないため、必要な形に型アサーションしている。
          const attachment = (
            msg as {
              type: 'attachment';
              attachment: {
                type: string;
                planContent?: string;
                planFilePath?: string;
              };
            }
          ).attachment;
          if (
            attachment.type === 'plan_file_reference' &&
            attachment.planContent
          ) {
            planContent = attachment.planContent;
            break;
          }
        }
      }
    }

    // 3. Search transcript for exit_plan_mode tool input.
    // 3. トランスクリプトから exit_plan_mode ツールの入力を探す（新しい順）。
    if (!planContent) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg.type === 'assistant') {
          const assistantMsg = msg as {
            type: 'assistant';
            message?: {
              content?: Array<{
                type: string;
                name?: string;
                input?: { planContent?: string };
              }>;
            };
          };
          const content = assistantMsg.message?.content ?? [];
          for (const block of content) {
            if (
              block.type === 'tool_use' &&
              block.name === EXIT_PLAN_MODE_TOOL_NAME &&
              block.input?.planContent
            ) {
              planContent = block.input.planContent;
              break;
            }
          }
          if (planContent) break;
        }
      }
    }

    if (!planContent?.trim()) return;

    // Write to the target session's plan file.
    // 再開先セッションのプランファイルに書き込む。
    const targetPlanPath = this.getPlanFilePath(plansDir, targetSessionId);
    try {
      await fsPromises.mkdir(path.dirname(targetPlanPath), { recursive: true });
      await fsPromises.writeFile(targetPlanPath, planContent, 'utf-8');
    } catch {
      // Non-fatal: plan copy failure should not block resume.
      // 致命的ではない: プランのコピーに失敗しても再開を妨げてはならない。
    }
  }

  // ─── Private Helpers ──────────────────────────────────────────────────────────
  // 非公開ヘルパー

  /**
   * Generate a unique plan file slug, retrying up to MAX_SLUG_RETRIES times to
   * avoid collisions. Falls through on exhaustion and warns via runLogger.
   *
   * 日本語
   * 一意なプランファイル用スラッグを生成する。衝突を避けるため最大 MAX_SLUG_RETRIES 回まで再試行し、
   * 使い切った場合はそのまま進めて runLogger で警告する。
   *
   * @param plansDir  Absolute path to the plans directory. （プランディレクトリの絶対パス）
   * @param context   Diagnostic context string for the warning (e.g. "session=abc123"). （警告に含める診断用の文脈文字列）
   */
  private resolveUniqueSlug(plansDir: string, context: string): string {
    let slug = generateWordSlug();
    for (let i = 0; i < MAX_SLUG_RETRIES; i++) {
      if (!fileExistsSync(path.join(plansDir, `${slug}.md`))) {
        return slug;
      }
      slug = generateWordSlug();
    }
    // After MAX_SLUG_RETRIES collisions, fall through with the last generated
    // slug (unchecked). Warn so the potential overwrite is visible in debug logs.
    // MAX_SLUG_RETRIES 回衝突した後は、最後に生成した（未確認の）スラッグで進める。上書きの可能性が
    // デバッグログで分かるよう警告を出す。
    runLogger.warn(
      `[PlanStateManager] slug collision unresolved after ${MAX_SLUG_RETRIES} retries ` +
        `(${context}, slug=${slug}). Existing plan file may be overwritten.`,
    );
    return slug;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
// モジュール内ヘルパー関数

/**
 * Recover the slug used by the source session by reading the structured
 * `toolUseResult.payload` (planFilePath) of the most recent successful
 * EnterPlanMode tool_result. Returns the slug (basename without `.md`),
 * otherwise undefined.
 *
 * Two safety checks:
 *   1. The `tool_result` must reference a `tool_use` whose `name` is
 *      EnterPlanMode — this rejects unrelated tool outputs that happen to
 *      carry a payload-shaped object.
 *   2. The payload path must resolve inside `plansDir` — this rejects
 *      attacker-controlled paths smuggled into a transcript.
 *
 * 日本語
 * 最新の成功した EnterPlanMode の tool_result にある構造化された `toolUseResult.payload`
 * （planFilePath）を読み、再開元セッションが使っていたスラッグを復元する。スラッグ（`.md` を除いた
 * ファイル名）を返し、見つからなければ undefined。
 *
 * 2 つの安全チェック:
 *   1. `tool_result` が、`name` が EnterPlanMode の `tool_use` を参照していること —
 *      たまたまペイロードのような形のオブジェクトを持つ無関係なツール出力を除外する。
 *   2. ペイロードのパスが `plansDir` の内側に解決されること — トランスクリプトに紛れ込まされた
 *      攻撃者の制御するパス（パストラバーサル等）を除外する。
 * 【補足】resolveToRealPath でシンボリックリンクも実体に解決してから isSubpath で比較している。
 */
function extractPlanSlugFromMessages(
  messages: readonly Message[],
  plansDir: string,
): string | undefined {
  // Collect tool_use_ids belonging to EnterPlanMode. Forward order is
  // sufficient because tool_use always precedes its tool_result.
  // EnterPlanMode の tool_use_id を集める。tool_use は必ず対応する tool_result より前にあるので、前から走査すれば十分。
  const enterPlanModeToolUseIds = new Set<string>();
  for (const msg of messages) {
    if (msg.type !== 'assistant') continue;
    for (const block of msg.message.content) {
      if (
        block.type === 'tool_use' &&
        block.name === ENTER_PLAN_MODE_TOOL_NAME
      ) {
        enterPlanModeToolUseIds.add(block.id);
      }
    }
  }
  if (enterPlanModeToolUseIds.size === 0) return undefined;

  const realPlansDir = resolveToRealPath(plansDir);

  // Walk backward to take the most recent EnterPlanMode tool_result.
  // createToolResultMessage stores `toolUseResult` as a single object when
  // the message has 1 tool_result block, or as an array indexed parallel to
  // the content blocks when it has many.
  // 後ろから走査して最新の EnterPlanMode の tool_result を取る。createToolResultMessage は、メッセージの
  // tool_result ブロックが 1 つなら `toolUseResult` を単一オブジェクトとして、複数ならコンテンツブロックと
  // 同じ添字で並ぶ配列として保存する（だから stored[j] で対応する要素を取る）。
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type !== 'user' || !Array.isArray(msg.message.content)) continue;

    const blocks = msg.message.content;
    for (let j = 0; j < blocks.length; j++) {
      const block = blocks[j];
      if (
        block.type !== 'tool_result' ||
        block.is_error ||
        !enterPlanModeToolUseIds.has(block.tool_use_id)
      ) {
        continue;
      }

      const stored = msg.toolUseResult;
      const entry = Array.isArray(stored) ? stored[j] : stored;
      if (!isPayloadResult(entry)) continue;

      const realCandidate = resolveToRealPath(entry.payload);
      if (!isSubpath(realPlansDir, realCandidate)) continue;

      const filename = path.basename(realCandidate);
      if (!filename.endsWith('.md')) continue;

      const slug = path.basename(realCandidate, '.md');
      if (!slug) continue;
      return slug;
    }
  }
  return undefined;
}

/**
 * Generate a random three-word slug from the word lists.
 * Format: {adjective}-{noun}-{animal}
 *
 * 日本語
 * 単語リスト（words.ts）からランダムな 3 単語のスラッグを生成する。
 * 形式: {形容詞}-{名詞}-{動物}
 */
function generateWordSlug(): string {
  const adj = pick(ADJECTIVES);
  const noun = pick(NOUNS);
  const animal = pick(ANIMALS);
  return `${adj}-${noun}-${animal}`;
}

// 【補足】配列からランダムに 1 要素を選ぶ。<T> はジェネリクス（Java の <T> と同じ考え方）。
function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮パイプラインが返した newHistory を、ホスト（セッション）の実行時状態と
// トランスクリプト（JSONL）に適用する共通処理 applyPostCompact()。
// 境界マーカーと要約の永続化、ファイル再読込などの復元用添付（post-compact-finalize.ts の finalizePostCompact が生成）の注入を行う。
// 主な呼び出し元: packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts、
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts（TUI）。
import { registerRestoredFileReads } from '../attachments/transcript-state.js';

/**
 * @fileoverview Shared post-compact application logic.
 *
 * `applyPostCompact()` is the canonical implementation that replaces the
 * duplicate logic previously spread across:
 *   - QueryEngine.applyPostCompact()   (engine/query-engine.ts)
 *   - TUI persistPostCompact()         (ui/hooks/useLocalTuiSessionOrchestrator.ts)
 *
 * Both callers now construct an `ApplyPostCompactCallbacks` bag and delegate
 * to this function, ensuring identical post-compact behavior.
 *
 * Steps performed:
 *   1. Replace runtime messages with newHistory (fixes drift bug).
 *   2. Keep the pre-compact transcript parent as the logical boundary parent.
 *   3+5. In parallel: await recordMessages(boundaryHead) AND finalizePostCompact().
 *   4. (No-op) UI stats are NOT updated here — the next API response provides the authoritative value.
 *   6a. If hasPendingToolTail: enqueue attachments to ctx drain queues and
 *       return newHistory (attachments are injected inter-turn after tool_result).
 *   6b. If !hasPendingToolTail:
 *       - Push attachment messages into runtime history.
 *       - Return [...newHistory, ...attachmentMessages].
 *
 * 日本語
 * 圧縮後の適用処理の共通ロジック。
 *
 * `applyPostCompact()` は、以前は次の場所に重複していたロジックを置き換える正規の実装:
 *   - QueryEngine.applyPostCompact()   (engine/query-engine.ts)
 *   - TUI の persistPostCompact()      (ui/hooks/useLocalTuiSessionOrchestrator.ts)
 *
 * 両方の呼び出し側は `ApplyPostCompactCallbacks` のコールバック一式を組み立ててこの関数に委譲し、
 * 圧縮後の挙動が同一になるようにしている。
 *
 * 実行する手順:
 *   1. 実行時のメッセージを newHistory で置き換える（ずれ（drift）の不具合の修正）。
 *   2. 圧縮前のトランスクリプトの親を、境界の論理的な親として保持する。
 *   3+5. 並行して: recordMessages(boundaryHead) の完了を待つ処理と finalizePostCompact() を実行する。
 *   4. （何もしない）UI の統計はここでは更新しない — 次の API 応答が正確な値を提供する。
 *   6a. hasPendingToolTail（保留中のツール呼び出しが末尾にある）なら: 添付を ctx の排出キューに積み、
 *       newHistory を返す（添付は tool_result の後、ターンの合間に注入される）。
 *   6b. そうでなければ:
 *       - 添付メッセージを実行時の履歴に追加する。
 *       - [...newHistory, ...attachmentMessages] を返す。
 * 【注意: 実装との差異】engine/query-engine.ts（QueryEngine）は現在のリポジトリに存在しない。
 * 現在の呼び出し元は cli の sessionQueryRunner.ts と useLocalTuiSessionOrchestrator.ts。
 */

import type { Config } from '../config/config.js';
import type {
  Attachment,
  AttachmentMessage,
  AttachmentToolUseContext,
  AttachmentExternalContext,
  PlanFileReferenceAttachment,
  PostCompactRestoredFilesAttachment,
} from '../attachments/types.js';
import { restoreAttachment } from '../attachments/transcript-conversion.js';
import type { Message } from '../protocol/transcript/message.js';
import type { TranscriptWriterHandle } from '../services/transcript/writer-handle.js';
import { isSessionStartHookOutput } from './compaction-prefix.js';
import {
  finalizePostCompact,
  type FinalizePostCompactArgs,
} from './post-compact-finalize.js';
import { runLogger } from '../utils/runLogger.js';

// ============================================================================
// Callbacks interface
// コールバックのインターフェース
// ============================================================================

/**
 * Caller-supplied callbacks that abstract per-caller state storage.
 *
 * QueryEngine uses class fields; TUI uses React refs.  Both implement this
 * same interface so `applyPostCompact()` can be caller-agnostic.
 *
 * 日本語
 * 呼び出し側ごとの状態の保存方法を抽象化する、呼び出し側提供のコールバック群。
 *
 * QueryEngine はクラスのフィールドを使い、TUI は React の ref を使う。どちらもこの同じインターフェースを実装するので、
 * `applyPostCompact()` は呼び出し側に依存しない（Java でいうストラテジー／コールバックインターフェースに相当）。
 */
export interface ApplyPostCompactCallbacks {
  /**
   * Atomically replace the runtime message array with `msgs`.
   * Called once, at the very start, to fix the drift bug (prior impl only
   * pushed attachment messages without ever replacing with newHistory).
   *
   * 日本語
   * 実行時のメッセージ配列を `msgs` で不可分に置き換える。ずれ（drift）の不具合を直すため、
   * 最初に 1 回だけ呼ばれる（以前の実装は添付メッセージを追加するだけで、newHistory への置き換えをしていなかった）。
   */
  replaceMessages(msgs: Message[]): void;

  /**
   * Push each attachment message onto the runtime message array.
   * （各添付メッセージを実行時のメッセージ配列に追加する。）
   */
  pushAttachments(msgs: Message[]): void;

  /** Returns the current lastTranscriptParentUuid (may be null). （現在の lastTranscriptParentUuid を返す。null の場合もある。） */
  transcriptParentUuid(): string | null;

  /**
   * Called to advance (or clear) lastTranscriptParentUuid.
   * `null` clears the chain (e.g., no messages in new history).
   *
   * 日本語
   * lastTranscriptParentUuid を進める（またはクリアする）ために呼ばれる。
   * `null` はチェーンをクリアする（例: 新しい履歴にメッセージが無い）。
   */
  setTranscriptParentUuid(uuid: string | null): void;

  /** Transcript writer for persisting boundary + attachments. （境界と添付を永続化するためのトランスクリプト書き込みハンドル。） */
  transcriptWriter?: TranscriptWriterHandle | null;

  /** Mutable attachment pipeline context. （変更可能な添付パイプラインのコンテキスト。） */
  attachmentCtx: AttachmentToolUseContext;

  /** External system references for agent listing / MCP delta generators. （エージェント一覧／MCP 差分の生成器が使う外部システムへの参照。） */
  externalContext?: AttachmentExternalContext;

  /** App config — for plan path, skill manager, plan-mode state. （アプリ設定 — プランファイルのパス、skill マネージャー、plan モードの状態に使う。） */
  config: Config;

  /**
   * Invoked *after* the compact_boundary marker has been persisted to the
   * transcript. Used by the TUI to add a scrollback row atomically with the
   * JSONL write: if persistence fails, the UI never renders a banner for a
   * compaction that didn't really happen. Omitting this callback (e.g. the
   * SDK/QueryEngine path) is the correct scoping — subagent pipelines don't
   * pass it, so their compactions don't bubble into the main scrollback.
   *
   * 日本語
   * compact_boundary マーカーがトランスクリプトに永続化された「後」に呼ばれる。TUI が JSONL 書き込みと不可分に
   * スクロールバック行を追加するために使う: 永続化に失敗したら、実際には起きなかった圧縮のバナーを UI が表示することはない。
   * このコールバックを省略する（例: SDK/QueryEngine の経路）のが正しい範囲付けであり、サブエージェントの
   * パイプラインはこれを渡さないので、その圧縮がメインのスクロールバックに浮かび上がらない。
   * 【補足】`Extract<Message, { type: 'system' }>` はユニオン型 Message から type が 'system' のメンバーだけを取り出す型。
   */
  onCompactionPersisted?: (
    boundary: Extract<Message, { type: 'system' }>,
  ) => void;
}

// ============================================================================
// applyPostCompact
// applyPostCompact 本体と関連ヘルパー
// ============================================================================

// 【補足】ログ用に書き込みハンドルのセッション ID を取得する（メソッドが無いテストダブル等では 'unknown'）。
function getTranscriptWriterSessionId(
  writer: TranscriptWriterHandle | null | undefined,
): string {
  return typeof writer?.getSessionId === 'function'
    ? writer.getSessionId()
    : 'unknown';
}

/**
 * Answers whether a uuid is already on the transcript, i.e. whether writing it
 * again would duplicate an existing entry. Writers without the capability
 * (test doubles, or a handle that is already closed) report everything as new;
 * `recordMessages` surfaces the real failure when it actually writes.
 *
 * 日本語
 * ある uuid が既にトランスクリプト上にあるか、つまり再度書くと既存エントリの重複になるかを答える関数を作る。
 * その機能を持たない書き込みハンドル（テストダブル、または既に閉じたハンドル）はすべて「新規」と報告する。
 * 本当の失敗は、実際に書き込むときに `recordMessages` が表面化させる。
 */
function createPersistedLookup(
  writer: TranscriptWriterHandle | null | undefined,
): (uuid: string) => boolean {
  if (typeof writer?.hasMessageUuid !== 'function') return () => false;
  return (uuid) => {
    try {
      return writer.hasMessageUuid(uuid);
    } catch {
      return false;
    }
  };
}

/**
 * Apply post-compact recovery to runtime state and the transcript.
 *
 * @param priorHistory - The history BEFORE compression ran.
 * @param newHistory   - The history AFTER compression (summary ± tool tail).
 * @param cb           - Caller-supplied callback bag.
 * @returns The extended history: `[...newHistory, ...attachmentMessages]`
 *          on the normal path, or just `newHistory` when a tool tail is present
 *          (attachments are injected inter-turn instead).
 *
 * 日本語
 * 圧縮後の回復処理を、実行時状態とトランスクリプトに適用する。
 * （@param priorHistory: 圧縮を実行する「前」の履歴。
 *   @param newHistory: 圧縮「後」の履歴（要約 ± ツール呼び出しの末尾）。
 *   @param cb: 呼び出し側が提供するコールバック一式。
 *   @returns: 拡張された履歴。通常の経路では `[...newHistory, ...attachmentMessages]`、
 *             ツール呼び出しの末尾がある場合は `newHistory` のみ（添付は代わりにターンの合間に注入される）。）
 */
export async function applyPostCompact(
  priorHistory: readonly Message[],
  newHistory: readonly Message[],
  cb: ApplyPostCompactCallbacks,
): Promise<readonly Message[]> {
  // ── 1. Replace runtime messages ─────────────────────────────────────────
  // Critical drift-fix: previous implementations only appended attachment
  // messages to the original (pre-compression) this.messages, so the
  // compressed summary was never installed as the new baseline.
  // 1. 実行時メッセージを置き換える。
  // 重要なずれの修正: 以前の実装は圧縮前の元の this.messages に添付メッセージを追加するだけだったため、
  // 圧縮後の要約が新しい基準として設定されることがなかった。
  cb.replaceMessages([...newHistory]); // spread so the caller owns a mutable copy （スプレッドでコピーし、呼び出し側が変更可能なコピーを所有するようにする）

  // ── 2. Capture the pre-compact parentUuid ───────────────────────────────
  // The compact boundary must point logically to the transcript leaf that
  // existed before compression. Advancing the parent before persistence would
  // make the boundary point at the compact summary that follows it.
  // 2. 圧縮前の parentUuid を取得する。
  // 圧縮境界は、圧縮前に存在していたトランスクリプトの末端（leaf）を論理的に指す必要がある。
  // 永続化の前に親を進めてしまうと、境界がその後ろに続く圧縮要約を指してしまう。
  const preCompactParentUuid = cb.transcriptParentUuid();

  // ── 3. Persist boundary marker + compact summary ─────────────────────────
  // Extract the compact_boundary system message + isCompactSummary user
  // message prepended by the compression pipeline.
  // 3. 境界マーカーと圧縮要約を永続化する。
  // 圧縮パイプラインが先頭に置いた compact_boundary の system メッセージと、isCompactSummary の user メッセージを取り出す。
  // 【補足】先頭から連続する「境界・要約・compaction prefix」だけを boundaryHead に集め、それ以外が出たら break する。
  const boundaryHead: Message[] = [];
  for (const msg of newHistory) {
    if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      boundaryHead.push(msg);
      continue;
    }
    if (msg.isCompactSummary || msg.isCompactionPrefix) {
      boundaryHead.push(msg);
      continue;
    }
    break;
  }

  // SessionStart outputs are pushed into newHistory by the compression
  // pipeline and never reach finalizePostCompact, so they are persisted here.
  // Only the ones this compaction generated belong in this write: partial
  // compaction (`up_to`) keeps the verbatim `toKeep` slice in newHistory, which
  // can still contain an attachment an earlier compaction already wrote. Its
  // uuid is on the transcript already, and the writer only skips an
  // already-written prefix — a second append would duplicate the node and hang
  // every later message (fresh hooks, recovery attachments) off the copy.
  //
  // 日本語
  // SessionStart の出力は圧縮パイプラインが newHistory に追加し、finalizePostCompact には届かないので、ここで永続化する。
  // この書き込みに含めるのは今回の圧縮が生成したものだけ: 部分圧縮（`up_to`）は原文の `toKeep` スライスを newHistory に残すので、
  // 以前の圧縮で既に書かれた添付を含みうる。その uuid は既にトランスクリプト上にあり、書き込み側は既に書かれた
  // 先頭部分しかスキップしない — 2 回目の追記はノードを重複させ、以降のすべてのメッセージ（新しいフック、回復用添付）が
  // その複製にぶら下がってしまう。
  const isPersisted = createPersistedLookup(cb.transcriptWriter);
  const sessionStartHooks = newHistory.filter(
    (message) =>
      !message.isCompactionPrefix && isSessionStartHookOutput(message),
  );
  const hookMessages = sessionStartHooks.filter(
    (message) => !isPersisted(message.uuid),
  );

  // ── 3 & 5. Persist boundary head and build recovery attachments in parallel ─
  // These are independent: recordMessages writes the boundary+summary+hooks to
  // JSONL, while finalizePostCompact reads priorHistory/newHistory to generate
  // file-restore and delta attachments. Running them concurrently saves one
  // I/O round-trip on every compact event.
  //
  // 日本語
  // 3 と 5: 境界の先頭部分の永続化と、回復用添付の構築を並行に行う。
  // これらは独立している: recordMessages は境界＋要約＋フック出力を JSONL に書き、finalizePostCompact は
  // priorHistory/newHistory を読んでファイル復元や差分の添付を作る。並行実行により、圧縮のたびに I/O の往復を 1 回節約できる。

  // Hook outputs are persisted whether or not the boundary could be located.
  // Partial compaction with `direction: 'from'` renders [...toKeep, boundary,
  // summary], so the boundary sits mid-history and `boundaryHead` stays empty;
  // dropping the hooks there would leave them in runtime history only and they
  // would vanish on resume.
  //
  // 日本語
  // フック出力は、境界の位置が特定できたかどうかに関係なく永続化する。
  // `direction: 'from'` の部分圧縮は [...toKeep, boundary, summary] を作るので、境界が履歴の途中に来て
  // `boundaryHead` は空のままになる。そこでフックを落とすと、実行時の履歴にしか残らず resume 時に消えてしまう。
  const boundaryWriteAttempted =
    cb.transcriptWriter != null &&
    (boundaryHead.length > 0 || hookMessages.length > 0);
  if (boundaryHead.length === 0 && hookMessages.length > 0) {
    runLogger.warn(
      'transcript.compaction.boundary_not_persisted',
      `session=${getTranscriptWriterSessionId(cb.transcriptWriter)}`,
      'reason=boundary_head_not_at_history_start',
      `session_start_hooks=${hookMessages.length}`,
    );
  }

  // 【補足】Promise.allSettled は、すべての Promise が完了（成功・失敗とも）するまで待ち、各結果を
  // { status: 'fulfilled', value } / { status: 'rejected', reason } で返す（Promise.all と違い 1 つの失敗で全体が reject されない）。
  // 2 つの即時実行 async 関数を並行に走らせている。
  const [transcriptResult, finalizeResult] = await Promise.allSettled([
    // Step 3: persist boundary marker + compact summary + hook outputs
    // 手順 3: 境界マーカー＋圧縮要約＋フック出力を永続化する
    (async () => {
      if (!boundaryWriteAttempted || !cb.transcriptWriter) return null;
      try {
        const newParent = await cb.transcriptWriter.recordMessages(
          [...boundaryHead, ...hookMessages],
          preCompactParentUuid,
        );
        const boundary = boundaryHead.find(
          (message) =>
            message.type === 'system' && message.subtype === 'compact_boundary',
        );
        const preservedTail =
          boundary?.type === 'system'
            ? boundary.compactMetadata?.preservedSegment?.tailUuid
            : undefined;
        if (
          preservedTail &&
          typeof cb.transcriptWriter.recordActiveLeaf === 'function'
        ) {
          const retainedParent = hookMessages.at(-1)?.uuid ?? preservedTail;
          // The preserved records predate this boundary physically. Select the
          // tail explicitly so an immediate resume does not stop at the prefix.
          // 保持されたレコードは物理的にはこの境界より前にある。直後に resume しても prefix で止まらないよう、
          // 末尾（tail）を明示的にアクティブな leaf として選択する。
          await cb.transcriptWriter.recordActiveLeaf(retainedParent, {
            explicit: false,
            durable: true,
          });
          return retainedParent;
        }
        return newParent;
      } catch (err) {
        runLogger.warn(
          'transcript.compaction.persist_failed',
          `session=${getTranscriptWriterSessionId(cb.transcriptWriter)}`,
          `boundary_head=${boundaryHead.length}`,
          `error=${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    })(),

    // Step 5: build post-compact recovery attachments
    // 手順 5: 圧縮後の回復用添付を構築する
    (async () => {
      const args: FinalizePostCompactArgs = {
        workingHistory: priorHistory,
        newHistory,
        targetDir: cb.attachmentCtx.cwd,
        ctx: cb.attachmentCtx,
        externalContext: cb.externalContext,
        config: cb.config,
      };
      return finalizePostCompact(args);
    })(),
  ]);

  const boundaryMarker = boundaryHead.find(
    (msg): msg is Extract<Message, { type: 'system' }> =>
      msg.type === 'system' && msg.subtype === 'compact_boundary',
  );

  // Apply transcript parentUuid from step 3 AND notify UI via caller
  // callback — paired so the scrollback row is added iff the JSONL write
  // succeeded.
  // 手順 3 で得たトランスクリプトの parentUuid を適用し、さらに呼び出し側のコールバックで UI に通知する —
  // 両者は対になっており、JSONL 書き込みが成功した場合に限りスクロールバック行が追加される。
  /** Parent uuid written by step 3, or null when the boundary did not persist. （手順 3 で書き込まれた親 uuid。境界が永続化されなかった場合は null。） */
  const boundaryParentUuid =
    transcriptResult.status === 'fulfilled' ? transcriptResult.value : null;
  if (boundaryParentUuid !== null) {
    cb.setTranscriptParentUuid(boundaryParentUuid);
    runLogger.log(
      'transcript.compaction.persisted',
      `session=${getTranscriptWriterSessionId(cb.transcriptWriter)}`,
      `boundary_head=${boundaryHead.length}`,
      `compact_summary_messages=${boundaryHead.filter((msg) => msg.isCompactSummary === true).length}`,
      `session_start_hooks=${hookMessages.length}`,
      `session_start_hooks_kept=${sessionStartHooks.length - hookMessages.length}`,
      `pre_parent=${preCompactParentUuid ?? 'none'}`,
      `new_parent=${boundaryParentUuid}`,
    );
    if (boundaryMarker) {
      cb.onCompactionPersisted?.(boundaryMarker);
    }
  }

  // Bail if finalize failed
  // finalize が失敗したらここで打ち切る（添付なしの newHistory を返す）
  if (finalizeResult.status === 'rejected') {
    runLogger.warn(
      'transcript.compaction.finalize_failed',
      `session=${getTranscriptWriterSessionId(cb.transcriptWriter)}`,
      `error=${finalizeResult.reason instanceof Error ? finalizeResult.reason.message : String(finalizeResult.reason)}`,
    );
    return newHistory;
  }
  const { attachmentMessages, hasPendingToolTail } = finalizeResult.value;

  // ── 4. UI stats — NOT updated here ──────────────────────────────────
  // The status bar update is handled by agent-loop.ts immediately after
  // compression completes, where systemPrompt and toolSchemas are available
  // to compute an accurate estimate (compressedMsgTokens + systemPrompt +
  // tools). This module lacks that context, so any calculation here would
  // be inaccurate (the old delta approach produced ~1% due to mismatched
  // token baselines).
  //
  // 日本語
  // 4. UI の統計 — ここでは更新しない。
  // ステータスバーの更新は圧縮完了直後に agent-loop.ts が行う。そこでは systemPrompt と toolSchemas が利用でき、
  // 正確な推定値（圧縮後メッセージのトークン + systemPrompt + ツール）を計算できる。このモジュールにはその情報が無いので、
  // ここで計算しても不正確になる（以前の差分方式はトークンの基準が食い違い、約 1% という値を出していた）。

  if (attachmentMessages.length === 0) {
    return newHistory;
  }

  // ── 6a. Tool tail — defer injection via ctx drain queues ─────────────────
  // 6a. ツール呼び出しの末尾あり — ctx の排出キュー経由で注入を後回しにする
  // 【推測】tool_use と tool_result の間に添付を挟むと API のペア要件を壊すため、tool_result 到着後に注入する。
  if (hasPendingToolTail) {
    _enqueueDeferredAttachments(cb.attachmentCtx, attachmentMessages);
    return newHistory;
  }

  // ── 6b. Normal path — persist and inject attachments ────────────────────
  // 6b. 通常の経路 — 添付を永続化して注入する
  // 【補足】境界の書き込みを試みて失敗した場合は、添付の永続化をスキップする（実行時履歴には追加する）。
  // 【推測】境界が無いまま添付だけを書くと、トランスクリプトの親子チェーンが圧縮前の履歴にぶら下がってしまうため。
  // 最後に、復元したファイル（post_compact_restored_files）を fileReadState に登録し、Edit ツールの「読み込み済み」基準とする。
  if (boundaryWriteAttempted && boundaryParentUuid === null) {
    runLogger.warn(
      'transcript.compaction.attachments_persist_skipped',
      `session=${getTranscriptWriterSessionId(cb.transcriptWriter)}`,
      `attachments=${attachmentMessages.length}`,
      'reason=boundary_persist_failed',
    );
  } else {
    await persistAttachmentMessages(cb, attachmentMessages);
  }
  cb.pushAttachments(attachmentMessages);
  for (const message of attachmentMessages) {
    const attachment = restoreAttachment(message.attachment);
    if (attachment?.type === 'post_compact_restored_files')
      registerRestoredFileReads(
        cb.attachmentCtx.fileReadState,
        attachment.files,
      );
  }

  return [...newHistory, ...attachmentMessages];
}

// 【補足】添付メッセージを現在の親 uuid の下にトランスクリプトへ追記し、親 uuid を進める。失敗は警告ログのみ。
async function persistAttachmentMessages(
  cb: ApplyPostCompactCallbacks,
  attachmentMessages: readonly AttachmentMessage[],
): Promise<void> {
  if (!cb.transcriptWriter || attachmentMessages.length === 0) return;
  try {
    const parentUuid = await cb.transcriptWriter.recordMessages(
      attachmentMessages,
      cb.transcriptParentUuid(),
    );
    cb.setTranscriptParentUuid(parentUuid);
  } catch (error) {
    runLogger.warn(
      'transcript.compaction.attachments_persist_failed',
      `session=${getTranscriptWriterSessionId(cb.transcriptWriter)}`,
      `attachments=${attachmentMessages.length}`,
      `error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// ============================================================================
// Private helpers
// 非公開のヘルパー
// ============================================================================

/**
 * Partition attachment messages into file/plan/delta buckets and enqueue
 * them on the ctx drain queues. They will be drained by the inter-turn
 * attachment pass (get-attachments.ts) once the pending tool_result arrives.
 *
 * 日本語
 * 添付メッセージを ファイル／プラン／差分 の 3 種に振り分け、ctx の排出キューに積む。
 * 保留中の tool_result が届いた後、ターンの合間の添付処理（get-attachments.ts）がそれらを取り出す。
 * 【補足】ファイルとプランは最初の 1 件だけ（`??=`）、差分系はすべて保持する。
 */
function _enqueueDeferredAttachments(
  ctx: AttachmentToolUseContext,
  attachmentMessages: AttachmentMessage[],
): void {
  let fileAttachment: PostCompactRestoredFilesAttachment | undefined;
  let planAttachment: PlanFileReferenceAttachment | undefined;
  const deltaAttachments: Attachment[] = [];

  for (const m of attachmentMessages) {
    const attachment = restoreAttachment(m.attachment);
    if (!attachment) continue;
    if (attachment.type === 'post_compact_restored_files') {
      fileAttachment ??= attachment;
    } else if (attachment.type === 'plan_file_reference') {
      planAttachment ??= attachment;
    } else {
      deltaAttachments.push(attachment);
    }
  }

  if (fileAttachment) {
    ctx.postCompactCandidates = fileAttachment.files ?? [];
  }

  if (planAttachment) {
    ctx.postCompactPlanAttachment = planAttachment;
  }

  if (deltaAttachments.length > 0) {
    // Store unwrapped Attachment objects so they flow through the normal
    // getAttachments() → getAttachmentMessages() pipeline on the next turn.
    // 包み（メッセージ）を外した Attachment オブジェクトを保存し、次のターンで通常の
    // getAttachments() → getAttachmentMessages() のパイプラインを流れるようにする。
    ctx.pendingPostCompactDeltaAttachments = deltaAttachments;
  }
}

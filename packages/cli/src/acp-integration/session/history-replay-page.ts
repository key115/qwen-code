/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 保存済みトランスクリプト（会話記録）を ACP の SessionUpdate 配列に変換して
// まとめて返す（送信はせず配列に溜める）ための関数群。HistoryReplayer（history-replayer.ts）を、
// 「配列に溜めるだけの送信先（replayContext）」と組み合わせて使う。
// - collectHistoryReplayUpdates(): セッション読み込み（session/load）時の一括再生。acpAgent.ts から呼ばれる。
// - replayTranscriptRecordPage(): ページ単位の再生。カーソル（続きの位置と再生状態）を返し、次ページで続きから
//   再生できる。acpAgent.ts と serve/routes/session.ts、serve/session-tool-calls.ts、
//   serve/virtual-subagent-sessions.ts（HTTP デーモンの履歴取得 API）から呼ばれる。
// - サイズ制限（HistoryReplayLimits）を超えたら HistoryReplayLimitError を投げる。巨大な MCP App の HTML は
//   古いものから空にして（fallbackText 表示に劣化させて）制限内に収めようとする。
import {
  parseGoalSnapshotV2,
  parseGoalStateCause,
  lastHistoryContentFromRecords,
  restorableAskUserQuestionCallIds,
  type ChatRecord,
  type Config,
  type GoalSnapshotV2,
  type GoalStateCause,
  type HistoryGap,
  type SessionTranscriptCursorState,
  type SessionTranscriptRecordPage,
} from '@qwen-code/qwen-code-core';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { TranscriptReplayStateV1 } from '@qwen-code/acp-bridge/transcriptReplay';
import { Buffer } from 'node:buffer';
import { projectAcpToolResultUpdate } from './acp-tool-result-text-projection.js';
import { observeAcpToolResultProjection } from '../../nonInteractive/tool-result-boundary-diagnostics.js';
import { HistoryReplayer } from './history-replayer.js';
import type { PendingReplayToolCall } from './history-replayer.js';
import type { CumulativeUsage, SessionEmitterContext } from './types.js';

// 【補足】警告出力だけを要求する最小のロガー型（console や debugLogger をそのまま渡せる）。
interface ReplayLogger {
  warn(message: string, ...args: unknown[]): void;
}

// 【補足】再生結果がサイズ上限（バイト数 'bytes' または更新件数 'updates'）を超えたときのエラー。
// 通常の再生エラーと違い、collectHistoryReplayUpdates() はこれを握りつぶさず呼び出し元へ再スローする
// （acpAgent.ts 側で専用のエラー応答に変換される）。
// コンストラクタ引数の `readonly` はパラメータプロパティで、同名の読み取り専用フィールドを自動定義する。
export class HistoryReplayLimitError extends Error {
  constructor(
    readonly sessionId: string,
    readonly reason: 'bytes' | 'updates',
    readonly observed: number,
    readonly limit: number,
  ) {
    super(
      `Transcript replay for session ${sessionId} exceeds the ${reason} limit (${observed}, max ${limit})`,
    );
    this.name = 'HistoryReplayLimitError';
  }
}

// 【補足】再生 1 回で許容する上限。maxBytes: 更新配列を JSON 化したときの UTF-8 バイト数、maxUpdates: 更新件数。
export interface HistoryReplayLimits {
  maxBytes: number;
  maxUpdates: number;
}

// 【補足】全項目 0 の累積使用量を新規作成する。
export function createReplayCumulativeUsage(): CumulativeUsage {
  return {
    promptTokens: 0,
    cachedTokens: 0,
    candidateTokens: 0,
    apiTimeMs: 0,
  };
}

// 【補足】累積使用量を target へ上書きコピーする（参照を共有している相手にも反映させるため、オブジェクトは差し替えない）。
export function copyCumulativeUsage(
  target: CumulativeUsage,
  source: CumulativeUsage,
): void {
  target.promptTokens = source.promptTokens;
  target.cachedTokens = source.cachedTokens;
  target.candidateTokens = source.candidateTokens;
  target.apiTimeMs = source.apiTimeMs;
}

// 【補足】以下は外部から来た（カーソルに埋め込まれた・ディスクから読んだ）未検証データを安全に扱うための型ガード群。
// unknown 型の値は検査しないとプロパティにアクセスできない（Java の Object を instanceof で確かめるのに近い）。
// isObjectRecord: null でも配列でもない普通のオブジェクトか。
function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】4 項目すべてが有限の数値（NaN や Infinity でない）かを確認する。
function isCumulativeUsage(value: unknown): value is CumulativeUsage {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value['promptTokens'] === 'number' &&
    Number.isFinite(value['promptTokens']) &&
    typeof value['cachedTokens'] === 'number' &&
    Number.isFinite(value['cachedTokens']) &&
    typeof value['candidateTokens'] === 'number' &&
    Number.isFinite(value['candidateTokens']) &&
    typeof value['apiTimeMs'] === 'number' &&
    Number.isFinite(value['apiTimeMs'])
  );
}

// 【補足】CLI 側の旧形式（recordId / timestamp）の未完了ツール呼び出しかを判定する。
function isPendingReplayToolCall(
  value: unknown,
): value is PendingReplayToolCall {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value['callId'] === 'string' &&
    typeof value['toolName'] === 'string' &&
    (value['timestamp'] === undefined ||
      typeof value['timestamp'] === 'string') &&
    typeof value['recordId'] === 'string'
  );
}

// 【補足】acp-bridge 側の現行形式（sourceRecordId / sourceTimestamp）の未完了ツール呼び出しかを判定する。
// 戻り値型の `TranscriptReplayStateV1['pendingToolCalls'][number]` は「その配列プロパティの要素型」を取り出す型の書き方。
function isCurrentPendingReplayToolCall(
  value: unknown,
): value is TranscriptReplayStateV1['pendingToolCalls'][number] {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value['callId'] === 'string' &&
    typeof value['toolName'] === 'string' &&
    typeof value['sourceRecordId'] === 'string' &&
    (value['sourceTimestamp'] === undefined ||
      typeof value['sourceTimestamp'] === 'string')
  );
}

// 【補足】カーソル等に保存されていた再生状態（未検証の unknown）を解析し、再生の初期状態を復元する。
// - オブジェクトでなければ空の状態を返す。バージョン v が 1 以外なら TypeError（未知の形式は扱わない）。
// - 未完了ツール呼び出しは旧形式・現行形式の両方を受け付け、旧形式に揃える。不正な要素は捨てて警告する。
//   （flatMap で「残すなら [要素]、捨てるなら []」を返すのは、filter と map を 1 回で行うイディオム）
// - 累積使用量・Goal 状態・Goal 原因も、不正なら捨てて（既定値にして）警告する。壊れた状態で再生全体を
//   失敗させるより、部分的に劣化させて続行する方針。
function parseTranscriptReplayState(
  replay: unknown,
  logger?: ReplayLogger,
): {
  pendingToolCalls: PendingReplayToolCall[];
  cumulativeUsage: CumulativeUsage;
  goalState?: GoalSnapshotV2;
  goalCause?: GoalStateCause;
} {
  if (!isObjectRecord(replay)) {
    return {
      pendingToolCalls: [],
      cumulativeUsage: createReplayCumulativeUsage(),
    };
  }
  if ('v' in replay && replay['v'] !== 1) {
    throw new TypeError('Unsupported transcript replay state version.');
  }
  const rawPending = replay['pendingToolCalls'];
  const pendingToolCalls = Array.isArray(rawPending)
    ? rawPending.flatMap((pending): PendingReplayToolCall[] => {
        if (isPendingReplayToolCall(pending)) return [pending];
        if (isCurrentPendingReplayToolCall(pending)) {
          return [
            {
              callId: pending.callId,
              toolName: pending.toolName,
              ...(pending.resolvedToolName
                ? { resolvedToolName: pending.resolvedToolName }
                : {}),
              recordId: pending.sourceRecordId,
              ...(pending.sourceTimestamp
                ? { timestamp: pending.sourceTimestamp }
                : {}),
              ...(pending.rawCallId ? { rawCallId: pending.rawCallId } : {}),
              ...(pending.timingMatched
                ? { timingMatched: true as const }
                : {}),
            },
          ];
        }
        return [];
      })
    : [];
  if (
    logger &&
    Array.isArray(rawPending) &&
    pendingToolCalls.length !== rawPending.length
  ) {
    const dropped = rawPending.length - pendingToolCalls.length;
    logger.warn(
      `[transcript] replay state dropped ${dropped} of ${rawPending.length} malformed pending tool calls`,
    );
  }
  const cumulativeUsage = isCumulativeUsage(replay['cumulativeUsage'])
    ? { ...replay['cumulativeUsage'] }
    : createReplayCumulativeUsage();
  const rawGoalState = replay['goalState'];
  const goalState =
    rawGoalState === undefined ? undefined : parseGoalSnapshotV2(rawGoalState);
  if (logger && rawGoalState !== undefined && !goalState) {
    logger.warn('[transcript] replay state dropped a malformed Goal state');
  }
  const rawGoalCause = replay['goalCause'];
  const goalCause =
    rawGoalCause === undefined ? undefined : parseGoalStateCause(rawGoalCause);
  if (logger && rawGoalCause !== undefined && !goalCause) {
    logger.warn('[transcript] replay state dropped a malformed Goal cause');
  }
  return {
    pendingToolCalls,
    cumulativeUsage,
    ...(goalState ? { goalState } : {}),
    ...(goalCause ? { goalCause } : {}),
  };
}

/**
 * Copy a replayed update with its MCP App `html` blanked, or undefined
 * when the update carries no App html to lose. `fallbackText` stays: the
 * client renders it in place of the App. App html is the one replay field
 * that can reach multiple MiB (bounded only by the per-server App
 * resource limit), so it is the field a page-level byte budget degrades.
 *
 * 日本語
 * 再生された更新のコピーを、MCP App の `html` を空にした状態で返す。失って困る App の html を持たない
 * 更新なら undefined を返す。`fallbackText` は残す（クライアントは App の代わりにそれを表示する）。
 * App の html は、再生されるフィールドの中で唯一、数 MiB に達し得る（上限はサーバーごとの App リソース制限だけ）。
 * そのため、ページ単位のバイト予算が劣化させる対象はこのフィールドになる。
 *
 * 【補足】tool_call_update で rawOutput.type が 'mcp_app' かつ html が空でない文字列の場合だけが対象。
 * `as unknown as Record<...>` は型を一旦 unknown 経由で強制変換する二段キャスト（SDK の厳密な型を
 * 汎用オブジェクトとして扱うため）。
 */
export function blankReplayedMcpAppHtml(
  update: SessionUpdate,
): SessionUpdate | undefined {
  const record = update as unknown as Record<string, unknown>;
  if (record['sessionUpdate'] !== 'tool_call_update') return undefined;
  const rawOutput = record['rawOutput'];
  if (
    !isObjectRecord(rawOutput) ||
    rawOutput['type'] !== 'mcp_app' ||
    typeof rawOutput['html'] !== 'string' ||
    rawOutput['html'] === ''
  ) {
    return undefined;
  }
  const blanked = {
    ...record,
    rawOutput: {
      ...rawOutput,
      html: '',
      fallbackText:
        rawOutput['fallbackText'] ||
        'MCP App HTML omitted because the restored page exceeds its size limit.',
    },
  };
  // Blanking can inject `fallbackText`, so the swapped frame may serialize
  // larger than the one it replaces; the reclaim loops apply that signed
  // delta. Compare whole frames, and report no App html to lose when the
  // swap would not shrink one.
  // 日本語: 空にする処理で `fallbackText` を注入することがあるため、差し替えたフレームの方が
  // シリアライズ後に大きくなる可能性がある。回収ループはその符号付きの差分を適用する。
  // フレーム全体同士で比較し、差し替えても小さくならない場合は「失う App html なし」と報告する。
  if (
    Buffer.byteLength(JSON.stringify(blanked), 'utf8') >=
    Buffer.byteLength(JSON.stringify(record), 'utf8')
  ) {
    return undefined;
  }
  return blanked as unknown as SessionUpdate;
}

/**
 * Blank replayed MCP App `html` oldest-first until the serialized
 * envelope fits `maxBytes`. The replay accounting bounds the updates
 * array itself; this backstop covers the envelope wrapper so validation
 * cannot fail closed on a page whose App documents degrade cleanly. A
 * page that still does not fit after every App is degraded is left for
 * the caller's validator.
 *
 * 日本語
 * シリアライズしたエンベロープ（envelope）が `maxBytes` に収まるまで、再生された MCP App の `html` を
 * 古いものから順に空にしていく。再生側のサイズ計算は updates 配列そのものを制限するが、この関数は
 * エンベロープのラッパー部分の分を補う最後の砦（backstop）で、App ドキュメントがきれいに劣化できる
 * ページについて検証が fail-closed（安全側に倒して失敗）しないようにする。すべての App を劣化させても
 * 収まらないページは、呼び出し元の検証に委ねる。
 *
 * 【補足】呼び出し元: acpAgent.ts のセッション読み込み応答の組み立て（validateLoadReplayEnvelope の直前）。
 * envelope.updates を直接書き換える（破壊的変更）。
 */
export function degradeReplayEnvelopeAppHtml(
  envelope: { updates: SessionUpdate[] },
  maxBytes: number,
): void {
  let pageBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
  for (let i = 0; i < envelope.updates.length && pageBytes > maxBytes; i++) {
    const update = envelope.updates[i]!;
    const blanked = blankReplayedMcpAppHtml(update);
    if (blanked === undefined) continue;
    pageBytes +=
      Buffer.byteLength(JSON.stringify(blanked), 'utf8') -
      Buffer.byteLength(JSON.stringify(update), 'utf8');
    envelope.updates[i] = blanked;
  }
}

// 【補足】HistoryReplayer に渡す「送信先」コンテキストを作る。実際にはクライアントへ送らず、
// 変換した更新を updates 配列に push するだけ（クロージャで updates・activeRecordId・バイト数を保持）。
// sendUpdate 1 回ごとの処理:
// 1. projectAcpToolResultUpdate() でツール結果をクライアント向けの形に射影する。
// 2. 現在処理中のレコード ID があれば _meta['qwen.session.recordId'] に付与する（UI からの記録特定用）。
// 3. _meta.timestamp を更新のトップレベル timestamp に持ち上げる。
// 4. limits があれば件数・バイト数を検査する。バイト数超過時は、既存の更新→今回の更新の順に MCP App html を
//    空にして収めようとし、それでも超えれば HistoryReplayLimitError を投げる。
// serializedUpdateBytes の初期値 2 は JSON 配列の `[` `]`、要素 2 件目以降の +1 は区切りの `,` の分。
function replayContext(
  sessionId: string,
  updates: SessionUpdate[],
  cumulativeUsage: CumulativeUsage,
  config?: Config,
  limits?: HistoryReplayLimits,
): SessionEmitterContext {
  let activeRecordId: string | null = null;
  let serializedUpdateBytes = 2;
  return {
    sessionId,
    sendUpdate: async (update) => {
      const projectedUpdate = projectAcpToolResultUpdate(update);
      const updateWithRecordId = (() => {
        if (activeRecordId === null) return projectedUpdate;
        const record = projectedUpdate as unknown as Record<string, unknown>;
        const meta = isObjectRecord(record['_meta']) ? record['_meta'] : {};
        return {
          ...record,
          _meta: { ...meta, 'qwen.session.recordId': activeRecordId },
        } as unknown as SessionUpdate;
      })();
      let deliveredUpdate = liftSessionUpdateTimestamp(updateWithRecordId);
      observeAcpToolResultProjection(
        update,
        projectedUpdate,
        sessionId,
        deliveredUpdate,
      );
      if (limits) {
        const updateCount = updates.length + 1;
        if (updateCount > limits.maxUpdates) {
          throw new HistoryReplayLimitError(
            sessionId,
            'updates',
            updateCount,
            limits.maxUpdates,
          );
        }
        let updateBytes =
          (updates.length === 0 ? 0 : 1) +
          Buffer.byteLength(JSON.stringify(deliveredUpdate), 'utf8');
        if (serializedUpdateBytes + updateBytes > limits.maxBytes) {
          // A page holding several ceiling-size App documents serializes
          // past the envelope cap; blank App html oldest-first — the
          // client renders `fallbackText` instead — rather than failing
          // the whole load closed.
          // 日本語: 上限サイズ近い App ドキュメントを複数含むページは、シリアライズするとエンベロープの
          // 上限を超える。読み込み全体を失敗させる代わりに、古いものから App の html を空にする
          // （クライアントは代わりに `fallbackText` を表示する）。
          for (
            let i = 0;
            i < updates.length &&
            serializedUpdateBytes + updateBytes > limits.maxBytes;
            i++
          ) {
            const blanked = blankReplayedMcpAppHtml(updates[i]!);
            if (blanked === undefined) continue;
            serializedUpdateBytes -=
              Buffer.byteLength(JSON.stringify(updates[i]!), 'utf8') -
              Buffer.byteLength(JSON.stringify(blanked), 'utf8');
            updates[i] = blanked;
          }
          if (serializedUpdateBytes + updateBytes > limits.maxBytes) {
            const blanked = blankReplayedMcpAppHtml(deliveredUpdate);
            if (blanked !== undefined) {
              deliveredUpdate = blanked;
              updateBytes =
                (updates.length === 0 ? 0 : 1) +
                Buffer.byteLength(JSON.stringify(blanked), 'utf8');
            }
          }
        }
        serializedUpdateBytes += updateBytes;
        if (serializedUpdateBytes > limits.maxBytes) {
          throw new HistoryReplayLimitError(
            sessionId,
            'bytes',
            serializedUpdateBytes,
            limits.maxBytes,
          );
        }
      }
      updates.push(deliveredUpdate);
    },
    setActiveRecordId: (recordId: string | null) => {
      activeRecordId = recordId;
    },
    cumulativeUsage,
    ...(config ? { config } : {}),
  };
}

// 【補足】トランスクリプト全体を一括で再生し、SessionUpdate 配列を返す（acpAgent.ts のセッション読み込みから呼ばれる）。
// 引数はオブジェクトの分割代入で受け取る（名前付き引数の代わり。Java のビルダーや引数オブジェクトに相当）。
// 処理の流れ:
// 1. replayState（前回までの再生状態）を解析して初期状態にする。
// 2. ask_user_question の復元が有効なら、最後の履歴エントリから「再提示する質問」の呼び出し ID を求め、
//    それらは「結果なし」として閉じないよう skipFinalizeCallIds にする。
// 3. HistoryReplayer.replay() を配列収集用コンテキストで実行する。
// 4. 上限エラーは再スローし、それ以外の失敗は replayError として部分結果と一緒に返す（読み込みは継続）。
// 5. ブランチ（分岐）位置の情報があれば、該当するアシスタント応答チャンクに刻印する。
export async function collectHistoryReplayUpdates({
  sessionId,
  config,
  records,
  gaps,
  cumulativeUsage,
  logger,
  replayState,
  goalBootstrap,
  limits,
  suppressRestoreAskUserQuestion,
  finalizeDangling,
  branchPointsByAssistantUuid,
}: {
  sessionId: string;
  config?: Config;
  records: ChatRecord[];
  gaps?: HistoryGap[];
  cumulativeUsage: CumulativeUsage;
  logger?: ReplayLogger;
  replayState?: unknown;
  goalBootstrap?: import('./history-replayer.js').HistoryReplayGoalBootstrap;
  limits?: HistoryReplayLimits;
  /**
   * The daemon declined the re-hang (no attached client / fork restore):
   * finalize the trailing ask_user_question normally instead of skipping it,
   * so the replayed card doesn't spin forever with no restore prompt coming.
   *
   * 日本語
   * デーモンが再提示（re-hang）を見送った場合（接続中のクライアントがない／フォークからの復元）。
   * 末尾の ask_user_question をスキップせず通常どおり終了処理する。そうしないと、復元時の質問プロンプトが
   * 来ないまま、再生されたカードが永遠に処理中表示のままになってしまう。
   */
  suppressRestoreAskUserQuestion?: boolean;
  /**
   * Ungated live-session loads (qwen/session/loadUpdates) while the
   * session still has an active turn must not finalize dangling calls: a
   * trailing unmatched call is in-flight, not abandoned, and its result
   * arrives through the live stream (#9704). The gated live loadSession
   * path and non-live loads pass true.
   *
   * 日本語
   * セッションにまだ実行中のターンがある間の、ゲートなしのライブセッション読み込み（qwen/session/loadUpdates）では、
   * 未完了の呼び出しを終了処理してはならない。末尾の対応する結果のない呼び出しは放棄されたのではなく実行中であり、
   * その結果はライブストリーム経由で届く（#9704）。ゲート付きのライブ loadSession 経路と、ライブでない読み込みは true を渡す。
   */
  finalizeDangling?: boolean;
  /**
   * Branch checkpoints keyed by assistant record uuid, stamped onto the
   * replayed updates so a session restored from disk still offers Branch.
   *
   * 日本語
   * アシスタント記録の uuid をキーとするブランチ（分岐）のチェックポイント。再生した更新に刻印することで、
   * ディスクから復元したセッションでも Branch（会話の分岐）機能を提供できるようにする。
   */
  branchPointsByAssistantUuid?: Readonly<Record<string, string>>;
}): Promise<{ updates: SessionUpdate[]; replayError?: string }> {
  const updates: SessionUpdate[] = [];
  let replayError: string | undefined;
  try {
    const initial = parseTranscriptReplayState(replayState, logger);
    // Prefer live chat when it is initialized (authoritative after startChat
    // preserve). Cold bulk replay runs before startChat — `getChat()` throws
    // — so fall back to the transcript tail instead of finalizing the
    // dangling question that load is about to re-hang.
    // 日本語: ライブのチャットが初期化済みならそれを優先する（startChat による保持後はそちらが正）。
    // コールドな一括再生は startChat より前に走り、その時点では `getChat()` が例外を投げるので、
    // 読み込みがこれから再提示しようとしている未回答の質問を終了処理してしまわないよう、
    // トランスクリプト末尾の内容にフォールバックする。
    let skipFinalizeCallIds: Set<string> | undefined;
    if (
      suppressRestoreAskUserQuestion !== true &&
      config?.getRestoreAskUserQuestion?.() === true
    ) {
      const replayClient = config.getLlmClient?.();
      const lastHistoryContent =
        replayClient?.isInitialized?.() === true
          ? (replayClient.getChat?.()?.peekLastHistoryEntry?.() ??
            lastHistoryContentFromRecords(records))
          : lastHistoryContentFromRecords(records);
      skipFinalizeCallIds =
        restorableAskUserQuestionCallIds(lastHistoryContent);
    }
    await new HistoryReplayer(
      replayContext(sessionId, updates, cumulativeUsage, config, limits),
    ).replay(records, gaps, {
      ...(initial.goalState ? { initialGoalState: initial.goalState } : {}),
      ...(initial.goalCause ? { initialGoalCause: initial.goalCause } : {}),
      ...(goalBootstrap ? { goalBootstrap } : {}),
      ...(skipFinalizeCallIds ? { skipFinalizeCallIds } : {}),
      ...(finalizeDangling === undefined ? {} : { finalizeDangling }),
    });
  } catch (error) {
    if (error instanceof HistoryReplayLimitError) throw error;
    replayError = error instanceof Error ? error.message : String(error);
    logger?.warn(
      '[historyReplay] History replay failed for session %s (partial updates: %d):',
      sessionId,
      updates.length,
      error,
    );
  }
  if (branchPointsByAssistantUuid) {
    stampBranchPoints(updates, branchPointsByAssistantUuid);
  }
  return replayError === undefined ? { updates } : { updates, replayError };
}

// 【補足】_meta.timestamp（数値または文字列）があれば、それを更新オブジェクトのトップレベル timestamp に
// コピーした新しいオブジェクトを返す（クライアントが表示順の判定に使う）。無ければ元の更新をそのまま返す。
function liftSessionUpdateTimestamp(update: SessionUpdate): SessionUpdate {
  const record = update as Record<string, unknown>;
  const meta = record['_meta'];
  const timestamp = isObjectRecord(meta) ? meta['timestamp'] : undefined;
  return typeof timestamp === 'number' || typeof timestamp === 'string'
    ? ({ ...record, timestamp } as unknown as SessionUpdate)
    : update;
}

// 【補足】replayTranscriptRecordPage() の戻り値。
// nextCursor: 次ページ取得用の不透明なカーソル文字列、hasMore: 続きがあるか、
// partial / replayError: 変換に失敗し部分的な結果であることを示す。
export interface ReplayedTranscriptPage {
  updates: SessionUpdate[];
  nextCursor?: string;
  hasMore: boolean;
  startTime: string;
  lastUpdated: string;
  partial?: true;
  replayError?: string;
}

// 【補足】更新の _meta.qwenTranscript.sourceRecordIds（その更新の元になった記録 ID 群）を文字列配列として読み出す。
function readTranscriptSourceRecordIds(
  update: SessionUpdate,
): string[] | undefined {
  const value = update as unknown as Record<string, unknown>;
  const meta =
    value['_meta'] && typeof value['_meta'] === 'object'
      ? (value['_meta'] as Record<string, unknown>)
      : undefined;
  const transcript =
    meta?.['qwenTranscript'] && typeof meta['qwenTranscript'] === 'object'
      ? (meta['qwenTranscript'] as Record<string, unknown>)
      : undefined;
  const sourceRecordIds = transcript?.['sourceRecordIds'];
  if (!Array.isArray(sourceRecordIds)) return undefined;
  return sourceRecordIds.filter((id): id is string => typeof id === 'string');
}

// A checkpoint marks the END of its source record, which can replay as
// several chunks (text/thought/text). Only the LAST visible assistant chunk
// of the record may expose the branch point: an earlier chunk would restore
// the record's later content when branched from, and an empty-text usage
// chunk normalizes to `assistant.usage`, which drops the metadata.
//
// 日本語
// チェックポイントは元の記録の「終わり」を表すが、その記録は複数のチャンク（text / thought / text）として
// 再生されることがある。ブランチ位置を公開してよいのは、その記録の最後の可視アシスタントチャンクだけである。
// それより前のチャンクから分岐すると、記録の後半の内容まで復元されてしまう。また、空テキストの使用量チャンクは
// `assistant.usage` に正規化されメタデータが落ちるため対象にできない。
//
// 【補足】処理: (1) 記録 ID ごとに最後の非空テキストチャンクの位置を求め、(2) その更新の
// _meta.qwenTranscript.branchRecordId にチェックポイント ID を書き込む（updates を直接書き換える）。
// 同じ更新に複数記録が対応する場合は最初の 1 つだけを刻印する。
function stampBranchPoints(
  updates: SessionUpdate[],
  branchPoints: Readonly<Record<string, string>>,
): void {
  const lastChunkIndexByRecordId = new Map<string, number>();
  updates.forEach((update, index) => {
    if (update.sessionUpdate !== 'agent_message_chunk') return;
    const text = (update as { content?: { text?: unknown } }).content?.text;
    if (typeof text !== 'string' || text.length === 0) return;
    for (const recordId of readTranscriptSourceRecordIds(update) ?? []) {
      // Own-property check: transcript record uuids are untrusted input,
      // and names like 'toString' would otherwise pass via the prototype
      // chain.
      // 日本語: 自身のプロパティかを確認する。トランスクリプトの記録 uuid は信頼できない入力であり、
      // そうしないと 'toString' のような名前がプロトタイプチェーン経由で一致してしまう。
      if (Object.hasOwn(branchPoints, recordId)) {
        lastChunkIndexByRecordId.set(recordId, index);
      }
    }
  });
  const decoratedIndexes = new Set<number>();
  for (const [recordId, index] of lastChunkIndexByRecordId) {
    if (decoratedIndexes.has(index)) continue;
    decoratedIndexes.add(index);
    const value = updates[index] as unknown as Record<string, unknown>;
    const meta =
      value['_meta'] && typeof value['_meta'] === 'object'
        ? (value['_meta'] as Record<string, unknown>)
        : undefined;
    const transcript =
      meta?.['qwenTranscript'] && typeof meta['qwenTranscript'] === 'object'
        ? (meta['qwenTranscript'] as Record<string, unknown>)
        : undefined;
    value['_meta'] = {
      ...meta,
      qwenTranscript: {
        ...transcript,
        branchRecordId: branchPoints[recordId],
      },
    };
  }
}

// 【補足】トランスクリプトの 1 ページ分（core 側で記録数・バイト数で区切られたもの）を再生する。
// 処理の流れ:
// 1. ページに付いてきた前回の再生状態（page.replay）を解析し、累積使用量などを引き継ぐ。
// 2. 前方向（forward）なら前ページの未完了ツール呼び出しを持ち越す。後方向（backward、古い方へ遡る）では持ち越さない。
// 3. 未完了呼び出しの終了処理は、後方向ページか、前方向の最終ページ（hasMore=false）のときだけ行う
//    （途中のページでは、結果が次ページに出てくる可能性があるため）。
// 4. 失敗しても例外にせず、部分結果と partial / replayError を返す。その場合は続き（nextCursor）を出さない。
// 5. 前方向なら次カーソルに再生状態を埋め込み、次ページで続きから再生できるようにする。
export async function replayTranscriptRecordPage({
  sessionId,
  page,
  config,
  encodeCursor,
  logger,
  finalizeDangling = true,
}: {
  sessionId: string;
  page: SessionTranscriptRecordPage;
  config?: Config;
  encodeCursor: (state: SessionTranscriptCursorState) => string;
  logger?: ReplayLogger;
  finalizeDangling?: boolean;
}): Promise<ReplayedTranscriptPage> {
  const state = parseTranscriptReplayState(page.replay, logger);
  const updates: SessionUpdate[] = [];
  const replayer = new HistoryReplayer(
    replayContext(sessionId, updates, state.cumulativeUsage, config),
  );
  let replayState: TranscriptReplayStateV1;
  let replayError: string | undefined;
  try {
    const replayPageState = await replayer.replayPage(page.records, {
      pendingToolCalls:
        page.direction === 'backward' ? [] : state.pendingToolCalls,
      finalizeDangling:
        finalizeDangling && (page.direction === 'backward' || !page.hasMore),
      gaps: page.gaps,
      // Paged replay is where trajectory inspection reads from, and its pages
      // are bounded by records and bytes rather than by an update count.
      // 日本語: ページ再生は軌跡（trajectory）の調査が読み取る経路であり、そのページは更新件数ではなく
      // 記録数とバイト数で制限されている。
      // 【補足】そのため更新件数を増やすタイミングフレームを含めても件数上限の問題にならない。
      includeTiming: true,
      ...(state.goalState ? { goalState: state.goalState } : {}),
      ...(state.goalCause ? { goalCause: state.goalCause } : {}),
    });
    replayState = replayPageState.replay;
  } catch (error) {
    logger?.warn(
      '[historyReplay] Paged history replay failed for session %s (partial updates: %d):',
      sessionId,
      updates.length,
      error,
    );
    replayState = replayer.getReplayState();
    replayError = 'Replay conversion failed for this page';
  }

  if (page.branchPointsByAssistantUuid) {
    stampBranchPoints(updates, page.branchPointsByAssistantUuid);
  }

  const nextCursor =
    page.nextCursorState && replayError === undefined
      ? encodeCursor({
          ...page.nextCursorState,
          ...(page.direction === 'backward' ? {} : { replay: replayState }),
        })
      : undefined;

  return {
    updates,
    ...(nextCursor ? { nextCursor } : {}),
    hasMore: replayError === undefined && page.hasMore,
    startTime: page.startTime,
    lastUpdated: page.lastUpdated,
    ...(replayError ? { partial: true, replayError } : {}),
  };
}

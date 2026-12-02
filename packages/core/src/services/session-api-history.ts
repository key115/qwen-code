/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { isTurnResultRecordPayload } from './chatRecordingService.js';
import type {
  ChatCompressionRecordPayload,
  ChatRecord,
  GoalTurnEndRecordPayload,
  SlashCommandRecordPayload,
  TurnResultRecordPayload,
  UserPromptRecordPayload,
} from './chatRecordingService.js';
import { restoreUserPromptSubmitContextReceipt } from '../hooks/user-prompt-submit-context.js';
import { isInternalCodeModeToolResult } from '../utils/transcript-records.js';
import {
  appendAutoMemorySnapshot,
  AUTO_MEMORY_SNAPSHOT_METADATA,
  findLatestAutoMemorySnapshot,
} from '../memory/request-context.js';
import { markCompressedHistory } from '../core/environmentContext.js';
import {
  appendPermissionContext,
  findLatestPermissionContext,
} from '../core/permission-context.js';
import {
  clearApiHistoryDirectoryContext,
  getApiHistoryPromptId,
  markApiHistoryPrompt,
  markApiHistoryDirectoryContext,
} from '../utils/api-history-metadata.js';

// 【補足】このファイルの役割: 保存済みのセッション記録（ChatRecord の列、JSONL トランスクリプト）から、
// LLM API に送る会話履歴（Content[]）を再構築する。セッション再開（resume）時に使われる。
// - 中心は SessionApiHistoryAccumulator: 記録を 1 件ずつ add() し、finishSession() で履歴を得る。
//   圧縮記録（chat_compression）が来たらそこで履歴を圧縮後の内容に置き換える。
// - 権限コンテキスト・メモリカタログのスナップショット、スラッシュコマンド、ゴールのターン終了などの
//   システム記録を、モデル履歴に入れるべきかどうか個別に判定する。
// - あわせて、プロンプト ID（巻き戻し・リトライ用のターン識別子）の検索や、最後のターンが
//   キャンセルされたかどうかの判定も提供する。
// 主な呼び出し元: packages/core/src/core/client.ts、packages/core/src/core/session-recovery.ts、
// packages/cli/src/acp-integration/session/Session.ts、packages/cli/src/ui/utils/resumeHistoryUtils.ts など。

// 【補足】api-history-metadata.ts の関数を再エクスポートする（このモジュール経由でも使えるように）。
export {
  cloneApiHistory,
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '../utils/api-history-metadata.js';

// 【補足】promptId を持たない古い記録に対して、uuid から作る巻き戻しキーの接頭辞。
const LEGACY_RECORD_REWIND_PREFIX = 'legacy-record:';

/** Record-derived rewind keys are not file-checkpoint prompt IDs. （記録から導出した巻き戻しキーは、ファイルチェックポイントのプロンプト ID ではない。） */
// 【補足】記録の promptId があればそれを、無ければ 'legacy-record:<uuid>' を巻き戻し（rewind）用の
// キーとして返す。どちらも無ければ undefined。
export function getRecordRewindId(record: ChatRecord): string | undefined {
  if (typeof record.promptId === 'string' && record.promptId.length > 0) {
    return record.promptId;
  }
  return typeof record.uuid === 'string' && record.uuid.length > 0
    ? `${LEGACY_RECORD_REWIND_PREFIX}${record.uuid}`
    : undefined;
}

/**
 * A turn starts at its prompt entry; a tool-loop continuation carries the
 * turn's id but no prompt of its own. A retained model response can also carry
 * its summarized prompt's id, but is not a rewind target.
 *
 * 日本語
 * ターンはそのプロンプトのエントリから始まる。ツールループの継続エントリはターンの id を持つが、
 * 自分自身のプロンプトは持たない。（圧縮で）保持されたモデル応答も要約されたプロンプトの id を
 * 持つことがあるが、巻き戻しの対象ではない。
 * 【補足】判定は「user ロールで、functionResponse を含まない」こと。
 */
function isPromptEntry(content: Content): boolean {
  return (
    content.role === 'user' &&
    !content.parts?.some((part) => part.functionResponse)
  );
}

/** Returns the unique matching prompt entry at or after `startIndex`, or -1. （`startIndex` 以降で一致するプロンプトエントリが 1 つだけあればその位置を、なければ -1 を返す。） */
// 【補足】一致が 2 つ以上ある（曖昧な）場合も -1 を返す。巻き戻し先を誤らないための安全策。
export function findApiHistoryPromptIndex(
  history: readonly Content[],
  promptId: string,
  startIndex = 0,
): number {
  let match = -1;
  for (let index = startIndex; index < history.length; index++) {
    const content = history[index]!;
    if (getApiHistoryPromptId(content) !== promptId) continue;
    // A turn cancelled between tool-loop laps pushes its continuation into
    // history stamped with the turn's own id, so two entries carry the mark.
    // Only the prompt entry starts the turn; counting the continuation would
    // turn every such cancellation into a permanent refusal.
    // ツールループの周回の合間でキャンセルされたターンは、ターン自身の id を付けた継続エントリを
    // 履歴に積むので、2 つのエントリがその印を持つことになる。ターンを始めるのはプロンプトの
    // エントリだけであり、継続エントリまで数えると、そうしたキャンセルのたびに恒久的な拒否
    // （一致が一意でないため -1）になってしまう。
    if (!isPromptEntry(content)) continue;
    if (match !== -1) return -1;
    match = index;
  }
  return match;
}

// 【補足】履歴の中で最後にプロンプト ID を持つエントリの ID を返す。末尾の
// trailingSystemNotifications 件（再開前に保存されたシステム通知）は対象外にする。
// `findLast` は配列を末尾から検索する ES2023 のメソッド。
export function getLastApiHistoryPromptId(
  history: readonly Content[],
  trailingSystemNotifications?: number,
): string | undefined {
  const prompt = history
    .slice(0, history.length - (trailingSystemNotifications ?? 0))
    .findLast((content) => {
      const id = getApiHistoryPromptId(content);
      // Callers use this as a transport turn id (Session retry/continue), so
      // it must stay a real prompt id: a record-derived key would also be
      // stamped on the continuation entry, and a duplicate resolves to -1.
      // 呼び出し側はこれを通信上のターン ID（Session の retry/continue）として使うので、本物の
      // プロンプト ID でなければならない: 記録から導出したキーは継続エントリにも付けられており、
      // 重複すると（findApiHistoryPromptIndex で）-1 に解決されてしまう。
      return id !== undefined && !id.startsWith(LEGACY_RECORD_REWIND_PREFIX);
    });
  return prompt && getApiHistoryPromptId(prompt);
}

// 【補足】ターン結果の記録が「キャンセル済み」（state === 'cancelled' かつ有効な cancelledAt）なら、
// キャンセル理由とプロンプト ID を返す。理由は、記録の所有者が確定しており（owned）かつ
// cancelReason が 'user' の場合だけ 'user'、それ以外は 'unknown'。
// `Pick<T, K>` は型 T からプロパティ K だけを取り出したユーティリティ型。
export function getTurnResultCancellation(
  result: Pick<
    TurnResultRecordPayload,
    'promptId' | 'state' | 'cancelledAt' | 'cancelReason'
  >,
  owned = true,
): { reason: 'user' | 'unknown'; promptId: string } | undefined {
  return result.state === 'cancelled' &&
    typeof result.cancelledAt === 'number' &&
    Number.isFinite(result.cancelledAt)
    ? {
        reason: owned && result.cancelReason === 'user' ? 'user' : 'unknown',
        promptId: result.promptId,
      }
    : undefined;
}

// 【補足】最後のプロンプト（ターン）がキャンセルされて終わったかを判定する。
// 処理の概要:
//   1. API 履歴から最後のプロンプト ID を得る
//   2. 記録列から、そのプロンプトを所有する記録（user 記録または turn_attempt）を後ろから探す。
//      見つからなければ、最新の所有者/結果の記録だけで判定する（owned = false）
//   3. 所有者以降の turn_result 記録（プロンプト ID か daemonPromptId が一致するもの）を集め、
//      最後のキャンセル結果を採る
//   4. 結果が 1 件だけで、かつ結果のプロンプト ID が一致するか所有者が一意なら「所有確定」として
//      理由 'user' を信頼する
//   5. 理由不明だが所有確定・一意などの厳しい条件をすべて満たすなら、確認用 ID（confirmationId =
//      結果記録の uuid）を付けて返す（呼び出し側が後で理由を確認できるように【推測】）
// 中断されたターンの継続（continue）要求時に、最後のターンがキャンセル済みかを判定するのに使われる
// （packages/cli/src/nonInteractiveCli.ts、packages/cli/src/acp-integration/session/Session.ts の
// #getTurnCancellation() など）。
export function getLastApiPromptCancellation(
  history: readonly Content[],
  records: readonly ChatRecord[],
  trailingSystemNotifications?: number,
):
  | { reason: 'user' | 'unknown'; promptId: string; confirmationId?: string }
  | undefined {
  const promptId = getLastApiHistoryPromptId(
    history,
    trailingSystemNotifications,
  );
  const isOwner = (record: ChatRecord) =>
    (record.type === 'user' && record.subtype === undefined) ||
    (record.type === 'system' && record.subtype === 'turn_attempt');
  const isResult = (record: ChatRecord) =>
    record.type === 'system' && record.subtype === 'turn_result';
  const cancellation = (record: ChatRecord | undefined, owned: boolean) => {
    if (!record || !isResult(record)) return undefined;
    const result = record.systemPayload as TurnResultRecordPayload;
    return getTurnResultCancellation(
      {
        ...result,
        promptId:
          typeof result?.promptId === 'string' && result.promptId.length > 0
            ? result.promptId
            : record.uuid,
      },
      owned && isTurnResultRecordPayload(result),
    );
  };
  const latest = records.findLast(
    (record) => isOwner(record) || isResult(record),
  );
  const owner =
    promptId &&
    records.findLast(
      (record) => isOwner(record) && record.promptId === promptId,
    );
  if (!owner) return cancellation(latest, false);
  const results = records
    .slice(records.indexOf(owner) + 1)
    .filter(
      (record) =>
        isResult(record) &&
        (record.promptId === promptId ||
          (record.promptId === undefined &&
            owner.daemonPromptId !== undefined &&
            (record.systemPayload as TurnResultRecordPayload)?.promptId ===
              owner.daemonPromptId)),
    );
  const result = results.findLast((record) => cancellation(record, false));
  if (!result)
    return results.length > 0 ? undefined : cancellation(latest, false);
  const uniqueOwner =
    records.filter(
      (record) =>
        isOwner(record) && record.daemonPromptId === owner.daemonPromptId,
    ).length === 1;
  const owned =
    results.length === 1 && (result.promptId === promptId || uniqueOwner);
  const cancelled = cancellation(result, owned);
  const payload = result.systemPayload;
  if (
    cancelled?.reason === 'unknown' &&
    owned &&
    isTurnResultRecordPayload(payload) &&
    payload.cancelReason === undefined &&
    payload.promptId === owner.daemonPromptId &&
    !records
      .slice(records.indexOf(result) + 1)
      .some((record) => cancellation(record, false)) &&
    uniqueOwner &&
    typeof result.uuid === 'string' &&
    result.uuid.length > 0 &&
    records.filter((record) => record.uuid === result.uuid).length === 1
  ) {
    return { ...cancelled, confirmationId: result.uuid };
  }
  return cancelled;
}

export interface BuildApiHistoryOptions {
  /**
   * Whether to strip thought parts from the history.
   * Thought parts are content parts that have `thought: true`.
   * Keeping thoughts ensures `reasoning_content` from reasoning models
   * (e.g. DeepSeek) is properly passed back in subsequent API calls.
   *
   * 日本語
   * 履歴から思考（thought）の part を取り除くかどうか。
   * 思考の part とは `thought: true` を持つ content part のこと。
   * 思考を残すと、推論モデル（例: DeepSeek）の `reasoning_content` が後続の API 呼び出しで
   * 正しく送り返される。
   * @default false
   */
  stripThoughtsFromHistory?: boolean;
}

// 【補足】思考の part を除いた Content を返す。すべて思考だった場合は null（エントリごと削除）。
function stripThoughtsFromContent(content: Content): Content | null {
  if (!content.parts) return content;

  const filteredParts = content.parts.filter((part) => !(part as Part).thought);
  if (filteredParts.length === 0) return null;
  return { ...content, parts: filteredParts };
}

// 【補足】Content を API 履歴用にコピーする。parts、functionCall とその args、functionResponse まで
// 1〜2 段の浅いコピーを作り、後で履歴側を書き換えても元の記録オブジェクトに影響しないようにする。
function copyContentForApiHistory(content: Content): Content {
  return {
    ...content,
    parts: content.parts?.map((part) => {
      if ('functionCall' in part && part.functionCall) {
        return {
          ...part,
          functionCall: {
            ...part.functionCall,
            args: part.functionCall.args
              ? { ...part.functionCall.args }
              : part.functionCall.args,
          },
        };
      }
      if ('functionResponse' in part && part.functionResponse) {
        return {
          ...part,
          functionResponse: { ...part.functionResponse },
        };
      }
      return { ...part };
    }),
  };
}

// 【補足】1 件の記録を履歴に追加する。
// - message が無い記録や realtime_message は無視
// - 通常のユーザープロンプトにはプロンプト ID の印を付け、フックが注入したコンテキストの受領情報を復元
// - mid_turn_user_message（ターン途中のユーザー追加メッセージ）は、直前が user エントリで、かつ
//   完了済みツール結果を含まない場合はそのエントリに part を連結する（同じロールの連続を避ける）
function appendApiHistoryRecord(
  history: Content[],
  record: ChatRecord,
  completedToolCallIds: ReadonlySet<string>,
): void {
  if (!record.message || record.subtype === 'realtime_message') return;

  const message = copyContentForApiHistory(record.message);
  if (record.type === 'user' && !record.subtype) {
    markApiHistoryPrompt(message, getRecordRewindId(record));
    const payload = record.systemPayload as UserPromptRecordPayload | undefined;
    // Only the injector records per-turn hookContext provenance, so a
    // trailing tagged part matching it is injector-owned: restore the
    // receipt the JSON transcript could not carry.
    // ターンごとの hookContext の出所を記録するのは注入処理だけなので、それと一致する末尾の
    // タグ付き part は注入処理のもの: JSON のトランスクリプトでは運べなかった受領情報を復元する。
    if (typeof payload?.hookContext === 'string' && payload.hookContext) {
      restoreUserPromptSubmitContextReceipt(message, payload.hookContext);
    }
  }
  // Session multi-agent records (`agent_mention` / `agent_message`) need no
  // branch: their `message` is the enveloped model text, pushed below as its
  // own user entry. This is the resume half of the contract; the live half is
  // `Session.pendingExternalAgentContext`, which only exists in memory, so
  // the two never double up.
  // セッションのマルチエージェント記録（`agent_mention` / `agent_message`）には分岐は不要:
  // その `message` は封筒で包まれたモデル向けテキストで、下で独立した user エントリとして積まれる。
  // これは契約の「再開時」側の半分であり、「実行中」側の半分はメモリ上にしか存在しない
  // `Session.pendingExternalAgentContext` なので、両者が二重になることはない。
  if (record.subtype === 'mid_turn_user_message') {
    const previous = history.at(-1);
    if (
      previous?.role === 'user' &&
      !previous.parts?.some(
        (part) =>
          part.functionResponse?.id !== undefined &&
          completedToolCallIds.has(part.functionResponse.id),
      )
    ) {
      previous.parts = [...(previous.parts ?? []), ...(message.parts ?? [])];
      clearApiHistoryDirectoryContext(previous);
      return;
    }
  }

  history.push(message);
}

// 【補足】指定 ID のツール呼び出しとツール結果が、履歴中にそれぞれちょうど 1 つずつあるか。
// 「完了済みツール呼び出し」として扱ってよいかの安全確認に使う。
function hasUniqueToolResult(history: Content[], toolCallId: unknown): boolean {
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return false;
  let calls = 0;
  let results = 0;
  for (const content of history) {
    for (const part of content.parts ?? []) {
      if (part.functionCall?.id === toolCallId) calls += 1;
      if (part.functionResponse?.id === toolCallId) results += 1;
    }
  }
  return calls === 1 && results === 1;
}

/**
 * Whether `record` is one the recorder stamped as a system-injected background
 * notification rather than user input — AND that is a cold copy persisted
 * before any turn ran, rather than a turn's own user entry.
 *
 * `createNotificationRecord` (chatRecordingService.ts) is the only producer of
 * `subtype: 'notification'` and it always pairs it with `provenance: 'system'`.
 * Both are required so a legacy or hand-written transcript cannot claim the
 * recovery trim on one half of the stamp, and so a real user prompt that
 * happens to LOOK like an envelope (its `provenance` is `'real_user'`) can
 * never be mistaken for one — which is exactly what shape alone cannot rule
 * out. `'cron'` is deliberately excluded: `recordCronPrompt` reuses the same
 * `provenance` but carries a user-authored prompt, and the shape predicate
 * this signal refines never trimmed those.
 *
 * `deliveredTurn` is excluded for the opposite reason: `client.ts` stamps it
 * on the user entry of a notification turn its send path admitted, so a
 * stamped-but-unanswered entry (the turn failed mid-stream before any
 * `functionCall`, leaving the bare-envelope entry as the tail) must stay
 * classifiable as the `interrupted_prompt` it is, not be trimmed like a cold
 * record the daemon persisted before the turn ran. The stamp is the only
 * reliable separator between the two — the shapes are identical and
 * `backgroundTurn` vanishes on the `channelTask` admission branch. Pre-stamp
 * transcripts simply keep the old behaviour: their delivered records are
 * unmarked, so they read as cold. The stamp marks admission rather than model
 * acceptance, so a turn one of that path's pre-send refusal gates returned on
 * is stamped too and is excluded here all the same — an accepted false
 * positive, quantified on `ChatRecord.deliveredTurn`.
 *
 * 日本語
 * `record` が、記録処理によってユーザー入力ではなく「システムが注入したバックグラウンド通知」として
 * 印を付けられたものであり、かつ、ターン自身の user エントリではなく「どのターンも実行される前に
 * 永続化されたコールドなコピー」であるかどうか。
 *
 * `subtype: 'notification'` を生成するのは `createNotificationRecord`（chatRecordingService.ts）
 * だけで、必ず `provenance: 'system'` と組にする。両方を必須にしているのは、旧形式や手書きの
 * トランスクリプトが印の片方だけで回復時の切り詰め対象を名乗れないようにするためと、たまたま
 * 封筒（envelope）のように「見える」本物のユーザープロンプト（その `provenance` は `'real_user'`）が
 * 決して取り違えられないようにするため ― これは形だけでは排除できない。`'cron'` は意図的に除外する:
 * `recordCronPrompt` は同じ `provenance` を再利用するが中身はユーザーが書いたプロンプトであり、
 * このシグナルが精緻化する元の形判定でもそれらは切り詰めていなかった。
 *
 * `deliveredTurn` は逆の理由で除外する: `client.ts` は送信経路が受け付けた通知ターンの user エントリに
 * それを付けるので、印は付いているが応答の無いエントリ（`functionCall` より前にストリーム途中で
 * ターンが失敗し、封筒だけのエントリが末尾に残った場合）は、ターン実行前にデーモンが永続化した
 * コールドな記録のように切り詰めるのではなく、本来の `interrupted_prompt` として分類できる状態を
 * 保たなければならない。両者を確実に区別できるのはこの印だけ ― 形は同一で、`backgroundTurn` は
 * `channelTask` の受け付け分岐で消えてしまう。印が導入される前のトランスクリプトは従来の動作のまま:
 * 配信済みの記録に印が無いのでコールドとして読まれる。印はモデルによる受理ではなく「受け付け」を
 * 示すので、その経路の送信前の拒否ゲートで返されたターンにも印が付き、ここでは同じく除外される ―
 * これは許容した偽陽性で、その程度は `ChatRecord.deliveredTurn` に記載されている。
 */
function isSystemNotificationRecord(record: ChatRecord): boolean {
  return (
    record.provenance === 'system' &&
    record.subtype === 'notification' &&
    record.deliveredTurn !== true
  );
}

// 【補足】記録を 1 件ずつ受け取りながら API 履歴を組み立てるアキュムレータ（蓄積器）。
// 主な状態:
// - history: 組み立て中の API 履歴
// - systemNotificationFlags: history と同じ長さの並行配列（各エントリがコールドなシステム通知由来か）
// - compressionCandidate: 直近の圧縮記録の compressedHistory（配列でなければ以降の追加を止める）
// - completedToolCallIds: 完了したと確定できるツール呼び出し ID（tool_loop_end / goal_turn_end で追加）
// - lastMaterialRecord: 直前に履歴へ反映した記録（スラッシュコマンドの取り消し判定などに使う）
export class SessionApiHistoryAccumulator {
  private history: Content[] = [];
  /**
   * Per-entry companion to {@link history}: `true` when the entry was appended
   * from a record the recorder stamped as a cold system-injected notification
   * (see {@link isSystemNotificationRecord}).
   *
   * Kept as a parallel array because the authoritative stamp lives on the
   * `ChatRecord` and cannot ride along on `Content` (that type comes from
   * `@google/genai`). Every mutation of `history` is mirrored here so the two
   * can never drift out of alignment.
   *
   * 日本語
   * {@link history} のエントリごとの付随情報: そのエントリが、記録処理がコールドなシステム注入通知
   * として印を付けた記録から追加されたものなら `true`（{@link isSystemNotificationRecord} を参照）。
   *
   * 並行配列として持つのは、信頼できる印は `ChatRecord` 上にあり、`Content`（その型は
   * `@google/genai` 由来）には載せられないため。`history` の変更はすべてここにも反映され、
   * 両者がずれることはない。
   */
  private systemNotificationFlags: boolean[] = [];
  private compressionCandidate: unknown;
  private completedToolCallIds = new Set<string>();
  private lastMaterialRecord?: ChatRecord;

  // 【補足】記録 1 件を処理する。system 記録は subtype ごとに個別処理して return し、
  // それ以外（user / assistant / tool_result など）は履歴に追加する。
  add(record: ChatRecord): void {
    // Internal calls have no model-emitted function-call partner.
    // 内部呼び出しには、モデルが出力した対になる function call が存在しない。
    if (isInternalCodeModeToolResult(record)) {
      return;
    }
    if (record.type === 'system') {
      // 【補足】権限コンテキストのスナップショット: 直近と内容が異なる場合だけ履歴に追加する。
      if (record.subtype === 'permission_context_snapshot') {
        const snapshot = record.message?.parts?.[0];
        if (
          snapshot &&
          findLatestPermissionContext([{ role: 'user', parts: [snapshot] }]) &&
          typeof snapshot.text === 'string' &&
          findLatestPermissionContext(this.history)?.text !== snapshot.text
        ) {
          const length = this.history.length;
          appendPermissionContext(this.history, { ...snapshot });
          if (this.history.length > length)
            this.systemNotificationFlags.push(false);
        }
        return;
      }
      // 【補足】自動メモリのカタログスナップショット: 正しい印が付いており、直近と内容が異なる場合だけ追加。
      if (record.subtype === 'memory_catalog_snapshot') {
        const snapshot = record.message?.parts?.[0];
        if (
          snapshot?.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true &&
          typeof snapshot.text === 'string'
        ) {
          if (
            findLatestAutoMemorySnapshot(this.history)?.text === snapshot.text
          ) {
            return;
          }
          const length = this.history.length;
          appendAutoMemorySnapshot(this.history, { ...snapshot });
          if (this.history.length > length) {
            this.systemNotificationFlags.push(false);
          }
        }
        return;
      }
      if (record.subtype === 'slash_command') {
        const payload = record.systemPayload as
          | SlashCommandRecordPayload
          | undefined;
        const previous = this.lastMaterialRecord;
        const parts = previous?.message?.parts;
        // ACP records local command input as user and its output as a system
        // result. Neither belongs in model history. TUI invocations fence off
        // earlier input, including custom commands submitted to the model.
        // ACP はローカルコマンドの入力を user として、その出力を system の結果として記録する。
        // どちらもモデル履歴には属さない。TUI からの呼び出しは、モデルに送られたカスタムコマンドを
        // 含め、それ以前の入力を区切る（以降の判定対象にしない）。
        // 【補足】条件: 結果フェーズで、モデルに送られておらず、出力がすべて assistant 項目で、
        // 直前の記録がそのコマンド文字列そのものだけの user 記録なら、その user エントリを履歴から取り除く。
        if (
          payload?.phase === 'result' &&
          payload.sentToModel !== true &&
          Array.isArray(payload.outputHistoryItems) &&
          payload.outputHistoryItems.length > 0 &&
          payload.outputHistoryItems.every(
            (item) => item?.['type'] === 'assistant',
          ) &&
          previous?.type === 'user' &&
          previous.subtype === undefined &&
          previous.message?.role === 'user' &&
          parts?.length === 1 &&
          typeof parts[0].text === 'string' &&
          Object.keys(parts[0]).length === 1 &&
          parts[0].text === payload.rawCommand
        ) {
          this.history.pop();
          this.systemNotificationFlags.pop();
        }
        if (previous?.type === 'user') this.lastMaterialRecord = undefined;
        return;
      }
      // 【補足】ゴール（goal）機能のターン終了: 直前のツール結果と goalContext（goalId/revision/turnId）が
      // 一致し、そのツール呼び出しが履歴で一意なら、完了済みツール呼び出しとして登録する。
      if (record.subtype === 'goal_turn_end') {
        const payload = record.systemPayload as
          | GoalTurnEndRecordPayload
          | undefined;
        const previous = this.lastMaterialRecord;
        const permit = record.goalContext;
        if (
          previous?.type === 'tool_result' &&
          typeof permit?.goalId === 'string' &&
          permit.goalId.length > 0 &&
          typeof permit.turnId === 'string' &&
          permit.turnId.length > 0 &&
          Number.isInteger(permit.revision) &&
          previous.goalContext?.goalId === permit.goalId &&
          previous.goalContext.revision === permit.revision &&
          previous.goalContext.turnId === permit.turnId &&
          previous.message?.parts?.some(
            (part) => part.functionResponse?.id === payload?.toolCallId,
          ) &&
          hasUniqueToolResult(this.history, payload?.toolCallId)
        ) {
          this.completedToolCallIds.add(payload!.toolCallId);
        }
        return;
      }
      // 【補足】圧縮記録: それまでの履歴を圧縮後の履歴（compressedHistory）で丸ごと置き換え、
      // プロンプト ID やディレクトリコンテキストの印を付け直す。その他の system 記録は無視する。
      if (!isApiHistoryCompressionCandidate(record)) return;
      const payload = record.systemPayload as ChatCompressionRecordPayload;
      this.compressionCandidate = payload.compressedHistory;
      const directoryContextIndices = new Set(
        Array.isArray(payload.directoryContextIndices)
          ? payload.directoryContextIndices
          : [],
      );
      this.history = Array.isArray(payload.compressedHistory)
        ? payload.compressedHistory.map((content, index) => {
            const copy = copyContentForApiHistory(content);
            markApiHistoryPrompt(copy, payload.promptIds?.[index]);
            if (directoryContextIndices.has(index)) {
              markApiHistoryDirectoryContext(copy);
            }
            return copy;
          })
        : [];
      markCompressedHistory(this.history, payload.contextPrefixLength);
      // Compressed history is raw `Content[]` with no source record behind it,
      // so no entry can claim the authoritative notification stamp.
      // 圧縮後の履歴は元の記録を持たない生の `Content[]` なので、どのエントリも信頼できる通知の印を
      // 名乗ることはできない。
      this.systemNotificationFlags = this.history.map(() => false);
      this.completedToolCallIds = new Set(
        Array.isArray(payload.completedToolCallIds)
          ? payload.completedToolCallIds.filter((toolCallId) =>
              hasUniqueToolResult(this.history, toolCallId),
            )
          : [],
      );
      this.lastMaterialRecord = undefined;
      return;
    }

    // 【補足】直近の圧縮記録の compressedHistory が配列でない（不正な）場合は、以降の記録を追加しない。
    if (
      this.compressionCandidate !== undefined &&
      !Array.isArray(this.compressionCandidate)
    ) {
      return;
    }
    if (!record.message || record.subtype === 'realtime_message') return;
    // 【補足】同じ ID の呼び出し/結果が再び現れたら「完了済み」の確定を取り消す（一意性が崩れるため）。
    for (const part of record.message.parts ?? []) {
      if (part.functionCall?.id) {
        this.completedToolCallIds.delete(part.functionCall.id);
      }
      if (part.functionResponse?.id) {
        this.completedToolCallIds.delete(part.functionResponse.id);
      }
    }
    const lengthBeforeAppend = this.history.length;
    appendApiHistoryRecord(this.history, record, this.completedToolCallIds);
    if (record.type === 'tool_result' && record.subtype === 'tool_loop_end') {
      const callId = record.toolCallResult?.callId;
      if (
        callId &&
        record.message.parts?.some(
          (part) => part.functionResponse?.id === callId,
        ) &&
        hasUniqueToolResult(this.history, callId)
      ) {
        this.completedToolCallIds.add(callId);
      }
    }
    // A `mid_turn_user_message` merges into the previous entry instead of
    // pushing; only a real append gets a flag, so the two arrays stay aligned.
    // `mid_turn_user_message` は追加せず直前のエントリに統合されるので、実際に追加された場合だけ
    // フラグを積む。これで 2 つの配列の位置が揃ったままになる。
    if (this.history.length > lengthBeforeAppend) {
      this.systemNotificationFlags.push(isSystemNotificationRecord(record));
    }
    this.lastMaterialRecord = record;
  }

  getCompletedToolCallIds(): string[] {
    return [...this.completedToolCallIds];
  }

  // 【補足】組み立てた API 履歴だけを返す簡易版。
  finish(options: BuildApiHistoryOptions = {}): Content[] {
    return this.finishSession(options).apiHistory;
  }

  /**
   * The same projection as {@link finish}, plus how many TRAILING entries of
   * the returned history came from records the recorder stamped as cold
   * system-injected background notifications, persisted before any turn ran.
   *
   * This is the authoritative provenance signal that `Content` cannot carry
   * (its type comes from `@google/genai`). Session recovery uses it to tell a
   * real user prompt that happens to look like a `<task-notification>`
   * envelope from a cold notification record — the two are identical by shape,
   * and only the record's own stamp separates them. A notification entry the
   * send path stamped as a turn's own user entry (`deliveredTurn` on the
   * source record) is not counted: left unanswered it is treated as an
   * interrupted prompt, not a cold record, so it must stay classifiable. A
   * trailing COUNT rather than a full index set is all a consumer needs,
   * because the only question ever asked is how far back from the end the
   * cold-notification run reaches.
   *
   * The count is derived here, alongside the entries, so it survives
   * `stripThoughtsFromHistory` dropping entries: the flags are filtered in
   * lockstep with the history they describe.
   *
   * 日本語
   * {@link finish} と同じ射影に加えて、返す履歴の「末尾」のエントリのうち、記録処理が
   * コールドなシステム注入のバックグラウンド通知（どのターンも実行される前に永続化されたもの）として
   * 印を付けた記録に由来するものが何件続くかを返す。
   *
   * これは `Content`（その型は `@google/genai` 由来）には載せられない、信頼できる出所のシグナルである。
   * セッション回復はこれを使って、たまたま `<task-notification>` の封筒のように見える本物の
   * ユーザープロンプトと、コールドな通知記録とを見分ける ― 両者は形の上では同一で、区別できるのは
   * 記録自身の印だけ。送信経路がターン自身の user エントリとして印を付けた通知エントリ（元の記録の
   * `deliveredTurn`）は数えない: 応答が無いまま残った場合、それはコールドな記録ではなく中断された
   * プロンプトとして扱われるので、そう分類できる状態を保たなければならない。完全な位置の集合ではなく
   * 末尾の「件数」だけで十分なのは、利用側が問うのは常に「コールドな通知の連続が末尾から
   * どこまで遡るか」だけだから。
   *
   * 件数はエントリと一緒にここで導出するので、`stripThoughtsFromHistory` がエントリを落としても
   * 正しく保たれる: フラグは対象の履歴と歩調を合わせてフィルタされる。
   *
   * 【補足】【推測】compressionCandidate が配列以外の truthy 値の場合、下の分岐は
   * それを Content[] として .map() を呼ぶが、配列でなければ実行時に TypeError になると思われる。
   */
  finishSession(options: BuildApiHistoryOptions = {}): {
    apiHistory: Content[];
    trailingSystemNotifications: number;
  } {
    if (
      this.compressionCandidate !== undefined &&
      !Array.isArray(this.compressionCandidate)
    ) {
      return {
        apiHistory: (this.compressionCandidate as Content[]).map(
          copyContentForApiHistory,
        ),
        trailingSystemNotifications: 0,
      };
    }
    let apiHistory = this.history;
    let flags = this.systemNotificationFlags;
    if (options.stripThoughtsFromHistory) {
      const keptHistory: Content[] = [];
      const keptFlags: boolean[] = [];
      for (let i = 0; i < apiHistory.length; i++) {
        const stripped = stripThoughtsFromContent(apiHistory[i]!);
        if (stripped === null) continue;
        keptHistory.push(stripped);
        keptFlags.push(flags[i] === true);
      }
      apiHistory = keptHistory;
      flags = keptFlags;
    }
    let trailingSystemNotifications = 0;
    for (let i = flags.length - 1; i >= 0 && flags[i]; i--) {
      trailingSystemNotifications++;
    }
    return { apiHistory, trailingSystemNotifications };
  }
}

// 【補足】圧縮後の履歴（compressedHistory）を持つ chat_compression の system 記録かどうか。
export function isApiHistoryCompressionCandidate(record: ChatRecord): boolean {
  if (record.type !== 'system' || record.subtype !== 'chat_compression') {
    return false;
  }
  const payload = record.systemPayload as
    | ChatCompressionRecordPayload
    | undefined;
  return Boolean(payload?.compressedHistory);
}

// 【補足】会話記録全体から API 履歴だけを組み立てる簡易版。
export function buildApiHistoryFromConversation(
  conversation: { messages: readonly ChatRecord[] },
  options: BuildApiHistoryOptions = {},
): Content[] {
  return buildSessionHistoryFromConversation(conversation, options).apiHistory;
}

// 【補足】会話記録全体をアキュムレータに流し込み、API 履歴・完了済みツール呼び出し ID
// （最終履歴で一意なものだけ）・末尾のシステム通知件数をまとめて返す。セッション再開の主要な入口。
// `...(cond ? { x } : {})` は条件付きでプロパティを追加するスプレッドの慣用句（空なら付けない）。
export function buildSessionHistoryFromConversation(
  conversation: { messages: readonly ChatRecord[] },
  options: BuildApiHistoryOptions = {},
): {
  apiHistory: Content[];
  completedToolCallIds?: string[];
  trailingSystemNotifications: number;
} {
  const accumulator = new SessionApiHistoryAccumulator();
  for (const record of conversation.messages) accumulator.add(record);
  const { apiHistory, trailingSystemNotifications } =
    accumulator.finishSession(options);
  const completedToolCallIds = accumulator
    .getCompletedToolCallIds()
    .filter((toolCallId) => hasUniqueToolResult(apiHistory, toolCallId));
  return {
    apiHistory,
    ...(completedToolCallIds.length > 0 ? { completedToolCallIds } : {}),
    // Always present, including as 0: unlike `completedToolCallIds`, zero is
    // not the absence of information. It is the recorder affirmatively saying
    // the tail is NOT a system notification, which is precisely what stops an
    // envelope-shaped real prompt from being trimmed. Omitting it would drop
    // the consumer back to shape-only guessing.
    // 0 の場合も含めて常に含める: `completedToolCallIds` と違い、0 は「情報が無い」ことではない。
    // 末尾はシステム通知「ではない」と記録処理が積極的に述べているのであり、それこそが封筒の形をした
    // 本物のプロンプトが切り詰められるのを防ぐ。省略すると、利用側は形だけで推測する方式に戻ってしまう。
    trailingSystemNotifications,
  };
}

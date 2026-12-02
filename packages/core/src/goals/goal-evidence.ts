/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { goalToolResultProvenance } from './goal-tool-result-provenance.js';
import type {
  GoalEvidenceProofKind,
  GoalRecord,
  GoalTurnPermit,
} from './goal-protocol.js';
import { projectUserTranscriptForDisplay } from '../utils/transcript-records.js';

/**
 * How much of one record the verifier window keeps. A tool result opens with
 * the command and ends with its summary line ("Tests 412 passed"), and a user
 * message ends with the decision, so the cut is taken out of the middle,
 * marked, and the tail gets the larger share.
 *
 * 日本語
 * 検証者のウィンドウに残す1件のレコードの量です。ツール結果は先頭にコマンド、末尾に「Tests 412 passed」などの結果要約があり、ユーザーメッセージは末尾に決定を含みます。そのため中ほどを省いて印を付け、末尾に多めの容量を割り当てます。
 */
const VERIFIER_EVIDENCE_CONTENT_BYTE_LIMIT = 8_000;
const VERIFIER_EVIDENCE_HEAD_BYTES = 3_000;
const VERIFIER_EVIDENCE_MIDDLE_TRUNCATION_MARKER =
  '\n\u2026[middle truncated]\n';
/**
 * The least room the verifier request must have left for evidence: one
 * record at the content limit with every byte doubled by JSON escaping,
 * plus its keys and ids. Under this the window holds a stub or nothing, the
 * verifier can only reject, and the model can only propose again; what has
 * to shrink is the objective, so the runtime says that instead.
 *
 * 日本語
 * 検証リクエストで証拠に残す必要がある最小容量です。本文が上限に達した1件について、すべてのバイトが JSON のエスケープで2倍になった分と、キーや ID の分を見込みます。これより小さいと、ウィンドウは断片しか含まないか空になります。検証者は拒否しかできず、モデルは同じように再提案するだけなので、ランタイムは目的を短くする必要があると伝えます。
 */
export const VERIFIER_EVIDENCE_WINDOW_MIN_BYTES =
  VERIFIER_EVIDENCE_CONTENT_BYTE_LIMIT * 2 + 512;
export type GoalEvidenceProvenance =
  | 'real_user'
  | 'assistant_output'
  | 'tool_result'
  | 'execution_output'
  | 'goal_checkpoint';

type GoalRecordProvenance =
  | GoalEvidenceProvenance
  | 'goal_control'
  | 'goal_runtime'
  | 'system'
  // Session multi-agent records (agent_mention/agent_message) share the
  // transcript; they carry no Goal context and are never evidence.
  //
  // 日本語
  // セッションのマルチエージェント用レコード（agent_mention と agent_message）は、
  // トランスクリプトを共用します。ゴールの文脈を持たず、証拠にはなりません。
  | 'external_agent'
  // A Mod's own prompt is not the person's words, so it is never evidence.
  //
  // 日本語
  // Mod 自体のプロンプトはユーザー本人の言葉ではないため、証拠にはなりません。
  | 'mod_prompt';

export interface GoalEvidenceRecord {
  uuid: string;
  type: 'user' | 'assistant' | 'tool_result' | 'system';
  subtype?: string;
  provenance?: GoalRecordProvenance;
  goalContext?: unknown;
  message?: { parts?: Part[] };
  systemPayload?: unknown;
}

export type { GoalEvidenceProofKind } from './goal-protocol.js';

/** One transcript record as the terminal verifier receives it. （終端判定を行う検証者が受け取る、トランスクリプトのレコード1件です。） */
export interface GoalVerifierEvidenceRecord {
  uuid: string;
  provenance: GoalEvidenceProvenance;
  turnId: string;
  proofKind: GoalEvidenceProofKind;
  content: string;
}

/**
 * The evidence a terminal proposal is judged from: the tail of the Goal's
 * transcript. Every record after the evidence cursor that belongs to this
 * Goal revision and carries a coherent provenance is a candidate, and
 * candidates are taken newest first until the next one no longer fits the
 * bytes the verifier request has left. There is no quota per turn or per
 * provenance and nothing is reserved: a small closing turn lets the window
 * reach into earlier turns on its own, and a long one fills it with what
 * was done last, which is where a completion's checks are run.
 *
 * 日本語
 * 終端への遷移の提案を判定するための証拠で、ゴールのトランスクリプトの末尾部分です。証拠カーソルより後で、このゴールのリビジョンに属し、出所が矛盾していない各レコードを候補にします。検証リクエストの残りバイト数に次のレコードが収まらなくなるまで、新しい順に採用します。ターンや出所ごとの割り当てはなく、容量をあらかじめ取り置きしません。最後のターンが短ければ自然に以前のターンまで含まれます。長ければ、完了の確認を実行した最後の作業がウィンドウを埋めます。
 */
export interface GoalVerifierEvidenceWindow {
  /** Newest record first. （新しいレコードから順に並びます。） */
  evidence: GoalVerifierEvidenceRecord[];
  /** The Goal turns the records present belong to, oldest first. （含まれるレコードが属するゴールのターンを、古い順に並べます。） */
  turnIds: string[];
  /**
   * Older candidates the byte budget left out. They are counted without
   * being rendered, so one with nothing visible in it is counted too.
   *
   * 日本語
   * バイト予算の制限で省略した古い候補です。描画せずに数えるため、表示できる内容のないレコードも数えます。
   */
  omitted: number;
}

export interface BuildGoalVerifierEvidenceWindowOptions {
  /**
   * Serialized bytes the verifier request has left for evidence once its
   * envelope (objective, proposal, policy) is counted.
   *
   * 日本語
   * 目的、提案、ポリシーを含む外側の構造を差し引いて、検証リクエストが証拠に使えるシリアライズ後のバイト数です。
   */
  budgetBytes: number;
}

export interface GoalEvidenceContext {
  records: readonly GoalEvidenceRecord[];
  goal: GoalRecord;
  permit: GoalTurnPermit;
}

export type EvidenceSourceUnavailableCode =
  | 'cursor_unset'
  | 'cursor_not_found'
  | 'duplicate_record_uuid'
  | 'permit_goal_mismatch'
  | 'malformed_turn_context'
  | 'turn_reentry'
  | 'current_turn_not_tail';

export class EvidenceSourceUnavailableError extends Error {
  constructor(
    readonly code: EvidenceSourceUnavailableCode,
    message: string,
  ) {
    super(message);
    this.name = 'EvidenceSourceUnavailableError';
  }
}

interface ParsedGoalContext {
  goalId: string;
  revision: number;
  turnId: string;
}

/**
 * Builds the evidence window a terminal proposal is verified against.
 *
 * Throws {@link EvidenceSourceUnavailableError} when the window cannot be
 * anchored: a permit that does not match the Goal revision, or an evidence
 * cursor that is unset, missing from the chain, or in a chain that repeats a
 * record uuid. A Goal that has recorded nothing yet is not an error: its
 * window is empty, and the verifier answers that with a rejection the model
 * can act on.
 *
 * 日本語
 * 終端への遷移の提案を検証する際に使う証拠ウィンドウを組み立てます。
 * ウィンドウの起点を確定できない場合は {@link EvidenceSourceUnavailableError} を送出します。実行許可がゴールのリビジョンに一致しない、証拠カーソルが未設定またはチェーンにない、同じレコードの UUID がチェーン内に繰り返し現れる場合です。何も記録していないゴールはエラーにしません。ウィンドウを空にし、検証者はモデルが対応できる理由を付けて拒否します。
 */
export function buildGoalVerifierEvidenceWindow(
  input: GoalEvidenceContext,
  options: BuildGoalVerifierEvidenceWindowOptions,
): GoalVerifierEvidenceWindow {
  assertPermitMatchesGoal(input);
  const { cursorIndex, executionOutputCallIdsByTurn } =
    locateEvidenceCursor(input);
  const evidence: GoalVerifierEvidenceRecord[] = [];
  const seenTurnIds = new Set<string>();
  let remaining = options.budgetBytes;
  let full = false;
  let omitted = 0;
  for (let index = input.records.length - 1; index > cursorIndex; index -= 1) {
    const record = input.records[index]!;
    const provenance = coherentEvidenceProvenance(record);
    if (!provenance) continue;
    const context = parseGoalContext(record.goalContext);
    if (
      !context ||
      context.goalId !== input.goal.goalId ||
      context.revision !== input.goal.revision
    ) {
      continue;
    }
    if (full) {
      // Counted, not rendered: a long session holds thousands of tool
      // results behind the window, and none of them is going to be sent.
      //
      // 日本語
      // 送信する内容は描画せず、件数だけを数えます。長いセッションではウィンドウより前に
      // 数千件のツール結果があり、そこから送信するレコードはありません。
      omitted += 1;
      continue;
    }
    const content = evidenceContent(record, provenance);
    if (!content) continue;
    const entry: GoalVerifierEvidenceRecord = {
      uuid: record.uuid,
      provenance,
      turnId: context.turnId,
      proofKind: proofKindOf(
        record,
        provenance,
        executionOutputCallIdsByTurn.get(context.turnId),
      ),
      content: capVerifierEvidenceContent(content),
    };
    // The comma that separates records in the request array counts too, and
    // so does the entry a turn not seen yet adds to the request's turn list.
    //
    // 日本語
    // リクエスト配列のレコードを区切るカンマも数えます。
    // 初めて出現したターンがリクエストのターン一覧に加える項目も数えます。
    const bytes =
      Buffer.byteLength(JSON.stringify(entry), 'utf8') +
      1 +
      (seenTurnIds.has(context.turnId)
        ? 0
        : Buffer.byteLength(JSON.stringify(context.turnId), 'utf8') + 1);
    if (bytes > remaining) {
      // The window is a contiguous tail: once a record does not fit,
      // everything older is left out with it, so `omitted` always means
      // "older than every record present".
      //
      // 日本語
      // ウィンドウは末尾から連続する区間です。レコードが1件でも収まらなくなったら、
      // それより古いすべてのレコードも省略し、`omitted` を常に
      // 「表示されたすべてのレコードより古い」という意味に保ちます。
      full = true;
      omitted += 1;
      continue;
    }
    remaining -= bytes;
    seenTurnIds.add(context.turnId);
    evidence.push(entry);
  }
  // Sets iterate in insertion order, which here is newest turn first.
  //
  // 日本語
  // Set は挿入順で走査するため、ここでは新しいターンから順に並びます。
  return { evidence, turnIds: [...seenTurnIds].reverse(), omitted };
}

function assertPermitMatchesGoal(input: GoalEvidenceContext): void {
  if (
    input.permit.goalId !== input.goal.goalId ||
    input.permit.revision !== input.goal.revision ||
    !isNonEmptyString(input.permit.turnId)
  ) {
    throw new EvidenceSourceUnavailableError(
      'permit_goal_mismatch',
      'The current Goal permit does not match the Goal evidence revision.',
    );
  }
}

/**
 * The Goal's evidence cursor in the active transcript chain, with the index
 * of every record: a chain that repeats a record uuid cannot be anchored.
 *
 * 日本語
 * 有効なトランスクリプトのチェーンにある、ゴールの証拠カーソルと全レコードの位置です。レコードの UUID が重複するチェーンでは起点を確定できません。
 */
function locateEvidenceCursor(input: GoalEvidenceContext): {
  cursorIndex: number;
  executionOutputCallIdsByTurn: Map<string, Set<string>>;
} {
  const cursorId = input.goal.evidenceCursor.recordId;
  if (cursorId === null) {
    throw new EvidenceSourceUnavailableError(
      'cursor_unset',
      'The Goal evidence cursor is not available.',
    );
  }
  const indexByUuid = new Map<string, number>();
  const executionOutputCallIdsByTurn = new Map<string, Set<string>>();
  for (let index = 0; index < input.records.length; index += 1) {
    const uuid = input.records[index]!.uuid;
    if (indexByUuid.has(uuid)) {
      throw new EvidenceSourceUnavailableError(
        'duplicate_record_uuid',
        `The active transcript chain contains duplicate record UUID ${uuid}.`,
      );
    }
    indexByUuid.set(uuid, index);
    const record = input.records[index]!;
    if (record.type !== 'assistant' || record.subtype !== undefined) continue;
    const context = parseGoalContext(record.goalContext);
    if (
      !context ||
      context.goalId !== input.goal.goalId ||
      context.revision !== input.goal.revision
    )
      continue;
    for (const part of record.message?.parts ?? []) {
      const call = part.functionCall;
      if (
        !call?.id ||
        !call.name ||
        goalToolResultProvenance({
          name: call.name,
          args: call.args,
          goalContext: context,
        })?.provenance !== 'execution_output'
      )
        continue;
      const calls =
        executionOutputCallIdsByTurn.get(context.turnId) ?? new Set<string>();
      calls.add(call.id);
      executionOutputCallIdsByTurn.set(context.turnId, calls);
    }
  }
  const cursorIndex = indexByUuid.get(cursorId);
  if (cursorIndex === undefined) {
    throw new EvidenceSourceUnavailableError(
      'cursor_not_found',
      `The Goal evidence cursor ${cursorId} is not in the active transcript chain.`,
    );
  }
  return { cursorIndex, executionOutputCallIdsByTurn };
}

function coherentEvidenceProvenance(
  record: GoalEvidenceRecord,
): GoalEvidenceProvenance | undefined {
  if (record.type === 'system') return undefined;
  // Never the person's words, though its record has a typed prompt's shape.
  //
  // 日本語
  // レコードの形がユーザー入力に見えても、ユーザー本人の言葉として扱いません。
  if (record.provenance === 'mod_prompt') return undefined;
  const provenance = record.provenance ?? legacySafeProvenance(record);
  if (provenance === 'real_user') {
    return record.type === 'user' &&
      (record.subtype === undefined ||
        record.subtype === 'mid_turn_user_message')
      ? provenance
      : undefined;
  }
  if (provenance === 'assistant_output') {
    return record.type === 'assistant' && record.subtype === undefined
      ? provenance
      : undefined;
  }
  if (provenance === 'tool_result' || provenance === 'execution_output') {
    return record.type === 'tool_result' &&
      (record.subtype === undefined ||
        record.subtype === 'code_mode_tool_result')
      ? provenance
      : undefined;
  }
  return undefined;
}

function legacySafeProvenance(
  record: GoalEvidenceRecord,
): GoalEvidenceProvenance | undefined {
  if (
    record.type === 'user' &&
    (record.subtype === undefined || record.subtype === 'mid_turn_user_message')
  ) {
    return 'real_user';
  }
  if (record.type === 'assistant' && record.subtype === undefined) {
    return 'assistant_output';
  }
  if (record.type === 'tool_result' && record.subtype === undefined) {
    return 'tool_result';
  }
  return undefined;
}

/**
 * Cut `value` to at most `limit` UTF-8 bytes without splitting a code point.
 *
 * 日本語
 * コードポイントを分割せずに、`value` を UTF-8 の最大 `limit` バイトに切り詰めます。
 */
export function capPreviewBytes(value: string, limit: number): string {
  if (Buffer.byteLength(value, 'utf8') <= limit) {
    return value;
  }
  let byteLength = 0;
  let cutoff = 0;
  for (const codePoint of value) {
    const codePointBytes = Buffer.byteLength(codePoint, 'utf8');
    if (byteLength + codePointBytes > limit) break;
    byteLength += codePointBytes;
    cutoff += codePoint.length;
  }
  return value.slice(0, cutoff);
}

/**
 * Keeps the first {@link VERIFIER_EVIDENCE_HEAD_BYTES} and the last of the
 * remaining budget of a record, with a marker where the middle was.
 *
 * 日本語
 * レコードの先頭 {@link VERIFIER_EVIDENCE_HEAD_BYTES} バイトと、残りの予算で収まる末尾部分を残します。取り除いた中ほどには印を入れます。
 */
function capVerifierEvidenceContent(content: string): string {
  if (
    Buffer.byteLength(content, 'utf8') <= VERIFIER_EVIDENCE_CONTENT_BYTE_LIMIT
  ) {
    return content;
  }
  const tailBudget =
    VERIFIER_EVIDENCE_CONTENT_BYTE_LIMIT -
    VERIFIER_EVIDENCE_HEAD_BYTES -
    Buffer.byteLength(VERIFIER_EVIDENCE_MIDDLE_TRUNCATION_MARKER, 'utf8');
  return `${capPreviewBytes(content, VERIFIER_EVIDENCE_HEAD_BYTES)}${VERIFIER_EVIDENCE_MIDDLE_TRUNCATION_MARKER}${takeTrailingBytes(content, tailBudget)}`;
}

/**
 * The longest suffix of `value` within `budget` UTF-8 bytes, on a code point
 * boundary. Walks back from the end one UTF-16 unit at a time, so the cost
 * is the budget, not the size of a pasted log.
 *
 * 日本語
 * `value` の末尾から UTF-8 で `budget` バイト以内に収まる最長の文字列です。コードポイントの境界を守ります。末尾から UTF-16 コード単位を1つずつさかのぼるので、処理量を決めるのは貼り付けたログの長さではなく予算です。
 */
function takeTrailingBytes(value: string, budget: number): string {
  let byteLength = 0;
  let start = value.length;
  while (start > 0) {
    let next = start - 1;
    const unit = value.charCodeAt(next);
    if (unit >= 0xdc00 && unit <= 0xdfff && next > 0) {
      const lead = value.charCodeAt(next - 1);
      if (lead >= 0xd800 && lead <= 0xdbff) next -= 1;
    }
    const codePointBytes = Buffer.byteLength(value.slice(next, start), 'utf8');
    if (byteLength + codePointBytes > budget) break;
    byteLength += codePointBytes;
    start = next;
  }
  return value.slice(start);
}

function evidenceContent(
  record: GoalEvidenceRecord,
  provenance: GoalEvidenceProvenance,
): string {
  const projection =
    provenance === 'real_user'
      ? projectUserTranscriptForDisplay(record)
      : undefined;
  if (projection?.displayText !== undefined) {
    return projection.displayText.trim();
  }
  const content: string[] = [];
  const parts = projection?.parts ?? record.message?.parts ?? [];
  for (const part of parts) {
    if (part.thought !== true && typeof part.text === 'string') {
      content.push(part.text);
    }
    if (
      (provenance === 'tool_result' || provenance === 'execution_output') &&
      part.functionResponse
    ) {
      const rendered = renderToolResponse(part.functionResponse);
      if (rendered) content.push(rendered);
    }
  }
  return content.join('\n').trim();
}

function renderToolResponse(functionResponse: {
  name?: string;
  response?: unknown;
}): string {
  if (functionResponse.response === undefined) return '';
  try {
    return JSON.stringify({
      ...(functionResponse.name === undefined
        ? {}
        : { name: functionResponse.name }),
      response: functionResponse.response,
    });
  } catch {
    return '';
  }
}

function proofKindOf(
  record: GoalEvidenceRecord,
  provenance: GoalEvidenceProvenance,
  executionOutputCallIds: ReadonlySet<string> | undefined,
): GoalEvidenceProofKind {
  if (provenance === 'real_user') return 'user_input';
  if (provenance === 'assistant_output') return 'delivered_output';
  if (
    provenance === 'execution_output' ||
    // Older transcripts have no script/wrapper-specific provenance stamp.
    //
    // 日本語
    // 古いトランスクリプトには、スクリプトやラッパー専用の出所を示す印がありません。
    record.message?.parts?.some(
      (part) =>
        (part.functionResponse?.name !== undefined &&
          goalToolResultProvenance({
            name: part.functionResponse.name,
            goalContext: parseGoalContext(record.goalContext),
          })?.provenance === 'execution_output') ||
        (part.functionResponse?.id !== undefined &&
          executionOutputCallIds?.has(part.functionResponse.id)),
    )
  ) {
    return 'execution_output';
  }
  return 'external_fact';
}

function parseGoalContext(value: unknown): ParsedGoalContext | undefined {
  if (!isRecord(value)) return undefined;
  if (
    !hasOnlyKeys(value, ['goalId', 'revision', 'turnId']) ||
    !isNonEmptyString(value['goalId']) ||
    typeof value['revision'] !== 'number' ||
    !Number.isInteger(value['revision']) ||
    value['revision'] < 1 ||
    !isNonEmptyString(value['turnId'])
  ) {
    return undefined;
  }
  return {
    goalId: value['goalId'],
    revision: value['revision'],
    turnId: value['turnId'],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

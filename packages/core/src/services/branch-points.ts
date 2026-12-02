/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import type { ChatRecord } from './chatRecordingService.js';
import { isInternalCodeModeToolResult } from '../utils/transcript-records.js';

// 【補足】このファイルの役割: セッション記録（トランスクリプト JSONL の ChatRecord 列）の中で「分岐点（branch point）」
// ＝そこから会話をフォーク（分岐・複製）してよい安全な位置を判定する。
// 分岐点は「ターンが完全に終わった」位置でなければならない: そのターン内で発行したツール呼び出し（functionCall）が
// すべて結果（functionResponse）で閉じており、最後のツール結果の後に可視テキストを持つアシスタント応答がちょうど 1 つある。
// 流れ:
// 1. 記録側: packages/core/src/services/chatRecordingService.ts がターン完了時に
//    resolveCompletedTurnBranchCandidateFromRecords() で判定し、条件を満たせば subtype='branch_checkpoint' の
//    system レコード（payload: 開始位置とアシスタントレコードの uuid）を追記する。未完了のツール呼び出しは
//    collectPendingBranchToolCalls / updatePendingBranchToolCalls で逐次追跡する。
// 2. 読み取り側: packages/core/src/services/sessionService.ts（フォーク時の検証）、session-transcript-reader.ts、
//    ACP の Session.ts などが resolveBranchPoints() でチェックポイントを再検証し、有効な分岐点だけを採用する。
//    ファイルの改ざん・破損・クラッシュ後の不整合があっても、記録時と同じ規則で再計算して一致したものだけを信用する。

// 【補足】Pick<T, K> は T から K のプロパティだけを取り出した型を作るユーティリティ型。判定に必要な項目だけに依存させている。

export type BranchPointRecord = Pick<
  ChatRecord,
  'uuid' | 'parentUuid' | 'type' | 'subtype' | 'message' | 'systemPayload'
>;

// 【補足】branch_checkpoint レコードの systemPayload（バージョン 1）。
// startExclusiveRecordUuid: ターンの直前のレコード（このレコードは含まない）。null はトランスクリプトの先頭から。
// assistantRecordUuid: そのターンの最終的なアシスタント応答レコード。
export interface BranchCheckpointRecordPayloadV1 {
  v: 1;
  startExclusiveRecordUuid: string | null;
  assistantRecordUuid: string;
}

// 【補足】分岐点の候補（開始位置（排他）〜終了位置（包含）の区間と、最終アシスタント応答）。
// BranchPoint はそれに、裏付けとなるチェックポイントレコードの uuid を加えたもの。
interface BranchCandidate {
  startExclusiveRecordUuid: string | null;
  endInclusiveRecordUuid: string;
  assistantRecordUuid: string;
}

export interface BranchPoint extends BranchCandidate {
  checkpointUuid: string;
}

// 【補足】ツール呼び出しの識別情報。id があれば id で、無ければ name で呼び出しと結果を対応付ける。
export interface BranchToolCallIdentity {
  id?: string;
  name?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// 【補足】レコードのメッセージパートを取り出す。Code Mode の内部ツール結果は判定対象外なので空配列を返す。
function parts(record: BranchPointRecord): readonly Part[] {
  if (isInternalCodeModeToolResult(record)) return [];
  // Transcript JSONL can contain null part elements; validation only checks
  // that parts is an array, so skip non-object entries before dereferencing.
  // トランスクリプト JSONL には null のパート要素が含まれ得る。検証は parts が配列であることしか確認しないので、
  // 参照する前にオブジェクトでない要素を読み飛ばす。
  return ((record.message?.parts ?? []) as unknown[]).filter(
    (part): part is Part => part !== null && typeof part === 'object',
  );
}

// 【補足】レコード中のツール呼び出し（functionCall）／ツール結果（functionResponse）の識別情報を列挙する。
// flatMap で「該当しなければ []、該当すれば [要素]」を返すことで、filter と map を一度に行っている。
function functionCalls(record: BranchPointRecord): BranchToolCallIdentity[] {
  return parts(record).flatMap((part) => {
    const call = part.functionCall;
    if (!call) return [];
    return [
      {
        ...(nonEmptyString(call.id) ? { id: call.id } : {}),
        ...(nonEmptyString(call.name) ? { name: call.name } : {}),
      },
    ];
  });
}

function functionResponses(
  record: BranchPointRecord,
): BranchToolCallIdentity[] {
  return parts(record).flatMap((part) => {
    const response = part.functionResponse;
    if (!response) return [];
    return [
      {
        ...(nonEmptyString(response.id) ? { id: response.id } : {}),
        ...(nonEmptyString(response.name) ? { name: response.name } : {}),
      },
    ];
  });
}

// 【補足】思考（thought）パートを除き、空白以外の文字を含むテキストパートがあるか。
function hasVisibleText(record: BranchPointRecord): boolean {
  return parts(record).some(
    (part) =>
      part.thought !== true &&
      typeof part.text === 'string' &&
      part.text.trim().length > 0,
  );
}

// 【補足】未完了のツール呼び出し。carriedFromPrefix は「区間の開始より前から持ち越された呼び出し」であることを示す。
interface PendingToolCall extends BranchToolCallIdentity {
  carriedFromPrefix?: boolean;
}

// 【補足】名前一致の候補が 1 つだけならそれを、複数なら「持ち越し分を除いた新しい呼び出し」が 1 つだけのときにそれを返す。
// 一意に決まらなければ -1（対応付け不能）。
function uniqueNameMatch(
  pending: readonly PendingToolCall[],
  matchingIndexes: number[],
): number {
  if (matchingIndexes.length === 1) return matchingIndexes[0]!;
  // A dangling call carried in from the pre-boundary prefix must not veto a
  // unique in-interval match, or a crashed earlier turn would permanently
  // disable checkpoints for later turns using the same tool.
  // 境界より前の部分から持ち越された宙ぶらりんの呼び出しが、区間内での一意な一致を拒否してはならない。
  // さもないと、以前にクラッシュしたターンが原因で、同じツールを使う後続ターンのチェックポイントが永久に無効になる。
  const freshIndexes = matchingIndexes.filter(
    (candidateIndex) => pending[candidateIndex]?.carriedFromPrefix !== true,
  );
  return freshIndexes.length === 1 ? freshIndexes[0]! : -1;
}

// 【補足】ツール結果 response に対応する未完了の呼び出しを pending から 1 つ取り除く。取り除けたら true。
// 対応付けの規則: response に id があれば同じ id の呼び出しを探し、見つからなければ「id を持たない同名の呼び出し」を
// 一意に特定できる場合に限り対応付ける。response に id が無ければ名前だけで一意に特定する。
function closeToolCall(
  pending: PendingToolCall[],
  response: BranchToolCallIdentity,
): boolean {
  let index = -1;
  if (response.id !== undefined) {
    index = pending.findIndex((call) => call.id === response.id);
    if (index < 0 && response.name !== undefined) {
      const matchingIndexes = pending.flatMap((call, candidateIndex) =>
        call.id === undefined && call.name === response.name
          ? [candidateIndex]
          : [],
      );
      index = uniqueNameMatch(pending, matchingIndexes);
    }
  } else if (response.name !== undefined) {
    const matchingIndexes = pending.flatMap((call, candidateIndex) =>
      call.name === response.name ? [candidateIndex] : [],
    );
    index = uniqueNameMatch(pending, matchingIndexes);
  }
  if (index < 0) return false;
  pending.splice(index, 1);
  return true;
}

// 【補足】activeChain の (startIndex, endIndex] の区間が「完了したターン」かを判定し、分岐点候補を返す（不適格なら undefined）。
// 1. 区間内のツール呼び出しと結果を突き合わせる。対応先の無い結果が 1 つでもあれば不適格。
// 2. 区間内で発行された呼び出しが 1 つでも閉じていなければ不適格（持ち越し分は許容）。
// 3. 最後のツール結果より後に「ツール呼び出しを含まず可視テキストを持つアシスタントレコード」がちょうど 1 つあること。
//    0 個・2 個以上なら不適格。
function resolveCompletedTurnBranchCandidateInRange(input: {
  activeChain: readonly BranchPointRecord[];
  startIndex: number;
  endIndex: number;
  startExclusiveRecordUuid: string | null;
  pendingCallsAtStart: readonly BranchToolCallIdentity[];
}): BranchCandidate | undefined {
  const {
    activeChain,
    startIndex,
    endIndex,
    startExclusiveRecordUuid,
    pendingCallsAtStart,
  } = input;
  // A dangling call carried in from the pre-boundary prefix (a crashed turn
  // that never wrote its tool_result) must not permanently disable later
  // checkpoints; only calls issued inside the interval must close.
  // 境界より前の部分から持ち越された宙ぶらりんの呼び出し（tool_result を書かずにクラッシュしたターン）が、
  // 後続のチェックポイントを永久に無効にしてはならない。閉じている必要があるのは区間内で発行された呼び出しだけ。
  const pendingCalls: PendingToolCall[] = pendingCallsAtStart.map((call) => ({
    ...call,
    carriedFromPrefix: true,
  }));
  let lastToolResultIndex = startIndex;
  for (let index = startIndex + 1; index <= endIndex; index++) {
    const record = activeChain[index]!;
    pendingCalls.push(...functionCalls(record));
    const responses = functionResponses(record);
    if (
      (record.type === 'tool_result' &&
        !isInternalCodeModeToolResult(record)) ||
      responses.length > 0
    ) {
      lastToolResultIndex = index;
    }
    for (const response of responses) {
      if (!closeToolCall(pendingCalls, response)) return undefined;
    }
  }
  if (pendingCalls.some((call) => !call.carriedFromPrefix)) return undefined;

  let assistantRecordUuid: string | undefined;
  for (let index = lastToolResultIndex + 1; index <= endIndex; index++) {
    const record = activeChain[index]!;
    if (
      record.type !== 'assistant' ||
      functionCalls(record).length > 0 ||
      !hasVisibleText(record)
    ) {
      continue;
    }
    if (assistantRecordUuid !== undefined) return undefined;
    assistantRecordUuid = record.uuid;
  }
  if (assistantRecordUuid === undefined) return undefined;

  return {
    startExclusiveRecordUuid,
    endInclusiveRecordUuid: activeChain[endIndex]!.uuid,
    assistantRecordUuid,
  };
}

// 【補足】レコードを 1 件処理して、未完了のツール呼び出しリストをその場で更新する（記録時の逐次追跡用）。
// こちらは対応付けに失敗した結果を無視する（判定ではなく状態追跡が目的のため）。
export function updatePendingBranchToolCalls(
  pendingCalls: BranchToolCallIdentity[],
  record: BranchPointRecord,
): void {
  pendingCalls.push(...functionCalls(record));
  for (const response of functionResponses(record)) {
    closeToolCall(pendingCalls, response);
  }
}

// 【補足】レコード列全体を走査して、最後の時点で未完了のツール呼び出しを集める（セッション再開時などの初期化用）。
export function collectPendingBranchToolCalls(
  records: readonly BranchPointRecord[],
): BranchToolCallIdentity[] {
  const pendingCalls: BranchToolCallIdentity[] = [];
  for (const record of records) {
    updatePendingBranchToolCalls(pendingCalls, record);
  }
  return pendingCalls;
}

// 【補足】記録側（chatRecordingService.ts）の入口。そのターンで追記されたレコード列だけを渡し、
// 区間全体（startIndex=-1 から末尾まで）を判定する。pendingCallsAtStart はターン開始時点の未完了呼び出し。
export function resolveCompletedTurnBranchCandidateFromRecords(input: {
  records: readonly BranchPointRecord[];
  startExclusiveRecordUuid: string | null;
  pendingCallsAtStart: readonly BranchToolCallIdentity[];
}): BranchCandidate | undefined {
  if (input.records.length === 0) return undefined;
  return resolveCompletedTurnBranchCandidateInRange({
    activeChain: input.records,
    startIndex: -1,
    endIndex: input.records.length - 1,
    startExclusiveRecordUuid: input.startExclusiveRecordUuid,
    pendingCallsAtStart: input.pendingCallsAtStart,
  });
}

// 【補足】systemPayload を検証して BranchCheckpointRecordPayloadV1 に変換する。v が 1 でない・uuid が空などの場合は undefined。
// `as unknown as Record<...>` は互換性の無い型への二段キャスト（いったん unknown を経由しないと TypeScript が許さない）。
export function parseBranchCheckpointPayload(
  value: ChatRecord['systemPayload'],
): BranchCheckpointRecordPayloadV1 | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const payload = value as unknown as Record<string, unknown>;
  const start = payload['startExclusiveRecordUuid'];
  const assistantRecordUuid = payload['assistantRecordUuid'];
  if (
    payload['v'] !== 1 ||
    (start !== null && (typeof start !== 'string' || start.length === 0)) ||
    typeof assistantRecordUuid !== 'string' ||
    assistantRecordUuid.length === 0
  ) {
    return undefined;
  }
  return {
    v: 1,
    startExclusiveRecordUuid: start,
    assistantRecordUuid,
  };
}

// 【補足】読み取り側の入口。アクティブな会話チェーン全体から有効な分岐点を「チェックポイント uuid → BranchPoint」で返す。
// 手順:
// 1. uuid の索引を作る。uuid が欠落・重複していればチェーンが信用できないので空の結果を返す。
// 2. branch_checkpoint レコードを集める。直前のレコードが親（parentUuid）であり、payload が有効で、
//    開始位置がチェックポイントより前に存在するものだけを採用。開始位置を境界として記録する。
// 3. チェーンを先頭から 1 回走査し、各境界時点の未完了ツール呼び出しをスナップショットする（後の判定で持ち越し分として使う）。
// 4. 各チェックポイントについて、区間を記録時と同じ規則で再判定し、最終アシスタント uuid が payload と一致するものだけ採用。
// 5. 同じアシスタント応答を指すチェックポイントが複数あれば、曖昧なので先に採用したものも含めて破棄する。
export function resolveBranchPoints(
  activeChain: readonly BranchPointRecord[],
): ReadonlyMap<string, BranchPoint> {
  const points = new Map<string, BranchPoint>();
  const recordIndexes = new Map<string, number>();
  for (let index = 0; index < activeChain.length; index++) {
    const record = activeChain[index]!;
    if (
      typeof record.uuid !== 'string' ||
      record.uuid.length === 0 ||
      recordIndexes.has(record.uuid)
    ) {
      return points;
    }
    recordIndexes.set(record.uuid, index);
  }

  const checkpoints: Array<{
    checkpoint: BranchPointRecord;
    checkpointIndex: number;
    startIndex: number;
    payload: BranchCheckpointRecordPayloadV1;
  }> = [];
  const boundaryIndexes = new Set<number>();
  for (let index = 0; index < activeChain.length; index++) {
    const checkpoint = activeChain[index]!;
    if (
      checkpoint.type !== 'system' ||
      checkpoint.subtype !== 'branch_checkpoint' ||
      checkpoint.parentUuid === null ||
      activeChain[index - 1]?.uuid !== checkpoint.parentUuid
    ) {
      continue;
    }
    const payload = parseBranchCheckpointPayload(checkpoint.systemPayload);
    if (!payload) continue;
    const startIndex =
      payload.startExclusiveRecordUuid === null
        ? -1
        : (recordIndexes.get(payload.startExclusiveRecordUuid) ?? -1);
    if (
      payload.startExclusiveRecordUuid !== null &&
      (startIndex < 0 || startIndex >= index - 1)
    ) {
      continue;
    }
    checkpoints.push({
      checkpoint,
      checkpointIndex: index,
      startIndex,
      payload,
    });
    if (startIndex >= 0) boundaryIndexes.add(startIndex);
  }

  const pendingCallsAtBoundary = new Map<number, BranchToolCallIdentity[]>();
  const pendingCalls: BranchToolCallIdentity[] = [];
  for (let index = 0; index < activeChain.length; index++) {
    const record = activeChain[index]!;
    pendingCalls.push(...functionCalls(record));
    for (const response of functionResponses(record)) {
      closeToolCall(pendingCalls, response);
    }
    if (boundaryIndexes.has(index)) {
      pendingCallsAtBoundary.set(
        index,
        pendingCalls.map((call) => ({ ...call })),
      );
    }
  }

  const checkpointByAssistantUuid = new Map<string, string>();
  for (const {
    checkpoint,
    checkpointIndex,
    startIndex,
    payload,
  } of checkpoints) {
    const candidate = resolveCompletedTurnBranchCandidateInRange({
      activeChain,
      startIndex,
      endIndex: checkpointIndex - 1,
      startExclusiveRecordUuid: payload.startExclusiveRecordUuid,
      pendingCallsAtStart:
        startIndex < 0 ? [] : (pendingCallsAtBoundary.get(startIndex) ?? []),
    });
    if (
      !candidate ||
      candidate.assistantRecordUuid !== payload.assistantRecordUuid
    ) {
      continue;
    }
    const previousCheckpoint = checkpointByAssistantUuid.get(
      candidate.assistantRecordUuid,
    );
    if (previousCheckpoint !== undefined) {
      points.delete(previousCheckpoint);
      continue;
    }
    points.set(checkpoint.uuid, {
      ...candidate,
      checkpointUuid: checkpoint.uuid,
    });
    checkpointByAssistantUuid.set(
      candidate.assistantRecordUuid,
      checkpoint.uuid,
    );
  }
  return points;
}

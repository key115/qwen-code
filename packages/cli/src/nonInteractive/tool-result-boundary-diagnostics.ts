/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { LOAD_REPLAY_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  observeToolResultBoundary,
  type ToolResultBoundaryArtifact,
  type ToolResultBoundaryValue,
} from '@qwen-code/qwen-code-core';
import type { CLIMessage, ToolResultBlock } from './types.js';

// 【補足】このファイルの役割: ツール結果がプロセス境界を越えて送り出される各段階
// （ACP の投影 → ACP のワイヤー送信、Headless の投影 → Headless のワイヤー送信）で、
// 内容が変形（切り詰め等）されたか・巨大すぎないかを診断ログに記録する CLI 側のフック群。
// 実際の判定とログ出力（値は HMAC 化して内容を残さない）は packages/core/src/tools/tool-result-boundary-diagnostics.ts の
// observeToolResultBoundary() が行う。この関数は「記録対象（変形あり or 閾値超過）なら true」を返す。
// 主な呼び出し元:
// - ACP: packages/cli/src/acp-integration/session/emitters/tool-call-emitter.ts（artifact の関連付け）、
//   acp-integration/session/Session.ts / history-replay-page.ts（投影の観測）、acp-integration/acpAgent.ts（ワイヤー送信の観測）
// - Headless: nonInteractive/io/BaseJsonOutputAdapter.ts（投影）、StreamJsonOutputAdapter.ts / JsonOutputAdapter.ts（ワイヤー）
// 仕組み: 投影段階で記録対象になったメッセージオブジェクトを WeakMap に覚えておき、
// 同じオブジェクトが実際に書き出されるとき（wire 段階）に送信バイト数付きでもう一度記録する。
// どの関数も try/catch で例外を握りつぶし、診断が本来の送信処理に影響しないようにしている。

// 【補足】投影段階で記録対象となったツール結果の情報（変形の有無・artifact 状態・セッション ID）。

interface ProjectedToolResult {
  mutated: boolean;
  artifact: ToolResultBoundaryArtifact;
  sessionId: string;
}

// 【補足】いずれも「メッセージオブジェクトの同一性（参照）」をキーにした WeakMap。
// オブジェクトが GC されればエントリーも消えるため、送信されずに捨てられた場合もメモリリークしない。
// - acpUpdateArtifacts: ACP の SessionUpdate → そのツール結果の artifact 情報
// - projectedAcpUpdates: ACP 投影で記録対象になった更新 → 投影情報（wire 段階で参照・削除）
// - projectedHeadlessMessages: Headless 投影で記録対象になった CLIMessage → 投影情報
const acpUpdateArtifacts = new WeakMap<object, ToolResultBoundaryArtifact>();
const projectedAcpUpdates = new WeakMap<object, ProjectedToolResult>();
const projectedHeadlessMessages = new WeakMap<object, ProjectedToolResult>();

// 【補足】ACP の更新オブジェクトにツール結果の artifact 情報を紐付ける（tool-call-emitter.ts から呼ばれる）。
export function associateAcpToolResultArtifact(
  update: SessionUpdate,
  artifact: ToolResultBoundaryArtifact,
): void {
  if (isObject(update)) acpUpdateArtifacts.set(update, artifact);
}

/**
 * 【補足】ACP 向けに SessionUpdate を投影（変換）した前後を観測する。
 * input と output が別オブジェクトなら「変形あり（mutated）」とみなす。
 * wireUpdate は実際に送信されるオブジェクト（省略時は output）で、記録対象ならこれをキーに投影情報を保存する。
 * すでに保存済みの wireUpdate は二重記録を避けるためスキップする。
 */
export function observeAcpToolResultProjection(
  input: SessionUpdate,
  output: SessionUpdate,
  sessionId: string,
  wireUpdate: SessionUpdate = output,
): void {
  try {
    if (isObject(wireUpdate) && projectedAcpUpdates.has(wireUpdate)) return;
    const mutated = input !== output;
    const artifact = acpUpdateArtifacts.get(input) ?? {
      state: 'undecided',
      kinds: [],
    };
    const common = { sessionId, toolCallId: toolCallId(input) };
    const inputEligible = observeToolResultBoundary({
      stage: 'acp_projection_input',
      ...common,
      mutated,
      artifacts: [artifact],
      values: () => acpToolResultValues(input),
    });
    const outputEligible = observeToolResultBoundary({
      stage: 'acp_projection_output',
      ...common,
      mutated,
      artifacts: [artifact],
      values: () => acpToolResultValues(output),
    });
    if ((inputEligible || outputEligible) && isObject(wireUpdate)) {
      projectedAcpUpdates.set(wireUpdate, { mutated, artifact, sessionId });
    }
  } catch {
    // Diagnostics must not affect projection or delivery.
    // 診断処理が投影や配信に影響してはならない（例外は無視する）。
  }
}

/**
 * 【補足】ACP の JSON-RPC メッセージが stdout に書き出されるときに呼ばれる（acpAgent.ts の ndJsonStream の
 * onMessageObserved フック）。メッセージ内の更新のうち投影段階で記録対象になったものだけを集め、
 * 送信バイト数付きで 'acp_wire' 段階として記録する。
 * payloadUtf8Bytes + 1 は NDJSON の行末改行 1 バイト分【推測】。
 */
export function observeAcpToolResultWire(
  message: unknown,
  payloadUtf8Bytes: number,
): void {
  try {
    const record = asRecord(message);
    if (!record) return;
    const updates = acpWireUpdates(record).flatMap((update) => {
      const projection = projectedAcpUpdates.get(update);
      return projection ? [{ update, projection }] : [];
    });
    if (updates.length === 0) return;
    const params = asRecord(record['params']);
    const projectionSessionIds = new Set(
      updates.map(({ projection }) => projection.sessionId),
    );
    const toolCallIds = updates.flatMap(({ update }) => {
      const id = toolCallId(update);
      return id === undefined ? [] : [id];
    });
    observeToolResultBoundary({
      stage: 'acp_wire',
      // 【補足】sessionId は params.sessionId を優先し、無ければ投影情報のセッション ID が 1 種類のときだけ採用する。
      // 1 件ならその toolCallId、複数件なら toolCallIds 配列を付ける。
      sessionId:
        typeof params?.['sessionId'] === 'string'
          ? params['sessionId']
          : projectionSessionIds.size === 1
            ? projectionSessionIds.values().next().value
            : undefined,
      toolCallId:
        updates.length === 1 ? toolCallId(updates[0].update) : undefined,
      ...(updates.length > 1 ? { toolCallIds } : {}),
      wireUtf8Bytes: payloadUtf8Bytes + 1,
      mutated: updates.some(({ projection }) => projection.mutated),
      artifacts: updates.map(({ projection }) => projection.artifact),
      values: () =>
        updates.flatMap(({ update }) =>
          acpToolResultValues(update as unknown as SessionUpdate),
        ),
    });
    for (const { update } of updates) projectedAcpUpdates.delete(update);
  } catch {
    // Diagnostics must not affect the writer hook.
    // 診断処理が書き込みフックに影響してはならない。
  }
}

export function observeHeadlessToolResultProjection(
  message: CLIMessage,
  inputContent: string,
  outputContent: string,
  toolCallId: string,
  artifact: ToolResultBoundaryArtifact,
): void {
  try {
    const mutated = inputContent !== outputContent;
    const inputEligible = observeToolResultBoundary({
      stage: 'headless_projection_input',
      sessionId: message.session_id,
      toolCallId,
      mutated,
      artifacts: [artifact],
      values: [{ representation: 'headless_content', value: inputContent }],
    });
    const outputEligible = observeToolResultBoundary({
      stage: 'headless_projection_output',
      sessionId: message.session_id,
      toolCallId,
      mutated,
      artifacts: [artifact],
      values: [{ representation: 'headless_content', value: outputContent }],
    });
    if (inputEligible || outputEligible) {
      projectedHeadlessMessages.set(message, {
        mutated,
        artifact,
        sessionId: message.session_id,
      });
    }
  } catch {
    // Diagnostics must not affect projection or delivery.
    // 診断処理が投影や配信に影響してはならない。
  }
}

/**
 * 【補足】stream-json 出力で 1 メッセージ（1 行のフレーム）を書き出すときの観測。
 * 投影段階で記録対象になったメッセージのみ、フレームの UTF-8 バイト数付きで 'headless_wire' として記録する。
 */
export function observeHeadlessToolResultWire(
  message: CLIMessage,
  frame: string,
): void {
  try {
    if (!projectedHeadlessMessages.has(message)) return;
    const projection = projectedHeadlessMessages.get(message)!;
    const toolResults = headlessToolResults(message);
    const values = toolResults.flatMap(toolResultValues);
    observeToolResultBoundary({
      stage: 'headless_wire',
      sessionId: message.session_id,
      toolCallId:
        toolResults.length === 1 &&
        typeof toolResults[0].tool_use_id === 'string'
          ? toolResults[0].tool_use_id
          : undefined,
      ...(toolResults.length > 1
        ? {
            toolCallIds: toolResults.map(
              (toolResult) => toolResult.tool_use_id,
            ),
          }
        : {}),
      wireUtf8Bytes: Buffer.byteLength(frame, 'utf8'),
      mutated: projection.mutated,
      artifacts: [projection.artifact],
      values,
    });
    projectedHeadlessMessages.delete(message);
  } catch {
    // Diagnostics must not affect the writer.
    // 診断処理が書き込み処理に影響してはならない。
  }
}

/**
 * 【補足】json 出力形式（全メッセージを 1 つの JSON 配列としてまとめて出力）用の観測。
 * 複数メッセージを 1 フレームで書くため、記録対象のメッセージをまとめて 1 件として記録する。
 */
export function observeHeadlessJsonToolResultWire(
  messages: readonly CLIMessage[],
  frame: string,
): void {
  try {
    const observedMessages = messages.filter((message) =>
      projectedHeadlessMessages.has(message),
    );
    if (observedMessages.length === 0) return;
    const toolResults = observedMessages.flatMap(headlessToolResults);
    const values = toolResults.flatMap(toolResultValues);
    observeToolResultBoundary({
      stage: 'headless_wire',
      sessionId:
        new Set(observedMessages.map((message) => message.session_id)).size ===
        1
          ? observedMessages[0].session_id
          : undefined,
      toolCallId:
        toolResults.length === 1 ? toolResults[0].tool_use_id : undefined,
      ...(toolResults.length > 1
        ? {
            toolCallIds: toolResults.map(
              (toolResult) => toolResult.tool_use_id,
            ),
          }
        : {}),
      wireUtf8Bytes: Buffer.byteLength(frame, 'utf8'),
      mutated: observedMessages.some(
        (message) => projectedHeadlessMessages.get(message)?.mutated === true,
      ),
      artifacts: observedMessages.map(
        (message) => projectedHeadlessMessages.get(message)!.artifact,
      ),
      values,
    });
    for (const message of observedMessages) {
      projectedHeadlessMessages.delete(message);
    }
  } catch {
    // Diagnostics must not affect the writer.
    // 診断処理が書き込み処理に影響してはならない。
  }
}

// 【補足】ACP の tool_call_update から観測対象のテキスト（content 内の text と rawOutput）を抜き出す。
function acpToolResultValues(update: SessionUpdate): ToolResultBoundaryValue[] {
  const record = update as unknown as Record<string, unknown>;
  if (record['sessionUpdate'] !== 'tool_call_update') return [];
  const values: ToolResultBoundaryValue[] = [];
  const content = record['content'];
  if (Array.isArray(content)) {
    for (const block of content) {
      const text = asRecord(asRecord(block)?.['content'])?.['text'];
      if (typeof text === 'string') {
        values.push({ representation: 'acp_content', value: text });
      }
    }
  }
  if (typeof record['rawOutput'] === 'string') {
    values.push({
      representation: 'acp_raw_output',
      value: record['rawOutput'],
    });
  }
  return values;
}

function toolCallId(value: unknown): string | undefined {
  const id = asRecord(value)?.['toolCallId'];
  return typeof id === 'string' ? id : undefined;
}

// 【補足】送信される JSON-RPC メッセージから SessionUpdate 候補を取り出す。形は 3 通り:
// 1. 通知 'session/update' の params.update
// 2. レスポンス result._meta[LOAD_REPLAY_META_KEY].updates または result.updates（履歴リプレイ）
// 3. result.events[].data
function acpWireUpdates(message: Record<string, unknown>): object[] {
  if (message['method'] === 'session/update') {
    const update = asRecord(asRecord(message['params'])?.['update']);
    return update ? [update] : [];
  }
  const result = asRecord(message['result']);
  const replay = asRecord(asRecord(result?.['_meta'])?.[LOAD_REPLAY_META_KEY]);
  const candidates = replay?.['updates'] ?? result?.['updates'];
  if (Array.isArray(candidates)) return candidates.filter(isObject);
  const events = result?.['events'];
  return Array.isArray(events)
    ? events.flatMap((event) => {
        const update = asRecord(event)?.['data'];
        return isObject(update) ? [update] : [];
      })
    : [];
}

// 【補足】Headless の user メッセージから tool_result ブロックだけを取り出す（ツール結果は user ロールで送られる）。
function headlessToolResults(message: CLIMessage): ToolResultBlock[] {
  if (message.type !== 'user' || !Array.isArray(message.message.content)) {
    return [];
  }
  return message.message.content.flatMap((block) =>
    block.type === 'tool_result' ? [block] : [],
  );
}

function toolResultValues(
  toolResult: ToolResultBlock,
): ToolResultBoundaryValue[] {
  return typeof toolResult.content === 'string'
    ? [{ representation: 'headless_content', value: toolResult.content }]
    : [];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isObject(value) ? (value as Record<string, unknown>) : undefined;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

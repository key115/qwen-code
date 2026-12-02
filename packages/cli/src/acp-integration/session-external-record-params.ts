/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeSessionExternalRecordRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS,
  MAX_AGENT_MESSAGE_STEPS,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';

// 【補足】このファイルの役割: デーモンから ACP 子プロセスへ送られる拡張メソッド
// `qwen/control/session/external_record`（セッション外部で起きた出来事＝他エージェントへのメンションや
// エージェントからのメッセージを、会話記録に書き込む要求）のパラメータを検証し、型付きの要求に変換する。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（parseSessionExternalRecordParams）。
// 上限定数はデーモン側の packages/cli/src/serve/session-agents/orchestrator.ts と
// packages/cli/src/serve/agent-host-relay.ts でも参照され、送信側と受信側で同じ値を使う。

/** Longest `recordKey` accepted. （受け付ける `recordKey` の最大長。） */
export const MAX_EXTERNAL_RECORD_KEY_LENGTH = 256;
/**
 * Longest `modelText`, and `payload.displayText` of an `agent_mention`,
 * accepted, in characters.
 *
 * 日本語
 * 受け付ける `modelText` と、`agent_mention` の `payload.displayText` の最大長（文字数）。
 */
export const MAX_EXTERNAL_RECORD_TEXT_LENGTH = 65_536;
/**
 * Longest `payload.displayText` of an `agent_message` accepted: an agent's
 * whole reply, bounded by the daemon to the same shared value.
 *
 * 日本語
 * 受け付ける `agent_message` の `payload.displayText` の最大長。エージェントの応答全体であり、
 * デーモン側も同じ共有値（core の session-agents/contract.ts）で上限をかけている。
 */
export const MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH =
  MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS;
/** Most `payload.steps` an `agent_message` may carry. （`agent_message` が持てる `payload.steps` の最大数。） */
export const MAX_EXTERNAL_RECORD_STEPS = MAX_AGENT_MESSAGE_STEPS;
/** Most ids in `payload.mentionedAgentIds` / `payload.mentionedSquadIds`. （`payload.mentionedAgentIds` / `payload.mentionedSquadIds` の ID 最大数。） */
export const MAX_EXTERNAL_RECORD_MENTION_IDS = 32;
/** Longest id (agent, squad, step) accepted, in characters. （受け付ける ID（エージェント・スクワッド・ステップ）の最大文字数。） */
export const MAX_EXTERNAL_RECORD_ID_LENGTH = 256;
/** Longest step title accepted, in characters. （受け付けるステップタイトルの最大文字数。） */
export const MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH = 1_024;

// 【補足】ステップの状態として許す値と、agent_message の status（終了状態）として許す値。
const STEP_STATUSES = new Set(['running', 'completed', 'failed']);

const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'offline',
]);

// 【補足】以下は unknown 型の入力を安全に検査するヘルパー群。`value is ...` 形式の戻り値型は型ガードで、
// true を返した後の呼び出し側では value がその型として扱われる（Java の instanceof 後のキャストに近い）。
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): boolean {
  return typeof value === 'string' && value.length <= maxLength;
}

/** An id list: at most `MAX_EXTERNAL_RECORD_MENTION_IDS` bounded ids. （ID リスト: 長さ制限内の ID が最大 `MAX_EXTERNAL_RECORD_MENTION_IDS` 個。） */
function isIdList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_EXTERNAL_RECORD_MENTION_IDS &&
    value.every((id) => isBoundedString(id, MAX_EXTERNAL_RECORD_ID_LENGTH))
  );
}

// 【補足】steps 配列の検証: 個数上限内で、各要素が id（長さ上限内）・title（長さ上限内）・
// 許可された status を持つオブジェクトであること。
function isSteps(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_EXTERNAL_RECORD_STEPS &&
    value.every(
      (step) =>
        isObject(step) &&
        isBoundedString(step['id'], MAX_EXTERNAL_RECORD_ID_LENGTH) &&
        typeof step['title'] === 'string' &&
        step['title'].length <= MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH &&
        typeof step['status'] === 'string' &&
        STEP_STATUSES.has(step['status']),
    )
  );
}

// 【補足】author（発言したエージェント）の検証: 空でない agentId と name を持つオブジェクトであること。
function isAuthor(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value['agentId'] === 'string' &&
    value['agentId'].length > 0 &&
    typeof value['name'] === 'string' &&
    value['name'].length > 0
  );
}

/**
 * Validate the params of `qwen/control/session/external_record` (everything
 * but `sessionId`, which the caller checks). Returns the request, or the
 * reason it is invalid.
 *
 * Only the fields the ACP child reads are checked, plus the sizes of the
 * lists a record carries (`steps`, `mentionedAgentIds`, `mentionedSquadIds`)
 * so one record cannot grow without bound; the payload is persisted as given
 * otherwise, since the daemon that sent it is a trusted private parent.
 *
 * 日本語
 * `qwen/control/session/external_record` のパラメータ（呼び出し側が検査する `sessionId` 以外のすべて）を
 * 検証する。要求オブジェクトか、不正である理由（文字列）を返す。
 *
 * 検査するのは ACP 子プロセスが読むフィールドと、1 つの記録が際限なく大きくならないよう記録が運ぶ
 * リスト（`steps`、`mentionedAgentIds`、`mentionedSquadIds`）のサイズだけ。それ以外の payload は
 * 受け取ったまま永続化する。送ってきたデーモンは信頼できる非公開の親プロセスだからである。
 * 【補足】戻り値型 `BridgeSessionExternalRecordRequest | string` は「成功なら要求、失敗ならエラー文」の
 * ユニオン型で、例外を使わずに検証結果を返す（呼び出し側は typeof で判別する）。
 * kind は 'agent_mention'（メンション）と 'agent_message'（エージェントからの返信）の 2 種類で、
 * それぞれ payload に必要なフィールドが異なる。
 */
export function parseSessionExternalRecordParams(
  params: Record<string, unknown>,
): BridgeSessionExternalRecordRequest | string {
  const { kind, recordKey, modelText, payload } = params;
  if (kind !== 'agent_mention' && kind !== 'agent_message') {
    return 'Invalid external record kind';
  }
  if (
    typeof recordKey !== 'string' ||
    recordKey.length === 0 ||
    recordKey.length > MAX_EXTERNAL_RECORD_KEY_LENGTH
  ) {
    return 'Invalid or missing external record recordKey';
  }
  if (
    typeof modelText !== 'string' ||
    modelText.length === 0 ||
    modelText.length > MAX_EXTERNAL_RECORD_TEXT_LENGTH
  ) {
    return 'Invalid or missing external record modelText';
  }
  if (
    !isObject(payload) ||
    typeof payload['displayText'] !== 'string' ||
    payload['displayText'].length >
      (kind === 'agent_message'
        ? MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH
        : MAX_EXTERNAL_RECORD_TEXT_LENGTH)
  ) {
    return 'Invalid or missing external record payload.displayText';
  }
  if (kind === 'agent_message') {
    if (!isAuthor(payload['author'])) {
      return 'Invalid agent_message payload.author';
    }
    if (typeof payload['runId'] !== 'string' || payload['runId'].length === 0) {
      return 'Invalid agent_message payload.runId';
    }
    if (
      typeof payload['status'] !== 'string' ||
      !TERMINAL_STATUSES.has(payload['status'])
    ) {
      return 'Invalid agent_message payload.status';
    }
    if (payload['steps'] !== undefined && !isSteps(payload['steps'])) {
      return 'Invalid or oversized agent_message payload.steps';
    }
    // 【補足】`Extract<Union, { kind: 'agent_message' }>` はユニオン型から kind が一致するメンバーだけを
    // 取り出す型関数。そこから ['payload'] でその payload 型を得て、検証済みの payload をキャストしている。
    return {
      kind,
      recordKey,
      modelText,
      payload: payload as unknown as Extract<
        BridgeSessionExternalRecordRequest,
        { kind: 'agent_message' }
      >['payload'],
    };
  }
  if (!isIdList(payload['mentionedAgentIds'])) {
    return 'Invalid or oversized agent_mention payload.mentionedAgentIds';
  }
  if (
    payload['mentionedSquadIds'] !== undefined &&
    !isIdList(payload['mentionedSquadIds'])
  ) {
    return 'Invalid or oversized agent_mention payload.mentionedSquadIds';
  }
  if (payload['author'] !== undefined && !isAuthor(payload['author'])) {
    return 'Invalid agent_mention payload.author';
  }
  return {
    kind,
    recordKey,
    modelText,
    payload: payload as unknown as Extract<
      BridgeSessionExternalRecordRequest,
      { kind: 'agent_mention' }
    >['payload'],
  };
}

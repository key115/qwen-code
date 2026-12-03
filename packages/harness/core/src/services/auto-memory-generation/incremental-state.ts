/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 差分（incremental）方式のメモリ生成で使う状態を、セッション状態ストア
// （SessionStateStore）に保存・復元する。状態は 2 つ:
//   - committed_message_uuid: 「ここまでの会話メッセージは処理済み」を示すカーソル（最後に処理したメッセージの UUID）
//   - previous_generated_memories: 前回までに生成・更新したメモリファイルの内容のスナップショット
//     （次回のエージェントに「既に書いたもの」として渡し、重複した記述を避けさせる）
// 利用者: independent-model-incremental-agent.ts の maybeRun()（読み込み）/ executeAgent()（成功時に書き込み）。

import type { PreviousGeneratedMemory } from '../../agents/memory-extraction-agent.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { SessionStateStore } from '../session-state-store.js';

// 【補足】セッション状態ストア内でこの状態を保存する区画（segment）のキー。
export const AUTO_MEMORY_INCREMENTAL_STATE_SEGMENT_KEY =
  'auto_memory_incremental_generation';

export interface AutoMemoryIncrementalState {
  committed_message_uuid?: string;
  previous_generated_memories: PreviousGeneratedMemory[];
}

export function emptyAutoMemoryIncrementalState(): AutoMemoryIncrementalState {
  return { previous_generated_memories: [] };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

// 【補足】ストアから状態を読み込み、壊れた値は捨てて安全な形に正規化する（保存形式が古い・破損している場合の防御）。
//   - 値がオブジェクトでなければ空の状態を返す。
//   - カーソルは空でない文字列のみ採用する。
//   - メモリ一覧は filePath と content が文字列の要素だけを残す（flatMap で「不正なら [] を返して除外」する慣用句）。
export async function loadAutoMemoryIncrementalState(
  store: SessionStateStore,
): Promise<AutoMemoryIncrementalState> {
  const value = await store.getSegment<unknown>(
    AUTO_MEMORY_INCREMENTAL_STATE_SEGMENT_KEY,
  );
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return emptyAutoMemoryIncrementalState();
  }

  const record = value as Record<string, unknown>;
  const rawCommittedMessageUuid = record['committed_message_uuid'];
  const committedMessageUuid = isNonEmptyString(rawCommittedMessageUuid)
    ? rawCommittedMessageUuid
    : undefined;
  const previousGeneratedMemories = Array.isArray(
    record['previous_generated_memories'],
  )
    ? record['previous_generated_memories'].flatMap((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return [];
        }
        const memory = entry as Record<string, unknown>;
        const filePath = memory['filePath'];
        const content = memory['content'];
        return isString(filePath) && isString(content)
          ? [
              {
                filePath,
                content,
              },
            ]
          : [];
      })
    : [];

  return {
    ...(committedMessageUuid
      ? { committed_message_uuid: committedMessageUuid }
      : {}),
    previous_generated_memories: previousGeneratedMemories,
  };
}

// 【補足】状態を暗号化（encrypted: true）して保存する。メモリ内容は会話由来の機微情報を含みうるため。
// map で filePath と content だけを取り出し、余計なプロパティが保存されないようにしている。
// `satisfies` は「この値が型に適合するか検査するが、値の型自体は推論のまま保つ」演算子（as と違いキャストしない）。
export async function commitAutoMemoryIncrementalState(
  store: SessionStateStore,
  state: AutoMemoryIncrementalState,
): Promise<void> {
  await store.setSegment(
    AUTO_MEMORY_INCREMENTAL_STATE_SEGMENT_KEY,
    {
      ...(state.committed_message_uuid
        ? { committed_message_uuid: state.committed_message_uuid }
        : {}),
      previous_generated_memories: state.previous_generated_memories.map(
        ({ filePath, content }) => ({ filePath, content }),
      ),
    } satisfies AutoMemoryIncrementalState,
    { encrypted: true },
  );
}

/**
 * Resolves the incremental range on the already-restored active transcript
 * lineage. If a stored cursor is absent from that lineage (for example after a
 * rewind), the complete active lineage is used so evidence is never skipped.
 *
 * 日本語
 * 既に復元済みのアクティブな会話履歴の系列（lineage）上で、差分の範囲を求める。
 * 保存済みのカーソルがその系列に存在しない場合（例: 巻き戻し（rewind）の後）は、
 * 根拠となる会話を取りこぼさないよう、アクティブな系列全体を使う。
 *
 * 【補足】例: messages=[m1,m2,m3,m4]、カーソル=m2 → [m3,m4]。カーソル=mX（存在しない）→ [m1..m4] 全体。
 */
export function getMessagesAfterCommittedCursor(
  messages: readonly Message[],
  committedMessageUuid?: string,
): Message[] {
  if (!committedMessageUuid) return [...messages];
  const committedIndex = messages.findIndex(
    (message) => message.uuid === committedMessageUuid,
  );
  return committedIndex < 0
    ? [...messages]
    : messages.slice(committedIndex + 1);
}

// 【補足】今回の処理範囲の終端（最後のメッセージの UUID）。処理成功時にこれが次回のカーソルとして保存される。
// `at(-1)` は配列の末尾要素を取る（Java の list.get(list.size()-1) に相当）。
export function getCapturedEndpointUuid(
  messages: readonly Message[],
): string | undefined {
  return messages.at(-1)?.uuid;
}

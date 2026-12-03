/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スクリプトの store(key, value) / load(key) が使う、
// エージェントごとの小さな JSON キーバリューストア（スクラッチパッド）を実装する。
// - 永続化の仕組み: 正常終了したスクリプトの書き込み差分（StoreWrite[]）が CodeMode の
//   ツール結果（toolUseResult.storeWrites）に載ってトランスクリプトに保存される。
//   復元時（restoreStore）は会話チェーンからその差分を古い順に集めて再生する
//   （イベントソーシング的な方式）。
// - 主な呼び出し元: session.ts の loadStore()、host.ts（commit / スナップショット）、
//   runtime.ts（StoreRestoreError の判定）。
import { runLogger } from '../utils/runLogger.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import type { ActiveConversation } from '../config/config.js';
import type { TranscriptMessage } from '../protocol/transcript/entry.js';
import { selectToolResultSideChannel } from '../protocol/transcript/tool-result-side-channel.js';
import {
  CODE_MODE_RESULT_TYPE,
  STORE_LIMITS,
  type JsonObject,
  type JsonValue,
  type StoreWrite,
} from './types.js';

/** Session-local JSON state. Each successful script commits only its changed keys. （セッション内の JSON 状態。成功したスクリプトは変更したキーだけをコミットする） */
export class CodeModeStore {
  // 【補足】値は JSON 文字列のまま保持する。サイズ計算が容易で、snapshot() のたびに
  // JSON.parse で新しいオブジェクトを作るので、呼び出し側が書き換えても内部状態は壊れない。
  private entries = new Map<string, string>();

  // 【補足】現在の内容をプレーンな JSON オブジェクトとして返す（Worker 起動時に VM へ渡す）。
  snapshot(): JsonObject {
    return Object.fromEntries(
      [...this.entries].map(([key, value]) => [
        key,
        JSON.parse(value) as JsonValue,
      ]),
    );
  }

  // 【補足】差分を「全部適用するか、まったく適用しないか」のトランザクションとして反映する。
  // コピーした Map（next）に適用して上限（キー長・キー数・総バイト数）を検証し、
  // 問題なければ最後に差し替える。途中で例外になれば this.entries は変わらない。
  commit(writes: readonly StoreWrite[]): void {
    if (!writes.length) return;
    const next = new Map(this.entries);
    for (const { key, value } of writes) {
      if (typeof key !== 'string' || !key || key.length > STORE_LIMITS.keyChars)
        throw new Error(
          `store key must be a non-empty string of at most ${STORE_LIMITS.keyChars} characters`,
        );
      if (value === undefined) next.delete(key);
      else next.set(key, JSON.stringify(value));
    }
    if (next.size > STORE_LIMITS.keys)
      throw new Error(`store holds at most ${STORE_LIMITS.keys} keys`);
    let bytes = 0;
    for (const [key, value] of next)
      bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    if (bytes > STORE_LIMITS.totalBytes)
      throw new Error('store size limit exceeded; delete unused keys first');
    this.entries = next;
  }
}

/** The committed writes a CodeMode tool result carries, if any. （CodeMode のツール結果が持つコミット済みの書き込み（あれば）） */
export function storeWritesOf(
  toolUseResult: unknown,
): StoreWrite[] | undefined {
  if (!toolUseResult || typeof toolUseResult !== 'object') return undefined;
  const { type, storeWrites } = toolUseResult as Record<string, unknown>;
  return type === CODE_MODE_RESULT_TYPE && Array.isArray(storeWrites)
    ? (storeWrites as StoreWrite[])
    : undefined;
}

/** Deltas of every completed script on a chain, oldest first; each rides in its own tool result. （チェーン上の完了済み全スクリプトの差分（古い順）。各差分はそれぞれのツール結果に載っている） */
export function storeWritesOnChain(
  chain: readonly TranscriptMessage[],
): StoreWrite[][] {
  const deltas: StoreWrite[][] = [];
  for (const message of chain) {
    if (message.type !== 'user' || message.toolUseResult === undefined)
      continue;
    // 【補足】1 つの user メッセージに複数の tool_result ブロックがありうる（並列ツール呼び出し）。
    // toolUseResult（サイドチャネル）から index 番目のブロックに対応する値を取り出す。
    const content = message.message.content;
    const count = Array.isArray(content)
      ? content.filter((block) => block.type === 'tool_result').length
      : 0;
    for (let index = 0; index < count; index++) {
      const writes = storeWritesOf(
        selectToolResultSideChannel(message.toolUseResult, index, count),
      );
      if (writes) deltas.push(writes);
    }
  }
  return deltas;
}

// 【補足】復元失敗を表す専用例外。runtime.ts はこの型のときだけ「store 無しで続行」とし、
// それ以外の例外はスクリプト起動失敗として扱う。
export class StoreRestoreError extends Error {
  constructor(cause: unknown) {
    super('Unable to restore the persisted CodeMode store', { cause });
    this.name = 'StoreRestoreError';
  }
}

/** Replays every committed delta on the conversation chain into a fresh store. （会話チェーン上のコミット済み差分をすべて、新しい store へ再生する） */
export async function restoreStore(
  conversation: ActiveConversation | undefined,
  signal?: AbortSignal,
): Promise<CodeModeStore> {
  const store = new CodeModeStore();
  let deltas: StoreWrite[][] = [];
  try {
    signal?.throwIfAborted();
    deltas = conversation
      ? storeWritesOnChain(
          await raceWithAbortSignal(conversation.readChain(), signal),
        )
      : [];
    // 【補足】raceWithAbortSignal: 読み込みと中断シグナル（AbortSignal）を競争させ、
    // 中断されたら読み込み完了を待たずに例外で抜ける。
  } catch (error) {
    if (signal?.aborted) throw error;
    // 【補足】中断はそのまま投げ直し、それ以外の読み込み失敗は StoreRestoreError に包む。
    runLogger.warn('[CodeMode] Unable to restore the persisted store', error);
    throw new StoreRestoreError(error);
  }
  // 【補足】不正な差分（上限超過など）は 1 件ずつスキップし、残りの復元は続ける。
  for (const writes of deltas) {
    try {
      store.commit(writes);
    } catch (error) {
      runLogger.warn(
        '[CodeMode] Skipped an invalid persisted store delta',
        error,
      );
    }
  }
  return store;
}

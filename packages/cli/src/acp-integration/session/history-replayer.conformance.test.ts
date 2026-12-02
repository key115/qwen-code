/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HistoryReplayer（./history-replayer.ts）の「適合性（conformance）」テスト。
// 保存済みチャット記録（ChatRecord）から画面表示用のトランスクリプトを作る経路は 2 つある:
//   (A) CLI 側: HistoryReplayer が記録を ACP の SessionUpdate 列に変換 → SDK のデーモン用 reducer
//       （reduceDaemonTranscriptEvents）で 1 件ずつ畳み込んでブロック列にする
//   (B) SDK 側: projectChatRecordsToDaemonTranscript() が記録から直接ブロック列を投影する（オフライン表示用）
// 同じ記録から両経路が同一のブロック列を作ることを検証し、両実装が食い違う（ライブ再接続時と
// オフライン閲覧時で表示が変わる）ことを防ぐ。
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  prepareTranscriptRecords,
  type ChatRecord,
} from '@qwen-code/qwen-code-core';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { projectChatRecordsToDaemonTranscript } from '@qwen-code/sdk/daemon/transcript';
import { finalizeOfflineDaemonTranscriptState } from '@qwen-code/sdk/daemon/ui/transcript';
import type { DaemonEvent } from '@qwen-code/sdk/daemon/types';
import { describe, expect, it } from 'vitest';
import { HistoryReplayer } from './history-replayer.js';
import type { SessionEmitterContext } from './types.js';

describe('HistoryReplayer projection conformance', () => {
  it('matches the SDK offline projection for the same prepared records', async () => {
    // 【補足】最小のやり取り: ユーザー発話 → モデルの思考（thought）+ ツール呼び出し（read_file）→ ツール結果。
    // parentUuid で親子関係を張った 3 件の記録（下の record() ヘルパーで生成）。
    const records = [
      record('user', null, 'user', {
        role: 'user',
        parts: [{ text: 'hello' }],
      }),
      record('assistant', 'user', 'assistant', {
        role: 'model',
        parts: [
          { text: 'checking', thought: true },
          {
            functionCall: {
              id: 'call-1',
              name: 'read_file',
              args: { path: '/tmp/a' },
            },
          },
        ],
      }),
      {
        ...record('result', 'assistant', 'tool_result', {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        }),
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: 'contents',
        },
      },
    ];

    // 【補足】(B) SDK 側の直接投影。比較の正解データになる。
    const projection = projectChatRecordsToDaemonTranscript(records);
    // 【補足】(A) CLI 側。prepareTranscriptRecords（コア）で記録を整えてから HistoryReplayer に流し、
    // 送られた SessionUpdate を配列に溜める。config を持たない SessionEmitterContext を使う点は
    // 保存済みセッションの直接リプレイ経路と同じ。
    const prepared = prepareTranscriptRecords(records);
    const updates: SessionUpdate[] = [];
    const context: SessionEmitterContext = {
      sessionId: 'session-1',
      sendUpdate: async (update) => {
        updates.push(update);
      },
    };
    await new HistoryReplayer(context).replay(
      prepared.records as readonly ChatRecord[] as ChatRecord[],
    );

    // 【補足】溜めた更新をデーモンイベント（type: 'session_update'）に包み、正規化してから reducer で
    // 順に畳み込む（Redux 風の state = reduce(state, event)）。maxBlocks を最大にして切り捨てを無効化し、
    // now を 0 に固定して時刻依存を排除している。
    let state = createDaemonTranscriptState({
      maxBlocks: Number.MAX_SAFE_INTEGER,
      now: 0,
    });
    for (const update of updates) {
      const event: DaemonEvent = {
        v: 1,
        type: 'session_update',
        data: { update },
      };
      state = reduceDaemonTranscriptEvents(state, normalizeDaemonEvent(event), {
        maxBlocks: Number.MAX_SAFE_INTEGER,
        now: 0,
      });
    }

    // 【補足】オフライン表示向けに状態を確定してから比較する（finalizeOfflineDaemonTranscriptState は
    // packages/sdk-typescript/src/daemon/ui/transcript.ts にあり、書きかけのアシスタントブロックを閉じ、
    // アクティブなユーザーブロック指定を外して凍結（freeze）したコピーを返す）。
    expect(finalizeOfflineDaemonTranscriptState(state).blocks).toEqual(
      projection.blocks,
    );
  });
});

// 【補足】テスト用の ChatRecord（セッション記録 JSONL の 1 行に相当）を作るヘルパー。
// セッション ID・時刻・cwd などは固定値にして、比較を決定的（deterministic）にしている。
function record(
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant' | 'tool_result',
  message: Record<string, unknown>,
): Record<string, unknown> {
  return {
    uuid,
    parentUuid,
    sessionId: 'session-1',
    timestamp: '2026-07-14T00:00:00.000Z',
    type,
    cwd: '/tmp',
    version: '1',
    message,
  };
}

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transcript-replay.ts が提供する「実行ライフサイクル（execution
// lifecycle）」の再生処理を検証するテスト。
// - 対象: createTranscriptReplayMachine()（保存済みトランスクリプト記録を ACP の SessionUpdate
//   フレームへ変換するジェネレーター）、parseExecutionLifecycle()（記録内のライフサイクルの検証）、
//   createTranscriptExecutionLifecycleUpdate()/createTranscriptHookLifecycleUpdate()（空テキストの
//   チャンクに `_meta` を載せたフレームの生成）。
// - ライフサイクル情報は system 記録（subtype: 'ui_telemetry'）に入っており、再生機の
//   includeTiming オプションが true のときだけフレーム化される。
// - 確認の要点: (1) 秘密情報（フックのコマンド文字列など）が漏れない、(2) 本文テキストを持たない
//   「不活性（inert）」なメタデータとして出る、(3) 不正な記録は黙って捨てられる。
import { describe, expect, it } from 'vitest';
import {
  createTranscriptExecutionLifecycleUpdate,
  createTranscriptHookLifecycleUpdate,
  createTranscriptReplayMachine,
  parseExecutionLifecycle,
  type TranscriptExecutionLifecycle,
} from './transcript-replay.js';
import type { TranscriptRecordInput } from '@qwen-code/qwen-code-core/transcriptRecords';

// 【補足】テストで使い回す「開始（phase: 'started'）」状態のモデルリクエストのライフサイクル。
// `: TranscriptExecutionLifecycle` の型注釈により、ユニオン型のうち started 側の形に合っているかを
// コンパイル時に確認している。
const started: TranscriptExecutionLifecycle = {
  v: 1,
  kind: 'request',
  executionId: 'exec',
  sessionId: 'session',
  promptId: 'prompt',
  model: 'model',
  startedAt: 100,
  phase: 'started',
};
// 【補足】ui_telemetry の system 記録を作るヘルパー。既定の 'event.name' は 'request_lifecycle' で、
// 引数のスプレッド（`...event`）が後に来るため、呼び出し側が 'event.name' を上書きできる
// （下の hook のテストで 'hook_lifecycle' に差し替えている）。
const record = (event: Record<string, unknown>): TranscriptRecordInput => ({
  uuid: 'record',
  parentUuid: null,
  sessionId: 'session',
  type: 'system',
  timestamp: '2026-10-09T00:00:00Z',
  subtype: 'ui_telemetry',
  systemPayload: {
    uiEvent: { 'event.name': 'request_lifecycle', ...event },
  },
});

describe('execution lifecycle replay', () => {
  // 【補足】フックのライフサイクル記録を再生すると、許可されたフィールドだけを持つ hookLifecycle
  // メタデータ 1 件になること、記録に混入した command（'SECRET'）がフレームのどこにも出ないこと、
  // includeTiming を指定しない再生（テキストエクスポート相当）では何も出ないことを確認する。
  // 【補足】`as const` はリテラル型（'hook' など）に固定する TypeScript 構文で、string に広がると
  // HookLifecycleEvent の型に合わなくなるため付けている。
  it('replays safe hook records as inert metadata and excludes them from text exports', () => {
    const hook = {
      v: 1 as const,
      kind: 'hook' as const,
      runtimeId: 'runtime',
      executionId: 'hook',
      sessionId: 'session',
      promptId: 'turn',
      agentId: null,
      eventName: 'Stop',
      hookType: 'command' as const,
      name: 'safe',
      source: 'user' as const,
      startedAt: 100,
      phase: 'started' as const,
    };
    const input = record({
      ...hook,
      'event.name': 'hook_lifecycle',
      command: 'SECRET',
    });
    const frames = [
      ...createTranscriptReplayMachine({ includeTiming: true }).project(input),
    ];
    expect(frames).toHaveLength(1);
    expect(frames[0]?.update).toMatchObject(
      createTranscriptHookLifecycleUpdate(hook),
    );
    expect(JSON.stringify(frames)).not.toContain('SECRET');
    expect([...createTranscriptReplayMachine().project(input)]).toEqual([]);
  });

  // 【補足】生成されるフレームが空テキストの agent_message_chunk で、`_meta.executionLifecycle` だけを
  // 持ち、usage（トークン使用量）や timing を含まないことを確認する。UI 側で本文やコスト集計に
  // 混ざらないようにするための検証。
  it('constructs inert frames without usage or timing', () => {
    expect(createTranscriptExecutionLifecycleUpdate(started)).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: { executionLifecycle: started },
    });
    const meta = createTranscriptExecutionLifecycleUpdate(started)._meta;
    expect(meta).not.toHaveProperty('usage');
    expect(meta).not.toHaveProperty('timing');
  });
  // 【補足】includeTiming: true を明示したときだけライフサイクルがフレーム化され、既定（未指定）では
  // 出ないこと、また未知のバージョン（v: 2）の記録は捨てられることを確認する（前方互換のため、
  // 解釈できない形式は表示しない）。
  it('projects valid lifecycle only when includeTiming is explicit', () => {
    const enabled = [
      ...createTranscriptReplayMachine({ includeTiming: true }).project(
        record(started),
      ),
    ];
    expect(enabled).toHaveLength(1);
    expect(enabled[0]?.update).toMatchObject({
      _meta: { executionLifecycle: started },
    });
    expect([
      ...createTranscriptReplayMachine().project(record(started)),
    ]).toEqual([]);
    expect([
      ...createTranscriptReplayMachine({ includeTiming: true }).project(
        record({ ...started, v: 2 }),
      ),
    ]).toEqual([]);
  });
  // 【補足】parseExecutionLifecycle() の検証規則を確認する:
  // - outcome: 'interrupted' + reason: 'consumer_closed' の終了記録は受理される。
  // - model が空文字なら不正（undefined）。
  // - endedAt（99）が startedAt（100）より前になる終了記録は不正。
  it('rejects invalid and accepts recorded interrupted terminal', () => {
    expect(
      parseExecutionLifecycle({
        ...started,
        phase: 'ended',
        endedAt: 140,
        durationMs: 40,
        outcome: 'interrupted',
        reason: 'consumer_closed',
      }),
    ).toMatchObject({ outcome: 'interrupted' });
    expect(parseExecutionLifecycle({ ...started, model: '' })).toBeUndefined();
    expect(
      parseExecutionLifecycle({
        ...started,
        phase: 'ended',
        endedAt: 99,
        durationMs: 0,
        outcome: 'error',
      }),
    ).toBeUndefined();
  });
});

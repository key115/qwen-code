/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  createTranscriptReplayMachine,
  createTranscriptToolLifecycleUpdate,
  parseToolLifecycle,
  type TranscriptToolLifecycle,
} from './transcript-replay.js';
import type { TranscriptRecordInput } from '@qwen-code/qwen-code-core/transcriptRecords';
// 【補足】このファイルの役割: packages/acp-bridge/src/transcript-replay.ts のうち、ツール実行ライフサイクル
// （tool_lifecycle テレメトリ）の再生処理の単体テスト。セッション記録（transcript）に残った
// ui_telemetry 記録の tool_lifecycle イベントを、ACP の tool_call_update（`_meta.toolLifecycle` 付き）へ
// 変換する流れを確認する。再生マシンは packages/cli/src/acp-integration/session/history-replayer.ts や
// packages/sdk-typescript/src/daemon/ui/chat-record-transcript.ts から使われる。
// 【補足】started: 実行開始フェーズの正しいライフサイクル値（以降のテストの基準データ）。
const started: TranscriptToolLifecycle = {
  v: 1,
  kind: 'tool',
  sessionId: 's',
  executionId: 'e',
  callId: 'c',
  toolName: 'shell',
  phase: 'started',
  executionStatus: 'running',
  startedAt: 100,
};
// 【補足】ライフサイクル値を、記録ファイル上の形（type: 'system' / subtype: 'ui_telemetry' の
// systemPayload.uiEvent に 'event.name': 'tool_lifecycle' を付けたもの）に包むヘルパー。
const record = (event: unknown): TranscriptRecordInput => ({
  uuid: 'r',
  parentUuid: null,
  sessionId: 's',
  type: 'system',
  timestamp: '2026-10-10T00:00:00Z',
  subtype: 'ui_telemetry',
  systemPayload: {
    uiEvent: {
      ...(event as Record<string, unknown>),
      'event.name': 'tool_lifecycle',
    },
  },
});
describe('tool lifecycle replay', () => {
  // 【補足】次の 3 点を確認する:
  // 1. 生成される更新はメタデータ（_meta.toolLifecycle）だけで、status / content を持たない
  //    （ツールカードの状態や本文を上書きしないため）。
  // 2. 再生マシンは includeTiming が false（既定）なら何も出さず、true のときだけ 1 件出す
  //    （一括 session/load 再生の更新数上限を圧迫しないため）。
  // 3. 未知のバージョン（v: 2）は parseToolLifecycle で弾かれ、出力されない。
  it('emits metadata without card content/status, gated by includeTiming', () => {
    const update = createTranscriptToolLifecycleUpdate(started);
    expect(update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c',
      _meta: { toolLifecycle: started },
    });
    expect(update).not.toHaveProperty('status');
    expect(update).not.toHaveProperty('content');
    expect([
      ...createTranscriptReplayMachine().project(record(started)),
    ]).toEqual([]);
    const result = [
      ...createTranscriptReplayMachine({ includeTiming: true }).project(
        record(started),
      ),
    ];
    expect(result).toHaveLength(1);
    expect(result[0]?.update).toMatchObject(update);
    expect([
      ...createTranscriptReplayMachine({ includeTiming: true }).project(
        record({ ...started, v: 2 }),
      ),
    ]).toEqual([]);
  });
  // 【補足】モデルが同じツール呼び出し id（'c'）を 2 回使った場合、再生マシンは 2 回目を 'c:2' のように
  // 改名して別カードにする。ライフサイクル記録は生の id 'c' を持つので、executionId ごとに
  // 正しい出現（1 回目 / 2 回目）へ対応付けられることを確認する。さらに snapshot() を JSON で往復させた
  // 状態から新しいマシンを作り（ページ跨ぎの再生を模擬）、終了フェーズの記録も 2 回目の改名後 id に
  // 解決されることを確認する。
  it('keeps repeated raw IDs bound to separate occurrences across carried replay pages', () => {
    const machine = createTranscriptReplayMachine({ includeTiming: true });
    const assistant = (uuid: string): TranscriptRecordInput => ({
      uuid,
      parentUuid: null,
      sessionId: 's',
      type: 'assistant',
      timestamp: '2026-10-10T00:00:00Z',
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'c', name: 'shell', args: {} } }],
      },
    });
    // 【補足】`!` は非 null アサーション（TypeScript に「undefined ではない」と伝えるだけで実行時チェックはない）。
    const first = [...machine.project(assistant('a'))][0]!.update;
    const second = [...machine.project(assistant('b'))][0]!.update;
    const firstStart = [...machine.project(record(started))][0]!.update;
    const secondStart = [
      ...machine.project(record({ ...started, executionId: 'next' })),
    ][0]!.update;
    expect(firstStart).toHaveProperty(
      'toolCallId',
      (first as { toolCallId: string }).toolCallId,
    );
    expect(secondStart).toHaveProperty(
      'toolCallId',
      (second as { toolCallId: string }).toolCallId,
    );
    const carried = createTranscriptReplayMachine({
      includeTiming: true,
      initialState: JSON.parse(JSON.stringify(machine.snapshot())),
    });
    const terminal = [
      ...carried.project(
        record({
          ...started,
          executionId: 'next',
          phase: 'ended',
          executionStatus: 'success',
          endedAt: 120,
          executionDurationMs: 20,
          outcome: 'success',
        }),
      ),
    ][0]!.update;
    expect(terminal).toHaveProperty(
      'toolCallId',
      (second as { toolCallId: string }).toolCallId,
    );
    expect(terminal._meta?.['toolLifecycle']).toMatchObject({
      callId: 'c',
      executionId: 'next',
    });
  });
  // 【補足】executionStatus: 'not_started'（実行されずに終わった）なのに startedAt を持つ矛盾した値は
  // 拒否（undefined）し、startedAt を除いた正しい形なら受理することを確認する。
  // 分割代入 `{ startedAt: _start, ...identity }` で startedAt だけを取り除いた残りを identity に得ている
  // （先頭 `_` は未使用変数の lint 回避の慣習）。
  it('rejects made-up execution timings and permits explicit not-started terminal', () => {
    expect(
      parseToolLifecycle({
        ...started,
        phase: 'ended',
        executionStatus: 'not_started',
        endedAt: 120,
        outcome: 'cancelled',
      }),
    ).toBeUndefined();
    const { startedAt: _start, ...identity } = started;
    expect(
      parseToolLifecycle({
        ...identity,
        phase: 'ended',
        executionStatus: 'not_started',
        endedAt: 120,
        outcome: 'cancelled',
      }),
    ).toMatchObject({ executionStatus: 'not_started' });
  });
});

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { normalizeDaemonEvent } from '../src/daemon/ui/normalizer.js';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '../src/daemon/ui/transcript.js';
import { describe, expect, it } from 'vitest';
import {
  createToolLifecycleState,
  extractToolLifecycle,
  reduceToolLifecycle,
} from '../src/daemon/ui/tool-lifecycle.js';
// 【補足】このファイルの役割: ツール実行ライフサイクル（`_meta.toolLifecycle`）まわりのテスト。
// 対象は 3 つ:
//   - src/daemon/ui/normalizer.ts の normalizeDaemonEvent(): デーモンの生イベント → UI 用イベント
//   - src/daemon/ui/transcript.ts の reduceDaemonTranscriptEvents(): UI イベント → チャット表示ブロック
//   - src/daemon/ui/tool-lifecycle.ts の extractToolLifecycle()/reduceToolLifecycle():
//     ライフサイクル情報の検証と、実行単位ごとの状態集約
// メタデータだけの更新でチャットのカードが増えたり上書きされたりしないこと、
// 不正な値を弾くこと、リプレイ/ライブの順序違いや重複・矛盾を正しく扱うことを確認する。

// 【補足】テスト用の基準データ。started は「実行開始」、ended は「実行終了」のイベント。
// ended は executionStatus='success'（実行自体は成功）なのに outcome='error'
// （ツール呼び出しとしては失敗）という、2 つが独立していることを示す組み合わせにしている。
const started = {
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
const ended = {
  ...started,
  phase: 'ended',
  executionStatus: 'success',
  endedAt: 120,
  executionDurationMs: 20,
  outcome: 'error',
};
// 【補足】ライフサイクル情報を ACP の tool_call_update 通知に包むヘルパー。
const frame = (event: unknown) => ({
  sessionUpdate: 'tool_call_update',
  toolCallId: 'c',
  _meta: { toolLifecycle: event },
});
describe('tool lifecycle', () => {
  // 【補足】status/title を持たない「メタデータだけ」の更新は、チャットに新しいカードを
  // 作らないこと（未知バージョン v=2 も含む）を確認する。v=1 の場合はツール名だけを
  // 伝える tool.update（nameOnly: true）になり、v=2 は何も生成されない。
  // status 等の本来の更新が一緒に来た場合は通常どおり 1 件のイベントになる。
  it('does not create or overwrite Chat cards for metadata-only updates, including unknown versions', () => {
    for (const payload of [started, { ...started, v: 2 }]) {
      const events = normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: frame(payload) },
      });
      // A recognised lifecycle frame carries the late name for an existing
      // block; neither case may create a card.
      // 認識できるライフサイクルフレームは、既存ブロックに後から判明したツール名を
      // 伝えるだけのもの。どちらのケースでもカードを新規作成してはならない。
      expect(
        reduceDaemonTranscriptEvents(createDaemonTranscriptState(), events)
          .blocks,
      ).toHaveLength(0);
    }
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: frame({ ...started, v: 2 }) },
      }),
    ).toEqual([]);
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: frame(started) },
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'tool.update',
        toolCallId: 'c',
        toolName: 'shell',
        nameOnly: true,
      }),
    ]);
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            ...frame(started),
            status: 'completed',
            title: 'Output retained',
          },
        },
      }),
    ).toHaveLength(1);
  });
  // 【補足】title が無く status だけを持つ更新でも、ライフサイクル情報の toolName から
  // カードのツール名が決まることを確認する。
  it('names a status-bearing frame from the lifecycle metadata alone', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c',
          status: 'completed',
          _meta: { toolLifecycle: { ...ended, toolName: 'read_file' } },
        },
      },
    });
    const { blocks } = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: 'tool', toolName: 'read_file' });
  });
  // 【補足】extractToolLifecycle() の検証ルールの確認。
  // 不正として undefined になる例: 未知バージョン、開始時刻が Infinity、started なのに
  // endedAt がある、終了が開始より前、実行時間が負、開始済みなのに not_started。
  // 一方、「実行されずに終わった」正しい形（開始時刻なし + not_started）はそのまま通る。
  it('validates execution boundaries and preserves independent call outcome', () => {
    expect(extractToolLifecycle(frame(ended))).toMatchObject({
      executionStatus: 'success',
      outcome: 'error',
    });
    for (const event of [
      { ...started, v: 2 },
      { ...started, startedAt: Infinity },
      { ...started, endedAt: 120 },
      { ...ended, endedAt: 99 },
      { ...ended, executionDurationMs: -1 },
      { ...ended, executionStatus: 'not_started' },
    ])
      expect(extractToolLifecycle(frame(event))).toBeUndefined();
    const noExecution = {
      v: 1,
      kind: 'tool',
      sessionId: 's',
      executionId: 'n',
      callId: 'c',
      toolName: 'shell',
      phase: 'ended',
      executionStatus: 'not_started',
      endedAt: 120,
      outcome: 'cancelled',
    };
    expect(extractToolLifecycle(frame(noExecution))).toEqual(noExecution);
  });
  // 【補足】reduceToolLifecycle() の状態遷移ルールの確認:
  //   - リプレイ（過去履歴の再生）で started だけなら status は 'unknown'（実行中と断定しない）
  //   - 一度 ended（終端）になったら、後から started が来ても状態は変わらない（sticky）
  //   - 同じ ended の重複は状態オブジェクトを同一参照のまま返す（無駄な再描画を防ぐ）
  //   - outcome が食い違う ended は、最初の値を保ったまま conflicted: true にする
  //   - 終端が先に届き started が後から来ても、終端が維持される
  it('keeps replay unknown, terminals sticky, duplicates inert and conflicts explicit', () => {
    let state = reduceToolLifecycle(
      createToolLifecycleState(),
      frame(started),
      { source: 'replay' },
    );
    expect([...state.entries.values()][0]?.status).toBe('unknown');
    state = reduceToolLifecycle(state, frame(ended), { source: 'live' });
    expect(reduceToolLifecycle(state, frame(started), { source: 'live' })).toBe(
      state,
    );
    expect(reduceToolLifecycle(state, frame(ended), { source: 'replay' })).toBe(
      state,
    );
    const conflict = reduceToolLifecycle(
      state,
      frame({ ...ended, outcome: 'success' }),
      { source: 'live' },
    );
    expect([...conflict.entries.values()][0]).toMatchObject({
      event: ended,
      conflicted: true,
    });
    const terminalFirst = reduceToolLifecycle(
      createToolLifecycleState(),
      frame(ended),
      { source: 'replay' },
    );
    expect(
      reduceToolLifecycle(terminalFirst, frame(started), { source: 'live' }),
    ).toBe(terminalFirst);
  });
  // 【補足】「実行開始を観測した」と「実行されなかった（not_started）」は両立しないので、
  // どちらの順で届いても conflicted になることを確認する。
  it('marks not-started versus observed execution as conflicting in either arrival order', () => {
    // 【補足】分割代入（destructuring）で startedAt を除いた残りを base に取り出している。
    const { startedAt: _start, ...base } = started;
    const notStarted = {
      ...base,
      phase: 'ended',
      executionStatus: 'not_started',
      endedAt: 120,
      outcome: 'cancelled',
    };
    for (const pair of [
      [started, notStarted],
      [notStarted, started],
    ]) {
      let state = createToolLifecycleState();
      for (const event of pair)
        state = reduceToolLifecycle(state, frame(event), { source: 'replay' });
      expect([...state.entries.values()][0]?.conflicted).toBe(true);
    }
  });
  // 【補足】同じ callId でも、セッション・サブエージェント・実行 ID（executionId）が違えば
  // 別エントリとして管理されること、そしてエントリ数が上限 256 件で打ち切られ
  // メモリが無制限に増えないことを確認する。
  it('isolates owner, subagent and occurrences with reused call IDs and bounds memory', () => {
    let state = createToolLifecycleState();
    for (const event of [
      started,
      { ...started, subagentId: 'child' },
      { ...started, sessionId: 'other' },
      { ...started, executionId: 'next-round' },
    ])
      state = reduceToolLifecycle(state, frame(event), { source: 'live' });
    expect(state.entries.size).toBe(4);
    for (let i = 0; i < 300; i++)
      state = reduceToolLifecycle(
        state,
        frame({ ...started, executionId: `${i}` }),
        { source: 'replay' },
      );
    expect(state.entries.size).toBe(256);
  });
});

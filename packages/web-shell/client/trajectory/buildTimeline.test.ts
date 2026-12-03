/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { buildTimeline } from './buildTimeline';
import type {
  Trajectory,
  TrajectoryRequestRow,
  TrajectoryRow,
  TrajectoryTiming,
  TrajectoryToolRow,
  TrajectoryTurn,
} from './types';

// 【補足】このファイルの役割: trajectory/buildTimeline.ts の buildTimeline() を検証する。
// 「トラジェクトリ（trajectory）」とは、エージェントの 1 セッションで起きた出来事（ユーザー入力、LLM への
// リクエスト、ツール呼び出し、サブエージェントの動作など）を時系列に並べたもので、Web Shell の
// トラジェクトリパネル（client/components/artifacts/TrajectoryPanel.tsx）で表示される。
// buildTimeline() はその行（rows）から、横軸が時間のタイムライン図（ガントチャート風の帯）のモデルを作る。
// - レーン（lane）: 0 = メインセッションの LLM リクエスト、1 = ツール呼び出し、2 = サブエージェントのリクエスト
// - モード: 'active'（何も動いていない待ち時間を軸から切り取る）と 'clock'（実時間のまま）
// - 開始時刻が記録されていない行は推測で描かず、droppedRows として数だけ数える
// 【補足】数値リテラルの `_` は桁区切り（Java と同じ）。BASE はエポックミリ秒の適当な基準時刻。

const BASE = 1_760_000_000_000;

// 【補足】以下 request / tool / message はテスト用の行（TrajectoryRow）を作るファクトリ。
// over で一部のフィールドだけ上書きできる。tool() は timing が undefined なら timing プロパティ自体を付けない
// （＝実行中、または時間が記録されていないツール呼び出しを表す）。
function request(
  key: string,
  timing: TrajectoryTiming,
  over: Partial<TrajectoryRequestRow> = {},
): TrajectoryRequestRow {
  return {
    kind: 'request',
    key,
    turnIndex: 1,
    depth: 0,
    status: 'ok',
    timing,
    ...over,
  };
}

function tool(
  key: string,
  timing: TrajectoryTiming | undefined,
  over: Partial<TrajectoryToolRow> = {},
): TrajectoryToolRow {
  const block: DaemonToolTranscriptBlock = {
    id: key,
    kind: 'tool',
    toolCallId: key,
    title: `Tool ${key}`,
    status: 'completed',
    toolName: 'read_file',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    sourceRecordIds: [key],
  };
  return {
    kind: 'tool',
    key,
    turnIndex: 1,
    depth: 0,
    block,
    ...(timing ? { timing } : {}),
    ...over,
  };
}

function message(key: string): TrajectoryRow {
  const block: DaemonTextTranscriptBlock = {
    id: key,
    kind: 'assistant',
    text: 'hi',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  return {
    kind: 'message',
    key,
    turnIndex: 1,
    depth: 0,
    block,
    thought: false,
  };
}

/** Rows grouped into turns; each inner array is one turn. （ターンごとにまとめた行。内側の配列 1 つが 1 ターン） */
// 【補足】可変長引数（...turnRows）で受け取った行の配列群から Trajectory を組み立てる。
// ターン（turn）とは「ユーザーの 1 回の入力から、エージェントの応答が終わるまで」の単位。
function trajectoryOf(...turnRows: TrajectoryRow[][]): Trajectory {
  const rows = turnRows.flat();
  const turns: TrajectoryTurn[] = turnRows.map((group, i) => ({
    index: i + 1,
    rowKeys: group.map((row) => row.key),
    requestCount: 0,
    toolCount: 0,
    requestMs: 0,
    partial: false,
  }));
  return {
    turns,
    rows,
    rowIndexByKey: new Map(rows.map((row, i) => [row.key, i])),
  };
}

describe('buildTimeline', () => {
  // 【補足】メッセージ行は帯を持たないので描かれず、リクエスト・ツール・サブエージェント（depth: 1）の
  // リクエストがそれぞれレーン 0 / 1 / 2 に振り分けられることを確認する。
  // 末尾の `!` は「戻り値は undefined ではない」という非 null アサーション。
  it('puts requests, tools and subagent requests on their own lanes', () => {
    const model = buildTimeline(
      trajectoryOf([
        message('m'),
        request('r', { startedAt: BASE, durationMs: 100 }),
        tool('t', { startedAt: BASE + 100, durationMs: 50 }),
        request(
          's',
          { startedAt: BASE + 110, durationMs: 20 },
          { depth: 1, subagentId: 'general-purpose-t' },
        ),
      ]),
    )!;

    expect(model.spans.map((span) => [span.rowKey, span.lane])).toEqual([
      ['r', 0],
      ['t', 1],
      ['s', 2],
    ]);
  });

  // 【補足】開始時刻（startedAt）が無い古いツール記録は描かずに droppedRows に数え、
  // timing 自体が無い実行中のツールは数にも入れない（1 件だけ dropped）ことを確認する。
  it('draws nothing it would have to guess a start for', () => {
    const model = buildTimeline(
      trajectoryOf([
        request('r', { startedAt: BASE, durationMs: 100 }),
        tool('old', { durationMs: 35 }),
        tool('running', undefined),
      ]),
    )!;

    expect(model.spans.map((span) => span.rowKey)).toEqual(['r']);
    expect(model.droppedRows).toBe(1);
  });

  // 【補足】描ける帯が 1 本も無ければ、空のモデルではなく undefined を返す（UI 側でタイムライン自体を出さない）。
  it('has no model when nothing recorded a start', () => {
    expect(
      buildTimeline(
        trajectoryOf([tool('old', { durationMs: 35 }), message('m')]),
      ),
    ).toBeUndefined();
  });

  // 【補足】既定の 'active' モードでは、ターン 1 の終わり（1020ms）からターン 2 の開始（61000ms）までの
  // 約 1 分の待ち時間が軸から切り取られ、r2 が 1020ms から始まるように詰められることを確認する。
  it('cuts the idle time between turns out of the axis', () => {
    const model = buildTimeline(
      trajectoryOf(
        [
          request('r1', { startedAt: BASE, durationMs: 1000 }),
          tool('t1', { startedAt: BASE + 1000, durationMs: 20 }),
        ],
        [request('r2', { startedAt: BASE + 61_000, durationMs: 500 })],
      ),
    )!;

    expect(
      model.spans.map((span) => [span.rowKey, span.start, span.end]),
    ).toEqual([
      ['r1', 0, 1000],
      ['t1', 1000, 1020],
      ['r2', 1020, 1520],
    ]);
    expect(model.total).toBe(1520);
    // Nothing to leave out in this mode, so all of the domain is activity.
    // このモードでは省くもの（待ち時間）が残っていないので、軸の全長がそのまま稼働時間になる。
    expect(model.mode).toBe('active');
    expect(model.activeMs).toBe(1520);
    expect(model.originMs).toBe(BASE);
  });

  // 【補足】並列に動いた帯が複数あっても、待ち時間（500ms〜10500ms）は 1 回だけ差し引かれることを確認する。
  // 「短い fast が終わった 110ms から隙間がある」と誤判定しないよう、長い slow が終わる 500ms までは稼働中とみなす。
  it('removes a gap once however many spans run in parallel after it', () => {
    const model = buildTimeline(
      trajectoryOf([
        request('r', { startedAt: BASE, durationMs: 100 }),
        // Two tools launched together, one long and one short, then a gap.
        // 同時に起動した 2 つのツール（長いものと短いもの）。その後に空白時間がある。
        tool('slow', { startedAt: BASE + 100, durationMs: 400 }),
        tool('fast', { startedAt: BASE + 100, durationMs: 10 }),
        // Starts inside the slow tool: no gap, no shift.
        // slow の実行中に始まる: 隙間は無いのでずらさない。
        tool('inner', { startedAt: BASE + 300, durationMs: 10 }),
        request('r2', { startedAt: BASE + 10_500, durationMs: 100 }),
      ]),
    )!;

    const at = Object.fromEntries(
      model.spans.map((span) => [span.rowKey, [span.start, span.end]]),
    );
    expect(at).toEqual({
      r: [0, 100],
      slow: [100, 500],
      fast: [100, 110],
      inner: [300, 310],
      r2: [500, 600],
    });
    expect(model.total).toBe(600);
  });

  // 【補足】TTFT（Time To First Token: 最初の出力が届くまでの時間）がリクエストの長さ以内のときだけ、
  // 帯を「最初のトークンまで」と「その後」に分ける位置（ttftEnd）を設定する。記録なし・範囲外なら分けない。
  it('splits a request at its first token only when that is inside it', () => {
    const model = buildTimeline(
      trajectoryOf([
        request('ok', { startedAt: BASE, durationMs: 1000, ttftMs: 400 }),
        request('none', { startedAt: BASE + 1000, durationMs: 1000 }),
        request('over', {
          startedAt: BASE + 2000,
          durationMs: 1000,
          ttftMs: 1500,
        }),
      ]),
    )!;

    const ttft = Object.fromEntries(
      model.spans.map((span) => [span.rowKey, span.ttftEnd]),
    );
    expect(ttft).toEqual({ ok: 400, none: undefined, over: undefined });
  });

  it('marks where each later turn starts, and not the first', () => {
    const model = buildTimeline(
      trajectoryOf(
        [request('r1', { startedAt: BASE, durationMs: 100 })],
        [message('m2')],
        [
          tool('t3', { startedAt: BASE + 5000, durationMs: 10 }),
          request('r3', { startedAt: BASE + 4000, durationMs: 50 }),
        ],
      ),
    )!;

    // Turn 2 drew nothing; turn 3 starts at its earliest span, not its first row.
    // ターン 2 は何も描いていない。ターン 3 の区切りは「最初の行」ではなく「最も早く始まった帯」の位置になる。
    // 【補足】最初のターンには区切り線を付けない。ターン 3 では r3（4000ms 開始）が t3 より早いので、
    // 待ち時間を詰めた後の r3 の開始位置 100ms が区切りになる。
    expect(model.turnMarks).toEqual([{ turnIndex: 3, at: 100 }]);
  });

  // 【補足】status: 'error' のリクエストと toolStatus: 'error' のツールが error: true（赤表示用）になることを確認する。
  it('marks failed requests and failed tools', () => {
    const model = buildTimeline(
      trajectoryOf([
        request(
          'bad',
          { startedAt: BASE, durationMs: 10 },
          { status: 'error' },
        ),
        tool(
          't-bad',
          { startedAt: BASE + 10, durationMs: 10 },
          { toolStatus: 'error' },
        ),
        tool(
          't-ok',
          { startedAt: BASE + 20, durationMs: 10 },
          { toolStatus: 'success' },
        ),
      ]),
    )!;

    expect(model.spans.map((span) => [span.rowKey, span.error])).toEqual([
      ['bad', true],
      ['t-bad', true],
      ['t-ok', false],
    ]);
  });

  // 【補足】所要時間 0ms のツールも「記録あり」なので捨てずに帯として残す。
  it('keeps a zero-length tool that succeeded', () => {
    const model = buildTimeline(
      trajectoryOf([tool('z', { startedAt: BASE, durationMs: 0 })]),
    )!;
    expect(model.spans).toMatchObject([{ rowKey: 'z', start: 0, end: 0 }]);
  });

  // 【補足】開始時刻が同じ帯はレーン番号順（リクエストが先）に並び、同じ入力なら毎回同じ結果になる（決定的）ことを確認する。
  it('orders ties by lane and gives the same answer twice', () => {
    const trajectory = trajectoryOf([
      tool('t', { startedAt: BASE, durationMs: 10 }),
      request('r', { startedAt: BASE, durationMs: 10 }),
    ]);
    const first = buildTimeline(trajectory)!;
    expect(first.spans.map((span) => span.rowKey)).toEqual(['r', 't']);
    expect(buildTimeline(trajectory)).toEqual(first);
  });

  // 【補足】'clock' モード（実時間軸）のテスト群。待ち時間を軸に残し、total は全体の長さ、
  // activeMs は「少なくとも 1 本の帯が動いていた時間」の合計になる。
  describe('clock mode', () => {
    /** A request and its tool, then a minute of nothing, then a request. （リクエストとそのツール、1 分間何もない時間、そしてもう 1 つのリクエスト） */
    const twoTurns = () =>
      trajectoryOf(
        [
          request('r1', { startedAt: BASE, durationMs: 1000 }),
          tool('t1', { startedAt: BASE + 1000, durationMs: 250 }),
        ],
        [request('r2', { startedAt: BASE + 60_000, durationMs: 500 })],
      );

    it('leaves the idle time between turns on the axis', () => {
      const model = buildTimeline(twoTurns(), { mode: 'clock' })!;

      expect(
        model.spans.map((span) => [span.rowKey, span.start, span.end]),
      ).toEqual([
        ['r1', 0, 1000],
        ['t1', 1000, 1250],
        ['r2', 60_000, 60_500],
      ]);
      expect(model.mode).toBe('clock');
      expect(model.total).toBe(60_500);
      expect(model.activeMs).toBe(1750);
      expect(model.originMs).toBe(BASE);
    });

    // 【補足】ターン区切りの位置は、clock モードでは実時間（60000ms）、active モードでは詰めた後の位置（1250ms）になる。
    it('marks later turns where they really started', () => {
      expect(buildTimeline(twoTurns(), { mode: 'clock' })!.turnMarks).toEqual([
        { turnIndex: 2, at: 60_000 },
      ]);
      expect(buildTimeline(twoTurns())!.turnMarks).toEqual([
        { turnIndex: 2, at: 1250 },
      ]);
    });

    it('counts parallel and overlapping calls once towards activity', () => {
      const model = buildTimeline(
        trajectoryOf([
          request('r', { startedAt: BASE, durationMs: 100 }),
          tool('slow', { startedAt: BASE + 100, durationMs: 400 }),
          tool('fast', { startedAt: BASE + 100, durationMs: 10 }),
          tool('inner', { startedAt: BASE + 300, durationMs: 10 }),
          request('r2', { startedAt: BASE + 10_500, durationMs: 100 }),
        ]),
        { mode: 'clock' },
      )!;

      expect(model.total).toBe(10_600);
      // 0–500 busy, 500–10 500 idle, 10 500–10 600 busy.
      // 0〜500ms は稼働、500〜10500ms は待機、10500〜10600ms は稼働。
      // 【補足】並列・重なり合う呼び出しは重複して数えないので activeMs は 500 + 100 = 600。
      expect(model.activeMs).toBe(600);
    });

    it('starts the axis at the earliest start, whatever order the rows are in', () => {
      // A subagent's request can be listed before a main-session call that
      // started earlier than it.
      // サブエージェントのリクエストが、それより早く始まったメインセッションの呼び出しより前に並ぶことがある。
      // 【補足】そのため軸の原点（originMs）は「先頭の行」ではなく「全行の中で最も早い開始時刻」にする。
      const model = buildTimeline(
        trajectoryOf([
          request('late', { startedAt: BASE + 5000, durationMs: 100 }),
          request('early', { startedAt: BASE + 2000, durationMs: 100 }),
        ]),
        { mode: 'clock' },
      )!;

      expect(model.originMs).toBe(BASE + 2000);
      expect(model.spans.map((span) => [span.rowKey, span.start])).toEqual([
        ['early', 0],
        ['late', 3000],
      ]);
    });

    it('draws nothing it would have to guess a start for, either', () => {
      const model = buildTimeline(
        trajectoryOf([
          request('r', { startedAt: BASE, durationMs: 100 }),
          tool('t', { durationMs: 50 }),
        ]),
        { mode: 'clock' },
      )!;

      expect(model.spans.map((span) => span.rowKey)).toEqual(['r']);
      expect(model.droppedRows).toBe(1);
    });
  });
});

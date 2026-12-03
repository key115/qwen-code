/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Trajectory, TrajectoryRow } from './types';

// 【補足】このファイルの役割: buildTrajectory() で作った行のうち、開始時刻と所要時間の両方が
// 記録されている LLM リクエスト/ツール呼び出しを 1 本の時間軸に並べ、ウォーターフォール（タイムライン）
// 描画用のモデル TimelineModel を作る。
// - components/artifacts/TrajectoryPanel.tsx / TrajectoryOverview.tsx / TrajectoryWaterfallCell.tsx が利用。
// - trajectory/summarizeTrajectory.ts や useTimelineViewport.ts も型・結果を参照する。

/** 0 main-session requests · 1 tool calls · 2 subagent requests. （描画レーン: 0 = メインセッションのリクエスト、1 = ツール呼び出し、2 = サブエージェントのリクエスト） */
export type TimelineLane = 0 | 1 | 2;

export interface TimelineSpan {
  /** The table row this span draws; selecting a span selects this row. （このバーが表す表の行。バーを選ぶとこの行が選択される） */
  rowKey: string;
  row: TrajectoryRow;
  lane: TimelineLane;
  /** Offset into the compressed domain, ms. （圧縮後の時間軸上のオフセット、ミリ秒） */
  start: number;
  end: number;
  /** Requests only: where the first visible output landed. （リクエストのみ: 最初の可視出力が届いた位置） */
  ttftEnd?: number;
  error: boolean;
}

/**
 * How the axis treats time in which nothing ran. `active` cuts it out, so the
 * strip answers where the running time went; `clock` keeps it, so the strip
 * answers when things ran and how long the run waited between them.
 *
 * 日本語
 * 何も実行されていない時間を時間軸でどう扱うか。`active` はそれを切り取るので、
 * 「実行時間がどこに使われたか」がわかる。`clock` は残すので、「いつ実行され、
 * 間でどれだけ待っていたか」がわかる。
 */
export type TimelineMode = 'active' | 'clock';

// 【補足】ターンの区切り線を引く位置（圧縮後の時間軸上の at）。
export interface TimelineTurnMark {
  turnIndex: number;
  at: number;
}

export interface TimelineModel {
  /** Ascending by start, then lane, then row key. （開始時刻→レーン→行キーの昇順） */
  spans: TimelineSpan[];
  turnMarks: TimelineTurnMark[];
  mode: TimelineMode;
  /**
   * Length of the domain. In `active` mode idle gaps are cut out, so this is
   * the time during which at least one request or tool was running. In
   * `clock` mode it runs from the first drawn span's start to the last one's
   * end — which is the loaded window's span, not the session's age.
   *
   * 日本語
   * 時間軸の長さ。`active` モードでは空き時間を切り取るので、少なくとも 1 つのリクエストか
   * ツールが動いていた時間になる。`clock` モードでは最初に描くバーの開始から最後のバーの終了まで
   * ——つまり読み込んだウィンドウの範囲であり、セッションの経過時間ではない。
   */
  total: number;
  /**
   * Time during which at least one drawn span was running. Equal to `total` in
   * `active` mode.
   *
   * 日本語
   * 描画するバーのうち少なくとも 1 つが実行中だった時間。`active` モードでは `total` と等しい。
   */
  activeMs: number;
  /** Epoch ms of domain 0: the earliest recorded start among drawn spans. （時間軸の 0 に当たるエポックミリ秒。描画バーの中で最も早い開始時刻） */
  originMs: number;
  /**
   * Rows with a recorded duration but no recorded start — tool calls from a
   * session written before tools recorded one. Not drawn, never estimated.
   *
   * 日本語
   * 所要時間は記録されているが開始時刻が無い行の数（ツールが開始時刻を記録する前に書かれた
   * セッションのツール呼び出し）。描画せず、推定もしない。
   */
  droppedRows: number;
}

// 【補足】圧縮前（エポックミリ秒）のバー情報。buildTimeline() 内部でのみ使う。
interface RawSpan {
  row: TrajectoryRow;
  lane: TimelineLane;
  start: number;
  durationMs: number;
  firstVisibleOffsetMs?: number;
  error: boolean;
}

// 【補足】行をバーに変換する。戻り値は 3 種類:
//   RawSpan = 描画できる / 'dropped' = 所要時間はあるが開始時刻が無い（数だけ数える）/
//   undefined = そもそもバーにならない行（ユーザー発言・メッセージ・タイミング無しのツール等）。
// ttft（最初の可視出力までの時間）は 0〜所要時間の範囲に収まるときだけ使う。
function toRawSpan(row: TrajectoryRow): RawSpan | 'dropped' | undefined {
  if (row.kind === 'request') {
    const {
      startedAt,
      durationMs,
      ttftMs,
      firstVisibleOffsetMs = ttftMs,
    } = row.timing;
    if (startedAt === undefined) return 'dropped';
    return {
      row,
      lane: row.depth > 0 ? 2 : 0,
      start: startedAt,
      durationMs,
      ...(firstVisibleOffsetMs !== undefined &&
      firstVisibleOffsetMs >= 0 &&
      firstVisibleOffsetMs <= durationMs
        ? { firstVisibleOffsetMs }
        : {}),
      error: row.status === 'error',
    };
  }
  if (row.kind === 'tool') {
    if (row.timing === undefined) return undefined;
    const { startedAt, durationMs } = row.timing;
    if (startedAt === undefined) return 'dropped';
    const status = row.toolStatus ?? row.block.status;
    return {
      row,
      lane: 1,
      start: startedAt,
      durationMs,
      error: status === 'error' || status === 'failed',
    };
  }
  return undefined;
}

/**
 * Project the rows that recorded both a start and a duration onto one time
 * axis — with the idle stretches between them cut out (`active`, the default)
 * or left in (`clock`).
 *
 * Only measured values are drawn. A row without a start is left off rather
 * than placed next to its neighbours: a bar in the wrong place reads as a fact.
 * Returns `undefined` when nothing in the window can be drawn.
 *
 * 日本語
 * 開始時刻と所要時間の両方が記録された行を 1 本の時間軸に投影する。間の空き時間は
 * 切り取る（`active`、既定）か、残す（`clock`）。
 *
 * 計測値だけを描画する。開始時刻の無い行は隣の行の近くに置いたりせず、描画から外す:
 * 間違った位置のバーは事実として読まれてしまうため。ウィンドウ内に描けるものが無ければ `undefined` を返す。
 */
export function buildTimeline(
  trajectory: Trajectory,
  options: { mode?: TimelineMode } = {},
): TimelineModel | undefined {
  const mode = options.mode ?? 'active';
  const raw: RawSpan[] = [];
  let droppedRows = 0;
  for (const row of trajectory.rows) {
    const span = toRawSpan(row);
    if (span === 'dropped') droppedRows += 1;
    else if (span) raw.push(span);
  }
  if (raw.length === 0) return undefined;

  raw.sort(
    (a, b) =>
      a.start - b.start ||
      a.lane - b.lane ||
      (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0),
  );

  // Walk in start order, tracking the furthest end seen. A span that starts
  // after it opens an idle gap. In `active` mode every later span shifts left
  // by the total gap so far; overlapping and parallel spans open no gap, so
  // they are never shifted twice. In `clock` mode nothing shifts past the
  // origin, and the gaps are only summed to say how much of the run was idle.
  //
  // 日本語
  // 開始順に走査し、これまでに見た最も遅い終了時刻（coveredUntil）を追う。それより後に始まる
  // バーは空き時間（idle gap）を作る。`active` モードでは後続のバーをそれまでの空き時間の合計
  // （removed）だけ左にずらす。重なったバーや並行するバーは空きを作らないので、二重にずれることはない。
  // `clock` モードでは原点より先は何もずらさず、空き時間は「どれだけアイドルだったか」を出すために合計するだけ。
  // 【補足】例: A[0–100], B[50–150], C[400–450] の場合、C の前に 250ms の空き。
  // active では C は [150–200] に描かれ total=200、clock では [400–450] のまま total=450, activeMs=200。
  const originMs = raw[0]!.start;
  const spans: TimelineSpan[] = [];
  let coveredUntil = originMs;
  let removed = originMs;
  let idleMs = 0;
  let total = 0;
  for (const span of raw) {
    if (span.start > coveredUntil) {
      idleMs += span.start - coveredUntil;
      if (mode === 'active') removed += span.start - coveredUntil;
    }
    const end = span.start + span.durationMs;
    coveredUntil = Math.max(coveredUntil, end);
    const start = span.start - removed;
    total = Math.max(total, end - removed);
    spans.push({
      rowKey: span.row.key,
      row: span.row,
      lane: span.lane,
      start,
      end: end - removed,
      ...(span.firstVisibleOffsetMs !== undefined
        ? { ttftEnd: start + span.firstVisibleOffsetMs }
        : {}),
      error: span.error,
    });
  }

  const startByKey = new Map(spans.map((span) => [span.rowKey, span.start]));
  const turnMarks: TimelineTurnMark[] = [];
  for (const turn of trajectory.turns) {
    let at: number | undefined;
    for (const key of turn.rowKeys) {
      const start = startByKey.get(key);
      if (start !== undefined && (at === undefined || start < at)) at = start;
    }
    // The domain starts where the first turn does; a line there marks nothing.
    // （時間軸は最初のターンから始まるので、位置 0 に区切り線を引いても意味がない）
    if (at !== undefined && at > 0)
      turnMarks.push({ turnIndex: turn.index, at });
  }

  return {
    spans,
    turnMarks,
    mode,
    total,
    activeMs: mode === 'active' ? total : Math.max(0, total - idleMs),
    originMs,
    droppedRows,
  };
}

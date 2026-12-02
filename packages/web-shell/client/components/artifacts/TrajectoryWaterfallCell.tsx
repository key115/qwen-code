/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: トラジェクトリ（実行履歴）テーブルの 1 行に描く「ウォーターフォール」
// バー（その行の処理が時間軸上のどこで走ったか）を描画する小さな表示専用コンポーネント。
// TrajectoryPanel.tsx の行描画から <TrajectoryWaterfallCell span total viewport range title /> として
// 使われる。span 等のデータは trajectory/buildTimeline.ts が組み立て、表示範囲（viewport）は
// trajectory/useTimelineViewport.ts、ドラッグ選択範囲（range）は trajectory/timelineRange.ts の型。
// 時間はすべて「圧縮済みドメイン」上のミリ秒オフセットで、ここでは CSS の % 位置に変換するだけ。

import type { CSSProperties } from 'react';
import type { TimelineSpan } from '../../trajectory/buildTimeline';
import type { TimelineRange } from '../../trajectory/timelineRange';
import type { TimelineViewport } from '../../trajectory/useTimelineViewport';
import styles from './TrajectoryWaterfallCell.module.css';

// 【補足】区間 [start, end] を、表示範囲 [from, from+length] に対する left/width の % に変換する。
// `satisfies CSSProperties` は「型チェックだけ行い、推論された型はそのまま残す」TS の構文
// （Java のキャストとは異なり値の型を変えない）。
function position(start: number, end: number, from: number, length: number) {
  return {
    left: `${((start - from) / length) * 100}%`,
    width: `${((end - start) / length) * 100}%`,
  } satisfies CSSProperties;
}

// 【補足】props の意味:
// - span: この行のタイムライン区間。無い行（区間を持たない行）は '—' を表示する。
// - total: タイムライン全体の長さ（ms）。viewport 未指定時の表示終端に使う。
// - viewport: ズーム／パン中の表示範囲。未指定なら全体 [0, total] を表示。
// - range: ユーザーが概要ストリップで選択した範囲。行の背景に薄く重ねて表示する。
// - title: ホバー時のツールチップ（呼び出し元ではメトリクスを ' · ' で連結した文字列）。
// 引数部分は分割代入（destructuring）と、インラインのオブジェクト型注釈を組み合わせた TS/React の定番の書き方。
export function TrajectoryWaterfallCell({
  span,
  total,
  viewport,
  range,
  title,
}: {
  span?: TimelineSpan;
  total: number;
  viewport?: TimelineViewport;
  range?: TimelineRange;
  title?: string;
}) {
  // 【補足】表示範囲 [from, to] と、その中に切り詰めた（clamp した）バーの start/end を計算する。
  const from = viewport?.start ?? 0;
  const to = viewport?.end ?? total;
  const length = to - from;
  const start = span ? Math.max(from, span.start) : 0;
  const end = span ? Math.min(to, span.end) : 0;
  // 【補足】表示判定: 範囲内に長さのある部分が残るか、または長さ 0 の区間（0 ms で終わったツール等）が
  // 表示範囲の内側（両端含む）にある場合に描画する。
  // zero は「点」として描くケース（区間長 0、または表示範囲の長さが 0）。
  // first は TTFT（最初の可視出力までの時間 = time to first token）の終端で、バー内に別色で重ねる。
  const visible =
    span &&
    (end > start ||
      (span.end === span.start && span.start >= from && span.start <= to));
  const zero = visible && (length <= 0 || span.end === span.start);
  const first =
    span?.ttftEnd === undefined ? start : Math.min(end, span.ttftEnd);
  const rangeStart = range ? Math.max(from, range.start) : 0;
  const rangeEnd = range ? Math.min(to, range.end) : 0;
  // 【補足】描画内容（JSX 内にはコメントを書けない方針のためここで説明）:
  // 1. 選択範囲 range が表示範囲と重なれば、背景に range 帯を描く。
  // 2. span が無ければ '—'、表示対象ならバーを描き、範囲外なら何も描かない（null）。
  // 3. 点表示（zero）のときは left だけ指定し、表示範囲の右端ちょうどなら data-at-end を付ける
  //    （CSS 側ではみ出さないよう位置調整するため【推測】）。
  // 4. TTFT がバーの開始より後ろにあれば、バー幅に対する比率で TTFT 部分を内側に描く。
  // data-* 属性はテスト（TrajectoryWaterfallCell.test.tsx）と CSS セレクタ用。
  // `|| undefined` は false のとき属性自体を出力しないための React の定石。
  return (
    <div
      className={styles.cell}
      aria-hidden="true"
      data-testid="trajectory-waterfall-cell"
      data-from={from}
      data-to={to}
    >
      {range && length > 0 && rangeEnd > rangeStart && (
        <span
          className={styles.range}
          data-testid="trajectory-waterfall-range"
          style={position(rangeStart, rangeEnd, from, length)}
        />
      )}
      {!span ? (
        <span className={styles.missing}>—</span>
      ) : visible ? (
        <span
          className={styles.bar}
          data-testid="trajectory-waterfall-span"
          data-row-key={span.rowKey}
          data-lane={span.lane}
          data-error={span.error || undefined}
          data-zero={zero || undefined}
          data-at-end={(zero && length > 0 && start === to) || undefined}
          title={title}
          style={
            zero
              ? {
                  left:
                    length > 0 ? `${((start - from) / length) * 100}%` : '0%',
                }
              : position(start, end, from, length)
          }
        >
          {span.ttftEnd !== undefined && !zero && first > start && (
            <span
              className={styles.ttft}
              data-testid="trajectory-waterfall-ttft"
              style={{ width: `${((first - start) / (end - start)) * 100}%` }}
            />
          )}
        </span>
      ) : null}
    </div>
  );
}

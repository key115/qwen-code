/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  useEffect,
  type ComponentType,
  type RefAttributes,
} from 'react';
import {
  MessageList,
  type MessageListHandle,
  type MessageListProps,
} from './MessageList';
import styles from './TranscriptViewport.module.css';
import { ModRowsProvider } from './messages/ModAssistantMessage';

// 【補足】このファイルの役割: 会話の書き起こし（transcript）を表示するビューポートの切り替え口。
// - TranscriptViewport: セッション対応版（履歴ターンのナビゲーション・メッセージ削除付き）を
//   注入されていればそれを、無ければ LiveTranscriptViewport（MessageList をそのまま表示）を描画する。
//   client/App.tsx が sessionViewportComponent={DaemonTranscriptViewport} を渡して使う。
// - followRangeFromRows(): 画面に見えている行から「どのターンを表示中か」を算出する純粋関数。
//   client/components/DaemonTranscriptViewport.tsx から呼ばれ、ターンナビゲーションのハイライトに使われる。

// 【補足】ビューポートに見えているターン番号の範囲（start〜end）と、読書位置にある現在ターン（current）。
export interface TurnFollowRange {
  start: number;
  end: number;
  current: number;
}

// Rows whose blocks carry no turn mapping (assistant output, tool cards)
// inherit the turn of the previous mapped row; rows above the first mapped row
// belong to the turn before it. This mirrors how the in-list timeline
// propagates a turn id across its rows.
//
// 日本語
// ブロックにターン対応付けを持たない行（アシスタントの出力、ツールカード）は、直前の対応付き行の
// ターンを引き継ぐ。最初の対応付き行より上にある行は、その 1 つ前のターンに属するものとみなす。
// これはリスト内タイムラインが行をまたいでターン ID を伝播させるやり方と同じである。
//
// 【補足】引数 rows は各行の上端/下端座標と ordinal（ターン番号、無い場合は undefined）。
// viewportTop/viewportBottom は表示領域の座標。見えている行が 1 つも無い、または対応付き行が
// 1 つも無い場合は undefined を返す。
export function followRangeFromRows(
  rows: readonly { top: number; bottom: number; ordinal?: number }[],
  viewportTop: number,
  viewportBottom: number,
): TurnFollowRange | undefined {
  const firstMapped = rows.find((row) => row.ordinal !== undefined)?.ordinal;
  if (firstMapped === undefined) return undefined;
  // The reading position is anchored a third of the way down the viewport so
  // the highlight reaches the first and last turns at the scroll extremes
  // instead of stalling on whichever turn sits in the middle.
  //
  // 日本語
  // 読書位置はビューポートの上から 3 分の 1 の位置に固定する。こうすると、スクロールの両端で
  // ハイライトが最初と最後のターンに届き、中央にあるターンで止まってしまうことがない。
  const line = viewportTop + (viewportBottom - viewportTop) / 3;
  let lastMapped: number | undefined;
  let start: number | undefined;
  let end: number | undefined;
  let firstVisible: number | undefined;
  let current: number | undefined;
  // 【補足】各行について: (1) 実効ターン番号を決める（?? は null/undefined のときだけ右辺を使う演算子）、
  // (2) 画面外の行は飛ばす、(3) 見えている行で start/end の最小・最大を更新、
  // (4) 読書位置ライン以上にある最後の行のターンを current とする。
  // `firstVisible ??= effective` は「未設定なら代入」の短縮記法。
  for (const row of rows) {
    if (row.ordinal !== undefined) lastMapped = row.ordinal;
    const effective = row.ordinal ?? lastMapped ?? Math.max(0, firstMapped - 1);
    if (row.bottom < viewportTop || row.top > viewportBottom) continue;
    start = start === undefined ? effective : Math.min(start, effective);
    end = end === undefined ? effective : Math.max(end, effective);
    firstVisible ??= effective;
    if (row.top <= line) current = effective;
  }
  if (start === undefined || end === undefined) return undefined;
  return { start, end, current: current ?? firstVisible! };
}

// 【補足】MessageList の props を継承（extends）し、ビューポート切り替え用の 3 項目を追加した型。
export interface TranscriptViewportProps extends MessageListProps {
  approvalOverlayActive?: boolean;
  /**
   * Enables session-context historical turn navigation and message deletion
   * when paired with an injected {@link sessionViewportComponent}. Defaults to
   * `true` for daemon callers; pass `false` for flat live hosts (including
   * non-daemon surfaces co-mounted inside a daemon provider tree).
   *
   * 日本語
   * 注入された {@link sessionViewportComponent} と組み合わせたとき、セッションコンテキストに
   * 基づく履歴ターンのナビゲーションとメッセージ削除を有効にする。デーモン経由の呼び出し元向けに
   * 既定値は `true`。フラットなライブ表示のホスト（デーモンのプロバイダーツリー内に同時マウントされた
   * 非デーモンの画面を含む）では `false` を渡すこと。
   */
  sessionViewportEnabled?: boolean;
  /**
   * Session-aware viewport component injected by daemon hosts when historical
   * turn navigation and message deletion are supported. Required alongside
   * {@link sessionViewportEnabled} to activate the session viewport.
   *
   * 日本語
   * 履歴ターンのナビゲーションとメッセージ削除をサポートするデーモンホストが注入する、
   * セッション対応のビューポートコンポーネント。セッションビューポートを有効にするには
   * {@link sessionViewportEnabled} と併せて指定が必要。
   * 【補足】コンポーネントを props で注入する設計により、このファイルはデーモン固有の実装
   * （DaemonTranscriptViewport）に依存せずに済む（依存性注入に近い考え方）。
   */
  sessionViewportComponent?: ComponentType<
    TranscriptViewportProps & RefAttributes<MessageListHandle>
  >;
}

// 【補足】セッション機能なしのライブ表示用ビューポート。forwardRef により、親から渡された ref を
// MessageList（MessageListHandle）へ転送する。ビューポート専用の 3 props は `_` 付きの名前で
// 分割代入して取り除き、残り（...props）だけを MessageList に渡している。
export const LiveTranscriptViewport = forwardRef<
  MessageListHandle,
  TranscriptViewportProps
>(function LiveTranscriptViewport(
  {
    approvalOverlayActive: _approvalOverlayActive,
    sessionViewportEnabled: _sessionViewportEnabled,
    sessionViewportComponent: _sessionViewportComponent,
    ...props
  },
  ref,
) {
  return (
    <div
      className={`${styles.root} relative flex min-h-0 flex-1`}
      data-history-viewport="live"
    >
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <ModRowsProvider messages={props.messages}>
          <MessageList
            {...props}
            ref={ref}
            hookStatisticsSessionId={props.sourceSessionId}
            mcpAppSessionId={props.mcpAppSessionId ?? props.sourceSessionId}
          />
        </ModRowsProvider>
      </div>
    </div>
  );
});

// 【補足】外部から使う入口。sessionViewportEnabled が true でも注入コンポーネントが無ければ、
// 開発ビルド（import.meta.env.DEV）でのみ警告を出してライブ版にフォールバックする。
export const TranscriptViewport = forwardRef<
  MessageListHandle,
  TranscriptViewportProps
>(function TranscriptViewport(
  {
    sessionViewportEnabled = true,
    sessionViewportComponent: SessionViewportComponent,
    ...props
  },
  ref,
) {
  useEffect(() => {
    if (
      import.meta.env.DEV &&
      sessionViewportEnabled &&
      !SessionViewportComponent
    ) {
      console.warn(
        '[web-shell] TranscriptViewport received sessionViewportEnabled without sessionViewportComponent; falling back to LiveTranscriptViewport.',
      );
    }
  }, [sessionViewportEnabled, SessionViewportComponent]);

  if (!sessionViewportEnabled || !SessionViewportComponent) {
    return <LiveTranscriptViewport ref={ref} {...props} />;
  }
  return <SessionViewportComponent ref={ref} {...props} />;
});

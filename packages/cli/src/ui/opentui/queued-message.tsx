/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI port of ink's `QueuedMessageDisplay`: the prompts the user submitted
 * while a turn was in flight, shown between the waiting row and the composer
 * until the following turn consumes them.
 *
 * 日本語
 * ink の `QueuedMessageDisplay` を OpenTUI へ移植したもの。ターン（モデル応答の 1 往復）の
 * 処理中にユーザーが送信したプロンプトを、次のターンがそれを消費するまで、
 * 待機中表示の行と入力欄（composer）の間に表示する。
 */

// 【補足】このファイルの役割: OpenTUI 版 UI で「キュー待ちメッセージ」の一覧を描画する
// React コンポーネント。opentui-app-shell.tsx の OpenTuiApp から
// `<OpenTuiQueuedMessageDisplay messageQueue={displayedQueue} />` として使われる。
// 先頭 3 件だけを 1 行ずつ（改行は空白に潰して端末幅で切り詰め）表示し、
// 残りは「... (+N more)」とまとめる。キューが空→非空になった回数が 3 回以下の間だけ
// 操作ヒント（Ctrl+Q でキューに積む · ↑ でキュー内のメッセージを編集）を表示する。
// 【補足】1 行目の `@jsxImportSource @opentui/react` プラグマにより、このファイルの JSX
// （<box> や <text>）は React DOM ではなく OpenTUI の端末描画要素へ変換される。

import { useRef } from 'react';
import { useTerminalDimensions } from '@opentui/react';
import { t } from '../../i18n/index.js';
import { sanitizeTerminalText, truncateToWidth } from '../utils/textUtils.js';
import { C } from './theme.js';

const MAX_DISPLAYED_QUEUED_MESSAGES = 3;
const NUM_TIMES_QUEUE_HINT_SHOWN = 3;
/** ink's `wrap="truncate"` on a box that pads two columns and spans the rest. （ink 側の「左に 2 桁のパディングを持ち残り幅いっぱいに広がるボックス上の `wrap="truncate"`」に相当する字下げ幅） */
const QUEUE_ROW_INDENT = 2;

export interface OpenTuiQueuedMessageDisplayProps {
  messageQueue: readonly string[];
}

export const OpenTuiQueuedMessageDisplay = ({
  messageQueue,
}: OpenTuiQueuedMessageDisplayProps) => {
  const { width } = useTerminalDimensions();
  // Counts how many times the edit hint has been shown, so it stops after a
  // few. ink keys this on the empty → non-empty transition and resets the count
  // whenever its Composer unmounts — which a dialog does in both renderers. A
  // parked tool confirmation unmounts it here and not in ink, and that asymmetry
  // is recorded as a divergence under Decision 30.
  //
  // 日本語
  // 編集ヒントを何回表示したかを数え、数回で表示をやめる。ink ではこのカウントを
  // 「空 → 非空」への遷移で増やし、Composer がアンマウントされるたびにリセットする
  // （ダイアログ表示時はどちらのレンダラーでもアンマウントされる）。保留中のツール確認
  // （tool confirmation）は、こちらでは Composer をアンマウントするが ink ではしない。
  // この非対称は Decision 30 の下で「意図的な差異」として記録されている。
  // 【補足】useRef は再レンダーをまたいで値を保持するが、値を変えても再レンダーを
  // 起こさない（useState との違い）。ここでは描画中に直接カウンタを更新している。
  const hintSeenCountRef = useRef(0);
  const wasEmptyRef = useRef(true);

  // 【補足】キューが空なら何も描画しない（null を返す）。次に非空になったとき
  // 「空→非空」遷移としてカウントできるよう wasEmptyRef を true に戻しておく。
  if (messageQueue.length === 0) {
    wasEmptyRef.current = true;
    return null;
  }

  if (wasEmptyRef.current) {
    hintSeenCountRef.current++;
    wasEmptyRef.current = false;
  }

  const shouldShowHint = hintSeenCountRef.current <= NUM_TIMES_QUEUE_HINT_SHOWN;
  const rowBudget = Math.max(0, width - QUEUE_ROW_INDENT);

  // 【補足】各メッセージは連続空白（改行含む）を 1 個の空白に潰し、端末制御文字を
  // sanitizeTerminalText で無害化してから、表示幅（全角は 2 桁）で rowBudget に切り詰める。
  // attributes={4} は OpenTUI のテキスト属性ビット（BOLD=1 | DIM=2 | ITALIC=4 | UNDERLINE=8）で、斜体（ITALIC）を指す。
  return (
    <box flexDirection="column" marginTop={1}>
      {messageQueue
        .slice(0, MAX_DISPLAYED_QUEUED_MESSAGES)
        .map((message, index) => (
          <box key={index} paddingLeft={QUEUE_ROW_INDENT}>
            <text fg={C.dim}>
              {truncateToWidth(
                sanitizeTerminalText(message.replace(/\s+/g, ' ')),
                rowBudget,
              )}
            </text>
          </box>
        ))}
      {messageQueue.length > MAX_DISPLAYED_QUEUED_MESSAGES && (
        <box paddingLeft={QUEUE_ROW_INDENT}>
          <text fg={C.dim}>
            {`... (+${
              messageQueue.length - MAX_DISPLAYED_QUEUED_MESSAGES
            } more)`}
          </text>
        </box>
      )}
      {shouldShowHint && (
        <box paddingLeft={QUEUE_ROW_INDENT}>
          <text fg={C.dim} attributes={4}>
            {t('Ctrl+Q to queue · ↑ to edit queued messages')}
          </text>
        </box>
      )}
    </box>
  );
};

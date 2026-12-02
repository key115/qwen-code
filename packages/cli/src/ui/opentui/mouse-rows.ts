/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Menu / dialog / completion hover + click parity for the OpenTUI renderer
 * (PR1 slice 4).
 *
 * Framework-neutral port of `RowMouseController`, the headless mouse layer
 * the ink TUI shares between select menus (BaseSelectionList) and completion
 * suggestions (SuggestionsDisplay): bare pointer motion (`move`) highlights
 * the row under the pointer; a left press selects it. Disabled rows and
 * interactions outside the list's columns are ignored.
 *
 * 日本語
 * OpenTUI レンダラーでのメニュー / ダイアログ / 補完候補のホバー・クリック対応（Ink 互換、PR1 スライス 4）。
 *
 * Ink 版 TUI が選択メニュー（BaseSelectionList）と補完候補（SuggestionsDisplay）で共有している
 * ヘッドレスなマウス層 `RowMouseController` を、フレームワーク非依存に移植したもの。
 * ボタンを押さないポインタ移動（`move`）でポインタ下の行をハイライトし、左ボタン押下で選択する。
 * 無効な行やリストの列範囲外での操作は無視する。
 */
// 【補足】このファイルの役割: マウスイベント 1 件を「どの行に対するホバー/選択か」に変換して
// コールバックを呼ぶディスパッチャ。座標→行の解決は mouse-hit.ts の resolveListIndex に委譲する。
// Ink 側の対応物は ui/components/shared/RowMouseController.tsx。
// 現時点で OpenTUI 本体からの import は見当たらず、mouse-rows.test.ts からのみ参照されている。

import {
  resolveListIndex,
  type ListHitGeometry,
  type MousePoint,
} from './mouse-hit.js';

/** The two events a row list reacts to (parity with RowMouseController). （行リストが反応する 2 種類のイベント。RowMouseController と同等） */
// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
export type RowMouseEventName = 'move' | 'left-press';

export interface RowMouseEvent {
  name: RowMouseEventName;
  /** Layout-space pointer position (already anchor-corrected). （レイアウト空間でのポインタ位置。アンカー補正済み） */
  point: MousePoint;
}

export interface RowMouseDispatchProps {
  geometry: ListHitGeometry;
  isDisabled?: (index: number) => boolean;
  /** Highlight the row under the pointer (hover). （ポインタ下の行をハイライトする（ホバー）） */
  onHoverIndex: (index: number) => void;
  /** Select the row under the pointer (click). （ポインタ下の行を選択する（クリック）） */
  onSelectIndex: (index: number) => void;
}

/**
 * Resolve one mouse event onto a row and dispatch hover/select. Returns the
 * resolved index, or null when the event fell outside the list, on a gap, or
 * on a disabled row (nothing dispatched). Parity with
 * `RowMouseController#handleMouse`.
 *
 * 日本語
 * マウスイベント 1 件を行に解決し、ホバーまたは選択をディスパッチする。解決したインデックスを返す。
 * イベントがリスト外・隙間・無効行に当たった場合は null を返し、何もディスパッチしない。
 * `RowMouseController#handleMouse` と同等。
 */
export function dispatchRowMouseEvent(
  event: RowMouseEvent,
  props: RowMouseDispatchProps,
): number | null {
  const index = resolveListIndex(props.geometry, event.point, props.isDisabled);
  if (index === null) return null;
  if (event.name === 'move') {
    props.onHoverIndex(index);
  } else {
    props.onSelectIndex(index);
  }
  return index;
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「利用できないモデル」を Web Shell に表示するための公開型定義。
// Web Shell を埋め込むホストアプリ（host）が、契約やプラン外などの理由で使えないモデルを
// 一覧に渡すと、入力欄のモデル選択（picker）にグレーアウト表示される。
// ホストは mount 関数を渡して、そのモデルのツールチップ部分に独自 UI（アップグレード案内など）を差し込める。
// 主な利用箇所: components/SplitView.tsx（props として受け取る）、
// components/UnavailableModelTooltip.tsx（mount 契約を実行する）、components/ChatEditor.tsx。

/** Host-injected catalog row. Shown disabled in the composer picker. （ホストが注入するモデル一覧の 1 行。入力欄のモデル選択で無効状態で表示される） */
export interface WebShellUnavailableModel {
  id: string;
  label?: string;
  /** Plain-text hint. A successful mount replaces this string. （プレーンテキストのヒント。mount が成功するとこの文字列は置き換えられる） */
  tooltip?: string;
}

// 【補足】mount 関数に渡す情報。update() で後から差し替えられる。

export interface WebShellUnavailableModelTooltipInfo {
  readonly model: WebShellUnavailableModel;
}

// 【補足】mount が返すハンドル。表示対象が変わったら update()、ツールチップが閉じたら
// dispose() が呼ばれ、ホスト側で描画した UI の更新・後片付けを行う（イベントリスナー解除など）。
export interface WebShellUnavailableModelTooltipHandle {
  update(info: WebShellUnavailableModelTooltipInfo): void;
  dispose(): void;
}

/**
 * Synchronous, keep referentially stable. Return null/undefined to fall back
 * to `model.tooltip` or no hint.
 *
 * 日本語
 * 同期的に動作させ、関数の参照は安定させておくこと（再レンダーのたびに新しい関数を渡さない）。
 * null / undefined を返すと、`model.tooltip` の文字列表示、またはヒントなしにフォールバックする。
 * 【補足】container はホストが自由に描画してよい DOM 要素。参照が変わると React の
 * useEffect が再実行され、mount/dispose が無駄に繰り返されるため「参照を安定させる」必要がある。
 */
export type WebShellUnavailableModelTooltipMount = (
  container: HTMLElement,
  info: WebShellUnavailableModelTooltipInfo,
) => WebShellUnavailableModelTooltipHandle | null | undefined;

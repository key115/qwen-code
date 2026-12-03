/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画面キャプチャ対象ディスプレイの ID（screenDisplayId）が
// 正しい形式かを判定する小さなユーティリティ。
// - 許可する値は 'primary'（メインディスプレイ）か、36 文字の UUID 形式（大文字小文字は不問）。
// - 呼び出し元: packages/qwen-live/src/config.ts（config.json の visualInput.screenDisplayId の検証）、
//   packages/qwen-live/src/visual-preferences.ts（ディスプレイ選択の永続化前の検証）、
//   packages/qwen-live/src/host/live-host-coordinator.ts（Host から届くメッセージの displayId 検証）。
// - 外部（Host アプリや設定ファイル）から来る任意の文字列をそのまま使わないための入力検証。

// 【補足】戻り値の型 `value is string` は TypeScript の「型ガード（type guard）」。
// true を返した分岐では呼び出し側で value が string 型に絞り込まれる（Java の instanceof 後のキャストが不要になるイメージ）。
// length === 36 を先に確認してから正規表現を評価し、長い文字列に対する無駄な照合を避けている。
export function isScreenDisplayId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (value === 'primary' ||
      (value.length === 36 &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
          value,
        )))
  );
}

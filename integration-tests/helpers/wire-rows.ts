/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 統合テスト用ドライバーが書き出す「ワイヤーログ」（JSONL 形式:
// 1 行 = 1 JSON オブジェクト）を読み取るための型と解析関数。
// 主な利用元は integration-tests/helpers/hosted-recovery-blocked-wedge-driver.ts の readWire()。
// このドライバーは偽のモデルサーバーへの HTTP リクエスト／応答を 1 行ずつ追記し、
// 同じプロセス内でファイルをポーリングして「モデルが呼ばれたか・何を返したか」を確認する。
// 単体テストは同じディレクトリの wire-rows.test.ts。

// 【補足】WireRow はワイヤーログ 1 行分の形。全フィールドがオプショナル（`?`）なのは、
// 行の種類（kind）ごとに埋まるフィールドが異なるため。JSON.parse の結果を `as WireRow` で
// 型付けしているだけで、実行時の検証は行わない（Java のように型が実行時に保証されるわけではない）。
//   kind: 行の種別 / requestId: リクエストの連番 / at: 記録時刻（ミリ秒）/
//   method・url: HTTP メソッドとパス / operation: 操作名 / status: HTTP ステータス /
//   requestSnippet・responseSnippet: 本文の抜粋 / replied: 偽サーバーが返した応答の種類
// 【推測】各フィールドの具体的な意味はドライバー側の書き込み処理に依存する。
export interface WireRow {
  kind?: string;
  requestId?: number;
  at?: number;
  method?: string;
  url?: string;
  operation?: string;
  status?: number;
  requestSnippet?: string;
  responseSnippet?: string;
  replied?: string;
}

// The blocked-wedge driver appends each row with one appendFile of
// JSON.stringify(row) + '\n', and polls the same file from the same process,
// so a read can land mid-append. Parse only complete rows: an unterminated
// tail is the row still being written, and the next poll reads it whole. A
// complete-but-malformed row still reaches JSON.parse and throws.
//
// 日本語
// blocked-wedge ドライバーは各行を JSON.stringify(row) + '\n' の 1 回の appendFile で追記し、
// 同じプロセスから同じファイルをポーリングするため、読み取りが追記の途中に当たることがある。
// そのため完全な行だけを解析する。改行で終わっていない末尾は書き込み中の行であり、
// 次回のポーリングで完全な形で読める。一方、改行で終わっているのに壊れている行は
// JSON.parse まで到達して例外を投げる（不正データを黙って捨てない）。
//
// 【補足】処理手順:
//   1. text.lastIndexOf('\n') + 1 までを切り出し、最後の改行より後ろ（未完成の行）を捨てる
//      （改行が無ければ lastIndexOf は -1 なので slice(0, 0) = 空文字になる）
//   2. '\n' で分割し、filter(Boolean) で空文字（末尾の改行由来など）を除外する
//   3. 各行を JSON.parse して WireRow として返す
export function parseWireRows(text: string): WireRow[] {
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as WireRow);
}

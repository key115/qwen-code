/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テキストファイルの範囲読み込み（行範囲/バイト範囲を指定した部分読み込み）で
// 共有する定数を定義する。packages/core/src/utils/read-text-range.ts と fileUtils.ts から参照される。
// read-text-range.ts と fileUtils.ts は互いに import し合っているため、定数を中立なこのファイルに置くことで
// 循環 import 時の初期化順の問題（未初期化の定数参照）を避けていると思われる【推測】。

// 【補足】このサイズ（10 MiB）未満のファイルは全体を一括で読み込む高速経路（fast path）を使う。
// それ以上はストリームで部分的に読む（メモリ使用量を抑えるため）。
export const TEXT_RANGE_FAST_PATH_MAX_SIZE = 10 * 1024 * 1024;
// 【補足】範囲読み込みで返す最大バイト数の既定値（約 25 KB）。LLM のコンテキストを圧迫しないための上限。
export const DEFAULT_RANGE_READ_BYTES = 25_000;

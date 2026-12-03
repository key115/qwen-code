/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテキストファイル（既定は AGENTS.md。プロジェクトの指示を
// LLM に渡すためのファイル）の名前を扱う純粋関数を提供する。
// config/config.ts の Config コンストラクタが normalizeContextFilenames() でファイル名一覧を作り、
// getLocal...系のメソッドで deriveLocalContextFilenames() を使って `.local.md` 版の名前を得る。
// ファイル名は memoryDiscovery.ts などのコンテキストファイル探索で使われる。

import * as path from 'node:path';

// 【補足】設定でファイル名が指定されないときに探すコンテキストファイル名。
export const DEFAULT_CONTEXT_FILENAME = 'AGENTS.md';

/**
 * Normalizes the configured context filename into the list of names to look for.
 *
 * Pure by necessity. This module used to hold the normalized result in a
 * module-level variable that `Config`'s constructor overwrote, so one process
 * hosting several sessions had a single filename shared by all of them: the last
 * session constructed decided which file every earlier session read, and a
 * session that set nothing inherited whatever the previous one left behind.
 * `Config` now owns the list; these helpers only compute it.
 *
 * A blank setting — an empty string, whitespace, or an empty array — falls back
 * to the default instead of yielding a filename that can never match a file.
 *
 * 日本語
 * 設定されたコンテキストファイル名を、探索対象とするファイル名のリストに正規化する。
 *
 * 純粋関数（pure）であることは必須の要件。以前このモジュールは正規化結果をモジュールレベルの
 * 変数に保持し、`Config` のコンストラクタがそれを上書きしていた。そのため 1 つのプロセスで
 * 複数セッションを動かすと、全セッションで 1 つのファイル名を共有してしまい、最後に生成された
 * セッションが他の全セッションの読むファイルを決め、何も設定していないセッションは直前の
 * セッションの値を引き継いでしまっていた。現在はリストを `Config` が保持し、これらのヘルパーは
 * 計算するだけである。
 *
 * 空の設定値（空文字列・空白のみ・空配列）は、どのファイルにも一致しない名前を作る代わりに
 * 既定値（AGENTS.md）にフォールバックする。
 * 【補足】引数は `string | string[] | undefined` のユニオン型。配列なら各要素を trim、
 * 文字列なら trim して 1 要素の配列にする。
 * 【注意: 実装との差異】「空白のみ」は単一文字列の場合だけ既定値に戻る。配列の要素が空白のみ
 * （例: ['  ']）の場合は trim 後の空文字列 '' がそのまま残る。
 */
export function normalizeContextFilenames(
  newFilename: string | string[] | undefined,
): string[] {
  if (Array.isArray(newFilename)) {
    return newFilename.length > 0
      ? newFilename.map((name) => name.trim())
      : [DEFAULT_CONTEXT_FILENAME];
  }
  const trimmed = newFilename?.trim();
  return trimmed ? [trimmed] : [DEFAULT_CONTEXT_FILENAME];
}

/**
 * Derives `.local.md` variants from the configured context filenames.
 * E.g., `AGENTS.md` -> `AGENTS.local.md`
 *
 * 日本語
 * 設定されたコンテキストファイル名から `.local.md` 版の名前を作る。
 * 例: `AGENTS.md` -> `AGENTS.local.md`
 * 【補足】`.local` 版は通常 git 管理しない個人用の指示ファイルとして使われる。
 * 拡張子が無い名前（ext が ''）だと slice(0, -0) が空文字列になる点に注意。
 */
export function deriveLocalContextFilenames(
  filenames: readonly string[],
): string[] {
  return filenames.map((filename) => {
    const ext = path.extname(filename); // .md （拡張子）
    const base = filename.slice(0, -ext.length); // AGENTS （拡張子を除いた部分）
    return `${base}.local${ext}`; // AGENTS.local.md （.local を挟んだ名前）
  });
}

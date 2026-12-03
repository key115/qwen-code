/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグインのマニフェスト（plugin.json や marketplace.json）の
// 読み込み・検証エラーを「人間が読める 1 行の文字列」に整形するユーティリティ。
// - formatManifestError(): plugins/pluginLoader.ts でマニフェスト読み込み失敗時の parseError 作成に使う。
// - formatZodIssues(): plugins/management/marketplaceManager.ts でマーケットプレイスの
//   マニフェスト検証エラーをメッセージに埋め込むのに使う。
// Zod は TypeScript のスキーマ検証ライブラリ（Java の Bean Validation に近い役割）で、
// 検証失敗時は ZodError に issue（どのパスで何が違反したか）の配列が入る。
import { ZodError } from 'zod';

import { getErrorMessage } from '../../utils/errors.js';

/**
 * Flatten a ZodError into a single human-readable line. Repeated array issues
 * with the same parent and message are compacted into index ranges, for example
 * `skills[0-9]: Path must start with ./`.
 *
 * Plain string output, suitable for embedding in error messages,
 * diagnostics, and CLI status lines that must stay single-line.
 *
 * 日本語
 * ZodError を人間が読める 1 行に平坦化する。同じ親パス・同じメッセージで繰り返される
 * 配列要素の問題はインデックス範囲にまとめる（例: `skills[0-9]: Path must start with ./`）。
 *
 * 戻り値はプレーンな文字列なので、1 行に収める必要があるエラーメッセージ・診断・
 * CLI のステータス行にそのまま埋め込める。
 *
 * 【補足】処理の流れ:
 * 1. 各 issue のパス末尾が数値（配列インデックス）でなければ `path: message` をそのまま出力。
 * 2. 数値なら「親パス + メッセージ」をキーにグループ化し、インデックスを集める。
 * 3. 出力時にインデックスをソート・重複除去し、連続する番号を `0-9` のような範囲に圧縮する。
 * 例: skills[0], skills[1], skills[2], skills[5] が同じ違反 → `skills[0-2,5]: ...`
 * 出力順は最初に出現した順を保つ（output 配列にグループオブジェクトを先に積むため）。
 */
export function formatZodIssues(error: ZodError): string {
  type IssueGroup = {
    parent: string;
    message: string;
    indices: number[];
  };
  type OutputEntry = string | IssueGroup;

  // 【補足】キーは `親パス\0メッセージ`。\0（NUL 文字）は通常のパスやメッセージに
  // 現れないため、区切り文字として衝突しにくい。
  const groups = new Map<
    string,
    IssueGroup
  >();
  const output: OutputEntry[] = [];

  for (const issue of error.issues) {
    const last = issue.path.at(-1);
    if (typeof last !== 'number') {
      const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      output.push(`${path}: ${issue.message}`);
      continue;
    }

    const parent = issue.path.slice(0, -1).join('.') || '<root>';
    const key = `${parent}\0${issue.message}`;
    let group = groups.get(key);
    if (!group) {
      group = { parent, message: issue.message, indices: [] };
      groups.set(key, group);
      output.push(group);
    }
    group.indices.push(last);
  }

  return output
    .map((entry) => {
      if (typeof entry === 'string') return entry;

      const { parent, message, indices } = entry;
      const sorted = [...new Set(indices)].sort((a, b) => a - b);
      const ranges: string[] = [];
      for (let i = 0; i < sorted.length; i++) {
        const start = sorted[i];
        let end = start;
        while (i + 1 < sorted.length && sorted[i + 1] === end + 1) {
          end = sorted[++i];
        }
        ranges.push(start === end ? String(start) : `${start}-${end}`);
      }
      return `${parent}[${ranges.join(',')}]: ${message}`;
    })
    .join('; ');
}

/**
 * Format any manifest read/parse/validate error for human display.
 *
 * - JSON syntax errors → underlying message (e.g. "Unexpected token } ...")
 * - Zod validation errors → `path: message; path: message`
 *
 * Use this whenever a manifest is read from disk and may fail at any
 * stage of the read → JSON.parse → schema.parse pipeline.
 *
 * 日本語
 * マニフェストの読み込み・パース・検証エラーを、表示用の文字列に整形する。
 *
 * - JSON 構文エラー → 元のメッセージ（例: "Unexpected token } ..."）
 * - Zod の検証エラー → `path: message; path: message`
 *
 * マニフェストをディスクから読み、「読み込み → JSON.parse → schema.parse」の
 * どの段階でも失敗しうる場面で使う。
 * 【補足】引数が unknown 型なのは、catch 節で受けた値（TypeScript では型が保証されない）を
 * そのまま渡せるようにするため。
 */
export function formatManifestError(error: unknown): string {
  if (error instanceof ZodError) {
    return formatZodIssues(error);
  }
  return getErrorMessage(error);
}

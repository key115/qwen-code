/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: リリース関連スクリプトが共通で使う小さなユーティリティ集。
// SHA-256 チェックサム計算・SHA256SUMS ファイルの解析、GitHub Actions のワークフローコマンド用
// エスケープ、CLI 引数の解析、「直接実行されたか」の判定などを提供する。
// 主な利用元: scripts/verify-installation-release.js、scripts/managed-runtime-release.js、
// scripts/generate-release-notes.js、scripts/upload-aliyun-oss-assets.js など。

// 【補足】"ERROR: " 付きの Error を投げる。戻り値は無く必ず例外になるので、呼び出し側では
// 「ここで処理が止まる」前提で書かれている（Java の throw ヘルパーと同じ使い方）。
export function fail(message) {
  throw new Error(`ERROR: ${message}`);
}

// 【補足】ファイルの SHA-256 ハッシュを 16 進文字列で返す。ファイル全体をメモリに読み込まず、
// ストリームを pipeline でハッシュに流し込むので大きなリリース成果物でも安全。
export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

/**
 * Parse a SHA256SUMS file. Handles:
 *  - optional leading UTF-8 BOM (uploaded via Windows tools)
 *  - binary-prefix markers (`*` before filename)
 *  - empty lines and CRLF / LF line endings
 *
 * 日本語
 * SHA256SUMS ファイルを解析する。次のケースに対応する:
 *  - 先頭の UTF-8 BOM（Windows のツールでアップロードされた場合に付くことがある）
 *  - バイナリモードを示すマーカー（ファイル名の前の `*`）
 *  - 空行、および CRLF / LF の改行コード
 * 【補足】戻り値は Map<ファイル名, 小文字の 16 進ハッシュ>。形式不正の行や同名エントリの重複は
 * fail() で例外にする（改ざん・取り違えの見逃しを防ぐため寛容にしない）。
 */
export function parseSha256Sums(content) {
  // Strip a leading UTF-8 BOM so a SHA256SUMS file uploaded via a Windows tool
  // that prepends one still reports a useful "Missing checksum entry" error
  // instead of "Malformed SHA256SUMS line 1".
  //
  // 日本語
  // 先頭の UTF-8 BOM を取り除く。BOM を付加する Windows ツールでアップロードされた SHA256SUMS でも、
  // 「Malformed SHA256SUMS line 1」ではなく、役に立つ「Missing checksum entry」エラーを出せるようにするため。
  const normalized = content.replace(/^\uFEFF/, '');
  const checksums = new Map();
  for (const [index, line] of normalized.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    // 【補足】形式は「64 桁の 16 進ハッシュ + 空白 + 任意の `*` + ファイル名」。
    // match[1] がハッシュ、match[2] がファイル名。
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(trimmed);
    if (!match) {
      fail(`Malformed SHA256SUMS line ${index + 1}: ${trimmed}`);
    }
    if (checksums.has(match[2])) {
      fail(`Duplicate SHA256SUMS entry for: ${match[2]}`);
    }
    checksums.set(match[2], match[1].toLowerCase());
  }
  return checksums;
}

/**
 * Escape a value embedded in a `::error::`/`::warning::` workflow command.
 * The value can be contributor-controlled (a fork PR's filename, model
 * output), and the runner parses workflow commands from stderr too: a raw LF
 * would emit a second, forged command from the step. `%` must be replaced
 * first, or the `%0A`/`%0D` sequences the other two arms emit get
 * double-encoded.
 *
 * 日本語
 * `::error::` / `::warning::` といった GitHub Actions のワークフローコマンドに埋め込む値をエスケープする。
 * 値はコントリビューターが制御できる場合がある（フォーク PR のファイル名やモデル出力など）。
 * ランナーは stderr からもワークフローコマンドを解釈するため、生の LF が含まれていると、
 * そのステップから 2 つ目の偽造コマンドが出力されてしまう。`%` は最初に置換しなければならない。
 * そうしないと、他の 2 つの置換で出力した `%0A` / `%0D` が二重エンコードされてしまう。
 * 【補足】つまりセキュリティ対策（ワークフローコマンドインジェクション防止）のための関数。
 */
export function escapeWorkflowCommand(text) {
  return String(text)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

// 【補足】`--key value` 形式で、argv[index] の次の要素を値として取り出す。
// 値が無い、または次の要素が `-` で始まる（別オプションと思われる）場合はエラーにする。
export function readOptionValue(argv, index, optionName) {
  const value = argv[index + 1];
  if (!value || value.startsWith('-')) {
    fail(`${optionName} requires a value`);
  }
  return value;
}

// 【補足】呼び出し元モジュールの import.meta.url を受け取り、そのファイルが `node <file>` で
// 直接実行されたかを判定する（Python の `__name__ == '__main__'` 相当）。
// テストから import されたときに main 処理が走らないようにするために使う。
export function isMainModule(importMetaUrl) {
  const filename = fileURLToPath(importMetaUrl);
  return process.argv[1] && path.resolve(process.argv[1]) === filename;
}

/**
 * Parse CLI arguments. Supports:
 *  - --flag           → args[def.key] = true
 *  - --key value      → args[def.key] = value
 *  - --key=value      → args[def.key] = value
 *  - -h, --help       → args.help = true (always recognised)
 *
 * 日本語
 * CLI 引数を解析する。対応する形式:
 *  - --flag           → args[def.key] = true
 *  - --key value      → args[def.key] = value
 *  - --key=value      → args[def.key] = value
 *  - -h, --help       → args.help = true（定義に関係なく常に認識する）
 * 【補足】definitions は「オプション名（例: '--dry-run'）→ { 結果のキー名, 'flag' か 'value' か }」の対応表。
 * 未知のオプション、flag への値指定、value オプションの値欠落はすべて fail() で例外にする。
 * 位置引数（オプションでない引数）は受け付けない。
 *
 * @param {string[]} argv
 * @param {Record<string, {key: string, type: 'flag'|'value'}>} definitions
 * @returns {{help: false} & Record<string, any>}
 */
export function parseArgs(argv, definitions) {
  const args = { help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === '--help' || raw === '-h') {
      args.help = true;
      continue;
    }

    // --key=value form
    // （--key=value 形式。`=` の前をオプション名、後ろを値として扱う）
    const eqIndex = raw.indexOf('=');
    if (eqIndex >= 0) {
      const key = raw.slice(0, eqIndex);
      const value = raw.slice(eqIndex + 1);
      if (key === '--help' || key === '-h') {
        fail(`${key} does not accept a value`);
      }
      const def = definitions[key];
      if (!def) {
        fail(`Unknown option: ${key}`);
      }
      if (def.type === 'flag') {
        fail(`${key} does not accept a value`);
      }
      if (!value || value.startsWith('-')) {
        fail(`${key} requires a value`);
      }
      args[def.key] = value;
      continue;
    }

    const def = definitions[raw];
    if (!def) {
      fail(`Unknown option: ${raw}`);
    }

    if (def.type === 'flag') {
      args[def.key] = true;
      continue;
    }

    // 【補足】--key value 形式: 次の要素を値として消費したので、index を 1 つ余分に進める。
    args[def.key] = readOptionValue(argv, index, raw);
    index += 1;
  }

  return args;
}

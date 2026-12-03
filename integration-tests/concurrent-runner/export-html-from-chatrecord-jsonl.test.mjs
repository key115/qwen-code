/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isMainModule } from './export-html-from-chatrecord-jsonl.js';

// 【補足】このファイルの役割: export-html-from-chatrecord-jsonl.js の isMainModule()（スクリプトが
// CLI として直接起動されたかの判定）を node:test（Node 組み込みのテストランナー）で検証する。
// vitest ではなく node:test を使うのは、このディレクトリが単体の Node スクリプト群であり、
// 実ファイル・シンボリックリンクを使った判定をそのまま確かめたいため【推測】。

// The input gate itself is covered by the vitest suite in
// scripts/tests/export-html-from-chatrecord-jsonl.test.js; this lane only pins
// the main-module check, which that suite cannot exercise without spawning.
// 入力ゲート自体は scripts/tests/export-html-from-chatrecord-jsonl.test.js の vitest スイートで
// カバーされている。このテスト群はメインモジュール判定だけを固定する。あちらのスイートでは
// 子プロセスを起動しない限りこの判定を確かめられないためである。
// 【補足】exporterUrl は実パス（realpath）から作った file:// URL で、Node が ESM のメインモジュールに
// 与える import.meta.url と同じ形を再現している。
const exporterPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'export-html-from-chatrecord-jsonl.js',
);
const exporterUrl = pathToFileURL(fs.realpathSync(exporterPath)).href;

// 【補足】実パスで直接起動した場合に true になること（最も基本的なケース）。
test('recognizes a direct main-module invocation', () => {
  assert.equal(isMainModule(exporterPath, exporterUrl), true);
});

// 【補足】一時ディレクトリにシンボリックリンクを作り、そのリンク経由で起動した場合も true になること。
// 生のパス文字列比較だと false になり main() がスキップされるバグの再発防止。finally で一時ディレクトリを必ず削除する。
test('recognizes a main-module invocation through a symlinked path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exporter-is-main-'));
  try {
    const link = path.join(dir, 'exporter-link.js');
    fs.symlinkSync(exporterPath, link);

    assert.equal(isMainModule(link, exporterUrl), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】別ファイル（runner.py）が argv[1] の場合や argv[1] が undefined の場合は false になること。
// つまりテストから import されたときに main() が走らないことを保証する。
test('does not treat an imported module as the main module', () => {
  assert.equal(
    isMainModule(
      path.join(path.dirname(exporterPath), 'runner.py'),
      exporterUrl,
    ),
    false,
  );
  assert.equal(isMainModule(undefined, exporterUrl), false);
});

test('returns false for a path that is not on disk instead of throwing', () => {
  // `runner.py` above exists, so it exercises the realpath success path and
  // leaves the ENOENT fallback unpinned. The fallback is reachable only
  // because the helper is exported, so pin it here: without it a caller
  // passing a stale or mistyped path gets an exception instead of `false`.
  // 上の `runner.py` は実在するので、realpath 成功時の経路を通り、ENOENT 時のフォールバックは
  // 固定されないまま残る。このフォールバックはヘルパーが export されているからこそ到達しうるので、
  // ここで固定する。これが無いと、古いパスや打ち間違えたパスを渡した呼び出し側は `false` ではなく
  // 例外を受け取ってしまう。
  const missingPath = path.join(path.dirname(exporterPath), 'no-such-entry.js');
  assert.equal(fs.existsSync(missingPath), false);
  assert.equal(isMainModule(missingPath, exporterUrl), false);
});

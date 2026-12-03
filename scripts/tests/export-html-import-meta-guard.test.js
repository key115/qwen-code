/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エクスポート用 HTML 文書のビルド（packages/web-templates/src/export-html/build.mjs）が
// 使う「import.meta ガード」（同ディレクトリの import-meta-guard.mjs）を検証する。
// 背景: エクスポート文書は単体 HTML に埋め込むため esbuild の format:'iife' でバンドルされ、
// そのとき import.meta は空オブジェクト {} に置き換えられる。import.meta.url などを読むコードが紛れ込むと
// 出力文書が実行時に壊れるため、esbuild の警告 'empty-import-meta' を検査してビルドを失敗させている。
// 前半は findUnexpectedImportMeta() の単体テスト、後半は実際にビルドを走らせる E2E テスト。

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findUnexpectedImportMeta,
  TOLERATED_TRANSCRIPT_IMPORT_META_READS,
} from '../../packages/web-templates/src/export-html/import-meta-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const templatesDir = path.join(root, 'packages', 'web-templates');
const documentEntry = path.join(
  templatesDir,
  'src',
  'export-html',
  'src',
  'document-main.tsx',
);
const exportDist = path.join(templatesDir, 'src', 'export-html', 'dist');
const prebuiltTranscript = path.join(
  root,
  'packages',
  'web-shell',
  'dist',
  'transcript.js',
);

// 【補足】findUnexpectedImportMeta(warnings) は esbuild の警告配列を受け取り、許容できない
// import.meta 読み取りの位置文字列（"file:line:col"）を配列で返す。空配列ならビルド続行可。
// 許容されるのは web-shell/dist/transcript.js 内の意図的な読み取り TOLERATED_TRANSCRIPT_IMPORT_META_READS 個（現在 3）だけ。
describe('findUnexpectedImportMeta', () => {
  // 【補足】esbuild の警告オブジェクト（id と location）を簡単に作るためのヘルパー。
  const at = (file, line = 1, column = 1) => ({
    id: 'empty-import-meta',
    location: { file, line, column },
  });

  it('tolerates exactly the deliberate reads in the prebuilt transcript bundle', () => {
    const warnings = Array.from(
      { length: TOLERATED_TRANSCRIPT_IMPORT_META_READS },
      () => at('packages/web-shell/dist/transcript.js', 13513, 35),
    );
    expect(findUnexpectedImportMeta(warnings)).toEqual([]);
  });

  // 【補足】ファイル単位の許可リストだけでは、同じバンドルに 4 個目の読み取りが増えても気付けない。
  // 個数の上限で検出できることを確認する。
  it('flags a fourth read arriving through the same bundle', () => {
    const warnings = Array.from(
      { length: TOLERATED_TRANSCRIPT_IMPORT_META_READS + 1 },
      () => at('packages/web-shell/dist/transcript.js', 13513, 35),
    );
    const unexpected = findUnexpectedImportMeta(warnings);
    expect(unexpected).toHaveLength(1);
    expect(unexpected[0]).toContain('beyond the tolerated reads');
  });

  it('flags reads from any other file, with line and column', () => {
    const unexpected = findUnexpectedImportMeta([
      at('src/export-html/src/document-main.tsx', 42, 7),
    ]);
    expect(unexpected).toEqual(['src/export-html/src/document-main.tsx:42:7']);
  });

  it('flags reads with no location at all', () => {
    expect(findUnexpectedImportMeta([{ id: 'empty-import-meta' }])).toEqual([
      '<unknown>',
    ]);
  });

  it('ignores other warning ids', () => {
    expect(
      findUnexpectedImportMeta([
        { id: 'duplicate-object-key', location: { file: 'x.js' } },
      ]),
    ).toEqual([]);
  });
});

// The e2e half drives the real build. build.mjs rm -rf's its dist/ up front
// and only recreates it on success, so a probe-induced throw leaves the tree
// empty — snapshot and restore it, or every passing run poisons the worktree.
//
// 日本語
// 後半の E2E 部分は実際のビルドを動かす。build.mjs は最初に dist/ を rm -rf し、成功したときだけ
// 作り直すため、プローブ（わざと仕込んだ import.meta 読み取り）でビルドが失敗すると dist/ が空のまま残る。
// そのため dist/ をスナップショットして復元する。そうしないと、テストが「成功」するたびに
// 作業ツリー（worktree）が壊れた状態になってしまう。
// 【補足】transcript.js（web-shell のビルド成果物）が無い環境では E2E を丸ごとスキップする（describe.skipIf）。
const hasPrebuiltTranscript = existsSync(prebuiltTranscript);
const distSnapshot = hasPrebuiltTranscript
  ? mkdtempSync(path.join(tmpdir(), 'export-html-dist-'))
  : undefined;

function snapshotDist() {
  if (existsSync(exportDist)) {
    cpSync(exportDist, path.join(distSnapshot, 'dist'), { recursive: true });
  }
}

function restoreDist() {
  rmSync(exportDist, { recursive: true, force: true });
  const snapshot = path.join(distSnapshot, 'dist');
  if (existsSync(snapshot)) {
    cpSync(snapshot, exportDist, { recursive: true });
  }
}

afterEach(() => {
  if (distSnapshot) rmSync(distSnapshot, { recursive: true, force: true });
});

describe.skipIf(!hasPrebuiltTranscript)(
  'export-html import.meta guard (end-to-end)',
  () => {
    // 【補足】対象ファイル末尾に 1 行（プローブ）を追記した状態でビルドを子プロセスとして実行し、結果を返す。
    // finally で必ず元の内容と dist/ を復元するので、テストが失敗してもソースは汚れない。
    function runBuildWithProbe(targetFile, probeLine) {
      const original = readFileSync(targetFile, 'utf8');
      writeFileSync(targetFile, `${original}\n${probeLine}\n`);
      try {
        snapshotDist();
        return spawnSync(process.execPath, ['src/export-html/build.mjs'], {
          cwd: templatesDir,
          encoding: 'utf8',
          timeout: 120_000,
        });
      } finally {
        writeFileSync(targetFile, original);
        restoreDist();
      }
    }

    it('fails the build when an import.meta read lands in the document entry', () => {
      const result = runBuildWithProbe(
        documentEntry,
        'globalThis.__importMetaProbe = import.meta.url;',
      );
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain('unexpected import.meta use');
      // The failing build must not leave the release-gated artifact wiped.
      // ビルドが失敗しても、リリース判定に使われる成果物が消えたままになってはいけない。
      expect(
        existsSync(path.join(exportDist, 'export-transcript-document.js')),
      ).toBe(true);
    });

    it('fails the build on a fourth import.meta read inside the prebuilt transcript bundle', () => {
      const result = runBuildWithProbe(
        prebuiltTranscript,
        'globalThis.__importMetaProbe2 = import.meta.url;',
      );
      expect(result.status).not.toBe(0);
      expect(
        existsSync(path.join(exportDist, 'export-transcript-document.js')),
      ).toBe(true);
    });
  },
);

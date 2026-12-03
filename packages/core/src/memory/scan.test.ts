/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAutoMemoryFilePath } from './paths.js';
import {
  parseAutoMemoryTopicDocument,
  scanAutoMemoryTopicDocuments,
} from './scan.js';
import { ensureAutoMemoryScaffold } from './store.js';

// 【補足】このファイルの役割: scan.ts の 2 関数のユニットテスト。
//   - parseAutoMemoryTopicDocument: 1 つのトピック文書（YAML 風フロントマター + 本文の .md）を
//     構造化オブジェクトへ変換する純粋関数
//   - scanAutoMemoryTopicDocuments: プロジェクトの自動メモリディレクトリを再帰走査して全トピックを読む
// 実ファイルシステム（OS の一時ディレクトリ）を使い、モックは使わない。
// 本番の主な利用者: extractionAgentPlanner.ts / dreamAgentPlanner.ts（走査）、
// dream.ts / metadata-migration.ts（パース）。

describe('auto-memory topic scanning', () => {
  let tempDir: string;
  let projectRoot: string;

  // 【補足】各テストごとに一時ディレクトリ配下へ project/ を作り、ensureAutoMemoryScaffold で
  // 自動メモリ用のディレクトリ雛形（scaffold）を用意する。afterEach で丸ごと削除し、テスト間の干渉を防ぐ。
  // maxRetries / retryDelay は Windows 等でファイルロックにより rm が一時失敗する場合の再試行。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-memory-scan-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    await ensureAutoMemoryScaffold(projectRoot);
  });

  afterEach(async () => {
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  it('parses a CRLF (Windows checkout) topic document', () => {
    // Team files are read raw (utf-8); a Windows checkout yields `---\r\n`,
    // which the `^---\n` delimiter would reject — dropping the file from the
    // shared index. The parser must normalize CRLF first.
    //
    // 日本語
    // チームのファイルは生のまま（utf-8）読み込まれる。Windows でチェックアウトすると `---\r\n`
    // になり、`^---\n` の区切りパターンでは弾かれてしまい、共有インデックスからファイルが
    // 落ちる。そのためパーサーは最初に CRLF を正規化しなければならない。
    // 【補足】このテストは改行コード CRLF（\r\n）で組み立てた文書が正しくパースされることを検証する。
    // フロントマターの `name:` が title に入ることも併せて確認している。
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/crlf.md',
      [
        '---',
        'type: project',
        'name: CRLF Memory',
        'description: Windows line endings',
        '---',
        '',
        'Body line one.',
      ].join('\r\n'),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe('project');
    expect(parsed?.title).toBe('CRLF Memory');
    expect(parsed?.description).toBe('Windows line endings');
    // The body is normalized to LF, not left with stray carriage returns.
    // 本文も LF に正規化され、余計な CR（\r）が残らないこと。
    expect(parsed?.body).toBe('Body line one.');
  });

  // 【補足】LF の標準的な文書をパースし、戻り値の全フィールドを toEqual で厳密に検証する。
  // フロントマターに無い項目のデフォルト値（scope='project', category='uncategorized',
  // keywords=[], usageScenarios=[description], mtimeMs=0）と、sourceHash が
  // SHA-256 の 16 進 64 文字であることを固定している（expect.stringMatching は部分一致マッチャー）。
  it('parses a managed auto-memory topic document', () => {
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/project.md',
      [
        '---',
        'type: project',
        'title: Project Memory',
        'description: Project context',
        '---',
        '',
        '# Project Memory',
        '',
        '- Release freeze starts Friday.',
      ].join('\n'),
    );

    expect(parsed).toEqual({
      scope: 'project',
      category: 'uncategorized',
      keywords: [],
      usageScenarios: ['Project context'],
      type: 'project',
      filePath: '/tmp/project.md',
      relativePath: 'project.md',
      filename: 'project.md',
      title: 'Project Memory',
      description: 'Project context',
      body: '# Project Memory\n\n- Release freeze starts Friday.',
      mtimeMs: 0,
      sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  // 【補足】サブフォルダ（reference/grafana.md）に置いたファイルも走査対象になり、
  // relativePath が自動メモリディレクトリからの相対パス（区切りは '/'）で返ることを検証する。
  it('scans existing auto-memory files from nested topic folders', async () => {
    const referencePath = getAutoMemoryFilePath(
      projectRoot,
      path.join('reference', 'grafana.md'),
    );
    await fs.mkdir(path.dirname(referencePath), { recursive: true });
    await fs.writeFile(
      referencePath,
      [
        '---',
        'type: reference',
        'name: Reference Memory',
        'description: External references',
        '---',
        '',
        'Oncall dashboard: grafana.internal/d/api-latency',
      ].join('\n'),
      'utf-8',
    );

    const docs = await scanAutoMemoryTopicDocuments(projectRoot);
    const referenceDoc = docs.find((doc) => doc.type === 'reference');

    expect(referenceDoc?.description).toBe('External references');
    expect(referenceDoc?.relativePath).toBe('reference/grafana.md');
    expect(referenceDoc?.body).toContain('grafana.internal/d/api-latency');
  });

  it('survives an unreadable file instead of dropping the whole index', async () => {
    const goodPath = getAutoMemoryFilePath(
      projectRoot,
      path.join('feedback', 'good.md'),
    );
    await fs.mkdir(path.dirname(goodPath), { recursive: true });
    await fs.writeFile(
      goodPath,
      '---\ntype: feedback\nname: Good\ndescription: kept\n---\nbody',
      'utf-8',
    );
    // A directory named like a `.md` file forces an EISDIR on readFile — a
    // deterministic stand-in for a permission error or a TOCTOU delete during
    // `git pull`. The good file must still be scanned.
    //
    // 日本語
    // `.md` ファイルのような名前のディレクトリを作ると readFile が EISDIR エラーになる。これは
    // 権限エラーや、`git pull` 中の TOCTOU（チェックと使用の間の競合）による削除を
    // 決定的に再現する代役である。正常なファイルは引き続き走査されなければならない。
    // 【補足】1 ファイルの読み込み失敗で走査全体が例外終了せず、壊れたものだけを除外することを検証する。
    await fs.mkdir(
      getAutoMemoryFilePath(projectRoot, path.join('feedback', 'broken.md')),
      { recursive: true },
    );

    const docs = await scanAutoMemoryTopicDocuments(projectRoot);

    expect(
      docs.find((d) => d.relativePath === 'feedback/good.md'),
    ).toBeTruthy();
    expect(docs.some((d) => d.relativePath === 'feedback/broken.md')).toBe(
      false,
    );
  });
});

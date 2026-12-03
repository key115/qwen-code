/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import TurndownService from 'turndown';
import { saveWebFetchSource } from './web-fetch-source.js';

// 【補足】このファイルの役割: web-fetch-source.ts の saveWebFetchSource() のテスト。
// WebFetch ツール（web-fetch.ts）は取得したページを Markdown 化した後、LLM に渡す前に切り詰め・要約する。
// その前に「読みやすい全文」を一時ファイル（<projectTempDir>/tool-outputs/session-<ID>/webfetch-<UUID>.md）に保存し、
// LLM には保存先パスと見出しの行番号目次（note）を伝えて、必要なら Read / Grep で原文を確認できるようにする。
// 検証ポイント:
//   1. 内容の正確な保存とファイル権限（ファイル 0600 / ディレクトリ 0700 = 本人のみアクセス可）
//   2. シンボリックリンク経由で外部ディレクトリに書かされない（セキュリティ）
//   3. 上書きしない・セッションごとに分離する
//   4. 見出し目次の行範囲が正しい（コードフェンス内の # は無視、Setext 形式の見出しにも対応）
//   5. 目次サイズの上限、キャンセル時・書き込み失敗時に部分ファイルを残さない

describe('saved WebFetch source', () => {
  let root: string;
  // 【補足】テストごとに OS の一時ディレクトリ配下に専用ディレクトリを作り、終了後に削除する（実ファイルシステムを使うテスト）。
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'webfetch-source-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  // 【補足】毎回新しい入力オブジェクトを返すファクトリ関数。テストごとに `{ ...input(), 上書き項目 }` で一部だけ変えて使う。
  // content は中国語と絵文字を含み、マルチバイト文字でも内容が壊れず、長さが UTF-16 単位で数えられることを確認する。
  const input = () => ({
    content: '# 标题\n😀 body\n',
    url: 'https://example.com',
    fetchedAt: '2026-10-23T00:00:00.000Z',
    projectTempDir: root,
    sessionId: 'session-one',
    signal: new AbortController().signal,
  });

  // 【補足】内容が完全一致で保存され、保存先がセッション別ディレクトリであること、note にパス・取得時刻・
  // 長さ（'# 标题\n😀 body\n' は絵文字がサロゲートペアで 2 単位になり計 13 UTF-16 code units, 3 行）が入ること。
  // POSIX 環境ではファイル 0600・ディレクトリ 0700 の権限も確認（Windows はパーミッションモデルが違うので除外）。
  it('saves exact readable content in a private session file and reports its location', async () => {
    const saved = await saveWebFetchSource(input());
    expect(await fs.readFile(saved.path, 'utf8')).toBe('# 标题\n😀 body\n');
    expect(path.dirname(saved.path)).toBe(
      path.join(root, 'tool-outputs', 'session-session-one'),
    );
    expect(saved.note).toContain(saved.path);
    expect(saved.note).toContain('2026-10-23T00:00:00.000Z');
    expect(saved.note).toContain('13 UTF-16 code units; 3 lines');
    if (process.platform !== 'win32') {
      expect((await fs.stat(saved.path)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.dirname(saved.path))).mode & 0o777).toBe(
        0o700,
      );
    }
  });

  // 【補足】tool-outputs またはセッションディレクトリがシンボリックリンクで外部ディレクトリを指している場合、
  // 書き込みを拒否し、リンク先に一切ファイルを作らず権限（chmod）も変えないこと。
  // 攻撃者がリンクを仕込んで任意の場所へ書かせる / 権限を変えさせる攻撃（symlink attack）を防ぐため。
  // .skipIf(...).each([...]) は「Windows ではスキップ」かつ「2 パターンでパラメータ化」の組み合わせ。%s に値が入る。
  it
    .skipIf(process.platform === 'win32')
    .each(['tool-outputs', 'session-session-one'])(
    'rejects a linked %s directory without touching its target',
    async (linked) => {
      const outside = await fs.mkdtemp(
        path.join(os.tmpdir(), 'webfetch-outside-'),
      );
      try {
        await fs.chmod(outside, 0o755);
        await fs.mkdir(path.join(root, 'tool-outputs'), { recursive: true });
        const link =
          linked === 'tool-outputs'
            ? path.join(root, linked)
            : path.join(root, 'tool-outputs', linked);
        if (linked === 'tool-outputs') await fs.rmdir(link);
        await fs.symlink(outside, link);
        await expect(saveWebFetchSource(input())).rejects.toThrow(/directory/i);
        expect(await fs.readdir(outside)).toEqual([]);
        expect((await fs.stat(outside)).mode & 0o777).toBe(0o755);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】一方、設定上のルート（projectTempDir の上位）がシンボリックリンクなのは正当な構成として許容すること
    // （macOS の /tmp → /private/tmp のようなケース）。検査対象は自分が作る出力サブディレクトリだけ。
    'accepts a symlink config root with real output subdirectories',
    async () => {
      const alias = `${root}-alias`;
      await fs.symlink(root, alias);
      try {
        const saved = await saveWebFetchSource({
          ...input(),
          projectTempDir: path.join(alias, 'tmp', 'project'),
        });
        expect(await fs.readFile(saved.path, 'utf8')).toBe(input().content);
      } finally {
        await fs.unlink(alias);
      }
    },
  );

  // 【補足】同じ URL でも毎回 UUID 付きの新しいファイルになり過去の保存を上書きしないこと、
  // セッション ID が違えば別ディレクトリになることを確認。
  it('never overwrites a prior source and separates sessions', async () => {
    const first = await saveWebFetchSource(input());
    const second = await saveWebFetchSource({
      ...input(),
      content: 'new body',
    });
    const third = await saveWebFetchSource({
      ...input(),
      sessionId: 'another-session',
    });
    expect(first.path).not.toBe(second.path);
    expect(path.dirname(first.path)).not.toBe(path.dirname(third.path));
    expect(await fs.readFile(first.path, 'utf8')).toBe(input().content);
  });

  // 【補足】見出し目次の行範囲: 各見出しの範囲は「次の同レベル以上の見出しの直前」まで。
  // 例: '# Parent'（1 行目）は '# Next'（8 行目）の直前の 7 行目まで、'## Child' も同様に 3-7。
  // ``` で囲まれたコードブロック内の '# Fake' は見出しとして扱わない。
  it('indexes nested headings against the actual file and ignores fenced headings', async () => {
    const content =
      '# Parent\nintro\n## Child\n```md\n# Fake\n```\nchild\n# Next\nend';
    const { note } = await saveWebFetchSource({ ...input(), content });
    expect(note).toContain('"Parent": lines 1-7');
    expect(note).toContain('"Child": lines 3-7');
    expect(note).toContain('"Next": lines 8-9');
    expect(note).not.toContain('Fake');
  });

  // 【補足】HTML→Markdown 変換ライブラリ Turndown は既定で h1/h2 を下線形式（Setext: 次行に === / ---）で出力する。
  // 実際の変換結果を使い、その形式の見出しも目次に載り、行範囲が正しいことを確認。
  it('indexes Setext headings from real HTML conversion with correct section boundaries', async () => {
    const content = new TurndownService().turndown(
      '<h1>First</h1><h3>Child</h3><p>one</p><h1>Next</h1><p>two</p>',
    );
    const { note } = await saveWebFetchSource({ ...input(), content });
    expect(note).toContain('"First": lines 1-7');
    expect(note).toContain('"Child": lines 4-7');
    expect(note).toContain('"Next": lines 8-11');
  });

  // 【補足】手書きの Setext 見出しに加え、ATX 見出し（# 形式）のタイトル中の '#'（'C#'）は残し、
  // 末尾の閉じ記号（'# Closed ###' の ' ###'）だけを取り除くこと。
  it('indexes native Setext headings and preserves literal hashes in ATX titles', async () => {
    const content =
      'Title\n=====\n\nSection\n-----\n\n# C#\n\n# Closed ###\nbody';
    const { note } = await saveWebFetchSource({ ...input(), content });
    expect(note).toContain('"Title": lines 1-6');
    expect(note).toContain('"Section": lines 4-6');
    expect(note).toContain('"C#": lines 7-8');
    expect(note).toContain('"Closed": lines 9-10');
  });

  // 【補足】目次（note 内の "- " 行）は最大 30 件・合計 6000 文字以内に抑える（LLM のコンテキストを圧迫しないため）。
  // 6500 文字の巨大見出しはスキップされ、それでも他の見出しは載る。保存ファイル自体は切り詰めないこと。
  it('keeps the directory bounded without truncating the source', async () => {
    const content =
      '# ' +
      'x'.repeat(6500) +
      '\n' +
      Array.from({ length: 40 }, (_, i) => '# section ' + i).join('\n');
    const saved = await saveWebFetchSource({ ...input(), content });
    const entries = saved.note
      .split('\n')
      .filter((line) => line.startsWith('- '));
    expect(entries.length).toBeLessThanOrEqual(30);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.join('\n').length).toBeLessThanOrEqual(6000);
    expect(await fs.readFile(saved.path, 'utf8')).toBe(content);
  });

  // 【補足】見出しが無いページでは、目次の代わりに Grep で探すよう案内する文言になること。
  it('offers Grep when no headings exist', async () => {
    const saved = await saveWebFetchSource({
      ...input(),
      content: 'plain content',
    });
    expect(saved.note).toContain('Grep');
    expect(saved.note).toContain('No Markdown headings');
  });

  // 【補足】既に中断済み（AbortSignal.abort()）なら、ディレクトリ作成も含め何も作らず AbortError で終わること。
  it('does not create a file for an already cancelled call', async () => {
    await expect(
      saveWebFetchSource({ ...input(), signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】書き込み途中で失敗（ディスクフル等）した場合、途中まで書かれたファイルを削除してから例外を投げること。
  // vi.spyOn(...).mockImplementationOnce は 1 回だけ本物の writeFile を差し替えるモック。
  // 差し替え内で本物の write を呼んで「部分書き込み」状態を作ってから例外を投げている。
  it('removes a partial file when writing fails', async () => {
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (file) => {
      await write(file, 'partial');
      throw new Error('disk full');
    });
    await expect(saveWebFetchSource(input())).rejects.toThrow('disk full');
    expect(
      await fs.readdir(path.join(root, 'tool-outputs', 'session-session-one')),
    ).toEqual([]);
  });

  // 【補足】書き込み完了直後にキャンセルされた場合も、ファイルを削除して AbortError を返すこと。
  // キャンセルされた呼び出しの成果物を LLM に見せない（中途半端な状態を残さない）ため。
  it('removes the source when cancelled during the write', async () => {
    const controller = new AbortController();
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
      await write(...args);
      controller.abort();
    });
    await expect(
      saveWebFetchSource({ ...input(), signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(
      await fs.readdir(path.join(root, 'tool-outputs', 'session-session-one')),
    ).toEqual([]);
  });
});

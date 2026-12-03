/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ./source.ts（Codex メモリーフォルダーの検証・プレビュー・ローカル読み込み）の
// ユニットテスト。previewSource() による Markdown のセクション分割とスコープ推定（user / project /
// unassigned）、入力の負荷上限（見出し数・Markdown 複雑度・展開後サイズ）、validateSource() のパス検証、
// readLocalSource() のシンボリックリンク拒否を確認する。
// インポート元は信頼できない外部データなので、「誤ったプロジェクトに書き込まない」「巨大入力で固まらない」
// 「フォルダー外のファイルを読まない」ことが特に重要な検証対象になっている。
// テスト内のパス（/synthetic/... や /home/u/...）は実在しない架空の値で、文字列として扱われるだけ。
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { previewSource, readLocalSource, validateSource } from './source.js';
// 【補足】テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// splice(0) は配列を空にしつつ中身を取り出す（次のテストに残さないため）。
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});
// 【補足】MEMORY.md 1 ファイルだけを持つ最小の ImportSource を作るヘルパー。
const source = (content: string) => ({
  version: 1,
  source: 'codex',
  files: [{ path: 'MEMORY.md', content }],
});
describe('Codex source preview', () => {
  // 【補足】`# Alpha` 配下の `## Task 1` や `## Caveat` が別セクションに千切れず 1 つのタスク文脈として
  // 残ること、cwd の異なる Alpha / Beta が別セクション・別グループに分かれることを確認する。
  it('preserves whole task context and separates source projects', () => {
    const preview = previewSource(
      source(
        '# Alpha\ncwd: /synthetic/alpha\n## Task 1\n- Prefer transactional updates.\n## Caveat\nOnly for migrations.\n# Beta\ncwd: /synthetic/beta\n- Prefer streaming.',
      ),
    );
    expect(preview.sections).toHaveLength(2);
    expect(preview.groups).toHaveLength(2);
    expect(preview.sections[0].content).toContain('Only for migrations.');
    expect(preview.sections[1].sourceProject).toBe('/synthetic/beta');
  });
  // 【補足】プロジェクトごとの子見出しは分割され、各セクションには「祖先見出し（What's in Memory など）」の
  // 文脈だけが前置きされ、兄弟セクション（他プロジェクト）の内容は混ざらないことを確認する。
  // 後半の handbook は cwd 行でプロジェクトを示す形式でも同様に分かれることの確認。
  it('separates nested project headings and preserves only their ancestor context', () => {
    const preview = previewSource({
      version: 1,
      source: 'codex',
      files: [
        {
          path: 'memory_summary.md',
          content:
            "## What's in Memory\n### /synthetic/alpha\nAlpha-only fact.\n### /synthetic/beta\nBeta-only fact.",
        },
      ],
    });
    expect(preview.sections.map((s) => s.sourceProject)).toEqual([
      '/synthetic/alpha',
      '/synthetic/beta',
    ]);
    expect(preview.sections[0].content).toContain("What's in Memory");
    expect(preview.sections[0].content).not.toContain('Beta-only');
    expect(preview.sections[1].content).not.toContain('Alpha-only');
    const handbook = previewSource(
      source(
        '# Shared notes\n## Alpha\ncwd: /synthetic/alpha\nAlpha-only fact.\n## Beta\ncwd: /synthetic/beta\nBeta-only fact.',
      ),
    );
    expect(handbook.sections.map((s) => s.sourceProject)).toEqual([
      '/synthetic/alpha',
      '/synthetic/beta',
    ]);
  });
  // 【補足】`#` が無く `##` から始まるファイルでも、最も浅い見出しレベルで区切られることを確認する。
  it('splits a memory file at its shallowest heading depth', () => {
    const preview = previewSource(
      source('## Alpha\nAlpha-only fact.\n## Beta\nBeta-only fact.'),
    );
    expect(preview.sections.map((section) => section.title)).toEqual([
      'Alpha',
      'Beta',
    ]);
    expect(preview.sections[0].content).toContain('Alpha-only fact.');
    expect(preview.sections[1].content).not.toContain('Alpha-only fact.');
  });
  // 【補足】改行が CR（\r、旧 Mac 形式）だけのファイルでも本文が認識されること。CR を改行と扱わないと
  // 全体が見出し 1 行に見えて「本文なしの見出し」として捨てられてしまうための回帰テスト。
  it('keeps CR-terminated section bodies instead of dropping them as heading-only', () => {
    const preview = previewSource(
      source('## /home/u/b\rcwd=/home/u/b\rfact\r'),
    );
    expect(preview.sections).toHaveLength(1);
    expect(preview.sections[0].suggestedScope).toBe('project');
    expect(preview.sections[0].sourceProject).toBe('/home/u/b');

    const crOnly = previewSource(source('# Topic\rKeep this fact.\r'));
    expect(crOnly.sections).toHaveLength(1);
    expect(crOnly.sections[0].content).toContain('Keep this fact.');
  });
  // 【補足】Markdown の見出し記法の揺れを正規化してからスコープ判定することを確認する。
  //   - setext 見出し: 次行に `---` / `===` を置く形式（複数行タイトルはスペースで連結される）
  //   - closed ATX 見出し: `## Foo ##` のように末尾にも # を付ける形式（末尾の # は除去）
  // 複数行タイトルは「パス + 地の文」になるので project と断定せず unassigned になる。
  it('normalizes setext and closed ATX headings before scope classification', () => {
    const project = previewSource(
      source('/home/u/b\n---------\ncwd=/home/u/b\nfact\n'),
    );
    expect(project.sections[0].title).toBe('/home/u/b');
    expect(project.sections[0].suggestedScope).toBe('project');
    expect(project.sections[0].sourceProject).toBe('/home/u/b');

    const multiline = previewSource(
      source('/home/u/proj\nand more text\n-------------\nfact\n'),
    );
    expect(multiline.sections[0].title).toBe('/home/u/proj and more text');
    expect(multiline.sections[0].suggestedScope).toBe('unassigned');

    const user = previewSource({
      version: 1,
      source: 'codex',
      files: [
        {
          path: 'memory_summary.md',
          content: 'User preferences\n----------------\nPrefer concise.\n',
        },
      ],
    });
    expect(user.sections[0].title).toBe('User preferences');
    expect(user.sections[0].suggestedScope).toBe('user');

    const closed = previewSource(source('## Foo ##\nFact.\n'));
    expect(closed.sections[0].title).toBe('Foo');
  });
  // 【補足】`cwd=/path: 説明文` や `## /path is the backend` のように、パスの後に地の文が続く場合は
  // パスと断定しない（誤ったプロジェクトに取り込まないため unassigned に倒す）。
  it('does not treat prose after a cwd token as a project path', () => {
    const prose = previewSource(
      source('# Topic\ncwd=/home/u/proj: the main repo\nFact.\n'),
    );
    expect(prose.sections[0].suggestedScope).toBe('unassigned');

    const heading = previewSource(
      source('## /home/u/proj is the backend\nFact.\n'),
    );
    expect(heading.sections[0].suggestedScope).toBe('unassigned');
  });
  // 【補足】末尾の `.` や `/` の違いは同じプロジェクトとして 1 グループにまとめること、
  // バッククォートで囲めば空白入りのパスも 1 つのパスとして扱えることを確認する。
  it('unifies trailing punctuation and keeps quoted paths with spaces', () => {
    const variants = previewSource(
      source(
        '# A\ncwd=/home/u/proj\nA.\n# B\ncwd=/home/u/proj.\nB.\n# C\ncwd: /home/u/proj/\nC.\n',
      ),
    );
    expect(variants.groups).toHaveLength(1);
    expect(variants.sections.map((s) => s.sourceProject)).toEqual([
      '/home/u/proj',
      '/home/u/proj',
      '/home/u/proj',
    ]);

    const quoted = previewSource(
      source('# Topic\ncwd=`/home/u/my project`\nFact.\n'),
    );
    expect(quoted.sections[0].suggestedScope).toBe('project');
    expect(quoted.sections[0].sourceProject).toBe('/home/u/my project');
  });
  // 【補足】手掛かりが無いセクションや、cwd が 2 種類ある矛盾したセクションは推測せず unassigned にする。
  it('leaves unknown and conflicting scopes unassigned', () => {
    const preview = previewSource(
      source(
        '# Unknown\nKeep provenance.\n# Mixed\ncwd: /synthetic/alpha\ncwd: /synthetic/beta\nNever guess.',
      ),
    );
    expect(
      preview.sections.every((item) => item.suggestedScope === 'unassigned'),
    ).toBe(true);
  });
  // 【補足】memory_summary.md の「User preferences」見出しは user スコープと判定する一方、
  // 「General Tips」のような一般的な見出しを勝手にユーザー全体（global）扱いしないことを確認する。
  it('recognizes explicit summary user sections without globalizing project content', () => {
    const preview = previewSource({
      version: 1,
      source: 'codex',
      files: [
        {
          path: 'memory_summary.md',
          content:
            '## User preferences\nPrefer concise explanations.\n## General Tips\nUse project build commands.',
        },
      ],
    });
    expect(preview.sections.map((s) => s.suggestedScope)).toEqual([
      'user',
      'unassigned',
    ]);
  });
  // 【補足】見出し数が上限（IMPORT_LIMITS.headings = 4096）を超えたら、祖先文脈の展開など重い処理に
  // 入る前に 'heading limit' エラーで拒否することを確認する。
  it('bounds heading work before contextual expansion', () => {
    expect(() =>
      previewSource(source('# Topic\nFact.\n'.repeat(4097))),
    ).toThrow('heading limit');
  });
  // 【補足】見出しだらけの巨大入力を、Markdown パースせずに（安価な事前カウントだけで）素早く拒否できること。
  // 1.5 秒以内という時間制約で、DoS 的な入力でプロセスが固まらないことを担保している。
  it('rejects a heading-dense source without parsing it', () => {
    const dense = source('# x\n'.repeat(131072));
    const started = performance.now();
    expect(() => previewSource(dense)).toThrow('heading limit');
    expect(performance.now() - started).toBeLessThan(1500);
  });
  // 【補足】it.each はパラメーター化テスト（JUnit の @ParameterizedTest 相当）。`$kind` はテスト名に
  // 各ケースの kind が埋め込まれる。setext 見出しの大量行や強調記号 `*` の大量出現など、パーサーの
  // 計算量が膨らむ入力を、パース前に 'Markdown complexity' として拒否することを確認する。
  it.each([
    { kind: 'setext', content: 'a\n=\n'.repeat(8193) },
    { kind: 'emphasis', content: '*a'.repeat(4097) },
  ])('rejects excessive $kind Markdown work before parsing', ({ content }) => {
    expect(() => previewSource(source(content))).toThrow('Markdown complexity');
  });
  // 【補足】大きな祖先見出し本文（60KB）が子セクション 512 個に繰り返し前置きされると、プレビュー全体が
  // 爆発的に大きくなる。展開後の合計サイズに上限があり 'expanded context' で拒否されること、
  // 一方で子セクションが少なければ祖先文脈が正しく各セクションに含まれることを確認する。
  it('bounds repeated ancestor context across the complete preview', () => {
    const content =
      '# Shared\n' +
      'x'.repeat(60_000) +
      '\n' +
      Array.from(
        { length: 512 },
        (_, i) => `## Project ${i}\ncwd: /synthetic/p${i}\nKeep this fact.`,
      ).join('\n');
    expect(() => previewSource(source(content))).toThrow('expanded context');
    const small = previewSource(
      source(content.slice(0, content.indexOf('## Project 2\n'))),
    );
    expect(small.sections.length).toBeGreaterThan(1);
    expect(
      small.sections.every((section) =>
        section.content.includes('x'.repeat(100)),
      ),
    ).toBe(true);
  });
  // 【補足】セクション ID は内容のハッシュなので、ファイル内の順序を入れ替えても同じセクションは同じ ID になる。
  // ユーザーが選択したセクション ID を、再プレビュー後も同じものとして照合できるようにするため。
  it('keeps stable identities after reordering', () => {
    const a = '# Alpha\ncwd: /synthetic/alpha\nA.';
    const b = '# Beta\ncwd: /synthetic/beta\nB.';
    expect(previewSource(source(`${a}\n${b}`)).sections[0].id).toBe(
      previewSource(source(`${b}\n${a}`)).sections[1].id,
    );
  });
  // 【補足】validateSource() のパス検証。親ディレクトリへの脱出（..）、絶対パス、Windows ドライブ指定、
  // バックスラッシュ区切り、許可リスト外のファイル（セッションログ・スキル・設定ファイル）をすべて拒否する。
  // メモリー Markdown 以外の秘密情報を誤って取り込まないためのセキュリティテスト。
  it.each([
    '../secret.md',
    '/secret.md',
    'C:/secret.md',
    'rollout_summaries/../../secret.md',
    'sessions/chat.jsonl',
    'skills/SKILL.md',
    'config.toml',
    'rollout_summaries\\one.md',
  ])('rejects unsafe or excluded path %s', (file) => {
    expect(() =>
      validateSource({
        version: 1,
        source: 'codex',
        files: [{ path: file, content: 'private' }],
      }),
    ).toThrow();
  });
  // 【補足】rollout_summaries 配下でも、参照検出用の正規表現（[\w.-]+）に一致しない名前（空白や漢字を含む）は
  // 拒否する。受け入れてしまうと本文中の参照として検出できず「取り込めるのに使われない」ファイルになるため。
  it.each(['rollout_summaries/会话 记录.md', 'rollout_summaries/a b.md'])(
    'rejects the admitted-but-undiscoverable rollout name %s',
    (name) => {
      expect(() =>
        validateSource({
          version: 1,
          source: 'codex',
          files: [
            { path: 'MEMORY.md', content: '# Topic\ncwd: /x\nFact.' },
            { path: name, content: '# Detail\nFact.' },
          ],
        }),
      ).toThrow('Only memory Markdown');
    },
  );
  // 【補足】本文が参照しているのに存在しないファイルと、どこからも参照されていない補助ファイルは
  // それぞれ警告（計 2 件）になり、参照されていないファイルはセクションとして取り込まれないことを確認する。
  it('warns missing references and excludes unrelated supporting files', () => {
    const preview = previewSource({
      version: 1,
      source: 'codex',
      files: [
        {
          path: 'MEMORY.md',
          content: '# Topic\nReference rollout_summaries/missing.md',
        },
        {
          path: 'rollout_summaries/unrelated.md',
          content: '# Unrelated\nDo not import.',
        },
      ],
    });
    expect(preview.sections).toHaveLength(1);
    expect(preview.warnings).toHaveLength(2);
  });
  // 【補足】readLocalSource() の実ファイルシステムを使うテスト。
  //   1. 一時ディレクトリに MEMORY.md・credentials.json・参照される rollout_summaries/one.md を作る
  //   2. 読み込まれるのは MEMORY.md と参照先だけで、credentials.json は読まれないことを確認
  //   3. rollout_summaries を外部ディレクトリへのシンボリックリンクに差し替えると 'symlink' で拒否されることを確認
  // フォルダー外のファイルを読まされる攻撃を防いでいることの検証。
  it('reads only allowed referenced Markdown locally and refuses symlink folders', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'memory-source-test-'),
    );
    roots.push(root);
    await fs.writeFile(
      path.join(root, 'MEMORY.md'),
      '# Topic\nrollout_summaries/one.md',
    );
    await fs.writeFile(path.join(root, 'credentials.json'), 'never read');
    await fs.mkdir(path.join(root, 'rollout_summaries'));
    await fs.writeFile(
      path.join(root, 'rollout_summaries/one.md'),
      '# Detail\ncwd: /synthetic/alpha\nA qualified fact.',
    );
    expect((await readLocalSource(root)).files.map((f) => f.path)).toEqual([
      'MEMORY.md',
      'rollout_summaries/one.md',
    ]);
    await fs.rename(
      path.join(root, 'rollout_summaries'),
      path.join(root, 'outside'),
    );
    await fs.symlink(
      path.join(root, 'outside'),
      path.join(root, 'rollout_summaries'),
    );
    await expect(readLocalSource(root)).rejects.toThrow('symlink');
  });
});

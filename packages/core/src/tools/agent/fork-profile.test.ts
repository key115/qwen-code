/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadForkProfile, validateForkProfileName } from './fork-profile.js';

// 【補足】このファイルの役割: fork-profile.ts（フォークサブエージェント用プロファイルの読み込み・検証）の
// ユニットテスト。モックは使わず、OS の一時ディレクトリに本物の「プロジェクト」を作り、
// .qwen/fork-profiles/<name>.md を書き込んでから loadForkProfile() を実行する。
// 検証の観点:
//   1. 正常系（BOM・CRLF 改行・フロー形式 YAML・空の tools 配列）を正しく読めること
//   2. プロファイル名の安全性チェック（パストラバーサル等の拒否）
//   3. シンボリックリンク・ディレクトリ・サイズ上限などファイルシステム由来の攻撃/事故の拒否
//   4. YAML の形式不正・型不正をすべてエラーにすること（曖昧な入力を黙って受け入れない）
// プロファイルは子エージェントが使えるツールを決める「権限設定」なので、緩い解析は危険。
describe('fork profiles', () => {
  // 【補足】各テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
  const tempDirs: string[] = [];

  // 【補足】一時ディレクトリを 1 つ作り、それをプロジェクトルートとして返す。
  async function createProject(): Promise<string> {
    const projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-fork-profile-'),
    );
    tempDirs.push(projectRoot);
    return projectRoot;
  }

  // 【補足】<projectRoot>/.qwen/fork-profiles/<name>.md にプロファイル内容を書き込む。
  async function writeProfile(
    projectRoot: string,
    name: string,
    content: string,
  ): Promise<void> {
    const profileDir = path.join(projectRoot, '.qwen', 'fork-profiles');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(path.join(profileDir, `${name}.md`), content, 'utf8');
  }

  // Writes `content` as the `name` profile of a fresh project; returns its loader.
  // 新しいプロジェクトに `content` を `name` プロファイルとして書き込み、それを読み込む関数を返す。
  // 【補足】ローダー関数（クロージャ）を返すのは、エラー系テストで
  // `expect(load).toThrow(...)` の形にして「呼び出し時に例外が出ること」を検証するため。
  async function writeAndLoad(content: string, name = 'ro-research') {
    const projectRoot = await createProject();
    await writeProfile(projectRoot, name, content);
    return () => loadForkProfile(projectRoot, name);
  }

  // 【補足】splice(0) で配列を空にしつつ中身を取り出し、全ディレクトリを並列に削除する。
  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) =>
        fs.rm(dir, {
          recursive: true,
          force: true,
        }),
      ),
    );
  });

  // 【補足】先頭の BOM（﻿）と Windows 改行（\r\n）を含むファイルでも正規化して読めること、
  // MCP ツールのワイルドカード（mcp__github__read_*）が許可されること、
  // YAML のブロック文字列（|）で書いた複数行 promptHint が末尾改行なしで取り出されることを確認する。
  it('loads a valid project profile with an optional prompt hint', async () => {
    const load = await writeAndLoad(
      '\uFEFF---\r\n' +
        'name: ro-research\r\n' +
        'tools:\r\n' +
        '  - read_file\r\n' +
        '  - mcp__github__read_*\r\n' +
        'promptHint: |\r\n' +
        '  Work read-only.\r\n' +
        '  Report file and line evidence.\r\n' +
        '---\r\n',
    );

    expect(load()).toEqual({
      name: 'ro-research',
      tools: ['read_file', 'mcp__github__read_*'],
      promptHint: 'Work read-only.\nReport file and line evidence.',
    });
  });

  // 【補足】tools: [] は「ツールを一切許可しない」という意味。空配列を「未指定＝全許可」と
  // 取り違えると権限が広がってしまうため、空配列のまま保持されることを検証する。
  // また promptHint が無い場合はキー自体が結果に含まれないことも toEqual で確認している。
  it('preserves an empty tools array as deny-all', async () => {
    const load = await writeAndLoad(
      '---\nname: no-tools\ntools: []\n---\n',
      'no-tools',
    );

    expect(load()).toEqual({ name: 'no-tools', tools: [] });
  });

  // 【補足】フロー形式（[a, b] のような 1 行配列）の YAML も厳格パーサーで読めることを確認する。
  it('loads flow-style YAML with the strict parser', async () => {
    const load = await writeAndLoad(
      '---\nname: ro-research\ntools: [read_file, grep_search]\n---\n',
    );

    expect(load()).toEqual({
      name: 'ro-research',
      tools: ['read_file', 'grep_search'],
    });
  });

  // 【補足】it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。
  // %s はテスト名に値を埋め込むプレースホルダー。日本語など Unicode 文字の名前も許可されること、
  // 問題がなければ validateForkProfileName() が undefined（エラーなし）を返すことを確認する。
  it.each(['ro-research', 'review_2', '研究-2'])(
    'accepts safe profile name %s',
    (name) => {
      expect(validateForkProfileName(name)).toBeUndefined();
    },
  );

  // 【補足】拒否すべき名前の一覧: 空文字・1 文字・前後の空白・記号で始まる/終わる名前・
  // パス区切りを含む "../secret"（パストラバーサル）・空白入り・51 文字以上（長さ上限超過）。
  // 名前はそのままファイル名になるため、ここで弾けないとプロファイルディレクトリ外を読まれる恐れがある。
  // %j は値を JSON 形式でテスト名に埋め込む（空文字や空白が見えるようにするため）。
  it.each([
    '',
    'a',
    ' ro',
    'ro ',
    '-ro',
    'ro-',
    '_ro',
    'ro_',
    '../secret',
    'read only',
    'x'.repeat(51),
  ])('rejects unsafe profile name %j', (name) => {
    expect(validateForkProfileName(name)).toBeDefined();
  });

  // 【補足】ファイルが存在しない場合、利用者がどこに置けばよいか分かるよう
  // 期待されるフルパスをエラーメッセージに含めることを検証する。
  it('reports a missing profile with its resolved project path', async () => {
    const projectRoot = await createProject();

    expect(() => loadForkProfile(projectRoot, 'missing')).toThrowError(
      `Fork profile "missing" was not found at ${path.join(
        projectRoot,
        '.qwen',
        'fork-profiles',
        'missing.md',
      )}.`,
    );
  });

  // 【補足】fork-profiles/ro-research.md をプロファイルディレクトリ外（outside.md）への
  // シンボリックリンクにした場合に拒否されることを検証する。リンク経由で任意ファイルを
  // プロファイルとして読ませる攻撃への対策（実装は realpath で実体パスを比較）。
  // Windows ではシンボリックリンク作成時に種別 'file' の指定が必要なため分岐している。
  it('rejects a profile symlink that escapes the profile directory', async () => {
    const projectRoot = await createProject();
    const profileDir = path.join(projectRoot, '.qwen', 'fork-profiles');
    const outsideProfile = path.join(projectRoot, 'outside.md');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      outsideProfile,
      '---\nname: ro-research\ntools: []\n---\n',
      'utf8',
    );
    await fs.symlink(
      outsideProfile,
      path.join(profileDir, 'ro-research.md'),
      process.platform === 'win32' ? 'file' : undefined,
    );

    expect(() => loadForkProfile(projectRoot, 'ro-research')).toThrow(
      /resolves outside .*fork-profiles/i,
    );
  });

  // 【補足】ro-research.md という名前の「ディレクトリ」を作り、通常ファイルでないものは
  // 読み込む前に拒否されることを確認する（FIFO やデバイスファイルの読み込みでハングする事故の防止も兼ねる）。
  it('rejects a non-regular profile before reading it', async () => {
    const projectRoot = await createProject();
    await fs.mkdir(
      path.join(projectRoot, '.qwen', 'fork-profiles', 'ro-research.md'),
      { recursive: true },
    );

    expect(() => loadForkProfile(projectRoot, 'ro-research')).toThrow(
      /is not a regular file/i,
    );
  });

  // 【補足】境界値テスト: ちょうど 64 KiB（65536 バイト）のファイルは受け付けること。
  // YAML コメント行（# xxx...）で長さを調整し、"-2" は '#' と改行の 2 バイト分。
  // 上限ちょうどで弾く off-by-one バグを検出する目的。
  it('accepts a valid profile exactly at the byte cap', async () => {
    const prefix = '---\nname: ro-research\ntools: []\n';
    const suffix = '---\n';
    const commentLength = 64 * 1024 - prefix.length - suffix.length - 2;
    const content = `${prefix}#${'x'.repeat(commentLength)}\n${suffix}`;
    expect(Buffer.byteLength(content)).toBe(64 * 1024);
    const load = await writeAndLoad(content);

    expect(load()).toEqual({ name: 'ro-research', tools: [] });
  });

  // 【補足】[テスト名, ファイル内容, 期待するエラー] の配列で異常系をまとめて検証する。
  // 上限 +1 バイト・name とファイル名の不一致・未解決の YAML エイリアス（*missing）・
  // 未知の YAML タグ（!unknown）・本文付き Markdown・200 文字超の promptHint をそれぞれ拒否すること。
  // YAML の警告を黙認すると「意図と違う値」が通るため、警告もエラー扱いにしている点がポイント。
  // writeAndLoad() はローダー関数を返すので、それを toThrow() に渡して呼び出し時の例外を検証する。
  it.each([
    [
      'rejects a profile larger than the byte cap',
      'x'.repeat(64 * 1024 + 1),
      /file is larger than 65536 bytes/i,
    ],
    [
      'requires frontmatter name to match the requested filename',
      '---\nname: another-profile\ntools: []\n---\n',
      /frontmatter name must exactly match the filename/i,
    ],
    [
      'rejects unresolved YAML aliases instead of falling back',
      '---\nname: ro-research\ntools:\n  - read_file\nnote: *missing\n---\n',
      /malformed YAML frontmatter/i,
    ],
    [
      'rejects YAML warnings instead of accepting unresolved tags',
      '---\nname: ro-research\ntools: !unknown [read_file]\n---\n',
      /malformed YAML frontmatter/i,
    ],
    [
      'rejects non-empty Markdown bodies with promptHint guidance',
      '---\nname: ro-research\ntools: []\n---\nWork read-only.\n',
      /Markdown body content.*promptHint/i,
    ],
    [
      'rejects prompt hints longer than 200 characters',
      `---\nname: ro-research\ntools: []\npromptHint: ${'x'.repeat(201)}\n---\n`,
      /promptHint must not exceed 200 characters/i,
    ],
  ])('%s', async (_title, content, error) => {
    expect(await writeAndLoad(content)).toThrow(error);
  });

  // 【補足】オブジェクト形式の it.each。テスト名の $label はオブジェクトの label プロパティに置き換わる。
  // フロントマター無し・壊れた YAML・重複キー・tools が配列でない・空白だけのツール名・
  // 裸のワイルドカード "*"（全ツール許可になってしまうため禁止）・不正なワイルドカード形状
  // （MCP 以外の read_* など）・数値の promptHint をそれぞれ拒否することを確認する。
  it.each([
    {
      label: 'missing frontmatter',
      content: 'name: ro-research\ntools: []\n',
      error: /missing YAML frontmatter/i,
    },
    {
      label: 'malformed tools YAML',
      content: '---\nname: ro-research\ntools: [\n---\n',
      error: /malformed YAML frontmatter/i,
    },
    {
      label: 'duplicate YAML keys',
      content:
        '---\nname: ro-research\nname: another-profile\ntools: []\n---\n',
      error: /malformed YAML frontmatter/i,
    },
    {
      label: 'non-array tools',
      content: '---\nname: ro-research\ntools: read_file\n---\n',
      error: /tools must be an array/i,
    },
    {
      label: 'empty tool name',
      content: '---\nname: ro-research\ntools:\n  - " "\n---\n',
      error: /array of non-empty tool names without surrounding whitespace/i,
    },
    {
      label: 'bare wildcard',
      content: '---\nname: ro-research\ntools:\n  - "*"\n---\n',
      error: /does not accept "\*"/i,
    },
    {
      label: 'invalid wildcard shape',
      content: '---\nname: ro-research\ntools:\n  - read_*\n---\n',
      error: /wildcard entries/i,
    },
    {
      label: 'non-string prompt hint',
      content:
        '---\nname: ro-research\ntools:\n  - read_file\npromptHint: 123\n---\n',
      error: /promptHint must be a string/i,
    },
  ])('rejects $label', async ({ content, error }) => {
    expect(await writeAndLoad(content)).toThrow(error);
  });
});

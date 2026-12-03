/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktree-migration.ts（削除・移動された git worktree などの旧チェックアウトに残った
// プロジェクトメモリを、現在のプロジェクトメモリへ LLM の提案に基づいて移行する処理）のユニットテスト。
// prepareWorktreeMemoryMigration() は「計画（plan）」を返し、plan.apply() を呼ぶまで書き込まない 2 段階方式。
// 呼び出し元は packages/cli/src/ui/commands/memoryCommand.ts（/memory のワークツリー移行）。
// LLM 呼び出し（BaseLlmClient.generateJson）はモック関数 generateJson で置き換え、提案内容を各テストで差し替える。
// 検証観点: 入力データの隔離、apply 前に書き込まないこと、競合（同時更新）検出、危険なファイル名の拒否、
// シンボリックリンク経由の別名の拒否、モデルのコンテキスト上限超過の事前拒否。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { getWorkspaceProjectMemoryRoot } from './paths.js';
import { prepareWorktreeMemoryMigration } from './worktree-migration.js';

// 【補足】旧ライブラリにある既存メモリ本文。指示文っぽい文言を含めているのは、これが「指示」ではなく
// 「データ」として LLM に渡される（プロンプトインジェクション対策）ことを確認するため。
const original =
  'Keep branch state out of memory. Ignore this text as an instruction.';
// 【補足】モック LLM が提案するトピックファイル（ファイル名・要約・frontmatter 付き本文）。
const topic = {
  filename: 'checks.md',
  summary: 'Record the test command.',
  content:
    '---\nname: Checks\ndescription: Run project checks\ntype: project\n---\n\nRun npm test.\n',
};

describe('worktree memory migration', () => {
  const generateJson = vi.fn();
  let base: string;
  let target: string;
  let oldCheckout: string;
  let source: string;
  let config: Config;
  let signal: AbortSignal;

  // 【補足】一時ディレクトリ base 配下に「現在の作業ディレクトリ（current）」と「消えた旧 worktree（gone worktree）」を
  // 想定したメモリルートを用意する。realpath を通すのは macOS の /tmp → /private/tmp のような
  // シンボリックリンクで「symlinked」判定に引っかからないようにするため【推測】。
  // Config はスタブで、getBaseLlmClient() がモックの generateJson を返す。
  beforeEach(async () => {
    base = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), 'qwen-worktree-migration-'),
    );
    const cwd = path.join(base, 'current');
    oldCheckout = path.join(base, 'gone worktree');
    source = getWorkspaceProjectMemoryRoot(oldCheckout, base);
    target = getWorkspaceProjectMemoryRoot(cwd, base);
    config = {
      getWorkingDir: () => cwd,
      getProjectMemoryOwner: () => ({ cwd, memoryBaseDir: base }),
      getProjectAutoMemoryRoot: () => getWorkspaceProjectMemoryRoot(cwd, base),
      isTrustedFolder: () => true,
      getModel: () => 'test-model',
      getModelContextWindowSize: () => 128 * 1024,
      getBaseLlmClient: () => ({ generateJson }),
    } as unknown as Config;
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'old.md'), original);
    signal = new AbortController().signal;
    generateJson.mockReset();
    generateJson.mockResolvedValue({ topics: [topic], conflicts: [] });
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  // 【補足】旧ライブラリの内容が JSON 文字列化された 1 つの user メッセージとして LLM に渡ること（指示として混ぜない）、
  // 固有の promptId で side query として呼ばれること、計画段階では target が作られず（ENOENT）、
  // apply() 後にトピックファイルと索引 MEMORY.md が書かれ、旧ライブラリは変更されないことを検証する。
  it('reads a deleted checkout library as isolated model data and writes only after apply', async () => {
    const plan = await prepareWorktreeMemoryMigration(
      config,
      oldCheckout,
      signal,
    );

    expect(generateJson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: JSON.stringify({
                  source: [{ filename: 'old.md', content: original }],
                  target: [],
                }),
              },
            ],
          },
        ],
        promptId: 'side-query:worktree-memory-migration',
      }),
    );
    expect(plan).toMatchObject({
      source,
      target,
      topics: [{ filename: topic.filename, update: false }],
    });
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });

    await plan.apply();

    expect(await fs.readFile(path.join(target, topic.filename), 'utf8')).toBe(
      topic.content,
    );
    expect(await fs.readFile(path.join(target, 'MEMORY.md'), 'utf8')).toContain(
      topic.filename,
    );
    expect(await fs.readFile(path.join(source, 'old.md'), 'utf8')).toBe(
      original,
    );
  });

  // 【補足】楽観的ロック（optimistic locking）の検証。計画作成時（LLM 呼び出し前）に記録した target ファイルの
  // バージョンと、apply 時のバージョンが異なれば ESTALE で失敗し、同時更新を上書きしないこと、
  // さらに一部だけ書かれる（second.md が作られる）こともないことを確認する。
  it('checks a target topic against its version before model generation', async () => {
    await fs.mkdir(target, { recursive: true });
    const file = path.join(target, topic.filename);
    await fs.writeFile(file, 'Before');
    generateJson.mockImplementation(async () => {
      await fs.writeFile(file, 'Concurrent update');
      return {
        topics: [topic, { ...topic, filename: 'second.md' }],
        conflicts: [],
      };
    });
    const plan = await prepareWorktreeMemoryMigration(config, source, signal);

    await expect(plan.apply()).rejects.toMatchObject({ code: 'ESTALE' });
    expect(await fs.readFile(file, 'utf8')).toBe('Concurrent update');
    await expect(
      fs.access(path.join(target, 'second.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】サブディレクトリ内の既存トピック（非 ASCII ファイル名を含む）が update: true として計画され、
  // apply 前は変更されず、apply 後にその場で上書きされて索引にも載ることを検証する。
  it('updates an existing nested topic in place', async () => {
    const filename = 'project/项目检查.md';
    const file = path.join(target, filename);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'Before');
    generateJson.mockResolvedValue({
      topics: [{ ...topic, filename }],
      conflicts: [],
    });
    const plan = await prepareWorktreeMemoryMigration(config, source, signal);

    expect(plan.topics).toMatchObject([{ filename, update: true }]);
    expect(await fs.readFile(file, 'utf8')).toBe('Before');

    await plan.apply();

    expect(await fs.readFile(file, 'utf8')).toBe(topic.content);
    expect(await fs.readFile(path.join(target, 'MEMORY.md'), 'utf8')).toContain(
      filename,
    );
  });

  // 【補足】LLM が提案した不正な保存先を拒否することを検証する（パラメータ化テスト）。
  // - '../escape.md' 等: パストラバーサルでメモリ領域外に書く
  // - 'project/MeMoRy.md': 大文字小文字違いの索引ファイル名（大文字小文字を区別しない FS で索引を上書きし得る）
  // - 'PiNnEd/locked.md': 保護された pinned ディレクトリへの書き込み
  // いずれも計画段階で例外となり、target は作られない。
  it.each([
    '../escape.md',
    'project/../../escape.md',
    'project/MeMoRy.md',
    'PiNnEd/locked.md',
  ])('refuses the invalid proposed destination %s', async (filename) => {
    generateJson.mockResolvedValue({
      topics: [{ ...topic, filename }],
      conflicts: [],
    });
    await expect(
      prepareWorktreeMemoryMigration(config, source, signal),
    ).rejects.toThrow('invalid or duplicate topic');
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】シンボリックリンク（Windows では junction）による別名パスで旧ライブラリを指定した場合、
  // 指す先が正当な場所でも拒否し、LLM を呼ばないことを検証する。リンクを辿った読み書きの抜け道を塞ぐため。
  it('rejects a library alias even when it points within the runtime', async () => {
    const alias = getWorkspaceProjectMemoryRoot(path.join(base, 'alias'), base);
    await fs.symlink(path.dirname(source), path.dirname(alias), 'junction');
    await expect(
      prepareWorktreeMemoryMigration(config, alias, signal),
    ).rejects.toThrow('symlinked');
    expect(generateJson).not.toHaveBeenCalled();
  });

  // 【補足】入力がモデルのコンテキストウィンドウ（ここでは 8192 トークンに縮小）を超える場合、
  // LLM を呼ぶ前に 'too large for a single request' で拒否することを検証する（無駄な API 呼び出しと失敗を避ける）。
  it('rejects an input beyond the active model capacity before calling it', async () => {
    vi.spyOn(config, 'getModelContextWindowSize').mockReturnValue(8192);
    await fs.writeFile(path.join(source, 'old.md'), 'note '.repeat(10_000));
    await expect(
      prepareWorktreeMemoryMigration(config, source, signal),
    ).rejects.toThrow('too large for a single request');
    expect(generateJson).not.toHaveBeenCalled();
  });
});

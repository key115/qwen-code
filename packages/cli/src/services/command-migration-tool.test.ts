/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: command-migration-tool.ts（独自コマンドの .toml → .md 移行処理）の単体テスト。
// - detectTomlCommands(): ui/hooks/useCommandMigration.ts が移行ナッジを出すかの判定に使う。
// - migrateTomlCommands(): ui/AppContainer.tsx の handleCommandMigrationComplete から呼ばれる実際の移行。
// - generateMigrationPrompt(): 移行案内文の生成。
// モックではなく os.tmpdir() 配下の実ディレクトリに実ファイルを書いて検証する（ファイル操作の実挙動を確認するため）。
// 移行後の .md が markdown-command-parser.ts のスキーマで有効になるかも併せて確認している。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  detectTomlCommands,
  migrateTomlCommands,
  generateMigrationPrompt,
} from './command-migration-tool.js';
import {
  parseMarkdownCommand,
  MarkdownCommandDefSchema,
} from './markdown-command-parser.js';

describe('command-migration-tool', () => {
  let tempDir: string;

  // 【補足】各テストごとに一意な一時ディレクトリ（mkdtemp）を作り、テスト間でファイルが干渉しないようにする。
  // afterEach で vi.spyOn の差し替えを元に戻し（restoreAllMocks）、一時ディレクトリを丸ごと削除する。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-migration-test-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】detectTomlCommands: glob('**/*.toml') による検出。直下・サブディレクトリの両方を拾うこと、
  // ディレクトリが無ければ例外ではなく空配列を返すこと、.toml 以外は拾わないことを確認する。
  describe('detectTomlCommands', () => {
    it('should detect TOML files in directory', async () => {
      // Create some TOML files
      // TOML ファイルをいくつか作成する
      await fs.writeFile(
        path.join(tempDir, 'cmd1.toml'),
        'prompt = "test"',
        'utf-8',
      );
      await fs.writeFile(
        path.join(tempDir, 'cmd2.toml'),
        'prompt = "test"',
        'utf-8',
      );

      const tomlFiles = await detectTomlCommands(tempDir);

      expect(tomlFiles).toHaveLength(2);
      expect(tomlFiles).toContain('cmd1.toml');
      expect(tomlFiles).toContain('cmd2.toml');
    });

    it('should detect TOML files in subdirectories', async () => {
      const subdir = path.join(tempDir, 'subdir');
      await fs.mkdir(subdir);
      await fs.writeFile(
        path.join(subdir, 'nested.toml'),
        'prompt = "test"',
        'utf-8',
      );

      const tomlFiles = await detectTomlCommands(tempDir);

      expect(tomlFiles).toHaveLength(1);
      // 【補足】戻り値は commandDir からの相対パス（'subdir/nested.toml'）なので toContain で部分一致を見る。
      expect(tomlFiles[0]).toContain('nested.toml');
    });

    // 【補足】起動時にコマンドディレクトリが未作成でも、移行判定がエラーで落ちないことの確認。
    it('should return empty array for non-existent directory', async () => {
      const nonExistent = path.join(tempDir, 'does-not-exist');

      const tomlFiles = await detectTomlCommands(nonExistent);

      expect(tomlFiles).toEqual([]);
    });

    it('should not detect non-TOML files', async () => {
      await fs.writeFile(path.join(tempDir, 'file.txt'), 'text', 'utf-8');
      await fs.writeFile(path.join(tempDir, 'file.md'), 'markdown', 'utf-8');

      const tomlFiles = await detectTomlCommands(tempDir);

      expect(tomlFiles).toHaveLength(0);
    });
  });

  // 【補足】migrateTomlCommands: 変換結果・バックアップ/削除オプション・既存 .md の保護（競合や
  // シンボリックリンク含む）・空ディレクトリ時の結果を検証する。
  describe('migrateTomlCommands', () => {
    // 【補足】基本ケース。createBackup=true では元の .toml は .toml.backup に「改名」され、元の場所には残らない
    // （.toml と .md の両方からコマンドが重複ロードされるのを防ぐ設計）。
    it('should migrate TOML file to Markdown', async () => {
      const tomlContent = `prompt = "Test prompt"
description = "Test description"`;

      await fs.writeFile(path.join(tempDir, 'test.toml'), tomlContent, 'utf-8');

      const result = await migrateTomlCommands({
        commandDir: tempDir,
        createBackup: true,
        deleteOriginal: false,
      });

      expect(result.success).toBe(true);
      expect(result.convertedFiles).toContain('test.toml');
      expect(result.failedFiles).toHaveLength(0);

      // Check Markdown file was created
      // Markdown ファイルが作成されたことを確認する
      // 【補足】description は YAML フロントマター（frontmatter）に、prompt は本文に入る。
      const mdPath = path.join(tempDir, 'test.md');
      const mdContent = await fs.readFile(mdPath, 'utf-8');
      expect(mdContent).toContain('description: Test description');
      expect(mdContent).toContain('Test prompt');

      // Check backup was created (original renamed to .toml.backup)
      // バックアップが作成されたことを確認する（元ファイルは .toml.backup に改名される）
      // 【補足】fs.access は存在しないと reject するので、.then/.catch で true/false の真偽値に変換している。
      const backupPath = path.join(tempDir, 'test.toml.backup');
      const backupExists = await fs
        .access(backupPath)
        .then(() => true)
        .catch(() => false);
      expect(backupExists).toBe(true);

      // Original .toml file should not exist (renamed to .backup)
      // 元の .toml ファイルは存在しないはず（.backup に改名されたため）
      const tomlExists = await fs
        .access(path.join(tempDir, 'test.toml'))
        .then(() => true)
        .catch(() => false);
      expect(tomlExists).toBe(false);
    });

    // 【補足】deleteOriginal は createBackup=false のときだけ有効。元ファイル削除・.md 作成・バックアップ無しを確認。
    it('should delete original TOML when deleteOriginal is true', async () => {
      await fs.writeFile(
        path.join(tempDir, 'delete-me.toml'),
        'prompt = "Test"',
        'utf-8',
      );

      await migrateTomlCommands({
        commandDir: tempDir,
        createBackup: false,
        deleteOriginal: true,
      });

      // Original should be deleted
      // 元ファイルは削除されているはず
      const tomlExists = await fs
        .access(path.join(tempDir, 'delete-me.toml'))
        .then(() => true)
        .catch(() => false);
      expect(tomlExists).toBe(false);

      // Markdown should exist
      // Markdown は存在するはず
      const mdExists = await fs
        .access(path.join(tempDir, 'delete-me.md'))
        .then(() => true)
        .catch(() => false);
      expect(mdExists).toBe(true);

      // Backup should not exist (createBackup was false)
      // バックアップは存在しないはず（createBackup が false のため）
      const backupExists = await fs
        .access(path.join(tempDir, 'delete-me.toml.backup'))
        .then(() => true)
        .catch(() => false);
      expect(backupExists).toBe(false);
    });

    // 【補足】description = "false" のように YAML では真偽値と解釈されうる文字列が、フロントマターに
    // そのまま書かれると boolean false になってスキーマ検証に失敗する。変換側がクォート等で文字列として
    // 保持していることを、パーサー（parseMarkdownCommand）と Zod スキーマ（safeParse）で往復確認する。
    it('should preserve YAML-like descriptions as strings', async () => {
      const tomlContent = `prompt = "Test prompt"
description = "false"`;

      await fs.writeFile(path.join(tempDir, 'test.toml'), tomlContent, 'utf-8');

      const result = await migrateTomlCommands({
        commandDir: tempDir,
        createBackup: false,
      });

      expect(result.success).toBe(true);

      const mdContent = await fs.readFile(
        path.join(tempDir, 'test.md'),
        'utf-8',
      );
      const parsed = parseMarkdownCommand(mdContent);
      const validationResult = MarkdownCommandDefSchema.safeParse(parsed);

      expect(validationResult.success).toBe(true);
      // 【補足】この if は TypeScript の型の絞り込み（narrowing）用。以降 validationResult.data が型安全に参照できる。
      if (!validationResult.success) {
        throw new Error('expected migrated command to be valid markdown');
      }
      expect(validationResult.data.frontmatter?.description).toBe('false');
    });

    // 【補足】同名 .md が既にある場合は上書きせず、そのファイルを失敗（'already exists'）として記録する。
    it('should fail if Markdown file already exists', async () => {
      await fs.writeFile(
        path.join(tempDir, 'existing.toml'),
        'prompt = "Test"',
        'utf-8',
      );
      await fs.writeFile(
        path.join(tempDir, 'existing.md'),
        'Already exists',
        'utf-8',
      );

      const result = await migrateTomlCommands({
        commandDir: tempDir,
        createBackup: false,
      });

      expect(result.success).toBe(false);
      expect(result.failedFiles).toHaveLength(1);
      expect(result.failedFiles[0].file).toBe('existing.toml');
      expect(result.failedFiles[0].error).toContain('already exists');
    });

    // 【補足】TOCTOU（確認と使用の間の競合）対策の検証。fs.access をスパイして、実装が「.md は存在しない」と
    // 判断した直後（access が ENOENT で失敗するタイミング）に別プロセスが .md を作ったかのように下書きを書き込む。
    // 実装は writeFile の flag 'wx'（排他作成）で EEXIST となり、下書きを上書きせず、元の .toml も
    // 改名（バックアップ）せずに残すことを確認する。
    it('preserves a Markdown document created after the existence check', async () => {
      const tomlPath = path.join(tempDir, 'existing.toml');
      const markdownPath = path.join(tempDir, 'existing.md');
      const tomlContent = 'prompt = "Original command"';
      const draftContent = '# Independent Markdown draft\n';
      await fs.writeFile(tomlPath, tomlContent);

      let draftCreated = false;
      // 【補足】spyOn で差し替える前に本物の fs.access を退避し、モック内から呼び出せるようにする。
      const access = fs.access;
      vi.spyOn(fs, 'access').mockImplementation(async (filePath, mode) => {
        try {
          return await access(filePath, mode);
        } catch (error) {
          if (filePath === markdownPath && !draftCreated) {
            draftCreated = true;
            await fs.writeFile(markdownPath, draftContent, {
              encoding: 'utf-8',
              flag: 'wx',
            });
          }
          throw error;
        }
      });

      const result = await migrateTomlCommands({ commandDir: tempDir });

      expect(draftCreated).toBe(true);
      expect(result.success).toBe(false);
      expect(result.convertedFiles).toEqual([]);
      expect(result.failedFiles).toHaveLength(1);
      expect(result.failedFiles[0].file).toBe('existing.toml');
      expect(result.failedFiles[0].error).toContain('already exists');
      expect(await fs.readFile(markdownPath, 'utf8')).toBe(draftContent);
      expect(await fs.readFile(tomlPath, 'utf8')).toBe(tomlContent);
      await expect(fs.access(`${tomlPath}.backup`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    // File symlink creation requires extra privileges on Windows.
    // Windows ではファイルのシンボリックリンク作成に追加の権限が必要なため（このテストはスキップする）。
    // 【補足】リンク先が存在しない「宙ぶらりんの（dangling）」シンボリックリンクが linked.md にある場合、
    // fs.access はリンク先を辿って ENOENT になるため「存在しない」と誤判定しうる。それでも flag 'wx' による
    // 書き込みはリンク自体が存在するので EEXIST で失敗し、リンク先ファイル（unrelated.txt）を勝手に作らない
    // （= シンボリックリンク経由で意図しない場所へ書き込まない）ことを検証する。
    it.skipIf(process.platform === 'win32')(
      'refuses a dangling Markdown symlink without creating its target',
      async () => {
        const tomlPath = path.join(tempDir, 'linked.toml');
        const markdownPath = path.join(tempDir, 'linked.md');
        const symlinkTarget = path.join(tempDir, 'unrelated.txt');
        const tomlContent = 'prompt = "Original command"';
        await fs.writeFile(tomlPath, tomlContent);
        await fs.symlink(symlinkTarget, markdownPath);

        const result = await migrateTomlCommands({
          commandDir: tempDir,
          createBackup: false,
          deleteOriginal: true,
        });

        expect(result.success).toBe(false);
        expect(result.convertedFiles).toEqual([]);
        expect(result.failedFiles).toHaveLength(1);
        expect(result.failedFiles[0].file).toBe('linked.toml');
        expect(result.failedFiles[0].error).toContain('already exists');
        await expect(fs.access(symlinkTarget)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(await fs.readlink(markdownPath)).toBe(symlinkTarget);
        expect(await fs.readFile(tomlPath, 'utf8')).toBe(tomlContent);
      },
    );

    // 【補足】createBackup=false かつ deleteOriginal=false なら元の .toml はそのまま残る（.md と併存）。
    it('should handle migration without backup', async () => {
      await fs.writeFile(
        path.join(tempDir, 'no-backup.toml'),
        'prompt = "Test"',
        'utf-8',
      );

      const result = await migrateTomlCommands({
        commandDir: tempDir,
        createBackup: false,
        deleteOriginal: false,
      });

      expect(result.success).toBe(true);

      // Original TOML file should still exist (no backup, no delete)
      // 元の TOML ファイルはまだ存在するはず（バックアップも削除もしないため）
      const tomlExists = await fs
        .access(path.join(tempDir, 'no-backup.toml'))
        .then(() => true)
        .catch(() => false);
      expect(tomlExists).toBe(true);

      // Backup should not exist
      // バックアップは存在しないはず
      const backupExists = await fs
        .access(path.join(tempDir, 'no-backup.toml.backup'))
        .then(() => true)
        .catch(() => false);
      expect(backupExists).toBe(false);
    });

    it('should return success with empty results for no TOML files', async () => {
      const result = await migrateTomlCommands({
        commandDir: tempDir,
      });

      expect(result.success).toBe(true);
      expect(result.convertedFiles).toHaveLength(0);
      expect(result.failedFiles).toHaveLength(0);
    });
  });

  // 【補足】generateMigrationPrompt: 件数表示・ファイル一覧の省略ルール（5 件以下は全件、6 件以上は
  // 先頭 3 件＋「... and N more」）・0 件時の空文字を検証する。
  describe('generateMigrationPrompt', () => {
    it('should generate prompt for few files', () => {
      const files = ['cmd1.toml', 'cmd2.toml'];

      const prompt = generateMigrationPrompt(files);

      expect(prompt).toContain('Found 2 command file(s)');
      expect(prompt).toContain('cmd1.toml');
      expect(prompt).toContain('cmd2.toml');
      expect(prompt).toContain('qwen-code migrate-commands');
    });

    // 【補足】10 件のうち先頭 3 件だけ表示し、残り 7 件は「... and 7 more」にまとめられる。
    it('should truncate file list for many files', () => {
      const files = Array.from({ length: 10 }, (_, i) => `cmd${i}.toml`);

      const prompt = generateMigrationPrompt(files);

      expect(prompt).toContain('Found 10 command file(s)');
      expect(prompt).toContain('... and 7 more');
    });

    it('should return empty string for no files', () => {
      const prompt = generateMigrationPrompt([]);

      expect(prompt).toBe('');
    });

    it('should use singular form for single file', () => {
      const prompt = generateMigrationPrompt(['single.toml']);

      expect(prompt).toContain('Found 1 command file');
      // Don't check for plural since "files" appears in other parts of the message
      // メッセージの他の部分にも "files" が現れるため、複数形でないことはチェックしない
      // 【補足】実装の文言は 'command file(s)' なので、実際には単数専用の分岐は無い（'Found 1 command file' は
      // 'Found 1 command file(s)' の部分文字列として一致する）。
    });
  });
});

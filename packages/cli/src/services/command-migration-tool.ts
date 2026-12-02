/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool for migrating TOML commands to Markdown format.
 *
 * 日本語
 * TOML 形式のコマンドを Markdown 形式へ移行するためのツール。
 */

// 【補足】このファイルの役割: 独自コマンド（FileCommandLoader が読む .toml）を .md 形式へ変換する移行処理。
// - detectTomlCommands(): ui/hooks/useCommandMigration.ts が起動時に .toml の有無を調べ、移行を促す
//   ナッジ（通知 UI）を出すかを決める。
// - migrateTomlCommands(): ui/AppContainer.tsx の handleCommandMigrationComplete で、ユーザーが「はい」を
//   選んだときにプロジェクトとユーザーのコマンドディレクトリそれぞれに対して呼ばれる（バックアップ作成あり）。
// - 実際の TOML→Markdown 変換は core の utils/toml-to-markdown-converter.ts。

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { glob } from 'glob';
import { convertTomlToMarkdown } from '@qwen-code/qwen-code-core/utils/toml-to-markdown-converter.js';
import { t } from '../i18n/index.js';

// 【補足】移行結果。1 ファイルでも失敗すれば success=false。成功・失敗ファイルは commandDir からの相対パス。
export interface MigrationResult {
  success: boolean;
  convertedFiles: string[];
  failedFiles: Array<{ file: string; error: string }>;
}

export interface MigrationOptions {
  /** Directory containing command files （コマンドファイルを含むディレクトリ） */
  commandDir: string;
  /** Whether to create backups (default: true) （バックアップを作成するか（既定: true）） */
  createBackup?: boolean;
  /** Whether to delete original TOML files after migration (default: false) （移行後に元の TOML ファイルを削除するか（既定: false）） */
  // 【補足】deleteOriginal は createBackup=false のときだけ効く（バックアップ時は元ファイルを .backup に改名するため）。
  deleteOriginal?: boolean;
}

/**
 * Scans a directory for TOML command files.
 *
 * 日本語
 * ディレクトリ内の TOML コマンドファイルを探す。
 * 【補足】FileCommandLoader と違い dot: false なので、ドットで始まるファイル／ディレクトリは対象外。
 *
 * @param commandDir Directory to scan（走査するディレクトリ）
 * @returns Array of TOML file paths (relative to commandDir)（TOML ファイルのパス配列（commandDir からの相対パス））
 */
export async function detectTomlCommands(
  commandDir: string,
): Promise<string[]> {
  try {
    await fs.access(commandDir);
  } catch {
    // Directory doesn't exist
    // ディレクトリが存在しない
    return [];
  }

  const tomlFiles = await glob('**/*.toml', {
    cwd: commandDir,
    nodir: true,
    dot: false,
  });

  return tomlFiles;
}

/**
 * Migrates TOML command files to Markdown format.
 *
 * 日本語
 * TOML のコマンドファイルを Markdown 形式に移行する。
 * 【補足】ファイルごとに: 読み込み → 変換 → 同名 .md が無いことを確認 → 排他作成（flag 'wx'）で書き込み →
 * 元ファイルを .toml.backup に改名（または削除）。1 ファイルの失敗は記録して次へ進む（全体は止めない）。
 *
 * @param options Migration options（移行オプション）
 * @returns Migration result with details（詳細付きの移行結果）
 */
export async function migrateTomlCommands(
  options: MigrationOptions,
): Promise<MigrationResult> {
  // 【補足】分割代入 + 既定値: プロパティが undefined のときだけ `= true` / `= false` が使われる。
  const { commandDir, createBackup = true, deleteOriginal = false } = options;

  const result: MigrationResult = {
    success: true,
    convertedFiles: [],
    failedFiles: [],
  };

  // Detect TOML files
  // TOML ファイルを検出する
  const tomlFiles = await detectTomlCommands(commandDir);

  if (tomlFiles.length === 0) {
    return result;
  }

  // Process each TOML file
  // 各 TOML ファイルを処理する
  for (const relativeFile of tomlFiles) {
    const tomlPath = path.join(commandDir, relativeFile);

    try {
      // Read TOML file
      // TOML ファイルを読み込む
      const tomlContent = await fs.readFile(tomlPath, 'utf-8');

      // Convert to Markdown
      // Markdown に変換する
      const markdownContent = convertTomlToMarkdown(tomlContent);

      // Generate Markdown file path (same location, .md extension)
      // Markdown ファイルのパスを生成する（同じ場所、拡張子 .md）
      const markdownPath = tomlPath.replace(/\.toml$/, '.md');

      // Check if Markdown file already exists
      // Markdown ファイルが既に存在するか確認する
      // 【補足】存在すれば独自エラーを投げる。catch では ENOENT（存在しない）以外を再スローするので、
      // 「既に存在」のエラーは外側の catch に伝わり、このファイルは失敗として記録される。
      try {
        await fs.access(markdownPath);
        throw new Error(
          t('Markdown file already exists: {{filename}}', {
            filename: path.basename(markdownPath),
          }),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        // File doesn't exist, continue
        // ファイルは存在しないので続行する
      }

      // The destination may have appeared after the existence check.
      // 存在確認の後に書き込み先が現れている可能性がある。
      // 【補足】flag 'wx' は「存在しない場合のみ作成」（既存なら EEXIST で失敗）。確認と書き込みの間の
      // 競合（TOCTOU）で既存ファイルを上書きしないための対策。
      await fs.writeFile(markdownPath, markdownContent, {
        encoding: 'utf-8',
        flag: 'wx',
      });

      // Backup original if requested (rename to .toml.backup)
      // 要求があれば元ファイルをバックアップする（.toml.backup に改名）
      // 【補足】改名により .toml が無くなるため、FileCommandLoader が同じコマンドを .toml と .md の両方から
      // 読み込んで重複することを防げる。
      if (createBackup) {
        const backupPath = `${tomlPath}.backup`;
        await fs.rename(tomlPath, backupPath);
      } else if (deleteOriginal) {
        // Delete original if requested and no backup
        // バックアップなしで削除が要求されていれば元ファイルを削除する
        await fs.unlink(tomlPath);
      }

      result.convertedFiles.push(relativeFile);
    } catch (error) {
      result.success = false;
      result.failedFiles.push({
        file: relativeFile,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}

/**
 * Generates a migration report message.
 *
 * 日本語
 * 移行を案内するメッセージを生成する。
 * 【補足】ファイルが 5 件以下なら全件、6 件以上なら先頭 3 件＋「ほか N 件」を表示する。文言は t() で多言語化。
 * 【推測】本番コードからの呼び出しは見当たらず（テストのみ）、案内文中の `qwen-code migrate-commands`
 * というサブコマンドもリポジトリ内に定義が見当たらない。現在の移行 UI は useCommandMigration.ts のナッジ。
 *
 * @param tomlFiles List of TOML files found（見つかった TOML ファイルの一覧）
 * @returns Human-readable migration prompt message（人が読める移行案内メッセージ）
 */
export function generateMigrationPrompt(tomlFiles: string[]): string {
  if (tomlFiles.length === 0) {
    return '';
  }

  const count = tomlFiles.length;
  const moreCount = tomlFiles.length - 3;
  const fileList =
    tomlFiles.length <= 5
      ? tomlFiles.map((f) => `  - ${f}`).join('\n')
      : `  - ${tomlFiles.slice(0, 3).join('\n  - ')}\n  - ${t('... and {{count}} more', { count: String(moreCount) })}`;

  return `
⚠  ${t('TOML Command Format Deprecation Notice')}

${t('Found {{count}} command file(s) in TOML format:', { count: String(count) })}
${fileList}

${t('The TOML format for commands is being deprecated in favor of Markdown format.')}
${t('Markdown format is more readable and easier to edit.')}

${t('You can migrate these files automatically using:')}
  qwen-code migrate-commands

${t('Or manually convert each file:')}
  - ${t('TOML: prompt = "..." / description = "..."')}
  - ${t('Markdown: YAML frontmatter + content')}

${t('The migration tool will:')}
  ✓ ${t('Convert TOML files to Markdown')}
  ✓ ${t('Create backups of original files')}
  ✓ ${t('Preserve all command functionality')}

${t('TOML format will continue to work for now, but migration is recommended.')}
`.trim();
}

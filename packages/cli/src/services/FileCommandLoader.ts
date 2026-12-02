/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが置いた .toml / .md ファイルを独自スラッシュコマンドとして読み込むローダー。
// - 探索先: ユーザー共通ディレクトリ（Storage.getUserCommandsDir()、~/.qwen/commands 相当）→
//   プロジェクト（.qwen/commands 相当）→ 有効な拡張機能の commands ディレクトリ。
// - サブディレクトリはコマンド名の名前空間になる（例: commands/git/commit.toml → /git:commit）。
//   名前の計算と実行時処理（引数・シェル・@ファイル注入）は command-factory.ts に委譲する。
// - Markdown 形式の解析は markdown-command-parser.ts。
// - 呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts / ui/opentui/slash-dispatch.ts /
//   nonInteractiveCliCommands.ts で CommandService.create() に渡される。
import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import path from 'node:path';
import toml from '@iarna/toml';
import { glob } from 'glob';
import { z } from 'zod';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  createDebugLogger,
  EXTENSIONS_CONFIG_FILENAME,
  Storage,
} from '@qwen-code/qwen-code-core';
import type { ICommandLoader } from './types.js';
import { stripUtf8Bom } from '../config/execution-sandbox-settings.js';
import {
  parseMarkdownCommand,
  MarkdownCommandDefSchema,
} from './markdown-command-parser.js';
import {
  createSlashCommandFromDefinition,
  type CommandDefinition,
} from './command-factory.js';
import type { SlashCommand } from '../ui/commands/types.js';

// 【補足】探索対象ディレクトリ 1 件。extensionName があれば拡張機能由来（衝突時のリネームや表示ラベルに使う）。
interface CommandDirectory {
  path: string;
  extensionName?: string;
}

const debugLogger = createDebugLogger('FILE_COMMAND_LOADER');

/**
 * Defines the Zod schema for a command definition file. This serves as the
 * single source of truth for both validation and type inference.
 *
 * 日本語
 * コマンド定義ファイル（TOML）の Zod スキーマを定義する。検証と型推論の両方における唯一の情報源となる。
 * 【補足】Zod はランタイム検証ライブラリ。Java の Bean Validation と違い、スキーマから TS の型も
 * 導出できる（z.infer）。prompt は必須の文字列、description は任意。
 */
const TomlCommandDefSchema = z.object({
  prompt: z.string({
    error: (issue) =>
      issue.input === undefined
        ? "The 'prompt' field is required."
        : "The 'prompt' field must be a string.",
  }),
  description: z.string().optional(),
});

/**
 * Discovers and loads custom slash commands from .toml files in both the
 * user's global config directory and the current project's directory.
 *
 * This loader is responsible for:
 * - Recursively scanning command directories.
 * - Parsing and validating TOML files.
 * - Adapting valid definitions into executable SlashCommand objects.
 * - Handling file system errors and malformed files gracefully.
 *
 * 日本語
 * ユーザーのグローバル設定ディレクトリと現在のプロジェクトのディレクトリの両方にある .toml ファイルから、
 * 独自スラッシュコマンドを探索して読み込む。
 *
 * このローダーの責務:
 * - コマンドディレクトリを再帰的に走査する。
 * - TOML ファイルを解析・検証する。
 * - 有効な定義を実行可能な SlashCommand オブジェクトに変換する。
 * - ファイルシステムのエラーや不正なファイルを穏便に処理する。
 *
 * 【補足】実装では .toml に加えて .md（Markdown + frontmatter）形式も読み込む。
 */
export class FileCommandLoader implements ICommandLoader {
  private readonly projectRoot: string;
  // 【補足】folderTrustEnabled: フォルダ信頼機能自体が有効か / folderTrust: 現在のフォルダが信頼済みか。
  // 機能有効かつ未信頼のフォルダでは、ファイルコマンドを一切読み込まない（任意のプロンプト／シェル実行を防ぐ）。
  private readonly folderTrustEnabled: boolean;
  private readonly folderTrust: boolean;

  constructor(private readonly config: Config | null) {
    this.folderTrustEnabled = !!config?.getFolderTrustFeature();
    this.folderTrust = !!config?.getFolderTrust();
    this.projectRoot = config?.getProjectRoot() || process.cwd();
  }

  /**
   * Loads all commands from user, project, and extension directories.
   * Returns commands in order: user → project → extensions (alphabetically).
   *
   * Order is important for conflict resolution in CommandService:
   * - User/project commands (without extensionName) use "last wins" strategy
   * - Extension commands (with extensionName) get renamed if conflicts exist
   *
   * 日本語
   * ユーザー・プロジェクト・拡張機能のディレクトリからすべてのコマンドを読み込む。
   * 返す順序は ユーザー → プロジェクト → 拡張機能（アルファベット順）。
   *
   * この順序は CommandService での衝突解決に重要:
   * - ユーザー／プロジェクトのコマンド（extensionName なし）は「後勝ち」戦略
   * - 拡張機能のコマンド（extensionName あり）は衝突があればリネームされる
   *
   * @param signal An AbortSignal to cancel the loading process.（読み込み処理を中断するための AbortSignal）
   * @returns A promise that resolves to an array of all loaded SlashCommands.（読み込んだ全 SlashCommand の配列に解決される Promise）
   */
  async loadCommands(signal: AbortSignal): Promise<SlashCommand[]> {
    if (this.config?.getBareMode?.()) {
      debugLogger.debug('Bare mode enabled, skipping auto-discovered commands');
      return [];
    }

    const allCommands: SlashCommand[] = [];
    // 【補足】glob の設定: nodir=ファイルのみ、dot=ドットファイルも対象、signal=中断可能、
    // follow=シンボリックリンク先のディレクトリも辿る。
    const globOptions = {
      nodir: true,
      dot: true,
      signal,
      follow: true,
    };

    // Load commands from each directory
    // 各ディレクトリからコマンドを読み込む
    const commandDirs = this.getCommandDirectories();
    for (const dirInfo of commandDirs) {
      try {
        // Scan both .toml and .md files
        // .toml と .md の両方のファイルを走査する
        const tomlFiles = await glob('**/*.toml', {
          ...globOptions,
          cwd: dirInfo.path,
        });
        const mdFiles = await glob('**/*.md', {
          ...globOptions,
          cwd: dirInfo.path,
        });

        // 【補足】未信頼フォルダではここで即座に空配列を返す（ユーザーディレクトリ分も含めて全体を読み込まない）。
        // 判定が glob の後にあるため走査コストは発生するが、結果は使われない。
        if (this.folderTrustEnabled && !this.folderTrust) {
          return [];
        }

        // Process TOML files
        // TOML ファイルを処理する
        const tomlCommandPromises = tomlFiles.map((file) =>
          this.parseAndAdaptTomlFile(
            path.join(dirInfo.path, file),
            dirInfo.path,
            dirInfo.extensionName,
          ),
        );

        // Process Markdown files
        // Markdown ファイルを処理する
        const mdCommandPromises = mdFiles.map((file) =>
          this.parseAndAdaptMarkdownFile(
            path.join(dirInfo.path, file),
            dirInfo.path,
            dirInfo.extensionName,
          ),
        );

        // 【補足】1 ディレクトリ内の全ファイルを Promise.all で並列に解析する。
        // 個々の解析関数は失敗時に null を返す（例外を投げない）ので、1 ファイルの不正で全体は止まらない。
        const commands = (
          await Promise.all([...tomlCommandPromises, ...mdCommandPromises])
        ).filter((cmd): cmd is SlashCommand => cmd !== null);

        // Add all commands without deduplication
        // 重複排除はせずにすべてのコマンドを追加する（重複の解決は CommandService が行う）
        allCommands.push(...commands);
      } catch (error) {
        // Ignore ENOENT (directory doesn't exist) and AbortError (operation was cancelled)
        // ENOENT（ディレクトリが存在しない）と AbortError（処理が中断された）は無視する
        const isEnoent = (error as NodeJS.ErrnoException).code === 'ENOENT';
        const isAbortError =
          error instanceof Error && error.name === 'AbortError';
        if (!isEnoent && !isAbortError) {
          debugLogger.error(
            `[FileCommandLoader] Error loading commands from ${dirInfo.path}:`,
            error,
          );
        }
      }
    }

    return allCommands;
  }

  /**
   * Get all command directories in order for loading.
   * User commands → Project commands → Extension commands
   * This order ensures extension commands can detect all conflicts.
   *
   * 日本語
   * 読み込み順に並んだ、すべてのコマンドディレクトリを取得する。
   * ユーザーのコマンド → プロジェクトのコマンド → 拡張機能のコマンド
   * この順序により、拡張機能のコマンドがすべての衝突を検出できる。
   */
  private getCommandDirectories(): CommandDirectory[] {
    const dirs: CommandDirectory[] = [];

    const storage = this.config?.storage ?? new Storage(this.projectRoot);

    // 1. User commands
    // 1. ユーザーのコマンド
    dirs.push({ path: Storage.getUserCommandsDir() });

    // 2. Project commands (override user commands)
    // 2. プロジェクトのコマンド（ユーザーのコマンドを上書きする）
    dirs.push({ path: storage.getProjectCommandsDir() });

    // 3. Extension commands (processed last to detect all conflicts)
    // 3. 拡張機能のコマンド（すべての衝突を検出するため最後に処理する）
    // 【補足】有効な拡張機能のみ対象。'agent-plugins-v1' 形式や AgentPlugins 由来のものは除外する
    // （それらのコマンドは別の仕組みで読み込まれる【推測】）。
    if (this.config) {
      const activeExtensions = this.config
        .getExtensions()
        .filter(
          (ext) =>
            ext.isActive &&
            ext.format !== 'agent-plugins-v1' &&
            ext.installMetadata?.originSource !== 'AgentPlugins',
        )
        .sort((a, b) => a.name.localeCompare(b.name)); // Sort alphabetically for deterministic loading （読み込み順を決定的にするためアルファベット順に並べる）

      // Collect command directories from each extension
      // 各拡張機能からコマンドディレクトリを集める
      for (const ext of activeExtensions) {
        // Get commands paths from extension config
        // 拡張機能の設定からコマンドのパスを取得する
        const commandsPaths = this.getExtensionCommandsPaths(ext);

        for (const cmdPath of commandsPaths) {
          dirs.push({
            path: cmdPath,
            extensionName: ext.displayName ?? ext.name,
          });
        }
      }
    }

    return dirs;
  }

  /**
   * Get commands paths from an extension.
   * Returns paths from config.commands if specified, otherwise defaults to 'commands' directory.
   *
   * 日本語
   * 拡張機能からコマンドのパスを取得する。
   * 拡張機能設定（EXTENSIONS_CONFIG_FILENAME）に config.commands があればそのパスを返し、
   * 無ければ既定の 'commands' ディレクトリを使う。
   * 【補足】config.commands は文字列 1 つでも配列でもよい。相対パスは拡張機能ディレクトリ基準で解決し、
   * 実在するものだけを返す。同期 fs API を使っているのは読み込み時に一度だけ呼ばれるため【推測】。
   */
  private getExtensionCommandsPaths(ext: {
    path: string;
    name: string;
  }): string[] {
    // Try to get extension config
    // 拡張機能の設定の取得を試みる
    try {
      const configPath = path.join(ext.path, EXTENSIONS_CONFIG_FILENAME);
      if (fsSync.existsSync(configPath)) {
        const configContent = fsSync.readFileSync(configPath, 'utf-8');
        const config = JSON.parse(stripUtf8Bom(configContent));

        if (config.commands) {
          const commandsArray = Array.isArray(config.commands)
            ? config.commands
            : [config.commands];

          return commandsArray
            .map((cmdPath: string) =>
              path.isAbsolute(cmdPath) ? cmdPath : path.join(ext.path, cmdPath),
            )
            .filter((cmdPath: string) => {
              try {
                return fsSync.existsSync(cmdPath);
              } catch {
                return false;
              }
            });
        }
      }
    } catch (error) {
      debugLogger.warn(
        `Failed to read extension config for ${ext.name}:`,
        error,
      );
    }

    // Default fallback: use 'commands' directory
    // 既定のフォールバック: 'commands' ディレクトリを使う
    const defaultPath = path.join(ext.path, 'commands');
    try {
      if (fsSync.existsSync(defaultPath)) {
        return [defaultPath];
      }
    } catch {
      // Ignore
      // 無視する
    }

    return [];
  }

  /**
   * Parses a single .toml file and transforms it into a SlashCommand object.
   *
   * 日本語
   * 1 つの .toml ファイルを解析し、SlashCommand オブジェクトに変換する。
   * 【補足】手順: 読み込み → BOM 除去して TOML 解析 → Zod で検証 → command-factory.ts で生成。
   * どの段階で失敗しても例外は投げず、ログを出して null を返す。
   * 【注意: 実装との差異】@param extensionName は「コマンド名の接頭辞」とあるが、実際には名前に接頭辞は付かず、
   * 説明文の先頭に `[拡張名]` が付くだけ。名前の `拡張名.` 接頭辞は CommandService.create() が衝突時のみ付ける。
   *
   * @param filePath The absolute path to the .toml file.（.toml ファイルの絶対パス）
   * @param baseDir The root command directory for name calculation.（コマンド名計算の基準となるコマンドディレクトリ）
   * @param extensionName Optional extension name to prefix commands with.（コマンドに付ける拡張機能名（任意））
   * @returns A promise resolving to a SlashCommand, or null if the file is invalid.（SlashCommand、不正なファイルなら null に解決される Promise）
   */
  private async parseAndAdaptTomlFile(
    filePath: string,
    baseDir: string,
    extensionName?: string,
  ): Promise<SlashCommand | null> {
    let fileContent: string;
    try {
      fileContent = await fs.readFile(filePath, 'utf-8');
    } catch (error: unknown) {
      debugLogger.error(
        `[FileCommandLoader] Failed to read file ${filePath}:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }

    let parsed: unknown;
    try {
      // Markdown commands already ignore a leading BOM; do the same here.
      // Markdown コマンドは既に先頭の BOM を無視しているので、ここでも同様にする。
      parsed = toml.parse(stripUtf8Bom(fileContent));
    } catch (error: unknown) {
      debugLogger.error(
        `[FileCommandLoader] Failed to parse TOML file ${filePath}:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }

    // 【補足】safeParse は例外を投げずに { success, data | error } を返す（parse は失敗時に例外）。
    const validationResult = TomlCommandDefSchema.safeParse(parsed);

    if (!validationResult.success) {
      debugLogger.error(
        `[FileCommandLoader] Skipping invalid command file: ${filePath}. Validation errors:`,
        validationResult.error.flatten(),
      );
      return null;
    }

    const validDef = validationResult.data;

    // Use factory to create command
    // ファクトリを使ってコマンドを生成する
    return createSlashCommandFromDefinition(
      filePath,
      baseDir,
      validDef,
      extensionName,
      '.toml',
    );
  }

  /**
   * Parses a single .md file and transforms it into a SlashCommand object.
   *
   * 日本語
   * 1 つの .md ファイルを解析し、SlashCommand オブジェクトに変換する。
   * 【補足】Markdown の本文がプロンプト、YAML frontmatter（先頭の --- で囲まれた部分）の
   * description / when_to_use / argument-hint / disable-model-invocation がメタデータになる。
   *
   * @param filePath The absolute path to the .md file.（.md ファイルの絶対パス）
   * @param baseDir The root command directory for name calculation.（コマンド名計算の基準となるコマンドディレクトリ）
   * @param extensionName Optional extension name to prefix commands with.（コマンドに付ける拡張機能名（任意））
   * @returns A promise resolving to a SlashCommand, or null if the file is invalid.（SlashCommand、不正なファイルなら null に解決される Promise）
   */
  private async parseAndAdaptMarkdownFile(
    filePath: string,
    baseDir: string,
    extensionName?: string,
  ): Promise<SlashCommand | null> {
    let fileContent: string;
    try {
      fileContent = await fs.readFile(filePath, 'utf-8');
    } catch (error: unknown) {
      debugLogger.error(
        `[FileCommandLoader] Failed to read file ${filePath}:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }

    let parsed: ReturnType<typeof parseMarkdownCommand>;
    try {
      parsed = parseMarkdownCommand(fileContent);
    } catch (error: unknown) {
      debugLogger.error(
        `[FileCommandLoader] Failed to parse Markdown file ${filePath}:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }

    const validationResult = MarkdownCommandDefSchema.safeParse(parsed);

    if (!validationResult.success) {
      debugLogger.error(
        `[FileCommandLoader] Skipping invalid command file: ${filePath}. Validation errors:`,
        validationResult.error.flatten(),
      );
      return null;
    }

    const validDef = validationResult.data;

    // Convert to CommandDefinition format
    // CommandDefinition 形式に変換する
    const definition: CommandDefinition = {
      prompt: validDef.prompt,
      description:
        validDef.frontmatter?.description &&
        typeof validDef.frontmatter.description === 'string'
          ? validDef.frontmatter.description
          : undefined,
      whenToUse: validDef.frontmatter?.when_to_use,
      argumentHint: validDef.frontmatter?.['argument-hint'],
      disableModelInvocation:
        validDef.frontmatter?.['disable-model-invocation'],
    };

    // Use factory to create command
    // ファクトリを使ってコマンドを生成する
    return createSlashCommandFromDefinition(
      filePath,
      baseDir,
      definition,
      extensionName,
      '.md',
    );
  }
}

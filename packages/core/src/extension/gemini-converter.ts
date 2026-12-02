/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Converter for Gemini extensions to Qwen Code format.
 *
 * 日本語
 * Gemini CLI 用の拡張機能を Qwen Code 形式へ変換するコンバーター。
 */

// 【補足】このファイルの役割: Gemini CLI 拡張機能（`gemini-extension.json` を持つディレクトリ）を
// Qwen Code 拡張機能（`qwen-extension.json`）へ変換する。具体的には、一時ディレクトリへ全ファイルを複製し、
// `commands/` 配下の TOML 形式のカスタムコマンドを Markdown 形式に変換し、マニフェストを書き出す。
// 主な呼び出し元: packages/core/src/extension/extension-converter.ts の convertCompatibleExtension 系の処理
// （qwen-extension.json が無く gemini-extension.json がある場合）、managed-package.ts（設定のみ変換）。
// また、シンボリックリンク封じ込め用のユーティリティ isPathWithin / realPathWithin / copyDirectory を
// 他ファイルと共有している（claude-converter.ts は 3 つすべて、qoder-converter.ts・extension-store.ts は
// realPathWithin のみを import）。これは信頼できないリポジトリから
// 取得した拡張機能がホスト上の任意ファイルを読み出す攻撃を防ぐためのセキュリティ上重要な部分）。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { glob } from 'glob';
import type { ExtensionConfig } from './extensionManager.js';
import type { ExtensionSetting } from './extensionSettings.js';
import { ExtensionStorage } from './storage.js';
import { convertTomlToMarkdown } from '../utils/toml-to-markdown-converter.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('GEMINI_CONVERTER');

// 【補足】gemini-extension.json のうち、変換で使う項目だけを表した型。
// contextFileName は単一のファイル名か、その配列（`string | string[]` のユニオン型）。
export interface GeminiExtensionConfig {
  name: string;
  version: string;
  mcpServers?: Record<string, unknown>;
  contextFileName?: string | string[];
  settings?: ExtensionSetting[];
}

/**
 * Converts a Gemini extension config to Qwen Code format.
 *
 * 日本語
 * Gemini 拡張機能の設定を Qwen Code 形式に変換する。
 * 【補足】ディスクには書き込まず、gemini-extension.json を読んで ExtensionConfig オブジェクトを返すだけ。
 * name と version が無ければ例外。項目は名前がほぼ同じなので直接対応付けている。
 * @param extensionDir Path to the Gemini extension directory （Gemini 拡張機能ディレクトリのパス）
 * @returns Qwen ExtensionConfig （Qwen 形式の ExtensionConfig）
 */
export function convertGeminiToQwenConfig(
  extensionDir: string,
): ExtensionConfig {
  const configFilePath = path.join(extensionDir, 'gemini-extension.json');
  // The manifest may be a symlink in an untrusted clone; refuse to follow it
  // outside the extension (would read an arbitrary JSON-shaped host file),
  // matching the Claude-format manifest guards.
  // マニフェストは信頼できないクローン内のシンボリックリンクかもしれない。拡張機能の外を指す場合は
  // 辿るのを拒否する（辿るとホスト上の任意の JSON 形式ファイルを読んでしまう）。Claude 形式マニフェストの
  // ガードと同じ扱い。
  if (!realPathWithin(configFilePath, extensionDir)) {
    throw new Error(
      `Gemini extension config at ${configFilePath} resolves through a symlink outside the extension`,
    );
  }
  const configContent = fs.readFileSync(configFilePath, 'utf-8');
  const geminiConfig: GeminiExtensionConfig = JSON.parse(configContent);
  // Validate required fields
  // 必須フィールドを検証する
  // 【補足】JSON.parse の結果を型注釈で GeminiExtensionConfig として受けているが、実行時の型検査はない
  // （TypeScript の型はコンパイル時のみ）。そのため必須項目だけは手動で確認している。
  if (!geminiConfig.name || !geminiConfig.version) {
    throw new Error(
      'Gemini extension config must have name and version fields',
    );
  }

  const settings: ExtensionSetting[] | undefined = geminiConfig.settings;

  // Direct field mapping
  // フィールドをそのまま対応付ける
  // 【補足】`ExtensionConfig['mcpServers']` はインデックスアクセス型（indexed access type）で、
  // ExtensionConfig の mcpServers プロパティの型を取り出している。unknown からの型アサーション（as）なので検証は行わない。
  return {
    name: geminiConfig.name,
    version: geminiConfig.version,
    mcpServers: geminiConfig.mcpServers as ExtensionConfig['mcpServers'],
    contextFileName: geminiConfig.contextFileName,
    settings,
  };
}

/**
 * Converts a complete Gemini extension package to Qwen Code format.
 * Creates a new temporary directory with:
 * 1. Converted qwen-extension.json
 * 2. Commands converted from TOML to MD
 * 3. All other files/folders preserved
 *
 *
 * 日本語
 * Gemini 拡張機能パッケージ全体を Qwen Code 形式に変換する。
 * 新しい一時ディレクトリを作成し、その中に以下を用意する:
 * 1. 変換済みの qwen-extension.json
 * 2. TOML から MD に変換したコマンド
 * 3. それ以外のファイル/フォルダはすべてそのまま
 * 【補足】元のディレクトリは変更しない。返された convertedDir を呼び出し元（extension-converter.ts）が
 * インストール元として使う。途中で失敗したら一時ディレクトリを削除してから例外を再送出する。
 *
 * @param extensionDir Path to the Gemini extension directory （Gemini 拡張機能ディレクトリのパス）
 * @returns Object containing converted config and the temporary directory path （変換後の設定と一時ディレクトリのパスを持つオブジェクト）
 */
export async function convertGeminiExtensionPackage(
  extensionDir: string,
): Promise<{ config: ExtensionConfig; convertedDir: string }> {
  const geminiConfig = convertGeminiToQwenConfig(extensionDir);

  // Create temporary directory for converted extension
  // 変換後の拡張機能用に一時ディレクトリを作成する
  const tmpDir = await ExtensionStorage.createTmpDir();

  try {
    // Step 1: Copy all files and directories to temporary directory
    // 手順 1: すべてのファイルとディレクトリを一時ディレクトリへコピーする
    // 【補足】confineRoot を省略しているので、extensionDir の実パスが封じ込めルートになる。
    await copyDirectory(extensionDir, tmpDir);

    // Step 2: Convert TOML commands to Markdown in commands folder
    // 手順 2: commands フォルダ内の TOML コマンドを Markdown に変換する
    const commandsDir = path.join(tmpDir, 'commands');
    if (fs.existsSync(commandsDir)) {
      await convertCommandsDirectory(commandsDir);
    }

    // Step 3: Create qwen-extension.json with converted config
    // 手順 3: 変換済みの設定で qwen-extension.json を作成する
    const qwenConfigPath = path.join(tmpDir, 'qwen-extension.json');
    fs.writeFileSync(
      qwenConfigPath,
      JSON.stringify(geminiConfig, null, 2),
      'utf-8',
    );

    return {
      config: geminiConfig,
      convertedDir: tmpDir,
    };
  } catch (error) {
    // Clean up temporary directory on error
    // エラー時は一時ディレクトリを片付ける
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
      // 片付け時のエラーは無視する（元のエラーを優先して投げ直すため）
    }
    throw error;
  }
}

/**
 * True when `child` equals or is nested under `parent`. Both must already be
 * absolute, resolved paths. Shared containment primitive for the symlink
 * confinement guards (kept in one place so the rule can't drift between files).
 *
 * 日本語
 * `child` が `parent` と等しいか、その配下にあるとき true。両方とも絶対パスかつ解決済みであること。
 * シンボリックリンク封じ込めガードで共有する包含判定の基本関数（ファイル間で規則がずれないよう 1 か所にまとめている）。
 * 【補足】`parent + path.sep` と比較するのは、`/a/foo` が `/a/foobar` の親と誤判定されるのを防ぐため。
 * なお agent-plugins-v1/paths.ts にも同名で引数順が逆（root, candidate）の別関数がある点に注意。
 */
export function isPathWithin(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

/**
 * True when `target` exists and its real (symlink-resolved) path stays within
 * `root`'s real path. Both sides are resolved with `fs.realpathSync` so a
 * symlink in an untrusted source cannot point a read/copy at a file outside
 * the package. Returns false for missing or broken paths.
 *
 * 日本語
 * `target` が存在し、その実パス（シンボリックリンク解決後のパス）が `root` の実パスの内側に収まるとき true。
 * 両側とも `fs.realpathSync` で解決するので、信頼できないソース内のシンボリックリンクで、パッケージ外の
 * ファイルを読み込み/コピーさせることはできない。存在しないパスや壊れたリンクでは false を返す。
 */
export function realPathWithin(target: string, root: string): boolean {
  try {
    return isPathWithin(fs.realpathSync(target), fs.realpathSync(root));
  } catch {
    return false;
  }
}

/**
 * Recursively copies a directory and its contents.
 * @param source Source directory path
 * @param destination Destination directory path
 * @param confineRoot If set, any symlink whose real target escapes this
 *   directory is skipped. Defaults to `fs.realpathSync(source)` when omitted.
 *   Always pass this explicitly when `source` originates from untrusted input.
 *
 * 日本語
 * ディレクトリとその中身を再帰的にコピーする。
 * - source: コピー元ディレクトリのパス
 * - destination: コピー先ディレクトリのパス
 * - confineRoot: 指定すると、実際のリンク先がこのディレクトリの外に出るシンボリックリンクはスキップされる。
 *   省略時は `fs.realpathSync(source)` が既定値。`source` が信頼できない入力に由来する場合は常に明示的に渡すこと。
 * 【補足】シンボリックリンクはリンクとして複製せず、リンク先の実体（ファイル/ディレクトリ）をコピーする
 * （＝出力にはシンボリックリンクが残らない）。ソケット・FIFO などの特殊ファイルはコピーしない。
 * claude-converter.ts からも使われる。
 */
export async function copyDirectory(
  source: string,
  destination: string,
  confineRoot?: string,
): Promise<void> {
  // Create destination directory if it doesn't exist
  // コピー先ディレクトリが存在しなければ作成する
  if (!fs.existsSync(destination)) {
    fs.mkdirSync(destination, { recursive: true });
  }

  // Symlinks in an (untrusted) source are dereferenced and their *target*
  // content is copied below, so a link escaping the package — e.g.
  // `skills/leak.txt -> ~/.ssh/id_rsa` — would otherwise pull host files into
  // the output. Pin a confinement root (the package's real path) on the first
  // call and thread it through recursion to reject escaping symlink targets.
  //
  // 日本語
  // （信頼できない）ソース内のシンボリックリンクは下でリンク先を辿られ、その「リンク先」の内容がコピーされる。
  // そのため、パッケージ外へ抜けるリンク（例: `skills/leak.txt -> ~/.ssh/id_rsa`）があると、ホストのファイルが
  // 出力に取り込まれてしまう。最初の呼び出しで封じ込めルート（パッケージの実パス）を固定し、それを再帰呼び出しに
  // 引き継いで、外へ抜けるリンク先を拒否する。
  let root = confineRoot;
  if (root === undefined) {
    try {
      root = fs.realpathSync(source);
    } catch {
      root = path.resolve(source);
    }
  }

  const entries = fs.readdirSync(source, { withFileTypes: true });

  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name);
    const destPath = path.join(destination, entry.name);

    if (entry.isDirectory()) {
      await copyDirectory(sourcePath, destPath, root);
    } else if (entry.isSymbolicLink()) {
      // Resolve symlink and copy the target content, but only when the target
      // stays inside the package root.
      // シンボリックリンクを解決してリンク先の内容をコピーする。ただしリンク先がパッケージルート内に
      // 収まる場合に限る。
      try {
        const realPath = fs.realpathSync(sourcePath);
        if (!isPathWithin(realPath, root)) {
          debugLogger.warn(
            `Skipping symlink that escapes the package: ${sourcePath} -> ${realPath}`,
          );
          continue;
        }
        const targetStat = fs.statSync(realPath);
        if (targetStat.isDirectory()) {
          await copyDirectory(realPath, destPath, root);
        } else if (targetStat.isFile()) {
          fs.copyFileSync(realPath, destPath);
        }
        // Skip sockets, FIFOs, etc.
        // ソケットや FIFO などはスキップする
      } catch {
        // Skip broken symlinks
        // 壊れたシンボリックリンクはスキップする
      }
    } else if (entry.isFile()) {
      fs.copyFileSync(sourcePath, destPath);
    }
    // Skip sockets, FIFOs, block devices, and character devices
    // ソケット、FIFO、ブロックデバイス、キャラクターデバイスはスキップする
  }
}

/**
 * Converts all TOML command files in a directory to Markdown format.
 *
 * 日本語
 * ディレクトリ内のすべての TOML コマンドファイルを Markdown 形式に変換する。
 * 【補足】Gemini CLI のカスタムスラッシュコマンドは TOML、Qwen Code は Markdown（frontmatter 付き）で
 * 定義するため変換が必要。変換は utils/toml-to-markdown-converter.ts の convertTomlToMarkdown() が行い、
 * 変換後は元の .toml を削除する。1 ファイルの失敗で全体を止めず、警告ログを出して続行する。
 * @param commandsDir Path to the commands directory （commands ディレクトリのパス）
 */
async function convertCommandsDirectory(commandsDir: string): Promise<void> {
  // Find all .toml files in the commands directory
  // commands ディレクトリ内のすべての .toml ファイルを探す
  // 【補足】dot: false なのでドットで始まるファイル/ディレクトリは対象外。
  const tomlFiles = await glob('**/*.toml', {
    cwd: commandsDir,
    nodir: true,
    dot: false,
  });

  // Convert each TOML file to Markdown
  // 各 TOML ファイルを Markdown に変換する
  for (const relativeFile of tomlFiles) {
    const tomlPath = path.join(commandsDir, relativeFile);

    try {
      // Read TOML file
      // TOML ファイルを読む
      const tomlContent = fs.readFileSync(tomlPath, 'utf-8');

      // Convert to Markdown
      // Markdown に変換する
      const markdownContent = convertTomlToMarkdown(tomlContent);

      // Generate Markdown file path (same location, .md extension)
      // Markdown ファイルのパスを生成する（同じ場所で、拡張子を .md にする）
      const markdownPath = tomlPath.replace(/\.toml$/, '.md');

      // Write Markdown file
      // Markdown ファイルを書き込む
      fs.writeFileSync(markdownPath, markdownContent, 'utf-8');

      // Delete original TOML file
      // 元の TOML ファイルを削除する
      fs.unlinkSync(tomlPath);
    } catch (error) {
      debugLogger.warn(
        `Warning: Failed to convert command file ${relativeFile}: ${error instanceof Error ? error.message : String(error)}`,
      );
      // Continue with other files even if one fails
      // 1 つ失敗しても他のファイルの変換を続ける
    }
  }
}

/**
 * Checks if a config object is in Gemini format.
 * This is a heuristic check based on typical Gemini extension patterns.
 * @param config Configuration object to check
 * @returns true if config appears to be Gemini format
 *
 * 日本語
 * 設定が Gemini 形式かどうかを判定する。
 * Gemini 拡張機能の典型的なパターンに基づくヒューリスティック（経験則的）な判定。
 * - config: 判定対象の設定オブジェクト
 * - 戻り値: Gemini 形式らしければ true
 * 【注意: 実装との差異】@param は `config`（設定オブジェクト）と書かれているが、実際の引数は
 * `extensionDir`（拡張機能ディレクトリのパス）で、関数内で gemini-extension.json を読み込んでいる。
 * 【補足】extension-converter.ts から、qwen-extension.json が無い場合に呼ばれる。
 * JSON.parse の例外はここでは捕捉しないので、壊れた gemini-extension.json は呼び出し元へ例外として伝わる。
 */
export function isGeminiExtensionConfig(extensionDir: string) {
  const configFilePath = path.join(extensionDir, 'gemini-extension.json');
  if (!fs.existsSync(configFilePath)) {
    return false;
  }
  // Don't read through a symlink that escapes the extension during detection.
  // 判定中に、拡張機能の外へ抜けるシンボリックリンクを経由して読み込まない。
  if (!realPathWithin(configFilePath, extensionDir)) {
    return false;
  }

  const configContent = fs.readFileSync(configFilePath, 'utf-8');
  const parsedConfig = JSON.parse(configContent);

  if (typeof parsedConfig !== 'object' || parsedConfig === null) {
    return false;
  }

  const obj = parsedConfig as Record<string, unknown>;

  // Must have name and version
  // name と version が必須
  if (typeof obj['name'] !== 'string' || typeof obj['version'] !== 'string') {
    return false;
  }

  // Check for Gemini-specific settings format
  // Gemini 固有の settings 形式かを確認する
  if (obj['settings'] && Array.isArray(obj['settings'])) {
    const firstSetting = obj['settings'][0];
    if (
      firstSetting &&
      typeof firstSetting === 'object' &&
      'envVar' in firstSetting
    ) {
      return true;
    }
  }

  // If it has Gemini-specific fields but not Qwen-specific fields, likely Gemini
  // Gemini 固有のフィールドがあって Qwen 固有のフィールドが無ければ、おそらく Gemini 形式
  // 【注意: 実装との差異】実際には Gemini/Qwen 固有フィールドの有無は何も確認しておらず、name と version が
  // 文字列なら（上の settings 判定の結果にかかわらず）常に true を返す。つまり上の settings の分岐は結果に影響しない。
  return true;
}

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CLI path resolution and subprocess spawning utilities
 *
 * 日本語
 * CLI 実行ファイルのパス解決と、子プロセス起動情報の組み立てを行うユーティリティ。
 */

// 【補足】このファイルの役割: SDK が裏で起動する qwen CLI（子プロセス）を「何のコマンドで、
// どの引数で」起動するかを決める。
// - 主な入口は prepareSpawnInfo()。transport/ProcessTransport.ts のコンストラクタと
//   query/createQuery.ts から、ユーザー指定の options.pathToQwenExecutable を渡して呼ばれる。
// - 指定が無い場合は SDK パッケージに同梱された dist/cli/cli.js（bundled CLI）を探して使う。
// - 指定がある場合は「コマンド名」「.js ファイル」「.ts ファイル」「ネイティブバイナリ」を判別し、
//   node / bun / tsx 経由で起動するか、直接起動するかを決める。
// 実際の spawn は ProcessTransport 側で行い、このファイルは起動情報（SpawnInfo）を返すだけ。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * Executable types supported by the SDK
 * （SDK がサポートする実行形式の種類）
 */
export type ExecutableType = 'node' | 'bun' | 'tsx' | 'native';

/**
 * Spawn information for CLI process
 * （CLI プロセスを起動するための情報）
 *
 * 【補足】ProcessTransport はこれを child_process.spawn(command, [...args, ...CLI オプション]) に使う。
 */
export type SpawnInfo = {
  /** Command to execute (e.g., 'node', 'bun', 'tsx', or native binary path) （実行するコマンド。node・bun・tsx、またはネイティブバイナリのパス） */
  command: string;
  /** Arguments to pass to command （コマンドに渡す引数。JS ファイル実行時はそのスクリプトのパス） */
  args: string[];
  /** Type of executable detected （判定された実行形式） */
  type: ExecutableType;
  /** Original input that was resolved （解決前の元の入力値。同梱 CLI を使う場合は空文字） */
  originalInput: string;
};

/**
 * Get the directory containing the current module (ESM or CJS)
 * （このモジュールが置かれているディレクトリを取得する。ESM・CJS どちらでも動くようにする）
 *
 * 【補足】SDK は ESM（import）と CommonJS（require）の両方の形式で配布される。
 * ESM では import.meta.url（file:// 形式の URL）から、CJS では __dirname からパスを得る。
 * 片方の環境ではもう片方の仕組みが存在しないため、try/catch で順に試している。
 */
function getCurrentModuleDir(): string {
  let moduleDir: string | null = null;

  try {
    if (typeof import.meta !== 'undefined' && import.meta.url) {
      moduleDir = path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // Fall through to CJS
    // CJS の方法にフォールバックする
  }

  if (!moduleDir) {
    try {
      if (typeof __dirname !== 'undefined') {
        moduleDir = __dirname;
      }
    } catch {
      // Fall through
      // 次の処理へ進む
    }
  }

  if (moduleDir) {
    return path.normalize(moduleDir);
  }
  throw new Error('Cannot find module directory.');
}

/**
 * Find the SDK package root directory
 * （SDK パッケージのルートディレクトリを探す）
 *
 * 【補足】探し方は 2 段階:
 *   1. Node のモジュール解決（require.resolve）で '@qwen-code/sdk/package.json' を探し、
 *      その隣に dist/cli/cli.js があればそこをルートとする（npm でインストールされた通常ケース）。
 *   2. 失敗したら、このファイルのディレクトリから親へ 1 つずつ遡り、dist/cli/cli.js を持つ
 *      package.json のあるディレクトリを探す。name が '@qwen-code/sdk' なら即決定、
 *      そうでなければ最初に見つかった候補（bestMatch）を予備として覚えておく。
 *   見つからなければ null。
 */
function findSdkPackageRoot(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const packageJsonPath = require.resolve('@qwen-code/sdk/package.json');
    const packageRoot = path.dirname(packageJsonPath);
    const cliPath = path.join(packageRoot, 'dist', 'cli', 'cli.js');
    if (fs.existsSync(cliPath)) {
      return packageRoot;
    }
  } catch {
    // Continue to fallback strategy
    // 失敗したら次のフォールバック手段（親ディレクトリを遡る探索）へ進む
  }

  const currentDir = getCurrentModuleDir();
  let dir = currentDir;
  const root = path.parse(dir).root;
  let bestMatch: string | null = null;

  while (dir !== root) {
    const packageJsonPath = path.join(dir, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      const cliPath = path.join(dir, 'dist', 'cli', 'cli.js');
      if (fs.existsSync(cliPath)) {
        try {
          const packageJson = JSON.parse(
            fs.readFileSync(packageJsonPath, 'utf-8'),
          );
          if (packageJson.name === '@qwen-code/sdk') {
            return dir;
          }
          if (!bestMatch) {
            bestMatch = dir;
          }
        } catch {
          if (!bestMatch) {
            bestMatch = dir;
          }
        }
      }
    }
    dir = path.dirname(dir);
  }

  return bestMatch;
}

/**
 * Normalize path separators for regex matching
 * （正規表現でマッチさせやすいよう、Windows の \ 区切りを / に統一する）
 */
function normalizeForRegex(dirPath: string): string {
  return dirPath.replace(/\\/g, '/');
}

/**
 * Resolve bundled CLI using import.meta.url relative path
 * （import.meta.url からの相対パスで同梱 CLI を探す）
 *
 * 【補足】ビルド後は dist/index.js の隣に dist/cli/cli.js が置かれる想定なので、
 * 「このファイルと同じディレクトリの cli/cli.js」を見る。
 */
function tryResolveCliFromImportMeta(): string | null {
  try {
    if (typeof import.meta !== 'undefined' && import.meta.url) {
      const currentFilePath = fileURLToPath(import.meta.url);
      const currentDir = path.dirname(currentFilePath);
      const cliPath = path.join(currentDir, 'cli', 'cli.js');
      if (fs.existsSync(cliPath)) {
        return cliPath;
      }
    }
  } catch {
    // Ignore errors
    // エラーは無視する（CJS 環境など import.meta が使えない場合）
  }
  return null;
}

/**
 * Get all candidate paths for the bundled CLI
 * （同梱 CLI がありそうなパス候補をすべて列挙する）
 *
 * 【補足】実行形態ごとに CLI の置き場所が異なるため、候補を優先順に並べる:
 *   1. import.meta.url 基準の cli/cli.js（ビルド済み ESM）
 *   2. モジュールディレクトリ直下の cli/cli.js（ビルド済み CJS）
 *   3. ソースから直接実行（src/utils）している場合のパッケージ dist/cli/cli.js（開発・テスト時）
 *   4. findSdkPackageRoot() で見つけたパッケージの dist/cli/cli.js
 *   5. モノレポ内なら、リポジトリルートの dist/cli.js（npm run bundle の成果物）
 * 実在チェックは getBundledCliPath() 側で行い、ここでは存在しないパスも含めて返す
 * （エラーメッセージに「探した場所」として表示するため）。
 */
function getBundledCliCandidatePaths(): string[] {
  const candidates: string[] = [];

  const importMetaResolved = tryResolveCliFromImportMeta();
  if (importMetaResolved) {
    candidates.push(importMetaResolved);
  }

  try {
    const currentDir = getCurrentModuleDir();
    const normalizedDir = normalizeForRegex(currentDir);

    candidates.push(path.join(currentDir, 'cli', 'cli.js'));

    if (/\/src\/utils$/.test(normalizedDir)) {
      const packageRoot = path.dirname(path.dirname(currentDir));
      candidates.push(path.join(packageRoot, 'dist', 'cli', 'cli.js'));
    }

    const packageRoot = findSdkPackageRoot();
    if (packageRoot) {
      candidates.push(path.join(packageRoot, 'dist', 'cli', 'cli.js'));
    }

    const monorepoMatch = normalizedDir.match(
      /^(.+?)\/packages\/sdk-typescript/,
    );
    if (monorepoMatch && monorepoMatch[1]) {
      const monorepoRoot =
        process.platform === 'win32'
          ? monorepoMatch[1].replace(/\//g, '\\')
          : monorepoMatch[1];
      candidates.push(path.join(monorepoRoot, 'dist', 'cli.js'));
    }
  } catch {
    const packageRoot = findSdkPackageRoot();
    if (packageRoot) {
      candidates.push(path.join(packageRoot, 'dist', 'cli', 'cli.js'));
    }
  }

  return candidates;
}

/**
 * Find the bundled CLI path
 * （候補の中から実在する最初の同梱 CLI パスを返す。無ければ null）
 */
function getBundledCliPath(): string | null {
  const candidates = getBundledCliCandidatePaths();

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Find the bundled CLI path or throw error
 * （同梱 CLI のパスを返す。見つからなければ、探した場所と回避策を含むエラーを投げる）
 */
export function findBundledCliPath(): string {
  const bundledCli = getBundledCliPath();
  if (bundledCli) {
    return bundledCli;
  }

  const candidates = getBundledCliCandidatePaths();
  throw new Error(
    'Bundled qwen CLI not found. The CLI should be included in the SDK package.\n' +
      'Searched locations:\n' +
      candidates.map((c) => `  - ${c}`).join('\n') +
      '\n\nIf you need to use a custom CLI, provide explicit path:\n' +
      '  • query({ pathToQwenExecutable: "/path/to/cli.js" })',
  );
}

/**
 * Validate file exists and is a file
 * （パスが存在し、ディレクトリではなくファイルであることを確認する）
 */
function validateFilePath(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Executable file not found at '${filePath}'. ` +
        'Please check the file path and ensure the file exists.',
    );
  }

  const stats = fs.statSync(filePath);
  if (!stats.isFile()) {
    throw new Error(
      `Path '${filePath}' exists but is not a file. ` +
        'Please provide a path to an executable file.',
    );
  }
}

/**
 * Check if path contains separators (file path vs command name)
 * （区切り文字を含むかで「ファイルパス」か「PATH 上のコマンド名」かを判別する）
 */
function isFilePath(spec: string): boolean {
  return spec.includes('/') || spec.includes('\\');
}

/**
 * Check if file is JavaScript
 * （拡張子から JavaScript ファイルかを判定する）
 */
function isJavaScriptFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ['.js', '.mjs', '.cjs'].includes(ext);
}

/**
 * Check if file is TypeScript
 * （拡張子から TypeScript ファイルかを判定する）
 */
function isTypeScriptFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ['.ts', '.tsx'].includes(ext);
}

/**
 * Check if command is available in PATH
 * （コマンドが PATH 上に存在するかを確認する）
 *
 * 【補足】Windows では where、それ以外では which を同期実行（execSync）し、終了コード 0 なら存在とみなす。
 * 1 秒でタイムアウトさせ、起動処理全体が固まらないようにしている。
 */
function isCommandAvailable(command: string): boolean {
  try {
    const whichCommand = process.platform === 'win32' ? 'where' : 'which';
    execSync(`${whichCommand} ${command}`, {
      stdio: 'ignore',
      timeout: 1000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if tsx is available
 * （TypeScript を直接実行できる tsx コマンドが使えるかを確認する）
 */
function isTsxAvailable(): boolean {
  return isCommandAvailable('tsx');
}

/**
 * Get JavaScript runtime type (bun if running under bun, otherwise node)
 * （JavaScript ランタイムの種類を返す。Bun 上で動いていれば bun、それ以外は node）
 *
 * 【補足】Bun では process.versions に bun キーが存在することを利用して判定している。
 */
function getJsRuntimeType(): 'bun' | 'node' {
  if (
    typeof process !== 'undefined' &&
    'versions' in process &&
    'bun' in process.versions
  ) {
    return 'bun';
  }
  return 'node';
}

/**
 * Prepare spawn information for CLI process
 * （CLI プロセスの起動情報を組み立てる）
 *
 * 【補足】executableSpec（ユーザー指定の pathToQwenExecutable）に応じた分岐:
 *   - 空文字            → エラー
 *   - 未指定            → 同梱 CLI を「今動いている node/bun（process.execPath）」で実行
 *   - 区切り無しの名前  → PATH 上のコマンドとしてそのまま実行（例: 'qwen'）。
 *                        英数字・. _ - 以外を含む名前は、コマンドインジェクション防止のため拒否
 *   - .js/.mjs/.cjs     → process.execPath でそのスクリプトを実行
 *   - .ts/.tsx          → tsx が使えれば tsx で実行（使えなければ下のネイティブ扱いに落ちる）
 *   - それ以外のファイル → ネイティブ実行ファイルとして直接実行
 */
export function prepareSpawnInfo(executableSpec?: string): SpawnInfo {
  if (executableSpec !== undefined && executableSpec.trim() === '') {
    throw new Error('Executable path cannot be empty');
  }

  if (executableSpec === undefined) {
    const bundledCliPath = findBundledCliPath();
    return {
      command: process.execPath,
      args: [bundledCliPath],
      type: getJsRuntimeType(),
      originalInput: '',
    };
  }

  if (!isFilePath(executableSpec)) {
    if (!/^[a-zA-Z0-9._-]+$/.test(executableSpec)) {
      throw new Error(
        `Invalid command name '${executableSpec}'. ` +
          'Command names should only contain letters, numbers, dots, hyphens, and underscores.',
      );
    }
    return {
      command: executableSpec,
      args: [],
      type: 'native',
      originalInput: executableSpec,
    };
  }

  const resolvedPath = path.resolve(executableSpec);
  validateFilePath(resolvedPath);

  if (isJavaScriptFile(resolvedPath)) {
    return {
      command: process.execPath,
      args: [resolvedPath],
      type: getJsRuntimeType(),
      originalInput: executableSpec,
    };
  }

  if (isTypeScriptFile(resolvedPath)) {
    if (isTsxAvailable()) {
      return {
        command: 'tsx',
        args: [resolvedPath],
        type: 'tsx',
        originalInput: executableSpec,
      };
    }
  }

  return {
    command: resolvedPath,
    args: [],
    type: 'native',
    originalInput: executableSpec,
  };
}

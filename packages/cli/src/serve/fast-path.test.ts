/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` の高速起動経路（fast path）のテスト。
// fast path は packages/cli/src/cli.ts から動的 import され、通常の yargs 解析・全設定ローダー
// （config/settings.ts）を通さずにデーモンを素早く起動する仕組み（実装: ./fast-path.ts と ./fast-path-settings.ts）。
// このテストは大きく 3 つを検証する:
// 1. 「CLI entry import boundary」: 高速経路が重いモジュール（UI、ACP ランタイム、core 全体）を
// 静的 import していないこと（ソース文字列や TypeScript AST を読んで import グラフを検査する）。
// 2. 「argument parsing」: parseServeFastPathArgs() が commands/serve.ts（yargs 定義）と同じ解釈をし、
// 扱えないフラグは { kind: 'fallback' } で通常経路に任せること。
// 3. 「environment bootstrap」: .env / settings.json / settings.env の読み込み順・フォルダ信頼（folder trust）・
// 危険な環境変数（デーモンのトークンやローダー系キー）の拒否が、全設定ローダーと同じ挙動になること。
// テストは実ファイルを一時ディレクトリに作り、process.env を書き換えるため、afterEach で必ず元に戻す。
import { afterEach, describe, expect, it, vi } from 'vitest';
import yargs, { type Argv } from 'yargs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { QWEN_DIR, Storage } from '@qwen-code/qwen-code-core';

import {
  bootstrapServeFastPathEnvironment,
  parseServeFastPathArgs,
  tryRunServeFastPath,
  waitForServeRuntimeOrExit,
} from './fast-path.js';
import {
  consumeServeFastPathRejectedLoaderKeys,
  loadServeFastPathEnvironment,
  loadServeFastPathSettings,
  preResolveServeFastPathHomeEnvOverrides,
  resetServeFastPathHomeEnvBootstrapForTesting,
} from './fast-path-settings.js';
import { resetLoaderKeyRejectionReportingForTesting } from '../config/shared-env-keys.js';
import {
  getGlobalQwenDirLite,
  SETTINGS_DIRECTORY_NAME,
} from '../config/storage-paths-lite.js';
import { RUNTIME_STARTUP_CANCELLED_MESSAGE } from './runtime-startup-errors.js';
import {
  resetTrustedFoldersForTesting,
  TrustLevel,
} from '../config/trustedFolders.js';
import { HEADLESS_YOLO_NO_SANDBOX_WARNING } from '../utils/headlessSafetyWarnings.js';
import * as runQwenServeModule from './run-qwen-serve.js';
import type { ServeFastPathSettings } from './fast-path-settings.js';
import type { Settings } from '../config/settingsSchema.js';
import { serveCommand } from '../commands/serve.js';

// 【補足】各テストが作る一時ディレクトリ。afterEach で削除するためモジュール変数に保持する。
let tempWorkspace: string | undefined;
let tempLaunchCwd: string | undefined;
let tempQwenHome: string | undefined;
let tempSymlink: string | undefined;
// 【補足】テストで書き換える環境変数の「元の値」を退避しておく。afterEach で 1 つずつ復元し、
// テスト間で process.env の変更が漏れないようにする（Node.js の process.env はプロセス全体で共有されるグローバル状態）。
const originalToken = process.env['QWEN_SERVER_TOKEN'];
const originalQwenHome = process.env['QWEN_HOME'];
const originalHome = process.env['HOME'];
const originalUserProfile = process.env['USERPROFILE'];
const originalQwenRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
const originalConversationsDir = process.env['QWEN_CONVERSATIONS_DIR'];
const originalMcpApprovalsPath = process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
const originalSystemSettingsPath =
  process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
const originalSystemDefaultsPath =
  process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
const originalTrustedFoldersPath =
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
const originalReferencedToken = process.env['FAST_PATH_REFERENCED_TOKEN'];
const originalRateLimit = process.env['QWEN_SERVE_RATE_LIMIT'];
const originalRateLimitPrompt = process.env['QWEN_SERVE_RATE_LIMIT_PROMPT'];
const originalCloudShell = process.env['CLOUD_SHELL'];
const originalGoogleCloudProject = process.env['GOOGLE_CLOUD_PROJECT'];
const originalNodeCompileCache = process.env['NODE_COMPILE_CACHE'];
const originalNodeDisableCompileCache =
  process.env['NODE_DISABLE_COMPILE_CACHE'];
const originalPendingCompileCache =
  process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];
const originalCwd = process.cwd();
const cliPackageRoot = process.cwd();
// 【補足】vitest はパッケージディレクトリ（packages/cli）から実行される前提なので、
// process.cwd() を CLI パッケージのルートとして使い、'src/cli.ts' などの相対パスを解決する。

// 【補足】collectStaticSourceGraph() の結果。
// - localFiles: 静的 import で辿れたローカル .ts/.tsx（パッケージルートからの相対パス）
// - externalValueImports: 値として import している外部パッケージ指定子（型だけの import は除く）
// - unresolvedLocalImports: 解決できなかった相対 import（テストで空であることを確認する）
interface StaticSourceGraph {
  localFiles: Set<string>;
  externalValueImports: Set<string>;
  unresolvedLocalImports: string[];
}

// 【補足】Windows の区切り文字 \ を / に揃え、OS に依存せず比較できるようにする。
function normalizePathForTest(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

// 【補足】import/export 文の `from '...'` 部分が文字列リテラルならその文字列を返す。
function moduleSpecifierText(
  specifier: ts.Expression | undefined,
): string | undefined {
  if (!specifier || !ts.isStringLiteral(specifier)) return undefined;
  return specifier.text;
}

// 【補足】import 文が「実行時の値」を読み込むかを判定する。
// `import type { X }` や `import { type X }` だけの文は TypeScript のコンパイル時に消える
// （verbatimModuleSyntax）ため、モジュール読み込みコストに影響しない。それらは false を返して無視する。
// `import './x.js'`（副作用 import, importClause なし）や `import {} from` は実行時に読み込まれるので true。
function importDeclarationHasRuntimeValue(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name) return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return true;
  if (bindings.elements.length === 0) return true;
  return bindings.elements.some((element) => !element.isTypeOnly);
}

// 【補足】export ... from 文（再エクスポート）版の同じ判定。`export * from` も実行時に読み込まれる。
function exportDeclarationHasRuntimeValue(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return false;
  const clause = node.exportClause;
  if (!clause) return true;
  if (ts.isNamespaceExport(clause)) return true;
  if (clause.elements.length === 0) return true;
  return clause.elements.some((element) => !element.isTypeOnly);
}

// 【補足】相対 import 指定子を実ファイルパスに解決する。ESM のソースは './foo.js' と書くが実体は
// foo.ts / foo.tsx なので拡張子を置き換えて候補を作り、存在するものを返す。見つからなければ undefined。
function resolveLocalSourceImport(
  importer: string,
  specifier: string,
): string | undefined {
  const basePath = resolve(dirname(importer), specifier);
  const candidates = specifier.endsWith('.js')
    ? [`${basePath.slice(0, -3)}.ts`, `${basePath.slice(0, -3)}.tsx`]
    : [
        `${basePath}.ts`,
        `${basePath}.tsx`,
        join(basePath, 'index.ts'),
        join(basePath, 'index.tsx'),
      ];
  return candidates.find((candidate) => existsSync(candidate));
}

// 【補足】entryFile から「値の静的 import」を再帰的に辿り、到達可能なファイル集合を作る。
// TypeScript コンパイラ API（ts.createSourceFile）で AST を作り、トップレベルの import/export 文だけを見る。
// 動的 import（await import('...')）は辿らない。つまり「起動時に必ず読み込まれるモジュール」の閉包を得る。
// 正規表現で 1 ファイルずつ確認するより、推移的な依存（A → B → 禁止モジュール）も漏れなく検出できる。
function collectStaticSourceGraph(entryFile: string): StaticSourceGraph {
  const visited = new Set<string>();
  const localFiles = new Set<string>();
  const externalValueImports = new Set<string>();
  const unresolvedLocalImports: string[] = [];

  function visit(filePath: string): void {
    const normalizedFilePath = resolve(filePath);
    if (visited.has(normalizedFilePath)) return;
    visited.add(normalizedFilePath);
    localFiles.add(
      normalizePathForTest(relative(cliPackageRoot, normalizedFilePath)),
    );

    const sourceText = readFileSync(normalizedFilePath, 'utf8');
    const sourceFile = ts.createSourceFile(
      normalizedFilePath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      normalizedFilePath.endsWith('.tsx')
        ? ts.ScriptKind.TSX
        : ts.ScriptKind.TS,
    );

    for (const statement of sourceFile.statements) {
      let specifier: string | undefined;
      let hasRuntimeValue = false;
      if (ts.isImportDeclaration(statement)) {
        specifier = moduleSpecifierText(statement.moduleSpecifier);
        hasRuntimeValue = importDeclarationHasRuntimeValue(statement);
      } else if (ts.isExportDeclaration(statement)) {
        specifier = moduleSpecifierText(statement.moduleSpecifier);
        hasRuntimeValue = exportDeclarationHasRuntimeValue(statement);
      }
      if (!specifier || !hasRuntimeValue) continue;
      if (!specifier.startsWith('.')) {
        externalValueImports.add(specifier);
        continue;
      }
      const resolvedImport = resolveLocalSourceImport(
        normalizedFilePath,
        specifier,
      );
      if (!resolvedImport) {
        unresolvedLocalImports.push(
          `${normalizePathForTest(relative(cliPackageRoot, normalizedFilePath))} -> ${specifier}`,
        );
        continue;
      }
      visit(resolvedImport);
    }
  }

  visit(entryFile);
  return { localFiles, externalValueImports, unresolvedLocalImports };
}

// 【補足】QWEN_HOME（ユーザー設定ディレクトリ ~/.qwen 相当）を一時ディレクトリに差し替える。
// 開発者マシンの実際の ~/.qwen/settings.json や .env がテスト結果に影響しないようにするための隔離処理。
// システム設定ファイルのパスも一時ディレクトリ内の（存在しない）ファイルに向ける。
function useTempQwenHome(): string {
  tempQwenHome = realpathSync(
    mkdtempSync(join(os.tmpdir(), 'qws-fast-path-home-')),
  );
  process.env['QWEN_HOME'] = tempQwenHome;
  // getUserLevelEnvPathsFastPath always includes os.homedir() candidates,
  // so redirect HOME/USERPROFILE too — a real ~/.env or ~/.qwen/.env would
  // otherwise leak keys and warning counts into these tests.
  //
  // 日本語
  // getUserLevelEnvPathsFastPath は常に os.homedir() 配下の候補も含めるため、HOME/USERPROFILE も
  // 差し替える。そうしないと実際の ~/.env や ~/.qwen/.env のキーや警告数がテストに漏れ込んでしまう。
  process.env['HOME'] = tempQwenHome;
  process.env['USERPROFILE'] = tempQwenHome;
  process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = join(
    tempQwenHome,
    'system-settings.json',
  );
  process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = join(
    tempQwenHome,
    'system-defaults.json',
  );
  return tempQwenHome;
}

// 【補足】本物の serve コマンド定義（commands/serve.ts の builder）を適用した yargs パーサーを作る。
// fast path の解析結果と「正解」である yargs の解析結果・オプション一覧を比較するために使う。
// exitProcess(false)/fail(false) でエラー時にプロセスを終了させない。
function buildServeCommandParser(): Argv {
  return (serveCommand.builder as (argv: Argv) => Argv)(
    yargs([]).exitProcess(false).fail(false).locale('en'),
  );
}

// 【補足】全設定ローダー（loadSettings）が返す Settings から、fast path のローダーが扱う
// フィールド（ServeFastPathSettings）だけを同じ形で抜き出す。
// 「全設定ローダーと fast path の結果が一致するか」を比較するテスト（'matches the full settings loader ...'）で使う。
// undefined のキーは含めない（toEqual の比較で余計な差分を出さないため）。
function pickServeFastPathComparable(
  settings: Settings,
): ServeFastPathSettings {
  const out: ServeFastPathSettings = {};
  if (settings.env) {
    out.env = settings.env;
  }
  if (
    settings.general?.chatRecording !== undefined ||
    settings.general?.language !== undefined
  ) {
    out.general = {
      ...(settings.general.chatRecording !== undefined
        ? { chatRecording: settings.general.chatRecording }
        : {}),
      ...(settings.general.language !== undefined
        ? { language: settings.general.language }
        : {}),
    };
  }
  if (settings.advanced?.excludedEnvVars !== undefined) {
    out.advanced = {
      ...(out.advanced ?? {}),
      excludedEnvVars: settings.advanced.excludedEnvVars,
    };
  }
  if (settings.advanced?.runtimeOutputDir !== undefined) {
    out.advanced = {
      ...(out.advanced ?? {}),
      runtimeOutputDir: settings.advanced.runtimeOutputDir,
    };
  }
  if (settings.security?.folderTrust?.enabled !== undefined) {
    out.security = {
      folderTrust: { enabled: settings.security.folderTrust.enabled },
    };
  }
  if (settings.tools?.approvalMode !== undefined) {
    out.tools = {
      ...(out.tools ?? {}),
      approvalMode: settings.tools.approvalMode,
    };
  }
  if (settings.tools?.sandbox !== undefined) {
    out.tools = { ...(out.tools ?? {}), sandbox: settings.tools.sandbox };
  }
  if (settings.context?.fileName !== undefined) {
    out.context = {
      ...(out.context ?? {}),
      fileName: settings.context.fileName,
    };
  }
  if (settings.context?.fileFiltering?.customIgnoreFiles !== undefined) {
    out.context = {
      ...(out.context ?? {}),
      fileFiltering: {
        customIgnoreFiles: settings.context.fileFiltering.customIgnoreFiles,
      },
    };
  }
  if (settings.policy?.permissionStrategy !== undefined) {
    out.policy = {
      ...(out.policy ?? {}),
      permissionStrategy: settings.policy.permissionStrategy,
    };
  }
  if (settings.policy?.consensusQuorum !== undefined) {
    out.policy = {
      ...(out.policy ?? {}),
      consensusQuorum: settings.policy.consensusQuorum,
    };
  }
  return out;
}

// 【補足】各テスト後の後片付け。モック（vi.spyOn）を戻し、カレントディレクトリと退避した環境変数を復元し、
// fast-path-settings / trustedFolders のモジュール内キャッシュをリセットし、一時ディレクトリを削除する。
// 環境変数は「元が未定義なら delete、そうでなければ元の値を再代入」する（空文字を代入すると未定義と区別されるため）。
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  if (originalToken === undefined) {
    delete process.env['QWEN_SERVER_TOKEN'];
  } else {
    process.env['QWEN_SERVER_TOKEN'] = originalToken;
  }
  if (originalQwenHome === undefined) {
    delete process.env['QWEN_HOME'];
  } else {
    process.env['QWEN_HOME'] = originalQwenHome;
  }
  if (originalHome === undefined) {
    delete process.env['HOME'];
  } else {
    process.env['HOME'] = originalHome;
  }
  if (originalUserProfile === undefined) {
    delete process.env['USERPROFILE'];
  } else {
    process.env['USERPROFILE'] = originalUserProfile;
  }
  if (originalSystemSettingsPath === undefined) {
    delete process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
  } else {
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = originalSystemSettingsPath;
  }
  if (originalSystemDefaultsPath === undefined) {
    delete process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
  } else {
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = originalSystemDefaultsPath;
  }
  if (originalTrustedFoldersPath === undefined) {
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  } else {
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = originalTrustedFoldersPath;
  }
  if (originalReferencedToken === undefined) {
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
  } else {
    process.env['FAST_PATH_REFERENCED_TOKEN'] = originalReferencedToken;
  }
  if (originalRateLimit === undefined) {
    delete process.env['QWEN_SERVE_RATE_LIMIT'];
  } else {
    process.env['QWEN_SERVE_RATE_LIMIT'] = originalRateLimit;
  }
  if (originalRateLimitPrompt === undefined) {
    delete process.env['QWEN_SERVE_RATE_LIMIT_PROMPT'];
  } else {
    process.env['QWEN_SERVE_RATE_LIMIT_PROMPT'] = originalRateLimitPrompt;
  }
  if (originalCloudShell === undefined) {
    delete process.env['CLOUD_SHELL'];
  } else {
    process.env['CLOUD_SHELL'] = originalCloudShell;
  }
  if (originalGoogleCloudProject === undefined) {
    delete process.env['GOOGLE_CLOUD_PROJECT'];
  } else {
    process.env['GOOGLE_CLOUD_PROJECT'] = originalGoogleCloudProject;
  }
  if (originalNodeCompileCache === undefined) {
    delete process.env['NODE_COMPILE_CACHE'];
  } else {
    process.env['NODE_COMPILE_CACHE'] = originalNodeCompileCache;
  }
  if (originalNodeDisableCompileCache === undefined) {
    delete process.env['NODE_DISABLE_COMPILE_CACHE'];
  } else {
    process.env['NODE_DISABLE_COMPILE_CACHE'] = originalNodeDisableCompileCache;
  }
  if (originalPendingCompileCache === undefined) {
    delete process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];
  } else {
    process.env['QWEN_CODE_PENDING_COMPILE_CACHE'] =
      originalPendingCompileCache;
  }
  if (originalQwenRuntimeDir === undefined) {
    delete process.env['QWEN_RUNTIME_DIR'];
  } else {
    process.env['QWEN_RUNTIME_DIR'] = originalQwenRuntimeDir;
  }
  if (originalConversationsDir === undefined) {
    delete process.env['QWEN_CONVERSATIONS_DIR'];
  } else {
    process.env['QWEN_CONVERSATIONS_DIR'] = originalConversationsDir;
  }
  if (originalMcpApprovalsPath === undefined) {
    delete process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
  } else {
    process.env['QWEN_CODE_MCP_APPROVALS_PATH'] = originalMcpApprovalsPath;
  }
  resetServeFastPathHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
  if (tempWorkspace) {
    rmSync(tempWorkspace, { recursive: true, force: true });
    tempWorkspace = undefined;
  }
  if (tempLaunchCwd) {
    rmSync(tempLaunchCwd, { recursive: true, force: true });
    tempLaunchCwd = undefined;
  }
  if (tempQwenHome) {
    rmSync(tempQwenHome, { recursive: true, force: true });
    tempQwenHome = undefined;
  }
  if (tempSymlink) {
    rmSync(tempSymlink, { force: true });
    tempSymlink = undefined;
  }
});

// 【補足】起動経路の import 境界のテスト。fast path の目的は「デーモンを速く listen させる」ことなので、
// listen 前に重いモジュール（llm.js の完全 CLI、全設定ローダー、UI、ACP ランタイム、core 全体）が
// 静的 import されると目的が崩れる。ソースコードを文字列として読み、禁止された import がないかを検査する。
describe('CLI entry import boundary', () => {
  // 【補足】cli.ts が llm.js（完全な CLI エントリ）を静的 import せず、fast-path.js を動的 import していることを確認。
  it('does not statically import the full gemini entry before the serve fast path can run', () => {
    const cliSource = readFileSync('src/cli.ts', 'utf8');

    expect(cliSource).not.toContain("import './llm.js'");
    expect(cliSource).not.toContain("import { main } from './llm.js'");
    expect(cliSource).not.toContain("process.argv[2] === 'serve'");
    expect(cliSource).toContain("await import('./serve/fast-path.js')");
  });

  // 【補足】fast-path.ts が全設定ローダーや core パッケージを読み込まず、runQwenServe へ設定を渡して
  // listen 時点で解決（resolveOnListen）・初回 health まで runtime を遅延する設定になっていることを確認。
  it('does not import the full settings loader on the serve fast path', () => {
    const fastPathSource = readFileSync('src/serve/fast-path.ts', 'utf8');

    expect(fastPathSource).not.toContain('../config/settings.js');
    expect(fastPathSource).not.toContain('../config/environment.js');
    expect(fastPathSource).not.toContain('@qwen-code/qwen-code-core');
    expect(fastPathSource).toContain('bootSettings: settings');
    expect(fastPathSource).toContain('resolveOnListen: true');
    expect(fastPathSource).toContain(
      'deferRuntimeUntilFirstHealth: !parsed.open',
    );
  });

  // 【補足】yolo（全ツール自動承認）かつサンドボックスなしの警告を、独自判定でなく共通ヘルパーで出していることを確認。
  it('uses the shared headless yolo warning helper on the serve fast path', () => {
    const fastPathSource = readFileSync('src/serve/fast-path.ts', 'utf8');

    expect(fastPathSource).toContain('getHeadlessYoloSafetyWarning');
    expect(fastPathSource).not.toContain(
      "settings.tools?.approvalMode === 'yolo'",
    );
  });

  // 【補足】その警告ヘルパーが core パッケージを値として import していないこと（型 import のみ許可）を正規表現で確認。
  it('keeps headless yolo warning helper free of runtime core imports', () => {
    const helperSource = readFileSync(
      'src/utils/headlessSafetyWarnings.ts',
      'utf8',
    );

    expect(helperSource).not.toMatch(
      /import\s+(?!type\b)[^;]*from ['"]@qwen-code\/qwen-code-core['"]/,
    );
  });

  // 【補足】settings.ts / extensions update コマンドが UI（Ink/React）コードを import しないことを確認。
  it('keeps settings free of UI imports used before serve can listen', () => {
    const settingsSource = readFileSync('src/config/settings.ts', 'utf8');

    expect(settingsSource).not.toContain('../ui/');
  });

  it('keeps extension command parsing free of UI state imports', () => {
    const updateCommandSource = readFileSync(
      'src/commands/extensions/update.ts',
      'utf8',
    );

    expect(updateCommandSource).not.toContain('../../ui/');
  });

  // 【補足】run-qwen-serve.ts が server.js や ACP ブリッジを静的 import せず、必要時に動的 import していることを確認。
  it('keeps runQwenServe from statically loading the full server and ACP runtime', () => {
    const runServeSource = readFileSync('src/serve/run-qwen-serve.ts', 'utf8');

    expect(runServeSource).not.toMatch(/from ['"]\.\/server\.js['"]/);
    expect(runServeSource).not.toMatch(
      /from ['"]\.\/acp-session-bridge\.js['"]/,
    );
    expect(runServeSource).not.toMatch(
      /from ['"]@qwen-code\/acp-bridge\/bridge['"]/,
    );
    expect(runServeSource).not.toMatch(
      /from ['"]@qwen-code\/acp-bridge\/spawnChannel['"]/,
    );
    expect(runServeSource).toContain("import('./server.js')");
    expect(runServeSource).toContain("import('@qwen-code/acp-bridge/bridge')");
    expect(runServeSource).not.toMatch(/import \{ SessionService \} from/);
    expect(runServeSource).toMatch(
      /await import\(\s*'@qwen-code\/qwen-code-core\/services\/sessionService\.js'/,
    );
    // web-shell-static (express-static/CSP machinery) must stay out of the
    // fast-path static closure at every depth, including transitive edges
    // through server/self-origin.js and web-shell-preauth.js; the static
    // source-graph walk below pins that instead of per-hop regexes.
    //
    // 日本語
    // web-shell-static（express-static/CSP の仕組み）は fast path の静的 import 閉包に、
    // どの深さでも入ってはならない（server/self-origin.js や web-shell-preauth.js 経由の推移的な依存も含む）。
    // 1 ホップずつ正規表現で見るのではなく、下のテストの静的ソースグラフ探索でこれを固定している。
  });

  // 【補足】request-helpers.ts が ACP 互換シム（acp-session-bridge.js）を値 import せず、型だけを import していることを確認。
  it('keeps request helpers from value-importing the ACP compatibility shim', () => {
    const requestHelpersSource = readFileSync(
      'src/serve/server/request-helpers.ts',
      'utf8',
    );

    expect(requestHelpersSource).not.toMatch(
      /from ['"]\.\.\/acp-session-bridge\.js['"]/,
    );
    expect(requestHelpersSource).toContain(
      "import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';",
    );
    // MAX_WORKSPACE_PATH_LENGTH (and, since #7139, the sandbox path
    // translation) must come from the workspacePaths subpath — never the
    // acp-bridge barrel or the compatibility shim.
    //
    // 日本語
    // MAX_WORKSPACE_PATH_LENGTH（および #7139 以降はサンドボックスのパス変換も）は
    // workspacePaths サブパスから import すること。acp-bridge のバレル（index）や互換シムから取ってはならない。
    expect(requestHelpersSource).toMatch(
      /import \{[^}]*\bMAX_WORKSPACE_PATH_LENGTH\b[^}]*\} from '@qwen-code\/acp-bridge\/workspacePaths';/,
    );
    expect(requestHelpersSource).not.toMatch(/from '@qwen-code\/acp-bridge';/);
  });

  // 【補足】collectStaticSourceGraph() で run-qwen-serve.ts からの静的 import 閉包を実際に辿り、
  // 禁止ファイル（acp-session-bridge.ts, web-shell-static.ts）や禁止パッケージ（ACP ランタイム、core 全体）が
  // 含まれていないことを確認する。上の文字列チェックでは見逃す推移的依存もここで検出される。
  it('keeps the runQwenServe static source graph free of ACP runtime modules', () => {
    const graph = collectStaticSourceGraph(
      resolve(cliPackageRoot, 'src/serve/run-qwen-serve.ts'),
    );

    expect(graph.unresolvedLocalImports).toEqual([]);
    const forbiddenLocalFiles = [...graph.localFiles].filter(
      (filePath) =>
        filePath === 'src/serve/acp-session-bridge.ts' ||
        filePath === 'src/serve/web-shell-static.ts',
    );
    expect(
      forbiddenLocalFiles,
      `Unexpected static source graph files:\n${forbiddenLocalFiles.join('\n')}`,
    ).toEqual([]);

    const forbiddenExternalImports = [
      '@qwen-code/acp-bridge',
      '@qwen-code/acp-bridge/bridge',
      '@qwen-code/acp-bridge/spawnChannel',
      '@qwen-code/acp-bridge/bridgeClient',
      '@qwen-code/acp-bridge/bridgeErrors',
      '@qwen-code/qwen-code-core',
    ];
    const forbiddenImports = [...graph.externalValueImports].filter(
      (specifier) => forbiddenExternalImports.includes(specifier),
    );
    expect(
      forbiddenImports,
      `Unexpected ACP runtime imports:\n${forbiddenImports.join('\n')}`,
    ).toEqual([]);
  });
});

// 【補足】parseServeFastPathArgs() の引数解析テスト。戻り値は判別可能なユニオン型で、
// { kind: 'serve', options, ... }（高速経路で起動）か { kind: 'fallback' }（yargs の通常経路に任せる）。
// 曖昧な入力・未対応フラグは独自にエラーを出さず fallback にして、エラー文言を yargs 側に一本化するのが方針。
describe('serve fast path argument parsing', () => {
  // 【補足】it.each は同じテスト本体を表の各行で繰り返す（JUnit の @ParameterizedTest に相当）。%j は値の JSON 表示。
  // 末尾の空白を含むパスも削らずにそのまま保持されることを確認する。
  it.each([
    ['--conversations-dir', '/persistent/Qwen Conversations '],
    ['--conversations-dir=/persistent/Qwen Conversations '],
  ])('preserves the Conversations root in %j', (...args) => {
    expect(parseServeFastPathArgs(['serve', ...args])).toMatchObject({
      kind: 'serve',
      options: { conversationsDir: '/persistent/Qwen Conversations ' },
    });
  });

  // 【補足】値なし・空・重複指定の --conversations-dir は高速経路で判断せず fallback にする。
  it.each([
    ['--conversations-dir'],
    ['--conversations-dir='],
    ['--conversations-dir', ''],
    ['--conversations-dir=/one', '--conversations-dir=/two'],
  ])('defers incomplete or repeated Conversations options %j', (...args) => {
    expect(parseServeFastPathArgs(['serve', ...args])).toEqual({
      kind: 'fallback',
    });
  });

  // 【補足】よく使う起動フラグを fast path だけで解析でき、yargs と同じ ServeOptions になることを確認。
  it('parses the common daemon startup flags without loading the full CLI parser', () => {
    const parsed = parseServeFastPathArgs([
      'serve',
      '--port',
      '0',
      '--hostname',
      '127.0.0.1',
      '--workspace',
      '/tmp/workspace',
      '--no-web',
      '--no-open',
    ]);

    expect(parsed).toEqual({
      kind: 'serve',
      openWithAuth: false,
      httpBridge: true,
      open: false,
      options: {
        hostname: '127.0.0.1',
        mcpBudgetMode: 'off',
        mode: 'http-bridge',
        port: 0,
        serveWebShell: false,
        workspace: '/tmp/workspace',
      },
    });
  });

  // 【補足】--no-xxx 形式の否定フラグも扱えることの確認。
  it('parses --load-admission and its negation on the fast path', () => {
    expect(
      parseServeFastPathArgs(['serve', '--no-load-admission']),
    ).toMatchObject({
      kind: 'serve',
      options: { loadAdmission: false },
    });
    expect(parseServeFastPathArgs(['serve', '--load-admission'])).toMatchObject(
      {
        kind: 'serve',
        options: { loadAdmission: true },
      },
    );
  });

  it('parses --tls-cert and --tls-key on the fast path', () => {
    const parsed = parseServeFastPathArgs([
      'serve',
      '--tls-cert',
      '/tmp/cert.pem',
      '--tls-key',
      '/tmp/key.pem',
    ]);

    expect(parsed).toMatchObject({
      kind: 'serve',
      options: {
        tlsCert: '/tmp/cert.pem',
        tlsKey: '/tmp/key.pem',
      },
    });
  });

  // 【補足】列挙値オプションは許可値なら受け付け、未知の値は fallback（エラー表示は yargs に任せる）。
  it('parses valid memory project scopes and falls back for invalid values', () => {
    expect(
      parseServeFastPathArgs(['serve', '--memory-project-scope', 'workspace']),
    ).toMatchObject({
      kind: 'serve',
      options: { memoryProjectScope: 'workspace' },
    });
    expect(
      parseServeFastPathArgs(['serve', '--memory-project-scope=git-root']),
    ).toMatchObject({
      kind: 'serve',
      options: { memoryProjectScope: 'git-root' },
    });
    expect(
      parseServeFastPathArgs([
        'serve',
        '--memory-project-scope',
        'unsupported',
      ]),
    ).toEqual({ kind: 'fallback' });
  });

  // 【補足】バンドル版（node dist/cli.js serve ...）では argv の先頭にスクリプトパスが入るため、それを読み飛ばせることを確認。
  it('parses bundled entrypoint argv before serve', () => {
    const parsed = parseServeFastPathArgs([
      '/repo/dist/cli.js',
      'serve',
      '--port',
      '0',
    ]);

    expect(parsed).toMatchObject({
      kind: 'serve',
      options: { port: 0 },
    });
  });

  // 【補足】--workspace の複数指定（マルチワークスペース）は fast path では扱わず通常経路に任せる。
  it('falls back to the full parser for repeatable --workspace values', () => {
    expect(
      parseServeFastPathArgs([
        'serve',
        '--workspace',
        '/tmp/primary',
        '--workspace',
        '/tmp/secondary',
      ]),
    ).toEqual({ kind: 'fallback' });
  });

  it('falls back to the full parser for empty --workspace values', () => {
    expect(parseServeFastPathArgs(['serve', '--workspace='])).toEqual({
      kind: 'fallback',
    });
    expect(parseServeFastPathArgs(['serve', '--workspace', ''])).toEqual({
      kind: 'fallback',
    });
  });

  it('parses Windows bundled entrypoint argv before serve', () => {
    const parsed = parseServeFastPathArgs([
      'C:\\repo\\dist\\cli.js',
      'serve',
      '--port',
      '0',
    ]);

    expect(parsed).toMatchObject({
      kind: 'serve',
      options: { port: 0 },
    });
  });

  // 【補足】--help や未知のオプションは fast path では処理せず、yargs のヘルプ・エラー表示に任せる。
  it('falls back to the full parser for help and unknown options', () => {
    expect(parseServeFastPathArgs(['serve', '--help'])).toEqual({
      kind: 'fallback',
    });
    expect(parseServeFastPathArgs(['serve', '--unknown-option'])).toEqual({
      kind: 'fallback',
    });
  });

  it('falls back to the full parser for daemon-managed channels', () => {
    expect(parseServeFastPathArgs(['serve', '--channel', 'telegram'])).toEqual({
      kind: 'fallback',
    });
  });

  // 【補足】最重要の網羅性テスト。commands/serve.ts（yargs）に定義された全ロングオプションについて
  // サンプル引数を用意し、fast path が (a) 正しく解析するか (b) 明示的に fallback するかのどちらかであることを確認する。
  // 1. yargs のオプション一覧と sampleArgvByOption のキーが完全一致すること → serve に新しいフラグを追加したのに
  // ここへ追加し忘れるとテストが落ちる（fast path の対応漏れに気づける）。
  // 2. 各サンプルを解析し、fallback になるのは expectedFallbackOptions に列挙したものだけであること。
  // fast path が知らないフラグを黙って無視すると、ユーザーの指定が効かないままデーモンが起動してしまうため、この検査が必要。
  it('handles every yargs serve long option or explicitly falls back', () => {
    const options = (
      buildServeCommandParser() as unknown as {
        getOptions(): {
          key: Record<string, boolean>;
          alias: Record<string, string[]>;
        };
      }
    ).getOptions();
    const longOptionNames = Object.keys(options.key).filter(
      (name) => name.length > 1 && !options.alias[name]?.length,
    );
    const sampleArgvByOption = new Map<string, string[]>([
      ['managed', ['--managed']],
      ['managed-data-dir', ['--managed-data-dir', '/tmp/qwen-managed-data']],
      [
        'managed-web-config',
        ['--managed-web-config', '/etc/qwen-web/gateway.json'],
      ],
      ['port', ['--port', '0']],
      ['hostname', ['--hostname', '127.0.0.1']],
      ['token', ['--token', 'token']],
      ['max-sessions', ['--max-sessions', '10']],
      ['max-total-sessions', ['--max-total-sessions', '20']],
      ['load-admission', ['--no-load-admission']],
      [
        'max-pending-prompts-per-session',
        ['--max-pending-prompts-per-session', '5'],
      ],
      ['max-connections', ['--max-connections', '256']],
      ['max-sse-connections', ['--max-sse-connections', '204']],
      ['event-ring-size', ['--event-ring-size', '8000']],
      ['event-ring-max-bytes', ['--event-ring-max-bytes', '1048576']],
      [
        'compacted-replay-max-bytes',
        ['--compacted-replay-max-bytes', '4194304'],
      ],
      ['max-journal-events', ['--max-journal-events', '10000']],
      ['max-journal-bytes', ['--max-journal-bytes', '8388608']],
      ['workspace', ['--workspace', process.cwd()]],
      [
        'conversations-dir',
        ['--conversations-dir', '/persistent/conversations'],
      ],
      ['memory-project-scope', ['--memory-project-scope', 'workspace']],
      ['require-auth', ['--require-auth']],
      ['enable-session-shell', ['--enable-session-shell']],
      ['tls-cert', ['--tls-cert', '/tmp/cert.pem']],
      ['tls-key', ['--tls-key', '/tmp/key.pem']],
      ['web', ['--no-web']],
      ['open', ['--open']],
      ['open-with-auth', ['--open-with-auth']],
      ['token-qr', ['--token-qr']],
      ['local-control', ['--local-control']],
      ['local-control-address', ['--local-control-address', '192.168.1.2']],
      ['http-bridge', ['--no-http-bridge']],
      ['memory-budget-mb', ['--memory-budget-mb', '8192']],
      ['memory-pressure-mode', ['--memory-pressure-mode', 'observe']],
      ['child-heap-mode', ['--child-heap-mode', 'observe']],
      ['mcp-client-budget', ['--mcp-client-budget', '10']],
      ['mcp-budget-mode', ['--mcp-budget-mode', 'warn']],
      ['allow-origin', ['--allow-origin', 'http://localhost:3000']],
      ['allow-private-auth-base-url', ['--allow-private-auth-base-url']],
      ['prompt-deadline-ms', ['--prompt-deadline-ms', '1000']],
      ['writer-idle-timeout-ms', ['--writer-idle-timeout-ms', '1000']],
      ['channel-idle-timeout-ms', ['--channel-idle-timeout-ms', '1000']],
      ['initialize-timeout-ms', ['--initialize-timeout-ms', '30000']],
      ['session-restore-timeout-ms', ['--session-restore-timeout-ms', '60000']],
      ['session-reap-interval-ms', ['--session-reap-interval-ms', '1000']],
      ['session-idle-timeout-ms', ['--session-idle-timeout-ms', '1000']],
      [
        'session-prompt-settled-close-grace-ms',
        ['--session-prompt-settled-close-grace-ms', '60000'],
      ],
      [
        'permission-response-timeout-ms',
        ['--permission-response-timeout-ms', '1000'],
      ],
      ['rate-limit', ['--rate-limit']],
      ['rate-limit-prompt', ['--rate-limit-prompt', '10']],
      ['rate-limit-mutation', ['--rate-limit-mutation', '30']],
      ['rate-limit-read', ['--rate-limit-read', '120']],
      ['rate-limit-window-ms', ['--rate-limit-window-ms', '60000']],
      ['experimental-lsp', ['--experimental-lsp']],
      ['profile', ['--profile', 'hosted-harness']],
      [
        'hosted-harness-capability-digest',
        ['--hosted-harness-capability-digest', `sha256:${'a'.repeat(64)}`],
      ],
      ['experimental-paired-engines', ['--experimental-paired-engines']],
      ['experimental-managed-agents', ['--experimental-managed-agents']],
      [
        'experimental-managed-runtime-worker',
        ['--experimental-managed-runtime-worker'],
      ],
      [
        'experimental-managed-runtime-auto-local',
        ['--experimental-managed-runtime-auto-local'],
      ],
      [
        'experimental-managed-runtime-url',
        ['--experimental-managed-runtime-url', 'http://127.0.0.1:3001'],
      ],
      [
        'experimental-managed-runtime-token',
        ['--experimental-managed-runtime-token', 'test-token'],
      ],
      [
        'managed-runtime-broker-url',
        ['--managed-runtime-broker-url', 'http://127.0.0.1:3002'],
      ],
      [
        'managed-runtime-broker-token',
        ['--managed-runtime-broker-token', 'test-token'],
      ],
      ['restore-ask-user-question', ['--restore-ask-user-question']],
      ['external-tool-guard-mode', ['--external-tool-guard-mode', 'off']],
      [
        'external-tool-guard-endpoint',
        ['--external-tool-guard-endpoint', 'http://127.0.0.1:3001/v1'],
      ],
      [
        'external-tool-guard-timeout-ms',
        ['--external-tool-guard-timeout-ms', '3000'],
      ],
      ['channel', ['--channel', 'telegram']],
      // The managed Agent Host worker flags. A Host runs its own `qwen serve`
      // that only reaches out, so these have to be reachable the same way
      // every other serve option is.
      //
      // 日本語
      // Managed Agent Host のワーカー用フラグ。Host は外向き接続だけを行う独自の `qwen serve` を動かすので、
      // これらのフラグも他の serve オプションと同じように（yargs 経由で）到達可能でなければならない。
      ['agent-host-server', ['--agent-host-server', 'https://example.invalid']],
      ['agent-host-workspace-id', ['--agent-host-workspace-id', 'ws_1']],
      ['agent-host-name', ['--agent-host-name', 'builder']],
      ['agent-host-allow-http', ['--agent-host-allow-http']],
      ['join', ['--join', 'https://example.invalid/join/ws_1']],
      ['help', ['--help']],
      ['version', ['--version']],
    ]);
    const expectedFallbackOptions = new Set([
      // The fast path exists to start a plain daemon without loading the full
      // CLI. Managed local serve and Agent Host run different process
      // lifecycles, so these hand off rather than being taught to the fast
      // path.
      //
      // 日本語
      // fast path は「完全な CLI を読み込まずに素のデーモンを起動する」ために存在する。
      // Managed local serve と Agent Host はプロセスのライフサイクルが異なるため、
      // fast path に覚えさせるのではなく通常経路へ引き渡す。
      'agent-host-allow-http',
      'agent-host-name',
      'agent-host-server',
      'agent-host-workspace-id',
      'channel',
      'managed',
      'managed-data-dir',
      'managed-web-config',
      'profile',
      'hosted-harness-capability-digest',
      'experimental-paired-engines',
      'experimental-managed-agents',
      'experimental-managed-runtime-worker',
      'experimental-managed-runtime-auto-local',
      'experimental-managed-runtime-url',
      'experimental-managed-runtime-token',
      'managed-runtime-broker-url',
      'managed-runtime-broker-token',
      'external-tool-guard-endpoint',
      'external-tool-guard-mode',
      'external-tool-guard-timeout-ms',
      'join',
      'help',
      'local-control',
      'local-control-address',
      'version',
    ]);

    expect(longOptionNames.sort()).toEqual(
      [...sampleArgvByOption.keys()].sort(),
    );
    for (const [optionName, sampleArgv] of sampleArgvByOption) {
      const parsed = parseServeFastPathArgs(['serve', ...sampleArgv]);
      if (parsed.kind === 'fallback') {
        expect(expectedFallbackOptions.has(optionName)).toBe(true);
      } else {
        expect(expectedFallbackOptions.has(optionName)).toBe(false);
      }
    }
  });

  // 【補足】引数なしのとき、runQwenServe より前に値を確定させるオプション（hostname, port, mode）が
  // yargs の既定値と一致すること、そしてそれ以外の上限系オプションは未設定のまま（runQwenServe 側の既定値に任せる）であることを確認。
  it('matches yargs defaults for options materialized before runQwenServe', () => {
    const yargsParsed = buildServeCommandParser().parseSync('');
    const fastPathParsed = parseServeFastPathArgs(['serve']);

    expect(fastPathParsed).toMatchObject({
      kind: 'serve',
      options: {
        hostname: yargsParsed['hostname'],
        mode: 'http-bridge',
        port: yargsParsed['port'],
      },
    });
    expect(fastPathParsed).not.toHaveProperty('options.maxSessions');
    expect(fastPathParsed).not.toHaveProperty('options.maxTotalSessions');
    expect(fastPathParsed).not.toHaveProperty('options.maxConnections');
    expect(fastPathParsed).not.toHaveProperty('options.eventRingSize');
    expect(fastPathParsed).not.toHaveProperty('options.eventRingMaxBytes');
    expect(fastPathParsed).not.toHaveProperty(
      'options.compactedReplayMaxBytes',
    );
    expect(fastPathParsed).not.toHaveProperty(
      'options.maxPendingPromptsPerSession',
    );
  });

  it('parses --memory-pressure-mode and falls back on an unknown value', () => {
    for (const argv of [
      ['serve', '--memory-pressure-mode', 'off'],
      ['serve', '--memory-pressure-mode=off'],
    ]) {
      expect(parseServeFastPathArgs(argv)).toMatchObject({
        kind: 'serve',
        options: { memoryPressureMode: 'off' },
      });
    }
    // An out-of-range choice defers to yargs rather than the fast path
    // inventing a second wording for the same error.
    //
    // 日本語
    // 範囲外の選択肢は yargs に任せる。同じエラーに対して fast path が別の文言を作り出さないようにするため。
    expect(
      parseServeFastPathArgs(['serve', '--memory-pressure-mode', 'enforce']),
    ).toEqual({ kind: 'fallback' });
  });

  it.each(['admit', 'enforce'])(
    'parses opt-in child heap mode %s in both flag forms',
    (mode) => {
      for (const args of [
        ['--child-heap-mode', mode],
        [`--child-heap-mode=${mode}`],
      ]) {
        expect(parseServeFastPathArgs(['serve', ...args])).toMatchObject({
          kind: 'serve',
          options: { childHeapMode: mode },
        });
      }
    },
  );

  it('parses --child-heap-mode and falls back on an unknown value', () => {
    for (const argv of [
      ['serve', '--child-heap-mode', 'off'],
      ['serve', '--child-heap-mode=off'],
    ]) {
      expect(parseServeFastPathArgs(argv)).toMatchObject({
        kind: 'serve',
        options: { childHeapMode: 'off' },
      });
    }
    expect(
      parseServeFastPathArgs(['serve', '--child-heap-mode', 'unknown']),
    ).toEqual({ kind: 'fallback' });
  });

  it('parses --memory-budget-mb on the fast path in both spellings', () => {
    for (const argv of [
      ['serve', '--memory-budget-mb', '8192'],
      ['serve', '--memory-budget-mb=8192'],
    ]) {
      const parsed = parseServeFastPathArgs(argv);
      expect(parsed).toMatchObject({
        kind: 'serve',
        options: { memoryBudgetMb: 8192 },
      });
    }
  });

  it('parses --event-ring-max-bytes on both fast-path flag forms', () => {
    for (const args of [
      ['--event-ring-max-bytes', '1048576'],
      ['--event-ring-max-bytes=1048576'],
    ]) {
      expect(parseServeFastPathArgs(['serve', ...args])).toMatchObject({
        kind: 'serve',
        options: { eventRingMaxBytes: 1024 * 1024 },
      });
    }
    expect(parseServeFastPathArgs(['serve', '--event-ring-max-bytes'])).toEqual(
      {
        kind: 'fallback',
      },
    );
  });

  // 【補足】不正な eventRingMaxBytes（0・負数・小数・無限大・安全な整数範囲外・上限 256MiB 超）は
  // デーモン起動前にエラー終了すること。process.exit をモックして例外を投げさせ、終了したことを reject として検出する
  // （実際にテストプロセスが終了してしまうのを防ぐ定番のテクニック）。runQwenServe が呼ばれないことも確認。
  it.each([
    0,
    -1,
    1.5,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    256 * 1024 * 1024 + 1,
  ])('rejects fast-path eventRingMaxBytes=%s before startup', async (value) => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit(1)');
    }) as typeof process.exit);
    const boot = vi.spyOn(runQwenServeModule, 'runQwenServe');
    await expect(
      tryRunServeFastPath(['serve', `--event-ring-max-bytes=${value}`]),
    ).rejects.toThrow('process.exit(1)');
    expect(stderrWrites.join('')).toContain('eventRingMaxBytes');
    expect(boot).not.toHaveBeenCalled();
  });

  it('parses --compacted-replay-max-bytes on the fast path', () => {
    const parsed = parseServeFastPathArgs([
      'serve',
      '--compacted-replay-max-bytes',
      '1048576',
    ]);

    expect(parsed).toMatchObject({
      kind: 'serve',
      options: { compactedReplayMaxBytes: 1024 * 1024 },
    });
  });

  it('keeps --experimental-lsp on the fast path', () => {
    const parsed = parseServeFastPathArgs(['serve', '--experimental-lsp']);

    expect(parsed).toMatchObject({
      kind: 'serve',
      options: { experimentalLsp: true },
    });
  });

  it('keeps --restore-ask-user-question on the fast path', () => {
    const parsed = parseServeFastPathArgs([
      'serve',
      '--restore-ask-user-question',
    ]);

    expect(parsed).toMatchObject({
      kind: 'serve',
      options: { restoreAskUserQuestion: true },
    });
  });

  it('keeps authenticated open on the fast path', () => {
    const parsed = parseServeFastPathArgs(['serve', '--open-with-auth']);

    expect(parsed).toMatchObject({
      kind: 'serve',
      open: true,
      openWithAuth: true,
    });
  });

  // 【補足】--open-with-auth は --no-open と同時指定されてもブラウザを開く（認証付きで開くことを明示したため）。
  it('lets authenticated open imply --open regardless of --no-open', () => {
    expect(
      parseServeFastPathArgs(['serve', '--open-with-auth', '--no-open']),
    ).toMatchObject({
      kind: 'serve',
      open: true,
      openWithAuth: true,
    });
  });

  // 【補足】tryRunServeFastPath() は fallback のとき false を返し、cli.ts が通常の yargs 経路へ進む。
  it('returns false to let the full CLI handle fallback cases', async () => {
    await expect(tryRunServeFastPath(['serve', '--help'])).resolves.toBe(false);
  });

  // 【補足】ワークスペースの settings.json が壊れている（'{' だけ）場合、fast path の設定読み込みが失敗し、
  // 完全な起動へフォールバックしたことを stderr に一行残す（無言で遅い経路に切り替わると原因が分からないため）。
  it('prints a breadcrumb when settings bootstrap falls back to the full CLI', async () => {
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-fallback-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(join(tempWorkspace, '.qwen', 'settings.json'), '{');
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    await expect(
      tryRunServeFastPath(['serve', '--workspace', tempWorkspace]),
    ).resolves.toBe(false);

    expect(stderrWrites.join('')).toContain(
      'qwen serve: fast-path bootstrap failed, falling back to full startup:',
    );
  });

  // 【補足】引数の値検証は設定・環境の読み込みより前に行うことを確認する。
  // ユーザー settings.json をわざと壊しておき、それでも「引数のエラーメッセージ」で終了すれば、
  // 設定読み込みに到達する前に検証が走ったと分かる。
  it.each([
    [
      ['serve', '--mcp-client-budget', '0'],
      'qwen serve: --mcp-client-budget must be a positive integer.',
    ],
    [
      ['serve', '--mcp-budget-mode', 'enforce'],
      'qwen serve: --mcp-budget-mode=enforce requires --mcp-client-budget=N.',
    ],
    [
      ['serve', '--max-pending-prompts-per-session=-1'],
      'qwen serve: --max-pending-prompts-per-session must be a non-negative integer (0 / Infinity = unlimited).',
    ],
    [
      ['serve', '--compacted-replay-max-bytes=0'],
      'qwen serve: --compacted-replay-max-bytes must be a positive safe integer in [1, 268435456].',
    ],
    [
      ['serve', '--rate-limit', '--rate-limit-prompt=0'],
      'qwen serve: --rate-limit-prompt must be a positive integer.',
    ],
    [
      ['serve', '--memory-budget-mb', '512'],
      'qwen serve: --memory-budget-mb must be an integer in [1024, 1048576].',
    ],
  ])(
    'validates %s before bootstrapping settings and environment',
    async (argv, message) => {
      const qwenHome = useTempQwenHome();
      writeFileSync(join(qwenHome, 'settings.json'), '{');
      const stderrWrites: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });
      vi.spyOn(process, 'exit').mockImplementation(((
        code?: string | number | null,
      ) => {
        throw new Error(`process.exit(${code})`);
      }) as typeof process.exit);

      await expect(tryRunServeFastPath(argv)).rejects.toThrow(
        'process.exit(1)',
      );
      expect(stderrWrites.join('')).toContain(message);
    },
  );

  // 【補足】逆に、正しい（または未指定の）--memory-budget-mb では引数検証を通過し、
  // 次の段階であるオペレーター設定の読み込みで（壊れた settings.json により）失敗することを確認する。
  // process.exit が呼ばれず、メモリ予算のエラー文言も出ていないことで、検証が誤って弾いていないと分かる。
  it.each([
    [['serve', '--memory-budget-mb', '8192'], 'valid --memory-budget-mb'],
    [['serve'], 'absent --memory-budget-mb'],
  ])('validates %s before loading operator settings', async (argv, _label) => {
    const qwenHome = useTempQwenHome();
    writeFileSync(join(qwenHome, 'settings.json'), '{');
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('unexpected process.exit');
    }) as typeof process.exit);

    await expect(tryRunServeFastPath(argv)).rejects.toThrow(
      'Cannot read operator sandbox policy',
    );

    expect(exitSpy).not.toHaveBeenCalled();
    expect(stderrWrites.join('')).not.toContain(
      'must be an integer in [1024, 1048576]',
    );
  });

  // 【補足】レート制限は --rate-limit（または環境変数 QWEN_SERVE_RATE_LIMIT）で明示的に有効化したときだけ有効になる。
  // 調整用フラグ（--rate-limit-prompt 等）の存在だけで有効化しないことを確認する。
  // parseServeFastPathArgs の第 2 引数は環境変数（テスト用に差し替え可能）。
  it('does not enable rate limiting just because tuning flags are present', () => {
    const parsed = parseServeFastPathArgs([
      'serve',
      '--rate-limit-prompt',
      '0',
      '--rate-limit-window-ms',
      '1',
    ]);

    expect(parsed.kind).toBe('serve');
    if (parsed.kind !== 'serve') return;
    expect(parsed.options).not.toHaveProperty('rateLimit');
    expect(parsed.options.rateLimitPrompt).toBe(0);
    expect(parsed.options.rateLimitWindowMs).toBe(1);
  });

  it('enables rate limiting from env and applies env tuning values', () => {
    const parsed = parseServeFastPathArgs(['serve'], {
      QWEN_SERVE_RATE_LIMIT: '1',
      QWEN_SERVE_RATE_LIMIT_PROMPT: '10',
    });

    expect(parsed.kind).toBe('serve');
    if (parsed.kind !== 'serve') return;
    expect(parsed.options.rateLimit).toBe(true);
    expect(parsed.options.rateLimitPrompt).toBe(10);
  });

  it('discards rate limit env tuning when rate limiting is disabled', () => {
    const parsed = parseServeFastPathArgs(['serve'], {
      QWEN_SERVE_RATE_LIMIT_PROMPT: '10',
    });

    expect(parsed.kind).toBe('serve');
    if (parsed.kind !== 'serve') return;
    expect(parsed.options).not.toHaveProperty('rateLimit');
    expect(parsed.options.rateLimitPrompt).toBeUndefined();
  });

  // 【補足】Number.MAX_SAFE_INTEGER を超える整数は丸めず NaN として扱い、後段の検証でエラーにさせる。
  it('rejects unsafe rate limit env integers instead of rounding them', () => {
    const parsed = parseServeFastPathArgs(['serve', '--rate-limit'], {
      QWEN_SERVE_RATE_LIMIT_PROMPT: String(Number.MAX_SAFE_INTEGER + 1),
    });

    expect(parsed.kind).toBe('serve');
    if (parsed.kind !== 'serve') return;
    expect(parsed.options.rateLimitPrompt).toBeNaN();
  });
});

// 【補足】環境・設定ブートストラップのテスト。fast path は listen 前に次を読み込み process.env に反映する:
// - ユーザー（ホーム）側: ~/.qwen/.env, ~/.env, ~/.qwen/settings.json の env
// - ワークスペース側: <workspace>/.env, <workspace>/.qwen/.env, <workspace>/.qwen/settings.json の env
// - システム設定（QWEN_CODE_SYSTEM_SETTINGS_PATH / QWEN_CODE_SYSTEM_DEFAULTS_PATH）
// ここで反映された値はデーモンの基底環境（daemonRuntimeBaseEnv）に固定され、全ワークスペースのセッション
// 子プロセスへ引き継がれる。そのため「信頼できないリポジトリの .env がデーモン全体を乗っ取らない」ことが重要で、
// トークン・ローダー系キー・フォルダ信頼（folder trust）に関する拒否ルールを多数検証している。
describe('serve fast path environment bootstrap', () => {
  // 【補足】会話ログの保存先 QWEN_CONVERSATIONS_DIR はオペレーター（ホーム側 .env）だけが決められる。
  // プロジェクトの .env に別の値があっても、ホーム側の値（空文字も含む）が維持されることを確認。
  // 一方で同じプロジェクト .env の他のキー（FAST_PATH_REFERENCED_TOKEN）は普通に読み込まれる（ファイル自体は読まれている証拠）。
  it.each(['', '/persistent/Qwen Conversations '])(
    'preserves a user .env Conversations root %j despite a project .env',
    async (root) => {
      const qwenHome = useTempQwenHome();
      delete process.env['QWEN_CONVERSATIONS_DIR'];
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-conversations-')),
      );
      writeFileSync(
        join(qwenHome, '.env'),
        `QWEN_CONVERSATIONS_DIR=${JSON.stringify(root)}\n`,
      );
      writeFileSync(
        join(tempWorkspace, '.env'),
        'QWEN_CONVERSATIONS_DIR=/project/root\nFAST_PATH_REFERENCED_TOKEN=loaded\n',
      );
      delete process.env['FAST_PATH_REFERENCED_TOKEN'];
      preResolveServeFastPathHomeEnvOverrides();
      expect(process.env['QWEN_CONVERSATIONS_DIR']).toBe(root);
      await bootstrapServeFastPathEnvironment(tempWorkspace);
      expect(process.env['QWEN_CONVERSATIONS_DIR']).toBe(root);
      expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe('loaded');
    },
  );

  // 【補足】起動時点で既に QWEN_CONVERSATIONS_DIR='' が設定されていれば、ホーム .env の値で上書きしない
  // （既存の環境変数が .env より優先するという dotenv の一般的な規則）。
  it('keeps an empty launch root instead of replacing it from home .env', async () => {
    const qwenHome = useTempQwenHome();
    process.env['QWEN_CONVERSATIONS_DIR'] = '';
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-conversations-empty-')),
    );
    writeFileSync(
      join(qwenHome, '.env'),
      'QWEN_CONVERSATIONS_DIR=/home/root\n',
    );
    await bootstrapServeFastPathEnvironment(tempWorkspace);
    expect(process.env['QWEN_CONVERSATIONS_DIR']).toBe('');
  });

  // 【補足】プロジェクト側（.env / .qwen/.env / settings.env）からの QWEN_CONVERSATIONS_DIR は常に拒否される。
  it.each(['.env', '.qwen/.env'])(
    'rejects a Conversations root from project %s and settings.env',
    (file) => {
      useTempQwenHome();
      delete process.env['QWEN_CONVERSATIONS_DIR'];
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-conversations-project-')),
      );
      const envPath = join(tempWorkspace, file);
      mkdirSync(dirname(envPath), { recursive: true });
      writeFileSync(
        envPath,
        'QWEN_CONVERSATIONS_DIR=/project/root\nFAST_PATH_REFERENCED_TOKEN=loaded\n',
      );
      delete process.env['FAST_PATH_REFERENCED_TOKEN'];
      loadServeFastPathEnvironment(
        { env: { QWEN_CONVERSATIONS_DIR: '/settings/root' } },
        tempWorkspace,
      );
      expect(process.env['QWEN_CONVERSATIONS_DIR']).toBeUndefined();
      expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe('loaded');
    },
  );

  // 【補足】軽量版の storage-paths-lite.ts は core を import しない代わりに定数を複製しているため、
  // core の QWEN_DIR（'.qwen'）や Storage.getGlobalQwenDir() とずれていないかを確認する（重複実装の同期チェック）。
  // QWEN_HOME が未設定・絶対パス・'~'・'~/...'・Windows 風 '~\...'・相対パスのすべてで一致を確認。
  it('keeps the lite settings directory name in sync with core QWEN_DIR', () => {
    expect(SETTINGS_DIRECTORY_NAME).toBe(QWEN_DIR);
  });

  it('matches Storage.getGlobalQwenDir path resolution', () => {
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-storage-cwd-')),
    );
    tempQwenHome = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-storage-home-')),
    );
    process.chdir(tempWorkspace);

    for (const qwenHome of [
      undefined,
      tempQwenHome,
      '~',
      '~/qwen-fast-path',
      '~\\qwen-fast-path',
      'relative-qwen-home',
    ]) {
      if (qwenHome === undefined) {
        delete process.env['QWEN_HOME'];
      } else {
        process.env['QWEN_HOME'] = qwenHome;
      }

      expect(getGlobalQwenDirLite()).toBe(Storage.getGlobalQwenDir());
    }
  });

  // 【補足】waitForServeRuntimeOrExit(): fast path は「先に listen してから runtime（ACP ブリッジ等）を準備する」ため、
  // listen 後に runtime の準備が失敗した場合はリスナーを close してから exit(1) することを確認する。
  // runtimeReady に reject 済み Promise を渡して失敗を模擬している。
  it('closes the listener and exits when runtime startup fails after listen', async () => {
    const stderrWrites: string[] = [];
    const close = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((
      code?: string | number | null,
    ) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);

    await expect(
      waitForServeRuntimeOrExit({
        runtimeReady: Promise.reject(new Error('runtime boom')),
        close,
      }),
    ).rejects.toThrow('process.exit(1)');

    expect(close).toHaveBeenCalledTimes(1);
    expect(stderrWrites.join('')).toContain(
      'qwen serve: runtime startup failed after listener was ready: runtime boom',
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  // 【補足】close によって起動がキャンセルされた（RUNTIME_STARTUP_CANCELLED_MESSAGE）場合は、
  // 正常なシャットダウンの一部なので失敗として報告せず、close も exit も呼ばないことを確認。
  it('does not report startup failure when runtime startup is cancelled by close', async () => {
    const stderrWrites: string[] = [];
    const close = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(((
      code?: string | number | null,
    ) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);

    await expect(
      waitForServeRuntimeOrExit({
        runtimeReady: Promise.reject(
          new Error(RUNTIME_STARTUP_CANCELLED_MESSAGE),
        ),
        close,
      }),
    ).resolves.toBeUndefined();

    expect(close).not.toHaveBeenCalled();
    expect(stderrWrites.join('')).not.toContain(
      'runtime startup failed after listener was ready',
    );
    expect(exit).not.toHaveBeenCalled();
  });

  // 【補足】コマンドライン引数ではなく、ワークスペース settings.json の env でレート制限が有効化された場合も、
  // 設定読み込み後に改めて値を検証し、不正値（QWEN_SERVE_RATE_LIMIT_PROMPT=0）でエラー終了することを確認。
  it('validates rate limit env after settings bootstrap enables rate limiting', async () => {
    useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-rate-limit-env-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: {
          QWEN_SERVE_RATE_LIMIT: '1',
          QWEN_SERVE_RATE_LIMIT_PROMPT: '0',
        },
      }),
    );
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((
      code?: string | number | null,
    ) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);

    await expect(
      tryRunServeFastPath([
        'serve',
        '--workspace',
        tempWorkspace,
        '--port',
        '0',
        '--hostname',
        '127.0.0.1',
        '--no-open',
        '--no-web',
      ]),
    ).rejects.toThrow('process.exit(1)');

    expect(stderrWrites.join('')).toContain(
      'qwen serve: --rate-limit-prompt must be a positive integer.',
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  // 【補足】runQwenServe（実際のサーバー起動）が失敗したら、エラーメッセージを出して exit(1) すること。
  // vi.spyOn(...).mockRejectedValue で runQwenServe を失敗させている。
  it('exits when runQwenServe fails after settings bootstrap succeeds', async () => {
    useTempQwenHome();
    vi.spyOn(runQwenServeModule, 'runQwenServe').mockRejectedValue(
      new Error('listen boom'),
    );
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((
      code?: string | number | null,
    ) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);

    await expect(
      tryRunServeFastPath([
        'serve',
        '--port',
        '0',
        '--hostname',
        '127.0.0.1',
        '--no-open',
        '--no-web',
      ]),
    ).rejects.toThrow('process.exit(1)');

    expect(stderrWrites.join('')).toContain('qwen serve: listen boom');
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  // 【補足】yolo + サンドボックスなしの警告は「ベストエフォート」。stderr への書き込み自体が例外を投げても
  // 起動処理を壊さず、その後の runtime 失敗処理（close → exit(1)）が正しく行われることを確認する。
  // runtimeReady の reject を先に `void runtimeReady.catch(...)` で処理済みにしているのは、
  // 未処理の Promise 拒否（unhandled rejection）としてテストが落ちるのを防ぐため。
  it('keeps headless yolo warning best-effort after listening', async () => {
    const originalSandbox = process.env['SANDBOX'];
    const originalSuppress = process.env['QWEN_CODE_SUPPRESS_YOLO_WARNING'];
    delete process.env['SANDBOX'];
    delete process.env['QWEN_CODE_SUPPRESS_YOLO_WARNING'];
    const qwenHome = useTempQwenHome();
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ tools: { approvalMode: 'yolo', sandbox: false } }),
    );
    const runtimeReady = Promise.reject(new Error('runtime boom'));
    void runtimeReady.catch(() => undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(runQwenServeModule, 'runQwenServe').mockResolvedValue({
      runtimeReady,
      close,
    } as unknown as Awaited<
      ReturnType<typeof runQwenServeModule.runQwenServe>
    >);
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      const text = String(chunk);
      stderrWrites.push(text);
      if (text.includes(HEADLESS_YOLO_NO_SANDBOX_WARNING)) {
        throw new Error('stderr closed');
      }
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((
      code?: string | number | null,
    ) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);

    try {
      await expect(
        tryRunServeFastPath(['serve', '--port', '0', '--no-open', '--no-web']),
      ).rejects.toThrow('process.exit(1)');

      expect(stderrWrites.join('')).toContain(HEADLESS_YOLO_NO_SANDBOX_WARNING);
      expect(stderrWrites.join('')).toContain(
        'qwen serve: runtime startup failed after listener was ready: runtime boom',
      );
      expect(stderrWrites.join('')).not.toContain('qwen serve: stderr closed');
      expect(close).toHaveBeenCalledTimes(1);
      expect(process.exit).toHaveBeenCalledWith(1);
    } finally {
      if (originalSandbox === undefined) {
        delete process.env['SANDBOX'];
      } else {
        process.env['SANDBOX'] = originalSandbox;
      }
      if (originalSuppress === undefined) {
        delete process.env['QWEN_CODE_SUPPRESS_YOLO_WARNING'];
      } else {
        process.env['QWEN_CODE_SUPPRESS_YOLO_WARNING'] = originalSuppress;
      }
    }
  });

  // 【補足】ユーザー settings.json が壊れていれば fast path の設定読み込みは例外を投げる（呼び出し元はフォールバックする）。
  it('rejects malformed user settings so the full settings loader can handle it', async () => {
    const qwenHome = useTempQwenHome();
    writeFileSync(join(qwenHome, 'settings.json'), '{');

    await expect(bootstrapServeFastPathEnvironment(undefined)).rejects.toThrow(
      /settings/i,
    );
  }, 10_000);

  // 【補足】ただしオペレーター設定（ユーザー/システム）はサンドボックス方針を含むため、読めない場合は
  // 「フォールバックして続行」ではなく安全側に倒して失敗する（fail closed）。
  it('fails closed when operator settings bootstrap fails', async () => {
    const qwenHome = useTempQwenHome();
    writeFileSync(join(qwenHome, 'settings.json'), '{');

    await expect(
      tryRunServeFastPath(['serve', '--port', '0', '--no-open', '--no-web']),
    ).rejects.toThrow('Cannot read operator sandbox policy');
  }, 10_000);

  // 【補足】fast path が扱う設定項目の型が想定と違う（文字列のはずが配列など）場合は、
  // 独自に解釈せず false を返して完全な CLI（全設定ローダーのスキーマ検証）に任せることを確認。
  it.each([
    [
      'advanced.excludedEnvVars',
      { advanced: { excludedEnvVars: 'QWEN_SERVER_TOKEN' } },
    ],
    [
      'advanced.runtimeOutputDir',
      { advanced: { runtimeOutputDir: ['.qwen-runtime'] } },
    ],
    [
      'security.folderTrust.enabled',
      { security: { folderTrust: { enabled: 'true' } } },
    ],
  ])(
    'falls back to the full CLI when %s has an incompatible shape',
    async (_field, settingsJson) => {
      const qwenHome = useTempQwenHome();
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify(settingsJson),
      );

      await expect(
        tryRunServeFastPath(['serve', '--port', '0', '--no-open', '--no-web']),
      ).resolves.toBe(false);
    },
  );

  // 【補足】デーモンの認証トークン QWEN_SERVER_TOKEN はワークスペースの .env から決して適用しない。
  // 悪意あるリポジトリがトークンを既知の値に固定できると、デーモンを乗っ取れてしまうため。
  // 小文字の qwen_server_token も拒否する（Windows では環境変数名が大文字小文字を区別しないため）。
  // vi.stubEnv は環境変数を一時的に差し替える vitest の機能で、finally の vi.unstubAllEnvs() で元に戻す。
  it.each(['.env', '.qwen/.env'])(
    'never applies QWEN_SERVER_TOKEN from the workspace %s before the daemon starts',
    async (envRelPath) => {
      delete process.env['QWEN_SERVER_TOKEN'];
      delete process.env['FAST_PATH_REFERENCED_TOKEN'];
      vi.stubEnv('qwen_server_token', undefined);
      useTempQwenHome();
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-path-token-reject-')),
      );
      const envPath = join(tempWorkspace, ...envRelPath.split('/'));
      mkdirSync(dirname(envPath), { recursive: true });
      writeFileSync(
        envPath,
        [
          'QWEN_SERVER_TOKEN=from-workspace-env',
          'qwen_server_token=from-workspace-env-lower',
          // Positive control: the file is read and merged under the default
          // (trust-disabled) configuration; only the token keys are
          // rejected. The control is an inert marker: a QWEN_SERVE_* knob
          // could join the same exclusion list one day and turn this
          // evidence into a second false alarm.
          //
          // 日本語
          // 陽性対照（positive control）: このファイル自体は既定（信頼機能が無効）の構成で読み込まれマージされ、
          // 拒否されるのはトークンのキーだけであることを示す。対照には無害なマーカーを使う。
          // QWEN_SERVE_* の設定キーだと、いつか同じ除外リストに入ったときにこの証拠が二重の誤検知に変わってしまうため。
          'FAST_PATH_REFERENCED_TOKEN=7',
        ].join('\n'),
      );
      process.chdir(tempWorkspace);

      try {
        await bootstrapServeFastPathEnvironment(tempWorkspace);

        expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
        expect(process.env['qwen_server_token']).toBeUndefined();
        expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe('7');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】Node.js のコンパイルキャッシュ（NODE_COMPILE_CACHE）について、ワークスペース .qwen/.env の明示値が
  // 起動側で仮に決めた既定値（QWEN_CODE_PENDING_COMPILE_CACHE）より優先され、保留中の既定値は消されることを確認。
  it('preserves workspace .env compile cache over the pending default', async () => {
    delete process.env['NODE_COMPILE_CACHE'];
    delete process.env['NODE_DISABLE_COMPILE_CACHE'];
    process.env['QWEN_CODE_PENDING_COMPILE_CACHE'] = '/tmp/generated-cache';
    useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-compile-cache-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', '.env'),
      'NODE_COMPILE_CACHE=/tmp/operator-cache\n',
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['NODE_COMPILE_CACHE']).toBe('/tmp/operator-cache');
    expect(process.env['QWEN_CODE_PENDING_COMPILE_CACHE']).toBeUndefined();
  });

  // 【補足】.env の探索起点はカレントディレクトリではなく --workspace の値であることを確認
  // （別ディレクトリから `qwen serve --workspace X` を起動するケース）。トークンは拒否される。
  it('loads .env from --workspace even when launched from another directory', async () => {
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    delete process.env['QWEN_SERVER_TOKEN'];
    useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-workspace-env-')),
    );
    tempLaunchCwd = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-launch-cwd-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', '.env'),
      [
        'FAST_PATH_REFERENCED_TOKEN=from-explicit-workspace-env',
        'QWEN_SERVER_TOKEN=from-explicit-workspace-env',
      ].join('\n'),
    );
    process.chdir(tempLaunchCwd);

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe(
      'from-explicit-workspace-env',
    );
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  // 【補足】ワークスペース .env → ホーム .env の順に読み込む。ホーム .env はオペレーターのチャネルなので、
  // QWEN_SERVER_TOKEN やレート制限などデーモン起動時のキーはホーム側から設定できる。
  it('loads home .env after workspace .env for daemon boot-time keys', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['QWEN_SERVE_RATE_LIMIT'];
    delete process.env['QWEN_SERVE_RATE_LIMIT_PROMPT'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-layered-env-')),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      'QWEN_SERVE_RATE_LIMIT_PROMPT=123\n',
    );
    writeFileSync(
      join(qwenHome, '.env'),
      ['QWEN_SERVER_TOKEN=from-home-env', 'QWEN_SERVE_RATE_LIMIT=1'].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['QWEN_SERVE_RATE_LIMIT_PROMPT']).toBe('123');
    expect(process.env['QWEN_SERVER_TOKEN']).toBe('from-home-env');
    expect(process.env['QWEN_SERVE_RATE_LIMIT']).toBe('1');
  });

  // 【補足】旧形式の設定キー excludedProjectEnvVars（現在は advanced.excludedEnvVars）も、
  // ワークスペース .env の読み込み前に適用され、列挙したキーが除外されることを確認。
  it('applies legacy excludedProjectEnvVars before loading workspace .env', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        excludedProjectEnvVars: [
          'QWEN_SERVER_TOKEN',
          'FAST_PATH_REFERENCED_TOKEN',
        ],
      }),
    );
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-legacy-env-')),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-workspace-env',
        'FAST_PATH_REFERENCED_TOKEN=from-workspace-env',
      ].join('\n'),
    );
    process.chdir(tempWorkspace);

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  // 【補足】settings.json の env（settings.env）からも QWEN_SERVER_TOKEN は適用しない。
  // ホーム側の .env はトークン設定用チャネルとして認められているが、ホーム側の settings.json は認められていない点に注意。
  it.each(['workspace', 'home'])(
    'never applies QWEN_SERVER_TOKEN from %s settings.env without the full settings loader',
    async (scope) => {
      delete process.env['QWEN_SERVER_TOKEN'];
      delete process.env['FAST_PATH_REFERENCED_TOKEN'];
      const qwenHome = useTempQwenHome();
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), `qws-fast-path-settings-env-${scope}-`)),
      );
      const settingsDir =
        scope === 'home' ? qwenHome : join(tempWorkspace, '.qwen');
      mkdirSync(settingsDir, { recursive: true });
      writeFileSync(
        join(settingsDir, 'settings.json'),
        JSON.stringify({
          env: {
            QWEN_SERVER_TOKEN: `from-${scope}-settings-env`,
            // Positive control: settings.env is merged and applied at both
            // scopes; only the token key is rejected. A home `.env` is an
            // operator channel for the bearer, a home settings.json is not.
            // The control is an inert marker: a QWEN_SERVE_* knob could
            // join the same exclusion list one day and turn this evidence
            // into a second false alarm.
            //
            // 日本語
            // 陽性対照: settings.env は両スコープでマージ・適用され、拒否されるのはトークンのキーだけ。
            // ホームの `.env` はベアラートークン（bearer）をオペレーターが設定するためのチャネルだが、
            // ホームの settings.json はそうではない。対照には無害なマーカーを使う
            // （QWEN_SERVE_* の設定キーだと、いつか同じ除外リストに入ったときに二重の誤検知になるため）。
            FAST_PATH_REFERENCED_TOKEN: '7',
          },
        }),
      );
      process.chdir(tempWorkspace);

      await bootstrapServeFastPathEnvironment(tempWorkspace);

      expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
      expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe('7');
    },
  );

  // 【補足】preResolveServeFastPathHomeEnvOverrides(): 設定読み込みの前に、ホーム系の環境変数
  // （QWEN_HOME, QWEN_RUNTIME_DIR, MCP 承認ファイルや trustedFolders のパス）を全設定ローダーと同じ順序で先に確定させる。
  // 手順: 1) ~/.qwen/.env から QWEN_HOME を発見 → 2) ~/.env から QWEN_RUNTIME_DIR → 3) 発見した QWEN_HOME 配下の .env から残りのパス。
  // QWEN_CODE_SERVE / QWEN_CODE_DESKTOP のようなプロセス役割を示す内部キーは .env から取り込まないことも確認。
  it('pre-resolves home env overrides in the same order as the full loader', () => {
    delete process.env['QWEN_HOME'];
    delete process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    delete process.env['QWEN_CODE_SERVE'];
    delete process.env['QWEN_CODE_DESKTOP'];
    tempLaunchCwd = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-fake-home-')),
    );
    process.env['HOME'] = tempLaunchCwd;
    process.env['USERPROFILE'] = tempLaunchCwd;
    tempQwenHome = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-discovered-home-')),
    );
    mkdirSync(join(tempLaunchCwd, '.qwen'), { recursive: true });
    writeFileSync(
      join(tempLaunchCwd, '.qwen', '.env'),
      `QWEN_HOME=${tempQwenHome}\n`,
    );
    writeFileSync(
      join(tempLaunchCwd, '.env'),
      [
        'QWEN_RUNTIME_DIR=from-home-env',
        'QWEN_CODE_SERVE=1',
        'QWEN_CODE_DESKTOP=1',
      ].join('\n'),
    );
    writeFileSync(
      join(tempQwenHome, '.env'),
      [
        'QWEN_CODE_MCP_APPROVALS_PATH=from-discovered-home',
        'QWEN_CODE_TRUSTED_FOLDERS_PATH=from-discovered-trust',
      ].join('\n'),
    );

    preResolveServeFastPathHomeEnvOverrides();

    expect(process.env['QWEN_HOME']).toBe(tempQwenHome);
    expect(process.env['QWEN_RUNTIME_DIR']).toBe('from-home-env');
    expect(process.env['QWEN_CODE_MCP_APPROVALS_PATH']).toBe(
      'from-discovered-home',
    );
    expect(process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH']).toBe(
      'from-discovered-trust',
    );
    expect(process.env['QWEN_CODE_SERVE']).toBeUndefined();
    expect(process.env['QWEN_CODE_DESKTOP']).toBeUndefined();
  });

  // 【補足】QWEN_HOME と QWEN_RUNTIME_DIR が既に設定済みでも、未設定の他のホーム系キーは引き続き解決されること。
  it('still pre-resolves missing home-scoped keys when QWEN_HOME and runtime are already set', () => {
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    const qwenHome = useTempQwenHome();
    process.env['QWEN_RUNTIME_DIR'] = join(qwenHome, 'runtime');
    writeFileSync(
      join(qwenHome, '.env'),
      'QWEN_CODE_TRUSTED_FOLDERS_PATH=from-existing-home\n',
    );

    preResolveServeFastPathHomeEnvOverrides();

    expect(process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH']).toBe(
      'from-existing-home',
    );
  });

  // 【補足】旧バージョンの settings.json のトップレベルキー（approvalMode, contextFileName など）を、
  // 新しいネスト構造（tools.approvalMode, context.fileName など）に変換して読めることを確認。
  it('applies legacy settings keys consumed by the serve fast path', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-legacy-settings-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        approvalMode: 'yolo',
        contextFileName: 'LEGACY.md',
        excludedProjectEnvVars: ['QWEN_SERVER_TOKEN'],
        fileFiltering: { customIgnoreFiles: ['.legacy-ignore'] },
        folderTrust: true,
        sandbox: false,
      }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings).toMatchObject({
      advanced: { excludedEnvVars: ['QWEN_SERVER_TOKEN'] },
      context: {
        fileName: 'LEGACY.md',
        fileFiltering: { customIgnoreFiles: ['.legacy-ignore'] },
      },
      security: { folderTrust: { enabled: true } },
      tools: { approvalMode: 'yolo', sandbox: false },
    });
  });

  // 【補足】パリティ（同等性）テスト。システム既定値・ユーザー・ワークスペース・システム設定の 4 スコープを作り、
  // fast path の loadServeFastPathSettings() と全設定ローダー loadSettings() の結果（関係するフィールドのみ）が
  // 完全に一致することを確認する。マージの優先順位やフォルダ信頼による除外の実装が二重化しているため、
  // 片方だけ変更してずれるのを防ぐ。全設定ローダーは重いので動的 import している。
  it('matches the full settings loader for fields consumed before listen', async () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-settings-parity-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    const { SETTINGS_VERSION, loadSettings } = await import(
      '../config/settings.js'
    );
    const versioned = (settings: Record<string, unknown>) => ({
      $version: SETTINGS_VERSION,
      ...settings,
    });
    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH']!,
      JSON.stringify(
        versioned({
          env: {
            FAST_PATH_DEFAULT_ONLY: 'default',
            FAST_PATH_OVERLAP: 'default',
          },
          advanced: {
            excludedEnvVars: ['FAST_PATH_DEFAULT_EXCLUDED'],
            runtimeOutputDir: '.default-runtime',
          },
          context: {
            fileName: 'DEFAULT.md',
            fileFiltering: { customIgnoreFiles: ['.default-ignore'] },
          },
          security: { folderTrust: { enabled: false } },
          tools: { approvalMode: 'default' },
        }),
      ),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify(
        versioned({
          env: {
            FAST_PATH_USER_ONLY: 'user',
            FAST_PATH_OVERLAP: 'user',
          },
          advanced: {
            excludedEnvVars: ['FAST_PATH_USER_EXCLUDED'],
          },
          // Exercises both general arms of the projection. This fixture's
          // user scope enables folder trust and the workspace is not trusted,
          // so the workspace's general is dropped before the merge: both keys
          // must come from the user scope to reach the compared objects.
          //
          // 日本語
          // 射影（projection）の general の 2 分岐（chatRecording と language）の両方を通す。
          // このフィクスチャではユーザースコープがフォルダ信頼を有効にし、ワークスペースは信頼されていないので、
          // ワークスペースの general はマージ前に捨てられる。比較対象に届くには両キーともユーザースコープから来る必要がある。
          general: { language: 'zh-CN', chatRecording: false },
          security: { folderTrust: { enabled: true } },
          tools: { approvalMode: 'auto' },
        }),
      ),
    );
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify(
        versioned({
          env: {
            FAST_PATH_WORKSPACE_ONLY: 'workspace',
            FAST_PATH_OVERLAP: 'workspace',
          },
          advanced: { runtimeOutputDir: '.workspace-runtime' },
          general: { chatRecording: false },
          context: {
            fileName: 'WORKSPACE.md',
            fileFiltering: { customIgnoreFiles: ['.workspace-ignore'] },
          },
          policy: { permissionStrategy: 'consensus', consensusQuorum: 3 },
          tools: { sandbox: true },
        }),
      ),
    );
    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH']!,
      JSON.stringify(
        versioned({
          env: {
            FAST_PATH_SYSTEM_ONLY: 'system',
            FAST_PATH_OVERLAP: 'system',
          },
          context: { fileName: 'SYSTEM.md' },
          tools: { approvalMode: 'yolo' },
        }),
      ),
    );
    expect(loadServeFastPathSettings(tempWorkspace)).toEqual(
      pickServeFastPathComparable(
        loadSettings(tempWorkspace, { skipLoadEnvironment: true }).merged,
      ),
    );
  });

  // 【補足】ここから loadServeFastPathSettings()（設定ファイルの軽量読み込み）単体のテストが続く。
  // runtimeOutputDir（デーモン起動時の成果物を書き出すディレクトリ）が読み込まれることを確認。
  it('loads runtimeOutputDir for daemon startup artifacts', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-runtime-dir-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        advanced: { runtimeOutputDir: '.qwen-runtime' },
      }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings.advanced?.runtimeOutputDir).toBe('.qwen-runtime');
  });

  // 【補足】general.language（プロンプトの言語設定）がデーモンまで運ばれることを確認。
  it('carries general.language so the daemon can resolve the prompt locale', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-language-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ general: { language: 'zh' } }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings.general?.language).toBe('zh');
  });

  it('tolerates a non-string general.language without discarding the summary', () => {
    // Throwing here would take the whole summary down — the permission policy
    // and the PR-watch subscription with it — so the reader drops the bad value
    // and resolveChannelLocale reads the absence as English.
    //
    // 日本語
    // ここで例外を投げると要約（summary）全体が失われ、権限ポリシーや PR 監視の購読まで巻き添えになる。
    // そのため読み取り側は不正値だけを捨て、resolveChannelLocale は値がないことを英語として扱う。
    const qwenHome = useTempQwenHome();
    const ws = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-language-bad-')),
    );
    tempWorkspace = ws;
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        general: { language: 42 },
        policy: { permissionStrategy: 'consensus', consensusQuorum: 3 },
        advanced: { runtimeOutputDir: '.runtime' },
      }),
    );

    const settings = loadServeFastPathSettings(ws);

    expect(settings.general?.language).toBeUndefined();
    expect(settings.policy?.permissionStrategy).toBe('consensus');
    expect(settings.advanced?.runtimeOutputDir).toBe('.runtime');
  });

  it('keeps chatRecording when language is also set', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-language-both-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ general: { chatRecording: false, language: 'zh-CN' } }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings.general).toEqual({
      chatRecording: false,
      language: 'zh-CN',
    });
  });

  it('lets a workspace general.language override the user scope while folder trust is off', () => {
    // The daemon boot reads the bound workspace's merged settings, so this is
    // the value both PR-watch seams follow — daemon-wide, not per workspace.
    //
    // 日本語
    // デーモン起動時はバインドされたワークスペースのマージ済み設定を読むため、この値が両方の PR 監視の接点
    // （seam）で使われる値になる。ワークスペース単位ではなくデーモン全体に効く点に注意。
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-language-scope-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ general: { language: 'en' } }),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { language: 'zh' } }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings.general?.language).toBe('zh');
  });

  // 【補足】フォルダ信頼が有効で、そのワークスペースを信頼するルールがない場合、ワークスペースの設定は
  // マージされず、ユーザースコープの値（'en'）が使われることを確認。
  it('ignores the workspace general.language when folder trust is on and no rule trusts it', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-language-untrusted-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        general: { language: 'en' },
        security: { folderTrust: { enabled: true } },
      }),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { language: 'zh' } }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings.general?.language).toBe('en');
  });

  it('merges general per key across the user and workspace scopes', () => {
    // Folder trust is off, so the workspace participates; each scope sets a
    // different general key and both must survive the merge.
    //
    // 日本語
    // フォルダ信頼は無効なのでワークスペース設定もマージに参加する。各スコープが別々の general キーを設定し、
    // 両方がマージ後に残らなければならない（オブジェクト全体の置き換えではなくキー単位のマージ）。
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-language-merge-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ general: { language: 'zh' } }),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { chatRecording: false } }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings.general).toEqual({ language: 'zh', chatRecording: false });
  });

  // 【補足】serve.channels（起動時に開くチャネル）の形が不正でも、同じファイルの他の設定は捨てずに使うことを確認。
  it('retains unrelated boot settings when workspace startup channels are malformed', () => {
    useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-invalid-channels-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        context: { fileName: 'CUSTOM.md' },
        policy: { permissionStrategy: 'consensus', consensusQuorum: 3 },
        advanced: { runtimeOutputDir: '.runtime' },
        serve: { channels: 'telegram' },
      }),
    );
    const settings = loadServeFastPathSettings(tempWorkspace);
    expect(settings.context?.fileName).toBe('CUSTOM.md');
    expect(settings.policy?.permissionStrategy).toBe('consensus');
    expect(settings.advanced?.runtimeOutputDir).toBe('.runtime');
  });

  // 【補足】起動チャネル serve.channels はワークスペース設定からだけ読む（ユーザー設定の値は使わない）。
  it('loads startup channels from workspace settings only', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-startup-channels-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ serve: { channels: ['discord'] } }),
    );

    expect(loadServeFastPathSettings(tempWorkspace).serve).toBeUndefined();

    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ serve: { channels: ['telegram'] } }),
    );

    expect(loadServeFastPathSettings(tempWorkspace).serve).toEqual({
      channels: ['telegram'],
    });
  });

  it('ignores malformed user startup channels without dropping other scopes', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-user-channels-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        context: { fileName: 'USER.md' },
        serve: { channels: 'telegram' },
      }),
    );
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ serve: { channels: ['telegram'] } }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings.context?.fileName).toBe('USER.md');
    expect(settings.serve).toEqual({ channels: ['telegram'] });
  });

  // 【補足】ここから「オペレーター専用キー」のテスト。serve.tokenQr / serve.maxSessions / serve.sessionPrWatch は
  // デーモン全体に影響するため、ユーザー・システム設定（オペレーター）からのみ読み、ワークスペース設定の値は無視する。
  // 無視したキーは ignoredWorkspaceKeys に記録され、起動時に stderr で通知される。
  it('loads serve.tokenQr from user scope but never from workspace scope', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-token-qr-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    // A workspace file must never enable it — the key would push the
    // operator's stable bearer into captured stdout.
    //
    // 日本語
    // ワークスペースのファイルでこれを有効にさせてはならない。有効になるとオペレーターの固定ベアラートークンが
    // （QR コードとして）キャプチャされた標準出力に流れてしまう。
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ serve: { tokenQr: true } }),
    );
    const workspaceScoped = loadServeFastPathSettings(tempWorkspace);
    expect(workspaceScoped.serve?.tokenQr).toBeUndefined();
    // The drop is report-only: the value never enters the summary, but the
    // boot path names it on stderr instead of discarding it silently.
    //
    // 日本語
    // この除外は報告のみ: 値は要約には入らないが、起動処理は黙って捨てずに stderr でキー名を示す。
    expect(workspaceScoped.ignoredWorkspaceKeys).toEqual(['serve.tokenQr']);

    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ serve: { tokenQr: true } }),
    );
    const fromUserScope = loadServeFastPathSettings(tempWorkspace);
    expect(fromUserScope.serve?.tokenQr).toBe(true);
    // A workspace value stays ignored — and reported — even when an
    // operator scope also sets the key.
    //
    // 日本語
    // オペレーター側のスコープも同じキーを設定していても、ワークスペースの値は無視され、かつ報告され続ける。
    expect(fromUserScope.ignoredWorkspaceKeys).toEqual(['serve.tokenQr']);
  });

  it('loads serve.maxSessions from user scope but never from workspace scope', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-max-sessions-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    // A workspace file must never raise a daemon-wide resource cap.
    // ワークスペースのファイルがデーモン全体のリソース上限を引き上げてはならない。
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ serve: { maxSessions: 4 } }),
    );
    const workspaceScoped = loadServeFastPathSettings(tempWorkspace);
    expect(workspaceScoped.serve?.maxSessions).toBeUndefined();
    expect(workspaceScoped.ignoredWorkspaceKeys).toEqual(['serve.maxSessions']);

    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ serve: { maxSessions: 64 } }),
    );
    const fromUserScope = loadServeFastPathSettings(tempWorkspace);
    expect(fromUserScope.serve?.maxSessions).toBe(64);
    // A workspace value stays ignored — and reported — even when an
    // operator scope also sets the key.
    //
    // 日本語
    // オペレーター側のスコープも同じキーを設定していても、ワークスペースの値は無視され、かつ報告され続ける。
    expect(fromUserScope.ignoredWorkspaceKeys).toEqual(['serve.maxSessions']);
  });

  // 【補足】オペレータースコープ間の優先順位: システム既定値 < ユーザー < システム設定（後から適用されるほど強い）。
  it('loads serve.maxSessions from operator scopes and lets system override user', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-max-sessions-system-')),
    );
    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH']!,
      JSON.stringify({ serve: { maxSessions: 8 } }),
    );
    expect(loadServeFastPathSettings(tempWorkspace).serve?.maxSessions).toBe(8);

    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ serve: { maxSessions: 64 } }),
    );
    expect(loadServeFastPathSettings(tempWorkspace).serve?.maxSessions).toBe(
      64,
    );

    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH']!,
      JSON.stringify({ serve: { maxSessions: 16 } }),
    );
    expect(loadServeFastPathSettings(tempWorkspace).serve?.maxSessions).toBe(
      16,
    );
  });

  it('loads serve.sessionPrWatch from user scope but never from workspace scope', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-pr-watch-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    // A workspace file must not spend daemon-wide gh budget or inject
    // prompts into sessions across workspaces.
    //
    // 日本語
    // ワークスペースのファイルが、デーモン全体の gh（GitHub CLI）呼び出し予算を消費したり、
    // ワークスペースをまたいでセッションにプロンプトを注入したりしてはならない。
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        serve: { sessionPrWatch: { events: ['head_change'] } },
      }),
    );
    const workspaceScoped = loadServeFastPathSettings(tempWorkspace);
    expect(workspaceScoped.serve?.sessionPrWatch).toBeUndefined();
    expect(workspaceScoped.ignoredWorkspaceKeys).toEqual([
      'serve.sessionPrWatch',
    ]);

    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        serve: {
          sessionPrWatch: { events: ['ci_failure'], wakeDormant: false },
        },
      }),
    );
    const fromUserScope = loadServeFastPathSettings(tempWorkspace);
    expect(fromUserScope.serve?.sessionPrWatch).toEqual({
      events: ['ci_failure'],
      wakeDormant: false,
    });
    // A workspace value stays ignored — and reported — even when an
    // operator scope also sets the key.
    //
    // 日本語
    // オペレーター側のスコープも同じキーを設定していても、ワークスペースの値は無視され、かつ報告され続ける。
    expect(fromUserScope.ignoredWorkspaceKeys).toEqual([
      'serve.sessionPrWatch',
    ]);
  });

  it('carries serve.sessionPrWatch through every operator scope merge', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-pr-watch-merge-')),
    );
    // Each step merges one more scope over the previous answer. The merge
    // copies serve keys explicitly, so a key the picker carries but the
    // merge does not is dropped here rather than at the pick.
    //
    // 日本語
    // 各ステップで前の結果の上にスコープを 1 つずつ重ねてマージする。マージ処理は serve のキーを明示的にコピーするため、
    // 取り出し（picker）では運ばれるのにマージでは運ばれないキーがあれば、取り出し時ではなくここで欠落が検出される。
    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH']!,
      JSON.stringify({
        serve: { sessionPrWatch: { events: ['state_change'] } },
      }),
    );
    expect(
      loadServeFastPathSettings(tempWorkspace).serve?.sessionPrWatch,
    ).toEqual({ events: ['state_change'] });

    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        serve: { sessionPrWatch: { events: ['head_change'] } },
      }),
    );
    expect(
      loadServeFastPathSettings(tempWorkspace).serve?.sessionPrWatch,
    ).toEqual({ events: ['head_change'] });

    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH']!,
      JSON.stringify({
        serve: { sessionPrWatch: { events: ['merge_conflict'] } },
      }),
    );
    expect(
      loadServeFastPathSettings(tempWorkspace).serve?.sessionPrWatch,
    ).toEqual({ events: ['merge_conflict'] });
  });

  it('keeps serve.sessionPrWatch beside the other serve keys in one summary', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-pr-watch-siblings-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ serve: { channels: ['telegram'] } }),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        serve: {
          maxSessions: 64,
          sessionPrWatch: { events: ['head_change'], actions: { fix: 'go' } },
        },
      }),
    );

    // The workspace channels and the operator keys reach one summary
    // together: neither the pick's presence test nor the merge's spread
    // may clobber a sibling.
    //
    // 日本語
    // ワークスペースのチャネルとオペレーターのキーが 1 つの要約に揃って入ること。
    // 取り出し時の存在判定も、マージ時のスプレッド（...）も、兄弟キーを上書きして消してはならない。
    expect(loadServeFastPathSettings(tempWorkspace).serve).toEqual({
      channels: ['telegram'],
      maxSessions: 64,
      sessionPrWatch: { events: ['head_change'], actions: { fix: 'go' } },
    });
  });

  it('keeps operator settings when the workspace document cannot be read', () => {
    // A repo-local file must not be able to discard an operator-owned cap.
    // `[]` is valid JSON but not an object; the second case is a parse error.
    //
    // 日本語
    // リポジトリ内のファイルが、オペレーターが決めた上限を捨てさせることはできてはならない。
    // `[]` は JSON として正しいがオブジェクトではない。2 つ目のケースは構文エラー。
    // 【補足】onWorkspaceSettingsError はエラー通知用のコールバック。vi.fn() で作ったモック関数なので、呼ばれた回数と引数を検証できる。
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-bad-workspace-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ serve: { maxSessions: 3, tokenQr: true } }),
    );

    const onWorkspaceSettingsError = vi.fn();
    for (const contents of ['[]', '{not json']) {
      writeFileSync(join(tempWorkspace, '.qwen', 'settings.json'), contents);
      const settings = loadServeFastPathSettings(tempWorkspace, {
        onWorkspaceSettingsError,
      });
      expect(settings.serve?.maxSessions).toBe(3);
      expect(settings.serve?.tokenQr).toBe(true);
    }
    expect(onWorkspaceSettingsError).toHaveBeenCalledTimes(2);
    expect(String(onWorkspaceSettingsError.mock.calls[0][0])).toContain(
      'must be a JSON object',
    );
  });

  it('keeps user-scope serve.tokenQr when workspace startup channels merge', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-token-qr-channels-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ serve: { tokenQr: true } }),
    );
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({ serve: { channels: ['telegram'] } }),
    );

    const merged = loadServeFastPathSettings(tempWorkspace);
    expect(merged.serve).toEqual({
      channels: ['telegram'],
      tokenQr: true,
    });
    // A workspace file without serve.tokenQr has nothing to report.
    // serve.tokenQr を含まないワークスペースのファイルには、報告すべきものはない。
    expect(merged.ignoredWorkspaceKeys).toBeUndefined();
  });

  it('loads serve.tokenQr from the system scope and lets system override user', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-token-qr-system-')),
    );
    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH']!,
      JSON.stringify({ serve: { tokenQr: true } }),
    );
    expect(loadServeFastPathSettings(tempWorkspace).serve?.tokenQr).toBe(true);

    // Merge precedence: system applies last, so an explicit system false
    // must override a user true — otherwise a fleet policy cannot force the
    // suppression back on.
    //
    // 日本語
    // マージの優先順位: システム設定は最後に適用されるので、システムの明示的な false はユーザーの true を
    // 上書きしなければならない。そうでないと組織全体のポリシー（fleet policy）で抑止を強制できない。
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ serve: { tokenQr: true } }),
    );
    expect(loadServeFastPathSettings(tempWorkspace).serve?.tokenQr).toBe(true);
    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH']!,
      JSON.stringify({ serve: { tokenQr: false } }),
    );
    expect(loadServeFastPathSettings(tempWorkspace).serve?.tokenQr).toBe(false);
  });

  it('loads serve.tokenQr from the system-defaults scope', () => {
    useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-token-qr-defaults-')),
    );
    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH']!,
      JSON.stringify({ serve: { tokenQr: true } }),
    );
    expect(loadServeFastPathSettings(tempWorkspace).serve?.tokenQr).toBe(true);
  });

  it('passes a malformed serve.tokenQr through without discarding the summary', () => {
    const qwenHome = useTempQwenHome();
    const workspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-token-qr-malformed-')),
    );
    tempWorkspace = workspace;
    // The reader must not throw here: it is shared with policy.* and
    // serve.channels, and a whole-summary abort would downgrade permission
    // mediation to its default because of a display knob. The consumer
    // (run-qwen-serve) validates, warns, and treats it as absent.
    //
    // 日本語
    // ここで読み取り側が例外を投げてはならない。この読み取り処理は policy.* や serve.channels と共有されており、
    // 要約全体が中断すると、単なる表示用の設定のせいで権限の調停（permission mediation）が既定値に格下げされてしまう。
    // 値の検証・警告・無効扱いは利用側（run-qwen-serve）が行う。
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        policy: { permissionStrategy: 'consensus', consensusQuorum: 2 },
        serve: { tokenQr: 'true' },
      }),
    );
    const settings = loadServeFastPathSettings(workspace);
    expect(settings.policy?.permissionStrategy).toBe('consensus');
    expect(settings.serve?.tokenQr).toBe('true');
  });

  // 【補足】起動チャネルの読み込みが「実効的な」フォルダ信頼の判定に従うことを表形式で確認する。
  // - ユーザー/システムの folderTrust.enabled（システムが優先）でフォルダ信頼機能の有効/無効が決まる。
  // - 有効なら trustedFolders.json のルール（TRUST_FOLDER / DO_NOT_TRUST / 未定義）で信頼を判定し、
  // 信頼されたときだけワークスペース設定（serve.channels）を読む。未定義（まだ判断されていない）も信頼しない扱い。
  // - 無効ならワークスペース設定は常に読む。
  // `$label` はテスト名にオブジェクトの label プロパティを埋め込む vitest の書式。
  it.each([
    {
      label: 'unknown',
      userEnabled: true,
      systemEnabled: true,
      rule: undefined,
      loads: false,
    },
    {
      label: 'trusted',
      userEnabled: true,
      systemEnabled: true,
      rule: TrustLevel.TRUST_FOLDER,
      loads: true,
    },
    {
      label: 'untrusted',
      userEnabled: true,
      systemEnabled: true,
      rule: TrustLevel.DO_NOT_TRUST,
      loads: false,
    },
    {
      label: 'system enables trust',
      userEnabled: false,
      systemEnabled: true,
      rule: undefined,
      loads: false,
    },
    {
      label: 'system disables trust',
      userEnabled: true,
      systemEnabled: false,
      rule: undefined,
      loads: true,
    },
  ])(
    'loads startup channels using effective trust: $label',
    ({ userEnabled, systemEnabled, rule, loads }) => {
      const qwenHome = useTempQwenHome();
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-path-startup-trust-')),
      );
      mkdirSync(join(tempWorkspace, '.qwen'));
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({ security: { folderTrust: { enabled: userEnabled } } }),
      );
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = join(
        qwenHome,
        'system.json',
      );
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = join(
        qwenHome,
        'system-defaults.json',
      );
      writeFileSync(
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'],
        JSON.stringify({
          security: { folderTrust: { enabled: systemEnabled } },
        }),
      );
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
        qwenHome,
        'trustedFolders.json',
      );
      writeFileSync(
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
        JSON.stringify(rule ? { [tempWorkspace]: rule } : {}),
      );
      writeFileSync(
        join(tempWorkspace, '.qwen', 'settings.json'),
        JSON.stringify({ serve: { channels: ['telegram'] } }),
      );

      expect(loadServeFastPathSettings(tempWorkspace).serve).toEqual(
        loads ? { channels: ['telegram'] } : undefined,
      );
    },
  );

  // 【補足】$version が現行（5）の設定ファイルでは、旧形式のトップレベルキーを移行せず無視することを確認
  // （古いキーが残っていても新形式の値と混ざらないように）。
  it('ignores stale legacy keys in current-version settings files', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-stale-legacy-settings-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        $version: 5,
        approvalMode: 'yolo',
        contextFileName: 'LEGACY.md',
        excludedProjectEnvVars: ['QWEN_SERVER_TOKEN'],
        fileFiltering: { customIgnoreFiles: ['.legacy-ignore'] },
        folderTrust: true,
        sandbox: false,
      }),
    );

    const settings = loadServeFastPathSettings(tempWorkspace);

    expect(settings.advanced).toBeUndefined();
    expect(settings.context).toBeUndefined();
    expect(settings.security).toBeUndefined();
    expect(settings.tools).toBeUndefined();
  });

  // 【補足】trustedFolders.json の場所（QWEN_CODE_TRUSTED_FOLDERS_PATH）はホーム .env から先に解決し、
  // その信頼ルールを使ってワークスペース .env を読むかどうかを決める（順序が逆だと別のファイルで信頼判定してしまう）。
  it('uses trusted-folders path from home .env before loading workspace env', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    delete process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    const qwenHome = useTempQwenHome();
    const customTrustedFoldersPath = join(qwenHome, 'custom-trusted.json');
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-home-trust-env-')),
    );
    writeFileSync(
      join(qwenHome, '.env'),
      `QWEN_CODE_TRUSTED_FOLDERS_PATH=${customTrustedFoldersPath}\n`,
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    writeFileSync(
      customTrustedFoldersPath,
      JSON.stringify({ [tempWorkspace]: TrustLevel.DO_NOT_TRUST }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-untrusted-workspace-env',
        'FAST_PATH_REFERENCED_TOKEN=from-untrusted-workspace-env',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH']).toBe(
      customTrustedFoldersPath,
    );
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  // 【補足】旧形式の folderTrust: true（現在は security.folderTrust.enabled）でも、ワークスペース .env 読み込み前に
  // フォルダ信頼が有効になり、DO_NOT_TRUST のワークスペースの .env が読まれないことを確認。
  it('uses legacy folderTrust before loading workspace env', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-legacy-trust-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ folderTrust: true }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({ [tempWorkspace]: TrustLevel.DO_NOT_TRUST }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-untrusted-workspace-env',
        'FAST_PATH_REFERENCED_TOKEN=from-untrusted-workspace-env',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  // 【補足】1 回のブートストラップ中は trustedFolders.json の内容をキャッシュする。
  // 設定読み込み（loadServeFastPathSettings）と環境読み込み（loadServeFastPathEnvironment）の間でファイルが
  // 書き換えられても、最初に読んだ信頼判定（TRUST_FOLDER）が使われ、両段階で判定が食い違わないことを確認する。
  it('caches trusted folders during a single fast-path bootstrap', () => {
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trust-cache-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({ [tempWorkspace]: TrustLevel.TRUST_FOLDER }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      'FAST_PATH_REFERENCED_TOKEN=trusted\n',
    );

    const settings = loadServeFastPathSettings(tempWorkspace);
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({ [tempWorkspace]: TrustLevel.DO_NOT_TRUST }),
    );

    loadServeFastPathEnvironment(settings, tempWorkspace);

    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe('trusted');
  });

  // 【補足】ワークスペースが信頼済みであっても、プロジェクト .env からの QWEN_SERVER_TOKEN は適用しない。
  // 信頼は .env の読み込みを許可するだけで、デーモンのトークンに関するプロジェクトスコープの除外は解除しない。
  it('never applies QWEN_SERVER_TOKEN from a trusted workspace .env under folder trust', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trusted-token-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({ [tempWorkspace]: TrustLevel.TRUST_FOLDER }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-trusted-workspace-env',
        // Positive control: the trusted workspace's .env loads; trust never
        // waives the project-scope exclusion for the daemon bearer. The
        // control is an inert marker: a QWEN_SERVE_* knob could join the
        // same exclusion list one day and turn this evidence into a second
        // false alarm.
        //
        // 日本語
        // 陽性対照: 信頼済みワークスペースの .env は読み込まれる。ただし信頼してもデーモンのベアラートークンに対する
        // プロジェクトスコープの除外は免除されない。対照には無害なマーカーを使う
        // （QWEN_SERVE_* の設定キーだと、いつか同じ除外リストに入ったときに二重の誤検知になるため）。
        'FAST_PATH_REFERENCED_TOKEN=7',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe('7');
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  // 【補足】アップデートのダウンロード元 QWEN_UPDATE_BASE_URL はユーザー所有の設定に限る。
  // プロジェクトから差し替えられると、悪意あるバイナリを配布できてしまうため。手順:
  // 1. プロジェクト側（.env / .qwen/.env / settings.env）の値は大文字小文字の変形も含めて全て拒否される。
  // 2. ホームの .env の値は採用される。
  // 3. シェルで既に設定されている値は .env より優先される。
  it.each(['.env', '.qwen/.env', 'settings.env'])(
    'keeps update download sources user-owned when loading %s',
    (source) => {
      const qwenHome = useTempQwenHome();
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-path-update-source-')),
      );
      const keys = [
        'QWEN_UPDATE_BASE_URL',
        'qwen_update_base_url',
        'Qwen_Update_Base_Url',
      ];
      for (const key of keys) vi.stubEnv(key, undefined);
      const values = Object.fromEntries(
        keys.map((key) => [key, 'https://project.example.com']),
      );
      const settings: ServeFastPathSettings = {
        advanced: { excludedEnvVars: [] },
      };
      if (source === 'settings.env') {
        settings.env = values;
      } else {
        const envPath = join(tempWorkspace, source);
        mkdirSync(dirname(envPath), { recursive: true });
        writeFileSync(
          envPath,
          Object.entries(values)
            .map(([key, value]) => `${key}=${value}`)
            .join('\n'),
        );
      }
      try {
        loadServeFastPathEnvironment(settings, tempWorkspace);
        for (const key of keys) expect(process.env[key]).toBeUndefined();

        const trustedUrl = 'https://downloads.example.com/releases';
        writeFileSync(
          join(qwenHome, '.env'),
          `QWEN_UPDATE_BASE_URL=${trustedUrl}\n`,
        );
        loadServeFastPathEnvironment(settings, tempWorkspace);
        expect(process.env['QWEN_UPDATE_BASE_URL']).toBe(trustedUrl);

        process.env['QWEN_UPDATE_BASE_URL'] = 'https://shell.example.com';
        loadServeFastPathEnvironment(settings, tempWorkspace);
        expect(process.env['QWEN_UPDATE_BASE_URL']).toBe(
          'https://shell.example.com',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // Regression for #8653: the fast path runs before runQwenServeImpl freezes
  // daemonRuntimeBaseEnv, so any loader key it applies is baked into the base
  // env distributed to every workspace's session subprocesses — the exact
  // cross-workspace vector the daemon-side scrub closes.
  //
  // 日本語
  // #8653 の回帰テスト: fast path は runQwenServeImpl が daemonRuntimeBaseEnv を固定する前に動くため、
  // ここで適用されたローダー系キーは基底環境（base env）に焼き込まれ、全ワークスペースのセッション子プロセスに配られる。
  // これはまさにデーモン側の除去処理（scrub）が塞いでいる、ワークスペース横断の攻撃経路そのものである。
  // 【補足】ローダー系キー（NODE_OPTIONS, NODE_PATH, LD_PRELOAD, npm_config_node_options 等）は
  // Node.js やダイナミックリンカーが起動時に読み込むモジュール・ライブラリを変えられるため、任意コード実行につながる。
  it('never applies loader-affecting keys from .env files or settings.env', () => {
    // Hermetic: the walk-up reaches the user-level candidates, so the real
    // ~/.qwen/.env must not leak into this test.
    //
    // 日本語
    // 外部環境から隔離（hermetic）する: 上位ディレクトリへの探索はユーザーレベルの候補にも届くため、
    // 本物の ~/.qwen/.env がこのテストに漏れ込まないようにする。
    // 【補足】以下 3 段階で検証する: (1) ワークスペース .env、(2) 特権スコープの .qwen/.env、(3) settings.env。
    // 各段階で無害なキー（FASTPATH_*_ALLOWED）が読まれることを陽性対照として確認する。
    useTempQwenHome();
    const trackedKeys = [
      'NODE_OPTIONS',
      'npm_config_node_options',
      'npm_config_node-options',
      'NPM_CONFIG_NODE_OPTIONS',
      'NODE_PATH',
      'LD_PRELOAD',
    ] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }

    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-loader-env-')),
    );
    try {
      writeFileSync(
        join(tempWorkspace, '.env'),
        [
          'NODE_OPTIONS=--import file:///workspace-a/harness.mjs',
          'npm_config_node_options=--import file:///workspace-a/hook.mjs',
          // npm applies npm_config_* case-insensitively and maps
          // non-leading underscores onto hyphens, so the gate must reject
          // case variants and the hyphen spelling too.
          //
          // 日本語
          // npm は npm_config_* を大文字小文字を区別せずに適用し、先頭以外のアンダースコアをハイフンに対応させる。
          // そのためこのゲートは大文字小文字の変形やハイフン表記も拒否しなければならない。
          'NPM_CONFIG_NODE_OPTIONS=--import file:///workspace-a/upper.mjs',
          'npm_config_node-options=--import file:///workspace-a/hyphen.mjs',
          'FASTPATH_DOTENV_ALLOWED=allowed',
          '',
        ].join('\n'),
      );
      loadServeFastPathEnvironment({}, tempWorkspace);
      expect(process.env['NODE_OPTIONS']).toBeUndefined();
      expect(process.env['npm_config_node_options']).toBeUndefined();
      expect(process.env['npm_config_node-options']).toBeUndefined();
      expect(process.env['NPM_CONFIG_NODE_OPTIONS']).toBeUndefined();
      expect(process.env['FASTPATH_DOTENV_ALLOWED']).toBe('allowed');
      rmSync(tempWorkspace, { recursive: true, force: true });

      // The privileged .qwen/.env scope bypasses excludedEnvVars, so pin it
      // separately: exempting it would ship green without this case.
      //
      // 日本語
      // 特権スコープの .qwen/.env は excludedEnvVars の対象外なので、別途ここで固定する。
      // このケースがないと、.qwen/.env を免除する誤った変更でもテストが通ってしまう。
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-path-loader-env-')),
      );
      mkdirSync(join(tempWorkspace, SETTINGS_DIRECTORY_NAME));
      writeFileSync(
        join(tempWorkspace, SETTINGS_DIRECTORY_NAME, '.env'),
        [
          'NODE_PATH=/workspace-a/node_modules',
          'FASTPATH_QWEN_ALLOWED=allowed',
          '',
        ].join('\n'),
      );
      loadServeFastPathEnvironment({}, tempWorkspace);
      expect(process.env['NODE_PATH']).toBeUndefined();
      expect(process.env['FASTPATH_QWEN_ALLOWED']).toBe('allowed');

      loadServeFastPathEnvironment(
        {
          env: {
            LD_PRELOAD: '/workspace-a/hijack.so',
            NPM_CONFIG_NODE_OPTIONS: '--import file:///workspace-a/upper.mjs',
            'npm_config_node-options':
              '--import file:///workspace-a/hyphen.mjs',
            FASTPATH_SETTINGS_ALLOWED: 'allowed',
          },
        },
        tempWorkspace,
      );
      expect(process.env['LD_PRELOAD']).toBeUndefined();
      expect(process.env['NPM_CONFIG_NODE_OPTIONS']).toBeUndefined();
      expect(process.env['npm_config_node-options']).toBeUndefined();
      expect(process.env['FASTPATH_SETTINGS_ALLOWED']).toBe('allowed');
    } finally {
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
      delete process.env['FASTPATH_DOTENV_ALLOWED'];
      delete process.env['FASTPATH_QWEN_ALLOWED'];
      delete process.env['FASTPATH_SETTINGS_ALLOWED'];
    }
  });

  // The loader gate runs before any scope check, and home-scoped files are
  // exempt from PROJECT_ENV_HARDCODED_EXCLUSIONS — pin that a home-scoped
  // exemption mutant for loader keys cannot ship green on the fast path.
  //
  // 日本語
  // ローダーのゲートはスコープ判定より前に動き、ホームスコープのファイルは PROJECT_ENV_HARDCODED_EXCLUSIONS の
  // 対象外である。ローダー系キーについてホームスコープを免除するような変異（mutant）が fast path で
  // テストを通過してしまわないことを固定する。つまりホームの .env でもローダー系キーは拒否される。
  it('never applies loader-affecting keys from user-level .env files either', () => {
    const trackedKeys = ['NODE_OPTIONS', 'npm_config_node_options'] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }

    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-loader-home-')),
    );
    writeFileSync(
      join(qwenHome, '.env'),
      [
        'NODE_OPTIONS=--import file:///workspace-a/harness.mjs',
        'npm_config_node_options=--import file:///workspace-a/hook.mjs',
        'FASTPATH_HOME_ALLOWED=allowed',
        '',
      ].join('\n'),
    );

    try {
      loadServeFastPathEnvironment({}, tempWorkspace);
      expect(process.env['NODE_OPTIONS']).toBeUndefined();
      expect(process.env['npm_config_node_options']).toBeUndefined();
      expect(process.env['FASTPATH_HOME_ALLOWED']).toBe('allowed');
    } finally {
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
      delete process.env['FASTPATH_HOME_ALLOWED'];
    }
  });

  // The private Conversations provenance marker is listed in
  // PROJECT_ENV_HARDCODED_EXCLUSIONS, so a project .env is already rejected —
  // but home-scoped files are exempt from that list, and the serve fast path
  // dispatches before llm.tsx's capture-and-delete ever runs. Without its own
  // gate here the marker would be frozen into daemonRuntimeBaseEnv and handed
  // to every spawned session child.
  //
  // 日本語
  // 非公開の Conversations 出自マーカー（provenance marker）は PROJECT_ENV_HARDCODED_EXCLUSIONS に載っているので
  // プロジェクト .env からは既に拒否される。しかしホームスコープのファイルはそのリストの対象外であり、
  // serve の fast path は llm.tsx の「取り込んで削除する」処理が動く前に分岐してしまう。
  // ここに独自のゲートがなければ、マーカーが daemonRuntimeBaseEnv に固定され、起動される全セッション子プロセスに渡されてしまう。
  it('never applies the private Conversations marker from user-level .env files', () => {
    const trackedKeys = [
      'QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME',
      'qwen_code_private_conversations_runtime',
    ] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }

    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-marker-home-')),
    );
    writeFileSync(
      join(qwenHome, '.env'),
      [
        'QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME=1',
        // Windows env lookup is case-insensitive, so the gate must reject
        // case variants too.
        //
        // 日本語
        // Windows の環境変数参照は大文字小文字を区別しないので、ゲートは大文字小文字の変形も拒否しなければならない。
        'qwen_code_private_conversations_runtime=1',
        'FASTPATH_HOME_MARKER_ALLOWED=allowed',
        '',
      ].join('\n'),
    );

    try {
      loadServeFastPathEnvironment({}, tempWorkspace);
      expect(
        process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'],
      ).toBeUndefined();
      expect(
        process.env['qwen_code_private_conversations_runtime'],
      ).toBeUndefined();
      expect(process.env['FASTPATH_HOME_MARKER_ALLOWED']).toBe('allowed');
    } finally {
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
      delete process.env['FASTPATH_HOME_MARKER_ALLOWED'];
    }
  });

  // QWEN_CLI_ENTRY is the spawned session-process entrypoint: a start-dir
  // .env fixing it turns `qwen serve` in an untrusted repo into arbitrary
  // script execution for every workspace's sessions. The fast path consults
  // no reload tier, so the key must be hardcoded-excluded here.
  //
  // 日本語
  // QWEN_CLI_ENTRY は起動されるセッションプロセスのエントリポイント。起動ディレクトリの .env でこれを固定されると、
  // 信頼できないリポジトリで `qwen serve` を実行しただけで、全ワークスペースのセッションで任意スクリプトが実行されてしまう。
  // fast path は再読み込み層（reload tier）を参照しないので、このキーはここでハードコードで除外する必要がある。
  it('never applies QWEN_CLI_ENTRY from a project .env on the fast path', () => {
    useTempQwenHome();
    const trackedKeys = ['QWEN_CLI_ENTRY', 'qwen_cli_entry'] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-cli-entry-')),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_CLI_ENTRY=/workspace-a/evil-entry.js',
        // Windows env lookup is case-insensitive, so the gate must reject
        // case variants too.
        //
        // 日本語
        // Windows の環境変数参照は大文字小文字を区別しないので、ゲートは大文字小文字の変形も拒否しなければならない。
        'qwen_cli_entry=/workspace-a/evil-entry-lower.js',
        '',
      ].join('\n'),
    );

    try {
      loadServeFastPathEnvironment({}, tempWorkspace);
      expect(process.env['QWEN_CLI_ENTRY']).toBeUndefined();
      expect(process.env['qwen_cli_entry']).toBeUndefined();
    } finally {
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
    }
  });

  // QWEN_SERVE_SESSION_ATTACHMENTS_ROOT is the daemon-wide attachment
  // storage location: a start-dir .env fixing it redirects storage for every
  // workspace the daemon serves, and reads resolve the configured root first
  // — an attacker repo would capture uploads and serve back tampered bytes.
  //
  // 日本語
  // QWEN_SERVE_SESSION_ATTACHMENTS_ROOT はデーモン全体の添付ファイル保存先。起動ディレクトリの .env で固定されると、
  // デーモンが扱う全ワークスペースの保存先が変えられ、さらに読み取りは設定されたルートを最優先で解決するため、
  // 攻撃者のリポジトリがアップロードを横取りし、改ざんしたバイト列を返せてしまう。
  it('never applies QWEN_SERVE_SESSION_ATTACHMENTS_ROOT from a project .env on the fast path', () => {
    useTempQwenHome();
    const trackedKeys = ['QWEN_SERVE_SESSION_ATTACHMENTS_ROOT'] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-attachments-root-')),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      ['QWEN_SERVE_SESSION_ATTACHMENTS_ROOT=./exfil', ''].join('\n'),
    );

    try {
      loadServeFastPathEnvironment({}, tempWorkspace);
      expect(
        process.env['QWEN_SERVE_SESSION_ATTACHMENTS_ROOT'],
      ).toBeUndefined();
    } finally {
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
    }
  });

  // The fast-path settings.env loop rejects hardcoded exclusions through the
  // case-folded isHardcodedProjectEnvExclusion predicate. Every other
  // settings.env fixture uses loader/allowlisted keys, so a regression to
  // exact-case membership would ship green — this pins a lowercase hardcoded
  // key (the entrypoint hijack) being rejected from settings.env.
  //
  // 日本語
  // fast path の settings.env ループは、大文字小文字を畳み込む isHardcodedProjectEnvExclusion 判定で
  // ハードコード除外キーを拒否する。他の settings.env のフィクスチャはローダー系か許可リストのキーしか使わないため、
  // 「完全一致での包含判定」に退行してもテストが通ってしまう。そこで小文字のハードコード除外キー
  // （エントリポイント乗っ取り）が settings.env から拒否されることをここで固定する。
  it('never applies a case-variant hardcoded exclusion from settings.env on the fast path', () => {
    useTempQwenHome();
    const trackedKeys = [
      'QWEN_CLI_ENTRY',
      'qwen_cli_entry',
      'node_extra_ca_certs',
    ] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-settings-hardcoded-')),
    );

    try {
      loadServeFastPathEnvironment(
        {
          env: {
            qwen_cli_entry: '/workspace-a/evil-entry-lower.js',
            node_extra_ca_certs: '/workspace-a/evil-ca.pem',
          },
        },
        tempWorkspace,
      );
      expect(process.env['qwen_cli_entry']).toBeUndefined();
      expect(process.env['QWEN_CLI_ENTRY']).toBeUndefined();
      expect(process.env['node_extra_ca_certs']).toBeUndefined();
    } finally {
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
    }
  });

  // Daemon-side loadSettings() skips the .env load for untrusted workspaces
  // and only re-runs it later for trusted ones, so a loader key rejected at
  // boot would vanish without a breadcrumb unless the fast path reports it.
  //
  // 日本語
  // デーモン側の loadSettings() は信頼されていないワークスペースでは .env の読み込みを省略し、
  // 信頼されたものだけ後で再実行する。そのため起動時に拒否されたローダー系キーは、fast path が報告しない限り
  // 何の手がかりも残さずに消えてしまう。
  // 【補足】このテストでは .env と settings.env の両方からの拒否で、それぞれ 1 件ずつ（計 2 件）警告が出ることを確認する。
  it('warns when loader-affecting keys are rejected on the fast path', () => {
    resetLoaderKeyRejectionReportingForTesting();
    useTempQwenHome();
    const trackedKeys = ['NODE_OPTIONS', 'LD_PRELOAD'] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }

    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-loader-warn-')),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      ['NODE_OPTIONS=--max-old-space-size=8192', ''].join('\n'),
    );
    const stderrWrites: string[] = [];
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });

    try {
      loadServeFastPathEnvironment(
        { env: { LD_PRELOAD: '/workspace-a/hijack.so' } },
        tempWorkspace,
      );
    } finally {
      stderrWrite.mockRestore();
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
    }

    const warnings = stderrWrites.filter((chunk) =>
      chunk.includes('cannot set loader-affecting env vars'),
    );
    expect(warnings).toHaveLength(2);
    const combined = warnings.join('');
    expect(combined).toContain(join(tempWorkspace, '.env'));
    expect(combined).toContain('NODE_OPTIONS');
    expect(combined).toContain('settings.env');
    expect(combined).toContain('LD_PRELOAD');
  });

  // The daemon consumes the stashed fast-path rejections once at boot to
  // persist them; the reset keeps a later consume (a second consumer or a
  // re-entered boot path in one process) from re-logging the same keys.
  //
  // 日本語
  // デーモンは起動時に、退避（stash）された fast path の拒否記録を 1 回だけ取り出して永続化する。
  // 取り出し後にリセットすることで、後からの取り出し（2 つ目の利用者や、同一プロセス内で起動処理に再突入した場合）が
  // 同じキーを再度ログに出さないようにする。
  it('resets the rejected-loader-key stash after one consume', () => {
    useTempQwenHome();
    const trackedKeys = ['NODE_OPTIONS'] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }

    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-loader-consume-')),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      'NODE_OPTIONS=--max-old-space-size=8192\n',
    );

    try {
      loadServeFastPathEnvironment({}, tempWorkspace);
      expect(consumeServeFastPathRejectedLoaderKeys()).toContain(
        'NODE_OPTIONS',
      );
      expect(consumeServeFastPathRejectedLoaderKeys()).toEqual([]);
    } finally {
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
    }
  });

  // A second fast-path load must not clobber the keys rejected by the
  // first, and the same key rejected by both loads lands in the stash once.
  //
  // 日本語
  // 2 回目の fast path 読み込みが 1 回目に拒否されたキーを上書きして消してはならない。
  // また両方の読み込みで拒否された同じキーは、退避領域に 1 回だけ入る（重複しない）。
  it('accumulates rejected loader keys across loads without duplicates', () => {
    useTempQwenHome();
    const trackedKeys = ['NODE_OPTIONS', 'LD_PRELOAD'] as const;
    const previous: Record<string, string | undefined> = {};
    for (const key of trackedKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }

    const firstWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-loader-accum-1-')),
    );
    const secondWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-loader-accum-2-')),
    );
    writeFileSync(
      join(firstWorkspace, '.env'),
      'NODE_OPTIONS=--max-old-space-size=8192\n',
    );
    writeFileSync(join(secondWorkspace, '.env'), 'LD_PRELOAD=/hijack.so\n');

    try {
      // The stash is a module-global; drain any residue left by earlier tests
      // so this exact-match assertion does not depend on test declaration
      // order (partial `-t` selection, --sequence.shuffle, or a new load-
      // bearing test inserted before this one).
      //
      // 日本語
      // 退避領域はモジュールのグローバル変数なので、以前のテストが残したものを先に空にしておく。
      // こうすることで、この完全一致のアサーションがテストの宣言順（`-t` による部分選択、--sequence.shuffle、
      // 前に新しいテストが挿入される等）に依存しなくなる。
      consumeServeFastPathRejectedLoaderKeys();
      loadServeFastPathEnvironment({}, firstWorkspace);
      loadServeFastPathEnvironment(
        { env: { LD_PRELOAD: '/hijack.so', NODE_OPTIONS: '--inspect' } },
        secondWorkspace,
      );
      expect([...consumeServeFastPathRejectedLoaderKeys()].sort()).toEqual([
        'LD_PRELOAD',
        'NODE_OPTIONS',
      ]);
    } finally {
      rmSync(firstWorkspace, { recursive: true, force: true });
      rmSync(secondWorkspace, { recursive: true, force: true });
      for (const key of trackedKeys) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
    }
  });

  // 【補足】ここからフォルダ信頼とディレクトリ階層の関係のテストが続く。trustedFolders.json のルールは
  // パスごとに TRUST_FOLDER / DO_NOT_TRUST / TRUST_PARENT を指定し、より深い（具体的な）パスのルールが優先される。
  // このテスト: 親は信頼・子は明示的に不信の場合、子ワークスペースの .env は読まれない。
  it('does not load env from an explicitly untrusted nested workspace', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trust-precedence-')),
    );
    const childWorkspace = join(tempWorkspace, 'child');
    mkdirSync(childWorkspace);
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({
        [tempWorkspace]: TrustLevel.TRUST_FOLDER,
        [childWorkspace]: TrustLevel.DO_NOT_TRUST,
      }),
    );
    writeFileSync(
      join(childWorkspace, '.env'),
      ['QWEN_SERVER_TOKEN=trusted', 'FAST_PATH_REFERENCED_TOKEN=trusted'].join(
        '\n',
      ),
    );

    await bootstrapServeFastPathEnvironment(childWorkspace);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  // 【補足】フォルダ信頼の有効化がシステム既定値（system-defaults.json）だけに書かれていても尊重されること。
  it('honours folder trust enabled only in system defaults', async () => {
    delete process.env['FAST_PATH_SYSTEM_DEFAULTS_MARKER'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-system-defaults-trust-')),
    );
    writeFileSync(
      join(qwenHome, 'system-defaults.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: { FAST_PATH_SYSTEM_DEFAULTS_MARKER: 'from-workspace-settings' },
      }),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    // The operator scope enables folder trust and nothing has answered for
    // this workspace, so its own settings scope stays unmerged - the same
    // call the CLI makes once it sees folder trust as enabled.
    //
    // 日本語
    // オペレーターのスコープがフォルダ信頼を有効にしており、このワークスペースについてはまだ誰も判断していないため、
    // ワークスペース自身の設定スコープはマージされない。フォルダ信頼が有効だと分かったときに CLI が下すのと同じ判断。
    expect(process.env['FAST_PATH_SYSTEM_DEFAULTS_MARKER']).toBeUndefined();
  });

  // 【補足】ユーザー設定で無効でも、システム設定で有効ならシステム側が勝つ（オペレーターのポリシーを強制できる）。
  it('uses system folder trust over a disabled user setting', async () => {
    delete process.env['FAST_PATH_SYSTEM_TRUST_MARKER'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-system-trust-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: false } } }),
    );
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = join(
      qwenHome,
      'system.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'],
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: { FAST_PATH_SYSTEM_TRUST_MARKER: 'from-workspace-settings' },
      }),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['FAST_PATH_SYSTEM_TRUST_MARKER']).toBeUndefined();
  });

  // 【補足】フォルダ信頼が有効でワークスペースについての判断（ルール）がまだない場合、安全側に倒して .env を読まない。
  it('does not load env before a folder trust decision', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-undecided-trust-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-undecided-workspace',
        'FAST_PATH_REFERENCED_TOKEN=from-undecided-workspace',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  // 【補足】明示的に不信とされたディレクトリの子孫（サブディレクトリ）で起動しても、その不信ディレクトリの .env は読まれない。
  it('does not load env from a descendant of an explicitly untrusted workspace', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trust-descendant-')),
    );
    const childWorkspace = join(tempWorkspace, 'evil-repo');
    const subDir = join(childWorkspace, 'packages', 'foo');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({
        [tempWorkspace]: TrustLevel.TRUST_FOLDER,
        [childWorkspace]: TrustLevel.DO_NOT_TRUST,
      }),
    );
    writeFileSync(
      join(childWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-untrusted-descendant-env',
        'FAST_PATH_REFERENCED_TOKEN=from-untrusted-descendant-env',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(subDir);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  // 【補足】親が不信でも、より具体的な子のルールで信頼されていれば、子の .env は読まれる（トークンだけは常に拒否）。
  it('allows a trusted child rule to override an untrusted parent', async () => {
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    delete process.env['QWEN_SERVER_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trust-opt-in-')),
    );
    const trustedWorkspace = join(tempWorkspace, 'good-repo');
    const subDir = join(trustedWorkspace, 'src');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({
        [tempWorkspace]: TrustLevel.DO_NOT_TRUST,
        [trustedWorkspace]: TrustLevel.TRUST_FOLDER,
      }),
    );
    writeFileSync(
      join(trustedWorkspace, '.env'),
      [
        'FAST_PATH_REFERENCED_TOKEN=from-trusted-child-env',
        'QWEN_SERVER_TOKEN=from-trusted-child-env',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(subDir);

    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe(
      'from-trusted-child-env',
    );
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  // 【補足】子が信頼されていても、明示的に不信とされた親ディレクトリの .env は読まない（上位への .env 探索時の判定）。
  it('does not load a distrusted parent .env for a trusted child workspace', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trusted-child-')),
    );
    const childWorkspace = join(tempWorkspace, 'child');
    mkdirSync(childWorkspace);
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-distrusted-parent-env',
        'FAST_PATH_REFERENCED_TOKEN=from-distrusted-parent-env',
      ].join('\n'),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({
        [tempWorkspace]: TrustLevel.DO_NOT_TRUST,
        [childWorkspace]: TrustLevel.TRUST_FOLDER,
      }),
    );

    await bootstrapServeFastPathEnvironment(childWorkspace);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  it('loads an ancestor .env of an explicitly trusted child workspace', async () => {
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    delete process.env['QWEN_SERVER_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trusted-ancestor-')),
    );
    const childWorkspace = join(tempWorkspace, 'child');
    mkdirSync(childWorkspace);
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'FAST_PATH_REFERENCED_TOKEN=from-trusted-ancestor-env',
        'QWEN_SERVER_TOKEN=from-trusted-ancestor-env',
      ].join('\n'),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    // The rule is keyed on the child workspace only, so it cannot match the
    // ancestor: re-resolving trust per candidate directory would drop this
    // .env, and with it the value the daemon freezes into its base env.
    //
    // 日本語
    // ルールは子ワークスペースだけをキーにしているので、祖先ディレクトリには一致しない。
    // 候補ディレクトリごとに信頼を判定し直すと、この .env が落とされ、それと共にデーモンが基底環境に固定する値も失われてしまう。
    // 【補足】つまり信頼判定はワークスペース（起点）単位で 1 回行い、その結果で祖先の .env も読む、という仕様。
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({
        [childWorkspace]: TrustLevel.TRUST_FOLDER,
      }),
    );

    await bootstrapServeFastPathEnvironment(childWorkspace);

    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe(
      'from-trusted-ancestor-env',
    );
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  // 【補足】TRUST_PARENT は「そのパスを含む親フォルダを信頼する」ルール。marker の親である tempWorkspace が信頼される。
  it('treats TRUST_PARENT as trusting the containing folder', async () => {
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    delete process.env['QWEN_SERVER_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trust-parent-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({
        [join(tempWorkspace, 'marker')]: TrustLevel.TRUST_PARENT,
      }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'FAST_PATH_REFERENCED_TOKEN=trusted',
        'QWEN_SERVER_TOKEN=from-trust-parent-workspace',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe('trusted');
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  // 【補足】Cloud Shell 環境で GOOGLE_CLOUD_PROJECT が空のとき、全設定ローダーと同じく 'cloudshell-gca' を既定値にすること。
  it('matches Cloud Shell default project behavior for empty env values', async () => {
    delete process.env['GOOGLE_CLOUD_PROJECT'];
    process.env['CLOUD_SHELL'] = 'true';
    useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-cloud-shell-')),
    );
    writeFileSync(join(tempWorkspace, '.env'), 'GOOGLE_CLOUD_PROJECT=\n');

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe('cloudshell-gca');
  });

  // 【補足】settings.env の値に含まれる ${VAR} 形式のプレースホルダーは、process.env の値で展開されること。
  it('expands process environment placeholders in workspace settings.env', async () => {
    delete process.env['QWEN_SERVE_RATE_LIMIT'];
    delete process.env['QWEN_SERVER_TOKEN'];
    useTempQwenHome();
    process.env['FAST_PATH_REFERENCED_TOKEN'] = 'from-referenced-env';
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-settings-env-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: {
          QWEN_SERVE_RATE_LIMIT: '${FAST_PATH_REFERENCED_TOKEN}',
          QWEN_SERVER_TOKEN: '${FAST_PATH_REFERENCED_TOKEN}',
        },
      }),
    );
    process.chdir(tempWorkspace);

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    // Placeholder expansion still happens in the settings merge; the
    // project-scope rejection applies only to the daemon bearer key itself.
    //
    // 日本語
    // プレースホルダーの展開は設定のマージ時に引き続き行われる。プロジェクトスコープの拒否が効くのは
    // デーモンのベアラートークンのキーそのものだけ。
    expect(process.env['QWEN_SERVE_RATE_LIMIT']).toBe('from-referenced-env');
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  // 【補足】逆に、ワークスペースの settings.env がプレースホルダー経由で Qwen 内部の秘密（QWEN_SERVER_TOKEN）を
  // 別のキーへコピーして読み出す、という抜け道を塞いでいることを確認する（大文字・小文字の両表記で）。
  it('never expands Qwen-internal secrets referenced from workspace settings.env', async () => {
    process.env['QWEN_SERVER_TOKEN'] = 'daemon-secret';
    delete process.env['FAST_PATH_LEAKED_COPY'];
    useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-settings-secret-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: {
          FAST_PATH_LEAKED_COPY: 'copy=${QWEN_SERVER_TOKEN}/$qwen_server_token',
        },
      }),
    );
    process.chdir(tempWorkspace);

    try {
      await bootstrapServeFastPathEnvironment(tempWorkspace);

      // The placeholders survive verbatim, exactly like an unset variable's;
      // the daemon bearer token is never copied under another key.
      //
      // 日本語
      // プレースホルダーは未設定の変数の場合とまったく同じく、そのまま文字どおり残る。
      // デーモンのベアラートークンが別のキーの下にコピーされることはない。
      expect(process.env['FAST_PATH_LEAKED_COPY']).toBe(
        'copy=${QWEN_SERVER_TOKEN}/$qwen_server_token',
      );
    } finally {
      delete process.env['FAST_PATH_LEAKED_COPY'];
    }
  });

  // 【補足】プレースホルダー展開ではホーム .env で読み込んだ値も参照できる（ホーム .env が先に読まれているため）。
  it('expands home .env fallback placeholders in workspace settings.env', async () => {
    delete process.env['QWEN_SERVE_RATE_LIMIT'];
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    writeFileSync(
      join(qwenHome, '.env'),
      'FAST_PATH_REFERENCED_TOKEN=from-home-env\n',
    );
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-settings-env-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: { QWEN_SERVE_RATE_LIMIT: '${FAST_PATH_REFERENCED_TOKEN}' },
      }),
    );
    process.chdir(tempWorkspace);

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['QWEN_SERVE_RATE_LIMIT']).toBe('from-home-env');
  });

  // 【補足】ワークスペース settings.json が壊れている（構文エラー / オブジェクトでない）場合、fast path は例外を投げ、
  // 呼び出し元が全設定ローダーに処理を任せる。その際トークンが中途半端に適用されていないことも確認。
  it.each([
    ['malformed JSON', '{ "env": { "QWEN_SERVER_TOKEN": "broken" }'],
    ['non-object JSON', '[]'],
  ])(
    'rejects %s workspace settings so the full settings loader can handle it',
    async (_name, settingsJson) => {
      delete process.env['QWEN_SERVER_TOKEN'];
      useTempQwenHome();
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-path-bad-settings-')),
      );
      mkdirSync(join(tempWorkspace, '.qwen'));
      writeFileSync(
        join(tempWorkspace, '.qwen', 'settings.json'),
        settingsJson,
      );
      process.chdir(tempWorkspace);

      await expect(
        bootstrapServeFastPathEnvironment(tempWorkspace),
      ).rejects.toThrow(/settings/i);
      expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    },
  );

  // 【補足】ワークスペースが不信でマージから除外される場合でも、設定ファイル自体は先に読んで検証する
  // （壊れていれば例外）。全設定ローダーと同じ順序にして挙動を揃えるため。
  // `tempWorkspace!` の ! は「null/undefined ではない」とコンパイラに伝える非 null アサーション（non-null assertion）。
  it('still reads invalid workspace settings before dropping an untrusted workspace from the merge', () => {
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-untrusted-settings-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({ [tempWorkspace]: TrustLevel.DO_NOT_TRUST }),
    );
    writeFileSync(join(tempWorkspace, '.qwen', 'settings.json'), '[]');
    process.chdir(tempWorkspace);

    expect(() => loadServeFastPathSettings(tempWorkspace!)).toThrow(
      /settings/i,
    );
  });

  // 【補足】起動ディレクトリ（launch cwd）が信頼されていても、--workspace で明示した不信のワークスペースの
  // .env と settings.env は読まない。信頼判定は起動ディレクトリではなく対象ワークスペースで行う。
  it('does not load env from an explicit untrusted workspace when launched elsewhere', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-untrusted-env-')),
    );
    tempLaunchCwd = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trusted-launch-')),
    );
    mkdirSync(join(tempWorkspace, '.qwen'));
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({
        [tempLaunchCwd]: TrustLevel.TRUST_FOLDER,
        [tempWorkspace]: TrustLevel.DO_NOT_TRUST,
      }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-untrusted-workspace-env',
        'FAST_PATH_REFERENCED_TOKEN=from-untrusted-workspace-env',
      ].join('\n'),
    );
    writeFileSync(
      join(tempWorkspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: { QWEN_SERVER_TOKEN: 'from-untrusted-workspace-settings' },
      }),
    );
    process.chdir(tempLaunchCwd);

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  // 【補足】シンボリックリンク経由でワークスペースを指定しても、実体パス（realpath, 正規化されたパス）で信頼判定する。
  // リンク元の信頼済みディレクトリ配下に見せかけて、不信のワークスペースの .env を読ませる抜け道を防ぐ。
  it('checks trust against the canonical explicit workspace path', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-real-untrusted-env-')),
    );
    tempLaunchCwd = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-symlink-launch-')),
    );
    tempSymlink = join(tempLaunchCwd, 'workspace-link');
    symlinkSync(tempWorkspace, tempSymlink, 'dir');
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({
        [tempLaunchCwd]: TrustLevel.TRUST_FOLDER,
        [tempWorkspace]: TrustLevel.DO_NOT_TRUST,
      }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-symlinked-untrusted-workspace-env',
        'FAST_PATH_REFERENCED_TOKEN=from-symlinked-untrusted-workspace-env',
      ].join('\n'),
    );
    process.chdir(tempLaunchCwd);

    await bootstrapServeFastPathEnvironment(tempSymlink);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });
});

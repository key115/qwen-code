/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  accessSync,
  constants,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { JsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { NPM_RUNTIME_CONTEXT } from './env-provenance.js';
import {
  OPEN_TUI_RENDERER_VALUE,
  TUI_RENDERER_ENV_VAR,
  TUI_RENDERER_STRICT_ENV_VAR,
} from './tui-runtime.js';

// 【補足】このファイルの役割: npm で公開されたパッケージとしてインストールされた qwen を、
// OpenTUI レンダラー使用時に Node.js から Bun ランタイムへ引き継いで再起動（handoff）するかを判定する。
// あわせて、Bun で動いているときでも「npm を実行すべき本来の Node.js」のパスを保持する（getNpmNodePath）。
// 主な呼び出し元: packages/cli/src/llm.tsx（起動時の selectNpmBunHandoff）、
// packages/cli/src/ui/utils/updateCheck.ts と packages/cli/src/ui/handleAutoUpdate.ts（getNpmNodePath）。
// BUN_PACKAGES は「プラットフォーム-アーキテクチャ」→ 対応する Bun バイナリの npm パッケージ名の対応表。
const BUN_PACKAGES: Readonly<Record<string, string>> = {
  'darwin-arm64': '@oven/bun-darwin-aarch64',
  'darwin-x64': '@oven/bun-darwin-x64',
  'linux-arm64': '@oven/bun-linux-aarch64',
  'linux-x64': '@oven/bun-linux-x64',
};

// 【補足】シンボリックリンクを解決した実体が通常ファイルかつ実行可能（X_OK）であることを確認し、実パスを返す。
function executableFile(file: string): string {
  const realPath = realpathSync(file);
  if (!statSync(realPath).isFile())
    throw new Error('Expected an executable file');
  accessSync(realPath, constants.X_OK);
  return realPath;
}

// 【補足】実行中のスクリプトが「npm 公開版の @qwen-code/qwen-code（node_modules/@qwen-code/qwen-code/cli.js）」
// であることを package.json の name/bin と配置ディレクトリで厳密に確認し、パッケージのルートを返す。
// ソースからの実行やスタンドアロン版では例外になる。
function npmPackageRoot(script: string): string {
  const root = dirname(realpathSync(script));
  const manifest = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  ) as {
    name?: unknown;
    bin?: { qwen?: unknown };
  };
  if (
    basename(script) !== 'cli.js' ||
    manifest.name !== '@qwen-code/qwen-code' ||
    manifest.bin?.qwen !== 'cli-entry.js' ||
    basename(dirname(root)) !== '@qwen-code' ||
    basename(dirname(dirname(root))) !== 'node_modules'
  ) {
    throw new Error('The running CLI is not a published npm installation');
  }
  return root;
}

// 【補足】Node.js で動いていればそのまま process.execPath を返す。Bun で動いている場合は、
// 親（Node.js 側）が環境変数 NPM_RUNTIME_CONTEXT に入れた {node, bun, cli} を検証し、
// 一致すれば元の Node.js のパスを返す。検証に失敗したら安全側として process.execPath を返す。
function npmNodeAtBoot(): string {
  if (!process.versions['bun']) return process.execPath;
  try {
    const context: unknown = JSON.parse(process.env[NPM_RUNTIME_CONTEXT] ?? '');
    if (!context || typeof context !== 'object') return process.execPath;
    const entry = context as Record<string, unknown>;
    if (
      typeof entry['node'] !== 'string' ||
      typeof entry['bun'] !== 'string' ||
      typeof entry['cli'] !== 'string' ||
      !isAbsolute(entry['node']) ||
      entry['cli'] !== realpathSync(process.argv[1]!) ||
      entry['bun'] !== realpathSync(process.execPath)
    ) {
      return process.execPath;
    }
    npmPackageRoot(entry['cli']);
    // The parent validated this executable. If it is later removed, npm must
    // fail at that Node path rather than silently executing through private Bun.
    //
    // 日本語
    // 親プロセスはこの実行ファイルを検証済み。後から削除された場合は、
    // このパッケージ専用に同梱された Bun 経由で暗黙に実行せず、その Node.js のパスで npm を失敗させる。
    return entry['node'];
  } catch {
    return process.execPath;
  }
}

// Capture before project settings/env can replace the launcher's private context.
//
// 日本語
// プロジェクトの設定や環境変数によって、ランチャーが渡した専用のコンテキスト（NPM_RUNTIME_CONTEXT）が置き換えられる前に取り込む。
const npmNodePath = npmNodeAtBoot();

export function getNpmNodePath(): string {
  return npmNodePath;
}

// 【補足】Bun への引き継ぎ情報。interpreter は再起動に使うインタープリター、childEnv は子プロセスに渡す環境変数
// （元の Node.js パスなどを NPM_RUNTIME_CONTEXT として伝える）。
export interface NpmBunHandoff {
  interpreter: JsInterpreterCommand;
  childEnv: Readonly<Record<string, string>>;
}

// 【補足】Bun へ引き継ぐべきなら NpmBunHandoff を、そうでなければ undefined を返す。判定の流れ:
// 1. OpenTUI レンダラー指定・対話モード・非プロトコルモード・非サンドボックス・まだ Bun でない、のすべてを満たさなければ対象外
// 2. 対応プラットフォーム（macOS / glibc Linux の arm64・x64）か、再起動禁止や NODE_OPTIONS 等の継承フラグが無いかを確認
// 3. npm 公開版のインストールであることを確認（違えば従来どおり）
// 4. package.json の optionalDependencies に固定バージョンで記載された Bun パッケージが、
//    このインストール配下に実際に入っているかを検証し、bin/bun の実行ファイルを得る
// 「利用できない」場合、TUI_RENDERER_STRICT_ENV_VAR が 1/true なら例外、そうでなければ undefined（従来の Node.js で続行）。
// 引数は分割代入＋デフォルト値で、テストから環境・プラットフォームなどを差し替えられる。
export function selectNpmBunHandoff({
  interactive,
  protocolMode,
  sandbox,
  env = process.env,
  script = process.argv[1],
  platform = process.platform,
  arch = process.arch,
  versions = process.versions,
  execArgv = process.execArgv,
  glibc,
}: {
  interactive: boolean;
  protocolMode: boolean;
  sandbox: boolean;
  env?: NodeJS.ProcessEnv;
  script?: string;
  platform?: string;
  arch?: string;
  versions?: { bun?: string; node?: string };
  execArgv?: readonly string[];
  glibc?: boolean;
}): NpmBunHandoff | undefined {
  if (
    env[TUI_RENDERER_ENV_VAR]?.trim().toLowerCase() !==
      OPEN_TUI_RENDERER_VALUE ||
    !interactive ||
    protocolMode ||
    sandbox ||
    env['SANDBOX'] ||
    versions.bun
  ) {
    return undefined;
  }
  const unavailable = (reason: string): undefined => {
    if (
      ['1', 'true'].includes(
        env[TUI_RENDERER_STRICT_ENV_VAR]?.trim().toLowerCase() ?? '',
      )
    ) {
      throw new Error(`OpenTUI npm Bun handoff unavailable: ${reason}`);
    }
    return undefined;
  };
  const name = BUN_PACKAGES[`${platform}-${arch}`];
  const supportedLibc =
    platform !== 'linux' ||
    (glibc ??
      Boolean(
        (
          process.report?.getReport() as {
            header?: { glibcVersionRuntime?: string };
          }
        )?.header?.glibcVersionRuntime,
      ));
  if (!name || !supportedLibc || env['OPENTUI_LIBC'] === 'musl') {
    return unavailable('only macOS and glibc Linux arm64/x64 are supported');
  }
  if (env['QWEN_CODE_NO_RELAUNCH']) {
    return unavailable('QWEN_CODE_NO_RELAUNCH disables runtime handoff');
  }
  if (
    execArgv.some((arg) => arg !== '--expose-gc') ||
    env['NODE_OPTIONS']?.trim() ||
    env['BUN_OPTIONS']?.trim()
  ) {
    return unavailable('inherited runtime flags prevent Bun handoff');
  }
  if (!script) return undefined;
  let root: string;
  try {
    root = npmPackageRoot(script);
  } catch {
    // Source and standalone installations keep their existing runtime policy.
    //
    // 日本語
    // ソースからのインストールとスタンドアロン版では、従来のランタイム選択規則を維持する。
    return undefined;
  }
  try {
    const manifest = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ) as {
      optionalDependencies?: Record<string, string>;
    };
    const version = manifest.optionalDependencies?.[name];
    if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new Error(`no exact optional dependency pin for ${name}`);
    }
    const dependencyManifest = createRequire(
      join(root, 'package.json'),
    ).resolve(`${name}/package.json`);
    const dependencyRoot = dirname(realpathSync(dependencyManifest));
    const installed = JSON.parse(readFileSync(dependencyManifest, 'utf8')) as {
      name?: unknown;
      version?: unknown;
    };
    const ownedDependency = [
      join(root, 'node_modules', name),
      join(dirname(dirname(root)), name),
    ].some((candidate) => {
      try {
        return realpathSync(candidate) === dependencyRoot;
      } catch {
        return false;
      }
    });
    if (
      installed.name !== name ||
      installed.version !== version ||
      !ownedDependency
    ) {
      throw new Error(
        `${name} does not match this installation's pinned runtime`,
      );
    }
    const command = executableFile(join(dependencyRoot, 'bin', 'bun'));
    return {
      interpreter: { command, runtime: 'bun' },
      childEnv: {
        [NPM_RUNTIME_CONTEXT]: JSON.stringify({
          node: executableFile(process.execPath),
          bun: command,
          cli: realpathSync(script),
        }),
      },
    };
  } catch (error) {
    return unavailable(
      `install the published optional dependency ${name}; ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

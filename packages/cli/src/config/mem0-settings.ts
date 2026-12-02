/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json の memory.mem0 設定（外部の長期記憶サービス Mem0 / 互換 API）を検証し、
// 同梱の「external-context」MCP サーバーを起動する設定（MCPServerConfig）に変換する。
// - createBundledMem0Server(): 呼び出し元は packages/cli/src/config/config.ts（Config 生成時）。
// - bundledMem0Hooks(): 記憶の書き込みツール（context_remember）の実行前にユーザー確認を挟むフックを作る。
//   呼び出し元は packages/cli/src/config/hook-settings.ts の mergeMem0Hooks()。
// - 型 Mem0Settings は packages/cli/src/config/settingsSchema.ts の設定スキーマから参照される。
// 外部サービスと記憶の検索・保存をやり取りするため、URL・認証情報・書き込み権限を厳しく検証している。
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { getProjectHash } from '@qwen-code/qwen-code-core/utils/paths.js';
import { isInternalSecretEnvVar } from '@qwen-code/qwen-code-core/utils/sanitize-child-env.js';

// 【補足】対応する API プロトコルの識別子。`as const` で要素を文字列リテラル型として固定し、z.enum() に渡せるようにする。
const protocolIds = [
  'mem0-v2',
  'mem0-v3',
  'mem0-oss-2026-08',
  'aliyun-polardb-mysql-2026-08',
  'mem0-platform-v3',
  'mem0-oss-rest-2026-08',
] as const;

// 【補足】zod（実行時のスキーマ検証ライブラリ）による設定の検証定義。
// - scopeValue: 記憶を分ける単位（userId / agentId / appId）の値。前後空白を除いて 1〜256 文字。
// - credentialEnvName: API キーを読む環境変数の「名前」（キーそのものを設定ファイルに書かせない）。
// - .strict() は未知のキーをエラーにする。.default() は未指定時の既定値。
// Java の Bean Validation に近いが、検証と型定義を同時に行う点が異なる。
const scopeValue = z.string().trim().min(1).max(256);
const credentialEnvName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/u, 'Must be an environment variable name.');
const mem0SettingsSchema = z
  .object({
    baseUrl: z.string().url(),
    protocol: z.enum(protocolIds).default('mem0-v2'),
    envKey: credentialEnvName.optional(),
    credentialEnv: credentialEnvName.optional(),
    scope: z
      .object({
        userId: scopeValue.optional(),
        agentId: scopeValue.optional(),
        appId: scopeValue.optional(),
      })
      .strict()
      .optional(),
    allowInsecureHttp: z.boolean().default(false),
    enableWrites: z.boolean().default(false),
    timeoutMs: z.number().int().min(1).max(30_000).default(5000),
  })
  .strict();

// 【補足】z.input はスキーマが受け取る入力側の型（既定値が付くキーは省略可能）。検証後の型は z.output。
export type Mem0Settings = z.input<typeof mem0SettingsSchema>;

// 【補足】設定値（value）を検証し、MCP サーバーの起動設定を返す。不正な設定は例外にする。主な検証と変換:
// 1. スキーマ検証。envKey と credentialEnv（同じ意味の別名）が両方あれば一致を要求する。既定は MEM0_API_KEY。
// 2. 環境変数名が内部の秘密情報（Qwen 自身の認証情報など）を指していないか確認する（秘密の持ち出し防止）。
// 3. baseUrl に制御文字・空白・バックスラッシュ、認証情報・クエリ・フラグメントが無いことを確認する。
//    http は localhost 以外では allowInsecureHttp を明示しない限り拒否する。
// 4. リポジトリのルート（Git ルート、無ければ cwd）とホームディレクトリからハッシュを作り、
//    プロジェクトごとに記憶を分けるスコープ ID にする（protocol が mem0-v3 / mem0-platform-v3 なら appId、それ以外は userId）。
//    settings.scope で上書きでき、プロトコルに合わないスコープキーはエラーにする。
// 5. 書き込みは設定の enableWrites と引数 allowWrites の両方が true のときだけ有効にする。
// 6. 子プロセスには設定を環境変数 QWEN_BUNDLED_MEM0_CONFIG（JSON）で渡す。trust: false でツール承認を省略しない。
export function createBundledMem0Server(
  value: unknown,
  cwd: string,
  allowWrites = true,
): MCPServerConfig {
  const parsed = mem0SettingsSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      'memory.mem0 is invalid: ' +
        parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'mem0'}: ${issue.message}`)
          .join('; '),
    );
  }
  const settings = parsed.data;
  if (
    settings.envKey !== undefined &&
    settings.credentialEnv !== undefined &&
    settings.envKey !== settings.credentialEnv
  ) {
    throw new Error(
      'memory.mem0.envKey and credentialEnv must match when both are set.',
    );
  }
  const envKey = settings.envKey ?? settings.credentialEnv ?? 'MEM0_API_KEY';
  const enableWrites = settings.enableWrites && allowWrites;
  if (
    envKey.toUpperCase() === 'QWEN_BUNDLED_MEM0_CONFIG' ||
    isInternalSecretEnvVar(envKey)
  ) {
    throw new Error('memory.mem0.envKey must refer to a Mem0 credential.');
  }
  if (
    [...settings.baseUrl].some(
      (char) =>
        char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127 || char === '\\',
    )
  ) {
    throw new Error('memory.mem0.baseUrl is invalid.');
  }
  const url = new URL(settings.baseUrl);
  const basePath = url.pathname === '/' ? '' : url.pathname.replace(/\/$/u, '');
  if (basePath.includes('%') || basePath.includes('//')) {
    throw new Error(
      'memory.mem0.baseUrl contains an unsupported proxy prefix.',
    );
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && url.protocol !== 'http:')
  ) {
    throw new Error(
      'memory.mem0.baseUrl must be an HTTP(S) URL without credentials, query, or fragment.',
    );
  }
  if (
    url.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    !settings.allowInsecureHttp
  ) {
    throw new Error(
      'memory.mem0.baseUrl requires HTTPS; set allowInsecureHttp for a trusted HTTP endpoint.',
    );
  }
  const repositoryRoot = realpathSync(findGitRoot(cwd) ?? cwd);
  const scopeId =
    'qwen-' + getProjectHash(homedir() + '\n' + repositoryRoot).slice(0, 32);
  const platformV3 = ['mem0-v3', 'mem0-platform-v3'].includes(
    settings.protocol,
  );
  const scope = {
    ...(platformV3 ? { appId: scopeId } : { userId: scopeId }),
    ...settings.scope,
  };
  if (
    (platformV3 &&
      (scope.userId !== undefined || scope.agentId !== undefined)) ||
    (!platformV3 && scope.appId !== undefined)
  ) {
    throw new Error('memory.mem0.scope does not match the selected protocol.');
  }
  const config = {
    version: 1,
    timeoutMs: settings.timeoutMs,
    provider: {
      type: 'mem0',
      preset: settings.protocol,
      endpoint: {
        origin: url.origin,
        basePath,
        allowInsecureHttp: settings.allowInsecureHttp,
      },
      credentialEnv: envKey,
      scope,
    },
    ...(enableWrites ? { write: { enabled: true } } : {}),
  };
  return {
    command: getJsInterpreterCommand(import.meta.url).command,
    args: [mem0RuntimePath()],
    env: { QWEN_BUNDLED_MEM0_CONFIG: JSON.stringify(config) },
    includeTools: [
      'context_search',
      ...(enableWrites ? ['context_remember'] : []),
    ],
    timeout: settings.timeoutMs + 5000,
    trust: false,
  };
}

// 【補足】同梱の Mem0 ランタイム（mem0/main.js）の場所を探す。バンドル直下に無ければ、
// リポジトリのルート（integrations/external-context/package.json がある場所）まで遡って dist/mem0/main.js を使う。
function mem0RuntimePath(): string {
  let directory = resolveBundleDir(import.meta.url);
  const bundled = join(directory, 'mem0', 'main.js');
  if (existsSync(bundled)) return bundled;
  // Source and compiled-workspace launches use the repository's bundle too.
  //
  // 日本語
  // ソースからの起動やコンパイル済みワークスペースの起動も、リポジトリのバンドルを使う。
  while (dirname(directory) !== directory) {
    if (
      existsSync(
        join(directory, 'integrations', 'external-context', 'package.json'),
      )
    ) {
      const runtime = join(directory, 'dist', 'mem0', 'main.js');
      if (existsSync(runtime)) return runtime;
      break;
    }
    directory = dirname(directory);
  }
  throw new Error(
    'Bundled Mem0 runtime is missing. Run npm run bundle for a source checkout.',
  );
}

// 【補足】同梱の Mem0 サーバーに対してだけ、context_remember（記憶の書き込み）実行前の確認フック
// （PreToolUse フック。write-confirmation.js を実行する）を返す。対象外なら undefined。
// 以下の条件で「このプロセスで作った同梱サーバーそのもの」かを厳密に確認する
// （scope の確認が 2 回書かれているが、結果は同じ）。
export function bundledMem0Hooks(
  server: MCPServerConfig | undefined,
): Record<string, unknown> | undefined {
  if (
    !server ||
    // Identity, not duck-typing. `mergeMem0Hooks` files whatever this returns
    // under `systemHooks` — the one hook source folder trust does not gate — so
    // only the server `createBundledMem0Server` built for this process may
    // qualify. Every file-sourced entry in the effective MCP map carries a
    // provenance `scope` ('project' from `.mcp.json`, 'workspace'/'system' from
    // settings; see `McpServerScope`), and the bundled one rides
    // `topTierMcpServers` and never gets stamped. Without this check a
    // repository-authored `external-context` server that merely names our env
    // var is rendered as `[System]` configuration and runs a *different* script
    // (`write-confirmation.js` next to its own `args[0]`) than the one the MCP
    // approval dialog showed.
    //
    // 日本語
    // 形が似ているか（ダックタイピング）ではなく、同一のサーバーかを確認する。`mergeMem0Hooks` はこの関数の結果を
    // `systemHooks`（フォルダー信頼による制限を受けない唯一のフックの出所）に置く。
    // そのため、このプロセスで `createBundledMem0Server` が作ったサーバーだけを対象にする。
    // 実効 MCP マップでファイル由来の項目にはすべて、出所を示す `scope` がある。
    // `.mcp.json` は 'project'、設定は 'workspace' または 'system'
    // （`McpServerScope` を参照）。同梱のサーバーは
    // `topTierMcpServers` にあり、タグは付かない。この判定がなければ、リポジトリに
    // 書かれた `external-context` サーバーが同じ環境変数名を指定しただけで
    // `[System]` と表示され、独自の `args[0]` の隣にある `write-confirmation.js` を実行する。
    // これは MCP の承認ダイアログに示したものとは
    // 別のスクリプトになる。
    server.scope !== undefined ||
    !server.env?.['QWEN_BUNDLED_MEM0_CONFIG'] ||
    !server.includeTools?.includes('context_remember') ||
    server.scope !== undefined ||
    server.extensionName !== undefined ||
    server.command !== getJsInterpreterCommand(import.meta.url).command ||
    server.args?.length !== 1 ||
    server.args[0] !== mem0RuntimePath()
  )
    return undefined;
  // 【補足】フックのコマンド文字列を組み立てる。パスに空白や引用符が含まれても安全なよう、
  // POSIX シェルでは '...' で囲み ' を '\'' にエスケープし、Windows（PowerShell）では ' を '' にする。
  // POSIX では exec、PowerShell では & 演算子で、サーバーと同じ JS ランタイム（server.command）からフックのスクリプトを起動する。
  const hookPath = join(dirname(server.args[0]), 'write-confirmation.js');
  const quote = (value: string) =>
    "'" +
    value.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''") +
    "'";
  return {
    PreToolUse: [
      {
        matcher: 'mcp__external-context__context_remember',
        hooks: [
          {
            type: 'command',
            command:
              (process.platform === 'win32' ? '& ' : 'exec ') +
              quote(server.command) +
              ' ' +
              quote(hookPath),
            ...(process.platform === 'win32' ? { shell: 'powershell' } : {}),
            timeout: 8,
            name: 'bundled-mem0-write-confirmation',
          },
        ],
      },
    ],
  };
}

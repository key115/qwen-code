/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import os from 'node:os';
import { getNpmVersion, getGitVersion } from '../systemInfo.js';
import { validateAuthMethod } from '../../config/auth.js';
import {
  findProviderByCredentials,
  canUseRipgrep,
  getMCPServerStatus,
  MCPServerStatus,
} from '@qwen-code/qwen-code-core';
import type { CommandContext } from './types.js';
import type { DoctorCheckResult } from '../types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: `/doctor` コマンドが実行する個々の診断チェックの実装。
// 各 check* 関数は DoctorCheckResult（category/name/status: 'pass'|'warn'|'fail'/message/detail。
// packages/cli/src/ui/types.ts で定義）を返し、runDoctorChecks() がまとめて実行する。
// 呼び出し元は packages/cli/src/ui/commands/doctorCommand.ts の診断 action。
// カテゴリ: System（Node/npm/OS）、Authentication、Configuration、MCP Servers、Tools、Git。
// 各チェックは問題を例外ではなく結果オブジェクト（warn/fail）で表すので、1 つの問題で診断全体が止まらない
// （外部コマンドを使うチェックは、try/catch や取得関数の 'unknown' 戻り値で失敗を結果に変換している）。

// 【補足】必要な Node.js のメジャーバージョン（AGENTS.md の要件 Node >=22 に対応）。
const MIN_NODE_MAJOR = 22;

// 【補足】process.version（例: "v22.3.0"）からメジャー番号を取り出して下限と比較する。
// `!` は非 null アサーション（split の結果の [0] は必ずあると TypeScript に伝える）。
function checkNodeVersion(): DoctorCheckResult {
  const version = process.version;
  const major = parseInt(version.replace(/^v/, '').split('.')[0]!, 10);
  if (isNaN(major) || major < MIN_NODE_MAJOR) {
    return {
      category: t('System'),
      name: t('Node.js version'),
      status: 'fail',
      message: version,
      detail: t('Node.js v{{min}}+ is required. Current: {{version}}', {
        min: String(MIN_NODE_MAJOR),
        version,
      }),
    };
  }
  return {
    category: t('System'),
    name: t('Node.js version'),
    status: 'pass',
    message: version,
  };
}

// 【補足】npm が無くても CLI 自体は動くので fail ではなく warn にする。
// getNpmVersion() は取得失敗時に 'unknown' を返す（packages/cli/src/ui/systemInfo.ts）。
async function checkNpmVersion(): Promise<DoctorCheckResult> {
  const version = await getNpmVersion();
  if (version === 'unknown') {
    return {
      category: t('System'),
      name: t('npm version'),
      status: 'warn',
      message: t('not found'),
      detail: t('npm is not available. Some features may not work.'),
    };
  }
  return {
    category: t('System'),
    name: t('npm version'),
    status: 'pass',
    message: version,
  };
}

function checkPlatform(): DoctorCheckResult {
  return {
    category: t('System'),
    name: t('Platform'),
    status: 'pass',
    message: `${process.platform}/${process.arch} (${os.release()})`,
  };
}

// 【補足】認証設定の診断。
// 1. 認証方式（authType）が未設定なら fail。
// 2. validateAuthMethod()（packages/cli/src/config/auth.ts）で方式ごとの必須設定（API キー等）を検証し、
//    エラー文字列が返れば fail。
// 3. 成功時は、プロバイダー名・ベース URL・モデル・API キー用環境変数の設定有無を detail に付ける。
//    API キーの値そのものは表示せず、環境変数が設定されているかどうかだけを示す（秘密情報の漏えい防止）。
function checkAuth(context: CommandContext): DoctorCheckResult {
  const config = context.services.config;
  const authType = config?.getAuthType();
  if (!authType) {
    return {
      category: t('Authentication'),
      name: t('API key'),
      status: 'fail',
      message: t('not configured'),
      detail: t('Run /auth to configure authentication.'),
    };
  }

  const error = validateAuthMethod(authType, config ?? undefined);
  if (error) {
    return {
      category: t('Authentication'),
      name: t('API key'),
      status: 'fail',
      message: t('invalid ({{authType}})', { authType }),
      detail: error,
    };
  }

  // Build enriched diagnostic information
  // 詳細な診断情報を組み立てる
  // 【補足】`typeof ... === 'function'` の確認は、テスト用モックなどでメソッドが無い Config にも耐えるため。
  const cgConfig =
    typeof config?.getContentGeneratorConfig === 'function'
      ? config.getContentGeneratorConfig()
      : undefined;
  const model = cgConfig?.model ?? config?.getModel();
  const baseUrl = cgConfig?.baseUrl;
  const envKey = cgConfig?.apiKeyEnvKey;

  const provider = findProviderByCredentials(baseUrl, envKey);

  const detailParts: string[] = [];
  if (provider) {
    detailParts.push(
      t('Provider: {{provider}}', { provider: t(provider.label) }),
    );
  }
  if (baseUrl) {
    detailParts.push(t('Base URL: {{baseUrl}}', { baseUrl }));
  }
  if (model) {
    detailParts.push(t('Model: {{model}}', { model }));
  }
  if (envKey) {
    const hasKey = !!process.env[envKey];
    detailParts.push(
      hasKey
        ? t('API key: configured ({{envKey}})', { envKey })
        : t('API key: {{envKey}} not set', { envKey }),
    );
  }

  return {
    category: t('Authentication'),
    name: t('API key'),
    status: 'pass',
    message: t('configured ({{authType}})', { authType }),
    detail: detailParts.length > 0 ? detailParts.join('\n') : undefined,
  };
}

// 【補足】LLM クライアント（packages/core/src/core/client.ts）が初期化済みかを確認する。
// 未初期化・例外は warn 扱い（起動直後などに一時的にあり得るため【推測】）。Config 自体が無ければ fail。
async function checkApiClient(
  context: CommandContext,
): Promise<DoctorCheckResult> {
  const config = context.services.config;
  if (!config) {
    return {
      category: t('Authentication'),
      name: t('API client'),
      status: 'fail',
      message: t('config not loaded'),
    };
  }

  try {
    const client = config.getLlmClient();
    if (client.isInitialized()) {
      return {
        category: t('Authentication'),
        name: t('API client'),
        status: 'pass',
        message: t('client initialized'),
      };
    }
    return {
      category: t('Authentication'),
      name: t('API client'),
      status: 'warn',
      message: t('client not initialized'),
      detail: t('The API client has not been initialized yet.'),
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      category: t('Authentication'),
      name: t('API client'),
      status: 'warn',
      message: t('error'),
      detail: errorMsg,
    };
  }
}

// 【補足】設定（settings.json 群）がロードされているかの確認。構文エラー等で読めない場合に fail。
function checkSettings(context: CommandContext): DoctorCheckResult {
  const settings = context.services.settings;
  if (!settings) {
    return {
      category: t('Configuration'),
      name: t('Settings'),
      status: 'fail',
      message: t('not loaded'),
      detail: t(
        'Settings could not be loaded. Check your settings files for syntax errors.',
      ),
    };
  }
  return {
    category: t('Configuration'),
    name: t('Settings'),
    status: 'pass',
    message: t('loaded'),
  };
}

function checkModel(context: CommandContext): DoctorCheckResult {
  const model = context.services.config?.getModel();
  if (!model) {
    return {
      category: t('Configuration'),
      name: t('Model'),
      status: 'fail',
      message: t('not configured'),
      detail: t('Run /model to select a model.'),
    };
  }
  return {
    category: t('Configuration'),
    name: t('Model'),
    status: 'pass',
    message: model,
  };
}

// 【補足】MCP（Model Context Protocol: 外部ツールサーバー）の接続状態をサーバーごとに 1 件ずつ返す。
// getMCPServerStatus() はコア側でグローバルに保持された接続状態を参照する。
function checkMcpServers(context: CommandContext): DoctorCheckResult[] {
  const config = context.services.config;
  const servers = config?.getMcpServers();
  if (!servers || Object.keys(servers).length === 0) {
    return [
      {
        category: t('MCP Servers'),
        name: t('MCP servers'),
        status: 'pass',
        message: t('none configured'),
      },
    ];
  }

  // In non-interactive mode MCP connections are never established, so querying
  // getMCPServerStatus would always return DISCONNECTED and produce false failures.
  // Report configured servers as unchecked instead.
  //
  // 日本語
  // 非対話モードでは MCP 接続が確立されないので、getMCPServerStatus を問い合わせると常に
  // DISCONNECTED が返り、誤った失敗になる。代わりに、設定済みのサーバーを「未確認」として報告する。
  // 【補足】条件は `!== 'interactive'` なので、非対話モードだけでなく ACP モードもこの分岐に入る。
  if (context.executionMode !== 'interactive') {
    return Object.keys(servers).map((name) => ({
      category: t('MCP Servers'),
      name,
      status: 'pass' as const,
      message: config?.isMcpServerDisabled(name)
        ? t('disabled')
        : t('configured (not checked in non-interactive mode)'),
    }));
  }

  return Object.keys(servers).map((name) => {
    // Skip disabled servers — report as informational pass
    // 無効化されたサーバーはチェックを省略し、情報として pass で報告する
    if (config?.isMcpServerDisabled(name)) {
      return {
        category: t('MCP Servers'),
        name,
        status: 'pass' as const,
        message: t('disabled'),
      };
    }

    const status = getMCPServerStatus(name);
    switch (status) {
      case MCPServerStatus.CONNECTED:
        return {
          category: t('MCP Servers'),
          name,
          status: 'pass' as const,
          message: t('connected'),
        };
      case MCPServerStatus.CONNECTING:
        return {
          category: t('MCP Servers'),
          name,
          status: 'warn' as const,
          message: t('connecting'),
          detail: t('Server is still starting up.'),
        };
      case MCPServerStatus.DISCONNECTED:
      default:
        return {
          category: t('MCP Servers'),
          name,
          status: 'fail' as const,
          message: t('disconnected'),
          detail: t(
            'Check that the server process is running and configuration is correct.',
          ),
        };
    }
  });
}

// 【補足】ツールレジストリ（モデルが呼べるツールの一覧）がロードされ、何件登録されているかを報告する。
function checkToolRegistry(context: CommandContext): DoctorCheckResult {
  const registry = context.services.config?.getToolRegistry();
  if (!registry) {
    return {
      category: t('Tools'),
      name: t('Tool registry'),
      status: 'fail',
      message: t('not loaded'),
    };
  }
  const count = registry.getAllTools().length;
  return {
    category: t('Tools'),
    name: t('Tool registry'),
    status: 'pass',
    message: t('{{count}} tools registered', { count: String(count) }),
  };
}

// 【補足】ripgrep（高速 grep。ファイル検索ツールが使う）が使えるか。設定で同梱版を使うか
// （getUseBuiltinRipgrep）を渡して canUseRipgrep()（packages/core）で確認する。無くても動くので warn。
async function checkRipgrep(
  context: CommandContext,
): Promise<DoctorCheckResult> {
  try {
    const useBuiltin = context.services.config?.getUseBuiltinRipgrep() ?? false;
    const result = await canUseRipgrep(useBuiltin);
    if (result) {
      return {
        category: t('Tools'),
        name: t('Ripgrep'),
        status: 'pass',
        message: t('available'),
      };
    }
    return {
      category: t('Tools'),
      name: t('Ripgrep'),
      status: 'warn',
      message: t('not available'),
      detail: t(
        'Install ripgrep for faster file search: https://github.com/BurntSushi/ripgrep',
      ),
    };
  } catch {
    return {
      category: t('Tools'),
      name: t('Ripgrep'),
      status: 'warn',
      message: t('check failed'),
    };
  }
}

async function checkGit(_context: CommandContext): Promise<DoctorCheckResult> {
  const version = await getGitVersion();
  if (version === 'unknown') {
    return {
      category: t('Git'),
      name: t('Git'),
      status: 'warn',
      message: t('not available'),
      detail: t('Git features will be limited.'),
    };
  }
  return {
    category: t('Git'),
    name: t('Git'),
    status: 'pass',
    message: version,
  };
}

/**
 * Run all doctor diagnostic checks.
 *
 * 日本語
 * すべての doctor 診断チェックを実行する。
 * 【補足】外部プロセスの起動や I/O を伴う非同期チェックは Promise.all で並行実行し、
 * 同期チェックとあわせてカテゴリ順に並べた配列を返す（表示順はこの配列順）。
 */
export async function runDoctorChecks(
  context: CommandContext,
): Promise<DoctorCheckResult[]> {
  // Run async checks in parallel
  // 非同期のチェックを並行実行する
  const [npmResult, ripgrepResult, apiClientResult, gitResult] =
    await Promise.all([
      checkNpmVersion(),
      checkRipgrep(context),
      checkApiClient(context),
      checkGit(context),
    ]);

  return [
    // System （システムのチェック）
    checkNodeVersion(),
    npmResult,
    checkPlatform(),
    // Authentication （認証のチェック）
    checkAuth(context),
    apiClientResult,
    // Configuration （設定のチェック）
    checkSettings(context),
    checkModel(context),
    // MCP Servers （MCP サーバーのチェック）
    ...checkMcpServers(context),
    // Tools （ツールのチェック）
    checkToolRegistry(context),
    ripgrepResult,
    // Git （Git のチェック）
    gitResult,
  ];
}

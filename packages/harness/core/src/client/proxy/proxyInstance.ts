/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロセス全体で共有する HTTP プロキシ設定 ProxyInstance。
// 起動時に CLI 引数 `--proxy`・ユーザー設定（settings.json の advanced.useProxyFromEnvironment）・
// 環境変数（HTTPS_PROXY 等）の順でプロキシ URL を決め、宛先ごとに NO_PROXY による迂回判定を提供する。
// 生成元: packages/harness/cli/src/framework/*AppFramework.ts（sdkAppFramework.ts、commandAppFramework.ts など）。
// 利用側: pipeline/valve/proxyValve.ts の ProxyValve（resolve() と bypass() を呼ぶ）。
import type { SettingsService } from '@qwen-code/resource';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import {
  resolveProxyFromEnvironment,
  shouldBypassProxy,
} from '../../utils/fetch.js';
import { normalizeProxyUrl } from '../../utils/proxy.js';
import { runLogger } from '../../utils/runLogger.js';

export interface CreateProxyInstanceOptions {
  /** Process-level settings source, read synchronously at construction. （プロセスレベルの設定ソース。コンストラクター内で同期的に読む。） */
  readonly settingsService: SettingsService;
}

/**
 * Process-level proxy: resolves the proxy URL once at construction and
 * evaluates per-origin bypass policy.
 *
 * Resolution order at construction: `--proxy` argv, then the settings gate
 * (`advanced.useProxyFromEnvironment`) deciding whether environment discovery
 * is allowed, then the proxy environment variables.
 *
 * 日本語
 * プロセスレベルのプロキシ: 生成時に 1 回だけプロキシ URL を解決し、origin ごとの迂回（bypass）方針を評価する。
 *
 * 生成時の解決順序: まず argv の `--proxy`、次に環境変数からの検出を許すかを決める設定ゲート
 * （`advanced.useProxyFromEnvironment`）、最後にプロキシ用の環境変数。
 */
export class ProxyInstance {
  private readonly settingsService: SettingsService;
  /** Mutable so process-level surfaces can replace it via `set`. （プロセスレベルの操作面が `set` で差し替えられるよう可変にしている。） */
  private proxyUrl: string | undefined;

  constructor(options: CreateProxyInstanceOptions) {
    this.settingsService = options.settingsService;
    this.proxyUrl = this.resolveInitialProxy();
  }

  /** Returns the resolved proxy URL, or undefined for direct egress. （解決済みのプロキシ URL を返す。undefined は直接外部へ出ること（プロキシなし）を意味する。） */
  resolve(): string | undefined {
    return this.proxyUrl;
  }

  /** Whether this origin must bypass the resolved proxy. （この origin が解決済みプロキシを迂回すべきか。判定は utils/fetch.ts の shouldBypassProxy()（NO_PROXY 環境変数）に委ねる。） */
  bypass(origin: string): boolean {
    return shouldBypassProxy(new URL(origin));
  }

  /**
   * Replaces the resolved proxy at runtime; `undefined` means direct egress.
   * Used by process-level settings surfaces (daemon setproxy, SDK handshake).
   *
   * 日本語
   * 実行時に解決済みプロキシを差し替える。`undefined` は直接送信を意味する。
   * プロセスレベルの設定面（デーモンの setproxy、SDK のハンドシェイク）から使われる。
   */
  set(proxy: string | undefined): void {
    this.proxyUrl = proxy === undefined ? undefined : normalizeProxyUrl(proxy);
  }

  // 【補足】優先順位: argv 指定 → （設定で無効化されていなければ）環境変数 → なし。設定ゲートは argv 指定には効かない。
  private resolveInitialProxy(): string | undefined {
    const argvProxy = this.parseProxyFromArgv();
    if (argvProxy !== undefined) return normalizeProxyUrl(argvProxy);
    if (!this.isEnvironmentDiscoveryEnabled()) return undefined;
    return resolveProxyFromEnvironment()?.proxy;
  }

  /** `settings.advanced.useProxyFromEnvironment`, enabled unless set to false. （`settings.advanced.useProxyFromEnvironment` を読む。明示的に false の場合以外は有効。） */
  private isEnvironmentDiscoveryEnabled(): boolean {
    const text = this.readUserSettingsText();
    if (text === undefined) return true;
    // 【補足】settings.json はコメントや末尾カンマを許す JSONC 形式なので jsonc-parser で読む。先頭の BOM（\uFEFF）は除去する。
    // 読めない・壊れている・形が想定外の場合はすべて「有効（true）」に倒す（安全側ではなく従来動作側の既定）。
    const errors: ParseError[] = [];
    const parsed: unknown = parseJsonc(text.replace(/^\uFEFF/, ''), errors, {
      allowTrailingComma: true,
    });
    if (errors.length > 0 || typeof parsed !== 'object' || parsed === null) {
      return true;
    }
    const advanced = (parsed as Record<string, unknown>)['advanced'];
    if (typeof advanced !== 'object' || advanced === null) return true;
    return (
      (advanced as Record<string, unknown>)['useProxyFromEnvironment'] !== false
    );
  }

  // 【補足】ユーザー設定ファイルの生テキストを読む。読み取り失敗は警告ログ（エラー種別のみ）にとどめて undefined を返す。
  private readUserSettingsText(): string | undefined {
    try {
      return this.settingsService.peekUserSettingsSource()?.read();
    } catch (error) {
      runLogger.warn(
        '[proxy] failed to read user settings; assuming environment discovery is enabled',
        { error_type: error instanceof Error ? error.name : typeof error },
      );
      return undefined;
    }
  }

  /** Reads `--proxy <url>` and `--proxy=<url>` until the argv separator. （argv の区切り `--` に達するまで、`--proxy <url>` と `--proxy=<url>` の形式を読む。空文字なら undefined。） */
  private parseProxyFromArgv(
    argv: readonly string[] = process.argv,
  ): string | undefined {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--') break;
      if (arg === '--proxy') return argv[i + 1] || undefined;
      if (arg.startsWith('--proxy=')) {
        return arg.slice('--proxy='.length) || undefined;
      }
    }
    return undefined;
  }
}

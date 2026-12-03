/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookDefinition, HookEventName } from '../hooks/types.js';
import type { MCPServerConfig } from '../config/config.js';
import type {
  PluginManifest,
  PluginAuthor,
  CommandMetadata,
  PluginScope,
  PluginSource,
  MarketplaceSource,
} from './schemas.js';

// 【補足】このファイルの役割: プラグインシステムの中心となる型定義。
//   - LoadedPlugin: ロード・検証済みのプラグイン 1 件（コマンド/エージェント/スキル/フック/MCP 等の所在）
//   - PluginError: ロードやインストールで起き得るエラーの判別可能ユニオン
//   - getPluginErrorMessage / getPluginErrorHint: エラーを UI 表示用の文字列に変換
// pluginLoader.ts が LoadedPlugin を生成し、management/*（プラグイン管理）や CLI の UI、
// コマンド/スキル/エージェント/フック/MCP の各ローダーが参照する。

// Re-export schema-derived types for convenience
// 利便性のため、スキーマ（schemas.ts）から導出した型を再エクスポートする
// 【補足】`export type { ... }` は型だけの再エクスポート。実行時の JavaScript には何も出力されない。
export type {
  PluginManifest,
  PluginAuthor,
  CommandMetadata,
  PluginScope,
  PluginSource,
  MarketplaceSource,
};

/**
 * Hooks configuration for a plugin.
 * Maps hook event names to arrays of hook definitions.
 * （プラグインのフック設定。フックのイベント名をフック定義の配列に対応付ける）
 * 【補足】`[K in HookEventName]?:` はマップ型（mapped type）。HookEventName ユニオンの各値をキーとする
 * 省略可能プロパティを一括で定義する。例: { PreToolUse?: HookDefinition[]; Stop?: HookDefinition[]; ... }
 */
export type PluginHooksConfig = {
  [K in HookEventName]?: HookDefinition[];
};

/**
 * A fully loaded and resolved plugin.
 *
 * Created by PluginLoader after reading and validating plugin.json,
 * discovering convention directories (commands/, agents/, skills/, etc.),
 * and merging manifest-declared paths.
 *
 * 日本語
 * 完全にロード・解決済みのプラグイン。
 *
 * PluginLoader が plugin.json を読み込んで検証し、慣例ディレクトリ（commands/、agents/、skills/ など）を
 * 探索し、マニフェストで宣言されたパスとマージした後に作られる。
 * 【補足】*Path は慣例ディレクトリ（存在する場合のみ）、*Paths はマニフェストで追加宣言されたパス。
 * 各機能のローダー（スラッシュコマンド、サブエージェント、スキル等）は両方を読む。
 */
export interface LoadedPlugin {
  /** Plugin name (from manifest or marketplace entry) （プラグイン名。マニフェストかマーケットプレイスのエントリ由来） */
  name: string;

  /** Human-readable display name for UI surfaces. （UI 表示用の人が読みやすい名前） */
  displayName?: string;

  /** Parsed and validated plugin manifest （解析・検証済みのプラグインマニフェスト） */
  manifest: PluginManifest;

  /** Absolute path to the plugin root directory （プラグインのルートディレクトリの絶対パス） */
  path: string;

  /** Host-supplied file provenance; Core does not infer host storage policy. （ホスト（組み込み先の製品）が提供するファイルの出所情報。Core はホストの保存方針を推測しない） */
  readonly resourceOrigin?: {
    readonly root: string;
    readonly base: string;
    readonly isFile: boolean;
  };

  /**
   * Where this plugin was loaded from.
   * - For marketplace plugins: "marketplace-name"
   * - For local plugins: "local"
   * - For flag plugins (--plugin-dir): "flag"
   * - For built-in plugins: "builtin"
   *
   * 日本語
   * このプラグインの読み込み元。
   * - マーケットプレイスのプラグイン: "マーケットプレイス名"
   * - ローカルプラグイン: "local"
   * - フラグ（--plugin-dir）で指定したプラグイン: "flag"
   * - 組み込みプラグイン: "builtin"
   */
  source: string;

  /**
   * Repository / marketplace identifier.
   * Usually same as source for marketplace plugins.
   * （リポジトリ / マーケットプレイスの識別子。マーケットプレイスのプラグインでは通常 source と同じ）
   */
  repository: string;

  /** Whether this plugin is enabled （このプラグインが有効か） */
  enabled?: boolean;

  /** True for built-in plugins that ship with the CLI （CLI に同梱される組み込みプラグインなら true） */
  isBuiltin?: boolean;

  /** Git commit SHA for version pinning （バージョン固定のための git コミット SHA） */
  sha?: string;

  // --- Discovered component paths ---
  // --- 探索で見つかった構成要素のパス ---

  /** Path to conventional commands/ directory (if exists) （慣例の commands/ ディレクトリのパス。存在する場合） */
  commandsPath?: string;

  /** Additional command paths declared in manifest （マニフェストで追加宣言されたコマンドのパス） */
  commandsPaths?: string[];

  /** Metadata for named commands from object-mapping format （オブジェクト形式（コマンド名→設定）で宣言された名前付きコマンドのメタデータ） */
  commandsMetadata?: Record<string, CommandMetadata>;

  /** Path to conventional agents/ directory (if exists) （慣例の agents/ ディレクトリのパス。存在する場合） */
  agentsPath?: string;

  /** Additional agent paths declared in manifest （マニフェストで追加宣言されたエージェントのパス） */
  agentsPaths?: string[];

  /** Path to conventional skills/ directory (if exists) （慣例の skills/ ディレクトリのパス。存在する場合） */
  skillsPath?: string;

  /** Additional skill paths declared in manifest （マニフェストで追加宣言されたスキルのパス） */
  skillsPaths?: string[];

  /** Path to conventional output-styles/ directory (if exists) （慣例の output-styles/ ディレクトリのパス。存在する場合） */
  outputStylesPath?: string;

  /** Additional output style paths declared in manifest （マニフェストで追加宣言された出力スタイルのパス） */
  outputStylesPaths?: string[];

  /** Path to conventional workflows/ directory (if exists) （慣例の workflows/ ディレクトリのパス。存在する場合） */
  workflowsPath?: string;

  /** Additional workflow paths declared in manifest （マニフェストで追加宣言されたワークフローのパス） */
  workflowsPaths?: string[];

  /**
   * Path to conventional bin/ directory (if exists). Executables here are
   * added to the Bash tool's PATH while the plugin is enabled, so they can
   * be invoked as bare commands.
   * （慣例の bin/ ディレクトリのパス（存在する場合）。プラグインが有効な間、ここにある実行ファイルは
   * Bash ツールの PATH に追加されるので、コマンド名だけで呼び出せる）
   */
  binPath?: string;

  // --- Resolved component configurations ---
  // --- 解決済みの構成要素の設定 ---

  /** Merged hooks configuration from hooks/hooks.json and manifest declarations （hooks/hooks.json とマニフェストの宣言をマージしたフック設定） */
  hooksConfig?: PluginHooksConfig;

  /** MCP servers from .mcp.json and manifest declarations （.mcp.json とマニフェストの宣言から得た MCP サーバー設定） */
  mcpServers?: Record<string, MCPServerConfig>;

  /** Plugin settings to merge when enabled （有効時に設定へマージされるプラグイン設定） */
  settings?: Record<string, unknown>;

  /** Non-fatal errors encountered during loading (e.g. manifest paths not found) （ロード中に発生した致命的でないエラー。例: マニフェストに書かれたパスが見つからない） */
  warnings?: PluginError[];
}

/**
 * Plugin component types for error reporting and discovery.
 * （エラー報告や探索で使う、プラグインの構成要素の種類）
 */
export type PluginComponent =
  | 'commands'
  | 'agents'
  | 'skills'
  | 'hooks'
  | 'mcp-servers'
  | 'output-styles'
  | 'workflows';

/**
 * Discriminated union of plugin error types.
 * Each error type has specific contextual data for debugging and user guidance.
 *
 * 日本語
 * プラグインエラーの種類を表す判別可能ユニオン（discriminated union）。
 * エラーの種類ごとに、デバッグやユーザーへの案内に使う固有の文脈データを持つ。
 * 【補足】Java なら共通基底クラス + サブクラス群で表すところを、`type` 文字列で区別するオブジェクト型の
 * ユニオンで表している。`switch (error.type)` の各 case 内では、その種類のプロパティに型安全にアクセスできる。
 * source はどの読み込み元（マーケットプレイス名 / 'flag' 等）で起きたかを示す。
 */
export type PluginError =
  | {
      type: 'path-not-found';
      source: string;
      plugin?: string;
      path: string;
      component: PluginComponent;
    }
  | {
      type: 'git-auth-failed';
      source: string;
      plugin?: string;
      gitUrl: string;
      authType: 'ssh' | 'https';
    }
  | {
      type: 'git-timeout';
      source: string;
      plugin?: string;
      gitUrl: string;
      operation: 'clone' | 'pull';
    }
  | {
      type: 'network-error';
      source: string;
      plugin?: string;
      url: string;
      details?: string;
    }
  | {
      type: 'manifest-parse-error';
      source: string;
      plugin?: string;
      manifestPath: string;
      parseError: string;
    }
  | {
      type: 'manifest-validation-error';
      source: string;
      plugin?: string;
      manifestPath: string;
      validationErrors: string[];
    }
  | {
      type: 'plugin-not-found';
      source: string;
      pluginId: string;
      marketplace: string;
    }
  | {
      type: 'marketplace-not-found';
      source: string;
      marketplace: string;
      availableMarketplaces: string[];
    }
  | {
      type: 'marketplace-load-failed';
      source: string;
      marketplace: string;
      reason: string;
    }
  | {
      type: 'mcp-config-invalid';
      source: string;
      plugin: string;
      serverName: string;
      validationError: string;
    }
  | {
      type: 'mcp-server-suppressed-duplicate';
      source: string;
      plugin: string;
      serverName: string;
      duplicateOf: string;
    }
  | {
      type: 'hook-load-failed';
      source: string;
      plugin: string;
      hookPath: string;
      reason: string;
    }
  | {
      type: 'component-load-failed';
      source: string;
      plugin: string;
      component: PluginComponent;
      path: string;
      reason: string;
    }
  | {
      type: 'marketplace-blocked-by-policy';
      source: string;
      plugin?: string;
      marketplace: string;
      blockedByBlocklist?: boolean;
      allowedSources: string[];
    }
  | {
      type: 'dependency-unsatisfied';
      source: string;
      plugin: string;
      dependency: string;
      reason: 'not-enabled' | 'not-found';
    }
  | {
      type: 'plugin-cache-miss';
      source: string;
      plugin: string;
      installPath: string;
    }
  | {
      type: 'generic-error';
      source: string;
      plugin?: string;
      /** Canonical identity used to group errors with their plugin. （エラーをプラグインごとにまとめるための正式な ID） */
      pluginId?: string;
      error: string;
      /** Recovery guidance supplied by the error producer. （エラーの発生元が提供する復旧のための案内） */
      hint?: string;
    };

/**
 * Result of loading plugins from all sources.
 * （すべての読み込み元からプラグインをロードした結果）
 */
export interface PluginLoadResult {
  enabled: LoadedPlugin[];
  disabled: LoadedPlugin[];
  errors: PluginError[];
}

/**
 * Events emitted during plugin loading and unloading.
 * （プラグインのロード・アンロード中に発行されるイベント）
 * 【補足】イベント名 → リスナーに渡される引数のタプル型、という EventEmitter 用の型マップ【推測】。
 */
export interface PluginEvents {
  pluginsStarting: PluginProgressEvent[];
  pluginsStopping: PluginProgressEvent[];
}

export interface PluginProgressEvent {
  total: number;
  completed: number;
}

/**
 * Helper function to get a display message from any PluginError.
 * （任意の PluginError から表示用メッセージを得るヘルパー関数）
 * 【補足】default 節の `const _exhaustive: never = error;` は網羅性チェック。PluginError に新しい種類を
 * 追加して case を書き忘れると、ここでコンパイルエラーになる（Java の sealed + switch パターンの網羅性検査に相当）。
 */
export function getPluginErrorMessage(error: PluginError): string {
  switch (error.type) {
    case 'generic-error':
      return error.error;
    case 'path-not-found':
      return `Path not found: ${error.path} (${error.component})`;
    case 'git-auth-failed':
      return `Git authentication failed (${error.authType}): ${error.gitUrl}`;
    case 'git-timeout':
      return `Git ${error.operation} timeout: ${error.gitUrl}`;
    case 'network-error':
      return `Network error: ${error.url}${error.details ? ` - ${error.details}` : ''}`;
    case 'manifest-parse-error':
      return `Manifest parse error at ${error.manifestPath}: ${error.parseError}`;
    case 'manifest-validation-error':
      return `Manifest validation failed: ${error.validationErrors.join(', ')}`;
    case 'plugin-not-found':
      return `Plugin ${error.pluginId} not found in marketplace ${error.marketplace}`;
    case 'marketplace-not-found':
      return `Marketplace ${error.marketplace} not found`;
    case 'marketplace-load-failed':
      return `Marketplace ${error.marketplace} failed to load: ${error.reason}`;
    case 'mcp-config-invalid':
      return `MCP server ${error.serverName} invalid: ${error.validationError}`;
    case 'mcp-server-suppressed-duplicate': {
      const dup = error.duplicateOf.startsWith('plugin:')
        ? `server provided by plugin "${error.duplicateOf.split(':')[1] ?? '?'}"`
        : `already-configured "${error.duplicateOf}"`;
      return `MCP server "${error.serverName}" skipped - same command/URL as ${dup}`;
    }
    case 'hook-load-failed':
      return `Hook load failed: ${error.reason}`;
    case 'component-load-failed':
      return `${error.component} load failed from ${error.path}: ${error.reason}`;
    case 'marketplace-blocked-by-policy':
      if (error.blockedByBlocklist) {
        return `Marketplace '${error.marketplace}' is blocked by marketplace policy`;
      }
      return `Marketplace '${error.marketplace}' is not in the allowed marketplace list`;
    case 'dependency-unsatisfied': {
      const hint =
        error.reason === 'not-enabled'
          ? 'disabled - enable it or remove the dependency'
          : 'not found in any configured marketplace';
      return `Dependency "${error.dependency}" is ${hint}`;
    }
    case 'plugin-cache-miss':
      return `Plugin "${error.plugin}" not cached at ${error.installPath} - run /plugins to refresh`;
    default: {
      const _exhaustive: never = error;
      return `Unknown plugin error: ${(_exhaustive as PluginError).type}`;
    }
  }
}

/**
 * Returns shared recovery guidance or the hint supplied by an error producer.
 * （共通の復旧案内、またはエラー発生元が提供したヒントを返す。案内が無ければ null）
 */
export function getPluginErrorHint(error: PluginError): string | null {
  switch (error.type) {
    case 'manifest-parse-error':
    case 'manifest-validation-error':
      return 'Fix the manifest, or delete it to fall back to convention-based loading (folder name becomes the plugin name).';
    case 'generic-error':
      return error.hint ?? null;
    default:
      return null;
  }
}

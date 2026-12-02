/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoadedSettings, LoadedSettingsHost } from './loadedSettings.js';
import type { Settings, MergedSettings } from './settingsSchema.js';
import type { CommentJsonPath } from './commentJson.js';
import type { ZodType } from 'zod';

/** Command-facing values; the supplied product schema validates known fields. */
// コマンドに公開する値。既知のフィールドは指定された製品スキーマで検証する。
export interface SettingsValues {
  [key: string]: unknown;
  security?: { [key: string]: unknown; folderTrust?: { enabled?: boolean } };
  permissions?: {
    [key: string]: unknown;
    trustDirectories?: string[];
    additionalDirectories?: string[];
  };
  mcpServers?: Record<string, Record<string, unknown>>;
  mcp?: {
    [key: string]: unknown;
    allowed?: string[];
    excluded?: string[];
    enableAllProjectMcpServers?: boolean;
    enabledProjectMcpServers?: string[];
    disabledProjectMcpServers?: string[];
  };
  skills?: {
    [key: string]: unknown;
    enabled?: boolean;
    loadFromAgentsDirectory?: boolean;
    disabled?: string[];
    disableShellExecution?: boolean;
  };
  enabledPlugins?: Record<string, boolean>;
  extraKnownMarketplaces?: Record<
    string,
    { source: string; type: string; ref?: string }
  >;
  strictKnownMarketplaces?: boolean;
  blockedMarketplaces?: string[];
  skillOverrides?: Record<string, string>;
}

export type SettingsSource = 'user' | 'project' | 'local';

export interface InitializeSettingsOptions {
  userConfigDir: string;
  /** Explicit host-bound file, including nonstandard filenames. */
  // ホストが明示的に関連付けたファイル。標準以外のファイル名も含む。
  userSettingsPath?: string;
  /** Project-relative config directory; defaults to .qwen. */
  // プロジェクトからの相対設定ディレクトリ。既定は .qwen。
  projectConfigDirName?: string;
  /** 企业托管策略文件；只读，不参与普通设置合并。 */
  policySettingsPath?: string;
}

export interface SettingsRuntimeContext {
  /** Effective host home directory; defaults to the OS home. */
  // ホストが実際に使うホームディレクトリ。既定は OS のホーム。
  homeDir?: string;
  onWriteError?: (operation: 'save' | 'update', error: unknown) => void;
  onSettingsChanged?: () => void;
  /** Called only after a transaction changes a file on disk. */
  // トランザクションがディスク上のファイルを変更した場合に限って呼び出す。
  onSettingsPersisted?: () => void;
  headless?: boolean | (() => boolean);
  /** Product compatibility rules and effects; file loading stays in the service. */
  // 製品の互換性規則と副作用。ファイルの読み込みはサービスが担当する。
  hideUntrustedProject?: boolean;
  /** Sessions retain file-source TTL; command reads request fresh project text. */
  // セッションはファイル読み込み元の TTL を使い、コマンドはプロジェクトの最新のファイル内容を要求する。
  refreshProjectSources?: boolean;
  /** Session trust is adopted explicitly; command projections recompute it. */
  // セッションは信頼状態を明示的に採用し、コマンド用のビューでは信頼状態を再計算する。
  recomputeTrust?: boolean;
  resolveTrust?: (settings: Settings, projectPath: string, headless: boolean) => boolean;
  mergeSettings?: LoadedSettingsHost['merge'];
  normalizeDisplaySettings?: (settings: Settings) => void;
  loadEnvironment?: (
    settings: MergedSettings,
    projectPath: string,
    /** Only explicit non-interactive reads override the host env trust policy. */
    // ホストの環境変数に関する信頼方針を上書きするのは、明示的に非対話で読み込む場合だけ。
    trustedOverride?: boolean,
  ) => void;
  onResolved?: (settings: LoadedSettings) => void;
  /** Preserve the host's fatal-configuration error classification. */
  // 致命的な設定エラーかどうかのホストの分類を維持する。
  createFatalError?: (message: string) => Error;
  onWarning?: LoadedSettingsHost['onWarning'];
  onError?: LoadedSettingsHost['onError'];
  onInfrastructureError?: LoadedSettingsHost['onInfrastructureError'];
  /** .env is applied only when an environment object is provided. */
  // 環境オブジェクトが渡された場合だけ .env を適用する。
  environment?: NodeJS.ProcessEnv;
}

export interface ResolveSettingsOptions {
  /** Per-read execution mode; omitted reads retain the host default. */
  // 読み込みごとの実行モード。省略時はホストの既定値を使う。
  headless?: boolean;
  /** Project root, not its configuration directory. */
  // プロジェクトのルート。設定ディレクトリとは異なる。
  projectPath: string;
  /** Defaults to all sources; [] excludes all file layers. */
  // 既定はすべての読み込み元。[] でディスク上の全設定層を除外する。
  sources?: readonly SettingsSource[];
  /** Parsed overrides or an explicit file path (relative to projectPath). */
  // 解析済みの上書き設定、または projectPath からの相対指定もできる明示的なファイルパス。
  flagSettings?: SettingsValues | string;
}

export interface SettingsFile {
  path: string;
  settings: SettingsValues;
  /** Normalized file values before validation recovery and environment expansion. */
  // 検証による回復や環境変数の展開を行う前の、正規化済みのファイル値。
  originalSettings: SettingsValues;
  rawJson?: string;
  /** Disabled sources must not become writable when adopted by a session. */
  // 無効化した読み込み元は、セッションで採用しても書き込み可能にしない。
  readOnly?: boolean;
  loadRejected?: boolean;
}

export interface SettingsError {
  path: string;
  message: string;
  severity: 'warning';
}

export type SettingsScope = SettingsSource | Capitalize<SettingsSource>;
export interface SettingsMutationEditor {
  get(path: CommentJsonPath): unknown;
  set(path: CommentJsonPath, value: unknown): boolean;
  delete(path: CommentJsonPath): boolean;
  update(
    path: CommentJsonPath,
    updater: (current: unknown) => unknown,
  ): boolean;
}

/** Product schema data, shared with the existing CLI schema during migration. */
// 製品のスキーマデータ。移行中は既存の CLI スキーマと共有する。
export interface SettingsDefinition {
  validation: ZodType;
  schema: Record<string, SettingsFieldDefinition>;
}
export interface SettingsFieldDefinition {
  default?: unknown;
  properties?: Record<string, SettingsFieldDefinition>;
  mergeStrategy?: 'replace' | 'concat' | 'union' | 'shallow_merge';
  additionalProperties?: {
    type?: string;
    ref?: string;
    mergeStrategy?: 'replace' | 'concat' | 'union' | 'shallow_merge';
  };
}

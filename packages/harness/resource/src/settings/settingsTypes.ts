/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Settings サービス（settingsService.ts の SettingsService）と
// その利用者（packages/cli の createCliSettingsService など）の間でやり取りする「型だけ」を定義する。
// - SettingsValues: settings.json を読み込んだ生の値（コマンドから参照する形）
// - InitializeSettingsOptions / SettingsRuntimeContext: サービス初期化時の引数とホスト（CLI）からのコールバック群
// - ResolveSettingsOptions: resolve() 1 回分の読み込み条件（どの層を読むか、フラグ上書きなど）
// - SettingsFile / SettingsError: 1 ファイル（1 層）分の読み込み結果と警告
// - SettingsDefinition: 製品側（CLI）が注入する Zod スキーマとフィールド定義
// 実行コードは含まず、`import type` だけなので JS 出力時には消える（Java のインターフェース専用ファイルに近い）。
import type { LoadedSettings, LoadedSettingsHost } from './loadedSettings.js';
import type { Settings, MergedSettings } from './settingsSchema.js';
import type { CommentJsonPath } from './commentJson.js';
import type { ZodType } from 'zod';

/** Command-facing values; the supplied product schema validates known fields. */
// コマンドに公開する値。既知のフィールドは指定された製品スキーマで検証する。
// 【補足】`[key: string]: unknown` はインデックスシグネチャ（Java の Map<String, Object> に近い）で、
// 未知のキーも保持できる。その上で security / permissions / mcp など頻繁に参照するキーだけ
// 型を付けている（`?` はオプショナル = 省略可能プロパティ）。スキーマ検証はこの型ではなく
// SettingsDefinition.validation（Zod）が実行時に行う。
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

// 【補足】設定の読み込み元（層）。文字列リテラルのユニオン型で、Java の enum に相当する。
// user = ~/.qwen/settings.json、project = <プロジェクト>/.qwen/settings.json、
// local = <プロジェクト>/.qwen/settings.local.json。後の層ほど優先して上書きされる
// （マージ順: スキーマ既定値 < user < 信頼済み project < 信頼済み local < flag）。
export type SettingsSource = 'user' | 'project' | 'local';

// 【補足】SettingsService.initialize() の引数。ユーザー設定ディレクトリなど、
// プロセス中に一度だけ決めて以後変えない値を渡す（同じディレクトリでの再初期化は再読み込みせず、
// 別ディレクトリへの切り替えはエラーになる）。
export interface InitializeSettingsOptions {
  userConfigDir: string;
  /** Explicit host-bound file, including nonstandard filenames. */
  // ホストが明示的に関連付けたファイル。標準以外のファイル名も含む。
  userSettingsPath?: string;
  /** Project-relative config directory; defaults to .qwen. */
  // プロジェクトからの相対設定ディレクトリ。既定は .qwen。
  projectConfigDirName?: string;
  /** 企业托管策略文件；只读，不参与普通设置合并。 */
  // 企業が管理するポリシー（managed policy）設定ファイル。読み取り専用で、通常の設定マージには参加しない。
  policySettingsPath?: string;
}

// 【補足】SettingsService のコンストラクタ第 2 引数（または configureDefaults）で渡す実行時コンテキスト。
// ホスト（CLI）固有の振る舞いをコールバックで注入し、Resource パッケージが CLI/Core に
// 逆依存しないようにするための仕組み（依存性の注入、Java の Strategy パターンに近い）。
// on〜 はイベント通知用コールバック、resolve〜/merge〜/load〜 は処理そのものの差し替え口。
export interface SettingsRuntimeContext {
  /** Effective host home directory; defaults to the OS home. */
  // ホストが実際に使うホームディレクトリ。既定は OS のホーム。
  homeDir?: string;
  onWriteError?: (operation: 'save' | 'update', error: unknown) => void;
  onSettingsChanged?: () => void;
  /** Called only after a transaction changes a file on disk. */
  // トランザクションがディスク上のファイルを変更した場合に限って呼び出す。
  onSettingsPersisted?: () => void;
  // 【補足】非対話（headless）モードかどうか。値か、現在のモードを返す関数のどちらでもよい
  // （起動後にモードが確定するケースに対応するため関数も許す）。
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
  // 【補足】プロジェクトを信頼（trust）するかを判定する関数。信頼しないと project/local 層は
  // マージされない（プロジェクト自身の設定で自分を信頼させることはできない）。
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

// 【補足】SettingsService.resolve() の引数。resolve() は呼び出しごとに独立した LoadedSettings を返す。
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

// 【補足】1 つの設定層（1 ファイル）の読み込み結果。settings は検証・環境変数展開後の値、
// originalSettings は展開前の値（書き戻し時にディスクの形を壊さないために保持する）。
// loadRejected は検証失敗でファイル全体を捨てた（settings を {} にした）ことを示す。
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

// 【補足】読み込み時の問題。現状 severity は 'warning' のみで、処理は止めずに利用者へ表示するだけ。
export interface SettingsError {
  path: string;
  message: string;
  severity: 'warning';
}

// 【補足】Capitalize<T> は TypeScript 組み込みの型変換で、'user' → 'User' のように先頭を大文字化する。
// 旧 CLI の 'User' | 'Project' | 'Local' 表記との互換のため両方を受け付ける。
export type SettingsScope = SettingsSource | Capitalize<SettingsSource>;
// 【補足】設定ファイルを書き換えるためのエディタ。CommentJsonPath（キーや添字の配列）で位置を指定し、
// コメント付き JSON（JSONC）のコメントを保ったまま get/set/delete/update する。戻り値 boolean は変更の有無。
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
// 【補足】validation は Zod（実行時スキーマ検証ライブラリ）のスキーマで、safeParse() で検証に使う。
// schema はフィールドごとの既定値とマージ戦略の定義（settingsSchema.ts で集中管理）。
export interface SettingsDefinition {
  validation: ZodType;
  schema: Record<string, SettingsFieldDefinition>;
}
// 【補足】1 フィールドの定義。mergeStrategy は複数層をマージするときの方法:
// replace = 上位層で丸ごと置換 / concat = 配列を連結 / union = 重複を除いて和集合 /
// shallow_merge = オブジェクトを 1 階層だけマージ。additionalProperties は任意キーを持つ
// マップ型フィールド（例: mcpServers）の値の定義。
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

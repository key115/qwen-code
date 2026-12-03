/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared brand constants with Qwen Code defaults.
 * Release builds inline product values; unbundled code reads launch environment.
 *
 * 日本語
 * Qwen Code を既定値とする、共有のブランド定数群。
 * リリースビルドでは製品ごとの値がインライン展開され、バンドルしていないコードは起動時の環境変数を読む。
 *
 * 【補足】このファイルの役割: 製品名・CLI 名・設定ディレクトリ名・環境変数名の接頭辞など、「ブランド」に依存する
 * 文字列を 1 か所に集約する。同じソースから Qwen Code 以外の製品（例: Qoder）をビルドできるよう、
 * 各値は `process.env['BRAND_...'] || 既定値` の形になっている（`||` なので空文字列も既定値扱い）。
 * 値はモジュール読み込み時に 1 度だけ評価される定数。リポジトリ全体から広く import される
 * （例: config-service/env-config-service.ts の BRAND_FIXED_ENV_PREFIX、services/autoDream/config.ts の
 * getAutoMemoryHeadlessDreamEnvOverride など）。
 * 接頭辞は 3 種類ある:
 * - BRAND_ENV_PREFIX（E()）: 製品ごとに変わる環境変数名
 * - BRAND_FIXED_ENV_PREFIX（Q()）: 製品（サイト）によらず固定の環境変数名（フック・プラグイン等の外部プロトコル用）
 * - BRAND_LEGACY_ENV_PREFIX: ブランド中立化以前に出荷済みの外部契約用
 */

// Identity
// 製品の識別情報（名前・CLI 名など）

/** Qwen Code display name, used in copy and titles. （Qwen Code の表示名。文言やタイトルで使う） */
export const BRAND_NAME = process.env['BRAND_NAME'] || 'Qwen Code';

/** CLI name shown in headers, help text, and dialog titles. （ヘッダー、ヘルプテキスト、ダイアログタイトルに表示される CLI 名） */
export const BRAND_CLI_NAME = process.env['BRAND_CLI_NAME'] || BRAND_NAME;

/** Lowercase slug, for file paths, tmp directories, package names （小文字のスラッグ。ファイルパス、一時ディレクトリ、パッケージ名に使う） */
export const BRAND_CLI_SLUG = process.env['BRAND_CLI_SLUG'] || 'qwen-code';

/** Slug used for temporary paths. （一時パスに使うスラッグ） */
export const BRAND_TEMP_PATH_SLUG =
  process.env['BRAND_TEMP_PATH_SLUG'] || BRAND_CLI_SLUG;

/** CLI executable / binary name (the thing users type in their shell) （CLI の実行ファイル名。ユーザーがシェルで入力するもの） */
export const BRAND_CLI_BIN = process.env['BRAND_CLI_BIN'] || 'qwen';

/**
 * Site-independent CLI identifier for cross-process metadata that must stay
 * identical across editions (e.g. SDK MCP client identity).
 *
 * 日本語
 * エディション間で同一でなければならないプロセス間メタデータ用の、サイトに依存しない CLI 識別子
 * （例: SDK の MCP クライアント識別）。
 */
export const BRAND_FIXED_CLI_BIN =
  process.env['BRAND_FIXED_CLI_BIN'] || BRAND_CLI_BIN;

/** Stem of the run-scoped process log file. Defaults to `qwen`. （実行単位のプロセスログファイル名の語幹。既定は `qwen`） */
export const BRAND_PROCESS_LOG_STEM =
  process.env['BRAND_PROCESS_LOG_STEM'] || 'qwen';

/** npm package used by updates and platform dependencies. （更新やプラットフォーム依存関係で使う npm パッケージ） */
export const BRAND_NPM_PACKAGE =
  process.env['BRAND_NPM_PACKAGE'] || '@qwen-code/qwen-code';

/** Package identities recognized by installation-source detection. （インストール元の検出で認識するパッケージ名の一覧） */
// 【補足】環境変数ではカンマ区切りで複数指定できる。Object.freeze で実行時にも変更不可にしている。
export const BRAND_NPM_PACKAGES: readonly string[] = Object.freeze(
  (process.env['BRAND_NPM_PACKAGES'] || '@qwen-code/qwen-code').split(','),
);
// 【補足】Homebrew でのパッケージ（formula/cask）名。インストール元の検出や更新案内に使うと思われる【推測】。
export const BRAND_HOMEBREW_TOKEN =
  process.env['BRAND_HOMEBREW_TOKEN'] || 'qwen-code';

/**
 * Namespace for branded event names. Attribute and event
 * name types derive from this constant as literals, so the build value is
 * asserted to the default's literal type: a plain `string` would collapse the
 * discriminated event-name types.
 *
 * 日本語
 * ブランド付きイベント名の名前空間。属性名やイベント名の型はこの定数からリテラル型として導出されるので、
 * ビルド時の値は既定値のリテラル型（'qwen'）であると型アサーションしている。単なる `string` 型だと、
 * イベント名で区別しているユニオン型（判別可能ユニオン）が string に潰れてしまうため。
 * 【補足】実行時には別ブランドの値（例: 'qoder'）が入りうるが、型の上では常に 'qwen' として扱われる。
 */
const DEFAULT_EVENT_NAMESPACE = 'qwen' as const;
export const BRAND_EVENT_NAMESPACE = (process.env['BRAND_EVENT_NAMESPACE'] ||
  DEFAULT_EVENT_NAMESPACE) as typeof DEFAULT_EVENT_NAMESPACE;

/** Prefix for branded event names （ブランド付きイベント名の接頭辞。例: 'qwen_'） */
export const BRAND_EVENT_PREFIX = `${BRAND_EVENT_NAMESPACE}_` as const;

// File names
// ファイル名

/** Default user config directory name; release builds inline the product value. （ユーザー設定ディレクトリの既定名。リリースビルドでは製品の値がインライン展開される） */
export const BRAND_USER_CONFIG_DIR_NAME =
  process.env['BRAND_USER_CONFIG_DIR_NAME'] || '.qwen';

/** Default project config directory name; independent of the user directory. （プロジェクト設定ディレクトリの既定名。ユーザー側のディレクトリ名とは独立） */
export const BRAND_PROJECT_CONFIG_DIR_NAME =
  process.env['BRAND_PROJECT_CONFIG_DIR_NAME'] || '.qwen';

/** Ignore file name (analogous to .gitignore) （無視リストのファイル名。.gitignore に相当） */
export const BRAND_IGNORE_FILE = process.env['BRAND_IGNORE_FILE'] || '.qwenignore';

/** Directory containing plugin and marketplace manifests. （プラグインとマーケットプレイスのマニフェストを置くディレクトリ） */
export const BRAND_PLUGIN_META_DIR =
  process.env['BRAND_PLUGIN_META_DIR'] || '.qwen-plugin';

// Environment variable names
// 環境変数の名前

/** Environment variable prefix. Defaults to `QWEN_`. （環境変数名の接頭辞。既定は `QWEN_`） */
export const BRAND_ENV_PREFIX = process.env['BRAND_ENV_PREFIX'] || 'QWEN_';

/** Site-independent environment variable prefix. （サイトに依存しない環境変数名の接頭辞） */
export const BRAND_FIXED_ENV_PREFIX =
  process.env['BRAND_FIXED_ENV_PREFIX'] || 'QWEN_';

/**
 * Prefix for external environment contracts that shipped before brand
 * neutralization. Products inject the prefix they shipped (Qoder: QODERCLI_);
 * names derived from it are set by CI and hosts and must not be rebranded
 * within a product line.
 *
 * 日本語
 * ブランド中立化より前に出荷された、外部との環境変数の契約用の接頭辞。各製品は出荷済みの接頭辞を注入する
 * （Qoder の場合は QODERCLI_）。ここから派生した名前は CI やホスト側で設定されるものなので、
 * 同じ製品ラインの中で名前を変えてはならない。
 */
export const BRAND_LEGACY_ENV_PREFIX =
  process.env['BRAND_LEGACY_ENV_PREFIX'] || 'QWEN_';

/** Builds an environment variable name using BRAND_ENV_PREFIX. （BRAND_ENV_PREFIX を使って環境変数名を組み立てる。例: E('MODEL') → 'QWEN_MODEL'） */
function E(suffix: string): string {
  return `${BRAND_ENV_PREFIX}${suffix}`;
}

/** Builds a site-independent variable name using BRAND_FIXED_ENV_PREFIX. （BRAND_FIXED_ENV_PREFIX を使って、サイトに依存しない変数名を組み立てる） */
function Q(suffix: string): string {
  return `${BRAND_FIXED_ENV_PREFIX}${suffix}`;
}

/** Stable namespace for cross-site filesystem and protocol identifiers. （サイトをまたいで使うファイルシステム・プロトコル識別子用の安定した名前空間） */
// 【補足】固定接頭辞から末尾の '_' を除いて小文字化したもの。既定では 'QWEN_' → 'qwen'。
// 下の 3 定数は Git worktree（作業ツリー）の所有者情報ファイル名・ベース記録・ロック用ディレクトリ名。
export const BRAND_PROTOCOL_NAMESPACE = BRAND_FIXED_ENV_PREFIX.replace(
  /_$/,
  '',
).toLowerCase();
export const BRAND_WORKTREE_OWNER_FILE = `${BRAND_PROTOCOL_NAMESPACE}-worktree.json`;
export const BRAND_WORKTREE_BASE_FILE = Q('BASE');
export const BRAND_WORKTREE_LOCK_DIR_NAME = `.${BRAND_PROTOCOL_NAMESPACE}`;

/** Site-independent hook/plugin protocol variable names. （サイトに依存しない、フック/プラグインのプロトコル用の変数名） */
// 【補足】フックやプラグインのスクリプトを子プロセスとして実行するときに渡す環境変数名（プロジェクトのディレクトリ、
// プラグインのルート・データ保存先）。外部スクリプトとの契約なので製品によらず固定接頭辞（Q）を使う。
export const ENV_PROJECT_DIR = Q('PROJECT_DIR');
export const ENV_PLUGIN_ROOT = Q('PLUGIN_ROOT');
export const ENV_PLUGIN_DATA = Q('PLUGIN_DATA');
/** Skill template names; the session variable is distinct from launch overrides. （スキルのテンプレート変数名。セッション用の変数は起動時の上書き用変数とは別物） */
export const ENV_SKILL_DIR = Q('SKILL_DIR');
export const ENV_SKILL_SESSION_ID = Q('SESSION_ID');
/** Skill body placeholders; these do not read configuration-root env overrides. （スキル本文のプレースホルダー。設定ルートを上書きする環境変数は読まない） */
export const ENV_SKILL_CONFIG_DIR = Q('CONFIG_DIR');
export const ENV_SKILL_USER_CONFIG_DIR = Q('USER_CONFIG_DIR');

/**
 * Overrides the OS home that `homedir()` resolves to; the user config root
 * becomes `<this>/${GLOBAL_CONFIG_DIR}`.
 *
 * 日本語
 * `homedir()` が返す OS のホームディレクトリを上書きする。ユーザー設定のルートは
 * `<この値>/${GLOBAL_CONFIG_DIR}` になる。
 */
export const ENV_CLI_HOME = E('CLI_HOME');

// 【補足】設定ディレクトリのパス、またはディレクトリ名を上書きする環境変数。
export const ENV_CONFIG_DIR = E('CONFIG_DIR');
export const ENV_CONFIG_DIR_NAME = E('CONFIG_DIR_NAME');

// 【補足】MCP ツールの出力を何トークンまで許容するかの上限を上書きする環境変数。
export const ENV_MAX_MCP_OUTPUT_TOKENS = E('CLI_MAX_MCP_OUTPUT_TOKENS');

/**
 * Startup MCP wait budget in milliseconds.
 *
 * Pinned to the historical name instead of following the product prefix: it is
 * an external contract set by CI and hosts, so renaming it silently drops
 * existing configuration.
 *
 * 日本語
 * 起動時に MCP サーバーの準備を待つ時間の上限（ミリ秒）。
 *
 * 製品の接頭辞に従わず、歴史的な名前に固定している。CI やホストが設定する外部との契約なので、
 * 名前を変えると既存の設定が黙って無視されてしまうため。
 * 【補足】BRAND_LEGACY_ENV_PREFIX は使わず、'QODERCLI_' を直接書いている。
 */
export const ENV_MCP_INIT_BUDGET_MS = 'QODERCLI_MCP_INIT_BUDGET_MS';

// 【補足】統合テスト実行中であることを示すフラグ用の環境変数。
export const ENV_INTEGRATION_TEST = E('CLI_INTEGRATION_TEST');

/** Parent CLI pid inherited by managed shells for self-termination guards. （管理下のシェルが継承する親 CLI のプロセス ID。自己終了ガードに使う） */
export const ENV_PID = E('PID');

// 【補足】設定されていると、最終的なシステムプロンプトを指定ファイルへ書き出す（prompts/utils.ts 参照。デバッグ用）。
export const ENV_WRITE_SYSTEM_MD = E('WRITE_SYSTEM_MD');

// 【補足】Git worktree の処理が済んでいるか・その情報を、子プロセス（再起動した CLI 等）へ引き継ぐための環境変数。
export const ENV_WORKTREE_HANDLED = E('CLI_WORKTREE_HANDLED');

export const ENV_WORKTREE_INFO = E('CLI_WORKTREE_INFO');

// 【補足】使用するモデルを指定する環境変数。
export const ENV_MODEL = E('MODEL');

/** Prefix executable for supported local command entry points. （対応するローカルコマンドのエントリーポイントの前に付ける実行ファイル） */
export const ENV_SHELL_PREFIX = E('SHELL_PREFIX');

/** Fallback shell-prefix variable. （シェル接頭辞のフォールバック用の変数） */
// 【補足】Claude Code と同名の変数も互換のために読む。
export const ENV_SHELL_PREFIX_COMPAT = 'CLAUDE_CODE_SHELL_PREFIX';

export const ENV_TEST_VAR = E('CLI_TEST_VAR');

// 【補足】認証情報などの保存先を OS のキーチェーンではなくファイル（または暗号化ファイル）に強制する環境変数。
export const ENV_FORCE_FILE_STORAGE = E('FORCE_FILE_STORAGE');

export const ENV_FORCE_ENCRYPTED_FILE_STORAGE = E(
  'FORCE_ENCRYPTED_FILE_STORAGE',
);

// Session and runtime environment variables
// セッションと実行時の環境変数

/** Home directory used by inbound uploads. （受信したアップロードで使うホームディレクトリ） */
export const ENV_PRODUCT_HOME = E('HOME');
// 【補足】実行環境の種別、フォーク型サブエージェント・エージェントチーム・エージェントセッションの有効化フラグ。
export const ENV_RUNNING_ENV = E('RUNNING_ENV');
export const ENV_FORK_SUBAGENT = E('FORK_SUBAGENT');
export const ENV_AGENT_TEAMS = E('AGENT_TEAMS');
export const ENV_ENABLE_AGENT_SESSIONS = E('ENABLE_AGENT_SESSIONS');
/** Maximum Agent-tool nesting depth before spawning is refused. （起動を拒否するまでに許す、Agent ツールの入れ子の最大深さ） */
export const ENV_MAX_SUBAGENT_SPAWN_DEPTH = E(
  'CLI_MAX_SUBAGENT_SPAWN_DEPTH',
);
/** Maximum number of subagent runs that may hold a slot at the same time. （同時に実行枠を確保できるサブエージェント実行の最大数） */
export const ENV_MAX_CONCURRENT_SUBAGENTS = E(
  'CLI_MAX_CONCURRENT_SUBAGENTS',
);
/** Maximum images in one vision-model request before older ones are trimmed. （画像対応モデルへの 1 リクエストに含める画像の最大数。超えると古いものから削る） */
export const ENV_MAX_REQUEST_IMAGES = E('MAX_REQUEST_IMAGES');

/**
 * Independent master switch for the cross-session auto-memory pipeline in
 * ordinary headless CLI sessions. SDK memory requests use their explicit
 * query options instead.
 *
 * 日本語
 * 通常のヘッドレス（非対話）CLI セッションにおける、セッション横断の自動メモリ処理全体を有効にする独立したマスタースイッチ。
 * SDK からのメモリ要求は、代わりにクエリの明示的なオプションを使う。
 */
export const ENV_MEMORY_HEADLESS = E('MEMORY_HEADLESS');

/** Project-scope Auto Memory override for ordinary headless sessions. （通常のヘッドレスセッション向けの、プロジェクト単位 Auto Memory の上書き） */
export const ENV_MEMORY_PROJECT = E('MEMORY_PROJECT');

/** User-scope Auto Memory override for ordinary headless sessions. （通常のヘッドレスセッション向けの、ユーザー単位 Auto Memory の上書き） */
export const ENV_MEMORY_USER = E('MEMORY_USER');

/** Dream override for ordinary headless sessions. （通常のヘッドレスセッション向けの Dream の上書き） */
export const ENV_DREAM = E('DREAM');

// 【補足】環境変数を 3 値（true / false / 未指定 undefined）で解釈する。前後空白と大文字小文字は無視し、
// '1'/'true'/'yes'/'on' → true、'0'/'false'/'no'/'off' → false、それ以外・未設定・空文字 → undefined。
// `process.env[name]?.trim()` のオプショナルチェーンで、未設定（undefined）なら trim を呼ばずに undefined になる。
function parseOptionalBooleanEnv(name: string): boolean | undefined {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return undefined;
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') {
    return true;
  }
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') {
    return false;
  }
  return undefined;
}

/**
 * Headless-mode master switch for Auto Memory. Truthy: `1` / `true` / `yes` /
 * `on`.
 *
 * 日本語
 * ヘッドレスモードにおける Auto Memory のマスタースイッチ。真とみなす値: `1` / `true` / `yes` / `on`。
 */
export function isAutoMemoryHeadlessEnvEnabled(): boolean {
  return parseOptionalBooleanEnv(ENV_MEMORY_HEADLESS) === true;
}

/** Optional Project-scope override for ordinary headless sessions. （通常のヘッドレスセッション向けの、任意のプロジェクト単位の上書き。未指定なら undefined） */
export function getAutoMemoryHeadlessProjectEnvOverride(): boolean | undefined {
  return parseOptionalBooleanEnv(ENV_MEMORY_PROJECT);
}

/** Optional User-scope override for ordinary headless sessions. （通常のヘッドレスセッション向けの、任意のユーザー単位の上書き。未指定なら undefined） */
export function getAutoMemoryHeadlessUserEnvOverride(): boolean | undefined {
  return parseOptionalBooleanEnv(ENV_MEMORY_USER);
}

/** Optional Dream override for ordinary headless sessions. （通常のヘッドレスセッション向けの、任意の Dream の上書き。未指定なら undefined） */
// 【補足】呼び出し元: packages/harness/core/src/services/autoDream/config.ts。
export function getAutoMemoryHeadlessDreamEnvOverride(): boolean | undefined {
  return parseOptionalBooleanEnv(ENV_DREAM);
}

// Variables shared across product sites
// 製品サイト間で共通の変数（固定接頭辞 Q() を使う）
/** Enables lightweight startup profiling. （軽量な起動時プロファイリングを有効にする） */
export const ENV_PROFILING = Q('PROFILING');

/** Profile output directory; defaults to the logs/profile directory. （プロファイルの出力ディレクトリ。既定は logs/profile ディレクトリ） */
export const ENV_PROFILE_DIR = Q('PROFILE_DIR');

/** Overrides the profiling log interval, in milliseconds. （プロファイリングのログ出力間隔を上書きする。単位はミリ秒） */
export const ENV_PROFILE_LOG_INTERVAL_MS = Q('PROFILE_LOG_INTERVAL_MS');

/** Set to `1` to write `startup-trace.json` (marks, milestones, memory) into the run log directory. （`1` にすると、実行ログディレクトリに `startup-trace.json`（マーク、マイルストーン、メモリ）を書き出す） */
export const ENV_STARTUP_TRACE = Q('STARTUP_TRACE');

/** Test-only pacing interval for fake response streams, in milliseconds. （テスト専用。偽の応答ストリームの送出間隔。単位はミリ秒） */
export const ENV_FAKE_STREAM_DELAY_MS = Q('FAKE_STREAM_DELAY_MS');

// 【補足】Agent SDK 経由の起動元、セキュリティスキャンの設定 JSON / ルールファイル、業務上のサブタスク識別子を渡す環境変数。
export const ENV_AGENT_SDK_ENTRYPOINT = Q('AGENT_SDK_ENTRYPOINT');
export const ENV_SECURITY_SCAN_SETTINGS_JSON = Q('SECURITY_SCAN_SETTINGS_JSON');
export const ENV_SECURITY_SCAN_RULES_FILE = Q('SECURITY_SCAN_RULES_FILE');
export const ENV_BUSINESS_SUB_TASK = Q('BUSINESS_SUB_TASK');
/** Set by the JetBrains plugin wrapper with IDE name/version. （JetBrains プラグインのラッパーが IDE 名/バージョンを設定する） */
export const ENV_JB_IDE = 'JB_IDE';

// Client identity metadata
// クライアント識別メタデータ
// 【補足】バックエンドへ送るクライアント識別情報（getClientMetadata() 参照）を環境変数で上書きするための名前。

export const ENV_CLIENT_TYPE = E('CLIENT_TYPE');
export const ENV_CLIENT_VERSION = E('CLIENT_VERSION');
export const ENV_BUSINESS_PRODUCT = E('BUSINESS_PRODUCT');
export const ENV_BUSINESS_TYPE = E('BUSINESS_TYPE');
export const ENV_SCENE = E('SCENE');

// Internal environment variables
// 内部用の環境変数
// 【補足】主に開発・検証用の上書き（サブエージェントのモデル、plan モードの各種パラメーター、プラグイン取得、
// セッション状態の出力、Glob ツールの挙動、自動圧縮のしきい値、同一ツール呼び出しの繰り返し検出しきい値など）。
export const ENV_SUBAGENT_MODEL = E('SUBAGENT_MODEL');
export const ENV_PLAN_MODE_INTERVIEW_PHASE = E('PLAN_MODE_INTERVIEW_PHASE');
export const ENV_PLAN_PHASE4_VARIANT = E('PLAN_PHASE4_VARIANT');
export const ENV_PLAN_MODE_AGENT_COUNT = E('PLAN_MODE_AGENT_COUNT');
export const ENV_PLAN_MODE_EXPLORE_AGENT_COUNT = E(
  'PLAN_MODE_EXPLORE_AGENT_COUNT',
);
export const ENV_DISABLE_EXPLORE_PLAN_AGENTS = E('DISABLE_EXPLORE_PLAN_AGENTS');

/**
 * Suppresses automatic `Explore`/`Plan` subagent guidance in both the main
 * system prompt and plan-mode reminders. Explicit Agent calls remain available.
 * Truthy: `1` / `true` / `yes` / `on`.
 *
 * 日本語
 * メインのシステムプロンプトと plan モードのリマインダーの両方で、`Explore`/`Plan` サブエージェントを
 * 自動で使うよう促す案内を出さないようにする。Agent ツールを明示的に呼ぶことは引き続き可能。
 * 真とみなす値: `1` / `true` / `yes` / `on`。
 */
export function areExplorePlanAgentsDisabled(): boolean {
  return parseOptionalBooleanEnv(ENV_DISABLE_EXPLORE_PLAN_AGENTS) === true;
}

export const ENV_EMIT_SESSION_STATE_EVENTS = E('EMIT_SESSION_STATE_EVENTS');
export const ENV_PLUGIN_GIT_TIMEOUT_MS = E('PLUGIN_GIT_TIMEOUT_MS');
export const ENV_PLUGIN_CACHE_DIR = E('PLUGIN_CACHE_DIR');
export const ENV_PLUGIN_ZIP_CACHE = E('PLUGIN_ZIP_CACHE');
export const ENV_SESSION_STATE_PLAINTEXT = E('SESSION_STATE_PLAINTEXT');
export const ENV_EXPOSE_TOKEN_USAGE = E('EXPOSE_TOKEN_USAGE');
export const ENV_EXPOSE_REQUEST_ID = E('EXPOSE_REQUEST_ID');
// 【補足】以下はプロセスの役割、親プロセスの画面種別（surface）、親タスク/タスク ID、リモートワーカーとして
// 動作しているかなど、親プロセスから子プロセス（ワーカー等）へ実行文脈を引き継ぐための環境変数。
export const ENV_RUNTIME_ROLE = E('RUNTIME_ROLE');
export const ENV_PARENT_SURFACE = E('PARENT_SURFACE');
export const ENV_CLI_PARENT_SURFACE = E('CLI_PARENT_SURFACE');
export const ENV_PARENT_TASK_ID = E('PARENT_TASK_ID');
export const ENV_TASK_ID = E('TASK_ID');
export const ENV_REMOTE_WORKER = E('REMOTE_WORKER');
/** Initial working directory for the CLI Worker. （CLI ワーカーの初期作業ディレクトリ） */
export const ENV_WORKER_CWD = E('WORKER_CWD');
export const ENV_GIT_BASH_PATH = E('GIT_BASH_PATH');
export const ENV_BASH_PATH = E('BASH_PATH');
export const ENV_CLI_GLOB_NO_IGNORE = E('CLI_GLOB_NO_IGNORE');
export const ENV_CLI_GLOB_HIDDEN = E('CLI_GLOB_HIDDEN');
export const ENV_CLI_GLOB_TIMEOUT_SECONDS = E('CLI_GLOB_TIMEOUT_SECONDS');
export const ENV_AUTOCOMPACT_WINDOW = E('AUTOCOMPACT_WINDOW');
export const ENV_AUTOCOMPACT_PCT_OVERRIDE = E('AUTOCOMPACT_PCT_OVERRIDE');
export const ENV_BLOCKING_LIMIT_OVERRIDE = E('BLOCKING_LIMIT_OVERRIDE');
export const ENV_REPEATED_TOOL_CALL_THRESHOLD = E(
  'REPEATED_TOOL_CALL_THRESHOLD',
);
export const ENV_REMOTE_CONTROL_SERVER = E('REMOTE_CONTROL_SERVER');

// 【補足】機能フラグ用環境変数の接頭辞（例: QWEN_FEATURE_CONTEXT_WINDOW_SELECTION）。
// config/feature-flags.ts の isFeatureOpen() や config-service/features/codebaseBackflow.ts が使う。
export const ENV_FEATURE_PREFIX = E('FEATURE_');

/**
 * Path of the Unix Domain Socket this session listens on for cross-session peer
 * messages. Written by the session itself once the bind succeeds; peers read it
 * out of the session registry, not out of this variable.
 *
 * 日本語
 * このセッションがセッション間のピアメッセージ（他のセッションとのやり取り）を待ち受ける
 * Unix ドメインソケットのパス。バインドに成功した時点でセッション自身が書き込む。相手側のセッションは
 * この変数ではなく、セッションレジストリからこのパスを読む。
 */
export const ENV_MESSAGING_SOCKET = E('MESSAGING_SOCKET');

/**
 * Random token minted by the root session and inherited by every descendant
 * process. A peer presenting this token is known to be our own descendant.
 *
 * Provenance only — it selects a default inbound policy and must never be
 * treated as authentication. See docs/designs/2026-08-08-cross-session-peer-messaging.md §6.8.
 *
 * 日本語
 * ルートセッションが生成し、すべての子孫プロセスに引き継がれるランダムなトークン。
 * このトークンを提示した相手は、自分自身の子孫プロセスであると分かる。
 *
 * これは出自（provenance）を示すだけで、受信時の既定ポリシーを選ぶために使う。認証として扱っては
 * ならない。docs/designs/2026-08-08-cross-session-peer-messaging.md §6.8 を参照。
 * 【注意: 実装との差異】参照先の設計ドキュメントは現在のリポジトリ（docs/designs/ と docs/design/ のどちら）にも存在しない。
 */
export const ENV_MESSAGING_SELF_TOKEN = E('MESSAGING_SELF_TOKEN');

/**
 * Overrides `general.dialogExpiry` with an explicit millisecond deadline.
 *
 * `0` means no deadline. Intended for tests and automation that need a shorter
 * or longer wait than the four settings values offer.
 *
 * 日本語
 * 設定 `general.dialogExpiry` を、明示的なミリ秒単位の期限で上書きする。
 *
 * `0` は期限なしを意味する。設定で選べる 4 つの値より短い、または長い待ち時間が必要な
 * テストや自動化向け。
 */
export const ENV_USER_DIALOG_TIMEOUT_MS = E('USER_DIALOG_TIMEOUT_MS');

// 【補足】クライアント識別情報の既定値（環境変数で上書きされない場合に getClientMetadata() が使う）。
export const DEFAULT_CLIENT_TYPE = '5';
export const DEFAULT_BUSINESS_PRODUCT = 'cli';
export const DEFAULT_BUSINESS_TYPE = 'agent';
export const DEFAULT_SCENE = 'assistant';

// Service identifiers
// サービス識別子

/** Keychain service prefix for secrets storage （秘密情報の保存に使う、キーチェーンのサービス名の接頭辞） */
export const BRAND_KEYCHAIN_PREFIX =
  process.env['BRAND_KEYCHAIN_PREFIX'] || 'qwen-code';

/** MCP client identification name （MCP クライアントとして名乗る識別名） */
export const BRAND_MCP_CLIENT_NAME =
  process.env['BRAND_MCP_CLIENT_NAME'] || 'qwen-code';

/** OAuth service name （OAuth のサービス名） */
export const BRAND_OAUTH_SERVICE =
  process.env['BRAND_OAUTH_SERVICE'] || 'qwen-code-oauth';

/** Environment marker inherited by child tools running inside Qwen Code. （Qwen Code の中で動く子ツールが継承する環境変数マーカー） */
// 【補足】シェルコマンド等の子プロセスが「Qwen Code から起動された」ことを検知できるようにするための変数名。
export const BRAND_CLI_IDENTIFICATION_ENV_VAR =
  process.env['BRAND_CLI_IDENTIFICATION_ENV_VAR'] || 'QWEN_CODE';

// Website
// Web サイト

/**
 * Product website origin. User-agent strings and user-facing links derive from
 * it; product entries supply their own site.
 *
 * 日本語
 * 製品 Web サイトのオリジン。User-Agent 文字列やユーザー向けのリンクはここから導出される。
 * 各製品のエントリーポイントは自分のサイトを指定する。
 */
export const BRAND_WEBSITE_URL =
  process.env['BRAND_WEBSITE_URL'] || 'https://qwen.ai';

// Environment access and client identity
// 環境変数へのアクセスとクライアント識別

// 【補足】環境変数を読むだけの薄いラッパー。読み取り箇所を 1 か所に集約し、テストや将来の差し替えをしやすくする意図と思われる【推測】。
export function readBrandEnv(name: string): string | undefined {
  return process.env[name];
}

// 【補足】環境変数を正の安全な整数として読む。未設定・数値でない・0 以下・小数なら fallback を返す。
// 注意: Number('') は 0 になるので、空文字列も fallback になる。
export function positiveIntegerFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Backend client identity. Scene selects the matching model-list entry. （バックエンドに送るクライアント識別情報。scene は対応するモデル一覧のエントリを選ぶのに使われる） */
// 【補足】フィールド名はバックエンドの API 形式に合わせて snake_case。
export interface ClientIdentify {
  client_type: string;
  business_product: string;
  business_type: string;
  scene: string;
}

// 【補足】デーモン（常駐プロセス）との握手（handshake）で一度だけ確定される製品名。未確定なら undefined。
let configuredBusinessProduct: string | undefined;

/** Daemon 握手后固定归因，Query 不能改写。 （デーモンとの握手後に帰属（attribution）を固定する。クエリ側から書き換えることはできない） */
// 【補足】同じ値での再設定は許すが、別の値で上書きしようとすると code: 'BUSINESS_PRODUCT_CONFLICT' 付きの例外を投げる。
// `Object.assign(new Error(...), { code })` は Error オブジェクトに code プロパティを足す書き方（Java なら独自例外クラスを作るところ）。
export function configureBusinessProduct(product: string): void {
  if (configuredBusinessProduct !== undefined && configuredBusinessProduct !== product) {
    throw Object.assign(new Error('Daemon business.product cannot be changed'), {
      code: 'BUSINESS_PRODUCT_CONFLICT',
    });
  }
  configuredBusinessProduct = product;
}

export function getConfiguredBusinessProduct(): string | undefined {
  return configuredBusinessProduct;
}

// 【補足】製品名と同様に、デーモンとの握手で一度だけ確定されるバージョン。異なる値での再設定は例外になる。
let configuredBusinessVersion: string | undefined;

export function configureBusinessVersion(version: string): void {
  if (
    configuredBusinessVersion !== undefined &&
    configuredBusinessVersion !== version
  ) {
    throw Object.assign(new Error('Daemon business.version cannot be changed'), {
      code: 'BUSINESS_VERSION_CONFLICT',
    });
  }
  configuredBusinessVersion = version;
}

export function getConfiguredBusinessVersion(): string | undefined {
  return configuredBusinessVersion;
}

/** 读取客户端身份；推理请求的归因由当次 business 覆盖。 （クライアント識別情報を読む。推論リクエストの帰属は、そのリクエストの business 情報で上書きされる） */
// 【補足】各項目の優先順位は「環境変数 → 既定値」。business_product だけは、デーモン握手で確定した値が最優先。
export function getClientMetadata(): ClientIdentify {
  return {
    client_type: process.env[ENV_CLIENT_TYPE] ?? DEFAULT_CLIENT_TYPE,
    business_product:
      configuredBusinessProduct ??
      process.env[ENV_BUSINESS_PRODUCT] ?? DEFAULT_BUSINESS_PRODUCT,
    business_type: process.env[ENV_BUSINESS_TYPE] ?? DEFAULT_BUSINESS_TYPE,
    scene: process.env[ENV_SCENE] ?? DEFAULT_SCENE,
  };
}

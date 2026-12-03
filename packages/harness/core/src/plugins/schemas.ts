/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';

// 【補足】このファイルの役割: プラグイン/マーケットプレイスの各種 JSON（plugin.json、marketplace.json、
// hooks.json、known_marketplaces.json、installed_plugins_v2.json など）の形を zod スキーマで定義し、
// 実行時の検証と TypeScript の型（z.infer）の両方をここから得る。
// zod は「スキーマを書くと検証関数と型が同時に手に入る」ライブラリで、Java の Bean Validation
// （@NotNull 等）と DTO クラスを 1 か所で書くイメージ。
//   - .refine(fn, {message}) : 独自の検証条件を追加
//   - .transform(fn)          : 検証後に値を変換（パース結果の型も変わる）
//   - .partial()              : 全プロパティを省略可能にする
//   - .passthrough()          : 未知のプロパティを捨てずに残す（既定では除去される）
//   - .describe('...')        : スキーマの説明文（JSON Schema 生成などに使われる文字列。コード上の値）
// 主な利用箇所: pluginLoader.ts（マニフェスト検証）、management/marketplaceManager.ts、
// management/installedPluginsManager.ts、types.ts（型の再エクスポート）。

/**
 * Reserved namespaces in the existing managed-installation protocol.
 * Ordinary marketplace manifests must not claim these namespaces.
 * （既存の管理インストール（企業配布）プロトコルで予約されている名前空間。
 * 通常のマーケットプレイスのマニフェストはこれらの名前を名乗ってはならない）
 * 【補足】`as const` を付けると配列が readonly のタプル型になり、要素も文字列リテラル型として扱われる。
 */
export const ENTERPRISE_MARKETPLACE_PREFIXES = [
  'qoder-enterprise-',
  'qoderwork-enterprise-',
] as const;

// ---------------------------------------------------------------------------
// Helper: Relative path validators
// （補助: 相対パスの検証器）
// 【補足】マニフェスト内のパスは必ず "./" で始まる相対パスに限定する。絶対パスでプラグイン外の
// ファイルを指させないための最初の防御線（"./../" のような抜け道はローダー側の検査に任せる）。
// ---------------------------------------------------------------------------

const RelativePath = z
  .string()
  .min(1)
  .refine((p) => p.startsWith('./'), {
    message: 'Path must start with ./',
  });

const RelativeJSONPath = RelativePath.refine((p) => p.endsWith('.json'), {
  message: 'Path must end with .json',
});

const RelativeMarkdownPath = RelativePath.refine((p) => p.endsWith('.md'), {
  message: 'Path must end with .md',
});

const RelativeCommandPath = RelativePath; // Commands can be .md files or directories （コマンドは .md ファイルでもディレクトリでもよい）

// ---------------------------------------------------------------------------
// Marketplace name protection
// （マーケットプレイス名の保護: 公式を装った名前によるなりすましを防ぐ）
// ---------------------------------------------------------------------------

/**
 * Official marketplace names reserved for the platform.
 * Third parties cannot use these names.
 * （プラットフォーム用に予約された公式マーケットプレイス名。第三者はこれらの名前を使えない）
 */
export const ALLOWED_OFFICIAL_MARKETPLACE_NAMES = new Set([
  'qoder-marketplace',
  'qoder-plugins',
  'qoder-plugins-official',
]);

/**
 * Pattern to detect names that impersonate official marketplaces.
 * （公式マーケットプレイスになりすます名前を検出するパターン）
 * 【補足】例: "official-qoder"、"qoder_official"、"qoder-plugins-x" のような名前にマッチする（大文字小文字無視）。
 */
export const BLOCKED_OFFICIAL_NAME_PATTERN =
  /(?:official[^a-z0-9]*(qoder)|(?:qoder)[^a-z0-9]*official|^(?:qoder)[^a-z0-9]*(marketplace|plugins|official))/i;

const NON_ASCII_PATTERN = /[^\u0020-\u007E]/;

/**
 * Check if a marketplace name impersonates an official marketplace.
 * （マーケットプレイス名が公式マーケットプレイスになりすましていないかを調べる。
 * 許可リストの公式名なら false、非 ASCII を含むか禁止パターンにマッチすれば true）
 * 【補足】NON_ASCII_PATTERN は「表示可能な ASCII 以外の文字」。キリル文字などラテン文字に似た文字
 * （ホモグリフ）で公式名を装う攻撃を防ぐため、非 ASCII を含む名前は一律ブロックする。
 */
export function isBlockedOfficialName(name: string): boolean {
  if (ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(name.toLowerCase())) {
    return false;
  }
  if (NON_ASCII_PATTERN.test(name)) {
    return true;
  }
  return BLOCKED_OFFICIAL_NAME_PATTERN.test(name);
}

/**
 * Marketplace name schema with validation.
 * （検証付きのマーケットプレイス名スキーマ）
 * 【補足】英数字始まり・英数字/ハイフン/ドット/アンダースコアのみ・100 文字以内に加え、
 * なりすまし名、内部用の予約名（inline / builtin / local / flag）、企業配布用の接頭辞を拒否する。
 * 予約名は LoadedPlugin.source などで特別な意味を持つため、マーケットプレイス名と衝突させない。
 */
export const MarketplaceNameSchema = z
  .string()
  .min(1, 'Marketplace name cannot be empty')
  .max(100, 'Marketplace name too long')
  .regex(
    /^[a-z0-9][-a-z0-9._]*$/i,
    'Must start with alphanumeric, only contain alphanumeric, hyphens, dots, underscores',
  )
  .refine((name) => !name.includes(' '), {
    message: 'Marketplace name cannot contain spaces',
  })
  .refine((name) => !isBlockedOfficialName(name), {
    message:
      'This name is reserved or impersonates an official marketplace. Choose a different name.',
  })
  .refine((name) => name.toLowerCase() !== 'inline', {
    message: '"inline" is a reserved marketplace name',
  })
  .refine((name) => name.toLowerCase() !== 'builtin', {
    message: '"builtin" is a reserved marketplace name',
  })
  .refine((name) => name.toLowerCase() !== 'local', {
    message: '"local" is a reserved marketplace name',
  })
  .refine((name) => name.toLowerCase() !== 'flag', {
    message: '"flag" is a reserved marketplace name',
  })
  .refine(
    (name) => {
      const lower = name.toLowerCase();
      return !ENTERPRISE_MARKETPLACE_PREFIXES.some((p) =>
        lower.startsWith(p),
      );
    },
    {
      message: `"${ENTERPRISE_MARKETPLACE_PREFIXES.join('*", "')}*" are reserved namespaces for enterprise-managed plugins`,
    },
  );

// ---------------------------------------------------------------------------
// Plugin author
// （プラグインの作者情報）
// ---------------------------------------------------------------------------

export const PluginAuthorSchema = z.object({
  name: z.string().min(1).describe('Author or organization name'),
  email: z.string().optional().describe('Contact email'),
  url: z.string().optional().describe('Author website or profile'),
});

// ---------------------------------------------------------------------------
// Dependency references (must be before PluginManifestMetadataSchema)
// （依存関係の参照。PluginManifestMetadataSchema より前に定義しなければならない）
// 【補足】const は宣言より前で参照できない（TDZ: Temporal Dead Zone）ため、使う側より先に書く必要がある。
// ---------------------------------------------------------------------------

const DEP_REF_REGEX =
  /^[a-z0-9][-a-z0-9._]*(@[a-z0-9][-a-z0-9._]*)?(@\^[^@]*)?$/i;

/**
 * Schema for entries in a plugin's `dependencies` array.
 *
 * Accepts:
 *   "plugin"              → bare, resolved against declaring plugin's marketplace
 *   "plugin@marketplace"  → qualified
 *   "plugin@mkt@^1.2"    → trailing @^version silently stripped
 *
 * 日本語
 * プラグインの `dependencies` 配列の要素を表すスキーマ。
 *
 * 受け付ける形式:
 *   "plugin"              → 名前のみ。宣言しているプラグイン自身のマーケットプレイスで解決する
 *   "plugin@marketplace"  → マーケットプレイス付きの完全修飾名
 *   "plugin@mkt@^1.2"     → 末尾の @^バージョン は黙って取り除かれる（バージョン指定は未対応）
 *
 * 【補足】オブジェクト形式 { name, marketplace? } も受け付け、どちらも transform で
 * "name" または "name@marketplace" という文字列に統一される。
 */
export const DependencyRefSchema = z.union([
  z
    .string()
    .regex(
      DEP_REF_REGEX,
      'Dependency must be a plugin name, optionally qualified with @marketplace',
    )
    .transform((s) => s.replace(/@\^[^@]*$/, '')),
  z
    .object({
      name: z
        .string()
        .min(1)
        .regex(/^[a-z0-9][-a-z0-9._]*$/i),
      marketplace: z
        .string()
        .min(1)
        .regex(/^[a-z0-9][-a-z0-9._]*$/i)
        .optional(),
    })
    .passthrough()
    .transform((o) => (o.marketplace ? `${o.name}@${o.marketplace}` : o.name)),
]);

// ---------------------------------------------------------------------------
// Plugin manifest metadata
// （プラグインマニフェスト plugin.json の基本メタデータ: 名前・バージョン・説明・作者・依存関係など）
// ---------------------------------------------------------------------------

const PluginManifestMetadataSchema = z.object({
  name: z
    .string()
    .min(1, 'Plugin name cannot be empty')
    .refine((name) => !name.includes(' '), {
      message:
        'Plugin name cannot contain spaces. Use kebab-case (e.g., "my-plugin")',
    })
    .describe('Unique plugin identifier'),
  version: z.string().optional().describe('Semantic version (e.g., 1.0.0)'),
  displayName: z
    .string()
    .optional()
    .describe('Human-readable display name for UI surfaces'),
  description: z.string().optional().describe('Brief plugin description'),
  author: PluginAuthorSchema.optional().describe('Plugin author information'),
  homepage: z
    .string()
    .url()
    .optional()
    .describe('Plugin homepage or documentation URL'),
  repository: z.string().optional().describe('Source code repository URL'),
  license: z
    .string()
    .optional()
    .describe('SPDX license identifier (e.g., MIT, Apache-2.0)'),
  keywords: z
    .array(z.string())
    .optional()
    .describe('Tags for plugin discovery and categorization'),
  dependencies: z
    .array(DependencyRefSchema)
    .optional()
    .describe(
      "Plugins that must be enabled for this plugin to function. Bare names resolve against the declaring plugin's own marketplace.",
    ),
});

// ---------------------------------------------------------------------------
// Plugin hooks
// （プラグインのフック）
// ---------------------------------------------------------------------------

/**
 * Schema for plugin hooks configuration (hooks.json).
 *
 * The hooks field accepts the same format as the settings-level hooks config,
 * mapping HookEventName to arrays of HookDefinition.
 * We use z.record here since the actual HookDefinition validation happens
 * at the hook system level.
 *
 * 日本語
 * プラグインのフック設定（hooks.json）のスキーマ。
 *
 * hooks フィールドは設定ファイル（settings）レベルのフック設定と同じ形式で、HookEventName を
 * HookDefinition の配列に対応付ける。実際の HookDefinition の検証はフックシステム側で行うため、
 * ここでは緩い z.record を使っている。
 */
export const PluginHooksConfigSchema = z
  .record(z.string(), z.array(z.record(z.string(), z.unknown())))
  .describe('Hook event name to hook definitions mapping');

export const PluginHooksSchema = z.object({
  description: z
    .string()
    .optional()
    .describe('Brief explanation of what these hooks provide'),
  hooks: PluginHooksConfigSchema.describe('The hooks provided by the plugin'),
});

// 【補足】plugin.json の "hooks" は 3 通りの書き方を許す:
//   1. 追加の hooks JSON ファイルへの相対パス（"./extra-hooks.json"）
//   2. インラインのフック設定オブジェクト
//   3. 上記 1・2 を混ぜた配列
const PluginManifestHooksSchema = z
  .object({
    hooks: z.union([
      RelativeJSONPath.describe('Path to additional hooks JSON file'),
      PluginHooksConfigSchema.describe('Inline hooks configuration'),
      z
        .array(
          z.union([
            RelativeJSONPath.describe('Path to additional hooks JSON file'),
            PluginHooksConfigSchema.describe('Inline hooks configuration'),
          ]),
        )
        .describe('Array of hooks configurations'),
    ]),
  })
  .partial();

// ---------------------------------------------------------------------------
// Plugin commands
// （プラグインのスラッシュコマンド）
// ---------------------------------------------------------------------------

/**
 * Schema for command metadata when using object-mapping format.
 * （オブジェクト形式（コマンド名 → 設定）で宣言したときのコマンドメタデータのスキーマ）
 * 【補足】source（Markdown ファイルのパス）と content（インライン Markdown）は必ずどちらか一方だけを持つ
 * （末尾の refine で排他チェック）。context が "fork" ならサブエージェントで隔離実行する。
 */
export const CommandMetadataSchema = z
  .object({
    source: RelativeCommandPath.optional().describe(
      'Path to command markdown file, relative to plugin root',
    ),
    content: z
      .string()
      .optional()
      .describe('Inline markdown content for the command'),
    description: z.string().optional().describe('Command description override'),
    argumentHint: z
      .string()
      .optional()
      .describe('Hint for command arguments (e.g., "[file]")'),
    model: z.string().optional().describe('Default model for this command'),
    allowedTools: z
      .array(z.string())
      .optional()
      .describe('Tools allowed when command runs'),
    context: z
      .enum(['fork', 'inline'])
      .optional()
      .describe(
        'Execution context: "inline" (default) injects content into the current conversation; "fork" runs in an isolated sub-agent.',
      ),
    arguments: z
      .array(z.string())
      .optional()
      .describe('Named argument definitions for $name substitution.'),
    effort: z
      .string()
      .optional()
      .describe('Reasoning effort override (low/medium/high/max or integer).'),
    agent: z
      .string()
      .optional()
      .describe('Sub-agent type to use when context is "fork".'),
  })
  .refine(
    (data) => (data.source && !data.content) || (!data.source && data.content),
    {
      message:
        'Command must have either "source" (file path) or "content" (inline markdown), but not both',
    },
  );

// 【補足】plugin.json の "commands" は、パス 1 つ / パスの配列 / 「コマンド名 → メタデータ」のオブジェクト
// のいずれか。オブジェクト形式のキーがそのままスラッシュコマンド名になる。
const PluginManifestCommandsSchema = z
  .object({
    commands: z.union([
      RelativeCommandPath.describe(
        'Path to additional command file or directory',
      ),
      z
        .array(RelativeCommandPath)
        .describe('List of paths to additional command files or directories'),
      z
        .record(z.string(), CommandMetadataSchema)
        .describe(
          'Object mapping of command names to metadata. Command name becomes the slash command name.',
        ),
    ]),
  })
  .partial();

// ---------------------------------------------------------------------------
// Plugin agents
// （プラグインのサブエージェント定義: .md ファイルのパス 1 つ or 配列）
// ---------------------------------------------------------------------------

const PluginManifestAgentsSchema = z
  .object({
    agents: z.union([
      RelativeMarkdownPath.describe('Path to additional agent file'),
      z
        .array(RelativeMarkdownPath)
        .describe('List of paths to additional agent files'),
    ]),
  })
  .partial();

// ---------------------------------------------------------------------------
// Plugin skills
// （プラグインのスキル: スキルディレクトリのパス 1 つ or 配列）
// ---------------------------------------------------------------------------

const PluginManifestSkillsSchema = z
  .object({
    skills: z.union([
      RelativePath.describe('Path to additional skill directory'),
      z
        .array(RelativePath)
        .describe('List of paths to additional skill directories'),
    ]),
  })
  .partial();

// ---------------------------------------------------------------------------
// Plugin output styles
// （プラグインの出力スタイル: 応答の書き方を変えるスタイル定義）
// ---------------------------------------------------------------------------

const PluginManifestOutputStylesSchema = z
  .object({
    outputStyles: z.union([
      RelativePath.describe(
        'Path to additional output styles directory or file',
      ),
      z
        .array(RelativePath)
        .describe(
          'List of paths to additional output styles directories or files',
        ),
    ]),
  })
  .partial();

// ---------------------------------------------------------------------------
// Plugin workflows
// （プラグインのワークフロー）
// ---------------------------------------------------------------------------

const PluginManifestWorkflowsSchema = z
  .object({
    workflowsPath: RelativePath.describe(
      'Path to an additional workflow file or directory',
    ).optional(),
    workflowsPaths: z
      .array(RelativePath)
      .describe('List of workflow files or directories')
      .optional(),
  })
  .partial();

// ---------------------------------------------------------------------------
// MCP servers
// （MCP サーバー）
// ---------------------------------------------------------------------------

/**
 * MCP server configuration schema.
 * We intentionally keep this loose since the real MCPServerConfig class
 * handles detailed validation.
 * （MCP サーバー設定のスキーマ。詳細な検証は本物の MCPServerConfig クラスが行うので、
 * ここでは意図的に緩くしている）
 * 【補足】command/args/env はローカルプロセス起動型（stdio）、url はリモート接続型（SSE/HTTP）で使う。
 */
export const McpServerConfigSchema = z
  .object({
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: z.string().optional(),
    type: z.string().optional(),
  })
  .passthrough(); // Allow additional MCP config fields （その他の MCP 設定フィールドも許可する）

// 【補足】"mcpServers" は .mcp.json 形式ファイルへのパス / インライン設定 / それらの配列のいずれか。
const PluginManifestMcpServerSchema = z
  .object({
    mcpServers: z.union([
      RelativeJSONPath.describe('Path to MCP servers configuration file'),
      z
        .record(z.string(), McpServerConfigSchema)
        .describe('MCP server configurations keyed by server name'),
      z
        .array(
          z.union([
            RelativeJSONPath.describe('Path to MCP servers configuration file'),
            z
              .record(z.string(), McpServerConfigSchema)
              .describe('Inline MCP server configurations'),
          ]),
        )
        .describe('Array of MCP server configurations'),
    ]),
  })
  .partial();

// ---------------------------------------------------------------------------
// Plugin settings
// （プラグインが有効時に設定へマージする値。許可リストのキーだけが残る）
// ---------------------------------------------------------------------------

const PluginManifestSettingsSchema = z
  .object({
    settings: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Settings to merge when plugin is enabled. Only allowlisted keys are kept.',
      ),
  })
  .partial();

/**
 * Fields recognized from other CLI implementations but not yet implemented.
 * Accepted to avoid hard validation errors; ignored at runtime with a warning.
 * （他の CLI 実装では認識されるが、まだ実装されていないフィールド。検証エラーで弾かないよう
 * 受け付けるが、実行時には警告を出して無視する）
 * 【補足】他製品向けに書かれたプラグインをそのまま読み込めるようにするための互換措置【推測】。
 */
const PluginManifestForeignSchema = z
  .object({
    lspServers: z
      .unknown()
      .optional()
      .describe(
        'LSP server configurations (recognized but not yet implemented)',
      ),
    channels: z
      .unknown()
      .optional()
      .describe(
        'MCP channel configurations (recognized but not yet implemented)',
      ),
  })
  .partial();

/**
 * Set of manifest fields that are recognized but not yet implemented.
 * Derived from PluginManifestForeignSchema so adding a new foreign field
 * only requires touching the schema definition above.
 *
 * Used by validation and loader to emit warnings instead of errors.
 *
 * 日本語
 * 認識はするがまだ実装していないマニフェストのフィールド名の集合。PluginManifestForeignSchema から
 * 導出しているので、新しい未実装フィールドを足すときは上のスキーマ定義だけを変えればよい。
 *
 * 検証処理とローダーが、エラーではなく警告を出すために使う。
 */
export const RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(PluginManifestForeignSchema.shape),
);

// ---------------------------------------------------------------------------
// Plugin manifest (plugin.json) — the main schema
// （プラグインマニフェスト plugin.json — 中心となるスキーマ）
// ---------------------------------------------------------------------------

/**
 * Plugin manifest file (plugin.json).
 *
 * Validates the structure of plugin manifests and provides runtime
 * type checking when loading plugins from disk.
 *
 * Unknown top-level fields are silently stripped (zod default).
 * Nested config objects remain strict.
 *
 * 日本語
 * プラグインマニフェストファイル（plugin.json）。
 *
 * マニフェストの構造を検証し、ディスクからプラグインを読み込む際の実行時型チェックを提供する。
 *
 * 未知のトップレベルフィールドは黙って取り除かれる（zod の既定動作）。
 * 入れ子の設定オブジェクトは厳格なまま。
 *
 * 【補足】上で個別に定義した部分スキーマ（メタデータ、hooks、commands、agents、skills …）の `.shape`
 * （プロパティ定義のオブジェクト）をスプレッド構文 `...` で 1 つのオブジェクトに合成している。
 */
export const PluginManifestSchema = z.object({
  ...PluginManifestMetadataSchema.shape,
  ...PluginManifestHooksSchema.shape,
  ...PluginManifestCommandsSchema.shape,
  ...PluginManifestAgentsSchema.shape,
  ...PluginManifestSkillsSchema.shape,
  ...PluginManifestOutputStylesSchema.shape,
  ...PluginManifestWorkflowsSchema.shape,
  ...PluginManifestMcpServerSchema.shape,
  ...PluginManifestSettingsSchema.shape,
  ...PluginManifestForeignSchema.shape,
});

// ---------------------------------------------------------------------------
// Plugin ID
// （プラグイン ID）
// ---------------------------------------------------------------------------

/**
 * Plugin ID format: "plugin-name@marketplace-name"
 * （プラグイン ID の形式: "プラグイン名@マーケットプレイス名"）
 */
export const PluginIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][-a-z0-9._]*@[a-z0-9][-a-z0-9._]*$/i,
    'Plugin ID must be in format: plugin@marketplace',
  );

/**
 * Read compatibility for legacy QoderCLI state written before marketplace
 * sources were normalized to the manifest-declared name. Some of those
 * records use a source-like marketplace segment such as "owner/repo".
 *
 * Keep this deliberately local to persisted installed-plugin files: slash
 * marketplace IDs are migration input, not part of the public PluginId
 * contract and must never be produced by new writes.
 *
 * 日本語
 * マーケットプレイスの取得元がマニフェスト宣言の名前に正規化される前に、旧 QoderCLI が書いた状態を
 * 読めるようにするための互換措置。そうした記録の一部は "owner/repo" のような取得元風の
 * マーケットプレイス部分を持つ。
 *
 * これは意図的に、永続化されたインストール済みプラグインのファイルに限定している。スラッシュを含む
 * マーケットプレイス ID は移行のための入力であり、公開の PluginId の仕様には含まれず、
 * 新たな書き込みで決して生成してはならない。
 * 【補足】例: "my-plugin@owner/repo" は読み込み時のみ許容される。
 */
const PersistedPluginIdSchema = z.union([
  PluginIdSchema,
  z
    .string()
    .regex(
      /^[a-z0-9][-a-z0-9._]*@[a-z0-9][-a-z0-9._]*(?:\/[a-z0-9][-a-z0-9._]*)+$/i,
      'Persisted plugin ID must be canonical or a supported legacy alias',
    ),
]);

// (DependencyRefSchema moved above PluginManifestMetadataSchema)
// （DependencyRefSchema は PluginManifestMetadataSchema より上に移動した）

// ---------------------------------------------------------------------------
// Plugin source (for marketplace entries)
// （プラグインの取得元。マーケットプレイスの各エントリで指定する）
// 【補足】PluginSource は次のいずれか:
//   - "./plugins/foo" のような文字列: マーケットプレイスのリポジトリ内の相対パス（その場でロード）
//   - { source: 'archive' }: ZIP の直接ダウンロード（sha256 で改ざん検査）
//   - { source: 'npm' | 'pip' }: パッケージレジストリから取得
//   - { source: 'url' | 'github' }: git リポジトリ（ref/sha で版を固定可能）
//   - { source: 'git-subdir' }: git リポジトリ内のサブディレクトリ（モノレポ用）
// ---------------------------------------------------------------------------

// 【補足】npm パッケージ名の検証。".." や "//" を含む名前（パストラバーサル: ディレクトリ外への脱出）を拒否し、
// "@scope/name" か "name" の形式だけを受け付ける。
const NpmPackageNameSchema = z
  .string()
  .refine(
    (name) => !name.includes('..') && !name.includes('//'),
    'Package name cannot contain path traversal patterns',
  )
  .refine((name) => {
    const scopedPackageRegex = /^@[a-z0-9][a-z0-9-._]*\/[a-z0-9][a-z0-9-._]*$/;
    const regularPackageRegex = /^[a-z0-9][a-z0-9-._]*$/;
    return scopedPackageRegex.test(name) || regularPackageRegex.test(name);
  }, 'Invalid npm package name format');

const gitSha = z
  .string()
  .length(40)
  .regex(
    /^[a-f0-9]{40}$/,
    'Must be a full 40-character lowercase git commit SHA',
  );

// 【補足】SHA-256 の 16 進文字列（64 桁）。大文字も受け付け、transform で小文字に統一して比較しやすくする。
export const Sha256HexSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{64}$/, 'Must be a 64-character hex SHA256 digest')
  .transform((hex) => hex.toLowerCase());

export const PluginSourceSchema = z.union([
  RelativePath.describe('Path relative to marketplace root'),
  z.object({
    source: z.literal('archive'),
    url: z.string().url().describe('Direct download URL of the plugin ZIP'),
    sha256: Sha256HexSchema.describe('SHA256 of the raw ZIP bytes'),
  }),
  z.object({
    source: z.literal('npm'),
    package: NpmPackageNameSchema.or(z.string()).describe('NPM package name'),
    version: z.string().optional().describe('Version or version range'),
    registry: z.string().url().optional().describe('Custom NPM registry URL'),
  }),
  z.object({
    source: z.literal('pip'),
    package: z.string().describe('Python package name as it appears on PyPI'),
    version: z
      .string()
      .optional()
      .describe('Version specifier (e.g., ==1.0.0, >=2.0.0, <3.0.0)'),
    registry: z.string().url().optional().describe('Custom PyPI registry URL'),
  }),
  z.object({
    source: z.literal('url'),
    url: z.string().describe('Full git repository URL'),
    ref: z.string().optional().describe('Git branch or tag'),
    sha: gitSha.optional().describe('Specific commit SHA'),
  }),
  z.object({
    source: z.literal('github'),
    repo: z.string().describe('GitHub repository in owner/repo format'),
    ref: z.string().optional().describe('Git branch or tag'),
    sha: gitSha.optional().describe('Specific commit SHA'),
  }),
  z.object({
    source: z.literal('git-subdir'),
    url: z.string().describe('Git repository URL'),
    path: z.string().min(1).describe('Subdirectory within the repo'),
    ref: z.string().optional().describe('Git branch or tag'),
    sha: gitSha.optional().describe('Specific commit SHA'),
  }),
]);

/**
 * Check if a plugin source is a local path (stored in marketplace directory).
 * （プラグインの取得元がローカルパス（マーケットプレイスのディレクトリ内に置かれている）かを調べる）
 * 【補足】戻り値の型 `source is string` は型述語。true のとき呼び出し側で source が string 型に絞り込まれる。
 */
export function isLocalPluginSource(source: PluginSource): source is string {
  return typeof source === 'string' && source.startsWith('./');
}

// ---------------------------------------------------------------------------
// Marketplace source
// （マーケットプレイスの取得元）
// 【補足】z.discriminatedUnion('source', [...]) は source プロパティの値で分岐するユニオン。
// url（marketplace.json の直接 URL）/ github / git / npm / file / directory に加え、
// hostPattern・pathPattern は strictKnownMarketplaces（許可するマーケットプレイスの制限）で使う照合用パターン、
// settings は設定ファイル内にインラインで書かれたマーケットプレイス。
// ---------------------------------------------------------------------------

export const MarketplaceSourceSchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('url'),
    url: z.string().url().describe('Direct URL to marketplace.json'),
    headers: z
      .record(z.string(), z.string())
      .optional()
      .describe('Custom HTTP headers'),
  }),
  z.object({
    source: z.literal('github'),
    repo: z.string().describe('GitHub repository in owner/repo format'),
    ref: z.string().optional().describe('Git branch or tag'),
    path: z
      .string()
      .optional()
      .describe(
        'Path within repo: a directory containing marketplace.json, or full path to a .json file',
      ),
    sparsePaths: z
      .array(z.string())
      .optional()
      .describe('Sparse-checkout paths for monorepo support'),
  }),
  z.object({
    source: z.literal('git'),
    url: z.string().describe('Full git repository URL'),
    ref: z.string().optional().describe('Git branch or tag'),
    path: z
      .string()
      .optional()
      .describe(
        'Path within repo: a directory containing marketplace.json, or full path to a .json file',
      ),
    sparsePaths: z
      .array(z.string())
      .optional()
      .describe('Sparse-checkout paths for monorepo support'),
  }),
  z.object({
    source: z.literal('npm'),
    package: NpmPackageNameSchema.describe(
      'NPM package containing marketplace.json',
    ),
  }),
  z.object({
    source: z.literal('file'),
    path: z.string().describe('Local file path to marketplace.json'),
  }),
  z.object({
    source: z.literal('directory'),
    path: z.string().describe('Local directory containing plugin marketplace'),
  }),
  z.object({
    source: z.literal('hostPattern'),
    hostPattern: z
      .string()
      .min(1)
      .describe('Regex pattern for host-matching in strictKnownMarketplaces'),
  }),
  z.object({
    source: z.literal('pathPattern'),
    pathPattern: z
      .string()
      .min(1)
      .describe('Regex pattern for filesystem path matching'),
  }),
  z.object({
    source: z.literal('settings'),
    name: z.string().min(1).describe('Inline marketplace name'),
    plugins: z.array(z.unknown()).describe('Inline plugin entries'),
    owner: PluginAuthorSchema.optional().describe('Marketplace maintainer'),
  }),
]);

/**
 * Whether a marketplace source points at a local filesystem path.
 * （マーケットプレイスの取得元がローカルのファイルシステム上のパスを指しているか）
 * 【補足】`Extract<Union, {source: 'file' | 'directory'}>` はユニオンから条件に合う型だけを取り出す組み込み型。
 */
export function isLocalMarketplaceSource(
  source: MarketplaceSource,
): source is Extract<MarketplaceSource, { source: 'file' | 'directory' }> {
  return source.source === 'file' || source.source === 'directory';
}

// ---------------------------------------------------------------------------
// Marketplace entry (a plugin listing in a marketplace)
// （マーケットプレイスのエントリ: マーケットプレイスに掲載された 1 プラグイン分）
// 【補足】マニフェストの全項目を省略可能にした上で（partial）、name・source を必須にし、
// category/tags/strict を追加（extend）している。strict が false なら、プラグインフォルダに plugin.json が
// 無くてもマーケットプレイスのエントリ自体をマニフェストとして使う。
// ---------------------------------------------------------------------------

export const PluginMarketplaceEntrySchema =
  PluginManifestSchema.partial().extend({
    name: z
      .string()
      .min(1, 'Plugin name cannot be empty')
      .refine((name) => !name.includes(' '), {
        message: 'Plugin name cannot contain spaces',
      })
      .describe('Unique identifier matching the plugin name'),
    source: PluginSourceSchema.describe('Where to fetch the plugin from'),
    category: z.string().optional().describe('Category for organizing plugins'),
    tags: z
      .array(z.string())
      .optional()
      .describe('Tags for searchability and discovery'),
    strict: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        'Require plugin manifest in the plugin folder. If false, marketplace entry provides the manifest.',
      ),
  });

// ---------------------------------------------------------------------------
// Marketplace manifest (marketplace.json)
// （マーケットプレイスのマニフェスト marketplace.json）
// ---------------------------------------------------------------------------

export const PluginMarketplaceSchema = z.object({
  name: MarketplaceNameSchema,
  owner: PluginAuthorSchema.describe('Marketplace maintainer information'),
  plugins: z
    .array(PluginMarketplaceEntrySchema)
    .describe('Collection of available plugins'),
  forceRemoveDeletedPlugins: z
    .boolean()
    .optional()
    .describe(
      'When true, plugins removed from this marketplace will be automatically uninstalled',
    ),
  metadata: z
    .object({
      pluginRoot: z
        .string()
        .optional()
        .describe('Base path for relative plugin sources'),
      version: z.string().optional().describe('Marketplace version'),
      description: z.string().optional().describe('Marketplace description'),
    })
    .optional()
    .describe('Optional marketplace metadata'),
  allowCrossMarketplaceDependenciesOn: z
    .array(z.string())
    .optional()
    .describe(
      'Marketplace names whose plugins may be auto-installed as dependencies.',
    ),
});

// ---------------------------------------------------------------------------
// Installed plugins state
// （インストール済みプラグインの状態ファイル）
// 【補足】V1: 1 プラグイン ID に 1 件の記録（InstalledPluginSchema）。IDE 製品が書く共有ファイルの形式。
// V2: 1 プラグイン ID にスコープ別のエントリ配列（PluginInstallationEntrySchema）。CLI 専用ファイルの形式。
// スコープ: managed（企業配布）/ user（ユーザー全体）/ project（プロジェクト共有）/ local（プロジェクト内の個人用）。
// ---------------------------------------------------------------------------

export const PluginScopeSchema = z.enum([
  'managed',
  'user',
  'project',
  'local',
]);

export const InstalledPluginSchema = z.object({
  version: z.string().describe('Currently installed version'),
  installedAt: z.string().describe('ISO 8601 timestamp of installation'),
  lastUpdated: z
    .string()
    .optional()
    .describe('ISO 8601 timestamp of last update'),
  installPath: z
    .string()
    .describe('Absolute path to the installed plugin directory'),
  gitCommitSha: z
    .string()
    .optional()
    .describe('Git commit SHA for git-based plugins'),
});

export const PluginInstallationEntrySchema = z.object({
  scope: PluginScopeSchema.describe('Installation scope'),
  projectPath: z
    .string()
    .optional()
    .describe('Project path (required for project/local scopes)'),
  installPath: z
    .string()
    .describe('Absolute path to the versioned plugin directory'),
  version: z.string().optional().describe('Currently installed version'),
  installedAt: z
    .string()
    .optional()
    .describe('ISO 8601 timestamp of installation'),
  lastUpdated: z
    .string()
    .optional()
    .describe('ISO 8601 timestamp of last update'),
  gitCommitSha: z
    .string()
    .optional()
    .describe('Git commit SHA for git-based plugins'),
  // Enterprise plugin (scope=managed) metadata. All optional; only populated
  // on managed entries.
  // エンタープライズプラグイン（scope=managed）用のメタデータ。すべて省略可能で、managed のエントリにだけ設定される。
  orgId: z
    .string()
    .optional()
    .describe('Organization ID this enterprise plugin belongs to'),
  displayName: z
    .string()
    .optional()
    .describe('Human-readable display name for enterprise plugins'),
  userVisible: z
    .boolean()
    .optional()
    .describe(
      'Whether this enterprise plugin appears in user-facing plugin lists. Persisted entry: missing → treated as visible (true).',
    ),
  userCanDisable: z
    .boolean()
    .optional()
    .describe(
      'Whether the user is allowed to disable this enterprise plugin. Persisted entry: missing → treated as user-toggleable (true).',
    ),
  fileHash: z
    .string()
    .optional()
    .describe(
      'Stored as "sha256:..." string from the API; used for hash diff on next sync',
    ),
  fileSize: z
    .number()
    .optional()
    .describe('Downloaded zip size in bytes (informational)'),
})
  // Preserve unknown, sibling-owned fields (e.g. the IDE's `source` marker) on
  // load so a subsequent whole-state rewrite in `saveInstalledPluginsToDisk`
  // doesn't silently drop them. Without this, Zod's default strip discards any
  // field the CLI doesn't model, permanently losing it on the next
  // install/uninstall/update.
  // 兄弟製品が所有する未知のフィールド（例: IDE の `source` マーカー）を読み込み時に保持する。
  // こうすると、後で `saveInstalledPluginsToDisk` が状態全体を書き直しても黙って消えない。
  // これが無いと、zod の既定の除去動作で CLI がモデル化していないフィールドが捨てられ、
  // 次のインストール/アンインストール/更新でそれが永久に失われてしまう。
  .passthrough();

export const InstalledPluginsFileSchemaV1 = z.object({
  version: z.literal(1).describe('Schema version 1'),
  plugins: z
    .record(PersistedPluginIdSchema, InstalledPluginSchema)
    .describe('Map of plugin IDs to their installation metadata'),
});

export const InstalledPluginsFileSchemaV2 = z.object({
  version: z.literal(2).describe('Schema version 2'),
  plugins: z
    .record(PersistedPluginIdSchema, z.array(PluginInstallationEntrySchema))
    .describe('Map of plugin IDs to arrays of installation entries'),
});

export const InstalledPluginsFileSchema = z.union([
  InstalledPluginsFileSchemaV1,
  InstalledPluginsFileSchemaV2,
]);

// ---------------------------------------------------------------------------
// Known marketplaces state
// （登録済みマーケットプレイスの状態 known_marketplaces.json: 名前 → 取得元・ローカルキャッシュ位置・更新日時）
// ---------------------------------------------------------------------------

export const KnownMarketplaceSchema = z.object({
  source: MarketplaceSourceSchema.describe(
    'Where to fetch the marketplace from',
  ),
  installLocation: z
    .string()
    .describe('Local cache path where marketplace manifest is stored'),
  lastUpdated: z
    .string()
    .describe('ISO 8601 timestamp of last marketplace refresh'),
  autoUpdate: z
    .boolean()
    .optional()
    .describe(
      'Whether to automatically refresh this marketplace data and update its installed plugins in the background. Declared source changes are still reconciled at startup.',
    ),
});

export const KnownMarketplacesFileSchema = z.record(
  z.string(),
  KnownMarketplaceSchema,
);



// ---------------------------------------------------------------------------
// Inferred types
// （スキーマから推論した型）
// 【補足】z.infer<typeof XxxSchema> はスキーマから TypeScript の型を自動生成する。スキーマを変えれば
// 型も追従するので、検証ルールと型定義が食い違わない。
// ---------------------------------------------------------------------------

export type CommandMetadata = z.infer<typeof CommandMetadataSchema>;
export type MarketplaceSource = z.infer<typeof MarketplaceSourceSchema>;
export type PluginAuthor = z.infer<typeof PluginAuthorSchema>;
export type PluginSource = z.infer<typeof PluginSourceSchema>;
export type PluginManifest = z.infer<typeof PluginManifestSchema>;
export type PluginMarketplace = z.infer<typeof PluginMarketplaceSchema>;
export type PluginMarketplaceEntry = z.infer<
  typeof PluginMarketplaceEntrySchema
>;
export type PluginId = z.infer<typeof PluginIdSchema>;
export type PluginScope = z.infer<typeof PluginScopeSchema>;
export type PluginInstallationEntry = z.infer<
  typeof PluginInstallationEntrySchema
>;
export type KnownMarketplacesFile = z.infer<typeof KnownMarketplacesFileSchema>;

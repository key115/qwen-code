/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル機能全体で共有する型（SkillLevel, SkillConfig など）、
// SKILL.md フロントマターの個別フィールドのパーサー（parseModelField, parsePathsField 等）、
// スキル名の検証・正規化ヘルパー、エラー型 SkillError を定義する。
// 主な利用元: skill-manager.ts、skill-load.ts（拡張機能スキルの解析）、tools/skill.ts（SkillTool）、
// config/config.ts（isSkillEnabled での skillRestrictionNames 等）。
import type { HookDefinition, HookEventName } from '../hooks/types.js';

/**
 * Represents the storage level for a skill configuration.
 * - 'project': Stored in `.qwen/skills/` within the project directory
 * - 'user': Stored in `~/.qwen/skills/` in the user's home directory
 * - 'extension': Provided by an installed extension
 * - 'bundled': Built-in skills shipped with qwen-code
 *
 * 日本語
 * スキル設定の保存レベルを表す。
 * - 'project': プロジェクトディレクトリ内の `.qwen/skills/` に保存
 * - 'user': ユーザーのホームディレクトリの `~/.qwen/skills/` に保存
 * - 'extension': インストール済みの拡張機能が提供
 * - 'bundled': qwen-code に同梱された組み込みスキル
 * 【補足】文字列リテラルのユニオン型。Java の enum に近い役割だが、実行時はただの文字列。
 */
export type SkillLevel = 'project' | 'user' | 'extension' | 'bundled';

/**
 * Hooks configuration for a skill.
 * Maps hook event names to hook definitions.
 *
 * 日本語
 * スキルのフック設定。フックイベント名 → フック定義の配列への対応。
 * 【補足】`Partial<Record<K, V>>` は「K の各キーを任意プロパティとして持つオブジェクト型」。
 */
export type SkillHooksSettings = Partial<
  Record<HookEventName, HookDefinition[]>
>;

/**
 * Core configuration for a skill as stored in SKILL.md files.
 * Each skill directory contains a SKILL.md file with YAML frontmatter
 * containing metadata, followed by markdown content describing the skill.
 *
 * 日本語
 * SKILL.md ファイルに保存されるスキルの中核設定。各スキルディレクトリには SKILL.md があり、
 * メタデータを含む YAML フロントマターの後に、スキルを説明する Markdown 本文が続く。
 * 【補足】`?` 付きプロパティは省略可能（値は undefined になりうる）。
 */
export interface SkillConfig {
  /** Unique name identifier for the skill （スキルの一意な識別名） */
  name: string;

  /** Human-readable description of what this skill provides （このスキルが何を提供するかの人間向け説明） */
  description: string;

  /**
   * Optional list of tools to auto-approve while this skill is active.
   *
   * Each entry is a permission rule string in the same syntax as
   * `settings.json` `permissions.allow` — e.g. `Bash(git *)`, `Edit`, `Read`,
   * `mcp__server__tool`. When the skill is invoked (via the model Skill-tool or
   * a user `/<skill>` slash command), each entry is added as a session-scoped
   * allow rule, so matching tool calls are auto-approved instead of prompting.
   *
   * This is an additive grant only: it never hides or restricts the tools the
   * model can see, and since #10075 `permissions.allow` no longer affects
   * registration at all. A tool the `settings.tools.eager` allowlist omits
   * stays deferred — registered, inspectable via `tool_search`, invokable via
   * `tool_call` — regardless of this grant. An eager-by-default tool omitted by `tools.eager` needs its
   * name added plus a restart; a tool deferred by default needs
   * `tools.visible` instead (#9827).
   * Malformed entries are ignored. See `applySkillAllowedTools`.
   *
   * 日本語
   * このスキルがアクティブな間、自動承認するツールの任意リスト。
   *
   * 各要素は `settings.json` の `permissions.allow` と同じ構文の権限ルール文字列
   * （例: `Bash(git *)`、`Edit`、`Read`、`mcp__server__tool`）。スキルが呼び出されると
   * （モデルの Skill ツール経由でも、ユーザーの `/<skill>` スラッシュコマンド経由でも）、各要素が
   * セッションスコープの allow ルールとして追加され、一致するツール呼び出しは確認なしで自動承認される。
   *
   * これは追加的な許可のみであり、モデルから見えるツールを隠したり制限したりはしない。
   * また #10075 以降、`permissions.allow` はツール登録にまったく影響しない。
   * `settings.tools.eager` の許可リストに含まれないツールは、この許可に関係なく遅延（deferred）のまま —
   * 登録済みで `tool_search` で調べられ、`tool_call` で呼び出せる — となる。
   * デフォルトで eager なツールが `tools.eager` から漏れている場合は名前の追加と再起動が必要で、
   * デフォルトで遅延されるツールには代わりに `tools.visible` が必要（#9827）。
   * 不正な要素は無視される。`applySkillAllowedTools` を参照。
   */
  allowedTools?: string[];

  /**
   * Hooks to register when this skill is invoked.
   * Hooks are registered as session-scoped hooks that persist
   * for the duration of the session.
   *
   * 日本語
   * このスキルが呼び出されたときに登録するフック。
   * フックはセッションスコープのフックとして登録され、セッションの間ずっと有効。
   */
  hooks?: SkillHooksSettings;
  /**
   * Optional model override for this skill's execution.
   * Uses the same selector syntax as subagent model selectors:
   * `fast`, bare model ID (e.g., `qwen-coder-plus`),
   * `authType:modelId` for cross-provider, or omitted/`inherit`
   * to use the session model.
   *
   * 日本語
   * このスキルの実行時に使うモデルの任意の上書き指定。サブエージェントのモデル指定と同じ構文:
   * `fast`、素のモデル ID（例: `qwen-coder-plus`）、別プロバイダーなら `authType:modelId`、
   * 省略または `inherit` ならセッションのモデルを使う。
   */
  model?: string;

  /**
   * Storage level - determines where the configuration file is stored
   * （保存レベル — 設定ファイルがどこに保存されているかを決める）
   */
  level: SkillLevel;

  /**
   * Absolute path to the skill directory containing SKILL.md
   * （SKILL.md を含むスキルディレクトリの絶対パス）
   * 【注意: 実装との差異】skill-manager.ts の parseSkillContent() では SKILL.md ファイル自体のパスが
   * 入り、ディレクトリは skillRoot（= path.dirname(filePath)）に入る。
   */
  filePath: string;

  /**
   * Absolute path to the skill root directory (directory containing SKILL.md).
   * Used to set QWEN_SKILL_ROOT environment variable for skill hooks.
   * （スキルのルートディレクトリ＝SKILL.md を含むディレクトリの絶対パス。
   * スキルのフック実行時に QWEN_SKILL_ROOT 環境変数を設定するのに使う。）
   */
  skillRoot?: string;

  /**
   * The markdown body content from SKILL.md (after the frontmatter)
   * （SKILL.md の Markdown 本文。フロントマターより後の部分）
   */
  body: string;

  /**
   * For extension-level skills: the canonical name of the providing extension
   * （extension レベルのスキルの場合: 提供元拡張機能の正規名）
   */
  extensionName?: string;

  /** Discovery parser used for an Agent Plugins v1 Skill. （Agent Plugins v1 形式のスキルに使った探索パーサーの種別） */
  extensionSkillFormat?: 'agent-plugins-v1';

  /**
   * For extension-level skills: the localized display name of the providing
   * extension. Presentation only; never use this field as an identity.
   * （extension レベルのスキルの場合: 提供元拡張機能のローカライズ済み表示名。
   * 表示専用であり、識別子として使ってはならない。）
   */
  extensionDisplayName?: string;

  /**
   * The name exactly as written in this skill's SKILL.md frontmatter. For an
   * extension skill, `name` is the registry identity
   * (`<extensionName>:<authoredName>`) and this is the authored part.
   *
   * Absent wherever there is only one spelling: every non-extension skill, and
   * the manifest's own rows (`extension.skills[]`), which are never qualified.
   * Registration sets it on every extension registry row, so for those rows the
   * two spellings never coincide.
   *
   * Never recovered by splitting `name`: `SKILL_NAME_PATTERN` admits `:`, so
   * an author may write `rust:chat` inside `rust`, and that skill's authored
   * name is `rust:chat`, not `chat`.
   *
   * 日本語
   * このスキルの SKILL.md フロントマターに書かれたとおりの名前。拡張機能のスキルでは、`name` は
   * レジストリ上の識別名（`<extensionName>:<authoredName>`）で、こちらは作者が書いた部分になる。
   *
   * 表記が 1 つしかない場合は存在しない（undefined）: 拡張機能以外のすべてのスキル、および
   * マニフェスト自身の行（`extension.skills[]`、これは決して修飾されない）。
   * 登録処理は拡張機能のレジストリ行すべてにこれを設定するので、それらの行では 2 つの表記が一致することはない。
   *
   * `name` を分割して復元してはならない: `SKILL_NAME_PATTERN` は `:` を許すので、作者は拡張機能
   * `rust` の中で `rust:chat` と書くことができ、そのスキルの作者表記名は `chat` ではなく `rust:chat` になる。
   */
  authoredName?: string;

  /**
   * Argument hint shown after the slash command name in completion menus.
   * Parsed from the `argument-hint` frontmatter field in SKILL.md.
   * （補完メニューでスラッシュコマンド名の後ろに表示される引数のヒント。
   * SKILL.md の `argument-hint` フロントマターから解析される。）
   */
  argumentHint?: string;

  /**
   * Describes when to invoke this skill — shown to the model in the SkillTool
   * description so it can decide whether to use it. Parsed from the
   * `when_to_use` frontmatter field in SKILL.md.
   * （このスキルをいつ呼び出すべきかの説明。モデルが使うかどうか判断できるよう SkillTool の
   * 説明文に表示される。SKILL.md の `when_to_use` フロントマターから解析される。）
   */
  whenToUse?: string;

  /**
   * When true, the skill is hidden from the model's SkillTool listing and
   * cannot be invoked by the model. Only the user can trigger it via
   * `/<skill-name>`. Parsed from the `disable-model-invocation` frontmatter
   * field in SKILL.md.
   * （true のとき、スキルはモデルの SkillTool 一覧から隠され、モデルは呼び出せない。
   * ユーザーだけが `/<skill-name>` で起動できる。`disable-model-invocation` フロントマターから解析される。）
   */
  disableModelInvocation?: boolean;

  /**
   * Whether users can invoke this skill directly via `/<skill-name>`.
   * Defaults to true. Parsed from the `user-invocable` frontmatter field in
   * SKILL.md.
   * （ユーザーが `/<skill-name>` で直接呼び出せるか。既定は true。
   * `user-invocable` フロントマターから解析される。）
   */
  userInvocable?: boolean;

  /**
   * Optional glob patterns that gate when this skill is offered to the model.
   * When present and non-empty, the skill is a "conditional skill": it stays
   * out of the SkillTool listing until a tool invocation touches a file path
   * matching one of these patterns, at which point the skill is activated for
   * the rest of the session. Patterns are resolved relative to the project
   * root and matched via picomatch. Parsed from the `paths` frontmatter field.
   *
   * 日本語
   * このスキルをいつモデルに提示するかを制御する任意の glob パターン。
   * 存在し空でなければ、そのスキルは「条件付きスキル（conditional skill）」になる:
   * ツール呼び出しがこれらのパターンのいずれかに一致するファイルパスに触れるまで SkillTool の
   * 一覧には出ず、触れた時点でセッションの残り期間アクティブになる。パターンはプロジェクトルート
   * 基準で解決され、picomatch で照合される。`paths` フロントマターから解析される。
   */
  paths?: string[];

  /**
   * Optional display priority for this skill. Higher values sort first in
   * the skill listing. Parsed from the `priority` frontmatter field in
   * SKILL.md. When omitted, treated as 0; ties fall back to alphabetical order.
   * （このスキルの任意の表示優先度。値が大きいほどスキル一覧で先に並ぶ。`priority` フロントマターから
   * 解析される。省略時は 0 として扱い、同値ならアルファベット順になる。）
   */
  priority?: number;
}

/**
 * Runtime configuration for a skill when it's being actively used.
 * Extends SkillConfig with additional runtime-specific fields.
 * （スキルを実際に使っているときの実行時設定。SkillConfig に実行時固有のフィールドを加えたもの。）
 * 【注意: 実装との差異】現状は SkillConfig の単なる型エイリアスで、追加フィールドは無い。
 */
export type SkillRuntimeConfig = SkillConfig;

/**
 * Parse the `model` field from skill frontmatter.
 * Returns `undefined` for omitted, empty, or "inherit" values.
 * （スキルのフロントマターから `model` フィールドを解析する。
 * 省略・空文字・"inherit" の場合は `undefined` を返す。文字列以外なら例外。）
 */
export function parseModelField(
  frontmatter: Record<string, unknown>,
): string | undefined {
  const raw = frontmatter['model'];
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new Error('"model" must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'inherit') {
    return undefined;
  }
  return trimmed;
}

/**
 * Parse the `user-invocable` field from skill frontmatter.
 * Returns `undefined` when omitted or set to an invalid value, preserving the
 * command-layer default that skills are user-invocable unless explicitly
 * disabled.
 *
 * 日本語
 * スキルのフロントマターから `user-invocable` フィールドを解析する。
 * 省略時や不正な値のときは `undefined` を返し、「明示的に無効化されない限りユーザーが呼び出せる」
 * というコマンド層の既定を保つ。真偽値と文字列 'true'/'false' の両方を受け付ける。
 */
export function parseUserInvocableField(
  frontmatter: Record<string, unknown>,
): boolean | undefined {
  const raw = frontmatter['user-invocable'];
  if (raw === undefined) {
    return undefined;
  }
  if (raw === true || raw === 'true') {
    return true;
  }
  if (raw === false || raw === 'false') {
    return false;
  }
  return undefined;
}

/**
 * Parse the `paths` field from skill frontmatter into normalized glob
 * patterns. Returns `undefined` when the field is omitted, explicitly
 * `null` (YAML `paths:` with no value), an empty array, or contains only
 * blank entries — those cases all mean "no path gating, treat as
 * unconditional". Throws only when `paths` is present with a clearly
 * wrong shape (e.g. a scalar string or an object).
 *
 * 日本語
 * スキルのフロントマターの `paths` フィールドを正規化済みの glob パターン配列に解析する。
 * フィールドが省略されている、明示的に `null`（値の無い YAML の `paths:`）、空配列、または空白要素しか
 * 無い場合は `undefined` を返す — これらはすべて「パスによる制限なし＝無条件スキルとして扱う」の意味。
 * 例外を投げるのは、`paths` が明らかに誤った形（例: スカラー文字列やオブジェクト）で存在する場合のみ。
 * 【補足】加えて、絶対パスや `..` でプロジェクト外へ出るパターンも例外にする（下のループ参照）。
 */
export function parsePathsField(
  frontmatter: Record<string, unknown>,
): string[] | undefined {
  const raw = frontmatter['paths'];
  // YAML `paths:` with no value parses to `null`. Accept it the same way
  // we accept omission, matching the leniency of `argumentHint` and
  // `whenToUse`. Without this branch the whole skill is dropped via a
  // parse error rather than gracefully falling back to unconditional.
  //
  // 日本語
  // 値の無い YAML の `paths:` は `null` に解析される。これを省略と同様に受け入れ、
  // `argumentHint` や `whenToUse` と同じ寛容さに合わせる。この分岐が無いと、無条件スキルへ
  // 穏当にフォールバックするのではなく、解析エラーでスキル全体が捨てられてしまう。
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error('"paths" must be an array of glob patterns');
  }
  const cleaned = raw.map((p) => String(p).trim()).filter((p) => p.length > 0);
  // Surface obvious silent-failures at parse time. Without these the
  // skill loads fine but its globs never match anything: the activation
  // registry resolves candidates against the project root, normalizes
  // backslashes to forward slashes, and rejects anything outside the
  // project. An author who writes `paths: ['/etc/passwd']`,
  // `['../*.ts']`, `['./../*.ts']`, `['src/../../**']`, or the
  // Windows-shaped `['C:\\repo\\src\\**']` would otherwise see the
  // skill in `/skills` and never understand why it never activates
  // from the model side. Use a normalize-then-segment-walk check so
  // every form of "absolute" or "escapes-root" gets caught at parse:
  //
  //   1. Normalize backslashes to forward slashes (so Windows-style
  //      `..\foo` collapses to `../foo` for analysis).
  //   2. Reject anything starting with `/` (POSIX absolute) or
  //      matching `^[A-Za-z]:` (Windows drive letter).
  //   3. Reject any path segment equal to `..` (catches `../`,
  //      `./../`, `src/../../**`, etc.). Segment-based — substring
  //      checks would false-positive on things like `..bar` (a real
  //      filename starting with two dots).
  //
  // 日本語
  // 気づきにくい「黙った失敗」を解析時点で表に出す。これが無いと、スキルは問題なく読み込まれるのに
  // その glob が何にも一致しない: アクティベーションレジストリは候補をプロジェクトルート基準で解決し、
  // バックスラッシュをスラッシュに正規化し、プロジェクト外のものはすべて拒否するからだ。
  // `paths: ['/etc/passwd']`、`['../*.ts']`、`['./../*.ts']`、`['src/../../**']`、あるいは
  // Windows 形式の `['C:\\repo\\src\\**']` と書いた作者は、`/skills` ではスキルが見えるのに、
  // なぜモデル側から一度もアクティブにならないのか理解できないままになる。
  // 正規化してからセグメント単位で調べる方式で、あらゆる形の「絶対パス」「ルート脱出」を解析時に捕まえる:
  //
  //   1. バックスラッシュをスラッシュに正規化する（Windows 形式の `..\foo` を分析用に `../foo` にまとめる）。
  //   2. `/` で始まるもの（POSIX の絶対パス）や `^[A-Za-z]:`（Windows のドライブレター）に一致するものを拒否する。
  //   3. `..` と等しいパスセグメントを含むものを拒否する（`../`、`./../`、`src/../../**` などを捕捉）。
  //      セグメント単位で判定する — 部分文字列での判定だと `..bar`（ドット 2 つで始まる実在のファイル名）
  //      のようなものを誤検知してしまう。
  for (const pattern of cleaned) {
    const normalized = pattern.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(
        `"paths" entry "${pattern}" looks absolute; patterns are project-root-relative — drop the leading slash / drive letter`,
      );
    }
    const segments = normalized.split('/');
    if (segments.some((seg) => seg === '..')) {
      throw new Error(
        `"paths" entry "${pattern}" contains a ".." segment that escapes the project root; patterns must stay within the project`,
      );
    }
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Allowed-character set for skill names. Names flow into multiple
 * trust-relevant sinks: the `<available_skills>` description (consumed by
 * the model), the `<system-reminder>` emitted on path activation, the
 * SkillTool schema's enum, and various UI listings. Rejecting structurally
 * unsafe characters at parse time is more reliable than escaping at every
 * sink.
 *
 * Charset uses Unicode property classes so non-ASCII names (CJK, Cyrillic,
 * accented Latin, etc.) keep working — the original `[a-zA-Z0-9_:.-]+`
 * silently dropped any such skill on upgrade, which is a real
 * backwards-compat regression for the project's CJK userbase. The
 * structurally unsafe characters (`<>/\"'\n\r\t`, whitespace) are still
 * out, which is the actual injection vector this guards against.
 *
 * 日本語
 * スキル名に使える文字の集合。名前は信頼性に関わる複数の出力先に流れ込む: `<available_skills>` の
 * 説明文（モデルが読む）、パスアクティベーション時に出す `<system-reminder>`、SkillTool スキーマの enum、
 * そして各種 UI 一覧。構造的に危険な文字を解析時に拒否するほうが、出力先ごとにエスケープするより確実である。
 *
 * 文字集合には Unicode プロパティクラスを使い、非 ASCII の名前（CJK、キリル文字、アクセント付きラテン文字等）
 * も使えるようにしている — 元の `[a-zA-Z0-9_:.-]+` ではアップグレード時にそうしたスキルが黙って捨てられ、
 * プロジェクトの CJK ユーザーにとって実際の後方互換性の後退だった。構造的に危険な文字
 * （`<>/\"'\n\r\t`、空白）は引き続き除外しており、これが本当に防ぎたいインジェクション経路である。
 * 【補足】`\p{L}` は任意の言語の文字、`\p{N}` は数字。`u` フラグで Unicode モードになる。
 */
export const SKILL_NAME_PATTERN = /^[\p{L}\p{N}_:.-]+$/u;

/**
 * Parse the `allowedTools` field from skill frontmatter.
 * Returns `undefined` when the field is omitted. Throws when the field is
 * present but not an array.
 * （スキルのフロントマターから `allowedTools` フィールドを解析する。省略時（null 含む）は `undefined` を返し、
 * 存在するが配列でなければ例外を投げる。各要素は文字列化する。）
 */
export function parseAllowedToolsField(
  frontmatter: Record<string, unknown>,
): string[] | undefined {
  const raw = frontmatter['allowedTools'];
  if (raw == null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error('"allowedTools" must be an array');
  }
  return raw.map(String);
}

/**
 * Validate that a skill `name` is safe to embed into prompts and reminders
 * verbatim. Throws with a descriptive message if not — the surrounding
 * parser converts this into a `parseErrors` entry and skips the skill,
 * matching the existing "missing field" / "wrong type" error behavior.
 *
 * 日本語
 * スキルの `name` がプロンプトやリマインダーにそのまま埋め込んでも安全かを検証する。安全でなければ
 * 説明付きの例外を投げる — 周囲のパーサーがそれを `parseErrors` のエントリに変換してスキルを読み飛ばし、
 * 既存の「フィールド欠落」「型の誤り」エラーと同じ振る舞いになる。
 */
export function validateSkillName(name: string): void {
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(
      `"name" must match ${SKILL_NAME_PATTERN} (letters, digits, _, :, ., -); got "${name}"`,
    );
  }
}

/**
 * The registry identity of an extension skill: the extension's name, `:`, and
 * the authored name.
 *
 * Built only by concatenation from the manifest that owns the skill, never
 * parsed back apart — `SKILL_NAME_PATTERN` admits `:`, so an author may write
 * `rust:chat` inside `rust` and that skill's authored name is `rust:chat`,
 * not `chat`. The authored spelling is carried alongside as
 * `SkillConfig.authoredName`.
 *
 * 日本語
 * 拡張機能スキルのレジストリ上の識別名: 拡張機能名、`:`、作者表記名を連結したもの。
 *
 * スキルを所有するマニフェストからの連結でのみ組み立て、決して分解し直さない — `SKILL_NAME_PATTERN` は
 * `:` を許すので、作者は `rust` 内で `rust:chat` と書くことができ、そのスキルの作者表記名は `chat` ではなく
 * `rust:chat` になる。作者表記は `SkillConfig.authoredName` として別に保持される。
 * 【補足】例: qualifySkillName('rust', 'pdf') → 'rust:pdf'。skill-manager.ts の listSkillsAtLevel() で使用。
 */
export function qualifySkillName(
  extensionName: string,
  authoredName: string,
): string {
  return `${extensionName}:${authoredName}`;
}

/**
 * Every spelling a restriction must match to keep biting after an extension
 * skill gained its prefix. A restriction is an entry that can only remove
 * capability: `skills.disabled`, `skills.defaultDisabled`,
 * `slashCommands.disabled`.
 *
 * Deny-by-default: a pre-existing `skills.disabled: ['pdf']` still blocks
 * `rust:pdf`. A rename that silently un-blocked it would be a capability grant
 * delivered by an unrelated code change.
 *
 * Grants are the opposite case and are deliberately not covered here:
 * `skills.enabled` matches the registry identity only, so a legacy bare entry
 * opens nothing.
 *
 * The returned spellings are normalized the way every settings list is
 * (`trim().toLowerCase()`), so they are for matching only and must not be
 * reused for display. Order is canonical identity first, authored second.
 *
 * 日本語
 * 拡張機能スキルに接頭辞が付いた後も制限が効き続けるために、制限が一致すべきすべての表記。
 * ここでいう制限とは、機能を取り除くことしかできないエントリ: `skills.disabled`、`skills.defaultDisabled`、
 * `slashCommands.disabled`。
 *
 * デフォルト拒否（deny-by-default）: 既存の `skills.disabled: ['pdf']` は引き続き `rust:pdf` をブロックする。
 * 名前の変更が黙ってブロックを解除してしまえば、無関係なコード変更によって権限が付与されることになる。
 *
 * 許可（grant）は逆のケースで、意図的にここでは扱わない: `skills.enabled` はレジストリ識別名にのみ一致するので、
 * 旧来の素の名前のエントリは何も開放しない。
 *
 * 返される表記はすべての設定リストと同じく正規化（`trim().toLowerCase()`）されているので、照合専用であり
 * 表示に再利用してはならない。順序は正規の識別名が先、作者表記が後。
 * 【補足】例: { name: 'rust:pdf', authoredName: 'pdf' } → ['rust:pdf', 'pdf']。
 */
export function skillRestrictionNames(skill: {
  name: string;
  authoredName?: string;
}): string[] {
  const { name, authoredName } = skill;
  const canonical = name.trim().toLowerCase();
  const authored = authoredName?.trim().toLowerCase();
  return authored && authored !== canonical
    ? [canonical, authored]
    : [canonical];
}

/**
 * The authored spelling of a skill name — what the manifest and the workspace
 * extension-skill store key on — for every lookup that reads those views
 * instead of the registry identity.
 *
 * `authoredName` is absent whenever the two spellings are the same, so the
 * fallback is `name`. The fallback is the whole rule and is deliberately not
 * written out per call site: a site that forgets it stops matching the
 * manifest, and for `isInactiveExtensionSkill` the miss reads as "this skill
 * is not inactive", which is a fail-open.
 *
 * 日本語
 * スキル名の作者表記 — マニフェストとワークスペースの拡張スキルストアがキーにしているもの — を返す。
 * レジストリ識別名ではなくそれらのビューを読むすべての検索で使う。
 *
 * 2 つの表記が同じときは `authoredName` が存在しないので、フォールバックは `name` になる。
 * このフォールバックこそがルールのすべてであり、呼び出し箇所ごとに書き下さないよう意図的に関数化している:
 * それを忘れた箇所はマニフェストと一致しなくなり、`isInactiveExtensionSkill` ではその取りこぼしが
 * 「このスキルは非アクティブではない」と読まれてしまう — つまりフェイルオープン（安全側に倒れない失敗）になる。
 */
export function authoredSkillName(skill: {
  name: string;
  authoredName?: string;
}): string {
  return skill.authoredName ?? skill.name;
}

/**
 * Result of a validation operation on a skill configuration.
 * （スキル設定に対する検証処理の結果。）
 */
export interface SkillValidationResult {
  /** Whether the configuration is valid （設定が有効かどうか） */
  isValid: boolean;

  /** Array of error messages if validation failed （検証失敗時のエラーメッセージ配列） */
  errors: string[];

  /** Array of warning messages (non-blocking issues) （警告メッセージ配列。処理は止めない問題） */
  warnings: string[];
}

/**
 * Options for listing skills.
 * （スキル一覧取得のオプション。SkillManager.listSkills() に渡す。）
 */
export interface ListSkillsOptions {
  /** Filter by storage level （保存レベルで絞り込む） */
  level?: SkillLevel;

  /** Force refresh from disk, bypassing cache. Defaults to false. （キャッシュを使わずディスクから強制的に再読み込みする。既定は false） */
  force?: boolean;
}

/**
 * Error thrown when a skill operation fails.
 * （スキル操作が失敗したときに投げられるエラー。code で失敗の種類を区別する。）
 * 【補足】コンストラクタ引数の `readonly code` はパラメータプロパティで、同名の readonly フィールドを
 * 自動的に宣言・代入する TypeScript の省略記法（Java には無い）。
 */
export class SkillError extends Error {
  constructor(
    message: string,
    readonly code: SkillErrorCode,
    readonly skillName?: string,
  ) {
    super(message);
    this.name = 'SkillError';
  }
}

/**
 * Error codes for skill operations.
 * （スキル操作のエラーコード。）
 * 【補足】`as const` 付きのオブジェクトと、同名の型（下の `type SkillErrorCode`）を併用する定番パターン。
 * 値としては SkillErrorCode.PARSE_ERROR のように使え、型としては
 * 'NOT_FOUND' | 'INVALID_CONFIG' | ... の文字列リテラルユニオンになる（TS の enum の代替）。
 */
export const SkillErrorCode = {
  NOT_FOUND: 'NOT_FOUND',
  INVALID_CONFIG: 'INVALID_CONFIG',
  INVALID_NAME: 'INVALID_NAME',
  FILE_ERROR: 'FILE_ERROR',
  PARSE_ERROR: 'PARSE_ERROR',
} as const;

export type SkillErrorCode =
  (typeof SkillErrorCode)[keyof typeof SkillErrorCode];

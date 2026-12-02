// 【補足】このファイルの役割: 「拡張機能（extension）レベル」のスキルを読み込む軽量パーサー。
// - loadSkillsFromDir(): 拡張機能のスキルディレクトリを走査し、各サブディレクトリの SKILL.md を解析する
//   （呼び出し元: packages/core/src/extension/extensionManager.ts）。
// - parseSkillContent(): SKILL.md の文字列（YAML フロントマター + Markdown 本文）を SkillConfig に変換する。
//   拡張機能のほか、bundled-reference.ts（同梱リファレンスの本文取得）、turn-skill-snapshot.ts、
//   extension/managed-skill-content.ts、extension/managed-package-import.ts からも使われる。
// - project / user / bundled レベルのスキルは skill-manager.ts の SkillManager.parseSkillContent() が
//   別途解析している（2 つのパーサーが並存している点に注意。parsePriorityField の JSDoc 参照）。
import {
  type SkillConfig,
  type SkillValidationResult,
  parseAllowedToolsField,
  parseModelField,
  parsePathsField,
  parseUserInvocableField,
  validateSkillName,
} from './types.js';
import { validateSymlinkTarget } from './symlinkScope.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { normalizeContent } from '../utils/textUtils.js';
import { isNodeError } from '../utils/errors.js';

const debugLogger = createDebugLogger('SKILL_LOAD');

const SKILL_MANIFEST_FILE = 'SKILL.md';

// 【補足】baseDir 直下の各エントリを 1 つのスキルディレクトリとみなし、SKILL.md を解析して返す。
// 個々のスキルの失敗は onError（省略可）に通知してスキップし、全体は失敗させない。
// ENOENT（存在しない）は「スキルが無いだけ」なので onError に通知しない。
// baseDir 自体が読めない場合も例外は投げず空配列を返す。
export async function loadSkillsFromDir(
  baseDir: string,
  onError?: (error: unknown) => void,
): Promise<SkillConfig[]> {
  debugLogger.debug(`Loading skills from directory (skill-load): ${baseDir}`);
  try {
    const entries = await fs.readdir(baseDir, { withFileTypes: true });
    const skills: SkillConfig[] = [];
    debugLogger.debug(`Found ${entries.length} entries in ${baseDir}`);

    for (const entry of entries) {
      // Skip transient install artifacts (backup / staging dirs left behind
      // by a crashed reinstall). Without this filter a stale `.backup-*`
      // sibling with a valid SKILL.md would be loaded as a duplicate skill,
      // and a "deleted" skill could reappear from its backup sibling.
      // Match only the actual artifact shape (`.backup-<pid>-<timestamp>` /
      // `.installing-<pid>-<timestamp>`, anchored at the end of the entry
      // name) so that legitimate skill dirs whose names merely contain
      // `.backup-` or `.installing-` (e.g. `db.backup-2024`) are not skipped.
      //
      // 日本語
      // 一時的なインストール作業の残骸（再インストールがクラッシュして残ったバックアップ/ステージング
      // ディレクトリ）を飛ばす。このフィルターがないと、有効な SKILL.md を持つ古い `.backup-*` の兄弟
      // ディレクトリが重複スキルとして読み込まれ、「削除した」スキルがバックアップから復活しかねない。
      // 実際の残骸の形（エントリ名の末尾に固定した `.backup-<pid>-<timestamp>` /
      // `.installing-<pid>-<timestamp>`）だけに一致させ、名前に `.backup-` や `.installing-` を
      // 含むだけの正当なスキルディレクトリ（例: `db.backup-2024`）は飛ばさないようにしている。
      if (
        /\.backup-\d+-\d+$/.test(entry.name) ||
        /\.installing-\d+-\d+$/.test(entry.name)
      ) {
        debugLogger.debug(`Skipping install artifact entry: ${entry.name}`);
        continue;
      }

      // Process directories and symlinks that resolve to directories.
      // Plain files are silently skipped (each skill must be a directory).
      // 日本語
      // ディレクトリと、ディレクトリを指すシンボリックリンクを処理する。
      // 普通のファイルは黙って飛ばす（各スキルはディレクトリでなければならない）。
      // 【補足】「黙って」は onError に通知せずユーザーにも表示しないという意味で、debugLogger.warn でデバッグログには残る。
      const isDirectory = entry.isDirectory();
      const isSymlink = entry.isSymbolicLink();

      if (!isDirectory && !isSymlink) {
        debugLogger.warn(`Skipping non-directory entry: ${entry.name}`);
        continue;
      }

      const skillDir = path.join(baseDir, entry.name);

      // For symlinks, verify the target (a) resolves and (b) is a
      // directory. Shared with `skill-manager.ts` so the two parsers
      // stay in sync. Targets pointing outside `baseDir` are allowed
      // — see `symlinkScope.ts` for the rationale.
      // 日本語
      // シンボリックリンクの場合、その先が (a) 解決でき、(b) ディレクトリであることを確認する。
      // `skill-manager.ts` と共有しているので 2 つのパーサーの挙動がそろう。`baseDir` の外を指す
      // リンク先も許可する — 理由は `symlinkScope.ts` を参照。
      if (isSymlink) {
        const check = await validateSymlinkTarget(skillDir);
        if (!check.ok) {
          if (
            check.reason === 'invalid' &&
            !(isNodeError(check.error) && check.error.code === 'ENOENT')
          ) {
            onError?.(check.error);
          }
          if (check.reason === 'not-directory') {
            debugLogger.warn(
              `Skipping symlink ${entry.name} that does not point to a directory`,
            );
          } else {
            debugLogger.warn(
              `Skipping invalid symlink ${entry.name}: ${check.error instanceof Error ? check.error.message : 'Unknown error'}`,
            );
          }
          continue;
        }
      }
      const skillManifest = path.join(skillDir, SKILL_MANIFEST_FILE);

      try {
        // Check if SKILL.md exists
        // SKILL.md が存在するか確認する（無ければ ENOENT で下の catch に入る）
        await fs.access(skillManifest);

        const content = await fs.readFile(skillManifest, 'utf8');
        const config = parseSkillContent(content, skillManifest);
        skills.push(config);
      } catch (error) {
        if (!(isNodeError(error) && error.code === 'ENOENT')) onError?.(error);
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        debugLogger.error(
          `Failed to parse skill at ${skillDir}: ${errorMessage}`,
        );
        continue;
      }
    }

    return skills;
  } catch (error) {
    if (!(isNodeError(error) && error.code === 'ENOENT')) onError?.(error);
    // Directory doesn't exist or can't be read
    // ディレクトリが存在しない、または読めない
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    debugLogger.debug(
      `Cannot read skills directory ${baseDir}: ${errorMessage}`,
    );
    return [];
  }
}

// 【補足】SKILL.md の内容を解析して SkillConfig を返す。形式不正・必須項目欠落・検証失敗では例外を投げる。
// 返す level は常に 'extension' 固定（bundled-reference.ts などは body だけを使うので影響しない）。
// 手順: 1) BOM/CRLF の正規化 2) `---` で囲まれたフロントマターと本文に分割 3) YAML を解析
// 4) name/description の必須チェックと name の安全性検証 5) 任意項目の抽出 6) validateConfig() で検証。
export function parseSkillContent(
  content: string,
  filePath: string,
): SkillConfig {
  debugLogger.debug(`Parsing skill content from: ${filePath}`);

  // Normalize content to handle BOM and CRLF line endings
  // BOM と CRLF 改行に対応するため内容を正規化する
  const normalizedContent = normalizeContent(content);

  // Split frontmatter and content
  // Use (?:\n|$) to allow frontmatter ending with or without trailing newline
  // フロントマターと本文に分割する。
  // (?:\n|$) により、終わりの `---` の後に改行があってもなくても受け付ける。
  // 【補足】キャプチャ 1 がフロントマターの YAML、キャプチャ 2 が本文。`[\s\S]*?` は改行を含む任意文字の最短一致。
  const frontmatterRegex = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/;
  const match = normalizedContent.match(frontmatterRegex);

  if (!match) {
    throw new Error('Invalid format: missing YAML frontmatter');
  }

  const [, frontmatterYaml, body] = match;

  // Parse YAML frontmatter
  // YAML フロントマターを解析する（utils/yaml-parser.ts の独自パーサー）
  const frontmatter = parseYaml(frontmatterYaml) as Record<string, unknown>;

  // Extract required fields
  // 必須項目を取り出す（`== null` は null と undefined の両方に一致する JS の慣用表現）
  const nameRaw = frontmatter['name'];
  const descriptionRaw = frontmatter['description'];

  if (nameRaw == null || nameRaw === '') {
    throw new Error('Missing "name" in frontmatter');
  }

  if (descriptionRaw == null || descriptionRaw === '') {
    throw new Error('Missing "description" in frontmatter');
  }

  // Convert to strings
  // 文字列に変換する
  const name = String(nameRaw);
  // Reject unsafe names early — the value flows into the SkillTool
  // description, schema enums, and the path-activation
  // <system-reminder>, all of which the model treats as trusted text.
  // 日本語
  // 危険な名前は早い段階で拒否する — この値は SkillTool の説明文、スキーマの enum、パス有効化の
  // <system-reminder> に流れ込み、モデルはそれらすべてを信頼できるテキストとして扱うため
  // （プロンプトインジェクション対策）。
  validateSkillName(name);
  const description = String(descriptionRaw);

  // Extract optional fields
  // 任意項目を取り出す
  const allowedTools = parseAllowedToolsField(frontmatter);

  // Extract optional model field
  // 任意の model 項目を取り出す
  const model = parseModelField(frontmatter);
  const argumentHint =
    typeof frontmatter['argument-hint'] === 'string'
      ? frontmatter['argument-hint']
      : undefined;

  // `whenToUse` and `disable-model-invocation` were historically only
  // parsed by the project/user/bundled parser in skill-manager.ts, which
  // meant an extension SKILL.md with `disable-model-invocation: true`
  // had the flag silently stripped — and (post-paths PR) would still
  // fire path-activation reminders for a skill the model can't invoke.
  // Extract them here too so the extension and managed parsers agree.
  // 日本語
  // `whenToUse` と `disable-model-invocation` は、かつては skill-manager.ts の project/user/bundled 用
  // パーサーでしか解析されていなかった。そのため拡張機能の SKILL.md に `disable-model-invocation: true`
  // があってもフラグが黙って取り除かれ、（paths 対応の PR 以降は）モデルが呼び出せないスキルについても
  // パス有効化のリマインダーが出てしまっていた。ここでも取り出し、拡張機能用と管理対象用のパーサーを一致させる。
  const whenToUse =
    typeof frontmatter['when_to_use'] === 'string'
      ? frontmatter['when_to_use']
      : undefined;
  const disableModelInvocationRaw = frontmatter['disable-model-invocation'];
  const disableModelInvocation =
    disableModelInvocationRaw === true || disableModelInvocationRaw === 'true'
      ? true
      : undefined;
  const userInvocable = parseUserInvocableField(frontmatter);

  // Optional `paths` frontmatter: glob patterns that gate when this skill
  // is offered to the model (conditional skill).
  // 任意の `paths` フロントマター: このスキルをモデルに提示するタイミングを制御する glob パターン（条件付きスキル）。
  const paths = parsePathsField(frontmatter);
  const priority = parsePriorityField(frontmatter, filePath);

  const config: SkillConfig = {
    name,
    description,
    allowedTools,
    argumentHint,
    model,
    filePath,
    // Set skillRoot to the directory containing SKILL.md so command
    // hooks for extension skills get `QWEN_SKILL_ROOT` set in their
    // environment (registerSkillHooks.ts:116 skips the env var when
    // skillRoot is undefined). Matches the project/user/bundled
    // parser in skill-manager.ts. The previous omission silently
    // broke `$QWEN_SKILL_ROOT/scripts/...` references in extension
    // skill hook commands.
    //
    // Note: extension parser still does not extract `hooks:`
    // frontmatter; that's a separate alignment task and may be
    // intentionally restricted to managed (project/user/bundled)
    // skills as a security boundary. If hooks become supported here
    // they need their own extraction pass and the same managed-vs-
    // extension trust review.
    //
    // 日本語
    // skillRoot を SKILL.md を含むディレクトリに設定し、拡張機能スキルのコマンドフックの環境に
    // `QWEN_SKILL_ROOT` が設定されるようにする（registerSkillHooks.ts:116 は skillRoot が undefined だと
    // この環境変数を設定しない）。skill-manager.ts の project/user/bundled 用パーサーと同じ扱い。
    // 以前はこれが抜けていたため、拡張機能スキルのフックコマンド内の `$QWEN_SKILL_ROOT/scripts/...`
    // という参照が黙って壊れていた。
    //
    // 注: 拡張機能用パーサーは今も `hooks:` フロントマターを取り出していない。これは別の整合作業であり、
    // セキュリティ境界として管理対象（project/user/bundled）スキルに意図的に限定されている可能性もある。
    // ここでフックをサポートするなら、専用の抽出処理と、管理対象と拡張機能の信頼に関する同じ審査が必要になる。
    // 【補足】registerSkillHooks.ts の行番号（:116）は古い。基準コミット時点では 145 行目付近の
    // `if (hook.type === 'command' && skillRoot)` で QWEN_SKILL_ROOT を設定している。
    skillRoot: path.dirname(filePath),
    body: body.trim(),
    level: 'extension',
    whenToUse,
    disableModelInvocation,
    userInvocable,
    paths,
    priority,
  };

  // Validate the parsed configuration
  // 解析した設定を検証する
  const validation = validateConfig(config);
  if (!validation.isValid) {
    throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
  }

  debugLogger.debug(`Successfully parsed skill: ${name} from ${filePath}`);
  return config;
}

// 【補足】SkillConfig の検証。エラー（読み込み不可）と警告（読み込み可）を分けて返し、例外は投げない。
// skill-manager.ts からも使われる。`Partial<SkillConfig>` は全プロパティを省略可能にした型。
export function validateConfig(
  config: Partial<SkillConfig>,
): SkillValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Check required fields
  // 必須項目を確認する
  if (typeof config.name !== 'string') {
    errors.push('Missing or invalid "name" field');
  } else if (config.name.trim() === '') {
    errors.push('"name" cannot be empty');
  }

  if (typeof config.description !== 'string') {
    errors.push('Missing or invalid "description" field');
  } else if (config.description.trim() === '') {
    errors.push('"description" cannot be empty');
  }

  // Validate allowedTools if present
  // allowedTools があれば検証する
  if (config.allowedTools !== undefined) {
    if (!Array.isArray(config.allowedTools)) {
      errors.push('"allowedTools" must be an array');
    } else {
      for (const tool of config.allowedTools) {
        if (typeof tool !== 'string') {
          errors.push('"allowedTools" must contain only strings');
          break;
        }
      }
    }
  }

  if (
    config.priority !== undefined &&
    (typeof config.priority !== 'number' || !Number.isFinite(config.priority))
  ) {
    errors.push('"priority" must be a finite number');
  }

  // Warn if body is empty
  // 本文が空なら警告する
  if (!config.body || config.body.trim() === '') {
    warnings.push('Skill body is empty');
  }

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Parse the optional `priority` frontmatter field for a skill.
 *
 * NOTE for adding new optional frontmatter fields: the SKILL.md parsing
 * logic exists in **two** places — `parseSkillContent` here (used for
 * extension skills) and `SkillManager.parseSkillContent` in
 * `skill-manager.ts` (used for project / user / bundled skills). Any new
 * field must be wired into both, or extension SKILL.md authors will see
 * the field silently dropped — the same regression that previously hit
 * `whenToUse`, `disable-model-invocation`, `paths`, and `priority`. Prefer
 * extracting the field's parsing into a shared helper (like this one)
 * rather than inlining `frontmatter['key']` twice.
 *
 * Strict typecheck: `priority` must be a finite JS number. The custom
 * YAML parser returns `true`/`false` as JS booleans and `null` as `null`,
 * all of which `Number()` would silently coerce to 1/0/0. Anything that
 * isn't already `typeof === 'number'` is rejected before checking
 * finiteness. Empty string is treated as omission for ergonomics
 * (matches `paths:` lenient handling).
 *
 * Returns `undefined` (and warns) for invalid values rather than
 * throwing — `priority` is a cosmetic ordering hint, not a load-blocking
 * field, so a typo in this single key shouldn't make a previously-working
 * skill silently disappear from the listing.
 *
 * 日本語
 * スキルの任意のフロントマター項目 `priority` を解析する。
 *
 * 新しい任意のフロントマター項目を追加する人への注意: SKILL.md の解析ロジックは **2 か所** にある —
 * ここの `parseSkillContent`（拡張機能スキル用）と、`skill-manager.ts` の `SkillManager.parseSkillContent`
 * （project / user / bundled スキル用）。新しい項目は両方に配線しなければならない。さもないと拡張機能の
 * SKILL.md の作者には項目が黙って捨てられたように見える — 以前 `whenToUse`、`disable-model-invocation`、
 * `paths`、`priority` で起きたのと同じ退行である。`frontmatter['key']` を 2 回インラインで書くより、
 * （この関数のように）項目の解析を共有ヘルパーに切り出すことを推奨する。
 *
 * 厳密な型チェック: `priority` は有限の JS 数値でなければならない。独自 YAML パーサーは `true`/`false` を
 * JS の真偽値、`null` を `null` として返し、`Number()` はそれらすべてを黙って 1/0/0 に変換してしまう。
 * 最初から `typeof === 'number'` でないものは、有限性を確認する前に拒否する。空文字列は使い勝手のため
 * 省略として扱う（`paths:` の寛容な扱いと同じ）。
 *
 * 不正な値に対しては例外を投げず `undefined` を返す（警告は出す）— `priority` は表示順のヒントにすぎず、
 * 読み込みを妨げる項目ではないので、このキー 1 つのタイプミスで、それまで動いていたスキルが一覧から
 * 黙って消えるべきではない。
 */
export function parsePriorityField(
  frontmatter: Record<string, unknown>,
  filePath: string,
  // Optional logger so the caller's namespace tags the warning. Without
  // this, a warning for a project/user/bundled SKILL.md emitted from
  // SkillManager.parseSkillContent would be tagged `[SKILL_LOAD]` —
  // misleading for log filtering. Defaults to skill-load's own logger
  // for the original (extension) call site.
  // 日本語
  // 警告に呼び出し側の名前空間タグを付けられるよう、ロガーを任意で受け取る。これがないと、
  // SkillManager.parseSkillContent から出した project/user/bundled の SKILL.md に関する警告に
  // `[SKILL_LOAD]` が付き、ログの絞り込みで紛らわしい。既定値は、元の（拡張機能の）呼び出し箇所向けに
  // skill-load 自身のロガー。
  warn: (message: string) => void = (message) => debugLogger.warn(message),
): number | undefined {
  const raw = frontmatter['priority'];
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }

  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    warn(
      `Ignoring invalid priority value in ${filePath}: expected a finite number.`,
    );
    return undefined;
  }

  return raw;
}

/**
 * Normalize a skill priority to a finite number for sort comparisons.
 * Used in the `listSkills()` sort comparator so extension-provided skills
 * (which bypass the frontmatter parser and validateConfig) can't poison
 * ordering with `NaN` or non-number values that `(a ?? 0) - (b ?? 0)`
 * would otherwise propagate as `NaN`.
 *
 * 日本語
 * ソート比較用に、スキルの優先度を有限の数値へ正規化する。`listSkills()` のソート比較関数で使われ、
 * 拡張機能が提供するスキル（フロントマターパーサーと validateConfig を通らない）が、`NaN` や数値以外の
 * 値で並び順を壊すのを防ぐ。そうした値は `(a ?? 0) - (b ?? 0)` ではそのまま `NaN` として伝播してしまう。
 * 【補足】ソート比較関数が NaN を返すと Array.prototype.sort の結果が不定になるため、0 に倒している。
 * 実際の呼び出し箇所は packages/cli/src/ui/commands/skillsCommand.ts（`/skills` 表示）で、
 * SkillManager.listSkills() の結果を優先度順に並べ替える比較関数の中で使われる。
 */
export function normalizeSkillPriority(priority: unknown): number {
  return typeof priority === 'number' && Number.isFinite(priority)
    ? priority
    : 0;
}

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PermissionManager } from '../permissions/permission-manager.js';
import type { Config } from '../config/config.js';
import type { SkillManager } from '../skills/skill-manager.js';
import type { SkillConfig, SkillLevel } from '../skills/types.js';
import {
  getSkillSource,
  getTurnSkillSnapshot,
  type TurnSkillSnapshot,
} from '../skills/turn-skill-snapshot.js';
import type { ToolRegistry } from './tool-registry.js';
import { registerSkillHooks } from '../hooks/registerSkillHooks.js';
import { ToolNames } from './tool-names.js';
import { escapeXml } from '../utils/xml.js';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】このファイルの役割: スキル（Skill: SKILL.md 等で定義される再利用可能な手順書）関連の共通処理。
// skill.ts（Skill ツール本体）だけでなく、次のような複数箇所から使われる:
//   - packages/core/src/core/coreToolScheduler.ts / environmentContext.ts / client.ts:
//     モデルに見せる <available_skills> 一覧の収集（collectAvailableSkillEntries）と描画（renderAvailableSkillsBlock）
//   - packages/cli/src/services/SkillCommandLoader.ts / BundledSkillLoader.ts:
//     `/<スキル名>` スラッシュコマンド経由でのスキル読み込み時の副作用適用（applySkillSideEffects）
//   - packages/core/src/core/llm-chat.ts など: 履歴の書き換え後に読み込み済みスキルの追跡をクリア（clearLoadedSkillTracking）
// スキルの「副作用」とは、frontmatter の allowedTools（自動許可ルール）と hooks（フック登録）のこと。
// プロジェクト（リポジトリ）由来のスキルの副作用はフォルダ信頼（folder trust）がある場合のみ適用する。

const debugLogger = createDebugLogger('SKILL');

/**
 * The session's own SkillManager, recorded on a subagent Config whose tool
 * policy withholds it (#12424). Registered in the global symbol registry so
 * `SubagentManager` can write the record and the scheduler can read it
 * without either module importing the other's internals.
 *
 * 日本語
 * セッション自身の SkillManager。ツールポリシーでそれを持たされていないサブエージェントの Config に
 * 記録される（#12424）。グローバルシンボルレジストリに登録されるため、`SubagentManager` が記録を書き込み、
 * スケジューラーがそれを読み取れる。どちらのモジュールも相手の内部実装を import する必要がない。
 * 【補足】`Symbol.for(key)` は同じキーなら常に同じシンボルを返す（モジュールをまたいで共有できる一意なキー）。
 * `unique symbol` 型はこの定数専用のシンボル型を表す TypeScript の構文。
 */
export const SESSION_SKILL_MANAGER: unique symbol = Symbol.for(
  'qwen-code.subagent.sessionSkillManager',
);

/**
 * The SkillManager the session itself holds, looking past any ancestor
 * subagent that withheld it from its own Config.
 *
 * Path-gated skill activation is session-shared state: `matchAndActivateByPaths`
 * mutates the session registry and notifies every SkillTool, the parent's
 * included. A subagent that cannot invoke `skill` itself must still feed it —
 * otherwise a restricted child's file reads stop activating skills for a
 * parent that can invoke them, and because `matchAndConsume` is one-shot
 * nothing else in the session can consume the rule later.
 *
 * Activation only. The announcement stays gated on declaration, and the
 * bundled-reference route still reads `config.getSkillManager()`, so a
 * withheld agent still resolves that route to `inline` and still gets no
 * listing.
 *
 * 日本語
 * セッション自身が保持する SkillManager を返す。祖先のサブエージェントが自分の Config から
 * SkillManager を外していても、それを飛び越えて取得する。
 *
 * パス条件付き（path-gated）のスキル有効化はセッション共有の状態である: `matchAndActivateByPaths` は
 * セッションのレジストリを変更し、親のものも含むすべての SkillTool に通知する。`skill` を自分では
 * 呼び出せないサブエージェントも、この有効化には寄与しなければならない — そうしないと、制限された子の
 * ファイル読み込みが、スキルを呼び出せる親のためのスキル有効化を起こさなくなり、しかも `matchAndConsume` は
 * 一度きりの処理なので、セッション内の他の誰も後でそのルールを消費できない。
 *
 * 用途は有効化のみ。告知（スキル一覧の提示）は引き続きツール宣言の有無で制御され、同梱リファレンスの
 * 経路は引き続き `config.getSkillManager()` を読むので、SkillManager を外されたエージェントはその経路を
 * `inline` と解決し、一覧も受け取らない。
 * 【補足】Config に記録があればそれ（null も含む）を返し、記録が無ければ通常の getSkillManager() を返す。
 * `as unknown as Record<symbol, unknown>` は型を一度 unknown に落としてから別の型へ変換する二段キャスト。
 */
export function sessionSkillManager(config: Config): SkillManager | null {
  const recorded = (config as unknown as Record<symbol, unknown>)[
    SESSION_SKILL_MANAGER
  ] as SkillManager | null | undefined;
  return recorded !== undefined ? recorded : config.getSkillManager();
}

/**
 * Why the model cannot invoke a skill right now, or `undefined` when it can.
 * Shared by the availability filter and the resume path, so a resumed session
 * never re-arms a skill no tool call could load. Read live, not off
 * `SkillTool`'s asynchronously refreshed snapshots.
 *
 * 日本語
 * モデルが今そのスキルを呼び出せない理由を返す。呼び出せる場合は `undefined`。
 * 利用可能スキルのフィルターと再開（resume）経路で共有され、どのツール呼び出しでも読み込めないスキルを
 * 再開したセッションが再び有効化することがないようにする。`SkillTool` が非同期に更新するスナップショットではなく、
 * その時点の状態を読む。
 * 【補足】戻り値: 'disabled' = ユーザー設定で無効、'hidden' = frontmatter の disable-model-invocation で
 * モデルから隠されている、'inactive' = paths: 条件などでまだ有効化されていない。
 */
export function skillModelInvocationBlock(
  config: Config,
  skillManager: SkillManager,
  skill: SkillConfig,
  liveOnly?: boolean,
): 'disabled' | 'inactive' | 'hidden' | undefined {
  if (!config.isSkillEnabled(getSkillSource(skill))) return 'disabled';
  if (skill.disableModelInvocation) return 'hidden';
  if (!skillManager.isSkillActive(skill, liveOnly)) return 'inactive';
  return undefined;
}

/**
 * Builds the LLM-facing content string when a skill body is injected.
 * Shared between SkillToolInvocation (runtime) and /context (estimation)
 * so that token estimates stay in sync with actual usage.
 *
 * 日本語
 * スキル本文を注入するときの、LLM 向けコンテンツ文字列を組み立てる。
 * SkillToolInvocation（実行時）と /context（見積もり）で共有し、トークン数の見積もりが
 * 実際の使用量と一致し続けるようにする。
 * 【補足】スキルのベースディレクトリを先頭に示し、スキル内の相対パスをそこから解決するようモデルに指示する。
 */
export function buildSkillLlmContent(baseDir: string, body: string): string {
  return `Base directory for this skill: ${baseDir}\nImportant: ALWAYS resolve absolute paths from this base directory when working with skills.\n\n${body}\n`;
}

/**
 * One model-facing skill/command entry, normalized so file-based skills and
 * model-invocable commands (MCP prompts / file commands) render through a single
 * code path. `level` is present only for file-based skills — when set, the
 * rendered entry carries a `(level)` suffix and a <location> tag (matching the
 * legacy `SkillTool.updateDescriptionAndSchema` output); commands omit both.
 *
 * 日本語
 * モデルに見せるスキル / コマンドの 1 エントリ。ファイルベースのスキルと、モデルが呼び出せるコマンド
 * （MCP プロンプト / ファイルコマンド）を 1 つのコード経路で描画できるよう正規化したもの。`level` は
 * ファイルベースのスキルにのみ存在し、設定されていると描画されたエントリに `(level)` 接尾辞と
 * <location> タグが付く（旧来の `SkillTool.updateDescriptionAndSchema` の出力と同じ）。コマンドはどちらも省略する。
 */
export interface AvailableSkillEntry {
  name: string;
  description: string;
  whenToUse?: string;
  level?: SkillLevel;
}

/**
 * Result of `collectAvailableSkillEntries`. The first three fields back
 * `SkillTool.validateToolParams` (in-memory only — never serialized into a
 * request, so refreshing them is prompt-cache-neutral); `entries` feeds the
 * pure `renderAvailableSkillsBlock`.
 *
 * 日本語
 * `collectAvailableSkillEntries` の結果。最初の 3 フィールドは `SkillTool.validateToolParams` を支える
 * （メモリ上でのみ使い、リクエストへシリアライズされることはないので、更新してもプロンプトキャッシュに影響しない）。
 * `entries` は純粋関数の `renderAvailableSkillsBlock` に渡される。
 */
export interface CollectedAvailableSkills {
  /** Active, model-invocable file-based skills. （有効で、モデルが呼び出せるファイルベースのスキル） */
  availableSkills: SkillConfig[];
  /**
   * Conditional skills (`paths:` frontmatter) that exist but are not yet
   * activated — tracked so validation can distinguish "gated by paths:" from
   * "not found".
   *
   * 日本語
   * 存在するがまだ有効化されていない条件付きスキル（frontmatter の `paths:`）。検証時に
   * 「paths: で制限されている」と「見つからない」を区別できるよう追跡する。
   */
  pendingConditionalSkillNames: Set<string>;
  /** Model-invocable commands, deduped against file-based skill names. （モデルが呼び出せるコマンド。ファイルベースのスキル名と重複するものは除外済み） */
  modelInvocableCommands: ReadonlyArray<{ name: string; description: string }>;
  /** File-based skills hidden from model invocation. （モデルからの呼び出しが隠されているファイルベースのスキル） */
  hiddenSkillNames?: Set<string>;
  /** Normalized entries, ready for `renderAvailableSkillsBlock`. （`renderAvailableSkillsBlock` にそのまま渡せる正規化済みエントリ） */
  entries: AvailableSkillEntry[];
}

/**
 * Short-lived memo cache for `collectAvailableSkillEntries`. Keyed by
 * `SkillManager` instance so independent managers (e.g. in tests) don't
 * share results. Each entry stores the in-flight or resolved promise and a
 * monotonic timestamp; entries older than `COLLECT_CACHE_TTL_MS` are
 * discarded on the next call.
 *
 * 日本語
 * `collectAvailableSkillEntries` 用の短命なメモ化（memo）キャッシュ。`SkillManager` インスタンスをキーにするので、
 * 独立したマネージャー（例: テスト内）同士で結果を共有しない。各エントリには実行中または解決済みの Promise と
 * タイムスタンプを保存し、`COLLECT_CACHE_TTL_MS` より古いエントリは次の呼び出し時に破棄する。
 * 【補足】WeakMap はキーのオブジェクトが他から参照されなくなると自動でエントリも GC される Map
 * （Java の WeakHashMap に相当）。Promise 自体をキャッシュするので、同時に来た呼び出しも 1 回のスキャンを共有できる。
 * 【注意: 実装との差異】コメントは「monotonic timestamp（単調増加の時刻）」とあるが、実装は Date.now()（壁時計時刻）を使っている。
 */
interface CachedCollect {
  promise: Promise<CollectedAvailableSkills>;
  ts: number;
}

let collectCache = new WeakMap<SkillManager, CachedCollect>();

/** Cache lifetime in milliseconds. （キャッシュの有効期間（ミリ秒）） */
const COLLECT_CACHE_TTL_MS = 2_000;

/**
 * Evict any cached result for the given manager, or reset the entire cache
 * when called without an argument. Exported for tests and explicit
 * invalidation hooks.
 *
 * 日本語
 * 指定したマネージャーのキャッシュ結果を破棄する。引数なしで呼ぶとキャッシュ全体をリセットする。
 * テストや明示的な無効化フック用にエクスポートしている。
 */
export function clearCollectedSkillEntriesCache(
  skillManager?: SkillManager,
): void {
  if (skillManager) {
    collectCache.delete(skillManager);
  } else {
    // Replace the WeakMap entirely to clear all entries.
    // WeakMap を丸ごと置き換えて全エントリを消す（WeakMap には clear() が無いため）。
    collectCache = new WeakMap();
  }
}

/**
 * Collects the model-facing skill set — active file-based skills + model-invocable
 * commands — applying the same filtering/dedup rules `SkillTool.refreshSkills`
 * used to apply inline. Stateful/async (reads `SkillManager` + `Config`). The
 * returned validation fields and the `entries` list are always consistent, so
 * the Skill tool, the startup snapshot, and activation reminders share identical
 * bytes from one source.
 *
 * Results are memoized for up to 2 s per `SkillManager` instance so that
 * near-simultaneous startup callers (SkillTool, drainSkillAndCommandReminders,
 * buildAvailableSkillsReminder, coreToolScheduler) share a single scan.
 *
 * 日本語
 * モデルに見せるスキルの集合 — 有効なファイルベースのスキル + モデルが呼び出せるコマンド — を収集する。
 * かつて `SkillTool.refreshSkills` がインラインで適用していたのと同じフィルター / 重複排除ルールを適用する。
 * 状態を読む非同期処理（`SkillManager` と `Config` を読む）。返される検証用フィールドと `entries` のリストは
 * 常に整合しているので、Skill ツール、起動時スナップショット、有効化リマインダーは 1 つの情報源から
 * まったく同じバイト列を共有する。
 *
 * 結果は `SkillManager` インスタンスごとに最大 2 秒メモ化されるので、起動時にほぼ同時に呼び出す側
 * （SkillTool、drainSkillAndCommandReminders、buildAvailableSkillsReminder、coreToolScheduler）が
 * 1 回のスキャンを共有できる。
 * 【補足】ターン単位のスキルスナップショット（getTurnSkillSnapshot()）が固定されている場合は、
 * キャッシュを使わずスナップショットに基づいて都度計算する。
 */
export async function collectAvailableSkillEntries(
  skillManager: SkillManager,
  config: Config,
  options?: { liveOnly?: boolean },
): Promise<CollectedAvailableSkills> {
  const snapshot = options?.liveOnly ? undefined : getTurnSkillSnapshot();
  if (snapshot) {
    return collectAvailableSkillEntriesUncached(skillManager, config, snapshot);
  }
  const cached = collectCache.get(skillManager);
  if (cached && Date.now() - cached.ts < COLLECT_CACHE_TTL_MS) {
    return cached.promise;
  }

  const promise = collectAvailableSkillEntriesUncached(skillManager, config);
  collectCache.set(skillManager, { promise, ts: Date.now() });

  // If the underlying scan fails, evict the cache so the next caller retries
  // instead of getting a cached rejection.
  // 内部のスキャンが失敗したらキャッシュから追い出し、次の呼び出し側がキャッシュされた失敗（rejection）を
  // 受け取るのではなく再試行できるようにする。
  // 【補足】entry?.promise === promise の確認により、既に新しい Promise に置き換わっていれば消さない。
  promise.catch(() => {
    const entry = collectCache.get(skillManager);
    if (entry?.promise === promise) {
      collectCache.delete(skillManager);
    }
  });

  return promise;
}

/** Uncached implementation — see `collectAvailableSkillEntries` for the
 * memoized public API.
 * （キャッシュなしの実装 — メモ化された公開 API は `collectAvailableSkillEntries` を参照。） */
async function collectAvailableSkillEntriesUncached(
  skillManager: SkillManager,
  config: Config,
  snapshot?: TurnSkillSnapshot,
): Promise<CollectedAvailableSkills> {
  // Include a skill only when the model could invoke it right now (see
  // `skillModelInvocationBlock`). Keeps the listing small in large monorepos
  // where most conditional skills are not yet relevant.
  //
  // 日本語
  // モデルが今すぐ呼び出せるスキルだけを含める（`skillModelInvocationBlock` を参照）。大規模なモノレポでは
  // 条件付きスキルの大半はまだ関係がないので、一覧を小さく保てる。
  // 【補足】スナップショットがある場合は、スナップショットに固定されたスキル + 同梱（bundled）スキル
  // （同名のものは除く）を対象にする。無ければ SkillManager の全スキルを対象にする。
  const allSkills = snapshot
    ? [
        ...snapshot.skills,
        ...(await skillManager.listSkills({ level: 'bundled' })).filter(
          (skill) =>
            !snapshot.skills.some((pinned) => pinned.name === skill.name),
        ),
      ]
    : await skillManager.listSkills();
  const isEnabled = (skill: SkillConfig) =>
    config.isSkillEnabled(getSkillSource(skill));

  const availableSkills = allSkills.filter(
    (s) =>
      skillModelInvocationBlock(config, skillManager, s, !snapshot) ===
      undefined,
  );
  const hiddenSkillNames = new Set(
    allSkills.filter((s) => s.disableModelInvocation).map((s) => s.name),
  );

  // Track still-pending conditional skills so validation can emit a distinct
  // "gated by paths:" hint. Disabled conditional skills are excluded — no point
  // hinting at a skill the user explicitly hid.
  //
  // 日本語
  // まだ保留中の条件付きスキルを追跡し、検証時に専用の「paths: で制限されている」というヒントを出せるようにする。
  // 無効化された条件付きスキルは除外する — ユーザーが明示的に隠したスキルについてヒントを出す意味はない。
  const pendingConditionalSkillNames = new Set(
    allSkills
      .filter(
        (s) =>
          !s.disableModelInvocation &&
          s.paths &&
          s.paths.length > 0 &&
          !skillManager.isSkillActive(s, !snapshot) &&
          isEnabled(s),
      )
      .map((s) => s.name),
  );

  // Merge in model-invocable commands, excluding any whose name appears as a
  // model-invocable file-based skill (including pending conditional ones). Using
  // `availableSkills` here would let a path-gated skill leak through and bypass
  // the pendingConditionalSkillNames validation check. A skill marked
  // `disable-model-invocation` or user-disabled is intentionally hidden and must
  // not block an unrelated same-named command/MCP prompt, so it is excluded from
  // the dedup set.
  //
  // 日本語
  // モデルが呼び出せるコマンドをマージする。ただし、モデルが呼び出せるファイルベースのスキル（保留中の条件付き
  // スキルを含む）と同名のものは除外する。ここで `availableSkills` を使うと、パス条件付きのスキルが漏れ出て
  // pendingConditionalSkillNames による検証を迂回できてしまう。`disable-model-invocation` が付いた、または
  // ユーザーが無効化したスキルは意図的に隠されたものであり、無関係な同名のコマンド / MCP プロンプトを
  // ブロックしてはならないので、重複排除の集合から除外する。
  const provider = config.getModelInvocableCommandsProvider();
  const allCommands = provider ? provider() : [];
  const fileBasedSkillNames = new Set(
    allSkills
      .filter((s) => !s.disableModelInvocation && isEnabled(s))
      .map((s) => s.name),
  );
  const modelInvocableCommands = allCommands.filter(
    (cmd) => !fileBasedSkillNames.has(cmd.name),
  );

  const entries: AvailableSkillEntry[] = [
    ...availableSkills.map((s) => ({
      name: s.name,
      description: s.description,
      whenToUse: s.whenToUse,
      level: s.level,
    })),
    ...modelInvocableCommands.map((c) => ({
      name: c.name,
      description: c.description,
    })),
  ];

  return {
    availableSkills,
    pendingConditionalSkillNames,
    modelInvocableCommands,
    hiddenSkillNames,
    entries,
  };
}

// File-based skills (with a `level`) first, then commands; each alphabetical by
// name. A deterministic order keeps the rendered block byte-stable across
// session-boundary rebuilds (resume / compaction) so it doesn't needlessly bust
// the prompt cache.
//
// 日本語
// ファイルベースのスキル（`level` あり）を先に、次にコマンド。それぞれ名前のアルファベット順。
// 決定的な順序にすることで、セッション境界での再構築（再開 / 圧縮）をまたいでも描画ブロックのバイト列が
// 安定し、プロンプトキャッシュを無駄に無効化しない。
function compareSkillEntries(
  a: AvailableSkillEntry,
  b: AvailableSkillEntry,
): number {
  const aGroup = a.level !== undefined ? 0 : 1;
  const bGroup = b.level !== undefined ? 0 : 1;
  if (aGroup !== bGroup) return aGroup - bGroup;
  return a.name.localeCompare(b.name);
}

/**
 * Opening sentence of the block coreToolScheduler adds to a tool result when
 * reading a file activates a path-gated skill. The scheduler folds that
 * envelope into the tool response rather than emitting it as its own text
 * part, so `isSkillListingReminder` deliberately does not match it and
 * `/context` bills it with the tool result (#12235).
 *
 * 日本語
 * ファイルを読み込んだことでパス条件付きスキルが有効化されたときに、coreToolScheduler がツール結果へ追加する
 * ブロックの冒頭の文。スケジューラーはこのエンベロープを独立したテキストパートとして出すのではなく
 * ツールの応答に組み込むので、`isSkillListingReminder` は意図的にこれに一致させず、`/context` はこれを
 * ツール結果の一部として計上する（#12235）。
 */
export const SKILLS_ACTIVATED_OPENER =
  'The following skill(s) became available via the Skill tool based on the file you just accessed';

/**
 * Renders normalized skill entries into the `<available_skills>` body. Pure: no
 * I/O, no config — XML-escapes every untrusted field (extension/command names
 * bypass `validateSkillName`, so a crafted name could otherwise inject raw tags)
 * and emits a stable order. Returns '' when there are no entries; callers decide
 * the empty-state messaging.
 *
 * 日本語
 * 正規化済みのスキルエントリを `<available_skills>` の本文へ描画する。純粋関数: I/O も設定も使わない —
 * 信頼できないフィールドはすべて XML エスケープし（拡張機能 / コマンドの名前は `validateSkillName` を
 * 通らないため、細工された名前で生のタグを注入できてしまう）、安定した順序で出力する。エントリが無ければ
 * '' を返し、空の場合のメッセージは呼び出し側が決める。
 * 【補足】出力例: `<skill>\n<name>\nfoo\n</name>\n<description>\n説明 — 使う場面 (project)\n</description>\n<location>\nproject\n</location>\n</skill>`
 */
export function renderAvailableSkillsBlock(
  entries: AvailableSkillEntry[],
): string {
  return [...entries]
    .sort(compareSkillEntries)
    .map((entry) => {
      if (entry.level !== undefined) {
        const descText = `${escapeXml(entry.description)}${
          entry.whenToUse ? ` — ${escapeXml(entry.whenToUse)}` : ''
        } (${entry.level})`;
        return `<skill>
<name>
${escapeXml(entry.name)}
</name>
<description>
${descText}
</description>
<location>
${entry.level}
</location>
</skill>`;
      }
      return `<skill>
<name>
${escapeXml(entry.name)}
</name>
<description>
${escapeXml(entry.description)}
</description>
</skill>`;
    })
    .join('\n');
}

/**
 * Whether a skill's side effects — `allowedTools` session allow rules and
 * frontmatter hooks — may be applied. A project skill is discovered from
 * `<repo>/.qwen/skills/` regardless of folder trust because its body only
 * influences the model, but its side effects grant tool approvals or run
 * repo-supplied commands, so they need explicit folder trust. Disabling
 * folder trust does not authorize these side effects. Settings-file project
 * hooks additionally need the user's approval (`Config.getProjectHooks()`);
 * skill and subagent frontmatter hooks do not yet. User, extension
 * and bundled skills are not repo-controlled and are unaffected.
 *
 * 日本語
 * スキルの副作用 — `allowedTools` によるセッションの許可ルールと frontmatter のフック — を適用してよいか。
 * プロジェクトのスキルは、本文がモデルに影響するだけなのでフォルダ信頼に関係なく `<repo>/.qwen/skills/` から
 * 検出される。しかし副作用はツールの承認を与えたりリポジトリが提供するコマンドを実行したりするので、
 * 明示的なフォルダ信頼が必要である。フォルダ信頼機能を無効にしても、これらの副作用は許可されない。
 * 設定ファイルのプロジェクトフックはさらにユーザーの承認（`Config.getProjectHooks()`）を必要とするが、
 * スキルとサブエージェントの frontmatter フックはまだそうなっていない。ユーザー・拡張機能・同梱のスキルは
 * リポジトリが制御するものではないので影響を受けない。
 * 【補足】`Pick<T, K>` は型 T からプロパティ K だけを取り出した型。必要なメソッドだけを要求することで
 * テスト時に Config 全体を用意しなくて済む。
 */
export function canApplySkillSideEffects(
  skill: Pick<SkillConfig, 'level'>,
  config: Pick<Config, 'isExplicitlyTrustedFolder'>,
): boolean {
  return skill.level !== 'project' || config.isExplicitlyTrustedFolder();
}

/**
 * Grants a skill's `allowedTools` as session-scoped permission allow rules.
 *
 * Each entry is a permission rule string in the same syntax as `settings.json`
 * `permissions.allow` (e.g. `Bash(git *)`, `Edit`, `mcp__server__tool`) and is
 * handed verbatim to the session allow list, so matching tool calls are
 * auto-approved for the rest of the session instead of prompting. This is an
 * additive grant only — it never hides or restricts the tools the model sees.
 *
 * Caveat under an active `settings.tools.eager` allowlist (#9827): the grant
 * flips the runtime permission predicate, but it can never promote a deferred
 * tool into the eager model request — the registry is built once in
 * `Config.initialize`, so such a tool stays deferred (still registered and
 * loadable via `tool_search`). An eager-by-default tool omitted by
 * `tools.eager` needs its name added plus a restart; a tool deferred by
 * default needs `tools.visible` instead. `permissions.allow` itself never
 * gates registration (#10075).
 *
 * No-ops when there is no permission manager or nothing to grant.
 *
 * `trustGated` marks the grants as repository-controlled: a project skill's
 * rules are honoured only while the folder is trusted, re-checked at every
 * permission decision. Whether that re-check can change mid-session depends
 * on where trust comes from — see `applySkillHooks`, which is gated the same
 * way. Pass `skill.level === 'project'`.
 *
 * 日本語
 * スキルの `allowedTools` を、セッションスコープの権限許可ルールとして付与する。
 *
 * 各エントリは `settings.json` の `permissions.allow` と同じ構文の権限ルール文字列
 * （例: `Bash(git *)`、`Edit`、`mcp__server__tool`）で、そのままセッションの許可リストに渡される。
 * これにより一致するツール呼び出しはセッションの残り期間、確認なしで自動承認される。これは追加的な付与のみで、
 * モデルに見えるツールを隠したり制限したりすることはない。
 *
 * `settings.tools.eager` の許可リストが有効な場合の注意（#9827）: この付与は実行時の権限判定を切り替えるが、
 * 遅延（deferred）ツールを eager なモデルリクエストへ昇格させることはできない — レジストリは
 * `Config.initialize` で 1 回だけ構築されるので、そうしたツールは遅延のまま（登録はされていて
 * `tool_search` でロード可能）。既定で eager なのに `tools.eager` から漏れたツールは名前の追加と再起動が必要で、
 * 既定で遅延のツールは代わりに `tools.visible` が必要。`permissions.allow` 自体は登録を左右しない（#10075）。
 *
 * 権限マネージャーが無い場合や付与するものが無い場合は何もしない。
 *
 * `trustGated` は付与がリポジトリ制御であることを示す: プロジェクトのスキルのルールはフォルダが信頼されている間だけ
 * 有効で、権限判定のたびに再確認される。その再確認がセッション途中で変わりうるかは信頼の出どころ次第 —
 * 同じ方式で制御される `applySkillHooks` を参照。`skill.level === 'project'` を渡すこと。
 */
export function applySkillAllowedTools(
  permissionManager: PermissionManager | null | undefined,
  allowedTools: string[] | undefined,
  options?: { trustGated?: boolean },
): void {
  if (!permissionManager || !allowedTools?.length) {
    return;
  }
  for (const rule of allowedTools) {
    permissionManager.addSessionAllowRule(rule, {
      trustGated: options?.trustGated === true,
    });
  }
}

/**
 * Registers a skill's frontmatter `hooks:` as session-scoped hooks.
 *
 * Mirrors `applySkillAllowedTools`: the caller is responsible for the
 * folder-trust gate (`canApplySkillSideEffects`), and the registration itself
 * is idempotent — `registerSkillHooks` dedups entries this skill already
 * added, so re-invoking a skill never stacks duplicate hooks.
 *
 * A project skill's hooks are marked trust-gated by `registerSkillHooks`, so
 * the event handler re-reads folder trust at fire time. `isExplicitlyTrustedFolder()`
 * reads the IDE context store first and only falls back to the `Config`'s
 * own readonly field, so with an IDE companion connected that value is live
 * and revoking trust silences an already-registered gate at the next event,
 * without a restart. With no IDE connection it is fixed for the life of the
 * `Config`, and a change made through the CLI's trust dialog takes effect on
 * restart. Granting trust never retro-registers either way — the skill has
 * to be invoked again, which is safe because registration dedups.
 *
 * No-ops when the session has no hook system or no session id.
 *
 * 日本語
 * スキルの frontmatter の `hooks:` を、セッションスコープのフックとして登録する。
 *
 * `applySkillAllowedTools` と同様に、フォルダ信頼のゲート（`canApplySkillSideEffects`）は呼び出し側の責任で、
 * 登録自体は冪等（idempotent）である — `registerSkillHooks` はこのスキルが既に追加したエントリを重複排除するので、
 * スキルを再度呼び出しても重複したフックが積み重なることはない。
 *
 * プロジェクトのスキルのフックは `registerSkillHooks` によって信頼ゲート付きとしてマークされるので、
 * イベントハンドラーは発火時にフォルダ信頼を読み直す。`isExplicitlyTrustedFolder()` はまず IDE のコンテキスト
 * ストアを読み、`Config` 自身の読み取り専用フィールドにはフォールバックとしてのみ頼る。そのため IDE コンパニオンが
 * 接続されていればその値はライブで、信頼を取り消すと既に登録済みのゲートも次のイベントから再起動なしで止まる。
 * IDE 接続が無い場合は `Config` の存続期間中は固定で、CLI の信頼ダイアログで行った変更は再起動後に有効になる。
 * 信頼を与えても、どちらの場合も遡って登録されることはない — スキルをもう一度呼び出す必要があるが、
 * 登録は重複排除されるので安全である。
 *
 * セッションにフックシステムやセッション ID が無い場合は何もしない。
 */
export function applySkillHooks(
  config: Pick<Config, 'getHookSystem' | 'getSessionId'>,
  skill: SkillConfig,
): void {
  // `{}` is truthy, and `parseSkillContent` assigns an empty object for an
  // explicit `hooks: {}` as well as for a block whose event names are all
  // unknown (a typo'd `PreTooluse:` is parsed, warned about once, and
  // dropped). Such a skill declares no gate, so it must not reach the warn
  // below.
  //
  // 日本語
  // `{}` は truthy であり、`parseSkillContent` は明示的な `hooks: {}` に対しても、イベント名がすべて
  // 未知のブロック（タイプミスした `PreTooluse:` はパースされ、一度だけ警告されて捨てられる）に対しても
  // 空オブジェクトを割り当てる。そのようなスキルはゲートを宣言していないので、下の警告に到達してはならない。
  if (!skill.hooks || Object.keys(skill.hooks).length === 0) {
    return;
  }
  const hookSystem = config.getHookSystem();
  const sessionId = config.getSessionId();
  if (!hookSystem || !sessionId) {
    // Sessions that disable hooks (`disableAllHooks`, safe mode, bare mode,
    // the ACP agent's `skipHooks`) never build a hook system. The skill body
    // and its allowedTools still land, so without this line a skill whose
    // frontmatter promises an enforcement gate would go silently ungated.
    //
    // `warn`, not `debug`: control only reaches here for a skill that
    // actually declares at least one hook (the early return above rejects
    // both a missing and an empty `hooks:`), so this cannot become a
    // steady-state warning — it fires exactly when a promised gate is being
    // dropped.
    //
    // 日本語
    // フックを無効にしているセッション（`disableAllHooks`、セーフモード、ベアモード、ACP エージェントの
    // `skipHooks`）はフックシステムを構築しない。スキル本文とその allowedTools はそれでも反映されるので、
    // この行がなければ、frontmatter で強制ゲートを約束しているスキルが黙ってゲートなしになってしまう。
    //
    // `debug` ではなく `warn`: ここに到達するのは少なくとも 1 つのフックを実際に宣言したスキルだけ
    // （上の早期 return が `hooks:` の欠如も空も弾く）なので、常時出続ける警告にはならない —
    // 約束されたゲートが落とされるときにちょうど発火する。
    debugLogger.warn(
      `Skipping hook registration for skill "${skill.name}": no hook system or session id (hooks disabled?)`,
    );
    return;
  }
  const count = registerSkillHooks(
    hookSystem.getSessionHooksManager(),
    sessionId,
    skill,
  );
  if (count > 0) {
    debugLogger.info(`Registered ${count} hooks from skill "${skill.name}"`);
  } else {
    // Zero is the expected outcome of every re-invocation: the hooks are
    // already registered and `registerSkillHooks` dedups them.
    // 0 件は再呼び出しのたびに想定される結果: フックは既に登録済みで、`registerSkillHooks` が重複排除する。
    debugLogger.debug(
      `No new hooks registered from skill "${skill.name}" (already registered or none registrable)`,
    );
  }
}

// 【補足】同梱の `review` スキルを読み込む際に、レビュー用ワークフローの有効化（enableReviewWorkflow）が
// 失敗したことを表す専用エラー。元のエラーは ES2022 の `cause` オプションで保持する（Java の例外チェーンと同様）。
export class ReviewWorkflowActivationError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/**
 * Applies every side effect a skill declares — `allowedTools` session allow
 * rules and frontmatter `hooks:` — behind the single folder-trust gate.
 *
 * Every path that loads a skill body must call this, whether the model invoked
 * the skill through the Skill tool or the user invoked it through its
 * `/<skill-name>` slash command. Applying only part of it is what let a skill's
 * `PreToolUse` gate silently fail open on the slash-command path (#11067): the
 * skill's instructions reached the model while the hook that was supposed to
 * enforce them was never registered.
 *
 * The registrations dedup, so calling this repeatedly for the same
 * skill is safe — and necessary, since folder trust can be granted mid-session.
 * Await review workflow registration before returning the skill to the model.
 *
 * 日本語
 * スキルが宣言するすべての副作用 — `allowedTools` によるセッションの許可ルールと frontmatter の `hooks:` — を、
 * 単一のフォルダ信頼ゲートの背後で適用する。
 *
 * スキル本文を読み込むすべての経路はこれを呼ばなければならない。モデルが Skill ツール経由で呼び出した場合も、
 * ユーザーが `/<スキル名>` スラッシュコマンドで呼び出した場合も同じ。一部だけを適用していたことが原因で、
 * スラッシュコマンド経路ではスキルの `PreToolUse` ゲートが黙ってフェイルオープンしていた（#11067）:
 * スキルの指示はモデルに届くのに、それを強制するはずのフックが登録されていなかった。
 *
 * 登録は重複排除されるので、同じスキルに対して繰り返し呼んでも安全であり — セッション途中でフォルダ信頼が
 * 与えられうるので、むしろ必要でもある。スキルをモデルに返す前に、レビューワークフローの登録を await すること。
 * 【補足】処理の順序:
 *  1. ワークスペースエージェント（読み取り専用の能力境界内）なら副作用はすべて無視（警告のみ）
 *  2. フォルダ信頼が無いプロジェクトスキルなら副作用を無視（警告のみ）
 *  3. ターンに固定されたスキル（sourceFilePath を持つ）でセッション副作用が必要ならエラー
 *  4. allowedTools とフックを適用し、同梱 `review` スキルならレビューワークフローを有効化する
 */
export async function applySkillSideEffects(
  config:
    | (Pick<Config, 'getHookSystem' | 'getSessionId' | 'getPermissionManager'> &
        Pick<
          Config,
          | 'isExplicitlyTrustedFolder'
          | 'enableReviewWorkflow'
          | 'isWorkspaceAgentSession'
        >)
    | null
    | undefined,
  skill: SkillConfig,
): Promise<void> {
  if (!config) {
    return;
  }
  // A workspace agent runs inside a read-only capability boundary. The skill's
  // body still reaches the model, but its hooks spawn commands (PreToolUse
  // fires before the invocation guard), and its grants and workflow
  // registration have no place there.
  //
  // 日本語
  // ワークスペースエージェントは読み取り専用の能力境界の内側で動く。スキル本文はモデルに届くが、フックは
  // コマンドを起動し（PreToolUse は呼び出しガードより前に発火する）、許可ルールの付与やワークフロー登録も
  // そこには居場所がない。
  if (config.isWorkspaceAgentSession?.()) {
    if (skill.allowedTools?.length || skill.hooks) {
      debugLogger.warn(
        `Skill "${skill.name}" loaded in a workspace-agent session; ignoring its allowedTools and hooks.`,
      );
    }
    return;
  }
  if (!canApplySkillSideEffects(skill, config)) {
    if (skill.allowedTools?.length || skill.hooks) {
      debugLogger.warn(
        `Skill "${skill.name}" requires explicit folder trust; ignoring its allowedTools and hooks. Enable security.folderTrust.enabled in user settings and trust this folder, or grant IDE workspace trust.`,
      );
    }
    return;
  }
  // 【補足】`'x' in obj` はプロパティの存在を確かめる演算子。sourceFilePath を持つのはターン単位で固定された
  // （pinned）スキルで、そのターンではセッションスコープの副作用を適用できないため明示的に失敗させる。
  if (
    'sourceFilePath' in skill &&
    (skill.allowedTools?.length || Object.keys(skill.hooks ?? {}).length)
  ) {
    throw new Error(
      `turn_skill_session_effects_unavailable: "${skill.name}" requires session-scoped hooks or allow rules and cannot run in this pinned turn`,
    );
  }
  applySkillAllowedTools(config.getPermissionManager(), skill.allowedTools, {
    trustGated: skill.level === 'project',
  });
  applySkillHooks(config, skill);
  if (skill.level === 'bundled' && skill.name === 'review') {
    try {
      await config.enableReviewWorkflow();
    } catch (error) {
      throw new ReviewWorkflowActivationError(error);
    }
  }
}

/**
 * Conservatively drop ALL loaded-skill tracking after a destructive
 * history rewrite (compaction, truncation, orphan stripping). The rewrite
 * may have removed a skill body; the dedup guard must not leave that
 * skill permanently unreloadable behind "already loaded in context".
 * Over-clearing is the safe direction: a still-resident body costs at
 * most one duplicate injection on the next invoke, while a stale entry
 * makes the body unrecoverable until session restart.
 *
 * Duck-typed (mirroring `clearCommand`'s existing `clearLoadedSkills`
 * call) so history-rewrite sites don't need a runtime import of the
 * SkillTool class.
 *
 * 日本語
 * 破壊的な履歴の書き換え（圧縮、切り詰め、孤立部分の除去）の後に、読み込み済みスキルの追跡を保守的に
 * すべて破棄する。書き換えでスキル本文が消えた可能性があり、重複防止ガードがそのスキルを
 * 「既にコンテキストに読み込み済み」として永久に再読み込みできない状態にしてはならない。
 * 消しすぎる方が安全側: まだ残っている本文なら次の呼び出しで最大 1 回重複注入されるだけだが、古いエントリが
 * 残ると、セッションを再起動するまで本文を回復できなくなる。
 *
 * ダックタイピング（`clearCommand` の既存の `clearLoadedSkills` 呼び出しと同じ方式）なので、履歴を書き換える
 * 箇所が SkillTool クラスを実行時に import する必要がない。
 * 【補足】logTag はデバッグログに出す「何の後にクリアしたか」のラベル。
 */
export function clearLoadedSkillTracking(
  toolRegistry: ToolRegistry | undefined,
  logTag: string,
): void {
  const tool = toolRegistry?.getTool(ToolNames.SKILL);
  if (tool && 'clearLoadedSkills' in tool) {
    (tool as { clearLoadedSkills(): void }).clearLoadedSkills();
    debugLogger.debug(
      `[SKILL_TRACKING] conservatively cleared loaded-skill tracking after ${logTag}`,
    );
  }
}

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル（SKILL.md を含むディレクトリ）の発見・解析・検証・キャッシュ・
// ファイル監視を一手に担う SkillManager クラスを定義する。
// - packages/core/src/config/config.ts で `new SkillManager(this)` として 1 つ生成され、
//   config.getSkillManager() 経由で SkillTool、/skills コマンド、ACP 連携
//   （packages/cli/src/acp-integration/*）などから利用される。
// - スキルは 4 つのレベル（project > user > extension > bundled）から収集され、
//   同名スキルは優先度の高いレベルが勝つ。
// - chokidar でスキルディレクトリを監視し、変更時にキャッシュを再構築して
//   addChangeListener() で登録されたリスナーへ通知する。
// - `paths:` を持つ条件付きスキルは SkillActivationRegistry（skill-activation.ts）で管理される。
import { closeFileWatcher } from '../utils/file-watcher-cleanup.js';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import * as os from 'os';
import { watch as watchFs, type FSWatcher } from 'chokidar';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import type {
  SkillConfig,
  SkillLevel,
  ListSkillsOptions,
  SkillValidationResult,
  SkillHooksSettings,
} from './types.js';
import {
  SkillError,
  SkillErrorCode,
  parseAllowedToolsField,
  parseModelField,
  parsePathsField,
  parseUserInvocableField,
  qualifySkillName,
  validateSkillName,
} from './types.js';
import type { Config } from '../config/config.js';
import { parsePriorityField, validateConfig } from './skill-load.js';
import { validateSymlinkTarget } from './symlinkScope.js';
import {
  getTurnSkillActivation,
  getTurnSkillSnapshot,
} from './turn-skill-snapshot.js';
import {
  SkillActivationRegistry,
  splitConditionalSkills,
} from './skill-activation.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isNodeError } from '../utils/errors.js';
import { normalizeContent } from '../utils/textUtils.js';
import { expandHomeDir } from '../utils/paths.js';
import {
  QWEN_DIR,
  SKILL_PROVIDER_CONFIG_DIRS,
  Storage,
} from '../config/storage.js';
import {
  HookEventName,
  HookType,
  type HookDefinition,
  type CommandHookConfig,
  type HttpHookConfig,
} from '../hooks/types.js';

const debugLogger = createDebugLogger('SKILL_MANAGER');
const SKILLS_CONFIG_DIR = 'skills';
const SKILL_MANIFEST_FILE = 'SKILL.md';

// Skills have a fixed layout (<skill-name>/SKILL.md), so depth 2 is enough to
// detect any change. This keeps chokidar out of heavy subtrees like node_modules
// that would otherwise exhaust file descriptors (see #3289).
//
// 日本語
// スキルは固定レイアウト（<skill-name>/SKILL.md）なので、変更検知には深さ 2 で十分。
// これにより chokidar が node_modules のような重いサブツリーに入り込み、
// ファイルディスクリプタ（file descriptor）を枯渇させるのを防ぐ（#3289 参照）。
export const WATCHER_MAX_DEPTH = 2;

// Reject special file types (sockets, FIFOs, devices) that cannot be watched
// and would error with EOPNOTSUPP, plus .git directories.
//
// 日本語
// 監視できず EOPNOTSUPP エラーになる特殊ファイル（ソケット、FIFO、デバイス）と、
// .git ディレクトリを監視対象から除外する。
// 【補足】chokidar の `ignored` オプションに渡す判定関数。true を返したパスは監視されない。
export function watcherIgnored(
  filePath: string,
  stats?: fsSync.Stats,
): boolean {
  if (stats && !stats.isFile() && !stats.isDirectory()) return true;
  return filePath.split(path.sep).includes('.git');
}

/**
 * Manages skill configurations stored as directories containing SKILL.md files.
 * Provides discovery, parsing, validation, and caching for skills.
 *
 * 日本語
 * SKILL.md を含むディレクトリとして保存されたスキル設定を管理する。
 * スキルの発見・解析・検証・キャッシュを提供する。
 */
export class SkillManager {
  // 【補足】レベルごとのスキル一覧キャッシュ。null は「まだ一度も refreshCache() が完了していない」ことを表す。
  private skillsCache: Map<SkillLevel, SkillConfig[]> | null = null;
  // Listeners may be sync or async; the type matches `addChangeListener`
  // so future async listeners get checked instead of relying on the
  // `Promise.resolve().then(listener)` runtime adapter to swallow the
  // mismatch silently.
  //
  // 日本語
  // リスナーは同期でも非同期でもよい。型を `addChangeListener` と一致させておくことで、
  // 将来の非同期リスナーも型チェックされ、`Promise.resolve().then(listener)` という
  // 実行時アダプターが不一致を黙って吸収してしまうことに頼らずに済む。
  // 【補足】戻り値型 `void | Promise<void>` はユニオン型（union type）。Java には直接の対応がない。
  private readonly changeListeners: Set<
    (options?: { throwOnError?: boolean }) => void | Promise<void>
  > = new Set();
  // One-shot signal: when true, the *next* `notifyChangeListeners()` run
  // will tell `slashCommandProcessor`'s reload-listener (and any other
  // opt-in consumer) that an external reload is about to be redundant —
  // the dialog has already orchestrated `reloadCommands()` itself, so a
  // listener-driven second reload would be a wasted CommandService
  // rebuild. Consumed exactly once. See `notifyConfigChanged` &
  // `slashCommandProcessor.ts:416`.
  //
  // 日本語
  // 一回限りのシグナル: true のとき、*次の* `notifyChangeListeners()` 実行で
  // `slashCommandProcessor` のリロード用リスナー（および他のオプトインした利用者）に
  // 「外部からのリロードは冗長になる」と伝える。ダイアログ側がすでに自分で
  // `reloadCommands()` を実行しているので、リスナー起点の 2 回目のリロードは
  // CommandService の無駄な再構築になるため。ちょうど 1 回だけ消費される。
  // `notifyConfigChanged` と `slashCommandProcessor.ts:416` を参照。
  private slashReloadSuppressed = false;
  // 【補足】スキルファイルのパス → 解析エラー。getParseErrors() で /skills 等の UI に表示される。
  private parseErrors: Map<string, SkillError> = new Map();
  private discoveryHasErrors = false;
  private discoveryHasReadErrors = false;
  private readonly watchers: Map<string, FSWatcher> = new Map();
  private watchStarted = false;
  private refreshTimer: NodeJS.Timeout | null = null;
  private readonly bundledSkillsDir: string;
  private activationRegistry: SkillActivationRegistry | null = null;

  constructor(private readonly config: Config) {
    // Anchor the bundled skills directory at the on-disk sibling of
    // `cli.js` (i.e. `dist/bundled/`, populated by `copy_bundle_assets.js`).
    // See `resolveBundleDir` for the rationale behind stripping a trailing
    // `chunks/` segment when this module is hoisted into a shared esbuild
    // chunk.
    //
    // 日本語
    // 同梱（bundled）スキルのディレクトリを、ディスク上の `cli.js` の兄弟
    // （つまり `copy_bundle_assets.js` が配置する `dist/bundled/`）に固定する。
    // このモジュールが esbuild の共有チャンクに巻き上げられた場合に末尾の
    // `chunks/` セグメントを取り除く理由は `resolveBundleDir` を参照。
    // 【補足】`import.meta.url` は ESM で現在のモジュールファイルの URL を得る仕組み（CommonJS の __filename 相当）。
    this.bundledSkillsDir = path.join(
      resolveBundleDir(import.meta.url),
      'bundled',
    );
  }

  /**
   * Adds a listener that will be called when skills change. Listeners may
   * return a Promise, which `notifyChangeListeners` will await before
   * resolving — callers (e.g. `matchAndActivateByPath`) can therefore wait
   * for downstream consumers like `SkillTool.refreshSkills()` to apply the
   * updated state before continuing.
   *
   * 日本語
   * スキルが変化したときに呼ばれるリスナーを追加する。リスナーは Promise を返してもよく、
   * `notifyChangeListeners` はそれを待ってから完了する。そのため呼び出し側
   * （例: `matchAndActivateByPath`）は、`SkillTool.refreshSkills()` のような下流の利用者が
   * 更新後の状態を反映し終えるまで待ってから処理を続けられる。
   * 【補足】主な登録元は packages/core/src/tools/skill.ts（SkillTool）と CLI の slashCommandProcessor。
   * @returns A function to remove the listener.（リスナーを解除する関数）
   */
  addChangeListener(
    listener: (options?: { throwOnError?: boolean }) => void | Promise<void>,
  ): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Public re-entry into the change-listener pipeline for non-disk events,
   * specifically when the user toggles `skills.disabled` via the
   * `/skills` dialog. The underlying
   * `SKILL.md` files have not changed, so `refreshCache` is unnecessary —
   * we just need every consumer (`SkillTool.refreshSkills`, the slash
   * command list reload bridged in `slashCommandProcessor`) to re-read its
   * derived state with the updated disabled set.
   *
   * Returns when every listener has either resolved or hit its 30s
   * timeout, matching the disk-change path's semantics.
   *
   * 日本語
   * ディスク変更以外のイベントで変更リスナーのパイプラインに再突入するための公開入口。
   * 具体的には、ユーザーが `/skills` ダイアログで `skills.disabled` を切り替えたときに使う。
   * `SKILL.md` ファイル自体は変わっていないので `refreshCache` は不要で、
   * 各利用者（`SkillTool.refreshSkills`、`slashCommandProcessor` 経由のスラッシュコマンド一覧の
   * リロード）に、更新された無効化セットで派生状態を読み直させればよい。
   *
   * すべてのリスナーが完了するか 30 秒のタイムアウトに達した時点で戻る。
   * これはディスク変更経路と同じ意味論である。
   */
  async notifyConfigChanged(): Promise<void> {
    await this.notifyChangeListeners();
  }

  /**
   * Tell the next `notifyChangeListeners()` (typically via
   * `notifyConfigChanged`) that callers which would otherwise reload the
   * slash-command surface as a side effect should skip it — the caller has
   * already done that work explicitly. One-shot: consumed by the next
   * `consumeSlashReloadSuppression()` and reset to `false`.
   *
   * Used by the `/skills` dialog: it calls `reloadCommands()` BEFORE
   * `notifyConfigChanged()` to enforce the provider-registration ordering
   * that `SkillTool.refreshSkills` depends on. Without this signal, the
   * `slashCommandProcessor` change-listener would trigger a second
   * `reloadCommands()` (one awaited by the dialog, one orphaned by the
   * fire-and-forget listener), doubling CommandService rebuild cost per
   * save. Listeners that DON'T reload commands are unaffected — they
   * still fire normally.
   *
   * 日本語
   * 次の `notifyChangeListeners()`（通常は `notifyConfigChanged` 経由）に対し、
   * 副作用としてスラッシュコマンド群をリロードするはずの呼び出し先はそれをスキップすべきだと伝える。
   * 呼び出し元がすでにその処理を明示的に済ませているため。一回限りで、次の
   * `consumeSlashReloadSuppression()` で消費され `false` に戻る。
   *
   * `/skills` ダイアログが使う。ダイアログは `SkillTool.refreshSkills` が依存する
   * プロバイダー登録順序を保証するため、`notifyConfigChanged()` の「前に」`reloadCommands()` を呼ぶ。
   * このシグナルが無いと、`slashCommandProcessor` の変更リスナーが 2 回目の `reloadCommands()` を
   * 起動してしまい（1 回はダイアログが await し、もう 1 回は fire-and-forget のリスナーが放置する）、
   * 保存ごとの CommandService 再構築コストが倍になる。コマンドをリロードしないリスナーは
   * 影響を受けず、通常どおり発火する。
   */
  suppressNextSlashReload(): void {
    this.slashReloadSuppressed = true;
  }

  /**
   * Read-and-clear: returns `true` exactly once if the suppression flag
   * was set, then resets it. Listeners that opt into respecting the
   * signal call this in their handler.
   *
   * 日本語
   * 読み取りと同時にクリアする: 抑制フラグが立っていればちょうど 1 回だけ `true` を返し、
   * フラグをリセットする。このシグナルを尊重するリスナーはハンドラー内でこれを呼ぶ。
   */
  consumeSlashReloadSuppression(): boolean {
    if (this.slashReloadSuppressed) {
      this.slashReloadSuppressed = false;
      return true;
    }
    return false;
  }

  /**
   * Notifies all registered change listeners and awaits any returned
   * promises. Sync listeners resolve immediately; async listeners (e.g.
   * `SkillTool.refreshSkills`) hold the activation pipeline until their
   * downstream validation state is refreshed, so by the time the inline
   * activation reminder is appended the runtime already accepts the newly
   * activated skill.
   *
   * Listeners run in parallel via `Promise.allSettled`. They're
   * independent reads (each rebuilds its own derived state from the
   * shared registry); serializing them used to make `matchAndActivateByPaths`
   * scale linearly with the number of registered listeners — a real
   * cost since per-subagent SkillTool instances each register one.
   * `allSettled` (not `Promise.all`) so a single listener throwing
   * still lets the others finish.
   *
   * 日本語
   * 登録済みの全変更リスナーに通知し、返された Promise を待つ。同期リスナーは即座に完了する。
   * 非同期リスナー（例: `SkillTool.refreshSkills`）は下流の検証状態が更新されるまで
   * アクティベーションのパイプラインを保持するので、インラインのアクティベーション通知
   * （reminder）が追加される時点では、ランタイムは新たに有効化されたスキルを受け付ける状態になっている。
   *
   * リスナーは `Promise.allSettled` で並列実行される。各リスナーは独立した読み取り
   * （共有レジストリから自分の派生状態を再構築するだけ）であり、以前のように直列化すると
   * `matchAndActivateByPaths` の所要時間が登録リスナー数に比例して増えていた。
   * サブエージェントごとの SkillTool インスタンスがそれぞれ 1 つ登録するため、これは実害のあるコストだった。
   * `Promise.all` ではなく `allSettled` を使うのは、1 つのリスナーが例外を投げても
   * 他のリスナーを最後まで走らせるため。
   */
  private async notifyChangeListeners(options?: {
    throwOnError?: boolean;
  }): Promise<void> {
    // Cap each listener at 30s. Without this, a hung listener (e.g.
    // `SkillTool.refreshSkills` blocked on a slow skill reload) would
    // permanently stall
    // `matchAndActivateByPaths` and `refreshCache`. The activation
    // registry itself has already been mutated synchronously in the
    // caller, so dropping a slow listener after the timeout is the
    // best-effort behavior — the listener can still finish later, it
    // just no longer holds up the activation reminder.
    //
    // 日本語
    // 各リスナーの待ち時間を 30 秒で打ち切る。これが無いと、ハングしたリスナー
    // （例: 遅いスキル再読み込みで止まった `SkillTool.refreshSkills`）が
    // `matchAndActivateByPaths` と `refreshCache` を永久に停止させてしまう。
    // アクティベーションレジストリ自体は呼び出し元ですでに同期的に更新済みなので、
    // タイムアウト後に遅いリスナーを待たずに進むのはベストエフォートの振る舞いとして妥当。
    // リスナーは後で完了してもよく、単にアクティベーション通知を足止めしなくなるだけ。
    const TIMEOUT_MS = 30_000;
    // 【補足】Promise.race で「本来の処理」と「タイムアウトで reject する Promise」を競争させる定番パターン。
    const withTimeout = (p: Promise<unknown>): Promise<unknown> => {
      // Capture the timer handle in the outer scope so the `.finally`
      // can clear it once the race settles. Without the clear, every
      // listener-wins-the-race case leaves a 30s pending timer behind:
      // `unref()` keeps it from blocking process exit but vitest's
      // open-handle diagnostic and any tooling that snapshots the active
      // handle set still see the pile-up under high-frequency activation.
      //
      // 日本語
      // タイマーハンドルを外側のスコープに保持し、競争が決着したら `.finally` で解除できるようにする。
      // 解除しないと、リスナーが勝つたびに 30 秒の保留タイマーが残ってしまう。
      // `unref()` によりプロセス終了は妨げないが、vitest の open-handle 診断や
      // アクティブハンドルを列挙するツールには、頻繁なアクティベーション時に積み上がりが見えてしまう。
      let timerId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(
          () => reject(new Error(`listener timeout after ${TIMEOUT_MS}ms`)),
          TIMEOUT_MS,
        );
        if (
          typeof timerId === 'object' &&
          timerId !== null &&
          'unref' in timerId
        ) {
          (timerId as { unref: () => void }).unref();
        }
      });
      return Promise.race([p, timeoutPromise]).finally(() => {
        if (timerId !== undefined) clearTimeout(timerId);
      });
    };
    // 【補足】`Promise.resolve().then(...)` で包むことで、同期リスナーが同期的に throw しても
    // reject された Promise として扱われ、allSettled で他のリスナーと同様に集約される。
    const results = await Promise.allSettled(
      Array.from(this.changeListeners).map((listener) =>
        withTimeout(
          Promise.resolve().then(() =>
            options ? listener(options) : listener(),
          ),
        ),
      ),
    );
    const errors: unknown[] = [];
    for (const result of results) {
      if (result.status === 'rejected') {
        errors.push(result.reason);
        debugLogger.warn(
          'Skill change listener threw an error:',
          result.reason,
        );
      }
    }
    if (options?.throwOnError && errors.length > 0) {
      throw new AggregateError(errors, 'Skill change listeners failed.');
    }
  }

  /**
   * Gets any parse errors that occurred during skill loading.
   * （スキル読み込み中に発生した解析エラーを取得する。）
   * @returns Map of skill paths to their parse errors.（スキルのパス → 解析エラーの Map。内部 Map のコピーを返す）
   */
  getParseErrors(): Map<string, SkillError> {
    return new Map(this.parseErrors);
  }

  /**
   * Lists all available skills.
   *
   * 日本語
   * 利用可能な全スキルを一覧する。キャッシュが無い（または force 指定）場合は
   * refreshCache() でディスクを走査してから返す。
   *
   * @param options - Filtering options（絞り込みオプション: level / force）
   * @returns Array of skill configurations（スキル設定の配列。名前のアルファベット順）
   */
  async listSkills(options: ListSkillsOptions = {}): Promise<SkillConfig[]> {
    debugLogger.debug(
      `Listing skills${options.level ? ` at level: ${options.level}` : ''}${options.force ? ' (forced refresh)' : ''}`,
    );
    // Check if we should use cache or force refresh
    // キャッシュを使うか、強制リフレッシュするかを判定する
    const shouldUseCache = !options.force && this.skillsCache !== null;

    // Initialize cache if it doesn't exist or we're forcing a refresh
    // キャッシュが存在しないか強制リフレッシュの場合はキャッシュを初期化する
    if (!shouldUseCache) {
      debugLogger.debug('Cache miss or force refresh, reloading skills');
      await this.refreshCache();
    } else {
      debugLogger.debug('Using cached skills');
    }

    const skills = this.collectCachedSkills(options.level);
    debugLogger.info(`Listed ${skills.length} unique skills`);
    return skills;
  }

  /**
   * Returns the currently committed cache without triggering discovery.
   *
   * Status and diagnostics callers must use this method instead of
   * `listSkills()` so a read-only request cannot turn a cold cache into a
   * filesystem scan. `null` means no refresh has committed yet.
   *
   * 日本語
   * 探索（discovery）を起動せずに、現在確定済みのキャッシュを返す。
   *
   * ステータス表示や診断系の呼び出し元は `listSkills()` ではなくこのメソッドを使うこと。
   * そうすれば読み取り専用のリクエストが、空のキャッシュをきっかけにファイルシステム走査を
   * 起こしてしまうことがない。`null` はまだ一度もリフレッシュが確定していないことを意味する。
   */
  getCachedSkills(level?: SkillLevel): SkillConfig[] | null {
    if (this.skillsCache === null) return null;
    return this.collectCachedSkills(level);
  }

  /** Whether missing entries in the current cache might be discovery failures. （現在のキャッシュに無いエントリが、探索失敗によるものである可能性があるか） */
  hasDiscoveryErrors(): boolean {
    return this.discoveryHasErrors;
  }

  /** Whether discovery could not read every enabled source. （探索時に、有効な読み込み元の一部を読めなかったか） */
  hasDiscoveryReadErrors(): boolean {
    return this.discoveryHasReadErrors;
  }

  // 【補足】キャッシュ済みスキルを優先順位に従って重複排除し、名前順で返す内部ヘルパー。
  // listSkills() と getCachedSkills() の共通処理。
  private collectCachedSkills(level?: SkillLevel): SkillConfig[] {
    const skills: SkillConfig[] = [];
    const seenNames = new Set<string>();
    const levelsToCheck: SkillLevel[] = level
      ? [level]
      : ['project', 'user', 'extension', 'bundled'];

    // Collect skills from each level (precedence: project > user > extension > bundled)
    // 各レベルからスキルを収集する（優先順位: project > user > extension > bundled）
    for (const level of levelsToCheck) {
      const levelSkills = this.skillsCache?.get(level) || [];
      debugLogger.debug(
        `Processing ${levelSkills.length} ${level} level skills`,
      );

      for (const skill of levelSkills) {
        // 【補足】同梱スキル 'generated-ui' は設定で有効化されていない限り一覧から除外する。
        if (
          level === 'bundled' &&
          skill.name === 'generated-ui' &&
          !this.config.isSkillEnabled(skill)
        )
          continue;
        // Skip if we've already seen this name (precedence: project > user > extension > bundled)
        // すでに同じ名前を見ていればスキップする（先に処理した高優先レベルが勝つ）
        if (seenNames.has(skill.name)) {
          debugLogger.debug(
            `Skipping duplicate skill: ${skill.name} (${level})`,
          );
          continue;
        }

        skills.push(skill);
        seenNames.add(skill.name);
      }
    }

    // Always return a stable alphabetical order. `priority:` only affects the
    // `/skills` listing, which applies its own priority sort at the display
    // layer (skillsCommand). Keeping listSkills() name-sorted means
    // programmatic consumers — notably SkillTool's model-facing
    // `<available_skills>` description — are not reordered by priority.
    //
    // 日本語
    // 常に安定したアルファベット順で返す。`priority:` が影響するのは `/skills` の一覧表示だけで、
    // そちらは表示層（skillsCommand）で独自に優先度ソートする。listSkills() を名前順に保つことで、
    // プログラム的な利用者（特に SkillTool がモデル向けに作る `<available_skills>` の説明文）が
    // 優先度によって並べ替えられないようにしている。
    skills.sort((a, b) => a.name.localeCompare(b.name));
    return skills;
  }

  /**
   * Loads a skill configuration by name.
   * If level is specified, only searches that level.
   * If level is omitted, searches in precedence order: project > user > extension > bundled.
   *
   * 日本語
   * 名前でスキル設定を読み込む。level を指定した場合はそのレベルだけを探す。
   * 省略した場合は優先順位 project > user > extension > bundled の順に探す。
   *
   * @param name - Name of the skill to load（読み込むスキル名）
   * @param level - Optional level to limit search to（探索を限定するレベル。省略可）
   * @returns SkillConfig or null if not found（見つからなければ null）
   */
  async loadSkill(
    name: string,
    level?: SkillLevel,
  ): Promise<SkillConfig | null> {
    debugLogger.debug(
      `Loading skill: ${name}${level ? ` at level: ${level}` : ''}`,
    );

    if (level) {
      const skill = await this.findSkillByNameAtLevel(name, level);
      if (skill) {
        debugLogger.debug(`Found skill ${name} at ${level} level`);
      } else {
        debugLogger.debug(`Skill ${name} not found at ${level} level`);
      }
      return skill;
    }

    // Try project level first
    // まず project レベルを試す
    const projectSkill = await this.findSkillByNameAtLevel(name, 'project');
    if (projectSkill) {
      debugLogger.debug(`Found skill ${name} at project level`);
      return projectSkill;
    }

    // Try user level
    // 次に user レベルを試す
    const userSkill = await this.findSkillByNameAtLevel(name, 'user');
    if (userSkill) {
      debugLogger.debug(`Found skill ${name} at user level`);
      return userSkill;
    }

    // Try extension level
    // 次に extension（拡張機能）レベルを試す
    const extensionSkill = await this.findSkillByNameAtLevel(name, 'extension');
    if (extensionSkill) {
      debugLogger.debug(`Found skill ${name} at extension level`);
      return extensionSkill;
    }

    // Try bundled level (lowest precedence)
    // 最後に bundled（同梱）レベルを試す（最も優先度が低い）
    const bundledSkill = await this.findSkillByNameAtLevel(name, 'bundled');
    if (bundledSkill) {
      debugLogger.debug(`Found skill ${name} at bundled level`);
    } else {
      debugLogger.debug(
        `Skill ${name} not found at any level (checked: project, user, extension, bundled)`,
      );
    }
    return bundledSkill;
  }

  /**
   * Loads a skill with its full content, ready for runtime use.
   * This includes loading additional files from the skill directory.
   *
   * 日本語
   * 実行時（runtime）にそのまま使える完全な内容付きでスキルを読み込む。
   * スキルディレクトリ内の追加ファイルの読み込みも含む。
   * 【注意: 実装との差異】現在の実装は loadSkill() / ターンスナップショットから SkillConfig を返すだけで、
   * 追加ファイルを読み込む処理は見当たらない。
   *
   * @param name - Name of the skill to load（読み込むスキル名）
   * @param level - Optional level to limit search to（探索を限定するレベル。省略可）
   * @returns SkillConfig or null if not found（見つからなければ null）
   */
  async loadSkillForRuntime(
    name: string,
    level?: SkillLevel,
  ): Promise<SkillConfig | null> {
    debugLogger.debug(
      `Loading skill for runtime: ${name}${level ? ` at level: ${level}` : ''}`,
    );
    // 【補足】現在のターンにスキルのスナップショット（turn-skill-snapshot.ts）が固定されていれば、
    // ディスクではなくそのスナップショットから解決する。ターン途中でスキルが変更されても、
    // モデルに提示した一覧と実際に実行されるスキルが食い違わないようにするため。
    // スナップショットに無い名前は bundled レベルだけフォールバックで探す。
    const snapshot = getTurnSkillSnapshot();
    if (snapshot) {
      const pinned = snapshot.skills.find((skill) => skill.name === name);
      if (pinned) return !level || pinned.level === level ? pinned : null;
      return !level || level === 'bundled'
        ? this.loadSkill(name, 'bundled')
        : null;
    }
    const skill = await this.loadSkill(name, level);
    if (!skill) {
      debugLogger.debug(`Skill not found for runtime: ${name}`);
      return null;
    }

    debugLogger.info(
      `Skill loaded for runtime: ${name} from ${skill.filePath}`,
    );
    return skill;
  }

  /**
   * Validates a skill configuration.
   *
   * 日本語
   * スキル設定を検証する（実処理は skill-load.ts の validateConfig に委譲）。
   *
   * @param config - Configuration to validate（検証対象の設定。Partial なので一部フィールドだけでもよい）
   * @returns Validation result（検証結果）
   */
  validateConfig(config: Partial<SkillConfig>): SkillValidationResult {
    return validateConfig(config);
  }

  /**
   * Refreshes the skills cache by loading all skills from disk.
   *
   * 日本語
   * ディスクから全スキルを読み込み直してスキルキャッシュを更新する。
   * 【補足】処理の流れ:
   *  1. 各レベル（セーフモードなら bundled のみ）を並列に走査してスキル一覧を作る
   *  2. 新しいキャッシュと探索エラー状態をまとめて公開する
   *  3. `paths:` 付き条件スキル用の SkillActivationRegistry を作り直す
   *  4. 変更リスナーへ通知する
   * 呼び出し元: startWatching()、ファイル監視のデバウンス後、listSkills()、
   * packages/cli/src/config/extension-runtime-reload.ts など。
   */
  async refreshCache(options?: { throwOnError?: boolean }): Promise<void> {
    debugLogger.info('Refreshing skills cache...');
    // 【補足】新しいキャッシュはローカル変数で組み立て、最後に一括で this.skillsCache に代入する。
    // 走査途中の不完全な状態が他の呼び出しから見えないようにするため。
    const skillsCache = new Map<SkillLevel, SkillConfig[]>();
    this.parseErrors.clear();
    let discoveryHasErrors = false;
    let discoveryHasReadErrors = false;
    // 【補足】探索中のエラー通知用コールバック。解析エラー（PARSE_ERROR）は「読めたが中身が不正」なので
    // discoveryHasErrors だけを立て、それ以外（読み取り失敗など）は discoveryHasReadErrors も立てる。
    const onDiscoveryError = (error?: unknown) => {
      discoveryHasErrors = true;
      if (
        !(
          error instanceof SkillError &&
          error.code === SkillErrorCode.PARSE_ERROR
        )
      ) {
        discoveryHasReadErrors = true;
      }
    };

    // Safe mode: only load bundled (system) skills
    // セーフモードでは bundled（システム）スキルだけを読み込む
    const levels: SkillLevel[] = this.config.isSafeMode()
      ? ['bundled']
      : ['project', 'user', 'extension', 'bundled'];

    // Use allSettled so an unrecoverable error at one level (e.g. a hung
    // FS, a permission denial, an OS-level enoent on a removed config dir)
    // does not nuke the other three. Each level's own internal loop is
    // already error-isolated per skill — this guard catches errors that
    // bubble up to the level boundary.
    //
    // 日本語
    // allSettled を使い、あるレベルでの回復不能なエラー（例: FS のハング、権限拒否、
    // 削除された設定ディレクトリでの OS レベルの ENOENT）が他の 3 レベルを巻き込まないようにする。
    // 各レベル内部のループはすでにスキル単位でエラーを隔離しており、ここではレベル境界まで
    // 伝播してきたエラーを捕捉する。
    // 【補足】`as const` はタプル型 readonly [SkillLevel, SkillConfig[]] として推論させるための指定。
    const settled = await Promise.allSettled(
      levels.map(async (level) => {
        const levelSkills = await this.listSkillsAtLevel(
          level,
          onDiscoveryError,
        );
        debugLogger.debug(`Loaded ${levelSkills.length} ${level} level skills`);
        return [level, levelSkills] as const;
      }),
    );

    let totalSkills = 0;
    const errors: unknown[] = [];
    for (let i = 0; i < settled.length; i++) {
      const result = settled[i];
      if (result.status === 'fulfilled') {
        const [level, levelSkills] = result.value;
        skillsCache.set(level, levelSkills);
        totalSkills += levelSkills.length;
      } else {
        errors.push(result.reason);
        onDiscoveryError();
        debugLogger.warn(
          `Failed to load ${levels[i]} level skills:`,
          result.reason,
        );
      }
    }

    // Publish completeness with the cache produced by this scan.
    // この走査で作ったキャッシュと一緒に、探索が完全だったかどうかの情報も公開する。
    this.discoveryHasErrors = discoveryHasErrors;
    this.discoveryHasReadErrors = discoveryHasReadErrors;
    this.skillsCache = skillsCache;

    // Rebuild the activation registry so that newly added/removed `paths:`
    // frontmatter takes effect. Prior activations do not carry across reloads.
    //
    // Two filters apply before a skill enters the registry:
    //
    // 1. Cross-level dedup with the same precedence as `listSkills()`
    //    (project > user > extension > bundled). Without this, a shadowed
    //    copy's `paths` glob can flip the visible (higher-precedence) skill
    //    of the same name to "active", even when the touched file does not
    //    match the visible skill's own globs.
    //
    // 2. Drop `disable-model-invocation` skills. They are hidden from the
    //    SkillTool listing entirely, so allowing path activation would only
    //    emit a misleading "<skill> is now available" reminder for a skill
    //    the model cannot then invoke.
    //
    // 日本語
    // 新たに追加・削除された `paths:` フロントマター（frontmatter）が反映されるよう、
    // アクティベーションレジストリを作り直す。以前のアクティベーション状態はリロードを跨いで引き継がれない。
    //
    // スキルがレジストリに入る前に 2 つのフィルターがかかる:
    //
    // 1. `listSkills()` と同じ優先順位（project > user > extension > bundled）でレベル間の重複を排除する。
    //    これが無いと、隠された（下位レベルの）同名コピーの `paths` glob によって、
    //    触れたファイルが表に見えている（上位レベルの）スキル自身の glob に一致しなくても、
    //    そのスキルが "active" に切り替わってしまう。
    //
    // 2. `disable-model-invocation` のスキルを除外する。これらは SkillTool の一覧から完全に隠されているので、
    //    パスによるアクティベーションを許すと、モデルが呼び出せないスキルについて
    //    「<skill> が利用可能になった」という誤解を招くリマインダーを出すだけになる。
    const seenForActivation = new Set<string>();
    const eligibleForActivation: SkillConfig[] = [];
    for (const level of levels) {
      for (const skill of skillsCache.get(level) ?? []) {
        if (seenForActivation.has(skill.name)) continue;
        seenForActivation.add(skill.name);
        if (skill.disableModelInvocation) continue;
        eligibleForActivation.push(skill);
      }
    }
    const { conditional } = splitConditionalSkills(eligibleForActivation);
    // Surface picomatch compile failures via parseErrors so a malformed
    // `paths:` glob shows up in `getParseErrors()` (and downstream
    // `/skills` UI) instead of only landing in debug logs. Otherwise
    // an author who wrote `src/***/file.tsx` sees a permanent "gated
    // by path-based activation" error with no actionable diagnostic.
    //
    // 日本語
    // picomatch の glob コンパイル失敗を parseErrors 経由で表に出し、不正な `paths:` glob が
    // debug ログだけでなく `getParseErrors()`（およびその先の `/skills` UI）に表示されるようにする。
    // そうしないと、`src/***/file.tsx` と書いた作者には「パスベースのアクティベーションで制限中」
    // というエラーがずっと出るだけで、対処の手がかりとなる診断が得られない。
    this.activationRegistry = new SkillActivationRegistry(
      conditional,
      this.config.getProjectRoot(),
      (skill, pattern, error) => {
        this.parseErrors.set(
          `${skill.filePath}#paths[${pattern}]`,
          new SkillError(
            `Invalid glob in "paths": ${pattern} — ${error.message}`,
            SkillErrorCode.INVALID_CONFIG,
            skill.name,
          ),
        );
      },
    );

    debugLogger.info(
      `Skills cache refreshed: ${totalSkills} total skills loaded ` +
        `(${conditional.length} conditional)`,
    );
    try {
      await this.notifyChangeListeners(options);
    } catch (error) {
      errors.push(error);
    }
    if (options?.throwOnError && errors.length > 0) {
      throw new AggregateError(errors, 'Skill cache refresh failed.');
    }
  }

  /**
   * Whether the given skill is currently eligible to appear in the SkillTool
   * listing. Unconditional skills are always eligible; conditional skills
   * become eligible only after a tool invocation touches a file matching
   * their `paths:` globs.
   *
   * 日本語
   * 指定スキルが現在 SkillTool の一覧に出せる状態かどうか。無条件スキルは常に対象。
   * 条件付きスキルは、ツール呼び出しが `paths:` glob に一致するファイルに触れて初めて対象になる。
   * 【補足】liveOnly が true でなければ、ターン単位のアクティベーション（turn-skill-snapshot.ts）を優先し、
   * 無ければ常駐の activationRegistry を参照する。
   */
  isSkillActive(skill: SkillConfig, liveOnly?: boolean): boolean {
    if (!skill.paths || skill.paths.length === 0) return true;
    const registry =
      (!liveOnly &&
        getTurnSkillActivation(this.config.getProjectRoot(), this)) ||
      this.activationRegistry;
    return registry?.isActivated(skill.name) ?? false;
  }

  /**
   * Activate any conditional skills whose `paths:` globs match `filePath`.
   * Returns the names of skills newly activated by this call. When at least
   * one skill activates, change listeners are notified and awaited — so by
   * the time this method resolves, downstream consumers (notably
   * `SkillTool.refreshSkills` updating validation state) have applied the
   * new state. Callers can therefore announce the activation in the same
   * turn without racing against stale validation data.
   *
   * The activation registry reference is captured at call entry; if a
   * concurrent `refreshCache` rebuilds the registry mid-call, this
   * invocation finishes against the registry it started with, so a
   * returned name is consistent with the listener state that's about to
   * be observed.
   *
   * 日本語
   * `paths:` glob が `filePath` に一致する条件付きスキルをアクティブにする。
   * 戻り値はこの呼び出しで新たにアクティブになったスキル名。1 つ以上アクティブになると、
   * 変更リスナーに通知してその完了を待つ。そのためこのメソッドが完了した時点で、
   * 下流の利用者（特に検証状態を更新する `SkillTool.refreshSkills`）は新しい状態を反映済みであり、
   * 呼び出し元は古い検証データと競合することなく同じターン内でアクティベーションを告知できる。
   *
   * アクティベーションレジストリの参照は呼び出し開始時に取得する。並行する `refreshCache` が
   * 途中でレジストリを作り直しても、この呼び出しは開始時のレジストリに対して処理を終えるので、
   * 返される名前はこれから観測されるリスナー状態と整合する。
   */
  async matchAndActivateByPath(filePath: string): Promise<string[]> {
    return this.matchAndActivateByPaths([filePath]);
  }

  /**
   * Batch variant of {@link matchAndActivateByPath}: activate skills for
   * an array of file paths and fire change listeners exactly once across
   * all of them. Used by `coreToolScheduler` so a single tool call that
   * names N paths (e.g. ripGrep with multiple `paths:` entries) does not
   * trigger N successive `SkillTool.refreshSkills` listener round-trips.
   *
   * 日本語
   * {@link matchAndActivateByPath} のバッチ版: 複数のファイルパスについてスキルをアクティブにし、
   * 変更リスナーは全体でちょうど 1 回だけ発火させる。`coreToolScheduler` が使い、
   * N 個のパスを指定する 1 回のツール呼び出し（例: 複数の `paths:` を持つ ripGrep）が
   * `SkillTool.refreshSkills` リスナーの往復を N 回連続で起こさないようにする。
   * 【補足】ターン単位のレジストリ（turnRegistry）を使っている場合はリスナー通知をしない。
   * ターンスナップショット側で状態が管理されるため。
   */
  async matchAndActivateByPaths(
    filePaths: readonly string[],
  ): Promise<string[]> {
    const turnRegistry = getTurnSkillActivation(
      this.config.getProjectRoot(),
      this,
    );
    const registry = turnRegistry ?? this.activationRegistry;
    if (!registry || filePaths.length === 0) return [];
    const newlyAcrossPaths = new Set<string>();
    for (const filePath of filePaths) {
      for (const name of await registry.matchAndConsume(filePath)) {
        newlyAcrossPaths.add(name);
      }
    }
    if (!turnRegistry && newlyAcrossPaths.size > 0) {
      await this.notifyChangeListeners();
    }
    return Array.from(newlyAcrossPaths);
  }

  /** Names of all conditional skills activated so far (read-only snapshot). （これまでにアクティブ化された条件付きスキル名の読み取り専用スナップショット） */
  getActivatedSkillNames(): ReadonlySet<string> {
    return this.activationRegistry?.getActivatedNames() ?? new Set();
  }

  /**
   * Starts watching skill directories for changes.
   * （スキルディレクトリの変更監視を開始する。）
   * 【補足】bare モードでは監視を始めずキャッシュ更新だけ行う。通常時は
   * ユーザースキルディレクトリを作成 → キャッシュ更新 → キャッシュ内容に基づき監視対象を設定、の順。
   */
  async startWatching(): Promise<void> {
    if (this.watchStarted) {
      debugLogger.debug('Skill watching already started, skipping');
      return;
    }

    if (this.config.getBareMode()) {
      debugLogger.info(
        'Bare mode enabled; refreshing skill cache without starting watchers',
      );
      await this.refreshCache();
      return;
    }

    debugLogger.info('Starting skill directory watchers...');
    this.watchStarted = true;
    await this.ensureUserSkillsDir();
    await this.refreshCache();
    this.updateWatchersFromCache();
    debugLogger.info('Skill directory watchers started');
  }

  /**
   * Stops watching skill directories for changes.
   * （スキルディレクトリの変更監視を停止する。保留中のデバウンスタイマーも解除する。）
   */
  stopWatching(): void {
    debugLogger.info('Stopping skill directory watchers...');
    for (const watcher of this.watchers.values()) {
      void closeFileWatcher(watcher).catch((error) => {
        debugLogger.warn('Failed to close skills watcher:', error);
      });
    }
    this.watchers.clear();
    this.watchStarted = false;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    debugLogger.info('Skill directory watchers stopped');
  }

  /**
   * Parses a SKILL.md file and returns the configuration.
   *
   * 日本語
   * SKILL.md ファイルを解析して設定を返す。
   *
   * @param filePath - Path to the SKILL.md file（SKILL.md のパス）
   * @param level - Storage level（保存レベル）
   * @returns SkillConfig
   * @throws SkillError if parsing fails（解析に失敗した場合）
   */
  parseSkillFile(filePath: string, level: SkillLevel): Promise<SkillConfig> {
    return this.parseSkillFileInternal(filePath, level);
  }

  /**
   * Internal implementation of skill file parsing.
   * （スキルファイル解析の内部実装。読み込み失敗は FILE_ERROR として parseErrors に記録して投げ直す。）
   */
  private async parseSkillFileInternal(
    filePath: string,
    level: SkillLevel,
  ): Promise<SkillConfig> {
    let content: string;

    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      debugLogger.error(
        `Failed to read skill file ${filePath}: ${errorMessage}`,
      );
      const skillError = new SkillError(
        `Failed to read skill file: ${errorMessage}`,
        SkillErrorCode.FILE_ERROR,
      );
      this.parseErrors.set(filePath, skillError);
      throw skillError;
    }

    return this.parseSkillContent(content, filePath, level);
  }

  /**
   * Parses skill content from a string.
   *
   * 日本語
   * 文字列からスキル内容を解析する。
   * 【補足】SKILL.md は「`---` で囲んだ YAML フロントマター + Markdown 本文」の形式。
   * フロントマターから name / description（必須）と各種オプション項目を取り出し、
   * 本文はスキル呼び出し時にモデルへ渡される指示文（body）になる。
   * packages/cli/src/serve/workspace-skill-management.ts からも直接呼ばれる。
   *
   * @param content - File content（ファイル内容）
   * @param filePath - File path for error reporting（エラー報告用のファイルパス）
   * @param level - Storage level（保存レベル）
   * @returns SkillConfig
   * @throws SkillError if parsing fails（解析に失敗した場合）
   */
  parseSkillContent(
    content: string,
    filePath: string,
    level: SkillLevel,
  ): SkillConfig {
    try {
      const normalizedContent = normalizeContent(content);

      // Split frontmatter and content
      // フロントマターと本文を分割する
      // 【補足】グループ 1 = `---` と `---` の間の YAML、グループ 2 = それ以降の本文。
      const frontmatterRegex = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/;
      const match = normalizedContent.match(frontmatterRegex);

      if (!match) {
        throw new Error('Invalid format: missing YAML frontmatter');
      }

      // 【補足】配列の分割代入。先頭（マッチ全体）を読み飛ばし、2 番目と 3 番目を取り出す。
      const [, frontmatterYaml, body] = match;

      // Parse YAML frontmatter
      // YAML フロントマターを解析する
      const frontmatter = parseYaml(frontmatterYaml) as Record<string, unknown>;

      // Extract required fields
      // 必須フィールドを取り出す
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
      // 安全でない名前を早期に拒否する。この値は SkillTool の説明文、スキーマの enum、
      // パスアクティベーションの <system-reminder> に流れ込み、モデルはそれらを信頼できるテキストとして扱うため
      // （プロンプトインジェクション対策）。
      validateSkillName(name);
      const description = String(descriptionRaw);

      // Extract optional fields
      // 任意フィールドを取り出す
      const allowedTools = parseAllowedToolsField(frontmatter);

      // Extract hooks configuration
      // フック設定を取り出す
      let hooks: SkillHooksSettings | undefined;
      const hooksRaw = frontmatter['hooks'];
      if (
        hooksRaw !== undefined &&
        typeof hooksRaw === 'object' &&
        hooksRaw !== null &&
        !Array.isArray(hooksRaw)
      ) {
        hooks = this.parseHooksConfig(hooksRaw as Record<string, unknown>);
      }

      // Set skillRoot to the directory containing SKILL.md
      // skillRoot には SKILL.md を含むディレクトリを設定する
      const skillRoot = path.dirname(filePath);
      // Extract optional model field
      // 任意の model フィールドを取り出す
      const model = parseModelField(frontmatter);

      // Extract argument-hint, when_to_use, disable-model-invocation, and
      // user-invocable
      // argument-hint、when_to_use、disable-model-invocation、user-invocable を取り出す
      const argumentHint =
        typeof frontmatter['argument-hint'] === 'string'
          ? frontmatter['argument-hint']
          : undefined;
      const whenToUse =
        typeof frontmatter['when_to_use'] === 'string'
          ? frontmatter['when_to_use']
          : undefined;
      const disableModelInvocationRaw = frontmatter['disable-model-invocation'];
      // 【補足】YAML の真偽値 true と文字列 'true' の両方を受け付け、それ以外は undefined（未指定扱い）にする。
      const disableModelInvocation =
        disableModelInvocationRaw === true ||
        disableModelInvocationRaw === 'true'
          ? true
          : undefined;
      const userInvocable = parseUserInvocableField(frontmatter);

      // Optional `paths` frontmatter: glob patterns that gate when this skill
      // is offered to the model (conditional skill).
      // 任意の `paths` フロントマター: このスキルをいつモデルに提示するかを制御する glob パターン
      // （条件付きスキル）。
      const paths = parsePathsField(frontmatter);

      // Optional `priority` frontmatter: higher values sort first.
      // Pass our own logger so the warning is tagged [SKILL_MANAGER]
      // rather than [SKILL_LOAD] — matches the namespace of the rest of
      // the project/user/bundled parse path.
      //
      // 日本語
      // 任意の `priority` フロントマター: 値が大きいほど先に並ぶ。
      // 警告に [SKILL_LOAD] ではなく [SKILL_MANAGER] のタグが付くよう、自前のロガーを渡す。
      // project/user/bundled の解析経路の他の部分と名前空間を揃えるため。
      const priority = parsePriorityField(frontmatter, filePath, (msg) =>
        debugLogger.warn(msg),
      );

      const config: SkillConfig = {
        name,
        description,
        allowedTools,
        hooks,
        skillRoot,
        argumentHint,
        model,
        level,
        filePath,
        body: body.trim(),
        whenToUse,
        disableModelInvocation,
        userInvocable,
        paths,
        priority,
      };

      // Validate the parsed configuration
      // 解析済みの設定を検証する
      const validation = this.validateConfig(config);
      if (!validation.isValid) {
        throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
      }

      debugLogger.debug(
        `Successfully parsed skill: ${name} (${level}) from ${filePath}`,
      );
      return config;
    } catch (error) {
      // 【補足】try 内のあらゆる失敗（形式不正・必須欠落・検証失敗・YAML エラー）を PARSE_ERROR の
      // SkillError に包み直し、parseErrors に記録してから投げる。
      // refreshCache() の onDiscoveryError はこのコードを見て「読めたが不正」と判定する。
      const skillError = new SkillError(
        `Failed to parse skill file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        SkillErrorCode.PARSE_ERROR,
      );
      this.parseErrors.set(filePath, skillError);
      throw skillError;
    }
  }

  /**
   * Parses hooks configuration from frontmatter.
   *
   * 日本語
   * フロントマターからフック設定を解析する。
   * 【補足】想定する形は `hooks: { <イベント名>: [ { matcher?, hooks: [ {type, ...} ] } ] }`。
   * 不正な要素は例外にせず警告ログを出して読み飛ばす（スキル全体を無効にしないため）。
   *
   * @param hooksRaw - Raw hooks object from frontmatter（フロントマター上の生の hooks オブジェクト）
   * @returns Parsed SkillHooksSettings（解析済みのフック設定）
   */
  private parseHooksConfig(
    hooksRaw: Record<string, unknown>,
  ): SkillHooksSettings {
    const hooks: SkillHooksSettings = {};

    // Get valid hook event names
    // 有効なフックイベント名の一覧を取得する
    const validEvents = Object.values(HookEventName);

    for (const [eventName, matchersRaw] of Object.entries(hooksRaw)) {
      // Validate event name
      // イベント名を検証する
      if (!validEvents.includes(eventName as HookEventName)) {
        debugLogger.warn(`Unknown hook event: ${eventName}, skipping`);
        continue;
      }

      // Parse matchers array
      // matcher の配列を解析する
      if (!Array.isArray(matchersRaw)) {
        debugLogger.warn(`Hooks for ${eventName} must be an array, skipping`);
        continue;
      }

      const matchers: HookDefinition[] = [];
      for (const matcherRaw of matchersRaw) {
        if (typeof matcherRaw !== 'object' || matcherRaw === null) {
          debugLogger.warn(`Invalid matcher in ${eventName}, skipping`);
          continue;
        }

        const matcher = matcherRaw as Record<string, unknown>;
        const hookDef = this.parseHookMatcher(matcher);
        if (hookDef) {
          matchers.push(hookDef);
        }
      }

      if (matchers.length > 0) {
        hooks[eventName as HookEventName] = matchers;
      }
    }

    return hooks;
  }

  /**
   * Parses a single hook matcher configuration.
   *
   * 日本語
   * 1 つのフック matcher 設定を解析する。type が 'command'（シェルコマンド実行）または
   * 'http'（HTTP 呼び出し）のフックだけを受け付ける。
   * 【補足】ここでは `as` による型アサーション（Java のキャストに近いが実行時検査は無い）で
   * 値を詰めているだけで、各フィールドの型の厳密な検証はしていない。
   *
   * @param matcher - Raw matcher object（生の matcher オブジェクト）
   * @returns HookDefinition or null if invalid（不正なら null）
   */
  private parseHookMatcher(
    matcher: Record<string, unknown>,
  ): HookDefinition | null {
    const matcherPattern = matcher['matcher'] as string | undefined;
    const hooksRaw = matcher['hooks'] as unknown[] | undefined;

    if (!hooksRaw || !Array.isArray(hooksRaw)) {
      debugLogger.warn('Matcher missing hooks array, skipping');
      return null;
    }

    const hooks: Array<CommandHookConfig | HttpHookConfig> = [];

    for (const hookRaw of hooksRaw) {
      if (typeof hookRaw !== 'object' || hookRaw === null) {
        continue;
      }

      const hook = hookRaw as Record<string, unknown>;
      const hookType = hook['type'] as string;

      if (hookType === 'command') {
        const commandHook: CommandHookConfig = {
          type: HookType.Command,
          command: hook['command'] as string,
          timeout: hook['timeout'] as number | undefined,
          statusMessage: hook['statusMessage'] as string | undefined,
          shell: hook['shell'] as 'bash' | 'powershell' | undefined,
        };
        hooks.push(commandHook);
      } else if (hookType === 'http') {
        const httpHook: HttpHookConfig = {
          type: HookType.Http,
          url: hook['url'] as string,
          headers: hook['headers'] as Record<string, string> | undefined,
          allowedEnvVars: hook['allowedEnvVars'] as string[] | undefined,
          timeout: hook['timeout'] as number | undefined,
          statusMessage: hook['statusMessage'] as string | undefined,
        };
        hooks.push(httpHook);
      } else {
        debugLogger.warn(`Unknown hook type: ${hookType}, skipping`);
      }
    }

    if (hooks.length === 0) {
      return null;
    }

    return {
      matcher: matcherPattern,
      hooks,
    };
  }

  /**
   * Gets the base directory for skills at a specific level.
   *
   * 日本語
   * 指定レベルのスキルのベースディレクトリを取得する。
   * 【補足】
   * - project: `<projectRoot>/<.qwen 等のプロバイダー設定ディレクトリ>/skills`（複数）
   * - user: `~/.qwen/skills` 等 + 設定で追加されたカスタムディレクトリ
   * - bundled: パッケージ同梱の `dist/bundled`
   * - extension: ベースディレクトリを持たないので例外
   *
   * @param level - Storage level（保存レベル）
   * @returns Absolute directory paths（絶対パスの配列）
   */
  getSkillsBaseDirs(level: SkillLevel): string[] {
    switch (level) {
      case 'project':
        return SKILL_PROVIDER_CONFIG_DIRS.map((v) =>
          path.join(this.config.getProjectRoot(), v, SKILLS_CONFIG_DIR),
        );
      case 'user': {
        // Resolve the defaults so they compare byte-equal to the path.resolve'd
        // custom dirs in the dedup below. `project` has no such comparison and
        // joins onto an already-absolute root, so it deliberately does not.
        //
        // 日本語
        // 下の重複排除で path.resolve 済みのカスタムディレクトリとバイト単位で一致比較できるよう、
        // 既定ディレクトリも resolve しておく。`project` にはそのような比較が無く、
        // すでに絶対パスのルートに join するだけなので、意図的に resolve していない。
        const dirs = SKILL_PROVIDER_CONFIG_DIRS.map((v) =>
          path.resolve(
            v === QWEN_DIR
              ? path.join(Storage.getGlobalQwenDir(), SKILLS_CONFIG_DIR)
              : path.join(os.homedir(), v, SKILLS_CONFIG_DIR),
          ),
        );
        for (const customDir of this.config.getCustomSkillDirs?.() ?? []) {
          const homeExpanded = expandHomeDir(customDir);
          const expanded = path.resolve(homeExpanded);
          if (!path.isAbsolute(homeExpanded)) {
            debugLogger.warn(
              `Custom skill directory "${customDir}" is relative; ` +
                `resolved to "${expanded}" against the working directory`,
            );
          }
          if (!dirs.includes(expanded)) {
            dirs.push(expanded);
          }
        }
        return dirs;
      }
      case 'bundled':
        return [this.bundledSkillsDir];
      case 'extension':
        throw new Error(
          'Extension skills do not have a base directory; they are loaded from active extensions.',
        );
      default:
        throw new Error(`Unknown skill level: ${level as string}`);
    }
  }

  /**
   * Lists skills at a specific level.
   *
   * 日本語
   * 指定レベルのスキルを一覧する（ディスク走査または拡張機能からの取得）。
   * 【補足】bare モード・設定で無効化されたレベル・「プロジェクトルート = ホーム」の project レベルは空を返す。
   *
   * @param level - Storage level to scan（走査する保存レベル）
   * @returns Array of skill configurations（スキル設定の配列）
   */
  private async listSkillsAtLevel(
    level: SkillLevel,
    onDiscoveryError?: (error?: unknown) => void,
  ): Promise<SkillConfig[]> {
    if (this.config.getBareMode()) {
      debugLogger.debug(`Skipping ${level} level skills in bare mode`);
      return [];
    }

    if (this.config.getDisabledSkillLevels?.().has(level)) {
      debugLogger.debug(`Skipping disabled ${level} skill level`);
      return [];
    }

    const projectRoot = this.config.getProjectRoot();
    const homeDir = os.homedir();
    const isHomeDirectory = path.resolve(projectRoot) === path.resolve(homeDir);

    // If project level is requested but project root is same as home directory,
    // return empty array to avoid conflicts between project and global skills
    // project レベルが要求されたがプロジェクトルートがホームディレクトリと同じ場合は、
    // project スキルとグローバル（user）スキルの衝突を避けるため空配列を返す
    if (level === 'project' && isHomeDirectory) {
      debugLogger.debug(
        'Skipping project-level skills: project root is home directory',
      );
      return [];
    }

    if (level === 'extension') {
      const extensions = this.config.getActiveExtensions();
      const skills: SkillConfig[] = [];
      for (const extension of extensions) {
        if (extension.skillsDiscoveryHasErrors) onDiscoveryError?.();
        extension.skills?.forEach((skill) => {
          // Extension skills bypass parseSkillContent / validateConfig, so a
          // non-number `priority` would silently sort at the bottom of the
          // `/skills` listing with no diagnostic. Warn here so the extension
          // author sees the same signal a SKILL.md author would.
          //
          // 日本語
          // 拡張機能のスキルは parseSkillContent / validateConfig を通らないため、
          // 数値でない `priority` は診断なしに `/skills` 一覧の最下位へ黙って並んでしまう。
          // ここで警告し、拡張機能の作者にも SKILL.md の作者と同じシグナルが届くようにする。
          const hasInvalidPriority =
            skill.priority !== undefined &&
            (typeof skill.priority !== 'number' ||
              !Number.isFinite(skill.priority));
          if (hasInvalidPriority) {
            debugLogger.warn(
              `Extension "${extension.name}" skill "${skill.name}" has invalid priority (${typeof skill.priority}: ${String(skill.priority)}); treating as 0.`,
            );
          }
          skills.push({
            ...skill,
            // The registry identity carries the owner, so two extensions
            // shipping `pdf` contribute two names and a reader can tell where
            // a skill came from. The manifest and the workspace
            // extension-skill store keep using the authored spelling;
            // `Config.isSkillEnabled` bridges the two.
            //
            // 日本語
            // レジストリ上の識別名には所有者（拡張機能名）を含める。これにより `pdf` を同梱する 2 つの
            // 拡張機能は別々の名前を提供し、読み手はスキルの出自を判別できる。マニフェストと
            // ワークスペースの拡張スキルストアは作者が書いた表記をそのまま使い続け、
            // `Config.isSkillEnabled` が両者の橋渡しをする。
            name: qualifySkillName(extension.name, skill.name),
            authoredName: skill.name,
            extensionName: extension.name,
            extensionDisplayName: extension.displayName,
            // Normalize so downstream consumers reading `skill.priority`
            // (e.g. the `/skills` display sort) observe the same value
            // reflected by the warning above.
            // 正規化して、`skill.priority` を読む下流（例: `/skills` 表示のソート）が
            // 上の警告と同じ値（不正なら 0）を見るようにする。
            priority: hasInvalidPriority
              ? 0
              : (skill.priority as number | undefined),
          });
        });
      }
      debugLogger.debug(
        `Loaded ${skills.length} extension-level skills from ${extensions.length} extensions`,
      );
      return skills;
    }

    // 【補足】bundled レベルは dist/bundled に加え、config.getBundledGeneratedUiSkillsDir() が返す generated-ui 用ディレクトリ（返された場合のみ）も読む。
    if (level === 'bundled') {
      const bundledDir = this.bundledSkillsDir;
      debugLogger.debug(`Loading bundled skills from: ${bundledDir}`);
      const skills = await this.loadSkillsFromDir(
        bundledDir,
        'bundled',
        onDiscoveryError,
      );
      const generatedUiDir = this.config.getBundledGeneratedUiSkillsDir?.();
      if (generatedUiDir) {
        skills.push(
          ...(await this.loadSkillsFromDir(
            generatedUiDir,
            'bundled',
            onDiscoveryError,
          )),
        );
      }
      debugLogger.debug(`Loaded ${skills.length} bundled skills`);
      return skills;
    }

    // Iterate provider directories in PROVIDER_CONFIG_DIRS order.
    // The first directory that contains a skill with a given name wins,
    // so the order defines implicit precedence (.qwen > .agent > .cursor > ...).
    // Load in parallel but fold sequentially to preserve precedence.
    //
    // 日本語
    // プロバイダーディレクトリを PROVIDER_CONFIG_DIRS の順に走査する。
    // ある名前のスキルを最初に含むディレクトリが勝つので、この順序が暗黙の優先順位
    // （.qwen > .agent > .cursor > ...）になる。読み込みは並列に行い、畳み込み（重複排除）は
    // 優先順位を保つため順番に行う。
    const baseDirs = this.getSkillsBaseDirs(level);
    const perDirSkills = await Promise.all(
      baseDirs.map((baseDir) => {
        debugLogger.debug(`Loading ${level} level skills from: ${baseDir}`);
        return this.loadSkillsFromDir(baseDir, level, onDiscoveryError);
      }),
    );
    const skills: SkillConfig[] = [];
    const seenNames = new Set<string>();
    for (let i = 0; i < baseDirs.length; i++) {
      const baseDir = baseDirs[i];
      for (const skill of perDirSkills[i]) {
        if (seenNames.has(skill.name)) {
          debugLogger.debug(
            `Skipping duplicate skill at ${level} level: ${skill.name} from ${baseDir}`,
          );
          continue;
        }
        seenNames.add(skill.name);
        skills.push(skill);
      }
    }
    debugLogger.debug(`Loaded ${skills.length} ${level} level skills`);
    return skills;
  }

  // 【補足】baseDir 直下の各サブディレクトリ（またはディレクトリへのシンボリックリンク）を
  // スキルディレクトリとみなし、その中の SKILL.md を並列に解析して返す。
  // 個々のスキルの失敗は null として捨てるので、1 つの壊れたスキルが他を巻き込まない。
  // ディレクトリ自体が読めない場合は空配列を返す（ENOENT 以外は探索エラーとして報告）。
  async loadSkillsFromDir(
    baseDir: string,
    level: SkillLevel,
    onDiscoveryError?: (error?: unknown) => void,
  ): Promise<SkillConfig[]> {
    debugLogger.debug(`Loading skills from directory: ${baseDir}`);
    try {
      const entries = await fs.readdir(baseDir, { withFileTypes: true });
      debugLogger.debug(`Found ${entries.length} entries in ${baseDir}`);

      // The returned `loaded` array preserves entries order via Promise.all,
      // but `parseSkillFileInternal` writes into `this.parseErrors` as each
      // promise settles, so the Map's insertion order reflects parse-finish
      // order, not on-disk order. Today the only consumer iterates without
      // any ordering assumption (`tools/skill.ts`); preserve that contract.
      //
      // 日本語
      // 返される `loaded` 配列は Promise.all によりエントリの順序を保つが、
      // `parseSkillFileInternal` は各 Promise の完了時に `this.parseErrors` へ書き込むので、
      // Map の挿入順はディスク上の順ではなく解析完了順になる。現在の唯一の利用者
      // （`tools/skill.ts`）は順序を前提とせずに走査しているので、その約束を保つこと。
      const loaded = await Promise.all(
        entries.map(async (entry) => {
          // Skip transient install artifacts (backup / staging dirs left
          // behind by a crashed reinstall). Without this filter a stale
          // `.backup-*` sibling with a valid SKILL.md would be loaded as a
          // duplicate skill, and a "deleted" skill could reappear from its
          // backup sibling.
          // Match only the actual artifact shape
          // (`.backup-<pid>-<timestamp>` / `.installing-<pid>-<timestamp>`,
          // anchored at the end of the entry name) so that legitimate skill
          // dirs whose names merely contain `.backup-` or `.installing-`
          // (e.g. `db.backup-2024`) are not skipped.
          //
          // 日本語
          // 一時的なインストール成果物（クラッシュした再インストールが残したバックアップ／
          // ステージング用ディレクトリ）を読み飛ばす。このフィルターが無いと、有効な SKILL.md を持つ
          // 古い `.backup-*` 兄弟ディレクトリが重複スキルとして読み込まれ、「削除した」スキルが
          // バックアップから復活しうる。
          // 実際の成果物の形（エントリ名の末尾に固定した `.backup-<pid>-<timestamp>` /
          // `.installing-<pid>-<timestamp>`）だけに一致させ、名前に `.backup-` や `.installing-` を
          // 含むだけの正当なスキルディレクトリ（例: `db.backup-2024`）はスキップしない。
          if (
            /\.backup-\d+-\d+$/.test(entry.name) ||
            /\.installing-\d+-\d+$/.test(entry.name)
          ) {
            debugLogger.debug(`Skipping install artifact entry: ${entry.name}`);
            return null;
          }

          const isDirectory = entry.isDirectory();
          const isSymlink = entry.isSymbolicLink();

          if (!isDirectory && !isSymlink) {
            debugLogger.warn(`Skipping non-directory entry: ${entry.name}`);
            return null;
          }

          const skillDir = path.join(baseDir, entry.name);

          // For symlinks, verify the target (a) resolves and (b) is a
          // directory. Shared with `skill-load.ts` so the two parsers
          // stay in sync. Targets pointing outside `baseDir` are
          // allowed — see `symlinkScope.ts` for the rationale.
          //
          // 日本語
          // シンボリックリンクの場合は、リンク先が (a) 解決でき、(b) ディレクトリであることを確認する。
          // `skill-load.ts` と共通化して 2 つのパーサーの挙動を揃えている。`baseDir` の外を指す
          // リンク先も許可する（理由は `symlinkScope.ts` を参照）。
          if (isSymlink) {
            const check = await validateSymlinkTarget(skillDir);
            if (!check.ok) {
              if (
                check.reason === 'invalid' &&
                !(isNodeError(check.error) && check.error.code === 'ENOENT')
              ) {
                onDiscoveryError?.();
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
              return null;
            }
          }

          const skillManifest = path.join(skillDir, SKILL_MANIFEST_FILE);

          try {
            await fs.access(skillManifest);
            return await this.parseSkillFileInternal(skillManifest, level);
          } catch (error) {
            if (!(isNodeError(error) && error.code === 'ENOENT')) {
              onDiscoveryError?.(error);
            }
            if (error instanceof SkillError) {
              debugLogger.error(
                `Failed to parse skill at ${skillDir}: ${error.message}`,
              );
            } else {
              debugLogger.debug(
                `No valid SKILL.md found in ${skillDir}, skipping`,
              );
            }
            return null;
          }
        }),
      );

      // 【補足】`(s): s is SkillConfig` は型ガード（type predicate）。filter 後の配列型から null を除外できる。
      return loaded.filter((s): s is SkillConfig => s !== null);
    } catch (error) {
      if (!(isNodeError(error) && error.code === 'ENOENT')) {
        onDiscoveryError?.();
      } else if (level === 'bundled') {
        debugLogger.warn(
          `Bundled skills directory not found: ${baseDir}. This may indicate an incomplete installation.`,
        );
      }
      // Directory doesn't exist or can't be read
      // ディレクトリが存在しないか読み取れない
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      debugLogger.debug(
        `Cannot read skills directory ${baseDir}: ${errorMessage}`,
      );
      return [];
    }
  }

  /**
   * Finds a skill by name at a specific level.
   *
   * 日本語
   * 指定レベルから名前でスキルを探す。
   *
   * @param name - Name of the skill to find（探すスキル名）
   * @param level - Storage level to search（探索する保存レベル）
   * @returns SkillConfig or null if not found（見つからなければ null）
   */
  private async findSkillByNameAtLevel(
    name: string,
    level: SkillLevel,
  ): Promise<SkillConfig | null> {
    await this.ensureLevelCache(level);

    const levelSkills = this.skillsCache?.get(level) || [];

    // Find the skill with matching name
    // 名前が一致するスキルを探す（無効化された bundled の generated-ui は除外）
    return (
      levelSkills.find(
        (skill) =>
          skill.name === name &&
          (level !== 'bundled' ||
            name !== 'generated-ui' ||
            this.config.isSkillEnabled(skill)),
      ) || null
    );
  }

  /**
   * Ensures the cache is populated for a specific level without loading other levels.
   * （他のレベルを読み込まずに、指定レベルのキャッシュだけが埋まっていることを保証する。）
   * 【補足】ここでは skillsCache を部分的に作るため、refreshCache() 前でも getCachedSkills() が
   * null 以外を返しうる点に注意。
   */
  private async ensureLevelCache(level: SkillLevel): Promise<void> {
    if (!this.skillsCache) {
      this.skillsCache = new Map<SkillLevel, SkillConfig[]>();
    }

    if (!this.skillsCache.has(level)) {
      const levelSkills = await this.listSkillsAtLevel(level);
      this.skillsCache.set(level, levelSkills);
    }
  }

  // Only watch project and user skill directories for changes.
  // Bundled skills are immutable (shipped with the package) and extension
  // skills are managed by the extension system, so neither needs watching.
  //
  // 日本語
  // 変更監視するのは project と user のスキルディレクトリだけ。
  // bundled スキルは不変（パッケージに同梱）で、extension スキルは拡張機能システムが管理するため、
  // どちらも監視は不要。
  // 【補足】現在存在するディレクトリだけを監視対象とし、対象外になったウォッチャーは閉じ、
  // 新たな対象にはウォッチャーを追加する（差分更新）。イベントはすべて scheduleRefresh() へ流す。
  private updateWatchersFromCache(): void {
    if (this.config.getBareMode()) {
      return;
    }

    const watchTargets = new Set<string>(
      (['project', 'user'] as const)
        .map((level) => this.getSkillsBaseDirs(level))
        .reduce((acc, baseDirs) => acc.concat(baseDirs), [])
        .filter((baseDir) => fsSync.existsSync(baseDir)),
    );

    for (const existingPath of this.watchers.keys()) {
      if (!watchTargets.has(existingPath)) {
        void closeFileWatcher(this.watchers.get(existingPath)).catch(
          (error) => {
            debugLogger.warn(
              `Failed to close skills watcher for ${existingPath}:`,
              error,
            );
          },
        );
        this.watchers.delete(existingPath);
      }
    }

    for (const watchPath of watchTargets) {
      if (this.watchers.has(watchPath)) {
        continue;
      }

      try {
        const watcher = watchFs(watchPath, {
          ignoreInitial: true,
          ignored: watcherIgnored,
          depth: WATCHER_MAX_DEPTH,
        })
          .on('all', () => {
            this.scheduleRefresh();
          })
          .on('error', (error) => {
            debugLogger.warn(`Skills watcher error for ${watchPath}:`, error);
          });
        this.watchers.set(watchPath, watcher);
      } catch (error) {
        debugLogger.warn(
          `Failed to watch skills directory at ${watchPath}:`,
          error,
        );
      }
    }
  }

  // 【補足】デバウンス（debounce）: 短時間に連続するファイルイベントを 150ms 待ってまとめ、
  // 1 回の refreshCache() + 監視対象の更新にする。
  private scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshCache().then(() => this.updateWatchersFromCache());
    }, 150);
  }

  // 【補足】~/.qwen/skills が無ければ作成する。監視開始時に存在しないと監視対象に入らないため。
  private async ensureUserSkillsDir(): Promise<void> {
    const baseDir = path.join(Storage.getGlobalQwenDir(), SKILLS_CONFIG_DIR);
    try {
      await fs.mkdir(baseDir, { recursive: true });
    } catch (error) {
      debugLogger.warn(
        `Failed to create user skills directory at ${baseDir}:`,
        error,
      );
    }
  }
}

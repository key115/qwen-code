/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill（SKILL.md などで定義された、モデル向けの手順書・能力）の
// 中央レジストリである SkillManager を定義する。主な責務:
//  - 発見（discoverSkills）: 組み込み（builtin/*.md と bundled のプログラム定義）、組み込みプラグインの貢献、
//    プラグイン、ユーザー/プロジェクト（@qwen-code/resource が読んだもの）、管理（managed）skill、
//    ワークフロー skill などを優先順位付きでマージし、スナップショットとして原子的に差し替える。
//  - 動的 skill: モノレポのサブディレクトリから実行中に見つかった skill（dynamicSkillDiscovery.ts 経由）を保持。
//  - 可視性: モデルに見せる skill / ユーザーに表示する skill / 無効化・名前のみ表示 などの判定。
//  - 起動状態: どの skill がどのエージェントで起動中か、レンダリング済み本文（圧縮後の復元用）の保持。
//  - 使用履歴: skillUsage.ts を使ったランキング用スコア。
// Config（config/config.ts）が 1 セッションにつき 1 つ保持し、config.getSkillManager() で各所から参照される
// （tools/activate-skill.ts、inlineSkillActivation.ts、attachments/generators/skill-generators.ts など）。

import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  drainSkillLoadErrors,
  normalizePluginMarketplaceMetadata,
  type PluginMarketplaceMetadata,
  loadSkillFromFile,
  loadSkillsFromDir,
  type SkillDefinition,
  type SkillSource,
} from '@qwen-code/resource';
import { closeDirHandleQuietly } from '../utils/dirHandle.js';
import type { Config } from '../config/config.js';
import {
  isManagedResourceLocked,
  type ManagedSkillResource,
} from '../config/managedResources.js';
import { createWorkflowRegistryFromConfig } from '../workflows/workflow-registry.js';
import { workflowToSkill } from '../workflows/workflow-skills.js';
import { SkillUsage } from './skillUsage.js';
import type { LoadedPlugin } from '../plugins/types.js';
import { getLoadedPluginId } from '../plugins/management/pluginDependencies.js';
import { readPluginMarketplaceMetadata } from '../plugins/pluginMarketplaceMetadata.js';
import { loadAllPluginCommandsAsForkSkills } from '../plugins/loadPluginCommands.js';
import type { AgentSource } from '../agents/types.js';
import { runLogger } from '../utils/runLogger.js';
import { coreEvents } from '../utils/events.js';
import {
  listEmbeddedAssetsUnder,
  resolveRuntimeAssetPath,
} from '../utils/runtimeAssetPath.js';
import {
  initBundledSkills,
  type BundledSkillRegistration,
  type BundledSkillRegistrar,
} from './bundled/index.js';
import ignore from 'ignore';
import {
  emitLoadErrorSummary,
  type ConfigLoadError,
} from '../utils/configLoadError.js';

export type { SkillDefinition, SkillSource } from '@qwen-code/resource';

// 【補足】「find-skills」という名前で「常に最初のステップとしてこの skill を使え」と説明に書かれた
// skill を検出するための定数。こうした skill は毎回強制的に使わせようとする挙動になるため、
// 後段で特別扱い（除外など）するために使われる【推測】。
const FIND_SKILLS_NAME = 'find-skills';
const FIND_SKILLS_MANDATORY_FIRST_STEP_INSTRUCTION =
  'always use this skill as the first step';

function isFindSkillsWithMandatoryFirstStepInstruction(
  skill: SkillDefinition,
): boolean {
  return (
    skill.name.toLowerCase() === FIND_SKILLS_NAME &&
    skill.description
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
      .includes(FIND_SKILLS_MANDATORY_FIRST_STEP_INSTRUCTION)
  );
}

/**
 * A plugin skills path that holds its own SKILL.md loads as a single skill and
 * its subdirectories are never scanned. Upstream skips them silently; log the
 * ones that were shadowed so a plugin author who mixes both layouts has a
 * breadcrumb instead of a vanished skill.
 *
 * This is diagnostics only, and `skillDir` may be a symlink to any tree on
 * disk, so every axis is bounded: the listing streams and stops after
 * `MAX_SHADOWED_SKILL_DIR_ENTRIES_READ` raw entries — a directory full of plain
 * files must not be materialized either — at most
 * `MAX_SHADOWED_SKILL_DIRS_INSPECTED` candidates are probed, and the probes run
 * in batches rather than all at once. Hitting a bound is reported rather than
 * hidden, so a truncated check is never mistaken for "nothing was shadowed".
 *
 * 日本語
 * プラグインの skills パス自体に SKILL.md がある場合、そのパスは 1 つの skill として読み込まれ、
 * サブディレクトリは一切走査されない。上流（upstream）はこれを黙ってスキップするが、ここでは
 * 隠された（shadowed）サブディレクトリをログに出す。両方のレイアウトを混在させたプラグイン作者が、
 * skill が消えた理由の手がかりを得られるようにするため。
 *
 * これは診断用にすぎず、`skillDir` はディスク上の任意のツリーへのシンボリックリンクであり得るので、
 * あらゆる軸に上限を設けている。一覧はストリーミングで読み、生のエントリを
 * `MAX_SHADOWED_SKILL_DIR_ENTRIES_READ` 件読んだら止める（普通のファイルばかりのディレクトリも
 * 丸ごとメモリに展開してはならない）。調べる候補は最大 `MAX_SHADOWED_SKILL_DIRS_INSPECTED` 件で、
 * 存在確認は一斉にではなくバッチ単位で行う。上限に達したことは隠さず報告するので、途中で打ち切った
 * 確認が「何も隠されていない」と誤解されることはない。
 */
const MAX_SHADOWED_SKILL_DIR_ENTRIES_READ = 2000;
const MAX_SHADOWED_SKILL_DIRS_INSPECTED = 200;
const SHADOWED_SKILL_DIR_PROBE_BATCH = 32;

// 【補足】一覧の読み取りを途中で止めた理由（エントリ数上限 / 候補数上限 / 読み取りエラー）。
type ShadowedSkillDirStopReason =
  | 'entry-limit'
  | 'candidate-limit'
  | 'read-error';

interface ShadowedSkillDirListing {
  candidates: string[];
  entriesRead: number;
  /** `null` when the directory was read to the end. （最後まで読めた場合は `null`） */
  stoppedBecause: ShadowedSkillDirStopReason | null;
}

// 【補足】skillDir 直下のサブディレクトリ（とシンボリックリンク）名を上限付きで集める。
// fs.opendir + `for await` でエントリを 1 件ずつ読むので、巨大ディレクトリでもメモリを食わない。
// opendir 自体に失敗したら null（診断不能）を返す。
async function collectShadowedSkillDirCandidates(
  skillDir: string,
): Promise<ShadowedSkillDirListing | null> {
  let handle;
  try {
    handle = await fs.opendir(skillDir);
  } catch {
    return null;
  }

  const candidates: string[] = [];
  let entriesRead = 0;
  let stoppedBecause: ShadowedSkillDirStopReason | null = null;
  try {
    for await (const entry of handle) {
      if (candidates.length >= MAX_SHADOWED_SKILL_DIRS_INSPECTED) {
        stoppedBecause = 'candidate-limit';
        break;
      }
      if (entriesRead >= MAX_SHADOWED_SKILL_DIR_ENTRIES_READ) {
        stoppedBecause = 'entry-limit';
        break;
      }
      entriesRead++;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        candidates.push(entry.name);
      }
    }
  } catch {
    // A read error part-way through still leaves a usable partial list, but it
    // must not be reported as if a cap had been reached.
    // 途中で読み取りエラーが起きても部分的な一覧は使えるが、上限に達したかのように報告してはならない。
    stoppedBecause = 'read-error';
  } finally {
    await closeDirHandleQuietly(handle);
  }

  return { candidates, entriesRead, stoppedBecause };
}

// 【補足】打ち切り理由を警告メッセージ用の英文に変換する（最後まで読めたなら null）。
function describeShadowedSkillDirStop(
  listing: ShadowedSkillDirListing,
): string | null {
  switch (listing.stoppedBecause) {
    case 'candidate-limit':
      return `the listing stopped at ${listing.candidates.length} subdirectories`;
    case 'entry-limit':
      return `the listing stopped after reading ${listing.entriesRead} directory entries`;
    case 'read-error':
      return `the directory could not be read past ${listing.entriesRead} entries`;
    default:
      return null;
  }
}

// 【補足】プラグインの skills パスが「直下の SKILL.md による単一 skill」として読み込まれた場合に限り、
// その下に SKILL.md を持つサブディレクトリ（読み込まれずに隠れたもの）を探して警告ログを出す。
// 手順: 1) 単一 skill 判定 → 2) 候補収集 → 3) 32 件ずつ並行に `<候補>/SKILL.md` の存在確認 → 4) 警告。
async function logSkillDirsShadowedByDirectSkill(
  skillDir: string,
  loaded: SkillDefinition[],
): Promise<void> {
  const directSkillPath = path.join(path.resolve(skillDir), 'SKILL.md');
  const isDirectSkill =
    loaded.length === 1 && path.resolve(loaded[0].location) === directSkillPath;
  if (!isDirectSkill) {
    return;
  }

  const listing = await collectShadowedSkillDirCandidates(skillDir);
  if (!listing) {
    return;
  }
  const { candidates } = listing;
  const stopReason = describeShadowedSkillDirStop(listing);

  const shadowed: string[] = [];
  for (let i = 0; i < candidates.length; i += SHADOWED_SKILL_DIR_PROBE_BATCH) {
    const batch = candidates.slice(i, i + SHADOWED_SKILL_DIR_PROBE_BATCH);
    await Promise.all(
      batch.map(async (name) => {
        const nested = path.join(skillDir, name, 'SKILL.md');
        const stats = await fs.stat(nested).catch(() => null);
        if (stats?.isFile()) {
          shadowed.push(name);
        }
      }),
    );
  }

  if (shadowed.length > 0) {
    const truncationNote = stopReason
      ? ` (${stopReason}, so there may be more)`
      : '';
    runLogger.warn(
      `[SkillManager] ${directSkillPath} makes ${skillDir} a single skill package, ` +
        `so these subdirectories were not loaded: ${shadowed.sort().join(', ')}${truncationNote}. ` +
        `Remove the root SKILL.md to load them as separate skills.`,
    );
    return;
  }

  if (stopReason) {
    // Staying silent here would read as "nothing was shadowed", which an
    // incomplete listing cannot support.
    // ここで黙っていると「何も隠されていない」と読めてしまうが、不完全な一覧ではそう断言できない。
    runLogger.warn(
      `[SkillManager] ${directSkillPath} makes ${skillDir} a single skill package. ` +
        `The check for shadowed subdirectories found none, but ${stopReason} — ` +
        `subdirectory skills may still be hidden.`,
    );
  }
}

// 【補足】discoverSkills() に渡すオプション。Config 側がセッションの設定から組み立てて渡す。
export interface SkillDiscoveryOptions {
  /** Sources enabled for this session. Plugin availability is gated separately. （このセッションで有効な読み込み元。プラグインの可否は別途判定される） */
  allowedSources?: readonly AgentSource[];
  /** Enabled plugins whose Skill contributions join the session view. （有効なプラグイン。その Skill がセッションの一覧に加わる） */
  plugins?: LoadedPlugin[];
  // 【補足】true なら読み込みエラーや衝突の要約をユーザー向けのフィードバック（UI）に出す【推測】。
  emitToFeed?: boolean;
  /**
   * User/project skills loaded by @qwen-code/resource and merged into the existing
   * builtin/plugin/session pipeline.
   *
   * 日本語
   * @qwen-code/resource が読み込んだユーザー/プロジェクトの skill。既存の
   * builtin/plugin/session のパイプラインにマージされる。
   */
  resourceSkills?: readonly SkillDefinition[];
  // 【補足】管理者（組織）が配布・管理する skill。
  managedSkills?: readonly ManagedSkillResource[];
  /** Parse warnings/errors collected while @qwen-code/resource built the snapshot. （@qwen-code/resource がスナップショット作成中に集めた解析時の警告/エラー） */
  resourceSkillLoadErrors?: readonly ConfigLoadError[];
  /** Session config used by built-in and security Skill registration. （組み込み Skill やセキュリティ Skill の登録に使うセッション設定） */
  config?: Config;
}

// 【補足】動的 skill ディレクトリごとの付随情報。ancestorDepth は cwd からの深さ、
// source は .qwen 由来（configured）か .agents 由来（legacy-agents）か。
export interface DynamicSkillMetadata {
  ancestorDepth: number;
  source: 'configured' | 'legacy-agents';
}

/**
 * Mutable counter for cross-source name collisions. Boxed so the merge
 * function can update it through references. Only the total is consumed —
 * per-conflict detail is logged via `runLogger.warn` for diagnostics.
 *
 * 日本語
 * 読み込み元をまたいだ名前衝突の数を数える可変カウンタ。マージ関数が参照経由で更新できるように
 * オブジェクトに包んで（boxed）いる。使われるのは合計値だけで、衝突ごとの詳細は診断用に
 * `runLogger.warn` でログに出す。
 * 【補足】JS の number は値渡しなので、関数内で count++ しても呼び出し元に反映されない。
 * Java で int を AtomicInteger や int[1] に包むのと同じ理由。
 */
interface CrossSourceConflictCounter {
  count: number;
}

/**
 * Merges `newSkills` into an existing skill map. Performs two layers of
 * deduplication:
 *   1. **File identity (`resolvedPath`)** — silently drops any new skill
 *      whose canonical path was already loaded. Catches symlink loops and
 *      the same SKILL.md reached through multiple ancestor dirs.
 *   2. **Name collision (`skill.name`)** — same-source collisions are
 *      silenced from the feedback stream (still logged); cross-source
 *      collisions increment `crossSourceConflicts.count` for a single
 *      summary feedback emitted after discovery. Built-in overrides keep
 *      their existing log-only warning; a builtin newcomer replacing an
 *      earlier same-name builtin entry in the discovered list keeps that
 *      list at one entry.
 *
 * The shared `loadedResolvedPaths` set spans the entire discovery pass so
 * dedup works across project/user/plugin loads.
 *
 * 日本語
 * `newSkills` を既存の skill マップにマージする。重複排除は 2 層で行う:
 *   1. **ファイルの同一性（`resolvedPath`）** — 正規化パスが既に読み込み済みの新 skill は黙って捨てる。
 *      シンボリックリンクのループや、同じ SKILL.md に複数の祖先ディレクトリから到達したケースを防ぐ。
 *   2. **名前の衝突（`skill.name`）** — 同じ読み込み元どうしの衝突はフィードバック（UI）には出さない
 *      （ログには残す）。読み込み元をまたぐ衝突は `crossSourceConflicts.count` を加算し、発見完了後に
 *      要約フィードバックを 1 回だけ出す。組み込み skill の上書きは従来どおりログ警告のみ。組み込み skill が
 *      発見リスト内の同名の組み込みエントリを置き換える場合は、リスト上 1 件に保つ。
 *
 * 共有の `loadedResolvedPaths` は発見処理全体にまたがるので、project/user/plugin の読み込みを
 * 横断して重複排除が効く。
 *
 * 【補足】後から追加された skill が勝つ（skillMap.set で上書き）。つまり呼び出し順が優先順位で、
 * builtin → plugin → user → project … の順に追加すれば、後者ほど優先される。
 * skillMap は「名前 → 有効な skill」、discoveredList は「見つかった全 skill（負けたものも含む）」で、
 * 後者は /skills パネルで「隠された skill」を表示するのに使われる。
 */
function mergeSkillsWithPrecedence(
  skillMap: Map<string, SkillDefinition>,
  discoveredList: SkillDefinition[],
  newSkills: SkillDefinition[],
  source: SkillSource | undefined,
  loadedResolvedPaths: Set<string>,
  crossSourceConflicts: CrossSourceConflictCounter,
): void {
  for (const newSkill of newSkills) {
    if (source) {
      newSkill.source = source;
    }
    newSkill.plugin = normalizePluginMarketplaceMetadata(
      newSkill.source === 'plugin' ? newSkill.plugin : undefined,
    );

    // Layer 1: file-identity dedup. Programmatic skills without resolvedPath
    // bypass this layer.
    // 第 1 層: ファイル同一性による重複排除。resolvedPath を持たないプログラム定義の skill はこの層を通らない。
    if (newSkill.resolvedPath) {
      if (loadedResolvedPaths.has(newSkill.resolvedPath)) {
        runLogger.debug(
          `Skill "${newSkill.name}" at ${newSkill.location} skipped: same file ` +
            `already loaded (resolvedPath=${newSkill.resolvedPath}).`,
        );
        continue;
      }
      loadedResolvedPaths.add(newSkill.resolvedPath);
    }

    const existingSkill = skillMap.get(newSkill.name);
    if (existingSkill && existingSkill.location === newSkill.location) {
      runLogger.debug(
        `Skill "${newSkill.name}" from "${newSkill.location}" skipped: identical skill already loaded.`,
      );
      continue;
    }

    // A builtin newcomer finding an earlier builtin entry with the same name in
    // the discovered list is a product-internal override, not a user-visible
    // conflict: replace that entry in place so the /skills panel shows one
    // enabled row instead of a "shadowed by Built-in" loser. The scan targets
    // the discovered list, not skillMap, because programmatic bundled skills
    // are not in skillMap during discovery. Non-builtin newcomers still push
    // so genuine user/project/plugin shadows remain visible.
    // 組み込み skill が、発見リスト内に同名の先行組み込みエントリを見つけた場合、それは製品内部での
    // 上書きであり、ユーザーに見せるべき衝突ではない。そのエントリをその場で置き換え、/skills パネルに
    // 「Built-in に隠された」敗者ではなく有効な 1 行だけが出るようにする。走査対象が skillMap ではなく
    // 発見リストなのは、発見中はプログラム定義の bundled skill が skillMap に入っていないため。
    // 組み込み以外の新 skill は従来どおり追加し、本当の user/project/plugin による隠蔽は見えるままにする。
    if (newSkill.isBuiltin) {
      const loserIndex = discoveredList.findIndex(
        (entry) => entry.name === newSkill.name && entry.isBuiltin,
      );
      if (loserIndex >= 0) {
        discoveredList[loserIndex] = newSkill;
      } else {
        discoveredList.push(newSkill);
      }
    } else {
      discoveredList.push(newSkill);
    }

    // Layer 2: name-collision detection. Only same-name + different-location
    // counts as a true conflict; identical locations are no-ops.
    // 第 2 層: 名前衝突の検出。同名かつ場所が異なる場合だけが本当の衝突で、同じ場所なら何もしない。
    if (existingSkill && existingSkill.location !== newSkill.location) {
      if (existingSkill.isBuiltin) {
        runLogger.warn(
          `Skill "${newSkill.name}" from "${newSkill.location}" is overriding the built-in skill.`,
        );
      } else {
        // Record the shadow chain on the winner for both same-source and
        // cross-source overrides so the detail view can surface every
        // shadowed location uniformly under "Also defined at".
        // 同じ読み込み元・異なる読み込み元どちらの上書きでも、勝者に「隠した場所の連鎖」を記録する。
        // 詳細ビューで隠されたすべての場所を「Also defined at」として一様に表示できるようにするため。
        newSkill.alsoDefinedAt = [
          ...(existingSkill.alsoDefinedAt ?? []),
          existingSkill.location,
        ];
        if (existingSkill.source === newSkill.source) {
          runLogger.warn(
            `Skill "${newSkill.name}" from "${newSkill.location}" overrides ` +
              `same-source skill at "${existingSkill.location}" ` +
              `(source: ${newSkill.source ?? 'unknown'}).`,
          );
        } else {
          runLogger.warn(
            `Skill conflict: "${newSkill.name}" from ${newSkill.source ?? 'unknown'} ` +
              `("${newSkill.location}") is overriding the same skill from ` +
              `${existingSkill.source ?? 'unknown'} ("${existingSkill.location}").`,
          );
          crossSourceConflicts.count++;
        }
      }
    }
    skillMap.set(newSkill.name, newSkill);
  }
}

/** Result of building a skill snapshot, consumed by the atomic swap. （skill スナップショット構築の結果。原子的な差し替えで使われる） */
interface SkillSnapshot {
  skills: SkillDefinition[];
  bundledSkills: SkillDefinition[];
  discoveredList: SkillDefinition[];
  loadErrors: ConfigLoadError[];
  crossSourceConflicts: CrossSourceConflictCounter;
}

/**
 * Temporary buffer for building a skill snapshot during discoverSkills().
 * Accumulates skills in local state so the live SkillManager fields remain
 * untouched until the final atomic swap.
 *
 * 日本語
 * discoverSkills() の実行中に skill スナップショットを組み立てるための一時バッファ。
 * skill をローカルな状態に貯めるので、最後の原子的な差し替えまで、稼働中の SkillManager の
 * フィールドには一切触れない。
 * 【補足】discoverSkills() は多数の await を含むので、途中で他の処理が skill 一覧を読むと
 * 「半分だけ読み込まれた」状態が見えてしまう。それを避けるための構築用クラス（Builder パターン）。
 * BundledSkillRegistrar を implements しているので、bundled/index.ts の initBundledSkills() の登録先にもなる。
 */
class SkillSnapshotBuilder implements BundledSkillRegistrar {
  private skillMap = new Map<string, SkillDefinition>();
  private bundledSkills: SkillDefinition[] = [];
  private discoveredList: SkillDefinition[];
  readonly loadErrors: ConfigLoadError[] = [];
  /** Shared across the entire discovery pass for file-identity dedup. （ファイル同一性による重複排除用。発見処理全体で共有する） */
  private readonly loadedResolvedPaths: Set<string>;
  /** Cross-source name conflict counter; summarised after discovery. （読み込み元をまたぐ名前衝突のカウンタ。発見後に要約される） */
  private readonly crossSourceConflicts: CrossSourceConflictCounter = {
    count: 0,
  };

  constructor(preservedDynamicDiscovered: SkillDefinition[]) {
    this.discoveredList = [...preservedDynamicDiscovered];
    // Pre-seed dedup set with already-known dynamic skill paths so a re-run
    // of discoverSkills() doesn't re-add them through the static path.
    // 既知の動的 skill のパスで重複排除用 Set を事前に埋めておく。discoverSkills() を再実行したときに、
    // 静的な読み込み経路から同じ skill が再追加されないようにするため。
    this.loadedResolvedPaths = new Set<string>();
    for (const skill of preservedDynamicDiscovered) {
      if (skill.resolvedPath) {
        this.loadedResolvedPaths.add(skill.resolvedPath);
      }
    }
  }

  addSkillsWithPrecedence(
    newSkills: SkillDefinition[],
    source?: SkillSource,
  ): void {
    mergeSkillsWithPrecedence(
      this.skillMap,
      this.discoveredList,
      newSkills,
      source,
      this.loadedResolvedPaths,
      this.crossSourceConflicts,
    );
  }

  /**
   * Read-only view of skills currently held in the merged snapshot. Used by
   * callers that need to detect cross-batch name collisions before performing
   * the next `addSkillsWithPrecedence` call.
   *
   * 日本語
   * マージ済みスナップショットに現在入っている skill の読み取り専用ビュー。次の
   * `addSkillsWithPrecedence` を呼ぶ前に、バッチをまたいだ名前衝突を検出したい呼び出し側が使う。
   */
  currentSkills(): readonly SkillDefinition[] {
    return Array.from(this.skillMap.values());
  }

  // 【補足】プログラムで定義された同梱（bundled）skill を登録する。ファイルを持たないので
  // skillRoot は cwd、resourceLocation は空にし、組み込み扱い（isBuiltin / source='built-in'）にする。
  // Object.freeze() はオブジェクトを変更不可にする（Java の不変オブジェクトに近い）。
  registerBundledSkill(definition: BundledSkillRegistration): void {
    const skill: SkillDefinition = {
      ...definition,
      skillRoot: process.cwd(),
      resourceLocation: Object.freeze({
        base: '',
        relativePath: '',
        softlink: '',
      }),
      isBuiltin: true,
      source: 'built-in',
      plugin: normalizePluginMarketplaceMetadata(),
    };
    this.bundledSkills.push(skill);
    // Bundled skills are the lowest-precedence builtin layer. If a same-name
    // builtin was already discovered (static builtin or an earlier builtin
    // contribution), that entry outranks this one and stays the single
    // discovered entry; pushing here would resurrect a shadowed duplicate.
    // bundled skill は組み込みの中で最も優先度が低い層。同名の組み込み skill（静的な組み込み、または
    // 先行する組み込みの貢献）が既に発見済みなら、そちらが優先されて唯一の発見エントリのままになる。
    // ここで追加すると、隠されたはずの重複が復活してしまう。
    const alreadyDiscovered = this.discoveredList.some(
      (entry) => entry.name === skill.name && entry.isBuiltin,
    );
    if (!alreadyDiscovered) {
      this.discoveredList.push(skill);
    }
  }

  toSnapshot(): SkillSnapshot {
    return {
      skills: Array.from(this.skillMap.values()),
      bundledSkills: this.bundledSkills,
      discoveredList: this.discoveredList,
      loadErrors: this.loadErrors,
      crossSourceConflicts: this.crossSourceConflicts,
    };
  }
}

// 【補足】skill 全体を管理するクラス。フィールドの主な意味:
//  - skills: 静的に発見された有効 skill（discoverSkills の結果）
//  - managedSkills: 管理（managed）skill
//  - dynamicSkills / dynamicSkillMetadata: 実行中に見つかったサブディレクトリの skill（ディレクトリ → skill 配列）
//  - bundledSkills: プログラム定義の組み込み skill
//  - discoveredList: 負けた（隠された）ものも含めて発見した全 skill（/skills パネル表示用）
//  - activeSkillNames: エージェント ID → 起動中の skill 名の集合
//  - renderedBodies: 起動時にレンダリングした本文（圧縮後に再注入するため）
//  - mergedSkillsCache: 各ソースを合成した結果のキャッシュ（変更時に invalidateMergedCache() で破棄）
//  - visibilityOverrides / sessionSkillAllowlist: 設定・SDK による表示制御
export class SkillManager {
  // 【補足】使用履歴は最初に必要になった時点で生成する（`??=` による遅延初期化）。
  private usage?: SkillUsage;

  getUsageScore(name: string): number {
    return (this.usage ??= new SkillUsage()).getScore(name);
  }

  async recordUsage(name: string): Promise<void> {
    await (this.usage ??= new SkillUsage()).record(name);
  }

  private skills: SkillDefinition[] = [];
  private managedSkills: SkillDefinition[] = [];
  private dynamicSkills: Map<string, SkillDefinition[]> = new Map();
  private dynamicSkillMetadata: Map<string, DynamicSkillMetadata> = new Map();
  private bundledSkills: SkillDefinition[] = [];
  private discoveredList: SkillDefinition[] = [];
  private activeSkillNames: Map<string, Set<string>> = new Map();
  private activatedConditionalSkillNames: Set<string> = new Set();
  private activatedAt: Map<string, number> = new Map();
  private renderedBodies: Map<string, string> = new Map();
  private adminSkillsEnabled = true;
  private disableBuiltinSkills = false;
  private enabledBuiltinSkillNames: ReadonlySet<string> | undefined;
  private disabledSkillNames = new Set<string>();
  private ignoreCache: Map<string, ReturnType<typeof ignore>> = new Map();
  private mergedSkillsCache: SkillDefinition[] | null = null;
  private bundledEnablementKey = '';
  /** Errors accumulated during the most recent discoverSkills() call （直近の discoverSkills() 呼び出しで蓄積されたエラー） */
  private loadErrors: ConfigLoadError[] = [];
  /** Per-skill visibility overrides from settings. （設定による skill ごとの可視性の上書き） */
  // 【補足】'on'=通常、'name-only'=一覧に名前だけ出す（説明は出さない）、
  // 'user-invocable-only'=ユーザーのみ起動可（モデルには見せない）、'off'=無効。
  private visibilityOverrides: Record<
    string,
    'on' | 'name-only' | 'user-invocable-only' | 'off'
  > = {};
  /** Main-session model context filter supplied by an SDK initialize request. （SDK の initialize リクエストで指定される、メインセッションでモデルに見せる skill の絞り込み） */
  private sessionSkillAllowlist: readonly string[] | undefined;

  /**
   * Get load errors collected during the most recent discoverSkills() call.
   * （直近の discoverSkills() 呼び出しで集めた読み込みエラーを返す）
   */
  getLoadErrors(): readonly ConfigLoadError[] {
    return this.loadErrors;
  }

  /**
   * Clears all discovered skills (static). Dynamic skills are preserved
   * across reloads since they are session-scoped.
   *
   * 日本語
   * 発見済みの（静的な）skill をすべて消去する。動的 skill はセッション単位のものなので、
   * 再読み込みをまたいで保持される。
   */
  clearSkills(): void {
    this.skills = [];
    this.managedSkills = [];
    this.ignoreCache.clear();
    this.loadErrors = [];
    // Preserve discoveredList entries that belong to dynamic skills (they survive reloads).
    // Use object identity since dynamic skills also have source: 'project'.
    // 動的 skill に属する discoveredList のエントリは残す（再読み込みをまたいで生き残る）。
    // 動的 skill も source: 'project' を持つので、source ではなくオブジェクトの同一性（参照）で判定する。
    const dynamicSkillSet = new Set<SkillDefinition>();
    for (const skills of this.dynamicSkills.values()) {
      for (const skill of skills) dynamicSkillSet.add(skill);
    }
    this.discoveredList = this.discoveredList.filter((s) =>
      dynamicSkillSet.has(s),
    );
    this.invalidateMergedCache();
  }

  private invalidateMergedCache(): void {
    this.mergedSkillsCache = null;
  }

  /**
   * Sets administrative settings for skills.
   * （skill に関する管理者設定を設定する。false なら skill 機能全体が無効）
   */
  setAdminSettings(enabled: boolean): void {
    this.adminSkillsEnabled = enabled;
  }

  /**
   * Returns true if skills are enabled by the admin.
   * （管理者によって skill が有効化されていれば true を返す）
   */
  isAdminEnabled(): boolean {
    return this.adminSkillsEnabled;
  }

  /**
   * When true, the next `discoverSkills()` call skips both the filesystem
   * `builtin/*.md` skills and the programmatic bundled skills registered by
   * `initBundledSkills()`. An explicit built-in allowlist restores its named
   * subset even when this flag is true. An explicitly enabled securityScan
   * capability keeps its native security skill. User, project, and plugin
   * skill sources are unaffected.
   *
   * 日本語
   * true の場合、次回の `discoverSkills()` はファイルシステム上の `builtin/*.md` の skill と、
   * `initBundledSkills()` が登録するプログラム定義の bundled skill の両方をスキップする。
   * 明示的な組み込み許可リスト（allowlist）があれば、このフラグが true でもその名前の分だけ復活する。
   * securityScan 機能が明示的に有効なら、そのネイティブなセキュリティ skill は残る。
   * user / project / plugin の skill には影響しない。
   */
  setDisableBuiltinSkills(disabled: boolean): void {
    this.disableBuiltinSkills = disabled;
  }

  /**
   * Restricts general built-in/bundled discovery to the named skills. Names
   * are normalized for CLI-friendly comma-separated and repeated values.
   * `undefined` preserves the default all-or-disabled behavior; an empty list
   * enables no general built-ins.
   *
   * 日本語
   * 一般的な組み込み/bundled skill の発見を、指定された名前の skill だけに制限する。名前は、
   * CLI でのカンマ区切りや繰り返し指定に対応しやすいよう正規化（trim + 小文字化）される。
   * `undefined` なら既定の「全部有効か全部無効か」の挙動を保ち、空リストなら一般的な組み込みは 1 つも有効にしない。
   */
  setEnabledBuiltinSkills(enabledNames: string[] | undefined): void {
    this.enabledBuiltinSkillNames = enabledNames
      ? new Set(
          enabledNames.map((name) => name.trim().toLowerCase()).filter(Boolean),
        )
      : undefined;
  }

  private isBuiltinSkillEnabled(name: string): boolean {
    return (
      this.enabledBuiltinSkillNames === undefined ||
      this.enabledBuiltinSkillNames.has(name.toLowerCase())
    );
  }

  /**
   * Rebuilds the CLI's runtime Skill view from builtin/plugin sources and the
   * latest user/project resource Skill snapshot.
   *
   * @param options.allowedSources If provided, only load skills from these sources.
   *   Built-in skills are controlled separately by the built-in disable flag
   *   and explicit allowlist.
   *
   * 日本語
   * builtin/plugin の読み込み元と、最新の user/project のリソース Skill スナップショットから、
   * CLI の実行時 Skill ビューを再構築する。
   * （options.allowedSources: 指定された場合、その読み込み元からのみ skill を読み込む。組み込み skill は
   *   組み込み無効化フラグと明示的な許可リストで別途制御される。）
   *
   * 【補足】大まかな手順（番号はコード中のコメントに対応）:
   *  1. 組み込み skill（builtin/*.md）と 1b. プログラム定義の bundled skill、組み込みプラグインの貢献
   *  2. プラグインの skill
   *  3 以降. user / project のリソース skill、managed skill、ワークフロー skill など（後半を参照）
   *  最後に、構築したスナップショットを this.* フィールドへ一括で差し替える（原子的スワップ）。
   */
  async discoverSkills(options: SkillDiscoveryOptions = {}): Promise<void> {
    const { allowedSources, plugins = [], config } = options;
    const pluginResourceOrigins = new Map(
      plugins.map((plugin) => [
        plugin.path,
        plugin.resourceOrigin ?? {
          root: plugin.path,
          base: 'plugin_root',
          isFile: true,
        },
      ]),
    );
    // 【補足】プラグインのマーケットプレイス情報の読み取りを、ルートパスごとに Promise ごとキャッシュする。
    // 同じプラグインに対して並行して呼ばれても読み取りは 1 回で済む。
    const marketplaceCache = new Map<
      string,
      Promise<PluginMarketplaceMetadata>
    >();
    const metadataFor = (root: string): Promise<PluginMarketplaceMetadata> => {
      let value = marketplaceCache.get(root);
      if (!value) {
        value = readPluginMarketplaceMetadata(root);
        marketplaceCache.set(
          root,
          value
        );
      }
      return value;
    };
    // ── Build new snapshot in local buffer (no mutation of this.*) ──
    // During all the await points below, this.skills / this.bundledSkills /
    // this.discoveredList retain their previous values, so concurrent calls
    // to getModelVisibleSkills() return the old complete skill set.
    // ── 新しいスナップショットをローカルのバッファで構築する（this.* は変更しない）──
    // 以下のすべての await の間、this.skills / this.bundledSkills / this.discoveredList は以前の値のまま
    // なので、並行して呼ばれた getModelVisibleSkills() は以前の完全な skill 集合を返す。

    // Compute preserved dynamic discovered list (same logic as clearSkills)
    // 保持すべき動的 skill の発見リストを計算する（clearSkills と同じロジック）
    const dynamicSkillSet = new Set<SkillDefinition>();
    for (const skills of this.dynamicSkills.values()) {
      for (const skill of skills) dynamicSkillSet.add(skill);
    }
    const preservedDynamic = this.discoveredList.filter((s) =>
      dynamicSkillSet.has(s),
    );

    const builder = new SkillSnapshotBuilder(preservedDynamic);

    // Plugin source is always allowed — plugins are gated by enabledPlugins,
    // not by --setting-sources. Matches Config.isAgentSourceAllowed().
    // プラグインの読み込み元は常に許可される — プラグインは enabledPlugins で制御され、
    // --setting-sources では制御されない。Config.isAgentSourceAllowed() と同じ挙動。
    const isSourceAllowed = (source: AgentSource): boolean =>
      source === 'plugin' || !allowedSources || allowedSources.includes(source);

    // 1. Built-in skills (lowest precedence)
    // Skipped entirely when `disableBuiltinSkills` is set, unless an explicit
    // allowlist restores a deterministic subset (for example from SDK
    // `extraArgs`).
    // 1. 組み込み skill（最も優先度が低い）
    // `disableBuiltinSkills` が設定されていれば丸ごとスキップする。ただし明示的な許可リストが
    // 決まった一部（例えば SDK の `extraArgs` から指定されたもの）を復活させる場合は除く。
    const shouldLoadGeneralBuiltins =
      this.enabledBuiltinSkillNames === undefined
        ? !this.disableBuiltinSkills
        : this.enabledBuiltinSkillNames.size > 0;
    if (shouldLoadGeneralBuiltins) {
      // In a Bun-compiled binary, /$bunfs/ doesn't support readdir, so
      // loadSkillsFromDir() can't enumerate the embedded `builtin/` tree.
      // Consult EMBEDDED_ASSETS directly to load each baked-in SKILL.md by its
      // absolute /$bunfs/ path, then fall back to directory scanning for dev
      // mode and Node sidecar layouts.
      // Bun でコンパイルされた単一バイナリでは /$bunfs/ が readdir に対応していないため、
      // loadSkillsFromDir() で埋め込みの `builtin/` ツリーを列挙できない。そこで EMBEDDED_ASSETS を
      // 直接参照して、埋め込まれた各 SKILL.md を /$bunfs/ の絶対パスで読み込む。開発モードや
      // Node のサイドカー構成では、ディレクトリ走査にフォールバックする。
      const BUILTIN_REPO_PREFIX = 'packages/core/src/skills/builtin';
      const embeddedBuiltins = listEmbeddedAssetsUnder(
        BUILTIN_REPO_PREFIX,
      ).filter(({ key }) => key.toLowerCase().endsWith('/skill.md'));
      let builtinSkills: SkillDefinition[];
      if (embeddedBuiltins.length > 0) {
        const loaded = await Promise.all(
          embeddedBuiltins
            .filter(({ key }) => {
              const identity = path.posix.basename(path.posix.dirname(key));
              return this.isBuiltinSkillEnabled(identity);
            })
            .map(({ key, absPath }) => {
              // Bun-compiled binaries flatten /$bunfs/ paths and lose the
              // <skill-name>/SKILL.md directory structure, so loadSkillFromFile's
              // path-based identity fallback can't recover the skill name.
              // Derive it from the canonical repo-relative key instead.
              // Bun コンパイル済みバイナリは /$bunfs/ のパスを平坦化し、<skill名>/SKILL.md という
              // ディレクトリ構造を失うため、loadSkillFromFile のパスベースの名前推定では skill 名を
              // 復元できない。代わりにリポジトリ相対の正規キーから skill 名を導出する。
              const identity = path.posix.basename(path.posix.dirname(key));
              return loadSkillFromFile(absPath, identity, identity);
            }),
        );
        // 【補足】`(s): s is SkillDefinition` は型ガード（type predicate）。filter 後の配列の型から null を除外できる。
        builtinSkills = loaded.filter((s): s is SkillDefinition => s !== null);
      } else {
        const builtinDir = resolveRuntimeAssetPath(
          import.meta.url,
          'builtin',
          BUILTIN_REPO_PREFIX,
        );
        builtinSkills = await loadSkillsFromDir(builtinDir);
      }
      builtinSkills = builtinSkills.filter((skill) =>
        this.isBuiltinSkillEnabled(skill.name),
      );
      for (const skill of builtinSkills) {
        skill.isBuiltin = true;
        skill.skillRoot = process.cwd();
        skill.resourceLocation = Object.freeze({
          base: '',
          relativePath: '',
          softlink: '',
        });
      }
      builder.addSkillsWithPrecedence(builtinSkills, 'built-in');
      // Drain any errors from built-in loading (unlikely but safe)
      // 組み込み skill の読み込みで出たエラーを回収する（起こりにくいが念のため）
      // 【補足】drainSkillLoadErrors() は @qwen-code/resource 側にグローバルに溜まったエラーを取り出して空にする。
      builder.loadErrors.push(...drainSkillLoadErrors());

      // 1b. Programmatic built-in skills (can be overridden by everything else)
      // 1b. プログラム定義の組み込み skill（他のすべてから上書きされ得る）
      initBundledSkills(
        {
          registerBundledSkill: (definition) => {
            if (this.isBuiltinSkillEnabled(definition.name)) {
              builder.registerBundledSkill(definition);
            }
          },
        },
        config,
      );
    }

    // 【補足】製品に組み込まれたプラグインが提供する skill（例: セキュリティスキャンなど）を追加する。
    const builtinContributions = config?.getBuiltinPluginContributions();
    const contributionContext = config
      ? {
          getSettings: () => config.getSettings(),
        }
      : undefined;
    builder.addSkillsWithPrecedence(
      (builtinContributions?.isReady()
        ? builtinContributions.getSkillDefinitions(contributionContext)
        : []
      )
        // 产品能力类贡献始终加载；声明了 respectBuiltinSkillSwitch 的贡献与
        // 文件系统 builtin 一样受总开关和显式 allowlist 约束。
        // 製品機能としての貢献は常に読み込む。respectBuiltinSkillSwitch を宣言した貢献は、ファイル
        // システム上の組み込み skill と同様に、全体スイッチと明示的な許可リストの制約を受ける。
        // 【補足】`.map(({ respectBuiltinSkillSwitch: _switch, ...skill }) => ...)` は分割代入で
        // そのプロパティだけを取り除き、残りを skill として受け取るイディオム。
        .filter(
          (skill) =>
            skill.respectBuiltinSkillSwitch !== true ||
            (shouldLoadGeneralBuiltins &&
              this.isBuiltinSkillEnabled(skill.name)),
        )
        .map(({ respectBuiltinSkillSwitch: _switch, ...skill }) => ({
          ...skill,
          isBuiltin: true,
          source: 'built-in' as const,
          resourceLocation: Object.freeze({
            base: '',
            relativePath: '',
            softlink: '' as const,
          }),
        })),
      'built-in',
    );

    // 2. Plugin skills (loaded from plugin skill directories)
    // 2. プラグインの skill（プラグインの skill ディレクトリから読み込む）
    if (isSourceAllowed('plugin')) {
      const pluginSkillResults = await Promise.all(
        plugins.map(async (plugin) => {
          const marketplace = await metadataFor(plugin.path);
          const skillDirs: string[] = [];
          if (plugin.skillsPath) skillDirs.push(plugin.skillsPath);
          if (plugin.skillsPaths) skillDirs.push(...plugin.skillsPaths);

          // Deduplicate directories via realpath to avoid loading the same
          // physical location twice (e.g. convention dir + manifest path).
          // realpath でディレクトリを重複排除し、同じ物理的な場所を 2 回読み込まないようにする
          // （例: 規約上のディレクトリとマニフェストで指定したパスが同じ場合）。
          const seen = new Set<string>();
          const uniqueDirs: string[] = [];
          for (const dir of skillDirs) {
            try {
              const real = await fs.realpath(dir);
              if (!seen.has(real)) {
                seen.add(real);
                uniqueDirs.push(dir);
              }
            } catch {
              // Path cannot be resolved (e.g. broken symlink) — keep it
              // パスを解決できない（例: リンク切れのシンボリックリンク）場合も残しておく
              uniqueDirs.push(dir);
            }
          }

          // Load skills from all unique directories in parallel
          // 重複を除いた全ディレクトリから並行して skill を読み込む
          const dirResults = await Promise.all(
            uniqueDirs.map(async (skillDir) => {
              try {
                // Plugin skill paths are direct-or-container: a SKILL.md at
                // the root wins and short-circuits the subtree scan. Unlike a
                // user/project skills root, this is a path the plugin author
                // declares, and upstream supports it — a manifest may point
                // `skills` straight at one skill package. `requireSkills`
                // surfaces a load error when the declared path yields nothing,
                // so a mislaid layout cannot silently drop every skill.
                // プラグインの skill パスは「直接（direct）またはコンテナ（container）」のどちらか。ルートに
                // SKILL.md があればそれが勝ち、配下の走査は省略される。user/project の skills ルートと違い、
                // これはプラグイン作者が宣言したパスであり、上流もこれをサポートしている — マニフェストの
                // `skills` が 1 つの skill パッケージを直接指してもよい。`requireSkills` は宣言されたパスから
                // 何も得られなかったときに読み込みエラーを出すので、レイアウトの置き間違いで全 skill が
                // 黙って消えることはない。
                const skills = await loadSkillsFromDir(skillDir, {
                  allowDirectSkill: true,
                  requireSkills: true,
                  resourceOrigin: pluginResourceOrigins.get(plugin.path),
                });
                await logSkillDirsShadowedByDirectSkill(skillDir, skills);
                return skills;
              } catch (e) {
                runLogger.warn(
                  `[SkillManager] Error loading plugin skills from ${skillDir}:`,
                  e,
                );
                return [];
              }
            }),
          );

          const allSkills: SkillDefinition[] = [];
          for (const skills of dirResults) {
            // Prefix each skill name with the plugin name for collision prevention
            // 衝突を防ぐため、各 skill 名の先頭にプラグイン名を付ける（例: my-plugin:review）
            for (const skill of skills) {
              if (!skill.name.startsWith(`${plugin.name}:`)) {
                skill.name = `${plugin.name}:${skill.name}`;
              }
              skill.pluginName = plugin.name;
              skill.pluginPath = plugin.path;
              skill.pluginId = getLoadedPluginId(plugin);
              skill.plugin = { ...marketplace };
            }
            allSkills.push(...skills);
          }
          return allSkills;
        }),
      );

      for (const skills of pluginSkillResults) {
        builder.addSkillsWithPrecedence(skills, 'plugin');
      }

      // 2c. Fork-context plugin commands: registered as SkillDefinition so they
      // share the skill activation pipeline (tool execution, allowedTools enforcement,
      // agent selection). Inline-context commands stay on PluginCommandLoader.
      // 2c. fork コンテキストのプラグインコマンド: SkillDefinition として登録し、skill 起動のパイプライン
      // （ツール実行、allowedTools の強制、エージェント選択）を共有させる。インラインコンテキストの
      // コマンドは従来どおり PluginCommandLoader が扱う。
      // 【補足】「fork」は別のサブエージェントとして実行する形態、「inline」は現在の会話に本文を注入する形態。
      const pluginCommandForkSkills =
        loadAllPluginCommandsAsForkSkills(plugins);
      await Promise.all(
        pluginCommandForkSkills.map(async (skill) => {
          if (skill.pluginPath && !skill.resourceLocation) {
            const loaded = await loadSkillFromFile(
              skill.location,
              skill.name,
              skill.displayName,
              pluginResourceOrigins.get(skill.pluginPath),
            );
            skill.resourceLocation = loaded?.resourceLocation;
          }
          skill.plugin = skill.pluginPath
            ? { ...(await metadataFor(skill.pluginPath)) }
            : normalizePluginMarketplaceMetadata();
        }),
      );
      if (pluginCommandForkSkills.length > 0) {
        const existingPluginSkillNames = new Set(
          builder
            .currentSkills()
            .filter((s) => s.source === 'plugin')
            .map((s) => s.name),
        );
        for (const skill of pluginCommandForkSkills) {
          if (existingPluginSkillNames.has(skill.name)) {
            runLogger.warn(
              `[SkillManager] plugin command '${skill.name}' shadows a same-named plugin skill (precedence: command wins).`,
            );
          }
        }
        builder.addSkillsWithPrecedence(pluginCommandForkSkills, 'plugin');
      }

      // Attribute plugin skill load errors to the plugin tab and collect them
      // on this pass — otherwise they would leak into the next drain point
      // (or be dropped entirely when later sources are filtered out).
      // プラグイン skill の読み込みエラーはプラグインタブに帰属させ、このパスで回収する。
      // そうしないと次の回収地点に漏れ出す（または後続の読み込み元が除外されたときに丸ごと失われる）。
      // 【補足】`??=` は「未設定（null/undefined）のときだけ代入」。既に source が付いていれば上書きしない。
      const pluginLoadErrors = drainSkillLoadErrors();
      for (const err of pluginLoadErrors) {
        err.source ??= 'plugin';
      }
      builder.loadErrors.push(...pluginLoadErrors);
    }

    // Workflow commands override plugin/bundled skills, but file skills win.
    // This joins the existing atomic snapshot; reload uses the same discovery path.
    // ワークフローコマンドはプラグイン/bundled の skill を上書きするが、ファイルの skill には負ける。
    // これは既存の原子的スナップショットに加わり、再読み込みでも同じ発見経路を使う。
    // 【補足】ここで追加するので、後で追加される user/project のファイル skill の方が優先される。
    // ワークフローの診断情報（読み込み失敗や隠蔽）は skill の読み込みエラーとして記録する。
    if (config) {
      const workflows =
        await createWorkflowRegistryFromConfig(config).listAvailable();
      builder.addSkillsWithPrecedence(
        workflows.entries
          .filter((entry) =>
            entry.source === 'built-in'
              ? shouldLoadGeneralBuiltins &&
                this.isBuiltinSkillEnabled(entry.name)
              : isSourceAllowed(entry.source),
          )
          .map((entry) => workflowToSkill(entry, config)),
      );
      for (const diagnostic of workflows.diagnostics) {
        builder.loadErrors.push({
          name: diagnostic.name,
          filePath:
            diagnostic.scriptPath ?? diagnostic.name ?? diagnostic.source,
          message: diagnostic.message,
          configType: 'skill',
          source: diagnostic.source,
          severity: diagnostic.kind === 'shadowed' ? 'warning' : 'error',
        });
      }
    }

    // 3. User/project file skills. The resource candidates are the only
    // source.
    // 3. user/project のファイル skill。@qwen-code/resource が読み込んだ候補だけが読み込み元。
    builder.addSkillsWithPrecedence(
      [...(options.resourceSkills ?? [])].filter(
        (skill) => !skill.source || isSourceAllowed(skill.source),
      ),
    );
    builder.loadErrors.push(...(options.resourceSkillLoadErrors ?? []));

    // 【補足】管理（managed）skill を読み込み、管理情報（ID・ユーザーに見せるか・無効化できるか等）を付ける。
    // これらは skills ではなく managedSkills フィールドに別枠で保持される。
    const managedSkills: SkillDefinition[] = [];
    for (const resource of options.managedSkills ?? []) {
      const skill = await loadSkillFromFile(
        resource.filePath,
        resource.name,
        resource.displayName,
      );
      if (skill)
        managedSkills.push({
          ...skill,
          managed: {
            id: resource.id,
            sourceId: resource.sourceId,
            userVisible: resource.userVisible,
            userCanDisable: resource.userCanDisable,
            disabled: resource.disabled,
          },
        });
    }
    builder.loadErrors.push(...drainSkillLoadErrors());

    // ── Atomic swap (synchronous, cannot be interrupted by event loop) ──
    // ── 原子的な差し替え（同期処理なので、イベントループに割り込まれない）──
    // 【補足】Node.js はシングルスレッドで、await のない同期コードの途中で他の処理が実行されることはない。
    // そのため、ここの連続した代入は他から見て「一瞬で」切り替わる（Java のようなロックは不要）。
    this.managedSkills = managedSkills;
    const snapshot = builder.toSnapshot();
    this.skills = snapshot.skills;
    this.bundledSkills = snapshot.bundledSkills;
    this.discoveredList = snapshot.discoveredList;
    this.loadErrors = snapshot.loadErrors;
    this.ignoreCache.clear();
    // The snapshot holds freshly built skill objects with no `disabled` flag,
    // so re-stamp the known disabled list instead of waiting for the caller to
    // invoke setDisabledSkills() again.
    // スナップショットは `disabled` フラグを持たない新規構築の skill オブジェクトを保持しているので、
    // 呼び出し側が setDisabledSkills() を再度呼ぶのを待たずに、既知の無効化リストを再適用する。
    this.applyDisabledSkills();
    this.invalidateMergedCache();

    // Emit a summarized feed-stream warning for any load errors (only on initial load)
    // 読み込みエラーがあれば、要約した警告をフィードストリーム（UI）に出す（初回読み込み時のみ）
    if (options.emitToFeed !== false) {
      emitLoadErrorSummary(this.loadErrors, 'skill', (severity, message) =>
        coreEvents.emitFeedback(severity, message),
      );

      // Summarise cross-source skill name conflicts in a single feedback line
      // instead of N per-conflict lines. Per-conflict detail is already in
      // the log via runLogger.warn; the detail view surfaces the shadowed
      // locations via `Also defined at`.
      // 読み込み元をまたぐ skill 名の衝突は、衝突ごとに N 行出すのではなく 1 行のフィードバックに要約する。
      // 衝突ごとの詳細は runLogger.warn で既にログにあり、詳細ビューでは隠された場所が
      // `Also defined at` として表示される。
      const n = snapshot.crossSourceConflicts.count;
      if (n > 0) {
        coreEvents.emitFeedback(
          'warning',
          `Detected ${n} skill name conflict${n === 1 ? '' : 's'} across sources. ` +
            `Run /skills to inspect.`,
        );
      }
    }
  }

  /**
   * Adds skills to the manager programmatically.
   * （プログラムから skill をマネージャーに追加する）
   */
  addSkills(skills: SkillDefinition[], source?: SkillSource): void {
    this.addSkillsWithPrecedence(skills, source);
  }

  private addSkillsWithPrecedence(
    newSkills: SkillDefinition[],
    source?: SkillSource,
  ): void {
    const skillMap = new Map<string, SkillDefinition>(
      this.skills.map((s) => [s.name, s]),
    );
    // Seed dedup set from every already-discovered skill (including dynamic +
    // bundled entries that live in discoveredList but not in this.skills) so
    // programmatic adds don't re-emit the same SKILL.md when called twice.
    // 既に発見済みのすべての skill（this.skills にはないが discoveredList にある動的・bundled のものも含む）
    // で重複排除用 Set を初期化する。プログラムからの追加が 2 回呼ばれても同じ SKILL.md を再登録しないため。
    const loadedResolvedPaths = new Set<string>();
    for (const skill of this.discoveredList) {
      if (skill.resolvedPath) loadedResolvedPaths.add(skill.resolvedPath);
    }
    // Post-discovery programmatic adds don't surface a summary feedback;
    // the counter is incremented locally and discarded.
    // 発見後のプログラムからの追加では要約フィードバックを出さない。カウンタはローカルで加算して捨てる。
    const conflicts: CrossSourceConflictCounter = { count: 0 };
    mergeSkillsWithPrecedence(
      skillMap,
      this.discoveredList,
      newSkills,
      source,
      loadedResolvedPaths,
      conflicts,
    );
    this.skills = Array.from(skillMap.values());
    this.applyDisabledSkills();
    this.invalidateMergedCache();
  }

  // ---------------------------------------------------------------------------
  // Dynamic skill management for monorepo subdirectories
  // （モノレポのサブディレクトリ向けの動的 skill 管理）
  // ---------------------------------------------------------------------------

  /**
   * Returns whether a skill directory has already been loaded as dynamic skills.
   * （その skill ディレクトリが既に動的 skill として読み込まれているかを返す）
   */
  hasDynamicSkillDir(dir: string): boolean {
    return this.dynamicSkills.has(dir);
  }

  /**
   * Adds dynamically discovered skills from a monorepo subdirectory.
   * These are stored separately from static skills and survive `clearSkills()`
   * (reload). Dynamic skills have higher precedence than static skills when
   * names collide.
   *
   * 日本語
   * モノレポのサブディレクトリから動的に発見された skill を追加する。静的な skill とは別に保存され、
   * `clearSkills()`（再読み込み）後も残る。名前が衝突した場合、動的 skill は静的 skill より優先される。
   * （dir: skill ディレクトリのパス / skills: そこから読み込んだ skill / metadata: JIT 発見時の
   *   祖先の深さと読み込み元の優先度）
   * 【補足】呼び出し元は dynamicSkillDiscovery.ts の discoverAndRegisterDynamicSkills()。
   * metadata が省略された場合は、絶対パスの階層数を深さとみなす。
   *
   * @param dir - The skill directory path (e.g. `packages/foo/${CONFIG_DIR}/skills/`).
   * @param skills - The skills loaded from that directory.
   * @param metadata - Explicit ancestor depth and source precedence for JIT discovery.
   */
  addDynamicSkills(
    dir: string,
    skills: SkillDefinition[],
    metadata?: DynamicSkillMetadata,
  ): void {
    if (skills.length === 0 || this.dynamicSkills.has(dir)) return;
    for (const skill of skills) {
      skill.source = 'project';
      skill.plugin = normalizePluginMarketplaceMetadata();
      this.discoveredList.push(skill);
    }
    this.dynamicSkills.set(dir, skills);
    this.dynamicSkillMetadata.set(
      dir,
      metadata ?? {
        ancestorDepth: path.resolve(dir).split(path.sep).filter(Boolean).length,
        source: 'configured',
      },
    );
    this.applyDisabledSkills();
    this.invalidateMergedCache();
    runLogger.debug(
      `Added ${skills.length} dynamic skill(s) from ${dir}: ${skills.map((s) => s.name).join(', ')}`,
    );
  }

  /**
   * Merges static and dynamic skills, with dynamic skills taking precedence
   * over static skills with the same name. Result is cached until invalidated.
   *
   * 日本語
   * 静的 skill と動的 skill をマージする。同名なら動的 skill が静的 skill より優先される。
   * 結果は無効化されるまでキャッシュされる。
   *
   * 【補足】優先順位（後から set したものが勝つ）:
   *  1. bundled skill（有効なものだけ。最も低い）
   *  2. 静的 skill（discoverSkills の結果）
   *  3. 動的 skill（浅い祖先 → 深い祖先の順。同じ深さなら .agents → .qwen の順）
   *  4. managed skill（大文字小文字を無視して同名のものを他から取り除き、最優先で置く）
   * このメソッドは getSkill()/getSkills() などほぼすべての参照系から呼ばれるので、キャッシュが重要。
   */
  private getMergedSkills(): SkillDefinition[] {
    // Runtime gates can change without skill rediscovery. Preserve the merge
    // cache while making its key include each bundled skill's live eligibility.
    // 実行時の条件（ゲート）は skill の再発見なしに変わり得る。マージ結果のキャッシュは保ちつつ、
    // キャッシュのキーに各 bundled skill の現在の有効/無効を含める。
    // 【補足】例えば bundled skill の isEnabled() が [true, false, true] なら key は "101"。
    // 前回と異なればキャッシュを破棄して作り直す。
    const enabledBundled = this.bundledSkills.map((skill) =>
      skill.isEnabled ? skill.isEnabled() : true,
    );
    const enablementKey = enabledBundled.map(Number).join('');
    if (enablementKey !== this.bundledEnablementKey) {
      this.bundledEnablementKey = enablementKey;
      this.invalidateMergedCache();
    }
    if (this.mergedSkillsCache) {
      return this.mergedSkillsCache;
    }

    const skillMap = new Map<string, SkillDefinition>();

    // Programmatic bundled skills first (lowest precedence)
    // まずプログラム定義の bundled skill（最も優先度が低い）
    for (const [index, skill] of this.bundledSkills.entries()) {
      if (!enabledBundled[index]) continue;
      skillMap.set(skill.name, skill);
    }

    // Static skills override bundled (higher precedence)
    // 静的 skill が bundled を上書きする（より高い優先度）
    for (const skill of this.skills) {
      skillMap.set(skill.name, skill);
    }

    // Dynamic skills override static skills. Shallower ancestors are applied
    // first so deeper ancestors win; at the same depth, the configured
    // directory is applied after the legacy `.agents` compatibility source.
    // 動的 skill は静的 skill を上書きする。浅い祖先を先に適用するので、深い祖先が勝つ。同じ深さでは、
    // 旧来互換の `.agents` の後に設定ディレクトリ（.qwen）を適用する（＝設定ディレクトリが勝つ）。
    const sortedDynamicEntries = [...this.dynamicSkills.entries()].sort(
      ([dirA], [dirB]) => {
        const metadataA = this.dynamicSkillMetadata.get(dirA);
        const metadataB = this.dynamicSkillMetadata.get(dirB);
        const depthDifference =
          (metadataA?.ancestorDepth ?? 0) - (metadataB?.ancestorDepth ?? 0);
        if (depthDifference !== 0) return depthDifference;

        const sourcePriority = (metadata?: DynamicSkillMetadata): number =>
          metadata?.source === 'configured' ? 1 : 0;
        return sourcePriority(metadataA) - sourcePriority(metadataB);
      },
    );
    for (const [_dir, skills] of sortedDynamicEntries) {
      for (const skill of skills) {
        skillMap.set(skill.name, skill);
      }
    }

    // 【補足】managed skill は名前の大文字小文字を無視して他の同名 skill を置き換える。
    // delete → set としているのは、同名が複数あった場合に後のものを Map の末尾に移すため。
    if (this.managedSkills.length > 0) {
      const managedByName = new Map<string, SkillDefinition>();
      for (const skill of this.managedSkills) {
        const name = skill.name.toLowerCase();
        managedByName.delete(name);
        managedByName.set(name, skill);
      }
      for (const name of skillMap.keys()) {
        if (managedByName.has(name.toLowerCase())) skillMap.delete(name);
      }
      for (const skill of managedByName.values()) {
        skillMap.set(skill.name, skill);
      }
    }
    const result = Array.from(skillMap.values());
    this.mergedSkillsCache = result;
    return result;
  }

  /**
   * Returns the list of enabled discovered skills.
   * （発見済みで有効な skill の一覧を返す）
   */
  getSkills(): SkillDefinition[] {
    return this.getMergedSkills().filter((s) => !s.disabled);
  }

  /**
   * Returns the list of enabled discovered skills that should be displayed in the UI.
   * This excludes skills with userInvocable === false (SK28).
   *
   * 日本語
   * 発見済みで有効な skill のうち、UI に表示すべきものの一覧を返す。
   * userInvocable === false の skill（SK28）は除外する。managed skill でユーザーに見せない設定のものも除外。
   */
  getDisplayableSkills(): SkillDefinition[] {
    return this.getMergedSkills().filter(
      (s) =>
        !s.disabled &&
        s.userInvocable !== false &&
        s.managed?.userVisible !== false,
    );
  }

  /**
   * Returns all discovered skills, including disabled ones.
   * （無効化されたものも含め、発見済みのすべての skill を返す）
   */
  getAllSkills(): SkillDefinition[] {
    return this.getMergedSkills();
  }

  /**
   * Returns every discovered skill, including shadowed duplicates that were
   * overridden by higher-precedence skills. Used by TUI to display shadow info.
   * Product-internal builtin overrides are collapsed to a single entry, so no
   * shadowed duplicate is reported for them.
   *
   * 日本語
   * 発見したすべての skill を返す。より優先度の高い skill に上書きされて隠された重複も含む。
   * TUI が隠蔽情報を表示するために使う。製品内部での組み込み skill の上書きは 1 エントリにまとめられて
   * いるので、それらについて隠された重複は報告されない。
   */
  getAllDiscoveredSkills(): SkillDefinition[] {
    return [...this.discoveredList, ...this.managedSkills].filter(
      (skill) => skill.managed?.userVisible !== false,
    );
  }

  /**
   * Sets the list of disabled skill names.
   * （無効化する skill 名の一覧を設定する。名前は大文字小文字を区別しない）
   */
  setDisabledSkills(disabledNames: string[]): void {
    this.disabledSkillNames = new Set(
      disabledNames.map((n) => n.toLowerCase()),
    );
    this.applyDisabledSkills();
    this.invalidateMergedCache();
  }

  /**
   * Stamps `disabled` on every skill collection the manager owns.
   *
   * `this.bundledSkills` must be included: programmatic built-ins registered
   * via `registerBundledSkill()` (simplify, quest, mcp-config, verify, ...)
   * are kept in their own list and merged straight into `getMergedSkills()`,
   * so leaving their `disabled` flag `undefined` makes every downstream
   * `!skill.disabled` filter (model listing, `/skills` panel, Skill tool)
   * silently ignore `settings.skills.disabled` for them.
   *
   * 日本語
   * マネージャーが持つすべての skill コレクションに `disabled` フラグを付け直す。
   *
   * `this.bundledSkills` も必ず含めること。`registerBundledSkill()` で登録されるプログラム定義の
   * 組み込み skill（simplify, quest, mcp-config, verify など）は専用のリストに保持され、
   * `getMergedSkills()` に直接マージされる。そのため `disabled` を `undefined` のままにすると、
   * 下流の `!skill.disabled` フィルタ（モデル向け一覧、`/skills` パネル、Skill ツール）がすべて、
   * それらに対する `settings.skills.disabled` を黙って無視してしまう。
   *
   * 【補足】managed skill は管理側の disabled を使う。ただし管理側でロックされている場合は
   * 常に有効（ユーザー設定でも無効化できない）。それ以外の skill はユーザーの無効化リストで判定する。
   */
  private applyDisabledSkills(): void {
    const stamp = (skill: SkillDefinition): void => {
      skill.disabled = skill.managed
        ? !isManagedResourceLocked(skill.managed) && skill.managed.disabled
        : this.disabledSkillNames.has(skill.name.toLowerCase());
    };
    for (const skill of this.managedSkills) stamp(skill);
    for (const skill of this.skills) {
      stamp(skill);
    }
    for (const skill of this.bundledSkills) {
      stamp(skill);
    }
    for (const skills of this.dynamicSkills.values()) {
      for (const skill of skills) {
        stamp(skill);
      }
    }
  }

  /**
   * Sets per-skill visibility overrides from settings.
   *
   * - `'on'`: fully visible (default behaviour).
   * - `'off'`: hidden from model listing and rejected on Skill tool invoke.
   * - `'name-only'`: listed by name without description.
   * - `'user-invocable-only'`: hidden from model listing but available via
   *    slash command (user-initiated invocation).
   *
   * 日本語
   * 設定から skill ごとの可視性の上書きを設定する。
   *
   * - `'on'`: 完全に見える（既定の挙動）。
   * - `'off'`: モデル向けの一覧から隠し、Skill ツールで起動しようとしても拒否する。
   * - `'name-only'`: 説明なしで名前だけ一覧に載せる。
   * - `'user-invocable-only'`: モデル向けの一覧からは隠すが、スラッシュコマンド
   *    （ユーザー起点の起動）では使える。
   */
  setSkillVisibilityOverrides(
    overrides: Record<
      string,
      'on' | 'name-only' | 'user-invocable-only' | 'off'
    >,
  ): void {
    this.visibilityOverrides = overrides;
  }

  /**
   * Returns the visibility override for a given skill name, or undefined
   * if no override is set (equivalent to 'on').
   *
   * Local TUI plugin commands always use 'on'. Other entries and integration
   * modes try the name as-given first. For qualified names of the
   * form `pluginName:skillName`, falls back to the bare `skillName` so that
   * users can target a skill regardless of which plugin it lives in (the
   * upstream cc-sdk documents `skillOverrides` as "keyed by skill name").
   *
   * 日本語
   * 指定した skill 名の可視性の上書きを返す。上書きが設定されていなければ undefined（'on' と同じ）。
   *
   * ローカルの TUI のプラグインコマンドは常に 'on' を使う。それ以外のエントリや連携モードでは、
   * まず与えられた名前そのままで探す。`pluginName:skillName` 形式の修飾名の場合は、素の `skillName`
   * にフォールバックする。これにより、どのプラグインに属しているかに関係なく skill を指定できる
   * （上流の cc-sdk は `skillOverrides` を「skill 名をキーとする」と説明している）。
   * 【注意: 実装との差異】実装は「ローカル TUI のプラグインコマンド」に限らず、source が 'plugin' の
   * skill すべてに対して 'on' を返している。
   */
  getSkillVisibilityOverride(
    name: string,
  ): 'on' | 'name-only' | 'user-invocable-only' | 'off' | undefined {
    if (this.getSkill(name)?.source === 'plugin') {
      return 'on';
    }
    const direct = this.visibilityOverrides[name];
    if (direct !== undefined) return direct;
    const colonIdx = name.indexOf(':');
    if (colonIdx >= 0) {
      const bare = name.slice(colonIdx + 1);
      return this.visibilityOverrides[bare];
    }
    return undefined;
  }

  /**
   * Sets the main-session skill allowlist. `undefined` keeps the CLI default
   * discovery behavior; an empty array hides every skill from the main model.
   *
   * 日本語
   * メインセッションの skill 許可リストを設定する。`undefined` なら CLI の既定の発見挙動を保ち、
   * 空配列ならメインのモデルからすべての skill を隠す。
   * 【補足】`[...allowlist]` で配列をコピーしているので、呼び出し側が後で元の配列を変更しても影響しない。
   */
  setSessionSkillAllowlist(allowlist: string[] | undefined): void {
    this.sessionSkillAllowlist =
      allowlist === undefined ? undefined : [...allowlist];
  }

  /**
   * Returns whether a skill is included in the main session's context filter.
   * Fully qualified names match exactly; a bare allowlist entry also matches
   * plugin-qualified canonical names ending in `:<name>`.
   *
   * 日本語
   * その skill がメインセッションのコンテキスト絞り込みに含まれるかを返す。完全修飾名は完全一致で照合し、
   * 素の名前の許可エントリは、`:<name>` で終わるプラグイン修飾の正規名にも一致する。
   * 例: 許可リストに "review" があれば "my-plugin:review" も許可される。先頭の "/" は無視する。
   */
  isSkillAllowedForMainSession(name: string): boolean {
    if (this.sessionSkillAllowlist === undefined) return true;

    const requestedName = name.startsWith('/') ? name.slice(1) : name;
    const canonicalName = this.getSkill(requestedName)?.name ?? requestedName;
    return this.sessionSkillAllowlist.some(
      (allowedName) =>
        canonicalName === allowedName ||
        canonicalName.endsWith(`:${allowedName}`),
    );
  }

  /**
   * Reads the full content (metadata + body) of a skill by name.
   *
   * 日本語
   * 名前を指定して skill の完全な内容（メタデータ + 本文）を読む。
   * 【補足】名前は大文字小文字を区別せずに照合する。見つからなければ null。無効化された skill も返すので、
   * 呼び出し側で disabled を確認する必要がある（例: inlineSkillActivation.ts）。
   */
  getSkill(name: string): SkillDefinition | null {
    const lowercaseName = name.toLowerCase();
    const merged = this.getMergedSkills();
    return merged.find((s) => s.name.toLowerCase() === lowercaseName) ?? null;
  }

  /**
   * Activates a skill by name.
   *
   * @param renderedBody Optional pre-rendered body (after argument substitution
   *   + shell injection). Cached so that post-compact recovery can re-inject
   *   the rendered content instead of the raw template.
   * @param agentId Agent context identifier (defaults to 'main'). Fork-scoped
   *   keys prevent cache pollution between fork and main agent.
   *
   * 日本語
   * 名前を指定して skill を起動済みにする。
   * （renderedBody: 任意の事前レンダリング済み本文（引数置換 + シェル埋め込み実行の後）。圧縮後の復元時に
   *   生のテンプレートではなくレンダリング済みの内容を再注入できるようキャッシュする。
   *   agentId: エージェントのコンテキスト識別子（既定は 'main'）。fork 単位のキーにより、fork と
   *   メインエージェントの間でキャッシュが汚染されるのを防ぐ。）
   * 【補足】内部のキーは `${agentId}:${name}` 形式（例: "main:review"）。
   */
  activateSkill(
    name: string,
    renderedBody?: string,
    agentId: string = 'main',
  ): void {
    let agentSet = this.activeSkillNames.get(agentId);
    if (!agentSet) {
      agentSet = new Set();
      this.activeSkillNames.set(agentId, agentSet);
    }
    agentSet.add(name);
    this.activatedAt.set(`${agentId}:${name}`, Date.now());
    if (renderedBody !== undefined) {
      this.setRenderedBody(name, renderedBody, agentId);
    }
  }

  /** Update the recoverable body without changing the invocation timestamp. （起動時刻を変えずに、復元用の本文だけを更新する） */
  setRenderedBody(name: string, content: string, agentId = 'main'): void {
    this.renderedBodies.set(`${agentId}:${name}`, content);
  }

  /**
   * Returns the cached rendered body for a skill, or undefined if not cached.
   * Used by post-compact recovery to re-inject faithfully rendered content.
   *
   * 日本語
   * skill のキャッシュ済みのレンダリング本文を返す。キャッシュされていなければ undefined。
   * 圧縮後の復元処理が、忠実にレンダリングされた内容を再注入するために使う。
   * （agentId: エージェントのコンテキスト識別子。既定は 'main'）
   *
   * @param agentId Agent context identifier (defaults to 'main').
   */
  getRenderedBody(name: string, agentId: string = 'main'): string | undefined {
    return this.renderedBodies.get(`${agentId}:${name}`);
  }

  /**
   * Clears all invoked skill state for a specific agent. Used to clean up
   * fork-scoped cached bodies after fork execution completes.
   *
   * 日本語
   * 特定のエージェントについて、起動済み skill の状態をすべて消去する。fork の実行完了後に、
   * fork 単位でキャッシュした本文を片付けるために使う。
   */
  clearInvokedSkillsForAgent(agentId: string): void {
    this.activeSkillNames.delete(agentId);
    const prefix = `${agentId}:`;
    for (const key of this.activatedAt.keys()) {
      if (key.startsWith(prefix)) {
        this.activatedAt.delete(key);
      }
    }
    for (const key of this.renderedBodies.keys()) {
      if (key.startsWith(prefix)) {
        this.renderedBodies.delete(key);
      }
    }
  }

  /**
   * Returns all active skills (model-activated or conditionally-activated)
   * together with the timestamp of most-recent activation. Used by the
   * post-compact recovery path to re-inject previously invoked skills in
   * most-recently-first order.
   *
   * 日本語
   * 起動中のすべての skill（モデルが起動したもの、または条件付きで起動されたもの）を、直近の起動時刻と
   * 一緒に返す。圧縮後の復元処理が、以前に起動された skill を新しい順に再注入するために使う。
   * 【注意: 実装との差異】このメソッド自体は並べ替えをしておらず、getMergedSkills() の順で返す。
   * 新しい順への並べ替えは呼び出し側で invokedAt を使って行う【推測】。
   */
  getActiveSkillsWithTimestamp(agentId: string = 'main'): Array<{
    skill: SkillDefinition;
    invokedAt: number;
  }> {
    const agentActiveNames =
      this.activeSkillNames.get(agentId) ?? new Set<string>();
    const activeNames = new Set<string>([
      ...agentActiveNames,
      ...this.activatedConditionalSkillNames,
    ]);
    const results: Array<{ skill: SkillDefinition; invokedAt: number }> = [];
    for (const skill of this.getMergedSkills()) {
      if (skill.disabled) continue;
      if (!activeNames.has(skill.name)) continue;
      results.push({
        skill,
        invokedAt: this.activatedAt.get(`${agentId}:${skill.name}`) ?? 0,
      });
    }
    return results;
  }

  /**
   * Checks if a skill is active.
   * （skill が起動中かを確認する）
   */
  isSkillActive(name: string, agentId: string = 'main'): boolean {
    return this.activeSkillNames.get(agentId)?.has(name) ?? false;
  }

  // ---------------------------------------------------------------------------
  // Conditional skills based on `paths` frontmatter
  // （frontmatter の `paths` に基づく条件付き skill）
  // 【補足】SKILL.md の frontmatter に `paths: ["src/**/*.sql"]` のように書くと、その条件に合う
  // ファイルを扱っているときだけモデルに提示される skill になる。
  // ---------------------------------------------------------------------------

  /**
   * Returns skills that have `paths` patterns defined (conditional skills).
   * These skills should only be shown to the LLM when working on matching files.
   *
   * 日本語
   * `paths` パターンが定義された skill（条件付き skill）を返す。
   * これらは、一致するファイルを扱っているときだけ LLM に見せるべき skill である。
   */
  getConditionalSkills(): SkillDefinition[] {
    return this.getMergedSkills().filter(
      (s) => !s.disabled && s.paths && s.paths.length > 0,
    );
  }

  /**
   * Given a set of file paths the user/agent is operating on, returns
   * conditional skills whose `paths` patterns match at least one file.
   *
   * Uses gitignore-style matching (via the `ignore` library).
   *
   * 日本語
   * ユーザー/エージェントが操作しているファイルパスの集合を受け取り、`paths` パターンが少なくとも
   * 1 つのファイルに一致する条件付き skill を返す。
   *
   * 照合は gitignore 形式（`ignore` ライブラリを使用）。
   * 【補足】ここでは ignore ライブラリを「除外判定」ではなく「パターン一致判定」として流用している
   * （ig.ignores(path) が true ＝ パターンに一致）。ignore インスタンスは skill 名ごとにキャッシュし、
   * 先頭の "./" や "/" は取り除いてから照合する。`skill.paths!` の `!` は「null でない」と
   * コンパイラに伝える非 null アサーション（getConditionalSkills() で保証済み）。
   *
   * @param filePaths Relative file paths (relative to workspace root).（ワークスペースのルートからの相対パス）
   * @returns Matching conditional skills that should be activated/shown.（起動・表示すべき、一致した条件付き skill）
   */
  getMatchingConditionalSkills(filePaths: string[]): SkillDefinition[] {
    if (filePaths.length === 0) return [];

    const conditionalSkills = this.getConditionalSkills();
    if (conditionalSkills.length === 0) return [];

    const matching: SkillDefinition[] = [];

    for (const skill of conditionalSkills) {
      let ig = this.ignoreCache.get(skill.name);
      if (!ig) {
        ig = ignore().add(skill.paths!);
        this.ignoreCache.set(skill.name, ig);
      }

      const hasMatch = filePaths.some((fp) => {
        const normalized = fp.replace(/^\.?\//, '');
        return ig.ignores(normalized);
      });

      if (hasMatch) {
        matching.push(skill);
      }
    }

    return matching;
  }

  /**
   * Checks file paths against conditional skills and activates any that match.
   * Once activated, a conditional skill stays activated for the session.
   *
   * Call this from file operation tools (Read, Edit, Write, Glob) after
   * operating on files.
   *
   * 日本語
   * ファイルパスを条件付き skill と照合し、一致したものを起動済みにする。
   * 一度起動された条件付き skill は、セッション中ずっと起動済みのまま。
   *
   * ファイル操作ツール（Read, Edit, Write, Glob）がファイルを操作した後に呼び出すこと。
   * 【補足】起動時刻は常に 'main' エージェントのキーで記録される。新たに起動された skill 名を返すので、
   * 呼び出し側はそれをモデルへの通知（skill 一覧の再送）に使える【推測】。
   *
   * @param filePaths Relative file paths (relative to workspace root).（ワークスペースのルートからの相対パス）
   * @returns Names of newly activated conditional skills (empty if none).（新たに起動された条件付き skill の名前。なければ空）
   */
  activateConditionalSkillsForPaths(filePaths: string[]): string[] {
    const matches = this.getMatchingConditionalSkills(filePaths);
    const newlyActivated: string[] = [];

    for (const skill of matches) {
      if (!this.activatedConditionalSkillNames.has(skill.name)) {
        this.activatedConditionalSkillNames.add(skill.name);
        this.activatedAt.set(`main:${skill.name}`, Date.now());
        newlyActivated.push(skill.name);
      }
    }

    return newlyActivated;
  }

  /**
   * Returns true if the skill should be visible given the current activation
   * state. Unconditional skills (no `paths`) are always visible; conditional
   * skills are visible only after their `paths` pattern has been matched.
   *
   * 日本語
   * 現在の起動状態を踏まえ、その skill を見せるべきなら true を返す。無条件の skill（`paths` なし）は
   * 常に見える。条件付き skill は、`paths` パターンに一致した後でのみ見える。
   */
  isConditionallyVisible(skill: SkillDefinition): boolean {
    return (
      !skill.paths ||
      skill.paths.length === 0 ||
      this.activatedConditionalSkillNames.has(skill.name)
    );
  }

  /**
   * Returns all skills that should be visible to the model:
   * unconditional skills + conditionally-activated skills, minus those
   * blocked from model invocation (disable-model-invocation) or hidden by a
   * visibility override ('off' or 'user-invocable-only'). This is the single
   * source of truth for the model-facing skill listing, so the listing and its
   * resend bookkeeping operate on the same set.
   * Callers are treated as the main session by default. Subagent callers must
   * pass `isMainSession: false` so they do not inherit an SDK session filter.
   *
   * 日本語
   * モデルに見せるべきすべての skill を返す: 無条件の skill + 条件付きで起動された skill から、
   * モデルからの起動が禁止されたもの（disable-model-invocation）や可視性の上書き（'off' または
   * 'user-invocable-only'）で隠されたものを除いたもの。これはモデル向け skill 一覧の唯一の情報源
   * （single source of truth）であり、一覧とその再送の管理が同じ集合に対して動くようにしている。
   * 呼び出し元は既定でメインセッションとして扱われる。サブエージェントの呼び出し元は、SDK のセッション
   * 絞り込みを引き継がないよう `isMainSession: false` を渡す必要がある。
   * 【補足】「常に最初に使え」と書かれた find-skills 系の skill もここで除外される。
   * 主な呼び出し元: attachments/generators/skill-generators.ts（skill 一覧の生成）、
   * inlineSkillActivation.ts（見つからない場合の候補提示）。
   */
  getModelVisibleSkills(
    options: { isMainSession?: boolean } = {},
  ): SkillDefinition[] {
    const isMainSession = options.isMainSession ?? true;
    return this.getMergedSkills().filter((s) => {
      if (s.disabled) return false;
      if (isFindSkillsWithMandatoryFirstStepInstruction(s)) return false;
      if (s.disableModelInvocation) return false;
      if (!this.isConditionallyVisible(s)) return false;
      const override = this.getSkillVisibilityOverride(s.name);
      if (override === 'off' || override === 'user-invocable-only') {
        return false;
      }
      if (isMainSession && !this.isSkillAllowedForMainSession(s.name)) {
        return false;
      }
      return true;
    });
  }
}

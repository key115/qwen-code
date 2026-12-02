/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Path-based skill activation (turn-level lazy offering).
//
// Skills with a `paths:` frontmatter are "conditional": they stay out of the
// SkillTool listing until a tool call touches a file matching one of their
// glob patterns. This keeps the model's tool description small in large
// monorepos where most skills are irrelevant to the current task.
//
// Mirrors the design of ConditionalRulesRegistry in config/rulesDiscovery.ts
// but returns skill names (not content), because the activation affects which
// skills are advertised in SkillTool's description rather than injecting text.
//
// 日本語
// パスに基づくスキル有効化（ターン単位の遅延提示）。
//
// フロントマターに `paths:` を持つスキルは「条件付き」スキルである。ツール呼び出しが、そのスキルの
// glob パターンのいずれかに一致するファイルに触れるまで、SkillTool の一覧には載らない。これにより、
// ほとんどのスキルが目下の作業と無関係な大規模モノレポで、モデルに渡すツール説明文を小さく保てる。
//
// config/rulesDiscovery.ts の ConditionalRulesRegistry と同じ設計だが、内容ではなくスキル名を返す。
// 有効化の効果はテキストの注入ではなく、SkillTool の説明文にどのスキルを載せるかに及ぶからである。
//
// 【補足】このファイルの役割: 条件付きスキルの有効化状態を管理する。
// - SkillManager（skill-manager.ts）が refreshCache 時に splitConditionalSkills() で条件付きスキルを分け、
//   SkillActivationRegistry を作る。turn-skill-snapshot.ts もターン単位のレジストリを作る。
// - ツール実行（coreToolScheduler）が触れたファイルパスを SkillManager.matchAndActivateByPaths() に渡し、
//   そこから matchAndConsume() が呼ばれる。新たに有効化されたスキルは SkillTool の一覧に追加される。

import picomatch from 'picomatch';
import type { SkillConfig } from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { resolveSymlinkAwareRelativePaths } from '../utils/projectPath.js';

// Re-export so existing consumers (skill-activation.test.ts) keep
// working through the old import path. The canonical home is now
// `utils/projectPath.ts` so `ConditionalRulesRegistry` can share the
// same Windows-cross-drive guard without inverting the dependency
// direction (utils → skills would be wrong).
//
// 日本語
// 既存の利用者（skill-activation.test.ts）が古い import パスのまま動くよう再エクスポートしている。
// 本来の置き場所は今では `utils/projectPath.ts` で、`ConditionalRulesRegistry` が依存の向きを逆転させずに
// （utils → skills の依存は誤り）同じ Windows のドライブ跨ぎ対策を共有できるようにしている。
export { resolveProjectRelativePath } from '../utils/projectPath.js';

const debugLogger = createDebugLogger('SKILL_ACTIVATION');

// 【補足】スキルと、その `paths:` の各 glob をコンパイルした照合関数（picomatch.Matcher）の組。
// 照合のたびに glob を解析し直さないよう、レジストリ構築時に一度だけコンパイルしておく。
interface CompiledSkill {
  readonly skill: SkillConfig;
  readonly matchers: picomatch.Matcher[];
}

/**
 * Splits a skill list into unconditional skills (no `paths:`) and conditional
 * skills (with non-empty `paths:`). Unconditional skills are always offered to
 * the model; conditional skills only appear after activation.
 *
 * 日本語
 * スキル一覧を、無条件スキル（`paths:` なし）と条件付きスキル（空でない `paths:` あり）に分ける。
 * 無条件スキルは常にモデルへ提示され、条件付きスキルは有効化された後にだけ現れる。
 * 【補足】呼び出し元: skill-manager.ts（有効化レジストリの構築前）。
 */
export function splitConditionalSkills(skills: readonly SkillConfig[]): {
  unconditional: SkillConfig[];
  conditional: SkillConfig[];
} {
  const unconditional: SkillConfig[] = [];
  const conditional: SkillConfig[] = [];
  for (const skill of skills) {
    if (skill.paths && skill.paths.length > 0) {
      conditional.push(skill);
    } else {
      unconditional.push(skill);
    }
  }
  return { unconditional, conditional };
}

/**
 * Tracks which conditional skills have been activated during the session by
 * matching tool-invocation file paths against each skill's `paths` globs.
 *
 * Once activated, a skill stays active for the rest of the registry's
 * lifetime. A new registry is constructed on every `refreshCache()` so that
 * edits to skill files (adding/removing `paths`) take effect; prior
 * activations do not carry over across rebuilds (same as
 * ConditionalRulesRegistry).
 *
 * 日本語
 * ツール呼び出しのファイルパスを各スキルの `paths` glob と照合し、セッション中にどの条件付きスキルが
 * 有効化されたかを追跡する。
 *
 * 一度有効化されたスキルは、そのレジストリの寿命が尽きるまで有効のままである。スキルファイルの編集
 * （`paths` の追加・削除）を反映させるため、`refreshCache()` のたびに新しいレジストリが作られ、
 * 以前の有効化は作り直しをまたいで引き継がれない（ConditionalRulesRegistry と同じ）。
 *
 * 【注意: 実装との差異】このコメントは SkillActivationRegistry クラスの説明だが、実際には直後の
 * InvalidPatternHandler 型の JSDoc の上に置かれており、クラス宣言には付いていない
 * （エディタのホバー表示などではクラスの説明として表示されない）。
 */
/**
 * Optional callback invoked by the registry when picomatch rejects a
 * `paths:` entry. SkillManager wires this into its `parseErrors` map
 * so the failure is surfaced via `getParseErrors()` (and the `/skills`
 * UI) instead of only landing in debug logs.
 *
 * 日本語
 * picomatch が `paths:` の要素を受け付けなかったときにレジストリが呼ぶ、省略可能なコールバック。
 * SkillManager はこれを自身の `parseErrors` マップにつなぎ、失敗がデバッグログに落ちるだけでなく
 * `getParseErrors()`（と `/skills` UI）で表に出るようにしている。
 * 【補足】TypeScript の関数型エイリアス。Java の関数型インターフェース（@FunctionalInterface）に相当する。
 */
export type InvalidPatternHandler = (
  skill: SkillConfig,
  pattern: string,
  error: Error,
) => void;

// 【補足】activated は有効化済みスキル名の集合。スキル名で管理するので同名スキルは 1 回だけ有効化される。
export class SkillActivationRegistry {
  private readonly compiled: CompiledSkill[];
  private readonly activated = new Set<string>();
  private readonly projectRoot: string;

  constructor(
    conditionalSkills: readonly SkillConfig[],
    projectRoot: string,
    onInvalidPattern?: InvalidPatternHandler,
  ) {
    this.projectRoot = projectRoot;
    this.compiled = conditionalSkills.map((skill) => {
      const matchers: picomatch.Matcher[] = [];
      for (const p of skill.paths ?? []) {
        try {
          // dot: true so broad globs like `**/*.js` activate on
          // dotfiles too (`.eslintrc.js`, `.env`, `.github/foo.yml`).
          // Skill activation asks "did the model touch a file matching
          // this glob" — the gitignore-style "skip hidden" exclusion
          // makes sense for filesystem walks, not for activation.
          // 日本語
          // dot: true にして、`**/*.js` のような広い glob がドットファイル（`.eslintrc.js`、`.env`、
          // `.github/foo.yml`）でも有効化されるようにする。スキルの有効化が問うのは「この glob に一致する
          // ファイルにモデルが触れたか」であり、gitignore 風の「隠しファイルを飛ばす」除外は、
          // ファイルシステムの走査には意味があっても、有効化には当てはまらない。
          matchers.push(picomatch(p, { dot: true }));
        } catch (e) {
          // picomatch can throw on pathological inputs (oversize patterns,
          // broken extglob nesting). Drop the offending pattern but keep
          // the rest of the skill — better than letting the error bubble
          // up to refreshCache and abort skill loading entirely (this
          // site is outside the levels-level Promise.allSettled boundary).
          //
          // Surface to the caller (SkillManager) so the failure shows up
          // in `getParseErrors()` / the `/skills` UI instead of
          // disappearing into a debug-level log line that the typical
          // skill author never sees.
          //
          // 日本語
          // picomatch は異常な入力（大きすぎるパターン、壊れた extglob の入れ子）で例外を投げることがある。
          // 問題のパターンだけを捨ててスキルの残りは保つ — 例外を refreshCache まで伝播させてスキルの
          // 読み込み全体を中断させるよりよい（この箇所はレベル単位の Promise.allSettled の境界の外にある）。
          //
          // 呼び出し側（SkillManager）にも通知し、失敗が `getParseErrors()` や `/skills` UI に出るようにする。
          // 一般的なスキル作者が決して見ないデバッグレベルのログ行に消えてしまわないようにするため。
          // 【補足】`e instanceof Error ? e : new Error(String(e))` は、JS では Error 以外の値も throw
          // できるため、型を Error にそろえる定番の書き方。`onInvalidPattern?.(...)` はコールバックが
          // 渡されていれば呼ぶ（undefined なら何もしない）オプショナル呼び出し。
          const err = e instanceof Error ? e : new Error(String(e));
          debugLogger.warn(
            `Skill "${skill.name}" has invalid glob "${p}", skipping pattern: ${err.message}`,
          );
          onInvalidPattern?.(skill, p, err);
        }
      }
      return { skill, matchers };
    });
  }

  /**
   * Activate any conditional skills whose `paths` globs match `filePath`.
   * Returns the names of skills newly activated by this call (empty when
   * either no skill matched, or every match was already active).
   *
   * Handles symlinked paths by checking both the original path and the
   * realpath-resolved path, so skills work correctly in git worktrees and
   * monorepos with symlinked directories.
   *
   * 日本語
   * `paths` の glob が `filePath` に一致する条件付きスキルを有効化する。この呼び出しで新たに有効化された
   * スキル名を返す（どのスキルも一致しなかった場合や、一致したものがすべて既に有効だった場合は空配列）。
   *
   * シンボリックリンクを含むパスは、元のパスと realpath で解決したパスの両方を確認して扱う。そのため
   * git worktree やシンボリックリンクされたディレクトリを含むモノレポでもスキルが正しく機能する。
   *
   * 【補足】名前の "Consume" は、一度有効化したスキルは以降の呼び出しで再度返さない（一回限り）ことを表す。
   * プロジェクトルート外やドライブ跨ぎのパスは照合対象外で空配列を返す。
   */
  async matchAndConsume(filePath: string): Promise<string[]> {
    if (this.compiled.length === 0) return [];

    // Resolve symlinks and check both original and realpath-resolved paths
    //
    // 日本語
    // シンボリックリンクを解決し、元のパスと realpath で解決したパスの両方を確認する。
    const relativePaths = await resolveSymlinkAwareRelativePaths(
      filePath,
      this.projectRoot,
    );
    if (relativePaths.length === 0) {
      debugLogger.debug(
        `Skipping ${filePath}: outside project root or cross-drive`,
      );
      return [];
    }

    const newlyActivated: string[] = [];
    for (const { skill, matchers } of this.compiled) {
      if (this.activated.has(skill.name)) continue;
      if (relativePaths.some((relPath) => matchers.some((m) => m(relPath)))) {
        this.activated.add(skill.name);
        newlyActivated.push(skill.name);
        debugLogger.info(
          `Activated skill "${skill.name}" via path "${relativePaths.join(' or ')}"`,
        );
      }
    }
    return newlyActivated;
  }

  // 【補足】以下は状態参照用のアクセサー。`get totalCount()` は getter（プロパティのように
  // registry.totalCount と括弧なしで読める。Java の getXxx() に相当）。
  isActivated(name: string): boolean {
    return this.activated.has(name);
  }

  getActivatedNames(): ReadonlySet<string> {
    return this.activated;
  }

  get totalCount(): number {
    return this.compiled.length;
  }

  get activatedCount(): number {
    return this.activated.size;
  }
}

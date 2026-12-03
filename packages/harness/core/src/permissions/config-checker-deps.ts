/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Where the check table's four dependencies come from in a real session.
 *
 * `createToolCheckerMap` deliberately asks for these rather than reaching for a
 * `Config`: the checks are pure functions of a rule set plus these four answers,
 * and keeping it that way is what lets them be tested without a session. The cost
 * is that someone has to do the reaching, and this is that someone — the only file
 * in the permission surface that holds a `Config`.
 *
 * Every dependency is a live read, not a snapshot. The table is built once when
 * the session starts; the skills, the connected MCP servers and the transcript are
 * all things that change while it runs, and a check that consulted a snapshot from
 * startup would answer about a session that no longer exists.
 *
 * 日本語
 * 実際のセッションで、チェック表（ツール名→チェッカーの対応表）の 4 つの依存がどこから来るかを定める。
 *
 * `createToolCheckerMap` はあえて `Config` に手を伸ばさず、これらを引数で要求する: チェックは
 * ルール集合とこの 4 つの答えだけで決まる純粋関数であり、そうしておくことでセッションなしでテストできる。
 * 代償は誰かが手を伸ばす必要があることで、その役がこのファイル — 権限まわりで `Config` を持つ唯一のファイル。
 *
 * どの依存もスナップショットではなく、その都度読む（live read）。表はセッション開始時に 1 回作られるが、
 * スキル、接続中の MCP サーバー、会話履歴（transcript）は実行中に変わる。起動時のスナップショットを
 * 参照するチェックは、もう存在しないセッションについて答えてしまう。
 *
 * 【補足】このファイルの役割: Config（巨大な設定/状態オブジェクト）と、権限チェッカー群の間の「アダプター」。
 * core/src/config/config.ts から createEagerMcpToolChecker / createClassifierInputsForConfig が、
 * manager/permission-manager.ts から toSkillCheckerDeps が呼ばれる。
 * 依存を関数（getXxx: () => ...）で渡すのは、呼ばれた時点の最新状態を返すため。
 */

import type { Config } from '../config/config.js';
import { getCwd } from '../utils/Shell.js';
import type { ToolCheckerRegistryDeps } from '../tools/tool-checkers/checker-registry.js';
import type { SkillCheckerDeps } from '../tools/tool-checkers/content-checkers.js';
import type { SkillManager } from '../skills/skillManager.js';
import {
  normalizeMcpSegment,
  parseMcpToolName,
} from '../mcp/tools/mcp-names.js';
import { skillHasOnlySafeProperties } from '../tools/activate-skill.js';
import { composeMcpRuleName } from './manager/decision/index.js';
import {
  createMcpToolChecker,
  type McpToolIdentity,
} from '../tools/tool-checkers/checkers/mcp-checker.js';
import {
  withHookAsk,
  type HostToolChecker,
} from '../tools/tool-checkers/rule-precedence.js';
import { withCheckLog } from '../tools/tool-checkers/check-logger.js';
import { buildClassifierToolLookup } from './permission-modes/auto/index.js';
import type { SessionClassifierInputs } from './permission-modes/auto/auto-classifier.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../tools/filesystem-permissions/internal-path-deps.js';

/** Auto 分类器的会话输入：主会话 transcript 与工具表。 （auto モードの分類器に渡すセッション入力: メインセッションの会話履歴とツール表） */
// 【補足】auto モードでは LLM ベースの分類器（classifier）が「このツール呼び出しは安全か」を判定する。
// その判断材料として、会話履歴と、ツールごとの「分類器向け入力への変換関数」を参照できるようにする。
export function createClassifierInputsForConfig(
  config: Config,
): SessionClassifierInputs {
  return {
    getMessages: () => config.getConversationMessages(),
    getToolLookup: () =>
      buildClassifierToolLookup((name) => {
        const tool = config.getToolRegistry().getTool(name);
        return tool as
          | { toClassifierInput(input: Record<string, unknown>): unknown }
          | undefined;
      }),
  };
}

/** 权限只消费 SkillManager 的三个视图；这里把管理器收窄成 checker 依赖。 （権限処理は SkillManager の 3 つの見方しか使わない。ここでマネージャーをチェッカー用の依存に絞り込む） */
// 【補足】引数は SkillManager か、既に絞り込まれた SkillCheckerDeps のどちらか（ユニオン型）。
// `'getSkill' in skill` で実行時に判別する型ガード（type guard）。Java の instanceof に近いが、
// TypeScript ではメソッドの有無（構造）で型を絞り込める。
export function toSkillCheckerDeps(
  skill: SkillManager | SkillCheckerDeps,
): SkillCheckerDeps {
  if (!('getSkill' in skill)) return skill;
  const skillManager = skill;
  return {
    isAllowedForMainSession: (skillName) =>
      skillManager.isSkillAllowedForMainSession(skillName),
    isDisabled: (skillName) =>
      skillManager.getSkill(skillName)?.disabled === true,
    hasOnlySafeProperties: (skillName) => {
      const skill = skillManager.getSkill(skillName);
      // A skill that cannot be found is not a safe skill. The check that
      // follows will refuse it by name, which is the right answer for a name
      // the session does not know.
      // 見つからないスキルは安全なスキルではない。後続のチェックが名前で拒否する。
      // セッションが知らない名前に対しては、それが正しい答えである。
      return skill ? skillHasOnlySafeProperties(skill) : false;
    },
  };
}

// 【補足】チェッカー表（ToolCheckerRegistryDeps）に渡す依存一式を Config から組み立てる。
// - internalPaths: ~/.qwen 等の内部パス判定
// - getSearchCwd / getShellReadOnlyContext: 検索やシェル読み取り判定の基準となる作業ディレクトリ
// - skill: スキル起動の判定用
// - mcpCall: 遅延ロード MCP ツール呼び出し（mcp_call）の判定用
export function createCheckerDepsForConfig(
  config: Config,
  internalPaths: InternalPathDeps = qwenInternalPathDeps,
): ToolCheckerRegistryDeps {
  return {
    internalPaths,
    getSearchCwd: getCwd,
    getShellReadOnlyContext: () => ({
      cwd: getCwd(),
    }),
    skill: toSkillCheckerDeps(config.getSkillManager()),

    mcpCall: {
      // The registry is the wrong source: lazy mode unregisters the qualified
      // tools after locking, leaving only the meta tools behind, so a registry
      // lookup answers "unknown" for every tool the dispatcher can dispatch.
      // And it must be the manager's *lazy* discovery index, the same view the
      // dispatcher's execute reads: alwaysLoad tools are never dispatched
      // through `mcp_call`, so the full index would answer "known" for names
      // that a granted prompt then cannot run.
      // ツールレジストリは参照先として不適切: 遅延（lazy）モードではロック後に修飾名のツールを登録解除し、
      // メタツールだけが残るので、レジストリを引くとディスパッチャが実行できるすべてのツールについて「不明」と答えてしまう。
      // さらに参照すべきはマネージャーの *lazy* 発見インデックスで、これはディスパッチャの execute が読むのと同じ見方である:
      // alwaysLoad のツールは `mcp_call` 経由でディスパッチされないため、完全なインデックスを使うと、
      // 許可したプロンプトが実際には実行できない名前についても「既知」と答えてしまう。
      isKnownTool: (qualifiedName) =>
        config
          .getMcpClientManager()
          ?.getLazyDiscoveredMcpToolByQualifiedName(qualifiedName) !==
        undefined,
      parseQualifiedName: parseMcpToolName,
      getPermissionAliases: (name) =>
        config.getMcpServerPermissionAliases(name),
    },
  };
}

/**
 * The check for one directly registered (eager) MCP tool. 这类 checker 随
 * 会话的 MCP 工具表变化实时进入会话表；它只做工具级规则与 hook 裁决，
 * 模式统一由会话的模式层落定。
 *
 * 日本語
 * 直接登録された（eager な）MCP ツール 1 つ分のチェック。この種のチェッカーは、セッションの
 * MCP ツール表の変化に合わせてリアルタイムにセッションの表へ入る。行うのはツール単位のルールと
 * フックによる裁定だけで、モード（default/yolo 等）の扱いはセッションのモード層がまとめて決める。
 * 【補足】ルール名は mcp__<server>__<tool> 形式（composeMcpRuleName）。withCheckLog で判定ログを、
 * withHookAsk でフックによる ask を重ねている（デコレーター的な合成）。
 */
export function createEagerMcpToolChecker(
  identity: McpToolIdentity,
): HostToolChecker {
  const qualifiedName = composeMcpRuleName(
    normalizeMcpSegment(identity.serverName),
    normalizeMcpSegment(identity.toolName),
  );
  return withCheckLog(
    `mcp-eager ${qualifiedName}`,
    withHookAsk(createMcpToolChecker(identity)),
  );
}

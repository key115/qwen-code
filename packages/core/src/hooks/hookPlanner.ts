/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フックイベント（PreToolUse, Stop など）が発生したとき、
// HookRegistry に登録済みのフックの中から「今回実行すべきもの」を選び出し、
// 実行計画（HookExecutionPlan: 実行するフック設定の一覧と、逐次/並列のどちらで走らせるか）を作る。
// - HookPlanner は packages/core/src/hooks/hookSystem.ts のコンストラクタで生成され、
//   packages/core/src/hooks/hookEventHandler.ts の HookEventHandler が各イベント発火時に
//   createExecutionPlan() を呼ぶ。作られた計画は hookRunner.ts の HookRunner が実際に実行する。
// - getHookMatcherTarget() / getToolMatcherTargets() は sessionHooksManager.ts や
//   hookEventHandler.ts からも使われ、「matcher（設定の絞り込みパターン）を何と照合するか」の
//   唯一の定義になっている。hookEventSupportsMatcher() は CLI の UI
//   （packages/cli/src/ui/components/hooks/constants.ts）が matcher 入力欄を出すか判定するのに使う。
// - 処理の流れ: レジストリから取得 → エージェントスコープ/信頼性で絞る → matcher で絞る → 重複除去 → 計画生成。

import type { HookRegistry, HookRegistryEntry } from './hookRegistry.js';
import path from 'node:path';
import type { HookExecutionOwner } from './hook-execution-context.js';
import type { HookExecutionPlan } from './types.js';
import { getHookKey, HookEventName } from './types.js';
import { getAliasSetForTool } from '../tools/tool-utils.js';
import { getToolNameAliases } from '../permissions/rule-parser.js';
import { matchesHookPattern } from './hook-matcher.js';

/**
 * Names a tool hook matcher may use for a tool: its runtime id, display name
 * and legacy names, plus every name a permission rule accepts for the same
 * tool (which includes Claude Code's `Bash`, `Read` and `Write`). Each name
 * identifies this one tool; permission meta-categories are not applied, so
 * `Read` matches `read_file` but not `grep_search`.
 *
 * 日本語
 * ツールフックの matcher がそのツールを指すのに使える名前の一覧を返す。実行時 ID・表示名・
 * 旧名（legacy name）に加え、権限ルールが同じツールに対して受け付けるすべての名前
 * （Claude Code の `Bash`, `Read`, `Write` を含む）が対象。どの名前もこの 1 つのツールだけを
 * 指す。権限のメタカテゴリ（複数ツールをまとめた分類）は適用しないので、`Read` は
 * `read_file` にはマッチするが `grep_search` にはマッチしない。
 *
 * 【補足】Claude Code 向けに書かれたフック設定（matcher: "Bash" など）をそのまま流用できるようにする
 * ための互換レイヤー。`new Set` で重複を除き、スプレッド構文 `[...set]` で配列に戻している
 * （Java の `new ArrayList<>(new LinkedHashSet<>(...))` に相当し、挿入順は保たれる）。
 */
export function getToolMatcherTargets(toolName: string): string[] {
  return [
    ...new Set([
      ...getAliasSetForTool(toolName),
      ...getToolNameAliases(toolName),
    ]),
  ];
}

// 【補足】matcher の照合対象が「何の値か」を表す文字列リテラルのユニオン型。
// Java の enum に近いが、実体はただの文字列で、指定以外の値を代入するとコンパイルエラーになる。
type HookMatcherTargetKind =
  | 'toolName'
  | 'commandName'
  | 'agentType'
  | 'trigger'
  | 'sessionTrigger'
  | 'error'
  | 'notificationType'
  | 'filePath';

interface HookMatcherTarget {
  kind: HookMatcherTargetKind;
  target: string;
}

// 【補足】イベント種別ごとに「matcher をどのコンテキスト値と照合するか」を決める。
// 例: PreToolUse ならツール名、SubagentStart ならエージェント種別、FileChanged ならファイル名（basename）。
// undefined を返すイベント（UserPromptSubmit, Stop など）は matcher をサポートせず、常に全フックが対象になる。
// context が無い場合は target が空文字になり、呼び出し側（matchesContext）は「全件マッチ」として扱う。
export function getHookMatcherTarget(
  eventName: HookEventName,
  context?: HookEventContext,
): HookMatcherTarget | undefined {
  switch (eventName) {
    case HookEventName.PreToolUse:
    case HookEventName.PostToolUse:
    case HookEventName.PostToolUseFailure:
    case HookEventName.PermissionRequest:
    case HookEventName.PermissionDenied:
      return { kind: 'toolName', target: context?.toolName ?? '' };

    case HookEventName.SubagentStart:
    case HookEventName.SubagentStop:
      return { kind: 'agentType', target: context?.agentType ?? '' };

    case HookEventName.PreCompact:
    case HookEventName.PostCompact:
      return { kind: 'trigger', target: context?.trigger ?? '' };

    case HookEventName.SessionStart:
    case HookEventName.SessionEnd:
      return { kind: 'sessionTrigger', target: context?.trigger ?? '' };

    case HookEventName.StopFailure:
      return { kind: 'error', target: context?.error ?? '' };

    case HookEventName.Notification:
      return {
        kind: 'notificationType',
        target: context?.notificationType ?? '',
      };

    case HookEventName.InstructionsLoaded:
      return { kind: 'filePath', target: context?.filePath ?? '' };

    case HookEventName.FileChanged:
      return {
        kind: 'filePath',
        target: path.basename(context?.filePath ?? ''),
      };

    case HookEventName.UserPromptExpansion:
      // Unlike UserPromptSubmit, command expansions are matchable by the slash
      // command name that produced the submitted prompt.
      // UserPromptSubmit と異なり、コマンド展開（command expansion）は送信されたプロンプトを
      // 生成したスラッシュコマンド名で matcher による絞り込みができる。
      return { kind: 'commandName', target: context?.commandName ?? '' };

    case HookEventName.UserPromptSubmit:
    case HookEventName.Stop:
    case HookEventName.MessageDisplay:
    case HookEventName.PostToolBatch:
    case HookEventName.SessionDelete:
    case HookEventName.TodoCreated:
    case HookEventName.TodoCompleted:
      return undefined;

    // 【補足】網羅性チェック（exhaustiveness check）。全ケースを処理していれば eventName は
    // ここで never 型になる。HookEventName に新しい値を追加して case を書き忘れると
    // コンパイルエラーになるので、新イベント追加時の対応漏れを防げる。
    default: {
      const exhaustive: never = eventName;
      return exhaustive;
    }
  }
}

// 【補足】そのイベントが matcher による絞り込みをサポートするかを返す。
// CLI のフック設定 UI（packages/cli/src/ui/components/hooks/constants.ts）から使われ、
// 実行時の判定（getHookMatcherTarget）と UI の表示が食い違わないようにしている。
export function hookEventSupportsMatcher(eventName: HookEventName): boolean {
  const target = getHookMatcherTarget(eventName);
  return typeof target === 'object' && target !== null;
}

/**
 * Hook planner that selects matching hooks and creates execution plans
 * （マッチするフックを選び出し、実行計画を作成するフックプランナー）
 *
 * 【補足】状態は HookRegistry への参照だけで、自身は何もキャッシュしない。
 * そのためレジストリ側で有効/無効の切り替えや再読み込みがあっても、次回の計画作成から即座に反映される。
 */
export class HookPlanner {
  private readonly hookRegistry: HookRegistry;

  constructor(hookRegistry: HookRegistry) {
    this.hookRegistry = hookRegistry;
  }

  /**
   * Create execution plan for a hook event
   * （フックイベントの実行計画を作成する）
   *
   * 【補足】@param owner は「どのセッションのどのエージェントがイベントを発火したか」。
   * サブエージェント専用フック（agentScope 付き、HookRegistry.addAgentHooks で登録）は、
   * 登録した本人（sessionId と agentId が一致する owner）の発火時だけ対象になる。
   * 戻り値 null は「実行すべきフックが 1 つも無い」ことを示し、呼び出し側はフック実行をスキップする。
   */
  createExecutionPlan(
    eventName: HookEventName,
    context?: HookEventContext,
    owner?: HookExecutionOwner,
  ): HookExecutionPlan | null {
    // 【補足】第 1 段階の絞り込み:
    // 1. agentScope が無い通常フックは常に対象。agentScope 付きは owner が完全一致する場合のみ。
    // 2. isSourceTrusted（エージェント定義の出所が信頼済みか）を毎回評価する。
    //    `?.()` は関数が未定義なら呼ばずに undefined を返すオプショナル呼び出しで、`?? true` により
    //    判定関数の無いエントリーは信頼済み扱いになる。
    const hookEntries = this.hookRegistry
      .getHooksForEvent(eventName)
      .filter(
        (entry) =>
          (entry.agentScope === undefined ||
            (owner !== undefined &&
              entry.owner !== undefined &&
              entry.owner.sessionId === owner.sessionId &&
              entry.owner.agentId === owner.agentId)) &&
          (entry.isSourceTrusted?.() ?? true),
      );

    if (hookEntries.length === 0) {
      return null;
    }

    // Filter hooks by matcher - pass eventName for explicit dispatch
    // matcher でフックを絞り込む。明示的に振り分けられるよう eventName を渡す。
    const matchingEntries = hookEntries.filter((entry) =>
      this.matchesContext(entry, eventName, context),
    );

    if (matchingEntries.length === 0) {
      return null;
    }

    // Deduplicate identical hooks
    // 同一のフックを重複除去する
    const deduplicatedEntries = this.deduplicateHooks(matchingEntries);

    // Extract hook configs
    // フック設定（HookConfig）だけを取り出す
    const hookConfigs = deduplicatedEntries.map((entry) => entry.config);

    // Determine execution strategy - if ANY hook definition has sequential=true, run all sequentially
    // 実行戦略を決める。どれか 1 つでも sequential=true のフック定義があれば、全フックを逐次実行する。
    // 【補足】逐次実行では前のフックの出力が次のフックの入力に反映されうる（hookRunner.ts の
    // executeHooksSequential 参照）。既定は並列実行で、全体の待ち時間を短くする。
    const sequential = deduplicatedEntries.some(
      (entry) => entry.sequential === true,
    );

    const plan: HookExecutionPlan = {
      eventName,
      hookConfigs,
      hookSources: deduplicatedEntries.map((entry) => entry.source),
      sequential,
    };

    return plan;
  }

  /**
   * Check if a hook entry matches the given context. Every event with a
   * matcher target uses the shared matchesHookPattern rule; tool events also
   * match display-name and legacy aliases exactly.
   *
   * 日本語
   * フックエントリーが与えられたコンテキストにマッチするか判定する。matcher の照合対象を持つ
   * すべてのイベントは共通の matchesHookPattern ルール（hook-matcher.ts）を使う。ツール系イベントでは
   * さらに表示名や旧名のエイリアスとの完全一致も認める。
   */
  private matchesContext(
    entry: HookRegistryEntry,
    eventName: HookEventName,
    context?: HookEventContext,
  ): boolean {
    if (!entry.matcher || !context) {
      return true; // No matcher means match all （matcher 未指定なら全件マッチ）
    }

    const matcherTarget = getHookMatcherTarget(eventName, context);
    // 【補足】matcher 非対応のイベント、または照合値が空（コンテキストに値が無い）の場合は
    // 絞り込みようがないので「マッチ」扱いにする（フックを取りこぼさない側に倒す設計）。
    if (!matcherTarget || !matcherTarget.target) {
      return true;
    }

    return matchesHookPattern(
      entry.matcher,
      matcherTarget.target,
      matcherTarget.kind === 'toolName'
        ? { aliases: getToolMatcherTargets(matcherTarget.target) }
        : {},
    );
  }

  /**
   * Deduplicate identical hook configurations
   * （同一のフック設定を重複除去する）
   *
   * 【補足】getHookKey()（types.ts）が作るキーで比較し、最初に現れたものを残す。
   * 入力は getHooksForEvent() でソース優先度順（Project → User → System → Extensions）に
   * 並んでいるため、同じフックが複数ソースにあれば優先度の高いソースのエントリーが残る。
   */
  private deduplicateHooks(entries: HookRegistryEntry[]): HookRegistryEntry[] {
    const seen = new Set<string>();
    const deduplicated: HookRegistryEntry[] = [];

    for (const entry of entries) {
      const key = getHookKey(entry.config);

      if (!seen.has(key)) {
        seen.add(key);
        deduplicated.push(entry);
      }
    }

    return deduplicated;
  }
}

/**
 * Context information for hook event matching
 * （フックイベントの matcher 照合に使うコンテキスト情報）
 *
 * 【補足】イベントごとに意味のあるフィールドだけが設定される（全フィールドが省略可能 `?`）。
 * trigger は PreCompact/PostCompact（manual/auto など）と SessionStart/SessionEnd の両方で使われる。
 */
export interface HookEventContext {
  toolName?: string;
  /** Command name for UserPromptExpansion matcher filtering （UserPromptExpansion の matcher 絞り込み用のコマンド名） */
  commandName?: string;
  trigger?: string;
  notificationType?: string;
  /** Agent type for SubagentStart/SubagentStop matcher filtering （SubagentStart/SubagentStop の matcher 絞り込み用のエージェント種別） */
  agentType?: string;
  /** Error type for StopFailure matcher filtering (fieldToMatch: 'error') （StopFailure の matcher 絞り込み用のエラー種別） */
  error?: string;
  /** Loaded instruction/context file path for InstructionsLoaded matcher filtering （InstructionsLoaded の matcher 絞り込み用の、読み込まれた指示/コンテキストファイルのパス） */
  filePath?: string;
}

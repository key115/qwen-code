/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool-layer fork subagent implementation.
 *
 * When the LLM calls the Agent tool with `subagent_type: "fork"` and the fork
 * feature gate is enabled, a fork is triggered:
 * the child inherits the parent's full conversation context and system prompt
 * for prompt-cache sharing.
 *
 * Architecture: fork-based subagent execution with prompt-cache sharing.
 *
 * Infrastructure reused:
 *   - `runForkedAgent()` in `core/forkedAgent.ts` — query loop with `preProjectedMessages`
 *   - `buildForkContextMessages()` in `utils/forkContextUtils.ts` — history → MessageParam[]
 *
 * 日本語
 * ツール層でのフォーク型サブエージェントの実装。
 *
 * LLM が Agent ツールを `subagent_type: "fork"` で呼び出し、かつフォーク機能のフラグ（feature gate）が
 * 有効な場合にフォークが発生する。子は親の会話コンテキスト全体とシステムプロンプトを引き継ぎ、
 * プロンプトキャッシュを共有する。
 *
 * アーキテクチャ: プロンプトキャッシュを共有する、フォーク方式のサブエージェント実行。
 *
 * 再利用している基盤:
 *   - `core/forkedAgent.ts` の `runForkedAgent()` — `preProjectedMessages` を使うクエリループ
 *   - `utils/forkContextUtils.ts` の `buildForkContextMessages()` — 履歴 → MessageParam[] への変換
 *
 * 【補足】このファイルの役割: フォーク実行に必要な「部品」（機能フラグ判定、合成エージェント定義、
 * 再帰防止の判定、子に渡す指示文の生成、/subtask 用のラベル生成、親ツールスキーマの固定）を集めたもの。
 * プロンプトキャッシュ（prompt cache）とは、LLM API 側で「前回と先頭が同一のリクエスト」の処理結果を
 * 再利用して費用と遅延を減らす仕組み。フォークは親とシステムプロンプト・ツール定義・履歴の先頭を
 * バイト単位で一致させることで、このキャッシュを最大限に利用する。
 * 主な呼び出し元: src/agents/subagent-tool.ts、src/agents/run-agent.ts、
 * packages/harness/cli/src/ui/commands/subtaskCommand.ts（/subtask コマンド）、
 * 記憶抽出などのバックグラウンドサービス（wrapWithParentToolSchemas）。
 */

import { ENV_FORK_SUBAGENT } from '../config/brand.js';
import type { LocalAgentDefinition } from './types.js';
import type { Message } from '../protocol/transcript/message.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';
import type { Config } from '../config/config.js';
import { ToolRegistry } from '../tools/tool-registry.js';

// ---------------------------------------------------------------------------
// Constants
// 定数の定義
// ---------------------------------------------------------------------------

// 【補足】FORK_BOILERPLATE_TAG は子への指示文を囲む XML 風タグ名。会話履歴にこのタグがあれば
// 「自分はフォークの子である」と判定できる（isInForkChild）。

const FORK_BOILERPLATE_TAG = 'fork-boilerplate';
const FORK_DIRECTIVE_PREFIX = 'Your directive: ';

// ---------------------------------------------------------------------------
// Feature gate
// 機能フラグ（feature gate）
// ---------------------------------------------------------------------------

/**
 * Fork subagent feature gate.
 *
 * When enabled:
 * - `subagent_type: "fork"` becomes selectable on the Agent tool
 * - `subagent_type: "fork"` creates a child that inherits the parent's full
 *   conversation context and system prompt
 *
 * Controlled by the `ENV_FORK_SUBAGENT` env var. Defaults to disabled.
 *
 * 日本語
 * フォーク型サブエージェントの機能フラグ。
 *
 * 有効な場合:
 * - Agent ツールで `subagent_type: "fork"` が選択可能になる
 * - `subagent_type: "fork"` で、親の会話コンテキスト全体とシステムプロンプトを引き継ぐ子が作られる
 *
 * 環境変数 `ENV_FORK_SUBAGENT`（ブランド接頭辞 + `FORK_SUBAGENT`）で制御する。既定は無効で、値が `'1'` のときだけ有効。
 */
export function isForkSubagentEnabled(): boolean {
  return process.env[ENV_FORK_SUBAGENT] === '1';
}

// ---------------------------------------------------------------------------
// Synthetic fork agent definition
// フォーク用の合成エージェント定義
// ---------------------------------------------------------------------------

/** Synthetic agent type name used for analytics when the fork path fires. （フォーク経路が動いたときに分析（analytics）で使う、合成エージェントの種別名。） */
export const FORK_SUBAGENT_TYPE = 'fork';

/**
 * Synthetic agent definition for the fork path.
 *
 * Not registered in the agent registry — used only when `subagent_type` is
 * `"fork"` and the experiment is active. `tools: ['*']` means the fork child receives the
 * parent's exact tool pool (for cache-identical API prefixes).
 * `permissionMode: 'default'` inherits parent's permission mode.
 * `model: 'inherit'` keeps the parent's model for context length parity.
 *
 * The system prompt is unused: the fork path passes the parent's
 * already-rendered system prompt bytes for byte-exact prompt cache sharing.
 *
 * 日本語
 * フォーク経路用の合成エージェント定義。
 *
 * エージェントレジストリには登録しない。`subagent_type` が `"fork"` で、実験機能が有効な
 * ときにだけ使う。`tools: ['*']` は、フォークの子が親とまったく同じツール群を受け取ることを意味する
 * （API リクエストの先頭部分をキャッシュ上で同一にするため）。
 * `permissionMode: 'default'` は親の権限モードを引き継ぐ。
 * `model: 'inherit'` は、コンテキスト長を揃えるため親のモデルを使い続ける。
 *
 * システムプロンプトは使われない。フォーク経路では、バイト単位で一致したプロンプトキャッシュ共有の
 * ため、親がすでにレンダリング済みのシステムプロンプトをそのまま渡す。
 *
 * 【補足】inheritAgentTool: true により agent-setup.ts の buildSubagentRegistries() で
 * fresh エージェント用フィルタを通さず親のツール一覧を完全に再現する（Agent ツールも残す）。
 * そのため再帰フォークは、下の isInForkChild() や FORK_QUERY_SOURCE で呼び出し時に防ぐ。
 * maxTurns: 200 は 1 回のフォーク実行で許すモデル往復（ターン）数の上限。
 */
export const FORK_AGENT: LocalAgentDefinition = {
  kind: 'local',
  name: FORK_SUBAGENT_TYPE,
  description:
    'Fork — inherits full conversation context and the parent model. Select with subagent_type: "fork" when the fork feature is active.',
  promptConfig: {
    systemPrompt: '', // Unused — parent's rendered prompt is threaded via override （未使用。親のレンダリング済みプロンプトが上書き経由で渡される）
  },
  modelConfig: { model: 'inherit' },
  pinToParentModel: true,
  toolConfig: { tools: ['*'], inheritAgentTool: true },
  runConfig: { maxTurns: 200 },
  permissionMode: 'default', // Subagents inherit parent's default mode （サブエージェントは親の既定モードを引き継ぐ）
  metadata: { source: 'built-in' },
};

// ---------------------------------------------------------------------------
// Anti-recursion guard
// 再帰防止ガード
// ---------------------------------------------------------------------------

/**
 * Guard against recursive forking. Fork children keep the Agent tool in their
 * tool pool for cache-identical tool definitions, so we reject fork attempts
 * at call time by detecting the fork boilerplate tag in conversation history.
 *
 * 日本語
 * 再帰的なフォークを防ぐガード。フォークの子は、ツール定義をキャッシュ上同一に保つため
 * Agent ツールを持ち続ける。そこで、会話履歴の中にフォーク用定型文のタグがあるかを検出して、
 * 呼び出し時点でフォークの試みを拒否する。
 *
 * 【補足】ユーザーメッセージの content は「文字列」か「ブロック配列」のどちらか（ユニオン型）。
 * 配列なら text ブロックを 1 つずつ調べる。`'type' in block` などで型を段階的に絞り込んでいる。
 * 呼び出し元: src/agents/subagent-tool.ts（FORK_QUERY_SOURCE の判定と併用）。
 */
export function isInForkChild(messages: readonly Message[]): boolean {
  return messages.some((m) => {
    if (m.type !== 'user') return false;
    const content = m.message.content;
    if (!Array.isArray(content)) {
      return (
        typeof content === 'string' &&
        content.includes(`<${FORK_BOILERPLATE_TAG}>`)
      );
    }
    return content.some(
      (block) =>
        block &&
        typeof block === 'object' &&
        'type' in block &&
        block.type === 'text' &&
        'text' in block &&
        typeof (block as { text: unknown }).text === 'string' &&
        (block as { text: string }).text.includes(`<${FORK_BOILERPLATE_TAG}>`),
    );
  });
}

// ---------------------------------------------------------------------------
// Fork message construction
// フォーク用メッセージの構築
// ---------------------------------------------------------------------------

/**
 * Builds the child directive message with boilerplate rules.
 *
 * The marker also lets the runtime identify fork children and prevent
 * recursive fork spawning.
 *
 * 日本語
 * 定型ルール付きの、子への指示（directive）メッセージを組み立てる。
 *
 * このマーカー（タグ）により、実行時にフォークの子を識別し、再帰的なフォーク生成を防ぐこともできる。
 * 【補足】指示文の内容: 「親の履歴は参考情報であり自分はその続きではない」「Agent ツールで更に
 * サブエージェントを起動しない」「1 回報告したら終了」など。最後に `Your directive: <指示>` を付ける。
 */
export function buildForkDirectivePrompt(directive: string): string {
  return `<${FORK_BOILERPLATE_TAG}>
You are a worker fork. The transcript above is the parent's history — inherited reference, not your situation. You are NOT a continuation of that agent. Execute ONE directive, then stop.

Hard rules:
- Do NOT spawn subagents with the Agent tool. The "default to forking" guidance is for the parent; you ARE the fork, execute directly.
- One shot: report once and stop. No follow-up questions, no proposed next steps, no waiting for the user.

Guidelines (your directive may override any of these):
- Stay in scope. Other forks may be handling adjacent work; if you spot something outside your directive, note it in a sentence and move on.
- Open with one line restating your task, so the parent can spot scope drift at a glance.
- Be concise — as short as the answer allows, no shorter. Plain text, no preamble, no meta-commentary.
- If you committed changes, list the paths and commit hashes in your report.
</${FORK_BOILERPLATE_TAG}>

${FORK_DIRECTIVE_PREFIX}${directive}`;
}

// ---------------------------------------------------------------------------
// Directive → label helpers (for the /subtask command)
// 指示文 → ラベル変換のヘルパー（/subtask コマンド用）
// ---------------------------------------------------------------------------

/**
 * Derive a short runtime name from a directive: first ~3 words → slug,
 * ≤24 chars, fallback "subtask".
 *
 * Unicode-aware (`\p{L}\p{N}`) so CJK directives (the product ships a CN
 * edition) keep signal instead of collapsing to the fallback.
 *
 * 日本語
 * 指示文から短い実行時名を作る: 先頭およそ 3 語 → スラッグ（slug）化、24 文字以内、
 * 何も残らなければ "subtask" にフォールバックする。
 *
 * Unicode 対応（`\p{L}\p{N}` = 任意の言語の文字・数字）にしているので、CJK（中国語・日本語など）の
 * 指示文（製品には中国語版がある）でもフォールバックに潰れず、意味のある名前が残る。
 * 【補足】例: "Fix the login bug quickly" → "fix-the-login"。正規表現の `u` フラグが Unicode プロパティ指定に必要。
 */
export function deriveForkName(directive: string): string {
  const slug = directive
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .slice(0, 3)
    .join('-')
    .replace(/[^\p{L}\p{N}-]/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
  return slug || 'subtask';
}

/**
 * Collapse whitespace and truncate a directive to a short label used for the
 * background-task panel and the task notification. The Agent tool schema
 * requires a `description`, and `/subtask` only supplies a free-form directive,
 * so we synthesize one here.
 *
 * 日本語
 * 空白をまとめ、指示文をバックグラウンドタスクパネルやタスク通知で使う短いラベルに切り詰める。
 * Agent ツールのスキーマは `description` を必須としているが、`/subtask` は自由形式の指示文しか
 * 渡さないため、ここで description を合成する。
 * 【補足】maxLen を超える場合は末尾を「…」にして合計 maxLen 文字に収める。
 */
export function truncateDirectiveLabel(directive: string, maxLen = 60): string {
  const collapsed = directive.trim().replace(/\s+/g, ' ');
  return collapsed.length <= maxLen
    ? collapsed
    : `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Notice injected into fork children running in an isolated worktree.
 * Tells the child to translate paths from the inherited context, re-read
 * potentially stale files, and that its changes are isolated.
 *
 * 日本語
 * 隔離された git worktree（同じリポジトリの別作業ディレクトリ）で動くフォークの子に注入する通知文。
 * 引き継いだコンテキスト中のパスを自分の worktree のパスに読み替えること、古くなっている可能性のある
 * ファイルは読み直すこと、そして自分の変更は隔離されていることを子に伝える。
 */
export function buildWorktreeNotice(
  parentCwd: string,
  worktreeCwd: string,
): string {
  return `You've inherited the conversation context above from a parent agent working in ${parentCwd}. You are operating in an isolated git worktree at ${worktreeCwd} — same repository, same relative file structure, separate working copy. Paths in the inherited context refer to the parent's working directory; translate them to your worktree root. Re-read files before editing if the parent may have modified them since they appear in the context. Your changes stay in this worktree and will not affect the parent's files.`;
}

// ---------------------------------------------------------------------------
// querySource — metadata-level anti-recursion guard
// querySource — メタデータレベルでの再帰防止ガード
// ---------------------------------------------------------------------------

/**
 * Query source identifier for fork subagent invocations.
 *
 * Unlike the message-scan fallback (`isInForkChild()`), this metadata tag
 * survives auto-compact because it lives on the query options / invocation
 * context, not inside conversation messages.
 *
 * Equivalent: `context.options.querySource === 'agent:builtin:fork'`
 *
 * 日本語
 * フォーク型サブエージェント呼び出しを表すクエリソース識別子。
 *
 * メッセージを走査するフォールバック（`isInForkChild()`）と異なり、このメタデータのタグは
 * 会話メッセージの中ではなくクエリオプション／呼び出しコンテキスト上にあるため、
 * 自動圧縮（auto-compact、会話履歴の要約・削減）の後でも失われない。
 *
 * 同等の判定: `context.options.querySource === 'agent:builtin:fork'`
 */
export const FORK_QUERY_SOURCE = 'agent:builtin:fork';

// ---------------------------------------------------------------------------
// Schema override — useExactTools for prompt cache sharing
// スキーマの上書き — プロンプトキャッシュ共有のために親と完全に同じツール定義を使う
// ---------------------------------------------------------------------------

// 【補足】親が実際にモデルへ送ったツールスキーマ（parentToolSchemas）があれば、それを固定値として返す
// ToolRegistry（schemaOverride 付き。getSchema() がこの一覧をそのまま返し MCP 注入もしない）を新しく作る。
// 無ければ childRegistry をそのまま返す（undefined の場合もある）。これにより、記憶抽出などの
// バックグラウンドフォークでもツール定義が親と一致し、プロンプトキャッシュが効く。
// 呼び出し元: src/services/autoMemoryExtractionService.ts、src/core/side-question.ts など。

export function wrapWithParentToolSchemas(
  parentToolSchemas: readonly ModelStreamTool[] | undefined,
  config: Config,
  childRegistry?: ToolRegistry,
): ToolRegistry | undefined {
  if (parentToolSchemas === undefined) {
    return childRegistry;
  }
  return new ToolRegistry(config, false, {
    schemaOverride: [...parentToolSchemas],
  });
}

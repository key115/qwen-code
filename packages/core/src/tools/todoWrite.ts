/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { FunctionDeclaration } from '@google/genai';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';

import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { detectTodoChanges, HookPhase, type TodoItem } from '../hooks/types.js';
import { escapeSystemReminderTags } from '../utils/xml.js';
import { promptIdContext } from '../utils/promptIdContext.js';
export type { TodoItem } from '../hooks/types.js';

// 【補足】このファイルの役割: モデルがユーザーに見える ToDo リスト（作業計画）を作成・更新する
// `todo_write` ツール。packages/core/src/config/config.ts で登録される。主な処理:
//   - ToDo は <ランタイムディレクトリ>/todos/<sessionId>.json にセッション単位で保存
//   - validateTodos() で ID の一意性・依存関係（blockedBy）の存在と循環をチェック
//     （packages/cli/src/serve/hosted-todo-session.ts など CLI のサーバー側からも再利用される）
//   - 変更内容に応じて TodoCreated / TodoCompleted フック（hooks）を「検証フェーズ → 書き込み → 書き込み後フェーズ」の順で発火
//   - 未完了の ToDo を <system-reminder> として次のプロンプトに差し込み、モデルが作業途中で止まらないようにする
//   - planId とセッションワークフロー（承認済みプラン）の対応関係を管理する
// ToolResult の llmContent（モデル向けテキスト）と returnDisplay（UI 向け構造化データ）を分けて返す。

const debugLogger = createDebugLogger('TODO_WRITE');
// 【補足】リマインダーに埋め込む未完了 ToDo テキストの最大文字数（プロンプトの肥大化を防ぐ）。
const MAX_ACTIVE_TODO_CONTEXT_CHARS = 800;

// 【補足】modified_by_user / modified_content は、ユーザーが確認時に外部エディターで内容を書き換えた場合に
// 使われる（その場合は modified_content の JSON を優先して採用する）。
export interface TodoWriteParams {
  todos: TodoItem[];
  modified_by_user?: boolean;
  modified_content?: string;
}

// 【補足】LLM に渡す関数宣言（function declaration）。parametersJsonSchema が引数の JSON Schema で、
// 各 ToDo は content（内容）・status（状態）・id（必須）と、任意の blockedBy（先に完了すべき ToDo の ID）を持つ。
const todoWriteToolSchemaData: FunctionDeclaration = {
  name: 'todo_write',
  description:
    'Creates and manages a concise, user-visible task list for complex or multi-step work.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: {
              type: 'string',
              minLength: 1,
            },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed'],
            },
            id: {
              type: 'string',
              maxLength: 500,
            },
            blockedBy: {
              type: 'array',
              items: { type: 'string', maxLength: 500 },
              uniqueItems: true,
              description:
                'Todo IDs that must be completed before this item. Active-plan updates preserve omitted dependencies for existing IDs; use [] to remove them.',
            },
          },
          required: ['content', 'status', 'id'],
          additionalProperties: false,
        },
        description: 'The updated todo list',
      },
    },
    required: ['todos'],
    $schema: 'http://json-schema.org/draft-07/schema#',
  },
};

// 【補足】モデル向けのツール説明（いつ使うか・計画の立て方）。プロンプト文字列なので変更しない。
const todoWriteToolDescription = `
Use this tool to create and manage a user-visible task list when explicit progress tracking improves clarity.

## When to Use This Tool
Use this tool for work that is complex, ambiguous, or multi-phase; has multiple independent outcomes or important dependencies; benefits from checkpoints; or when the user explicitly asks for a todo list.

Do not use it for simple or single-step work, purely conversational or informational requests, or tasks that can be answered or completed directly unless the user explicitly requests a todo list.

## Planning with Todos

Keep the list short and outcome-oriented. Use a small number of meaningful, logically ordered, verifiable steps. Do not create a separate todo for every error, file, command, or minor edit.

Use blockedBy only when the work has real dependencies. Reference Todo IDs from the same list and keep independent work unblocked.

Keep at most one task in_progress. When a plan exists, keep its statuses current, mark finished work completed, revise the plan when the scope or approach changes, and remove items that are no longer relevant. Do not mark incomplete or blocked work completed.
`;

const TODO_SUBDIR = 'todos';

function getTodoFilePath(sessionId?: string): string {
  const todoDir = path.join(Storage.getRuntimeBaseDir(), TODO_SUBDIR);

  // Use sessionId if provided, otherwise fall back to 'default'
  // sessionId があればそれを使い、無ければ 'default' にフォールバックする
  const filename = `${sessionId || 'default'}.json`;
  return path.join(todoDir, filename);
}

// 【補足】ファイルに保存される計画の状態。planId は「ひとまとまりの計画」の識別子で、
// 新しい計画が始まると randomUUID() で振り直される。
interface TodoPlanState {
  planId?: string;
  todos: TodoItem[];
}

// 【補足】ToDo ファイルを読み込む。ファイルが無い（ENOENT）場合は空の計画を返し、それ以外のエラーは再スローする。
// 形式が崩れていても落ちないよう、planId は文字列のときだけ、todos は配列のときだけ採用する。
async function readTodoPlanFromFile(
  sessionId?: string,
): Promise<TodoPlanState> {
  try {
    const todoFilePath = getTodoFilePath(sessionId);
    const content = await fs.readFile(todoFilePath, 'utf-8');
    const data = JSON.parse(content) as Record<string, unknown>;
    return {
      ...(typeof data['planId'] === 'string' ? { planId: data['planId'] } : {}),
      todos: Array.isArray(data['todos']) ? (data['todos'] as TodoItem[]) : [],
    };
  } catch (err) {
    const error = err as Error & { code?: string };
    if (!(error instanceof Error) || error.code !== 'ENOENT') {
      throw err;
    }
    return { todos: [] };
  }
}

/**
 * Writes todos to the file system
 *
 * 日本語
 * ToDo をファイルシステムへ書き込む。
 * 【補足】atomicWriteFile（一時ファイルに書いてからリネーム）を使い、書き込み途中でクラッシュしても
 * 壊れたファイルが残らないようにしている。`...(planId ? { planId } : {})` は planId があるときだけ
 * プロパティを追加するスプレッド構文の定番パターン。
 */
async function writeTodosToFile(
  todos: TodoItem[],
  planId: string | undefined,
  sessionId?: string,
): Promise<void> {
  const todoFilePath = getTodoFilePath(sessionId);
  const todoDir = path.dirname(todoFilePath);

  await fs.mkdir(todoDir, { recursive: true });

  const data = {
    ...(planId ? { planId } : {}),
    todos,
    sessionId: sessionId || 'default',
  };

  await atomicWriteFile(todoFilePath, JSON.stringify(data, null, 2), {
    encoding: 'utf-8',
  });
}

const TODO_DEPENDENCY_CYCLE_ERROR =
  'Todo dependencies must not contain a cycle.';

// 【補足】ToDo 配列を検証し、問題があればエラーメッセージ、なければ null を返す。チェック内容:
//  1. 各要素の形（id: 1〜500 文字、content: 空でない、status: 3 値のいずれか、blockedBy: 空でない ID の配列）
//  2. ID の一意性
//  3. blockedBy の重複・自己参照・存在しない ID への参照
//  4. 依存関係の循環 — カーンのアルゴリズム（Kahn's algorithm、トポロジカルソート）で、依存数 0 の ToDo から
//     順に処理し、全件を処理できなければ循環があると判定する
// TodoWriteTool.validateToolParams() と execute()、および CLI の serve 系（hosted-todo-session.ts 等）から呼ばれる。
export function validateTodos(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return 'Parameter "todos" must be an array.';
  }

  const todos = value as TodoItem[];
  for (const todo of todos) {
    if (!todo || typeof todo !== 'object') {
      return 'Each todo must be an object.';
    }
    if (
      !todo.id ||
      typeof todo.id !== 'string' ||
      todo.id.trim() === '' ||
      todo.id.length > 500
    ) {
      return 'Each todo must have a non-empty "id" string of at most 500 characters.';
    }
    if (
      !todo.content ||
      typeof todo.content !== 'string' ||
      todo.content.trim() === ''
    ) {
      return 'Each todo must have a non-empty "content" string.';
    }
    if (!['pending', 'in_progress', 'completed'].includes(todo.status)) {
      return 'Each todo must have a valid "status" (pending, in_progress, completed).';
    }
    if (
      todo.blockedBy !== undefined &&
      (!Array.isArray(todo.blockedBy) ||
        todo.blockedBy.some(
          (dependency) =>
            typeof dependency !== 'string' ||
            dependency.trim() === '' ||
            dependency.length > 500,
        ))
    ) {
      return 'Each todo "blockedBy" value must be an array of non-empty Todo IDs of at most 500 characters.';
    }
  }

  const ids = todos.map((todo) => todo.id);
  const uniqueIds = new Set(ids);
  if (ids.length !== uniqueIds.size) {
    return 'Todo IDs must be unique within the array.';
  }

  for (const todo of todos) {
    const dependencies = todo.blockedBy ?? [];
    if (new Set(dependencies).size !== dependencies.length) {
      return `Todo "${todo.id}" must not contain duplicate blockedBy references.`;
    }
    if (dependencies.includes(todo.id)) {
      return `Todo "${todo.id}" must not depend on itself.`;
    }
    const missing = dependencies.find(
      (dependency) => !uniqueIds.has(dependency),
    );
    if (missing) {
      return `Todo "${todo.id}" references unknown dependency "${missing}".`;
    }
  }

  const remainingDependencies = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const todo of todos) {
    remainingDependencies.set(todo.id, todo.blockedBy?.length ?? 0);
    for (const dependency of todo.blockedBy ?? []) {
      const children = dependents.get(dependency) ?? [];
      children.push(todo.id);
      dependents.set(dependency, children);
    }
  }
  const queue = todos
    .filter((todo) => remainingDependencies.get(todo.id) === 0)
    .map((todo) => todo.id);
  for (let index = 0; index < queue.length; index++) {
    for (const dependent of dependents.get(queue[index]) ?? []) {
      const remaining = (remainingDependencies.get(dependent) ?? 1) - 1;
      remainingDependencies.set(dependent, remaining);
      if (remaining === 0) queue.push(dependent);
    }
  }
  if (queue.length !== todos.length) {
    return TODO_DEPENDENCY_CYCLE_ERROR;
  }

  return null;
}

// 【補足】モデルが今回の呼び出しで blockedBy を省略した ToDo について、前回保存した計画の blockedBy を引き継ぐ。
// モデルが状態だけ更新するときに毎回依存関係を書き直さなくても、依存が消えないようにするため。
// execute() と packages/cli/src/serve/hosted-todo-session.ts から呼ばれる。
export function preserveTodoDependencies(
  todos: TodoItem[],
  oldTodos: TodoItem[],
): TodoItem[] {
  const oldTodosMap = new Map(oldTodos.map((todo) => [todo.id, todo]));
  // Not gated on `isSessionWorkflowEnabled()` on purpose, and neither is
  // the `blockedBy` schema description: dependencies are plan data-model
  // semantics, not presentation. Gating them on a visualization switch
  // would make the same `todo_write` call store a different plan
  // depending on whether anyone is looking at the graph.
  //
  // 日本語
  // 意図的に `isSessionWorkflowEnabled()` で切り替えていない（`blockedBy` のスキーマ説明も同様）。
  // 依存関係は計画のデータモデルとしての意味を持つもので、表示の問題ではない。可視化用のスイッチで
  // 切り替えると、同じ `todo_write` 呼び出しでも、誰かがグラフを見ているかどうかで保存される計画が変わってしまう。
  const hasActivePlan = oldTodos.some((todo) => todo.status !== 'completed');
  // Preservation only fires when the previous plan still has an
  // unfinished item and the same id carried a non-empty `blockedBy`
  // that this call omits; `[]` is not nullish, so it still clears.
  //
  // 日本語
  // 引き継ぎ（保持）が行われるのは、前の計画にまだ未完了の項目があり、かつ同じ ID が空でない `blockedBy` を
  // 持っていたのに今回の呼び出しでそれが省略された場合だけ。`[]` は nullish ではないので、明示的に空にすれば解除される。
  // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子（`||` と違い空配列や 0 は「値あり」とみなす）。
  let preservedAnyBlockedBy = false;
  let candidateTodos = todos.map((todo) => {
    // Preserved edges may only reference ids that survive this update:
    // dropping a dependency target is a valid plan-shrinking edit, and
    // re-injecting the stale edge would make validateTodos reject the
    // entire call with 'references unknown dependency' mid-execute.
    //
    // 日本語
    // 引き継ぐエッジは、今回の更新後も残る ID だけを参照してよい。依存先を削除するのは計画を縮小する正当な編集であり、
    // 古いエッジを再注入すると、validateTodos が execute の途中で 'references unknown dependency' として
    // 呼び出し全体を拒否してしまう。
    const blockedBy =
      todo.blockedBy ??
      (hasActivePlan
        ? oldTodosMap
            .get(todo.id)
            ?.blockedBy?.filter((dependency) =>
              todos.some((incoming) => incoming.id === dependency),
            )
        : undefined);
    if (blockedBy === undefined) return todo;
    if (todo.blockedBy === undefined) preservedAnyBlockedBy = true;
    return { ...todo, blockedBy };
  });
  if (preservedAnyBlockedBy) {
    const preservedValidationError = validateTodos(candidateTodos);
    if (preservedValidationError === TODO_DEPENDENCY_CYCLE_ERROR) {
      // A preserved edge that survives the update can close a cycle
      // with incoming explicit edges when the model reorders or
      // reverses a dependency chain (flipping chain a<-b<-c re-injects
      // c.blockedBy=['b'], producing b<->c). The incoming list itself
      // passed validateToolParams before execute, so fall back to the
      // edges the caller actually sent instead of failing the entire
      // call mid-execute on an edge it never sent.
      //
      // 日本語
      // モデルが依存の連鎖を並べ替えたり逆転させたりすると、更新後も残る引き継ぎエッジが、新たに送られた
      // 明示的なエッジと循環を作ることがある（連鎖 a<-b<-c を反転すると c.blockedBy=['b'] が再注入され、
      // b<->c になる）。送られてきたリスト自体は execute 前に validateToolParams を通過しているので、
      // 送られてもいないエッジのせいで execute 途中に呼び出し全体を失敗させるのではなく、
      // 呼び出し側が実際に送ったエッジにフォールバックする。
      candidateTodos = todos;
    }
  }
  return candidateTodos;
}

// 【補足】フックが操作をブロックしたときの結果を作る。モデルには <system-reminder> 付きで理由を伝え、
// UI には短いメッセージだけを表示する。
function createBlockedTodoResult(
  message: string,
  systemMessage: string,
): ToolResult {
  return {
    llmContent: `${message}

<system-reminder>
${systemMessage}
</system-reminder>`,
    returnDisplay: message,
  };
}

class TodoWriteToolInvocation extends BaseToolInvocation<
  TodoWriteParams,
  ToolResult
> {
  private operationType: 'create' | 'update';

  constructor(
    private readonly config: Config,
    params: TodoWriteParams,
    operationType: 'create' | 'update' = 'update',
  ) {
    super(params);
    this.operationType = operationType;
  }

  // 【補足】未完了の ToDo を「アクティブな ToDo リマインダー」として Config に登録する。
  // promptIdContext（AsyncLocalStorage）から現在のプロンプト ID を取り出し、そのプロンプト（ユーザーの 1 回の依頼）に
  // 紐づけて保存する。未完了が 0 件なら undefined を設定してリマインダーを消す。
  // escapeSystemReminderTags() で ToDo 本文中の <system-reminder> タグを無害化し、プロンプトインジェクションを防ぐ。
  // recordWriter=true のときは「このプロンプトで計画を書いた」ことも記録する（実際に書き込んだ場合のみ）。
  private refreshActiveTodoReminder(
    todos: TodoItem[],
    recordWriter = false,
  ): void {
    const promptId = promptIdContext.getStore();
    if (!promptId) return;

    const unfinishedTodos = todos.filter((todo) => todo.status !== 'completed');
    const serializedTodos = escapeSystemReminderTags(
      unfinishedTodos
        .map((todo) => `- [${todo.status}] ${todo.content}`)
        .join('\n'),
    );
    const todoContext = serializedTodos.slice(0, MAX_ACTIVE_TODO_CONTEXT_CHARS);

    this.config.setActiveTodoReminder(
      promptId,
      unfinishedTodos.length > 0
        ? `<system-reminder>\nThe current task still has unfinished todo items:\n${todoContext}${serializedTodos.length > todoContext.length ? '\n[truncated]' : ''}\nKeep the todo list current and continue the task. Do not treat a successful intermediate tool call as task completion.\n</system-reminder>`
        : undefined,
    );

    if (recordWriter && unfinishedTodos.length > 0) {
      this.config.recordActiveTodoPlanWriter?.(promptId);
    }
  }

  getDescription(): string {
    return this.operationType === 'create' ? 'Create todos' : 'Update todos';
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const { todos, modified_by_user, modified_content } = this.params;
    const sessionId = this.config.getSessionId();

    try {
      // 1. Read current todos (for change detection)
      // 1. 現在の ToDo を読み込む（変更検出のため）
      const previousPlan = await readTodoPlanFromFile(sessionId);
      const oldTodos = previousPlan.todos;
      const oldTodosMap = new Map(oldTodos.map((todo) => [todo.id, todo]));
      let candidateTodos: unknown;

      if (modified_by_user && modified_content !== undefined) {
        // User modified the content in external editor, parse it directly
        // ユーザーが外部エディターで内容を変更した場合は、それを直接パースする
        const data = JSON.parse(modified_content) as Record<string, unknown>;
        candidateTodos = data['todos'];
      } else {
        candidateTodos = preserveTodoDependencies(todos, oldTodos);
      }

      const validationError = validateTodos(candidateTodos);
      if (validationError) throw new Error(validationError);
      const finalTodos = candidateTodos as TodoItem[];
      const boundWorkflowRevision =
        this.config.getSessionWorkflowPlanRevision?.();
      // Approved/pending status is stamped on the session-global revision by
      // the approved exit_plan_mode transition
      // (Config.approveSessionWorkflowPlanRevision), not derived from this
      // config's approval mode: per-agent Config wrappers carry their OWN
      // approvalMode (e.g. an `approvalMode: plan` subagent frontmatter)
      // while the revision is session-global, so a mode-based heuristic would
      // misread an already-approved revision as a pending draft inside such
      // a wrapper and unconstrain its membership here. An unstamped revision
      // is still a pending draft: refining membership before approval is
      // ordinary drafting, not divergence.
      //
      // 日本語
      // 承認済み / 保留中の状態は、承認された exit_plan_mode の遷移
      // （Config.approveSessionWorkflowPlanRevision）によってセッション全体のリビジョンに刻印されるもので、
      // この Config の承認モードから導くものではない。エージェントごとの Config ラッパーは独自の approvalMode を
      // 持つ（例: サブエージェントの frontmatter の `approvalMode: plan`）一方、リビジョンはセッション全体で共有される。
      // そのためモードに基づく推測では、そうしたラッパー内で既に承認済みのリビジョンを保留中の下書きと誤認し、
      // ここでのメンバー（ToDo ID の集合）の制約を外してしまう。刻印されていないリビジョンは保留中の下書きのまま:
      // 承認前にメンバーを調整するのは通常の下書き作業であり、逸脱ではない。
      // 【補足】matchesApprovedTodoIds は「承認済みプランの ToDo ID 集合と、今回の ToDo ID 集合が一致するか」。
      // 一致しなければ承認済みプランから外れた（新しい計画になった）とみなす。
      const approvedWorkflowRevision = boundWorkflowRevision?.approved
        ? boundWorkflowRevision
        : undefined;
      const matchesApprovedTodoIds =
        !approvedWorkflowRevision ||
        (finalTodos.length === approvedWorkflowRevision.todoIds.length &&
          finalTodos.every((todo) =>
            approvedWorkflowRevision.todoIds.includes(todo.id),
          ));

      // 【補足】内容が完全に同じ（深い比較で等価）なら、書き込みもフック発火もせずに「変更なし」を返す。
      // ただしリマインダーは最新化しておく。
      if (isDeepStrictEqual(oldTodos, finalTodos)) {
        debugLogger.debug(
          '[TodoWriteTool] No-op: todos unchanged, skipping write/hooks',
        );

        this.refreshActiveTodoReminder(finalTodos);

        const todoResultDisplay = {
          type: 'todo_list' as const,
          ...(previousPlan.planId ? { planId: previousPlan.planId } : {}),
          todos: finalTodos,
          changes: { created: [], completed: [] },
          ...(this.config.isSessionWorkflowTodoContextActive?.() === true
            ? { sessionWorkflow: true }
            : {}),
          unchanged: true,
        };

        return {
          llmContent: `Todo list is already up to date. No changes were needed.

<system-reminder>
Your todo list was not modified because it is already current. Continue with your existing tasks.
</system-reminder>`,
          returnDisplay: todoResultDisplay,
        };
      }

      // 2. Detect changes
      // 2. 変更を検出する
      // 【補足】changes.created = 新規追加された ToDo、changes.completed = 今回 completed になった ToDo。
      const changes = detectTodoChanges(oldTodos, finalTodos);

      // 3. VALIDATION PHASE: Execute all hooks with Validation phase
      // Hooks should only check and return block/approve decisions, no side effects
      //
      // 日本語
      // 3. 検証フェーズ: すべてのフックを Validation フェーズで実行する
      // フックはチェックしてブロック / 承認の判断を返すだけで、副作用を持つべきではない
      // 【補足】検証フェーズのフックは Promise.all で並列に発火する（副作用がない前提なので順序は問わない）。
      // どれか 1 つでも decision === 'block' を返したら、ファイルを書き換えずに中断する。
      const hookSystem = this.config.getHookSystem();

      // Validate TodoCreated hooks
      // TodoCreated フックで検証する
      if (hookSystem && changes.created.length > 0) {
        const createdResults = await Promise.all(
          changes.created.map((todo) =>
            hookSystem.fireTodoCreatedEvent(
              todo.id,
              todo.content,
              todo.status,
              finalTodos,
              HookPhase.Validation,
              _signal,
            ),
          ),
        );

        const blockedCreatedResult = createdResults.find(
          (result) => result.finalOutput?.decision === 'block',
        );
        if (blockedCreatedResult?.finalOutput) {
          const reason =
            blockedCreatedResult.finalOutput.reason ||
            'Hook blocked todo creation';
          return createBlockedTodoResult(
            `Todo creation blocked: ${reason}`,
            `Todo list was not modified because a TodoCreated hook blocked the operation: ${reason}`,
          );
        }
      }

      // Validate TodoCompleted hooks
      // TodoCompleted フックで検証する
      if (hookSystem && changes.completed.length > 0) {
        const completedResults = await Promise.all(
          changes.completed.map((todo) => {
            const oldTodo = oldTodosMap.get(todo.id);
            const previousStatus = oldTodo?.status ?? 'pending';

            return hookSystem.fireTodoCompletedEvent(
              todo.id,
              todo.content,
              previousStatus as 'pending' | 'in_progress',
              finalTodos,
              HookPhase.Validation,
              _signal,
            );
          }),
        );

        const blockedCompletedResult = completedResults.find(
          (result) => result.finalOutput?.decision === 'block',
        );
        if (blockedCompletedResult?.finalOutput) {
          const reason =
            blockedCompletedResult.finalOutput.reason ||
            'Hook blocked todo completion';
          return createBlockedTodoResult(
            `Todo completion blocked: ${reason}`,
            `Todo list was not modified because a TodoCompleted hook blocked the operation: ${reason}`,
          );
        }
      }

      // 【補足】新しい計画の開始とみなす条件（ToDo が 1 件以上あることが前提）:
      //  - 以前の ToDo が空だった
      //  - 以前の ToDo がすべて完了済みで、内容が変わった
      //  - 承認済みワークフローのプランと同じ planId なのに、ToDo ID の集合が承認時と一致しない
      // 新しい計画なら（または planId がまだ無ければ）新しい UUID を振り、そうでなければ既存の planId を引き継ぐ。
      // ToDo が空になったら planId は書き込まない。
      const startsNewPlan =
        finalTodos.length > 0 &&
        (oldTodos.length === 0 ||
          (oldTodos.every((todo) => todo.status === 'completed') &&
            !isDeepStrictEqual(finalTodos, oldTodos)) ||
          (previousPlan.planId === approvedWorkflowRevision?.planId &&
            !matchesApprovedTodoIds));
      const activePlanId =
        finalTodos.length === 0
          ? undefined
          : startsNewPlan || !previousPlan.planId
            ? randomUUID()
            : previousPlan.planId;
      const resultPlanId = activePlanId ?? previousPlan.planId;

      // 4. Write new todos AFTER all validation passes
      // 4. すべての検証を通過した「後で」新しい ToDo を書き込む
      // 【補足】承認済みワークフローから外れた場合は、セッションのワークフロー・プランのリビジョンを破棄する。
      await writeTodosToFile(finalTodos, activePlanId, sessionId);
      const continuesApprovedWorkflow =
        !approvedWorkflowRevision ||
        (resultPlanId === approvedWorkflowRevision.planId &&
          matchesApprovedTodoIds);
      if (!continuesApprovedWorkflow) {
        this.config.clearSessionWorkflowPlanRevision?.();
      }
      this.refreshActiveTodoReminder(finalTodos, true);

      // 5. POST-WRITE PHASE: Execute hooks for side effects (logging, HTTP sync, etc.)
      // These hooks can now safely perform side effects knowing data is persisted
      // We don't check for blocking here since validation already passed.
      //
      // Dispatch sequentially in list order (NOT Promise.all). A single
      // todo_write call can change several items' statuses at once (the model is
      // encouraged to batch status updates that complete together), and these
      // post-write hooks run real side effects — logging, external HTTP sync,
      // stateful read-modify-write. Firing them concurrently for sibling items
      // could interleave a shared stateful/external-sync hook, lose an update,
      // or publish completions out of order. Serial, in-order dispatch keeps
      // the observable side effects deterministic.
      //
      // 日本語
      // 5. 書き込み後フェーズ: 副作用（ログ記録、HTTP 同期など）のためのフックを実行する
      // データは永続化済みなので、これらのフックは安全に副作用を実行できる
      // 検証は既に通過しているので、ここではブロックの判定はしない。
      //
      // リストの順に逐次（sequential）で発火する（Promise.all ではない）。1 回の todo_write 呼び出しで
      // 複数項目の状態が一度に変わることがあり（同時に完了した状態更新はまとめて送るようモデルに推奨している）、
      // これらの書き込み後フックは実際の副作用 — ログ記録、外部 HTTP 同期、状態を持つ読み取り-変更-書き込み —
      // を実行する。兄弟項目のフックを並行に発火すると、状態を共有する / 外部同期するフックの処理が入り混じったり、
      // 更新が失われたり、完了の通知順が乱れたりしうる。逐次・順序どおりの発火により、観測される副作用を決定的に保つ。
      // 【補足】書き込み後フックが失敗しても ToDo 自体は保存済みなので、エラーは postWriteError に保持して
      // ログを出すだけにし、モデルには「書き込みは成功した」旨のリマインダーを付けて返す。
      let postWriteError: Error | undefined;
      try {
        if (hookSystem && changes.created.length > 0) {
          for (const todo of changes.created) {
            await hookSystem.fireTodoCreatedEvent(
              todo.id,
              todo.content,
              todo.status,
              finalTodos,
              HookPhase.PostWrite,
              _signal,
            );
          }
        }

        if (hookSystem && changes.completed.length > 0) {
          for (const todo of changes.completed) {
            const oldTodo = oldTodosMap.get(todo.id);
            const previousStatus = oldTodo?.status ?? 'pending';

            await hookSystem.fireTodoCompletedEvent(
              todo.id,
              todo.content,
              previousStatus as 'pending' | 'in_progress',
              finalTodos,
              HookPhase.PostWrite,
              _signal,
            );
          }
        }
      } catch (error) {
        postWriteError =
          error instanceof Error ? error : new Error(String(error));
        debugLogger.error(
          `[TodoWriteTool] Post-write hooks failed after todos were persisted: ${postWriteError.message}`,
        );
      }

      // 6. Create structured display object for rich UI rendering
      // 6. リッチな UI 描画用の構造化表示オブジェクトを作成する
      // 【補足】`type: 'todo_list' as const` により type の型が string ではなくリテラル型 'todo_list' になり、
      // UI 側の判別可能ユニオン（discriminated union）で正しく分岐できる。
      const workflowContextActive =
        continuesApprovedWorkflow &&
        this.config.isSessionWorkflowTodoContextActive?.() === true;
      const todoResultDisplay = {
        type: 'todo_list' as const,
        ...(resultPlanId ? { planId: resultPlanId } : {}),
        ...(workflowContextActive ? { sessionWorkflow: true } : {}),
        todos: finalTodos,
        changes,
      };

      // Create plain string format with system reminder
      // システムリマインダー付きのプレーン文字列形式（モデル向け）を作成する
      const todosJson = JSON.stringify(finalTodos);
      let llmContent: string;
      const postWriteReminder = postWriteError
        ? `

<system-reminder>
Todos were persisted successfully, but post-write hooks failed with error: ${postWriteError.message}. Do not tell the user the write failed; only handle any follow-up hook issues if needed.
</system-reminder>`
        : '';

      if (finalTodos.length === 0) {
        // Special message for empty todos
        // ToDo が空の場合の特別なメッセージ
        llmContent = `Todo list has been cleared.

<system-reminder>
Your todo list is now empty. DO NOT mention this explicitly to the user. You have no pending tasks in your todo list.
</system-reminder>${postWriteReminder}`;
      } else {
        // Normal message for todos with items
        // 項目がある場合の通常メッセージ
        llmContent = `Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable

<system-reminder>
Your todo list has changed. DO NOT mention this explicitly to the user. Here are the latest contents of your todo list:

${todosJson}. Continue on with the tasks at hand if applicable.
</system-reminder>${postWriteReminder}`;
      }

      return {
        llmContent,
        returnDisplay: todoResultDisplay,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[TodoWriteTool] Error executing todo_write: ${errorMessage}`,
      );

      // Create plain string format for error with system reminder
      // エラー用に、システムリマインダー付きのプレーン文字列形式を作成する
      // 【補足】ここでは ToolResult の error フィールドを設定せず、テキストでモデルに失敗を伝えている。
      const errorLlmContent = `Failed to modify todos. An error occurred during the operation.

<system-reminder>
Todo list modification failed with error: ${errorMessage}. You may need to retry or handle this error appropriately.
</system-reminder>`;

      return {
        llmContent: errorLlmContent,
        returnDisplay: `Error writing todos: ${errorMessage}`,
      };
    }
  }
}

/**
 * Utility function to read todos for a specific session (useful for session recovery)
 *
 * 日本語
 * 特定のセッションの ToDo を読み込むユーティリティ関数（セッションの復元に便利）。
 */
export async function readTodosForSession(
  sessionId?: string,
): Promise<TodoItem[]> {
  return (await readTodoPlanFromFile(sessionId)).todos;
}

/**
 * Utility function to list all todo files in the todos directory
 *
 * 日本語
 * todos ディレクトリ内のすべての ToDo ファイルを一覧するユーティリティ関数。
 * 【補足】拡張子 .json を除いたファイル名（＝セッション ID）の配列を返す。ディレクトリが無ければ空配列。
 */
export async function listTodoSessions(): Promise<string[]> {
  try {
    const todoDir = path.join(Storage.getRuntimeBaseDir(), TODO_SUBDIR);
    const files = await fs.readdir(todoDir);
    return files
      .filter((file: string) => file.endsWith('.json'))
      .map((file: string) => file.replace('.json', ''));
  } catch (err) {
    const error = err as Error & { code?: string };
    if (!(error instanceof Error) || error.code !== 'ENOENT') {
      throw err;
    }
    return [];
  }
}

export class TodoWriteTool extends BaseDeclarativeTool<
  TodoWriteParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.TODO_WRITE;

  constructor(private readonly config: Config) {
    super(
      TodoWriteTool.Name,
      ToolDisplayNames.TODO_WRITE,
      todoWriteToolDescription,
      Kind.Think,
      todoWriteToolSchemaData.parametersJsonSchema as Record<string, unknown>,
    );
  }

  override validateToolParams(params: TodoWriteParams): string | null {
    return validateTodos(params.todos);
  }

  protected createInvocation(params: TodoWriteParams) {
    // Determine if this is a create or update operation by checking if todos file exists
    // ToDo ファイルが存在するかで、作成（create）か更新（update）かを判定する
    // 【補足】createInvocation は同期メソッドなので、ここでは同期版の fs.existsSync を使っている。
    // 判定結果は getDescription() の表示（Create todos / Update todos）にのみ使われる。
    const sessionId = this.config.getSessionId();
    const todoFilePath = getTodoFilePath(sessionId);
    const operationType = fsSync.existsSync(todoFilePath) ? 'update' : 'create';

    return new TodoWriteToolInvocation(this.config, params, operationType);
  }
}

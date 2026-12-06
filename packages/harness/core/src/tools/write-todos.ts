/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  getSchemaProperties,
  Kind,
  type ToolInvocation,
  type Todo,
  type TodoWriteResult,
  type ToolResult,
} from './tools.js';
import { WRITE_TODOS_TOOL_NAME } from './tool-names.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import { getTodoWriteDescription } from './tool-use-display.js';
import { coerceContainerArgsToSchema } from '../utils/coerceArgs.js';
import { runLogger } from '../utils/runLogger.js';
import { SchemaValidator } from '../utils/schemaValidator.js';

// 【補足】このファイルの役割: LLM が作業計画（ToDo リスト）を書き込むための組み込みツール「TodoWrite」の実装。
// LLM は複数ステップの作業時にこのツールを呼び、リスト全体を毎回丸ごと送ってくる（差分ではなく全置換）。
// config/config.ts でツールレジストリに登録される。結果の todos は returnDisplay として UI に表示され、
// llmContent は次のターンで LLM に返される。
// 構成:
// - sanitizeTodos: LLM が送ってきた引数の揺れ（content という別名、未知のキー）を正規化する
// - humanizeTodoWriteError: スキーマ検証エラーを、LLM が自己修正しやすい具体的なメッセージに言い換える
// - WriteTodosTool（ツール定義・引数検証）/ WriteTodosToolInvocation（1 回分の実行）
// 【補足】ツールは「宣言（DeclarativeTool）」と「呼び出し（ToolInvocation）」の 2 クラス構成。
// 前者はスキーマと検証を持つ長寿命オブジェクト、後者は検証済み引数ごとに作られる実行単位。

// 【補足】ToDo の状態として許される値。`as const` を付けると string[] ではなく
// 'pending' | 'in_progress' | ... の読み取り専用タプル型になり、includes 判定などで型が絞られる。
const TODO_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'cancelled',
  'blocked',
] as const;
const TODO_STATUS_LIST = TODO_STATUSES.join(', ');
const TODO_EXAMPLE =
  '{ "todos": [{ "description": "fix bug", "status": "in_progress" }] }';
const ALLOWED_TODO_KEYS = new Set(['description', 'status']);

// 【補足】sanitizeTodos の結果。cleaned は正規化後の配列、droppedKeys は捨てた未知キー、
// aliasUsed は別名変換（content -> description）を行った記録。ログとエラーメッセージに使う。
interface SanitizeOutcome {
  cleaned: unknown[];
  droppedKeys: string[];
  aliasUsed: string[];
}

// 【補足】LLM（特に他社モデル）が送りがちな形の揺れを吸収する前処理。
// 1. 配列でなければ何もしない（後段のスキーマ検証でエラーにさせる）。
// 2. 各要素がオブジェクトでなければそのまま残す（同じく後段で検証エラー）。
// 3. description が無く content（別名）が文字列なら、description として採用する。
// 4. description / status 以外のキー（id, priority 等）は捨てて droppedKeys に記録する。
// これをしないと、スキーマの additionalProperties 違反で毎回ツール呼び出しが失敗し、LLM が同じ失敗を繰り返す。
function sanitizeTodos(rawTodos: unknown): SanitizeOutcome {
  if (!Array.isArray(rawTodos)) {
    return { cleaned: [], droppedKeys: [], aliasUsed: [] };
  }

  const dropped = new Set<string>();
  const aliases = new Set<string>();
  const cleaned = rawTodos.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return item;
    }

    const src = item as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const rawDescription = src['description'];
    const rawContent = src['content'];
    const hasDescription =
      typeof rawDescription === 'string' && rawDescription.length > 0;

    if (!hasDescription && typeof rawContent === 'string') {
      out['description'] = rawContent;
      aliases.add('content->description');
    }

    for (const key of Object.keys(src)) {
      if (key === 'content' && !hasDescription) {
        continue;
      }
      if (ALLOWED_TODO_KEYS.has(key)) {
        if (out[key] === undefined) {
          out[key] = src[key];
        }
      } else {
        dropped.add(key);
      }
    }

    return out;
  });

  return {
    cleaned,
    droppedKeys: [...dropped].sort(),
    aliasUsed: [...aliases].sort(),
  };
}

// 【補足】スキーマ検証や値検証の生のエラーメッセージを、LLM が直しやすい言い回しに変換する。
// 各分岐は既知のエラー文言を部分一致で検出し、正しい形の例（TODO_EXAMPLE）を添えて返す。
// どれにも当てはまらなければ、元のメッセージに期待される形を付け足して返す。
// 【補足】これらの文字列は LLM へのツール結果としてそのまま返るため、文言自体が「プロンプト」の役割を持つ。
function humanizeTodoWriteError(args: {
  rawMessage: string;
  droppedKeys: string[];
  aliasUsed: string[];
  todosCount: number;
}): string {
  const { rawMessage, droppedKeys } = args;

  if (
    rawMessage.includes('params/todos must be array') ||
    rawMessage.includes('`todos` parameter must be an array')
  ) {
    return `TodoWrite expected \`todos\` to be an array of todo objects. Example: ${TODO_EXAMPLE}`;
  }

  if (
    rawMessage.includes('Value of params must be an object') ||
    rawMessage.includes('params must be object')
  ) {
    return `TodoWrite parameters must be an object with a \`todos\` array. Example: ${TODO_EXAMPLE}`;
  }

  // 【補足】配列の要素がオブジェクトでない場合（例: params/todos/0 must be object）。
  if (rawMessage.match(/params\/todos\/\d+ must be object/)) {
    return `Each TodoWrite item must be an object with \`description\` and \`status\`. Example: ${TODO_EXAMPLE}`;
  }

  // 【補足】トップレベルの未知パラメータか、要素内の未知フィールドかで案内を変える。
  if (rawMessage.includes('An unexpected parameter')) {
    if (/An unexpected parameter `[^`.[]+` was provided/.test(rawMessage)) {
      return `TodoWrite parameters only accept a top-level \`todos\` field. Example: ${TODO_EXAMPLE}`;
    }
    if (droppedKeys.length > 0) {
      return (
        `TodoWrite todo items only accept \`description\` and \`status\`. ` +
        `Removed unsupported field(s): ${droppedKeys.join(', ')}. ` +
        `Retry with shape: ${TODO_EXAMPLE}`
      );
    }
    return `TodoWrite parameters only accept a top-level \`todos\` field. Example: ${TODO_EXAMPLE}`;
  }

  if (rawMessage.includes("must have required property 'description'")) {
    return `Each TodoWrite item requires a non-empty \`description\` string. Example: ${TODO_EXAMPLE}`;
  }

  if (rawMessage.includes("must have required property 'status'")) {
    return `Each TodoWrite item requires \`status\` with one of: ${TODO_STATUS_LIST}. Example: ${TODO_EXAMPLE}`;
  }

  if (
    rawMessage.includes('status must be equal to one of the allowed values') ||
    rawMessage.includes('Each todo must have a valid status')
  ) {
    return `Invalid TodoWrite \`status\`. Use one of: ${TODO_STATUS_LIST}.`;
  }

  if (rawMessage.includes('Each todo must have a non-empty description string')) {
    return `Each TodoWrite item requires a non-empty \`description\` string. Example: ${TODO_EXAMPLE}`;
  }

  if (rawMessage.includes('Only one task can be "in_progress" at a time')) {
    return `${rawMessage} Set the other active tasks to pending or blocked.`;
  }

  return `${rawMessage}. Expected shape: ${TODO_EXAMPLE}`;
}

export interface WriteTodosToolParams {
  /**
   * The full list of todos. This will overwrite any existing list.
   *
   * 日本語
   * ToDo の完全なリスト。既存のリストはすべてこの内容で上書きされる。
   */
  todos: Todo[];
}

// 【補足】ツール 1 回分の実行を表すクラス。引数は WriteTodosTool 側で検証・正規化済みのものを受け取る。
// TypeScript の `extends Base<A, B>` はジェネリクス付き継承で、Java の `extends Base<A, B>` と同じ考え方。
class WriteTodosToolInvocation extends BaseToolInvocation<
  WriteTodosToolParams,
  ToolResult
> {
  constructor(
    params: WriteTodosToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  getDescription(): string {
    return getTodoWriteDescription(this.params);
  }

  // 【補足】このツールはファイル書き込みなどの副作用を持たず、受け取ったリストを整形して返すだけ。
  // ToDo の保持（状態管理）は、呼び出し側が returnDisplay / toolUseResult を見て行う【推測】。
  // _signal, _updateOutput は未使用（先頭の _ は「意図的に未使用」の慣習）。
  async execute(
    _signal: AbortSignal,
    _updateOutput?: (output: string) => void,
  ): Promise<ToolResult> {
    const rawTodos = this.params.todos ?? [];

    // When the caller marks every item completed, clear the list so the
    // reminder doesn't perpetually surface a fully-done list.
    //
    // 日本語
    // 呼び出し側がすべての項目を completed にしたらリストを空にする。
    // そうしないと、完了済みのリストがリマインダーとしていつまでも表示され続けてしまう。
    const allCompleted =
      rawTodos.length > 0 && rawTodos.every((t) => t.status === 'completed');
    const todos = allCompleted ? [] : rawTodos;
    const toolUseResult: TodoWriteResult = {
      oldTodos: [],
      newTodos: todos,
    };

    const todoListString = todos
      .map(
        (todo, index) => `${index + 1}. [${todo.status}] ${todo.description}`,
      )
      .join('\n');

    // 【補足】LLM に返すテキスト。全完了・更新・空リスト（クリア）の 3 通り。
    const llmContent = allCompleted
      ? 'All tasks completed. Todo list has been cleared.'
      : todos.length > 0
        ? `Successfully updated the todo list. The current list is now:\n${todoListString}`
        : 'Successfully cleared the todo list.';

    return {
      llmContent,
      returnDisplay: { todos },
      toolUseResult,
    };
  }
}

export class WriteTodosTool extends BaseDeclarativeTool<
  WriteTodosToolParams,
  ToolResult
> {
  static readonly Name = WRITE_TODOS_TOOL_NAME;

  constructor() {
    super(
      WriteTodosTool.Name,
      'WriteTodos',
      CORE_TOOL_SET.TodoWrite.description!,
      Kind.Other,
      CORE_TOOL_SET.TodoWrite.parametersJsonSchema,
      true, // isOutputMarkdown （出力を Markdown として表示するか）
      false, // canUpdateOutput （実行中に途中経過の出力を更新できるか）
    );
  }

  // 【補足】ツール引数の検証（LLM から呼ばれた時点で、実行前に行われる）。エラー文字列を返すと
  // ツールは実行されず、その文字列が LLM に返される。null なら検証成功。手順:
  // 1. coerceContainerArgsToSchema: 文字列化された JSON 配列などを、スキーマに合わせて実際の配列等に変換する。
  // 2. sanitizeTodos: 別名変換と未知キー除去（params.todos を直接書き換える）。
  // 3. SchemaValidator.validate: JSON スキーマで検証する。
  // 4. validateToolParamValues: スキーマで表せない値の検証（空の description、in_progress が 2 つ以上など）。
  // 2〜4 のエラーは humanizeTodoWriteError で LLM 向けの分かりやすい文に変換する。
  override validateToolParams(params: WriteTodosToolParams): string | null {
    const schema = this.schema.parametersJsonSchema;
    const schemaProps = getSchemaProperties(schema);
    const paramsRecord = params as unknown as Record<string, unknown>;
    const coercedParams = coerceContainerArgsToSchema(
      paramsRecord,
      schemaProps,
    );
    if (coercedParams && coercedParams !== paramsRecord) {
      Object.assign(params, coercedParams);
    }

    let droppedKeys: string[] = [];
    let aliasUsed: string[] = [];
    if (Array.isArray(params?.todos)) {
      const outcome = sanitizeTodos(params.todos);
      params.todos = outcome.cleaned as Todo[];
      droppedKeys = outcome.droppedKeys;
      aliasUsed = outcome.aliasUsed;
      if (droppedKeys.length || aliasUsed.length) {
        runLogger.debug(
          `TodoWrite normalized payload: dropped=[${droppedKeys.join(',')}] alias=[${aliasUsed.join(',')}]`,
        );
      }
    }

    const humanize = (rawMessage: string) =>
      humanizeTodoWriteError({
        rawMessage,
        droppedKeys,
        aliasUsed,
        todosCount: Array.isArray(params?.todos) ? params.todos.length : 0,
      });

    const errors = SchemaValidator.validate(schema, params);
    if (errors) {
      return humanize(errors);
    }

    const valueError = this.validateToolParamValues(params);
    return valueError ? humanize(valueError) : null;
  }

  // 【補足】スキーマ検証の後に行う、値の意味的な検証。
  // 「in_progress は同時に 1 件まで」は、LLM に作業を 1 つずつ進めさせるためのルール。
  protected override validateToolParamValues(
    params: WriteTodosToolParams,
  ): string | null {
    const todos = params?.todos;
    if (!params || !Array.isArray(todos)) {
      return '`todos` parameter must be an array';
    }

    for (const todo of todos) {
      if (typeof todo !== 'object' || todo === null) {
        return 'Each todo item must be an object';
      }
      if (typeof todo.description !== 'string' || !todo.description.trim()) {
        return 'Each todo must have a non-empty description string';
      }
      if (!TODO_STATUSES.includes(todo.status)) {
        return `Each todo must have a valid status (${TODO_STATUSES.join(', ')})`;
      }
    }

    const inProgressCount = todos.filter(
      (todo: Todo) => todo.status === 'in_progress',
    ).length;

    if (inProgressCount > 1) {
      return 'Invalid parameters: Only one task can be "in_progress" at a time.';
    }

    return null;
  }

  // 【補足】検証済みの引数から実行用の Invocation を生成する（基底クラス BaseDeclarativeTool から呼ばれる）。
  protected createInvocation(
    params: WriteTodosToolParams,
    _toolName?: string,
    _displayName?: string,
  ): ToolInvocation<WriteTodosToolParams, ToolResult> {
    return new WriteTodosToolInvocation(params, _toolName, _displayName);
  }
}

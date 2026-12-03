/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - モデルが自分の作業を管理するための「タスクリスト（ToDo リスト）」操作ツール 4 種
//   TaskCreate / TaskGet / TaskUpdate / TaskList を定義する。
//   ※ ここでいう「タスク」はバックグラウンドプロセスではなく、作業項目（subject/description/status）のこと。
// - 実データの保存は Config.getTaskStore()（../tasks/ 配下のタスクストア）に委譲する。
// - モデルが引数名を間違えがちなため、検証前に別名（title→subject 等）を正規化する
//   「入力補正（coerce）」処理を持つのが特徴。
// - エージェントチーム機能が有効な場合、タスクの担当者（owner）設定時に担当チームメイトへ
//   メッセージを送って起こす連携処理も持つ。
// - ツール説明文・スキーマは ./definitions/taskTools.ts、登録は ../config/config.ts で行われる。

import {
  getBusinessInfoFromContext,
  getCustomContextFromContext,
} from '../utils/sessionIdContext.js';
import type { Config } from '../config/config.js';
import {
  isInternalTask,
  type CreateTaskInput,
  type TaskListItem,
  type UpdateTaskInput,
} from '../tasks/task-list-types.js';
import {
  TASK_CREATE_DECLARATION,
  TASK_GET_DECLARATION,
  TASK_LIST_DECLARATION,
  TASK_UPDATE_DECLARATION,
} from './definitions/taskTools.js';
import {
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
} from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { isRecord } from '../utils/markdownUtils.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { ToolUseContext } from './tool-types.js';
import { getAgentContext } from '../utils/agentContext.js';
import {
  deriveSessionTeamName,
  isInProcessTeammateFeatureEnabled,
} from '../agents/teams/agent-teams-feature.js';
import {
  readAgentTeamConfig,
  sendTeamMessage,
  TEAM_LEAD_MEMBER_NAME,
} from '../agents/teams/agent-team-runtime.js';
import { signalTeammateController } from '../agents/teams/agent-team-controller.js';
import { wakeTeamMemberIfIdle } from '../agents/teams/agent-team-wakeup.js';

// 【補足】各ツールの引数型と、toolUseResult（構造化された結果。UI や SDK 利用者向け）の型。
// TaskListToolParams の `Record<string, never>` は「プロパティを一つも持たないオブジェクト」を表す。
export type TaskCreateToolParams = CreateTaskInput;
export interface TaskGetToolParams {
  taskId: string;
}
export interface TaskUpdateToolParams extends UpdateTaskInput {
  taskId: string;
}
export type TaskListToolParams = Record<string, never>;

export interface TaskCreateToolOutput {
  task: {
    id: string;
    subject: string;
  };
}

export interface TaskGetToolOutput {
  task: {
    id: string;
    subject: string;
    description: string;
    status: 'pending' | 'in_progress' | 'completed';
    blocks: string[];
    blockedBy: string[];
  } | null;
}

export interface TaskUpdateToolOutput {
  success: boolean;
  taskId: string;
  updatedFields: string[];
  error?: string;
  statusChange?: {
    from: string;
    to: string;
  };
}

export interface TaskListToolOutput {
  tasks: Array<{
    id: string;
    subject: string;
    status: 'pending' | 'in_progress' | 'completed';
    owner?: string;
    blockedBy: string[];
  }>;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.trim() !== '';
}

/** A batch payload — the caller tried to pass multiple items in one call. （一括入力: 呼び出し側が 1 回の呼び出しで複数項目を渡そうとしている） */
function looksLikeBatchInput(record: Record<string, unknown>): boolean {
  return 'tasks' in record || 'todos' in record;
}

/** Agent-tool parameters — the caller confused TaskCreate with the Agent tool. （Agent ツールの引数: 呼び出し側が TaskCreate を Agent ツールと取り違えている） */
function hasAgentToolParams(record: Record<string, unknown>): boolean {
  return 'prompt' in record || 'subagent_type' in record;
}

/** Both required TaskCreate fields are present and non-empty. （TaskCreate の必須フィールド 2 つが揃っていて、どちらも空でない） */
function hasBothRequiredFields(record: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(record['subject']) &&
    isNonEmptyString(record['description'])
  );
}

// 【補足】target オブジェクトの中身を replacement で丸ごと置き換える（参照は同じまま）。
// 検証処理に渡された params オブジェクト自体を書き換える必要があるため、新しいオブジェクトを
// 返すのではなく破壊的に更新している（呼び出し側はこの同じ参照で Invocation を作る）。
function replaceRecord(
  target: Record<string, unknown>,
  replacement: Record<string, unknown>,
): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, replacement);
}

// 【補足】description から subject（短いタイトル）を作る。80 文字以内ならそのまま、超える場合は
// 80 文字で切り、40 文字より後ろに空白があればその単語境界で切る。Array.from で分割しているのは、
// 絵文字などのサロゲートペアを 1 文字として数えるため（string.length は UTF-16 単位で数える）。
function truncateSubject(description: string): string {
  const trimmed = description.trim();
  const characters = Array.from(trimmed);
  if (characters.length <= 80) return trimmed;
  const prefix = characters.slice(0, 80).join('');
  const lastSpace = prefix.lastIndexOf(' ');
  return (lastSpace > 40 ? prefix.slice(0, lastSpace) : prefix).trim();
}

// 【補足】TaskCreate の引数を、モデルがよくやる誤った形から正しい形へ補正する（スキーマ検証の前に実行）。
// 変更した場合 true を返し、value を直接書き換える。手順:
//   1. 一括入力（tasks/todos）は補正不能なので何もしない（後でエラー + 誘導メッセージ）。
//   2. Agent ツールの引数と混同していて必須項目も無い場合も何もしない。
//   3. { task: "..." } → description に、{ task: {...} } → 中身を展開する。
//   4. 別名を正式名へ: title/name → subject、content → description、active_form → activeForm。
//   5. subject と description の片方しか無ければ、もう片方を補う（description は subject の複製、
//      subject は description を短縮したもの）。
//   6. 必須 2 項目が揃ったら、許可されたキー以外と型の合わない任意項目を削除する。
// 例: { title: "テスト追加" } → { subject: "テスト追加", description: "テスト追加" }
function coerceTaskCreateInput(value: unknown): boolean {
  if (!isRecord(value) || looksLikeBatchInput(value)) return false;

  const input = { ...value };
  if (hasAgentToolParams(input) && !hasBothRequiredFields(input)) {
    return false;
  }

  let changed = false;
  if (
    !('subject' in input) &&
    !('description' in input) &&
    'task' in input
  ) {
    const task = input['task'];
    if (isNonEmptyString(task)) {
      delete input['task'];
      input['description'] = task;
      changed = true;
    } else if (isRecord(task)) {
      if (looksLikeBatchInput(task)) return false;
      if (hasAgentToolParams(task) && !hasBothRequiredFields(task)) {
        return false;
      }
      delete input['task'];
      Object.assign(input, task);
      changed = true;
    } else {
      return false;
    }
  }

  const aliases: ReadonlyArray<readonly [readonly string[], string]> = [
    [['title', 'name'], 'subject'],
    [['content'], 'description'],
    [['active_form'], 'activeForm'],
  ];
  for (const [sourceNames, targetName] of aliases) {
    for (const sourceName of sourceNames) {
      if (
        sourceName in input &&
        !(targetName in input) &&
        isNonEmptyString(input[sourceName])
      ) {
        input[targetName] = input[sourceName];
        delete input[sourceName];
        changed = true;
      }
    }
  }

  if (isNonEmptyString(input['subject']) && !('description' in input)) {
    input['description'] = input['subject'];
    changed = true;
  } else if (
    isNonEmptyString(input['description']) &&
    !('subject' in input)
  ) {
    input['subject'] = truncateSubject(input['description']);
    changed = true;
  }

  if (
    isNonEmptyString(input['subject']) &&
    isNonEmptyString(input['description'])
  ) {
    const allowedKeys = new Set([
      'subject',
      'description',
      'activeForm',
      'metadata',
    ]);
    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) {
        delete input[key];
        changed = true;
      }
    }
    if ('activeForm' in input && !isString(input['activeForm'])) {
      delete input['activeForm'];
      changed = true;
    }
    if ('metadata' in input && !isRecord(input['metadata'])) {
      delete input['metadata'];
      changed = true;
    }
  }

  if (!changed) return false;
  replaceRecord(value, input);
  return true;
}

// 【補足】検証エラー時に、汎用のスキーマエラー文の代わりにモデルへ返す「誘導（steer）」メッセージを作る。
// 一括入力なら「1 回に 1 タスク」、Agent ツールの引数なら「サブエージェントへの委任は Agent ツールで」
// と具体的に正しい使い方を伝え、モデルが同じ誤りを繰り返さないようにする。該当しなければ null。
function getTaskCreateValidationSteer(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const wrappedTask = isRecord(value['task']) ? value['task'] : undefined;
  if (
    looksLikeBatchInput(value) ||
    (wrappedTask && looksLikeBatchInput(wrappedTask))
  ) {
    return 'TaskCreate creates ONE task per call and has no `tasks` or `todos` parameter. Call TaskCreate once per task, passing `subject` (a brief title) and `description` (what needs to be done) as top-level string parameters.';
  }
  if (
    (hasAgentToolParams(value) ||
      (wrappedTask && hasAgentToolParams(wrappedTask))) &&
    !hasBothRequiredFields(value)
  ) {
    return 'This call used Agent-tool parameters (`prompt`/`subagent_type`). TaskCreate adds an item to the task list and takes `subject` and `description` string parameters. To delegate work to a subagent, use the Agent tool instead.';
  }
  return null;
}

// 【補足】TaskUpdate 版の入力補正。id/task_id → taskId、active_form → activeForm の別名だけを直す。
function coerceTaskUpdateInput(value: unknown): void {
  if (!isRecord(value)) return;
  const input = { ...value };
  let changed = false;
  const aliases: ReadonlyArray<readonly [readonly string[], string]> = [
    [['id', 'task_id'], 'taskId'],
    [['active_form'], 'activeForm'],
  ];
  for (const [sourceNames, targetName] of aliases) {
    for (const sourceName of sourceNames) {
      if (
        sourceName in input &&
        !(targetName in input) &&
        isNonEmptyString(input[sourceName])
      ) {
        input[targetName] = input[sourceName];
        delete input[sourceName];
        changed = true;
      }
    }
  }
  if (changed) replaceRecord(value, input);
}

// 【補足】例外を「実行失敗」のツール結果に変換する共通関数。例外を投げ上げずに結果として返すことで、
// モデルにエラー内容が伝わり、エージェントループも止まらない。
function executionFailure(action: string, error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    llmContent: `Error ${action}: ${message}`,
    returnDisplay: message,
    error: {
      message,
      type: ToolErrorType.EXECUTION_FAILED,
    },
  };
}

function formatTaskDetails(task: TaskListItem): string {
  const details = [
    `Task #${task.id}: ${task.subject}`,
    `Status: ${task.status}`,
    `Description: ${task.description}`,
  ];
  if (task.blockedBy.length > 0) {
    details.push(
      `Blocked by: ${task.blockedBy.map((id) => `#${id}`).join(', ')}`,
    );
  }
  if (task.blocks.length > 0) {
    details.push(`Blocks: ${task.blocks.map((id) => `#${id}`).join(', ')}`);
  }
  return details.join('\n');
}

// 【補足】以下の build*/format* は表示・結果整形。内部タスク（metadata._internal を持つ、
// システムが作ったタスク）はモデルから見えないよう、取得・一覧の結果から除外する。
function buildTaskGetOutput(task: TaskListItem | null): TaskGetToolOutput {
  if (!task || isInternalTask(task)) return { task: null };
  return {
    task: {
      id: task.id,
      subject: task.subject,
      description: task.description,
      status: task.status,
      blocks: task.blocks,
      blockedBy: task.blockedBy,
    },
  };
}

// 【補足】一覧では、完了済みタスクを blockedBy から取り除く（既に完了した依存はもうブロック要因ではないため）。
function buildTaskListOutput(tasks: TaskListItem[]): TaskListToolOutput {
  const completedIds = new Set(
    tasks.filter((task) => task.status === 'completed').map((task) => task.id),
  );
  return {
    tasks: tasks
      .filter((task) => !isInternalTask(task))
      .map((task) => ({
        id: task.id,
        subject: task.subject,
        status: task.status,
        ...(task.owner ? { owner: task.owner } : {}),
        blockedBy: task.blockedBy.filter((id) => !completedIds.has(id)),
      })),
  };
}

function formatTaskList(tasks: TaskListItem[]): string {
  const output = buildTaskListOutput(tasks);
  if (output.tasks.length === 0) return 'No tasks found';
  return output.tasks
    .map((task) => {
      const owner = task.owner ? ` (${task.owner})` : '';
      const blocked =
        task.blockedBy.length > 0
          ? ` [blocked by ${task.blockedBy.map((id) => `#${id}`).join(', ')}]`
          : '';
      return `#${task.id} [${task.status}] ${task.subject}${owner}${blocked}`;
    })
    .join('\n');
}

// 【補足】エージェントチームで、タスクの担当者（owner）がチームメイトに設定されたときに通知する。
//   1. 担当がリーダー自身（TEAM_LEAD_MEMBER_NAME）または未設定なら何もしない。
//   2. セッション ID からチーム名を導き、チーム設定から停止していないメンバーを探す。
//   3. task_assignment 型の JSON メッセージをチームのメールボックスに送る（sendTeamMessage）。
//   4. 同一プロセス内で動くチームメイトならコントローラーに合図して終了。そうでなければ、
//      待機中（idle）のメンバーを起こす（wakeTeamMemberIfIdle）。
// これが無いと、担当を割り当ててもチームメイトがそのタスクに気付かない。
async function notifyTaskAssignment(params: {
  config: Config;
  context?: AgentLoopContext;
  task: TaskListItem;
  assignedBy: string;
}): Promise<void> {
  const owner = params.task.owner;
  if (!owner || owner === TEAM_LEAD_MEMBER_NAME) return;
  const teamName = deriveSessionTeamName(params.config.getSessionId());
  const team = await readAgentTeamConfig(teamName);
  const member = team?.members.find(
    (candidate) => candidate.name === owner && candidate.status !== 'stopped',
  );
  if (!member) return;

  const message = JSON.stringify({
    type: 'task_assignment',
    taskId: params.task.id,
    subject: params.task.subject,
    description: params.task.description,
    assignedBy: params.assignedBy,
    timestamp: new Date().toISOString(),
  });
  await sendTeamMessage({
    businessInfo: params.task.businessInfo,
    customContext: getCustomContextFromContext(),
    teamName,
    from: params.assignedBy,
    to: member.name,
    text: message,
  });
  if (signalTeammateController(member.agentId)) return;
  await wakeTeamMemberIfIdle({
    context: params.context,
    teamName,
    memberName: member.name,
    senderName: params.assignedBy,
    message,
    customContext: getCustomContextFromContext(),
    allowStaleRunning: true,
  });
}

// 【補足】ユーザー定義フック（TaskCreated / TaskCompleted イベント）の結果から、ブロック理由を取り出す。
// - フックが「実行全体を停止」を指示した → stopped: true（エージェントのターン自体を止める）
// - フックがこの操作だけをブロックした → stopped: false
// - どちらでもなければ null（そのまま続行）
// 引数の複雑な型は「Config.getHookSystem() の fireTaskCreatedEvent が返す Promise の中身の型」を
// 型演算で取り出したもの（Awaited = Promise を剥がす、ReturnType = 関数の戻り値型、
// NonNullable = undefined/null を除く）。
async function getHookBlockReason(
  hookResult: Awaited<
    ReturnType<
      NonNullable<ReturnType<Config['getHookSystem']>>['fireTaskCreatedEvent']
    >
  >,
): Promise<{ reason: string; stopped: boolean } | null> {
  if (hookResult.finalOutput?.shouldStopExecution()) {
    return {
      reason: hookResult.finalOutput.getEffectiveReason(),
      stopped: true,
    };
  }
  const blockingError = hookResult.finalOutput?.getBlockingError();
  return blockingError?.blocked
    ? { reason: blockingError.reason, stopped: false }
    : null;
}

class TaskCreateInvocation extends BaseToolInvocation<
  TaskCreateToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: TaskCreateToolParams,
    toolName: string,
  ) {
    super(params, toolName);
  }

  getDescription(): string {
    return `Creating task: ${this.params.subject}`;
  }

  // 【補足】タスク作成の流れ:
  //   1. タスクストアに作成する（businessInfo は呼び出し元の業務コンテキスト情報【推測】）。
  //   2. TaskCreated フックを発火する。
  //   3. フックがブロックしたら、作ったタスクを削除して（ロールバック）エラーを返す。
  //   4. 成功なら ID と subject を返す。`satisfies` は「この値が型に適合するか検査するが、
  //      型注釈のように推論結果を上書きはしない」TypeScript の構文。
  override async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      const task = await this.config
        .getTaskStore()
        .createTask({
          ...this.params,
          businessInfo: getBusinessInfoFromContext(),
        });
      const hookResult = await this.config
        .getHookSystem()
        ?.fireTaskCreatedEvent(
          task.id,
          task.subject,
          { taskDescription: task.description },
          signal,
        );
      if (hookResult) {
        const blocked = await getHookBlockReason(hookResult);
        if (blocked) {
          await this.config.getTaskStore().deleteTask(task.id);
          return {
            llmContent: `Task creation ${blocked.stopped ? 'stopped' : 'blocked'} by hook: ${blocked.reason}`,
            returnDisplay: blocked.reason,
            error: {
              message: blocked.reason,
              type: blocked.stopped
                ? ToolErrorType.STOP_EXECUTION
                : ToolErrorType.EXECUTION_FAILED,
            },
          };
        }
      }
      return {
        llmContent: `Task #${task.id} created successfully: ${task.subject}`,
        returnDisplay: `Created task #${task.id}`,
        toolUseResult: {
          task: {
            id: task.id,
            subject: task.subject,
          },
        } satisfies TaskCreateToolOutput,
      };
    } catch (error) {
      return executionFailure('creating task', error);
    }
  }
}

export class TaskCreateTool extends BaseDeclarativeTool<
  TaskCreateToolParams,
  ToolResult
> {
  static readonly Name = TASK_CREATE_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      TaskCreateTool.Name,
      'Create Task',
      TASK_CREATE_DECLARATION.description!,
      Kind.Edit,
      TASK_CREATE_DECLARATION.parametersJsonSchema,
    );
  }

  // 【補足】検証の前に入力補正を行う。補正前の入力（rawInput）を浅いコピーで残しておき、
  // それでも検証エラーになった場合は、補正前の形から誘導メッセージを作れるか試す
  // （`??` は左辺が null/undefined のときだけ右辺を使う演算子）。
  override validateToolParams(params: TaskCreateToolParams): string | null {
    const rawInput = isRecord(params) ? { ...params } : params;
    coerceTaskCreateInput(params);
    const validationError = super.validateToolParams(params);
    return validationError
      ? (getTaskCreateValidationSteer(rawInput) ?? validationError)
      : null;
  }

  protected createInvocation(
    params: TaskCreateToolParams,
  ): TaskCreateInvocation {
    return new TaskCreateInvocation(this.config, params, this.name);
  }
}

class TaskGetInvocation extends BaseToolInvocation<
  TaskGetToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: TaskGetToolParams,
    toolName: string,
  ) {
    super(params, toolName);
  }

  getDescription(): string {
    return `Retrieving task ${this.params.taskId}`;
  }

  override async execute(): Promise<ToolResult> {
    try {
      const task = await this.config.getTaskStore().getTask(this.params.taskId);
      if (!task || isInternalTask(task)) {
        return {
          llmContent: 'Task not found',
          returnDisplay: 'Task not found',
          toolUseResult: buildTaskGetOutput(null),
        };
      }
      const details = formatTaskDetails(task);
      return {
        llmContent: details,
        returnDisplay: details,
        toolUseResult: buildTaskGetOutput(task),
      };
    } catch (error) {
      return executionFailure('retrieving task', error);
    }
  }
}

export class TaskGetTool extends BaseDeclarativeTool<
  TaskGetToolParams,
  ToolResult
> {
  static readonly Name = TASK_GET_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      TaskGetTool.Name,
      'Get Task',
      TASK_GET_DECLARATION.description!,
      Kind.Read,
      TASK_GET_DECLARATION.parametersJsonSchema,
    );
  }

  protected createInvocation(params: TaskGetToolParams): TaskGetInvocation {
    return new TaskGetInvocation(this.config, params, this.name);
  }
}

class TaskUpdateInvocation extends BaseToolInvocation<
  TaskUpdateToolParams,
  ToolResult
> {
  private agentLoopContext?: AgentLoopContext;

  constructor(
    private readonly config: Config,
    params: TaskUpdateToolParams,
    toolName: string,
  ) {
    super(params, toolName);
  }

  getDescription(): string {
    return `Updating task ${this.params.taskId}`;
  }

  // 【補足】上流コンテキストからエージェントループ情報を保存してから execute へ進む。
  // agentLoopContext はチームメイトを起こす処理（notifyTaskAssignment）で使う。
  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    this.agentLoopContext = ctx.agentLoopContext;
    return this.execute(ctx.signal);
  }

  // 【補足】タスク更新の流れ（withTaskMutation でタスク単位のロックを取り、読み取り→更新を
  // 他の更新と競合しないように一括で行う。チームメイトが同時に更新しうるため）:
  //   1. 対象タスクが無い/内部タスクなら「見つからない」を返す。
  //   2. チーム機能有効時、チームメイトが owner 未指定のまま in_progress にしたら、自分を owner に自動設定する。
  //   3. completed への遷移時は TaskCompleted フックを発火し、ブロックされたら更新せずに返す。
  //   4. 実際に値が変わるフィールド名を updatedFields に集める（結果メッセージ用）。
  //   5. updateTask で更新する。owner が変わる場合は businessInfo も更新する。
  //      戻り値が null なら削除された（status: 'deleted'）とみなす。
  //   6. owner が変わったら担当者に通知する（notifyTaskAssignment）。
  //   7. 状態遷移があれば statusChange（from/to）を結果に含める。
  // `const { taskId, ...updates } = this.params` は分割代入とレスト構文で、taskId 以外をまとめて updates に入れる。
  override async execute(signal: AbortSignal): Promise<ToolResult> {
    const { taskId, ...updates } = this.params;
    try {
      return await this.config
        .getTaskStore()
        .withTaskMutation(
          taskId,
          async (mutation) => {
            const current = await mutation.getTask();
            if (!current || isInternalTask(current)) {
              return {
                llmContent: 'Task not found',
                returnDisplay: 'Task not found',
                toolUseResult: {
                  success: false,
                  taskId,
                  updatedFields: [],
                  error: 'Task not found',
                } satisfies TaskUpdateToolOutput,
              };
            }
            const currentAgent = getAgentContext();
            if (
              isInProcessTeammateFeatureEnabled() &&
              updates.status === 'in_progress' &&
              updates.owner === undefined &&
              !current.owner &&
              currentAgent?.teamName &&
              currentAgent.agentName
            ) {
              updates.owner = currentAgent.agentName;
            }
            if (
              updates.status === 'completed' &&
              current.status !== 'completed'
            ) {
              const hookResult = await this.config
                .getHookSystem()
                ?.fireTaskCompletedEvent(
                  current.id,
                  current.subject,
                  { taskDescription: current.description },
                  signal,
                );
              if (hookResult) {
                const blocked = await getHookBlockReason(hookResult);
                if (blocked) {
                  return {
                    llmContent: `Task completion ${blocked.stopped ? 'stopped' : 'blocked'} by hook: ${blocked.reason}`,
                    returnDisplay: blocked.reason,
                    toolUseResult: {
                      success: false,
                      taskId,
                      updatedFields: [],
                      error: blocked.reason,
                    } satisfies TaskUpdateToolOutput,
                    error: {
                      message: blocked.reason,
                      type: blocked.stopped
                        ? ToolErrorType.STOP_EXECUTION
                        : ToolErrorType.EXECUTION_FAILED,
                    },
                  };
                }
              }
            }
            const updatedFields: string[] = [];
            if (
              updates.subject !== undefined &&
              updates.subject !== current.subject
            ) {
              updatedFields.push('subject');
            }
            if (
              updates.description !== undefined &&
              updates.description !== current.description
            ) {
              updatedFields.push('description');
            }
            if (
              updates.activeForm !== undefined &&
              updates.activeForm !== current.activeForm
            ) {
              updatedFields.push('activeForm');
            }
            if (updates.owner !== undefined && updates.owner !== current.owner) {
              updatedFields.push('owner');
            }
            if (updates.metadata !== undefined) updatedFields.push('metadata');
            if (
              updates.status !== undefined &&
              updates.status !== 'deleted' &&
              updates.status !== current.status
            ) {
              updatedFields.push('status');
            }
            if (
              updates.addBlocks?.some((id) => !current.blocks.includes(id))
            ) {
              updatedFields.push('blocks');
            }
            if (
              updates.addBlockedBy?.some(
                (id) => !current.blockedBy.includes(id),
              )
            ) {
              updatedFields.push('blockedBy');
            }

          const task = await mutation.updateTask({
            ...updates,
            ...(updates.owner !== undefined && updates.owner !== current.owner
              ? { businessInfo: getBusinessInfoFromContext() }
              : {}),
          });
            if (!task) {
              updatedFields.length = 0;
              updatedFields.push('deleted');
            }
            const fieldSummary =
              updatedFields.length > 0 ? ` ${updatedFields.join(', ')}` : '';
            const output = `Updated task #${taskId}${fieldSummary}`;
            if (
              task &&
              updates.owner &&
              updates.owner !== current.owner &&
              isInProcessTeammateFeatureEnabled()
            ) {
              await notifyTaskAssignment({
                config: this.config,
                context: this.agentLoopContext,
                task,
                assignedBy: currentAgent?.agentName ?? 'team-lead',
              });
            }
            return {
              llmContent: output,
              returnDisplay: output,
              toolUseResult: {
                success: true,
                taskId,
                updatedFields,
                ...(task && current.status !== task.status
                  ? {
                      statusChange: {
                        from: current.status,
                        to: task.status,
                      },
                    }
                  : {}),
              } satisfies TaskUpdateToolOutput,
            };
          },
          signal,
        );
    } catch (error) {
      const result = executionFailure('updating task', error);
      const message = error instanceof Error ? error.message : String(error);
      result.toolUseResult = {
        success: false,
        taskId,
        updatedFields: [],
        error: message,
      } satisfies TaskUpdateToolOutput;
      return result;
    }
  }
}

export class TaskUpdateTool extends BaseDeclarativeTool<
  TaskUpdateToolParams,
  ToolResult
> {
  static readonly Name = TASK_UPDATE_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      TaskUpdateTool.Name,
      'Update Task',
      TASK_UPDATE_DECLARATION.description!,
      Kind.Edit,
      TASK_UPDATE_DECLARATION.parametersJsonSchema,
    );
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  // 【補足】TaskCreate と同様、スキーマ検証の前に引数名の別名を補正する。
  override validateToolParams(params: TaskUpdateToolParams): string | null {
    coerceTaskUpdateInput(params);
    return super.validateToolParams(params);
  }

  protected createInvocation(
    params: TaskUpdateToolParams,
  ): TaskUpdateInvocation {
    return new TaskUpdateInvocation(this.config, params, this.name);
  }
}

class TaskListInvocation extends BaseToolInvocation<
  TaskListToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: TaskListToolParams,
    toolName: string,
  ) {
    super(params, toolName);
  }

  getDescription(): string {
    return 'Listing tasks';
  }

  override async execute(): Promise<ToolResult> {
    try {
      const tasks = await this.config.getTaskStore().listTasks();
      const output = formatTaskList(tasks);
      return {
        llmContent: output,
        returnDisplay: output,
        toolUseResult: buildTaskListOutput(tasks),
      };
    } catch (error) {
      return executionFailure('listing tasks', error);
    }
  }
}

export class TaskListTool extends BaseDeclarativeTool<
  TaskListToolParams,
  ToolResult
> {
  static readonly Name = TASK_LIST_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      TaskListTool.Name,
      'List Tasks',
      TASK_LIST_DECLARATION.description!,
      Kind.Read,
      TASK_LIST_DECLARATION.parametersJsonSchema,
    );
  }

  protected createInvocation(params: TaskListToolParams): TaskListInvocation {
    return new TaskListInvocation(this.config, params, this.name);
  }
}

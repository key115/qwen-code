/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Proactive タスク操作ツール（作成・更新・取消・一覧）の実行結果を
// 「受領証（receipt）」としてまとめ、さらに音声モデルが読み上げてよい事実だけの中国語文に変換する。
// - build*Receipt(): 内部用の構造化された受領証（ProactiveToolReceipt）を作る。
// - renderProactiveToolReceipt(): 受領証から、Realtime（音声）モデルに返すツール結果テキストを作る。
//   JSON の封筒（envelope）そのものはモデルに渡さず、読み上げ可能な確定事実だけを渡す。
// 呼び出し元: packages/qwen-live/src/orchestrator/live-session.ts（Proactive ツール呼び出しの処理、
// renderProactiveToolReceipt(receipt) の結果をツール出力として送信）。
// 狙い: モデルが成否を勘違いして「設定しました」と嘘をつかないよう、成功/失敗を権威ある（authoritative）
// 文として渡す。タスクのタイトル等はユーザー由来の文字列なので、safePhrase() でプロンプトインジェクション
// になりうる記号やタグを除去してから文に埋め込む。

import type { ProactiveTask } from './task-manager.js';

// 【補足】受領証が表す操作の種類。
export type ProactiveReceiptOperation =
  | 'create_task'
  | 'update_task'
  | 'cancel_task'
  | 'list_tasks';

// 【補足】失敗の分類コード。renderFailureFact() でユーザー向けの文言を選ぶのに使う。
// capacity = タスク数上限、missing_target = 対象指定なし、target_not_found = 該当なし、
// ambiguous_target = 複数該当、task_busy = 起動中/通知中で操作不可、invalid_arguments = 引数不正、
// validation_error = 値の検証エラー、execution_error = その他の実行時エラー。
export type ProactiveFailureCode =
  | 'capacity'
  | 'missing_target'
  | 'target_not_found'
  | 'ambiguous_target'
  | 'task_busy'
  | 'invalid_arguments'
  | 'validation_error'
  | 'execution_error';

// 【補足】タスク 1 件のスナップショット（モデル/診断向けに snake_case のキーで表す）。
// ProactiveTask['taskType'] は「ProactiveTask 型の taskType プロパティの型」を取り出すインデックスアクセス型。
// 知覚監視タスクなら modalities 等、時刻リマインダーなら duration_sec 等が入る。
export interface ProactiveTaskSnapshot {
  task_id: string;
  title: string;
  task_type: ProactiveTask['taskType'];
  status: ProactiveTask['status'];
  monitor_mode: ProactiveTask['monitorMode'];
  repeat: boolean;
  modalities?: string[];
  user_intent_text?: string;
  intervention_text?: string;
  duration_sec?: number;
  reminder_text?: string;
  remaining_sec?: number;
  pending_delivery_count?: number;
}

// 【補足】1 操作分の結果。op ごとに使うフィールドが異なる（取消が複数件なら cancelled_* を使う等）。
// `atomic?: true` は「値は true のみ、省略可」というリテラル型。
export interface ProactiveReceiptResult {
  op: ProactiveReceiptOperation;
  success: boolean;
  atomic?: true;
  task_id?: string;
  title?: string;
  task_type?: ProactiveTask['taskType'];
  status?: ProactiveTask['status'];
  monitor_mode?: ProactiveTask['monitorMode'];
  repeat?: boolean;
  modalities?: string[];
  user_intent_text?: string;
  intervention_text?: string;
  duration_sec?: number;
  reminder_text?: string;
  cancelled_count?: number;
  cancelled_ids?: string[];
  cancelled_tasks?: Array<{ title: string }>;
  tasks?: ProactiveTaskSnapshot[];
  error?: string;
}

/**
 * Internal authoritative receipt. Keep this structure for state/diagnostics;
 * submit only `renderProactiveToolReceipt(receipt)` to the realtime model.
 *
 * 日本語
 * 内部用の権威ある受領証。状態管理・診断にはこの構造を使い、Realtime モデルには
 * `renderProactiveToolReceipt(receipt)` の結果だけを送ること。
 *
 * 【補足】committed は変更が実際に確定したか。atomic: true は「全部成功か全部失敗（部分適用なし）」を示す。
 * active_tasks は操作後に有効なタスク一覧。
 */
export interface ProactiveToolReceipt {
  results: ProactiveReceiptResult[];
  active_tasks: ProactiveTaskSnapshot[];
  atomic: true;
  committed: boolean;
  failure_code?: ProactiveFailureCode;
  error?: string;
}

// 【補足】有効な失敗コードの集合。エラーオブジェクトの code が正当な値かの判定に使う（explicitFailureCode()）。
const FAILURE_CODES = new Set<ProactiveFailureCode>([
  'capacity',
  'missing_target',
  'target_not_found',
  'ambiguous_target',
  'task_busy',
  'invalid_arguments',
  'validation_error',
  'execution_error',
]);

// 【補足】汎用の失敗文言（中国語）。FAILURE_FALLBACK =「提醒タスクは作成/変更されていない。原因は現時点で
// 確認できない」、VALIDATION_FAILURE =「提出された情報が検証を通らなかった」。
const FAILURE_FALLBACK = '提醒任务未创建或修改，原因暂时无法确认。';
const VALIDATION_FAILURE = '提醒任务未创建或修改，提交的信息未通过校验。';
// 【補足】引数検証エラーの英語メッセージ定義。live-session.ts 側でこのメッセージを使ってエラーを作り、
// renderFailureFact() は同じ文字列をキーに INVALID_ARGUMENT_FACTS から中国語の説明を引く。
// 「selector-less」は対象タイトルを指定しない操作で、直前に作ったばかりの（adjacent）タスクに対してだけ許される。
// `as const` を付けると各値が string ではなく文字列リテラル型・readonly として扱われる。
export const PROACTIVE_ARGUMENT_RULES = {
  invalidJson: 'Tool arguments must be valid JSON.',
  notObject: 'Tool arguments must be an object.',
  selectorlessUpdateRepeatOnly:
    'An adjacent selector-less update may only set repeat=true.',
  selectorlessUpdateNoAdjacent:
    'Selector-less update has no adjacent active task.',
  selectorlessCancelEmptyOnly:
    'An adjacent selector-less cancel must have no arguments.',
  selectorlessCancelNoAdjacent:
    'Selector-less cancel has no adjacent active task.',
} as const;
// 【補足】上記英語メッセージ → 読み上げ用の中国語の事実文。どのルールに違反したかと、正しい指定方法
// （target_title / target_title_contains / all=true）をモデルに伝えて、正しく再試行させるため。
const INVALID_ARGUMENT_FACTS = new Map<string, string>([
  [
    PROACTIVE_ARGUMENT_RULES.invalidJson,
    '提醒任务未创建或修改，工具参数必须是有效的 JSON。',
  ],
  [
    PROACTIVE_ARGUMENT_RULES.notObject,
    '提醒任务未创建或修改，工具参数必须是 JSON 对象。',
  ],
  [
    PROACTIVE_ARGUMENT_RULES.selectorlessUpdateRepeatOnly,
    '提醒任务未修改。仅对紧邻刚创建的任务设置 repeat=true 时可省略目标；其他修改必须提供 target_title 或 target_title_contains。',
  ],
  [
    PROACTIVE_ARGUMENT_RULES.selectorlessUpdateNoAdjacent,
    '提醒任务未修改，没有紧邻刚创建的活动任务；请提供 target_title 或 target_title_contains。',
  ],
  [
    PROACTIVE_ARGUMENT_RULES.selectorlessCancelEmptyOnly,
    '提醒任务未停止。紧邻刚创建任务的无目标取消必须使用空参数对象；其他取消请提供 target_title、target_title_contains 或 all=true。',
  ],
  [
    PROACTIVE_ARGUMENT_RULES.selectorlessCancelNoAdjacent,
    '提醒任务未停止，没有紧邻刚创建的活动任务；请提供 target_title 或 target_title_contains，停止全部任务请使用 all=true。',
  ],
]);

// 【補足】ProactiveTask（camelCase の内部モデル）を snake_case のスナップショットに変換する。
// 共通項目に加え、タスク種別ごとの項目を付ける。`...(条件 ? {k: v} : {})` は「条件を満たすときだけ
// プロパティを追加する」TypeScript/JavaScript の定番イディオム（スプレッド構文）。
export function snapshotProactiveTask(
  task: ProactiveTask,
): ProactiveTaskSnapshot {
  const common: ProactiveTaskSnapshot = {
    task_id: task.taskId,
    title: task.title,
    task_type: task.taskType,
    status: task.status,
    monitor_mode: task.monitorMode,
    repeat: task.repeat,
    ...(task.pendingDeliveryCount !== undefined
      ? { pending_delivery_count: task.pendingDeliveryCount }
      : {}),
  };
  if (task.taskType === 'perception_monitor') {
    return {
      ...common,
      modalities: [...task.modalities],
      user_intent_text: task.taskDescription,
      intervention_text: task.interventionText,
    };
  }
  return {
    ...common,
    duration_sec: task.durationSec,
    reminder_text: task.reminderText,
    ...(task.remainingSec !== undefined
      ? { remaining_sec: task.remainingSec }
      : {}),
  };
}

// 【補足】作成成功の受領証。作成したタスクの全情報を結果に含める（読み上げで内容を確認させるため）。
export function buildProactiveCreateReceipt(
  task: ProactiveTask,
  activeTasks: readonly ProactiveTask[],
): ProactiveToolReceipt {
  return successReceipt(
    [{ op: 'create_task', success: true, ...snapshotProactiveTask(task) }],
    activeTasks,
  );
}

// 【補足】更新成功の受領証（ID とタイトルのみ）。
export function buildProactiveUpdateReceipt(
  task: ProactiveTask,
  activeTasks: readonly ProactiveTask[],
): ProactiveToolReceipt {
  return successReceipt(
    [
      {
        op: 'update_task',
        task_id: task.taskId,
        title: task.title,
        success: true,
      },
    ],
    activeTasks,
  );
}

// 【補足】取消の受領証。0 件なら target_not_found の失敗、1 件なら ID/タイトル、複数件なら件数と一覧。
// `!`（非 null アサーション）は「undefined ではない」とコンパイラに伝える記法。長さ 1 を確認済みなので安全。
export function buildProactiveCancelReceipt(
  cancelledTasks: readonly ProactiveTask[],
  activeTasks: readonly ProactiveTask[],
): ProactiveToolReceipt {
  if (cancelledTasks.length === 0) {
    return buildProactiveFailureReceipt(
      'cancel_task',
      new Error('No active task matched the cancel selector.'),
      activeTasks,
      'target_not_found',
    );
  }
  const result: ProactiveReceiptResult =
    cancelledTasks.length === 1
      ? {
          op: 'cancel_task',
          task_id: cancelledTasks[0]!.taskId,
          title: cancelledTasks[0]!.title,
          success: true,
        }
      : {
          op: 'cancel_task',
          cancelled_count: cancelledTasks.length,
          cancelled_ids: cancelledTasks.map((task) => task.taskId),
          cancelled_tasks: cancelledTasks.map((task) => ({
            title: task.title,
          })),
          success: true,
        };
  return successReceipt([result], activeTasks);
}

// 【補足】一覧の受領証。変更はないが成功扱い（committed: true）にする。
export function buildProactiveListReceipt(
  activeTasks: readonly ProactiveTask[],
): ProactiveToolReceipt {
  const snapshot = activeTasks.map(snapshotProactiveTask);
  return {
    results: [{ op: 'list_tasks', success: true, tasks: snapshot }],
    active_tasks: snapshot,
    atomic: true,
    committed: true,
  };
}

// 【補足】失敗の受領証。失敗コードの決定順: 引数で明示 → エラーオブジェクトの code → メッセージから推定。
// エラーメッセージは 300 文字以内に丸めて格納する。
export function buildProactiveFailureReceipt(
  operation: ProactiveReceiptOperation,
  error: unknown,
  activeTasks: readonly ProactiveTask[],
  failureCode?: ProactiveFailureCode,
): ProactiveToolReceipt {
  const message = boundedErrorMessage(error);
  const code =
    failureCode ??
    explicitFailureCode(error) ??
    classifyProactiveFailure(error);
  return {
    results: [
      {
        op: operation,
        success: false,
        atomic: true,
        error: message,
      },
    ],
    active_tasks: activeTasks.map(snapshotProactiveTask),
    atomic: true,
    committed: false,
    failure_code: code,
    error: message,
  };
}

// 【補足】英語のエラーメッセージをキーワードの正規表現で照合して失敗コードを推定する。
// 上から順に判定するので、より具体的な分類（上限・曖昧・ビジー等）が優先される。どれにも当たらなければ execution_error。
// task-manager.ts などが投げる例外メッセージの文言に依存している点に注意。
export function classifyProactiveFailure(error: unknown): ProactiveFailureCode {
  const message = boundedErrorMessage(error).toLocaleLowerCase();
  if (/capacity|task limit|too many (?:active )?tasks/u.test(message)) {
    return 'capacity';
  }
  if (/ambiguous|not unique|more than one/u.test(message)) {
    return 'ambiguous_target';
  }
  if (/\bbusy\b|provisioning|delivering|after it settles/u.test(message)) {
    return 'task_busy';
  }
  if (
    /no task title selector|no target selector|selector was provided/u.test(
      message,
    )
  ) {
    return 'missing_target';
  }
  if (/no matching|not found|no active task matched/u.test(message)) {
    return 'target_not_found';
  }
  if (
    /invalid|must |provide exactly|all=true|fields do not apply|needs at least|non-empty|unsupported|already exists|only active|valid only|positive finite/u.test(
      message,
    )
  ) {
    return 'validation_error';
  }
  return 'execution_error';
}

/** Render only speakable authoritative facts; never serialize the envelope. （読み上げ可能な確定事実だけを文にする。封筒（JSON 構造）は決してシリアライズしない） */
// 【補足】処理の流れ:
// 1. committed が true でなければ失敗文（renderFailureFact）を返す。
// 2. results の各要素を op ごとに中国語の文にして連結する（例: 「提醒任务“喝水”已更新。」）。
// 3. 想定外の形・未知の op・失敗した結果が混ざっていたら、推測で話させないよう失敗/汎用文を返す。
// 引数を unknown で受けるのは、外部から来た値でも安全に扱えるよう、すべて実行時チェックするため。
export function renderProactiveToolReceipt(receipt: unknown): string {
  if (!isRecord(receipt) || receipt['committed'] !== true) {
    return renderFailureFact(receipt);
  }
  const results = receipt['results'];
  if (!Array.isArray(results)) return FAILURE_FALLBACK;

  const sentences: string[] = [];
  for (const rawResult of results) {
    if (!isRecord(rawResult) || rawResult['success'] !== true) {
      return renderFailureFact(receipt);
    }
    switch (rawResult['op']) {
      case 'create_task':
        sentences.push(renderCreatedTask(rawResult));
        break;
      case 'update_task': {
        const title = safePhrase(rawResult['title'], '这项提醒', 80);
        sentences.push(`提醒任务“${title}”已更新。`);
        break;
      }
      case 'cancel_task': {
        const names = speechSafeNames(rawResult['cancelled_tasks']);
        if (names.length === 0) {
          names.push(safePhrase(rawResult['title'], '这项提醒', 80));
        }
        sentences.push(`提醒任务${joinSpokenNames(names)}已停止。`);
        break;
      }
      case 'list_tasks': {
        const tasks = rawResult['tasks'];
        if (!Array.isArray(tasks)) return '提醒任务状态暂时无法确认。';
        sentences.push(renderTaskList(tasks));
        break;
      }
      default:
        return FAILURE_FALLBACK;
    }
  }
  return sentences.join('') || FAILURE_FALLBACK;
}

// 【補足】成功受領証の共通部分を組み立てる。
function successReceipt(
  results: ProactiveReceiptResult[],
  activeTasks: readonly ProactiveTask[],
): ProactiveToolReceipt {
  return {
    results,
    active_tasks: activeTasks.map(snapshotProactiveTask),
    atomic: true,
    committed: true,
  };
}

// 【補足】作成結果の読み上げ文。種別ごとに文型が異なる:
// - time_reminder: 「N 分後の定時リマインド“…”を開始、内容は“…”」
// - perception_monitor（always）: 「画面/声を継続解説“…”を開始、注目点“…”、新しい出来事や明らかな変化のときだけ更新」
// - perception_monitor（event）: 「画面/声を監視“…”を開始、条件“…”、発火時の応答“…”（repeat なら毎回発火）」
function renderCreatedTask(result: Record<string, unknown>): string {
  const title = safePhrase(result['title'], '这项提醒', 80);
  const state = proactiveStartState(result['status']);
  if (result['task_type'] === 'time_reminder') {
    const reminder = safePhrase(result['reminder_text'], title, 100);
    const duration = spokenDuration(result['duration_sec']);
    return `${duration}后的定时提醒“${title}”${state}，提醒内容是“${reminder}”。`;
  }
  if (result['task_type'] === 'perception_monitor') {
    const media = spokenMedia(result['modalities']);
    const intent = safePhrase(result['user_intent_text'], title, 100);
    if (result['monitor_mode'] === 'always') {
      return `${media}持续解说“${title}”${state}，关注“${intent}”，只在出现新事件或明显变化时更新。`;
    }
    const guidance = safePhrase(
      result['intervention_text'],
      '自然提醒用户',
      100,
    );
    const cadence =
      result['repeat'] === true ? '，每次独立再次出现都会触发' : '';
    return `${media}监控“${title}”${state}，条件是“${intent}”，触发后的回应要求是“${guidance}”${cadence}。`;
  }
  return `提醒任务“${title}”${state}${
    result['repeat'] === true ? '，将重复提醒' : ''
  }。`;
}

// 【補足】一覧の読み上げ文。各タスクを「種別“タイトル”状態，詳細…」の形にし、「；」で区切る。
// 残り時間・通知待ち件数など、ユーザーが知りたい状態も含める。不正な要素があれば状態不明の文を返す。
function renderTaskList(tasks: unknown[]): string {
  if (tasks.length === 0) return '当前没有活动中的提醒任务。';
  const rendered: string[] = [];
  for (const rawTask of tasks) {
    if (!isRecord(rawTask)) return '提醒任务状态暂时无法确认。';
    const title = safePhrase(rawTask['title'], '未命名提醒', 80);
    const state = taskState(
      rawTask['status'],
      rawTask['task_type'],
      rawTask['monitor_mode'],
    );
    let kind: string;
    const details: string[] = [];
    if (rawTask['task_type'] === 'time_reminder') {
      kind = '定时提醒';
      details.push(`设定时长${spokenDuration(rawTask['duration_sec'])}`);
      const remaining = rawTask['remaining_sec'];
      if (
        typeof remaining === 'number' &&
        Number.isFinite(remaining) &&
        remaining >= 0
      ) {
        details.push(
          remaining === 0 ? '已到提醒时间' : `剩余${spokenDuration(remaining)}`,
        );
      }
      details.push(
        `提醒内容是“${safePhrase(rawTask['reminder_text'], title, 1_000)}”`,
      );
    } else {
      const media = spokenMedia(rawTask['modalities']);
      const narration = rawTask['monitor_mode'] === 'always';
      kind = narration ? `${media}解说任务` : `${media}监控任务`;
      details.push(
        `${narration ? '关注' : '条件是'}“${safePhrase(rawTask['user_intent_text'], title, 1_000)}”`,
      );
      details.push(
        `${narration ? '解说风格是' : '触发后的回应要求是'}“${safePhrase(rawTask['intervention_text'], '自然提醒用户', 1_000)}”`,
      );
      if (!narration)
        details.push(rawTask['repeat'] === true ? '重复监控' : '仅提醒一次');
    }
    const pending = rawTask['pending_delivery_count'];
    if (Number.isSafeInteger(pending) && Number(pending) > 0) {
      details.push(`有${Number(pending)}条通知等待或正在播报`);
    }
    rendered.push(`${kind}“${title}”${state}，${details.join('，')}`);
  }
  return `当前共有${rendered.length}项活动中的提醒任务：${rendered.join('；')}。`;
}

// 【補足】タスクの状態を読み上げ用の中国語にする（起動中/計時中/解説中/監視中/通知待ち）。
function taskState(
  status: unknown,
  taskType: unknown,
  monitorMode: unknown,
): string {
  if (status === 'provisioning') return '正在启动';
  if (status === 'running') {
    if (taskType === 'time_reminder') return '正在计时等待';
    return monitorMode === 'always' ? '正在持续解说' : '正在监控';
  }
  if (status === 'delivering') return '已触发，正在等待播报完成';
  return '状态暂时无法确认';
}

// 【補足】作成直後の状態表現（開始済み/受理済みで起動中/作成済み）。
function proactiveStartState(status: unknown): string {
  if (status === 'running') return '已启动';
  if (status === 'provisioning') return '已受理，正在启动';
  return '已创建';
}

// 【補足】監視対象のモダリティを「画面」「声」「画面と声」に変換する。
function spokenMedia(value: unknown): string {
  if (!Array.isArray(value)) return '画面和声音';
  const modalities = new Set(value.filter((item) => typeof item === 'string'));
  if (modalities.size === 1 && modalities.has('vision')) return '画面';
  if (modalities.size === 1 && modalities.has('audio')) return '声音';
  return '画面和声音';
}

// 【補足】秒数を自然な中国語の時間表現にする。例: 3600→「1小时」、120→「2分钟」、90→「1分30秒」、45→「45秒」。
// 不正値は「约定时间（約束した時間）」とぼかす。
function spokenDuration(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return '约定时间';
  }
  const seconds = Math.max(1, Math.round(value));
  if (seconds % 3_600 === 0) return `${seconds / 3_600}小时`;
  if (seconds % 60 === 0) return `${seconds / 60}分钟`;
  if (seconds > 60) {
    return `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
  }
  return `${seconds}秒`;
}

// 【補足】失敗コードに応じた読み上げ用の失敗文を返す。invalid_arguments のときは error の英語メッセージで
// INVALID_ARGUMENT_FACTS を引き、具体的な直し方を伝える。
function renderFailureFact(receipt: unknown): string {
  if (!isRecord(receipt)) return FAILURE_FALLBACK;
  switch (receipt['failure_code']) {
    case 'capacity':
      return '提醒任务未创建，当前活动任务已达上限。';
    case 'missing_target':
    case 'target_not_found':
    case 'ambiguous_target':
    case 'task_busy':
      return '提醒任务未修改，没有找到唯一可操作的活动任务。';
    case 'invalid_arguments':
      return (
        INVALID_ARGUMENT_FACTS.get(
          typeof receipt['error'] === 'string' ? receipt['error'] : '',
        ) ?? VALIDATION_FAILURE
      );
    case 'validation_error':
      return VALIDATION_FAILURE;
    default:
      return FAILURE_FALLBACK;
  }
}

// 【補足】エラーオブジェクトに正当な code プロパティがあればそれを返す。
function explicitFailureCode(error: unknown): ProactiveFailureCode | undefined {
  if (!isRecord(error)) return undefined;
  const code = error['code'];
  return typeof code === 'string' &&
    FAILURE_CODES.has(code as ProactiveFailureCode)
    ? (code as ProactiveFailureCode)
    : undefined;
}

// 【補足】任意の値からエラーメッセージを取り出し、空白を詰めて 300 文字に制限する。
function boundedErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown Proactive failure.';
  const normalized = raw.replace(/\s+/gu, ' ').trim();
  return (normalized || 'Unknown Proactive failure.').slice(0, 300);
}

// 【補足】取消したタスクのタイトル一覧を、安全化・重複除去して返す。
function speechSafeNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const title = safePhrase(item['title'], '这项提醒', 80);
    if (!result.includes(title)) result.push(title);
  }
  return result;
}

// 【補足】名前を「“A”、“B”和“C”」のように中国語の列挙形式でつなぐ。at(-1) は末尾要素。
function joinSpokenNames(names: readonly string[]): string {
  const quoted = names.map((name) => `“${name}”`);
  if (quoted.length <= 1) return quoted.join('');
  return `${quoted.slice(0, -1).join('、')}和${quoted.at(-1)}`;
}

// 【補足】ユーザー由来の文字列を、読み上げ文に埋め込んでも安全な形にする。次のどれかに当たれば fallback を使う:
// - 文字列でない / 空 / 制御文字（\p{C}）を含む / コードフェンス（``` や ~~~）を含む
// - 内部プロトコルのマーカー（PROACTIVE_EVENT 等）や、HTML/XML タグ、[SYSTEM] のような役割タグを含む
// - 文字列全体が JSON の配列/オブジェクト
// これにより、タスク名に仕込まれた指示でモデルを操る（プロンプトインジェクション）ことを防ぐ。
// 長すぎる場合は maxChars で切って「…」を付ける。
function safePhrase(
  value: unknown,
  fallback: string,
  maxChars: number,
): string {
  if (typeof value !== 'string') return fallback;
  const normalized = value.replace(/\s+/gu, ' ').trim();
  if (
    !normalized ||
    /\p{C}/u.test(normalized) ||
    /```|~~~/u.test(normalized) ||
    /(?:HARNESS_BACKGROUND_EVENTS|PROACTIVE_EVENT|TASK_SNAPSHOT|FRONTIER_RESULT|FRONTIER_ERROR|CLIENT_CLOCK)/iu.test(
      normalized,
    ) ||
    /<\s*\/?\s*[A-Za-z][^>]*>|\[\s*\/?\s*(?:INST|SYS|SYSTEM|ASSISTANT|USER|TOOL|FUNCTION|INSTRUCTIONS?|CONTEXT|METADATA|JSON|XML)\b[^\]]*\]/iu.test(
      normalized,
    ) ||
    isJsonEnvelope(normalized)
  ) {
    return fallback;
  }
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

// 【補足】文字列が JSON の配列/オブジェクトとしてパースできるかを判定する。
function isJsonEnvelope(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) || isRecord(parsed);
  } catch {
    return false;
  }
}

// 【補足】型ガード関数。戻り値型 `value is …` により、true を返した分岐では value をオブジェクトとして扱える
// （Java の instanceof 後のキャストを自動でやってくれるイメージ）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

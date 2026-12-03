/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 * Adapted to TypeScript from qwen-omni-realtime-agent; modified for Qwen Live.
 */

// 【補足】このファイルの役割: Proactive（能動通知）タスクのメモリ上の台帳（ProactiveTaskManager）。
// タスクは 2 種類: 知覚監視（perception_monitor。カメラ映像/マイク音声を監視し条件成立で通知、
// または 'always' モードで実況）と、時刻リマインダー（time_reminder。N 秒後に通知）。
// 役割: モデルのツール引数（unknown 型）の検証・正規化、作成/更新/取消/一覧、状態遷移の管理。
// 実際の監視・タイマー実行はしない。それは scheduler.ts（ProactiveScheduler）が担当し、
// new ProactiveTaskManager(undefined, onChange) で本クラスを保持して mutate()/beginDelivery() 等を呼ぶ。
// 状態遷移: provisioning（起動中）→ running（監視/計時中）→ delivering（通知中・1 回限りのタスク）
//   → completed。途中で cancelled / failed になりうる。この 3 つが終端状態（TERMINAL_STATUSES）。
// generation（世代番号）は更新・取消のたびに増え、古い世代を前提にした非同期処理の書き込みを無効化する
// （楽観的ロックのバージョン番号に相当）。

import { randomUUID } from 'node:crypto';
import type { ProactiveMonitorMode } from './monitor-protocol.js';

// 【補足】タスクの状態。上記の状態遷移を参照。
export type ProactiveTaskStatus =
  | 'provisioning'
  | 'running'
  | 'delivering'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type ProactiveTaskType = 'perception_monitor' | 'time_reminder';
export type ProactiveModality = 'vision' | 'audio';

// 【補足】全タスク共通の項目。triggerCount = 通知した回数、failureCount = 連続失敗回数、
// lastSummary = 最後の通知内容、pendingDeliveryCount = 通知待ち/通知中の件数（scheduler が付与）。
interface ProactiveTaskBase {
  taskId: string;
  title: string;
  taskType: ProactiveTaskType;
  status: ProactiveTaskStatus;
  monitorMode: ProactiveMonitorMode;
  repeat: boolean;
  generation: number;
  createdAt: number;
  updatedAt: number;
  triggerCount: number;
  failureCount: number;
  lastSummary?: string;
  error?: string;
  pendingDeliveryCount?: number;
}

// 【補足】知覚監視タスク。taskDescription は監視条件（実況なら注目点）、interventionText は発火時の
// 応答方針（実況なら実況スタイル）。同じフィールドをモードによって意味を変えて使っている点に注意。
export interface PerceptionTask extends ProactiveTaskBase {
  taskType: 'perception_monitor';
  modalities: ProactiveModality[];
  taskDescription: string;
  interventionText: string;
}

// 【補足】時刻リマインダー。monitorMode は常に 'event'、repeat は常に false（リテラル型で固定）。
// remainingSec は一覧表示用の残り秒数（scheduler が付与）。
export interface TimerTask extends ProactiveTaskBase {
  taskType: 'time_reminder';
  monitorMode: 'event';
  repeat: false;
  durationSec: number;
  reminderText: string;
  remainingSec?: number;
}

// 【補足】判別可能なユニオン型（discriminated union）。taskType の値で分岐すると、TypeScript が
// その分岐内では PerceptionTask / TimerTask のどちらかに自動で絞り込んでくれる（Java の sealed interface に近い）。
export type ProactiveTask = PerceptionTask | TimerTask;

// 【補足】以下の *Input 型はモデルのツール引数をそのまま受け取るため、全フィールドを unknown にしている。
// 各メソッドが text()/positiveNumber()/modalities() で実行時に検証・変換する。

export interface CreateMonitorInput {
  title: unknown;
  modalities: unknown;
  condition: unknown;
  triggerResponse: unknown;
  repeat: unknown;
}

export interface CreateNarrationInput {
  title: unknown;
  modalities: unknown;
  narrationFocus: unknown;
  narrationStyle: unknown;
}

export interface CreateTimerInput {
  title: unknown;
  durationSec: unknown;
  reminderText: unknown;
}

// 【補足】操作対象タスクの選び方: 完全一致タイトル / 部分一致タイトル / 全件（all=true は取消のみ可）。
export interface TaskSelector {
  targetTitle?: unknown;
  targetTitleContains?: unknown;
  all?: unknown;
}

export interface UpdateTaskInput extends TaskSelector {
  title?: unknown;
  modalities?: unknown;
  condition?: unknown;
  triggerResponse?: unknown;
  narrationFocus?: unknown;
  narrationStyle?: unknown;
  repeat?: unknown;
  durationSec?: unknown;
  reminderText?: unknown;
}

const TERMINAL_STATUSES = new Set<ProactiveTaskStatus>([
  'completed',
  'cancelled',
  'failed',
]);

// 【補足】モデルが指定しうるモダリティ表記（英語・中国語の同義語）を 'vision' / 'audio' に正規化する表。
const MODALITY_ALIASES = new Map<string, ProactiveModality>([
  ['vision', 'vision'],
  ['video', 'vision'],
  ['camera', 'vision'],
  ['image', 'vision'],
  ['visual', 'vision'],
  ['摄像头', 'vision'],
  ['视频', 'vision'],
  ['图像', 'vision'],
  ['视觉', 'vision'],
  ['audio', 'audio'],
  ['microphone', 'audio'],
  ['mic', 'audio'],
  ['sound', 'audio'],
  ['voice', 'audio'],
  ['auditory', 'audio'],
  ['麦克风', 'audio'],
  ['声音', 'audio'],
  ['音频', 'audio'],
  ['语音', 'audio'],
]);

// 【補足】空でない文字列であることを検証して trim した値を返す。違反時の英語メッセージは
// tool-receipt.ts の classifyProactiveFailure() で 'validation_error' に分類される。
function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} must be a non-empty string.`);
  }
  return value.trim();
}

function positiveNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${field} must be a positive finite number.`);
  }
  return value;
}

// 【補足】モダリティ配列を検証・正規化する。小文字化し、空白/_/- を空白 1 つにそろえてから別名表を引き、
// 重複を除いて返す。未知の値はエラー。
function modalities(value: unknown): ProactiveModality[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('modalities must be a non-empty array.');
  }
  const result: ProactiveModality[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') {
      throw new Error('modalities must contain strings only.');
    }
    const key = raw
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/gu, ' ');
    const normalized = MODALITY_ALIASES.get(key);
    if (!normalized) {
      throw new Error(`Unsupported Proactive modality: ${raw}.`);
    }
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

// 【補足】タスクのコピーを作る。外部に返す値や onChange に渡す値を内部状態と切り離し、
// 呼び出し側の書き換えが台帳を壊さないようにする（防御的コピー）。配列 modalities も複製する。
function copyTask<T extends ProactiveTask>(task: T): T {
  return {
    ...task,
    ...(task.taskType === 'perception_monitor'
      ? { modalities: [...task.modalities] }
      : {}),
  } as T;
}

// 【補足】タスク台帳本体。tasks は taskId → タスク。終端状態のタスクも clear() まで残る。
export class ProactiveTaskManager {
  private readonly tasks = new Map<string, ProactiveTask>();

  // 【補足】第 1 引数は以前の「知覚タスクの同時実行上限」の名残で、現在は使われない（先頭 _ は未使用の慣習）。
  // onChange はタスクが変わるたびにコピーを受け取るコールバック（scheduler.ts が状態変化の通知に使う）。
  constructor(
    _legacyMaxConcurrentPerceptionTasks?: number,
    private readonly onChange?: (task: ProactiveTask) => void,
  ) {}

  // 【補足】条件監視タスク（event モード）を作成する。repeat は必須の boolean。
  createMonitor(input: CreateMonitorInput): PerceptionTask {
    if (typeof input.repeat !== 'boolean') {
      throw new Error('repeat must be a boolean.');
    }
    return this.createPerception({
      title: text(input.title, 'title'),
      modalities: modalities(input.modalities),
      taskDescription: text(input.condition, 'condition'),
      interventionText: text(input.triggerResponse, 'trigger_response'),
      repeat: input.repeat,
      monitorMode: 'event',
    });
  }

  // 【補足】実況タスク（always モード）を作成する。実況は継続的なので repeat は常に true。
  createNarration(input: CreateNarrationInput): PerceptionTask {
    return this.createPerception({
      title: text(input.title, 'title'),
      modalities: modalities(input.modalities),
      taskDescription: text(input.narrationFocus, 'narration_focus'),
      interventionText: text(input.narrationStyle, 'narration_style'),
      repeat: true,
      monitorMode: 'always',
    });
  }

  // 【補足】時刻リマインダーを作成する。状態は provisioning から始まり、scheduler がタイマーを設定して running にする。
  createTimer(input: CreateTimerInput): TimerTask {
    const now = Date.now();
    const title = text(input.title, 'title');
    this.assertUniqueTitle(title);
    const task: TimerTask = {
      taskId: this.newTaskId(),
      title,
      taskType: 'time_reminder',
      status: 'provisioning',
      monitorMode: 'event',
      repeat: false,
      generation: 1,
      createdAt: now,
      updatedAt: now,
      triggerCount: 0,
      failureCount: 0,
      durationSec: positiveNumber(input.durationSec, 'duration_sec'),
      reminderText: text(input.reminderText, 'reminder_text'),
    };
    this.tasks.set(task.taskId, task);
    this.onChange?.(copyTask(task));
    return copyTask(task);
  }

  // 【補足】タスクを更新する。手順:
  // 1. セレクタで対象を 1 件に絞る（resolveOne）。起動中/通知中なら「ビジー」、終端状態なら更新不可。
  // 2. セレクタ以外の変更項目が 1 つもなければエラー。
  // 3. タスク種別/モードに合わない項目が指定されていればエラー（rejectPresent）、合う項目だけ反映する。
  // 4. generation を増やし失敗情報をリセットして保存。scheduler は世代の変化を見て監視を作り直す【推測】。
  update(input: UpdateTaskInput): ProactiveTask {
    const existing = this.resolveOne(input);
    if (
      existing.status === 'provisioning' ||
      existing.status === 'delivering'
    ) {
      throw new Error(
        `Task is busy (${existing.status}); retry after it settles.`,
      );
    }
    if (TERMINAL_STATUSES.has(existing.status)) {
      throw new Error('Only active Proactive tasks can be updated.');
    }
    const patchKeys = Object.keys(input).filter(
      (key) =>
        key !== 'targetTitle' && key !== 'targetTitleContains' && key !== 'all',
    );
    if (patchKeys.length === 0) {
      throw new Error(
        'update_proactive_task needs at least one changed field.',
      );
    }
    const task = copyTask(existing);
    if (input.title !== undefined) {
      const title = text(input.title, 'title');
      this.assertUniqueTitle(title, task.taskId);
      task.title = title;
    }
    if (task.taskType === 'time_reminder') {
      this.rejectPresent(input, [
        'modalities',
        'condition',
        'triggerResponse',
        'narrationFocus',
        'narrationStyle',
        'repeat',
      ]);
      if (input.durationSec !== undefined) {
        task.durationSec = positiveNumber(input.durationSec, 'duration_sec');
      }
      if (input.reminderText !== undefined) {
        task.reminderText = text(input.reminderText, 'reminder_text');
      }
    } else if (task.monitorMode === 'event') {
      this.rejectPresent(input, [
        'narrationFocus',
        'narrationStyle',
        'durationSec',
        'reminderText',
      ]);
      if (input.modalities !== undefined) {
        task.modalities = modalities(input.modalities);
      }
      if (input.condition !== undefined) {
        task.taskDescription = text(input.condition, 'condition');
      }
      if (input.triggerResponse !== undefined) {
        task.interventionText = text(input.triggerResponse, 'trigger_response');
      }
      if (input.repeat !== undefined) {
        if (typeof input.repeat !== 'boolean') {
          throw new Error('repeat must be a boolean.');
        }
        task.repeat = input.repeat;
      }
    } else {
      this.rejectPresent(input, [
        'condition',
        'triggerResponse',
        'repeat',
        'durationSec',
        'reminderText',
      ]);
      if (input.modalities !== undefined) {
        task.modalities = modalities(input.modalities);
      }
      if (input.narrationFocus !== undefined) {
        task.taskDescription = text(input.narrationFocus, 'narration_focus');
      }
      if (input.narrationStyle !== undefined) {
        task.interventionText = text(input.narrationStyle, 'narration_style');
      }
    }
    task.generation += 1;
    task.updatedAt = Date.now();
    task.failureCount = 0;
    task.error = undefined;
    this.tasks.set(task.taskId, task);
    this.onChange?.(copyTask(task));
    return copyTask(task);
  }

  // 【補足】タスクを取り消す。all=true なら有効なタスクをすべて取消（タイトル指定との併用は不可）。
  // それ以外はセレクタで 1 件に絞って取消する。すでに終端状態なら何もせずそのまま返す。
  // 取り消したタスクのコピーの配列を返し、tool-receipt.ts の buildProactiveCancelReceipt() に渡される。
  cancel(selector: TaskSelector): ProactiveTask[] {
    if (selector.all === true) {
      if (
        selector.targetTitle !== undefined ||
        selector.targetTitleContains !== undefined
      ) {
        throw new Error('all=true cannot be combined with a title selector.');
      }
      const cancelled: ProactiveTask[] = [];
      for (const task of this.tasks.values()) {
        if (TERMINAL_STATUSES.has(task.status)) continue;
        task.status = 'cancelled';
        task.updatedAt = Date.now();
        task.generation += 1;
        this.onChange?.(copyTask(task));
        cancelled.push(copyTask(task));
      }
      return cancelled;
    }
    if (selector.all !== undefined && selector.all !== false) {
      throw new Error('all must be a boolean.');
    }
    const task = this.resolveOne(selector);
    if (!TERMINAL_STATUSES.has(task.status)) {
      task.status = 'cancelled';
      task.updatedAt = Date.now();
      task.generation += 1;
      this.onChange?.(copyTask(task));
    }
    return [copyTask(task)];
  }

  // 【補足】終端状態でない（有効な）タスクの一覧。
  listActive(): ProactiveTask[] {
    return [...this.tasks.values()]
      .filter((task) => !TERMINAL_STATUSES.has(task.status))
      .map((task) => copyTask(task));
  }

  // 【補足】ID 指定で取り消す（ツール経由ではなく内部処理用）。存在しなければ undefined。
  cancelById(taskId: string): ProactiveTask | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    if (!TERMINAL_STATUSES.has(task.status)) {
      task.status = 'cancelled';
      task.updatedAt = Date.now();
      task.generation += 1;
      this.onChange?.(copyTask(task));
    }
    return copyTask(task);
  }

  get(taskId: string): ProactiveTask | undefined {
    const task = this.tasks.get(taskId);
    return task ? copyTask(task) : undefined;
  }

  // 【補足】有効な知覚監視タスクだけを返す。filter のコールバックに型ガード `(task): task is PerceptionTask`
  // を書くことで、結果の配列型が PerceptionTask[] に絞り込まれる。
  activePerceptionTasks(): PerceptionTask[] {
    return [...this.tasks.values()]
      .filter(
        (task): task is PerceptionTask =>
          task.taskType === 'perception_monitor' &&
          !TERMINAL_STATUSES.has(task.status),
      )
      .map((task) => copyTask(task));
  }

  // 【補足】世代チェック付きの汎用更新。現在の世代が generation と一致するときだけ、コピーに mutation を
  // 適用し、mutation が true を返したら保存して onChange を通知する。
  // 例: 監視の非同期処理が終わる前にユーザーがタスクを更新/取消していたら世代がずれているので、
  // 古い処理の結果は書き込まれず undefined が返る（競合状態の防止）。
  mutate(
    taskId: string,
    generation: number,
    mutation: (task: ProactiveTask) => boolean,
  ): ProactiveTask | undefined {
    const current = this.tasks.get(taskId);
    if (!current || current.generation !== generation) return undefined;
    const next = copyTask(current);
    if (!mutation(next)) return undefined;
    next.updatedAt = Date.now();
    this.tasks.set(taskId, next);
    this.onChange?.(copyTask(next));
    return copyTask(next);
  }

  // 【補足】通知の開始。running のときだけ有効。1 回限りのタスクは delivering に移り（通知完了待ち）、
  // 繰り返しタスクは running のまま。発火回数を増やし、連続失敗数をリセットし、通知内容を記録する。
  beginDelivery(
    taskId: string,
    generation: number,
    summary?: string,
  ): ProactiveTask | undefined {
    return this.mutate(taskId, generation, (task) => {
      if (task.status !== 'running') return false;
      if (!task.repeat) task.status = 'delivering';
      task.triggerCount += 1;
      task.failureCount = 0;
      if (summary !== undefined) task.lastSummary = summary;
      return true;
    });
  }

  // 【補足】1 回限りタスクの通知完了。delivering → completed にする。scheduler.ts から呼ばれる。
  completeDelivery(
    taskId: string,
    generation: number,
  ): ProactiveTask | undefined {
    return this.mutate(taskId, generation, (task) => {
      if (task.status !== 'delivering' || task.repeat) return false;
      task.status = 'completed';
      return true;
    });
  }

  // 【補足】タスクを失敗状態にする（終端状態なら何もしない）。エラー文は 300 文字に制限。
  fail(
    taskId: string,
    generation: number,
    error: string,
  ): ProactiveTask | undefined {
    return this.mutate(taskId, generation, (task) => {
      if (TERMINAL_STATUSES.has(task.status)) return false;
      task.status = 'failed';
      task.error = error.slice(0, 300);
      return true;
    });
  }

  // 【補足】台帳を空にし、消す直前に有効だったタスクを返す（セッション終了時などに使う）。
  clear(): ProactiveTask[] {
    const active = this.listActive();
    this.tasks.clear();
    return active;
  }

  // 【補足】知覚監視タスクの共通作成処理。タイトル重複を検査し、provisioning・世代 1 で登録する。
  private createPerception(input: {
    title: string;
    modalities: ProactiveModality[];
    taskDescription: string;
    interventionText: string;
    repeat: boolean;
    monitorMode: ProactiveMonitorMode;
  }): PerceptionTask {
    this.assertUniqueTitle(input.title);
    const now = Date.now();
    const task: PerceptionTask = {
      taskId: this.newTaskId(),
      title: input.title,
      taskType: 'perception_monitor',
      status: 'provisioning',
      monitorMode: input.monitorMode,
      repeat: input.repeat,
      modalities: input.modalities,
      taskDescription: input.taskDescription,
      interventionText: input.interventionText,
      generation: 1,
      createdAt: now,
      updatedAt: now,
      triggerCount: 0,
      failureCount: 0,
    };
    this.tasks.set(task.taskId, task);
    this.onChange?.(copyTask(task));
    return copyTask(task);
  }

  // 【補足】セレクタから有効なタスクをちょうど 1 件選ぶ。
  // - 完全一致と部分一致の同時指定、all の指定、どちらも未指定はエラー。
  // - 大文字小文字を無視して照合し、0 件なら「該当なし」、2 件以上なら「曖昧」エラー。
  // エラー文言は tool-receipt.ts の classifyProactiveFailure() で失敗コードに分類される。
  private resolveOne(selector: TaskSelector): ProactiveTask {
    const exact =
      selector.targetTitle === undefined
        ? undefined
        : text(selector.targetTitle, 'target_title');
    const partial =
      selector.targetTitleContains === undefined
        ? undefined
        : text(selector.targetTitleContains, 'target_title_contains');
    if (exact !== undefined && partial !== undefined) {
      throw new Error('Provide exactly one task title selector.');
    }
    if (selector.all !== undefined && selector.all !== false) {
      throw new Error('all is valid only for cancel_proactive_task.');
    }
    if (exact === undefined && partial === undefined) {
      throw new Error('No task title selector was provided.');
    }
    const needle = (exact ?? partial ?? '').toLocaleLowerCase();
    const matches = [...this.tasks.values()].filter((task) => {
      if (TERMINAL_STATUSES.has(task.status)) return false;
      const title = task.title.toLocaleLowerCase();
      return exact !== undefined ? title === needle : title.includes(needle);
    });
    if (matches.length === 0) throw new Error('No matching active task.');
    if (matches.length > 1) {
      throw new Error('The title selector is ambiguous; use a unique title.');
    }
    return matches[0] as ProactiveTask;
  }

  // 【補足】有効なタスク間でタイトルが重複しないことを保証する（大文字小文字は無視）。
  // タイトルで対象を指定する設計なので、重複を許すと更新/取消の対象が曖昧になる。
  private assertUniqueTitle(title: string, excludeTaskId?: string): void {
    const normalized = title.toLocaleLowerCase();
    for (const task of this.tasks.values()) {
      if (
        task.taskId !== excludeTaskId &&
        !TERMINAL_STATUSES.has(task.status) &&
        task.title.toLocaleLowerCase() === normalized
      ) {
        throw new Error(`Active task title '${title}' already exists.`);
      }
    }
  }

  // 【補足】指定されてはいけない項目が入力にあればエラーにする。`field as keyof UpdateTaskInput` は
  // 文字列を UpdateTaskInput のキー型として扱うための型アサーション（実行時の変換はない）。
  private rejectPresent(input: UpdateTaskInput, fields: string[]): void {
    const invalid = fields.filter(
      (field) => input[field as keyof UpdateTaskInput] !== undefined,
    );
    if (invalid.length > 0) {
      throw new Error(
        `Fields do not apply to this task: ${invalid.join(', ')}.`,
      );
    }
  }

  // 【補足】タスク ID を生成する。例: task_3f2a9c... （UUID からハイフンを除いた先頭 16 文字）。
  private newTaskId(): string {
    return `task_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  }
}

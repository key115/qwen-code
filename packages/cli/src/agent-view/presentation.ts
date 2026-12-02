/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentViewActivityFile,
  AgentViewLaunchFile,
  AgentViewProcessState,
  AgentViewRosterEntry,
  AgentViewSessionSnapshot,
  AgentViewSessionStateFile,
} from './protocol.js';

// 【補足】このファイルの役割: Agent View のセッション状態ファイル（protocol.ts で定義される
// state / activity / launch / roster）から、一覧表示用の「見た目の状態（presentation）」と
// 実行可能な操作（アタッチ・返信・停止・休止など）を導出する純粋関数群。
// 副作用は無く、入力が同じなら結果も同じ。
// 主な呼び出し元: supervisor-process.ts（canAgentViewQueueFollowUp で追加入力の可否、
// canAgentViewHibernate で休止の可否、getAgentViewActivityInputState で入力待ち種別を判定）。
// deriveAgentViewPresentation 全体はテスト（presentation.test.ts）で詳細に検証されている。
// 【補足】`import type` は型だけを取り込む構文で、コンパイル後の JS には残らない
// （verbatimModuleSyntax 設定下では型のみの import にこの書き方が必須）。

// 【補足】以下の型は文字列リテラルのユニオン型で、Java の enum に相当する。
// タスク状態（ユーザーから見た作業の進み具合）: 実行中 / 入力待ち / 完了待機 / 停止 / 失敗。
export type AgentViewTaskState =
  | 'running'
  | 'waiting'
  | 'ready'
  | 'stopped'
  | 'failed';

// 【補足】入力待ちの種別: なし / 任意の質問（soft） / ツール権限の承認 / 確認 /
// 外部ダイアログ / 認証や設定。'soft_question' 以外は「ブロッキングな」入力待ち。
export type AgentViewInputState =
  | 'none'
  | 'soft_question'
  | 'permission'
  | 'confirmation'
  | 'external_dialog'
  | 'auth_or_settings';

// 【補足】ワーカープロセスの実行状態（processState を UI 向けに簡略化したもの）。
export type AgentViewRuntimeState =
  | 'starting'
  | 'alive'
  | 'hibernated'
  | 'exited'
  | 'restarting';

// 【補足】一覧画面でのグループ分け: 入力が必要 / 作業中 / 完了。
export type AgentViewPresentationGroup =
  | 'needs_input'
  | 'working'
  | 'completed';

// 【補足】復帰可能性: live=プロセスが生きていてすぐ使える、restartable=再起動すれば再開できる、
// blocked=今は操作できない（アタッチ中、起動/再起動/休止処理中、ブロッキングな入力待ちなど）。
export type AgentViewRecoverability = 'live' | 'restartable' | 'blocked';

export type AgentViewIconShape = 'alive' | 'exited' | 'sleeping';

export type AgentViewIconTone =
  | 'working'
  | 'needs_input'
  | 'ready'
  | 'stopped'
  | 'failed';

// 【補足】UI に表示・許可する操作のフラグ集。peek（覗き見）は常に可能。
export interface AgentViewPresentationActions {
  canAttach: boolean;
  canPeek: boolean;
  canReply: boolean;
  canStop: boolean;
  canRemove: boolean;
  canRespawn: boolean;
  canHibernate: boolean;
  needsBlockingAnswer: boolean;
}

export interface AgentViewPresentation {
  sessionId: string;
  taskState: AgentViewTaskState;
  inputState: AgentViewInputState;
  runtimeState: AgentViewRuntimeState;
  recoverability: AgentViewRecoverability;
  group: AgentViewPresentationGroup;
  iconShape: AgentViewIconShape;
  iconTone: AgentViewIconTone;
  title: string;
  subtitle: string;
  ageLabel: string;
  actions: AgentViewPresentationActions;
}

// 【補足】導出関数への入力。now はテストで現在時刻を固定するための任意項目。
export interface AgentViewPresentationInput {
  state: AgentViewSessionStateFile;
  rosterEntry?: AgentViewRosterEntry;
  launch?: AgentViewLaunchFile;
  activity?: AgentViewActivityFile;
  now?: Date | string;
}

// 【補足】セッション 1 件分の presentation を導出するメイン関数。手順:
//   1. processState → runtimeState、activity → inputState を求める
//   2. sessionState と inputState から taskState を求める
//   3. それらから recoverability と actions（操作可否）を求める
//   4. タイトル・サブタイトル・経過時間ラベル・グループ・アイコンを組み立てる
// 引数はユニオン型で、AgentViewSessionSnapshot（supervisor が返すスナップショット）も直接受け取れる。
export function deriveAgentViewPresentation(
  input: AgentViewPresentationInput | AgentViewSessionSnapshot,
): AgentViewPresentation {
  // Keep UI grouping capability-driven while the persisted state remains split.
  //
  // 日本語
  // 保存する状態は分けたまま、UI では利用可能な機能に応じてグループ化する。
  const state = input.state;
  const activity = input.activity;
  // 【補足】`'now' in input` はプロパティ存在チェックによる型の絞り込み（in 演算子による型ガード）。
  // Snapshot 型には now が無いので、Input 型の時だけ now を読む。
  const now = 'now' in input ? input.now : undefined;
  const runtimeState = deriveRuntimeState(state.processState);
  const inputState = deriveInputState(activity);
  const taskState = deriveTaskState(state, inputState);
  const recoverability = deriveRecoverability(state, taskState, inputState);
  const actions = deriveActions(
    state,
    taskState,
    inputState,
    recoverability,
    Boolean(input.rosterEntry?.pinned),
  );
  const createdAt = toTime(state.createdAt);

  return {
    sessionId: state.sessionId,
    taskState,
    inputState,
    runtimeState,
    recoverability,
    group: deriveGroup(taskState),
    iconShape: deriveIconShape(runtimeState),
    iconTone: deriveIconTone(taskState),
    title: deriveTitle(input.rosterEntry, input.launch, activity),
    subtitle: deriveSubtitle(activity, taskState),
    // An unparseable createdAt must not surface as a ~56-year duration.
    //
    // 日本語
    // createdAt を解析できない場合に、経過時間として約 56 年を表示しない。
    ageLabel: Number.isNaN(createdAt)
      ? ''
      : formatDuration(Math.max(0, toTime(now ?? new Date()) - createdAt)),
    actions,
  };
}

export function getAgentViewActivityInputState(
  activity: AgentViewActivityFile | undefined,
): AgentViewInputState {
  return deriveInputState(activity);
}

// 【補足】追加のユーザー入力（フォローアップ）を受け付けられるか = canReply。
// pinned は false 固定で判定する（pinned は休止可否にしか影響しないため）。
// supervisor-process.ts でフォローアップ送信前のチェックに使われる。
export function canAgentViewQueueFollowUp(
  state: AgentViewSessionStateFile,
  activity: AgentViewActivityFile | undefined,
): boolean {
  const inputState = deriveInputState(activity);
  const taskState = deriveTaskState(state, inputState);
  const recoverability = deriveRecoverability(state, taskState, inputState);
  return deriveActions(state, taskState, inputState, recoverability, false)
    .canReply;
}

export function canAgentViewHibernate(
  snapshot: AgentViewSessionSnapshot,
): boolean {
  return deriveAgentViewPresentation(snapshot).actions.canHibernate;
}

// 【補足】保存されている sessionState（7 種）を UI 用の taskState（5 種）に集約する。
// 第 2 引数は現在未使用（先頭の `_` は未使用引数であることを示す慣習）。
// default 節の assertNever は、ユニオン型に新しい値が追加されて case が漏れた場合に
// コンパイルエラーにするための網羅性チェック（exhaustiveness check）。
function deriveTaskState(
  state: AgentViewSessionStateFile,
  _inputState: AgentViewInputState,
): AgentViewTaskState {
  switch (state.sessionState) {
    case 'starting':
    case 'working':
      return 'running';
    case 'needs_input':
      return 'waiting';
    case 'failed':
      return 'failed';
    case 'stopped':
      return 'stopped';
    case 'idle':
    case 'completed':
      return 'ready';
    default:
      return assertNever(state.sessionState);
  }
}

function deriveRuntimeState(
  processState: AgentViewProcessState,
): AgentViewRuntimeState {
  switch (processState) {
    case 'starting':
      return 'starting';
    case 'alive':
      return 'alive';
    case 'hibernating':
    case 'hibernated':
      return 'hibernated';
    case 'restarting':
      return 'restarting';
    case 'exited':
      return 'exited';
    default:
      return assertNever(processState);
  }
}

function deriveInputState(
  activity: AgentViewActivityFile | undefined,
): AgentViewInputState {
  // The explicit structured kind a worker reported is authoritative; the
  // waitingFor text rules only infer a kind the worker did not state. A
  // soft question without a waitingFor phrase must stay answerable.
  //
  // 日本語
  // ワーカーが構造化データで明示した種別を優先する。
  // waitingFor の文言から種別を推定するのは、ワーカーが種別を指定していない場合に限る。
  // inputKind が 'soft' の質問には、waitingFor の文言がなくても回答できるようにする。
  // 【補足】判定順（上から優先）:
  //   1. inputKind が 'soft' → soft_question
  //   2. waitingFor が無い → blocking なら confirmation、それ以外は none
  //   3. blocking でなく waitingFor が 'response' → soft_question
  //   4. 文言に permission/approval → permission、auth/setting → auth_or_settings、
  //      confirm → confirmation
  //   5. どれにも当たらない → blocking なら confirmation、それ以外は external_dialog
  const inputKind = activity?.inputKind;
  if (inputKind === 'soft') {
    return 'soft_question';
  }
  const waitingFor = activity?.waitingFor?.toLowerCase();
  if (!waitingFor) {
    return inputKind === 'blocking' ? 'confirmation' : 'none';
  }
  if (inputKind !== 'blocking' && waitingFor === 'response') {
    return 'soft_question';
  }
  if (waitingFor.includes('permission') || waitingFor.includes('approval')) {
    return 'permission';
  }
  if (waitingFor.includes('auth') || waitingFor.includes('setting')) {
    return 'auth_or_settings';
  }
  if (waitingFor.includes('confirm')) {
    return 'confirmation';
  }
  return inputKind === 'blocking' ? 'confirmation' : 'external_dialog';
}

// 【補足】復帰可能性の判定。アタッチ中は他クライアントが触れないよう blocked、
// プロセスが生きていれば live、起動・再起動・休止の遷移中は blocked、
// ブロッキングな入力待ち（権限承認など）は再起動すると質問が失われるため blocked【推測】、
// それ以外（終了済み・休止済み）は restartable。
function deriveRecoverability(
  state: AgentViewSessionStateFile,
  taskState: AgentViewTaskState,
  inputState: AgentViewInputState,
): AgentViewRecoverability {
  if (state.attachState === 'attached') {
    return 'blocked';
  }
  if (state.processState === 'alive') {
    return 'live';
  }
  if (
    state.processState === 'starting' ||
    state.processState === 'restarting' ||
    state.processState === 'hibernating'
  ) {
    return 'blocked';
  }
  if (taskState === 'waiting' && inputState !== 'soft_question') {
    return 'blocked';
  }
  return 'restartable';
}

function deriveGroup(
  taskState: AgentViewTaskState,
): AgentViewPresentationGroup {
  switch (taskState) {
    case 'waiting':
      return 'needs_input';
    case 'running':
      return 'working';
    case 'ready':
    case 'stopped':
    case 'failed':
      return 'completed';
    default:
      return assertNever(taskState);
  }
}

function deriveIconShape(
  runtimeState: AgentViewRuntimeState,
): AgentViewIconShape {
  if (runtimeState === 'alive' || runtimeState === 'starting') return 'alive';
  if (runtimeState === 'hibernated') return 'sleeping';
  return 'exited';
}

function deriveIconTone(taskState: AgentViewTaskState): AgentViewIconTone {
  switch (taskState) {
    case 'running':
      return 'working';
    case 'waiting':
      return 'needs_input';
    case 'ready':
      return 'ready';
    case 'stopped':
      return 'stopped';
    case 'failed':
      return 'failed';
    default:
      return assertNever(taskState);
  }
}

// 【補足】操作可否の判定。基本条件は「デタッチ状態（誰もアタッチしていない）」であること。
// - canReply: 完了/停止/失敗、または soft な質問待ちの時に返信（追加指示）可能
// - canStop: 実行中のみ
// - canRespawn: 再起動で再開できる（restartable）時のみ
// - canHibernate: ピン留めされておらず、taskState が ready（または soft な質問待ち）で
//   プロセスが生きている時に休止（プロセス停止でリソース節約）可能
function deriveActions(
  state: AgentViewSessionStateFile,
  taskState: AgentViewTaskState,
  inputState: AgentViewInputState,
  recoverability: AgentViewRecoverability,
  pinned: boolean,
): AgentViewPresentationActions {
  const detached = state.attachState === 'detached';
  const needsBlockingAnswer =
    taskState === 'waiting' && inputState !== 'soft_question';
  const canRecover = detached && recoverability !== 'blocked';
  return {
    canAttach: canRecover,
    canPeek: true,
    canReply:
      canRecover &&
      (taskState === 'ready' ||
        taskState === 'stopped' ||
        taskState === 'failed' ||
        (taskState === 'waiting' && inputState === 'soft_question')),
    canStop: detached && taskState === 'running',
    canRemove: detached,
    canRespawn: canRecover && recoverability === 'restartable',
    canHibernate:
      !pinned &&
      detached &&
      (taskState === 'ready' ||
        (taskState === 'waiting' && inputState === 'soft_question')) &&
      state.processState === 'alive',
    needsBlockingAnswer,
  };
}

// 【補足】タイトルは 表示名 → 実行時サマリー → 最初のプロンプト → 'Untitled session'
// の順に、空でない最初のものを使う（?? は null/undefined の時だけ次へ進む演算子）。
function deriveTitle(
  rosterEntry: AgentViewRosterEntry | undefined,
  launch: AgentViewLaunchFile | undefined,
  activity: AgentViewActivityFile | undefined,
): string {
  return (
    cleanText(rosterEntry?.displayName) ??
    cleanRuntimeSummary(activity?.summary) ??
    cleanText(launch?.initialPrompt) ??
    'Untitled session'
  );
}

function deriveSubtitle(
  activity: AgentViewActivityFile | undefined,
  taskState: AgentViewTaskState,
): string {
  const result = cleanText(activity?.lastResult);
  if (result) return result;
  if (taskState === 'stopped') return 'Stopped by user';
  if (taskState === 'failed') return 'Session failed';
  return '';
}

// 【補足】'Working' や 'Running ...' のような汎用的な状態表示の文言はタイトルとして
// 意味が無いので除外し、ユーザーが識別できる要約だけを残す。
function cleanRuntimeSummary(value: string | undefined): string | undefined {
  const text = cleanText(value);
  if (!text) return undefined;
  if (
    text === 'Working' ||
    text === 'Idle' ||
    text === 'Completed' ||
    text === 'Stopped' ||
    text === 'Failed' ||
    text === 'Needs Input' ||
    text.startsWith('Running ') ||
    text.startsWith('Waiting for ')
  ) {
    return undefined;
  }
  return text;
}

function cleanText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

// 【補足】経過ミリ秒を '45s' / '12m' / '3h' / '2d' のような最大単位 1 つの短い表記にする。
function formatDuration(durationMs: number): string {
  const seconds = Math.floor(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function toTime(value: Date | string): number {
  const date = value instanceof Date ? value : new Date(value);
  return date.getTime();
}

// 【補足】never 型は「値が存在し得ない」型。switch の全 case を処理済みなら
// default に来る値は never になるので、漏れがあるとここで型エラーになる。
// 実行時に想定外の値（壊れた状態ファイル等）が来た場合は例外を投げる。
function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live 音声デーモン（qwen-live）が裏で動かしている「サブエージェント」
// （harness = Qwen Code 等へ委譲したジョブ、proactive = 定期/監視タスク）の状態を一元管理する台帳。
// - packages/qwen-live/src/orchestrator/live-session.ts の LiveSession が 1 つ生成し、
//   ジョブの開始・進捗・終了のたびに upsert()/update()/append()/result() を呼ぶ。
// - 変更があると 150ms デバウンスして onChange にスナップショットを渡し、それが
//   デスクトップ側（packages/live-host のサブエージェント一覧ウィンドウ）へ送られる。
// - メモリと送信サイズを抑えるため、文字列長・イベント数・保持件数・JSON バイト数に上限を設け、
//   古い終了済みタスクは詳細を捨てて「件数（archived）」だけ残す。
import { stripControlSequences, tailSlice } from '../adaptor/adaptor-utils.js';
import {
  MAX_SUBAGENT_TASKS,
  MAX_SUBAGENTS_SNAPSHOT_BYTES,
  type SubagentActivity,
  type SubagentStatus,
  type SubagentTask,
  type SubagentsPage,
  type SubagentsSnapshot,
} from './types.js';

// 【補足】終了状態（terminal status）の集合。ここに入ったタスクは原則それ以上状態が変わらない
// （例外: 'interrupted' は再開されて別の終了状態へ遷移できる。下の upsert/update の判定参照）。
const TERMINAL = new Set<SubagentStatus>([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
// 【補足】タスクごとに保持する出力テキストの最大文字数（超えた分は先頭を捨てて末尾を残す）。
const OUTPUT_CHARS = 16_384;
// 【補足】詳細を保持しておく終了済みタスクの最大件数。超えた古いものは archiveTerminal() で件数だけに畳む。
const MAX_TERMINAL_DETAILS = 32;
// Management decorates page rows after capture with bounded action metadata.
// 管理側（live-session.ts）はページ取得後に各行へ上限付きの操作用メタデータ（canStop や permissions 等）を
// 付け足すので、その分（1 タスクあたり 256 バイト × 最大件数）を予め差し引いた予算にしている。
const SNAPSHOT_BYTES = MAX_SUBAGENTS_SNAPSHOT_BYTES - MAX_SUBAGENT_TASKS * 256;

// 【補足】ANSI エスケープ等の制御シーケンスを除去し、max 文字を超えたら末尾側（最新部分）だけを残す。
// サブエージェントの出力は端末向けの色コードを含みうるため、UI に表示する前に必ず通す。
function clean(value: string, max: number): string {
  const text = stripControlSequences(value);
  return text.length > max ? tailSlice(text, max) : text;
}

// 【補足】サブエージェント台帳本体。データは 3 層で持つ:
// 1. states: 全タスク（詳細を捨てたものを除く）の id → 状態。件数集計に使う軽量な索引。
// 2. details: UI に表示する詳細（出力・イベント履歴など）。終了済みは最大 MAX_TERMINAL_DETAILS 件。
// 3. archived / archivedCount: 詳細も状態も捨てた終了済みタスクの「件数だけ」の累計。
// revision は変更のたびに増える版番号で、受信側が古いスナップショットを捨てる判定に使う。
export class SubagentsLedger {
  private readonly states = new Map<string, SubagentStatus>();
  // 【補足】ユーザー指示で作られた監視型 proactive タスク（source が 'timer' 以外）の id 集合。
  // これらは「cancelled = 監視を止めた = 正常終了」とみなし completed として数える。
  private readonly monitors = new Set<string>();
  private readonly details = new Map<string, SubagentTask>();
  private revision = 0;
  private readonly archived: SubagentsSnapshot['counts'] = {
    running: 0,
    completed: 0,
    needsAttention: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  };
  private archivedCount = 0;
  // 【補足】onChange 通知のデバウンス用タイマー。ReturnType<typeof setTimeout> は
  // Node（Timeout オブジェクト）とブラウザ（number）の差を吸収する型の書き方。
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  // 【補足】onChange はスナップショット変化時のコールバック（任意）。
  // `private readonly` 付きコンストラクタ引数は、宣言と代入を兼ねる TypeScript の省略記法（parameter property）。
  constructor(
    private readonly onChange?: (snapshot: SubagentsSnapshot) => void,
  ) {}

  // 【補足】タスクの新規登録または全体上書き。activity/output/events は省略可（既存値か空で補う）。
  // 型の Omit<…> & Partial<Pick<…>> は「その 3 項目だけ任意にした SubagentTask」という意味。
  // live-session.ts でジョブ開始時（harness / proactive）に呼ばれる。
  upsert(
    value: Omit<SubagentTask, 'activity' | 'output' | 'events'> &
      Partial<Pick<SubagentTask, 'activity' | 'output' | 'events'>>,
  ): void {
    if (this.closed) return;
    const previous = this.details.get(value.id);
    const previousState = this.states.get(value.id);
    // Every producer registers an active task before its terminal transition.
    // A terminal-only replay after detail eviction must not count it again.
    //
    // 日本語
    // どの呼び出し元も、終了状態にする前に必ず「実行中」のタスクとして登録する。
    // そのため、詳細を追い出した（archived に畳んだ）後に終了状態だけが再送されてきても、
    // 二重に数えないよう無視する。
    if (!previousState && TERMINAL.has(value.status)) return;
    // 【補足】終了済みタスクを別の状態に戻すのは禁止。ただし 'interrupted'（中断）からは
    // 実行中へ再開できる（別の終了状態へ直接変わるのは不可）。
    if (
      previousState &&
      previousState !== value.status &&
      TERMINAL.has(previousState) &&
      (previousState !== 'interrupted' || !TERMINAL.has(value.status))
    )
      return;
    // 【補足】既定値 → 既存の詳細 → 今回の値 の順にスプレッドで重ね、後勝ちで合成する
    // （Java の Builder で既存値をコピーしてから上書きするイメージ）。文字列は上限付きで正規化する。
    const task: SubagentTask = {
      activity: '',
      output: '',
      events: [],
      ...previous,
      ...value,
      title: clean(value.title, 240),
      request: clean(value.request, 4096),
    };
    if (task.backend) task.backend = clean(task.backend, 256);
    if (task.sessionId) task.sessionId = clean(task.sessionId, 256);
    if (task.source) task.source = clean(task.source, 256);
    task.activity = clean(task.activity, 1024);
    if (task.output.length > OUTPUT_CHARS) task.outputTruncated = true;
    task.output = clean(task.output, OUTPUT_CHARS);
    task.events = task.events.slice(-24).map((event) => ({
      ...event,
      text: clean(event.text, 1024),
    }));
    this.states.set(task.id, task.status);
    if (task.kind === 'proactive' && task.source !== 'timer')
      this.monitors.add(task.id);
    else this.monitors.delete(task.id);
    this.details.set(task.id, task);
    this.trimDetails();
    this.changed();
  }

  // 【補足】既存タスクの一部項目（状態・進捗表示・通知状態など）を更新し、任意で履歴イベントを 1 件追加する。
  // 未登録の id は無視。詳細が既に追い出されている場合は、状態だけ更新して archived に畳む。
  update(
    id: string,
    patch: Partial<
      Pick<
        SubagentTask,
        | 'status'
        | 'activity'
        | 'notification'
        | 'pendingNotifications'
        | 'triggerCount'
        | 'remainingSec'
      >
    >,
    event?: Omit<SubagentActivity, 'at'>,
  ): void {
    if (this.closed || !this.states.has(id)) return;
    // 【補足】末尾の `!` は「undefined ではない」と型チェッカーに伝える非 null 表明（直前の has で保証済み）。
    const previousState = this.states.get(id)!;
    if (
      patch.status &&
      previousState !== patch.status &&
      TERMINAL.has(previousState) &&
      (previousState !== 'interrupted' || !TERMINAL.has(patch.status))
    )
      return;
    if (patch.status) this.states.set(id, patch.status);
    const task = this.details.get(id);
    if (task) {
      Object.assign(task, patch, { updatedAt: Date.now() });
      if (patch.activity !== undefined)
        task.activity = clean(patch.activity, 1024);
      if (event) this.pushEvent(task, event);
    }
    if (!task) this.archiveTerminal(id);
    this.trimDetails();
    this.changed();
  }

  // 【補足】実行中タスクにストリーミング出力を追記する。live-session.ts がサブエージェントの
  // メッセージ断片・ツール実行概要などを受け取るたびに呼ぶ。
  // kind が 'message' ならそのまま連結（トークン断片をつなげる）、それ以外は 1 行として改行付きで追加。
  append(id: string, kind: SubagentActivity['kind'], text: string): void {
    if (this.closed) return;
    const task = this.details.get(id);
    if (!task || TERMINAL.has(task.status)) return;
    const safe = stripControlSequences(text);
    if (!safe) return;
    const combined =
      kind === 'message'
        ? task.output + safe
        : `${task.output}${task.output ? '\n' : ''}${safe}\n`;
    if (combined.length > OUTPUT_CHARS) task.outputTruncated = true;
    task.output = clean(combined, OUTPUT_CHARS);
    task.activity = clean(safe.trim(), 1024);
    task.updatedAt = Date.now();
    this.pushEvent(task, { kind, text: safe });
    this.changed();
  }

  // 【補足】タスクの最終結果を記録する。出力欄を結果テキストで置き換え、状態を status にする。
  // 既に終了済み（'interrupted' 以外）なら何もしない。
  result(id: string, status: SubagentStatus, text: string): void {
    const previous = this.states.get(id);
    if (
      this.closed ||
      (previous && TERMINAL.has(previous) && previous !== 'interrupted')
    )
      return;
    const task = this.details.get(id);
    if (task && text) {
      const safe = stripControlSequences(text);
      task.output = clean(safe, OUTPUT_CHARS);
      task.outputTruncated = safe.length > OUTPUT_CHARS;
    }
    this.update(id, { status, activity: text }, { kind: 'status', text });
  }

  snapshot(): SubagentsSnapshot {
    return this.page().snapshot;
  }

  // 【補足】台帳自体は変えずに変更通知だけ発火させる。live-session.ts が権限要求の増減など
  // スナップショットに後付けする情報が変わったときに呼ぶ。
  touch(): void {
    if (!this.closed) this.changed();
  }

  // 【補足】structuredClone でディープコピーを返す。呼び出し側が書き換えても台帳内部に影響しない。
  get(id: string): SubagentTask | undefined {
    const task = this.details.get(id);
    return task ? structuredClone(task) : undefined;
  }

  // 【補足】結果を回収（join）済みの harness ジョブを、件数集計にも残さず完全に忘れる。
  // live-session.ts でジョブ結果を会話へ取り込んだ後に呼ばれる。
  forgetJoinedTask(id: string): void {
    if (this.closed || !this.states.has(id)) return;
    this.details.delete(id);
    this.states.delete(id);
    this.monitors.delete(id);
    this.changed();
  }

  // 【補足】UI 表示用の 1 ページ分を組み立てる（live-session.ts の 'list' 制御要求から呼ばれる）。
  // 手順:
  // 1. archived の累計に現存タスクの状態を足して各カテゴリの件数を出す。
  // 2. 実行中を先、その中で新しい順に並べ、offset から最大 MAX_SUBAGENT_TASKS 件をコピーで切り出す。
  // 3. JSON サイズが SNAPSHOT_BYTES を超える間、末尾の行から出力・履歴を削って縮める。
  // 4. それでも超えるなら行ごと捨て、omitted（省略件数）を増やす。
  // selectedId が指定されれば、そのタスクの完全な詳細を selected として別に添える。
  page(offset = 0, selectedId?: string): SubagentsPage {
    const counts: SubagentsSnapshot['counts'] = { ...this.archived };
    for (const [id, status] of this.states) {
      const completed =
        status === 'completed' ||
        (status === 'cancelled' && this.monitors.has(id));
      if (!TERMINAL.has(status)) counts.running += 1;
      if (completed) counts.completed += 1;
      if (status === 'failed') counts.failed += 1;
      if (status === 'cancelled' && !completed) counts.cancelled += 1;
      if (status === 'interrupted') counts.interrupted += 1;
      if (status === 'waiting') counts.needsAttention += 1;
    }
    const sorted = [...this.details.values()].sort(
      (a, b) =>
        Number(TERMINAL.has(a.status)) - Number(TERMINAL.has(b.status)) ||
        b.createdAt - a.createdAt ||
        a.id.localeCompare(b.id),
    );
    const boundedOffset = Math.min(
      Number.isSafeInteger(offset) && offset >= 0 ? offset : 0,
      Math.max(0, sorted.length - 1),
    );
    const tasks = sorted
      .slice(boundedOffset, boundedOffset + MAX_SUBAGENT_TASKS)
      .map((task) => structuredClone(task));
    const snapshot: SubagentsSnapshot = {
      revision: this.revision,
      counts,
      tasks,
      omitted: this.archivedCount + this.states.size - tasks.length,
    };
    // Trim terminal details before active ones; count every logical task even
    // when long Unicode/escaped output makes the retained view smaller.
    //
    // 日本語
    // 終了済みタスクの詳細から先に削る（並び順で後ろにあるため、末尾から削ればそうなる）。
    // 長いマルチバイト文字やエスケープされる出力のせいで表示できる行が減っても、
    // 論理的なタスクは omitted を含めてすべて件数に数える。
    for (
      let index = tasks.length - 1;
      this.bytes(snapshot) > SNAPSHOT_BYTES && index >= 0;
      index -= 1
    ) {
      const task = tasks[index]!;
      task.output = '';
      task.outputTruncated = true;
      task.events = [];
      task.request = clean(task.request, 512);
    }
    while (this.bytes(snapshot) > SNAPSHOT_BYTES && tasks.length) {
      tasks.pop();
      snapshot.omitted += 1;
    }
    const selected = selectedId ? this.get(selectedId) : undefined;
    return {
      snapshot,
      offset: boundedOffset,
      total: sorted.length,
      ...(selected ? { selected } : {}),
    };
  }

  dispose(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  // 【補足】タスクの履歴イベントを追加する（最大 24 件）。
  // 連続する 'message' は 1 件にまとめ、直前と同種・同文のイベントは重複として捨てる。
  private pushEvent(
    task: SubagentTask,
    event: Omit<SubagentActivity, 'at'>,
  ): void {
    const text = clean(event.text, 1024);
    const last = task.events.at(-1);
    if (event.kind === 'message' && last?.kind === 'message') {
      last.text = clean(last.text + text, 1024);
      last.at = Date.now();
    } else if (last?.kind !== event.kind || last.text !== text) {
      task.events.push({ at: Date.now(), kind: event.kind, text });
      if (task.events.length > 24) task.events.shift();
    }
  }

  // 【補足】終了済みタスクの詳細が MAX_TERMINAL_DETAILS 件を超えたら、更新が古いものから詳細を捨てて
  // archived の件数へ畳む。slice(0, -N) は「末尾 N 件を除いた先頭部分」= 古い超過分。
  private trimDetails(): void {
    const terminal = [...this.details.values()]
      .filter((task) => TERMINAL.has(task.status))
      .sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));
    for (const removed of terminal.slice(0, -MAX_TERMINAL_DETAILS)) {
      this.details.delete(removed.id);
      this.archiveTerminal(removed.id);
    }
  }

  // 【補足】終了済みタスクを states/monitors からも消し、カテゴリ別の累計件数だけ残す。
  private archiveTerminal(id: string): void {
    const state = this.states.get(id);
    if (!state || !TERMINAL.has(state)) return;
    const completed =
      state === 'completed' || (state === 'cancelled' && this.monitors.has(id));
    this.states.delete(id);
    this.monitors.delete(id);
    this.archivedCount += 1;
    if (completed) this.archived.completed += 1;
    if (state === 'failed') this.archived.failed += 1;
    if (state === 'cancelled' && !completed) this.archived.cancelled += 1;
    if (state === 'interrupted') this.archived.interrupted += 1;
  }

  // 【補足】revision を進め、150ms のデバウンスで onChange を 1 回だけ呼ぶ。ストリーミング出力のように
  // 短時間に大量の更新が来ても、UI への送信は間引かれる。unref() はこのタイマーが
  // Node プロセスの終了を妨げないようにする指定（`?.` はブラウザ環境で unref が無い場合の保険）。
  private changed(): void {
    this.revision += 1;
    if (!this.onChange || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.closed) this.onChange?.(this.snapshot());
    }, 150);
    this.timer.unref?.();
  }

  // 【補足】スナップショットを JSON 化したときの UTF-8 バイト数（文字数ではない点に注意）。
  private bytes(snapshot: SubagentsSnapshot): number {
    return Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  }
}

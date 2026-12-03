/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Fold tests for the premature-done fix: `segment-end` (core `finished`)
 * closes the streaming assistant block but keeps tools running and the turn
 * in flight; only `done` settles open tools.
 *
 * 日本語
 * 「早すぎる完了（premature done）」修正のための畳み込み（fold）テスト。`segment-end`（core の `finished`）は
 * ストリーミング中のアシスタント発話ブロックを閉じるが、ツールは実行中のまま、ターンも進行中のまま残す。
 * 開いているツールを確定させるのは `done` だけである。
 */

// 【補足】このファイルの役割: live-session-model.ts の foldLiveEvent() などのテスト。
// foldLiveEvent(items, event) は「現在の表示アイテム配列」と「ストリームイベント 1 件」から次の配列を返す
// 純粋関数（React の reducer、あるいは Java の Stream.reduce に渡す関数に近い）。
// イベントは event-adapter.ts が core（LLM 応答・ツール実行）のストリームから作り、
// live-turn.ts がターン中に 1 件ずつ畳み込んで画面のトランスクリプトを更新する。
// 検証の観点:
//   - テキスト/思考（thinking）のストリーミング差分の連結と、ブロックの開始・終了
//   - ツールカードの状態遷移（実行中 → 承認待ち → 承認/拒否 → 完了/スキップ）
//   - サブエージェント（task）カード、リトライのカウントダウン、エラー/警告/情報行
//   - 各アイテムに紐づく「正規（canonical）履歴」（ink 版と共通の HistoryItem）の生成。
//     これはチェックポイント保存・巻き戻し・セッション再開で使うため、表示と別に正しさが必要。
//   - ゴールカードの説明文生成（describeGoalCard / describeLegacyGoalCard）
// 多くのテストは「元の配列を変更せず新しい配列を返す（イミュータブル）」前提で toBe（同一参照）も使う。

import { describe, it, expect, vi } from 'vitest';
import {
  describeGoalCard,
  describeLegacyGoalCard,
  foldLiveEvent,
  snapshotCanonicalHistory,
  allocateCanonicalHistoryId,
  type LiveAssistantItem,
  type LiveHistoryItem,
  type LiveToolItem,
} from './live-session-model.js';
import type { OpenTuiStreamEvent, GoalSnapshotLike } from './event-adapter.js';
import { ICON } from '../constants.js';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import { ToolCallStatus } from '../types.js';
import { projectHistoryToStreamEvents } from './item-projection.js';
import type { HistoryItem as CanonicalHistoryItem } from '../types.js';

// 【補足】以下はテスト用の初期アイテムを作るヘルパー。
// assistant: ストリーミング中（streaming: true）のアシスタント発話ブロック。
const assistant = (text: string): LiveHistoryItem => ({
  kind: 'assistant',
  id: 'as1',
  text,
  streaming: true,
});

// 【補足】runningTool: 実行中（done: false）のツールカード。
const runningTool = (id = 'tool1'): LiveToolItem => ({
  kind: 'tool',
  id,
  tool: 'run_shell_command',
  title: 'run_shell_command',
  output: '',
  done: false,
});

// 【補足】waitingTool: ユーザーの承認待ち（confirm: 'pending'）のツールカード。
// `...runningTool(id)` はスプレッド構文で、オブジェクトのフィールドをコピーしてから confirm を追加している。
const waitingTool = (id = 'tool1'): LiveToolItem => ({
  ...runningTool(id),
  confirm: 'pending',
});

// 【補足】ユーザー発話アイテムの同一性（重複排除と、同じ履歴 ID による上書き）の検証。
describe('identified user history', () => {
  // 【補足】スラッシュコマンド '/x' は最初「モデル未送信」として記録され、その後コマンドがプロンプトを
  // モデルへ送ると同じ historyId で sentToModel: true として再度届く。間に info 行が挟まっていても、
  // 新しい行を追加せず元の行をその場で更新する（表示 ID も維持）ことを確認する。
  // canonicalPending: false は正規履歴アイテムが確定済みであることを示す。
  it('updates an invocation in place even after its command output', () => {
    let items = foldLiveEvent([], {
      type: 'user',
      text: '/x',
      historyId: 7,
      sentToModel: false,
    });
    const id = items[0].id;
    items = foldLiveEvent(items, { type: 'info', text: 'Preparing' });
    items = foldLiveEvent(items, {
      type: 'user',
      text: '/x',
      historyId: 7,
      promptId: 'p1',
      sentToModel: true,
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      kind: 'user',
      id,
      historyId: 7,
      text: '/x',
      promptId: 'p1',
      sentToModel: true,
      canonicalHistoryItem: {
        id: 7,
        type: 'user',
        text: '/x',
        promptId: 'p1',
        sentToModel: true,
      },
      canonicalPending: false,
    });
    expect(items[1]).toMatchObject({ kind: 'info', text: 'Preparing' });
  });

  // 【補足】同じ文言でも promptId が違えば別のターンなので 2 行残す。同じ promptId の繰り返し（エコー）は
  // 無視し、配列をそのまま（同一参照 toBe）返す。
  it('retains equal text from distinct turns but deduplicates a repeated echo', () => {
    let items = foldLiveEvent([], {
      type: 'user',
      text: 'again',
      promptId: 'p1',
    });
    items = foldLiveEvent(items, {
      type: 'user',
      text: 'again',
      promptId: 'p2',
    });
    expect(items).toHaveLength(2);
    expect(
      foldLiveEvent(items, { type: 'user', text: 'again', promptId: 'p2' }),
    ).toBe(items);
  });
});

// 【補足】segment-end: LLM の 1 回の応答（ストリーム）が終わったことを示す。ただしツール呼び出しがあれば
// その実行と次の LLM 呼び出しが続くので、ターン自体はまだ終わっていない。
// ここでツールまで完了扱いにしてしまうのが「早すぎる完了」バグだった。
describe('foldLiveEvent segment-end (finished parity)', () => {
  it('closes the streaming assistant block', () => {
    const items = foldLiveEvent([assistant('hello')], { type: 'segment-end' });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
  });

  it('does NOT settle running tools', () => {
    const items = foldLiveEvent([assistant('x'), runningTool()], {
      type: 'segment-end',
    });
    const tool = items.find((i) => i.kind === 'tool');
    expect(tool).toMatchObject({ done: false });
  });

  it('does NOT settle pending approvals', () => {
    const items = foldLiveEvent([waitingTool()], { type: 'segment-end' });
    expect(items[0]).toMatchObject({ done: false, confirm: 'pending' });
  });

  // 【補足】閉じたブロックに追記せず、次のテキスト差分（delta）は新しいアシスタントブロックとして始まる。
  it('lets the next text delta start a fresh assistant block', () => {
    let items = foldLiveEvent([assistant('first')], { type: 'segment-end' });
    items = foldLiveEvent(items, { type: 'text', delta: 'second' });
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({
      kind: 'assistant',
      text: 'second',
      streaming: true,
    });
  });
});

// 【補足】tool-description: スケジューラがツール呼び出しの説明文（例: 「./pkg で npm test を実行」）を
// 計算し終えたときに届く。既存のツールカードに上書きで付け加える。
describe('foldLiveEvent tool-description (invocation getDescription, R1-104)', () => {
  it('overlays the real description onto the running tool item', () => {
    const items = foldLiveEvent([runningTool('t9')], {
      type: 'tool-description',
      id: 't9',
      description: 'Running `npm test` in ./pkg',
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'tool',
      id: 't9',
      description: 'Running `npm test` in ./pkg',
    });
  });

  // 【補足】対応するカードが無い呼び出し ID の説明は捨てる（新しいカードを勝手に作らない）。
  it('ignores descriptions for unknown call ids', () => {
    const items = foldLiveEvent([runningTool('t1')], {
      type: 'tool-description',
      id: 'missing',
      description: 'orphan',
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 't1' });
    expect((items[0] as LiveToolItem).description).toBeUndefined();
  });
});

// 【補足】done: ターン全体の終了（ユーザーの中断を含む）。まだ開いているものをすべて確定させる。
describe('foldLiveEvent done (turn end)', () => {
  // 【補足】結果が届かないまま終わったツールは「skipped（スキップ）」として完了扱いにする。
  // これが無いと実行中スピナーが永遠に回り続ける。
  it('settles open tools as skipped at true turn end', () => {
    const items = foldLiveEvent([runningTool()], { type: 'done' });
    expect(items[0]).toMatchObject({
      kind: 'tool',
      done: true,
      summary: 'skipped',
    });
  });

  // 【補足】承認待ちのままターンが終わった（例: Esc で中断）ツールは拒否扱いにする。
  it('marks pending approvals rejected', () => {
    const items = foldLiveEvent([waitingTool()], { type: 'done' });
    expect(items[0]).toMatchObject({ done: true, confirm: 'rejected' });
  });
});

// 【補足】confirm-resolved: ユーザーが承認ダイアログで承認/拒否したことを反映する。
// この時点ではまだツールは完了していない（done: false）。実行結果は別のイベントで届く。
describe('foldLiveEvent confirm-resolved (outcome parity, R1-18)', () => {
  it('records a rejected resolution and clears the pending marker', () => {
    const items = foldLiveEvent([waitingTool()], {
      type: 'confirm-resolved',
      id: 'tool1',
      outcome: 'rejected',
    });
    expect(items[0]).toMatchObject({ confirm: 'rejected', done: false });
  });

  it('records an approved resolution and clears the pending marker', () => {
    const items = foldLiveEvent([waitingTool()], {
      type: 'confirm-resolved',
      id: 'tool1',
      outcome: 'approved',
    });
    expect(items[0]).toMatchObject({ confirm: 'approved', done: false });
  });

  // 【補足】既に決着済み（approved）のカードに後から届いた解決イベントは無視する（状態を巻き戻さない）。
  it('leaves an already-resolved card untouched', () => {
    const items = foldLiveEvent([{ ...waitingTool(), confirm: 'approved' }], {
      type: 'confirm-resolved',
      id: 'tool1',
      outcome: 'rejected',
    });
    expect(items[0]).toMatchObject({ confirm: 'approved' });
  });
});

// 【補足】tool-queued: 承認済みだが、同じバッチ内に他の承認待ちがあるため開始を待っている状態。
// ink と同じく実行中ではなく待機中の記号で描くために queued フラグを持つ。
describe('foldLiveEvent tool-queued (approved but not started)', () => {
  it('records the queued status and clears it again', () => {
    const queued = foldLiveEvent([{ ...waitingTool(), confirm: 'approved' }], {
      type: 'tool-queued',
      id: 'tool1',
      queued: true,
    });
    expect(queued[0]).toMatchObject({ confirm: 'approved', queued: true });
    const running = foldLiveEvent(queued, {
      type: 'tool-queued',
      id: 'tool1',
      queued: false,
    });
    expect(running[0]).toMatchObject({ queued: false });
  });

  it('ignores a status for a call with no card', () => {
    const items = foldLiveEvent([assistant('hi')], {
      type: 'tool-queued',
      id: 'tool1',
      queued: true,
    });
    expect(items).toHaveLength(1);
  });
});

// 【補足】サブエージェント（Task ツールで起動される子エージェント）の進捗カード。
// task-start でカードを開き、task-progress で進捗行を追加し、task-end でカードを取り除く
// （完了後の結果はツールカード側に表示されるため）。
describe('foldLiveEvent task card (subagent roster parity)', () => {
  const started = foldLiveEvent([assistant('hi')], {
    type: 'task-start',
    id: 's1',
    name: 'researcher',
    description: 'bench frames',
  });

  it('opens a card and appends progress lines', () => {
    const items = foldLiveEvent(started, {
      type: 'task-progress',
      id: 's1',
      line: '↳ grep',
    });
    expect(items[1]).toMatchObject({
      kind: 'task',
      name: 'researcher',
      progress: ['↳ grep'],
    });
  });

  // 【補足】カードが消え、task-start 時に閉じられたアシスタントブロック（streaming: false）だけが残る。
  it('drops the card once the subagent settles', () => {
    const items = foldLiveEvent(started, { type: 'task-end', id: 's1' });
    expect(items).toEqual([{ ...assistant('hi'), streaming: false }]);
  });

  it('ignores task-end for a card that is not there', () => {
    const items = foldLiveEvent([assistant('hi')], {
      type: 'task-end',
      id: 'ghost',
    });
    expect(items).toHaveLength(1);
  });
});

// 【補足】ユーザー発話イベントの扱い。promptId（どのプロンプトか）と sentToModel（モデルに送ったか）を
// アイテムに保持し、ink の addItem と同じ重複排除ルールに従うことを検証する。
describe('foldLiveEvent user (promptId/sentToModel parity)', () => {
  // 【補足】長い貼り付けは表示上 '[Pasted Content 1200 chars]' というプレースホルダーになり、
  // 実際の本文は recallText（履歴呼び出し用）に入る。表示が同じでも本文が違えば別の発話として残し、
  // 本文まで同じ場合だけ重複として捨てることを確認する。
  it('preserves separate recall content when displayed paste placeholders match', () => {
    const event = {
      type: 'user',
      text: '[Pasted Content 1200 chars]',
      recallText: 'first body'.padEnd(1200, 'x'),
    } as const;
    let items = foldLiveEvent([], event);
    items = foldLiveEvent(items, event);
    expect(items).toHaveLength(1);
    items = foldLiveEvent(items, {
      ...event,
      recallText: 'second body'.padEnd(1200, 'y'),
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      text: event.text,
      recallText: event.recallText,
    });
    expect(items[1]).toMatchObject({
      text: event.text,
      recallText: 'second body'.padEnd(1200, 'y'),
    });
  });

  // 【補足】ユーザー行の追加時に、直前のストリーミング中のアシスタントブロックは閉じられる。
  it('carries promptId and sentToModel onto the user item (R1-16)', () => {
    const items = foldLiveEvent([assistant('hi')], {
      type: 'user',
      text: '/help',
      promptId: 'session-1########0',
      sentToModel: false,
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
    expect(items[1]).toMatchObject({
      kind: 'user',
      text: '/help',
      promptId: 'session-1########0',
      sentToModel: false,
    });
  });

  it('collapses the same user text folded twice in a row', () => {
    // ink's addItem drops a user item identical to its predecessor; steering
    // the same text twice mid-turn reaches this fold as two events.
    // ink の addItem は直前と同一のユーザーアイテムを捨てる。ターン途中で同じ文言で 2 回ステアリング
    // （実行中のエージェントへの追加指示）すると、この畳み込みには 2 つのイベントとして届く。
    const steer = {
      type: 'user',
      text: 'continue',
      sentToModel: false,
    } as const;
    let items = foldLiveEvent([], steer);
    items = foldLiveEvent(items, steer);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'user', text: 'continue' });
  });

  it('keeps two different user texts folded in a row', () => {
    let items = foldLiveEvent([], {
      type: 'user',
      text: 'first',
      sentToModel: false,
    });
    items = foldLiveEvent(items, {
      type: 'user',
      text: 'second',
      sentToModel: false,
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'user', text: 'first' });
    expect(items[1]).toMatchObject({ kind: 'user', text: 'second' });
  });
});

// 【補足】画像イベントは独立した image アイテムとして追加し、直前のアシスタントブロックを閉じる。
describe('foldLiveEvent image', () => {
  it('pushes an image item and closes the streaming assistant', () => {
    const items = foldLiveEvent([assistant('caption')], {
      type: 'image',
      mimeType: 'image/png',
      data: 'aW1hZ2U=',
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
    expect(items[1]).toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      data: 'aW1hZ2U=',
    });
  });
});

// 【補足】思考（thinking / reasoning）テキストと通常テキストが交互に届く場合の検証。
// 推論モデルは「考える → 答える → また考える」と出力することがあり、ブロックの区切りを誤ると
// 思考が回答に混ざったり、ストリーミング表示が閉じないまま残ったりする。
describe('foldLiveEvent thinking (interleaved thought bursts)', () => {
  it('settles the trailing streaming assistant before a second thought burst', () => {
    let items = foldLiveEvent([], { type: 'text', delta: 'answer start' });
    items = foldLiveEvent(items, { type: 'thinking', delta: 'reconsider' });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
    expect(items[1]).toMatchObject({ kind: 'thinking', done: false });
  });

  it('appends to an open thinking block without touching earlier items', () => {
    let items = foldLiveEvent([assistant('x')], {
      type: 'thinking',
      delta: 't1',
    });
    items = foldLiveEvent(items, { type: 'thinking', delta: ' t2' });
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ kind: 'thinking', text: 't1 t2' });
  });

  it('ends the interleaved turn with every assistant block settled', () => {
    // Adapter sequence for text → thought → text (thoughtClosed resets so
    // the second burst is a fresh thinking block): `done` settles only the
    // last item, so the first assistant block must already be closed.
    // テキスト → 思考 → テキスト に対するアダプターのイベント列（thoughtClosed がリセットされるので
    // 2 回目の思考は新しい思考ブロックになる）: `done` は最後のアイテムしか確定させないので、
    // 最初のアシスタントブロックは既に閉じていなければならない。
    let items = foldLiveEvent([], { type: 'text', delta: 'before' });
    items = foldLiveEvent(items, { type: 'thinking', delta: 'think' });
    items = foldLiveEvent(items, { type: 'thinking-end' });
    items = foldLiveEvent(items, { type: 'text', delta: 'after' });
    items = foldLiveEvent(items, { type: 'done' });
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
    expect(items[1]).toMatchObject({ kind: 'thinking', done: true });
    expect(items[2]).toMatchObject({ kind: 'assistant', streaming: false });
  });
});

// 【補足】ファイル編集ツールの結果として、構造化された差分（diff）をツールカードに保存する。
// 文字列出力（output）には手を付けず、描画側が色付き diff として表示する。
describe('foldLiveEvent tool-result diff', () => {
  it('stores the structured diff without touching text output', () => {
    let items = foldLiveEvent([], {
      type: 'tool-start',
      id: 'tool1',
      tool: 'edit',
      title: 'edit',
    });
    items = foldLiveEvent(items, {
      type: 'tool-result',
      id: 'tool1',
      display: '',
      diff: { fileDiff: '@@ -1,1 +1,1 @@\n-old\n+new', fileName: 'a.txt' },
    });
    const tool = items[0];
    if (tool.kind !== 'tool') throw new Error('expected tool item');
    expect(tool.output).toBe('');
    expect(tool.diff).toEqual({
      fileDiff: '@@ -1,1 +1,1 @@\n-old\n+new',
      fileName: 'a.txt',
    });
  });

  // 【補足】画像などを外部のビジョンモデルへ送った場合の「データが外部へ出た」旨の開示文をカードに保持する。
  // プライバシー上、ユーザーに必ず見せる必要がある情報。
  it('carries the vision-bridge egress disclosure onto the tool item (R2-3)', () => {
    let items = foldLiveEvent([], {
      type: 'tool-start',
      id: 'tool1',
      tool: 'read_file',
      title: 'read_file',
    });
    items = foldLiveEvent(items, {
      type: 'tool-result',
      id: 'tool1',
      display: '',
      visionBridgeNotice:
        'Content was sent to the vision model — your data left this machine.',
    });
    const tool = items[0];
    if (tool.kind !== 'tool') throw new Error('expected tool item');
    expect(tool.visionBridgeNotice).toBe(
      'Content was sent to the vision model — your data left this machine.',
    );
  });
});

// 【補足】シェルコマンドの出力を、ANSI エスケープ（色・太字など）を解釈済みのトークン格子（grid）として保存する。
describe('foldLiveEvent tool-result ansi', () => {
  it('stores the structured token grid without touching text output', () => {
    let items = foldLiveEvent([], {
      type: 'tool-start',
      id: 'tool1',
      tool: 'run_shell_command',
      title: 'run_shell_command',
    });
    const grid = [
      [
        {
          text: 'ok',
          bold: false,
          italic: false,
          underline: false,
          dim: false,
          inverse: false,
          fg: 'green',
          bg: '',
        },
      ],
    ];
    items = foldLiveEvent(items, {
      type: 'tool-result',
      id: 'tool1',
      display: '',
      ansi: { grid, totalLines: 30, totalBytes: 4096 },
    });
    const tool = items[0];
    if (tool.kind !== 'tool') throw new Error('expected tool item');
    expect(tool.output).toBe('');
    expect(tool.ansi).toEqual({
      grid,
      totalLines: 30,
      totalBytes: 4096,
    });
  });

  it('drops the grid when a later chunk carries plain text', () => {
    // A shell run that streams ANSI and then trips binary detection replaces
    // the grid with a plain string, and ToolCardBody prefers the grid
    // unconditionally — a stale one would hide the notice for good, including
    // in the settled card.
    // ANSI 出力をストリーミングした後にバイナリ検出に引っかかったシェル実行は、格子をプレーンな文字列に
    // 置き換える。ToolCardBody は無条件に格子を優先するので、古い格子が残ると、確定後のカードも含めて
    // その通知が永久に隠れてしまう。
    const grid = [
      [
        {
          text: 'partial',
          bold: false,
          italic: false,
          underline: false,
          dim: false,
          inverse: false,
          fg: '',
          bg: '',
        },
      ],
    ];
    let items = foldLiveEvent([], {
      type: 'tool-start',
      id: 'tool1',
      tool: 'run_shell_command',
      title: 'run_shell_command',
    });
    items = foldLiveEvent(items, {
      type: 'tool-result',
      id: 'tool1',
      display: '',
      ansi: { grid },
    });
    items = foldLiveEvent(items, {
      type: 'tool-output',
      id: 'tool1',
      output: '[Binary output detected. Halting stream...]',
    });
    const tool = items[0];
    if (tool.kind !== 'tool') throw new Error('expected tool item');
    expect(tool.ansi).toBeUndefined();
    expect(tool.output).toBe('[Binary output detected. Halting stream...]');
  });
});

// 【補足】会話履歴の圧縮結果は独立した compaction アイテムとして追加する。
describe('foldLiveEvent compaction', () => {
  it('pushes the compression row as its own history item', () => {
    const compression = {
      isPending: false,
      originalTokenCount: 1000,
      newTokenCount: 200,
      compressionStatus: 1,
    };
    const items = foldLiveEvent([assistant('hi')], {
      type: 'compaction',
      compression,
    });
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({
      kind: 'compaction',
      compression,
    });
  });
});

// 【補足】info 行（情報メッセージ）の追加と、それに対応する正規履歴アイテムの自動生成を検証。
describe('foldLiveEvent info (chat_compressed parity)', () => {
  // 【補足】historyId が無いイベントでも、正規履歴アイテム（id は自動採番）が作られる。
  // historyIsSynthetic を指定した場合だけその分類が残ることを確認する。
  it('preserves meaningful classification without a canonical history id', () => {
    expect(
      foldLiveEvent([], {
        type: 'info',
        text: 'Status',
        historyIsSynthetic: false,
      }),
    ).toEqual([
      {
        kind: 'info',
        id: expect.any(String),
        text: 'Status',
        historyIsSynthetic: false,
        canonicalHistoryItem: {
          id: expect.any(Number),
          type: 'info',
          text: 'Status',
        },
        canonicalPending: false,
      },
    ]);
    expect(foldLiveEvent([], { type: 'info', text: 'Preparing' })).toEqual([
      {
        kind: 'info',
        id: expect.any(String),
        text: 'Preparing',
        canonicalHistoryItem: {
          id: expect.any(Number),
          type: 'info',
          text: 'Preparing',
        },
        canonicalPending: false,
      },
    ]);
  });

  it('pushes the info row and settles a streaming assistant block', () => {
    const items = foldLiveEvent([assistant('partial')], {
      type: 'info',
      text: 'IMPORTANT: This conversation approached the input token limit.',
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
    expect(items[1]).toMatchObject({
      kind: 'info',
      text: 'IMPORTANT: This conversation approached the input token limit.',
    });
  });
});

// 【補足】エラー・警告・リトライ・ゴール・Stop フックなどのステータス行。ink の StatusMessage と同じく、
// それぞれ独立した行として追加し、直前のストリーミング中のブロックを閉じる。
describe('foldLiveEvent status rows (ink StatusMessage parity)', () => {
  it('pushes an error row carrying the retry hint', () => {
    const items = foldLiveEvent([assistant('x')], {
      type: 'error',
      text: 'API 429',
      hint: 'Press Ctrl+Y to retry',
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
    expect(items[1]).toMatchObject({
      kind: 'error',
      text: 'API 429',
      hint: 'Press Ctrl+Y to retry',
    });
  });

  // 【補足】リトライ（API のレート制限などで待ってから再試行する）行は、カウントダウン描画のため
  // 開始時刻 startedAt を持つ。リトライ行は一時表示なので正規履歴アイテムを持たない点にも注目。
  it('pushes a warning row and a retry row as their own items', () => {
    let items = foldLiveEvent([], {
      type: 'warning',
      text: '✕ blocked',
    });
    items = foldLiveEvent(items, {
      type: 'retry-countdown',
      attempt: 2,
      maxRetries: 3,
      delayMs: 4200,
      message: 'rate limited',
    });
    expect(items).toEqual([
      {
        kind: 'warning',
        id: expect.any(String),
        text: '✕ blocked',
        canonicalHistoryItem: {
          id: expect.any(Number),
          type: 'warning',
          text: '✕ blocked',
        },
        canonicalPending: false,
      },
      {
        kind: 'retry',
        id: expect.any(String),
        attempt: 2,
        maxRetries: 3,
        delayMs: 4200,
        message: 'rate limited',
        startedAt: expect.any(Number),
      },
    ]);
  });

  // 【補足】2 回目のリトライは行を増やさず、同じ行を新しい試行回数・待ち時間で置き換える。
  it('restarts the countdown in place on a second retry event', () => {
    let items = foldLiveEvent([], {
      type: 'retry-countdown',
      attempt: 1,
      maxRetries: 3,
      delayMs: 1000,
    });
    items = foldLiveEvent(items, {
      type: 'retry-countdown',
      attempt: 2,
      maxRetries: 3,
      delayMs: 5000,
      message: 'still limited',
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'retry',
      attempt: 2,
      maxRetries: 3,
      delayMs: 5000,
      message: 'still limited',
    });
  });

  it('clears the retry row on retry-countdown-clear (ink clearRetryCountdown)', () => {
    let items = foldLiveEvent([], {
      type: 'retry-countdown',
      attempt: 1,
      maxRetries: 3,
      delayMs: 1000,
    });
    items = foldLiveEvent(items, { type: 'retry-countdown-clear' });
    expect(items).toEqual([]);
    // No retry row → no-op.
    // リトライ行が無ければ何もしない。
    expect(foldLiveEvent(items, { type: 'retry-countdown-clear' })).toEqual([]);
  });

  // 【補足】リトライが諦められてエラーになった場合、カウントダウン行は消してからエラー行を出す。
  it('clears the retry row before pushing an error item (ink handleErrorEvent)', () => {
    let items = foldLiveEvent([], {
      type: 'retry-countdown',
      attempt: 1,
      maxRetries: 3,
      delayMs: 1000,
    });
    items = foldLiveEvent(items, {
      type: 'error',
      text: 'boom',
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'error', text: 'boom' });
  });

  it('clears the retry row when the turn ends (done)', () => {
    let items = foldLiveEvent([], {
      type: 'retry-countdown',
      attempt: 1,
      maxRetries: 3,
      delayMs: 1000,
    });
    items = foldLiveEvent(items, { type: 'done' });
    expect(items).toEqual([]);
  });

  it('pushes a goal card with the snapshot and cause', () => {
    const snapshot = {
      goal: { objective: 'ship it', status: 'active', turnCount: 2 },
      activity: 'running',
    };
    const items = foldLiveEvent([assistant('g')], {
      type: 'goal',
      snapshot,
      cause: 'create',
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
    expect(items[1]).toEqual({
      kind: 'goal',
      id: expect.any(String),
      snapshot,
      cause: 'create',
    });
  });

  it('pushes a stop-hook row with the raw message', () => {
    const items = foldLiveEvent([assistant('y')], {
      type: 'stop-hook-message',
      message: 'run the tests',
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'assistant', streaming: false });
    expect(items[1]).toMatchObject({
      kind: 'stop-hook',
      message: 'run the tests',
    });
  });

  it('pushes the U-33 user shell row after settling a streaming assistant', () => {
    const items = foldLiveEvent([assistant('thinking')], {
      type: 'user-shell',
      text: 'ls',
    });
    expect(items).toMatchObject([
      { kind: 'assistant', streaming: false },
      { kind: 'user-shell', text: 'ls' },
    ]);
  });

  // 【補足】離席中の要約・アドバイザー・Arena の各カードが、ストリームを閉じてから構造のまま追加されること。
  it('pushes the U-34 command cards structurally, settling the stream first', () => {
    const agent = {
      label: 'left',
      status: 'completed',
      durationMs: 1200,
      totalTokens: 10,
      inputTokens: 4,
      outputTokens: 6,
      toolCalls: 2,
      successfulToolCalls: 2,
      failedToolCalls: 0,
      rounds: 1,
    } as never;
    const recap = foldLiveEvent([assistant('thinking')], {
      type: 'away-recap',
      text: 'did X',
    });
    expect(recap).toMatchObject([
      { kind: 'assistant', streaming: false },
      { kind: 'away-recap', text: 'did X' },
    ]);

    const advisor = foldLiveEvent([assistant('thinking')], {
      type: 'advisor',
      text: 'Looks good',
      model: 'qwen3-max',
    });
    expect(advisor).toMatchObject([
      { kind: 'assistant', streaming: false },
      { kind: 'advisor', text: 'Looks good', model: 'qwen3-max' },
    ]);

    const arenaAgent = foldLiveEvent([assistant('thinking')], {
      type: 'arena-agent',
      agent,
    });
    expect(arenaAgent).toMatchObject([
      { kind: 'assistant', streaming: false },
      { kind: 'arena-agent', agent },
    ]);

    const arenaSession = foldLiveEvent([assistant('thinking')], {
      type: 'arena-session',
      sessionStatus: 'completed',
      task: 'do it',
      totalDurationMs: 2000,
      agents: [agent],
    });
    expect(arenaSession).toMatchObject([
      { kind: 'assistant', streaming: false },
      {
        kind: 'arena-session',
        sessionStatus: 'completed',
        task: 'do it',
        totalDurationMs: 2000,
        agents: [agent],
      },
    ]);
  });
});

// 【補足】tool-output: 実行中ツール（主にシェル）の途中出力。差分ではなく「その時点の全出力のスナップショット」が
// 届くので、追記ではなく置き換える。
describe('foldLiveEvent tool-output', () => {
  const started = () =>
    foldLiveEvent([], {
      type: 'tool-start',
      id: 'tool1',
      tool: 'run_shell_command',
      title: 'run_shell_command',
    });

  it('replaces the running card output with each snapshot', () => {
    let items = foldLiveEvent(started(), {
      type: 'tool-output',
      id: 'tool1',
      output: 'line1\n',
    });
    items = foldLiveEvent(items, {
      type: 'tool-output',
      id: 'tool1',
      output: 'line1\nline2\n',
    });
    expect(items[0]).toMatchObject({
      kind: 'tool',
      done: false,
      output: 'line1\nline2\n',
    });
  });

  // 【補足】最終結果（tool-result）がストリーミング済みの出力と同じ内容なら、2 回表示しない。
  it('holds one copy when the result repeats the streamed output', () => {
    let items = foldLiveEvent(started(), {
      type: 'tool-output',
      id: 'tool1',
      output: 'ACCEPT_TOOL_RAN\n',
    });
    items = foldLiveEvent(items, {
      type: 'tool-result',
      id: 'tool1',
      display: 'ACCEPT_TOOL_RAN\n',
    });
    expect(items[0]).toMatchObject({
      kind: 'tool',
      output: 'ACCEPT_TOOL_RAN\n',
    });
  });
});

// 【補足】リトライ時の扱い。通常の（最初からやり直す）リトライでは、失敗した試行で途中まで
// ストリーミングされた回答や開いたままのツールは捨てる（再試行で同じ内容がもう一度届くため、残すと二重になる）。
// 続きから再開する継続リトライ（isContinuation: true）では、既に受け取った内容を残して確定させる。
describe('foldLiveEvent retry-countdown fresh restart (ink parity)', () => {
  it('discards a trailing streaming assistant on a fresh retry', () => {
    const items = foldLiveEvent([assistant('half')], {
      type: 'retry-countdown',
      attempt: 1,
      maxRetries: 3,
      delayMs: 1000,
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'retry' });
  });

  it('discards trailing open tools too', () => {
    const items = foldLiveEvent([assistant('x'), runningTool()], {
      type: 'retry-countdown',
      attempt: 1,
      maxRetries: 3,
      delayMs: 1000,
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'retry' });
  });

  it('keeps the streamed content on a continuation retry', () => {
    const items = foldLiveEvent([assistant('kept')], {
      type: 'retry-countdown',
      attempt: 1,
      maxRetries: 3,
      delayMs: 1000,
      isContinuation: true,
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'assistant',
      text: 'kept',
      streaming: false,
    });
  });

  // 【補足】直前に出したエラー行（例: API 429）は、リトライのカウントダウン行で置き換える
  // （自動で再試行されるのにエラーが残ると、ユーザーが失敗したと誤解するため）。
  it('supersedes a just-pushed error row with the countdown', () => {
    let items = foldLiveEvent([], {
      type: 'error',
      text: 'API 429',
      hint: 'Press Ctrl+Y to retry',
    });
    items = foldLiveEvent(items, {
      type: 'retry-countdown',
      attempt: 1,
      maxRetries: 3,
      delayMs: 1000,
      message: 'rate limited',
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'retry',
      message: 'rate limited',
    });
  });
});

// 【補足】旧形式のゴールカード（/goal コマンドの kind 形式）は legacy フィールドに入れて goal アイテムとして追加する。
describe('foldLiveEvent goal-legacy (/goal command parity)', () => {
  it('pushes a legacy goal card with the kind-form fields', () => {
    const items = foldLiveEvent([assistant('g')], {
      type: 'goal-legacy',
      kind: 'achieved',
      condition: 'tests green',
      iterations: 2,
      durationMs: 5000,
      lastReason: 'all passed',
    });
    expect(items).toHaveLength(2);
    expect(items[1]).toEqual({
      kind: 'goal',
      id: expect.any(String),
      legacy: {
        kind: 'achieved',
        condition: 'tests green',
        iterations: 2,
        durationMs: 5000,
        lastReason: 'all passed',
      },
    });
  });
});

// 【補足】describeGoalCard: ゴールのスナップショットから、カードに表示するアイコン・色・タイトル・
// サブタイトル（ターン数・経過時間・トークン使用量）を決める。ink の GoalStateCard と同じ表示になることを検証する。
describe('describeGoalCard (ink GoalStateCard)', () => {
  const snap = (
    goal: Record<string, unknown> | null,
    activity = 'idle',
  ): GoalSnapshotLike => ({ goal, activity }) as GoalSnapshotLike;

  // 【補足】ゴールの全状態（active / paused / blocked / usage_limited / complete）と、
  // active 中の活動状態（idle / verifying / running）ごとのアイコン・色・タイトル。
  it('renders every lifecycle state', () => {
    expect(
      describeGoalCard(snap({ objective: 'o', status: 'active' })),
    ).toMatchObject({
      state: 'card',
      icon: ICON.BULLSEYE,
      color: 'accent',
      title: 'Goal active',
    });
    expect(
      describeGoalCard(snap({ objective: 'o', status: 'active' }, 'verifying')),
    ).toMatchObject({
      state: 'card',
      icon: ICON.CIRCLE_EMPTY,
      color: 'secondary',
      title: 'Goal checking',
    });
    expect(
      describeGoalCard(snap({ objective: 'o', status: 'active' }, 'running')),
    ).toMatchObject({ title: 'Goal running' });
    expect(
      describeGoalCard(snap({ objective: 'o', status: 'paused' })),
    ).toMatchObject({
      icon: '!',
      color: 'warning',
      title: 'Goal paused',
    });
    expect(
      describeGoalCard(snap({ objective: 'o', status: 'blocked' })),
    ).toMatchObject({
      icon: ICON.CROSS,
      color: 'error',
      title: 'Goal blocked',
    });
    expect(
      describeGoalCard(snap({ objective: 'o', status: 'usage_limited' })),
    ).toMatchObject({
      icon: '!',
      color: 'warning',
      title: 'Goal usage limited',
    });
    expect(
      describeGoalCard(snap({ objective: 'o', status: 'complete' })),
    ).toMatchObject({
      icon: ICON.CHECK,
      color: 'success',
      title: 'Goal complete',
    });
  });

  it('builds the subtitle from turns and active time', () => {
    expect(
      describeGoalCard(
        snap({
          objective: 'o',
          status: 'complete',
          turnCount: 2,
          activeTimeMs: 61000,
        }),
      ),
    ).toMatchObject({ subtitle: '2 turns · 1m 1s' });
  });

  // 【補足】予算（上限）がある場合は「使用量/上限」の形で表示する。単数形（1 turn）の扱いも確認。
  // 列は [ターン数, ターン上限, 経過ミリ秒, 時間上限ミリ秒, 期待するサブタイトル]。
  it.each([
    [3, 20, 723_000, 1_800_000, '3/20 turns · 12m 3s/30m'],
    [1, 20, 0, undefined, '1/20 turns'],
    [1, 1, 0, undefined, '1/1 turn'],
    [3, undefined, 723_000, undefined, '3 turns · 12m 3s'],
  ])(
    'shows turn and active-time budgets (%s/%s)',
    (turnCount, turnBudget, activeTimeMs, activeTimeBudgetMs, expected) => {
      expect(
        describeGoalCard(
          snap({
            objective: 'o',
            status: 'paused',
            turnCount,
            turnBudget,
            activeTimeMs,
            activeTimeBudgetMs,
          }),
        ),
      ).toMatchObject({ subtitle: expected });
    },
  );

  // 【補足】まだ 1 ターンも消費していなければ、上限があってもサブタイトルは出さない（null）。
  it('hides unused turn and active-time budgets', () => {
    expect(
      describeGoalCard(
        snap({
          objective: 'o',
          status: 'active',
          turnCount: 0,
          turnBudget: 20,
          activeTimeMs: 0,
          activeTimeBudgetMs: 1_800_000,
        }),
      ),
    ).toMatchObject({ subtitle: null });
  });

  it('carries spend in the subtitle, matching the ink card', () => {
    expect(
      describeGoalCard(
        snap({
          objective: 'o',
          status: 'active',
          turnCount: 2,
          activeTimeMs: 61000,
          tokensUsed: 1234,
          tokenBudget: 30_000_000,
        }),
      ),
    ).toMatchObject({ subtitle: '2 turns · 1m 1s · 1.2k/30.0m tokens' });
  });

  it('carries spend alone when the Goal has no budget', () => {
    expect(
      describeGoalCard(
        snap({
          objective: 'o',
          status: 'active',
          turnCount: 1,
          tokensUsed: 900,
        }),
      ),
    ).toMatchObject({ subtitle: '1 turn · 900 tokens' });
  });

  // 【補足】トークン使用量が未報告（tokensUsed が無い）なら、上限があっても使用量は表示しない。
  it('says nothing about spend before a turn has billed', () => {
    expect(
      describeGoalCard(
        snap({
          objective: 'o',
          status: 'active',
          turnCount: 2,
          tokenBudget: 30_000_000,
        }),
      ),
    ).toMatchObject({ subtitle: '2 turns' });
  });

  // 【補足】判定理由（lastReason）は、実行中（running）には出さず、完了・停止時や検証中だけ出す。
  it('shows the reason only off-active or verifying', () => {
    expect(
      describeGoalCard(
        snap({ objective: 'o', status: 'complete', lastReason: 'done' }),
      ),
    ).toMatchObject({ reason: 'done' });
    expect(
      describeGoalCard(snap({ objective: 'o', status: 'active' }, 'running')),
    ).toMatchObject({ reason: undefined });
  });

  // 【補足】ゴールが無い（null）とき、原因がクリア操作なら「クリアされた」表示、それ以外は非表示。
  it('clears only on cause=clear and hides otherwise', () => {
    expect(describeGoalCard(snap(null), 'clear')).toEqual({ state: 'cleared' });
    expect(describeGoalCard(snap(null))).toEqual({ state: 'hidden' });
  });
});

// 【補足】旧形式（kind 形式）のゴールカードの表示内容を決める関数の検証。
describe('describeLegacyGoalCard (ink kind form)', () => {
  // 【補足】checking（条件を満たしたか判定中）では、タイトルにターン番号を入れ、判定理由の前後空白を除去する。
  it('renders the checking form with turn label and judge reason', () => {
    expect(
      describeLegacyGoalCard({
        kind: 'checking',
        condition: 'tests green',
        iterations: 3,
        lastReason: ' not met yet ',
      }),
    ).toEqual({
      state: 'checking',
      title: 'Goal check · turn 3 · not yet met',
      condition: 'tests green',
      judgeReason: 'not met yet',
    });
  });

  it('renders every card kind with icon, color, and title', () => {
    const cases: Array<[string, string, string, string]> = [
      ['set', ICON.BULLSEYE, 'accent', 'Goal set'],
      ['achieved', ICON.CHECK, 'success', 'Goal achieved'],
      ['cleared', ICON.CIRCLE_EMPTY, 'secondary', 'Goal cleared'],
      ['failed', ICON.CROSS, 'error', 'Goal could not be achieved'],
      ['aborted', '!', 'warning', 'Goal aborted'],
      ['paused', '!', 'warning', 'Goal paused'],
    ];
    for (const [kind, icon, color, title] of cases) {
      expect(describeLegacyGoalCard({ kind, condition: 'c' })).toMatchObject({
        state: 'card',
        icon,
        color,
        title,
      });
    }
  });

  it('builds the subtitle and surfaces lastCheck on terminal kinds', () => {
    expect(
      describeLegacyGoalCard({
        kind: 'achieved',
        condition: 'c',
        iterations: 1,
        durationMs: 5000,
        lastReason: 'done',
      }),
    ).toEqual({
      state: 'card',
      icon: ICON.CHECK,
      color: 'success',
      title: 'Goal achieved',
      subtitle: '1 turn · 5s',
      condition: 'c',
      lastCheck: 'done',
    });
    // Non-terminal kinds never show lastCheck.
    // 終端でない種別（set など）は lastCheck を決して表示しない。
    expect(
      describeLegacyGoalCard({
        kind: 'set',
        condition: 'c',
        lastReason: 'nope',
      }),
    ).toMatchObject({ lastCheck: undefined });
  });
});

// 【補足】アシスタントブロックのタイムスタンプ。セッション再開時の再生では記録時刻を使い、
// ライブ時は畳み込んだ時刻を使う。ブロックの時刻は最初の差分の時刻で固定する。
describe('foldLiveEvent assistant timestamps (#76)', () => {
  const stampOf = (items: readonly LiveHistoryItem[]): number | undefined =>
    (items[0] as LiveAssistantItem).timestamp;

  it('opens the block at the replayed record time', () => {
    const items = foldLiveEvent([], {
      type: 'text',
      delta: 'hi',
      timestamp: 1_700_000_000_000,
    });
    expect(items[0]).toMatchObject({
      kind: 'assistant',
      text: 'hi',
      timestamp: 1_700_000_000_000,
    });
  });

  it('keeps the opening stamp as later deltas append to the same block', () => {
    let items = foldLiveEvent([], {
      type: 'text',
      delta: 'a',
      timestamp: 1_700_000_000_000,
    });
    items = foldLiveEvent(items, {
      type: 'text',
      delta: 'b',
      timestamp: 1_800_000_000_000,
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ text: 'ab' });
    expect(stampOf(items)).toBe(1_700_000_000_000);
  });

  it('falls back to the fold time for a live delta', () => {
    const before = Date.now();
    const items = foldLiveEvent([], { type: 'text', delta: 'live' });
    expect(stampOf(items)).toBeGreaterThanOrEqual(before);
    expect(stampOf(items)).toBeLessThanOrEqual(Date.now());
  });
});

// 【補足】再生時、1 件の正規履歴アイテムから複数の表示アイテム（例: テキスト + 画像）が展開（fanout）される。
// それらすべてが同じ元アイテム（canonicalHistoryItem）を参照し、更新時には元アイテムの展開分だけが
// 置き換わる（後続のアイテムには影響しない）ことを検証する。
// 【補足】toBe で参照の同一性まで確認しているのは、コピーではなく元オブジェクトを共有していることが
// 後で正規履歴を再構築する際の重複排除に使われるため【推測】。
describe('replayed canonical source ownership', () => {
  it('keeps text and image fanout owned by the original complete source', () => {
    const source: CanonicalHistoryItem = {
      id: 91,
      type: 'gemini',
      text: 'original',
      timestamp: 123,
      images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }],
    };
    const items = projectHistoryToStreamEvents([source], {}).reduce<
      readonly LiveHistoryItem[]
    >(foldLiveEvent, []);
    expect(items.filter((item) => item.kind === 'assistant')).toHaveLength(1);
    expect(items.filter((item) => item.kind === 'image')).toHaveLength(1);
    expect(items.every((item) => item.canonicalHistoryItem === source)).toBe(
      true,
    );
  });
  // 【補足】canonical-history-replace イベントでホストが元アイテム（id 91）を更新した場合、
  // 置き換わるのは id 91 由来の表示アイテムだけで、後続（id 92）は同じオブジェクトのまま（toBe）残る。
  it('replaces only the original source fanout without replacing its successor', () => {
    const source: CanonicalHistoryItem = { id: 91, type: 'info', text: 'old' };
    const next: CanonicalHistoryItem = {
      id: 92,
      type: 'info',
      text: 'successor',
    };
    const items = projectHistoryToStreamEvents([source, next], {}).reduce<
      readonly LiveHistoryItem[]
    >(foldLiveEvent, []);
    const updated: CanonicalHistoryItem = { ...source, text: 'new' };
    const replaced = foldLiveEvent(items, {
      type: 'canonical-history-replace',
      item: updated,
      events: projectHistoryToStreamEvents([updated], {}),
    });
    expect(replaced.map((item) => item.canonicalHistoryItem)).toEqual([
      updated,
      next,
    ]);
    expect(replaced[1]).toBe(items[1]);
  });
});

// 【補足】チェックポイント（巻き戻し用の保存点）のための正規履歴の保持を検証。
// snapshotCanonicalHistory(items) は表示アイテム列から、保存・巻き戻しに使う正規履歴（ink 互換の HistoryItem 配列）を
// 再構築する。表示上の分割や省略があっても、元の履歴が過不足なく 1 件ずつ復元されなければならない。
// canonicalOnly は「画面には出さないが正規履歴を保持するためだけのアイテム」を表す。
describe('canonical source retention for checkpoints', () => {
  // 【補足】正規履歴 → イベント列 → 表示アイテム列、という再開時と同じ経路を通すヘルパー。
  const replay = (history: CanonicalHistoryItem[]) =>
    projectHistoryToStreamEvents(history, {}).reduce<
      readonly LiveHistoryItem[]
    >((items, event) => foldLiveEvent(items, event), []);

  // 【補足】テキストと画像の 2 行に展開されても、スナップショットでは元の 1 件（同一参照）に戻ること。
  it('retains one exact source across assistant text and image fanout', () => {
    const source: CanonicalHistoryItem = {
      id: 101,
      type: 'gemini',
      text: 'answer',
      timestamp: 123,
      images: [{ mimeType: 'image/png', data: 'aGVsbG8=' }],
    };
    const items = replay([source]);
    expect(items.filter((item) => !item.canonicalOnly)).toHaveLength(2);
    expect(snapshotCanonicalHistory(items)).toEqual([source]);
    expect(snapshotCanonicalHistory(items)[0]).toBe(source);
  });

  // 【補足】ライブ時は連続するテキスト差分を 1 ブロックに連結するが、再生時は元アイテムが別なら連結しない
  // （連結すると保存し直したときに 2 件が 1 件にまとまってしまう）。
  it('does not merge adjacent streaming text from distinct canonical sources', () => {
    const first: CanonicalHistoryItem = {
      id: 102,
      type: 'gemini_content',
      text: 'first',
    };
    const second: CanonicalHistoryItem = {
      id: 103,
      type: 'gemini_content',
      text: 'second',
    };
    const items = replay([first, second]);
    expect(
      items
        .filter((item) => item.kind === 'assistant')
        .map((item) => item.text),
    ).toEqual(['first', 'second']);
    expect(
      items
        .filter((item) => item.kind === 'assistant')
        .every((item) => !item.streaming),
    ).toBe(true);
    expect(snapshotCanonicalHistory(items)).toEqual([first, second]);
  });

  // 【補足】空テキストのように表示する行が無いアイテムでも、canonicalOnly の info アイテムとして正規履歴を保持する。
  // その際 historyIsSynthetic: false を付け、ライブターンの巻き戻し処理（合成された info 行を探して消す）に
  // 誤って消されないようにする。比較用に、ホスト由来の canonical-history イベントは合成扱いになることも確認している。
  it('retains zero-render source without a visible row', () => {
    const source: CanonicalHistoryItem = {
      id: 104,
      type: 'gemini_content',
      text: '',
    };
    const items = replay([source]);
    expect(items.filter((item) => !item.canonicalOnly)).toEqual([]);
    expect(snapshotCanonicalHistory(items)).toEqual([source]);
    expect(items[0]).toMatchObject({
      kind: 'info',
      canonicalOnly: true,
      historyIsSynthetic: false,
    });
    // The existing live-turn rollback scans info.historyIsSynthetic.
    // 既存のライブターンのロールバック処理は info.historyIsSynthetic を走査する。
    const synthetic = foldLiveEvent([], {
      type: 'canonical-history',
      canonicalHistoryItem: { id: 109, type: 'info', text: '' },
    });
    expect(
      synthetic.every(
        (item) => item.kind === 'info' && (item.historyIsSynthetic ?? true),
      ),
    ).toBe(true);
    expect(
      items.every(
        (item) => item.kind === 'info' && (item.historyIsSynthetic ?? true),
      ),
    ).toBe(false);
  });

  // 【補足】元アイテムが「テキスト + 画像」から「テキストのみ」に更新された場合、古い画像行も含めて
  // 展開分をすべて置き換え、表示位置（後続アイテムより前）は保つ。
  it('replaces all old fanout on host update while retaining transcript position', () => {
    const before: CanonicalHistoryItem = {
      id: 105,
      type: 'gemini',
      text: 'old',
      images: [{ mimeType: 'image/png', data: 'aGVsbG8=' }],
    };
    const following: CanonicalHistoryItem = {
      id: 106,
      type: 'info',
      text: 'later',
    };
    const replacement: CanonicalHistoryItem = {
      id: 105,
      type: 'gemini',
      text: 'updated',
    };
    const items = foldLiveEvent(replay([before, following]), {
      type: 'canonical-history-replace',
      item: replacement,
      events: projectHistoryToStreamEvents([replacement], {}).filter(
        (event) => event.type !== 'done',
      ),
    });
    expect(snapshotCanonicalHistory(items)).toEqual([replacement, following]);
    expect(items.some((item) => item.kind === 'image')).toBe(false);
    expect(
      items
        .filter((item) => item.kind === 'assistant')
        .map((item) => item.text),
    ).toEqual(['updated']);
  });

  // 【補足】スナップショットは渡された配列だけから作られる（グローバルな状態を持たない）ことの確認。
  // セッションのリセットや別セッションへの切り替え後に、古い履歴が混ざらないため。
  it('keeps reset and rollback snapshots local to their actual item arrays', () => {
    const original: CanonicalHistoryItem = {
      id: 107,
      type: 'gemini_content',
      text: '',
    };
    const saved = replay([original]);
    const next = replay([{ id: 108, type: 'info', text: 'new session' }]);
    expect(snapshotCanonicalHistory([])).toEqual([]);
    expect(snapshotCanonicalHistory(next).map((item) => item.id)).toEqual([
      108,
    ]);
    expect(snapshotCanonicalHistory(saved)).toEqual([original]);
  });

  // 【補足】正規履歴を持たない確定済みの行があれば、黙って欠落させずに例外を投げる（fail closed）。
  // 欠けたまま保存すると巻き戻し後の会話履歴が壊れるため、早期に検出する方針。
  it('fails closed on a committed row whose native source has not been wired', () => {
    expect(() => snapshotCanonicalHistory([assistant('unowned')])).toThrow(
      'missing canonical assistant',
    );
  });

  // 【補足】history-expanded（折りたたまれた再開履歴の展開）後は suppressOnRestore（再開時非表示）を外して保存する。
  // ただし元のオブジェクトは書き換えない（イミュータブル）ことも確認する。
  it('captures expanded history without restoring its old suppression flag', () => {
    const source: CanonicalHistoryItem = {
      id: 109,
      type: 'gemini',
      text: 'restored answer',
      display: { suppressOnRestore: true },
    };
    const items = foldLiveEvent(replay([source]), { type: 'history-expanded' });
    expect(items.every((item) => !item.display?.suppressOnRestore)).toBe(true);
    expect(snapshotCanonicalHistory(items)).toEqual([
      { ...source, display: undefined },
    ]);
    expect(source.display?.suppressOnRestore).toBe(true);
  });
});

// 【補足】ライブ（その場で生成された）イベントから正規履歴アイテムを組み立てる処理の検証。
// 再生時と違い元アイテムが無いので、foldLiveEvent が ink 版と同じ形の HistoryItem を自前で作る。
describe('native canonical checkpoint source', () => {
  // 【補足】確定済み（canonicalPending でない）アイテムだけからスナップショットを作るヘルパー。
  // ストリーミング中のアイテムは内容が未確定なので保存対象外。
  const committed = (items: readonly LiveHistoryItem[]) =>
    snapshotCanonicalHistory(items.filter((item) => !item.canonicalPending));

  // 【補足】ink と同じ正規化ルールで履歴を作ることの確認:
  //   - 最初のアシスタント出力は type 'gemini'、画像を挟んだ後の続きは 'gemini_content'（継続）になる
  //   - 先頭の改行（'\nfirst'）は除去され、タイムスタンプは最初の差分のものを使う
  //   - 画像は base64 データをそのまま保持する
  //   - ストリーミング中は確定しない（最初の committed は user 1 件のみ）
  it('keeps raw text, image bytes, continuation types and the first timestamp', () => {
    let items = foldLiveEvent([], {
      type: 'user',
      text: 'typed',
      promptId: 'actual#0',
      sentToModel: true,
    });
    items = foldLiveEvent(items, {
      type: 'text',
      delta: '\nfirst',
      timestamp: 11,
    });
    items = foldLiveEvent(items, { type: 'text', delta: ' answer' });
    expect(committed(items)).toHaveLength(1);
    items = foldLiveEvent(items, {
      type: 'image',
      mimeType: 'image/png',
      data: 'raw-base64',
    });
    items = foldLiveEvent(items, { type: 'text', delta: 'after image' });
    items = foldLiveEvent(items, { type: 'segment-end' });
    expect(committed(items)).toEqual([
      {
        id: expect.any(Number),
        type: 'user',
        text: 'typed',
        promptId: 'actual#0',
        sentToModel: true,
      },
      {
        id: expect.any(Number),
        type: 'gemini',
        text: 'first answer',
        timestamp: 11,
      },
      {
        id: expect.any(Number),
        type: 'gemini_content',
        text: '',
        images: [{ mimeType: 'image/png', data: 'raw-base64' }],
      },
      { id: expect.any(Number), type: 'gemini_content', text: 'after image' },
    ]);
  });

  // 【補足】1 アイテムあたりのインライン画像には上限（MAX_INLINE_IMAGES_PER_ITEM = 4）がある。
  // 6 枚届いた場合は 4 枚を保持し、超過分（2 枚）は omittedImageCount として 1 回だけ記録する。
  it('retains image overflow count once per canonical source', () => {
    let items = foldLiveEvent([], { type: 'user', text: 'images' });
    for (let i = 0; i < 6; i++)
      items = foldLiveEvent(items, {
        type: 'image',
        mimeType: 'image/png',
        data: `raw-${i}`,
      });
    items = foldLiveEvent(items, { type: 'done' });
    const history = committed(items);
    expect(history).toHaveLength(6);
    expect(history.at(-1)).toEqual({
      id: expect.any(Number),
      type: 'gemini_content',
      text: '',
      omittedImageCount: 2,
    });
    expect(
      history
        .slice(1, 5)
        .map((item) => ('images' in item ? item.images?.[0]?.data : undefined)),
    ).toEqual(['raw-0', 'raw-1', 'raw-2', 'raw-3']);
  });

  // 【補足】思考ブロックの所要時間（durationMs）を記録する。Date.now を vi.spyOn でモックし、
  // 開始 1000ms → 終了 1250ms で 250ms になることを確認する（実時間に依存しないテストにするため）。
  // 確定前のアイテム（pending）のオブジェクトは書き換えず、新しいオブジェクトを作ることも確認する。
  // try/finally の mockRestore は、他のテストに Date.now のモックを残さないための後片付け。
  it('keeps completed thought duration and does not mutate the pending source', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const pending = foldLiveEvent([], {
        type: 'thinking',
        delta: 'raw reasoning',
      });
      expect(committed(pending)).toEqual([]);
      clock.mockReturnValue(1250);
      const complete = foldLiveEvent(pending, { type: 'thinking-end' });
      expect(committed(complete)).toEqual([
        {
          id: expect.any(Number),
          type: 'gemini_thought',
          text: 'raw reasoning',
          durationMs: 250,
        },
      ]);
      expect(pending[0].canonicalPending).toBe(true);
      expect(pending[0].canonicalHistoryItem).toMatchObject({ durationMs: 0 });
    } finally {
      clock.mockRestore();
    }
  });

  // 【補足】各種イベント（info, error, compaction, arena など）から作る正規履歴アイテムが、表示用の文字列ではなく
  // 元の構造化フィールドを保持していることを、[入力イベント, 期待する正規アイテム] の表で一括検証する。
  // 例: OpenTUI の 'compaction' は ink の 'compression'、'user-shell' は 'user_shell' に対応する。
  it('preserves native structural fields instead of reconstructing display strings', () => {
    const agent = {
      label: 'left',
      status: AgentStatus.COMPLETED,
      durationMs: 10,
      totalTokens: 8,
      inputTokens: 3,
      outputTokens: 5,
      toolCalls: 2,
      successfulToolCalls: 1,
      failedToolCalls: 1,
      rounds: 2,
      error: 'raw error',
      diff: 'raw diff',
      modifiedFiles: ['a'],
      approachSummary: 'raw approach',
    };
    const compression = {
      isPending: false,
      originalTokenCount: 1000,
      newTokenCount: 200,
      compressionStatus: 1,
    };
    const entries: Array<[OpenTuiStreamEvent, object]> = [
      [
        { type: 'info', text: 'raw info' },
        { type: 'info', text: 'raw info' },
      ],
      [
        { type: 'error', text: 'raw error', hint: 'raw hint' },
        { type: 'error', text: 'raw error', hint: 'raw hint' },
      ],
      [
        { type: 'warning', text: 'raw warning' },
        { type: 'warning', text: 'raw warning' },
      ],
      [
        { type: 'compaction', compression },
        { type: 'compression', compression },
      ],
      [
        { type: 'stop-hook-message', message: 'raw hook' },
        { type: 'stop_hook_system_message', message: 'raw hook' },
      ],
      [
        { type: 'away-recap', text: 'raw recap' },
        { type: 'away_recap', text: 'raw recap' },
      ],
      [
        { type: 'user-shell', text: 'raw shell' },
        { type: 'user_shell', text: 'raw shell' },
      ],
      [
        { type: 'advisor', text: 'raw advice', model: 'model-id' },
        { type: 'advisor', text: 'raw advice', model: 'model-id' },
      ],
      [
        { type: 'arena-agent', agent },
        { type: 'arena_agent_complete', agent },
      ],
      [
        {
          type: 'arena-session',
          sessionStatus: 'completed',
          task: 'raw task',
          totalDurationMs: 12,
          agents: [agent],
        },
        {
          type: 'arena_session_complete',
          sessionStatus: 'completed',
          task: 'raw task',
          totalDurationMs: 12,
          agents: [agent],
        },
      ],
    ];
    for (const [event, original] of entries)
      expect(committed(foldLiveEvent([], event))).toEqual([
        { ...original, id: expect.any(Number) },
      ]);
  });

  // 【補足】OpenTUI 側で採番する正規履歴 ID は負数で、既存（再開時に復元した）最小 ID よりさらに小さくする。
  // ホスト（ink 互換の履歴管理）が採番する正の ID と衝突させないため。
  it('allocates negative IDs below restored native IDs without host collisions', () => {
    expect(
      allocateCanonicalHistoryId([
        { kind: 'info', id: 'old', text: '', historyId: -10000 },
      ]),
    ).toBeLessThan(-10000);
    const items = foldLiveEvent([], { type: 'info', text: 'native' });
    expect(items[0].canonicalHistoryItem!.id).toBeLessThan(-10000);
  });
});

// 【補足】正規履歴の区切り（1 回の LLM 応答の終わり、ツール群の終端状態）の扱いを検証。
describe('canonical response and terminal boundaries', () => {
  const committed = (items: readonly LiveHistoryItem[]) =>
    snapshotCanonicalHistory(items.filter((item) => !item.canonicalPending));

  // 【補足】ユーザー発話が 1 つでも、ツール呼び出しを挟んで LLM が複数回応答すれば、segment-end ごとに
  // 別の 'gemini' アイテムとして記録する（ink 版の履歴構造と同じ）。
  it('starts a new gemini after actual finished without requiring another user', () => {
    let items = foldLiveEvent([], { type: 'user', text: 'one user' });
    items = foldLiveEvent(items, {
      type: 'text',
      delta: 'first',
      timestamp: 10,
    });
    items = foldLiveEvent(items, { type: 'segment-end' });
    items = foldLiveEvent(items, {
      type: 'text',
      delta: 'second',
      timestamp: 20,
    });
    items = foldLiveEvent(items, { type: 'segment-end' });
    expect(committed(items).filter((item) => item.type === 'gemini')).toEqual([
      { id: expect.any(Number), type: 'gemini', text: 'first', timestamp: 10 },
      { id: expect.any(Number), type: 'gemini', text: 'second', timestamp: 20 },
    ]);
  });

  // 【補足】画像の上限カウントは応答ごとにリセットされる。前の応答で 4 枚使っていても、
  // 次の応答の画像は省略されずに保持される。
  it('resets the image cap after actual finished and preserves the next raw image', () => {
    let items = foldLiveEvent([], { type: 'user', text: 'one user' });
    for (let i = 0; i < 4; i++)
      items = foldLiveEvent(items, {
        type: 'image',
        mimeType: 'image/png',
        data: `first-${i}`,
      });
    items = foldLiveEvent(items, { type: 'segment-end' });
    items = foldLiveEvent(items, {
      type: 'image',
      mimeType: 'image/png',
      data: 'next-response-raw',
    });
    items = foldLiveEvent(items, { type: 'segment-end' });
    expect(committed(items).at(-1)).toEqual({
      id: expect.any(Number),
      type: 'gemini',
      text: '',
      timestamp: expect.any(Number),
      images: [{ mimeType: 'image/png', data: 'next-response-raw' }],
    });
    expect(
      committed(items).some(
        (item) => 'omittedImageCount' in item && item.omittedImageCount,
      ),
    ).toBe(false);
  });

  // 【補足】思考中に別のアイテム（info や承認ダイアログ confirm）が割り込むと、その時点で思考ブロックを
  // 確定し所要時間を記録する。一方、再生された思考アイテムは保存済みの durationMs（789）を書き換えず、
  // 元オブジェクトをそのまま参照し続ける。
  it('settles native thought duration after a canonical-source branch, preserving replay duration', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      let items = foldLiveEvent([], {
        type: 'thinking',
        delta: 'native pending',
      });
      clock.mockReturnValue(1250);
      items = foldLiveEvent(items, {
        type: 'info',
        text: 'source branch',
        canonicalHistoryItem: { id: 1701, type: 'info', text: 'source branch' },
      });
      items = foldLiveEvent(items, {
        type: 'confirm',
        id: 'approval',
        tool: 'edit',
        title: 'approve',
      });
      const thought = items.find((item) => item.kind === 'thinking');
      expect(thought?.canonicalPending).toBe(false);
      expect(thought?.canonicalHistoryItem).toMatchObject({
        type: 'gemini_thought',
        text: 'native pending',
        durationMs: 250,
      });
      const replayed: CanonicalHistoryItem = {
        id: 1702,
        type: 'gemini_thought',
        text: 'saved',
        durationMs: 789,
      };
      let replay = projectHistoryToStreamEvents([replayed], {}).reduce<
        readonly LiveHistoryItem[]
      >((items, event) => foldLiveEvent(items, event), []);
      replay = foldLiveEvent(replay, {
        type: 'confirm',
        id: 'later',
        tool: 'edit',
        title: 'approve',
      });
      expect(
        replay.find((item) => item.kind === 'thinking')?.canonicalHistoryItem,
      ).toBe(replayed);
      expect(replayed.durationMs).toBe(789);
    } finally {
      clock.mockRestore();
    }
  });

  // 【補足】テスト用のツール群（tool_group）の正規アイテム。2 つの read_file 呼び出しが Pending 状態。
  // args や images は後で「同じ参照のまま引き継がれるか」を確認するために入れている。
  const rawGroup = (): Extract<
    CanonicalHistoryItem,
    { type: 'tool_group' }
  > => ({
    id: 1801,
    type: 'tool_group',
    batchId: 'original-batch',
    memoryReadCount: 2,
    tools: ['first', 'second'].map((callId) => ({
      callId,
      name: 'read_file',
      description: `raw ${callId}`,
      args: { file_path: `${callId}.txt`, nested: { preserve: true } },
      status: ToolCallStatus.Pending,
      resultDisplay: 'original display',
      confirmationDetails: undefined,
      images: [{ mimeType: 'image/png', data: 'original-tool-image' }],
    })),
  });
  // 【補足】2 つのツールカードを開始し、tool-history（pending: true）でスケジューラの正規アイテムを
  // 先行して紐付けた状態を作る。
  const pendingCards = (
    group: Extract<CanonicalHistoryItem, { type: 'tool_group' }>,
  ) => {
    let items = foldLiveEvent([], {
      type: 'tool-start',
      id: 'first',
      tool: 'read_file',
      title: 'first',
    });
    items = foldLiveEvent(items, {
      type: 'tool-start',
      id: 'second',
      tool: 'read_file',
      title: 'second',
    });
    return foldLiveEvent(items, {
      type: 'tool-history',
      item: group,
      pending: true,
    });
  };

  // 【補足】ユーザーが拒否した場合などスケジューラから最終の tool-history が来ず、tool-end だけが届くケース。
  // 手順:
  //   1. 1 つ目が終わっても 2 つ目が Pending なので、グループはまだ未確定（canonicalPending）
  //   2. 2 つ目も終わると、各ツールの状態を Canceled / Error に更新した新しいグループで確定する
  //   3. 元の group オブジェクトは変更されず、args や images は同じ参照を引き継ぐ（無駄なコピーをしない）
  it('settles a pre-published group when rejection supplies only tool-end events', () => {
    const group = rawGroup();
    let items = pendingCards(group);
    items = foldLiveEvent(items, {
      type: 'tool-end',
      id: 'first',
      success: false,
      summary: 'cancelled',
    });
    expect(items.every((item) => item.canonicalPending)).toBe(true);
    expect(items[0].canonicalHistoryItem).toMatchObject({
      tools: [
        { status: ToolCallStatus.Canceled },
        { status: ToolCallStatus.Pending },
      ],
    });
    items = foldLiveEvent(items, {
      type: 'tool-end',
      id: 'second',
      success: false,
      summary: 'error',
    });
    expect(items.every((item) => item.canonicalPending === false)).toBe(true);
    const expected = {
      ...group,
      tools: [
        { ...group.tools[0], status: ToolCallStatus.Canceled },
        { ...group.tools[1], status: ToolCallStatus.Error },
      ],
    };
    expect(committed(items)).toEqual([expected]);
    expect(items[0].canonicalHistoryItem).toBe(items[1].canonicalHistoryItem);
    expect(
      group.tools.every((tool) => tool.status === ToolCallStatus.Pending),
    ).toBe(true);
    expect(expected.tools[0].args).toBe(group.tools[0].args);
    expect(expected.tools[0].images).toBe(group.tools[0].images);
  });

  // 【補足】スケジューラから既に終端状態（Success）の正規アイテムが届いていれば、その後に届いた tool-end
  // （cancelled）による代替情報で上書きしない。本物の情報源を優先する。
  it('does not replace an already-terminal real scheduler source with fallback metadata', () => {
    const group = rawGroup();
    const terminal = {
      ...group,
      tools: group.tools.map((tool) => ({
        ...tool,
        status: ToolCallStatus.Success,
      })),
    };
    let items = pendingCards(group);
    items = foldLiveEvent(items, {
      type: 'tool-history',
      item: terminal,
      pending: false,
    });
    items = foldLiveEvent(items, {
      type: 'tool-end',
      id: 'first',
      success: false,
      summary: 'cancelled',
    });
    expect(committed(items)).toEqual([terminal]);
    expect(items.every((item) => item.canonicalHistoryItem === terminal)).toBe(
      true,
    );
  });
});

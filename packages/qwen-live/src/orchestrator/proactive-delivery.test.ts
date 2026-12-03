/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Injector } from './injector.js';
import type { InjectorItem, InjectorSink } from './injector.js';
// 【補足】このファイルの役割: injector.ts の Injector のうち「Proactive（能動通知）レーン」の FIFO 配信を検証する。
// Proactive 項目（監視タスクの発火通知など）は 1 件ずつ送り、その応答の生成完了（response.done）と
// Host での音声再生完了の両方がそろってから次を送る、という 1 件 1 サイクルの約束を守るかを見る。
// これが崩れると、通知の読み上げが重なる・順番が入れ替わる・ユーザーの発話への応答に割り込む、
// といった音声会話の破綻につながる。呼び出し元の実運用は live-session.ts（LiveSession）。
// 【補足】injector.ts の既定値と同じ静寂待ち時間（再生完了後、この ms だけ静かになってから次を注入する）。

const QUIET_GAP_MS = 800;

// 【補足】注入先（sink）の偽物。Realtime API へ送る代わりに、呼ばれたテキストを種類ごとに記録して常に成功を返す。
// TypeScript の implements は Java と同じくインターフェースの実装宣言（構造的型付けなので省略しても型は合うが、明示している）。
class FakeSink implements InjectorSink {
  readonly contextCalls: string[] = [];
  readonly speechCalls: string[] = [];
  readonly proactiveCalls: string[] = [];

  injectContext(text: string): boolean {
    this.contextCalls.push(text);
    return true;
  }

  injectSpeech(text: string): boolean {
    this.speechCalls.push(text);
    return true;
  }

  injectProactive(text: string): boolean {
    this.proactiveCalls.push(text);
    return true;
  }
}

// 【補足】連番付きの Proactive 項目を作るヘルパー。deliveryId は再試行・中断の対象を特定するキーになる。
function proactive(sequence: number): InjectorItem {
  return {
    kind: 'proactive',
    context: `[PROACTIVE ${sequence}] context ${sequence}`,
    deliveryId: `delivery_${sequence}`,
  };
}

let sink: FakeSink;
let injector: Injector;

// 【補足】各テスト前に偽タイマーで時刻を固定し、新しい sink と Injector を作る。now を Date.now に繋ぐことで、
// vi.advanceTimersByTime() で進めた仮想時刻が静寂待ちの判定にも反映される。
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  sink = new FakeSink();
  injector = new Injector({ sink, now: () => Date.now() });
});

afterEach(() => {
  injector.dispose();
  vi.useRealTimers();
});

describe('Injector proactive FIFO lane', () => {
  // 【補足】ユーザーの発話が確定（input commit）してから、それに対する直接応答（direct response）が始まるまでの
  // 「すき間」に Proactive 項目を割り込ませないこと。割り込むと、ユーザーへの返事より先に通知が読み上げられてしまう。
  // 直接応答の生成・再生が終わり、静寂待ちが過ぎてから初めて配信されることを確認する。
  it('does not enter the input-commit to direct-response acknowledgement gap', () => {
    injector.noteSpeechStarted();
    injector.enqueue(proactive(1));

    injector.noteInputCommitted(true);
    expect(sink.proactiveCalls).toEqual([]);

    injector.noteResponseCreated('direct');
    injector.notePlaybackStarted();
    injector.noteResponseDone('direct');
    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(QUIET_GAP_MS);

    expect(sink.proactiveCalls).toEqual(['[PROACTIVE 1] context 1']);
  });

  // 【補足】古い直接応答の完了イベントが、その後に始まった新しいユーザーターン（応答待ち状態）を誤って解除しないこと。
  // 手順: 応答中にユーザーが話し始めて入力確定 → 古い応答が done になっても未送信のまま →
  // 新しいユーザーターンへの応答が作られ完了して初めて配信される。
  it('does not clear a newer pending user turn when the old response completes', () => {
    injector.noteResponseCreated('direct');
    injector.noteSpeechStarted();
    injector.noteInputCommitted(true);
    injector.enqueue(proactive(1));
    injector.noteResponseDone('direct');
    expect(sink.proactiveCalls).toEqual([]);
    injector.noteResponseCreated('direct');
    injector.noteResponseDone('direct');
    expect(sink.proactiveCalls).toEqual(['[PROACTIVE 1] context 1']);
  });

  // 【補足】Proactive は同時に 1 件だけ送られ、次の項目は「応答完了」と「再生完了＋静寂待ち 800ms」の両方を満たすまで待つこと。
  // response.done だけでは不十分（再生中に次を送ると読み上げが重なる）。再生完了後 799ms では未送信、800ms で送信。
  it('submits only one proactive item and waits for response and playback completion before the next', () => {
    injector.enqueue(proactive(1));
    injector.enqueue(proactive(2));

    expect(sink.proactiveCalls).toEqual(['[PROACTIVE 1] context 1']);
    expect(injector.pendingCount).toBe(1);

    injector.noteResponseCreated('proactive');
    injector.notePlaybackStarted();
    injector.noteResponseDone('proactive');
    vi.advanceTimersByTime(QUIET_GAP_MS * 2);

    expect(sink.proactiveCalls).toHaveLength(1);

    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(QUIET_GAP_MS - 1);
    expect(sink.proactiveCalls).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(sink.proactiveCalls).toEqual([
      '[PROACTIVE 1] context 1',
      '[PROACTIVE 2] context 2',
    ]);
  });

  // 【補足】再生完了が response.done より先に届く（イベント順序が逆転する）場合でも、response.done までは次を送らないこと。
  // 両方そろった時点で、静寂待ちは既に経過しているので即座に次が送られる。
  it('keeps FIFO closed when playback completes before response.done', () => {
    injector.enqueue(proactive(1));
    injector.enqueue(proactive(2));

    injector.noteResponseCreated('proactive');
    injector.notePlaybackStarted();
    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(QUIET_GAP_MS);

    expect(sink.proactiveCalls).toEqual(['[PROACTIVE 1] context 1']);

    injector.noteResponseDone('proactive');

    expect(sink.proactiveCalls).toEqual([
      '[PROACTIVE 1] context 1',
      '[PROACTIVE 2] context 2',
    ]);
  });

  // 【補足】キューに複数あっても、1 回のサイクル完了で解放されるのは次の 1 件だけで、項目ごとに新しい
  // 応答/再生サイクルが必要であること（まとめて流れ出さないこと）。
  it('requires a fresh response/playback cycle for every queued proactive item', () => {
    injector.enqueue(proactive(1));
    injector.enqueue(proactive(2));
    injector.enqueue(proactive(3));

    injector.noteResponseCreated('proactive');
    injector.notePlaybackStarted();
    injector.noteResponseDone('proactive');
    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(QUIET_GAP_MS);

    expect(sink.proactiveCalls).toEqual([
      '[PROACTIVE 1] context 1',
      '[PROACTIVE 2] context 2',
    ]);
    expect(injector.pendingCount).toBe(1);

    injector.noteResponseCreated('proactive');
    injector.notePlaybackStarted();
    injector.noteResponseDone('proactive');
    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(QUIET_GAP_MS);

    expect(sink.proactiveCalls).toEqual([
      '[PROACTIVE 1] context 1',
      '[PROACTIVE 2] context 2',
      '[PROACTIVE 3] context 3',
    ]);
  });

  // 【補足】ユーザーの割り込み（barge-in）で中断された配信を retryProactiveAtFront() で戻すと、
  // 後続の項目 2 より先に項目 1 が再送されること。「中断のリセット」と「先頭への再挿入」が一体の操作なので、
  // その間に項目 2 が追い越すことがない。ユーザーへの直接応答が終わってから項目 1 → 項目 2 の順に配信される。
  it('atomically retries an interrupted delivery ahead of later FIFO items', () => {
    injector.enqueue(proactive(1));
    injector.enqueue(proactive(2));

    injector.noteResponseCreated('proactive');
    injector.noteSpeechStarted();
    injector.noteResponseDone('proactive');
    expect(injector.retryProactiveAtFront(proactive(1))).toBe(true);

    injector.noteInputCommitted(true);
    injector.noteResponseCreated('direct');
    injector.notePlaybackStarted();
    injector.noteResponseDone('direct');
    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(QUIET_GAP_MS);

    expect(sink.proactiveCalls).toEqual([
      '[PROACTIVE 1] context 1',
      '[PROACTIVE 1] context 1',
    ]);

    injector.noteResponseCreated('proactive');
    injector.notePlaybackStarted();
    injector.noteResponseDone('proactive');
    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(QUIET_GAP_MS);

    expect(sink.proactiveCalls).toEqual([
      '[PROACTIVE 1] context 1',
      '[PROACTIVE 1] context 1',
      '[PROACTIVE 2] context 2',
    ]);
  });

  // 【補足】失敗したサイクル（再生が始まらない等）を abortProactive() で中止すると、待っていた次の項目が解放されること。
  // これがないと、1 件の失敗で Proactive レーン全体が永久に詰まってしまう。
  it('releases the next FIFO item when a failed cycle is aborted', () => {
    injector.enqueue(proactive(1));
    injector.enqueue(proactive(2));
    injector.noteResponseCreated('proactive');
    injector.noteResponseDone('proactive');

    expect(injector.abortProactive('delivery_1')).toBe(true);
    expect(sink.proactiveCalls).toEqual([
      '[PROACTIVE 1] context 1',
      '[PROACTIVE 2] context 2',
    ]);
  });
});

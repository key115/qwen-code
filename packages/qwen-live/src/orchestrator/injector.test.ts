/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: injector.ts の Injector（音声通話中にバックエンドの出来事を
// 「安全なタイミング」で Realtime モデルへ注入するキュー兼スケジューラ）の単体テスト。
// - 検証の観点: (1) 注入ウィンドウの開閉条件（ユーザー発話中・応答生成中・再生中・再生後の静寂待ち）、
//   (2) 複数項目のバッチ化と並び順、(3) 進捗（progress）の間引き、(4) キュー整理（バージイン時の破棄・
//   権限確認の取り消し・dispose）、(5) 通信路が拒否したときの再試行、(6) 文字数上限。
// - 本物の Realtime WebSocket は使わず、FakeSink で「何が注入されたか」を記録して検証する。
// - 時間は vi.useFakeTimers() で偽装し、vi.advanceTimersByTime() で静寂待ち（quiet gap）や
//   間引き期間を瞬時に進める（Java でいう Clock を差し替えるテストに近い）。
// - 本番での利用元: packages/qwen-live/src/orchestrator/live-session.ts（LiveSession が Injector を生成）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Injector } from './injector.js';
import type { InjectorItem, InjectorSink } from './injector.js';

// 【補足】injector.ts のデフォルト静寂待ち時間（QUIET_GAP_MS）と同じ値。再生完了後この時間だけ待ってから注入する。
const QUIET_GAP_MS = 800;

// 【補足】InjectorSink のテスト用実装（モック）。
// - contextCalls / speechCalls: injectContext() / injectSpeech() に渡された文字列を呼び出し順に記録する。
// - injected: onInjected() で「配信完了」と通知された項目と、発話付きだったかを記録する。
// - contextResult / speechResult: 各メソッドの戻り値。false にすると「通信路が拒否した」状況を再現できる。
class FakeSink implements InjectorSink {
  contextCalls: string[] = [];
  speechCalls: string[] = [];
  injected: Array<{ item: InjectorItem; spoken: boolean }> = [];
  contextResult = true;
  speechResult = true;

  injectContext(text: string): boolean {
    this.contextCalls.push(text);
    return this.contextResult;
  }

  injectSpeech(text: string): boolean {
    this.speechCalls.push(text);
    return this.speechResult;
  }

  onInjected(item: InjectorItem, spoken: boolean): void {
    this.injected.push({ item, spoken });
  }
}

// 【補足】kind: 'complete'（ジョブ完了）の項目を作るヘルパー。
// spoken が無いときはプロパティ自体を付けない（`...(cond ? {...} : {})` は条件付きでプロパティを足す TS/JS の定番イディオム）。
function complete(context: string, spoken?: string): InjectorItem {
  return { kind: 'complete', context, ...(spoken ? { spoken } : {}) };
}

// 【補足】各テストで使う sink と injector。beforeEach で毎回作り直し、テスト間で状態が漏れないようにする。
let sink: FakeSink;
let injector: Injector;

// 【補足】Injector を作り直してモジュール変数 injector に入れるヘルパー。
// now には Date.now を渡すので、偽タイマーの vi.setSystemTime / advanceTimersByTime がそのまま反映される。
// オプションは指定されたものだけ渡し、それ以外は injector.ts 側のデフォルト値を使わせる。
function makeInjector(options?: {
  quietGapMs?: number;
  progressThrottleMs?: number;
}): Injector {
  injector = new Injector({
    sink,
    now: () => Date.now(),
    ...(options?.quietGapMs !== undefined
      ? { quietGapMs: options.quietGapMs }
      : {}),
    ...(options?.progressThrottleMs !== undefined
      ? { progressThrottleMs: options.progressThrottleMs }
      : {}),
  });
  return injector;
}

beforeEach(() => {
  vi.useFakeTimers();
  // 【補足】偽タイマーを有効にし、各テスト開始時点で注入ウィンドウが「開いている」状態にそろえる。
  // Far past the initial playbackDeadline (0) + quiet gap: window starts open.
  // 初期の再生期限（playbackDeadline = 0）＋静寂待ちよりずっと後の時刻にしておくので、ウィンドウは最初から開いている。
  vi.setSystemTime(1_000_000);
  sink = new FakeSink();
  makeInjector();
});

// 【補足】タイマーを止め、実時間タイマーに戻して後続テストへ影響を残さない。
afterEach(() => {
  injector.dispose();
  vi.useRealTimers();
});

// 【補足】注入ウィンドウの開閉条件と、control 項目（デーモン管理の受領付きテキスト）・
// permission 項目の特別扱いを検証するグループ。
describe('Injector window conditions', () => {
  // 【補足】control 項目は 1 件ずつ個別に送られる（flushControl）。1 万件たまった状態でも、
  // flushControl → poke の再帰で呼び出しスタックが溢れず、while ループで順に全件送れることを確認する。
  // 途中に混ぜた通常項目（complete）があっても、受領テキストは順序どおり全件届き、すべて onInjected される。
  it('drains thousands of independent control receipts without recursive stack growth', () => {
    injector.noteSpeechStarted();
    for (let index = 0; index < 10_000; index += 1) {
      injector.enqueue({
        kind: 'control',
        controlId: String(index),
        context: `receipt ${index}`,
      });
      if (index % 100 === 0) injector.enqueue(complete(`ordinary ${index}`));
    }
    expect(() => injector.noteInputCommitted()).not.toThrow();
    expect(injector.pendingCount).toBe(0);
    const receipts = sink.contextCalls.filter((text) =>
      text.startsWith('receipt'),
    );
    expect(receipts).toHaveLength(10_000);
    expect(receipts[0]).toBe('receipt 0');
    expect(receipts.at(-1)).toBe('receipt 9999');
    expect(
      sink.injected.filter(({ item }) => item.kind === 'control'),
    ).toHaveLength(10_000);
  });

  // 【補足】control 項目について次を確認する:
  // 1. 同じ controlId の重複は 1 件にまとめられる（'one' が 2 回 → pendingCount は 2）。
  // 2. 7000 文字（通常バッチの上限 6000 文字超）でも切り詰めず、他と連結せず 1 件ずつ全文を送る。
  // 3. noteInputCommitted(true)（ユーザー入力への直接応答が来る予定）の間は送らず、
  //    その応答が始まって終わってから送る。
  // 4. spoken が付いていても読み上げない（control は無音の受領テキストのみ）。
  it('delivers control receipts separately and completely beyond the ordinary batch cap', () => {
    injector.noteSpeechStarted();
    const first = 'A'.repeat(7_000);
    const second = 'B'.repeat(7_000);
    injector.enqueue({
      kind: 'control',
      controlId: 'one',
      context: first,
      spoken: 'must not speak',
    });
    injector.enqueue({ kind: 'control', controlId: 'one', context: first });
    injector.enqueue({ kind: 'control', controlId: 'two', context: second });
    expect(injector.pendingCount).toBe(2);
    injector.noteInputCommitted(true);
    expect(sink.contextCalls).toEqual([]);
    injector.noteResponseCreated('direct');
    injector.noteResponseDone('direct');
    expect(sink.contextCalls).toEqual([first, second]);
    expect(sink.speechCalls).toEqual([]);
    expect(sink.injected.map((entry) => entry.spoken)).toEqual([false, false]);
  });

  // 【補足】control はコンテキスト全文が届いたときだけ受領扱いにする約束なので、
  // injectContext が拒否された場合は発話で代用せず、キューに残して静寂待ち後に再試行することを確認する。
  it('does not acknowledge a control receipt through speech-only acceptance', () => {
    sink.contextResult = false;
    sink.speechResult = true;
    injector.enqueue({
      kind: 'control',
      controlId: 'one',
      context: 'Complete owned text',
      spoken: 'speech',
    });
    expect(sink.injected).toEqual([]);
    expect(sink.speechCalls).toEqual([]);
    expect(injector.pendingCount).toBe(1);
    sink.contextResult = true;
    vi.advanceTimersByTime(QUIET_GAP_MS);
    expect(sink.injected).toHaveLength(1);
    expect(sink.injected[0]?.item.context).toBe('Complete owned text');
    expect(injector.pendingCount).toBe(0);
  });

  // 【補足】同じ requestId の権限確認が再送（replay）されても、キュー内に既にあれば 1 件として扱う。
  // 二重に「許可しますか？」と聞かないようにするため。
  it('deduplicates a replayed permission while its ask is queued', () => {
    injector.noteSpeechStarted();
    const permission: InjectorItem = {
      kind: 'permission',
      requestId: 'r1',
      context: '[PERMISSION req_1] allow?',
      spoken: 'Should I allow it?',
    };

    injector.enqueue(permission);
    injector.enqueue(permission);
    expect(injector.pendingCount).toBe(1);

    injector.noteInputCommitted();
    expect(sink.contextCalls).toEqual(['[PERMISSION req_1] allow?']);
    expect(sink.speechCalls).toEqual(['Should I allow it?']);
  });

  // 【補足】ユーザーが話している間（VAD で発話開始〜入力確定まで）は保留し、
  // 入力確定（noteInputCommitted）で配信されることを確認する。
  it('holds items through speech stop and delivers on input commit', () => {
    injector.noteSpeechStarted();
    injector.enqueue(complete('tests passed'));

    expect(sink.contextCalls).toEqual([]);
    expect(injector.pendingCount).toBe(1);

    injector.noteInputCommitted();

    expect(sink.contextCalls).toEqual(['tests passed']);
    expect(injector.pendingCount).toBe(0);
  });

  // 【補足】noteSpeechStarted() の戻り値は「発話開始時に Host がまだ音声を再生していたか」。
  // 呼び出し元（live-session.ts）はこれでバージイン（ユーザーの割り込み）時に再生を止めるか判断する。
  // 出力をクリアした後なら false になる。
  it('reports playback in progress when user speech starts', () => {
    injector.notePlaybackStarted();

    expect(injector.noteSpeechStarted()).toBe(true);
    injector.noteOutputCleared();
    expect(injector.noteSpeechStarted()).toBe(false);
  });

  // 【補足】再生完了後の静寂待ち中にユーザーが話し始めた場合、静寂待ちは解除される。
  // 入力確定の時点で（800ms を待たずに）すぐ配信されることを確認する。
  it('drops the quiet gap when speech starts after playback completes', () => {
    injector.notePlaybackStarted();
    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(100);

    expect(injector.noteSpeechStarted()).toBe(false);
    injector.enqueue(complete('arrived while speaking', 'Result ready.'));
    injector.noteInputCommitted();

    expect(sink.contextCalls).toEqual(['arrived while speaking']);
    expect(sink.speechCalls).toEqual(['Result ready.']);
    expect(injector.pendingCount).toBe(0);
  });

  // 【補足】モデルの応答生成中（response.created〜done）は保留し、応答完了で配信されることを確認する。
  it('holds items while a realtime response is in flight and delivers on done', () => {
    injector.noteResponseCreated();
    injector.enqueue(complete('build finished'));

    expect(sink.contextCalls).toEqual([]);
    expect(injector.pendingCount).toBe(1);

    injector.noteResponseDone();

    expect(sink.contextCalls).toEqual(['build finished']);
  });

  // 【補足】Host の再生中は保留し、再生完了からさらに QUIET_GAP_MS 経ってから配信されることを
  // 境界値（799ms では未配信、800ms で配信）で確認する。
  it('holds items while playback is in progress and delivers after completion + quiet gap', () => {
    injector.notePlaybackStarted();
    injector.enqueue(complete('done'));

    expect(sink.contextCalls).toEqual([]);

    injector.notePlaybackCompleted();
    // Quiet gap still applies after completion.
    // 再生完了後も静寂待ちは適用される。
    vi.advanceTimersByTime(QUIET_GAP_MS - 1);
    expect(sink.contextCalls).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(sink.contextCalls).toEqual(['done']);
  });

  // 【補足】音声チャンクごとに notePlaybackStarted() が何度呼ばれても、時間経過では開かず、
  // Host が再生完了を報告して初めて静寂待ちが始まることを確認する。
  it('holds items through multiple playback chunks until completion', () => {
    injector.notePlaybackStarted();
    // Additional chunks arrive while playback is in progress — the
    // window stays closed until the Host reports completion.
    // 再生中に追加のチャンクが届いても、Host が完了を報告するまでウィンドウは閉じたまま。
    injector.notePlaybackStarted();
    injector.enqueue(complete('done'));

    vi.advanceTimersByTime(QUIET_GAP_MS + 5_000);
    expect(sink.contextCalls).toEqual([]);

    injector.notePlaybackCompleted();
    vi.advanceTimersByTime(QUIET_GAP_MS - 1);
    expect(sink.contextCalls).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(sink.contextCalls).toEqual(['done']);
  });

  // 【補足】再生中に出力がクリアされた（割り込み等で音声が破棄された）場合は、
  // 静寂待ちなしで即座にウィンドウが開き配信されることを確認する。
  it('reopens the window immediately when output is cleared during playback', () => {
    injector.notePlaybackStarted();
    injector.enqueue(complete('interrupted'));
    vi.advanceTimersByTime(500);
    expect(sink.contextCalls).toEqual([]);

    injector.noteOutputCleared();

    expect(sink.contextCalls).toEqual(['interrupted']);
  });
});

// 【補足】保留中の複数項目を 1 回の注入にまとめる処理（flush）の検証。
describe('Injector batching', () => {
  // 【補足】応答生成中にたまった 3 件が、応答完了時に
  // コンテキストは改行区切りの 1 回、発話は空白区切りの 1 回にまとめて送られることを確認する。
  // 並び順は permission が先頭、残りは到着順。
  it('flushes a held batch as one context injection and one spoken line, in order', () => {
    injector.noteResponseCreated();
    injector.enqueue({
      kind: 'complete',
      context: 'job_1 finished',
      spoken: 'Job one finished.',
      jobHandle: 'job_1',
    });
    injector.enqueue({
      kind: 'progress',
      context: 'job_2 is halfway',
      spoken: 'Job two is halfway.',
      jobHandle: 'job_2',
    });
    injector.enqueue({
      kind: 'permission',
      context: 'job_3 wants to edit a file',
      spoken: 'Job three needs permission.',
      jobHandle: 'job_3',
      requestId: 'req_1',
    });
    expect(injector.pendingCount).toBe(3);

    injector.noteResponseDone();

    expect(sink.contextCalls).toEqual([
      // Permission asks are moved to the front of the batch so the
      // size-capped context join can never truncate their handles.
      // 権限確認はバッチの先頭へ移される。文字数上限付きの連結で、そのハンドルが切り捨てられないようにするため。
      'job_3 wants to edit a file\njob_1 finished\njob_2 is halfway',
    ]);
    expect(sink.speechCalls).toEqual([
      'Job three needs permission. Job one finished. Job two is halfway.',
    ]);
    expect(sink.injected).toHaveLength(3);
    expect(injector.pendingCount).toBe(0);
  });

  // 【補足】spoken を持つ項目が無ければ injectSpeech は呼ばれず、onInjected の spoken 引数も false になる。
  // ウィンドウが開いているので enqueue した時点で即配信される。
  it('injects silently when no batch item carries a spoken line', () => {
    injector.enqueue(complete('quiet update'));

    expect(sink.contextCalls).toEqual(['quiet update']);
    expect(sink.speechCalls).toEqual([]);
    expect(sink.injected).toEqual([
      { item: complete('quiet update'), spoken: false },
    ]);
  });
});

// 【補足】進捗（progress）の間引き（throttle）の検証。進捗を毎回読み上げると会話がうるさくなるため、
// 同じジョブ（またはジョブ無しなら同じ文面）の進捗は 5 分に 1 回までに制限する。
describe('Injector progress throttling', () => {
  // 【補足】1 分後の 2 件目は捨てられ（キューにも残らない）、5 分を過ぎた 3 件目は再び届くことを確認する。
  it('drops a second progress item for the same job inside the throttle window', () => {
    injector.enqueue({ kind: 'progress', context: 'p1', jobHandle: 'job_1' });
    expect(sink.contextCalls).toEqual(['p1']);

    vi.advanceTimersByTime(60_000);
    injector.enqueue({ kind: 'progress', context: 'p2', jobHandle: 'job_1' });

    expect(sink.contextCalls).toEqual(['p1']);
    expect(injector.pendingCount).toBe(0);

    // Past the 5-minute throttle the same job may report again.
    // 5 分の間引き期間を過ぎれば、同じジョブも再び報告できる。
    vi.advanceTimersByTime(5 * 60_000);
    injector.enqueue({ kind: 'progress', context: 'p3', jobHandle: 'job_1' });
    expect(sink.contextCalls).toEqual(['p1', 'p3']);
  });

  // 【補足】間引きはジョブハンドルごと。別ジョブの進捗は 1 秒差でも両方届く。
  it('throttles per job handle, not globally', () => {
    injector.enqueue({ kind: 'progress', context: 'a1', jobHandle: 'job_a' });
    vi.advanceTimersByTime(1_000);
    injector.enqueue({ kind: 'progress', context: 'b1', jobHandle: 'job_b' });

    expect(sink.contextCalls).toEqual(['a1', 'b1']);
  });

  // 【補足】間引きを 0 にしても、キュー内には同じジョブの進捗を 1 件しか置かず、新しいものが古いものを置き換える。
  // 保留中に古くなった進捗を読ませないため。
  it('keeps at most one queued progress item per job (newest wins)', () => {
    makeInjector({ progressThrottleMs: 0 });
    injector.noteResponseCreated();
    injector.enqueue({
      kind: 'progress',
      context: 'stale',
      jobHandle: 'job_1',
    });
    injector.enqueue({
      kind: 'progress',
      context: 'fresh',
      jobHandle: 'job_1',
    });
    expect(injector.pendingCount).toBe(1);

    injector.noteResponseDone();

    expect(sink.contextCalls).toEqual(['fresh']);
  });

  // 【補足】ジョブハンドルが無い進捗は文面全体をキーにする。先頭が長く共通する別々の通知
  // （例: 同じセッションの異なる権限リクエストの取り消し通知）が同一扱いされて捨てられないことを確認する。
  it('keys jobless progress on the full context, not a shared prefix', () => {
    injector.noteResponseCreated();
    // Identical first 32 chars, diverging afterwards — the shape of two
    // permission-retraction notices for one session.
    // 先頭 32 文字は同一で、その後が異なる — 1 つのセッションに対する 2 件の権限取り消し通知と同じ形。
    // 【補足】「32 文字」はかつてキーに文面の先頭部分を使っていた頃の名残と思われる【推測】。
    const shared = '[BACKEND session_1] The permission request ';
    injector.enqueue({ kind: 'progress', context: `${shared}(req_1) done.` });
    injector.enqueue({ kind: 'progress', context: `${shared}(req_2) done.` });
    expect(injector.pendingCount).toBe(2);

    injector.noteResponseDone();

    expect(sink.contextCalls).toEqual([
      `${shared}(req_1) done.\n${shared}(req_2) done.`,
    ]);
  });

  // 【補足】一方、文面が完全に同じジョブ無し進捗は重複として 1 件にまとめられる。
  it('dedups true jobless duplicates to a single queued item', () => {
    makeInjector({ progressThrottleMs: 0 });
    injector.noteResponseCreated();
    injector.enqueue({ kind: 'progress', context: 'same jobless notice' });
    injector.enqueue({ kind: 'progress', context: 'same jobless notice' });

    expect(injector.pendingCount).toBe(1);
  });

  // 【補足】未配信のまま破棄された進捗は「報告済み」扱いにしない（間引きの記録を消す）ことを確認する。
  // 消さないと、ユーザーが割り込んだだけでそのジョブの進捗が 5 分間まったく届かなくなる。
  it('clears the throttle stamp when speech start drops queued progress', () => {
    injector.noteResponseCreated();
    injector.enqueue({ kind: 'progress', context: 'p1', jobHandle: 'job_1' });
    expect(injector.pendingCount).toBe(1);

    // Barge-in drops the undelivered progress; the throttle window must not
    // survive it, or the job goes silent for the whole window.
    // バージインで未配信の進捗は捨てられる。間引き期間がそれを越えて残ってはならない。残るとそのジョブは期間中ずっと沈黙してしまう。
    injector.noteSpeechStarted();
    expect(injector.pendingCount).toBe(0);
    injector.noteInputCommitted();
    injector.noteResponseDone();

    vi.advanceTimersByTime(1_000);
    injector.enqueue({ kind: 'progress', context: 'p2', jobHandle: 'job_1' });

    expect(sink.contextCalls).toEqual(['p2']);
  });

  // 【補足】逆に、実際に配信済みの進捗の間引き記録は発話開始で消えず、直後の p2 は捨てられることを確認する。
  it('keeps the throttle stamp for progress that was actually delivered', () => {
    injector.enqueue({ kind: 'progress', context: 'p1', jobHandle: 'job_1' });
    expect(sink.contextCalls).toEqual(['p1']);

    injector.noteSpeechStarted();
    injector.noteInputCommitted();
    vi.advanceTimersByTime(1_000);
    injector.enqueue({ kind: 'progress', context: 'p2', jobHandle: 'job_1' });

    expect(sink.contextCalls).toEqual(['p1']);
  });
});

// 【補足】キュー内の項目の整理（バージイン時の破棄・権限確認の取り消し・破棄処理）の検証。
describe('Injector queue maintenance', () => {
  // 【補足】ユーザーが話し始めると、すぐ古くなる進捗だけ捨て、完了報告と権限確認は残す。
  // 応答完了だけではまだ発話中なので送られず、入力確定でようやく permission → complete の順で送られる。
  it('drops queued progress on speech start but keeps conclusions and permission asks', () => {
    injector.noteResponseCreated();
    injector.enqueue(complete('finished'));
    injector.enqueue({ kind: 'progress', context: 'halfway', jobHandle: 'j' });
    injector.enqueue({
      kind: 'permission',
      context: 'needs approval',
      requestId: 'req_1',
    });
    expect(injector.pendingCount).toBe(3);

    injector.noteSpeechStarted();
    expect(injector.pendingCount).toBe(2);

    injector.noteResponseDone();
    injector.noteInputCommitted();
    expect(sink.contextCalls).toEqual(['needs approval\nfinished']);
  });

  // 【補足】別の場所（例: 画面上の操作）で解決された権限確認は requestId で取り消せる。
  // 該当があれば true、無ければ false を返し、取り消したものは配信されない。
  it('retracts a queued permission ask by request id', () => {
    injector.noteResponseCreated();
    injector.enqueue({
      kind: 'permission',
      context: 'ask one',
      requestId: 'req_1',
    });
    injector.enqueue({
      kind: 'permission',
      context: 'ask two',
      requestId: 'req_2',
    });

    expect(injector.retractPermission('req_1')).toBe(true);
    expect(injector.pendingCount).toBe(1);
    expect(injector.retractPermission('req_unknown')).toBe(false);

    injector.noteResponseDone();
    expect(sink.contextCalls).toEqual(['ask two']);
  });

  // 【補足】dispose()（通話終了時）でキューが空になり、その後に状態シグナルや時間経過があっても
  // 何も注入されないことを確認する（終了した通話に古い通知が送られないように）。
  it('dispose clears the queue and nothing is delivered afterwards', () => {
    injector.noteResponseCreated();
    injector.enqueue(complete('stale one'));
    injector.enqueue({
      kind: 'permission',
      context: 'stale ask',
      requestId: 'req_1',
    });
    expect(injector.pendingCount).toBe(2);

    injector.dispose();

    expect(injector.pendingCount).toBe(0);
    injector.noteResponseDone();
    vi.advanceTimersByTime(60_000);
    expect(sink.contextCalls).toEqual([]);
    expect(sink.speechCalls).toEqual([]);
  });
});

// 【補足】sink（Realtime の通信路）が注入を拒否した場合（ソケット混雑中・切断など）の扱いの検証。
describe('Injector transport refusal', () => {
  // 【補足】コンテキストも発話も拒否されたら配信完了扱いにせずキューへ戻し、
  // QUIET_GAP_MS 後のタイマーで同じ内容を再送することを確認する。
  it('requeues the batch and retries after the quiet gap when the sink refuses', () => {
    sink.contextResult = false;
    sink.speechResult = false;

    injector.enqueue(complete('important', 'Say this.'));

    expect(sink.contextCalls).toEqual(['important']);
    expect(sink.speechCalls).toEqual(['Say this.']);
    expect(sink.injected).toEqual([]);
    expect(injector.pendingCount).toBe(1);

    sink.contextResult = true;
    sink.speechResult = true;
    vi.advanceTimersByTime(QUIET_GAP_MS);

    expect(sink.contextCalls).toEqual(['important', 'important']);
    expect(sink.speechCalls).toEqual(['Say this.', 'Say this.']);
    expect(sink.injected).toHaveLength(1);
    expect(injector.pendingCount).toBe(0);
  });

  // 【補足】通常項目では、コンテキストが拒否されても発話が受け付けられれば配信済みとする
  // （control 項目は例外で、コンテキスト全文が届くまで受領扱いにしない。上の 'does not acknowledge...' を参照）。
  it('counts a spoken-only acceptance as delivered', () => {
    sink.contextResult = false;
    sink.speechResult = true;

    injector.enqueue(complete('body', 'Spoken line.'));

    expect(injector.pendingCount).toBe(0);
    expect(sink.injected).toHaveLength(1);
  });
});

// 【補足】文字数上限の検証。コンテキストは連結後 6000 文字、発話は 280 文字が上限（injector.ts の MAX_* 定数）。
describe('Injector size caps', () => {
  // 【補足】4000 文字 × 2 件の連結（改行込み 8001 文字）が 6000 文字で切られ、先頭の項目は丸ごと残ることを確認する。
  it('caps the combined context injection at 6000 chars', () => {
    injector.noteSpeechStarted();
    injector.enqueue(complete('a'.repeat(4_000)));
    injector.enqueue(complete('b'.repeat(4_000)));
    injector.noteInputCommitted();

    expect(sink.contextCalls).toHaveLength(1);
    expect(sink.contextCalls[0]).toHaveLength(6_000);
    // The first item survives whole; the second is what the cap trims.
    // 1 件目は丸ごと残り、上限で切り詰められるのは 2 件目のほう。
    expect(sink.contextCalls[0]!.startsWith('a'.repeat(4_000))).toBe(true);
  });

  // 【補足】発話は行単位で連結し、次の行を足すと 280 文字を超えるならそこで止める（行の途中では切らない）。
  it('joins spoken lines whole and stops before breaching 280 chars', () => {
    injector.noteSpeechStarted();
    injector.enqueue(complete('one', 'x'.repeat(200)));
    injector.enqueue(complete('two', 'y'.repeat(200)));
    injector.noteInputCommitted();

    expect(sink.speechCalls).toHaveLength(1);
    // Whole-line greedy join: the second line would breach the cap, so
    // only the first is spoken — never a mid-line cut of line two.
    // 行単位の貪欲（greedy）な連結: 2 行目を足すと上限を超えるので 1 行目だけを読み上げる。2 行目を途中で切ることはしない。
    expect(sink.speechCalls[0]).toBe('x'.repeat(200));
  });

  // 【補足】ただし 1 行目だけで上限を超える場合は、何も読まないよりはよいので 280 文字で切って「…」を付ける。
  it('truncates a single over-long spoken line with an ellipsis', () => {
    injector.noteSpeechStarted();
    injector.enqueue(complete('ctx', 'z'.repeat(400)));
    injector.noteInputCommitted();

    expect(sink.speechCalls).toHaveLength(1);
    expect(sink.speechCalls[0]).toBe(`${'z'.repeat(280)}…`);
  });
});

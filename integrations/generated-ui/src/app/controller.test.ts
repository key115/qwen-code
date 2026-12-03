/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShowResult, parseToolResult } from '../contracts.js';
import {
  ViewController,
  type ViewState,
  type ViewStateHost,
} from './controller.js';
import type { UiEffect, UiWorkerResponse } from './runtime-contract.js';
import type { ApplyOutcome } from './surface.js';

// 【補足】このファイルの役割: controller.ts の ViewController（1 枚のカード＝1 アクティベーションの
// ライフサイクル管理）の単体テスト。本物の Web Worker や iframe は使わず、
//   - worker: postMessage / terminate をスパイにした偽 Worker（応答は reply() で手動で返す）
//   - surface: iframe 側（surface.ts の ViewSurface）の偽物。mount / inputs / apply / stop をスパイ化
// を注入して、次の観点を検証する:
//   1. 要求の順序制御（init → event を 1 件ずつ、キュー上限 16、input イベントの合体）
//   2. 停止・エラー・監視タイマー（起動 5 秒、イベント 1 秒）による終端化
//   3. セッションへ送る「適用済みパラメーター」スナップショット（captureSnapshot）の正しさ
//   4. 状態の保存/読み込み（ViewStateHost）とコピー/ダウンロード（effect）の扱い

// 【補足】テスト用の生成ドキュメント（タイトル・要約・HTML・CSS・JS）。createShowResult() で
// ホストから届くツール結果の形に変換して controller.receive() に渡す。
const document = {
  title: 'Capacity',
  summary: 'Synthetic capacity estimate.',
  html: '<input id="rate" value="5"><output id="answer"></output>',
  css: '',
  javascript: 'ui.text("answer", String(Number(ui.input("rate").value) * 2));',
};
const event = {
  id: 'rate',
  type: 'input' as const,
  value: '7',
  checked: false,
};
const inputs = { rate: { value: '7', checked: false } };
// 【補足】作成したコントローラーを覚えておき、afterEach で必ず stop() する（タイマーの後始末漏れを防ぐ）。
const controllers: ViewController[] = [];

// 【補足】テスト用の組み立て関数（ハーネス）。偽 Worker・偽 surface・コールバックのスパイを作り、
// ViewController に注入して返す。返り値の補助関数:
// - reply(data): Worker からの応答を模して、コントローラーが設定した worker.onmessage を呼ぶ
// - complete(sequence, execution): パッチ無しの成功応答を返す。sequence 省略時は「最後に送られた要求」の番号、
//   execution 省略時は sequence 1 なら 'initialized'（init 応答）、それ以外は 'handled'
// - state(): onStatus に最後に通知された ViewState
// surface.inputs は既定で常に inputs（rate = '7'）を返す。テスト内で mockReturnValue を変えることで
// 「ユーザーが iframe 内の入力を編集した」状況を再現する。
function harness(stateHost?: ViewStateHost, onEffect?: (e: UiEffect) => void) {
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    onmessage: null as Worker['onmessage'],
    onerror: null as Worker['onerror'],
  };
  const surface = {
    mount: vi.fn().mockResolvedValue(inputs),
    inputs: vi.fn().mockReturnValue(inputs),
    apply: vi.fn(
      (): ApplyOutcome => ({
        kind: 'applied' as const,
        inputs: surface.inputs(),
      }),
    ),
    stop: vi.fn(),
  };
  const createWorker = vi.fn().mockResolvedValue(worker);
  const onStatus = vi.fn();
  const controller = new ViewController(
    surface,
    createWorker,
    vi.fn(),
    onStatus,
    stateHost,
    onEffect,
  );
  controllers.push(controller);
  const reply = (data: UiWorkerResponse) => {
    if (worker.onmessage) Reflect.apply(worker.onmessage, worker, [{ data }]);
  };
  const complete = (
    sequence = worker.postMessage.mock.lastCall![0].sequence as number,
    execution: 'initialized' | 'handled' | 'unhandled' = sequence === 1
      ? 'initialized'
      : 'handled',
  ) => reply({ sequence, patches: [], execution });
  const state = () => onStatus.mock.lastCall![0] as ViewState;
  return {
    controller,
    worker,
    surface,
    createWorker,
    onStatus,
    reply,
    complete,
    state,
  };
}

afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.stop());
  vi.useRealTimers();
});

describe('one generated view activation', () => {
  // 【補足】同じツール結果を 2 回受けても Worker 作成と init 送信は 1 回だけ（ホストは同じ結果を再送しうる）。
  // init 応答前のイベントは送らずキューで待たせ、応答後に sequence 2 として送る（要求は常に 1 件ずつ）。
  // 既に処理済みの sequence 1 への重複応答は無視され、apply が余計に呼ばれないことも確認する。
  it('executes only the first final, keeps event order and ignores duplicate replies', async () => {
    const h = harness();
    const result = createShowResult(document);
    await h.controller.receive(result);
    await h.controller.receive(result);
    expect(h.createWorker).toHaveBeenCalledTimes(1);
    expect(h.worker.postMessage).toHaveBeenCalledTimes(1);
    h.controller.event(event);
    expect(h.worker.postMessage).toHaveBeenCalledTimes(1);
    h.complete(1);
    expect(h.worker.postMessage).toHaveBeenLastCalledWith({
      type: 'event',
      sequence: 2,
      event,
      inputs,
    });
    h.complete(1);
    expect(h.surface.apply).toHaveBeenCalledTimes(1);
    h.reply({
      sequence: 2,
      execution: 'handled',
      patches: [{ kind: 'text', id: 'answer', value: '14' }],
    });
    h.complete(2);
    expect(h.surface.apply).toHaveBeenCalledTimes(2);
    h.controller.stop();
  });

  // 【補足】キュー満杯時の挙動。応答待ち（startup なら init、event なら最初のイベント）の間に
  // click / input / change を 6 回ずつ交互に計 18 件送る。種類が交互なので input の合体は起きず、
  // キュー上限 16 件を超えた 2 件が拒否（rejectedEvents: 2）される。
  // 拒否はエラーではなく、Worker は終了されずにキュー内の 16 件が順番どおり送られ、その後も新しいイベントを
  // 受け付け続けることを確認する（拒否数は main.ts の注意文と continuation.ts のメッセージに使われる）。
  it.each(['startup', 'event'])(
    'reports queue overflow during %s without ending the activation',
    async (phase) => {
      vi.useFakeTimers();
      const h = harness();
      await h.controller.receive(createShowResult(document));
      let sequence = 1;
      if (phase === 'event') {
        h.complete(sequence++);
        h.controller.event(event);
      }
      const sent = h.worker.postMessage.mock.calls.length;
      const types = ['click', 'input', 'change'] as const;
      for (let click = 0; click < 6; click++) {
        for (const type of types) h.controller.event({ ...event, type });
      }
      expect(h.worker.postMessage).toHaveBeenCalledTimes(sent);
      expect(h.worker.terminate).not.toHaveBeenCalled();
      expect(h.surface.stop).not.toHaveBeenCalled();

      h.complete(sequence++);
      for (let index = 0; index < 16; index++) {
        expect(h.worker.postMessage).toHaveBeenLastCalledWith({
          type: 'event',
          sequence,
          event: { ...event, type: types[index % types.length] },
          inputs,
        });
        h.complete(sequence++);
      }
      expect(h.worker.postMessage).toHaveBeenCalledTimes(sent + 16);
      expect(h.state()).toMatchObject({ phase: 'ready', rejectedEvents: 2 });

      h.controller.event(event);
      expect(h.worker.postMessage).toHaveBeenCalledTimes(sent + 17);
      h.complete(sequence);
      expect(h.state()).toMatchObject({ phase: 'ready', rejectedEvents: 2 });
      expect(h.worker.terminate).not.toHaveBeenCalled();
      h.controller.stop();
    },
  );

  // 【補足】1 カード = 1 ドキュメント。同じアクティベーション中に別のドキュメントが届いたら
  // 「カードが予期せず変わった」としてエラー終端し、Worker を terminate する。
  it('rejects a different document within one activation', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    await h.controller.receive(
      createShowResult({ ...document, title: 'Other' }),
    );
    expect(h.worker.terminate).toHaveBeenCalledOnce();
    expect(h.onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'error',
        error: expect.stringContaining('changed'),
      }),
    );
  });

  // 【補足】ユーザーが Stop を押した後に遅れてツール結果が届いても、iframe マウントや Worker 作成をせず
  // 停止状態のままであること（停止は終端状態で、復活しない）。
  it('does not revive after Stop before a late final', async () => {
    const h = harness();
    h.controller.stop();
    await h.controller.receive(createShowResult(document));
    expect(h.createWorker).not.toHaveBeenCalled();
    expect(h.surface.mount).not.toHaveBeenCalled();
    expect(h.state().phase).toBe('stopped');
  });

  // 【補足】非同期の競合（race）テスト。Worker の作成 Promise を手動で解決できるようにし、
  // 作成途中で stop() → その後に作成完了、という順序を作る。完成した Worker は即 terminate され、
  // init も送られないこと（停止後に生成コードが動き出さないこと）を確認する。
  it('terminates a worker that finishes creation after cancellation', async () => {
    const h = harness();
    let resolve!: (worker: typeof h.worker) => void;
    h.createWorker.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = h.controller.receive(createShowResult(document));
    h.controller.stop();
    resolve(h.worker);
    await pending;
    expect(h.worker.terminate).toHaveBeenCalledOnce();
    expect(h.worker.postMessage).not.toHaveBeenCalled();
  });

  // 【補足】監視タイマー（watchdog）のテスト。vi.useFakeTimers() で時間を進めて検証する。
  //   - 起動: init 応答が 5 秒以内に来なければ Worker を terminate し、'time limit' を含むエラー表示
  //   - イベント: 応答が 1 秒以内に来なければ同様に終端。その後に遅れて届いた応答は適用しない
  // 生成コードが無限ループ等で固まってもカードが永遠に「処理中」にならないための仕組み。
  it('terminates startup or a stuck event, leaving an observable failure', async () => {
    vi.useFakeTimers();
    const initial = harness();
    await initial.controller.receive(createShowResult(document));
    vi.advanceTimersByTime(5_000);
    expect(initial.worker.terminate).toHaveBeenCalledOnce();
    expect(initial.onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'error',
        error: expect.stringContaining('time limit'),
      }),
    );
    const active = harness();
    await active.controller.receive(createShowResult(document));
    active.complete(1);
    active.controller.event(event);
    vi.advanceTimersByTime(1_000);
    expect(active.worker.terminate).toHaveBeenCalledOnce();
    active.complete(2);
    expect(active.surface.apply).toHaveBeenCalledTimes(1);
  });

  // 【補足】不正なツール結果（content が空）は検証で弾かれ、Worker を作らない。
  // また iframe へのマウントが失敗（未対応の入力要素など）した場合は、並行して作った Worker を terminate し、
  // init を送らない（生成 JS を一切実行しない）ことを確認する。
  it('rejects invalid snapshots and failed rendering without running code', async () => {
    const invalid = harness();
    await invalid.controller.receive({ content: [] });
    expect(invalid.createWorker).not.toHaveBeenCalled();
    expect(invalid.onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'error', error: expect.any(String) }),
    );
    const render = harness();
    render.surface.mount.mockRejectedValue(new Error('Unsupported input.'));
    await render.controller.receive(createShowResult(document));
    expect(render.worker.terminate).toHaveBeenCalledOnce();
    expect(render.worker.postMessage).not.toHaveBeenCalled();
    expect(render.onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'error', error: 'Unsupported input.' }),
    );
  });

  // 【補足】Worker が error 応答を返したら終端し、キュー内のイベントは送らずに破棄する。
  // 終端後に古い onmessage ハンドラー（stale）が呼ばれても apply しないことも確認する。
  it('drops queued events and stale callbacks after a runtime error', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    const stale = h.worker.onmessage!;
    h.controller.event(event);
    h.reply({ sequence: 1, error: 'Execution budget exceeded.' });
    Reflect.apply(stale, h.worker, [{ data: { sequence: 1, patches: [] } }]);
    expect(h.surface.apply).not.toHaveBeenCalled();
    expect(h.worker.postMessage).toHaveBeenCalledTimes(1);
    expect(h.worker.terminate).toHaveBeenCalledOnce();
    expect(h.onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'error',
        error: 'Execution budget exceeded.',
      }),
    );
  });

  // 【補足】カードを開き直した（再マウント）場合、同じドキュメントでも新しいコントローラーは独立した
  // アクティベーションになる。documentId は同じだが activationId は異なり、古い側は 'stopped' を返す。
  // activationId はセッションへ送るスナップショットに入り、どの起動の値かをモデル側で区別できるようにする。
  it('starts a new independent activation when a card is remounted', async () => {
    const old = harness();
    await old.controller.receive(createShowResult(document));
    old.complete();
    const previous = old.controller.captureSnapshot();
    old.controller.stop();
    const restored = harness();
    await restored.controller.receive(createShowResult(document));
    expect(restored.worker.postMessage).toHaveBeenCalledTimes(1);
    restored.complete();
    const current = restored.controller.captureSnapshot();
    expect(previous.ok && current.ok).toBe(true);
    if (previous.ok && current.ok) {
      expect(current.snapshot.documentId).toBe(previous.snapshot.documentId);
      expect(current.snapshot.activationId).not.toBe(
        previous.snapshot.activationId,
      );
    }
    expect(old.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'stopped',
    });
    expect(restored.controller.captureSnapshot().ok).toBe(true);
    restored.controller.stop();
  });
});

// 【補足】captureSnapshot()（セッションへ送る「適用済みパラメーター」の取得）の検証群。
// 基本ルール: 処理中なら 'busy'、画面の入力値が最後に適用された値と違えば 'dirty'、
// 最新の入力値に対してハンドラーが完了していれば ok: true。表示と送信内容の食い違いを防ぐための規則。
// inputRevision は「入力値が変わるたびに 1 増える版番号」で、ABA 問題（値が A→B→A と戻る）も変化として数える。
describe('current applied parameter snapshots', () => {
  // 【補足】初期化完了前は 'not-ready'。まだ iframe が無いかもしれないので surface.inputs() を読まないことも確認する。
  it('returns not-ready before initialization without reading an unavailable surface', async () => {
    const h = harness();
    expect(h.controller.event(event)).toBe('ignored-not-ready');
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'not-ready',
    });
    expect(h.surface.inputs).not.toHaveBeenCalled();
    const receiving = h.controller.receive(createShowResult(document));
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'not-ready',
    });
    expect(h.surface.inputs).not.toHaveBeenCalled();
    await receiving;
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'not-ready',
    });
    h.complete();
    expect(h.controller.captureSnapshot().ok).toBe(true);
  });

  // 【補足】返すスナップショットは Object.freeze で深く凍結されたコピーで、書き換え（Reflect.set）が失敗すること。
  // また、input イベントが届かなくても captureSnapshot() 呼び出し時に入力値を読み直し、
  // 変化していれば 'dirty' を返すこと（取得済みのスナップショット自体は古い値のまま変わらない）。
  it('freezes a detached snapshot and observes edits even without an input event', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    h.complete();
    const result = h.controller.captureSnapshot();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected a current snapshot.');
    expect(result.snapshot).toMatchObject({
      schemaVersion: 1,
      appliedSequence: 1,
      baseInputRevision: 0,
      inputRevision: 0,
      inputs,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.snapshot)).toBe(true);
    expect(Object.isFrozen(result.snapshot.inputs)).toBe(true);
    expect(
      Reflect.set(result.snapshot.inputs['rate'], 'value', 'altered'),
    ).toBe(false);
    h.surface.inputs.mockReturnValue({ rate: { value: '8', checked: false } });
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'dirty',
    });
    expect(h.state().phase).toBe('dirty');
    expect(result.snapshot.inputs['rate'].value).toBe('7');
  });

  // 【補足】入力値を変えても、その input イベントにハンドラーが無く 'unhandled' だった場合は
  // 「値が計算に反映された」とは言えないので 'dirty' のまま。ボタン（click）のハンドラーが
  // 最新値で 'handled' になって初めて ok: true になる（「値を変えてから適用ボタンを押す」型の UI を想定）。
  it('keeps button-only edits dirty until a current handler completes', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    h.complete();
    h.surface.inputs.mockReturnValue({ rate: { value: '8', checked: false } });
    expect(h.controller.event(event)).toBe('accepted');
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'busy',
    });
    h.complete(2, 'unhandled');
    expect(h.state().phase).toBe('dirty');
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'dirty',
    });
    h.controller.event({ ...event, type: 'click' });
    h.complete();
    expect(h.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: {
        appliedSequence: 3,
        inputRevision: 1,
        inputs: { rate: { value: '8' } },
      },
    });
  });

  // 【補足】値が変わっていない change 通知が 'unhandled' で終わっても、既存の適用済みスナップショットは有効なまま。
  it('retains a valid candidate across same-value unhandled change notifications', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    h.complete();
    const previous = h.controller.captureSnapshot();
    h.controller.event({ ...event, type: 'change' });
    h.complete(2, 'unhandled');
    expect(h.controller.captureSnapshot()).toEqual(previous);
    expect(h.state()).toMatchObject({ phase: 'ready', lastUpdate: 'applied' });
  });

  // 【補足】click の処理中にユーザーが値を 8 に変えた場合のテスト。手順:
  //   1. click（seq 2）送信中に入力が変わる → seq 2 の結果は古い値に基づくので、
  //      apply が 'applied' でも lastUpdate は 'outdated'、'superseded' なら 'superseded' になる
  //   2. 続く input（seq 3）が 'unhandled' でも、その注意表示は消えず 'dirty' のまま
  //   3. もう一度 click して最新値で handled になると 'ready' / 'applied' に戻る
  // 古いラウンドを「最新値の結果」と誤って扱わないことを保証する。
  it.each(['applied', 'superseded'] as const)(
    'does not promote a stale %s round or clear its notice on an unhandled reply',
    async (kind) => {
      const h = harness();
      await h.controller.receive(createShowResult(document));
      h.complete();
      h.controller.event({ ...event, type: 'click' });
      const newer = { rate: { value: '8', checked: false } };
      h.surface.inputs.mockReturnValue(newer);
      h.controller.event(event);
      h.surface.apply.mockReturnValueOnce({ kind, inputs: newer });
      h.onStatus.mockClear();
      h.complete(2);
      expect(h.onStatus.mock.calls.map(([state]) => state.phase)).toEqual([
        'running',
      ]);
      const lastUpdate = kind === 'applied' ? 'outdated' : 'superseded';
      expect(h.state()).toMatchObject({ lastUpdate, viewAvailable: true });
      h.complete(3, 'unhandled');
      expect(h.state()).toMatchObject({ phase: 'dirty', lastUpdate });
      expect(h.controller.captureSnapshot()).toEqual({
        ok: false,
        reason: 'dirty',
      });
      h.controller.event({ ...event, type: 'click' });
      h.complete();
      expect(h.state()).toMatchObject({
        phase: 'ready',
        lastUpdate: 'applied',
      });
    },
  );

  // 【補足】ABA 編集（7 → 8 → 7 と戻す）の扱い。値が最終的に同じでも途中で変化したので
  // inputRevision は 2 まで進み、click（seq 2）の結果は古い版に基づくため採用しない。
  // 2 回目の input は直前のキュー末尾と同じコントロールなので合体（'coalesced'）される。
  // 最後に click を最新値で処理すると baseInputRevision = inputRevision = 2 のスナップショットになる。
  it('distinguishes ABA edits from a same-value trailing notification', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    h.complete();
    h.controller.event({ ...event, type: 'click' });
    h.surface.inputs.mockReturnValue({ rate: { value: '8', checked: false } });
    h.controller.event(event);
    h.surface.inputs.mockReturnValue(inputs);
    expect(h.controller.event(event)).toBe('coalesced');
    h.complete(2);
    h.complete(3, 'unhandled');
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'dirty',
    });
    h.controller.event({ ...event, type: 'click' });
    h.complete();
    expect(h.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: { baseInputRevision: 2, inputRevision: 2, inputs },
    });
  });

  // 【補足】生成コードがパッチで入力値を正規化（例: 上限 100 に丸める）した場合、スナップショットには
  // Worker へ送った値（7）ではなく、適用後に画面に表示されている値（100）を記録すること。
  // ユーザーが見ている値とセッションへ送る値を一致させるため。
  it('captures the normalized post-apply values rather than dispatch values', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    h.complete();
    h.controller.event(event);
    const normalized = { rate: { value: '100', checked: false } };
    h.surface.apply.mockImplementationOnce(() => {
      h.surface.inputs.mockReturnValue(normalized);
      return { kind: 'applied', inputs: normalized };
    });
    h.complete();
    expect(h.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: { baseInputRevision: 0, inputRevision: 1, inputs: normalized },
    });
    expect(h.worker.postMessage.mock.lastCall![0].inputs).toEqual(inputs);
  });

  // 【補足】入力値の比較（controller.ts の sameInputs()）が、プロパティの並び順の違いは変化とみなさず、
  // checked の変化やコントロールの増減（selected が消える）は変化とみなすことを確認する。
  it('compares checked values and control membership without relying on property order', async () => {
    const h = harness();
    const controls = {
      rate: inputs.rate,
      selected: { value: 'A', checked: true },
    };
    h.surface.mount.mockResolvedValue(controls);
    h.surface.inputs.mockReturnValue(controls);
    await h.controller.receive(createShowResult(document));
    h.complete();
    h.surface.inputs.mockReturnValue({
      selected: controls.selected,
      rate: inputs.rate,
    });
    expect(h.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: { inputRevision: 0 },
    });
    h.surface.inputs.mockReturnValue({
      ...controls,
      selected: { value: 'A', checked: false },
    });
    h.controller.event(event);
    h.complete();
    expect(h.controller.captureSnapshot()).toMatchObject({
      ok: true,
      snapshot: { inputRevision: 1 },
    });
    h.surface.inputs.mockReturnValue(inputs);
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'dirty',
    });
  });

  // 【補足】キュー満杯時の細かい挙動:
  //   1. click（seq 2 で送信）の後、click 15 件 + input 1 件でキューを 16 件で満杯にする
  //   2. 末尾が同じコントロールの input なので、次の input は満杯でも合体できる（'coalesced'）
  //   3. change は合体できないので 'rejected-full'。ただし拒否されたイベントの入力変化（9）も観測はされる
  //   4. 残りが全部 'unhandled' で終わると 'dirty'。click で最新値が処理されると ok: true になり、
  //      スナップショットには拒否数 1 が残る
  it('observes rejected edits, still coalesces a full queue, and retains its rejection count', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    h.complete();
    h.controller.event({ ...event, type: 'click' });
    for (let index = 0; index < 15; index++)
      expect(h.controller.event({ ...event, type: 'click' })).toBe('accepted');
    expect(h.controller.event(event)).toBe('accepted');
    h.surface.inputs.mockReturnValue({ rate: { value: '8', checked: false } });
    expect(h.controller.event(event)).toBe('coalesced');
    h.surface.inputs.mockReturnValue({ rate: { value: '9', checked: false } });
    expect(h.controller.event({ ...event, type: 'change' })).toBe(
      'rejected-full',
    );
    expect(h.state()).toMatchObject({ phase: 'running', rejectedEvents: 1 });
    h.complete(2);
    for (let sequence = 3; sequence <= 18; sequence++)
      h.complete(sequence, 'unhandled');
    expect(h.worker.postMessage).toHaveBeenCalledTimes(18);
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'dirty',
    });
    h.controller.event({ ...event, type: 'click' });
    h.complete();
    expect(h.controller.captureSnapshot()).toMatchObject({
      ok: true,
      rejectedEvents: 1,
    });
    expect(h.state()).toMatchObject({ phase: 'ready', rejectedEvents: 1 });
  });

  // 【補足】init の応答を適用する前にユーザーが値を変えていた（superseded）場合でも、初期化自体は完了として
  // ビューを表示可能（viewAvailable: true）にするが、適用済みスナップショットは無いので 'dirty' を返す。
  it('makes a validated but superseded initialization visible without a current candidate', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    const newer = { rate: { value: '8', checked: false } };
    h.surface.inputs.mockReturnValue(newer);
    h.surface.apply.mockReturnValueOnce({ kind: 'superseded', inputs: newer });
    h.complete();
    expect(h.state()).toMatchObject({
      phase: 'dirty',
      viewAvailable: true,
      lastUpdate: 'superseded',
    });
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'dirty',
    });
  });

  // 【補足】監視タイマーは「送信した要求」単位。500 ms 後に新しいイベントが来ても、
  // 無関係な sequence（99）の応答が来ても延長されず、送信から 1 秒で失敗すること。
  // 延長されてしまうと、操作し続ける限り固まった Worker を検出できなくなる。
  it('does not extend a watchdog when events arrive or an unrelated response is received', async () => {
    vi.useFakeTimers();
    const h = harness();
    await h.controller.receive(createShowResult(document));
    h.complete();
    h.controller.event(event);
    vi.advanceTimersByTime(500);
    h.controller.event(event);
    h.complete(99);
    vi.advanceTimersByTime(500);
    expect(h.state().phase).toBe('error');
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'error',
    });
    expect(h.worker.terminate).toHaveBeenCalledOnce();
  });

  // 【補足】init への応答なのに execution が 'unhandled'（本来は 'initialized'）のような
  // 要求と合わない応答は、apply する前に不正としてエラー終端する。
  it('rejects malformed execution metadata before applying it', async () => {
    const h = harness();
    await h.controller.receive(createShowResult(document));
    h.complete(1, 'unhandled');
    expect(h.surface.apply).not.toHaveBeenCalled();
    expect(h.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'error',
    });
  });

  // 【補足】surface 側が停止済み（apply が 'stopped'）ならコントローラーも停止し、以後のイベントは
  // 'ignored-terminal'。入力値の読み取りが例外（入力数の上限超過など）を投げた場合はエラー終端し Worker を terminate する。
  it('does not offer an active snapshot when the surface stopped or cannot be read', async () => {
    const stopped = harness();
    await stopped.controller.receive(createShowResult(document));
    stopped.surface.apply.mockReturnValueOnce({ kind: 'stopped' });
    stopped.complete();
    expect(stopped.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'stopped',
    });
    expect(stopped.controller.event(event)).toBe('ignored-terminal');
    const unreadable = harness();
    await unreadable.controller.receive(createShowResult(document));
    unreadable.complete();
    unreadable.surface.inputs.mockImplementationOnce(() => {
      throw new Error('Input limit');
    });
    expect(unreadable.controller.captureSnapshot()).toEqual({
      ok: false,
      reason: 'error',
    });
    expect(unreadable.worker.terminate).toHaveBeenCalledOnce();
  });

  // 【補足】ビュー状態（生成コードが ui の state API で保存する JSON 文字列）の保存/読み込み。
  // ViewStateHost の load/save は main.ts ではホストへのリクエストで実装されるが、ここではスパイで代用する。
  describe('view state', () => {
    // 【補足】load の結果が init 要求の state に載ること、応答に state があれば save されること、
    // state を返さないラウンドでは save しないこと、パッチが superseded で破棄されても state は保存されること
    // （Worker 側は既にその状態を保持しているので、ずれないように合わせる）を確認する。
    it('starts from the loaded state and hands every set state to the host', async () => {
      const save = vi.fn();
      const load = vi.fn().mockResolvedValue('{"items":[1]}');
      const h = harness({ load, save });
      const result = createShowResult(document);
      await h.controller.receive(result);
      expect(load).toHaveBeenCalledWith(
        expect.objectContaining({
          cardId: parseToolResult(result).cardId,
        }),
      );
      expect(h.worker.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'init', state: '{"items":[1]}' }),
      );
      h.reply({
        sequence: 1,
        patches: [],
        execution: 'initialized',
        state: '1',
      });
      expect(save).toHaveBeenLastCalledWith('1');
      h.controller.event(event);
      h.complete(2);
      expect(save).toHaveBeenCalledTimes(1);
      h.controller.event({ ...event, value: '8' });
      // The user changed an input while the round ran: its patches are
      // dropped, but the Worker already holds the state it set.
      // （このラウンドの実行中にユーザーが入力を変えたので、パッチは破棄される。ただし Worker は
      // 設定した状態を既に保持しているので、状態は保存する）
      h.surface.apply.mockReturnValueOnce({ kind: 'superseded', inputs });
      h.reply({ sequence: 3, patches: [], execution: 'handled', state: '2' });
      expect(save).toHaveBeenLastCalledWith('2');
      expect(h.state().lastUpdate).toBe('superseded');
    });

    // 【補足】パッチ適用が例外（存在しない要素を参照など）で失敗したラウンドの state は保存しない。
    // 不正なラウンドの状態を永続化すると、次回起動時にも壊れた状態から始まってしまうため。
    it('keeps the saved state when the view rejects a round', async () => {
      const save = vi.fn();
      const h = harness({ load: async () => '1', save });
      await h.controller.receive(createShowResult(document));
      h.complete(1);
      h.controller.event(event);
      h.surface.apply.mockImplementationOnce(() => {
        throw new Error('A view update referenced a missing element.');
      });
      h.reply({ sequence: 2, patches: [], execution: 'handled', state: '2' });

      expect(h.state().phase).toBe('error');
      expect(save).not.toHaveBeenCalled();
    });

    // 【補足】状態の読み込みに失敗してもカードは止めず、state: null（状態なし）で起動する。
    it('starts without state when loading fails', async () => {
      const h = harness({
        load: vi.fn().mockRejectedValue(new Error('unavailable')),
        save: vi.fn(),
      });
      await h.controller.receive(createShowResult(document));
      expect(h.worker.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'init', state: null }),
      );
      expect(h.state().phase).toBe('starting');
    });

    // 【補足】状態の読み込み待ち（8 秒）は起動の監視時間 5 秒に含めない。読み込みが終わって init を送った時点から
    // 改めて 5 秒を数え、それを過ぎるとタイムアウトになることを確認する。
    // advanceTimersByTimeAsync は時間を進めつつ Promise の解決（マイクロタスク）も処理する版。
    it('does not count a slow load against the startup time limit', async () => {
      vi.useFakeTimers();
      let resolve!: (state: string | null) => void;
      const h = harness({
        load: () => new Promise((settle) => (resolve = settle)),
        save: vi.fn(),
      });
      const receiving = h.controller.receive(createShowResult(document));
      await vi.advanceTimersByTimeAsync(8_000);
      expect(h.state().phase).toBe('starting');
      resolve('null');
      await receiving;
      expect(h.worker.postMessage).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.state()).toMatchObject({
        phase: 'error',
        error: expect.stringMatching(/time limit/),
      });
    });

    // 【補足】応答の state が文字列でない（数値 1）なら不正応答としてエラー終端し、保存もしない。
    // `as unknown as string` は型チェックをすり抜けてわざと不正な値を渡すためのテスト用キャスト。
    it('rejects a round that reports a state that is not JSON text', async () => {
      const save = vi.fn();
      const h = harness({ load: async () => null, save });
      await h.controller.receive(createShowResult(document));
      h.reply({
        sequence: 1,
        patches: [],
        execution: 'initialized',
        state: 1 as unknown as string,
      });
      expect(save).not.toHaveBeenCalled();
      expect(h.state().phase).toBe('error');
    });
  });

  // 【補足】effect（生成コードが要求するクリップボードへのコピー / ファイルのダウンロード）の扱い。
  // 実際のコピー/ダウンロードは onEffect コールバック（main.ts がホストへ依頼）で行う。
  describe('copy and download', () => {
    const copy: UiEffect = { kind: 'copy', text: 'Total: 14' };
    const click = { ...event, type: 'click' as const };

    // 【補足】最新の入力値で処理された click の effect は、パッチが空でも 1 回だけ実行される。
    it('performs a click effect applied to the current inputs, even without patches', async () => {
      const onEffect = vi.fn();
      const h = harness(undefined, onEffect);
      await h.controller.receive(createShowResult(document));
      h.complete();
      h.controller.event(click);
      h.reply({ sequence: 2, patches: [], execution: 'handled', effect: copy });
      expect(onEffect).toHaveBeenCalledExactlyOnceWith(copy);
      expect(h.state().effectDropped).toBeUndefined();
    });

    // 【補足】click の処理中に入力が変わった場合、その effect は古い値に基づくので実行せず
    // effectDropped: true（「値が変わったのでもう一度クリックして」表示）にする。
    // 再クリックで最新値の effect が実行されると effectDropped は消える。
    it.each(['applied', 'superseded'] as const)(
      'drops the effect of a click whose %s round used earlier values',
      async (kind) => {
        const onEffect = vi.fn();
        const h = harness(undefined, onEffect);
        await h.controller.receive(createShowResult(document));
        h.complete();
        h.controller.event(click);
        const newer = { rate: { value: '8', checked: false } };
        h.surface.inputs.mockReturnValue(newer);
        h.surface.apply.mockReturnValueOnce({ kind, inputs: newer });
        h.reply({
          sequence: 2,
          patches: [],
          execution: 'handled',
          effect: copy,
        });
        expect(onEffect).not.toHaveBeenCalled();
        expect(h.state().effectDropped).toBe(true);
        h.controller.event(click);
        h.reply({
          sequence: 3,
          patches: [],
          execution: 'handled',
          effect: copy,
        });
        expect(onEffect).toHaveBeenCalledExactlyOnceWith(copy);
        expect(h.state().effectDropped).toBeUndefined();
      },
    );

    // 【補足】init や input イベントのラウンドで返された effect は無視する（エラーにもしない）。
    // ユーザーの明示的なクリック無しにコピー/ダウンロードが走るのを防ぐため。
    it('ignores an effect the Worker reports for a round that was not a click', async () => {
      const onEffect = vi.fn();
      const h = harness(undefined, onEffect);
      await h.controller.receive(createShowResult(document));
      h.reply({
        sequence: 1,
        patches: [],
        execution: 'initialized',
        effect: copy,
      });
      h.controller.event(event);
      h.reply({ sequence: 2, patches: [], execution: 'handled', effect: copy });
      expect(onEffect).not.toHaveBeenCalled();
      expect(h.state()).toMatchObject({ phase: 'ready' });
    });

    // 【補足】形式が不正な effect（空文字のコピー、16 KiB 超のコピー、許可されない MIME タイプ text/html、
    // 空のファイル名、未知の種類 'open'）は実行せずエラー終端する。検証は controller.ts の isUiEffect()。
    it.each([
      { kind: 'copy', text: '' },
      { kind: 'copy', text: 'x'.repeat(16 * 1024 + 1) },
      { kind: 'download', filename: 'a', mimeType: 'text/html', text: 'a' },
      { kind: 'download', filename: '', mimeType: 'text/csv', text: 'a' },
      { kind: 'open', text: 'a' },
    ])('rejects a malformed effect %j', async (effect) => {
      const onEffect = vi.fn();
      const h = harness(undefined, onEffect);
      await h.controller.receive(createShowResult(document));
      h.complete();
      h.controller.event(click);
      h.reply({
        sequence: 2,
        patches: [],
        execution: 'handled',
        effect: effect as UiEffect,
      });
      expect(onEffect).not.toHaveBeenCalled();
      expect(h.state().phase).toBe('error');
    });
  });
});

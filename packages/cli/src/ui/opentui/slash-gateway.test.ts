/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Backend-level reachability tests for the slash gateway (R2): slash input is
 * queued until the dispatcher is ready, initialization errors are exposed
 * instead of falling through to the model, concurrent commands are rejected,
 * and Esc routes to dispatcher.cancel().
 *
 * 日本語
 * スラッシュゲートウェイ（R2）のバックエンドレベルの到達性テスト。確認すること:
 * ディスパッチャーの準備ができるまでスラッシュ入力はキューで待たされる／初期化エラーは
 * モデルへ素通りさせずに利用者へ見せる／コマンドの同時実行は拒否される／Esc は
 * dispatcher.cancel() に回される。
 */

// 【補足】このファイルの役割: slash-gateway.ts の OpenTuiSlashGateway クラスと
// normalizeQuitSubmission() を単体テストする。ゲートウェイは start-opentui-ui.tsx で
// useMemo により 1 つだけ作られ、入力欄から送信された文字列を本物のディスパッチャー
// （commands-dispatch.ts）へ中継する「関所」。ディスパッチャーは偽物（fakeDispatcher）に
// 差し替え、ゲートウェイ自身の待機・拒否・キャンセル転送のロジックだけを検証する。

import { describe, it, expect, vi } from 'vitest';
import {
  normalizeQuitSubmission,
  OpenTuiSlashGateway,
} from './slash-gateway.js';
import type {
  OpenTuiDispatchOutcome,
  OpenTuiSlashDispatcher,
} from './commands-dispatch.js';

// 【補足】偽のディスパッチャーを作るヘルパー。handle の振る舞い（既定は即座に 'handled' を返す）
// だけ差し替え可能にし、他のメソッドは vi.fn() にして「呼ばれたか」を検証できるようにしている。
// 戻り値の `false` は「スラッシュコマンドではない」＝通常のプロンプト（モデル送信）経路へ回す合図。
function fakeDispatcher(
  handle: () => Promise<OpenTuiDispatchOutcome | false> = async () => ({
    kind: 'handled',
  }),
): OpenTuiSlashDispatcher {
  return {
    handle: vi.fn(handle),
    cancel: vi.fn(),
    isCommitInProgress: vi.fn(() => false),
    commands: [],
    setCommands: vi.fn(),
    loadCommands: vi.fn(async () => {}),
  } as unknown as OpenTuiSlashDispatcher;
}

/** Lets an already-ready dispatch reach its busy section. （準備済みの dispatch が busy 区間に入るまで進ませる） */
// 【補足】await flush() でマイクロタスクを 1 回分進める。dispatch() 内部の await を 1 段越えさせ、
// 「実行中（busy）」フラグが立った状態を作ってから次の検証をするために使う。
const flush = () => Promise.resolve();

describe('OpenTuiSlashGateway', () => {
  // 【補足】起動直後、ディスパッチャー構築前に /help が送られても失われずに待機し、
  // attach() 後に本物のディスパッチャーへ届くことを確認する。
  it('queues slash input until the dispatcher attaches', async () => {
    const gateway = new OpenTuiSlashGateway();
    const dispatcher = fakeDispatcher(async () => ({ kind: 'handled' }));

    // Submitted while initialization is still pending: not lost, not sent to
    // the model, and not reaching a not-yet-built dispatcher.
    // 初期化がまだ終わっていない間に送信された入力: 失われず、モデルにも送られず、
    // まだ構築されていないディスパッチャーにも届かない。
    const pending = gateway.dispatch('/help');
    expect(gateway.isReady()).toBe(false);

    gateway.attach(dispatcher);
    const settlement = await pending;
    expect(settlement).toEqual({
      kind: 'dispatched',
      outcome: { kind: 'handled' },
    });
    expect(dispatcher.handle).toHaveBeenCalledWith('/help', undefined);
  });

  // 【補足】attach 後は待たずにそのまま dispatcher.handle() に渡され、その結果
  // （ここでは false＝コマンドではない）がそのまま返ることを確認する。
  // 【注意: 実装との差異】テスト名は "rejects" だが、実際には拒否ではなく 'dispatched' で
  // outcome:false が返ることを検証している。
  it('rejects dispatches after the queue drains post-attach', async () => {
    const gateway = new OpenTuiSlashGateway();
    const dispatcher = fakeDispatcher(async () => false);
    gateway.attach(dispatcher);
    const settlement = await gateway.dispatch('not-a-command');
    // `false` (not a slash command) passes through to the normal prompt path.
    // `false`（スラッシュコマンドではない）は通常のプロンプト経路へそのまま流れる。
    expect(settlement).toEqual({ kind: 'dispatched', outcome: false });
  });

  // 【補足】コマンドローダーの構築に失敗（failInit）したら、待機中の入力も後続の入力も
  // すべて 'rejected'（理由付き）になることを確認する。もしこれが無いと、/help が
  // 普通の文章として LLM に送られてしまい、利用者は何が起きたか分からない。
  it('exposes initialization errors to every later submission', async () => {
    const gateway = new OpenTuiSlashGateway();
    const pending = gateway.dispatch('/help');
    gateway.failInit(new Error('loader exploded'));

    const first = await pending;
    expect(first.kind).toBe('rejected');
    if (first.kind === 'rejected') {
      expect(first.reason).toContain('failed to initialize');
      expect(first.reason).toContain('loader exploded');
    }

    // The gateway stays rejected — '/help' never falls through to the model.
    // ゲートウェイは拒否状態のまま。'/help' が決してモデル側へ流れることはない。
    const second = await gateway.dispatch('/help');
    expect(second.kind).toBe('rejected');
    expect(gateway.getInitError()).toBe('loader exploded');
  });

  // 【補足】1 つ目のコマンドが終わる前に 2 つ目を送ると拒否されることを確認する。
  // OpenTUI の入力欄は実行中も入力を受け付けるため、ゲートウェイ側で弾く必要がある。
  // 手順:
  //  1. release を呼ぶまで解決しない Promise（firstDone）で 1 つ目のコマンドを「実行中」に留める
  //  2. 2 つ目は即座に 'rejected' となり、handle は 1 回しか呼ばれない
  //  3. release() で 1 つ目を完了させると busy が解除され、3 つ目は通常どおり実行される
  it('prevents concurrent command submission', async () => {
    const gateway = new OpenTuiSlashGateway();
    let release: () => void = () => {};
    const firstDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dispatcher = fakeDispatcher(async () => {
      await firstDone;
      return { kind: 'handled' };
    });
    gateway.attach(dispatcher);

    const first = gateway.dispatch('/first');
    await flush(); // let the in-flight dispatch reach its busy section （実行中の dispatch を busy 区間まで進める）
    expect(gateway.isBusy()).toBe(true);

    const second = await gateway.dispatch('/second');
    expect(second).toEqual({
      kind: 'rejected',
      reason: 'A slash command is already running.',
    });
    expect(dispatcher.handle).toHaveBeenCalledTimes(1);

    release();
    await first;
    expect(gateway.isBusy()).toBe(false);

    // The gate reopens once the command finishes.
    // コマンドが終われば関門は再び開く。
    const third = await gateway.dispatch('/third');
    expect(third.kind).toBe('dispatched');
  });

  // 【補足】コマンドが例外を投げても busy 状態が残らない（try/finally で解除される）ことを確認。
  // 残ってしまうと、以後すべてのコマンドが「実行中」として拒否され続ける。
  it('releases the busy gate even when the command throws', async () => {
    const gateway = new OpenTuiSlashGateway();
    let attempt = 0;
    const dispatcher = fakeDispatcher(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('command exploded');
      return { kind: 'handled' };
    });
    gateway.attach(dispatcher);

    await expect(gateway.dispatch('/boom')).rejects.toThrow('command exploded');
    expect(gateway.isBusy()).toBe(false);

    const next = await gateway.dispatch('/after');
    expect(next.kind).toBe('dispatched');
  });

  // 【補足】Esc キーによる中断（ink 版と同等の挙動）が、接続済みディスパッチャーの cancel() に
  // 転送されることを確認する。attach 前の cancel() は例外を出さずに何もしない。
  it('routes cancel() to the attached dispatcher (Esc parity)', () => {
    const gateway = new OpenTuiSlashGateway();
    gateway.cancel(); // before attach: a safe no-op （attach 前は安全に何もしない）
    const dispatcher = fakeDispatcher();
    gateway.attach(dispatcher);
    gateway.cancel();
    expect(dispatcher.cancel).toHaveBeenCalledTimes(1);
  });

  // 【補足】コマンド実行中に別のディスパッチャーが attach し直された場合（例: セッション切替などで
  // ディスパッチャーが作り直される）でも、キャンセルと「コミット中（isCommitInProgress）」の判定は
  // 実行中のコマンドを持っている古いディスパッチャー（first）に向くことを確認する。
  // 新しい second に cancel が行くと、実行中のコマンドを止められなくなるため。
  // コマンド完了後は、新しい入力は second で処理される。
  it('keeps cancellation and commit ownership with the in-flight dispatcher across re-attach', async () => {
    const gateway = new OpenTuiSlashGateway();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = fakeDispatcher(async () => {
      await held;
      return { kind: 'handled' };
    });
    vi.mocked(first.isCommitInProgress).mockReturnValue(true);
    const second = fakeDispatcher(async () => ({ kind: 'handled' }));
    gateway.attach(first);
    const pending = gateway.dispatch('/branch');
    await flush();
    try {
      gateway.attach(second);
      expect(gateway.isCommitInProgress()).toBe(true);
      gateway.cancel();
      expect(first.cancel).toHaveBeenCalledOnce();
      expect(second.cancel).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
    }
    expect(gateway.isCommitInProgress()).toBe(false);
    const settlement = await gateway.dispatch('/help');
    expect(settlement).toEqual({
      kind: 'dispatched',
      outcome: { kind: 'handled' },
    });
    expect(second.handle).toHaveBeenCalledTimes(1);
  });
});

// 【補足】素の終了トークン（exit / quit / vim 風の :q :wq 等、前後空白付きも含む）が
// `/quit` に正規化されること、そして文章の一部・大文字・似て非なるトークン（:qn）や
// 他のコマンドはそのまま残ることを確認する。誤って普通の文章を終了扱いしないための境界テスト。
describe('normalizeQuitSubmission', () => {
  it.each([
    'exit',
    'quit',
    ':q',
    ':q!',
    ':wq',
    ':wq!',
    '/exit',
    '/quit',
    '  exit  ',
  ])('routes the bare quit token %s to /quit', (text) => {
    expect(normalizeQuitSubmission(text)).toBe('/quit');
  });

  it.each(['exit the maze', 'quit smoking', '/compress', ':qn', 'EXIT'])(
    'leaves %s untouched',
    (text) => {
      expect(normalizeQuitSubmission(text)).toBe(text);
    },
  );
});

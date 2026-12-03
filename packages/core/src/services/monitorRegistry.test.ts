/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import {
  MAX_RETAINED_TERMINAL_MONITORS,
  MonitorRegistry,
  type MonitorNotificationMeta,
  type MonitorTaskRegistration,
} from './monitorRegistry.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import { runWithInvocationContext } from '../utils/invocation-context.js';

// 【補足】このファイルの役割: monitorRegistry.ts の MonitorRegistry（Monitor ツールが起動した
// 長時間監視プロセスの台帳）の単体テスト。実プロセスは起動せず、エントリを直接 register() して
// emitEvent()/complete()/fail()/cancel() を呼び、次の点を検証する:
//   - 通知コールバックに渡る表示用テキスト・モデル向け XML（<task-notification>）・メタ情報の内容
//   - サブエージェント所有（ownerAgentId）のモニターの通知の振り分け
//   - 終了通知が 1 回だけ出ること（再入・二重終了の防止）、maxEvents/アイドルタイムアウトによる自動停止
//   - XML エスケープや制御文字・BIDI 文字の除去（モデルや端末への注入対策）
//   - 保持件数・同時実行数の上限、状態変化コールバック
// vi.useFakeTimers() で setTimeout を偽の時計に置き換え、アイドルタイムアウトを即座に検証している。

// 【補足】Partial<T> は T の全プロパティを省略可能にした型。テストでは必要な項目だけ上書きする。
type Opts = Partial<MonitorTaskRegistration>;

// 【補足】既定値で埋めたモニターエントリを作るヘルパー。スプレッド構文 ...overrides で
// 指定した項目だけ上書きする（Java のビルダーで一部だけ設定するイメージ）。
function createEntry(overrides: Opts = {}): MonitorTaskRegistration {
  return {
    monitorId: 'mon-1',
    command: 'tail -f /var/log/app.log',
    description: 'watch app logs',
    status: 'running' as const,
    startTime: Date.now(),
    abortController: new AbortController(),
    eventCount: 0,
    lastEventTime: 0,
    maxEvents: 1000,
    idleTimeoutMs: 300_000,
    droppedLines: 0,
    outputFile: '/tmp/monitor-mon-1.log',
    ...overrides,
  };
}

/** The i-th notification's `[displayText, modelText, meta]`. （i 番目の通知の引数 `[表示用テキスト, モデル向けテキスト, メタ情報]`。） */
const nth = (cb: Mock, i = 0) =>
  cb.mock.calls[i] as [string, string, MonitorNotificationMeta];

describe('MonitorRegistry', () => {
  let registry: MonitorRegistry;

  beforeEach(() => {
    vi.useFakeTimers();
    registry = new MonitorRegistry();
  });

  afterEach(() => {
    // Cancel all to clear idle timers before restoring real timers
    // 本物のタイマーに戻す前に全モニターをキャンセルし、アイドルタイマーを片付ける
    registry.abortAll();
    vi.useRealTimers();
  });

  // 【補足】以下はテストを短く書くためのヘルパー群。
  // reg: 指定 ID でモニターを登録するだけ。
  const reg = (monitorId: string, o: Opts = {}) =>
    registry.register(createEntry({ monitorId, ...o }));

  /** Registers `mon-1` (with overrides) behind a parent notification callback. （親の通知コールバックを設定した上で `mon-1` を登録する。） */
  function watch(overrides: Opts = {}) {
    const callback = vi.fn();
    registry.setNotificationCallback(callback);
    const entry = registry.register(createEntry(overrides));
    return { callback, entry, ac: entry.abortController };
  }

  /** Watches `mon-1`, runs `act`, and returns the first notification. （`mon-1` を監視し、`act` を実行して最初の通知を返す。） */
  function firstNotice(act: () => void, o: Opts = {}) {
    const { callback } = watch(o);
    act();
    return nth(callback);
  }
  const emitOnce = (line: string, o: Opts = {}) =>
    firstNotice(() => registry.emitEvent('mon-1', line), o);

  /** An abort listener that flushes a buffered partial line, as the Monitor tool does. （Monitor ツールと同様に、中断時にバッファ中の未完の行を吐き出す abort リスナーを付ける。） */
  const flushOnAbort = (ac: AbortController, line: string) =>
    ac.signal.addEventListener(
      'abort',
      () => registry.emitEvent('mon-1', line),
      { once: true },
    );

  /** Registers an `agent-1` monitor behind parent and owner callbacks, runs `act`. （親と所有エージェント `agent-1` の両方のコールバックを設定してモニターを登録し、`act` を実行する。） */
  function routeOwned(act: () => void) {
    const parentCallback = vi.fn();
    const ownerCallback = vi.fn();
    registry.setNotificationCallback(parentCallback);
    registry.setAgentNotificationCallback('agent-1', ownerCallback);
    registry.register(createEntry({ ownerAgentId: 'agent-1' }));
    act();
    return { parentCallback, ownerCallback };
  }

  /** Owner notification and lifecycle callbacks for `agent-1`. （`agent-1` 用の所有者通知コールバックとライフサイクルコールバックを設定する。） */
  function ownAgent1() {
    const owner = vi.fn();
    const lifecycle = vi.fn();
    registry.setAgentNotificationCallback('agent-1', owner);
    registry.setAgentLifecycleCallback('agent-1', lifecycle);
    return { owner, lifecycle };
  }

  /** Registers and completes `n` monitors named `<prefix>-<i>`, 1ms apart. （`<prefix>-<i>` という名前のモニターを n 個、1ms 間隔で登録して完了させる。終了済みエントリの保持上限のテスト用。） */
  function fillTerminal(n: number, prefix: string) {
    for (let i = 0; i < n; i++) {
      reg(`${prefix}-${i}`);
      registry.complete(`${prefix}-${i}`, 0);
      vi.advanceTimersByTime(1);
    }
  }

  // 【補足】古い購読者が clear を呼んでも、後から登録された新しいコールバックは消されないことを確認
  // （UI コンポーネントの再マウント時などに、古い後始末が新しい購読を壊さないため）。
  it('does not let an old owner clear a newer status callback', () => {
    const old = vi.fn();
    const current = vi.fn();
    registry.setStatusChangeCallback(old);
    registry.setStatusChangeCallback(current);
    registry.clearStatusChangeCallback(old);
    registry.register(createEntry());
    expect(current).toHaveBeenCalledTimes(1);
    registry.clearStatusChangeCallback(current);
    registry.cancel('mon-1');
    expect(current).toHaveBeenCalledTimes(1);
  });

  it('registers and retrieves a monitor', () => {
    const entry = createEntry();
    registry.register(entry);
    expect(registry.get('mon-1')).toBe(entry);
  });

  // 【補足】登録時に AsyncLocalStorage 系のコンテキスト（todoWorkChainContext）から作業チェーン ID を取り込むことを確認。
  it('captures the Todo work-chain owner at registration', () => {
    const entry = todoWorkChainContext.run('work-chain-1', () =>
      registry.register(createEntry()),
    );

    expect(entry.todoWorkChainId).toBe('work-chain-1');
  });

  // 【補足】登録したときのターン（プロンプト ID）を記録し、終了通知のメタ情報にも載せることを確認。
  // 通知を「どのターンで起動したモニターの結果か」に紐づけるために使われる。
  it('carries the registering turn on the terminal notification', () => {
    const callback = vi.fn();
    registry.setNotificationCallback(callback);
    const entry = promptIdContext.run('turn-42', () =>
      registry.register(createEntry()),
    );

    registry.complete('mon-1', 0);

    expect(entry.sourceTurnId).toBe('turn-42');
    expect(nth(callback)[2].sourceTurnId).toBe('turn-42');
  });

  // 【補足】ターンのコンテキスト外で登録した場合は sourceTurnId が付かないことを確認。
  it('leaves the registering turn unattributed without turn context', () => {
    const callback = vi.fn();
    registry.setNotificationCallback(callback);
    const entry = registry.register(createEntry());

    registry.complete('mon-1', 0);

    expect(entry.sourceTurnId).toBeUndefined();
    expect(nth(callback)[2].sourceTurnId).toBeUndefined();
  });

  // In a daemon/ACP session the two stores hold different values: the
  // invocation store carries the bridge-minted promptId the consumer matches
  // on, while `promptIdContext` carries `${sessionId}########${turn}`. Testing
  // only the latter would let a regression that drops the invocation arm stay
  // green while every result silently reverts to a separate automatic turn.
  //
  // 日本語
  // デーモン/ACP セッションでは 2 つのストアが異なる値を持つ: 呼び出しコンテキスト（invocation）の
  // ストアには、利用側が照合に使うブリッジ発行の promptId が入り、`promptIdContext` には
  // `${sessionId}########${turn}` が入る。後者だけをテストしていると、invocation 側の分岐を
  // 落とす退行があってもテストは緑のままで、すべての結果が黙って別の自動ターン扱いに戻ってしまう。
  it('prefers the invocation-context turn over the prompt-id context', () => {
    const callback = vi.fn();
    registry.setNotificationCallback(callback);
    const entry = promptIdContext.run('local-turn', () =>
      runWithInvocationContext(
        { version: 1, sessionId: 's', promptId: 'invocation-turn' },
        () => registry.register(createEntry()),
      ),
    );

    registry.complete('mon-1', 0);

    expect(entry.sourceTurnId).toBe('invocation-turn');
    expect(nth(callback)[2].sourceTurnId).toBe('invocation-turn');
  });

  // 【補足】呼び出し側が明示的に sourceTurnId を渡した場合は、コンテキストの値で上書きしないことを確認。
  it('keeps a caller-supplied turn instead of re-attributing it', () => {
    const entry = promptIdContext.run('ctx-turn', () =>
      registry.register(createEntry({ sourceTurnId: 'caller-turn' })),
    );

    expect(entry.sourceTurnId).toBe('caller-turn');
  });

  // 【補足】emitEvent() で 1 行を通知すると、表示用テキストに説明と行が、モデル向け XML に
  // 種別・状態・イベント数・行の内容が含まれ、メタ情報にも同じ値が入ることを確認。
  it('emits event notification via callback', () => {
    const { callback } = watch();
    registry.emitEvent('mon-1', 'hello world');

    expect(callback).toHaveBeenCalledOnce();
    const [displayText, modelText, meta] = nth(callback);
    expect(displayText).toContain('watch app logs');
    expect(displayText).toContain('hello world');
    expect(modelText).toContain('<kind>monitor</kind>');
    expect(modelText).toContain('<status>running</status>');
    expect(modelText).toContain('<event-count>1</event-count>');
    expect(modelText).toContain('hello world');
    expect(meta.monitorId).toBe('mon-1');
    expect(meta.status).toBe('running');
    expect(meta.eventCount).toBe(1);
  });

  // 【補足】サブエージェント所有のモニターのイベントは、親ではなく所有エージェントのコールバックにだけ届く。
  it('routes owner monitor event notifications to the owning agent callback only', () => {
    const { parentCallback, ownerCallback } = routeOwned(() =>
      registry.emitEvent('mon-1', 'owned line'),
    );

    expect(parentCallback).not.toHaveBeenCalled();
    expect(ownerCallback).toHaveBeenCalledOnce();
    const [, modelText, meta] = nth(ownerCallback);
    expect(modelText).toContain('owned line');
    expect(meta.ownerAgentId).toBe('agent-1');
  });

  // 【補足】所有エージェントのコールバックが未設定でも、親に誤って流さない（他エージェントの出力の混入防止）。
  it('does not fall back to the parent callback when owner callback is missing', () => {
    const { callback } = watch({ ownerAgentId: 'agent-1' });
    registry.emitEvent('mon-1', 'owned line');
    expect(callback).not.toHaveBeenCalled();
  });

  // 【補足】通知なし（notify: false）でキャンセルされた所有モニターについては、通常通知は出さず
  // ライフサイクルコールバックだけで所有エージェントを起こす。abort 時の未完行の吐き出しも捨てられる。
  it('wakes owner lifecycle callback for silent owner cancellation only', () => {
    const { owner, lifecycle } = ownAgent1();
    const entry = registry.register(createEntry({ ownerAgentId: 'agent-1' }));
    flushOnAbort(entry.abortController, 'late partial line');

    registry.cancel('mon-1', { notify: false });

    expect(registry.get('mon-1')!.eventCount).toBe(0);
    expect(owner).not.toHaveBeenCalled();
    expect(lifecycle).toHaveBeenCalledOnce();
  });

  // 【補足】終了通知が出る場合は通常通知で起きるので、ライフサイクルコールバックは呼ばない。
  it('does not lifecycle-wake owner monitors that emit terminal notifications', () => {
    const { owner, lifecycle } = ownAgent1();
    registry.register(createEntry({ ownerAgentId: 'agent-1' }));

    registry.complete('mon-1', 0);

    expect(owner).toHaveBeenCalledOnce();
    expect(lifecycle).not.toHaveBeenCalled();
  });

  // 【補足】reset() はエントリが無くても所有エージェント用コールバックを消す（古いエージェントへの誤配送防止）。
  it('reset clears stale owner callbacks even when there are no entries', () => {
    const { owner, lifecycle } = ownAgent1();

    registry.reset();
    registry.register(createEntry({ ownerAgentId: 'agent-1' }));
    registry.emitEvent('mon-1', 'line after reset');
    registry.cancel('mon-1', { notify: false });

    expect(owner).not.toHaveBeenCalled();
    expect(lifecycle).not.toHaveBeenCalled();
  });

  // 【補足】終了（completed）通知も所有エージェントのコールバックにだけ届くことを確認。
  it('routes owner monitor terminal notifications to the owning agent callback', () => {
    const { parentCallback, ownerCallback } = routeOwned(() =>
      registry.complete('mon-1', 0),
    );

    expect(parentCallback).not.toHaveBeenCalled();
    expect(ownerCallback).toHaveBeenCalledOnce();
    const [, modelText, meta] = nth(ownerCallback);
    expect(modelText).toContain('<status>completed</status>');
    expect(meta.status).toBe('completed');
    expect(meta.ownerAgentId).toBe('agent-1');
  });

  // 【補足】登録コールバック（UI 等への新規モニター通知）はトップレベル（所有者なし）のモニターだけが対象。
  it('only emits register callbacks for top-level monitors', () => {
    const registerCallback = vi.fn();
    registry.setRegisterCallback(registerCallback);

    reg('top');
    reg('owned', { ownerAgentId: 'a1' });

    expect(registerCallback).toHaveBeenCalledOnce();
    expect(registerCallback.mock.calls[0][0].monitorId).toBe('top');
  });

  // 【補足】hasRunningForOwner() が所有者ごとの実行中モニター有無を正しく返すことを確認。
  it('reports whether an owner has running monitors', () => {
    reg('top');
    reg('owned-1', { ownerAgentId: 'a1' });
    reg('owned-2', { ownerAgentId: 'a2' });

    expect(registry.hasRunningForOwner('a1')).toBe(true);
    expect(registry.hasRunningForOwner('missing')).toBe(false);

    registry.complete('owned-1', 0);

    expect(registry.hasRunningForOwner('a1')).toBe(false);
    expect(registry.hasRunningForOwner('a2')).toBe(true);
  });

  // 【補足】cancelRunningForOwner() は指定した所有者のモニターだけを中断し、他の所有者のものには触れない。
  // サブエージェント終了時の後始末として使われる。
  it('cancels running monitors for a specific owner without notifying', () => {
    const ownerCallback = vi.fn();
    registry.setAgentNotificationCallback('agent-1', ownerCallback);
    const ac1 = reg('owned-1', { ownerAgentId: 'agent-1' }).abortController;
    const ac2 = reg('owned-2', { ownerAgentId: 'agent-2' }).abortController;

    registry.cancelRunningForOwner('agent-1', { notify: false });

    expect(ac1.signal.aborted).toBe(true);
    expect(ac2.signal.aborted).toBe(false);
    expect(registry.get('owned-1')!.status).toBe('cancelled');
    expect(registry.get('owned-2')!.status).toBe('running');
    expect(ownerCallback).not.toHaveBeenCalled();
  });

  // 【補足】終了済みエントリの保持上限が満杯の状態でキャンセルすると、キャンセル中に古いエントリが
  // 刈り込まれる（配列が変化する）。それでも対象の全モニターが漏れなくキャンセルされることを確認。
  it('cancels all running owner monitors even when cancellation prunes entries', () => {
    fillTerminal(MAX_RETAINED_TERMINAL_MONITORS, 'old');
    const owned = ['owned-1', 'owned-2'].map((id) =>
      reg(id, { ownerAgentId: 'agent-1' }),
    );

    registry.cancelRunningForOwner('agent-1', { notify: false });

    expect(owned.every((e) => e.abortController.signal.aborted)).toBe(true);
    expect(registry.get('owned-1')!.status).toBe('cancelled');
    expect(registry.get('owned-2')!.status).toBe('cancelled');
    expect(registry.getAll()).toHaveLength(MAX_RETAINED_TERMINAL_MONITORS);
  });

  it('increments eventCount on each emitEvent', () => {
    registry.register(createEntry());
    registry.emitEvent('mon-1', 'line 1');
    registry.emitEvent('mon-1', 'line 2');
    registry.emitEvent('mon-1', 'line 3');

    expect(registry.get('mon-1')!.eventCount).toBe(3);
  });

  // 【補足】complete() で状態・終了時刻が設定され、終了通知が 1 回出ること。コマンド文字列中の
  // " & < などが XML エスケープされることも確認している。
  it('completes a monitor and emits terminal notification', () => {
    const { callback, entry } = watch({ command: 'grep "a&b" < /dev/null' });

    registry.complete('mon-1', 0);

    expect(entry.status).toBe('completed');
    expect(entry.endTime).toBeDefined();
    expect(callback).toHaveBeenCalledOnce();
    const [displayText, modelText] = nth(callback);
    expect(displayText).toContain('completed');
    expect(modelText).toContain('<status>completed</status>');
    expect(modelText).toContain(
      '<command>grep &quot;a&amp;b&quot; &lt; /dev/null</command>',
    );
    expect(modelText).toContain('Exited with code 0');
  });

  it('fails a monitor and emits terminal notification', () => {
    const { callback, entry } = watch();

    registry.fail('mon-1', 'spawn ENOENT');

    expect(entry.status).toBe('failed');
    expect(callback).toHaveBeenCalledOnce();
    const [displayText, modelText] = nth(callback);
    expect(displayText).toContain('failed');
    expect(modelText).toContain('<status>failed</status>');
    expect(modelText).toContain('spawn ENOENT');
  });

  it('cancels a running monitor and aborts its controller', () => {
    const { abortController: ac } = registry.register(createEntry());

    registry.cancel('mon-1');

    expect(registry.get('mon-1')!.status).toBe('cancelled');
    expect(ac.signal.aborted).toBe(true);
  });

  // 【補足】キャンセル時、abort リスナーが吐き出した未完の行がまず通知され、その後に
  // cancelled の終了通知が出る（出力を取りこぼさない順序）ことを確認。
  it('lets cancel abort handlers flush partial output before settling', () => {
    const { callback, entry, ac } = watch();
    flushOnAbort(ac, 'last partial line');

    registry.cancel('mon-1');

    expect(entry.status).toBe('cancelled');
    expect(entry.eventCount).toBe(1);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(nth(callback, 0)[1]).toContain('last partial line');
    expect(nth(callback, 1)[1]).toContain('<status>cancelled</status>');
  });

  it('supports silent cancellation without terminal notification', () => {
    const { callback } = watch();

    registry.cancel('mon-1', { notify: false });

    expect(registry.get('mon-1')!.status).toBe('cancelled');
    expect(callback).not.toHaveBeenCalled();
  });

  it('no-op: complete after cancel (one-shot terminal guard)', () => {
    const { callback } = watch();

    registry.cancel('mon-1');
    registry.complete('mon-1', 0);

    expect(registry.get('mon-1')!.status).toBe('cancelled');
    expect(callback).toHaveBeenCalledTimes(1); // only cancel notification （キャンセル通知のみ）
  });

  it('no-op: emitEvent after cancel', () => {
    const { callback } = watch();

    registry.cancel('mon-1');
    registry.emitEvent('mon-1', 'late line');

    // Only the cancel notification, no event notification
    // キャンセル通知のみで、イベント通知は出ない
    expect(callback).toHaveBeenCalledTimes(1);
    expect(registry.get('mon-1')!.eventCount).toBe(0);
  });

  it('auto-stops when maxEvents is reached', () => {
    const { callback, ac } = watch({ maxEvents: 3 });

    registry.emitEvent('mon-1', 'line 1');
    registry.emitEvent('mon-1', 'line 2');
    registry.emitEvent('mon-1', 'line 3'); // triggers auto-stop （ここで自動停止が発動）

    expect(registry.get('mon-1')!.status).toBe('completed');
    expect(ac.signal.aborted).toBe(true);
    // 3 event notifications + 1 terminal notification ("Max events reached")
    // イベント通知 3 回 + 終了通知 1 回（"Max events reached"）
    expect(callback).toHaveBeenCalledTimes(4);
    const [, terminalModelText] = nth(callback, 3);
    expect(terminalModelText).toContain('Max events reached');
    expect(terminalModelText).toContain('<status>completed</status>');
  });

  it('auto-stop is re-entrancy safe: abort-driven flush cannot overshoot maxEvents or double-emit terminal', () => {
    // The Monitor tool's abort listener flushes a buffered line back into
    // emitEvent() synchronously. Before the fix that re-entrant call saw
    // status === 'running', pushed eventCount past maxEvents and emitted a
    // second "Max events reached"; now settle() runs before abort() so it
    // short-circuits on the status guard.
    //
    // 日本語
    // Monitor ツールの abort リスナーは、バッファ中の行を同期的に emitEvent() へ吐き戻す。
    // 修正前は、その再入呼び出しが status === 'running' を見てしまい、eventCount が maxEvents を超え、
    // 2 回目の "Max events reached" を出していた。現在は abort() より前に settle()（状態確定）を実行するので、
    // 再入呼び出しは状態チェックで即座に打ち切られる。
    const { callback, entry, ac } = watch({ maxEvents: 2 });
    flushOnAbort(ac, 'flushed-after-abort');

    registry.emitEvent('mon-1', 'line 1');
    registry.emitEvent('mon-1', 'line 2'); // triggers auto-stop + abort flush （自動停止と abort 時の吐き出しが起きる）

    expect(entry.status).toBe('completed');
    // eventCount must NOT exceed maxEvents; the flush must be dropped.
    // eventCount は maxEvents を超えてはならない。吐き出された行は捨てられる必要がある。
    expect(entry.eventCount).toBe(2);
    expect(ac.signal.aborted).toBe(true);
    // Exactly 2 events + 1 terminal: no flushed line, no second terminal.
    // ちょうどイベント 2 回 + 終了 1 回: 吐き出し行も 2 回目の終了通知も無い。
    expect(callback).toHaveBeenCalledTimes(3);
    const terminalCalls = callback.mock.calls.filter(
      (args) =>
        typeof args[1] === 'string' &&
        (args[1] as string).includes('Max events reached'),
    );
    expect(terminalCalls).toHaveLength(1);
    // And no flushed content leaked into any notification.
    // さらに、吐き出された内容がどの通知にも漏れていないこと。
    for (const args of callback.mock.calls) {
      expect(args[0]).not.toContain('flushed-after-abort');
      expect(args[1]).not.toContain('flushed-after-abort');
    }
  });

  it('caps notification descriptions at the label max length including ellipsis', () => {
    // The 80-char cap (NOTIFICATION_LABEL_MAX_LENGTH in terminalSafe.ts) is
    // documented in the tool schema and mirrored by the Monitor tool: longer
    // descriptions truncate to exactly 80 chars including the ellipsis, not 83.
    // 80 文字の上限（terminalSafe.ts の NOTIFICATION_LABEL_MAX_LENGTH）はツールのスキーマに記載され、
    // Monitor ツール側でも同じ値を使っている。長い説明は、省略記号 '...' を含めてちょうど 80 文字に
    // 切り詰められる（83 文字ではない）。
    const [displayText, modelText] = emitOnce('evt', {
      description: 'A'.repeat(200),
    });
    const displayMatch = displayText.match(/Monitor "([^"]*)"/);
    expect(displayMatch).not.toBeNull();
    expect(displayMatch![1]!.length).toBeLessThanOrEqual(80);
    expect(displayMatch![1]!.endsWith('...')).toBe(true);

    // The `"` around the description in <summary> are literal template
    // chars; only the description itself flows through escapeXml.
    // <summary> 内の説明を囲む `"` はテンプレートのリテラル文字であり、escapeXml を通るのは説明本体だけ。
    const modelMatch = modelText.match(/<summary>Monitor "([^"]*)"/);
    expect(modelMatch).not.toBeNull();
    expect(modelMatch![1]!.length).toBeLessThanOrEqual(80);
    expect(modelMatch![1]!.endsWith('...')).toBe(true);
  });

  it('auto-stops on idle timeout', () => {
    const { callback, ac } = watch({ idleTimeoutMs: 5000 });

    // Fast-forward past the idle timeout
    // アイドルタイムアウトを過ぎるまで偽の時計を進める
    vi.advanceTimersByTime(5001);

    expect(registry.get('mon-1')!.status).toBe('completed');
    expect(ac.signal.aborted).toBe(true);
    // Terminal notification from idle timeout
    // アイドルタイムアウトによる終了通知
    expect(callback).toHaveBeenCalledOnce();
    expect(nth(callback)[1]).toContain('Idle timeout');
  });

  // 【補足】アイドルタイムアウトによる停止でも、未完の行が先に通知されてから終了通知が出ることを確認。
  it('lets idle-timeout abort handlers flush partial output before settling', () => {
    const { callback, entry, ac } = watch({ idleTimeoutMs: 5000 });
    flushOnAbort(ac, 'idle partial line');

    vi.advanceTimersByTime(5001);

    expect(entry.status).toBe('completed');
    expect(entry.eventCount).toBe(1);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(nth(callback, 0)[1]).toContain('idle partial line');
    expect(nth(callback, 1)[1]).toContain('Idle timeout');
  });

  it('resets idle timer on emitEvent', () => {
    registry.register(createEntry({ idleTimeoutMs: 5000 }));

    // Advance 4s, emit event, advance 4s again — should NOT timeout
    // 4 秒進めてイベントを出し、さらに 4 秒進める ― タイムアウトしてはならない（イベントでタイマーがリセットされるため）
    vi.advanceTimersByTime(4000);
    registry.emitEvent('mon-1', 'keep alive');
    vi.advanceTimersByTime(4000);

    expect(registry.get('mon-1')!.status).toBe('running');

    // Now advance past the timeout
    // 今度はタイムアウトを越えるまで進める
    vi.advanceTimersByTime(2000);
    expect(registry.get('mon-1')!.status).toBe('completed');
  });

  it('getRunning filters by status', () => {
    ['a', 'b', 'c'].forEach((id) => reg(id));

    registry.complete('a', 0);
    registry.cancel('c');

    const running = registry.getRunning();
    expect(running).toHaveLength(1);
    expect(running[0].monitorId).toBe('b');
  });

  it('abortAll cancels all running monitors', () => {
    const ac1 = reg('a').abortController;
    const ac2 = reg('b').abortController;

    registry.abortAll();

    expect(ac1.signal.aborted).toBe(true);
    expect(ac2.signal.aborted).toBe(true);
    expect(registry.get('a')!.status).toBe('cancelled');
    expect(registry.get('b')!.status).toBe('cancelled');
  });

  // 【補足】長すぎるイベント行はモデルのコンテキストを圧迫しないよう切り詰められることを確認。
  it('truncates long event lines', () => {
    const [, modelText] = emitOnce('x'.repeat(3000));
    expect(modelText).toContain('...[truncated]');
    expect(modelText).not.toContain('x'.repeat(3000));
  });

  // 【補足】プロセス出力は信頼できない入力。XML の特殊文字をエスケープしないと、出力に含まれる
  // タグで通知 XML の構造を壊したり偽装したりできてしまう（プロンプトインジェクション対策）。
  it('escapes XML metacharacters in event lines', () => {
    const [, modelText] = emitOnce('<script>alert("xss")</script>');
    expect(modelText).toContain('&lt;script&gt;');
    expect(modelText).not.toContain('<script>');
    // Only one closing task-notification tag
    // 閉じタグ </task-notification> は 1 つだけ（出力で XML を閉じられていない）
    expect(modelText.match(/<\/task-notification>/g)!.length).toBe(1);
  });

  it('escapes double and single quotes in event lines (defensive for attribute contexts)', () => {
    const [, modelText] = emitOnce(`she said "hi" and it's ok`);
    expect(modelText).toContain('&quot;hi&quot;');
    expect(modelText).toContain('it&apos;s');
    expect(modelText).not.toContain('"hi"');
    expect(modelText).not.toContain("it's");
  });

  it('strips control characters from the displayText (defense-in-depth, not just XML)', () => {
    // NUL, BEL, ESC and a C1 control: the XML path is already escape-safe,
    // but displayText must not leak these bytes into a terminal either.
    // NUL、BEL、ESC と C1 制御文字: XML 側は既にエスケープで安全だが、
    // displayText からもこれらのバイトを端末に漏らしてはならない（端末エスケープシーケンスによる表示改ざん対策）。
    const [displayText] = emitOnce('before\x00mid\x07\x1B[31mafter\u0085end');
    // No C0 (except tab) or C1 controls remain. Iterating code points keeps
    // control characters out of a regex literal (`no-control-regex`).
    // C0（タブを除く）・C1 の制御文字が残っていないこと。正規表現リテラルに制御文字を書くと
    // lint ルール `no-control-regex` に引っかかるので、コードポイントを 1 文字ずつ調べている。
    for (let i = 0; i < displayText.length; i++) {
      const code = displayText.charCodeAt(i);
      const isForbidden =
        (code < 0x20 && code !== 0x09) || (code >= 0x80 && code <= 0x9f);
      expect(isForbidden).toBe(false);
    }
    expect(displayText).toContain('before');
    expect(displayText).toContain('mid');
    expect(displayText).toContain('after');
    expect(displayText).toContain('end');
  });

  // 【補足】fail() の詳細メッセージ（モデル向け XML の <result>）からも制御文字が除去されることを確認。
  it('strips control characters from terminal detail XML', () => {
    const [, modelText] = firstNotice(() =>
      registry.fail('mon-1', 'before\x00mid\x1B[31mafter\u0085end'),
    );
    expect(modelText).toContain('<result>beforemid[31mafterend</result>');
    expect(modelText).not.toContain('\x00');
    expect(modelText).not.toContain('\x1B');
    expect(modelText).not.toContain('\u0085');
  });

  it('strips BIDI overrides from the streaming event <result>, not just the display line', () => {
    // The display line uses `safeEventLine`, but the model-facing <result>
    // used to render the raw line: the one path carrying live untrusted
    // process output (server logs, third-party stdout) to the model. All
    // nine codepoints of both ranges are pinned so a bound typo ships red.
    //
    // 日本語
    // 表示行は `safeEventLine` を使うが、モデル向けの <result> は以前、生の行をそのまま出していた。
    // ここは信頼できない実行中プロセスの出力（サーバーログ、サードパーティの stdout）をモデルに届ける
    // 唯一の経路である。両範囲の 9 つのコードポイントすべてを固定して検証するので、範囲の境界を
    // 書き間違えればテストが失敗する。
    // 【補足】BIDI（双方向テキスト）制御文字は、表示上の文字順を入れ替えて
    // ファイル名などを偽装できる（Trojan Source 攻撃）ため除去する。
    const [displayText, modelText] = emitOnce('/tmp/a‪‫‬‭‮evil⁦⁧⁨⁩/out.log');
    expect(modelText).toContain('<result>/tmp/aevil/out.log</result>');
    const bidi = '‪‫‬‭‮⁦⁧⁨⁩';
    for (const ch of bidi) {
      expect(modelText).not.toContain(ch);
      expect(displayText).not.toContain(ch);
    }
  });

  // 【補足】ツール呼び出し ID（toolUseId）が XML とメタ情報の両方に載ることを確認（どのツール呼び出しの結果かの紐づけ）。
  it('propagates toolUseId in notification XML and meta', () => {
    const [, modelText, meta] = emitOnce('test line', {
      toolUseId: 'call-xyz',
    });
    expect(modelText).toContain('<tool-use-id>call-xyz</tool-use-id>');
    expect(meta.toolUseId).toBe('call-xyz');
  });

  it('does not throw without notification callback', () => {
    registry.register(createEntry());

    // Should not throw
    // 例外を投げないこと（コールバック未設定でも動く）
    registry.emitEvent('mon-1', 'line');
    registry.complete('mon-1', 0);
    expect(registry.get('mon-1')!.status).toBe('completed');
  });

  it('no-op on nonexistent monitorId for all methods', () => {
    const callback = vi.fn();
    registry.setNotificationCallback(callback);

    // None of these should throw
    // どれも例外を投げないこと（存在しない ID に対しては何もしない）
    registry.emitEvent('nonexistent', 'line');
    registry.complete('nonexistent', 0);
    registry.fail('nonexistent', 'err');
    registry.cancel('nonexistent');

    expect(callback).not.toHaveBeenCalled();
    expect(registry.get('nonexistent')).toBeUndefined();
  });

  // 【補足】終了コードが null（シグナル終了など）のときは <result> タグを出さない。
  it('complete with null exitCode omits result tag', () => {
    const [, modelText] = firstNotice(() => registry.complete('mon-1', null));
    expect(modelText).toContain('<status>completed</status>');
    expect(modelText).not.toContain('<result>');
  });

  it('setNotificationCallback(undefined) clears the callback', () => {
    const { callback } = watch();

    registry.setNotificationCallback(undefined);
    registry.emitEvent('mon-1', 'after clear');

    expect(callback).not.toHaveBeenCalled();
  });

  it('getAll returns all entries regardless of status', () => {
    ['a', 'b', 'c'].forEach((id) => reg(id));

    registry.complete('a', 0);
    registry.fail('b', 'err');

    const all = registry.getAll();
    expect(all).toHaveLength(3);
    expect(all.map((e) => e.status).sort()).toEqual([
      'completed',
      'failed',
      'running',
    ]);
  });

  // 【補足】終了済みエントリは上限件数までしか保持せず、古いもの（mon-0, mon-1）から捨てる（メモリリーク防止）。
  it('retains only a bounded number of terminal entries', () => {
    fillTerminal(MAX_RETAINED_TERMINAL_MONITORS + 2, 'mon');

    expect(registry.getAll()).toHaveLength(MAX_RETAINED_TERMINAL_MONITORS);
    expect(registry.get('mon-0')).toBeUndefined();
    expect(registry.get('mon-1')).toBeUndefined();
    expect(
      registry.get(`mon-${MAX_RETAINED_TERMINAL_MONITORS + 1}`),
    ).toBeDefined();
  });

  // 【補足】reset() で全エントリが消え、実行中モニターも中断され、後からアイドルタイマーが
  // 発火してエントリが復活しないことを確認。
  it('reset clears retained entries and running monitor timers', () => {
    reg('completed');
    registry.complete('completed', 0);
    const ac = reg('running').abortController;

    registry.reset();

    expect(registry.getAll()).toEqual([]);
    vi.advanceTimersByTime(300_001);
    expect(registry.getAll()).toEqual([]);
    expect(ac.signal.aborted).toBe(true);
  });

  // 【補足】同時実行数の上限（16）を超える登録は例外になる。終了したモニターは枠を空ける。
  it('rejects registration when max concurrent monitors reached', () => {
    for (let i = 0; i < 16; i++) reg(`mon-${i}`);
    expect(() => reg('mon-overflow')).toThrow('maximum concurrent monitors');
  });

  it('allows registration after completed monitors free up slots', () => {
    for (let i = 0; i < 16; i++) reg(`mon-${i}`);
    registry.complete('mon-0', 0);
    expect(() => reg('mon-new')).not.toThrow();
  });

  it('includes droppedLines count in terminal notification text', () => {
    const { callback, entry } = watch();

    // Simulate throttle drops (droppedLines is incremented by Monitor tool)
    // 間引き（throttle）による行の破棄を模擬する（droppedLines は Monitor ツール側で加算される）
    entry.droppedLines = 5;
    registry.complete('mon-1', 0);

    const [displayText, modelText] = nth(callback);
    expect(displayText).toContain('5 lines dropped due to throttling');
    expect(modelText).toContain('5 lines dropped due to throttling');
  });

  // 【補足】状態変化コールバック（UI のバックグラウンドタスク一覧の更新に使われる）がいつ呼ばれるかの検証。
  // 状態が変わるとき（登録・終了・reset）だけ呼ばれ、単なるイベント行では呼ばれないことが重要。
  describe('setStatusChangeCallback', () => {
    const expectChange = (
      cb: Mock,
      i: number,
      monitorId: string,
      status: string,
    ) => expect(cb.mock.calls[i]?.[0]).toMatchObject({ monitorId, status });

    it('fires once on register (nothing → running)', () => {
      const cb = vi.fn();
      registry.setStatusChangeCallback(cb);
      reg('a');
      expect(cb).toHaveBeenCalledTimes(1);
      expectChange(cb, 0, 'a', 'running');
    });

    it('fires on every running → terminal transition (complete / fail / cancel)', () => {
      const cb = vi.fn();
      ['a', 'b', 'c'].forEach((id) => reg(id));
      registry.setStatusChangeCallback(cb);

      registry.complete('a', 0);
      registry.fail('b', 'oops');
      registry.cancel('c');

      expect(cb).toHaveBeenCalledTimes(3);
      expectChange(cb, 0, 'a', 'completed');
      expectChange(cb, 1, 'b', 'failed');
      expectChange(cb, 2, 'c', 'cancelled');
    });

    it('does not fire on non-status events (emitEvent without auto-stop)', () => {
      reg('a', { maxEvents: 10 });
      const cb = vi.fn();
      registry.setStatusChangeCallback(cb);
      registry.emitEvent('a', 'log line 1');
      registry.emitEvent('a', 'log line 2');
      expect(cb).not.toHaveBeenCalled();
    });

    it('fires when emitEvent auto-stops at maxEvents (settle path)', () => {
      reg('a', { maxEvents: 2 });
      const cb = vi.fn();
      registry.setStatusChangeCallback(cb);
      registry.emitEvent('a', 'line 1');
      registry.emitEvent('a', 'line 2'); // this hits maxEvents, settle('completed') （maxEvents に達して settle('completed') が走る）
      expect(cb).toHaveBeenCalledTimes(1);
      expectChange(cb, 0, 'a', 'completed');
    });

    it('clearing the callback stops further notifications', () => {
      const cb = vi.fn();
      registry.setStatusChangeCallback(cb);
      reg('a');
      registry.setStatusChangeCallback(undefined);
      registry.complete('a', 0);
      expect(cb).toHaveBeenCalledTimes(1); // register only （登録時の 1 回のみ）
    });

    // 【補足】購読者のコールバックが例外を投げても、レジストリの処理（登録）は失敗しないことを確認。
    it('callback failure does not poison the registry', () => {
      const cb = vi.fn(() => {
        throw new Error('subscriber blew up');
      });
      registry.setStatusChangeCallback(cb);
      expect(() => reg('a')).not.toThrow();
      expect(registry.get('a')).toBeDefined();
    });

    it('fires once on reset() so dialog snapshots clear stale rows', () => {
      reg('a');
      reg('b');
      const cb = vi.fn();
      registry.setStatusChangeCallback(cb);
      registry.reset();
      expect(cb).toHaveBeenCalledTimes(1);
      expect(registry.getAll()).toEqual([]);
    });

    // 【補足】reset() 後の新しいモニターの登録とキャンセルで状態変化は 2 回（合計 3 回）出るが、
    // reset 前に設定した所有者用コールバックは消えているので呼ばれないことを確認。
    it('reset() clears owner callbacks while firing one reset statusChange', () => {
      const { owner, lifecycle } = ownAgent1();
      reg('a');
      const cb = vi.fn();
      registry.setStatusChangeCallback(cb);

      registry.reset();
      expect(cb).toHaveBeenCalledTimes(1);

      reg('after-reset', { ownerAgentId: 'agent-1' });
      registry.emitEvent('after-reset', 'line after reset');
      registry.cancel('after-reset', { notify: false });

      expect(cb).toHaveBeenCalledTimes(3);
      expect(owner).not.toHaveBeenCalled();
      expect(lifecycle).not.toHaveBeenCalled();
    });

    it('reset() on an empty registry does not fire statusChange', () => {
      const cb = vi.fn();
      registry.setStatusChangeCallback(cb);
      registry.reset();
      expect(cb).not.toHaveBeenCalled();
    });
  });

  // 【補足】終了通知を 1 回しか出さないための notified フラグの検証。
  // 終了通知が重複するとモデルに同じ結果が 2 回注入され、混乱の原因になる。
  describe('notified flag prevents duplicate terminal notifications', () => {
    const terminalCalls = (cb: Mock) =>
      cb.mock.calls.filter(
        (args: unknown[]) =>
          (args[1] as string).includes('<status>completed</status>') ||
          (args[1] as string).includes('<status>cancelled</status>'),
      );

    it('complete() then cancel() emits only one terminal notification', () => {
      const { callback } = watch();
      registry.complete('mon-1', 0);
      expect(terminalCalls(callback)).toHaveLength(1);
    });

    it('cancel({notify:false}) prevents subsequent complete() from emitting', () => {
      const { callback } = watch();

      registry.cancel('mon-1', { notify: false });
      registry.complete('mon-1', 0);

      const statusCalls = callback.mock.calls.filter((args: unknown[]) =>
        (args[1] as string).includes('<status>'),
      );
      expect(statusCalls).toHaveLength(0);
    });

    it('idle timeout then cancel emits only one terminal notification', () => {
      const { callback } = watch({ idleTimeoutMs: 100 });
      vi.advanceTimersByTime(100);
      expect(terminalCalls(callback)).toHaveLength(1);
    });
  });
});

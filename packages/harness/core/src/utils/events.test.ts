/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CoreEventEmitter,
  CoreEvent,
  coreEvents,
  type UserFeedbackPayload,
  type McpProgressPayload,
} from './events.js';

// 【補足】このファイルの役割: events.ts の CoreEventEmitter（Node.js の EventEmitter を拡張した
// core 全体のイベントバス）のテスト。coreEvents はプロセスに 1 つのシングルトンで、core 側から
// UI（packages/cli の Ink / OpenTUI 画面）へ「ユーザー向けフィードバック」「console 出力」「stdout/stderr 出力」
// 「モデル変更」「同意（consent）要求」「MCP 進捗」「ターン完了」などを通知するのに使われる。
// 重要な性質:
//   1. バックログ（backlog）: UI のリスナーが登録される前（CLI 起動直後など）に発生したイベントを
//      最大 10000 件まで溜めておき、drainBacklogs() で後から配送する。古いものから捨てる（FIFO）。
//   2. 会話セッション単位のフィルタ（onSessionEvent）: daemon で複数セッションが同時に動くとき、
//      payload.sessionId で自分のセッションのイベントだけを受け取る。
//   3. MaxListeners の動的調整: セッション数に応じてリスナー上限を引き上げ、誤ったリーク警告を防ぐ。

// 【補足】runLogger（ファイルへのログ出力）の副作用を消すためのモック。
vi.mock('./runLogger.js', () => ({
  runLogger: { log: vi.fn() },
}));

describe('CoreEventEmitter', () => {
  let events: CoreEventEmitter;

  // 【補足】シングルトン coreEvents ではなく、テストごとに新しいインスタンスを作って状態の持ち越しを防ぐ。
  beforeEach(() => {
    events = new CoreEventEmitter();
  });

  // 【補足】リスナーが既にいれば、バッファせず同期的に即配送されること。
  it('should emit feedback immediately when a listener is present', () => {
    const listener = vi.fn();
    events.on(CoreEvent.UserFeedback, listener);

    const payload = {
      severity: 'info' as const,
      message: 'Test message',
    };

    events.emitFeedback(payload.severity, payload.message);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining(payload));
  });

  // 【補足】リスナーが無い間に出したフィードバックはバックログに溜まり、
  // リスナー登録後に drainBacklogs() を呼ぶと配送されること（起動時の警告を UI が取りこぼさないため）。
  it('should buffer feedback when no listener is present', () => {
    const listener = vi.fn();
    const payload = {
      severity: 'warning' as const,
      message: 'Buffered message',
    };

    // Emit while no listeners attached
    // リスナー未登録の状態で発行する。
    events.emitFeedback(payload.severity, payload.message);
    expect(listener).not.toHaveBeenCalled();

    // Attach listener and drain
    // リスナーを登録し、バックログを吐き出す（drain）。
    events.on(CoreEvent.UserFeedback, listener);
    events.drainBacklogs();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining(payload));
  });

  // 【補足】バックログは最大 10000 件。10010 件発行すると最も古い 10 件（0〜9）が捨てられ、
  // 残りが発行順（FIFO）で配送されること。上限が無いと、UI が無いヘッドレス実行でメモリが増え続ける。
  it('should respect the backlog size limit and maintain FIFO order', () => {
    const listener = vi.fn();
    const MAX_BACKLOG_SIZE = 10000;

    for (let i = 0; i < MAX_BACKLOG_SIZE + 10; i++) {
      events.emitFeedback('info', `Message ${i}`);
    }

    events.on(CoreEvent.UserFeedback, listener);
    events.drainBacklogs();

    expect(listener).toHaveBeenCalledTimes(MAX_BACKLOG_SIZE);
    // Verify strictly that the FIRST call was Message 10 (0-9 dropped)
    // 最初の呼び出しが Message 10 であること（0〜9 は捨てられた）を厳密に確認する。
    expect(listener.mock.calls[0][0]).toMatchObject({ message: 'Message 10' });
    // Verify strictly that the LAST call was Message 109
    // 最後の呼び出しが最新のメッセージであることを厳密に確認する。
    // 【注意: 実装との差異】コメントは "Message 109" だが、MAX_BACKLOG_SIZE=10000 なので実際の期待値は
    // `Message ${10000 + 9}` = "Message 10009"（上限値が変わる前のコメントが残っていると思われる）。
    expect(listener.mock.lastCall?.[0]).toMatchObject({
      message: `Message ${MAX_BACKLOG_SIZE + 9}`,
    });
  });

  // 【補足】一度 drain したバックログは空になり、再度 drain しても二重配送されないこと。
  it('should clear the backlog after draining', () => {
    const listener = vi.fn();
    events.emitFeedback('error', 'Test error');

    events.on(CoreEvent.UserFeedback, listener);
    events.drainBacklogs();
    expect(listener).toHaveBeenCalledTimes(1);

    listener.mockClear();
    events.drainBacklogs();
    expect(listener).not.toHaveBeenCalled();
  });

  it('should include optional error object in payload', () => {
    const listener = vi.fn();
    events.on(CoreEvent.UserFeedback, listener);

    const error = new Error('Original error');
    events.emitFeedback('error', 'Something went wrong', error);

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'error',
        message: 'Something went wrong',
        error,
      }),
    );
  });

  it('should handle multiple listeners correctly', () => {
    const listenerA = vi.fn();
    const listenerB = vi.fn();

    events.on(CoreEvent.UserFeedback, listenerA);
    events.on(CoreEvent.UserFeedback, listenerB);

    events.emitFeedback('info', 'Broadcast message');

    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(1);
  });

  // 【補足】omitFromTranscript: true（画面表示のみで、会話記録 transcript には残さない）という
  // 付加情報が payload にそのまま渡ること。
  it('should preserve display-only transcript metadata', () => {
    const listener = vi.fn();
    events.on(CoreEvent.UserFeedback, listener);

    events.emitFeedback('info', 'Display only', undefined, {
      omitFromTranscript: true,
    });

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'info',
        message: 'Display only',
        omitFromTranscript: true,
      }),
    );
  });

  it('should stop receiving events after off() is called', () => {
    const listener = vi.fn();
    events.on(CoreEvent.UserFeedback, listener);

    events.emitFeedback('info', 'First message');
    expect(listener).toHaveBeenCalledTimes(1);

    events.off(CoreEvent.UserFeedback, listener);
    events.emitFeedback('info', 'Second message');
    expect(listener).toHaveBeenCalledTimes(1); // Still 1 （1 回のまま増えない）
  });

  // 【補足】再入（re-entrant）: drain 中に呼ばれたリスナーの中から、さらに emitFeedback する場合。
  // drain 開始時にバックログのスナップショットを取って空にしておかないと、ループ中に配列が変化して
  // 無限ループ・取りこぼし・順序の乱れが起きうる。その安全性を確認する。
  it('should handle re-entrant feedback emission during draining safely', () => {
    events.emitFeedback('info', 'Buffered 1');
    events.emitFeedback('info', 'Buffered 2');

    const listener = vi.fn((payload: UserFeedbackPayload) => {
      // When 'Buffered 1' is received, immediately emit another event.
      // 'Buffered 1' を受け取ったら、その場で別のイベントを発行する。
      if (payload.message === 'Buffered 1') {
        events.emitFeedback('warning', 'Re-entrant message');
      }
    });

    events.on(CoreEvent.UserFeedback, listener);
    events.drainBacklogs();

    // Expectation with atomic snapshot:
    // 1. loop starts with ['Buffered 1', 'Buffered 2']
    // 2. emits 'Buffered 1'
    // 3. listener fires for 'Buffered 1', calls emitFeedback('Re-entrant')
    // 4. emitFeedback sees listener attached, emits 'Re-entrant' synchronously
    // 5. listener fires for 'Re-entrant'
    // 6. loop continues, emits 'Buffered 2'
    // 7. listener fires for 'Buffered 2'
    //
    // 日本語
    // スナップショット方式（atomic snapshot）での期待される流れ:
    // 1. ループは ['Buffered 1', 'Buffered 2'] で開始する
    // 2. 'Buffered 1' を発行する
    // 3. リスナーが 'Buffered 1' で呼ばれ、emitFeedback('Re-entrant') を呼ぶ
    // 4. emitFeedback はリスナー登録済みと判断し、'Re-entrant' を同期的に即発行する
    // 5. リスナーが 'Re-entrant' で呼ばれる
    // 6. ループが続き、'Buffered 2' を発行する
    // 7. リスナーが 'Buffered 2' で呼ばれる

    expect(listener).toHaveBeenCalledTimes(3);
    expect(listener.mock.calls[0][0]).toMatchObject({ message: 'Buffered 1' });
    expect(listener.mock.calls[1][0]).toMatchObject({
      message: 'Re-entrant message',
    });
    expect(listener.mock.calls[2][0]).toMatchObject({ message: 'Buffered 2' });
  });

  // 【補足】ConsoleLog イベント: console.log/warn 等の出力を横取りして UI のデバッグコンソールに流すためのイベント【推測】。
  // UserFeedback と同様に「即時配送」「バッファ」「上限 10000 件」を確認する。
  describe('ConsoleLog Event', () => {
    it('should emit console log immediately when a listener is present', () => {
      const listener = vi.fn();
      events.on(CoreEvent.ConsoleLog, listener);

      const payload = {
        type: 'info' as const,
        content: 'Test log',
      };

      events.emitConsoleLog(payload.type, payload.content);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(expect.objectContaining(payload));
    });

    it('should buffer console logs when no listener is present', () => {
      const listener = vi.fn();
      const payload = {
        type: 'warn' as const,
        content: 'Buffered log',
      };

      // Emit while no listeners attached
      // リスナー未登録の状態で発行する。
      events.emitConsoleLog(payload.type, payload.content);
      expect(listener).not.toHaveBeenCalled();

      // Attach listener and drain
      // リスナーを登録し、バックログを吐き出す。
      events.on(CoreEvent.ConsoleLog, listener);
      events.drainBacklogs();

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(expect.objectContaining(payload));
    });

    it('should respect the backlog size limit for console logs', () => {
      const listener = vi.fn();
      const MAX_BACKLOG_SIZE = 10000;

      for (let i = 0; i < MAX_BACKLOG_SIZE + 10; i++) {
        events.emitConsoleLog('debug', `Log ${i}`);
      }

      events.on(CoreEvent.ConsoleLog, listener);
      events.drainBacklogs();

      expect(listener).toHaveBeenCalledTimes(MAX_BACKLOG_SIZE);
      // Verify strictly that the FIRST call was Log 10 (0-9 dropped)
      // 最初の呼び出しが Log 10 であること（0〜9 は捨てられた）を厳密に確認する。
      expect(listener.mock.calls[0][0]).toMatchObject({ content: 'Log 10' });
    });
  });

  // 【補足】Output イベント: stdout / stderr への生の書き込み（chunk と文字コード）を UI 側に渡すイベント。
  // isStderr で出力先を区別する。こちらもバッファと上限の挙動を確認する。
  describe('Output Event', () => {
    it('should emit output immediately when a listener is present', () => {
      const listener = vi.fn();
      events.on(CoreEvent.Output, listener);

      const payload = {
        isStderr: false,
        chunk: 'Test output',
        encoding: 'utf8' as BufferEncoding,
      };

      events.emitOutput(payload.isStderr, payload.chunk, payload.encoding);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(expect.objectContaining(payload));
    });

    it('should buffer output when no listener is present', () => {
      const listener = vi.fn();
      const payload = {
        isStderr: true,
        chunk: 'Buffered output',
      };

      // Emit while no listeners attached
      // リスナー未登録の状態で発行する。
      events.emitOutput(payload.isStderr, payload.chunk);
      expect(listener).not.toHaveBeenCalled();

      // Attach listener and drain
      // リスナーを登録し、バックログを吐き出す。
      events.on(CoreEvent.Output, listener);
      events.drainBacklogs();

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(expect.objectContaining(payload));
    });

    it('should respect the backlog size limit for output', () => {
      const listener = vi.fn();
      const MAX_BACKLOG_SIZE = 10000;

      for (let i = 0; i < MAX_BACKLOG_SIZE + 10; i++) {
        events.emitOutput(false, `Output ${i}`);
      }

      events.on(CoreEvent.Output, listener);
      events.drainBacklogs();

      expect(listener).toHaveBeenCalledTimes(MAX_BACKLOG_SIZE);
      // Verify strictly that the FIRST call was Output 10 (0-9 dropped)
      // 最初の呼び出しが Output 10 であること（0〜9 は捨てられた）を厳密に確認する。
      expect(listener.mock.calls[0][0]).toMatchObject({ chunk: 'Output 10' });
    });
  });

  // 【補足】ModelChanged: セッションの使用モデルが切り替わったことを通知（/model コマンドや 429 時のフォールバック等）。
  // ModelInfoChanged: モデルの情報（一覧やメタデータ）が更新されたことを引数なしで通知する。
  describe('ModelChanged Event', () => {
    it('should emit ModelChanged event with correct payload', () => {
      const listener = vi.fn();
      events.on(CoreEvent.ModelChanged, listener);

      const newModel = 'gemini-2.5-pro';
      events.emitModelChanged('sess-1', newModel);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        model: newModel,
      });
    });
  });

  describe('ModelInfoChanged Event', () => {
    it('should emit ModelInfoChanged event', () => {
      const listener = vi.fn();
      events.on(CoreEvent.ModelInfoChanged, listener);

      events.emitModelInfoChanged();

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith();
    });
  });

  // 【補足】ConsentRequest: ユーザーの同意が必要な操作（拡張機能のインストール等【推測】）で、UI に確認ダイアログを
  // 出してもらうためのイベント。onConfirm は UI 側が結果を返すコールバック。payload は加工せずそのまま渡される。
  describe('ConsentRequest Event', () => {
    it('should emit consent request immediately when a listener is present', () => {
      const listener = vi.fn();
      events.on(CoreEvent.ConsentRequest, listener);

      const payload = {
        prompt: 'Do you consent?',
        onConfirm: vi.fn(),
      };

      events.emitConsentRequest(payload);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(payload);
    });

    it('should buffer consent requests when no listener is present', () => {
      const listener = vi.fn();
      const payload = {
        prompt: 'Buffered consent?',
        onConfirm: vi.fn(),
      };

      // Emit while no listeners attached
      // リスナー未登録の状態で発行する。
      events.emitConsentRequest(payload);
      expect(listener).not.toHaveBeenCalled();

      // Attach listener and drain
      // リスナーを登録し、バックログを吐き出す。
      events.on(CoreEvent.ConsentRequest, listener);
      events.drainBacklogs();

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(payload);
    });

    it('should respect the backlog size limit for consent requests', () => {
      const listener = vi.fn();
      const MAX_BACKLOG_SIZE = 10000;

      for (let i = 0; i < MAX_BACKLOG_SIZE + 10; i++) {
        events.emitConsentRequest({
          prompt: `Consent ${i}`,
          onConfirm: vi.fn(),
        });
      }

      events.on(CoreEvent.ConsentRequest, listener);
      events.drainBacklogs();

      expect(listener).toHaveBeenCalledTimes(MAX_BACKLOG_SIZE);
      // Verify strictly that the FIRST call was Consent 10 (0-9 dropped)
      // 最初の呼び出しが Consent 10 であること（0〜9 は捨てられた）を厳密に確認する。
      expect(listener.mock.calls[0][0]).toMatchObject({ prompt: 'Consent 10' });
    });
  });

  // 【補足】MCP（Model Context Protocol）サーバーがツール実行中に送ってくる進捗通知（progress / total）を
  // UI に流す前の検証。NaN・負数・Infinity のような不正値は捨て、正常値だけを配送する。
  // 外部サーバー由来の値なので、そのまま進捗バー計算に使うと表示が壊れるため。
  // ここだけはシングルトン coreEvents を使うので、afterEach でリスナーを必ず外して他テストへの漏れを防ぐ。
  describe('emitMcpProgress validation', () => {
    const basePayload: McpProgressPayload = {
      sessionId: 'test-session',
      serverName: 'test-server',
      callId: 'call-1',
      progressToken: 'token-1',
      progress: 0,
    };

    let listener: ReturnType<typeof vi.fn>;

    afterEach(() => {
      if (listener) {
        coreEvents.off(CoreEvent.McpProgress, listener);
      }
    });

    it('rejects NaN progress', () => {
      listener = vi.fn();
      coreEvents.on(CoreEvent.McpProgress, listener);

      coreEvents.emitMcpProgress({ ...basePayload, progress: NaN });

      expect(listener).not.toHaveBeenCalled();
    });

    it('rejects negative progress', () => {
      listener = vi.fn();
      coreEvents.on(CoreEvent.McpProgress, listener);

      coreEvents.emitMcpProgress({ ...basePayload, progress: -1 });

      expect(listener).not.toHaveBeenCalled();
    });

    it('rejects Infinity progress', () => {
      listener = vi.fn();
      coreEvents.on(CoreEvent.McpProgress, listener);

      coreEvents.emitMcpProgress({ ...basePayload, progress: Infinity });

      expect(listener).not.toHaveBeenCalled();
    });

    it('emits valid progress payload', () => {
      listener = vi.fn();
      coreEvents.on(CoreEvent.McpProgress, listener);

      const payload: McpProgressPayload = {
        ...basePayload,
        progress: 5,
        total: 10,
        message: 'test',
      };
      coreEvents.emitMcpProgress(payload);

      expect(listener).toHaveBeenCalledExactlyOnceWith(payload);
    });
  });

  // 会话归属机制的门禁（§4.2）。onSessionEvent 是过滤的唯一实现：coreEvents 是进程级
  // 单例总线，多会话下每个存活会话都收到所有会话的同名事件，payload.sessionId 是唯一
  // 归属事实。这组测试钉住「按戳过滤」与「退订」两个不变量——改坏 onSessionEvent 的
  // 过滤逻辑（例如去掉 sessionId 比对、或比对写成 !==）必须让这里变红。
  //
  // 日本語
  // セッション帰属の仕組みのゲート（設計書 §4.2）。onSessionEvent はフィルタの唯一の実装である。
  // coreEvents はプロセス単位のシングルトンバスなので、複数セッション時には生きている各セッションが
  // 全セッションの同名イベントを受け取ってしまう。payload.sessionId だけが「どのセッションのイベントか」の根拠。
  // このテスト群は「スタンプ（sessionId）によるフィルタ」と「購読解除」の 2 つの不変条件を固定する。
  // onSessionEvent のフィルタ処理を壊したら（例: sessionId の比較を消す、比較を !== と書く）、
  // ここが必ず失敗（赤）になるようにしている。
  // 【補足】テスト名の各中国語の意味は、各 it の上に記す。
  describe('onSessionEvent (会话归属过滤)', () => {
    const turnPayload = (sessionId: string, prompt: string) => ({
      sessionId,
      prompt,
      promptResponse: `resp:${prompt}`,
    });

    // 【補足】テスト名:「一致する sessionId のイベントだけを配送し、他セッションのものは捨てる」。
    it('只投递匹配 sessionId 的事件，丢弃其他会话的', () => {
      const sessionA = vi.fn();
      const sessionB = vi.fn();
      events.onSessionEvent(CoreEvent.TurnComplete, 'sess-A', sessionA);
      events.onSessionEvent(CoreEvent.TurnComplete, 'sess-B', sessionB);

      events.emit(CoreEvent.TurnComplete, turnPayload('sess-A', 'a1'));
      events.emit(CoreEvent.TurnComplete, turnPayload('sess-B', 'b1'));
      events.emit(CoreEvent.TurnComplete, turnPayload('sess-A', 'a2'));

      // A 只看到自己的两条，B 只看到自己的一条——跨会话不泄漏。
      // （訳）A は自分の 2 件だけ、B は自分の 1 件だけを受け取る。セッションをまたいで漏れない。
      expect(sessionA).toHaveBeenCalledTimes(2);
      expect(sessionA).toHaveBeenNthCalledWith(
        1,
        turnPayload('sess-A', 'a1'),
      );
      expect(sessionA).toHaveBeenNthCalledWith(
        2,
        turnPayload('sess-A', 'a2'),
      );
      expect(sessionB).toHaveBeenCalledExactlyOnceWith(
        turnPayload('sess-B', 'b1'),
      );
    });

    // 【補足】テスト名:「返された購読解除関数は、自分自身の購読だけを解除する」。
    // onSessionEvent は購読解除用の関数を返す（Java の Subscription / Closeable に近い使い方）。
    it('返回的退订函数只解绑自己那一份订阅', () => {
      const sessionA = vi.fn();
      const sessionB = vi.fn();
      const unsubA = events.onSessionEvent(
        CoreEvent.TurnComplete,
        'sess-A',
        sessionA,
      );
      events.onSessionEvent(CoreEvent.TurnComplete, 'sess-B', sessionB);

      unsubA();

      events.emit(CoreEvent.TurnComplete, turnPayload('sess-A', 'a1'));
      events.emit(CoreEvent.TurnComplete, turnPayload('sess-B', 'b1'));

      expect(sessionA).not.toHaveBeenCalled();
      expect(sessionB).toHaveBeenCalledExactlyOnceWith(
        turnPayload('sess-B', 'b1'),
      );
    });

    // 【補足】テスト名:「同じセッションの複数の購読者は、それぞれ独立にイベントを受け取る」。
    it('同一会话多个订阅者各自独立收事件', () => {
      const first = vi.fn();
      const second = vi.fn();
      events.onSessionEvent(CoreEvent.TurnComplete, 'sess-A', first);
      events.onSessionEvent(CoreEvent.TurnComplete, 'sess-A', second);

      events.emit(CoreEvent.TurnComplete, turnPayload('sess-A', 'a1'));

      expect(first).toHaveBeenCalledExactlyOnceWith(
        turnPayload('sess-A', 'a1'),
      );
      expect(second).toHaveBeenCalledExactlyOnceWith(
        turnPayload('sess-A', 'a1'),
      );
    });
  });

  // §5.2 的落地：监听器上限按存活会话数动态抬高。
  //
  // 为什么必须有这组测试：setMaxListeners 是 coreEvents 上唯一的泄漏信号——生产代码里
  // 那些 listenerCount 调用（outputListeners / context-observer / authConsent）都是
  // 「有没有人听，没人听就走 fallback」，不是泄漏检查。所以两个极端都不行：设 0 拆掉
  // 安全网，死守 15 则让 >15 个会话的 daemon 常态误报。这里钉住四个不变量，其中
  // 「全部退订后回落基线」正是原注释要求的「监听器计数不随会话关闭而增长」替代测试。
  //
  // 日本語
  // 設計書 §5.2 の実装: リスナー上限（MaxListeners）を、生きているセッション数に応じて動的に引き上げる。
  //
  // このテスト群が必要な理由: setMaxListeners は coreEvents における唯一のリーク検知シグナルである。
  // 本番コードにある listenerCount の呼び出し（outputListeners / context-observer / authConsent）は
  // どれも「誰か聞いているか、いなければフォールバックする」ためのもので、リーク検査ではない。
  // だから両極端はどちらもダメ: 0（無制限）にすると安全網が無くなり、15 に固定すると
  // 15 を超えるセッションを持つ daemon で常に誤警告が出る。ここでは 4 つの不変条件を固定する。
  // そのうち「全購読解除後に基準値へ戻る」は、元のコメントが求めていた
  // 「リスナー数がセッションの終了で増え続けない」ことの代替テストである。
  // 【補足】Node.js の EventEmitter は、1 つのイベントのリスナー数が上限を超えると
  // MaxListenersExceededWarning を出す（リスナーの付けっぱなし＝メモリリークの兆候を知らせる仕組み）。
  // テスト名:「setMaxListeners を生存セッション数に応じて動的に引き上げる」。
  describe('setMaxListeners 按存活会话数动态抬高', () => {
    // 【補足】テスト名:「セッション単位のイベントを購読していなければ、単一セッションの基準値 15 のまま」。
    it('未订阅会话级事件时保持单会话基线 15', () => {
      expect(events.getMaxListeners()).toBe(15);
    });

    // 【補足】テスト名:「N 個の異なるセッションが購読すると 15 + N*4 に引き上げ、誤警告を出さない」。
    // 1 セッションあたり 4 本分の余裕を確保する設計。
    it('N 个不同会话订阅后抬高到 15 + N*4，不再误报', () => {
      const unsubs = Array.from({ length: 20 }, (_, i) =>
        events.onSessionEvent(CoreEvent.TurnComplete, `sess-${i}`, () => {}),
      );
      // 20 个会话 > 基线 15：上限若不抬高，Node 会打 MaxListenersExceededWarning。
      // （訳）20 セッション > 基準値 15：上限を引き上げなければ、Node は MaxListenersExceededWarning を出す。
      expect(events.getMaxListeners()).toBe(15 + 20 * 4);
      expect(events.listenerCount(CoreEvent.TurnComplete)).toBe(20);
      for (const unsub of unsubs) unsub();
    });

    // 【補足】テスト名:「全購読を解除すると基準値に戻る（セッションの開閉を繰り返してもカウントが増え続けない）」。
    it('全部退订后回落基线（计数不随会话开合而增长）', () => {
      const unsubs = Array.from({ length: 8 }, (_, i) =>
        events.onSessionEvent(CoreEvent.TurnComplete, `sess-${i}`, () => {}),
      );
      expect(events.getMaxListeners()).toBe(15 + 8 * 4);
      for (const unsub of unsubs) unsub();
      expect(events.getMaxListeners()).toBe(15);
      expect(events.listenerCount(CoreEvent.TurnComplete)).toBe(0);
    });

    // 【補足】テスト名:「同じセッションが何度購読しても、上限はセッション数分しか上げない。リークは上限に引っかかる」。
    it('同一会话反复订阅不按会话数抬高上限，泄漏仍会撞线', () => {
      const unsubs = Array.from({ length: 25 }, () =>
        events.onSessionEvent(CoreEvent.TurnComplete, 'sess-A', () => {}),
      );
      // 只有一个不同 sessionId，所以上限只按 1 个会话抬高到 19；而监听器实打实挂了
      // 25 条、已越过上限——真正的泄漏形态（同会话反复订阅不退订）因此仍会告警，
      // 没有被「按会话数抬高」掩盖掉。
      // （訳）異なる sessionId は 1 つだけなので、上限は 1 セッション分だけ引き上げて 19 になる。一方リスナーは
      // 実際に 25 本付いていて上限を超えている。つまり本物のリークの形（同じセッションが購読解除せずに繰り返し購読）は
      // 引き続き警告され、「セッション数に応じた引き上げ」によって隠されることはない。
      expect(events.getMaxListeners()).toBe(15 + 1 * 4);
      expect(events.listenerCount(CoreEvent.TurnComplete)).toBe(25);
      for (const unsub of unsubs) unsub();
      expect(events.getMaxListeners()).toBe(15);
    });

    // 【補足】テスト名:「素の on() による購読はセッション数に数えず、単一セッション実行時は基準値の制約を受け続ける」。
    it('裸 on() 订阅不计入会话数，单会话运行时仍受基线约束', () => {
      for (let i = 0; i < 3; i++) {
        events.on(CoreEvent.TurnComplete, () => {});
      }
      expect(events.getMaxListeners()).toBe(15);
    });
  });
});

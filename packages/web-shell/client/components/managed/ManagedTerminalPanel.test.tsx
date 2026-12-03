// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ManagedTerminalPanel.tsx（Managed セッションのリモート端末 PTY を xterm.js で
// 表示し WebSocket で中継するダイアログ。呼び出し元は ManagedSessionsPage.tsx）のテスト。主な検証内容:
// 1. 接続: 短命チケットを発行し、WebSocket のサブプロトコル 'qwen-bearer.<ticket>' として渡す
// 2. 再接続: 切断時は新しいチケットで再接続し、恒久的なエラー（403・400・4003 等）では終了表示して諦める
// 3. 解放（release）: ダイアログを閉じたときに PTY を解放する制御フレームを必ず届ける
//    （接続中・再接続待ち・ソケット未作成など各状態で。専用接続での再試行は最大 3 回、4004 が解放完了の確認）
// 4. スナップショット復元（リプレイ）と Escape / 背景クリックでダイアログを閉じないこと
// xterm 本体・FitAddon・WebSocket・ResizeObserver・requestAnimationFrame をすべてモックし、
// フェイクタイマーで再接続の待ち時間を制御する。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock() のファクトリはファイル先頭に巻き上げ（hoist）られて import より先に実行されるため、
// ファクトリ内で参照するモックは vi.hoisted() で同じく先に作っておく必要がある。
// terminalMock は xterm の Terminal インスタンスの代役で、write はコールバックを同期的に呼ぶ。
const fit = vi.hoisted(() => vi.fn());
const terminalMock = vi.hoisted(() => ({
  options: {} as Record<string, unknown>,
  cols: 80,
  rows: 24,
  loadAddon: vi.fn(),
  open: vi.fn(),
  resize: vi.fn(),
  write: vi.fn((_text: string, callback?: () => void) => callback?.()),
  writeln: vi.fn(),
  focus: vi.fn(),
  blur: vi.fn(),
  refresh: vi.fn(),
  dispose: vi.fn(),
  onData: vi.fn((_listener: (data: string) => void) => ({
    dispose: vi.fn(),
  })),
  parser: {
    registerCsiHandler: vi.fn(
      (_id: { final: string }, _handler: () => boolean) => ({
        dispose: vi.fn(),
      }),
    ),
  },
}));

// 【補足】xterm 本体と fit アドオンをモックに差し替え、i18n は端末関連のキーだけ英語文言を返す簡易版にする。
vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(() => terminalMock),
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(() => ({ fit })),
}));
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: Record<string, string>) =>
      ({
        'terminal.title': 'Terminal',
        'terminal.notice.exited': `Process exited with code ${values?.['exitCode'] ?? '?'}`,
        'terminal.notice.error': `Error: ${values?.['message'] ?? ''}`,
        'terminal.notice.unknownError': 'Unknown error',
        'terminal.notice.reconnecting': 'Connection lost — reconnecting…',
        'terminal.notice.lost': 'This terminal is no longer available.',
        'terminal.notice.protocolMismatch': 'Terminal protocol changed',
      })[key] ?? key,
  }),
}));

import { ManagedTerminalPanel } from './ManagedTerminalPanel';

// 【補足】ブラウザの WebSocket の代役。生成されたインスタンスを instances に記録し、テストから
// open()（接続完了）や closeWith(code)（サーバー側からの切断）を任意のタイミングで起こせるようにする。
// 送信（send）と close はスパイ（vi.fn）なので、送ったフレームや close の呼び出しを検証できる。
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static readonly instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  binaryType: BinaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly send = vi.fn();
  readonly close = vi.fn((code?: number, _reason?: string) => {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    // A real browser reports a local close() as a normal closure (1000, or
    // the code passed) through onclose; deliver it so the panel's close
    // handling is exercised rather than silently skipped.
    // 日本語訳: 実ブラウザはローカルで close() した場合も onclose で正常終了（1000、または渡したコード）を
    // 通知する。ここでも onclose を届け、パネルのクローズ処理が黙って飛ばされず実際に通るようにする。
    this.onclose?.({ code: code ?? 1000 } as CloseEvent);
  });

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  closeWith(code: number): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }
}

describe('ManagedTerminalPanel', () => {
  let container: HTMLDivElement;
  let root: Root | undefined;
  const onClose = vi.fn();
  const restoreFocus = vi.fn();

  // 【補足】各テスト前にフェイクタイマー化し、グローバルの WebSocket / ResizeObserver を差し替える。
  // requestAnimationFrame は即座にコールバックを実行するスタブにして、接続開始フレームを同期的に進める。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    terminalMock.options = {};
    FakeWebSocket.instances.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(16);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      const current = root;
      act(() => current.unmount());
      // Unmount can start the post-unmount release fallback (an async ticket
      // request plus bounded retry timers). Drain it under the fake clock
      // before restoring real timers, or its continuation lands in the next
      // test and pushes a stray FakeWebSocket into that test's reset array.
      // 日本語訳: アンマウントは、アンマウント後の解放フォールバック（非同期のチケット要求と、回数上限付きの
      // 再試行タイマー）を開始しうる。実タイマーに戻す前にフェイククロックの下で消化しておかないと、
      // その続きが次のテストで実行され、次のテストでリセットした配列に余計な FakeWebSocket が入ってしまう。
      await act(async () => {
        await vi.runAllTimersAsync();
      });
    }
    root = undefined;
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // 【補足】マイクロタスク（Promise の then）を 2 段分進め、非同期処理の続きを反映させる。
  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  // 【補足】ticketFn（チケット発行 API のモック）を持つ terminal プロバイダーでパネルを描画する。
  // vi.dynamicImportSettled() で xterm の動的 import（遅延ロード）の完了を待ってから flush する。
  async function render(ticketFn: ReturnType<typeof vi.fn>) {
    const terminal = {
      ticket: ticketFn,
      webSocketUrl: vi.fn(
        (sessionId: string, terminalId: string) =>
          `wss://managed.example/sessions/${sessionId}/terminal?terminalId=${terminalId}`,
      ),
    };
    await act(async () => {
      root!.render(
        <ManagedTerminalPanel
          terminal={terminal}
          sessionId="s1"
          terminalId="t1"
          clientId="c1"
          onClose={onClose}
          restoreFocus={restoreFocus}
        />,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    await flush();
    return terminal;
  }

  // 【補足】発行したチケットが加工されずにサブプロトコル 'qwen-bearer.<ticket>' として渡ること、
  // チケット要求に clientId が含まれ、URL はセッション ID と端末 ID から組み立てられることを検証。
  // WebSocket は任意ヘッダーを付けられないため、認証情報をサブプロトコルに載せている【推測】。
  it('offers the minted ticket verbatim on the terminal WebSocket', async () => {
    const ticket = 'eyJ_abc-123';
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket, expiresInSeconds: 30 });
    const terminal = await render(ticketFn);
    expect(terminal.ticket).toHaveBeenCalledWith(
      's1',
      't1',
      expect.objectContaining({ clientId: 'c1' }),
    );
    expect(terminal.webSocketUrl).toHaveBeenCalledWith('s1', 't1');
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.protocols).toEqual(['qwen-ws', `qwen-bearer.${ticket}`]);
  });

  // 【補足】異常切断（1006）後の再接続では、使い回さず新しいチケットを発行して使うことを検証（チケットは短命・使い捨て）。
  it('mints a fresh ticket when reconnecting', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValueOnce({ ticket: 'ticket-one', expiresInSeconds: 30 })
      .mockResolvedValueOnce({ ticket: 'ticket-two', expiresInSeconds: 30 });
    await render(ticketFn);
    const first = FakeWebSocket.instances[0]!;
    first.open();
    first.closeWith(1006);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(ticketFn).toHaveBeenCalledTimes(2);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1]!.protocols).toEqual([
      'qwen-ws',
      'qwen-bearer.ticket-two',
    ]);
  });

  it('stops with a lost notice on the relay terminal-lost close code (4003)', async () => {
    // 4003 is the Managed relay's synthesized worker-lost code; it is in
    // NON_RETRYABLE_CLOSE_CODES, so the panel must end, not reconnect forever.
    // 日本語訳: 4003 は Managed リレーが合成する「ワーカー消失」コードで、NON_RETRYABLE_CLOSE_CODES に
    // 含まれる。よってパネルは永遠に再接続し続けるのではなく終了しなければならない。
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.closeWith(4003);
    expect(terminalMock.writeln).toHaveBeenCalledWith(
      expect.stringContaining('This terminal is no longer available.'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ticketFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】チケット発行が 403（拒否）なら WebSocket を作らず「この端末はもう利用できません」を表示し、
  // 時間を進めても再試行しないことを検証。
  it('stops with a lost notice when ticket admission is refused', async () => {
    const ticketFn = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('refused'), { status: 403 }));
    await render(ticketFn);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(terminalMock.writeln).toHaveBeenCalledWith(
      expect.stringContaining('This terminal is no longer available.'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ticketFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】409 でもコード workspace_unavailable（ワークスペース起動中の一時的な状態）なら、
  // 終了せずバックオフ後に再試行して接続することを検証。
  it('retries a transient workspace_unavailable instead of ending', async () => {
    const ticketFn = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('bootstrapping'), {
          status: 409,
          code: 'workspace_unavailable',
        }),
      )
      .mockResolvedValueOnce({ ticket: 'ticket-two', expiresInSeconds: 30 });
    await render(ticketFn);
    expect(FakeWebSocket.instances).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(ticketFn).toHaveBeenCalledTimes(2);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('retries an expired credential (401) instead of going terminal', async () => {
    // The ticket POST re-derives its headers per attempt, so a 401 during a
    // token refresh admits on the next try — it must never end the surface.
    // 日本語訳: チケットの POST は試行ごとにヘッダーを組み立て直すので、トークン更新中に起きた 401 は
    // 次の試行で通る。したがって 401 で端末画面を終了させてはならない。
    const ticketFn = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('expired'), { status: 401 }),
      )
      .mockResolvedValueOnce({ ticket: 'ticket-two', expiresInSeconds: 30 });
    await render(ticketFn);
    expect(FakeWebSocket.instances).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(ticketFn).toHaveBeenCalledTimes(2);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(terminalMock.writeln).not.toHaveBeenCalledWith(
      expect.stringContaining('This terminal is no longer available.'),
    );
  });

  it('ends on a permanent 409 that is not workspace_unavailable', async () => {
    // A closed Session answers 409 session_operation_active: a permanent
    // answer, not a bootstrapping hiccup, so it must not retry forever.
    // 日本語訳: クローズ済みのセッションは 409 session_operation_active を返す。これは起動中の一時的な
    // 不調ではなく恒久的な応答なので、永遠に再試行してはならない。
    const ticketFn = vi.fn().mockRejectedValue(
      Object.assign(new Error('closed'), {
        status: 409,
        code: 'session_operation_active',
      }),
    );
    await render(ticketFn);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(terminalMock.writeln).toHaveBeenCalledWith(
      expect.stringContaining('This terminal is no longer available.'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ticketFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】一度「再接続中」表示になった後でも、再接続時のチケット発行が 403 なら「利用できません」表示に
  // 切り替わる（再接続中表示のまま止まらない）ことを検証。
  it('shows the lost notice even after a reconnect notice', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValueOnce({ ticket: 'ticket-one', expiresInSeconds: 30 })
      .mockRejectedValue(Object.assign(new Error('refused'), { status: 403 }));
    await render(ticketFn);
    const first = FakeWebSocket.instances[0]!;
    first.open();
    first.closeWith(1006);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(terminalMock.writeln).toHaveBeenCalledWith(
      expect.stringContaining('This terminal is no longer available.'),
    );
  });

  // 【補足】ダイアログ外（背景）のポインター押下で閉じない（onClose も release 送信も起きない）ことを検証。
  // 誤クリックで実行中のシェルを解放してしまうのを防ぐため。
  // 【補足】'\x00{...}' は先頭 NUL 文字付きの JSON 制御フレーム（CONTROL_FRAME_PREFIX）。
  it('keeps the dialog open on a backdrop pointer-down', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await act(async () => {
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalledWith('\x00{"type":"release"}');
  });

  it('restores the snapshot replay and re-arms input', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    // The snapshot control frame arms the restore; the following binary frame
    // is the replayed scrollback.
    // 日本語訳: snapshot 制御フレームが復元処理を準備し、続くバイナリフレームが再生（リプレイ）される
    // スクロールバック（過去の画面出力）になる。
    act(() => {
      ws.onmessage?.({
        data: '\x00{"type":"snapshot","replay":false,"handlesPrimaryDa":false}',
      } as MessageEvent);
    });
    act(() => {
      ws.onmessage?.({
        data: new TextEncoder().encode('replayed-scrollback').buffer,
      } as MessageEvent);
    });
    await flush();
    expect(terminalMock.write).toHaveBeenCalledWith(
      'replayed-scrollback',
      expect.any(Function),
    );
    // Input is re-armed on the restored terminal (initial arm + restore arm).
    // 日本語訳: 復元後の端末で入力ハンドラーが再登録される（初回の登録 + 復元時の登録で 2 回以上）。
    expect(terminalMock.onData.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  // 【補足】接続中にアンマウント（ダイアログを閉じる）すると、release 制御フレームを送ってから close し、
  // xterm を破棄することを検証。さらに close による正常終了通知で余計な解放接続を作らないことも確認する。
  it('releases the terminal and disposes xterm on unmount', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    const current = root;
    act(() => current!.unmount());
    root = undefined;
    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    expect(ws.close).toHaveBeenCalled();
    expect(terminalMock.dispose).toHaveBeenCalled();
    // The local close() delivers onclose({code:1000}); because the release
    // frame already went out on the live socket, that normal closure must
    // not mint a second ticket / release connection (which would re-create
    // and kill a PTY under the reused terminal id). Drain any fallback the
    // close could have started, then assert none was.
    // 日本語訳: ローカルの close() は onclose({code:1000}) を届ける。release フレームは生きているソケットで
    // 既に送られているので、この正常終了で 2 枚目のチケットや解放用接続を作ってはならない（作ると、
    // 再利用される端末 ID で PTY を作り直してすぐ殺すことになる）。close が起動しうるフォールバックを
    // 消化してから、何も起動されていないことを確認する。
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ticketFn).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog open when Escape reaches the terminal', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    // Escape belongs to the terminal application (e.g. leaving Vim insert
    // mode); it must be prevented so Radix does not dismiss the dialog and
    // release the PTY out from under the running shell.
    // 日本語訳: Escape は端末内のアプリケーションのもの（例: Vim の挿入モードを抜ける）。Radix がダイアログを
    // 閉じて実行中のシェルの足元から PTY を解放してしまわないよう、デフォルト動作を抑止しなければならない。
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      document.dispatchEvent(escape);
    });
    await flush();
    expect(escape.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalledWith('\x00{"type":"release"}');
  });

  it('delivers the release through the handshake when unmounted while CONNECTING', async () => {
    // Closing the dialog mid-handshake must not abort the socket: the
    // worker only releases the PTY on an explicit release frame, so the
    // completed handshake delivers it instead of leaking the shell.
    // 日本語訳: ハンドシェイク途中でダイアログを閉じてもソケットを中断してはならない。ワーカーは明示的な
    // release フレームを受けたときだけ PTY を解放するので、ハンドシェイク完了後にそれを届け、シェルを
    // 取り残さない（リークさせない）ようにする。
    // 【補足】CONNECTING 中のアンマウントでは close せず、open() 後に release 送信 → close となることを検証。
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.readyState).toBe(FakeWebSocket.CONNECTING);
    const current = root;
    act(() => current!.unmount());
    root = undefined;
    expect(ws.close).not.toHaveBeenCalled();
    act(() => ws.open());
    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    expect(ws.close).toHaveBeenCalled();
  });

  it('releases through a dedicated connection when unmounted during reconnect backoff', async () => {
    // In backoff there is no live socket to carry the release frame; a
    // plain unmount would leave the PTY and its durable hold alive.
    // 日本語訳: バックオフ中は release フレームを運ぶ生きたソケットが無い。単にアンマウントするだけだと
    // PTY とその永続的な保持（durable hold）が生き残ってしまう。
    // 【補足】そこで解放専用のチケットを発行して新しい接続を張り、release を送ることを検証する。
    const ticketFn = vi
      .fn()
      .mockResolvedValueOnce({ ticket: 'ticket-one', expiresInSeconds: 30 })
      .mockResolvedValueOnce({
        ticket: 'release-ticket',
        expiresInSeconds: 30,
      });
    await render(ticketFn);
    const first = FakeWebSocket.instances[0]!;
    first.open();
    first.closeWith(1006);
    const current = root;
    act(() => current!.unmount());
    root = undefined;
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    const release = FakeWebSocket.instances[1]!;
    expect(release.protocols).toEqual([
      'qwen-ws',
      'qwen-bearer.release-ticket',
    ]);
    act(() => release.open());
    expect(release.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    // 4004 is the worker's release confirmation: no further attempts.
    // 日本語訳: 4004 はワーカーによる解放完了の確認なので、それ以上は試行しない。
    act(() => release.closeWith(4004));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ticketFn).toHaveBeenCalledTimes(2);
  });

  // 【補足】最初のチケット発行が未完了（ソケット未作成）の段階でアンマウントした場合も、解放専用接続で
  // release を送ることを検証。後から古いチケット要求が解決しても、それでソケットを作らないことも確認する。
  it('releases through a dedicated connection when unmounted before the first socket exists', async () => {
    let resolveFirst:
      | ((value: { ticket: string; expiresInSeconds: number }) => void)
      | undefined;
    const ticketFn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ticket: 'release-ticket',
        expiresInSeconds: 30,
      });
    await render(ticketFn);
    expect(FakeWebSocket.instances).toHaveLength(0);
    const current = root;
    act(() => current!.unmount());
    root = undefined;
    await flush();
    // The in-flight ticket was aborted; the fallback minted its own.
    // 日本語訳: 実行中だったチケット要求は中断され、フォールバック側が自前のチケットを発行した。
    resolveFirst?.({ ticket: 'stale-ticket', expiresInSeconds: 30 });
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);
    const release = FakeWebSocket.instances[0]!;
    expect(release.protocols).toEqual([
      'qwen-ws',
      'qwen-bearer.release-ticket',
    ]);
    act(() => release.open());
    expect(release.send).toHaveBeenCalledWith('\x00{"type":"release"}');
  });

  // 【補足】解放専用接続が 4004 以外（1006）で閉じたら、新しいチケットで解放を再試行し、
  // 4004 を受け取ったらそこで止めることを検証。
  it('retries the dedicated release until the worker confirms 4004', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValueOnce({ ticket: 'ticket-one', expiresInSeconds: 30 })
      .mockResolvedValueOnce({ ticket: 'release-1', expiresInSeconds: 30 })
      .mockResolvedValueOnce({ ticket: 'release-2', expiresInSeconds: 30 });
    await render(ticketFn);
    const first = FakeWebSocket.instances[0]!;
    first.open();
    first.closeWith(1006);
    const current = root;
    act(() => current!.unmount());
    root = undefined;
    await flush();
    const attempt1 = FakeWebSocket.instances[1]!;
    act(() => attempt1.open());
    expect(attempt1.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    // A non-confirmation close means the frame may not have landed.
    // 日本語訳: 確認コード以外でのクローズは、フレームが届かなかった可能性を意味する。
    act(() => attempt1.closeWith(1006));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(FakeWebSocket.instances).toHaveLength(3);
    const attempt2 = FakeWebSocket.instances[2]!;
    expect(attempt2.protocols).toEqual(['qwen-ws', 'qwen-bearer.release-2']);
    act(() => attempt2.open());
    act(() => attempt2.closeWith(4004));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ticketFn).toHaveBeenCalledTimes(3);
  });

  it('stops the dedicated release after three failed attempts', async () => {
    // The retry chain is bounded: three non-confirmation closes must not
    // spawn a fourth connection (an unbounded loop would leak sockets and
    // tickets for a worker that never confirms).
    // 日本語訳: 再試行の連鎖には上限がある。確認なしのクローズが 3 回続いても 4 本目の接続を作っては
    // ならない（上限のないループだと、確認を返さないワーカーに対してソケットとチケットをリークし続ける）。
    const ticketFn = vi
      .fn()
      .mockResolvedValueOnce({ ticket: 'ticket-one', expiresInSeconds: 30 })
      .mockResolvedValueOnce({ ticket: 'release-1', expiresInSeconds: 30 })
      .mockResolvedValueOnce({ ticket: 'release-2', expiresInSeconds: 30 })
      .mockResolvedValueOnce({ ticket: 'release-3', expiresInSeconds: 30 });
    await render(ticketFn);
    const first = FakeWebSocket.instances[0]!;
    first.open();
    first.closeWith(1006);
    const current = root;
    act(() => current!.unmount());
    root = undefined;
    await flush();
    for (const index of [1, 2, 3]) {
      const attempt = FakeWebSocket.instances[index]!;
      act(() => attempt.open());
      expect(attempt.send).toHaveBeenCalledWith('\x00{"type":"release"}');
      act(() => attempt.closeWith(1006));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
    }
    // Three release attempts (instances 1-3) plus the original; no fourth.
    // 日本語訳: 解放の試行 3 回（instances 1〜3）と元の接続の計 4 本で、4 回目の試行は無い。
    expect(FakeWebSocket.instances).toHaveLength(4);
    expect(FakeWebSocket.instances[3]!.protocols).toEqual([
      'qwen-ws',
      'qwen-bearer.release-3',
    ]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(4);
    expect(ticketFn).toHaveBeenCalledTimes(4);
  });

  it('keeps the replayed screen and exit notice when the worker closes right after the replay', async () => {
    // xterm defers the write callback to a later macrotask. The worker's
    // normal post-replay sequence (exit frame, then 4000 close) lands
    // first and nulls wsRef; the swap must still mount the replayed
    // screen instead of leaving it on a detached terminal.
    // 日本語訳: xterm は write のコールバックを後のマクロタスクまで遅延させる。ワーカーの通常のリプレイ後の
    // 流れ（exit フレーム、続いて 4000 クローズ）が先に届いて wsRef が null になるが、それでも差し替え処理は
    // リプレイした画面を DOM にマウントしなければならない（切り離された端末に残してはいけない）。
    // 【補足】write のモックを setTimeout でコールバックする非同期版に差し替えて再現し、finally で同期版に戻す。
    // 2 回目に open() された要素（リプレイ用の新端末）が表示領域の先頭子要素になり、終了通知も出ることを検証。
    const syncWrite = terminalMock.write.getMockImplementation()!;
    terminalMock.write.mockImplementation((_text: string, cb?: () => void) => {
      if (cb) setTimeout(cb, 0);
    });
    try {
      const ticketFn = vi
        .fn()
        .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
      await render(ticketFn);
      const ws = FakeWebSocket.instances[0]!;
      ws.open();
      act(() => {
        ws.onmessage?.({
          data: '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
        } as MessageEvent);
      });
      act(() => {
        ws.onmessage?.({
          data: new TextEncoder().encode('replayed-scrollback').buffer,
        } as MessageEvent);
      });
      act(() => {
        ws.onmessage?.({
          data: '\x00{"type":"exit","exitCode":0}',
        } as MessageEvent);
      });
      act(() => ws.closeWith(4000));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const surface = document.querySelector('[data-managed-terminal]')!;
      const secondHost = terminalMock.open.mock.calls[1]![0];
      expect(surface.firstElementChild).toBe(secondHost);
      expect(terminalMock.dispose).toHaveBeenCalledTimes(1);
      expect(terminalMock.writeln).toHaveBeenCalledWith(
        expect.stringContaining('Process exited with code 0'),
      );
    } finally {
      terminalMock.write.mockImplementation(syncWrite);
    }
  });

  // 【補足】チケット発行が 400（不正な ID など確定的なエラー）なら終了表示して再試行しないことを検証。
  it('ends on a definite 400 instead of retrying forever', async () => {
    const ticketFn = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('bad id'), { status: 400 }));
    await render(ticketFn);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(terminalMock.writeln).toHaveBeenCalledWith(
      expect.stringContaining('This terminal is no longer available.'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ticketFn).toHaveBeenCalledTimes(1);
  });

  it('does not release a terminal that already ended on unmount', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    act(() => {
      ws.onmessage?.({
        data: '\x00{"type":"exit","exitCode":0}',
      } as MessageEvent);
    });
    act(() => ws.closeWith(4000));
    const current = root;
    act(() => current!.unmount());
    root = undefined;
    await flush();
    // The PTY already exited; a release connection would re-create a fresh
    // PTY under the reused id only to kill it. No second socket may appear.
    // 日本語訳: PTY は既に終了している。解放用接続を張ると、再利用される ID で新しい PTY を作ってすぐ
    // 殺すだけになる。2 本目のソケットは現れてはならない。
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ticketFn).toHaveBeenCalledTimes(1);
  });

  it('does not release a terminal that never began connecting', async () => {
    // A StrictMode mount whose connect frame never ran must not release the
    // terminal id the surviving mount attaches to.
    // 日本語訳: StrictMode の（開発時の二重）マウントで接続フレームが一度も実行されなかった側は、
    // 生き残った方のマウントが接続する端末 ID を解放してはならない。
    // 【補足】requestAnimationFrame を何もしないスタブにして「接続開始前」を再現している。
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1),
    );
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    expect(FakeWebSocket.instances).toHaveLength(0);
    const current = root;
    act(() => current!.unmount());
    root = undefined;
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(ticketFn).not.toHaveBeenCalled();
  });

  // 【補足】接続が open しても snapshot を受け取らずに切れた場合はバックオフをリセットせず、
  // 次の再接続待ちが伸びる（500ms では再接続せず、さらに 500ms 後に再接続）ことを検証。
  // すぐ切断する相手に対して高頻度で再接続し続けるのを防ぐため。
  it('grows the reconnect backoff when a peer opens and closes without a snapshot', async () => {
    const ticketFn = vi
      .fn()
      .mockResolvedValue({ ticket: 'ticket-one', expiresInSeconds: 30 });
    await render(ticketFn);
    const first = FakeWebSocket.instances[0]!;
    first.open();
    first.closeWith(1006);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = FakeWebSocket.instances[1]!;
    // A mere open (no snapshot) must not reset the backoff.
    // 日本語訳: 単に open しただけ（snapshot なし）ではバックオフをリセットしてはならない。
    second.open();
    second.closeWith(1006);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(FakeWebSocket.instances).toHaveLength(3);
  });
});

// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell のターミナルパネル（./TerminalPanel.tsx）のテスト。
// パネルは xterm.js で画面を描き、デーモンの `/terminal` WebSocket 経由でデーモン側の PTY（疑似端末）と
// 入出力をやり取りする。実ブラウザ・実デーモンは使わず、次をすべてモックに置き換えて検証する:
// - xterm.js の Terminal / FitAddon（書き込み・入力ハンドラ・破棄の呼び出しを記録するだけの偽物）
// - WebSocket（FakeWebSocket: テストから open/message/closeWith を手動で発火できる）
// - デーモン可用性（availability）コントローラ（「デーモン停止中 → 復帰」を任意のタイミングで再現）
// - i18n・テーマ・トークン（固定値）
// 主な検証観点:
// 1. 接続 URL・初期サイズ通知などの接続契約
// 2. 切断時の再接続（指数バックオフ）と、再接続しないクローズコード（4000〜4004）
// 3. デーモン停止中は再接続を止めて共有の復帰待ちに合流し、復帰後に再開すること
// 4. タブを閉じたときの PTY 解放（release）が、停止中・アンマウント後も確実に届くこと
// 5. 再接続時のスナップショット（過去出力）の再生と、端末インスタンスの差し替え手順
// 6. タブのアクティブ/非アクティブ切り替え時のフォーカス・入力抑止
// プロトコル: 先頭が NUL（\x00）のテキストフレームは JSON の制御メッセージ、バイナリフレームは端末の入出力。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリ（ファイル先頭へ巻き上げられて import より先に実行される）
// からも参照できる。workspace はデーモンのベース URL（useWorkspace() の戻り値）。
// availabilityMock はデーモン可用性の偽コントローラ:
// - enabled: false なら可用性機能自体が無い扱い（コントローラ undefined）
// - available: 現在デーモンが使えるか。getSnapshot() がこれを見て 'available'/'unavailable' を返す
// - waitUntilAvailable(): 解決関数を resumes に溜めて保留する Promise を返す。テストで resumes を
//   全部呼ぶと「デーモンが復帰した」ことになる
// - listeners: subscribe() された状態変化リスナー。呼ぶと「状態が変わった」通知になる
// - check: 可用性の再確認。mockImplementationOnce で「確認したら停止していた」を再現する
const workspace = vi.hoisted(() => ({ baseUrl: 'http://localhost' }));
const availabilityMock = vi.hoisted(() => ({
  enabled: false,
  available: true,
  resumes: new Set<() => void>(),
  listeners: new Set<() => void>(),
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    subscribe: (listener: () => void) => {
      availabilityMock.listeners.add(listener);
      return () => availabilityMock.listeners.delete(listener);
    },
    check: vi.fn(async () => {}),
    waitUntilAvailable: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          availabilityMock.resumes.add(resolve);
        }),
    ),
  },
}));
vi.mock('../../daemon/availability-context', () => ({
  useDaemonAvailabilityController: () =>
    availabilityMock.enabled ? availabilityMock.controller : undefined,
}));
vi.mock('../../daemon/availability', () => ({
  findDaemonAvailability: () =>
    availabilityMock.enabled ? availabilityMock.controller : undefined,
}));

// 【補足】xterm.js の偽物。最初に生成された Terminal は共有の `terminal`、2 つ目以降（スナップショット
// 再生用に作り直された端末）は createMockTerminal() の新しいインスタンスになり、すべて terminalInstances に記録される。
// write の第 2 引数（書き込み完了コールバック）はテストが手動で呼ぶことで「書き込みが終わった」瞬間を再現する。
// onData（キー入力の購読）・registerCsiHandler（エスケープシーケンス処理の登録）も呼び出しを記録し、
// 登録されたハンドラをテストから直接呼べるようにしている。
const fit = vi.hoisted(() => vi.fn());
const { terminal, terminalInstances, createMockTerminal } = vi.hoisted(() => {
  const createMockTerminal = () => ({
    options: {} as Record<string, unknown>,
    cols: 80,
    rows: 24,
    loadAddon: vi.fn(),
    open: vi.fn(),
    resize: vi.fn(),
    write: vi.fn<(text: string, callback?: () => void) => void>(),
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
  });
  return {
    terminal: createMockTerminal(),
    terminalInstances: [] as Array<ReturnType<typeof createMockTerminal>>,
    createMockTerminal,
  };
});

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn((options: Record<string, unknown>) => {
    const instance = terminalInstances.length ? createMockTerminal() : terminal;
    instance.options = options;
    terminalInstances.push(instance);
    return instance;
  }),
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(() => ({ fit })),
}));
vi.mock('../../themeContext', () => ({ useTheme: () => 'light' }));
vi.mock('../../config/daemon', () => ({ getDaemonToken: () => '' }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspace,
}));
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: Record<string, string>) =>
      ({
        'terminal.notice.exited': `Process exited with code ${values?.['exitCode'] ?? '?'}`,
        'terminal.notice.error': `Error: ${values?.['message'] ?? ''}`,
        'terminal.notice.unknownError': 'Unknown error',
        'terminal.notice.reconnecting': 'Connection lost — reconnecting…',
        'terminal.notice.protocolMismatch':
          'Terminal protocol changed; restart the daemon and reload this page.',
      })[key] ?? key,
  }),
}));

import { Terminal } from '@xterm/xterm';
import {
  releaseDetachedWebTerminal,
  releaseWebTerminal,
  TerminalPanel,
} from './TerminalPanel';

// 【補足】WebSocket の偽物。生成されたインスタンスを instances に記録するので、「何本接続したか」
// 「何本目が release 専用接続か」を数えて検証できる。
// - open(): 接続成功を発火 / message(data): 受信を発火 / closeWith(code): 指定コードでの切断を発火
// - send / close はモック関数で、送信内容や呼び出し順を検証できる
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
  readonly close = vi.fn((_code?: number, _reason?: string) => {
    this.readyState = FakeWebSocket.CLOSED;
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

  message(data: string | Blob | ArrayBuffer): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  closeWith(code: number): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }
}

describe('TerminalPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】各テストの前に、偽タイマー（再接続の待ち時間を即時に進めるため）、モックの状態、
  // 記録用配列をリセットし、WebSocket・ResizeObserver を偽物に差し替える。
  // requestAnimationFrame は即座にコールバックを呼ぶようにし、「次のフレームでサイズ合わせ」を同期的に実行させる。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    availabilityMock.enabled = false;
    availabilityMock.available = true;
    availabilityMock.resumes.clear();
    availabilityMock.listeners.clear();
    terminalInstances.length = 0;
    workspace.baseUrl = 'http://localhost';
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // 【補足】パネルを描画し、xterm.js の動的 import（遅延読み込み）が完了するまで待ってから、
  // 最初に作られた WebSocket を返すヘルパー。vi.dynamicImportSettled() は保留中の動的 import の完了を待つ。
  async function render(active = true): Promise<FakeWebSocket> {
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={active}
        />,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    return FakeWebSocket.instances[0]!;
  }

  // 【補足】xterm.js の読み込み完了前にタブが閉じられた場合、端末を作って PTY に接続（attach）することはせず、
  // release=1 付きの解放専用接続を 1 本だけ開くこと。読み込み中は role="status"（読み込み表示）が出ている。
  it('releases a terminal closed before its runtime loads without attaching', async () => {
    act(() => root.render(<TerminalPanel terminalId="terminal:one" />));
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    act(() => {
      releaseWebTerminal('terminal:one');
      root.render(null);
    });
    await act(async () => vi.dynamicImportSettled());

    expect(terminalInstances).toHaveLength(0);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(
      new URL(FakeWebSocket.instances[0]!.url).searchParams.get('release'),
    ).toBe('1');
  });

  // 【補足】デーモン停止中の挙動:
  // - 接続を試みず（WebSocket 0 本）、「Connection lost — reconnecting…」を 1 回だけ表示して共有の復帰待ちに入る
  // - 60 秒経っても独自のポーリング再接続はしない。端末も作り直さない
  // - 停止中に要求された非表示端末の解放（releaseDetachedWebTerminal）も保留される
  // 復帰後: このパネルの再接続と、保留していた解放専用接続（release=1）の 2 本が開く。端末は破棄されない。
  it('waits for shared recovery without rebuilding the terminal and releases detached PTYs on recovery', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = false;
    await render();
    expect(FakeWebSocket.instances).toHaveLength(0);
    releaseDetachedWebTerminal('http://localhost', 'detached');
    expect(FakeWebSocket.instances).toHaveLength(0);
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(terminalInstances).toHaveLength(1);
    expect(terminal.writeln).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Connection lost'),
    );
    await act(async () => {
      availabilityMock.available = true;
      for (const resume of availabilityMock.resumes) resume();
      availabilityMock.resumes.clear();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(
      new URL(FakeWebSocket.instances[1]!.url).searchParams.get('release'),
    ).toBe('1');
    expect(terminalInstances).toHaveLength(1);
    expect(terminal.dispose).not.toHaveBeenCalled();
  });

  // 【補足】接続中にデーモン停止が通知されたら、生きている WebSocket を自分から閉じる。
  // すぐ再接続は試みない（停止中に接続を試行し続けるのは無駄なため）。
  it('closes a live socket when the shared daemon becomes unavailable', async () => {
    availabilityMock.enabled = true;
    const ws = await render();
    ws.open();
    act(() => {
      availabilityMock.available = false;
      for (const listener of availabilityMock.listeners) listener();
    });
    expect(ws.close).toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  // 【補足】予期しない切断（1006: 異常切断）時は可用性を 1 回だけ確認し、停止していると分かったら
  // 再接続の試行を止めて（park）復帰を待つ。60 秒経っても確認・接続を繰り返さず、復帰後に 1 回だけ再接続する。
  it('checks an unexpected close once and parks websocket retries until shared recovery', async () => {
    availabilityMock.enabled = true;
    const ws = await render();
    ws.open();
    availabilityMock.controller.check.mockImplementationOnce(async () => {
      availabilityMock.available = false;
    });
    await act(async () => {
      ws.closeWith(1006);
    });
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(availabilityMock.controller.check).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await act(async () => {
      availabilityMock.available = true;
      for (const resume of availabilityMock.resumes) resume();
      availabilityMock.resumes.clear();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(terminalInstances).toHaveLength(1);
  });

  // 【補足】デーモン停止中にタブを閉じて（release）パネルがアンマウントされても、解放要求が失われず、
  // 復帰後に解放専用接続（release=1）で PTY が解放されることを確認する。
  // lateClose=true は「アンマウント後に WebSocket の切断通知が遅れて届く」ケース、false は先に切断済みのケース。
  it.each([false, true])(
    'preserves a release across outage and component removal (late close: %s)',
    async (lateClose) => {
      availabilityMock.enabled = true;
      const ws = await render();
      ws.open();
      availabilityMock.available = false;
      if (lateClose) ws.close();
      else {
        await act(async () => ws.closeWith(1006));
        await act(async () => vi.advanceTimersByTimeAsync(500));
      }
      act(() => {
        releaseWebTerminal('terminal:one');
        root.render(null);
      });
      if (lateClose) await act(async () => ws.closeWith(1006));
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(FakeWebSocket.instances).toHaveLength(1);
      await act(async () => {
        availabilityMock.available = true;
        for (const resume of availabilityMock.resumes) resume();
        availabilityMock.resumes.clear();
      });
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(
        new URL(FakeWebSocket.instances[1]!.url).searchParams.get('release'),
      ).toBe('1');
    },
  );

  // 【補足】非表示端末の解放専用接続が失敗し、確認したらデーモンが停止していた場合は、再試行を保留して
  // 復帰後に再接続する。そこで 4004（解放済み）で閉じられたら、以後は再試行しない。
  it('parks a failed detached release and finishes it once the daemon recovers', async () => {
    availabilityMock.enabled = true;
    releaseDetachedWebTerminal(
      'http://localhost',
      'terminal:detached',
      '/workspace',
    );
    availabilityMock.controller.check.mockImplementationOnce(async () => {
      availabilityMock.available = false;
    });
    await act(async () => FakeWebSocket.instances[0]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(FakeWebSocket.instances).toHaveLength(1);
    await act(async () => {
      availabilityMock.available = true;
      for (const resume of availabilityMock.resumes) resume();
      availabilityMock.resumes.clear();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    await act(async () => FakeWebSocket.instances[1]!.closeWith(4004));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  // 【補足】制御メッセージとして解釈するのは「テキストフレームかつ先頭 NUL」だけで、バイナリフレームは
  // 中身が制御メッセージに似ていても PTY 出力としてそのまま端末に書く。手順:
  // 1. snapshot 予告 → 空のバイナリ（スナップショット本体）→ 書き込み完了で新端末 restored に差し替え
  // 2. バイナリで届いた exit 風の文字列は端末出力として表示される（終了扱いにしない）
  // 3. テキストの error 制御メッセージは「[Error: denied]」として表示される
  // 4. ユーザー入力が制御メッセージ風の文字列でも、バイナリ（Uint8Array）として送信される
  //    （入力を制御メッセージと誤認させる注入を防ぐ）
  it('keeps binary PTY output distinct from text control frames', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => {
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
      );
      ws.message(new ArrayBuffer(0));
      terminalInstances[1]!.write.mock.calls[0]?.[1]?.();
    });
    const restored = terminalInstances[1]!;

    await act(async () => {
      ws.message(
        new TextEncoder().encode('\x00{"type":"exit","exitCode":0}').buffer,
      );
      ws.message('\x00{"type":"error","message":"denied"}');
      await Promise.resolve();
    });

    expect(restored.write).toHaveBeenCalledWith(
      '\x00{"type":"exit","exitCode":0}',
    );
    expect(restored.writeln).toHaveBeenCalledWith(
      expect.stringContaining('[Error: denied]'),
    );

    const handleInput = restored.onData.mock.calls.at(-1)?.[0];
    ws.send.mockClear();
    act(() => handleInput?.('\x00{"type":"release"}'));
    const sent = ws.send.mock.calls[0]?.[0];
    expect(ArrayBuffer.isView(sent)).toBe(true);
    expect(new TextDecoder().decode(sent as Uint8Array)).toBe(
      '\x00{"type":"release"}',
    );
  });

  // 【補足】失敗したセッション（例: リソース上限でデーモンがエラーを返す）でも、スナップショット（保持していた
  // 出力。空の場合も含む）を正しく再生し、プロトコル不一致扱い（release 送信・切断）にしないこと。
  // その後 error 制御メッセージ → 4001（再試行不可）で切断されても:
  // - エラー表示は差し替え後の新端末（restored）に 1 回だけ書かれ、旧端末には書かれない
  // - release を送らない、自分から close しない、新端末を破棄しない
  // - 書き込み完了で旧端末が破棄され、新端末の入力購読が始まる
  // - 再接続しない（4001 は再試行不可コード）
  it.each(['held\r\n', ''])(
    'replays failed-session output %j without a protocol mismatch',
    async (output) => {
      const ws = await render();
      act(() => {
        ws.open();
        ws.message(
          '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
        );
      });
      expect(terminalInstances).toHaveLength(1);

      act(() => ws.message(new TextEncoder().encode(output).buffer));
      expect(terminalInstances).toHaveLength(2);
      const restored = terminalInstances[1]!;
      expect(restored.write).toHaveBeenCalledExactlyOnceWith(
        output,
        expect.any(Function),
      );
      expect(terminal.dispose).not.toHaveBeenCalled();

      act(() => {
        ws.message('\x00{"type":"error","message":"resource limit reached"}');
        ws.closeWith(4001);
      });
      expect(restored.writeln).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('[Error: resource limit reached]'),
      );
      expect(terminal.writeln).not.toHaveBeenCalled();
      expect(ws.send).not.toHaveBeenCalledWith('\x00{"type":"release"}');
      expect(ws.close).not.toHaveBeenCalled();
      expect(restored.dispose).not.toHaveBeenCalled();

      act(() => restored.write.mock.calls[0]![1]!());
      expect(terminal.dispose).toHaveBeenCalledOnce();
      expect(restored.onData).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(ws.send).not.toHaveBeenCalledWith('\x00{"type":"release"}');
    },
  );

  // 【補足】再試行不可のクローズコード（NON_RETRYABLE_CLOSE_CODES）で閉じられたら、30 秒待っても再接続しない。
  // 4003 は Managed 中継専用のコードなのでこのローカルパネルのテストには含まれない。
  it.each([4000, 4001, 4002, 4004])(
    'does not reconnect after non-retryable close code %s',
    async (code) => {
      const ws = await render();
      act(() => ws.open());
      act(() => ws.closeWith(code));
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(FakeWebSocket.instances).toHaveLength(1);
    },
  );

  // 【補足】接続中（まだ open 前）に解放が要求された場合: open した時点で release を送って閉じる。
  // 正常切断（1000）でもデーモンが解放を確認した保証がないため、解放専用接続（release=1）で念押しする。
  // それが 4004（解放済み）で閉じたら終了し、PTY への通常の再接続はしない。
  it('confirms an unacknowledged connecting release without reconnecting a PTY', async () => {
    const ws = await render();
    act(() => releaseWebTerminal('terminal:one'));

    act(() => ws.open());
    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    act(() => ws.closeWith(1000));
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(
      new URL(FakeWebSocket.instances[1]!.url).searchParams.get('release'),
    ).toBe('1');
    await act(async () => FakeWebSocket.instances[1]!.closeWith(4004));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  // 【補足】再接続時のスナップショット再生中も、旧端末で入力を受け付け続けることの検証。手順:
  // 1. 異常切断（1006）→「Connection lost」表示。旧端末は破棄しない。500ms 後に再接続。
  // 2. 再接続先から snapshot（replay=true）→ 履歴 → ライブ出力が届き、どちらも新端末 restored に書かれる。
  //    出力中の `ESC ] 11 ; ? BEL`（背景色の問い合わせ）を含むが、再生中の新端末は入力を購読しない
  //    （履歴への応答を二重に送らないため）。
  // 3. 再生中に旧端末で打った 'k' は、新しい WebSocket へ送られる。
  // 4. 書き込み完了コールバックで旧端末を破棄し、新端末の入力購読を開始。
  //    handlesPrimaryDa=true なので、Primary DA（`ESC [ c`: 端末種別の問い合わせ）は xterm に応答させず
  //    サーバー側に任せる（CSI ハンドラが true = 処理済み を返す）。
  // 5. 新端末での入力（'live reply'）は再接続後の WebSocket へ送られる。
  it('keeps the old terminal interactive until reconnect replay finishes', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => ws.closeWith(1006));

    expect(terminal.writeln).toHaveBeenCalledWith(
      expect.stringContaining('Connection lost'),
    );
    expect(terminal.dispose).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(FakeWebSocket.instances).toHaveLength(2);
    act(() => FakeWebSocket.instances[1]!.open());
    const reconnected = FakeWebSocket.instances[1]!;
    act(() => {
      reconnected.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":true}',
      );
      reconnected.message(
        new TextEncoder().encode('history\x1b]11;?\x07').buffer,
      );
      reconnected.message(new TextEncoder().encode('live\x1b]11;?\x07').buffer);
    });
    const restored = terminalInstances[1]!;
    expect(restored.write.mock.calls.map(([text]) => text)).toEqual([
      'history\x1b]11;?\x07',
      'live\x1b]11;?\x07',
    ]);
    expect(restored.onData).not.toHaveBeenCalled();
    const oldInput = terminal.onData.mock.calls[0]![0];
    reconnected.send.mockClear();
    act(() => oldInput('k'));
    expect(new TextDecoder().decode(reconnected.send.mock.calls[0]![0])).toBe(
      'k',
    );
    expect(terminal.dispose).not.toHaveBeenCalled();

    act(() => restored.write.mock.calls[0]![1]!());
    expect(terminal.dispose).toHaveBeenCalledOnce();
    expect(restored.onData).toHaveBeenCalledOnce();
    expect(restored.parser.registerCsiHandler.mock.calls[0]![1]()).toBe(true);
    act(() => restored.onData.mock.calls[0]![0]('live reply'));
    expect(
      new TextDecoder().decode(reconnected.send.mock.calls.at(-1)![0]),
    ).toBe('live reply');
  });

  // 【補足】初回接続（replay=false: 新規 PTY）では、スナップショット書き込み中から新端末の入力を購読し、
  // 出力中の問い合わせへの応答を PTY に届ける。サーバーに DA 応答役がない（handlesPrimaryDa=false）ので、
  // CSI ハンドラは false を返して xterm（ブラウザ側）自身に `ESC [ c` へ応答させる。
  it('allows first-connection queries and leaves DA to the browser without a server responder', async () => {
    const ws = await render();
    act(() => {
      ws.open();
      ws.message(
        '\x00{"type":"snapshot","replay":false,"handlesPrimaryDa":false}',
      );
      ws.message(new TextEncoder().encode('\x1b[c').buffer);
    });
    const next = terminalInstances[1]!;
    expect(next.onData).toHaveBeenCalledOnce();
    expect(next.parser.registerCsiHandler.mock.calls[0]![1]()).toBe(false);
    act(() => next.onData.mock.calls[0]![0]('\x1b[?1;2c'));
    expect(new TextDecoder().decode(ws.send.mock.calls.at(-1)![0])).toBe(
      '\x1b[?1;2c',
    );
  });

  // 【補足】スナップショット再生中に切断されたら、作りかけの新端末を破棄する。あとから書き込み完了
  // コールバックが遅れて呼ばれても、旧端末を破棄したり新端末に差し替えたりしない（古いコールバックを無視する）。
  it('disposes an interrupted replay and ignores its late write callback', async () => {
    const ws = await render();
    act(() => {
      ws.open();
      ws.message(
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":true}',
      );
      ws.message(new TextEncoder().encode('history').buffer);
      ws.closeWith(1006);
    });
    const next = terminalInstances[1]!;
    expect(next.dispose).toHaveBeenCalledOnce();
    act(() => next.write.mock.calls[0]![1]!());
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(next.onData).not.toHaveBeenCalled();
  });

  // 【補足】snapshot 予告を送らない古いデーモン（プロトコル不一致）への対応:
  // 1. release を送ってから（呼び出し順を invocationCallOrder で検証）4002 で自分から切断する
  // 2. 「デーモンを再起動してページを再読み込みして」という翻訳済みの案内を表示する
  // 3. その後タブを閉じても、release の再送や解放専用接続の追加は行わない（既に解放済み）
  // 4. 予告のない出力（'unmarked history'）は端末に書かない
  it('rejects an old server that does not mark the snapshot boundary', async () => {
    const ws = await render();
    act(() => {
      ws.open();
      ws.message(new TextEncoder().encode('unmarked history').buffer);
    });
    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    expect(ws.send.mock.invocationCallOrder.at(-1)).toBeLessThan(
      ws.close.mock.invocationCallOrder[0]!,
    );
    expect(ws.close).toHaveBeenCalledWith(4002, 'Terminal protocol mismatch');
    act(() => ws.closeWith(4002));
    // The localized restart notice is a named deliverable; without pinning it
    // the mock's `?? key` fallback would silently render the raw key instead.
    // 翻訳済みの再起動案内は明示的な成果物。ここで文言を固定しておかないと、i18n モックの
    // `?? key` のフォールバックにより、生の翻訳キーが表示されていても気付かずテストが通ってしまう。
    expect(terminal.writeln).toHaveBeenCalledWith(
      expect.stringContaining('Terminal protocol changed'),
    );
    const sent = ws.send.mock.calls.length;
    act(() => releaseWebTerminal('terminal:one'));
    expect(ws.send).toHaveBeenCalledTimes(sent);
    // The mismatch branch already released this PTY: the releaseRequested flag
    // must keep release() from opening a second, release-only socket.
    // 不一致の分岐ですでにこの PTY は解放済み。releaseRequested フラグにより、release() が
    // 2 本目の解放専用ソケットを開かないようにしなければならない。
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(terminal.write).not.toHaveBeenCalled();
  });

  // 【補足】接続中のタブを閉じたら、同じ接続で release 制御メッセージを送ること。
  it('sends an explicit release control when the tab is closed', async () => {
    const ws = await render();
    act(() => ws.open());

    act(() => releaseWebTerminal('terminal:one'));

    expect(ws.send).toHaveBeenCalledWith('\x00{"type":"release"}');
  });

  // 【補足】非表示端末の解放 URL の形式を固定する（ベースパス維持、terminalId と cwd の URL エンコード、
  // replay=1 と release=1 の付与）。
  it('releases a detached terminal through a release-only socket', () => {
    releaseDetachedWebTerminal(
      'http://localhost/base',
      'terminal:detached',
      '/workspace',
    );

    expect(FakeWebSocket.instances[0]?.url).toBe(
      'ws://localhost/base/terminal?terminalId=terminal%3Adetached&replay=1&cwd=%2Fworkspace&release=1',
    );
  });

  // 【補足】ページ再読み込みで復元された非表示タブ（enabled=false）は、表示されるまで接続しない
  // （開いているタブ数だけ一斉に接続しないため）。有効化されたら通常の接続（release なし）を 1 本開く。
  it('does not connect a restored inactive terminal until it is enabled', async () => {
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={false}
          enabled={false}
        />,
      );
    });

    expect(FakeWebSocket.instances).toHaveLength(0);
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active
          enabled
        />,
      );
    });
    await act(async () => vi.dynamicImportSettled());
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(
      new URL(FakeWebSocket.instances[0]!.url).searchParams.has('release'),
    ).toBe(false);
  });

  // 【補足】一度も有効化されないまま閉じられた復元タブでも、解放専用接続でデーモン側の PTY を解放すること
  // （解放しないと PTY が残り続ける）。
  it('releases a restored terminal that was never enabled', () => {
    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={false}
          enabled={false}
        />,
      );
    });

    act(() => releaseWebTerminal('terminal:one'));
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(
      new URL(FakeWebSocket.instances[0]!.url).searchParams.get('release'),
    ).toBe('1');
  });

  // 【補足】プロセス終了（4000）で切断済みのセッションを閉じた場合は、解放専用接続を開いて release を送る
  // ハンドシェイクを行う。4004（解放済み）で閉じたら完了で、それ以上接続しない。
  it('releases an exited session through a release handshake', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => ws.closeWith(4000));

    act(() => releaseWebTerminal('terminal:one'));

    const releaseSocket = FakeWebSocket.instances[1]!;
    expect(new URL(releaseSocket.url).searchParams.get('release')).toBe('1');
    act(() => releaseSocket.open());
    expect(releaseSocket.send).toHaveBeenCalledWith('\x00{"type":"release"}');
    act(() => releaseSocket.closeWith(4004));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  // 【補足】解放専用接続が異常切断（1006）を繰り返す場合、500ms 間隔で再試行するが、合計 3 回で打ち切る
  // （instances: 通常接続 1 本 + 解放専用 3 本 = 4 本で止まる）。無限に接続し続けないための上限。
  it('retries a failed release handshake a bounded number of times', async () => {
    const ws = await render();
    act(() => ws.open());
    act(() => ws.closeWith(4000));
    act(() => releaseWebTerminal('terminal:one'));

    act(() => FakeWebSocket.instances[1]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(500));

    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(
      new URL(FakeWebSocket.instances[2]!.url).searchParams.get('release'),
    ).toBe('1');
    await act(async () => FakeWebSocket.instances[2]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(FakeWebSocket.instances).toHaveLength(4);
    await act(async () => FakeWebSocket.instances[3]!.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  // 【補足】接続契約: バイナリを ArrayBuffer で受け取る設定、URL（/terminal・terminalId・cwd・replay=1）、
  // 接続直後に初期サイズ（80 桁 × 24 行）を resize 制御メッセージで通知すること。
  it('sends the connection contract and initial terminal size', async () => {
    const ws = await render();

    expect(ws.binaryType).toBe('arraybuffer');
    const url = new URL(ws.url);
    expect(url.pathname).toBe('/terminal');
    expect(url.searchParams.get('terminalId')).toBe('terminal:one');
    expect(url.searchParams.get('cwd')).toBe('/workspace');
    expect(url.searchParams.get('replay')).toBe('1');

    act(() => ws.open());
    expect(ws.send).toHaveBeenCalledWith(
      '\x00{"type":"resize","cols":80,"rows":24}',
    );
  });

  // 【補足】https のデーモンなら wss:// を使い、ベースパス（/qwen/）配下の /terminal に接続すること。
  it('uses the configured daemon origin and base path', async () => {
    workspace.baseUrl = 'https://daemon.example/qwen/';
    const ws = await render();
    const url = new URL(ws.url);

    expect(url.origin).toBe('wss://daemon.example');
    expect(url.pathname).toBe('/qwen/terminal');
  });

  // 【補足】exit 制御メッセージを受け取った後は、続く切断が異常切断（1006）でも再接続しない。
  // 「Process exited with code 0」を表示する。
  it('does not reconnect after an exit control frame', async () => {
    const ws = await render();
    act(() => ws.open());

    act(() => ws.message('\x00{"type":"exit","exitCode":0}'));
    act(() => ws.closeWith(1006));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));

    expect(terminal.writeln).toHaveBeenCalledWith(
      expect.stringContaining('Process exited with code 0'),
    );
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  // 【補足】非アクティブ → アクティブに切り替わったとき、フォーカス・全行の再描画（0〜23 行）・
  // コンテナへのサイズ合わせ（fit）・PTY へのサイズ通知をそれぞれ行うこと。
  // 非表示中は要素サイズが 0 になりうるため、表示時に改めて合わせ直す必要がある。
  it('restores focus when its terminal tab becomes active', async () => {
    const ws = await render(false);
    act(() => ws.open());
    terminal.focus.mockClear();
    terminal.refresh.mockClear();
    fit.mockClear();
    ws.send.mockClear();

    act(() => {
      root.render(
        <TerminalPanel terminalId="terminal:one" cwd="/workspace" active />,
      );
    });

    expect(terminal.focus).toHaveBeenCalledOnce();
    expect(terminal.refresh).toHaveBeenCalledWith(0, 23);
    expect(fit).toHaveBeenCalledOnce();
    expect(ws.send).toHaveBeenCalledWith(
      '\x00{"type":"resize","cols":80,"rows":24}',
    );
  });

  // 【補足】非アクティブになったらフォーカスを外し（blur）、その間に入力ハンドラが呼ばれても送信しない。
  // 見えていない端末にキー入力が流れ込む事故を防ぐ。
  it('blurs and suppresses input while its terminal tab is inactive', async () => {
    const ws = await render();
    act(() => ws.open());
    const handleInput = terminal.onData.mock.calls.at(-1)?.[0];

    act(() => {
      root.render(
        <TerminalPanel
          terminalId="terminal:one"
          cwd="/workspace"
          active={false}
        />,
      );
    });
    ws.send.mockClear();
    act(() => handleInput?.('hidden input'));

    expect(terminal.blur).toHaveBeenCalledOnce();
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('passes a visible selection background to xterm in the light theme', async () => {
    // xterm falls back to white rgba(255,255,255,0.3) for an unset
    // selectionBackground, which blends into the white terminal background
    // and leaves text selection invisible in the light theme.
    // xterm は selectionBackground が未設定だと白の rgba(255,255,255,0.3) にフォールバックする。
    // それは白い端末背景に溶け込み、ライトテーマでテキスト選択が見えなくなる。
    await render();

    expect(Terminal).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: expect.objectContaining({ selectionBackground: '#bdd8fe' }),
      }),
    );
  });
});

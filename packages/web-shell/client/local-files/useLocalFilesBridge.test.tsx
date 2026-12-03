/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

// 【補足】このファイルの役割: Web Shell（ブラウザ版 UI）の React フック
// useLocalFilesBridge（./useLocalFilesBridge.ts）の単体テスト。
// このフックは「ブラウザで選んだローカルフォルダ（File System Access API の
// FileSystemDirectoryHandle）」を MCP サーバー 'local-files' として daemon の ACP
// WebSocket に登録し、エージェントがユーザーの手元のファイルを読み書きできるようにする。
// テストでは本物の WebSocket・IndexedDB・Web Locks・フォルダピッカーを使わず、
// 下で定義する FakeSocket / fakeHandle / fakeStore / exclusiveLocks 等の偽物に差し替え、
// フェーズ（status.phase: idle → connecting → registering → connected など）の遷移、
// 再ピック（Change directory）、切断（disconnect）、リロード後の復元（restore）、
// 複数タブ間のロック調停などの競合状態（race condition）を細かく検証している。
// 実際の利用側: packages/web-shell/client/components/LocalFilesPanel.tsx,
// LocalFilesControl.tsx, local-files/useManagedLocalFilesBridge.ts。
// 【補足】フックを呼ぶには React コンポーネントが必要なので、下の render() は
// 何も描画しない Probe コンポーネントの中でフックを呼び、戻り値 api を外に取り出す。
// act() は React の状態更新・effect を確実に反映させてから assert するためのラッパー。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
// 【補足】デーモンの可用性（プロバイダーに接続できるか）を返すコントローラーのモック。
// vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み
// （vi.mock は import より前に巻き上げ（hoist）られるため、普通の const は参照できない）。
// controller が undefined のときは bridge-client.ts が findDaemonAvailability() で探す
// 【推測】テスト環境では見つからないため、可用性の待機なしでそのまま接続に進む。
// テストごとに controller を差し替え、afterEach で undefined に戻す。
const availabilityMock = vi.hoisted(() => ({
  controller: undefined as
    | {
        getSnapshot: () => string;
        subscribe: () => () => void;
        check: () => Promise<void>;
        waitUntilAvailable: (signal: AbortSignal) => Promise<void>;
      }
    | undefined,
}));
vi.mock('../daemon/availability-context', () => ({
  useDaemonAvailabilityController: () => availabilityMock.controller,
}));

import type { LocalFilesWindowLike } from './capabilities.js';
import type { DirectoryHandleStore } from './directory-handle-store.js';
import type {
  LockManagerLike,
  WebSocketHandlers,
  WebSocketLike,
} from './bridge-client.js';
import {
  useLocalFilesBridge,
  type UseLocalFilesBridgeOptions,
} from './useLocalFilesBridge.js';

// 【補足】WebSocket の偽物。フックが openSocket() で開くソケットを差し替える。
// - sent: フックが送ったフレーム（JSON を parse 済み）を記録し、framesOfType() で絞り込める。
// - emitOpen()/emit(): サーバー側から open イベントやメッセージが届いたことを再現する。
// - close(): 呼ばれた回数を数え、ハンドラに close(1006) を通知する（切断を再現）。
// テストは「何個ソケットが開かれたか」「古いソケットが閉じられたか」で
// ブリッジの再構築（rebuild）有無を判定する。
class FakeSocket implements WebSocketLike {
  readonly sent: Array<Record<string, unknown>> = [];
  closeCount = 0;
  private handlers: WebSocketHandlers | undefined;

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.closeCount += 1;
    this.handlers?.close(1006, 'closed');
  }
  setHandlers(handlers: WebSocketHandlers): void {
    this.handlers = handlers;
  }
  framesOfType(type: string): Array<Record<string, unknown>> {
    return this.sent.filter((frame) => frame['type'] === type);
  }
  emitOpen(): void {
    this.handlers?.open();
  }
  emit(frame: unknown): void {
    this.handlers?.message(JSON.stringify(frame));
  }
}

// 【補足】フォルダを表す FileSystemDirectoryHandle の偽物を作る。
// permissions.query は queryPermission()（現在の許可状態）、permissions.request は
// requestPermission()（ユーザー操作で許可を求めた結果）の戻り値。
// 'granted'（許可済み）/'prompt'（要確認）/'denied'（拒否）を切り替えて各経路を試す。
// ディレクトリの中身は空で、values() を spy にしておくと「どのハンドルが実際に
// ツール呼び出しで読まれたか」を判定できる（後続テストの identity probe で使う）。
function fakeHandle(
  name: string,
  permissions: { query?: PermissionState; request?: PermissionState } = {},
): FileSystemDirectoryHandle {
  const handle = {
    kind: 'directory',
    name,
    queryPermission: vi.fn(async () => permissions.query ?? 'prompt'),
    requestPermission: vi.fn(async () => permissions.request ?? 'granted'),
    getDirectoryHandle: vi.fn(async () => {
      throw Object.assign(new Error('no such dir'), { name: 'NotFoundError' });
    }),
    getFileHandle: vi.fn(async () => {
      throw Object.assign(new Error('no such file'), { name: 'NotFoundError' });
    }),
    values: vi.fn(() => ({
      async next() {
        return { value: undefined, done: true as const };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    })),
    // 【補足】isSameEntry はブラウザ API で「2 つのハンドルが同じフォルダを指すか」を返す。
    // 名前（basename）が同じでも別フォルダの場合があるため、フックは名前ではなくこれで同一性を判定する。
    // Entry identity per handle object: a different fakeHandle is a
    // different directory; only this very object is the same entry.
    // 日本語
    // ハンドルオブジェクトごとに別エントリとみなす: 別の fakeHandle は別フォルダ、
    // この同じオブジェクトだけが同じエントリになる。
    isSameEntry: vi.fn(async (other: unknown) => other === handle),
  } as unknown as FileSystemDirectoryHandle;
  return handle;
}

// 【補足】フォルダハンドルを永続化するストア（本番は IndexedDB を使う
// directory-handle-store.ts）の偽物。save の履歴（saves）と clear 回数（clears）を
// 記録し、「付与（grant）が保存/削除されたか」を検証できるようにする。
// initial を渡すと「前回保存済みのハンドルがある＝リロード後」の状態を作れる。
function fakeStore(
  initial?: FileSystemDirectoryHandle,
): DirectoryHandleStore & {
  saves: FileSystemDirectoryHandle[];
  clears: number;
} {
  let stored = initial;
  const saves: FileSystemDirectoryHandle[] = [];
  let clears = 0;
  return {
    saves,
    get clears() {
      return clears;
    },
    async save(handle) {
      saves.push(handle);
      stored = handle;
      return true;
    },
    async load() {
      return stored;
    },
    async clear() {
      clears += 1;
      stored = undefined;
      return true;
    },
  };
}

// 【補足】安全なコンテキスト（HTTPS/localhost）かつトップレベルウィンドウ
// （self === top、iframe ではない）であるブラウザ窓の偽物。
// pick は showDirectoryPicker()（フォルダ選択ダイアログ）の代わり。
function secureWindow(
  pick?: (options?: unknown) => Promise<FileSystemDirectoryHandle>,
): LocalFilesWindowLike {
  const self = {};
  return {
    isSecureContext: true,
    showDirectoryPicker: pick,
    self,
    top: self,
  };
}

/**
 * Exclusive owner lock: `ifAvailable` declines while held, and the holder
 * releases in a `finally`, so an unmount or stop frees it. Shared by every
 * two-tab case so a change to the bridge's lock acquisition cannot leave
 * one fake simulating stale semantics.
 *
 * 日本語
 * 排他的なオーナーロック（Web Locks API の navigator.locks の偽物）:
 * 保持中は `ifAvailable` 要求を断り、保持者は `finally` で解放するので、
 * アンマウントや停止でロックが解放される。2 タブのケースすべてで共有し、
 * ブリッジのロック取得方法が変わったときに一部の偽物だけ古い挙動を
 * 再現したままになることを防ぐ。
 * 【補足】同一オリジンの複数タブが同時に 'local-files' を登録しないよう、
 * 本番では bridge-client.ts の withOwnerLock 等がこのロックで所有者を 1 つに絞る。
 */
function exclusiveLocks(): LockManagerLike {
  const lock = { held: false };
  return {
    request: async (_name, options, callback) => {
      // A conformant manager declines an ifAvailable request by invoking
      // the callback with null (Web Locks 4.1), not by skipping it.
      // 日本語
      // 仕様準拠のロックマネージャーは ifAvailable 要求を断るとき、コールバックを
      // スキップするのではなく null を渡して呼び出す（Web Locks 仕様 4.1）。
      if (lock.held && options.ifAvailable) return callback(null);
      lock.held = true;
      try {
        await callback({});
      } finally {
        lock.held = false;
      }
    },
  };
}

/**
 * Owner lock whose decline cause can be a still-settling release: an
 * `ifAvailable` request declines while a peer holds the lock or while the
 * settling counter lasts, so an arbitration's first attempt can be declined
 * with the lock itself already free. An optional settleGate models a release
 * that stays invisible until it resolves: the holder keeps `held` (and its
 * start() promise, which awaits this request) until then.
 *
 * 日本語
 * 「解放処理がまだ完了していない」ことが断りの原因になりうるオーナーロック:
 * `ifAvailable` 要求は、他者が保持中か、settling カウンタが残っている間は断られる。
 * そのため調停（arbitration）の最初の試行が、ロック自体は空いているのに断られることがある。
 * 任意の settleGate は「resolve されるまで見えない解放」を表す: それまで保持者は
 * `held` のまま（そしてこの request を await している start() の Promise も未完了のまま）。
 * 【補足】ロック解放のタイミングずれによる誤判定（例: 他タブが持っていると誤認）を
 * 再現するための偽物。
 */
function settlingLocks(lock: {
  held: boolean;
  settling: number;
  settleGate?: Promise<void>;
}) {
  const locks: LockManagerLike = {
    request: async (_name, options, callback) => {
      if (options.ifAvailable && (lock.held || lock.settling > 0)) {
        if (!lock.held) lock.settling -= 1;
        return callback(null);
      }
      lock.held = true;
      try {
        await callback({});
      } finally {
        if (lock.settleGate) await lock.settleGate;
        lock.held = false;
      }
      return undefined;
    },
  };
  return locks;
}

// 【補足】render() が返すテスト用ハーネス。get() で最新のフック戻り値
// （status, capability, connect, disconnect, restore）を取得し、rerender() で
// オプション（sessionId や withheldBlocker 等）を部分的に差し替えて再描画する。
// flush() はマイクロタスクを 1 回進めて保留中の Promise/effect を反映させる。
interface Harness {
  get(): ReturnType<typeof useLocalFilesBridge>;
  unmount(): void;
  rerender(next: Partial<UseLocalFilesBridgeOptions>): void;
  sockets: FakeSocket[];
  flush(): Promise<void>;
}

// 【補足】afterEach で確実にアンマウントするため、最後に描画したルートを保持する。
let activeRoot: Root | undefined;
let activeContainer: HTMLDivElement | undefined;

// 【補足】フックを Probe コンポーネント内で描画する。openSocket は常に FakeSocket を
// 返すよう上書きし、生成したソケットを sockets 配列に積む（テストは h.sockets[n] で参照）。
// locks は未指定なら null（ロックマネージャーなし＝調停なしで即開始）にする。
function render(options: UseLocalFilesBridgeOptions): Harness {
  const sockets: FakeSocket[] = [];
  let current: UseLocalFilesBridgeOptions = options;
  let api!: ReturnType<typeof useLocalFilesBridge>;
  function Probe() {
    api = useLocalFilesBridge({
      ...current,
      openSocket: (url, protocols) => {
        const socket = new FakeSocket(url, protocols);
        sockets.push(socket);
        return socket;
      },
      locks: current.locks === undefined ? null : current.locks,
    });
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<Probe />);
  });
  activeRoot = root;
  activeContainer = container;
  return {
    get: () => api,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
    rerender: (next) => {
      current = { ...current, ...next };
      act(() => {
        root.render(<Probe />);
      });
    },
    sockets,
    flush: async () => {
      await act(async () => {
        await Promise.resolve();
      });
    },
  };
}

// 【補足】各テスト後の後始末。アンマウントし忘れたフックの effect が次のテストに
// 漏れないようにし、可用性モックも初期化する。
afterEach(() => {
  if (activeRoot && activeContainer) {
    act(() => {
      activeRoot?.unmount();
    });
    activeContainer.remove();
  }
  activeRoot = undefined;
  activeContainer = undefined;
  availabilityMock.controller = undefined;
});

// 【補足】ブラウザの実行コンテキストがローカルファイル機能を使えるかの判定
// （capabilities.ts の detectLocalFilesCapability）がフックに反映されることを検証する。
describe('useLocalFilesBridge context gating', () => {
  // 【補足】HTTP（非 HTTPS）の IP アドレスでは File System Access API が使えないため
  // 'unavailable' / 'insecure-context' と報告し、connect() しても接続を試みないこと。
  it('reports an insecure origin without offering a connect path', async () => {
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'http://10.0.0.5:4170',
      win: {
        isSecureContext: false,
        showDirectoryPicker: () => Promise.resolve(fakeHandle('x')),
        self: {},
        top: {},
      },
      store: fakeStore(),
    });
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'insecure-context',
    });

    await act(async () => {
      await h.get().connect();
    });
    expect(h.sockets).toHaveLength(0);
    h.unmount();
  });

  // 【補足】ブラウザ拡張のサイドパネルのように別オリジンの iframe 内で動く場合、
  // top.location へのアクセスが SecurityError になる。これを 'cross-origin-frame' と判定すること。
  it('reports a cross-origin frame — the extension side panel shape', async () => {
    const top = {};
    Object.defineProperty(top, 'location', {
      get() {
        throw new DOMException('Blocked', 'SecurityError');
      },
    });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: {
        isSecureContext: true,
        showDirectoryPicker: () => Promise.resolve(fakeHandle('x')),
        self: {},
        top,
      },
      store: fakeStore(),
    });
    await h.flush();
    expect(h.get().status.blocker).toBe('cross-origin-frame');
    h.unmount();
  });
});

// 【補足】ユーザーのクリック（connect()）でフォルダを選び、保存し、
// セッションに MCP サーバーとして登録するまでの基本経路を検証する。
describe('useLocalFilesBridge connect', () => {
  // 【補足】プロバイダーが利用不可の間はレジストリ登録の前に waitUntilAvailable() で待ち、
  // ソケットを開かないこと。その後、認証情報（token）が変わって再描画されたら
  // 待機を中断してブリッジを張り直し、ソケットが 1 本開かれることを確認する。
  it('passes provider availability before registry registration and rebinds when credentials replace it', async () => {
    const wait = vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    availabilityMock.controller = {
      getSnapshot: () => 'unavailable',
      subscribe: () => () => {},
      check: async () => {},
      waitUntilAvailable: wait,
    };
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(),
    });
    await h.flush();
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(wait).toHaveBeenCalledOnce();
    expect(h.sockets).toHaveLength(0);
    availabilityMock.controller = {
      getSnapshot: () => 'available',
      subscribe: () => () => {},
      check: async () => {},
      waitUntilAvailable: async () => {},
    };
    h.rerender({ token: 'new-credentials' });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
  });

  // 【補足】正常系: ピッカー → ストアへ保存 → wss://.../acp にソケット接続 →
  // ACP initialize 応答 → mcp_register 送信 → mcp_registered 受信で 'connected'（toolCount 付き）。
  it('picks, persists, and registers against the session', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const pick = vi.fn(async () => handle);
    const store = fakeStore();
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('idle');

    await act(async () => {
      await h.get().connect();
    });
    await h.flush();

    expect(pick).toHaveBeenCalledOnce();
    expect(store.saves).toEqual([handle]);
    expect(h.sockets).toHaveLength(1);
    const socket = h.sockets[0]!;
    expect(socket.url).toBe('wss://daemon.example/acp');

    // 【補足】サーバー側を演じる: 接続確立 → ACP の initialize リクエストへの応答。
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    expect(socket.framesOfType('mcp_register')).toEqual([
      {
        type: 'mcp_register',
        server: 'local-files',
        sessionId: 'session-1',
      },
    ]);

    // 【補足】daemon が登録完了（ツール 4 個）を通知 → フックは connected になる。
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'connected',
      blocker: null,
      rootName: 'ai_coding',
      toolCount: 4,
    });
    h.unmount();
  });

  // 【補足】セッション未作成でもフォルダの許可は保持し（'needs-session'）、
  // セッションが現れた時点で自動的に登録を始めること。
  it('keeps the grant when no session exists yet and starts once one appears', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore();
    const h = render({
      sessionId: undefined,
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
    });
    await h.flush();

    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.get().status.phase).toBe('needs-session');
    expect(h.sockets).toHaveLength(0);
    // The handle must survive: without it the rebind below has nothing to start.
    // 日本語: ハンドルは保持されていなければならない。無いと下の再バインドで開始するものが無い。
    expect(store.saves).toEqual([handle]);

    h.rerender({ sessionId: 'session-9' });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    h.sockets[0]!.emitOpen();
    h.sockets[0]!.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    expect(h.sockets[0]!.framesOfType('mcp_register')).toEqual([
      { type: 'mcp_register', server: 'local-files', sessionId: 'session-9' },
    ]);
    h.unmount();
  });

  // 【補足】ユーザーがフォルダ選択ダイアログを閉じた（AbortError）だけなら失敗扱いせず idle に戻ること。
  it('does not report a dismissed picker as a failure', async () => {
    const pick = vi.fn(async () => {
      throw new DOMException('aborted', 'AbortError');
    });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store: fakeStore(),
    });
    await h.flush();
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.get().status.phase).toBe('idle');
    expect(h.sockets).toHaveLength(0);
    h.unmount();
  });
});

// 【補足】connect({ forcePicker: true })＝UI の「Change directory（フォルダ変更）」操作。
// 既に接続済みでもピッカーを開き直し、別フォルダならブリッジを作り直す挙動を検証する。
describe('useLocalFilesBridge forcePicker', () => {
  // The full connect() return union, derived from the hook so a new outcome
  // discriminant cannot silently narrow these annotations (the test tree is
  // excluded from the build's typecheck).
  //
  // 日本語
  // connect() の戻り値のユニオン型全体を、フックから型推論で導出する。こうしておけば
  // 新しい結果種別（discriminant）が増えても型注釈が黙って狭まることがない
  // （テストツリーはビルド時の型チェック対象外なので、手書きだと気付けない）。
  // 【補足】Awaited<ReturnType<...>> は「関数の戻り値の Promise を剥がした型」。
  // Java でいう戻り値型をコンパイラに推論させて別名を付けるイメージ。
  type ConnectOutcome = Awaited<
    ReturnType<ReturnType<typeof useLocalFilesBridge>['connect']>
  >;

  // 【補足】connect() → ソケット open → initialize 応答 → mcp_registered まで一気に進め、
  // 'connected' 状態にするヘルパー。
  async function connectAndDrive(h: Harness): Promise<void> {
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    const socket = h.sockets[h.sockets.length - 1]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
  }

  // 【補足】ピッカー関数だけ差し替えて標準オプションで描画するヘルパー。
  function renderWithPick(pick: () => Promise<FileSystemDirectoryHandle>) {
    return render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store: fakeStore(),
    });
  }

  // 【補足】同じ名前 'project' でも別フォルダを選び直したら、古いソケットを閉じて
  // 新しいソケットで再登録し、しかも新しいフォルダの中身が使われることを検証する。
  it('re-picks and rebuilds even when a grant is already bound', async () => {
    // Same basename, different entry: identity (isSameEntry), not name, must
    // drive the rebuild — this is the case { force: true } exists for.
    // 日本語
    // 名前は同じでエントリが別: 再構築を決めるのは名前ではなく同一性（isSameEntry）でなければならない。
    // まさにこのケースのために { force: true } が存在する。
    const first = fakeHandle('project', { query: 'granted' });
    const second = fakeHandle('project', { query: 'granted' });
    const pick = vi.fn(async () => first);
    const store = fakeStore();
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store,
    });
    await h.flush();
    await connectAndDrive(h);
    expect(h.get().status.rootName).toBe('project');
    expect(h.sockets).toHaveLength(1);

    pick.mockClear();
    pick.mockImplementation(async () => second);
    await act(async () => {
      await h.get().connect({ forcePicker: true });
    });
    await h.flush();
    expect(pick).toHaveBeenCalledOnce();
    expect(store.saves).toEqual([first, second]);
    // The forced rebuild closes the old socket and opens a new one even though
    // the basename is unchanged; dropping { force: true } or stopBridge() must
    // make these assertions go red.
    // 日本語
    // 名前が変わっていなくても、強制再構築は古いソケットを閉じて新しいソケットを開く。
    // { force: true } や stopBridge() を外したら、これらの assert は失敗しなければならない。
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[0]!.closeCount).toBe(1);

    const socket = h.sockets[1]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.rootName).toBe('project');

    // Identity probe: both handles share the basename 'project', so only a
    // real tool call through the new socket proves WHICH directory the
    // rebuild serves. Binding the retained handle instead of the picker
    // result keeps every count above green but reads the old directory here.
    // 日本語
    // 同一性の検査: 両ハンドルは同じ名前 'project' なので、新しいソケット経由で実際に
    // ツールを呼んで初めて「再構築後にどちらのフォルダを提供しているか」が証明できる。
    // 誤ってピッカーの結果ではなく保持中のハンドルをバインドすると、上の件数チェックは
    // すべて通るのに、ここで古いフォルダを読んでしまう。
    // 【補足】mcp_message で MCP の tools/call（list_directory）を送り、
    // 2 つ目のハンドルの values()（ディレクトリ列挙）だけが呼ばれたかで判定する。
    const firstValues = (
      first as unknown as { values: ReturnType<typeof vi.fn> }
    ).values;
    const secondValues = (
      second as unknown as { values: ReturnType<typeof vi.fn> }
    ).values;
    firstValues.mockClear();
    secondValues.mockClear();
    socket.emit({
      type: 'mcp_message',
      id: 'probe-1',
      server: 'local-files',
      payload: {
        jsonrpc: '2.0',
        id: 'probe-1',
        method: 'tools/call',
        params: { name: 'list_directory', arguments: { path: '' } },
      },
    });
    await h.flush();
    expect(secondValues).toHaveBeenCalled();
    expect(firstValues).not.toHaveBeenCalled();
    h.unmount();
  });

  // 【補足】ピッカーで同じフォルダを再確認しただけ（別オブジェクトだが同一エントリ）なら、
  // 接続中のブリッジを壊さず維持すること。ただし保存はやり直すこと。
  it('re-picking the already-bound entry keeps the live bridge (no rebuild)', async () => {
    const first = fakeHandle('project', { query: 'granted' });
    // A DISTINCT handle object for the same entry: production load() returns
    // a fresh structured clone per call, so the short-circuit must key on
    // isSameEntry identity, not reference equality. The bound handle answers
    // the identity probe (sameBoundEntry calls bound.isSameEntry(picked)).
    // 日本語
    // 同じエントリを指す「別の」ハンドルオブジェクト: 本番の load() は呼ぶたびに
    // 新しい構造化クローン（structured clone）を返すので、短絡判定は参照の等価性ではなく
    // isSameEntry による同一性で行わなければならない。同一性の問い合わせには、
    // バインド済みハンドルが答える（sameBoundEntry が bound.isSameEntry(picked) を呼ぶ）。
    const clone = fakeHandle('project', { query: 'granted' });
    (
      first as unknown as { isSameEntry: ReturnType<typeof vi.fn> }
    ).isSameEntry.mockImplementation(
      async (other: unknown) => other === first || other === clone,
    );
    const pick = vi.fn(async () => first);
    const store = fakeStore();
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store,
    });
    await h.flush();
    await connectAndDrive(h);
    expect(h.sockets).toHaveLength(1);

    pick.mockClear();
    pick.mockImplementation(async () => clone);
    // The picker reopens the last choice: confirming without navigating returns
    // the same entry. The live bridge must not be torn down and rebuilt.
    // 日本語
    // ピッカーは前回の選択を開き直す: 移動せずに確定すると同じエントリが返る。
    // このとき接続中のブリッジを破棄・再構築してはならない。
    await act(async () => {
      await h.get().connect({ forcePicker: true });
    });
    await h.flush();
    expect(pick).toHaveBeenCalledOnce();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.closeCount).toBe(0);
    expect(h.get().status.phase).toBe('connected');
    // Save BEFORE the identity short-circuit: re-confirming the bound entry
    // re-persists the grant (a peer tab's Disconnect may have cleared the
    // record). Moving the save below the short-circuit drops this re-save.
    // 日本語
    // 保存は同一性による短絡の「前」に行う: バインド済みエントリを再確認したら
    // 付与（grant）を保存し直す（別タブの Disconnect が記録を消しているかもしれないため）。
    // 保存を短絡より後ろに移すと、この再保存が失われる。
    expect(store.saves).toEqual([first, clone]);
    expect(await store.load()).toBe(clone);
    h.unmount();
  });

  // 【補足】ワークスペース解決中の一時的な揺らぎ（withheldBlocker: 'workspace-resolving'）の
  // 最中に Change directory した場合: その場ではブリッジを維持して 'change-deferred' を返し、
  // 揺らぎが解消したら新しいフォルダへ強制的に再構築することを検証する。
  it('Change directory during a transient resolving blip keeps the live bridge, then force-rebuilds', async () => {
    const first = fakeHandle('project', { query: 'granted' });
    // A DIFFERENT entry with the same basename: the deferred rebuild must be
    // forced, or the rebind's basename exemption keeps serving the old one.
    // 日本語
    // 名前は同じで「別の」エントリ: 先送りした再構築は強制（force）でなければならない。
    // そうしないと再バインド処理の「同名なら維持」の例外により古い方を提供し続けてしまう。
    const second = fakeHandle('project', { query: 'granted' });
    const pick = vi.fn(async () => first);
    const h = renderWithPick(pick);
    await h.flush();
    await connectAndDrive(h);
    expect(h.get().status.phase).toBe('connected');
    expect(h.sockets).toHaveLength(1);

    // A capability/registry blip makes the route pending while the rebind
    // effect exempts the live bridge, so the panel stays connected.
    // 日本語
    // 機能判定/レジストリの一時的な揺らぎにより経路が保留状態になるが、
    // 再バインド用 effect は接続中のブリッジを例外扱いするので、パネルは connected のまま。
    h.rerender({ withheldBlocker: 'workspace-resolving' });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    pick.mockClear();
    pick.mockImplementation(async () => second);
    let outcome: { kind: string } | undefined;
    await act(async () => {
      outcome = await h.get().connect({ forcePicker: true });
    });
    await h.flush();
    // The click reaches the picker and must not overwrite the live connected
    // status with unavailable/workspace-resolving, nor tear down the bridge
    // mid-blip. The parked outcome is reported as deferred — the live bridge
    // still serves the old directory, so a silent success would misreport.
    // 日本語
    // クリックはピッカーまで到達するが、接続中の connected 状態を
    // unavailable/workspace-resolving で上書きしたり、揺らぎの途中でブリッジを
    // 破棄したりしてはならない。保留した結果は deferred（先送り）として報告する。
    // 接続中のブリッジはまだ古いフォルダを提供しているので、黙って成功扱いすると誤報になる。
    expect(pick).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ kind: 'change-deferred' });
    expect(h.get().status.phase).toBe('connected');
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.closeCount).toBe(0);

    // Blip clears: the parked obligation forces the rebuild onto the NEW
    // same-named directory — a second socket, the old one closed.
    // 日本語
    // 揺らぎが解消: 保留していた義務により、同名の「新しい」フォルダへ再構築が強制される
    // —— ソケットが 2 本目になり、古い方は閉じられる。
    h.rerender({ withheldBlocker: undefined });
    await h.flush();
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[0]!.closeCount).toBe(1);
    const socket = h.sockets[1]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // Identity probe: the rebuilt bridge must serve the newly picked entry.
    // 日本語: 同一性の検査。再構築したブリッジは新しく選んだエントリを提供していなければならない。
    const firstValues = (
      first as unknown as { values: ReturnType<typeof vi.fn> }
    ).values;
    const secondValues = (
      second as unknown as { values: ReturnType<typeof vi.fn> }
    ).values;
    firstValues.mockClear();
    secondValues.mockClear();
    socket.emit({
      type: 'mcp_message',
      id: 'probe-blip',
      server: 'local-files',
      payload: {
        jsonrpc: '2.0',
        id: 'probe-blip',
        method: 'tools/call',
        params: { name: 'list_directory', arguments: { path: '' } },
      },
    });
    await h.flush();
    expect(secondValues).toHaveBeenCalled();
    expect(firstValues).not.toHaveBeenCalled();
    h.unmount();
  });

  // 【補足】forcePicker なしの通常 connect() は、既にバインド済みならピッカーを開かないこと。
  it('a plain connect does not re-pick the same bound entry', async () => {
    const first = fakeHandle('first', { query: 'granted' });
    const pick = vi.fn(async () => first);
    const h = renderWithPick(pick);
    await h.flush();
    await connectAndDrive(h);

    pick.mockClear();
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(pick).not.toHaveBeenCalled();
    expect(h.get().status.phase).toBe('connected');
    h.unmount();
  });

  // 【補足】Change directory 中、isSameEntry の結果待ち（await）の間に disconnect されたら、
  // 切断が優先され、取り消された付与で新しいブリッジを作らないこと（結果が false の場合）。
  // 【補足】isSameEntry を gate（手動で resolve する Promise）に差し替え、
  // await の途中に別操作を割り込ませるのがこのファイルでよく使う手法。
  it('a disconnect inside the identity await wins over the forced re-pick', async () => {
    const first = fakeHandle('project', { query: 'granted' });
    // Same basename, different entry: the identity answer is false, so the
    // fall-through exit must honor the disconnect too.
    // 日本語
    // 名前は同じでエントリが別: 同一性の答えは false なので、その後の処理継続（fall-through）側の
    // 出口でも切断を尊重しなければならない。
    const second = fakeHandle('project', { query: 'granted' });
    const pick = vi.fn(async () => first);
    const h = renderWithPick(pick);
    await h.flush();
    await connectAndDrive(h);
    expect(h.sockets).toHaveLength(1);

    let releaseIdentity!: (same: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      releaseIdentity = resolve;
    });
    (
      first as unknown as { isSameEntry: ReturnType<typeof vi.fn> }
    ).isSameEntry = vi.fn(() => gate);
    pick.mockClear();
    pick.mockImplementation(async () => second);
    let connectDone: Promise<unknown> | undefined;
    await act(async () => {
      connectDone = h.get().connect({ forcePicker: true });
      await h.flush();
    });
    // Disconnect lands while isSameEntry is still in flight.
    // 日本語: isSameEntry がまだ実行中の間に Disconnect が割り込む。
    await act(async () => {
      await h.get().disconnect();
    });
    releaseIdentity(false);
    await act(async () => {
      await connectDone;
    });
    await h.flush();
    // The revoked grant must not be resurrected: no second bridge, idle panel.
    // 日本語: 取り消された付与を復活させてはならない。2 本目のブリッジは作られず、パネルは idle。
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.closeCount).toBe(1);
    expect(h.get().status.phase).toBe('idle');
    h.unmount();
  });

  // 【補足】上と同じ割り込みで、isSameEntry が true（同一エントリ）を返す出口側でも切断が勝つこと。
  it('a disconnect inside the identity await wins on the same-entry exit too', async () => {
    const first = fakeHandle('project', { query: 'granted' });
    const second = fakeHandle('project', { query: 'granted' });
    const pick = vi.fn(async () => first);
    const h = renderWithPick(pick);
    await h.flush();
    await connectAndDrive(h);
    expect(h.sockets).toHaveLength(1);

    let releaseIdentity!: (same: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      releaseIdentity = resolve;
    });
    (
      first as unknown as { isSameEntry: ReturnType<typeof vi.fn> }
    ).isSameEntry = vi.fn(() => gate);
    pick.mockClear();
    pick.mockImplementation(async () => second);
    let connectDone: Promise<unknown> | undefined;
    await act(async () => {
      connectDone = h.get().connect({ forcePicker: true });
      await h.flush();
    });
    await act(async () => {
      await h.get().disconnect();
    });
    // The SAME-entry answer: the stale recheck must win on this exit too,
    // or the short-circuit re-binds handleRef behind the disconnect. (The
    // re-bind's downstream effects are neutralized by the next connect's
    // store check, so the shared recheck's kill is witnessed by the
    // false-arm sibling; this case pins the same-entry contract.)
    // 日本語
    // 「同一エントリ」という答え: この出口でも「古くなったか」の再確認が勝たなければならない。
    // さもないと短絡処理が切断の後ろで handleRef を再バインドしてしまう。（その再バインドの
    // 後続影響は次の connect のストア確認で打ち消されるため、共通の再確認が効いていることは
    // false 側の兄弟テストで確認される。このケースは同一エントリ側の契約を固定するもの。）
    releaseIdentity(true);
    await act(async () => {
      await connectDone;
    });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.closeCount).toBe(1);
    expect(h.get().status.phase).toBe('idle');
    h.unmount();
  });

  // 【補足】Change directory のピッカーをキャンセルしても、動作中のブリッジはそのまま維持すること。
  it('a cancelled forcePicker pick keeps the running bridge', async () => {
    const first = fakeHandle('first', { query: 'granted' });
    const pick = vi.fn(async () => first);
    const h = renderWithPick(pick);
    await h.flush();
    await connectAndDrive(h);

    pick.mockClear();
    pick.mockImplementation(async () => {
      throw new DOMException('aborted', 'AbortError');
    });
    let result: ConnectOutcome;
    await act(async () => {
      result = await h.get().connect({ forcePicker: true });
    });
    await h.flush();
    expect(pick).toHaveBeenCalledOnce();
    // A dismissed picker is not a failure: the handler must stay silent.
    // 日本語: ピッカーを閉じたのは失敗ではない。呼び出し側（ハンドラ）は何も表示してはならない。
    expect(result).toBeUndefined();
    expect(h.get().status.phase).toBe('connected');
    expect(h.get().status.rootName).toBe('first');
    h.unmount();
  });

  // 【補足】Change directory のピッカー自体が例外で失敗した場合、{ kind: 'repick-failed' } を返して
  // UI にトーストを出させつつ、既存ブリッジは connected のまま維持すること。
  it('a failed forcePicker pick keeps the running bridge connected', async () => {
    const first = fakeHandle('first', { query: 'granted' });
    const pick = vi.fn(async () => first);
    const h = renderWithPick(pick);
    await h.flush();
    await connectAndDrive(h);

    pick.mockClear();
    pick.mockImplementation(async () => {
      throw new Error('picker broke');
    });
    let result: ConnectOutcome;
    await act(async () => {
      result = await h.get().connect({ forcePicker: true });
    });
    await h.flush();
    expect(pick).toHaveBeenCalledOnce();
    // The return contract is what makes the failure non-silent: the control
    // toasts on exactly this discriminant.
    // 日本語
    // 失敗を「黙って」終わらせないのはこの戻り値の契約: コントロール（LocalFilesControl）は
    // まさにこの種別でトーストを表示する。
    expect(result).toEqual({ kind: 'repick-failed' });
    // The old bridge is still connected: the failed re-pick must not write a
    // failed status nor strand a later retry on the same-entry short-circuit.
    // 日本語
    // 古いブリッジはまだ接続中: 失敗した再ピックで failed 状態を書いたり、
    // 後の再試行を「同一エントリ」短絡で行き詰まらせたりしてはならない。
    expect(h.get().status.phase).toBe('connected');
    expect(h.get().status.rootName).toBe('first');
    h.unmount();
  });

  // 【補足】Change directory で選んだ新フォルダの保存がソフト失敗（save() が false）した場合、
  // 保存記録は旧フォルダのままにし、ブリッジも維持して 'repick-failed' を返すこと。
  it('a soft-failed save on Change directory keeps the live bridge and reports repick-failed', async () => {
    const first = fakeHandle('proj-a', { query: 'granted' });
    const second = fakeHandle('proj-b', { query: 'granted' });
    const pick = vi.fn(async () => first);
    const store = fakeStore();
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store,
    });
    await h.flush();
    await connectAndDrive(h);
    expect(h.sockets).toHaveLength(1);

    // The re-pick's save soft-fails (quota/eviction): the record must keep
    // holding the directory the live bridge serves, never the rejected one.
    // 日本語
    // 再ピックの保存がソフト失敗（容量超過/退避など）: 記録は接続中のブリッジが提供する
    // フォルダを保持し続けなければならず、拒否された方を保持してはならない。
    pick.mockClear();
    pick.mockImplementation(async () => second);
    store.save = async (handle) => {
      store.saves.push(handle);
      return false;
    };
    let result: ConnectOutcome;
    await act(async () => {
      result = await h.get().connect({ forcePicker: true });
    });
    await h.flush();
    expect(result).toEqual({ kind: 'repick-failed' });
    expect(store.saves).toEqual([first, second]);
    expect(await store.load()).toBe(first);
    expect(store.clears).toBe(0);
    // The live bridge is untouched: no teardown, no rebuild, still proj-a.
    // 日本語: 接続中のブリッジには手を付けない。破棄も再構築もせず、proj-a のまま。
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.closeCount).toBe(0);
    expect(h.get().status.phase).toBe('connected');
    expect(h.get().status.rootName).toBe('proj-a');
    h.unmount();
  });
});

// 【補足】ページ再読み込み後、ストアに保存済みのハンドルから接続を復元する経路を検証する。
describe('useLocalFilesBridge restore', () => {
  it('reconnects silently after a reload when the permission is still granted', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const pick = vi.fn(async () => handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store: fakeStore(handle),
    });
    await h.flush();
    await h.flush();

    // No picker run and no gesture: this is the reload path.
    // 日本語: ピッカーもジェスチャー（ユーザー操作）も不要。これがリロード時の経路。
    expect(pick).not.toHaveBeenCalled();
    expect(handle.requestPermission).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(1);
    h.unmount();
  });

  // 【補足】保存済みハンドルの許可が 'prompt' に戻っていたら、自動で requestPermission() を
  // 呼ばず（クリック無しでは呼べないため）'needs-gesture' で待ち、クリック時に要求すること。
  it('waits for a real click when the stored permission came back as prompt', async () => {
    const handle = fakeHandle('ai_coding', {
      query: 'prompt',
      request: 'granted',
    });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');
    expect(h.sockets).toHaveLength(0);
    expect(handle.requestPermission).not.toHaveBeenCalled();

    // The click supplies the activation requestPermission() consumes.
    // 日本語: クリックが requestPermission() の消費するユーザーアクティベーションを提供する。
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(handle.requestPermission).toHaveBeenCalledWith({
      mode: 'readwrite',
    });
    expect(h.sockets).toHaveLength(1);
    h.unmount();
  });

  // 【補足】requestPermission() が 'denied' を返すとクリックのユーザーアクティベーションが
  // 消費されてしまう。その場でピッカーを開くと SecurityError になるので開かず、もう一度の
  // クリックを待つ（'needs-gesture' のまま）こと。また未許可ハンドルを別セッションで使わないこと。
  it('asks for another click when a denied request consumed the gesture', async () => {
    const handle = fakeHandle('ai_coding', {
      query: 'prompt',
      request: 'denied',
    });
    const pick = vi.fn(async () => handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store: fakeStore(handle),
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    // requestPermission consumed the click's activation: a gesture-less
    // picker would reject SecurityError, so connect stops here.
    // 日本語
    // requestPermission がクリックのアクティベーションを消費した: ジェスチャー無しで
    // ピッカーを開くと SecurityError で拒否されるため、connect はここで止まる。
    expect(pick).not.toHaveBeenCalled();
    expect(h.get().status.phase).toBe('needs-gesture');
    expect(h.sockets).toHaveLength(0);

    // The ungranted handle must not leak into handleRef: a session switch
    // would otherwise start a bridge whose every call the browser rejects.
    // 日本語
    // 未許可のハンドルを handleRef に漏らしてはならない: 漏れると、セッション切り替え時に
    // ブラウザがすべての呼び出しを拒否するブリッジが起動してしまう。
    h.rerender({ sessionId: 'session-2' });
    await h.flush();
    expect(h.sockets).toHaveLength(0);
    expect(h.get().status.phase).toBe('needs-gesture');
    h.unmount();
  });

  // 【補足】ワークスペースセレクタ（どのワークスペースのマウントか）が後から判明したら、
  // /workspaces/<id>/acp の正しい URL へ張り直し、古いソケットを閉じること。
  it('rebinds onto the qualified mount when the selector resolves late', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.url).toBe('wss://daemon.example/acp');

    // Capabilities arrive after the bridge started (reload against a
    // multi-workspace daemon): the rebind must follow the selector onto the
    // mount that owns the session.
    // 日本語
    // ブリッジ開始後に機能情報（capabilities）が届く（複数ワークスペースの daemon に対して
    // リロードした場合）: 再バインドはセレクタに従い、そのセッションを所有するマウントへ移らなければならない。
    h.rerender({
      sessionId: 'session-1',
      workspaceSelector: { kind: 'id', value: 'ws-2' },
    });
    await h.flush();
    expect(h.sockets).toHaveLength(2);
    // The replaced socket must be closed: close is the daemon's
    // server-removal signal, so a leaked one keeps a stale registration.
    // 日本語
    // 置き換えられたソケットは閉じられていなければならない: close は daemon にとって
    // 「サーバー削除」の合図なので、閉じ忘れると古い登録が残り続ける。
    expect(h.sockets[0]!.closeCount).toBe(1);
    expect(h.sockets[1]!.url).toBe('wss://daemon.example/workspaces/ws-2/acp');
    h.unmount();
  });

  // 【補足】別セッションへ再バインドする前に許可状態を問い合わせ直すこと。
  // サイト設定で許可が取り消されていたら再登録せず 'needs-gesture' にし、旧ブリッジは停止する。
  it('re-queries permission before rebinding onto a new session', async () => {
    const perms: { query?: PermissionState; request?: PermissionState } = {
      query: 'granted',
    };
    const handle = fakeHandle('ai_coding', perms);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);

    // The grant lapses after the original connect (revoked in site settings):
    // the rebind must not re-register a bridge whose calls all reject.
    // 日本語
    // 最初の接続後に付与が失効する（サイト設定で取り消し）: 再バインドで、呼び出しが
    // すべて拒否されるブリッジを再登録してはならない。
    perms.query = 'prompt';
    h.rerender({ sessionId: 'session-2' });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    expect(h.get().status.phase).toBe('needs-gesture');
    // The lapsed session's bridge must be stopped: close is the daemon's
    // server-removal signal, so a leaked socket keeps a live registration.
    // 日本語
    // 失効したセッションのブリッジは停止されなければならない: close は daemon にとって
    // サーバー削除の合図なので、ソケットが漏れると登録が生きたまま残る。
    expect(h.sockets[0]!.closeCount).toBe(1);
    h.unmount();
  });

  // 【補足】再バインド時の許可問い合わせ中にユーザーが切断したら、問い合わせ後の続き
  // （continuation）でブリッジを起動してはならないこと。
  it('does not resurrect the bridge when disconnect lands during the rebind query', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);

    // The rebind query is in flight when the user disconnects: the
    // continuation must not start a bridge behind the disconnect.
    // 日本語
    // ユーザーが切断した時点で再バインドの問い合わせは実行中: その続きの処理で、
    // 切断の後ろでブリッジを起動してはならない。
    h.rerender({ sessionId: 'session-2' });
    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    expect(h.get().status.phase).toBe('idle');
    h.unmount();
  });

  // 【補足】2 タブのシナリオ。タブ A が所有者として接続中、タブ B は同じ付与を復元して
  // ロック待ち（'held-elsewhere'）。A が切断してストアを消したあと、B がセッションを
  // 切り替えても、ストアを確認して消えた付与を復活させないこと。
  it('does not revive a peer-disconnected grant on session switch', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      // The lock-retry loop would otherwise wait real 100ms delays.
      // 日本語: これが無いとロック再試行ループが本物の 100ms 待機をしてしまう。
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // Tab B restores the same grant and parks behind tab A's lock.
    // 日本語: タブ B が同じ付与を復元し、タブ A のロックの後ろで待機（park）する。
    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('held-elsewhere');
    expect(hB.sockets).toHaveLength(0);

    // Tab A disconnects: the store is cleared with no signal reaching B.
    // 日本語: タブ A が切断: ストアは消されるが、その通知は B に届かない。
    await act(async () => {
      await hA.get().disconnect();
    });
    await hB.flush();

    // B's rebind must consult the store: the grant is gone, so no bridge.
    // 日本語: B の再バインドはストアを確認しなければならない。付与は消えているのでブリッジは作らない。
    hB.rerender({ ...common, sessionId: 'session-C' });
    await hB.flush();
    await hB.flush();
    expect(hB.sockets).toHaveLength(0);
    expect(hB.get().status.phase).toBe('idle');
    hA.unmount();
    hB.unmount();
  });

  // 【補足】withheldBlocker（デプロイ側の理由による利用不可）で 'unavailable' に固定された状態が、
  // ブロッカー解除時に 'idle' に戻ること。
  it('clears a latched unavailable status when the blocker clears', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(),
    };
    const h = render({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-ineligible',
    });
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
    });

    // Without an unavailable -> idle edge the panel would render no Connect
    // affordance for the life of the mount once the blocker clears.
    // 日本語
    // unavailable → idle への遷移が無いと、ブロッカーが解除されても、
    // このマウントが続く限りパネルに「接続」ボタンが表示されない。
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });
    h.unmount();
  });

  // 【補足】restore() が store.load() の完了待ちで止まっている間にブロッカーが付いたら、
  // 再開後も登録せず（fail closed＝安全側に倒す）、ただし rootName は表示して切断操作を可能に保つこと。
  it('registers nothing when a blocker lands while restore is parked', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    let resolveLoad:
      | ((value: FileSystemDirectoryHandle | undefined) => void)
      | undefined;
    const store = {
      save: async () => true,
      load: () =>
        new Promise<FileSystemDirectoryHandle | undefined>((resolve) => {
          resolveLoad = resolve;
        }),
      clear: async () => true,
    };
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();

    // restore() is parked in store.load(); the blocker lands meanwhile and
    // the parked continuation must fail closed when it resumes.
    // 日本語
    // restore() は store.load() の中で待機中。その間にブロッカーが付き、
    // 待機していた続きの処理は再開時に安全側で失敗（fail closed）しなければならない。
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-ineligible',
    });
    await h.flush();
    resolveLoad!(handle);
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(0);
    // The stored grant is named under the blocker so the panel's Disconnect
    // (the only revoke path) stays reachable.
    // 日本語
    // 保存済みの付与はブロッカー下でも名前が表示されるので、パネルの Disconnect
    // （唯一の取り消し手段）に到達できるままになる。
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】ワークスペースの信頼判定が保留中（'workspace-resolving'）の間はブリッジを開始せず、
  // 解決後に復元すること。
  it('holds while resolving and restores once the blocker clears', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    };
    const h = render({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    await h.flush();
    // Pending judgement must not start a bridge (fail-open onto the primary
    // mount is the trust-gate hole this closes).
    // 日本語
    // 判定保留中にブリッジを開始してはならない（プライマリのマウントへ fail-open すると
    // 信頼ゲートに穴が開く。これはその穴を塞ぐもの）。
    expect(h.sockets).toHaveLength(0);

    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    h.unmount();
  });

  // 【補足】所有者でない傍観者タブ（held-elsewhere）が切断しても、所有者タブの保存記録を消さないこと。
  it('a bystander tab disconnecting does not wipe the owner grant', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('held-elsewhere');

    await act(async () => {
      await hB.get().disconnect();
    });
    await hB.flush();
    // The bystander never persisted anything: the origin-global record is
    // the OWNER's and must survive its disconnect.
    // 日本語
    // 傍観者は何も保存していない: オリジン全体で共有される記録は「所有者」のものであり、
    // 傍観者の切断で消えてはならない。
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    hA.unmount();
    hB.unmount();
  });

  // 【補足】傍観者タブの切断が（所有者がいるため）辞退された後、ブロッカーの付け外しで
  // restore() が再実行されても、ユーザーの切断を無視して再接続しないこと（切り離しラッチ＝detach latch）。
  it('does not re-attach on a blocker flip after a declined disconnect', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('held-elsewhere');

    await act(async () => {
      await hB.get().disconnect();
    });
    // Declined: the record survives by design, and this mount detached on
    // purpose. The owner then leaves with the lock.
    // 日本語
    // 辞退された: 記録は設計どおり残り、このマウントは意図的に切り離された。
    // その後、所有者がロックを持ったまま去る。
    expect(store.clears).toBe(0);
    hA.unmount();

    // A blocker flip re-runs restore(): it must not re-attach a bridge from
    // the surviving record behind the user's disconnect.
    // 日本語
    // ブロッカーの付け外しで restore() が再実行される: ユーザーの切断を無視して、
    // 残った記録からブリッジを再接続してはならない。
    hB.rerender({ withheldBlocker: 'workspace-resolving' });
    await hB.flush();
    hB.rerender({ withheldBlocker: undefined });
    await hB.flush();
    await hB.flush();
    expect(hB.sockets).toHaveLength(0);
    expect(hB.get().status).toEqual({
      phase: 'idle',
      blocker: null,
      rootName: 'ai_coding',
    });
    hB.unmount();
  });

  // 【補足】辞退された切断の後、2 回目の Connect クリックが「ピッカーは同時に 1 つ」の
  // ガードで握りつぶされた場合も、切り離しラッチが保たれて再接続しないこと。
  it('does not re-attach when a declined disconnect is followed by a swallowed connect', async () => {
    const perms = { query: 'granted' as PermissionState };
    const handle = fakeHandle('ai_coding', perms);
    let releaseRequest!: (state: PermissionState) => void;
    const requestGate = new Promise<PermissionState>((resolve) => {
      releaseRequest = resolve;
    });
    vi.mocked(handle.requestPermission).mockImplementation(() => requestGate);
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // B restores the same record into needs-gesture: its reconnect parks in
    // the permission re-ask and keeps connectInFlightRef latched (the
    // Chrome prompt does not block page input).
    // 日本語
    // B は同じ記録を復元して needs-gesture になる: その再接続は許可の再要求の中で待機し、
    // connectInFlightRef を立てたままにする（Chrome の許可プロンプトはページ入力をブロックしない）。
    perms.query = 'prompt';
    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('needs-gesture');

    // The connect is not wrapped in act: its open scope would hold back
    // this mount's own effects and status commits while it stays parked.
    // 日本語
    // この connect は act で包まない: act のスコープが開いたままだと、待機中の間
    // このマウント自身の effect や状態コミットが保留されてしまう。
    const parkedConnect = hB.get().connect();
    await hB.flush();
    // The owner holds the lock, so the arbitration declines and the record
    // survives; the panel falls back to the named grant over idle.
    // 日本語
    // 所有者がロックを持っているので調停は辞退され、記録は残る。
    // パネルは idle の上に「名前付きの付与」を表示する状態にフォールバックする。
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(hB.get().status).toEqual({
      phase: 'idle',
      blocker: null,
      rootName: 'ai_coding',
    });

    // A second Connect click is swallowed by the one-picker guard while the
    // first connect is still parked: it must not clear the detach latch.
    // 日本語
    // 最初の connect がまだ待機中の間、2 回目の Connect クリックは「ピッカー 1 つだけ」の
    // ガードで握りつぶされる: これで切り離しラッチを解除してはならない。
    await act(async () => {
      await hB.get().connect();
    });
    hA.unmount();
    await hB.flush();

    // A blocker flip re-runs restore(): with the latch intact it must not
    // re-attach a bridge from the surviving record behind the user's click.
    // 日本語
    // ブロッカーの付け外しで restore() が再実行される: ラッチが保たれているので、
    // ユーザーのクリックを無視して残った記録からブリッジを再接続してはならない。
    hB.rerender({ withheldBlocker: 'workspace-resolving' });
    await hB.flush();
    perms.query = 'granted';
    hB.rerender({ withheldBlocker: undefined });
    await hB.flush();
    await hB.flush();
    expect(hB.sockets).toHaveLength(0);
    expect(hB.get().status).toEqual({
      phase: 'idle',
      blocker: null,
      rootName: 'ai_coding',
    });

    releaseRequest('prompt');
    await act(async () => {
      await parkedConnect;
    });
    hB.unmount();
  });

  // 【補足】辞退された切断の後の Connect でピッカーを閉じた（何もバインドしない）場合も、
  // 切り離しラッチは解除されないこと。
  it('does not re-attach when a declined disconnect is followed by a dismissed picker', async () => {
    const perms = { query: 'granted' as PermissionState };
    const handle = fakeHandle('ai_coding', perms);
    let rejectPicker!: (reason: unknown) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>(
      (_resolve, reject) => {
        rejectPicker = reject;
      },
    );
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('held-elsewhere');

    // Declined: the record survives by design and this mount detaches.
    // 日本語: 辞退された。記録は設計どおり残り、このマウントは切り離される。
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(store.clears).toBe(0);

    // A Connect whose picker the user dismisses binds nothing, so it must
    // leave the detach latch set. The connect is not wrapped in act: its
    // open scope would hold back this mount's own status commits.
    // 日本語
    // ピッカーをユーザーが閉じた Connect は何もバインドしないので、切り離しラッチは
    // 立ったままでなければならない。この connect は act で包まない: act のスコープが
    // 開いたままだと、このマウント自身の状態コミットが保留されてしまう。
    perms.query = 'denied';
    const connecting = hB.get().connect();
    await hB.flush();
    rejectPicker(new DOMException('user cancelled', 'AbortError'));
    await act(async () => {
      await connecting;
    });
    hA.unmount();
    await hB.flush();

    // A blocker flip re-runs restore(): with the latch intact it must not
    // re-attach a bridge from the surviving record behind the user's click.
    // 日本語
    // ブロッカーの付け外しで restore() が再実行される: ラッチが保たれているので、
    // ユーザーのクリックを無視して残った記録からブリッジを再接続してはならない。
    hB.rerender({ withheldBlocker: 'workspace-resolving' });
    await hB.flush();
    perms.query = 'granted';
    hB.rerender({ withheldBlocker: undefined });
    await hB.flush();
    await hB.flush();
    expect(hB.sockets).toHaveLength(0);
    expect(hB.get().status).toEqual({
      phase: 'idle',
      blocker: null,
      rootName: 'ai_coding',
    });
    expect(await store.load()).toBe(handle);
    hB.unmount();
  });

  // 【補足】B を待機させていた所有者 A が去った後なら、B の切断で記録を取り消す（clear する）こと。
  it('revokes once the owner that parked this tab is gone', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      // The lock-retry loop would otherwise wait real 100ms delays.
      // 日本語: これが無いとロック再試行ループが本物の 100ms 待機をしてしまう。
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('held-elsewhere');

    // The owner closes: held-elsewhere is sticky, so from here on B's phase
    // lies about who holds the lock.
    // 日本語
    // 所有者が閉じる: held-elsewhere は固定（sticky）なので、ここから先の B のフェーズは
    // 「誰がロックを持っているか」について事実と異なる。
    hA.unmount();
    await hB.flush();

    await act(async () => {
      await hB.get().disconnect();
    });
    await hB.flush();
    // The lock is free, so the record is nobody's live grant: an explicit
    // disconnect must revoke it instead of reporting success over it.
    // 日本語
    // ロックは空いているので、記録は誰の生きた付与でもない: 明示的な切断は、
    // 記録を残したまま成功を報告するのではなく、記録を取り消さなければならない。
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    expect(hB.get().status).toEqual({ phase: 'idle', blocker: null });
    hB.unmount();
  });

  // 【補足】セッションの無いタブ（ブリッジもロックも持たない）が切断しても、
  // 所有者タブ A の記録は消さないこと。
  it('keeps the owner record when a session-less tab disconnects', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // No session: restore loads the grant but startBridge parks before any
    // bridge (or lock) exists, while the panel still offers Disconnect.
    // 日本語
    // セッション無し: restore は付与を読み込むが、startBridge はブリッジ（やロック）を
    // 作る前に待機する。それでもパネルは Disconnect を表示する。
    const hB = render({ ...common, sessionId: undefined });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('needs-session');

    await act(async () => {
      await hB.get().disconnect();
    });
    await hB.flush();
    // Tab A's live bridge depends on the single origin-global record.
    // 日本語: タブ A の生きたブリッジは、オリジン全体で 1 つの記録に依存している。
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    hA.unmount();
    hB.unmount();
  });

  // 【補足】セッションが消えて実行（run）が終わった元所有者 A が、「自分は所有者だった」という
  // 古いラッチ（latch＝立てっぱなしのフラグ）を理由にロック調停を飛ばして記録を消さないこと。
  // 現在は B がロックを持って記録を使っている。
  it('does not let a stale owner latch skip arbitration after its run ended', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: exclusiveLocks(),
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // The session goes away: startBridge parks in needs-session and the run
    // (with it the lock) ends, while the panel still offers Disconnect.
    // 日本語
    // セッションが消える: startBridge は needs-session で待機し、実行（とそれに伴うロック）は
    // 終了する。それでもパネルは Disconnect を表示している。
    hA.rerender({ ...common, sessionId: undefined });
    await hA.flush();
    expect(hA.get().status.phase).toBe('needs-session');

    // Tab B picks the freed lock up and runs a live bridge on the record.
    // 日本語: タブ B が解放されたロックを取り、その記録で生きたブリッジを動かす。
    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.sockets).toHaveLength(1);

    await act(async () => {
      await hA.get().disconnect();
    });
    await hB.flush();
    // A owns nothing any more: the arbitration must see B's lock and keep
    // the record B's bridge depends on.
    // 日本語
    // A はもう何も所有していない: 調停は B のロックを確認し、
    // B のブリッジが依存している記録を残さなければならない。
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    hA.unmount();
    hB.unmount();
  });

  // 【補足】登録の再試行が尽きて終端的に失敗（'failed'）した実行も、同様に調停を飛ばさないこと。
  it('does not let a terminally failed run skip arbitration either', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: exclusiveLocks(),
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // Exhaust the register budget: fail() tears down and releases the lock
    // without this mount asking.
    // 日本語
    // 登録の試行回数を使い切らせる: fail() はこのマウントが頼まなくても
    // 後始末をしてロックを解放する。
    // 【補足】mcp_error（register_failed）を最大 12 回送り、フックが 'failed' になるまで繰り返す。
    for (let i = 0; i < 12 && hA.get().status.phase !== 'failed'; i++) {
      hA.sockets[0]!.emit({
        type: 'mcp_error',
        code: 'register_failed',
        message: 'No live ACP channel',
      });
      await hA.flush();
    }
    expect(hA.get().status.phase).toBe('failed');

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.sockets).toHaveLength(1);

    await act(async () => {
      await hA.get().disconnect();
    });
    await hB.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    hA.unmount();
    hB.unmount();
  });

  // 【補足】解放処理が「まだ落ち着いていない（settling）」ことだけが原因の断りであれば、
  // 調停を再試行して、空いたロックを取得し記録を取り消すこと。attempts に各試行の断り有無を記録する。
  it('retries the arbitration past a decline caused only by a settling release', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    // The decline discriminator is the settling counter ALONE: held is false
    // at every arbitration attempt, so a retry regression that only breaks
    // the settling path cannot hide behind the held-lock case.
    // 日本語
    // 断りの判別材料は settling カウンタ「だけ」: どの調停試行でも held は false なので、
    // settling 経路だけを壊す再試行の退行（regression）が、ロック保持中のケースの陰に隠れることはない。
    const attempts: boolean[] = [];
    const lock = { held: false, settling: 0 };
    const locks: LockManagerLike = {
      request: async (_name, options, callback) => {
        if (options.ifAvailable && !lock.held && lock.settling > 0) {
          lock.settling -= 1;
          attempts.push(true);
          return callback(null);
        }
        attempts.push(false);
        lock.held = true;
        try {
          await callback({});
        } finally {
          lock.held = false;
        }
        return undefined;
      },
    };
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // B has no session: it restores the grant but never owns the lock, so
    // its disconnect must arbitrate.
    // 日本語
    // B にはセッションが無い: 付与は復元するがロックを所有することはないので、
    // B の切断は調停を経由しなければならない。
    const hB = render({ ...common, sessionId: undefined });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('needs-session');

    // A releases; its release is still "settling" when B disconnects.
    // 日本語: A が解放する。B が切断する時点では、その解放はまだ「settling（確定待ち）」。
    lock.settling = 1;
    hA.unmount();
    // Let the owner's lock-release finally settle, or attempt 0 declines on
    // the stale held flag instead of the settling counter.
    // 日本語
    // 所有者のロック解放（finally）を落ち着かせる。そうしないと試行 0 は settling カウンタ
    // ではなく、古い held フラグによって断られてしまう。
    await hB.flush();
    attempts.length = 0;
    await act(async () => {
      await hB.get().disconnect();
    });
    // First arbitration attempt declined by the settling release alone, and
    // the bounded retry still reached the freed lock.
    // 日本語
    // 最初の調停試行は settling 中の解放だけを理由に断られ、
    // 回数制限付きの再試行が解放されたロックに到達した。
    expect(attempts).toEqual([true, false]);
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    hB.unmount();
  });

  // 【補足】ここから「reconcile（調停結果の反映・状態の巻き戻し）」系のテストが続く。
  // disconnect() は先に楽観的に（optimistic）状態を書き、調停で取り消しが辞退されたら
  // クリック前の表示に戻す（reconcile）。しかしその間に connect() が走って自分で状態を
  // 書いた場合は、そちらが正しいので上書きしてはならない。各テストはそのタイミングの組み合わせを網羅する。
  // このテスト: 調停の待機中に connect が記録を保存したら、その記録を消さず、
  // connect が書いた 'needs-session' 状態も上書きしないこと。
  it('keeps a record a connect writes during the arbitration window', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 0 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    const locks: LockManagerLike = settlingLocks(lock);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () => delayGate,
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // B has no session: it holds the grant in needs-session without ever
    // requesting the lock, so its disconnect is the arbitration path.
    // 日本語
    // B にはセッションが無い: ロックを要求することなく needs-session で付与を保持するので、
    // B の切断は調停経路を通る。
    const hB = render({ ...common, sessionId: undefined });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('needs-session');

    // A goes away; B's disconnect declines attempt 0 on the settling release
    // and then waits in the inter-attempt delay, where the user connects:
    // the stored handle needs no picker, so the connect saves and parks in
    // needs-session before attempt 1 grants the arbitration.
    // 日本語
    // A が去る。B の切断は settling 中の解放により試行 0 を断られ、試行間の待機に入る。
    // そこでユーザーが接続する: 保存済みハンドルにはピッカーが不要なので、connect は
    // 保存して needs-session で待機し、その後に試行 1 が調停を許可する。
    lock.settling = 1;
    hA.unmount();
    const disconnecting = act(async () => {
      await hB.get().disconnect();
    });
    await hB.flush();
    await act(async () => {
      await hB.get().connect();
    });
    releaseDelay();
    await disconnecting;
    await hB.flush();
    // The record is the connect's own grant: the vetoed revoke must not wipe
    // it, and the connect's own write is the authoritative status — the
    // reconcile must not downgrade it to a bare idle.
    // 日本語
    // 記録は connect 自身の付与: 却下された取り消しでそれを消してはならず、
    // connect 自身が書いた状態が正。reconcile がそれを単なる idle に格下げしてはならない。
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(hB.get().status).toEqual({
      phase: 'needs-session',
      blocker: null,
      rootName: 'ai_coding',
    });
    hB.unmount();
  });

  // 【補足】調停の待機中に connect が開始したブリッジがロックを取得した場合、
  // reconcile がその 'connecting' 状態を古い 'held-elsewhere' に戻さないこと。
  it('does not reconcile over a connect-started bridge that won the lock', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 0 };
    const delayResolvers: Array<() => void> = [];
    const locks: LockManagerLike = settlingLocks(lock);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // B parks behind A's lock: every start attempt declines.
    // 日本語: B は A のロックの後ろで待機する: 開始の試行はすべて断られる。
    // 【補足】delay を手動 resolve 方式にしているので、delayResolvers を順に呼んで再試行を進める。
    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    for (let i = 0; i < 8 && hB.get().status.phase !== 'held-elsewhere'; i++) {
      delayResolvers.shift()?.();
      await hB.flush();
    }
    expect(hB.get().status.phase).toBe('held-elsewhere');

    // A goes away with its release still settling: attempt 0 declines and
    // the arbitration parks in the inter-attempt delay.
    // 日本語
    // A が去るが、その解放はまだ settling 中: 試行 0 は断られ、
    // 調停は試行間の待機に入る。
    lock.settling = 1;
    hA.unmount();
    await hB.flush();
    const disconnecting = act(async () => {
      await hB.get().disconnect();
    });
    await hB.flush();
    // The user connects inside the window: the stored handle needs no
    // picker, so the connect saves and its own bridge wins the freed lock.
    // 日本語
    // ユーザーがその隙間で接続する: 保存済みハンドルにはピッカーが不要なので、
    // connect は保存し、そのブリッジが解放されたロックを獲得する。
    const connecting = act(async () => {
      await hB.get().connect();
    });
    await hB.flush();
    await hB.flush();
    expect(hB.sockets).toHaveLength(1);
    // The remaining arbitration attempts decline on B's own bridge.
    // 日本語: 残りの調停試行は、B 自身のブリッジ（ロック保持中）によって断られる。
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await hB.flush();
    }
    await connecting;
    await disconnecting;
    await hB.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    // The bridge's own status must stand: restoring the pre-click
    // held-elsewhere would report another tab owning the directory this
    // tab's bridge is actually serving.
    // 日本語
    // ブリッジ自身の状態がそのまま残らなければならない: クリック前の held-elsewhere に
    // 戻すと、このタブのブリッジが実際に提供しているフォルダを「別タブが所有している」と誤報する。
    expect(hB.get().status).toEqual({
      phase: 'connecting',
      blocker: null,
      rootName: 'ai_coding',
    });
    hB.unmount();
  });

  // 【補足】切断後の connect が状態を何も書かずに終わった（ピッカーを閉じた）場合は、
  // reconcile がクリック前の 'held-elsewhere' 表示を復元すること。
  it('restores the parked panel when a post-disconnect connect writes nothing', async () => {
    const perms = { query: 'granted' as PermissionState };
    const handle = fakeHandle('ai_coding', perms);
    const store = fakeStore(handle);
    const delayResolvers: Array<() => void> = [];
    let rejectPicker!: (reason: unknown) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>(
      (_resolve, reject) => {
        rejectPicker = reject;
      },
    );
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks: exclusiveLocks(),
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    for (let i = 0; i < 8 && hB.get().status.phase !== 'held-elsewhere'; i++) {
      delayResolvers.shift()?.();
      await hB.flush();
    }
    expect(hB.get().status.phase).toBe('held-elsewhere');

    const disconnecting = hB.get().disconnect();
    await hB.flush();
    // The user connects inside the arbitration window, but the stored grant
    // now reads denied without a request, so the connect parks in the
    // picker — and a dismissed picker is the one connect exit that commits
    // no status of its own.
    // 日本語
    // ユーザーが調停の隙間で接続するが、保存済みの付与は要求なしで denied と読めるので、
    // connect はピッカーで待機する —— そしてピッカーを閉じることは、connect の出口のうち
    // 唯一、自分では状態を一切コミットしない出口である。
    perms.query = 'denied';
    const connecting = hB.get().connect();
    await hB.flush();
    await hB.flush();
    // A holds the lock throughout: every remaining attempt declines, so the
    // reconcile must be handed to the connect's finally, not skipped on the
    // connect's generation.
    // 日本語
    // A はずっとロックを保持: 残りの試行はすべて断られるので、reconcile は connect の
    // 世代（generation）を理由にスキップするのではなく、connect の finally に引き渡されなければならない。
    // 【補足】generation（世代番号）は connect/disconnect の新旧を判定するカウンタ。
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await hB.flush();
    }
    await act(async () => {
      await disconnecting;
    });
    rejectPicker(new DOMException('user cancelled', 'AbortError'));
    await act(async () => {
      await connecting;
    });
    await hB.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(hB.get().status).toEqual({
      phase: 'held-elsewhere',
      blocker: null,
      rootName: 'ai_coding',
    });
    hA.unmount();
    hB.unmount();
  });

  // 【補足】辞退された取り消しの reconcile が connect の finally から実行される場合でも、
  // connect が書いた 'needs-gesture'（再接続ボタンを出す唯一の状態）を上書きしないこと。
  it("keeps the connect's needs-gesture write when a declined revoke's reconcile runs from its finally", async () => {
    const perms = { query: 'granted' as PermissionState };
    const handle = fakeHandle('ai_coding', perms);
    const store = fakeStore(handle);
    const delayResolvers: Array<() => void> = [];
    let releaseRequest!: (state: PermissionState) => void;
    const requestGate = new Promise<PermissionState>((resolve) => {
      releaseRequest = resolve;
    });
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: exclusiveLocks(),
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    for (let i = 0; i < 8 && hB.get().status.phase !== 'held-elsewhere'; i++) {
      delayResolvers.shift()?.();
      await hB.flush();
    }
    expect(hB.get().status.phase).toBe('held-elsewhere');

    const disconnecting = hB.get().disconnect();
    await hB.flush();
    // A holds the lock throughout: every attempt declines. The user
    // reconnects inside the arbitration window and the permission re-ask
    // keeps the connect in flight when the arbitration settles, so the
    // reconcile is handed to the connect's finally.
    // 日本語
    // A はずっとロックを保持: すべての試行が断られる。ユーザーは調停の隙間で再接続し、
    // 許可の再要求により調停が決着した時点でも connect は実行中のままなので、
    // reconcile は connect の finally に引き渡される。
    perms.query = 'prompt';
    vi.mocked(handle.requestPermission).mockImplementation(() => requestGate);
    const connecting = hB.get().connect();
    await hB.flush();
    await hB.flush();
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await hB.flush();
    }
    await act(async () => {
      await disconnecting;
    });
    // The re-ask consumed the click's activation and answered prompt: the
    // connect commits needs-gesture itself, and the parked reconcile must
    // leave that write — the panel's only reconnect affordance — alone.
    // 日本語
    // 再要求がクリックのアクティベーションを消費して prompt を返した: connect は自分で
    // needs-gesture をコミットし、待機していた reconcile はその書き込み
    // —— パネルで唯一の再接続手段 —— に手を出してはならない。
    releaseRequest('prompt');
    await act(async () => {
      await connecting;
    });
    await hB.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(hB.get().status).toEqual({
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'ai_coding',
    });
    hA.unmount();
    hB.unmount();
  });

  // 【補足】上の別パターン: connect が先に完了してから、辞退された取り消しの reconcile が
  // 走る場合も 'needs-gesture' を維持すること。settling: 10 で全試行を断らせている。
  it("keeps the connect's needs-gesture write when a declined revoke reconciles after the connect settled", async () => {
    const handle = fakeHandle('ai_coding', {
      query: 'prompt',
      request: 'prompt',
    });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 10 };
    const delayResolvers: Array<() => void> = [];
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnecting = h.get().disconnect();
    await h.flush();
    // The settling release declines every attempt; the reconnect runs to
    // completion inside the inter-attempt delay, so its needs-gesture
    // write is the last authoritative status before the tail reconciles.
    // 日本語
    // settling 中の解放がすべての試行を断る。再接続は試行間の待機の中で最後まで走るので、
    // その needs-gesture の書き込みが、末尾の reconcile 前の最後の正しい状態になる。
    await act(async () => {
      await h.get().connect();
    });
    expect(h.get().status).toEqual({
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'ai_coding',
    });
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await h.flush();
    }
    await act(async () => {
      await disconnecting;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(h.get().status).toEqual({
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】再接続が 'needs-session' を書いた場合（保存はソフト失敗）も、
  // finally から走る reconcile がそれを idle に戻さないこと。
  it("keeps the reconnect's needs-session write when a declined revoke's reconcile runs from its finally", async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    // The re-save fails soft and writes nothing (the store's own contract),
    // so the connect leaves without saving — but it did commit a status.
    // 日本語
    // 再保存はソフト失敗して何も書かない（ストア自身の契約）。そのため connect は
    // 保存せずに抜ける —— だが状態はコミットしている。
    store.save = async () => false;
    const lock = { held: false, settling: 10 };
    const delayResolvers: Array<() => void> = [];
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: undefined,
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnecting = h.get().disconnect();
    await h.flush();
    // The permission re-query keeps the connect in flight when every
    // arbitration attempt has declined, so the reconcile parks on its
    // finally.
    // 日本語
    // すべての調停試行が断られた時点で、許可の再問い合わせが connect を実行中に保つので、
    // reconcile はその finally で待機する。
    let releaseQuery!: (state: PermissionState) => void;
    const queryGate = new Promise<PermissionState>((resolve) => {
      releaseQuery = resolve;
    });
    vi.mocked(handle.queryPermission).mockImplementation(() => queryGate);
    const connecting = h.get().connect();
    await h.flush();
    await h.flush();
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await h.flush();
    }
    await act(async () => {
      await disconnecting;
    });
    // The re-query answers granted: with no session the connect parks the
    // handle and commits needs-session, and the reconcile must not restore
    // the pre-click idle over it.
    // 日本語
    // 再問い合わせは granted を返す: セッションが無いので connect はハンドルを保持して
    // needs-session をコミットし、reconcile はその上にクリック前の idle を戻してはならない。
    releaseQuery('granted');
    await act(async () => {
      await connecting;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(h.get().status).toEqual({
      phase: 'needs-session',
      blocker: null,
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】ピッカーで新たに選んだ付与（保存はソフト失敗）の 'needs-session' 書き込みも、
  // reconcile で idle に潰されないこと。
  it("keeps the picked grant's needs-session write when a declined revoke's reconcile runs from its finally", async () => {
    const store = fakeStore();
    store.save = async () => false;
    const lock = { held: false, settling: 10 };
    const delayResolvers: Array<() => void> = [];
    const locks: LockManagerLike = settlingLocks(lock);
    let resolvePicker!: (value: FileSystemDirectoryHandle) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>((resolve) => {
      resolvePicker = resolve;
    });
    const h = render({
      sessionId: undefined,
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('idle');

    const disconnecting = h.get().disconnect();
    await h.flush();
    // The picker keeps the connect in flight when every arbitration
    // attempt has declined, so the reconcile parks on its finally.
    // 日本語
    // すべての調停試行が断られた時点で、ピッカーが connect を実行中に保つので、
    // reconcile はその finally で待機する。
    const connecting = h.get().connect();
    await h.flush();
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await h.flush();
    }
    await act(async () => {
      await disconnecting;
    });
    // The pick lands but the save fails soft: the connect still commits
    // needs-session for its own grant, and the reconcile must not flatten
    // it to the pre-click idle.
    // 日本語
    // 選択は届くが保存はソフト失敗: それでも connect は自分の付与について needs-session を
    // コミットし、reconcile はそれをクリック前の idle に潰してはならない。
    resolvePicker(fakeHandle('new_dir', { query: 'granted' }));
    await act(async () => {
      await connecting;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(h.get().status).toEqual({
      phase: 'needs-session',
      blocker: null,
      rootName: 'new_dir',
    });
    h.unmount();
  });

  // 【補足】ピッカーがポリシーで失敗（SecurityError）した connect の失敗状態の書き込みも、
  // reconcile が上書きしないこと。
  it("keeps the connect's picker-failure write when a declined revoke's reconcile runs from its finally", async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 10 };
    const delayResolvers: Array<() => void> = [];
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: undefined,
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => {
        throw new DOMException('Blocked by policy', 'SecurityError');
      }),
      store,
      locks,
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnecting = h.get().disconnect();
    await h.flush();
    // The permission re-query keeps the connect in flight when every
    // arbitration attempt has declined, so the reconcile parks on its
    // finally.
    // 日本語
    // すべての調停試行が断られた時点で、許可の再問い合わせが connect を実行中に保つので、
    // reconcile はその finally で待機する。
    let releaseQuery!: (state: PermissionState) => void;
    const queryGate = new Promise<PermissionState>((resolve) => {
      releaseQuery = resolve;
    });
    vi.mocked(handle.queryPermission).mockImplementation(() => queryGate);
    const connecting = h.get().connect();
    await h.flush();
    await h.flush();
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await h.flush();
    }
    await act(async () => {
      await disconnecting;
    });
    // The denied re-query falls through to the picker, which fails: the
    // connect commits the failure itself, and the reconcile must not
    // restore the pre-click idle over it.
    // 日本語
    // 再問い合わせが denied なのでピッカーへ進み、ピッカーが失敗する: connect は自分で
    // 失敗をコミットし、reconcile はその上にクリック前の idle を戻してはならない。
    releaseQuery('denied');
    await act(async () => {
      await connecting;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(h.get().status).toMatchObject({
      phase: 'failed',
      blocker: null,
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】connect 中にピッカー API 自体が消えて 'unavailable'（unsupported-browser）と
  // 再判定された場合も、その書き込みを reconcile が上書きしないこと。
  it("keeps the connect's picker-unavailable write when a declined revoke's reconcile runs from its finally", async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 10 };
    const delayResolvers: Array<() => void> = [];
    const locks: LockManagerLike = settlingLocks(lock);
    const win = secureWindow(async () => handle);
    const h = render({
      sessionId: undefined,
      baseUrl: 'https://daemon.example/',
      win,
      store,
      locks,
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnecting = h.get().disconnect();
    await h.flush();
    // The picker vanishes after the mount's probe: the connect's own
    // re-detection reports unavailable. The re-query keeps the connect in
    // flight when every arbitration attempt has declined, so the
    // reconcile parks on its finally.
    // 日本語
    // マウント時の判定後にピッカーが消える: connect 自身の再判定が unavailable を報告する。
    // すべての調停試行が断られた時点で再問い合わせが connect を実行中に保つので、
    // reconcile はその finally で待機する。
    win.showDirectoryPicker = undefined;
    let releaseQuery!: (state: PermissionState) => void;
    const queryGate = new Promise<PermissionState>((resolve) => {
      releaseQuery = resolve;
    });
    vi.mocked(handle.queryPermission).mockImplementation(() => queryGate);
    const connecting = h.get().connect();
    await h.flush();
    await h.flush();
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await h.flush();
    }
    await act(async () => {
      await disconnecting;
    });
    releaseQuery('denied');
    await act(async () => {
      await connecting;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'unsupported-browser',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】切断後の connect が保存せずに抜けた（ピッカーをキャンセル）場合は、
  // 先送りされていた取り消しが connect の finally で実行され、記録が消える（clears=1）こと。
  it('revokes when a post-disconnect connect leaves without saving', async () => {
    // Empty store: a connect with nothing stored falls through to the
    // native picker, the only connect path that can leave without saving.
    // 日本語
    // ストアは空: 何も保存されていない connect はネイティブのピッカーへ進む。
    // これは保存せずに抜けうる唯一の connect 経路。
    const store = fakeStore();
    const lock = { held: false, settling: 0 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let rejectPicker!: (reason: unknown) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>(
      (_resolve, reject) => {
        rejectPicker = reject;
      },
    );
    const locks: LockManagerLike = settlingLocks(lock);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () => delayGate,
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(0);

    // B restores nothing (empty store) and owns nothing: its disconnect is
    // the arbitration path, and its connect parks in the picker.
    // 日本語
    // B は何も復元せず（ストアが空）何も所有しない: B の切断は調停経路で、
    // B の connect はピッカーで待機する。
    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('idle');

    lock.settling = 1;
    hA.unmount();
    await hB.flush();
    const disconnecting = act(async () => {
      await hB.get().disconnect();
    });
    await hB.flush();
    // The connect parks in the picker while the arbitration waits in its
    // inter-attempt delay; the veto defers the revoke to the connect's
    // finally, and a cancelled picker saves nothing, so it must run there.
    // 日本語
    // 調停が試行間の待機にいる間、connect はピッカーで待機する。拒否権（veto）により
    // 取り消しは connect の finally に先送りされ、キャンセルされたピッカーは何も保存しないので、
    // 取り消しはそこで実行されなければならない。
    const connecting = act(async () => {
      await hB.get().connect();
    });
    await hB.flush();
    releaseDelay();
    await hB.flush();
    // Attempt 1 granted while the connect was in flight, so the revoke must
    // be deferred, not run: nothing may have cleared at this point.
    // 日本語
    // connect の実行中に試行 1 が許可されたので、取り消しは実行ではなく先送りされなければならない:
    // この時点では何も消えていてはならない。
    expect(store.clears).toBe(0);
    rejectPicker(new DOMException('user cancelled', 'AbortError'));
    await connecting;
    await disconnecting;
    await hB.flush();
    expect(store.clears).toBe(1);
    hB.unmount();
  });

  // 【補足】先送りされた「完全な取り消し」が再調停で辞退された場合でも、connect が自分で
  // 書いた失敗状態（SecurityError）を reconcile が上書きしないこと。
  it("keeps the connect's failure write when a deferred full revoke declines", async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 1 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let rejectPicker!: (reason: unknown) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>(
      (_resolve, reject) => {
        rejectPicker = reject;
      },
    );
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () => delayGate,
    });
    await h.flush();
    await h.flush();
    // needs-gesture: the stored grant is denied, so the panel names it; no
    // run was ever owned, so the disconnect arbitrates.
    // 日本語
    // needs-gesture: 保存済みの付与は denied なのでパネルはその名前を表示する。
    // 実行を所有したことは一度も無いので、切断は調停を経由する。
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnectPromise = h.get().disconnect();
    await h.flush();
    // Attempt 0 declined on the settling release; the user connects inside
    // the inter-attempt delay and the denied grant falls through to the
    // picker, so attempt 1 defers the FULL revoke to the connect's finally.
    // Neither promise is wrapped in act: their open scopes would hold back
    // this mount's own status commits.
    // 日本語
    // 試行 0 は settling 中の解放で断られる。ユーザーは試行間の待機中に接続し、denied の付与は
    // ピッカーへ進むので、試行 1 は「完全な」取り消しを connect の finally へ先送りする。
    // どちらの Promise も act で包まない: act のスコープが開いたままだと、
    // このマウント自身の状態コミットが保留されてしまう。
    const connectPromise = h.get().connect();
    await h.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    // A peer takes the owner lock before the deferred re-arbitration, so it
    // declines — and the picker rejects non-AbortError, a status the
    // connect committed itself. The reconcile must not restore the
    // pre-click panel over it.
    // 日本語
    // 先送りされた再調停の前に他者（peer）がオーナーロックを取るので、再調停は辞退される
    // —— そしてピッカーは AbortError 以外で拒否し、connect はその状態を自分でコミットする。
    // reconcile はその上にクリック前のパネルを戻してはならない。
    lock.settling = 10;
    rejectPicker(new DOMException('Blocked by policy', 'SecurityError'));
    await act(async () => {
      await connectPromise;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(h.get().status).toMatchObject({
      phase: 'failed',
      blocker: null,
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】取り消しが先送りされている間に、別タブがロックを取り同じ記録で接続した場合、
  // 先送りされた取り消しは再調停してそのロックに気づき、記録を消さないこと。
  it('does not clear a grant a peer took over while the revoke was deferred', async () => {
    const perms = { query: 'denied' as PermissionState };
    const handle = fakeHandle('ai_coding', perms);
    const store = fakeStore(handle);
    const lock = { held: false, settling: 0 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let rejectPicker!: (reason: unknown) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>(
      (_resolve, reject) => {
        rejectPicker = reject;
      },
    );
    const locks: LockManagerLike = settlingLocks(lock);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () => delayGate,
    };
    // B restores the denied grant into needs-gesture; it owns nothing, so
    // its disconnect arbitrates.
    // 日本語
    // B は denied の付与を復元して needs-gesture になる。B は何も所有しないので、
    // B の切断は調停を経由する。
    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('needs-gesture');

    lock.settling = 1;
    const disconnectPromise = hB.get().disconnect();
    await hB.flush();
    // Attempt 0 declined on the settling release; the user connects inside
    // the inter-attempt delay and the connect parks in the picker, so
    // attempt 1 defers the revoke — and the arbitration releases the lock
    // with the decision still open. The connect is not wrapped in act: its
    // open scope would hold back the peer mount's effects below.
    // 日本語
    // 試行 0 は settling 中の解放で断られる。ユーザーは試行間の待機中に接続し、connect は
    // ピッカーで待機するので、試行 1 は取り消しを先送りする —— そして調停は、決定を保留したまま
    // ロックを解放する。この connect は act で包まない: act のスコープが開いたままだと、
    // 下の他マウントの effect が保留されてしまう。
    const connectPromise = hB.get().connect();
    await hB.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    // A peer mount restores the same record, takes the freed lock and runs
    // a live bridge on it.
    // 日本語: 他のマウントが同じ記録を復元し、解放されたロックを取って、その記録で生きたブリッジを動かす。
    perms.query = 'granted';
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);
    // The picker is cancelled: the deferred revoke must re-arbitrate, see
    // the peer's lock, and keep the record the peer's bridge depends on.
    // 日本語
    // ピッカーがキャンセルされる: 先送りされた取り消しは再調停し、他者のロックに気づき、
    // 他者のブリッジが依存している記録を残さなければならない。
    rejectPicker(new DOMException('user cancelled', 'AbortError'));
    await act(async () => {
      await connectPromise;
    });
    await hB.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    hA.unmount();
    hB.unmount();
  });

  // 【補足】取り消しの先送り中に、別タブが記録を「別のフォルダ」で上書きした場合、
  // その他人の記録を消さず、このマウントもその名前を表示しない（idle）こと。
  it('does not clear a record a peer renamed while the revoke was deferred', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 1 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let rejectPicker!: (reason: unknown) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>(
      (_resolve, reject) => {
        rejectPicker = reject;
      },
    );
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-B',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () => delayGate,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnectPromise = h.get().disconnect();
    await h.flush();
    // Attempt 0 declined on the settling release; the user connects inside
    // the inter-attempt delay and the connect parks in the picker, so
    // attempt 1 defers the revoke to the connect's finally.
    // 日本語
    // 試行 0 は settling 中の解放で断られる。ユーザーは試行間の待機中に接続し、connect は
    // ピッカーで待機するので、試行 1 は取り消しを connect の finally へ先送りする。
    const connectPromise = h.get().connect();
    await h.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    // A peer takes the freed slot over with a DIFFERENT directory before the
    // deferred revoke re-asks: the delete must aim at the grant the user
    // revoked, not at whatever the single origin-global slot now holds.
    // 日本語
    // 先送りされた取り消しが再確認する前に、他者が空いた枠を「別の」フォルダで引き継ぐ:
    // 削除はユーザーが取り消した付与を狙わなければならず、オリジン全体で 1 つしかない枠に
    // 今入っているものを狙ってはならない。
    const other = fakeHandle('peer_dir', { query: 'granted' });
    await store.save(other);
    rejectPicker(new DOMException('user cancelled', 'AbortError'));
    await act(async () => {
      await connectPromise;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(other);
    // The surviving record is a peer's: this mount must stop naming it, or
    // the panel offers a Disconnect that provably never clears anything.
    // 日本語
    // 残った記録は他者のもの: このマウントはその名前の表示をやめなければならない。
    // さもないと、パネルが「決して何も消せないことが確定している」Disconnect を表示してしまう。
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });
    h.unmount();
  });

  // 【補足】先送り無しの直接の取り消しでも、記録が他者のフォルダに置き換わっていたら消さず、
  // その「他者の記録（foreign）」という事実をラッチして次のクリックでも消さないこと。
  // ただしこのマウントが自分で connect して保存した記録なら、次の切断で取り消せること。
  it('does not name a record a peer renamed before a direct revoke', async () => {
    // No deferral at all: the panel names the stored grant from the
    // click-time snapshot, but the origin-global slot now holds a peer's
    // different directory, so the revoke refuses it outright.
    // 日本語
    // 先送りは一切無い: パネルはクリック時点のスナップショットから保存済みの付与の名前を
    // 表示するが、オリジン全体で 1 つの枠には今は他者の別フォルダが入っているので、
    // 取り消しはそれをはっきり拒否する。
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: null,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const other = fakeHandle('peer_dir', { query: 'granted' });
    await store.save(other);
    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(other);
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });

    // The foreign fact survives into the next click: with no name of its
    // own left, the guard would otherwise fall through and blind-clear the
    // peer's directory.
    // 日本語
    // 「他者のもの」という事実は次のクリックまで残る: 自分の名前がもう無いので、
    // そうしないとガードを素通りして他者のフォルダを無条件に消してしまう。
    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(other);

    // An explicit connect persists this mount's own grant: the latch must
    // not veto revoking THAT record.
    // 日本語
    // 明示的な connect はこのマウント自身の付与を保存する: ラッチは
    // 「その」記録の取り消しを拒否してはならない。
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】connect がバインド前に（切断により）無効化された場合は、「他者の記録」ラッチを
  // 解除しないこと。save()/load() をゲートで止めて順序を制御している。
  it('keeps the foreign latch when a connect is invalidated before it binds', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: null,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    // A peer renames the origin-global record; the direct revoke refuses it
    // and latches the record as foreign.
    // 日本語
    // 他者がオリジン全体の記録を書き換える。直接の取り消しはそれを拒否し、
    // その記録を「他者のもの（foreign）」としてラッチする。
    const other = fakeHandle('peer_dir', {
      query: 'prompt',
      request: 'granted',
    });
    await store.save(other);
    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });

    // Gate the store: the reconnect parks inside save(), and the next
    // disconnect's revoke parks inside load() behind it.
    // 日本語
    // ストアにゲートを掛ける: 再接続は save() の中で待機し、次の切断の取り消しは
    // その後ろで load() の中で待機する。
    let releaseSave!: (ok: boolean) => void;
    const saveGate = new Promise<boolean>((resolve) => {
      releaseSave = resolve;
    });
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    let gateLoads = false;
    const realLoad = store.load;
    store.load = async () => {
      if (gateLoads) await loadGate;
      return realLoad();
    };
    store.save = async () => saveGate;

    // The connect is not wrapped in act: its open scope would hold back
    // this mount's own status commits while it stays parked.
    // 日本語
    // この connect は act で包まない: act のスコープが開いたままだと、待機中の間
    // このマウント自身の状態コミットが保留されてしまう。
    const connecting = h.get().connect();
    await h.flush();
    await h.flush();
    gateLoads = true;
    const disconnecting = h.get().disconnect();
    await h.flush();
    // The save resolves after the disconnect invalidated the connect: the
    // connect goes stale and binds nothing, so it must not clear the latch
    // the revoke is about to read.
    // 日本語
    // 切断が connect を無効化した後に save が完了する: connect は古く（stale）なり
    // 何もバインドしないので、取り消しがこれから読むラッチを解除してはならない。
    releaseSave(true);
    await h.flush();
    releaseLoad();
    await act(async () => {
      await connecting;
      await disconnecting;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(other);
    h.unmount();
  });

  // 【補足】ブロッカーが付いている間も、他者の記録の名前を表示しないこと
  // （ブロッカーの付け外しで restore() が再実行されても名前が戻らないこと）。
  it('does not name a foreign record while a blocker is live', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const common = {
      sessionId: 'session-1' as string | undefined,
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: null,
    };
    const h = render({ ...common, withheldBlocker: 'workspace-ineligible' });
    await h.flush();
    await h.flush();
    // The withheld entry names the stored grant so the panel's Disconnect —
    // the only revoke path — stays reachable over it.
    // 日本語
    // 保留されたエントリは保存済みの付与の名前を表示するので、パネルの Disconnect
    // —— 唯一の取り消し手段 —— はその上からでも到達できるままになる。
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });

    // A peer renames the origin-global record: the revoke refuses it, and
    // no arm may keep naming a record this mount can never clear.
    // 日本語
    // 他者がオリジン全体の記録を書き換える: 取り消しはそれを拒否し、どの分岐も、
    // このマウントが決して消せない記録の名前を表示し続けてはならない。
    const other = fakeHandle('peer_dir', { query: 'granted' });
    await store.save(other);
    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(other);
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
    });

    // A blocker flip re-runs restore(): the foreign name must not return.
    // 日本語: ブロッカーの付け外しで restore() が再実行される: 他者の名前が戻ってきてはならない。
    h.rerender({ ...common, withheldBlocker: undefined });
    await h.flush();
    await h.flush();
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });
    h.rerender({ ...common, withheldBlocker: 'workspace-ineligible' });
    await h.flush();
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
    });
    expect(h.sockets).toHaveLength(0);
    h.unmount();
  });

  // 【補足】ラッチ後の connect がピッカーで本当のエラーにより失敗した場合も、
  // 失敗状態に他者の記録の名前（rootName）を含めないこと。
  it('does not name a foreign record when a connect fails after the latch', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    let rejectPicker!: (reason: unknown) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>(
      (_resolve, reject) => {
        rejectPicker = reject;
      },
    );
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks: null,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const other = fakeHandle('peer_dir', { query: 'denied' });
    await store.save(other);
    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(0);

    // The picker fails with a real error: the failure write must not name
    // the foreign record either.
    // 日本語: ピッカーが本当のエラーで失敗する: 失敗状態の書き込みでも、他者の記録の名前を表示してはならない。
    const connecting = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    rejectPicker(new Error('picker broke'));
    await connecting;
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'failed',
      blocker: null,
      message: 'picker broke',
    });
    h.unmount();
  });

  // 【補足】ラッチが立った後でも、このマウントが再バインド（再接続）した記録なら、
  // 名前が一致する取り消しとして消せること。
  it('revokes the record this mount re-bound after the latch was set', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: null,
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);

    // A peer renames the origin-global record; the direct revoke refuses it
    // and latches the record as foreign.
    // 日本語
    // 他者がオリジン全体の記録を書き換える。直接の取り消しはそれを拒否し、
    // その記録を「他者のもの」としてラッチする。
    const other = fakeHandle('peer_dir', { query: 'granted' });
    await store.save(other);
    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });

    // The user reconnects: the re-save fails soft, but the connect still
    // binds the record's own handle — this mount now owns and serves that
    // grant, so the latch must not veto its name-matching release.
    // 日本語
    // ユーザーが再接続する: 再保存はソフト失敗するが、connect はそれでも記録自身のハンドルを
    // バインドする —— このマウントがその付与を所有・提供しているので、ラッチは
    // 名前が一致する解放を拒否してはならない。
    store.save = async () => false;
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(2);
    expect(h.get().status).toMatchObject({
      phase: 'connecting',
      rootName: 'peer_dir',
    });

    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】先送りされた取り消しで store.clear() がソフト失敗（false）した場合、記録は残るので
  // パネルは名前を表示し続け、Disconnect ボタンを再び押せる状態を保つこと。
  it('names the surviving grant when a deferred revoke fails soft', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    let clearCalls = 0;
    store.clear = async () => {
      clearCalls += 1;
      return false;
    };
    const lock = { held: false, settling: 1 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let rejectPicker!: (reason: unknown) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>(
      (_resolve, reject) => {
        rejectPicker = reject;
      },
    );
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () => delayGate,
    });
    await h.flush();
    await h.flush();
    // needs-gesture: the stored grant is denied, so the panel names it and
    // offers Disconnect; no run was ever owned, so the revoke arbitrates.
    // 日本語
    // needs-gesture: 保存済みの付与は denied なので、パネルはその名前を表示し Disconnect を出す。
    // 実行を所有したことは一度も無いので、取り消しは調停を経由する。
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnectPromise = h.get().disconnect();
    await h.flush();
    // Attempt 0 declined on the settling release; the user connects inside
    // the inter-attempt delay, so attempt 1 defers the revoke to the
    // connect's finally.
    // 日本語
    // 試行 0 は settling 中の解放で断られる。ユーザーは試行間の待機中に接続するので、
    // 試行 1 は取り消しを connect の finally へ先送りする。
    const connecting = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    rejectPicker(new DOMException('user cancelled', 'AbortError'));
    await connecting;
    await h.flush();
    // The deferred revoke reached the store but the delete failed soft: the
    // record survives, so the panel must keep naming it — otherwise
    // Disconnect (the only store.clear() caller) never renders again.
    // 日本語
    // 先送りされた取り消しはストアに到達したが、削除がソフト失敗した: 記録は残るので、
    // パネルはその名前を表示し続けなければならない —— さもないと Disconnect
    // （store.clear() を呼ぶ唯一の箇所）が二度と表示されなくなる。
    expect(clearCalls).toBe(1);
    expect(await store.load()).toBe(handle);
    expect(h.get().status).toEqual({
      phase: 'idle',
      blocker: null,
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】再要求の裏で先送りされた取り消しが記録を消した場合は、もう存在しない記録の
  // 名前を表示しない（rootName なしの idle）こと。
  it('drops the name when a deferred revoke clears behind a re-ask', async () => {
    const handle = fakeHandle('ai_coding', {
      query: 'prompt',
      request: 'prompt',
    });
    let releaseRequest!: (state: PermissionState) => void;
    const requestGate = new Promise<PermissionState>((resolve) => {
      releaseRequest = resolve;
    });
    vi.mocked(handle.requestPermission).mockImplementation(() => requestGate);
    const store = fakeStore(handle);
    const lock = { held: false, settling: 1 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () => delayGate,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnectPromise = h.get().disconnect();
    await h.flush();
    // Attempt 0 declined on the settling release; the user reconnects
    // inside the window and the permission re-ask keeps the connect in
    // flight when attempt 1 lands, so the revoke defers.
    // 日本語
    // 試行 0 は settling 中の解放で断られる。ユーザーは隙間で再接続し、試行 1 が来た時点で
    // 許可の再要求が connect を実行中に保つので、取り消しは先送りされる。
    const connecting = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    // The re-ask came back still prompt: the connect re-arms needs-gesture
    // (naming the grant), and its finally runs the deferred revoke — which
    // clears, so the panel must stop naming a record that no longer exists.
    // 日本語
    // 再要求は prompt のまま返る: connect は needs-gesture を再設定し（付与の名前付き）、
    // その finally が先送りされた取り消しを実行する —— 取り消しは記録を消すので、
    // パネルはもう存在しない記録の名前の表示をやめなければならない。
    releaseRequest('prompt');
    await connecting;
    await h.flush();
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });
    h.unmount();
  });

  // 【補足】先送り中の connect が保存を「試みただけ」（ソフト失敗）なら、保存済みフラグを
  // 立てず、先送りされた取り消しが元の記録を消すこと。
  it('revokes when the deferred connect only attempted to save', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    // The save fails soft and writes nothing (the store's own contract):
    // the record still holds the ORIGINAL directory, so the connect must
    // not stamp the saved flag that vetoes the pending revoke.
    // 日本語
    // 保存はソフト失敗して何も書かない（ストア自身の契約）: 記録はまだ「元の」フォルダを
    // 保持しているので、connect は保留中の取り消しを拒否する「保存済み」フラグを立ててはならない。
    store.save = async () => false;
    const lock = { held: false, settling: 1 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let resolvePicker!: (value: FileSystemDirectoryHandle) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>((resolve) => {
      resolvePicker = resolve;
    });
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: undefined,
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () => delayGate,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnectPromise = h.get().disconnect();
    await h.flush();
    // Attempt 0 declined on the settling release; the user connects inside
    // the window, the denied stored grant falls through to the picker, and
    // attempt 1 defers the revoke.
    // 日本語
    // 試行 0 は settling 中の解放で断られる。ユーザーは隙間で接続し、denied の保存済み付与は
    // ピッカーへ進み、試行 1 は取り消しを先送りする。
    const connecting = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    resolvePicker(fakeHandle('new_dir', { query: 'granted' }));
    await connecting;
    await h.flush();
    // The soft-failed save left the original record in place, and the
    // deferred revoke reaches it.
    // 日本語: ソフト失敗した保存により元の記録はそのまま残り、先送りされた取り消しがそれに到達する。
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】再保存はソフト失敗しても、保存済みハンドル経由でブリッジをバインドした場合は、
  // その記録はこの connect 自身の付与なので、先送りされた取り消しで消さないこと。
  it('keeps the record when the deferred reconnect re-saved nothing but bound a bridge', async () => {
    const perms = { query: 'denied' as PermissionState };
    const handle = fakeHandle('ai_coding', perms);
    const store = fakeStore(handle);
    // The re-save fails soft and writes nothing (the store's own contract),
    // so connectSavedRef stays false — but the stored-handle arm still binds
    // a bridge to the record's own handle, and the deferred revoke must not
    // delete that record out from under the live bridge.
    // 日本語
    // 再保存はソフト失敗して何も書かない（ストア自身の契約）。そのため connectSavedRef は
    // false のまま —— だが保存済みハンドルの分岐は記録自身のハンドルにブリッジをバインドするので、
    // 先送りされた取り消しは、生きたブリッジの足元からその記録を消してはならない。
    store.save = async () => false;
    const lock = { held: false, settling: 1 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () => delayGate,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnectPromise = h.get().disconnect();
    await h.flush();
    // Attempt 0 declined on the settling release; the user reconnects
    // inside the window and the permission re-query keeps the connect in
    // flight when attempt 1 lands, so the revoke defers.
    // 日本語
    // 試行 0 は settling 中の解放で断られる。ユーザーは隙間で再接続し、試行 1 が来た時点で
    // 許可の再問い合わせが connect を実行中に保つので、取り消しは先送りされる。
    let releaseQuery!: (state: PermissionState) => void;
    const queryGate = new Promise<PermissionState>((resolve) => {
      releaseQuery = resolve;
    });
    vi.mocked(handle.queryPermission).mockImplementation(() => queryGate);
    const connecting = h.get().connect();
    await h.flush();
    await h.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    // The re-query answers granted: the reconnect binds a live bridge to
    // the record's own handle, so the record is this connect's own grant
    // and the deferred revoke must leave it standing.
    // 日本語
    // 再問い合わせは granted を返す: 再接続は記録自身のハンドルに生きたブリッジをバインドするので、
    // 記録はこの connect 自身の付与であり、先送りされた取り消しはそれを残さなければならない。
    releaseQuery('granted');
    await act(async () => {
      await connecting;
    });
    await h.flush();
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(h.sockets).toHaveLength(1);
    expect(h.get().status).toEqual({
      phase: 'connecting',
      blocker: null,
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】ピッカーで選んだ新フォルダで（保存失敗のまま）ブリッジを起動した場合、
  // 先送りされた取り消しは自分自身のロックで辞退されず、元の記録を消すこと。
  it('revokes when the deferred connect bound a live bridge in this mount', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    // The save fails soft and writes nothing (the store's own contract), so
    // the record is not the connect's own grant — but with a session live
    // the connect still starts a bridge, and the deferred revoke must not
    // be declined by this mount's OWN lock.
    // 日本語
    // 保存はソフト失敗して何も書かない（ストア自身の契約）ので、記録は connect 自身の付与ではない
    // —— だがセッションがあるので connect はそれでもブリッジを開始し、先送りされた取り消しは
    // このマウント「自身」のロックによって辞退されてはならない。
    store.save = async () => false;
    const lock = { held: false, settling: 1 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let resolvePicker!: (value: FileSystemDirectoryHandle) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>((resolve) => {
      resolvePicker = resolve;
    });
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () => delayGate,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnectPromise = h.get().disconnect();
    await h.flush();
    const connecting = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    // The deferred revoke is reached from the connect's finally, after the
    // soft-failed save left the original record in place.
    // 日本語
    // 先送りされた取り消しは connect の finally から到達する。ソフト失敗した保存により
    // 元の記録はその時点でもそのまま残っている。
    resolvePicker(fakeHandle('new_dir', { query: 'granted' }));
    await connecting;
    await h.flush();
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】上と同じ状況で、取り消し（clear）は成立するが、状態の分岐はブリッジ自身が書いた
  // 'connecting' をクリック前のパネルで上書きしないこと。
  it('keeps the live bridge status when a deferred revoke settles behind a soft-failed save', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    store.save = async () => false;
    const lock = { held: false, settling: 1 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let resolvePicker!: (value: FileSystemDirectoryHandle) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>((resolve) => {
      resolvePicker = resolve;
    });
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
      locks,
      delay: () => delayGate,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    const disconnectPromise = h.get().disconnect();
    await h.flush();
    const connecting = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    releaseDelay();
    await act(async () => {
      await disconnectPromise;
    });
    resolvePicker(fakeHandle('new_dir', { query: 'granted' }));
    await connecting;
    await h.flush();
    // The connect bound a handle and a live bridge despite the soft-failed
    // save: the deferred revoke's clear stands, but its status branch must
    // not overwrite the bridge's own write with the pre-click panel.
    // 日本語
    // 保存はソフト失敗したが、connect はハンドルと生きたブリッジをバインドした:
    // 先送りされた取り消しの clear は有効だが、その状態分岐はブリッジ自身の書き込みを
    // クリック前のパネルで上書きしてはならない。
    expect(h.sockets).toHaveLength(1);
    expect(h.get().status).toEqual({
      phase: 'connecting',
      blocker: null,
      rootName: 'new_dir',
    });
    h.unmount();
  });

  // 【補足】調停のバックオフ待機中に画面（View）がアンマウントされても、ユーザーが求めた
  // 取り消しはキャンセルせず最後まで実行すること（キャンセルできるのはより新しい切断だけ）。
  it('still revokes when the view unmounts inside the arbitration backoff', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 0 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    const locks: LockManagerLike = settlingLocks(lock);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () => delayGate,
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // No session: B restores the grant but never owns the lock.
    // 日本語: セッション無し: B は付与を復元するが、ロックを所有することはない。
    const hB = render({ ...common, sessionId: undefined });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('needs-session');

    // A goes away with its release still settling: attempt 0 declines and
    // the arbitration parks in the inter-attempt delay.
    // 日本語
    // A が去るが、その解放はまだ settling 中: 試行 0 は断られ、
    // 調停は試行間の待機に入る。
    lock.settling = 1;
    hA.unmount();
    await hB.flush();
    const disconnecting = act(async () => {
      await hB.get().disconnect();
    });
    await hB.flush();
    // The view unmounts inside the backoff. Losing the UI must not cancel
    // the revoke the user asked for — only a newer disconnect may.
    // 日本語
    // バックオフ中に View がアンマウントされる。UI が失われても、ユーザーが求めた取り消しを
    // キャンセルしてはならない —— キャンセルできるのはより新しい切断だけ。
    hB.unmount();
    releaseDelay();
    await disconnecting;
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
  });

  // 【補足】所有者が生きていて調停の全試行が断られた場合、楽観的に書いた終端状態を残さず、
  // クリック前の 'held-elsewhere' を復元すること（2 回目のクリックでも同じ）。
  it('restores the panel state when every arbitration attempt is declined', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: exclusiveLocks(),
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('held-elsewhere');

    // The owner stays alive: all three attempts decline, nothing is revoked,
    // and the optimistic terminal status must not stand - the record and
    // B's parked bridge are both still there.
    // 日本語
    // 所有者は生きたまま: 3 回の試行はすべて断られ、何も取り消されない。楽観的に書いた
    // 終端状態をそのまま残してはならない —— 記録も B の待機中ブリッジもまだ存在している。
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(hB.get().status).toEqual({
      phase: 'held-elsewhere',
      blocker: null,
      rootName: 'ai_coding',
    });

    // A second declined click must restore the same state: the parked
    // bridge settled start() terminally and stopBridge() dropped the ref,
    // so the pre-click phase now lives only in the rendered status.
    // 日本語
    // 2 回目の辞退されたクリックも同じ状態を復元しなければならない: 待機していたブリッジは
    // start() を終端的に決着させ、stopBridge() が参照を捨てたので、クリック前のフェーズは
    // 今や描画済みの status の中にしか残っていない。
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(hB.get().status).toEqual({
      phase: 'held-elsewhere',
      blocker: null,
      rootName: 'ai_coding',
    });
    hA.unmount();
    hB.unmount();
  });

  // 【補足】ロックは取得できたのに削除がソフト失敗した場合は、他タブが所有していると
  // 誤報せず、名前付きの 'idle' を報告すること。
  it('reports idle, not held-elsewhere, when a granted revoke fails soft', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    let clearCalls = 0;
    store.clear = async () => {
      clearCalls += 1;
      return false;
    };
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: exclusiveLocks(),
      delay: async () => {},
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('held-elsewhere');

    // The first click is genuinely declined: the parked restore is pinned.
    // 日本語: 最初のクリックは本当に辞退される: 待機中の復元状態が固定される。
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(hB.get().status.phase).toBe('held-elsewhere');

    // The owner leaves, so the second click is GRANTED the lock, but the
    // delete itself fails soft: no peer holds anything, so the panel must
    // not claim another tab owns the directory.
    // 日本語
    // 所有者が去るので 2 回目のクリックはロックを「許可される」が、削除自体がソフト失敗する:
    // 他者は何も保持していないので、パネルは「別タブがフォルダを所有している」と主張してはならない。
    hA.unmount();
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(clearCalls).toBe(1);
    expect(await store.load()).toBe(handle);
    expect(hB.get().status).toEqual({
      phase: 'idle',
      blocker: null,
      rootName: 'ai_coding',
    });
    hB.unmount();
  });

  // 【補足】ブロッカー下で辞退された取り消しの reconcile は、接続可能な idle ではなく
  // 'unavailable'（withhold＝保留）状態を復元すること。
  it('keeps the withhold when a declined revoke runs under a blocker', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: async () => {},
    };
    // A trusted peer owns the lock with a live bridge.
    // 日本語: 信頼済みの他者（peer）が、生きたブリッジでロックを所有している。
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // B's workspace is withheld: restore names the stored grant so the
    // panel's Disconnect (the only revoke path) renders over it.
    // 日本語
    // B のワークスペースは保留されている: restore は保存済み付与の名前を表示するので、
    // パネルの Disconnect（唯一の取り消し手段）がその上に表示される。
    const hB = render({
      ...common,
      sessionId: 'session-B',
      withheldBlocker: 'workspace-ineligible',
    });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });

    // Every arbitration attempt declines on A's lock: nothing was revoked,
    // so the reconcile must restore the withhold, not a connectable idle.
    // 日本語
    // すべての調停試行が A のロックで断られる: 何も取り消されていないので、reconcile は
    // 接続可能な idle ではなく、保留状態を復元しなければならない。
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(hB.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    hA.unmount();
    hB.unmount();
  });

  // 【補足】辞退された取り消しが、ブロッカー解除の後に決着した場合、reconcile はクリック時の
  // ブロッカーではなく「現在の」ブロッカー（解除済み）を読んで idle を復元すること。
  it('reads the live blocker when a declined revoke settles after it cleared', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () => delayGate,
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    // B starts withheld: restore names the stored grant so Disconnect
    // renders, and its click arbitrates against A's lock.
    // 日本語
    // B は保留状態で始まる: restore は保存済み付与の名前を表示するので Disconnect が表示され、
    // そのクリックは A のロックに対して調停する。
    const hB = render({
      ...common,
      sessionId: 'session-B',
      withheldBlocker: 'workspace-resolving',
    });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-resolving',
      rootName: 'ai_coding',
    });

    const disconnecting = hB.get().disconnect();
    await hB.flush();
    // Attempt 0 declined on A's lock; while the arbitration waits in the
    // inter-attempt delay the capabilities snapshot lands and the withhold
    // clears.
    // 日本語
    // 試行 0 は A のロックで断られる。調停が試行間の待機にいる間に機能情報（capabilities）の
    // スナップショットが届き、保留が解除される。
    hB.rerender({ withheldBlocker: undefined });
    await hB.flush();
    releaseDelay();
    await act(async () => {
      await disconnecting;
    });
    await hB.flush();
    // Every attempt declined, so the record survives — but the reconcile
    // must read the LIVE blocker, not re-assert the one from click time.
    // 日本語
    // すべての試行が断られたので記録は残る —— だが reconcile は、クリック時のブロッカーを
    // 再主張するのではなく、「現在の」ブロッカーを読まなければならない。
    expect(store.clears).toBe(0);
    expect(hB.get().status).toEqual({
      phase: 'idle',
      blocker: null,
      rootName: 'ai_coding',
    });
    hA.unmount();
    hB.unmount();
  });

  // 【補足】2 回の Disconnect クリックが重なった場合、より新しいクリックが状態を決める
  // （古いクリックの reconcile が新しい方の結果を上書きしない）こと。
  it('lets the newer disconnect own the status when two clicks overlap', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const locks = exclusiveLocks();
    const delayResolvers: Array<() => void> = [];
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: () =>
        new Promise<void>((resolve) => {
          delayResolvers.push(resolve);
        }),
    };
    const hA = render({ ...common, sessionId: 'session-A' });
    await hA.flush();
    await hA.flush();
    expect(hA.sockets).toHaveLength(1);

    const hB = render({ ...common, sessionId: 'session-B' });
    await hB.flush();
    for (let i = 0; i < 8 && hB.get().status.phase !== 'held-elsewhere'; i++) {
      delayResolvers.shift()?.();
      await hB.flush();
    }
    expect(hB.get().status.phase).toBe('held-elsewhere');

    // Click #1 parks in the inter-attempt delay; a blocker flip in that
    // window is what re-renders Disconnect for click #2.
    // 日本語
    // クリック #1 は試行間の待機に入る。その隙間でブロッカーが切り替わることで、
    // クリック #2 のための Disconnect が再描画される。
    const first = hB.get().disconnect();
    await hB.flush();
    hB.rerender({ withheldBlocker: 'workspace-ineligible' });
    await hB.flush();
    // The peer releases and click #2 acquires the freed lock and clears.
    // 日本語: 他者がロックを解放し、クリック #2 が空いたロックを取得して記録を消す。
    hA.unmount();
    // Let the owner's lock-release finally settle, or click #2's attempt 0
    // declines on the stale held flag and parks next to click #1.
    // 日本語
    // 所有者のロック解放（finally）を落ち着かせる。そうしないとクリック #2 の試行 0 が
    // 古い held フラグで断られ、クリック #1 の隣で待機してしまう。
    await hB.flush();
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(store.clears).toBe(1);
    // Click #1's arbitration then settles, superseded: its captured restore
    // must not overwrite the newer disconnect's withhold.
    // 日本語
    // その後クリック #1 の調停が決着するが、それはもう置き換えられている: 保持していた
    // 復元状態で、より新しい切断の保留状態を上書きしてはならない。
    for (let i = 0; i < 8 && delayResolvers.length > 0; i++) {
      delayResolvers.shift()?.();
      await hB.flush();
    }
    await act(async () => {
      await first;
    });
    expect(hB.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
    });
    hB.unmount();
  });

  // 【補足】先送りされた取り消しが遅れて決着しても、その間に行われた新しい切断の状態
  // （'unavailable'）を上書きしないこと。
  it('lets the newer disconnect own the status when a deferred revoke settles late', async () => {
    const handle = fakeHandle('ai_coding', { query: 'prompt' });
    const store = fakeStore(handle);
    const lock = { held: false, settling: 0 };
    let releaseDelay!: () => void;
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let denyPermission!: (value: PermissionState) => void;
    const permissionGate = new Promise<PermissionState>((resolve) => {
      denyPermission = resolve;
    });
    vi.mocked(handle.requestPermission).mockImplementation(
      () => permissionGate,
    );
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks: settlingLocks(lock),
      delay: () => delayGate,
    };
    const hB = render({ ...common, sessionId: undefined });
    await hB.flush();
    await hB.flush();
    expect(hB.get().status.phase).toBe('needs-gesture');
    lock.settling = 1;
    const first = act(async () => {
      await hB.get().disconnect();
    });
    await hB.flush();
    const connecting = act(async () => {
      await hB.get().connect();
    });
    await hB.flush();
    // Attempt 1 grants while the connect is in flight: the revoke defers.
    // 日本語: connect の実行中に試行 1 が許可される: 取り消しは先送りされる。
    releaseDelay();
    await first;
    // A newer disconnect clears the record and writes the withheld status.
    // 日本語: より新しい切断が記録を消し、保留（withheld）状態を書く。
    hB.rerender({
      ...common,
      sessionId: undefined,
      withheldBlocker: 'workspace-ineligible',
    });
    await hB.flush();
    await act(async () => {
      await hB.get().disconnect();
    });
    expect(store.clears).toBe(1);
    // The stale deferred revoke settles after the newer disconnect's write
    // and must leave that status alone.
    // 日本語
    // 古い先送り取り消しは、新しい切断の書き込みより後で決着するが、
    // その状態には手を出してはならない。
    await act(async () => {
      denyPermission('denied');
      await connecting;
    });
    await hB.flush();
    expect(hB.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
    });
    hB.unmount();
  });

  // 【補足】削除自体（store.clear()）がソフト失敗したら、切断済みと報告せず、
  // 名前付きの idle に戻して再度取り消せるようにすること。
  it('reconciles the status when the delete itself fails soft', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    let clearCalls = 0;
    store.clear = async () => {
      clearCalls += 1;
      return false;
    };
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);

    await act(async () => {
      await h.get().disconnect();
    });
    // The record survived the failed delete: the panel must keep naming it
    // and offering the revoke, not report a disconnect that did not happen.
    // 日本語
    // 削除に失敗したので記録は残っている: パネルはその名前を表示し取り消し操作を出し続けなければ
    // ならず、実際には起きていない切断を報告してはならない。
    expect(clearCalls).toBe(1);
    expect(h.get().status).toMatchObject({
      phase: 'idle',
      blocker: null,
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】許可が denied でピッカーも失敗した場合、'failed' 状態でも保存済み付与の名前を
  // 表示し、取り消し操作を隠さないこと。
  it('names the stored grant when the picker fails under a denied permission', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => {
        throw new DOMException('Blocked by policy', 'SecurityError');
      }),
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({
      phase: 'needs-gesture',
      rootName: 'ai_coding',
    });

    await act(async () => {
      await h.get().connect();
    });
    // The failure write must not hide the revoke affordance over a record
    // the store still holds.
    // 日本語
    // 失敗状態の書き込みで、ストアがまだ保持している記録に対する取り消し操作を隠してはならない。
    expect(h.get().status).toMatchObject({
      phase: 'failed',
      rootName: 'ai_coding',
    });
    expect(await store.load()).toBe(handle);
    h.unmount();
  });

  // 【補足】ピッカー失敗分岐が名前を読み込んでいる（store.load() 待ち）間に切断が完了したら、
  // 後から決着する失敗分岐が切断の idle 書き込みを上書きしないこと。
  it("keeps the disconnect's idle write when the picker-failure name read settles behind it", async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    // Gate only the failure branch's name read: load 1 is restore's, load
    // 2 the connect's stored-handle read, load 3 the failure branch's.
    // 日本語
    // 失敗分岐の名前読み込みだけにゲートを掛ける: load 1 回目は restore のもの、
    // 2 回目は connect の保存済みハンドル読み込み、3 回目が失敗分岐のもの。
    const baseLoad = store.load;
    let loads = 0;
    store.load = async () => {
      loads += 1;
      if (loads === 3) await loadGate;
      return baseLoad();
    };
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => {
        throw new DOMException('Blocked by policy', 'SecurityError');
      }),
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({
      phase: 'needs-gesture',
      rootName: 'ai_coding',
    });

    const connecting = h.get().connect();
    await h.flush();
    await h.flush();
    // The picker failed and the connect parked on the gated name read; a
    // disconnect landing in that window completes and must own the panel.
    // 日本語
    // ピッカーが失敗し、connect はゲートされた名前読み込みで待機する。その隙間に来た切断は
    // 完了し、パネルの状態を決める権利を持たなければならない。
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    releaseLoad();
    await act(async () => {
      await connecting;
    });
    await h.flush();
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });
    h.unmount();
  });

  // 【補足】上と同じ状況を、ピッカー消失（unavailable）分岐で検証する。
  it("keeps the disconnect's idle write when the picker-unavailable name read settles behind it", async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    // Gate only the unavailable branch's name read: load 1 is restore's,
    // load 2 the connect's stored-handle read, load 3 the branch's.
    // 日本語
    // unavailable 分岐の名前読み込みだけにゲートを掛ける: load 1 回目は restore のもの、
    // 2 回目は connect の保存済みハンドル読み込み、3 回目がこの分岐のもの。
    const baseLoad = store.load;
    let loads = 0;
    store.load = async () => {
      loads += 1;
      if (loads === 3) await loadGate;
      return baseLoad();
    };
    const win = secureWindow(async () => handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win,
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({
      phase: 'needs-gesture',
      rootName: 'ai_coding',
    });

    // The picker vanishes after the mount's probe: the connect's own
    // re-detection reports unavailable and parks on the gated name read.
    // 日本語
    // マウント時の判定後にピッカーが消える: connect 自身の再判定が unavailable を報告し、
    // ゲートされた名前読み込みで待機する。
    win.showDirectoryPicker = undefined;
    const connecting = h.get().connect();
    await h.flush();
    await h.flush();
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    releaseLoad();
    await act(async () => {
      await connecting;
    });
    await h.flush();
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });
    h.unmount();
  });

  // 【補足】所有者側のタブが切断するとき、自分のロック解放が試行回数内に見えなくても、
  // 「自分が所有していた実行」のラッチにより調停を飛ばして記録を取り消せること。
  it('revokes on the owner side even when its release outlasts the budget', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    // The release never becomes visible inside the attempt budget: only the
    // owned run latch can keep this disconnect from arbitrating against the
    // tab's own still-settling lock.
    // 日本語
    // 解放は試行回数の範囲内では決して見えるようにならない: この切断が、タブ自身の
    // まだ解放中（settling）のロックに対して調停してしまうのを防げるのは、所有していた実行のラッチだけ。
    const lock = {
      held: false,
      settling: 0,
      settleGate: new Promise<void>(() => {}),
    };
    const locks: LockManagerLike = settlingLocks(lock);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
      delay: async () => {},
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);

    lock.settling = 10;
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】切断で解放したロックを別タブ B がすぐ取得した場合は、所有ラッチで調停を
  // 飛ばさず、B が使い始めた記録を消さないこと。
  it('arbitrates when a peer takes the lock the disconnect freed', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    // A's release stays invisible until gateA resolves; B parks in its
    // retry delay on gateB. Resolving both at once lets B acquire the freed
    // lock before A's release-visibility probe runs.
    // 日本語
    // A の解放は gateA が resolve されるまで見えない。B は gateB で再試行待機中。
    // 両方を同時に resolve すると、A の「解放が見えるか」の確認より前に B が空いたロックを取得する。
    let releaseGateA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseGateA = resolve;
    });
    let releaseGateB!: () => void;
    const gateB = new Promise<void>((resolve) => {
      releaseGateB = resolve;
    });
    const lock = { held: false, settling: 0, settleGate: gateA };
    const locks: LockManagerLike = settlingLocks(lock);
    const common = {
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
    };
    const a = render({ ...common, delay: async () => {} });
    await a.flush();
    await a.flush();
    expect(a.sockets).toHaveLength(1);
    const b = render({
      ...common,
      sessionId: 'session-2',
      delay: () => gateB,
    });
    await b.flush();
    expect(b.sockets).toHaveLength(0);

    const disconnecting = a.get().disconnect();
    releaseGateA();
    releaseGateB();
    await act(async () => {
      await disconnecting;
    });
    await a.flush();
    await b.flush();
    await b.flush();

    // B holds the freed lock and is starting its bridge on the record: the
    // owned latch must not skip arbitration and delete it out from under B.
    // 日本語
    // B が空いたロックを保持し、その記録でブリッジを起動中: 所有ラッチによって調停を飛ばし、
    // B の足元から記録を消してはならない。
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);
    expect(b.sockets).toHaveLength(1);

    await act(async () => {
      b.get().disconnect();
    });
    await b.flush();
    a.unmount();
    b.unmount();
  });

  // 【補足】切断によってすでに無効化された connect（許可要求で待機中）は、取り消しを拒否
  // できないこと。記録は消え、その connect は後で何も保存しない。
  it('revokes over a connect the disconnect already invalidated', async () => {
    const handle = fakeHandle('ai_coding', { query: 'prompt' });
    let releaseRequest!: (state: PermissionState) => void;
    const gate = new Promise<PermissionState>((resolve) => {
      releaseRequest = resolve;
    });
    vi.mocked(handle.requestPermission).mockImplementation(() => gate);
    const store = fakeStore(handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
    });
    await h.flush();
    // needs-gesture: both Reconnect and Disconnect render, and the Chrome
    // permission prompt does not block page input.
    // 日本語
    // needs-gesture: Reconnect と Disconnect の両方が表示され、
    // Chrome の許可プロンプトはページ入力をブロックしない。
    expect(h.get().status.phase).toBe('needs-gesture');

    // Reconnect parks inside requestPermission; Disconnect lands while up.
    // 日本語: Reconnect は requestPermission の中で待機し、表示中に Disconnect が押される。
    const parkedConnect = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    await act(async () => {
      await h.get().disconnect();
    });
    // The parked connect was invalidated by this disconnect and saves
    // nothing, so it must not veto the revoke.
    // 日本語
    // 待機中の connect はこの切断で無効化され何も保存しないので、取り消しを拒否してはならない。
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    releaseRequest('granted');
    await h.flush();
    // Balance the act scope the parked connect opened before the test ends,
    // or the next render inherits an acting React root.
    // 日本語
    // テスト終了前に、待機中の connect が開いた act のスコープを閉じる。
    // さもないと次の render が「act 中」の React ルートを引き継いでしまう。
    await parkedConnect;
    expect(store.saves).toHaveLength(0);
    h.unmount();
  });

  // 【補足】切断の後に開始した connect が書いた記録は、取り消しのガードで消されずに残ること。
  it('keeps the record a connect started after the disconnect writes', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore();
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
    });
    await h.flush();
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    // A connect at or after the disconnect's generation still writes the
    // record, and its save must survive the revoke guard.
    // 日本語
    // 切断の世代と同じかそれより後の connect はそれでも記録を書き、その保存は取り消しのガードを
    // 生き延びなければならない。
    expect(store.saves).toHaveLength(1);
    expect(await store.load()).toBe(handle);
    h.unmount();
  });

  // 【補足】ブロッカー下でセッションが変わっても、保存済み付与の名前を表示し続けること。
  it('keeps the stored grant named when the session changes under a blocker', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
    };
    const h = render({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'unsupported-daemon',
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.rootName).toBe('ai_coding');

    h.rerender({
      ...common,
      sessionId: 'session-2',
      withheldBlocker: 'unsupported-daemon',
    });
    await h.flush();
    await h.flush();
    // The rebind effect's blocker write must not drop the name, or the
    // panel loses its only revoke affordance over a stored grant.
    // 日本語
    // 再バインド effect のブロッカー書き込みで名前を落としてはならない。さもないとパネルは
    // 保存済み付与に対する唯一の取り消し操作を失う。
    expect(h.get().status).toMatchObject({
      phase: 'unavailable',
      blocker: 'unsupported-daemon',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】ピッカー表示中にブロッカーが付いた場合、選ばれたフォルダは保存されるが
  // ブリッジは開始せず、その名前を表示して取り消し可能にすること。
  it('names a grant made while a blocker flips in mid-picker', async () => {
    let release!: (value: FileSystemDirectoryHandle) => void;
    const gate = new Promise<FileSystemDirectoryHandle>((resolve) => {
      release = resolve;
    });
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore();
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => gate),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    // Not wrapped in act: an open async act scope would defer the rerender's
    // commit below until the connect settles, racing the capability update.
    // 日本語
    // act で包まない: 非同期 act のスコープが開いていると、下の rerender のコミットが
    // connect の決着まで遅延し、機能情報の更新と競合してしまう。
    const pending = h.get().connect();
    await h.flush();
    // Capabilities resolve the workspace ineligible while the picker is up.
    // 日本語: ピッカー表示中に、機能情報がワークスペースを ineligible（対象外）と判定する。
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-ineligible',
    });
    await act(async () => {
      release(handle);
      await pending;
    });
    await h.flush();
    // The pick persisted under the blocker; startBridge's blocker return
    // must name it so the revoke path stays reachable.
    // 日本語
    // 選択はブロッカー下で保存された。startBridge のブロッカーによる return は、
    // 取り消し経路に到達できるようその名前を表示しなければならない。
    expect(store.saves).toHaveLength(1);
    expect(h.get().status).toMatchObject({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    expect(h.sockets).toHaveLength(0);
    h.unmount();
  });

  // 【補足】保留ブロッカー（unsupported-daemon）下でも名前を表示し、Disconnect で記録を消せること。
  it('names the stored grant under a withheld blocker so revoke stays reachable', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      withheldBlocker: 'unsupported-daemon',
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({
      phase: 'unavailable',
      blocker: 'unsupported-daemon',
      rootName: 'ai_coding',
    });
    expect(h.sockets).toHaveLength(0);

    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(store.clears).toBe(1);
    h.unmount();
  });

  // 【補足】ブラウザ側の判定（cross-origin-frame）は withheldBlocker より優先されること。
  // ブラウザ判定のメッセージには「新しいタブで開く」という唯一の回復手段が載るため。
  it('lets the browser probe outrank a withheld reason', async () => {
    const top = {};
    Object.defineProperty(top, 'location', {
      get() {
        throw new DOMException('Blocked', 'SecurityError');
      },
    });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: {
        isSecureContext: true,
        showDirectoryPicker: () => Promise.resolve(fakeHandle('x')),
        self: {},
        top,
      },
      store: fakeStore(),
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    // The probe's copy carries the only recovery affordance (open in a new
    // tab); a transient withheld reason must not mask it on first paint.
    // 日本語
    // ブラウザ判定の文言には唯一の回復手段（新しいタブで開く）が載っている。
    // 一時的な保留理由が初回描画でそれを隠してはならない。
    expect(h.get().status.blocker).toBe('cross-origin-frame');
    h.unmount();
  });

  // 【補足】Web Locks の request 自体が例外を投げた場合（ポリシーによるブロック等）は 'failed' になること。
  it('reports start_failed when the lock request rejects outright', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
      locks: {
        request: async () => {
          throw new DOMException('blocked by policy', 'SecurityError');
        },
      },
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({ phase: 'failed' });
    h.unmount();
  });

  // 【補足】start() がソケットを開いた後で遅れて拒否（reject）された場合でも、
  // fail() の後始末でそのソケットを閉じること（ソケットのリーク防止）。
  it('tears down a socket opened before a late start() rejection', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
      locks: {
        request: async (_name, _options, callback) => {
          const run = callback({});
          // Let run() open its socket before the rejection escapes.
          // 日本語: 拒否が外へ伝わる前に、run() にソケットを開かせる。
          await Promise.resolve();
          await Promise.resolve();
          void run.catch(() => {});
          throw new DOMException('blocked by policy', 'SecurityError');
        },
      },
    });
    await h.flush();
    await h.flush();
    // fail() runs teardown(): a socket opened before the rejection must be
    // closed, not left dangling behind the failed status.
    // 日本語
    // fail() は teardown() を実行する: 拒否より前に開かれたソケットは閉じられなければならず、
    // failed 状態の裏で放置されてはならない。
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.closeCount).toBe(1);
    expect(h.get().status).toMatchObject({ phase: 'failed' });
    h.unmount();
  });

  // 【補足】ブリッジ開始後にワークスペースが対象外と判定されたら、動作中のブリッジを止めて
  // 'unavailable' を表示すること。
  it('stops the running bridge when a blocker activates late', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);

    // Capabilities resolve the session's workspace as ineligible after the
    // bridge started: the running bridge must stop and the panel withhold.
    // 日本語
    // ブリッジ開始後に、機能情報がセッションのワークスペースを ineligible と判定する:
    // 動作中のブリッジは停止し、パネルは保留表示にならなければならない。
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-ineligible',
    });
    await h.flush();
    await h.flush();
    expect(h.sockets[0]!.closeCount).toBe(1);
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】セッション中に一時的な 'workspace-resolving' 判定が来ても、正しく接続中の
  // ブリッジは壊さないこと（エージェントのターン途中で切れるのを防ぐ）。解除後も維持すること。
  it('keeps a live bridge when a transient resolving verdict lands mid-session', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'connected',
      blocker: null,
      rootName: 'ai_coding',
      toolCount: 4,
    });

    // A registry/snapshot blip resolves to the transient pending verdict:
    // the bridge still bound to this session must not be torn down mid-turn.
    // 日本語
    // レジストリ/スナップショットの一時的な揺らぎが、一時的な保留判定に解決される:
    // このセッションにまだバインドされているブリッジを、ターンの途中で破棄してはならない。
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    await h.flush();
    expect(socket.closeCount).toBe(0);
    expect(h.get().status.phase).toBe('connected');

    // When the verdict clears, restore and the rebind effect re-run: the
    // live, correctly-routed bridge must survive that too, not just the
    // verdict itself.
    // 日本語
    // 判定が解除されると restore と再バインド effect が再実行される: 生きていて正しく
    // ルーティングされたブリッジは、判定そのものだけでなくその再実行も生き延びなければならない。
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(socket.closeCount).toBe(0);
    expect(h.sockets).toHaveLength(1);
    expect(h.get().status).toEqual({
      phase: 'connected',
      blocker: null,
      rootName: 'ai_coding',
      toolCount: 4,
    });

    // A hard verdict still stops the same bridge.
    // 日本語: 決定的な（hard）判定であれば、同じブリッジでも停止する。
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-ineligible',
    });
    await h.flush();
    await h.flush();
    expect(socket.closeCount).toBe(1);
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】ここから「他者の記録（foreign record）」系のテスト。ストアはオリジン全体で 1 枠しか
  // ないため、別タブが同名・別フォルダのハンドルで上書きすることがある。このテスト: ブリッジ
  // 接続中に同名の他者記録が入っても、それを自分の付与として扱わず、切断でも消さないこと。
  it('treats a same-named foreign record as foreign while a bridge is live', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer tab saves a different directory with the same basename into the
    // single origin-global slot; a capabilities blip re-runs restore().
    // 日本語
    // 他タブが同じ名前の別フォルダを、オリジン全体で 1 つの枠に保存する。
    // 機能情報の揺らぎで restore() が再実行される。
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    // The live bridge keeps serving its own directory and the foreign record
    // must not become this mount's grant.
    // 日本語
    // 生きたブリッジは自分のフォルダを提供し続け、他者の記録が
    // このマウントの付与になってはならない。
    expect(h.sockets).toHaveLength(1);
    expect(socket.closeCount).toBe(0);

    // Disconnect must not delete the peer's record.
    // 日本語: Disconnect は他者の記録を削除してはならない。
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(foreign);
    h.unmount();
  });

  // 【補足】別名の他者記録がセッション途中で入っても、一時的な判定で生きたブリッジを
  // 他者のハンドルへ作り直さないこと。切断でもその記録を消さないこと。
  it('keeps the live bridge when a differently-named foreign record lands mid-session', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer tab overwrites the single record slot with a different
    // directory; a capabilities blip then re-runs restore() over it. The
    // transient verdict must not rebuild the live bridge onto the peer's
    // handle: same session and selector, but a directory this mount never
    // granted and is not serving.
    // 日本語
    // 他タブが 1 つしかない記録の枠を別フォルダで上書きし、その後、機能情報の揺らぎで
    // restore() がその上で再実行される。一時的な判定で、生きたブリッジを他者のハンドルへ
    // 作り直してはならない: セッションとセレクタは同じでも、このマウントが付与したことも
    // 提供していることもないフォルダだからである。
    const foreign = fakeHandle('peer-dir', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    expect(socket.closeCount).toBe(0);

    // Disconnect must not delete the peer's record either.
    // 日本語: Disconnect は他者の記録も削除してはならない。
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(foreign);
    h.unmount();
  });

  // 【補足】再接続（Reconnect）で自分のハンドルを記録に書き戻したら、「他者のもの」ラッチを
  // 解除し、名前表示と取り消しを再び有効にすること。
  it('re-arms naming when a reconnect overwrites a foreign record', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer's record latches foreign while the bridge is live; a Reconnect
    // then writes this mount's own handle back over the record slot.
    // 日本語
    // ブリッジ接続中に他者の記録が「他者のもの」としてラッチされる。その後 Reconnect が
    // このマウント自身のハンドルを記録の枠に書き戻す。
    const foreign = fakeHandle('peer-dir', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(await store.load()).toBe(mine);

    // The record is this mount's grant again: Disconnect must clear it.
    // 日本語: 記録は再びこのマウントの付与になった: Disconnect はそれを消さなければならない。
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】再接続の再保存がソフト失敗した場合は、記録は他者のままなので、ガードを
  // 外さず切断でも消さないこと。
  it('keeps a foreign record guarded when a re-save soft-fails', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer's same-named record latches foreign while the bridge is live;
    // from here on every save soft-fails, so a Reconnect cannot write this
    // mount's handle back over the record.
    // 日本語
    // ブリッジ接続中に、他者の同名記録が「他者のもの」としてラッチされる。ここから先は
    // すべての保存がソフト失敗するので、Reconnect はこのマウントのハンドルを記録に書き戻せない。
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    store.save = async () => false;
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(await store.load()).toBe(foreign);

    // The re-save wrote nothing: the record is still the peer's, and the
    // soft failure must not disarm the guard that protects it.
    // 日本語
    // 再保存は何も書かなかった: 記録はまだ他者のものであり、ソフト失敗によって
    // それを守るガードを解除してはならない。
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(foreign);
    h.unmount();
  });

  // 【補足】揺らぎもセッション切替もない定常状態でも、同名の他者記録はエントリの同一性
  // （isSameEntry）だけで判定して消さないこと。
  it('refuses to clear a same-named peer record in steady state', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // No blip, no session switch: nothing re-runs restore() or the rebind
    // effect, so no latch arms. The revoke must still refuse on entry
    // identity alone — basename equality certified the peer's record as
    // this mount's own before.
    // 日本語
    // 揺らぎもセッション切り替えもない: restore() も再バインド effect も再実行されないので、
    // ラッチは立たない。それでも取り消しは、エントリの同一性だけを根拠に拒否しなければならない
    // —— 以前は名前の一致で、他者の記録をこのマウント自身のものと認定していた。
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(foreign);
    h.unmount();
  });

  // 【補足】connect でバインドした付与がある状態でも、同名の他者記録はその保存時ハンドル
  // との同一性チェックで弾き、消さないこと。
  it('refuses to clear a same-named peer record over a connect-bound grant', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore();
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    });
    await h.flush();
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // The connect stamped its saved handle; a peer's same-basename
    // overwrite must fail the identity check against that stamp, or the
    // ownWrite exclusion certifies the peer's record as this mount's write.
    // 日本語
    // connect は保存したハンドルを記録（stamp）した。他者による同名の上書きは、その記録との
    // 同一性チェックで不合格にならなければならない。さもないと ownWrite（自分の書き込み）の
    // 除外規則が、他者の記録をこのマウントの書き込みだと認定してしまう。
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(foreign);
    h.unmount();
  });

  // 【補足】パネルが名前を表示しただけ（バインドはしていない）の記録が、同名の別フォルダに
  // 差し替えられた場合、名前表示時に読み込んだハンドルとの同一性で判定し消さないこと。
  it('refuses to clear a swapped same-named record the panel only named', async () => {
    // The panel names the stored grant but never binds it (a prompt-state
    // permission needs a real click), so no handle object is retained in
    // handleRef and no bridge exists.
    // 日本語
    // パネルは保存済み付与の名前を表示するがバインドはしない（prompt 状態の許可には本当の
    // クリックが必要）。そのため handleRef にハンドルオブジェクトは保持されず、ブリッジも存在しない。
    const original = fakeHandle('project', { query: 'prompt' });
    const store = fakeStore(original);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => original),
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'project',
    });

    // A peer swaps the origin-global slot for a different directory with the
    // same basename. The name the panel shows was read back out of that very
    // record, so a name comparison could never catch the swap; the revoke
    // must decide against the handle the naming write loaded.
    // 日本語
    // 他者がオリジン全体の枠を、同じ名前の別フォルダに差し替える。パネルが表示している名前は
    // まさにその記録から読み戻したものなので、名前の比較では差し替えを決して検出できない。
    // 取り消しは、名前表示の書き込み時に読み込んだハンドルに基づいて判断しなければならない。
    const swapped = fakeHandle('project', { query: 'prompt' });
    await store.save(swapped);
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(swapped);
    h.unmount();
  });

  // 【補足】バインドも名前表示もしていない記録（所有の証拠が何もない）は、
  // 切断で消さない（fail closed）こと。
  it('refuses to clear a record it never bound nor named', async () => {
    // No record at mount: the panel shows bare idle and never names
    // anything, so no ownership evidence exists at all.
    // 日本語
    // マウント時には記録が無い: パネルは名前なしの idle を表示し何の名前も表示しないので、
    // 所有の証拠はまったく存在しない。
    const store = fakeStore();
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => fakeHandle('unused')),
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toEqual({ phase: 'idle', blocker: null });

    // A peer's grant lands with no naming write in this mount: clearing it
    // would be the bystander wipe, so the revoke must fail closed.
    // 日本語
    // このマウントでの名前表示なしに他者の付与が入ってくる: それを消すのは傍観者による
    // 消去になるので、取り消しは安全側で失敗（fail closed）しなければならない。
    const peer = fakeHandle('peer', { query: 'granted' });
    await store.save(peer);
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(peer);
    h.unmount();
  });

  // 【補足】以前の付与を解放した後に、新たに名前表示した（他者が保存した）記録は、
  // ユーザーが解放を求めている対象なので消せること。古いブリッジの記録で判断しないこと。
  it('clears a newly named record after an earlier grant was released', async () => {
    const alpha = fakeHandle('alpha', { query: 'granted' });
    const store = fakeStore();
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => alpha),
      store,
    });
    await h.flush();
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // The first release clears the record and detaches this mount.
    // 日本語: 1 回目の解放で記録が消され、このマウントは切り離される。
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);

    // A peer grants a different directory, and this mount's reconnect names
    // it without binding (the permission re-ask is dismissed). The released
    // grant's stale bridge stamp must not decide the next revoke: the record
    // the panel names is the one the user is asking to release.
    // 日本語
    // 他者が別のフォルダを付与し、このマウントの再接続はバインドせずにその名前を表示する
    // （許可の再要求は閉じられる）。解放済み付与の古いブリッジ記録で次の取り消しを決めてはならない:
    // パネルが表示している記録こそ、ユーザーが解放を求めているものである。
    const beta = fakeHandle('beta', { query: 'prompt', request: 'prompt' });
    await store.save(beta);
    await act(async () => {
      await h.get().connect();
    });
    expect(h.get().status).toEqual({
      phase: 'needs-gesture',
      blocker: null,
      rootName: 'beta',
    });
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(2);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】他者が一度上書きした後、同じエントリ（自分のフォルダ）を戻した場合は、
  // 同一性が証明された再バインドでラッチを解除し、自分の記録として消せること。
  it('clears its own record once the peer puts the same entry back', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer's different directory arms the latch across a session switch...
    // 日本語: 他者の別フォルダが、セッション切り替えをまたいでラッチを立てる……
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({ ...common, sessionId: 'session-2' });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(2);

    // ...and the peer re-grants this mount's very directory: the record is
    // the bound entry again, so the identity-proven re-bind must clear the
    // latch or the grant outlives every Disconnect and the panel loses the
    // only button that could ever clear it.
    // 日本語
    // ……そして他者がこのマウントのフォルダそのものを再付与する: 記録は再びバインド済みの
    // エントリなので、同一性が証明された再バインドはラッチを解除しなければならない。さもないと
    // 付与はどの Disconnect よりも長生きし、パネルはそれを消せる唯一のボタンを失う。
    await store.save(mine);
    h.rerender({
      ...common,
      sessionId: 'session-2',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-2',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.rootName).toBe('project');
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】ブリッジが死んで強制再構築の経路を通っても、保存がソフト失敗して他者の記録が
  // 残っているならラッチを維持し、消さず、名前も表示しないこと。
  it('keeps the latch over a peer record a soft-failed rebuild did not write', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();

    // The bridge dies, so the reconnect takes the forced-rebuild path with
    // an in-memory handle and a save that writes nothing: the record stays
    // the peer's and the latch must survive the rebuild.
    // 日本語
    // ブリッジが死ぬので、再接続はメモリ上のハンドルと何も書かない保存で強制再構築の経路を通る:
    // 記録は他者のままであり、ラッチは再構築を生き延びなければならない。
    socket.close();
    await h.flush();
    store.save = async () => false;
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(foreign);
    // The panel must not name a record this mount never held: the latch
    // blanks the name, so no dead Disconnect renders over the peer's grant.
    // 日本語
    // パネルは、このマウントが一度も保持していない記録の名前を表示してはならない: ラッチが
    // 名前を空にするので、他者の付与の上に役に立たない Disconnect が表示されることはない。
    expect(h.get().status.rootName).toBeUndefined();
    h.unmount();
  });

  // 【補足】restore() が同一性の await で止まっている間に切断が来たら、
  // その restore の続き（continuation）は破棄され、ブリッジを復活させないこと。
  it('drops a restore continuation a disconnect parked inside the identity await', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // Park restore() (and the rebind effect) inside the identity await.
    // 日本語: restore()（と再バインド effect）を同一性の await の中で待機させる。
    let releaseSame!: (value: boolean) => void;
    const sameGate = new Promise<boolean>((resolve) => {
      releaseSame = resolve;
    });
    mine.isSameEntry = vi.fn(
      () => sameGate,
    ) as unknown as typeof mine.isSameEntry;
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();

    // The disconnect lands while both continuations are parked; its revoke
    // refuses on identity, so the record deliberately survives.
    // 日本語
    // 両方の続きの処理が待機中の間に切断が来る。その取り消しは同一性を理由に拒否するので、
    // 記録は意図どおり残る。
    await act(async () => {
      await h.get().disconnect();
    });
    expect(h.sockets[0]!.closeCount).toBe(1);
    await act(async () => {
      releaseSame(true);
      await Promise.resolve();
    });
    await h.flush();

    // The parked restore must not re-bind the grant behind the click, or
    // the next session switch re-registers the directory the user released.
    // 日本語
    // 待機していた restore は、クリックの後ろで付与を再バインドしてはならない。さもないと
    // 次のセッション切り替えで、ユーザーが解放したフォルダが再登録されてしまう。
    h.rerender({ ...common, sessionId: 'session-2' });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    h.unmount();
  });

  // 【補足】再接続（connect）の続きが同一性の await で待機中に切断が来て、その後「別エントリ」と
  // 判定されても、強制再構築の経路で切断の後ろにブリッジを起動しないこと。
  it('drops a connect continuation a disconnect parked inside the identity await', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    let releaseSame!: (value: boolean) => void;
    const sameGate = new Promise<boolean>((resolve) => {
      releaseSame = resolve;
    });
    mine.isSameEntry = vi.fn(
      () => sameGate,
    ) as unknown as typeof mine.isSameEntry;

    // The reconnect parks in the identity await after committing its
    // re-save; the disconnect lands in that window. Resolving the identity
    // check as "different entry" sends the un-guarded continuation down the
    // forced-rebuild path, which must not start a bridge behind the click.
    // 日本語
    // 再接続は再保存をコミットした後、同一性の await で待機し、その隙間に切断が来る。
    // 同一性チェックを「別エントリ」で解決すると、ガードのない続きの処理が強制再構築の経路へ
    // 進むが、そこでクリックの後ろでブリッジを起動してはならない。
    const pendingConnect = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    // The revoke parks on the same gated identity check, so the disconnect
    // act stays open until the gate resolves.
    // 日本語
    // 取り消しも同じゲート付きの同一性チェックで待機するので、
    // ゲートが resolve されるまで disconnect の act は開いたまま。
    const pendingDisconnect = act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(h.sockets[0]!.closeCount).toBe(1);
    await act(async () => {
      releaseSame(false);
      await Promise.resolve();
    });
    await pendingDisconnect;
    await pendingConnect;
    await h.flush();

    // No bridge may start behind the disconnect.
    // 日本語: 切断の後ろでブリッジが起動してはならない。
    expect(h.sockets).toHaveLength(1);
    expect(h.get().status.phase).toBe('idle');
    h.unmount();
  });

  // 【補足】他者が再描画なしに自分のエントリを記録に戻した場合も、取り消し自身の同一性証明で
  // ラッチを解除し、自分の記録として消せること。
  it('clears its own record a peer swapped back without any rerender', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer record latches foreign across a blip; the peer then puts this
    // mount's own entry back with no rerender at all, so nothing re-runs the
    // rebind effect. The revoke's own identity proof must retire the latch
    // or the grant outlives every Disconnect.
    // 日本語
    // 揺らぎをまたいで他者の記録が「他者のもの」としてラッチされる。その後、他者は再描画を
    // 一切伴わずにこのマウント自身のエントリを戻すので、再バインド effect は何も再実行されない。
    // 取り消し自身の同一性証明がラッチを解除しなければならず、さもないと付与はどの Disconnect
    // よりも長生きする。
    const foreign = fakeHandle('peer-dir', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    await store.save(mine);
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】揺らぎの間に記録（他者のもの）の許可が失効していても、生きたブリッジの
  // 'connected' 表示を 'needs-gesture' で上書きしないこと。
  it('keeps the connected panel when the record permission lapses mid-blip', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer record this tab holds no permission for: restore() takes its
    // permission-lapsed exit while the rebind exemption keeps the bridge
    // live. The exit must not overwrite `connected` with `needs-gesture`,
    // which would hide the only Disconnect button over registered tools.
    // 日本語
    // このタブが許可を持たない他者の記録: 再バインドの例外がブリッジを生かしたまま、
    // restore() は「許可失効」の出口を通る。その出口で `connected` を `needs-gesture` で
    // 上書きしてはならない。上書きすると、登録済みツールに対する唯一の Disconnect ボタンが隠れてしまう。
    const foreign = fakeHandle('peer-dir', { query: 'prompt' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'connected',
      blocker: null,
      rootName: 'project',
      toolCount: 4,
    });
    expect(h.sockets).toHaveLength(1);
    expect(socket.closeCount).toBe(0);
    h.unmount();
  });

  // 【補足】restore の同一性チェックが切断後に遅れて false を返しても、
  // その続きで他者の記録の上にブリッジを再構築しないこと。
  it('drops a restore continuation whose identity check answers false late', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // The false answer lands after a disconnect: the fall-through exit must
    // not rebuild the bridge over the peer's record behind the click.
    // 日本語
    // false の答えは切断の後に届く: その後の処理継続（fall-through）側の出口で、クリックの後ろで
    // 他者の記録の上にブリッジを再構築してはならない。
    let releaseSame!: (value: boolean) => void;
    const sameGate = new Promise<boolean>((resolve) => {
      releaseSame = resolve;
    });
    mine.isSameEntry = vi.fn(
      () => sameGate,
    ) as unknown as typeof mine.isSameEntry;
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await act(async () => {
      await h.get().disconnect();
    });
    expect(h.sockets[0]!.closeCount).toBe(1);
    await act(async () => {
      releaseSame(false);
      await Promise.resolve();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    expect(h.get().status.phase).toBe('idle');
    h.unmount();
  });

  // 【補足】古いラッチが残ったまま許可が失効しても、自分のエントリに戻っていれば
  // 'needs-gesture' 出口でラッチを解除し、自分の付与を解放できること。
  it('clears its own record when the permission lapses over a stale latch', async () => {
    const perms = { query: 'granted' as PermissionState };
    const mine = fakeHandle('project', perms);
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer record latches foreign; the peer then puts this mount's own
    // entry back, and the browser permission lapses before the next blip —
    // the rebind's identity proof must clear the latch on the needs-gesture
    // exit, or the user's own grant can never be released.
    // 日本語
    // 他者の記録が「他者のもの」としてラッチされる。その後他者はこのマウント自身のエントリを
    // 戻し、次の揺らぎの前にブラウザの許可が失効する —— 再バインドの同一性証明は needs-gesture の
    // 出口でラッチを解除しなければならず、さもないとユーザー自身の付与は決して解放できない。
    const foreign = fakeHandle('peer-dir', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    await store.save(mine);
    perms.query = 'prompt';
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({
      phase: 'needs-gesture',
      rootName: 'project',
    });

    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】restore の続きが待機中に、並行した再接続が新しいフォルダを選んで保存・再構築したら、
  // その古い続きはラッチもバインドもせず破棄されること。isSameEntry の呼び出し回数でゲートを選ぶ。
  it('drops a restore continuation a concurrent reconnect superseded', async () => {
    const perms = { query: 'granted' as PermissionState };
    const mine = fakeHandle('project', perms);
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // restore() parks on the identity await over a peer's same-basename
    // record (call 2: the rebind effect's shorter chain consumes call 1);
    // inside the window a reconnect picks a new directory, saves it and
    // rebuilds, superseding the parked load.
    // 日本語
    // restore() は他者の同名記録に対する同一性の await で待機する（呼び出し 2 回目: 再バインド
    // effect の短い処理連鎖が 1 回目を消費する）。その隙間で再接続が新しいフォルダを選び、
    // 保存して再構築し、待機中の読み込みを置き換える（supersede）。
    let calls = 0;
    let releaseSame!: (value: boolean) => void;
    const sameGate = new Promise<boolean>((resolve) => {
      releaseSame = resolve;
    });
    mine.isSameEntry = vi.fn((other: unknown) => {
      calls += 1;
      if (calls === 2) return sameGate;
      return Promise.resolve(other === mine);
    }) as unknown as typeof mine.isSameEntry;
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    perms.query = 'denied';
    const picked = fakeHandle('gamma', { query: 'granted' });
    h.rerender({
      ...common,
      sessionId: 'session-1',
      win: secureWindow(async () => picked),
    });
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(2);
    await act(async () => {
      releaseSame(false);
      await Promise.resolve();
    });
    await h.flush();

    // The superseded continuation must neither latch nor bind: the record is
    // this mount's own committed save, so Disconnect clears it.
    // 日本語
    // 置き換えられた続きの処理は、ラッチもバインドもしてはならない: 記録はこのマウント自身が
    // コミットした保存なので、Disconnect はそれを消す。
    expect(h.get().status.rootName).toBe('gamma');
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】上と同じ形だが、再接続が「同一エントリ」の早期 return を通る（ブリッジは作らず
  // 保存のみ）場合も、待機中の restore の続きが破棄されること。
  it('drops a restore continuation a concurrent same-entry reconnect superseded', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // Same shape, but the reconnect takes the same-entry early return: no
    // bridge build, only the committed save supersedes the parked load.
    // Call 2 is restore()'s identity await; call 1 belongs to the rebind
    // effect's shorter chain.
    // 日本語
    // 同じ形だが、再接続は同一エントリの早期 return を通る: ブリッジは構築せず、コミット済みの
    // 保存だけが待機中の読み込みを置き換える。呼び出し 2 回目が restore() の同一性 await で、
    // 1 回目は再バインド effect の短い処理連鎖のもの。
    let calls = 0;
    let releaseSame!: (value: boolean) => void;
    const sameGate = new Promise<boolean>((resolve) => {
      releaseSame = resolve;
    });
    mine.isSameEntry = vi.fn((other: unknown) => {
      calls += 1;
      if (calls === 2) return sameGate;
      return Promise.resolve(other === mine);
    }) as unknown as typeof mine.isSameEntry;
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    await act(async () => {
      releaseSame(false);
      await Promise.resolve();
    });
    await h.flush();

    expect(h.get().status.rootName).toBe('project');
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】今度は再バインド effect 側の続き（呼び出し 1 回目）を待機させ、同一エントリの
  // 再接続による保存が、その続きを無効化して記録を再び「他者のもの」とラッチさせないこと。
  it('drops a rebind continuation a concurrent same-entry reconnect superseded', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // Twin of the restore-side supersede case, but the gate parks the
    // REBIND effect's identity check (call 1; restore's longer chain is
    // call 2). The reconnect takes the same-entry early return — a committed
    // save but no bridge build — so only the save epoch can invalidate the
    // parked continuation before it re-latches the record foreign.
    // 日本語
    // restore 側の置き換えケースの双子だが、ゲートは「再バインド」effect の同一性チェック
    // （呼び出し 1 回目。restore の長い処理連鎖は 2 回目）を待機させる。再接続は同一エントリの
    // 早期 return を通る —— 保存はコミットするがブリッジは構築しない —— ので、待機中の続きが
    // 記録を再び「他者のもの」とラッチする前にそれを無効化できるのは、保存の世代（save epoch）だけ。
    let calls = 0;
    let releaseSame!: (value: boolean) => void;
    const sameGate = new Promise<boolean>((resolve) => {
      releaseSame = resolve;
    });
    mine.isSameEntry = vi.fn((other: unknown) => {
      calls += 1;
      if (calls === 1) return sameGate;
      return Promise.resolve(other === mine);
    }) as unknown as typeof mine.isSameEntry;
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    await act(async () => {
      releaseSame(false);
      await Promise.resolve();
    });
    await h.flush();

    expect(h.get().status.rootName).toBe('project');
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】先送りされた取り消しが、まだ別の connect（C3）が実行中のまま辞退された場合でも、
  // その続き（closure）自身がパネルを reconcile し、名前付き表示に戻すこと。
  // D1=最初の切断、C2/C3=2 回目/3 回目の Connect クリック。delay はステップごとに別ゲートで制御する。
  it('reconciles the panel when a deferred revoke is declined with its connect still in flight', async () => {
    const mine = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(mine);
    // Attempt 0 declines on the settling release so the user can click
    // Connect inside the window; the granted attempt 1 then defers the
    // revoke onto that connect. Once the deferred closure re-asks, the peer
    // holds the lock and every attempt declines.
    // 日本語
    // 試行 0 は settling 中の解放で断られるので、ユーザーはその隙間で Connect をクリックできる。
    // 許可された試行 1 は取り消しをその connect に先送りする。先送りされた closure が再確認する
    // 時点では他者がロックを持っており、すべての試行が断られる。
    const lock = { held: false, settling: 1 };
    const locks: LockManagerLike = settlingLocks(lock);
    let delayStep = 0;
    let releaseDelayA!: () => void;
    const delayGateA = new Promise<void>((resolve) => {
      releaseDelayA = resolve;
    });
    let releaseDelayB!: () => void;
    const delayGateB = new Promise<void>((resolve) => {
      releaseDelayB = resolve;
    });
    // Step 0 is the first disconnect's backoff (the window for C2); steps 1+
    // are the deferred closure's retries, parked until C3 is in flight.
    // 日本語
    // ステップ 0 は最初の切断のバックオフ（C2 のための隙間）。ステップ 1 以降は先送りされた
    // closure の再試行で、C3 が実行中になるまで待機させる。
    const delay = async () => {
      const step = delayStep++;
      if (step === 0) {
        await delayGateA;
        return;
      }
      await delayGateB;
    };
    let dismissC2!: (err: Error) => void;
    const pickerC2 = new Promise<FileSystemDirectoryHandle>((_r, reject) => {
      dismissC2 = reject;
    });
    let dismissC3!: (err: Error) => void;
    const pickerC3 = new Promise<FileSystemDirectoryHandle>((_r, reject) => {
      dismissC3 = reject;
    });
    let pickCalls = 0;
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => {
        pickCalls += 1;
        if (pickCalls === 1) return pickerC2;
        return pickerC3;
      }),
      store,
      locks,
      delay,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({
      phase: 'needs-gesture',
      rootName: 'ai_coding',
    });

    // D1 declines once, then defers its revoke onto C2, which clicked inside
    // the backoff window.
    // 日本語: D1 は一度断られ、その後バックオフの隙間でクリックされた C2 に取り消しを先送りする。
    const disconnectPromise = h.get().disconnect();
    await h.flush();
    const connectingC2 = act(async () => {
      await h.get().connect();
    });
    await h.flush();
    releaseDelayA();
    await act(async () => {
      await disconnectPromise;
    });
    expect(h.get().status.rootName).toBeUndefined();
    // The peer tab takes the owner lock while C2's picker stays open.
    // 日本語: C2 のピッカーが開いている間に、他タブがオーナーロックを取る。
    lock.held = true;

    // C2 is dismissed without saving; its finally runs the deferred closure,
    // whose re-arbitration parks on the peer-held lock. C2's finally resets
    // the in-flight flag before awaiting the closure, so a third click now
    // really starts a connect — and it is still in flight when the closure's
    // guard runs, which is the fact the guard must not trust.
    // 日本語
    // C2 は保存せずに閉じられる。その finally が先送りされた closure を実行し、closure の
    // 再調停は他者保持のロックで待機する。C2 の finally は closure を await する前に実行中フラグを
    // リセットするので、3 回目のクリックは本当に connect を開始する —— そして closure のガードが
    // 動く時点でもまだ実行中であり、それこそガードが信用してはならない事実である。
    await act(async () => {
      dismissC2(Object.assign(new Error('dismissed'), { name: 'AbortError' }));
    });
    await h.flush();
    const connectingC3 = h.get().connect();
    await h.flush();

    // Release the closure's retry: every attempt declines (peer holds the
    // lock), so no successor is parked and the closure must reconcile the
    // panel itself.
    // 日本語
    // closure の再試行を解放する: すべての試行が断られる（他者がロック保持）ので、待機中の
    // 後続処理は無く、closure 自身がパネルを reconcile しなければならない。
    await act(async () => {
      releaseDelayB();
      await Promise.resolve();
    });
    await connectingC2;
    await h.flush();

    // The declined re-arbitration parked no successor, so the closure must
    // reconcile the panel itself: the named grant keeps Disconnect reachable.
    // 日本語
    // 辞退された再調停は後続処理を待機させなかったので、closure 自身がパネルを reconcile
    // しなければならない: 名前付きの付与により Disconnect に到達できるままになる。
    expect(h.get().status.rootName).toBe('ai_coding');
    expect(store.clears).toBe(0);

    await act(async () => {
      dismissC3(Object.assign(new Error('dismissed'), { name: 'AbortError' }));
    });
    await connectingC3;
    await h.flush();
    h.unmount();
  });

  // 【補足】このマウントが解放した後に他者が（同じエントリで）書いた記録を、古い表示用の
  // 退避値（display stash）を根拠に自分のものとして取り込まないこと。
  it('does not adopt a peer record written after this mount released', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();

    // A peer re-grant of the very entry this mount released must not
    // self-certify through the stale display stash.
    // 日本語
    // このマウントが解放したまさにそのエントリを他者が再付与しても、古い表示用の退避値を
    // 通じて自己認定させてはならない。
    await store.save(mine);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.rootName).toBeUndefined();
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBe(mine);

    // Same for a different directory: neither the panel nor the revoke may
    // adopt a record written after the release.
    // 日本語
    // 別のフォルダでも同じ: パネルも取り消しも、解放後に書かれた記録を
    // 取り込んではならない。
    const foreign = fakeHandle('peer-dir', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-resolving',
    });
    await h.flush();
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: undefined,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.rootName).toBeUndefined();
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBe(foreign);
    h.unmount();
  });

  // 【補足】所有者 A の取り消し（revoke）が記録を読んでいる間に B が起き上がっても、A は削除が
  // 終わるまでオーナーロックを保持し続け、B が解放中の記録でブリッジを作らないこと。
  it('holds the owner lock across the delete when a peer wakes inside revoke', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    let releaseGateB!: () => void;
    const gateB = new Promise<void>((resolve) => {
      releaseGateB = resolve;
    });
    const lock = { held: false, settling: 0 };
    const locks: LockManagerLike = settlingLocks(lock);
    const common = {
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
      locks,
    };
    const a = render({ ...common, delay: async () => {} });
    await a.flush();
    await a.flush();
    expect(a.sockets).toHaveLength(1);
    const b = render({
      ...common,
      sessionId: 'session-2',
      delay: () => gateB,
    });
    await b.flush();
    expect(b.sockets).toHaveLength(0);

    // Park revoke() inside its first store read, then admit B: the probe
    // must still hold the lock, so B declines and never bridges the record
    // being released.
    // 日本語
    // revoke() を最初のストア読み込みの中で待機させ、その後 B を通す: 確認処理はまだ
    // ロックを保持していなければならないので、B は断られ、解放中の記録でブリッジを作ることはない。
    const realLoad = store.load.bind(store);
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    let parked = false;
    store.load = () => {
      if (!parked) {
        parked = true;
        return loadGate.then(() => realLoad());
      }
      return realLoad();
    };
    const disconnecting = a.get().disconnect();
    await a.flush();
    releaseGateB();
    await b.flush();
    await b.flush();
    expect(b.sockets).toHaveLength(0);
    releaseLoad();
    await act(async () => {
      await disconnecting;
    });
    await a.flush();
    await b.flush();

    expect(b.get().status.phase).toBe('held-elsewhere');
    expect(b.sockets).toHaveLength(0);
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();

    await act(async () => {
      b.get().disconnect();
    });
    await b.flush();
    a.unmount();
    b.unmount();
  });

  // 【補足】先送り closure を引き渡した connect（B）の失敗判定は、3 回目のクリック（C）で
  // connect ごとのフラグがリセットされても、reconcile で尊重されること。
  it('keeps the handing-off connect status across a deferred reconcile', async () => {
    const handle = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(handle);
    // Grants exactly once (D's arbitration, so revoke() itself runs and
    // defers), then declines forever (the deferred closure's re-arbitration).
    // 日本語
    // ちょうど 1 回だけ許可し（D の調停。これにより revoke() 自体が実行され先送りする）、
    // その後は永遠に断る（先送りされた closure の再調停）。
    let grants = 1;
    const locks: LockManagerLike = {
      // The grant must land on a microtask boundary: a synchronous grant
      // would run revoke() inside the disconnect() call, before the
      // in-window connect can stamp its generation.
      // 日本語
      // 許可はマイクロタスクの境界で届かなければならない: 同期的に許可すると、隙間の connect が
      // 自分の世代を記録する前に、disconnect() 呼び出しの中で revoke() が実行されてしまう。
      request: (_name, options, callback) =>
        Promise.resolve().then(async () => {
          if (grants > 0) {
            grants -= 1;
            await callback({});
            return undefined;
          }
          return callback(null);
        }),
    };
    let delayStep = 0;
    let releaseGateF!: () => void;
    const gateF = new Promise<void>((resolve) => {
      releaseGateF = resolve;
    });
    // The deferred closure's first retry parks here, keeping its guard
    // reachable while a third click resets the per-connect flags.
    // 日本語
    // 先送りされた closure の最初の再試行はここで待機し、3 回目のクリックが connect ごとの
    // フラグをリセットする間も、closure のガードに到達可能なままにしておく。
    const delay = async () => {
      const step = delayStep++;
      if (step === 0) await gateF;
    };
    let releaseGateB!: (err: Error) => void;
    const gateB = new Promise<FileSystemDirectoryHandle>((_r, reject) => {
      releaseGateB = reject;
    });
    let releaseGateC!: (err: Error) => void;
    const gateC = new Promise<FileSystemDirectoryHandle>((_r, reject) => {
      releaseGateC = reject;
    });
    let pickCalls = 0;
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => {
        pickCalls += 1;
        if (pickCalls === 1) return gateB;
        if (pickCalls === 2) return gateC;
        throw new DOMException('Blocked by policy', 'SecurityError');
      }),
      store,
      locks,
      delay,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({
      phase: 'needs-gesture',
      rootName: 'ai_coding',
    });

    // B clicks inside D's arbitration window, so D's revoke defers to B's
    // outcome; B leaves through the picker-failed arm, writing the
    // authoritative status, and its finally hands the closure here.
    // 日本語
    // B は D の調停の隙間でクリックするので、D の取り消しは B の結果まで先送りされる。B は
    // ピッカー失敗の分岐から抜けて正となる状態を書き、その finally が closure をここへ引き渡す。
    const disconnecting = h.get().disconnect();
    const connectingB = h.get().connect();
    await h.flush();
    await act(async () => {
      await disconnecting;
    });
    await act(async () => {
      releaseGateB(
        Object.assign(new Error('SecurityError: Blocked by policy'), {
          name: 'SecurityError',
        }),
      );
    });
    await h.flush();
    // B's finally awaits the deferred closure, which parks on gateF; a
    // third click inside that window resets the per-connect flags.
    // 日本語
    // B の finally は先送りされた closure を await し、closure は gateF で待機する。
    // その隙間の 3 回目のクリックが connect ごとのフラグをリセットする。
    const connectingC = h.get().connect();
    await h.flush();
    await act(async () => {
      releaseGateF();
      await Promise.resolve();
    });
    await connectingB;
    await h.flush();
    // The reconcile must still honour the handing-off connect's verdict.
    // 日本語: reconcile は、closure を引き渡した connect の判定をそれでも尊重しなければならない。
    expect(h.get().status).toEqual({
      phase: 'failed',
      blocker: null,
      message: 'SecurityError: Blocked by policy',
      rootName: 'ai_coding',
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(handle);

    await act(async () => {
      releaseGateC(
        Object.assign(new Error('dismissed'), { name: 'AbortError' }),
      );
    });
    await connectingC;
    await h.flush();
    h.unmount();
  });

  // 【補足】restore が許可の問い合わせで待機中に保留（withhold）判定が来た場合、
  // 再開した続きの処理がデプロイ側の判定（'unavailable'）を消さないこと。
  it('keeps a withhold that lands while restore is parked in the query', async () => {
    const mine = fakeHandle('ai_coding', { query: 'prompt' });
    const store = fakeStore(mine);
    let releaseQuery!: (state: PermissionState) => void;
    const queryGate = new Promise<PermissionState>((resolve) => {
      releaseQuery = resolve;
    });
    vi.mocked(mine.queryPermission).mockImplementation(() => queryGate);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    });
    await h.flush();
    await h.flush();
    // The withhold lands while the parked continuation cannot observe it.
    // 日本語: 待機中の続きの処理が観測できない間に、保留判定が届く。
    h.rerender({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
      withheldBlocker: 'workspace-ineligible',
    });
    await h.flush();
    await act(async () => {
      releaseQuery('prompt');
      await Promise.resolve();
    });
    await h.flush();
    // The parked continuation must not erase the deployment verdict.
    // 日本語: 待機していた続きの処理は、デプロイ側の判定を消してはならない。
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】許可プロンプト表示中に保留判定が来た場合、connect の出口が判定を消さないこと。
  it('keeps a withhold that lands while the permission prompt is open', async () => {
    const mine = fakeHandle('ai_coding', { query: 'prompt' });
    const store = fakeStore(mine);
    let releaseRequest!: (state: PermissionState) => void;
    const requestGate = new Promise<PermissionState>((resolve) => {
      releaseRequest = resolve;
    });
    vi.mocked(mine.requestPermission).mockImplementation(() => requestGate);
    const common = {
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render(common);
    await h.flush();
    await h.flush();
    // Raw promise: an open act around the parked connect would defer the
    // rerender's effects past the exit write and mask the clobber.
    // 日本語
    // 生の Promise のまま扱う: 待機中の connect を act で包むと、rerender の effect が
    // 出口での書き込みより後に遅延され、上書きの不具合が隠れてしまう。
    const connecting = h.get().connect();
    await h.flush();
    h.rerender({ ...common, withheldBlocker: 'workspace-ineligible' });
    await h.flush();
    await act(async () => {
      releaseRequest('prompt');
      await Promise.resolve();
    });
    await act(async () => {
      await connecting;
    });
    await h.flush();
    // The re-armed-gesture exit must not erase the deployment verdict.
    // 日本語: ジェスチャー待ちを再設定する出口は、デプロイ側の判定を消してはならない。
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】ピッカー表示中に保留判定が来た場合、ピッカー失敗の出口が判定を消さないこと。
  it('keeps a withhold that lands while the picker is open', async () => {
    const mine = fakeHandle('ai_coding', { query: 'denied' });
    const store = fakeStore(mine);
    let rejectPicker!: (err: Error) => void;
    const pickerGate = new Promise<FileSystemDirectoryHandle>((_r, reject) => {
      rejectPicker = reject;
    });
    const common = {
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => pickerGate),
      store,
    };
    const h = render(common);
    await h.flush();
    await h.flush();
    // Raw promise: an open act around the parked connect would defer the
    // rerender's effects past the exit write and mask the clobber.
    // 日本語
    // 生の Promise のまま扱う: 待機中の connect を act で包むと、rerender の effect が
    // 出口での書き込みより後に遅延され、上書きの不具合が隠れてしまう。
    const connecting = h.get().connect();
    await h.flush();
    h.rerender({ ...common, withheldBlocker: 'workspace-ineligible' });
    await h.flush();
    await act(async () => {
      rejectPicker(new DOMException('Blocked by policy', 'SecurityError'));
    });
    await act(async () => {
      await connecting;
    });
    await h.flush();
    // The picker-failure exit must not erase the deployment verdict.
    // 日本語: ピッカー失敗の出口は、デプロイ側の判定を消してはならない。
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】セッション切り替えの再バインドが待機中に、connect が新しいフォルダ（gamma）を
  // バインドしたら、待機していた続きがそれを巻き戻さないこと。
  it('keeps a connect that binds a new grant while a rebind is parked', async () => {
    const alpha = fakeHandle('alpha', { query: 'granted' });
    const perms = { query: 'granted' as PermissionState };
    alpha.queryPermission = vi.fn(async () => perms.query);
    const store = fakeStore(alpha);
    const gamma = fakeHandle('gamma', { query: 'granted' });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => gamma),
      store,
    });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // Park the session-switch rebind on its first store read.
    // 日本語: セッション切り替えの再バインドを、最初のストア読み込みで待機させる。
    const realLoad = store.load.bind(store);
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    let gated = false;
    store.load = () => {
      if (!gated) {
        gated = true;
        return loadGate.then(() => realLoad());
      }
      return realLoad();
    };
    perms.query = 'denied';
    h.rerender({ sessionId: 'session-2' });
    await h.flush();

    // Inside that window the user reconnects and picks a new directory.
    // 日本語: その隙間でユーザーが再接続し、新しいフォルダを選ぶ。
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(2);
    expect(h.get().status.rootName).toBe('gamma');

    // The parked continuation must not roll the new grant back, or its
    // latch refuses every later revoke of the record it never named.
    // 日本語
    // 待機していた続きの処理は新しい付与を巻き戻してはならない。さもないとそのラッチが、
    // 自分が名前を表示したことのない記録に対する以降の取り消しをすべて拒否してしまう。
    await act(async () => {
      releaseLoad();
      await Promise.resolve();
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(2);
    expect(h.get().status.rootName).toBe('gamma');
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】セッション無しで restore が記録をバインドした場合も（ブリッジは作られなくても）、
  // 待機中の再バインドの続きを無効化し、古いハンドルへ巻き戻さないこと。
  it('invalidates a parked rebind when restore binds the record without a session', async () => {
    const mine = fakeHandle('mine', { query: 'granted' });
    const store = fakeStore(mine);
    const h = render({
      sessionId: undefined,
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    });
    await h.flush();
    await h.flush();
    // The record bound, but with no session nothing built a bridge.
    // 日本語: 記録はバインドされたが、セッションが無いのでブリッジは何も構築されていない。
    expect(h.get().status).toEqual({
      phase: 'needs-session',
      blocker: null,
      rootName: 'mine',
    });
    expect(h.sockets).toHaveLength(0);

    // A peer's different-entry record lands; park the rebind effect on the
    // permission re-check of the in-memory handle.
    // 日本語
    // 他者の別エントリの記録が入る。再バインド effect を、メモリ上のハンドルに対する
    // 許可の再確認で待機させる。
    const peer = fakeHandle('peer', { query: 'granted' });
    await store.save(peer);
    let releaseQuery!: (state: PermissionState) => void;
    const queryGate = new Promise<PermissionState>((resolve) => {
      releaseQuery = resolve;
    });
    mine.queryPermission = vi.fn(() => queryGate);
    h.rerender({ withheldBlocker: 'workspace-resolving' });
    await h.flush();
    h.rerender({ withheldBlocker: undefined });
    await h.flush();
    await h.flush();

    // restore() re-binds the record's own handle; with no session the bind
    // stops at needs-session and never reaches a bridge build, but it must
    // still invalidate the parked continuation.
    // 日本語
    // restore() は記録自身のハンドルを再バインドする。セッションが無いのでバインドは
    // needs-session で止まりブリッジ構築には至らないが、それでも待機中の続きの処理は無効化しなければならない。
    expect(h.get().status).toEqual({
      phase: 'needs-session',
      blocker: null,
      rootName: 'peer',
    });

    // Resuming the parked rebind must not roll the bind — and the panel —
    // back to the replaced in-memory handle.
    // 日本語
    // 待機していた再バインドを再開しても、バインド —— そしてパネル —— を
    // 置き換えられたメモリ上のハンドルへ巻き戻してはならない。
    await act(async () => {
      releaseQuery('granted');
      await Promise.resolve();
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'needs-session',
      blocker: null,
      rootName: 'peer',
    });
    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】他者が記録を上書きした後に決定的な保留判定が来ても、パネルはこのマウントが
  // 実際にバインドした名前を表示し続けること。
  it('keeps the bound name when a hard verdict lands over a peer record', async () => {
    const mine = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    expect(h.get().status.rootName).toBe('ai_coding');

    // A peer overwrites the single record slot; a hard verdict then withholds
    // the entry. The panel keeps the name this mount actually bound — the
    // record's name is a directory this tab never picked nor served.
    // 日本語
    // 他者が 1 つしかない記録の枠を上書きし、その後、決定的な判定がエントリを保留する。
    // パネルはこのマウントが実際にバインドした名前を表示し続ける —— 記録の名前は、
    // このタブが選んだことも提供したこともないフォルダのものだから。
    const foreign = fakeHandle('peer_dir', { query: 'granted' });
    await store.save(foreign);
    h.rerender({
      ...common,
      sessionId: 'session-1',
      withheldBlocker: 'workspace-ineligible',
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toEqual({
      phase: 'unavailable',
      blocker: 'workspace-ineligible',
      rootName: 'ai_coding',
    });
    h.unmount();
  });

  // 【補足】セッション切り替え時（restore は再実行されず再バインド effect だけが走る）にも、
  // 同名の他者記録を同一性で見分けてラッチし、切断で消さないこと。
  it('latches a same-named foreign record across a session switch', async () => {
    const mine = fakeHandle('project', { query: 'granted' });
    const store = fakeStore(mine);
    const common = {
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => mine),
      store,
    };
    const h = render({ ...common, sessionId: 'session-1' });
    await h.flush();
    await h.flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await h.flush();
    expect(h.get().status.phase).toBe('connected');

    // A peer overwrites the single record slot with its own directory of the
    // same basename: only entry identity can tell them apart, and a session
    // switch re-runs the rebind effect without re-running restore(), so the
    // latch has to be set there.
    // 日本語
    // 他者が 1 つしかない記録の枠を同じ名前の自分のフォルダで上書きする: 両者を区別できるのは
    // エントリの同一性だけであり、セッション切り替えは restore() を再実行せずに再バインド effect
    // だけを再実行するので、ラッチはそこで立てる必要がある。
    const foreign = fakeHandle('project', { query: 'granted' });
    await store.save(foreign);
    h.rerender({ ...common, sessionId: 'session-2' });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(2);

    await act(async () => {
      await h.get().disconnect();
    });
    expect(store.clears).toBe(0);
    expect(await store.load()).toBe(foreign);
    h.unmount();
  });

  // 【補足】ピッカー分岐が保存をコミットした直後（connect がまだ何も記録していない隙間）に
  // 切断が来た場合、その記録は自分のものとして消すこと（他者のものとラッチしない）。
  it('clears a record the picker arm committed while disconnect landed', async () => {
    const docs = fakeHandle('docs', { query: 'denied' });
    const photos = fakeHandle('photos', { query: 'granted' });
    const store = fakeStore(docs);
    // Real IndexedDB serializes transactions: a load() that begins while a
    // save is in flight resolves only after that save commits. The fake must
    // too, or the revoke would read the pre-pick record and the window this
    // pins never opens. The commit itself lands when the save is called;
    // only its acknowledgement waits for the gate, so a disconnect can land
    // after the commit and before the connect stamps anything.
    // 日本語
    // 本物の IndexedDB はトランザクションを直列化する: save の実行中に始まった load() は、
    // その save がコミットされた後でしか resolve されない。偽物も同じでなければならない。さもないと
    // 取り消しがピック前の記録を読んでしまい、このテストが固定したい隙間が決して開かない。
    // コミット自体は save 呼び出し時に行われ、その完了通知（acknowledgement）だけがゲートを待つ。
    // そのため、コミット後かつ connect が何かを記録する前に切断が来られる。
    let commitSave!: () => void;
    let inFlight: Promise<unknown> = Promise.resolve();
    const realSave = store.save.bind(store);
    const realLoad = store.load.bind(store);
    store.save = (handle) => {
      void realSave(handle);
      const gate = new Promise<void>((resolve) => {
        commitSave = resolve;
      });
      inFlight = inFlight.then(() => gate);
      return inFlight.then(() => true);
    };
    store.load = () => inFlight.then(() => realLoad());
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => photos),
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status).toMatchObject({
      phase: 'needs-gesture',
      rootName: 'docs',
    });
    // The picker closes and connect() parks inside the in-flight save; the
    // Disconnect click lands in that window, while the mount's named grant
    // is still the pre-pick record and the bind has stamped nothing yet.
    // 日本語
    // ピッカーが閉じ、connect() は実行中の save の中で待機する。その隙間に Disconnect の
    // クリックが来る。このときマウントが名前を表示している付与はまだピック前の記録で、
    // バインドはまだ何も記録していない。
    const pendingConnect = act(async () => {
      await h.get().connect();
    });
    for (let i = 0; i < 8 && typeof commitSave !== 'function'; i += 1) {
      await h.flush();
    }
    expect(typeof commitSave).toBe('function');
    const pendingDisconnect = act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    await act(async () => {
      commitSave();
      await Promise.resolve();
      await Promise.resolve();
    });
    await pendingDisconnect;
    await pendingConnect;
    await h.flush();
    // The record is this mount's own committed pick, not a peer's: the
    // revoke must clear it instead of latching it foreign over the stale
    // pre-click name.
    // 日本語
    // 記録は他者のものではなく、このマウント自身がコミットしたピック: 取り消しは、古い
    // クリック前の名前を根拠に「他者のもの」とラッチするのではなく、それを消さなければならない。
    expect(store.clears).toBe(1);
    expect(await store.load()).toBeUndefined();
    h.unmount();
  });

  // 【補足】未許可（prompt）のハンドルは、セッション切り替えでブリッジを開始しないこと。
  // その後のクリック（ジェスチャー）では、クリック時点のセッション（session-2）に登録すること。
  it('does not start a bridge from an ungranted handle on session switch', async () => {
    const handle = fakeHandle('ai_coding', {
      query: 'prompt',
      request: 'granted',
    });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    // Rebinding must not promote a handle the browser has not granted: the
    // registration would succeed and every tool call would then fail.
    // 日本語
    // 再バインドで、ブラウザが許可していないハンドルを昇格させてはならない:
    // 登録自体は成功し、その後のツール呼び出しがすべて失敗することになる。
    h.rerender({ sessionId: 'session-2' });
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');
    expect(h.sockets).toHaveLength(0);

    // The gesture path still binds to the session active at click time.
    // 日本語: ジェスチャー経路では、クリック時点で有効なセッションにバインドされる。
    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    h.sockets[0]!.emitOpen();
    h.sockets[0]!.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await h.flush();
    expect(h.sockets[0]!.framesOfType('mcp_register')).toEqual([
      { type: 'mcp_register', server: 'local-files', sessionId: 'session-2' },
    ]);
    h.unmount();
  });

  // 【補足】保存済み付与が denied なら、それには手を付けずピッカーで新しいフォルダを選ばせること。
  it('leaves a denied grant alone and asks for a fresh pick', async () => {
    const stored = fakeHandle('old', { query: 'denied' });
    const fresh = fakeHandle('new', { query: 'granted' });
    const pick = vi.fn(async () => fresh);
    const store = fakeStore(stored);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.get().status.phase).toBe('needs-gesture');

    await act(async () => {
      await h.get().connect();
    });
    await h.flush();
    expect(pick).toHaveBeenCalledOnce();
    expect(store.saves).toEqual([fresh]);
    h.unmount();
  });
});

// 【補足】後始末（teardown）系: 切断・二重クリック・アンマウント・競合時に
// ソケットやダイアログが漏れないことを検証する。
describe('useLocalFilesBridge teardown', () => {
  // 【補足】disconnect() はソケットを閉じ（daemon 側の登録解除の合図）、保存済み付与も消すこと。
  it('disconnect closes the socket and forgets the stored grant', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const store = fakeStore(handle);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store,
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);

    await act(async () => {
      await h.get().disconnect();
    });
    await h.flush();
    expect(h.sockets[0]!.closeCount).toBe(1);
    expect(store.clears).toBe(1);
    expect(h.get().status.phase).toBe('idle');
    h.unmount();
  });

  // 【補足】Connect のダブルクリックでピッカーが 1 つしか開かないこと。
  it('opens one picker when connect is clicked twice', async () => {
    let release!: (handle: FileSystemDirectoryHandle) => void;
    const gate = new Promise<FileSystemDirectoryHandle>((resolve) => {
      release = resolve;
    });
    const pick = vi.fn(async () => gate);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store: fakeStore(),
    });
    await h.flush();

    const first = act(async () => {
      await h.get().connect();
    });
    await act(async () => {
      await h.get().connect();
    });
    // A double click must not open two native dialogs and race two bridges.
    // 日本語: ダブルクリックでネイティブダイアログを 2 つ開き、2 つのブリッジを競合させてはならない。
    expect(pick).toHaveBeenCalledOnce();

    release(fakeHandle('ai_coding', { query: 'granted' }));
    await first;
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    h.unmount();
  });

  // 【補足】ピッカー表示中に画面が破棄（アンマウント）されたら、その後で選択が完了しても
  // ブリッジを開始しないこと（世代（generation）ガード）。
  it('never starts a bridge for a connect that outlives the view', async () => {
    let release!: (handle: FileSystemDirectoryHandle) => void;
    const gate = new Promise<FileSystemDirectoryHandle>((resolve) => {
      release = resolve;
    });
    const pick = vi.fn(async () => gate);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store: fakeStore(),
    });
    await h.flush();

    const pending = act(async () => {
      await h.get().connect();
    });
    // The user navigates away while the native picker is still open.
    // 日本語: ネイティブのピッカーが開いたまま、ユーザーが画面を離れる。
    h.unmount();
    release(fakeHandle('ai_coding', { query: 'granted' }));
    await pending;

    // Without the generation guard this opened a socket nobody could close,
    // holding the directory grant after the view was gone.
    // 日本語
    // 世代ガードが無いと、ここで誰も閉じられないソケットが開き、
    // View が消えた後もフォルダの付与を保持し続けてしまう。
    expect(h.sockets).toHaveLength(0);
  });

  // 【補足】ピッカー表示中に切断されたら、その後で選択が完了しても接続しないこと。
  it('drops a connect that races a disconnect', async () => {
    let release!: (handle: FileSystemDirectoryHandle) => void;
    const gate = new Promise<FileSystemDirectoryHandle>((resolve) => {
      release = resolve;
    });
    const pick = vi.fn(async () => gate);
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(pick),
      store: fakeStore(),
    });
    await h.flush();

    const pending = act(async () => {
      await h.get().connect();
    });
    await act(async () => {
      await h.get().disconnect();
    });
    release(fakeHandle('ai_coding', { query: 'granted' }));
    await pending;
    await h.flush();

    expect(h.sockets).toHaveLength(0);
    expect(h.get().status.phase).toBe('idle');
    h.unmount();
  });

  // 【補足】アンマウント時にブリッジを停止し、ソケットが画面より長生きしないこと。
  it('stops the bridge on unmount so no socket outlives the view', async () => {
    const handle = fakeHandle('ai_coding', { query: 'granted' });
    const h = render({
      sessionId: 'session-1',
      baseUrl: 'https://daemon.example/',
      win: secureWindow(async () => handle),
      store: fakeStore(handle),
    });
    await h.flush();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    h.unmount();
    expect(h.sockets[0]!.closeCount).toBe(1);
  });
});

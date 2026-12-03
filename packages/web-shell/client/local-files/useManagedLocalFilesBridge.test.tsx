// @vitest-environment jsdom
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as nodeFetch } from 'undici';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useManagedLocalFilesBridge.ts（Managed モードの「ローカルファイル連携」React フック）のテスト。
// このフックは、ブラウザの File System Access API でユーザーが選んだローカルフォルダーを、サーバー側の
// AI エージェントから MCP ツールとして使えるようにする橋渡し（bridge）を管理する。呼び出し元は
// components/ManagedLocalFilesControl.tsx の「接続 / 切断 / フォルダー変更」ボタン。
// 流れ:
// 1. フォルダーの利用許可（grant）を取得する。保存済みハンドル（IndexedDB の directory-handle-store）があり
//    権限が残っていれば再利用し、無ければフォルダー選択ダイアログ（picker）を開く
// 2. コントロールプレーンへ HTTP で register し、SSE（requests/stream）で届くツール要求に
//    POST（responses）で応答する（ManagedClientFilesBridge）
// 3. 切断・タブを閉じる（pagehide）・セッション切替で unregister する
// テストでは node:http で本物の HTTP サーバー（startPeer）を立ててコントロールプレーンを模擬し、
// ブラウザ専用 API（picker・権限・IndexedDB・LocalDirectory）はモックに置き換えている。
//
// fakeHandle: 選択されたフォルダーを表す偽の FileSystemDirectoryHandle。
// isSameEntry（同じフォルダーかの判定）は参照の同一性で判定する。
// 【補足】`as unknown as 型` は、形の合わないオブジェクトを無理やりその型として扱う二段キャスト（テスト用の手抜き）。
const fakeHandle = {
  name: 'my-dir',
  isSameEntry: async (other: unknown) => other === fakeHandle,
} as unknown as FileSystemDirectoryHandle;

// ブラウザが File System Access API に対応している（阻害要因 blocker なし）ことにする。
vi.mock('./capabilities.js', () => ({
  detectLocalFilesCapability: () => ({ blocker: null }),
}));
// picker は常に fakeHandle を返し、権限状態は既定で 'prompt'（未許可・確認が必要）とする。
vi.mock('./pick-directory.js', () => ({
  pickDirectoryHandle: vi.fn(async () => ({
    kind: 'picked',
    handle: fakeHandle,
  })),
  ensureReadwritePermission: vi.fn(async () => ({
    state: 'prompt',
    requested: false,
  })),
}));
// 許可済みハンドルの保存先（IndexedDB）のモック。save / load / clear の呼び出しをテストで検査する。
const storeSpies = vi.hoisted(() => ({
  save: vi.fn(async () => true),
  load: vi.fn(async () => undefined as unknown as FileSystemDirectoryHandle),
  clear: vi.fn(async () => true),
}));
vi.mock('./directory-handle-store.js', () => ({
  createDirectoryHandleStore: () => storeSpies,
}));
// Capture WHICH handle each registration serves: both fixtures can share a
// basename, so bookkeeping alone cannot tell a rebuild onto the new entry
// from one onto the old handle.
// 各登録（registration）が「どのハンドル」を提供しているかを記録する: 2 つのフィクスチャは同じ basename
// （フォルダー名）を持ちうるので、件数などの記録だけでは「新しいエントリへの再構築」と
// 「古いハンドルへの再構築」を区別できない。
const localDirectorySpy = vi.hoisted(() => ({
  handles: [] as unknown[],
}));
vi.mock('./local-directory.js', () => ({
  LocalDirectory: class {
    constructor(handle: unknown) {
      localDirectorySpy.handles.push(handle);
    }
    get name() {
      return 'my-dir';
    }
  },
}));

// 【補足】vi.mock は巻き上げられるので、ここでの import はモック適用済みのモジュールを読み込む。
import { useManagedLocalFilesBridge } from './useManagedLocalFilesBridge.js';
import {
  ensureReadwritePermission,
  pickDirectoryHandle,
} from './pick-directory.js';
import type { ManagedFetch } from './managed-client-files-bridge.js';

// jsdom の fetch ではなく、Node の undici の fetch で実際にローカル HTTP サーバーへ通信する。
const peerFetch = ((url: string, init?: RequestInit) =>
  nodeFetch(url, init)) as unknown as ManagedFetch;

// コントロールプレーン（Managed のサーバー側）を模擬するローカル HTTP サーバーを起動する。
// - unregisterGate: 指定すると、unregister への応答をその Promise が解決するまで保留する（競合の再現用）
// 戻り値: server、baseUrl、受け取った unregister の記録、現在登録中の connectionId を返す関数。
function startPeer(unregisterGate?: Promise<void>): Promise<{
  server: Server;
  baseUrl: string;
  unregistered: Array<{ connectionId?: string }>;
  registeredConnectionId: () => string | undefined;
}> {
  // Like the real control plane: register blocks on the discovery the
  // browser drain answers; the stream pushes tools/list on open.
  // 本物のコントロールプレーンと同様に: register は、ブラウザ側の処理（drain）が応答するツール探索
  // （discovery）を待ってブロックする。ストリームは開いた直後に tools/list を送ってくる。
  // 【補足】つまり register の応答は、ブラウザが SSE で届いた tools/list に /responses で答えた後にやっと返る。
  let binding:
    | { generation: number; state: string; connectionId?: string }
    | undefined;
  const unregistered: Array<{ connectionId?: string }> = [];
  let resolveRegister: (() => void) | undefined;
  const registerDone = new Promise<void>((resolve) => {
    resolveRegister = resolve;
  });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const path = req.url ?? '';
      // register: 登録内容（binding）を記録し、tools/list への応答が届く（registerDone）まで応答を保留する。
      if (path.endsWith('/client-files/register')) {
        const parsed = body
          ? (JSON.parse(body) as Record<string, unknown>)
          : {};
        binding = {
          generation: 1,
          state: 'active',
          connectionId: parsed.connectionId as string | undefined,
        };
        await registerDone;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generation: 1,
            toolCount: 2,
            connectionId: parsed.connectionId,
          }),
        );
        return;
      }
      // status: 登録状態の問い合わせ。
      if (path.endsWith('/client-files/status')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!binding) {
          res.end('');
          return;
        }
        // Mirror the server's ownership gate: the generation/identity is echoed
        // only to a caller that proves it knows the registration identity.
        // サーバーの所有権ゲートを再現する: generation / 識別情報は、登録の識別情報（connectionId）を
        // 知っていることを証明した呼び出し元にだけ返される。
        const parsed = body
          ? (JSON.parse(body) as Record<string, unknown>)
          : {};
        const owned =
          parsed.connectionId !== undefined &&
          parsed.connectionId === binding.connectionId;
        res.end(
          JSON.stringify(
            owned
              ? { ...binding, owned: true }
              : { state: binding.state, owned: false },
          ),
        );
        return;
      }
      // requests/stream: SSE（text/event-stream）を開き、すぐに tools/list の JSON-RPC 要求を 1 件送る。
      if (path.endsWith('/client-files/requests/stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': open\n\n');
        res.write(
          `event: request\ndata: ${JSON.stringify({
            requestId: 'd1',
            payloadJson: JSON.stringify({
              jsonrpc: '2.0',
              id: 'd1',
              method: 'tools/list',
            }),
          })}\n\n`,
        );
        return;
      }
      // responses: ブラウザからの応答を受け取ったら、保留中の register を完了させる。
      if (path.endsWith('/client-files/responses')) {
        resolveRegister?.();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ settled: true }));
        return;
      }
      // unregister: 呼び出しを記録し、（ゲート指定時は待ってから）登録を closed にする。
      if (path.endsWith('/client-files/unregister')) {
        const parsed = body
          ? (JSON.parse(body) as Record<string, unknown>)
          : {};
        unregistered.push({
          connectionId: parsed.connectionId as string | undefined,
        });
        if (unregisterGate) await unregisterGate;
        if (binding) binding.state = 'closed';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ registered: false }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  // ポート 0 を指定して空きポートで待ち受け、実際のポート番号から baseUrl を組み立てる。
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}/api/agent/web-shell/v1`,
        unregistered,
        registeredConnectionId: () => binding?.connectionId,
      });
    });
  });
}

describe('useManagedLocalFilesBridge', () => {
  const servers: Server[] = [];

  // 各テスト後に HTTP サーバーを閉じ、モックを既定状態に戻す。
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    // clearAllMocks keeps implementations AND once queues, so a leaked
    // mockResolvedValue feeds the next test's restore() a stale handle and
    // masks identity mutations. Reset fully, then re-establish the factory
    // defaults (a bare resetAllMocks would leave save resolving undefined).
    // clearAllMocks は実装も once キュー（mockResolvedValueOnce 等）も残すので、漏れた mockResolvedValue が
    // 次のテストの restore() に古いハンドルを渡し、識別情報の変化を覆い隠してしまう。完全にリセットしてから、
    // ファクトリーの既定値を設定し直す（単なる resetAllMocks だと save が undefined を返すままになる）。
    vi.mocked(pickDirectoryHandle).mockReset();
    vi.mocked(pickDirectoryHandle).mockImplementation(async () => ({
      kind: 'picked',
      handle: fakeHandle,
    }));
    vi.mocked(ensureReadwritePermission).mockReset();
    vi.mocked(ensureReadwritePermission).mockResolvedValue({
      state: 'prompt',
      requested: false,
    });
    storeSpies.save.mockReset();
    storeSpies.save.mockResolvedValue(true);
    storeSpies.load.mockReset();
    storeSpies.load.mockResolvedValue(
      undefined as unknown as FileSystemDirectoryHandle,
    );
    storeSpies.clear.mockReset();
    storeSpies.clear.mockResolvedValue(true);
    localDirectorySpy.handles.length = 0;
  });

  // picker 経由で接続し、ツール数（2）とフォルダー名が status に反映され、切断で idle に戻ること。
  // 【補足】renderHook はフックをテスト用コンポーネント内で実行し、result.current で最新の戻り値を参照させる。
  // waitFor は条件が満たされるまで繰り返し確認する非同期待機。
  it('connects through the picker and reports the tool count', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(result.current.status.toolCount).toBe(2);
    expect(result.current.status.rootName).toBe('my-dir');
    await act(async () => {
      await result.current.disconnect();
    });
    expect(result.current.status.phase).toBe('idle');
  });

  // セッションを切り替えたら、ローカルファイル連携の状態がリセット（idle）されること。
  it('resets the local-files status when switching Sessions', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result, rerender } = renderHook(
      ({ sessionId }) =>
        useManagedLocalFilesBridge({
          sessionId,
          baseUrl: peer.baseUrl,
          fetch: peerFetch,
          win: fakeWin,
        }),
      { initialProps: { sessionId: 'session-A' } },
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    // The control is reused across Sessions without a key: switching must not
    // keep Session A's connected state, which would hide Connect for Session B.
    // このコントロールは key なしでセッション間で再利用される: 切り替え時にセッション A の接続済み状態を
    // 持ち越すと、セッション B の「接続」ボタンが隠れてしまう。
    rerender({ sessionId: 'session-B' });
    await waitFor(() => expect(result.current.status.phase).toBe('idle'));
  });

  // セッションが無ければ接続しないこと。
  it('does not connect without a session', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: undefined,
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });
    expect(result.current.status.phase).not.toBe('connected');
  });

  // 切断すると保存済みの許可を解放（store.clear）し、次の接続で再び picker が開くこと。
  it('disconnect releases the grant so the picker is reached again', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalledTimes(1);
    // The origin-scoped slot still holds this mount's own directory, so
    // Disconnect may release it.
    // オリジン単位の保存スロットにはまだこのマウント自身のフォルダーが入っているので、切断時にそれを解放してよい。
    storeSpies.load.mockResolvedValue(fakeHandle);
    await act(async () => {
      await result.current.disconnect();
    });
    expect(storeSpies.clear).toHaveBeenCalled();
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalledTimes(2);
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // 別タブが同じ保存スロットに「別のフォルダー」を保存し直していた場合、このタブの切断でそれを消さないこと。
  it('disconnect leaves a peer tab’s different-directory grant in the shared slot', async () => {
    // The grant slot is origin-scoped (one record for every tab). A peer tab
    // re-granted a DIFFERENT directory into it; this tab's Disconnect must not
    // delete that peer's grant. A blind store.clear() (the pre-fix behavior)
    // turns this red.
    // 許可の保存スロットはオリジン単位（全タブで 1 レコード）である。別タブが「別の」フォルダーを
    // そこに許可し直した。このタブの切断は、その別タブの許可を削除してはならない。
    // 無条件の store.clear()（修正前の挙動）だとこのテストは赤になる。
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    // A peer tab overwrote the shared slot with a different directory entry. （別タブが共有スロットを別のフォルダーで上書きした）
    const peerHandle = {
      name: 'peer-dir',
      isSameEntry: async (other: unknown) => other === peerHandle,
    } as unknown as FileSystemDirectoryHandle;
    storeSpies.load.mockResolvedValue(peerHandle);
    await act(async () => {
      await result.current.disconnect();
    });
    expect(result.current.status.phase).toBe('idle');
    expect(storeSpies.clear).not.toHaveBeenCalled();
  });

  // 置き換えられた古い bridge の「stopped」通知が遅れて届いても、新しい bridge の接続状態を上書きしないこと。
  it('a superseded bridge’s late stopped does not overwrite the live status', async () => {
    let releaseUnregister!: () => void;
    const unregisterGate = new Promise<void>((resolve) => {
      releaseUnregister = resolve;
    });
    const peer = await startPeer(unregisterGate);
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    // Retry while the old bridge's unregister is held: its disconnect() emits
    // `stopped` only after that awaited POST, which must not clobber the new
    // bridge's status once the retry reaches connected.
    // 古い bridge の unregister を保留している間に再試行する: その disconnect() は、await している POST の後で
    // 初めて `stopped` を通知する。再試行が connected に達した後で、それが新しい bridge の状態を壊してはならない。
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    releaseUnregister();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(result.current.status.phase).toBe('connected');
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // タブを閉じる（pagehide イベント）と、コントロールプレーン上の登録が unregister されること。
  it('unregisters the binding on pagehide', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const listeners = new Map<string, () => void>();
    const fakeWin = {
      location: { origin: 'http://localhost' },
      addEventListener: (event: string, handler: () => void) =>
        listeners.set(event, handler),
      removeEventListener: (event: string) => listeners.delete(event),
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(listeners.has('pagehide')).toBe(true);
    expect(peer.unregistered).toHaveLength(0);
    await act(async () => {
      listeners.get('pagehide')?.();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('idle'));
    // The title's contract is that a closed tab releases the control-plane
    // binding, not merely that the local panel resets: observe the actual
    // unregister POST carrying the owned registration identity.
    // テスト名の約束は「閉じたタブがコントロールプレーンの登録を解放すること」であり、単にローカルの
    // パネルがリセットされることではない: 所有している登録の識別情報を載せた unregister POST を実際に観測する。
    await waitFor(() => expect(peer.unregistered).toHaveLength(1));
    expect(peer.unregistered[0].connectionId).toBe(
      peer.registeredConnectionId(),
    );
    expect(peer.unregistered[0].connectionId).toBeTruthy();
  });

  // 接続処理中に再度 connect() が呼ばれても無視すること（再入防止）。
  it('ignores a re-entrant connect while one is already in flight', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    // Two rapid Connect clicks: the second must be a no-op while the first is
    // in flight, not a second picker/registration racing the bridge ref.
    // 「接続」を素早く 2 回クリック: 1 回目の処理中は 2 回目を何もしない（no-op）ようにしなければならない。
    // 2 回目の picker / 登録が bridge の参照を奪い合って競合してはならない。
    act(() => {
      void result.current.connect();
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalledTimes(1);
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // picker を開いている間にコンポーネントがアンマウントされたら、その後フォルダーが選ばれても
  // 許可の保存も登録も行わないこと。
  it('does not register when unmounted while the picker is open', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    let registerCalls = 0;
    // register の呼び出し回数を数えるための fetch ラッパー。
    const countingFetch = ((url: string, init?: RequestInit) => {
      if (String(url).endsWith('/client-files/register')) registerCalls += 1;
      return nodeFetch(url, init);
    }) as unknown as ManagedFetch;
    // picker の結果を手動で返せるようにする（ダイアログを開いたままの状態を再現）。
    // 【補足】`let x!:` の `!` は「後で必ず代入される」と型チェッカーに伝える指定。
    let releasePicker!: (value: {
      kind: 'picked';
      handle: FileSystemDirectoryHandle;
    }) => void;
    const pickerGate = new Promise<{
      kind: 'picked';
      handle: FileSystemDirectoryHandle;
    }>((resolve) => {
      releasePicker = resolve;
    });
    vi.mocked(pickDirectoryHandle).mockImplementationOnce(
      () => pickerGate as ReturnType<typeof pickDirectoryHandle>,
    );
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result, unmount } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: countingFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    // The picker is still open; unmounting bumps the generation so the parked
    // connect() must bail before saving a grant or registering a bridge.
    // picker はまだ開いている。アンマウントで世代番号（generation）が進むので、保留中の connect() は
    // 許可を保存したり bridge を登録したりする前に処理を打ち切らなければならない。
    unmount();
    releasePicker({ kind: 'picked', handle: fakeHandle });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(registerCalls).toBe(0);
    expect(storeSpies.save).not.toHaveBeenCalled();
  });

  // picker を開いている間にタブが閉じられた（pagehide）場合も、登録や許可の保存をしないこと。
  it('does not register when pagehide fires while the picker is open', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    let registerCalls = 0;
    const countingFetch = ((url: string, init?: RequestInit) => {
      if (String(url).endsWith('/client-files/register')) registerCalls += 1;
      return nodeFetch(url, init);
    }) as unknown as ManagedFetch;
    let releasePicker!: (value: {
      kind: 'picked';
      handle: FileSystemDirectoryHandle;
    }) => void;
    const pickerGate = new Promise<{
      kind: 'picked';
      handle: FileSystemDirectoryHandle;
    }>((resolve) => {
      releasePicker = resolve;
    });
    vi.mocked(pickDirectoryHandle).mockImplementationOnce(
      () => pickerGate as ReturnType<typeof pickDirectoryHandle>,
    );
    const listeners = new Map<string, () => void>();
    const fakeWin = {
      location: { origin: 'http://localhost' },
      addEventListener: (event: string, handler: () => void) =>
        listeners.set(event, handler),
      removeEventListener: (event: string) => listeners.delete(event),
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: countingFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    // The picker is still open; closing the tab must bump the generation (like
    // disconnect and the session cleanup) so the parked connect() bails before
    // saving a grant or registering a binding the pagehide tried to release.
    // picker はまだ開いている。タブを閉じたら（disconnect やセッションのクリーンアップと同様に）世代番号を
    // 進めなければならない。そうすれば保留中の connect() は、許可を保存したり、pagehide が解放しようとした
    // 登録を作ったりする前に打ち切られる。
    act(() => {
      listeners.get('pagehide')?.();
    });
    releasePicker({ kind: 'picked', handle: fakeHandle });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(registerCalls).toBe(0);
    expect(storeSpies.save).not.toHaveBeenCalled();
  });

  // 別タブが切断して保存済みの許可が消えていたら、保持中のハンドルを捨てて picker を開くこと。
  it('reaches the picker when a peer tab disconnected the stored grant', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    vi.mocked(ensureReadwritePermission).mockResolvedValue({
      state: 'granted',
      requested: false,
    });
    storeSpies.load.mockResolvedValue(fakeHandle);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    // Let the restore retain the granted handle. （復元処理に、許可済みのハンドルを保持させる）
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(vi.mocked(pickDirectoryHandle)).not.toHaveBeenCalled();
    // A peer tab disconnects: the store no longer holds the grant, so Connect
    // must drop the retained handle and reach the picker instead of re-registering.
    // 別タブが切断した: 保存先にはもう許可が無いので、「接続」は保持中のハンドルを捨て、
    // 再登録ではなく picker を開かなければならない。
    storeSpies.load.mockResolvedValue(
      undefined as unknown as FileSystemDirectoryHandle,
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() =>
      expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalled(),
    );
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // 保持中のハンドルの権限が失効していたら、同じクリックのうちに picker を開くこと（2 回クリックさせない）。
  it('reaches the picker in the same click when a retained handle’s permission lapsed', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    vi.mocked(ensureReadwritePermission).mockResolvedValue({
      state: 'granted',
      requested: false,
    });
    storeSpies.load.mockResolvedValue(fakeHandle);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    // Restore retains the granted handle without opening the picker. （復元処理は、picker を開かずに許可済みのハンドルを保持する）
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(vi.mocked(pickDirectoryHandle)).not.toHaveBeenCalled();
    // The grant lapses while the tab stays open. （タブを開いたまま、許可が失効する）
    vi.mocked(ensureReadwritePermission).mockResolvedValue({
      state: 'prompt',
      requested: false,
    });
    act(() => {
      void result.current.connect();
    });
    // The same Connect click must drop the lapsed handle and reach the picker,
    // not silently return and only pick on a second click. Returning early on
    // the lapse (the pre-fix no-op) turns this red.
    // 同じ「接続」クリックで、失効したハンドルを捨てて picker に到達しなければならない。黙って戻り、
    // 2 回目のクリックで初めて選択させるのは不可。失効時に早期リターンする（修正前の何もしない動作）と赤になる。
    await waitFor(() =>
      expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalled(),
    );
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // 保持中の許可が有効なら、通常の接続は picker を開かずにそれを再利用すること。
  it('a plain connect reuses the retained grant without the picker', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    vi.mocked(ensureReadwritePermission).mockResolvedValue({
      state: 'granted',
      requested: false,
    });
    storeSpies.load.mockResolvedValue(fakeHandle);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    // Restore retains the granted handle without opening the picker. （復元処理は、picker を開かずに許可済みのハンドルを保持する）
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(vi.mocked(pickDirectoryHandle)).not.toHaveBeenCalled();
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(vi.mocked(pickDirectoryHandle)).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // forcePicker（「フォルダーを変更」操作）なら、保持中の許可があっても picker を開くこと。
  it('forcePicker opens the picker even with a retained grant', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    vi.mocked(ensureReadwritePermission).mockResolvedValue({
      state: 'granted',
      requested: false,
    });
    storeSpies.load.mockResolvedValue(fakeHandle);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(vi.mocked(pickDirectoryHandle)).not.toHaveBeenCalled();
    // Change directory must open the picker despite the retained grant. Assert
    // the picker run itself, not a second full connection (the disposable
    // peer's single binding races across reconnects).
    // 「フォルダーを変更」は保持中の許可があっても picker を開かなければならない。2 回目の完全な接続ではなく、
    // picker の実行そのものを確認する（使い捨てのモックサーバーは登録を 1 つしか持たず、再接続をまたぐと競合するため）。
    act(() => {
      void result.current.connect({ forcePicker: true });
    });
    await waitFor(() =>
      expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalled(),
    );
    // A successful change must never clear the grant it just persisted. （変更に成功したら、保存したばかりの許可を決して消してはならない）
    expect(storeSpies.clear).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // 接続済みの状態からでも「フォルダーを変更」で picker を再度開けること。
  it('Change directory from the connected phase opens the picker again', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    // Self-contained setup: the first connect goes through the picker (no
    // stored grant), then the retained-grant reuse preconditions are made
    // explicit so the second connect discriminates on forcePicker alone —
    // not on mock implementations leaked from neighbouring tests.
    // 自己完結したセットアップ: 1 回目の接続は picker を経由し（保存済みの許可なし）、その後、保持中の許可を
    // 再利用する前提条件を明示的に整える。こうして 2 回目の接続が forcePicker の有無だけで分岐するようにし、
    // 隣のテストから漏れたモック実装に依存しないようにする。
    storeSpies.load.mockResolvedValue(
      undefined as unknown as FileSystemDirectoryHandle,
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalledTimes(1);
    vi.mocked(ensureReadwritePermission).mockResolvedValue({
      state: 'granted',
      requested: false,
    });
    storeSpies.load.mockResolvedValue(fakeHandle);
    // The affordance only renders while connected. The re-entrancy guard must
    // be scoped to grant acquisition, not held for the bridge's connected
    // lifetime, or this click is a silent no-op (R1-1). Restoring the awaited
    // bridge.connect() makes this go red.
    // このボタンは接続中にだけ表示される。再入防止のガードは許可の取得中だけに限定すべきで、bridge の接続中
    // ずっと保持してはならない。そうしないとこのクリックは黙って何もしない（R1-1）。
    // await した bridge.connect() を元に戻すと、このテストは赤になる。
    act(() => {
      void result.current.connect({ forcePicker: true });
    });
    await waitFor(() =>
      expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalledTimes(2),
    );
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // 「フォルダーを変更」で新しいハンドルの保存（save）が失敗した場合、変更全体を取り消し、
  // 既存の bridge を維持したまま 'repick-failed' を返すこと（呼び出し側はこれでエラー通知を出す）。
  it('a soft-failed save on Change directory keeps the live bridge and reports repick-failed', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    storeSpies.load.mockResolvedValue(
      undefined as unknown as FileSystemDirectoryHandle,
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    const firstId = peer.registeredConnectionId();
    storeSpies.load.mockResolvedValue(fakeHandle);
    storeSpies.save.mockResolvedValueOnce(false);
    const newHandle = {
      name: 'new-dir',
      isSameEntry: async (other: unknown) => other === newHandle,
    } as unknown as FileSystemDirectoryHandle;
    vi.mocked(pickDirectoryHandle).mockImplementationOnce(async () => ({
      kind: 'picked',
      handle: newHandle,
    }));
    let outcome: { kind: 'repick-failed' } | undefined;
    await act(async () => {
      outcome = await result.current.connect({ forcePicker: true });
    });
    // The change is rejected wholesale: the live bridge keeps serving the old
    // directory, the record keeps holding it, and the handler gets the toast
    // discriminant. Persisting the new handle must have been attempted.
    // 変更はまるごと拒否される: 稼働中の bridge は古いフォルダーを提供し続け、保存レコードも古いままで、
    // ハンドラーには通知（toast）用の判別値が返る。新しいハンドルの保存は試行されていなければならない。
    expect(outcome).toEqual({ kind: 'repick-failed' });
    expect(storeSpies.save).toHaveBeenCalledWith(newHandle);
    expect(storeSpies.clear).not.toHaveBeenCalled();
    expect(peer.unregistered).toEqual([]);
    expect(peer.registeredConnectionId()).toBe(firstId);
    expect(result.current.status.phase).toBe('connected');
    expect(result.current.status.rootName).toBe('my-dir');
    // The retained handle was rolled back: a plain connect reuses the OLD
    // directory without opening the picker. Dropping the rollback would
    // reuse the rejected new handle here instead.
    // 保持中のハンドルはロールバックされた: 通常の接続は picker を開かずに「古い」フォルダーを再利用する。
    // ロールバックを外すと、ここで拒否された新しいハンドルが再利用されてしまう。
    vi.mocked(ensureReadwritePermission).mockResolvedValue({
      state: 'granted',
      requested: false,
    });
    vi.mocked(pickDirectoryHandle).mockClear();
    await act(async () => {
      await result.current.connect();
    });
    expect(vi.mocked(pickDirectoryHandle)).not.toHaveBeenCalled();
    expect(result.current.status.rootName).toBe('my-dir');
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // 既に接続中のフォルダーを picker で選び直した場合、失われた許可を保存し直すが、登録はやり直さないこと。
  it('re-confirming the bound entry re-persists a lost grant without re-registering', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    storeSpies.load.mockResolvedValue(fakeHandle);
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    const firstId = peer.registeredConnectionId();
    // A peer tab's Disconnect cleared the origin-scoped record. The default
    // picker returns the already-bound handle (fixed PICKER_ID reopens the
    // last choice): confirming without navigating must re-persist the grant
    // (daemon order: save first) yet never tear down the live registration.
    // 別タブの切断がオリジン単位のレコードを消した。既定の picker は既に接続中のハンドルを返す（固定の PICKER_ID は
    // 前回の選択を開き直す）: 移動せずに確定したら許可を保存し直さなければならない（daemon と同じ順序: 先に保存）が、
    // 稼働中の登録は決して壊してはならない。
    storeSpies.load.mockResolvedValue(
      undefined as unknown as FileSystemDirectoryHandle,
    );
    storeSpies.save.mockClear();
    let outcome: { kind: 'repick-failed' } | undefined = {
      kind: 'repick-failed',
    };
    await act(async () => {
      outcome = await result.current.connect({ forcePicker: true });
    });
    expect(outcome).toBeUndefined();
    expect(storeSpies.save).toHaveBeenCalledWith(fakeHandle);
    expect(storeSpies.clear).not.toHaveBeenCalled();
    expect(peer.unregistered).toEqual([]);
    expect(peer.registeredConnectionId()).toBe(firstId);
    expect(result.current.status.phase).toBe('connected');
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // isSameEntry が例外を投げる（同一性を確認できない）場合は「別のフォルダー」とみなし（安全側）、
  // 選ばれたエントリへ再構築すること。
  it('a throwing isSameEntry fails closed and rebuilds onto the picked entry', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    const throwingHandle = {
      name: 'throw-dir',
      isSameEntry: async () => {
        throw new Error('identity unavailable');
      },
    } as unknown as FileSystemDirectoryHandle;
    storeSpies.load.mockResolvedValue(
      undefined as unknown as FileSystemDirectoryHandle,
    );
    vi.mocked(pickDirectoryHandle).mockImplementationOnce(async () => ({
      kind: 'picked',
      handle: throwingHandle,
    }));
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    storeSpies.load.mockResolvedValue(throwingHandle);
    const newHandle = {
      name: 'new-dir',
      isSameEntry: async (other: unknown) => other === newHandle,
    } as unknown as FileSystemDirectoryHandle;
    vi.mocked(pickDirectoryHandle).mockImplementationOnce(async () => ({
      kind: 'picked',
      handle: newHandle,
    }));
    let outcome: { kind: 'repick-failed' } | undefined = {
      kind: 'repick-failed',
    };
    await act(async () => {
      outcome = await result.current.connect({ forcePicker: true });
    });
    // Identity that cannot be proven is not "same": the change proceeds
    // instead of rejecting (or throwing out of connect).
    // 証明できない同一性は「同じ」ではない: 変更は拒否されず（connect から例外も投げず）に進む。
    expect(outcome).toBeUndefined();
    await waitFor(() => expect(result.current.status.rootName).toBe('new-dir'));
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // フォルダー名（basename）が同じでも実体が別なら、新しいエントリで再構築すること。
  it('a same-basename different-entry re-pick rebuilds onto the new entry', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    // Keep the record consistent with the handle the first connect binds
    // (the picker mock returns fakeHandle). The Managed hook has no rebind
    // effect: its mount restore only retains a handle when permission is
    // granted, and the final disconnect's clear is identity-guarded against
    // this record.
    // 1 回目の接続が結び付けるハンドルと保存レコードを一致させておく（picker のモックは fakeHandle を返す）。
    // Managed のフックには再結合（rebind）の副作用が無い: マウント時の復元は権限が許可済みのときだけハンドルを保持し、
    // 最後の切断での clear は、このレコードに対して識別情報で保護されている。
    storeSpies.load.mockResolvedValue(fakeHandle);
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    const firstId = peer.registeredConnectionId();
    // SAME basename as the bound handle ('my-dir'), different entry: a name
    // compare would short-circuit this as "no change" and keep serving the
    // old directory. Identity must drive the rebuild.
    // 接続中のハンドルと同じ basename（'my-dir'）だが別エントリ: 名前で比較すると「変更なし」として
    // 打ち切られ、古いフォルダーを提供し続けてしまう。再構築は同一性（identity）で判断しなければならない。
    const twinHandle = {
      name: 'my-dir',
      isSameEntry: async (other: unknown) => other === twinHandle,
    } as unknown as FileSystemDirectoryHandle;
    vi.mocked(pickDirectoryHandle).mockImplementationOnce(async () => ({
      kind: 'picked',
      handle: twinHandle,
    }));
    await act(async () => {
      await result.current.connect({ forcePicker: true });
    });
    expect(storeSpies.save).toHaveBeenCalledWith(twinHandle);
    // The superseded registration is released and a new one takes its place. （置き換えられた登録は解放され、新しい登録がそれに代わる）
    await waitFor(() => expect(peer.unregistered.length).toBe(1));
    await waitFor(() =>
      expect(peer.registeredConnectionId()).not.toBe(firstId),
    );
    // Terminal phase, not just rootName (which is also published while
    // connecting): the rebuild must actually complete.
    // rootName だけでなく最終フェーズ（rootName は接続中にも公開される）を確認する: 再構築が実際に完了していなければならない。
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(result.current.status.rootName).toBe('my-dir');
    // WHICH directory the rebuild serves: both handles are named 'my-dir',
    // so only the handle handed to the new registration proves the swap —
    // a rebuild onto the old handle keeps every bookkeeping assertion green.
    // 再構築が「どの」フォルダーを提供しているか: 両方のハンドルが 'my-dir' という名前なので、新しい登録に
    // 渡されたハンドルだけが入れ替えを証明できる。古いハンドルでの再構築でも、記録系のアサーションはすべて緑のままになる。
    expect(localDirectorySpy.handles[0]).toBe(fakeHandle);
    expect(localDirectorySpy.handles.at(-1)).toBe(twinHandle);
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // 「フォルダーを変更」の保存が成功したら、選んだハンドルを保存し、clear は決して呼ばないこと。
  it('a successful Change directory save persists the picked handle and never clears', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    storeSpies.load.mockResolvedValue(
      undefined as unknown as FileSystemDirectoryHandle,
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    storeSpies.load.mockResolvedValue(fakeHandle);
    const newHandle = {
      name: 'new-dir',
      isSameEntry: async (other: unknown) => other === newHandle,
    } as unknown as FileSystemDirectoryHandle;
    vi.mocked(pickDirectoryHandle).mockImplementationOnce(async () => ({
      kind: 'picked',
      handle: newHandle,
    }));
    let outcome: { kind: 'repick-failed' } | undefined = {
      kind: 'repick-failed',
    };
    await act(async () => {
      outcome = await result.current.connect({ forcePicker: true });
    });
    expect(outcome).toBeUndefined();
    // WHICH handle was persisted is the contract: the picked one, not the
    // retained one; and a committed save is never followed by a clear.
    // 契約は「どの」ハンドルが保存されたか: 保持中のものではなく選ばれたもの。また、確定した保存の後に clear が続くことはない。
    expect(storeSpies.save).toHaveBeenCalledWith(newHandle);
    expect(storeSpies.clear).not.toHaveBeenCalled();
    // Terminal phase, not just rootName (also published while connecting). （rootName だけでなく最終フェーズを確認する。rootName は接続中にも公開されるため）
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(result.current.status.rootName).toBe('new-dir');
    // A real change releases the superseded registration; dropping the
    // teardown would leave the old binding active on the control plane.
    // 実際の変更では置き換えられた登録を解放する。この後始末を外すと、古い登録がコントロールプレーン上で有効なまま残る。
    await waitFor(() => expect(peer.unregistered.length).toBe(1));
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // forcePicker の再選択が失敗（kind: 'failed'）しても、稼働中の bridge は接続を維持すること。
  it('a failed forcePicker re-pick keeps the running bridge connected', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    vi.mocked(pickDirectoryHandle).mockResolvedValueOnce({
      kind: 'failed',
      message: 'boom',
    });
    let outcome: { kind: 'repick-failed' } | undefined;
    await act(async () => {
      outcome = await result.current.connect({ forcePicker: true });
    });
    // The re-pick must actually have run (guard not held), and its failure must
    // not misreport the still-running bridge. The return contract is what
    // makes the failure non-silent: the control toasts on this discriminant.
    // 再選択は実際に実行されていなければならず（ガードが保持されていない）、その失敗が稼働中の bridge の状態を
    // 誤って報告してはならない。失敗を黙殺させないのは戻り値の契約で、コントロールはこの判別値で通知（toast）を出す。
    expect(vi.mocked(pickDirectoryHandle)).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ kind: 'repick-failed' });
    expect(result.current.status.phase).toBe('connected');
    await act(async () => {
      await result.current.disconnect();
    });
  });

  // forcePicker の再選択をキャンセルした場合は失敗扱いにせず（通知しない）、bridge も維持すること。
  it('a cancelled forcePicker re-pick stays silent and keeps the bridge', async () => {
    const peer = await startPeer();
    servers.push(peer.server);
    const fakeWin = {
      location: { origin: 'http://localhost' },
    } as unknown as Window;
    const { result } = renderHook(() =>
      useManagedLocalFilesBridge({
        sessionId: 'session-1',
        baseUrl: peer.baseUrl,
        fetch: peerFetch,
        win: fakeWin,
      }),
    );
    act(() => {
      void result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    // The module-mocked picker reports cancellation the way the real
    // pickDirectoryHandle translates an AbortError.
    // モジュールモックの picker は、本物の pickDirectoryHandle が AbortError を変換するのと同じ形でキャンセルを報告する。
    vi.mocked(pickDirectoryHandle).mockResolvedValueOnce({ kind: 'cancelled' });
    let outcome: { kind: 'repick-failed' } | undefined = {
      kind: 'repick-failed',
    };
    await act(async () => {
      outcome = await result.current.connect({ forcePicker: true });
    });
    // A dismissed picker is not a failure: the handler must stay silent. （ダイアログを閉じただけなので失敗ではない: ハンドラーは何も通知してはならない）
    expect(outcome).toBeUndefined();
    expect(result.current.status.phase).toBe('connected');
    await act(async () => {
      await result.current.disconnect();
    });
  });
});

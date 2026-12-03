/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import {
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_IDS,
  type BridgeRequest,
} from '../protocol.js';
import { encodeFrame, FrameDecoder } from '../transport/framing.js';
import { ChromeExtensionTransport } from '../transport/chrome-extension-transport.js';
import { discoverChromeProfiles } from '../discovery.js';

// 【補足】このファイルの役割: Native Messaging Host 本体（src/bridge/native-host/index.ts → dist/native-host.js）を
// 実際の子プロセスとして起動し、プロセス境界をまたいだ振る舞いを検証する結合テスト。
//   - 子プロセスの stdin/stdout を「Chrome 拡張」役として操作する（hello を送り、session.open 等に応答する）
//   - UNIX ソケットに接続する側を「SDK クライアント」役（client() ヘルパー、または本物の ChromeExtensionTransport）とする
// 検証の柱: 複数クライアントの多重化と ID の付け替え、偽装リクエストの拒否、拡張 ID・プロトコル版の検証、
// ソケットの安全な作成と古いソケットの回収、発見用記録（discovery.ts）による複数プロファイル対応、
// 旧プロトコル 2 の CLI への挨拶、未応答リクエストの期限切れ処理。
// UNIX ソケット前提のため、本体の describe は Windows では skipIf で飛ばす。

// 【補足】子プロセスの起動・ソケット作成を待つため、タイムアウトを延長し、waitFor の待機上限も 10 秒にそろえる。
// vi.waitFor() はコールバックが例外を投げなくなる（または Promise が resolve する）まで繰り返し実行する。
vi.setConfig({ testTimeout: 20_000, hookTimeout: 10_000 });
function waitFor<T>(callback: () => T) {
  return vi.waitFor(callback, { timeout: 10_000 });
}

const root = fs.mkdtempSync(
  path.join(process.platform === 'win32' ? tmpdir() : '/tmp', 'qbu-host-'),
);
const hostPath = path.join(root, 'host.cjs');
const controlledHostPath = path.join(root, 'controlled-host.cjs');
const children: ChildProcessWithoutNullStreams[] = [];
const sockets: Socket[] = [];
// 【補足】テスト開始前に esbuild で index.ts を単一の CommonJS ファイルへバンドルし、`node host.cjs` で
// 起動できるようにする（ビルド済み dist に依存しない）。2 種類を作る:
//   - host.cjs: そのままの Host
//   - controlled-host.cjs: banner/footer でコードを前後に差し込んだ「タイマー制御版」
//     * banner: setTimeout を差し替え、135000ms（Host がリクエストごとに仕掛ける応答待ちタイムアウト）の
//       タイマーだけは実際には発火させず requestTimers に保管する。テストから任意の時点で期限切れにできる
//     * footer: IPC（process.on('message')）で 'expireRequests' を受けると保管中のタイマーを即時発火させ、
//       どのコマンドでも Host 内部の clients の状態一覧と pending のメソッド一覧を返信する
//       （footer はバンドル末尾に入るので、モジュールのトップレベル変数 clients / pending を参照できる）
beforeAll(async () => {
  const options = {
    entryPoints: [fileURLToPath(new URL('./index.ts', import.meta.url))],
    bundle: true,
    platform: 'node' as const,
    format: 'cjs' as const,
  };
  await build({ ...options, outfile: hostPath });
  await build({
    ...options,
    outfile: controlledHostPath,
    banner: {
      js: `
      const requestTimers = new Map();
      const realSetTimeout = globalThis.setTimeout;
      const realClearTimeout = globalThis.clearTimeout;
      globalThis.setTimeout = (callback, milliseconds, ...args) => {
        if (milliseconds !== 135000) return realSetTimeout(callback, milliseconds, ...args);
        const timer = realSetTimeout(() => {}, 2147483647);
        requestTimers.set(timer, () => callback(...args));
        return timer;
      };
      globalThis.clearTimeout = (timer) => {
        requestTimers.delete(timer);
        realClearTimeout(timer);
      };
    `,
    },
    footer: {
      js: `
      process.on('message', command => {
        if (command === 'expireRequests') {
          for (const [timer, callback] of [...requestTimers]) {
            clearTimeout(timer);
            callback();
          }
        }
        process.send({
          clientStates: [...clients.values()].map(client => client.state).sort(),
          pendingMethods: [...pending.values()].map(request => request.method).sort(),
        });
      });
    `,
    },
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const child of children.splice(0))
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

// 【補足】Host 子プロセスを起動し、Chrome 拡張役として振る舞うヘルパー。
// options の意味:
//   socketPath         : 固定ソケットパス（QWEN_BROWSER_USE_SOCKET_PATH で上書きし、発見機構を使わない）
//   profile            : hello で名乗る extensionInstanceId（Chrome プロファイルの識別子）
//   protocol           : hello のプロトコル版（既定は現行版）
//   autoOpen/autoClose : session.open / session.close に自動で OK 応答するか（false で応答を保留できる）
//   controlledTimers   : タイマー制御版バンドルを使うか
//   discoveryDirectory : 発見用ディレクトリ（指定時はソケット上書きを空にして発見機構を使う）
//   socketOverride     : QWEN_BROWSER_USE_SOCKET_PATH に入れる値を直接指定（空白だけの値の検証用）
//   extensionId        : hello で名乗る拡張 ID
// 戻り値: 子プロセス、拡張側に届いたリクエスト一覧 messages、応答を返す reply()、
// 指定メソッドのリクエストが count 件届くまで待つ requests()。
// stdio の 4 番目 'ipc' はタイマー制御版との IPC 用チャネル。
function startHost(
  options: {
    socketPath?: string;
    profile?: string;
    protocol?: number;
    autoOpen?: boolean;
    autoClose?: boolean;
    controlledTimers?: boolean;
    discoveryDirectory?: string;
    socketOverride?: string;
    extensionId?: string;
  } = {},
) {
  const directory = fs.mkdtempSync(path.join(root, 'profile-'));
  const socketPath = options.socketPath ?? path.join(directory, 'bridge.sock');
  const child = spawn(
    process.execPath,
    [options.controlledTimers ? controlledHostPath : hostPath],
    {
      env: {
        ...process.env,
        QWEN_BROWSER_USE_SOCKET_PATH:
          options.socketOverride ??
          (options.discoveryDirectory ? '' : socketPath),
        QWEN_BROWSER_USE_DISCOVERY_DIR: options.discoveryDirectory,
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    },
  ) as ChildProcessWithoutNullStreams;
  children.push(child);
  const messages: BridgeRequest[] = [];
  const decoder = new FrameDecoder();
  const reply = (request: BridgeRequest, result: unknown = null) =>
    child.stdin.write(
      encodeFrame({
        type: 'response',
        id: request.id,
        browserSessionId: request.browserSessionId,
        ok: true,
        result,
      }),
    );
  child.stdout.on('data', (chunk: Buffer) => {
    for (const message of decoder.push(chunk)) {
      const req = message as BridgeRequest;
      messages.push(req);
      if (
        (req.method === 'session.open' && options.autoOpen !== false) ||
        (req.method === 'session.close' && options.autoClose !== false)
      )
        reply(req);
    }
  });
  child.stdin.write(
    encodeFrame({
      type: 'hello',
      protocolVersion: options.protocol ?? CHROME_BRIDGE_PROTOCOL_VERSION,
      extensionId: options.extensionId ?? CHROME_EXTENSION_ID,
      extensionInstanceId: options.profile ?? 'profile-a',
    }),
  );
  return {
    child,
    messages,
    socketPath,
    reply,
    async requests(method: string, count = 1) {
      await waitFor(() =>
        expect(messages.filter((m) => m.method === method)).toHaveLength(count),
      );
      return messages.filter((m) => m.method === method);
    },
  };
}

// 【補足】SDK クライアント役の最小実装。ソケットが現れるのを待って接続し、client.hello を送る。
// identity で extensionInstanceId / hostInstanceId を付けると「特定のプロファイル・Host を期待する」クライアントになる。
// send() は既定で Host から受け取った hello の browserSessionId を付けてリクエストを送り、
// hello() は Host からの hello（セッション確立通知）が届くまで待って返す。
async function client(
  socketPath: string,
  identity: Record<string, unknown> = {},
) {
  await waitFor(() => expect(fs.existsSync(socketPath)).toBe(true));
  const socket = connect(socketPath);
  sockets.push(socket);
  await once(socket, 'connect');
  const received: Array<Record<string, unknown>> = [];
  const decoder = new FrameDecoder();
  socket.on('data', (chunk) =>
    received.push(...(decoder.push(chunk) as Array<Record<string, unknown>>)),
  );
  socket.on('error', () => undefined);
  socket.write(
    encodeFrame({
      type: 'client.hello',
      protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
      ...identity,
    }),
  );
  return {
    socket,
    received,
    send(
      method: string,
      id: string,
      params = {},
      browserSessionId = received.find((m) => m.type === 'hello')
        ?.browserSessionId,
    ) {
      socket.write(
        encodeFrame({ type: 'request', browserSessionId, id, method, params }),
      );
    },
    async hello() {
      await waitFor(() =>
        expect(received.some((m) => m.type === 'hello')).toBe(true),
      );
      return received.find((m) => m.type === 'hello')!;
    },
  };
}

describe.skipIf(process.platform === 'win32')('Native Host processes', () => {
  // 【補足】1 つの Host に 2 クライアントが同時接続したときの多重化を検証する:
  //   1. それぞれ異なる browserSessionId が割り当てられる
  //   2. 両者が同じ id 'same-id' で ping しても、拡張へは別々の id に付け替えて転送される（衝突回避）
  //   3. 拡張の応答は元の id に戻して送信元クライアントだけに返り、event も宛先セッションの所有者にだけ届く
  //   4. a が切断すると拡張へ session.close（reason=disconnected）が送られ、b と Host は影響を受けない
  //   5. b が自分で session.close すると reason=graceful になり、Host は終了しない
  //   6. ソケットのパーミッションは 0600（本人のみ）
  test('hosts two clients, remaps colliding IDs and routes responses/events only to their owner', async () => {
    const h = startHost();
    const a = await client(h.socketPath);
    const b = await client(h.socketPath);
    const ah = await a.hello();
    const bh = await b.hello();
    expect(ah.browserSessionId).not.toBe(bh.browserSessionId);
    for (const c of [a, b]) c.send('ping', 'same-id');
    const requests = await h.requests('ping', 2);
    expect(requests[0]!.id).not.toBe(requests[1]!.id);
    for (const req of requests) h.reply(req, req.browserSessionId);
    h.child.stdin.write(
      encodeFrame({
        type: 'event',
        browserSessionId: ah.browserSessionId,
        tabId: 1,
        sessionId: 'iframe',
        method: 'Runtime.consoleAPICalled',
        params: {},
      }),
    );
    await waitFor(() =>
      expect(a.received.filter((m) => m.type === 'event')).toHaveLength(1),
    );
    expect(a.received.find((m) => m.type === 'response')).toMatchObject({
      id: 'same-id',
      result: ah.browserSessionId,
    });
    expect(b.received.find((m) => m.type === 'response')).toMatchObject({
      id: 'same-id',
      result: bh.browserSessionId,
    });
    expect(b.received.filter((m) => m.type === 'event')).toEqual([]);
    a.socket.destroy();
    await waitFor(() =>
      expect(
        h.messages.some(
          (m) =>
            m.method === 'session.close' &&
            m.browserSessionId === ah.browserSessionId &&
            m.params.reason === 'disconnected',
        ),
      ).toBe(true),
    );
    expect(b.socket.destroyed).toBe(false);
    expect(h.child.exitCode).toBeNull();
    b.send('session.close', 'close');
    await waitFor(() =>
      expect(b.received.some((m) => m.id === 'close')).toBe(true),
    );
    expect(
      h.messages.find(
        (m) =>
          m.method === 'session.close' &&
          m.browserSessionId === bh.browserSessionId,
      )?.params.reason,
    ).toBe('graceful');
    expect(h.child.exitCode).toBeNull();
    // The socket stays private to the user.
    // ソケットはユーザー本人専用のまま保たれる。
    expect(fs.statSync(h.socketPath).mode & 0o777).toBe(0o600);
  });

  // 【補足】拡張が session.open に応答する（登録 ACK）前にクライアントが切断した場合、
  // 遅れて ACK が届いた時点でそのセッションを session.close（disconnected）で片付け、Host は生き続けることを確認する。
  // 片付けないと拡張側にセッション（デバッガー接続など）が残り続けてしまう。
  test('cleans a session whose client exits before registration ACK', async () => {
    const h = startHost({ autoOpen: false });
    const a = await client(h.socketPath);
    await waitFor(() => expect(h.messages).toHaveLength(1));
    a.socket.destroy();
    await new Promise((r) => setTimeout(r, 25));
    h.reply(h.messages[0]!);
    await waitFor(() =>
      expect(
        h.messages.some(
          (m) =>
            m.method === 'session.close' && m.params.reason === 'disconnected',
        ),
      ).toBe(true),
    );
    expect(h.child.exitCode).toBeNull();
  });

  // 【補足】他人の browserSessionId を名乗ったリクエスト（セッション偽装）は拡張へ転送せず、
  // そのクライアントの接続を切ることを確認する（他クライアントのタブを閉じる等の越権を防ぐ）。
  test('rejects forged session requests without routing them', async () => {
    const h = startHost();
    const a = await client(h.socketPath);
    await a.hello();
    a.send('tabs.close', 'forged', { tabId: 1 }, 'someone-else');
    await waitFor(() => expect(a.socket.destroyed).toBe(true));
    expect(h.messages.some((m) => m.method === 'tabs.close')).toBe(false);
  });

  // 【補足】許可された拡張 ID（CHROME_EXTENSION_IDS の各要素）からの hello なら、どれでも受け付けて
  // クライアントへの hello にその拡張 ID を載せることを確認する。
  test.each(CHROME_EXTENSION_IDS)(
    'serves a hello from extension %s',
    async (extensionId) => {
      const h = startHost({ extensionId });
      const a = await client(h.socketPath);
      const hello = await a.hello();
      expect(hello.extensionId).toBe(extensionId);
      expect(h.child.exitCode).toBeNull();
    },
  );

  // 【補足】Qwen 拡張以外の ID からの hello なら、ソケットを作らずに終了コード 1 で終了し、
  // 拒否した ID を stderr に残すことを確認する。
  test('exits without listening when the hello is not from the Qwen extension', async () => {
    const rejectedId = 'a'.repeat(32);
    const h = startHost({ extensionId: rejectedId });
    let stderr = '';
    h.child.stderr.on('data', (chunk: Buffer) => (stderr += String(chunk)));
    const [code] = await once(h.child, 'exit');
    expect(code).toBe(1);
    expect(fs.existsSync(h.socketPath)).toBe(false);
    // The extension discards the disconnect reason, so this is the only
    // record of why a Host that Chrome keeps relaunching refuses to serve.
    // 拡張は切断理由を捨ててしまうため、Chrome が何度も再起動する Host がなぜ提供を拒むのかを
    // 知る手がかりはこの記録（stderr）しかない。
    expect(stderr).toContain(rejectedId);
  });

  // 【補足】別のプロファイル（extensionInstanceId）や別の Host（hostInstanceId）を期待して接続してきた
  // クライアントは、何も返さず切断し、拡張へ余計な session.open を送らないことを確認する。
  // 発見機構で選んだ接続先が入れ替わっていた場合に、誤ったプロファイルを操作しないための防御。
  test.each([
    ['profile', { extensionInstanceId: 'profile-b' }],
    ['Host', { hostInstanceId: 'another-host' }],
  ])(
    'drops a client that expects another %s without opening a session',
    async (_label, identity) => {
      const h = startHost();
      await (await client(h.socketPath)).hello();
      const stranger = await client(h.socketPath, identity);
      await waitFor(() => expect(stranger.socket.destroyed).toBe(true));
      expect(stranger.received).toEqual([]);
      expect(
        h.messages.filter((m) => m.method === 'session.open'),
      ).toHaveLength(1);
    },
  );

  // 【補足】拡張のプロトコル版が古い（2）場合、本物の ChromeExtensionTransport の start() が
  // EXTENSION_VERSION_MISMATCH で失敗し、メッセージに対処法（native-host-setup.js install）が含まれることを確認する。
  test('returns actionable extension version mismatch through the client', async () => {
    const h = startHost({ protocol: 2 });
    await waitFor(() => expect(fs.existsSync(h.socketPath)).toBe(true));
    const transport = new ChromeExtensionTransport({
      socketPath: h.socketPath,
      connectTimeoutMs: 1000,
    });
    await expect(transport.start()).rejects.toMatchObject({
      code: 'EXTENSION_VERSION_MISMATCH',
      message: expect.stringContaining('native-host-setup.js install'),
    });
  });

  // 【補足】同じソケットパスで既に生きている Host が待ち受けている場合、2 つ目の Host は乗っ取らずに
  // 終了コード 1 で終了し、既存の接続とソケットファイルをそのまま残すことを確認する。
  test('refuses a live listener and leaves its endpoint intact', async () => {
    const h = startHost();
    const a = await client(h.socketPath);
    await a.hello();
    const other = startHost({ socketPath: h.socketPath });
    await waitFor(() => expect(other.child.exitCode).toBe(1));
    expect(a.socket.destroyed).toBe(false);
    expect(fs.existsSync(h.socketPath)).toBe(true);
  });

  // 【補足】ソケットを置くディレクトリが 0777（誰でも書き込める）なら、ソケットを作らずに終了することを確認する。
  // 他ユーザーがソケットを差し替えて通信を横取りする攻撃を防ぐため。
  test('refuses shared writable socket directories', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'shared-'));
    fs.chmodSync(directory, 0o777);
    const h = startHost({ socketPath: path.join(directory, 'bridge.sock') });
    await waitFor(() => expect(h.child.exitCode).toBe(1));
    expect(fs.existsSync(h.socketPath)).toBe(false);
  });

  // 【補足】明示指定のソケットパスに通常ファイルやシンボリックリンクがある場合、削除・置換せずに終了し、
  // 元のファイル内容とリンクを保つことを確認する（ユーザーのファイルを誤って消さない）。
  test('does not replace a regular file or symlink at an explicit endpoint', async () => {
    const target = path.join(root, 'regular');
    fs.writeFileSync(target, 'preserve');
    const link = path.join(root, 'link.sock');
    fs.symlinkSync(target, link);
    for (const socketPath of [target, link]) {
      const h = startHost({ socketPath });
      await waitFor(() => expect(h.child.exitCode).toBe(1));
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('preserve');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  // 【補足】別プロセスが listen したまま SIGKILL で死んで残ったソケットファイル（stale socket）は、
  // 接続を受け付けないことを確かめたうえで Host が置き換えて待ち受けを始めることを確認する。
  test('recovers a stale socket from a dead server', async () => {
    const socketPath = path.join(root, 'stale.sock');
    const owner = spawn(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(socketPath)})`,
    ]);
    children.push(owner);
    await waitFor(() => expect(fs.existsSync(socketPath)).toBe(true));
    const exited = once(owner, 'exit');
    owner.kill('SIGKILL');
    await exited;
    const h = startHost({ socketPath });
    // The stale file refuses connections until the Host replaces it; its
    // inode may be reused, so accepting a connection is the observable signal.
    // 古いファイルは Host が置き換えるまで接続を拒否する。inode は再利用されうるので、
    // 「接続を受け付けた」ことを置き換え完了の観測可能な合図とする。
    await waitFor(
      () =>
        new Promise<void>((resolve, reject) => {
          const probe = connect(socketPath);
          probe.once('connect', () => {
            probe.destroy();
            resolve();
          });
          probe.once('error', reject);
        }),
    );
    const a = await client(h.socketPath);
    await a.hello();
    expect(h.child.exitCode).toBeNull();
  });

  // 【補足】発見機構を使った 2 プロファイル運用の結合テスト:
  //   1. profile-a / profile-b の Host を起動（b は QWEN_BROWSER_USE_SOCKET_PATH が空白だけ → 未指定と同じ扱い）
  //   2. 本物の ChromeExtensionTransport を 2 つ作り、selectProfile() でそれぞれのプロファイルに接続
  //   3. 発見結果に両 Host の pid が載り、各 Host の event が対応するトランスポートにだけ届く
  //   4. Host A を終了（stdin を閉じる＝Chrome が拡張側を閉じた想定）すると、A の記録だけ消えて B は接続を維持
  //   5. profile-a の Host を再起動すると、トランスポート a が新しいセッションで再接続できる
  test('publishes isolated profiles with a blank override and preserves the other endpoint across Host restart', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'profiles-'));
    vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', directory);
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    const hostA = startHost({
      discoveryDirectory: directory,
      profile: 'profile-a',
    });
    const hostB = startHost({
      discoveryDirectory: directory,
      profile: 'profile-b',
      socketOverride: ' \t ',
    });
    const a = new ChromeExtensionTransport({ connectTimeoutMs: 5_000 });
    const b = new ChromeExtensionTransport({ connectTimeoutMs: 5_000 });
    a.selectProfile('chrome:profile-a');
    b.selectProfile('chrome:profile-b');
    try {
      await Promise.all([a.start(), b.start()]);
      const entries = await discoverChromeProfiles(directory);
      expect(entries.map((e) => [e.extensionInstanceId, e.pid]).sort()).toEqual(
        [
          ['profile-a', hostA.child.pid],
          ['profile-b', hostB.child.pid],
        ],
      );
      const eventsA: unknown[] = [];
      const eventsB: unknown[] = [];
      a.onEvent((event) => eventsA.push(event.params));
      b.onEvent((event) => eventsB.push(event.params));
      for (const [host, marker] of [
        [hostA, 'A'],
        [hostB, 'B'],
      ] as const) {
        host.child.stdin.write(
          encodeFrame({
            type: 'event',
            browserSessionId: host.messages[0]!.browserSessionId,
            tabId: 7,
            method: 'Runtime.consoleAPICalled',
            params: { marker },
          }),
        );
      }
      await waitFor(() => {
        expect(eventsA).toEqual([{ marker: 'A' }]);
        expect(eventsB).toEqual([{ marker: 'B' }]);
      });
      hostA.child.stdin.end();
      await waitFor(() => expect(a.isConnected()).toBe(false));
      await waitFor(() => expect(hostA.child.exitCode).toBe(0));
      expect(
        (await discoverChromeProfiles(directory)).map(
          (e) => e.extensionInstanceId,
        ),
      ).toEqual(['profile-b']);
      expect(
        fs.readdirSync(directory).filter((f) => f.endsWith('.json')),
      ).toHaveLength(1);
      expect(b.isConnected()).toBe(true);
      const replacement = startHost({
        discoveryDirectory: directory,
        profile: 'profile-a',
      });
      await a.start();
      expect(replacement.messages[0]!.browserSessionId).not.toBe(
        hostA.messages[0]!.browserSessionId,
      );
      expect(a.isConnected()).toBe(true);
      expect(b.isConnected()).toBe(true);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
    }
  });

  // 【補足】旧プロトコル 2 の CLI は、ソケットベースの bridge.sock で Host からの接続を待つ。
  // 現行 Host はその待ち受けを見つけると新しい hello を 1 回だけ送り、古い CLI に「更新が必要」と報告させる。
  // ここでは bridge.sock を偽の待ち受けで再現し、
  //   1. 最初の待ち受けに hello がちょうど 1 通届き、2.5 秒待っても（1 秒間隔のポーリングで）再送されない
  //   2. CLI の再起動を模して待ち受けを作り直すと、新しい待ち受けとして再度 1 通届く
  // ことを確認する。
  test('greets each new protocol 2 listener once so an older CLI reports it is outdated', async () => {
    const base = fs.mkdtempSync(path.join(root, 'base-'));
    fs.chmodSync(base, 0o700);
    const directory = path.join(base, 'qwen-hosts');
    const legacyPath = path.join(base, 'bridge.sock');
    const listen = () => {
      const frames: Array<Record<string, unknown>> = [];
      const server = createServer((socket) => {
        const decoder = new FrameDecoder();
        socket.on('data', (chunk) =>
          frames.push(
            ...(decoder.push(chunk) as Array<Record<string, unknown>>),
          ),
        );
      });
      return new Promise<{ server: Server; frames: typeof frames }>((resolve) =>
        server.listen(legacyPath, () => resolve({ server, frames })),
      );
    };
    const close = (server: Server) =>
      new Promise<void>((resolve) => server.close(() => resolve()));

    const first = await listen();
    startHost({ discoveryDirectory: directory, profile: 'profile-a' });
    await waitFor(() =>
      expect(first.frames).toEqual([
        {
          type: 'hello',
          protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
          extensionId: CHROME_EXTENSION_ID,
          extensionInstanceId: 'profile-a',
        },
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(first.frames).toHaveLength(1);

    // An older CLI restarting binds a new socket and is greeted again.
    // 古い CLI が再起動すると新しいソケットを bind するので、再び挨拶される。
    await close(first.server);
    const second = await listen();
    await waitFor(() => expect(second.frames).toHaveLength(1));
    await close(second.server);
  });

  // 【補足】拡張自体が古い（プロトコル 2）場合は、旧 CLI の待ち受けに挨拶しない（接続すらしない）ことを確認する。
  // 挨拶は「拡張は新しいが CLI が古い」ことを伝えるためのものなので、拡張が古いときは送る意味が無い。
  test('does not greet protocol 2 listeners for an outdated extension', async () => {
    const base = fs.mkdtempSync(path.join(root, 'base-'));
    fs.chmodSync(base, 0o700);
    const connected = vi.fn();
    const server = createServer((socket) => {
      connected();
      socket.destroy();
    });
    await new Promise<void>((resolve) =>
      server.listen(path.join(base, 'bridge.sock'), resolve),
    );
    const directory = path.join(base, 'qwen-hosts');
    startHost({ discoveryDirectory: directory, protocol: 2 });
    await waitFor(async () =>
      expect(
        (await discoverChromeProfiles(directory)).map((e) => e.pid),
      ).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(connected).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // 【補足】プロファイル未指定（既定選択）のとき、Host の記録が新しい profile-b ではなく、Chrome が
  // 「最後に使用」と記録している profile-a に接続することを確認する（hostB には何もリクエストが届かない）。
  // describeProfiles は Chrome の Local State を読む処理の代わりに注入するモックで、
  // profiles() の一覧に表示名と lastUsed が反映されることも確認する。
  test('default selection prefers the profile Chrome last used and lists its name', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'profiles-'));
    vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', directory);
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    startHost({ discoveryDirectory: directory, profile: 'profile-a' });
    await waitFor(async () =>
      expect(await discoverChromeProfiles(directory)).toHaveLength(1),
    );
    const hostB = startHost({
      discoveryDirectory: directory,
      profile: 'profile-b',
    });
    await waitFor(async () =>
      expect(await discoverChromeProfiles(directory)).toHaveLength(2),
    );
    const describeProfiles = vi.fn(
      async (ids: string[]) =>
        new Map(
          ids.map((id) => [
            id,
            { name: id.toUpperCase(), lastUsed: id === 'profile-a' },
          ]),
        ),
    );
    const transport = new ChromeExtensionTransport({
      connectTimeoutMs: 5_000,
      describeProfiles,
    });
    try {
      // profile-b's Host is newer, but Chrome last used profile-a.
      // profile-b の Host の方が新しいが、Chrome が最後に使ったのは profile-a。
      await transport.start();
      expect(hostB.messages).toEqual([]);
      expect(
        (await transport.profiles()).map((p) => [
          p.extensionInstanceId,
          p.profileName,
          p.lastUsed,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ['profile-a', 'PROFILE-A', true],
          ['profile-b', 'PROFILE-B', false],
        ]),
      );
    } finally {
      await transport.stop();
    }
  });

  // 【補足】互換プロファイル（compatible）と旧プロトコルのプロファイル（outdated）がある状況で、
  //   - outdated の記録の更新時刻を未来にして「最新」に見せても、既定選択はそれを飛ばして compatible に接続する
  //   - 明示的に chrome:outdated を選ぶと、黙って別プロファイルに繋がず EXTENSION_VERSION_MISMATCH を報告する
  // ことを確認する。fs.utimesSync はファイルの atime/mtime を書き換える API。
  test('default selection skips an incompatible profile while explicit selection reports it', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'versions-'));
    vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', directory);
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    startHost({ discoveryDirectory: directory, profile: 'compatible' });
    startHost({
      discoveryDirectory: directory,
      profile: 'outdated',
      protocol: 2,
    });
    await waitFor(async () =>
      expect(await discoverChromeProfiles(directory)).toHaveLength(2),
    );
    const entries = await discoverChromeProfiles(directory);
    const outdated = entries.find(
      (entry) => entry.extensionInstanceId === 'outdated',
    )!;
    const future = new Date(Date.now() + 1000);
    fs.utimesSync(
      path.join(directory, outdated.hostInstanceId + '.json'),
      future,
      future,
    );
    expect(
      (await discoverChromeProfiles(directory))[0]!.extensionInstanceId,
    ).toBe('outdated');
    const normal = new ChromeExtensionTransport({ connectTimeoutMs: 1000 });
    const explicit = new ChromeExtensionTransport({ connectTimeoutMs: 1000 });
    explicit.selectProfile('chrome:outdated');
    try {
      await normal.start();
      expect(normal.isConnected()).toBe(true);
      expect(() => normal.selectProfile('chrome:compatible')).not.toThrow();
      await expect(explicit.start()).rejects.toMatchObject({
        code: 'EXTENSION_VERSION_MISMATCH',
      });
    } finally {
      await Promise.all([normal.stop(), explicit.stop()]);
    }
  });

  // 【補足】旧 Host のソケットファイルが消され、同じパスで新しい Host が待ち受けを始めた後に旧 Host が終了しても、
  // 旧 Host の後始末が新しいソケット（inode で同一性を確認）を消さないことを確認する。
  // 「自分が作ったソケットだけを削除する」（listener.ts の unlinkOwnedSocket）ことの検証。
  test('exiting an old Host preserves a replacement listener at its former endpoint', async () => {
    const oldHost = startHost();
    const oldClient = await client(oldHost.socketPath);
    await oldClient.hello();
    fs.unlinkSync(oldHost.socketPath);
    const replacement = startHost({ socketPath: oldHost.socketPath });
    const replacementClient = await client(replacement.socketPath);
    await replacementClient.hello();
    const replacementIdentity = fs.statSync(replacement.socketPath);
    oldHost.child.stdin.end();
    await waitFor(() => expect(oldHost.child.exitCode).toBe(0));
    expect(fs.statSync(replacement.socketPath).ino).toBe(
      replacementIdentity.ino,
    );
    expect(replacementClient.socket.destroyed).toBe(false);
    const newClient = await client(replacement.socketPath);
    await newClient.hello();
    expect(replacement.child.exitCode).toBeNull();
  });

  // 【補足】タイマー制御版 Host を使い、拡張が session.open に応答しないまま 135 秒の期限が切れる状況を再現する:
  //   1. クライアント a は session.open に応答されず opening のまま、b は応答されて active になる
  //   2. 'expireRequests' で期限切れを発火 → a は切断され、拡張へ session.close（disconnected）が送られる
  //   3. autoClose=false（close にも応答しない）なら a は closing のまま残るので、もう一度期限切れを発火して片付ける
  //   4. 最終的に clients は b の active だけ、pending は空になる
  //   5. その後に遅れて届いた open / close の ACK は無視され、b の通信（ping）は影響を受けない
  //      session.close も 1 回しか送られず、a には hello が一度も届かない
  // inspect() は IPC で Host 内部の状態を問い合わせるヘルパー。
  test.each([true, false])(
    'expires unanswered registration and ignores late ACKs with close ACK=%s',
    async (autoClose) => {
      const h = startHost({
        autoOpen: false,
        autoClose,
        controlledTimers: true,
      });
      const inspect = async (command = 'inspect') => {
        const response = once(h.child, 'message');
        h.child.send(command);
        return (await response)[0] as {
          clientStates: string[];
          pendingMethods: string[];
        };
      };
      const a = await client(h.socketPath);
      await waitFor(() => expect(h.messages).toHaveLength(1));
      const openingA = h.messages[0]!;
      const b = await client(h.socketPath);
      await waitFor(() => expect(h.messages).toHaveLength(2));
      h.reply(h.messages[1]!);
      await b.hello();
      expect(await inspect()).toEqual({
        clientStates: ['active', 'opening'],
        pendingMethods: ['session.open'],
      });
      await inspect('expireRequests');
      await waitFor(() => expect(a.socket.destroyed).toBe(true));
      const [close] = await h.requests('session.close');
      expect(close).toMatchObject({
        browserSessionId: openingA.browserSessionId,
        params: { reason: 'disconnected' },
      });
      if (!autoClose) {
        expect(await inspect()).toEqual({
          clientStates: ['active', 'closing'],
          pendingMethods: ['session.close'],
        });
        await inspect('expireRequests');
      }
      await waitFor(async () =>
        expect(await inspect()).toEqual({
          clientStates: ['active'],
          pendingMethods: [],
        }),
      );
      h.reply(openingA);
      h.reply(close!);
      b.send('ping', 'survived');
      const [ping] = await h.requests('ping');
      h.reply(ping!, 'pong');
      await waitFor(() =>
        expect(b.received).toContainEqual(
          expect.objectContaining({ id: 'survived', result: 'pong' }),
        ),
      );
      expect(await inspect()).toEqual({
        clientStates: ['active'],
        pendingMethods: [],
      });
      expect(
        h.messages.filter((message) => message.method === 'session.close'),
      ).toHaveLength(1);
      expect(a.received.some((message) => message.type === 'hello')).toBe(
        false,
      );
      expect(h.child.exitCode).toBeNull();
    },
  );
});

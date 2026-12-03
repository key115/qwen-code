/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createServer, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_IDS,
  defaultChromeBridgeSocketPath,
  defaultChromeBridgeSocketDirectory,
  type BridgeRequest,
} from '../protocol.js';
import {
  ChromeExtensionTransport,
  disconnectedMessage,
} from './chrome-extension-transport.js';
import { encodeFrame, FrameDecoder } from './framing.js';

// 【補足】このファイルの役割: SDK 側の通信クライアント ChromeExtensionTransport
// （src/bridge/transport/chrome-extension-transport.ts）の単体テスト。
// 本物の Native Host の代わりに、ソケット上で hello を返すだけの偽 Host（fixture()）を立てて検証する。
// 主な観点:
//   - stop() 中の要求拒否と graceful な session.close
//   - 発見機構（discovery.ts の記録ファイル）によるプロファイル選択と、旧版 Host の扱い
//   - 自セッション宛て以外の応答・イベントの無視、応答とイベントの配信順序
//   - JavaScript ダイアログ表示時の CDP 入力コマンドの扱い
//   - タイムアウト、Host 消失時の後始末、Host の hello の検証、既定ソケットパスの決定
// トランスポートは PlaywrightRuntime（src/playwright/playwright-runtime.ts）から使われる。

const roots: string[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
const transports: ChromeExtensionTransport[] = [];
afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.stop();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

// 【補足】偽 Host とそれに接続するトランスポートを用意するヘルパー。
//   - client.hello を受けたら hello（プロファイル・Host ID・browserSessionId 付き）を返す。options.hello で上書き可能
//   - session.close には即 OK を返す（holdClose=true なら返さず requests に積む）
//   - それ以外の要求は requests に積み、テスト側が send() で任意の応答・イベントを返す
// ソケットは Windows なら名前付きパイプ、それ以外は <root>/<hostId>.sock（発見記録の命名規則と同じ）。
// 短い connectTimeoutMs / requestTimeoutMs を設定し、タイムアウト系テストを高速にしている。
async function fixture(
  options: {
    profile?: string;
    hello?: Record<string, unknown>;
    holdClose?: boolean;
    root?: string;
  } = {},
) {
  const root =
    options.root ??
    fs.mkdtempSync(
      path.join(
        process.platform === 'win32' ? os.tmpdir() : '/tmp',
        'qbu-client-',
      ),
    );
  if (options.root === undefined) roots.push(root);
  const host = randomUUID();
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\qbu-${randomUUID()}`
      : path.join(root, host + '.sock');
  const requests: BridgeRequest[] = [];
  const connections: Socket[] = [];
  const session = randomUUID();
  const server = createServer((socket) => {
    sockets.push(socket);
    connections.push(socket);
    const decoder = new FrameDecoder();
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      for (const value of decoder.push(data)) {
        const message = value as BridgeRequest;
        if ((value as { type: string }).type === 'client.hello')
          socket.write(
            encodeFrame({
              type: 'hello',
              protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
              extensionId: CHROME_EXTENSION_ID,
              extensionInstanceId: options.profile ?? 'profile-a',
              hostInstanceId: host,
              browserSessionId: session,
              ...options.hello,
            }),
          );
        else if (message.method === 'session.close' && !options.holdClose)
          socket.write(
            encodeFrame({
              type: 'response',
              browserSessionId: session,
              id: message.id,
              ok: true,
              result: null,
            }),
          );
        else requests.push(message);
      }
    });
  });
  servers.push(server);
  server.listen(socketPath);
  await once(server, 'listening');
  const transport = new ChromeExtensionTransport({
    socketPath,
    connectTimeoutMs: 150,
    requestTimeoutMs: 200,
  });
  transports.push(transport);
  return {
    transport,
    requests,
    session,
    server,
    connections,
    socketPath,
    root,
    host,
    async start() {
      await transport.start();
      return connections[connections.length - 1]!;
    },
    send(socket: Socket, value: Record<string, unknown>) {
      socket.write(encodeFrame({ browserSessionId: session, ...value }));
    },
  };
}

// 【補足】stop() を呼んだ瞬間から新規要求は BROWSER_DISCONNECTED で拒否される一方、
// Host への session.close（graceful な終了通知）は送られ、その応答を待ってから stop() が完了することを確認する。
// 拒否された要求が Host に届かない（requests が session.close の 1 件だけ）ことも検証する。
it('rejects operations as soon as stop begins while still sending graceful close', async () => {
  const f = await fixture({ holdClose: true });
  const socket = await f.start();
  const stopping = f.transport.stop();
  await expect(
    f.transport.request('cdp.send', { tabId: 1, method: 'Page.navigate' }),
  ).rejects.toMatchObject({ code: 'BROWSER_DISCONNECTED' });
  await vi.waitFor(() => expect(f.requests).toHaveLength(1));
  expect(f.requests[0]!.method).toBe('session.close');
  await expect(f.transport.request('ping')).rejects.toMatchObject({
    code: 'BROWSER_DISCONNECTED',
  });
  f.send(socket, { type: 'response', id: f.requests[0]!.id, ok: true });
  await stopping;
  expect(f.requests).toHaveLength(1);
  expect(f.transport.isConnected()).toBe(false);
});

// 【補足】fixture の偽 Host を発見機構に登録する。本物の Host と同じく <hostId>.json を 0600 で書き、
// ソケットも 0600 にする（discovery.ts の検証を通すため）。record で一部フィールドを上書きできる。
function publish(
  f: { root: string; host: string; socketPath: string },
  record: Record<string, unknown> = {},
) {
  fs.chmodSync(f.socketPath, 0o600);
  fs.writeFileSync(
    path.join(f.root, f.host + '.json'),
    JSON.stringify({
      extensionInstanceId: 'profile-a',
      hostInstanceId: f.host,
      protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
      extensionProtocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
      socketPath: f.socketPath,
      pid: process.pid,
      ...record,
    }),
    { mode: 0o600 },
  );
}

// 【補足】socketPath を指定せず、発見機構で接続先を探すトランスポートを作る。
// 環境変数で発見用ディレクトリを root に向け、ソケットの明示上書きは override（既定は空＝未指定）にする。
function discovering(root: string, connectTimeoutMs: number, override = '') {
  vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', override);
  vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', root);
  const transport = new ChromeExtensionTransport({ connectTimeoutMs });
  transports.push(transport);
  return transport;
}

// 【補足】QWEN_BROWSER_USE_SOCKET_PATH が空白文字だけなら「未指定」とみなし、発見機構で接続先を見つけることを確認する。
it.skipIf(process.platform === 'win32')(
  'discovers profiles when the environment socket override is whitespace',
  async () => {
    const f = await fixture();
    publish(f);
    const transport = discovering(f.root, 1000, ' \t ');
    await transport.start();
    expect(transport.socketPath).toBe(f.socketPath);
    expect(transport.isConnected()).toBe(true);
  },
);

// 【補足】同じ Host に 2 つのトランスポートが独立に接続でき、片方を stop() しても
// Host の待ち受け（サーバーとソケットファイル）を閉じたり消したりせず、もう片方は接続を保つことを確認する。
// クライアントはあくまで接続する側で、待ち受けの所有者ではない。
it('connects independent clients without taking ownership of the listener', async () => {
  const f = await fixture();
  await f.start();
  const b = new ChromeExtensionTransport({ socketPath: f.socketPath });
  transports.push(b);
  await b.start();
  expect(f.connections).toHaveLength(2);
  await f.transport.stop();
  expect(f.server.listening).toBe(true);
  expect(b.isConnected()).toBe(true);
  if (process.platform !== 'win32')
    expect(fs.statSync(f.socketPath).isSocket()).toBe(true);
});

// 【補足】要求には自分の browserSessionId が付くこと、別セッション（'foreign'）宛ての応答やイベントは
// 同じ id でも無視し、自分宛て（browserSessionId 省略時は fixture の send() が自セッションを補う）の応答だけで
// Promise が解決することを確認する。
it('routes requests with its session identity and ignores foreign replies and events', async () => {
  const f = await fixture();
  const socket = await f.start();
  const events: unknown[] = [];
  f.transport.onEvent((e) => events.push(e));
  const result = f.transport.request('ping');
  await vi.waitFor(() => expect(f.requests).toHaveLength(1));
  expect(f.requests[0]?.browserSessionId).toBe(f.session);
  f.send(socket, {
    type: 'event',
    browserSessionId: 'foreign',
    tabId: 1,
    method: 'foreign',
  });
  f.send(socket, {
    type: 'response',
    browserSessionId: 'foreign',
    id: f.requests[0]!.id,
    ok: true,
    result: 'foreign',
  });
  f.send(socket, {
    type: 'response',
    id: f.requests[0]!.id,
    ok: true,
    result: 'own',
  });
  expect(await result).toBe('own');
  expect(events).toEqual([]);
});

// 【補足】応答とイベントが 1 回の受信チャンクにまとめて届いても、応答で解決した Promise の継続（.then 内で
// イベントリスナーを登録する処理）が先に実行され、その後にイベントが配信されることを確認する。
// 逆順だとリスナー登録前にイベントが流れて取りこぼす（実装は setImmediate で順序を保証している）。
it('delivers promise continuations before following events in the same chunk', async () => {
  const f = await fixture();
  const socket = await f.start();
  const order: string[] = [];
  const result = f.transport.request('ping').then(() => {
    order.push('response');
    f.transport.onEvent(() => order.push('event'));
  });
  await vi.waitFor(() => expect(f.requests).toHaveLength(1));
  socket.write(
    Buffer.concat([
      encodeFrame({
        type: 'response',
        browserSessionId: f.session,
        id: f.requests[0]!.id,
        ok: true,
      }),
      encodeFrame({
        type: 'event',
        browserSessionId: f.session,
        tabId: 1,
        method: 'Runtime.executionContextCreated',
        params: {},
      }),
    ]),
  );
  await result;
  await vi.waitFor(() => expect(order).toEqual(['response', 'event']));
});

// 【補足】Chrome は JavaScript ダイアログ（alert/confirm 等）が開いている間、それを開いた入力操作の
// CDP 応答を返さない。そこで Page.javascriptDialogOpening を受けたら、そのターゲット（frame-a）へ送信済みの
// 入力系コマンド（マウス・キー・テキスト入力）だけを空の結果 {} で解決し、Playwright が固まらないようにする。
// 別ターゲット（frame-b）の同種コマンドは解放されず、Host からの本来の応答を待つことを確認する。
it.each([
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
])('acknowledges only %s inputs on the dialog target', async (method) => {
  const f = await fixture();
  const socket = await f.start();
  const first = f.transport.request('cdp.send', {
    tabId: 1,
    sessionId: 'frame-a',
    method,
  });
  const other = f.transport.request('cdp.send', {
    tabId: 1,
    sessionId: 'frame-b',
    method,
  });
  await vi.waitFor(() => expect(f.requests).toHaveLength(2));
  f.send(socket, {
    type: 'event',
    tabId: 1,
    sessionId: 'frame-a',
    method: 'Page.javascriptDialogOpening',
    params: {},
  });
  expect(await first).toEqual({});
  f.send(socket, {
    type: 'response',
    id: f.requests[1]!.id,
    ok: true,
    result: 'other',
  });
  expect(await other).toBe('other');
});

// 【補足】入力系以外のコマンド（Runtime.evaluate、DOM.getDocument）は、ダイアログが開いても勝手に解決せず
// （イベント配信後も settled=false）、Host からの本来の応答（ここではエラー PERMISSION_REQUIRED）を
// そのまま呼び出し元に返すことを確認する。
it.each(['Runtime.evaluate', 'DOM.getDocument'])(
  'preserves the native response for %s when a dialog opens',
  async (method) => {
    const f = await fixture();
    const socket = await f.start();
    let settled = false;
    const result = f.transport
      .request('cdp.send', { tabId: 1, sessionId: 'frame-a', method })
      .catch((error) => error)
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.send(socket, {
      type: 'event',
      tabId: 1,
      sessionId: 'frame-a',
      method: 'Page.javascriptDialogOpening',
      params: {},
    });
    const delivered = new Promise<void>((resolve) =>
      f.transport.onEvent(() => resolve()),
    );
    await delivered;
    expect(settled).toBe(false);
    f.send(socket, {
      type: 'response',
      id: f.requests[0]!.id,
      ok: false,
      error: { code: 'PERMISSION_REQUIRED', message: 'Native refusal' },
    });
    expect(await result).toMatchObject({
      code: 'PERMISSION_REQUIRED',
      message: 'Native refusal',
    });
  },
);

// 【補足】Host が返したエラーコード（TAB_OWNERSHIP_CONFLICT＝別セッションがタブを所有）を書き換えずに伝えること、
// および応答の無い要求が個別指定のタイムアウト（第 3 引数 5ms）で OPERATION_TIMEOUT になることを確認する。
it('preserves the ownership conflict error and times out unanswered requests', async () => {
  const f = await fixture();
  const socket = await f.start();
  const result = f.transport.request('tabs.attach').catch((e) => e);
  await vi.waitFor(() => expect(f.requests).toHaveLength(1));
  f.send(socket, {
    type: 'response',
    id: f.requests[0]!.id,
    ok: false,
    error: {
      code: 'TAB_OWNERSHIP_CONFLICT',
      message: 'Owned by another session',
    },
  });
  expect(await result).toMatchObject({ code: 'TAB_OWNERSHIP_CONFLICT' });
  await expect(f.transport.request('ping', {}, 5)).rejects.toMatchObject({
    code: 'OPERATION_TIMEOUT',
  });
});

// 【補足】存在しないプロファイル（typo）を選んで接続に失敗しても、その選択に固定（pin）されず別プロファイルを選び直せること。
// 一方、接続に成功した後は別プロファイルへの切り替えを 'already bound' エラーで拒否することを確認する。
it.skipIf(process.platform === 'win32')(
  'a profile that never connects does not pin later selections',
  async () => {
    const f = await fixture();
    publish(f);
    const transport = discovering(f.root, 300);
    transport.selectProfile('chrome:typo');
    await expect(transport.start()).rejects.toMatchObject({
      code: 'BROWSER_DISCONNECTED',
    });
    transport.selectProfile('chrome:profile-a');
    await transport.start();
    expect(transport.isConnected()).toBe(true);
    expect(() => transport.selectProfile('chrome:typo')).toThrow(
      /already bound/,
    );
  },
);

// 【補足】最初に旧プロトコルの Host しか見つからなくても、接続（start）と一覧取得（profiles）は即失敗せず
// 待機を続け、250ms 後に互換 Host が現れたらそちらに接続・それだけを一覧に返すことを確認する。
// 一覧取得だけのトランスポート（lister）は接続しない（isConnected=false）ことも確認する。
it.skipIf(process.platform === 'win32')(
  'connecting and listing keep waiting for a compatible Host after seeing an outdated one',
  async () => {
    const outdated = await fixture({ profile: 'profile-old' });
    publish(outdated, {
      extensionInstanceId: 'profile-old',
      extensionProtocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION - 1,
    });
    const transport = discovering(outdated.root, 2_000);
    const lister = discovering(outdated.root, 2_000);
    const starting = transport.start();
    const listing = lister.profiles();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const current = await fixture({ root: outdated.root });
    publish(current);
    await starting;
    expect(transport.socketPath).toBe(current.socketPath);
    expect(
      (await listing).map((profile) => profile.extensionInstanceId),
    ).toEqual(['profile-a']);
    expect(lister.isConnected()).toBe(false);
  },
);

// 【補足】待機時間（300ms）をすべて使い切っても互換 Host が見つからなかった場合に限り、
// EXTENSION_VERSION_MISMATCH を報告することを確認する（経過時間が待機時間以上であることも検証）。
it.skipIf(process.platform === 'win32')(
  'reports an outdated extension once the whole wait found nothing compatible',
  async () => {
    const outdated = await fixture();
    publish(outdated, {
      extensionProtocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION - 1,
    });
    const transport = discovering(outdated.root, 300);
    const started = Date.now();
    await expect(transport.start()).rejects.toMatchObject({
      code: 'EXTENSION_VERSION_MISMATCH',
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    await expect(transport.profiles()).rejects.toMatchObject({
      code: 'EXTENSION_VERSION_MISMATCH',
    });
  },
);

// 【補足】Host が 1 つも無い場合、一覧取得は空配列を返し、接続は BROWSER_DISCONNECTED で失敗して
// 拡張機能のインストール先（Chrome ウェブストア）または chrome://extensions での有効化を案内することを確認する。
it.skipIf(process.platform === 'win32')(
  'profile listing reports no browsers when none appears',
  async () => {
    const root = fs.mkdtempSync('/tmp/qbu-client-');
    roots.push(root);
    const transport = discovering(root, 200);
    await expect(transport.profiles()).resolves.toEqual([]);
    await expect(transport.start()).rejects.toMatchObject({
      code: 'BROWSER_DISCONNECTED',
      message: expect.stringContaining(
        'install the extension from https://chromewebstore.google.com/detail/qwen-code/hdhmmjclhibojdddmancfgbkleahfaph or enable it at chrome://extensions',
      ),
    });
    expect(transport.isConnected()).toBe(false);
  },
);

// 【補足】disconnectedMessage() の文言をプラットフォーム別に検証する: macOS/Linux 以外（Windows、freebsd 等）では
// 拡張のインストール案内を出さず「macOS/Linux でしか使えない」と説明し、macOS/Linux では従来どおり案内する。
// いずれも元の診断メッセージ（'Chrome extension disconnected'）を残す。
it('names Windows as unsupported instead of advising an extension install', () => {
  // No Native Messaging host is ever registered off macOS and Linux, so the
  // Web Store advice that helps there is a dead end everywhere else.
  // macOS と Linux 以外では Native Messaging Host が登録されることはないので、
  // それらで役立つウェブストアの案内は、他の環境では行き止まりになる。
  const windows = disconnectedMessage('Chrome extension disconnected', 'win32');
  expect(windows).toContain('Windows');
  const other = disconnectedMessage('Chrome extension disconnected', 'freebsd');
  expect(other).toContain('freebsd');
  expect(other).not.toContain('Windows');
  for (const message of [windows, other]) {
    expect(message).not.toContain('install the extension from');
    expect(message).not.toContain('chrome://extensions');
    // The reason and the next step are the whole point of this branch, and
    // both platforms share this tail verbatim.
    // 理由と次に取るべき手順こそがこの分岐の目的であり、両プラットフォームはこの末尾の文言をそのまま共有する。
    expect(message).toContain(
      'because its Native Messaging host is only registered on macOS and Linux. Run Qwen Code on macOS or Linux to use Browser Use.',
    );
    // The real diagnostic stays visible on this branch too.
    // この分岐でも、本当の診断内容は見えるまま残す。
    expect(message).toContain('Chrome extension disconnected');
  }
  for (const platform of ['darwin', 'linux'] as const) {
    expect(
      disconnectedMessage('Chrome extension disconnected', platform),
    ).toContain(
      'install the extension from https://chromewebstore.google.com/detail/qwen-code/hdhmmjclhibojdddmancfgbkleahfaph or enable it at chrome://extensions, then retry. Chrome extension disconnected',
    );
  }
});

// 【補足】発見で Host が見つからず start() が失敗したとき、実行環境が Windows なら
// 拡張インストール案内ではなく「Windows は非対応」のメッセージになることを、process.platform を偽装して確認する。
it('reports Windows as unsupported when discovery finds no host', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qbu-client-'));
  roots.push(root);
  const transport = discovering(root, 200);
  // Stubbed only after construction: the constructor resolves the default
  // socket path from the real platform, and this file never restores mocks.
  // 偽装はコンストラクターの後に行う: コンストラクターは実際のプラットフォームから既定のソケットパスを
  // 決めるため。また、このファイルは（afterEach で）モックを元に戻さないので、finally で自前で戻す。
  // 【補足】vi.spyOn(process, 'platform', 'get') は getter を差し替える書き方（platform は読み取り専用プロパティ）。
  const platform = vi
    .spyOn(process, 'platform', 'get')
    .mockReturnValue('win32');
  try {
    const error = await transport.start().then(
      () => undefined,
      (value: unknown) => value as Error,
    );
    expect(error).toMatchObject({ code: 'BROWSER_DISCONNECTED' });
    const message = error?.message ?? '';
    expect(message).toContain('Windows');
    expect(message).not.toContain('install the extension from');
  } finally {
    platform.mockRestore();
    vi.restoreAllMocks();
  }
  expect(transport.isConnected()).toBe(false);
});

// 【補足】明示指定のソケットで誰も待ち受けていない場合、一覧取得は例外ではなく空配列を返すことを確認する。
it('explicit endpoint listing reports no browsers when nothing listens', async () => {
  const f = await fixture();
  await new Promise<void>((resolve) => f.server.close(() => resolve()));
  await expect(f.transport.profiles()).resolves.toEqual([]);
});

// 【補足】許可された拡張 ID（開発版・ウェブストア版など）のどれを名乗る Host にも接続できることを確認する。
it.each(CHROME_EXTENSION_IDS)(
  'connects to a Host greeting for extension %s',
  async (extensionId) => {
    const f = await fixture({ hello: { extensionId } });
    f.transport.selectProfile('chrome:profile-a');
    await f.transport.start();
    expect(f.transport.isConnected()).toBe(true);
  },
);

// 【補足】Host の hello が不正な場合（未知の拡張 ID、browserSessionId が空、hostInstanceId 無し、
// プロトコル版違い、選択したのと別のプロファイル）は接続を確立せず BROWSER_DISCONNECTED で失敗することを確認する。
// 偽の Host や取り違えた接続先にブラウザー操作を送らないための防御。
it.each([
  ['another extension', { extensionId: 'a'.repeat(32) }],
  ['no session identity', { browserSessionId: '' }],
  ['no Host identity', { hostInstanceId: undefined }],
  ['another protocol', { protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION + 1 }],
  [
    'a profile other than the selected one',
    { extensionInstanceId: 'profile-b' },
  ],
])('rejects a Host hello with %s', async (_label, hello) => {
  const f = await fixture({ hello });
  f.transport.selectProfile('chrome:profile-a');
  await expect(f.transport.start()).rejects.toMatchObject({
    code: 'BROWSER_DISCONNECTED',
  });
  expect(f.transport.isConnected()).toBe(false);
});

// 【補足】接続中の Host が消えた（ソケット切断）場合の振る舞い:
//   1. 応答待ちの要求は BROWSER_DISCONNECTED で失敗する
//   2. onConnectionChange の購読者に true → false が通知される
//   3. プロファイルは固定されたまま（別プロファイルへの切り替えは 'already bound' で拒否）
//   4. 購読解除後に再接続しても通知は増えない（unsubscribe が効いている）
it('fails pending requests, tells observers and stays pinned when its Host disappears', async () => {
  const f = await fixture();
  const changes: boolean[] = [];
  const unsubscribe = f.transport.onConnectionChange((connected) =>
    changes.push(connected),
  );
  const socket = await f.start();
  expect(changes).toEqual([true]);
  const result = f.transport.request('ping').catch((e) => e);
  await vi.waitFor(() => expect(f.requests).toHaveLength(1));
  socket.destroy();
  expect(await result).toMatchObject({ code: 'BROWSER_DISCONNECTED' });
  await vi.waitFor(() => expect(changes).toEqual([true, false]));
  expect(f.transport.isConnected()).toBe(false);
  expect(() => f.transport.selectProfile('chrome:profile-b')).toThrow(
    /already bound/,
  );
  unsubscribe();
  await f.transport.start();
  expect(f.transport.isConnected()).toBe(true);
  expect(changes).toEqual([true, false]);
});

// 【補足】接続先ソケットのディレクトリが 0777（誰でも書き込める）なら、差し替え攻撃の恐れがあるため
// 接続せずに TRANSPORT_UNAVAILABLE で失敗することを確認する。
it.skipIf(process.platform === 'win32')(
  'refuses sockets in shared writable directories',
  async () => {
    const f = await fixture();
    fs.chmodSync(path.dirname(f.socketPath), 0o777);
    await expect(f.transport.start()).rejects.toMatchObject({
      code: 'TRANSPORT_UNAVAILABLE',
    });
  },
);

// 【補足】protocol.ts の既定ソケットパス決定を検証する:
//   - QWEN_BROWSER_USE_SOCKET_PATH があればそれを使う
//   - TMPDIR に依存しない（CLI と Host で環境変数が異なっても同じパスになる）
//   - macOS は /private/tmp/qwen-browser-use-<uid>
//   - Linux は /run/user/<uid> が本人所有・0700 ならそれを使い、所有者が違えば /tmp/qwen-browser-use-<uid> にフォールバック
it('keeps deterministic default paths and supports an explicit endpoint', () => {
  expect(
    defaultChromeBridgeSocketPath({
      QWEN_BROWSER_USE_SOCKET_PATH: '/isolated/bridge.sock',
    }),
  ).toBe('/isolated/bridge.sock');
  expect(defaultChromeBridgeSocketPath({ TMPDIR: '/one' })).toBe(
    defaultChromeBridgeSocketPath({ TMPDIR: '/two' }),
  );
  expect(
    defaultChromeBridgeSocketDirectory(123, 'darwin', () => undefined),
  ).toBe('/private/tmp/qwen-browser-use-123');
  expect(
    defaultChromeBridgeSocketDirectory(123, 'linux', () => ({
      isDirectory: () => true,
      uid: 123,
      mode: 0o700,
    })),
  ).toBe('/run/user/123');
  expect(
    defaultChromeBridgeSocketDirectory(123, 'linux', () => ({
      isDirectory: () => true,
      uid: 124,
      mode: 0o700,
    })),
  ).toBe('/tmp/qwen-browser-use-123');
});

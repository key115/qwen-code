/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: 2 つの安全性・期限の性質を検証する。
//   1. src/bridge/socket-path.ts の prepareSocketDirectory(): ソケットの親ディレクトリを作る瞬間に、
//      別の誰かが先回りして危険なディレクトリ（他人所有・公開パーミッション）を作った場合（競合状態）でも拒否する
//   2. transport/chrome-extension-transport.ts のリクエスト期限: 通常のブリッジ要求は 30 秒、
//      CDP コマンド（cdp.send）は CDP_REQUEST_TIMEOUT_MS（120 秒の操作上限より長い）で期限切れになる
// prepareSocketDirectory は native-host/index.ts や discovery.ts から、トランスポートは SDK 本体から使われる。

// A scripted lstat returns the directory seen after mkdir, including a
// concurrent creator that supplied unsafe ownership or permissions.
//
// 日本語
// 台本どおりに振る舞う lstat モックで、mkdir の後に見えるディレクトリを返す。
// これには、安全でない所有者やパーミッションでディレクトリを作った並行の作成者（競合相手）も含まれる。
const lstatMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: lstatMock };
});

// The transport deliberately imports its timers from node:timers (the global
// ones do not exist in the VM realm the recovery path runs in), so
// vi.useFakeTimers() cannot see them; this mock records each request timer
// with its budget instead.
//
// 日本語
// トランスポートはタイマーを意図的に node:timers から import している（回復処理が動く VM レルムには
// グローバルのタイマーが存在しないため）。そのため vi.useFakeTimers() ではそれらを捕捉できない。
// 代わりにこのモックが、リクエストごとのタイマーをその持ち時間（ms）とともに記録する。
// 【補足】fire(ms) は指定した持ち時間のタイマーだけを即座に発火させ、期限切れを任意の順序で再現する。
// unref() はプロセス終了を妨げないための Node タイマーの API で、モックでは自分自身を返すだけ。
const requestTimers = vi.hoisted(() => {
  interface Handle {
    callback: () => void;
    ms: number;
    unref(): Handle;
  }
  const pending = new Map<Handle, { callback: () => void; ms: number }>();
  return {
    pending,
    setTimeout: (callback: () => void, ms?: number) => {
      const handle: Handle = {
        callback,
        ms: ms ?? 0,
        unref: () => handle,
      };
      pending.set(handle, { callback, ms: ms ?? 0 });
      return handle as unknown as NodeJS.Timeout;
    },
    clearTimeout: (handle: unknown) => {
      pending.delete(handle as Handle);
    },
    fire(ms: number) {
      for (const [handle, entry] of [...pending]) {
        if (entry.ms === ms) {
          pending.delete(handle);
          entry.callback();
        }
      }
    },
    reset() {
      pending.clear();
    },
  };
});
vi.mock('node:timers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers')>();
  return {
    ...actual,
    setTimeout: requestTimers.setTimeout,
    clearTimeout: requestTimers.clearTimeout,
  };
});

import {
  CDP_REQUEST_TIMEOUT_MS,
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_ID,
} from './protocol.js';
import { ChromeExtensionTransport } from './transport/chrome-extension-transport.js';
import { prepareSocketDirectory } from './socket-path.js';
import { encodeFrame, FrameDecoder } from './transport/framing.js';

const roots: string[] = [];
const transports: ChromeExtensionTransport[] = [];
const servers: Server[] = [];

beforeEach(() => {
  lstatMock.mockImplementation(
    async (target: string) => await fs.promises.lstat(target),
  );
});

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.stop();
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
  lstatMock.mockReset();
  requestTimers.reset();
});

// 【補足】現在のユーザーの uid。Windows には process.getuid が無いので undefined になり、該当テストは skip する。
const owner =
  typeof process.getuid === 'function' ? process.getuid() : undefined;

// 【補足】lstat の戻り値（fs.Stats）を偽装する最小オブジェクト。0o040000 は「ディレクトリ」を表す
// ファイル種別ビット（S_IFDIR）で、下位ビットにパーミッションを合成する。
function directoryInfo(uid: number, mode: number) {
  return {
    isDirectory: () => true,
    isSymbolicLink: () => false,
    uid,
    mode: 0o040000 | mode,
  };
}

// 【補足】mkdir 直後の lstat で leaf ディレクトリが危険な状態に見えるよう仕込み、拒否されることを確認する。
describe('prepareSocketDirectory creation checks', () => {
  // 【補足】本人所有でもパーミッションが 0755（他人が中を見られる）なら拒否すること。
  it.skipIf(process.platform === 'win32' || owner === undefined)(
    'rejects a permissive directory that appears during creation',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qbu-race-'));
      roots.push(root);
      const leaf = path.join(root, 'leaf');
      lstatMock.mockImplementation(async (target: string) => {
        if (target === leaf) {
          return directoryInfo(owner!, 0o755);
        }
        return await fs.promises.lstat(target);
      });
      await expect(
        prepareSocketDirectory(path.join(leaf, 'bridge.sock')),
      ).rejects.toThrow('private user-owned directory');
    },
  );

  // 【補足】パーミッションが 0700 でも所有者が別ユーザー（uid+1）なら拒否すること。
  it.skipIf(process.platform === 'win32' || owner === undefined)(
    'rejects a foreign-owned directory that appears during creation',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qbu-race-'));
      roots.push(root);
      const leaf = path.join(root, 'leaf');
      lstatMock.mockImplementation(async (target: string) => {
        if (target === leaf) {
          return directoryInfo(owner! + 1, 0o700);
        }
        return await fs.promises.lstat(target);
      });
      await expect(
        prepareSocketDirectory(path.join(leaf, 'bridge.sock')),
      ).rejects.toThrow('private user-owned directory');
    },
  );
});

// 【補足】リクエスト期限の振り分けを検証する。手順:
//   1. 偽の Host（client.hello に hello を返すだけのサーバー）を立て、本物のトランスポートを接続
//   2. cdp.send と ping を同時に発行し、30 秒と CDP_REQUEST_TIMEOUT_MS の 2 種類のタイマーが登録されるのを待つ
//   3. 30 秒タイマーだけ発火 → ping だけが OPERATION_TIMEOUT になり、cdp.send はまだ未決着
//   4. CDP 用タイマーを発火 → cdp.send もメソッド名入りの OPERATION_TIMEOUT になる
// 【推測】CDP コマンドは 120 秒の操作上限ぎりぎりまで実行されうるため、上限より先に期限切れにしないよう長めにしている。
describe('request deadlines', () => {
  it.skipIf(process.platform === 'win32')(
    'lets a CDP command outlive the 120s operation ceiling',
    async () => {
      expect(CDP_REQUEST_TIMEOUT_MS).toBeGreaterThan(120_000);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qbu-transport-'));
      roots.push(root);
      const transport = new ChromeExtensionTransport({
        socketPath: path.join(root, 'bridge.sock'),
      });
      transports.push(transport);
      let socket: Socket | undefined;
      const server = createServer((peer) => {
        socket = peer;
        const decoder = new FrameDecoder();
        peer.on('data', (chunk) => {
          for (const value of decoder.push(chunk))
            if ((value as { type: string }).type === 'client.hello')
              peer.write(
                encodeFrame({
                  type: 'hello',
                  protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
                  extensionId: CHROME_EXTENSION_ID,
                  extensionInstanceId: 'deadline-test',
                  hostInstanceId: 'host',
                  browserSessionId: 'session',
                }),
              );
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) =>
        server.listen(transport.socketPath, resolve),
      );
      await transport.start();

      let cdpSettled = false;
      let cdpResult: unknown;
      const cdp = transport
        .request('cdp.send', { tabId: 1, method: 'Runtime.callFunctionOn' })
        .then(
          (value) => {
            cdpSettled = true;
            cdpResult = value;
          },
          (error: unknown) => {
            cdpSettled = true;
            cdpResult = error;
          },
        );
      const ping = transport
        .request('ping')
        .catch((error: unknown) => error as unknown);

      // The request bodies reach their timer registration on a microtask.
      // リクエスト本体がタイマー登録に到達するのはマイクロタスク（await の後続処理）の中なので、登録を待つ。
      await vi.waitFor(() => {
        const budgets = [...requestTimers.pending.values()].map(
          (entry) => entry.ms,
        );
        expect(budgets).toEqual(
          expect.arrayContaining([30_000, CDP_REQUEST_TIMEOUT_MS]),
        );
      });

      // The non-CDP default still applies to every other bridge request.
      // CDP 以外のすべてのブリッジ要求には、引き続き既定の期限（30 秒）が適用される。
      requestTimers.fire(30_000);
      await expect(ping).resolves.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(cdpSettled).toBe(false);

      requestTimers.fire(CDP_REQUEST_TIMEOUT_MS);
      await cdp;
      expect(cdpResult).toMatchObject({
        code: 'OPERATION_TIMEOUT',
        message: expect.stringContaining('cdp.send'),
      });
      socket!.destroy();
      await vi.waitFor(() => expect(transport.isConnected()).toBe(false));
    },
  );
});

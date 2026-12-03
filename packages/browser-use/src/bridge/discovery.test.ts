/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type Server } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  chromeDiscoveryDirectory,
  discoverChromeProfiles,
  DISCOVERY_DIRECTORY_NAME,
  profileSocketPath,
  type ChromeProfileEndpoint,
} from './discovery.js';
import {
  defaultChromeBridgeSocketDirectory,
  defaultChromeBridgeSocketPath,
} from './protocol.js';

// 【補足】このファイルの役割: src/bridge/discovery.ts（複数 Chrome プロファイルの Native Host を
// 「発見用ディレクトリ」の記録ファイル <hostInstanceId>.json とソケット <hostInstanceId>.sock から列挙する機構）の
// 安全性と後始末を、実際の UNIX ドメインソケットと一時ディレクトリで検証する。
// discoverChromeProfiles() は SDK 側 transport/chrome-extension-transport.ts から呼ばれ、
// 記録ファイルは native-host/index.ts の start() が書き出す。
// 重視している性質: 不正・他人所有・改ざんされた記録は「無視するだけで書き換えも削除もしない」こと、
// そしてプロセスが死んだ Host の残骸だけは削除すること。
// UNIX ソケット／パーミッション前提のテストが多いため、Windows では skipIf で飛ばす。

// 【補足】実ソケットを扱うためタイムアウトを延長。lstat だけをモック化し、通常は本物の lstat に委譲しつつ
// 'foreign-record' シナリオでだけ uid を偽装できるようにする（他ユーザー所有ファイルは実際には作れないため）。
vi.setConfig({ testTimeout: 20_000, hookTimeout: 10_000 });
const lstatMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: lstatMock };
});
const roots: string[] = [];
const servers: Server[] = [];
beforeEach(() =>
  lstatMock.mockImplementation((file: string) => fs.promises.lstat(file)),
);
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 【補足】テスト用の「正常な 1 Host」を用意する:
//   1. /tmp 配下に一時ディレクトリを作る（mkdtemp は 0700 で作るので非公開ディレクトリになる）
//   2. ランダムな UUID を hostInstanceId とし、<id>.sock で接続を受けてすぐ閉じるサーバーを listen
//   3. 同じ情報を <id>.json に 0600 で書き出す（pid は生きているテストプロセス自身）
// 【推測】tmpdir() ではなく /tmp を使うのは、macOS の長い一時パスでソケットパス長上限を超えないため。
async function fixture() {
  const directory = fs.mkdtempSync('/tmp/qbu-discovery-');
  roots.push(directory);
  const hostInstanceId = randomUUID();
  const socketPath = path.join(directory, hostInstanceId + '.sock');
  const endpoint: ChromeProfileEndpoint = {
    extensionInstanceId: 'profile-a',
    hostInstanceId,
    socketPath,
    protocolVersion: 3,
    extensionProtocolVersion: 3,
    pid: process.pid,
  };
  const server = createServer((socket) => socket.end());
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const recordPath = path.join(directory, hostInstanceId + '.json');
  fs.writeFileSync(recordPath, JSON.stringify(endpoint), { mode: 0o600 });
  return { directory, endpoint, server, recordPath };
}

// 【補足】正常な記録は発見結果に含まれ、発見処理が記録ファイルを読むだけで
// 置き換え（inode 変化）も更新（mtime 変化）もしないことを確認する。
test.skipIf(process.platform === 'win32')(
  'accepts a private live record and leaves discovery state unchanged',
  async () => {
    const f = await fixture();
    const before = fs.statSync(f.recordPath);
    expect(await discoverChromeProfiles(f.directory)).toEqual([f.endpoint]);
    expect(fs.statSync(f.recordPath)).toMatchObject({
      ino: before.ino,
      mtimeMs: before.mtimeMs,
    });
  },
);

// 【補足】不正な記録を 1 つずつ作り、どれも発見結果から除外され、かつ記録ファイルの inode・mode・内容が
// 変わらない（＝勝手に修復・削除しない）ことを確認する。各シナリオの意味:
//   invalid-json     : JSON として壊れている
//   wrong-host-id    : 中身の hostInstanceId がファイル名と一致しない
//   external-socket  : socketPath が規則外の別ソケットを指す（接続すらしないことも externalConnected で確認）
//   missing-profile  : extensionInstanceId が欠落
//   invalid-version  : protocolVersion が数値でなく文字列
//   public-record    : 記録ファイルが 0644（他ユーザーから読める）
//   foreign-record   : 記録ファイルの所有者が自分以外（lstat モックで uid を偽装）
//   symlink-record   : 記録ファイルがシンボリックリンク（リンク経由の誘導を防ぐ）
//   regular-socket   : ソケットの位置に通常ファイルがある（その内容 'keep' も消さない）
//   missing-socket   : ソケットが存在しない
//   stale-socket     : 別プロセスが listen 後に終了し、ソケットファイルだけ残っている
// missing/stale でも記録の pid はテストプロセス自身（生存中）なので、残骸として削除はされない。
test
  .skipIf(process.platform === 'win32')
  .each([
    'invalid-json',
    'wrong-host-id',
    'external-socket',
    'missing-profile',
    'invalid-version',
    'public-record',
    'foreign-record',
    'symlink-record',
    'regular-socket',
    'missing-socket',
    'stale-socket',
  ] as const)(
  'ignores %s without replacing or deleting its files',
  async (scenario) => {
    const f = await fixture();
    const endpoint = { ...f.endpoint } as Record<string, unknown>;
    if (scenario === 'wrong-host-id') endpoint['hostInstanceId'] = randomUUID();
    const externalConnected = vi.fn();
    if (scenario === 'external-socket') {
      const externalPath = path.join(f.directory, 'another-host.sock');
      const external = createServer((socket) => {
        externalConnected();
        socket.end();
      });
      servers.push(external);
      await new Promise<void>((resolve) =>
        external.listen(externalPath, resolve),
      );
      endpoint['socketPath'] = externalPath;
    }
    if (scenario === 'missing-profile') delete endpoint['extensionInstanceId'];
    if (scenario === 'invalid-version') endpoint['protocolVersion'] = '3';
    fs.writeFileSync(
      f.recordPath,
      scenario === 'invalid-json' ? '{' : JSON.stringify(endpoint),
    );
    if (scenario === 'public-record') fs.chmodSync(f.recordPath, 0o644);
    if (scenario === 'foreign-record') {
      lstatMock.mockImplementation(async (file: string) => {
        const info = await fs.promises.lstat(file);
        return file === f.recordPath
          ? Object.assign(info, { uid: process.getuid!() + 1 })
          : info;
      });
    }
    if (scenario === 'symlink-record') {
      const target = path.join(f.directory, 'target');
      fs.renameSync(f.recordPath, target);
      fs.symlinkSync(target, f.recordPath);
    }
    if (
      scenario === 'regular-socket' ||
      scenario === 'missing-socket' ||
      scenario === 'stale-socket'
    ) {
      await new Promise<void>((resolve) => f.server.close(() => resolve()));
      if (scenario === 'regular-socket')
        fs.writeFileSync(f.endpoint.socketPath, 'keep');
      if (scenario === 'stale-socket') {
        const dead = spawnSync(
          process.execPath,
          [
            '-e',
            "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
            f.endpoint.socketPath,
          ],
          { timeout: 10_000 },
        );
        expect(dead.error).toBeUndefined();
        expect(dead.status).toBe(0);
        expect(fs.statSync(f.endpoint.socketPath).isSocket()).toBe(true);
      }
    }
    const before = fs.lstatSync(f.recordPath);
    const contents = fs.readFileSync(f.recordPath, 'utf8');
    expect(await discoverChromeProfiles(f.directory)).toEqual([]);
    expect(externalConnected).not.toHaveBeenCalled();
    expect(fs.lstatSync(f.recordPath)).toMatchObject({
      ino: before.ino,
      mode: before.mode,
    });
    expect(fs.readFileSync(f.recordPath, 'utf8')).toBe(contents);
    if (scenario === 'regular-socket')
      expect(fs.readFileSync(f.endpoint.socketPath, 'utf8')).toBe('keep');
  },
);

// 【補足】発見用ディレクトリ自体が 0755（他ユーザーから見える）なら、パーミッションを直さずに例外で拒否すること。
// 勝手に chmod すると、攻撃者が用意したディレクトリを「安全」にしてしまう恐れがあるため。
test.skipIf(process.platform === 'win32')(
  'rejects a public discovery directory instead of repairing its permissions',
  async () => {
    const f = await fixture();
    fs.chmodSync(f.directory, 0o755);
    await expect(discoverChromeProfiles(f.directory)).rejects.toThrow(
      'private user-owned directory',
    );
    expect(fs.statSync(f.directory).mode & 0o777).toBe(0o755);
  },
);

// 【補足】後始末前に強制終了した Host の再現: 子プロセスでソケットを listen して自分の PID を出力し即終了させ、
// 記録の pid をその（もう存在しない）PID に書き換える。ソケットに接続できず PID も死んでいるので、
// 発見処理が記録ファイルとソケットの両方を削除することを確認する。
test.skipIf(process.platform === 'win32')(
  'removes the files of a Host whose process has exited',
  async () => {
    const f = await fixture();
    await new Promise<void>((resolve) => f.server.close(() => resolve()));
    const dead = spawnSync(
      process.execPath,
      [
        '-e',
        "require('node:net').createServer().listen(process.argv[1], () => { console.log(process.pid); process.exit(0); })",
        f.endpoint.socketPath,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(dead.status).toBe(0);
    fs.writeFileSync(
      f.recordPath,
      JSON.stringify({ ...f.endpoint, pid: Number(dead.stdout.trim()) }),
      { mode: 0o600 },
    );

    expect(await discoverChromeProfiles(f.directory)).toEqual([]);
    expect(fs.existsSync(f.recordPath)).toBe(false);
    expect(fs.existsSync(f.endpoint.socketPath)).toBe(false);
  },
);

// 【補足】環境変数で上書きしない場合、発見用ディレクトリは既定ソケットの親ディレクトリ直下の専用サブディレクトリ
// （qwen-hosts）になり、/run/user/<uid> のような共有ベースそのものにはならないことを確認する。
test('publishes into a dedicated directory rather than the socket base', async () => {
  vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', '');
  vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
  // toEqual, not toBe: Object.is ignores asymmetric matchers.
  // toBe ではなく toEqual を使う: toBe が使う Object.is は expect.any() などの非対称マッチャーを解釈しない。
  expect(chromeDiscoveryDirectory()).toEqual(
    process.platform === 'win32'
      ? expect.any(String)
      : path.join(
          path.dirname(defaultChromeBridgeSocketPath()),
          DISCOVERY_DIRECTORY_NAME,
        ),
  );
});

// 【補足】macOS では UNIX ソケットパス（sockaddr_un の sun_path）が 103 バイトに制限される。
// uid が最大値（2^32-1 = 4294967295、桁数最大）でも、ベース + qwen-hosts + <UUID>.sock が収まることを確認する。
test.skipIf(process.platform === 'win32')(
  'the default macOS socket path fits sun_path for the largest uid',
  async () => {
    const base = defaultChromeBridgeSocketDirectory(
      4_294_967_295,
      'darwin',
      () => undefined,
    );
    expect(
      profileSocketPath(path.join(base, DISCOVERY_DIRECTORY_NAME), randomUUID())
        .length,
    ).toBeLessThanOrEqual(103);
  },
);

// 【補足】ソケットのベースディレクトリ（macOS や /run/user の無い Linux では未作成のことがある）も
// 発見用ディレクトリも存在しない場合、両方を 0700 で作成し、空の結果を返すことを確認する。
test.skipIf(process.platform === 'win32')(
  'creates a missing private socket base before its discovery directory',
  async () => {
    const base = fs.mkdtempSync('/tmp/qbu-discovery-base-');
    roots.push(base);
    const directory = path.join(base, 'user-base', 'qwen-hosts');
    expect(await discoverChromeProfiles(directory)).toEqual([]);
    for (const created of [path.dirname(directory), directory])
      expect(fs.statSync(created).mode & 0o777).toBe(0o700);
  },
);

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAuthLine,
  buildUserFrame,
  encodePeerFrame,
  MAX_FRAME_CHARS,
  type PeerFrame,
} from '../../../src/peer/frames.js';
import {
  MAX_SOCKET_PATH_BYTES,
  resolveInboxCandidates,
  startPeerInbox,
  type PeerInbox,
} from '../../../src/peer/inbox.js';
import { dial, makeTempRoot, noUnixSockets } from './helpers.js';

// 【補足】このファイルの役割: src/peer/inbox.ts（peer の受信用 UNIX ドメインソケットサーバー）のテスト。
// inbox は他セッションからの接続を受け、最初に正しい認証行（requiredToken）を確認してから、
// 1 行 1 JSON のフレームを解析して onFrame に渡す。セキュリティ・堅牢性の観点で以下を検証する:
// - ソケットと置き場所ディレクトリの権限（0600 / 0700 = 所有者のみ）、シンボリックリンクの拒否。
// - 認証前・認証失敗後のフレームは一切渡さない。
// - 解析できない行は読み飛ばす、コールバック例外で落ちない、遅い接続・長すぎる行は切断する。
// - 使用中のソケットを奪わず隣の名前で待ち受ける、誰も使っていない残骸は置き換える。
// - close 時のソケット削除、Windows 非対応時のエラー。

// 【補足】テストで使う正しい認証トークン（64 文字）。
const TOKEN = 'a'.repeat(64);

// 【補足】ソケットの置き場所候補。XDG_RUNTIME_DIR（ユーザー専用の実行時ディレクトリ、例 /run/user/1000）を最優先し、
// 最後の候補は /tmp/qwen-socks-<16 桁の nonce>/<pid>.sock。どの候補も sun_path の長さ上限に収まること。
describe('resolveInboxCandidates', () => {
  it.runIf(process.platform !== 'win32')(
    'prefers the runtime directory, then nonce directories that fit sun_path',
    () => {
      const saved = process.env['XDG_RUNTIME_DIR'];
      process.env['XDG_RUNTIME_DIR'] = '/run/user/1000';
      try {
        const candidates = resolveInboxCandidates(4242);
        expect(candidates[0]).toBe('/run/user/1000/qwen-socks/4242.sock');
        expect(candidates.at(-1)).toMatch(
          /^\/tmp\/qwen-socks-[0-9a-f]{16}\/4242\.sock$/,
        );
        for (const candidate of candidates) {
          expect(Buffer.byteLength(candidate)).toBeLessThanOrEqual(
            MAX_SOCKET_PATH_BYTES,
          );
        }
      } finally {
        if (saved === undefined) delete process.env['XDG_RUNTIME_DIR'];
        else process.env['XDG_RUNTIME_DIR'] = saved;
      }
    },
  );
});

describe.skipIf(noUnixSockets)('startPeerInbox', () => {
  let root: string;
  let frames: PeerFrame[];
  const opened: PeerInbox[] = [];
  const servers: net.Server[] = [];

  beforeEach(() => {
    root = makeTempRoot();
    frames = [];
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((inbox) => inbox.close()));
    for (const server of servers.splice(0)) server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 【補足】root/socks/<name> に inbox を起動するヘルパー。onFrame 省略時は frames 配列に記録する。
  async function open(
    name = 'inbox.sock',
    options: {
      lineDeadlineMs?: number;
      onFrame?: (frame: PeerFrame) => void;
    } = {},
  ): Promise<PeerInbox> {
    const inbox = await startPeerInbox({
      socketPath: path.join(root, 'socks', name),
      requiredToken: TOKEN,
      onFrame: options.onFrame ?? ((frame) => frames.push(frame)),
      keepAlive: false,
      ...(options.lineDeadlineMs !== undefined
        ? { lineDeadlineMs: options.lineDeadlineMs }
        : {}),
    });
    opened.push(inbox);
    return inbox;
  }

  // 【補足】mode & 0o777 でパーミッションビットだけを取り出して比較する。同じマシンの他ユーザーが
  // ソケットに接続できないよう、ソケットは 0600、ディレクトリは 0700 で作られること。
  it('binds an owner-only socket in an owner-only directory', async () => {
    const inbox = await open();
    expect(inbox.socketPath).toBe(path.join(root, 'socks', 'inbox.sock'));
    expect(fs.statSync(inbox.socketPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(inbox.socketPath)).mode & 0o777).toBe(
      0o700,
    );
  });

  // 【補足】認証行なし・誤ったトークン・誤り→正しいの順、のどれでもフレームは渡されず、
  // 最初に正しいトークンを提示した接続のフレームだけが onFrame に届く。
  it('delivers frames only after the right token', async () => {
    const inbox = await open();
    const frame = buildUserFrame({ content: 'hello' });

    await dial(inbox.socketPath, encodePeerFrame(frame));
    await dial(
      inbox.socketPath,
      buildAuthLine('b'.repeat(64)) + encodePeerFrame(frame),
    );
    // A refusal is final: a correct auth line after a wrong one changes nothing.
    // 拒否は最終的なもの。誤った認証行の後に正しい認証行を送っても何も変わらない（総当たりを 1 接続内で試させない）。
    await dial(
      inbox.socketPath,
      buildAuthLine('wrong') + buildAuthLine(TOKEN) + encodePeerFrame(frame),
    );
    expect(frames).toEqual([]);

    await dial(inbox.socketPath, buildAuthLine(TOKEN) + encodePeerFrame(frame));
    expect(frames).toEqual([frame]);
  });

  // 【補足】JSON でない行や未知のバージョンの行は読み飛ばし、同じ接続の後続の正しいフレームは処理する。
  it('skips lines that do not parse and keeps reading', async () => {
    const inbox = await open();
    const frame = buildUserFrame({ content: 'after junk' });
    await dial(
      inbox.socketPath,
      `${buildAuthLine(TOKEN)}not json\n{"msgV":9}\n${encodePeerFrame(frame)}`,
    );
    expect(frames).toEqual([frame]);
  });

  // 【補足】onFrame が例外を投げてもサーバーは停止せず、次の接続も受け付ける（2 回とも呼ばれる）。
  it('survives a callback that throws', async () => {
    const onFrame = vi.fn(() => {
      throw new Error('boom');
    });
    const inbox = await open('throwing.sock', { onFrame });
    const line =
      buildAuthLine(TOKEN) + encodePeerFrame(buildUserFrame({ content: 'x' }));
    await dial(inbox.socketPath, line);
    await dial(inbox.socketPath, line);
    expect(onFrame).toHaveBeenCalledTimes(2);
  });

  // 【補足】接続を開いたまま行を完結させない相手（slowloris 型の攻撃に相当）は lineDeadlineMs（ここでは 50ms）で切断し、
  // 上限を超える長い行を送る相手も切断する。dial の end: false で「書いたまま閉じない」状況を作り、
  // 切断されて dial が終わること自体を確認している。
  it('drops a connection that completes no line in time, or sends an over-long one', async () => {
    const inbox = await open('slow.sock', { lineDeadlineMs: 50 });
    const started = Date.now();
    await dial(inbox.socketPath, '{"msgV":1', { end: false });
    expect(Date.now() - started).toBeLessThan(5_000);

    await dial(
      inbox.socketPath,
      buildAuthLine(TOKEN) + 'x'.repeat(MAX_FRAME_CHARS + 16),
      { end: false },
    );
    expect(frames).toEqual([]);
  });

  // 【補足】指定パスで別のプロセスが待ち受け中なら、それを削除して奪わず、
  // 隣に `inbox-<8 桁の 16 進数>.sock` という別名で待ち受ける（生きている他セッションを壊さない）。
  it('binds beside a socket something is still listening on, instead of taking it', async () => {
    const requested = path.join(root, 'socks', 'inbox.sock');
    fs.mkdirSync(path.dirname(requested), { recursive: true });
    const occupant = net.createServer();
    servers.push(occupant);
    await new Promise<void>((resolve) => occupant.listen(requested, resolve));

    const inbox = await open();
    expect(path.basename(inbox.socketPath)).toMatch(
      /^inbox-[0-9a-f]{8}\.sock$/,
    );
    expect(fs.existsSync(requested)).toBe(true);
  });

  it.runIf(process.platform === 'linux')(
    // 【補足】誰も待ち受けていない残骸ファイル（前回異常終了したセッションのソケット等）は置き換えて同じパスを使う。
    'replaces a file nothing listens on',
    async () => {
      const requested = path.join(root, 'socks', 'inbox.sock');
      fs.mkdirSync(path.dirname(requested), { recursive: true });
      fs.writeFileSync(requested, '');
      const inbox = await open();
      expect(inbox.socketPath).toBe(requested);
    },
  );

  // 【補足】非同期の close() と同期の closeSync()（プロセス終了フックなど await できない場面用）の
  // どちらでもソケットファイルが消えること。close() を 2 回呼んでもエラーにならないこと。
  it('removes its socket on close, asynchronously or not', async () => {
    const first = await open('first.sock');
    const second = await open('second.sock');
    await first.close();
    second.closeSync();
    expect(fs.existsSync(first.socketPath)).toBe(false);
    expect(fs.existsSync(second.socketPath)).toBe(false);
    await first.close();
  });

  // 【補足】相対パスや、sun_path の上限（MAX_SOCKET_PATH_BYTES）を超える長いパスは 'bind-failed' で失敗する。
  it('fails with bind-failed for a path it cannot use', async () => {
    await expect(
      startPeerInbox({
        socketPath: 'relative.sock',
        requiredToken: TOKEN,
        onFrame: () => {},
      }),
    ).rejects.toMatchObject({ name: 'PeerEndpointError', code: 'bind-failed' });
    await expect(
      startPeerInbox({
        socketPath: path.join(
          root,
          'x'.repeat(MAX_SOCKET_PATH_BYTES),
          'i.sock',
        ),
        requiredToken: TOKEN,
        onFrame: () => {},
      }),
    ).rejects.toMatchObject({ code: 'bind-failed' });
  });
});

// 【補足】防御的な処理（defensive paths）の検証。ファイルシステムの状態や攻撃的な入力に対しても安全側に倒れることを確認する。
describe.skipIf(noUnixSockets)('startPeerInbox — defensive paths', () => {
  let root: string;
  const opened: PeerInbox[] = [];
  const servers: net.Server[] = [];

  beforeEach(() => {
    root = makeTempRoot();
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((inbox) => inbox.close()));
    for (const server of servers.splice(0)) server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function open(socketPath: string, frames: PeerFrame[] = []) {
    const inbox = await startPeerInbox({
      socketPath,
      requiredToken: TOKEN,
      onFrame: (frame) => frames.push(frame),
      keepAlive: false,
    });
    opened.push(inbox);
    return inbox;
  }

  // 【補足】呼び出し側が明示的に選んだ既存ディレクトリ（例: デプロイ用）の権限は勝手に変えない。ソケット自体は 0600。
  it('leaves the permissions of a directory a caller chose alone', async () => {
    const deploy = path.join(root, 'deploy');
    fs.mkdirSync(deploy);
    fs.chmodSync(deploy, 0o755);
    const inbox = await open(path.join(deploy, 'agent.sock'));
    expect(fs.statSync(deploy).mode & 0o777).toBe(0o755);
    expect(fs.statSync(inbox.socketPath).mode & 0o777).toBe(0o600);
  });

  // 【補足】一方、peer 専用のディレクトリ名（qwen-socks）が緩い権限で既にあれば 0700 に締め直す。
  it('tightens a socket directory that already existed', async () => {
    const socks = path.join(root, 'qwen-socks');
    fs.mkdirSync(socks);
    fs.chmodSync(socks, 0o755);
    await open(path.join(socks, 'inbox.sock'));
    expect(fs.statSync(socks).mode & 0o777).toBe(0o700);
  });

  // 【補足】ディレクトリがシンボリックリンクなら拒否する。攻撃者がリンクを仕込んで、意図しない場所に
  // ソケットを作らせたり権限変更を及ぼしたりするのを防ぐ。
  it('refuses a directory that is a symlink', async () => {
    const real = path.join(root, 'real');
    fs.mkdirSync(real);
    const link = path.join(root, 'link');
    fs.symlinkSync(real, link);
    await expect(open(path.join(link, 'inbox.sock'))).rejects.toMatchObject({
      code: 'bind-failed',
      message: expect.stringContaining('not a directory'),
    });
  });

  // 【補足】要求パスが長さ上限ちょうどで、しかも使用中の場合、別名（接尾辞付き）を付ける余地が無い。
  // そのときも使用中のソケットを奪わず、'no sibling name fits' で失敗する。
  it('fails rather than take a live name when no sibling name fits', async () => {
    const dir = path.join(root, 's');
    fs.mkdirSync(dir);
    const room =
      MAX_SOCKET_PATH_BYTES - Buffer.byteLength(path.join(dir, '.sock'));
    const requested = path.join(dir, `${'n'.repeat(room)}.sock`);
    expect(Buffer.byteLength(requested)).toBe(MAX_SOCKET_PATH_BYTES);
    const occupant = net.createServer();
    servers.push(occupant);
    await new Promise<void>((resolve) => occupant.listen(requested, resolve));
    await expect(open(requested)).rejects.toMatchObject({
      code: 'bind-failed',
      message: expect.stringContaining('no sibling name fits'),
    });
  });

  // 【補足】長すぎる行は、既定の行締め切り（LINE_DEADLINE_MS = 30 秒）を待たずに即座に切断する。
  it('drops an over-long line at once, not at the line deadline', async () => {
    const frames: PeerFrame[] = [];
    const inbox = await startPeerInbox({
      socketPath: path.join(root, 'long.sock'),
      requiredToken: TOKEN,
      onFrame: (frame) => frames.push(frame),
      keepAlive: false,
    });
    opened.push(inbox);
    const started = Date.now();
    await dial(
      inbox.socketPath,
      buildAuthLine(TOKEN) + 'x'.repeat(MAX_FRAME_CHARS + 16),
      { end: false },
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(frames).toEqual([]);
  });

  // 【補足】何も送らずに繋ぎっぱなしの接続があっても、close() はその接続の終了を待たずにすぐ（2 秒未満）終わる。
  it('closes promptly while a connection is still open', async () => {
    const inbox = await open(path.join(root, 'idle.sock'));
    const idle = net.connect({ path: inbox.socketPath });
    idle.on('error', () => {});
    await new Promise<void>((resolve) => idle.on('connect', resolve));
    const started = Date.now();
    await inbox.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    idle.destroy();
  });

  // 【補足】process.platform を Object.defineProperty で一時的に 'win32' に書き換えて Windows を模擬する
  // （通常の代入では書き換えられない読み取り専用プロパティのため）。候補パスは空で、起動は
  // 'unsupported-platform' で失敗する。finally で元のプロパティ定義を必ず戻す。
  it('offers no candidate path on Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(resolveInboxCandidates()).toEqual([]);
      await expect(
        startPeerInbox({ requiredToken: TOKEN, onFrame: () => {} }),
      ).rejects.toMatchObject({ code: 'unsupported-platform' });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});

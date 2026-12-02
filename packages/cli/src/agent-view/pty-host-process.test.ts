/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./pty-host-process.ts の単体テスト。
// Agent View では、各セッションの qwen ワーカーを疑似端末（PTY）上で動かす「PTY ホスト」を独立した子プロセスとして
// 起動し、監視デーモン（supervisor-process.ts）や端末クライアントは Unix ドメインソケット
// （Windows では名前付きパイプ）経由で JSON 行（1 行 1 リクエスト）の RPC と生バイトのアタッチストリームで通信する。
// 検証対象:
// - createAgentViewPtyHostServer: ソケットサーバー側（attachStream / resize / logs / kill / shutdown / status、
//   認証トークン、ソケットのロックファイルとパーミッション、行サイズ上限）
// - connectAgentViewPtyHostProcess / launchAgentViewPtyHostProcess: クライアント側ハンドル
//   （supervisor-process.ts から使われる。exited の確定条件、ホスト ID の照合、起動失敗時の診断情報）
// - runAgentViewPtyHostProcess: 子プロセスのエントリポイント
// - getAgentViewPtyHostSocketPath: ソケットパスの決定（長さ制限・Windows パイプ名）
// PTY 自体は fakeHost()（ファイル末尾付近のヘルパー）で置き換え、実ソケットは一時ディレクトリに作る。
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAgentViewPtyHostServer,
  connectAgentViewPtyHostProcess,
  getAgentViewPtyHostSocketPath,
  INTERNAL_AGENT_VIEW_PTY_HOST_ARG,
  launchAgentViewPtyHostProcess,
  runAgentViewPtyHostProcess,
} from './pty-host-process.js';
import { PTY_HOST_AUTH_TOKEN_ENV, PTY_HOST_ID_ENV } from './pty-host-env.js';
import {
  BoundedOutputRing,
  type AgentViewPtyHostExit,
  type AgentViewPtyHostHandle,
} from './pty-host.js';
import { getAgentViewSessionPaths } from './supervisor-store.js';

// 【補足】テストで作ったソケット用一時ディレクトリの一覧。afterEach でまとめて削除する。
const socketDirs = new Set<string>();

describe('Agent View PTY host process server', () => {
  const servers: Array<{ close(): Promise<void> }> = [];

  // 【補足】各テスト後に、起動したサーバーをすべて閉じ、一時ディレクトリを削除する
  // （Windows の名前付きパイプはファイルではないので削除不要）。splice(0) は配列を空にしつつ中身を取り出す。
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
    await Promise.all(
      [...socketDirs].map((dir) =>
        isWindowsPipePath(dir)
          ? Promise.resolve()
          : fs.rm(dir, { recursive: true, force: true }),
      ),
    );
    socketDirs.clear();
  });

  // 【補足】attachStream 要求が成功応答（JSON 1 行）を返した後、同じソケットが双方向の生ストリームになり、
  // クライアントの入力は PTY へ、PTY の出力はクライアントへ中継されることを検証する。
  it('bridges an attach stream to the PTY handle', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const socket = net.createConnection(socketPath);
    socket.write(`${JSON.stringify({ id: '1', op: 'attachStream' })}\n`);
    await expect(readLine(socket)).resolves.toMatchObject({
      id: '1',
      ok: true,
    });

    socket.write('hello');
    await waitFor(() => host.input === 'hello');

    host.emitData('world');
    await expect(readChunk(socket)).resolves.toBe('world');

    socket.destroy();
  });

  // 【補足】TCP/ソケットではリクエスト行と直後のキー入力が 1 回の受信にまとめて届くことがある。
  // 改行以降の余り（'hello'）を捨てずに PTY へ渡すことを検証する。
  it('forwards input coalesced with the attach request', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const socket = net.createConnection(socketPath);
    socket.write(`${JSON.stringify({ id: '1', op: 'attachStream' })}\nhello`);
    await expect(readLine(socket)).resolves.toMatchObject({
      id: '1',
      ok: true,
    });

    await waitFor(() => host.input === 'hello');
    socket.destroy();
  });

  // 【補足】同時アタッチは 1 つだけ。2 つ目は error.code 'already_attached' で拒否される（入力の混線防止）。
  it('rejects a second attach stream while one is active', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const firstSocket = net.createConnection(socketPath);
    firstSocket.write(`${JSON.stringify({ id: '1', op: 'attachStream' })}\n`);
    await expect(readLine(firstSocket)).resolves.toMatchObject({
      id: '1',
      ok: true,
    });

    const secondSocket = net.createConnection(socketPath);
    secondSocket.write(`${JSON.stringify({ id: '2', op: 'attachStream' })}\n`);
    await expect(readLine(secondSocket)).resolves.toMatchObject({
      id: '2',
      ok: false,
      error: { code: 'already_attached' },
    });

    firstSocket.destroy();
    secondSocket.destroy();
  });

  // 【補足】アタッチ中の接続があってもサーバーの close() がハングせず完了し、その接続も閉じられること。
  it('closes while an attach stream is active', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    await server.listen();

    const socket = net.createConnection(socketPath);
    socket.write(`${JSON.stringify({ id: '1', op: 'attachStream' })}\n`);
    await expect(readLine(socket)).resolves.toMatchObject({
      id: '1',
      ok: true,
    });

    await expect(server.close()).resolves.toBeUndefined();
    await expect(waitForClose(socket)).resolves.toBeUndefined();
  });

  // 【補足】resize（端末サイズ変更）・logs（保持している出力の取得）・kill（シグナル送信）の各 RPC。
  // fakeHost の出力リングバッファは既定 5 バイトなので、'0123456789' のうち末尾 '56789' だけが返る。
  it('handles resize, logs, and kill requests', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    host.emitData('0123456789');
    await expect(
      requestHost(socketPath, 'resize', { columns: 120, rows: 40 }),
    ).resolves.toMatchObject({ resized: true });
    await expect(requestHost(socketPath, 'logs')).resolves.toEqual({
      output: '56789',
    });
    await expect(
      requestHost(socketPath, 'kill', { signal: 'SIGTERM' }),
    ).resolves.toMatchObject({ killed: true });

    expect(host.resizes).toEqual([{ columns: 120, rows: 40 }]);
    expect(host.killedWith).toBe('SIGTERM');
  });

  // 【補足】アタッチ入力を文字列（UTF-8）に変換せずバイトのまま PTY に渡すこと。
  // 文字列化すると不正な UTF-8 バイトが置換文字（U+FFFD）に化け、端末へのキー入力が壊れる。
  it('forwards attach input bytes without UTF-8 re-encoding', async () => {
    const host = fakeHost();
    const rawWrites: Buffer[] = [];
    host.write = (data: Buffer) => {
      rawWrites.push(Buffer.from(data));
    };
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const socket = net.createConnection(socketPath);
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    const request = Buffer.from(
      `${JSON.stringify({ id: 'attach-1', op: 'attachStream' })}\n`,
      'utf8',
    );
    // Latin-1 'e-acute' + 'A': invalid UTF-8 that a transparent
    // transport must deliver verbatim.
    //
    // 日本語
    // Latin-1 の é に A が続く並びは、UTF-8 では不正なバイト列。
    // バイト透過の転送処理では、この並びをそのまま届ける必要がある。
    const keystrokes = Buffer.from([0xe9, 0x41]);
    socket.write(Buffer.concat([request, keystrokes]));
    await waitFor(() => rawWrites.length > 0);
    socket.write(Buffer.from([0xff, 0x00]));
    await waitFor(() => Buffer.concat(rawWrites).length === 4);

    expect([...Buffer.concat(rawWrites)]).toEqual([0xe9, 0x41, 0xff, 0x00]);

    socket.destroy();
  });

  // 【補足】ここから Unix 専用（Windows では skip）のソケットロック関連テスト。
  // `<socket>.lock` に存在しない PID（2147483647）が書かれた古いロックは、死んだプロセスの残骸として回収して listen できる。
  it.skipIf(process.platform === 'win32')(
    'reclaims a stale socket lock left by a dead process',
    async () => {
      const host = fakeHost();
      const socketPath = shortSocketPath();
      await fs.mkdir(path.dirname(socketPath), { recursive: true });
      await fs.writeFile(`${socketPath}.lock`, '2147483647');
      const server = createAgentViewPtyHostServer(host, socketPath);
      servers.push(server);

      await expect(server.listen()).resolves.toBeUndefined();
    },
  );

  // 【補足】生きているサーバーがロック中の同じパスでは listen が 'already in use' で失敗し、
  // 1 つ目を close するとロックが解放されて再利用できること。
  it.skipIf(process.platform === 'win32')(
    'releases the socket lock on close so the path can be reused',
    async () => {
      const host = fakeHost();
      const socketPath = shortSocketPath();
      const first = createAgentViewPtyHostServer(host, socketPath);
      await first.listen();
      const second = createAgentViewPtyHostServer(fakeHost(), socketPath);
      servers.push(second);

      await expect(second.listen()).rejects.toThrow('already in use');
      await first.close();
      await expect(second.listen()).resolves.toBeUndefined();
    },
  );

  // 【補足】入力検証: 0 や小数の端末サイズは拒否し、PTY には渡さない。
  it('rejects non-positive or non-integer resize dimensions', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    await expect(
      requestHost(socketPath, 'resize', { columns: 0, rows: 40 }),
    ).rejects.toThrow('columns must be a positive integer');
    await expect(
      requestHost(socketPath, 'resize', { columns: 120, rows: 2.5 }),
    ).rejects.toThrow('rows must be a positive integer');

    expect(host.resizes).toEqual([]);
  });

  // 【補足】許可リスト外のシグナル（SIGUSR1 等）は拒否する。任意のシグナルを送らせないための制限。
  it('rejects unsupported kill signals', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    await expect(
      requestHost(socketPath, 'kill', { signal: 'SIGUSR1' }),
    ).rejects.toThrow('Agent View PTY host signal is not allowed.');

    expect(host.killedWith).toBeUndefined();
  });

  // 【補足】shutdown 要求後、猶予期間（shutdownGraceMs）内にワーカーが終了しなければ SIGKILL へ格上げする。
  // fakeHost の exited は永遠に解決しないので「TERM を無視するワーカー」を表す。
  it('escalates a TERM-resistant worker to SIGKILL after the grace period', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath, {
      shutdownGraceMs: 20,
    });
    servers.push(server);
    await server.listen();

    await expect(requestHost(socketPath, 'shutdown')).resolves.toEqual({
      shuttingDown: true,
    });
    expect(host.shutdowns).toBe(1);

    await waitFor(() => host.killedWith === 'SIGKILL');
  });

  // 【補足】猶予期間内にワーカーが終了すれば SIGKILL は送らない。
  it('does not escalate when the worker exits within the grace period', async () => {
    const host = fakeHost();
    let resolveExited: (exit: AgentViewPtyHostExit) => void = () => {};
    host.exited = new Promise<AgentViewPtyHostExit>((resolve) => {
      resolveExited = resolve;
    });
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath, {
      shutdownGraceMs: 20,
    });
    servers.push(server);
    await server.listen();

    await expect(requestHost(socketPath, 'shutdown')).resolves.toEqual({
      shuttingDown: true,
    });
    resolveExited({ kind: 'exited', exitCode: 0 });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(host.killedWith).toBeUndefined();
  });

  // 【補足】ホストハンドルに shutdown メソッドが無い場合は SIGTERM による kill で代用する。
  it('falls back to kill(SIGTERM) when the host has no shutdown method', async () => {
    const host = fakeHost();
    delete (host as Partial<typeof host>).shutdown;
    host.exited = Promise.resolve({ kind: 'exited', exitCode: 0 });
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath, {
      shutdownGraceMs: 20,
    });
    servers.push(server);
    await server.listen();

    await expect(requestHost(socketPath, 'shutdown')).resolves.toEqual({
      shuttingDown: true,
    });

    expect(host.killedWith).toBe('SIGTERM');
  });

  // 【補足】認証トークンが設定されたサーバーでは、トークンなしの RPC は 'Unauthorized PTY host request.' で拒否される。
  // トークンは同じユーザーの他プロセスがソケットに接続して操作するのを防ぐためのもの【推測】。
  it('requires auth when the host server has a token', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath, {
      authToken: 'secret',
    });
    servers.push(server);
    await server.listen();

    await expect(requestHost(socketPath, 'status')).rejects.toThrow(
      'Unauthorized PTY host request.',
    );
    await expect(
      requestHost(socketPath, 'status', undefined, 'secret'),
    ).resolves.toMatchObject({
      workerPid: 1234,
    });
  });

  // 【補足】子プロセスのエントリポイント runAgentViewPtyHostProcess が、環境変数 PTY_HOST_AUTH_TOKEN_ENV の
  // トークンでサーバーを保護することを検証する。loadPty で node-pty を偽物に差し替え、起動完了までは
  // status 要求を最大 50 回リトライする。最後に onExit コールバックを呼んでワーカー終了を模擬し、プロセス処理を終わらせる。
  it('wires the env host token into the entrypoint server', async () => {
    const launchDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pty-entrypoint-'),
    );
    socketDirs.add(launchDir);
    const launchPath = path.join(launchDir, 'launch.json');
    await fs.writeFile(
      launchPath,
      JSON.stringify({
        schemaVersion: 1,
        sessionId: 'session-entry',
        argv: ['qwen', '--agent-view-worker'],
        env: { QWEN_AGENT_VIEW_WORKER: '1' },
        entrypoint: 'qwen',
        projectCwd: '/repo',
        activeCwd: '/repo',
        includeDirectories: [],
        terminal: { columns: 80, rows: 24 },
      }),
    );
    let exitCallback: ((event: { exitCode: number }) => void) | undefined;
    const socketPath = shortSocketPath();
    // The token travels via the host env, mirroring the spawn contract.
    //
    // 日本語
    // 起動時の取り決めに合わせ、ホストの環境変数を通じてトークンを渡す。
    const previousToken = process.env[PTY_HOST_AUTH_TOKEN_ENV];
    process.env[PTY_HOST_AUTH_TOKEN_ENV] = 'entry-token';
    try {
      const runPromise = runAgentViewPtyHostProcess({
        launchPath,
        socketPath,
        loadPty: async () => ({
          name: 'injected',
          module: {
            spawn: () => ({
              pid: 4321,
              write: () => {},
              onData: () => ({ dispose: () => {} }),
              onExit: (callback: (event: { exitCode: number }) => void) => {
                exitCallback = callback;
                return { dispose: () => {} };
              },
              resize: () => {},
              kill: () => {},
            }),
          },
        }),
      });
      try {
        let status: unknown;
        for (let attempt = 0; attempt < 50 && status === undefined; attempt++) {
          try {
            status = await requestHost(
              socketPath,
              'status',
              undefined,
              'entry-token',
            );
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }

        expect(status).toEqual({ pid: process.pid, workerPid: 4321 });
        await expect(requestHost(socketPath, 'status')).rejects.toThrow(
          'Unauthorized PTY host request.',
        );
      } finally {
        exitCallback?.({ exitCode: 0 });
        await runPromise;
      }
    } finally {
      if (previousToken === undefined) {
        delete process.env[PTY_HOST_AUTH_TOKEN_ENV];
      } else {
        process.env[PTY_HOST_AUTH_TOKEN_ENV] = previousToken;
      }
    }
  });

  // 【補足】attachStream にも認証が必要（RPC だけでなくストリームも保護する）。
  it('requires auth for attach streams', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath, {
      authToken: 'secret',
    });
    servers.push(server);
    await server.listen();

    const rejectedSocket = net.createConnection(socketPath);
    rejectedSocket.write(
      `${JSON.stringify({ id: '1', op: 'attachStream' })}\n`,
    );
    await expect(readLine(rejectedSocket)).resolves.toMatchObject({
      id: '1',
      ok: false,
      error: { code: 'unauthorized' },
    });

    const acceptedSocket = net.createConnection(socketPath);
    acceptedSocket.write(
      `${JSON.stringify({
        id: '2',
        op: 'attachStream',
        authToken: 'secret',
      })}\nhello`,
    );
    await expect(readLine(acceptedSocket)).resolves.toMatchObject({
      id: '2',
      ok: true,
    });
    await waitFor(() => host.input === 'hello');

    rejectedSocket.destroy();
    acceptedSocket.destroy();
  });

  // 【補足】改行のない 1MiB 超の行を送られたら接続を閉じる（メモリ枯渇攻撃・暴走への対策）。
  it('closes requests with oversized lines', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const socket = net.createConnection(socketPath);
    socket.write('x'.repeat(1024 * 1024 + 1));

    await expect(waitForClose(socket)).resolves.toBeUndefined();
  });

  // 【補足】何も送ってこない接続が開いたままでも close() が完了し、その接続も閉じられること。
  it('closes while a silent request socket is open', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    await server.listen();

    const socket = net.createConnection(socketPath);
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    const closed = waitForClose(socket);

    await expect(server.close()).resolves.toBeUndefined();
    await expect(closed).resolves.toBeUndefined();
  });

  // 【補足】出力保持の上限（1MiB）ちょうどのログを、切り詰めずに logs RPC で返せること（応答行の上限との兼ね合い）。
  it('returns logs near the output retention cap', async () => {
    const host = fakeHost(1024 * 1024);
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    host.emitData('x'.repeat(1024 * 1024));

    await expect(requestHost(socketPath, 'logs')).resolves.toEqual({
      output: 'x'.repeat(1024 * 1024),
    });
  });

  // 【補足】ANSI エスケープシーケンス（'\x1b[0m'）だらけの出力。JSON 化で '\u001b' に膨らんでも正しく返せること。
  it('returns escape-heavy logs near the output retention cap', async () => {
    const host = fakeHost(1024 * 1024);
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const output = '\x1b[0m'.repeat(256 * 1024);
    host.emitData(output);

    await expect(requestHost(socketPath, 'logs')).resolves.toEqual({
      output,
    });
  });

  // 【補足】制御文字（'\x01'）だらけの 1MiB 出力を、クライアント側ハンドルの getOutput() 経由で取得できること。
  // JSON エスケープで約 6 倍に膨らむため、CI の特定ランナー（RUNNER_NAME が 'ecs-qwen-' 始まり）では
  // 遅いので要求タイムアウトを延ばしている。
  it('returns control-byte-heavy logs through the connected handle', async () => {
    const host = fakeHost(1024 * 1024);
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const output = '\x01'.repeat(1024 * 1024);
    host.emitData(output);

    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-control-byte-logs'),
      socketPath,
      undefined,
      process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
        ? { requestTimeoutMs: 60_000 }
        : {},
    );

    await expect(connected.getOutput?.()).resolves.toBe(output);
  });

  // 【補足】セキュリティ: ソケットの親ディレクトリは 0700、ソケットは 0600（所有ユーザーのみ）に制限される。
  it.skipIf(process.platform === 'win32')(
    'restricts Unix socket and parent directory permissions',
    async () => {
      const socketPath = shortSocketPath();
      const server = createAgentViewPtyHostServer(fakeHost(), socketPath);
      servers.push(server);

      await server.listen();

      const [dirStat, socketStat] = await Promise.all([
        fs.stat(path.dirname(socketPath)),
        fs.stat(socketPath),
      ]);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(socketStat.mode & 0o777).toBe(0o600);
    },
  );

  // 【補足】生きているサーバーが使用中のソケットパスでは listen を拒否する（乗っ取り防止）。
  it.skipIf(process.platform === 'win32')(
    'rejects listening on a socket path owned by a live server',
    async () => {
      const socketPath = shortSocketPath();
      const first = createAgentViewPtyHostServer(fakeHost(), socketPath);
      servers.push(first);
      await first.listen();

      const second = createAgentViewPtyHostServer(fakeHost(), socketPath);

      await expect(second.listen()).rejects.toThrow('already in use');
    },
  );

  // 【補足】誰も listen していない古いソケットファイルは置き換えて listen できる。
  it.skipIf(process.platform === 'win32')(
    'replaces a stale socket file when listening',
    async () => {
      const socketPath = shortSocketPath();
      await fs.mkdir(path.dirname(socketPath), { recursive: true });
      await fs.writeFile(socketPath, '');
      const server = createAgentViewPtyHostServer(fakeHost(), socketPath);
      servers.push(server);

      await expect(server.listen()).resolves.toBeUndefined();
    },
  );

  // 【補足】listen していない（＝そのパスを所有していない）サーバーの close() が、別のサーバーが使っている
  // ソケットファイルを誤って削除しないこと。
  it.skipIf(process.platform === 'win32')(
    'does not unlink a socket path taken over by another live server',
    async () => {
      const socketPath = shortSocketPath();
      const replacement = net.createServer((socket) => {
        socket.on('error', () => {});
      });
      await listenServer(replacement, socketPath);
      try {
        const displaced = createAgentViewPtyHostServer(fakeHost(), socketPath);

        await displaced.close();

        await expect(fs.stat(socketPath)).resolves.toBeDefined();
        await expect(connectOnce(socketPath)).resolves.toBe(true);
      } finally {
        replacement.close();
        await removeTestSocket(socketPath);
      }
    },
  );

  // 【補足】セキュリティ: ソケットの親ディレクトリがシンボリックリンクなら拒否する
  // （リンク先を差し替えて別の場所にソケットを作らせる攻撃の防止）。
  it.skipIf(process.platform === 'win32')(
    'rejects a symlinked socket parent directory',
    async () => {
      const realDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qah-real-'));
      const linkDir = path.join(
        os.tmpdir(),
        `qah-link-${process.pid}-${Date.now()}`,
      );
      await fs.symlink(realDir, linkDir);
      const socketPath = path.join(linkDir, 'pty.sock');
      const server = createAgentViewPtyHostServer(fakeHost(), socketPath);
      try {
        await expect(server.listen()).rejects.toThrow('must not be a symlink');
      } finally {
        await fs.rm(linkDir, { force: true });
        await fs.rm(realDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】shutdown RPC がホストの shutdown() を 1 回呼ぶこと。
  it('handles shutdown requests', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    await expect(requestHost(socketPath, 'shutdown')).resolves.toEqual({
      shuttingDown: true,
    });

    expect(host.shutdowns).toBe(1);
  });

  // 【補足】クライアント側ハンドルの shutdown() は RPC を送るだけで、exited を勝手に確定させない（偽の終了を作らない）。
  // サーバーが実際に閉じてエンドポイントが消えた後で、exited が { kind: 'confirmed-shutdown' } になる。
  it('delivers a connected host shutdown without forging its exit', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-1'),
      socketPath,
    );

    connected.shutdown?.();

    await waitFor(() => host.shutdowns === 1);
    // The RPC only starts the drain. Retirement is confirmed after the
    // endpoint disappears, so a replacement cannot race socket teardown.
    //
    // 日本語
    // RPC は終了前の処理を開始するだけ。ホストの終了を確定するのは
    // エンドポイントが消えてからなので、後継ホストの起動とソケットの後片付けは競合しない。
    await expect(
      Promise.race([
        connected.exited.then(() => true),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 100),
        ),
      ]),
    ).resolves.toBe(false);

    servers.splice(servers.indexOf(server), 1);
    await server.close();
    await expect(connected.exited).resolves.toEqual({
      kind: 'confirmed-shutdown',
    });
  });

  // 【補足】SIGKILL でも同様に、エンドポイントが消えた後で { kind: 'confirmed-kill' } として確定する。
  it('waits for the remote endpoint to close after SIGKILL', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-1'),
      socketPath,
    );

    connected.kill('SIGKILL');

    await waitFor(() => host.killedWith === 'SIGKILL');
    servers.splice(servers.indexOf(server), 1);
    await server.close();
    await expect(connected.exited).resolves.toEqual({
      kind: 'confirmed-kill',
    });
  });

  // 【補足】connect で得たハンドル（自分で起動した子プロセスを持たない）では、捕捉可能な SIGINT / SIGTERM では
  // exited を確定せず、SIGKILL かつエンドポイント消滅のときだけ確定することを段階的に検証する。
  it('only resolves exited on SIGKILL for a connected (childless) handle', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-1'),
      socketPath,
    );

    const notSettledWithin = (ms: number) =>
      Promise.race([
        connected.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
      ]);

    // SIGINT is trappable — exited must not settle within a grace window.
    //
    // 日本語
    // SIGINT は捕捉できるため、猶予期間中に exited が確定してはいけない。
    connected.kill('SIGINT');
    await waitFor(() => host.killedWith === 'SIGINT');
    expect(await notSettledWithin(100)).toBe(false);

    // SIGTERM is trappable too (server kill has no SIGKILL escalation) —
    // exited must likewise stay pending for the exit poller to observe.
    //
    // 日本語
    // SIGTERM も捕捉できる。サーバーの kill は SIGKILL に切り替えないため、
    // 同様に、終了を監視するポーリング処理が確認するまで exited は保留のままにする。
    connected.kill('SIGTERM');
    await waitFor(() => host.killedWith === 'SIGTERM');
    expect(await notSettledWithin(100)).toBe(false);

    // SIGKILL is confirmed only after the authenticated RPC lands and the
    // endpoint disappears; replacement launch must wait for socket teardown.
    //
    // 日本語
    // SIGKILL の結果を確定するのは、認証済み RPC が届き、
    // エンドポイントが消えてから。後継ホストはソケットの後片付けを待って起動する。
    connected.kill('SIGKILL');
    await waitFor(() => host.killedWith === 'SIGKILL');
    expect(await notSettledWithin(100)).toBe(false);
    servers.splice(servers.indexOf(server), 1);
    await server.close();
    await expect(connected.exited).resolves.toEqual({
      kind: 'confirmed-kill',
    });
  });

  // 【補足】サーバーが先に閉じて kill / shutdown の RPC が届かない場合でも、exited を確定しない。
  it('keeps exited pending when the kill or shutdown RPC never lands', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    await server.listen();

    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-1'),
      socketPath,
    );

    const notSettledWithin = (ms: number) =>
      Promise.race([
        connected.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
      ]);

    await server.close();

    // A lost RPC must not settle the tracker: the host may still be alive
    // holding the socket lock, and only the exit poller may declare it dead.
    //
    // 日本語
    // RPC が失われても、終了追跡の結果を確定してはいけない。ホストは
    // ソケットのロックを保持したまま生きている可能性があり、終了を確定できるのはポーリング処理だけ。
    connected.kill('SIGKILL');
    expect(await notSettledWithin(100)).toBe(false);
    // shutdown is optional on the handle type; the connected handle always
    // provides it.
    //
    // 日本語
    // ハンドルの型では shutdown は任意だが、接続済みのハンドルには
    // 必ず備わっている。
    connected.shutdown?.();
    expect(await notSettledWithin(100)).toBe(false);
  });

  // 【補足】シグナル省略時の kill() は、node-pty の既定（SIGHUP）ではなく SIGTERM を送る。
  it('defaults a signal-less kill to SIGTERM instead of node-pty SIGHUP', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-1'),
      socketPath,
    );

    connected.kill();
    await waitFor(() => host.killedWith === 'SIGTERM');
  });

  // 【補足】ホストへの status ポーリングが失敗し続けた（サーバー消滅）場合、仮想時間 10 秒後に
  // exited が { kind: 'unreachable' } で確定する。fake timers でポーリング間隔を早送りしている。
  it('resolves connected host exit when status polling fails', async () => {
    vi.useFakeTimers();
    try {
      const host = fakeHost();
      const socketPath = shortSocketPath();
      const server = createAgentViewPtyHostServer(host, socketPath);
      await server.listen();
      const connected = await connectAgentViewPtyHostProcess(
        createLaunch('session-1'),
        socketPath,
      );

      await server.close();
      await vi.advanceTimersByTimeAsync(10000);

      await expect(connected.exited).resolves.toEqual({
        kind: 'unreachable',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】誤ったトークンでの接続は、リトライを繰り返さず即座に失敗すること。
  it('fails fast when connecting with the wrong host token', async () => {
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(fakeHost(), socketPath, {
      authToken: 'expected-token',
    });
    servers.push(server);
    await server.listen();

    await expect(
      connectAgentViewPtyHostProcess(
        createLaunch('session-1'),
        socketPath,
        'wrong-token',
      ),
    ).rejects.toThrow('Unauthorized PTY host request.');
  });

  // 【補足】接続済みハンドルの dispose() はリモートのホストに shutdown を依頼する。
  // その後の status ポーリングで到達できなくなれば exited は { kind: 'unreachable' } で確定する。
  it('disposes a connected host by asking the remote host to shut down', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();

    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-1'),
      socketPath,
    );

    connected.dispose();

    await waitFor(() => host.shutdowns === 1);
    await expect(connected.exited).resolves.toEqual({
      kind: 'unreachable',
    });
  });

  // 【補足】アタッチストリーム確立前の write() は例外にし、入力を捨てたり別経路で送ったりしない。
  it('rejects input written before an attach stream is established', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();
    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-early-write'),
      socketPath,
    );

    expect(() => connected.write(Buffer.from('early'))).toThrow(
      'Agent View PTY host input requires an active attach stream.',
    );
    expect(host.input).toBe('');
  });

  // 【補足】接続済みハンドルの onData() 登録でアタッチストリームが確立され、write() の入力が PTY に届き、
  // PTY の出力がコールバックに届くこと（クライアント側ハンドルの双方向中継）。
  it('bridges data through a connected host handle', async () => {
    const host = fakeHost();
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath);
    servers.push(server);
    await server.listen();
    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-1'),
      socketPath,
    );
    const data: string[] = [];

    const disposable = connected.onData((chunk) => data.push(chunk));

    connected.write(Buffer.from('hello'));
    await waitFor(() => host.input === 'hello');
    host.emitData('output');
    await waitFor(() => data.join('') === 'output');

    disposable?.dispose();
  });

  // 【補足】認証付きサーバーに対して、接続時に渡したトークンが onData / write / getOutput / resize / kill の
  // すべての操作に引き継がれること。
  it('passes auth tokens through connected host handle operations', async () => {
    const host = fakeHost(1024 * 1024);
    const socketPath = shortSocketPath();
    const server = createAgentViewPtyHostServer(host, socketPath, {
      authToken: 'secret',
    });
    servers.push(server);
    await server.listen();
    const connected = await connectAgentViewPtyHostProcess(
      createLaunch('session-token-handle'),
      socketPath,
      'secret',
    );
    const data: string[] = [];

    const disposable = connected.onData((chunk) => data.push(chunk));
    connected.write(Buffer.from('hello'));
    await waitFor(() => host.input === 'hello');
    host.emitData('output');
    await waitFor(() => data.join('') === 'output');
    await expect(connected.getOutput?.()).resolves.toBe('output');
    connected.resize({ columns: 120, rows: 40 });
    await waitFor(() => host.resizes.length === 1);
    connected.kill('SIGTERM');
    await waitFor(() => host.killedWith === 'SIGTERM');

    disposable?.dispose();
  });

  // 【補足】ソケットパスの決定規則:
  // - Unix: <globalDir>/jobs/<sessionId>/tmp/pty-host.sock
  // - Windows: \\.\pipe\qwen-agent-pty-<ハッシュ 12 桁>（名前付きパイプ）
  // - globalDir が長すぎる場合: <tmpdir または /tmp>/qwen-avp-<uid>/<ハッシュ>.sock にフォールバックし、100 バイト未満に収める
  //   （Unix ドメインソケットのパスは OS により約 104〜108 バイトまでという制限があるため）。
  it('computes Unix and Windows host socket paths', () => {
    expect(
      getAgentViewPtyHostSocketPath('session-1', {
        globalDir: '/tmp/qwen-agent-view-test',
        platform: 'linux',
      }),
    ).toBe(
      path.join(
        '/tmp/qwen-agent-view-test',
        'jobs',
        'session-1',
        'tmp',
        'pty-host.sock',
      ),
    );
    expect(
      getAgentViewPtyHostSocketPath('session-1', {
        globalDir: 'C:\\Users\\test\\.qwen',
        platform: 'win32',
      }),
    ).toMatch(/^\\\\\.\\pipe\\qwen-agent-pty-[a-f0-9]{12}$/);

    const fallbackPath = getAgentViewPtyHostSocketPath('session-1', {
      globalDir: path.join(os.tmpdir(), 'qwen-agent-view-test'.repeat(10)),
      platform: 'linux',
    });
    const uid =
      typeof process.getuid === 'function' ? process.getuid() : 'user';
    expect([
      path.join(os.tmpdir(), `qwen-avp-${uid}`),
      path.join('/tmp', `qwen-avp-${uid}`),
    ]).toContain(path.dirname(fallbackPath));
    expect(path.basename(fallbackPath)).toMatch(/^[a-f0-9]{12}\.sock$/);
    expect(Buffer.byteLength(fallbackPath)).toBeLessThan(100);
  });

  // 【補足】globalDir が極端に長くても、フォールバックで 100 バイト未満のパスになること。
  it('returns a short fallback path when the temp directory is long', () => {
    const fallbackPath = getAgentViewPtyHostSocketPath('session-1', {
      globalDir: path.join('/very-long-path'.repeat(20), '.qwen'),
      platform: 'linux',
    });

    expect(Buffer.byteLength(fallbackPath)).toBeLessThan(100);
  });

  // 【補足】TMPDIR がディレクトリでない（ファイルを指している）など使えない場合は、/tmp 配下にフォールバックする。
  it.skipIf(process.platform === 'win32')(
    'skips an unusable fallback socket directory',
    async () => {
      const tmpRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-pty-bad-tmp-'),
      );
      const tmpFile = path.join(tmpRoot, 'tmp-file');
      const previousTmpDir = process.env['TMPDIR'];
      await fs.writeFile(tmpFile, 'not a directory');
      process.env['TMPDIR'] = tmpFile;
      try {
        const fallbackPath = getAgentViewPtyHostSocketPath('session-1', {
          globalDir: path.join('/very-long-path'.repeat(20), '.qwen'),
          platform: 'linux',
        });
        const uid =
          typeof process.getuid === 'function' ? process.getuid() : 'user';

        expect(path.dirname(fallbackPath)).toBe(
          path.join('/tmp', `qwen-avp-${uid}`),
        );
      } finally {
        if (previousTmpDir === undefined) {
          delete process.env['TMPDIR'];
        } else {
          process.env['TMPDIR'] = previousTmpDir;
        }
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ここからクライアント側の応答処理の堅牢性テスト（偽サーバーを net.createServer で直接立てる）。
  // 8MiB を超える応答行は 'response line is too large' で拒否する（暴走・悪意あるサーバーによるメモリ枯渇の防止）。
  it('rejects oversized PTY host responses', async () => {
    const socketPath = shortSocketPath();
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end(`${'x'.repeat(8 * 1024 * 1024 + 1)}\n`);
    });
    await listenServer(server, socketPath);
    try {
      await expect(
        connectAgentViewPtyHostProcess(
          createLaunch('session-oversized-response'),
          socketPath,
          undefined,
          { readyRetries: 3, requestTimeoutMs: 5000 },
        ),
      ).rejects.toThrow('Agent View PTY host response line is too large.');
    } finally {
      server.close();
      await removeTestSocket(socketPath);
    }
  });

  // 【補足】JSON でない応答はプロトコルエラー（AgentViewPtyHostProtocolError）として即座に失敗する。
  it('fails fast on malformed PTY host responses', async () => {
    const socketPath = shortSocketPath();
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end('not-json\n');
    });
    await listenServer(server, socketPath);
    try {
      await expect(
        connectAgentViewPtyHostProcess(
          createLaunch('session-malformed-response'),
          socketPath,
        ),
      ).rejects.toMatchObject({
        name: 'AgentViewPtyHostProtocolError',
      });
    } finally {
      server.close();
      await removeTestSocket(socketPath);
    }
  });

  // 【補足】応答せずに接続を閉じるホストに対して、ハングせず速やかに失敗すること。
  it('rejects promptly when the host closes without a response', async () => {
    const socketPath = shortSocketPath();
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end();
    });
    await listenServer(server, socketPath);
    try {
      await expect(
        connectAgentViewPtyHostProcess(
          createLaunch('session-closed-response'),
          socketPath,
        ),
      ).rejects.toThrow();
    } finally {
      server.close();
      await removeTestSocket(socketPath);
    }
  });

  // 【補足】launchAgentViewPtyHostProcess で起動した子プロセスが準備完了前に終了したら、
  // 終了コード付きのエラーで即座に失敗し、念のため子プロセスに SIGKILL を送ること。
  it('fails quickly when the spawned PTY host exits before ready', async () => {
    const child = fakeChildProcess(2468);
    const launched = launchAgentViewPtyHostProcess(
      {
        schemaVersion: 1,
        sessionId: 'session-early-exit',
        argv: ['qwen'],
        env: {},
        entrypoint: 'qwen',
        projectCwd: '/workspace/project',
        activeCwd: '/workspace/project',
        includeDirectories: [],
        terminal: { columns: 80, rows: 24 },
      },
      {
        globalDir: '/tmp/qwen-agent-view-test',
        spawnProcess: () => child,
      },
    );
    child.emit('exit', 1, null);

    await expect(launched).rejects.toThrow(
      'Agent View PTY host exited before ready (code 1).',
    );
    expect(child.killedWith).toBe('SIGKILL');
  });

  // 【補足】子プロセスの起動自体が 'error' イベントで失敗した場合も同様に即失敗＋SIGKILL。
  it('fails quickly when the spawned PTY host emits an error before ready', async () => {
    const child = fakeChildProcess(2468);
    const launched = launchAgentViewPtyHostProcess(
      createLaunch('session-spawn-error'),
      {
        globalDir: '/tmp/qwen-agent-view-test',
        spawnProcess: () => child,
      },
    );
    child.emit('error', new Error('spawn failed'));

    await expect(launched).rejects.toThrow('spawn failed');
    expect(child.killedWith).toBe('SIGKILL');
  });

  // 【補足】子プロセス起動の取り決め（spawn contract）を検証する:
  // 引数は [内部用フラグ, launch.json のパス, ソケットパス]、環境変数で認証トークンとホスト ID を渡し、
  // 第 3 引数は標準エラー出力のログファイル（*.host-stderr.log）のパス。
  // トークンをコマンドライン引数ではなく環境変数で渡すのは、ps 等で他ユーザーから見えにくくするためと【推測】。
  it('passes the launch file, socket path, and token to spawned PTY hosts', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pty-spawn-'),
    );
    const launch = createLaunch('session-spawn-contract');
    const socketPath = getAgentViewPtyHostSocketPath(launch.sessionId, {
      globalDir,
    });
    socketDirs.add(path.dirname(socketPath));
    const hostId = 'host-spawn-contract';
    const server = await createStatusServer(socketPath, [], hostId);
    const child = fakeChildProcess(2468);
    const spawnProcess = vi.fn(() => child);
    try {
      await launchAgentViewPtyHostProcess(launch, {
        globalDir,
        identity: { hostId, endpoint: socketPath, authToken: 'host-token' },
        spawnProcess,
      });

      expect(spawnProcess).toHaveBeenCalledWith(
        [
          INTERNAL_AGENT_VIEW_PTY_HOST_ARG,
          getAgentViewSessionPaths(launch.sessionId, { globalDir }).launchPath,
          socketPath,
        ],
        expect.objectContaining({
          [PTY_HOST_AUTH_TOKEN_ENV]: 'host-token',
          [PTY_HOST_ID_ENV]: hostId,
        }),
        expect.stringContaining('host-stderr.log'),
      );
    } finally {
      server.close();
      await fs.rm(globalDir, { recursive: true, force: true });
    }
  });

  // 【補足】起動したホストのハンドルを dispose() すると、子プロセスを直接 kill せず shutdown RPC で依頼する。
  it('asks a spawned host to shut down when the handle is disposed', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pty-launch-'),
    );
    const launch = createLaunch('session-dispose-child');
    const socketPath = getAgentViewPtyHostSocketPath(launch.sessionId, {
      globalDir,
    });
    socketDirs.add(path.dirname(socketPath));
    const operations: string[] = [];
    const hostId = 'host-dispose-child';
    const server = await createStatusServer(socketPath, operations, hostId);
    const child = fakeChildProcess(2468);
    try {
      const handle = await launchAgentViewPtyHostProcess(launch, {
        globalDir,
        identity: { hostId, endpoint: socketPath, authToken: 'host-token' },
        spawnProcess: () => child,
      });

      handle.dispose();

      await waitFor(() => operations.includes('shutdown'));
      expect(child.killedWith).toBeUndefined();
      await expect(handle.exited).resolves.toEqual({
        kind: 'unreachable',
      });
    } finally {
      server.close();
      await fs.rm(globalDir, { recursive: true, force: true });
    }
  });

  // 【補足】kill() はまずホストへの kill RPC でワーカーにシグナルを届けてもらい、子プロセス（ホスト自体）は直接殺さない。
  it('asks a spawned host to deliver kill signals before falling back to the child', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pty-kill-'),
    );
    const launch = createLaunch('session-kill-child');
    const socketPath = getAgentViewPtyHostSocketPath(launch.sessionId, {
      globalDir,
    });
    socketDirs.add(path.dirname(socketPath));
    const operations: string[] = [];
    const hostId = 'host-kill-child';
    const server = await createStatusServer(socketPath, operations, hostId);
    const child = fakeChildProcess(2468);
    try {
      const handle = await launchAgentViewPtyHostProcess(launch, {
        globalDir,
        identity: { hostId, endpoint: socketPath, authToken: 'host-token' },
        spawnProcess: () => child,
      });

      handle.kill('SIGTERM');

      await waitFor(() => operations.includes('kill'));
      expect(child.killedWith).toBeUndefined();
    } finally {
      server.close();
      await fs.rm(globalDir, { recursive: true, force: true });
    }
  });

  // 【補足】子プロセスがシグナルで終了した場合（exit コード null、シグナル 'SIGKILL'）、exited は
  // exitCode: 1 とシグナル番号（os.constants.signals.SIGKILL）を含む { kind: 'exited' } になる。
  it('reports child exit signals when they are known', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pty-signal-'),
    );
    const launch = createLaunch('session-child-signal');
    const socketPath = getAgentViewPtyHostSocketPath(launch.sessionId, {
      globalDir,
    });
    socketDirs.add(path.dirname(socketPath));
    const hostId = 'host-child-signal';
    const server = await createStatusServer(socketPath, [], hostId);
    const child = fakeChildProcess(2468);
    try {
      const handle = await launchAgentViewPtyHostProcess(launch, {
        globalDir,
        identity: { hostId, endpoint: socketPath, authToken: 'host-token' },
        spawnProcess: () => child,
      });

      child.emit('exit', null, 'SIGKILL');

      await expect(handle.exited).resolves.toEqual({
        kind: 'exited',
        exitCode: 1,
        signal: os.constants.signals.SIGKILL,
      });
    } finally {
      server.close();
      await fs.rm(globalDir, { recursive: true, force: true });
    }
  });
});

// 【補足】ChildProcess の偽物。EventEmitter で 'exit' / 'error' イベントを手動発火でき、
// kill() で送られたシグナル名を killedWith に記録する。`&` は交差型（intersection type）で、
// 既存の型にプロパティを追加した型を表す。
type FakeChildProcess = ChildProcess & { killedWith?: NodeJS.Signals };

function fakeChildProcess(pid: number): FakeChildProcess {
  const child = new EventEmitter() as ChildProcess;
  Object.defineProperty(child, 'pid', { value: pid });
  child.unref = () => child;
  child.kill = ((signal?: NodeJS.Signals | number) => {
    if (typeof signal === 'string') {
      (child as FakeChildProcess).killedWith = signal;
    }
    return true;
  }) as ChildProcess['kill'];
  return child as FakeChildProcess;
}

// 【補足】PTY ホストハンドル（AgentViewPtyHostHandle）の偽物。実際の PTY を起動せず、
// write された入力（input）、resize の履歴、kill のシグナル、shutdown 回数を記録する。
// emitData() で「PTY からの出力」を模擬し、出力リングバッファ（既定 5 バイト）と onData 購読者へ流す。
// exited は永遠に解決しない Promise（＝ワーカーは終了しない）が既定で、テストごとに差し替える。
function fakeHost(maxOutputBytes = 5): AgentViewPtyHostHandle & {
  input: string;
  resizes: Array<{ columns: number; rows: number }>;
  killedWith?: string;
  shutdowns: number;
  emitData(data: string): void;
} {
  let dataCallbacks: Array<(data: string) => void> = [];
  const host: AgentViewPtyHostHandle & {
    input: string;
    resizes: Array<{ columns: number; rows: number }>;
    killedWith?: string;
    shutdowns: number;
    emitData(data: string): void;
  } = {
    pid: process.pid,
    workerPid: 1234,
    command: ['fake'],
    output: new BoundedOutputRing(maxOutputBytes),
    input: '',
    resizes: [],
    shutdowns: 0,
    exited: new Promise<AgentViewPtyHostExit>(() => {}),
    write(data: Buffer) {
      host.input += data.toString('utf8');
    },
    onData(callback: (data: string) => void) {
      dataCallbacks.push(callback);
      return {
        dispose() {
          dataCallbacks = dataCallbacks.filter((item) => item !== callback);
        },
      };
    },
    resize(size: { columns: number; rows: number }) {
      host.resizes.push(size);
    },
    kill(signal?: string) {
      host.killedWith = signal;
    },
    shutdown() {
      host.shutdowns += 1;
    },
    dispose() {},
    emitData(data: string) {
      host.output.append(data);
      for (const callback of dataCallbacks) {
        callback(data);
      }
    },
  };
  return host;
}

// 【補足】テストごとに一意で短いソケットパスを作る（Unix ソケットのパス長制限を避けるため /tmp 直下を使う）。
// Windows では名前付きパイプのパスを返す。作ったディレクトリは socketDirs に登録して afterEach で消す。
function shortSocketPath(): string {
  const unique = `qah-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${unique}`;
  }
  const socketDir = path.join('/tmp', unique);
  socketDirs.add(socketDir);
  return path.join(socketDir, 'pty.sock');
}

// 【補足】最小限の launch ファイル内容（ワーカー起動情報）を作る。戻り値型は
// `Parameters<typeof fn>[0]`（関数の第 1 引数の型を取り出す TypeScript のユーティリティ型）で、本体の型に追従する。
function createLaunch(
  sessionId: string,
): Parameters<typeof connectAgentViewPtyHostProcess>[0] {
  return {
    schemaVersion: 1,
    sessionId,
    argv: ['qwen'],
    env: {},
    entrypoint: 'qwen',
    projectCwd: '/workspace/project',
    activeCwd: '/workspace/project',
    includeDirectories: [],
    terminal: { columns: 80, rows: 24 },
  };
}

// 【補足】PTY ホストサーバーへ 1 回だけ JSON 行の RPC を送り、応答 1 行を読んで result を返すヘルパー。
// ok !== true ならエラーメッセージ付きで例外にする。
async function requestHost(
  socketPath: string,
  op: string,
  params?: Record<string, unknown>,
  authToken?: string,
): Promise<unknown> {
  const socket = net.createConnection(socketPath);
  socket.write(`${JSON.stringify({ id: '1', op, params, authToken })}\n`);
  const response = await readLine(socket);
  socket.end();
  if (response['ok'] !== true) {
    const error = response['error'];
    const message =
      isRecord(error) && typeof error['message'] === 'string'
        ? error['message']
        : 'Agent View PTY host request failed.';
    throw new Error(message);
  }
  return response['result'];
}

// 【補足】任意の net.Server を指定パスで listen させ、完了（または 'error'）まで待つヘルパー。
async function listenServer(
  server: net.Server,
  socketPath: string,
): Promise<void> {
  if (!isWindowsPipePath(socketPath)) {
    await fs.mkdir(path.dirname(socketPath), { recursive: true });
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

// 【補足】本物の PTY ホストの代わりに、status / kill / shutdown にだけ定型応答する偽サーバー。
// 受け取った op を operations に記録するので、クライアントがどの RPC を送ったかを検査できる。
async function createStatusServer(
  socketPath: string,
  operations: string[] = [],
  hostId?: string,
): Promise<net.Server> {
  if (!isWindowsPipePath(socketPath)) {
    await fs.mkdir(path.dirname(socketPath), { recursive: true });
  }
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const request = JSON.parse(buffer.slice(0, newline)) as {
        id: string;
        op: string;
        params?: Record<string, unknown>;
      };
      operations.push(request.op);
      socket.end(
        `${JSON.stringify({
          id: request.id,
          ok: true,
          result:
            request.op === 'status'
              ? {
                  ...(hostId ? { hostId } : {}),
                  pid: process.pid,
                  workerPid: 1234,
                }
              : request.op === 'kill'
                ? { killed: true }
                : { shuttingDown: true },
        })}\n`,
      );
    });
  });
  await listenServer(server, socketPath);
  return server;
}

// 【補足】ソケットが閉じる（またはエラーになる）まで待つ。
async function waitForClose(socket: net.Socket): Promise<void> {
  if (socket.destroyed) return;
  await new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
    socket.once('error', () => resolve());
  });
}

// 【補足】ソケットに接続できるか（誰かが listen しているか）を 1 回だけ試す。
async function connectOnce(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

// 【補足】ソケットから改行までの 1 行を読み、JSON として解析する。読み終えたらリスナーを外す
// （外さないと後続のアタッチストリームのデータまで横取りしてしまう）。
async function readLine(socket: net.Socket): Promise<Record<string, unknown>> {
  const line = await new Promise<string>((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      cleanup();
      resolve(buffer.slice(0, newline));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.once('error', onError);
  });
  return JSON.parse(line) as Record<string, unknown>;
}

// 【補足】次に届くデータ 1 チャンクを文字列で返す。
async function readChunk(socket: net.Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    socket.once('data', (chunk) => resolve(chunk.toString('utf8')));
    socket.once('error', reject);
  });
}

// 【補足】条件が真になるまで 10ms 間隔で最大 20 回（約 200ms）ポーリングし、満たされなければ例外。
// 非同期に届くソケットのデータを待つための簡易ヘルパー。
async function waitFor(assertion: () => boolean): Promise<void> {
  for (let index = 0; index < 20; index++) {
    if (assertion()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition.');
}

// 【補足】プレーンオブジェクトかを判定する型ガード（戻り値型 `value is ...` で呼び出し側の型を絞り込む）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 【補足】Windows の名前付きパイプのパス（\\.\pipe\...）かどうか。
function isWindowsPipePath(socketPath: string): boolean {
  return socketPath.startsWith('\\\\.\\pipe\\');
}

// 【補足】テスト用ソケットのディレクトリを削除する（名前付きパイプは削除不要）。
async function removeTestSocket(socketPath: string): Promise<void> {
  if (isWindowsPipePath(socketPath)) return;
  await fs.rm(path.dirname(socketPath), { recursive: true, force: true });
}

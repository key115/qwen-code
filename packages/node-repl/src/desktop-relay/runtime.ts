/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Production wiring: the processes, sockets and files the agent touches. （本番用の配線: エージェントが扱うプロセス、ソケット、ファイル） */

// 【補足】このファイルの役割: agent.ts / acp-relay.ts / mcp-child-relay.ts が抽象化している依存の
// 本番実装をまとめ、組み立てる。
// - runAgent(): launchd から `desktop-relay agent` として起動されたときの入口（cli.ts から呼ばれる）。
// - runRelay(): 承認後に node_repl 子プロセスを起動し、AcpRelay でデーモンと中継する。
// - spawnNodeRepl() / openWsSocket(): 子プロセスと WebSocket の具体的な実装。
// - createRecordStore(): 状態ファイル <home>/active.json の読み書き。
// - acquireConsentLock(): プロセス間で同意ダイアログを排他するロック。

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import WebSocket, { type RawData } from 'ws';
import {
  AcpRelay,
  type AcpRelayEnd,
  type OpenRelaySocket,
} from './acp-relay.js';
import {
  serveConnection,
  type ConnectRequest,
  type RelayRecord,
  type RelayRecordPhase,
} from './agent.js';
import { askConsent, notify } from './consent.js';
import { DESKTOP_RELAY_PORT } from './constants.js';
import { McpChildRelay, type ChildChannel } from './mcp-child-relay.js';

/** `dist/index.js`: started without arguments it is the plain node_repl server. （`dist/index.js` のパス。引数なしで起動すると通常の node_repl MCP サーバーになる） */
export function nodeReplEntry(): string {
  return fileURLToPath(new URL('../index.js', import.meta.url));
}

// 【補足】自パッケージの package.json からバージョンを読む（install の既定 spec や ACP の clientInfo に使う）。
// 読めなければ '0.0.0'。
export function packageVersion(): string {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Starts node_repl with `cwd` as its cell base, so `@qwen-code/cua-sdk`
 * resolves from the runtime installed next to it.
 *
 * 日本語
 * `cwd` をセルの基準ディレクトリとして node_repl を起動する。これにより `@qwen-code/cua-sdk` が
 * 隣にインストールされたランタイム（<home>/node_modules）から解決される。
 * 【補足】子プロセスの stdin/stdout は改行区切りの JSON-RPC（MCP stdio トランスポート）。
 * stderr は親（＝launchd の agent.log）にそのまま流す。戻り値の ChildChannel は
 * mcp-child-relay.ts の McpChildRelay が使う。
 */
export function spawnNodeRepl(cwd: string): ChildChannel {
  const child = spawn(process.execPath, [nodeReplEntry()], {
    cwd,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let messageListener: ((message: unknown) => void) | undefined;
  const exitListeners: Array<(reason: string) => void> = [];
  let exited = false;
  const onExit = (reason: string) => {
    if (exited) return;
    exited = true;
    for (const listener of exitListeners) listener(reason);
  };
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.trim()) return;
    try {
      messageListener?.(JSON.parse(line));
    } catch {
      // Not a JSON-RPC line.
      // JSON-RPC の行ではない（無視する）。
    }
  });
  // A write after exit fails with EPIPE; the exit event already reports it.
  // 終了後の書き込みは EPIPE で失敗するが、終了自体は exit イベントで報告済みなので無視する。
  child.stdin.on('error', () => undefined);
  child.on('exit', (code, signal) =>
    onExit(signal ? `signal ${signal}` : `exit code ${code}`),
  );
  child.on('error', (error) => onExit(error.message));
  return {
    send: (message) => {
      if (!exited) child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    onMessage: (listener) => {
      messageListener = listener;
    },
    onExit: (listener) => {
      exitListeners.push(listener);
    },
    close: () => {
      child.stdin.end();
      child.kill('SIGTERM');
    },
  };
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

// 【補足】ws ライブラリで WebSocket を開き、acp-relay.ts が期待する RelaySocket の形に合わせるアダプタ。
// ハートビート監視: デーモンからの ping が 35 秒途絶えたら接続を強制終了する。
export const openWsSocket: OpenRelaySocket = (url, headers, handlers) => {
  // `ws` sends no Origin header unless asked, which keeps the daemon's
  // cross-site check out of the way for this non-browser client.
  // `ws` は明示しない限り Origin ヘッダーを送らないため、ブラウザではないこのクライアントは
  // デーモンのクロスサイトチェックの対象にならない。
  const ws = new WebSocket(url, { headers, handshakeTimeout: 15_000 });
  let failure: string | undefined;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  const refreshHeartbeat = () => {
    clearTimeout(heartbeat);
    // The daemon pings every 15 s; allow two intervals plus network latency.
    // デーモンは 15 秒ごとに ping を送る。2 回分の間隔とネットワーク遅延を見込んで待つ。
    heartbeat = setTimeout(() => {
      failure = 'The daemon stopped sending heartbeat pings.';
      ws.terminate();
    }, 35_000);
  };
  ws.on('open', () => {
    refreshHeartbeat();
    handlers.open();
  });
  ws.on('ping', refreshHeartbeat);
  ws.on('message', (data) => handlers.message(rawToString(data)));
  ws.on('error', (error) => {
    failure = error.message;
  });
  ws.on('close', (code, reason) => {
    clearTimeout(heartbeat);
    handlers.close(code, reason.toString('utf8') || failure || '');
  });
  return {
    send: (data) => ws.send(data),
    close: () => ws.close(),
  };
};

export interface RecordStore {
  read(): RelayRecord | undefined;
  write(record: RelayRecord): void;
}

// 【補足】active.json の読み書き。書き込みは一時ファイルに書いてから rename することで原子的に置き換え、
// 別プロセスが書きかけのファイルを読まないようにする。パーミッションは 0600（所有者のみ）。
export function createRecordStore(home: string): RecordStore {
  const file = path.join(home, 'active.json');
  return {
    read: () => {
      try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8')) as RelayRecord;
        return typeof value.origin === 'string' &&
          typeof value.sessionId === 'string'
          ? value
          : undefined;
      } catch {
        return undefined;
      }
    },
    write: (record) => {
      fs.mkdirSync(home, { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, {
        mode: 0o600,
      });
      fs.renameSync(temporary, file);
    },
  };
}

// 【補足】pid のプロセスのコマンドライン（`ps -o command=`）が processIdentity と一致するか確認する。
// runAgent() で process.title を processIdentity に設定しているため、一致すればリレープロセス本人と判断できる。
// pid が別プロセスに再利用されていても誤って SIGTERM を送らないための安全策。
export function ownsRelayProcess(
  pid: number,
  processIdentity: string,
): boolean {
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
    encoding: 'utf8',
  });
  return result.status === 0 && result.stdout.trim() === processIdentity;
}

/** A kernel-owned mutex across inetd processes; no stale file after a crash. （inetd で起動される複数プロセス間の、OS カーネルが管理するミューテックス。クラッシュしてもロックファイルが残らない） */
// 【補足】ポート 47822 を排他的に listen できればロック取得、EADDRINUSE なら他プロセスが保持中として
// undefined を返す。プロセスが死ねば OS がポートを解放するので、ロックファイル方式のような後始末が不要。
export function acquireConsentLock(
  port = DESKTOP_RELAY_PORT + 1,
): Promise<(() => void) | undefined> {
  return new Promise((resolve, reject) => {
    // This port accepts no protocol or data. It only excludes another prompt.
    // このポートはどんなプロトコルもデータも受け付けない。別の確認ダイアログを排除するためだけのもの。
    const lock = net.createServer((socket) => socket.destroy());
    lock.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve(undefined);
      else reject(error);
    });
    lock.listen({ host: '127.0.0.1', port, exclusive: true }, () =>
      resolve(() => {
        lock.close();
      }),
    );
  });
}

// 【補足】リレー終了理由を active.json に記録する phase/message に変換する。
// 子プロセス（node_repl）の異常終了が最優先で failed になる。
function endMessage(
  end: AcpRelayEnd,
  childExit: string | undefined,
): { phase: RelayRecordPhase; message?: string } {
  if (childExit !== undefined) {
    return { phase: 'failed', message: `node_repl exited (${childExit})` };
  }
  switch (end.reason) {
    case 'failed':
      return { phase: 'failed', message: `${end.code}: ${end.message}` };
    case 'closed':
      return { phase: 'stopped', message: `connection closed (${end.detail})` };
    default:
      return { phase: 'stopped' };
  }
}

// 【補足】承認された接続 1 件分のリレーを最後まで実行する（agent.ts の after() から呼ばれる）。
// 1. node_repl 子プロセスを起動し McpChildRelay で包む
// 2. AcpRelay でデーモンの /acp に接続し、フェーズ変化を active.json に記録・通知
// 3. 子プロセス終了やシグナル（SIGTERM 等: `disconnect` コマンドや置き換え時）で relay.stop()
// 4. relay.run() の完了を待ち、子プロセスを閉じ、最終状態を記録して終了通知を出す
async function runRelay(
  request: ConnectRequest,
  home: string,
  store: RecordStore,
): Promise<void> {
  const host = new URL(request.daemonUrl).host;
  // A replacement relay owns the record once it has written its own pid.
  // 置き換え後のリレーが自分の pid を書き込んだ時点で、レコードの所有権はそちらに移る。
  // 【補足】そのため current.pid が自分でなければ何も書かない（新しいリレーの状態を上書きしない）。
  const update = (phase: RelayRecordPhase, message?: string) => {
    const current = store.read();
    if (current?.pid !== process.pid) return;
    store.write({
      pid: phase === 'stopped' || phase === 'failed' ? null : process.pid,
      processIdentity: current.processIdentity,
      origin: current.origin,
      daemonUrl: current.daemonUrl,
      sessionId: current.sessionId,
      phase,
      ...(message === undefined ? {} : { message }),
      updatedAt: new Date().toISOString(),
    });
  };

  const child = spawnNodeRepl(home);
  const mcp = new McpChildRelay(child);
  const relay = new AcpRelay({
    daemonUrl: request.daemonUrl,
    sessionId: request.sessionId,
    ...(request.token === undefined ? {} : { token: request.token }),
    ...(request.workspace === undefined
      ? {}
      : { workspace: request.workspace }),
    clientVersion: packageVersion(),
    rpc: mcp,
    openSocket: openWsSocket,
    onPhase: (phase) => {
      update(phase);
      if (phase === 'connected') {
        void notify(
          `A Qwen Code session on ${host} is now using this computer. Disconnect it from the Web Shell to stop.`,
        );
      }
    },
  });

  // 【補足】closing は自分から子プロセスを閉じた後の exit を「異常終了」と誤判定しないためのフラグ。
  let closing = false;
  let childExit: string | undefined;
  child.onExit((reason) => {
    if (closing) return;
    childExit = reason;
    relay.stop();
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(signal, () => relay.stop());
  }

  const end = await relay.run();
  closing = true;
  mcp.close();
  const { phase, message } = endMessage(end, childExit);
  update(phase, message);
  await notify(`The Qwen Code session on ${host} stopped using this computer.`);
}

/** Serves the connection launchd accepted and handed over as stdin/stdout. （launchd が受け付けて stdin/stdout として渡してきた接続を処理する） */
export async function runAgent(home: string): Promise<void> {
  // Under launchd the accepted connection is stdin and stdout; nothing on
  // this path writes to stdout, so the socket carries only the reply.
  // launchd 配下では受け付けた接続が stdin と stdout になる。この経路では何も stdout に書かないので、
  // ソケットに流れるのは HTTP レスポンスだけになる。
  // 【補足】fd 0（stdin）を net.Socket として包み、読み書き両用のソケットとして扱う。
  const socket = new net.Socket({ fd: 0, readable: true, writable: true });
  const store = createRecordStore(home);
  const processIdentity = `qwen-desktop-relay-${randomBytes(8).toString('hex')}`;
  process.title = processIdentity;
  await serveConnection(socket, {
    http: {
      port: DESKTOP_RELAY_PORT,
      version: packageVersion(),
      pid: process.pid,
      processIdentity,
      acquireConsentLock,
      askConsent: (message) => askConsent(message),
      readRecord: store.read,
      writeRecord: store.write,
      ownsProcess: ownsRelayProcess,
      terminate: (pid) => {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // Already gone.
          // すでに終了している。
        }
      },
      startRelay: (request) => runRelay(request, home, store),
    },
  });
}

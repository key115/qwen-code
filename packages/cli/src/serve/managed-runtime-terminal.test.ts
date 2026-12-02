/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-terminal.ts の ManagedRuntimeTerminals のテスト。
// ManagedRuntimeTerminals は Managed Runtime ワーカーの対話端末（PTY）をホストするクラスで、
// ワーカーの内部 HTTP サーバーの 'upgrade' イベントで WebSocket 接続を受け、
// bearer トークン + リース（lease ID / epoch）で認証し、端末をセッション単位で所有・上限管理する。
// 本番では managed-runtime-attestation-worker.ts が生成し、managed-terminal-routes.ts が control() を使う。
// このテストは実際に HTTP サーバーを 127.0.0.1 の空きポートで起動し、ws クライアントで接続して
// シェルに `echo` を打ち込むという E2E に近い形で、認証・ルート・所有権・上限・再生（replay）・
// 制御操作（terminal-status / terminal-terminate）を検証する。
// 後半ではホストの負荷に応じたタイムアウト（watchdog）設計自体もテストしている。
import { createServer, type Server } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  ManagedRuntimeTerminals,
  MANAGED_RUNTIME_TERMINAL_ROUTE,
  MAX_MANAGED_SESSION_TERMINALS,
  TERMINAL_RELEASE_EXIT_CODE,
} from './managed-runtime-terminal.js';
import {
  WebTerminalRegistry,
  WEB_TERMINAL_FAILURE_EXIT_CODE,
} from '@qwen-code/qwen-code-core/services/web-terminal-registry.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

// 【補足】IDENTITY はワーカー側が期待する認証情報。AUTH_HEADERS（下）がこれに一致するヘッダー。
// WORKSPACE_CWD は端末を起動する作業ディレクトリ（テストではカレントディレクトリ）。
const IDENTITY = { token: 'test-token', leaseId: 'lease-1', epoch: 7 };
const WORKSPACE_CWD = process.cwd();
// Sampled once: the watchdogs, the ceiling and the self-test's arm must all
// agree, and the load-average predicate can cross its threshold between
// module load and a test body running minutes later.
// （訳）一度だけ評価する: watchdog（各待機のタイムアウト）、上限（テストのタイムアウト）、
// 自己テストの分岐はすべて同じ判定に揃っている必要があるが、ロードアベレージによる判定は
// モジュール読み込み時と数分後のテスト本体実行時とで閾値をまたいで変わり得るため。
// 【補足】isSlowTestHost() は ../test-utils/slow-test-host.ts にあり、CI の共有プール
// （RUNNER_NAME が ecs-qwen- で始まる）か、負荷が高いホストなら true を返す。
const SLOW_HOST = isSlowTestHost();
// The ecs-qwen pool runs several jobs at once; a slow-but-healthy PTY spawn or
// replay can outlast a flat 15s watchdog even though that pool's suite ceiling
// is 60s. Keep the fast arm for idle hosts.
// （訳）ecs-qwen プールは複数ジョブを同時に走らせるため、遅いが正常な PTY 起動や
// 再生（replay）が一律 15 秒の watchdog を超えることがある（そのプールのスイート上限は 60 秒なのに）。
// 空いているホストでは速い方の値を使う。
const WAIT_TIMEOUT_MS = SLOW_HOST ? 45_000 : 15_000;
// The heaviest case chains MAX_MANAGED_SESSION_TERMINALS attaches for one
// Session, one attach for another Session, and one replacement after release
// (a connect wait and an echo wait each), plus the refused extra attach and
// the close wait after a release.
// （訳）最も重いケースでは、1 つのセッションに MAX_MANAGED_SESSION_TERMINALS 個の接続、
// 別セッションに 1 個、解放後の置き換えに 1 個（それぞれ接続待ちとエコー待ちの 2 つ）が連鎖し、
// さらに拒否される追加接続と、解放後のクローズ待ちが加わる。
// 【補足】MAX_MANAGED_SESSION_TERMINALS は 4 なので (4 + 2) * 2 + 2 = 14 個の待機窓。
const MAX_CHAIN_WINDOWS = (MAX_MANAGED_SESSION_TERMINALS + 2) * 2 + 2;
// One extra window absorbs setup outside those waits. The ceiling is
// file-wide on a slow host so no test is decided by the pool ceiling before
// one of its own watchdogs reports. The fast arm stays undefined so it
// inherits the lane's grant (the config's 15s, macOS's 60s, or the autofix
// gate's --testTimeout=60000) instead of outranking it.
// （訳）追加の 1 窓はそれらの待機以外のセットアップ分を吸収する。遅いホストでは上限を
// ファイル全体に適用し、どのテストも自分の watchdog が報告する前にプールの上限で
// 打ち切られないようにする。速い側は undefined のままにして、レーン側の設定
// （設定ファイルの 15 秒、macOS の 60 秒、autofix ゲートの --testTimeout=60000）を
// 上書きせずに継承する。
const TEST_CEILING = SLOW_HOST
  ? WAIT_TIMEOUT_MS * (MAX_CHAIN_WINDOWS + 1)
  : undefined;

// Counts the watchdog timers a test starts, so the heaviest body can prove it
// fits inside the declared chain.
// （訳）テストが開始した watchdog タイマーの数を数え、最も重いテスト本体が
// 宣言した連鎖の範囲に収まっていることを証明できるようにする。
let watchdogCount = 0;

// 【補足】正しい認証ヘッダー一式。Cache-Control: no-store も必須で、欠けると 400 になる（下のテスト参照）。
const AUTH_HEADERS = {
  Authorization: 'Bearer test-token',
  'Cache-Control': 'no-store',
  'X-Qwen-Managed-Lease-Id': 'lease-1',
  'X-Qwen-Managed-Lease-Epoch': '7',
};

let server: Server | undefined;
let terminals: ManagedRuntimeTerminals | undefined;
const sockets: WebSocket[] = [];
// A socket handed to an 'upgrade' listener is not destroyed by
// closeAllConnections() and survives the client's FIN, so it keeps close()
// from ever completing. Held here so teardown can release it after close().
// （訳）'upgrade' リスナーに渡されたソケットは closeAllConnections() で破棄されず、
// クライアントの FIN 後も残るため、close() がいつまでも完了しない。
// close() の後でティアダウンが解放できるよう、ここに保持しておく。
let unansweredUpgrade: Duplex | undefined;

// 【補足】各テスト後の後始末: 開いた WebSocket を強制終了し、端末群を dispose し、
// HTTP サーバーを閉じる。close() を await しないのは意図的（下のコメントとテスト参照）。
afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // already gone
      // （訳）既に閉じられている
    }
  }
  terminals?.dispose();
  terminals = undefined;
  if (server) {
    const closing = server;
    server = undefined;
    // An unanswered upgrade counts against close() but is not destroyed by
    // closeAllConnections(), so awaiting the callback would burn another
    // full timeout after the test already reported.
    // （訳）応答されない upgrade は close() の完了を妨げるが closeAllConnections() では
    // 破棄されないので、コールバックを await すると、テストが結果を報告した後でさらに
    // タイムアウト 1 回分を浪費してしまう。
    closing.close();
    closing.closeAllConnections();
  }
  // Released only after close() was issued: destroying it earlier would let
  // an awaited close() complete and unpin the teardown regression above.
  // （訳）close() を発行した後で解放する。先に破棄すると await した close() が完了できてしまい、
  // 上記のティアダウン回帰を検出できなくなる（テストが無意味になる）。
  unansweredUpgrade?.destroy();
  unansweredUpgrade = undefined;
});

// 【補足】start(): テスト対象の ManagedRuntimeTerminals を作り、通常リクエストには 404 を返す
// HTTP サーバーに upgrade リスナーを登録して、127.0.0.1 の空きポート（0 指定）で listen する。
// 戻り値は実際に割り当てられたポート番号。
async function start(): Promise<number> {
  terminals = new ManagedRuntimeTerminals(IDENTITY, WORKSPACE_CWD, process.env);
  server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  terminals.register(server);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server!.address() as AddressInfo).port;
}

// 【補足】terminalUrl(): 端末 WebSocket の URL を組み立てる。cwd パラメータは名前に反して
// 「Runtime セッションのセレクター」（どのセッションの端末か）として使われ、replay=1 で
// 再接続時に過去の出力（スクロールバック）を再生させる。
function terminalUrl(
  port: number,
  terminalId: string,
  selector: string,
): string {
  return (
    `ws://127.0.0.1:${port}${MANAGED_RUNTIME_TERMINAL_ROUTE.path}` +
    `?terminalId=${terminalId}&cwd=${encodeURIComponent(selector)}&replay=1`
  );
}

// 【補足】open(): WebSocket を開き、ソケット本体と「接続完了」を表す Promise を返す。
// 接続完了前にリスナーを登録したいケース（replay テスト）のためにソケットを別に返している。
// 'unexpected-response' はサーバーが 101 以外（401/409/429 など）で upgrade を拒否したときのイベントで、
// ステータスコードを status としてエラーに付けて reject する。
function open(
  port: number,
  terminalId: string,
  selector: string,
  headers: Record<string, string> = AUTH_HEADERS,
): { ws: WebSocket; opened: Promise<WebSocket> } {
  const ws = new WebSocket(terminalUrl(port, terminalId, selector), {
    headers,
  });
  sockets.push(ws);
  const opened = new Promise<WebSocket>((resolve, reject) => {
    watchdogCount += 1;
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('terminal attach timed out'));
    }, WAIT_TIMEOUT_MS);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(
        Object.assign(new Error('upgrade refused'), { status: res.statusCode }),
      );
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return { ws, opened };
}

// 【補足】connect(): open() の簡易版。接続完了 Promise だけを返す。
function connect(
  port: number,
  terminalId: string,
  selector: string,
  headers: Record<string, string> = AUTH_HEADERS,
): Promise<WebSocket> {
  return open(port, terminalId, selector, headers).opened;
}

/** Waits until the terminal echoed the marker text. （端末が目印の文字列をエコーするまで待つ） */
function waitForOutput(ws: WebSocket, marker: string): Promise<string> {
  return new Promise((resolve, reject) => {
    watchdogCount += 1;
    let buffer = '';
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`output marker ${marker} timed out`));
    }, WAIT_TIMEOUT_MS);
    const onMessage = (data: Buffer | string) => {
      // Terminal output arrives as binary UTF-8 frames; control frames are
      // NUL-prefixed text and never contain the marker.
      // （訳）端末出力はバイナリの UTF-8 フレームで届く。制御フレームは NUL 始まりのテキストで、
      // 目印の文字列を含むことはない。
      buffer += data.toString();
      if (buffer.includes(marker)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(buffer);
      }
    };
    ws.on('message', onMessage);
  });
}

/** Waits for the server to close the socket after a release control frame. （release 制御フレーム送信後、サーバーがソケットを閉じるまで待つ） */
function waitForClose(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    watchdogCount += 1;
    const timer = setTimeout(() => {
      ws.off('close', onClose);
      reject(new Error('terminal release close timed out'));
    }, WAIT_TIMEOUT_MS);
    const onClose = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.once('close', onClose);
  });
}

// 【補足】attachAndEcho(): 接続して `echo mwt-echo-ok` を送り、その出力が返るまで待つ。
// シェルが実際に起動して入出力できることの証明として多くのテストで使う。
// '\r' は端末での Enter キー入力に相当する。
async function attachAndEcho(
  port: number,
  terminalId: string,
  selector: string,
): Promise<WebSocket> {
  const ws = await connect(port, terminalId, selector);
  const echoed = waitForOutput(ws, 'mwt-echo-ok');
  ws.send('echo mwt-echo-ok\r');
  await echoed;
  return ws;
}

// 【補足】WebSocket 接続・認証・所有権・上限・再生に関するテスト群。
// { timeout: TEST_CEILING } でこの describe 内の全テストのタイムアウトを設定する。
describe('ManagedRuntimeTerminals', { timeout: TEST_CEILING }, () => {
  // 【補足】テストのタイムアウト設定そのものの自己テスト。遅いホストでは TEST_CEILING が適用され、
  // かつ待機連鎖より厳密に大きいこと、速いホストではレーンの上限（60 秒以下）を継承していることを確かめる。
  it('applies a per-test ceiling above the heaviest wait chain', (ctx) => {
    if (SLOW_HOST) {
      // On a slow host vitest must not decide before a watchdog can report.
      // （訳）遅いホストでは、watchdog が報告できるより前に vitest が打ち切ってはならない。
      expect(ctx.task.timeout).toBe(TEST_CEILING);
      // Strictly above the chain, not merely equal to it: the extra window is
      // the setup slack, so dropping it must red here rather than survive an
      // assertion that only restates the constant's own definition.
      // （訳）連鎖と等しいだけでなく厳密に上回ること: 追加の 1 窓はセットアップの余裕分なので、
      // それを削ったらここで失敗すべき。定数の定義を言い直すだけのアサーションで済ませてはいけない。
      expect(TEST_CEILING).toBeGreaterThan(WAIT_TIMEOUT_MS * MAX_CHAIN_WINDOWS);
    } else {
      // The fast arm inherits the lane's grant; a file-owned figure here
      // would outrank the autofix gate's --testTimeout and hide a hang.
      // （訳）速い側はレーンの設定を継承する。ここでファイル独自の値を持つと
      // autofix ゲートの --testTimeout より優先され、ハングを隠してしまう。
      expect(ctx.task.timeout).toBeLessThanOrEqual(60_000);
    }
  });

  // 【補足】afterEach が server.close() を await しないことの回帰テスト。
  // 生の TCP ソケットで upgrade リクエストを送り、サーバー側では応答しないまま保持する。
  it('does not hold teardown on an upgrade the server never answers', async () => {
    // The hook must not await close(): Node counts a socket handed to an
    // 'upgrade' listener against close() but closeAllConnections() does not
    // destroy it, so this upgrade never lets the callback fire. With an
    // awaited close this test fails as a hook timeout; without it the suite
    // moves on and this body completes.
    // （訳）フックは close() を await してはならない: Node は 'upgrade' リスナーに渡されたソケットを
    // close() の対象として数えるが closeAllConnections() はそれを破棄しないため、この upgrade がある限り
    // コールバックは呼ばれない。close を await するとこのテストはフックのタイムアウトで失敗し、
    // await しなければスイートは先へ進み、このテスト本体も完了する。
    server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const upgraded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('upgrade was not delivered')),
        WAIT_TIMEOUT_MS,
      );
      server!.on('upgrade', (_req, socket) => {
        clearTimeout(timer);
        unansweredUpgrade = socket;
        resolve();
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const socket = netConnect(
      (server!.address() as AddressInfo).port,
      '127.0.0.1',
      () => {
        socket.write(
          'GET /unknown HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
        );
      },
    );
    socket.on('error', () => {});
    await upgraded;
    socket.destroy();
  });

  // 【補足】waitForOutput の watchdog が一律 15 秒ではなく、ホストに応じた WAIT_TIMEOUT_MS に
  // 従うことを検証する。偽のタイマー（vi.useFakeTimers）で時間を進めるので実時間は待たない。
  it('bounds the output watchdog by the host budget, not a flat figure', async () => {
    const port = await start();
    const ws = await connect(port, 'budget-watchdog', 'session-a');
    const marker = 'mwt-budget-never-delivered';
    // The clock is driven rather than waited: a real delivery between the two
    // budgets would tax every slow-host run by 15s+, and the property under
    // test is which budget the watchdog owns, not how long a host can stall.
    // （訳）実際に待つのではなく時計を進める: 2 つの予算の間で本当に待つと遅いホストの実行が
    // 毎回 15 秒以上余計にかかる。検証したい性質は「watchdog がどちらの予算に従うか」であり、
    // ホストがどれだけ止まれるかではない。
    vi.useFakeTimers();
    try {
      const pending = waitForOutput(ws, marker);
      let timedOut = false;
      const observed = pending.catch(() => {
        timedOut = true;
      });
      // Just past the fast budget. Only the slow arm may still be waiting, so
      // a flat 15s watchdog reds here on the pool — that is the raise's point.
      // （訳）速い側の予算をわずかに超えた時点。まだ待っていてよいのは遅い側だけなので、
      // 一律 15 秒の watchdog だとプール上でここが失敗する。それがこの引き上げの目的。
      await vi.advanceTimersByTimeAsync(15_001);
      expect(timedOut).toBe(!SLOW_HOST);
      await vi.advanceTimersByTimeAsync(WAIT_TIMEOUT_MS);
      await observed;
      expect(timedOut).toBe(true);
      // Output that never arrives still fails, and with the watchdog's own
      // message rather than an opaque runner timeout.
      // （訳）届かない出力はやはり失敗し、その際のメッセージはランナーの不透明なタイムアウトではなく
      // watchdog 自身のものになる。
      await expect(pending).rejects.toThrow(
        `output marker ${marker} timed out`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】認証の検証: 誤ったトークンは 401、リース epoch やリース ID の不一致は 409（identity conflict）、
  // Cache-Control が no-store でなければ 400 で upgrade を拒否すること。
  it('refuses upgrades without the worker bearer/lease identity', async () => {
    const port = await start();
    await expect(
      connect(port, 't1', 'session-a', {
        ...AUTH_HEADERS,
        Authorization: 'Bearer wrong',
      }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      connect(port, 't1', 'session-a', {
        ...AUTH_HEADERS,
        'X-Qwen-Managed-Lease-Epoch': '8',
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      connect(port, 't1', 'session-a', {
        ...AUTH_HEADERS,
        'X-Qwen-Managed-Lease-Id': 'other-lease',
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      connect(port, 't1', 'session-a', {
        ...AUTH_HEADERS,
        'Cache-Control': 'max-age=0',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  // 【補足】端末ルート以外のパスへの upgrade が 404 で拒否されることを検証する。
  it('refuses an unknown upgrade path', async () => {
    const port = await start();
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/internal/managed-runtime/v3/other`,
      { headers: AUTH_HEADERS },
    );
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      let refused = false;
      // Bounded like the other watchdogs so the file-wide ceiling is never
      // the first report for this wait.
      // （訳）他の watchdog と同様に上限を設け、この待機でファイル全体の上限が最初に報告されることがないようにする。
      const timer = setTimeout(
        () => reject(new Error('unknown upgrade path timed out')),
        WAIT_TIMEOUT_MS,
      );
      ws.once('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        expect(res.statusCode).toBe(404);
        refused = true;
        resolve();
      });
      ws.once('open', () => {
        clearTimeout(timer);
        reject(new Error('unknown path upgraded'));
      });
      // A client error only settles the test once the 404 refusal was asserted;
      // an error alone would otherwise pass without verifying the refusal.
      // （訳）クライアント側のエラーは、404 拒否をアサートした後でのみテストを完了させる。
      // エラーだけで完了させると、拒否を検証しないまま通ってしまう。
      ws.once('error', () => {
        clearTimeout(timer);
        if (refused) resolve();
        else reject(new Error('upgrade failed without a 404 refusal'));
      });
    });
  });

  // 【補足】不正な upgrade 対象でもワーカーのプロセスが落ちないことを検証する（堅牢性）。
  it('refuses a malformed upgrade target without killing the worker', async () => {
    const port = await start();
    // "//[" is accepted by llhttp and emitted as an upgrade, but the WHATWG
    // URL parser throws on it; the refusal must not escape the listener.
    // （訳）"//[" は HTTP パーサー llhttp では受理され upgrade として通知されるが、
    // WHATWG URL パーサーでは例外になる。その拒否処理がリスナーの外に例外として漏れてはならない。
    const response = await new Promise<string>((resolve, reject) => {
      const socket = netConnect(port, '127.0.0.1', () => {
        socket.write(
          'GET //[ HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
        );
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
      setTimeout(() => {
        socket.destroy();
        resolve(data);
      }, 5_000).unref();
    });
    expect(response).toContain('400');
    // The worker survived and still serves upgrades.
    // （訳）ワーカーは生き残っており、引き続き upgrade を処理できる。
    const ws = await attachAndEcho(port, 'after-malformed', 'session-a');
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  // 【補足】最も基本的なケース: 端末を作成し、入力がエコーされること。
  it('creates a terminal in the workspace and echoes input', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 't1', 'session-a');
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  // 【補足】セッションごとの端末数上限（4）を検証する。上限を超えると 429、
  // 別セッションは独自の枠を持ち、release で 1 枠空くと新しい端末を作れること。
  // 最後に watchdogCount が MAX_CHAIN_WINDOWS と一致することで、上の定数の計算が正しいことも確かめる。
  it('caps live terminals per Session and frees the slot on release', async () => {
    watchdogCount = 0;
    const port = await start();
    const attached: WebSocket[] = [];
    for (let i = 0; i < MAX_MANAGED_SESSION_TERMINALS; i += 1) {
      attached.push(await attachAndEcho(port, `cap-${i}`, 'session-a'));
    }
    await expect(connect(port, 'cap-over', 'session-a')).rejects.toMatchObject({
      status: 429,
    });
    // Another Session keeps its own budget within the worker-wide limit.
    // （訳）別のセッションはワーカー全体の上限内で独自の枠を持つ。
    const other = await attachAndEcho(port, 'cap-other', 'session-b');
    expect(other.readyState).toBe(WebSocket.OPEN);
    // Releasing one terminal frees the Session's slot.
    // （訳）端末を 1 つ解放するとセッションの枠が空く。
    // 【補足】'\x00' で始まるテキストは制御フレーム（ここでは release 要求）として扱われる。
    attached[0].send('\x00{"type":"release"}');
    await waitForClose(attached[0]);
    const replacement = await attachAndEcho(port, 'cap-new', 'session-a');
    expect(replacement.readyState).toBe(WebSocket.OPEN);
    // Every watchdog this body starts must fit inside the declared chain.
    // （訳）このテスト本体が開始した watchdog はすべて、宣言した連鎖に収まっていなければならない。
    expect(watchdogCount).toBe(MAX_CHAIN_WINDOWS);
  });

  // 【補足】別セッションが所有する端末 ID に接続しようとすると 409 で拒否されることを検証する。
  it("refuses attaching to another Session's terminal", async () => {
    const port = await start();
    await attachAndEcho(port, 'owned', 'session-a');
    await expect(connect(port, 'owned', 'session-b')).rejects.toMatchObject({
      status: 409,
    });
  });

  // 【補足】release 後も所有者の記録が残り、別セッションが同じ ID を乗っ取れないことを検証する。
  it('keeps ownership after a release so another Session cannot take over', async () => {
    const port = await start();
    const first = await attachAndEcho(port, 'retained', 'session-a');
    // Release removes the snapshot but retains the owner record.
    // （訳）release はスナップショットを消すが、所有者の記録は保持する。
    first.send('\x00{"type":"release"}');
    await waitForClose(first);
    // A second Session must not claim the released id even though no live
    // snapshot exists.
    // （訳）生きているスナップショットが無くても、2 つ目のセッションが解放済みの ID を取ってはならない。
    await expect(connect(port, 'retained', 'session-b')).rejects.toMatchObject({
      status: 409,
    });
    // The owning Session can still re-attach its own terminal.
    // （訳）所有しているセッションは自分の端末に再接続できる。
    const again = await connect(port, 'retained', 'session-a');
    expect(again.readyState).toBe(WebSocket.OPEN);
  });

  // 【補足】作成中（非同期の create が未完了）の端末も上限にカウントされることを検証する。
  // private な registry と owners に `as unknown as` で型を外してアクセスし、作成中状態を直接作る。
  // （TypeScript の private はコンパイル時だけの制約なので、実行時にはアクセスできる）
  it('counts terminals still being created against the Session cap', async () => {
    const port = await start();
    const internals = terminals as unknown as {
      registry: WebTerminalRegistry;
      owners: Map<string, string>;
    };
    // Seed the Session's budget with in-flight creations (no snapshot yet).
    // （訳）セッションの枠を作成途中の端末（まだスナップショットが無い）で埋めておく。
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < MAX_MANAGED_SESSION_TERMINALS; i += 1) {
      const id = `creating-${i}`;
      internals.owners.set(id, 'session-a');
      pending.push(
        internals.registry.create({
          terminalId: id,
          workspaceCwd: WORKSPACE_CWD,
          env: process.env,
        }),
      );
    }
    expect(internals.registry.isCreating('creating-0')).toBe(true);
    // A further upgrade for the same Session is refused while they create.
    // （訳）それらの作成中は、同じセッションへのさらなる upgrade が拒否される。
    await expect(
      connect(port, 'creating-over', 'session-a'),
    ).rejects.toMatchObject({ status: 429 });
    await Promise.all(pending);
  });

  // 【補足】同じセッションで再接続すると、過去の出力（スクロールバック）が再生されることを検証する。
  it('replays scrollback on reconnect of the same Session', async () => {
    const port = await start();
    const first = await attachAndEcho(port, 'replay', 'session-a');
    first.terminate();
    // The snapshot replay carries the earlier output without new input. The
    // server writes it in the same turn as the upgrade response, so the replay
    // listener must exist before 'open' resolves.
    // （訳）スナップショットの再生には、新たな入力なしで以前の出力が含まれる。サーバーは upgrade 応答と
    // 同じターン（イベントループの同じ処理）でそれを書き込むため、'open' が resolve する前に
    // 再生を待つリスナーが登録されていなければならない。
    // 【補足】そのため connect() ではなく open() を使い、接続完了前に waitForOutput を仕掛けている。
    const { ws: second, opened } = open(port, 'replay', 'session-a');
    const replayed = waitForOutput(second, 'mwt-echo-ok');
    await Promise.all([opened, replayed]);
  });

  // 【補足】接続の受け入れ判定（admission）が軽量な readState を使い、スクロールバックを
  // 読み込む readSnapshot を呼ばないことを検証する（性能上の配慮の回帰テスト）。
  it('admission reads lifecycle state without joining the scrollback', async () => {
    const port = await start();
    const registry = (terminals as unknown as { registry: WebTerminalRegistry })
      .registry;
    // Settle the first connection fully (echo proves its replay readSnapshot
    // already ran) before spying, so the spy only sees the refused upgrade.
    // （訳）スパイを仕掛ける前に最初の接続を完全に落ち着かせる（エコーが返ったことで、その接続の
    // 再生用 readSnapshot が既に実行済みと分かる）。こうしてスパイが拒否される upgrade だけを観測するようにする。
    const first = await attachAndEcho(port, 'readstate-pin', WORKSPACE_CWD);
    const readSnapshot = vi.spyOn(registry, 'readSnapshot');
    // A conflicting selector is refused at admission (409) before the
    // connection handler ever runs, so the replay readSnapshot must not be
    // touched: admission uses readState. Reverting it to readSnapshot would
    // join the buffer here and red this assertion.
    // （訳）競合するセレクターは接続ハンドラーが動く前の受け入れ判定で拒否される（409）ので、
    // 再生用の readSnapshot には触れないはず: 受け入れ判定は readState を使う。
    // readSnapshot に戻すとここでバッファを結合してしまい、このアサーションが失敗する。
    await expect(
      connect(port, 'readstate-pin', '/another/cwd'),
    ).rejects.toMatchObject({ status: 409 });
    expect(readSnapshot).not.toHaveBeenCalled();
    first.close();
  });
});

// 【補足】control()（制御プレーンからの terminal-status / terminal-terminate 操作）のテスト群。
// op() はテスト用の操作オブジェクトを作るヘルパーで、targetOperationId が端末 ID、
// sessionKey.sessionId が所有セッションのセレクターに対応する。
// 「hold」は制御プレーン側が端末の終了を確認するまで保持する状態のことで、
// running なら unitName、exited なら非 null の終了証拠（evidence）が必要になる。
describe('ManagedRuntimeTerminals control', { timeout: TEST_CEILING }, () => {
  const op = (kind: string, terminalId: string, sessionId: string) => ({
    kind,
    operationId: `terminal-attach:${terminalId}:process`,
    sessionKey: { tenantId: 'tenant', sessionId },
    targetOperationId: terminalId,
  });

  // 【補足】稼働中は running、terminate 後は exited（終了コード 143 = 128 + SIGTERM）となり、
  // その後の status 問い合わせでも exited のまま変わらないことを検証する。
  it('reports running live, exited after terminate, and stays exited', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 'ctl-1', 'session-a');
    // The hold's wire contract requires a running answer to name its unit and
    // an exited answer to carry non-null exit evidence; a bare state or an
    // all-null evidence is rejected and would wedge the hold forever.
    // （訳）hold の通信契約では、running の応答はユニット名を、exited の応答は非 null の
    // 終了証拠を伴う必要がある。状態だけ、あるいは証拠がすべて null の応答は拒否され、
    // hold が永遠に解除されなくなる。
    expect(
      terminals!.control(op('terminal-status', 'ctl-1', 'session-a')),
    ).toEqual({ operationId: 'ctl-1', state: 'running', unitName: 'ctl-1' });
    expect(
      terminals!.control(op('terminal-terminate', 'ctl-1', 'session-a')),
    ).toEqual({
      operationId: 'ctl-1',
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
    });
    expect(
      terminals!.control(op('terminal-status', 'ctl-1', 'session-a')),
    ).toEqual({
      operationId: 'ctl-1',
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
    });
    ws.terminate();
  });

  // 【補足】シェル自身が `exit 7` で終了した場合、release 用の合成コードではなく
  // 実際の終了コード 7 が報告されることを検証する。vi.waitFor は条件が満たされるまで再試行する。
  it('settles a natively exited terminal with its own exit code', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 'native-exit', 'session-a');
    // Let the shell exit natively with a distinct code; the native-exit arm of
    // control() must report that code, not the synthetic release receipt.
    // （訳）シェルを独自のコードで自然終了させる。control() の自然終了分岐は、
    // 合成された release の受領コードではなく、そのコードを報告しなければならない。
    ws.send('exit 7\r');
    await vi.waitFor(() => {
      expect(
        terminals!.control(op('terminal-status', 'native-exit', 'session-a')),
      ).toEqual({
        operationId: 'native-exit',
        state: 'exited',
        evidence: { exitCode: 7, exitSignal: null },
      });
    });
    ws.terminate();
  });

  // 【補足】TERMINAL_RELEASE_EXIT_CODE（143）が、core 側の WebTerminalRegistry.release() が実際に
  // 報告する終了コードと一致していることを確かめる（2 つの定数の乖離防止）。
  it('pins the release exit code to the registry release receipt', async () => {
    // The worker answers a released terminal with TERMINAL_RELEASE_EXIT_CODE;
    // read the producer's actual receipt so the two sides cannot drift.
    // （訳）ワーカーは解放された端末に TERMINAL_RELEASE_EXIT_CODE で応答する。
    // 両者がずれないように、生成側（registry）の実際の受領値を読み取って比較する。
    const registry = new WebTerminalRegistry();
    const created = await registry.create({
      terminalId: 'pin-release',
      workspaceCwd: WORKSPACE_CWD,
      env: process.env,
    });
    expect('error' in created).toBe(false);
    let receipt: { exitCode: number; signal?: number } | undefined;
    registry.addExitListener('pin-release', (e) => {
      receipt = e;
    });
    registry.release('pin-release', WORKSPACE_CWD);
    expect(receipt?.exitCode).toBe(TERMINAL_RELEASE_EXIT_CODE);
    registry.dispose();
  });

  // 【補足】作成中の端末に対し、status は hold を維持（unknown を返す）し、
  // terminate は作成をキャンセルして release の終了コードを返すことを検証する。
  // キャンセル後は status も exited で確定し、unknown のまま永遠に残らないことも確かめる。
  it('keeps the hold for status and cancels creation for terminate mid-create', async () => {
    await start();
    const internals = terminals as unknown as {
      registry: WebTerminalRegistry;
      owners: Map<string, string>;
    };
    // The upgrade admits ownership before the asynchronous create completes.
    // （訳）upgrade は非同期の create が完了する前に所有権を受け入れる。
    internals.owners.set('pending-1', 'session-a');
    const pending = internals.registry.create({
      terminalId: 'pending-1',
      workspaceCwd: WORKSPACE_CWD,
      env: process.env,
    });
    // Admitted but not yet registered: a missing snapshot here is not a proven
    // exit. Status must keep the hold, not settle it under a pending shell.
    // （訳）受け入れ済みだが未登録: ここでスナップショットが無いことは終了の証明ではない。
    // status は hold を維持すべきで、起動途中のシェルがあるのに確定させてはならない。
    expect(internals.registry.isCreating('pending-1')).toBe(true);
    expect(
      terminals!.control(op('terminal-status', 'pending-1', 'session-a')),
    ).toEqual({ operationId: 'pending-1', state: 'unknown' });
    // Terminate cancels the pending creation so the shell can never start
    // after the hold is discharged, and answers the release receipt.
    // （訳）terminate は作成途中の処理をキャンセルし、hold が解除された後でシェルが起動することが
    // 決して無いようにした上で、release の受領コードで応答する。
    expect(
      terminals!.control(op('terminal-terminate', 'pending-1', 'session-a')),
    ).toEqual({
      operationId: 'pending-1',
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
    });
    await expect(pending).resolves.toMatchObject({
      error: 'Web terminal creation cancelled',
    });
    expect(internals.registry.readSnapshot('pending-1')).toBeUndefined();
    expect(internals.registry.isCreating('pending-1')).toBe(false);
    // The cancelled creation left a release receipt, so a later status poll
    // settles the hold with a proven end instead of answering unknown forever.
    // （訳）キャンセルされた作成は release の受領記録を残すので、後の status 問い合わせは
    // unknown を返し続けるのではなく、終了が証明された状態で hold を確定させる。
    expect(
      terminals!.control(op('terminal-status', 'pending-1', 'session-a')),
    ).toEqual({
      operationId: 'pending-1',
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
    });
  });

  // 【補足】一度も受け入れていない端末 ID には unknown を返すことを検証する。
  it('answers unknown for a terminal it never admitted', async () => {
    await start();
    expect(
      terminals!.control(op('terminal-status', 'never', 'session-a')),
    ).toMatchObject({ state: 'unknown' });
  });

  // 【補足】別セッションの端末については情報を返さず unknown とすること（情報漏えい防止）を検証する。
  it('does not answer for another Session’s terminal', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 'ctl-2', 'session-a');
    expect(
      terminals!.control(op('terminal-status', 'ctl-2', 'session-b')),
    ).toMatchObject({ state: 'unknown' });
    ws.terminate();
  });

  // 【補足】必須フィールドが欠けた不正な操作は例外になることを検証する。
  it('rejects a malformed operation', async () => {
    await start();
    expect(() => terminals!.control({ kind: 'terminal-status' })).toThrow();
  });

  // 【補足】バックエンドが失敗で端末を終了させた場合（終了コードなし）でも、
  // 失敗用の終了コード WEB_TERMINAL_FAILURE_EXIT_CODE 付きの exited で確定することを検証する。
  it('settles a terminal the backend ended by failure', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 'failed-backend', 'session-a');
    const internals = terminals as unknown as {
      registry: WebTerminalRegistry;
    };
    const sessions = (
      internals.registry as unknown as {
        sessions: Map<string, { failure?: { message: string } }>;
      }
    ).sessions;
    // The backend tore the tree down and reported a failure: no exit code, but
    // a definitively dead terminal.
    // （訳）バックエンドがプロセスツリーを破棄して失敗を報告した: 終了コードは無いが、
    // 端末は確実に終了している。
    sessions.get('failed-backend')!.failure = { message: 'backend failure' };
    expect(
      terminals!.control(op('terminal-status', 'failed-backend', 'session-a')),
    ).toEqual({
      operationId: 'failed-backend',
      state: 'exited',
      evidence: { exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE, exitSignal: null },
    });
    ws.terminate();
  });

  // 【補足】起動（spawn）に失敗した端末は、正常終了のコード（143）ではなく
  // 失敗用の終了コードで確定することを、status と terminate の両方で検証する。
  it('settles a failed spawn with a failure end, never a clean exit', async () => {
    await start();
    const internals = terminals as unknown as {
      owners: Map<string, string>;
      registry: WebTerminalRegistry;
    };
    // A failed load/spawn leaves an owner but no session and was never released;
    // finishCreating records a failure end receipt for it.
    // （訳）読み込みや起動に失敗すると、所有者の記録だけが残りセッションは無く、release もされない。
    // finishCreating はそれに対して失敗終了の受領記録を残す。
    internals.owners.set('failed-spawn', 'session-a');
    (
      internals.registry as unknown as { failedCreations: Set<string> }
    ).failedCreations.add('failed-spawn');
    for (const kind of ['terminal-status', 'terminal-terminate'] as const) {
      const view = terminals!.control(op(kind, 'failed-spawn', 'session-a'));
      expect(view).toEqual({
        operationId: 'failed-spawn',
        state: 'exited',
        evidence: {
          exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE,
          exitSignal: null,
        },
      });
      // A failure end must never be the clean release code.
      // （訳）失敗による終了が、正常な release のコードになることは決してあってはならない。
      expect(view.evidence?.exitCode).not.toBe(TERMINAL_RELEASE_EXIT_CODE);
    }
  });

  // 【補足】同じ端末 ID が再び受け入れられたとき、前回のライフサイクルの古い release 記録が
  // 取り消されることを検証する。取り消さないと再起動失敗が前回の正常終了と誤認される。
  it('revokes a stale release receipt when the same terminal id is re-admitted', async () => {
    await start();
    const internals = terminals as unknown as { registry: WebTerminalRegistry };
    const registry = internals.registry;
    // A prior lifecycle released this id (the Web Shell reuses one id per
    // Session across panel reopenings).
    // （訳）以前のライフサイクルでこの ID は解放済み（Web Shell はパネルを開き直しても
    // セッションごとに同じ ID を再利用する）。
    (registry as unknown as { released: Set<string> }).released.add('reuse-id');
    expect(registry.isReleased('reuse-id')).toBe(true);
    // Re-admitting the id must revoke the stale receipt so a later failed
    // re-spawn is not certified as the prior clean exit.
    // （訳）ID を再受け入れする際は古い受領記録を取り消し、後で再起動に失敗しても
    // 前回の正常終了として認定されないようにしなければならない。
    await registry.create({
      terminalId: 'reuse-id',
      workspaceCwd: WORKSPACE_CWD,
    });
    expect(registry.isReleased('reuse-id')).toBe(false);
    registry.release('reuse-id');
  });
});

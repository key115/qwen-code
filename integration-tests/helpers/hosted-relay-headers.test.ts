/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-relay-headers.ts（Hosted ドライバーの中継プロキシが上流応答の
// ヘッダーを選別して返す共通ヘルパー）の vitest テスト。次を検証する:
// 1. relayedHeaders() がホップバイホップ／フレーミング系ヘッダーと `Connection` 列挙名を落とすこと。
// 2. relayUpstream() 経由の応答では上流の Keep-Alive ではなくプロキシ自身の keep-alive 値が見えること。
// 3. 上流を丸ごと中継する全 hosted-*-driver.ts が共通ヘルパーを呼んでいること（呼び出し元一覧の固定）。
// 4. hosted-recovery-blocked-wedge-driver.ts のプローブ判定がトランスクリプトに基づくこと（ソース文字列の固定）。
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { relayedHeaders, relayUpstream } from './hosted-relay-headers.js';

// 【補足】テスト中に立てた HTTP サーバーを記録し、afterEach で全接続を強制切断して閉じる
// （keep-alive の接続が残ってテストプロセスが終わらない／次のテストに漏れるのを防ぐ）。
// listen(0) は OS に空きポートを選ばせる指定。
const servers: Server[] = [];
async function listen(server: Server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

describe('Hosted proxy header relay', () => {
  // 【補足】除外対象（静的リスト NOT_RELAYED の全項目）と、`Connection` に列挙された動的な名前
  // （x-upstream-hop / x-second-hop）がすべて落ち、エンドツーエンドのヘッダーだけが残ることを検証する。
  it('keeps only the end-to-end headers that describe the buffered body', () => {
    expect(
      relayedHeaders(
        new Headers({
          'cache-control': 'no-store',
          // Two mixed-case tokens after ", " pin the dynamic branch's
          // split/trim/lowercase; keep them out of the expectation, and keep
          // 'keep-alive' out of this list — the dynamic branch would mask
          // the static NOT_RELAYED entry this case witnesses.
          // 日本語
          // ", " の後に続く大文字小文字混在の 2 トークンで、動的分岐の split/trim/小文字化を固定する。
          // これらは期待値に含めない。また 'keep-alive' をこのリストに入れてはいけない — 入れると動的分岐が
          // このケースで確かめたい静的 NOT_RELAYED のエントリーを覆い隠してしまう。
          connection: 'X-Upstream-Hop, X-Second-Hop',
          'content-encoding': 'identity',
          'content-length': '11',
          'content-type': 'application/json',
          'keep-alive': 'timeout=60',
          'proxy-authenticate': 'Basic',
          'proxy-authorization': 'Basic upstream-proxy-credential',
          'proxy-connection': 'keep-alive',
          te: 'trailers',
          trailer: 'x-qwen-trailer',
          'transfer-encoding': 'chunked',
          upgrade: 'h2c',
          'x-qwen-resource-digest': 'sha256',
          'x-qwen-resource-kind': 'workspace',
          'x-qwen-resource-schema-version': '1',
          'x-second-hop': '2',
          'x-upstream-hop': '1',
        }),
      ),
    ).toEqual({
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-qwen-resource-digest': 'sha256',
      'x-qwen-resource-kind': 'workspace',
      'x-qwen-resource-schema-version': '1',
    });
  });

  // 【補足】実際にプロキシ（Node の http サーバー）経由で応答を受け、ステータス 503 とボディが
  // そのまま中継され、Keep-Alive ヘッダーは上流の timeout=60 ではなくプロキシ自身の
  // keepAliveTimeout（既定 5 秒）由来の値になっていることを検証する。hosted-relay-headers.ts の
  // コメントにある "other side closed" 障害の回帰テスト。
  it("advertises the proxy's own keep-alive window, not the upstream's", async () => {
    // A raw TCP origin: Node's own server would append
    // `Connection: keep-alive` to the reply, and the filter's dynamic branch
    // would then drop the advertised Keep-Alive even with the static
    // 'keep-alive' entry deleted, leaving this case green on that mutant.
    // 日本語
    // 生の TCP オリジンを使う理由: Node 自身の http サーバーだと応答に `Connection: keep-alive` を
    // 付け足すため、静的な 'keep-alive' エントリーを削除した変異体（mutant）でも動的分岐が Keep-Alive を
    // 落としてしまい、このケースが緑のままになってしまう。
    const sockets = new Set<Socket>();
    const raw = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('data', () => {
        // Hold the socket open: with a short-lived origin the mutant dies on
        // a socket-reuse race instead of on the assertion. The 503 pins
        // relayUpstream's status pass-through.
        // 日本語
        // ソケットを開いたまま保持する。短命なオリジンだと、変異体がアサーションではなくソケット再利用の
        // 競合で落ちてしまう。503 は relayUpstream がステータスをそのまま通すことを固定するためのもの。
        socket.write(
          'HTTP/1.1 503 Service Unavailable\r\n' +
            'Cache-Control: no-store\r\n' +
            'Keep-Alive: timeout=60\r\n' +
            'Content-Length: 2\r\n' +
            '\r\n' +
            '{}',
        );
      });
    });
    raw.listen(0, '127.0.0.1');
    await once(raw, 'listening');
    try {
      const upstream = `http://127.0.0.1:${
        (raw.address() as AddressInfo).port
      }`;
      const proxy = createServer(async (_req, res) => {
        const response = await fetch(upstream);
        relayUpstream(res, response, Buffer.from(await response.arrayBuffer()));
      });
      const response = await fetch(await listen(proxy));
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('{}');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('keep-alive')).toBe(
        `timeout=${proxy.keepAliveTimeout / 1000}`,
      );
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      const closed = once(raw, 'close');
      raw.close();
      await closed;
    }
  });

  // 【補足】同じディレクトリの hosted-*-driver.ts のソースを文字列として読み、共通ヘルパーを
  // 呼んでいるファイルの一覧が期待どおりであることを検証する（ドライバー側の呼び出しを消すと赤になる）。
  it('keeps the Hosted relays calling the shared helper', () => {
    // The sdk-java workflow step runs this file after `cd integration-tests`
    // while the repo-root lanes use `--root ./integration-tests`, so resolve
    // the drivers relative to this file, never process.cwd(). Read source
    // text because importing a driver throws — each parses process.argv[2]
    // at module load. Positive pin only: a new driver hand-rolling its relay
    // is absent from the enumerated list and still passes. A new legitimate
    // caller of the shared helper joins this list deliberately — the list
    // itself is what this pin keeps countable.
    // 日本語
    // sdk-java のワークフローステップは `cd integration-tests` してからこのファイルを実行し、リポジトリ
    // ルートからのレーンは `--root ./integration-tests` を使うため、ドライバーは process.cwd() ではなく
    // このファイルからの相対パスで解決する。ソーステキストを読むのは、ドライバーを import すると例外になるため
    // （各ドライバーはモジュール読み込み時に process.argv[2] をパースする）。これは正方向の固定のみ:
    // 新しいドライバーが中継を自前実装していても列挙リストに載らないだけで、テストは通ってしまう。
    // 共通ヘルパーの正当な新しい呼び出し元は、意図的にこのリストへ追加する — リストそのものが、
    // この固定によって数えられる状態に保たれる対象である。
    // 【補足】import.meta.url は ESM で現在のモジュールの URL（file://...）。CommonJS の __dirname の代わりに
    // fileURLToPath + dirname でディレクトリを得る。
    const dir = dirname(fileURLToPath(import.meta.url));
    const callers = readdirSync(dir)
      .filter((name) => /^hosted-.*-driver\.ts$/.test(name))
      .filter((name) =>
        /\brelayUpstream\s*\(/.test(readFileSync(join(dir, name), 'utf8')),
      )
      .sort();
    expect(callers).toEqual([
      'hosted-channel-fault-driver.ts',
      'hosted-latency-driver.ts',
      'hosted-monitor-run-fault-driver.ts',
      'hosted-process-crash-driver.ts',
      'hosted-recovery-blocked-wedge-driver.ts',
      'hosted-shell-output-driver.ts',
      'hosted-shell-unicode-driver.ts',
      'hosted-store-failure-driver.ts',
      'hosted-workflow-fault-driver.ts',
      'hosted-workspace-tool-turn-driver.ts',
    ]);
  });

  // 【補足】hosted-recovery-blocked-wedge-driver.ts の driveProbeTurn() 関数本体（次の wedgeEvidence() の
  // 定義までのソース範囲）に、トランスクリプト取得 URL・turn_complete 判定・promptId 照合の文字列が
  // 含まれていることを検証する。完了判定のロジックが壁時計（経過時間）だけの判定に退行するのを防ぐ。
  it('pins the probe driver to certify completed turns by their transcript', () => {
    // R3-18 sentinel: classifying a probe turn from wall clock alone lets a
    // failed turn journal green beside a wedged one's evidence; the
    // transcript gate is the only honest completed-path verdict — removing
    // it must turn this pin red.
    // 日本語
    // R3-18 の見張り（sentinel）: プローブのターンを壁時計（経過時間）だけで分類すると、失敗したターンが
    // ウェッジ（停止）したターンの証拠の横で緑として記録されてしまう。トランスクリプトによる判定だけが
    // 正直な「完了」経路の判定であり、それを取り除けばこの固定が赤にならなければならない。
    const source = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        'hosted-recovery-blocked-wedge-driver.ts',
      ),
      'utf8',
    );
    const completedArm = source.slice(
      source.indexOf('async function driveProbeTurn('),
      source.indexOf('async function wedgeEvidence('),
    );
    expect(completedArm).toContain('/transcript?cursor=0&limit=256');
    expect(completedArm).toContain("event.type === 'turn_complete'");
    expect(completedArm).toContain('event.promptId === turn.promptId');
  });
});

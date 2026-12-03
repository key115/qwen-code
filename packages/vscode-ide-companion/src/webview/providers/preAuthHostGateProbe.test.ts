/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { probePreAuthHostGateRejection } from './preAuthHostGateProbe.js';

// 【補足】このファイルの役割:
// - preAuthHostGateProbe.ts の probePreAuthHostGateRejection() を検証するテスト。
//   この関数は、リモート環境（SSH 等）でデーモンの Host ヘッダー検査（pre-auth Host gate）が
//   Webview からの接続を拒否するかを、拡張ホスト側から事前に確かめるもの
//   （WebViewProvider.ts の Web Shell 起動処理から呼ばれる）。
// - モックではなく 127.0.0.1 上に本物の HTTP サーバーを立て、返すステータス/本文を
//   テストごとに切り替えて「403 かつ本文が 'Invalid Host header' のときだけ true」を確かめる。
// - 誤って true を返すと正常なリモート環境でも起動が中止され、false を返し損ねると
//   原因不明の接続失敗になるため、判定条件を 1 つずつ固定（pin）している。

describe('probePreAuthHostGateRejection', () => {
  // 【補足】デーモンの Host ゲートが拒否時に返す本文と同じもの。関数はこの本文を見て判定する。
  const INVALID_HOST_BODY = JSON.stringify({ error: 'Invalid Host header' });

  // 【補足】テスト用サーバーの状態。status / body を書き換えると次のリクエストへの応答が変わる。
  // lastReceivedHost には、サーバーが実際に受け取った Host ヘッダーを記録する。
  // 既定値（403 + Invalid Host 本文）は「ゲートが拒否する」状況を表す。

  let server: http.Server;
  let baseUrl: string;
  let lastReceivedHost: string | undefined;
  let status = 403;
  let body = INVALID_HOST_BODY;

  // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。ポート衝突を避けるための定番の書き方。
  // listen() はコールバック形式なので Promise で包み、待ち受け開始まで await する。
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      lastReceivedHost = req.headers.host;
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  // 【補足】正常系: 403 + 'Invalid Host header' 本文なら「拒否される」と判定し true を返すこと。
  it('reports a rejection when the gate answers 403 Invalid Host header', async () => {
    await expect(
      probePreAuthHostGateRejection(baseUrl, 'localhost:52100'),
    ).resolves.toBe(true);
  });

  it('sends the forwarded authority as the Host header', async () => {
    // The mechanism: the gate must see the exact authority the webview's
    // browser will send, or its answer says nothing about the browser path.
    // 仕組みの要点: ゲートには Webview のブラウザが送るのとまったく同じ authority を見せる必要がある。
    // そうでなければ、ゲートの答えはブラウザ経由の経路について何の判断材料にもならない。
    // 【補足】Node の fetch は Host ヘッダーの上書きを禁止しているため、実装は node:http を使っている。
    // その上書きが実際に効いているかを、サーバー側で受け取った値で確認する。
    await probePreAuthHostGateRejection(baseUrl, 'localhost:52100');
    expect(lastReceivedHost).toBe('localhost:52100');
  });

  it('ignores the same body under a non-403 status', async () => {
    // Pins the status guard on its own: delete the `!== 403` check and this
    // — not any body-mismatch case — must go red.
    // ステータス判定だけを単独で固定するテスト。`!== 403` の判定を消したら、
    // 本文不一致のケースではなく、このテストが失敗（red）しなければならない。
    // 【補足】本文は Invalid Host のまま、ステータスだけ 401 に変える。finally で既定値に戻し、
    // 後続のテストに影響しないようにしている。
    status = 401;
    try {
      await expect(
        probePreAuthHostGateRejection(baseUrl, 'localhost:52100'),
      ).resolves.toBe(false);
    } finally {
      status = 403;
    }
  });

  // 【補足】403 でも本文が別の理由（例: CORS 拒否）なら Host ゲートの拒否ではないので false。
  // 本文判定がないと、無関係な 403 でも起動を中止してしまう。
  it('ignores a 403 with a different body', async () => {
    body = JSON.stringify({ error: 'Request denied by CORS policy' });
    try {
      await expect(
        probePreAuthHostGateRejection(baseUrl, 'localhost:52100'),
      ).resolves.toBe(false);
    } finally {
      body = INVALID_HOST_BODY;
    }
  });

  // 【補足】ゲートを通過した正常応答（200）では false（＝起動を続けてよい）になること。
  it('ignores a healthy 200', async () => {
    status = 200;
    body = JSON.stringify({ status: 'ok' });
    try {
      await expect(
        probePreAuthHostGateRejection(baseUrl, 'localhost:52100'),
      ).resolves.toBe(false);
    } finally {
      status = 403;
      body = INVALID_HOST_BODY;
    }
  });

  it('resolves false fast against an unreachable port', async () => {
    // Bind-then-close yields a loopback port nothing listens on, so the
    // probe must refuse quickly rather than hang until its timeout.
    // 一度 bind してから close すると、何も待ち受けていないループバックのポートが得られる。
    // そこへの接続は即座に拒否（ECONNREFUSED）されるはずなので、タイムアウトまで待たずに素早く false を返すこと。
    // 【補足】デーモン未起動時に起動処理が無駄に 2 秒（PROBE_TIMEOUT_MS）止まらないことを、
    // 経過時間が 2,000ms 未満であることで確認している。
    const holder = http.createServer();
    await new Promise<void>((resolve) =>
      holder.listen(0, '127.0.0.1', resolve),
    );
    const deadPort = (holder.address() as AddressInfo).port;
    await new Promise<void>((resolve) => {
      holder.close(() => resolve());
    });

    const started = Date.now();
    await expect(
      probePreAuthHostGateRejection(
        `http://127.0.0.1:${deadPort}`,
        'localhost:52100',
      ),
    ).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-host-relay.ts（Host デーモン上の `session_send` 中継ルート）のテスト。
// Host 上で動く Claude / Codex のターンが、stdio MCP サーバー経由で
// `POST /agent-host-relay/runs/:runId/send` に「他メンバーへのメッセージ」を送り、それが run の
// イベントストリームに流れ込む仕組みを検証する。
// - relayBaseUrl: デーモンのバインド設定から、ローカルプロセスが到達できる URL を計算できるか
// - ルート本体: run ごとのトークン認証、入力検証、close 後の拒否
// supertest は Express アプリを実際のポートで listen せずに HTTP リクエストを送れるテスト用ライブラリ
// （Java の MockMvc に近い）。

import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openAgentHostRelayRun,
  registerAgentHostRelayRoutes,
  relayBaseUrl,
  resetAgentHostRelayForTests,
} from './agent-host-relay.js';

// 【補足】agent-host-relay.ts は run 一覧やベース URL 取得関数をモジュールスコープ（シングルトン）で
// 保持しているため、テスト間で状態が漏れないよう毎回リセットする。
afterEach(() => resetAgentHostRelayForTests());

describe('relayBaseUrl', () => {
  // 【補足】ループバック（127.0.0.1 / localhost）やワイルドカード（0.0.0.0 / ::）にバインドしている場合は、
  // ローカルの MCP 子プロセスがループバック経由で到達できる URL を返すこと。
  // IPv6 ワイルドカード `::` の場合は `[::1]`（URL 中の IPv6 は角括弧で囲む）になる。
  it('reaches the daemon over loopback for loopback and wildcard binds', () => {
    expect(
      relayBaseUrl({ hostname: '127.0.0.1', port: 4170, tls: false }),
    ).toBe('http://127.0.0.1:4170');
    expect(
      relayBaseUrl({ hostname: 'localhost', port: 4170, tls: false }),
    ).toBe('http://127.0.0.1:4170');
    expect(relayBaseUrl({ hostname: '0.0.0.0', port: 4170, tls: false })).toBe(
      'http://127.0.0.1:4170',
    );
    expect(relayBaseUrl({ hostname: '::', port: 4170, tls: false })).toBe(
      'http://[::1]:4170',
    );
  });

  // 【補足】リレーを提供できないケース:
  // 1. ループバックでない単一アドレス（192.168.1.5）にバインド → ローカルからループバックで届かない
  // 2. port が 0 → まだ listen() が完了しておらず実ポートが未確定
  // 3. TLS 有効 → 自己署名証明書を MCP 子プロセスの fetch が拒否するため（実装側の TODO 参照）
  it('offers no relay on a single non-loopback bind, before listen, or under TLS', () => {
    expect(
      relayBaseUrl({ hostname: '192.168.1.5', port: 4170, tls: false }),
    ).toBeUndefined();
    expect(
      relayBaseUrl({ hostname: '127.0.0.1', port: 0, tls: false }),
    ).toBeUndefined();
    expect(
      relayBaseUrl({ hostname: '127.0.0.1', port: 4170, tls: true }),
    ).toBeUndefined();
  });
});

describe('session_send relay route', () => {
  // 【補足】リレールートだけを登録した最小の Express アプリを作るヘルパー。
  // getPort は listen 後のポートを遅延取得する関数で、テストでは固定値 4170 を返す。
  function app() {
    const server = express();
    registerAgentHostRelayRoutes(server, {
      hostname: '127.0.0.1',
      getPort: () => 4170,
      tls: false,
    });
    return server;
  }

  // 【補足】正常系: openAgentHostRelayRun() で開いた run の URL とトークンを使って POST すると、
  // 200 {ok:true} が返り、run 登録時に渡したコールバック（push）にテキストがそのまま渡ること。
  // 末尾の `!` は TypeScript の非 null アサーション（undefined でないと型チェッカーに伝える）。
  it('pushes the text into the run with the per-run token', async () => {
    const server = app();
    const push = vi.fn();
    const relay = openAgentHostRelayRun('run-1', push)!;
    expect(relay.url).toBe(
      'http://127.0.0.1:4170/agent-host-relay/runs/run-1/send',
    );

    const response = await request(server)
      .post('/agent-host-relay/runs/run-1/send')
      .set('Authorization', `Bearer ${relay.token}`)
      .send({ text: '@codex-mac please check' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expect(push).toHaveBeenCalledWith('@codex-mac please check');
  });

  // 【補足】異常系をまとめて検証する:
  // - 誤ったトークン（形式は正しい 43 文字）→ 401
  // - run-1 のトークンで run-2 に送る → 401（トークンは run 単位で、他の run には使えない）
  // - 空白だけのテキスト → 400
  // - 上限超過のテキスト → 400
  // - close() 後の run → 401
  // いずれの場合も push が呼ばれない（イベントストリームに何も流れない）ことも確認する。
  it('refuses a wrong token, another run, an empty text and a closed run', async () => {
    const server = app();
    const push = vi.fn();
    const relay = openAgentHostRelayRun('run-1', push)!;
    openAgentHostRelayRun('run-2', vi.fn());
    const send = (runId: string, token: string, text: unknown) =>
      request(server)
        .post(`/agent-host-relay/runs/${runId}/send`)
        .set('Authorization', `Bearer ${token}`)
        .send({ text });

    expect((await send('run-1', 'x'.repeat(43), 'hi')).status).toBe(401);
    expect((await send('run-2', relay.token, 'hi')).status).toBe(401);
    expect((await send('run-1', relay.token, '  ')).status).toBe(400);
    // Longer than the record writer takes: refused here, not reported as sent.
    // レコード書き込み側が受け付ける長さを超える: ここで拒否し、「送信済み」と報告しない。
    expect((await send('run-1', relay.token, 'x'.repeat(65_537))).status).toBe(
      400,
    );
    relay.close();
    expect((await send('run-1', relay.token, 'hi')).status).toBe(401);
    expect(push).not.toHaveBeenCalled();
  });

  // 【補足】registerAgentHostRelayRoutes() を呼ぶ前（このテストでは app() を作っていない）は
  // ベース URL が無いため、run を開こうとしても undefined になる（ターンは session_send なしで動く）。
  it('has no relay before the route is mounted', () => {
    expect(openAgentHostRelayRun('run-1', vi.fn())).toBeUndefined();
  });
});

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

// 【補足】このファイルの役割: DaemonClient の Live Voice（リアルタイム音声対話）関連ヘルパーの
// ユニットテスト。liveStatus / startLive / stopLive / setLiveMute / setLiveShortcut と、
// セットアップ系（liveSetupStatus / updateLiveSetup / retryLiveHostInstall / launchLiveHost）を対象とする。
// - 確認ポイント: 送信先 URL と HTTP メソッド、Bearer トークン、クライアント識別ヘッダー
//   `X-Qwen-Client-Id`、リクエストボディ。
// - Live はデーモンプロセス全体で 1 つの機能（process-global）なので、ワークスペース限定クライアント
//   （workspaceByCwd()）から呼んでも URL にワークスペース情報が付かないことも確認する。
// - 実装: packages/sdk-typescript/src/daemon/DaemonClient.ts（DaemonClient / WorkspaceDaemonClient）。

// 【補足】fetch が受け取ったリクエストを記録するための型。ヘッダー名は小文字に正規化して保存する。

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: BodyInit | null;
}

// 【補足】呼ばれるたびにリクエスト内容を calls に記録し、常に body を 200 の JSON で返す fetch モック。
// - input は string / URL / Request のいずれもあり得るので、三項演算子で URL 文字列に揃えている。
// - `as unknown as typeof globalThis.fetch` は vi.fn の型を fetch 型に合わせるための二段キャスト
//   （TypeScript では無関係な型への直接キャストが許されないため、一度 unknown を経由する）。
function recordingFetch(body: unknown): {
  fetch: typeof globalThis.fetch;
  calls: CapturedRequest[];
} {
  const calls: CapturedRequest[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({
      url:
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      method: init?.method ?? 'GET',
      headers,
      body: init?.body ?? null,
    });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

// 【補足】GET /live/status が返す「準備完了」状態のサンプル。
// `as const` はその値をリテラル型（例: 'idle'）に固定し、ユニオン型のフィールドに代入できるようにする。
// requirements はホストアプリ・マイク・アクセシビリティ・画面収録・音声プロバイダーの各前提条件。
const readyStatus = {
  v: 1 as const,
  available: true,
  state: 'idle' as const,
  shortcut: 'Command+E',
  requirements: {
    host: 'ready' as const,
    microphone: 'ready' as const,
    accessibility: 'ready' as const,
    screenRecording: 'ready' as const,
    provider: 'ready' as const,
  },
};

// 【補足】GET /live/setup が返すセットアップ状態のサンプル。API キー未設定・ホスト未インストールの状態。
// レスポンスには keyConfigured（設定済みか）だけが入り、キーの値そのものは返らない。
const setupStatus = {
  v: 1 as const,
  enabled: false,
  keyConfigured: false,
  model: 'qwen3.5-omni-plus-realtime',
  shortcut: 'Command+E',
  install: { state: 'missing' as const },
  live: readyStatus,
};

describe('DaemonClient Live Voice helpers', () => {
  // 【補足】各 Live API が正しい URL/メソッドに対応付けられ、全リクエストに Bearer トークンと
  // 呼び出しごとに指定したクライアント ID が付くことを確認する。
  // startLive('resume') は /live/start、startLive('new') は /live/new に振り分けられる点に注意。
  // baseUrl 末尾の '/' が二重スラッシュにならないこともここで暗黙に検証している。
  it('uses process-global Live routes with bearer and client identity', async () => {
    const { fetch, calls } = recordingFetch(readyStatus);
    const client = new DaemonClient({
      baseUrl: 'http://daemon/',
      token: 'daemon-token',
      fetch,
    });

    await client.liveStatus('client-1');
    await client.startLive('resume', 'client-2');
    await client.startLive('new', 'client-3');
    await client.stopLive('client-4');
    await client.setLiveMute(
      { inputMuted: true, outputMuted: false },
      'client-5',
    );
    await client.setLiveShortcut('Command+E', 'client-6');

    expect(calls.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: 'http://daemon/live/status', method: 'GET' },
      { url: 'http://daemon/live/start', method: 'POST' },
      { url: 'http://daemon/live/new', method: 'POST' },
      { url: 'http://daemon/live/stop', method: 'POST' },
      { url: 'http://daemon/live/mute', method: 'POST' },
      { url: 'http://daemon/live/shortcut', method: 'POST' },
    ]);
    expect(calls.map((call) => call.headers['authorization'])).toEqual(
      new Array(6).fill('Bearer daemon-token'),
    );
    expect(calls.map((call) => call.headers['x-qwen-client-id'])).toEqual([
      'client-1',
      'client-2',
      'client-3',
      'client-4',
      'client-5',
      'client-6',
    ]);
    expect(JSON.parse(String(calls[4]?.body))).toEqual({
      inputMuted: true,
      outputMuted: false,
    });
    expect(JSON.parse(String(calls[5]?.body))).toEqual({
      shortcut: 'Command+E',
    });
  });

  // 【補足】ワークスペース限定クライアントから呼んでも、Live のルートはワークスペースに依存しない
  // （cwd がクエリやパスに混ざらない）ことを確認する。空白入りパスを使うのは、もしエンコードされて
  // URL に混入したら検出しやすくするため【推測】。
  it('keeps Live process-global through a workspace client', async () => {
    const { fetch, calls } = recordingFetch(readyStatus);
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const workspace = client.workspaceByCwd('/work with space');

    await expect(workspace.liveStatus()).resolves.toEqual(readyStatus);
    await workspace.startLive('new');
    await workspace.setLiveShortcut('Command+K');

    expect(calls.map((call) => call.url)).toEqual([
      'http://daemon/live/status',
      'http://daemon/live/new',
      'http://daemon/live/shortcut',
    ]);
  });

  // 【補足】セットアップ用の専用ルート（/live/setup 系）が使われることを確認する。
  // テスト名の「without reading a key」は、API キーを書き込み（operation: 'replace'）はするが
  // 読み出す API は存在しない、という秘密情報の扱いの方針を表す。
  it('uses the dedicated process-global setup routes without reading a key', async () => {
    const { fetch, calls } = recordingFetch(setupStatus);
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const workspace = client.workspaceByCwd('/work');

    await workspace.liveSetupStatus('client-setup-1');
    await workspace.updateLiveSetup(
      {
        shortcut: 'Command+K',
        apiKey: { operation: 'replace', value: 'test-dashscope-key' },
      },
      'client-setup-2',
    );
    await workspace.retryLiveHostInstall('client-setup-3');
    await workspace.launchLiveHost('client-setup-4');

    expect(calls.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: 'http://daemon/live/setup', method: 'GET' },
      { url: 'http://daemon/live/setup', method: 'POST' },
      { url: 'http://daemon/live/setup/install', method: 'POST' },
      { url: 'http://daemon/live/setup/launch', method: 'POST' },
    ]);
    expect(JSON.parse(String(calls[1]?.body))).toEqual({
      shortcut: 'Command+K',
      apiKey: { operation: 'replace', value: 'test-dashscope-key' },
    });
    expect(calls.map((call) => call.headers['x-qwen-client-id'])).toEqual([
      'client-setup-1',
      'client-setup-2',
      'client-setup-3',
      'client-setup-4',
    ]);
  });
});

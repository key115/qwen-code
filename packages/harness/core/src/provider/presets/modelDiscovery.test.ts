/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelDiscovery.ts の discoverProviderModels() を検証するユニットテスト。
// この関数は OpenAI 互換 API の `GET {baseUrl}/models` を呼び、プロバイダーが提供するモデル ID 一覧を取得する。
// 認証ウィザード（harness/cli/src/ui/auth/AuthDialog.tsx）が、ユーザーにモデル候補を提示するために使う。
// 取得に失敗した場合は例外を投げずに null を返し、ウィザードはプリセットの既定リストで続行する（ネットワーク障害で設定作業が止まらないように）。
// テストでは実ネットワークを使わず、fetchImpl 引数に vi.fn() のモック関数を渡して HTTP 応答を差し替えている（依存性注入）。
import { describe, expect, it, vi } from 'vitest';

import { discoverProviderModels } from './modelDiscovery.js';

// 【補足】テスト用に JSON ボディを持つ Fetch API の Response オブジェクトを作るヘルパー（Node.js 18+ は Response をグローバルに持つ）。
function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('discoverProviderModels', () => {
  // 【補足】正常系: data 配列から ID を取り出し、前後空白をトリムしたうえで重複を除くこと、
  // baseUrl の末尾スラッシュを除いて `/models` を付けた URL に、Bearer 認証ヘッダー付きでリクエストすることを確認。
  // `fetchImpl as typeof fetch` は型アサーション（Java のキャストに近いが実行時検査はない）で、モックを fetch 型として渡している。
  it('returns model ids from the provider catalog', async () => {
    const fetchImpl = vi.fn(async () =>
      response({
        data: [
          { id: 'qwen3.8-max' },
          { id: ' qwen3.8-max ' },
          { id: 'deepseek-v4.1-flash' },
        ],
      }),
    );

    await expect(
      discoverProviderModels({
        baseUrl: 'https://example.test/v1/',
        apiKey: 'sk-test',
        fetchImpl: fetchImpl as typeof fetch,
      }),
    ).resolves.toEqual(['qwen3.8-max', 'deepseek-v4.1-flash']);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://example.test/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-test',
        }),
      }),
    );
  });

  // 【補足】全エントリに created（作成時刻の UNIX 秒）がある場合は新しい順に並べることを確認（新しいモデルを上に出すため）。
  it('orders by created when every entry carries one', async () => {
    const fetchImpl = vi.fn(async () =>
      response({
        data: [
          { id: 'old', created: 100 },
          { id: 'new', created: 300 },
          { id: 'mid', created: 200 },
        ],
      }),
    );

    await expect(
      discoverProviderModels({
        baseUrl: 'https://example.test/v1',
        apiKey: 'sk-test',
        fetchImpl: fetchImpl as typeof fetch,
      }),
    ).resolves.toEqual(['new', 'mid', 'old']);
  });

  // 【補足】created が 1 件でも欠けていれば並べ替えず、サーバーが返した順序を保つことを確認。
  it('keeps server order when created is missing', async () => {
    const fetchImpl = vi.fn(async () =>
      response({
        data: [
          { id: 'first', created: 100 },
          { id: 'second' },
          { id: 'third', created: 300 },
        ],
      }),
    );

    await expect(
      discoverProviderModels({
        baseUrl: 'https://example.test/v1',
        apiKey: 'sk-test',
        fetchImpl: fetchImpl as typeof fetch,
      }),
    ).resolves.toEqual(['first', 'second', 'third']);
  });

  // 【補足】カンマを含む ID や空文字の ID を除外することを確認。
  // 【推測】ウィザードはモデル ID をカンマ区切りで扱うため、カンマを含む ID は保存・再読込で正しく復元（round-trip）できない。
  it('drops ids the wizard cannot round-trip', async () => {
    const fetchImpl = vi.fn(async () =>
      response({
        data: [{ id: 'ok' }, { id: 'bad,id' }, { id: '' }],
      }),
    );

    await expect(
      discoverProviderModels({
        baseUrl: 'https://example.test/v1',
        apiKey: 'sk-test',
        fetchImpl: fetchImpl as typeof fetch,
      }),
    ).resolves.toEqual(['ok']);
  });

  // 【補足】HTTP 500 などの失敗時や baseUrl が空のときは null を返すことを確認（呼び出し側はこれを「取得不可」と解釈する）。
  it('returns null when discovery is unavailable', async () => {
    const failing = vi.fn(async () => response({}, 500));
    await expect(
      discoverProviderModels({
        baseUrl: 'https://example.test/v1',
        apiKey: 'sk-test',
        fetchImpl: failing as typeof fetch,
      }),
    ).resolves.toBeNull();
    await expect(
      discoverProviderModels({
        baseUrl: '',
        apiKey: 'sk-test',
        fetchImpl: failing as typeof fetch,
      }),
    ).resolves.toBeNull();
  });
});

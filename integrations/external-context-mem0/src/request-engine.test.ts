/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 検索用 HTTP リクエストエンジン（request-engine.ts の createRequestEngine）のテスト。
// エンジンは「ダイアレクト（API の形を宣言した JSON）+ インスタンス設定 + 資格情報」から HTTP リクエストを組み立て、
// 応答を ExternalContextItem の配列に変換する。fetch は FetchLike 型のモック関数に差し替え（第 2 引数で注入）、
// 実ネットワークを使わずに、組み立てられた URL・メソッド・ヘッダー・本文と、応答の検証・上限処理を確認する。
// 失敗時のエラー文言は 'Provider request failed.' / 'Provider response is invalid.' の 2 種類に固定され、
// 上流の詳細（URL やエラー本文）は外に出さない。

import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { createRequestEngine, type FetchLike } from './request-engine.js';
import { parseDialect, parseInstanceConfig } from './schemas.js';
import type {
  DialectV1,
  ExternalContextItem,
  InstanceConfigV2,
  RuntimeConfiguration,
} from './types.js';

describe('bounded Mem0 request engine', () => {
  // 【補足】test/fixtures/ の契約 fixture（POST で JSON 本文を送る型、GET でクエリ文字列に載せる型）ごとに、
  // 期待どおりの URL・メソッド・認証ヘッダー（authorization か x-api-key のどちらか一方だけ）・本文と
  // content-type（GET なら本文も content-type も無し）でリクエストし、応答を期待どおりの項目に変換することを確認する。
  // redirect: 'manual' と、呼び出し元の AbortSignal がそのまま渡ることも確認している。
  it.each(['synthetic-filtered-post-v1.json', 'synthetic-query-get-v1.json'])(
    'executes the %s contract fixture',
    async (fixtureName) => {
      const fixture = await readFixture(fixtureName);
      let capturedUrl: string | undefined;
      let capturedInit: RequestInit | undefined;
      const fetcher: FetchLike = vi.fn(async (input, init) => {
        capturedUrl = String(input);
        capturedInit = init;
        return Response.json(fixture.providerResponse);
      });
      const search = createRequestEngine(runtime(fixture), fetcher);
      const callerSignal = AbortSignal.timeout(5000);

      const items = await search({
        query: fixture.query,
        signal: callerSignal,
      });

      expect(capturedUrl).toBe(fixture.expectedRequest.url);
      expect(capturedInit?.method).toBe(fixture.expectedRequest.method);
      expect(capturedInit?.redirect).toBe('manual');
      expect(capturedInit?.signal).toBe(callerSignal);
      const headers = new Headers(capturedInit?.headers);
      if (fixture.expectedRequest.authorization !== undefined) {
        expect(headers.get('authorization')).toBe(
          fixture.expectedRequest.authorization,
        );
        expect(headers.get('x-api-key')).toBeNull();
      }
      if (fixture.expectedRequest.xApiKey !== undefined) {
        expect(headers.get('x-api-key')).toBe(fixture.expectedRequest.xApiKey);
        expect(headers.get('authorization')).toBeNull();
      }
      if (fixture.expectedRequest.body === undefined) {
        expect(capturedInit?.body).toBeUndefined();
        expect(headers.get('content-type')).toBeNull();
      } else {
        expect(JSON.parse(String(capturedInit?.body))).toEqual(
          fixture.expectedRequest.body,
        );
        expect(headers.get('content-type')).toBe('application/json');
      }
      expect(items).toEqual(fixture.expectedItems);
    },
  );

  // 【補足】302 リダイレクトは追いかけずに失敗とする（リダイレクト先へ資格情報を送ってしまう
  // 「credential sink」を防ぐ）。fetch は 1 回だけ呼ばれる。
  it('rejects redirects without following them', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const fetcher: FetchLike = vi.fn(async (_input, init) => {
      expect(init?.redirect).toBe('manual');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://credential-sink.example.com' },
      });
    });

    await expect(
      createRequestEngine(
        runtime(fixture),
        fetcher,
      )({
        query: fixture.query,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow('Provider request failed.');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  // 【補足】ダイアレクトの auth が authorization-bearer なら `Authorization: Bearer <token>` だけを送る。
  it('sends bearer authentication when selected by the dialect', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const configured = runtime(fixture);
    configured.dialect = {
      ...configured.dialect,
      auth: 'authorization-bearer',
    };
    const fetcher: FetchLike = vi.fn(async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer fixture-token');
      expect(headers.get('x-api-key')).toBeNull();
      return Response.json({ results: [] });
    });

    await createRequestEngine(
      configured,
      fetcher,
    )({
      query: fixture.query,
      signal: AbortSignal.timeout(5000),
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  // 【補足】500 などの失敗応答は、本文（上流の詳細）を含めず固定文言のエラーにする。
  it('rejects a non-success provider response', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const fetcher: FetchLike = vi.fn(
      async () => new Response('upstream details', { status: 500 }),
    );

    await expect(
      createRequestEngine(
        runtime(fixture),
        fetcher,
      )({
        query: fixture.query,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow('Provider request failed.');
  });

  // 【補足】content-length が 1 MiB を超えると宣言された応答は、本文を読む前に拒否する。
  it('caps the response before parsing it', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const fetcher: FetchLike = vi.fn(async () =>
      Response.json(
        { results: [] },
        { headers: { 'content-length': String(1024 * 1024 + 1) } },
      ),
    );

    await expect(
      createRequestEngine(
        runtime(fixture),
        fetcher,
      )({
        query: fixture.query,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow('Provider response is invalid.');
  });

  // 【補足】長さの宣言が無いストリーム応答でも、読み進めて 1 MiB を超えた時点で拒否する。
  it('caps a streamed response without a declared length', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const fetcher: FetchLike = vi.fn(
      async () => new Response(new Uint8Array(1024 * 1024 + 1)),
    );

    await expect(
      createRequestEngine(
        runtime(fixture),
        fetcher,
      )({
        query: fixture.query,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow('Provider response is invalid.');
  });

  // 【補足】結果配列のキー（ダイアレクトの collection、ここでは 'results'）が無い応答は不正とする。
  it('rejects a response whose collection does not match the dialect', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const fetcher: FetchLike = vi.fn(async () => Response.json({ items: [] }));

    await expect(
      createRequestEngine(
        runtime(fixture),
        fetcher,
      )({
        query: fixture.query,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow('Provider response is invalid.');
  });

  // 【補足】0xC3 0x28 は不正な UTF-8 バイト列。置換文字（U+FFFD）で黙って読み替えず、エラーにする。
  it('rejects invalid UTF-8 in a successful provider response', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const response = Buffer.concat([
      Buffer.from('{"results":[{"id":"memory-1","memory":"'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('"}]}'),
    ]);
    const fetcher: FetchLike = vi.fn(async () => new Response(response));

    await expect(
      createRequestEngine(
        runtime(fixture),
        fetcher,
      )({
        query: fixture.query,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow('Provider response is invalid.');
  });

  // 【補足】200 応答でも JSON として解析できなければ不正とする。
  it('rejects malformed JSON in a successful provider response', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const fetcher: FetchLike = vi.fn(async () => new Response('not JSON'));

    await expect(
      createRequestEngine(
        runtime(fixture),
        fetcher,
      )({
        query: fixture.query,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow('Provider response is invalid.');
  });

  // 【補足】本文の無い不正な項目は除外し、残りの有効な項目をプロバイダーの順序のまま最大 5 件返す。
  it('returns at most five valid items in provider order', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const results = [
      { id: 'invalid' },
      ...Array.from({ length: 7 }, (_, index) => ({
        id: `memory-${index}`,
        memory: `content-${index}`,
      })),
    ];
    const fetcher: FetchLike = vi.fn(async () => Response.json({ results }));

    const items = await createRequestEngine(
      runtime(fixture),
      fetcher,
    )({
      query: fixture.query,
      signal: AbortSignal.timeout(5000),
    });

    expect(items).toEqual(
      Array.from({ length: 5 }, (_, index) => ({
        id: `memory-${index}`,
        content: `content-${index}`,
      })),
    );
  });
});

// 【補足】契約 fixture の JSON 構造: 入力（設定・ダイアレクト・資格情報・クエリ・偽応答）と
// 期待値（送られるべきリクエスト、返るべき項目）をひとまとめにしたもの。
interface SyntheticFixture {
  instance: InstanceConfigV2;
  dialect: DialectV1;
  credential: string;
  query: string;
  providerResponse: unknown;
  expectedRequest: {
    url: string;
    method: 'GET' | 'POST';
    authorization?: string;
    xApiKey?: string;
    body?: unknown;
  };
  expectedItems: ExternalContextItem[];
}

// 【補足】fixture の設定とダイアレクトを本物のパーサーで検証・正規化して実行時設定にする。
function runtime(fixture: SyntheticFixture): RuntimeConfiguration {
  return {
    instance: parseInstanceConfig(fixture.instance),
    dialect: parseDialect(fixture.dialect),
    credential: fixture.credential,
  };
}

async function readFixture(name: string): Promise<SyntheticFixture> {
  return JSON.parse(
    await readFile(
      new URL(`../test/fixtures/${name}`, import.meta.url),
      'utf8',
    ),
  ) as SyntheticFixture;
}

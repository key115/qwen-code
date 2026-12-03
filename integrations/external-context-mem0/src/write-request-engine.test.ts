/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: write-request-engine.ts の createWriteRequestEngine()（Mem0 へ記憶を
// 1 件書き込む HTTP 送信部）の単体テスト。実際のネットワークには出ず、fetch 互換の関数（FetchLike）を
// vi.fn() のモックで差し替えて「どんなリクエストを送ったか」「応答をどう分類したか」を検証する。
// 検証の軸は次の 3 つ:
//   1. 送信内容が正確か（URL・認証ヘッダー・本文・リダイレクト非追従）
//   2. 応答の分類が保守的か（少しでも怪しければ stored ではなく unknown）
//   3. 書き込みは非冪等なので、どんな失敗でもリトライ（fetch の 2 回目呼び出し）をしないこと
// 戻り値の status の意味: stored=保存確認済み / accepted=非同期受付のみ確認 / failed=送信前に失敗
// （確実に未保存）/ unknown=送信後に結果不明（保存された可能性あり）。
// fixture（../test/fixtures/synthetic-write-v1.json）は架空の Mem0 互換サーバー向けの設定一式。
import { describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line import/no-internal-modules -- package-owned synthetic protocol fixture
import fixture from '../test/fixtures/synthetic-write-v1.json' with { type: 'json' };
import { parseWriteDialect, parseWriteInstanceConfig } from './schemas.js';
import { createWriteRequestEngine } from './write-request-engine.js';
import type { FetchLike } from './request-engine.js';
import type { WriteRuntimeConfiguration } from './types.js';

// 【補足】テストごとに新しい実行時設定を作るヘルパー。structuredClone で fixture をディープコピーするのは、
// 各テストが config.dialect.auth などを書き換えても他のテストに影響しないようにするため。
function runtime(): WriteRuntimeConfiguration {
  return {
    instance: parseWriteInstanceConfig(structuredClone(fixture.instance)),
    dialect: parseWriteDialect(structuredClone(fixture.dialect)),
    credential: 'synthetic-token',
  };
}

// 【補足】書き込み入力のサンプル。前後の空白・改行・タブ・中国語・絵文字・引用符を含め、
// エンジンがトリム（trim）や正規化をせず「承認された文字列そのまま」を送ることを確かめるための値。
const input = () => ({
  content: '  exact\n中文 😀 "quoted"\t ',
  signal: new AbortController().signal,
});

describe('Mem0 explicit write HTTP engine', () => {
  // 【補足】認証方式（dialect.auth）ごとに、正しいヘッダー名・値で POST が 1 回だけ送られることを検証する。
  // it.each の各行は [認証方式, 期待するヘッダー名, 期待するヘッダー値]。`as const` は配列をリテラル型の
  // タプルとして固定する TypeScript 構文（Java の final 配列より厳密に、要素の型まで固定される）。
  // agentId / appId も JSON 本文に入れる設定にして、スコープ指定 3 種がすべて本文に乗ることも確認している。
  it.each([
    ['authorization-token', 'authorization', 'Token synthetic-token'],
    ['authorization-bearer', 'authorization', 'Bearer synthetic-token'],
    ['x-api-key', 'x-api-key', 'synthetic-token'],
  ] as const)(
    'sends one exact scoped POST using %s',
    async (auth, header, value) => {
      const config = runtime();
      config.dialect.auth = auth;
      config.instance.scope.agentId = 'agent';
      config.instance.scope.appId = 'app';
      config.dialect.create.agentIdLocation = 'json';
      config.dialect.create.appIdLocation = 'json';
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValue(
          Response.json({ results: [{ id: 'memory-1', event: 'ADD' }] }),
        );
      await expect(
        createWriteRequestEngine(config, fetcher)(input()),
      ).resolves.toEqual({ status: 'stored', memoryId: 'memory-1' });
      expect(fetcher).toHaveBeenCalledOnce();
      // 【補足】fetcher.mock.calls[0] は 1 回目の呼び出し引数 [url, init]。末尾の `!` は「undefined ではない」と
      // コンパイラに伝える非 null アサーション（実行時の検査はしない）。
      const [url, init] = fetcher.mock.calls[0]!;
      expect(String(url)).toBe('https://memory.example.com/api/memories');
      // 【補足】redirect: 'manual' を確認するのは、リダイレクト先（別ホスト）へ資格情報や記憶内容が
      // 転送されるのを防ぐため。
      expect(init).toMatchObject({
        method: 'POST',
        redirect: 'manual',
        signal: expect.any(AbortSignal),
      });
      expect(new Headers(init?.headers).get(header)).toBe(value);
      // 【補足】infer: false は Mem0 側の LLM による要約・抽出をさせず、内容をそのまま保存させる指定。
      expect(JSON.parse(String(init?.body))).toEqual({
        messages: [{ role: 'user', content: input().content }],
        infer: false,
        user_id: 'repository-memory',
        agent_id: 'agent',
        app_id: 'app',
      });
    },
  );

  // 【補足】応答 JSON の「レコードがどこにあるか」（collection）の 3 形式それぞれで、ダイアレクトで
  // 指定した形式だけを解釈し、指定した ID フィールド（idField）から memoryId を取り出せることを検証する。
  it.each(['results', 'root-array', 'root-object'] as const)(
    'parses only the selected %s envelope',
    async (collection) => {
      const config = runtime();
      config.dialect.response = {
        completion: 'records',
        collection,
        idField: 'memory_id',
      };
      const record = { memory_id: 'memory:1' };
      const payload =
        collection === 'results'
          ? { results: [record] }
          : collection === 'root-array'
            ? [record]
            : record;
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValue(Response.json(payload));
      expect(await createWriteRequestEngine(config, fetcher)(input())).toEqual({
        status: 'stored',
        memoryId: 'memory:1',
      });
    },
  );

  // 【補足】保存成功と断定してはいけない応答の一覧。空配列・複数件・null 要素・空/改行入り/長すぎる/数値の ID、
  // UPDATE や DELETE イベント（新規追加ではない）、FAILED や未知の status、エラー情報付き、不正な event_id など。
  // これらはサーバー側で何かが起きた可能性があるので failed ではなく unknown とし、かつ再送しないことを確認する。
  const invalidResponses: unknown[] = [
    null,
    [],
    [{ id: 'wrong-envelope' }],
    { results: [] },
    { results: [{ id: 'one' }, { id: 'two' }] },
    { results: [{ id: 'one' }, null] },
    { results: [null] },
    { results: [{ id: '' }] },
    { results: [{ id: 'unsafe\nidentifier' }] },
    { results: [{ id: 'x'.repeat(257) }] },
    { results: [{ id: 1 }] },
    { results: [{ id: 'one', event: 'UPDATE' }] },
    { results: [{ id: 'one', event: 'DELETE' }] },
    { results: [{ id: 'one', status: 'FAILED' }] },
    { status: 'FAILED', results: [{ id: 'one' }] },
    { status: 'new-status', results: [{ id: 'one' }] },
    { error: 'sensitive error', results: [{ id: 'one' }] },
    { results: [{ id: 'one', errors: ['sensitive error'] }] },
    { event_id: 'bad/id', results: [{ id: 'one' }] },
    { status: 'PENDING', event_id: 'operation-1' },
  ];
  // 【補足】it.each にオブジェクト配列を渡すと、テスト名の $index のようにプロパティを埋め込める。
  it.each(invalidResponses.map((payload, index) => ({ payload, index })))(
    'keeps invalid/conflicting response $index unknown without retry',
    async ({ payload }) => {
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValue(Response.json(payload));
      expect(
        await createWriteRequestEngine(runtime(), fetcher)(input()),
      ).toEqual({ status: 'unknown' });
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  // 【補足】completion: 'records-or-event' の場合、Mem0 Platform の非同期受付応答（status + event_id）を
  // 扱える。ここでは次の区別を検証する:
  //   - PENDING / SUCCEEDED で event_id のみ → accepted（受付はされたが記録 ID は未確定）
  //   - SUCCEEDED でレコードあり → stored（PENDING 中のレコードは確定扱いしない）
  //   - event_id 欠落・結果が空や不正・FAILED → unknown
  it.each([
    {
      payload: {
        status: 'PENDING',
        event_id: 'operation-1',
        results: [{ id: 'not-confirmed' }],
      },
      result: { status: 'accepted', providerOperationId: 'operation-1' },
    },
    {
      payload: { status: 'SUCCEEDED', event_id: 'operation-1' },
      result: { status: 'accepted', providerOperationId: 'operation-1' },
    },
    {
      payload: {
        status: 'SUCCEEDED',
        event_id: 'operation-1',
        results: [{ id: 'record-1' }],
      },
      result: { status: 'stored', memoryId: 'record-1' },
    },
    {
      payload: { status: 'SUCCEEDED', event_id: 'operation-1', results: [] },
      result: { status: 'unknown' },
    },
    {
      payload: { status: 'SUCCEEDED', event_id: 'operation-1', results: 'bad' },
      result: { status: 'unknown' },
    },
    { payload: { status: 'PENDING' }, result: { status: 'unknown' } },
    {
      payload: { status: 'FAILED', event_id: 'operation-1' },
      result: { status: 'unknown' },
    },
  ])(
    'distinguishes record and operation acknowledgements: $payload',
    async ({ payload, result }) => {
      const config = runtime();
      config.dialect.response.completion = 'records-or-event';
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValue(Response.json(payload));
      expect(await createWriteRequestEngine(config, fetcher)(input())).toEqual(
        result,
      );
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  // 【補足】リダイレクト（3xx）やエラー（4xx/5xx）でも「書き込まれていない」とは断定できないため unknown にする。
  // 例: 500 でもサーバー内部では保存済みかもしれない。応答本文（private upstream message）を外に漏らさないことも暗に確認している。
  it.each([301, 302, 400, 401, 403, 404, 429, 500])(
    'does not infer no side effect from HTTP %s',
    async (status) => {
      const fetcher = vi.fn<FetchLike>().mockResolvedValue(
        new Response('private upstream message', {
          status,
          headers: { location: 'https://other.example.com' },
        }),
      );
      expect(
        await createWriteRequestEngine(runtime(), fetcher)(input()),
      ).toEqual({ status: 'unknown' });
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  // 【補足】送信前の内容検証（write-profile.ts の isValidMemoryContent()）で弾かれるべき値:
  // 空文字、空白のみ、制御文字・書式文字のみ、対になっていないサロゲート（不正な UTF-16）、4001 文字。
  // 送信前に止まるので確実に未保存 → failed で、fetch は一度も呼ばれない。
  it.each(['', ' \n\t', '\u0000\u202e', '\ud800', 'x\udc00', 'x'.repeat(4001)])(
    'rejects invalid content before fetch',
    async (content) => {
      const fetcher = vi.fn<FetchLike>();
      expect(
        await createWriteRequestEngine(
          runtime(),
          fetcher,
        )({ ...input(), content }),
      ).toEqual({ status: 'failed' });
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  // 【補足】上限 4000 は UTF-16 の length ではなく「コードポイント数」で数えることの確認。
  // 絵文字 😀 は UTF-16 では 2 単位（length 2）だが 1 コードポイントなので、4000 個は許可される。
  it('preserves 4000 astral code points', async () => {
    const fetcher = vi
      .fn<FetchLike>()
      .mockResolvedValue(Response.json({ results: [{ id: 'one' }] }));
    const content = '😀'.repeat(4000);
    expect(
      await createWriteRequestEngine(
        runtime(),
        fetcher,
      )({ ...input(), content }),
    ).toMatchObject({ status: 'stored' });
    expect(
      JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).messages[0].content,
    ).toBe(content);
  });

  // 【補足】中断シグナルが送信前に既に abort 済みなら fetch せず failed（確実に未送信）。
  // 一方 fetch 自体が例外を投げた場合は、リクエストがサーバーへ届いた可能性があるので unknown。
  it('distinguishes cancellation before submission from failure after submission', async () => {
    const fetcher = vi
      .fn<FetchLike>()
      .mockRejectedValue(new Error('private connection failure'));
    const remember = createWriteRequestEngine(runtime(), fetcher);
    expect(await remember({ ...input(), signal: AbortSignal.abort() })).toEqual(
      { status: 'failed' },
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(await remember(input())).toEqual({ status: 'unknown' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  // 【補足】資格情報に改行が入っているとヘッダー生成（new Headers）で例外になる。これは送信前の
  // ローカルなエラーなので failed になり、fetch は呼ばれないことを確認する。
  it('keeps request construction errors local', async () => {
    const config = runtime();
    config.credential = 'invalid\nheader';
    const fetcher = vi.fn<FetchLike>();
    expect(await createWriteRequestEngine(config, fetcher)(input())).toEqual({
      status: 'failed',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  // 【補足】2xx でも本文が読めない・不正な応答は unknown にする: 204（本文なし）、壊れた JSON、
  // 不正な UTF-8 バイト列、1 MiB 超の本文、content-length ヘッダーが 1 MiB 超を宣言しているもの。
  // 読み込み上限（request-engine.ts の readBoundedBody()）でメモリを食い潰されないことの確認も兼ねる。
  it.each([
    () => new Response(null, { status: 204 }),
    () => new Response('{bad-json'),
    () => new Response(new Uint8Array([0x22, 0xff, 0x22])),
    () => new Response('x'.repeat(1024 * 1024 + 1)),
    () =>
      new Response('{}', {
        headers: { 'content-length': String(1024 * 1024 + 1) },
      }),
  ])('keeps unreadable or oversized responses unknown', async (response) => {
    const fetcher = vi.fn<FetchLike>().mockResolvedValue(response());
    expect(await createWriteRequestEngine(runtime(), fetcher)(input())).toEqual(
      { status: 'unknown' },
    );
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 単一レコード削除の HTTP エンジン（delete-request-engine.ts の
// createDeleteRequestEngine）のテスト。fetch を FetchLike 型のモックに差し替え、送られる HTTP リクエストの
// 順序・中身と、応答に応じた結果の判定を細かく検証する。forget() の基本手順は次の 3 ステップ:
//   1. GET（事前確認 preflight）: レコードを取得し、ID・スコープ（user/agent/app）・本文が期待と完全一致するか確認
//   2. DELETE: 一致したときだけ削除を送る（本文なし、リダイレクトは追わない）
//   3. GET（事後確認）: 本当に消えたか（404 等の「無い」応答）を確かめてから deleted と報告する
// 結果は deleted / not_deleted（理由付き。DELETE を送っていない）/ unknown（DELETE を送ったが結果を確認できない）の 3 種。
// 「DELETE を送る前か後か」で not_deleted と unknown を厳密に区別するのが設計の要点。

import { describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line import/no-internal-modules -- package-owned synthetic protocol fixture
import fixture from '../test/fixtures/synthetic-delete-v1.json' with { type: 'json' };
import { parseDeleteDialect, parseDeleteInstanceConfig } from './schemas.js';
import { createDeleteRequestEngine } from './delete-request-engine.js';
import type { FetchLike } from './request-engine.js';
import type { DeleteRuntimeConfiguration } from './types.js';

// 【補足】fixture（合成データ）から、パーサーを通した正規の削除用実行時設定を作る。
function runtime(): DeleteRuntimeConfiguration {
  return {
    instance: parseDeleteInstanceConfig(structuredClone(fixture.instance)),
    dialect: parseDeleteDialect(structuredClone(fixture.dialect)),
    credential: 'synthetic-token',
  };
}
// 【補足】一字一句の一致を試すための本文（前後空白・改行・中国語・絵文字・引用符・タブ・双方向制御文字）。
const content = '  exact\n中文 😀 "quoted"\t\u202e ';
const input = () => ({
  memoryId: 'memory:1',
  expectedContent: content,
  signal: new AbortController().signal,
});
const record = () => ({
  id: 'memory:1',
  memory: content,
  user_id: 'repository-memory',
});
// 【補足】ack は DELETE 成功の応答、absent は「レコードが無い」応答（404）。
// calls は fetch モックの呼び出し履歴を { url, method } の配列に変換して比較しやすくする。
const ack = () => Response.json({ message: 'Memory deleted successfully!' });
const absent = () => new Response(null, { status: 404 });
const calls = (fetcher: ReturnType<typeof vi.fn<FetchLike>>) =>
  fetcher.mock.calls.map(([url, init]) => ({
    url: String(url),
    method: init?.method,
  }));

describe('Mem0 single-record deletion HTTP engine', () => {
  // 【補足】3 種類の認証方式それぞれで、GET → DELETE → GET の 3 回だけが同じ URL に送られることを確認する。
  // ID の ':' は URL エンコード（%3A）される。全リクエストで本文なし・redirect: 'manual'（リダイレクトで
  // 別ホストへ資格情報を漏らさない）・同じ AbortSignal・正しい認証ヘッダーであることも確認する。
  it.each([
    ['authorization-token', 'authorization', 'Token synthetic-token'],
    ['authorization-bearer', 'authorization', 'Bearer synthetic-token'],
    ['x-api-key', 'x-api-key', 'synthetic-token'],
  ] as const)(
    'sends exactly GET DELETE GET using %s',
    async (auth, header, value) => {
      const config = runtime();
      config.dialect.auth = auth;
      config.instance.scope.agentId = 'agent';
      config.instance.scope.appId = 'app';
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(
          Response.json({ ...record(), agent_id: 'agent', app_id: 'app' }),
        )
        .mockResolvedValueOnce(ack())
        .mockResolvedValueOnce(absent());
      expect(
        await createDeleteRequestEngine(config, fetcher).forget(input()),
      ).toEqual({ status: 'deleted', memoryId: input().memoryId });
      expect(calls(fetcher)).toEqual(
        ['GET', 'DELETE', 'GET'].map((method) => ({
          method,
          url: 'https://memory.example.com/api/memories/memory%3A1',
        })),
      );
      const signal = fetcher.mock.calls[0]?.[1]?.signal;
      for (const [, init] of fetcher.mock.calls) {
        expect(init?.body).toBeUndefined();
        expect(init?.redirect).toBe('manual');
        expect(init?.signal).toBe(signal);
        expect(new Headers(init?.headers).get(header)).toBe(value);
      }
    },
  );

  // 【補足】空・空白のみ・制御文字のみ・4000 文字の本文でも、get が切り詰めずにそのまま返し、
  // その本文を expectedContent にした forget で削除できることを確認する。
  it.each(['', '\n\t', '\u0000\u202e', '😀'.repeat(4000)])(
    'preserves an entire valid target, including blank records',
    async (memory) => {
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(Response.json({ ...record(), memory }))
        .mockResolvedValueOnce(Response.json({ ...record(), memory }))
        .mockResolvedValueOnce(ack())
        .mockResolvedValueOnce(absent());
      const engine = createDeleteRequestEngine(runtime(), fetcher);
      expect(await engine.get(input())).toEqual({
        status: 'found',
        memoryId: input().memoryId,
        content: memory,
      });
      expect(
        await engine.forget({ ...input(), expectedContent: memory }),
      ).toMatchObject({ status: 'deleted' });
    },
  );

  // 【補足】URL のパス 1 区間に安全に入れられない ID（空、'.'/'..'、256 文字超、非 ASCII、% エンコード風、
  // '/' '\\' '?' '#'、改行・NUL など）は、HTTP リクエストを 1 回も送らずに拒否する。
  it.each([
    '',
    '.',
    '..',
    'x'.repeat(257),
    'é',
    '%2e',
    'a/b',
    'a\\b',
    'a?',
    'a#',
    'a\n',
    'a\r',
    'a\u0000',
  ])('rejects unsafe ID %j before any request', async (memoryId) => {
    const fetcher = vi.fn<FetchLike>();
    const engine = createDeleteRequestEngine(runtime(), fetcher);
    expect(await engine.get({ ...input(), memoryId })).toEqual({
      status: 'failed',
    });
    expect(await engine.forget({ ...input(), memoryId })).toEqual({
      status: 'not_deleted',
      reason: 'invalid_input',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  // 【補足】安全な ID（'...' のようにドットだけでも '.'/'..' 以外は可）は 1 つのパス区間にそのまま入り、
  // basePath と pathSuffix が正しく連結された URL になることを確認する。
  it.each(['a', 'x'.repeat(256), '...'])(
    'preserves safe ID %s in one segment',
    async (memoryId) => {
      const config = runtime();
      config.dialect.record.pathSuffix = '/';
      config.instance.endpoint.basePath = '/api/';
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValue(Response.json({ ...record(), id: memoryId }));
      expect(
        await createDeleteRequestEngine(config, fetcher).get({
          ...input(),
          memoryId,
        }),
      ).toMatchObject({ status: 'found', memoryId });
      expect(String(fetcher.mock.calls[0]?.[0])).toBe(
        `https://memory.example.com/api/memories/${memoryId}/`,
      );
    },
  );

  // 【補足】不正な UTF-16 や上限超えの本文: forget はリクエスト前に invalid_input で拒否し、
  // get では取得はするが（1 回呼ぶ）、不正な本文なので failed を返す。
  it.each(['\ud800', 'x\udc00', '😀'.repeat(4001)])(
    'rejects oversized or invalid text without deletion',
    async (memory) => {
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValue(Response.json({ ...record(), memory }));
      const engine = createDeleteRequestEngine(runtime(), fetcher);
      expect(
        await engine.forget({ ...input(), expectedContent: memory }),
      ).toMatchObject({ status: 'not_deleted', reason: 'invalid_input' });
      expect(fetcher).not.toHaveBeenCalled();
      expect(await engine.get(input())).toMatchObject({ status: 'failed' });
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  // 【補足】レコードのスコープが他ユーザー・欠落・型違い（metadata 内に書いてあっても不可）のとき、
  // get は内容を見せず unavailable、forget は target_unavailable で DELETE を送らない（GET 2 回のみ）。
  // 他人の記憶を読んだり消したりできないようにするための検証。
  it.each([
    { user_id: 'other' },
    { user_id: null },
    { user_id: undefined },
    { user_id: 5 },
    { user_id: 'other', metadata: { user_id: 'repository-memory' } },
  ])('does not disclose or delete foreign/missing scope %j', async (patch) => {
    const fetcher = vi
      .fn<FetchLike>()
      .mockImplementation(async () => Response.json({ ...record(), ...patch }));
    const engine = createDeleteRequestEngine(runtime(), fetcher);
    expect(await engine.get(input())).toEqual({
      status: 'unavailable',
      memoryId: input().memoryId,
    });
    expect(await engine.forget(input())).toMatchObject({
      status: 'not_deleted',
      reason: 'target_unavailable',
    });
    expect(calls(fetcher).map((call) => call.method)).toEqual(['GET', 'GET']);
  });

  // 【補足】設定で agentId / appId も指定されていれば、user だけでなくそれらも一致しないと削除しない。
  it.each(['agentId', 'appId'] as const)(
    'checks every configured %s, not just user scope',
    async (key) => {
      const config = runtime();
      config.instance.scope[key] = 'required';
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValue(Response.json(record()));
      expect(
        await createDeleteRequestEngine(config, fetcher).forget(input()),
      ).toMatchObject({ status: 'not_deleted', reason: 'target_unavailable' });
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  // 【補足】expectedContent は完全一致が必要: 要約や、前後空白の削除・改行の追加程度の違いでも
  // target_changed で削除しない（DELETE は送らず GET 1 回のみ）。
  it.each(['summary', content.trim(), content + '\n'])(
    'requires literal whole-text equality',
    async (expectedContent) => {
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValue(Response.json(record()));
      expect(
        await createDeleteRequestEngine(runtime(), fetcher).forget({
          ...input(),
          expectedContent,
        }),
      ).toMatchObject({ status: 'not_deleted', reason: 'target_changed' });
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  // 【補足】'é'（1 文字）と 'e' + 結合アクセント（U+0301）は Unicode 正規化すれば同じだが、
  // 正規化せずバイト列として比較するので不一致とみなすことを確認する。
  it('does not equate canonically equivalent but different Unicode text', async () => {
    const fetcher = vi
      .fn<FetchLike>()
      .mockResolvedValue(Response.json({ ...record(), memory: 'é' }));
    expect(
      await createDeleteRequestEngine(runtime(), fetcher).forget({
        ...input(),
        expectedContent: 'e\u0301',
      }),
    ).toMatchObject({ status: 'not_deleted', reason: 'target_changed' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  // 【補足】get の後、ユーザーが承認している間に内容が変わった場合、forget は get 結果を使い回さず
  // 改めて GET し直して変化を検出（target_changed）することを確認する。
  it('rechecks after a previous get and does not retain a stale snapshot', async () => {
    const fetcher = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(Response.json(record()))
      .mockResolvedValueOnce(
        Response.json({ ...record(), memory: 'changed while approving' }),
      );
    const engine = createDeleteRequestEngine(runtime(), fetcher);
    expect(await engine.get(input())).toMatchObject({ status: 'found' });
    expect(await engine.forget(input())).toMatchObject({
      status: 'not_deleted',
      reason: 'target_changed',
    });
    expect(calls(fetcher).map((call) => call.method)).toEqual(['GET', 'GET']);
  });

  // 【補足】「レコードが無い」の判定方法はダイアレクトの notFound で 1 つに決まり、それ以外の応答は
  // 「無い」とみなさない。例えば http-404 設定では 404 だけが不在、200 + null は不在ではない（get は failed）。
  // 2 回目の forget は事前 GET で既に無いので target_unavailable となり、DELETE は全体で 1 回だけ。
  it.each(['http-404', 'null-200'] as const)(
    'uses only selected not-found contract %s',
    async (notFound) => {
      const config = runtime();
      config.dialect.record.notFound = notFound;
      const missing = () =>
        notFound === 'http-404' ? absent() : Response.json(null);
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(Response.json(record()))
        .mockResolvedValueOnce(ack())
        .mockResolvedValueOnce(missing())
        .mockResolvedValueOnce(missing())
        .mockResolvedValueOnce(
          notFound === 'http-404' ? Response.json(null) : absent(),
        );
      const engine = createDeleteRequestEngine(config, fetcher);
      expect(await engine.forget(input())).toMatchObject({ status: 'deleted' });
      expect(await engine.forget(input())).toMatchObject({
        status: 'not_deleted',
        reason: 'target_unavailable',
      });
      expect(await engine.get(input())).toMatchObject({ status: 'failed' });
      expect(
        calls(fetcher).filter((call) => call.method === 'DELETE'),
      ).toHaveLength(1);
    },
  );

  // 【補足】ダイアレクトで指定した ID / 本文のフィールド名（ルート直下）からレコードを読むことを確認する。
  it.each(['memory', 'content', 'text'] as const)(
    'uses the configured root fields: %s',
    async (contentField) => {
      const config = runtime();
      config.dialect.record.contentField = contentField;
      config.dialect.record.idField = 'memory_id';
      const fetcher = vi.fn<FetchLike>().mockResolvedValue(
        Response.json({
          memory_id: input().memoryId,
          [contentField]: content,
          user_id: 'repository-memory',
        }),
      );
      expect(
        await createDeleteRequestEngine(config, fetcher).get(input()),
      ).toMatchObject({ status: 'found', content });
    },
  );

  // 【補足】事前 GET の応答が想定外の形（null、配列、空、ID 違い、本文 null、error 付き、検索結果形式）なら
  // verification_failed として DELETE を送らない。
  it.each([
    null,
    [],
    {},
    { ...record(), id: 'other-id' },
    { ...record(), memory: null },
    { ...record(), error: 'private' },
    { results: [record()] },
  ])('rejects malformed preflight %j', async (payload) => {
    const fetcher = vi
      .fn<FetchLike>()
      .mockResolvedValue(Response.json(payload));
    expect(
      await createDeleteRequestEngine(runtime(), fetcher).forget(input()),
    ).toMatchObject({ status: 'not_deleted', reason: 'verification_failed' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  // 【補足】DELETE 応答の JSON の中身（成功メッセージ、空、失敗を示す文字列など）は信用せず、
  // 成功判定は事後 GET で不在を確認できたかだけで決めることを確認する。
  it.each([
    { message: 'Memory deleted successfully!' },
    { message: 'Memory memory:1 deleted successfully.' },
    { message: 'ok' },
    {},
    null,
    [],
    { status: 'PENDING', event: 'DELETE', cascade_count: 0 },
    { error: 'provider-specific response', status: 'FAILED', cascade_count: 1 },
  ])(
    'confirms absence independently of DELETE JSON contents %j',
    async (payload) => {
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(Response.json(record()))
        .mockResolvedValueOnce(Response.json(payload))
        .mockResolvedValueOnce(absent());
      expect(
        await createDeleteRequestEngine(runtime(), fetcher).forget(input()),
      ).toMatchObject({ status: 'deleted' });
      expect(calls(fetcher).map((call) => call.method)).toEqual([
        'GET',
        'DELETE',
        'GET',
      ]);
    },
  );

  // 【補足】201/202（受理済みで非同期処理の可能性）の後、事後 GET でまだレコードがあれば unknown。
  it.each([201, 202])(
    'verifies absence after HTTP %s with JSON',
    async (status) => {
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(Response.json(record()))
        .mockResolvedValueOnce(
          Response.json({ message: 'accepted' }, { status }),
        )
        .mockResolvedValueOnce(Response.json(record()));
      expect(
        await createDeleteRequestEngine(runtime(), fetcher).forget(input()),
      ).toMatchObject({ status: 'unknown' });
      expect(calls(fetcher).map((call) => call.method)).toEqual([
        'GET',
        'DELETE',
        'GET',
      ]);
    },
  );

  // 【補足】201/202 の後でも、事後 GET で不在を確認できれば deleted と報告する。
  it.each([201, 202])(
    'reports deleted after HTTP %s when the follow-up GET confirms absence',
    async (status) => {
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(Response.json(record()))
        .mockResolvedValueOnce(
          Response.json({ message: 'accepted' }, { status }),
        )
        .mockResolvedValueOnce(absent());
      expect(
        await createDeleteRequestEngine(runtime(), fetcher).forget(input()),
      ).toMatchObject({ status: 'deleted' });
      expect(calls(fetcher).map((call) => call.method)).toEqual([
        'GET',
        'DELETE',
        'GET',
      ]);
    },
  );

  // 【補足】DELETE が成功以外のステータス（リダイレクト・クライアント/サーバーエラー）なら、本文が妥当な JSON でも
  // unknown とし、事後 GET はしない（2 回で終わる）。DELETE を送った後なので not_deleted とは断定しない。
  it.each([301, 400, 401, 403, 404, 429, 500])(
    'rejects non-success DELETE HTTP %s even with valid JSON',
    async (status) => {
      const fetcher = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(Response.json(record()))
        .mockResolvedValueOnce(Response.json({ message: 'ok' }, { status }));
      expect(
        await createDeleteRequestEngine(runtime(), fetcher).forget(input()),
      ).toMatchObject({ status: 'unknown' });
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】事後 GET でレコードが残っている・他スコープ・403・null・壊れた JSON のいずれでも、
  // 不在を確認できないので deleted とは言わず unknown を返す。
  it.each([
    () => Response.json(record()),
    () => Response.json({ ...record(), user_id: 'other' }),
    () => new Response(null, { status: 403 }),
    () => Response.json(null),
    () => new Response('{invalid'),
  ])('cannot claim deletion without confirming absence', async (response) => {
    const fetcher = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(Response.json(record()))
      .mockResolvedValueOnce(ack())
      .mockResolvedValueOnce(response());
    expect(
      await createDeleteRequestEngine(runtime(), fetcher).forget(input()),
    ).toMatchObject({ status: 'unknown' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  // 【補足】異常な応答（本文なし、壊れた JSON、不正な UTF-8、1 MiB 超の本文、1 MiB 超の content-length）を、
  // 事前 GET で受けた場合（submitted=false → not_deleted、1 回）と DELETE で受けた場合
  // （submitted=true → unknown、2 回）の両方で確認する。応答サイズの上限でメモリを食いつぶされないようにする。
  it.each([
    () => new Response(null, { status: 200 }),
    () => new Response(null, { status: 202 }),
    () => new Response(null, { status: 204 }),
    () => new Response('{bad'),
    () => new Response(new Uint8Array([0x22, 0xff, 0x22])),
    () => new Response('x'.repeat(1024 * 1024 + 1)),
    () =>
      new Response('{}', {
        headers: { 'content-length': String(1024 * 1024 + 1) },
      }),
  ])('bounds responses before and after DELETE', async (response) => {
    for (const submitted of [false, true]) {
      const fetcher = vi.fn<FetchLike>();
      if (submitted) fetcher.mockResolvedValueOnce(Response.json(record()));
      fetcher.mockResolvedValueOnce(response());
      expect(
        await createDeleteRequestEngine(runtime(), fetcher).forget(input()),
      ).toMatchObject({ status: submitted ? 'unknown' : 'not_deleted' });
      expect(fetcher).toHaveBeenCalledTimes(submitted ? 2 : 1);
    }
  });

  // 【補足】3 つの状況を区別することを確認する:
  //   1. 開始前に中断済みの signal → cancelled（リクエストなし）
  //   2. 資格情報に改行が入っていてヘッダーを組み立てられない → verification_failed（リクエストなし）
  //   3. DELETE 送信中に通信エラー → unknown（相手側で削除されたかもしれないため）
  it('distinguishes pre-submission cancellation, failed construction and post-submission loss', async () => {
    const fetcher = vi.fn<FetchLike>();
    const config = runtime();
    expect(
      await createDeleteRequestEngine(config, fetcher).forget({
        ...input(),
        signal: AbortSignal.abort(),
      }),
    ).toMatchObject({ status: 'not_deleted', reason: 'cancelled' });
    config.credential = 'bad\nheader';
    expect(
      await createDeleteRequestEngine(config, fetcher).forget(input()),
    ).toMatchObject({ status: 'not_deleted', reason: 'verification_failed' });
    expect(fetcher).not.toHaveBeenCalled();
    fetcher
      .mockResolvedValueOnce(Response.json(record()))
      .mockRejectedValueOnce(new Error('private failure'));
    expect(
      await createDeleteRequestEngine(runtime(), fetcher).forget(input()),
    ).toMatchObject({ status: 'unknown' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

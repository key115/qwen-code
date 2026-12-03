/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type Express } from 'express';
import supertest from 'supertest';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { acceptsGzip, gzipJsonResponses } from './gzip-response.js';

// 【補足】このファイルの役割: ./gzip-response.ts（qwen serve の JSON 応答を gzip 圧縮する Express
// ミドルウェア。./server.ts で app.use(gzipJsonResponses()) としてマウント）の単体テスト。
// 実際の Express アプリを組み立て、supertest で HTTP リクエストを送って応答ヘッダー・ボディを確認する。
// 「圧縮すべきもの（大きな JSON）は圧縮し、圧縮してはいけないもの（SSE、添付ファイル、HTML、
// 既に圧縮済み、HEAD、204/304）には手を出さない」境界を固定するのが目的。
// 注意: supertest（内部は superagent）は gzip 応答を自動で展開してから res.body に入れる
// （ブラウザの fetch と同じ挙動）。そのため res.body は常に元の JSON と比較できる。

/** A transcript-shaped payload comfortably past the 1 KiB threshold. （1 KiB の閾値を十分に超える、トランスクリプト形式のペイロード。） */
// 【補足】Web Shell のセッション読み込み応答に似せた、繰り返しの多い（よく圧縮できる）JSON を作る。
function largeJsonPayload(): Record<string, unknown> {
  const events = Array.from({ length: 120 }, (_, i) => ({
    id: i + 1,
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 'session-large',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `assistant message chunk ${i} with repeated transcript prose `.repeat(
            3,
          ),
        },
      },
    },
  }));
  return {
    sessionId: 'session-large',
    attached: true,
    state: { phase: 'idle' },
    compactedReplay: events,
  };
}

// 【補足】テスト用の Express アプリを作る。ミドルウェア（既定は gzipJsonResponses()）を先に登録し、
// 次に routes コールバックでテストごとのルートを追加する。本番と同じ「ミドルウェア → ルート」の順序。
function buildApp(
  routes: (app: Express) => void,
  middleware: express.RequestHandler = gzipJsonResponses(),
): Express {
  const app = express();
  app.use(middleware);
  routes(app);
  return app;
}

// 【補足】Accept-Encoding ヘッダーの解析関数 acceptsGzip のテスト。
// 大文字小文字無視、複数エンコーディングの列挙、品質値（q 値）を扱えるか、特に `gzip;q=0`
// （= gzip を明示的に拒否）を「受け付ける」と誤判定しないことを確認する。
describe('acceptsGzip', () => {
  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%j は JSON 形式、%s は文字列で表示。
  it.each([
    ['gzip', true],
    ['GZIP', true],
    ['deflate, gzip', true],
    ['gzip, deflate, br', true],
    ['gzip;q=0.5', true],
    ['gzip;q=1.0, br', true],
    ['br', false],
    ['deflate', false],
    ['', false],
    ['identity', false],
    ['gzip;q=0', false],
    ['gzip; q="0"', false],
    ['gzip;q=0.000, deflate', false],
    ['deflate, gzip; q=0', false],
  ])('Accept-Encoding %j -> %s', (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected);
  });

  // 【補足】ヘッダーが無い・配列など文字列以外の場合は安全側（圧縮しない）に倒す。
  it('returns false for missing or non-string headers', () => {
    expect(acceptsGzip(undefined)).toBe(false);
    expect(acceptsGzip(['gzip'])).toBe(false);
  });
});

// 【補足】ミドルウェア全体の挙動テスト。各 it は「どんな応答なら圧縮する / しないか」の 1 ケース。
describe('gzipJsonResponses middleware', () => {
  // 【補足】基本ケース: 大きな JSON + gzip 対応クライアント → 圧縮され、Vary: Accept-Encoding が付き
  // （キャッシュがエンコーディング別に応答を区別できるように）、サイズが半分未満になる。
  it('compresses large JSON responses for gzip-capable clients', async () => {
    const payload = largeJsonPayload();
    const identity = Buffer.byteLength(JSON.stringify(payload));
    const app = buildApp((a) => {
      a.get('/session/:id/load', (_req, res) => {
        res.status(200).json(payload);
      });
    });

    const res = await supertest(app)
      .get('/session/large/load')
      .set('Accept-Encoding', 'gzip, deflate, br');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(String(res.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );
    // Transcript-shaped JSON must shrink dramatically; this also pins the
    // compression win the PR claims. content-length carries the wire (gzip)
    // byte count — superagent transparently decompresses it before exposing
    // res.body, mirroring what browser fetch does for the Web Shell client.
    //
    // 日本語
    // トランスクリプト形式の JSON は大幅に縮むはず。これは PR が主張する圧縮効果も固定する。
    // content-length は通信上（gzip 後）のバイト数を表す。superagent は res.body を公開する前に
    // 透過的に展開する。これは Web Shell クライアントでブラウザの fetch が行うのと同じ動き。
    expect(res.headers['content-length']).toBeDefined();
    expect(Number(res.headers['content-length'])).toBeLessThan(identity / 2);
    expect(res.body).toEqual(payload);
  });

  // 【補足】gzip を提示しない（または q=0 で拒否した）クライアントには無圧縮（identity）で返す。
  it('sends identity responses when the client does not offer gzip', async () => {
    const payload = largeJsonPayload();
    const app = buildApp((a) => {
      a.get('/session/:id/load', (_req, res) => {
        res.json(payload);
      });
    });

    // `identity` (not "no header"): superagent always sends a default
    // `Accept-Encoding: gzip, deflate`, so "no header" cannot be expressed.
    // 「ヘッダーなし」ではなく `identity` を使う: superagent は常に既定で
    // `Accept-Encoding: gzip, deflate` を送るため、「ヘッダーなし」を表現できない。
    for (const encoding of ['identity', 'deflate', 'br', 'gzip;q=0']) {
      const res = await supertest(app)
        .get('/session/large/load')
        .set('Accept-Encoding', encoding);
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.body).toEqual(payload);
    }
  });

  // 【補足】1 KiB 未満の小さな JSON は圧縮しない（圧縮のオーバーヘッドの方が大きいため）。
  it('skips bodies below the threshold', async () => {
    const app = buildApp((a) => {
      a.get('/small', (_req, res) => {
        res.json({ ok: true, note: 'tiny body' });
      });
    });

    const res = await supertest(app)
      .get('/small')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body).toEqual({ ok: true, note: 'tiny body' });
  });

  // 【補足】圧縮しなかった小さな応答にも Vary は付ける。同じ URL でも大きさ次第で圧縮有無が変わり得るので、
  // 中間キャッシュが gzip 版を非対応クライアントに返す事故を防ぐため。
  it('still advertises Vary: Accept-Encoding on small JSON pass-throughs', async () => {
    const app = buildApp((a) => {
      a.get('/small', (_req, res) => {
        res.json({ ok: true });
      });
    });

    const res = await supertest(app)
      .get('/small')
      .set('Accept-Encoding', 'gzip');

    expect(String(res.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );
  });

  // 【補足】HEAD はボディを返さないので圧縮しない（Vary だけは付ける）。
  it('does not compress HEAD responses', async () => {
    const app = buildApp((a) => {
      a.head('/session/:id/load', (_req, res) => {
        res.json(largeJsonPayload());
      });
    });

    const res = await supertest(app)
      .head('/session/large/load')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(String(res.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );
  });

  // 【補足】ルート側が既に Content-Encoding を設定済みの応答を二重に圧縮しないこと。
  // .buffer(true).parse(...) は superagent の JSON 自動パースを止め、生のバイト列として受け取るための設定。
  it('does not double-encode responses that already carry Content-Encoding', async () => {
    const raw = Buffer.from(JSON.stringify({ pre: 'encoded' }));
    const app = buildApp((a) => {
      a.get('/pre-encoding', (_req, res) => {
        res.setHeader('Content-Encoding', 'gzip');
        res.send(gzipSync(raw));
      });
    });

    const res = await supertest(app)
      .get('/pre-encoding')
      .set('Accept-Encoding', 'gzip')
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    // Exactly the one pre-set value, no second encoding layered on top:
    // superagent transparently inflates one gzip layer, and the result must
    // be the original JSON — a double-encoded body would leave gzip bytes
    // that fail JSON.parse.
    //
    // 日本語
    // 事前に設定した値がちょうど 1 つだけで、その上にもう 1 層エンコードが重なっていないこと。
    // superagent は gzip を 1 層だけ透過的に展開するので、結果は元の JSON でなければならない。
    // 二重にエンコードされていると gzip のバイト列が残り、JSON.parse が失敗する。
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      pre: 'encoded',
    });
  });

  // 【補足】SSE（Server-Sent Events、text/event-stream）など res.write で逐次送る応答は対象外。
  // ミドルウェアは res.send だけを差し替えるので、ストリーミング応答はそのまま流れる。
  // SSE を圧縮するとバッファリングでイベントの即時配信が遅れるため、触らないことが重要。
  it('leaves SSE / res.write streaming responses untouched', async () => {
    const app = buildApp((a) => {
      a.get('/events', (_req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.flushHeaders?.();
        res.write(`data: ${JSON.stringify('event '.repeat(512))}\n\n`);
        res.end();
      });
    });

    const res = await supertest(app)
      .get('/events')
      .set('Accept-Encoding', 'gzip')
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString('utf8')).toContain('data: "event');
  });

  // 【補足】Content-Disposition: attachment のダウンロード（エクスポート）は JSON でも圧縮しない。
  it('leaves attachment downloads untouched', async () => {
    const body = JSON.stringify(largeJsonPayload());
    const app = buildApp((a) => {
      a.get('/export', (_req, res) => {
        res
          .status(200)
          .set('Content-Type', 'application/json')
          .set('Content-Disposition', 'attachment; filename="transcript.json"')
          .send(body);
      });
    });

    const res = await supertest(app)
      .get('/export')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(res.text)).toEqual(largeJsonPayload());
  });

  // 【補足】JSON 以外（HTML など）は対象外。このミドルウェアは JSON API 専用。
  it('leaves non-JSON (HTML) responses untouched', async () => {
    const app = buildApp((a) => {
      a.get('/html', (_req, res) => {
        res
          .status(200)
          .set('Content-Type', 'text/html; charset=utf-8')
          .send(`<html><body>${'x'.repeat(4096)}</body></html>`);
      });
    });

    const res = await supertest(app)
      .get('/html')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.text).toContain('<html>');
  });

  // 【補足】204 No Content / 304 Not Modified はボディを持たないステータスなので圧縮しない。
  it('leaves 204/304 responses untouched', async () => {
    const app = buildApp((a) => {
      a.get('/no-content', (_req, res) => {
        res.status(204).json({ never: 'sent' });
      });
      a.get('/not-modified', (_req, res) => {
        res.status(304).json({ never: 'sent' });
      });
    });

    for (const path of ['/no-content', '/not-modified']) {
      const res = await supertest(app).get(path).set('Accept-Encoding', 'gzip');
      expect([204, 304]).toContain(res.status);
      expect(res.headers['content-encoding']).toBeUndefined();
    }
  });

  // 【補足】ETag は無圧縮表現に対して付けられたもの。圧縮版に同じ ETag を付けると、
  // 条件付きリクエスト（If-None-Match）で別表現を同一とみなす誤りになるため、圧縮時は削除する。
  it('drops the identity ETag on the compressed path', async () => {
    const app = buildApp((a) => {
      a.get('/etagged', (_req, res) => {
        res.set('ETag', '"identity-tag"').json(largeJsonPayload());
      });
    });

    const identityRes = await supertest(app)
      .get('/etagged')
      .set('Accept-Encoding', 'identity');
    expect(identityRes.headers['etag']).toBe('"identity-tag"');

    const gzipRes = await supertest(app)
      .get('/etagged')
      .set('Accept-Encoding', 'gzip');
    expect(gzipRes.headers['content-encoding']).toBe('gzip');
    expect(gzipRes.headers['etag']).toBeUndefined();
  });

  // 【補足】res.json だけでなく、Content-Type が JSON の Buffer を res.send した場合も圧縮対象。
  it('compresses Buffer bodies sent via res.send with a JSON content type', async () => {
    const payload = largeJsonPayload();
    const app = buildApp((a) => {
      a.get('/buffered', (_req, res) => {
        res.set('Content-Type', 'application/json; charset=utf-8');
        res.send(Buffer.from(JSON.stringify(payload)));
      });
    });

    const res = await supertest(app)
      .get('/buffered')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.body).toEqual(payload);
  });

  // 【補足】圧縮しても小さくならないデータ（乱数）では、圧縮版の方が大きければ無圧縮で返すこと。
  // 乱数なので結果がどちらになるかは実行ごとに変わり得るため、if で両方の分岐を許容している。
  it('never sends a compressed representation larger than identity', async () => {
    // Random base64 carries ~6 bits of entropy per character: wrapped in JSON
    // it stays past the threshold while barely compressing, and the middleware
    // must prefer whichever representation is actually smaller.
    // ランダムな base64 は 1 文字あたり約 6 ビットのエントロピーを持つ。JSON に包んでも閾値を超えたまま
    // ほとんど圧縮されないので、ミドルウェアは実際に小さい方の表現を選ばなければならない。
    const blob = randomBytes(6144).toString('base64');
    const app = buildApp((a) => {
      a.get('/random', (_req, res) => {
        res.json({ blob });
      });
    });

    const identity = Buffer.byteLength(JSON.stringify({ blob }));
    const res = await supertest(app)
      .get('/random')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    if (res.headers['content-encoding'] === 'gzip') {
      expect(Number(res.headers['content-length'])).toBeLessThan(identity);
      expect(res.body).toEqual({ blob });
    } else {
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.body).toEqual({ blob });
    }
  });

  // 【補足】threshold オプションで圧縮の最小サイズを変更できること。
  it('honors a custom threshold option', async () => {
    // 240 bytes of highly repetitive text: below the 1 KiB default (skipped)
    // but above a custom threshold of 8, and compressible enough that the
    // gzip result beats identity so the compressed path is taken.
    // 繰り返しの多い 240 バイトのテキスト: 既定の 1 KiB 未満（既定なら圧縮されない）だが、
    // カスタム閾値 8 は超えており、gzip 結果が無圧縮より小さくなるほど圧縮が効くので圧縮経路に入る。
    const app = buildApp(
      (a) => {
        a.get('/tiniest', (_req, res) => {
          res.json({ blob: 'a'.repeat(232) });
        });
      },
      gzipJsonResponses({ threshold: 8 }),
    );

    // 【補足】変数名は defaultThresholdRes だが、実際は Accept-Encoding: identity で送っているので
    // 「gzip 非対応なら圧縮されない」ことの確認であり、既定閾値 1 KiB の挙動そのものは検証していない。
    const defaultThresholdRes = await supertest(app)
      .get('/tiniest')
      .set('Accept-Encoding', 'identity');
    expect(defaultThresholdRes.headers['content-encoding']).toBeUndefined();

    const res = await supertest(app)
      .get('/tiniest')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.body).toEqual({ blob: 'a'.repeat(232) });
  });

  // 【補足】エラーステータス（400 など）の JSON も圧縮対象で、展開後に正しく読めること。
  it('keeps error-status JSON bodies functional', async () => {
    const message = 'x'.repeat(2048);
    const app = buildApp((a) => {
      a.get('/fails', (_req, res) => {
        res.status(400).json({ error: message, code: 'bad_request' });
      });
    });

    const res = await supertest(app)
      .get('/fails')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(400);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.body).toEqual({ error: message, code: 'bad_request' });
  });
});

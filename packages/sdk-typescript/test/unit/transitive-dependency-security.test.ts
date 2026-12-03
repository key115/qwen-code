/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// SDK が依存する @modelcontextprotocol/sdk（MCP SDK）経由で入ってくる推移的依存
// （transitive dependency: 直接ではなく依存の依存として入るパッケージ）が、既知の脆弱性を
// 修正済みのバージョンに解決されているかを「挙動」で確認するセキュリティ回帰テスト。
// 対象: Express の qs（クエリ文字列）、AJV の fast-uri（URI 解析）、express-rate-limit の
// ip-address（IPv6 解析）、Hono / @hono/node-server の静的ファイル配信。
// バージョン番号ではなく攻撃入力に対する振る舞いを検証するので、lockfile の更新で
// 脆弱な版に戻った場合にここで検出できる。
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// 【補足】ESM では `require` が使えないため createRequire で作る。さらに
// 「MCP SDK から見た解決結果」を得るため、MCP SDK のファイル位置を基準にした require を作り、
// 同様に express / ajv / express-rate-limit の位置から辿って、実際に使われる版の qs / fast-uri /
// ip-address を読み込む（パッケージごとに node_modules の解決先が異なり得るため）。
const require = createRequire(import.meta.url);
const mcpRequire = createRequire(
  require.resolve('@modelcontextprotocol/sdk/server/mcp.js'),
);
const expressRequire = createRequire(mcpRequire.resolve('express'));
const ajvRequire = createRequire(mcpRequire.resolve('ajv'));
const limiterRequire = createRequire(mcpRequire.resolve('express-rate-limit'));
const qs = expressRequire('qs') as typeof import('qs');
const uri = ajvRequire('fast-uri') as typeof import('fast-uri');
const { Hono } = mcpRequire('hono') as typeof import('hono');
const { serveStatic: honoStatic } = mcpRequire(
  'hono/serve-static',
) as typeof import('hono/serve-static');
const nodeServerRequire = createRequire(
  mcpRequire.resolve('@hono/node-server'),
);
const { serveStatic: nodeStatic } = nodeServerRequire(
  '@hono/node-server/serve-static',
) as typeof import('@hono/node-server/serve-static');

// 【補足】arrayFormat: 'comma' で toString を上書きした悪意あるオブジェクトを渡しても、
// 例外やプロトタイプ汚染を起こさず安全な文字列にされることを確認する。
it.each([false, true])(
  'Express qs handles hostile comma-array coercion (encodeValuesOnly=%s)',
  (encodeValuesOnly) => {
    expect(
      qs.stringify(
        { a: [{ toString: 'x' }] },
        { arrayFormat: 'comma', encodeValuesOnly },
      ),
    ).toBe('a=%5Bobject%20Object%5D');
    expect(qs.stringify({ a: ['x', 'y'] }, { arrayFormat: 'comma' })).toBe(
      'a=x%2Cy',
    );
    expect(qs.parse('a%5B0%5D=x&a%5B1%5D=y')).toEqual({ a: ['x', 'y'] });
  },
);

// 【補足】空配列を値に持つキー名に `&apiKey=evil` や `#` が含まれていても、エンコードされて
// 別のクエリパラメータやフラグメントとして注入されない（パラメータインジェクション対策）ことを確認する。
it('Express qs encodes empty-array keys without injecting query parameters', () => {
  const query = qs.stringify(
    { q: 'hi', 'x&apiKey=evil&y': [], 'hash#': [] },
    { allowEmptyArrays: true },
  );
  expect(query).toBe('q=hi&x%26apiKey%3Devil%26y[]&hash%23[]');
  expect(qs.parse(query)).not.toHaveProperty('apiKey');
  expect(new URL(`https://example.test/?${query}`).hash).toBe('');
  expect(qs.stringify({ a: [] }, { allowEmptyArrays: true })).toBe('a[]');
});

// 【補足】fast-uri が、パーセントエンコードで隠した javascript: スキーム、@ を複数含む
// あいまいなユーザー情報部、タブ文字入りホスト名を不正として扱うこと、一方で相対参照の
// 正規化・解決は正しく動き、AJV の相対 $ref 解決（MCP ツールの JSON Schema 検証で使う）が
// 壊れていないことを確認する。
it('AJV fast-uri preserves relative references and rejects ambiguous URI components', () => {
  const encodedScheme = '%6Aavascript:alert(1)';
  expect(uri.parse(encodedScheme).error).toBeTruthy();
  expect(uri.normalize(encodedScheme)).toBe(encodedScheme);
  expect(uri.parse('http://a@b@evil.example/').error).toBeTruthy();
  expect(uri.parse('http://examp\tle.test/').error).toBeTruthy();
  expect(
    uri.serialize(
      { scheme: 'http', path: 'javascript:alert(1)' },
      { reference: 'suffix' },
    ),
  ).toBe('javascript%3Aalert(1)');
  expect(uri.normalize('../x')).toBe('../x');
  expect(uri.normalize('a/../b')).toBe('b');
  expect(uri.resolve('https://example.test/a/b', '../c')).toBe(
    'https://example.test/c',
  );
  const Ajv = mcpRequire('ajv') as typeof import('ajv').default;
  const ajv = new Ajv();
  ajv.addSchema({
    $id: 'https://example.test/schemas/common.json',
    definitions: { value: { type: 'integer' } },
  });
  const validate = ajv.compile({
    $id: 'https://example.test/schemas/nested/tool.json',
    type: 'object',
    properties: { value: { $ref: '../common.json#/definitions/value' } },
    required: ['value'],
  });
  expect(validate({ value: 1 })).toBe(true);
  expect(validate({ value: 'bad' })).toBe(false);
});

// 【補足】ip-address の ReDoS（正規表現の計算量爆発によるサービス停止）対策の確認。
// 20 万文字の不正なゾーン ID を別プロセス（node -e）で検証し、5 秒のタイムアウト内に
// false が返ることを確かめる。別プロセスにするのは、ハングしてもテストランナー自体が固まらないため。
it('rate-limit ip-address rejects a long malformed zone without stalling', () => {
  const addressModule = limiterRequire.resolve('ip-address');
  expect(() =>
    execFileSync(
      process.execPath,
      [
        '-e',
        `const assert = require('node:assert/strict');
         const { Address6 } = require(${JSON.stringify(addressModule)});
         assert.equal(Address6.isValid('%'.repeat(200_000) + '\\n'), false);
         assert.equal(new Address6('2001:db8::1').canonicalForm(),
           '2001:0db8:0000:0000:0000:0000:0000:0001');`,
      ],
      { timeout: 5_000, stdio: 'pipe' },
    ),
  ).not.toThrow();
});

// 【補足】静的ファイル配信で、/static/admin/* に認証（ここでは常に 401）を掛けたとき、
// 二重エンコード（%%36%31 → %61 → 'a'）で 'admin' を隠したパスが認証をすり抜けて
// secret.txt を返さない（404 になる）ことを確認する（パストラバーサル/認証バイパス対策）。
// 正当なエンコード（空白 %20、UTF-8 の漢字）は 200 で配信され、allowPercentInPath 有効時は
// ファイル名中の % も扱えることも確認する。Hono 本体と node-server の 2 実装 × 2 設定で実行する。
it.each([
  ['hono', false],
  ['hono', true],
  ['node-server', false],
  ['node-server', true],
] as const)(
  '%s static serving keeps encoded paths behind prefix authentication (allowPercentInPath=%s)',
  async (adapter, allowPercentInPath) => {
    const root = await mkdtemp(join(tmpdir(), 'qwen-static-security-'));
    try {
      await mkdir(join(root, 'static/admin'), { recursive: true });
      await writeFile(join(root, 'static/admin/secret.txt'), 'secret');
      await writeFile(join(root, 'static/hello world.txt'), 'public');
      await writeFile(join(root, 'static/炎.txt'), 'unicode');
      await writeFile(join(root, 'static/100%.txt'), 'percent');
      const files: Record<string, string> = {
        'static/admin/secret.txt': 'secret',
        'static/hello world.txt': 'public',
        'static/炎.txt': 'unicode',
        'static/100%.txt': 'percent',
      };
      const app = new Hono();
      app.use('/static/admin/*', (c) => c.text('Unauthorized', 401));
      app.use(
        '/static/*',
        adapter === 'hono'
          ? honoStatic({
              getContent: async (path) => files[path] ?? null,
              allowPercentInPath,
            })
          : nodeStatic({ root, allowPercentInPath }),
      );
      expect((await app.request('/static/admin/secret.txt')).status).toBe(401);
      const attack = await app.request('/static/%%36%31dmin/secret.txt');
      expect(attack.status).toBe(404);
      expect(await attack.text()).not.toContain('secret');
      for (const [path, body] of [
        ['/static/hello%20world.txt', 'public'],
        ['/static/%E7%82%8E.txt', 'unicode'],
      ]) {
        const response = await app.request(path);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(body);
      }
      if (allowPercentInPath) {
        const percent = await app.request('/static/100%25.txt');
        expect(percent.status).toBe(200);
        expect(await percent.text()).toBe('percent');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

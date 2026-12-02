/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 互換性（後方互換）のテスト。managed-tool-result/1（ツール結果キャプチャ
// プロトコル）を知らない古いワーカー構成（boot v1 / boot v2 の基本ルート集合）が、Tool v3 のルートを
// ハンドラー到達前のゲート（managed-runtime-attestation-contract.ts の ownedManagedRuntimeRouteGate()）で
// すべて拒否することを確認する。また、v2 と v3 のリクエストボディが JSON Schema 上で互いに
// 受理されない（取り違えが起きない）ことも Ajv で検証する。
// v3 の契約ファイルは packages/core/src/managed-runtime/contracts/ にあり、ここではパスで読み込む。

import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Ajv exposes draft 2020-12 through this documented entry point.
// Ajv は JSON Schema draft 2020-12 をこの文書化されたエントリーポイントから公開している。
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OWNED_MANAGED_RUNTIME_ROUTES,
  ownedManagedRuntimeRouteGate,
} from './managed-runtime-attestation-contract.js';
import { MANAGED_CONTEXT_WORKER_ROUTES } from './managed-context-worker.js';
import { MANAGED_RUNTIME_PROVIDER_ROUTE } from './managed-runtime-provider-protocol.js';

// A worker that predates managed-tool-result/1 must refuse every Tool v3
// route before a handler runs, so an old peer never executes a call that
// asked for capture. The v3 contract lives in core, next to the module that
// replays it; this test reads its fixtures by path.
//
// 日本語
// managed-tool-result/1 より前のワーカーは、ハンドラーが動く前に Tool v3 のすべてのルートを
// 拒否しなければならない。そうすれば、古い相手がキャプチャを要求した呼び出しを実行してしまうことはない。
// v3 の契約は core 側の、それを再生するモジュールの隣に置かれており、このテストはそのフィクスチャを
// パス指定で読み込む。

interface Route {
  readonly key: string;
  readonly method: string;
  readonly path: string;
}

/** The route set that the worker's gate admits under each boot version. （各 boot バージョンでワーカーのゲートが許可するルート集合） */
const GATES = [
  {
    boot: 'boot v1',
    routes: [...OWNED_MANAGED_RUNTIME_ROUTES, MANAGED_RUNTIME_PROVIDER_ROUTE],
  },
  { boot: 'boot v2', routes: MANAGED_CONTEXT_WORKER_ROUTES },
] as const;

// 【補足】契約ファイル群（v3 のフィクスチャ/スキーマ、v2 のフィクスチャ/スキーマ）を読み込み、
// 両スキーマを Ajv（JSON Schema バリデーター）に登録する。strict: true は曖昧なスキーマ記述をエラーにする。
const here = path.dirname(fileURLToPath(import.meta.url));
const readJson = (file: string) =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
const v3Directory = path.resolve(
  here,
  '../../../core/src/managed-runtime/contracts',
);
const v3Fixtures = readJson(
  path.join(v3Directory, 'managed-tool-result-v1.fixtures.json'),
) as {
  readonly routes: readonly Route[];
  readonly requests: Record<string, Record<string, unknown>>;
};
const v3Schema = readJson(
  path.join(v3Directory, 'managed-tool-result-v1.schema.json'),
);
const v2Fixtures = readJson(
  path.join(here, 'contracts/managed-runtime-tool-v2.fixtures.json'),
) as {
  readonly identity: { token: string; leaseId: string; epoch: number };
  readonly suites: ReadonlyArray<{
    readonly route: string;
    readonly canonicalRequest: { readonly body: Record<string, unknown> };
  }>;
};
const v2Schema = readJson(
  path.join(here, 'contracts/managed-runtime-tool-v2.schema.json'),
);
const ajv = new Ajv2020({ strict: true });
ajv.addSchema(v2Schema);
ajv.addSchema(v3Schema);

// 【補足】スキーマの $id と $defs 内の定義名から検証関数を取り出し、value が受理されるかを返す。
function accepts(schema: object, definition: string, value: unknown) {
  const validate = ajv.getSchema(
    `${(schema as { $id: string }).$id}#/$defs/${definition}`,
  );
  if (!validate) throw new Error(`No ${definition} definition.`);
  return validate(value) as boolean;
}

// 【補足】テストで起動した HTTP サーバー。afterEach ですべて close() する。
const servers = new Set<Server>();

afterEach(async () => {
  await Promise.all(
    [...servers].map(
      (server) =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
  servers.clear();
});

describe('Tool v3 admission on a worker without managed-tool-result/1', () => {
  // 【補足】静的な確認: 各 boot のルート宣言に v3 の 4 ルートのパスが 1 つも含まれないこと。
  // `$boot` は it.each にオブジェクトを渡したときに、そのプロパティ値をテスト名に埋め込む書式。
  it.each(GATES)('declares no v3 tool route under $boot', ({ routes }) => {
    const declared = routes.map((route) => route.path);

    expect(v3Fixtures.routes).toHaveLength(4);
    for (const route of v3Fixtures.routes) {
      expect(declared).not.toContain(route.path);
    }
  });

  // 【補足】動的な確認: すべてのリクエストを受け付けて reached に記録する「何でも実行する」ハンドラーを
  // ゲートの後ろに置き、正しい認証ヘッダー付きで v3 ルートを叩いても空ボディの 404 で拒否され、
  // ハンドラーに一度も到達しないことを検証。最後に対照実験として、宣言済みの v2 execute ルートは
  // ハンドラーに届くことを確認する（ゲートが全部塞いでいるだけ、という誤検知を防ぐ）。
  it.each(GATES)(
    'refuses every v3 tool route before any handler runs under $boot',
    async ({ routes }) => {
      const reached: string[] = [];
      const app = express();
      // Handlers that would execute stand behind the gate, as in the worker.
      // 実際のワーカーと同様に、実行してしまうハンドラーはゲートの後ろに置く。
      app.use((req, res) => {
        reached.push(req.path);
        res.status(200).json({ executed: true });
      });
      const server = createServer(ownedManagedRuntimeRouteGate(app, routes));
      servers.add(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected a TCP test server address.');
      }
      const { token, leaseId, epoch } = v2Fixtures.identity;

      for (const route of v3Fixtures.routes) {
        const response = await fetch(
          `http://127.0.0.1:${address.port}${route.path}`,
          {
            method: route.method,
            headers: {
              authorization: `Bearer ${token}`,
              'cache-control': 'no-store',
              'content-type': 'application/json',
              'x-qwen-managed-lease-id': leaseId,
              'x-qwen-managed-lease-epoch': String(epoch),
            },
            body: JSON.stringify(v3Fixtures.requests[route.key]),
          },
        );

        expect(response.status).toBe(404);
        expect(await response.text()).toBe('');
      }
      expect(reached).toEqual([]);

      // The same server still reaches the handler for its v2 execute route.
      // 同じサーバーでも、v2 の execute ルートならハンドラーに到達する。
      const declared = routes.find((route) => route.key === 'execute');
      if (!declared) throw new Error('Expected a declared execute route.');
      const control = await fetch(
        `http://127.0.0.1:${address.port}${declared.path}`,
        { method: declared.method },
      );
      expect(control.status).toBe(200);
      expect(reached).toEqual([declared.path]);
    },
  );

  // 【補足】スキーマの相互排他性: v3 のボディは v2 スキーマで不合格、v2 のボディは v3 スキーマで不合格、
  // かつ各ボディは自分のスキーマでは合格することを、全ルートについて確認する。
  it('keeps v2 and v3 bodies apart in both directions', () => {
    for (const suite of v2Fixtures.suites) {
      const v3Body = v3Fixtures.requests[suite.route];

      expect(accepts(v2Schema, `${suite.route}RequestBody`, v3Body)).toBe(
        false,
      );
      expect(
        accepts(v3Schema, `${suite.route}Request`, suite.canonicalRequest.body),
      ).toBe(false);
      expect(
        accepts(
          v2Schema,
          `${suite.route}RequestBody`,
          suite.canonicalRequest.body,
        ),
      ).toBe(true);
      expect(accepts(v3Schema, `${suite.route}Request`, v3Body)).toBe(true);
    }
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-attestation-contract.ts が定義する
// Managed Runtime ワーカーの HTTP 契約（attest ルートとツール系 4 ルート）が、
// contracts/ ディレクトリにある共有 JSON（*.fixtures.json と *.schema.json）と一致することを検証する契約テスト。
// 共有 JSON はホスト側（制御プレーン、別言語の実装）も読むため、ここが通れば
// 「両者が同じ契約を話している」ことが保証される。
// 構成:
// 1. 'Managed Runtime attestation contract': attest ルートのフィクスチャを、本物の HTTP サーバー
//    （express + ownedManagedRuntimeRouteGate）に実際に fetch して、ステータス・ヘッダー・本文を照合する
// 2. 'Managed Runtime tool contract': ツール系ルートのフィクスチャ/スキーマ自体の健全性
//    （わざと壊したフィクスチャをスキーマが確実に拒否するか）と、ゲートが宣言済みルートだけを通すかを検証する
// JSON Schema の検証には Ajv（JSON Schema バリデーター）を使う。

import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 【補足】次のコメント 2 行の訳: Ajv は JSON Schema draft 2020-12 対応版をこの文書化された
// エントリーポイント（ajv/dist/2020.js）から公開している（そのため内部モジュール import の lint を抑止している）。
// Ajv exposes draft 2020-12 through this documented entry point.
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import express from 'express';
import type { Application } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
  OWNED_MANAGED_RUNTIME_ROUTES,
  ownedManagedRuntimeRouteGate,
  registerManagedRuntimeAttestationRoute,
  type ManagedRuntimeAttestationIdentity,
} from './managed-runtime-attestation-contract.js';

// 【補足】フィクスチャ JSON の型定義。各ケースは「正常リクエスト（success ケース）からの差分」で
// 表現される: omitHeader=ヘッダーを削除、replaceHeader/replaceBody=値を置換、paddingBytes=本文を水増し、
// rawBody=本文を生文字列で丸ごと置換、pathSuffix/pathOverride/method=パスやメソッドを変更。
// 実際のリクエストへの展開は下の materializeRequest() が行う。
interface FixtureRequest {
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly omitHeader?: string;
  readonly replaceHeader?: { readonly name: string; readonly value: string };
  readonly replaceBody?: { readonly name: string; readonly value: unknown };
  readonly paddingBytes?: number;
  readonly rawBody?: string;
  readonly pathSuffix?: string;
  readonly pathOverride?: string;
  readonly method?: string;
}

// 【補足】1 ケース分: 期待するステータス、分類（classification。下の classify() と対応）、
// エラーコード、正常時の応答本文。
interface FixtureCase {
  readonly id: string;
  readonly request: FixtureRequest;
  readonly expected: {
    readonly status: number;
    readonly classification: string;
    readonly code?: string;
    readonly body?: Readonly<Record<string, unknown>>;
  };
}

interface FixtureSuite {
  readonly contractVersion: number;
  readonly route: {
    readonly key: string;
    readonly method: string;
    readonly path: string;
    readonly protocolVersion: number;
    readonly requestBodyLimitBytes: number;
    readonly responseBodyLimitBytes: number;
    readonly cacheControl: string;
  };
  readonly identity: ManagedRuntimeAttestationIdentity;
  readonly cases: readonly FixtureCase[];
}

// 【補足】fileURLToPath(import.meta.url) で「このテストファイル自身のパス」を得て（ESM には __dirname が無いため）、
// 隣の contracts/ ディレクトリから attest 用のフィクスチャとスキーマを読み込む。
const contractDirectory = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'contracts',
);
const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(
      contractDirectory,
      'managed-runtime-attestation-v2.fixtures.json',
    ),
    'utf8',
  ),
) as FixtureSuite;
const schema = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-runtime-attestation-v2.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

// 【補足】ツール系契約（execute/status/cancel/acknowledge の 4 ルート）のフィクスチャ型。
// routes がルート定義、suites がルートごとの正準リクエストとテストケース群。
interface ToolFixtureRoute {
  readonly key: 'execute' | 'status' | 'cancel' | 'acknowledge';
  readonly method: string;
  readonly path: string;
  readonly protocolVersion: number;
  readonly requestBodyLimitBytes: number;
  readonly responseBodyLimitBytes: number;
  readonly cacheControl: string;
}

interface ToolFixtureSuite {
  readonly contractVersion: number;
  readonly routes: readonly ToolFixtureRoute[];
  readonly identity: {
    readonly token: string;
    readonly leaseId: string;
    readonly epoch: number;
  };
  readonly suites: ReadonlyArray<{
    readonly route: 'execute' | 'status' | 'cancel' | 'acknowledge';
    readonly canonicalRequest: {
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Readonly<Record<string, unknown>>;
    };
    readonly cases: readonly FixtureCase[];
  }>;
}

// 【補足】上の型は readonly なので書き換えられない。「わざとフィクスチャを壊してスキーマが拒否するか」
// を試すテストで、structuredClone したコピーを書き換えるための可変版の型。
interface MutableToolFixtureSuite {
  routes: Array<{
    requestBodyLimitBytes: number;
    responseBodyLimitBytes: number;
  }>;
  suites: Array<{
    route: 'execute' | 'status' | 'cancel' | 'acknowledge';
    canonicalRequest: {
      headers: Record<string, string>;
      body: Record<string, unknown>;
    };
    cases: Array<{
      id: string;
      request?: {
        headers?: Record<string, string>;
        body?: Record<string, unknown>;
      };
      expected: {
        classification: string;
        code?: string;
        body?: Record<string, unknown>;
      };
    }>;
  }>;
}

const toolFixtures = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-runtime-tool-v2.fixtures.json'),
    'utf8',
  ),
) as ToolFixtureSuite;
const toolSchema = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-runtime-tool-v2.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

// 【補足】id が 'success' のケースを「正準リクエスト」として取り出す。他のケースはこれを基に差分を当てる。
// 無ければフィクスチャ自体が壊れているので、テスト定義の時点で例外にする。
const success = fixtures.cases.find((fixture) => fixture.id === 'success');
if (
  !success?.request.headers ||
  !success.request.body ||
  !success.expected.body
) {
  throw new Error('The success fixture must define the canonical request.');
}
const successHeaders = success.request.headers;
const successBody = success.request.body;
const successResponseBody = success.expected.body;

// 【補足】テスト中に起動した HTTP サーバーを記録し、各テスト後（afterEach）にすべて close する。
// 閉じ忘れるとポートやハンドルが残り、テストプロセスが終了しなくなる。
const openServers = new Set<ReturnType<typeof createServer>>();

afterEach(async () => {
  await Promise.all(
    [...openServers].map(
      (server) =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
  openServers.clear();
});

// 【補足】本番と同じ構成のテスト用サーバーを起動し、origin（http://127.0.0.1:ポート）を返す。
// 1. express アプリに attest ルートを登録（identity は既定でフィクスチャのもの）
// 2. configureApp で事前にアプリ設定を変えられる（例: JSON の整形スペース）
// 3. ownedManagedRuntimeRouteGate で包み、宣言済みルート以外は express に届く前に 404 にする
// 4. ポート 0 で listen して OS に空きポートを割り当てさせる
async function startServer(
  options: {
    readonly identity?: ManagedRuntimeAttestationIdentity;
    readonly configureApp?: (app: Application) => void;
  } = {},
): Promise<string> {
  const app = express();
  options.configureApp?.(app);
  registerManagedRuntimeAttestationRoute(
    app,
    options.identity ?? fixtures.identity,
  );
  const server = createServer(ownedManagedRuntimeRouteGate(app));
  openServers.add(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP test server address.');
  }
  return `http://127.0.0.1:${address.port}`;
}

// 【補足】フィクスチャの差分指定を、正準リクエスト（success）に適用して実際に送るリクエストに展開する。
function materializeRequest(fixture: FixtureCase): {
  headers: Record<string, string>;
  body: string;
  pathSuffix: string;
  path: string;
  method: string;
} {
  const headers = { ...successHeaders };
  const body: Record<string, unknown> = { ...successBody };
  if (fixture.request.omitHeader) delete headers[fixture.request.omitHeader];
  if (fixture.request.replaceHeader) {
    headers[fixture.request.replaceHeader.name] =
      fixture.request.replaceHeader.value;
  }
  if (fixture.request.replaceBody) {
    body[fixture.request.replaceBody.name] = fixture.request.replaceBody.value;
  }
  if (fixture.request.paddingBytes) {
    body['padding'] = 'x'.repeat(fixture.request.paddingBytes);
  }
  return {
    headers,
    body: fixture.request.rawBody ?? JSON.stringify(body),
    pathSuffix: fixture.request.pathSuffix ?? '',
    path: fixture.request.pathOverride ?? fixtures.route.path,
    method: fixture.request.method ?? fixtures.route.method,
  };
}

// 【補足】HTTP ステータスを、ホスト側が判断に使う大分類に変換する:
// ok=成功、credentials=認証/認可の失敗、protocol=要求の形式やサイズの不備、
// identity=身元（リース/エポック等）の不一致、incompatible=ルートが無い/メソッド違い（バージョン非互換）。
// 想定外のステータスは例外にして、分類漏れを見逃さない。
function classify(status: number): string {
  if (status === 200) return 'ok';
  if (status === 401 || status === 403) return 'credentials';
  if (status === 400 || status === 413) return 'protocol';
  if (status === 409) return 'identity';
  if (status === 404 || status === 405) return 'incompatible';
  throw new Error(`Fixture returned unclassified status ${status}.`);
}

describe('Managed Runtime attestation contract', () => {
  // 【補足】フィクスチャ JSON 自体が共有スキーマに適合することを検証する（strict モードの Ajv）。
  // フィクスチャが壊れていると、以降のテストが誤った前提で通ってしまうため最初に確認する。
  it('validates the shared fixtures against the shared schema', () => {
    const validate = new Ajv2020({ strict: true }).compile(schema);

    expect(validate(fixtures)).toBe(true);
    expect(validate.errors).toBeNull();
  });

  // 【補足】コード側のルート一覧（OWNED_MANAGED_RUNTIME_ROUTES）が、フィクスチャの attest ルート +
  // ツール系ルートと完全一致し、かつ凍結（Object.freeze）されて実行時に書き換えられないことを検証する。
  it('uses one manifest for declared route contracts', () => {
    expect(OWNED_MANAGED_RUNTIME_ROUTES).toEqual([
      fixtures.route,
      ...toolFixtures.routes,
    ]);
    expect(Object.isFrozen(OWNED_MANAGED_RUNTIME_ROUTES)).toBe(true);
    expect(Object.isFrozen(OWNED_MANAGED_RUNTIME_ROUTES[0])).toBe(true);
    expect(MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES).toBe(16 * 1024);
  });

  // 【補足】フィクスチャの全ケースを、本物の HTTP サーバーに実際に送って検証する（契約テストの本体）。
  // 確認項目: ステータスと分類、Cache-Control ヘッダー（キャッシュ禁止）、
  // エラー時は JSON の code、成功時は応答本文がサイズ上限以内で期待値と一致すること。
  // response.clone() は本文を 2 回読むために複製している（Response の本文は 1 回しか読めない）。
  it.each(fixtures.cases)(
    '$id conforms through a real raw HTTP gate',
    async (fixture) => {
      const origin = await startServer();
      const request = materializeRequest(fixture);
      const response = await fetch(
        `${origin}${request.path}${request.pathSuffix}`,
        {
          method: request.method,
          headers: request.headers,
          body: request.method === 'GET' ? undefined : request.body,
        },
      );

      expect(response.status).toBe(fixture.expected.status);
      expect(classify(response.status)).toBe(fixture.expected.classification);
      expect(response.headers.get('cache-control')).toBe(
        fixtures.route.cacheControl,
      );
      if (fixture.expected.code) {
        expect(response.headers.get('content-type')).toMatch(
          /^application\/json/u,
        );
        expect(await response.clone().json()).toMatchObject({
          code: fixture.expected.code,
        });
      }
      if (fixture.expected.body) {
        const text = await response.text();
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(
          fixtures.route.responseBodyLimitBytes,
        );
        expect(JSON.parse(text)).toEqual(fixture.expected.body);
      }
    },
  );

  // 【補足】認証ヘッダーなし + 壊れた JSON を送ると、400（JSON 解析エラー）ではなく 401 が返ることを検証する。
  // 認証より先に本文を解析すると、未認証の相手にパーサーの挙動やエラー内容を晒してしまうため。
  it('authenticates before parsing the JSON body', async () => {
    const origin = await startServer();
    const headers = { ...successHeaders };
    delete headers['authorization'];

    const response = await fetch(`${origin}${fixtures.route.path}`, {
      method: fixtures.route.method,
      headers,
      body: '{not-json',
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      code: 'managed_runtime_unauthorized',
    });
  });

  // 【補足】応答が 16 KiB の上限を超えるような identity（巨大な workspaceCwd）は、
  // リクエストを受ける前のルート登録時点で例外にすることを検証する（早期に設定ミスを検出する）。
  it('rejects an identity whose response exceeds the manifest limit', () => {
    const app = express();

    expect(() =>
      registerManagedRuntimeAttestationRoute(app, {
        ...fixtures.identity,
        workspaceCwd: `/${'x'.repeat(
          MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
        )}`,
      }),
    ).toThrow('Managed Runtime attestation response exceeds 16 KiB.');
  });

  // 【補足】登録時にサイズ検査したバイト列と、実際に送信するバイト列が同一であることを検証する。
  // 手順:
  // 1. workspaceCwd の長さを調整し、コンパクトな JSON がちょうど「上限 - 32 バイト」になるようにする
  // 2. express の 'json spaces' を 10 にして、res.json() を使うと整形で上限を超えてしまう状況を作る
  // 3. それでも応答は上限以内で、事前計算したコンパクト JSON と完全一致することを確認する
  // → 送信時に res.json() で再シリアライズせず、検査済みの文字列をそのまま送っていることの確認。
  it('sends the exact response bytes that passed the manifest limit', async () => {
    const emptyPathResponse = JSON.stringify({
      ...successResponseBody,
      workspaceCwd: '',
    });
    const workspaceCwd = `/${'x'.repeat(
      MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES -
        Buffer.byteLength(emptyPathResponse) -
        33,
    )}`;
    const expectedResponse = JSON.stringify({
      ...successResponseBody,
      workspaceCwd,
    });
    expect(Buffer.byteLength(expectedResponse)).toBe(
      MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES - 32,
    );
    const origin = await startServer({
      identity: { ...fixtures.identity, workspaceCwd },
      configureApp: (app) => app.set('json spaces', 10),
    });

    const response = await fetch(`${origin}${fixtures.route.path}`, {
      method: fixtures.route.method,
      headers: successHeaders,
      body: JSON.stringify({ ...successBody, workspaceCwd }),
    });
    const responseText = await response.text();

    expect(response.status).toBe(200);
    expect(Buffer.byteLength(responseText)).toBeLessThanOrEqual(
      MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    );
    expect(responseText).toBe(expectedResponse);
  });

  // 【補足】登録後に呼び出し元が identity オブジェクトを書き換えても、応答は登録時の値のままであることを検証する。
  // 登録時に防御的コピー（スナップショット）を取っているため、後からの改変で身元を偽れない。
  it('uses one defensive identity snapshot after registration', async () => {
    const mutableIdentity = { ...fixtures.identity };
    const origin = await startServer({ identity: mutableIdentity });
    mutableIdentity.workspaceId = 'workspace-mutated-after-registration';

    const response = await fetch(`${origin}${fixtures.route.path}`, {
      method: fixtures.route.method,
      headers: successHeaders,
      body: JSON.stringify(successBody),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(successResponseBody);
  });

  // 【補足】不正な identity（空トークン、0 や小数のエポック、大文字の digest、未知の隔離クラス）は
  // ルート登録時に拒否されることを検証する。
  it.each([
    ['empty token', { token: '' }],
    ['zero epoch', { epoch: 0 }],
    ['fractional epoch', { epoch: 1.5 }],
    ['uppercase digest', { capabilityDigest: `sha256:${'A'.repeat(64)}` }],
    ['unknown isolation class', { isolationClass: 'tenant' }],
  ])('rejects an invalid identity at registration: %s', (_label, patch) => {
    expect(() =>
      registerManagedRuntimeAttestationRoute(express(), {
        ...fixtures.identity,
        ...(patch as Partial<ManagedRuntimeAttestationIdentity>),
      }),
    ).toThrow('Managed Runtime attestation identity is invalid.');
  });

  // 【補足】スキーマ上、要求/応答本文とルート定義が「閉じている」（未定義のプロパティを許さない）ことを検証する。
  // unevaluatedProperties/additionalProperties: false が外れると、知らないフィールドが黙って通るようになる。
  it('keeps request and response objects closed in the shared schema', () => {
    const definitions = schema['$defs'] as Record<
      string,
      Record<string, unknown>
    >;
    expect(definitions['requestBody']?.['unevaluatedProperties']).toBe(false);
    expect(definitions['responseBody']?.['unevaluatedProperties']).toBe(false);
    expect(definitions['route']?.['additionalProperties']).toBe(false);
  });
});

describe('Managed Runtime tool contract', () => {
  // 【補足】ツール系フィクスチャが共有スキーマに適合することを検証する。
  it('validates the shared tool fixtures against the shared schema', () => {
    const validate = new Ajv2020({ strict: true }).compile(toolSchema);

    expect(validate(toolFixtures)).toBe(true);
    expect(validate.errors).toBeNull();
  });

  // 【補足】スキーマの「強さ」を確かめるミューテーションテスト。正しいフィクスチャを複製し、
  // 1 箇所だけ壊して（ルートの重複、コードの綴り間違い、未宣言ヘッダー、ルートごとに禁止された
  // フィールドの混入、必須フィールドの欠落など）、スキーマが必ず拒否することを確認する。
  // スキーマが緩いとフィクスチャの誤りを検出できず、契約テスト全体の信頼性が落ちるため。
  // suites のインデックスは 0=execute, 1=status, 2=cancel, 3=acknowledge。
  it.each([
    [
      'a route suite is duplicated',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[2] = structuredClone(clone.suites[0]);
      },
    ],
    [
      'an error code is misspelled',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[0].cases[1].expected.code = 'managed_runtime_unauthorised';
      },
    ],
    [
      'canonical headers contain an undeclared header',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[0].canonicalRequest.headers['x-trace-id'] = 'trace-01';
      },
    ],
    [
      'case headers contain an undeclared header',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[0].cases[0].request = {
          headers: {
            ...clone.suites[0].canonicalRequest.headers,
            'x-trace-id': 'trace-01',
          },
        };
      },
    ],
    [
      'case headers have an invalid authorization value',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[0].cases[0].request = {
          headers: {
            ...clone.suites[0].canonicalRequest.headers,
            authorization: 'fixture-token',
          },
        };
      },
    ],
    [
      'status forbids a negative afterSequence',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[1].canonicalRequest.body['afterSequence'] = -1;
      },
    ],
    [
      'execute requires toolName',
      (clone: MutableToolFixtureSuite) => {
        delete clone.suites[0].canonicalRequest.body['toolName'];
      },
    ],
    [
      'execute requires input',
      (clone: MutableToolFixtureSuite) => {
        delete clone.suites[0].canonicalRequest.body['input'];
      },
    ],
    [
      'execute forbids afterSequence',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[0].canonicalRequest.body['afterSequence'] = 0;
      },
    ],
    [
      'status forbids toolName',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[1].canonicalRequest.body['toolName'] = 'read_file';
      },
    ],
    [
      'cancel forbids afterSequence',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[2].canonicalRequest.body['afterSequence'] = 0;
      },
    ],
    [
      'acknowledge forbids afterSequence',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[3].canonicalRequest.body['afterSequence'] = 0;
      },
    ],
    [
      'acknowledge forbids toolName',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[3].canonicalRequest.body['toolName'] = 'read_file';
      },
    ],
    [
      'execute case body overrides stay route-specific',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[0].cases[0].request = {
          body: {
            protocolVersion: 2,
            reference: clone.suites[0].canonicalRequest.body['reference'],
            afterSequence: 0,
          },
        };
      },
    ],
    [
      'non-settled responses forbid result',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[1].cases[1].expected.body!['result'] = {
          executionStatus: 'success',
          responseParts: [],
        };
      },
    ],
    [
      'ok cases require a response body',
      (clone: MutableToolFixtureSuite) => {
        delete clone.suites[0].cases[0].expected.body;
      },
    ],
    [
      'execute responses forbid lastSequence',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[0].cases[0].expected.body!['lastSequence'] = 1;
      },
    ],
    [
      'cancel responses forbid lastSequence',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[2].cases[0].expected.body!['lastSequence'] = 1;
      },
    ],
    [
      'acknowledge responses forbid lastSequence',
      (clone: MutableToolFixtureSuite) => {
        clone.suites[3].cases[0].expected.body!['lastSequence'] = 1;
      },
    ],
  ])('rejects fixtures when %s', (_label, mutate) => {
    const validate = new Ajv2020({ strict: true }).compile(toolSchema);
    const invalidFixtures = structuredClone(
      toolFixtures,
    ) as unknown as MutableToolFixtureSuite;
    mutate(invalidFixtures);

    expect(validate(invalidFixtures)).toBe(false);
  });

  // 【補足】各ルートの要求/応答サイズ上限がスキーマで固定値に縛られていることを検証する。
  // 上限を 1 バイト増やしただけでもスキーマ違反になる（上限の無断変更を防ぐ）。
  it.each([0, 1, 2, 3])('pins envelope limits for route %i', (routeIndex) => {
    const validate = new Ajv2020({ strict: true }).compile(toolSchema);
    for (const field of [
      'requestBodyLimitBytes',
      'responseBodyLimitBytes',
    ] as const) {
      const invalidFixtures = structuredClone(
        toolFixtures,
      ) as unknown as MutableToolFixtureSuite;
      invalidFixtures.routes[routeIndex][field]++;

      expect(validate(invalidFixtures)).toBe(false);
    }
  });

  // 【補足】state が 'settled'（ツール実行が確定した）応答から result を消すと、どのケースでも
  // スキーマ違反になることを検証する。確定したのに結果が無い応答を契約上許さないため。
  // expect の第 2 引数は失敗時に表示するメッセージ（どのケースで失敗したか分かるようにする）。
  it('requires results for every settled response', () => {
    const validate = new Ajv2020({ strict: true }).compile(toolSchema);
    for (const [suiteIndex, suite] of toolFixtures.suites.entries()) {
      for (const [caseIndex, fixture] of suite.cases.entries()) {
        if (fixture.expected.body?.['state'] !== 'settled') continue;
        const invalidFixtures = structuredClone(
          toolFixtures,
        ) as unknown as MutableToolFixtureSuite;
        delete invalidFixtures.suites[suiteIndex].cases[caseIndex].expected
          .body!['result'];

        expect(validate(invalidFixtures), `${suite.route}/${fixture.id}`).toBe(
          false,
        );
      }
    }
  });

  // 【補足】ツール結果の error が不正な形（message 欠落、余分なフィールド、オブジェクトでなく文字列）なら
  // スキーマが拒否することを検証する。
  it.each([
    ['missing message', { type: 'runtime' }],
    ['unexpected field', { message: 'tool failed', errorCode: 'runtime' }],
    ['string error', 'tool failed'],
  ])('rejects a malformed result error: %s', (_label, error) => {
    const validate = new Ajv2020({ strict: true }).compile(toolSchema);
    const invalidFixtures = structuredClone(
      toolFixtures,
    ) as unknown as MutableToolFixtureSuite;
    const fixture = invalidFixtures.suites[1].cases.find(
      (entry) => entry.id === 'settled-with-error',
    )!;
    const result = fixture.expected.body!['result'] as Record<string, unknown>;
    result['error'] = error;

    expect(validate(invalidFixtures)).toBe(false);
  });

  // 【補足】ツール系の各要求本文・応答本文・ルート定義が additionalProperties: false（閉じた形）であることを検証する。
  it('keeps tool request and response objects closed in the schema', () => {
    const definitions = toolSchema['$defs'] as Record<
      string,
      Record<string, unknown>
    >;
    expect(definitions['executeRequestBody']?.['additionalProperties']).toBe(
      false,
    );
    expect(definitions['statusRequestBody']?.['additionalProperties']).toBe(
      false,
    );
    expect(definitions['cancelRequestBody']?.['additionalProperties']).toBe(
      false,
    );
    expect(
      definitions['acknowledgeRequestBody']?.['additionalProperties'],
    ).toBe(false);
    expect(definitions['toolResponseBody']?.['additionalProperties']).toBe(
      false,
    );
    expect(definitions['route']?.['additionalProperties']).toBe(false);
  });

  // 【補足】ツール系フィクスチャの全ケースについて、(1) 対応するルートが存在する、(2) ケース ID が重複しない、
  // (3) ステータスと分類が classify() と一致する、(4) 5 種類の分類すべてが少なくとも 1 ケースで
  // カバーされている、ことを検証する。
  it('pins every tool fixture case to a classified outcome', () => {
    const classifications = new Set<string>();
    for (const suite of toolFixtures.suites) {
      const route = toolFixtures.routes.find(
        (entry) => entry.key === suite.route,
      );
      expect(route).toBeDefined();
      const ids = new Set<string>();
      for (const fixture of suite.cases) {
        expect(ids.has(fixture.id)).toBe(false);
        ids.add(fixture.id);
        expect(classify(fixture.expected.status)).toBe(
          fixture.expected.classification,
        );
        classifications.add(fixture.expected.classification);
      }
    }
    expect(classifications).toEqual(
      new Set(['ok', 'credentials', 'protocol', 'identity', 'incompatible']),
    );
  });

  // 【補足】execute 以外のルート（status/cancel/acknowledge）では、実行記録が見つからないとき
  // 404 ではなく 200 + state: 'unknown' を返す契約であることを検証する。
  // 404 は「ルート自体が無い（非互換）」の意味に使われるため、記録の有無と混同させない。
  it('answers unknown rather than 404 for a missing execution record', () => {
    for (const suite of toolFixtures.suites) {
      if (suite.route === 'execute') continue;
      const unknownCase = suite.cases.find(
        (fixture) => fixture.id === 'unknown-is-ok',
      );
      expect(unknownCase?.expected.status).toBe(200);
      expect(unknownCase?.expected.body).toEqual({
        protocolVersion: 2,
        state: 'unknown',
      });
    }
  });

  // 【補足】ownedManagedRuntimeRouteGate が、宣言済みのツールルート（正確なメソッド + パス）だけを
  // express に通すことを検証する。同じパスでも GET、末尾スラッシュ、クエリ付きは 404（本文なし）、
  // 宣言されていないパス（/prepare）も 404 になる。express 側にハンドラーがあってもゲートで止まる点が要。
  it('admits exactly the declared tool routes through the owned-route gate', async () => {
    const app = express();
    for (const route of toolFixtures.routes) {
      app.post(route.path, (_req, res) => {
        res.status(200).json({ protocolVersion: 2, state: 'unknown' });
      });
    }
    const server = createServer(ownedManagedRuntimeRouteGate(app));
    openServers.add(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP test server address.');
    }
    const origin = `http://127.0.0.1:${address.port}`;

    for (const route of toolFixtures.routes) {
      const response = await fetch(`${origin}${route.path}`, {
        method: route.method,
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        protocolVersion: 2,
        state: 'unknown',
      });

      for (const [method, suffix] of [
        ['GET', ''],
        ['POST', '/'],
        ['POST', '?unexpected=1'],
      ]) {
        const rejected = await fetch(`${origin}${route.path}${suffix}`, {
          method,
        });
        expect(rejected.status).toBe(404);
        expect(await rejected.text()).toBe('');
      }
    }
    const unlisted = await fetch(
      `${origin}/internal/managed-runtime/v2/prepare`,
      { method: 'POST' },
    );
    expect(unlisted.status).toBe(404);
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカー（ホスト側から起動される
// 内部 HTTP サーバープロセス）が公開する「所有ルート（owned route）」の共通契約を定義する。
// - 各ルートのパス・プロトコルバージョン・ボディサイズ上限（OWNED_MANAGED_RUNTIME_ROUTES）
// - Bearer トークン + リース ID/エポックによる認可ミドルウェア（authorizeManagedRuntime）
// - JSON ボディパーサー、Cache-Control: no-store 付与、JSON エラーハンドラー
// - 「自分は誰か」をホストに証明するアテステーション（attest）ルートの登録
// - 宣言済みルート以外を 404 にするゲート（ownedManagedRuntimeRouteGate）
// 主な利用元: managed-runtime-attestation-worker.ts（ワーカー起動）、managed-mcp-routes.ts、
// managed-monitor-routes.ts、managed-context-worker.ts など serve/ 配下の各 *-routes.ts。

import { timingSafeEqual } from 'node:crypto';
import type { RequestListener } from 'node:http';
import express from 'express';
import type { Application, ErrorRequestHandler, RequestHandler } from 'express';

// 【補足】ボディサイズ上限。アテステーション系は小さい JSON のみ（16 KiB）、
// ツール実行要求は 256 KiB、ツール結果は 1 MiB まで許可する。
export const MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES = 16 * 1024;
export const MANAGED_RUNTIME_TOOL_REQUEST_BODY_LIMIT_BYTES = 256 * 1024;
export const MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES = 1024 * 1024;

// 【補足】boot v1 ワーカーが所有する v2 ルートの一覧。Object.freeze と `as const` により
// 実行時にも型レベルでも不変（readonly リテラル型）になる。Java でいう不変な定数テーブルに近い。
// ownedManagedRuntimeRouteGate() のデフォルト許可リストとして使われる。
export const OWNED_MANAGED_RUNTIME_ROUTES = Object.freeze([
  Object.freeze({
    key: 'attest',
    method: 'POST',
    path: '/internal/managed-runtime/v2/attest',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'execute',
    method: 'POST',
    path: '/internal/managed-runtime/v2/execute',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_TOOL_REQUEST_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'status',
    method: 'POST',
    path: '/internal/managed-runtime/v2/status',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'cancel',
    method: 'POST',
    path: '/internal/managed-runtime/v2/cancel',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'acknowledge',
    method: 'POST',
    path: '/internal/managed-runtime/v2/acknowledge',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
] as const);

// 【補足】`(typeof X)[number]` は配列要素の型を取り出すインデックスアクセス型。
// ここでは 5 つのルート定義リテラル型のユニオンになる。
export type OwnedManagedRuntimeRoute =
  (typeof OWNED_MANAGED_RUNTIME_ROUTES)[number];

const ATTEST_ROUTE = OWNED_MANAGED_RUNTIME_ROUTES[0];
// 【補足】ケイパビリティダイジェスト（ワーカーに許可された機能セットのハッシュ）の形式。
const CAPABILITY_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
// 【補足】アテステーション要求ボディに「ちょうど」含まれるべきキー（ソート済み）。
// 余分なキーや欠けたキーがあれば isClosedAttestationRequest() が拒否する（閉じたスキーマ）。
const REQUEST_KEYS = Object.freeze([
  'capabilityDigest',
  'isolationClass',
  'protocolVersion',
  'provisionRequestId',
  'tenantId',
  'workspaceCwd',
  'workspaceGeneration',
  'workspaceId',
] as const);

// 【補足】ワーカーの起動時（boot）に渡される身元情報。token はホストとの共有秘密
// （Bearer トークン）、leaseId/epoch はどのリース世代のワーカーかを示す。
// runtimeIncarnation はプロセスの「生まれ変わり」ごとに変わる識別子で、同じポートを
// 別プロセスが引き継いだ場合の取り違えを防ぐ（MANAGED_RUNTIME_INCARNATION_HEADER 参照）。
// isolationClass は分離単位（セッション単位かワークスペース単位か）。
export interface ManagedRuntimeAttestationIdentity {
  readonly token: string;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly provisionRequestId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly workspaceGeneration: string;
  readonly workspaceCwd: string;
  readonly capabilityDigest: string;
  readonly isolationClass: 'session' | 'workspace';
}

/** The boot values that the request headers of every owned route carry. （すべての所有ルートのリクエストヘッダーが運ぶ boot 値） */
// 【補足】Pick<T, K> は T から指定プロパティだけを抜き出す型ユーティリティ。
export type ManagedRuntimeRequestIdentity = Pick<
  ManagedRuntimeAttestationIdentity,
  'token' | 'leaseId' | 'epoch'
>;

// 【補足】アテステーション応答の型。token（秘密）を Omit で除外し、protocolVersion を足す。
// 秘密を応答に含めないことが型で保証される。
type ManagedRuntimeAttestationResponse = Omit<
  ManagedRuntimeAttestationIdentity,
  'token'
> & {
  readonly protocolVersion: typeof ATTEST_ROUTE.protocolVersion;
};

// 【補足】`value is string` は型ガード（type guard）。true を返した分岐では
// TypeScript が value を string として扱う（Java の instanceof 後のキャスト不要に相当）。
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

// 【補足】boot 時の身元情報を検証し、凍結したコピー（スナップショット）を返す。
// 呼び出し元が後でオブジェクトを書き換えても認可判定に影響しないようにするため。
function snapshotAttestationIdentity(
  identity: ManagedRuntimeAttestationIdentity,
): ManagedRuntimeAttestationIdentity {
  if (
    !isNonEmptyString(identity.token) ||
    !isNonEmptyString(identity.runtimeInstanceId) ||
    !isNonEmptyString(identity.runtimeIncarnation) ||
    !isNonEmptyString(identity.leaseId) ||
    !Number.isSafeInteger(identity.epoch) ||
    identity.epoch < 1 ||
    !isNonEmptyString(identity.provisionRequestId) ||
    !isNonEmptyString(identity.tenantId) ||
    !isNonEmptyString(identity.workspaceId) ||
    !isNonEmptyString(identity.workspaceGeneration) ||
    !isNonEmptyString(identity.workspaceCwd) ||
    !CAPABILITY_DIGEST_PATTERN.test(identity.capabilityDigest) ||
    (identity.isolationClass !== 'session' &&
      identity.isolationClass !== 'workspace')
  ) {
    throw new Error('Managed Runtime attestation identity is invalid.');
  }
  return Object.freeze({ ...identity });
}

// 【補足】アテステーション応答 JSON を起動時に一度だけ生成する（応答は不変なので
// 毎回組み立てない）。`satisfies` は値を型に適合するか検査しつつ、推論された
// リテラル型を保つ演算子（Java には相当機能なし）。
function createAttestationResponseJson(
  identity: ManagedRuntimeAttestationIdentity,
): string {
  const response = {
    protocolVersion: ATTEST_ROUTE.protocolVersion,
    runtimeInstanceId: identity.runtimeInstanceId,
    runtimeIncarnation: identity.runtimeIncarnation,
    leaseId: identity.leaseId,
    epoch: identity.epoch,
    provisionRequestId: identity.provisionRequestId,
    tenantId: identity.tenantId,
    workspaceId: identity.workspaceId,
    workspaceGeneration: identity.workspaceGeneration,
    workspaceCwd: identity.workspaceCwd,
    capabilityDigest: identity.capabilityDigest,
    isolationClass: identity.isolationClass,
  } satisfies ManagedRuntimeAttestationResponse;
  const responseJson = JSON.stringify(response);
  if (Buffer.byteLength(responseJson) > ATTEST_ROUTE.responseBodyLimitBytes) {
    throw new Error('Managed Runtime attestation response exceeds 16 KiB.');
  }
  return responseJson;
}

// 【補足】秘密トークンの比較。timingSafeEqual は比較時間が内容に依存しないため、
// タイミング攻撃（応答時間差から秘密を推測する攻撃）を防ぐ。長さが違うと例外になるので先に長さを比べる。
function equalSecret(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

// 【補足】ボディが REQUEST_KEYS と完全一致するキー集合を持つプレーンオブジェクトか判定する型ガード。
function isClosedAttestationRequest(
  value: unknown,
): value is Record<(typeof REQUEST_KEYS)[number], unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  return (
    keys.length === REQUEST_KEYS.length &&
    keys.every((key, index) => key === REQUEST_KEYS[index])
  );
}

/** The JSON body parser of every owned route, limited to `limit` bytes. （すべての所有ルート用の JSON ボディパーサー。上限は `limit` バイト） */
export function managedRuntimeJsonBody(limit: number): RequestHandler {
  return express.json({
    // Compressed private requests add no value at these sizes. Refusing them
    // keeps the limit on wire bytes and makes corrupt streams use the JSON
    // protocol error instead of Express' HTML error handler.
    //
    // 日本語
    // この程度のサイズでは、内部向けリクエストを圧縮しても得るものはない。圧縮を拒否することで
    // 上限を「通信路上のバイト数」に対して適用でき、壊れたストリームも Express 既定の
    // HTML エラーハンドラーではなく JSON プロトコルのエラーとして返せる。
    inflate: false,
    limit,
    strict: true,
    type: 'application/json',
  });
}

// 【補足】すべての応答に Cache-Control: no-store を付ける Express ミドルウェア。
// 秘密や揮発的な状態を含む応答をプロキシ等にキャッシュさせないため。
export const managedRuntimeNoStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', ATTEST_ROUTE.cacheControl);
  next();
};

// 【補足】所有ルート共通の認可ミドルウェアを返す。判定順序と HTTP ステータス:
//   1. Authorization: Bearer <token> が boot 時の token と一致しなければ 401
//   2. リクエストに Cache-Control: no-store が無ければ 400（ホスト側クライアントの契約違反）
//   3. X-Qwen-Managed-Lease-Id / -Epoch が自分のリースと違えば 409（古い/別世代のリース）
// すべて通れば next() で後続ハンドラーへ進む。
export function authorizeManagedRuntime(
  identity: ManagedRuntimeRequestIdentity,
): RequestHandler {
  return (req, res, next): void => {
    const authorization = req.get('Authorization');
    if (
      !authorization?.startsWith('Bearer ') ||
      !equalSecret(authorization.slice('Bearer '.length), identity.token)
    ) {
      res.status(401).json({
        code: 'managed_runtime_unauthorized',
        error: 'Managed Runtime credentials are invalid.',
      });
      return;
    }
    if (req.get('Cache-Control') !== 'no-store') {
      res.status(400).json({
        code: 'managed_runtime_attestation_invalid',
        error: 'Managed Runtime attestation request is invalid.',
      });
      return;
    }
    if (
      req.get('X-Qwen-Managed-Lease-Id') !== identity.leaseId ||
      req.get('X-Qwen-Managed-Lease-Epoch') !== String(identity.epoch)
    ) {
      res.status(409).json({
        code: 'managed_runtime_identity_conflict',
        error: 'Managed Runtime lease identity conflicts.',
      });
      return;
    }
    next();
  };
}

/**
 * The response header in which a v2 tool route names the worker's
 * incarnation. No request carries the incarnation, so a process that took
 * the port of a worker that exited cannot answer as that worker.
 *
 * 日本語
 * v2 ツールルートがワーカーのインカーネーション（プロセス世代）を名乗るための応答ヘッダー。
 * リクエスト側はインカーネーションを送らないので、終了したワーカーのポートを
 * 引き継いだ別プロセスが、そのワーカーになりすまして応答することはできない。
 * 【補足】ホスト側は応答ヘッダーの値を自分が起動したワーカーの値と照合する【推測】。
 */
export const MANAGED_RUNTIME_INCARNATION_HEADER =
  'X-Qwen-Managed-Runtime-Incarnation';

/** Names the worker's incarnation on every answer to an authorized request. （認可済みリクエストへのすべての応答にワーカーのインカーネーションを付与する） */
export function nameManagedRuntimeIncarnation(
  identity: Pick<ManagedRuntimeAttestationIdentity, 'runtimeIncarnation'>,
): RequestHandler {
  return (_req, res, next): void => {
    res.setHeader(
      MANAGED_RUNTIME_INCARNATION_HEADER,
      identity.runtimeIncarnation,
    );
    next();
  };
}

// 【補足】attest ルートの本体。ホストが「起動を依頼したワーカーと同じ条件か」を確認する。
// 形式不正なら 400、boot 時の不変な身元（テナント・ワークスペース・ケイパビリティ等）と
// 食い違えば 409、一致すれば事前生成した応答 JSON を返す。
function handleAttestation(
  identity: ManagedRuntimeAttestationIdentity,
  responseJson: string,
): RequestHandler {
  return (req, res): void => {
    const body: unknown = req.body;
    if (
      !isClosedAttestationRequest(body) ||
      body.protocolVersion !== ATTEST_ROUTE.protocolVersion ||
      !isNonEmptyString(body.provisionRequestId) ||
      !isNonEmptyString(body.tenantId) ||
      !isNonEmptyString(body.workspaceId) ||
      !isNonEmptyString(body.workspaceGeneration) ||
      !isNonEmptyString(body.workspaceCwd) ||
      typeof body.capabilityDigest !== 'string' ||
      !CAPABILITY_DIGEST_PATTERN.test(body.capabilityDigest) ||
      (body.isolationClass !== 'session' && body.isolationClass !== 'workspace')
    ) {
      res.status(400).json({
        code: 'managed_runtime_attestation_invalid',
        error: 'Managed Runtime attestation request is invalid.',
      });
      return;
    }
    if (
      body.provisionRequestId !== identity.provisionRequestId ||
      body.tenantId !== identity.tenantId ||
      body.workspaceId !== identity.workspaceId ||
      body.workspaceGeneration !== identity.workspaceGeneration ||
      body.workspaceCwd !== identity.workspaceCwd ||
      body.capabilityDigest !== identity.capabilityDigest ||
      body.isolationClass !== identity.isolationClass
    ) {
      res.status(409).json({
        code: 'managed_runtime_identity_conflict',
        error: 'Managed Runtime immutable identity conflicts.',
      });
      return;
    }
    res.status(200).type('application/json').send(responseJson);
  };
}

// 【補足】Express のエラーハンドラー（引数 4 つの関数）。body-parser が投げるエラーを
// JSON プロトコルのエラーに変換する: サイズ超過は 413、JSON 構文エラーや未対応の
// 文字コード/圧縮は 400。応答ヘッダー送信済み、またはそれ以外のエラーは next(error) で委譲。
export const handleManagedRuntimeJsonError: ErrorRequestHandler = (
  error,
  _req,
  res,
  next,
) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (
    error &&
    typeof error === 'object' &&
    'type' in error &&
    error.type === 'entity.too.large'
  ) {
    res.status(413).json({
      code: 'managed_runtime_attestation_too_large',
      error: 'Managed Runtime request exceeds its body size limit.',
    });
    return;
  }
  if (
    error instanceof SyntaxError ||
    (error &&
      typeof error === 'object' &&
      'type' in error &&
      (error.type === 'charset.unsupported' ||
        error.type === 'encoding.unsupported'))
  ) {
    res.status(400).json({
      code: 'managed_runtime_attestation_invalid',
      error: 'Managed Runtime attestation request is invalid.',
    });
    return;
  }
  next(error);
};

// 【補足】boot v1 ワーカーに attest ルートを登録する。ミドルウェアの順序は
// no-store 付与 → 認可 → JSON パース → 本体 → JSON エラー変換。
// 呼び出し元: managed-runtime-attestation-worker.ts の startManagedRuntimeAttestationWorker()。
export function registerManagedRuntimeAttestationRoute(
  app: Application,
  identity: ManagedRuntimeAttestationIdentity,
): void {
  const identitySnapshot = snapshotAttestationIdentity(identity);
  const responseJson = createAttestationResponseJson(identitySnapshot);
  const method = ATTEST_ROUTE.method.toLowerCase() as Lowercase<
    typeof ATTEST_ROUTE.method
  >;
  app[method](
    ATTEST_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identitySnapshot),
    managedRuntimeJsonBody(ATTEST_ROUTE.requestBodyLimitBytes),
    handleAttestation(identitySnapshot, responseJson),
    handleManagedRuntimeJsonError,
  );
}

interface DeclaredManagedRuntimeRoute {
  readonly method: string;
  readonly path: string;
}

// 【補足】メソッドと URL が宣言済みルートのいずれかに一致するか判定する。
// パスが `/:digest` で終わるルートだけは、末尾が 64 桁の16進（sha256）であれば一致とみなす。
// クエリ文字列付きの URL は完全一致しないため拒否される点に注意。
export function isOwnedManagedRuntimeRoute(
  method: string | undefined,
  url: string | undefined,
  routes: readonly DeclaredManagedRuntimeRoute[],
): boolean {
  return routes.some((route) => {
    if (method !== route.method || !url) return false;
    if (url === route.path) return true;
    if (!route.path.endsWith('/:digest')) return false;
    const prefix = route.path.slice(0, -':digest'.length);
    return (
      url.startsWith(prefix) && /^[0-9a-f]{64}$/u.test(url.slice(prefix.length))
    );
  });
}

/** Admits exactly the declared routes, by default those of boot v1. （宣言されたルートだけを通す。既定は boot v1 のルート） */
// 【補足】node:http の createServer() に渡す最外層のリスナー。Express に届く前に
// 未宣言ルートを本文なしの 404 で落とすので、Express の既定 404 ページ等が漏れない。
// 呼び出し元: managed-runtime-attestation-worker.ts、managed-csi-file-worker.ts。
export function ownedManagedRuntimeRouteGate(
  next: RequestListener,
  routes: readonly DeclaredManagedRuntimeRoute[] = OWNED_MANAGED_RUNTIME_ROUTES,
): RequestListener {
  return (req, res): void => {
    res.setHeader('Cache-Control', ATTEST_ROUTE.cacheControl);
    if (!isOwnedManagedRuntimeRoute(req.method, req.url, routes)) {
      res.writeHead(404);
      res.end();
      return;
    }
    next(req, res);
  };
}

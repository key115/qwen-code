/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドランタイム（managed runtime）のワーカー側で、フォアグラウンドの
// シェルツール実行結果（stdout/stderr）を外部の「ツール結果公開サービス（managed-tool-publication）」へ
// HTTP で送信（公開）する仕組みを提供する。
// - コントロールプレーンが POST /internal/managed-runtime/v3/publications:install で「公開許可（grant）」
//   を実行呼び出し（executionCallId）単位にインストールし、ワーカーはその専用トークンでのみ結果を送る。
// - prepare() はコアの LocalShellResultCapture に渡すセグメントストア/リソースストアを組み立て、
//   シェル出力をセグメント単位で publish → seal → finish の順に送る。
// - 主な利用元: packages/cli/src/serve/managed-context-worker.ts（new RemoteShellResultPublisher、
//   registerInstallRoute、selectShellCapturePublisher 経由の prepare）、
//   managed-runtime-worker-routes.ts（PUBLICATION_INSTALL_ROUTE のルート一覧登録）。
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Application, Request, Response } from 'express';
import type { ManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import {
  assertManagedSessionDurableRef,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedSessionJsonValue } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-inbox.js';
import { parseToolPublicationBinding } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-publication.js';
import { LocalShellResultCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-capture.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-session.js';
import type {
  ToolResultExpectedIdentity,
  ToolResultSegmentStore,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import {
  parseToolResultPrefixRequest,
  parseToolResultPublishRequest,
  parseToolResultSealRequest,
  type ToolResultEnvelope,
  type ToolResultStoreCode,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
} from './managed-runtime-attestation-contract.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';

// 【補足】公開許可インストール用ルートの定義（パス、プロトコル版、リクエスト/レスポンスのサイズ上限、
// キャッシュ禁止）。Object.freeze で実行時にも変更不可にしている（Java の不変定数オブジェクトに近い）。
export const PUBLICATION_INSTALL_ROUTE = Object.freeze({
  key: 'publication-install',
  method: 'POST',
  path: '/internal/managed-runtime/v3/publications:install',
  protocolVersion: 3,
  requestBodyLimitBytes: 64 * 1024,
  responseBodyLimitBytes: 16 * 1024,
  cacheControl: 'no-store',
});

// 【補足】インストール済みの公開許可。publicationToken はこの公開専用のトークンで、
// binding にはテナント/ワークスペース/セッション/実行呼び出しなどの紐付け情報が入る。
interface InstalledPublication {
  readonly publicationId: string;
  readonly publicationToken: string;
  readonly serviceBaseUrl: string;
  readonly binding: Record<string, unknown>;
}

// 【補足】公開サービスが HTTP エラーで拒否したことを表す例外。status は HTTP ステータス、code はサービスの
// エラーコード。リトライ可否や拒否理由の変換（refusal）に使う。
class PublicationRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super('Publication service rejected HTTP ' + status + '.');
  }
}

// 【補足】公開サービスの拒否のうち、ツール結果ストアの「拒否（refused）」として呼び出し元に返すべき
// 3 種類のコードだけを抽出する。それ以外は null（＝例外として扱う）。
function refusal(error: unknown): ToolResultStoreCode | null {
  if (!(error instanceof PublicationRejection)) return null;
  return error.code === 'managed_tool_result_invalid' ||
    error.code === 'managed_tool_result_conflict' ||
    error.code === 'managed_tool_result_digest_mismatch'
    ? error.code
    : null;
}

// 【補足】値がプレーンなオブジェクト（配列でも null でもない）であることを確認して返すヘルパー。
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Publication record is invalid.');
  return value as Record<string, unknown>;
}

function same(left: unknown, right: unknown): boolean {
  return isDeepStrictEqual(left, right);
}

// 【補足】公開サービスのベース URL を検証する。認証情報・クエリ・ハッシュ・パスを含まないこと、
// かつ HTTPS（ローカルホストのみ HTTP 可）であることを要求し、トークン漏洩を防ぐ。
function endpoint(value: string): URL {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      ))
  )
    throw new Error('Publication service URL is invalid.');
  return url;
}

// 【補足】レスポンスボディをストリームで読み、1 MiB を超えたら中断する（巨大レスポンスによるメモリ枯渇対策）。
// 非 2xx の場合はエラー本文の code を取り出し、quota 枯渇は特別な Error('quota_exhausted')、
// それ以外は PublicationRejection として投げる。
async function boundedJson(
  response: globalThis.Response,
): Promise<Record<string, unknown>> {
  let body: Record<string, unknown>;
  try {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Publication service returned no response.');
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        length += item.value.byteLength;
        if (length > 1024 * 1024)
          throw new Error('Publication response is too large.');
        chunks.push(item.value);
      }
    } finally {
      reader.releaseLock();
    }
    body = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch (failure) {
    if (!response.ok)
      throw new PublicationRejection(response.status, 'unknown');
    throw failure;
  }
  if (!response.ok) {
    const failure = body['error'];
    const code =
      failure && typeof failure === 'object' && !Array.isArray(failure)
        ? String((failure as Record<string, unknown>)['code'] ?? 'unknown')
        : 'unknown';
    if (code === 'managed_tool_publication_quota_exhausted')
      throw new Error('quota_exhausted');
    throw new PublicationRejection(response.status, code);
  }
  return body;
}

// 【補足】1 つの公開許可（grant）に対応する HTTP クライアント。
// tail は操作を 1 つずつ順番に実行するための Promise チェーン（同一公開への操作を直列化する）。
class PublicationClient {
  private readonly base: URL;
  private readonly key: Record<string, unknown>;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly installed: InstalledPublication) {
    this.base = endpoint(installed.serviceBaseUrl);
    this.key = record(installed.binding['sessionKey']);
  }

  private url(suffix: string): URL {
    const sessionId = encodeURIComponent(String(this.key['sessionId']));
    const publicationId = encodeURIComponent(this.installed.publicationId);
    const url = new URL(
      `/internal/managed-tool-publications/v1/sessions/${sessionId}/publications/${publicationId}${suffix}`,
      this.base,
    );
    url.searchParams.set('workspaceId', String(this.key['workspaceId']));
    return url;
  }

  // 【補足】公開サービスへの実 HTTP 呼び出し。body があれば POST、無ければ GET（状態問い合わせ）。
  // リダイレクトはエラー扱い（トークンが別ホストに送られるのを防ぐ）、30 秒でタイムアウト。
  private async request(
    suffix: string,
    operationId: string,
    body?: Buffer,
    headers: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    const response = await fetch(this.url(suffix), {
      method: body ? 'POST' : 'GET',
      headers: {
        'X-Qwen-Tenant-Id': String(this.key['tenantId']),
        'X-Qwen-Tool-Publication-Token': this.installed.publicationToken,
        'X-Qwen-Tool-Publication-Operation': operationId,
        'Cache-Control': 'no-store',
        ...headers,
      },
      ...(body ? { body: body as BodyInit } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    return boundedJson(response);
  }

  // 【補足】操作を直列化して実行する公開メソッド。前の操作（previous）の完了を待ってから実行し、
  // 終了時に release() で次の操作を解放する（簡易な非同期ミューテックス）。
  async operation(
    suffix: string,
    operationId: string,
    body: Buffer,
    headers?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.performOperation(suffix, operationId, body, headers);
    } finally {
      release();
    }
  }

  // 【補足】1 つの操作を「冪等な操作 ID」付きで送り、完了まで追跡する。全体の期限は 30 分。手順:
  // 1. 操作を送信する。quota 枯渇と storage_denied は即座に投げる。それ以外の送信失敗時は observe() で
  //    操作状態を問い合わせ、サーバー側に存在すればその状態を採用（ただし再開不能な 4xx 拒否で未成功なら投げる）、
  //    存在しなければリトライ可能な失敗のみ 250ms 待って再送する。
  // 2. 状態に応じて分岐: SUCCEEDED → receipt を返す / FAILED → エラーに変換して投げる /
  //    RETRYABLE → 送信からやり直す / EXPIRED → /recover で最大 3 回回復を試みる /
  //    PENDING → 指数的に間隔を伸ばしながら（25ms〜250ms）ポーリングする。
  // 操作 ID を固定して送るため、再送してもサーバー側で二重実行されない設計【推測】。
  private async performOperation(
    suffix: string,
    operationId: string,
    body: Buffer,
    headers?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 30 * 60_000;
    let recoveries = 0;
    const statusPath = `/operations/${encodeURIComponent(operationId)}`;
    // 【補足】resumableRefusal: 409 のうち、操作の期限切れ・クレーム喪失・ビジーなど「再開可能」な拒否。
    // retryable: 429・5xx・ビジー、またはネットワークエラー（TypeError）やタイムアウト/中断。
    const resumableRefusal = (failure: PublicationRejection): boolean =>
      failure.status === 409 &&
      [
        'managed_tool_publication_operation_expired',
        'managed_tool_publication_claim_expired',
        'managed_tool_publication_claim_lost',
        'managed_tool_publication_busy',
      ].includes(failure.code);
    const retryable = (failure: unknown): boolean =>
      failure instanceof PublicationRejection
        ? failure.status === 429 ||
          failure.status >= 500 ||
          (failure.status === 409 &&
            failure.code === 'managed_tool_publication_busy')
        : failure instanceof TypeError ||
          (failure instanceof DOMException &&
            ['AbortError', 'TimeoutError'].includes(failure.name));
    // 【補足】observe: 操作状態を GET で問い合わせる。サーバーが操作を知らなければ null を返す。
    const observe = async (): Promise<Record<string, unknown> | null> => {
      while (Date.now() < deadline) {
        try {
          return await this.request(statusPath, operationId);
        } catch (failure) {
          if (
            failure instanceof PublicationRejection &&
            failure.code === 'managed_tool_publication_operation_unknown'
          )
            return null;
          if (!retryable(failure)) throw failure;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      throw new Error(
        'Publication operation exceeded its observation deadline.',
      );
    };
    while (Date.now() < deadline) {
      let initial: Record<string, unknown>;
      try {
        initial = await this.request(suffix, operationId, body, headers);
      } catch (failure) {
        if (failure instanceof Error && failure.message === 'quota_exhausted')
          throw failure;
        if (
          failure instanceof PublicationRejection &&
          failure.code === 'managed_tool_publication_storage_denied'
        )
          throw failure;
        const status = await observe();
        if (status !== null) {
          if (
            failure instanceof PublicationRejection &&
            failure.status >= 400 &&
            failure.status < 500 &&
            failure.status !== 429 &&
            !resumableRefusal(failure) &&
            status['state'] !== 'SUCCEEDED'
          )
            throw failure;
          initial = status;
        } else {
          if (!retryable(failure)) throw failure;
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
      }
      let status = initial;
      let pollDelay = 25;
      while (Date.now() < deadline) {
        if (status['state'] === 'SUCCEEDED') return record(status['receipt']);
        if (status['state'] === 'FAILED') {
          const error = record(status['error']);
          if (
            !Number.isInteger(error['status']) ||
            Number(error['status']) < 400 ||
            Number(error['status']) > 599 ||
            typeof error['code'] !== 'string' ||
            !error['code']
          )
            throw new Error('Invalid publication failure response.');
          if (error['code'] === 'managed_tool_publication_quota_exhausted')
            throw new Error('quota_exhausted');
          throw new PublicationRejection(
            Number(error['status']),
            error['code'],
          );
        }
        if (status['state'] === 'RETRYABLE') break;
        if (status['state'] === 'EXPIRED' && recoveries < 3) {
          recoveries++;
          try {
            status = await this.request(
              `${statusPath}/recover`,
              operationId,
              Buffer.from('{}'),
            );
          } catch (failure) {
            if (!retryable(failure)) throw failure;
            if (
              failure instanceof PublicationRejection &&
              [409, 429].includes(failure.status) &&
              failure.code === 'managed_tool_publication_busy'
            )
              recoveries--;
            await new Promise((resolve) => setTimeout(resolve, 250));
            status = (await observe()) ?? status;
          }
          continue;
        }
        if (status['state'] !== 'PENDING')
          throw new Error(
            `Publication operation ended as ${String(status['state'])}.`,
          );
        await new Promise((resolve) => setTimeout(resolve, pollDelay));
        pollDelay = Math.min(pollDelay * 2, 250);
        const current = await observe();
        if (current === null)
          throw new Error(
            'Publication operation disappeared during observation.',
          );
        status = current;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('Publication operation exceeded its observation deadline.');
  }
}

/** The selected worker receives one token, never the Session writer token. （選ばれたワーカーが受け取るのは公開用トークン 1 つだけで、Session の書き込みトークン（writer token）は決して受け取らない。） */
// 【補足】フォアグラウンドのシェル結果を公開するためのクラス。grants / clients は executionCallId をキーに
// 公開許可と HTTP クライアントを保持する。セッション単位の書き込み権限を持たせない（最小権限）設計。
export class RemoteShellResultPublisher {
  private readonly grants = new Map<string, InstalledPublication>();
  private readonly clients = new Map<string, PublicationClient>();

  get hasInstalledPublication(): boolean {
    return this.grants.size > 0;
  }

  hasExecution(executionCallId: string): boolean {
    return this.grants.has(executionCallId);
  }

  // 【補足】install ルートから受け取った公開許可を厳密に検証して登録する。
  // - ボディのキー集合・プロトコル版・ID/トークン形式・URL を検証する。
  // - binding がこのワーカーのテナント/ワークスペースに一致し、キャプチャ方針が想定どおりか確認する。
  // - 同じ executionCallId への再インストールは内容が完全一致する場合のみ許可（冪等）、異なれば衝突エラー。
  install(value: unknown, boot: ManagedContextBoot): void {
    const body = record(value);
    if (
      !same(Object.keys(body).sort(), [
        'binding',
        'protocolVersion',
        'publication',
        'publicationId',
        'publicationToken',
        'serviceBaseUrl',
      ]) ||
      body['protocolVersion'] !== 3 ||
      body['publication'] !== 'managed-tool-publication/1' ||
      typeof body['publicationId'] !== 'string' ||
      !/^[a-z0-9_-]{1,128}$/u.test(body['publicationId']) ||
      typeof body['publicationToken'] !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/u.test(body['publicationToken']) ||
      typeof body['serviceBaseUrl'] !== 'string'
    )
      throw new Error('Publication installation is invalid.');
    endpoint(body['serviceBaseUrl']);
    const binding = parseToolPublicationBinding(body['binding']);
    const key = record(binding['sessionKey']);
    const reference = record(binding['reference']);
    if (
      binding['publicationId'] !== body['publicationId'] ||
      binding['publication'] !== 'managed-tool-publication/1' ||
      key['tenantId'] !== boot.tenantId ||
      key['workspaceId'] !== boot.workspaceId ||
      (reference['sessionId'] !== undefined &&
        typeof reference['sessionId'] !== 'string') ||
      binding['captureScope'] !== 'process_pipes' ||
      binding['capturePolicy'] !== 'complete_required' ||
      binding['revision'] !== 1 ||
      typeof binding['executionCallId'] !== 'string' ||
      typeof binding['captureId'] !== 'string'
    )
      throw new Error('Publication binding conflicts with this worker.');
    const grant = { ...body, binding } as unknown as InstalledPublication;
    const prior = this.grants.get(binding['executionCallId']);
    if (prior && !same(prior, grant))
      throw new Error('Original publication installation conflicts.');
    this.grants.set(binding['executionCallId'], grant);
    if (!prior)
      this.clients.set(
        binding['executionCallId'],
        new PublicationClient(grant),
      );
  }

  // 【補足】シェル実行 1 回分のキャプチャを準備する。リクエストの参照情報（セッション/プロンプト/
  // 呼び出し ID/引数ダイジェスト）が公開許可と一致することを確認し、期待される識別情報（identity）と、
  // 公開サービスへ書き込む ToolResultSegmentStore / ManagedSessionResourceStore を組み立てて返す。
  prepare(request: LocalShellCaptureRequest): Promise<{
    identity: ToolResultExpectedIdentity;
    sink: LocalShellResultCapture;
  }> {
    const grant = this.grants.get(request.capture.executionCallId);
    if (!grant) throw new Error('Original publication grant is missing.');
    const binding = grant.binding;
    const key = record(binding['sessionKey']);
    const reference = record(binding['reference']);
    if (
      request.reference.sessionId !== reference['sessionId'] ||
      request.reference.promptId !== reference['promptId'] ||
      request.reference.callId !== reference['callId'] ||
      request.reference.argsDigest !== reference['argsDigest'] ||
      request.capture.tenantId !== key['tenantId'] ||
      request.capture.sessionId !== key['sessionId'] ||
      request.capture.turnId !== binding['turnId'] ||
      request.capture.bindingGeneration !== binding['bindingGeneration'] ||
      request.capture.capturePolicy !== 'complete_required'
    )
      throw new Error('Shell invocation conflicts with its publication grant.');
    const identity: ToolResultExpectedIdentity = {
      tenantId: request.capture.tenantId,
      sessionId: request.capture.sessionId,
      turnId: request.capture.turnId,
      executionCallId: request.capture.executionCallId,
      callId: request.reference.callId,
      invocationDigest: request.reference.argsDigest,
      bindingGeneration: request.capture.bindingGeneration,
      captureId: String(binding['captureId']),
      revision: 1,
    };
    const client = this.clients.get(request.capture.executionCallId);
    if (!client) throw new Error('Original publication client is missing.');
    const store: ToolResultSegmentStore = {
      // 【補足】publish: stdout/stderr の 1 セグメントを SHA-256 ダイジェスト付きで送る。
      // 操作 ID は "seg-<stream>-<ordinal>" で決定的なので、再送しても同じセグメントとして扱われる。
      publish: async (raw) => {
        let item;
        try {
          item = parseToolResultPublishRequest(raw);
        } catch (cause) {
          if (cause instanceof ManagedSessionRecordError)
            return { status: 'refused', code: 'managed_tool_result_invalid' };
          throw cause;
        }
        if (item.captureId !== identity.captureId)
          return { status: 'refused', code: 'managed_tool_result_conflict' };
        if (!['stdout', 'stderr'].includes(item.streamId))
          return { status: 'refused', code: 'managed_tool_result_invalid' };
        const stream = item.streamId;
        const ordinal = item.ordinal;
        const bytes = Buffer.from(item.bytes);
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (item.expectedDigest && item.expectedDigest !== digest)
          return {
            status: 'refused',
            code: 'managed_tool_result_digest_mismatch',
          };
        let receipt: Record<string, unknown>;
        try {
          receipt = await client.operation(
            `/segments/${stream}/${ordinal}`,
            `seg-${stream}-${ordinal}`,
            bytes,
            { 'X-Qwen-Tool-Segment-Digest': digest },
          );
        } catch (cause) {
          const code = refusal(cause);
          if (code) return { status: 'refused', code };
          throw cause;
        }
        if (
          receipt['ordinal'] !== ordinal ||
          receipt['byteLength'] !== bytes.length ||
          receipt['digest'] !== digest ||
          receipt['captureId'] !== identity.captureId ||
          receipt['streamId'] !== stream
        )
          throw new Error('Original segment receipt conflicts.');
        return {
          status: 'ok',
          result: { ordinal, byteLength: bytes.length, digest },
        } as const;
      },
      // 【補足】seal: ストリームの終端（セグメント数・総バイト数・ダイジェスト）を確定させる。
      seal: async (raw) => {
        let item;
        try {
          item = parseToolResultSealRequest(raw);
        } catch (cause) {
          if (cause instanceof ManagedSessionRecordError)
            return { status: 'refused', code: 'managed_tool_result_invalid' };
          throw cause;
        }
        if (item.captureId !== identity.captureId)
          return { status: 'refused', code: 'managed_tool_result_conflict' };
        if (!['stdout', 'stderr'].includes(item.streamId))
          return { status: 'refused', code: 'managed_tool_result_invalid' };
        const stream = item.streamId;
        const body = Buffer.from(
          JSON.stringify({
            segmentCount: item['segmentCount'],
            byteLength: item['byteLength'],
            digest: item['digest'],
          }),
        );
        let receipt: Record<string, unknown>;
        try {
          receipt = await client.operation(
            `/streams/${stream}/seal`,
            'seal-' +
              stream +
              '-' +
              createHash('sha256').update(body).digest('hex').slice(0, 32),
            body,
            { 'Content-Type': 'application/json' },
          );
        } catch (cause) {
          const code = refusal(cause);
          if (code) return { status: 'refused', code };
          throw cause;
        }
        if (
          receipt['segmentCount'] !== item['segmentCount'] ||
          receipt['byteLength'] !== item['byteLength'] ||
          receipt['digest'] !== item['digest']
        )
          throw new Error('Original seal receipt conflicts.');
        return {
          status: 'ok',
          result: {
            segmentCount: item.segmentCount,
            byteLength: item.byteLength,
            digest: item.digest,
          },
        } as const;
      },
      // 【補足】prefix: サーバー側に既に保存済みのストリーム先頭部分の状態を問い合わせる（再開用）。
      // stdout/stderr 以外のストリームは空の未確定状態を返す。
      prefix: async (raw) => {
        let item;
        try {
          item = parseToolResultPrefixRequest(raw);
        } catch (cause) {
          if (cause instanceof ManagedSessionRecordError)
            return { status: 'refused', code: 'managed_tool_result_invalid' };
          throw cause;
        }
        if (item.captureId !== identity.captureId)
          return { status: 'refused', code: 'managed_tool_result_conflict' };
        if (!['stdout', 'stderr'].includes(item.streamId))
          return {
            status: 'ok',
            result: {
              segmentCount: 0,
              byteLength: 0,
              digest: createHash('sha256').digest('hex'),
              sealed: false,
            },
          };
        let receipt: Record<string, unknown>;
        try {
          receipt = await client.operation(
            `/streams/${item.streamId}/prefix`,
            'prefix-' + item.streamId + '-' + randomUUID(),
            Buffer.alloc(0),
          );
        } catch (cause) {
          const code = refusal(cause);
          if (code) return { status: 'refused', code };
          throw cause;
        }
        if (
          !Number.isSafeInteger(receipt['segmentCount']) ||
          !Number.isSafeInteger(receipt['byteLength']) ||
          typeof receipt['digest'] !== 'string' ||
          typeof receipt['sealed'] !== 'boolean'
        )
          throw new Error('Original prefix receipt is invalid.');
        return {
          status: 'ok',
          result: {
            segmentCount: receipt['segmentCount'] as number,
            byteLength: receipt['byteLength'] as number,
            digest: receipt['digest'],
            sealed: receipt['sealed'],
          },
        };
      },
      // 【補足】ワーカー側では範囲読み出しや close は不要/非対応。
      readRange: async () => {
        throw new Error('Worker range lookup is unavailable.');
      },
      close: async () => {},
    };
    // 【補足】resources: 結果マニフェストやページなど大きなリソースを公開サービスに保存し、
    // 永続参照（durable ref）を受け取る。バイト長・ダイジェストが一致しなければ衝突として例外。
    const resources: ManagedSessionResourceStore = {
      publish: async (kind, bytes) => {
        const metadata = record(JSON.parse(bytes.toString('utf8')));
        const slot =
          kind === 'managed-tool-result-manifest'
            ? 'manifest:1'
            : `page:${String(metadata['streamId'])}:${String(metadata['firstOrdinal'])}`;
        const published = await client.operation(
          `/resources/${kind}/${encodeURIComponent(slot)}`,
          `res-${slot.replaceAll(':', '-')}`,
          bytes,
        );
        const ref = assertManagedSessionDurableRef(
          published as unknown as ManagedSessionJsonValue,
          'published result resource',
        );
        if (
          ref.kind !== kind ||
          ref.byteLength !== bytes.length ||
          ref.digest !== createHash('sha256').update(bytes).digest('hex')
        )
          throw new Error('Original resource receipt conflicts.');
        return ref as ManagedSessionDurableRef;
      },
      read: async () => {
        throw new Error('Worker resource reads are unavailable.');
      },
    };
    return Promise.resolve({
      identity,
      sink: new LocalShellResultCapture(store, resources, identity),
    });
  }

  // 【補足】キャプチャ完了時に結果エンベロープを /finish で送り、サーバーが FINISHED を確認したことと
  // 保存内容のバイト長・ダイジェストが一致することを検証する。
  async finish(
    identity: ToolResultExpectedIdentity,
    envelope: ToolResultEnvelope,
  ): Promise<void> {
    const grant = this.grants.get(identity.executionCallId);
    if (!grant || grant.binding['captureId'] !== identity.captureId)
      throw new Error('Original publication grant changed.');
    const bytes = Buffer.from(JSON.stringify(envelope));
    const client = this.clients.get(identity.executionCallId);
    if (!client) throw new Error('Original publication client is missing.');
    const receipt = await client.operation('/finish', 'finish', bytes, {
      'Content-Type': 'application/json',
    });
    const terminal = record(receipt['terminal']);
    if (
      receipt['producerPhase'] !== 'FINISHED' ||
      terminal['byteLength'] !== bytes.length ||
      terminal['digest'] !== createHash('sha256').update(bytes).digest('hex')
    )
      throw new Error('Publication finish was not confirmed.');
  }

  // 【補足】公開許可インストール用の内部ルートを Express に登録する。マネージドランタイム認証
  // （authorizeManagedRuntime）と JSON ボディ上限を通した後に install() を呼ぶ。admissionOpen が false
  // （受付終了）または検証失敗時は、詳細を返さず 409 managed_tool_publication_conflict を返す。
  registerInstallRoute(
    app: Application,
    boot: ManagedContextBoot,
    admissionOpen: () => boolean = () => true,
  ): void {
    app.post(
      PUBLICATION_INSTALL_ROUTE.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(boot),
      managedRuntimeJsonBody(PUBLICATION_INSTALL_ROUTE.requestBodyLimitBytes),
      (req: Request, res: Response) => {
        try {
          if (!admissionOpen())
            throw new Error('Publication admission is sealed.');
          this.install(req.body, boot);
          res.json({
            protocolVersion: 3,
            publication: 'managed-tool-publication/1',
            installed: true,
          });
        } catch {
          res.status(409).json({
            code: 'managed_tool_publication_conflict',
            error: 'Publication installation conflicts.',
          });
        }
      },
      handleManagedRuntimeJsonError,
    );
  }
}

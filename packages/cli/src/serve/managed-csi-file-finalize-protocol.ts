/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI ファイルワーカー退役時の「finalize（確定）」プロトコルの
// リクエスト組み立て・検証と、コントロールプレーン（セッションストア）への問い合わせを担う。
// 退役は 2 段階で進む:
//   1. operation 'observe'（pre-cut）: ワーカーが受付を封鎖し、凍結候補の在庫を返す。
//   2. operation 'finalize'（確定）: コントロールプレーンに保存された「アプリケーションカット
//      （application cut）」が pre-cut 観測結果のハッシュと一致することを確認してから後片付けする。
// 呼び出し元: managed-csi-file-worker.ts の CSI_FILE_FINALIZE_PATH ルート
// （readCsiFileFinalizeRequest / requireSavedCsiApplicationCut）。boot v6 のときだけ有効。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CSI_FILE_FINALIZATION_FORMAT,
  parseManagedCsiFileJson,
  type ManagedCsiFileBoot,
} from './managed-csi-file-envelope.js';
import { createManagedContextAttestationResponse } from './managed-context-envelope.js';
import type {
  ManagedCsiMountReceipt,
  ManagedCsiPodIdentity,
} from './managed-csi-envelope.js';

// 【補足】finalize ルートのパスと、そのレスポンス（凍結在庫 JSON）のサイズ上限 32 MiB。
export const CSI_FILE_FINALIZE_PATH =
  '/internal/managed-runtime/csi/v2/finalize';
export const CSI_FILE_FINALIZE_LIMIT = 32 * 1024 * 1024;

// 【補足】finalize リクエストの可変部分。observe のときは frozenRequestSha256 / cutSha256 が null、
// finalize のときは両方とも 16 進 64 桁の SHA-256 文字列でなければならない（csiFileFinalizeRequest で検証）。
export interface CsiFileFinalizeOperation {
  readonly operation: 'observe' | 'finalize';
  readonly retirementId: string;
  readonly preparedCommitSha256: string;
  readonly frozenRequestSha256: string | null;
  readonly cutSha256: string | null;
}

// 【補足】JSON 値を正規化（canonical）した文字列の SHA-256（16 進）を返す。
// オブジェクトのキーをソートして再帰的に直列化するので、キー順序に依存しない安定したダイジェストになる。
// JSON.stringify が undefined を返す値（関数・undefined・Symbol）は表現できないので例外。
// 用途: boot 文書のダイジェスト（bootSha256）や、ワーカーリクエストのダイジェスト（workerRequestSha256）。
export function csiFinalizationDigest(value: unknown): string {
  const canonical = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(canonical).join(',')}]`;
    if (item !== null && typeof item === 'object')
      return `{${Object.keys(item)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${canonical((item as Record<string, unknown>)[key])}`,
        )
        .join(',')}}`;
    const encoded = JSON.stringify(item);
    if (encoded === undefined)
      throw new Error('Invalid CSI finalization value.');
    return encoded;
  };
  return createHash('sha256').update(canonical(value)).digest('hex');
}

// 【補足】ワーカー側が「受け取るべき」finalize リクエストの完全な期待値を組み立てる。
// boot が v6 でなければ未対応として拒否。retirementId は UUID、preparedCommitSha256 は 16 進 64 桁、
// operation ごとのハッシュ有無（上記インターフェースの説明）を検証する。
// 戻り値には boot・identity・context・インストール済み context・storage・pod・mount レシートが
// すべて含まれ、リクエストがこのワーカーのこの状態に向けたものかを丸ごと照合できる。
export function csiFileFinalizeRequest(
  boot: ManagedCsiFileBoot,
  installedContext: Record<string, unknown>,
  pod: ManagedCsiPodIdentity,
  mount: ManagedCsiMountReceipt,
  operation: CsiFileFinalizeOperation,
) {
  if (boot.version !== 6 || boot.finalization !== CSI_FILE_FINALIZATION_FORMAT)
    throw new Error('The original worker does not support CSI finalization.');
  if (
    typeof operation.retirementId !== 'string' ||
    typeof operation.preparedCommitSha256 !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      operation.retirementId,
    ) ||
    !/^[0-9a-f]{64}$/.test(operation.preparedCommitSha256) ||
    (operation.operation !== 'observe' && operation.operation !== 'finalize') ||
    (operation.operation === 'observe'
      ? operation.frozenRequestSha256 !== null || operation.cutSha256 !== null
      : typeof operation.frozenRequestSha256 !== 'string' ||
        typeof operation.cutSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(operation.frozenRequestSha256) ||
        !/^[0-9a-f]{64}$/.test(operation.cutSha256))
  )
    throw new Error('Invalid CSI finalization operation.');
  return {
    format: CSI_FILE_FINALIZATION_FORMAT,
    bootSha256: csiFinalizationDigest(boot),
    identity: boot.identity,
    context: createManagedContextAttestationResponse(boot.context),
    installedContext,
    storage: boot.storage,
    pod,
    mount,
    operation: operation.operation,
    retirementId: operation.retirementId,
    preparedCommitSha256: operation.preparedCommitSha256,
    frozenRequestSha256: operation.frozenRequestSha256,
    cutSha256: operation.cutSha256,
  };
}

// 【補足】受信したリクエスト本文を検証する。本文から可変部分を取り出して期待値を再構築し、
// 受信値と深く等しい（余計なキーもなく全フィールド一致）場合のみ受理する。
// structuredClone で深いコピーを返し、受信オブジェクトとの共有参照を断つ。
export function readCsiFileFinalizeRequest(
  value: unknown,
  boot: ManagedCsiFileBoot,
  installedContext: Record<string, unknown>,
  pod: ManagedCsiPodIdentity,
  mount: ManagedCsiMountReceipt,
): ReturnType<typeof csiFileFinalizeRequest> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid CSI finalization request.');
  const raw = value as CsiFileFinalizeOperation;
  const expected = csiFileFinalizeRequest(
    boot,
    installedContext,
    pod,
    mount,
    raw,
  );
  if (!isDeepStrictEqual(value, expected))
    throw new Error('Original CSI finalization identity conflicts.');
  return structuredClone(expected);
}

// 【補足】コントロールプレーンのセッションストアに POST し、確定してよいという権限
// （cut authority）が保存済みかを確認する。手順:
//   1. boot.authority.origin の .../csi-retirement:worker-authority に、テナント ID と Bearer トークン付きで
//      リクエストを送る（リダイレクト禁止、15 秒タイムアウト）。
//   2. ステータス 200・圧縮なし・no-store・application/json 以外は拒否。
//   3. 本文をストリームで読み、16 KiB を超えたら中断（巨大レスポンス対策）。
//   4. 本文が期待する cut authority 文書（retirementId・各ハッシュ・pre-cut 観測ハッシュ・
//      リクエスト自体のダイジェスト）と完全一致しなければ拒否。
// 一致しない場合は例外を投げ、呼び出し側（finalize ルート）は確定処理を行わない。
export async function requireSavedCsiApplicationCut(
  boot: ManagedCsiFileBoot,
  request: ReturnType<typeof csiFileFinalizeRequest>,
  preCutObservationSha256: string,
): Promise<void> {
  if (boot.version !== 6 || request.operation !== 'finalize')
    throw new Error('Original CSI cut authority is unavailable.');
  const response = await fetch(
    `${boot.authority.origin}/internal/managed-session-store/v1/sessions/${encodeURIComponent(boot.identity.sessionId)}/csi-retirement:worker-authority`,
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${boot.context.token}`,
        'X-Qwen-Tenant-Id': boot.context.tenantId,
        'content-type': 'application/json',
        'cache-control': 'no-store',
      },
      body: JSON.stringify(request),
    },
  );
  if (
    response.status !== 200 ||
    response.headers.get('content-encoding') !== null ||
    response.headers.get('cache-control') !== 'no-store' ||
    response.headers.get('content-type')?.split(';')[0].trim() !==
      'application/json'
  )
    throw new Error('Original CSI cut authority is unavailable.');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Original CSI cut authority is unavailable.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > 16 * 1024)
        throw new Error('CSI cut authority exceeds its bound.');
      chunks.push(next.value);
    }
  } finally {
    // 【補足】途中で打ち切った場合も含め、ストリームを確実に解放する。
    await reader.cancel();
    reader.releaseLock();
  }
  const actual = parseManagedCsiFileJson(Buffer.concat(chunks), 16 * 1024);
  if (
    !isDeepStrictEqual(actual, {
      format: 'qwen-csi-application-cut-authority/1',
      retirementId: request.retirementId,
      preparedCommitSha256: request.preparedCommitSha256,
      frozenRequestSha256: request.frozenRequestSha256,
      cutSha256: request.cutSha256,
      preCutObservationSha256,
      workerRequestSha256: csiFinalizationDigest(request),
    })
  )
    throw new Error('Saved original CSI cut conflicts.');
}

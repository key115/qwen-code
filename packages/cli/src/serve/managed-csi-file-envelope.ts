/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI ファイルワーカー（プロトコル 'managed-csi/2'）向けの JSON 文書
// （boot v4〜v6、ready、context ラッパー、attest、drain）の型定義・解析・検証。
// 'managed-csi/1'（managed-csi-envelope.ts）の検証ロジックを再利用し、identity（プロファイル・
// セッション ID・ケイパビリティダイジェスト）を加えた v2 形式を v1 形式に変換してから検証する。
// 主な利用元: managed-csi-file-worker.ts（boot 解析・各 HTTP ルート）、
// managed-csi-file-history-protocol.ts / managed-csi-file-finalize-protocol.ts /
// managed-csi-native-readback.ts（parseManagedCsiFileJson による JSON 厳格解析）。
import { isDeepStrictEqual } from 'node:util';
import { parseManagedSessionRecordJson } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  createManagedCsiAttestationRequest,
  MANAGED_CSI_PROTOCOL,
  parseManagedCsiBoot,
  parseManagedCsiDrainRequest,
  validateManagedCsiAttestationResponse,
  type ManagedCsiBoot,
  type ManagedCsiPodIdentity,
  type ManagedCsiStorage,
} from './managed-csi-envelope.js';
import {
  createManagedContextReady,
  type ManagedContextBoot,
  type ManagedContextReady,
} from './managed-context-envelope.js';
import {
  matchesCsiFilesProfile,
  type CsiFilesProfile,
} from './managed-csi-file-profile.js';
import { resolveManagedRuntimeBrokerBaseUrl } from './managed-runtime-broker-url.js';

// 【補足】プロトコル名・内部 HTTP パスの接頭辞・退役確定（finalization）形式の識別子。
// MANAGED_CSI_FILE_ROUTES は認証ゲートやルート一覧に使う POST ルートの宣言（不変配列）。
export const MANAGED_CSI_FILE_PROTOCOL = 'managed-csi/2';
export const MANAGED_CSI_FILE_PREFIX = '/internal/managed-runtime/csi/v2';
export const CSI_FILE_FINALIZATION_FORMAT = 'qwen-csi-file-finalize/1';
export const MANAGED_CSI_FILE_ROUTES = Object.freeze(
  ['context-attest', 'context', 'attest', 'drain'].map((name) =>
    Object.freeze({
      method: 'POST',
      path: `${MANAGED_CSI_FILE_PREFIX}/${name}`,
    }),
  ),
);

export interface ManagedCsiFileIdentity {
  readonly profile: CsiFilesProfile;
  readonly sessionId: string;
  readonly capabilityDigest: string;
}

interface ManagedCsiFileBootFields {
  readonly type: 'boot';
  readonly managedCsi: typeof MANAGED_CSI_FILE_PROTOCOL;
  readonly identity: ManagedCsiFileIdentity;
  readonly context: ManagedContextBoot;
  readonly storage: ManagedCsiStorage;
}

// 【補足】boot v5 以降で指定される「ネイティブ権限サーバー（authority）」の接続先。
// origin は正規化済みの URL オリジン（readManagedCsiNativeAuthority で検証）。
export interface ManagedCsiNativeAuthority {
  readonly protocolVersion: 1;
  readonly origin: string;
}

// 【補足】交差型（&）と判別可能ユニオン（discriminated union）の組み合わせ。共通フィールドに加え、
// version の値で追加フィールドが決まる:
//   v4: 追加なし / v5: authority あり / v6: authority + finalization あり。
// boot.version === 6 と判定すれば TypeScript が自動で finalization の存在を推論する
// （Java の sealed interface + パターンマッチに近い）。
export type ManagedCsiFileBoot = ManagedCsiFileBootFields &
  (
    | { readonly version: 4 }
    | { readonly version: 5; readonly authority: ManagedCsiNativeAuthority }
    | {
        readonly version: 6;
        readonly authority: ManagedCsiNativeAuthority;
        readonly finalization: typeof CSI_FILE_FINALIZATION_FORMAT;
      }
  );

// 【補足】ワーカー起動完了時に親プロセスへ返す ready 文書。version は boot と同じ値を返す。
export interface ManagedCsiFileReady {
  readonly type: 'ready';
  readonly version: 4 | 5 | 6;
  readonly managedCsi: typeof MANAGED_CSI_FILE_PROTOCOL;
  readonly identity: ManagedCsiFileIdentity;
  readonly context: ManagedContextReady;
}

// 【補足】CSI ファイル系の JSON バイト列を厳格に解析する共通関数。
//   1. バイト長が limit を超えたら拒否。
//   2. 不正 UTF-8 を拒否し、parseManagedSessionRecordJson で共通検証（重複キー等）。
//   3. reviver で数値を「安全な整数（2^53 未満）かつ元の表記が 0 または先頭 0 なしの 10 進整数」に限定
//      （小数・指数表記・-0 などを排除し、表記ゆれでダイジェストが変わる事故を防ぐ）。
export function parseManagedCsiFileJson(
  bytes: Uint8Array,
  limit: number,
): unknown {
  if (bytes.byteLength > limit) throw new Error('Invalid CSI file JSON.');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  parseManagedSessionRecordJson(text, limit);
  return JSON.parse(
    text,
    (_key: string, value: unknown, context?: { source?: string }) => {
      if (
        typeof value === 'number' &&
        (!Number.isSafeInteger(value) ||
          context?.source === undefined ||
          !/^(?:0|[1-9][0-9]*)$/.test(context.source))
      )
        throw new Error('Invalid CSI file JSON.');
      return value;
    },
  ) as unknown;
}

// 【補足】boot v4/v5/v6 文書を解析する。呼び出し元: managed-csi-file-worker.ts の起動処理。
// 手順:
//   1. version を先読みして、期待するキー集合（authority / finalization の有無）を決める。
//   2. context / storage は v3 形式（parseManagedCsiBoot）に詰め替えて既存ロジックで検証。
//   3. identity はプロファイルとダイジェストの整合、sessionId が UUID（バージョン 1〜8、
//      バリアント 8/9/a/b）であること、context が 'session' 分離かつ同じダイジェストであることを確認。
//   4. version に応じた不変オブジェクトを返す。失敗はすべて固定メッセージの Error。
export function parseManagedCsiFileBoot(value: unknown): ManagedCsiFileBoot {
  try {
    const authorityBoot =
      value !== null &&
      typeof value === 'object' &&
      'version' in value &&
      (value.version === 5 || value.version === 6);
    const finalizationBoot = authorityBoot && value.version === 6;
    const boot = closed(value, [
      ...(authorityBoot ? ['authority'] : []),
      'context',
      ...(finalizationBoot ? ['finalization'] : []),
      'identity',
      'managedCsi',
      'storage',
      'type',
      'version',
    ]);
    const identity = closed(boot['identity'], [
      'capabilityDigest',
      'profile',
      'sessionId',
    ]);
    const data = parseManagedCsiBoot({
      type: 'boot',
      version: 3,
      managedCsi: MANAGED_CSI_PROTOCOL,
      context: boot['context'],
      storage: boot['storage'],
    });
    if (
      boot['type'] !== 'boot' ||
      (boot['version'] !== 4 && !authorityBoot) ||
      (finalizationBoot &&
        boot['finalization'] !== CSI_FILE_FINALIZATION_FORMAT) ||
      boot['managedCsi'] !== MANAGED_CSI_FILE_PROTOCOL ||
      !matchesCsiFilesProfile(
        identity['profile'],
        identity['capabilityDigest'],
      ) ||
      typeof identity['sessionId'] !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        identity['sessionId'],
      ) ||
      data.context.isolationClass !== 'session' ||
      data.context.capabilityDigest !== identity['capabilityDigest']
    )
      throw new Error();
    const fields: ManagedCsiFileBootFields = {
      type: 'boot' as const,
      managedCsi: MANAGED_CSI_FILE_PROTOCOL,
      identity: Object.freeze(identity) as unknown as ManagedCsiFileIdentity,
      context: data.context,
      storage: data.storage,
    };
    return finalizationBoot
      ? Object.freeze({
          ...fields,
          version: 6 as const,
          authority: readManagedCsiNativeAuthority(boot['authority']),
          finalization: CSI_FILE_FINALIZATION_FORMAT,
        })
      : authorityBoot
        ? Object.freeze({
            ...fields,
            version: 5 as const,
            authority: readManagedCsiNativeAuthority(boot['authority']),
          })
        : Object.freeze({ ...fields, version: 4 as const });
  } catch {
    throw new Error('Managed CSI file boot document is invalid.');
  }
}

// 【補足】authority.origin が「正規形の URL オリジン」であることを厳格に確認する。
// 拒否する例: パスや末尾スラッシュ付き（url.origin と不一致）、Punycode（xn--）を含むホスト名、
// 大文字や不正文字を含むホスト名、TLD が数字始まりのドメイン（IPv4 表記以外）、ポート 0。
// ホスト名の解釈ずれ（IDN 偽装や数値ホスト）による接続先すり替えを防ぐ目的と考えられる【推測】。
// URL の解決自体は managed-runtime-broker-url.ts の resolveManagedRuntimeBrokerBaseUrl() に委ねる。
export function readManagedCsiNativeAuthority(
  value: unknown,
): ManagedCsiNativeAuthority {
  const authority = closed(value, ['origin', 'protocolVersion']);
  const origin = authority['origin'];
  if (
    authority['protocolVersion'] !== 1 ||
    typeof origin !== 'string' ||
    origin.length > 2048
  )
    throw new Error('Managed CSI authority origin is invalid.');
  const url = resolveManagedRuntimeBrokerBaseUrl(origin);
  const hostname = url.hostname;
  if (
    url.origin !== origin ||
    /(^|\.)xn--/.test(hostname) ||
    (!hostname.startsWith('[') &&
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(
        hostname,
      )) ||
    (!hostname.startsWith('[') &&
      hostname.includes('.') &&
      !/^\d+\.\d+\.\d+\.\d+$/.test(hostname) &&
      !/^[a-z]/.test(hostname.split('.').at(-1) ?? '')) ||
    (url.port !== '' && Number(url.port) === 0)
  )
    throw new Error('Managed CSI authority origin is not canonical.');
  return Object.freeze({ protocolVersion: 1, origin });
}

// 【補足】v2 の boot を、managed-csi-envelope.ts の検証関数が受け付ける v3（managed-csi/1）形式へ変換する。
function dataBoot(boot: ManagedCsiFileBoot): ManagedCsiBoot {
  return {
    type: 'boot',
    version: 3,
    managedCsi: MANAGED_CSI_PROTOCOL,
    context: boot.context,
    storage: boot.storage,
  };
}

export function createManagedCsiFileReady(
  boot: ManagedCsiFileBoot,
  port: number,
): ManagedCsiFileReady {
  return Object.freeze({
    type: 'ready',
    version: boot.version,
    managedCsi: MANAGED_CSI_FILE_PROTOCOL,
    identity: boot.identity,
    context: createManagedContextReady(boot.context, port),
  });
}

// 【補足】context ルートのレスポンス本体を identity 付きの v2 ラッパーで包む（ジェネリクス T は中身の型）。
// readManagedCsiFileContext はその逆で、受信したラッパーの identity を検証して中身を取り出す。
export function wrapManagedCsiFileContext<T>(
  boot: ManagedCsiFileBoot,
  context: T,
) {
  return Object.freeze({
    protocolVersion: 2,
    managedCsi: MANAGED_CSI_FILE_PROTOCOL,
    identity: boot.identity,
    context,
  });
}

export function readManagedCsiFileContext(
  value: unknown,
  boot: ManagedCsiFileBoot,
): unknown {
  const body = closed(value, [
    'context',
    'identity',
    'managedCsi',
    'protocolVersion',
  ]);
  checkIdentity(body, boot);
  return body['context'];
}

// 【補足】v1 の attest リクエストに protocolVersion: 2・managedCsi・identity を上書き/追加した期待値。
// validateManagedCsiFileAttestationRequest はこれとの深い等価比較（isDeepStrictEqual）で検証する。
export function createManagedCsiFileAttestationRequest(
  boot: ManagedCsiFileBoot,
) {
  return {
    ...createManagedCsiAttestationRequest(dataBoot(boot)),
    protocolVersion: 2,
    managedCsi: MANAGED_CSI_FILE_PROTOCOL,
    identity: boot.identity,
  };
}

export function validateManagedCsiFileAttestationRequest(
  value: unknown,
  boot: ManagedCsiFileBoot,
): void {
  if (!isDeepStrictEqual(value, createManagedCsiFileAttestationRequest(boot)))
    throw new Error('CSI file identity conflicts.');
}

// 【補足】attest レスポンスの検証。identity を確認・除去したうえで v1 形式に戻し、
// validateManagedCsiAttestationResponse（マウント証明の詳細検証）に委ねる。
// `const { identity: _identity, ...data } = body` は分割代入の残余（rest）構文で、identity 以外を data に集める。
export function validateManagedCsiFileAttestationResponse(
  value: unknown,
  boot: ManagedCsiFileBoot,
  pod: ManagedCsiPodIdentity,
): void {
  const body = closed(value, [
    'context',
    'identity',
    'managedCsi',
    'mount',
    'pod',
    'protocolVersion',
    'storage',
  ]);
  checkIdentity(body, boot);
  const { identity: _identity, ...data } = body;
  validateManagedCsiAttestationResponse(
    { ...data, protocolVersion: 1, managedCsi: MANAGED_CSI_PROTOCOL },
    dataBoot(boot),
    pod,
  );
}

// 【補足】drain リクエストの解析。attest と同様に identity を検証・除去して v1 形式に戻し、
// parseManagedCsiDrainRequest（managed-csi-envelope.ts）に委ねる。
// 呼び出し元: managed-csi-file-worker.ts の drain ルート。
export function readManagedCsiFileDrain(
  value: unknown,
  boot: ManagedCsiFileBoot,
  pod: ManagedCsiPodIdentity,
) {
  const body = closed(value, [
    'context',
    'identity',
    'managedCsi',
    'operation',
    'pod',
    'protocolVersion',
    'retirementId',
    'storage',
  ]);
  checkIdentity(body, boot);
  const { identity: _identity, ...data } = body;
  return parseManagedCsiDrainRequest(
    { ...data, protocolVersion: 1, managedCsi: MANAGED_CSI_PROTOCOL },
    dataBoot(boot),
    pod,
  );
}

// 【補足】v2 ラッパーの共通検証: protocolVersion 2、プロトコル名、identity が boot と深く等しいこと。
function checkIdentity(
  body: Record<string, unknown>,
  boot: ManagedCsiFileBoot,
): void {
  if (
    body['protocolVersion'] !== 2 ||
    body['managedCsi'] !== MANAGED_CSI_FILE_PROTOCOL ||
    !isDeepStrictEqual(body['identity'], boot.identity)
  )
    throw new Error('CSI file identity conflicts.');
}

// 【補足】キー集合の完全一致を確認し、浅いコピーを返す（managed-csi-envelope.ts の closed() と
// 異なり、元オブジェクトではなくコピーを返す点に注意）。keys はソート済みで渡す前提。
function closed(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !isDeepStrictEqual(Object.keys(value).sort(), keys)
  )
    throw new Error();
  return { ...value };
}

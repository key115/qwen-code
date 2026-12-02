/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness がターンの途中状態を復旧（recovery）するために
// resource ストアへ保存する JSON レコード（承認待ちの継続・モデルリクエスト・ターン後片付け）を
// 検証付きで読み込み、その中に含まれる他リソースへの永続参照（durable ref）を列挙する。
// 主な呼び出し元:
// - packages/core/src/managed-runtime/managed-session-resource-references.ts
//   （参照グラフをたどって到達可能なリソースを集める処理）
// - packages/core/src/managed-runtime/http-managed-session-store.ts（リソース種別・サイズ上限の判定と参照の列挙）
// - packages/cli/src/serve/hosted-harness-session/workspace-restore.ts（ワークスペース復元時の参照検証）
// - packages/cli/src/serve/hosted-approval-continuation.ts / hosted-model-recovery.ts /
//   hosted-turn-cleanup.ts（各レコードの本体を読み出す側）
import {
  assertManagedSessionDurableRef,
  assertManagedSessionKey,
  assertManagedSessionStableId,
  parseManagedSessionRecordJson,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
  type ManagedSessionKey,
} from './managed-session-records.js';

// 【補足】このファイルの parse 対象となる「Hosted 復旧リソース」の種別（ManagedSessionDurableRef.kind）。
// 呼び出し側は `HOSTED_RECOVERY_RESOURCE_KINDS.has(ref.kind)` で、参照先をこのファイルの関数で
// 解析すべきかどうかを判定する。
export const HOSTED_RECOVERY_RESOURCE_KINDS = new Set([
  'hosted-approval-continuation',
  'hosted-model-request',
  'hosted-turn-cleanup',
]);

// 【補足】'hosted-model-request' レコードの最大バイト数（32 MiB）。【推測】モデルへのリクエスト本体は
// 会話履歴を丸ごと含み得るため大きい。それ以外の復旧レコードは下の関数で 64 KiB に制限される。
// http-managed-session-store.ts（種別ごとのサイズ上限）、packages/cli/src/serve/hosted-harness-model.ts
// （書き込み時）と hosted-model-recovery.ts（読み込み時）でも参照される。
export const HOSTED_MODEL_REQUEST_BYTES = 32 * 1024 * 1024;

// 【補足】復旧リソースのバイト列を JSON として解析し、最低限の形を検証して返す。
// 引数:
// - bytes: resource ストアから読んだ生バイト列（UTF-8 の JSON）
// - expectedKey: 指定すると、レコード内の sessionKey がこのセッションと一致することを確認する
//   （別セッションのレコードを誤って取り込むのを防ぐ）。参照列挙のみが目的の呼び出しでは省略される。
// - kind: リソース種別。'hosted-model-request' のときだけサイズ上限を 32 MiB に広げる。
// 検証内容（失敗時は ManagedSessionRecordError を投げる）:
// 1. サイズ上限・重複キー禁止付きで JSON を解析（parseManagedSessionRecordJson）
// 2. プレーンなオブジェクトであり、スキーマ版 `v` が 1 であること
// 3. sessionKey と promptId が正しい形式であること
// 4. expectedKey 指定時はテナント/ワークスペース/セッションがすべて一致すること
// 戻り値は検証済みの JSON オブジェクト（各フィールドの詳細な検証は呼び出し側の責務）。
export function parseHostedRecoveryResource(
  bytes: Buffer,
  expectedKey?: ManagedSessionKey,
  kind?: string,
): Record<string, ManagedSessionJsonValue> {
  const value = parseManagedSessionRecordJson(
    bytes.toString('utf8'),
    kind === 'hosted-model-request' ? HOSTED_MODEL_REQUEST_BYTES : 64 * 1024,
  );
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value['v'] !== 1
  )
    throw new ManagedSessionRecordError('Invalid Hosted recovery resource.');
  const key = assertManagedSessionKey(
    value['sessionKey'],
    'Hosted recovery sessionKey',
  );
  assertManagedSessionStableId(value['promptId'], 'Hosted recovery promptId');
  if (
    expectedKey &&
    (key.tenantId !== expectedKey.tenantId ||
      key.workspaceId !== expectedKey.workspaceId ||
      key.sessionId !== expectedKey.sessionId)
  )
    throw new ManagedSessionRecordError(
      'Hosted recovery resource names another Session.',
    );
  return value;
}

// 【補足】復旧レコード本体から、他リソースへの永続参照（ManagedSessionDurableRef）をすべて取り出す。
// 参照が置かれ得る場所は固定で、トップレベルの 5 フィールド（definitionRef 等）と、
// `calls` 配列の各要素の inputRef / definitionRef。
// 同じ resourceId が複数回現れた場合は 1 件にまとめるが、kind・スキーマ版・サイズ・ダイジェストの
// いずれかが食い違えば参照の矛盾（conflict）として ManagedSessionRecordError を投げる。
// 用途: 参照グラフをたどって到達可能なリソースを確定する（復元時の検証やリソース保持判定）。
// 呼び出し元: managed-session-resource-references.ts、cli の workspace-restore.ts など。
export function hostedRecoveryReferences(
  value: unknown,
): ManagedSessionDurableRef[] {
  // 【補足】resourceId をキーにした Map で重複を除く（挿入順が保たれるので戻り値の順序も安定）。
  const refs = new Map<string, ManagedSessionDurableRef>();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const body = value as Record<string, unknown>;
  // 【補足】flatMap で「値があるフィールドだけ」を配列に集める（空配列を返すと要素が消える）。
  // 値の形式チェックは後段の assertManagedSessionDurableRef でまとめて行う。
  const pending: unknown[] = [
    'definitionRef',
    'rootSnapshotRef',
    'assistantRef',
    'inputRef',
    'continuationRef',
  ].flatMap((field) => (body[field] ? [body[field]] : []));
  if (Array.isArray(body['calls']))
    for (const call of body['calls']) {
      if (!call || typeof call !== 'object') continue;
      const member = call as Record<string, unknown>;
      // 【補足】ここでは存在チェックをしないため、calls の要素に inputRef/definitionRef が欠けていると
      // undefined が pending に入り、下の assertManagedSessionDurableRef で例外になる（両方必須という扱い）。
      pending.push(member['inputRef'], member['definitionRef']);
    }
  for (const item of pending) {
    const ref = assertManagedSessionDurableRef(
      item as ManagedSessionJsonValue,
      'Hosted recovery reference',
    );
    const previous = refs.get(ref.resourceId);
    if (
      previous &&
      (previous.kind !== ref.kind ||
        previous.schemaVersion !== ref.schemaVersion ||
        previous.byteLength !== ref.byteLength ||
        previous.digest !== ref.digest)
    )
      throw new ManagedSessionRecordError(
        'Hosted recovery references conflict.',
      );
    refs.set(ref.resourceId, ref);
  }
  return [...refs.values()];
}

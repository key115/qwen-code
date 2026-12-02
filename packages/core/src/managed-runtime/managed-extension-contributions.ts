/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { ManagedPackageContributions } from '../extension/managed-package.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// 【補足】このファイルの役割: マネージドセッションに導入された拡張機能（extension）の
// 「貢献物（contributions: コマンド・スキル・エージェント等をまとめた ManagedPackageContributions）」を
// セッションのリソースストア（ManagedSessionResourceStore）へ永続化し、読み戻すためのヘルパー。
// JSON を 64 KiB ごとのパート（part）に分割して個別に publish し、最後にパート参照の一覧と
// 全体の SHA-256 ダイジェストを持つ「マニフェスト」を publish する 2 段構成になっている。
// 主な呼び出し元:
// - packages/cli/src/serve/hosted-extension-session.ts（publish / read の両方）
// - packages/cli/src/serve/hosted-harness-session/session-open.ts（セッション再開時の read）

// 【補足】PART_BYTES は 1 パートの最大サイズ（64 KiB）、MAX_BYTES は contributions 全体の上限（2 MiB）。
// 2 MiB / 64 KiB = 32 なので、読み込み側のパート数上限 32 と対応している。
const PART_BYTES = 64 * 1024;
const MAX_BYTES = 2 * 1024 * 1024;

// 【補足】contributions を JSON 化して 64 KiB 単位に分割・publish し、
// 最後にマニフェスト（kind / formatVersion / byteLength / digest / parts）を publish する。
// 戻り値はマニフェストの永続参照（ManagedSessionDurableRef）で、呼び出し側はこれを
// 拡張レコード（managed-extension-record.ts の contributionsRef）に保存する。
// `Pick<ManagedSessionResourceStore, 'publish'>` は TypeScript のユーティリティ型で、
// インターフェースから publish メソッドだけを抜き出した型（Java には直接の対応物はない）。
// 必要最小限の依存に絞ることでテスト時のモックを簡単にしている。
export async function publishManagedExtensionContributions(
  resources: Pick<ManagedSessionResourceStore, 'publish'>,
  contributions: ManagedPackageContributions,
): Promise<ManagedSessionDurableRef> {
  const bytes = Buffer.from(JSON.stringify(contributions));
  if (bytes.length > MAX_BYTES)
    throw new Error('Extension contributions exceed 2 MiB.');
  const parts: ManagedSessionDurableRef[] = [];
  // 【補足】await を for ループ内で使うため、パートは順番に（直列で）publish される。
  for (let offset = 0; offset < bytes.length; offset += PART_BYTES)
    parts.push(
      await resources.publish(
        'managed-extension-contributions-part',
        bytes.subarray(offset, offset + PART_BYTES),
      ),
    );
  return resources.publish(
    'managed-extension-contributions',
    Buffer.from(
      JSON.stringify({
        kind: 'managed-extension-contributions',
        formatVersion: 1,
        byteLength: bytes.length,
        digest: digest(bytes),
        parts,
      }),
    ),
  );
}

// 【補足】publishManagedExtensionContributions() の逆操作。検証手順:
// 1. マニフェスト参照自体の kind / schemaVersion / サイズを確認
// 2. マニフェスト本体を読み、長さと SHA-256 ダイジェストが参照と一致するか確認
// 3. マニフェストのキー集合・値の範囲（byteLength 1〜2 MiB、digest は 64 桁 hex、parts 1〜32 個）を厳密に検証
// 4. 各パートを読み、パートごとに長さ・ダイジェストを照合
// 5. 連結後の全体バイト列をマニフェストの byteLength / digest と照合して JSON.parse
// ストレージ上のデータ破損や改ざん、別種のリソースとの取り違えを検出するため、どの段階でも
// 不一致なら例外を投げる（部分的な結果は返さない）。
export async function readManagedExtensionContributions(
  resources: Pick<ManagedSessionResourceStore, 'read'>,
  ref: ManagedSessionDurableRef,
): Promise<ManagedPackageContributions> {
  if (
    ref.kind !== 'managed-extension-contributions' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > PART_BYTES
  )
    throw new Error('Invalid extension contribution reference.');
  const manifestBytes = await resources.read(ref);
  if (
    manifestBytes.length !== ref.byteLength ||
    digest(manifestBytes) !== ref.digest
  )
    throw new Error(
      'Extension contribution manifest does not match its reference.',
    );
  // 【補足】TextDecoder の fatal: true は不正な UTF-8 バイト列で例外を投げる設定
  // （既定では置換文字 U+FFFD に黙って置き換えてしまう）。
  const value: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes),
  );
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid extension contribution manifest.');
  const manifest = value as Record<string, unknown>;
  // 【補足】キーをソートして連結比較することで「余分なキーも欠けたキーも無い」ことを確認している。
  if (
    Object.keys(manifest).sort().join(',') !==
      'byteLength,digest,formatVersion,kind,parts' ||
    manifest['kind'] !== 'managed-extension-contributions' ||
    manifest['formatVersion'] !== 1 ||
    !Number.isSafeInteger(manifest['byteLength']) ||
    Number(manifest['byteLength']) < 1 ||
    Number(manifest['byteLength']) > MAX_BYTES ||
    typeof manifest['digest'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(manifest['digest']) ||
    !Array.isArray(manifest['parts']) ||
    manifest['parts'].length < 1 ||
    manifest['parts'].length > 32
  )
    throw new Error('Invalid extension contribution manifest.');
  const parts: Buffer[] = [];
  for (const value of manifest['parts']) {
    const part = assertManagedSessionDurableRef(
      value as ManagedSessionJsonValue,
      'extension contribution part',
    );
    if (
      part.kind !== 'managed-extension-contributions-part' ||
      part.schemaVersion !== 1 ||
      part.byteLength < 1 ||
      part.byteLength > PART_BYTES
    )
      throw new Error('Invalid extension contribution part.');
    const bytes = await resources.read(part);
    if (bytes.length !== part.byteLength || digest(bytes) !== part.digest)
      throw new Error(
        'Extension contribution part does not match its reference.',
      );
    parts.push(bytes);
  }
  const bytes = Buffer.concat(parts);
  if (
    bytes.length !== manifest['byteLength'] ||
    digest(bytes) !== manifest['digest']
  )
    throw new Error('Extension contributions do not match their manifest.');
  return JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  ) as ManagedPackageContributions;
}

// 【補足】バイト列の SHA-256 を 16 進文字列（64 文字）で返す。整合性チェック用。
function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

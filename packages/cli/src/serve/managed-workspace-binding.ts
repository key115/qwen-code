/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

// TypeScript half of the W0a Workspace binding contract; the Java half is the
// com.alibaba.qwen.code.runtimebroker.managedworkspace package in
// packages/managed-agent-server. The shared fixtures in
// contracts/managed-workspace-binding-v1.fixtures.json keep both byte for
// byte identical. The Runtime worker uses it through the managed-context/1
// envelope.
//
// 日本語
// W0a ワークスペースバインディング契約の TypeScript 側の実装。Java 側は
// packages/managed-agent-server の com.alibaba.qwen.code.runtimebroker.managedworkspace パッケージ。
// 共有フィクスチャ contracts/managed-workspace-binding-v1.fixtures.json により、両者の出力を
// バイト単位で一致させている。Runtime ワーカーは managed-context/1 エンベロープ経由でこれを使う。
//
// 【補足】このファイルの役割: 「どのテナントの、どのワークスペース世代の、どのディレクトリで動くか」という
// バインディング情報を検証し、決定的なバイト列にエンコードして sha256 ダイジェスト（contextDigest）を計算する。
// 主な利用元: managed-context-envelope.ts、managed-workspace-activation.ts（contextDigest の照合）、
// managed-context-worker.ts、hosted-workspace-tool-turn.ts など。

// 【補足】ワークスペースのルートを表す正規形。CONTEXT_BINDING_DOMAIN_TAG はエンコード先頭に置く
// ドメイン分離タグで、他用途のハッシュと衝突しないようにする。
export const WORKSPACE_ROOT = '.';
export const CONTEXT_BINDING_DOMAIN_TAG = 'qwen-managed-context-binding-v1';

const MAXIMUM_CWD_CODE_POINTS = 1024;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const STORAGE_ID_PATTERN = /^[\x21-\x7E]{1,256}$/;
const REFERENCE_PATTERN = /^[\x21-\x7E]{1,512}$/;
const DECIMAL_PATTERN = /^[1-9][0-9]{0,18}$/;
// 【補足】末尾の `n` は BigInt リテラル。JS の Number は 2^53 を超える整数を正確に表せないため、
// 64 ビット値（Java の long 相当）の上限比較には BigInt を使う。
const INT64_MAX = 9223372036854775807n;

// 【補足】cwdRelative が不正なときの例外。code='invalid_cwd' は呼び出し側でエラー応答に使われる。
export class InvalidWorkspaceRelativePathError extends Error {
  readonly code = 'invalid_cwd';

  constructor() {
    super('cwdRelative is not a valid Workspace-relative directory.');
    this.name = 'InvalidWorkspaceRelativePathError';
  }
}

// 【補足】バインディングの全フィールド。並び順がそのままエンコード順（契約順）になる。
export interface ManagedContextBinding {
  readonly tenantId: string;
  readonly workspaceId: string;
  /** Decimal text, so a 64-bit value never passes through Number. （10 進文字列。64 ビット値が Number を経由して精度を失わないようにするため） */
  readonly workspaceGeneration: string;
  readonly storageId: string;
  /** Already in the normal form of normalizeWorkspaceRelativePath. （normalizeWorkspaceRelativePath の正規形になっていること） */
  readonly cwdRelative: string;
  readonly contextConfigRef: string;
  /** Decimal text, at least 1. （10 進数の文字列で、値は 1 以上） */
  readonly contextRevision: string;
}

/**
 * Returns the normal form of a Workspace-relative directory: empty and `.`
 * segments are dropped and nothing else changes. The check is lexical; the
 * Runtime still verifies the directory on disk.
 *
 * 日本語
 * ワークスペース相対ディレクトリの正規形を返す。空セグメントと `.` セグメントを取り除くだけで、
 * それ以外は変更しない。検査は字句的（lexical）なもので、実際のディスク上のディレクトリは Runtime が別途検証する。
 * 【補足】拒否条件: 不正な UTF-16（孤立サロゲート）、1〜1024 コードポイント外、制御文字、
 * バックスラッシュ、絶対パス（先頭 '/'）、`..` セグメント、ドライブ名（`C:` 形式）。
 * いずれもワークスペース外へのパストラバーサル（path traversal）を防ぐため。
 * 例: `a//./b/` → `a/b`、`./` → `.`、`../x` → 例外。
 */
export function normalizeWorkspaceRelativePath(value: string): string {
  if (
    typeof value !== 'string' ||
    value.length > MAXIMUM_CWD_CODE_POINTS * 2 ||
    !isWellFormed(value)
  ) {
    throw new InvalidWorkspaceRelativePathError();
  }
  const codePoints = [...value].length;
  if (
    codePoints < 1 ||
    codePoints > MAXIMUM_CWD_CODE_POINTS ||
    hasControlCharacter(value) ||
    value.includes('\\') ||
    value.startsWith('/')
  ) {
    throw new InvalidWorkspaceRelativePathError();
  }
  const kept: string[] = [];
  for (const segment of value.split('/')) {
    if (segment === '..') {
      throw new InvalidWorkspaceRelativePathError();
    }
    if (segment !== '' && segment !== '.') {
      kept.push(segment);
    }
  }
  const normalized = kept.length === 0 ? WORKSPACE_ROOT : kept.join('/');
  // Checked on the normal form: dropping a leading "." segment would
  // otherwise turn ./C:x into the drive path C:x.
  // 正規形に対して検査する。そうしないと（元の入力で検査すると）、先頭の "." セグメントを取り除いた結果
  // ./C:x がドライブパス C:x に化けてしまうため。
  if (/^[A-Za-z]:/.test(normalized)) {
    throw new InvalidWorkspaceRelativePathError();
  }
  return normalized;
}

/**
 * Encodes each item as a 4-byte big-endian length followed by its UTF-8
 * bytes: the domain tag, then the binding fields in contract order.
 *
 * 日本語
 * 各項目を「4 バイトのビッグエンディアン長 + UTF-8 バイト列」としてエンコードする。
 * 先頭にドメインタグ、続いてバインディングの各フィールドを契約順に並べる。
 * 【補足】長さ接頭辞を付けることで、フィールド境界をずらした別の入力が同じバイト列になる
 * （連結の曖昧さによる衝突）ことを防ぐ。各フィールドは形式検証に通らなければ例外。
 */
export function encodeManagedContextBinding(
  binding: ManagedContextBinding,
): Buffer {
  if (typeof binding !== 'object' || binding === null) {
    throw new Error('Managed context binding is invalid.');
  }
  // Each field is read once, so the value checked is the value encoded.
  // 各フィールドは一度だけ読み出す。これにより検査した値とエンコードする値が必ず同一になる
  // 【補足】（getter 等で読むたびに値が変わる細工されたオブジェクト対策。TOCTOU の回避）。
  const {
    tenantId,
    workspaceId,
    workspaceGeneration,
    storageId,
    cwdRelative,
    contextConfigRef,
    contextRevision,
  } = binding;
  if (
    !matches(IDENTIFIER_PATTERN, tenantId) ||
    !matches(IDENTIFIER_PATTERN, workspaceId) ||
    !isCanonicalDecimal(workspaceGeneration) ||
    !matches(STORAGE_ID_PATTERN, storageId) ||
    !isNormalized(cwdRelative) ||
    !matches(REFERENCE_PATTERN, contextConfigRef) ||
    !isCanonicalDecimal(contextRevision)
  ) {
    throw new Error('Managed context binding is invalid.');
  }
  const items = [
    CONTEXT_BINDING_DOMAIN_TAG,
    tenantId,
    workspaceId,
    workspaceGeneration,
    storageId,
    cwdRelative,
    contextConfigRef,
    contextRevision,
  ];
  const parts: Buffer[] = [];
  for (const item of items) {
    const bytes = Buffer.from(item, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    parts.push(length, bytes);
  }
  return Buffer.concat(parts);
}

/** `sha256:` and the lowercase hex SHA-256 of the encoded binding. （`sha256:` + エンコード済みバインディングの SHA-256 を小文字 16 進で表したもの） */
export function computeManagedContextDigest(
  binding: ManagedContextBinding,
): string {
  return `sha256:${createHash('sha256')
    .update(encodeManagedContextBinding(binding))
    .digest('hex')}`;
}

// 【補足】戻り値型 `value is string` は型ガード（type guard）。true のとき呼び出し側で value が string に絞り込まれる。
/** Whether a value follows the W0a identifier rule, as tenant IDs do. （値がテナント ID と同じ W0a 識別子規則に従うか） */
export function isManagedIdentifier(value: unknown): value is string {
  return matches(IDENTIFIER_PATTERN, value);
}

/** Whether a value is a storage ID under the W0a rule. （値が W0a 規則上のストレージ ID か） */
export function isWorkspaceStorageId(value: unknown): value is string {
  return matches(STORAGE_ID_PATTERN, value);
}

/** Whether a value is canonical decimal text from 1 to 2^63-1. （値が 1〜2^63-1 の正規 10 進文字列か。先頭ゼロ不可） */
export function isCanonicalDecimalText(value: unknown): value is string {
  return isCanonicalDecimal(value);
}

function matches(pattern: RegExp, value: unknown): boolean {
  return typeof value === 'string' && pattern.test(value);
}

function isCanonicalDecimal(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    DECIMAL_PATTERN.test(value) &&
    BigInt(value) <= INT64_MAX
  );
}

function isNormalized(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    return normalizeWorkspaceRelativePath(value) === value;
  } catch {
    return false;
  }
}

// 【補足】encodeURIComponent は孤立サロゲートを含む文字列で URIError を投げるため、
// それを利用して well-formed な UTF-16 かどうかを判定している。
function isWellFormed(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

// Unicode category Cc: C0 controls, DEL and C1 controls.
// Unicode カテゴリ Cc（C0 制御文字、DEL、C1 制御文字）を含むかを判定する。
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      return true;
    }
  }
  return false;
}

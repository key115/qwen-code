/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「リポジトリコンテキスト」（リポジトリ固有のレビュー補助情報）の型・上限値・検証器。
// リポジトリ側のマニフェスト（manifest-repository-context.ts）などの「提供側（provider）」が作った情報を、
// repo-context.ts が計画に書き込み、roster.ts（担当者選定）、agent-prompt.ts（担当者への指示）、
// compose-review.ts（投稿本文）、layer-audit-gate.ts が repositoryContextOf() 経由で読む。
// 読み手はこの値をプロンプトや GitHub 投稿にそのまま埋め込むため、ここでの検証は
// 「信頼できない入力（リポジトリ内のファイル）からの注入・表示偽装」を防ぐセキュリティ境界でもある。

import type { RepositoryContextRoleId } from './agent-briefs.js';
import { isRepositoryContextRoleId } from './agent-briefs.js';

// 【補足】`as const` を付けると型が number ではなくリテラル型 1 になる。
// 下の RepositoryContext.version は `typeof REPOSITORY_CONTEXT_VERSION`（= 1 型）なので、1 以外を代入するとコンパイルエラーになる。
export const REPOSITORY_CONTEXT_VERSION = 1 as const;

// Shared bounds for the context contract and every provider that produces one:
// a provider validator must emit exactly what validateRepositoryContext accepts,
// so both read the same constants instead of keeping lockstep copies that can
// drift. MAX_ARRAY_ITEMS carries headroom over this repository's committed
// review-context manifest, whose merged relatedPaths expansion already
// resolves more files than the old 128 bound allowed — a calibration sitting
// exactly at the repository's own worst case breaks on the next landed file.
// コンテキストの契約と、コンテキストを生成するすべての提供側で共通に使う上限。
// 提供側の検証器は validateRepositoryContext が受け付ける値だけを出す必要があるので、別々のコピーの同期に頼らず同じ定数を読む。
// このリポジトリのマニフェストから統合した relatedPaths の展開結果は以前の上限128をすでに超える。
// 最大実績値に密着させると次にファイルを追加しただけで壊れるため、MAX_ARRAY_ITEMS には余裕を持たせる。
export const MAX_ARRAY_ITEMS = 256;
const MAX_PROVIDER_LENGTH = 64;
export const MAX_LABEL_LENGTH = 120;
export const MAX_TOKEN_LENGTH = 160;
export const MAX_PATH_LENGTH = 512;
export const MAX_NOTE_LENGTH = 512;

/**
 * Fail-closed ceiling on a single identity read. An identity file is a small
 * marker or manifest; a multi-megabyte one is an attacker payload whose cost
 * lands in `JSON.parse` BEFORE any schema validation can reject it (the
 * parse runs first). Both the worktree reader (stat size) and the parser
 * (content length) enforce this, symmetric in both modes. One megabyte is
 * far beyond any honest manifest and far below the heap damage a
 * near-push-limit file demonstrably causes.
 */
// 識別ファイル1件の読み取り上限。
// 通常は小さなマーカーかマニフェストであり、数メガバイトの入力では、先に動く JSON.parse がスキーマ検証で拒否できる前に負荷を負う。
// 作業ツリーの読み取り側は stat のサイズを、解析側は内容の長さを調べ、両モードで同じ制限を課す。
// 1 MB は通常のマニフェストより十分大きく、プッシュ上限に近いファイルで実際にヒープに影響が出る大きさより十分小さい。
export const MAX_IDENTITY_BYTES = 1024 * 1024;

// 【補足】検証済みのリポジトリコンテキスト。配列はすべてソート済み・重複なし（validateRepositoryContext が保証）。
// domains: 関係する領域名、relatedPaths: 併せて読むべきファイル、recommendedTests: 推奨テスト、
// requiredAgents: 必ず起動するレビュー担当の役割 ID、unverifiedDimensions/verificationNotes: 未検証の観点と検証メモ。
export interface RepositoryContext {
  version: typeof REPOSITORY_CONTEXT_VERSION;
  provider: string;
  label: string;
  domains: string[];
  relatedPaths: string[];
  recommendedTests: string[];
  requiredConfigurations: string[];
  requiredAgents: RepositoryContextRoleId[];
  unverifiedDimensions: string[];
  verificationNotes: string[];
}

export interface RepositoryContextPlan {
  repositoryContext?: unknown;
}

export interface RepositoryContextProviderInput {
  worktree: string;
  changedPaths: string[];
  /**
   * Read an identity file the provider keys on. The content is identical in
   * every mode — CRLF normalised to LF, surrounding whitespace trimmed — so a
   * provider that exact-compares a marker file gets the same value in a pull
   * request review (read from the trusted merge base) and a local one (read
   * from the worktree). `null` means the file is absent; a read failure
   * THROWS, fail-closed, so a broken read cannot pose as "not this
   * repository".
   */
  // 提供側がリポジトリの識別に使うファイルを読む。
  // CRLF を LF にそろえ、前後の空白を削るので、マーカーを完全一致で比較する場合も、信頼するマージベースから読むPRレビューと、作業ツリーから読むローカルレビューで同じ値になる。
  // null はファイルがない場合だけを表す。
  // 読み取り失敗は例外にして、別リポジトリと誤認しないようにする。
  readIdentityFile(relativePath: string): string | null;
}

// 【補足】提供側のインターフェース。該当リポジトリでなければ null を返す（Java の Strategy パターンに近い）。
export interface RepositoryContextProvider {
  provide(input: RepositoryContextProviderInput): RepositoryContext | null;
}

// 【補足】許可するキーの一覧（ソート済み）。未知のキー・欠けたキーがあれば検証で拒否する（厳密なスキーマ）。
const CONTEXT_KEYS = [
  'version',
  'provider',
  'label',
  'domains',
  'relatedPaths',
  'recommendedTests',
  'requiredConfigurations',
  'requiredAgents',
  'unverifiedDimensions',
  'verificationNotes',
].sort();

const SAFE_PROVIDER = /^[a-z0-9][a-z0-9._-]*$/;

// Unicode bidi directional formatting code points render attacker-controlled
// text in a different order than its bytes, and the zero-width characters
// here hide content the eye never sees (trojan-source class display
// spoofing). A manifest entry carrying one survives the provider and is
// rendered intact into the posted review body and every reviewer prompt, so
// the validator rejects them. Zero-width JOINERS (0x200C/0x200D) stay
// allowed: they carry emoji ZWJ sequences and several living scripts, and
// neither reorder nor hide on their own.
// Unicode の双方向テキストの方向制御文字は、バイト順と違う順序で文字を表示させる。
// ここで対象とするゼロ幅文字は内容を目視できなくする。
// マニフェストにあるとレビューの投稿本文と全担当のプロンプトへそのまま届き、表示の偽装につながるため、検証器で拒否する。
// ただし U+200C と U+200D は許可する。
// 絵文字の ZWJ シーケンスや現用の複数の文字体系で使い、これら単独では順序を変えたり内容を隠したりしない。
const SPOOFING_FORMAT_CODE_UNITS = (code: number): boolean =>
  code === 0x61c ||
  code === 0x200b ||
  code === 0x200e ||
  code === 0x200f ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069) ||
  code === 0xfeff;

// 【補足】C0/C1 制御文字、行区切り U+2028/U+2029、上記の表示偽装文字を 1 つでも含めば false。
// charCodeAt は UTF-16 のコード単位を返すので、サロゲートペア（絵文字など）は個別の単位として調べられるが、いずれも禁止範囲外なので許可される。
export function isControlFree(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      SPOOFING_FORMAT_CODE_UNITS(code)
    ) {
      return false;
    }
  }
  return true;
}

// 【補足】localeCompare ではなく UTF-16 コード単位順で比較する。実行環境のロケールに依存せず、どこで実行しても同じ並び順になる。
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isSortedUnique(values: readonly string[]): boolean {
  return values.every(
    (value, index) => index === 0 || compareText(values[index - 1], value) < 0,
  );
}

// 【補足】リポジトリ外を指しうるパスを拒否する（パストラバーサル対策）。
// 絶対パス、Windows のドライブ指定（C: など）、バックスラッシュ、空セグメント・`.`・`..` を含むものは不可。
export function isSafeRepositoryRelativePath(path: string): boolean {
  const segments = path.split('/');
  return (
    path.length > 0 &&
    path.length <= MAX_PATH_LENGTH &&
    isControlFree(path) &&
    !path.startsWith('/') &&
    !/^[A-Za-z]:/.test(path) &&
    !path.includes('\\') &&
    segments.every(
      (segment) => segment !== '' && segment !== '.' && segment !== '..',
    )
  );
}

/**
 * Bounded, non-empty, control-character-free string. `prefix` names the owner
 * of the field in the error (`repositoryContext.` for the wire format, the
 * manifest's own wording for manifest parsing), so one validator serves both
 * without their bounds drifting apart.
 */
// 所定の長さ内で、空でなく、制御文字のない文字列を検証する。
// prefix はエラーで示す項目の所属で、転送形式なら repositoryContext.、マニフェストの解析ならその形式の言い回しを使う。
// 同じ検証器で両者の上限をそろえる。
// 【補足】戻り値型 `asserts value is string` は TypeScript の「アサーション関数」。
// 例外を投げずに戻れば、呼び出し側では value が string 型に絞り込まれる（Java にはない、型ガードの一種）。
export function validateBoundedString(
  value: unknown,
  field: string,
  maxLength: number,
  prefix: string,
  pattern?: RegExp,
): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    !isControlFree(value) ||
    (pattern !== undefined && !pattern.test(value))
  ) {
    throw new Error(`${prefix}${field} is invalid`);
  }
}

/** Item-shape half of {@link validateBoundedString}; ordering is the caller's. */
// validateBoundedString のうち、個々の項目の形を検証する部分。
// 順序は呼び出し側が検証する。
export function validateBoundedStringArray(
  value: unknown,
  field: string,
  maxLength: number,
  prefix: string,
  pattern?: RegExp,
): asserts value is string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_ARRAY_ITEMS ||
    value.some(
      (item) =>
        typeof item !== 'string' ||
        item.length === 0 ||
        item.length > maxLength ||
        !isControlFree(item) ||
        (pattern !== undefined && !pattern.test(item)),
    )
  ) {
    throw new Error(`${prefix}${field} is invalid`);
  }
}

/** Validate repository context before any downstream consumer trusts it. */
// 後段がリポジトリコンテキストを利用する前に検証する。
export function validateRepositoryContext(value: unknown): RepositoryContext {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('repositoryContext must be an object');
  }
  // 【補足】検証手順: (1) プレーンなオブジェクトか → (2) キー集合が CONTEXT_KEYS と完全一致か → (3) version →
  // (4) 各フィールドの長さ・文字種・ソート/一意性 → (5) relatedPaths の安全性 → (6) requiredAgents の役割 ID。
  // どれかに違反すれば例外を投げる（fail-closed）。
  const context = value as Record<string, unknown>;
  const keys = Object.keys(context).sort();
  if (
    keys.length !== CONTEXT_KEYS.length ||
    keys.some((key, index) => key !== CONTEXT_KEYS[index])
  ) {
    throw new Error('repositoryContext has unknown or missing fields');
  }
  if (context['version'] !== REPOSITORY_CONTEXT_VERSION) {
    throw new Error('unsupported repositoryContext version');
  }

  const prefix = 'repositoryContext.';
  // The wire format every downstream consumer trusts is deterministic by
  // construction: sorted and unique. Providers earn that shape on the way in
  // (the manifest provider sorts and dedupes); the validator enforces it.
  // 後段が信頼する転送形式は、ソート済みで重複がなく、順序が一意に定まる。
  // 提供側がこの形式を作り（マニフェスト提供側はソートと重複除去を行う）、検証器が条件を強制する。
  const requireSortedUnique = (values: readonly string[], field: string) => {
    if (!isSortedUnique(values)) {
      throw new Error(`${prefix}${field} must be sorted and unique`);
    }
  };

  validateBoundedString(
    context['provider'],
    'provider',
    MAX_PROVIDER_LENGTH,
    prefix,
    SAFE_PROVIDER,
  );
  validateBoundedString(context['label'], 'label', MAX_LABEL_LENGTH, prefix);
  for (const field of [
    'domains',
    'recommendedTests',
    'requiredConfigurations',
  ] as const) {
    validateBoundedStringArray(context[field], field, MAX_TOKEN_LENGTH, prefix);
    requireSortedUnique(context[field], field);
  }
  validateBoundedStringArray(
    context['relatedPaths'],
    'relatedPaths',
    MAX_PATH_LENGTH,
    prefix,
  );
  requireSortedUnique(context['relatedPaths'], 'relatedPaths');
  if (
    context['relatedPaths'].some((path) => !isSafeRepositoryRelativePath(path))
  ) {
    throw new Error('repositoryContext.relatedPaths contains an unsafe path');
  }
  // requiredAgents carries no token pattern: the role allow-list membership
  // check below is strictly tighter than any shape check.
  // requiredAgents は役割の許可リストへの所属を下で検証する。
  // その方が形式だけを調べるどのパターンより厳しいので、トークンのパターンは設けない。
  validateBoundedStringArray(
    context['requiredAgents'],
    'requiredAgents',
    MAX_TOKEN_LENGTH,
    prefix,
  );
  requireSortedUnique(context['requiredAgents'], 'requiredAgents');
  if (
    context['requiredAgents'].some((role) => !isRepositoryContextRoleId(role))
  ) {
    throw new Error(
      'repositoryContext.requiredAgents contains an unsupported role',
    );
  }
  for (const field of ['unverifiedDimensions', 'verificationNotes'] as const) {
    validateBoundedStringArray(context[field], field, MAX_NOTE_LENGTH, prefix);
    requireSortedUnique(context[field], field);
  }

  return context as unknown as RepositoryContext;
}

// 【補足】計画にコンテキストがなければ null、あれば読むたびに検証し直してから返す。
// 【推測】計画ファイルはディスク上で書き換えられうるため、読み手側でも信頼せずに検証する設計と思われる。
export function repositoryContextOf(
  plan: RepositoryContextPlan,
): RepositoryContext | null {
  if (plan.repositoryContext === undefined) return null;
  return validateRepositoryContext(plan.repositoryContext);
}

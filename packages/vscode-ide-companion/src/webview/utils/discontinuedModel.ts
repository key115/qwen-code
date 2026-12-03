/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Discontinued-model detection for the ACP `availableModels` payload.
 *
 * The ACP server emits each model id wrapped as `${modelId}(${authType})`,
 * e.g. `qwen3-coder-plus(qwen-oauth)`. Runtime model snapshots are additionally
 * prefixed with `$runtime|${authType}|`, so the wrapped form becomes
 * `$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)`.
 *
 * This helper mirrors the encoding contract used by the CLI's
 * `acpModelUtils.ts` and the discontinued check in the CLI's `ModelDialog`.
 * Keep these two files in sync when the encoding evolves.
 *
 * 日本語
 * ACP の `availableModels` ペイロードに含まれる「提供終了（discontinued）モデル」を判定する。
 *
 * ACP サーバーは各モデル ID を `${modelId}(${authType})` という形で包んで送ってくる。
 * 例: `qwen3-coder-plus(qwen-oauth)`。ランタイムモデルのスナップショット（runtime snapshot）には
 * さらに `$runtime|${authType}|` が前置されるので、包まれた形は
 * `$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)` になる。
 *
 * このヘルパーは CLI の `acpModelUtils.ts` で使われるエンコード規約と、CLI の `ModelDialog` にある
 * 提供終了チェックをなぞっている。エンコード方式が変わるときはこの 2 ファイルと同期させること。
 */

// 【補足】このファイルの役割: Qwen OAuth 無料枠（2026-04-15 に提供終了）のモデルを UI 上で
// 「(Discontinued)」と表示したり、選択をブロックしたりするための判定ロジック。
// 主な呼び出し元: webview/providers/WebViewProvider.ts（モデル切り替え要求時に isDiscontinuedModel で拒否）、
// webview/EmbeddedApp.tsx（選択可能なモデルの絞り込み）。

// Local copy of core's RUNTIME_SNAPSHOT_PREFIX: the webview bundle marks core
// external (see esbuild.js), so it can't import it. A test pins them equal.
// core の RUNTIME_SNAPSHOT_PREFIX のローカルコピー。webview バンドルは core を external 扱いにしている
// （esbuild.js 参照）ため import できない。両者が等しいことはテストで固定している。
export const RUNTIME_PREFIX = '$runtime|';

/** Auth type marker for the (now-discontinued) Qwen OAuth free tier. （提供終了した Qwen OAuth 無料枠を表す認証種別のマーカー） */
export const QWEN_OAUTH_AUTH_TYPE = 'qwen-oauth';

/** User-facing strings for the discontinued state (English-only — webview has no i18n runtime). */
// 提供終了状態でユーザーに見せる文言（英語のみ。webview には i18n の実行時機構が無いため）。
// 【補足】`as const` を付けると各プロパティが readonly かつ文字列リテラル型になる（Java の static final 定数に近い）。
export const DISCONTINUED_MESSAGES = {
  badge: '(Discontinued)',
  description: 'Discontinued — switch to Coding Plan or API Key',
  blockedError:
    'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.',
} as const;

// 【補足】parseAcpModelId の戻り値の型。ACP 形式のモデル ID を分解した結果を表す。
export interface ParsedAcpModelId {
  /** Model id with the trailing `(authType)` marker stripped. （末尾の `(authType)` を取り除いたモデル ID） */
  baseModelId: string;
  /** Auth type extracted from the trailing `(authType)` marker, or `undefined` if none. （末尾の `(authType)` から取り出した認証種別。無ければ `undefined`） */
  authType?: string;
  /** True when the id starts with `$runtime|` (cached-token snapshot). （ID が `$runtime|` で始まる＝キャッシュ済みトークンのスナップショットなら true） */
  isRuntime: boolean;
}

/**
 * Parse an ACP-formatted model id into its components.
 *
 * Returned `baseModelId` may still contain `$runtime|` prefix to preserve the
 * caller's original snapshot id; only the trailing auth-type wrapper is removed.
 *
 * 日本語
 * ACP 形式のモデル ID を構成要素に分解する。
 * 返す `baseModelId` には、呼び出し元の元のスナップショット ID を保つため `$runtime|` 接頭辞が残る場合がある。
 * 取り除くのは末尾の認証種別ラッパーだけ。
 * 【補足】例:
 * - `qwen3-coder-plus(qwen-oauth)` → { baseModelId: 'qwen3-coder-plus', authType: 'qwen-oauth', isRuntime: false }
 * - `$runtime|qwen-oauth|m(qwen-oauth)` → { baseModelId: '$runtime|qwen-oauth|m', authType: 'qwen-oauth', isRuntime: true }
 * - `gpt-4o`（括弧なし）→ { baseModelId: 'gpt-4o', isRuntime: false }
 */
export function parseAcpModelId(modelId: string): ParsedAcpModelId {
  const trimmed = modelId.trim();
  const isRuntime = trimmed.startsWith(RUNTIME_PREFIX);

  // Anchored trailing `(authType)` — only matches the very end so model labels
  // containing `(...)` mid-string are safe (the encoding always appends
  // `(authType)` last).
  // 末尾に固定した `(authType)` だけを対象にする。文字列の途中に `(...)` を含むモデル名でも安全
  // （エンコードでは `(authType)` が必ず最後に付くため）。
  // 【補足】条件は「最後の ')' が文字列末尾にあり、その前に '(' がある」こと。
  const closeIdx = trimmed.lastIndexOf(')');
  const openIdx = trimmed.lastIndexOf('(');
  if (openIdx >= 0 && closeIdx === trimmed.length - 1 && openIdx < closeIdx) {
    const authType = trimmed.slice(openIdx + 1, closeIdx);
    const baseModelId = trimmed.slice(0, openIdx);
    return { baseModelId, authType, isRuntime };
  }

  return { baseModelId: trimmed, isRuntime };
}

/**
 * Returns true when the model id refers to a non-runtime Qwen OAuth registry
 * entry, matching the CLI's discontinued rule.
 *
 * Runtime snapshots from existing cached tokens are intentionally excluded so
 * already-authenticated sessions keep working until the server rejects them.
 *
 * 日本語
 * モデル ID がランタイムではない Qwen OAuth の登録モデルを指すとき true を返す（CLI の提供終了判定と同じ規則）。
 *
 * 既存のキャッシュ済みトークンから作られたランタイムスナップショットは意図的に除外する。
 * これにより、すでに認証済みのセッションはサーバーに拒否されるまで使い続けられる。
 * 【補足】typeof チェックは、型上は string でも実行時に ACP 由来の不正値が来る可能性に備えた防御。
 */
export function isDiscontinuedModel(modelId: string): boolean {
  if (typeof modelId !== 'string' || modelId.length === 0) {
    return false;
  }
  const parsed = parseAcpModelId(modelId);
  return parsed.authType === QWEN_OAUTH_AUTH_TYPE && !parsed.isRuntime;
}

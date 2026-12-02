/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

export const CUSTOM_API_KEY_ENV_PREFIX = 'QWEN_CUSTOM_API_KEY_';

/**
 * Derive the env-var key that holds the API token for a custom provider.
 *
 * The readable part (`PROTOCOL_NORMALIZED_URL`) is kept for human eyeballing
 * of settings.json, but URL normalization is lossy — `api.example.com`,
 * `api-example.com`, and `api_example.com` all collapse to
 * `API_EXAMPLE_COM`. A 12-hex-char (48-bit) suffix derived from a SHA-256
 * of the canonicalized (protocol, baseUrl) pair disambiguates structurally
 * distinct endpoints so configuring one custom provider can't silently
 * overwrite another's API key. 48 bits gives ~280 trillion values — well
 * past the point where an attacker controlling a user-typed URL could
 * realistically collide an existing entry to redirect an API key write,
 * while still keeping the env var name pasteable into a dashboard.
 *
 * Existing explicit envKey references are preserved on reconnect. This
 * function chooses the credential reference for new model routes.
 *
 * 日本語
 * カスタムプロバイダーの API トークンを保持する環境変数の名前を求めます。
 * settings.json を人が見て分かるように `PROTOCOL_NORMALIZED_URL` の読みやすい部分を残します。ただし、URL の正規化では情報が失われ、`api.example.com`、`api-example.com`、`api_example.com` はすべて `API_EXAMPLE_COM` になります。正規化した (protocol, baseUrl) の組の SHA-256 から、16進数12桁（48ビット）の接尾辞を生成します。これにより、構造の異なるエンドポイントを区別し、別のカスタムプロバイダーの API キーを気付かれず上書きすることを防ぎます。48ビットで約280兆通りあり、ユーザーが入力する URL を制御する攻撃者が、既存の項目との衝突を現実的に起こして API キーの書き込み先を変えられる範囲を超えています。環境変数名は管理画面に貼り付けられる長さに収まります。
 * 再接続時は、既存の明示的な envKey 参照を保持します。この関数が認証情報の参照先を選ぶのは、新しいモデルの接続先です。
 */
/**
 * Normalize a string to a `[A-Z0-9_]+` env-var-safe segment without using any
 * `+`-quantified regex. CodeQL flags polynomial regex on user-controlled
 * input even though V8 handles these patterns linearly; a single-pass
 * character scan side-steps both the warning and the (theoretical) worst
 * case. Collapses runs of non-alphanumeric characters to a single `_` and
 * strips leading/trailing underscores.
 *
 * 日本語
 * `+` の量指定子を使う正規表現を使わず、文字列を環境変数名に使える `[A-Z0-9_]+` の区間へ正規化します。V8 はこれらのパターンを線形に処理しますが、CodeQL はユーザーが制御できる入力に対して多項式時間の可能性を警告します。文字列を一度だけ走査することで、警告と理論上の最悪ケースを避けます。英数字以外の連続を1つの `_` にまとめ、先頭と末尾のアンダースコアを取り除きます。
 */
function normalizeEnvSegment(value: string): string {
  const upper = value.trim().toUpperCase();
  let result = '';
  let prevWasUnderscore = false;
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    const isAlphaNum =
      (code >= 65 /* A */ && code <= 90) /* Z */ ||
      (code >= 48 /* 0 */ && code <= 57); /* 9 */
    if (isAlphaNum) {
      result += upper[i];
      prevWasUnderscore = false;
    } else if (!prevWasUnderscore) {
      result += '_';
      prevWasUnderscore = true;
    }
  }
  // Strip leading/trailing underscores.
  //
  // 日本語
  // 先頭と末尾のアンダースコアを取り除きます。
  let start = 0;
  let end = result.length;
  while (start < end && result.charCodeAt(start) === 95 /* _ */) start++;
  while (end > start && result.charCodeAt(end - 1) === 95 /* _ */) end--;
  return result.slice(start, end);
}

/**
 * Strip trailing `/` characters from a URL without a `+`-quantified regex
 * (CodeQL flags `/\/+$/` as polynomial on uncontrolled input). Linear.
 *
 * 日本語
 * URL の末尾の `/` を、`+` の量指定子を使う正規表現なしで取り除きます。CodeQL は制限されていない入力の `/\/+$/` を多項式時間と見なします。この処理は線形時間です。
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* / */) end--;
  return value.slice(0, end);
}

export function generateCustomEnvKey(
  protocol: AuthType,
  baseUrl: string,
): string {
  // Strip trailing slashes before hashing so callers that differ only in
  // that (e.g. .../v1 vs .../v1/) still resolve to the same env-var bucket,
  // preserving the prior implementation's invariant.
  //
  // 日本語
  // ハッシュを計算する前に末尾のスラッシュを除きます。
  // それだけが異なる .../v1 と .../v1/ などが同じ環境変数のグループに解決し、
  // 以前の実装と同じ条件を維持します。
  const canonicalBaseUrl = stripTrailingSlashes(baseUrl.trim());
  const suffix = createHash('sha256')
    .update(`${protocol}\0${canonicalBaseUrl}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase();

  return `${CUSTOM_API_KEY_ENV_PREFIX}${normalizeEnvSegment(
    protocol,
  )}_${normalizeEnvSegment(baseUrl)}_${suffix}`;
}

export const customProvider: ProviderConfig = {
  id: 'custom-openai-compatible',
  label: 'Custom Provider',
  description:
    'Manually connect a local server, proxy, or unsupported provider',
  protocol: AuthType.USE_OPENAI,
  protocolOptions: [
    AuthType.USE_OPENAI,
    AuthType.USE_ANTHROPIC,
    AuthType.USE_GEMINI,
  ],
  baseUrl: undefined,
  envKey: generateCustomEnvKey,
  models: undefined,
  modelNamePrefix: '',
  showAdvancedConfig: true,
  // Detect existing custom entries by our env-key namespace for UI/ACP flows,
  // but merge installs by id+baseUrl so /auth can add another custom model
  // without deleting models from other endpoints or different models on the
  // same endpoint.
  //
  // 日本語
  // UI と ACP のフローでは、独自の環境変数キーの名前空間から既存のカスタム項目を検出します。
  // インストールのマージは ID と baseUrl の組で行うため、/auth でカスタムモデルを追加しても、
  // 別のエンドポイントのモデルや、同じエンドポイントの別モデルを
  // 削除しません。
  ownsModel: (model) =>
    typeof model.envKey === 'string' &&
    model.envKey.startsWith(CUSTOM_API_KEY_ENV_PREFIX),
  mergeModelsByIdentity: true,
  uiGroup: 'custom',
};

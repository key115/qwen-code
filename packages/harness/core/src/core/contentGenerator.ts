/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 認証方式（AuthType）の「既定値」を保持し、設定や環境変数から
// 実際に使う認証方式を決める。AuthType 自体は @qwen-code/resource で定義されており、
// ここでは再エクスポート（re-export）して core 側からも import できるようにしている。
// 既定値はモジュール内の変数（モジュールスコープのシングルトン）で、CLI 起動時に上書きされる。
import { AuthType } from '@qwen-code/resource';

export { AuthType } from '@qwen-code/resource';

/**
 * Product-level fallback used when neither settings nor env select a type.
 * Callers can override it at startup; the CLI sets `qoder-oauth`.
 *
 * 日本語
 * 設定（settings）でも環境変数（env）でも認証方式が選ばれていないときに使う、製品レベルの既定値。
 * 呼び出し側は起動時に上書きでき、CLI は `qoder-oauth` を設定する。
 */
let defaultAuthType: AuthType = AuthType.QODER_BROWSER;

export function setDefaultAuthType(authType: AuthType): void {
  defaultAuthType = authType;
}

/** Product default used when neither settings nor env select a type. （設定・環境変数のどちらでも選ばれていないときの製品既定値を返す） */
export function getDefaultAuthType(): AuthType {
  return defaultAuthType;
}

/**
 * Resolve the effective auth type from settings + environment.
 * Falls back to the product default when no explicit selection exists.
 *
 * 日本語
 * 設定と環境変数から実際に使う認証方式を決める。明示的な選択がなければ製品既定値に戻す。
 *
 * 【注意: 実装との差異】このコメントは resolveEffectiveAuthType() の説明だが、直下にあるのは
 * isAuthType() の定義で、resolveEffectiveAuthType() はその下にある。
 * また実装は環境変数を直接読まず、呼び出し側から渡された selectedType だけを見る。
 * isAuthType() の戻り値型 `value is AuthType` は型ガード（type guard）で、true を返すと
 * 呼び出し側で value が AuthType 型として扱われる（Java の instanceof 後のキャスト省略に近い）。
 */
function isAuthType(value: string): value is AuthType {
  return (Object.values(AuthType) as string[]).includes(value);
}

export function resolveEffectiveAuthType(
  selectedType: AuthType | string | undefined,
): AuthType {
  if (selectedType && isAuthType(selectedType)) {
    return selectedType;
  }
  return defaultAuthType;
}

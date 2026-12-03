/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 機能ゲートの生の設定値（unknown 型。boolean / 数値 / 文字列 / JSON 文字列 / オブジェクト
// のいずれでも届きうる）を安全に解釈する共通パーサー群。解釈できない値は undefined を返し、
// 呼び出し側が「最後に有効だった値（last known-good）」や既定値を維持できるようにするのが共通方針。
// 主な利用元: features/*.ts（autoDream.ts、codeMode.ts、dynamicTurnBudget.ts など）。

// 【補足】有限な数値（または数値として解釈できる非空文字列）を小数点以下切り捨ての整数にする。
// NaN / Infinity / 空文字列 / その他の型は undefined。
export function parseFiniteInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.floor(parsed);
  }
  return undefined;
}

// 【補足】value を [min, max] の範囲に収める。
export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

// 【補足】真偽値として解釈する。boolean、数値 1/0、文字列 'true'/'false'/'1'/'0'（大文字小文字・前後空白を無視）のみ受け付け、
// それ以外は undefined。parseEnabledGateValue() と違い、空文字列は false 扱いしない。
export function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

/**
 * Parse a feature-gate "enabled" value that may arrive as a boolean, a
 * string ('', 'true'/'false', '0'/'1', or a JSON payload), or an object with
 * an `enabled` field. Returns undefined when the value is unparseable so
 * callers can preserve their last known-good state.
 *
 * 日本語
 * 機能ゲートの「有効/無効」値を解釈する。値は boolean、文字列（''、'true'/'false'、'0'/'1'、
 * または JSON ペイロード）、あるいは `enabled` フィールドを持つオブジェクトとして届きうる。
 * 解釈できなければ undefined を返し、呼び出し側が最後に有効だった状態を維持できるようにする。
 * 【補足】処理手順（再帰的）:
 * 1. null/undefined（`== null` は両方に一致する）→ undefined
 * 2. boolean → そのまま
 * 3. 文字列: ''/'false'/'0' → false、'true'/'1' → true、それ以外は JSON.parse して再帰（失敗なら undefined）
 *    例: '{"enabled":true}' → { enabled: true } → enabled を取り出して再帰 → true
 * 4. オブジェクト → enabled プロパティを取り出して再帰。数値など他の型は undefined
 */
export function parseEnabledGateValue(value: unknown): boolean | undefined {
  if (value == null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === '' || normalized === 'false' || normalized === '0') {
      return false;
    }
    if (normalized === 'true' || normalized === '1') return true;
    try {
      return parseEnabledGateValue(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (typeof value !== 'object') return undefined;
  return parseEnabledGateValue((value as Record<string, unknown>)['enabled']);
}

/**
 * Parse a feature-gate value that carries a JSON object payload: either an
 * already-decoded object, or a JSON string to decode. Arrays, null, and
 * anything unparseable return undefined so callers can keep their last
 * known-good state.
 *
 * 日本語
 * JSON オブジェクトのペイロードを持つ機能ゲート値を解釈する。デコード済みのオブジェクトか、
 * デコードすべき JSON 文字列のどちらかを受け付ける。配列・null・解釈不能な値は undefined を返し、
 * 呼び出し側が最後に有効だった状態を維持できるようにする。
 */
export function parseObjectGateValue(
  value: unknown,
): Record<string, unknown> | undefined {
  let decoded = value;
  if (typeof decoded === 'string') {
    const trimmed = decoded.trim();
    if (!trimmed) return undefined;
    try {
      decoded = JSON.parse(trimmed) as unknown;
    } catch {
      return undefined;
    }
  }
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    Array.isArray(decoded)
  ) {
    return undefined;
  }
  return decoded as Record<string, unknown>;
}

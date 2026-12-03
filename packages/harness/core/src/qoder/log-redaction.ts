/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デバッグログに出す文字列からトークン・API キーなどの秘密情報を
// マスク（redact）し、長すぎる場合は切り詰めるユーティリティ。
// - 主な呼び出し元: core/src/provider/impl/customModelProviderConfigLog.ts（プロバイダー設定のログ出力）、
//   core/src/provider/impl/sessionModelSelector.ts（コンパクト用モデル選択失敗時のエラーログ）。
// - qoder/index.ts から redactTextForDebug が再エクスポートされている。
// - これがないと、エラーメッセージやレスポンス本文に含まれた認証情報がログファイルに平文で残る恐れがある。

const REDACTED = '[redacted]';
const DEFAULT_DEBUG_TEXT_LIMIT = 1024;

// 【補足】キー名がこれにマッチする JSON フィールドの値を伏せ字にする（大文字小文字無視の /i）。
// access_token / access-token / accessToken のような表記揺れを [_-]? で吸収している。
const SENSITIVE_FIELD_RE =
  /authorization|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|signature|credential|machine[_-]?(token|code|id)|api[_-]?key/i;

// 【補足】文字列が limit（既定 1024 文字）を超えたら先頭だけ残し "...(truncated)" を付ける。
export function truncateForDebug(
  value: string,
  limit = DEFAULT_DEBUG_TEXT_LIMIT,
): string {
  if (value.length <= limit) {
    return value;
  }
  return `${value.slice(0, limit)}...(truncated)`;
}

// 【補足】任意テキストから秘密情報を伏せ字にしてから切り詰める。手順:
//   1. "Bearer xxxxx" 形式（HTTP Authorization ヘッダーの値）を "Bearer [redacted]" に置換。
//   2. "key": "value" / 'key':'value' 形式の組を正規表現で拾い、key が SENSITIVE_FIELD_RE に
//      マッチするときだけ value を [redacted] に置き換える（それ以外は元の文字列 match のまま）。
//      \1 / \3 は後方参照で、開き引用符と同じ種類の閉じ引用符を要求している。
//   3. truncateForDebug で長さを制限する。
// 例: '{"access_token":"abc","user":"bob"}' → '{"access_token":"[redacted]","user":"bob"}'
// 注意: 引用符付き文字列値のみが対象で、数値値や JSON 以外の形式（key=value）はマスクされない。
export function redactTextForDebug(
  text: string,
  limit = DEFAULT_DEBUG_TEXT_LIMIT,
): string {
  const redacted = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    .replace(
      /(["'])([^"']+)\1\s*:\s*(["'])(.*?)\3/g,
      (match, quote: string, key: string, valueQuote: string) =>
        SENSITIVE_FIELD_RE.test(key)
          ? `${quote}${key}${quote}:${valueQuote}${REDACTED}${valueQuote}`
          : match,
    );
  return truncateForDebug(redacted, limit);
}

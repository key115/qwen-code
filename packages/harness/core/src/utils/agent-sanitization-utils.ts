/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パスワード・API キー・トークン・秘密鍵などの機密情報を、ログやエラー表示から
// 伏せ字（[REDACTED]）にする「無害化（sanitize）」ユーティリティ。
// 主な呼び出し元: agents/subagent-tool.ts、agents/local-agent-runner.ts（サブエージェントのエラー表示）、
// extensions/extension-feature-builder.ts（拡張機能のエラー記録）。
// これが無いと、ツール引数やエラーメッセージに含まれた秘密情報が画面・ログ・LLM のコンテキストに漏れる。

/**
 * Sensitive key patterns used for redaction.
 *
 * 日本語
 * 伏せ字化の対象とする、機密を表すキー名のパターン一覧。
 * 【補足】部分一致で使うため、例えば 'auth' は "oauth_state" や "author" にもマッチする（安全側に倒した設計）。
 */
export const SENSITIVE_KEY_PATTERNS = [
  'password',
  'pwd',
  'apikey',
  'api_key',
  'api-key',
  'token',
  'secret',
  'credential',
  'auth',
  'authorization',
  'access_token',
  'access_key',
  'refresh_token',
  'cookie',
  'passphrase',
  'privatekey',
  'private_key',
  'private-key',
  'secret_key',
  'client_secret',
];

/** Precomputed normalized patterns for sensitive key matching. （機密キー判定用に、区切り文字 - と _ を除去して事前計算したパターン） */
const NORMALIZED_SENSITIVE_KEY_PATTERNS = SENSITIVE_KEY_PATTERNS.map((p) =>
  p.replace(/[-_]/g, ''),
);

/**
 * Returns true if the given key matches a known sensitive key pattern.
 * Handles URL-encoded keys and normalizes separators for comparison.
 *
 * 日本語
 * 指定したキーが既知の機密キーパターンに一致すれば true を返す。
 * URL エンコードされたキーにも対応し、比較前に区切り文字を正規化する。
 * 【補足】例: "X-Api-Key" → "xapikey"（"apikey" を含むので true）、"access%5Ftoken" → デコードして "accesstoken" → true。
 */
export function isSensitiveKey(key: string): boolean {
  let decodedKey = key;
  try {
    decodedKey = decodeURIComponent(key);
  } catch {
    // Ignore decoding errors.
    // （日本語）デコードエラーは無視する（不正な % 表記のときは元のキーのまま判定する）。
  }
  const keyNormalized = decodedKey.toLowerCase().replace(/[-_]/g, '');
  return NORMALIZED_SENSITIVE_KEY_PATTERNS.some((pattern) =>
    keyNormalized.includes(pattern),
  );
}

/**
 * Sanitizes tool arguments by recursively redacting sensitive fields.
 * Supports nested objects and arrays.
 *
 * 日本語
 * ツール引数を再帰的にたどり、機密フィールドを伏せ字にする。
 * ネストしたオブジェクトや配列にも対応する。
 * 【補足】文字列値は sanitizeErrorMessage で中身のパターン検出も行う。元のオブジェクトは変更せず、新しいオブジェクトを返す。
 */
export function sanitizeToolArgs(args: unknown): unknown {
  if (typeof args === 'string') {
    return sanitizeErrorMessage(args);
  }
  if (typeof args !== 'object' || args === null) {
    return args;
  }

  if (Array.isArray(args)) {
    return args.map(sanitizeToolArgs);
  }

  const sanitized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(args)) {
    if (isSensitiveKey(key)) {
      sanitized[key] = '[REDACTED]';
    } else {
      sanitized[key] = sanitizeToolArgs(value);
    }
  }

  return sanitized;
}

/**
 * Sanitizes error messages by redacting potential sensitive data patterns.
 * Uses [^\s'"]+ to catch JWTs, tokens with dots/slashes, and other complex values.
 *
 * 日本語
 * 機密情報らしきパターンを伏せ字にして、エラーメッセージを無害化する。
 * 値の検出には [^\s'"]+ を使い、JWT やドット・スラッシュを含むトークンなど複雑な値も捕まえる。
 * 【補足】処理は 4 段階: 1) PEM ブロック、2) key=value 形式、3) 空白区切りのキーワード、4) 鍵ファイルのパス。
 * 【注意: 実装との差異】現在の実装でクォート無しの値に使っているのは [^\s]+ を基本とするパターン（unquotedValue）で、
 * [^\s'"]+ そのものではない（クォート付きの値は別パターンで扱う）。
 */
export function sanitizeErrorMessage(message: string): string {
  if (!message) return message;

  let sanitized = message;

  // 1. Redact inline PEM content (Safe iterative approach to avoid ReDoS)
  // （日本語）1. インラインの PEM（-----BEGIN ... -----END ...-----）を伏せ字にする
  // （ReDoS: 正規表現の過剰バックトラックによる DoS を避けるため、正規表現でなく indexOf の反復で処理する）
  let startIndex = 0;
  while ((startIndex = sanitized.indexOf('-----BEGIN', startIndex)) !== -1) {
    const endOfBegin = sanitized.indexOf('-----', startIndex + 10);
    if (endOfBegin === -1) {
      break; // No closing dashes for the BEGIN header （BEGIN ヘッダーの閉じダッシュが無い）
    }

    // Find the END header
    // （日本語）END ヘッダーを探す
    const endHeaderStart = sanitized.indexOf('-----END', endOfBegin + 5);
    if (endHeaderStart === -1) {
      break; // No END header found （END ヘッダーが見つからない）
    }

    const endHeaderEnd = sanitized.indexOf('-----', endHeaderStart + 8);
    if (endHeaderEnd === -1) {
      break; // No closing dashes for the END header （END ヘッダーの閉じダッシュが無い）
    }

    // We found a complete block. Replace it.
    // （日本語）完全なブロックが見つかったので置換する。
    const before = sanitized.substring(0, startIndex);
    const after = sanitized.substring(endHeaderEnd + 5);
    sanitized = before + '[REDACTED_PEM]' + after;

    // Resume searching after the redacted block
    // （日本語）伏せ字にしたブロックの直後から検索を再開する
    startIndex = before.length + 14; // length of '[REDACTED_PEM]' （'[REDACTED_PEM]' の文字数）
  }

  // 【補足】伏せ字にする「値」の正規表現（文字列として組み立て、後で RegExp に埋め込む）。
  // - クォート付きの値（"..." / '...'）はクォートの中身ごと
  // - クォート無しの値は空白以外の連続。ただし続く単語が「別の key= / key:」でない限り、空白区切りの続きも値とみなす
  //   （例: "password=my secret phrase user=bob" の "my secret phrase" 部分を伏せる）
  // テンプレートリテラル内の `\\s` は、文字列としては `\s` になる点に注意。
  const unquotedValue = `[^\\s]+(?:\\s+(?![a-zA-Z0-9_.-]+(?:=|:))[^\\s=:<>]+)*`;
  const valuePattern = `(?:"[^"]*"|'[^']*'|${unquotedValue})`;

  // 2. Handle key-value pairs with delimiters (=, :, space, CLI-style --flag)
  // （日本語）2. 区切り文字（=, :, 空白, CLI 形式の --flag）付きのキーと値の組を処理する
  // 【補足】キーの - や _ は、省略・URL エンコード（%2D, %5F）も許すパターンに変換する。
  // 【注意: 実装との差異】正規表現の区切りは : / =（とその URL エンコード）のみで、空白区切りはここでは扱わず手順 3 で処理する。
  // 置換では $1（キーと区切りまで）を残し、値だけを [REDACTED] にする。例: "api_key=abc123" → "api_key=[REDACTED]"
  const urlSafeKeyPatternStr = SENSITIVE_KEY_PATTERNS.map((p) =>
    p.replace(/[-_]/g, '(?:[-_]|%2D|%5F|%2d|%5f)?'),
  ).join('|');

  const keyWithDelimiter = new RegExp(
    `((?:--)?("|')?(${urlSafeKeyPatternStr})\\2\\s*(?:[:=]|%3A|%3D)\\s*)${valuePattern}`,
    'gi',
  );
  sanitized = sanitized.replace(keyWithDelimiter, '$1[REDACTED]');

  // 3. Handle space-separated sensitive keywords (e.g. "password mypass", "--api-key secret")
  // （日本語）3. 空白区切りの機密キーワードを処理する（例: "password mypass", "--api-key secret"）
  // 【補足】誤検出を減らすため、値は 8 文字以上のトークンらしい文字列に限定している。"Authorization: Bearer xxx" も対象。
  const tokenValuePattern = `[A-Za-z0-9._\\-/+=]{8,}`;
  const spaceKeywords = [
    ...SENSITIVE_KEY_PATTERNS.map((p) =>
      p.replace(/[-_]/g, '(?:[-_]|%2D|%5F|%2d|%5f)?'),
    ),
    'bearer',
  ];
  const spaceSeparated = new RegExp(
    `\\b((?:--)?(?:${spaceKeywords.join('|')})(?:\\s*:\\s*bearer)?\\s+)(${tokenValuePattern})`,
    'gi',
  );
  sanitized = sanitized.replace(spaceSeparated, '$1[REDACTED]');

  // 4. Handle file path redaction
  // （日本語）4. ファイルパスの伏せ字化（.key / .pem / .p12 / .pfx など鍵ファイルのパス）
  sanitized = sanitized.replace(
    /((?:[/\\][a-zA-Z0-9_-]+)*[/\\][a-zA-Z0-9_-]*\.(?:key|pem|p12|pfx))/gi,
    '/path/to/[REDACTED].key',
  );

  return sanitized;
}

/**
 * Sanitizes LLM thought content by redacting sensitive data patterns.
 *
 * 日本語
 * LLM の思考（thought）内容から機密データのパターンを伏せ字にする。
 * 【補足】中身は sanitizeErrorMessage と同じ処理。用途を明示するための別名関数。
 */
export function sanitizeThoughtContent(text: string): string {
  return sanitizeErrorMessage(text);
}

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ログ行から認証情報（トークン、API キー、パスワード等）を伏せ字
// （`<redacted>`）に置き換える。子プロセスの stderr やワーカーの診断メッセージがそのまま
// デーモンのログに残ると秘密情報が漏れるため。
// - 呼び出し元: spawnChannel.ts の createStderrForwarder()（子プロセス stderr の転送時）、
//   packages/cli/src/serve/run-qwen-serve.ts、channel-management-service.ts、
//   channel-worker-diagnostics.ts、packages/cli/src/runtime/workspace-remember-errors.ts。
// - 正規表現の `g` フラグは全件置換、`i` は大文字小文字無視。置換文字列の `$1`/`$2` は
//   キャプチャグループ（ヘッダー名など伏せない部分）をそのまま残すための参照。
const REDACTED = '<redacted>';

const CREDENTIAL_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // Bearer tokens (Feishu, Weixin, Daemon SDK).
  // Charset covers RFC 6750 token68 plus base64 (+, /, =, ~, .).
  // 日本語訳: Bearer トークン（Feishu、Weixin、Daemon SDK）。文字集合は RFC 6750 の token68 に
  // base64 の文字（+, /, =, ~, .）を加えたものをカバーする。
  {
    pattern: /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
    replacement: `$1${REDACTED}`,
  },
  // QQ Bot tokens (uses "QQBot" prefix instead of "Bearer")
  // 日本語訳: QQ Bot のトークン（"Bearer" の代わりに "QQBot" 接頭辞を使う）
  {
    pattern: /(QQBot\s+)[A-Za-z0-9._~+/=-]+/gi,
    replacement: `$1${REDACTED}`,
  },
  // Authorization header catch-all (Basic and single-credential schemes).
  // Matches "<scheme> <credential>" (up to 2 tokens). Multi-parameter
  // schemes like Digest are only partially redacted — acceptable since
  // channel SDKs use Bearer/Basic exclusively.
  // Must come after Bearer/QQBot so those get the more specific replacement.
  //
  // 日本語
  // Authorization ヘッダーの包括的な捕捉（Basic や単一の資格情報を持つスキーム）。
  // "<スキーム> <資格情報>"（最大 2 トークン）にマッチする。Digest のような複数パラメータの
  // スキームは部分的にしか伏せられないが、チャネル SDK は Bearer/Basic しか使わないので許容する。
  // Bearer/QQBot がより具体的な置換を受けられるよう、それらの後に置かなければならない。
  {
    pattern: /(Authorization:\s*)\S+(?:\s+\S+)?/gi,
    replacement: `$1${REDACTED}`,
  },
  // DingTalk custom access token header
  // 日本語訳: DingTalk 独自のアクセストークン・ヘッダー
  {
    pattern: /(x-acs-dingtalk-access-token:\s*)\S+/gi,
    replacement: `$1${REDACTED}`,
  },
  // API keys with common prefixes (≥20 chars to avoid false positives on
  // short test fixtures like "sk-test"). Includes hyphens for compound
  // prefixes like sk-proj-, sk-ant-api03-.
  // 日本語訳: よく使われる接頭辞を持つ API キー（"sk-test" のような短いテスト用値での誤検出を
  // 避けるため 20 文字以上）。sk-proj-、sk-ant-api03- のような複合接頭辞のためハイフンも含める。
  {
    pattern: /sk-[a-zA-Z0-9-]{20,}/g,
    replacement: `sk-${REDACTED}`,
  },
  // GitHub / GitLab / Slack tokens.
  // Includes github_pat_ (fine-grained PATs) and ghu_ (app user tokens).
  // Slack tokens use hyphens as separators.
  // The [b]/[p] classes avoid embedding Slack token prefixes that vsce flags.
  //
  // 日本語
  // GitHub / GitLab / Slack のトークン。github_pat_（細粒度 PAT）と ghu_（アプリのユーザー
  // トークン）を含む。Slack のトークンは区切りにハイフンを使う。
  // `[b]`/`[p]` という文字クラスにしているのは、vsce（VS Code 拡張のパッケージャー）が秘密情報と
  // して警告する Slack トークン接頭辞の文字列をソースに直接埋め込まないため。
  {
    pattern:
      /(?:ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[b]-|xox[p]-)[a-zA-Z0-9_-]{20,}/g,
    replacement: REDACTED,
  },
  // AWS access key IDs (permanent AKIA + temporary STS ASIA)
  // 日本語訳: AWS のアクセスキー ID（恒久的な AKIA と、STS の一時的な ASIA）
  {
    pattern: /(?:AKIA|ASIA)[A-Z0-9]{16}/g,
    replacement: REDACTED,
  },
  // Key=value assignments for simple secret names (token=, secret=, etc.)
  // 日本語訳: 単純な秘密情報名への Key=value 形式の代入（token=、secret= など。値が 10 文字以上）
  {
    pattern: /((?:api[_-]?key|token|secret|password|pwd)[_-]?[=:]\s*)\S{10,}/gi,
    replacement: `$1${REDACTED}`,
  },
  // Compound env-var keys ending in _KEY, _TOKEN, _SECRET, or _PASSWORD
  // (e.g. AWS_SECRET_ACCESS_KEY=, QWEN_DAEMON_TOKEN=).
  // Segment lengths are capped to prevent quadratic backtracking on long
  // all-uppercase input.
  //
  // 日本語
  // _KEY、_TOKEN、_SECRET、_PASSWORD で終わる複合的な環境変数名（例: AWS_SECRET_ACCESS_KEY=、
  // QWEN_DAEMON_TOKEN=）。長い全大文字の入力で二次的（quadratic）なバックトラッキングが起きない
  // よう、各セグメントの長さに上限（{0,50}, {1,50}, {0,10}）を設けている（ReDoS 対策）。
  {
    pattern:
      /([A-Z][A-Z0-9]{0,50}(?:_[A-Z0-9]{1,50}){0,10}_(?:KEY|TOKEN|SECRET|PASSWORD)\s*[=:]\s*)\S{10,}/g,
    replacement: `$1${REDACTED}`,
  },
  // JSON-quoted secret fields: "token":"...", "client_secret":"...", etc.
  // Uses an explicit key list to avoid backtracking on quoted content.
  // 日本語訳: JSON で引用符付きの秘密フィールド: "token":"..."、"client_secret":"..." など。
  // 引用符内の内容でバックトラッキングが起きないよう、キー名は明示的な一覧で指定する。
  {
    pattern:
      /("(?:api_key|api-key|apikey|token|secret|password|pwd|access_token|client_secret|app_secret|authorization)"\s*:\s*")[^"]{10,}(")/gi,
    replacement: `$1${REDACTED}$2`,
  },
  // URL-embedded credentials (scheme://user:pass@host)
  // 日本語訳: URL に埋め込まれた資格情報（scheme://user:pass@host）。`@` より前の部分を伏せる。
  {
    pattern: /\b([a-z][a-z0-9+.-]{0,31}:\/\/)(?:[^/\s]+@)+/gi,
    replacement: `$1${REDACTED}@`,
  },
];

/**
 * Redacts credentials from a single log line. Applied per-line by
 * `createStderrForwarder` before writing to the daemon's stderr and log
 * file. The patterns cover Bearer/QQBot tokens, Authorization headers,
 * common API key prefixes, secret env assignments, URL-embedded
 * credentials, and platform-specific headers (DingTalk).
 *
 * Patterns are applied sequentially — earlier, more-specific patterns
 * (Bearer, QQBot) run before the broader Authorization catch-all.
 *
 * 日本語
 * 1 行のログから資格情報を伏せ字にする。デーモンの stderr とログファイルに書き込む前に、
 * `createStderrForwarder` が行ごとに適用する。パターンは Bearer/QQBot トークン、Authorization
 * ヘッダー、一般的な API キー接頭辞、秘密情報の環境変数代入、URL 埋め込みの資格情報、
 * プラットフォーム固有のヘッダー（DingTalk）をカバーする。
 *
 * パターンは順番に適用される — 先に置かれたより具体的なパターン（Bearer、QQBot）が、より広い
 * Authorization の包括パターンより前に実行される。
 * 【補足】createStderrForwarder 以外にも、packages/cli 側の診断メッセージ整形で直接呼ばれている
 * （ファイル冒頭の補足を参照）。完全な秘密検出ではなく、既知の形式を狙ったベストエフォートである。
 */
export function redactLogCredentials(line: string): string {
  let result = line;
  for (const { pattern, replacement } of CREDENTIAL_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Daemon connection config for the daemon-direct architecture (issue #5626).
 *
 * The extension talks directly to a local `qwen serve` daemon instead of a
 * native messaging host. Loopback binds are auth-free so `token` is optional;
 * both fields are overridable via `chrome.storage.local`.
 */

// 【補足】このファイルの役割: Chrome 拡張機能が接続するローカル `qwen serve` デーモンの
// 接続設定（ベース URL と Bearer トークン）を読み書きする。
// （ヘッダー英語説明の訳）issue #5626 の「デーモン直結（daemon-direct）」構成用の設定。
// 拡張機能はネイティブメッセージングホスト（native messaging host）を介さず、ローカルの
// `qwen serve` デーモンと直接通信する。ループバック（127.0.0.1 等）への bind は認証不要なので
// `token` は省略可能で、両フィールドとも `chrome.storage.local` で上書きできる。
// 主な呼び出し元: packages/chrome-extension/src/background/service-worker.ts の
// connect() / start() / キープアライブ用アラーム（chrome.alarms.onAlarm）のリスナー。

// 【補足】TypeScript の interface は Java の interface と違い、実行時には存在しない
// 「オブジェクトの形」の型定義。`token?:` の `?` は省略可能（undefined になりうる）プロパティを表す。
export interface DaemonConfig {
  /** Daemon base URL, e.g. `http://127.0.0.1:4170`. （デーモンのベース URL。例: `http://127.0.0.1:4170`） */
  baseUrl: string;
  /** Bearer token; omitted for loopback (auth-free) daemons. （Bearer トークン。認証不要なループバックのデーモンでは省略される） */
  token?: string;
}

/** `qwen serve`'s default bind (see `qwen serve --port`, default 4170). （`qwen serve` の既定の待ち受けアドレス。`qwen serve --port` を参照、既定ポートは 4170） */
export const DEFAULT_DAEMON_BASE_URL = 'http://127.0.0.1:4170';

// 【補足】chrome.storage.local に保存する際のキー名。値は Partial<DaemonConfig> 形式のオブジェクト。
const STORAGE_KEY = 'qwen.daemon';

// 【補足】次の行は ESLint 向けの宣言で、ブラウザ／拡張機能環境のグローバル変数を未定義エラーにしないためのもの（global 宣言 = 「これらは既に存在する変数」）。
/* global console */

/** Whether a URL points at the local loopback interface. （URL がローカルのループバックインターフェースを指しているかどうか） */
// 【補足】IPv6 のホスト名は URL.hostname で `[::1]` のように角括弧付きになるため、
// 正規表現で前後の `[` `]` を除いてから比較している。URL として解析できない文字列は false（安全側）。
export function isLoopbackUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * Read the daemon config, falling back to the loopback default.
 *
 * The bearer token rides every `/acp` WS handshake and `/health` probe, and
 * background-context fetch/WebSocket are NOT constrained by `host_permissions`.
 * So a tampered `chrome.storage.local.baseUrl` pointing at a remote host would
 * exfiltrate the token on every poll. Fail closed: ignore any non-loopback
 * `baseUrl` (and its token) and use the loopback default instead.
 *
 * 日本語
 * デーモン設定を読み込む。設定がなければループバックの既定値にフォールバックする。
 *
 * Bearer トークンはすべての `/acp` WebSocket ハンドシェイクと `/health` プローブに付与され、
 * しかもバックグラウンドコンテキストの fetch/WebSocket は `host_permissions` の制約を受けない。
 * そのため、`chrome.storage.local` の baseUrl が改ざんされてリモートホストを指すと、ポーリングの
 * たびにトークンが外部へ漏えい（exfiltrate）してしまう。そこでフェイルクローズ（fail closed）とし、
 * ループバック以外の `baseUrl`（とそのトークン）は無視してループバックの既定値を使う。
 *
 * 【補足】`stored?.[STORAGE_KEY] ?? {}` はオプショナルチェーン（null/undefined なら undefined を返す）と
 * Null 合体演算子 `??`（null/undefined のときだけ右辺を使う）の組み合わせ。一方 `trim() || 既定値` は
 * 空文字も偽とみなすため、空白だけの設定値も既定値に置き換わる。
 */
export async function getDaemonConfig(): Promise<DaemonConfig> {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const cfg = (stored?.[STORAGE_KEY] ?? {}) as Partial<DaemonConfig>;
  const baseUrl = cfg.baseUrl?.trim() || DEFAULT_DAEMON_BASE_URL;
  if (!isLoopbackUrl(baseUrl)) {
    console.warn('[DaemonConfig] ignoring non-loopback baseUrl:', baseUrl);
    return { baseUrl: DEFAULT_DAEMON_BASE_URL, token: undefined };
  }
  return { baseUrl, token: cfg.token?.trim() || undefined };
}

/** Persist a partial daemon config override. （デーモン設定の部分的な上書きを永続化する） */
// 【補足】現在の設定（getDaemonConfig() の結果）に引数をスプレッド構文でマージして保存する。
// getDaemonConfig() が非ループバック値を既定値に置き換えるため、保存前の値がそのまま残るとは限らない。
// 【推測】リポジトリ内に本番コードからの呼び出しは見当たらず、テストや将来の設定 UI 向けの API。
export async function setDaemonConfig(
  config: Partial<DaemonConfig>,
): Promise<void> {
  const current = await getDaemonConfig();
  await chrome.storage.local.set({
    [STORAGE_KEY]: { ...current, ...config },
  });
}

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP フック（type: "http" のフック）が呼び出してよい URL かを判定する
// 許可リスト（allowlist）ポリシー。設定の許可パターン（allowedHttpHookUrls 相当）と実際の URL を照合する。
// hookRunner.ts の HTTP フック実行処理が isHttpHookUrlAllowed() を呼び、許可されない URL への送信を止める。
// これが無いと、悪意あるプロジェクト設定のフックが任意の外部サーバーへ会話内容を送信できてしまう（情報漏えい対策）。

import { randomUUID } from 'node:crypto';

// 【補足】正規表現の特殊文字をエスケープする。`*` はワイルドカードとして後で置換するため対象外にしている。

function escapeRegExp(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Match an HTTP hook URL against a settings pattern. `*` is the only wildcard.
 * URL components are compared independently so hostname matching follows DNS
 * semantics (case-insensitive and ignoring a trailing FQDN dot).
 *
 * 日本語
 * HTTP フックの URL を設定のパターンと照合する。ワイルドカードは `*` のみ。
 * URL の各要素（プロトコル・ホスト名・ポート・パス）を個別に比較するので、ホスト名の照合は
 * DNS の意味論に従う（大文字小文字を区別せず、FQDN 末尾のドット `example.com.` も無視する）。
 *
 * 【補足】処理の流れ:
 * 1. パターンが `*` だけなら全許可。対象 URL が URL として解釈できなければ不許可。
 * 2. パターン中の `*` を一意なプレースホルダー文字列に置き換えてから `new URL()` で解析する
 *    （`*` のままだと URL パーサーが受け付けない／エンコードしてしまうため）。
 * 3. ポートが `*`（例: `http://localhost:*`）だと URL として不正なので、`:0` に置き換えて再解析し
 *    wildcardPort フラグを立てる。
 * 4. それでも解析できなければ、文字列全体を正規表現にして保守的に照合する（`*` は `/` を跨がない）。
 * 5. 解析できた場合はプロトコル → ホスト名 → ポート → パス+クエリの順に比較する。
 * 例: パターン `https://*.example.com` は `https://api.example.com/v1/hook` に一致する
 *     （オリジンのみのパターンは全パスに適用されるため）。
 */
export function urlMatchesHttpHookPattern(
  url: string,
  pattern: string,
): boolean {
  if (pattern === '*') return true;

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }

  // A per-match marker keeps literal URL text from being restored as a wildcard.
  // 呼び出しごとにランダムなマーカーを使うことで、URL 中にたまたま同じ文字列があっても
  // それが誤ってワイルドカードに戻されないようにしている。
  const wildcardPlaceholder = `httpwildcard${randomUUID().replaceAll('-', '')}`;
  const placeholderPattern = pattern.replaceAll('*', wildcardPlaceholder);
  let wildcardPort = false;
  let parsedPattern: URL | undefined;

  try {
    parsedPattern = new URL(placeholderPattern);
  } catch {
    const withPlaceholderPort = placeholderPattern.replace(
      new RegExp(`:${wildcardPlaceholder}(?=[/?#]|$)`),
      ':0',
    );
    if (withPlaceholderPort !== placeholderPattern) {
      try {
        parsedPattern = new URL(withPlaceholderPort);
        wildcardPort = true;
      } catch {
        // Fall through to the conservative string matcher below.
        // 下の保守的な文字列照合にフォールバックする。
      }
    }
  }

  if (!parsedPattern) {
    const targetWithoutHash = `${target.protocol}//${target.host}${target.pathname}${target.search}`;
    const escaped = escapeRegExp(pattern).replaceAll('*', '[^/]*');
    return new RegExp(`^${escaped}$`).test(targetWithoutHash);
  }

  const patternProtocol = parsedPattern.protocol.replaceAll(
    wildcardPlaceholder,
    '*',
  );
  if (patternProtocol !== '*:' && patternProtocol !== target.protocol) {
    return false;
  }

  const targetHostname = target.hostname.replace(/\.$/, '').toLowerCase();
  const patternHostname = parsedPattern.hostname
    .replace(/\.$/, '')
    .toLowerCase()
    .replaceAll(wildcardPlaceholder, '*');
  const hostnameRegex = escapeRegExp(patternHostname).replaceAll('*', '[^/]*');
  if (!new RegExp(`^${hostnameRegex}$`).test(targetHostname)) {
    return false;
  }

  if (!wildcardPort && parsedPattern.port !== target.port) {
    return false;
  }

  // An origin-only pattern applies to every path on that origin.
  // オリジン（プロトコル+ホスト+ポート）だけのパターンは、そのオリジン配下の全パスに適用する。
  // 【補足】ただしパターンが `/` で終わる場合（例: `https://a.com/`）はルートパスのみに限定する。
  if (
    (parsedPattern.pathname === '/' || parsedPattern.pathname === '') &&
    parsedPattern.search === '' &&
    !placeholderPattern.endsWith('/')
  ) {
    return true;
  }

  const patternPathAndQuery = (
    parsedPattern.pathname + parsedPattern.search
  ).replaceAll(wildcardPlaceholder, '*');
  const pathRegex = escapeRegExp(patternPathAndQuery).replaceAll('*', '.*');
  return new RegExp(`^${pathRegex}$`).test(target.pathname + target.search);
}

// 【補足】「未設定（undefined）」と「空リスト」で意味が正反対になる点に注意。
// hookRunner.ts の HTTP フック実行処理から、送信前のチェックとして呼ばれる。
/** Undefined means no restriction; an empty list blocks every HTTP hook. （許可パターンが undefined なら制限なし、空配列ならすべての HTTP フックをブロックする） */
export function isHttpHookUrlAllowed(
  url: string,
  allowedPatterns: readonly string[] | undefined,
): boolean {
  return (
    allowedPatterns === undefined ||
    allowedPatterns.some((pattern) => urlMatchesHttpHookPattern(url, pattern))
  );
}

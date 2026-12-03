/**
 * @license
 * Copyright 2025 Alibaba Group Holding Limited. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0
 */

import type { DaemonSessionIssueInfo, DaemonSessionPrInfo } from './types.js';

// 【補足】このファイルの役割:
// セッションに紐付けられた GitHub などの PR（プルリクエスト）/Issue 情報を、デーモンから
// 受け取ったときに検証する実行時ガード（runtime guard）を提供する。
// 主な呼び出し元: daemon/events.ts（セッション PR 更新イベントの検証）、daemon/DaemonClient.ts。
// ネットワーク越しの JSON は TypeScript の型が保証しないため、ここで形と値を確認してから使う。

/** Upper bound for a bound PR URL; generous for enterprise hosts + long paths. （紐付ける PR URL の長さ上限。企業向けホストや長いパスを考慮して余裕を持たせている） */
export const MAX_SESSION_PR_URL_LENGTH = 2048;

/** Issues kept per PR — mirrors the daemon sidecar's per-PR cap. （PR ごとに保持する Issue 数の上限。デーモン側サイドカーの上限と揃えている） */
export const MAX_SESSION_PR_ISSUES = 10;

// Mirrors the bridge's hasControlCharacter (ESLint forbids control-char
// regexes).
//
// 日本語
// ブリッジ側の hasControlCharacter と同じ処理（ESLint が制御文字を含む正規表現を禁止しているため、
// 正規表現ではなく文字コードを 1 文字ずつ調べる）。コード 0〜31 と 127（DEL）が制御文字。
function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

/**
 * PR and issue urls are rendered as link targets, so only http(s) URLs are
 * accepted. The daemon interpolates the url into a stderr audit line —
 * control characters would forge log lines downstream of this gate.
 *
 * 日本語
 * PR/Issue の URL はリンク先として表示されるため、http(s) の URL だけを受け付ける
 * （`javascript:` などの危険なスキームを防ぐ）。デーモンはこの URL を stderr の監査ログ行に
 * 埋め込むので、改行などの制御文字が含まれるとログ行を偽造できてしまう。
 * 【補足】戻り値型 `value is string` は型ガード（type guard）。true を返した後は
 * 呼び出し側で value が string 型として扱える。
 */
function isBindingUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_SESSION_PR_URL_LENGTH &&
    /^https?:\/\//i.test(value) &&
    !hasControlCharacter(value)
  );
}

// 【補足】Issue 1 件の検証: 正の整数の番号、安全な URL、state は未設定か既知の値のみ。
function isDaemonSessionIssueInfo(
  value: unknown,
): value is DaemonSessionIssueInfo {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['number'] === 'number' &&
    Number.isInteger(v['number']) &&
    v['number'] > 0 &&
    isBindingUrl(v['url']) &&
    (v['state'] === undefined ||
      v['state'] === 'open' ||
      v['state'] === 'completed' ||
      v['state'] === 'not_planned')
  );
}

// 【補足】PR 1 件の検証。Issue と同じ条件に加え、issues 配列が上限以下で全要素が妥当であること。
/** Runtime guard for a session PR binding received from the daemon. （デーモンから受け取ったセッション PR 紐付け情報の実行時ガード） */
export function isDaemonSessionPrInfo(
  value: unknown,
): value is DaemonSessionPrInfo {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['number'] === 'number' &&
    Number.isInteger(v['number']) &&
    v['number'] > 0 &&
    isBindingUrl(v['url']) &&
    (v['state'] === undefined ||
      v['state'] === 'open' ||
      v['state'] === 'merged' ||
      v['state'] === 'closed') &&
    (v['issues'] === undefined ||
      (Array.isArray(v['issues']) &&
        v['issues'].length <= MAX_SESSION_PR_ISSUES &&
        v['issues'].every(isDaemonSessionIssueInfo)))
  );
}

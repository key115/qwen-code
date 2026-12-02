/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ブローカー（ワーカーの割り当て等を仲介する
// 制御プレーン側サービス）のベース URL を厳格に検証・正規化する resolveManagedRuntimeBrokerBaseUrl()
// を提供する。設定値の表記揺れを悪用した宛先すり替え（SSRF 等）を防ぐため、
// 「正準形の origin（スキーム + ホスト + ポート）」以外を拒否する。
// 呼び出し元: managed-runtime-broker-client.ts、hosted-workspace-broker.ts、
// hosted-harness-profile.ts、managed-csi-file-envelope.ts。

import { isLoopbackBind } from './loopback-binds.js';

// The Harness and the control-plane preflight both require a canonical
// http(s)://host[:port][/] spelling: no userinfo, query or fragment, no
// dot-segment or extra-slash path, no inet_aton shorthand/octal/hex IPv4,
// and no empty or out-of-range port. WHATWG URL parsing still normalizes
// the host (IPv6 serialization, IDNA) once the spelling is canonical.
//
// 日本語
// Harness と制御プレーンの事前チェック（preflight）は、どちらも正準形の
// http(s)://host[:port][/] 表記を要求する: ユーザー情報（user:pass@）・クエリ・フラグメント不可、
// ドットセグメント（. / ..）や余分なスラッシュを含むパス不可、inet_aton 式の省略形/8進/16進 IPv4
// （例: 127.1、0177.0.0.1、0x7f.0.0.1）不可、空または範囲外のポート不可。
// 表記が正準形であれば、WHATWG URL パーサーによるホストの正規化（IPv6 の直列化、IDNA）は引き続き行われる。
// 【補足】SCHEME はスキーム部分の抽出、CANONICAL は全体形の照合（グループ: 1=スキーム、
// 2=ホスト（[IPv6] または通常ホスト）、3=ポート、4=パス）。
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const CANONICAL =
  /^(https?):\/\/(\[[^\]/?#@\s]+\]|[^:/?#@[\]\s]+)(?::(\d+))?(\/.*)?$/i;
const DECIMAL_OCTET = /^(?:0|[1-9]\d{0,2})$/;
const INVALID = 'Managed Runtime Broker URL is invalid.';
const NOT_ORIGIN = 'Managed Runtime Broker URL must be an HTTP(S) origin.';

function parseOrNull(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

// 【補足】生のホスト表記が、URL パーサーで正規化した hostname と（小文字化以外）同一かを判定する。
// - [IPv6]: 16進・コロン・ドットのみで、コロンを含むこと
// - 末尾ドット（example.com.）や空ラベル（a..b）は拒否
// - 最終ラベルが数字/0x 始まりなら IPv4 とみなし、先頭ゼロなし 10 進 4 オクテットのみ許可
// - それ以外は正規化後と一致すること（パーサーが書き換えるような表記を拒否）
function canonicalHost(rawHost: string, parsedHostname: string): boolean {
  if (rawHost.startsWith('[')) {
    const inner = rawHost.slice(1, -1).toLowerCase();
    return /^[0-9a-f:.]+$/.test(inner) && inner.includes(':');
  }
  const lower = rawHost.toLowerCase();
  if (lower.endsWith('.')) {
    return false;
  }
  const labels = lower.split('.');
  if (labels.some((label) => label.length === 0)) {
    return false;
  }
  const last = labels[labels.length - 1] ?? '';
  // A numeric or hex final label means an IPv4 address: require the full
  // four-octet decimal form without leading zeros.
  // 最終ラベルが数字または16進なら IPv4 アドレスとみなす: 先頭ゼロの無い 10 進 4 オクテットの
  // 完全な形を要求する。
  if (/^\d+$/.test(last) || /^0x[0-9a-f]*$/i.test(last)) {
    return (
      labels.length === 4 &&
      labels.every(
        (octet) => DECIMAL_OCTET.test(octet) && Number(octet) <= 255,
      ) &&
      lower === parsedHostname
    );
  }
  // An xn-- label is left to the URL parser's IDNA, which may keep or refuse
  // it; a kept punycode label still has to match the raw spelling, so a
  // U-label elsewhere in the same host is not smuggled through.
  // xn-- ラベル（punycode）の扱いは URL パーサーの IDNA 処理に任せる（保持も拒否もありうる）。
  // 保持された punycode ラベルも生の表記と一致する必要があるので、同じホストの別の位置に
  // U-label（Unicode 表記のラベル）を紛れ込ませることはできない。
  return lower === parsedHostname;
}

// 【補足】ブローカー URL を検証し、パスを '/' に正規化した URL オブジェクトを返す。手順:
//   1. スキームを抽出。http/https 以外は「origin ではない」エラー（URL として壊れていれば INVALID）
//   2. CANONICAL で全体形を照合し、ポート範囲（1〜65535）を確認
//   3. URL パーサーで解析し、canonicalHost() で表記が正準形か確認
//   4. パスは無しか '/' のみ許可
//   5. http はループバック（localhost/127.0.0.1 等）でのみ許可。それ以外は HTTPS 必須
// 不正な場合は Error を投げる（呼び出し元は設定エラーとして起動を中止する【推測】）。
export function resolveManagedRuntimeBrokerBaseUrl(raw: string): URL {
  const scheme = SCHEME.exec(raw);
  if (!scheme) {
    throw new Error(INVALID);
  }
  const protocol = (scheme[1] ?? '').toLowerCase();
  if (protocol !== 'http' && protocol !== 'https') {
    if (parseOrNull(raw) === null) {
      throw new Error(INVALID);
    }
    throw new Error(NOT_ORIGIN);
  }
  const match = CANONICAL.exec(raw);
  if (!match) {
    throw new Error(INVALID);
  }
  const rawHost = match[2] ?? '';
  const portDigits = match[3];
  const rawPath = match[4];
  if (portDigits !== undefined) {
    const port = Number(portDigits);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(INVALID);
    }
  }
  // Parse first: a host the running parser's IDNA refuses is invalid, not a
  // path problem, and the verdict must not depend on path-before-parse order.
  // 先に解析する: 実行中のパーサーの IDNA が拒否するホストは「無効」であってパスの問題ではない。
  // 判定結果がパス検査と解析の順序に依存してはならない。
  const url = parseOrNull(raw);
  if (url === null) {
    throw new Error(INVALID);
  }
  if (!canonicalHost(rawHost, url.hostname)) {
    throw new Error(INVALID);
  }
  if (rawPath !== undefined && rawPath !== '/') {
    throw new Error(NOT_ORIGIN);
  }
  if (url.protocol === 'http:' && !isLoopbackBind(url.hostname)) {
    throw new Error(
      'Managed Runtime Broker URL must use HTTPS outside the loopback interface.',
    );
  }
  url.pathname = '/';
  return url;
}

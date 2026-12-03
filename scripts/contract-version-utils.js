/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The public Managed Agent contract's version rules, shared by
// check-contract-version.js (one pull request against its base ref) and
// check-contract-open-prs.js (open pull requests against main). Consumers
// key capability detection on info.version, so a document that changed
// without moving the number, or moved it backwards, silently misinforms
// every reader (#13804): both failure modes were caught by a person on
// 2026-10-09, and the stall had already reached main once (#13163).
//
// 日本語
// 公開版 Managed Agent コントラクト（OpenAPI 文書）のバージョン規則をまとめたモジュール。
// check-contract-version.js（1 つの PR をそのベース ref と比較）と
// check-contract-open-prs.js（オープン中の PR を main と比較）の両方から使われる。
// 利用側は info.version を見て機能の有無を判定するため、
// 「文書が変わったのに番号が上がっていない」「番号が下がった」のどちらも、
// 全利用者に誤った情報を黙って伝えてしまう（#13804）。2026-10-09 にこの両方の失敗が
// 人手で見つかり、番号の更新漏れは一度 main まで到達していた（#13163）。
//
// 【補足】このファイルの役割: 上記 2 スクリプトと scripts/package-managed-agent-reference.mjs が
// import する共有ユーティリティ。CI ワークフロー（sdk-java-contract-open-prs.yml、
// release-managed-agent-reference.yml）経由で実行される。

// 【補足】現在のコントラクト文書の場所（contracts サブモジュール配下）。
export const CONTRACT_DOCUMENT =
  'packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json';

// 【補足】モジュール分割前（単一モジュール = monolith 構成）の旧パス。古いベース ref を読むときに使う。
export const CONTRACT_DOCUMENT_MONOLITH =
  'packages/managed-agent-server/src/main/resources/openapi/managed-agent-public-api.openapi.json';

// Open PRs based before the application move still expose the contract here.
// This path is only used to read historical PR heads, never the checkout.
// （アプリケーションの移動より前をベースにしたオープン PR では、コントラクトがまだこの場所にある。
// このパスは過去の PR の head を読むときだけ使い、現在のチェックアウトには使わない。）
export const CONTRACT_DOCUMENT_PREDECESSOR =
  'packages/sdk-java/managed-agent-server/src/main/resources/openapi/managed-agent-public-api.openapi.json';

// The repository's practice is numeric segments joined by dots (1.38.0).
// Anything else cannot be ordered, so it refuses the check wherever it
// appears, on either side of the comparison — and the same refusal is what
// makes a version string safe to echo into a `::error::` command's data,
// whose alphabet this admits.
//
// 日本語
// リポジトリの慣習では、数字のセグメントをドットでつないだ形式（1.38.0）を使う。
// それ以外の形式は大小比較ができないため、比較のどちら側に現れてもチェック自体を拒否する。
// さらにこの拒否があるおかげで、バージョン文字列を GitHub Actions の `::error::`
// ワークフローコマンドのデータ部にそのまま出力しても安全になる（この正規表現が許す文字は
// 数字とドットだけで、コマンドの区切り文字を含み得ないため）。
const VERSION = /^\d+(?:\.\d+)*$/;

export const isVersion = (text) => VERSION.test(text);

// Numeric per segment: 1.9.0 ranks below 1.37.0, a segment missing past
// the shorter length reads as 0 (1.38 equals 1.38.0), and leading zeros
// carry no meaning.
//
// 日本語
// セグメントごとに数値として比較する: 1.9.0 は 1.37.0 より小さい。短い方の足りない
// セグメントは 0 とみなす（1.38 は 1.38.0 と等しい）。先頭のゼロは意味を持たない。
// 【補足】戻り値は Java の Comparator と同じ規約（負: left < right、0: 等しい、正: left > right）。
// 文字列比較だと "1.9" > "1.37" になってしまうため数値化している。
export function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// The version a document's text declares, or a refusal describing why it
// cannot make a comparable claim. The refusal never echoes the document's
// own bytes: a JSON.parse error message can carry them, and callers print
// this where a workflow-command parser decodes.
//
// 日本語
// 文書テキストが宣言しているバージョン、または比較可能な主張ができない理由を表す拒否を返す。
// 拒否メッセージには文書自体のバイト列を決して含めない。JSON.parse のエラーメッセージには
// 文書の中身が含まれ得るうえ、呼び出し元はこの結果をワークフローコマンドのパーサが解釈する
// 場所（GitHub Actions のログ）に出力するため。
// 【補足】戻り値は { version } か { error } のどちらか（Java の Either/Result 型に近い使い方）。
export function documentVersion(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'is not parseable JSON' };
  }
  const version = parsed?.info?.version;
  if (typeof version !== 'string' || !isVersion(version)) {
    return { error: 'declares no numeric-segment info.version' };
  }
  return { version };
}

// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

// A publish dry-run queries the live registry, so it fails whenever the
// packaged version already exists there (registry state after a release,
// not a packaging defect). Only that exact collision is tolerable; every
// other failure (auth, network, tarball content) must keep failing.
//
// 日本語
// publish の dry-run（実際には公開しない試行）は本番のレジストリに問い合わせるため、同じバージョンが既に
// 公開済みだと必ず失敗する（これはリリース後のレジストリの状態であって、パッケージの不備ではない）。
// 許容してよいのはこの「公開済みとの衝突」だけで、それ以外の失敗（認証・ネットワーク・tarball の内容）は失敗のままにする。
//
// 【補足】このファイルの役割: 上記の判定だけを切り出した小さなモジュール。
// 呼び出し元: verify-cua-sdk-package.mjs（パッケージ検証時の npm publish --dry-run の結果判定）。
// scripts/tests/release-workflow.test.js からも import され、判定パターンがテストされている。
const ALREADY_PUBLISHED_PATTERN =
  /You cannot publish over the previously published versions/u

// 【補足】npm の出力テキストに「既に公開済み」のメッセージが含まれていれば true。
export function isAlreadyPublishedDryRunFailure(text) {
  return ALREADY_PUBLISHED_PATTERN.test(text)
}

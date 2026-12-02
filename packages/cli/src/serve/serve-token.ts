/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの HTTP API を保護する Bearer トークンを決定する。
// 優先順位は (1) CLI オプション `--token` → (2) 環境変数 QWEN_SERVER_TOKEN → (3) 自動生成。
// - resolveRemoteServeToken(): packages/cli/src/serve/run-qwen-serve.ts の起動処理から呼ばれ、
//   非ループバック（外部公開）バインドでトークン未指定ならランダムトークンを生成する。
// - resolveServeToken(): packages/cli/src/serve/open-with-auth.ts や managed-web-serve.ts から呼ばれ、
//   生成は行わずオプション/環境変数からトークンを取り出すだけ。
// テストは同ディレクトリの serve-token.test.ts。

import { randomBytes } from 'node:crypto';
import { QWEN_SERVER_TOKEN_ENV } from './channel-worker-env.js';

// 【補足】リモート公開を考慮したトークン解決。
// - optionToken: CLI の `--token` 値（未指定なら undefined）
// - loopback: バインド先が 127.0.0.1 / ::1 等のループバックか。ループバックなら自動生成しない
//   （ローカル専用の「トークン無し信頼モード」を維持するため）。
// - environmentToken: 既定値引数で process.env.QWEN_SERVER_TOKEN を読む（テストで差し替え可能）。
// 戻り値の generated は呼び出し元（run-qwen-serve.ts）で、起動時のリモート接続案内（printRemoteQuickstart）や
// デーモン検出情報の tokenGenerated フラグに渡される。
// 【補足】randomBytes(16) = 128 ビットの乱数を base64url（URL 安全な Base64）で文字列化している。
export function resolveRemoteServeToken(
  optionToken: string | undefined,
  loopback: boolean,
  environmentToken: string | undefined = process.env[QWEN_SERVER_TOKEN_ENV],
): { token: string | undefined; generated: boolean } {
  const generated =
    !loopback && optionToken === undefined && environmentToken === undefined;
  return {
    token: generated
      ? randomBytes(16).toString('base64url')
      : resolveServeToken(optionToken, environmentToken),
    generated,
  };
}

// 【補足】オプション → 環境変数の順でトークンを選び、前後空白を除去する。
// 空文字や空白のみなら undefined（＝トークン無し）を返す。
// `??`（Null 合体演算子）は undefined/null のときだけ右辺を使うため、空文字 '' のオプションは
// 環境変数より優先される（下の英語コメントの意図）。
export function resolveServeToken(
  optionToken: string | undefined,
  environmentToken: string | undefined = process.env[QWEN_SERVER_TOKEN_ENV],
): string | undefined {
  // Select before trimming so an explicitly supplied empty option continues
  // to shadow the environment, matching the existing daemon contract.
  // トリム前に選択することで、明示的に空のオプションが指定された場合も引き続き
  // 環境変数を覆い隠す（shadow する）。既存のデーモンの契約（仕様）と一致させるため。
  const selected = optionToken ?? environmentToken;
  const trimmed = selected?.trim();
  return trimmed ? trimmed : undefined;
}

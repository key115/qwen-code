/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー設定に「認証はホスト（このライブラリを組み込む
// 外側のアプリ）が担当する」という目印を付ける／判定する。
// - 目印が付いた設定は、oauthCredentialIdentity.ts の mcpOAuthCredentialIdentity() で
//   ローカルの OAuth 資格情報（トークン保存先）の対象外として扱われる。
// - withMcpHostAuthentication はパッケージ公開 API（core/src/index.ts から export）で、
//   ホスト側アプリが自分で認証ヘッダーなどを付与する設定を作るときに使う。
import type { MCPServerConfig } from './mcpServerConfig.js';

// Private symbol metadata survives object spread, but cannot come from JSON.
// モジュール内だけで使う Symbol をキーにしたメタデータは、オブジェクトのスプレッド（{...config}）では
// 引き継がれるが、JSON から作られることはない。
// 【補足】Symbol は一意な識別子で、文字列キーと衝突しない。JSON.parse() は Symbol キーを
// 生成できないため、ユーザーが settings.json に何を書いても「ホスト認証済み」と偽装できない
// （セキュリティ上の意図）。JSON.stringify() でも出力されない。
const HOST_AUTHENTICATION = Symbol('mcp.hostAuthentication');

/** Create a runtime config whose authentication is owned by its host. （認証をホスト側が担当する実行時設定を作る。元の config は変更せず、コピーに目印を付けて返す） */
// 【補足】`<T extends MCPServerConfig>` はジェネリクス（Java の <T extends X> と同じ意味）。
// 渡した設定の具体的な型をそのまま戻り値の型として保つ。
export function withMcpHostAuthentication<T extends MCPServerConfig>(config: T): T {
  return { ...config, [HOST_AUTHENTICATION]: true };
}

// 【補足】設定にホスト認証の目印が付いているかを判定する。型に Symbol キーが無いため、
// `as` で型を一時的に広げて（Java のキャストに近い、ただし実行時チェックはない）参照している。
export function isMcpHostAuthenticated(config: MCPServerConfig): boolean {
  return (config as MCPServerConfig & { [HOST_AUTHENTICATION]?: boolean })[HOST_AUTHENTICATION] === true;
}

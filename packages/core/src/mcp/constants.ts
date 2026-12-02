/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OAuth client name used for MCP dynamic client registration.
 * This name must match the allowlist on MCP servers like Figma.
 *
 * 日本語
 * MCP の動的クライアント登録で使う OAuth クライアント名です。Figma などの MCP サーバーの許可リストと一致する必要があります。
 */
export const MCP_OAUTH_CLIENT_NAME = 'Qwen Code MCP Client';

/**
 * OAuth client name for service account impersonation provider.
 *
 * 日本語
 * サービスアカウントの権限借用プロバイダー用の OAuth クライアント名です。
 */
export const MCP_SA_IMPERSONATION_CLIENT_NAME =
  'Qwen Code (Service Account Impersonation)';

/**
 * Port for OAuth redirect callback server.
 *
 * 日本語
 * OAuth のリダイレクトのコールバックを受け取るサーバーのポートです。
 */
export const OAUTH_REDIRECT_PORT = 7777;

/**
 * Path for OAuth redirect callback.
 *
 * 日本語
 * OAuth のリダイレクトのコールバックのパスです。
 */
export const OAUTH_REDIRECT_PATH = '/oauth/callback';

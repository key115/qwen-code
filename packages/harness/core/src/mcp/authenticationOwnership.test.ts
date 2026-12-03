/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { isMcpHostAuthenticated, withMcpHostAuthentication } from './authenticationOwnership.js';

// 【補足】このファイルの役割: mcp/authenticationOwnership.ts の単体テスト。
// withMcpHostAuthentication() は MCP サーバー設定に「認証はホスト（組み込み側アプリ）が担当する」
// という目印を、モジュール内部の Symbol キーで付ける。この目印があると
// oauthCredentialIdentity.ts がローカル OAuth 資格情報の対象外として扱う。
// セキュリティ上、目印は「実行時コードからのみ付けられ、JSON（settings.json 等）からは偽装できない」
// ことが要件なので、その性質をテストで固定している。

// 【補足】次の性質を順に確認している:
// 1. 元の設定オブジェクトは変更されない（目印はコピー側にだけ付く）。
// 2. スプレッド構文 {...runtime} や Object.assign() でコピーしても目印は引き継がれる
//    （Symbol キーの列挙可能プロパティはこれらでコピーされるため）。設定を加工する途中で
//    目印が消えると、ホスト認証のサーバーで不要な OAuth フローが走ってしまう。
// 3. JSON.stringify → JSON.parse を経ると目印は消える（Symbol キーは JSON に出力されない）。
// 4. JSON.stringify の結果は元の設定と同じ = 目印がシリアライズ結果に漏れない。
it('keeps host authentication runtime-only and preserves it through config copies', () => {
  const original = { url: 'https://mcp.example/mcp' };
  const runtime = withMcpHostAuthentication(original);
  expect(isMcpHostAuthenticated(original)).toBe(false);
  expect(isMcpHostAuthenticated(runtime)).toBe(true);
  expect(isMcpHostAuthenticated({ ...runtime })).toBe(true);
  expect(isMcpHostAuthenticated(Object.assign({}, runtime))).toBe(true);
  expect(isMcpHostAuthenticated(JSON.parse(JSON.stringify(runtime)))).toBe(false);
  expect(JSON.stringify(runtime)).toBe(JSON.stringify(original));
});

// 【補足】JSON 内に "authMode":"host" や Symbol の説明文と同じ文字列キー
// "mcp.hostAuthentication" を書いても、ホスト認証済みとは判定されないことを確認する。
// 文字列キーは Symbol キーとは別物なので、外部から読み込んだ設定で偽装できない。
it('does not trust ownership supplied by JSON', () => {
  const config = JSON.parse('{"url":"https://other.example/mcp","authMode":"host","mcp.hostAuthentication":true}');
  expect(isMcpHostAuthenticated(config)).toBe(false);
});

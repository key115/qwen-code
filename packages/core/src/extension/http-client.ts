/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）のダウンロード等で使う HTTP クライアント
// モジュールを URL のプロトコルに応じて選ぶ小さなヘルパー。
// Node.js では http と https が別モジュールなので、URL ごとに切り替える必要がある。
// 主な呼び出し元: 同ディレクトリの marketplace.ts（マーケットプレイス JSON の取得）、
// npm.ts（npm レジストリのメタデータ・tarball の取得）。github.ts は https 限定のため使わない。

import * as http from 'node:http';
import * as https from 'node:https';

// 【補足】`typeof http | typeof https` は「http モジュールそのものの型」または
// 「https モジュールの型」のユニオン型（union type）。Java でいえば共通インターフェースを持つ
// 2 つの実装クラスのどちらかを受け取る、というイメージ（両者は get()/request() を同じ形で持つ）。
export type HttpClient = typeof http | typeof https;

// 【補足】URL のプロトコル（https: / http:）に対応する Node.js 標準モジュールを返す。
// それ以外（file:, ftp: など）は想定外のため例外を投げ、意図しないスキームでの通信を防ぐ。
export function clientForUrl(url: string): HttpClient {
  const protocol = new URL(url).protocol.toLowerCase();
  if (protocol === 'https:') {
    return https;
  }
  if (protocol === 'http:') {
    return http;
  }
  throw new Error(`Unsupported URL protocol: ${protocol}`);
}

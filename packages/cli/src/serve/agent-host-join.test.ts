/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-host-join.ts の parseJoinLink() の単体テスト。
// `qwen serve --join <リンク>` で渡される参加リンク `<コーディネーター URL>/join/<ワークスペース ID>` を
// 正しく分解できること、そして不正な形のリンクを確実に拒否することを確認する。
// 本番では packages/cli/src/commands/serve.ts などから呼ばれ、ここで分解された serverUrl に
// Host デーモンが接続しに行くため、誤った URL を通すと意図しないサーバーへ接続してしまう。

import { describe, expect, it } from 'vitest';
import { parseJoinLink } from './agent-host-join.js';

describe('parseJoinLink', () => {
  // 【補足】正常系: origin 部分がコーディネーター URL、`/join/` の後ろがワークスペース ID になること。
  // 「non-secret」とは、このリンク自体には秘密（登録トークン）が含まれないという意味。
  it('splits the coordinator and workspace out of the non-secret link', () => {
    expect(parseJoinLink('https://hub.local:4170/join/ws_1')).toEqual({
      serverUrl: 'https://hub.local:4170',
      workspaceId: 'ws_1',
    });
  });

  // 【補足】リバースプロキシ配下などでコーディネーターがサブパス（/qwen）に置かれている場合でも、
  // そのパス接頭辞を serverUrl に残すこと（lastIndexOf('/join/') による分割の確認）。
  it('keeps a path prefix the coordinator is served under', () => {
    expect(parseJoinLink('http://10.0.0.2:4170/qwen/join/ws_1').serverUrl).toBe(
      'http://10.0.0.2:4170/qwen',
    );
  });

  // 【補足】異常系: URL でない文字列、http/https 以外のスキーム、ID が空、ID の後ろに余分なセグメント、
  // `/join/` が無いパス、ID に許可外の文字（空白）を含むもの、をすべて拒否すること。
  // エラーメッセージに `--join` が含まれることで、ユーザーがどの引数が悪いか分かるようにしている。
  it('refuses anything that is not a join link', () => {
    for (const bad of [
      'not a url',
      'ftp://hub/join/ws_1',
      'https://hub/join/',
      'https://hub/join/ws_1/extra',
      'https://hub/other/ws_1',
      'https://hub/join/ws 1',
    ]) {
      expect(() => parseJoinLink(bad)).toThrow(/--join/);
    }
  });
});

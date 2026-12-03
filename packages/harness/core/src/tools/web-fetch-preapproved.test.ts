/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createPreapprovedHostChecker,
  isPreapprovedHost,
} from './web-fetch-preapproved.js';

// 【補足】このファイルの役割: web-fetch-preapproved.ts（WebFetch ツールの「事前承認ホスト」判定）のテスト。
// 事前承認ホストとは、Qwen 公式ドキュメントや主要な公式技術ドキュメントなど、ユーザーへの確認なしで
// WebFetch してよい URL の許可リスト。isPreapprovedHost は
// tools/tool-checkers/checker-registry.ts で WebFetch の権限チェッカーに渡される。
// 判定が甘いと「github.com/QwenLM-evil/...」のような紛らわしい URL まで確認なしで取得してしまうため、
// ホスト名の完全一致とパス区切り（/）単位の前方一致を厳密に検証している。

describe('WebFetch preapproved host matching', () => {
  // 【補足】既定リストに含まれるホスト（ホスト全体許可）とホスト＋パス（github.com/QwenLM/Qwen のような
  // 特定リポジトリだけ許可）がすべて承認されること。`for (const [a, b] of ...)` は配列の分割代入付きループ。
  it('preapproves Qwen documentation and official code documentation', () => {
    for (const [hostname, pathname] of [
      ['qwenlm.github.io', '/'],
      ['qwen.readthedocs.io', '/'],
      ['github.com', '/QwenLM/Qwen'],
      ['raw.githubusercontent.com', '/QwenLM/Qwen/main/README.md'],
      ['modelcontextprotocol.io', '/'],
      ['docs.python.org', '/'],
      ['vercel.com', '/docs'],
    ]) {
      expect(isPreapprovedHost(hostname, pathname)).toBe(true);
    }
  });

  // 【補足】無関係なホストや、許可パスに似ているだけのパス（/QwenLM-evil は /QwenLM と前方一致するが別セグメント）
  // を承認しないこと。
  it('does not preapprove unrelated hosts or paths', () => {
    expect(isPreapprovedHost('example.com', '/docs')).toBe(false);
    expect(isPreapprovedHost('github.com', '/OtherOwner/repo')).toBe(false);
    expect(isPreapprovedHost('github.com', '/QwenLM-evil/repo')).toBe(false);
    expect(isPreapprovedHost('vercel.com', '/other')).toBe(false);
  });

  // 【補足】独自リストで照合ルールを確認する:
  //   - 'docs.example.com'（パス無し）: そのホストなら任意パスで許可。サブドメイン（sub.docs...）は不許可。
  //   - 'example.com/docs'（パス付き）: /docs と /docs/ 以下のみ許可。/docs-evil や / は不許可。
  it('matches only exact hostnames and path segment boundaries', () => {
    const check = createPreapprovedHostChecker(
      new Set(['docs.example.com', 'example.com/docs']),
    );
    expect(check('docs.example.com', '/anything')).toBe(true);
    expect(check('sub.docs.example.com', '/')).toBe(false);
    expect(check('example.com', '/docs')).toBe(true);
    expect(check('example.com', '/docs/page')).toBe(true);
    expect(check('example.com', '/docs-evil')).toBe(false);
    expect(check('example.com', '/')).toBe(false);
    expect(check('other.example.com', '/docs')).toBe(false);
  });

  // 【補足】createPreapprovedHostChecker で作ったチェッカー同士、および既定の isPreapprovedHost が
  // 状態（許可リスト）を共有しないこと。グローバルな状態に追加される実装だと他へ漏れてしまう。
  it('keeps independently configured matchers separate', () => {
    const first = createPreapprovedHostChecker(new Set(['first.example.com']));
    const second = createPreapprovedHostChecker(new Set(['second.example.com']));
    expect(first('first.example.com', '/')).toBe(true);
    expect(second('first.example.com', '/')).toBe(false);
    expect(isPreapprovedHost('first.example.com', '/')).toBe(false);
  });
});

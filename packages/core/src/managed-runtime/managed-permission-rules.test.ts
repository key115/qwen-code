/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  parseManagedPermissionRules,
  nonEmptyManagedPermissionRules,
} from './managed-permission-rules.js';

// 【補足】このファイルの役割: managed-permission-rules.ts の parseManagedPermissionRules() と
// nonEmptyManagedPermissionRules() の単体テスト。
// 「ポータブル（portable）」な権限ルール = Managed セッション間で受け渡せる allow/ask/deny のルール集合で、
// web-shell の use-managed-approval-change.ts / java-managed-agent-provider.ts などで再検証に使われる。
// サポートする書式（ツール名、Shell 系の引数パターン、WebFetch の domain:、MCP パターン）だけを受け入れ、
// それ以外や上限超過（1 種類 32 件、合計 64 件、1 ルール 512 バイト、全体 8192 バイト）は例外にすることを確認する。

// 【補足】allow / ask / deny の 3 配列を持つルールオブジェクトを作るテスト用ヘルパー（既定値は空配列）。
const rules = (
  allow: string[] = [],
  ask: string[] = [],
  deny: string[] = [],
) => ({ allow, ask, deny });

describe('portable Managed permission rules', () => {
  // 【補足】サポートされる各種パターンがそのまま受理されること、さらに戻り値が入力のコピーであり
  // 入力配列を後から変更しても結果に影響しないこと（防御的コピー）を検証する。
  // また全種類が空のルールは nonEmptyManagedPermissionRules で undefined（= ルールなし扱い）になる。
  it('copies supported tool, shell, domain and producer MCP patterns', () => {
    const input = rules([
      'Read',
      'Bash(git status*)',
      'Shell(echo $(date))',
      'WebFetch(domain:*.example.com)',
      'mcp__server__*',
      'mcp__server',
    ]);
    const parsed = parseManagedPermissionRules(input);
    expect(parsed).toEqual(input);
    input.allow.push('Write');
    expect(parsed.allow).not.toContain('Write');
    expect(nonEmptyManagedPermissionRules(rules())).toBeUndefined();
  });
  // 【補足】不正な入力をすべて 'Invalid portable ...' エラーで拒否することを検証する。主なケース:
  // - オブジェクトでない / キー不足 / 余分なキー
  // - Shell 系・WebFetch 以外のツールへの引数指定（Read(./secret), Agent(...)）
  // - 空の引数、前後空白、重複、制御文字（改行）を含むルール
  // - MCP パターンの途中ワイルドカードやサーバー名なしの 'mcp__*'
  // - WebFetch の空ドメインやパス付きドメイン
  // - 512 バイト超のルール（'中' は UTF-8 で 3 バイトなので 170 文字で超過）、1 種類 33 件、
  //   合計 65 件、全体の JSON が 8192 バイト超
  it.each([
    null,
    [],
    {},
    { allow: [], ask: [] },
    { ...rules(), extra: [] },
    rules(['Read(./secret)']),
    rules(['Agent(model:fast)']),
    rules(['Bash()']),
    rules(['Bash( git status)']),
    rules(['Read ']),
    rules(['Read', 'Read']),
    rules(['Bash(echo\nsecret)']),
    rules(['mcp__server*__tool']),
    rules(['mcp__*']),
    rules(['WebFetch(domain:)']),
    rules(['WebFetch(domain:a/path)']),
    rules(['Bash(' + 'x'.repeat(510) + ')']),
    rules(Array.from({ length: 33 }, (_, index) => `tool${index}`)),
    rules(
      Array.from({ length: 32 }, (_, index) => `a${index}`),
      Array.from({ length: 32 }, (_, index) => `b${index}`),
      ['Write'],
    ),
    rules(
      Array.from(
        { length: 20 },
        (_, index) => `Bash(${index}${'x'.repeat(450)})`,
      ),
    ),
    rules(['Bash(' + '中'.repeat(170) + ')']),
  ])('rejects unsupported or oversized policy %j', (value) => {
    expect(() => parseManagedPermissionRules(value)).toThrow(
      'Invalid portable',
    );
  });
});

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getToolCallRepeatKey } from './tool-call-repeat-key.js';

// 【補足】このファイルの役割: tool-call-repeat-key.ts の getToolCallRepeatKey() の単体テスト。
// この関数は「ツール名 + 引数」から SHA-256 の同一性キーを作り、モデルが同じツール呼び出しを
// 繰り返す（ループする）のを検出するために使われる（例: permissions/autoMode.ts、tools/tool-call.ts）。
// テストでは次の 3 点を保証する:
//   1. 旧エイリアス名（task / replace など）と正式名が同じキーになること
//   2. オブジェクトのキー順には依存せず、値が違えば別キーになること
//   3. '__proto__' という特殊なキーでも衝突しないこと

describe('getToolCallRepeatKey', () => {
  it('resolves legacy aliases to the same key as the canonical name', () => {
    // Extracting the repeat key also canonicalized legacy aliases, which
    // widens every detector keyed off it — pin that equivalence so a
    // future split between classification and keying cannot ship silent.
    //
    // 日本語
    // 繰り返しキーの抽出時に旧エイリアス（legacy alias）も正式名に揃える（正規化する）ようにしたため、
    // このキーを使うすべての検出器の判定範囲が広がった。その等価性をここで固定し、将来「ツール分類」と
    // 「キー生成」で名前の扱いが食い違う変更が入っても、気付かないまま出荷されないようにする。
    // 【補足】例: 'task' は 'agent'、'replace' は 'edit'、'search_file_content' は 'grep_search' の旧名。
    expect(getToolCallRepeatKey('task', { subagent_type: 'explore' })).toBe(
      getToolCallRepeatKey('agent', { subagent_type: 'explore' }),
    );
    expect(getToolCallRepeatKey('replace', { file: 'a.ts' })).toBe(
      getToolCallRepeatKey('edit', { file: 'a.ts' }),
    );
    expect(getToolCallRepeatKey('search_file_content', { q: 'x' })).toBe(
      getToolCallRepeatKey('grep_search', { q: 'x' }),
    );
  });

  // 【補足】{a:1,b:2} と {b:2,a:1} は同じ呼び出しとみなす（キーをソートしてからハッシュするため）。
  // 一方で値が違えば別キーにならないと、別の呼び出しを「繰り返し」と誤検出してしまう。
  it('is stable across object key order but not across different args', () => {
    expect(getToolCallRepeatKey('read_file', { a: 1, b: 2 })).toBe(
      getToolCallRepeatKey('read_file', { b: 2, a: 1 }),
    );
    expect(getToolCallRepeatKey('read_file', { a: 1 })).not.toBe(
      getToolCallRepeatKey('read_file', { a: 2 }),
    );
  });

  it('distinguishes args that differ only in a literal __proto__ own key', () => {
    // JSON.parse preserves '__proto__' as an own enumerable key; the
    // canonicalization must keep it as a data property instead of routing
    // through the inherited setter, or two different calls collide on the
    // same key — which the replay oracle would turn into a wrongly
    // suppressed execution.
    //
    // 日本語
    // JSON.parse は '__proto__' を自前の列挙可能キー（own enumerable key）として残す。正規化処理では
    // これを（継承されたセッター経由ではなく）普通のデータプロパティとして保持しなければならない。
    // さもないと 2 つの異なる呼び出しが同じキーに衝突し、リプレイ判定（replay oracle）が本来実行すべき
    // 呼び出しを誤って抑止してしまう。
    // 【補足】JS の通常オブジェクトでは obj['__proto__'] = x がプロトタイプ差し替えになり値が消える。
    // 実装側は Object.create(null) でこれを回避しており、このテストはその回帰防止。
    const plain = JSON.parse('{"a":1}');
    const withProto = JSON.parse('{"a":1,"__proto__":{"x":1}}');

    expect(getToolCallRepeatKey('edit', plain)).not.toBe(
      getToolCallRepeatKey('edit', withProto),
    );
  });
});

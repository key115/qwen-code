/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  resolveBuiltinToolName,
  resolveRegisteredToolName,
  ToolDisplayNames,
  ToolNames,
} from './tool-names.js';

// 【補足】このファイルの役割: tool-names.ts のツール名解決関数のテスト。
// - resolveBuiltinToolName(): 組み込みツールの正式名・表示名（display name）・旧エイリアスを
//   正式なツール名（ToolNames の値）に解決する。権限ルールやサブエージェント定義などで、
//   ユーザーが書いたツール名を正規化するのに使われる（例: permissions/autoMode.ts）。
// - resolveRegisteredToolName(): 登録済みツール名の一覧から、要求された名前を
//   完全一致 → 大文字小文字を無視した一致の順で探す（tool-search.ts などから使われる）。

describe('resolveBuiltinToolName', () => {
  it('maps a tool name, its display name and legacy aliases to the tool name', () => {
    expect(resolveBuiltinToolName(ToolNames.SHELL)).toBe(ToolNames.SHELL);
    expect(resolveBuiltinToolName(ToolDisplayNames.SHELL)).toBe(
      ToolNames.SHELL,
    );
    expect(resolveBuiltinToolName('replace')).toBe(ToolNames.EDIT);
    expect(resolveBuiltinToolName('SearchFiles')).toBe(ToolNames.GREP);
  });

  // 【補足】ToolNames に追加した新ツールが解決表から漏れていないかを網羅的にチェックする。
  // `as Record<string, string>` は、キーで動的に引けるようにするための型アサーション（Java のキャストに近いが実行時の変換はない）。
  it('knows every built-in tool by both of its names', () => {
    const displayNames = ToolDisplayNames as Record<string, string>;
    for (const [key, name] of Object.entries(ToolNames)) {
      expect(resolveBuiltinToolName(name)).toBe(name);
      if (displayNames[key] !== undefined) {
        expect(resolveBuiltinToolName(displayNames[key])).toBeDefined();
      }
    }
  });

  // 【補足】解決は大文字小文字を区別する完全な名前表で行う。'Bash'（他製品の名前）や
  // MCP ツール名、'EDIT' のような大文字違いは組み込みツールとして扱わないことを確認する。
  it('does not recognise MCP tools, other spellings or typos', () => {
    for (const name of ['Bash', 'run_shell', 'mcp__github', 'EDIT']) {
      expect(resolveBuiltinToolName(name)).toBeUndefined();
    }
  });
});

describe('resolveRegisteredToolName', () => {
  const registered = ['deferred_target', 'Deferred_Target', 'cron_list'];
  // 【補足】'deferred_target' と 'Deferred_Target' は大文字小文字だけが違う 2 つの別ツール。
  // 曖昧な要求に対してどう振る舞うかを検証するために意図的に用意している。

  it('prefers an exact match over case variants', () => {
    expect(resolveRegisteredToolName('deferred_target', registered)).toBe(
      'deferred_target',
    );
    expect(resolveRegisteredToolName('Deferred_Target', registered)).toBe(
      'Deferred_Target',
    );
  });

  it('resolves a single case-insensitive match', () => {
    expect(resolveRegisteredToolName('CRON_LIST', registered)).toBe(
      'cron_list',
    );
  });

  // 【補足】一意に決められない場合は勝手に 1 つを選ばず、候補を配列で返す（呼び出し側が曖昧さを報告できる）。
  it('returns every candidate when a request matches several by case', () => {
    expect(resolveRegisteredToolName('DEFERRED_TARGET', registered)).toEqual([
      'Deferred_Target',
      'deferred_target',
    ]);
  });

  it('does not depend on registration order (#11321)', () => {
    // ensureTool moves a lazily-built tool from the factory map to the tool
    // map, which reorders getAllToolNames(); the answer must not move with it.
    //
    // 日本語
    // ensureTool は遅延生成されるツールをファクトリのマップからツールのマップへ移すため、
    // getAllToolNames() の順序が変わる。そうなっても解決結果が変わってはならない。
    const reversed = [...registered].reverse();
    for (const requested of ['deferred_target', 'DEFERRED_TARGET']) {
      expect(resolveRegisteredToolName(requested, reversed)).toEqual(
        resolveRegisteredToolName(requested, registered),
      );
    }
  });

  it('returns undefined when nothing matches', () => {
    expect(resolveRegisteredToolName('missing', registered)).toBeUndefined();
  });
});

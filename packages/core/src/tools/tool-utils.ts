/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ToolNames,
  ToolDisplayNames,
  ToolNamesMigration,
  ToolDisplayNamesMigration,
} from './tool-names.js';

// 【補足】このファイルの役割: ツール名の「別名（alias）」を解決し、設定の
// coreTools（許可リスト）/ excludeTools（除外リスト）にツールが該当するかを判定するユーティリティ。
// - 正式名（例: 'read_file'）、表示名（例: 'ReadFile'）、`<表示名>Tool`、旧名（Migration 表）を
//   すべて同じツールとして扱う。
// - getAliasSetForTool は packages/core/src/hooks/hookPlanner.ts から、
//   isToolEnabled は packages/cli/src/config/config.ts から呼ばれる。

// 【補足】ToolNames オブジェクトの「値」のユニオン型を作る型演算。
// `typeof ToolNames` でオブジェクトの型を取り、`[keyof ...]` で全キーの値型を合併する
// （例: 'read_file' | 'edit' | ...）。Java の enum に近い制約を文字列で表現する定番の書き方。
export type ToolName = (typeof ToolNames)[keyof typeof ToolNames];

// 【補足】前後の空白と先頭のアンダースコアを取り除いて比較用に正規化する。
const normalizeIdentifier = (identifier: string): string =>
  identifier.trim().replace(/^_+/, '');

const toolNameKeys = Object.keys(ToolNames) as Array<keyof typeof ToolNames>;

// 【補足】正式名 → 別名集合 のマップを、モジュール読み込み時に一度だけ構築する
// （即時実行関数 IIFE `(() => { ... })()` を使った static 初期化ブロック相当）。
const TOOL_ALIAS_MAP: Map<ToolName, Set<string>> = (() => {
  const map = new Map<ToolName, Set<string>>();

  const addAlias = (set: Set<string>, alias?: string) => {
    if (!alias) {
      return;
    }
    set.add(normalizeIdentifier(alias));
  };

  for (const key of toolNameKeys) {
    const canonicalName = ToolNames[key];
    const displayName = ToolDisplayNames[key];
    const aliases = new Set<string>();

    addAlias(aliases, canonicalName);
    addAlias(aliases, displayName);
    addAlias(aliases, `${displayName}Tool`);

    for (const [legacyName, mappedName] of Object.entries(ToolNamesMigration)) {
      if (mappedName === canonicalName) {
        addAlias(aliases, legacyName);
      }
    }

    for (const [legacyDisplay, mappedDisplay] of Object.entries(
      ToolDisplayNamesMigration,
    )) {
      if (mappedDisplay === displayName) {
        addAlias(aliases, legacyDisplay);
      }
    }

    map.set(canonicalName, aliases);
  }

  return map;
})();

// 【補足】指定ツールの別名集合を返す。既知のツールでなければ（MCP ツールなど）
// 正規化した名前だけを含む集合を返す。
export const getAliasSetForTool = (toolName: string): Set<string> => {
  const aliases = TOOL_ALIAS_MAP.get(toolName as ToolName);
  if (!aliases) {
    return new Set([normalizeIdentifier(toolName)]);
  }
  return aliases;
};

const sanitizeExactIdentifier = (value: string): string =>
  normalizeIdentifier(value);

// 【補足】`ShellTool(git status)` のような「ツール名(引数パターン)」形式から
// 括弧より前のツール名部分だけを取り出して正規化する。
const sanitizePatternIdentifier = (value: string): string => {
  const openParenIndex = value.indexOf('(');
  if (openParenIndex === -1) {
    return normalizeIdentifier(value);
  }
  return normalizeIdentifier(value.slice(0, openParenIndex));
};

// 【補足】undefined や空文字・空白だけの要素を取り除く。`(entry): entry is string` は
// 型ガード（type guard）で、filter 後の配列要素型を string に絞り込むことをコンパイラーに伝える。
const filterList = (list?: string[]): string[] =>
  (list ?? []).filter((entry): entry is string =>
    Boolean(entry && entry.trim()),
  );

// 【補足】ツールが有効かを判定する。
// 1. coreTools が空なら「全ツール許可」扱いで、excludeTools に一致しなければ有効。
// 2. coreTools が指定されていれば、その中に名前一致（または `名前(引数)` 形式の一致）が必要。
// 3. さらに excludeTools に完全一致すれば無効（除外が優先）。
// excludeTools は引数パターン付きの形式を照合しない（完全一致のみ）点に注意。
export function isToolEnabled(
  toolName: ToolName,
  coreTools?: string[],
  excludeTools?: string[],
): boolean {
  const aliasSet = getAliasSetForTool(toolName);
  const matchesIdentifier = (value: string): boolean =>
    aliasSet.has(sanitizeExactIdentifier(value));
  const matchesIdentifierWithArgs = (value: string): boolean =>
    aliasSet.has(sanitizePatternIdentifier(value));

  const filteredCore = filterList(coreTools);
  const filteredExclude = filterList(excludeTools);

  if (filteredCore.length === 0) {
    return !filteredExclude.some((entry) => matchesIdentifier(entry));
  }

  const isExplicitlyEnabled = filteredCore.some(
    (entry) => matchesIdentifier(entry) || matchesIdentifierWithArgs(entry),
  );

  if (!isExplicitlyEnabled) {
    return false;
  }

  return !filteredExclude.some((entry) => matchesIdentifier(entry));
}

/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄の下に出る 1 行の「コンテキスト要約」を作る。
// 例:「2 AGENTS.md files · 1 MCP server · 25 skills · 1 background process」。
// - computeContextSummaryParts(): 件数から表示用の各項目（文字列配列）を作る純粋関数。
// - buildContextSummaryString(): それを 1 本の文字列にしたもの。
// - ContextSummaryDisplay: Ink（ターミナル向け React レンダラー）で色付き表示するコンポーネント。
// 主な呼び出し元は components/StatusDisplay.tsx。文字列版は「表示すべきものがあるか」の判定にも使われる。
// 文言は i18n キー（status.summary.*）経由で取得し、単数/複数（.one / .many）を件数で切り替える。
import type { I18nService } from '@qwen-code/core';

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { type MCPServerConfig } from '@qwen-code/core';
import { useI18nService } from '../i18n/index.js';

// 【補足】表示に必要な件数一式。Java でいう DTO に近い。`?` 付きは省略可能（undefined 可）で、
// 関数側で `= 0` のデフォルト値が補われる。
interface ContextSummaryDisplayProps {
  memoryMdFileCount: number;
  contextFileNames: string[];
  mcpServers?: Record<string, MCPServerConfig>;
  blockedMcpServers?: Array<{ name: string; pluginName: string }>;
  needsAuthServerCount?: number;
  failedMcpServerCount?: number;
  skillCount: number;
  backgroundProcessCount?: number;
}

interface ContextSummaryParts {
  /** Ordered, non-empty summary segments joined with " · " for display. */
  // 表示順に並べた空でない要約項目。
  // 「 · 」でつないで表示する。
  summaryParts: string[];
  /** The MCP segment (if any); used to anchor the auth-warning marker. */
  // MCP の項目がある場合は、そこに認証が必要であることを示す警告記号を添える。
  mcpText: string;
  /** Whether the MCP segment should show the auth-needed warning marker. */
  // MCP の項目に認証を促す警告記号を表示するかどうか。
  mcpNeedsAuth: boolean;
}

/**
 * Pure helper that computes the ordered context-summary segments. Shared by the
 * full-width {@link ContextSummaryDisplay} component and any single-line consumer
 * (e.g. the rotating info line) so the formatting/pluralization stays in one place.
 */
// コンテキストの要約項目を表示順に作る、副作用のない関数。
// 全幅の ContextSummaryDisplay と、交代で表示する情報行などの1行表示で共用し、書式や単数・複数の扱いをそろえる。
export function computeContextSummaryParts(
  {
    memoryMdFileCount,
    contextFileNames,
    mcpServers,
    blockedMcpServers,
    needsAuthServerCount = 0,
    failedMcpServerCount = 0,
    skillCount,
    backgroundProcessCount = 0,
  }: ContextSummaryDisplayProps,
  t: I18nService['get'],
): ContextSummaryParts {
  // 【補足】mcpServers は「サーバー名 → 設定」のオブジェクト（Java の Map 相当）なので、キー数＝サーバー数。
  const mcpServerCount = Object.keys(mcpServers || {}).length;
  const blockedMcpServerCount = blockedMcpServers?.length || 0;

  // 【補足】`(() => { ... })()` は即時実行関数（IIFE）。分岐の多い値を const で 1 回だけ決めるための書き方。
  // コンテキストファイル（AGENTS.md / QWEN.md など）の件数表示。読み込んだファイル名がすべて同じなら
  // 「2 AGENTS.md files」のように名前を出し、名前が混在する場合は汎用の文言（contextFallback）にする。
  // 変数名の geminiMdText は Gemini CLI からの派生時の名残【推測】。
  const geminiMdText = (() => {
    if (memoryMdFileCount === 0) {
      return '';
    }
    const allNamesTheSame = new Set(contextFileNames).size < 2;
    if (!allNamesTheSame) {
      return t(
        memoryMdFileCount === 1
          ? 'status.summary.contextFallback.one'
          : 'status.summary.contextFallback.many',
        { count: memoryMdFileCount },
      );
    }
    const name = contextFileNames[0];
    return t(
      memoryMdFileCount === 1
        ? 'status.summary.contextFile.one'
        : 'status.summary.contextFile.many',
      { count: memoryMdFileCount, name },
    );
  })();

  // 【補足】MCP（Model Context Protocol）サーバーの項目。接続数に加え、接続失敗数・ブロック数を
  // 「1 MCP server, 1 failed, 2 blocked」のようにカンマでつなぐ。接続数 0 でブロックだけある場合は
  // 「2 blocked MCP servers」のように主語付きの文言に切り替える。
  const mcpText = (() => {
    if (mcpServerCount === 0 && blockedMcpServerCount === 0) {
      return '';
    }

    const parts = [];
    if (mcpServerCount > 0) {
      parts.push(
        t(
          mcpServerCount === 1
            ? 'status.summary.mcp.one'
            : 'status.summary.mcp.many',
          { count: mcpServerCount },
        ),
      );
    }

    if (failedMcpServerCount > 0) {
      parts.push(t('status.summary.failed', { count: failedMcpServerCount }));
    }
    if (blockedMcpServerCount > 0) {
      const blockedText =
        mcpServerCount === 0
          ? t(
              blockedMcpServerCount === 1
                ? 'status.summary.blockedMcp.one'
                : 'status.summary.blockedMcp.many',
              { count: blockedMcpServerCount },
            )
          : t('status.summary.blocked', { count: blockedMcpServerCount });
      parts.push(blockedText);
    }
    return parts.join(', ');
  })();

  // 【補足】OAuth 認証待ちのサーバーがあれば MCP 項目の後ろに警告色の「 !」を出すためのフラグ。
  const mcpNeedsAuth = needsAuthServerCount > 0 && mcpServerCount > 0;

  const skillText = (() => {
    if (skillCount === 0) {
      return '';
    }
    return t(
      skillCount === 1
        ? 'status.summary.skill.one'
        : 'status.summary.skill.many',
      { count: skillCount },
    );
  })();

  const backgroundText = (() => {
    if (backgroundProcessCount === 0) {
      return '';
    }
    return t(
      backgroundProcessCount === 1
        ? 'status.summary.background.one'
        : 'status.summary.background.many',
      { count: backgroundProcessCount },
    );
  })();

  const summaryParts = [
    geminiMdText,
    mcpText,
    skillText,
    backgroundText,
  ].filter(Boolean); // 【補足】空文字列（＝表示しない項目）を取り除く。Boolean('') は false になる。

  return { summaryParts, mcpText, mcpNeedsAuth };
}

/**
 * Build the context summary as a single plain string (segments joined with
 * " · "), e.g. "2 AGENTS.md files · 1 MCP server · 25 skills". Returns '' when
 * there is nothing to show. Note: the MCP auth-needed warning marker (" !") is
 * intentionally dropped in the plain-string form since it carries no color here.
 */
// 各項目を「 · 」でつなぎ、「2 AGENTS.md files · 1 MCP server · 25 skills」のような一つの文字列でコンテキストの要約を表す。
// 表示する項目がなければ空文字列を返す。
// プレーンテキストでは色を付けられないため、MCP の認証が必要なことを示す「 !」は意図的に省く。
export function buildContextSummaryString(
  props: ContextSummaryDisplayProps,
  t: I18nService['get'],
): string {
  return computeContextSummaryParts(props, t).summaryParts.join(' · ');
}

// 【補足】Ink の画面部品。高さ 1 行固定で、幅が足りなければ末尾を切り詰める（truncate-end）。
// 項目の間に「 · 」を挟み、MCP 項目（part === mcpText）にだけ認証警告の「 !」を警告色で付ける。
// 項目が 1 つもなければ null（何も描画しない）。
export const ContextSummaryDisplay: React.FC<ContextSummaryDisplayProps> = (
  props,
) => {
  const i18n = useI18nService();
  const { summaryParts, mcpText, mcpNeedsAuth } = computeContextSummaryParts(
    props,
    i18n.get,
  );

  if (summaryParts.length === 0) {
    return null;
  }

  return (
    <Box height={1} paddingX={1} overflow="hidden">
      <Text color={theme.text.secondary} wrap="truncate-end">
        {summaryParts.map((part, index) => (
          <Text key={index} color={theme.text.secondary}>
            {index > 0 ? ' · ' : ''}
            {part}
            {part === mcpText && mcpNeedsAuth && (
              <Text color={theme.status.warning}>{' !'}</Text>
            )}
          </Text>
        ))}
      </Text>
    </Box>
  );
};

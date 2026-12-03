/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /mcp ブラウザーで MCP サーバーのツールを 1 つ選んだときの詳細画面。
// ツール名、完全名、説明、注釈（read-only / destructive / open-world）、引数の一覧（JSON Schema から抽出）を表示する。
// 呼び出し元は components/McpBrowser.tsx（McpToolListView で選択 → この画面、Esc で一覧に戻る）。
// LLM はこの説明文と引数スキーマを見てツールの使い方を判断するので、ユーザーが「モデルに何が見えているか」を
// 確認する用途にも使える。
import type React from 'react';
import { useMemo } from 'react';
import { Box, Text } from 'ink';
import type { AnyDeclarativeTool } from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import { Colors } from '../colors.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import {
  useRegisterActionHandlers,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';

export interface McpToolDetailViewProps {
  serverName: string;
  tool: AnyDeclarativeTool;
  onBack: () => void;
  isActive: boolean;
}

// 【補足】AnyDeclarativeTool（全ツール共通の型）には MCP 固有のプロパティが無いため、必要な分だけを
// unknown 型で宣言した「MCP ツールっぽい形」の型。as でキャストし、typeof 等で実行時に確かめてから使う。
interface McpToolLike {
  name: string;
  serverToolName?: unknown;
  isReadOnly?: unknown;
  toolAnnotations?: unknown;
}

// 【補足】MCP ツールの name は「mcp__{サーバー名}__{ツール名}」のような名前空間付きの完全名。
// サーバー側の元のツール名（serverToolName）があればそれを短い名前として使う。
function getToolShortName(tool: AnyDeclarativeTool): string {
  const t = tool as McpToolLike;
  if (typeof t.serverToolName === 'string' && t.serverToolName) {
    return t.serverToolName;
  }
  return tool.name;
}

interface ParamInfo {
  key: string;
  type: string;
  description?: string;
  required: boolean;
}

// 【補足】`v is string` は型ガード（type guard）。true を返した後、呼び出し側では v が string 型として扱える。
// Java の instanceof による絞り込みに近いが、判定ロジックを自分で書ける点が異なる。
function isString(v: unknown): v is string {
  return Object.prototype.toString.call(v) === '[object String]';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && Object.prototype.toString.call(v) === '[object Object]';
}

// 【補足】ツールの引数スキーマ（JSON Schema）から表示用の引数一覧を作る。
// 例: { properties: { path: { type: 'string', description: '...' } }, required: ['path'] }
//   → [{ key: 'path', type: 'string', description: '...', required: true }]
// MCP サーバーから来る外部データなので形が崩れていても落ちないよう、1 段ずつ型を確認する。
// type が配列（['string', 'null'] など）のときは「string | null」と連結して表示する。
function extractParams(schema: unknown): ParamInfo[] {
  if (!isPlainObject(schema)) return [];
  const properties = schema['properties'];
  if (!isPlainObject(properties)) return [];
  const required = Array.isArray(schema['required'])
    ? (schema['required'] as string[])
    : [];
  return Object.entries(properties).map(([key, value]) => {
    let typeStr = 'unknown';
    let description: string | undefined;
    if (isPlainObject(value)) {
      const rawType = value['type'];
      if (isString(rawType)) {
        typeStr = rawType;
      } else if (Array.isArray(rawType)) {
        typeStr = (rawType as unknown[]).join(' | ');
      }
      const rawDesc = value['description'];
      if (isString(rawDesc)) {
        description = rawDesc;
      }
    }
    return {
      key,
      type: typeStr,
      description,
      required: required.includes(key),
    };
  });
}

export function McpToolDetailView({
  serverName,
  tool,
  onBack,
  isActive,
}: McpToolDetailViewProps): React.JSX.Element {
  const escapeHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      'dialog:escape': () => {
        onBack();
        return true;
      },
    }),
    [onBack],
  );

  useRegisterActionHandlers('Dialog', escapeHandlers, isActive);

  const shortName = getToolShortName(tool);
  const fullName = tool.name;
  const displayName = tool.displayName || shortName;

  const t = tool as McpToolLike;
  const isReadOnly = t.isReadOnly === true;
  const ta =
    t.toolAnnotations && typeof t.toolAnnotations === 'object'
      ? (t.toolAnnotations as Record<string, unknown>)
      : undefined;
  // 【補足】toolAnnotations は MCP 仕様のツール注釈。destructiveHint＝破壊的な操作（削除など）をする可能性、
  // openWorldHint＝外部の開かれた世界（Web など）とやり取りする可能性を示す。あくまでサーバー側の自己申告。
  const isDestructive = ta?.['destructiveHint'] === true;
  const isOpenWorld = ta?.['openWorldHint'] === true;

  const params = useMemo(
    () => extractParams(tool.parameterSchema),
    [tool.parameterSchema],
  );

  const title = `MCP > ${serverName} > ${shortName}`;

  return (
    <BaseTabDialog
      title={title}
      isActive={isActive}
      extraHints={[{ label: SHORTCUT_HINTS.GO_BACK, order: 10 }]}
    >
      <Box flexDirection="column">
        <Box>
          <Text bold>{displayName}</Text>
          {isReadOnly && <Text color={theme.status.success}> [read-only]</Text>}
          {isDestructive && (
            <Text color={theme.status.error}> [destructive]</Text>
          )}
          {isOpenWorld && <Text color={Colors.Gray}> [open-world]</Text>}
        </Box>

        <Box marginTop={1}>
          <Box width={14}>
            <Text bold>Tool name:</Text>
          </Box>
          <Text color={theme.text.secondary}>{shortName}</Text>
        </Box>

        <Box>
          <Box width={14}>
            <Text bold>Full name:</Text>
          </Box>
          <Text color={theme.text.secondary}>{fullName}</Text>
        </Box>

        {tool.description ? (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>Description:</Text>
            <Text color={theme.text.secondary} wrap="wrap">
              {tool.description.trim()}
            </Text>
          </Box>
        ) : null}

        {params.length > 0 ? (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>Parameters:</Text>
            <Box flexDirection="column" marginLeft={2}>
              {params.map((p) => (
                <Box key={p.key} flexDirection="column">
                  <Text>
                    • <Text color={theme.text.primary}>{p.key}</Text>
                    {p.required ? (
                      <Text color={Colors.Gray}> (required)</Text>
                    ) : null}
                    : <Text color={theme.text.secondary}>{p.type}</Text>
                  </Text>
                  {p.description ? (
                    <Box marginLeft={2}>
                      <Text color={theme.text.secondary} wrap="wrap">
                        {p.description}
                      </Text>
                    </Box>
                  ) : null}
                </Box>
              ))}
            </Box>
          </Box>
        ) : (
          <Box marginTop={1}>
            <Text color={Colors.Gray}>No parameters.</Text>
          </Box>
        )}
      </Box>
    </BaseTabDialog>
  );
}

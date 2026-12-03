/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースを「読むだけ」の MCP ツール群を定義する
// （file_read / file_read_bytes / file_stat / dir_list / glob と、MCP・スキル・プロバイダー・環境・
// 事前チェック（preflight）の状態取得）。いずれも DaemonClient の対応メソッドを呼び、結果を JSON で返す薄いラッパー。
// 書き込みを伴わないので allowGlobalScope による制限はない。tools/index.ts の allTools() から呼ばれる。
// ツール名の snake_case 引数（max_bytes 等）を DaemonClient の camelCase（maxBytes 等）に詰め替えている。
import { z } from 'zod';
import { tool } from '../../tool.js';
import { formatJsonResult } from '../../formatters.js';
import type { BridgeState } from '../types.js';
import { handler } from '../helpers.js';

// 【補足】tool() の戻り値はスキーマ型がツールごとに違うため any[] で返す（下の eslint 特殊コメントで警告を抑止）。
/* eslint-disable @typescript-eslint/no-explicit-any */
export function workspaceReadTools(state: BridgeState): any[] {
  return [
    tool(
      'file_read',
      'Read a text file from the workspace. Returns content and SHA-256 hash.',
      {
        path: z.string().describe('File path (relative to workspace root).'),
        max_bytes: z.number().optional().describe('Maximum bytes to read.'),
        line: z.number().optional().describe('Starting line number.'),
        limit: z.number().optional().describe('Number of lines to read.'),
        // 【補足】cursor は前回の読み込み結果の nextCursor。大きなファイルを分割して読み進めるときに、
        // 行番号指定（line）より高速に続きから読める。
        cursor: z
          .string()
          .optional()
          .describe(
            "Resume token from a previous read's nextCursor. Reaches any point in the file in constant time, unlike a large `line` offset.",
          ),
      },
      handler(async (args) => {
        const result = await state.client.readWorkspaceFile(args.path, {
          maxBytes: args.max_bytes,
          line: args.line,
          limit: args.limit,
          cursor: args.cursor,
        });
        return formatJsonResult(result);
      }),
    ),

    tool(
      'file_read_bytes',
      'Read raw bytes from a file as base64. For binary or bounded reads.',
      {
        path: z.string().describe('File path (relative to workspace root).'),
        offset: z.number().optional().describe('Byte offset to start reading.'),
        max_bytes: z.number().optional().describe('Maximum bytes to read.'),
      },
      handler(async (args) => {
        const result = await state.client.readWorkspaceFileBytes(args.path, {
          offset: args.offset,
          maxBytes: args.max_bytes,
        });
        return formatJsonResult(result);
      }),
    ),

    tool(
      'file_stat',
      'Get file or directory metadata (size, timestamps, type).',
      {
        path: z.string().describe('File path to stat.'),
      },
      handler(async (args) => {
        const result = await state.client.fileStat(args.path);
        return formatJsonResult(result);
      }),
    ),

    tool(
      'dir_list',
      'List files and directories in a workspace directory (max 2000 entries).',
      {
        path: z.string().describe('Directory path to list.'),
      },
      handler(async (args) => {
        const result = await state.client.dirList(args.path);
        return formatJsonResult(result);
      }),
    ),

    tool(
      'glob',
      'Find files matching a glob pattern in the workspace (max 5000 results).',
      {
        pattern: z
          .string()
          .describe('Glob pattern (e.g. "**/*.ts", "src/**/*.js").'),
      },
      handler(async (args) => {
        const result = await state.client.glob(args.pattern);
        return formatJsonResult(result);
      }),
    ),

    tool(
      'workspace_mcp_status',
      'Get MCP server status including discovery state, server list, budgets.',
      {},
      handler(async () => formatJsonResult(await state.client.workspaceMcp())),
    ),

    tool(
      'workspace_skills',
      'List available skills in the workspace.',
      {},
      handler(async () =>
        formatJsonResult(await state.client.workspaceSkills()),
      ),
    ),

    tool(
      'workspace_providers',
      'Get model provider status including current provider and available models.',
      {},
      handler(async () =>
        formatJsonResult(await state.client.workspaceProviders()),
      ),
    ),

    tool(
      'workspace_env',
      'Get daemon runtime environment snapshot (platform, sandbox, proxy, env var presence). Never leaks secret values.',
      {},
      handler(async () => formatJsonResult(await state.client.workspaceEnv())),
    ),

    tool(
      'workspace_preflight',
      'Run readiness checks. Daemon-level cells always populated; ACP-level cells show not_started when idle.',
      {},
      handler(async () =>
        formatJsonResult(await state.client.workspacePreflight()),
      ),
    ),
  ];
}

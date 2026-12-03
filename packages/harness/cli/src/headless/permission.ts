/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * headless 的 named-tool 权限通道：把宿主的 `canUseTool` 落到
 * `--permission-prompt-tool <tool-name>` 指向的本地工具上。
 *
 * stdio 通道复用 `sdk/handlers/session/sessionHost.ts` 的 `can_use_tool` 反向请求；
 * named 通道没有 wire，只有「执行工具 → 解析 JSON 判决」两步，所以实现放在这里，
 * 由 headlessSession 在构造 ThreadHost 时替换 `requests.canUseTool`。
 *
 * 日本語
 * headless の named-tool（名前付きツール）権限チャネル。ホストの `canUseTool`（ツール使用可否の問い合わせ）を、
 * `--permission-prompt-tool <tool-name>` で指定されたローカルのツールの実行に置き換える。
 *
 * stdio チャネルは `sdk/handlers/session/sessionHost.ts` の `can_use_tool` 逆方向リクエストを流用する。
 * 一方 named チャネルには通信路（wire）が無く、「ツールを実行 → 結果の JSON 判定を解析」の 2 段階だけなので、
 * 実装をここに置き、headlessSession が ThreadHost を組み立てる際に `requests.canUseTool` を差し替える。
 */

// 【補足】このファイルの役割: 権限確認を「指定名のツール（例: MCP サーバーが提供する承認用ツール）を呼び、
// その出力 JSON を許可/拒否として解釈する」方式で実装する。
// 主な利用箇所:
//   - createNamedToolAskHandler(): headlessSession.ts の createThreadHost() で canUseTool に設定される。
//   - applyUpdatedPermissions(): 上記と、stdio チャネル（askOverControlChannel）の両方で権限ルール更新に使う。
// 失敗（ツールが無い・実行エラー・空応答・不正 JSON）はすべて deny（拒否）に倒す、安全側の設計。

import { randomUUID } from 'node:crypto';
import {
  applyUpdatesToRules,
  partListUnionToString,
  type AnyDeclarativeTool,
  type Config,
  type PermissionUpdate,
  type ToolResult,
} from '@qwen-code/core';
import type {
  ThreadCanUseToolDecision,
  ThreadCanUseToolRequest,
  ThreadReverseRequestOptions,
} from '../thread-manager/thread-session/contract/hostContext.js';
import { normalizeProtocolError } from '../thread-manager/support/protocolError.js';

// 【補足】承認ツールの応答を解析した中間表現。allowed が判定本体で、他は付随情報。
interface ParsedPermissionDecision {
  allowed: boolean;
  reason?: string;
  updatedInput?: Record<string, unknown>;
  updatedPermissions?: PermissionUpdate[];
  permissionScope?: 'once' | 'session' | 'persist';
  interrupt?: boolean;
}

// 【補足】ThreadHostRequests.canUseTool として使えるハンドラー関数を生成して返す（高階関数）。
// getConfig を関数で受け取るのは、ハンドラー生成時点ではまだセッションの Config が無い場合があり、
// 呼び出し時点の Config を遅延取得するため。
// 許可時は権限ルール更新を Config に反映し、updatedInput が無ければ元の入力をそのまま使う。
export function createNamedToolAskHandler(params: {
  readonly getConfig: () => Config;
  readonly permissionPromptToolName: string;
}): (
  request: ThreadCanUseToolRequest,
  options?: ThreadReverseRequestOptions,
) => Promise<ThreadCanUseToolDecision> {
  return async (request, options) => {
    const decision = await callNamedPermissionPromptTool({
      config: params.getConfig(),
      permissionPromptToolName: params.permissionPromptToolName,
      requestedToolName: request.toolName,
      requestedToolInput: isRecord(request.input) ? request.input : {},
      requestedToolUseId: request.toolUseId || randomUUID(),
      ...(request.permissionKind === undefined
        ? {}
        : { permissionKind: request.permissionKind }),
      details: request.details,
      signal: options?.signal,
    });
    if (decision.allowed) {
      applyUpdatedPermissions(
        params.getConfig(),
        decision.updatedPermissions,
      );
      return {
        behavior: 'allow',
        updatedInput: decision.updatedInput ?? request.input,
        ...(decision.permissionScope === undefined
          ? {}
          : { permissionScope: decision.permissionScope }),
      };
    }
    return {
      behavior: 'deny',
      message:
        decision.reason ?? 'Permission denied by permission prompt tool',
      interrupt: decision.interrupt === true,
    };
  };
}

// 【補足】承認ツールを実際に呼び出して判定を得る。手順:
//   1. ツールレジストリから承認ツールを探す（無ければ deny）
//   2. { tool_name, input, tool_use_id, permission_kind?, details? } を入力として build → execute
//      （signal が無ければ中断されない新しい AbortController の signal を渡す）
//   3. 実行結果のテキスト（llmContent、無ければ returnDisplay）を取り出す
//   4. JSON.parse → parsePermissionDecision() で判定に変換。
//      許可かつ updatedInput が空オブジェクトなら「入力変更なし」とみなし元の入力を使う。
export async function callNamedPermissionPromptTool(params: {
  readonly config: Config;
  readonly permissionPromptToolName: string;
  readonly requestedToolName: string;
  readonly requestedToolInput: Record<string, unknown>;
  readonly requestedToolUseId: string;
  readonly permissionKind?: string;
  readonly details?: unknown;
  readonly signal: AbortSignal | undefined;
}): Promise<ParsedPermissionDecision> {
  const promptTool = resolveNamedPermissionPromptTool(
    params.config,
    params.permissionPromptToolName,
  );
  if (!promptTool) {
    return deny(
      `Permission prompt tool "${params.permissionPromptToolName}" was not found.`,
    );
  }

  let result: ToolResult;
  try {
    const promptInput: Record<string, unknown> = {
      tool_name: params.requestedToolName,
      input: params.requestedToolInput,
      tool_use_id: params.requestedToolUseId,
    };
    if (params.permissionKind) {
      promptInput['permission_kind'] = params.permissionKind;
    }
    if (params.details !== undefined) {
      promptInput['details'] = params.details;
    }
    result = await promptTool
      .build(promptInput)
      .execute(params.signal ?? new AbortController().signal);
  } catch (error) {
    return deny(
      `Permission prompt tool "${params.permissionPromptToolName}" failed: ${normalizeProtocolError(error).error}`,
    );
  }

  if (result.error) {
    return deny(
      result.error.message ||
        `Permission prompt tool "${params.permissionPromptToolName}" failed.`,
    );
  }

  const responseText = extractNamedPermissionPromptToolResponse(result);
  if (!responseText) {
    return deny(
      `Permission prompt tool "${params.permissionPromptToolName}" returned an empty response.`,
    );
  }

  try {
    const decision = parsePermissionDecision(JSON.parse(responseText));
    if (
      decision.allowed &&
      decision.updatedInput &&
      Object.keys(decision.updatedInput).length === 0
    ) {
      return { ...decision, updatedInput: params.requestedToolInput };
    }
    return decision;
  } catch (error) {
    return deny(
      `Permission prompt tool "${params.permissionPromptToolName}" returned invalid JSON: ${normalizeProtocolError(error).error}`,
    );
  }
}

// 【補足】承認側が返した権限ルール更新（例: 「このコマンドは今後常に許可」）を、
// セッションの権限マネージャー（config.permission）の現在のルールに適用する。
// `?.length` はオプショナルチェーン: updatedPermissions が undefined でも例外にならず undefined を返す。
export function applyUpdatedPermissions(
  config: Config,
  updatedPermissions: readonly PermissionUpdate[] | undefined,
): void {
  if (!updatedPermissions?.length) return;
  const permission = config.permission;
  if (!permission) return;
  permission.setRules(
    applyUpdatesToRules(permission.getRules(), [...updatedPermissions]).rules,
  );
}

// 【補足】ツールレジストリから名前でツールを引く。プロパティ toolRegistry と
// メソッド getToolRegistry() の両方に対応する（Config の実装差を吸収するため【推測】）。
function resolveNamedPermissionPromptTool(
  config: Config,
  permissionPromptToolName: string,
): AnyDeclarativeTool | undefined {
  return (
    config.toolRegistry?.getTool(permissionPromptToolName) ??
    config.getToolRegistry?.().getTool?.(permissionPromptToolName)
  );
}

function extractNamedPermissionPromptToolResponse(
  result: ToolResult,
): string | undefined {
  const llmText = partListUnionToString(result.llmContent).trim();
  if (llmText) {
    return llmText;
  }
  return typeof result.returnDisplay === 'string'
    ? result.returnDisplay.trim()
    : undefined;
}

function deny(reason: string): ParsedPermissionDecision {
  return { allowed: false, reason };
}

// 【補足】承認ツールが返す JSON を判定に変換する。2 種類の形式を受け付ける:
//   A. { behavior: 'allow' | 'allow_session' | それ以外, message?, interrupt?, updatedInput?, ... }
//      'allow_session' はスコープを 'session' に固定した許可。それ以外の behavior は拒否。
//   B. { allowed: boolean, reason?, updatedInput?, ... }（旧形式【推測】）
// どちらでもなければ「認識できない応答」として拒否。
function parsePermissionDecision(inner: unknown): ParsedPermissionDecision {
  if (!inner || typeof inner !== 'object') {
    return { allowed: false, reason: 'Unrecognizable permission response' };
  }

  const record = inner as Record<string, unknown>;
  const updatedPermissions = Array.isArray(record['updatedPermissions'])
    ? (record['updatedPermissions'] as PermissionUpdate[])
    : undefined;

  if ('behavior' in record) {
    if (
      record['behavior'] === 'allow' ||
      record['behavior'] === 'allow_session'
    ) {
      return {
        allowed: true,
        permissionScope:
          record['behavior'] === 'allow_session'
            ? 'session'
            : extractPermissionScope(record),
        updatedInput: extractUpdatedInput(record),
        updatedPermissions,
      };
    }
    return {
      allowed: false,
      reason: isStringProp(record, 'message')
        ? record['message']
        : 'Permission denied by SDK',
      interrupt: isBooleanProp(record, 'interrupt')
        ? record['interrupt']
        : undefined,
    };
  }

  if ('allowed' in record && isBooleanProp(record, 'allowed')) {
    return record['allowed']
      ? {
          allowed: true,
          permissionScope: extractPermissionScope(record),
          updatedInput: extractUpdatedInput(record),
          updatedPermissions,
        }
      : {
          allowed: false,
          reason: isStringProp(record, 'reason')
            ? record['reason']
            : undefined,
        };
  }

  return {
    allowed: false,
    reason: 'Unrecognizable permission response format',
  };
}

// 【補足】スコープのキー名の揺れ（permission_scope / permissionScope / scope）を吸収する。
function extractPermissionScope(
  record: Record<string, unknown>,
): 'once' | 'session' | 'persist' | undefined {
  const value =
    record['permission_scope'] ??
    record['permissionScope'] ??
    record['scope'];
  return value === 'session' || value === 'once' || value === 'persist'
    ? value
    : undefined;
}

function extractUpdatedInput(
  record: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const updatedInput = record['updatedInput'];
  return isRecord(updatedInput) ? updatedInput : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringProp(
  record: Record<string, unknown>,
  key: string,
): record is Record<string, string> {
  return typeof record[key] === 'string';
}

function isBooleanProp(
  record: Record<string, unknown>,
  key: string,
): record is Record<string, boolean> {
  return typeof record[key] === 'boolean';
}

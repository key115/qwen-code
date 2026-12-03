/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（Skill / サブエージェント / MCP ツール / プラグインコマンド）の 1 回の実行記録を、
// Hook（PostToolUse 等）に渡す「固定フィールド（extensionExecution）」と「計測用属性（extensionFeatures）」のスナップショットに変換する。
// 主な呼び出し元:
//   - packages/harness/core/src/core/coreToolHookTriggers.ts（ツール実行後の Hook 発火時）
//   - packages/harness/core/src/skills/skillCallLifecycle.ts（Skill 実行）
//   - packages/harness/core/src/plugins/plugin-command-lifecycle.ts（プラグインコマンド実行）
// 型定義と正規化処理は ./extension-features.ts、共通属性の収集は ./extension-feature-common.ts にある。

import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import type { SkillDefinition } from '@qwen-code/resource';
import type { ToolResult } from '../tools/tools.js';
import { partToString } from '../utils/partUtils.js';
import { sanitizeErrorMessage } from '../utils/agent-sanitization-utils.js';
import { captureExtensionCommonFeatures } from './extension-feature-common.js';
import {
  normalizeContentLength,
  normalizeExtensionFeatures,
  normalizePluginMarketplaceFeatures,
  type ExtensionExecutionRawRecord,
  type ExtensionExecutionSnapshot,
} from './extension-features.js';

/** 将一次扩展执行的原始记录拆成固定字段和 features；采集入口决定计时起止。 （1 回の拡張実行の生記録を固定フィールドと features に分割する。計測の開始・終了は収集の入口側で決める） */
// 【補足】引数:
//   - kind: 拡張の種類。'skill' | 'subagent' | 'mcp' | 'plugin' のユニオン型（文字列リテラル型）で、Java の enum に相当する
//   - rawRecord: 呼び出し側が集めた生データ（所要時間 durationMs、ツール名など）
//   - result / error: ツール結果、または投げられた例外（どちらか、あるいは両方 undefined）
//   - eventTs: イベント時刻
// 処理の流れ:
//   1. 失敗判定とエラーメッセージ・エラー種別・コンテンツ長を算出
//   2. タイムアウト／中断（AbortError）／エラー／成功のいずれかの status を決定
//   3. MCP の場合は result.data から決められた診断項目だけをコピー
//   4. 共通属性を収集し、固定フィールドは Object.freeze で不変化、features は正規化して返す
export async function captureExtensionExecution(
  config: Config,
  kind: 'skill' | 'subagent' | 'mcp' | 'plugin',
  rawRecord: Partial<ExtensionExecutionRawRecord>,
  result: ToolResult | undefined,
  error: unknown,
  eventTs: string,
): Promise<ExtensionExecutionSnapshot> {
  const facts = { ...rawRecord };
  const marketplaceFeatures = normalizePluginMarketplaceFeatures(
    facts.pluginMarketplace,
  );

  // 【補足】例外が投げられた／結果に error がある／isError フラグが立っている、のいずれかなら失敗とみなす。
  const failed =
    error !== undefined ||
    result?.error !== undefined ||
    result?.isError === true;
  const rawMessage =
    error !== undefined
      ? error instanceof Error
        ? error.message
        : String(error)
      : (result?.error?.message ??
        (result?.isError
          ? partToString(
            result.llmContent,
            { verbose: true }
          )
          : ''));
  const errorType =
    result?.error?.type ?? (kind === 'plugin' ? (facts.errorType ?? '') : '');
  // 返回工具错误时沿用错误结果的长度；直接抛异常没有结果，长度留空。
  // （訳）ツールがエラー結果を返した場合はそのエラー結果の長さを使う。例外を直接投げた場合は結果が無いので長さは空にする。
  const length =
    result === undefined
      ? undefined
      : result.error
        ? result.error.message.length
        : partToString(
          result.llmContent,
          { verbose: true }
        ).length;
  const contentLength = normalizeContentLength(
    result !== undefined,
    length
  );

  // 【補足】TypeScript の catch で得る値は unknown 型なので、オブジェクトであることを確認してから
  // name / code / cause.code を読める形に型アサーション（as）する。
  // timedOut は「TimeoutError」「ネットワーク・undici・MCP のタイムアウトコード」「MCP 診断の outcome が timeout」のいずれかで判定。
  // status は呼び出し側が明示指定していればそれを優先し、なければ timeout → cancelled → error → success の順で決める。
  const originalError =
    error !== undefined && typeof error === 'object' && error !== null
      ? (error as {
        name?: unknown;
        code?: unknown;
        cause?: { code?: unknown };
      })
      : undefined;
  const timedOut =
    originalError?.name === 'TimeoutError' ||
    [
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
      'ERR_MCP_REQUEST_TIMEOUT',
    ].includes(String(originalError?.code ?? '')) ||
    dataOutcome(result) === 'timeout';
  const status =
    facts.status ||
    (timedOut
      ? 'timeout'
      : originalError?.name === 'AbortError'
        ? 'cancelled'
        : failed
          ? 'error'
          : 'success');

  // 错误码只取明确的 code，不从错误文本猜测，也不生成兜底码。
  // （訳）エラーコードは明示的な code だけを採用する。エラーメッセージから推測したり、代替のコードを生成したりはしない。
  // 【補足】errorMessage は sanitizeErrorMessage() でパスや秘密情報などを除去してから記録する【推測】。
  // resultKind は「結果なし→''」「失敗系→status」「長さ 0→'empty'」「MCP→'mcp' か 'text'」「その他→kind」の順で決める。
  const selected: Partial<ExtensionExecutionRawRecord> = {
    ...facts,
    ...(kind === 'mcp' ? {} : marketplaceFeatures),
    success: !failed && status === 'success',
    status,
    errorMessage: rawMessage ? sanitizeErrorMessage(rawMessage) : '',
    errorType,
    errorCode:
      explicitCode(facts.errorCode) ??
      explicitCode(originalError?.code) ??
      explicitCode(originalError?.cause?.code) ??
      (kind === 'mcp' ? mcpErrorCode(result) : undefined) ??
      '',
    contentLength,
    resultKind:
      result === undefined
        ? ''
        : status !== 'success'
          ? status
          : contentLength === 0
            ? 'empty'
            : kind === 'mcp'
              ? facts.toolOrigin === 'mcp'
                ? 'mcp'
                : 'text'
              : kind,
  };
  // 只读取约定的 MCP 诊断项，不把工具的整个 data 对象带入度量。
  // （訳）取り決めた MCP 診断項目だけを読み取り、ツールの data オブジェクト全体を計測データに持ち込まない。
  // 【補足】diagnosticKeys は [features 側のキー名（camelCase）, result.data 側のキー名（snake_case）] の組の配列。
  // `as const` を付けるとタプル（固定長・各要素がリテラル型）として扱われ、key が ExtensionFeatures のキーとして型付けされる。
  const data = result?.data;
  const diagnosticKeys = [
    ['mcpServerName', 'mcp_server_name'],
    ['mcpTransport', 'mcp_transport'],
    ['mcpOperation', 'mcp_operation'],
    ['mcpInvocationPath', 'mcp_invocation_path'],
    ['mcpTargetToolName', 'mcp_target_tool_name'],
    ['mcpOperationOutcome', 'mcp_operation_outcome'],
    ['mcpDiscoveryFirstPromptId', 'mcp_discovery_first_prompt_id'],
    ['mcpListRank', 'mcp_list_rank'],
    ['mcpDiscoveryOps', 'mcp_discovery_ops'],
    ['mcpDispatchSuccess', 'mcp_dispatch_success'],
    ['mcpServerResponded', 'mcp_server_responded'],
    ['mcpSemanticSuccess', 'mcp_semantic_success'],
    ['mcpListKeywordUsed', 'mcp_list_keyword_used'],
    ['mcpListServerUsed', 'mcp_list_server_used'],
    ['mcpListIncludeDescription', 'mcp_list_include_description'],
    ['mcpDiscoverySameTurn', 'mcp_discovery_same_turn'],
  ] as const;
  for (const [key, source] of diagnosticKeys) {
    if (kind === 'mcp' && data?.[source] !== undefined)
      Object.assign(
        selected,
        { [key]: data[source] }
      );
  }
  const common = await captureExtensionCommonFeatures(
    config,
    randomUUID(),
    eventTs,
  );
  // 【補足】表示・集計用の名前。種別ごとに最も具体的な名前を選び、何も無ければ 'unknown'。
  // `||` を使っているので空文字 '' も「無い」とみなして次の候補へ進む（`??` は null/undefined のみ）。
  const name =
    kind === 'skill'
      ? selected.skillName || selected.toolName || 'unknown'
      : kind === 'subagent'
        ? selected.subagentType || selected.toolName || 'unknown'
        : kind === 'plugin'
          ? selected.pluginName || 'unknown'
          : selected.mcpTargetToolName || selected.toolName || 'unknown';

  // Hook 触发前固定快照：名称、耗时、状态和错误信息始终独立于 features。
  // （訳）Hook 発火前にスナップショットを固定する。名前・所要時間・状態・エラー情報は常に features とは別に保持する。
  // 【補足】`...(cond ? { x } : {})` は「条件が真のときだけプロパティを追加する」TypeScript/JavaScript の定番イディオム。
  // Object.freeze で凍結し、Hook 側が値を書き換えられないようにしている。
  return {
    extensionExecution: Object.freeze({
      kind,
      ...(kind === 'mcp' ? { pluginMarketplaceFeatures: marketplaceFeatures } : {}),
      ...(kind !== 'plugin' && selected.pluginName?.trim()
        ? { pluginName: selected.pluginName.trim() }
        : {}),
      name,
      status,
      ...(typeof selected.durationMs === 'number' &&
        Number.isFinite(selected.durationMs) &&
        selected.durationMs >= 0
        ? { durationMs: selected.durationMs }
        : {}),
      ...(errorType ? { errorType } : {}),
      ...(selected.errorCode ? { errorCode: selected.errorCode } : {}),
    }),
    extensionFeatures: normalizeExtensionFeatures(
      kind,
      {
        ...selected,
        ...common,
      }
    ),
  };
}

// 【補足】MCP ツール結果の診断データから操作結果（'timeout' など）を取り出す。
function dataOutcome(result: ToolResult | undefined): unknown {
  return result?.data?.['mcp_operation_outcome'];
}

// 【補足】空でない文字列、または有限の数値のときだけエラーコードとして採用し、文字列で返す。それ以外は undefined。
function explicitCode(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function mcpErrorCode(result: ToolResult | undefined): string | undefined {
  // MCP 只读取协议层保留下来的明确错误码，不解析展示给模型的错误文本。
  // （訳）MCP ではプロトコル層が保持している明示的なエラーコードだけを読む。モデルに見せるエラー文は解析しない。
  const diagnostic = result?.data?.['mcp_error'];
  if (!diagnostic || typeof diagnostic !== 'object') return undefined;
  const codes = diagnostic as { errorCode?: unknown; errorCauseCode?: unknown };
  return explicitCode(codes.errorCode) ?? explicitCode(codes.errorCauseCode);
}

/** 记录实际激活的 Skill，包括被 PreToolUse 改写后的目标。 （実際に有効化された Skill を記録する。PreToolUse Hook で書き換えられた後の対象も含む） */
// 【補足】Skill 定義から計測用の生記録（rawRecord の一部）を作る。プラグイン由来の Skill ならマーケットプレイス情報も付ける。
// 呼び出し元: core/coreToolHookTriggers.ts、tools/activate-skill.ts、skills/skillCallLifecycle.ts。
export function captureSkillFeatureFacts(
  skill: SkillDefinition | null | undefined,
  activationSource: string,
): Partial<ExtensionExecutionRawRecord> {
  return {
    skillName: skill?.name ?? '',
    pluginMarketplace: skill?.source === 'plugin' && skill.plugin
      ? { ...skill.plugin }
      : undefined,
    ...(skill?.source === 'plugin' && skill.pluginName
      ? { pluginName: skill.pluginName }
      : {}),
    skillSource: skill?.source ?? (skill?.isBuiltin ? 'built-in' : ''),
    activationSource,
    resourceSoftlink: skill?.resourceLocation?.softlink ?? '',
    resourcePathBase: skill?.resourceLocation?.base ?? '',
    resourceRelativePath: skill?.resourceLocation?.relativePath ?? '',
  };
}

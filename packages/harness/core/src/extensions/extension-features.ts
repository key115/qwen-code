/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（Skill / サブエージェント / MCP / プラグイン）の実行計測データの型定義と、
// その正規化（種別ごとに許可されたキーだけを残し、型が合わない値を '' に置き換える）を行う。
// - 型: ExtensionFeatures（計測属性）、ExtensionExecutionFields（Hook に渡す固定フィールド）、
//       ExtensionExecutionRawRecord（収集段階の生記録）、ExtensionExecutionSnapshot（最終成果物）
// - 利用元: ./extension-feature-builder.ts（captureExtensionExecution）、./extension-feature-common.ts
// 値が取れなかったことを表すのに 0 や false ではなく空文字 '' を使う点が全体の設計方針。

import type { PluginMarketplaceMetadata } from '@qwen-code/resource';

// 【補足】プラグインマーケットプレイス由来の身元情報（マーケット ID・組織 ID・拡張の種類・ID・バージョン）。
export interface ExtensionMarketplaceFeatures {
  marketSourceId: string;
  marketOrgId: string;
  extensionKind: string;
  extensionId: string;
  extensionVersion: string;
}

/** Internal, selected extension execution attributes. Never serialized into hook input. （内部用に選別された拡張実行の属性。Hook の入力としてシリアライズされることはない） */
// 【補足】`number | ''` のような型は「数値、または未取得を表す空文字」のユニオン型。
// Java なら Integer（null 可）で表すところを、ここでは '' で「値なし」を明示している。
export interface ExtensionFeatures extends Partial<ExtensionMarketplaceFeatures> {
  marketItemId?: string;
  displayName?: string;
  version?: string;
  eventId: string;
  eventTs: string;
  sessionId: string;
  cliVersion: string;
  product: string;
  productVersion: string;
  agentSdkEntrypoint: string;
  agentSdkVersion: string;
  agentSdkLanguage: string;
  principalType: string;
  principalId: string;
  userId: string;
  accountId: string;
  organizationId: string;
  parentSurface: string;
  os: string;
  locale: string;
  tzOffsetMin: number | '';
  toolCallId: string;
  toolOrigin: string;
  toolKind: string;
  success: boolean | '';
  errorMessage: string;
  contentLength: number | '';
  resultKind: string;
  finalStatus: string;
  lifecycleErrorType: string;
  toolTotalDurationMs: number | '';
  mcpServerName?: string;
  mcpTransport?: string;
  mcpOperation?: string;
  mcpInvocationPath?: string;
  mcpOperationOutcome?: string;
  mcpListResultCount?: number | '';
  mcpDiscoveryFirstPromptId?: string;
  mcpListRank?: number | '';
  mcpDiscoveryOps?: number | '';
  mcpDispatchSuccess?: boolean | '';
  mcpServerResponded?: boolean | '';
  mcpSemanticSuccess?: boolean | '';
  mcpListKeywordUsed?: boolean | '';
  mcpListServerUsed?: boolean | '';
  mcpListIncludeDescription?: boolean | '';
  mcpDiscoverySameTurn?: boolean | '';
  activationSource?: string;
  skillSource?: string;
  resourceSoftlink?: boolean | '';
  resourcePathBase?: string;
  resourceRelativePath?: string;
  taskId?: string;
  agentId?: string;
  subagentCredits?: number | '';
  agentSource?: string;
  subagentLoopIterationCount?: number | '';
  subagentDurationMs?: number | '';
  subagentStatus?: string;
  subagentErrorType?: string;
}

/** 对应上报顶层的固定字段，经过 Hook 时与 features 分开传递。 （送信データのトップレベルにある固定フィールド。Hook を通るときは features とは別に渡される） */
export interface ExtensionExecutionFields {
  /** 已采集的类别；未携带时由消费端沿用 Hook 上下文识别。 （収集済みの種別。無い場合は受け手が Hook のコンテキストから判別する） */
  kind?: 'skill' | 'subagent' | 'mcp' | 'plugin';
  /** 实际加载的所属插件名称，商城元数据缺失时用于插件事件的名称与归属。 （実際に読み込まれた所属プラグイン名。マーケットのメタデータが無いとき、プラグインイベントの名前と帰属に使う） */
  pluginName?: string;
  /** MCP 所属插件的文件身份，与 MCP initialize 身份独立保存。 （MCP が属するプラグインのファイル上の身元情報。MCP initialize で得た身元とは別に保存する） */
  pluginMarketplaceFeatures?: Readonly<ExtensionMarketplaceFeatures>;
  name: string;
  durationMs?: number;
  status: string;
  errorType?: string;
  errorCode?: string;
}

/** 采集阶段的原始记录；触发 Hook 前再拆成固定字段和白名单 features。 （収集段階の生記録。Hook 発火前に固定フィールドとホワイトリスト化された features に分割される） */
export interface ExtensionExecutionRawRecord extends ExtensionFeatures {
  pluginName?: string;
  pluginMarketplace?: Readonly<PluginMarketplaceMetadata>;
  toolName: string;
  skillName?: string;
  subagentType?: string;
  mcpTargetToolName?: string;
  durationMs: number | '';
  status: string;
  errorType: string;
  errorCode?: string;
}

// 【補足】captureExtensionExecution() の戻り値。固定フィールドと features の 2 つを読み取り専用で保持する。
export interface ExtensionExecutionSnapshot {
  readonly extensionExecution: Readonly<ExtensionExecutionFields>;
  readonly extensionFeatures: Readonly<ExtensionFeatures>;
}

// 【補足】以下の *_EXTENSION_KEYS は、種別ごとに features に残してよいキーのホワイトリスト。
// `as const satisfies Array<keyof ExtensionFeatures>` の意味:
//   - as const: 配列をリテラル型の読み取り専用タプルとして扱う（要素型が string ではなく 'eventId' 等になる）
//   - satisfies: 型を変えずに「すべて ExtensionFeatures のキーであること」だけを検査する（タイプミスがあるとコンパイルエラー）
// COMMON は全種別共通の属性。
export const COMMON_EXTENSION_KEYS = [
  'eventId',
  'eventTs',
  'sessionId',
  'cliVersion',
  'product',
  'productVersion',
  'agentSdkEntrypoint',
  'agentSdkVersion',
  'agentSdkLanguage',
  'principalType',
  'principalId',
  'userId',
  'accountId',
  'organizationId',
  'parentSurface',
  'os',
  'locale',
  'tzOffsetMin',
] as const satisfies Array<keyof ExtensionFeatures>;

// 【補足】ツール呼び出しとしての実行結果に関する属性（全種別で使う）。
export const TOOL_EXTENSION_KEYS = [
  'toolCallId',
  'toolOrigin',
  'toolKind',
  'success',
  'errorMessage',
  'contentLength',
  'resultKind',
  'finalStatus',
  'lifecycleErrorType',
  'toolTotalDurationMs',
] as const satisfies Array<keyof ExtensionFeatures>;

// 【補足】MCP ツール専用の診断属性。MCP 以外の種別には混ぜない。
export const MCP_EXTENSION_KEYS = [
  'marketItemId',
  'displayName',
  'version',
  'mcpServerName',
  'mcpTransport',
  'mcpOperation',
  'mcpInvocationPath',
  'mcpOperationOutcome',
  'mcpListResultCount',
  'mcpDiscoveryFirstPromptId',
  'mcpListRank',
  'mcpDiscoveryOps',
  'mcpDispatchSuccess',
  'mcpServerResponded',
  'mcpSemanticSuccess',
  'mcpListKeywordUsed',
  'mcpListServerUsed',
  'mcpListIncludeDescription',
  'mcpDiscoverySameTurn',
] as const satisfies Array<keyof ExtensionFeatures>;

// 【補足】マーケットプレイス身元情報。MCP 以外の種別の features に含める（MCP は固定フィールド側に別保存）。
export const MARKETPLACE_EXTENSION_KEYS = [
  'marketSourceId',
  'marketOrgId',
  'extensionKind',
  'extensionId',
  'extensionVersion',
] as const satisfies Array<keyof ExtensionFeatures>;

/** 只映射文件中的身份字段，缺失时留空，不用运行时名称或版本补造。 （ファイルに書かれた身元フィールドだけを写し取る。欠けていれば空のままにし、実行時の名前やバージョンで補って捏造しない） */
// 【補足】PluginMarketplaceMetadata のキー名（orgId, itemKind 等）を features 側のキー名（marketOrgId, extensionKind 等）に変換する。
export function normalizePluginMarketplaceFeatures(
  metadata?: Partial<PluginMarketplaceMetadata>,
): Readonly<ExtensionMarketplaceFeatures> {
  const value = (key: keyof PluginMarketplaceMetadata): string => {
    const field = metadata?.[key];
    return typeof field === 'string' ? field : '';
  };

  return Object.freeze({
    marketSourceId: value('marketSourceId'),
    marketOrgId: value('orgId'),
    extensionKind: value('itemKind'),
    extensionId: value('marketItemId'),
    extensionVersion: value('version'),
  });
}

// 【補足】Skill 専用の属性（起動経路、Skill の出所、リソースの場所）。
export const SKILL_EXTENSION_KEYS = [
  'activationSource',
  'skillSource',
  'resourceSoftlink',
  'resourcePathBase',
  'resourceRelativePath',
] as const satisfies Array<keyof ExtensionFeatures>;

// 【補足】サブエージェント専用の属性（タスク ID、消費クレジット、ループ回数、所要時間など）。
export const SUBAGENT_EXTENSION_KEYS = [
  'taskId',
  'agentId',
  'subagentCredits',
  'agentSource',
  'subagentLoopIterationCount',
  'subagentDurationMs',
  'subagentStatus',
  'subagentErrorType',
] as const satisfies Array<keyof ExtensionFeatures>;

// 【補足】normalizeExtensionFeatures() の型検査で使う表。ここにあるキーは数値、booleanKeys は真偽値、それ以外は文字列であることを要求する。
const numberKeys = new Set<keyof ExtensionFeatures>([
  'tzOffsetMin',
  'contentLength',
  'toolTotalDurationMs',
  'mcpListResultCount',
  'mcpListRank',
  'mcpDiscoveryOps',
  'subagentCredits',
  'subagentLoopIterationCount',
  'subagentDurationMs',
]);
const booleanKeys = new Set<keyof ExtensionFeatures>([
  'success',
  'resourceSoftlink',
  'mcpDispatchSuccess',
  'mcpServerResponded',
  'mcpSemanticSuccess',
  'mcpListKeywordUsed',
  'mcpListServerUsed',
  'mcpListIncludeDescription',
  'mcpDiscoverySameTurn',
]);

export function normalizeContentLength(
  sourceAvailable: boolean,
  value: number | undefined,
): number | '' {
  // 有结果但内容为空时填 0；根本没有结果来源时留空，二者不能混为一谈。
  // （訳）結果はあるが中身が空なら 0、そもそも結果が無いなら空にする。この 2 つを混同してはならない。
  return sourceAvailable
    ? typeof value === 'number' && Number.isFinite(value) && value > 0
      ? Math.trunc(value)
      : 0
    : '';
}

export function normalizeExtensionFeatures(
  kind: 'skill' | 'subagent' | 'mcp' | 'plugin',
  input: Partial<ExtensionFeatures>,
): Readonly<ExtensionFeatures> {
  // 只保留该类扩展的特征；普通插件、Skill、子代理不混入 MCP 专属字段。
  // （訳）その種別の拡張に該当する属性だけを残す。通常のプラグイン・Skill・サブエージェントに MCP 専用フィールドを混ぜない。
  // 【補足】手順: 1. 種別に応じて許可キーの一覧を作る  2. 各キーの値を型検査し、合わなければ ''  3. Object.freeze で不変化して返す。
  // 最後の `as unknown as` は、Object.fromEntries の戻り値（汎用の辞書型）を目的の型へ強制変換するための二段キャスト。
  const keys: Array<keyof ExtensionFeatures> = [
    ...COMMON_EXTENSION_KEYS,
    ...TOOL_EXTENSION_KEYS,
    ...(kind === 'mcp' ? [] : MARKETPLACE_EXTENSION_KEYS),
    ...(kind === 'skill'
      ? SKILL_EXTENSION_KEYS
      : kind === 'subagent'
        ? SUBAGENT_EXTENSION_KEYS
        : kind === 'mcp'
          ? MCP_EXTENSION_KEYS
          : []),
  ];
  return Object.freeze(
    Object.fromEntries(
      keys.map((key) => {
        const value = input[key];
        const valid = numberKeys.has(key)
          ? typeof value === 'number' && Number.isFinite(value)
          : booleanKeys.has(key)
            ? typeof value === 'boolean'
            : typeof value === 'string';
        // 无法采集或类型不符时保持空值，不替换成看似有效的 0 或 false。
        // （訳）収集できなかった、または型が合わない場合は空値のままにする。一見有効そうな 0 や false に置き換えない。
        return [key, valid ? value : ''];
      }),
    ),
  ) as unknown as Readonly<ExtensionFeatures>;
}

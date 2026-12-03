/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ACP 协议侧的纯投影与产品映射：wire 形状的权限选项/内容、模式与模型视图、
 * 登录方式与认证隔离。会话生命周期不在这里——那归 ThreadManager。
 *
 * 日本語
 * ACP プロトコル側の純粋な投影（変換）と製品向けのマッピング: ワイヤー形式（通信上の JSON の形）の権限選択肢や内容、
 * モードとモデルのビュー、ログイン方式と認証の分離。セッションのライフサイクルはここには無い（それは ThreadManager の担当）。
 * 【補足】このファイルの役割: acpServer.ts / acpSessionHost.ts から使われる、状態を持たない変換関数の集まり。
 *   - 権限確認（request_permission）の選択肢・表示内容の生成（toPermissionOptions / buildAcpPermissionContent）
 *   - ask_user_question ツールを ACP の elicitation（フォーム入力要求）に変換する処理
 *   - 権限モード一覧（buildAvailableModes）、モデル一覧の既定アダプター、思考量（reasoning effort）の表示名
 * 純粋関数（副作用なし）にしておくことで単体テストしやすくしている（acpPermissionOptions.test.ts 等）。
 */

import type * as acp from '@agentclientprotocol/sdk';
import {
  BRAND_PROTOCOL_NAMESPACE,
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  PermissionModes,
  ToolConfirmationOutcome,
  runLogger,
  type Config,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';
import { z } from 'zod';
import { safeHostname } from '../ui/utils/urlSecurityUtils.js';
import type { AcpSupportedCommand } from './commandAvailability.js';

// 【補足】request_permission に対するクライアント応答の zod スキーマ（実行時の型検証）。
// outcome は判別可能なユニオン: 'cancelled'（ダイアログを閉じた/ターンが中断された）か、
// 'selected'（optionId の選択肢を選んだ）のどちらか。acpPromptContent.ts と acpSessionHost.ts で parse に使う。
// Java の Bean Validation に近いが、スキーマから TS の型も導出できる点が異なる。
export const RequestPermissionResponseSchema = z.object({
  outcome: z.discriminatedUnion('outcome', [
    z.object({ outcome: z.literal('cancelled') }),
    z.object({
      outcome: z.literal('selected'),
      optionId: z.string(),
    }),
  ]),
});

// 【補足】`Extract<Union, 条件>` はユニオン型から条件に合う型だけを取り出すユーティリティ型。
// ここでは確認詳細（SerializableConfirmationDetails）のうち type が ask_user_question のものに絞っている。
export type AskUserConfirmationDetails = Extract<
  SerializableConfirmationDetails,
  { type: typeof ASK_USER_TOOL_NAME }
>;

// 【補足】ACP クライアントに提示する「選択可能なモデル一覧」と「思考量（reasoning effort）の設定項目」を組み立てる
// アダプター。製品版は独自のモデルカタログを返す実装を差し込める（acp.ts で型を公開）。
// `buildReasoningEffortOption?(...)` の `?` はオプショナルメソッド（実装しなくてもよい）。
export interface AcpModelAdapter {
  buildAvailableModels(config: Config): Promise<{
    availableModels: Array<{
      modelId: string;
      name: string;
      description?: string;
    }>;
    currentModelId: string;
  }>;
  buildReasoningEffortOption?(
    config: Config,
  ): Promise<acp.SessionConfigOption | null>;
}

/** 默认视图：只暴露当前配置模型。 （日本語訳: 既定のビュー。現在設定されているモデルだけを公開する。未設定なら 'auto'） */
// 【補足】acpServer.ts で製品側のアダプターが与えられなかった場合に使われる。
export function createDefaultAcpModelAdapter(): AcpModelAdapter {
  return {
    async buildAvailableModels(config) {
      const currentModelId = config.getModel() || 'auto';
      return {
        availableModels: [{ modelId: currentModelId, name: currentModelId }],
        currentModelId,
      };
    },
  };
}

// 【補足】クライアントが「フォーム形式の elicitation（ユーザーへの入力要求）」に対応しているかを判定する。
// 判定規則:
//   - elicitation 能力そのものが無い → 非対応
//   - form が真値 → 対応
//   - form が明示的に null → 非対応
//   - form 未指定の場合は、url 形式だけを宣言していなければ対応とみなす（form がデフォルトの形式という解釈【推測】）
export function supportsFormElicitation(
  clientCapabilities: acp.ClientCapabilities | undefined,
): boolean {
  const elicitation = clientCapabilities?.elicitation;
  if (!elicitation) return false;
  if (elicitation.form) return true;
  if (elicitation.form === null) return false;
  return !elicitation.url;
}

// 【補足】フォーム elicitation 非対応のクライアントでは、ユーザーに質問する ask_user_question ツールを
// このセッションの deny ルールに追加して使えなくする（質問しても答えを受け取る手段が無いため）。
// acpServer.ts のセッション作成時に呼ばれる。merge: true で既存ルールに追記する。
export function disableAskUserQuestionWithoutElicitation(
  config: Config,
  clientCapabilities: acp.ClientCapabilities | undefined,
): void {
  if (supportsFormElicitation(clientCapabilities)) {
    return;
  }
  const permission = config.permission;
  if (!permission) {
    runLogger.warn(
      '[acp] Unable to disable AskUserQuestion: no permission object is available.',
    );
    return;
  }
  permission.setRules(
    {
      allow: {},
      deny: { session: [ASK_USER_TOOL_NAME] },
      ask: {},
    },
    { merge: true },
  );
}

// 【補足】ask_user_question ツールの質問群を、ACP の elicitation/create リクエスト（JSON Schema 形式のフォーム）に変換する。
// 質問 i ごとに `q{i}` というプロパティを作り、すべて必須にする:
//   - 複数選択（multiSelect）: 配列型。anyOf の各選択肢から 1 個以上を選ぶ
//   - 単一選択: 文字列型。oneOf の選択肢から 1 個を選ぶ
// 各選択肢の説明は description に「ラベル: 説明」として連結する。
// _meta にブランド固有の名前空間でツール名を入れ、クライアントが専用 UI を出せるようにしている【推測】。
// acpSessionHost.ts のツール承認処理から呼ばれる。
export function buildAskUserElicitationRequest(
  sessionId: string,
  toolCallId: string,
  details: AskUserConfirmationDetails,
): acp.CreateElicitationRequest {
  const properties: NonNullable<acp.ElicitationSchema['properties']> = {};
  const required: string[] = [];

  details.questions.forEach((question, index) => {
    const key = `q${index}`;
    required.push(key);
    const description = [
      question.question,
      ...question.options.map(
        (option) => `${option.label}: ${option.description}`,
      ),
    ].join('\n');

    properties[key] = question.multiSelect
      ? {
          type: 'array',
          title: question.header || question.question,
          description,
          minItems: 1,
          maxItems: question.options.length,
          items: {
            anyOf: question.options.map((option) => ({
              const: option.label,
              title: option.label,
            })),
          },
        }
      : {
          type: 'string',
          title: question.header || question.question,
          description,
          oneOf: question.options.map((option) => ({
            const: option.label,
            title: option.label,
          })),
        };
  });

  return {
    mode: 'form',
    sessionId,
    toolCallId,
    message: details.title || 'Answer questions',
    requestedSchema: {
      type: 'object',
      title: details.title,
      properties,
      required,
    },
    _meta: {
      [BRAND_PROTOCOL_NAMESPACE]: {
        toolName: ASK_USER_TOOL_NAME,
      },
    },
  };
}

// 【補足】elicitation の応答を、ask_user_question ツールが期待する `{ answers: { 質問文: 回答 } }` に戻す。
// action が 'accept' 以外（decline / cancel）なら undefined（＝回答なし）を返す。
// 配列（複数選択）はカンマ区切りの文字列に、数値・真偽値は文字列化する。それ以外の型は無視する。
export function buildAskUserPayloadFromElicitation(
  details: AskUserConfirmationDetails,
  response: acp.CreateElicitationResponse,
): { answers: Record<string, string> } | undefined {
  if (response.action !== 'accept') return undefined;

  const answers: Record<string, string> = {};
  const content = response.content ?? {};
  details.questions.forEach((question, index) => {
    const value = content[`q${index}`];
    if (Array.isArray(value)) {
      answers[question.question] = value.join(', ');
    } else if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      answers[question.question] = String(value);
    }
  });

  return { answers };
}

// 【補足】session/new の応答から sessionId だけを除いて session/load の応答形式にする。
// `{ sessionId: _sessionId, ...loadedState }` は「sessionId を取り除いた残り」を得る分割代入（rest 構文）。
// 先頭の _ は「意図的に使わない変数」の慣習（未使用変数の lint を回避）。
export function toLoadedSessionState(
  state: acp.NewSessionResponse,
): acp.LoadSessionResponse {
  const { sessionId: _sessionId, ...loadedState } = state;
  return loadedState;
}

// 【補足】コマンドの引数ヒントを表示用文字列にする。文字列ならそのまま、配列（引数名の一覧）なら
// `<a> <b>` 形式に整形、null/undefined なら null。`hint == null` は null と undefined の両方に一致する（== の緩い比較）。
export function formatCommandArgumentHint(
  hint: AcpSupportedCommand['argumentHint'],
): string | null {
  if (hint == null) {
    return null;
  }
  if (typeof hint === 'string') {
    return hint;
  }
  return hint.map((name) => `<${name}>`).join(' ');
}

// 【補足】ACP の available_commands_update 通知用の AvailableCommand に変換する（acpSessionHost.ts から呼ばれる）。
// ヒントがある場合だけ input プロパティを付ける（`...(条件 ? {...} : {})` は条件付きでプロパティを足す定番パターン）。
export function toAcpAvailableCommand(
  command: AcpSupportedCommand,
): acp.AvailableCommand {
  const hint = formatCommandArgumentHint(command.argumentHint);
  return {
    name: command.name,
    description: command.description,
    ...(hint ? { input: { hint } } : {}),
  };
}

// 【補足】ACP クライアントのモード切り替え UI に出す権限モードの一覧。id は Core の PermissionModes の値そのもの。
//   default: 都度承認 / acceptEdits: 編集ツールを自動承認 / auto: 安全性分類器で自動承認 /
//   dontAsk: 確認せずに拒否 / yolo: 全ツールを自動承認（権限チェックをバイパス）
// plan モードはここには含まれない（exit_plan_mode の承認選択肢で 'plan' として扱われる）。
export function buildAvailableModes(): acp.SessionMode[] {
  return [
    {
      id: PermissionModes.Default,
      name: 'Default',
      description: 'Prompts for approval',
    },
    {
      id: PermissionModes.AcceptEdits,
      name: 'Accept Edits',
      description: 'Auto-approves edit tools',
    },
    {
      id: PermissionModes.Auto,
      name: 'Auto',
      description: 'Auto-approves via the safety classifier',
    },
    {
      id: PermissionModes.DontAsk,
      name: "Don't Ask",
      description: 'Refuses instead of prompting',
    },
    {
      id: PermissionModes.Yolo,
      name: 'Bypass Permissions',
      description: 'Auto-approves all tools',
    },
  ];
}

// 【補足】思考量（reasoning effort）の内部値を表示名に変換する。未知の値はそのまま返す。
// acp.ts 経由で製品側のモデルアダプターからも使われる。
export function formatReasoningEffortName(effort: string): string {
  switch (effort) {
    case 'none':
      return 'None';
    case 'low':
      return 'Low';
    case 'medium':
      return 'Medium';
    case 'high':
      return 'High';
    case 'xhigh':
      return 'Extra High';
    case 'max':
      return 'Max';
    default:
      return effort;
  }
}

// 【補足】select 型の設定項目の選択肢を平坦化する。選択肢はグループ（{ options: [...] }）を含み得るため、
// flatMap でグループを展開して 1 次元の配列にする。select 以外の型なら空配列。
// acpServer.ts の設定値変更（session/set_config_option）で、指定値が許可された値かの検証に使われる。
export function flattenConfigOptionValues(
  option: acp.SessionConfigOption,
): acp.SessionConfigSelectOption[] {
  if (option.type !== 'select') {
    return [];
  }
  return option.options.flatMap((entry) =>
    'options' in entry ? entry.options : [entry],
  );
}

// 【補足】どの確認種別でも末尾に付ける基本の選択肢「許可（1 回）」「拒否」。
// `as const` でリテラル型（'allow_once' など）として固定し、readonly にしている（Java の不変リストに近い）。
const basicPermissionOptions = [
  {
    optionId: ToolConfirmationOutcome.ProceedOnce,
    name: 'Allow',
    kind: 'allow_once',
  },
  {
    optionId: ToolConfirmationOutcome.Cancel,
    name: 'Reject',
    kind: 'reject_once',
  },
] as const;

// 【補足】Core のツール確認詳細（confirmation.type）ごとに、ACP の request_permission で提示する選択肢を作る。
// acpSessionHost.ts のツール承認処理（canUseTool 相当）から呼ばれる。種別ごとの「常に許可」系の追加選択肢:
//   - edit: 変更中でなければ「このセッション中は許可」
//   - exec（シェル）: 永続化可能なら「このコマンド（rootCommand）を常に許可」
//   - mcp: 「この MCP ツールを常に許可」
//   - info（Web 取得）: URL があれば「このホスト名を常に許可」、無ければ「このセッション中は許可」
//   - file_read: 「このセッション中は許可」
//   - exit_plan_mode: 承認後の権限モードを選ぶ専用の 4 択を返す（基本選択肢は付けない）
//   - repeated_tool_call（同一呼び出しの繰り返し検出）: 専用の 3 択を返す
//   - ask_user_question / workflow / video: 追加なし
// 最後に basicPermissionOptions（許可/拒否）を付ける。default の never チェックで種別の追加漏れをコンパイル時に検出する。
export function toPermissionOptions(
  confirmation: SerializableConfirmationDetails,
): acp.PermissionOption[] {
  const options: acp.PermissionOption[] = [];

  switch (confirmation.type) {
    case 'edit':
      if (!confirmation.isModifying) {
        options.push({
          optionId: ToolConfirmationOutcome.ProceedSession,
          name: 'Allow for this session',
          kind: 'allow_always',
        });
      }
      break;
    case 'exec':
      if (confirmation.persistable !== false) {
        options.push({
          optionId: ToolConfirmationOutcome.ProceedPersist,
          name: `Always allow "${confirmation.rootCommand}"`,
          kind: 'allow_always',
        });
      }
      break;
    case 'mcp':
      options.push({
        optionId: ToolConfirmationOutcome.ProceedPersist,
        name: `Always allow "${confirmation.toolDisplayName}"`,
        kind: 'allow_always',
      });
      break;
    case 'info': {
      const isWebFetch = confirmation.urls && confirmation.urls.length > 0;
      if (isWebFetch) {
        const hostname = safeHostname(confirmation.urls![0]);
        options.push({
          optionId: ToolConfirmationOutcome.ProceedPersist,
          name: `Always allow "${hostname}"`,
          kind: 'allow_always',
        });
      } else {
        options.push({
          optionId: ToolConfirmationOutcome.ProceedSession,
          name: 'Allow for this session',
          kind: 'allow_always',
        });
      }
      break;
    }
    case ASK_USER_TOOL_NAME:
      break;
    case EXIT_PLAN_MODE_TOOL_NAME:
      return [
        {
          optionId: 'default',
          name: 'Yes, and manually approve edits',
          kind: 'allow_once',
        },
        {
          optionId: 'acceptEdits',
          name: 'Yes, and auto-accept edits',
          kind: 'allow_always',
        },
        {
          optionId: 'yolo',
          name: 'Yes, and bypass permissions',
          kind: 'allow_always',
        },
        {
          optionId: 'plan',
          name: 'No, keep planning',
          kind: 'reject_once',
        },
      ];
    case 'file_read':
      options.push({
        optionId: ToolConfirmationOutcome.ProceedSession,
        name: 'Allow for this session',
        kind: 'allow_always',
      });
      break;
    case 'workflow':
    case 'video':
      break;
    case 'repeated_tool_call':
      return [
        {
          optionId: ToolConfirmationOutcome.ProceedOnce,
          name: 'Allow',
          kind: 'allow_once',
        },
        {
          optionId: ToolConfirmationOutcome.ProceedSession,
          name: 'Always continue this exact call',
          kind: 'allow_always',
        },
        {
          optionId: ToolConfirmationOutcome.Cancel,
          name: 'Reject',
          kind: 'reject_once',
        },
      ];
    default: {
      const unreachable: never = confirmation;
      throw new Error(`Unexpected: ${unreachable}`);
    }
  }

  options.push(...basicPermissionOptions);
  return options;
}

// 【補足】権限確認ダイアログに表示する本文（ToolCallContent[]）を作る。
//   - edit: diff 形式（旧テキスト/新テキスト）。_meta.kind に追加/削除/変更の区別を入れる
//   - exec: 実行するコマンド文字列
//   - mcp: サーバー名・ツール名・引数（JSON 整形）
//   - info: プロンプト文と対象 URL 一覧
//   - ask_user_question: 番号付きの質問と選択肢
//   - exit_plan_mode: 計画本文（無ければ計画ファイルのパス）
//   - file_read / workflow / repeated_tool_call: それぞれの要約テキスト
// 確認詳細が無い場合や未知の種別は空配列（この関数は default で例外にしない点が toPermissionOptions と異なる）。
export function buildAcpPermissionContent(
  confirmationDetails: SerializableConfirmationDetails | undefined,
): acp.ToolCallContent[] {
  const content: acp.ToolCallContent[] = [];
  if (!confirmationDetails) return content;

  switch (confirmationDetails.type) {
    case 'edit':
      content.push({
        type: 'diff',
        path: confirmationDetails.filePath,
        oldText: confirmationDetails.originalContent,
        newText: confirmationDetails.newContent,
        _meta: {
          kind: !confirmationDetails.originalContent
            ? 'add'
            : confirmationDetails.newContent === ''
              ? 'delete'
              : 'modify',
        },
      });
      break;
    case 'exec':
      content.push({
        type: 'content',
        content: { type: 'text', text: confirmationDetails.command },
      });
      break;
    case 'mcp': {
      const argsText = confirmationDetails.toolArgs
        ? JSON.stringify(confirmationDetails.toolArgs, null, 2)
        : '';
      content.push({
        type: 'content',
        content: {
          type: 'text',
          text: `Server: ${confirmationDetails.serverName}\nTool: ${confirmationDetails.toolDisplayName || confirmationDetails.toolName}${argsText ? `\nArgs: ${argsText}` : ''}`,
        },
      });
      break;
    }
    case 'info': {
      const text =
        confirmationDetails.prompt +
        (confirmationDetails.urls?.length
          ? `\n\nURLs:\n${confirmationDetails.urls.join('\n')}`
          : '');
      content.push({ type: 'content', content: { type: 'text', text } });
      break;
    }
    case ASK_USER_TOOL_NAME: {
      const questionsText = confirmationDetails.questions
        .map(
          (q, i) =>
            `${i + 1}. ${q.question}\n   Options: ${q.options.map((o) => o.label).join(', ')}`,
        )
        .join('\n');
      content.push({
        type: 'content',
        content: { type: 'text', text: questionsText },
      });
      break;
    }
    case EXIT_PLAN_MODE_TOOL_NAME: {
      const text =
        confirmationDetails.planContent ??
        `Plan file: ${confirmationDetails.planPath}`;
      content.push({ type: 'content', content: { type: 'text', text } });
      break;
    }
    case 'file_read':
      content.push({
        type: 'content',
        content: {
          type: 'text',
          text: `Read file: ${confirmationDetails.displayPath}`,
        },
      });
      break;
    case 'workflow': {
      const argsText =
        confirmationDetails.args === undefined
          ? ''
          : `\nArgs: ${JSON.stringify(confirmationDetails.args, null, 2)}`;
      const phasesText = confirmationDetails.meta?.phases?.length
        ? `\nPhases:\n${confirmationDetails.meta.phases
            .map(
              (phase, index) =>
                `${index + 1}. ${phase.title}${phase.detail ? ` - ${phase.detail}` : ''}`,
            )
            .join('\n')}`
        : '';
      const scriptText = confirmationDetails.script
        ? `\n\nScript:\n${confirmationDetails.script}`
        : '';
      content.push({
        type: 'content',
        content: {
          type: 'text',
          text:
            `Workflow: ${confirmationDetails.workflowName ?? '(unnamed)'}` +
            (confirmationDetails.description
              ? `\nDescription: ${confirmationDetails.description}`
              : '') +
            `\nSource: ${confirmationDetails.scriptPath ?? confirmationDetails.source}` +
            argsText +
            phasesText +
            scriptText,
        },
      });
      break;
    }
    case 'repeated_tool_call':
      content.push({
        type: 'content',
        content: {
          type: 'text',
          text:
            `Tool: ${confirmationDetails.toolName}\n` +
            `Repeated calls: ${confirmationDetails.repeatCount} (threshold: ${confirmationDetails.threshold})\n` +
            `Input: ${confirmationDetails.inputPreview}`,
        },
      });
      break;
    default:
      break;
  }
  return content;
}

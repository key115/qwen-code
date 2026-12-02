/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行の承認（permission）要求を ACP（Agent Client Protocol）の形式に
// 変換するユーティリティ群。core 側の ToolCallConfirmationDetails（確認ダイアログの内容）から、
// - クライアントに提示する選択肢（PermissionOption[]）を作る: toPermissionOptions()
// - 確認内容の本文（差分・警告・プラン等）を作る: buildPermissionRequestContent()
// - 中断シグナル（AbortSignal）付きで requestPermission を送る: requestPermissionWithAbort()
// - クライアントの応答を ToolConfirmationOutcome に戻す: resolvePermissionOutcome()
// 主な呼び出し元: session/Session.ts、session/SubAgentTracker.ts、session/acp-tool-batch.ts。
import type { ToolCallConfirmationDetails } from '@qwen-code/qwen-code-core';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core';
import type {
  AgentSideConnection,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ToolCallContent,
} from '@agentclientprotocol/sdk';

// 【補足】すべての確認種別で共通の基本選択肢（今回だけ許可／拒否）。
// `as const satisfies readonly PermissionOption[]` は「リテラル型を保ったまま、PermissionOption の配列として
// 型が合っているかだけをコンパイル時に検査する」書き方。satisfies は型注釈と違い推論結果の型を広げない。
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
] as const satisfies readonly PermissionOption[];

// 【補足】「常に許可」をどこに永続化してよいかのポリシー。
// allowProjectPersistence: プロジェクト設定への保存可否、allowUserPersistence: ユーザー設定への保存可否。
// 実際に渡されるのは Session.ts の STANDALONE_PERMISSION_PERSISTENCE_POLICY（requiresManagedConversationBinding な
// セッション向け: プロジェクトへの保存は不可、ユーザーへの保存は可）で、それ以外のセッションでは未指定（制限なし）。
export interface PermissionPersistencePolicy {
  readonly allowProjectPersistence: boolean;
  readonly allowUserPersistence: boolean;
}

// 【補足】ポリシーで許可されていない永続化先の「常に許可（プロジェクト／ユーザー）」選択肢を除外する。
// ポリシー未指定（undefined）なら何も除外しない。
function filterPermissionPersistenceOptions(
  options: PermissionOption[],
  policy: PermissionPersistencePolicy | undefined,
): PermissionOption[] {
  if (!policy) return options;
  return options.filter((option) => {
    if (
      option.optionId === ToolConfirmationOutcome.ProceedAlwaysProject &&
      !policy.allowProjectPersistence
    ) {
      return false;
    }
    if (
      option.optionId === ToolConfirmationOutcome.ProceedAlwaysUser &&
      !policy.allowUserPersistence
    ) {
      return false;
    }
    return true;
  });
}

// 【補足】型ガード（type guard）。戻り値型 `confirmation is ...` により、true が返った分岐では
// confirmation が 'ask_user_question' 以外の型に絞り込まれ、hideAlwaysAllow プロパティに安全にアクセスできる。
// Exclude<T, U> はユニオン型 T から U に当てはまる型を取り除くユーティリティ型。
function supportsHideAlwaysAllow(
  confirmation: ToolCallConfirmationDetails,
): confirmation is Exclude<
  ToolCallConfirmationDetails,
  { type: 'ask_user_question' }
> {
  return confirmation.type !== 'ask_user_question';
}

// 【補足】「常に許可（allow_always）」系の選択肢を隠すかどうかを決め、必要なら auto モードからの
// 切り替え選択肢を追加する。
// 1. 呼び出し側が強制した場合、auto モードのフォールバック（自動承認分類器が判断できず人に確認する状況）の場合、
//    または確認内容自体が hideAlwaysAllow を要求した場合に allow_always を除外する。
// 2. フォールバック理由が分類器の利用不可（classifier_unavailable / consecutive_unavailable）のときは、
//    「Default モードに切り替えて今回だけ許可」選択肢を拒否（reject_once）の直前に挿入する。
//    【推測】分類器が使えない状態で auto モードを続けると毎回確認が出るため、通常モードへ戻す導線を用意している。
function filterAlwaysAllowOptions(
  confirmation: ToolCallConfirmationDetails,
  options: PermissionOption[],
  forceHideAlwaysAllow = false,
): PermissionOption[] {
  const hideAlwaysAllow =
    forceHideAlwaysAllow ||
    confirmation.autoModeFallback !== undefined ||
    (supportsHideAlwaysAllow(confirmation) &&
      confirmation.hideAlwaysAllow === true);
  const visibleOptions = hideAlwaysAllow
    ? options.filter((option) => option.kind !== 'allow_always')
    : options;
  if (
    confirmation.autoModeFallback?.reason !== 'classifier_unavailable' &&
    confirmation.autoModeFallback?.reason !== 'consecutive_unavailable'
  ) {
    return visibleOptions;
  }

  const switchOption: PermissionOption = {
    optionId: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
    name: 'Switch to Default Mode and allow once (recommended)',
    kind: 'allow_once',
  };
  const rejectIndex = visibleOptions.findIndex(
    (option) => option.kind === 'reject_once',
  );
  if (rejectIndex === -1) return [...visibleOptions, switchOption];
  return [
    ...visibleOptions.slice(0, rejectIndex),
    switchOption,
    ...visibleOptions.slice(rejectIndex),
  ];
}

// 【補足】シェル実行（exec）の「常に許可」選択肢に表示するスコープ文字列を作る。
// permissionRules の `Bash(git status)` のような規則から括弧内を取り出し、重複を除いて表示する。
// 規則が無ければルートコマンド名（例: `git`）を表示する。
// `Extract<T, U>` はユニオン型 T のうち U に当てはまるもの（ここでは type: 'exec' のもの）だけを取り出す。
function formatExecPermissionScopeLabel(
  confirmation: Extract<ToolCallConfirmationDetails, { type: 'exec' }>,
): string {
  const permissionRules = confirmation.permissionRules ?? [];
  const bashRules = permissionRules
    .map((rule) => {
      const match = /^Bash\((.*)\)$/.exec(rule.trim());
      return match?.[1]?.trim() || undefined;
    })
    .filter((rule): rule is string => Boolean(rule));

  const uniqueRules = [...new Set(bashRules)];
  if (uniqueRules.length === 1) {
    return uniqueRules[0];
  }
  if (uniqueRules.length > 1) {
    return uniqueRules.join(', ');
  }
  return confirmation.rootCommand;
}

/** Metadata that lets daemon session polling distinguish questions from tools. （デーモンのセッションポーリングが「ユーザーへの質問」と「ツール承認」を区別できるようにするメタデータ。ask_user_question のときだけ種別と質問内容を返す） */
export function interactionMetaFields(
  confirmation: ToolCallConfirmationDetails,
): Record<string, unknown> {
  return confirmation.type === 'ask_user_question'
    ? {
        qwenInteractionKind: 'user_question',
        qwenQuestions: confirmation.questions,
      }
    : {};
}

// 【補足】承認要求の本文（ToolCallContent[]）を組み立てる。種別に応じて次の順に追加する:
// 1. auto モードのフォールバック理由メッセージ
// 2. exec / edit の警告文
// 3. edit なら差分（diff。新規ファイルは oldText を空文字にする）
// 4. plan ならプラン本文
// 5. exec の承認用テキスト（approvalText）
// 6. info でプロンプトをプレーンテキスト表示する指定があればその本文
export function buildPermissionRequestContent(
  confirmation: ToolCallConfirmationDetails,
): ToolCallContent[] {
  const content: ToolCallContent[] = [];

  if (confirmation.autoModeFallback) {
    content.push({
      type: 'content',
      content: {
        type: 'text',
        text: confirmation.autoModeFallback.message,
      },
    });
  }

  const warnings =
    confirmation.type === 'exec' || confirmation.type === 'edit'
      ? (confirmation.warnings ?? [])
      : [];
  for (const warning of warnings) {
    content.push({
      type: 'content',
      content: { type: 'text', text: warning },
    });
  }

  if (confirmation.type === 'edit') {
    content.push({
      type: 'diff',
      path: confirmation.filePath ?? confirmation.fileName,
      oldText: confirmation.originalContent ?? '',
      newText: confirmation.newContent,
    });
  }

  if (confirmation.type === 'plan') {
    content.push({
      type: 'content',
      content: {
        type: 'text',
        text: confirmation.plan,
      },
    });
  }

  if (confirmation.type === 'exec' && confirmation.approvalText !== undefined) {
    content.push({
      type: 'content',
      content: { type: 'text', text: confirmation.approvalText },
    });
  }

  if (confirmation.type === 'info' && confirmation.renderPromptAsPlainText) {
    content.push({
      type: 'content',
      content: { type: 'text', text: confirmation.prompt },
    });
  }

  return content;
}

// 【補足】中断理由（signal.reason）が Error ならそれを、そうでなければ汎用エラーを返す。
function permissionAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Permission request was aborted.');
}

// 【補足】ACP クライアントへの requestPermission 呼び出しを、中断シグナル（AbortSignal）で打ち切れるようにする。
// SDK の requestPermission 自体はキャンセルできないため、Promise をラップして次のどれか最初の 1 つで決着させる:
// - 応答が返る → resolve
// - 呼び出しが失敗（同期例外・reject）→ reject
// - signal が abort される → reject（ユーザーのキャンセルやターン中断時）
// settled フラグで二重決着を防ぎ、決着時に abort リスナーを外してリークを防ぐ。
export function requestPermissionWithAbort(
  client: Pick<AgentSideConnection, 'requestPermission'>,
  params: RequestPermissionRequest,
  signal: AbortSignal,
): Promise<RequestPermissionResponse> {
  if (signal.aborted) {
    return Promise.reject(permissionAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(permissionAbortError(signal)));

    signal.addEventListener('abort', onAbort, { once: true });
    let request: Promise<RequestPermissionResponse>;
    try {
      request = client.requestPermission(params);
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    request.then(
      (response) => finish(() => resolve(response)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

// 【補足】クライアントの応答を ToolConfirmationOutcome に変換する。
// - 'cancelled' はキャンセル扱い
// - 提示していない optionId や、列挙型に存在しない値を選んだ応答は例外にする
//   （不正・改ざんされた応答で、提示されていない「常に許可」などが選ばれるのを防ぐ安全対策）
export function resolvePermissionOutcome(
  response: RequestPermissionResponse,
  offeredOptions: readonly PermissionOption[],
): ToolConfirmationOutcome {
  if (response.outcome.outcome === 'cancelled') {
    return ToolConfirmationOutcome.Cancel;
  }

  const optionId = response.outcome.optionId;
  if (!offeredOptions.some((option) => option.optionId === optionId)) {
    throw new Error(
      `Permission response selected unoffered option: ${optionId}`,
    );
  }
  if (
    !Object.values(ToolConfirmationOutcome).includes(
      optionId as ToolConfirmationOutcome,
    )
  ) {
    throw new Error(`Permission response selected invalid option: ${optionId}`);
  }
  return optionId as ToolConfirmationOutcome;
}

// 【補足】確認種別ごとにクライアントへ提示する選択肢を作る。
// - edit: 「すべての編集を許可」＋基本選択肢
// - exec / mcp / info: 「常に許可（プロジェクト／ユーザー）」＋基本選択肢（永続化ポリシーで絞り込む）
// - plan: プランモード終了時の選択肢（元のモードに戻す／編集を自動承認／手動承認／プラン継続）
// - ask_user_question: 送信／キャンセル
// forceHideAlwaysAllow: 呼び出し側が「常に許可」を出したくない場合に true。Session.ts では、ワークフローの承認要求
// （#requestWorkflowApproval）と、権限ルールで確認（ask）が強制された場合（pmForcedAsk）やツール自身がユーザー操作を
// 必須とする場合（requiresUserInteraction）に true を渡す。
export function toPermissionOptions(
  confirmation: ToolCallConfirmationDetails,
  forceHideAlwaysAllow = false,
  persistencePolicy?: PermissionPersistencePolicy,
): PermissionOption[] {
  switch (confirmation.type) {
    case 'edit':
      return filterAlwaysAllowOptions(
        confirmation,
        [
          {
            optionId: ToolConfirmationOutcome.ProceedAlways,
            name: 'Allow All Edits',
            kind: 'allow_always',
          },
          ...basicPermissionOptions,
        ],
        forceHideAlwaysAllow,
      );
    case 'exec': {
      const label = formatExecPermissionScopeLabel(confirmation);
      return filterAlwaysAllowOptions(
        confirmation,
        filterPermissionPersistenceOptions(
          [
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
              name: `Always Allow in project: ${label}`,
              kind: 'allow_always',
            },
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
              name: `Always Allow for user: ${label}`,
              kind: 'allow_always',
            },
            ...basicPermissionOptions,
          ],
          persistencePolicy,
        ),
        forceHideAlwaysAllow,
      );
    }
    case 'mcp':
      return filterAlwaysAllowOptions(
        confirmation,
        filterPermissionPersistenceOptions(
          [
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
              name: `Always Allow in project: ${confirmation.toolName}`,
              kind: 'allow_always',
            },
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
              name: `Always Allow for user: ${confirmation.toolName}`,
              kind: 'allow_always',
            },
            ...basicPermissionOptions,
          ],
          persistencePolicy,
        ),
        forceHideAlwaysAllow,
      );
    case 'info':
      return filterAlwaysAllowOptions(
        confirmation,
        filterPermissionPersistenceOptions(
          [
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
              name: 'Always Allow in project',
              kind: 'allow_always',
            },
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
              name: 'Always Allow for user',
              kind: 'allow_always',
            },
            ...basicPermissionOptions,
          ],
          persistencePolicy,
        ),
        forceHideAlwaysAllow,
      );
    case 'plan':
      return [
        {
          optionId: ToolConfirmationOutcome.RestorePrevious,
          name: `Yes, restore previous mode (${confirmation.prePlanMode ?? 'default'})`,
          kind: 'allow_once',
        },
        {
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Yes, and auto-accept edits',
          kind: 'allow_always',
        },
        {
          optionId: ToolConfirmationOutcome.ProceedOnce,
          name: 'Yes, and manually approve edits',
          kind: 'allow_once',
        },
        {
          optionId: ToolConfirmationOutcome.Cancel,
          name: 'No, keep planning (esc)',
          kind: 'reject_once',
        },
      ];
    case 'ask_user_question':
      return [
        {
          optionId: ToolConfirmationOutcome.ProceedOnce,
          name: 'Submit',
          kind: 'allow_once',
        },
        {
          optionId: ToolConfirmationOutcome.Cancel,
          name: 'Cancel',
          kind: 'reject_once',
        },
      ];
    default: {
      // 【補足】網羅性チェック（exhaustiveness check）。全 case を処理していれば confirmation は never 型になる。
      // 新しい確認種別が追加されて case が漏れると、ここでコンパイルエラーになる。
      const unreachable: never = confirmation;
      throw new Error(`Unexpected: ${unreachable}`);
    }
  }
}

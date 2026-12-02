// 【補足】このファイルの役割: マネージドエージェントの「保留中アクション（権限確認）」
// （ManagedAgentPendingAction）を、ローカル版 Web Shell と共通の承認カード UI が受け取れる
// PermissionRequest 形式へ変換する。chat-controller.ts の保留アクション処理から
// toManagedPermissionRequest() が呼ばれる。対応するトランスクリプト上のツール行を探し、
// ツール引数（またはサーバー提供の inputPreview）をカードの本文として表示する。
import { escapePreviewText } from '../../adapters/transcriptAdapter';
import type {
  ACPToolCall,
  Message,
  PermissionOptionKind,
  PermissionRequest,
} from '../../adapters/types';
import type { ManagedAgentPendingAction } from './managed-agent-provider';

// The service documents allow and deny as stable option IDs. Mapping them to
// the ordinary option kinds lets the shared approval card localize the labels.
// 日本語
// サービス側は allow と deny を安定した選択肢 ID として定めている。これらを通常の選択肢種別
// （option kind）に対応付けることで、共通の承認カードがラベルを多言語化できる。
const OPTION_KINDS: Readonly<Record<string, PermissionOptionKind>> = {
  allow: 'allow_once',
  deny: 'reject_once',
};

/**
 * Finds the transcript tool that a pending Action asks about. Managed tool
 * rows are keyed `${turnId}:${toolCallId}`, and the Action's functionCallId is
 * that tool call ID; without a resolved Turn only the call ID can match.
 *
 * 日本語
 * 保留中のアクションが対象としているトランスクリプト上のツールを探す。マネージドのツール行は
 * `${turnId}:${toolCallId}` をキーとし、アクションの functionCallId はそのツール呼び出し ID である。
 * ターンが特定できていない場合は呼び出し ID だけで照合するしかない。
 *
 * 【補足】ループは途中で break せず最後まで走査するため、複数一致した場合は「最後に見つかった」
 * ツール（最新のもの）が返る。
 */
export function findManagedApprovalTool(
  messages: readonly Message[],
  action: ManagedAgentPendingAction,
): ACPToolCall | undefined {
  const exact = action.turnId
    ? `${action.turnId}:${action.functionCallId}`
    : undefined;
  const suffix = `:${action.functionCallId}`;
  let found: ACPToolCall | undefined;
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      // Rows keyed by a Java itemId keep the call ID separately.
      // 日本語
      // Java の itemId をキーにした行は、呼び出し ID を別フィールド（toolCallId）に保持している。
      // 【補足】照合規則は 3 通り: (1) toolCallId があればそれと turnId 接頭辞で照合、
      // (2) turnId が分かれば `${turnId}:${id}` と完全一致、(3) どちらも無ければ末尾一致。
      const matches =
        tool.toolCallId !== undefined
          ? tool.toolCallId === action.functionCallId &&
            (!action.turnId || tool.callId.startsWith(`${action.turnId}:`))
          : exact
            ? tool.callId === exact
            : tool.callId.endsWith(suffix);
      if (matches) found = tool;
    }
  }
  return found;
}

/** Presents a pending Hosted approval through the shared approval card. （保留中のホスト型承認を、共通の承認カードで表示できる形に変換する） */
export function toManagedPermissionRequest(
  action: ManagedAgentPendingAction,
  messages: readonly Message[],
): PermissionRequest {
  const tool = findManagedApprovalTool(messages, action);
  const inputPreview =
    action.kind === 'question' ? undefined : action.inputPreview;
  let rawInput = tool?.args;
  // 【補足】exit_plan_mode（プランモード終了の承認）で、トランスクリプトにツール引数がまだ無い場合は、
  // 切り詰められていない inputPreview の JSON から input.plan を取り出して本文に使う。
  if (
    !rawInput &&
    action.toolName === 'exit_plan_mode' &&
    inputPreview &&
    !inputPreview.truncated
  ) {
    try {
      const preview: unknown = JSON.parse(inputPreview.text);
      if (preview && typeof preview === 'object' && !Array.isArray(preview)) {
        const input = (preview as Record<string, unknown>)['input'];
        if (
          input &&
          typeof input === 'object' &&
          !Array.isArray(input) &&
          typeof (input as Record<string, unknown>)['plan'] === 'string'
        )
          rawInput = input as Record<string, unknown>;
      }
    } catch {
      /* An incomplete preview remains explicitly marked as such. （不完全なプレビューは、そのことが明示されたまま扱われる） */
    }
  }
  // 【補足】戻り値の組み立て。`...(cond ? { key } : {})` は条件付きでプロパティを追加する
  // スプレッド構文の定番パターン（undefined のキーを作らないため）。
  // 本文の優先順位: ツール引数（plan があればそのテキスト、無ければ整形 JSON）→ inputPreview → 空。
  const toolCallId =
    tool?.callId ??
    (action.turnId ? `${action.turnId}:${action.functionCallId}` : undefined);
  return {
    id: action.actionId,
    sessionId: action.sessionId,
    ...(toolCallId ? { toolCallId } : {}),
    toolName: action.toolName,
    ...(action.toolName === 'exit_plan_mode'
      ? { toolKind: 'switch_mode' as const }
      : {}),
    title: tool?.title ?? action.toolName,
    content: rawInput
      ? [
          {
            type: 'text',
            text: escapePreviewText(
              action.toolName === 'exit_plan_mode' &&
                typeof rawInput['plan'] === 'string'
                ? rawInput['plan']
                : JSON.stringify(rawInput, null, 2),
            ),
          },
        ]
      : inputPreview
        ? [{ type: 'text', text: escapePreviewText(inputPreview.text) }]
        : [],
    ...(rawInput
      ? { rawInput, contentIsInput: true }
      : inputPreview
        ? { contentIsInput: true }
        : {}),
    options: (action.kind === 'question' ? [] : action.options).map(
      (option) => ({
        id: option.id,
        label: option.label,
        ...(OPTION_KINDS[option.id] ? { kind: OPTION_KINDS[option.id] } : {}),
      }),
    ),
  };
}

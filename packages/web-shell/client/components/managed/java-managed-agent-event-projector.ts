import type {
  JavaAgentEvent,
  JavaAgentItem,
} from './java-managed-agent-client';
import type {
  ManagedAgentSessionEvent,
  ManagedAgentSessionEventType,
} from './managed-agent-provider';

// 【補足】このファイルの役割: Java サーバーのワイヤー形式（JavaAgentEvent / JavaAgentItem）を、
// Web Shell 内部の共通イベント形式 ManagedAgentSessionEvent（managed-agent-provider.ts で定義）に
// 変換（射影、projection）する純粋関数群。
// 主な呼び出し元: java-managed-agent-provider.ts
//   - トランスクリプト読み込み時: transcript.items.flatMap(projectJavaAgentItem) で永続アイテムからイベントを再構成
//   - SSE 受信時/トランスクリプト内イベント: projectJavaAgentEvent(event) で 1 イベントずつ変換
// 未知のイベント種別は undefined / 空配列を返して無視する（前方互換）。

// 【補足】SSE で届いた 1 イベントを内部イベントに変換する。種別が対応外なら undefined。
// itemId はイベントのトップレベルにあるので data に合流させ、turnId が無いイベントは '' にそろえる。
export function projectJavaAgentEvent(
  event: JavaAgentEvent,
): ManagedAgentSessionEvent | undefined {
  const type = eventType(event.type, event.data);
  if (!type) return undefined;
  return {
    id: event.sequence,
    at: event.createdAt,
    type,
    sessionId: event.sessionId,
    turnId: event.turnId ?? '',
    data: normalizeData(type, {
      ...event.data,
      ...(event.itemId ? { itemId: event.itemId } : {}),
    }),
  };
}

// 【補足】永続化済みのトランスクリプトアイテム 1 件から、同等の内部イベント列を再構成する
// （差分イベントを再生する代わりに、確定済みの完成形から UI 状態を組み立てるため）。
//   - ユーザーメッセージ → 'accepted' 1 件（添付付き入力があればそれを、無ければ input_text をプロンプトとして使う）
//   - アシスタントメッセージ → 出力テキスト/推論（reasoning）の各パートごとに delta/thought イベント
//   - ツール呼び出し → ステータスに応じた tool_requested/started/completed 1 件
//   - その他 → 空配列
// 生成イベントには assembledFromItem: true を付け、SSE 由来の差分と区別できるようにする。
export function projectJavaAgentItem(
  item: JavaAgentItem,
): ManagedAgentSessionEvent[] {
  if (item.type === 'message' && item.role === 'user') {
    return [
      projectedItemEvent(item, item.firstSequence, 'accepted', {
        itemId: item.itemId,
        prompt: Array.isArray(item.attributes?.['inputAttachments'])
          ? item.attributes['inputAttachments']
          : item.content
              .filter((part) => part.type === 'input_text')
              .map((part) => ({ type: 'text', text: part.text })),
      }),
    ];
  }
  if (item.type === 'message' && item.role === 'assistant') {
    return item.content
      .filter(
        (part) => part.type === 'output_text' || part.type === 'reasoning',
      )
      .map((part) =>
        projectedItemEvent(
          item,
          part.firstSequence,
          part.type === 'reasoning' ? 'assistant_thought' : 'assistant_delta',
          { itemId: item.itemId, text: part.text },
        ),
      );
  }
  if (item.type === 'tool_call') {
    // The raw hint arbitrates only while the canonical status stays
    // in_progress: the store canonicalizes unknown statuses to in_progress
    // while keeping the raw value in attributes.status, so an approval-gated
    // tool replays as requested, not already running. Once settleTurnItems
    // rewrites item_status (never attributes_json) the canonical value is
    // authoritative — a tool still pending when its Turn ended must replay
    // as completed.
    //
    // 日本語
    // 生のステータスヒント（attributes.status）が判定に使われるのは、正規ステータスが in_progress の間だけ。
    // ストアは未知のステータスを in_progress に正規化しつつ生の値を attributes.status に残すので、
    // 承認待ちのツールは「既に実行中」ではなく「要求済み（requested）」として再生される。
    // settleTurnItems が item_status を書き換えた後（attributes_json は決して書き換えない）は正規値が権威となる。
    // ターン終了時点でまだ保留だったツールは completed として再生されなければならない。
    const rawStatus = item.attributes?.['status'];
    const type = toolEventType(
      item.status === 'in_progress' && typeof rawStatus === 'string'
        ? rawStatus
        : item.status,
    );
    return [
      projectedItemEvent(
        item,
        item.firstSequence,
        type,
        normalizeData(type, {
          ...item.attributes,
          itemId: item.itemId,
          status: item.status,
        }),
      ),
    ];
  }
  return [];
}

function projectedItemEvent(
  item: JavaAgentItem,
  id: number,
  type: ManagedAgentSessionEventType,
  data: Record<string, unknown>,
): ManagedAgentSessionEvent {
  return {
    id,
    at: item.createdAt,
    type,
    sessionId: item.sessionId,
    turnId: item.turnId,
    data,
    assembledFromItem: true,
  };
}

// 【補足】Java 側のイベント名（ドット区切り）を内部イベント種別に対応付ける表。
// 例: 'turn.started' → 'agent_started'、'stream.reconciled' → 'stream_gap'（ストリーム欠落の通知）。
// セッション設定系の変更（context/approval/updated）はすべて 'context_changed' にまとめる。
function eventType(
  type: string,
  data: Record<string, unknown> | undefined,
): ManagedAgentSessionEventType | undefined {
  switch (type) {
    case 'turn.accepted':
    case 'item.input.added':
      return 'accepted';
    case 'environment.provisioning':
      return 'runtime_starting';
    case 'environment.ready':
      return 'runtime_ready';
    case 'environment.failed':
      return 'runtime_failed';
    case 'turn.started':
      return 'agent_started';
    case 'item.output_text.delta':
      return 'assistant_delta';
    case 'item.reasoning.delta':
      return 'assistant_thought';
    case 'item.tool_call.updated':
      return toolEventType(data?.['status']);
    case 'item.tool_result.updated':
      return 'tool_result_updated';
    case 'turn.completed':
      return 'completed';
    case 'turn.failed':
      return 'failed';
    case 'turn.cancel.requested':
      return 'cancelling';
    case 'turn.cancelled':
      return 'cancelled';
    case 'stream.reconciled':
      return 'stream_gap';
    case 'action.updated':
      return 'action_updated';
    case 'session.context.changed':
    case 'session.approval.changed':
    case 'session.updated':
      return 'context_changed';
    default:
      return undefined;
  }
}

// 【補足】ツールのステータス文字列（大文字小文字無視）を 3 段階に分類する。
// 終端系（completed/failed/cancelled/success）→ tool_completed、待機系（pending/requested/queued）→ tool_requested、
// それ以外（in_progress や未知・非文字列）→ tool_started。
function toolEventType(value: unknown): ManagedAgentSessionEventType {
  const status = typeof value === 'string' ? value.toLowerCase() : '';
  if (['completed', 'failed', 'cancelled', 'success'].includes(status)) {
    return 'tool_completed';
  }
  if (['pending', 'requested', 'queued'].includes(status)) {
    return 'tool_requested';
  }
  return 'tool_started';
}

// 【補足】イベント data のフィールド名の揺れを吸収する。
//   - ツール系: toolCallId（callId でも可）、toolName（name / title でも可）を補い、
//     status から failed/cancelled の真偽値を導出する（cancelled も failed 扱い）。
//   - accepted: data.input（配列）を prompt として公開する。
//   - それ以外: そのまま返す。
function normalizeData(
  type: ManagedAgentSessionEventType,
  data: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const value = data ?? {};
  if (
    [
      'tool_requested',
      'tool_started',
      'tool_completed',
      'tool_result_updated',
    ].includes(type)
  ) {
    return {
      ...value,
      toolCallId: value['toolCallId'] ?? value['callId'],
      toolName: value['toolName'] ?? value['name'] ?? value['title'],
      failed:
        value['failed'] === true ||
        ['failed', 'cancelled'].includes(String(value['status']).toLowerCase()),
      cancelled: String(value['status']).toLowerCase() === 'cancelled',
    };
  }
  if (type !== 'accepted') return value;
  const input = Array.isArray(value['input']) ? value['input'] : [];
  return { ...value, prompt: input };
}

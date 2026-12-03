// 【補足】このファイルの役割: MCP App（MCP サーバーが提供し、チャット内の iframe で動く対話的 UI）
// を表示するコンポーネント（components/messages/McpApp.tsx）が必要とする機能・情報を、
// React Context として配る口をまとめて定義する。値の提供（Provider）は App.tsx や
// components/WebShellTranscript.tsx が行う。主な Context:
// - McpAppHostContext / McpAppSessionContext: ホスト識別子・所属セッション ID
// - McpAppMessagesContext: App から「セッションへメッセージを送る」要求（ユーザー確認付き）
// - McpAppToolsContext: App から MCP ツールを呼ぶ口と、保存されたビュー状態
// - McpAppGeneratedUi*Context: 組み込み Generated UI 機能の有効状態・所有者・無効化通知
// Context を使うのは、深くネストした McpApp コンポーネントに props を何層も渡さないため。
import { createContext, useContext } from 'react';
import type {
  DaemonSession,
  DaemonMcpAppToolCall,
  DaemonMcpAppToolResult,
} from '@qwen-code/sdk/daemon';
import type { ViewStateStore } from './generated-ui/view-state.js';

export const McpAppHostContext = createContext<string | undefined>(undefined);

export type McpAppToolCallRequest = DaemonMcpAppToolCall;

export const McpAppSessionContext = createContext<string | undefined>(
  undefined,
);

// 【補足】MCP App が「このテキストをセッションへ送ってほしい」と要求するときの内容。
// signal（AbortSignal）は要求の取り消し用で、App が閉じられた等の場合に待ちを中断できる。
export interface McpAppMessageRequest {
  serverName: string;
  resourceUri: string;
  /** Set only for the bundled Generated UI server, as core marks it. （同梱の Generated UI サーバーの場合にだけ、core が付与する印として設定される） */
  requiredFeature?: 'generated-ui';
  text: string;
  signal: AbortSignal;
}

/**
 * Result metadata naming a review that ended without the session accepting
 * the message: `cancelled` by the user or the host, `expired` while awaiting
 * review, or `failed` when it was refused before or at admission.
 *
 * 日本語
 * セッションがメッセージを受理しないまま終わった確認（review）の結末を示す結果メタデータのキー。
 * 値は、ユーザーまたはホストによる取り消し `cancelled`、確認待ちの間の期限切れ `expired`、
 * 受付（admission）前または受付時に拒否された `failed` のいずれか。
 */
export const MCP_APP_MESSAGE_REVIEW_META = 'qwen-code/message-review';

/** The reason a message failed before the session accepted it. （セッションが受理する前にメッセージが失敗した理由を入れるメタデータのキー） */
export const MCP_APP_MESSAGE_ERROR_META = 'qwen-code/message-error';

// 【補足】requestMessage の結果。MCP の結果形式に合わせ、拡張情報は _meta に入れる。
// `[MCP_APP_MESSAGE_REVIEW_META]?:` は「定数の値をプロパティ名に使う」計算プロパティ名の型表記。
// `[key: string]: unknown` は任意の追加プロパティを許すインデックスシグネチャ。
export interface McpAppMessageResult {
  isError?: boolean;
  _meta?: {
    [MCP_APP_MESSAGE_REVIEW_META]?: 'cancelled' | 'expired' | 'failed';
    [MCP_APP_MESSAGE_ERROR_META]?: string;
  };
  [key: string]: unknown;
}

/** Composer tag kind for values a Generated UI card attaches to a message. （Generated UI カードがメッセージに添付する値を、入力欄（composer）上でタグとして表すときの種別） */
export const GENERATED_UI_CONTEXT_TAG_KIND = 'generated-ui';

// 【補足】カード（ドキュメント）ごとに一意なタグ ID。同じカードの値を再添付したとき、
// 重複させず置き換えるために使われる【推測】。
export function generatedUiContextTagId(documentId: string): string {
  return `generated-ui:${documentId}`;
}

/**
 * Lets the built-in Generated UI attach a card's current values to the
 * user's next message in the session that owns the card.
 *
 * 日本語
 * 組み込み Generated UI が、カードの現在の値を、そのカードを持つセッションでの
 * ユーザーの次のメッセージに添付できるようにする。
 */
export interface McpAppModelContext {
  sessionId: string;
  attach(context: { id: string; title: string; text: string }): void;
}

export const McpAppModelContextContext = createContext<
  McpAppModelContext | undefined
>(undefined);

export interface McpAppMessages {
  sessionId: string;
  requestMessage(request: McpAppMessageRequest): Promise<McpAppMessageResult>;
}

export const McpAppMessagesContext = createContext<McpAppMessages | undefined>(
  undefined,
);

export const McpAppToolsContext = createContext<
  | {
      sessionId: string;
      callTool: (
        request: McpAppToolCallRequest,
        signal: AbortSignal,
      ) => Promise<DaemonMcpAppToolResult>;
      /** The session's saved Generated UI card state, when the daemon keeps it. （デーモンが保持している場合の、このセッションに保存された Generated UI カードの状態） */
      viewState?: Omit<ViewStateStore, 'sessionId'>;
    }
  | undefined
>(undefined);

// 【補足】セッションの Generated UI 機能の状態（DaemonSession.generatedUi）。
// NonNullable<T> は T から null/undefined を除いた型。
export interface McpAppGeneratedUi {
  sessionId: string;
  status: NonNullable<DaemonSession['generatedUi']>;
}

export const McpAppGeneratedUiContext = createContext<
  McpAppGeneratedUi | undefined
>(undefined);

// 【補足】Generated UI カードの「所有者」（どのスコープ・セッション・クライアント・ワークスペースに
// 属するか）の情報源。captureOwner() はその時点の所有者を記録し、後で isCurrent() により
// 「まだ同じ所有者のままか」（セッション切替やイベント epoch の変化が無いか）を確認するのに使う。
// 非同期処理の完了時に古い所有者の結果を誤って反映しないためのガード。
export interface McpAppGeneratedUiOwnerSource {
  scopeId: string;
  sessionId: string;
  clientId: string;
  workspaceCwd: string;
  eventEpoch?: string;
  captureOwner(): { isCurrent(): boolean };
}

// 【補足】表示中の Generated UI を無効化（破棄・再読込）すべき出来事の通知。reason は理由で、
// ポリシー変更・イベント epoch の変化・ランタイム停止・会話クリア・削除・巻き戻し・認証失敗・
// スコープ変更のいずれか（`|` で並べた文字列リテラルのユニオン型＝Java の enum に近い）。
export interface McpAppGeneratedUiInvalidation {
  scopeId: string;
  sessionId?: string;
  reason:
    | 'policy'
    | 'epoch'
    | 'runtime-stopped'
    | 'cleared'
    | 'deleted'
    | 'rewound'
    | 'auth-failed'
    | 'scope-changed';
}

// 【補足】無効化イベントの発行・購読を担うオブジェクト（簡易的な Pub/Sub）。
// - subscribeInvalidation: リスナー登録。戻り値の関数を呼ぶと購読解除。
// - invalidate: イベントを全リスナーへ通知。
// - captureSessionDeletion: 削除操作の開始時点のワークスペースを記録し、
//   後から削除されたセッション ID 群を受け取って 'deleted' 無効化を発行する関数を返す【推測】。
export interface McpAppGeneratedUiOwner {
  scopeId: string;
  workspaceCwd?: string;
  source?: McpAppGeneratedUiOwnerSource;
  subscribeInvalidation(
    listener: (event: McpAppGeneratedUiInvalidation) => void,
  ): () => void;
  invalidate(event: McpAppGeneratedUiInvalidation): void;
  captureSessionDeletion(
    workspaceCwd: string | undefined,
  ): (sessionIds: readonly string[]) => void;
}

export const McpAppGeneratedUiOwnerContext = createContext<
  McpAppGeneratedUiOwner | undefined
>(undefined);

// 【補足】App が画面上で見えているか（既定 true）、読み取り専用表示か（既定 false。
// エクスポートしたトランスクリプト等では true にして操作を無効化する）を伝える Context。
export const McpAppVisibilityContext = createContext(true);
export const McpAppReadOnlyContext = createContext(false);

// 【補足】同梱 Generated UI サーバーが提供する UI リソースの URI。
const BUNDLED_GENERATED_UI_RESOURCE =
  'ui://qwen-code-generated-ui/view-v1.html';

/**
 * Whether core marked this App as the bundled Generated UI server's. Unlike
 * {@link isBuiltInGeneratedUi}, the resource URI alone does not count: any
 * server can claim it, so presentation that hides the App's origin keys on
 * this instead.
 *
 * 日本語
 * core がこの App を同梱 Generated UI サーバーのものとして印付けしたかどうか。
 * {@link isBuiltInGeneratedUi} と違い、リソース URI だけでは該当とみなさない。URI はどのサーバーでも
 * 名乗れてしまうため、App の出所（どのサーバーか）を隠すような表示はこちらの判定に基づかせる。
 * 【補足】偽サーバーが同じ URI を名乗って「組み込み機能」のふりをし、ユーザーを欺くのを防ぐための区別。
 */
export function isBundledGeneratedUi(display?: {
  requiredFeature?: 'generated-ui';
}): boolean {
  return display?.requiredFeature === 'generated-ui';
}

// Admission errs toward the feature gate, so a claimed URI also counts.
// （表示の可否判定（admission）は機能ゲート側に倒す。つまり URI を名乗っただけでも該当とみなし、
// 機能が無効なセッションではそのような App も表示させない）
export function isBuiltInGeneratedUi(display?: {
  resourceUri: string;
  requiredFeature?: 'generated-ui';
}): boolean {
  return (
    display?.requiredFeature === 'generated-ui' ||
    display?.resourceUri === BUNDLED_GENERATED_UI_RESOURCE
  );
}

// 【補足】この MCP App を表示してよいかを返す React フック。
// - 組み込み Generated UI でなければ常に true（通常の MCP App は別の仕組みで扱う）
// - 組み込み Generated UI の場合は次をすべて満たすときだけ true:
//   1. トランスクリプト用ビルド（import.meta.env.MODE === 'transcript'）ではない
//   2. 所属セッション ID があり、Generated UI 機能の情報が同じセッションのもの
//   3. 機能情報のバージョンが 1 で、enabled === true
// import.meta.env は Vite がビルド時に埋め込む環境情報。型に env が無いため交差型（&）で補っている。
// Parameters<typeof f>[0] は「関数 f の第 1 引数の型」を取り出す型演算。
export function useMcpAppAdmission(
  display?: Parameters<typeof isBuiltInGeneratedUi>[0],
): boolean {
  const sessionId = useContext(McpAppSessionContext);
  const capability = useContext(McpAppGeneratedUiContext);
  const builtIn = isBuiltInGeneratedUi(display);
  return (
    !builtIn ||
    ((import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE !==
      'transcript' &&
      !!sessionId &&
      capability?.sessionId === sessionId &&
      capability.status.version === 1 &&
      capability.status.enabled === true)
  );
}

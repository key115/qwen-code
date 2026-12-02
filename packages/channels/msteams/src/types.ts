// 【補足】このファイルの役割: Microsoft Teams チャネルパッケージ（@qwen-code/channel-msteams）の型定義。
// 実装は含まず、以下から参照される:
//   - TeamsChannel.ts（チャネル本体）、activity.ts（受信 Activity の正規化と送信先検証）、
//     ingress.ts（Webhook の認証・受付）、reference-store.ts（返信先参照の保存）
// また index.ts から外部（ホスト=Teams メッセージを受け付ける外部ゲートウェイ等）向けに export される。
// 「ホストモード」で外部ホストが実装する契約（TeamsHost）もここで定義している。
// 詳細な運用契約は packages/channels/msteams/README.md の "Hosted mode" 節を参照。
import type { ConversationReference } from '@microsoft/agents-activity';
import type {
  ChannelBaseOptions,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';

// 【補足】Azure Bot の認証情報。appId = Microsoft Entra アプリケーション ID（= ボット ID）、
// appPassword = クライアントシークレット、tenantId = 受け付ける唯一のテナント（シングルテナント運用）。
export interface TeamsCredentials {
  appId: string;
  appPassword: string;
  tenantId: string;
}

// 【補足】チャネル設定。共通の ChannelConfig と認証情報に加え、スタンドアロンモード時に
// ローカルで待ち受ける HTTP ポート（既定 3978）とパス（既定 /api/messages）を持つ。
// TypeScript の interface は Java と違い複数の interface を extends できる。
export interface TeamsConfig extends ChannelConfig, TeamsCredentials {
  webhookPort?: number;
  webhookPath?: string;
}

// 【補足】返信先。chatId/threadId は qwen 側の正規化済み ID、reference は Microsoft SDK の
// ConversationReference（serviceUrl・会話 ID・ボット ID 等を含み、continueConversation() で
// 後から能動的に送信するのに必要）。activity.ts の validateTarget() で整合性が検証される。
export interface TeamsTarget {
  readonly chatId: string;
  readonly threadId?: string;
  readonly reference: ConversationReference;
}

// 【補足】認証・正規化済みの受信イベント（activity.ts の normalizeActivity() が生成し、freeze で不変化）。
//   - version: 永続化フォーマットのバージョン（現在 1 のみ。リテラル型 `1` で他の値を型レベルで禁止）
//   - eventId: チャネル名・テナント・会話・スレッド・Activity ID から作った SHA-256 ハッシュ（重複排除キー）
//   - actorId: 送信者の Entra（AAD）オブジェクト ID（小文字）
//   - envelope: ChannelBase に渡す共通形式のメッセージ
//   - target: このイベントへの返信先
// ホストはこれを永続化し、後で TeamsChannel.dispatchPersisted() に渡して実行させる。
export interface TeamsInboundEvent {
  readonly version: 1;
  readonly eventId: string;
  readonly activityId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly envelope: Readonly<Envelope>;
  readonly target: TeamsTarget;
}

// 【補足】返信先（TeamsTarget）の保存先。キーは activity.ts の referenceKey()（chatId と threadId の組）。
// 既定実装はファイルベースの reference-store.ts（単一プロセス向け）。複数プロセスで共有するホストは独自実装を渡す。
export interface TeamsReferenceStore {
  get(key: string): Promise<TeamsTarget | undefined>;
  set(key: string, target: TeamsTarget): Promise<void>;
}

// 【補足】1 チャンク分の送信コンテキスト。TeamsChannel.deliver() が作り、ホストの beforeSend() に渡す。
//   - kind: 'response' = エージェントの最終応答、'system' = 案内・エラー等のシステムメッセージ
//   - text は今回送るチャンク、fullText は分割前の全文、chunkIndex/chunkCount は分割位置
export interface TeamsSendContext {
  readonly event?: TeamsInboundEvent;
  readonly target: TeamsTarget;
  readonly kind: 'response' | 'system';
  readonly text: string;
  readonly fullText: string;
  readonly chunkIndex: number;
  readonly chunkCount: number;
}

// 【補足】送信結果。交差型（&）で送信コンテキストに state を足し、判別可能ユニオン（discriminated union）で
// state === 'sent' のときだけ platformMessageId（Teams 側のメッセージ ID）を持つ形にしている。
//   - 'known_failed': 送信を試みる前に失敗した（未送信が確実）
//   - 'unknown': 送信を試みた後に失敗した（届いたかどうか不明。プラグインは再送しない）
export type TeamsSendReceipt = TeamsSendContext &
  (
    | { readonly state: 'sent'; readonly platformMessageId: string }
    | { readonly state: 'known_failed' | 'unknown' }
  );

// 【補足】エージェント実行（bridge.prompt）の結果。配信の成否とは別物である点に注意。
export type TeamsPromptOutcome =
  | { readonly status: 'completed'; readonly resultText: string }
  | { readonly status: 'failed'; readonly error: unknown };

// 【補足】ホストモードで外部ホストが実装する契約（5 つの操作）。ホストを渡すと TeamsChannel は
// HTTP ポートを開かず、受付・実行・送信の各段階でこれらのフックを await して、ホスト側で
// 永続化・認可の再確認・重複排除などを行えるようにする。呼び出し箇所:
//   acceptInbound → TeamsChannel.accept()、beforePrompt/onPromptSettled → TeamsChannel.ts の wrapPromptBridge()、
//   beforeSend/onSendReceipt → TeamsChannel.deliver()
export interface TeamsHost {
  /** Persist or consume the verified event before resolving. Never wait for a prompt. （検証済みイベントを永続化または消費してから resolve する。プロンプトの完了を待ってはならない） */
  acceptInbound(event: TeamsInboundEvent): Promise<void>;
  /** Await authorization and durable submitting state immediately before bridge.prompt. （bridge.prompt の直前に、認可と「送信中」状態の永続化を await する） */
  beforePrompt(event: TeamsInboundEvent, sessionId: string): Promise<void>;
  /** Bridge completion, separate from platform delivery. Never replay an uncertain submission. （ブリッジ（エージェント実行）の完了通知で、プラットフォームへの配信とは別。結果が不確かな送信を再実行してはならない） */
  onPromptSettled(
    event: TeamsInboundEvent,
    sessionId: string,
    outcome: TeamsPromptOutcome,
  ): Promise<void>;
  /** Revalidate authorization and persist send intent. Throw to prevent this send. （認可を再確認し、送信意図を永続化する。例外を投げるとこの送信を止められる） */
  beforeSend(context: TeamsSendContext): Promise<void>;
  /** Persist the actual receipt before resolving. A failure leaves delivery unknown. （実際の送信結果を永続化してから resolve する。失敗すると配信状態は「不明（unknown）」扱いになる） */
  onSendReceipt(receipt: TeamsSendReceipt): Promise<void>;
}

// 【補足】TeamsChannel のコンストラクタオプション。referenceStore を省略するとファイルベースの既定実装を使う。
export interface TeamsChannelOptions extends ChannelBaseOptions {
  /** Supplying a host disables the plugin-owned HTTP listener. （host を渡すと、プラグイン自身の HTTP リスナーは起動しない） */
  host?: TeamsHost;
  referenceStore?: TeamsReferenceStore;
}

// 【補足】Webhook 入出力の、HTTP フレームワークに依存しない表現。ホスト側の任意の HTTP サーバー
// （Express 等）から、解析済みのヘッダーと JSON 本文を渡し、返ってきた status/headers/body をそのまま書き戻す。
export interface TeamsWebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

export interface TeamsWebhookResponse {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
}

// 【補足】受付専用の入口（ingress.ts の createTeamsIngress() が返す）。認証と正規化だけを行い、実行・送信はしない。
export interface TeamsIngress {
  handleWebhook(input: TeamsWebhookRequest): Promise<TeamsWebhookResponse>;
}

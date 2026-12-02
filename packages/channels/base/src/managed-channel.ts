/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// H5d of #12827: the shared contract of a managed channel adapter. Lifted out
// of the email package so a second provider (DingTalk) and the CLI's HTTP
// client share it without one provider package depending on another. The
// control plane is provider-agnostic: the adapter name is a pattern on the
// Java side, the reply context is adapter-opaque JSON echoed back on claim,
// and the segment ledger / claim budget / receipt discipline are unchanged.
// See docs/design/2026-11-13-managed-channel-dingtalk-adapter.md and
// docs/design/2026-11-16-managed-channel-wecom-adapter.md.
//
// 日本語
// #12827 の H5d: マネージドチャネル（managed channel）アダプターの共通契約。email パッケージから
// 切り出したもので、2 つ目のプロバイダー（DingTalk）と CLI の HTTP クライアントが、プロバイダー
// パッケージ同士の依存なしにこれを共有できるようにしている。コントロールプレーン（control plane）は
// プロバイダー非依存: アダプター名は Java 側ではパターン（文字列）でしかなく、返信コンテキストは
// アダプターにとって不透明（adapter-opaque）な JSON で claim 時にそのまま返され、セグメント台帳
// （segment ledger）/ claim 予算 / 受領（receipt）の規律は変わらない。
// 詳細は docs/design/2026-11-13-managed-channel-dingtalk-adapter.md と
// docs/design/2026-11-16-managed-channel-wecom-adapter.md を参照。
//
// 【補足】このファイルの役割: 「マネージド」経路（Java 製のコントロールプレーン
// packages/managed-agent-server が受信イベントの受付・セッション割り当て・送信キュー管理を行い、
// 各プロバイダーのアダプターはプラットフォームとの入出力だけを担う方式）の型と共通ヘルパーを定義する。
// 主な利用者:
//   - packages/cli/src/commands/channel/managed-channel-client.ts（ManagedChannelControlPlane の HTTP 実装）
//   - packages/channels/{email,dingtalk,wecom,github}/src/managed-*-adapter.ts（各プロバイダーのアダプター）
//   - packages/channels/*/src/managed-state.ts（validManagedReceipt / MANAGED_OUTBOUND_LIMIT で永続状態を検証）
// 処理の流れ: アダプターが register → submitInbound で受信を投入 → claimDeliveries で返信を取得 →
// プラットフォームへ送信 → receipt で結果を報告、を繰り返す。

/** The adapters the managed path enables. （マネージド経路で有効なアダプター） */
// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体はただの文字列で、
// これ以外の文字列を代入するとコンパイルエラーになる。
export type ManagedChannelAdapter = 'email' | 'dingtalk' | 'github' | 'wecom';

/**
 * What a managed adapter can render beyond plain text segments (H5e of
 * #12827). An adapter that declares `cards` renders one delivery as a single
 * provider-native card and edits it per segment; an adapter that declares
 * nothing keeps the text path. The declaration is a gate the adapter's own
 * send path consumes, not a field the control plane reads.
 *
 * 日本語
 * マネージドアダプターがプレーンテキストのセグメント以外に描画できるもの（#12827 の H5e）。
 * `cards` を宣言したアダプターは 1 件の配信をプロバイダー固有のカード 1 枚として描画し、セグメントごとに
 * そのカードを編集（更新）する。何も宣言しないアダプターはテキスト経路のまま。この宣言はアダプター自身の
 * 送信処理が参照するゲートであり、コントロールプレーンが読むフィールドではない。
 */
export interface ManagedChannelCapabilities {
  cards: boolean;
}

/** The route policy pinned with the first binding of each route. （各ルートの最初のバインド時に固定されるルートポリシー） */
// 【補足】senderPolicy: 'allowlist' は allowedSenders に含まれる送信者のみ受付、'open' は誰でも、
// 'disabled' は受付停止。dispatchMode: 'followup' は実行中ターンの後に追加入力として並べる、
// 'steer' は実行中ターンに割り込んで方向修正する（【推測】コントロールプレーン側の解釈）。
export interface ManagedChannelPolicy {
  adapter: ManagedChannelAdapter;
  senderPolicy: 'allowlist' | 'open' | 'disabled';
  allowedSenders: string[];
  dispatchMode: 'followup' | 'steer';
}

/**
 * One inbound platform event the control plane admits. The reply context is
 * adapter-opaque: each provider defines its own shape, committed with the
 * input and echoed back by the outbox on claim.
 *
 * 日本語
 * コントロールプレーンが受け付ける、プラットフォームからの受信イベント 1 件。返信コンテキストは
 * アダプターにとって不透明: プロバイダーごとに独自の形を定義し、入力と一緒にコミットされ、claim 時に
 * アウトボックス（outbox）からそのまま返される。
 *
 * 【補足】`semanticRevision: 1` や `kind: 'chat_thread'`、`senderId: null` はリテラル型で、
 * その値しか取れない（ワイヤーフォーマットのバージョン固定と同じ意味）。`replyContext: unknown` は
 * 「何でも入るが使う前に型チェックが必要」な型で、`any` より安全。
 */
export interface ManagedInboundEvent {
  accountGeneration: number;
  platformEventId: string;
  semanticRevision: 1;
  scope: {
    kind: 'chat_thread';
    senderId: null;
    chatId: string;
    threadId: string;
  };
  senderId: string;
  chatId: string;
  threadId: string;
  subject: string | null;
  text: string;
  attachments: Array<{
    fileName: string;
    mimeType: string;
    bytesBase64: string;
  }>;
  replyContext: unknown;
}

/** A claimed delivery: the reply context plus the outstanding segments. （claim した配信: 返信コンテキストと未送信セグメント） */
export interface ManagedClaimedDelivery {
  deliveryId: string;
  replyContext: unknown;
  segments: Array<{ ordinal: number; segmentId: string; text: string }>;
}

/** The outcome one segment's send proved, persisted before its receipt. （1 セグメントの送信で確定した結果。receipt 送信前に永続化される） */
// 【補足】判別可能なユニオン型（discriminated union）。`outcome` の値で分岐すると、TypeScript が
// 'accepted' の場合だけ ordinal / providerMessageId / acceptedAt が存在すると型を絞り込む。
// 'unknown' は送信したが成否不明、'rejected' はプロバイダーに拒否された状態。
export type ManagedReceipt =
  | {
      outcome: 'accepted';
      ordinal: number;
      providerMessageId: string;
      acceptedAt: number;
    }
  | { outcome: 'unknown' | 'rejected' };

/**
 * The outbound segment ledger cap, shared by every managed provider so the
 * state validator's bound and the adapter's `.slice(-N)` cannot drift apart
 * (#17173 R1-12).
 *
 * 日本語
 * 送信セグメント台帳の上限件数。すべてのマネージドプロバイダーで共有し、状態バリデーターの上限と
 * アダプター側の `.slice(-N)` がずれないようにする（#17173 R1-12）。
 */
export const MANAGED_OUTBOUND_LIMIT = 64;

/**
 * Validate one persisted segment receipt. Shared beside the ManagedReceipt
 * type so the providers cannot drift (#17173 R1-29): an absent receipt is
 * valid (the segment is still unanswered), `unknown`/`rejected` carry only
 * the outcome, and `accepted` must carry a well-formed ordinal, provider
 * message id and timestamp.
 *
 * 日本語
 * 永続化されたセグメント受領（receipt）1 件を検証する。プロバイダー間で検証がずれないよう
 * ManagedReceipt 型の隣で共有している（#17173 R1-29）: receipt が無い（undefined）のは有効
 * （そのセグメントはまだ結果未確定）、`unknown`/`rejected` は outcome だけを持つこと、`accepted` は
 * 正しい形式の ordinal、プロバイダーのメッセージ ID、タイムスタンプを持つこと。
 *
 * 【補足】ディスクから読み戻した JSON（信頼できない値）を検証するため引数は `unknown`。
 * `as Partial<ManagedReceipt>` は「全フィールド省略可能」として扱うための型アサーションで、
 * 実行時の検査はこの後の条件式が行う。
 */
export function validManagedReceipt(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const receipt = value as Partial<ManagedReceipt>;
  if (receipt.outcome === 'unknown' || receipt.outcome === 'rejected')
    return Object.keys(receipt).length === 1;
  return (
    receipt.outcome === 'accepted' &&
    Number.isSafeInteger(receipt.ordinal) &&
    (receipt.ordinal as number) >= 0 &&
    typeof receipt.providerMessageId === 'string' &&
    receipt.providerMessageId.length > 0 &&
    receipt.providerMessageId.length <= 512 &&
    Number.isSafeInteger(receipt.acceptedAt) &&
    (receipt.acceptedAt as number) >= 0
  );
}

/**
 * The notice the inbound clamp appends when it shortens a message, so the
 * agent and operator can tell the input was clipped rather than receiving a
 * bare prefix whose tail — often the operative constraints — is silently gone.
 * Inbound-specific: the outbound CHANNEL_TRUNCATION_NOTICE lives in core and
 * speaks of a reply, and channel-base does not import core.
 *
 * 日本語
 * 受信クランプ（入力の切り詰め処理）がメッセージを短くしたときに末尾へ付ける通知文。これにより
 * エージェントと運用者は「入力が切り詰められた」ことが分かり、末尾（重要な制約が書かれていることが多い）
 * が黙って消えた先頭部分だけを受け取る事態を避けられる。受信専用: 送信側の CHANNEL_TRUNCATION_NOTICE は
 * core にあって「返信」について述べており、また channel-base は core を import しない。
 */
export const CHANNEL_INBOUND_TRUNCATION_NOTICE =
  '\n\n[Message truncated because it exceeded the channel input size limit.]';

// The wire's text bound (the control plane's Jakarta @Size) and the Harness
// envelope's byte line; the overhead allowance covers the event's JSON
// metadata around the text. Shared so the providers cannot drift.
//
// 日本語
// ワイヤー上のテキスト上限（コントロールプレーン側の Jakarta @Size）と、Harness エンベロープの
// バイト上限。オーバーヘッド分はテキスト周辺のイベント JSON メタデータをまかなうための余裕。
// プロバイダー間でずれないよう共有している。
const MAX_WIRE_TEXT_CHARS = 32_000;
const ENVELOPE_BYTE_LIMIT = 64 * 1024;
const TEXT_ENVELOPE_OVERHEAD_BYTES = 4096;

/**
 * Clamp an over-long inbound message to both server bounds so it is admitted
 * truncated instead of meeting a deterministic refusal and being dropped
 * whole, and mark the truncation. The char cap counts UTF-16 units (the
 * server's maxTextChars does too); a UTF-16 slice can land inside a surrogate
 * pair, so back off a trailing high surrogate. The byte bound is enforced on
 * the JSON-serialized envelope, where a control character costs six bytes and
 * a quote/backslash two — not on the raw UTF-8 length — so budget the escaped
 * length and cut by code points. The notice's characters and escaped bytes are
 * reserved inside both budgets so the marked result still fits; a frame that
 * fits unchanged carries no notice.
 *
 * 日本語
 * 長すぎる受信メッセージをサーバー側の両方の上限に収まるよう切り詰め、決定的な拒否で丸ごと捨てられる
 * のではなく「切り詰めた状態で」受け付けられるようにし、切り詰めたことを明示する。文字数上限は UTF-16
 * コードユニット単位で数える（サーバーの maxTextChars も同様）。UTF-16 でスライスするとサロゲートペアの
 * 途中で切れることがあるので、末尾が上位サロゲート（high surrogate）なら 1 文字戻す。バイト上限は生の
 * UTF-8 長ではなく JSON シリアライズ後のエンベロープに対して適用され、そこでは制御文字は 6 バイト、
 * 引用符/バックスラッシュは 2 バイトになるため、エスケープ後の長さで予算を計算し、コードポイント単位で
 * 切る。通知文の文字数とエスケープ後バイト数は両方の予算内にあらかじめ確保しておくので、通知付きの結果も
 * 上限に収まる。変更なしで収まるフレームには通知を付けない。
 *
 * 【補足】処理手順:
 *   1. 文字数上限で切ってみて、元テキストと同一かつバイト上限内ならそのまま返す。
 *   2. そうでなければ、通知文の分を差し引いた文字数/バイト数の予算を計算する。
 *   3. 文字数予算で切り、まだバイト予算を超えるなら、コードポイント配列（Array.from）上で
 *      二分探索して予算に収まる最長の先頭部分を求める。
 *   4. 切り詰めた本文 + 通知文を返す。
 * 呼び出し元: 各 managed-*-adapter.ts が submitInbound の前に text をこの関数に通す。
 */
export function fitInboundText(text: string): string {
  const encodedBytes = (s: string): number =>
    Buffer.byteLength(JSON.stringify(s), 'utf8') - 2;
  const byteLimit = ENVELOPE_BYTE_LIMIT - TEXT_ENVELOPE_OVERHEAD_BYTES;
  const notice = CHANNEL_INBOUND_TRUNCATION_NOTICE;
  // A frame that fits both bounds unchanged is admitted as-is, no notice.
  // 両方の上限に変更なしで収まるフレームは、通知を付けずにそのまま受け付ける。
  let bounded = text.slice(0, MAX_WIRE_TEXT_CHARS);
  if (/[\uD800-\uDBFF]$/.test(bounded)) bounded = bounded.slice(0, -1);
  if (bounded === text && encodedBytes(bounded) <= byteLimit) return text;
  // Truncation: reserve room for the notice in both budgets, cut the core to
  // fit, then append the notice. Escaping is per-character, so the marked
  // result's escaped length is the core's plus the notice's, within the budget.
  // 切り詰め: 両方の予算に通知文の分を確保し、本文をそれに収まるよう切ってから通知文を付ける。
  // エスケープは文字単位なので、通知付き結果のエスケープ後の長さは「本文分 + 通知文分」となり予算内に収まる。
  const coreCharLimit = Math.max(0, MAX_WIRE_TEXT_CHARS - notice.length);
  const coreByteLimit = Math.max(0, byteLimit - encodedBytes(notice));
  let core = text.slice(0, coreCharLimit);
  if (/[\uD800-\uDBFF]$/.test(core)) core = core.slice(0, -1);
  if (encodedBytes(core) > coreByteLimit) {
    const chars = Array.from(core);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (encodedBytes(chars.slice(0, mid).join('')) <= coreByteLimit) lo = mid;
      else hi = mid - 1;
    }
    core = chars.slice(0, lo).join('');
  }
  return core + notice;
}

/** The trusted control-plane surface the adapter talks to. （アダプターが通信する、信頼されたコントロールプレーンの窓口） */
// 【補足】Java のインターフェースと同様に実装を差し替え可能にしている。本番実装は
// packages/cli/src/commands/channel/managed-channel-client.ts の HTTP クライアント、テストではダブルを使う。
export interface ManagedChannelControlPlane {
  /**
   * A stable key of the registration this client talks to — the control-plane
   * base URL, tenant, channel, and the owning actor, workspace and cwd-relative.
   * A persisting adapter that needs cross-registration isolation keys its ledger
   * by it (the WeCom, DingTalk, GitHub and email adapters do), so a ledger staged
   * for one registration is never replayed into another when the same configured
   * entry is restarted against a different destination or owner. Binding only the
   * tenant/channel is not enough: a new actor/workspace of the same tenant/channel
   * must not inherit the prior owner's pending. Optional so test doubles that do
   * not persist may omit it.
   *
   * 日本語
   * このクライアントが通信している登録（registration）を表す安定したキー。コントロールプレーンのベース URL、
   * テナント、チャネル、および所有するアクター・ワークスペース・cwd 相対パスから成る。登録をまたいだ分離が
   * 必要な永続化アダプターは、台帳をこのキーで区切る（WeCom、DingTalk、GitHub、email アダプターがそうしている）。
   * これにより、同じ設定エントリが別の宛先や所有者に対して再起動されたときに、ある登録向けに用意した台帳が
   * 別の登録へ再送されることがない。テナント/チャネルだけで区切るのでは不十分: 同じテナント/チャネルでも
   * 新しいアクター/ワークスペースが前の所有者の保留分（pending）を引き継いではならない。永続化しない
   * テストダブルが省略できるよう、任意（optional）にしている。
   */
  readonly destinationKey?: string;
  register(request: {
    platform: ManagedChannelAdapter;
    accountId: string;
    accountGeneration: number;
    policy: ManagedChannelPolicy;
  }): Promise<void>;
  disconnect(): Promise<void>;
  submitInbound(
    event: ManagedInboundEvent,
  ): Promise<{ inputId: string; sessionId: string; replayed: boolean }>;
  claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]>;
  /**
   * Report one segment's outcome. Resolves to the control plane's settled
   * delivery view (an object carrying `state`) when it provides one, so a
   * persisting adapter can prune a completed delivery's card progress on
   * `delivered` (H5e, R1-4); implementations that do not surface it resolve to
   * undefined. Widened from void; callers that ignore the result are unchanged.
   *
   * 日本語
   * 1 セグメントの結果を報告する。コントロールプレーンが確定した配信状態（`state` を持つオブジェクト）を
   * 返す場合はそれで解決（resolve）するので、永続化アダプターは `delivered` を受けて完了した配信のカード
   * 進捗を削除できる（H5e, R1-4）。それを返さない実装は undefined で解決する。戻り値の型は void から
   * 広げたもので、結果を無視する呼び出し元には影響しない。
   */
  receipt(deliveryId: string, receipt: ManagedReceipt): Promise<unknown>;
}

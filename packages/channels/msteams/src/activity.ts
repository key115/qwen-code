// 【補足】このファイルの役割: Teams の Activity（受信イベント）を検証して qwen 共通の形式
// （TeamsInboundEvent / Envelope）に正規化し、送信先（TeamsTarget）がこのボットにとって正当かを検証する。
// セキュリティ上の要所で、テナント・受信者（ボット ID）・serviceUrl を厳格にチェックし、
// 他テナントや偽装された返信先へのメッセージ送信を防ぐ。
// 呼び出し元: ingress.ts の handleTeamsWebhook()（normalizeActivity）、
// TeamsChannel.ts の dispatchPersisted()/deliver()（validateTarget, freeze, referenceKey）。
import { createHash } from 'node:crypto';
import type { Activity } from '@microsoft/agents-activity';
import { OutboundHostValidator } from '@microsoft/agents-hosting';
import type {
  TeamsCredentials,
  TeamsInboundEvent,
  TeamsTarget,
} from './types.js';

// 【補足】送信先として許可する Teams のサービスホスト（Microsoft の既定リストは使わず、商用クラウドの 2 つに限定）。
const serviceHosts = new OutboundHostValidator({
  enabled: true,
  includeDefaultMicrosoftHosts: false,
  hosts: ['smba.trafficmanager.net', 'smba.infra.teams.microsoft.com'],
});

// 【補足】serviceUrl（Teams への返信 API の URL）の許可判定。SDK の CloudAdapter にも渡される
// （ingress.ts の createTeamsAdapter()）。条件: https、ユーザー名/パスワードなし、ポートは既定（443）、
// かつホストが serviceHosts に含まれる。不正な URL は例外を捕まえて false。
// 攻撃者が細工した serviceUrl に、ボットのアクセストークン付きでリクエストを送らされるのを防ぐ。
export const teamsServiceUrls = {
  enabled: true,
  isAllowed(input: string | URL | null | undefined): boolean {
    try {
      const url = input instanceof URL ? input : new URL(input ?? '');
      return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        (!url.port || url.port === '443') &&
        serviceHosts.isAllowed(url)
      );
    } catch {
      return false;
    }
  },
};

// 【補足】Activity の内容が不正なことを表すエラー。ingress.ts ではこの型なら HTTP 400 を返す（instanceof で判別）。
export class TeamsActivityError extends Error {}

// 【補足】以下 2 つは unknown 型の値を安全に扱うための小さなヘルパー（外部 JSON は型が保証されないため）。
// record(): プレーンオブジェクトならそのまま、それ以外（null・配列・プリミティブ）なら空オブジェクトを返す。
// string(): 文字列ならそのまま、それ以外なら空文字を返す。
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// 【補足】オブジェクトを再帰的に Object.freeze する（ディープフリーズ）。受信イベントや送信コンテキストを
// 不変にし、ホストのフックや後続処理が返信先などを書き換えられないようにする。ジェネリクス <T> で型はそのまま返す。
export function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

// 【補足】返信先ストアのキー。chatId と threadId（無ければ null）の組を JSON 配列文字列にする。
// 単純な文字列連結と違い、区切り文字の衝突（例: "a:b" + "c" と "a" + "b:c"）が起きない。
// `Pick<TeamsTarget, 'chatId' | 'threadId'>` は TeamsTarget からその 2 プロパティだけを取り出したユーティリティ型。
export function referenceKey(
  target: Pick<TeamsTarget, 'chatId' | 'threadId'>,
): string {
  return JSON.stringify([target.chatId, target.threadId ?? null]);
}

// 【補足】Teams のボット ID は "28:<appId>" 形式で届くため、接頭辞 "28:" を除いて小文字化し、appId と比較できるようにする。
function botId(id: string): string {
  return id.replace(/^28:/, '').toLowerCase();
}

/**
 * Called only after the Microsoft SDK has authenticated the request.
 *
 * 日本語
 * Microsoft SDK がリクエストを認証した後にだけ呼ばれる。
 * 【補足】戻り値: 処理対象なら凍結済みの TeamsInboundEvent、無視すべきもの（メッセージ以外、ボット自身の発言、
 * グループでメンションなし、本文が空など）なら undefined。不正（テナント不一致等）なら TeamsActivityError を投げる。
 * 処理の流れ:
 *   1. type が message かつ channelId が msteams 以外は無視
 *   2. テナント（channelData.tenant.id と conversation.tenantId）が設定と一致するか検証
 *   3. 受信者（recipient）がこのボットか検証、送信者がボット自身/他ボットなら無視
 *   4. Activity ID・Entra ユーザー ID・会話 ID の存在と serviceUrl の許可を検証
 *   5. 会話種別（personal / groupChat / channel）を判定し、グループではボットへのメンションを必須にする
 *   6. 本文からメンション文字列（例: "<at>Bot</at>"）を除去し、空・64KiB 超を処理
 *   7. チャネル投稿ならスレッド ID（ルート投稿の ID）を導出
 *   8. chatId・eventId（ハッシュ）・返信用 ConversationReference を組み立てて凍結して返す
 */
export function normalizeActivity(
  name: string,
  config: Pick<TeamsCredentials, 'appId' | 'tenantId'>,
  activity: Activity,
): TeamsInboundEvent | undefined {
  if (activity.type !== 'message' || activity.channelId !== 'msteams') return;
  const data = record(activity.channelData);
  const tenantId = string(record(data['tenant'])['id']).toLowerCase();
  if (!tenantId || tenantId !== config.tenantId.toLowerCase()) {
    throw new TeamsActivityError(
      'Teams tenant does not match the configured tenant.',
    );
  }
  if (
    activity.conversation?.tenantId &&
    activity.conversation.tenantId.toLowerCase() !== tenantId
  ) {
    throw new TeamsActivityError('Teams conversation tenant does not match.');
  }
  if (botId(activity.recipient?.id ?? '') !== config.appId.toLowerCase()) {
    throw new TeamsActivityError(
      'Teams recipient does not match the configured bot.',
    );
  }
  if (
    activity.from?.id === activity.recipient?.id ||
    activity.from?.role === 'bot'
  )
    return;
  const actorId = activity.from?.aadObjectId?.toLowerCase();
  if (!activity.id || !actorId || !activity.conversation?.id) {
    throw new TeamsActivityError(
      'Teams message requires an activity, conversation, and Entra user ID.',
    );
  }
  if (!teamsServiceUrls.isAllowed(activity.serviceUrl)) {
    throw new TeamsActivityError('Teams service URL is not allowed.');
  }
  // 【補足】personal = 1 対 1 のチャット、groupChat = グループチャット、channel = チーム内チャネル。
  const conversationType = activity.conversation.conversationType;
  if (!['personal', 'groupChat', 'channel'].includes(conversationType ?? ''))
    return;
  const isGroup = conversationType !== 'personal';
  const mentions = (activity.entities ?? [])
    .map(record)
    .filter(
      (entity) =>
        entity['type'] === 'mention' &&
        botId(string(record(entity['mentioned'])['id'])) ===
          config.appId.toLowerCase(),
    );
  if (isGroup && mentions.length === 0) return;
  let text = activity.text ?? '';
  for (const mention of mentions) {
    const token = string(mention['text']);
    if (token) text = text.split(token).join('');
  }
  text = text.trim();
  if (!text) return;
  if (Buffer.byteLength(text, 'utf8') > 64 * 1024)
    throw new TeamsActivityError('Teams message is too large.');
  // 【補足】チャネルのスレッド返信では会話 ID が "<チャネル ID>;messageid=<ルート投稿 ID>" の形で届く。
  // ここで基底の会話 ID とスレッド（ルート投稿）ID に分解する。チャネルでは channelData.channel.id と
  // 基底 ID が一致することを確認し、食い違えば不正とする。スレッド指定が無いチャネル投稿は、
  // 返信先（replyToId）か投稿そのもの（activity.id）を新しいスレッドのルートとみなす。
  const rawConversationId = activity.conversation.id;
  const separator = rawConversationId.indexOf(';messageid=');
  const baseConversationId =
    separator < 0 ? rawConversationId : rawConversationId.slice(0, separator);
  const conversationId =
    conversationType === 'channel'
      ? string(record(data['channel'])['id']) || baseConversationId
      : rawConversationId;
  if (conversationType === 'channel' && conversationId !== baseConversationId) {
    throw new TeamsActivityError(
      'Teams channel and conversation do not match.',
    );
  }
  const threadId =
    conversationType === 'channel'
      ? separator < 0
        ? activity.replyToId || activity.id
        : rawConversationId.slice(separator + ';messageid='.length)
      : undefined;
  if (conversationType === 'channel' && !threadId)
    throw new TeamsActivityError('Teams channel thread is missing.');
  // 【補足】chatId はテナントと（URL エンコードした）会話 ID を含む。テナントを入れることで別テナント間の衝突を防ぎ、
  // エンコードにより会話 ID 内の ":" 等が区切りと紛れないようにする。eventId は同じ Activity なら常に同じ値になるため、
  // Bot Service の再送を重複として検出できる。
  const chatId = `msteams:${tenantId}:${encodeURIComponent(conversationId)}`;
  const eventId = createHash('sha256')
    .update(
      JSON.stringify([
        name,
        tenantId,
        conversationId,
        threadId ?? null,
        activity.id,
        activity.type,
      ]),
    )
    .digest('hex');
  // 【補足】返信用の参照を複製し、スレッドがあれば会話 ID と activityId をスレッドのルートに向け直す。
  // これで後の continueConversation() による送信が同じスレッド内の返信になる。
  const reference = structuredClone(activity.getConversationReference());
  if (threadId) {
    reference.conversation.id = `${conversationId};messageid=${threadId}`;
    reference.activityId = threadId;
  }
  return freeze({
    version: 1,
    eventId,
    activityId: activity.id,
    tenantId,
    actorId,
    envelope: {
      channelName: name,
      senderId: `msteams:${tenantId}:${actorId}`,
      senderName: activity.from?.name || actorId,
      chatId,
      chatName: activity.conversation.name,
      threadId,
      messageId: eventId,
      text,
      isGroup,
      isMentioned: mentions.length > 0,
      isReplyToBot: false,
    },
    target: { chatId, threadId, reference },
  });
}

// 【補足】送信直前に返信先がこのボット・このテナントにとって正当かを検証する（TeamsChannel.deliver()/dispatchPersisted() から）。
// 永続化された返信先やホストから渡されたイベントは改ざんされている可能性があるため、送信のたびに確認する。
// チェック内容: chatId のテナント接頭辞、channelId、reference のボット ID、serviceUrl の許可、
// および reference.conversation.id が chatId/threadId から復元した値と一致すること（別会話への誘導を防ぐ）。
export function validateTarget(
  config: Pick<TeamsCredentials, 'appId' | 'tenantId'>,
  target: TeamsTarget,
): void {
  if (
    !target.chatId.startsWith(`msteams:${config.tenantId.toLowerCase()}:`) ||
    target.reference.channelId !== 'msteams' ||
    botId(target.reference.agent?.id ?? '') !== config.appId.toLowerCase() ||
    !teamsServiceUrls.isAllowed(target.reference.serviceUrl)
  )
    throw new TeamsActivityError(
      'Teams reply target is not valid for this bot.',
    );
  const expectedId = decodeURIComponent(
    target.chatId.slice(`msteams:${config.tenantId.toLowerCase()}:`.length),
  );
  const actualId = target.threadId
    ? `${expectedId};messageid=${target.threadId}`
    : expectedId;
  if (target.reference.conversation.id !== actualId)
    throw new TeamsActivityError(
      'Teams reply conversation does not match its route.',
    );
}

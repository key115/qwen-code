import { Activity } from '@microsoft/agents-activity';
import { describe, expect, it } from 'vitest';
import {
  normalizeActivity,
  teamsServiceUrls,
  validateTarget,
  TeamsActivityError,
} from './activity.js';

// 【補足】このファイルの役割: activity.ts の単体テスト。activity.ts は Teams から届いた
// Activity（メッセージ等の受信イベント）を検証し、qwen 共通の受信形式（envelope）と返信先（target）
// に正規化する。ここが受信側のセキュリティ境界なので、次の観点を重点的に検証している:
//   - 送信者 ID は一時的な Teams ID や表示名ではなく「テナント + Entra（Azure AD）オブジェクト ID」で決まる
//   - グループではボットへの明示的なメンションがあるときだけ受け付ける
//   - 他テナント・他ボット・信頼できない serviceUrl・矛盾したメタデータを拒否する
//   - ボット自身の発言、添付のみのメッセージ、invoke（プロトコル用イベント）はプロンプトにしない
// 呼び出し元: ingress.ts の handleTeamsWebhook() 内で normalizeActivity()、
// TeamsChannel.ts の送信前検証で validateTarget() が使われる。

// 【補足】テスト用の設定（ボットのアプリ ID とテナント ID）と、既定値入りの Activity を作る
// ヘルパー。export されているのは TeamsChannel.test.ts など他のテストからも再利用するため。
// overrides でフィールドを部分的に上書きできる（`...overrides` はスプレッド構文で、後から書いた
// プロパティが前のものを上書きする）。既定では個人チャット（personal）の 'hello' メッセージ。
// tenantId の大文字小文字が 'tenant-a' / 'TENANT-A' と混在しているのは、比較が
// 大文字小文字を無視することを暗に確かめるためと【推測】される。
export const config = { appId: 'bot-app', tenantId: 'tenant-a' };
export function activity(overrides: Record<string, unknown> = {}): Activity {
  return Activity.fromObject({
    type: 'message',
    id: 'activity-1',
    channelId: 'msteams',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    recipient: { id: '28:bot-app', name: 'Qwen' },
    from: { id: 'teams-user', aadObjectId: 'USER-A', name: 'Alice' },
    conversation: {
      id: 'chat-1',
      conversationType: 'personal',
      tenantId: 'tenant-a',
    },
    channelData: { tenant: { id: 'TENANT-A' } },
    text: 'hello',
    ...overrides,
  });
}
// 【補足】このボット（28:bot-app）宛てのメンション entity。Teams はメンションを本文の
// <at>名前</at> と entities 配列の両方で表し、正当性は entities 側の mentioned.id で判定する。
const mention = {
  type: 'mention',
  text: '<at>Qwen</at>',
  mentioned: { id: '28:bot-app' },
};

describe('Teams Activity normalization', () => {
  // 【補足】Teams の from.id や表示名は変わり得るため、それで送信者を識別すると権限判定や
  // セッションの紐付けがずれる。aadObjectId の大文字小文字違いや改名があっても senderId と
  // eventId が同じになること、返信先の参照が凍結（Object.freeze）されて後から改変できないことを確認する。
  // `!` は非 null アサーション（undefined でないと型チェッカーに伝えるだけで実行時の検査はしない）。
  it('uses tenant and Entra identity, not a transient Teams ID or display name', () => {
    const first = normalizeActivity('teams', config, activity())!;
    const second = normalizeActivity(
      'teams',
      config,
      activity({
        from: { id: 'new-transient', aadObjectId: 'user-a', name: 'Renamed' },
      }),
    )!;
    expect(first.envelope.senderId).toBe('msteams:tenant-a:user-a');
    expect(second.envelope.senderId).toBe(first.envelope.senderId);
    expect(first.eventId).toBe(second.eventId);
    expect(Object.isFrozen(first.target.reference.conversation)).toBe(true);
  });

  // 【補足】グループチャットでは、本文に <at>Qwen</at> と書かれているだけ、または別ボット宛ての
  // entity では受け付けない（undefined = 無視）。このボット宛ての entity があるときだけ受け付け、
  // 本文からメンション部分を除いた 'hello' がエージェントに渡されることを確認する。
  it('requires an explicit entity mentioning this bot in groups', () => {
    const group = {
      conversation: { id: 'group', conversationType: 'groupChat' },
      text: '<at>Qwen</at> hello',
    };
    expect(normalizeActivity('teams', config, activity(group))).toBeUndefined();
    expect(
      normalizeActivity(
        'teams',
        config,
        activity({
          ...group,
          entities: [{ ...mention, mentioned: { id: '28:another-bot' } }],
        }),
      ),
    ).toBeUndefined();
    const result = normalizeActivity(
      'teams',
      config,
      activity({ ...group, entities: [mention] }),
    )!;
    expect(result.envelope.text).toBe('hello');
    expect(result.envelope.isMentioned).toBe(true);
  });

  // 【補足】Teams のチャネル投稿では conversation.id が "channel-1;messageid=root-1" のように
  // スレッドの根元メッセージ ID を含む。同じチャネルの投稿は同じ chatId にまとめ、
  // ";messageid=" 以降を threadId として分ける（スレッドごとにセッションを分けるため）。
  // 返信先参照は元の conversation.id と根元の activityId を保ち、validateTarget() も通ることを確認する。
  it('normalizes channel root and replies into one group with separate threads', () => {
    const channel = {
      conversation: {
        id: 'channel-1;messageid=root-1',
        conversationType: 'channel',
      },
      channelData: { tenant: { id: 'tenant-a' }, channel: { id: 'channel-1' } },
      entities: [mention],
    };
    const first = normalizeActivity('teams', config, activity(channel))!;
    const reply = normalizeActivity(
      'teams',
      config,
      activity({ ...channel, id: 'reply-2', replyToId: 'root-1' }),
    )!;
    const other = normalizeActivity(
      'teams',
      config,
      activity({
        ...channel,
        conversation: {
          id: 'channel-1;messageid=root-2',
          conversationType: 'channel',
        },
      }),
    )!;
    expect(first.target.chatId).toBe(reply.target.chatId);
    expect(first.target.threadId).toBe('root-1');
    expect(other.target.chatId).toBe(first.target.chatId);
    expect(other.target.threadId).toBe('root-2');
    expect(first.target.reference.conversation.id).toBe(
      'channel-1;messageid=root-1',
    );
    expect(first.target.reference.activityId).toBe('root-1');
    expect(() => validateTarget(config, first.target)).not.toThrow();
  });

  // 【補足】保存された返信先（target）は後で送信に使われるため、改ざんや取り違えがあれば
  // 送信前に拒否しなければならない。正規の target から 1 項目ずつ変えた variant
  // （他テナントの chatId、チャネル種別 slack、他ボット、信頼できない serviceUrl、
  // 別スレッドの conversation.id）がすべて TeamsActivityError になることを確認する。
  it('rejects reply targets whose route or bot identity disagrees', () => {
    const first = normalizeActivity('teams', config, activity())!;
    const target = first.target;
    const reference = target.reference;
    for (const variant of [
      { ...target, chatId: 'msteams:another-tenant:chat-1' },
      { ...target, reference: { ...reference, channelId: 'slack' } },
      {
        ...target,
        reference: {
          ...reference,
          agent: { ...reference.agent, id: '28:another-bot' },
        },
      },
      {
        ...target,
        reference: {
          ...reference,
          serviceUrl: 'https://untrusted.example/',
        },
      },
      {
        ...target,
        reference: {
          ...reference,
          conversation: {
            ...reference.conversation,
            id: 'chat-1;messageid=other',
          },
        },
      },
    ])
      expect(() => validateTarget(config, variant)).toThrow(TeamsActivityError);
  });

  it('uses the conversation thread suffix when replyToId quotes a different message', () => {
    // The Teams channel-conversations documentation shows these values can differ.
    // Teams のチャネル会話に関するドキュメントによれば、これらの値（replyToId と
    // conversation.id のスレッド部分）は一致しないことがある。
    // 【補足】replyToId は引用した返信のメッセージ ID を指すことがあるので、スレッドの判定には
    // conversation.id の ";messageid=" 接尾辞を優先することを確認している。
    const result = normalizeActivity(
      'teams',
      config,
      activity({
        conversation: {
          id: 'channel-1;messageid=root-1',
          conversationType: 'channel',
        },
        channelData: {
          tenant: { id: 'tenant-a' },
          channel: { id: 'channel-1' },
        },
        entities: [mention],
        replyToId: 'quoted-reply-2',
      }),
    )!;
    expect(result.target.threadId).toBe('root-1');
    expect(result.target.reference.conversation.id).toBe(
      'channel-1;messageid=root-1',
    );
  });

  // 【補足】不正な Activity を例外で拒否するケース集: Activity ID 欠落、aadObjectId のない送信者、
  // 他ボット宛て、channelData と conversation のテナント不一致、conversation.id と
  // channelData.channel.id のチャネル不一致。拒否された Activity は ingress.ts で HTTP 400 になる。
  it('rejects missing IDs, cross-tenant identities and conflicting channel metadata', () => {
    for (const override of [
      { id: undefined },
      { from: { id: 'user-without-aad' } },
      { recipient: { id: '28:another-bot' } },
      { channelData: { tenant: { id: 'another-tenant' } } },
      {
        conversation: {
          id: 'chat',
          conversationType: 'personal',
          tenantId: 'another-tenant',
        },
      },
      {
        conversation: {
          id: 'channel-1;messageid=root',
          conversationType: 'channel',
        },
        entities: [mention],
        channelData: {
          tenant: { id: 'tenant-a' },
          channel: { id: 'different-channel' },
        },
      },
    ])
      expect(() =>
        normalizeActivity('teams', config, activity(override)),
      ).toThrow();
  });

  // 【補足】Activity 内の 2 つのテナント欄が互いに一致していても、設定したテナントと
  // 違えば拒否する（他テナントのユーザーがボットを使えないようにするため）。
  it('rejects a foreign tenant even when both activity tenant fields agree', () => {
    expect(() =>
      normalizeActivity(
        'teams',
        config,
        activity({
          channelData: { tenant: { id: 'another-tenant' } },
          conversation: {
            id: 'chat-1',
            conversationType: 'personal',
            tenantId: 'another-tenant',
          },
        }),
      ),
    ).toThrow('Teams tenant does not match the configured tenant.');
  });

  // 【補足】例外ではなく「黙って無視（undefined）」するケース: ボット自身の発言（自己ループ防止）、
  // role: 'bot' の他ボットの発言（ボット同士の応酬防止）、本文のない添付のみ、invoke Activity。
  it('does not admit bot messages, attachments-only messages or protocol invokes as prompts', () => {
    expect(
      normalizeActivity(
        'teams',
        config,
        activity({ from: { id: '28:bot-app', aadObjectId: 'bot' } }),
      ),
    ).toBeUndefined();
    expect(
      normalizeActivity(
        'teams',
        config,
        activity({
          from: {
            id: '28:other-bot',
            aadObjectId: 'other-bot-user',
            role: 'bot',
          },
          conversation: {
            id: 'channel-1;messageid=root-1',
            conversationType: 'channel',
          },
          channelData: {
            tenant: { id: 'tenant-a' },
            channel: { id: 'channel-1' },
          },
          entities: [mention],
        }),
      ),
    ).toBeUndefined();
    expect(
      normalizeActivity(
        'teams',
        config,
        activity({
          text: '',
          attachments: [
            { contentType: 'image/png', contentUrl: 'https://example.test/x' },
          ],
        }),
      ),
    ).toBeUndefined();
    expect(
      normalizeActivity('teams', config, activity({ type: 'invoke' })),
    ).toBeUndefined();
  });

  // 【補足】serviceUrl はボットが返信（とアクセストークン送信）を行う先なので、攻撃者が
  // 自分のサーバーを指定できるとトークンが漏れる。http、既定外ポート、許可ホストを接頭辞に
  // 持つ偽ドメイン、localhost、ユーザー情報付き URL をすべて拒否することを確認する。
  it('permits only HTTPS commercial Teams service endpoints', () => {
    for (const url of [
      'http://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net:8443/',
      'https://smba.trafficmanager.net.evil.test/',
      'https://localhost/',
      'https://user:pass@smba.trafficmanager.net/',
    ]) {
      expect(teamsServiceUrls.isAllowed(url)).toBe(false);
      expect(() =>
        normalizeActivity('teams', config, activity({ serviceUrl: url })),
      ).toThrow();
    }
  });
});

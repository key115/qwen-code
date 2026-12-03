import { ConnectorClient } from '@microsoft/agents-hosting';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTeamsAdapter, handleTeamsWebhook } from './ingress.js';

// 【補足】このファイルの役割: ingress.ts（Teams / Azure Bot Service から届く Webhook の受付処理）の
// テスト。Microsoft 365 Agents SDK（@microsoft/agents-hosting）の CloudAdapter を本物のまま使い、
// 認証と外向きネットワーク通信だけをモックに差し替えて、次の 2 点を確かめる:
//   1. ホスト環境の環境変数（Connections__*）があっても、設定したボットの資格情報と発行者検証が使われること
//   2. Webhook 処理の HTTP ステータス（200/400/503）が受付結果と一致し、受付に失敗したのに
//      200（ACK）を返してしまわないこと
// ingress.ts の handleTeamsWebhook() は TeamsChannel.ts の handleWebhook() や
// createTeamsIngress() から呼ばれる。

// 【補足】各テスト後に spyOn によるモックと vi.stubEnv で差し替えた環境変数を元に戻し、
// テスト間で状態が漏れないようにする（JUnit の @AfterEach に相当）。
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 【補足】SDK は環境変数 Connections__<名前>__Settings__* で接続設定を読み込むため、
// 同じプロセスに別のボット（ホスト側）の設定があると、そちらが使われてしまう恐れがある。
// ここでは「別ボット・別テナント・発行者検証オフ」の接続 Host を環境変数で定義し、
// それでも createTeamsAdapter() が作るアダプターは teams-bot / teams-tenant / validateIssuer=true を使い、
// Host 接続を一切取り込まない（getConnection('Host') が例外）ことを確認する。
// これが崩れると、他のボット宛てのトークンを受け入れたり、他のボットの資格情報で送信したりしてしまう。
describe('Teams SDK connection isolation', () => {
  it('preserves the configured bot and issuer validation under a host connection registry', () => {
    vi.stubEnv('TEST_MODE', 'true');
    vi.stubEnv('Connections__Host__Settings__ClientId', 'other-bot');
    vi.stubEnv(
      'Connections__Host__Settings__ClientSecret',
      'synthetic-other-secret',
    );
    vi.stubEnv('Connections__Host__Settings__TenantId', 'other-tenant');
    vi.stubEnv('Connections__Host__Settings__ValidateIssuer', 'false');
    vi.stubEnv('ConnectionsMap__0__Connection', 'Host');
    vi.stubEnv('ConnectionsMap__0__ServiceUrl', '*');
    const adapter = createTeamsAdapter({
      appId: 'teams-bot',
      appPassword: 'synthetic-teams-secret',
      tenantId: 'teams-tenant',
    });
    const configuration =
      adapter.connectionManager.getDefaultConnectionConfiguration();
    expect(configuration.clientId).toBe('teams-bot');
    expect(configuration.tenantId).toBe('teams-tenant');
    expect(configuration.validateIssuer).toBe(true);
    expect(() => adapter.connectionManager.getConnection('Host')).toThrow();
    expect(
      adapter.connectionManager.getTokenProvider(
        { aud: 'teams-bot' },
        'https://smba.trafficmanager.net/amer/',
      ).connectionSettings?.clientId,
    ).toBe('teams-bot');
  });
});

describe('Teams ingress with the real SDK turn pipeline', () => {
  const credentials = {
    appId: 'teams-bot',
    appPassword: 'synthetic-teams-secret',
    tenantId: 'teams-tenant',
  };
  const serviceUrl = 'https://smba.trafficmanager.net/amer/';

  // 【補足】表駆動テスト。各行は [テスト名, Activity のテナントID, 受付処理を失敗させるか,
  // 期待する HTTP ステータス, acceptInbound の期待呼び出し回数]。
  //   - 設定どおりのテナント → 受付されて 200
  //   - 他テナント → activity.ts の検証で弾かれて 400（acceptInbound は呼ばれない）
  //   - 受付処理（永続化など）が失敗 → 503。Bot Service に再送させるため 200 を返してはいけない
  // `as const` は配列を読み取り専用のリテラル型タプルにし、各引数の型を正確に推論させるための指定。
  it.each([
    ['accepts the configured tenant', 'teams-tenant', false, 200, 1],
    ['rejects matching foreign tenant fields', 'other-tenant', false, 400, 0],
    ['does not acknowledge failed acceptance', 'teams-tenant', true, 503, 1],
  ] as const)(
    '%s',
    async (_name, tenantId, rejectAcceptance, status, calls) => {
      const adapter = createTeamsAdapter(credentials);
      // Only authentication and outbound network effects are fixtures; process and
      // the SDK's turn-error middleware must remain real for the ACK regression.
      // 日本語
      // フィクスチャ（モック）にするのは認証と外向きネットワーク通信の効果だけ。process() と SDK の
      // ターンエラー用ミドルウェアは、ACK（受付失敗なのに 200 を返す）の回帰テストのため本物のままにする。
      // 【補足】authorizeRequest は JWT 検証の代わりに request.user をセットして next() を呼ぶだけにし、
      // getAccessToken / replyToActivity / sendToConversation は Microsoft のサーバーへ通信しないよう
      // 固定値を返す。acceptInbound はチャネル側の受付処理の代役で、rejectAcceptance が true なら失敗させる。
      vi.spyOn(adapter, 'authorizeRequest').mockImplementation(
        async (request, _response, next) => {
          request.user = { aud: credentials.appId, serviceurl: serviceUrl };
          next();
        },
      );
      vi.spyOn(
        adapter.connectionManager.getDefaultConnection(),
        'getAccessToken',
      ).mockResolvedValue('synthetic-connector-token');
      vi.spyOn(ConnectorClient.prototype, 'replyToActivity').mockResolvedValue({
        id: 'synthetic-reply',
      });
      vi.spyOn(
        ConnectorClient.prototype,
        'sendToConversation',
      ).mockResolvedValue({
        id: 'synthetic-send',
      });
      const acceptInbound = vi.fn(async () => {
        if (rejectAcceptance) throw new Error('Persistence unavailable');
      });

      const response = await handleTeamsWebhook(
        adapter,
        'teams',
        credentials,
        acceptInbound,
        {
          headers: {},
          body: {
            type: 'message',
            id: 'message-1',
            channelId: 'msteams',
            serviceUrl,
            recipient: { id: '28:teams-bot' },
            from: { id: 'teams-user', aadObjectId: 'user-a' },
            conversation: {
              id: 'chat-1',
              conversationType: 'personal',
              tenantId,
            },
            channelData: { tenant: { id: tenantId } },
            text: 'hello',
          },
        },
      );

      expect(acceptInbound).toHaveBeenCalledTimes(calls);
      expect(response.status).toBe(status);
    },
  );
});

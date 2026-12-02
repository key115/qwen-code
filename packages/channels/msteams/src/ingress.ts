// 【補足】このファイルの役割: Teams（Azure Bot Service）から届く Webhook リクエストの受付処理。
// Microsoft 365 Agents SDK（@microsoft/agents-hosting）の CloudAdapter を使って
//   1. JWT（Bot Framework のトークン）を検証して送信元が本物の Bot Service かを認証し、
//   2. Activity（Teams のメッセージ等のイベント）を処理させ、
//   3. activity.ts の normalizeActivity() で検証・正規化した TeamsInboundEvent を acceptInbound に渡す。
// 呼び出し元: TeamsChannel.ts の handleWebhook()（チャネル経由）と、外部ホスト向けの
// createTeamsIngress()（index.ts から export。チャネルを作らず受付だけしたいゲートウェイ用）。
import { CloudAdapter } from '@microsoft/agents-hosting';
import type { Request, WebResponse } from '@microsoft/agents-hosting';
import {
  normalizeActivity,
  teamsServiceUrls,
  TeamsActivityError,
} from './activity.js';
import type {
  TeamsCredentials,
  TeamsInboundEvent,
  TeamsIngress,
  TeamsWebhookRequest,
  TeamsWebhookResponse,
} from './types.js';

// 【補足】受け付けるリクエスト本文の上限（1 MiB）。巨大リクエストによるメモリ消費（DoS）を防ぐ。
// TeamsChannel.ts の内蔵 HTTP サーバーでも同じ値で受信を打ち切る。
export const MAX_BODY_BYTES = 1024 * 1024;

// 【補足】SDK が書き込む Express 風レスポンス（WebResponse）を、実際のソケットに書かずにメモリへ溜める
// 簡易実装。SDK の process() が設定したステータス・ヘッダー・本文を TeamsWebhookResponse として
// 呼び出し元に返し、HTTP フレームワーク非依存にするためのアダプター。
// メソッドが `this` を返すのはメソッドチェーン（res.status(200).send(...)）に対応するため。
class ResponseBuffer implements WebResponse {
  result: TeamsWebhookResponse = { status: 200, headers: {} };
  headersSent = false;
  writableEnded = false;
  status(code: number): this {
    this.result.status = code;
    return this;
  }
  setHeader(name: string, value: string): this {
    this.result.headers[name] = value;
    return this;
  }
  send(body?: unknown): this {
    this.result.body = body;
    this.headersSent = true;
    return this;
  }
  end(): this {
    this.writableEnded = true;
    return this;
  }
}

// 【補足】認証情報から CloudAdapter（SDK の中心オブジェクト。受信の認証と、送信時のトークン取得を担う）を作る。
// validateServiceUrl と teamsServiceUrls（activity.ts）で、返信先 serviceUrl を Teams の正規ホストに限定する。
export function createTeamsAdapter(config: TeamsCredentials): CloudAdapter {
  if (!config.appId || !config.appPassword || !config.tenantId) {
    throw new Error('Teams requires appId, appPassword, and tenantId.');
  }
  const adapter = new CloudAdapter(
    {
      // A flat SDK config is ignored when the host defines Connections__*.
      // ホスト環境が Connections__* （環境変数による接続設定）を定義していると、フラットな SDK 設定は無視される。
      // 【補足】そのため clientId 等を直接書くのではなく、名前付き接続 'serviceConnection' として明示的に
      // connections に登録し、すべての serviceUrl（'*'）をその接続に割り当てている。
      connections: new Map([
        [
          'serviceConnection',
          {
            clientId: config.appId,
            clientSecret: config.appPassword,
            tenantId: config.tenantId,
            validateIssuer: true,
          },
        ],
      ]),
      connectionsMap: [{ serviceUrl: '*', connection: 'serviceConnection' }],
    },
    undefined,
    undefined,
    { validateServiceUrl: true },
    teamsServiceUrls,
  );
  // The SDK default swallows turn errors, acknowledging failed durable acceptance.
  // SDK の既定ハンドラーはターン中のエラーを握りつぶすため、永続的な受付に失敗したのに成功（200）と応答してしまう。
  // 【補足】そこで再送出させ、handleTeamsWebhook() の catch で 400/503 に変換する。
  // 失敗を返せば Bot Service 側が再送できる。
  adapter.onTurnError = async (_context, error) => {
    throw error;
  };
  return adapter;
}

// 【補足】Webhook 1 件の処理。戻り値の HTTP ステータス:
//   - 413: 本文が大きすぎる
//   - 401: 認証失敗（JWT 不正、または request.user が設定されなかった）
//   - 400: 認証は通ったが Activity の内容が不正（TeamsActivityError: テナント不一致など）
//   - 503: 認証後の処理失敗（acceptInbound の reject など。再送を期待する）
//   - それ以外: SDK が設定した値（通常 200。invoke 系 Activity は SDK の応答をそのまま返す）
// 呼び出し側が渡した user 等の身元情報は使わず、ヘッダーと本文だけから新しい Request を組み立てて認証する。
export async function handleTeamsWebhook(
  adapter: CloudAdapter,
  name: string,
  config: TeamsCredentials,
  acceptInbound: (event: TeamsInboundEvent) => Promise<void>,
  input: TeamsWebhookRequest,
): Promise<TeamsWebhookResponse> {
  if (Buffer.byteLength(JSON.stringify(input.body), 'utf8') > MAX_BODY_BYTES)
    return { status: 413, headers: {} };
  const request: Request = {
    method: 'POST',
    headers: input.headers,
    body: input.body,
  };
  const response = new ResponseBuffer();
  // 【補足】authorizeRequest はミドルウェア風の API で、認証成功時に第 3 引数のコールバック（next）を呼ぶ。
  // コールバックが呼ばれ、かつ request.user（検証済みトークンのクレーム）が設定された場合だけ認証済みとみなす。
  let authorized = false;
  try {
    await adapter.authorizeRequest(request, response, (error?: unknown) => {
      if (error) throw error;
      authorized = true;
    });
    if (!authorized || !request.user)
      return { ...response.result, status: 401 };
    await adapter.process(request, response, async (context) => {
      const event = normalizeActivity(name, config, context.activity);
      if (event) await acceptInbound(event);
    });
    return response.result;
  } catch (error) {
    return {
      status:
        error instanceof TeamsActivityError ? 400 : authorized ? 503 : 401,
      headers: {},
    };
  }
}

// 【補足】外部ホスト向けの受付専用 API。チャネル設定・ブリッジ・接続処理なしで Webhook を認証・正規化し、
// acceptInbound に TeamsInboundEvent を渡す。キューイング・重複排除・実行・送信は行わない（ホストの責務）。
// credentials をコピーしておくことで、呼び出し側が後で元のオブジェクトを書き換えても影響を受けない。
export function createTeamsIngress(
  name: string,
  credentials: TeamsCredentials,
  acceptInbound: (event: TeamsInboundEvent) => Promise<void>,
): TeamsIngress {
  const config = { ...credentials };
  const adapter = createTeamsAdapter(config);
  return {
    handleWebhook: (input) =>
      handleTeamsWebhook(adapter, name, config, acceptInbound, input),
  };
}

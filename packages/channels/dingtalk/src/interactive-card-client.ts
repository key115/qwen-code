// 【補足】このファイルの役割: DingTalk の「カード OpenAPI」（インタラクティブカードの作成・配信・更新・
// ストリーミング更新）を呼ぶ薄い HTTP クライアント。
// - DingtalkAdapter.ts（通常モード）と managed-dingtalk-deps.ts（managed モード、strictResponses: true）で
//   生成され、status-card-controller.ts / question-card-controller.ts / permission-card-controller.ts が利用する。
// - アクセストークンの取得・無効化は呼び出し側から関数として注入される（依存性注入）。
// - 失敗は DingtalkCardRequestError として投げ、retryable フラグで「再試行してよいか」を伝える。
// 【補足】`node:crypto` の `node:` 接頭辞は Node.js 組み込みモジュールであることを明示する ESM の書き方。
import { randomUUID } from 'node:crypto';

// 【補足】DingTalk 開発者コンソールで作成したカードテンプレートの ID（ステータス用・質問用）。

export const STATUS_CARD_TEMPLATE_ID =
  '675cde2f-f526-40cb-b828-f5b2b57b8b77.schema';
export const QUESTION_CARD_TEMPLATE_ID =
  'c2a6355b-9724-4f7e-9653-d33fcb3311bb.schema';

const DINGTALK_API = 'https://api.dingtalk.com';
const CARD_FETCH_TIMEOUT_MS = 10_000;

// 【補足】再試行に値する HTTP ステータスか判定する。408（タイムアウト）、425（Too Early）、
// 429（レート制限）、5xx（サーバー側エラー）は一時的な失敗とみなす。
// DingtalkAdapter.ts / DingtalkWebhookChannel.ts / managed-dingtalk-deps.ts の送信処理でも共用される。
export function isRetryableDingtalkStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}

// 【補足】カード API 呼び出しの失敗を表す例外。`readonly retryable` のようにコンストラクタ引数へ
// アクセス修飾子を付けると、同名のフィールド宣言と代入を兼ねる（TypeScript の parameter property）。
export class DingtalkCardRequestError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'DingtalkCardRequestError';
  }
}

// 【補足】DingtalkCardRequestError 以外（ネットワーク例外・タイムアウト等）は原因不明なので
// 再試行可能とみなし、DingtalkCardRequestError なら retryable フラグに従う。
export function isRetryableDingtalkCardError(error: unknown): boolean {
  return !(error instanceof DingtalkCardRequestError) || error.retryable;
}

type CardParamMap = Record<string, unknown>;

// 【補足】カード作成・配信の入力。outTrackId は呼び出し側が決めるカード識別子で、以後の更新や
// コールバック（DingtalkCardCallback.outTrackId）との突き合わせに使う。
export interface CreateCardInput {
  templateId: string;
  outTrackId: string;
  target: { chatId: string; isGroup: boolean };
  cardParamMap: CardParamMap;
}

// 【補足】ストリーミング更新の入力。key はテンプレート内の更新対象変数名、finalize で確定（以後更新しない）。
export interface StreamCardInput {
  outTrackId: string;
  key: string;
  content: string;
  finalize: boolean;
  isError?: boolean;
}

export interface UpdateCardInput {
  outTrackId: string;
  cardParamMap: CardParamMap;
}

export interface DingtalkInteractiveCardClientOptions {
  robotCode: string;
  getAccessToken(): Promise<string>;
  invalidateAccessToken(token: string): void;
  fetch?: typeof fetch;
  /**
   * Require a positive delivery verdict instead of treating any non-throwing
   * call as proof (H5e, R1-2). Off by default so the Legacy callers keep their
   * tolerant behaviour; the managed path opts in, where a receipt is write-once
   * and an unreadable or unconfirmed answer must land `unknown`, never
   * `accepted` for a card that was never delivered. In strict mode an
   * unparseable 200 body throws (ambiguous), and a createAndDeliver answer with
   * no deliverResults entry reporting success throws (ambiguous).
   *
   * 日本語
   * 例外が出なかった呼び出しを配信成功の証拠とみなすのではなく、明確な「配信成功」の判定を
   * 要求する（H5e, R1-2）。Legacy の呼び出し元が寛容な挙動を保てるよう既定はオフ。managed 経路は
   * これを有効にする。managed では受領記録（receipt）が一度しか書けないため、読めない・確認できない
   * 応答は `unknown` とすべきで、実際には配信されていないカードを `accepted` にしてはならない。
   * strict モードでは、解析できない 200 のボディは例外（結果不明）となり、成功を報告する
   * deliverResults エントリが無い createAndDeliver の応答も例外（結果不明）となる。
   * 【補足】H5e, R1-2 は設計レビュー上の指摘番号と思われる【推測】。
   */
  strictResponses?: boolean;
}

// 【補足】カード API の cardParamMap は値がすべて文字列である必要があるため、
// 文字列以外（配列・オブジェクト・数値など）は JSON 文字列に変換する。
function stringifyCardParamMap(
  cardParamMap: CardParamMap,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(cardParamMap).map(([key, value]) => [
      key,
      typeof value === 'string' ? value : JSON.stringify(value),
    ]),
  );
}

export class DingtalkInteractiveCardClient {
  private readonly fetch: typeof fetch;

  // 【補足】fetch はテストで差し替えられるよう注入可能。未指定ならグローバルの fetch を使う。
  constructor(private readonly options: DingtalkInteractiveCardClientOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  // 【補足】カードを作成し、グループチャット（IM_GROUP）または 1 対 1 のボットチャット（IM_ROBOT）へ配信する。
  // 1. 配信先の種類に応じて deliver モデルと openSpaceId を組み立てる。
  // 2. callbackType: 'STREAM' でボタン押下等のコールバックを Stream 接続経由で受け取る。
  // 3. 応答の deliverResults に success === false があれば、再試行不可のエラーとして投げる。
  // 4. strict モードでは success === true のエントリが無ければ「結果不明」（再試行可）として投げる。
  async createAndDeliver(input: CreateCardInput): Promise<void> {
    const targetModel = input.target.isGroup
      ? {
          imGroupOpenDeliverModel: {
            robotCode: this.options.robotCode,
            extension: { dynamicSummary: 'true' },
          },
        }
      : {
          imRobotOpenDeliverModel: {
            spaceType: 'IM_ROBOT',
            robotCode: this.options.robotCode,
            extension: { dynamicSummary: 'true' },
          },
        };
    const data = await this.request(
      '/v1.0/card/instances/createAndDeliver',
      'POST',
      {
        cardTemplateId: input.templateId,
        outTrackId: input.outTrackId,
        cardData: {
          cardParamMap: stringifyCardParamMap(input.cardParamMap),
        },
        callbackType: 'STREAM',
        imGroupOpenSpaceModel: { supportForward: true },
        imRobotOpenSpaceModel: { supportForward: true },
        openSpaceId: input.target.isGroup
          ? `dtv1.card//IM_GROUP.${input.target.chatId}`
          : `dtv1.card//IM_ROBOT.${input.target.chatId}`,
        userIdType: 1,
        ...targetModel,
      },
      input.templateId,
    );
    const result =
      data && typeof data === 'object'
        ? (data as { result?: { deliverResults?: unknown } }).result
        : undefined;
    const deliveries = result?.deliverResults;
    if (Array.isArray(deliveries)) {
      const failure = deliveries.find(
        (entry) =>
          entry !== null &&
          typeof entry === 'object' &&
          (entry as { success?: unknown }).success === false,
      ) as { errorMsg?: unknown } | undefined;
      if (failure) {
        throw new DingtalkCardRequestError(
          `${input.templateId}: ${
            typeof failure.errorMsg === 'string' && failure.errorMsg.trim()
              ? failure.errorMsg.trim()
              : 'DingTalk card delivery failed'
          }`,
          false,
        );
      }
    }
    if (this.options.strictResponses) {
      // createAndDeliver has a delivery step that can fail independently of the
      // HTTP 200: require an entry that positively reports success. A missing or
      // empty deliverResults is no proof of delivery, so it is ambiguous (R1-2).
      // createAndDeliver には HTTP 200 とは独立に失敗しうる配信ステップがあるので、成功を明示する
      // エントリを要求する。deliverResults が無い・空であることは配信の証拠にならず、結果不明とする（R1-2）。
      const proved =
        Array.isArray(deliveries) &&
        deliveries.some(
          (entry) =>
            entry !== null &&
            typeof entry === 'object' &&
            (entry as { success?: unknown }).success === true,
        );
      if (!proved) {
        throw new DingtalkCardRequestError(
          `${input.templateId}: DingTalk card delivery was not confirmed; the outcome is unknown.`,
          true,
        );
      }
    }
  }

  // 【補足】カード内の 1 変数（key）をストリーミング更新する。isFull: true で毎回全文を送り直し、
  // guid は各更新リクエストを一意にするためのランダム ID。
  async openOrUpdateStream(input: StreamCardInput): Promise<void> {
    await this.request('/v1.0/card/streaming', 'PUT', {
      outTrackId: input.outTrackId,
      guid: randomUUID(),
      key: input.key,
      content: input.content,
      isFull: true,
      isFinalize: input.finalize,
      isError: input.isError ?? false,
    });
  }

  // 【補足】既存カードの変数を更新する。updateCardDataByKey: true で、渡したキーだけを上書きする。
  async updateInstance(input: UpdateCardInput): Promise<void> {
    await this.request('/v1.0/card/instances', 'PUT', {
      outTrackId: input.outTrackId,
      cardData: {
        cardParamMap: stringifyCardParamMap(input.cardParamMap),
      },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
  }

  private async request(
    path: string,
    method: 'POST' | 'PUT',
    body: unknown,
    templateId?: string,
  ): Promise<unknown> {
    // 【補足】共通の HTTP 呼び出し。
    // - 各リクエストは 10 秒でタイムアウト（AbortSignal.timeout）。
    // - 初回が 401（トークン期限切れ等）なら、トークンを無効化して 1 回だけ取り直して再送する。
    // - それ以外の非 2xx はステータスに応じた retryable 付きの DingtalkCardRequestError を投げる。
    // - ボディが JSON として読めなければ undefined（strict モードでは例外）。
    for (let attempt = 0; ; attempt++) {
      const token = await this.options.getAccessToken();
      const response = await this.fetch(`${DINGTALK_API}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CARD_FETCH_TIMEOUT_MS),
      });
      if (response.status === 401 && attempt === 0) {
        this.options.invalidateAccessToken(token);
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        throw new DingtalkCardRequestError(
          `DingTalk Card OpenAPI ${method} ${path} failed${templateId ? ` for ${templateId}` : ''}: HTTP ${response.status}${detail ? ` ${detail}` : ''}`,
          isRetryableDingtalkStatus(response.status),
        );
      }
      const parsed = await response.json().catch(() => undefined);
      if (this.options.strictResponses && parsed == null) {
        // A 200 whose body cannot be read proves nothing about delivery; in
        // strict mode that is ambiguous, not a silent success (R1-2).
        // ボディを読めない 200 は配信について何も証明しない。strict モードでは黙って成功扱いに
        // せず、結果不明として扱う（R1-2）。
        throw new DingtalkCardRequestError(
          `DingTalk Card OpenAPI ${method} ${path} answered without a readable body; the outcome is unknown.`,
          true,
        );
      }
      return parsed;
    }
  }
}

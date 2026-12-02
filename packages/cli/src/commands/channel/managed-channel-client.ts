/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ManagedChannelAdapter,
  ManagedChannelControlPlane,
  ManagedChannelPolicy,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';

// H5b/H5c of #12827: the HTTP client of the control plane's trusted channel
// adapter surface (/internal/managed-channels/v1), reachable on the
// deployment's internal listener only. Every call is one of the surface's
// idempotent verbs; a non-2xx answer is an error naming the server's code,
// and the adapter decides what to re-drive.
// #12827 の H5b/H5c。
// デプロイ環境の内部リスナーからだけ利用できる、制御プレーンの信頼済みチャネルアダプター API（/internal/managed-channels/v1）の HTTP クライアント。
// 各呼び出しは繰り返しても結果が変わらない操作で、2xx 以外はサーバーのコードを示すエラーにする。
// 何を再実行するかはアダプターが決める。
//
// 【補足】このファイルの役割: マネージドエージェントサーバー（packages/managed-agent-server、Java 製の制御プレーン）の
// 内部 API を呼ぶ HTTP クライアント。channel-base が定義する ManagedChannelControlPlane インターフェースを実装する。
// 呼び出し元: managed-channel-command.ts（managed-email / managed-dingtalk / managed-github / managed-wecom
// サブコマンドの共通実装）がこのクラスを生成し、各チャネルアダプターに渡す。
// サーバー側の受け口は ManagedChannelAdapterController.java。
// 典型的な流れ: register（登録）→ submitInbound（受信メッセージを送る）→ claimDeliveries（返信を取りに行く）
// → receipt（送信結果を報告）→ disconnect（切断）。

// 【補足】クライアントの接続設定。tenantId（テナント）/ channelId / actorId（所有者）/ workspaceId /
// cwdRelative（ワークスペース内の相対作業ディレクトリ）で登録先を識別する。fetch はテストで差し替えるための注入口。
export interface ManagedChannelClientOptions {
  /** The internal listener's base URL, e.g. http://127.0.0.1:4181. */
  // 内部リスナーのベース URL。
  // たとえば http://127.0.0.1:4181。
  readonly baseUrl: string;
  readonly tenantId: string;
  readonly channelId: string;
  readonly actorId: string;
  readonly workspaceId: string;
  readonly cwdRelative: string;
  readonly fetch?: typeof fetch;
}

// 【補足】制御プレーンが 2xx 以外を返したときの例外。HTTP ステータスとサーバーのエラーコードを保持し、
// 呼び出し側が status（例: 404）で分岐できるようにする。
// constructor 引数の `readonly status: number` は「パラメータプロパティ」で、宣言と代入を兼ねる TypeScript 構文。
export class ManagedChannelClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// 【補足】root は ".../internal/managed-channels/v1/channels/<channelId>" で、各メソッドはこれに
// 相対パス（"/inbound" や "/deliveries:claim" など、Google API 風のカスタムメソッド表記）を付けて呼ぶ。
export class HttpManagedChannelControlPlane
  implements ManagedChannelControlPlane
{
  private readonly fetchImpl: typeof fetch;
  private readonly root: string;

  constructor(private readonly options: ManagedChannelClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.root = `${options.baseUrl.replace(/\/+$/, '')}/internal/managed-channels/v1/channels/${encodeURIComponent(options.channelId)}`;
  }

  get destinationKey(): string {
    const base = this.options.baseUrl.replace(/\/+$/, '');
    // The full registration identity: a pending ledger must follow the owning
    // actor/workspace/cwd-relative too, not just the tenant/channel, or a
    // restart that re-registers the same channel under a different workspace
    // would replay the prior owner's pending messages into the new Session.
    // 登録を完全に識別するキー。保留中の台帳（pending ledger）はテナントとチャネルだけでなく、所有者、ワークスペース、相対 cwd にも追従させる。
    // そうしないと、再起動で同じチャネルを別のワークスペースに登録し直した際に、以前の所有者の保留中メッセージが新しい Session へ再送されてしまう。
    // 【補足】区切りに NUL 文字（String.fromCharCode(0)）を使うのは、各要素に通常含まれない文字で連結して
    // "a|b" + "c" と "a" + "b|c" のような別の組み合わせが同じキーになる衝突を避けるため。
    return [
      base,
      this.options.tenantId,
      this.options.channelId,
      this.options.actorId,
      this.options.workspaceId,
      this.options.cwdRelative,
    ].join(String.fromCharCode(0));
  }

  // 【補足】チャネルを制御プレーンに登録（PUT、冪等）。accountGeneration はアカウント再設定の世代番号で、
  // 古い世代からの要求をサーバーが拒否できるようにするためと思われる【推測】。
  async register(request: {
    platform: ManagedChannelAdapter;
    accountId: string;
    accountGeneration: number;
    policy: ManagedChannelPolicy;
  }): Promise<void> {
    await this.call('PUT', '', {
      platform: request.platform,
      accountId: request.accountId,
      accountGeneration: request.accountGeneration,
      actorId: this.options.actorId,
      workspaceId: this.options.workspaceId,
      cwdRelative: this.options.cwdRelative,
      policy: request.policy,
    });
  }

  async disconnect(): Promise<void> {
    await this.call('POST', '/disconnect', {});
  }

  // 【補足】プラットフォーム（メール・DingTalk 等）で受信したメッセージを制御プレーンへ送る。
  // platformEventId で重複送信を判別でき、replayed=true なら既に受理済みのイベントだったことを示す。
  // 応答の値は unknown なので String() で文字列に正規化して返す。
  async submitInbound(
    event: ManagedInboundEvent,
  ): Promise<{ inputId: string; sessionId: string; replayed: boolean }> {
    const answer = await this.call('POST', '/inbound', {
      accountGeneration: event.accountGeneration,
      platformEventId: event.platformEventId,
      semanticRevision: event.semanticRevision,
      scope: event.scope,
      senderId: event.senderId,
      chatId: event.chatId,
      threadId: event.threadId,
      subject: event.subject,
      text: event.text,
      attachments: event.attachments,
      replyContext: event.replyContext,
    });
    return {
      inputId: String(answer['inputId']),
      sessionId: String(answer['sessionId']),
      replayed: answer['replayed'] === true,
    };
  }

  // 【補足】エージェントからの返信（配信待ち）を最大 limit 件まで「取得して確保（claim）」する。
  // 各配信は複数のセグメント（ordinal 順に送る分割メッセージ）を持つ。配列でない応答は空として扱う。
  async claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]> {
    const answer = await this.call('POST', '/deliveries:claim', { limit });
    const deliveries = Array.isArray(answer['deliveries'])
      ? (answer['deliveries'] as Array<Record<string, unknown>>)
      : [];
    return deliveries.map((delivery) => ({
      deliveryId: String(delivery['deliveryId']),
      replyContext: delivery['replyContext'] ?? null,
      segments: (
        (delivery['segments'] ?? []) as Array<Record<string, unknown>>
      ).map((segment) => ({
        ordinal: Number(segment['ordinal']),
        segmentId: String(segment['segmentId']),
        text: String(segment['text'] ?? ''),
      })),
    }));
  }

  async receipt(
    deliveryId: string,
    receipt: ManagedReceipt,
  ): Promise<Record<string, unknown>> {
    // The control plane answers with the settled delivery view (carrying
    // `state`); surface it so the adapter can prune a completed delivery's
    // card progress on `delivered` (H5e, R1-4).
    // 制御プレーンの応答には state を持つ確定した配信情報が含まれる。
    // アダプターが delivered を確認して完了した配信のカード進捗を削除できるよう、その情報を返す（H5e、R1-4）。
    return await this.call(
      'POST',
      `/deliveries/${encodeURIComponent(deliveryId)}:receipt`,
      receipt.outcome === 'accepted'
        ? {
            outcome: 'accepted',
            ordinal: receipt.ordinal,
            providerMessageId: receipt.providerMessageId,
            acceptedAt: receipt.acceptedAt,
          }
        : { outcome: receipt.outcome },
    );
  }

  /**
   * PR-watch binding list (github-local GithubPrWatchControlPlane surface). The
   * shared client carries it because pr-watch rides the same trusted channel
   * adapter prefix; email/DingTalk never call it.
   */
  // PR 監視のひも付け一覧（github-local の GithubPrWatchControlPlane）。
  // PR 監視も信頼済みチャネルアダプターの同じプレフィックスを使うため共有クライアントに置くが、メールと DingTalk は呼び出さない。
  async listPrWatchBindings(): Promise<
    Array<{
      owner: string;
      repo: string;
      prNumber: number;
      sessionId: string;
      events: string[];
    }>
  > {
    const answer = await this.call('POST', '/pr-watch:list', {});
    const bindings: unknown = answer['bindings'];
    // A 200 that does not carry the documented rows is not an empty binding
    // set: the adapter prunes every persisted watch the answer omits, so
    // reading a malformed body as `[]` would delete each PR's baseline, fired
    // ring and pending queue. Throw — the adapter's watch pass contains the
    // failure and keeps its state for the next tick.
    // 200 でも仕様どおりの行が入っていなければ、ひも付けが空と判断してはいけない。
    // アダプターは応答にない監視を削除するので、不正な本文を [] とすると各 PR の基準状態、発火履歴のリング、保留キューを消してしまう。
    // 例外を出せば、監視処理がそれを捕捉して次の周期まで状態を保持する。
    if (!Array.isArray(bindings)) {
      throw new Error(
        'Managed channel control plane answered pr-watch:list without a bindings array.',
      );
    }
    return bindings.map((binding, index) => {
      const row = (binding ?? {}) as Record<string, unknown>;
      const owner = row['owner'];
      const repo = row['repo'];
      const prNumber = row['prNumber'];
      const events = row['events'];
      if (
        typeof owner !== 'string' ||
        owner.length === 0 ||
        typeof repo !== 'string' ||
        repo.length === 0 ||
        !Number.isSafeInteger(prNumber) ||
        (prNumber as number) < 1 ||
        !Array.isArray(events) ||
        events.some((event) => typeof event !== 'string')
      ) {
        throw new Error(
          `Managed channel control plane answered pr-watch:list with a malformed binding at row ${index}.`,
        );
      }
      return {
        owner,
        repo,
        prNumber: prNumber as number,
        sessionId: String(row['sessionId']),
        events: (events as unknown[]).map(String),
      };
    });
  }

  /**
   * Inject one watched-PR transition into the binding's Session (private-only).
   * The adapter supplies the transition evidence; the model-facing prompt text
   * is composed here because the inject contract requires it. The control plane
   * forces the target Session from the binding and derives the idempotent input
   * id (episode included).
   */
  // 監視中の PR の状態遷移を1件、ひも付け先の Session に非公開で送る。
  // アダプターが遷移の根拠を渡し、送信仕様で必要なモデル向けプロンプトをここで組み立てる。
  // 制御プレーンはひも付けから対象 Session を固定し、エピソードを含めて重複適用を防ぐ入力 ID を算出する。
  async injectPrEvent(event: {
    owner: string;
    repo: string;
    prNumber: number;
    transition: string;
    headSha: string;
    evidence: string;
    episode: number;
  }): Promise<void> {
    const text =
      `The watched pull request ${event.owner}/${event.repo}#${event.prNumber} ` +
      `reported a ${event.transition} transition on head ${event.headSha}. ` +
      'Inspect the pull request and decide whether action is needed.';
    await this.call('POST', '/pr-watch:inject', {
      owner: event.owner,
      repo: event.repo,
      prNumber: event.prNumber,
      transition: event.transition,
      headSha: event.headSha,
      episode: event.episode,
      evidence: event.evidence,
      text,
    });
  }

  /**
   * Retire this channel's PR-watch binding so the PR stops consuming an
   * observation slot and can be bound to another Session. Idempotent: a
   * binding that is already gone answers 404, which is a tolerated no-op.
   */
  // このチャネルの PR 監視のひも付けを終了し、監視枠を空けて別の Session に登録できるようにする。
  // すでに消えたひも付けの 404 は何もする必要がないため受け入れ、繰り返し実行できる。
  async retirePrWatchBinding(pr: {
    owner: string;
    repo: string;
    prNumber: number;
  }): Promise<void> {
    try {
      await this.call('POST', '/pr-watch:retire', {
        owner: pr.owner,
        repo: pr.repo,
        prNumber: pr.prNumber,
      });
    } catch (error) {
      if (error instanceof ManagedChannelClientError && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  // 【補足】全 API 呼び出しの共通処理。JSON を POST/PUT し、x-qwen-tenant-id ヘッダーでテナントを伝える。
  // 応答本文は空・不正 JSON・配列でもクラッシュしないよう {} にフォールバックしてから扱う。
  // エラー時のコードは { error: { code } } と { code } の両方の形式に対応する。
  private async call(
    method: 'PUT' | 'POST',
    path: string,
    body: unknown,
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(`${this.root}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-qwen-tenant-id': this.options.tenantId,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = {};
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    const record =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    if (!response.ok) {
      const error = record['error'];
      const code =
        typeof error === 'object' && error !== null
          ? String((error as Record<string, unknown>)['code'] ?? 'error')
          : String(record['code'] ?? 'error');
      throw new ManagedChannelClientError(
        response.status,
        code,
        `Managed channel control plane answered ${response.status} ${code} for ${method} ${path || '/'}.`,
      );
    }
    return record;
  }
}

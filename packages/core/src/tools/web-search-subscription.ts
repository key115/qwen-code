/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  CallToolResultSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { Config } from '../config/config.js';
import { buildSessionAwareFetch } from '../core/outbound-session-id.js';
import { QWEN_SUBSCRIPTION_WEB_SEARCH_URL } from '../qwen/oauth-config.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { SubscriptionOAuthError } from '../qwen/subscription-oauth-client.js';
import {
  logSubscriptionGatewayResponse,
  subscriptionErrorMessage,
  subscriptionHttpError,
} from '../qwen/subscription-errors.js';
import { buildRuntimeFetchOptions } from '../utils/runtimeFetchOptions.js';
import { ToolErrorType } from './tool-error.js';
import {
  subscriptionQuotaFromError,
  type SubscriptionQuotaDisplay,
} from '../utils/subscription-quota.js';
import type {
  WebSearchBackend,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchSource,
} from './web-search-backend.js';

// 【補足】このファイルの役割: Qwen Subscription（OAuth ログインのサブスクリプション利用者）向けの
// Web 検索バックエンド実装。
// - Qwen のサブスクリプション検索サービスに MCP（Model Context Protocol）の Streamable HTTP
//   トランスポートで接続し、サーバーが公開する `web_search` ツールを 1 回呼び出す。
// - 認証は QwenSubscriptionSession が取得するアクセストークン（Bearer）で行い、401 なら 1 回だけ
//   トークンを更新して再送する。
// - packages/core/src/tools/web-search.ts の createWebSearchBackend() が
//   `kind: 'qwen-subscription'` のときにこのクラスを生成する。
// - 型定義は packages/core/src/tools/web-search-backend.ts を参照。

// 【補足】失敗結果を組み立てるヘルパー。quota（クォータ超過情報）がある場合だけプロパティを足す。
// `...(cond ? { quota } : {})` はスプレッド構文による条件付きプロパティ追加の定番パターン。
function failure(
  message: string,
  quota?: SubscriptionQuotaDisplay,
): WebSearchBackendResult {
  return {
    ok: false,
    message,
    errorType: ToolErrorType.WEB_SEARCH_BACKEND_FAILED,
    ...(quota ? { quota } : {}),
  };
}

// 【補足】Qwen Subscription 検索バックエンド。
// constructor の `private readonly config: Config` はパラメータプロパティ（parameter property）で、
// 引数宣言と同時にフィールド定義・代入を行う TypeScript 独自の構文（Java ではフィールド宣言と
// this.config = config の代入を別途書く必要がある）。
export class SubscriptionWebSearchBackend implements WebSearchBackend {
  constructor(
    private readonly config: Config,
    private readonly timeoutMs: number,
  ) {}

  async search({
    query,
    signal,
    onProgress,
  }: WebSearchBackendRequest): Promise<WebSearchBackendResult> {
    // 【補足】`[...query]` は文字列をコードポイント単位で配列化するため、絵文字等もサロゲートペアを
    // 1 文字として数えられる（query.length は UTF-16 ユニット数で過大になる）。サービス側の 500 文字
    // 上限を事前に検査し、無駄なネットワーク往復を避ける。
    if ([...query].length > 500) {
      return failure(
        'Qwen Subscription search queries must not exceed 500 characters.',
      );
    }
    // 【補足】呼び出し元のキャンセルと、自前のタイムアウト（timeoutMs）のどちらかが発火したら中断する
    // 合成シグナル。AbortSignal.any() は複数シグナルの OR を作る Node.js / Web 標準 API。
    const searchSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.timeoutMs),
    ]);
    // 【補足】MCP クライアント。name/version は MCP の初期化ハンドシェイクでサーバーへ名乗る情報。
    const client = new Client({
      name: 'qwen-code-web-search',
      version: this.config.getCliVersion() ?? '0.0.1',
    });
    try {
      // 【補足】OAuth 認証情報（保存済みトークン）の読み取り・更新を担うセッション。
      const session = new QwenSubscriptionSession();
      // 【補足】プロキシ設定などを反映した fetch 実装/オプションを作り、さらに送信リクエストへ
      // セッション ID ヘッダーを付ける fetch（buildSessionAwareFetch）でラップする。
      const runtime = buildRuntimeFetchOptions(
        'openai',
        this.config.getProxy(),
      );
      const baseFetch = buildSessionAwareFetch(runtime?.fetch, this.config);
      const transport = new StreamableHTTPClientTransport(
        new URL(QWEN_SUBSCRIPTION_WEB_SEARCH_URL),
        {
          // 【補足】MCP SDK が送る全 HTTP リクエストを横取りするカスタム fetch。ここで
          // 1) 宛先が固定の検索 URL であることを検証（トークンを他ホストへ送らないための安全策）、
          // 2) Bearer トークンを付与、3) 401 なら一度だけトークン更新して再送、
          // 4) 非 2xx は subscriptionHttpError に変換して throw、を行う。
          fetch: async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.href !== QWEN_SUBSCRIPTION_WEB_SEARCH_URL) {
              throw new Error('Unsupported subscription search destination.');
            }
            const requestSignal = AbortSignal.any([
              searchSignal,
              ...(init?.signal ? [init.signal] : []),
            ]);
            // 【補足】有効期限が近ければ内部で更新されたトークンが返る。
            const token = await session.getAccessToken(requestSignal);
            const send = async (accessToken: string) => {
              const headers = new Headers(init?.headers);
              headers.set('Authorization', `Bearer ${accessToken}`);
              const response = await baseFetch(input, {
                ...runtime?.fetchOptions,
                ...init,
                headers,
                signal: requestSignal,
                // 【補足】リダイレクトを拒否し、認証ヘッダー付きリクエストが別ホストへ転送されるのを防ぐ。
                redirect: 'error',
              });
              logSubscriptionGatewayResponse(response);
              return response;
            };
            let response = await send(token);
            // 【補足】401 は「このトークンが拒否された」ことを意味するので、本文を破棄してから
            // getAccessToken(signal, rejectedToken) で新しいトークンを得て 1 回だけ再送する（保存済み
            // トークンが拒否されたものと同じなら更新し、別プロセスが更新済みならそれをそのまま使う）。
            if (response.status === 401) {
              await response.body?.cancel();
              response = await send(
                await session.getAccessToken(requestSignal, token),
              );
            }
            if (!response.ok) {
              const body: unknown = await response
                .json()
                .catch(() => undefined);
              throw subscriptionHttpError(
                response.status,
                body,
                response.headers.get('Retry-After'),
              );
            }
            return response;
          },
        },
      );
      // 【補足】MCP の接続 → ツール一覧取得 → web_search 呼び出しの順に進む。各リクエストに同じ
      // 中断シグナルとタイムアウトを渡す。
      const options = { signal: searchSignal, timeout: this.timeoutMs };
      await client.connect(transport, options);
      const { tools } = await client.listTools(undefined, options);
      if (!tools.some((tool) => tool.name === 'web_search')) {
        return failure(
          'The subscription search service does not expose web_search.',
        );
      }
      onProgress?.(`Searching: ${query}`);
      const result = (await client.callTool(
        { name: 'web_search', arguments: { query } },
        CallToolResultSchema,
        options,
      )) as CallToolResult;
      if (result.isError) {
        return failure('The subscription search service returned an error.');
      }
      // 【補足】MCP ツール結果の content 配列からテキストブロックだけを連結して回答本文とする。
      const answerText = result.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n\n')
        .trim();
      if (!answerText) {
        return failure('The subscription search service returned no text.');
      }
      // 【補足】回答本文のうち「行全体が http(s) URL」の行を出典（sources）として抽出する。
      // このサービスは抽出済みページを開いた情報を返さないので opened は常に false。
      const sources: WebSearchSource[] = [];
      const seen = new Set<string>();
      for (const line of answerText.split(/\r?\n/)) {
        const url = line.trim();
        if (!/^https?:\/\/\S+$/.test(url) || seen.has(url)) continue;
        try {
          new URL(url);
          sources.push({ url, opened: false });
          seen.add(url);
        } catch {
          // Search output is untrusted; malformed links remain plain text.
          // 検索結果の出力は信頼できないデータなので、不正な形式のリンクは出典にせずプレーンテキストのまま残す。
        }
      }
      return {
        ok: true,
        outcome: {
          answerText,
          sources,
          executedQueries: [query],
          searchCount: 1,
        },
      };
      // 【補足】エラーメッセージの優先順位: 呼び出し元キャンセル > タイムアウト（合成シグナル側のみ中断）
      // > OAuth/HTTP エラー（SubscriptionOAuthError） > 汎用メッセージ。クォータ超過情報があれば添える。
    } catch (error) {
      return failure(
        signal.aborted
          ? 'Web search was cancelled.'
          : searchSignal.aborted
            ? 'Qwen Subscription search timed out.'
            : error instanceof SubscriptionOAuthError
              ? subscriptionErrorMessage(error)
              : 'Qwen Subscription search failed. Please try again.',
        subscriptionQuotaFromError(error),
      );
    } finally {
      // 【補足】成功・失敗にかかわらず MCP 接続を閉じる。close の失敗は無視する。
      await client.close().catch(() => undefined);
    }
  }
}

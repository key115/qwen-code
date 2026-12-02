/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen サブスクリプション（有料プラン）アカウントへのサインイン／サインアウトを
// デーモン経由で行う REST ルート `/auth/subscription/...` を登録する。
// サインインは OAuth 2.0 のデバイス認可フロー（Device Authorization Grant: 表示された URL をブラウザで開いて
// 承認し、デーモン側はポーリングで完了を待つ方式）を使う。クライアント（Web Shell / デスクトップアプリ）は
// 1. POST /auth/subscription/flows でフローを開始（201 で flow id が返る。処理はバックグラウンドで続く）
// 2. GET /auth/subscription/flows/:id をポーリングし、authorizationUrl を表示 → status が ready/error になるまで待つ
// 3. 必要なら DELETE でフローを中止
// という流れで使う。実際の OAuth 処理は packages/core/src/qwen/subscription-session.ts（QwenSubscriptionSession）。
// 登録元: packages/cli/src/serve/server.ts の registerSubscriptionAuthRoutes(app, mutate, onSignedOut)。
// 戻り値の関数はデーモン停止時に呼ばれ、進行中のフローと問い合わせをすべて中止する。

import { randomUUID } from 'node:crypto';
import type { Application, RequestHandler } from 'express';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import {
  SubscriptionOAuthError,
  subscriptionError,
  type SubscriptionUserInfo,
} from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import {
  getQwenSubscriptionAuthorizationUrl,
  getQwenSubscriptionPlansUrl,
  type QwenPaywallScene,
} from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import type { DaemonSubscriptionFlow } from '@qwen-code/sdk/daemon';

// 【補足】プラン案内ページ・認可 URL に付ける「どの製品から来たか」の識別子。未知の値は 'desktop' 扱い。
function paywallScene(value: unknown): QwenPaywallScene {
  return value === 'cli' || value === 'plugin' ? value : 'desktop';
}

// 【補足】クライアントにそのまま返してよい OAuth エラーコードの許可リスト。これ以外は
// 'authentication_failed' に丸め、内部情報が外部へ漏れないようにする。
const PUBLIC_ERRORS = new Set([
  'access_denied',
  'expired_token',
  'invalid_grant',
  'invalid_token',
  'session_changed',
  'invalid_client',
  'invalid_scope',
  'invalid_request',
  'unsupported_grant_type',
  'invalid_response',
  'rate_limited',
  'network_error',
  'request_timeout',
  'credentials_error',
  'server_error',
  'temporarily_unavailable',
]);
function errorCode(error: unknown): string {
  return error instanceof SubscriptionOAuthError &&
    PUBLIC_ERRORS.has(error.code)
    ? error.code
    : 'authentication_failed';
}
// 【補足】エラーの補助情報（失敗した段階・HTTP ステータス・再試行までの待ち時間）を、存在するものだけ返す。
function errorDetails(error: unknown) {
  return error instanceof SubscriptionOAuthError
    ? {
        ...(error.stage ? { errorStage: error.stage } : {}),
        ...(error.status ? { errorStatus: error.status } : {}),
        ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
      }
    : {};
}
// 【補足】ユーザー情報から公開してよい項目（sub / name / email / member_type）だけを抜き出す。
// 余分なフィールド（トークン関連など）が応答に混ざらないようにするための明示的な射影。
function publicUser(info: SubscriptionUserInfo): SubscriptionUserInfo {
  return {
    sub: info.sub,
    name: info.name,
    email: info.email,
    member_type: info.member_type,
  };
}

// Process-global account credentials belong to the daemon's QWEN_HOME, never a workspace runtime.
// アカウントの資格情報はプロセス全体で共有され、デーモンの QWEN_HOME に属する。ワークスペースのランタイムには決して属さない。
// 【補足】そのためこれらのルートは `/workspaces/:workspace` 配下ではなくトップレベルに登録される（process-global スコープ）。
// 状態（進行中のフロー flows、実行中の問い合わせ queries、サインアウト中フラグ signingOut）は
// この関数のクロージャ内に閉じ込められている。
export function registerSubscriptionAuthRoutes(
  app: Application,
  mutate: (opts?: { strict?: boolean }) => RequestHandler,
  onSignedOut?: () => Promise<void>,
): () => void {
  const flows = new Map<
    string,
    {
      view: DaemonSubscriptionFlow;
      controller: AbortController;
      timer: NodeJS.Timeout | undefined;
    }
  >();
  const queries = new Set<AbortController>();
  let disposed = false;
  let signingOut = false;
  // 【補足】dispose（停止）後にフロー・userinfo・revoke の各ルートを 404 にするミドルウェア。
  // GET /auth/subscription はこれを通さず、停止後は enabled: false を返す。
  const allowed: RequestHandler = (_req, res, next) => {
    if (disposed) {
      res.status(404).json({ code: 'subscription_unavailable' });
      return;
    }
    next();
  };
  // 【補足】フローを中止して破棄する（AbortController で signIn のポーリングを止め、保持タイマーを解除）。
  const cancel = (id: string) => {
    const flow = flows.get(id);
    if (!flow) return;
    flow.controller.abort();
    clearTimeout(flow.timer);
    flows.delete(id);
  };

  app.get('/auth/subscription', (req, res) => {
    res.json({
      enabled: !disposed,
      signedIn: !disposed && new QwenSubscriptionSession().isSignedIn(),
      plansUrl: getQwenSubscriptionPlansUrl(
        paywallScene(req.query['paywallScene']),
      ),
    });
  });
  app.post(
    '/auth/subscription/flows',
    mutate({ strict: true }),
    allowed,
    (req, res) => {
      if (signingOut) {
        res.status(409).json({ code: 'session_changed' });
        return;
      }
      // 【補足】同時に保持するフローは最大 8 個まで（乱発によるリソース消費を防ぐ）。
      if (flows.size >= 8) {
        res.status(429).json({ code: 'too_many_flows' });
        return;
      }
      const id = randomUUID();
      const scene = paywallScene(req.query['paywallScene']);
      const controller = new AbortController();
      const flow = {
        view: { id, status: 'waiting' } as DaemonSubscriptionFlow,
        controller,
        timer: undefined as NodeJS.Timeout | undefined,
      };
      flows.set(id, flow);
      // 【補足】フロー作成直後に 201 を返し、サインイン処理自体は応答後もバックグラウンドで続行する。
      // 完了（ready / error）後の結果はクライアントが取得できるよう 60 秒間だけ保持し、その後自動で破棄する。
      res.status(201).json(flow.view);
      const finish = (view: DaemonSubscriptionFlow) => {
        clearTimeout(flow.timer);
        flow.view = view;
        flow.timer = setTimeout(() => cancel(id), 60_000);
        flow.timer.unref();
      };
      const run = async () => {
        const session = new QwenSubscriptionSession();
        // 【補足】デバイスコードが発行されるとコールバックが呼ばれ、ユーザーが開くべき認可 URL を
        // flow.view に反映する（ポーリングしているクライアントがそれを表示する）。
        const user = await session.signIn((device) => {
          controller.signal.throwIfAborted();
          const authorizationUrl = getQwenSubscriptionAuthorizationUrl(
            device.user_code,
            scene,
          );
          flow.view = { id, status: 'waiting', authorizationUrl };
        }, controller.signal);
        controller.signal.throwIfAborted();
        finish({
          id,
          status: 'ready',
          authorizationUrl: flow.view.authorizationUrl,
          userInfo: publicUser(user),
        });
      };
      // 【補足】中止（abort）された場合はエラーとして記録しない（フロー自体が既に破棄されているため）。
      void run().catch((error: unknown) => {
        if (!controller.signal.aborted)
          finish({
            id,
            status: 'error',
            errorCode: errorCode(error),
            ...errorDetails(error),
          });
      });
    },
  );
  app.get('/auth/subscription/flows/:id', allowed, (req, res) => {
    const flow = flows.get(req.params['id'] ?? '');
    if (!flow) {
      res.status(404).json({ code: 'flow_not_found' });
      return;
    }
    res.json(flow.view);
  });
  app.delete(
    '/auth/subscription/flows/:id',
    mutate({ strict: true }),
    allowed,
    (req, res) => {
      cancel(req.params['id'] ?? '');
      res.status(204).end();
    },
  );
  app.post(
    '/auth/subscription/userinfo',
    mutate({ strict: true }),
    allowed,
    async (_req, res) => {
      if (signingOut) {
        res.status(409).json({ code: 'session_changed' });
        return;
      }
      // 【補足】サインアウトが始まったら進行中の問い合わせも中止できるよう queries に登録する。
      // 中止された場合は「セッションが変わった」（409 session_changed）として返す。
      const controller = new AbortController();
      queries.add(controller);
      const disconnect = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', disconnect);
      try {
        const info = await new QwenSubscriptionSession().getUserInfo(
          controller.signal,
        );
        controller.signal.throwIfAborted();
        res.json(info ? publicUser(info) : null);
      } catch (error) {
        if (!res.destroyed) {
          res.status(controller.signal.aborted ? 409 : 502).json({
            code: controller.signal.aborted
              ? 'session_changed'
              : errorCode(error),
            ...errorDetails(error),
          });
        }
      } finally {
        queries.delete(controller);
        res.off('close', disconnect);
      }
    },
  );
  app.post(
    '/auth/subscription/revoke',
    mutate({ strict: true }),
    allowed,
    async (_req, res) => {
      if (signingOut) {
        res.status(409).json({ code: 'session_changed' });
        return;
      }
      // 【補足】サインアウト手順:
      // 1. signingOut を立てて新規フロー・問い合わせを 409 で拒否し、進行中のものを全て中止する
      // 2. signOut() で資格情報を削除（サーバー側のトークン失効 'revoke' 段階の失敗は一旦保留）
      // 3. onSignedOut()（server.ts 側）で全ワークスペースのモデルプロバイダー設定を再読み込みさせる
      // 4. 保留していた失効エラーがあれば最後に投げて 502 として返す（ローカルの後始末は済ませた上で）
      signingOut = true;
      for (const id of flows.keys()) cancel(id);
      for (const query of queries) query.abort();
      try {
        let revokeError: unknown;
        try {
          await new QwenSubscriptionSession().signOut();
        } catch (error) {
          if (
            !(error instanceof SubscriptionOAuthError) ||
            error.stage !== 'revoke'
          )
            throw error;
          revokeError = error;
        }
        await onSignedOut?.();
        if (revokeError) throw revokeError;
        res.status(204).end();
      } catch (error) {
        const failure = subscriptionError(error, 'cleanup');
        res
          .status(502)
          .json({ code: errorCode(failure), ...errorDetails(failure) });
      } finally {
        signingOut = false;
      }
    },
  );
  // 【補足】停止関数。以後、allowed ミドルウェアを通るルートへのリクエストは 404 になる。
  return () => {
    disposed = true;
    for (const id of flows.keys()) cancel(id);
    for (const query of queries) query.abort();
  };
}

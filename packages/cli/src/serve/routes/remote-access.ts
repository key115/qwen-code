/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler } from 'express';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import { requestHasOperatorAuthority } from '../auth.js';
import { isLoopbackAddress, isLoopbackBind } from '../loopback-binds.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import {
  RemoteAccessError,
  type RemoteAccessService,
} from '../remote-access.js';

// 【補足】このファイルの役割: LAN 上の別端末からデーモンへ接続するための「リモートアクセス入口」を
// 管理する HTTP ルートを登録する。実処理は packages/cli/src/serve/remote-access.ts の RemoteAccessService。
//   GET  /remote-access               : 状態取得（管理権限が無ければ active だけを返す）
//   POST /remote-access/enable        : リモート用リスナーを開く（address / port / origins を指定可）
//   POST /remote-access/disable       : リスナーを閉じる
//   POST /remote-access/reveal        : 接続用トークンを含む状態を返す
//   POST /remote-access/reset-token   : トークンを再発行する
//   POST /remote-access/origins       : 許可するオリジン（Origin ヘッダー）一覧を更新する
// 登録元は packages/cli/src/serve/server.ts。

// 【補足】canManage: 管理操作を許可する条件（すべて満たす必要がある）:
//   1. デーモンのプライマリ待ち受けアドレスがループバックである（外部公開構成なら外部で設定済みとみなし管理不可）
//   2. プライマリリスナー経由（リモート用リスナーやペアリング用リスナー経由ではない）
//   3. 接続元ソケットのアドレスがループバック（同じマシンからの操作）
//   4. 運用者権限（operator authority）を持つ要求である（auth.ts の requestHasOperatorAuthority）
// つまり「このマシン上の正規のローカル設定画面」からしか操作できない。リモート端末から自分で
// トークンを読み出したり権限を広げたりできないようにするためのセキュリティ境界。
export function registerRemoteAccessRoutes(
  app: Application,
  deps: {
    service: RemoteAccessService;
    primaryHostname: string;
    trustedLoopbackMode: boolean;
    mutate: (options?: { strict?: boolean }) => RequestHandler;
    isDraining?: () => boolean;
  },
) {
  const externallyConfigured = !isLoopbackBind(deps.primaryHostname);
  const canManage = (req: Request) =>
    !externallyConfigured &&
    listenerIdentityOf(req).kind === 'primary' &&
    Boolean(
      req.socket.remoteAddress && isLoopbackAddress(req.socket.remoteAddress),
    ) &&
    requestHasOperatorAuthority(req, deps.trustedLoopbackMode);

  // This is process-global administration, never selected-workspace state.
  // これはプロセス全体の管理機能であり、選択中のワークスペースの状態では決してない。
  // 【補足】接続 URL・アドレス・許可オリジン等の管理状態を返すので、Cache-Control: no-store で
  // ブラウザ等にキャッシュさせない（トークン本体は status() には含まれず、reveal / reset-token のみが返す）。
  app.get('/remote-access', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!canManage(req)) {
      res.json({
        active: deps.service.status().active,
        canManage: false,
        externallyConfigured,
      });
      return;
    }
    res.json({
      ...deps.service.status(),
      canManage: true,
      externallyConfigured,
    });
  });

  // 【補足】5 つの操作ルートを for ループでまとめて登録する。`as const` により action の型が
  // 'enable' | 'disable' | ... のリテラルユニオンになり、下の三項演算子の分岐を型安全に書ける。
  // 各ルートの共通処理: strict な mutate ゲート → canManage で 403 → ドレイン中なら 503 →
  // ボディ検証（address は文字列、port は数値、origins は文字列配列）→ サービス呼び出し。
  for (const action of [
    'enable',
    'disable',
    'reveal',
    'reset-token',
    'origins',
  ] as const) {
    app.post(
      `/remote-access/${action}`,
      deps.mutate({ strict: true }),
      async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!canManage(req)) {
          res.status(403).json({
            code: 'local_operator_required',
            error:
              'Manage remote access from this daemon’s authorized local settings.',
          });
          return;
        }
        if (deps.isDraining?.()) {
          res.status(503).json({
            code: 'daemon_draining',
            error: 'The daemon is shutting down.',
          });
          return;
        }
        const body: unknown = req.body;
        const input =
          typeof body === 'object' && body !== null && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : {};
        try {
          if (
            (input['address'] !== undefined &&
              typeof input['address'] !== 'string') ||
            (input['port'] !== undefined &&
              typeof input['port'] !== 'number') ||
            (input['origins'] !== undefined &&
              (!Array.isArray(input['origins']) ||
                !input['origins'].every(
                  (entry: unknown) => typeof entry === 'string',
                )))
          ) {
            throw new RemoteAccessError(
              'invalid_options',
              'Invalid remote access options.',
            );
          }
          const options = input as {
            address?: string;
            port?: number;
            origins?: string[];
          };
          const status =
            action === 'enable'
              ? await deps.service.enable(options)
              : action === 'disable'
                ? await deps.service.disable()
                : action === 'reset-token'
                  ? await deps.service.resetToken()
                  : action === 'origins'
                    ? await deps.service.updateOrigins(options.origins ?? [])
                    : deps.service.reveal();
          res.json({ ...status, canManage: true, externallyConfigured });
        } catch (error) {
          // 【補足】RemoteAccessError（入力不正・状態の競合など想定内のエラー）は 409 とコードを返す。
          if (error instanceof RemoteAccessError) {
            res.status(409).json({ code: error.code, error: error.message });
            return;
          }
          // An unexpected failure (e.g. a cert file removed after boot) can
          // carry internal detail such as an absolute server path. Log it for
          // the operator and answer the client with a generic message instead
          // of echoing the raw error (R1-6).
          //
          // 日本語
          // 想定外の失敗（例: 起動後に証明書ファイルが削除された）は、サーバー上の絶対パスなどの内部情報を
          // 含み得る。運用者向けにはログへ記録し、クライアントには生のエラーをそのまま返さず汎用メッセージで
          // 応答する（R1-6）。
          writeStderrLineSafe(
            `qwen serve: remote access operation failed: ${
              error instanceof Error
                ? (error.stack ?? error.message)
                : String(error)
            }`,
          );
          res.status(500).json({
            code: 'remote_access_failed',
            error: 'Remote access operation failed.',
          });
        }
      },
    );
  }
}

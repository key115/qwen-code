/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの認証関連 HTTP ルート（`/workspace/auth/...`）を登録する。
//   - デバイスフロー（OAuth 2.0 Device Authorization Grant）の開始・状態取得・キャンセル
//   - 認証状態（status）とプロバイダーカタログ（providers）の取得
//   - API キー型プロバイダーのインストール（POST /workspace/auth/provider）
// 呼び出し元は packages/cli/src/serve/server.ts の `registerWorkspaceAuthRoutes(app, {...})`。
// デバイスフローの状態管理本体は ../auth/device-flow.ts の DeviceFlowRegistry、
// 入力検証は ../server/auth-provider-helpers.ts、プロバイダー定義は core の ALL_PROVIDERS にある。
// ルートは「プライマリ（起動時にバインドされた）ワークスペース」スコープで動作する。

import type { Application, RequestHandler } from 'express';
import {
  ALL_PROVIDERS,
  ProviderInstallError,
  resolveModelProtocol,
} from '@qwen-code/qwen-code-core';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  TooManyActiveDeviceFlowsError,
  UnsupportedDeviceFlowProviderError,
  UpstreamDeviceFlowError,
  type DeviceFlowProviderId,
  type DeviceFlowPublicView,
  type DeviceFlowRegistry,
} from '../auth/device-flow.js';
import { isServeDebugMode } from '../debug-mode.js';
import {
  buildAuthProviderCatalog,
  parseAuthProviderInstallRequest,
} from '../server/auth-provider-helpers.js';
import type { SendBridgeError } from '../server/error-response.js';
import { parseClientIdHeader, safeBody } from '../server/request-helpers.js';
import { sendGenerationClosedError } from '../workspace-route-runtime.js';
import type {
  ServeAuthProviderInstallRequest,
  ServeAuthProviderInstallResult,
  ServeModelProviderRuntimeSyncResult,
} from '../types.js';

// 【補足】server.ts から注入される依存。
// - mutate: 書き込み系ルート用の認可ゲート工場（strict では検証済み資格情報が必要）
// - deviceFlowRegistry: 進行中のデバイスフローを保持するレジストリ
// - getSupportedDeviceFlowProviders: 実行時のプロバイダーマップから対応プロバイダー ID を返す
// - sendBridgeError: 想定外エラーを共通形式で返す関数
// - boundWorkspace: デーモン起動時のプライマリワークスペースのパス
// - allowPrivateAuthBaseUrl: プライベート IP 等の baseUrl を許すか（SSRF 対策の緩和スイッチ）
// - installAuthProvider / syncModelProvidersRuntime: プロバイダー設定の永続化と、稼働中ランタイムへの反映。
//   任意（`?:`）なので未提供のデーモンでは 501 を返す
// - captureGenerationAssertion: 呼んだ時点のワークスペース「世代」を捕捉し、後で
//   「まだ同じ世代が開いているか」を検査する関数を返す（ランタイム差し替え中の書き込みを防ぐ）
interface RegisterWorkspaceAuthRoutesDeps {
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  deviceFlowRegistry: DeviceFlowRegistry;
  getSupportedDeviceFlowProviders: () => DeviceFlowProviderId[];
  sendBridgeError: SendBridgeError;
  boundWorkspace: string;
  allowPrivateAuthBaseUrl: boolean;
  installAuthProvider?: (
    req: ServeAuthProviderInstallRequest,
    assertGenerationOpen?: () => void,
  ) => Promise<ServeAuthProviderInstallResult>;
  syncModelProvidersRuntime?: () => Promise<ServeModelProviderRuntimeSyncResult>;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

/**
 * Returns true iff the GET / POST caller is the same client that
 * originally started the device flow. Both-undefined is treated as a
 * match (anonymous-start -> anonymous-reattach is the legitimate case).
 *
 * **Threat model:** this is BEST-EFFORT ATTRIBUTION, not authentication.
 * `X-Qwen-Client-Id` is a syntactic header, not bound to a server-
 * validated identity — the bearer token IS the auth boundary. This gate
 * prevents accidental cross-client reads in well-behaved multi-SDK setups.
 *
 * 日本語
 * GET / POST の呼び出し元が、最初にデバイスフローを開始したのと同じクライアントであるときに
 * 限り true を返す。両方とも undefined の場合も一致とみなす（匿名で開始し匿名で再接続する
 * のは正当なケース）。
 *
 * **脅威モデル:** これはベストエフォートの「帰属判定」であり、認証ではない。
 * `X-Qwen-Client-Id` は単なる構文上のヘッダーで、サーバーが検証した身元に紐づいていない。
 * 認証の境界はあくまでベアラートークンである。このゲートは、行儀の良い複数 SDK 構成で
 * 別クライアントの情報を誤って読んでしまうことを防ぐためのもの。
 *
 * 【補足】一方だけが undefined の場合は不一致（false）になる点に注意。
 */
function callerIsDeviceFlowInitiator(
  view: Pick<DeviceFlowPublicView, 'initiatorClientId'>,
  callerClientId: string | undefined,
): boolean {
  return (
    (view.initiatorClientId === undefined && callerClientId === undefined) ||
    (view.initiatorClientId !== undefined &&
      callerClientId !== undefined &&
      callerClientId === view.initiatorClientId)
  );
}

/**
 * Translate the registry's redacted `DeviceFlowPublicView` into the
 * wire shape for start responses. Splitting "start response" from
 * "state body" preserves the `attached` field without polluting GET.
 *
 * 日本語
 * レジストリが秘匿処理（redact）済みの `DeviceFlowPublicView` を、開始レスポンス用の
 * 通信形式（wire shape）に変換する。「開始レスポンス」と「状態ボディ」を分けることで、
 * GET を汚さずに `attached` フィールドを保てる。
 *
 * 【補足】userCode / verificationUri は、ユーザーがブラウザで入力・開くための認可用情報。
 * 開始者にだけ返す（【推測】別クライアントがそれを使って認可を進めてしまう事故を避けるため）。
 */
function toDeviceFlowStartResponseBody(
  view: DeviceFlowPublicView,
  attached: boolean,
  callerClientId?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    deviceFlowId: view.deviceFlowId,
    providerId: view.providerId,
    status: view.status,
    expiresAt: view.expiresAt ?? 0,
    intervalMs: view.intervalMs ?? 0,
    attached,
  };
  // Only the original starter sees the verification material.
  // （検証用の情報は最初の開始者にだけ見せる。）
  if (callerIsDeviceFlowInitiator(view, callerClientId)) {
    body['userCode'] = view.userCode ?? '';
    body['verificationUri'] = view.verificationUri ?? '';
    if (view.verificationUriComplete) {
      body['verificationUriComplete'] = view.verificationUriComplete;
    }
  }
  // Only echo `initiatorClientId` back when the caller matches.
  // （呼び出し元が一致するときだけ `initiatorClientId` を返す。）
  // 【補足】匿名同士の一致では initiatorClientId 自体が無いので返さない。
  if (
    view.initiatorClientId &&
    callerClientId !== undefined &&
    callerClientId === view.initiatorClientId
  ) {
    body['initiatorClientId'] = view.initiatorClientId;
  }
  return body;
}

// 【補足】GET /workspace/auth/device-flow/:id 用の状態ボディを組み立てる。状態・期限・ポーリング間隔
// などは誰にでも返し、検証用情報は開始者にだけ返す。値のあるフィールドだけを詰める。
function toDeviceFlowStateBody(
  view: DeviceFlowPublicView,
  callerClientId?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    deviceFlowId: view.deviceFlowId,
    providerId: view.providerId,
    status: view.status,
    createdAt: view.createdAt,
  };
  if (view.errorKind) body['errorKind'] = view.errorKind;
  if (view.hint) body['hint'] = view.hint;
  if (view.expiresAt !== undefined) body['expiresAt'] = view.expiresAt;
  if (view.intervalMs !== undefined) body['intervalMs'] = view.intervalMs;
  if (view.lastPolledAt !== undefined) body['lastPolledAt'] = view.lastPolledAt;
  // Only echo verification fields to the original starter.
  // （検証用フィールドは最初の開始者にだけ返す。）
  if (callerIsDeviceFlowInitiator(view, callerClientId)) {
    if (view.userCode) body['userCode'] = view.userCode;
    if (view.verificationUri) body['verificationUri'] = view.verificationUri;
    if (view.verificationUriComplete) {
      body['verificationUriComplete'] = view.verificationUriComplete;
    }
    if (view.initiatorClientId) {
      body['initiatorClientId'] = view.initiatorClientId;
    }
  }
  return body;
}

// 【補足】認証ルートの登録関数。server.ts から一度だけ呼ばれる。
export function registerWorkspaceAuthRoutes(
  app: Application,
  deps: RegisterWorkspaceAuthRoutesDeps,
): void {
  const {
    mutate,
    deviceFlowRegistry,
    getSupportedDeviceFlowProviders,
    sendBridgeError,
    boundWorkspace,
    allowPrivateAuthBaseUrl,
    installAuthProvider,
    syncModelProvidersRuntime,
    captureGenerationAssertion,
  } = deps;

  // 【補足】POST /workspace/auth/device-flow: デバイスフローを開始する。手順:
  //   1. providerId を検証（実行時に登録されている対応プロバイダーに含まれるか）
  //   2. `X-Qwen-Client-Id` ヘッダーを解析（不正なら parseClientIdHeader が 400 を返し null）
  //   3. レジストリに開始を依頼。同じプロバイダーで進行中のフローがあれば相乗り（attached）
  //   4. 既知のエラー型を 400 / 409 / 502 に対応付け、それ以外は sendBridgeError へ
  app.post(
    '/workspace/auth/device-flow',
    mutate({ strict: true }),
    async (req, res) => {
      const body = safeBody(req);
      const providerIdRaw = body['providerId'];
      if (typeof providerIdRaw !== 'string' || providerIdRaw.length === 0) {
        res.status(400).json({
          error: '`providerId` must be a non-empty string',
          code: 'invalid_request',
        });
        return;
      }
      // Validate against the runtime provider map (not the static
      // tuple) so injected providers are accepted.
      // （静的なタプル定数ではなく実行時のプロバイダーマップで検証する。これにより
      // 後から注入されたプロバイダーも受け付けられる。）
      const supportedProviders = getSupportedDeviceFlowProviders();
      if (!supportedProviders.includes(providerIdRaw as DeviceFlowProviderId)) {
        res.status(400).json({
          error: `Unsupported device-flow provider: ${providerIdRaw}`,
          code: 'unsupported_provider',
          supportedProviders,
        });
        return;
      }
      const providerId = providerIdRaw as DeviceFlowProviderId;
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      try {
        const { view, attached } = await deviceFlowRegistry.start({
          providerId,
          ...(clientId !== undefined ? { initiatorClientId: clientId } : {}),
        });
        // Idempotent take-over → 200 with `attached: true`. Fresh start →
        // 201 + `attached: false`. The registry is the source of truth on
        // which branch fired (it's the one that decided not to call
        // `provider.start()` again).
        // （冪等な引き継ぎ → 200 と `attached: true`。新規開始 → 201 と `attached: false`。
        // どちらの分岐になったかはレジストリが正（`provider.start()` を再度呼ばないと
        // 決めたのはレジストリ自身だから）。）
        res
          .status(attached ? 200 : 201)
          .json(toDeviceFlowStartResponseBody(view, attached, clientId));
      } catch (err) {
        if (err instanceof UnsupportedDeviceFlowProviderError) {
          res
            .status(400)
            .json({ error: err.message, code: 'unsupported_provider' });
          return;
        }
        if (err instanceof TooManyActiveDeviceFlowsError) {
          res
            .status(409)
            .json({ error: err.message, code: 'too_many_active_flows' });
          return;
        }
        if (err instanceof UpstreamDeviceFlowError) {
          // IdP-side failure (network / parse / non-2xx). 502 distinguishes
          // "the upstream we depend on misbehaved" from a daemon bug (5xx
          // generic) so SDK clients can branch on retry strategy.
          // （IdP（認証基盤）側の失敗（ネットワーク・パース・2xx 以外）。502 にすることで
          // 「依存先の上流がおかしい」ことを、デーモンのバグ（汎用 5xx）と区別でき、
          // SDK クライアントがリトライ戦略を分岐できる。）
          res.status(502).json({ error: err.message, code: 'upstream_error' });
          return;
        }
        sendBridgeError(res, err, {
          route: 'POST /workspace/auth/device-flow',
        });
      }
    },
  );

  // GET surfaces verification material; strict-gated + caller-identity
  // check so only the original initiator sees `userCode` etc.
  // （GET は検証用の情報を返し得るので、strict ゲートと呼び出し元の同一性チェックを
  // かけ、`userCode` などは最初の開始者にだけ見えるようにする。）
  // 【補足】クライアントはこのルートをポーリングして、ユーザーのブラウザ認可完了
  // （status の変化）を待つ。
  app.get(
    '/workspace/auth/device-flow/:id',
    mutate({ strict: true }),
    async (req, res) => {
      const id = req.params['id'];
      if (!id) {
        res.status(404).json({
          error: 'Device-flow id required',
          code: 'device_flow_not_found',
        });
        return;
      }
      const view = deviceFlowRegistry.get(id);
      if (!view) {
        res.status(404).json({
          error: `Device-flow ${id} not found`,
          code: 'device_flow_not_found',
        });
        return;
      }
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      // Debug-mode breadcrumb when verification fields are redacted
      // due to caller-clientId mismatch.
      // （呼び出し元の clientId 不一致で検証用フィールドを秘匿したとき、デバッグモードなら
      // 手がかりとなるログを残す。）
      if (!callerIsDeviceFlowInitiator(view, clientId) && isServeDebugMode()) {
        writeStderrLine(
          `qwen serve debug: GET /workspace/auth/device-flow/${id} redacted verification fields — caller-clientId mismatch (initiator=${view.initiatorClientId ?? 'anonymous'}, caller=${clientId ?? 'anonymous'})`,
        );
      }
      res.status(200).json(toDeviceFlowStateBody(view, clientId));
    },
  );

  // 【補足】DELETE /workspace/auth/device-flow/:id: フローをキャンセルする。
  // clientId はキャンセル可否の判定ではなく、イベント・監査ログでキャンセル者を記録するために
  // レジストリ（DeviceFlowRegistry.cancel）へ渡す。未知の ID なら 404。
  app.delete(
    '/workspace/auth/device-flow/:id',
    mutate({ strict: true }),
    (req, res) => {
      const id = req.params['id'];
      if (!id) {
        res.status(404).json({
          error: 'Device-flow id required',
          code: 'device_flow_not_found',
        });
        return;
      }
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      const result = deviceFlowRegistry.cancel(id, clientId);
      if (result === undefined) {
        res.status(404).json({
          error: `Device-flow ${id} not found`,
          code: 'device_flow_not_found',
        });
        return;
      }
      // Both freshly-cancelled and already-terminal are 204 (idempotent).
      // （今キャンセルした場合も既に終了状態だった場合も 204（冪等）。）
      res.status(204).end();
    },
  );

  // 【補足】GET /workspace/auth/status: 認証状態の概要。`v: 1` はレスポンス形式のバージョン。
  // providers は常に空配列で返している（【推測】互換性のために形だけ残しているフィールド）。
  // ゲート（mutate）を付けない読み取り専用ルートで、検証用情報は含めない。
  app.get('/workspace/auth/status', (_req, res) => {
    const pending = deviceFlowRegistry.listPending();
    res.status(200).json({
      v: 1,
      workspaceCwd: boundWorkspace,
      providers: [],
      pendingDeviceFlows: pending.map((view) => ({
        deviceFlowId: view.deviceFlowId,
        providerId: view.providerId,
        ...(view.expiresAt !== undefined ? { expiresAt: view.expiresAt } : {}),
      })),
      // Derive from runtime provider map (single source of truth).
      // （実行時のプロバイダーマップから導出する（唯一の情報源）。）
      supportedDeviceFlowProviders: getSupportedDeviceFlowProviders(),
    });
  });

  // 【補足】GET /workspace/auth/providers: 設定可能なモデルプロバイダーのカタログ
  // （../server/auth-provider-helpers.ts の buildAuthProviderCatalog が組み立てる）。
  app.get('/workspace/auth/providers', (_req, res) => {
    res.status(200).json(buildAuthProviderCatalog(boundWorkspace));
  });

  // 【補足】POST /workspace/auth/provider: API キー型プロバイダーを設定に書き込む。処理の流れ:
  //   1. 実装が無いデーモンでは 501
  //   2. ボディを parseAuthProviderInstallRequest で検証（baseUrl のプライベートアドレス制限を含む）
  //   3. providerId が既知か、protocol がそのプロバイダーで許可されたものか確認
  //   4. resolveModelProtocol で protocol と wireApi の組み合わせを検証
  //   5. プロバイダー固有の validateApiKey で API キー形式を検証
  //   6. 世代チェックを挟みながら永続化 → 稼働中ランタイムへ同期 → 応答
  app.post(
    '/workspace/auth/provider',
    mutate({ strict: true }),
    async (req, res) => {
      if (!installAuthProvider) {
        res.status(501).json({
          error: 'Auth provider installation is not implemented by this daemon',
          code: 'not_implemented',
        });
        return;
      }
      const parsed = parseAuthProviderInstallRequest(safeBody(req), {
        allowPrivateBaseUrl: allowPrivateAuthBaseUrl,
      });
      if (!parsed.ok) {
        res.status(400).json({
          error: parsed.error,
          code: parsed.code,
        });
        return;
      }
      const installRequest = parsed.value;
      const knownProvider = ALL_PROVIDERS.find(
        (provider) => provider.id === installRequest.providerId,
      );
      if (!knownProvider) {
        res.status(400).json({
          error: `Unsupported auth provider: ${installRequest.providerId}`,
          code: 'unsupported_provider',
        });
        return;
      }
      if (installRequest.protocol) {
        const allowedProtocols =
          knownProvider.protocolOptions && knownProvider.protocolOptions.length
            ? knownProvider.protocolOptions
            : [knownProvider.protocol];
        if (!allowedProtocols.includes(installRequest.protocol)) {
          res.status(400).json({
            error: `protocol must be one of: ${allowedProtocols.join(', ')}`,
            code: 'unsupported_protocol',
          });
          return;
        }
      }
      try {
        resolveModelProtocol(
          installRequest.protocol ?? knownProvider.protocol,
          {
            wireApi: installRequest.wireApi,
          },
        );
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'invalid_api',
        });
        return;
      }
      // `validateApiKey` is a function on ProviderConfig, so it never reaches
      // the wire — a client of this route cannot apply it and the daemon must.
      // Without this check a key the provider's own entry rejects gets
      // persisted silently, and the user only finds out at the first call.
      // Not identical to the CLI/ACP/VS Code copies: those resolve the
      // endpoint first and validate the resolved URL, while this route
      // validates the client-supplied `baseUrl` (`''` when omitted). Every
      // shipped validator keys on the prefix alone, so the two agree today.
      // Validate the same string the route forwards: the parser returns
      // `apiKey` raw, so the trim has to happen here rather than downstream.
      //
      // 日本語
      // `validateApiKey` は ProviderConfig 上の関数なので通信（wire）には乗らない。このルートの
      // クライアントはそれを適用できず、デーモンが適用するしかない。このチェックが無いと、
      // プロバイダー自身の定義が拒否するキーが黙って永続化され、ユーザーは最初の呼び出しで
      // 初めて気づくことになる。
      // CLI / ACP / VS Code 側の同等処理とは完全には一致しない。あちらはエンドポイントを先に
      // 解決して解決後の URL で検証するが、このルートはクライアントが渡した `baseUrl`
      // （省略時は `''`）で検証する。出荷済みのバリデーターはどれもプレフィックスだけを見るので、
      // 現時点では両者の結果は一致する。
      // ルートが転送するのと同じ文字列を検証すること。パーサーは `apiKey` を生のまま返すので、
      // trim は下流ではなくここで行う必要がある。
      const apiKey = installRequest.apiKey.trim();
      if (knownProvider.validateApiKey) {
        const apiKeyError = knownProvider.validateApiKey(
          apiKey,
          installRequest.baseUrl ?? '',
        );
        if (apiKeyError) {
          res.status(400).json({
            error: apiKeyError,
            code: 'invalid_api_key',
          });
          return;
        }
      }
      // 【補足】世代アサーション: 開始時に現在の世代を捕捉し、永続化の前後・同期後に
      // `assertGenerationOpen?.()` で「ワークスペースランタイムが閉じられて（差し替えられて）いないか」を
      // 検査する。閉じていれば例外が投げられ、catch 側で sendBridgeError に渡る。
      // installAuthProvider にも渡すことで、永続化処理の内部でも同じ検査ができる。
      // ランタイム同期の失敗は、世代クローズなら利用不可エラーで返し、それ以外は
      // 永続化自体は成功しているので `runtimeSync: { status: 'failed' }` として 200 で返す。
      try {
        const assertGenerationOpen = captureGenerationAssertion?.();
        assertGenerationOpen?.();
        const request = { ...installRequest, apiKey };
        const result = assertGenerationOpen
          ? await installAuthProvider(request, assertGenerationOpen)
          : await installAuthProvider(request);
        assertGenerationOpen?.();
        let runtimeSync: ServeModelProviderRuntimeSyncResult | undefined;
        if (syncModelProvidersRuntime) {
          try {
            runtimeSync = await syncModelProvidersRuntime();
          } catch (syncError) {
            if (sendGenerationClosedError(res, syncError)) return;
            writeStderrLine(
              'qwen serve: POST /workspace/auth/provider runtime sync failed after persistence',
            );
            runtimeSync = { status: 'failed' };
          }
        }
        assertGenerationOpen?.();
        res.status(200).json({
          ...result,
          ...(runtimeSync ? { runtimeSync } : {}),
        });
      } catch (err) {
        // 【補足】modelPurpose ステップの失敗（モデル用途の設定衝突）はクライアント起因なので 400。
        if (
          err instanceof ProviderInstallError &&
          err.step === 'modelPurpose'
        ) {
          res
            .status(400)
            .json({ error: err.message, code: 'model_purpose_conflict' });
          return;
        }
        sendBridgeError(res, err, {
          route: 'POST /workspace/auth/provider',
          providerId: installRequest.providerId,
        });
      }
    },
  );
}

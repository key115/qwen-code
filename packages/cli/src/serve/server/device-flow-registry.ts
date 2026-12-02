/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { WorkspaceEventPublisher } from '../acp-session-bridge.js';
import {
  DeviceFlowRegistry,
  setDeviceFlowRegistry,
  type DeviceFlowEventSink,
  type DeviceFlowProvider,
  type DeviceFlowProviderId,
} from '../auth/device-flow.js';
import { QwenOAuthDeviceFlowProvider } from '../auth/qwen-device-flow-provider.js';

// 【補足】このファイルの役割: OAuth の「デバイスフロー（Device Authorization Grant）」を管理する
// DeviceFlowRegistry（../auth/device-flow.ts）を、qwen serve デーモン用に組み立てて配線する。
//   - 利用可能なプロバイダー（既定で qwen-oauth）を登録
//   - フローの状態変化イベントを各ワークスペースのブリッジへ配信（ACP クライアント/SSE へ届く）
//   - 監査ログ（audit）を stderr に 1 行の構造化テキストで出す
// 呼び出し元: packages/cli/src/serve/server.ts の setupDeviceFlowRegistry({...})。
// デバイスフロー: CLI 等の入力制約のある端末で、ユーザーがブラウザでコードを入力して認可する方式。

// 【補足】依存関係をまとめた引数オブジェクト（DI 的な受け渡し）。registry/providers は
// テストで差し替えるための任意項目【推測】。
interface SetupDeviceFlowRegistryDeps {
  app: Application;
  bridge: WorkspaceEventPublisher;
  registry?: DeviceFlowRegistry;
  providers?: DeviceFlowProvider[];
  resolveEventBridges?: () => WorkspaceEventPublisher[];
}

// 【補足】組み立て結果。getSupportedDeviceFlowProviders は登録済みプロバイダー ID の一覧を返す
// （認証関連 API でクライアントに対応プロバイダーを知らせる用途【推測】）。
export interface ServeDeviceFlowRuntime {
  deviceFlowRegistry: DeviceFlowRegistry;
  getSupportedDeviceFlowProviders: () => DeviceFlowProviderId[];
}

export function createDeviceFlowRegistry(deps: {
  bridge: WorkspaceEventPublisher;
  registry?: DeviceFlowRegistry;
  providers?: DeviceFlowProvider[];
  /**
   * Phase 4: the set of bridges each device-flow event should fan out to
   * (primary + trusted secondary runtimes), resolved lazily on every publish.
   * Defaults to the single `bridge` when omitted, preserving prior behavior.
   *
   * 日本語
   * フェーズ 4: 各デバイスフローイベントを配信（ファンアウト）する先のブリッジ集合
   * （プライマリ＋信頼済みセカンダリランタイム）。publish のたびに遅延評価で解決する。
   * 省略時は単一の `bridge` を使い、従来の挙動を保つ。
   */
  resolveEventBridges?: () => WorkspaceEventPublisher[];
}): ServeDeviceFlowRuntime {
  // 【補足】プロバイダー ID → 実装のマップ。引数で渡されたものを優先し、qwen-oauth が
  // 含まれていなければ既定の QwenOAuthDeviceFlowProvider を補う。
  const deviceFlowProviderMap = new Map<
    DeviceFlowProviderId,
    DeviceFlowProvider
  >();
  for (const provider of deps.providers ?? []) {
    deviceFlowProviderMap.set(provider.providerId, provider);
  }
  if (!deviceFlowProviderMap.has('qwen-oauth')) {
    deviceFlowProviderMap.set('qwen-oauth', new QwenOAuthDeviceFlowProvider());
  }

  const deviceFlowEventSink: DeviceFlowEventSink = {
    publish(emission, originatorClientId) {
      // Phase 4: fan out to every trusted runtime's bridge (primary + trusted
      // secondaries) so a workspace-qualified ACP client sees its own flow's
      // events. The registry stays a daemon singleton; only delivery is
      // multiplexed. Best-effort per the DeviceFlowEventSink contract: one
      // bridge failing must not block the others or the registry state machine.
      //
      // 日本語
      // フェーズ 4: 信頼済みの全ランタイムのブリッジ（プライマリ＋信頼済みセカンダリ）へ配信し、
      // ワークスペース修飾付きの ACP クライアントが自分のフローのイベントを受け取れるようにする。
      // レジストリ自体はデーモン全体で 1 つ（シングルトン）のままで、配信だけを多重化する。
      // DeviceFlowEventSink の契約に従いベストエフォート: 1 つのブリッジの失敗が他のブリッジや
      // レジストリの状態機械を止めてはならない（そのため try/catch で個別に握りつぶしてログだけ出す）。
      // 【補足】イベント型は `auth_device_flow_<種別>`。originatorClientId は条件付きスプレッド
      // （`...(cond ? {k} : {})`）で、値があるときだけプロパティを付ける TypeScript/JS の定番表現。
      const bridges = deps.resolveEventBridges
        ? deps.resolveEventBridges()
        : [deps.bridge];
      for (const bridge of bridges) {
        try {
          bridge.publishWorkspaceEvent({
            type: `auth_device_flow_${emission.type}`,
            data: emission.data,
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          writeStderrLine(
            `[serve] auth.device-flow: event delivery failed error=${JSON.stringify(message)}`,
          );
        }
      }
    },
  };
  const deviceFlowRegistry =
    deps.registry ??
    new DeviceFlowRegistry({
      events: deviceFlowEventSink,
      audit: {
        record(line) {
          // Structured stderr breadcrumb; deviceFlowId truncated to first
          // 8 chars so log skimmers can follow a flow without retaining
          // full uuids.
          // 構造化された stderr の痕跡ログ。deviceFlowId は先頭 8 文字に切り詰め、
          // ログを流し読みする人がフローを追えるようにしつつ、完全な UUID は残さない。
          const id = line.deviceFlowId.slice(0, 8);
          const parts = [
            `[serve] auth.device-flow:`,
            `provider=${line.providerId}`,
            `deviceFlowId=${id}...`,
            line.clientId ? `clientId=${line.clientId}` : 'clientId=-',
            `status=${line.status}`,
          ];
          if (line.errorKind) parts.push(`errorKind=${line.errorKind}`);
          if (line.expiresInMs !== undefined) {
            parts.push(`expiresInMs=${Math.max(0, line.expiresInMs)}`);
          }
          // Include `line.hint` for operator-only breadcrumbs that aren't
          // surfaced over SSE. Bound at 1 KiB.
          // SSE では公開しない、運用者向けの痕跡として `line.hint` を含める。上限 1 KiB。
          if (line.hint) {
            const STDERR_HINT_MAX = 1_024;
            const hint =
              line.hint.length > STDERR_HINT_MAX
                ? `${line.hint.slice(0, STDERR_HINT_MAX)}…[+${line.hint.length - STDERR_HINT_MAX} bytes truncated]`
                : line.hint;
            // Quote the hint so multi-word values stay parseable.
            // 複数語の値でもパース可能なよう、hint を JSON 文字列として引用符で囲む。
            parts.push(`hint=${JSON.stringify(hint)}`);
          }
          writeStderrLine(parts.join(' '));
        },
      },
      // 【補足】レジストリがフロー開始時にプロバイダー実装を引くための関数。
      resolveProvider: (providerId) => deviceFlowProviderMap.get(providerId),
    });

  return {
    deviceFlowRegistry,
    getSupportedDeviceFlowProviders: () =>
      Array.from(deviceFlowProviderMap.keys()),
  };
}

/**
 * Set up the daemon-global device-flow registry: builds the registry via
 * {@link createDeviceFlowRegistry} and exposes it on `app.locals` for the REST
 * auth routes. Secondary ACP mounts share this single registry (OAuth
 * credentials are process-global); auth-flow events fan out best-effort to every
 * trusted runtime's bridge via `resolveEventBridges`.
 *
 * 日本語
 * デーモン全体で共有するデバイスフローレジストリをセットアップする:
 * {@link createDeviceFlowRegistry} でレジストリを組み立て、REST の認証ルートから使えるよう
 * `app.locals` に公開する。セカンダリの ACP マウントもこの単一レジストリを共有する
 * （OAuth 認証情報はプロセス全体で共通のため）。認証フローのイベントは `resolveEventBridges`
 * 経由で、信頼済みの全ランタイムのブリッジへベストエフォートで配信される。
 * 【補足】app.locals は Express がアプリ単位で持つ共有オブジェクト。ルート側は
 * ../auth/device-flow.ts の getDeviceFlowRegistry(app) で取り出す。
 */
export function setupDeviceFlowRegistry(
  deps: SetupDeviceFlowRegistryDeps,
): ServeDeviceFlowRuntime {
  const runtime = createDeviceFlowRegistry({
    bridge: deps.bridge,
    registry: deps.registry,
    providers: deps.providers,
    resolveEventBridges: deps.resolveEventBridges,
  });
  setDeviceFlowRegistry(deps.app, runtime.deviceFlowRegistry);
  return runtime;
}

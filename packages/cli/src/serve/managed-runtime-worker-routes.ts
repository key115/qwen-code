/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカー（managed-runtime-attestation-worker.ts）が
// HTTP で公開してよいルート一覧（ルート面 / route surface）を、boot の版数や有効な機能フラグから
// 一か所で導出する。結果は managed-runtime-attestation-worker.ts で
// ownedManagedRuntimeRouteGate() に渡され、HTTP サーバー最外層のゲートとして使われる。
// 各ルート定数は個々の機能モジュール（managed-extension-runtime.ts、managed-csi-worker.ts、
// managed-shell-publisher.ts 等）で定義されており、ここでは組み合わせるだけである。
// 検証は managed-runtime-worker-routes.test.ts。

import { MANAGED_TOOL_RESULT_ROUTES } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { OWNED_MANAGED_RUNTIME_ROUTES } from './managed-runtime-attestation-contract.js';
import { MANAGED_CONTEXT_WORKER_ROUTES } from './managed-context-worker.js';
import { MANAGED_RUNTIME_PROVIDER_ROUTE } from './managed-runtime-provider-protocol.js';
import { MANAGED_RUNTIME_TOOL_V4_ROUTES } from './managed-runtime-tool-v4-routes.js';
import {
  MANAGED_EXTENSION_RETIRE_ROUTE,
  MANAGED_EXTENSION_RUNTIME_ROUTE,
  MANAGED_EXTENSION_UPLOAD_ROUTE,
} from './managed-extension-runtime.js';
import { MANAGED_EXTENSION_COMMAND_ROUTE } from './managed-extension-command-runtime.js';
import {
  MANAGED_CSI_ATTEST_ROUTE,
  MANAGED_CSI_DRAIN_ROUTE,
  MANAGED_CSI_ACK_ROUTE,
} from './managed-csi-worker.js';
import {
  MANAGED_OBSERVATION_PULL_ROUTE,
  MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
  MANAGED_SHELL_PUBLISHER_ROUTE,
} from './managed-shell-publisher.js';
import { PUBLICATION_INSTALL_ROUTE } from './remote-shell-result-publication.js';
import { EXTERNAL_PUBLICATION_ROUTES } from './managed-external-publication.js';
import {
  isMeasuredWorkspaceCapability,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  resolveManagedShellPublisherMode,
} from './managed-workspace-activation.js';
import { MANAGED_TERMINAL_WORKER_ROUTE } from './managed-terminal-routes.js';

// 【補足】ルート計画の入力。各フィールドは managed-runtime-attestation-worker.ts で boot 情報や
// 起動済みの機能（CSI マウント、SSH ランタイム、パブリッシャー等）の有無から組み立てられる。
// bootVersion は `1 | 2` という数値リテラルのユニオン型で、1 と 2 以外の値は型エラーになる。
export interface ManagedRuntimeWorkerRouteInput {
  readonly bootVersion: 1 | 2;
  readonly capabilityDigest: string;
  readonly managedExtensions: boolean;
  readonly csi: boolean;
  readonly sshRoute?: { readonly method: string; readonly path: string };
  readonly capturePublisher: boolean;
  readonly remotePublishers: boolean;
  readonly publication: boolean;
}

// 【補足】ルート計画の出力。routes はゲートが通すメソッド＋パスの一覧。toolV4 / toolResult /
// publicationInstall は、対応するルートを実際にマウントするかを呼び出し側が判断するためのフラグ。
export interface ManagedRuntimeWorkerRoutePlan {
  readonly routes: ReadonlyArray<{
    readonly method: string;
    readonly path: string;
  }>;
  readonly toolV4: boolean;
  readonly toolResult: boolean;
  readonly publicationInstall: boolean;
}

/**
 * The single derivation of the Managed Runtime worker's route surface. The
 * outer gate admits exactly `routes`; the context worker's mounts consume the
 * same publisher-mode derivation, so a route cannot be mounted without being
 * gated. See docs/design/2026-11-10-managed-runtime-route-single-source.md.
 *
 * 日本語
 * Managed Runtime ワーカーのルート面を導出する唯一の箇所。外側のゲートは `routes` に含まれるものだけを
 * 通す。コンテキストワーカーのマウント処理も同じパブリッシャーモードの導出結果を使うため、ゲートを
 * 通さずにルートがマウントされることはない。
 * docs/design/2026-11-10-managed-runtime-route-single-source.md を参照。
 *
 * 【補足】処理の流れ:
 * 1. 端末ケイパビリティのダイジェストなら端末ルートを追加する。
 * 2. bootVersion が 1（旧形式）なら、固定ルート＋プロバイダールート（＋端末ルート）のみを返す。
 * 3. bootVersion が 2 なら、resolveManagedShellPublisherMode()（managed-workspace-activation.ts）で
 *    パブリッシャーモードを求め、計測済みワークスペースのケイパビリティなら tool v4 ルート、
 *    拡張・CSI・ツール結果・外部公開・SSH・リモートパブリッシャー・公開インストールの各ルートを
 *    フラグに応じて追加する。
 * スプレッド構文 `...(cond ? [...] : [])` は「条件が真のときだけ配列要素を足す」TypeScript/JS の定番記法。
 */
export function resolveManagedRuntimeWorkerRoutePlan(
  input: ManagedRuntimeWorkerRouteInput,
): ManagedRuntimeWorkerRoutePlan {
  const terminalControlRoutes =
    input.capabilityDigest === MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST
      ? [MANAGED_TERMINAL_WORKER_ROUTE]
      : [];
  if (input.bootVersion === 1) {
    return {
      routes: [
        ...OWNED_MANAGED_RUNTIME_ROUTES,
        MANAGED_RUNTIME_PROVIDER_ROUTE,
        ...terminalControlRoutes,
      ],
      toolV4: false,
      toolResult: false,
      publicationInstall: false,
    };
  }
  const mode = resolveManagedShellPublisherMode({
    capabilityDigest: input.capabilityDigest,
    managedExtensions: input.managedExtensions,
    capturePublisher: input.capturePublisher || input.publication,
    remotePublishers: input.remotePublishers,
  });
  const toolV4 = isMeasuredWorkspaceCapability(input.capabilityDigest);
  return {
    routes: [
      ...MANAGED_CONTEXT_WORKER_ROUTES,
      ...terminalControlRoutes,
      ...(toolV4 ? MANAGED_RUNTIME_TOOL_V4_ROUTES : []),
      ...(input.managedExtensions
        ? [
            MANAGED_EXTENSION_RUNTIME_ROUTE,
            MANAGED_EXTENSION_UPLOAD_ROUTE,
            MANAGED_EXTENSION_RETIRE_ROUTE,
            MANAGED_EXTENSION_COMMAND_ROUTE,
          ]
        : []),
      ...(input.csi
        ? [
            MANAGED_CSI_ATTEST_ROUTE,
            MANAGED_CSI_DRAIN_ROUTE,
            MANAGED_CSI_ACK_ROUTE,
          ]
        : []),
      ...(mode.publisher ? MANAGED_TOOL_RESULT_ROUTES : []),
      // The main listener serves the same publication channels as the
      // dedicated publication listener (#15685's shared-channel contract);
      // the gate must admit what the mount registers.
      // メインのリスナーは専用の公開リスナーと同じ公開チャネルを提供する（#15685 の共有チャネル契約）。
      // マウントが登録するものはゲートも通さなければならない。
      ...(input.publication ? EXTERNAL_PUBLICATION_ROUTES : []),
      ...(input.sshRoute ? [input.sshRoute] : []),
      ...(input.remotePublishers
        ? [
            MANAGED_SHELL_PUBLISHER_ROUTE,
            MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
            MANAGED_OBSERVATION_PULL_ROUTE,
          ]
        : []),
      ...(mode.installRoute ? [PUBLICATION_INSTALL_ROUTE] : []),
    ],
    toolV4,
    toolResult: mode.publisher,
    publicationInstall: mode.installRoute,
  };
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドランタイムのワーカーにおける「ワークスペースのアクティベーション」。
// - ケイパビリティダイジェスト（capability digest: ワーカーに許された機能集合を表すハッシュ）と
//   実行プロファイル名の定数群を定義する。Java 制御プレーン側も同じ値を固定（pin）している。
// - resolveManagedShellPublisherMode(): Shell パブリッシャーの構成を一元的に決める。
// - WorkspaceActivations: セッション単位で activate/release を受け付ける内部ルートを提供する。
// 主な利用元: packages/cli/src/serve/managed-context-worker.ts、managed-runtime-worker-routes.ts。
import { createHash } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
} from './managed-runtime-attestation-contract.js';
import type {
  ManagedContextBoot,
  ManagedContextInstallations,
} from './managed-context-envelope.js';
import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';

// 【補足】以下の sha256 定数は、正規化されたケイパビリティ文字列などから計算された固定値。
// *_CAPABILITY_DIGEST は起動時に渡される boot.capabilityDigest と照合し、このワーカーがどの機能群で動くかを判別する。
// WORKSPACE_CONTEXT_CONFIG_REF はアクティベーション時にバインディングの contextConfigRef と照合される。
export const WORKSPACE_EXECUTION_PROFILE = 'managed-workspace-execution/1';
export const WORKSPACE_CONTEXT_CONFIG_REF =
  'sha256:5fa15183dcfe582ce54c28bf25aff62801d19038a9ec649e9bfc67b06f2a389f';
export const WORKSPACE_CAPABILITY_DIGEST =
  'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91';
export const MEASURED_WORKSPACE_CAPABILITY_DIGEST =
  'sha256:b2ab403f278282eb8f2ca06c926be96bd3d85877714f64dc926eab535f544580';
// The measured Workspace profile plus the user-terminal surface. Derived from
// the canonical capability string exactly as the extension profiles are; the
// Java control plane pins the same hex in WorkspaceExecutionProfile.
// 計測済み（measured）ワークスペースのプロファイルに、ユーザー端末（web-terminal）機能を加えたもの。
// 拡張プロファイルと同じく正規のケイパビリティ文字列から導出しており、
// Java 制御プレーンも WorkspaceExecutionProfile に同じ 16 進値を固定している。
export const MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST = `sha256:${createHash('sha256').update('managed-workspace-execution/2;web-terminal/1').digest('hex')}`;
export const MEASURED_WORKSPACE_EXECUTION_PROFILE =
  'managed-workspace-execution/2';
// Registered external storage plus foreground Shell (#15512 slice C). Its own
// capability, derived from the canonical string exactly as the terminal digest
// above; the Java control plane pins the same hex in WorkspaceExecutionProfile.
// 登録済み外部ストレージとフォアグラウンド Shell（#15512 slice C）。独自のケイパビリティで、
// 上の端末用ダイジェストと同じく正規文字列から導出する。Java 制御プレーンも
// WorkspaceExecutionProfile に同じ 16 進値を固定している。
export const EXTERNAL_SHELL_CAPABILITY_DIGEST = `sha256:${createHash('sha256').update('managed-workspace-execution/1;external-shell/1').digest('hex')}`;

// 【補足】ワークスペースのツール実行（Shell/ファイル操作など）が許されるケイパビリティかどうか。
export function isWorkspaceToolCapability(digest: string): boolean {
  return (
    digest === WORKSPACE_CAPABILITY_DIGEST ||
    digest === EXTERNAL_SHELL_CAPABILITY_DIGEST ||
    isMeasuredWorkspaceCapability(digest)
  );
}

/** The measured result-protocol profiles, with or without the terminal. （計測済み結果プロトコルのプロファイル。端末機能の有無は問わない） */
export function isMeasuredWorkspaceCapability(digest: string): boolean {
  return (
    digest === MEASURED_WORKSPACE_CAPABILITY_DIGEST ||
    digest === MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST
  );
}
// 【補足】常駐（resident）ワークスペース: 1 つのワーカーに 1 セッションだけが常駐するファイル用プロファイル。
export const RESIDENT_WORKSPACE_PROFILE = 'resident-workspace-files/1';
export const RESIDENT_WORKSPACE_CAPABILITY_DIGEST =
  'sha256:2cbf6f3825230848a65a546ec70714fbb2a53d1862a6caba73ae4cebf307b4ad';

// 【補足】resolveManagedShellPublisherMode() の入力。managedExtensions は拡張機能プロファイルの有効化、
// remotePublishers は ManagedShellPublisherRegistry を外部から渡されたかどうか。
export interface ManagedShellPublisherModeInput {
  readonly capabilityDigest: string;
  readonly managedExtensions: boolean;
  /** The effective capture flag: the worker passes publication ?? capturePublisher. （実効的なキャプチャフラグ。ワーカーは publication ?? capturePublisher を渡す） */
  readonly capturePublisher: boolean;
  readonly remotePublishers: boolean;
}

// 【補足】導出結果。resident: 常駐プロファイルか / requiresActivation: アクティベーション必須か /
// remotePublisher: 外部（ホスト側）パブリッシャーを使うか / publisher: いずれかのパブリッシャーがあるか /
// installRoute: publisher 登録ルート（managed-shell-publisher.ts）を Express に設置するか。
export interface ManagedShellPublisherMode {
  readonly resident: boolean;
  readonly requiresActivation: boolean;
  readonly remotePublisher: boolean;
  readonly publisher: boolean;
  readonly installRoute: boolean;
}

/**
 * The one derivation of the Shell publisher surface, shared by the worker's
 * route plan and the context worker's mounts so the gate and Express cannot
 * drift apart.
 *
 * 日本語
 * Shell パブリッシャー構成の唯一の導出関数。ワーカーのルート計画とコンテキストワーカーのマウントの
 * 両方で共有し、ゲート判定と Express のルート設置が食い違わないようにする。
 * 【補足】ローカルキャプチャ（capturePublisher）が無く、アクティベーション必須かつ常駐でない場合に
 * 限りリモートパブリッシャーを使い、その登録ルートを設置する。
 */
export function resolveManagedShellPublisherMode(
  input: ManagedShellPublisherModeInput,
): ManagedShellPublisherMode {
  const resident =
    input.capabilityDigest === RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  const requiresActivation =
    isWorkspaceToolCapability(input.capabilityDigest) ||
    resident ||
    input.managedExtensions;
  const remotePublisher =
    !input.capturePublisher && requiresActivation && !resident;
  return {
    resident,
    requiresActivation,
    remotePublisher,
    publisher:
      input.capturePublisher || input.remotePublishers || remotePublisher,
    installRoute: remotePublisher,
  };
}

// 【補足】アクティベーションルートの定義（`as const` で読み取り専用リテラル型）。
export const WORKSPACE_ACTIVATION_ROUTE = Object.freeze({
  key: 'activation',
  method: 'POST',
  path: '/internal/managed-runtime/v3/activation',
  protocolVersion: 1,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 16 * 1024,
  cacheControl: 'no-store',
} as const);

// 【補足】要求本文に必要なキーをソート済みで連結した文字列。キー集合の完全一致検査に使う。
const KEYS = [
  'contextConfigRef',
  'contextDigest',
  'operation',
  'profile',
  'protocolVersion',
  'sessionId',
].join(',');

// 【補足】セッションごとのアクティブ状態を保持し、activate/release 要求を処理する。
// sessions の値: true=アクティブ、false=release 済み（以後の activate は拒否）、未登録=未使用。
// 生成元: managed-context-worker.ts（`new WorkspaceActivations()`）。isActive() は managed-context-worker.ts でツール実行・パブリッシャー登録などの可否判定に使われる。
export class WorkspaceActivations {
  private readonly sessions = new Map<string, boolean>();

  isActive(sessionId: string): boolean {
    return this.sessions.get(sessionId) === true;
  }

  register(
    app: Application,
    boot: ManagedContextBoot,
    installations: ManagedContextInstallations,
    executor: ManagedToolExecutor,
  ): void {
    // 【補足】検証の段階:
    // 1. 本文のキー集合が KEYS と一致しなければ 400。
    // 2. protocolVersion/operation、ケイパビリティに応じたプロファイル名、インストール済みバインディングの
    //    存在、contextConfigRef と contextDigest（computeManagedContextDigest で再計算）の一致を確認し、
    //    どれか不一致なら 409。常駐プロファイルでは isolationClass が 'workspace' であることも要求する。
    // 3. activate はアドミッション（受付）が閉じている、解放済み、常駐で他セッションがアクティブ、のとき 409。
    // 4. release で実行中のセッションがあれば、バックグラウンド Shell を先に停止し、なお残れば 409。
    // 5. 状態を記録し、要求内容にランタイム識別子（instanceId/incarnation/epoch）を付けて返す。
    app.post(
      WORKSPACE_ACTIVATION_ROUTE.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(boot),
      managedRuntimeJsonBody(WORKSPACE_ACTIVATION_ROUTE.requestBodyLimitBytes),
      async (req: Request, res: Response) => {
        const body: unknown = req.body;
        if (
          body === null ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).sort().join(',') !== KEYS
        ) {
          res.status(400).json({ code: 'managed_activation_invalid' });
          return;
        }
        const request = body as Record<string, unknown>;
        const binding =
          typeof request['sessionId'] === 'string'
            ? installations.installed(request['sessionId'])
            : undefined;
        if (
          request['protocolVersion'] !== 1 ||
          (request['operation'] !== 'activate' &&
            request['operation'] !== 'release') ||
          (boot.capabilityDigest === RESIDENT_WORKSPACE_CAPABILITY_DIGEST
            ? boot.isolationClass !== 'workspace' ||
              request['profile'] !== RESIDENT_WORKSPACE_PROFILE
            : ![
                WORKSPACE_CAPABILITY_DIGEST,
                EXTERNAL_SHELL_CAPABILITY_DIGEST,
                MEASURED_WORKSPACE_CAPABILITY_DIGEST,
                MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
                ...(boot.managedExtensions
                  ? [
                      MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
                      MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
                    ]
                  : []),
              ].includes(boot.capabilityDigest) ||
              request['profile'] !==
                (isMeasuredWorkspaceCapability(boot.capabilityDigest)
                  ? MEASURED_WORKSPACE_EXECUTION_PROFILE
                  : WORKSPACE_EXECUTION_PROFILE)) ||
          binding === undefined ||
          binding.contextConfigRef !== WORKSPACE_CONTEXT_CONFIG_REF ||
          request['contextConfigRef'] !== binding.contextConfigRef ||
          request['contextDigest'] !== computeManagedContextDigest(binding)
        ) {
          res.status(409).json({ code: 'managed_activation_conflict' });
          return;
        }
        const sessionId = request['sessionId'] as string;
        const active = request['operation'] === 'activate';
        // Admission stays open for a deactivation bearing background work:
        // its ordered drain below runs first and rechecks before refusing.
        // バックグラウンド処理を抱えた非アクティブ化（release）ではアドミッションを開いたままにする。
        // 下の順序立てた排出（drain）が先に走り、拒否する前に再確認する。
        if (
          active &&
          (!executor.isAdmissionOpen ||
            this.sessions.get(sessionId) === false ||
            (boot.capabilityDigest === RESIDENT_WORKSPACE_CAPABILITY_DIGEST &&
              [...this.sessions].some(
                ([id, admitted]) => id !== sessionId && admitted,
              )))
        ) {
          res.status(409).json({ code: 'managed_activation_conflict' });
          return;
        }
        if (!active && executor.hasActiveSession(sessionId)) {
          // Ordered close: drain this Session's background Shells first;
          // only what still cannot be proven keeps the refusal.
          // 順序立てたクローズ: まずこのセッションのバックグラウンド Shell を排出する。
          // それでも停止を証明できないものが残る場合のみ拒否を維持する。
          await executor.stopBackgroundSession(sessionId);
          if (executor.hasActiveSession(sessionId)) {
            res.status(409).json({ code: 'managed_activation_conflict' });
            return;
          }
        }
        this.sessions.set(sessionId, active);
        res.json({
          ...request,
          runtimeInstanceId: boot.runtimeInstanceId,
          runtimeIncarnation: boot.runtimeIncarnation,
          epoch: boot.epoch,
          active,
        });
      },
      handleManagedRuntimeJsonError,
    );
  }
}

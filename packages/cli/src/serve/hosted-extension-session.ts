/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  publishManagedExtensionContributions,
  readManagedExtensionContributions,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-contributions.js';
import {
  isManagedExtensionConfig,
  managedConfigBinding,
  managedExtensionCompensationOperationId,
  parseManagedConfigInstallRecord,
  type ManagedConfigInstallContent,
  type ManagedConfigInstallRecord,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-config-install.js';
import {
  parseManagedExtensionApplyCommand,
  parseManagedExtensionEffectiveBundle,
  type ManagedExtensionEffectiveBundle,
  type ManagedExtensionMcpSelection,
  type ManagedExtensionPrepareResult,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import { managedSessionInlineResourceBytes } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ManagedPackageContributions } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import type { ManagedHookCatalogPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';
import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import {
  selectedMcpServers,
  type HostedMcpCommand,
} from './hosted-mcp-settings.js';
import { HostedMcpConflictError } from './hosted-mcp-session.js';

// 【補足】このファイルの役割: Managed Session に対する「拡張機能パッケージの選択」と
// 「独立 MCP サーバー設定の変更」を、2 フェーズコミット風の状態機械として実行する
// HostedExtensionSession を提供する。すべての状態は config_install ドメインレコードの
// チェーン（各レコードが previousRecordRef で前のレコードを指す連結リスト）として永続化される。
// 状態遷移（phase）: preparing → prepared → committed → active
//   失敗時: apply モードの準備失敗は failed、有効化中の失敗は recovery_required
//   recovery_required からは recoverPrevious（直前の構成に戻す補償操作）で復旧できる。
// - 生成元: packages/cli/src/serve/hosted-harness-session/configuration-routes.ts
//   （拡張機能/MCP 管理の HTTP ルートから submit / recoverPrevious / submitMcp / mcpSnapshot を呼ぶ）
// - 初期選択: packages/cli/src/serve/hosted-harness-session/session-open.ts の bootstrap()
// ランタイム側の操作（prepare/activate/status/reconcile）は HostedWorkspaceBroker 経由で
// managed-runtime ワーカーへ送られる。

// 【補足】拡張機能 ID と、そのパッケージが提供する寄与（コマンド・スキル・エージェント等）の組。
export interface HostedExtensionPackage {
  readonly extensionId: string;
  readonly contributions: ManagedPackageContributions;
}

// 【補足】ハーネス（ホスト）側に処理を委ねるためのコールバック:
// - validate: 準備されたパッケージの寄与がハーネスで受け入れ可能か検証する（不可なら例外）
// - drain: 有効化の前に、旧構成のフック/MCP 等を排出（停止）する。forceMcpServerId は
//   reload/restart 対象の MCP サーバーを強制的に落とすための指定
// - enable: 新しい構成をハーネス側で有効にする
export interface HostedExtensionCallbacks {
  validate(packages: readonly HostedExtensionPackage[]): void;
  drain(
    bundle: ManagedExtensionEffectiveBundle,
    forceMcpServerId?: string,
  ): Promise<void>;
  enable(
    bundle: ManagedExtensionEffectiveBundle,
    packages: readonly HostedExtensionPackage[],
    operationId: string,
  ): Promise<void>;
}

// 【補足】ある操作を担当したランタイムの識別情報。'managed-extension-root' リソースとして
// 保存され、再開時に「同じランタイムで続行しているか」を検証するために使う。
interface RuntimeOwner {
  readonly rootSnapshotRef: ManagedSessionDurableRef;
  readonly runtimeSessionId: string;
  readonly executionMode: ManagedExtensionEffectiveBundle['executionMode'];
  readonly runtime: {
    readonly bindingId: string;
    readonly generation: string;
    readonly workspaceGeneration: string;
  };
}

// 【補足】期待リビジョンが現在と食い違う（楽観的排他の失敗）ことを示す例外。
// configuration-routes.ts ではこの型を 409 extension_config_revision_conflict に変換する。
export class HostedExtensionRevisionConflict extends HostedMcpConflictError {}

// 【補足】自動では先へ進められず、明示的な復旧（recoverPrevious 等）が必要な状態を示す例外。
export class HostedExtensionRecoveryRequired extends Error {
  constructor() {
    super('The original extension configuration requires recovery.');
  }
}

/** All durable facts use the Session's existing config_install chain. （永続化される事実はすべて Session 既存の config_install チェーンを使う） */
export class HostedExtensionSession {
  // 【補足】config_install チェーンを古い順に並べたメモリ上のキャッシュ。open() で読み込み、
  // commit() のたびに末尾へ追加される。at(-1) が最新レコード。
  private history: ManagedConfigInstallRecord[] = [];

  constructor(
    private readonly session: ManagedSession,
    private readonly brokerOptions: HostedWorkspaceBrokerOptions,
    private readonly baseline: {
      readonly mcpRevision: number;
      readonly mcpServers: readonly ManagedExtensionMcpSelection[];
      readonly hookCatalog: ManagedHookCatalogPin | null;
    },
    private readonly callbacks: HostedExtensionCallbacks,
  ) {}

  // 【補足】チェーンの先頭（最新）から previousRecordRef をたどって履歴を読み込む。
  // 同じリソースを二度見たら循環なので復旧要求、拡張機能形式でないレコード（旧来の MCP
  // 設定など）に到達したらそこで打ち切る。最後に reverse() して古い順にする。
  async open(): Promise<void> {
    await this.session.authority.settlePendingAppend();
    let current =
      this.session.authority.domainRecord('config_install')?.recordRef;
    const history: ManagedConfigInstallRecord[] = [];
    const seen = new Set<string>();
    while (current) {
      if (seen.has(current.resourceId))
        throw new HostedExtensionRecoveryRequired();
      seen.add(current.resourceId);
      const value = await this.read<unknown>(current);
      if (!isManagedExtensionConfig(value)) break;
      const record = parseManagedConfigInstallRecord(value);
      history.push(record);
      current = record.previousRecordRef ?? undefined;
    }
    this.history = history.reverse();
  }

  get enabled(): boolean {
    return this.history.length > 0;
  }
  /**
   * Every configRevision the durable chain names. A resident whose bootstrap
   * never completed builds no Hooks/MCP object, yet a hold row may still sit
   * under one of these revisions' owner ids (R5-1).
   *
   * 日本語
   * 永続チェーンが名指しするすべての configRevision。ブートストラップが完了しなかった
   * 常駐インスタンスは Hooks/MCP オブジェクトを構築しないが、それでもこれらのリビジョンの
   * 所有者 ID の下に保留行（hold row）が残っている可能性がある（R5-1）。
   */
  get configRevisions(): readonly number[] {
    return [...new Set(this.history.map((entry) => entry.configRevision))];
  }

  get activeBundleRef(): ManagedSessionDurableRef | undefined {
    return (
      this.history.findLast((entry) => entry.phase === 'active')?.bundleRef ??
      undefined
    );
  }

  // 【補足】最新レコードが「完了していない操作」か。active でも、apply モードの failed
  // （準備段階で失敗し何も変わっていない終端状態）でもなければ保留中とみなす。
  get pending(): boolean {
    const latest = this.history.at(-1);
    return (
      !!latest &&
      latest.phase !== 'active' &&
      !(latest.phase === 'failed' && latest.mode === 'apply')
    );
  }

  // 【補足】現在有効な構成バンドル。active なレコードが無ければ、最初の操作が記録した
  // previousBundleRef（拡張機能導入前のベースライン）を返す。
  async active(): Promise<ManagedExtensionEffectiveBundle | undefined> {
    const active = this.history.findLast((entry) => entry.phase === 'active');
    const previous = this.history[0]?.previousBundleRef;
    const ref = active?.bundleRef ?? previous;
    return ref ? this.bundle(ref) : undefined;
  }

  async packages(
    bundle: ManagedExtensionEffectiveBundle,
  ): Promise<readonly HostedExtensionPackage[]> {
    return Promise.all(
      bundle.packages.map(async (entry) => ({
        extensionId: entry.pin.extensionId,
        contributions: await readManagedExtensionContributions(
          this.session.resources,
          entry.contributionsRef,
        ),
      })),
    );
  }

  // 【補足】HTTP 応答用の状態スナップショットを作る。revision は最新操作がコミット以降まで
  // 進んでいればその新リビジョン、そうでなければ直前のリビジョン。operationId を指定すると
  // その操作の状態（phase）も含める。
  async snapshot(operationId?: string) {
    const latest = this.history.at(-1);
    const selected = operationId
      ? this.history.findLast(
          (entry) => entry.command.operationId === operationId,
        )
      : latest;
    if (operationId && !selected)
      throw new Error('Extension operation was not found.');
    const active = await this.active();
    const requested = latest?.bundleRef
      ? await this.bundle(latest.bundleRef)
      : latest?.restoresBundleRef
        ? await this.bundle(latest.restoresBundleRef)
        : undefined;
    return {
      sessionId: this.session.authority.sessionHeader.sessionKey.sessionId,
      supported: true,
      revision:
        latest &&
        ['committed', 'active', 'recovery_required'].includes(latest.phase)
          ? latest.configRevision
          : (latest?.previousConfigRevision ?? 0),
      extensions: active?.packages.map((entry) => entry.pin) ?? [],
      requestedExtensions:
        requested?.packages.map((entry) => entry.pin) ??
        latest?.command.extensions ??
        [],
      ...(selected
        ? {
            operation: {
              operationId: selected.command.operationId,
              state: selected.phase,
              mode: selected.mode,
              revision: selected.configRevision,
              ...(selected.error ? { error: selected.error } : {}),
            },
          }
        : {}),
    };
  }

  // 【補足】拡張機能適用コマンドを受け付けて実行する。手順:
  // 1. 同じ operationId の既存レコードがあればリプレイとして扱う（内容が違えば競合、
  //    終端状態なら何もしない、最新の操作なら continue() で続きを実行）
  // 2. 別の操作が保留中なら復旧要求、expectedRevision が現在と違えば競合
  // 3. ランタイム（broker）を確保し、実行モードを決める
  // 4. 現在の構成（無ければ baseline から作ったリビジョン 0 のバンドル）を previousBundleRef として保存
  // 5. ランタイム所有者情報を保存し、phase='preparing' のレコードをコミット
  // 6. continue() で prepare → commit → activate → enable を進める
  async submit(value: unknown): Promise<void> {
    const command = parseManagedExtensionApplyCommand(value);
    const prior = this.history.findLast(
      (entry) => entry.command.operationId === command.operationId,
    );
    if (prior) {
      if (JSON.stringify(prior.command) !== JSON.stringify(command))
        throw new HostedMcpConflictError(
          'Extension operation identity conflicts.',
        );
      if (['active', 'failed'].includes(prior.phase)) return;
      if (this.history.at(-1) !== prior)
        throw new HostedExtensionRecoveryRequired();
      await this.continue(command.operationId);
      return;
    }
    if (this.pending) throw new HostedExtensionRecoveryRequired();
    const active = await this.active();
    if (command.expectedRevision !== (active?.configRevision ?? 0))
      throw new HostedExtensionRevisionConflict(
        'Extension configuration revision conflicts.',
      );
    const broker = await this.runtime(command.operationId);
    const executionMode = this.executionMode(broker);
    const baseline =
      active ??
      parseManagedExtensionEffectiveBundle({
        kind: 'managed-extension-config-bundle',
        formatVersion: 1,
        configRevision: 0,
        executionMode,
        mcpRevision: this.baseline.mcpRevision,
        independentMcpSelections: this.baseline.mcpServers,
        baseMcpServers: this.baseline.mcpServers
          .filter((pin) => pin.state === 'enabled')
          .map(({ state: _state, ...pin }) => pin),
        baseHookCatalog: this.baseline.hookCatalog,
        packages: [],
        mcpServers: this.baseline.mcpServers
          .filter((pin) => pin.state === 'enabled')
          .map(({ state: _state, ...pin }) => pin),
        hookCatalog: this.baseline.hookCatalog,
      });
    if (baseline.executionMode !== executionMode)
      throw new HostedExtensionRecoveryRequired();
    const previousBundleRef = await this.publish(
      'managed-extension-config-bundle',
      baseline,
    );
    const owner: RuntimeOwner = {
      rootSnapshotRef: this.session.authority.sessionHeader.rootSnapshotRef,
      runtimeSessionId: broker.runtimeSessionId,
      executionMode,
      runtime: {
        bindingId: broker.runtime!.bindingId,
        generation: broker.runtime!.generation,
        workspaceGeneration: broker.runtime!.workspaceGeneration,
      },
    };
    const rootSnapshotRef = await this.publish('managed-extension-root', owner);
    await this.commit({
      kind: 'hosted-extension-config',
      formatVersion: 1,
      command,
      mode: 'apply',
      phaseOperationId: command.operationId,
      configRevision: command.expectedRevision + 1,
      previousConfigRevision: command.expectedRevision,
      phase: 'preparing',
      previousBundleRef,
      restoresBundleRef: null,
      bundleRef: null,
      rootSnapshotRef,
      stageAckRefs: [],
      enableAckRefs: [],
      error: null,
    });
    await this.continue(command.operationId);
  }

  // 【補足】セッション作成時の初期選択を適用する。リビジョン 0 からの適用で MCP 変更を
  // 含まないことを要求し、submit() 後に active になっていなければ復旧要求とする。
  async bootstrap(value: unknown): Promise<void> {
    const command = parseManagedExtensionApplyCommand(value);
    if (command.expectedRevision !== 0 || command.mcpChange)
      throw new Error('Invalid initial extension selection.');
    await this.submit(command);
    const active = await this.active();
    if (
      !this.activeBundleRef ||
      !active ||
      active.configRevision < 1 ||
      this.pending
    )
      throw new HostedExtensionRecoveryRequired();
  }

  // 【補足】最新操作を現在の phase から先へ進める（クラッシュ後の再開にも使われる）。
  // 1. preparing → prepare()（ランタイムでパッケージを準備し、バンドルを保存して prepared へ）。
  //    apply モードで失敗したら failed をコミットして例外を再送出
  // 2. prepared → committed（このコミットで configBinding も確定する）
  // 3. ランタイムの状態を問い合わせ、prepared なら drain → extension-activate、
  //    すでに active で同リビジョンならそのまま進む（それ以外は復旧要求）
  // 4. 有効化を再確認し、callbacks.enable() でハーネス側を有効化
  // 5. ランタイム/ハーネス双方の ACK を保存して phase='active' をコミット
  // 3〜5 のどこかで失敗したら recovery_required を記録して例外を再送出する。
  async continue(operationId: string): Promise<void> {
    let latest = this.history.at(-1);
    if (!latest || latest.command.operationId !== operationId)
      throw new HostedExtensionRecoveryRequired();
    if (
      latest.phase === 'active' ||
      (latest.phase === 'failed' && latest.mode === 'apply')
    )
      return;
    if (latest.phase === 'failed') throw new HostedExtensionRecoveryRequired();
    const broker = await this.runtime(operationId, latest.rootSnapshotRef);
    if (latest.phase === 'preparing') {
      try {
        latest = await this.prepare(latest, broker);
      } catch (cause) {
        if (latest.mode === 'apply')
          await this.commit({
            ...this.content(latest),
            phase: 'failed',
            error: { code: 'extension_prepare_failed' },
          });
        throw cause;
      }
    }
    if (latest.phase === 'prepared')
      latest = await this.commit({
        ...this.content(latest),
        phase: 'committed',
      });
    if (latest.phase !== 'committed' && latest.phase !== 'recovery_required')
      throw new HostedExtensionRecoveryRequired();
    const current = latest;
    try {
      const phaseOperationId = current.phaseOperationId;
      const status = await broker.extensionControl({
        kind: 'extension-status',
        operationId: phaseOperationId,
      });
      if (status['state'] === 'prepared') {
        await this.prepareRuntime(current, broker);
        await this.callbacks.drain(
          await this.bundle(current.bundleRef!),
          current.mode === 'apply' &&
            ['reload', 'restart'].includes(
              current.command.mcpChange?.action ?? '',
            )
            ? current.command.mcpChange?.serverId
            : undefined,
        );
        await broker.extensionControl({
          kind: 'extension-activate',
          operationId: phaseOperationId,
          expectedRevision: current.previousConfigRevision,
          revision: current.configRevision,
        });
      } else if (
        status['state'] !== 'active' ||
        status['revision'] !== current.configRevision
      ) {
        throw new HostedExtensionRecoveryRequired();
      }
      const enabled = await broker.extensionControl({
        kind: 'extension-status',
        operationId: phaseOperationId,
      });
      if (
        enabled['state'] !== 'active' ||
        enabled['revision'] !== current.configRevision ||
        enabled['executionMode'] !== this.executionMode(broker)
      )
        throw new HostedExtensionRecoveryRequired();
      const bundle = await this.bundle(current.bundleRef!);
      await this.callbacks.enable(
        bundle,
        await this.packages(bundle),
        current.phaseOperationId,
      );
      const runtimeAck = await this.publish('managed-extension-enable-ack', {
        operationId,
        revision: current.configRevision,
        executionMode: bundle.executionMode,
        side: 'runtime',
      });
      const harnessAck = await this.publish('managed-extension-enable-ack', {
        operationId,
        revision: current.configRevision,
        bundleRef: current.bundleRef,
        side: 'harness',
      });
      await this.commit({
        ...this.content(current),
        phase: 'active',
        enableAckRefs: [runtimeAck, harnessAck],
        error: null,
      });
    } catch (cause) {
      if (current.phase !== 'recovery_required')
        await this.commit({
          ...this.content(current),
          phase: 'recovery_required',
          error: { code: 'extension_recovery_required' },
        });
      throw cause;
    }
  }

  // 【補足】recovery_required で止まった操作を、直前の構成に戻す補償（compensation）操作。
  // ランタイムに extension-reconcile を送り、新構成が停止済み（stopped）で受領証が
  // あることを確認してから、旧構成を drain し、mode='recoverPrevious'・リビジョン +1 の
  // preparing レコードをコミットして continue() で旧構成を再適用する。
  // phaseOperationId は補償専用 ID に切り替わる（元操作とランタイム側の操作が衝突しないように）。
  async recoverPrevious(operationId: string): Promise<void> {
    const latest = this.history.at(-1);
    if (!latest || latest.command.operationId !== operationId)
      throw new HostedExtensionRecoveryRequired();
    if (latest.mode === 'recoverPrevious') {
      await this.continue(operationId);
      return;
    }
    if (
      latest.phase !== 'recovery_required' ||
      !latest.bundleRef ||
      !latest.previousBundleRef
    )
      throw new HostedExtensionRecoveryRequired();
    const broker = await this.runtime(operationId, latest.rootSnapshotRef);
    const proof = await broker.extensionControl({
      kind: 'extension-reconcile',
      operationId,
      expectedRevision: latest.previousConfigRevision,
      revision: latest.configRevision,
    });
    if (
      proof['state'] !== 'stopped' ||
      proof['revision'] !== latest.configRevision ||
      proof['executionMode'] !== this.executionMode(broker) ||
      !Array.isArray(proof['receipts']) ||
      !proof['receipts'].length
    )
      throw new HostedExtensionRecoveryRequired();
    await this.callbacks.drain(await this.bundle(latest.previousBundleRef));
    await this.commit({
      ...this.content(latest),
      mode: 'recoverPrevious',
      phaseOperationId: managedExtensionCompensationOperationId(operationId),
      configRevision: latest.configRevision + 1,
      previousConfigRevision: latest.configRevision,
      previousBundleRef: latest.bundleRef,
      restoresBundleRef: latest.previousBundleRef,
      bundleRef: null,
      phase: 'preparing',
      stageAckRefs: [],
      enableAckRefs: [],
      error: null,
    });
    await this.continue(operationId);
  }

  async runtimeOwner(): Promise<RuntimeOwner | undefined> {
    const latest = this.history.findLast((entry) => entry.phase === 'active');
    return latest ? this.read<RuntimeOwner>(latest.rootSnapshotRef) : undefined;
  }

  // 【補足】独立 MCP サーバー（拡張機能に属さない MCP サーバー）の追加/編集/有効化等を、
  // mcpChange 付きの拡張機能適用コマンドに変換して submit() する。
  // - 同じ operationId のリプレイは内容の一致を確認してから再 submit
  // - 拡張機能が提供する MCP サーバーはここでは変更させない（拡張機能経由で管理）
  // - 有効化/編集する定義がこの Workspace に公開済みであることを確認する
  async submitMcp(command: HostedMcpCommand): Promise<void> {
    const replay = this.history.findLast(
      (entry) => entry.command.operationId === command.operationId,
    );
    if (replay) {
      const change = replay.command.mcpChange;
      const server = change?.servers.find(
        (entry) => entry.serverId === command.serverId,
      );
      if (
        !change ||
        replay.command.actorKey !== command.actorKey ||
        change.action !== command.action ||
        change.serverId !== command.serverId ||
        change.expectedRevision !== command.expectedRevision ||
        (command.server &&
          (!server ||
            command.server.serverRevision !== server.serverRevision ||
            command.server.definitionDigest !== server.definitionDigest))
      )
        throw new HostedMcpConflictError('MCP command identity conflicts.');
      await this.submit(replay.command);
      return;
    }
    const active = await this.active();
    if (!active || this.pending) throw new HostedExtensionRecoveryRequired();
    if (command.expectedRevision !== active.mcpRevision)
      throw new HostedMcpConflictError('MCP settings revision conflicts.');
    if (
      active.mcpServers.some((pin) => pin.serverId === command.serverId) &&
      !active.independentMcpSelections.some(
        (pin) => pin.serverId === command.serverId,
      )
    )
      throw new HostedMcpConflictError(
        'Manage this MCP server through its extension.',
      );
    const servers = selectedMcpServers(
      active.independentMcpSelections,
      command,
    );
    const broker = await this.runtime(command.operationId);
    const available = await broker.mcpDefinitions();
    const selected = servers.find((pin) => pin.serverId === command.serverId)!;
    if (
      (selected.state === 'enabled' || command.action === 'edit') &&
      !available.some(
        (pin) =>
          pin.serverId === selected.serverId &&
          pin.serverRevision === selected.serverRevision &&
          pin.definitionDigest === selected.definitionDigest,
      )
    )
      throw new HostedMcpConflictError(
        'MCP definition is not published for this Workspace.',
      );
    await this.submit({
      operationId: command.operationId,
      actorKey: command.actorKey,
      expectedRevision: active.configRevision,
      extensions: active.packages.map((entry) => entry.pin),
      mcpChange: {
        action: command.action,
        serverId: command.serverId,
        expectedRevision: command.expectedRevision,
        servers,
      },
    });
  }

  // 【補足】MCP 設定の HTTP 応答用スナップショット。inventory=true のときは専用 broker で
  // Workspace に公開済みの MCP 定義一覧も取得する。操作の phase は
  // settled / failed / recovery_required / pending の 4 状態に丸めて返す。
  async mcpSnapshot(operationId?: string, inventory = true) {
    const active = await this.active();
    if (!active) throw new HostedExtensionRecoveryRequired();
    const record = operationId
      ? this.history.findLast(
          (entry) => entry.command.operationId === operationId,
        )
      : this.history.findLast((entry) => entry.command.mcpChange !== undefined);
    if (operationId && !record?.command.mcpChange)
      throw new Error('MCP operation was not found.');
    const broker = new HostedWorkspaceBroker(
      this.brokerOptions,
      this.session.authority.sessionHeader.sessionKey,
      'mcp-management-inventory',
    );
    const change = record?.command.mcpChange;
    return {
      sessionId: this.session.authority.sessionHeader.sessionKey.sessionId,
      revision: active.mcpRevision,
      supported: true,
      availableServers: inventory ? await broker.mcpDefinitions() : [],
      servers: active.independentMcpSelections,
      ...(record && change
        ? {
            operation: {
              operationId: record.command.operationId,
              action: change.action,
              serverId: change.serverId,
              revision: change.expectedRevision + 1,
              state:
                record.phase === 'active'
                  ? 'settled'
                  : record.phase === 'failed'
                    ? 'failed'
                    : record.phase === 'recovery_required'
                      ? 'recovery_required'
                      : 'pending',
              ...(record.error ? { error: record.error } : {}),
            },
          }
        : {}),
    };
  }

  // 【補足】ランタイムに extension-prepare を送り、準備結果を検証する。
  // ベースラインは apply なら previousBundleRef、recoverPrevious なら restoresBundleRef。
  // 返ったリビジョン・実行モード・パッケージのピン列がすべて期待どおりでなければ復旧要求。
  // continue() からも呼ばれる（ランタイムが prepared 状態のまま再起動した場合の再準備）。
  private async prepareRuntime(
    record: ManagedConfigInstallRecord,
    broker: HostedWorkspaceBroker,
  ) {
    const baseline = await this.bundle(
      record.mode === 'recoverPrevious'
        ? record.restoresBundleRef!
        : record.previousBundleRef!,
    );
    const change =
      record.mode === 'apply' ? record.command.mcpChange : undefined;
    if (change && change.expectedRevision !== baseline.mcpRevision)
      throw new HostedMcpConflictError('MCP component revision conflicts.');
    const selected = change?.servers ?? baseline.independentMcpSelections;
    const baseMcpServers = selected
      .filter((entry) => entry.state === 'enabled')
      .map(({ state: _state, ...pin }) => pin);
    const command =
      record.mode === 'apply'
        ? record.command
        : {
            operationId: record.phaseOperationId,
            actorKey: record.command.actorKey,
            expectedRevision: record.previousConfigRevision,
            extensions: baseline.packages.map((entry) => entry.pin),
          };
    const result = await broker.extensionControl({
      kind: 'extension-prepare',
      operationId: record.phaseOperationId,
      command,
      expectedRevision: record.previousConfigRevision,
      extensions: command.extensions,
      baseMcpServers,
      baseHookCatalog: baseline.baseHookCatalog,
    });
    if (
      result['state'] !== 'prepared' ||
      result['revision'] !== record.configRevision ||
      result['executionMode'] !== baseline.executionMode ||
      !Array.isArray(result['packages'])
    )
      throw new HostedExtensionRecoveryRequired();
    const prepared = result as unknown as ManagedExtensionPrepareResult;
    if (
      JSON.stringify(prepared.packages.map((entry) => entry.pin)) !==
      JSON.stringify(command.extensions)
    )
      throw new HostedExtensionRecoveryRequired();
    return { prepared, baseline, selected, baseMcpServers };
  }

  // 【補足】preparing → prepared の遷移。各パッケージの寄与を保存し、ハーネスで検証
  // （callbacks.validate）したうえで新しい有効構成バンドルを組み立てる。
  // mcpRevision は MCP 変更があるとき（または補償操作のとき）だけ +1 する。
  // バンドルがインラインリソースの上限を超える場合は競合エラー。
  private async prepare(
    record: ManagedConfigInstallRecord,
    broker: HostedWorkspaceBroker,
  ) {
    const { prepared, baseline, selected, baseMcpServers } =
      await this.prepareRuntime(record, broker);
    const packages = await Promise.all(
      prepared.packages.map(async (entry) => ({
        pin: entry.pin,
        assetRoot: `extension://${entry.pin.extensionId}/`,
        contributionsRef: await publishManagedExtensionContributions(
          this.session.resources,
          entry.contributions,
        ),
        ...(entry.degradedComponents?.length
          ? { degradedComponents: entry.degradedComponents }
          : {}),
      })),
    );
    this.callbacks.validate(
      prepared.packages.map((entry) => ({
        extensionId: entry.pin.extensionId,
        contributions: entry.contributions,
      })),
    );
    const previous =
      record.mode === 'recoverPrevious'
        ? await this.bundle(record.previousBundleRef!)
        : undefined;
    const bundle = parseManagedExtensionEffectiveBundle({
      kind: 'managed-extension-config-bundle',
      formatVersion: 1,
      configRevision: record.configRevision,
      executionMode: prepared.executionMode,
      mcpRevision: previous
        ? previous.mcpRevision + 1
        : baseline.mcpRevision + (record.command.mcpChange ? 1 : 0),
      independentMcpSelections: selected,
      baseMcpServers,
      baseHookCatalog: baseline.baseHookCatalog,
      packages,
      mcpServers: prepared.mcpServers,
      hookCatalog: prepared.hookCatalog,
    });
    if (
      Buffer.byteLength(JSON.stringify(bundle)) >
      managedSessionInlineResourceBytes('managed-extension-config-bundle')
    )
      throw new HostedMcpConflictError(
        'Extension configuration exceeds its inline resource capacity.',
      );
    const bundleRef = await this.publish(
      'managed-extension-config-bundle',
      bundle,
    );
    const runtimeAck = await this.publish('managed-extension-stage-ack', {
      operationId: record.command.operationId,
      revision: record.configRevision,
      bundleRef,
      side: 'runtime',
      executionMode: prepared.executionMode,
    });
    const harnessAck = await this.publish('managed-extension-stage-ack', {
      operationId: record.command.operationId,
      revision: record.configRevision,
      bundleRef,
      side: 'harness',
    });
    return this.commit({
      ...this.content(record),
      phase: 'prepared',
      bundleRef,
      stageAckRefs: [runtimeAck, harnessAck],
    });
  }

  // 【補足】操作を実行するランタイム（broker）を確保する。
  // - rootSnapshotRef があれば（再開時）、保存済みの所有者情報を読み、同じセッションの
  //   ルートスナップショットか確認し、元のランタイムバインディングを期待値として設定する
  // - 無ければ（新規操作）、セッションキーと operationId から決定的な runtimeSessionId を作って
  //   warm() で起動し、そのバインディングを期待値にする
  // 最後に extension-status を送って疎通と実行モードの一致を確認する。
  private async runtime(
    operationId: string,
    rootSnapshotRef?: ManagedSessionDurableRef,
  ) {
    const owner = rootSnapshotRef
      ? await this.read<RuntimeOwner>(rootSnapshotRef)
      : undefined;
    if (
      owner &&
      JSON.stringify(owner.rootSnapshotRef) !==
        JSON.stringify(this.session.authority.sessionHeader.rootSnapshotRef)
    )
      throw new HostedExtensionRecoveryRequired();
    const id =
      owner?.runtimeSessionId ??
      `extensions-${hash([this.session.authority.sessionHeader.sessionKey, operationId])}`;
    const broker = new HostedWorkspaceBroker(
      this.brokerOptions,
      this.session.authority.sessionHeader.sessionKey,
      id,
    );
    if (owner)
      broker.expectExtensionRuntime({
        runtimeBindingId: owner.runtime.bindingId,
        generation: owner.runtime.generation,
      });
    else {
      await broker.warm();
      if (!broker.runtime) throw new HostedExtensionRecoveryRequired();
      broker.expectExtensionRuntime({
        runtimeBindingId: broker.runtime.bindingId,
        generation: broker.runtime.generation,
      });
    }
    await broker.extensionControl({ kind: 'extension-status', operationId });
    if (owner && owner.executionMode !== this.executionMode(broker))
      throw new HostedExtensionRecoveryRequired();
    return broker;
  }

  // 【補足】ランタイムの能力ダイジェストから拡張機能の実行モードを決める
  // （Linux の cgroup 隔離か、開発者向けのプロセスグループ隔離か）。どちらでもなければ非対応。
  // 戻り値型 `ManagedExtensionEffectiveBundle['executionMode']` はインデックスアクセス型で、
  // 型のプロパティの型を取り出す TypeScript 構文。
  private executionMode(
    broker: HostedWorkspaceBroker,
  ): ManagedExtensionEffectiveBundle['executionMode'] {
    if (broker.capabilityDigest === MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST)
      return 'linux-cgroup';
    if (
      broker.capabilityDigest === MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
    )
      return 'developer-process-group';
    throw new Error(
      'The selected Runtime does not support extension packages.',
    );
  }

  // 【補足】レコードから権威ストアが付与するメタデータ（operationId・revision・
  // previousRecordRef）を取り除き、次のコミットに使える本体部分だけを返す。
  private content(
    record: ManagedConfigInstallRecord,
  ): ManagedConfigInstallContent {
    const {
      operationId: _operationId,
      revision: _revision,
      previousRecordRef: _previous,
      ...content
    } = record;
    return content;
  }

  // 【補足】config_install ドメインレコードとしてコミットし、権威ストアが返したレコード
  // （チェーン情報付き）を読み直して history に追加する。committed フェーズのときだけ
  // configBinding（セッションが使う構成の確定）を同時に書き込む。
  private async commit(content: ManagedConfigInstallContent) {
    const receipt = await this.session.authority.commitDomainRecord(
      {
        operation: `applyExtensions.${content.mode}.${content.phase}`,
        commandId: content.command.operationId,
        sessionKey: this.session.authority.sessionHeader.sessionKey,
        contentDigest: hash(content),
      },
      {
        domain: 'config_install',
        content: { ...content },
        ...(content.phase === 'committed'
          ? { configBinding: managedConfigBinding(content) }
          : {}),
      },
      { class: 'trusted_entry' },
    );
    const record = parseManagedConfigInstallRecord(
      await this.read(receipt.recordRef),
    );
    this.history.push(record);
    return record;
  }

  private async bundle(ref: ManagedSessionDurableRef) {
    if (
      ref.kind !== 'managed-extension-config-bundle' ||
      ref.schemaVersion !== 1
    )
      throw new HostedExtensionRecoveryRequired();
    return parseManagedExtensionEffectiveBundle(await this.read(ref));
  }

  private read<T>(ref: ManagedSessionDurableRef): Promise<T> {
    return this.session.resources
      .read(ref)
      .then((bytes) => JSON.parse(bytes.toString('utf8')) as T);
  }

  private publish(kind: string, value: unknown) {
    return this.session.resources.publish(
      kind,
      Buffer.from(JSON.stringify(value)),
    );
  }
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

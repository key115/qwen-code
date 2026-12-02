/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Application } from 'express';
import { minimatch } from 'minimatch';
import {
  parseManagedExtensionApplyCommand,
  parseManagedExtensionPins,
  parseManagedExtensionPin,
  type ManagedExtensionApplyCommand,
  type ManagedExtensionPin,
  type ManagedExtensionMcpPin,
  type ManagedExtensionPrepareResult,
  type ManagedExtensionRuntimeControl,
  type ManagedExtensionPreparedPackage,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type { ManagedHookCatalogPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type { ManagedPackageContributions } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import {
  authorizeManagedRuntime,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import { ManagedExtensionCache } from './managed-extension-cache.js';
import {
  ManagedRuntimeSkillSources,
  parseManagedRuntimeSkillControl,
  type ManagedRuntimeSkillSource,
  type ManagedRuntimeSkillControl,
} from './managed-runtime-skill-source.js';

// 【補足】このファイルの役割: マネージドワーカー（managed-context-worker.ts）で、セッションごとの
// 拡張機能（extension）構成を「準備（prepare）→ 有効化（activate）」の 2 段階で切り替えるランタイムと、
// その内部 HTTP ルート（/internal/managed-runtime/v3/extensions...）を提供する。
// - パッケージ本体は ManagedExtensionCache（managed-extension-cache.ts）がダイジェスト単位で展開・検証する。
// - 構成の状態はディレクトリ配下の sessions/<sha256(sessionId)>.json 等に原子的書き込みで永続化し、
//   ワーカー再起動後も「どこまで進んだか」を判定できるようにしている（.pending / .prepared / .stopped）。
// 主な呼び出し元: packages/cli/src/serve/managed-context-worker.ts（new ManagedExtensionRuntime(...)、
// registerManagedExtensionRuntimeRoutes(app, boot, extensionRuntime)、ツール実行時の getToolContext()）。

// 【補足】拡張機能関連の内部ルートの宣言（構成操作・パッケージ退役・パッケージアップロード）。
// RUNTIME と UPLOAD はこのファイルの registerManagedExtensionRuntimeRoutes() が登録する。
// RETIRE は managed-context-worker.ts 側で登録され、3 つとも managed-runtime-worker-routes.ts の
// ルート一覧に載る。
export const MANAGED_EXTENSION_RUNTIME_ROUTE = Object.freeze({
  key: 'extensions',
  method: 'POST',
  path: '/internal/managed-runtime/v3/extensions',
});
export const MANAGED_EXTENSION_RETIRE_ROUTE = Object.freeze({
  key: 'extension-retire',
  method: 'POST',
  path: '/internal/managed-runtime/v3/extensions/retire',
});
export const MANAGED_EXTENSION_UPLOAD_ROUTE = Object.freeze({
  key: 'extension-package-upload',
  method: 'PUT',
  path: '/internal/managed-runtime/v3/extensions/packages/:digest',
});

export type ManagedRuntimeExtensionPackage = ManagedExtensionPreparedPackage;

// 【補足】status() が返すセッションの拡張機能構成の状態。
// - state: 'active'（反映済み）/ 'failed'（停止証明 .stopped がある）/ 'outcome_unknown'（有効化途中で結果不明）。
// - executionMode: 拡張機能プロセスの隔離方式（Linux cgroup か、開発用のプロセスグループか）。
// - revision: 構成の版数。適用ごとに expectedRevision + 1 になる（楽観的排他制御に使う）。
// - pendingOperationId: 有効化途中の操作 ID（.pending ファイルが残っている場合のみ）。
export interface ManagedExtensionRuntimeState {
  readonly state: 'active' | 'failed' | 'outcome_unknown';
  readonly executionMode: 'linux-cgroup' | 'developer-process-group';
  readonly revision: number;
  readonly extensions: readonly ManagedExtensionPin[];
  readonly operationId: string | null;
  readonly pendingOperationId?: string;
}

// 【補足】prepare() の結果（準備済み操作）。<state>.<sha256(operationId)>.prepared に JSON で保存される。
// ownerJournalId はプロセス所有者ジャーナルの ID で、別のジャーナル（=別のワーカー世代）が作った
// 準備結果を誤って再利用しないための照合に使う。base は準備時の基礎 MCP/フックカタログで、
// 同じ operationId の再 prepare 時に一致を確認する。
interface Prepared {
  readonly ownerJournalId: string;
  readonly base: {
    readonly baseMcpServers: readonly ManagedExtensionMcpPin[];
    readonly baseHookCatalog: ManagedHookCatalogPin | null;
  };
  readonly mcpServers: readonly ManagedExtensionMcpPin[];
  readonly hookCatalog: ManagedHookCatalogPin | null;
  readonly command: ManagedExtensionApplyCommand;
  readonly packages: readonly ManagedRuntimeExtensionPackage[];
}

// 【補足】ランタイムが外部（managed-context-worker.ts）から注入される依存関数群。
// Java でいうコンストラクターインジェクションされるインターフェースに近い。
// - directory: 状態ファイルとパッケージキャッシュを置く絶対パス。
// - bindContext / admitted / idle: セッションのコンテキスト束縛、受け入れ可否、アイドル判定。
// - skillSource: スキルのスナップショット元ディレクトリを返す（任意）。
// - compile: 展開済みパッケージから skills/commands/agents/MCP/hooks などの寄与（contributions）を作る。
// - stage: MCP サーバー・フックカタログを事前に組み立てる（任意。無ければコンテンツのみのランタイム）。
// - drain / install: 有効化時に既存処理を排出し、新しいパッケージ群をセッションに反映する。
// - reconcile: 結果不明な操作について、プロセスが全て停止したか受領結果（receipt）を集める。
export interface ManagedExtensionRuntimeDependencies {
  readonly ownerJournalId?: string;
  readonly executionMode: 'linux-cgroup' | 'developer-process-group';
  readonly directory: string;
  readonly bindContext?: (
    sessionId: string,
    contextBinding: unknown,
  ) => Promise<void>;
  readonly admitted: (sessionId: string) => Promise<boolean>;
  readonly idle: (sessionId: string) => boolean;
  readonly skillSource?: (
    sessionId: string,
  ) => Promise<ManagedRuntimeSkillSource>;
  readonly compile: (
    directory: string,
    pin: ManagedExtensionPin,
    environment: Readonly<Record<string, string>>,
    sessionId: string,
    publishedManifest?: unknown,
  ) => Promise<ManagedPackageContributions>;
  readonly stage?: (
    sessionId: string,
    command: ManagedExtensionApplyCommand,
    packages: readonly ManagedRuntimeExtensionPackage[],
    base: {
      baseMcpServers: readonly ManagedExtensionMcpPin[];
      baseHookCatalog: ManagedHookCatalogPin | null;
      preparedMcpServers?: readonly ManagedExtensionMcpPin[];
    },
  ) => Promise<{
    mcpServers: readonly ManagedExtensionMcpPin[];
    hookCatalog: ManagedHookCatalogPin | null;
  }>;
  // This is Session scoped: closing the Runtime would also stop its siblings.
  // これはセッション単位の処理である。Runtime 全体を閉じると兄弟セッションまで止まってしまうため。
  readonly drain: (
    sessionId: string,
    command: ManagedExtensionApplyCommand,
  ) => Promise<void>;
  readonly reconcile?: (
    sessionId: string,
  ) => Promise<
    ReadonlyArray<
      import('./managed-extension-process.js').ManagedExtensionProcessReceipt
    >
  >;
  readonly install: (
    sessionId: string,
    packages: readonly ManagedRuntimeExtensionPackage[],
    command: ManagedExtensionApplyCommand,
  ) => Promise<void>;
}

// 【補足】セッションごとの拡張機能構成を管理するクラス。主なフィールド:
// - prepared: `${sessionId}\0${operationId}` → 準備済み操作（メモリ上のキャッシュ）。
// - active: sessionId → 現在有効な準備済み操作。
// - busy: 構成変更中のセッション ID（lock() による簡易な排他。待たずに即エラーにする）。
// - environments: 準備時に渡された拡張機能ごとの設定値（環境変数として渡す）。
// - sessionOwners / ownerSessions: 論理セッション ID とランタイムセッション ID の双方向対応。
export class ManagedExtensionRuntime {
  readonly cache: ManagedExtensionCache;
  private readonly skillSources?: ManagedRuntimeSkillSources;
  private readonly prepared = new Map<string, Prepared>();
  private readonly active = new Map<string, Prepared>();
  private readonly busy = new Set<string>();
  private readonly environments = new Map<
    string,
    Readonly<Record<string, Readonly<Record<string, string>>>>
  >();
  private readonly sessionOwners = new Map<string, string>();
  private readonly ownerSessions = new Map<string, string>();

  constructor(
    private readonly dependencies: ManagedExtensionRuntimeDependencies,
  ) {
    if (!path.isAbsolute(dependencies.directory))
      throw new Error('Invalid extension Runtime directory.');
    this.cache = new ManagedExtensionCache(
      path.join(dependencies.directory, 'packages'),
    );
    if (dependencies.skillSource)
      this.skillSources = new ManagedRuntimeSkillSources(
        path.join(dependencies.directory, 'skill-snapshots'),
        dependencies.skillSource,
      );
  }

  // 【補足】'extension-skill-*' 操作を ManagedRuntimeSkillSources に委譲する。
  // 構成変更中は不可、スナップショット取得はセッションがアイドルのときだけ許す。
  // 処理後にもう一度 requireSession() し、処理中にセッションが無効化されていたら結果を返さない。
  async skillControl(sessionId: string, operation: ManagedRuntimeSkillControl) {
    await this.requireSession(sessionId);
    if (!this.skillSources || this.isChanging(sessionId))
      throw new Error('skill_source_unavailable');
    if (
      operation.kind === 'extension-skill-snapshot' &&
      !this.dependencies.idle(sessionId)
    )
      throw new Error('skill_source_busy');
    const result = await this.skillSources.control(sessionId, operation);
    await this.requireSession(sessionId);
    return result;
  }

  async closeSkillSnapshots(): Promise<void> {
    await this.skillSources?.close();
  }

  // 【補足】セッションの現在の構成状態を返す。判定の順序:
  // 1. .pending ファイルがあれば、有効化途中の操作 ID として pendingOperationId に載せる。
  // 2. メモリ上に active があればそれを返す。
  // 3. 無ければ状態ファイル（statePath）を読み、対応する .stopped（停止証明）があれば 'failed' とする。
  // 4. 状態ファイルが無い（ENOENT）なら revision 0・拡張なし。ただし pending があれば 'outcome_unknown'。
  async status(sessionId: string): Promise<ManagedExtensionRuntimeState> {
    await this.requireSession(sessionId);
    let pendingOperationId: string | undefined;
    try {
      pendingOperationId = parseManagedExtensionApplyCommand(
        JSON.parse(
          await fs.readFile(this.pendingPath(sessionId), 'utf8'),
        ) as unknown,
      ).operationId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const pending = pendingOperationId ? { pendingOperationId } : {};
    const installed = this.active.get(sessionId);
    if (installed) return { ...this.state(installed.command), ...pending };
    try {
      const stored = JSON.parse(
        await fs.readFile(this.statePath(sessionId), 'utf8'),
      ) as unknown;
      const command = parseManagedExtensionApplyCommand(stored);
      const stopped = await fs
        .stat(`${this.operationPath(sessionId, command.operationId)}.stopped`)
        .then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          },
        );
      return {
        ...this.state(command),
        ...(stopped ? { state: 'failed' as const } : {}),
        ...pending,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return {
          state: pendingOperationId ? 'outcome_unknown' : 'active',
          executionMode: this.dependencies.executionMode,
          revision: 0,
          extensions: [],
          operationId: null,
          ...pending,
        };
      throw error;
    }
  }

  // 【補足】特定の operationId の状態を返す。停止証明（.stopped）があればそれを最優先で返し、
  // 現在の構成がその操作なら現在状態、準備済みなら prepared ビュー、それ以外は 'outcome_unknown'。
  async operationStatus(sessionId: string, operationId: string) {
    const current = await this.status(sessionId);
    try {
      const proof = JSON.parse(
        await fs.readFile(
          `${this.operationPath(sessionId, operationId)}.stopped`,
          'utf8',
        ),
      ) as Record<string, unknown>;
      if (
        proof['operationId'] !== operationId ||
        proof['executionMode'] !== this.dependencies.executionMode ||
        proof['state'] !== 'stopped'
      )
        throw new Error('Original stop proof conflicts.');
      return proof;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current.operationId === operationId && !current.pendingOperationId)
      return current;
    const prepared =
      this.prepared.get(this.preparedKey(sessionId, operationId)) ??
      (await this.loadPrepared(sessionId, operationId));
    if (prepared && !current.pendingOperationId)
      return this.preparedView(prepared);
    return { ...current, state: 'outcome_unknown' as const, operationId };
  }

  async prepare(
    sessionId: string,
    value: unknown,
    base: {
      baseMcpServers: readonly ManagedExtensionMcpPin[];
      baseHookCatalog: ManagedHookCatalogPin | null;
      settings?: Readonly<Record<string, Readonly<Record<string, string>>>>;
      toolProfile?: string;
      packageManifests?: Readonly<Record<string, unknown>>;
    } = { baseMcpServers: [], baseHookCatalog: null },
  ): Promise<ManagedExtensionPrepareResult> {
    // 【補足】構成適用の第 1 段階。セッションをロックして次を行う:
    // A. 同じ operationId の準備済み結果がある場合（再送・再起動後の再準備）:
    //    コマンドと base が完全一致するか確認し、パッケージを再検証・再コンパイルして
    //    寄与（contributions）やカタログが前回と変わっていない（drift していない）ことを確かめてから返す。
    // B. 新規の場合: 有効化途中でないこと、revision が期待値と一致すること、セッションがアイドルであることを確認し、
    //    各パッケージを展開（変更のないものは現行の assetRoot を再利用）→ compile → ツールプロファイル検証。
    //    失敗時は今回新たに展開したディレクトリだけを削除する。成功したら stage でカタログを作り、
    //    準備結果をファイルへ原子的に書き込む（再起動後も A の経路で再利用できるように）。
    const command = parseManagedExtensionApplyCommand(value);
    return this.lock(sessionId, async () => {
      const status = await this.status(sessionId);
      const key = this.preparedKey(sessionId, command.operationId);
      const existing =
        this.prepared.get(key) ??
        (await this.loadPrepared(sessionId, command.operationId));
      const publicBase = {
        baseMcpServers: base.baseMcpServers,
        baseHookCatalog: base.baseHookCatalog,
      };
      if (existing) {
        if (
          JSON.stringify(existing.command) !== JSON.stringify(command) ||
          JSON.stringify(existing.base) !== JSON.stringify(publicBase)
        )
          throw new Error('Extension operation identity conflicts.');
        for (const pkg of existing.packages) {
          await this.cache.restoreMaterialized(
            pkg.pin.packageDigest,
            pkg.assetRoot,
          );
          const contributions = await this.dependencies.compile(
            pkg.assetRoot,
            pkg.pin,
            base.settings?.[pkg.pin.extensionId] ?? {},
            sessionId,
            base.packageManifests?.[pkg.pin.extensionId],
          );
          validateExtensionToolProfile(
            this.admissionContributions(contributions),
            base.toolProfile,
          );
          if (
            JSON.stringify(contributions) !== JSON.stringify(pkg.contributions)
          )
            throw new Error('Prepared extension package drifted.');
        }
        const catalogs = this.dependencies.stage
          ? await this.dependencies.stage(
              sessionId,
              command,
              existing.packages,
              { ...publicBase, preparedMcpServers: existing.mcpServers },
            )
          : { mcpServers: [], hookCatalog: null };
        if (
          JSON.stringify(catalogs.mcpServers) !==
            JSON.stringify(existing.mcpServers) ||
          JSON.stringify(catalogs.hookCatalog) !==
            JSON.stringify(existing.hookCatalog)
        )
          throw new Error('Prepared extension catalogs drifted.');
        this.environments.set(key, base.settings ?? {});
        this.prepared.set(key, existing);
        return this.preparedView(existing);
      }
      if (status.pendingOperationId)
        throw new Error('Original extension activation outcome is unknown.');
      if (status.revision !== command.expectedRevision)
        throw new Error('Extension configuration revision conflicts.');
      if (!this.dependencies.idle(sessionId))
        throw new Error('Extension configuration requires an idle Session.');
      const packages: ManagedRuntimeExtensionPackage[] = [];
      try {
        for (const pin of command.extensions) {
          const unchanged = this.active
            .get(sessionId)
            ?.packages.find(
              (entry) => JSON.stringify(entry.pin) === JSON.stringify(pin),
            );
          const assetRoot =
            unchanged?.assetRoot ??
            (await this.cache.materialize(pin.packageDigest));
          await this.cache.restoreMaterialized(pin.packageDigest, assetRoot);
          packages.push({
            pin,
            assetRoot,
            contributions: {
              skills: [],
              commands: [],
              agents: [],
              context: [],
              mcpServers: {},
              hooks: {},
              settings: [],
            },
          });
          const contributions = await this.dependencies.compile(
            assetRoot,
            pin,
            base.settings?.[pin.extensionId] ?? {},
            sessionId,
            base.packageManifests?.[pin.extensionId],
          );
          validateExtensionToolProfile(
            this.admissionContributions(contributions),
            base.toolProfile,
          );
          packages[packages.length - 1] = { pin, assetRoot, contributions };
        }
      } catch (error) {
        await Promise.all(
          packages.map((entry) =>
            this.active
              .get(sessionId)
              ?.packages.some((active) => active.assetRoot === entry.assetRoot)
              ? Promise.resolve()
              : fs.rm(entry.assetRoot, { recursive: true, force: true }),
          ),
        );
        throw error;
      }
      const catalogs = this.dependencies.stage
        ? await this.dependencies.stage(sessionId, command, packages, base)
        : { mcpServers: [], hookCatalog: null };
      const prepared: Prepared = {
        ownerJournalId: this.dependencies.ownerJournalId ?? 'in-memory',
        command,
        packages,
        base: publicBase,
        mcpServers: catalogs.mcpServers,
        hookCatalog: catalogs.hookCatalog,
      };
      const view = this.preparedView(prepared);
      await fs.mkdir(
        path.dirname(this.operationPath(sessionId, command.operationId)),
        { recursive: true, mode: 0o700 },
      );
      await atomicWriteJSON(
        this.operationPath(sessionId, command.operationId),
        prepared,
        { mode: 0o600 },
      );
      this.environments.set(key, base.settings ?? {});
      this.prepared.set(key, prepared);
      return view;
    });
  }

  async reconcile(
    sessionId: string,
    operationId: string,
    expectedRevision: number,
    revision: number,
  ) {
    // 【補足】有効化の結果が不明になった操作の後始末（照合）。
    // 1. 既に停止証明（.stopped）があれば、内容が要求と一致するか確認してそれを返す（冪等）。
    // 2. 無ければ、準備済みコマンド・現在状態と要求の整合性を確認する。
    // 3. dependencies.reconcile() で拡張機能プロセスの停止受領結果を集め、1 件以上かつ全て 'stopped' なら
    //    停止証明を書き、状態ファイルをこの操作のコマンドで確定し、.pending を消す。
    //    確認できなければ 'outcome_unknown' を返す（呼び出し側が後で再試行する想定【推測】）。
    return this.lock(sessionId, async () => {
      const prepared = await this.loadPrepared(sessionId, operationId);
      if (!prepared)
        throw new Error('Original extension owner journal is unavailable.');
      try {
        const proof = JSON.parse(
          await fs.readFile(
            `${this.operationPath(sessionId, operationId)}.stopped`,
            'utf8',
          ),
        ) as Record<string, unknown>;
        if (
          proof['operationId'] !== operationId ||
          proof['revision'] !== revision ||
          expectedRevision + 1 !== revision ||
          proof['executionMode'] !== this.dependencies.executionMode ||
          proof['state'] !== 'stopped'
        )
          throw new Error('Original stop proof conflicts.');
        return proof;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const command = prepared.command;
      const current = await this.status(sessionId);
      if (
        command.operationId !== operationId ||
        command.expectedRevision !== expectedRevision ||
        revision !== expectedRevision + 1 ||
        (current.pendingOperationId !== undefined &&
          current.pendingOperationId !== operationId) ||
        (current.revision !== expectedRevision &&
          (current.operationId !== operationId ||
            current.revision !== revision ||
            JSON.stringify(current.extensions) !==
              JSON.stringify(command.extensions)))
      )
        throw new Error('Original extension operation conflicts.');
      const receipts = this.dependencies.reconcile
        ? await this.dependencies.reconcile(sessionId)
        : undefined;
      if (
        !receipts ||
        receipts.length === 0 ||
        receipts.some((entry) => entry.state !== 'stopped')
      )
        return {
          operationId,
          revision,
          state: 'outcome_unknown',
          executionMode: this.dependencies.executionMode,
        };
      const proof = {
        operationId,
        revision,
        state: 'stopped' as const,
        executionMode: this.dependencies.executionMode,
        receipts,
      };
      await atomicWriteJSON(
        `${this.operationPath(sessionId, operationId)}.stopped`,
        proof,
        { mode: 0o600 },
      );
      await atomicWriteJSON(this.statePath(sessionId), command, {
        mode: 0o600,
      });
      this.active.delete(sessionId);
      await fs.rm(this.pendingPath(sessionId), { force: true });
      return proof;
    });
  }

  async activate(
    sessionId: string,
    operationId: string,
  ): Promise<ManagedExtensionRuntimeState> {
    // 【補足】構成適用の第 2 段階（有効化）。手順:
    // - 既にこの操作が現在の構成なら、メモリに active が無い場合（再起動後）だけ install し直して返す（冪等）。
    // - そうでなければ、準備済みであることと revision の一致、アイドルであることを確認し、
    //   1) .pending を書く（途中でクラッシュしても「結果不明」と分かるように）
    //   2) drain で既存処理を排出 → 再度セッション有効性とアイドルを確認
    //   3) install で新パッケージを反映 → 状態ファイルを書く → .pending を消す
    //   という順序で進める。ファイル書き込みの順序自体がクラッシュ時の判定根拠になる。
    return this.lock(sessionId, async () => {
      const status = await this.status(sessionId);
      if (status.pendingOperationId)
        throw new Error('Original extension activation outcome is unknown.');
      if (status.operationId === operationId) {
        if (!this.active.has(sessionId)) {
          const restored = this.prepared.get(
            this.preparedKey(sessionId, operationId),
          );
          if (!restored)
            throw new Error(
              'Active extension configuration requires exact reprepare.',
            );
          await this.dependencies.install(
            sessionId,
            restored.packages,
            restored.command,
          );
          this.active.set(sessionId, restored);
        }
        return status;
      }
      const prepared = this.prepared.get(
        this.preparedKey(sessionId, operationId),
      );
      if (!prepared || status.revision !== prepared.command.expectedRevision)
        throw new Error('Extension configuration was not prepared.');
      if (!this.dependencies.idle(sessionId))
        throw new Error('Extension configuration requires an idle Session.');
      await fs.mkdir(path.dirname(this.statePath(sessionId)), {
        recursive: true,
        mode: 0o700,
      });
      await atomicWriteJSON(this.pendingPath(sessionId), prepared.command, {
        mode: 0o600,
      });
      await this.dependencies.drain(sessionId, prepared.command);
      await this.requireSession(sessionId);
      if (!this.dependencies.idle(sessionId))
        throw new Error('Extension Session acquired work while draining.');
      await this.dependencies.install(
        sessionId,
        prepared.packages,
        prepared.command,
      );
      await fs.mkdir(path.dirname(this.statePath(sessionId)), {
        recursive: true,
        mode: 0o700,
      });
      await atomicWriteJSON(this.statePath(sessionId), prepared.command, {
        mode: 0o600,
      });
      this.active.set(sessionId, prepared);
      await fs.rm(this.pendingPath(sessionId));
      return this.state(prepared.command);
    });
  }

  async getToolContext(
    sessionId: string,
    configRevision: number,
    value: unknown,
  ): Promise<{
    assetRoot: string;
    environment: Readonly<Record<string, string>>;
  }> {
    // 【補足】拡張機能のツール（シェル等）を実行する直前に呼ばれ、その拡張機能の展開先ディレクトリと
    // 環境変数（設定値 + QWEN_EXTENSION_ROOT）を返す。構成変更中・有効化途中・revision 不一致・
    // 該当パッケージが有効でない場合は拒否し、展開済みファイルの改ざんも verifyMaterialized で検査する。
    // 呼び出し元: managed-context-worker.ts の extensionToolSet（拡張機能ツール実行時）と
    // 拡張機能コマンドの prepareInput。
    await this.requireSession(sessionId);
    if (this.busy.has(sessionId))
      throw new Error('Extension configuration is changing.');
    const status = await this.status(sessionId);
    const active = this.active.get(sessionId);
    const pin = parseManagedExtensionPin(value);
    const pkg = active?.packages.find(
      (entry) => JSON.stringify(entry.pin) === JSON.stringify(pin),
    );
    if (
      !active ||
      !pkg ||
      status.pendingOperationId ||
      status.revision !== configRevision
    )
      throw new Error('Extension tool configuration is unavailable.');
    const environment = this.environments.get(
      this.preparedKey(sessionId, active.command.operationId),
    );
    if (!environment)
      throw new Error('Extension settings require exact reprepare.');
    await this.cache.verifyMaterialized(pin.packageDigest, pkg.assetRoot);
    return {
      assetRoot: pkg.assetRoot,
      environment: {
        ...environment[pin.extensionId],
        QWEN_EXTENSION_ROOT: pkg.assetRoot,
      },
    };
  }

  async bindSession(
    sessionId: string,
    runtimeSessionId: string | undefined,
    contextBinding: unknown,
  ): Promise<void> {
    // 【補足】リクエストごとに呼ばれ、セッションのコンテキスト（テナント・ワークスペース・cwd 等）を束縛し、
    // runtimeSessionId が指定されていれば論理セッション ID との対応を登録する。
    // 1 つの runtimeSessionId が別の論理セッションに結び付け直されるのは禁止。
    if (this.dependencies.bindContext)
      await this.dependencies.bindContext(sessionId, contextBinding);
    if (runtimeSessionId === undefined) return;
    const existing = this.ownerSessions.get(runtimeSessionId);
    if (existing && existing !== sessionId)
      throw new Error('Extension Runtime owner conflicts.');
    this.ownerSessions.set(runtimeSessionId, sessionId);
    this.sessionOwners.set(sessionId, runtimeSessionId);
  }

  runtimeSessionId(sessionId: string): string {
    return this.sessionOwners.get(sessionId) ?? sessionId;
  }

  isChanging(sessionId: string): boolean {
    return this.busy.has(this.ownerSessions.get(sessionId) ?? sessionId);
  }

  async readAsset(
    sessionId: string,
    revision: number,
    extensionId: string,
    relativePath: string,
  ) {
    // 【補足】有効な拡張機能パッケージ内のファイルを 1 つ読む（256 KiB まで）。
    // contained() でパッケージ外へのパス脱出（../ やシンボリックリンク）を防ぐ。
    const root = await this.assetRoot(sessionId, revision, extensionId);
    const file = await this.contained(root, relativePath);
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 256 * 1024)
        throw new Error('Extension asset exceeds the read limit.');
      return { path: relativePath, content: await handle.readFile('utf8') };
    } finally {
      await handle.close();
    }
  }

  async globAssets(
    sessionId: string,
    revision: number,
    extensionId: string,
    pattern: string,
  ) {
    // 【補足】パッケージ内を再帰的に走査し、glob パターン（minimatch、ドットファイルも対象）に一致する
    // ファイルの相対パス（区切りは '/'）をソートして返す。シンボリックリンクがあれば即エラー、
    // 結果は最大 2048 件。
    const root = await this.assetRoot(sessionId, revision, extensionId);
    if (pattern.length > 1024 || pattern.includes('\0'))
      throw new Error('Invalid extension glob.');
    const paths: string[] = [];
    const visit = async (directory: string) => {
      for (const entry of await fs.readdir(directory, {
        withFileTypes: true,
      })) {
        const filename = path.join(directory, entry.name);
        const relative = path
          .relative(root, filename)
          .split(path.sep)
          .join('/');
        if (entry.isSymbolicLink())
          throw new Error('Extension assets contain a link.');
        if (entry.isDirectory()) await visit(filename);
        else if (
          entry.isFile() &&
          minimatch(relative, pattern, { dot: true })
        ) {
          if (paths.length === 2048)
            throw new Error('Extension glob exceeds its result limit.');
          paths.push(relative);
        }
      }
    };
    await visit(root);
    return paths.sort();
  }

  private async assetRoot(
    sessionId: string,
    revision: number,
    extensionId: string,
  ): Promise<string> {
    const status = await this.status(sessionId);
    const active = this.active.get(sessionId);
    if (this.isChanging(sessionId) || !active || status.revision !== revision)
      throw new Error('Extension configuration is unavailable.');
    const entry = active.packages.find(
      (item) => item.pin.extensionId === extensionId,
    );
    if (!entry)
      throw new Error('Extension package is not active in this Session.');
    if (status.pendingOperationId)
      throw new Error('Extension activation outcome is unknown.');
    await this.cache.verifyMaterialized(
      entry.pin.packageDigest,
      entry.assetRoot,
    );
    return fs.realpath(entry.assetRoot);
  }

  // 【補足】相対パスを root 配下の実パスに解決し、root の外に出ていないことを確認する
  // （パストラバーサル対策）。realpath でシンボリックリンクも解決してから判定する。
  private async contained(root: string, relative: string): Promise<string> {
    if (
      !relative ||
      relative.includes('\\') ||
      relative.includes('\0') ||
      path.isAbsolute(relative)
    )
      throw new Error('Invalid extension asset path.');
    const filename = await fs.realpath(path.resolve(root, relative));
    const resolved = path.relative(root, filename);
    if (
      resolved === '..' ||
      resolved.startsWith(`..${path.sep}`) ||
      path.isAbsolute(resolved)
    )
      throw new Error('Extension asset path escapes its package.');
    return filename;
  }

  // Content-only runtimes never activate MCP or hooks, so the profile gate
  // must judge the content that will actually be served, not the inert
  // process components (#17714). Staged runtimes keep the full gate.
  //
  // 日本語
  // コンテンツのみのランタイム（stage 依存が無いもの）は MCP やフックを決して有効化しないので、
  // プロファイルの関門（gate）は動かない（inert な）プロセス系コンポーネントではなく、実際に提供される
  // コンテンツで判断しなければならない（#17714）。stage を持つランタイムは完全な関門を維持する。
  private admissionContributions(
    contributions: ManagedPackageContributions,
  ): ManagedPackageContributions {
    if (this.dependencies.stage) return contributions;
    return { ...contributions, mcpServers: {}, hooks: {} };
  }

  // 【補足】準備済み操作を外部向けの応答形式に変換する。revision は expectedRevision + 1。
  // stage の無いランタイムでは、MCP/フックを含むパッケージに degradedComponents（無効化される部品）を付ける。
  // 応答 JSON が 8 MiB を超える場合はエラー（loadPrepared() では妥当性検査としても呼ばれる）。
  private preparedView(value: Prepared): ManagedExtensionPrepareResult {
    const result: ManagedExtensionPrepareResult = {
      operationId: value.command.operationId,
      state: 'prepared',
      expectedRevision: value.command.expectedRevision,
      revision: value.command.expectedRevision + 1,
      executionMode: this.dependencies.executionMode,
      packages: value.packages.map((pkg) => {
        if (this.dependencies.stage) return pkg;
        const degradedComponents = (['mcp', 'hooks'] as const).filter(
          (component) =>
            Object.keys(
              component === 'mcp'
                ? pkg.contributions.mcpServers
                : pkg.contributions.hooks,
            ).length > 0,
        );
        return degradedComponents.length ? { ...pkg, degradedComponents } : pkg;
      }),
      mcpServers: value.mcpServers,
      hookCatalog: value.hookCatalog,
    };
    if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024)
      throw new Error('Extension prepare response exceeds its size limit.');
    return result;
  }

  private state(
    command: ManagedExtensionApplyCommand,
  ): ManagedExtensionRuntimeState {
    return {
      state: 'active',
      executionMode: this.dependencies.executionMode,
      revision: command.expectedRevision + 1,
      extensions: command.extensions,
      operationId: command.operationId,
    };
  }

  // 【補足】ディスク上の準備済み操作ファイルを読み、所有者ジャーナル ID・操作 ID・ピン（pin）の一致、
  // assetRoot がキャッシュディレクトリ直下の `<digest>-...` であることを検証してから返す。
  // ファイルが無ければ undefined（未準備）。改ざんされたファイルから任意パスを使わせないための検査。
  private async loadPrepared(
    sessionId: string,
    operationId: string,
  ): Promise<Prepared | undefined> {
    try {
      const value = JSON.parse(
        await fs.readFile(this.operationPath(sessionId, operationId), 'utf8'),
      ) as Prepared;
      if (
        value.ownerJournalId !==
        (this.dependencies.ownerJournalId ?? 'in-memory')
      )
        throw new Error('Original extension owner journal is unavailable.');
      const command = parseManagedExtensionApplyCommand(value.command);
      if (
        command.operationId !== operationId ||
        !Array.isArray(value.packages) ||
        value.packages.length !== command.extensions.length
      )
        throw new Error('Invalid prepared extension receipt.');
      const pins = parseManagedExtensionPins(
        value.packages.map((pkg) => pkg.pin),
      );
      if (JSON.stringify(pins) !== JSON.stringify(command.extensions))
        throw new Error('Prepared extension pins conflict.');
      for (const pkg of value.packages) {
        if (
          typeof pkg.assetRoot !== 'string' ||
          path.dirname(pkg.assetRoot) !== this.cache.directory ||
          !path.basename(pkg.assetRoot).startsWith(`${pkg.pin.packageDigest}-`)
        )
          throw new Error('Invalid prepared extension asset root.');
      }
      this.preparedView(value);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  // 【補足】状態ファイル群のパス。セッション ID・操作 ID は SHA-256 でハッシュ化してファイル名にする
  // （任意文字列をそのままファイル名にしないため）。
  // - statePath: sessions/<hash>.json（確定した構成コマンド）
  // - pendingPath: <statePath>.pending（有効化途中の印）
  // - operationPath: <statePath>.<opHash>.prepared（準備結果）。'.stopped' を足すと停止証明。
  private operationPath(sessionId: string, operationId: string): string {
    return `${this.statePath(sessionId)}.${createHash('sha256').update(operationId).digest('hex')}.prepared`;
  }

  private statePath(sessionId: string): string {
    return path.join(
      this.dependencies.directory,
      'sessions',
      `${createHash('sha256').update(sessionId).digest('hex')}.json`,
    );
  }

  private pendingPath(sessionId: string): string {
    return `${this.statePath(sessionId)}.pending`;
  }

  private preparedKey(sessionId: string, operationId: string): string {
    return `${sessionId}\0${operationId}`;
  }

  private async requireSession(sessionId: string): Promise<void> {
    if (!sessionId || !(await this.dependencies.admitted(sessionId)))
      throw new Error('Extension Session is unavailable.');
  }

  // 【補足】セッション単位の排他制御。既に処理中なら待たずに即エラーにする（キューイングしない）。
  // JavaScript はシングルスレッドなので、has → add の間に他の処理が割り込むことはない。
  // `<T>` はジェネリクスで、work が返す値の型をそのまま返す。
  private async lock<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(sessionId))
      throw new Error('Extension Session configuration is changing.');
    this.busy.add(sessionId);
    try {
      await this.requireSession(sessionId);
      return await work();
    } finally {
      this.busy.delete(sessionId);
    }
  }
}

export function registerManagedExtensionRuntimeRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity & {
    readonly tenantId: string;
    readonly workspaceId: string;
  },
  runtime: ManagedExtensionRuntime,
): void {
  // 【補足】2 つのルートを登録する。どちらもキャッシュ禁止とランタイム認証のミドルウェアを通す。
  // (1) PUT .../packages/:digest — gzip のパッケージ本体をストリームのままキャッシュへアップロード
  //     （ダイジェスト照合は ManagedExtensionCache.upload() 側）。失敗は一律 400。
  // (2) POST .../extensions — JSON（最大 512 KiB）の構成操作。ボディのキー集合、protocolVersion、
  //     sessionKey（テナント/ワークスペースがこのワーカーと一致、sessionId は英数字等 1〜128 文字）を検証後、
  //     bindSession() を呼び、operation.kind に応じて prepare / skill 操作 / activate / reconcile /
  //     status / asset-read / asset-glob に振り分ける（旧名 'prepare' と新名 'extension-prepare' の両方を受理）。
  //     エラーは 409 で、スキル関連の既知コードはそのまま、それ以外は
  //     'managed_extension_configuration_unavailable' に丸める（内部情報を漏らさないため【推測】）。
  app.put(
    MANAGED_EXTENSION_UPLOAD_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    async (req, res) => {
      try {
        if (req.headers['content-type'] !== 'application/gzip')
          throw new Error('Invalid package content type.');
        await runtime.cache.upload(String(req.params['digest']), req);
        res.json({ protocolVersion: 1, packageDigest: req.params['digest'] });
      } catch {
        res.status(400).json({ code: 'managed_extension_package_invalid' });
      }
    },
  );
  app.post(
    MANAGED_EXTENSION_RUNTIME_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(512 * 1024),
    async (req, res) => {
      try {
        const body = req.body as Record<string, unknown>;
        if (
          !body ||
          ![
            'contextBinding,operation,protocolVersion,sessionKey',
            'contextBinding,operation,protocolVersion,runtimeSessionId,sessionKey',
          ].includes(Object.keys(body).sort().join(',')) ||
          body['protocolVersion'] !== 1 ||
          (body['runtimeSessionId'] !== undefined &&
            typeof body['runtimeSessionId'] !== 'string')
        )
          throw new Error('Invalid extension request.');
        const runtimeSessionId = body['runtimeSessionId'] as string | undefined;
        const sessionKey = body['sessionKey'] as Record<string, unknown>;
        if (
          !sessionKey ||
          Object.keys(sessionKey).sort().join(',') !==
            'sessionId,tenantId,workspaceId' ||
          sessionKey['tenantId'] !== identity.tenantId ||
          sessionKey['workspaceId'] !== identity.workspaceId ||
          typeof sessionKey['sessionId'] !== 'string' ||
          !/^[A-Za-z0-9._:-]{1,128}$/u.test(sessionKey['sessionId'])
        )
          throw new Error('Extension Session scope conflicts.');
        const sessionId = sessionKey['sessionId'];
        await runtime.bindSession(
          sessionId,
          runtimeSessionId,
          body['contextBinding'],
        );
        const operation = body['operation'] as Record<string, unknown>;
        let result: unknown;
        if (
          operation['kind'] === 'prepare' ||
          operation['kind'] === 'extension-prepare'
        ) {
          const control = operation as unknown as Extract<
            ManagedExtensionRuntimeControl,
            { kind: 'extension-prepare' }
          >;
          const parsed = parseManagedExtensionApplyCommand(control.command);
          if (
            control.kind === 'extension-prepare' &&
            (control.operationId !== parsed.operationId ||
              control.expectedRevision !== parsed.expectedRevision ||
              JSON.stringify(control.extensions) !==
                JSON.stringify(parsed.extensions))
          )
            throw new Error('Extension prepare identity conflicts.');
          result = await runtime.prepare(
            sessionId,
            parsed,
            control.kind === 'extension-prepare'
              ? {
                  toolProfile:
                    typeof operation['toolProfile'] === 'string'
                      ? operation['toolProfile']
                      : undefined,
                  packageManifests: operation['packageManifests'] as
                    | Readonly<Record<string, unknown>>
                    | undefined,
                  baseMcpServers: control.baseMcpServers,
                  baseHookCatalog: control.baseHookCatalog,
                  settings: operation['settings'] as
                    | Readonly<Record<string, Readonly<Record<string, string>>>>
                    | undefined,
                }
              : undefined,
          );
        } else if (
          typeof operation['kind'] === 'string' &&
          operation['kind'].startsWith('extension-skill-')
        ) {
          result = await runtime.skillControl(
            sessionId,
            parseManagedRuntimeSkillControl(operation),
          );
        } else if (
          (operation['kind'] === 'activate' ||
            operation['kind'] === 'extension-activate') &&
          typeof operation['operationId'] === 'string'
        )
          result = await runtime.activate(sessionId, operation['operationId']);
        else if (
          operation['kind'] === 'extension-reconcile' &&
          typeof operation['operationId'] === 'string' &&
          Number.isSafeInteger(operation['expectedRevision']) &&
          Number.isSafeInteger(operation['revision'])
        )
          result = await runtime.reconcile(
            sessionId,
            operation['operationId'],
            Number(operation['expectedRevision']),
            Number(operation['revision']),
          );
        else if (
          operation['kind'] === 'status' ||
          operation['kind'] === 'extension-status'
        )
          result =
            typeof operation['operationId'] === 'string'
              ? await runtime.operationStatus(
                  sessionId,
                  operation['operationId'],
                )
              : await runtime.status(sessionId);
        else if (
          (operation['kind'] === 'asset-read' ||
            operation['kind'] === 'extension-asset-read') &&
          Number.isSafeInteger(operation['revision']) &&
          typeof operation['extensionId'] === 'string' &&
          typeof operation['path'] === 'string'
        )
          result = await runtime.readAsset(
            sessionId,
            Number(operation['revision']),
            operation['extensionId'],
            operation['path'],
          );
        else if (
          (operation['kind'] === 'asset-glob' ||
            operation['kind'] === 'extension-asset-glob') &&
          Number.isSafeInteger(operation['revision']) &&
          typeof operation['extensionId'] === 'string' &&
          typeof operation['pattern'] === 'string'
        )
          result = await runtime.globAssets(
            sessionId,
            Number(operation['revision']),
            operation['extensionId'],
            operation['pattern'],
          );
        else throw new Error('Invalid extension operation.');
        if (
          typeof operation['operationId'] === 'string' &&
          String(operation['kind']).includes('asset-')
        )
          result = Array.isArray(result)
            ? { operationId: operation['operationId'], paths: result }
            : { ...(result as object), operationId: operation['operationId'] };
        res.json({
          protocolVersion: 1,
          sessionKey,
          ...(runtimeSessionId ? { runtimeSessionId } : {}),
          result,
        });
      } catch (error) {
        res.status(409).json({
          code:
            error instanceof Error &&
            [
              'source_changed',
              'skill_source_unavailable',
              'skill_source_busy',
              'skill_snapshot_unavailable',
              'skill_snapshot_capacity',
              'skill_snapshot_pending',
              'skill_snapshot_conflict',
              'skill_source_limit',
              'skill_candidate_limit',
            ].includes(error.message)
              ? error.message
              : 'managed_extension_configuration_unavailable',
        });
      }
    },
  );
}

// 【補足】セッションのツールプロファイル（権限の段階）に対して、拡張機能の寄与が許容範囲か検査する。
// - shell 系プロファイル（hosted-workspace-shell/*, team-lead/*）: MCP・シェル実行とも可。
// - hosted-workspace-mcp/1: MCP は可、ただしコマンド型 MCP（子プロセス起動）やシェル実行は不可。
// - それ以外: MCP 不可。コマンド型フック、command を持つ MCP、`!{...}` や !` を含むコマンドプロンプト
//   （プロンプト内シェル実行構文）があれば拒否。
// - エージェント定義のツールは、プロファイルで許される基本ツール（read 専用なら read_file/glob のみ）と
//   許可時の mcp__* に限られる。
// profile が undefined なら検査しない。
function validateExtensionToolProfile(
  value: ManagedPackageContributions,
  profile: string | undefined,
): void {
  if (profile === undefined) return;
  const shell =
    profile === 'hosted-workspace-shell/1' ||
    profile === 'hosted-workspace-shell/3' ||
    profile === 'hosted-workspace-shell/4' ||
    profile === 'hosted-workspace-team-lead/1' ||
    profile === 'hosted-workspace-team-lead/2';
  const mcp = shell || profile === 'hosted-workspace-mcp/1';
  if (!mcp && Object.keys(value.mcpServers).length)
    throw new Error('Session profile does not admit extension MCP.');
  if (
    !shell &&
    (JSON.stringify(value.hooks).includes('"type":"command"') ||
      Object.values(value.mcpServers).some(
        (recipe) => recipe && typeof recipe === 'object' && 'command' in recipe,
      ) ||
      value.commands.some((command) => /!\{|!`/u.test(command.prompt)))
  )
    throw new Error(
      'Session profile does not admit extension Shell execution.',
    );
  const base = ['read_file', 'glob'];
  if (profile !== 'hosted-workspace-read/1')
    base.push(
      'write_file',
      'edit',
      'list_directory',
      'grep_search',
      'todo_write',
    );
  if (shell) base.push('run_shell_command');
  for (const agent of value.agents)
    if (
      agent.tools?.some(
        (tool) => !base.includes(tool) && !(mcp && tool.startsWith('mcp__')),
      )
    )
      throw new Error('Extension agent tools exceed the Session profile.');
}

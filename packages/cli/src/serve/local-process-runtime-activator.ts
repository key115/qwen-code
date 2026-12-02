/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  ProcessRegistry,
  ProcessExitError,
  type TrackedChildProcess,
} from '@qwen-code/acp-bridge';
import {
  MANAGED_RUNTIME_STARTUP_MS,
  ManagedRuntimeReleasedError,
  type ManagedRuntimeEndpoint,
  type ManagedRuntimeScope,
  type ManagedRuntimeUse,
  type ManagedWorkerBoot,
} from './managed-runtime-activator.js';
import { ManagedRuntimeProviderError } from './managed-runtime-provider-error.js';
import type { WorkspaceRuntime } from './workspace-registry.js';

// 【補足】このファイルの役割: Hosted Runtime（ホスト型ランタイム）用のワーカーを、ローカルの
// 子プロセスとして起動・再利用・停止する ManagedRuntimeActivator 実装。
// - ワークスペース（テナント ID + ワークスペース ID + cwd）ごとに 1 つの「世代（Generation）」＝
//   ワーカープロセスを持ち、同時稼働数の上限（maxWorkers、既定 4）に達していると最も古いアイドルな
//   世代を追い出す（アイドルな世代が無ければ容量不足として拒否）。
// - 子プロセスとは IPC で boot メッセージを送り、ready ハンドシェイク（127.0.0.1 の HTTP URL）を受け取る。
// - 停止時はプロセスツリーを終了させ、出力ディレクトリを削除する。
// 型・定数は managed-runtime-activator.ts に定義。現時点（下の JSDoc 参照）では本番の呼び出し元は無く、
// local-process-runtime-activator.test.ts からのみ使われている。

// 【補足】生成オプション。stateDir: ワーカー出力の親ディレクトリ、cliEntry: ワーカーが起動する CLI
// エントリー、launcher: node に渡す起動引数、env: 元となる環境変数、maxWorkers: 同時ワーカー数の上限、
// startupMs: 起動期限、log: 構造化ログ出力関数。
export interface LocalProcessRuntimeActivatorOptions {
  readonly stateDir: string;
  readonly cliEntry: string;
  readonly launcher: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly maxWorkers?: number;
  readonly startupMs?: number;
  readonly log: (event: string, fields: Record<string, unknown>) => void;
}
// 【補足】ワーカープロセス 1 つ分（1 世代）の状態。
// - key: ワークスペースを識別するキー、boot: ワーカーに送る起動情報（leaseId・epoch・token など）
// - controller: この世代を中断するための AbortController（停止時に abort される）
// - uses: 現在の利用ハンドルの集合（Symbol で識別）、operations: 実行中の操作数
// - exited / resolveExit / rejectExit: 停止完了を外部に知らせる Promise とその解決関数
// - endpoint: 起動完了で解決される接続先、ready: ハンドシェイク完了済みか
// - retiring: 引退中（新規利用を受け付けず、利用者が 0 になれば停止）
// - lastUsed: 追い出し対象選定（LRU）用の最終利用時刻
interface Generation {
  readonly key: string;
  readonly scope: ManagedRuntimeScope;
  readonly boot: ManagedWorkerBoot;
  readonly controller: AbortController;
  readonly uses: Set<symbol>;
  readonly exited: Promise<void>;
  readonly resolveExit: () => void;
  readonly rejectExit: (error: unknown) => void;
  endpoint: Promise<ManagedRuntimeEndpoint>;
  child?: ChildProcess;
  tracked?: TrackedChildProcess;
  stop?: Promise<void>;
  ready: boolean;
  retiring: boolean;
  operations: number;
  lastUsed: number;
  readonly startedAt: number;
}

// 【補足】ワーカーに渡す環境変数を許可リスト方式で絞り込む。PATH・HOME・一時ディレクトリ・ロケール・
// プロキシ・CA 証明書・QWEN_HOME など最小限だけを通し、API キー等の秘密を含み得るその他の変数は
// 渡さない（セキュリティ上の設計）。QWEN_HOME と信頼済みフォルダー設定パスは、ワーカーの cwd が
// 異なっても同じ場所を指すよう絶対パスに解決する。
export function managedWorkerEnvironment(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  // Windows environment variable names are case-insensitive; match loosely so
  // e.g. "Path"/"SYSTEMROOT" still reach the worker.
  // Windows の環境変数名は大文字小文字を区別しないので、緩く（i フラグで）照合し、
  // "Path" や "SYSTEMROOT" のような表記もワーカーに届くようにする。
  for (const [key, value] of Object.entries(source)) {
    if (
      /^(PATH|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|LANG|LC_[A-Z_]+|TZ|WSL_INTEROP|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|QWEN_HOME|QWEN_CODE_TRUSTED_FOLDERS_PATH)$/i.test(
        key,
      )
    )
      result[key] = value;
  }
  for (const [key, value] of Object.entries(result)) {
    if (/^(QWEN_HOME|QWEN_CODE_TRUSTED_FOLDERS_PATH)$/i.test(key) && value)
      result[key] = path.resolve(value);
  }
  return result;
}

/**
 * Local-process ManagedRuntimeActivator for the Hosted Runtime worker fleet.
 *
 * Provisional surface: landed with the guarded Hosted Runtime foundations
 * (PR #12691) ahead of its consumer, the daemon-side gateway factory that
 * constructs it. Until that wiring lands, this class is exercised only by
 * its tests — treat the spawn/handshake contract as frozen pending the
 * follow-up integration.
 *
 * 日本語
 * Hosted Runtime のワーカー群向けの、ローカルプロセス版 ManagedRuntimeActivator。
 *
 * 暫定的な公開面: Hosted Runtime の保護付き基盤（PR #12691）と一緒に、その利用者（これを生成する
 * デーモン側のゲートウェイファクトリ）より先に取り込まれた。その接続が入るまでは、このクラスは
 * テストからしか実行されない。後続の統合までは、起動/ハンドシェイクの契約を凍結されたものとして扱うこと。
 * 【補足】主な状態:
 * - incarnation: このアクティベーター（ゲートウェイ）インスタンス固有の ID。ワーカーの ready 応答と照合する。
 * - registry: 子プロセスを追跡する ProcessRegistry（acp-bridge パッケージ）。プロセスツリーごと終了できる。
 * - generations: キー → 世代、epochs: キー → 直近のエポック番号（同じワークスペースでの再起動ごとに増える）
 * - draining / revoked / reloading: 新規利用を拒否するワークスペースの集合（排出中・失効・再読み込み中）
 * - pendingStops / firstCleanupFailure: close() で全停止完了を待ち、最初の後片付け失敗を報告するため
 */
export class LocalProcessRuntimeActivator {
  private readonly incarnation = randomUUID();
  private readonly registry = new ProcessRegistry();
  private readonly generations = new Map<string, Generation>();
  private readonly epochs = new Map<string, number>();
  private firstCleanupFailure?: unknown;
  private readonly pendingStops = new Set<Promise<void>>();
  private readonly draining = new Set<WorkspaceRuntime>();
  private readonly revoked = new Set<WorkspaceRuntime>();
  private readonly reloading = new Set<WorkspaceRuntime>();
  private closed = false;
  private closePromise?: Promise<void>;

  constructor(private readonly options: LocalProcessRuntimeActivatorOptions) {}

  // 【補足】ランタイムの利用ハンドルを返す。処理の流れ:
  // 1) スコープからキーを作り、閉鎖済み・排出中・失効・再読み込み中・引退中・別ランタイム実体の場合は
  //    「利用不可」ハンドルを返す（endpoint が reject される）
  // 2) 既存世代が無ければ容量を確認（上限超過なら拒否、上限ちょうどなら最も古いアイドル世代を追い出す）、
  //    エポックを進めて新しい世代を作り start() で非同期にワーカーを起動する
  // 3) 既存世代があれば再利用（ログに 'reuse'）
  // 4) 利用 ID を登録し、endpoint / signal / exited / release / beginOperation を持つハンドルを返す。
  //    既に ready な世代を再利用する場合は、準備の期限（deadline）を今から計算し直して付ける。
  activate(scope: ManagedRuntimeScope): ManagedRuntimeUse {
    const key = JSON.stringify([
      scope.tenantId,
      scope.runtime.workspaceId,
      scope.runtime.workspaceCwd,
    ]);
    let generation = this.generations.get(key);
    if (
      this.closed ||
      this.draining.has(scope.runtime) ||
      this.revoked.has(scope.runtime) ||
      this.reloading.has(scope.runtime) ||
      generation?.retiring ||
      (generation && generation.scope.runtime !== scope.runtime)
    ) {
      return this.unavailable('managed_runtime_unavailable');
    }
    if (!generation) {
      const limit = this.options.maxWorkers ?? 4;
      // A generation whose cleanup failed is retained in the map (stop()
      // rethrows a non-ProcessExitError terminate rejection before the
      // delete), so the map count is the figure that diverges upward.
      // 後片付けに失敗した世代はマップに残る（stop() は ProcessExitError 以外の terminate 失敗を、
      // delete より前に再送出する）ので、上方向にずれるのはマップの件数の方である。
      // 【補足】そのため件数が上限を「超えて」いる場合は追い出しも試みずに容量不足として拒否する。
      const admitted = this.generations.size;
      let eviction: Promise<void> | undefined;
      if (admitted > limit)
        return this.unavailable('managed_runtime_capacity_exhausted');
      if (admitted >= limit) {
        const idle = [...this.generations.values()]
          .filter((g) => !g.retiring && g.uses.size === 0 && g.operations === 0)
          .sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (!idle)
          return this.unavailable('managed_runtime_capacity_exhausted');
        eviction = this.stop(
          idle,
          new ManagedRuntimeReleasedError('Managed Runtime evicted.'),
        );
      }
      const epoch = (this.epochs.get(key) ?? 0) + 1;
      this.epochs.set(key, epoch);
      const leaseId = randomUUID();
      // 【補足】外部から resolve/reject できる Promise（いわゆる deferred）を作る。
      // `void exited.catch(() => {})` は、誰も待っていない状態で reject されても
      // 「未処理の Promise 拒否（unhandled rejection）」でプロセスが落ちないようにするための定型句。
      let resolveExit!: () => void;
      let rejectExit!: (error: unknown) => void;
      const exited = new Promise<void>((resolve, reject) => {
        resolveExit = resolve;
        rejectExit = reject;
      });
      void exited.catch(() => {});
      generation = {
        key,
        scope,
        boot: {
          type: 'boot',
          cliEntry: this.options.cliEntry,
          version: 1,
          gatewayIncarnation: this.incarnation,
          leaseId,
          epoch,
          tenantId: scope.tenantId,
          workspaceId: scope.runtime.workspaceId,
          workspaceCwd: scope.runtime.workspaceCwd,
          token: randomBytes(32).toString('hex'),
          outputRoot: path.join(this.options.stateDir, 'workers', leaseId),
        },
        controller: new AbortController(),
        uses: new Set(),
        exited,
        resolveExit,
        rejectExit,
        endpoint: Promise.resolve(undefined as never),
        ready: false,
        retiring: false,
        operations: 0,
        lastUsed: Date.now(),
        startedAt: Date.now(),
      };
      // 【補足】`undefined as never` は start() が代入するまでの仮の値。setMaxListeners(0, …) は
      // 多数の利用者が同じ signal を購読しても MaxListenersExceeded 警告を出さないようにする。
      // 起動に失敗したら（endpoint が reject されたら）その世代を停止する。
      setMaxListeners(0, generation.controller.signal);
      this.generations.set(key, generation);
      const active = generation;
      active.endpoint = this.start(active, eviction);
      void active.endpoint.catch((error) => {
        void this.stop(
          active,
          error instanceof Error
            ? error
            : new Error('Managed Runtime startup failed.'),
        ).catch(() => {});
      });
    } else this.log(generation, 'reuse');
    const active = generation;
    const id = Symbol('runtime-use');
    active.uses.add(id);
    let released = false;
    const prepareDeadline = active.ready
      ? Date.now() + (this.options.startupMs ?? MANAGED_RUNTIME_STARTUP_MS)
      : undefined;
    return {
      endpoint: active.endpoint.then((endpoint) =>
        prepareDeadline === undefined
          ? endpoint
          : { ...endpoint, deadline: prepareDeadline },
      ),
      signal: active.controller.signal,
      exited: active.exited,
      // 【補足】release: 利用終了。冪等（2 回目以降は無視）。最後の利用者が抜けたとき、引退中であるか、
      // 起動が完了しないまま 'completed' 以外の理由で終わった場合はワーカーを停止する。
      // 正常に起動済みの世代はアイドルのまま残し、次回の activate() で再利用する。
      release: (reason) => {
        if (released) return;
        released = true;
        active.uses.delete(id);
        active.lastUsed = Date.now();
        if (
          active.uses.size === 0 &&
          (active.retiring || (!active.ready && reason !== 'completed'))
        ) {
          void this.stop(
            active,
            new ManagedRuntimeReleasedError('Managed Runtime use ended.'),
          ).catch(() => {});
        }
      },
      // 【補足】beginOperation: 操作開始を記録し、終了時に呼ぶ関数を返す。certain=true なら正常に
      // 完了扱い（操作数を減らす）。certain=false（結果が不確定）なら世代を引退扱いにし、操作数は
      // 減らさない（＝アイドル扱いにならず追い出し対象外）。利用者が 0 なら直ちに停止して封じ込める。
      beginOperation: () => {
        active.controller.signal.throwIfAborted();
        active.operations++;
        let state: 'active' | 'uncertain' | 'finished' = 'active';
        return (certain) => {
          if (state === 'finished') return;
          if (certain) {
            state = 'finished';
            active.operations--;
          } else {
            state = 'uncertain';
            active.retiring = true;
          }
          if (active.retiring && active.uses.size === 0)
            void this.stop(
              active,
              new ManagedRuntimeReleasedError(
                'Managed Runtime uncertain execution contained.',
              ),
            ).catch(() => {});
        };
      },
    };
  }

  // 【補足】以下はワークスペース単位の制御:
  // - beginDrain / cancelDrain: 排出（drain）中は新規利用を拒否（既存ワーカーは止めない）
  // - workspaceActivity: そのワークスペースの利用数＋実行中操作数の合計（排出完了の判定用）
  // - revokeWorkspace: 失効させ、全ワーカーを停止（以後の利用も拒否し続ける）
  // - reloadWorkspace / completeReload: 再読み込みの間だけ利用を拒否し、全ワーカーを停止
  beginDrain(runtime: WorkspaceRuntime): void {
    this.draining.add(runtime);
  }
  cancelDrain(runtime: WorkspaceRuntime): void {
    this.draining.delete(runtime);
  }
  workspaceActivity(runtime: WorkspaceRuntime): number {
    return [...this.generations.values()]
      .filter((g) => g.scope.runtime === runtime)
      .reduce((n, g) => n + g.uses.size + g.operations, 0);
  }
  revokeWorkspace(runtime: WorkspaceRuntime): Promise<void> {
    this.revoked.add(runtime);
    return this.stopWorkspace(runtime);
  }
  reloadWorkspace(runtime: WorkspaceRuntime): Promise<void> {
    this.reloading.add(runtime);
    return this.stopWorkspace(runtime);
  }
  completeReload(runtime: WorkspaceRuntime): void {
    this.reloading.delete(runtime);
  }
  private async stopWorkspace(runtime: WorkspaceRuntime): Promise<void> {
    await Promise.all(
      [...this.generations.values()]
        .filter((g) => g.scope.runtime === runtime)
        .map((g) =>
          this.stop(
            g,
            new ManagedRuntimeReleasedError(
              'Managed Runtime workspace invalidated.',
            ),
          ),
        ),
    );
  }
  // 【補足】全ワーカーを停止してアクティベーターを閉じる。`??=` は「未設定のときだけ代入」で、
  // 何度呼ばれても同じ Promise を返す（冪等）。後片付けに失敗していれば最初の失敗を投げる。
  close(): Promise<void> {
    this.closed = true;
    this.closePromise ??= (async () => {
      const stops = [...this.generations.values()].map((g) =>
        this.stop(
          g,
          new ManagedRuntimeReleasedError('Managed Runtime Gateway stopped.'),
        ),
      );
      // A stop whose generation already left the map (the slot is freed
      // before the fallible rm) is awaited by nobody else; pendingStops is.
      // 世代が既にマップから外れている停止処理（失敗し得る rm より前に枠を解放するため）は
      // 他の誰も待たないが、pendingStops には含まれているのでここで待つ。
      await Promise.allSettled([...stops, ...this.pendingStops]);
      // A recorded cleanup failure outranks the registry's aggregate: both
      // describe the same teardown, and the recorded one is the cause.
      // Cleanup failures that settled before close() was called are not in
      // the map anymore, so the rejection is instance state, not membership.
      //
      // 日本語
      // 記録済みの後片付け失敗は、レジストリがまとめて返すエラーより優先する: 両者は同じ後片付けを
      // 表しており、記録済みの方が原因だからである。close() 呼び出し前に確定した後片付け失敗はもう
      // マップに無いので、拒否の判断はマップの所属ではなくインスタンスの状態（firstCleanupFailure）で行う。
      await this.registry.shutdown().catch((error: unknown) => {
        if (this.firstCleanupFailure === undefined) throw error;
      });
      if (this.firstCleanupFailure !== undefined)
        throw this.firstCleanupFailure;
    })();
    return this.closePromise;
  }
  // 【補足】プロセス終了直前など、非同期処理を待てない場面で全子プロセスを同期的に強制終了する。
  killAllSync(): void {
    this.closed = true;
    this.registry.killAllSync();
  }

  // 【補足】利用不可を表すハンドルを返す。endpoint は再試行可能（第 3 引数 true）な
  // ManagedRuntimeProviderError で reject され、他のメソッドは何もしない。
  private unavailable(
    code: 'managed_runtime_capacity_exhausted' | 'managed_runtime_unavailable',
  ): ManagedRuntimeUse {
    this.options.log(code, {});
    const endpoint = Promise.reject<ManagedRuntimeEndpoint>(
      new ManagedRuntimeProviderError(
        code,
        'Managed Runtime cannot accept a new use.',
        true,
      ),
    );
    void endpoint.catch(() => {});
    return {
      endpoint,
      signal: new AbortController().signal,
      exited: Promise.resolve(),
      release: () => {},
      beginOperation: () => () => {},
    };
  }
  // 【補足】ワーカー起動の本体。処理の流れ:
  // 1) 追い出し中の世代があればその停止を待つ → 出力ディレクトリを 0o700（所有者のみ）で作成
  // 2) ProcessRegistry に枠を予約し、node（process.execPath）を launcher 引数で起動。stdio は
  //    stdout/stderr をパイプ、4 番目を 'ipc'（親子間メッセージ通信）にする
  // 3) IPC で boot メッセージを送り、ready 応答を待つ。応答の各フィールド（version・leaseId・epoch・
  //    incarnation・ワークスペース・テナント）が boot と一致し、URL が `http://127.0.0.1:<port>/` の形で
  //    あることを厳密に検証する（ワーカーが外部ホストを指させないため）
  // 4) タイムアウト・中断・起動エラー・途中終了のいずれかで reject
  // 5) 成功したら ready=true にして endpoint（URL・boot・deadline）を返す
  private async start(
    g: Generation,
    eviction?: Promise<void>,
  ): Promise<ManagedRuntimeEndpoint> {
    const deadline =
      g.startedAt + (this.options.startupMs ?? MANAGED_RUNTIME_STARTUP_MS);
    await eviction;
    g.controller.signal.throwIfAborted();
    await mkdir(g.boot.outputRoot, { recursive: true, mode: 0o700 });
    g.controller.signal.throwIfAborted();
    if (Date.now() >= deadline)
      throw new Error('Managed Runtime startup timed out.');
    let endpointUrl: string | undefined;
    const reservation = this.registry.reserve();
    try {
      const child = spawn(process.execPath, [...this.options.launcher], {
        cwd: g.boot.workspaceCwd,
        env: managedWorkerEnvironment(this.options.env),
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      g.child = child;
      g.tracked = reservation.attach(child, { ownsProcessTree: true });
      // Drain without echoing arbitrary worker output (which may contain secrets).
      // ワーカーの任意の出力（秘密を含み得る）は表示せず、読み捨てるだけにする。
      // 【補足】パイプを読まずに放置するとバッファが詰まって子プロセスが停止するため、resume() で読み流す。
      child.stdout?.resume();
      child.stderr?.resume();
      child.once('exit', () => {
        if (!g.retiring)
          void this.stop(
            g,
            new Error('Managed Runtime worker exited unexpectedly.'),
          ).catch(() => {});
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => done(new Error('Managed Runtime startup timed out.')),
          Math.max(0, deadline - Date.now()),
        );
        const aborted = () => done(g.controller.signal.reason);
        const error = () =>
          done(new Error('Managed Runtime worker could not start.'));
        const exited = () =>
          done(new Error('Managed Runtime worker exited during startup.'));
        const message = (value: unknown) => {
          const ready = value as Partial<Omit<ManagedWorkerBoot, 'type'>> & {
            type?: string;
            url?: unknown;
          };
          if (
            ready?.type !== 'ready' ||
            ready.version !== 1 ||
            ready.leaseId !== g.boot.leaseId ||
            ready.epoch !== g.boot.epoch ||
            ready.gatewayIncarnation !== this.incarnation ||
            ready.workspaceId !== g.boot.workspaceId ||
            ready.workspaceCwd !== g.boot.workspaceCwd ||
            ready.tenantId !== g.boot.tenantId ||
            typeof ready.url !== 'string'
          )
            return done(
              new Error(
                'Managed Runtime worker returned an invalid handshake.',
              ),
            );
          let url: URL;
          try {
            url = new URL(ready.url);
          } catch {
            done(new Error('Managed Runtime worker returned an invalid URL.'));
            return;
          }
          if (
            url.protocol !== 'http:' ||
            url.hostname !== '127.0.0.1' ||
            !url.port ||
            url.username ||
            url.password ||
            url.pathname !== '/' ||
            url.search ||
            url.hash
          )
            return done(
              new Error('Managed Runtime worker returned an invalid endpoint.'),
            );
          endpointUrl = url.origin;
          done();
        };
        const done = (error?: unknown) => {
          clearTimeout(timer);
          g.controller.signal.removeEventListener('abort', aborted);
          child.removeListener('message', message);
          child.removeListener('error', errorHandler);
          child.removeListener('exit', exited);
          if (error) reject(error);
          else resolve();
        };
        const errorHandler = error;
        child.on('message', message);
        child.once('error', errorHandler);
        child.once('exit', exited);
        g.controller.signal.addEventListener('abort', aborted, { once: true });
        if (g.controller.signal.aborted) aborted();
        else
          child.send(g.boot, (err) => {
            if (err) error();
          });
      });
      g.controller.signal.throwIfAborted();
      g.ready = true;
      this.log(g, 'started');
      return { url: endpointUrl!, boot: g.boot, deadline };
    } finally {
      reservation.cancel();
    }
  }
  // 【補足】世代の停止。何度呼ばれても同じ Promise を返す（g.stop に保存）。
  // 1) 引退扱いにして controller を abort（利用者の signal に通知）
  // 2) 起動処理の完了を待ってからプロセスツリーを終了（ProcessExitError は「既に終了済み」として許容）
  // 3) マップから外し、出力ディレクトリを削除して exited を解決
  // 失敗時は exited を reject し、最初の失敗を firstCleanupFailure に記録して再送出する。
  private stop(g: Generation, reason: Error): Promise<void> {
    if (g.stop) return g.stop;
    g.retiring = true;
    g.controller.abort(reason);
    g.stop = (async () => {
      await g.endpoint.catch(() => {});
      if (g.tracked) {
        try {
          await g.tracked.terminate();
        } catch (error) {
          if (!(error instanceof ProcessExitError)) throw error;
          this.log(g, 'terminated');
        }
      }
      // The tree is proven down past this point, so the slot can go even
      // when the rm below fails. A non-ProcessExitError terminate
      // rejection leaves the entry — and with it `retiring`, the capacity
      // count and workspaceActivity() — intact.
      //
      // 日本語
      // ここまで来ればプロセスツリーの停止は確認済みなので、下の rm が失敗しても枠は解放してよい。
      // ProcessExitError 以外の terminate 失敗の場合はエントリーが残り、それに伴い `retiring`、
      // 容量のカウント、workspaceActivity() もそのまま保たれる。
      if (this.generations.get(g.key) === g) this.generations.delete(g.key);
      await rm(g.boot.outputRoot, { recursive: true, force: true });
      this.log(g, 'released');
      g.resolveExit();
    })().catch((error) => {
      g.rejectExit(error);
      this.log(g, 'cleanup_failed');
      this.firstCleanupFailure ??= error;
      throw error;
    });
    const pending = g.stop.catch(() => {});
    this.pendingStops.add(pending);
    void pending.finally(() => this.pendingStops.delete(pending));
    return g.stop;
  }
  private log(g: Generation, event: string): void {
    this.options.log(event, {
      workspaceId: g.boot.workspaceId,
      generation: g.boot.epoch,
      elapsedMs: Date.now() - g.startedAt,
      pid: g.child?.pid,
    });
  }
}

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンが起動する ACP 子プロセス（エージェントプロセス等）を登録・追跡し、
// シャットダウン時に「子孫プロセスまで含めて確実に終了させ、その終了を証明する」ためのレジストリ。
// - ProcessRegistry: 予約（reserve）→ spawn → 登録（attach）の 2 段階で同時起動数を正確に数え、
//   shutdown()（非同期・猶予あり）/ killAllSync()（同期・即 SIGKILL）で全子プロセスを終了させる。
// - TrackedChild: 1 つの子プロセスの追跡。ownsProcessTree=true なら POSIX ではプロセスグループ（pgid）
//   単位で SIGTERM → 猶予 → SIGKILL を送り、`ps` でプロセス表を取得して子孫のグループも把握する。
//   Windows では `taskkill /f /t` でツリーごと終了させる。
// 主な利用者: packages/acp-bridge/src/spawnChannel.ts（ACP チャネル起動）、
// packages/cli/src/serve/local-process-runtime-activator.ts / managed-runtime-session-worker.ts、
// packages/cli/src/external-agents/acp-subagent-executor.ts。レジストリ本体は
// packages/cli/src/serve/run-qwen-serve.ts で生成され、終了処理で shutdown / killAllSync が呼ばれる。

import {
  execFile,
  spawnSync,
  type ChildProcess,
  type ExecFileOptionsWithStringEncoding,
} from 'node:child_process';
import type { AcpChannelExitInfo } from './channel.js';

// 【補足】タイミング・上限の定数:
// - TERM_GRACE_MS: SIGTERM 送信後、SIGKILL に格上げするまでの猶予（5 秒）
// - EXIT_DEADLINE_MS: 終了処理全体の期限（10 秒）。超えたらエラーにする
// - PROCESS_QUERY_*: `ps` 実行のタイムアウトと出力バッファ上限
// - PROCESS_POLL_MS / PROCESS_STATE_POLL_MS: グループ生存確認 / ps による状態確認のポーリング間隔
// - MAX_OWNED_PROCESSES / MAX_OWNERSHIP_DEPTH: 子孫探索で辿るプロセス数・深さの上限（暴走防止）
// - POSIX_PS / WINDOWS_TASKKILL: PATH に依存せず絶対パスで実行する（PATH 改ざん対策と推測【推測】）
const TERM_GRACE_MS = 5_000;
const EXIT_DEADLINE_MS = 10_000;
const PROCESS_QUERY_TIMEOUT_MS = 2_000;
const PROCESS_QUERY_MAX_BUFFER = 8 * 1024 * 1024;
const PROCESS_POLL_MS = 50;
const PROCESS_STATE_POLL_MS = 250;
const MAX_OWNED_PROCESSES = 256;
const MAX_OWNERSHIP_DEPTH = 8;
const POSIX_PS = '/bin/ps';
const WINDOWS_TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;
const STRING_EXEC_OPTIONS: ExecFileOptionsWithStringEncoding = {
  encoding: 'utf8',
  maxBuffer: PROCESS_QUERY_MAX_BUFFER,
  timeout: PROCESS_QUERY_TIMEOUT_MS,
  windowsHide: true,
};

// 【補足】呼び出し側は instanceof ProcessExitError で「プロセスは確かに消えた」ケースを見分けられる。
/** A proven exit with a nonzero code or signal, not a failure to prove cleanup. （終了自体は確認できたが、終了コードが 0 以外かシグナルによる終了だったことを表す例外。後始末を証明できなかった失敗とは区別される） */
export class ProcessExitError extends Error {}

export interface ProcessAttachmentOptions {
  /**
   * The caller owns the complete process tree rooted at this child. POSIX
   * callers must spawn the child as an isolated process-group leader.
   *
   * 日本語
   * 呼び出し側が、この子プロセスを根とするプロセスツリー全体を所有する。POSIX の呼び出し側は
   * 子プロセスを独立したプロセスグループのリーダーとして起動しなければならない。
   * 【補足】実際の呼び出し側は spawn の `detached: process.platform !== 'win32'` でこれを満たしている
   * （detached にすると子は新しいプロセスグループのリーダーになり、pgid = pid となる）。
   */
  ownsProcessTree?: boolean;
}

// 【補足】attach() が返す、追跡中の子プロセスのハンドル。
// - exited: ルートプロセスが終了したら終了情報で resolve（spawn 失敗時は undefined）
// - registryReleased: レジストリから外れたら resolve（ツリー所有時は子孫グループまで消えた後）
// - terminate(): 猶予付きの終了処理 / killSync(): 同期的な強制終了
export interface TrackedChildProcess {
  readonly exited: Promise<AcpChannelExitInfo | undefined>;
  readonly registryReleased: Promise<void>;
  terminate(): Promise<void>;
  killSync(): void;
}

// 【補足】reserve() が返す予約。spawn 成功後に attach、spawn しなかった/失敗したら cancel する。
export interface ProcessReservation {
  attach(
    child: ChildProcess,
    options?: ProcessAttachmentOptions,
  ): TrackedChildProcess;
  cancel(): void;
}

// 【補足】`ps` 出力の 1 行分。terminal はゾンビ（Z）や消滅中（X）など、もう動かない状態かどうか。
interface ProcessRow {
  pgid: number;
  terminal: boolean;
}

// 【補足】ps 出力を解析したプロセス表。親 PID → 子 PID 一覧と、PID → 行情報の 2 つの索引を持つ。
interface ProcessTable {
  childrenByParent: Map<number, number[]>;
  rowsByPid: Map<number, ProcessRow>;
}

// 【補足】ルートから辿った子孫プロセスのスナップショット。
// groups: 子孫が属するプロセスグループ ID の集合 / rootIsGroupLeader: ルートが自分のグループのリーダーか /
// rootSeen: ps 結果にルートがいたか / truncated: 上限（数・深さ）で探索を打ち切ったか
interface OwnershipSnapshot {
  groups: Set<number>;
  rootIsGroupLeader: boolean;
  rootSeen: boolean;
  truncated: boolean;
}

// 【補足】子プロセスのレジストリ本体。reservations は未 attach の予約トークン（Symbol で一意化）、
// children は attach 済みの追跡対象。draining になると新規予約を拒否し、後から attach されたものは即終了させる。
export class ProcessRegistry {
  private readonly reservations = new Set<symbol>();
  private readonly children = new Set<TrackedChild>();
  private draining = false;
  private shutdownPromise: Promise<void> | undefined;

  // 【補足】起動前に枠を予約する。spawn より前に同期的にトークンを追加するので、並行する 2 つの起動が
  // 互いの予約を committedProcessCount で見ることができる（同時起動数の上限判定に使う。spawnChannel.ts 参照）。
  // 返す attach/cancel は settled フラグでどちらか一方・一度だけ有効にしている。
  reserve(): ProcessReservation {
    if (this.draining) {
      throw new Error('ACP process registry is draining');
    }
    const token = Symbol('acp-child');
    this.reservations.add(token);
    let settled = false;
    return {
      attach: (child, options) => {
        if (settled || !this.reservations.delete(token)) {
          throw new Error('ACP process reservation is no longer active');
        }
        settled = true;
        const tracked = new TrackedChild(
          child,
          options?.ownsProcessTree === true,
          () => {
            this.children.delete(tracked);
          },
        );
        this.children.add(tracked);
        // 【補足】予約後〜attach 前にシャットダウンが始まっていたら、登録直後に終了させる。
        // `void` は Promise を意図的に待たないことを示す（未処理 reject は catch で握りつぶす）。
        if (this.draining) void tracked.terminate().catch(() => {});
        return tracked;
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        this.reservations.delete(token);
      },
    };
  }

  // 【補足】全子プロセスを猶予付きで並行終了させる。2 回目以降の呼び出しは同じ Promise を返す（冪等）。
  // Promise.allSettled で全員の終了を待ち、失敗があれば AggregateError（複数エラーをまとめる例外）で通知する。
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.draining = true;
    this.shutdownPromise = Promise.allSettled(
      [...this.children].map((child) => child.terminate()),
    ).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length > 0) {
        throw new AggregateError(failures, 'ACP child process shutdown failed');
      }
    });
    return this.shutdownPromise;
  }

  // 【補足】同期的に全子プロセスを SIGKILL する。プロセス終了直前（exit ハンドラ等）など await できない
  // 場面で使う。ツリー所有の子がいれば、同期版の ps で 1 回だけプロセス表を取って全員で共有する
  // （取得失敗時は null を渡し、各子は既知のグループだけを kill する）。
  killAllSync(): void {
    this.draining = true;
    let processTable: ProcessTable | null | undefined;
    if (
      process.platform !== 'win32' &&
      [...this.children].some((child) => child.needsProcessTreeSnapshot)
    ) {
      try {
        processTable = parseProcessTable(queryProcessTableSync());
      } catch {
        processTable = null;
      }
    }
    for (const child of this.children) child.killSync(processTable);
  }

  get activeProcessCount(): number {
    return this.children.size;
  }

  /**
   * Children this registry has committed to: attached ones plus reservations
   * that have not attached yet. Larger than {@link activeProcessCount}, and
   * the right figure for admission — `reserve()` inserts its token
   * synchronously before `spawn()`, so two racing spawns each see the other
   * here, while neither is visible in `activeProcessCount` until its child is
   * attached.
   *
   * A direct child leaves this count when its root exits. A tree-owned child
   * under explicit teardown remains committed until its known tree is gone,
   * so a channel swap includes memory still held by descendants.
   *
   * 日本語
   * このレジストリが引き受けた子プロセスの数: attach 済みのものに、まだ attach していない予約を加えたもの。
   * {@link activeProcessCount} より大きく、受け入れ判定（admission）にはこちらが正しい値である —
   * `reserve()` は `spawn()` より前に同期的にトークンを入れるので、競合する 2 つの spawn はここで
   * 互いを見ることができるが、`activeProcessCount` では子が attach されるまでどちらも見えない。
   *
   * 直接の子（ツリー非所有）はルートが終了した時点でこの数から外れる。明示的な終了処理中のツリー所有の子は、
   * 把握しているツリーが消えるまで計上されたままなので、チャネルの入れ替え時にも子孫がまだ保持している
   * メモリが勘定に含まれる。
   */
  get committedProcessCount(): number {
    return this.children.size + this.reservations.size;
  }
}

// 【補足】1 つの子プロセスの追跡と終了処理を担う内部クラス。主な状態:
// - knownGroups: 終了対象として把握しているプロセスグループ ID（POSIX のみ。ルート pid から開始）
// - cleanupProofError: 「確実に後始末できた」と証明できなかった理由（最初の 1 件だけ保持）
// - forceKillRequested: killSync 等で SIGKILL が要求済みか
// - released: レジストリから外れたか / releasePollTimer: 子孫グループ消滅待ちのポーリング
// - terminating / terminationSettled: terminate() が実行中 / 完了したか
class TrackedChild implements TrackedChildProcess {
  // 【補足】Promise の resolve 関数を外に取り出しておき、release() から呼ぶパターン（Deferred）。
  // `!` は確定代入アサーション（コンストラクタ内の executor で同期的に代入されるため）。
  private resolveRegistryReleased!: () => void;
  readonly registryReleased = new Promise<void>((resolve) => {
    this.resolveRegistryReleased = resolve;
  });
  readonly exited: Promise<AcpChannelExitInfo | undefined>;
  private readonly knownGroups = new Set<number>();
  private cleanupProofError: Error | undefined;
  private exitInfo: AcpChannelExitInfo | undefined;
  private exitedSettled = false;
  private forceKillRequested = false;
  private released = false;
  private releasePollTimer: NodeJS.Timeout | undefined;
  private releaseStateCheckInFlight = false;
  private spawnConfirmed = false;
  private terminatePromise: Promise<void> | undefined;
  private terminating = false;
  private terminationSettled = false;

  // 【補足】`private readonly child` などはパラメータプロパティ（引数宣言でフィールド定義と代入を兼ねる）。
  // exited は 'exit' イベントで resolve。spawn 自体が失敗した場合（'spawn' 前の 'error'）は
  // 'exit' が来ないことがあるため undefined で resolve する。pid は spawn 前後で確定するため
  // rememberRoot() を生成時と 'spawn' イベント時の 2 回呼ぶ。
  constructor(
    private readonly child: ChildProcess,
    private readonly ownsProcessTree: boolean,
    private readonly onRelease: () => void,
  ) {
    this.rememberRoot();
    this.exited = new Promise((resolve) => {
      const finish = (info?: AcpChannelExitInfo) => {
        if (this.exitedSettled) return;
        this.exitedSettled = true;
        this.exitInfo = info;
        resolve(info);
        this.handleRootExit();
      };
      child.once('exit', (exitCode, signalCode) => {
        finish({ exitCode, signalCode });
      });
      child.once('spawn', () => {
        this.spawnConfirmed = true;
        this.rememberRoot();
      });
      child.once('error', () => {
        if (!this.spawnConfirmed) finish(undefined);
      });
    });
  }

  // 【補足】猶予付き終了。冪等（2 回目以降は同じ Promise）。ツリー所有なら terminateTree、そうでなければ
  // 直接の子だけを終了する。完了後、ルートは消えたが子孫グループがまだ残っている場合に備えて
  // releaseWhenGroupsExit() で消滅待ちのポーリングを始める。
  terminate(): Promise<void> {
    if (this.terminatePromise) return this.terminatePromise;
    this.terminating = true;
    if (this.releasePollTimer) {
      clearTimeout(this.releasePollTimer);
      this.releasePollTimer = undefined;
    }
    const termination = this.ownsProcessTree
      ? this.terminateTree()
      : this.terminateDirectChild();
    this.terminatePromise = termination.finally(() => {
      this.terminationSettled = true;
      if (this.ownsProcessTree && this.exitedSettled && !this.released) {
        this.releaseWhenGroupsExit();
      }
    });
    return this.terminatePromise;
  }

  // 【補足】killAllSync() で同期 ps を実行する必要があるか（ツリー所有でまだ生きていて未強制終了の場合のみ）。
  get needsProcessTreeSnapshot(): boolean {
    return (
      this.ownsProcessTree &&
      !this.forceKillRequested &&
      !this.rootHasExited &&
      !this.released
    );
  }

  // 【補足】同期的な強制終了。processTable は undefined=自分で同期 ps を取る、null=ps 取得失敗（既知の
  // グループだけ kill）、値あり=killAllSync が共有した表を使う、の 3 通り。
  // 子孫の把握は最初の 1 回（firstForceKill）だけ行い、その後は既知グループへ SIGKILL を送る。
  killSync(processTable?: ProcessTable | null): void {
    if (!this.ownsProcessTree) {
      this.killDirectChildSync();
      return;
    }
    if (this.released) return;
    const firstForceKill = !this.forceKillRequested;
    this.forceKillRequested = true;
    const rootPid = this.rootPid;
    if (!rootPid) {
      this.killDirectChildSync();
      return;
    }
    if (process.platform === 'win32') {
      if (!firstForceKill) return;
      if (!taskkillSync(rootPid)) this.killDirectChildSync();
      return;
    }
    if (firstForceKill && !this.rootHasExited) {
      if (processTable === undefined) this.mergeSynchronousSnapshot();
      else if (processTable !== null) {
        this.mergeSnapshot(collectOwnership(processTable, rootPid));
      }
    }
    const rootSignalled = this.signalKnownGroups('SIGKILL');
    this.signalDirectRootIfNeeded('SIGKILL', rootSignalled);
    if (this.exitedSettled && this.survivingGroups().length === 0) {
      this.release();
    }
  }

  // 【補足】子の pid が有効な正の整数なら返す（spawn 失敗時などは undefined）。
  private get rootPid(): number | undefined {
    const pid = this.child.pid;
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
      ? pid
      : undefined;
  }

  // 【補足】ルートが終了済みか。'exit' イベント処理前でも exitCode/signalCode が設定されていれば終了とみなす。
  private get rootHasExited(): boolean {
    return (
      this.exitedSettled ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    );
  }

  // 【補足】ツリー所有かつ POSIX なら、ルート pid（＝自分のプロセスグループ ID）を既知グループに登録する。
  private rememberRoot(): void {
    if (!this.ownsProcessTree) return;
    const rootPid = this.rootPid;
    if (!rootPid) return;
    if (process.platform !== 'win32') this.knownGroups.add(rootPid);
  }

  // 【補足】ルート終了時の処理。直接の子なら即レジストリから外す。ツリー所有で terminate() 実行中なら
  // そちらに任せる。それ以外（予期せぬ終了）の POSIX では、取り残された子孫グループに SIGKILL を送り、
  // それらが消えるまで待ってからレジストリから外す。
  private handleRootExit(): void {
    if (!this.ownsProcessTree) {
      this.release();
      return;
    }
    if (this.terminating && !this.terminationSettled) return;
    if (process.platform !== 'win32') {
      this.forceKillRequested = true;
      this.signalKnownGroups('SIGKILL');
      this.releaseWhenGroupsExit();
      return;
    }
    this.release();
  }

  // 【補足】レジストリから外す（一度だけ）。onRelease で ProcessRegistry.children から削除され、
  // registryReleased が resolve される。
  private release(): void {
    if (this.released) return;
    this.released = true;
    if (this.releasePollTimer) clearTimeout(this.releasePollTimer);
    this.onRelease();
    this.resolveRegistryReleased();
  }

  private killDirectChildSync(): void {
    if (this.exitedSettled) return;
    try {
      this.child.kill('SIGKILL');
    } catch {
      // A concurrent exit will settle the tracked process.
      // 同時に起きた終了が追跡中プロセスを決着させるので、ここでの失敗は無視してよい。
    }
  }

  // 【補足】ルートのグループへシグナルを送れなかった場合（グループリーダーでない等）の保険として、
  // ルートプロセス本体に直接シグナルを送る。
  private signalDirectRootIfNeeded(
    signal: NodeJS.Signals,
    rootGroupSignalled: boolean,
  ): void {
    const rootPid = this.rootPid;
    if (!rootPid || this.exitedSettled || rootGroupSignalled) return;
    try {
      this.child.kill(signal);
    } catch {
      // The root may have exited after the group liveness check.
      // グループの生存確認の後にルートが終了した可能性があるので、失敗は無視する。
    }
  }

  // 【補足】直接の子だけの終了処理: SIGTERM → TERM_GRACE_MS 後に SIGKILL → EXIT_DEADLINE_MS で期限切れエラー。
  // exited と deadline（reject しかしない Promise<never>）を race させ、先に来た方で決まる。
  // タイマーは unref() でプロセス終了を妨げず、finally で必ず解除する。
  private async terminateDirectChild(): Promise<void> {
    if (this.exitedSettled) return;
    try {
      this.child.kill('SIGTERM');
    } catch {
      if (this.exitedSettled) return;
    }

    let hardKillTimer: NodeJS.Timeout | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      hardKillTimer = setTimeout(
        () => this.killDirectChildSync(),
        TERM_GRACE_MS,
      );
      hardKillTimer.unref();
      deadlineTimer = setTimeout(() => {
        reject(
          new Error(
            `ACP child pid=${this.child.pid ?? 'unknown'} did not exit within ${EXIT_DEADLINE_MS}ms`,
          ),
        );
      }, EXIT_DEADLINE_MS);
      deadlineTimer.unref();
    });
    try {
      const exitInfo = await Promise.race([this.exited, deadline]);
      this.throwForUncleanExit(exitInfo);
    } finally {
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
    }
  }

  // 【補足】ツリー終了の入口。pid が無ければ直接終了にフォールバックし、OS ごとに分岐する。
  private async terminateTree(): Promise<void> {
    if (this.exitedSettled && (process.platform === 'win32' || this.released)) {
      return;
    }
    const rootPid = this.rootPid;
    if (!rootPid) {
      await this.terminateDirectChild();
      return;
    }
    if (process.platform === 'win32') {
      await this.terminateWindowsTree(rootPid);
      return;
    }
    await this.terminatePosixTree(rootPid);
  }

  // 【補足】POSIX のツリー終了。手順:
  // 1. ルートが生きていれば ps で子孫グループを収集（初回スナップショット）
  // 2. 既知グループに SIGTERM（既に強制終了要求があれば SIGKILL）
  // 3. ループ: ルート終了済みかつ生存グループ 0 ならレジストリから外して完了
  //    （後始末を証明できなかった/不正終了だった場合は例外）
  // 4. 猶予（graceDeadline）を過ぎたら、子孫を再収集してから SIGKILL に格上げ（escalated）
  // 5. SIGKILL 後もグループが残る場合、ps でゾンビだけのグループを除外（pruneTerminalGroups）
  // 6. 全体期限（exitDeadline）を過ぎたら生存 pgid を含むエラー
  private async terminatePosixTree(rootPid: number): Promise<void> {
    const startedAt = Date.now();
    if (!this.rootHasExited) {
      await this.mergeAsynchronousSnapshot(rootPid, true);
    }
    let escalated = this.forceKillRequested;
    let rootSignalled = this.signalKnownGroups(
      escalated ? 'SIGKILL' : 'SIGTERM',
    );
    this.signalDirectRootIfNeeded(
      escalated ? 'SIGKILL' : 'SIGTERM',
      rootSignalled,
    );
    const graceDeadline = Math.min(
      startedAt + EXIT_DEADLINE_MS,
      Date.now() + TERM_GRACE_MS,
    );
    const exitDeadline = startedAt + EXIT_DEADLINE_MS;
    let nextStateCheckAt = 0;

    while (true) {
      let survivingGroups = this.survivingGroups();
      let now = Date.now();
      if (
        this.exitedSettled &&
        escalated &&
        survivingGroups.length > 0 &&
        now < exitDeadline &&
        now >= nextStateCheckAt
      ) {
        await this.pruneTerminalGroups(survivingGroups, exitDeadline - now);
        nextStateCheckAt = Date.now() + PROCESS_STATE_POLL_MS;
        survivingGroups = this.survivingGroups();
        now = Date.now();
      }
      if (this.exitedSettled && survivingGroups.length === 0) {
        this.release();
        if (this.cleanupProofError) throw this.cleanupProofError;
        this.throwForUncleanExit(this.exitInfo);
        return;
      }

      if (!escalated && (this.forceKillRequested || now >= graceDeadline)) {
        if (!this.rootHasExited && this.knownGroups.has(rootPid)) {
          await this.mergeAsynchronousSnapshot(rootPid, false);
        }
        escalated = true;
        rootSignalled = this.signalKnownGroups('SIGKILL');
        this.signalDirectRootIfNeeded('SIGKILL', rootSignalled);
        continue;
      }
      if (now >= exitDeadline) {
        const groups = survivingGroups.join(',') || 'none';
        const proof = this.cleanupProofError
          ? `; ${this.cleanupProofError.message}`
          : '';
        throw new Error(
          `ACP child pid=${rootPid} did not exit with its owned process groups ` +
            `within ${EXIT_DEADLINE_MS}ms (surviving pgids=${groups})${proof}`,
        );
      }
      await delay(
        Math.min(
          PROCESS_POLL_MS,
          (escalated ? exitDeadline : graceDeadline) - now,
        ),
      );
      if (this.forceKillRequested) escalated = true;
    }
  }

  // 【補足】Windows のツリー終了。taskkill /f /t でツリーごと強制終了し、失敗したら直接の子だけ kill。
  // その後、残り時間内にルートの終了を待つ（Windows にはプロセスグループ相当の確認手段を使っていない）。
  private async terminateWindowsTree(rootPid: number): Promise<void> {
    const startedAt = Date.now();
    let treeKillError: Error | undefined;
    try {
      await taskkill(rootPid);
    } catch (error) {
      treeKillError = toError(error);
      this.killDirectChildSync();
    }

    const remainingMs = Math.max(
      1,
      EXIT_DEADLINE_MS - (Date.now() - startedAt),
    );
    const exitInfo = await waitForPromise(this.exited, remainingMs).catch(
      () => {
        throw new Error(
          `ACP child pid=${rootPid} did not exit within ${EXIT_DEADLINE_MS}ms` +
            (treeKillError ? `; ${treeKillError.message}` : ''),
        );
      },
    );
    this.release();
    if (treeKillError) {
      throw new Error(
        `ACP child pid=${rootPid} process-tree cleanup failed: ${treeKillError.message}`,
      );
    }
    this.throwForUncleanExit(exitInfo);
  }

  // 【補足】非同期 ps で子孫グループを取得して knownGroups に統合する。initial=true（初回）の場合は、
  // ルートが先に終了した/ps に現れない/グループリーダーでない、といった「ツリーを把握しきれない」状況を
  // cleanupProofError として記録する（終了自体は続行し、最後にエラーとして報告される）。
  private async mergeAsynchronousSnapshot(
    rootPid: number,
    initial: boolean,
  ): Promise<void> {
    try {
      const table = parseProcessTable(await queryProcessTable());
      if (this.rootHasExited) {
        if (initial && !this.forceKillRequested) {
          this.recordCleanupProofError(
            `ACP child pid=${rootPid} exited before its initial process-tree snapshot completed`,
          );
        }
        return;
      }
      const snapshot = collectOwnership(table, rootPid);
      this.mergeSnapshot(snapshot);
      if (snapshot.truncated) {
        this.recordCleanupProofError(
          `ACP child pid=${rootPid} process-tree snapshot exceeded ` +
            `${MAX_OWNED_PROCESSES} processes or depth ${MAX_OWNERSHIP_DEPTH}`,
        );
      }
      if (initial && !snapshot.rootSeen) {
        this.recordCleanupProofError(
          `ACP child pid=${rootPid} was absent from the initial process-tree snapshot`,
        );
      } else if (initial && !snapshot.rootIsGroupLeader) {
        this.recordCleanupProofError(
          `ACP child pid=${rootPid} was not an isolated process-group leader`,
        );
      }
    } catch (error) {
      this.recordCleanupProofError(
        `ACP child pid=${rootPid} process-tree snapshot failed: ${toError(error).message}`,
      );
    }
  }

  // 【補足】同期 ps 版。killSync() から使う。失敗してもルートのグループだけで続行する。
  private mergeSynchronousSnapshot(): void {
    const rootPid = this.rootPid;
    if (!rootPid || process.platform === 'win32' || this.rootHasExited) return;
    try {
      const table = parseProcessTable(queryProcessTableSync());
      this.mergeSnapshot(collectOwnership(table, rootPid));
    } catch {
      // The isolated root group remains a safe synchronous fallback.
      // 独立したルートのグループが、同期処理での安全なフォールバックとして残る。
    }
  }

  // 【補足】スナップショットの統合。ルートがグループリーダーでない場合、ルート pid を pgid として kill すると
  // 無関係なプロセス（親のグループ等）を巻き込む恐れがあるので、ルートのグループを既知集合から外し、
  // 子孫グループも採用しない。
  private mergeSnapshot(snapshot: OwnershipSnapshot): void {
    if (!snapshot.rootIsGroupLeader) {
      const rootPid = this.rootPid;
      if (snapshot.rootSeen && rootPid) this.knownGroups.delete(rootPid);
      return;
    }
    for (const group of snapshot.groups) this.knownGroups.add(group);
  }

  // 【補足】既知の全グループにシグナルを送る。`process.kill(-pgid, sig)` のように負の値を渡すと、
  // プロセス単体ではなくプロセスグループ全体に送られる（POSIX の kill(2) の仕様）。
  // 送信順はルートのグループを最後にし、他は pgid の降順（新しいものから）。ルートを先に殺すと
  // 子孫が孤児化して再起動などの挙動をし得るため、と推測【推測】。
  // ESRCH（該当なし）は既に消えたものとして集合から除き、それ以外の失敗は証明エラーとして記録する。
  // 戻り値はルートのグループにシグナルを送れたかどうか。
  private signalKnownGroups(signal: NodeJS.Signals): boolean {
    const rootPid = this.rootPid;
    let rootSignalled = false;
    const groups = [...this.knownGroups].sort((left, right) => {
      if (left === rootPid) return 1;
      if (right === rootPid) return -1;
      return right - left;
    });
    for (const group of groups) {
      try {
        process.kill(-group, signal);
        if (group === rootPid) rootSignalled = true;
      } catch (error) {
        if (isErrno(error, 'ESRCH')) {
          this.knownGroups.delete(group);
          continue;
        }
        this.recordCleanupProofError(
          `ACP child pid=${rootPid ?? 'unknown'} could not send ${signal} ` +
            `to pgid=${group}: ${toError(error).message}`,
        );
      }
    }
    return rootSignalled;
  }

  // 【補足】シグナル 0 は実際には何も送らず、存在確認だけを行う慣例。ESRCH なら消滅済み、
  // EPERM（権限なし）は存在はしているので生存扱い、その他のエラーは生存扱いかつ証明エラーとして記録する。
  private survivingGroups(): number[] {
    const surviving: number[] = [];
    for (const group of this.knownGroups) {
      try {
        process.kill(-group, 0);
        surviving.push(group);
      } catch (error) {
        if (isErrno(error, 'ESRCH')) {
          this.knownGroups.delete(group);
          continue;
        }
        surviving.push(group);
        if (!isErrno(error, 'EPERM')) {
          this.recordCleanupProofError(
            `ACP child pid=${this.rootPid ?? 'unknown'} could not inspect ` +
              `pgid=${group}: ${toError(error).message}`,
          );
        }
      }
    }
    return surviving;
  }

  // 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。最初のエラーだけを保持する。
  private recordCleanupProofError(message: string): void {
    this.cleanupProofError ??= new Error(message);
  }

  // 【補足】ps でグループの全メンバーが終了状態（ゾンビ等）なら、そのグループを既知集合から外す。
  // ゾンビは親が wait するまでプロセス表に残り kill(-pgid, 0) が成功し続けるため、これが無いと
  // 「生き残っている」と誤判定して期限切れエラーになってしまう。
  private async pruneTerminalGroups(
    groups: readonly number[],
    timeoutMs = PROCESS_QUERY_TIMEOUT_MS,
  ): Promise<void> {
    try {
      const table = parseProcessTable(await queryProcessTable(timeoutMs));
      const targets = new Set(groups);
      const terminalGroups = new Set<number>();
      const liveGroups = new Set<number>();
      for (const row of table.rowsByPid.values()) {
        if (!targets.has(row.pgid)) continue;
        if (row.terminal) terminalGroups.add(row.pgid);
        else liveGroups.add(row.pgid);
      }
      for (const group of terminalGroups) {
        if (!liveGroups.has(group)) this.knownGroups.delete(group);
      }
    } catch {
      // Keep treating the group as live when process state cannot be verified.
      // プロセス状態を検証できないときは、グループを生存しているものとして扱い続ける（安全側）。
    }
  }

  // 【補足】ルート終了後、残っている子孫グループが全部消えたらレジストリから外す。消えていなければ
  // PROCESS_STATE_POLL_MS ごとに setTimeout で再確認する（多重起動はフラグとタイマーで防止）。
  // terminate() の実行中はそちらが完了判定を行うので何もしない。
  private releaseWhenGroupsExit(): void {
    if (
      this.released ||
      this.releasePollTimer ||
      this.releaseStateCheckInFlight ||
      (this.terminating && !this.terminationSettled)
    ) {
      return;
    }
    const survivingGroups = this.survivingGroups();
    if (survivingGroups.length === 0) {
      this.release();
      return;
    }
    this.releaseStateCheckInFlight = true;
    void this.pruneTerminalGroups(survivingGroups).finally(() => {
      this.releaseStateCheckInFlight = false;
      if (this.released) return;
      if (this.terminating && !this.terminationSettled) return;
      if (this.survivingGroups().length === 0) {
        this.release();
        return;
      }
      this.releasePollTimer = setTimeout(() => {
        this.releasePollTimer = undefined;
        this.releaseWhenGroupsExit();
      }, PROCESS_STATE_POLL_MS);
      this.releasePollTimer.unref();
    });
  }

  // 【補足】終了コードが 0 以外、またはシグナルで終了していたら ProcessExitError を投げる。
  // SIGTERM を捕捉せずシグナルで死んだ場合（signalCode='SIGTERM'）もエラー扱いになる点に注意。
  // 子プロセスは SIGTERM を受けたら自分で exit(0) することが期待されている【推測】。
  private throwForUncleanExit(exitInfo: AcpChannelExitInfo | undefined): void {
    if (exitInfo && (exitInfo.exitCode !== 0 || exitInfo.signalCode !== null)) {
      throw new ProcessExitError(
        `ACP child pid=${this.child.pid ?? 'unknown'} exited uncleanly during shutdown ` +
          `(code=${exitInfo.exitCode ?? 'none'}, signal=${exitInfo.signalCode ?? 'none'})`,
      );
    }
  }
}

// 【補足】`ps -A -o pid=,ppid=,pgid=,state=[,nlwp=]` の出力を解析する。各行は「pid ppid pgid [state [スレッド数]]」。
// 状態が X（消滅中）、または Z（ゾンビ）なら終了状態とみなす。ただし Linux ではスレッド数が 1 のときだけ
// ゾンビを終了扱いにする（スレッドグループリーダーだけがゾンビで他スレッドがまだ動いている場合があるため【推測】）。
// 1 行も解析できなければ ps の出力異常として例外にする。
function parseProcessTable(stdout: string): ProcessTable {
  const rowsByPid = new Map<number, ProcessRow>();
  const childrenByParent = new Map<number, number[]>();
  for (const line of stdout.split('\n')) {
    const match = line
      .trim()
      .match(/^(\d+)\s+(\d+)\s+(\d+)(?:\s+(\S+)(?:\s+(\d+))?)?$/u);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    const pgid = Number.parseInt(match[3], 10);
    const state = match[4];
    const threadCount = match[5] ? Number.parseInt(match[5], 10) : undefined;
    if (
      !Number.isSafeInteger(pid) ||
      !Number.isSafeInteger(ppid) ||
      !Number.isSafeInteger(pgid) ||
      pid <= 0 ||
      ppid < 0 ||
      pgid <= 0
    ) {
      continue;
    }
    const terminal =
      state?.startsWith('X') === true ||
      (state?.startsWith('Z') === true &&
        (process.platform !== 'linux' || threadCount === 1));
    rowsByPid.set(pid, { pgid, terminal });
    const children = childrenByParent.get(ppid);
    if (children) children.push(pid);
    else childrenByParent.set(ppid, [pid]);
  }
  if (rowsByPid.size === 0) {
    throw new Error('process-table query returned no parseable rows');
  }
  return { childrenByParent, rowsByPid };
}

// 【補足】プロセス表をルートから幅優先探索（BFS。queue.shift() で先頭から取り出す）し、子孫の
// プロセスグループを集める。訪問数が MAX_OWNED_PROCESSES、深さが MAX_OWNERSHIP_DEPTH を超えたら
// truncated=true として打ち切る（不完全なので後始末の証明はできない）。
function collectOwnership(
  table: ProcessTable,
  rootPid: number,
): OwnershipSnapshot {
  const groups = new Set<number>();
  const visited = new Set<number>();
  const queue = [{ depth: 0, pid: rootPid }];
  let truncated = false;
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.pid)) continue;
    if (visited.size >= MAX_OWNED_PROCESSES) {
      truncated = true;
      break;
    }
    visited.add(current.pid);
    const row = table.rowsByPid.get(current.pid);
    if (row) groups.add(row.pgid);
    const children = table.childrenByParent.get(current.pid) ?? [];
    if (current.depth >= MAX_OWNERSHIP_DEPTH) {
      if (children.length > 0) truncated = true;
      continue;
    }
    for (const pid of children) {
      queue.push({ depth: current.depth + 1, pid });
    }
  }
  const root = table.rowsByPid.get(rootPid);
  return {
    groups,
    rootIsGroupLeader: root?.pgid === rootPid,
    rootSeen: root !== undefined,
    truncated,
  };
}

function queryProcessTable(
  timeoutMs = PROCESS_QUERY_TIMEOUT_MS,
): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const query = new Promise<string>((resolve, reject) => {
    // execFile's timeout discards unread output even if ps already exited 0.
    // Signal the child without destroying the pipes so snapshots stay complete.
    // 日本語
    // execFile 標準の timeout は、ps が既に終了コード 0 で終わっていても未読の出力を捨ててしまう。
    // そこでパイプを破棄せずに子プロセスへシグナルを送り、スナップショットが欠けないようにする。
    // 【補足】そのため timeout: 0（無効）で起動し、独自の setTimeout で SIGTERM を送っている。
    const child = execFile(
      POSIX_PS,
      posixPsArgs(),
      { ...STRING_EXEC_OPTIONS, timeout: 0 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    timer = setTimeout(
      () => {
        try {
          child.kill('SIGTERM');
        } catch (error) {
          reject(error);
        }
      },
      Math.max(1, Math.min(PROCESS_QUERY_TIMEOUT_MS, timeoutMs)),
    );
  });
  return query.finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// 【補足】同期版の ps 実行（spawnSync はイベントループをブロックする）。killAllSync 用。
function queryProcessTableSync(): string {
  const result = spawnSync(POSIX_PS, posixPsArgs(), STRING_EXEC_OPTIONS);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`ps exited with status ${result.status ?? 'unknown'}`);
  }
  return result.stdout;
}

// 【補足】ps の引数。`=` 付きの列指定はヘッダー行を出さない指定。nlwp（スレッド数）は Linux のみ取得する。
function posixPsArgs(): string[] {
  const columns =
    process.platform === 'linux'
      ? 'pid=,ppid=,pgid=,state=,nlwp='
      : 'pid=,ppid=,pgid=,state=';
  return ['-A', '-o', columns];
}

// 【補足】Windows の taskkill: /f=強制、/t=子プロセスを含むツリー全体、/pid=対象 PID。
function taskkill(rootPid: number): Promise<string> {
  return runExecFile(
    WINDOWS_TASKKILL,
    ['/f', '/t', '/pid', String(rootPid)],
    STRING_EXEC_OPTIONS,
  );
}

function taskkillSync(rootPid: number): boolean {
  try {
    const result = spawnSync(
      WINDOWS_TASKKILL,
      ['/f', '/t', '/pid', String(rootPid)],
      STRING_EXEC_OPTIONS,
    );
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

// 【補足】コールバック形式の execFile を Promise 化したもの。
function runExecFile(
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

// 【補足】Promise をタイムアウト付きで待つ汎用ヘルパー（期限超過で 'deadline exceeded' で reject）。
function waitForPromise<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('deadline exceeded')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
}

// 【補足】Node.js のシステムエラー（error.code に 'ESRCH' 等を持つ）かどうかを判定する。
// 'code' in error による絞り込み（型ガード）で、unknown 型から安全にプロパティを読んでいる。
function isErrno(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === code
  );
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

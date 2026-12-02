/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドなバックグラウンドシェル（managed-child_run の kind "shell"）の
// OS プロセスを管理するスーパーバイザー。各プロセスを Linux の cgroup v2 ユニットに隔離して起動し、
// 「ユニットが空になった」ことを確認できたときだけ終了を確定させる（子孫プロセスの取りこぼし防止）。
// cgroup の操作そのものは ../hooks/hook-command-cgroup.ts の HookCommandCgroup に委譲する。
// 主な利用箇所: packages/cli/src/serve/managed-context-worker.ts（ManagedChildRunSupervisor.create）、
// packages/cli/src/serve/managed-background-shell-registry.ts（settleOnEmpty / terminate）。
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HookCommandCgroup,
  HookCommandIsolationUnavailableError,
} from '../hooks/hook-command-cgroup.js';

// H3 of #12827: the per-process supervisor for a managed background Shell.
// Each process lives in its own delegated cgroup v2 unit whose name derives
// from the execution identity, so a replacement worker re-attaches by name
// across its own restarts. Exit is claimed only with evidence; a unit that
// cannot be proven empty keeps the hold instead. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: マネージドなバックグラウンドシェルのプロセス単位スーパーバイザー。各プロセスは
// 委譲された専用の cgroup v2 ユニットで動き、その名前は実行の識別子から導かれるため、交代した
// ワーカーは自身の再起動をまたいで名前で再アタッチできる。終了は証拠がある場合にのみ主張し、
// 空であることを証明できないユニットは保持（hold）を続ける。
// docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

export { HookCommandIsolationUnavailableError };
export type { HookCommandIsolationUnavailableReason } from '../hooks/hook-command-cgroup.js';

// 【補足】プロセス終了の証拠。Node の 'exit' イベントの (code, signal) に対応し、どちらかは null になる。
export interface ChildRunExitEvidence {
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
}

export interface ChildRunSpawnSpec {
  /** The unit's stable name, derived from the execution identity. （実行の識別子から導かれる、ユニットの安定した名前） */
  readonly unitName: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** The caller's bounded capture sink, one call per pipe chunk. （呼び出し側の容量制限付き出力受け口。パイプのチャンクごとに 1 回呼ばれる） */
  readonly onOutput: (stream: 'stdout' | 'stderr', chunk: Buffer) => void;
}

// 【補足】起動済みプロセス 1 つ（と、その cgroup ユニット）を表すクラス。
// settled は「ユニットを削除して終了を確定済み」かどうか。二重確定を防ぐ。
export class ManagedChildRunProcess {
  private exitEvidence: ChildRunExitEvidence | null = null;
  private settled = false;

  constructor(
    readonly unitName: string,
    private readonly unit: HookCommandCgroup,
    readonly child: ChildProcess,
  ) {
    // 【補足】'error' リスナーが無いと Node は例外としてプロセス全体を落とすため、空ハンドラで握りつぶす。
    child.on('error', () => undefined);
    child.on('exit', (code, signal) => {
      this.exitEvidence = {
        exitCode: code,
        exitSignal: typeof signal === 'string' ? signal : null,
      };
    });
  }

  get exited(): boolean {
    return this.evidence !== null;
  }

  get evidence(): ChildRunExitEvidence | null {
    if (this.exitEvidence !== null) return this.exitEvidence;
    // An exit inside the membership proof window precedes the constructor's
    // listener; Node assigns these in the same callback that emits 'exit',
    // so the evidence survives a missed event.
    // メンバーシップ証明の待ち時間内に終了した場合、その終了はコンストラクタのリスナー登録より先に
    // 起きている。Node は 'exit' を発火するのと同じコールバック内でこれら（exitCode/signalCode）を
    // 設定するので、イベントを取り逃しても証拠は残る。
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return {
        exitCode: this.child.exitCode,
        exitSignal: this.child.signalCode,
      };
    }
    return null;
  }

  /**
   * Drains output, then TERM, then `cgroup.kill` after the grace window, and
   * settles only once the unit is proven empty via `cgroup.events` — never on
   * the root process's exit alone. Answers the exit evidence on success and
   * `null` while nothing is proven, in which case the caller keeps the hold.
   *
   * 日本語
   * 出力を吐き出させ、次に TERM、猶予時間の後に `cgroup.kill` を行い、`cgroup.events` でユニットが
   * 空であると証明できたときにのみ確定する（ルートプロセスの終了だけでは確定しない）。成功時は終了の
   * 証拠を返し、何も証明できない間は `null` を返す。その場合、呼び出し側は保持を続ける。
   */
  async terminate(graceMs: number): Promise<ChildRunExitEvidence | null> {
    if (this.settled) return this.evidence;
    if (this.exited && this.unit.empty()) {
      this.unit.remove();
      this.settled = true;
      return this.evidence;
    }
    try {
      await this.unit.terminate(graceMs);
    } catch (error) {
      // The natural-end settle raced this stop: it removed the unit first,
      // so a stale read or the `cgroup.kill` write fails with ENOENT. The
      // process is proven ended by its settle, so the stop answers that
      // evidence instead of an "unavailable" after the fact.
      // 自然終了による確定処理がこの停止と競合した: 先にユニットを削除したため、古い読み取りや
      // `cgroup.kill` の書き込みが ENOENT で失敗する。プロセスはその確定処理によって終了が証明されて
      // いるので、停止は後付けの「利用不可」エラーではなくその証拠を返す。
      if (!this.settled) throw error;
    }
    if (this.settled) return this.evidence;
    if (!this.unit.empty()) return null;
    this.unit.remove();
    this.settled = true;
    return this.evidence;
  }

  /**
   * The natural-end twin of `terminate`: the root's exit is evidence only
   * once the unit proves empty — a `setsid` daemon that outlives its
   * launcher is still running, never an exit. Waits for membership to drain
   * (a stop from another owner wins the same wait), then removes the unit
   * and answers the exit evidence; `null` means nothing proved and the
   * caller keeps the hold rather than settling over live members.
   *
   * 日本語
   * `terminate` の自然終了版: ルートプロセスの終了は、ユニットが空だと証明されて初めて証拠になる。
   * ランチャーより長生きする `setsid` デーモンはまだ動いているので終了ではない。メンバーが
   * いなくなるのを待ち（別の所有者からの停止も同じ待ちで勝ちうる）、その後ユニットを削除して
   * 終了の証拠を返す。`null` は何も証明されなかったことを意味し、呼び出し側は生きたメンバーが
   * いるのに確定するのではなく保持を続ける。
   * 【補足】waitForEmpty の第 2 引数は「待機を打ち切る条件」で、他経路（terminate）が先に
   * 確定させたら待ちを抜ける。タイムアウトは実質無限（MAX_SAFE_INTEGER / 2 ミリ秒）。
   */
  async settleOnEmpty(): Promise<ChildRunExitEvidence | null> {
    if (this.settled) return this.evidence;
    if (!this.exited) return null;
    await this.unit.waitForEmpty(
      Number.MAX_SAFE_INTEGER / 2,
      () => this.settled,
    );
    if (this.settled) return this.evidence;
    if (!this.unit.empty()) return null;
    this.unit.remove();
    this.settled = true;
    return this.evidence;
  }
}

// 【補足】ワーカー内の全バックグラウンドシェルを unitName → ManagedChildRunProcess で管理する。
// cgroupRoot（委譲された cgroup のルートディレクトリ）が無い環境では create() が
// HookCommandIsolationUnavailableError('root_missing') を投げ、隔離なしでの実行を許さない。
export class ManagedChildRunSupervisor {
  private readonly processes = new Map<string, ManagedChildRunProcess>();

  private constructor(private readonly cgroupRoot: string) {}

  static create(options: { cgroupRoot: string | undefined }) {
    if (options.cgroupRoot === undefined)
      throw new HookCommandIsolationUnavailableError('root_missing');
    return new ManagedChildRunSupervisor(options.cgroupRoot);
  }

  get size(): number {
    return this.processes.size;
  }

  process(unitName: string): ManagedChildRunProcess | undefined {
    return this.processes.get(unitName);
  }

  /**
   * Starts a new process under a fresh unit named after the execution, and
   * resolves only once the launcher's cgroup membership is proven — the
   * launcher's own `joined` marker on fd 3, or its pid in `cgroup.procs`;
   * a quiet fd 3 is never success, and neither is a launcher that joined
   * and already exited by the first listing. A membership that cannot be
   * proven is an isolation failure: the child goes, the unit goes, and the
   * caller records a start that never happened.
   *
   * 日本語
   * 実行に因んだ名前の新しいユニットの下で新しいプロセスを起動し、ランチャーの cgroup メンバーシップが
   * 証明されて初めて resolve する。証明とは、ランチャー自身が fd 3 に書く `joined` マーカー、または
   * `cgroup.procs` 内のその pid。fd 3 が沈黙しているだけでは成功ではなく、参加したものの最初の一覧取得
   * までに既に終了したランチャーも成功ではない。メンバーシップを証明できなければ隔離の失敗であり、
   * 子プロセスもユニットも破棄し、呼び出し側は「起動しなかった」として記録する。
   * 【補足】処理の流れ:
   * 1. HookCommandCgroup.create でユニット（ディレクトリ）を作る。
   * 2. unit.launch で「まずユニットに参加してから本来のコマンドを exec する」ランチャーの
   *    コマンドラインを得て spawn する（stdio の 4 番目 = fd 3 が状態通知用パイプ）。
   * 3. 最大 40 回 × 50ms（約 2 秒）ポーリングして参加を証明する（membership.prove で差し替え可能。テスト用【推測】）。
   * 4. 失敗なら SIGKILL とユニット削除の後に例外、成功なら processes に登録して返す。
   */
  async start(
    spec: ChildRunSpawnSpec,
    membership?: {
      readonly prove?: (
        child: ChildProcess,
        unit: HookCommandCgroup,
      ) => Promise<boolean>;
    },
  ): Promise<ManagedChildRunProcess> {
    const unit = HookCommandCgroup.create(this.cgroupRoot, spec.unitName);
    // The launcher joins the unit before the command exists, so no
    // deployment-provided executable or environment is read outside it.
    // ランチャーはコマンドが存在する前にユニットへ参加するので、デプロイ側が提供する実行ファイルや
    // 環境変数がユニットの外で読まれることはない。
    const launch = unit.launch(spec.executable, [...spec.args], spec.env);
    const child = spawn(launch.executable, launch.args, {
      cwd: spec.cwd,
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    // A spawn failure before the proof settles must never escape as an
    // unhandled 'error'; the settle path answers it.
    // 証明が確定する前の spawn 失敗が、未処理の 'error' として漏れ出してはならない。
    // 確定処理の経路がそれに対処する。
    child.on('error', () => undefined);
    child.stdout?.on('data', (chunk: Buffer) => spec.onOutput('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => spec.onOutput('stderr', chunk));
    let status = '';
    child.stdio[3]?.on('data', (data: Buffer) => {
      status += data.toString();
    });
    const prove =
      membership?.prove ??
      (async (launched: ChildProcess, inUnit: HookCommandCgroup) => {
        for (let attempt = 0; attempt < 40; attempt++) {
          // The launcher's marker proves membership the kernel already
          // accepted; it also covers a fast exit that empties the unit
          // before the first listing could run.
          // ランチャーのマーカーは、カーネルが既に受け入れたメンバーシップを証明する。最初の一覧取得が
          // 走る前に素早く終了してユニットが空になった場合もこれでカバーできる。
          if (status.includes('joined\n')) return true;
          if (status.includes('unavailable\n')) return false;
          try {
            const members = readFileSync(
              join(inUnit.directory, 'cgroup.procs'),
              'utf8',
            );
            if (
              launched.pid !== undefined &&
              members.split('\n').includes(String(launched.pid))
            ) {
              return true;
            }
          } catch {
            // The unit's membership file is not readable yet.
            // ユニットのメンバーシップファイルはまだ読めない。
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return false;
      });
    if (!(await prove(child, unit))) {
      child.kill('SIGKILL');
      unit.remove();
      throw new HookCommandIsolationUnavailableError('membership_unproven');
    }
    const process_ = new ManagedChildRunProcess(spec.unitName, unit, child);
    this.processes.set(spec.unitName, process_);
    return process_;
  }

  /**
   * Re-attaches a unit that a previous incarnation of this worker started:
   * nothing spawns, and the caller verifies the membership evidence itself.
   *
   * 日本語
   * このワーカーの以前の実体が起動したユニットに再アタッチする: 何も起動せず、
   * メンバーシップの証拠は呼び出し側が自分で検証する。
   */
  attach(unitName: string): HookCommandCgroup | undefined {
    return HookCommandCgroup.attach(this.cgroupRoot, unitName);
  }

  // 【補足】管理表から外すだけで、プロセスやユニットには触れない。
  forget(unitName: string): void {
    this.processes.delete(unitName);
  }
}

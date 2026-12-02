/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime で拡張機能が起動する子プロセス（MCP サーバー・フック・
// シェルコマンド）を「所有者（owner）」単位で管理し、確実に停止できるようにする。
// 2 つのモードがある:
// - 'linux-cgroup'（Linux 本番）: プロセスごとに cgroup ユニット（core の HookCommandCgroup）を作り、
//   子孫プロセスを含むプロセスツリー全体を停止・空になったことの確認ができる（scope: process_tree）。
// - 'developer-process-group'（macOS の開発環境）: 独立したプロセスグループで起動し、ランタイム台帳
//   （ManagedRuntimeLedger）に登録してグループ単位で停止する（scope: process_group）。
// 所有者情報はディスク上のジャーナル（options.directory）に永続化され、デーモンが再起動しても
// 同じブート中であれば以前の所有者を復元して停止できる。停止が確認できなければ結果は outcome_unknown。
// 呼び出し元: managed-context-worker.ts が生成し、managed-extension-hook.ts / managed-extension-shell.ts /
// managed-mcp-runtime.ts が start() / stop() 等を使う。
import { ManagedExtensionExecutionUnknownError } from './managed-extension-error.js';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import {
  promises as fs,
  readFileSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import type { Writable } from 'node:stream';
import { HookCommandCgroup } from '@qwen-code/qwen-code-core/hooks/hook-command-cgroup.js';
import type { ManagedRuntimeLedger } from './managed-runtime-ledger.js';

export type ManagedExtensionProcessMode =
  | 'linux-cgroup'
  | 'developer-process-group';

// 【補足】停止の受領証。state が 'stopped' なら停止確認済み、'outcome_unknown' なら確認できなかった。
// coverage: 'registered-owners' と journalId は stopSession() が付け足す「このセッションの登録済み所有者は
// すべて停止した」ことを表す包括的な受領証で使われる。
export interface ManagedExtensionProcessReceipt {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly configRevision: number;
  readonly mode: ManagedExtensionProcessMode;
  readonly scope: 'process_tree' | 'process_group';
  readonly state: 'stopped' | 'outcome_unknown';
  readonly coverage?: 'registered-owners';
  readonly journalId?: string;
}

// 【補足】所有者 1 件の記録。child は現在のプロセスが起動した場合のみ存在（ジャーナルから復元した所有者には無い）、
// pgid はプロセスグループ ID（developer モード）、unit は cgroup ユニット（linux-cgroup モード）。
// startedAt（時刻）と uptimeMs（起動時点の OS 稼働時間）は再起動後の照合に使う。
interface Owner {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly configRevision: number;
  readonly child?: ChildProcess;
  readonly pgid?: number;
  readonly startedAt: number;
  readonly uptimeMs: number;
  readonly unit?: HookCommandCgroup;
}

// The target command is not even read until its group is durably registered.
// 対象コマンドは、そのプロセスグループが永続的に登録されるまで読み込まれすらしない。
// 【補足】developer モードで node --eval として実行するランチャースクリプト（CommonJS）。fd 3 のパイプから
// 改行までの 1 行 JSON（実行ファイル・引数・環境変数）を読み、それを stdio 継承で起動して終了コードを引き継ぐ。
// 親は台帳へのグループ登録を終えてから fd 3 に JSON を書くので、登録前に対象コマンドが動き出すことはない。
const DEVELOPER_LAUNCHER = String.raw`
const fs = require('node:fs');
const { spawn } = require('node:child_process');
let message = '';
const byte = Buffer.alloc(1);
while (fs.readSync(3, byte, 0, 1, null)) {
  if (byte[0] === 10) break;
  message += byte.toString();
}
if (!message) process.exit(1);
const input = JSON.parse(message);
const child = spawn(input.executable, input.args, { env: input.env, stdio: 'inherit' });
child.on('error', () => process.exit(1));
child.on('exit', code => process.exit(code ?? 1));
`;

// 【補足】主なフィールド: owners は所有者 ID → 所有者、receipts は停止確認済みの受領証、journalId はジャーナルの
// 識別子（.journal-id に永続化）、recovering はジャーナルからの復元処理（各公開メソッドは最初にこれを待つ）、
// journalUpdates は .owners.json 書き込みの直列化チェーン、bootIdentity は OS のブート ID
// （Linux: /proc/sys/kernel/random/boot_id、macOS: kern.bootsessionuuid）で、再起動の検知に使う。
// stopping は同一所有者への同時 stop() 要求を 1 つの Promise にまとめるためのもの。
export class ManagedExtensionProcessOwners {
  private readonly owners = new Map<string, Owner>();
  private readonly receipts = new Map<string, ManagedExtensionProcessReceipt>();
  readonly journalId: string;
  private readonly recovering: Promise<void>;
  private journalUpdates: Promise<void> = Promise.resolve();
  private readonly journalOwners = new Set<string>();
  private readonly bootIdentity =
    process.platform === 'darwin'
      ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
          encoding: 'utf8',
        }).trim()
      : process.platform === 'linux'
        ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
        : '';
  private readonly stopping = new Map<
    string,
    Promise<ManagedExtensionProcessReceipt>
  >();

  // 【補足】モードとプラットフォームの組み合わせを検証し（linux-cgroup は Linux のみ、developer は macOS かつ
  // 台帳が必要）、ジャーナルディレクトリがあれば journalId を読み込む（初回なら新規作成し、空の .owners.json も作る）。
  // コンストラクタは非同期にできないので、復元処理 loadOwners() は Promise として保持し後で待つ。
  constructor(
    readonly mode: ManagedExtensionProcessMode,
    private readonly options: {
      readonly cgroupRoot?: string;
      readonly ledger?: ManagedRuntimeLedger;
      readonly directory?: string;
    },
  ) {
    if (
      (mode === 'linux-cgroup' && process.platform !== 'linux') ||
      (mode === 'developer-process-group' &&
        (process.platform !== 'darwin' || !options.ledger))
    )
      throw new Error('Extension process mode is unavailable on this Runtime.');
    if (options.directory) {
      mkdirSync(options.directory, { recursive: true, mode: 0o700 });
      const marker = path.join(options.directory, '.journal-id');
      try {
        this.journalId = readFileSync(marker, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        this.journalId = randomUUID();
        writeFileSync(marker, this.journalId, { flag: 'wx', mode: 0o600 });
        writeFileSync(path.join(options.directory, '.owners.json'), '[]', {
          flag: 'wx',
          mode: 0o600,
        });
      }
    } else this.journalId = randomUUID();
    this.recovering = this.loadOwners();
    void this.recovering.catch(() => undefined);
  }

  // 【補足】子プロセスを起動して所有者として登録する。手順:
  //   1. 復元完了を待ち、入力を検証。所有者 ID を採番し、起動「前」にジャーナルへ記録（クラッシュしても追跡できる）
  //   2. linux-cgroup: cgroup ユニットを作り、ユニットに参加してから対象を起動するラッパーで spawn する
  //      developer: node --eval でランチャーを detached（新しいプロセスグループ）で spawn する（環境変数は最小限）
  //   3. prereadOutput 指定時は spawn 直後に stdout/stderr の読み取りを開始（下記英語コメント参照）
  //   4. pgid 付きで所有者を再保存し、linux-cgroup なら fd 3 の 'joined' 通知を最大 40 回 × 50ms 待つ
  //      （cgroup に参加したことの証明）。developer なら台帳にグループを登録してから fd 3 にコマンドを送る
  //   5. 失敗したら強制終了して stop() し、停止を確認できなければ ManagedExtensionExecutionUnknownError を投げる
  // stdio の 4 番目（fd 3）は親子間の制御用パイプ。
  async start(input: {
    readonly sessionId: string;
    readonly configRevision: number;
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly prereadOutput?: boolean;
  }): Promise<{
    ownerId: string;
    child: ChildProcess;
    preread?: { stdout: Buffer[]; stderr: Buffer[]; overflow: boolean };
    detachPreread?: () => void;
  }> {
    await this.recovering;
    if (
      !input.sessionId ||
      !Number.isSafeInteger(input.configRevision) ||
      input.configRevision < 1
    )
      throw new Error('Invalid extension process owner.');
    const ownerId = `extension-${randomUUID()}`;
    const startedAt = Date.now();
    const uptimeMs = os.uptime() * 1000;
    await this.saveOwner({
      ownerId,
      sessionId: input.sessionId,
      configRevision: input.configRevision,
      startedAt,
      uptimeMs,
    });
    const unit =
      this.mode === 'linux-cgroup'
        ? HookCommandCgroup.create(this.options.cgroupRoot, ownerId)
        : undefined;
    const launch = unit?.launch(input.executable, [...input.args], input.env);
    const child = spawn(
      launch?.executable ?? process.execPath,
      launch?.args ?? ['--input-type=commonjs', '--eval', DEVELOPER_LAUNCHER],
      {
        cwd: input.cwd,
        env: launch?.env ?? { PATH: '/usr/bin:/bin' },
        detached: !unit,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      },
    );
    child.on('error', () => undefined);
    child.stdio[3]?.on('error', () => undefined);
    // Capture output from the instant the child exists: the membership wait
    // below (and the durable save before it) yields the event loop, so a fast
    // command can write and exit before the caller installs its own listeners.
    // Attaching here, synchronously after spawn, leaves no window for bytes to
    // be drained unread; the caller detaches and replays these buffers before
    // wiring its live capture.
    //
    // 日本語
    // 子プロセスが存在した瞬間から出力を捕捉する。後続のメンバーシップ待ち（およびその前の永続化保存）は
    // イベントループに制御を譲るので、高速なコマンドは呼び出し元が自分のリスナーを登録する前に出力して
    // 終了してしまうことがある。spawn 直後に同期的にここで登録すれば、読まれないまま流れ去るバイトが
    // 生じる隙間がなくなる。呼び出し元は、自身のライブ捕捉を接続する前にこれを切り離し、バッファを再生する。
    let preread:
      | { stdout: Buffer[]; stderr: Buffer[]; overflow: boolean }
      | undefined;
    let detachPreread: (() => void) | undefined;
    if (input.prereadOutput) {
      const buffers = {
        stdout: [] as Buffer[],
        stderr: [] as Buffer[],
        overflow: false,
      };
      // Bound the preread against the shell's own 1 MiB capture budget. Keep
      // draining once the budget is spent (the listener stays attached) so the
      // child never blocks on a full pipe, but flag the overflow so the shell
      // can report outputCaptureLimitExceeded truthfully instead of silently
      // dropping bytes.
      //
      // 日本語
      // 事前読み取りの量を、シェル自身の 1MiB の捕捉予算で制限する。予算を使い切った後も読み捨てを続ける
      // （リスナーは付けたまま）ことで子プロセスがパイプ満杯でブロックしないようにしつつ、溢れたことを
      // フラグで記録する。これによりシェルは、黙ってバイトを捨てるのではなく outputCaptureLimitExceeded を
      // 正直に報告できる。
      let retained = 0;
      const capture = (id: 'stdout' | 'stderr') => (chunk: Buffer) => {
        const remaining = Math.max(0, 1024 * 1024 - retained);
        if (chunk.length > remaining) buffers.overflow = true;
        if (remaining) {
          const prefix = chunk.subarray(0, remaining);
          buffers[id].push(prefix);
          retained += prefix.length;
        }
      };
      const onStdout = capture('stdout');
      const onStderr = capture('stderr');
      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', onStderr);
      preread = buffers;
      detachPreread = () => {
        child.stdout?.off('data', onStdout);
        child.stderr?.off('data', onStderr);
      };
    }
    const owner = {
      ownerId,
      sessionId: input.sessionId,
      configRevision: input.configRevision,
      child,
      unit,
      startedAt,
      uptimeMs,
      pgid: child.pid,
    };
    this.owners.set(ownerId, owner);
    try {
      await this.saveOwner(owner);
      if (unit) {
        let joined = '';
        child.stdio[3]?.on('data', (chunk: Buffer) => {
          joined += chunk.toString();
        });
        for (
          let attempt = 0;
          attempt < 40 && !joined.includes('joined\n');
          attempt++
        ) {
          if (
            joined.includes('unavailable\n') ||
            child.exitCode !== null ||
            child.signalCode !== null
          )
            throw new Error('Extension process membership is unproven.');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        if (!joined.includes('joined\n'))
          throw new Error('Extension process membership is unproven.');
      } else {
        if (!child.pid) throw new Error('Extension process failed to start.');
        this.options.ledger!.addGroup({
          pgid: child.pid,
          callId: ownerId,
          startedAt,
        });
        (child.stdio[3] as Writable).end(
          `${JSON.stringify({ executable: input.executable, args: input.args, env: input.env })}\n`,
        );
      }
      return {
        ownerId,
        child,
        ...(preread && detachPreread ? { preread, detachPreread } : {}),
      };
    } catch (error) {
      // A failed startup never hands detachPreread to a caller. Release the
      // early listeners and their buffers here: the stopped child stays in the
      // owner map, so otherwise child -> listener -> buffer would retain every
      // preread byte for the lifetime of this instance, accumulating across
      // repeated failed starts.
      //
      // 日本語
      // 起動に失敗した場合、detachPreread が呼び出し元に渡されることはない。そのため早期リスナーとその
      // バッファをここで解放する。停止した子プロセスは所有者 Map に残るので、そうしないと
      // 子プロセス → リスナー → バッファ の参照が事前読み取りした全バイトをこのインスタンスの存続期間中
      // 保持し続け、起動失敗を繰り返すたびに蓄積してしまう（メモリリーク）。
      detachPreread?.();
      if (preread) {
        preread.stdout.length = 0;
        preread.stderr.length = 0;
      }
      // Unknown cleanup keeps the owner: nobody can reinterpret a failed
      // startup as permission to discard its process identity.
      // 後片付けの結果が不明な場合は所有者の記録を残す。起動失敗を「そのプロセスの身元情報を捨ててよい」
      // という許可だと解釈し直すことは誰にもできない。
      child.stdio[3]?.destroy();
      child.kill('SIGKILL');
      const receipt = await this.stop(ownerId).catch(() => undefined);
      if (receipt?.state !== 'stopped')
        throw new ManagedExtensionExecutionUnknownError(
          'Extension process startup cleanup is unknown.',
        );
      throw error;
    }
  }

  // 【補足】指定セッションに、停止確認が済んでいない所有者（except に含まれるものを除く）が残っているか。
  async hasLiveSessionOwners(
    sessionId: string,
    except: ReadonlySet<string> = new Set(),
  ): Promise<boolean> {
    await this.recovering;
    return [...this.owners.values()].some(
      (owner) =>
        owner.sessionId === sessionId &&
        !except.has(owner.ownerId) &&
        this.receipts.get(owner.ownerId)?.state !== 'stopped',
    );
  }

  // 【補足】セッションの「カバレッジ」記録（.scope-<sessionId の SHA-256>.json）を書く。これは「このセッションの
  // プロセスはすべてこのジャーナルに登録される」という宣言で、stopSession() が全停止を報告するときの根拠になる。
  // 呼び出し元: managed-context-worker.ts の拡張機能ステージング（stage）処理。永続ジャーナル必須。
  async coverSession(sessionId: string, configRevision: number): Promise<void> {
    await this.recovering;
    if (!this.options.directory)
      throw new Error('Extension owner scope requires a durable journal.');
    const file = path.join(
      this.options.directory,
      `.scope-${createHash('sha256').update(sessionId).digest('hex')}.json`,
    );
    await atomicWriteJSON(
      file,
      {
        sessionId,
        configRevision,
        journalId: this.journalId,
        ownerId: `coverage-${randomUUID()}`,
      },
      { mode: 0o600 },
    );
  }

  // 【補足】セッションの所有者をすべて（except を除き）並列に停止し、受領証を返す。除外が無く、ジャーナルがあり、
  // 全員の停止が確認できた場合に限り、カバレッジ記録を読み、整合していれば coverage: 'registered-owners' の
  // 包括受領証を追加する（= 登録済みの全プロセスが停止したことの証明）。
  async stopSession(
    sessionId: string,
    except: ReadonlySet<string> = new Set(),
  ): Promise<readonly ManagedExtensionProcessReceipt[]> {
    await this.recovering;
    const stopped = await Promise.all(
      [...this.owners.values()]
        .filter(
          (owner) =>
            owner.sessionId === sessionId && !except.has(owner.ownerId),
        )
        .map((owner) => this.stop(owner.ownerId)),
    );
    if (
      except.size > 0 ||
      !this.options.directory ||
      stopped.some((receipt) => receipt.state !== 'stopped')
    )
      return stopped;
    const coverage = JSON.parse(
      await fs.readFile(
        path.join(
          this.options.directory,
          `.scope-${createHash('sha256').update(sessionId).digest('hex')}.json`,
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;
    if (
      coverage['sessionId'] !== sessionId ||
      coverage['journalId'] !== this.journalId ||
      typeof coverage['ownerId'] !== 'string' ||
      !Number.isSafeInteger(coverage['configRevision'])
    )
      throw new Error('Extension owner coverage is unavailable.');
    return [
      ...stopped,
      {
        ownerId: coverage['ownerId'],
        sessionId,
        configRevision: Number(coverage['configRevision']),
        mode: this.mode,
        scope: this.mode === 'linux-cgroup' ? 'process_tree' : 'process_group',
        state: 'stopped',
        coverage: 'registered-owners',
        journalId: this.journalId,
      },
    ];
  }

  // 【補足】所有者を停止する（冪等）。進行中の停止があれば同じ Promise を返し、終わったら stopping から外す。
  stop(ownerId: string): Promise<ManagedExtensionProcessReceipt> {
    let pending = this.stopping.get(ownerId);
    if (!pending) {
      pending = this.stopOwner(ownerId).finally(() =>
        this.stopping.delete(ownerId),
      );
      this.stopping.set(ownerId, pending);
    }
    return pending;
  }

  // 【補足】登録されているすべての所有者を停止する。
  async stopAll(): Promise<readonly ManagedExtensionProcessReceipt[]> {
    await this.recovering;
    return Promise.all([...this.owners.keys()].map((id) => this.stop(id)));
  }

  // 【補足】停止の実処理。既に停止確認済みならその受領証を返す。
  // - linux-cgroup: ユニット内の全プロセスに終了シグナルを送り（1 秒の猶予で空にならなければ cgroup.kill で強制終了）、5 秒以内に空になれば停止とみなし
  //   ユニットを削除する
  // - developer: 台帳が整合性エラーを起こしていなければ、台帳経由でプロセスグループを停止し 'gone' を確認する
  // 停止を確認できたときだけ受領証を <ownerId>.receipt.json に永続化し receipts に記録する。
  // 確認できなければ outcome_unknown を返す（記録しないので後で再試行できる）。
  // `stopped &&= x` は stopped が真のときだけ x を代入する論理代入演算子。
  private async stopOwner(
    ownerId: string,
  ): Promise<ManagedExtensionProcessReceipt> {
    await this.recovering;
    const existing = this.receipts.get(ownerId);
    if (existing) return existing;
    const owner = this.owners.get(ownerId);
    if (!owner) throw new Error('Extension process owner is unknown.');
    let stopped = false;
    try {
      if (owner.unit) {
        await owner.unit.terminate(1_000);
        stopped = await owner.unit.waitForEmpty(5_000);
        if (stopped) owner.unit.remove();
      } else if (owner.pgid && !this.options.ledger!.hasIntegrityFailure) {
        stopped =
          (await this.options.ledger!.stopWitnessedGroup(owner.pgid, 5000)) ===
          'gone';
        stopped &&= !this.options.ledger!.hasIntegrityFailure;
      }
    } catch {
      stopped = false;
    }
    const receipt: ManagedExtensionProcessReceipt = {
      ownerId,
      sessionId: owner.sessionId,
      configRevision: owner.configRevision,
      mode: this.mode,
      scope: this.mode === 'linux-cgroup' ? 'process_tree' : 'process_group',
      state: stopped ? 'stopped' : 'outcome_unknown',
    };
    if (stopped) {
      if (this.options.directory)
        await atomicWriteJSON(
          path.join(this.options.directory, `${ownerId}.receipt.json`),
          receipt,
          { mode: 0o600 },
        );
      this.receipts.set(ownerId, receipt);
    }
    return receipt;
  }
  // 【補足】所有者の記録を <ownerId>.json にアトミックに書き、所有者 ID の索引 .owners.json を更新する。
  // 索引の書き込みは journalUpdates の Promise チェーンで直列化し、並行する start() 同士で上書きし合わないようにする。
  // `Omit<Owner, 'child' | 'unit'>` は Owner 型から指定プロパティを除いた型（永続化できない値を除外）。
  private async saveOwner(owner: Omit<Owner, 'child' | 'unit'>): Promise<void> {
    if (!this.options.directory) return;
    await fs.mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    this.journalOwners.add(owner.ownerId);
    await atomicWriteJSON(
      path.join(this.options.directory, `${owner.ownerId}.json`),
      {
        version: 1,
        bootIdentity: this.bootIdentity,
        mode: this.mode,
        ownerId: owner.ownerId,
        sessionId: owner.sessionId,
        configRevision: owner.configRevision,
        startedAt: owner.startedAt,
        uptimeMs: owner.uptimeMs,
        pgid: owner.pgid ?? null,
      },
      { mode: 0o600 },
    );
    this.journalUpdates = this.journalUpdates.then(() =>
      atomicWriteJSON(
        path.join(this.options.directory!, '.owners.json'),
        [...this.journalOwners].sort(),
        { mode: 0o600 },
      ),
    );
    await this.journalUpdates;
  }

  // 【補足】ジャーナルから所有者を復元する（コンストラクタから 1 回だけ起動）。
  //   1. 索引 .owners.json を検証し、索引にある ID の記録ファイルがすべて存在することを確認
  //   2. extension-*.json をそれぞれ検証。ブート ID とモードが現在と一致し、記録された稼働時間が現在の
  //      稼働時間を超えていないこと（超えていれば再起動後なので、PID の再利用で別プロセスを殺す危険がある）
  //   3. 所有者を復元し、cgroup ユニットに再接続、developer モードなら台帳にグループを再登録
  //   4. 停止受領証があれば検証して読み込む（無ければ未停止のまま）
  // どれかが不整合なら例外になり、以後の start() / stop() なども recovering の reject で失敗する。
  private async loadOwners(): Promise<void> {
    if (!this.options.directory) return;
    await fs.mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    const index = JSON.parse(
      await fs.readFile(
        path.join(this.options.directory, '.owners.json'),
        'utf8',
      ),
    ) as unknown;
    if (
      !Array.isArray(index) ||
      !index.every(
        (id) => typeof id === 'string' && /^extension-[0-9a-f-]+$/u.test(id),
      )
    )
      throw new Error('Extension owner index is invalid.');
    const files = await fs.readdir(this.options.directory);
    for (const id of index) {
      if (!files.includes(`${id}.json`))
        throw new Error('Original extension owner record is missing.');
      this.journalOwners.add(id);
    }
    for (const file of files) {
      if (!/^extension-[0-9a-f-]+\.json$/u.test(file)) continue;
      const value = JSON.parse(
        await fs.readFile(path.join(this.options.directory, file), 'utf8'),
      ) as Record<string, unknown>;
      if (
        value['version'] !== 1 ||
        value['bootIdentity'] !== this.bootIdentity ||
        value['mode'] !== this.mode ||
        typeof value['ownerId'] !== 'string' ||
        `${value['ownerId']}.json` !== file ||
        typeof value['sessionId'] !== 'string' ||
        !Number.isSafeInteger(value['configRevision']) ||
        !Number.isFinite(value['startedAt']) ||
        !Number.isFinite(value['uptimeMs'])
      )
        throw new Error('Extension owner journal is invalid.');
      // Never infer ownership after a reboot or a clock-domain inconsistency.
      // 再起動の後や、時刻系の不整合がある場合には、決して所有権を推測しない。
      if (Number(value['uptimeMs']) > os.uptime() * 1000)
        throw new Error('Original extension owner boot is unavailable.');
      const owner: Owner = {
        ownerId: value['ownerId'],
        sessionId: value['sessionId'],
        configRevision: Number(value['configRevision']),
        startedAt: Number(value['startedAt']),
        uptimeMs: Number(value['uptimeMs']),
        pgid: typeof value['pgid'] === 'number' ? value['pgid'] : undefined,
        ...(this.mode === 'linux-cgroup'
          ? {
              unit: HookCommandCgroup.attach(
                this.options.cgroupRoot,
                value['ownerId'],
              ),
            }
          : {}),
      };
      this.owners.set(owner.ownerId, owner);
      if (this.mode === 'developer-process-group' && owner.pgid)
        this.options.ledger!.addGroup({
          pgid: owner.pgid,
          callId: owner.ownerId,
          startedAt: owner.startedAt,
          uptimeMs: owner.uptimeMs,
        });
      try {
        const receipt = JSON.parse(
          await fs.readFile(
            path.join(this.options.directory, `${owner.ownerId}.receipt.json`),
            'utf8',
          ),
        ) as ManagedExtensionProcessReceipt;
        if (
          receipt.ownerId !== owner.ownerId ||
          receipt.sessionId !== owner.sessionId ||
          receipt.mode !== this.mode ||
          receipt.configRevision !== owner.configRevision ||
          receipt.state !== 'stopped' ||
          receipt.scope !==
            (this.mode === 'linux-cgroup' ? 'process_tree' : 'process_group')
        )
          throw new Error('Extension stop receipt conflicts.');
        this.receipts.set(owner.ownerId, receipt);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-ledger.ts（プロセスグループ台帳）の単体・結合テスト。
// 台帳はセッションワーカーが起動した Shell のプロセスグループ（pgid）をファイルに記録し、
// ワーカーや Managed child がクラッシュしても、後でホスト側が孤児グループを特定して終了（sweep）できるようにする。
// テストの大分類:
//   1. worker-side document: ワーカー側の台帳ファイル作成・権限（0700/0600）・同期書き込み・剪定
//   2. sweep 系（sweepWorkerLedger / sweepStaleLedgers / startLedgerReaper）: 残った台帳を読み、
//      ps の経過時間で「本当に自分たちのプロセスか（PID 再利用でないか）」を判定してから kill する
//   3. 失敗系: 読み込み・書き込み・削除・chmod の失敗、証明できない（unproven）グループの保留
// 多くのテストは実際に `sleep` プロセスをプロセスグループリーダーとして起動するため POSIX 限定（skipIf(!POSIX)）。
// node:fs / node:child_process / debugLogger は「基本は本物を通し、登録したパスだけ失敗させる／呼び出しを数える」
// 透過的なモックに差し替えている（root 権限のランナーではファイルのモードビットで失敗を再現できないため）。
// 主な利用元（本番側）: managed-runtime-session-worker.ts、managed-runtime-tool-executor.ts、
// managed-runtime-attestation-worker.ts。
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LedgerSweepRetiredError,
  LedgerSweepUnprovenError,
  MANAGED_RUNTIME_LEDGER_ENV,
  ManagedRuntimeLedger,
  managedRuntimeLedgerFromEnvironment,
  parsePsElapsed,
  processGroupLiveness,
  queryProcessTable,
  signalProcessGroup,
  startLedgerReaper,
  sweepStaleLedgers,
  sweepWorkerLedger,
  testInternals,
} from './managed-runtime-ledger.js';
import { isUnprovenSweepReport } from '../runtime/managed-quarantine-report.js';

/**
 * A controllable rmSync for the unlink-failure paths: enrolled paths throw
 * EACCES, everything else passes through. A read-only directory would be
 * the alternative, but root ignores the mode bits and some runners are
 * root.
 *
 * 日本語
 * 削除（unlink）失敗の経路をテストするための制御可能な rmSync。登録したパスは EACCES を投げ、
 * それ以外は本物に素通しする。読み取り専用ディレクトリを使う方法もあるが、root はモードビットを
 * 無視し、一部のテストランナーは root で動くため使えない。
 * 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み。vi.mock は
 * ファイル先頭へ巻き上げ（hoist）られるので、通常の const はファクトリから参照できない。
 */
const rmSyncControl = vi.hoisted(() => ({ failing: new Set<string>() }));
// A controllable readFileSync for the transient read-failure paths: enrolled
// paths throw EMFILE, everything else passes through.
// 一時的な読み込み失敗の経路用に制御可能な readFileSync。登録パスは EMFILE を投げ、それ以外は素通し。
const readFileSyncControl = vi.hoisted(() => ({ failing: new Set<string>() }));
// A controllable writeFileSync for the write-failure paths: enrolled path
// prefixes throw EACCES, everything else passes through — the failure is
// enforced in code, so it also fails for runners whose uid ignores mode
// bits (root).
//
// 日本語
// 書き込み失敗の経路用に制御可能な writeFileSync。登録したパス接頭辞に一致すれば EACCES を投げ、
// それ以外は素通し。失敗をコードで強制するので、モードビットを無視する uid（root）のランナーでも失敗する。
const writeFileSyncControl = vi.hoisted(() => ({
  failingPrefix: new Set<string>(),
}));
// A controllable chmodSync for the owner-only-heal failure path: enrolled
// paths throw EPERM, as a chmod refused by the owner or the mount does,
// everything else passes through.
//
// 日本語
// 「所有者のみ権限への修復（owner-only heal）」が失敗する経路用の制御可能な chmodSync。登録パスは、
// 所有者やマウントが chmod を拒否したときと同様に EPERM を投げ、それ以外は素通し。
const chmodSyncControl = vi.hoisted(() => ({ failing: new Set<string>() }));
// The warn channel of the module under test: a best-effort step that
// degrades must say so, and the suite can only see that through the logger.
// Transparent: every call still reaches the real logger.
//
// 日本語
// テスト対象モジュールの warn 出力の記録。ベストエフォートの処理が劣化動作したときはそれを
// 報告しなければならず、テストからはロガー経由でしかそれを観測できない。
// 透過的: どの呼び出しも本物のロガーに届く。
const debugWarnings = vi.hoisted(() => ({ messages: [] as string[] }));
// A count of the blocking ps consults the module under test issues:
// every process-table read goes through one execFileSync, so a fanout that
// should share one consult shows up as a count here. Transparent: every
// call passes through.
//
// 日本語
// テスト対象モジュールが発行するブロッキングな ps 呼び出しの回数。プロセス表の読み取りは必ず
// 1 回の execFileSync を通るので、本来 1 回の参照を共有すべき一斉処理（fanout）が何回 ps を呼んだかが
// ここに数として現れる。透過的: どの呼び出しも素通しする。
const psExecCount = vi.hoisted(() => ({ count: 0 }));
// 【補足】以下 3 つの vi.mock は、本物の実装（importOriginal）を展開した上で一部の関数だけを
// 上記の制御オブジェクトを参照するラッパーに差し替える。テスト側は Set にパスを足し引きするだけで
// 特定のファイル操作を失敗させられる。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: ((...args: unknown[]) => {
      psExecCount.count += 1;
      return (actual.execFileSync as (...a: unknown[]) => unknown)(...args);
    }) as unknown as typeof actual.execFileSync,
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: ((target: unknown, ...rest: unknown[]): unknown => {
      if (
        typeof target === 'string' &&
        [...writeFileSyncControl.failingPrefix].some((prefix) =>
          target.startsWith(prefix),
        )
      ) {
        throw Object.assign(new Error(`EACCES: cannot write ${target}`), {
          code: 'EACCES',
        });
      }
      return (actual.writeFileSync as (...args: unknown[]) => unknown)(
        target,
        ...rest,
      );
    }) as typeof actual.writeFileSync,
    rmSync: (
      target: Parameters<typeof actual.rmSync>[0],
      options?: Parameters<typeof actual.rmSync>[1],
    ) => {
      if (typeof target === 'string' && rmSyncControl.failing.has(target)) {
        throw Object.assign(new Error(`EACCES: cannot remove ${target}`), {
          code: 'EACCES',
        });
      }
      return actual.rmSync(target, options);
    },
    chmodSync: ((target: unknown, ...rest: unknown[]): unknown => {
      if (typeof target === 'string' && chmodSyncControl.failing.has(target)) {
        throw Object.assign(new Error(`EPERM: cannot chmod ${target}`), {
          code: 'EPERM',
        });
      }
      return (actual.chmodSync as (...args: unknown[]) => unknown)(
        target,
        ...rest,
      );
    }) as typeof actual.chmodSync,
    readFileSync: ((target: unknown, ...rest: unknown[]): unknown => {
      if (
        typeof target === 'string' &&
        readFileSyncControl.failing.has(target)
      ) {
        throw Object.assign(new Error(`EMFILE: too many open files`), {
          code: 'EMFILE',
        });
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(
        target,
        ...rest,
      );
    }) as typeof actual.readFileSync,
  };
});

vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
      >();
    return {
      ...actual,
      createDebugLogger: (tag?: string) => {
        const logger = actual.createDebugLogger(tag);
        return {
          ...logger,
          warn: (...args: unknown[]) => {
            debugWarnings.messages.push(args.map(String).join(' '));
            logger.warn(...args);
          },
        };
      },
    };
  },
);

const POSIX = process.platform !== 'win32';

// 【補足】指定のワーカー情報とグループ一覧で台帳ファイルを直接書くヘルパー（testInternals.writeLedgerDocument
// を使う）。「クラッシュしたワーカーが残した台帳」をスイープ系テストの入力として用意するのに使う。
function makeLedgerFile(
  file: string,
  worker: { pid: number; pgid?: number; startedAt?: number },
  groups: Array<{ pgid: number; startedAt: number; callId?: string }> = [],
): void {
  testInternals.writeLedgerDocument(
    file,
    {
      pid: worker.pid,
      pgid: worker.pgid ?? worker.pid,
      incarnation: 'incarnation-1',
      startedAt: worker.startedAt ?? Date.now(),
    },
    groups.map((group, index) => ({
      pgid: group.pgid,
      startedAt: group.startedAt,
      callId: group.callId ?? `call-${index}`,
    })),
  );
}

/**
 * A real process group led by its own pid, holding a plain sleeper. The
 * ChildProcess is kept — with an exit listener — so the host reaps the
 * zombie at once instead of leaving it for the group liveness probes.
 *
 * 日本語
 * 自身の pid をリーダーとする本物のプロセスグループを作り、ただの sleep を走らせる。
 * ChildProcess は exit リスナー付きで保持しておくので、ゾンビプロセスはグループの生存確認
 * （liveness probe）に残されず、ホスト（このテストプロセス）によってすぐ回収（reap）される。
 * 【補足】detached: true で新しいプロセスグループのリーダーになる（pgid === pid）。
 * unref() はこの子プロセスが Node のイベントループを生かし続けないようにする。
 */
function spawnGroupLeader(command = 'sleep', args: string[] = ['300']) {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  child.on('exit', () => undefined);
  if (!child.pid) throw new Error('spawn failed');
  return child;
}

async function settledGroupTable(pgid: number): Promise<void> {
  // A fresh pgid can collide with a leaderless stranger group still dying on
  // a busy host; an old stranger member would read the young leader's record
  // as 'ours'. Wait until the table shows this group alone before an age
  // judgement runs against it.
  //
  // The leader's elapsed column must also be datable: on some hosts ps
  // reports a just-born process with the negative-elapsed wraparound (e.g.
  // 441077234-00:18:40, which parsePsElapsed rightly rejects) until it ages
  // past the glitch, and an undatable row judges 'unknown' — never 'ours',
  // never 'recycled' — so a sweep that must identify the process holds it
  // instead of killing it.
  //
  // 日本語
  // 新しい pgid は、忙しいホスト上でまだ終了途中の「リーダー不在の他人のグループ」と衝突しうる。
  // その他人グループの古いメンバーがいると、若いリーダーの記録を「自分たちのもの（ours）」と
  // 誤読しかねない。そこで、年齢判定を行う前に、プロセス表にこのグループだけが見える状態になるまで待つ。
  //
  // さらにリーダーの経過時間（elapsed）列が日時として解釈可能である必要もある。ホストによっては
  // 生まれたばかりのプロセスについて ps が負の経過時間のラップアラウンド値
  // （例: 441077234-00:18:40。parsePsElapsed は正しくこれを拒否する）をしばらく報告し続ける。
  // 日時を判定できない行は 'unknown' と判定され —— 'ours' にも 'recycled' にもならない ——、
  // プロセスの同一性確認が必要なスイープはそれを kill せず保留（hold）してしまう。
  await waitFor(() => {
    const members = [...queryProcessTable().values()].filter(
      (row) => row.pgid === pgid,
    );
    const leader = members[0];
    return members.length === 1 &&
      leader!.pid === pgid &&
      leader!.runningMs !== undefined
      ? true
      : undefined;
  });
}

// 【補足】後始末用: まずグループ全体（負の pid 指定）に SIGKILL、失敗したら単一プロセスに SIGKILL。
function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone already
      // 既に終了している
    }
  }
}

// 【補足】probe が undefined 以外を返すまで 25ms 間隔でポーリングし、その値を返す。
// timeoutMs（既定 10 秒）を過ぎたら例外。ジェネリクス <T> で probe の戻り値型をそのまま返す。
async function waitFor<T>(
  probe: () => T | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('Managed Runtime ledger', () => {
  // 【補足】root: テストごとの一時ディレクトリ。strays: テスト中に起動したプロセスグループで、
  // テストが失敗しても afterEach で確実に kill して残さないための登録先。
  let root: string;
  const strays = new Set<ReturnType<typeof spawnGroupLeader>>();

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-m5c-ledger-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const child of strays) {
      if (child.pid) killGroup(child.pid);
    }
    strays.clear();
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】ワーカー側（ManagedRuntimeLedger インスタンス）の台帳ファイル作成・グループ記録・剪定・
  // 終了時の kill（killOutstanding）・待機（waitForGroupExit）・完了（complete）を検証するグループ。
  describe('worker-side document', () => {
    it.skipIf(!POSIX)(
      'creates the ledger directory and staging-written file owner-only',
      async () => {
        // The ledger names live pids and call ids: another local user able
        // to traverse $HOME/.qwen must not read them, so both the directory
        // and every file the tmp+rename dance produces land owner-only
        // regardless of the ambient umask.
        // 台帳には稼働中の pid や呼び出し ID が書かれる。$HOME/.qwen をたどれる他のローカルユーザーに
        // 読まれてはならないので、ディレクトリも、一時ファイル + rename の手順で作られるすべてのファイルも、
        // 周囲の umask に関係なく所有者のみ（ディレクトリ 0700 / ファイル 0600）で作られることを検証する。
        const ledgerDir = path.join(root, 'owned');
        const workFile = path.join(ledgerDir, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        ledger.addGroup({ pgid: 4242, callId: 'c1', startedAt: 123 });
        expect(statSync(ledgerDir).mode & 0o777).toBe(0o700);
        expect(statSync(workFile).mode & 0o777).toBe(0o600);
      },
    );

    it.skipIf(!POSIX)(
      'tightens a ledger directory an earlier build left loose',
      async () => {
        // mkdirSync's mode applies only at creation, so a directory left
        // loose by a pre-hardening build must be chmod'd back to owner-only
        // or the pids inside stay listable by another local user.
        // mkdirSync の mode は作成時にしか効かないので、強化前の古いビルドが緩い権限で残した
        // ディレクトリは chmod で所有者のみに戻さなければならない。さもないと中の pid が
        // 他のローカルユーザーから一覧できたままになる。
        const ledgerDir = path.join(root, 'loose');
        await mkdir(ledgerDir, { recursive: true });
        chmodSync(ledgerDir, 0o755);
        ManagedRuntimeLedger.create({
          workFile: path.join(ledgerDir, 'ledger.json'),
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        expect(statSync(ledgerDir).mode & 0o777).toBe(0o700);
      },
    );

    it.skipIf(!POSIX)(
      'tightens only the ledger directory, never the shared ancestors above it',
      async () => {
        // The tmp tree above the ledger dir holds checkpoints, history and
        // logs owned by other features and shared across sessions: only the
        // leaf is ours to make owner-only.
        // 台帳ディレクトリより上の tmp ツリーには、他の機能が所有しセッション間で共有される
        // チェックポイント・履歴・ログがある。所有者のみに絞ってよいのは末端（leaf）だけ。
        const control = path.join(root, 'ambient');
        await mkdir(control, { recursive: true });
        const ambient = statSync(control).mode & 0o777;
        const ledgerDir = path.join(root, 'shared', 'managed-runtime');
        ManagedRuntimeLedger.create({
          workFile: path.join(ledgerDir, 'ledger.json'),
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        expect(statSync(ledgerDir).mode & 0o777).toBe(0o700);
        expect(statSync(path.dirname(ledgerDir)).mode & 0o777).toBe(ambient);
      },
    );

    it.skipIf(!POSIX)(
      'still writes the ledger when the directory refuses the chmod, and says so',
      async () => {
        // A chmod the owner or the mount refuses — a root-created leaf, a
        // shared CI cache, sshfs/CIFS — must not fail the creation: the
        // directory stays writable, the ledger lands, and the silent
        // degradation is warned instead of swallowed.
        // 所有者やマウントが拒否する chmod（root が作った末端、共有 CI キャッシュ、sshfs/CIFS など）で
        // 作成自体を失敗させてはならない。ディレクトリは書き込み可能なままで台帳は書かれ、
        // 黙って劣化動作するのではなく警告（warn）を出す。
        const ledgerDir = path.join(root, 'unchmoddable');
        const workFile = path.join(ledgerDir, 'ledger.json');
        chmodSyncControl.failing.add(ledgerDir);
        debugWarnings.messages.length = 0;
        try {
          const ledger = ManagedRuntimeLedger.create({
            workFile,
            worker: {
              pid: process.pid,
              pgid: process.pid,
              incarnation: 'inc',
              startedAt: Date.now(),
            },
          });
          ledger.addGroup({ pgid: 4242, callId: 'c1', startedAt: 123 });
        } finally {
          chmodSyncControl.failing.delete(ledgerDir);
        }
        const written = JSON.parse(await readFile(workFile, 'utf8')) as {
          version: number;
          groups: Array<{ pgid: number }>;
        };
        expect(written.version).toBe(1);
        expect(written.groups.map((group) => group.pgid)).toContain(4242);
        expect(
          debugWarnings.messages.some((message) => message.includes(ledgerDir)),
        ).toBe(true);
      },
    );

    // 【補足】create() 時点でワーカー自身の記録（version / pid / incarnation、groups は空）が書かれ、
    // addGroup() の直後（await を挟まない同期書き込み）にはグループがディスクに反映されていることを検証する。
    // クラッシュ直前に記録したグループも失われないことが台帳の前提。
    it('writes the worker record at creation and persists groups synchronously', async () => {
      const workFile = path.join(root, 'nested', 'ledger.json');
      const ledger = ManagedRuntimeLedger.create({
        workFile,
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'inc',
          startedAt: Date.now(),
        },
      });
      const written = JSON.parse(await readFile(workFile, 'utf8')) as {
        version: number;
        worker: { pid: number; incarnation: string };
        groups: unknown[];
      };
      expect(written.version).toBe(1);
      expect(written.worker.pid).toBe(process.pid);
      expect(written.worker.incarnation).toBe('inc');
      expect(written.groups).toEqual([]);

      ledger.addGroup({ pgid: 4242, callId: 'c1', startedAt: 123 });
      // A synchronous write: the truth is on disk before the next step runs.
      // 同期書き込み: 次の処理が走る前に、正しい内容がディスク上にある。
      const updated = JSON.parse(await readFile(workFile, 'utf8')) as {
        groups: Array<{
          pgid: number;
          callId: string;
          startedAt: number;
          uptimeMs: number;
        }>;
      };
      expect(updated.groups).toEqual([
        {
          pgid: 4242,
          callId: 'c1',
          startedAt: 123,
          uptimeMs: expect.any(Number),
        },
      ]);
      expect(ledger.outstandingGroups()).toHaveLength(1);
    });

    // 【補足】addGroup はまずディスクに永続化してからメモリ上の一覧に追加する。そのため書き込みに失敗すると
    // 例外になり、メモリ（outstandingGroups）とディスク（台帳ファイル）のどちらにもグループが残らない
    // （両者の食い違いを作らない）ことを検証する。
    it.skipIf(!POSIX)(
      'addGroup records durably first, so a write failure leaves both views holding nothing',
      async () => {
        const workFile = path.join(root, 'ledger.json');
        testInternals.writeLedgerDocument(
          workFile,
          {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
          [],
        );
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        // Every write from here fails: the tmp staging cannot be created.
        // Enforced in code (mock), not by mode bits — root runners fail it
        // exactly like everyone else.
        // ここから先の書き込みはすべて失敗する: 一時ステージングファイル（.tmp）を作れない。
        // モードビットではなくコード（モック）で強制するので、root のランナーでも他と同様に失敗する。
        writeFileSyncControl.failingPrefix.add(`${workFile}.tmp`);
        const proc = spawnGroupLeader();
        strays.add(proc);
        try {
          expect(() =>
            ledger.addGroup({
              pgid: proc.pid!,
              callId: 'c1',
              startedAt: Date.now(),
            }),
          ).toThrow();
          expect(ledger.outstandingGroups()).toHaveLength(0);
          const onDisk = testInternals.readLedgerDocument(workFile);
          expect(onDisk?.groups).toEqual([]);
        } finally {
          writeFileSyncControl.failingPrefix.clear();
          killGroup(proc.pid!);
          strays.delete(proc);
        }
      },
    );

    // 【補足】prune() は生存中のグループは残し、終了（gone）が確認できたグループだけを一覧から外して
    // 台帳ファイルを書き直すことを検証する。
    it.skipIf(!POSIX)(
      'prunes only groups that are gone and rewrites on change',
      async () => {
        const workFile = path.join(root, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        const proc = spawnGroupLeader();
        strays.add(proc);
        const live = proc.pid!;
        ledger.addGroup({ pgid: live, callId: 'c1', startedAt: Date.now() });
        ledger.prune();
        expect(ledger.outstandingGroups()).toHaveLength(1);
        killGroup(live);
        strays.delete(proc);
        await waitFor(() =>
          processGroupLiveness(live) === 'gone' ? true : undefined,
        );
        ledger.prune();
        expect(ledger.outstandingGroups()).toHaveLength(0);
        const written = JSON.parse(await readFile(workFile, 'utf8')) as {
          groups: unknown[];
        };
        expect(written.groups).toEqual([]);
      },
    );

    it.skipIf(!POSIX)(
      'killOutstanding consults the process table once for the whole fanout, not once per group',
      async () => {
        // Three outstanding groups judged at once must cost ONE blocking ps
        // consult (plus the prune's own): a poll per waiter would fork the
        // same ps three times ahead of the budget's first await. The counts
        // are exact because the pass settles inside one liveness interval:
        // the prune consults once, the fanout's shared reader once more —
        // never a per-group refresh.
        // 一度に判定する 3 つの未処理グループにかかるブロッキングな ps 呼び出しは 1 回（＋ prune 自身の 1 回）
        // でなければならない。待機者ごとにポーリングすると、予算時間の最初の await より前に同じ ps を
        // 3 回 fork してしまう。回数が厳密に決まるのは、この処理が 1 回の生存確認間隔内で完了するから:
        // prune が 1 回、一斉処理（fanout）で共有する読み取りがもう 1 回 —— グループごとの再取得は決してない。
        const workFile = path.join(root, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        const procs = [
          spawnGroupLeader(),
          spawnGroupLeader(),
          spawnGroupLeader(),
        ];
        for (const proc of procs) {
          strays.add(proc);
          ledger.addGroup({
            pgid: proc.pid!,
            callId: `c-${proc.pid}`,
            startedAt: Date.now(),
          });
        }
        try {
          const before = psExecCount.count;
          await ledger.killOutstanding(600);
          expect(ledger.outstandingGroups()).toEqual([]);
          expect(psExecCount.count - before).toBe(2);
        } finally {
          for (const proc of procs) {
            killGroup(proc.pid!);
            strays.delete(proc);
          }
        }
      },
    );

    // 【補足】waitForGroupExit は、終了が確認できたグループを一覧から外すことを検証する。
    it.skipIf(!POSIX)(
      'waitForGroupExit drops a group whose exit is proven',
      async () => {
        const workFile = path.join(root, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        const proc = spawnGroupLeader();
        strays.add(proc);
        const live = proc.pid!;
        ledger.addGroup({ pgid: live, callId: 'c1', startedAt: Date.now() });
        killGroup(live);
        strays.delete(proc);
        await ledger.waitForGroupExit(live, 5_000);
        expect(ledger.outstandingGroups()).toHaveLength(0);
      },
    );

    // 【補足】killOutstanding は記録済みの全グループに SIGKILL を送り、全て終了すれば残りは空。
    // complete() は未処理グループが無いときに台帳ファイルを削除して true を返すことを検証する。
    it.skipIf(!POSIX)(
      'killOutstanding SIGKILLs every recorded group and a complete ledger deletes itself',
      async () => {
        const workFile = path.join(root, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        const proc = spawnGroupLeader();
        strays.add(proc);
        const live = proc.pid!;
        ledger.addGroup({ pgid: live, callId: 'c1', startedAt: Date.now() });
        const remaining = await ledger.killOutstanding(5_000);
        strays.delete(proc);
        expect(remaining).toEqual([]);
        expect(ledger.complete()).toBe(true);
        expect(existsSync(workFile)).toBe(false);
      },
    );

    it.skipIf(!POSIX)(
      'killOutstanding prunes the provably-dead instead of signalling them',
      async () => {
        // A pgid recycled after its owner's death can look like a survivor;
        // the close sweep answers only for groups that still need a signal.
        // 所有者の終了後に再利用された pgid は、生き残りのように見えることがある。
        // 終了時スイープが責任を持つのは、まだシグナルが必要なグループだけ。
        // 【補足】存在しない pgid（42424242）は「確実に終了済み」として剪定され、kill は呼ばれない。
        const killSpy = vi.spyOn(process, 'kill');
        const workFile = path.join(root, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        const deadPgid = 42424242;
        ledger.addGroup({ pgid: deadPgid, callId: 'c1', startedAt: 1 });
        const remaining = await ledger.killOutstanding(5_000);
        expect(remaining).toEqual([]);
        expect(killSpy).not.toHaveBeenCalledWith(-deadPgid, 'SIGKILL');
        expect(ledger.complete()).toBe(true);
      },
    );

    it.skipIf(!POSIX)(
      'resolves a recycled group id instead of settling or signalling it',
      async () => {
        // The record is an hour old; the group answering on the id is
        // milliseconds old. The pid was recycled after the recorded group
        // died: the worker must neither settle the call against the
        // impostor's liveness nor SIGKILL its group at close.
        // 記録は 1 時間前のものだが、その ID で応答するグループは生まれて数ミリ秒しか経っていない。
        // 記録されたグループが終了した後に pid が再利用されたということ。ワーカーは、この偽物（impostor）の
        // 生存状態を根拠に呼び出しを確定させてはならず、終了時にそのグループを SIGKILL してもならない。
        // 【補足】waitForGroupExit は 'gone'（記録したグループはもう居ない）を返し、偽物は生きたまま残る。
        const workFile = path.join(root, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        const proc = spawnGroupLeader();
        strays.add(proc);
        const younger = proc.pid!;
        await settledGroupTable(younger);
        ledger.addGroup({
          pgid: younger,
          callId: 'c1',
          startedAt: Date.now() - 3_600_000,
        });
        await expect(ledger.waitForGroupExit(younger, 2_000)).resolves.toBe(
          'gone',
        );
        expect(processGroupLiveness(younger)).toBe('alive');
        expect(ledger.outstandingGroups()).toHaveLength(0);

        ledger.addGroup({
          pgid: younger,
          callId: 'c2',
          startedAt: Date.now() - 3_600_000,
        });
        const killSpy = vi.spyOn(process, 'kill');
        const remaining = await ledger.killOutstanding(1_000);
        expect(remaining).toEqual([]);
        expect(killSpy).not.toHaveBeenCalledWith(-younger, 'SIGKILL');
        expect(processGroupLiveness(younger)).toBe('alive');
        expect(ledger.complete()).toBe(true);
      },
    );

    it.skipIf(!POSIX)(
      'waitForGroupExit drops only the record it judged, never a re-recorded one',
      async () => {
        // The group outlives the wait's first judgement; the id is then
        // re-recorded for new work. The waiter's proof was about the old
        // record: the new one stays.
        // グループが待機の最初の判定より長生きし、その後同じ ID が新しい作業のために再記録される。
        // 待機者の証明は古い記録についてのものなので、新しい記録は残る。
        const workFile = path.join(root, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        const proc = spawnGroupLeader();
        strays.add(proc);
        const live = proc.pid!;
        ledger.addGroup({ pgid: live, callId: 'c1', startedAt: Date.now() });
        const waiter = ledger.waitForGroupExit(live, 2_000);
        // Land the re-record while the waiter is parked between polls.
        // 待機者がポーリングの合間で止まっている間に再記録を入れる。
        await new Promise((resolve) => setTimeout(resolve, 10));
        ledger.addGroup({ pgid: live, callId: 'c2', startedAt: Date.now() });
        killGroup(live);
        strays.delete(proc);
        await expect(waiter).resolves.toBe('gone');
        expect(ledger.outstandingGroups().map((group) => group.callId)).toEqual(
          ['c2'],
        );
        const written = JSON.parse(await readFile(workFile, 'utf8')) as {
          groups: Array<{ callId: string }>;
        };
        expect(written.groups.map((group) => group.callId)).toEqual(['c2']);
      },
    );

    it.skipIf(!POSIX)(
      'waitForGroupExit does not settle while a SIGTERM-ignoring member outlives the leader',
      async () => {
        // The M5a witness shape in front of a present ledger: the leader is
        // gone, but a member that ignores SIGTERM keeps the id alive — a
        // leader-only probe would mis-read the group as 'gone'.
        // 台帳がある状態での M5a の証人（witness）パターン: リーダーは終了したが、SIGTERM を無視する
        // メンバーがその ID を生かし続けている。リーダーだけを調べる確認方法ではグループを 'gone' と誤読してしまう。
        // 【補足】bash（リーダー）の子として SIGTERM を無視する node プロセスを起動し、準備完了をファイルで通知させる。
        const workFile = path.join(root, 'ledger.json');
        const ledger = ManagedRuntimeLedger.create({
          workFile,
          worker: {
            pid: process.pid,
            pgid: process.pid,
            incarnation: 'inc',
            startedAt: Date.now(),
          },
        });
        const memberReady = path.join(root, 'member-ready');
        const child = spawn(
          'bash',
          [
            '-c',
            `"${process.execPath}" -e 'process.on("SIGTERM",()=>{});require("node:fs").writeFileSync(process.env.MEMBER_READY,"ready");setInterval(()=>{},500)' & wait`,
          ],
          {
            detached: true,
            stdio: 'ignore',
            env: { ...process.env, MEMBER_READY: memberReady },
          },
        );
        child.unref();
        child.on('exit', () => undefined);
        if (!child.pid) throw new Error('spawn failed');
        strays.add(child);
        const pgid = child.pid;
        ledger.addGroup({ pgid, callId: 'c1', startedAt: Date.now() });

        // TERM only once the member's handler is armed — its own sentinel,
        // written after the handler registers: a process-table row (even the
        // leader's own, whose command line carries the same string) would
        // answer before the handler exists and make the probe racy.
        // メンバーのハンドラーが有効になってから TERM を送る —— ハンドラー登録後に書かれる専用の目印
        // （sentinel）ファイルで判断する。プロセス表の行（同じ文字列をコマンドラインに含むリーダー自身の行でさえ）
        // ではハンドラーが存在する前に応答してしまい、確認が競合状態（racy）になる。
        await waitFor(() => (existsSync(memberReady) ? true : undefined));
        // TERM the group: the bash leader dies, the member ignores it.
        // グループに TERM を送る: bash のリーダーは死に、メンバーは無視する。
        process.kill(-pgid, 'SIGTERM');
        await expect(ledger.waitForGroupExit(pgid, 800)).resolves.toBe('alive');
        expect(ledger.outstandingGroups().map((group) => group.pgid)).toContain(
          pgid,
        );

        process.kill(-pgid, 'SIGKILL');
        strays.delete(child);
        await expect(ledger.waitForGroupExit(pgid, 5_000)).resolves.toBe(
          'gone',
        );
        expect(ledger.outstandingGroups()).toHaveLength(0);
      },
    );

    // 【補足】グループの終了が証明できない間は、complete() は false を返し台帳ファイルを消さないことを検証する
    // （証明できないものを消すと、後のスイープで孤児グループを追跡できなくなるため）。
    it('complete() keeps the file while a group stays unproven', async () => {
      const workFile = path.join(root, 'ledger.json');
      const ledger = ManagedRuntimeLedger.create({
        workFile,
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'inc',
          startedAt: Date.now(),
        },
      });
      const proc = POSIX ? spawnGroupLeader() : undefined;
      if (proc !== undefined) strays.add(proc);
      ledger.addGroup({
        pgid: proc?.pid ?? 42424242,
        callId: 'c1',
        startedAt: Date.now(),
      });
      vi.spyOn(
        // Force the proof to fail: prune cannot see the group die.
        // 証明を強制的に失敗させる: prune がグループの終了を観測できないようにする。
        ledger as unknown as { prune(): void },
        'prune',
      ).mockImplementation(() => undefined);
      expect(ledger.complete()).toBe(false);
      expect(existsSync(workFile)).toBe(true);
    });
  });

  // 【補足】ps コマンドの出力（プロセス表）の解析テスト。経過時間（etime）列は
  // "MM:SS" / "HH:MM:SS" / "D-HH:MM:SS" の表記があり、これをミリ秒に変換する。
  describe('ps table parsing', () => {
    it('parses the elapsed column in every ps spelling', () => {
      expect(parsePsElapsed('00:07')).toBe(7_000);
      expect(parsePsElapsed('12:34')).toBe(12 * 60_000 + 34_000);
      expect(parsePsElapsed('01:02:03')).toBe(3_723_000);
      expect(parsePsElapsed('2-03:04:05')).toBe(
        ((2 * 24 + 3) * 3600 + 4 * 60 + 5) * 1000,
      );
      expect(parsePsElapsed('nonsense')).toBeUndefined();
      expect(parsePsElapsed('1:2:3:4')).toBeUndefined();
      // procps's negative-elapsed wraparound: astronomically large days —
      // rejected outright, so its row can never flip a one-sided age test.
      // procps の負の経過時間のラップアラウンド: 天文学的に大きな日数 —— 即座に拒否するので、
      // その行が片側の年齢判定（「記録より古いか」）の結果をひっくり返すことはない。
      expect(parsePsElapsed('441077234-00:18:40')).toBeUndefined();
      expect(parsePsElapsed('99999-23:59:59')).toBeUndefined();
      // Four day digits is the accepted ceiling.
      // 日数は 4 桁までが受け付ける上限。
      expect(parsePsElapsed('9999-23:59:59')).toBe(
        (9999 * 24 * 3600 + 23 * 3600 + 59 * 60 + 59) * 1000,
      );
    });

    // 【補足】ps の行（pid pgid etime state args）を解析し、形式が壊れた行は捨てるが、経過時間だけが
    // 解釈できない行（not-a-time / ラップアラウンド値）は runningMs: undefined として残すことを検証する。
    // ゾンビ（state 'Z'）も行として保持される。
    it('parses table rows, skips the unparseable, and keeps the undatable', () => {
      const rows = testInternals.parseProcessTable(
        [
          '  123   100 00:05 S node worker.js managed-runtime-worker',
          '  456   100 01:02:03 S sleep 300',
          'garbage line',
          '  789   100 not-a-time S whatever',
          '  790   100 441077234-00:18:40 S node wrapped.js',
          '  791   100 00:07 Z node zombie.js',
        ].join('\n'),
      );
      expect(rows.get(123)).toMatchObject({
        pgid: 100,
        runningMs: 5_000,
        state: 'S',
        args: 'node worker.js managed-runtime-worker',
      });
      expect(rows.get(456)?.args).toBe('sleep 300');
      // A real row whose elapsed column cannot be dated stays in the table
      // as an undatable member — dropping it would read its group as empty.
      // 経過時間列を日時として解釈できない実在の行は、「日時不明のメンバー」として表に残す ——
      // 捨ててしまうと、そのグループを空（誰もいない）と誤読してしまう。
      expect(rows.get(789)).toMatchObject({ pgid: 100, runningMs: undefined });
      expect(rows.get(790)).toMatchObject({
        pgid: 100,
        runningMs: undefined,
        args: 'node wrapped.js',
      });
      expect(rows.get(791)).toMatchObject({ pgid: 100, state: 'Z' });
    });

    // 【補足】実際に ps を呼び、このテストプロセス自身の行（状態・引数・経過時間）が取れることを検証する。
    it.skipIf(!POSIX)(
      'queries the live table on POSIX and finds this process',
      () => {
        const table = queryProcessTable();
        const row = table.get(process.pid);
        expect(row).toBeDefined();
        expect(row!.state).toBeDefined();
        expect(row!.args.length).toBeGreaterThan(0);
        expect(row!.runningMs).toBeGreaterThanOrEqual(0);
      },
    );

    it.skipIf(!POSIX)(
      'reads full command lines however narrow the inherited COLUMNS is',
      async () => {
        // procps truncates every row to COLUMNS even into a pipe, and the
        // identity markers are matched at the END of the args column: a
        // narrow inherited width would cut the marker off a live row and
        // read the process as someone else's.
        // procps はパイプ出力であっても各行を COLUMNS 幅で切り詰める。同一性の目印（marker）は
        // args 列の「末尾」で照合されるので、継承した幅が狭いと稼働中の行から目印が切り落とされ、
        // そのプロセスを他人のものと誤読してしまう。
        // 【補足】COLUMNS=40 にしても、200 文字超の目印が args に完全に含まれることを確認する。
        const marker = `managed-runtime-worker-${'x'.repeat(200)}-end`;
        const child = spawn(
          process.execPath,
          ['-e', 'setTimeout(() => {}, 10_000)', marker],
          { detached: true, stdio: 'ignore' },
        );
        child.unref();
        child.on('exit', () => undefined);
        if (!child.pid) throw new Error('spawn failed');
        strays.add(child);
        const previous = process.env['COLUMNS'];
        process.env['COLUMNS'] = '40';
        try {
          const row = await waitFor(() => queryProcessTable().get(child.pid!));
          expect(row.args).toContain(marker);
        } finally {
          if (previous === undefined) {
            delete process.env['COLUMNS'];
          } else {
            process.env['COLUMNS'] = previous;
          }
          killGroup(child.pid);
          strays.delete(child);
        }
      },
    );
  });

  // 【補足】プロセスグループ操作の基本関数（processGroupLiveness / signalProcessGroup）のテスト。
  describe('process-group primitives', () => {
    // 【補足】pgid 1（init）や 0（自分のグループを意味する）はシグナル対象として危険なので、
    // 何もせず 'gone' 扱いにすることを検証する（誤ってシステム全体や自分自身を kill しないため）。
    it('refuses ids that are not safe group leaders', () => {
      expect(processGroupLiveness(1)).toBe('gone');
      expect(signalProcessGroup(1, 'SIGKILL')).toBe('gone');
      expect(signalProcessGroup(0, 'SIGKILL')).toBe('gone');
    });

    // 【補足】本物のグループに SIGKILL を送ると 'sent'、終了後に生存確認すると 'gone'、
    // 再送しても 'gone' が返ることを検証する。
    it.skipIf(!POSIX)(
      'signals a real group and reports it gone afterwards',
      async () => {
        const proc = spawnGroupLeader();
        strays.add(proc);
        const live = proc.pid!;
        expect(processGroupLiveness(live)).toBe('alive');
        expect(signalProcessGroup(live, 'SIGKILL')).toBe('sent');
        await waitFor(() =>
          processGroupLiveness(live) === 'gone' ? true : undefined,
        );
        strays.delete(proc);
        expect(signalProcessGroup(live, 'SIGKILL')).toBe('gone');
      },
    );
  });

  // 【補足】sweepWorkerLedger: 1 つのワーカー台帳ファイルを読み、ワーカー本体と記録されたグループを
  // 同一性確認の上で終了させ、すべて証明できたら台帳を削除する関数のテスト。
  // 戻り値 'absent'（ファイル無し）/ 'proven'（全て終了を証明）、証明できない場合は
  // LedgerSweepUnprovenError（remaining に残存 pgid）を投げる。
  // sys オプションで signal / liveness / table（ps）/ platform を差し替え、プロセスを起動せずに判定ロジックを検証できる。
  describe('sweepWorkerLedger', () => {
    it('the sweep report predicate pairs with the class that produces it', () => {
      // The acp-integration boundary reads the shape, never the class: a
      // rename on the producer must redden here, not degrade a message there.
      // acp-integration 側の境界はクラスではなく形（shape）だけを読む。生成側でリネームがあれば、
      // 向こうでメッセージが劣化するのではなく、ここでテストが赤くならなければならない。
      // 【補足】isUnprovenSweepReport（runtime/managed-quarantine-report.ts）は構造的な型ガード。
      expect(
        isUnprovenSweepReport(
          new LedgerSweepUnprovenError('/x/a.json', [4123], 'unproven'),
        ),
      ).toBe(true);
      expect(isUnprovenSweepReport(null)).toBe(false);
      expect(isUnprovenSweepReport({ workFile: 1, remaining: [] })).toBe(false);
      expect(isUnprovenSweepReport({ workFile: 'a' })).toBe(false);
    });

    // 【補足】台帳ファイルが無ければ何も証明せず 'absent' を返すことを検証する。
    it('answers absent for a missing file, having proven nothing', async () => {
      await expect(
        sweepWorkerLedger(path.join(root, 'absent.json')),
      ).resolves.toBe('absent');
    });

    // 【補足】JSON として読めない台帳は LedgerSweepUnprovenError で拒否し、
    // ワーカーの終了が確認済み（exitWitnessed）でも何も kill しないことを検証する。
    it('refuses an unreadable file and kills nothing', async () => {
      const workFile = path.join(root, 'corrupt.json');
      await writeFile(workFile, 'not json at all', 'utf8');
      const signal = vi.fn();
      await expect(
        sweepWorkerLedger(workFile, {
          exitWitnessed: true,
          sys: { signal, liveness: () => 'alive' },
        }),
      ).rejects.toBeInstanceOf(LedgerSweepUnprovenError);
      expect(signal).not.toHaveBeenCalled();
    });

    it('a momentarily unreadable ledger is retired by no sweep', async () => {
      // A read-side failure — EMFILE under fd pressure, EIO on a failing
      // tmpdir — is transient and says nothing about the bytes: even past
      // the debris age the ledger stays in place, rejected unproven rather
      // than retired, so the next pass reads it again.
      // 読み取り側の失敗 —— fd 不足による EMFILE、壊れかけの tmpdir での EIO —— は一時的なもので、
      // ファイルの中身については何も語らない。ゴミ（debris）とみなす経過時間を過ぎていても台帳はその場に残し、
      // 退役（retire: .unreadable へ改名）させずに unproven として拒否する。そうすれば次のパスで再度読める。
      const workFile = path.join(root, 'blocked.json');
      makeLedgerFile(workFile, { pid: 42424246 });
      const aged = new Date(Date.now() - 120_000);
      utimesSync(workFile, aged, aged);
      readFileSyncControl.failing.add(workFile);
      await expect(sweepWorkerLedger(workFile)).rejects.toBeInstanceOf(
        LedgerSweepUnprovenError,
      );
      expect(existsSync(workFile)).toBe(true);
      expect(existsSync(path.join(root, 'blocked.unreadable'))).toBe(false);

      // The transient failure past, the retry reads the same bytes clean.
      // 一時的な失敗が過ぎれば、再試行で同じ内容を正常に読める。
      readFileSyncControl.failing.delete(workFile);
      await expect(sweepWorkerLedger(workFile)).resolves.toBe('proven');
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】ワーカーの終了が確認済み（exitWitnessed: true）なら、記録された全グループを終了させ、
    // 台帳ファイルを削除することを検証する。
    it.skipIf(!POSIX)(
      'reaps every recorded group of a worker whose exit was witnessed',
      async () => {
        const workFile = path.join(root, 'ledger.json');
        const proc = spawnGroupLeader();
        strays.add(proc);
        const shell = proc.pid!;
        makeLedgerFile(workFile, { pid: 42424242 }, [
          { pgid: shell, startedAt: Date.now() },
        ]);
        await sweepWorkerLedger(workFile, { exitWitnessed: true });
        strays.delete(proc);
        expect(processGroupLiveness(shell)).toBe('gone');
        expect(existsSync(workFile)).toBe(false);
      },
    );

    it.skipIf(!POSIX)(
      'kills an orphaned worker that is provably still alive, but never a recycled pid',
      async () => {
        // "Ours": a live process whose command line carries the worker marker
        // and whose start time matches the record.
        // 「自分たちのもの（ours）」: コマンドラインにワーカーの目印を持ち、開始時刻が記録と一致する稼働中プロセス。
        // 【補足】ファイル名に 'managed-runtime-worker' を含むスクリプトで起動し、目印を持たせている。
        const fixture = path.join(root, 'managed-runtime-worker-fixture.js');
        await writeFile(fixture, 'setInterval(() => {}, 1000);', 'utf8');
        const ours = spawn(process.execPath, [fixture], {
          detached: true,
          stdio: 'ignore',
        });
        ours.unref();
        ours.on('exit', () => undefined);
        if (!ours.pid) throw new Error('spawn failed');
        strays.add(ours);
        const oursPid = ours.pid;
        // The sweep must date the worker's row to judge it ours; see
        // settledGroupTable.
        // スイープが ours と判定するには、ワーカーの行の日時が分かる必要がある。settledGroupTable を参照。
        await settledGroupTable(oursPid);
        const ourFile = path.join(root, 'ours.json');
        makeLedgerFile(ourFile, { pid: oursPid });
        await sweepWorkerLedger(ourFile, {});
        strays.delete(ours);
        expect(processGroupLiveness(oursPid)).toBe('gone');
        expect(existsSync(ourFile)).toBe(false);

        // "Not ours": a live process GROUP leader this sweep did not start —
        // alive, leading its own group, but its command line names no
        // Runtime worker. The identity branch must decide this, not the
        // first liveness probe: a pid that leads no group would be 'gone'
        // there and the branch never runs (a vitest fork leads no group).
        // 「自分たちのものではない」: このスイープが起動していない、稼働中のプロセスグループリーダー ——
        // 生きていて自分のグループを率いているが、コマンドラインに Runtime ワーカーの名が無い。
        // これを判定するのは最初の生存確認ではなく同一性判定の分岐でなければならない。グループを率いていない
        // pid だとそこで 'gone' になり、分岐自体が実行されない（vitest の fork はグループを率いていない）。
        // 【補足】他人のプロセスは kill されず生き残るが、台帳ファイル自体は削除される。
        const foreignScript = path.join(root, 'someone-else-fixture.js');
        await writeFile(foreignScript, 'setInterval(() => {}, 1000);', 'utf8');
        const foreign = spawn(process.execPath, [foreignScript], {
          detached: true,
          stdio: 'ignore',
        });
        foreign.unref();
        foreign.on('exit', () => undefined);
        if (!foreign.pid) throw new Error('spawn failed');
        strays.add(foreign);
        const foreignPid = foreign.pid;
        const foreignFile = path.join(root, 'foreign.json');
        makeLedgerFile(foreignFile, { pid: foreignPid });
        await sweepWorkerLedger(foreignFile, {});
        expect(() => process.kill(foreignPid, 0)).not.toThrow();
        expect(existsSync(foreignFile)).toBe(false);
      },
    );

    it.skipIf(!POSIX)(
      'resolves a recycled group id without killing the younger group',
      async () => {
        const workFile = path.join(root, 'ledger.json');
        const proc = spawnGroupLeader();
        strays.add(proc);
        const young = proc.pid!;
        await settledGroupTable(young);
        // The recorded group started an hour ago; the process answering now
        // is provably younger, so the id was recycled after the crash.
        // 記録されたグループは 1 時間前に開始したが、いま応答しているプロセスは明らかにそれより若い。
        // したがってクラッシュ後に ID が再利用されたと分かる（若いグループは kill しない）。
        makeLedgerFile(workFile, { pid: 42424242 }, [
          { pgid: young, startedAt: Date.now() - 3_600_000 },
        ]);
        await sweepWorkerLedger(workFile, {});
        expect(processGroupLiveness(young)).toBe('alive');
        expect(existsSync(workFile)).toBe(false);
        killGroup(young);
        strays.delete(proc);
      },
    );

    it.skipIf(!POSIX)(
      "holds a live sibling child's ledger rather than sweeping its worker",
      async () => {
        // A live worker whose ledger's host still answers for an ACP child:
        // its own lifecycle sweeps it; a sibling sweep never pre-empts.
        // 台帳のホストがまだ ACP child として応答している、稼働中のワーカー: それは自身のライフサイクルで
        // スイープされる。兄弟（sibling）のスイープが先回りして処理することは決してない。
        // 【補足】hostPid に生きている「qwen --acp」風のプロセスを指定すると、台帳は保留され誰も kill されない。
        const hostScript = path.join(root, 'qwen--acp-host-fixture.js');
        await writeFile(hostScript, 'setInterval(()=>{},100);', 'utf8');
        const host = spawn(process.execPath, [hostScript], {
          detached: true,
          stdio: 'ignore',
        });
        host.unref();
        host.on('exit', () => undefined);
        if (!host.pid) throw new Error('spawn failed');
        strays.add(host);
        const fixture = path.join(root, 'managed-runtime-worker-fixture.js');
        await writeFile(fixture, 'setInterval(() => {}, 1000);', 'utf8');
        const worker = spawn(process.execPath, [fixture], {
          detached: true,
          stdio: 'ignore',
        });
        worker.unref();
        worker.on('exit', () => undefined);
        if (!worker.pid) throw new Error('spawn failed');
        strays.add(worker);
        const sleeper = spawnGroupLeader();
        strays.add(sleeper);

        const workFile = path.join(root, 'ledger.json');
        testInternals.writeLedgerDocument(
          workFile,
          {
            pid: worker.pid,
            pgid: worker.pid,
            hostPid: host.pid,
            incarnation: 'incarnation-1',
            startedAt: Date.now(),
          },
          [{ pgid: sleeper.pid!, callId: 'call-1', startedAt: Date.now() }],
        );

        await sweepWorkerLedger(workFile, {});

        // Nothing died and the truth stayed with its owner.
        // 何も死なず、正しい記録（台帳）は所有者の手元に残った。
        expect(() => process.kill(host.pid!, 0)).not.toThrow();
        expect(processGroupLiveness(worker.pid!)).toBe('alive');
        expect(processGroupLiveness(sleeper.pid!)).toBe('alive');
        expect(existsSync(workFile)).toBe(true);
      },
    );

    // 【補足】台帳の hostPid が既に死んでいる（存在しない pid）なら、ワーカーは孤児とみなされ、
    // 同一性確認の上で終了させられ台帳も削除されることを検証する。
    it.skipIf(!POSIX)(
      'sweeps the orphan when the ledger names a host whose pid is dead',
      async () => {
        const fixture = path.join(root, 'managed-runtime-worker-fixture.js');
        await writeFile(fixture, 'setInterval(() => {}, 1000);', 'utf8');
        const worker = spawn(process.execPath, [fixture], {
          detached: true,
          stdio: 'ignore',
        });
        worker.unref();
        worker.on('exit', () => undefined);
        if (!worker.pid) throw new Error('spawn failed');
        strays.add(worker);
        // The sweep must date the worker's row to judge it ours; see
        // settledGroupTable.
        // スイープが ours と判定するには、ワーカーの行の日時が分かる必要がある。settledGroupTable を参照。
        await settledGroupTable(worker.pid);
        const workFile = path.join(root, 'ledger.json');
        testInternals.writeLedgerDocument(
          workFile,
          {
            pid: worker.pid,
            pgid: worker.pid,
            hostPid: 42424245,
            incarnation: 'incarnation-1',
            startedAt: Date.now(),
          },
          [],
        );
        await sweepWorkerLedger(workFile, {});
        expect(processGroupLiveness(worker.pid)).toBe('gone');
        strays.delete(worker);
        expect(existsSync(workFile)).toBe(false);
      },
    );

    // 【補足】シグナルを送っても生存確認が常に 'alive' のまま（証明が得られない）場合、
    // LedgerSweepUnprovenError の remaining に生き残り（ワーカー 101 とグループ 202, 303）を報告し、
    // 台帳ファイルは次のスイープのために残すことを検証する。
    it('keeps the file and reports the survivors when a proof stays out', async () => {
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
        { pgid: 303, startedAt: Date.now() },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          exitWitnessed: true,
          proofTimeoutMs: 300,
          sys: { signal, liveness: () => 'alive', table: () => undefined },
        }),
      ).rejects.toMatchObject({ remaining: [101, 202, 303] });
      expect(signal).toHaveBeenCalled();
      // The unproven truth stays on disk for the next sweep.
      // 証明できなかった記録は、次のスイープのためにディスク上に残る。
      expect(existsSync(workFile)).toBe(true);
      const kept = testInternals.readLedgerDocument(workFile);
      expect(kept?.groups.map((group) => group.pgid).sort()).toEqual([
        202, 303,
      ]);
    });

    it('sweeps a group the worker persisted after the sweep first read its ledger', async () => {
      // The orphan worker finishes one more Shell — and durably records its
      // group — after this sweep's read but before the sweep's SIGKILL lands.
      // A verdict earned from the stale snapshot would unlink the only record
      // of that group with the group still alive.
      // 孤児ワーカーが、このスイープの読み取り後・SIGKILL 到着前に Shell をもう 1 つ終え、そのグループを
      // 永続的に記録する。古いスナップショットに基づいて判定を下すと、グループがまだ生きているのに
      // そのグループの唯一の記録を削除してしまう。
      // 【補足】signal モックの中でワーカー kill のタイミングに台帳を書き換え、この競合を再現している。
      // スイープは最後に台帳を読み直し、新しく現れた 202 も kill 対象にする必要がある。
      const workFile = path.join(root, 'ledger.json');
      const worker = {
        pid: 101,
        pgid: 101,
        incarnation: 'incarnation-1',
        startedAt: Date.now(),
      };
      testInternals.writeLedgerDocument(workFile, worker, []);
      const alive = new Set([101, 202]);
      const signal = vi.fn((pgid: number) => {
        if (pgid === 101) {
          // The worker's last write, landing while the sweep proves the kill.
          // スイープが kill を証明している最中に届く、ワーカーの最後の書き込み。
          testInternals.writeLedgerDocument(workFile, worker, [
            { pgid: 202, callId: 'call-1', startedAt: Date.now() },
          ]);
          alive.delete(101);
        }
        return 'sent' as const;
      });
      const table = () =>
        new Map([
          [
            101,
            {
              pid: 101,
              pgid: 101,
              runningMs: 5_000,
              args: 'node dist/cli.js managed-runtime-worker',
            },
          ],
          [
            202,
            {
              pid: 202,
              pgid: 202,
              runningMs: 5_000,
              args: 'node our-shell.js',
            },
          ],
        ]);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
            signal,
            table,
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(101, 'SIGKILL');
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(true);
      const kept = testInternals.readLedgerDocument(workFile);
      expect(kept?.groups.map((group) => group.pgid)).toEqual([202]);
    });

    it('adopts a same-pgid record the final read carries over the swept snapshot', async () => {
      // The orphan worker replaces group 202's record — new call, new
      // stamps — after this sweep's first read: a pgid is not a record's
      // identity. The final read's record must displace the snapshot's, or
      // the identity judgement reads the young replacement group against
      // the stamps of the group its pgid used to name, calls it
      // 'recycled', and deletes the ledger with the group still running.
      // 孤児ワーカーが、このスイープの最初の読み取り後にグループ 202 の記録を置き換える（新しい呼び出し、
      // 新しいタイムスタンプ）。pgid は記録の同一性ではない。最後の読み取りで得た記録がスナップショットの
      // 記録を置き換えなければならない。さもないと、同一性判定は若い置き換え後のグループを、以前その pgid が
      // 指していたグループのタイムスタンプと比較して 'recycled' と判定し、グループが動いているのに台帳を削除してしまう。
      const workFile = path.join(root, 'ledger.json');
      const worker = {
        pid: 101,
        pgid: 101,
        incarnation: 'incarnation-1',
        startedAt: Date.now() - 90_000,
      };
      testInternals.writeLedgerDocument(workFile, worker, [
        { pgid: 202, callId: 'call-old', startedAt: Date.now() - 60_000 },
      ]);
      const alive = new Set([101, 202]);
      const signal = vi.fn((pgid: number) => {
        alive.delete(pgid);
        if (pgid === 101) {
          // The replacement publish, landing while the sweep proves the kill.
          // スイープが kill を証明している最中に届く、置き換えの書き込み。
          testInternals.writeLedgerDocument(workFile, worker, [
            { pgid: 202, callId: 'call-new', startedAt: Date.now() },
          ]);
        }
        return 'sent' as const;
      });
      const table = () =>
        new Map([
          [
            101,
            {
              pid: 101,
              pgid: 101,
              runningMs: 90_000,
              args: 'node dist/cli.js managed-runtime-worker',
            },
          ],
          [
            202,
            {
              pid: 202,
              pgid: 202,
              runningMs: 1_000,
              args: 'node our-shell.js',
            },
          ],
        ]);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
            signal,
            table,
          },
        }),
      ).resolves.toBe('proven');
      // 'recycled' would have left the young group unsignalled and alive.
      // 'recycled' と判定していたら、若いグループはシグナルを受けずに生き残っていた。
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】唯一の生きたメンバーの年齢が日時不明なグループは、unproven として保留されることを検証する。
    it('holds a group whose only live member carries an undatable age', async () => {
      // procps's negative-elapsed wraparound makes a real row undatable;
      // the row still counts as a member, so the group must judge
      // 'unknown' — held unproven, never silently resolved 'gone' while the
      // group keeps running with its ledger deleted.
      // procps の負の経過時間ラップアラウンドは、実在する行を日時不明にする。その行もメンバーとして数えるので、
      // グループの判定は 'unknown' —— unproven として保留 —— でなければならず、グループが動き続けているのに
      // 台帳を削除して黙って 'gone' と解決してはならない。
      // 【補足】ワーカー終了が未確認（exitWitnessed なし）なので、同一性が判定できないグループには signal も送らない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      const alive = new Set([202]);
      const signal = vi.fn(() => 'sent' as const);
      const table = () =>
        new Map([
          [
            202,
            {
              pid: 202,
              pgid: 202,
              // The wrapped etime: present and running, but undatable.
              // ラップアラウンドした etime: 存在して動いているが、日時は判定できない。
              runningMs: undefined,
              args: 'node wrapped.js',
            },
          ],
        ]);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
            signal,
            table,
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).not.toHaveBeenCalled();
      const kept = testInternals.readLedgerDocument(workFile);
      expect(kept?.groups.map((group) => group.pgid)).toEqual([202]);
    });

    // 【補足】ワーカー終了が確認済み（exitWitnessed）なら、日時不明のグループにも SIGKILL を送って停止させることを検証する。
    it('a witnessed sweep signals a group whose member age is undatable', async () => {
      // The witness names the group the dead worker's; the undatable age
      // only bars the silent-resolve paths, never the witnessed stop.
      // 証人（ワーカー終了の確認）が、このグループは死んだワーカーのものだと示している。日時不明の年齢が
      // 妨げるのは「黙って解決する」経路だけで、証人付きの停止（kill）は妨げない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      const alive = new Set([202]);
      const signal = vi.fn((pgid: number) => {
        alive.delete(pgid);
        return 'sent' as const;
      });
      const table = () =>
        new Map([
          [
            202,
            {
              pid: 202,
              pgid: 202,
              runningMs: undefined,
              args: 'node wrapped.js',
            },
          ],
        ]);
      await expect(
        sweepWorkerLedger(workFile, {
          exitWitnessed: true,
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
            signal,
            table,
          },
        }),
      ).resolves.toBe('proven');
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
    });

    // 【補足】停止を証明できない稼働中ワーカーの遅れた書き込み（グループ 202 の追加）が、スイープに上書きされず残ることを検証する。
    it('keeps a live worker late write out of the sweep rewrite', async () => {
      // The worker cannot be proven stopped, so the sweep never writes its
      // file at all: a record the worker persists anywhere in the pass is
      // still there when the sweep throws its unproven truth.
      // ワーカーが停止したと証明できないので、スイープはそのファイルに一切書き込まない。ワーカーがパスの
      // どこかで永続化した記録は、スイープが unproven を投げる時点でもそのまま残っている。
      const workFile = path.join(root, 'ledger.json');
      const worker = {
        pid: 101,
        pgid: 101,
        incarnation: 'incarnation-1',
        startedAt: Date.now(),
      };
      testInternals.writeLedgerDocument(workFile, worker, []);
      const signal = vi.fn((pgid: number) => {
        if (pgid === 101) {
          testInternals.writeLedgerDocument(workFile, worker, [
            { pgid: 202, callId: 'call-1', startedAt: Date.now() },
          ]);
        }
        return 'sent' as const;
      });
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: () => 'alive',
            signal,
            table: () =>
              new Map([
                [
                  101,
                  {
                    pid: 101,
                    pgid: 101,
                    runningMs: 5_000,
                    args: 'node dist/cli.js managed-runtime-worker',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [101] });
      expect(existsSync(workFile)).toBe(true);
      const kept = testInternals.readLedgerDocument(workFile);
      expect(kept?.groups.map((group) => group.pgid)).toEqual([202]);
    });

    it.skipIf(!POSIX)(
      'never writes over the ledger of a worker it cannot prove stopped',
      async () => {
        // Every read a sweep merges from is already stale against a live
        // writer: the worker's next durable addGroup lands after the read,
        // and the sweep's stale write drops the record — the new group then
        // exits unsignalled and unswept. The file's inode is the tell: the
        // old rewrite landed through tmp+rename even when the content came
        // out unchanged.
        // スイープがマージ元にする読み取りは、稼働中の書き込み側（ワーカー）に対しては常に既に古い。
        // ワーカーの次の永続的な addGroup は読み取りの後に届き、スイープの古い書き込みがその記録を消す ——
        // すると新しいグループはシグナルもスイープも受けずに残ってしまう。判別の手がかりはファイルの inode:
        // 以前の書き直しは、内容が変わらない場合でも tmp+rename で行われていた（inode が変わる）。
        // 【補足】inode と内容が完全に不変であることで「一切書き込んでいない」ことを確認している。
        const workFile = path.join(root, 'ledger.json');
        const worker = {
          pid: 101,
          pgid: 101,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
        };
        testInternals.writeLedgerDocument(workFile, worker, [
          { pgid: 202, callId: 'call-1', startedAt: Date.now() },
        ]);
        const inode = statSync(workFile).ino;
        const bytes = readFileSync(workFile, 'utf8');
        const alive = new Set([101, 202]);
        await expect(
          sweepWorkerLedger(workFile, {
            proofTimeoutMs: 300,
            sys: {
              platform: 'linux',
              // No table at all: no identity to judge by, so nothing is
              // signalled and the writer stays unproven.
              // プロセス表がまったく無い: 同一性を判定する材料が無いので、何もシグナルされず、
              // 書き込み側は unproven のまま。
              table: () => undefined,
              liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
              signal: vi.fn(),
            },
          }),
        ).rejects.toMatchObject({ remaining: [101, 202] });
        expect(statSync(workFile).ino).toBe(inode);
        expect(readFileSync(workFile, 'utf8')).toBe(bytes);
      },
    );

    // 【補足】証明の期限が単調増加クロックで管理され、壁時計の巻き戻しで延びないことを検証する。
    it('rides the proof deadline on the monotonic clock, so a backward wall step cannot stretch it', async () => {
      // A wall-clock deadline would quietly extend for every second the
      // clock just stepped back; the proof owes the group's death its
      // budget — 600 ms here — in whichever direction the host's time
      // happens to run. The step lands inside the first poll the proof
      // takes, and the measured wall wait must stay at the budget's
      // magnitude.
      // 壁時計（wall-clock）基準の期限だと、時計が巻き戻った秒数だけ黙って延長されてしまう。証明は、
      // ホストの時刻がどちらに進もうとも、グループの終了に対して予算（ここでは 600ms）だけを充てるべきである。
      // 時刻の巻き戻しは証明の最初のポーリング中に発生させ、計測した実待ち時間は予算と同程度に収まらなければならない。
      // 【補足】Date.now を 10 秒巻き戻すモックにし、performance.now()（単調増加クロック）で実時間を測る。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      const alive = new Set([202]);
      const realNow = Date.now.bind(Date);
      let stepped = false;
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => (stepped ? realNow() - 10_000 : realNow()));
      let probesOn202 = 0;
      const liveness = vi.fn((id: number) => {
        if (id === 202) {
          probesOn202 += 1;
          // The second probe is the first poll inside the proof.
          // 2 回目の確認が、証明処理の中の最初のポーリング。
          if (probesOn202 === 2) stepped = true;
        }
        return alive.has(id) ? 'alive' : 'gone';
      });
      try {
        const t0 = performance.now();
        await expect(
          sweepWorkerLedger(workFile, {
            exitWitnessed: true,
            proofTimeoutMs: 600,
            sys: {
              platform: 'linux',
              liveness,
              signal: vi.fn(() => 'sent' as const),
              table: () => undefined,
            },
          }),
        ).rejects.toMatchObject({ remaining: [202] });
        // A wall-clock deadline would have waited ~10.6 s here.
        // 壁時計基準の期限なら、ここで約 10.6 秒待っていたはず。
        expect(performance.now() - t0).toBeLessThan(4_000);
      } finally {
        nowSpy.mockRestore();
      }
    });

    // 【補足】記録より明らかに若いメンバーしかいないグループは PID 再利用と判定し、kill せず台帳を消すことを検証する。
    it('resolves a group whose live member is provably younger than its record', async () => {
      // A ±120 s window would match |90 s − 150 s| and SIGKILL this group;
      // the one-sided start-time proof knows no member of the recorded
      // group can be younger than the record and resolves the id recycled.
      // ±120 秒の窓で比較すると |90 秒 − 150 秒| が一致とみなされ、このグループを SIGKILL してしまう。
      // 片側（one-sided）の開始時刻証明は「記録されたグループのメンバーが記録より若いことはありえない」
      // と知っているので、この ID は再利用されたものと解決する。
      // 【補足】記録は 150 秒前、実プロセスの経過時間は 90 秒 → 記録より若い → 他人（recycled）。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await sweepWorkerLedger(workFile, {
        sys: {
          platform: 'linux',
          liveness: (id) => (id === 202 ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                202,
                {
                  pid: 202,
                  pgid: 202,
                  runningMs: 90_000,
                  args: 'node someone-else.js',
                },
              ],
            ]),
        },
      });
      expect(signal).not.toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】メンバーがゾンビだけのグループは終了済みと判定し、シグナルを送らず台帳を消すことを検証する。
    it('resolves a group whose only member is a zombie', async () => {
      // In a container whose ACP host is PID 1, a SIGKILLed group's members
      // are reaped by no one and stay zombies: kill(-pgid, 0) answers
      // 'alive' forever. A zombie runs nothing, so the identity judge proves
      // the group gone instead of holding the engine quarantined for the
      // container's life.
      // ACP ホストが PID 1 のコンテナでは、SIGKILL されたグループのメンバーを誰も回収（reap）せず、
      // ゾンビのまま残る: kill(-pgid, 0) は永遠に 'alive' と答える。ゾンビは何も実行していないので、
      // 同一性判定はグループを gone と証明する。そうしないとコンテナが生きている間ずっとエンジンを
      // 隔離（quarantine）状態に留めてしまう。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await sweepWorkerLedger(workFile, {
        sys: {
          platform: 'linux',
          liveness: (id) => (id === 202 ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                202,
                {
                  pid: 202,
                  pgid: 202,
                  runningMs: 150_000,
                  state: 'Z',
                  args: 'defunct',
                },
              ],
            ]),
        },
      });
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】ゾンビのリーダーと並んで動いているメンバーがいれば、そのグループは kill 対象のまま（証明できなければ台帳も残す）であることを検証する。
    it('keeps a live survivor accountable beside a zombie leader', async () => {
      // Filtering zombies must not drop the group's still-running members:
      // a zombie leader beside an old-enough survivor is still the recorded
      // group and keeps its kill-and-prove path.
      // ゾンビを除外しても、グループ内でまだ動いているメンバーを落としてはならない: 十分古い生き残りと
      // 並ぶゾンビのリーダーは依然として記録されたグループであり、kill して証明する経路を維持する。
      // 【補足】生き残り 303 の経過時間（147 秒）は記録（150 秒前）と矛盾しないので ours と判定される。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 150_000,
                    state: 'Z',
                    args: 'defunct',
                  },
                ],
                [
                  303,
                  {
                    pid: 303,
                    pgid: 202,
                    runningMs: 147_000,
                    args: 'node our-shell-child.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】マルチスレッドのゾンビリーダー（state 'Zl'）は単なるゾンビ扱いせず、kill 対象に残すことを検証する。
    it('keeps a multithreaded zombie leader accountable', async () => {
      // EXIT_ZOMBIE with live sibling threads: procps prints `Zl` for the
      // leader, and the group still runs work, so it must not be dropped as
      // a plain zombie.
      // 生きている兄弟スレッドを持つ EXIT_ZOMBIE: procps はリーダーを `Zl` と表示し、グループはまだ
      // 処理を実行しているので、ただのゾンビとして除外してはならない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 150_000,
                    state: 'Zl',
                    args: 'node our-shell-leader.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】記録より若い子プロセスがいても、ゾンビリーダーの年齢で ours と判定し kill 対象にすることを検証する。
    it("keeps a zombie leader's age when a live survivor is younger", async () => {
      // The zombie leader's start time still proves this is the recorded
      // group; a child created after the record must not turn it 'unknown'
      // and leave it running.
      // ゾンビのリーダーの開始時刻は、これが記録されたグループであることを依然として証明する。
      // 記録の後に生まれた子プロセスのせいで判定を 'unknown' にし、動いたまま放置してはならない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 150_000,
                    state: 'Z',
                    args: 'defunct',
                  },
                ],
                [
                  303,
                  {
                    pid: 303,
                    pgid: 202,
                    runningMs: 30_000,
                    args: 'node young-child.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(true);
    });

    it.each([false, true])(
      'treats a reused pgid with a young zombie leader as recycled (witnessed=%s)',
      async (exitWitnessed) => {
        // A younger zombie leader on the recorded pgid proves the original
        // group is gone; without the leader row the verdict would be
        // 'unknown', signalling an unrelated child in witnessed mode or
        // holding the stale ledger in unwitnessed mode.
        // 記録された pgid 上の、記録より若いゾンビのリーダーは、元のグループが既に無いことを証明する。
        // リーダーの行が無ければ判定は 'unknown' になり、証人ありモードでは無関係な子プロセスにシグナルを送り、
        // 証人なしモードでは古い台帳を保留し続けてしまう。
        // 【補足】it.each([false, true]) で exitWitnessed の有無両方を検証。どちらでも signal は送られず台帳は削除される。
        const workFile = path.join(root, 'ledger.json');
        makeLedgerFile(workFile, { pid: 42424246 }, [
          { pgid: 202, startedAt: Date.now() - 150_000 },
        ]);
        const signal = vi.fn(() => 'sent' as const);
        await sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          ...(exitWitnessed ? { exitWitnessed: true } : {}),
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 30_000,
                    state: 'Z',
                    args: 'defunct',
                  },
                ],
                [
                  303,
                  {
                    pid: 303,
                    pgid: 202,
                    runningMs: 10_000,
                    args: 'node unrelated.js',
                  },
                ],
              ]),
          },
        });
        expect(signal).not.toHaveBeenCalled();
        expect(existsSync(workFile)).toBe(false);
      },
    );

    // 【補足】リーダー不在で生き残りが全員記録より若いグループは、unproven として保留し kill しないことを検証する。
    it('holds a leaderless group whose survivors are all younger than the record', async () => {
      // No live leader to date the group by and no survivor old enough to
      // be the record's: the shape cannot be told from work backgrounded
      // late by the session itself, so the truth is held unproven and
      // nothing is signalled.
      // グループの年代を判定できる生きたリーダーがおらず、記録のものと言えるほど古い生き残りもいない:
      // この形はセッション自身が後からバックグラウンド化した作業と区別できないので、記録は unproven として
      // 保留し、何もシグナルしない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  303,
                  {
                    // A survivor, not the leader: pid !== pgid.
                    // リーダーではなく生き残り: pid !== pgid。
                    pid: 303,
                    pgid: 202,
                    runningMs: 90_000,
                    args: 'xterm',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).not.toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(true);
      const kept = testInternals.readLedgerDocument(workFile);
      expect(kept?.groups.map((group) => group.pgid)).toEqual([202]);
    });

    // 【補足】リーダーが若い偽物でも、十分古い生き残りがいればそのグループを kill 対象に残すことを検証する。
    it('keeps an old-enough survivor accountable when the leader is a young impostor', async () => {
      // The leader died, its pid went to a new group leader — but a SIGTERM-
      // ignoring survivor of the recorded group still runs: the group is
      // still the recorded one, resolved by kill-and-prove, never silently
      // dropped as recycled.
      // リーダーは死に、その pid は新しいグループリーダーに渡った —— しかし記録されたグループの、SIGTERM を
      // 無視する生き残りがまだ動いている: グループは依然として記録されたものであり、kill して証明する経路で
      // 解決し、決して黙って recycled として捨てない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  // The impostor leader: born under the record.
                  // 偽物のリーダー: 記録より後に生まれた。
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 90_000,
                    args: 'node someone-else.js',
                  },
                ],
                [
                  // The survivor: old enough to have been there at the write.
                  // 生き残り: 記録が書かれた時点で存在していたと言える程度に古い。
                  303,
                  {
                    pid: 303,
                    pgid: 202,
                    runningMs: 147_000,
                    args: 'node our-shell-child.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】uptime スタンプ付きの記録は起動時刻基準で判定され、壁時計が 60 秒進んでも自分のグループを kill 対象と判定することを検証する。
    it('judges uptime-stamped records in the boot clock, immune to wall steps', async () => {
      // A fresh record beside a fresh group; the sweep's clock then steps
      // sixty seconds forward. Wall-domain age misreads the group's own
      // leader as a recycled impostor; the boot-domain age keeps them.
      // 新しい記録と新しいグループが並ぶ状態で、スイープ側の時計が 60 秒進む。壁時計基準の年齢だと、
      // グループ自身のリーダーを再利用された偽物と誤読してしまう。起動時刻（boot）基準の年齢なら正しく扱える。
      // 【補足】uptimeMs（OS 起動からの経過時間）で記録されたレコードは、壁時計の変更の影響を受けない。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 42424246,
          pgid: 42424246,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
        },
        [
          {
            pgid: 202,
            callId: 'call-1',
            startedAt: Date.now(),
            uptimeMs: os.uptime() * 1000,
          },
        ],
      );
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          now: () => Date.now() + 60_000,
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 5_000,
                    args: 'node our-shell.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
    });

    // 【補足】証人付きでも、明らかに再利用されたグループ ID にはシグナルを送らず 'proven' で解決することを検証する。
    it('a witnessed sweep resolves a provably recycled group id without signalling it', async () => {
      // The witness names only the exit the host saw; a reaper's retry hours
      // later must not turn it into a licence to kill the id's new holder.
      // 証人が示すのはホストが見た終了だけ。何時間も後のリーパー（reaper）の再試行が、それを
      // その ID の新しい持ち主を kill する許可証に変えてはならない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 3_600_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      const verdict = await sweepWorkerLedger(workFile, {
        exitWitnessed: true,
        sys: {
          platform: 'linux',
          liveness: (id) => (id === 202 ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                202,
                {
                  pid: 202,
                  pgid: 202,
                  runningMs: 90_000,
                  args: 'node someone-else.js',
                },
              ],
            ]),
        },
      });
      expect(verdict).toBe('proven');
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】証人付きでも、他のプロセスに再利用されたワーカー pid にはシグナルを送らないことを検証する。
    it('a witnessed sweep resolves a worker pid that answers for another process', async () => {
      // The recorded worker is an hour old; its pid now leads a foreign
      // group. The witnessed retry must not SIGKILL the impostor.
      // 記録されたワーカーは 1 時間前のもので、その pid は今は他人のグループを率いている。
      // 証人付きの再試行でも、この偽物を SIGKILL してはならない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(
        workFile,
        { pid: 101, startedAt: Date.now() - 3_600_000 },
        [],
      );
      const signal = vi.fn(() => 'sent' as const);
      const verdict = await sweepWorkerLedger(workFile, {
        exitWitnessed: true,
        sys: {
          platform: 'linux',
          liveness: (id) => (id === 101 ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                101,
                {
                  pid: 101,
                  pgid: 101,
                  runningMs: 90_000,
                  args: 'bash -c sleep 300',
                },
              ],
            ]),
        },
      });
      expect(verdict).toBe('proven');
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】証人付きのスイープは、日時判定で本物と分かる生き残りには SIGKILL を送ることを検証する。
    it('a witnessed sweep still kills a genuine survivor the table can date', async () => {
      // The witness stands for the group the dead worker owned: a member
      // old enough to be the record's keeps it accountable, exactly as the
      // blind witness would have.
      // 証人は死んだワーカーが所有していたグループを指す: 記録のものと言えるほど古いメンバーがいれば、
      // 盲目的な証人の場合とまったく同様に、そのグループは kill 対象のままになる。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          exitWitnessed: true,
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  303,
                  {
                    pid: 303,
                    pgid: 202,
                    runningMs: 146_000,
                    args: 'node our-shell-child.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】証人付きのスイープは、日時判定できないグループにもシグナルを送ることを検証する。
    it('a witnessed sweep still signals a group the table cannot date', async () => {
      // A leaderless group whose survivors are all younger than the record
      // is held by an unwitnessed sweep; the witnessed one knows the group
      // is the dead worker's and signals it.
      // 生き残りが全員記録より若い、リーダー不在のグループは、証人なしのスイープでは保留される。
      // 証人付きのスイープは、そのグループが死んだワーカーのものだと知っているのでシグナルを送る。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424246 }, [
        { pgid: 202, startedAt: Date.now() - 150_000 },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          exitWitnessed: true,
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  303,
                  {
                    pid: 303,
                    pgid: 202,
                    runningMs: 90_000,
                    args: 'xterm',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
    });

    // 【補足】前回起動時の uptime スタンプを持つ記録は壁時計で判定し、若い他人のプロセスを kill しないことを検証する。
    it('reads a record stamped before this boot on the wall clock', async () => {
      // A ledger that outlived a reboot carries an uptime stamp ahead of
      // this boot: the boot clock cannot age it, and a negative age must
      // never invert the identity guard into an ownership assertion.
      // 再起動をまたいで残った台帳は、今回の起動より先の uptime スタンプを持つ: 起動時刻基準の時計では
      // その年齢を測れず、負の年齢が同一性ガードを「所有権の主張」へと反転させてはならない。
      // 【補足】uptimeMs が現在の uptime より大きい＝前回起動時の記録。壁時計（1 時間前）で判定し、
      // 5 秒前に生まれたプロセスは他人と判定されて kill されない。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 42424246,
          pgid: 42424246,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
        },
        [
          {
            pgid: 202,
            callId: 'call-1',
            startedAt: Date.now() - 3_600_000,
            uptimeMs: os.uptime() * 1000 + 3_600_000,
          },
        ],
      );
      const signal = vi.fn(() => 'sent' as const);
      const verdict = await sweepWorkerLedger(workFile, {
        sys: {
          platform: 'linux',
          liveness: (id) => (id === 202 ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                202,
                {
                  pid: 202,
                  pgid: 202,
                  runningMs: 5_000,
                  args: 'node someone-else.js',
                },
              ],
            ]),
        },
      });
      expect(verdict).toBe('proven');
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】前回起動時の記録で壁時計が未来になっている場合も、稼働中プロセスを自分のものと誤判定しないことを検証する。
    it('never matches a previous-boot record whose wall stamp stepped back', async () => {
      // The ledger outlived a reboot AND the wall clock stepped backwards
      // across it (chrony makestep, a snapshot restore): the wall age of
      // such a record is negative, and a negative age matches every live
      // process — the identity guard inverted into an ownership assertion.
      // The boot stamp alone must judge it: a reboot killed everything the
      // record named, so the holder of its recycled id is never signalled.
      // 台帳が再起動をまたいで残り、かつその間に壁時計が巻き戻った（chrony の makestep、スナップショット復元）:
      // そのような記録の壁時計基準の年齢は負になり、負の年齢はすべての稼働中プロセスに一致してしまう ——
      // 同一性ガードが所有権の主張に反転する。判定は起動スタンプだけで行わなければならない: 再起動が記録に
      // 載っていたものをすべて殺したので、再利用された ID の持ち主には決してシグナルを送らない。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 42424246,
          pgid: 42424246,
          incarnation: 'incarnation-1',
          startedAt: Date.now() + 3_600_000,
        },
        [
          {
            pgid: 202,
            callId: 'call-1',
            startedAt: Date.now() + 3_600_000,
            uptimeMs: os.uptime() * 1000 + 3_600_000,
          },
        ],
      );
      const signal = vi.fn(() => 'sent' as const);
      const verdict = await sweepWorkerLedger(workFile, {
        sys: {
          platform: 'linux',
          liveness: (id) => (id === 202 ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                202,
                {
                  pid: 202,
                  pgid: 202,
                  runningMs: 5_000,
                  args: 'node someone-else.js',
                },
              ],
            ]),
        },
      });
      expect(verdict).toBe('proven');
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】起動スタンプ無しで壁時計スタンプが未来の記録は、保留（unproven）にして何もシグナルしないことを検証する。
    it('never matches a record whose wall stamp is in the future', async () => {
      // Without a boot stamp — a record from before uptimeMs existed, or
      // macOS's wall-clock domain — a backward clock step still must not
      // invert the guard: the group is held unproven and nothing is
      // signalled until the clock re-passes the stamp.
      // 起動スタンプが無い場合 —— uptimeMs 導入前の記録、または壁時計基準の macOS —— でも、時計の巻き戻しで
      // ガードが反転してはならない: グループは unproven として保留し、時計がスタンプを再び追い越すまで
      // 何もシグナルしない。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 42424246,
          pgid: 42424246,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
        },
        [
          {
            pgid: 202,
            callId: 'call-1',
            startedAt: Date.now() + 3_600_000,
          },
        ],
      );
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: () => 'alive',
            signal,
            table: () =>
              new Map([
                [
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 5_000,
                    args: 'node someone-else.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [42424246, 202] });
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】macOS（platform: 'darwin'）では uptime スタンプがあっても壁時計で判定することを検証する。
    it('on macOS an uptime-stamped record is judged on the wall clock', async () => {
      // macOS's etime is realtime-derived while os.uptime() is not: the
      // record's stamps disagree by the sleep time, and the wall domain is
      // the one that matches ps there.
      // macOS の etime は実時間（realtime）由来だが os.uptime() はそうではない: 記録の 2 つのスタンプは
      // スリープしていた時間だけ食い違い、ps と一致するのは壁時計の側である。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 42424246,
          pgid: 42424246,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
        },
        [
          {
            pgid: 202,
            callId: 'call-1',
            startedAt: Date.now(),
            // Stamped up to an hour of suspend ago: the boot-domain age
            // reads long, the wall age ~0 — only the wall age matches the
            // realtime-derived etime there.
            // 最大 1 時間のサスペンド前にスタンプされた想定: 起動時刻基準の年齢は長く、壁時計の年齢はほぼ 0 ——
            // macOS の実時間由来の etime と一致するのは壁時計の年齢だけ。
            uptimeMs: Math.max(0, os.uptime() * 1000 - 3_600_000),
          },
        ],
      );
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'darwin',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 5_000,
                    args: 'node our-shell.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      // The wall-domain age keeps the group's own leader accountable.
      // 壁時計基準の年齢により、グループ自身のリーダーは kill 対象のまま維持される。
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
    });

    // 【補足】壁時計が 10 分進んでも、起動時刻基準のスタンプで孤児ワーカーを識別して kill できることを検証する。
    it('identifies the orphaned worker across a stepped wall clock', async () => {
      // The witness for the worker-side stamp: the wall clock steps ten
      // minutes forward between the record's write and the sweep, and only
      // the boot-domain stamp keeps the orphaned worker identifiable.
      // ワーカー側スタンプについての証人: 記録の書き込みからスイープまでの間に壁時計が 10 分進み、
      // 孤児ワーカーを識別可能に保つのは起動時刻基準のスタンプだけ。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
          uptimeMs: os.uptime() * 1000,
        },
        [],
      );
      const alive = new Set([101]);
      const signal = vi.fn((pgid: number) => {
        alive.delete(pgid);
        return 'sent' as const;
      });
      const verdict = await sweepWorkerLedger(workFile, {
        now: () => Date.now() + 600_000,
        sys: {
          platform: 'linux',
          liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                101,
                {
                  pid: 101,
                  pgid: 101,
                  runningMs: 5_000,
                  args: 'node dist/cli.js managed-runtime-worker',
                },
              ],
            ]),
        },
      });
      expect(verdict).toBe('proven');
      expect(signal).toHaveBeenCalledWith(101, 'SIGKILL');
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】壁時計が巻き戻っても、起動スタンプ付きのワーカーを自分のものと判定して kill できることを検証する。
    it('judges a boot-stamped worker in its own clock domain across a backward wall step', async () => {
      // The wall clock stepped back past the record's stamp (chrony makestep,
      // a snapshot restore) while the boot stamp stayed exact: the record
      // must still name its worker. Reading the wall step as recycling
      // evidence would leave the live orphan running over a deleted ledger.
      // 壁時計が記録のスタンプより前まで巻き戻った（chrony の makestep、スナップショット復元）一方で、
      // 起動スタンプは正確なまま: 記録はなお自分のワーカーを指していなければならない。壁時計の巻き戻しを
      // 再利用の証拠と読むと、台帳は削除されたのに生きた孤児が動き続けることになる。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
          uptimeMs: os.uptime() * 1000,
        },
        [],
      );
      const alive = new Set([101]);
      const signal = vi.fn((pgid: number) => {
        alive.delete(pgid);
        return 'sent' as const;
      });
      const verdict = await sweepWorkerLedger(workFile, {
        now: () => Date.now() - 60_000,
        sys: {
          platform: 'linux',
          liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                101,
                {
                  pid: 101,
                  pgid: 101,
                  runningMs: 5_000,
                  args: 'node dist/cli.js managed-runtime-worker',
                },
              ],
            ]),
        },
      });
      expect(signal).toHaveBeenCalledWith(101, 'SIGKILL');
      expect(verdict).toBe('proven');
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】起動スタンプが無く壁時計スタンプが未来のワーカーは、保留（unproven）にしてシグナルしないことを検証する。
    it('holds a worker whose wall stamp stepped back with no boot stamp to judge by', async () => {
      // A record from before uptimeMs existed, or macOS's wall-clock domain:
      // a stamp in the future makes the record undatable, and undatable is
      // not recycling evidence — the stop stays unproven, nothing signalled.
      // uptimeMs 導入前の記録、または壁時計基準の macOS: 未来のスタンプは記録を日時不明にし、
      // 日時不明は再利用の証拠ではない —— 停止は unproven のまま、何もシグナルしない。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          incarnation: 'incarnation-1',
          startedAt: Date.now() + 3_600_000,
        },
        [],
      );
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 101 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  101,
                  {
                    pid: 101,
                    pgid: 101,
                    runningMs: 5_000,
                    args: 'node dist/cli.js managed-runtime-worker',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [101] });
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】壁時計が巻き戻っても、起動スタンプ付きのグループを自分のものと判定してシグナルすることを検証する。
    it('judges a boot-stamped group in its own clock domain across a backward wall step', async () => {
      // The same backward step must not refuse the group identity check
      // either: the group's own live leader still dates it, so the sweep
      // signals it rather than holding it until the wall clock re-passes.
      // 同じ巻き戻しが、グループの同一性確認を拒否させてもならない: グループ自身の生きたリーダーが
      // 依然として年代を示しているので、スイープは壁時計が再び追い越すまで保留するのではなくシグナルを送る。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 42424246,
          pgid: 42424246,
          incarnation: 'incarnation-1',
          startedAt: Date.now(),
        },
        [
          {
            pgid: 202,
            callId: 'call-1',
            startedAt: Date.now(),
            uptimeMs: os.uptime() * 1000,
          },
        ],
      );
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          now: () => Date.now() - 60_000,
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 202 ? 'alive' : 'gone'),
            signal,
            table: () =>
              new Map([
                [
                  202,
                  {
                    pid: 202,
                    pgid: 202,
                    runningMs: 5_000,
                    args: 'node our-shell.js',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [202] });
      expect(signal).toHaveBeenCalledWith(202, 'SIGKILL');
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】数回の確認の後に終了するグループも、予算時間内なら終了を証明して台帳を削除できることを検証する。
    it('proves a slow exit within the budget', async () => {
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      let probes = 0;
      await sweepWorkerLedger(workFile, {
        exitWitnessed: true,
        proofTimeoutMs: 5_000,
        sys: {
          liveness: () => {
            probes += 1;
            return probes > 2 ? 'gone' : 'alive';
          },
          signal: () => 'sent',
          table: () => undefined,
        },
      });
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】ワーカーの目印を持っていても、記録より若いプロセスは再利用 ID と判定し kill しないことを検証する。
    it('reads a young marker-bearing process on the worker pid as a recycled id', async () => {
      // The record is an hour old; the process answering on its pid carries
      // the worker marker but is seconds old — a fresh worker on a recycled
      // id. Only the record-age check keeps the sweep from SIGKILLing it:
      // the recorded worker is gone and is resolved without a signal.
      // 記録は 1 時間前のもので、その pid で応答するプロセスはワーカーの目印を持つが生まれて数秒 ——
      // 再利用された ID 上の新しいワーカーである。スイープがそれを SIGKILL しないのは記録年齢のチェックだけによる:
      // 記録されたワーカーは既に居ないので、シグナル無しで解決される。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101, startedAt: Date.now() - 3_600_000 });
      const signal = vi.fn(() => 'sent' as const);
      const verdict = await sweepWorkerLedger(workFile, {
        proofTimeoutMs: 100,
        sys: {
          platform: 'linux',
          liveness: (id) => (id === 101 ? 'alive' : 'gone'),
          signal,
          table: () =>
            new Map([
              [
                101,
                {
                  pid: 101,
                  pgid: 101,
                  runningMs: 5_000,
                  args: 'node dist/cli.js managed-runtime-worker',
                },
              ],
            ]),
        },
      });
      expect(verdict).toBe('proven');
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】証明待ちが挟まらなければ、プロセス表の読み取り（ps）は 1 回で済むことを検証する。
    it('pays for one table read when no proof wait aged the first', async () => {
      // The worker's pid answers for nobody and no proof wait intervenes:
      // the group judgement reuses the snapshot the sweep already bought
      // instead of forking a second blocking ps microseconds later.
      // ワーカーの pid は誰にも応答せず、証明待ちも挟まらない: グループの判定は、スイープが既に取得した
      // スナップショットを再利用し、数マイクロ秒後に 2 回目のブロッキングな ps を fork しない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() - 60_000 },
      ]);
      let reads = 0;
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 100,
          sys: {
            platform: 'linux',
            liveness: (id) => (id === 101 || id === 202 ? 'alive' : 'gone'),
            signal: () => 'sent',
            table: () => {
              reads += 1;
              return new Map([
                [
                  // A survivor too young to date the group by, and no leader.
                  // グループの年代判定に使うには若すぎる生き残りで、リーダーはいない。
                  999,
                  { pid: 999, pgid: 202, runningMs: 5_000, args: 'xterm' },
                ],
              ]);
            },
          },
        }),
      ).rejects.toMatchObject({ remaining: [101, 202] });
      expect(reads).toBe(1);
    });

    // 【補足】プロセス表の再読み込みが失敗しても、取得済みのスナップショットでグループを判定することを検証する。
    it('judges groups from the paid-for snapshot when its re-read fails', async () => {
      // The first table was read before the worker's proof wait; the
      // re-read after it fails transiently. The sweep must judge identity
      // from the snapshot it has, not fold the failed re-read into the
      // no-identity branch that holds everything.
      // 最初のプロセス表はワーカーの証明待ちの前に読まれ、その後の再読み込みが一時的に失敗する。
      // スイープは手元のスナップショットで同一性を判定しなければならず、失敗した再読み込みを
      // 「同一性なし＝すべて保留」の分岐に流し込んではならない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
        { pgid: 303, startedAt: Date.now() },
      ]);
      let reads = 0;
      let workerProbes = 0;
      const verdict = await sweepWorkerLedger(workFile, {
        proofTimeoutMs: 100,
        sys: {
          platform: 'linux',
          liveness: (id) => {
            if (id === 101) {
              workerProbes += 1;
              return workerProbes === 1 ? 'alive' : 'gone';
            }
            return 'alive';
          },
          signal: () => 'sent',
          table: () => {
            reads += 1;
            return reads === 1
              ? new Map([
                  [
                    101,
                    {
                      pid: 101,
                      pgid: 101,
                      runningMs: 3_600_000,
                      args: 'node dist/cli.js managed-runtime-worker',
                    },
                  ],
                ])
              : undefined;
          },
        },
      });
      expect(verdict).toBe('proven');
      expect(reads).toBe(2);
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】停止が証明できたなら、台帳ファイルの削除に失敗しても 'proven' を返す（ファイルは残る）ことを検証する。
    it('resolves proven when the unlink of a proven ledger fails', async () => {
      // The stop was proven — the bookkeeping unlink is not what proves it:
      // a failed one is logged, and the file that lingers is re-proved by
      // the next sweep rather than escalated into an unprovable stop.
      // 停止は証明済み —— 帳簿上の unlink が停止を証明するわけではない: unlink の失敗はログに記録され、
      // 残ったファイルは、証明不能な停止として扱いを格上げするのではなく、次のスイープで再証明される。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424250 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      rmSyncControl.failing.add(workFile);
      try {
        await expect(
          sweepWorkerLedger(workFile, {
            sys: {
              platform: 'linux',
              liveness: () => 'gone',
              signal: () => 'gone',
              table: () => undefined,
            },
          }),
        ).resolves.toBe('proven');
        expect(existsSync(workFile)).toBe(true);
      } finally {
        rmSyncControl.failing.delete(workFile);
      }
    });

    // 【補足】プロセス表が取得できない場合、同一性を判定できないので何もシグナルせず全て保留することを検証する。
    it('signals nothing when no process table can judge a stale sweep', async () => {
      // POSIX, identity-owed, no table: the sweep cannot tell a stale group
      // from a recycled id, so it holds everything and keeps the truth.
      // POSIX で同一性確認が必要なのにプロセス表が無い: スイープは古いグループと再利用 ID を区別できないので、
      // すべてを保留して記録を残す。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
        { pgid: 303, startedAt: Date.now() },
      ]);
      const alive = new Set([101, 202, 303]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'linux',
            liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
            signal,
            table: () => undefined,
          },
        }),
      ).rejects.toMatchObject({ remaining: [101, 202, 303] });
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】生存確認が 'denied' のグループは、gone と扱わず保留することを検証する。
    it('holds a stale group whose liveness is denied, proof or not', async () => {
      // 'denied' is only ever "not proven gone": a sweep must never turn it
      // into 'gone', whether the group needs a witness or was just
      // signalled.
      // 'denied'（権限不足で確認できない）は常に「gone と証明されていない」という意味でしかない:
      // そのグループが証人を必要とする場合でも、シグナルを送った直後でも、スイープはそれを 'gone' に
      // 変えてはならない。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 200,
          sys: {
            platform: 'linux',
            liveness: () => 'denied',
            signal,
            table: () => undefined,
          },
        }),
      ).rejects.toMatchObject({ remaining: [101, 202] });
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】証人付きで kill シグナルは送った（2 回）が、生存確認が 'denied' で終了を証明できない場合、台帳を残すことを検証する。
    it('keeps the truth when a witnessed kill cannot be proven (denied)', async () => {
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 101 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          exitWitnessed: true,
          proofTimeoutMs: 200,
          sys: { liveness: () => 'denied', signal, table: () => undefined },
        }),
      ).rejects.toMatchObject({ remaining: [101, 202] });
      expect(signal).toHaveBeenCalledTimes(2);
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】Windows では証人付きならワーカーとグループのリーダーを pid で kill することを検証する。
    it('on Windows kills a witnessed worker by its pid, group math aside', async () => {
      // Windows has no process groups: the ledger names leaders and the
      // sweep's taskkill reaches the tree through the leader's pid alone.
      // Windows にはプロセスグループが無い: 台帳はリーダーの pid を記録し、スイープの taskkill は
      // リーダーの pid だけを手がかりにプロセスツリー全体に届く。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 301 }, [
        { pgid: 401, startedAt: Date.now() },
      ]);
      const alive = new Set([301, 401]);
      const signalled: number[] = [];
      await sweepWorkerLedger(workFile, {
        exitWitnessed: true,
        sys: {
          platform: 'win32',
          liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
          signal: (pgid) => {
            signalled.push(pgid);
            alive.delete(pgid);
            return 'sent';
          },
        },
      });
      expect(signalled.sort()).toEqual([301, 401]);
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】Windows で証人が無い場合、生きたワーカー pid は kill されず unproven のままであることを検証する。
    it('on Windows a live pid without a witness stays unproven and unkilled', async () => {
      // With no identity to check, the sweep never guesses: a pid that
      // answers could be anyone's, so it kills nothing and keeps the truth.
      // 確認すべき同一性が無いので、スイープは決して推測しない: 応答する pid は誰のものでもありうるので、
      // 何も kill せず記録を残す。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 301 }, [
        { pgid: 401, startedAt: Date.now() },
      ]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          sys: {
            platform: 'win32',
            liveness: (id) => (id === 301 ? 'alive' : 'gone'),
            signal,
          },
        }),
      ).rejects.toMatchObject({ remaining: [301] });
      expect(signal).not.toHaveBeenCalledWith(301, expect.anything());
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】Windows で証人が無い場合、生きた記録グループにもシグナルを送らず、台帳を書き直さないことを検証する。
    it('on Windows a live recorded group without a witness is never signalled', async () => {
      // A Windows pid space is denser than any identity check there: a live
      // recorded id without a witness could be anyone; it is held unproven.
      // Windows の pid 空間は、そこで可能などんな同一性確認よりも密である: 証人の無い生きた記録 ID は
      // 誰のものでもありうるので、unproven として保留する。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 301 }, [
        { pgid: 401, startedAt: Date.now() },
        { pgid: 402, startedAt: Date.now() },
      ]);
      const alive = new Set([301, 401]);
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 300,
          sys: {
            platform: 'win32',
            liveness: (id) => (alive.has(id) ? 'alive' : 'gone'),
            signal,
          },
        }),
      ).rejects.toMatchObject({ remaining: [301, 401] });
      expect(signal).not.toHaveBeenCalled();
      // An unproven writer's file is never rewritten: both records stay on
      // disk and the next sweep re-judges them — a dead group's liveness
      // answer is cheap to re-earn, a lost record is not recoverable.
      // 証明できない書き込み側のファイルは決して書き直さない: 両方の記録がディスクに残り、次のスイープで
      // 再判定される —— 死んだグループの生存確認は安く取り直せるが、失った記録は取り戻せない。
      const kept = testInternals.readLedgerDocument(workFile);
      expect(kept?.groups.map((group) => group.pgid)).toEqual([401, 402]);
    });

    // 【補足】ACP ホストが非推奨フラグ '--experimental-acp' で起動されていても、生きた兄弟として保留することを検証する。
    it('holds a live sibling whose ACP host uses the deprecated alias', async () => {
      // The hold must see '--experimental-acp' as an ACP host marker too,
      // or it would SIGKILL a live sibling child's workers.
      // 保留の判定は '--experimental-acp'（非推奨の別名）も ACP ホストの目印として認識しなければならない。
      // さもないと、生きている兄弟 child のワーカーを SIGKILL してしまう。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          hostPid: 202,
          incarnation: 'i',
          startedAt: Date.now(),
        },
        [{ pgid: 105, callId: 'c1', startedAt: Date.now() }],
      );
      const signal = vi.fn(() => 'sent' as const);
      await sweepWorkerLedger(workFile, {
        sys: {
          platform: 'linux',
          liveness: (id) =>
            id === 202 || id === 101 || id === 105 ? 'alive' : 'gone',
          alive: (id) => id === 202,
          signal,
          table: () =>
            new Map([
              [
                202,
                {
                  pid: 202,
                  pgid: 202,
                  runningMs: 3_000,
                  args: 'node cli.js --experimental-acp',
                },
              ],
            ]),
        },
      });
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】記録上のホストがワーカーより若い（pid 再利用の偽物）場合は保留せず、孤児ワーカーを kill することを検証する。
    it('does not hold a ledger whose named host is younger than the worker', async () => {
      // A process younger than the worker it is named as parenting is an
      // impostor on a recycled pid: the orphaned worker belongs to the sweep.
      // 親として記録されているのに、そのワーカーより若いプロセスは、再利用 pid 上の偽物である:
      // 孤児となったワーカーはスイープの対象になる。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          hostPid: 202,
          incarnation: 'i',
          startedAt: Date.now() - 3_600_000,
        },
        [],
      );
      const signal = vi.fn(() => 'sent' as const);
      await sweepWorkerLedger(workFile, {
        proofTimeoutMs: 300,
        sys: {
          platform: 'linux',
          liveness: (id) =>
            id === 101 ? 'alive' : id === 202 ? 'alive' : 'gone',
          alive: (id) => id === 202,
          signal,
          table: () =>
            new Map([
              [
                101,
                {
                  pid: 101,
                  pgid: 101,
                  runningMs: 3_605_000,
                  args: 'node managed-runtime-worker',
                },
              ],
              [
                202,
                {
                  pid: 202,
                  pgid: 202,
                  runningMs: 5_000,
                  args: 'node cli.js --acp-execution-engine managed',
                },
              ],
            ]),
        },
      }).catch(() => undefined);
      // The hold does not apply: the orphan is signalled.
      // 保留は適用されない: 孤児にシグナルが送られる。
      expect(signal).toHaveBeenCalledWith(101, 'SIGKILL');
    });

    // 【補足】ホストが pid 1 でも ACP の目印を持てば 'held'（保留）を返し、何も kill しないことを検証する。
    it('holds a live worker whose host is pid 1 carrying the ACP marker', async () => {
      // A container without an init has the ACP host itself as pid 1: the
      // record carries hostPid 1, and the hold tells it from init by the
      // table's argv — a sibling sweep must leave the worker to its host.
      // init の無いコンテナでは ACP ホスト自身が pid 1 になる: 記録は hostPid 1 を持ち、保留判定はプロセス表の
      // argv によってそれを init と区別する —— 兄弟のスイープはワーカーをそのホストに任せなければならない。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          hostPid: 1,
          incarnation: 'i',
          startedAt: Date.now(),
        },
        [{ pgid: 105, callId: 'c1', startedAt: Date.now() }],
      );
      const signal = vi.fn(() => 'sent' as const);
      const verdict = await sweepWorkerLedger(workFile, {
        sys: {
          platform: 'linux',
          liveness: () => 'alive',
          alive: () => true,
          signal,
          table: () =>
            new Map([
              [
                1,
                {
                  pid: 1,
                  pgid: 1,
                  runningMs: 3_600_000,
                  args: 'node /app/dist/cli.js --experimental-acp',
                },
              ],
            ]),
        },
      });
      expect(verdict).toBe('held');
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】pid 1 が init（ACP の目印無し）なら、孤児ワーカーとして kill し台帳を削除することを検証する。
    it('sweeps an orphan whose pid-1 parent is init, not an ACP host', async () => {
      // A reparented orphan reads the same on paper — hostPid 1 — but pid 1
      // carries no ACP marker: init is not the ledger's owner and holds
      // nothing, so the orphaned worker belongs to the sweep.
      // 親を失って付け替えられた（reparented）孤児も書類上は同じ —— hostPid 1 —— に見えるが、pid 1 に
      // ACP の目印が無い: init は台帳の所有者ではなく何も保持しないので、孤児ワーカーはスイープの対象になる。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          hostPid: 1,
          incarnation: 'i',
          startedAt: Date.now(),
        },
        [],
      );
      let workerAlive = true;
      const signal = vi.fn(() => {
        workerAlive = false;
        return 'sent' as const;
      });
      const verdict = await sweepWorkerLedger(workFile, {
        proofTimeoutMs: 100,
        sys: {
          platform: 'linux',
          liveness: (id) => (id === 101 && workerAlive ? 'alive' : 'gone'),
          alive: () => true,
          signal,
          table: () =>
            new Map([
              [
                1,
                { pid: 1, pgid: 1, runningMs: 3_600_000, args: '/sbin/init' },
              ],
              [
                101,
                {
                  pid: 101,
                  pgid: 101,
                  runningMs: 3_600_000,
                  args: 'node dist/cli.js managed-runtime-worker',
                },
              ],
            ]),
        },
      });
      expect(verdict).toBe('proven');
      expect(signal).toHaveBeenCalledWith(101, 'SIGKILL');
      expect(existsSync(workFile)).toBe(false);
    });

    // 【補足】プロセス表が無い場合、pid 1 の生存だけでは保留しない（ただし同一性なしなので何もシグナルしない）ことを検証する。
    it('does not hold a pid-1 host on liveness alone, without a table', async () => {
      // Pid 1 is always alive, host or init: with no table to read its
      // argv, the id carries no information and the ledger is judged, not
      // held — the no-identity rule signals nothing either way.
      // pid 1 はホストであれ init であれ常に生きている: argv を読むためのプロセス表が無ければ、その ID は
      // 何の情報も持たず、台帳は保留されずに判定される —— どちらにしても「同一性なし」の規則により何もシグナルしない。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          hostPid: 1,
          incarnation: 'i',
          startedAt: Date.now(),
        },
        [{ pgid: 202, callId: 'c1', startedAt: Date.now() }],
      );
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 100,
          sys: {
            platform: 'linux',
            liveness: () => 'alive' as const,
            alive: () => true,
            signal,
            table: () => undefined,
          },
        }),
      ).rejects.toMatchObject({ remaining: [101, 202] });
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(true);
    });

    // 【補足】このプロセス自身がホストとして記録された台帳は、自分を兄弟と誤認して保留しないことを検証する。
    it('never holds a ledger this process itself parented', async () => {
      // The hold stops a sibling's sweep: this process's own reaper retries
      // a ledger its own pid is recorded as hosting, and must not read
      // itself as the live sibling that owns the truth.
      // 保留は兄弟のスイープを止めるためのもの: このプロセス自身のリーパーは、自分の pid がホストとして
      // 記録された台帳を再試行するのであり、自分自身を「記録を所有する生きた兄弟」と読んではならない。
      const workFile = path.join(root, 'ledger.json');
      testInternals.writeLedgerDocument(
        workFile,
        {
          pid: 101,
          pgid: 101,
          hostPid: process.pid,
          incarnation: 'i',
          startedAt: Date.now(),
        },
        [{ pgid: 202, callId: 'c1', startedAt: Date.now() }],
      );
      const signal = vi.fn(() => 'sent' as const);
      await expect(
        sweepWorkerLedger(workFile, {
          proofTimeoutMs: 100,
          sys: {
            platform: 'linux',
            liveness: () => 'alive' as const,
            alive: () => true,
            signal,
            table: () =>
              new Map([
                [
                  process.pid,
                  {
                    pid: process.pid,
                    pgid: process.pid,
                    runningMs: 3_600_000,
                    args: 'node dist/cli.js --experimental-acp',
                  },
                ],
              ]),
          },
        }),
      ).rejects.toMatchObject({ remaining: [101] });
      expect(signal).not.toHaveBeenCalled();
      expect(existsSync(workFile)).toBe(true);
    });
  });

  // 【補足】sweepStaleLedgers: 台帳ディレクトリ内の全台帳ファイルをまとめてスイープする関数のテスト。
  // 起動時などにホストが呼び、古い一時ファイル（.tmp）の掃除や、読めない台帳の退役も行う。
  describe('sweepStaleLedgers', () => {
    // 【補足】ディレクトリ自体が存在しなければ、何も判定していないので 'absent' を返すことを検証する。
    it('answers absent, having judged nothing, when the directory never existed', async () => {
      // 'proven' would tell a reaper the groups its failure named are gone;
      // a directory that was never there judged none of them.
      // 'proven' を返すと、リーパーに「失敗が示したグループは居なくなった」と伝えてしまう。
      // 存在しなかったディレクトリは、それらを何一つ判定していない。
      await expect(sweepStaleLedgers(path.join(root, 'nowhere'))).resolves.toBe(
        'absent',
      );
    });

    // 【補足】一定時間（ここでは 120 秒前）より古い .tmp だけを削除し、書き込み途中の新しい .tmp は残すことを検証する。
    it('removes only aged .tmp debris and keeps a live write in flight', async () => {
      const directory = path.join(root, 'managed-runtime');
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'fresh.json.tmp'), 'x', 'utf8');
      const aged = path.join(directory, 'aged.json.tmp');
      await writeFile(aged, 'x', 'utf8');
      utimesSync(
        aged,
        new Date(Date.now() - 120_000),
        new Date(Date.now() - 120_000),
      );

      await sweepStaleLedgers(directory);
      expect(existsSync(path.join(directory, 'fresh.json.tmp'))).toBe(true);
      expect(existsSync(aged)).toBe(false);
    });

    // 【補足】ディレクトリ内の全台帳をスイープし、古い .tmp を削除し、壊れた台帳の失敗は AggregateError にまとめて報告する
    // （1 つの失敗で他の台帳のスイープを止めない）ことを検証する。
    it.skipIf(!POSIX)(
      'sweeps every file, removes write debris, and aggregates the failures',
      async () => {
        const directory = path.join(root, 'managed-runtime');
        await mkdir(directory, { recursive: true });
        const proc = spawnGroupLeader();
        strays.add(proc);
        const shell = proc.pid!;
        // The sweep must date the group's row to judge it the record's; see
        // settledGroupTable.
        // スイープがそのグループを記録のものと判定するには、行の日時が分かる必要がある。settledGroupTable を参照。
        await settledGroupTable(shell);
        makeLedgerFile(path.join(directory, 'good.json'), { pid: 42424241 }, [
          { pgid: shell, startedAt: Date.now() },
        ]);
        await writeFile(path.join(directory, 'corrupt.json'), 'xx', 'utf8');
        // Old debris a crashed writer left between write and rename.
        // クラッシュした書き込み側が write と rename の間に残した古いゴミ。
        const debris = path.join(directory, 'debris.tmp');
        await writeFile(debris, 'x', 'utf8');
        utimesSync(
          debris,
          new Date(Date.now() - 120_000),
          new Date(Date.now() - 120_000),
        );
        await expect(sweepStaleLedgers(directory)).rejects.toMatchObject({
          message: expect.stringContaining('could not be fully swept'),
        });
        strays.delete(proc);
        expect(processGroupLiveness(shell)).toBe('gone');
        // The good one was swept despite the corrupt sibling, and the write
        // debris of a crashed writer is gone.
        // 壊れた兄弟ファイルがあっても正常な台帳はスイープされ、クラッシュした書き込み側のゴミも消えている。
        expect(existsSync(path.join(directory, 'good.json'))).toBe(false);
        expect(existsSync(path.join(directory, 'debris.tmp'))).toBe(false);
        expect(existsSync(path.join(directory, 'corrupt.json'))).toBe(true);
      },
    );

    // 【補足】通常ファイルでないエントリ（.tmp や .json という名前のディレクトリ）は無視し、本物の孤児台帳はスイープすることを検証する。
    it.skipIf(!POSIX)(
      'skips non-regular entries and still sweeps the orphaned ledger',
      async () => {
        const directory = path.join(root, 'managed-runtime');
        await mkdir(directory, { recursive: true });
        // Foreign shapes no writer of ours makes: a directory named like
        // crash debris and one named like a ledger. Judging either would
        // abort every future sweep (rmSync EISDIR / device read); a genuine
        // orphan sorted with them must still be reaped.
        // 自分たちの書き込み側が決して作らない形: クラッシュのゴミに似た名前のディレクトリと、台帳に似た名前の
        // ディレクトリ。どちらかを判定しようとすると、以後すべてのスイープが中断してしまう（rmSync の EISDIR /
        // デバイスの読み取り）。それらと一緒に並んでいる本物の孤児は、それでも回収されなければならない。
        const debrisDir = path.join(directory, 'debris.tmp');
        await mkdir(debrisDir);
        utimesSync(
          debrisDir,
          new Date(Date.now() - 120_000),
          new Date(Date.now() - 120_000),
        );
        await mkdir(path.join(directory, 'ghost.json'));
        const proc = spawnGroupLeader();
        strays.add(proc);
        const shell = proc.pid!;
        // The sweep must date the group's row to judge it the record's; see
        // settledGroupTable.
        // スイープがそのグループを記録のものと判定するには、行の日時が分かる必要がある。settledGroupTable を参照。
        await settledGroupTable(shell);
        makeLedgerFile(
          path.join(directory, 'remaining.json'),
          { pid: 42424242 },
          [{ pgid: shell, startedAt: Date.now() }],
        );

        await sweepStaleLedgers(directory);

        strays.delete(proc);
        expect(processGroupLiveness(shell)).toBe('gone');
        expect(existsSync(path.join(directory, 'remaining.json'))).toBe(false);
        expect(existsSync(debrisDir)).toBe(true);
        expect(existsSync(path.join(directory, 'ghost.json'))).toBe(true);
      },
    );

    // 【補足】古い読めない台帳は .unreadable に退避され、LedgerSweepRetiredError を含む AggregateError で reject されることを検証する。
    it('retires an aged unreadable ledger aside and rejects with the retirement', async () => {
      // The debris-aged unreadable file is set aside, and the retirement
      // rides the rejection: a resolved verdict is read by every production
      // caller as a clean stop, so the terminal fact must travel in the
      // throw. A later sweep no longer judges the aside.
      // ゴミとみなす経過時間を過ぎた読めないファイルは脇に退避（.unreadable へ改名）され、その退役の事実は
      // reject に乗せて伝えられる: 本番のどの呼び出し元も、resolve された判定は「きれいに停止した」と読むので、
      // 終端的な事実は throw で運ばなければならない。後のスイープは退避されたファイルをもう判定しない。
      const directory = path.join(root, 'managed-runtime');
      await mkdir(directory, { recursive: true });
      const corrupt = path.join(directory, 'broken-corrupt.json');
      await writeFile(corrupt, '{not json', 'utf8');
      utimesSync(
        corrupt,
        new Date(Date.now() - 120_000),
        new Date(Date.now() - 120_000),
      );
      const error = await sweepStaleLedgers(directory).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(AggregateError);
      expect(
        (error as AggregateError).errors.some(
          (member) =>
            member instanceof LedgerSweepRetiredError &&
            member.workFile === corrupt,
        ),
      ).toBe(true);
      expect(existsSync(corrupt)).toBe(false);
      expect(
        existsSync(path.join(directory, 'broken-corrupt.unreadable')),
      ).toBe(true);
      await expect(sweepStaleLedgers(directory)).resolves.toBe('absent');
    });

    // 【補足】兄弟の台帳が unproven で失敗した場合も、退役エラーと unproven エラーが同じ AggregateError で届くことを検証する。
    it('carries the retirement through the rejection when a sibling file fails too', async () => {
      // The retirement is one-shot — the aside is judged by no later pass —
      // so it must reach the caller inside the same rejection that reports
      // the sibling's unproven groups, or a later clean pass reads as proof
      // over groups that can never be proven.
      // 退役は一度きり —— 退避されたファイルは後のどのパスでも判定されない —— なので、兄弟ファイルの
      // unproven なグループを報告するのと同じ reject の中で呼び出し元に届かなければならない。さもないと、
      // 後のきれいなパスが、決して証明できないグループについての証明だと読まれてしまう。
      const directory = path.join(root, 'managed-runtime');
      await mkdir(directory, { recursive: true });
      const retiredFile = path.join(directory, 'a.json');
      await writeFile(retiredFile, '{not a ledger', 'utf8');
      utimesSync(
        retiredFile,
        new Date(Date.now() - 120_000),
        new Date(Date.now() - 120_000),
      );
      const staleFile = path.join(directory, 'b.json');
      makeLedgerFile(staleFile, { pid: 42424249 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      const error = await sweepStaleLedgers(directory, {
        proofTimeoutMs: 100,
        sys: {
          platform: 'linux',
          liveness: () => 'alive',
          signal: () => 'failed',
          table: () => undefined,
        },
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AggregateError);
      const members = (error as AggregateError).errors;
      expect(
        members.some(
          (member) =>
            member instanceof LedgerSweepRetiredError &&
            member.workFile === retiredFile,
        ),
      ).toBe(true);
      expect(
        members.some(
          (member) =>
            member instanceof LedgerSweepUnprovenError &&
            member.workFile === staleFile,
        ),
      ).toBe(true);
      expect(existsSync(path.join(directory, 'a.unreadable'))).toBe(true);
      expect(existsSync(staleFile)).toBe(true);
    });

    // 【補足】削除できない .tmp のゴミは unproven 扱いにせず、'absent' で解決することを検証する。
    it('never reads undeletable debris as an unproven stop', async () => {
      // Aged debris whose unlink fails — root-owned in a bind mount, an
      // EROFS mount, an open handle on Windows — names no process group:
      // the sweep logs it and moves on instead of quarantining the engine
      // over bookkeeping.
      // unlink に失敗する古いゴミ —— bind マウント内の root 所有ファイル、EROFS（読み取り専用）マウント、
      // Windows で開かれたままのハンドル —— はどのプロセスグループも指していない: スイープはそれをログに
      // 記録して先へ進み、帳簿上の問題でエンジンを隔離したりはしない。
      const directory = path.join(root, 'managed-runtime');
      await mkdir(directory, { recursive: true });
      const debris = path.join(directory, 'debris.tmp');
      await writeFile(debris, 'x', 'utf8');
      utimesSync(
        debris,
        new Date(Date.now() - 120_000),
        new Date(Date.now() - 120_000),
      );
      rmSyncControl.failing.add(debris);
      try {
        await expect(sweepStaleLedgers(directory)).resolves.toBe('absent');
        // Left where it is for an operator, not thrown over.
        // 例外にはせず、運用者のためにその場に残す。
        expect(existsSync(debris)).toBe(true);
      } finally {
        rmSyncControl.failing.delete(debris);
      }
    });

    // 【補足】読めない台帳のファイル名が、まとめた reject のメッセージに含まれることを検証する。
    it('names the unreadable ledgers in the aggregate rejection', async () => {
      const directory = path.join(root, 'managed-runtime');
      await mkdir(directory, { recursive: true });
      const corrupt = path.join(directory, 'broken-corrupt.json');
      await writeFile(corrupt, '{not json', 'utf8');
      await expect(sweepStaleLedgers(directory)).rejects.toThrow(
        /broken-corrupt\.json/,
      );
    });

    // 【補足】skip で指定した（このホストが起動した）台帳とその .tmp には手を付けないことを検証する。
    it.skipIf(!POSIX)(
      'leaves ledgers this host launched to their own sweeps',
      async () => {
        const directory = path.join(root, 'managed-runtime');
        await mkdir(directory, { recursive: true });
        const proc = spawnGroupLeader();
        strays.add(proc);
        const live = proc.pid!;
        // The second sweep below must date the group's row to judge it the
        // record's; see settledGroupTable.
        // 下の 2 回目のスイープがそのグループを記録のものと判定するには、行の日時が分かる必要がある。
        // settledGroupTable を参照。
        await settledGroupTable(live);
        const workFile = path.join(directory, 'own.json');
        makeLedgerFile(workFile, { pid: 42424244 }, [
          { pgid: live, startedAt: Date.now() },
        ]);
        // Their writer crashed between write and rename; only their own
        // lifecycle may clean either — even debris old enough to sweep.
        // それらの書き込み側は write と rename の間でクラッシュした。どちらを掃除してよいのも自身の
        // ライフサイクルだけ —— スイープ対象になるほど古いゴミであっても。
        // 【補足】skip に渡した台帳（このホストが起動したもの）とその .tmp は sweepStaleLedgers から除外される。
        const ownDebris = path.join(directory, 'own.json.tmp');
        await writeFile(ownDebris, 'x', 'utf8');
        utimesSync(
          ownDebris,
          new Date(Date.now() - 120_000),
          new Date(Date.now() - 120_000),
        );
        await sweepStaleLedgers(directory, { skip: new Set([workFile]) });
        expect(processGroupLiveness(live)).toBe('alive');
        expect(existsSync(workFile)).toBe(true);
        expect(existsSync(ownDebris)).toBe(true);
        // Without the skip entry the same aged debris is swept out.
        // skip 指定が無ければ、同じ古いゴミは掃除される。
        await sweepStaleLedgers(directory);
        expect(existsSync(ownDebris)).toBe(false);
        killGroup(live);
        strays.delete(proc);
      },
    );
  });

  // 【補足】startLedgerReaper: 失敗したスイープを、証明できるまでバックオフしながら再試行し、証明できたら
  // onProven を 1 回だけ呼ぶ仕組み。隔離（quarantine）の解除タイミングを決める。
  describe('startLedgerReaper', () => {
    // 【補足】2 回失敗した後 3 回目で 'proven' になれば onProven が 1 回だけ呼ばれ、stop() 後は呼ばれないことを検証する。
    it('retries until the sweep proves its remainders gone', async () => {
      let attempts = 0;
      const onProven = vi.fn();
      const reaper = startLedgerReaper(
        async () => {
          attempts += 1;
          if (attempts < 3) throw new Error('still unproven');
          return 'proven' as const;
        },
        onProven,
        10,
      );
      await waitFor(() => (onProven.mock.calls.length > 0 ? true : undefined));
      expect(onProven).toHaveBeenCalledTimes(1);
      reaper.stop();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(onProven).toHaveBeenCalledTimes(1);
    });

    // 【補足】読めない台帳が退役した場合は 'terminal' として onProven を呼ばずに再試行を止めることを検証する。
    it('never lifts over a ledger retired unreadable', async () => {
      // A ledger nobody can read is set aside once it outlives the debris
      // age — but nothing it named was proven, so the reaper stops without
      // firing onProven: the quarantine stands. The mapping is the
      // production one: only the sweep's own proof lifts, and a retirement
      // — which arrives as a rejection — stops the reaper without one.
      // 誰にも読めない台帳は、ゴミとみなす経過時間を過ぎると脇に退避される —— しかし記載されていたものは
      // 何も証明されていないので、リーパーは onProven を呼ばずに停止する: 隔離は続く。判定の対応付けは
      // 本番と同じ: 隔離を解除するのはスイープ自身の証明だけで、退役 —— reject として届く —— は
      // 証明無しでリーパーを止める。
      const workFile = path.join(root, 'corrupt.json');
      await writeFile(workFile, '{not a ledger', 'utf8');
      utimesSync(
        workFile,
        new Date(Date.now() - 120_000),
        new Date(Date.now() - 120_000),
      );
      let sweeps = 0;
      const onProven = vi.fn();
      const reaper = startLedgerReaper(
        async () => {
          sweeps += 1;
          try {
            return (await sweepWorkerLedger(workFile, {
              exitWitnessed: true,
            })) === 'proven'
              ? ('proven' as const)
              : ('unproven' as const);
          } catch (error) {
            return error instanceof LedgerSweepRetiredError
              ? ('terminal' as const)
              : ('unproven' as const);
          }
        },
        onProven,
        10,
      );
      await waitFor(() =>
        existsSync(path.join(root, 'corrupt.unreadable')) ? true : undefined,
      );
      const settledSweeps = sweeps;
      // Several tick-intervals past the retirement: no lift ever came, and
      // the reaper stopped — a 'terminal' verdict ends the retries, it does
      // not just withhold the lift.
      // 退役から数ティック分経過しても解除は一度も来ず、リーパーは停止した —— 'terminal' 判定は
      // 解除を保留するだけでなく、再試行そのものを終わらせる。
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(onProven).not.toHaveBeenCalled();
      expect(sweeps).toBe(settledSweeps);
      reaper.stop();
    });

    // 【補足】台帳ファイルが消えても、直前の失敗が示したグループが全て死ぬまで隔離を解除しないことを検証する。
    it('lifts only once the groups a deleted ledger named are gone', async () => {
      // A sweep that finds the file gone proved nothing about the groups
      // the last failure named: the reaper re-probes them, and lifts only
      // when the last one is dead.
      // ファイルが消えていることを見つけたスイープは、直前の失敗が示したグループについて何も証明していない:
      // リーパーはそれらを再確認し、最後の 1 つが死んだときにだけ隔離を解除する。
      const workFile = path.join(root, 'ledger.json');
      makeLedgerFile(workFile, { pid: 42424247 }, [
        { pgid: 202, startedAt: Date.now() },
      ]);
      const alive = new Set([202]);
      const liveness = (id: number): 'alive' | 'gone' =>
        alive.has(id) ? 'alive' : 'gone';
      let lastNamed: readonly number[] = [];
      try {
        await sweepWorkerLedger(workFile, {
          exitWitnessed: true,
          proofTimeoutMs: 100,
          sys: { liveness, signal: () => 'failed', table: () => undefined },
        });
        throw new Error('the arming sweep should not have proven');
      } catch (error) {
        expect(error).toBeInstanceOf(LedgerSweepUnprovenError);
        lastNamed = (error as LedgerSweepUnprovenError).remaining;
      }
      expect(lastNamed).toEqual([202]);
      const onProven = vi.fn();
      const reaper = startLedgerReaper(
        async () => {
          const verdict = await sweepWorkerLedger(workFile, {
            exitWitnessed: true,
            sys: { liveness, signal: () => 'failed', table: () => undefined },
          });
          if (verdict === 'proven') return 'proven' as const;
          return lastNamed.every((pgid) => liveness(pgid) === 'gone')
            ? ('proven' as const)
            : ('unproven' as const);
        },
        onProven,
        10,
      );
      // The file vanishes underneath the reaper: the group it named still
      // runs, so the quarantine must not lift.
      // リーパーの足元でファイルが消える: それが示していたグループはまだ動いているので、隔離を解除してはならない。
      await rm(workFile);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(onProven).not.toHaveBeenCalled();
      // Once the named group dies, the reaper proves it and lifts.
      // 示されていたグループが死ねば、リーパーはそれを証明して隔離を解除する。
      alive.delete(202);
      await waitFor(() => (onProven.mock.calls.length > 0 ? true : undefined));
      reaper.stop();
    });

    // 【補足】スイープが throw し続ける間、再試行間隔が指数的に伸び上限で頭打ちになることを偽タイマーで検証する。
    it('backs off exponentially up to the interval cap while a sweep stays unproven', async () => {
      vi.useFakeTimers();
      try {
        let attempts = 0;
        const reaper = startLedgerReaper(
          async () => {
            attempts += 1;
            throw new Error('still unproven');
          },
          () => undefined,
          10,
          40,
        );
        // The cadence: 10, +20, +40, then clamped at 40 — the attempts land
        // at 10, 30, 70, 110, 150, each read off the fake clock by count.
        // 間隔: 10、+20、+40、以降は上限 40 で頭打ち —— 試行は 10、30、70、110、150ms 時点に起き、
        // それぞれ偽の時計（fake timer）を進めて回数で確認する。
        await vi.advanceTimersByTimeAsync(10);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(19);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(2);
        await vi.advanceTimersByTimeAsync(39);
        expect(attempts).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(3);
        await vi.advanceTimersByTimeAsync(80);
        expect(attempts).toBe(5);
        reaper.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】スイープが 'unproven' を返す（throw しない）場合も同じバックオフになることを検証する。
    it('backs off the same way when the sweep resolves unproven', async () => {
      // A sweep that RESOLVES 'unproven' — a remainder that keeps answering
      // the same way — must back off exactly like a thrown one, or it costs
      // a process-table read and signals every second for the quarantine's
      // lifetime.
      // 'unproven' に RESOLVE するスイープ —— 同じ応答を返し続ける残り —— も、throw したスイープと
      // まったく同じようにバックオフしなければならない。さもないと、隔離が続く間ずっと毎秒
      // プロセス表の読み取りとシグナルのコストを払うことになる。
      vi.useFakeTimers();
      try {
        let attempts = 0;
        const reaper = startLedgerReaper(
          async () => {
            attempts += 1;
            return 'unproven' as const;
          },
          () => undefined,
          10,
          40,
        );
        // The same cadence as a throwing sweep: 10, +20, +40, clamped at 40.
        // throw するスイープと同じ間隔: 10、+20、+40、上限 40。
        await vi.advanceTimersByTimeAsync(10);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(19);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(2);
        await vi.advanceTimersByTimeAsync(39);
        expect(attempts).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(3);
        await vi.advanceTimersByTimeAsync(80);
        expect(attempts).toBe(5);
        reaper.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】前のスイープが終わるまで次は始まらない（同時実行数は常に 1）ことを検証する。
    it('never runs two reaper sweeps over one target concurrently', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      let calls = 0;
      await new Promise<void>((resolve) => {
        const reaper = startLedgerReaper(
          async () => {
            calls += 1;
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 25));
            inFlight -= 1;
            if (calls >= 4) {
              resolve();
              reaper.stop();
              return 'proven' as const;
            }
            throw new Error('still unproven');
          },
          () => resolve(),
          5,
        );
      });
      expect(maxInFlight).toBe(1);
    });
  });

  // 【補足】managedRuntimeLedgerFromEnvironment: 環境変数 QWEN_MANAGED_RUNTIME_LEDGER が指すパスに
  // ワーカーの台帳を作る関数（ワーカープロセスの起動時に呼ばれる）のテスト。
  describe('managedRuntimeLedgerFromEnvironment', () => {
    // 【補足】環境変数が無ければ undefined、あれば台帳を作り pid / incarnation / hostPid（= ppid）/ uptimeMs を記録することを検証する。
    it('creates the ledger the environment names, or none', async () => {
      const previous = process.env[MANAGED_RUNTIME_LEDGER_ENV];
      try {
        delete process.env[MANAGED_RUNTIME_LEDGER_ENV];
        expect(managedRuntimeLedgerFromEnvironment('inc')).toBeUndefined();

        const workFile = path.join(root, 'env-ledger.json');
        process.env[MANAGED_RUNTIME_LEDGER_ENV] = workFile;
        const ledger = managedRuntimeLedgerFromEnvironment('inc-2');
        expect(ledger).toBeDefined();
        const written = JSON.parse(await readFile(workFile, 'utf8')) as {
          worker: {
            pid: number;
            incarnation: string;
            hostPid?: number;
            uptimeMs?: number;
          };
        };
        expect(written.worker.pid).toBe(process.pid);
        expect(written.worker.incarnation).toBe('inc-2');
        // The boot-domain stamp the sweeps judge identity with, and the
        // host the ledger belongs to.
        // スイープが同一性判定に使う起動時刻基準のスタンプと、台帳が属するホスト（親プロセス）。
        expect(written.worker.hostPid).toBe(process.ppid);
        expect(written.worker.uptimeMs).toBeGreaterThan(0);
        expect(written.worker.uptimeMs!).toBeLessThanOrEqual(
          os.uptime() * 1000,
        );
      } finally {
        if (previous === undefined) {
          delete process.env[MANAGED_RUNTIME_LEDGER_ENV];
        } else {
          process.env[MANAGED_RUNTIME_LEDGER_ENV] = previous;
        }
      }
    });

    // 【補足】親（ホスト）が pid 1 でも hostPid: 1 として記録し、台帳が読み戻せることを検証する。
    it('records a pid-1 host as itself, keeping the ledger readable', async () => {
      // A container without an init has the ACP host itself as pid 1: the
      // record must still name it — a dropped hostPid is what let a
      // sibling's sweep SIGKILL a live PID-1-hosted worker.
      // init の無いコンテナでは ACP ホスト自身が pid 1 になる: 記録はなおそれを指していなければならない ——
      // hostPid が落ちていたことが、兄弟のスイープが PID 1 をホストとする生きたワーカーを SIGKILL できてしまった原因。
      // 【補足】Object.defineProperty で process.ppid を 1 に差し替え、finally で元の記述子に戻している。
      const previous = process.env[MANAGED_RUNTIME_LEDGER_ENV];
      const descriptor = Object.getOwnPropertyDescriptor(process, 'ppid');
      Object.defineProperty(process, 'ppid', {
        get: () => 1,
        configurable: true,
      });
      try {
        const workFile = path.join(root, 'orphan-ledger.json');
        process.env[MANAGED_RUNTIME_LEDGER_ENV] = workFile;
        const ledger = managedRuntimeLedgerFromEnvironment('inc-orphan');
        expect(ledger).toBeDefined();
        const written = JSON.parse(await readFile(workFile, 'utf8')) as {
          worker: { pid: number; hostPid?: number };
        };
        expect(written.worker.hostPid).toBe(1);
        // The record reads back, and a witnessed sweep can close it out.
        // 記録は読み戻せ、証人付きのスイープでそれを完了させられる。
        expect(testInternals.readLedgerDocument(workFile)).toBeDefined();
        // The ledger's worker is this process itself, so the sweep gets a
        // sys seam that cannot reach the runner: un-seamed, the witnessed
        // branch on win32 ends in taskkill against the test's own pid.
        // 台帳のワーカーはこのプロセス自身なので、スイープにはランナーに届かない sys の差し替え口（seam）を渡す:
        // 差し替えなしだと、win32 の証人付き分岐はテスト自身の pid に対する taskkill で終わってしまう。
        const signal = vi.fn(() => 'sent' as const);
        await expect(
          sweepWorkerLedger(workFile, {
            exitWitnessed: true,
            sys: { liveness: () => 'gone', signal, table: () => undefined },
          }),
        ).resolves.toBe('proven');
        expect(signal).not.toHaveBeenCalled();
        expect(existsSync(workFile)).toBe(false);
      } finally {
        if (descriptor !== undefined) {
          Object.defineProperty(process, 'ppid', descriptor);
        }
        if (previous === undefined) {
          delete process.env[MANAGED_RUNTIME_LEDGER_ENV];
        } else {
          process.env[MANAGED_RUNTIME_LEDGER_ENV] = previous;
        }
      }
    });

    // 【補足】台帳を書けない（親パスがファイル）場合は例外を投げ、ワーカーの起動を失敗させることを検証する
    // （台帳なしで Shell を起動すると、クラッシュ時に孤児を追跡できなくなるため）。
    it('fails the worker boot when the ledger cannot be written', async () => {
      const previous = process.env[MANAGED_RUNTIME_LEDGER_ENV];
      try {
        const notADirectory = path.join(root, 'not-a-directory');
        await writeFile(notADirectory, 'x', 'utf8');
        process.env[MANAGED_RUNTIME_LEDGER_ENV] = path.join(
          notADirectory,
          'ledger.json',
        );
        expect(() => managedRuntimeLedgerFromEnvironment('inc-3')).toThrow();
      } finally {
        if (previous === undefined) {
          delete process.env[MANAGED_RUNTIME_LEDGER_ENV];
        } else {
          process.env[MANAGED_RUNTIME_LEDGER_ENV] = previous;
        }
      }
    });
  });
});

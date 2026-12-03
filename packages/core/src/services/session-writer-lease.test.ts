/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-writer-lease.ts（1 セッションのトランスクリプト
// `chats/<sessionId>.jsonl` に書けるプロセスを 1 つに限定する「書き込みリース（writer lease）」）の統合テスト。
// - 本物の一時ディレクトリ上でロックファイル・トランスクリプトを作り、実ファイルシステムで動作を確かめる。
// - 複数プロセス間の競合は session-writer-lease.test-helper.ts を child_process.fork() で起動して再現する
//   （別 PID が必要なため。同一プロセス内では「他プロセスの死亡」や「同時取得」を再現できない）。
// - node:fs / node:fs/promises を vi.mock() で包み、rename/link/unlink の直後や読み込みの途中に
//   故障（fault）や割り込み処理を差し込んで、競合状態（race condition）や「操作は成功したのにエラーが
//   返る」ケースを決定的に再現する。
// - 後半の describe では、Config / ChatRecordingService / SessionService と組み合わせ、
//   巻き戻し（rewind）時のチェックポイント分岐が実際に書かれたバイト列に基づいて復元されるかを検証する。
// エラー種別: Conflict=他プロセスが保持中 / Lost=所有権を失った / Changed=外部でトランスクリプトが変更された /
// Unavailable=所有権を検証できない / IdentityUnavailable=inode が 0 で同一性を検証できないファイルシステム。
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { Mode, PathLike, Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Config, type ConfigParameters } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  resetDebugLoggingState,
  setDebugLogSession,
} from '../utils/debugLogger.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import * as processLiveness from '../utils/process-liveness.js';
import { SessionService } from './sessionService.js';
import { prepareTranscriptRecords } from '../utils/transcript-records.js';
import {
  buildApiHistoryFromConversation,
  getRecordRewindId,
} from './session-api-history.js';
import { serializeSnapshot } from './fileHistoryService.js';
import {
  getSessionWriterLockPath,
  SessionTranscriptChangedError,
  SessionTranscriptIdentityUnavailableError,
  SessionWriterConflictError,
  SessionWriterLease,
  SessionWriterLostError,
  SessionWriterUnavailableError,
  type AcquireSessionWriterLeaseOptions,
} from './session-writer-lease.js';
import type {
  SessionWriterLeaseTestCommandInput,
  SessionWriterLeaseTestResponse,
} from './session-writer-lease.test-helper.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】ここから先の `vi.hoisted()` 群は「故障注入（fault injection）用の共有状態」。
// vi.mock() のファクトリはモジュール読み込み時（テスト実行前）に巻き上げ（hoist）されて実行されるため、
// 通常の const ではファクトリから参照できない。vi.hoisted() で作ったオブジェクトはモック側とテスト側の
// 両方から参照でき、テストはそのプロパティを書き換えて「どのパスで・何回・どう失敗させるか」を指定する。
// 各テスト後は faultHooks（下方）で初期値に戻す。
//
// 【補足】lstatFault: 指定パスへの fs.promises.lstat を remainingFailures 回だけ EIO で失敗させ、呼び出し回数を数える。
const lstatFault = vi.hoisted(() => ({
  path: undefined as string | undefined,
  remainingFailures: 0,
  calls: 0,
}));

// 【補足】directorySyncFault: 指定ディレクトリのハンドルに対する sync()（fsync）を指定回数 EIO で失敗させる。
// ロック解放後のディレクトリ永続化（durability）のリトライを検証するため。
const directorySyncFault = vi.hoisted(() => ({
  path: undefined as string | undefined,
  remainingFailures: 0,
}));

// 【補足】zeroInodeFault: underRoot 配下のパスについて、stat とハンドル stat の両方の ino を 0 にする。
// inode 番号を返さないファイルシステム（一部のネットワークドライブ等）を模擬する。
const zeroInodeFault = vi.hoisted(() => ({
  underRoot: undefined as string | undefined,
}));

// 【補足】pathZeroInodeFault: パス経由の stat だけ ino を 0 にする（ハンドル経由は本物のまま）。
// 「ハンドルとパスで inode の検証可能性が食い違う」ケース用。
const pathZeroInodeFault = vi.hoisted(() => ({
  underRoot: undefined as string | undefined,
}));

// 【補足】fsOpenTestHook: fs.promises.open の直前に呼ばれるフック。開く直前にファイルを差し替える等の競合を作る。
const fsOpenTestHook = vi.hoisted(() => ({
  beforeOpen: undefined as
    | ((filePath: PathLike, flags: string | number) => void | Promise<void>)
    | undefined,
}));

// 【補足】transitionFault: rename / link が「実際に成功した直後」に afterRename / afterLink を実行し、
// throwAfterLink が true なら成功後にあえて EIO を投げる。ロックの状態遷移（封印・引き継ぎ）中に
// 他者が割り込むケースや、「効果は出たのにエラーが返る」ケースの照合（reconcile）処理を検証する。
const transitionFault = vi.hoisted(() => ({
  renameFrom: undefined as string | undefined,
  renameTo: undefined as string | undefined,
  afterRename: undefined as (() => Promise<void>) | undefined,
  linkFrom: undefined as string | undefined,
  linkTo: undefined as string | undefined,
  afterLink: undefined as (() => Promise<void> | void) | undefined,
  throwAfterLink: false,
}));

// 【補足】restoreLinkFault: linkTo への link を指定回数失敗させる。ロールバック時の主ロック復元失敗を模擬する。
const restoreLinkFault = vi.hoisted(() => ({
  linkTo: undefined as string | undefined,
  remainingFailures: 0,
}));

// 【補足】unlinkFault: 指定パスの unlink 成功直後に afterUnlink を実行し、必要なら成功後に EIO を投げる。
const unlinkFault = vi.hoisted(() => ({
  path: undefined as string | undefined,
  afterUnlink: undefined as (() => Promise<void> | void) | undefined,
  throwAfterUnlink: false,
}));

// 【補足】writeFault: 書き込みデータに contains を含むハンドル writeFile を一時停止させる（onEntered で通知し、
// wait の Promise が解決するまで待つ）。書き込み途中で他の処理を走らせる競合テスト用。
const writeFault = vi.hoisted(() => ({
  contains: undefined as string | undefined,
  onEntered: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}));

// 【補足】claimInstallFault: claim（遷移中であることを示す補助ロック）を link で設置した直後にフックを実行する。
const claimInstallFault = vi.hoisted(() => ({
  path: undefined as string | undefined,
  afterInstall: undefined as (() => Promise<void> | void) | undefined,
}));

// 【補足】readFileFault: 指定パスの readFile が triggerCall 回目に呼ばれた直後に afterRead を実行する。
const readFileFault = vi.hoisted(() => ({
  path: undefined as string | undefined,
  triggerCall: 0,
  calls: 0,
  afterRead: undefined as (() => Promise<void> | void) | undefined,
}));

// 【補足】descriptorReadHook: ファイル記述子（数値）経由の readFileSync の直後に一度だけ afterRead を呼ぶ。
const descriptorReadHook = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
}));

// 【補足】lockIdentityPrecisionFault: 指定ロックパスの dev/ino を 2^53（Number で正確に表せない境界値）付近の
// 巨大値に差し替える。replaced=true なら ino を +1 し「別ファイルに置き換わった」状態を作る。
// inode 比較を Number で行うと 2^53 と 2^53+1 が同じ値に丸められ、置き換えを見逃す。それを検出するためのもの。
const lockIdentityPrecisionFault = vi.hoisted(() => ({
  path: undefined as string | undefined,
  replaced: false,
}));

// 【補足】同期版 node:fs のモック。importOriginal で本物を取り出し、スプレッド `...actual` で全関数を引き継いだうえで
// readFileSync / fstatSync / lstatSync だけをフック付きに差し替える（部分モック。Mockito の spy に近い）。
// 同期版はロックファイルの同一性確認（dev/ino）で使われるため、lockIdentityPrecisionFault をここでも適用する。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSyncWithHook = ((...args: unknown[]) => {
    const result = (actual.readFileSync as (...readArgs: unknown[]) => unknown)(
      ...args,
    );
    if (typeof args[0] === 'number') {
      const afterRead = descriptorReadHook.afterRead;
      descriptorReadHook.afterRead = undefined;
      afterRead?.();
    }
    return result;
  }) as typeof actual.readFileSync;
  // 【補足】stat 結果の dev/ino を上書きする。Stats のプロパティは書き換え不可の場合があるので
  // Object.defineProperty で再定義する。bigint=true（stat(path, { bigint: true })）なら BigInt で、
  // そうでなければ Number に丸めた値で返し、精度落ちが起きる本番と同じ状況を作る。
  const applyLockIdentityFault = (
    result: unknown,
    bigint: boolean,
    replaced: boolean,
  ): unknown => {
    if (typeof result !== 'object' || result === null) return result;
    const base = 9_007_199_254_740_992n;
    Object.defineProperty(result, 'dev', {
      value: bigint ? 1n : 1,
    });
    Object.defineProperty(result, 'ino', {
      value: bigint
        ? base + (replaced ? 1n : 0n)
        : Number(base + (replaced ? 1n : 0n)),
    });
    return result;
  };
  const fstatSyncWithHook = ((...args: unknown[]) => {
    const result = (actual.fstatSync as (...callArgs: unknown[]) => unknown)(
      ...args,
    );
    if (lockIdentityPrecisionFault.path === undefined) return result;
    const bigint =
      typeof args[1] === 'object' &&
      args[1] !== null &&
      (args[1] as { bigint?: boolean }).bigint === true;
    return applyLockIdentityFault(result, bigint, false);
  }) as typeof actual.fstatSync;
  const lstatSyncWithHook = ((...args: unknown[]) => {
    const result = (actual.lstatSync as (...callArgs: unknown[]) => unknown)(
      ...args,
    );
    if (args[0] !== lockIdentityPrecisionFault.path) return result;
    const bigint =
      typeof args[1] === 'object' &&
      args[1] !== null &&
      (args[1] as { bigint?: boolean }).bigint === true;
    return applyLockIdentityFault(
      result,
      bigint,
      lockIdentityPrecisionFault.replaced,
    );
  }) as typeof actual.lstatSync;
  return {
    ...actual,
    fstatSync: fstatSyncWithHook,
    lstatSync: lstatSyncWithHook,
    readFileSync: readFileSyncWithHook,
  };
});

// 【補足】非同期版 node:fs/promises のモック。各関数は本物を呼んだうえで、上の故障注入状態に応じて
// 失敗させる・値を書き換える・フックを呼ぶ。リース実装はこれらを ESM の import 経由で使うので、
// vi.mock() でモジュールごと差し替えれば実装側の呼び出しにも効く。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: unknown[]) => {
      const filePath = args[0] as Parameters<typeof actual.lstat>[0];
      if (filePath === lstatFault.path) {
        lstatFault.calls++;
        if (lstatFault.remainingFailures > 0) {
          lstatFault.remainingFailures--;
          throw Object.assign(new Error('temporary I/O failure'), {
            code: 'EIO',
          });
        }
      }
      const result = await (
        actual.lstat as (...callArgs: unknown[]) => Promise<unknown>
      )(...args);
      if (filePath !== lockIdentityPrecisionFault.path) return result;
      const bigint =
        typeof args[1] === 'object' &&
        args[1] !== null &&
        (args[1] as { bigint?: boolean }).bigint === true;
      if (typeof result !== 'object' || result === null) return result;
      const base = 9_007_199_254_740_992n;
      Object.defineProperty(result, 'dev', {
        value: bigint ? 1n : 1,
      });
      Object.defineProperty(result, 'ino', {
        value: bigint
          ? base + (lockIdentityPrecisionFault.replaced ? 1n : 0n)
          : Number(base + (lockIdentityPrecisionFault.replaced ? 1n : 0n)),
      });
      return result;
    },
    stat: async (
      filePath: Parameters<typeof actual.stat>[0],
      ...rest: unknown[]
    ) => {
      const result = await (
        actual.stat as (...args: unknown[]) => ReturnType<typeof actual.stat>
      )(filePath, ...rest);
      if (
        typeof filePath === 'string' &&
        ((zeroInodeFault.underRoot !== undefined &&
          filePath.startsWith(zeroInodeFault.underRoot)) ||
          (pathZeroInodeFault.underRoot !== undefined &&
            filePath.startsWith(pathZeroInodeFault.underRoot)))
      ) {
        Object.defineProperty(result, 'ino', { value: 0 });
      }
      return result;
    },
    // 【補足】open は返すハンドル（FileHandle）のメソッド stat / sync / writeFile も包み直す。
    // リース実装は「開いたハンドル経由の stat」と「パス経由の stat」を比較して差し替えを検出するため、
    // ハンドル側にも故障を注入できる必要がある。
    open: async (filePath: PathLike, flags: string | number, mode?: Mode) => {
      await fsOpenTestHook.beforeOpen?.(filePath, flags);
      const handle = await actual.open(filePath, flags, mode);
      if (
        zeroInodeFault.underRoot !== undefined &&
        typeof filePath === 'string' &&
        filePath.startsWith(zeroInodeFault.underRoot)
      ) {
        const handleStat = handle.stat.bind(handle);
        handle.stat = (async (...args) => {
          const result = await handleStat(...args);
          Object.defineProperty(result, 'ino', { value: 0 });
          return result;
        }) as typeof handle.stat;
      }
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (
          filePath === directorySyncFault.path &&
          directorySyncFault.remainingFailures > 0
        ) {
          directorySyncFault.remainingFailures--;
          throw Object.assign(new Error('directory sync failure'), {
            code: 'EIO',
          });
        }
        await sync();
      };
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async (data, options) => {
        if (
          writeFault.contains &&
          Buffer.isBuffer(data) &&
          data.toString('utf8').includes(writeFault.contains)
        ) {
          writeFault.onEntered?.();
          await writeFault.wait;
        }
        return writeFile(data, options);
      };
      return handle;
    },
    rename: async (
      oldPath: Parameters<typeof actual.rename>[0],
      newPath: Parameters<typeof actual.rename>[1],
    ) => {
      await actual.rename(oldPath, newPath);
      if (
        oldPath === transitionFault.renameFrom &&
        (transitionFault.renameTo === undefined ||
          newPath === transitionFault.renameTo)
      ) {
        await transitionFault.afterRename?.();
      }
    },
    link: async (
      existingPath: Parameters<typeof actual.link>[0],
      newPath: Parameters<typeof actual.link>[1],
    ) => {
      if (
        newPath === restoreLinkFault.linkTo &&
        restoreLinkFault.remainingFailures > 0
      ) {
        restoreLinkFault.remainingFailures--;
        throw Object.assign(new Error('injected restore link failure'), {
          code: 'EIO',
        });
      }
      await actual.link(existingPath, newPath);
      if (newPath === claimInstallFault.path) {
        await claimInstallFault.afterInstall?.();
      }
      if (
        existingPath === transitionFault.linkFrom &&
        newPath === transitionFault.linkTo
      ) {
        await transitionFault.afterLink?.();
      }
      if (
        transitionFault.throwAfterLink &&
        existingPath === transitionFault.linkFrom &&
        newPath === transitionFault.linkTo
      ) {
        throw Object.assign(new Error('injected error after link'), {
          code: 'EIO',
        });
      }
    },
    unlink: async (filePath: Parameters<typeof actual.unlink>[0]) => {
      await actual.unlink(filePath);
      if (filePath === unlinkFault.path) {
        await unlinkFault.afterUnlink?.();
      }
      if (unlinkFault.throwAfterUnlink && filePath === unlinkFault.path) {
        throw Object.assign(new Error('injected error after unlink'), {
          code: 'EIO',
        });
      }
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const result = await actual.readFile(...args);
      if (args[0] === readFileFault.path) {
        readFileFault.calls++;
        if (readFileFault.calls === readFileFault.triggerCall) {
          await readFileFault.afterRead?.();
        }
      }
      return result;
    },
  };
});

// 【補足】子プロセスとして起動するヘルパースクリプトの絶対パス。import.meta.url は ESM で
// 「このモジュール自身の URL」（CommonJS の __filename に相当）。
const helperPath = fileURLToPath(
  new URL('./session-writer-lease.test-helper.ts', import.meta.url),
);

// 【補足】子プロセスへの要求 ID の連番、起動した子プロセス、作成した一時ディレクトリ。
// afterEach で子プロセスの停止と一時ディレクトリの削除を行うために記録しておく。
let nextRequestId = 0;
const children = new Set<ChildProcess>();
const temporaryDirectories = new Set<string>();

/**
 * Inode timestamps use the kernel's coarse clock (4ms on the Linux CI
 * kernels), so a *same-value* chmod/chown often changes nothing observable and
 * the injected condition never happens; repeat `op` until the drift shows.
 *
 * 日本語
 * inode のタイムスタンプはカーネルの粗い時計（Linux CI カーネルでは 4ms 刻み）を使うため、
 * 「同じ値への」chmod/chown では観測可能な変化が起きないことが多く、注入したい状態が発生しない。
 * そこで、ずれ（drift）が見えるまで `op` を繰り返す。
 * 【補足】最大 200 回試し、ctime/mtime/birthtime のいずれかが変わったら変化後の stat を返す。
 */
async function withObservedTimestampDrift(
  filePath: string,
  op: () => Promise<void>,
): Promise<import('node:fs').Stats> {
  const before = await fs.stat(filePath);
  for (let attempt = 0; attempt < 200; attempt++) {
    await op();
    const after = await fs.stat(filePath);
    if (
      after.ctimeMs !== before.ctimeMs ||
      after.mtimeMs !== before.mtimeMs ||
      after.birthtimeMs !== before.birthtimeMs
    ) {
      return after;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`no timestamp drift observed for ${filePath}`);
}

// 【補足】テスト 1 件ごとの独立した環境を作る。一時ディレクトリに runtime（ロック置き場）と project を作り、
// Storage からトランスクリプトのパス（<projectDir>/chats/<sessionId>.jsonl）とロックのパスを求める。
// options はそのまま SessionWriterLease.acquire() に渡せる最小構成。トランスクリプト自体はまだ作らない。
async function createFixture(sessionId = 'test-session') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-writer-lease-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  const storage = new Storage(projectRoot, runtimeBaseDir);
  const transcriptPath = path.join(
    storage.getProjectDir(),
    'chats',
    `${sessionId}.jsonl`,
  );
  return {
    runtimeBaseDir,
    projectRoot,
    transcriptPath,
    lockPath: getSessionWriterLockPath(runtimeBaseDir, sessionId),
    options: { runtimeBaseDir, sessionId, transcriptPath },
  };
}

// 【補足】createFixture の戻り値型を推論で取り出している。Awaited<ReturnType<...>> は
// 「async 関数の戻り値 Promise<T> の T」を得る TypeScript の型演算（Java には無い）。
type Fixture = Awaited<ReturnType<typeof createFixture>>;

// 【補足】ヘルパースクリプトを別 Node.js プロセスとして fork() で起動する。
// --import tsx で TypeScript をそのまま実行し、stdio の 'ipc' で親子間メッセージ通信路を開く。
// stderr だけ pipe にして他は捨てる。env を渡すと親の環境変数に上書きして子に与える。
// 起動した子は children に登録し、close 時に外す（後片付け漏れ検出のため）。
function startLeaseProcess(env?: NodeJS.ProcessEnv): ChildProcess {
  const child = fork(helperPath, [], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  children.add(child);
  child.once('close', () => children.delete(child));
  return child;
}

// 【補足】子プロセスに 1 コマンドを送り、同じ id の応答を待つ（要求/応答の対応付け）。
// 10 秒で応答が無ければタイムアウトで reject し、テストがハングしないようにする。
// send 自体が失敗した場合（子が既に終了など）も、リスナーとタイマーを外して reject する。
async function requestChild(
  child: ChildProcess,
  command: SessionWriterLeaseTestCommandInput,
): Promise<SessionWriterLeaseTestResponse> {
  const id = ++nextRequestId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for lease helper command ${id}`));
    }, 10_000);
    const onMessage = (message: SessionWriterLeaseTestResponse) => {
      if (message.id !== id) return;
      clearTimeout(timeout);
      child.off('message', onMessage);
      resolve(message);
    };
    child.on('message', onMessage);
    child.send({ ...command, id }, (error) => {
      if (!error) return;
      clearTimeout(timeout);
      child.off('message', onMessage);
      reject(error);
    });
  });
}

// 【補足】子プロセスの終了を待ち、さらに signal 0（実際には何も送らず存在確認だけする）で
// PID が本当に消えたことを最大 100 回 × 25ms 確認する。ロックの stale 判定は PID の生死で行うため、
// プロセスが完全に消える前に次の検証へ進むとテストが不安定になる。
async function waitForClose(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
  }
  if (pid === undefined) return;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      // ESRCH means gone; EPERM means the PID was already recycled by a
      // process this test cannot signal. Either way the child is gone.
      //
      // 日本語
      // ESRCH は「プロセスが存在しない」。EPERM は、その PID が既にこのテストからシグナルを送れない
      // 別プロセスに再利用されたことを意味する。どちらにしても子プロセスは消えている。
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  // Windows recycles PIDs aggressively: a signal-0 answer almost always means
  // a reused PID, not a leaked child, so do not fail teardown over it.
  //
  // 日本語
  // Windows は PID を積極的に再利用する。signal 0 に応答があってもほぼ確実に再利用された PID であり、
  // 子プロセスの取り残し（リーク）ではないので、後片付けを失敗扱いにはしない（警告だけ出す）。
  console.warn(`Process ${pid} remained live after close`);
}

// 【補足】requestChild() の結果が成功（ok: true）であることを表明（assert）してから返す短縮ヘルパー。
async function childOk(
  child: ChildProcess,
  command: SessionWriterLeaseTestCommandInput,
): Promise<SessionWriterLeaseTestResponse> {
  const response = await requestChild(child, command);
  expect(response).toMatchObject({ ok: true });
  return response;
}

/** Acquires in a helper process, then SIGKILLs it, orphaning its lock. （ヘルパープロセスでリースを取得させてから SIGKILL で強制終了し、ロックを持ち主のいない状態（孤児）にする。） */
// 【補足】「書き込み中にクラッシュしたプロセス」を再現する。SIGKILL は後片付け処理を一切走らせないので、
// ロックファイルは残ったまま所有者 PID だけが死んだ stale ロックになる。
async function crashedOwner(fixture: Fixture) {
  const owner = startLeaseProcess();
  const acquired = await childOk(owner, {
    type: 'acquire',
    options: fixture.options,
  });
  owner.kill('SIGKILL');
  await waitForClose(owner);
  return acquired;
}

/** Races two helper processes for `options`: exactly one wins, then releases. （2 つのヘルパープロセスに同じ `options` で同時に取得させ、勝者がちょうど 1 つであることを確認して解放させる。） */
// 【補足】Promise.all で 2 つの取得要求を同時に投げる。排他制御が正しければ片方だけ ok になる。
// `!`（非 null アサーション）は「undefined ではない」とコンパイラに伝える TypeScript 固有の記法。
async function expectOneWinner(options: AcquireSessionWriterLeaseOptions) {
  const contenders = [startLeaseProcess(), startLeaseProcess()];
  const results = await Promise.all(
    contenders.map((child) =>
      requestChild(child, { type: 'acquire', options }),
    ),
  );
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  const winner = contenders[results.findIndex((result) => result.ok)]!;
  await childOk(winner, { type: 'release' });
}

// Orphans a real lock via `crashedOwner` and rewrites its record through
// `mutate`, so Linux cases can craft missing or foreign boot/namespace IDs.
//
// 日本語
// `crashedOwner` で本物のロックを孤児化し、そのロック記録を `mutate` で書き換える。これにより Linux 向けの
// テストケースで、起動 ID（boot ID）や PID 名前空間 ID が欠けている・他マシンのものになっている記録を作れる。
// 【補足】stale 判定は「同じマシン・同じ PID 名前空間で、その PID が死んでいる」ことを根拠にするため、
// これらの ID が欠けたり異なったりすると安全側（回収しない）に倒れることを検証する用途。
async function deadOwnerRecord(
  mutate?: (record: Record<string, unknown>) => void,
): Promise<Fixture> {
  const fixture = await createFixture();
  await crashedOwner(fixture);
  const record = await readJson(fixture.lockPath);
  mutate?.(record);
  await fs.writeFile(fixture.lockPath, JSON.stringify(record));
  return fixture;
}

// 【補足】テスト用の ChatRecord（チャット記録 1 件）を作る。uuid と parentUuid で親子関係の鎖を作り、
// 巻き戻しや履歴復元のテストで会話の木構造を表現する。'assistant' の場合 message.role は 'model'（Gemini 形式）。
function record(
  fixture: Fixture,
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant',
  text: string,
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: fixture.options.sessionId,
    timestamp: '2026-01-01T00:00:00.000Z',
    type,
    cwd: fixture.projectRoot,
    version: 'test',
    message: {
      role: type === 'user' ? 'user' : 'model',
      parts: [{ text }],
    },
  };
}

// 【補足】よく使う定数とヘルパー。
// - SEED / TAIL: トランスクリプトの初期内容と追記内容（JSONL の 1 行ずつ）
// - itPosix / itLinux: it.runIf() で OS 条件付きのテストを定義する（条件が偽ならスキップ）。
//   パーミッションビットや boot ID 等、OS 依存の機能を使うテスト用。
const SEED = '{"seed":true}\n';
const TAIL = '{"record":"tail"}\n';
const itPosix = it.runIf(process.platform !== 'win32');
const itLinux = it.runIf(process.platform === 'linux');

// 【補足】rejectsAs(エラー型) は「Promise がそのエラー型のインスタンスで reject されること」を検証する関数を返す
// 高階関数（関数を返す関数）。expectLost(promise) のように各エラー種別用の短縮名を作っている。
// `new (...args: never[]) => Error` は「new できる Error のコンストラクタ」を表す型。
const rejectsAs =
  (ErrorType: new (...args: never[]) => Error) => (promise: Promise<unknown>) =>
    expect(promise).rejects.toBeInstanceOf(ErrorType);
const expectLost = rejectsAs(SessionWriterLostError);
const expectChanged = rejectsAs(SessionTranscriptChangedError);
const expectUnavailable = rejectsAs(SessionWriterUnavailableError);
const expectConflict = rejectsAs(SessionWriterConflictError);
const expectIdentityUnavailable = rejectsAs(
  SessionTranscriptIdentityUnavailableError,
);
// 【補足】expectOk: 成功して undefined で解決すること / enoent: ファイルが無い（ENOENT）ことで失敗すること /
// expectFile: ファイル内容が指定文字列と一致すること。
const expectOk = (promise: Promise<unknown>) =>
  expect(promise).resolves.toBeUndefined();
const enoent = (promise: Promise<unknown>) =>
  expect(promise).rejects.toMatchObject({ code: 'ENOENT' });
const expectFile = (filePath: string, text: string) =>
  expect(fs.readFile(filePath, 'utf8')).resolves.toBe(text);

async function readJson<T = Record<string, unknown>>(filePath: string) {
  return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
}

// 【補足】トランスクリプトの親ディレクトリを作ってから内容を書き込む（リース外からの書き込み = 「外部変更」の模擬にも使う）。
async function writeTranscript(fixture: Fixture, data: string | Buffer) {
  await fs.mkdir(path.dirname(fixture.transcriptPath), { recursive: true });
  await fs.writeFile(fixture.transcriptPath, data);
}

const acquire = (options: AcquireSessionWriterLeaseOptions) =>
  SessionWriterLease.acquire(options);
// 【補足】所有者 ID 付きの派生ロックファイル名（例: `<lock>.claim.<ownerId>`）を組み立てる。
// 実装は claim / reclaim / 退避（retired）などの補助ファイルをこの命名規則で作るため、テストから直接存在確認する。
const ownedPath = (lockPath: string, kind: string, ownerId: string) =>
  `${lockPath}.${kind}.${encodeURIComponent(ownerId)}`;

/** Creates a fixture, seeds its transcript when given, and acquires. （フィクスチャを作り、指定があればトランスクリプトに初期内容を書いてからリースを取得する。） */
async function leaseFor(sessionId?: string, transcript?: string | Buffer) {
  const fixture = await createFixture(sessionId);
  if (transcript !== undefined) await writeTranscript(fixture, transcript);
  const lease = await acquire(fixture.options);
  return { fixture, lease, lockPath: fixture.lockPath };
}
const seededLease = () => leaseFor(undefined, SEED);

/** `leaseFor`, then seals the lease for a certified handoff. （`leaseFor` の後、証明付き引き継ぎ（certified handoff）のためにリースを封印（seal）する。） */
async function sealedLease(sessionId: string, transcript?: string) {
  // 【補足】sealForHandoff() は正常終了時の処理で、ロックを 'sealed' 状態にしてトランスクリプトの
  // バイト長と SHA-256 を証明として記録する。次の取得者は takeoverPolicy: 'certified' でこれを照合して引き継ぐ。
  const sealed = await leaseFor(sessionId, transcript);
  await sealed.lease.sealForHandoff();
  return sealed;
}

// A directory at the transcript path fails activation and one at the retired
// lock path fails its cleanup; returns the lease handed to the hook + errors.
//
// 日本語
// トランスクリプトのパスにディレクトリを置くと有効化（activation）が失敗し、退避済みロックのパスに
// ディレクトリを置くとその後片付け（cleanup）が失敗する。フックに渡されたリースとエラー群を返す。
async function acquireWithBlockedRelease(fixture: Fixture) {
  // 【補足】手順:
  // 1. トランスクリプトのパスにディレクトリを作り、取得後の有効化（ファイルを開いて検証する段階）を必ず失敗させる。
  // 2. onOwnershipAcquired（所有権を得た直後のコールバック）で、解放時に退避先となる `<lock>.released.<ownerId>`
  //    にもディレクトリを作り、失敗後の後片付け（ロック解放）も失敗させる。
  // 3. 公開エラーは SessionWriterUnavailableError で、cause に複数エラーをまとめた AggregateError が入ること、
  //    後片付けに失敗したのでロックファイルがまだ残っていることを確認する。
  await fs.mkdir(fixture.transcriptPath, { recursive: true });
  let recoveryLease: SessionWriterLease | undefined;
  let retiredPath: string | undefined;
  const failure = await acquire({
    ...fixture.options,
    onOwnershipAcquired: (lease) => {
      recoveryLease = lease;
      retiredPath = ownedPath(fixture.lockPath, 'released', lease.ownerId);
      mkdirSync(retiredPath);
    },
  }).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    name: 'SessionWriterUnavailableError',
    cause: expect.any(AggregateError),
  });
  expect(recoveryLease).toBeDefined();
  await expect(fs.readFile(fixture.lockPath, 'utf8')).resolves.toContain(
    fixture.options.sessionId,
  );
  return {
    errors: (failure as Error & { cause: AggregateError }).cause.errors,
    recoveryLease: recoveryLease!,
    retiredPath: retiredPath!,
  };
}

// 【補足】証明付き引き継ぎ用の取得オプション。stale ロックの回収はせず（'never'）、
// 封印済みロックの照合付き引き継ぎだけを許可する（'certified'）。
const certified = (fixture: Fixture): AcquireSessionWriterLeaseOptions => ({
  ...fixture.options,
  reclaimPolicy: 'never',
  takeoverPolicy: 'certified',
});

// 【補足】ChatRecord を JSONL（1 行 1 JSON）文字列にする / JSONL ファイルを ChatRecord 配列に読み戻す。
const jsonl = (...records: ChatRecord[]) =>
  records.map((entry) => `${JSON.stringify(entry)}\n`).join('');

async function readRecords(filePath: string): Promise<ChatRecord[]> {
  return (await fs.readFile(filePath, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as ChatRecord);
}

// 【補足】フィクスチャのランタイムディレクトリを使う SessionService（セッションの一覧・読み込み・再開を担当）を作る。
const sessionServiceFor = (fixture: Fixture) =>
  new SessionService(fixture.projectRoot, {
    runtimeBaseDir: fixture.runtimeBaseDir,
  });

/** A real ACP-mode Config over the fixture with the writer lease enabled. （フィクスチャ上に、書き込みリースを有効化した本物の ACP モード Config を作る。） */
// 【補足】ACP（Agent Client Protocol: IDE 等のクライアントからエージェントを操作するプロトコル）モードは
// experimentalZedIntegration: true で有効になる。sessionWriterLeaseEnabled: true でリースを使う経路に入る。
// Storage.runWithRuntimeBaseDir() でランタイムディレクトリを一時的に差し替えた状態で生成する。
// extra で一部パラメータを上書きできるが、cwd 等の必須項目は後ろで固定値に戻している（スプレッドは後勝ち）。
function createConfig(fixture: Fixture, extra: Partial<ConfigParameters> = {}) {
  return Storage.runWithRuntimeBaseDir(
    fixture.runtimeBaseDir,
    fixture.projectRoot,
    () =>
      new Config({
        sessionId: fixture.options.sessionId,
        ...extra,
        cwd: fixture.projectRoot,
        targetDir: fixture.projectRoot,
        debugMode: false,
        model: 'test-model',
        chatRecording: true,
        experimentalZedIntegration: true,
        sessionWriterLeaseEnabled: true,
        bareMode: true,
        telemetry: { enabled: false },
        usageStatisticsEnabled: false,
      }),
  );
}

// 【補足】LLM 初期化・フック・MCP 探索・スキル・ファイルチェックポイントなど、このテストに無関係で
// ネットワークや外部依存のある初期化をすべて省略して Config を初期化する。
const initializeConfig = (config: Config) =>
  config.initialize({
    skipLlmInitialization: true,
    skipHooks: true,
    skipMcpDiscovery: true,
    skipSkillManager: true,
    skipFileCheckpointing: true,
    lenientToolWarmup: true,
  });

// 【補足】FileHandle#read(buffer, offset, length, position) の位置引数形式で、3 番目（length）を取り出す。
// 「1 バイトより長い読み込み」= トランスクリプト全体の内容読み込み、を見分けるために使う。
function positionalReadLength(args: unknown): number | undefined {
  const values = args as readonly unknown[];
  return typeof values[2] === 'number' ? values[2] : undefined;
}

// 【補足】FileHandle クラスは node:fs/promises から直接 export されていないため、beforeAll で実際にファイルを開いて
// そのプロトタイプ（クラスのメソッド定義の置き場所）を取り出し、read / stat を spy できるようにする。
// native* は本物のメソッドの退避先で、afterEach で必ず元に戻す。
type FileHandlePrototypeMethods = {
  read: fs.FileHandle['read'];
  stat: fs.FileHandle['stat'];
};

let fileHandlePrototype: FileHandlePrototypeMethods;
let nativeFileHandleRead: FileHandlePrototypeMethods['read'];
let nativeFileHandleStat: FileHandlePrototypeMethods['stat'];

/** Moves the mtime `ms` ahead to force a content rescan; returns prior stat. （mtime を `ms` だけ進めて内容の再走査を強制し、変更前の stat を返す。） */
// 【補足】リース実装はサイズ・タイムスタンプが変わらなければ全内容のハッシュ再計算を省く（高速化）。
// mtime をずらすことで、テストからハッシュ再計算の経路を通らせる。
async function bumpMtime(filePath: string, ms: number) {
  const initial = await fs.stat(filePath);
  await shiftMtime(filePath, initial, ms);
  return initial;
}

const shiftMtime = (filePath: string, from: Stats, ms: number) =>
  fs.utimes(filePath, from.atime, new Date(from.mtimeMs + ms));

/** Wraps FileHandle#read; `after` sees each call's args once it resolves. （FileHandle#read を包む。`after` は各呼び出しの完了後にその引数を受け取る。） */
// 【補足】`function (this: fs.FileHandle, ...)` はアロー関数ではなく通常の関数で書き、`this` を
// 呼び出し元のハンドルに束縛させる（アロー関数だと this がレキシカルに固定されてしまう）。
// `this:` 引数は TypeScript で this の型を宣言するための疑似引数で、実際の引数には数えない。
const afterHandleRead = (after: (args: readonly unknown[]) => unknown) =>
  vi.spyOn(fileHandlePrototype, 'read').mockImplementation(async function (
    this: fs.FileHandle,
    ...args
  ) {
    const result = await nativeFileHandleRead.apply(this, args);
    await after(args);
    return result;
  });

/** Wraps FileHandle#stat; `after` may inspect or patch each native result. （FileHandle#stat を包む。`after` は本物の結果を確認したり書き換えたりできる。） */
const afterHandleStat = (
  after: (result: Awaited<ReturnType<fs.FileHandle['stat']>>) => unknown,
) =>
  vi.spyOn(fileHandlePrototype, 'stat').mockImplementation(async function (
    this: fs.FileHandle,
    ...args
  ) {
    const result = await nativeFileHandleStat.apply(this, args);
    await after(result);
    return result;
  });

// Runs `inject` once, after the first full-content transcript read; the
// ownership check must then reject. `cleanup` replaces the final release.
//
// 日本語
// トランスクリプトの全内容を初めて読み込んだ直後に `inject` を 1 回だけ実行する。その後の所有権チェックは
// reject されなければならない。`cleanup` は最後に行う解放処理の代わりになる。
// 【補足】「ハッシュ計算のために内容を読んでいる最中に外部から書き換えられる」競合を再現する。
// 読み込み完了後に変更されても見逃さず検出できること（＝最終確認で再検証していること）を確かめる。
async function expectContentReadRace(
  lease: SessionWriterLease,
  inject: () => Promise<unknown>,
  expectRejection = expectChanged,
  cleanup = () => lease.release(),
) {
  let injected = false;
  const read = afterHandleRead(async (args) => {
    if ((positionalReadLength(args) ?? 0) > 1 && !injected) {
      injected = true;
      await inject();
    }
  });

  try {
    await expectRejection(lease.assertOwnedAndUnchanged());
    expect(injected).toBe(true);
  } finally {
    read.mockRestore();
    await cleanup();
  }
}

// Mutates the seeded transcript inside the first handle stat but returns the
// pre-mutation stat, so the handle and path views disagree.
//
// 日本語
// 最初のハンドル stat の中で初期内容入りのトランスクリプトを書き換えつつ、書き換え前の stat を返す。
// これによりハンドル側の見え方とパス側の見え方が食い違う状態を作る。
// 【補足】実装は「ハンドルの stat」と「パスの stat」を突き合わせて差し替え・改変を検出するので、
// 両者が食い違えば Changed になることを検証する。
async function expectHandleStatRace(
  mutate: (transcriptPath: string, initial: Stats) => void,
) {
  const { fixture, lease } = await seededLease();
  const initial = await fs.stat(fixture.transcriptPath);
  let injected = false;
  const stat = vi
    .spyOn(fileHandlePrototype, 'stat')
    .mockImplementation(async function (this: fs.FileHandle, ...args) {
      if (!injected) {
        injected = true;
        mutate(fixture.transcriptPath, initial);
        return initial;
      }
      return nativeFileHandleStat.apply(this, args);
    });

  await restoreAfter(stat, lease, async () => {
    await expectChanged(lease.assertOwnedAndUnchanged());
    expect(injected).toBe(true);
  });
}

// Swaps the seeded transcript for a symlink at the first open `matches`
// accepts; `operate` must report the change and the open must not follow it.
//
// 日本語
// `matches` が受け入れる最初の open の直前に、トランスクリプトをシンボリックリンクに差し替える。
// `operate` は変更を報告しなければならず、open はそのリンクを辿ってはならない。
// 【補足】リンク差し替え攻撃（別ファイルへの書き込みを誘導する）への対策の検証。open のフラグに
// O_NOFOLLOW（リンクを辿らない）と O_NONBLOCK（FIFO 等で固まらない）が付いていることも確認する。
// finally で差し替えを元に戻してからリースを解放する。
async function expectSymlinkOpenRace(
  matches: (flags: number | undefined) => boolean,
  operate: (lease: SessionWriterLease) => Promise<unknown>,
) {
  const { fixture, lease } = await seededLease();
  const originalPath = `${fixture.transcriptPath}.original`;
  let replaced = false;
  let openFlags: number | undefined;
  fsOpenTestHook.beforeOpen = async (filePath, flags) => {
    const numericFlags = typeof flags === 'number' ? flags : undefined;
    if (
      !replaced &&
      filePath === fixture.transcriptPath &&
      matches(numericFlags)
    ) {
      replaced = true;
      openFlags = numericFlags;
      await fs.rename(fixture.transcriptPath, originalPath);
      await fs.symlink(originalPath, fixture.transcriptPath);
    }
  };

  try {
    await expectChanged(operate(lease));
    expect(replaced).toBe(true);
    expect(openFlags! & fsConstants.O_NOFOLLOW).not.toBe(0);
    expect(openFlags! & fsConstants.O_NONBLOCK).not.toBe(0);
  } finally {
    fsOpenTestHook.beforeOpen = undefined;
    await fs.unlink(fixture.transcriptPath);
    await fs.rename(originalPath, fixture.transcriptPath);
    await lease.release();
  }
}

/** Runs `check`, then always restores `spy` and releases `lease` if given. （`check` を実行し、その後は必ず `spy` を元に戻し、`lease` が渡されていれば解放する。） */
async function restoreAfter(
  spy: { mockRestore(): void },
  lease: SessionWriterLease | undefined,
  check: () => Promise<void>,
) {
  try {
    await check();
  } finally {
    spy.mockRestore();
    await lease?.release();
  }
}

// 【補足】以下は故障注入状態を設定する短縮ヘルパー。
// failLstat: 指定パスの lstat を failures 回失敗させる / onRename・onLink: rename/link 成功直後のフックを設定する。
// Object.assign(target, {...}) は target のプロパティをまとめて上書きする。
// Pick<T, 'afterLink'> は型 T から指定プロパティだけを抜き出した型（TypeScript のユーティリティ型）。
function failLstat(filePath: string, failures: number) {
  lstatFault.path = filePath;
  lstatFault.remainingFailures = failures;
}

function onRename(
  renameFrom: string,
  renameTo: string | undefined,
  afterRename: () => Promise<void>,
) {
  Object.assign(transitionFault, { renameFrom, renameTo, afterRename });
}

function onLink(
  linkFrom: string,
  linkTo: string,
  fault: Pick<typeof transitionFault, 'afterLink'> | { throwAfterLink: true },
) {
  Object.assign(transitionFault, { linkFrom, linkTo, ...fault });
}

/** Makes the claim's install (link) or removal (unlink) fail after effect. （claim の設置（link）または除去（unlink）を、実際に効果が出た後で失敗させる。） */
// 【補足】claim ファイル `<lock>.claim` は封印・引き継ぎの状態遷移中に「今遷移中」であることを示す。
// ファイル操作は成功したのにエラーが返った場合でも、実装が実際の状態を確認して整合を取れる（reconcile）かを検証する。
function failClaimAfterEffect(lockPath: string, operation: 'link' | 'unlink') {
  if (operation === 'unlink') {
    unlinkFault.path = `${lockPath}.claim`;
    unlinkFault.throwAfterUnlink = true;
    return;
  }
  claimInstallFault.path = `${lockPath}.claim`;
  claimInstallFault.afterInstall = () => {
    throw Object.assign(new Error('injected error after claim link'), {
      code: 'EIO',
    });
  };
}

// 【補足】FileHandle のプロトタイプを得るため、一時ファイルを 1 つ作って開き、すぐ閉じて削除する。
beforeAll(async () => {
  const probePath = path.join(os.tmpdir(), `qwen-fh-probe-${process.pid}`);
  writeFileSync(probePath, '');
  const probe = await fs.open(probePath, 'r');
  fileHandlePrototype = Object.getPrototypeOf(
    probe,
  ) as FileHandlePrototypeMethods;
  nativeFileHandleRead = fileHandlePrototype.read;
  nativeFileHandleStat = fileHandlePrototype.stat;
  await probe.close();
  unlinkSync(probePath);
});

// Pristine copies of the hoisted fault hooks, restored after every test.
//
// 日本語
// 巻き上げた故障注入フックの初期状態のコピー。テストごとに毎回これに戻す。
// 【補足】`{ ...hook }` は浅いコピー。`as const` で [元オブジェクト, 初期値] の組（タプル）型として扱わせる。
const faultHooks = [
  lstatFault,
  directorySyncFault,
  zeroInodeFault,
  pathZeroInodeFault,
  fsOpenTestHook,
  transitionFault,
  restoreLinkFault,
  unlinkFault,
  writeFault,
  claimInstallFault,
  readFileFault,
  descriptorReadHook,
  lockIdentityPrecisionFault,
].map((hook) => [hook, { ...hook }] as const);

// 【補足】各テスト後の後片付け: モック・spy の復元、FileHandle メソッドの復元、故障注入状態の初期化、
// デバッグログ・ランタイムディレクトリ設定のリセット、残っている子プロセスの強制終了と消滅待ち、
// 一時ディレクトリの削除。テスト間で状態が漏れると、ロックや故障注入が次のテストに影響してしまう。
afterEach(async () => {
  vi.restoreAllMocks();
  fileHandlePrototype.read = nativeFileHandleRead;
  fileHandlePrototype.stat = nativeFileHandleStat;
  for (const [hook, pristine] of faultHooks) Object.assign(hook, pristine);
  setDebugLogSession(null);
  resetDebugLoggingState();
  Storage.setRuntimeBaseDir(null);
  for (const child of children) child.kill('SIGKILL');
  await Promise.all([...children].map((child) => waitForClose(child)));
  await Promise.all(
    [...temporaryDirectories].map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
  children.clear();
  temporaryDirectories.clear();
});

// 【補足】SessionWriterLease の主要テスト群。大きく分けて次を検証する:
// - 取得: 排他（別プロセスとの競合）、stale ロックの回収、不正・非通常ファイルのロックでの安全側失敗（fail closed）
// - 外部変更の検出: トランスクリプトの差し替え・同じ長さでの上書き・切り詰め・削除・シンボリックリンク化
// - 解放: リトライ、rename/unlink の「効果後エラー」の照合、後継ロックを誤って消さないこと
// - 封印（seal）と証明付き引き継ぎ（certified takeover）、Managed スキーマ 3 の形式バージョン障壁
// - 本物の Config / SessionService と組み合わせた有効化・引き継ぎ
describe('SessionWriterLease', () => {
  // 【補足】セッション再開時、呼び出し側が渡したプレビュー（SessionService.loadSession() で事前に読んだ古い内容）
  // ではなく、リース取得後に読み直したディスク上の実際の末尾（physical tail）を正とすることを検証する。
  // 手順: (1) 2 件の記録でプレビューを作る (2) その後ファイルに 3 件目を追記（プレビューは古くなる）
  // (3) 古いプレビューを sessionData として Config を初期化 (4) 再開データの最終 UUID が 3 件目であること
  // (5) 新しいユーザー発言の parentUuid が 3 件目に繋がること (6) shutdown でロックが消えること。
  // 古いプレビューを信じると、会話の鎖が途中から分岐して 3 件目が失われる。
  it('activates a real ACP Config from the authoritative physical tail', async () => {
    const fixture = await createFixture('config-authoritative-session');
    const firstUser = record(fixture, 'user-1', null, 'user', 'start');
    const previewTail = record(
      fixture,
      'tool-tail',
      firstUser.uuid,
      'assistant',
      'tool result',
    );
    await writeTranscript(fixture, jsonl(firstUser, previewTail));
    const sessionService = sessionServiceFor(fixture);
    const stalePreview = await sessionService.loadSession(
      fixture.options.sessionId,
    );
    expect(stalePreview?.lastCompletedUuid).toBe(previewTail.uuid);

    const physicalFinal = record(
      fixture,
      'physical-final',
      previewTail.uuid,
      'assistant',
      'final answer',
    );
    await fs.writeFile(
      fixture.transcriptPath,
      jsonl(firstUser, previewTail, physicalFinal),
      'utf8',
    );
    const config = createConfig(fixture, { sessionData: stalePreview });

    await initializeConfig(config);
    expect(config.getResumedSessionData()?.lastCompletedUuid).toBe(
      physicalFinal.uuid,
    );
    const recorder = config.getChatRecordingService();
    expect(recorder).toBeDefined();
    recorder?.recordUserMessage('next');
    await recorder?.flush();

    const written = await readRecords(fixture.transcriptPath);
    expect(written.at(-1)).toMatchObject({
      type: 'user',
      parentUuid: physicalFinal.uuid,
      message: { parts: [{ text: 'next' }] },
    });

    await config.shutdown({ shutdownTelemetry: false });
    expect(config.hasSessionWriteOwnership()).toBe(false);
    await enoent(fs.lstat(fixture.lockPath));
  });

  // 【補足】Config 経由での「封印 → 証明付き引き継ぎ」の一連の流れを検証する。
  // 1 つ目の Config が closeSessionWriter({ handoff: true }) でロックを sealed（スキーマ 2）にし、
  // 2 つ目の Config が certified ポリシーで引き継いで、最後に書かれた 'handoff tail' を再開データとして読めること。
  // 1 つ目は skipSessionWriter: true で終了させ、既に手放したロックに触れないようにする。
  it('hands a real managed ACP Config to a certified replacement', async () => {
    const fixture = await createFixture('managed-config-handoff-session');
    const first = createConfig(fixture);
    first.setSessionWriterReclaimPolicy('never');
    first.setSessionWriterTakeoverPolicy('certified');
    await initializeConfig(first);
    first.getChatRecordingService()?.recordUserMessage('handoff tail');
    await first.closeSessionWriter({ handoff: true });
    expect(await readJson(fixture.lockPath)).toMatchObject({
      schema_version: 2,
      state: 'sealed',
    });

    const replacement = createConfig(fixture);
    replacement.setSessionWriterReclaimPolicy('never');
    replacement.setSessionWriterTakeoverPolicy('certified');
    await initializeConfig(replacement);
    expect(
      replacement.getResumedSessionData()?.conversation.messages.at(-1)?.message
        ?.parts,
    ).toEqual([{ text: 'handoff tail' }]);

    await first.shutdown({
      shutdownTelemetry: false,
      skipSessionWriter: true,
    });
    await replacement.shutdown({ shutdownTelemetry: false });
  });

  // 【補足】手動で付けたセッションタイトル（custom_title 記録）が巻き戻し（rewind）により現在の UUID 鎖の外に
  // 置かれていても、再開時にタイトルが復元され、次の書き込み時に鎖の末尾へタイトル記録を付け直す（re-anchor）ことを検証する。
  // これが無いと、巻き戻し後の再開でユーザーが付けたタイトルが失われる。
  it('restores and re-anchors a persisted title outside the active UUID chain', async () => {
    const fixture = await createFixture('11111111-1111-4111-8111-111111111111');
    const firstUser = record(fixture, 'user-1', null, 'user', 'start');
    const titleRecord: ChatRecord = {
      uuid: 'title-1',
      parentUuid: firstUser.uuid,
      sessionId: fixture.options.sessionId,
      timestamp: '2026-01-01T00:00:01.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: fixture.projectRoot,
      version: 'test',
      systemPayload: {
        customTitle: 'operator-title',
        titleSource: 'manual',
      },
    };
    const rewindRecord: ChatRecord = {
      uuid: 'rewind-1',
      parentUuid: firstUser.uuid,
      sessionId: fixture.options.sessionId,
      timestamp: '2026-01-01T00:00:02.000Z',
      type: 'system',
      subtype: 'rewind',
      cwd: fixture.projectRoot,
      version: 'test',
      systemPayload: { truncatedCount: 1 },
    };
    await writeTranscript(fixture, jsonl(firstUser, titleRecord, rewindRecord));
    const sessionService = sessionServiceFor(fixture);
    const preview = await sessionService.loadSession(fixture.options.sessionId);
    expect(
      preview?.conversation.messages.some(
        (message) => message.subtype === 'custom_title',
      ),
    ).toBe(false);
    expect(
      sessionService.getSessionTitleInfo(fixture.options.sessionId),
    ).toEqual({ title: 'operator-title', source: 'manual' });

    const config = createConfig(fixture, { sessionData: preview });

    await initializeConfig(config);
    const recorder = config.getChatRecordingService();
    expect(recorder?.getCurrentCustomTitle()).toBe('operator-title');
    recorder?.recordUserMessage('after rewind');
    await recorder?.flush();

    const physicalRecords = await readRecords(fixture.transcriptPath);
    expect(physicalRecords.at(-1)).toMatchObject({
      type: 'system',
      subtype: 'custom_title',
      systemPayload: {
        customTitle: 'operator-title',
        titleSource: 'manual',
      },
    });

    await config.shutdown({ shutdownTelemetry: false });
  });

  // 【補足】末尾が改行で終わらない（書き込み途中で切れた）トランスクリプトは「外部変更」扱いになる。
  // Config の初期化が失敗した際の後片付けで、そのエラー種別（Changed）が別のエラーに置き換わらないこと、
  // 所有権を持たずロックも残らないことを検証する。
  it('preserves transcript-changed during Config activation cleanup', async () => {
    const fixture = await createFixture('config-truncated-session');
    await writeTranscript(fixture, '{"truncated":true}');
    const config = createConfig(fixture);

    await expectChanged(config.initialize());
    expect(config.hasSessionWriteOwnership()).toBe(false);
    await enoent(fs.lstat(fixture.lockPath));
  });

  // 【補足】取得失敗後の後片付け（release）が失敗した場合、その失敗は確定（terminal）であり、
  // release() を何度呼んでも同じ Promise（同じ失敗）を返し、主ロックの削除を再試行しないことを検証する。
  // 2 回目の呼び出しが同一 Promise を返す（toBe）ことでメモ化（結果のキャッシュ）を確認している。
  it('keeps failed acquisition cleanup terminal without retrying the primary lock', async () => {
    const fixture = await createFixture();
    const { errors, recoveryLease, retiredPath } =
      await acquireWithBlockedRelease(fixture);
    expect(errors).toHaveLength(2);

    const firstRetry = recoveryLease.release();
    const secondRetry = recoveryLease.release();
    expect(secondRetry).toBe(firstRetry);
    await expect(firstRetry).rejects.toBe(errors[1]);
    await fs.rmdir(retiredPath);
    await fs.unlink(fixture.lockPath);
  });

  // 【補足】stale ロックを回収して取得した場合でも、失敗した後片付けを再試行しないことを検証する（上のテストの回収版）。
  it('does not retry failed cleanup after reclaiming a stale lock', async () => {
    const fixture = await createFixture();
    await crashedOwner(fixture);
    const { errors, recoveryLease, retiredPath } =
      await acquireWithBlockedRelease(fixture);

    await expect(recoveryLease.release()).rejects.toBe(errors[1]);
    await fs.rmdir(retiredPath);
    await fs.unlink(fixture.lockPath);
  });

  // 【補足】Linux ではロック記録の process_start_identity が `linux:<boot_id>:<プロセス開始 tick>` になることを確認する。
  // /proc/<pid>/stat の 22 番目のフィールド（starttime）は時計の変更に影響されないため、PID 再利用の判別に使える。
  // コマンド名（括弧内）に空白が入り得るので、最後の ')' 以降を分割している。
  itLinux('uses a clock-independent Linux process identity', async () => {
    const { lease, lockPath } = await leaseFor();
    const lockRecord = await readJson<{ process_start_identity?: string }>(
      lockPath,
    );
    const [bootId, stat] = await Promise.all([
      fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      fs.readFile(`/proc/${process.pid}/stat`, 'utf8'),
    ]);
    const startTicks = stat
      .slice(stat.lastIndexOf(')') + 1)
      .trim()
      .split(/\s+/)[19];

    expect(lockRecord.process_start_identity).toBe(
      `linux:${bootId.trim()}:${startTicks}`,
    );
    await lease.release();
  });

  // 【補足】Linux ではロック記録に PID 名前空間 ID（コンテナごとに異なる）が記録されることを確認する。
  itLinux('records the PID namespace identity on Linux', async () => {
    const { lease, lockPath } = await leaseFor();
    const lockRecord = await readJson<{ pid_namespace_id?: number }>(lockPath);
    expect(lockRecord.pid_namespace_id).toBe(
      processLiveness.readPidNamespaceId(),
    );
    await lease.release();
  });

  // 【補足】死んだ所有者のロックを回収してよいのは、同じ boot ID・同じ PID 名前空間（同じ識別ドメイン）の場合だけ。
  // 名前空間が欠けている・異なる、boot ID が異なる場合は、その PID の生死を正しく判定できないので Conflict にする。
  // 例えば別コンテナのプロセスは、こちらから見て「存在しない PID」に見えるが実際には生きている可能性がある。
  itLinux(
    'reclaims a dead writer only inside the same Linux identity domain',
    async () => {
      const reclaimable = await deadOwnerRecord();
      const reclaimed = await acquire(reclaimable.options);
      await reclaimed.release();

      const missingNamespace = await deadOwnerRecord((record) => {
        delete record['pid_namespace_id'];
      });
      await expectConflict(acquire(missingNamespace.options));

      const foreignNamespace = await deadOwnerRecord((record) => {
        record['pid_namespace_id'] = (record['pid_namespace_id'] as number) + 1;
      });
      await expectConflict(acquire(foreignNamespace.options));

      const foreignBoot = await deadOwnerRecord((record) => {
        record['process_start_identity'] =
          'linux:00000000-0000-0000-0000-000000000000:1';
      });
      await expectConflict(acquire(foreignBoot.options));
    },
  );

  // 【補足】解析できない・不完全・他 OS 形式の process_start_identity を持つ死んだ書き込み側は、回収せず隔離（fence）する。
  // itLinux.each は表形式パラメータテスト。各行の [ラベル, 識別子を返す関数] がテスト名の %s と引数に入る。
  itLinux.each([
    ['an unparseable identity', () => 'linux:zz'],
    [
      'an identity truncated before the start ticks',
      () => `linux:${processLiveness.readLocalBootId()}`,
    ],
    [
      'a darwin identity read by a Linux reader',
      () => 'darwin:Tue Sep 1 00:00:00 2026',
    ],
    [
      'a win32 identity read by a Linux reader',
      () => 'win32:638000000000000000',
    ],
  ])('fences a dead writer carrying %s', async (_label, identity) => {
    const fenced = await deadOwnerRecord((record) => {
      record['process_start_identity'] = identity();
    });
    await expectConflict(acquire(fenced.options));
  });

  // 【補足】自分側の boot ID や PID 名前空間 ID が読めない（null）場合も、判定不能として回収しないことを検証する。
  // vi.spyOn(...).mockReturnValue(null) で process-liveness.ts の関数を差し替えている。
  itLinux(
    'fences a dead writer when the local identity domain is indeterminate',
    async () => {
      const bootFenced = await deadOwnerRecord();
      vi.spyOn(processLiveness, 'readLocalBootId').mockReturnValue(null);
      await expectConflict(acquire(bootFenced.options));
      vi.restoreAllMocks();

      const namespaceFenced = await deadOwnerRecord();
      vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(null);
      await expectConflict(acquire(namespaceFenced.options));
    },
  );

  // 【補足】macOS ではプロセス開始時刻を文字列で記録するため、タイムゾーンが違うプロセス同士で
  // 同じ時刻が別表記になり「別プロセス（PID 再利用）」と誤判定して、生きている所有者のロックを奪う危険がある。
  // TZ を変えた 2 つの子プロセスで、そうならない（Conflict になる）ことを検証する。
  it.runIf(process.platform === 'darwin')(
    'does not reclaim a live Darwin owner across different time zones',
    async () => {
      const { options } = await createFixture();
      const owner = startLeaseProcess({ TZ: 'Pacific/Honolulu' });
      const contender = startLeaseProcess({ TZ: 'Asia/Shanghai' });
      await childOk(owner, { type: 'acquire', options });

      expect(
        await requestChild(contender, { type: 'acquire', options }),
      ).toMatchObject({ ok: false, errorKind: 'session_writer_conflict' });
      await childOk(owner, { type: 'release' });
    },
  );

  // 【補足】基本動作: 別プロセスが保持中なら Conflict。そのプロセスが SIGKILL で死ねば stale ロックを回収して取得できる。
  it('rejects a second process and reclaims its lock after SIGKILL', async () => {
    const fixture = await createFixture();
    const child = startLeaseProcess();
    await childOk(child, { type: 'acquire', options: fixture.options });

    await expectConflict(acquire(fixture.options));

    child.kill('SIGKILL');
    await waitForClose(child);
    const replacement = await acquire(fixture.options);
    await replacement.release();
  });

  // 【補足】process.kill(pid, 0) による生存確認が EIO 等で判定不能なら、回収せず Conflict にする（fail closed: 安全側に失敗）。
  // 解放後にロック記録を書き戻すことで「自分の PID の古いロック」を作り、kill の spy で判定不能にしている。
  it('fails closed when process liveness cannot be determined', async () => {
    const { fixture, lease, lockPath } = await leaseFor();
    const lockRecord = await fs.readFile(lockPath, 'utf8');
    await lease.release();
    await fs.writeFile(lockPath, lockRecord);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('probe unavailable'), { code: 'EIO' });
    });

    try {
      await expectConflict(acquire(fixture.options));
    } finally {
      killSpy.mockRestore();
      await fs.unlink(lockPath).catch(() => {});
    }
  });

  // 【補足】外部変更の 2 種類を区別して検出することを検証する。
  // 1. トランスクリプトへの外部追記 → assertOwnedAndUnchanged() が Changed（ロックはまだ自分のものなので
  //    assertCleanupOwned() は成功する）。
  // 2. ロックファイルの削除・別内容での再作成 → 所有権を失ったとして Lost。release() も Lost で失敗し、
  //    他者のロック（replacement）を消さずに残す。
  // assertCleanupOwned() は同期版の軽い確認（後片付けしてよいか）、assertOwnedAndUnchanged() は非同期で
  // トランスクリプトの内容まで確認する完全版。
  it('detects external transcript and lock changes', async () => {
    const { fixture, lease, lockPath } = await seededLease();

    await fs.appendFile(fixture.transcriptPath, '{"external":true}\n');
    expect(() => lease.assertCleanupOwned()).not.toThrow();
    await expectChanged(lease.assertOwnedAndUnchanged());

    await fs.unlink(lockPath);
    await fs.writeFile(lockPath, '{"replacement":true}');
    expect(() => lease.assertCleanupOwned()).toThrow(SessionWriterLostError);
    await expectLost(lease.assertOwnedAndUnchanged());
    await expectLost(lease.release());
    await expectFile(lockPath, '{"replacement":true}');
  });

  // 【補足】中身が 1 バイトも違わないロックファイルでも、rename で原子的に差し替えられたら（inode が変わる）
  // 「別物」として Lost にすることを検証する。内容比較だけでは他プロセスの再取得を見逃すため、inode で同一性を見る。
  itPosix(
    'rejects a byte-identical atomic replacement during cleanup',
    async () => {
      const { lease, lockPath } = await leaseFor();
      const replacementPath = `${lockPath}.replacement`;
      const lockRecord = await fs.readFile(lockPath, 'utf8');
      await fs.writeFile(replacementPath, lockRecord);
      await fs.rename(replacementPath, lockPath);

      expect(() => lease.assertCleanupOwned()).toThrow(SessionWriterLostError);
      await expectLost(lease.release());
    },
  );

  // 【補足】非同期でロックを読んでいる最中（readFile 完了直後）に同一内容のファイルへ差し替えられても検出できることを検証する。
  itPosix(
    'rejects a byte-identical replacement during an asynchronous ownership read',
    async () => {
      const { lease, lockPath } = await leaseFor();
      const replacementPath = `${lockPath}.replacement`;
      await fs.writeFile(replacementPath, await fs.readFile(lockPath, 'utf8'));
      readFileFault.path = lockPath;
      readFileFault.triggerCall = 1;
      readFileFault.afterRead = () => fs.rename(replacementPath, lockPath);

      await expectLost(lease.assertOwnedAndUnchanged());
      await expectLost(lease.release());
    },
  );

  // 【補足】inode 番号が 2^53 を超えると Number では隣接値を区別できない。lockIdentityPrecisionFault で
  // ino を 2^53 → 2^53+1 に変えても、BigInt で比較していれば置き換えを Lost として検出できることを検証する。
  it('compares lock identities without losing large inode precision', async () => {
    const fixture = await createFixture();
    const { lockPath } = fixture;
    lockIdentityPrecisionFault.path = lockPath;
    const lease = await acquire(fixture.options);
    lockIdentityPrecisionFault.replaced = true;

    expect(() => lease.assertCleanupOwned()).toThrow(SessionWriterLostError);
    await expectLost(lease.release());
  });

  // 【補足】同期の所有権確認中（ファイル記述子経由で内容を読んだ直後）にロックが差し替えられるケース。
  // 読み込み後にパス側の同一性を再確認していることを検証する。
  itPosix(
    'rejects a lock replaced while cleanup ownership is being verified',
    async () => {
      const { lease, lockPath } = await leaseFor();
      const replacementPath = `${lockPath}.replacement`;
      writeFileSync(replacementPath, readFileSync(lockPath));
      descriptorReadHook.afterRead = () => {
        renameSync(replacementPath, lockPath);
      };

      expect(() => lease.assertCleanupOwned()).toThrow(SessionWriterLostError);
      await expectLost(lease.release());
    },
  );

  // 【補足】取得の最終段階（onOwnershipAcquired 直後の確認）でロックが同一内容のファイルに差し替えられたら、
  // 取得自体を Unavailable で失敗させる。
  itPosix(
    'rejects a byte-identical atomic replacement during acquisition',
    async () => {
      const fixture = await createFixture();
      const { lockPath } = fixture;
      const replacementPath = `${lockPath}.replacement`;

      await expectUnavailable(
        acquire({
          ...fixture.options,
          onOwnershipAcquired: () => {
            writeFileSync(replacementPath, readFileSync(lockPath));
            renameSync(replacementPath, lockPath);
          },
        }),
      );
      await fs.unlink(lockPath);
    },
  );

  // 【補足】ロックファイルがシンボリックリンクに置き換えられたら、リンク先の内容が同じでも Lost にする。
  itPosix('rejects a symlinked cleanup lock', async () => {
    const { lease, lockPath } = await leaseFor();
    const targetPath = `${lockPath}.replacement`;
    const lockRecord = await fs.readFile(lockPath, 'utf8');
    await fs.writeFile(targetPath, lockRecord);
    await fs.unlink(lockPath);
    await fs.symlink(targetPath, lockPath);

    expect(() => lease.assertCleanupOwned()).toThrow(SessionWriterLostError);
    await expectLost(lease.release());
    await fs.unlink(lockPath);
    await fs.unlink(targetPath);
  });

  // Needs permission bits to bind: root with its DAC capabilities reads the
  // mode-000 lock anyway, and Windows ignores the mode.
  //
  // 日本語
  // パーミッションビットが効く環境でしか成立しない。root は DAC 権限（任意アクセス制御を無視できる権限）により
  // mode 000 のロックでも読めてしまい、Windows はモードを無視する。
  // 【補足】読めない自分のロックは「所有権を検証できない」= Unavailable に分類されることを検証する。
  it.skipIf(!arePermissionBitsEnforced())(
    'classifies an unreadable owned lock as unavailable',
    async () => {
      const { lease, lockPath } = await leaseFor();
      await fs.chmod(lockPath, 0o000);

      try {
        await expectUnavailable(lease.assertOwnedAndUnchanged());
      } finally {
        await fs.chmod(lockPath, 0o600);
        await lease.release();
      }
    },
  );

  // 【補足】JSON として解釈できないロックがあれば、誰のものか分からないので取得を Unavailable で拒否する（安全側）。
  it('fails closed on a malformed lock', async () => {
    const fixture = await createFixture();
    const { lockPath } = fixture;
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, 'not-json');

    await expectUnavailable(acquire(fixture.options));
  });

  // 【補足】取得失敗時、公開されるエラー（種別・メッセージ）は変えずに、デバッグログ（QWEN_DEBUG_LOG_FILE 有効時）
  // にだけ詳細な診断（段階・ロックのパス・復旧手順ドキュメントへの案内・原因）を書くことを検証する。
  // ログは非同期に書かれるので vi.waitFor() で出現するまで待つ。finally で環境変数等を必ず元に戻す。
  it('logs acquisition diagnostics without changing the public error', async () => {
    const fixture = await createFixture('diagnostic-session');
    const { lockPath } = fixture;
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, 'not-json');
    const previousDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    Storage.setRuntimeBaseDir(fixture.runtimeBaseDir);
    resetDebugLoggingState();
    setDebugLogSession({
      getSessionId: () => fixture.options.sessionId,
    });

    try {
      let failure: unknown;
      try {
        await acquire(fixture.options);
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({
        errorKind: 'session_writer_unavailable',
        message: 'Session write ownership could not be verified.',
      });

      await vi.waitFor(async () => {
        const log = await fs.readFile(
          Storage.getDebugLogPath(fixture.options.sessionId),
          'utf8',
        );
        expect(log).toContain(
          'stage=acquire errorKind=session_writer_unavailable',
        );
        expect(log).toContain(`lockPath=${JSON.stringify(lockPath)}`);
        expect(log).toContain('it does not prove that a writer is still alive');
        expect(log).toContain('docs/users/conversations-recovery.md');
        expect(log).toContain(
          'cause=Error: Existing session writer lock is malformed',
        );
      });
    } finally {
      setDebugLogSession(null);
      resetDebugLoggingState();
      Storage.setRuntimeBaseDir(null);
      if (previousDebugLogFile === undefined) {
        delete process.env['QWEN_DEBUG_LOG_FILE'];
      } else {
        process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFile;
      }
    }
  });

  // 【補足】ロックのパスにディレクトリ等の通常ファイル以外があれば Unavailable で拒否する。
  it('fails closed on a non-regular lock', async () => {
    const fixture = await createFixture();
    const { lockPath } = fixture;
    await fs.mkdir(lockPath, { recursive: true });

    await expectUnavailable(acquire(fixture.options));
  });

  // 【補足】末尾の行が途中で切れたトランスクリプト（クラッシュ中の書き込み等）では取得を Changed で拒否し、
  // ロックファイルを残さない（後片付けまで完了している）ことを検証する。
  it('fails closed on a truncated transcript tail', async () => {
    const fixture = await createFixture();
    await writeTranscript(fixture, '{"complete":true}\n{"partial":');

    await expectChanged(acquire(fixture.options));
    await enoent(fs.access(fixture.lockPath));
  });

  // 【補足】封印（sealForHandoff）の直前にトランスクリプトがリンク先の無いシンボリックリンクになっていたら、
  // 封印を Unavailable で拒否し、ロックは active のまま、claim ファイルも残さないことを検証する。
  it('rejects a dangling transcript symlink introduced before sealing', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'dangling-seal-session',
    );
    const activeRaw = await fs.readFile(lockPath, 'utf8');
    await fs.mkdir(path.dirname(fixture.transcriptPath), { recursive: true });
    await fs.symlink(
      `${fixture.transcriptPath}.missing`,
      fixture.transcriptPath,
    );

    await expectUnavailable(lease.sealForHandoff());
    await expectFile(lockPath, activeRaw);
    await enoent(fs.lstat(`${lockPath}.claim`));
  });

  // 【補足】封印後、引き継ぎの前にトランスクリプトが壊れたシンボリックリンクになっていたら、
  // 証明付き引き継ぎを拒否し、封印済みロックはそのまま、claim も残さないことを検証する。
  it('rejects a dangling transcript symlink before certified takeover', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'dangling-takeover-session',
    );
    await lease.sealForHandoff();
    const sealedRaw = await fs.readFile(lockPath, 'utf8');
    await fs.mkdir(path.dirname(fixture.transcriptPath), { recursive: true });
    await fs.symlink(
      `${fixture.transcriptPath}.missing`,
      fixture.transcriptPath,
    );

    await expectUnavailable(acquire(certified(fixture)));
    await expectFile(lockPath, sealedRaw);
    await enoent(fs.lstat(`${lockPath}.claim`));
  });

  // 【補足】同じ長さの別内容に rename で原子的に置き換えられた場合（サイズだけでは検出不可）も、
  // inode とハッシュの照合で Changed を検出することを検証する。
  it('detects an equal-length atomic transcript replacement', async () => {
    const { fixture, lease } = await leaseFor(undefined, '{"a":1}\n');
    const replacement = `${fixture.transcriptPath}.replacement`;
    await fs.writeFile(replacement, '{"b":2}\n');
    await fs.rename(replacement, fixture.transcriptPath);

    await expectChanged(lease.assertOwnedAndUnchanged());
    await lease.release();
  });

  // 【補足】chmod（同じモード）や utimes で mtime を元に戻すなど、内容が変わらずタイムスタンプだけが変わった場合は、
  // ハッシュを再計算して内容が同じなら「変更なし」として受け入れ（reconcile）、そのまま追記できることを検証する。
  // メタデータ変更だけで毎回 Changed にすると、バックアップツール等の無害な操作で書き込めなくなる。
  itPosix(
    'reconciles timestamp-only metadata changes before appending',
    async () => {
      const { fixture, lease } = await seededLease();
      const initial = await fs.stat(fixture.transcriptPath);

      const afterChmod = await withObservedTimestampDrift(
        fixture.transcriptPath,
        () => fs.chmod(fixture.transcriptPath, initial.mode),
      );
      expect(afterChmod.ctimeMs).not.toBe(initial.ctimeMs);
      await expectOk(lease.assertOwnedAndUnchanged());

      await fs.utimes(
        fixture.transcriptPath,
        afterChmod.atime,
        afterChmod.mtime,
      );
      await expectOk(lease.assertOwnedAndUnchanged());
      await expectOk(lease.appendJsonLine({ afterMetadataChange: true }));
      await expectFile(
        fixture.transcriptPath,
        '{"seed":true}\n{"afterMetadataChange":true}\n',
      );
      await lease.release();
    },
  );

  // 【補足】同じ所有者への chown（ctime だけ変わる）も無害な変更として受け入れることを検証する（Linux のみ）。
  itLinux('reconciles a same-owner chown', async () => {
    const { fixture, lease } = await seededLease();
    const initial = await fs.stat(fixture.transcriptPath);

    const afterChown = await withObservedTimestampDrift(
      fixture.transcriptPath,
      () => fs.chown(fixture.transcriptPath, initial.uid, initial.gid),
    );
    expect(afterChown.ctimeMs).not.toBe(initial.ctimeMs);
    await expectOk(lease.assertOwnedAndUnchanged());
    await lease.release();
  });

  // 【補足】同じ長さで内容を上書きし、mtime を元の値に戻す「偽装」をされても、ctime の変化を手掛かりに
  // 内容を再ハッシュして Changed を検出することを検証する。mtime だけを信じる実装だと見逃す。
  it('detects an equal-length in-place overwrite with restored mtime', async () => {
    const fixture = await createFixture();
    const anchoredTime = new Date('2024-01-02T03:04:05.000Z');
    await writeTranscript(fixture, SEED);
    await fs.utimes(fixture.transcriptPath, anchoredTime, anchoredTime);
    const lease = await acquire(fixture.options);

    await withObservedTimestampDrift(fixture.transcriptPath, async () => {
      await fs.writeFile(fixture.transcriptPath, '{"sEEd":true}\n');
      await fs.utimes(fixture.transcriptPath, anchoredTime, anchoredTime);
    });
    await expectChanged(lease.assertOwnedAndUnchanged());
    await lease.release();
  });

  // 【補足】タイムスタンプだけでなく、実際のパーミッション変更（グループ読み取りビットの反転）や
  // ハードリンクの追加（リンク数 nlink の変化）は「外部変更」として Changed にすることを検証する。
  // ハードリンクがあると別名経由で内容を書き換えられるため、無害とはみなさない。
  itPosix('rejects actual permission and hard-link changes', async () => {
    const { fixture, lease } = await seededLease();
    const initial = await fs.stat(fixture.transcriptPath);

    await fs.chmod(fixture.transcriptPath, initial.mode ^ 0o040);
    await expectChanged(lease.assertOwnedAndUnchanged());
    await fs.chmod(fixture.transcriptPath, initial.mode);
    await lease.release();

    const linkLease = await acquire(fixture.options);
    const linkPath = `${fixture.transcriptPath}.link`;
    await fs.link(fixture.transcriptPath, linkPath);
    await expectChanged(linkLease.assertOwnedAndUnchanged());
    await fs.unlink(linkPath);
    await linkLease.release();
  });

  // 【補足】root で実行したときだけ可能な、ファイル所有者（uid）の実際の変更を Changed として検出することを検証する。
  it.runIf(process.getuid?.() === 0)(
    'rejects an actual owner change',
    async () => {
      const { fixture, lease } = await seededLease();
      const initial = await fs.stat(fixture.transcriptPath);
      const changedUid = initial.uid === 0 ? 1 : 0;

      try {
        await fs.chown(fixture.transcriptPath, changedUid, initial.gid);
        await expectChanged(lease.assertOwnedAndUnchanged());
      } finally {
        await fs.chown(fixture.transcriptPath, initial.uid, initial.gid);
        await lease.release();
      }
    },
  );

  // 【補足】トランスクリプトが「読めないファイルへのシンボリックリンク」に置き換えられた場合、
  // 読み取り権限エラー（Unavailable）ではなく Changed に分類されることを検証する（差し替え自体が外部変更のため）。
  itPosix(
    'classifies an unreadable transcript symlink replacement as changed',
    async () => {
      const { fixture, lease } = await seededLease();
      const originalPath = `${fixture.transcriptPath}.original`;
      const initialMode = (await fs.stat(fixture.transcriptPath)).mode;
      await fs.rename(fixture.transcriptPath, originalPath);
      await fs.chmod(originalPath, 0);
      await fs.symlink(originalPath, fixture.transcriptPath);

      try {
        await expectChanged(lease.assertOwnedAndUnchanged());
      } finally {
        await fs.unlink(fixture.transcriptPath);
        await fs.chmod(originalPath, initialMode);
        await fs.rename(originalPath, fixture.transcriptPath);
        await lease.release();
      }
    },
  );

  // 【補足】検査（stat）から open までの間にシンボリックリンクへ差し替えられても辿らない（TOCTOU 対策）ことを、
  // 読み取り用 open と追記用 open（O_APPEND 付き）のそれぞれで検証する。
  itPosix(
    'does not follow a symlink installed between transcript inspection and open',
    () =>
      expectSymlinkOpenRace(
        () => true,
        (lease) => lease.assertOwnedAndUnchanged(),
      ),
  );

  itPosix(
    'does not follow a symlink installed between transcript inspection and append open',
    () =>
      expectSymlinkOpenRace(
        (flags) => flags !== undefined && (flags & fsConstants.O_APPEND) !== 0,
        (lease) => lease.appendJsonLine({ appended: true }),
      ),
  );

  // 【補足】トランスクリプトが FIFO（名前付きパイプ）に置き換えられた場合、書き込み側の相手（peer）がいなくても
  // open で固まらず（O_NONBLOCK）、Changed を返すことを検証する。固まるとプロセスがハングする。
  itPosix(
    'classifies a transcript FIFO replacement as changed without a peer',
    async () => {
      const { fixture, lease } = await seededLease();
      const originalPath = `${fixture.transcriptPath}.original`;
      await fs.rename(fixture.transcriptPath, originalPath);
      execFileSync('mkfifo', [fixture.transcriptPath]);

      try {
        await expectChanged(lease.assertOwnedAndUnchanged());
      } finally {
        await fs.unlink(fixture.transcriptPath);
        await fs.rename(originalPath, fixture.transcriptPath);
        await lease.release();
      }
    },
  );

  // 【補足】トランスクリプトが削除されたら Changed にする。
  it('classifies transcript deletion as changed', async () => {
    const { fixture, lease } = await seededLease();
    await fs.unlink(fixture.transcriptPath);

    await expectChanged(lease.assertOwnedAndUnchanged());
    await lease.release();
  });

  // 【補足】inode 番号を返さない（ino=0）ファイルシステムでは同一性を検証できないので、新規セッションでも
  // 書き込む前に IdentityUnavailable で拒否し、トランスクリプトを作らないことを検証する。
  it('rejects a new session up front when the filesystem cannot number inodes', async () => {
    const fixture = await createFixture();
    // Brand-new session: the transcript file does not exist yet, so the
    // probe stands in for it with the nearest existing ancestor directory.
    //
    // 日本語
    // 新規セッションではトランスクリプトファイルがまだ存在しないので、検査（probe）は代わりに
    // 最も近い既存の祖先ディレクトリで行われる。
    await fs.mkdir(path.dirname(fixture.transcriptPath), { recursive: true });
    zeroInodeFault.underRoot = fixture.runtimeBaseDir;

    await expectIdentityUnavailable(acquire(fixture.options));
    await enoent(fs.access(fixture.transcriptPath));
  });

  // 【補足】トランスクリプトの親ディレクトリ（chats/）がまだ無くても、通常どおり取得でき、追記時に作られることを検証する。
  it('acquires normally when the transcript directory does not exist yet', async () => {
    const { fixture, lease } = await leaseFor();
    await lease.appendJsonLine({ hello: 'world' });
    await lease.release();

    await expectFile(fixture.transcriptPath, '{"hello":"world"}\n');
  });

  // 【補足】既存のトランスクリプトの inode が検証できない場合も取得前に拒否し、ファイルの内容を変えないことを検証する。
  it('rejects a transcript with an unverifiable inode before writing', async () => {
    const fixture = await createFixture();
    await writeTranscript(fixture, SEED);
    zeroInodeFault.underRoot = fixture.runtimeBaseDir;
    const stat = afterHandleStat((result) =>
      Object.defineProperty(result, 'ino', { value: 0 }),
    );

    await restoreAfter(stat, undefined, async () => {
      await expectIdentityUnavailable(acquire(fixture.options));
      await expectFile(fixture.transcriptPath, SEED);
    });
  });

  // 【補足】expectHandleStatRace を使い、ハンドル stat とパス stat の間でサイズが変わる / 同じ長さで上書きされる
  // 競合を検出できることを検証する。
  it('detects a size change between handle and path stat', () =>
    expectHandleStatRace((transcriptPath) =>
      appendFileSync(transcriptPath, '{"external":true}\n'),
    ));

  it('detects an equal-length overwrite between handle and path stat', () =>
    expectHandleStatRace((transcriptPath, initial) => {
      writeFileSync(transcriptPath, '{"sEEd":true}\n');
      utimesSync(
        transcriptPath,
        initial.atime,
        new Date(initial.mtimeMs + 10_000),
      );
    }));

  // 【補足】性能面の検証: 自分自身の追記（appendJsonLine）では、全内容の再読み込み（ハッシュの再計算）を行わないこと。
  // 追記した内容から増分でハッシュを更新しているため、取得時の読み込み回数から増えないことを確認する。
  // 毎回全体を読み直すと、長いセッションほど書き込みが遅くなる。
  it('does not rescan the transcript on ordinary appends', async () => {
    const fixture = await createFixture();
    await writeTranscript(fixture, SEED);
    const read = vi.spyOn(fileHandlePrototype, 'read');

    await restoreAfter(read, undefined, async () => {
      const lease = await acquire(fixture.options);
      const baselineReads = read.mock.calls.filter(
        (call) => (positionalReadLength(call) ?? 0) > 1,
      ).length;
      expect(baselineReads).toBeGreaterThan(0);

      await lease.appendJsonLine({ first: true });
      await lease.appendJsonLine({ second: true });
      expect(
        read.mock.calls.filter((call) => (positionalReadLength(call) ?? 0) > 1),
      ).toHaveLength(baselineReads);
      await lease.release();
    });
  });

  // 【補足】read() が要求より短いバイト数しか返さない（ショートリード）ことは通常ファイルでも起こり得る。
  // 2MiB のファイルで 1 回目の 1MiB 読み込みを半分に縮めても、続きを読み進めて正しくハッシュを完成させることを検証する
  // （読み込み回数は 0.5MiB + 1MiB + 0.5MiB の 3 回）。ショートリードを EOF と誤解すると誤った Changed になる。
  it('continues hashing after a short regular-file read', async () => {
    const transcript = Buffer.alloc(2 * 1024 * 1024, 0x20);
    transcript[transcript.byteLength - 1] = 0x0a;
    const { fixture, lease } = await leaseFor(undefined, transcript);
    await bumpMtime(fixture.transcriptPath, 1000);
    let shortened = false;
    let hashReads = 0;
    const read = vi
      .spyOn(fileHandlePrototype, 'read')
      .mockImplementation(async function (this: fs.FileHandle, ...args) {
        const requestedLength = positionalReadLength(args);
        if ((requestedLength ?? 0) > 1) hashReads++;
        if (!shortened && requestedLength === 1024 * 1024) {
          shortened = true;
          const [buffer, offset, length, position] = args as unknown as [
            Buffer,
            number,
            number,
            number,
          ];
          return (
            nativeFileHandleRead as unknown as (
              buffer: Buffer,
              offset: number,
              length: number,
              position: number,
            ) => Promise<{ bytesRead: number; buffer: Buffer }>
          ).call(this, buffer, offset, Math.floor(length / 2), position);
        }
        return nativeFileHandleRead.apply(this, args);
      });

    await restoreAfter(read, lease, async () => {
      await expectOk(lease.assertOwnedAndUnchanged());
      expect(shortened).toBe(true);
      expect(hashReads).toBe(3);
    });
  });

  // 【補足】内容の検証中（読み込み後）に mtime が変わったら、その走査結果を信用せずもう一度読み直す（計 2 回）ことを検証する。
  // 内容が同じなら最終的に成功する。
  it('retries a timestamp change during content verification', async () => {
    const { fixture, lease } = await seededLease();
    const initial = await bumpMtime(fixture.transcriptPath, 500);
    let fullReads = 0;
    const read = afterHandleRead(async (args) => {
      if ((positionalReadLength(args) ?? 0) > 1 && ++fullReads === 1) {
        await shiftMtime(fixture.transcriptPath, initial, 1_000);
      }
    });

    await restoreAfter(read, lease, async () => {
      await expectOk(lease.assertOwnedAndUnchanged());
      expect(fullReads).toBe(2);
    });
  });

  // 【補足】空だったトランスクリプトがリトライの間に大きくなった場合、ハッシュ用バッファを新しいサイズに合わせて
  // 確保し直し、正しく検証して取得できることを検証する。stat 呼び出しの回数に応じて変更を差し込んでいる
  // （2 回目の後に mtime をずらして再走査させ、3 回目の前に内容を書き込む）。
  it('resizes the hash buffer when an empty transcript grows between retries', async () => {
    const fixture = await createFixture();
    await writeTranscript(fixture, '');
    const initial = await fs.stat(fixture.transcriptPath);
    let statCalls = 0;
    let lease: SessionWriterLease | undefined;
    const stat = vi
      .spyOn(fileHandlePrototype, 'stat')
      .mockImplementation(async function (this: fs.FileHandle, ...args) {
        const call = ++statCalls;
        if (call === 3) {
          await fs.writeFile(fixture.transcriptPath, SEED);
        }
        const result = await nativeFileHandleStat.apply(this, args);
        if (call === 2) {
          await shiftMtime(fixture.transcriptPath, initial, 1_000);
        }
        return result;
      });

    try {
      lease = await acquire(fixture.options);
      expect(statCalls).toBeGreaterThanOrEqual(4);
      await expectFile(fixture.transcriptPath, SEED);
    } finally {
      stat.mockRestore();
      await lease?.release();
    }
  });

  // 【補足】既に読み終えた先頭部分（prefix）が読み込み中に書き換えられた場合、再走査して安定した結果を要求し、
  // 内容が実際に変わっていれば Changed を返すことを検証する（走査開始が 2 回）。
  it('requires a stable scan when an already-read prefix changes', async () => {
    const transcript = Buffer.alloc(2 * 1024 * 1024, 0x20);
    transcript[transcript.byteLength - 1] = 0x0a;
    const { fixture, lease } = await leaseFor(undefined, transcript);
    await bumpMtime(fixture.transcriptPath, 1_000);
    let injected = false;
    let scanStarts = 0;
    const read = afterHandleRead(async (values) => {
      if ((positionalReadLength(values) ?? 0) > 1 && values[3] === 0) {
        scanStarts++;
      }
      if (!injected && values[2] === 1024 * 1024 && values[3] === 0) {
        injected = true;
        const mutator = await fs.open(fixture.transcriptPath, 'r+');
        try {
          await mutator.write(Buffer.from('!'), 0, 1, 0);
          await mutator.sync();
        } finally {
          await mutator.close();
        }
      }
    });

    await restoreAfter(read, lease, async () => {
      await expectChanged(lease.assertOwnedAndUnchanged());
      expect(injected).toBe(true);
      expect(scanStarts).toBe(2);
    });
  });

  // 【補足】タイムスタンプが読むたびに変わり続ける場合、無限にリトライせず最大 3 回で打ち切って
  // Unavailable を返すこと（有界な失敗: bounded failure）を検証する。
  it('fails bounded when transcript timestamps never stabilize', async () => {
    const { fixture, lease } = await seededLease();
    const initial = await bumpMtime(fixture.transcriptPath, 500);
    let fullReads = 0;
    const read = afterHandleRead(async (args) => {
      if ((positionalReadLength(args) ?? 0) > 1) {
        fullReads++;
        await shiftMtime(fixture.transcriptPath, initial, fullReads * 1_000);
      }
    });

    await restoreAfter(read, lease, async () => {
      await expectUnavailable(lease.assertOwnedAndUnchanged());
      expect(fullReads).toBe(3);
    });
  });

  // 【補足】以下 4 件は expectContentReadRace を使い、内容検証の読み込み直後に
  // rename による原子的差し替え / 切り詰め / 削除 / ロックの乗っ取り（Lost）が起きても検出できることを検証する。
  it.skipIf(process.platform === 'win32')(
    'detects an atomic replacement during content verification',
    async () => {
      const { fixture, lease } = await seededLease();
      await bumpMtime(fixture.transcriptPath, 1000);
      const replacement = `${fixture.transcriptPath}.replacement`;
      await fs.writeFile(replacement, '{"sEEd":true}\n');
      await expectContentReadRace(lease, () =>
        fs.rename(replacement, fixture.transcriptPath),
      );
    },
  );

  it('detects truncation during content verification', async () => {
    const { fixture, lease } = await seededLease();
    await bumpMtime(fixture.transcriptPath, 1000);
    await expectContentReadRace(lease, () =>
      fs.truncate(fixture.transcriptPath, 0),
    );
  });

  it('detects deletion during content verification', async () => {
    const { fixture, lease } = await seededLease();
    await bumpMtime(fixture.transcriptPath, 1000);
    await expectContentReadRace(lease, () => fs.unlink(fixture.transcriptPath));
  });

  it('detects owner loss during content verification', async () => {
    const { fixture, lease, lockPath } = await seededLease();
    await bumpMtime(fixture.transcriptPath, 1000);
    await expectContentReadRace(
      lease,
      () => fs.writeFile(lockPath, '{"successor":true}\n'),
      expectLost,
      () => fs.unlink(lockPath),
    );
  });

  // 【補足】追記処理の「障壁（barrier: 書き込み前の検証）」と「追記用ハンドルの stat」の間に mtime だけが変わっても、
  // 内容が同じなら受け入れて追記を完了することを検証する（2 回目のハンドル stat で mtime をずらす）。
  itPosix(
    'reconciles metadata touched between the barrier and append handle stat',
    async () => {
      const { fixture, lease } = await seededLease();
      const initial = await fs.stat(fixture.transcriptPath);
      let statCalls = 0;
      let injectedMtimeMs: number | undefined;
      const stat = vi
        .spyOn(fileHandlePrototype, 'stat')
        .mockImplementation(async function (this: fs.FileHandle, ...args) {
          statCalls++;
          if (statCalls === 2) {
            await shiftMtime(fixture.transcriptPath, initial, 1000);
            injectedMtimeMs = (await fs.stat(fixture.transcriptPath)).mtimeMs;
          }
          return nativeFileHandleStat.apply(this, args);
        });

      await restoreAfter(stat, lease, async () => {
        await expectOk(lease.appendJsonLine({ afterMetadataRace: true }));
        expect(injectedMtimeMs).not.toBe(initial.mtimeMs);
        await expectFile(
          fixture.transcriptPath,
          '{"seed":true}\n{"afterMetadataRace":true}\n',
        );
      });
    },
  );

  // 【補足】追記後の検証（post-write validation）が失敗したら、追記内容を反映した新しいハッシュ（候補ダイジェスト）を
  // 確定させないことを検証する。手順:
  // 1. 追記後のハンドル stat でサイズを +1 に偽装 → 検証失敗で Changed
  // 2. トランスクリプトを元の SEED に戻すと、記録済みのハッシュ（SEED のまま）と一致するので再び成功する
  // 候補ダイジェストを確定してしまうと、ここで不一致となり以後一切書けなくなる。
  it('does not commit a candidate digest after post-write validation fails', async () => {
    const { fixture, lease } = await seededLease();
    let invalidated = false;
    const stat = afterHandleStat((result) => {
      if (
        !invalidated &&
        typeof result.size === 'number' &&
        result.size > Buffer.byteLength(SEED)
      ) {
        invalidated = true;
        Object.defineProperty(result, 'size', { value: result.size + 1 });
      }
    });

    await restoreAfter(stat, undefined, async () => {
      await expectChanged(lease.appendJsonLine({ rejected: true }));
      expect(invalidated).toBe(true);
    });

    await fs.writeFile(fixture.transcriptPath, SEED);
    await expectOk(lease.assertOwnedAndUnchanged());
    await expectOk(lease.appendJsonLine({ accepted: true }));
    await expectFile(fixture.transcriptPath, `${SEED}{"accepted":true}\n`);
    await lease.release();
  });

  // 【補足】追記後のハンドル stat の直後に、同じ長さで既存内容を書き換えられた場合も検出することを検証する。
  it('detects an equal-length overwrite after the post-write handle stat', async () => {
    const { fixture, lease } = await seededLease();
    let overwritten = false;
    const stat = afterHandleStat((result) => {
      if (!overwritten && result.size > Buffer.byteLength(SEED)) {
        overwritten = true;
        const transcript = readFileSync(fixture.transcriptPath, 'utf8');
        writeFileSync(
          fixture.transcriptPath,
          transcript.replace('"seed"', '"sEEd"'),
        );
        utimesSync(
          fixture.transcriptPath,
          result.atime,
          new Date(Number(result.mtimeMs) + 10_000),
        );
      }
    });

    await restoreAfter(stat, lease, async () => {
      await expectChanged(lease.appendJsonLine({ afterPostWrite: true }));
      expect(overwritten).toBe(true);
    });
  });

  // 【補足】追記後に末尾 1 バイト（改行確認用）を読む処理の最中に、同じ長さの上書きをされた場合も検出することを検証する。
  it('detects an equal-length overwrite during the post-write tail read', async () => {
    const { fixture, lease } = await seededLease();
    let overwritten = false;
    const read = afterHandleRead((args) => {
      if (
        !overwritten &&
        positionalReadLength(args) === 1 &&
        readFileSync(fixture.transcriptPath).byteLength >
          Buffer.byteLength(SEED)
      ) {
        overwritten = true;
        const transcript = readFileSync(fixture.transcriptPath, 'utf8');
        writeFileSync(
          fixture.transcriptPath,
          transcript.replace('"seed"', '"sEEd"'),
        );
        const current = statSync(fixture.transcriptPath);
        utimesSync(
          fixture.transcriptPath,
          current.atime,
          new Date(current.mtimeMs + 10_000),
        );
      }
    });

    await restoreAfter(read, lease, async () => {
      await expectChanged(lease.appendJsonLine({ afterPostWrite: true }));
      expect(overwritten).toBe(true);
    });
  });

  // 【補足】追記後のハンドル stat の直後に chmod（同じモード）でメタデータだけ触られても、追記は成功扱いにすることを検証する。
  itPosix(
    'reconciles metadata touched after the post-write handle stat',
    async () => {
      const { fixture, lease } = await seededLease();
      let touched = false;
      const stat = afterHandleStat(async (result) => {
        if (!touched && result.size > Buffer.byteLength(SEED)) {
          touched = true;
          await fs.chmod(fixture.transcriptPath, Number(result.mode));
        }
      });

      await restoreAfter(stat, lease, async () => {
        await expectOk(lease.appendJsonLine({ afterPostWrite: true }));
        expect(touched).toBe(true);
        await expectFile(
          fixture.transcriptPath,
          `${SEED}{"afterPostWrite":true}\n`,
        );
      });
    },
  );

  // 【補足】2 つの確認: (1) 中国語や絵文字を含む値でも、サイズの計算を文字数ではなく UTF-8 のバイト数で行う
  // （ずれるとファイルサイズと記録上のサイズが合わず外部変更と誤判定する）。(2) release() を同時に 2 回呼んでも
  // 両方 undefined で成功し、所有権エラーにならない（同じ解放処理を共有している）。
  it('accounts for UTF-8 bytes and releases concurrently without losing ownership', async () => {
    const { fixture, lease } = await leaseFor();
    const value = { text: '调度🙂' };
    const expectedBytes = Buffer.byteLength(`${JSON.stringify(value)}\n`);

    await lease.appendJsonLine(value);
    expect((await fs.readFile(fixture.transcriptPath)).byteLength).toBe(
      expectedBytes,
    );
    await expect(
      Promise.all([lease.release(), lease.release()]),
    ).resolves.toEqual([undefined, undefined]);
  });

  // 【補足】トランスクリプトのディレクトリは 0700、ファイルは 0600（所有者のみ読み書き可）で作ることを検証する。
  // 会話内容には機密情報が含まれ得るため、他ユーザーから読めないようにする。
  itPosix(
    'creates the transcript directory with owner-only permissions',
    async () => {
      const { fixture, lease } = await leaseFor();

      await lease.appendJsonLine({ text: 'private' });

      const [directoryStat, transcriptStat] = await Promise.all([
        fs.stat(path.dirname(fixture.transcriptPath)),
        fs.stat(fixture.transcriptPath),
      ]);
      expect(directoryStat.mode & 0o777).toBe(0o700);
      expect(transcriptStat.mode & 0o777).toBe(0o600);
      await lease.release();
    },
  );

  // 【補足】ロックのパスをディレクトリに差し替えて解放を失敗（Lost）させたあと、元に戻しても
  // 1 回目の失敗結果が確定されたままで、主ロックのパスを再試行しない（同じ Promise/同じ Lost）ことを検証する。
  // 一度「所有権を失った」と判断した後に、その場所にある（他者のかもしれない）ロックを消すのは危険なため。
  it.runIf(process.platform !== 'freebsd')(
    'keeps a failed release terminal stable instead of retrying the primary path',
    async () => {
      const { lease, lockPath } = await leaseFor();
      const backupPath = `${lockPath}.backup`;
      await fs.rename(lockPath, backupPath);
      await fs.mkdir(lockPath);

      const firstRelease = lease.release();
      const secondRelease = lease.release();
      expect(secondRelease).toBe(firstRelease);
      await expectLost(firstRelease);

      await fs.rmdir(lockPath);
      await fs.rename(backupPath, lockPath);
      await expectLost(lease.release());
      await fs.unlink(lockPath);
    },
  );

  // 【補足】逆に、主ロックをまだ完全に自分が所有している状態で解放に失敗（退避先が塞がっている）した場合は、
  // Unavailable を返し未解放のまま残し、原因が取り除かれた後の release() で再試行して成功することを検証する。
  it('retries release when a completed lease still exactly owns the primary lock', async () => {
    const { fixture, lease, lockPath } = await leaseFor();
    const retiredPath = ownedPath(lockPath, 'released', lease.ownerId);
    await fs.mkdir(retiredPath);

    await expectUnavailable(lease.release());
    expect(lease.isReleased).toBe(false);
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toContain(
      fixture.options.sessionId,
    );

    await fs.rmdir(retiredPath);
    await expectOk(lease.release());
    expect(lease.isReleased).toBe(true);
    await enoent(fs.lstat(lockPath));
  });

  // 【補足】解放前の所有権確認（lstat）が一時的に 1 回失敗しても、内部で再試行（最大 3 回）して解放できることを検証する。
  it('retries a transient ownership precheck failure before release', async () => {
    const { lease, lockPath } = await leaseFor();
    failLstat(lockPath, 1);

    await expectOk(lease.release());
    expect(lstatFault.calls).toBe(3);
    expect(lease.isReleased).toBe(true);
    lstatFault.path = undefined;
    await enoent(fs.lstat(lockPath));
  });

  // 【補足】所有権確認が内部の再試行回数を超えて失敗し続けた場合は Unavailable を返すが、
  // 後で release() を呼び直せば成功することを検証する（一時的な障害で永久に解放不能にならない）。
  it('retries release after ownership checks are temporarily unavailable', async () => {
    const { lease, lockPath } = await leaseFor();
    failLstat(lockPath, 4);

    await expectUnavailable(lease.release());
    await expectOk(lease.release());

    expect(lease.isReleased).toBe(true);
    expect(lstatFault.calls).toBeGreaterThanOrEqual(5);
    await enoent(fs.lstat(lockPath));
  });

  // 【補足】主ロックは消せたがディレクトリの fsync（永続化）に失敗した場合: isReleased は true だが
  // isReleaseDurabilityPending（永続化待ち）が true になり、次の release() で fsync だけ再試行して完了することを検証する。
  it('retries release durability after the primary lock is removed', async () => {
    const { lease, lockPath } = await leaseFor();
    directorySyncFault.path = path.dirname(lockPath);
    directorySyncFault.remainingFailures = 1;

    await expectUnavailable(lease.release());
    expect(lease.isReleased).toBe(true);
    expect(lease.isReleaseDurabilityPending).toBe(true);
    await enoent(fs.lstat(lockPath));

    await expectOk(lease.release());
    expect(lease.isReleased).toBe(true);
    expect(lease.isReleaseDurabilityPending).toBe(false);
  });

  // 【補足】rename（ロックの退避）が実際には成功したのにエラーが返った場合、実際の状態を確認して成功として扱う（照合）ことを検証する。
  it('reconciles a release rename error after the rename took effect', async () => {
    const { lease, lockPath } = await leaseFor();
    onRename(lockPath, ownedPath(lockPath, 'released', lease.ownerId), () => {
      throw Object.assign(new Error('rename result unavailable'), {
        code: 'EIO',
      });
    });

    await expectOk(lease.release());

    expect(lease.isReleased).toBe(true);
    await enoent(fs.lstat(lockPath));
  });

  // 【補足】rename 直後にロックディレクトリそのものが別ディレクトリに差し替えられた場合、新しいディレクトリの
  // fsync で「永続化できた」と誤認しないことを検証する（durability 未完了として Unavailable）。
  it('does not confirm release through a replacement lock directory', async () => {
    const { lease, lockPath } = await leaseFor();
    const lockDirectory = path.dirname(lockPath);
    const originalDirectory = `${lockDirectory}.original`;
    const retiredPath = ownedPath(lockPath, 'released', lease.ownerId);
    onRename(lockPath, retiredPath, async () => {
      await fs.rename(lockDirectory, originalDirectory);
      await fs.mkdir(lockDirectory);
    });

    try {
      await expectUnavailable(lease.release());

      expect(lease.isReleased).toBe(true);
      expect(lease.isReleaseDurabilityPending).toBe(true);
      await expect(
        fs.stat(path.join(originalDirectory, path.basename(retiredPath))),
      ).resolves.toBeDefined();
      await enoent(fs.lstat(lockPath));
    } finally {
      await fs.rmdir(lockDirectory);
      await fs.rename(originalDirectory, lockDirectory);
      await lease.release();
      await fs.unlink(retiredPath).catch(() => undefined);
    }
  });

  // 【補足】ロックディレクトリの inode が途中から検証不能（ino=0）に見えるようになったら、解放を拒否してロックを残す。
  // 状態が戻れば解放できる。
  it('rejects release when lock directory inode verifiability changes', async () => {
    const { lease, lockPath } = await leaseFor();
    pathZeroInodeFault.underRoot = path.dirname(lockPath);

    await expectUnavailable(lease.release());
    await expect(fs.stat(lockPath)).resolves.toBeDefined();

    pathZeroInodeFault.underRoot = undefined;
    await expectOk(lease.release());
  });

  // 【補足】取得後の有効化が失敗した場合の後片付けでも、ディレクトリ fsync の一時的失敗を再試行し、
  // 呼び出し側には元の有効化エラーをそのまま返すことを検証する。
  it('retries release durability before discarding a failed acquisition', async () => {
    const fixture = await createFixture();
    const { lockPath } = fixture;
    const activationFailure = new Error('activation failed');
    directorySyncFault.path = path.dirname(lockPath);
    directorySyncFault.remainingFailures = 1;

    await expect(
      acquire({
        ...fixture.options,
        onOwnershipAcquired: () => {
          throw activationFailure;
        },
      }),
    ).rejects.toBe(activationFailure);

    expect(directorySyncFault.remainingFailures).toBe(0);
    await enoent(fs.lstat(lockPath));
  });

  // 【補足】reclaimPolicy: 'never'（Managed 運用で使う設定）では、同じマシンで死んだ所有者のロックでも回収しない。
  it('never reclaims a dead local owner when managed policy is enabled', async () => {
    const fixture = await createFixture();
    await crashedOwner(fixture);

    await expectConflict(
      acquire({ ...fixture.options, reclaimPolicy: 'never' }),
    );
  });

  // 【補足】他ホストの active なロック記録は、証明付き引き継ぎ（certified）の対象にならないことを検証する。
  // 引き継げるのは sealed（封印済み）だけ。他ホストのプロセスの生死はこちらから判定できない。
  it('never treats a foreign-host active record as a certified handoff', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'foreign-active-session',
    );
    const active = await readJson(lockPath);
    await lease.release();
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ...active,
        hostname: 'retired-foreign-host',
        pid: 2_147_483_647,
      }),
    );

    await expectConflict(acquire(certified(fixture)));
    expect(await readJson(lockPath)).toMatchObject({
      state: 'active',
      hostname: 'retired-foreign-host',
    });
  });

  // 【補足】旧形式（スキーマ 1、state フィールドなし）のロックは「active な所有者」として扱う。certified でも
  // 引き継がず Conflict。PID を存在しない値（2^31-1）にすると stale として回収されることも確認する。
  it('keeps schema v1 records on the active-owner path', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'legacy-active-session',
    );
    const active = await readJson(lockPath);
    await lease.release();
    delete active['state'];
    active['schema_version'] = 1;
    await fs.writeFile(lockPath, JSON.stringify(active));

    await expectConflict(
      acquire({ ...fixture.options, takeoverPolicy: 'certified' }),
    );

    await fs.writeFile(
      lockPath,
      JSON.stringify({ ...active, pid: 2_147_483_647 }),
    );
    const replacement = await acquire(fixture.options);
    await replacement.release();
  });

  // 【補足】封印と証明付き引き継ぎの基本形を検証する。
  // 1. sealForHandoff() 後のロックは schema 2 / sealed で、トランスクリプトの相対パス・存在・バイト長・SHA-256 を持つ
  // 2. 封印後の追記は Lost で拒否され、ファイルは変わらない
  // 3. 通常の取得は Conflict、certified の取得だけが成功し、新しい owner_id の active ロックになる
  it('seals a transcript proof and permits only certified takeover', async () => {
    const initial = `${JSON.stringify({ record: 'initial' })}\n`;
    const { fixture, lease, lockPath } = await leaseFor(
      'sealed-session',
      initial,
    );
    await lease.appendJsonLine({ record: 'final' });
    const expectedTranscript = await fs.readFile(fixture.transcriptPath);

    await lease.sealForHandoff();

    expect(await readJson(lockPath)).toMatchObject({
      schema_version: 2,
      state: 'sealed',
      transcript: {
        relative_path: path
          .relative(fixture.runtimeBaseDir, fixture.transcriptPath)
          .split(path.sep)
          .join('/'),
        exists: true,
        byte_length: expectedTranscript.byteLength,
        sha256: createHash('sha256').update(expectedTranscript).digest('hex'),
      },
    });
    await expectLost(lease.appendJsonLine({ record: 'too-late' }));
    await expect(fs.readFile(fixture.transcriptPath)).resolves.toEqual(
      expectedTranscript,
    );
    await expectConflict(acquire(fixture.options));

    const replacement = await acquire(certified(fixture));
    expect(replacement.ownerId).not.toBe(lease.ownerId);
    expect(await readJson(lockPath)).toMatchObject({
      schema_version: 2,
      state: 'active',
      owner_id: replacement.ownerId,
    });
    await replacement.assertOwnedAndUnchanged();
    await replacement.release();
  });

  // 【補足】Managed 用スキーマ 3 のロックのテスト群。スキーマ 3 はログ形式バージョン（format_version）と、
  // 封印時のコミット証明（最後のコミット連番 last_commit_sequence と、そこまでの先頭部分ハッシュ committed_prefix_hash）を持つ。
  // 古いバイナリ（スキーマ 3 を知らない）はこのロックを malformed とみなして書き込まない、という「障壁」が要点。
  // managedSchema はテスト共通のスキーマ指定（`3 as const` でリテラル型 3 に固定）、commitProof は共通のダミー証明。
  describe('managed lock schema 3', () => {
    const managedSchema = { schemaVersion: 3 as const, formatVersion: 1 };
    const commitProof = {
      last_commit_sequence: 7,
      committed_prefix_hash: 'a'.repeat(64),
    };

    // 【補足】active 状態と sealed 状態の両方のロック記録に schema_version: 3 と format_version が書かれ、
    // 封印時にはコミット証明とトランスクリプトの SHA-256（16 進 64 桁）が記録されることを検証する。
    it('pins the format version into active and sealed records', async () => {
      const fixture = await createFixture('managed-schema-session');
      const lease = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      const lockPath = getSessionWriterLockPath(
        fixture.runtimeBaseDir,
        fixture.options.sessionId,
      );
      expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject({
        schema_version: 3,
        state: 'active',
        format_version: 1,
      });

      await lease.appendJsonLine({ record: 'managed' });
      await lease.sealForHandoff(commitProof);

      const sealed = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      expect(sealed).toMatchObject({
        schema_version: 3,
        state: 'sealed',
        format_version: 1,
        last_commit_sequence: 7,
        committed_prefix_hash: 'a'.repeat(64),
      });
      expect(sealed.transcript.sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    // 【補足】Managed のリースはコミット証明なしでは封印できない（Unavailable）。拒否はトランスクリプトを開く前に行われ
    // （open 回数 0）、ロックは active のまま変わらないことを検証する。
    it('refuses to seal a managed lease without the commit proof', async () => {
      const fixture = await createFixture('managed-seal-proof-session');
      const lease = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      const lockPath = getSessionWriterLockPath(
        fixture.runtimeBaseDir,
        fixture.options.sessionId,
      );
      await lease.appendJsonLine({ record: 'managed' });
      const activeRaw = await fs.readFile(lockPath, 'utf8');
      let transcriptOpens = 0;
      fsOpenTestHook.beforeOpen = (filePath) => {
        if (filePath === fixture.options.transcriptPath) transcriptOpens++;
      };

      await expect(lease.sealForHandoff()).rejects.toBeInstanceOf(
        SessionWriterUnavailableError,
      );
      await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe(activeRaw);
      expect(transcriptOpens).toBe(0);
      // A failed seal is terminal for the lease; the active lock is left for
      // the owning process, which this test then abandons.
      //
      // 日本語
      // 封印の失敗はこのリースにとって確定（terminal）であり、active なロックは所有プロセスのために残される。
      // このテストではそのプロセス（＝このリース）をそのまま放棄する。
      await lease.release().catch(() => undefined);
    });

    // 【補足】再試行可能な失敗（ディスクフルなど一時的な障害）で封印が失敗した場合は、その失敗をメモ化せず、
    // 次の sealForHandoff() で実際に再試行して成功することを検証する。
    // 'sealForHandoffOnce' as never は private メソッドを spy するための型チェック回避。
    it('retries a retryable seal failure instead of memoizing the rejection', async () => {
      const fixture = await createFixture('retryable-seal-session');
      const lease = await SessionWriterLease.acquire(fixture.options);
      await lease.appendJsonLine({ record: 'a' });
      // A transient store fault fails the seal once (review round 14, R14-4).
      // 一時的なストア障害で封印を 1 回だけ失敗させる（レビュー第 14 ラウンドの指摘 R14-4）。
      vi.spyOn(lease, 'sealForHandoffOnce' as never).mockRejectedValueOnce(
        new Error('disk full'),
      );
      await expect(lease.sealForHandoff()).rejects.toThrow('disk full');
      // The retryable failure cleared the memoized promise, so a later seal
      // retries rather than replaying the rejection.
      //
      // 日本語
      // 再試行可能な失敗はメモ化した Promise をクリアしたので、後の封印は失敗結果を再生せず実際に再試行する。
      await lease.sealForHandoff();
      expect(lease.isReleased).toBe(true);
    });

    // 【補足】封印済みのスキーマ 3 ロックに対し、スキーマ指定なしの通常（baseline）の書き込み側は、
    // 通常取得なら Conflict、certified でも Unavailable で拒否される（古い形式の書き込み側に Managed ログを触らせない）。
    it('blocks a baseline writer from a sealed managed lock', async () => {
      const fixture = await createFixture('managed-takeover-guard-session');
      const first = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      await first.appendJsonLine({ record: 'sealed' });
      await first.sealForHandoff(commitProof);

      await expect(
        SessionWriterLease.acquire(fixture.options),
      ).rejects.toBeInstanceOf(SessionWriterConflictError);
      await expect(
        SessionWriterLease.acquire({
          ...fixture.options,
          takeoverPolicy: 'certified',
        }),
      ).rejects.toBeInstanceOf(SessionWriterUnavailableError);
    });

    // 【補足】スキーマ 3 の certified 取得は封印済みロックを引き継ぎ、封印時のコミット証明を
    // takeoverCommitProof として受け取ることを検証する。新しい権限者はこれを使ってログとの整合を確認する。
    it('hands the sealed commit proof to a certified managed takeover', async () => {
      const fixture = await createFixture('managed-takeover-session');
      const first = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      await first.appendJsonLine({ record: 'sealed' });
      await first.sealForHandoff(commitProof);

      const replacement = await SessionWriterLease.acquire({
        ...fixture.options,
        takeoverPolicy: 'certified',
        lockSchema: managedSchema,
      });
      expect(replacement.ownerId).not.toBe(first.ownerId);
      expect(replacement.takeoverCommitProof).toEqual(commitProof);
      const lockPath = getSessionWriterLockPath(
        fixture.runtimeBaseDir,
        fixture.options.sessionId,
      );
      expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject({
        schema_version: 3,
        state: 'active',
        owner_id: replacement.ownerId,
      });
      await replacement.release();
    });

    // A sealed Managed record whose commit proof fails validation is not a
    // seal at all: isLockRecord rejects the whole record, so acquire fails
    // closed on a malformed lock rather than handing a certified takeover a
    // corrupt proof. Every case corrupts only the commit proof, leaving the
    // owner fields, schema version and transcript proof valid, so the clause
    // under test is the only thing that can reject the record.
    //
    // 日本語
    // コミット証明の検証に通らない封印済み Managed 記録は、そもそも封印とはみなされない。isLockRecord が記録全体を
    // 拒否するので、取得は「壊れた証明を certified 引き継ぎに渡す」のではなく、不正なロックとして安全側に失敗する。
    // 各ケースはコミット証明だけを壊し、所有者フィールド・スキーマ番号・トランスクリプト証明は正しいままにしているので、
    // 記録を拒否し得るのはテスト対象の条件だけになる。
    // 【補足】ケース: 小数・文字列・負数・欠落した連番、63 文字・大文字・16 進以外・配列に包まれたハッシュ。
    // it.each<[...]> の型引数で各行のタプル型を明示している。
    it.each<[string, string, Record<string, unknown>]>([
      ['a fractional sequence', 'fractional', { last_commit_sequence: 6.5 }],
      ['a non-numeric sequence', 'textual', { last_commit_sequence: '7' }],
      ['a negative sequence', 'negative', { last_commit_sequence: -1 }],
      ['an absent sequence', 'absent', { last_commit_sequence: undefined }],
      [
        'a 63-character hash',
        'short-hash',
        { committed_prefix_hash: 'a'.repeat(63) },
      ],
      [
        'an uppercase hash',
        'uppercase-hash',
        { committed_prefix_hash: 'A'.repeat(64) },
      ],
      [
        'a non-hex hash',
        'non-hex-hash',
        { committed_prefix_hash: 'g'.repeat(64) },
      ],
      // Only the typeof guard rejects this one: an array stringifies to the
      // same 64 hex characters the pattern accepts.
      //
      // 日本語
      // これを拒否するのは typeof による型ガードだけ。配列は文字列化するとパターンが受け入れる 64 桁の 16 進文字と同じになる
      // （['aaa…'] を String() すると 'aaa…' になるため、正規表現だけでは見逃す）。
      [
        'an array-wrapped hash',
        'array-hash',
        { committed_prefix_hash: ['a'.repeat(64)] },
      ],
    ])(
      'fails closed on a sealed managed lock with %s',
      async (_label, slug, patch) => {
        const fixture = await createFixture(`managed-corrupt-proof-${slug}`);
        const lease = await SessionWriterLease.acquire({
          ...fixture.options,
          lockSchema: managedSchema,
        });
        await lease.appendJsonLine({ record: 'managed' });
        await lease.sealForHandoff(commitProof);
        const sealed = await readJson(fixture.lockPath);
        const corruptRaw = JSON.stringify({ ...sealed, ...patch });
        await fs.writeFile(fixture.lockPath, corruptRaw);

        await expectUnavailable(acquire(fixture.options));
        // Failing closed leaves the corrupt seal in place for diagnosis.
        // 安全側に失敗した場合、診断のために壊れた封印をそのまま残す。
        await expect(fs.readFile(fixture.lockPath, 'utf8')).resolves.toBe(
          corruptRaw,
        );
      },
    );

    // 【補足】コミット連番 0 も正当な封印として扱う境界値テスト。通常取得は Conflict、certified 取得には連番 0 の証明が渡る。
    it('keeps a zero commit sequence a genuine seal', async () => {
      const fixture = await createFixture('managed-zero-sequence-proof');
      const lease = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      await lease.appendJsonLine({ record: 'managed' });
      await lease.sealForHandoff(commitProof);
      const sealed = await readJson(fixture.lockPath);
      // The bound is >= 0, not > 0: sequence 0 stays a real seal, so a plain
      // acquire conflicts and a certified one is handed the proof.
      //
      // 日本語
      // 下限は > 0 ではなく >= 0。連番 0 も本物の封印のままなので、通常の取得は競合し、certified の取得には証明が渡される。
      await fs.writeFile(
        fixture.lockPath,
        JSON.stringify({ ...sealed, last_commit_sequence: 0 }),
      );

      await expectConflict(acquire(fixture.options));
      const replacement = await acquire({
        ...fixture.options,
        takeoverPolicy: 'certified',
        lockSchema: managedSchema,
      });
      expect(replacement.takeoverCommitProof).toEqual({
        ...commitProof,
        last_commit_sequence: 0,
      });
      await replacement.release();
    });

    // 【補足】サポートしていない形式バージョン（0）を指定した取得は Unavailable で拒否する。
    it('refuses an unsupported managed lock format version at acquire', async () => {
      const fixture = await createFixture('managed-format-guard-session');
      await expect(
        SessionWriterLease.acquire({
          ...fixture.options,
          lockSchema: { schemaVersion: 3, formatVersion: 0 },
        }),
      ).rejects.toBeInstanceOf(SessionWriterUnavailableError);
      // No wedging: nothing was installed, so a baseline acquire resolves.
      // 固まらない（wedge しない）こと: 何もインストールされていないので、通常の取得は成功する。
      const lease = await SessionWriterLease.acquire(fixture.options);
      await lease.release();
    });

    // 【補足】封印時より古い形式（2 → 1）での certified 引き継ぎは、ログ形式のダウングレードになるので拒否し、
    // 封印はそのまま残すことを検証する。同じ形式 2 なら引き継げる。形式 2 以上のリースは release() ではなく
    // 封印で終える必要がある（release は Unavailable）ため、最後に sealForHandoff() で終了している。
    it('blocks a certified takeover that would downgrade the sealed format', async () => {
      const fixture = await createFixture('managed-format-takeover-session');
      const first = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: { schemaVersion: 3, formatVersion: 2 },
      });
      await first.appendJsonLine({ record: 'sealed' });
      await first.sealForHandoff(commitProof);

      await expect(
        SessionWriterLease.acquire({
          ...fixture.options,
          takeoverPolicy: 'certified',
          lockSchema: managedSchema,
        }),
      ).rejects.toBeInstanceOf(SessionWriterUnavailableError);
      const lockPath = getSessionWriterLockPath(
        fixture.runtimeBaseDir,
        fixture.options.sessionId,
      );
      expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject({
        state: 'sealed',
        format_version: 2,
      });

      const replacement = await SessionWriterLease.acquire({
        ...fixture.options,
        takeoverPolicy: 'certified',
        lockSchema: { schemaVersion: 3, formatVersion: 2 },
      });
      expect(replacement.takeoverCommitProof).toEqual(commitProof);
      await expect(replacement.release()).rejects.toBeInstanceOf(
        SessionWriterUnavailableError,
      );
      await replacement.sealForHandoff(commitProof);
    });

    // 【補足】Managed のリースは truncateTo() でコミットされていない末尾を切り捨てられる。切り捨て・追記後に
    // 封印したときのトランスクリプト証明が、切り捨て後の実際の内容から作り直されていること（引き継ぎ時の照合が通ること）を検証する。
    it('rebuilds the transcript proof after discarding an uncommitted tail', async () => {
      const fixture = await createFixture('managed-truncate-session');
      const lease = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      await lease.appendJsonLine({ record: 'committed' });
      const prefix = await fs.readFile(fixture.options.transcriptPath);
      await lease.appendJsonLine({ record: 'uncommitted' });
      await lease.truncateTo(prefix.byteLength);
      await lease.appendJsonLine({ record: 'replacement' });
      await lease.sealForHandoff(commitProof);

      const replacement = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
        takeoverPolicy: 'certified',
      });
      expect(await fs.readFile(fixture.options.transcriptPath, 'utf8')).toBe(
        `${prefix.toString('utf8')}{"record":"replacement"}\n`,
      );
      expect(replacement.takeoverCommitProof).toEqual(commitProof);
      await replacement.release();
    });

    // 【補足】外部からトランスクリプトに追記されていたら、truncateTo() は Changed で拒否し、ファイルを切り詰めない。
    // 他者の書いた内容を消さないための保護。
    it('rejects truncation after the transcript changes outside the writer', async () => {
      const fixture = await createFixture('managed-truncate-changed-session');
      const lease = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      await lease.appendJsonLine({ record: 'committed' });
      await fs.appendFile(fixture.options.transcriptPath, '{"foreign":true}\n');
      const changed = await fs.readFile(fixture.options.transcriptPath);

      await expect(lease.truncateTo(0)).rejects.toBeInstanceOf(
        SessionTranscriptChangedError,
      );
      expect(await fs.readFile(fixture.options.transcriptPath)).toEqual(
        changed,
      );
      await lease.release();
    });

    // 【補足】スキーマ 3 で書いていた子プロセスが SIGKILL で死んで stale になっても、baseline の書き込み側は
    // 回収できず Unavailable。スキーマ 3 の取得者なら回収できる。
    it('does not reclaim a stale managed lock for a baseline writer', async () => {
      const fixture = await createFixture('managed-stale-session');
      const owner = startLeaseProcess();
      expect(
        await requestChild(owner, {
          type: 'acquire',
          options: { ...fixture.options, lockSchema: managedSchema },
        }),
      ).toMatchObject({ ok: true });
      owner.kill('SIGKILL');
      await waitForClose(owner);

      await expect(
        SessionWriterLease.acquire(fixture.options),
      ).rejects.toBeInstanceOf(SessionWriterUnavailableError);

      const managed = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      await managed.release();
    });

    // 【補足】より新しい形式（2）の stale な active ロックを、古い形式（1）の取得者は回収できないことを検証する。
    // 新しい形式のログを古いバイナリが上書きするのを防ぐため。同じ形式 2 の取得者なら回収できる。
    it('does not reclaim a stale active lock from a newer managed format', async () => {
      const fixture = await createFixture('managed-stale-format-session');
      const owner = startLeaseProcess();
      expect(
        await requestChild(owner, {
          type: 'acquire',
          options: {
            ...fixture.options,
            lockSchema: { schemaVersion: 3, formatVersion: 2 },
          },
        }),
      ).toMatchObject({ ok: true });
      owner.kill('SIGKILL');
      await waitForClose(owner);

      await expect(
        SessionWriterLease.acquire({
          ...fixture.options,
          lockSchema: managedSchema,
        }),
      ).rejects.toBeInstanceOf(SessionWriterUnavailableError);
      expect(
        JSON.parse(await fs.readFile(fixture.lockPath, 'utf8')),
      ).toMatchObject({
        state: 'active',
        format_version: 2,
      });

      // The barrier only refuses the older binary: a same-format acquirer
      // reclaims the stale lock as before.
      //
      // 日本語
      // この障壁が拒否するのは古いバイナリだけ。同じ形式の取得者はこれまでどおり stale ロックを回収できる。
      const newer = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: { schemaVersion: 3, formatVersion: 2 },
      });
      await expect(newer.release()).rejects.toBeInstanceOf(
        SessionWriterUnavailableError,
      );
      await newer.sealForHandoff(commitProof);
    });

    // 【補足】古い形式（1）の封印済みロックは、新しい形式（2）の certified 取得者が引き継いでよい（アップグレード）。
    // 引き継ぎ後のロックは format_version: 2 になる。
    it('lets a newer managed format take over an older sealed lock', async () => {
      const fixture = await createFixture('managed-format-upgrade-session');
      const first = await SessionWriterLease.acquire({
        ...fixture.options,
        lockSchema: managedSchema,
      });
      await first.appendJsonLine({ record: 'sealed' });
      await first.sealForHandoff(commitProof);

      const replacement = await SessionWriterLease.acquire({
        ...fixture.options,
        takeoverPolicy: 'certified',
        lockSchema: { schemaVersion: 3, formatVersion: 2 },
      });
      expect(replacement.ownerId).not.toBe(first.ownerId);
      expect(replacement.takeoverCommitProof).toEqual(commitProof);
      expect(
        JSON.parse(await fs.readFile(fixture.lockPath, 'utf8')),
      ).toMatchObject({
        schema_version: 3,
        state: 'active',
        format_version: 2,
      });
      await expect(replacement.release()).rejects.toBeInstanceOf(
        SessionWriterUnavailableError,
      );
      await replacement.sealForHandoff(commitProof);
    });
  });

  // 【補足】追記が書き込み途中のときに封印を要求しても、封印はその追記の完了を待ってから行われることを検証する。
  // 手順: (1) writeFault で '"late":true' の書き込みを一時停止させる (2) 停止中に sealForHandoff() を呼ぶ
  // (3) Promise.race で 50ms 以内に封印が完了しない（'pending'）ことを確認 (4) 書き込みを再開させる
  // (5) 封印証明のバイト長・ハッシュが追記後の内容と一致することを確認。
  // 待たずに封印すると、証明と実ファイルが食い違い、次の引き継ぎが失敗する。
  it('waits for an accepted append before sealing the transcript', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'sealed-append-race-session',
    );
    let resumeWrite: (() => void) | undefined;
    writeFault.contains = '"late":true';
    writeFault.wait = new Promise<void>((resolve) => {
      resumeWrite = resolve;
    });
    const writeEntered = new Promise<void>((resolve) => {
      writeFault.onEntered = resolve;
    });

    const append = lease.appendJsonLine({ late: true });
    await writeEntered;
    const seal = lease.sealForHandoff();
    await expect(
      Promise.race([
        seal.then(
          () => 'settled',
          () => 'settled',
        ),
        new Promise<'pending'>((resolve) =>
          setTimeout(() => resolve('pending'), 50),
        ),
      ]),
    ).resolves.toBe('pending');

    resumeWrite?.();
    await append;
    await seal;
    const transcript = await fs.readFile(fixture.transcriptPath);
    const sealed = await readJson<{
      transcript: { byte_length: number; sha256: string };
    }>(lockPath);
    expect(transcript.toString('utf8')).toBe('{"late":true}\n');
    expect(sealed.transcript).toMatchObject({
      byte_length: transcript.byteLength,
      sha256: createHash('sha256').update(transcript).digest('hex'),
    });
  });

  // 【補足】ここから封印の状態遷移（遷移クレーム `.claim` を置く → 主ロックを `.handoff.<ownerId>` へ退避 →
  // `.sealed-candidate.<ownerId>` を主ロックの位置へ link → クレーム削除）の各段階での故障を検証する。
  // このテスト: sealed 記録を主ロックへ link した「後」にエラーが返っても、実際には設置済みなので成功として照合する。
  it('reconciles a sealing error reported after the sealed primary is installed', async () => {
    const { lease, lockPath } = await leaseFor(
      'sealed-after-effect-session',
      TAIL,
    );
    onLink(ownedPath(lockPath, 'sealed-candidate', lease.ownerId), lockPath, {
      throwAfterLink: true,
    });

    await expectOk(lease.sealForHandoff());
    expect(await readJson(lockPath)).toMatchObject({
      schema_version: 2,
      state: 'sealed',
    });
  });

  // 【補足】クレームの設置（link）・除去（unlink）が効果を出した後でエラーになっても、封印は成功し、
  // クレームは残らないことを検証する（次の 2 件）。
  it('reconciles a sealing claim link error after effect', async () => {
    const { lease, lockPath } = await leaseFor('sealed-claim-link-session');
    failClaimAfterEffect(lockPath, 'link');

    await expectOk(lease.sealForHandoff());
    await enoent(fs.lstat(`${lockPath}.claim`));
    expect(await readJson(lockPath)).toMatchObject({ state: 'sealed' });
  });

  it('reconciles a sealing claim unlink error after effect', async () => {
    const { lease, lockPath } = await leaseFor('sealed-claim-unlink-session');
    failClaimAfterEffect(lockPath, 'unlink');

    await expectOk(lease.sealForHandoff());
    await enoent(fs.lstat(`${lockPath}.claim`));
    expect(await readJson(lockPath)).toMatchObject({ state: 'sealed' });
  });

  // 【補足】自分のクレームを消した直後に別の取得者（後継者）がクレームを作っていた場合、エラーが返っても
  // ロールバックせず（封印は完了済み）、後継者のクレームには触れないことを検証する。
  it('does not roll back after the released claim is replaced', async () => {
    const { lease, lockPath } = await leaseFor('sealed-replaced-claim-session');
    const successorClaim = '{"successorClaim":true}';
    unlinkFault.path = `${lockPath}.claim`;
    unlinkFault.afterUnlink = () =>
      fs.writeFile(`${lockPath}.claim`, successorClaim, 'utf8');
    unlinkFault.throwAfterUnlink = true;

    await expectOk(lease.sealForHandoff());
    await expectFile(`${lockPath}.claim`, successorClaim);
    expect(await readJson(lockPath)).toMatchObject({ state: 'sealed' });
  });

  // 【補足】sealed 記録の設置直後にクレームが後継者のものに差し替えられ、さらに後続の検証（lstat）が失敗した場合、
  // クレームの所有者が変わっているのでロールバックはしない（Unavailable を返し、後継者のクレームと sealed 記録を残す）。
  it('does not roll back sealing after claim ownership changes', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'sealed-changed-claim-session',
      TAIL,
    );
    const successorClaim = '{"successorClaim":true}';
    onLink(ownedPath(lockPath, 'sealed-candidate', lease.ownerId), lockPath, {
      afterLink: async () => {
        await fs.unlink(`${lockPath}.claim`);
        await fs.writeFile(`${lockPath}.claim`, successorClaim, 'utf8');
        failLstat(fixture.transcriptPath, 1);
      },
    });

    await expectUnavailable(lease.sealForHandoff());
    await expectFile(`${lockPath}.claim`, successorClaim);
    expect(await readJson(lockPath)).toMatchObject({ state: 'sealed' });
  });

  // 【補足】封印失敗時のロールバックで主ロック（active 記録）の復元 link にも失敗した場合、
  // クレームと退避ファイル（.handoff）を残して状態を保全し、その後の通常取得・certified 取得をどちらも
  // Unavailable で拒否する（中途半端な状態からの誤った取得を防ぐ）ことを検証する。
  it('retains the claim when sealing rollback cannot restore the primary', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'sealed-rollback-failure-session',
      TAIL,
    );
    const activeRaw = await fs.readFile(lockPath, 'utf8');
    onLink(ownedPath(lockPath, 'sealed-candidate', lease.ownerId), lockPath, {
      afterLink: () => {
        failLstat(fixture.transcriptPath, 1);
        restoreLinkFault.linkTo = lockPath;
        restoreLinkFault.remainingFailures = 1;
      },
    });

    await expectUnavailable(lease.sealForHandoff());
    await enoent(fs.lstat(lockPath));
    await expectFile(`${lockPath}.claim`, activeRaw);
    await expectFile(ownedPath(lockPath, 'handoff', lease.ownerId), activeRaw);
    await fs.appendFile(fixture.transcriptPath, '{"external":true}\n');
    await expectUnavailable(acquire(fixture.options));
    await expectUnavailable(
      acquire({ ...fixture.options, takeoverPolicy: 'certified' }),
    );
  });

  // 【補足】ロールバックが主ロックを元の active 記録に復元できた場合は、クレームを削除して元の状態に戻すことを検証する。
  it('removes the claim after sealing rollback restores the primary', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'sealed-rollback-success-session',
      TAIL,
    );
    const activeRaw = await fs.readFile(lockPath, 'utf8');
    onLink(ownedPath(lockPath, 'sealed-candidate', lease.ownerId), lockPath, {
      afterLink: () => failLstat(fixture.transcriptPath, 1),
    });

    await expectUnavailable(lease.sealForHandoff());
    await expectFile(lockPath, activeRaw);
    await enoent(fs.lstat(`${lockPath}.claim`));
  });

  // 【補足】「クレームを認識する（claim-aware）候補」= 遷移中に主ロック位置へ一時的に書き込んだが、クレームを見て
  // 自ら撤退する別の取得者。そのような候補が一時的に主ロック位置にいても、撤退（unlink）するのを待ってから
  // 封印を完了させることを検証する（2 回目の読み込み後に候補が消える設定）。
  it('waits for a claim-aware primary candidate before completing sealing', async () => {
    const { lease, lockPath } = await leaseFor(
      'sealed-primary-candidate-session',
    );
    const active = await readJson(lockPath);
    const candidateRaw = JSON.stringify({
      ...active,
      owner_id: 'claim-aware-candidate',
    });
    onRename(
      lockPath,
      ownedPath(lockPath, 'handoff', lease.ownerId),
      async () => {
        await fs.writeFile(lockPath, candidateRaw, 'utf8');
        readFileFault.path = lockPath;
        readFileFault.triggerCall = 2;
        readFileFault.afterRead = () => fs.unlink(lockPath);
      },
    );

    await expectOk(lease.sealForHandoff());
    expect(readFileFault.calls).toBeGreaterThanOrEqual(2);
    expect(await readJson(lockPath)).toMatchObject({
      state: 'sealed',
      owner_id: lease.ownerId,
    });
    await enoent(fs.lstat(`${lockPath}.claim`));
  });

  // 【補足】候補が主ロック位置に居座ったまま（放棄された）場合は、封印を Unavailable で失敗させ、
  // 候補・クレーム・退避ファイルをすべてそのまま残す（他者の記録を上書きしない、安全側に失敗）。
  it('fails closed when a primary candidate is abandoned during sealing', async () => {
    const { lease, lockPath } = await leaseFor(
      'sealed-abandoned-candidate-session',
    );
    const activeRaw = await fs.readFile(lockPath, 'utf8');
    const candidateRaw = JSON.stringify({
      ...(JSON.parse(activeRaw) as Record<string, unknown>),
      owner_id: 'abandoned-candidate',
    });
    const retiredPath = ownedPath(lockPath, 'handoff', lease.ownerId);
    onRename(lockPath, retiredPath, () =>
      fs.writeFile(lockPath, candidateRaw, 'utf8'),
    );

    await expectUnavailable(lease.sealForHandoff());
    await expectFile(lockPath, candidateRaw);
    await expectFile(`${lockPath}.claim`, activeRaw);
    await expectFile(retiredPath, activeRaw);
  });

  // 【補足】ロールバック中（sealed 記録を unlink した直後）に候補が現れた場合も、その撤退を待ってから
  // 元の active 記録を復元し、クレームと退避ファイルを片付けることを検証する。
  it('waits for a claim-aware primary candidate while rolling back sealing', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'sealed-rollback-candidate-session',
      TAIL,
    );
    const activeRaw = await fs.readFile(lockPath, 'utf8');
    const active = JSON.parse(activeRaw) as Record<string, unknown>;
    const candidateRaw = JSON.stringify({
      ...active,
      owner_id: 'rollback-candidate',
    });
    onLink(ownedPath(lockPath, 'sealed-candidate', lease.ownerId), lockPath, {
      afterLink: () => {
        failLstat(fixture.transcriptPath, 1);
        unlinkFault.path = lockPath;
        unlinkFault.afterUnlink = async () => {
          unlinkFault.path = undefined;
          await fs.writeFile(lockPath, candidateRaw, 'utf8');
          readFileFault.path = lockPath;
          readFileFault.triggerCall = 2;
          readFileFault.afterRead = () => fs.unlink(lockPath);
        };
      },
    });

    await expectUnavailable(lease.sealForHandoff());
    await expectFile(lockPath, activeRaw);
    await enoent(fs.lstat(`${lockPath}.claim`));
    await enoent(fs.lstat(ownedPath(lockPath, 'handoff', lease.ownerId)));
  });

  // 【補足】ロールバック中に現れた候補が撤退しない場合は、復元せずに安全側に失敗し、候補・クレーム・退避ファイルを残す。
  it('fails closed when a primary candidate is abandoned during rollback', async () => {
    const { fixture, lease, lockPath } = await leaseFor(
      'sealed-rollback-abandoned-candidate-session',
      TAIL,
    );
    const activeRaw = await fs.readFile(lockPath, 'utf8');
    const candidateRaw = JSON.stringify({
      ...(JSON.parse(activeRaw) as Record<string, unknown>),
      owner_id: 'abandoned-rollback-candidate',
    });
    const retiredPath = ownedPath(lockPath, 'handoff', lease.ownerId);
    onLink(ownedPath(lockPath, 'sealed-candidate', lease.ownerId), lockPath, {
      afterLink: () => {
        failLstat(fixture.transcriptPath, 1);
        unlinkFault.path = lockPath;
        unlinkFault.throwAfterUnlink = true;
        unlinkFault.afterUnlink = async () => {
          unlinkFault.path = undefined;
          await fs.writeFile(lockPath, candidateRaw, 'utf8');
        };
      },
    });

    await expectUnavailable(lease.sealForHandoff());
    await expectFile(lockPath, candidateRaw);
    await expectFile(`${lockPath}.claim`, activeRaw);
    await expectFile(retiredPath, activeRaw);
  });

  // 【補足】封印の遷移中（主ロックを退避した直後）に別の主ロック（後継者）が置かれた場合、決して上書きしない。
  // リースは解放済み扱いになり、後継者のロックとクレームはそのまま残る。
  it('never overwrites a primary installed during the sealing transition', async () => {
    const { lease, lockPath } = await leaseFor('sealed-successor-session');
    const successorRaw = '{"successor":true}';
    onRename(lockPath, ownedPath(lockPath, 'handoff', lease.ownerId), () =>
      fs.writeFile(lockPath, successorRaw, 'utf8'),
    );

    await expectUnavailable(lease.sealForHandoff());
    expect(lease.isReleased).toBe(true);
    await expectFile(lockPath, successorRaw);
    await expect(fs.lstat(`${lockPath}.claim`)).resolves.toBeDefined();
  });

  // 【補足】ここから証明付き引き継ぎ（takeover）側のテスト。2 つの子プロセスが同時に certified 取得しても
  // 勝者はちょうど 1 つであることを検証する。
  it('elects exactly one certified replacement for a sealed session', async () => {
    const { fixture } = await sealedLease('sealed-race-session', TAIL);
    await expectOneWinner(certified(fixture));
  });

  // 【補足】引き継ぎ競争の敗者側: 自分がクレームを設置した直後に、別の勝者が主ロックを自分の active 記録に置き換えていた場合、
  // 遷移を始める前に自分のクレームを解放して Conflict を返すことを検証する（勝者のロックは変えない）。
  it('releases a losing takeover claim before its transition starts', async () => {
    const { fixture, lockPath } = await sealedLease(
      'takeover-pre-transition-loser-session',
    );
    let winnerRaw = '';
    claimInstallFault.path = `${lockPath}.claim`;
    claimInstallFault.afterInstall = async () => {
      const contender = await readJson(`${lockPath}.claim`);
      winnerRaw = JSON.stringify({
        ...contender,
        owner_id: 'certified-winner',
      });
      await fs.unlink(lockPath);
      await fs.writeFile(lockPath, winnerRaw, 'utf8');
    };

    await expectConflict(acquire(certified(fixture)));
    await expectFile(lockPath, winnerRaw);
    await enoent(fs.lstat(`${lockPath}.claim`));
  });

  // 【補足】以下 3 件は引き継ぎ時の「効果後エラー」の照合: 主ロックへの active 記録の link、クレームの link、
  // クレームの unlink がいずれも成功後にエラーを返しても、取得は成功しクレームは残らない。
  it('reconciles a takeover error reported after the active primary is installed', async () => {
    const { fixture, lockPath } = await sealedLease(
      'takeover-after-effect-session',
    );
    onLink(`${lockPath}.claim`, lockPath, { throwAfterLink: true });

    const replacement = await acquire(certified(fixture));
    expect(await readJson(lockPath)).toMatchObject({
      schema_version: 2,
      state: 'active',
      owner_id: replacement.ownerId,
    });
    await replacement.release();
  });

  it('reconciles a takeover claim link error after effect', async () => {
    const { fixture, lockPath } = await sealedLease(
      'takeover-claim-link-session',
    );
    failClaimAfterEffect(lockPath, 'link');

    const replacement = await acquire(certified(fixture));
    await enoent(fs.lstat(`${lockPath}.claim`));
    expect(await readJson(lockPath)).toMatchObject({
      state: 'active',
      owner_id: replacement.ownerId,
    });
    await replacement.release();
  });

  it('reconciles a takeover claim unlink error after effect', async () => {
    const { fixture, lockPath } = await sealedLease(
      'takeover-claim-unlink-session',
    );
    failClaimAfterEffect(lockPath, 'unlink');

    const replacement = await acquire(certified(fixture));
    await enoent(fs.lstat(`${lockPath}.claim`));
    expect(await readJson(lockPath)).toMatchObject({
      state: 'active',
      owner_id: replacement.ownerId,
    });
    await replacement.release();
  });

  // 【補足】active 記録を設置した直後にクレームが後継者のものに差し替えられ、後続検証も失敗した場合、
  // 引き継ぎはロールバックせずに Unavailable で失敗し、後継者のクレームを残す（封印側の同名テストの引き継ぎ版）。
  it('does not roll back takeover after claim ownership changes', async () => {
    const { fixture, lockPath } = await sealedLease(
      'takeover-changed-claim-session',
      TAIL,
    );
    const successorClaim = '{"successorClaim":true}';
    onLink(`${lockPath}.claim`, lockPath, {
      afterLink: async () => {
        await fs.unlink(`${lockPath}.claim`);
        await fs.writeFile(`${lockPath}.claim`, successorClaim, 'utf8');
        failLstat(fixture.transcriptPath, 1);
      },
    });

    await expectUnavailable(acquire(certified(fixture)));
    await expectFile(`${lockPath}.claim`, successorClaim);
    expect(await readJson(lockPath)).toMatchObject({ state: 'active' });
  });

  // 【補足】引き継ぎのロールバックで封印済みロックを主ロックの位置へ戻せなかった場合、クレーム（取得しようとした
  // active 記録）と退避した封印記録（`.sealed.<旧ownerId>.<新ownerId>`）を残して保全し、
  // 以後の通常取得・certified 取得をどちらも Unavailable で拒否することを検証する。
  it('retains the claim when takeover rollback cannot restore the primary', async () => {
    const { fixture, lease, lockPath } = await sealedLease(
      'takeover-rollback-failure-session',
      TAIL,
    );
    const sealedRaw = await fs.readFile(lockPath, 'utf8');
    onLink(`${lockPath}.claim`, lockPath, {
      afterLink: () => {
        failLstat(fixture.transcriptPath, 1);
        restoreLinkFault.linkTo = lockPath;
        restoreLinkFault.remainingFailures = 1;
      },
    });

    await expectUnavailable(acquire(certified(fixture)));
    await enoent(fs.lstat(lockPath));
    const claim = await readJson<{ owner_id: string; state: string }>(
      `${lockPath}.claim`,
    );
    expect(claim.state).toBe('active');
    await expectFile(
      `${ownedPath(lockPath, 'sealed', lease.ownerId)}.${encodeURIComponent(
        claim.owner_id,
      )}`,
      sealedRaw,
    );
    await fs.appendFile(fixture.transcriptPath, '{"external":true}\n');
    await expectUnavailable(acquire(fixture.options));
    await expectUnavailable(acquire(certified(fixture)));
  });

  // 【補足】引き継ぎの遷移中（主ロックの rename 直後）に他者が主ロックを置いたら、決して上書きせず、
  // Unavailable で失敗してクレームを残すことを検証する。
  it('never overwrites a primary installed during the takeover transition', async () => {
    const { fixture, lockPath } = await sealedLease(
      'takeover-successor-session',
    );
    const successorRaw = '{"successor":true}';
    onRename(lockPath, undefined, () =>
      fs.writeFile(lockPath, successorRaw, 'utf8'),
    );

    await expectUnavailable(acquire(certified(fixture)));
    await expectFile(lockPath, successorRaw);
    await expect(fs.lstat(`${lockPath}.claim`)).resolves.toBeDefined();
  });

  // 【補足】封印後にトランスクリプトが追記・切り詰め・差し替えのいずれかで変わった場合、証明と一致しないので
  // certified 取得は Changed で拒否し、封印済みロックはそのまま残すことを検証する。
  // `as const` により mutation の型が 'append' | 'truncate' | 'replace' のユニオン型になる。
  it.each(['append', 'truncate', 'replace'] as const)(
    'retains a sealed lock when the transcript proof changes by %s',
    async (mutation) => {
      const { fixture, lockPath } = await sealedLease(
        `sealed-${mutation}-session`,
        TAIL,
      );
      const sealedRaw = await fs.readFile(lockPath, 'utf8');
      if (mutation === 'append') {
        await fs.appendFile(fixture.transcriptPath, '{"external":true}\n');
      } else if (mutation === 'truncate') {
        await fs.truncate(fixture.transcriptPath, 0);
      } else {
        const replacementPath = `${fixture.transcriptPath}.replacement`;
        await fs.writeFile(replacementPath, '{"record":"evil"}\n');
        await fs.rename(replacementPath, fixture.transcriptPath);
      }

      await expectChanged(acquire(certified(fixture)));
      await expectFile(lockPath, sealedRaw);
    },
  );

  // 【補足】封印記録のハッシュが「形式は正しいが一致しない」なら Changed、「形式自体が不正」なら Unavailable と
  // 区別して扱い、どちらでも封印済みロックを変更しないことを検証する。
  it.each([
    ['valid but mismatched', '0'.repeat(64), SessionTranscriptChangedError],
    ['malformed', 'invalid', SessionWriterUnavailableError],
  ])(
    'retains a sealed primary with a %s transcript digest',
    async (_description, sha256, ErrorType) => {
      const { fixture, lockPath } = await sealedLease('sealed-proof-session');
      const sealed = await readJson<{ transcript: { sha256: string } }>(
        lockPath,
      );
      sealed.transcript.sha256 = sha256;
      const sealedRaw = JSON.stringify(sealed);
      await fs.writeFile(lockPath, sealedRaw);

      await rejectsAs(ErrorType)(acquire(certified(fixture)));
      await expectFile(lockPath, sealedRaw);
    },
  );

  // 【補足】以前の遷移のクレームが残っている（遷移が途中で止まった可能性がある）場合、certified 取得は
  // 封印済みロックに触れずに Unavailable で失敗する。
  it('fails closed without changing a sealed primary when a claim remains', async () => {
    const { fixture, lockPath } = await sealedLease('sealed-claim-session');
    const sealedRaw = await fs.readFile(lockPath, 'utf8');
    await fs.writeFile(`${lockPath}.claim`, '{"residual":true}');

    await expectUnavailable(acquire(certified(fixture)));
    await expectFile(lockPath, sealedRaw);
  });

  // 【補足】解放済みのリースに対して後から release() を再度呼んでも、後継者が取得した新しいロックを消さないことを検証する
  // （後継者はその後も追記できる）。
  it('cannot remove a successor lock after release commits', async () => {
    const { fixture, lease } = await leaseFor();
    await lease.release();
    const successor = await acquire(fixture.options);

    await expectOk(lease.release());
    await expect(successor.appendJsonLine({ successor: true })).resolves.toBe(
      undefined,
    );
    await successor.release();
  });

  // 【補足】死んだ所有者の stale ロックを 2 つのプロセスが同時に回収しようとしても、勝者は 1 つだけであることを検証する。
  it('elects only one stale-lock reclaimer across processes', async () => {
    const fixture = await createFixture();
    await crashedOwner(fixture);
    await expectOneWinner(fixture.options);
  });

  // 【補足】回収の排他制御には `<lock>.reclaim.<旧ownerId>` という「回収ガード」ファイルを使う。
  // 回収者がガードを持ったまま死んでも（ここではガードを手で作って再現）、次の取得者が回収して取得できることを検証する。
  // ガードが永遠に残って誰も取得できなくなる（デッドロック）のを防ぐ。
  it('recovers after a stale-lock reclaimer dies while holding its guard', async () => {
    const fixture = await createFixture();
    const acquired = await crashedOwner(fixture);
    expect(acquired.ownerId).toBeDefined();

    const reclaimPath = ownedPath(
      fixture.lockPath,
      'reclaim',
      acquired.ownerId!,
    );
    await fs.copyFile(fixture.lockPath, reclaimPath);

    const replacement = await acquire(fixture.options);
    await replacement.release();
  });

  // 【補足】回収後、ガードの後片付けが既に（別の経路で）完了していても、取得した主ロックは消さず保持したままにする。
  // その後の取得は Conflict になることで、主ロックが正しく残っていることを確認している。
  it('keeps the primary lock when reclaim guard cleanup is already complete', async () => {
    const fixture = await createFixture();
    const acquired = await crashedOwner(fixture);
    expect(acquired.ownerId).toBeDefined();

    const reclaimPath = ownedPath(
      fixture.lockPath,
      'reclaim',
      acquired.ownerId!,
    );
    const replacement = await acquire({
      ...fixture.options,
      onOwnershipAcquired: () => unlinkSync(reclaimPath),
    });

    expect((await fs.lstat(fixture.lockPath)).isFile()).toBe(true);
    await expectConflict(acquire(fixture.options));
    await replacement.release();
  });

  // 【補足】実際に起きた障害（incident）の再現テスト。
  // 1. プロセス A がセッションを保持中、別プロセス B の取得は Conflict
  // 2. A が最終回答を追記して解放
  // 3. B が取得後に SessionService.loadSession() で読み直すと、A の最終回答が末尾になっている
  // 4. B の ChatRecordingService が新しいユーザー発言を記録すると、その parentUuid が A の最終回答に繋がる
  // 取得前の古い内容のまま書き始めると、A の最終回答が会話の鎖から外れて失われる。これを防ぐことを確認する。
  // Config は ChatRecordingService が使うメソッドだけを持つスタブ（`as unknown as Config` で型を合わせる）。
  it('reloads the authoritative tail before the next writer appends', async () => {
    const sessionId = 'incident-session';
    const fixture = await createFixture(sessionId);
    const firstUser = record(
      fixture,
      'user-1',
      null,
      'user',
      '看下调度的 wiki',
    );
    const firstToolTail = record(
      fixture,
      'tool-tail',
      firstUser.uuid,
      'assistant',
      'first tool result',
    );
    await writeTranscript(fixture, jsonl(firstUser, firstToolTail));

    const processA = startLeaseProcess();
    await childOk(processA, { type: 'acquire', options: fixture.options });
    await expectConflict(acquire(fixture.options));

    const finalAnswer = record(
      fixture,
      'final-answer',
      firstToolTail.uuid,
      'assistant',
      '完整调度 Wiki 回答',
    );
    await childOk(processA, { type: 'append', value: finalAnswer });
    await childOk(processA, { type: 'release' });

    const processBLease = await acquire(fixture.options);
    const sessionService = sessionServiceFor(fixture);
    const authoritative = await sessionService.loadSession(sessionId);
    expect(authoritative?.lastCompletedUuid).toBe(finalAnswer.uuid);
    expect(
      authoritative?.conversation.messages.map((message) => message.uuid),
    ).toEqual([firstUser.uuid, firstToolTail.uuid, finalAnswer.uuid]);

    const config = {
      getSessionId: () => sessionId,
      getResumedSessionData: () => authoritative,
      getProjectRoot: () => fixture.projectRoot,
      getCliVersion: () => 'test',
      getModel: () => 'test',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
    } as unknown as Config;
    const recorder = new ChatRecordingService(config);
    recorder.activate(processBLease, authoritative);
    recorder.recordUserMessage([{ text: '你好' }]);
    await recorder.flush();
    await recorder.close();

    const physicalRecords = await readRecords(fixture.transcriptPath);
    expect(physicalRecords.at(-1)?.parentUuid).toBe(finalAnswer.uuid);
    const reloaded = await sessionService.loadSession(sessionId);
    expect(
      reloaded?.conversation.messages.map((message) => message.uuid),
    ).toEqual(physicalRecords.map((message) => message.uuid));
  });
});

// 【補足】「ツール分岐の復元（restoreToolBranch）」を、実際にディスクへ書かれたトランスクリプトのバイト列で検証するテスト群。
// restoreToolBranch() は ChatRecordingService のメソッドで、チェックポイント（過去のツール呼び出し時点）まで
// 会話を巻き戻し（rewind 記録を追加）、そのツールを再実行した「新しい実際の結果」を元の呼び出し ID に結び付けて記録する。
// トランスクリプトは追記専用なので、古い記録は物理的には残り、prepareTranscriptRecords() が rewind 記録を解釈して
// 「現在有効な分岐（selected）」だけを選び出す。ここでは物理的な内容と有効な分岐の両方を確認する。
describe('restore checkpoint branch on confirmed real transcript bytes', () => {
  // 【補足】各テスト共通のセットアップ。本物の ACP Config（書き込みリース有効）を初期化し、次の会話を記録する:
  // 1. ORIGINAL_USER（プロンプト ID `<sessionId>########0`、daemon 側 ID 'daemon-original'）
  // 2. アシスタントの edit ツール呼び出し call-a（parallel=true なら並列呼び出し call-b も）
  // 3. call-a の古い結果 OLD_A（parallel なら call-b の OLD_B_SUCCESS も）
  // 4. 捨てられる予定の回答・後続のユーザー発言・回答（DISCARDED_*）
  // その上で、call-a を再実行した新しい結果（NEW_A_ACTUAL_NOT_OLD、画像・テキストの付随パート付き）で
  // 復元するための input を組み立てて run に渡す。truncatedCount: 3 は巻き戻しで切り捨てる記録数。
  // isCurrent は「この復元要求がまだ最新か」を判定するコールバック（古くなった要求は書き込まずに false を返す）。
  // Parameters<ChatRecordingService['restoreToolBranch']>[0] は「そのメソッドの第 1 引数の型」を取り出す型演算。
  async function restoreFixture(
    run: (value: {
      fixture: Fixture;
      recorder: ChatRecordingService;
      input: Parameters<ChatRecordingService['restoreToolBranch']>[0];
    }) => Promise<void>,
    parallel = false,
  ) {
    const fixture = await createFixture('restore-real-disk');
    const config = createConfig(fixture);
    await initializeConfig(config);
    const recorder = config.getChatRecordingService();
    if (!recorder) throw new Error('Real initialized recorder missing');
    const args = {
      file_path: path.join(fixture.projectRoot, 'owned-a'),
      old_string: 'A',
      new_string: 'B',
    };
    const siblingArgs = {
      file_path: path.join(fixture.projectRoot, 'owned-b'),
      old_string: 'X',
      new_string: 'Y',
    };
    const promptId = `${fixture.options.sessionId}########0`;
    try {
      recorder.recordUserMessage(
        'ORIGINAL_USER',
        undefined,
        { displayText: 'Original title input', hookContext: '' },
        promptId,
        'daemon-original',
      );
      recorder.recordAssistantTurn({
        model: 'test-model',
        message: [
          { functionCall: { id: 'call-a', name: 'edit', args } },
          ...(parallel
            ? [
                {
                  functionCall: {
                    id: 'call-b',
                    name: 'edit',
                    args: siblingArgs,
                  },
                },
              ]
            : []),
        ],
      });
      recorder.recordToolResult(
        [
          {
            functionResponse: {
              id: 'call-a',
              name: 'edit',
              response: { output: 'OLD_A' },
            },
          },
        ],
        { callId: 'call-a', status: 'success' },
      );
      if (parallel)
        recorder.recordToolResult(
          [
            {
              functionResponse: {
                id: 'call-b',
                name: 'edit',
                response: { output: 'OLD_B_SUCCESS' },
              },
            },
          ],
          { callId: 'call-b', status: 'success' },
        );
      recorder.recordAssistantTurn({
        model: 'test-model',
        message: 'DISCARDED_INITIAL_ANSWER',
      });
      recorder.recordUserMessage(
        'DISCARDED_LATER_USER',
        undefined,
        undefined,
        undefined,
        'daemon-discarded',
      );
      recorder.recordAssistantTurn({
        model: 'test-model',
        message: 'DISCARDED_LATER_ANSWER',
      });
      await recorder.flush();
      const input: Parameters<ChatRecordingService['restoreToolBranch']>[0] = {
        sessionId: fixture.options.sessionId,
        originalCallId: 'call-a',
        name: 'edit',
        args,
        promptId,
        execution: { callId: 'physical-new-a', name: 'edit', args },
        responseParts: [
          {
            functionResponse: {
              id: 'physical-new-a',
              name: 'edit',
              response: { output: 'NEW_A_ACTUAL_NOT_OLD' },
            },
          },
          { inlineData: { mimeType: 'image/png', data: 'TkVX' } },
          { text: 'NEW_TRAILING_CONTEXT' },
        ],
        toolCallResult: {
          callId: 'physical-new-a',
          status: 'success',
          resultDisplay: 'NEW_DISPLAY',
        },
        truncatedCount: 3,
        survivingFileHistorySnapshots: [],
        isCurrent: () => true,
      };
      await run({ fixture, recorder, input });
    } finally {
      await recorder.close().catch(() => undefined);
    }
  }

  // 【補足】ツール分岐の復元後に新しいプロンプトを記録し、さらにそれを通常の巻き戻しで取り消した場合、
  // 復元で残した祖先（ORIGINAL_USER と新しい結果）は保たれ、捨てた分岐（DISCARDED_*、NEXT_AFTER_RESTORE）は
  // 再開時の会話に現れないことを検証する。
  // あわせて、巻き戻し用のターン番号（getRewindTurnIndex）と daemon 側プロンプト ID の対応が、
  // 復元によって正しく更新される（捨てたターンは -1 / undefined になる）ことも確認する。
  it('keeps retained ancestry when a new prompt is rewound after restoring a tool branch', async () => {
    await restoreFixture(async ({ fixture, recorder, input }) => {
      const original = await readRecords(fixture.transcriptPath);
      const discarded = original.find(
        (record) =>
          record.type === 'user' &&
          record.message?.parts?.some(
            (part) => part.text === 'DISCARDED_LATER_USER',
          ),
      );
      expect(discarded).toBeDefined();
      const discardedId = getRecordRewindId(discarded!);
      expect(discardedId).toBeDefined();
      expect(recorder.getRewindDaemonPromptId(input.promptId!)).toBe(
        'daemon-original',
      );
      expect(recorder.getRewindDaemonPromptId(discardedId!)).toBe(
        'daemon-discarded',
      );
      expect(await recorder.restoreToolBranch(input)).toBe(true);
      expect(recorder.getRewindTurnIndex(input.promptId!)).toBe(0);
      expect(recorder.getRewindTurnIndex(discardedId!)).toBe(-1);
      expect(recorder.getRewindDaemonPromptId(input.promptId!)).toBe(
        'daemon-original',
      );
      expect(recorder.getRewindDaemonPromptId(discardedId!)).toBeUndefined();

      const nextPromptId = `${input.sessionId}########2`;
      recorder.recordUserMessage(
        'NEXT_AFTER_RESTORE',
        undefined,
        undefined,
        nextPromptId,
        'daemon-after-restore',
      );
      expect(recorder.getRewindDaemonPromptId(nextPromptId)).toBe(
        'daemon-after-restore',
      );
      const index = recorder.getRewindTurnIndex(nextPromptId);
      expect(index).toBe(1);
      recorder.rewindRecording(index, { truncatedCount: 1 }, []);
      recorder.recordUserMessage('SUCCESSOR_AFTER_REWIND');
      await recorder.flush();
      await recorder.close();

      const active = prepareTranscriptRecords(
        await readRecords(fixture.transcriptPath),
      ).records as ChatRecord[];
      const resumed = await sessionServiceFor(fixture).loadSession(
        input.sessionId,
      );
      expect(resumed?.conversation.messages).toEqual(active);
      const text = JSON.stringify(resumed?.conversation.messages);
      expect(text).toContain('ORIGINAL_USER');
      expect(text).toContain('NEW_A_ACTUAL_NOT_OLD');
      expect(text).toContain('SUCCESSOR_AFTER_REWIND');
      expect(text).not.toContain('DISCARDED_');
      expect(text).not.toContain('NEXT_AFTER_RESTORE');
    });
  });

  // 【補足】並列呼び出し（call-a と call-b）のケース。復元後の有効な分岐では:
  // - アシスタントの元の呼び出しパート（call-a, call-b）は両方とも残す（モデルの発言を改変しない）
  // - ツール結果は選択された call-a の新しい結果 1 件だけ。新しい実行 ID（physical-new-a）は元の ID（call-a）に
  //   付け替え、画像・テキストの付随パートもそのまま保つ
  // - call-b の古い成功結果（OLD_B_SUCCESS）は復活させない（API 履歴でも call-b の結果は 0 件 = 未解決のまま）
  // - 物理ファイルには古い結果が残っているが、有効な分岐には含まれない
  // - 呼び出し側から渡した input（responseParts, execution）は破壊的に変更しない
  it('retains all original parallel call parts, persists only selected NEW result and excludes old sibling success', async () => {
    await restoreFixture(async ({ fixture, recorder, input }) => {
      const originalParts = structuredClone(input.responseParts);
      // This is the actual pre-effects API, with real user-ancestor prompt identity.
      // これは実際の「副作用前（pre-effects）」の API で、本物のユーザー祖先のプロンプト ID を使っている。
      // assertRestoreToolBranchAnchor() はファイルを書き換える前に、復元の基点（アンカー）が正しいかだけを確認する。
      expect(() => recorder.assertRestoreToolBranchAnchor(input)).not.toThrow();
      expect(await recorder.restoreToolBranch(input)).toBe(true);
      await recorder.flush();
      const physical = await readRecords(fixture.transcriptPath);
      expect(JSON.stringify(physical)).toContain('OLD_A');
      expect(JSON.stringify(physical)).toContain('OLD_B_SUCCESS');
      const selected = prepareTranscriptRecords(physical)
        .records as ChatRecord[];
      expect(JSON.stringify(selected)).not.toContain('OLD_A');
      expect(JSON.stringify(selected)).not.toContain('OLD_B_SUCCESS');
      expect(JSON.stringify(selected)).not.toContain('DISCARDED_');
      const calls = selected
        .flatMap((record) => record.message?.parts ?? [])
        .filter((part) => part.functionCall);
      expect(calls.map((part) => part.functionCall?.id)).toEqual([
        'call-a',
        'call-b',
      ]);
      const results = selected.filter(
        (record) => record.type === 'tool_result',
      );
      expect(results).toHaveLength(1);
      expect(results[0].message?.parts).toEqual([
        {
          functionResponse: {
            id: 'call-a',
            name: 'edit',
            response: { output: 'NEW_A_ACTUAL_NOT_OLD' },
          },
        },
        originalParts[1],
        originalParts[2],
      ]);
      expect(results[0].toolCallResult).toMatchObject({
        callId: 'call-a',
        status: 'success',
        resultDisplay: 'NEW_DISPLAY',
      });
      expect(input.responseParts).toEqual(originalParts);
      expect(input.execution.callId).toBe('physical-new-a');
      const resumed = await sessionServiceFor(fixture).loadSession(
        input.sessionId,
      );
      expect(
        resumed?.conversation.messages.map((record) => record.uuid),
      ).toEqual(selected.map((record) => record.uuid));
      const api = buildApiHistoryFromConversation({ messages: selected });
      expect(
        api
          .flatMap((content) => content.parts ?? [])
          .filter((part) => part.functionResponse?.id === 'call-a'),
      ).toHaveLength(1);
      expect(
        api
          .flatMap((content) => content.parts ?? [])
          .filter((part) => part.functionResponse?.id === 'call-b'),
      ).toHaveLength(0);
      // B is explicitly unresolved; no claim of a completed multi-tool/cold UI contract.
      // B は明示的に未解決のまま。複数ツールの完了やコールドロード時の UI の約束事までは主張しない。
    }, true);
  });

  // 【補足】再実行の結果が error / cancelled の場合も、その実際の状態を記録し、古い成功結果（OLD_A）を復活させないことを検証する。
  it.each(['error', 'cancelled'] as const)(
    'records actual %s without reviving old success',
    async (status) => {
      await restoreFixture(async ({ fixture, recorder, input }) => {
        expect(
          await recorder.restoreToolBranch({
            ...input,
            responseParts: [
              {
                functionResponse: {
                  id: 'physical-new-a',
                  name: 'edit',
                  response: { error: `NEW_${status}` },
                },
              },
            ],
            toolCallResult: { callId: 'physical-new-a', status },
          }),
        ).toBe(true);
        await recorder.flush();
        const selected = prepareTranscriptRecords(
          await readRecords(fixture.transcriptPath),
        ).records as ChatRecord[];
        expect(
          selected.find((record) => record.type === 'tool_result')
            ?.toolCallResult?.status,
        ).toBe(status);
        expect(JSON.stringify(selected)).toContain(`NEW_${status}`);
        expect(JSON.stringify(selected)).not.toContain('OLD_A');
      });
    },
  );

  // 【補足】Workflow モード（セッション単位の設定）の現在値が、ツール分岐の復元とコールドロード（再開時の読み込み）を経ても
  // 保たれることを検証する。同じ値の再記録ではファイルに何も追記しない（重複記録しない）ことも確認する。
  it.each([true, false])(
    'preserves the current Workflow mode %s across tool restore and cold load',
    async (enabled) => {
      await restoreFixture(async ({ fixture, recorder, input }) => {
        await recorder.recordSessionWorkflowMode(!enabled);
        await recorder.recordSessionWorkflowMode(enabled);
        expect(await recorder.restoreToolBranch(input)).toBe(true);
        await recorder.flush();
        const selected = prepareTranscriptRecords(
          await readRecords(fixture.transcriptPath),
        ).records;
        expect(
          selected
            .filter((record) => record.subtype === 'session_workflow_mode')
            .map((record) => record.systemPayload),
        ).toEqual([{ enabled }]);
        expect(recorder.getSessionWorkflowMode()).toBe(enabled);

        const before = await fs.readFile(fixture.transcriptPath, 'utf8');
        await recorder.recordSessionWorkflowMode(enabled);
        await recorder.flush();
        expect(await fs.readFile(fixture.transcriptPath, 'utf8')).toBe(before);
        await recorder.close();
        const resumed = await sessionServiceFor(fixture).loadSession(
          input.sessionId,
        );
        expect(
          resumed?.conversation.messages
            .filter((record) => record.subtype === 'session_workflow_mode')
            .map((record) => record.systemPayload),
        ).toEqual([{ enabled }]);
      });
    },
  );

  // 【補足】復元時に、巻き戻しで切り捨てられる範囲にあったモデル選択・承認モード・カスタムタイトルなどの
  // セッションメタデータを、有効な分岐の末尾に再記録して失わないこと、生き残ったファイル履歴スナップショットを
  // シリアライズ形式で書くことを検証する。タイトル生成用のユーザー表示テキストも元のものが維持される。
  it('retains actual model/approval/title metadata and serialized surviving file snapshots', async () => {
    await restoreFixture(async ({ fixture, recorder, input }) => {
      await recorder.recordSessionModel({
        modelId: 'selected-model',
        authType: 'openai',
      });
      await recorder.recordSessionApprovalMode({ mode: ApprovalMode.DEFAULT });
      await recorder.recordCustomTitle('Selected custom title');
      const snapshot = {
        promptId: input.promptId!,
        trackedFileBackups: {},
        timestamp: new Date('2026-10-23T00:00:00Z'),
      };
      expect(
        await recorder.restoreToolBranch({
          ...input,
          survivingFileHistorySnapshots: [snapshot],
        }),
      ).toBe(true);
      await recorder.flush();
      const selected = prepareTranscriptRecords(
        await readRecords(fixture.transcriptPath),
      ).records;
      for (const subtype of [
        'session_model',
        'session_approval_mode',
        'custom_title',
        'file_history_snapshot',
      ])
        expect(selected.some((record) => record.subtype === subtype)).toBe(
          true,
        );
      expect(
        selected.findLast((record) => record.subtype === 'session_model')
          ?.systemPayload,
      ).toMatchObject({ modelId: 'selected-model', authType: 'openai' });
      expect(
        selected.findLast(
          (record) => record.subtype === 'session_approval_mode',
        )?.systemPayload,
      ).toEqual({ mode: ApprovalMode.DEFAULT });
      expect(
        selected.findLast(
          (record) => record.subtype === 'file_history_snapshot',
        )?.systemPayload,
      ).toEqual({ snapshots: [serializeSnapshot(snapshot)] });
      expect(recorder.getUserDisplayTextsForTitle()).toEqual([
        'Original title input',
      ]);
    });
  });

  // 【補足】ユーザーが承認時に引数を変更して再実行した（execution.args が元と異なる）場合でも、
  // モデルの元の呼び出しパートの引数は書き換えず、新しい結果を元の呼び出し ID に結び付けることを検証する。
  // モデルの発言（呼び出し）を改変すると、モデルが「自分はそう言っていない」履歴を見ることになる。
  it('keeps the original model anchor when publishing an authorized replay with different execution arguments', async () => {
    await restoreFixture(async ({ fixture, recorder, input }) => {
      input.execution.args = { ...input.args, new_string: 'USER_APPROVED' };
      expect(await recorder.restoreToolBranch(input)).toBe(true);
      await recorder.flush();
      const selected = prepareTranscriptRecords(
        await readRecords(fixture.transcriptPath),
      ).records as ChatRecord[];
      const call = selected
        .flatMap((record) => record.message?.parts ?? [])
        .find(
          (part) => part.functionCall?.id === input.originalCallId,
        )?.functionCall;
      expect(call?.args).toEqual(input.args);
      const result = selected.findLast(
        (record) => record.type === 'tool_result',
      );
      expect(result?.message?.parts?.[0].functionResponse?.id).toBe(
        input.originalCallId,
      );
      expect(result?.message?.parts?.[0].functionResponse?.response).toEqual({
        output: 'NEW_A_ACTUAL_NOT_OLD',
      });
      const resumed = await sessionServiceFor(fixture).loadSession(
        input.sessionId,
      );
      expect(
        resumed?.conversation.messages.map((record) => record.uuid),
      ).toEqual(selected.map((record) => record.uuid));
    });
  });

  // 【補足】副作用前の受け入れ判定（admission）で、基点が不正なケースはすべて拒否し、トランスクリプトを一切変更しないことを検証する:
  // 呼び出し ID が無い / 別セッション / 別プロンプト / 同じ ID の呼び出しが複数（曖昧） / 元の引数と一致しない。
  // 誤った基点で巻き戻すと、無関係な会話を消してしまう。
  it.each([
    'missing',
    'wrong session',
    'wrong prompt',
    'ambiguous',
    'wrong original args',
  ] as const)(
    'pre-effects admission refuses %s without any transcript mutation',
    async (mode) => {
      await restoreFixture(async ({ fixture, recorder, input }) => {
        if (mode === 'ambiguous') {
          recorder.recordAssistantTurn({
            model: 'test-model',
            message: [
              {
                functionCall: { id: 'call-a', name: 'edit', args: input.args },
              },
            ],
          });
          await recorder.flush();
        }
        const before = await fs.readFile(fixture.transcriptPath);
        const invalid = {
          ...input,
          ...(mode === 'missing' ? { originalCallId: 'absent' } : {}),
          ...(mode === 'wrong session'
            ? { sessionId: 'different-session' }
            : {}),
          ...(mode === 'wrong prompt' ? { promptId: 'wrong-prompt' } : {}),
          ...(mode === 'wrong original args'
            ? { args: { ...input.args, new_string: 'NOT_THE_MODEL_CALL' } }
            : {}),
        };
        expect(() => recorder.assertRestoreToolBranchAnchor(invalid)).toThrow();
        await expect(recorder.restoreToolBranch(invalid)).rejects.toThrow();
        expect(await fs.readFile(fixture.transcriptPath)).toEqual(before);
      });
    },
  );

  // 【補足】復元より前に記録した発言（HELD_PRECOMMIT）の書き込みを一時停止させ、その間に復元を要求したあと
  // isCurrent を false にし（要求が古くなった）、後続の発言（HEALTHY_SUCCESSOR）を記録する。
  // 書き込み再開後、復元は false（実行せず）で、rewind 記録も書かれず、後続の発言が元の分岐に残ることを検証する。
  // 実際のフラッシュ待ちの後で所有権と最新性を再確認していないと、古い要求が新しい会話を巻き戻してしまう。
  it('rechecks ownership after a held real flush and preserves successor bytes on the original branch', async () => {
    await restoreFixture(async ({ fixture, recorder, input }) => {
      let release!: () => void;
      writeFault.contains = 'HELD_PRECOMMIT';
      writeFault.wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        writeFault.onEntered = resolve;
      });
      recorder.recordUserMessage('HELD_PRECOMMIT');
      try {
        await entered;
        let current = true;
        const pending = recorder.restoreToolBranch({
          ...input,
          isCurrent: () => current,
        });
        current = false;
        recorder.recordUserMessage('HEALTHY_SUCCESSOR');
        release();
        expect(await pending).toBe(false);
        await recorder.flush();
        const physical = await readRecords(fixture.transcriptPath);
        expect(physical.some((record) => record.subtype === 'rewind')).toBe(
          false,
        );
        expect(
          JSON.stringify(prepareTranscriptRecords(physical).records),
        ).toContain('HEALTHY_SUCCESSOR');
      } finally {
        release();
        writeFault.contains = undefined;
        writeFault.wait = undefined;
      }
    });
  });

  // 【補足】復元の rewind 記録の書き込みを一時停止させている間に記録されたユーザー発言（BUFFERED_POSTCOMMIT）は、
  // 復元後の分岐の上に付け直される（reproject）。その後の通常の巻き戻しでは、その発言の親を基点に rewind 記録が書かれ、
  // 復元で得た新しい結果は残り、取り消した発言は消えることを検証する。
  it('reprojects a user buffered behind an actual held rewind write for later ordinary rewind', async () => {
    await restoreFixture(async ({ fixture, recorder, input }) => {
      let release!: () => void;
      writeFault.contains = '"subtype":"rewind"';
      writeFault.wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        writeFault.onEntered = resolve;
      });
      const pending = recorder.restoreToolBranch(input);
      try {
        await entered;
        recorder.recordUserMessage('BUFFERED_POSTCOMMIT');
        release();
        expect(await pending).toBe(true);
        await recorder.flush();
        const physical = await readRecords(fixture.transcriptPath);
        const buffered = physical.find((record) =>
          record.message?.parts?.some(
            (part) => part.text === 'BUFFERED_POSTCOMMIT',
          ),
        );
        expect(buffered).toBeDefined();
        recorder.rewindRecording(1, { truncatedCount: 1 });
        await recorder.flush();
        const later = await readRecords(fixture.transcriptPath);
        expect(
          later.filter((record) => record.subtype === 'rewind').at(-1)
            ?.parentUuid,
        ).toBe(buffered?.parentUuid);
        expect(
          JSON.stringify(prepareTranscriptRecords(later).records),
        ).toContain('NEW_A_ACTUAL_NOT_OLD');
        expect(
          JSON.stringify(prepareTranscriptRecords(later).records),
        ).not.toContain('BUFFERED_POSTCOMMIT');
      } finally {
        release();
        writeFault.contains = undefined;
        writeFault.wait = undefined;
      }
    });
  });

  // 【補足】厳格な書き込み（strict write）が拒否された場合（rewind 記録の追記をモックで失敗させる）、
  // それを「永続化済み」と数えないことを検証する: 復元は失敗し、ファイルは 1 バイトも変わらず、
  // 記録側のカーソル（最後に書いた記録 ID）も元の末尾のままである。
  // SessionWriterLease.prototype.appendJsonLine を spy し、rewind 記録のときだけ reject するよう差し替えている。
  it('does not count a rejected strict write as persisted completion', async () => {
    await restoreFixture(async ({ fixture, recorder, input }) => {
      const original = SessionWriterLease.prototype.appendJsonLine;
      const fault = vi
        .spyOn(SessionWriterLease.prototype, 'appendJsonLine')
        .mockImplementation(function (
          this: SessionWriterLease,
          value: unknown,
        ) {
          if ((value as ChatRecord).subtype === 'rewind')
            return Promise.reject(new Error('ACTUAL_ADAPTER_REJECTED'));
          return original.call(this, value);
        });
      try {
        const before = await fs.readFile(fixture.transcriptPath);
        const physicalBefore = await readRecords(fixture.transcriptPath);
        await expect(recorder.restoreToolBranch(input)).rejects.toThrow(
          'ACTUAL_ADAPTER_REJECTED',
        );
        await expect(recorder.flush()).rejects.toThrow();
        expect(await fs.readFile(fixture.transcriptPath)).toEqual(before);
        const actual = await readRecords(fixture.transcriptPath);
        expect(actual.some((record) => record.subtype === 'rewind')).toBe(
          false,
        );
        expect(recorder.getTranscriptCursor()).toEqual({
          recordId: actual.at(-1)?.uuid,
        });
        expect(actual.at(-1)?.uuid).toBe(physicalBefore.at(-1)?.uuid);
      } finally {
        fault.mockRestore();
      }
    });
  });

  // 【補足】rewind 記録は書けたが、その次の新しいツール結果の書き込みが失敗した場合、実際にコミットされた
  // 先頭部分（rewind 記録まで）を正として扱うことを検証する:
  // - 物理ファイルは元の内容 + rewind 記録 1 件だけ（rewind の親は call-a を含むアシスタント記録）
  // - カーソルは rewind 記録を指す（書いていない新しい結果を書いたことにしない）
  // - 有効な分岐は call-a の呼び出しで終わり、古い結果も新しい結果も含まない（未解決の状態）
  it('keeps the actually committed rewind prefix when the following NEW tool result write fails', async () => {
    await restoreFixture(async ({ fixture, recorder, input }) => {
      const original = SessionWriterLease.prototype.appendJsonLine;
      const fault = vi
        .spyOn(SessionWriterLease.prototype, 'appendJsonLine')
        .mockImplementation(function (
          this: SessionWriterLease,
          value: unknown,
        ) {
          const record = value as ChatRecord;
          if (
            record.type === 'tool_result' &&
            JSON.stringify(record.message).includes('NEW_A_ACTUAL_NOT_OLD')
          )
            return Promise.reject(new Error('ACTUAL_SECOND_LINE_REJECTED'));
          return original.call(this, value);
        });
      try {
        const physicalBefore = await readRecords(fixture.transcriptPath);
        await expect(recorder.restoreToolBranch(input)).rejects.toThrow(
          'ACTUAL_SECOND_LINE_REJECTED',
        );
        await expect(recorder.flush()).rejects.toThrow();
        const physical = await readRecords(fixture.transcriptPath);
        expect(physical.slice(0, physicalBefore.length)).toEqual(
          physicalBefore,
        );
        expect(JSON.stringify(physical)).toContain('OLD_A');
        const added = physical.slice(physicalBefore.length);
        expect(added).toHaveLength(1);
        expect(added[0]).toMatchObject({ type: 'system', subtype: 'rewind' });
        const anchor = physicalBefore.find((record) =>
          record.message?.parts?.some(
            (part) => part.functionCall?.id === 'call-a',
          ),
        );
        expect(added[0].parentUuid).toBe(anchor?.uuid);
        expect(recorder.getTranscriptCursor()).toEqual({
          recordId: physical.at(-1)?.uuid,
        });
        expect(recorder.getTranscriptCursor().recordId).toBe(added[0].uuid);
        expect(recorder.getTranscriptCursor().recordId).not.toBe(
          physicalBefore.at(-1)?.uuid,
        );
        const selected = prepareTranscriptRecords(physical)
          .records as ChatRecord[];
        expect(selected.at(-1)?.uuid).toBe(added[0].uuid);
        expect(JSON.stringify(selected)).not.toContain('OLD_A');
        expect(JSON.stringify(selected)).not.toContain('NEW_A_ACTUAL_NOT_OLD');
        expect(JSON.stringify(selected)).not.toContain('DISCARDED_');
        expect(
          selected
            .flatMap((record) => record.message?.parts ?? [])
            .filter((part) => part.functionCall?.id === 'call-a'),
        ).toHaveLength(1);
        expect(
          selected
            .flatMap((record) => record.message?.parts ?? [])
            .filter((part) => part.functionResponse?.id === 'call-a'),
        ).toHaveLength(0);
      } finally {
        fault.mockRestore();
      }
    });
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: conversation-runtime-ownership.ts（複数の `qwen serve` デーモン間で
// Conversations ランタイムの所有者を 1 プロセスに限定する、ファイルベースの排他制御）の単体テスト。
// 本物の一時ディレクトリ（os.tmpdir() 配下）と本物の proper-lockfile を使い、実際のファイル操作で検証する。
// 主な検証対象:
// - createConversationRuntimeOwnership(): 所有権の acquire（取得）/ release（解放）
// - checkLegacyConversationRuntimeOwner(): 旧方式の所有者ファイルが残っていないかの互換チェック
//   （ConversationRuntimeManager.ensureOnce() から呼ばれる）
// - 旧 Live ホストの discovery ファイル（live/discovery.ts）も「別の所有者」として扱われること
// 重点は「安全側に倒す（fail closed）」こと: シンボリックリンク・ハードリンク・権限違反・
// ディレクトリのすり替えなど不審な状態を見つけたら、修復や上書きをせず
// 'conversation_runtime_ownership_compromised'（再試行不可）で止まることを多数のケースで確認する。
import * as fs from 'node:fs/promises';
import { renameSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createConversationRuntimeOwnership,
  checkLegacyConversationRuntimeOwner,
  getConversationRuntimeOwnerPath,
} from './conversation-runtime-ownership.js';
import { ConversationRuntimeOwnershipError } from './conversation-runtime-errors.js';
import {
  getLiveDiscoveryPath,
  writeLiveDiscoveryFile,
} from '../live/discovery.js';
import { LIVE_HOST_PROTOCOL_VERSION } from '../live/types.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// 【補足】「指定ファイルの open または readFile を 1 回だけ失敗させる」ための共有状態。
// vi.mock のファクトリはモジュール読み込み時（テスト実行前）に巻き上げ（hoist）て実行されるため、
// そこから参照する変数は vi.hoisted() で同じタイミングに作っておく必要がある。
// `undefined as string | undefined` は初期値 undefined のまま型をユニオン型に広げるための書き方。
const recordReadFailure = vi.hoisted(() => ({
  path: undefined as string | undefined,
  operation: undefined as 'open' | 'readFile' | undefined,
  code: undefined as string | undefined,
  injected: false,
}));

// 【補足】node:fs/promises を部分モックする。open 以外は本物のまま（...actual）で、open だけを差し替え:
// - operation='open' のとき: 対象パスの open 自体を指定エラーコード（EACCES/EMFILE/ELOOP 等）で 1 回失敗させる
// - operation='readFile' のとき: open は成功させ、返したファイルハンドルの readFile を 1 回だけ失敗させる
// injected フラグで「1 回だけ」を保証し、2 回目以降は本物の挙動に戻る（一時障害からの回復を試すため）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
      const matches = String(args[0]) === recordReadFailure.path;
      if (
        matches &&
        !recordReadFailure.injected &&
        recordReadFailure.operation === 'open'
      ) {
        recordReadFailure.injected = true;
        throw Object.assign(new Error(recordReadFailure.code), {
          code: recordReadFailure.code,
        });
      }
      const handle = await actual.open(...args);
      if (
        matches &&
        !recordReadFailure.injected &&
        recordReadFailure.operation === 'readFile'
      ) {
        recordReadFailure.injected = true;
        vi.spyOn(handle, 'readFile').mockRejectedValueOnce(
          Object.assign(new Error(recordReadFailure.code), {
            code: recordReadFailure.code,
          }),
        );
      }
      return handle;
    }),
  };
});

// 【補足】afterEach で後始末するための記録。作成した一時ディレクトリと起動した子プロセスを覚えておく。
// currentNonce は「このテストプロセス自身の所有者」を表すインスタンス固有 ID（nonce）。
const temporaryDirectories: string[] = [];
const childProcesses = new Set<ChildProcess>();
const currentNonce = 'conversation_owner_nonce_current_01';

// 【補足】一時ディレクトリを作り、その下の `.qwen`（まだ存在しない）パスを stableBaseDir として返す。
// 実運用の ~/.qwen に相当する。存在しないパスにしているのは「必要時だけ作成されるか」も確かめるため。
async function temporaryStableBase(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-conversation-owner-'),
  );
  temporaryDirectories.push(root);
  return path.join(root, '.qwen');
}

// 【補足】所有者レコード（<stableBaseDir>/conversations/runtime-owner.json）を読んで JSON として返す。
async function readRecord(stableBaseDir: string) {
  return JSON.parse(
    await fs.readFile(getConversationRuntimeOwnerPath(stableBaseDir), 'utf8'),
  ) as { version: number; pid: number; instanceNonce: string };
}

// 【補足】上記 recordReadFailure を設定し、次の 1 回だけ読み込み失敗を注入する。
function failRecordReadOnce(
  recordPath: string,
  operation: 'open' | 'readFile',
  code: string,
): void {
  recordReadFailure.path = recordPath;
  recordReadFailure.operation = operation;
  recordReadFailure.code = code;
  recordReadFailure.injected = false;
}

// 【補足】「他プロセス（既に死んだ pid）が所有している」状態を作る。kind に応じて:
// - 'ownership': 新方式の所有者レコード runtime-owner.json を別 pid / 別 nonce で書く
// - 'Live discovery': 旧 Live ホストの discovery ファイルを別 pid で書く（旧方式の所有者に相当）
// 戻り値は作成したレコードのパス（読み込み失敗の注入先として使う）。
async function writeForeignRecord(
  stableBaseDir: string,
  kind: 'ownership' | 'Live discovery',
): Promise<string> {
  if (kind === 'ownership') {
    const previous = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: 999_998,
      instanceNonce: 'conversation_owner_nonce_read_failure',
      isProcessAlive: () => false,
    });
    await previous.acquire();
    return getConversationRuntimeOwnerPath(stableBaseDir);
  }
  await fs.mkdir(stableBaseDir, { recursive: true, mode: 0o700 });
  await writeLiveDiscoveryFile(stableBaseDir, {
    url: 'http://127.0.0.1:3210',
    protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    pid: 999_997,
    instanceNonce: 'legacy_live_owner_nonce_read_failure',
  });
  return getLiveDiscoveryPath(stableBaseDir);
}

// 【補足】各テスト後に、モック・失敗注入状態・子プロセス・一時ディレクトリをすべて元に戻す。
// 子プロセスを kill し忘れると vitest が終了しなくなるため SIGKILL で確実に止める。
afterEach(async () => {
  vi.restoreAllMocks();
  recordReadFailure.path = undefined;
  recordReadFailure.operation = undefined;
  recordReadFailure.code = undefined;
  recordReadFailure.injected = false;
  for (const child of childProcesses) {
    child.kill('SIGKILL');
  }
  childProcesses.clear();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

// 【補足】子プロセス（ワーカー）が IPC で親に送る結果メッセージの型。
interface OwnershipWorkerMessage {
  ok: boolean;
  result?: { reclaimed: boolean; elapsedMs: number };
  error?: { code?: string; message: string };
}

// 【補足】子プロセスから最初の IPC メッセージが届くまで待つ Promise を返す。
// メッセージより先に error / exit が来たら reject する。どれか 1 つが起きたら cleanup() で
// 3 つのリスナーをすべて外し、リスナーの取り残し（メモリリークや二重 resolve）を防ぐ。
function waitForWorkerMessage(
  child: ChildProcess,
): Promise<OwnershipWorkerMessage> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('error', onError);
      child.off('exit', onExit);
      child.off('message', onMessage);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Ownership worker exited before reporting (code=${String(code)}, signal=${String(signal)}).`,
        ),
      );
    };
    const onMessage = (message: unknown) => {
      cleanup();
      resolve(message as OwnershipWorkerMessage);
    };
    child.once('error', onError);
    child.once('exit', onExit);
    child.once('message', onMessage);
  });
}

describe('Conversation runtime ownership', () => {
  // 【補足】互換チェック checkLegacyConversationRuntimeOwner() は「確認するだけ」であり、
  // stableBaseDir や所有者ファイルを新規作成しない（副作用が無い）ことを検証する。
  // ディレクトリが無い場合と、空のディレクトリで並行に 2 回呼んだ場合の両方を確認している。
  it('does not bootstrap or write an owner on the updated compatibility path', async () => {
    const stableBaseDir = await temporaryStableBase();
    await checkLegacyConversationRuntimeOwner({ stableBaseDir });
    await expect(fs.lstat(stableBaseDir)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await fs.mkdir(
      path.dirname(getConversationRuntimeOwnerPath(stableBaseDir)),
      { recursive: true, mode: 0o700 },
    );
    await Promise.all([
      checkLegacyConversationRuntimeOwner({ stableBaseDir }),
      checkLegacyConversationRuntimeOwner({ stableBaseDir }),
    ]);
    await expect(
      fs.lstat(getConversationRuntimeOwnerPath(stableBaseDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】生存確認（isProcessAlive）の最中に所有者ファイルが別内容へ書き換えられた場合、
  // 削除（回収）せずに compromise として止まり、書き換え後の内容が残ることを検証する。
  // isProcessAlive のモック内で書き換えることで、「確認と削除の間に割り込まれる」競合を再現している
  // （TOCTOU: time-of-check to time-of-use 問題への対策の確認）。
  it('retains a legacy owner rewritten during the liveness probe', async () => {
    const stableBaseDir = await temporaryStableBase();
    const file = await writeForeignRecord(stableBaseDir, 'ownership');
    const replacement = {
      version: 1,
      pid: process.pid,
      instanceNonce: 'conversation_owner_nonce_rewritten',
    };
    const isProcessAlive = vi.fn(() => {
      writeFileSync(file, `${JSON.stringify(replacement)}\n`, { mode: 0o600 });
      return false;
    });

    await expect(
      checkLegacyConversationRuntimeOwner({ stableBaseDir, isProcessAlive }),
    ).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
      retryable: false,
    });
    expect(isProcessAlive).toHaveBeenCalledOnce();
    expect(await readRecord(stableBaseDir)).toEqual(replacement);
  });

  // 【補足】ロック取得の直後に、親ディレクトリ（'base' = stableBaseDir、'state' = 所有者ディレクトリ）が
  // 中身ごと別のディレクトリにすり替えられた場合を検証する。中身（レコードやロック）は同じでも inode が変わるため、
  // ロック前に記録したディレクトリ同一性（device + inode）との比較で検出され、compromise で止まる。
  // proper-lockfile の lock を spyOn で包み、本物のロック取得後にすり替えを行うことで競合を再現している。
  // 確認点: ロックは必ず解放される / 生存確認まで進まない / 差し替え後のディレクトリが 0700・自ユーザー所有のまま /
  // レコードファイルは削除されない。
  it.each(['base', 'state'] as const)(
    'rejects a complete replacement %s tree after taking the lock',
    async (parent) => {
      const stableBaseDir = await temporaryStableBase();
      const file = await writeForeignRecord(stableBaseDir, 'ownership');
      const bytes = await fs.readFile(file, 'utf8');
      const ownerDirectory = path.dirname(file);
      const directory = parent === 'base' ? stableBaseDir : ownerDirectory;
      const saved = `${directory}.saved`;
      const lockPath = path.join(ownerDirectory, '.runtime-owner.lock');
      const savedOwnerDirectory =
        parent === 'base' ? path.join(saved, 'conversations') : saved;
      const previous = await fs.lstat(directory);
      const lockfile = (await import('proper-lockfile')).default;
      const realLock = lockfile.lock.bind(lockfile);
      let releaseCompleted = false;
      vi.spyOn(lockfile, 'lock').mockImplementationOnce(
        async (target, options) => {
          const release = await realLock(target, options);
          await fs.rename(directory, saved);
          if (parent === 'base') {
            await fs.mkdir(stableBaseDir, { mode: 0o700 });
            await fs.rename(savedOwnerDirectory, ownerDirectory);
          } else {
            await fs.mkdir(ownerDirectory, { mode: 0o700 });
            await fs.writeFile(file, bytes, { mode: 0o600 });
            await fs.rename(
              path.join(savedOwnerDirectory, '.runtime-owner.lock'),
              lockPath,
            );
          }
          return async () => {
            await release();
            releaseCompleted = true;
          };
        },
      );
      const isProcessAlive = vi.fn(() => false);

      await expect(
        checkLegacyConversationRuntimeOwner({ stableBaseDir, isProcessAlive }),
      ).rejects.toMatchObject({
        code: 'conversation_runtime_ownership_compromised',
        retryable: false,
      });
      expect(releaseCompleted).toBe(true);
      expect(isProcessAlive).not.toHaveBeenCalled();
      const replaced = await fs.lstat(directory);
      expect(replaced.isDirectory()).toBe(true);
      expect(replaced.ino).not.toBe(previous.ino);
      for (const candidate of [stableBaseDir, ownerDirectory]) {
        const stat = await fs.lstat(candidate);
        if (process.platform !== 'win32') {
          expect(stat.mode & 0o777).toBe(0o700);
          expect(stat.uid).toBe(process.getuid?.());
        }
      }
      await expect(fs.readFile(file, 'utf8')).resolves.toBe(bytes);
      if (parent === 'state') {
        await expect(
          fs.readFile(
            path.join(savedOwnerDirectory, path.basename(file)),
            'utf8',
          ),
        ).resolves.toBe(bytes);
      }
    },
  );

  // 【補足】生存確認の最中にディレクトリがシンボリックリンクへすり替えられたケース（Windows ではスキップ）。
  // 削除に進まず compromise となり、ロックは解放され、リンク先のレコードは残ることを検証する。
  // it.skipIf(cond).each(...) は「条件が真ならスキップする、パラメータ化テスト」。
  it.skipIf(process.platform === 'win32').each(['base', 'state'] as const)(
    'rejects a %s symlink introduced during the liveness probe',
    async (parent) => {
      const stableBaseDir = await temporaryStableBase();
      const file = await writeForeignRecord(stableBaseDir, 'ownership');
      const bytes = await fs.readFile(file, 'utf8');
      const directory = parent === 'base' ? stableBaseDir : path.dirname(file);
      const saved = `${directory}.saved`;
      const lockfile = (await import('proper-lockfile')).default;
      const realLock = lockfile.lock.bind(lockfile);
      let releaseCompleted = false;
      vi.spyOn(lockfile, 'lock').mockImplementationOnce(
        async (target, options) => {
          const release = await realLock(target, options);
          return async () => {
            await release();
            releaseCompleted = true;
          };
        },
      );
      const isProcessAlive = vi.fn(() => {
        renameSync(directory, saved);
        symlinkSync(saved, directory);
        return false;
      });
      await expect(
        checkLegacyConversationRuntimeOwner({ stableBaseDir, isProcessAlive }),
      ).rejects.toMatchObject({
        code: 'conversation_runtime_ownership_compromised',
        retryable: false,
      });
      expect(releaseCompleted).toBe(true);
      expect(isProcessAlive).toHaveBeenCalledOnce();
      expect((await fs.lstat(directory)).isSymbolicLink()).toBe(true);
      await expect(fs.readFile(file, 'utf8')).resolves.toBe(bytes);
    },
  );

  // 【補足】ロックパス（.runtime-owner.lock）が本来のディレクトリ形状でなく普通のファイルになっている場合、
  // ロックライブラリを呼ぶ前に compromise で止まり、そのファイルを壊さないことを検証する。
  it('rejects an unsafe compatibility lock without calling the lock library', async () => {
    const stableBaseDir = await temporaryStableBase();
    const directory = path.dirname(
      getConversationRuntimeOwnerPath(stableBaseDir),
    );
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const lockPath = path.join(directory, '.runtime-owner.lock');
    await fs.writeFile(lockPath, 'unsafe lock', { mode: 0o600 });
    const lockfile = (await import('proper-lockfile')).default;
    const lock = vi.spyOn(lockfile, 'lock');
    await expect(
      checkLegacyConversationRuntimeOwner({ stableBaseDir }),
    ).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
      retryable: false,
    });
    expect(lock).not.toHaveBeenCalled();
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe('unsafe lock');
    await expect(
      fs.lstat(getConversationRuntimeOwnerPath(stableBaseDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】互換チェックの正常な流れを検証:
  // 1. 旧所有者が生きている間は 'conversation_runtime_in_use'（再試行可）でファイルはそのまま
  // 2. 旧所有者が死んだ後は、そのレコードだけを削除し、猶予時間（既定 1000ms）を 1 回待つ
  // 3. wait が呼ばれた時点ではロックが既に解放されていること（ロックを握ったまま待たない）
  // 4. Live discovery ファイル（現役の Live ホストの情報）には手を出さないこと
  it('retries a live legacy owner and retires the exact stale record without taking Live', async () => {
    const stableBaseDir = await temporaryStableBase();
    const file = await writeForeignRecord(stableBaseDir, 'ownership');
    const original = await fs.readFile(file, 'utf8');
    await expect(
      checkLegacyConversationRuntimeOwner({
        stableBaseDir,
        isProcessAlive: () => true,
      }),
    ).rejects.toMatchObject({ code: 'conversation_runtime_in_use' });
    await expect(fs.readFile(file, 'utf8')).resolves.toBe(original);
    await writeLiveDiscoveryFile(stableBaseDir, {
      url: 'http://127.0.0.1:3210',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      pid: process.pid,
      instanceNonce: currentNonce,
    });
    const wait = vi.fn(async () => {
      await expect(
        fs.lstat(path.join(path.dirname(file), '.runtime-owner.lock')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });
    await checkLegacyConversationRuntimeOwner({
      stableBaseDir,
      isProcessAlive: () => false,
      wait,
    });
    expect(wait).toHaveBeenCalledWith(1000);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.readFile(getLiveDiscoveryPath(stableBaseDir), 'utf8'),
    ).resolves.toContain(currentNonce);
  });

  // 【補足】読み込み失敗の分類を検証:
  // - EACCES 等で読めない（一時的かもしれない）→ 'conversation_runtime_unavailable'（再試行可）。
  //   メッセージは固定文言で、内部のファイルパスを API 応答に漏らさない
  // - JSON として壊れている → compromise（再試行不可）で、ファイルは削除・修復せず残す
  it('preserves malformed legacy state and maps uncertain reads without leaking paths', async () => {
    const stableBaseDir = await temporaryStableBase();
    const file = await writeForeignRecord(stableBaseDir, 'ownership');
    failRecordReadOnce(file, 'open', 'EACCES');
    await expect(
      checkLegacyConversationRuntimeOwner({ stableBaseDir }),
    ).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      message: 'The Conversations runtime is temporarily unavailable.',
    });
    await fs.writeFile(file, 'not-json');
    await expect(
      checkLegacyConversationRuntimeOwner({ stableBaseDir }),
    ).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
    });
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('not-json');
  });

  // 【補足】本物の子プロセスを使った結合寄りのテスト。手順:
  // 1. 一時ディレクトリにワーカースクリプト（.mjs）を書き出す。ワーカーは acquire() の結果を IPC で親へ送り、
  //    mode='hold' なら 'release' メッセージが来るまで所有し続け、'once' なら即解放する
  // 2. holder が所有権を取得 → contender は 'conversation_runtime_in_use' で拒否される
  // 3. holder を SIGKILL（クラッシュを模擬。release されないのでレコードが残る）
  // 4. successor は死んだ holder のレコードを回収（reclaimed=true）でき、
  //    猶予時間（handoffGraceMs=120）分待つので経過時間が 100ms 以上になる
  // fork の execArgv ['--import', 'tsx'] で TypeScript ソースを子プロセスでも直接実行できるようにしている。
  it('arbitrates real child processes and reclaims a crashed owner after grace', async () => {
    const stableBaseDir = await temporaryStableBase();
    const workerPath = path.join(
      path.dirname(stableBaseDir),
      'owner-worker.mjs',
    );
    const moduleUrl = pathToFileURL(
      path.resolve('src/serve/conversations/conversation-runtime-ownership.ts'),
    ).href;
    await fs.writeFile(
      workerPath,
      `import { createConversationRuntimeOwnership } from ${JSON.stringify(moduleUrl)};
const [stableBaseDir, instanceNonce, mode] = process.argv.slice(2);
const ownership = createConversationRuntimeOwnership({
  stableBaseDir,
  pid: process.pid,
  instanceNonce,
  handoffGraceMs: 120,
});
const startedAt = Date.now();
try {
  const acquired = await ownership.acquire();
  process.send?.({ ok: true, result: { ...acquired, elapsedMs: Date.now() - startedAt } });
  if (mode === 'hold') {
    process.on('message', async (message) => {
      if (message === 'release') {
        await ownership.release();
        process.exit(0);
      }
    });
  } else {
    await ownership.release();
  }
} catch (error) {
  process.send?.({
    ok: false,
    error: {
      code: typeof error === 'object' && error !== null ? error.code : undefined,
      message: error instanceof Error ? error.message : String(error),
    },
  });
}
`,
      { mode: 0o600 },
    );
    // 【補足】stdio の 4 番目 'ipc' で親子間メッセージ通信（process.send / child.on('message')）を有効化する。
    const spawnWorker = (nonce: string, mode: 'hold' | 'once') => {
      const child = fork(workerPath, [stableBaseDir, nonce, mode], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      childProcesses.add(child);
      return child;
    };

    const holder = spawnWorker('conversation_owner_child_holder_01', 'hold');
    await expect(waitForWorkerMessage(holder)).resolves.toMatchObject({
      ok: true,
      result: { reclaimed: false },
    });

    const contender = spawnWorker(
      'conversation_owner_child_contender_01',
      'once',
    );
    await expect(waitForWorkerMessage(contender)).resolves.toEqual({
      ok: false,
      error: {
        code: 'conversation_runtime_in_use',
        message: 'The Conversations runtime is owned by another daemon.',
      },
    });

    const holderExited = new Promise<void>((resolve) => {
      holder.once('exit', () => resolve());
    });
    holder.kill('SIGKILL');
    await holderExited;
    childProcesses.delete(holder);

    const successor = spawnWorker(
      'conversation_owner_child_successor_01',
      'once',
    );
    const successorMessage = await waitForWorkerMessage(successor);
    expect(successorMessage).toMatchObject({
      ok: true,
      result: { reclaimed: true },
    });
    expect(successorMessage.result?.elapsedMs).toBeGreaterThanOrEqual(100);
  });

  // 【補足】基本動作の検証: acquire() は 2 回呼んでも同じ結果（冪等）、レコードは version/pid/nonce の 3 項目のみ、
  // POSIX ではディレクトリ 0700・ファイル 0600（他ユーザーから読めない）。release() は 1 回目 true、
  // 2 回目は既に解放済みなので false で、ファイルは削除される。
  it('creates one exact private record and makes acquire/release idempotent', async () => {
    const stableBaseDir = await temporaryStableBase();
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });

    await expect(ownership.acquire()).resolves.toEqual({ reclaimed: false });
    await expect(ownership.acquire()).resolves.toEqual({ reclaimed: false });
    expect(await readRecord(stableBaseDir)).toEqual({
      version: 1,
      pid: process.pid,
      instanceNonce: currentNonce,
    });

    if (process.platform !== 'win32') {
      const directory = path.dirname(
        getConversationRuntimeOwnerPath(stableBaseDir),
      );
      expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
      expect(
        (await fs.stat(getConversationRuntimeOwnerPath(stableBaseDir))).mode &
          0o777,
      ).toBe(0o600);
    }

    await expect(ownership.release()).resolves.toBe(true);
    await expect(ownership.release()).resolves.toBe(false);
    await expect(
      fs.stat(getConversationRuntimeOwnerPath(stableBaseDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】同時に呼ばれた acquire() が同じ Promise を返す（single-flight）こと。
  // 初回取得で回収が無いので猶予待ち（wait）も呼ばれない。
  it('one-flights concurrent acquisition', async () => {
    const stableBaseDir = await temporaryStableBase();
    const wait = vi.fn(async () => undefined);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
      wait,
    });

    const first = ownership.acquire();
    const second = ownership.acquire();
    expect(second).toBe(first);
    await expect(first).resolves.toEqual({ reclaimed: false });
    expect(wait).not.toHaveBeenCalled();
  });

  // 【補足】他プロセスが生きて所有している間は 'conversation_runtime_in_use'（retryable: true）で失敗し
  // レコードは変更されない。その後相手が死ぬと（isProcessAlive=false）、同じインスタンスで再試行して回収できる。
  // 「失敗が終端状態にならず再試行できる」ことが重要。
  it('fails closed for an active foreign owner and permits a later retry', async () => {
    const stableBaseDir = await temporaryStableBase();
    const previous = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: 999_998,
      instanceNonce: 'conversation_owner_nonce_previous_01',
    });
    await previous.acquire();
    const isProcessAlive = vi.fn(() => true);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
      isProcessAlive,
    });

    const first = ownership.acquire();
    await expect(first).rejects.toMatchObject({
      code: 'conversation_runtime_in_use',
      retryable: true,
    });
    expect(isProcessAlive).toHaveBeenCalledWith(999_998);
    expect((await readRecord(stableBaseDir)).instanceNonce).toBe(
      'conversation_owner_nonce_previous_01',
    );

    isProcessAlive.mockReturnValue(false);
    await expect(ownership.acquire()).resolves.toEqual({ reclaimed: true });
    expect((await readRecord(stableBaseDir)).instanceNonce).toBe(currentNonce);
  });

  // 【補足】pid が自分と同じでも nonce が違うレコードは「別インスタンス（同一プロセス内の別所有者や pid 再利用）」
  // とみなして in_use にする。自 pid なので生存確認は不要（呼ばれない）。pid だけで自分と判断すると
  // 他者のレコードを乗っ取ってしまうため、nonce での識別が必要。
  it('treats the same pid with a different nonce as active PID reuse', async () => {
    const stableBaseDir = await temporaryStableBase();
    const previous = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: 'conversation_owner_nonce_previous_03',
    });
    await previous.acquire();
    const isProcessAlive = vi.fn(() => false);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
      isProcessAlive,
    });

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_in_use',
    });
    expect(isProcessAlive).not.toHaveBeenCalled();
    expect((await readRecord(stableBaseDir)).instanceNonce).toBe(
      'conversation_owner_nonce_previous_03',
    );
  });

  // 【補足】死んだ所有者から回収したときは、猶予時間（handoffGraceMs）をちょうど 1 回だけ待つことを検証。
  // 猶予は旧所有者の子プロセス等が後始末を終えるための時間。2 回目の acquire()（既に取得済み）では待たない。
  it('reclaims a dead foreign owner only after exactly one drain grace', async () => {
    const stableBaseDir = await temporaryStableBase();
    const previous = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: 999_999,
      instanceNonce: 'conversation_owner_nonce_previous_02',
      isProcessAlive: () => false,
    });
    await previous.acquire();
    const wait = vi.fn(async () => undefined);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
      isProcessAlive: () => false,
      wait,
      handoffGraceMs: 37,
    });

    await expect(ownership.acquire()).resolves.toEqual({ reclaimed: true });
    expect(wait).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledWith(37);
    await ownership.acquire();
    expect(wait).toHaveBeenCalledOnce();
  });

  // 【補足】レコード読み込みの一時的な失敗（open の EMFILE = ファイルディスクリプタ枯渇、readFile の EIO）は
  // 'conversation_runtime_unavailable'（再試行可）となり、次の acquire() で正常に回収できることを、
  // 新方式レコード / 旧 Live discovery × open / readFile の 4 通りで検証する。
  it.each([
    ['ownership', 'open'],
    ['ownership', 'readFile'],
    ['Live discovery', 'open'],
    ['Live discovery', 'readFile'],
  ] as const)(
    'recovers after a transient %s record %s failure',
    async (kind, operation) => {
      const stableBaseDir = await temporaryStableBase();
      const recordPath = await writeForeignRecord(stableBaseDir, kind);
      const ownership = createConversationRuntimeOwnership({
        stableBaseDir,
        pid: process.pid,
        instanceNonce: currentNonce,
        isProcessAlive: () => false,
        handoffGraceMs: 0,
      });

      failRecordReadOnce(
        recordPath,
        operation,
        operation === 'open' ? 'EMFILE' : 'EIO',
      );
      await expect(ownership.acquire()).rejects.toMatchObject({
        code: 'conversation_runtime_unavailable',
        retryable: true,
      });

      await expect(ownership.acquire()).resolves.toEqual({ reclaimed: true });
    },
  );

  // 【補足】ELOOP は O_NOFOLLOW でシンボリックリンクを開こうとしたときに出るエラー。
  // レコードがリンクにすり替えられた兆候なので、一時障害ではなく compromise（再試行不可）として扱う。
  it.each(['ownership', 'Live discovery'] as const)(
    'treats an ELOOP opening the %s record as terminal compromise',
    async (kind) => {
      const stableBaseDir = await temporaryStableBase();
      const recordPath = await writeForeignRecord(stableBaseDir, kind);
      const ownership = createConversationRuntimeOwnership({
        stableBaseDir,
        pid: process.pid,
        instanceNonce: currentNonce,
        isProcessAlive: () => false,
      });

      failRecordReadOnce(recordPath, 'open', 'ELOOP');
      await expect(ownership.acquire()).rejects.toMatchObject({
        code: 'conversation_runtime_ownership_compromised',
        retryable: false,
      });
    },
  );

  // 【補足】旧 Live ホストが生きている場合は、自分の所有者レコードを書く前に in_use で止まる
  // （レコードファイルは作られない）。
  it('rejects an active foreign legacy Live owner before writing its record', async () => {
    const stableBaseDir = await temporaryStableBase();
    await fs.mkdir(stableBaseDir, { recursive: true, mode: 0o700 });
    await writeLiveDiscoveryFile(stableBaseDir, {
      url: 'http://127.0.0.1:3210',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      pid: 999_997,
      instanceNonce: 'legacy_live_owner_nonce_active_01',
    });
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
      isProcessAlive: () => true,
    });

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_in_use',
    });
    await expect(
      fs.stat(getConversationRuntimeOwnerPath(stableBaseDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】旧 Live ホストが死んでいる場合: 先に自分の所有者レコードを確定（commit）してから
  // Live discovery ファイルを削除し、猶予時間を 1 回待つ。順序が逆だと、削除と確定の間に
  // 別デーモンが割り込んで所有権を取ってしまう恐れがある。
  it('commits before removing a dead legacy Live owner and waits one grace', async () => {
    const stableBaseDir = await temporaryStableBase();
    await fs.mkdir(stableBaseDir, { recursive: true, mode: 0o700 });
    await writeLiveDiscoveryFile(stableBaseDir, {
      url: 'http://127.0.0.1:3210',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      pid: 999_996,
      instanceNonce: 'legacy_live_owner_nonce_dead_0001',
    });
    const wait = vi.fn(async () => undefined);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
      isProcessAlive: () => false,
      wait,
      handoffGraceMs: 41,
    });

    await expect(ownership.acquire()).resolves.toEqual({ reclaimed: true });
    expect(await readRecord(stableBaseDir)).toMatchObject({
      pid: process.pid,
      instanceNonce: currentNonce,
    });
    await expect(
      fs.stat(getLiveDiscoveryPath(stableBaseDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(wait).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledWith(41);
  });

  // 【補足】新方式レコードと旧 Live discovery の両方を回収した場合でも、猶予待ちは合計 1 回だけ。
  it('waits one grace after reclaiming both ownership records', async () => {
    const stableBaseDir = await temporaryStableBase();
    const previous = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: 999_995,
      instanceNonce: 'conversation_owner_nonce_previous_04',
      isProcessAlive: () => false,
    });
    await previous.acquire();
    await writeLiveDiscoveryFile(stableBaseDir, {
      url: 'http://127.0.0.1:3210',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      pid: 999_994,
      instanceNonce: 'legacy_live_owner_nonce_dead_0002',
    });
    const wait = vi.fn(async () => undefined);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
      isProcessAlive: () => false,
      wait,
      handoffGraceMs: 43,
    });

    await expect(ownership.acquire()).resolves.toEqual({ reclaimed: true });
    expect(wait).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledWith(43);
    expect(await readRecord(stableBaseDir)).toMatchObject({
      pid: process.pid,
      instanceNonce: currentNonce,
    });
    await expect(
      fs.stat(getLiveDiscoveryPath(stableBaseDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】未知のバージョン（version: 2、将来の形式かもしれない）のレコードは上書きせず compromise。
  // 以後の acquire() も同じエラー（終端状態）で、release() は未取得なので false。
  it('never overwrites malformed or unknown-version state', async () => {
    const stableBaseDir = await temporaryStableBase();
    const ownerPath = getConversationRuntimeOwnerPath(stableBaseDir);
    await fs.mkdir(path.dirname(ownerPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(ownerPath, '{"version":2}', { mode: 0o600 });
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
      retryable: false,
    });
    await expect(ownership.acquire()).rejects.toBeInstanceOf(
      ConversationRuntimeOwnershipError,
    );
    await expect(fs.readFile(ownerPath, 'utf8')).resolves.toBe('{"version":2}');
    await expect(ownership.release()).resolves.toBe(false);
  });

  // 【補足】不審な所有者ファイルを 4 種類用意し、いずれも上書き・置換せず compromise で止まることを検証:
  // - symlink: 別ファイルへのシンボリックリンク（リンク先を書き換えさせる攻撃）
  // - hardlink: リンク数 2 のハードリンク（別の場所から同じ実体を操作できる）
  // - oversized: 4KiB 超の巨大ファイル（読み込みによるメモリ消費を防ぐ上限）
  // - mode: 0644（他ユーザーから読める権限）
  // Windows では symlink と mode のケースを早期 return でスキップする。
  it.each(['symlink', 'hardlink', 'oversized', 'mode'] as const)(
    'rejects an unsafe %s owner file without replacing it',
    async (kind) => {
      if (
        process.platform === 'win32' &&
        (kind === 'symlink' || kind === 'mode')
      ) {
        return;
      }
      const stableBaseDir = await temporaryStableBase();
      const ownerPath = getConversationRuntimeOwnerPath(stableBaseDir);
      const ownerDirectory = path.dirname(ownerPath);
      const targetPath = path.join(
        path.dirname(stableBaseDir),
        `owner-${kind}`,
      );
      await fs.mkdir(ownerDirectory, { recursive: true, mode: 0o700 });
      const validRecord = `${JSON.stringify({
        version: 1,
        pid: 999_995,
        instanceNonce: 'conversation_owner_nonce_unsafe_01',
      })}\n`;
      if (kind === 'symlink') {
        await fs.writeFile(targetPath, validRecord, { mode: 0o600 });
        await fs.symlink(targetPath, ownerPath);
      } else if (kind === 'hardlink') {
        await fs.writeFile(targetPath, validRecord, { mode: 0o600 });
        await fs.link(targetPath, ownerPath);
      } else if (kind === 'oversized') {
        await fs.writeFile(ownerPath, 'x'.repeat(4 * 1024 + 1), {
          mode: 0o600,
        });
      } else {
        await fs.writeFile(ownerPath, validRecord, { mode: 0o644 });
        await fs.chmod(ownerPath, 0o644);
      }
      const ownership = createConversationRuntimeOwnership({
        stableBaseDir,
        pid: process.pid,
        instanceNonce: currentNonce,
      });

      await expect(ownership.acquire()).rejects.toMatchObject({
        code: 'conversation_runtime_ownership_compromised',
        retryable: false,
      });
      const stat = await fs.lstat(ownerPath);
      if (kind === 'symlink') expect(stat.isSymbolicLink()).toBe(true);
      if (kind === 'hardlink') expect(stat.nlink).toBe(2);
      if (kind === 'oversized') expect(stat.size).toBe(4 * 1024 + 1);
      if (kind === 'mode') expect(stat.mode & 0o777).toBe(0o644);
    },
  );

  // 【補足】取得済みの後に自分のレコードが消えていたら、何者かが介入したとみなして compromise（終端）。
  // 勝手に作り直さないこと、release() も同じエラーになることを検証。
  it('turns missing or foreign state after acquire into terminal compromise', async () => {
    const stableBaseDir = await temporaryStableBase();
    const ownerPath = getConversationRuntimeOwnerPath(stableBaseDir);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });
    await ownership.acquire();
    await fs.unlink(ownerPath);

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
      retryable: false,
    });
    await expect(ownership.release()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
    });
    await expect(fs.stat(ownerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】取得後に所有者ディレクトリごと消された場合も、再作成せず compromise にする。
  it('does not recreate a missing ownership directory after acquire', async () => {
    const stableBaseDir = await temporaryStableBase();
    const ownerDirectory = path.dirname(
      getConversationRuntimeOwnerPath(stableBaseDir),
    );
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });
    await ownership.acquire();
    await fs.rm(ownerDirectory, { recursive: true });

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
      retryable: false,
    });
    await expect(fs.stat(ownerDirectory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】release() 時にレコードが他者のもの（別 nonce）に書き換わっていたら削除せず compromise。
  // 他のデーモンの正当な所有記録を誤って消さないため。
  it('does not unlink a record that changes before release', async () => {
    const stableBaseDir = await temporaryStableBase();
    const ownerPath = getConversationRuntimeOwnerPath(stableBaseDir);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });
    await ownership.acquire();
    const foreign = {
      version: 1,
      pid: process.pid,
      instanceNonce: 'conversation_owner_nonce_foreign_01',
    };
    await fs.writeFile(ownerPath, `${JSON.stringify(foreign)}\n`, {
      mode: 0o600,
    });

    await expect(ownership.release()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
    });
    expect(await readRecord(stableBaseDir)).toEqual(foreign);
  });

  // 【補足】既存の所有者ディレクトリが 0755（他ユーザーが中を見られる）なら、chmod で直さず compromise。
  // 勝手に修復すると、攻撃者が用意したディレクトリを正規のものとして採用してしまう恐れがあるため。
  it('rejects an unsafe existing ownership directory without repairing it', async () => {
    if (process.platform === 'win32') return;
    const stableBaseDir = await temporaryStableBase();
    const ownerDirectory = path.dirname(
      getConversationRuntimeOwnerPath(stableBaseDir),
    );
    await fs.mkdir(ownerDirectory, { recursive: true, mode: 0o755 });
    await fs.chmod(ownerDirectory, 0o755);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
    });
    expect((await fs.stat(ownerDirectory)).mode & 0o777).toBe(0o755);
  });

  // 【補足】親ディレクトリを一時的に 0000 にして中を見られなくすると 'conversation_runtime_unavailable'（再試行可）になり、
  // 権限を戻せば取得できることを検証する。権限ビットが効かない環境（root 実行や Windows）ではスキップする。
  it.skipIf(!arePermissionBitsEnforced())(
    'treats transient directory inspection failures as retryable',
    async () => {
      const stableBaseDir = await temporaryStableBase();
      const parent = path.dirname(stableBaseDir);
      const ownership = createConversationRuntimeOwnership({
        stableBaseDir,
        pid: process.pid,
        instanceNonce: currentNonce,
      });

      await fs.chmod(parent, 0o000);
      try {
        await expect(ownership.acquire()).rejects.toMatchObject({
          code: 'conversation_runtime_unavailable',
          retryable: true,
        });
      } finally {
        await fs.chmod(parent, 0o700);
      }

      await expect(ownership.acquire()).resolves.toEqual({
        reclaimed: false,
      });
    },
  );

  // 【補足】ロックパスがディレクトリでなく普通のファイルなら compromise で止まり、そのファイルを残す。
  it('rejects an unsafe ownership lock shape without replacing it', async () => {
    const stableBaseDir = await temporaryStableBase();
    const ownerDirectory = path.dirname(
      getConversationRuntimeOwnerPath(stableBaseDir),
    );
    const lockPath = path.join(ownerDirectory, '.runtime-owner.lock');
    await fs.mkdir(ownerDirectory, { recursive: true, mode: 0o700 });
    await fs.writeFile(lockPath, 'unsafe', { mode: 0o600 });
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
      retryable: false,
    });
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe('unsafe');
  });

  // 【補足】所有者ディレクトリがシンボリックリンクなら拒否し、リンク先に何も書かないことを検証。
  it('rejects a symlinked ownership directory', async () => {
    if (process.platform === 'win32') return;
    const stableBaseDir = await temporaryStableBase();
    const ownerDirectory = path.dirname(
      getConversationRuntimeOwnerPath(stableBaseDir),
    );
    const target = path.join(path.dirname(stableBaseDir), 'target');
    await fs.mkdir(target, { mode: 0o700 });
    await fs.mkdir(stableBaseDir, { mode: 0o700 });
    await fs.symlink(target, ownerDirectory);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
    });
    await expect(fs.readdir(target)).resolves.toEqual([]);
  });

  // 【補足】親の stableBaseDir（~/.qwen 相当）自体がシンボリックリンクの場合も拒否し、リンク先に書き込まない。
  it('rejects an ownership directory below a symlinked stable base', async () => {
    if (process.platform === 'win32') return;
    const stableBaseDir = await temporaryStableBase();
    const target = path.join(path.dirname(stableBaseDir), 'stable-target');
    await fs.mkdir(path.join(target, 'conversations'), {
      recursive: true,
      mode: 0o700,
    });
    await fs.symlink(target, stableBaseDir);
    const ownership = createConversationRuntimeOwnership({
      stableBaseDir,
      pid: process.pid,
      instanceNonce: currentNonce,
    });

    await expect(ownership.acquire()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
    });
    await expect(
      fs.readdir(path.join(target, 'conversations')),
    ).resolves.toEqual([]);
  });
});

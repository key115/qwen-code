/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-host-connections.ts のテスト。
// Host デーモンが「起動時にどのコーディネーターへ再接続するか」を記録する
// `~/.qwen/agent-hosts/connections.json` の読み書きと、起動後の再接続ループ（restoreAgentHostConnections）を検証する。
// 大きく 3 つのグループがある:
// 1. 保存・検索・削除の基本動作と、破損ファイル／新しいスキーマのファイルの扱い
// 2. proper-lockfile による複数プロセス間ロック（クラッシュしたプロセスが残したロック、待ち時間、
//    同一プロセス内の書き込み順番待ち、ロック喪失時に書き込まない安全策、Windows 固有のエラー）
// 3. 再接続ループ（信頼済みワークスペースだけ接続、認証情報が失効した記録の削除、起動時に落ちている
//    コーディネーターへの再試行、ランタイム差し替え時の再接続）
// QWEN_HOME 環境変数を一時ディレクトリに向けることで、実際のホームディレクトリを汚さずに実ファイルで検証している。

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { createWorkspaceGenerationGuard } from './workspace-registry.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import {
  type AgentHostRestoreRuntime,
  agentHostConnectionsPath,
  findAgentHostConnection,
  findAgentHostConnectionChecked,
  readAgentHostConnections,
  removeAgentHostConnection,
  restoreAgentHostConnections,
  saveAgentHostConnection,
} from './agent-host-connections.js';

// 【補足】agent-host-client.js（実際にコーディネーターへ WebSocket 等で接続する重いモジュール）をモックする。
// vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// ファクトリ内で使うモック関数は vi.hoisted() で同じく先に作っておく必要がある。
// - hasCredential: その接続の認証情報があるか（true / false / 読めない=undefined）
// - startConnection: 接続開始（成功/失敗を各テストで切り替える）
// - isRunning: 接続がまだ動いているか（再接続ループの監視判定に使われる）
const { hasCredential, startConnection, isRunning } = vi.hoisted(() => ({
  hasCredential: vi.fn<(...args: unknown[]) => Promise<boolean | undefined>>(),
  startConnection: vi.fn<(...args: unknown[]) => Promise<void>>(),
  isRunning: vi.fn<(...args: unknown[]) => boolean>(),
}));
vi.mock('./agent-host-client.js', () => ({
  hasAgentHostCredential: hasCredential,
  isAgentHostConnectionRunning: isRunning,
  startAgentHostConnection: startConnection,
}));
// 【補足】標準エラーへのログ出力をモック化し、「何回・何を出力したか」を検証できるようにする。
vi.mock('../utils/stdioHelpers.js', () => ({ writeStderrLine: vi.fn() }));
// Passed through; individual cases step in between a write's steps.
// 本物の実装にそのまま委譲する。個々のテストケースが、書き込み処理の途中に割り込むために使う。
// 【補足】readFile / writeFile だけを「本物を呼ぶ vi.fn」で包むことで、普段は実ファイルに読み書きしつつ、
// 特定のテストでは mockImplementationOnce / mockRejectedValueOnce で 1 回だけ失敗や時刻操作を差し込める。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    writeFile: vi.fn(actual.writeFile),
  };
});

// 【補足】テストで繰り返し使う接続レコード。serverUrl / workspaceId / workspaceCwd の 3 つ組が接続のキー。
let home: string;
const record = {
  serverUrl: 'https://hub.example',
  workspaceId: 'ws_1',
  workspaceCwd: '/work',
  allowHttp: false,
};

// 【補足】テストごとに一時ディレクトリを作って QWEN_HOME に設定し、connections.json の置き場所を隔離する。
// afterEach で環境変数・モックを戻し、ディレクトリを削除する。
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'host-connections-'));
  vi.stubEnv('QWEN_HOME', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

// 【補足】基本動作: 同じキー（serverUrl, workspaceId, workspaceCwd）で保存し直すと上書きされ（allowHttp が更新）、
// キーが違えば別レコードとして追加される。ファイルは秘密を含まないが 0600（所有者のみ読み書き）で作られること
// （Windows には POSIX パーミッションが無いのでスキップ）。削除は存在すれば true、2 回目は false を返す。
it('saves one record per connection, privately, and removes it', async () => {
  await saveAgentHostConnection(record);
  await saveAgentHostConnection({ ...record, allowHttp: true });
  await saveAgentHostConnection({ ...record, workspaceId: 'ws_2' });

  expect(await readAgentHostConnections()).toEqual([
    { ...record, allowHttp: true },
    { ...record, workspaceId: 'ws_2' },
  ]);
  if (process.platform !== 'win32') {
    expect((await fs.stat(agentHostConnectionsPath())).mode & 0o777).toBe(
      0o600,
    );
  }

  expect(await removeAgentHostConnection(record)).toBe(true);
  expect(await removeAgentHostConnection(record)).toBe(false);
  expect(await readAgentHostConnections()).toEqual([
    { ...record, workspaceId: 'ws_2' },
  ]);
});

// 【補足】findAgentHostConnection の検索キーには allowHttp を含めないこと、キーの各要素が違えば見つからないこと、
// そして壊れた JSON ファイルは例外にせず「レコードなし」として扱う（寛容な読み取り）ことを確認する。
it('finds a saved connection by its key, reading an unreadable file as none', async () => {
  expect(await findAgentHostConnection(record)).toBeUndefined();
  await saveAgentHostConnection(record);
  // The key leaves `allowHttp` out, as the restore loop's match does.
  // キーには `allowHttp` を含めない。再接続ループでの照合と同じ規則。
  const overHttp = { ...record, allowHttp: true };
  expect(await findAgentHostConnection(overHttp)).toEqual(record);
  for (const other of [
    { ...record, workspaceId: 'ws_2' },
    { ...record, workspaceCwd: '/other' },
    { ...record, serverUrl: 'https://elsewhere.example' },
  ]) {
    expect(await findAgentHostConnection(other)).toBeUndefined();
  }
  await fs.writeFile(agentHostConnectionsPath(), '{not json');
  expect(await findAgentHostConnection(record)).toBeUndefined();
});

// 【補足】厳密版 findAgentHostConnectionChecked は、結果を 3 種類のユニオン型で返す:
// { kind: 'absent' }（本当に無い）/ { kind: 'found', record } / { kind: 'unreadable', error }。
// 破損 JSON、スキーマ不一致、新しいスキーマ版、ディレクトリになっている（EISDIR）などはすべて 'unreadable' になること、
// 一方で寛容版 findAgentHostConnection は同じ状況でも undefined を返すことを確認する。
it('tells an absent record apart from an unreadable file', async () => {
  // The disconnect guard may only stop a connection it can confirm is
  // forgotten; "could not read" must not pass for "no record", or the restore
  // loop reconnects the record still on disk and undoes the disconnect.
  // 切断（disconnect）時のガードは、記録が確かに消えたと確認できた接続だけを止めてよい。
  // 「読めなかった」を「記録なし」とみなしてはならない。そうすると、ディスクにまだ残っている記録から
  // 再接続ループが再接続してしまい、切断が取り消されてしまう。
  expect(await findAgentHostConnectionChecked(record)).toEqual({
    kind: 'absent',
  });
  await saveAgentHostConnection(record);
  expect(await findAgentHostConnectionChecked(record)).toEqual({
    kind: 'found',
    record,
  });
  // Nor is a corrupt file: one that reads as corrupt now may read whole
  // later, and the restore loop would then reconnect from it.
  // 破損ファイルも「記録なし」ではない: 今は壊れて読めても、後で（書き込み途中だっただけなど）
  // 完全に読めるようになるかもしれず、そのとき再接続ループがそこから再接続してしまう。
  // 【補足】以下の for では、schemaVersion はあるが connections が無い・null・空オブジェクト・
  // schemaVersion が文字列、といった「JSON としては正しいが形が違う」内容も ECORRUPT 扱いになることを確認している。
  await fs.writeFile(agentHostConnectionsPath(), '{not json');
  expect(await findAgentHostConnectionChecked(record)).toEqual({
    kind: 'unreadable',
    error: expect.objectContaining({ code: 'ECORRUPT' }),
  });
  for (const content of [
    '{"schemaVersion":1}',
    'null',
    '{}',
    '{"schemaVersion":"2","connections":[]}',
  ]) {
    await fs.writeFile(agentHostConnectionsPath(), content);
    expect(await findAgentHostConnectionChecked(record)).toEqual({
      kind: 'unreadable',
      error: expect.objectContaining({ code: 'ECORRUPT' }),
    });
  }
  // A newer version's file may: that version would reconnect from it.
  // 新しいバージョンが書いたファイルも同様: そのバージョンのデーモンがそこから再接続しうる。
  await fs.writeFile(
    agentHostConnectionsPath(),
    JSON.stringify({ schemaVersion: 2, connections: [record] }),
  );
  expect(await findAgentHostConnectionChecked(record)).toEqual({
    kind: 'unreadable',
    error: expect.objectContaining({
      message: expect.stringMatching(/newer version of Qwen Code \(schema 2\)/),
    }),
  });
  // Nor is a read failure: a path that is a directory reads as EISDIR, a
  // non-ENOENT error the strict reader must surface rather than swallow.
  // 読み取り失敗も同様: パスがディレクトリだと EISDIR になる。これは ENOENT（ファイルなし）以外の
  // エラーなので、厳密版の読み取りは握りつぶさずに呼び出し元へ伝えなければならない。
  await fs.rm(agentHostConnectionsPath(), { force: true });
  await fs.mkdir(agentHostConnectionsPath());
  expect(await findAgentHostConnectionChecked(record)).toEqual({
    kind: 'unreadable',
    error: expect.objectContaining({ code: 'EISDIR' }),
  });
  // The resilient lookup the restore loop uses still reads unreadable as none.
  // 再接続ループが使う寛容な検索は、読めないファイルを引き続き「なし」として扱う。
  await fs.rm(agentHostConnectionsPath(), { recursive: true, force: true });
  await fs.writeFile(agentHostConnectionsPath(), '{not json');
  expect(await findAgentHostConnection(record)).toBeUndefined();
});

// 【補足】モックを通さない本物の fs/promises。writeFile のモック実装の中で実際の書き込みを行うために使う。
// トップレベル await（ESM のモジュール直下で await できる機能）を使っている。
const actualFs =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

// 【補足】proper-lockfile が「他者がロックを保持中」のときに投げるエラー（code: 'ELOCKED'）を模したもの。
const lockBusy = () =>
  Object.assign(new Error('Lock file is already being held'), {
    code: 'ELOCKED',
  });

/** A lock spy whose first call resolves `attempted`, without advancing time. （最初に呼ばれた時点で `attempted` を解決するロックのスパイ。時間は進めない） */
// 【補足】フェイクタイマー（vi.useFakeTimers）を使うテストでは、「ロック取得が 1 回試みられた」ことを
// 確認してから vi.runAllTimersAsync() で時間を進めたい。firstAttempt はその合図となる Promise。
// implementation の既定は常に ELOCKED を投げる（＝ロックがずっと取れない）。
function spyOnLock(
  implementation: typeof lockfile.lock = async () => {
    throw lockBusy();
  },
) {
  let attempted!: () => void;
  const firstAttempt = new Promise<void>((resolve) => (attempted = resolve));
  const spy = vi
    .spyOn(lockfile, 'lock')
    .mockImplementation((...args: Parameters<typeof lockfile.lock>) => {
      attempted();
      return implementation(...args);
    });
  return { spy, firstAttempt };
}

// 【補足】実時間（最大 20 秒）で動かすテスト。クラッシュしたプロセスが残したロックディレクトリ
// （connections.json.lock）を mtime 4 秒前で作っておき、書き込み側がそれが stale になるまで待ってから
// 書き込みに成功することを確認する。proper-lockfile はロックをディレクトリ作成（mkdir はアトミック）で表し、
// mtime を定期的に更新して生存を示す。
it('waits out a lock that a crashed process left behind', async () => {
  // A holder killed while it held the lock (SIGKILL, OOM) leaves it until it
  // goes stale (10 s). A shorter wait reported the join unsaved, so a restart
  // lost the connection. This lock was last refreshed 4 s ago and goes stale
  // in about 6 s (5 s if the filesystem rounds mtimes to the second), past
  // the 3.75 s the old retries waited.
  // ロック保持中に強制終了された保持者（SIGKILL、OOM）は、ロックが stale（10 秒）になるまでそれを残す。
  // 以前の短い待ち時間では join が「保存されなかった」と報告され、再起動で接続が失われていた。
  // このロックの最終更新は 4 秒前なので、約 6 秒後（ファイルシステムが mtime を秒単位に丸めるなら 5 秒後）に
  // stale になる。これは旧リトライの待ち時間 3.75 秒より長い。
  await fs.mkdir(path.dirname(agentHostConnectionsPath()), { recursive: true });
  const lockDir = `${agentHostConnectionsPath()}.lock`;
  await fs.mkdir(lockDir);
  const lastRefresh = new Date(Date.now() - 4000);
  await fs.utimes(lockDir, lastRefresh, lastRefresh);
  const startedAt = Date.now();
  await saveAgentHostConnection(record);
  // The wait shows the planted lock was in the way; a lock the code never
  // looked at would let the write through in milliseconds.
  // 待ち時間が発生したことで、仕込んだロックが実際に障害になっていたと分かる。コードがロックを
  // 見ていなければ書き込みは数ミリ秒で通ってしまう。
  expect(Date.now() - startedAt).toBeGreaterThan(4000);
  expect(await readAgentHostConnections()).toEqual([record]);
}, 20_000);

// 【補足】フェイクタイマーで、ロックが取れないまま待ち続ける総時間（LOCK_WAIT_MS = 12 秒）を検証する。
// stale 閾値が proper-lockfile 既定の 10 秒であること（他バージョンのデーモンと同じロック規約を共有するため）、
// そして諦めるまでに少なくとも 12 秒待つこと（10 秒 + 先付け 1 秒 + 余裕）を確認する。
it("waits longer than a dead holder's lock can take to go stale", async () => {
  // A lock stamped just before its holder crashed can take `stale` plus 1 s
  // to go stale: proper-lockfile stamps a process's first lock up to 1 s
  // ahead. The writer must still be waiting by then, with some margin.
  // 保持者がクラッシュする直前に時刻を刻まれたロックは、stale になるまで `stale` + 1 秒かかりうる:
  // proper-lockfile はプロセスの最初のロックの時刻を最大 1 秒先付けするため。書き込み側はその時点でも
  // 余裕を持ってまだ待っていなければならない。
  vi.useFakeTimers();
  // No jitter, so the last attempt lands right after the deadline.
  // ジッター（ランダムな揺らぎ）をなくし、最後の試行が期限の直後に来るようにする。
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  const { spy, firstAttempt } = spyOnLock();
  try {
    const startedAt = Date.now();
    const outcome = saveAgentHostConnection(record).catch(
      (error: unknown) => error,
    );
    await firstAttempt;
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ code: 'ELOCKED' });
    // proper-lockfile's default: daemons of other versions share this lock.
    // proper-lockfile の既定値: 他バージョンのデーモンもこのロックを共有するため、既定値から変えない。
    const { stale } = spy.mock.calls[0][1]!;
    expect(stale).toBe(10_000);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(12_000);
  } finally {
    spy.mockRestore();
    random.mockRestore();
    vi.useRealTimers();
  }
});

// 【補足】保存と削除を同時に呼び、どちらも ELOCKED で諦めるが、合計時間が 14 秒未満であることを確認する。
// もし待ち時間が「自分の順番が来てから」数えられると、2 番目は 12 秒 + 12 秒 = 24 秒近く待つことになり、
// HTTP リクエスト（join など）が長時間ぶら下がってしまう。
it('does not wait again for each writer queued behind a held lock', async () => {
  // Writers in one daemon take turns; the wait counts from each call, so a
  // second writer queued behind one that waited the lock out gives up with
  // it instead of waiting its own full turn after it.
  // 1 つのデーモン内の書き込み側は順番に処理される。待ち時間は各呼び出し時点から数えるので、
  // ロックを待ち切った書き込み側の後ろに並んだ 2 番目は、その後で自分の分を丸ごと待つのではなく、
  // 一緒に諦める。
  vi.useFakeTimers();
  const { spy, firstAttempt } = spyOnLock();
  try {
    const startedAt = Date.now();
    const outcomes = await Promise.all([
      saveAgentHostConnection(record).catch((error: unknown) => error),
      removeAgentHostConnection(record).catch((error: unknown) => error),
      (async () => {
        await firstAttempt;
        await vi.runAllTimersAsync();
      })(),
    ]);
    expect(outcomes.slice(0, 2)).toMatchObject([
      { code: 'ELOCKED' },
      { code: 'ELOCKED' },
    ]);
    expect(Date.now() - startedAt).toBeLessThan(14_000);
  } finally {
    spy.mockRestore();
    vi.useRealTimers();
  }
});

// 【補足】前のテストの補完: 期限切れで順番が回ってきても、その時点でロックが空いていれば 1 回は試して
// 成功すること。1 番目が失敗した瞬間に free = true にしてロックを解放した状態を作り、2 番目（ws_2）だけが
// 保存されることを確認する。
it('still tries once when its turn comes after its wait is over', async () => {
  // Queued behind a writer that waited a held lock out: by its turn the lock
  // is free, so it takes it rather than failing without a look.
  // 保持中のロックを待ち切った書き込み側の後ろに並んでいた場合: 自分の順番が来た時点でロックが空いていれば、
  // 確認もせずに失敗するのではなくロックを取る。
  vi.useFakeTimers();
  const realLock = lockfile.lock;
  let free = false;
  const { spy, firstAttempt } = spyOnLock(async (...args) => {
    if (!free) throw lockBusy();
    return realLock(...args);
  });
  try {
    const first = saveAgentHostConnection(record).catch((error: unknown) => {
      free = true;
      return error;
    });
    const second = saveAgentHostConnection({ ...record, workspaceId: 'ws_2' });
    await firstAttempt;
    await vi.runAllTimersAsync();
    expect(await first).toMatchObject({ code: 'ELOCKED' });
    await second;
    expect(spy.mock.calls.length).toBeGreaterThan(2);
    expect(
      (await readAgentHostConnections()).map((entry) => entry.workspaceId),
    ).toEqual(['ws_2']);
  } finally {
    spy.mockRestore();
    vi.useRealTimers();
  }
});

// 【補足】先頭の書き込みがロック取得で永久に止まる（Promise が解決しない）状況を作る:
// 1. stuck: 最初のロック呼び出しが返らない
// 2. queued: その後ろに並んだ削除は、自分の期限（12 秒 + 猶予 1.5 秒）で ELOCKED として諦める
// 3. next: さらに後ろの保存は、stuck が終わるまでロックを試みない（同時書き込みを防ぐ）
// 4. unstick で stuck を EIO で失敗させると、next がようやくロックを取り保存する
it('gives up at its deadline when the writer ahead of it is stuck', async () => {
  // A writer stuck on a hung disk must not hold every later write, and the
  // join waiting on one, past its own wait. The writer after that still
  // waits for the stuck one, so the two never write at once.
  // ハングしたディスクで止まった書き込み側が、後続のすべての書き込み（とそれを待つ join）を
  // 各自の待ち時間を超えて止め続けてはならない。一方で、その後の書き込み側は止まっている書き込みの
  // 終了を待つので、2 つが同時に書き込むことはない。
  vi.useFakeTimers();
  const realLock = lockfile.lock;
  let unstick!: (error: Error) => void;
  const { spy, firstAttempt } = spyOnLock((...args) =>
    spy.mock.calls.length === 1
      ? new Promise((_resolve, reject) => {
          unstick = reject;
        })
      : realLock(...args),
  );
  try {
    const stuck = saveAgentHostConnection(record).catch(
      (error: unknown) => error,
    );
    await firstAttempt;
    const queued = removeAgentHostConnection(record).catch(
      (error: unknown) => error,
    );
    // Its own wait, plus the short grace for the writer ahead's last try.
    // 自分の待ち時間に、前の書き込み側の最後の試行のための短い猶予を足した分だけ進める。
    await vi.advanceTimersByTimeAsync(13_500);
    expect(await queued).toMatchObject({ code: 'ELOCKED' });
    const next = saveAgentHostConnection({ ...record, workspaceId: 'ws_2' });
    const tookLock = await vi
      .waitFor(() => expect(spy).toHaveBeenCalledTimes(2), {
        timeout: 300,
        interval: 20,
      })
      .then(
        () => true,
        () => false,
      );
    expect(tookLock).toBe(false);
    unstick(Object.assign(new Error('EIO'), { code: 'EIO' }));
    expect(await stuck).toMatchObject({ code: 'EIO' });
    await next;
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
    vi.useRealTimers();
  }
});

// 【補足】同じプロセスから 4 件同時に保存しても、ロック呼び出しはちょうど 4 回（競合によるリトライなし）で、
// 4 件すべてが順序どおり保存されることを確認する。プロセス内で Promise チェーンにより直列化されている証拠。
it('lets writers in one process take turns instead of racing for the lock', async () => {
  // Two writers behind the same dead lock would reach proper-lockfile's
  // stale takeover together and could both take it. Taking turns, each one
  // finds the lock free and takes it on its first attempt.
  // 同じ死んだロックの後ろで待つ 2 つの書き込み側は、proper-lockfile の stale 奪取に同時に到達し、
  // 両方が取得してしまう可能性がある。順番に処理すれば、各書き込み側は空いたロックを最初の試行で取得できる。
  const lockSpy = vi.spyOn(lockfile, 'lock');
  try {
    await Promise.all(
      ['ws_1', 'ws_2', 'ws_3', 'ws_4'].map((workspaceId) =>
        saveAgentHostConnection({ ...record, workspaceId }),
      ),
    );
    expect(lockSpy).toHaveBeenCalledTimes(4);
    expect(
      (await readAgentHostConnections()).map((entry) => entry.workspaceId),
    ).toEqual(['ws_1', 'ws_2', 'ws_3', 'ws_4']);
  } finally {
    lockSpy.mockRestore();
  }
});

// 【補足】最初のロック試行の直前に ~/.qwen/agent-hosts ディレクトリごと削除して ENOENT を起こし、
// 2 回目の試行で成功する（＝ENOENT は一時的なエラーとしてリトライされる）ことを確認する。
it('retries a lock that vanished while it was being taken, and its directory', async () => {
  // Two waiters taking over the same stale lock: one removes the lock the
  // other has just made, and that attempt fails with ENOENT. So does one
  // whose directory went away. Neither is a reason to give up.
  // 同じ stale ロックを奪取しようとする 2 つの待機者: 一方が、もう一方が作ったばかりのロックを削除し、
  // その試行は ENOENT で失敗する。ディレクトリが消えた場合も同じ。どちらも諦める理由にはならない。
  const directory = path.dirname(agentHostConnectionsPath());
  const realLock = lockfile.lock;
  const lockSpy = vi
    .spyOn(lockfile, 'lock')
    .mockImplementationOnce(async (...args) => {
      await fs.rm(directory, { recursive: true, force: true });
      return realLock(...args);
    })
    .mockImplementation(realLock);
  try {
    await saveAgentHostConnection(record);
    expect(lockSpy).toHaveBeenCalledTimes(2);
    expect(await readAgentHostConnections()).toEqual([record]);
  } finally {
    lockSpy.mockRestore();
  }
});

// 【補足】Windows では削除中のディレクトリに触れると EPERM / EBUSY が返ることがあるため、win32 では
// これらを一時的エラーとしてリトライする（試行 2 回で保存成功）。Linux の EPERM は本当の権限エラーなので
// リトライせず 1 回で失敗する。process.platform を Object.defineProperty で一時的に書き換えて OS を偽装している。
// it.each は Java の JUnit @ParameterizedTest に相当し、%s に各行の値が入る。
it.each([
  ['win32', 'EPERM', 2],
  ['win32', 'EBUSY', 2],
  ['linux', 'EPERM', 1],
] as const)(
  'retries what a directory being deleted gives on Windows (%s, %s)',
  async (platform, code, attempts) => {
    const realLock = lockfile.lock;
    const realPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: platform });
    const lockSpy = vi
      .spyOn(lockfile, 'lock')
      .mockRejectedValueOnce(Object.assign(new Error(code), { code }))
      .mockImplementation(realLock);
    try {
      const outcome = await saveAgentHostConnection(record).then(
        () => 'saved',
        (error: { code?: string }) => error.code,
      );
      expect(outcome).toBe(attempts === 2 ? 'saved' : code);
      expect(lockSpy).toHaveBeenCalledTimes(attempts);
    } finally {
      lockSpy.mockRestore();
      Object.defineProperty(process, 'platform', { value: realPlatform });
    }
  },
);

// 【補足】Windows で EPERM が期限まで続いた場合、ELOCKED に読み替えず EPERM のまま呼び出し元へ返すこと、
// かつ期限（12 秒）いっぱいまでリトライしていることを確認する。
it('surfaces what still fails at the deadline as it is', async () => {
  // On Windows EPERM is also a lasting "access denied": reported as a busy
  // lock, a disconnect would answer 503 forever and never read the file.
  // Windows の EPERM は恒常的な「アクセス拒否」の場合もある。それを「ロック使用中」として報告すると、
  // 切断（disconnect）は永遠に 503 を返し続け、ファイルを読むこともない。
  vi.useFakeTimers();
  const realPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const { spy: lockSpy, firstAttempt } = spyOnLock(async () => {
    throw Object.assign(new Error('EPERM: operation not permitted'), {
      code: 'EPERM',
    });
  });
  try {
    const startedAt = Date.now();
    const outcome = saveAgentHostConnection(record).catch(
      (error: unknown) => error,
    );
    await firstAttempt;
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({
      code: 'EPERM',
      message: 'EPERM: operation not permitted',
    });
    // Retried all the way, as a directory being deleted can answer it too.
    // 削除中のディレクトリも EPERM を返しうるため、期限まで最後までリトライしている。
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(12_000);
    expect(lockSpy.mock.calls.length).toBeGreaterThan(1);
  } finally {
    lockSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: realPlatform });
    vi.useRealTimers();
  }
});

/**
 * A spy over the real lock that hands back the options it was given, runs
 * `afterLock` once it holds it, and releases whatever it took.
 *
 * 日本語
 * 本物のロック処理を包むスパイ。渡されたオプションを返し、ロック取得後に `afterLock` を実行し、
 * 取得したものはすべて解放する。
 *
 * 【補足】options に記録される onCompromised（ロックを失ったときのコールバック）をテストから直接呼び、
 * 「ロック保持中に別プロセスに奪われた」状況を再現するのが主な用途。calledAt はロック試行時刻の記録。
 */
function spyOnRealLock(afterLock?: (given: lockfile.LockOptions) => void) {
  const realLock = lockfile.lock;
  const options: lockfile.LockOptions[] = [];
  const calledAt: number[] = [];
  const releases: Array<() => Promise<void>> = [];
  const spy = vi
    .spyOn(lockfile, 'lock')
    .mockImplementation(async (file, given) => {
      calledAt.push(Date.now());
      options.push(given!);
      const release = await realLock(file, given);
      releases.push(release);
      afterLock?.(given!);
      return release;
    });
  return {
    options,
    calledAt,
    restore: async () => {
      spy.mockRestore();
      for (const release of releases) await release().catch(() => undefined);
    },
  };
}

// 【補足】proper-lockfile が「stale 閾値内にロックの mtime を更新できなかった＝ロックを失った」ときに
// onCompromised へ渡すエラー（code: 'ECOMPROMISED'）を模したもの。
const compromise = () =>
  Object.assign(new Error('Unable to update lock within the stale threshold'), {
    code: 'ECOMPROMISED',
  });

// 【補足】ロック取得直後に onCompromised を呼ぶ（＝ロックを失ったことにする）と、
// (1) onCompromised 自体は例外を投げない、(2) 保存は ECOMPROMISED で失敗する、(3) writeFile は一度も呼ばれない、
// (4) ファイルの内容は元のまま、であることを確認する。
it('does not write once another writer has taken its lock over', async () => {
  // A holder that stalled past `stale` (a paused VM, a hung disk) has lost
  // its lock. proper-lockfile's default handler would throw from a timer
  // and take the daemon down; this one only records it, and the write is
  // refused, so it cannot overwrite the record of the writer that took over.
  // `stale` を超えて停止していた保持者（一時停止した VM、ハングしたディスク）はロックを失っている。
  // proper-lockfile の既定ハンドラーはタイマーから例外を投げてデーモンごと落としてしまうが、ここでのハンドラーは
  // それを記録するだけで、書き込みは拒否される。よって、ロックを奪った書き込み側の記録を上書きできない。
  await saveAgentHostConnection(record);
  const lock = spyOnRealLock((given) => {
    expect(() => given.onCompromised!(compromise())).not.toThrow();
  });
  vi.mocked(fs.writeFile).mockClear();
  try {
    await expect(
      saveAgentHostConnection({ ...record, workspaceId: 'ws_2' }),
    ).rejects.toMatchObject({ code: 'ECOMPROMISED' });
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(await readAgentHostConnections()).toEqual([record]);
  } finally {
    await lock.restore();
  }
});

// 【補足】書き込みは「一時ファイル（.tmp）に書く → rename で本来のファイル名に置き換える」アトミック方式。
// 一時ファイルの書き込み直後にロック喪失を通知した場合、rename をせずに失敗し、一時ファイルも片付け、
// かつ（もう他者のものになった）ロックディレクトリは削除しないことを確認する。
it('does not rename its write into place when the lock is reported lost after writing it', async () => {
  await saveAgentHostConnection(record);
  const lock = spyOnRealLock();
  vi.mocked(fs.writeFile).mockImplementationOnce(async (...args) => {
    await actualFs.writeFile(...args);
    lock.options[0].onCompromised!(compromise());
  });
  try {
    await expect(
      saveAgentHostConnection({ ...record, workspaceId: 'ws_2' }),
    ).rejects.toMatchObject({ code: 'ECOMPROMISED' });
    expect(await readAgentHostConnections()).toEqual([record]);
    // The refused write leaves no temporary file behind.
    // 拒否された書き込みは一時ファイルを残さない。
    const entries = await fs.readdir(path.dirname(agentHostConnectionsPath()));
    expect(entries.filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
    // Nor does it remove the lock, which is another writer's now.
    // ロックも削除しない。今は別の書き込み側のものだから。
    expect(entries).toContain('connections.json.lock');
  } finally {
    await lock.restore();
  }
});

// 【補足】onCompromised がまだ呼ばれていなくても、ロック保持時間が上限（LOCK_HOLD_LIMIT_MS = stale - 2 秒 = 8 秒）に
// 達したら自主的に書き込みを中止すること。Date.now を 8 秒先に偽装して再現する。中止後はロックディレクトリが
// 削除されている（ENOENT）ことも確認する。
it('does not write after stalling past the hold limit, and still lets go of the lock', async () => {
  // Stalled for 8 s while holding it: another writer may have taken the lock
  // over as stale, so the write is refused. The lock is let go of at once,
  // rather than held up for a waiter in another daemon.
  // ロック保持中に 8 秒止まっていた: 別の書き込み側がロックを stale として奪ったかもしれないので、
  // 書き込みは拒否される。ロックは、他のデーモンで待っている者を待たせ続けないよう、すぐに手放す。
  await saveAgentHostConnection(record);
  const lock = spyOnRealLock();
  const realNow = Date.now;
  const lockDir = `${agentHostConnectionsPath()}.lock`;
  vi.mocked(fs.writeFile).mockImplementationOnce(async (...args) => {
    await actualFs.writeFile(...args);
    const later = realNow() + 8000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
  });
  try {
    await expect(
      saveAgentHostConnection({ ...record, workspaceId: 'ws_2' }),
    ).rejects.toMatchObject({ code: 'ECOMPROMISED' });
    expect(await readAgentHostConnections()).toEqual([record]);
    const entries = await fs.readdir(path.dirname(agentHostConnectionsPath()));
    expect(entries.filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
    await expect(fs.stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.mocked(Date.now).mockRestore?.();
    await lock.restore();
  }
});

// 【補足】境界値の確認: ロック試行から 7 秒（上限 8 秒未満）なら、遅いだけとみなして書き込みを完了すること。
it('still writes when the write took a while, short of the hold limit', async () => {
  // A slow disk is not a stall: 7 s from the attempt is inside the 8 s limit.
  // 遅いディスクは停止ではない: 試行から 7 秒は 8 秒の上限内。
  await saveAgentHostConnection(record);
  const lock = spyOnRealLock();
  vi.mocked(fs.writeFile).mockImplementationOnce(async (...args) => {
    await actualFs.writeFile(...args);
    const later = lock.calledAt[0] + 7000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
  });
  try {
    await saveAgentHostConnection({ ...record, workspaceId: 'ws_2' });
    expect(
      (await readAgentHostConnections()).map((entry) => entry.workspaceId),
    ).toEqual(['ws_1', 'ws_2']);
  } finally {
    vi.mocked(Date.now).mockRestore?.();
    await lock.restore();
  }
});

// 【補足】保持時間の起点が「ロック取得完了時」ではなく「ロック試行時」であることを確認する。
// ロックの mtime は試行時（mkdir 時）に刻まれるため、他プロセスから見た stale 判定もそこから数えられるから。
it('counts the hold from the attempt, which is when the lock is dated', async () => {
  // Taking the lock took 5 s, and the write 3.5 s more: 8.5 s since the
  // lock's mtime was set, so the write is refused.
  // ロック取得に 5 秒、さらに書き込みに 3.5 秒かかった: ロックの mtime が設定されてから 8.5 秒経っているので、
  // 書き込みは拒否される。
  await saveAgentHostConnection(record);
  const realNow = Date.now;
  const lock = spyOnRealLock(() => {
    const later = realNow() + 5000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
  });
  vi.mocked(fs.writeFile).mockImplementationOnce(async (...args) => {
    await actualFs.writeFile(...args);
    const later = realNow() + 8500;
    vi.mocked(Date.now).mockImplementation(() => later);
  });
  try {
    await expect(
      saveAgentHostConnection({ ...record, workspaceId: 'ws_2' }),
    ).rejects.toMatchObject({ code: 'ECOMPROMISED' });
  } finally {
    vi.mocked(Date.now).mockRestore?.();
    await lock.restore();
  }
});

// 【補足】schemaVersion: 2 のファイルがある場合、保存は ENEWERSCHEMA で失敗し、ファイル内容は一切変わらないこと。
// 同じマシンで新旧バージョンの qwen serve が混在しても、古い方が新しい方のデータを壊さないための保護。
it('does not replace a file that a newer version wrote', async () => {
  // Its records are unknown here; a newer daemon on this machine still
  // needs them.
  // そのレコードの形式はこのバージョンでは分からないが、このマシン上の新しいデーモンはまだそれを必要としている。
  await fs.mkdir(path.dirname(agentHostConnectionsPath()), { recursive: true });
  const newer = JSON.stringify({ schemaVersion: 2, hosts: [{ id: 'x' }] });
  await fs.writeFile(agentHostConnectionsPath(), newer);
  await expect(saveAgentHostConnection(record)).rejects.toMatchObject({
    code: 'ENEWERSCHEMA',
    message: expect.stringMatching(/newer version of Qwen Code \(schema 2\)/),
  });
  expect(await fs.readFile(agentHostConnectionsPath(), 'utf8')).toBe(newer);
});

// 【補足】寛容版の readAgentHostConnections は、新しいスキーマのファイルを「接続なし（[]）」として読み、
// その旨のログを 1 回だけ出すこと。v1 を挟んでから v3 になった場合は 1 回だけ再度出力、
// 壊れたファイルは別のメッセージ（ignoring unreadable）になることを確認する。
it('reads a newer version’s file as none, saying so once rather than calling it unreadable', async () => {
  // The restore loop reads it every few seconds: a line each time would
  // fill the log, and the file is intact, only not this version's.
  // 再接続ループは数秒ごとにこのファイルを読む。毎回 1 行出すとログが埋まってしまう。また、ファイルは
  // 壊れているわけではなく、このバージョンのものではないだけ。
  await fs.mkdir(path.dirname(agentHostConnectionsPath()), { recursive: true });
  await fs.writeFile(
    agentHostConnectionsPath(),
    JSON.stringify({ schemaVersion: 2, connections: [record] }),
  );
  expect(await readAgentHostConnections()).toEqual([]);
  expect(await readAgentHostConnections()).toEqual([]);
  expect(vi.mocked(writeStderrLine).mock.calls).toEqual([
    [
      `qwen serve: not reconnecting from ${agentHostConnectionsPath()}, which a newer version of Qwen Code wrote.`,
    ],
  ]);
  vi.mocked(writeStderrLine).mockClear();

  // Read here again, then taken over again: said again.
  // このバージョンで再び読めるようになり、その後また新バージョンに取って代わられた: もう一度出力する。
  await fs.writeFile(
    agentHostConnectionsPath(),
    JSON.stringify({ schemaVersion: 1, connections: [] }),
  );
  expect(await readAgentHostConnections()).toEqual([]);
  await fs.writeFile(
    agentHostConnectionsPath(),
    JSON.stringify({ schemaVersion: 3, connections: [] }),
  );
  expect(await readAgentHostConnections()).toEqual([]);
  expect(writeStderrLine).toHaveBeenCalledTimes(1);
  vi.mocked(writeStderrLine).mockClear();

  await fs.writeFile(agentHostConnectionsPath(), '{not json');
  expect(await readAgentHostConnections()).toEqual([]);
  expect(writeStderrLine).toHaveBeenCalledWith(
    expect.stringMatching(/^qwen serve: ignoring unreadable /),
  );
});

// 【補足】壊れたファイルに対する削除で書き込みが EROFS（読み取り専用ファイルシステム）で失敗した場合、
// エラーをそのまま返し、ファイルは壊れたまま残り、厳密版の検索はそれを引き続き 'unreadable' と報告すること。
it('leaves a corrupt file that it could not replace, and still calls it unreadable', async () => {
  // The removal's write fails (a read-only remount after a torn write); the
  // file stays as it was, and the disconnect guard is told it is corrupt.
  // 削除のための書き込みが失敗する（書き込み途中で壊れた後、読み取り専用で再マウントされた等）。
  // ファイルは元のまま残り、切断ガードには「破損している」と伝えられる。
  await fs.mkdir(path.dirname(agentHostConnectionsPath()), { recursive: true });
  await fs.writeFile(agentHostConnectionsPath(), '{not json');
  vi.mocked(fs.writeFile).mockRejectedValueOnce(
    Object.assign(new Error('EROFS: read-only file system'), {
      code: 'EROFS',
    }),
  );
  await expect(removeAgentHostConnection(record)).rejects.toMatchObject({
    code: 'EROFS',
  });
  expect(await fs.readFile(agentHostConnectionsPath(), 'utf8')).toBe(
    '{not json',
  );
  expect(await findAgentHostConnectionChecked(record)).toEqual({
    kind: 'unreadable',
    error: expect.objectContaining({ code: 'ECORRUPT' }),
  });
});

// 【補足】既存ファイルの読み込みが一時的な EMFILE（開いているファイルが多すぎる）で失敗したら、
// 「空のファイル」とみなして上書きせず、保存自体をエラーにすること。
it('refuses to write over a file it cannot read right now', async () => {
  // A transient EMFILE or EIO is not an empty file: writing would replace
  // every other saved connection with this one.
  // 一時的な EMFILE や EIO は空ファイルを意味しない: そのまま書けば、保存済みの他の接続をすべて
  // この 1 件で置き換えてしまう。
  await saveAgentHostConnection(record);
  vi.mocked(fs.readFile).mockRejectedValueOnce(
    Object.assign(new Error('EMFILE: too many open files'), {
      code: 'EMFILE',
    }),
  );
  await expect(
    saveAgentHostConnection({ ...record, workspaceId: 'ws_2' }),
  ).rejects.toMatchObject({ code: 'EMFILE' });
  expect(await readAgentHostConnections()).toEqual([record]);
});

// 【補足】一方、壊れた JSON は再接続ループにとっても何の情報も持たないので、保存時には上書きしてよいこと。
// （前のテストの「一時的な読み取りエラー」とは扱いが異なる点に注意）
it('replaces a corrupt file, which holds nothing the restore loop would use', async () => {
  await fs.mkdir(path.dirname(agentHostConnectionsPath()), { recursive: true });
  await fs.writeFile(agentHostConnectionsPath(), '{not json');
  await saveAgentHostConnection(record);
  expect(await readAgentHostConnections()).toEqual([record]);
});

// POSIX only: what rmdir reports for a regular file is platform-specific.
// POSIX 限定: 通常ファイルに rmdir した場合のエラーはプラットフォームによって異なるため。
// 【補足】ロックディレクトリの位置に通常ファイルがあると、stale ロックとして削除できず ENOTDIR になる。
// 待っても解決しないエラーなので、リトライせず即座（2 秒未満・ロック試行 1 回）に失敗することを確認する。
it.skipIf(process.platform === 'win32')(
  'fails at once when waiting cannot help',
  async () => {
    // A regular file where the lock directory goes cannot be removed as a
    // stale lock (ENOTDIR), however long the writer waits; nor does a
    // read-only or full disk clear in seconds.
    // ロックディレクトリの位置にある通常ファイルは、書き込み側がどれだけ待っても stale ロックとして
    // 削除できない（ENOTDIR）。読み取り専用やディスクフルも数秒で解消するものではない。
    await fs.mkdir(path.dirname(agentHostConnectionsPath()), {
      recursive: true,
    });
    const lockPath = `${agentHostConnectionsPath()}.lock`;
    await fs.writeFile(lockPath, '');
    const longAgo = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, longAgo, longAgo);
    const lockSpy = vi.spyOn(lockfile, 'lock');
    try {
      const startedAt = Date.now();
      await expect(saveAgentHostConnection(record)).rejects.toMatchObject({
        code: 'ENOTDIR',
      });
      // Well short of any retry budget.
      // どのリトライ予算よりも十分に短い。
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(lockSpy).toHaveBeenCalledTimes(1);
      expect(lockSpy.mock.calls[0][1]).not.toHaveProperty('retries');
    } finally {
      lockSpy.mockRestore();
    }
  },
);

// 【補足】ここから再接続ループ（restoreAgentHostConnections）のテスト。
// runtime() は、デーモン内のワークスペースランタイム（ACP ブリッジと世代ガード）の最小限の偽物を作るヘルパー。
// generationGuard はランタイムが差し替えられた（再起動・再読み込み）ことを close() で通知する仕組み。
// `as unknown as AcpSessionBridge` は、必要なプロパティだけを持つオブジェクトを型チェックを迂回して
// 目的の型として扱う TypeScript のテスト用イディオム。
function runtime(workspaceCwd: string) {
  return {
    bridge: { workspaceCwd } as unknown as AcpSessionBridge,
    workspaceCwd,
    generationGuard: createWorkspaceGenerationGuard(),
  };
}

/** Runs a restore and stops its loops afterwards. （再接続処理を開始し、終了後にそのループを止める） */
// 【補足】runtimeFor はワークスペースパスから（信頼済みで利用可能な）ランタイムを返す関数で、undefined なら
// 未信頼・未起動を意味する。retryMs / watchMs を 10ms に縮めてテストを速くし、最後に AbortController で
// ループを止める（Java の Thread.interrupt に近い協調的キャンセル）。
async function restoring(
  runtimeFor: (workspaceCwd: string) => AgentHostRestoreRuntime | undefined,
  body: () => Promise<void>,
) {
  const stop = new AbortController();
  try {
    await restoreAgentHostConnections({
      runtimeFor,
      signal: stop.signal,
      retryMs: 10,
      watchMs: 10,
    });
    await body();
  } finally {
    stop.abort();
  }
}

// 【補足】4 件の記録を用意して再接続ループの振り分けを検証する:
// - /work（ws_1）と /elsewhere: ランタイムがあり認証情報もある → startConnection が呼ばれる
// - ws_revoked: 認証情報が無い（false）→ 失効したとみなし記録から削除される
// - /untrusted: ランタイムが無い（未信頼）→ 接続しないが記録は残し、利用可能になるのを待つ
it('restores the connections of every trusted workspace and prunes one without a credential', async () => {
  await saveAgentHostConnection(record);
  await saveAgentHostConnection({ ...record, workspaceId: 'ws_revoked' });
  await saveAgentHostConnection({ ...record, workspaceCwd: '/elsewhere' });
  await saveAgentHostConnection({ ...record, workspaceCwd: '/untrusted' });
  hasCredential.mockImplementation(
    async (target) =>
      (target as { workspaceId: string }).workspaceId !== 'ws_revoked',
  );
  startConnection.mockResolvedValue(undefined);
  isRunning.mockReturnValue(true);
  const work = runtime('/work');
  const elsewhere = runtime('/elsewhere');

  await restoring(
    (cwd) =>
      cwd === '/work' ? work : cwd === '/elsewhere' ? elsewhere : undefined,
    async () => {
      await vi.waitFor(() => expect(startConnection).toHaveBeenCalledTimes(2));
      expect(startConnection).toHaveBeenCalledWith({
        ...record,
        bridge: work.bridge,
        generationGuard: work.generationGuard,
      });
      expect(startConnection).toHaveBeenCalledWith({
        ...record,
        workspaceCwd: '/elsewhere',
        bridge: elsewhere.bridge,
        generationGuard: elsewhere.generationGuard,
      });
      await vi.waitFor(async () =>
        expect(
          (await readAgentHostConnections()).map((entry) => entry.workspaceId),
        ).not.toContain('ws_revoked'),
      );
      // Still waiting for the untrusted one; never connected.
      // 未信頼のものはまだ待機中で、一度も接続していない。
      expect(
        startConnection.mock.calls.some(
          ([target]) =>
            (target as { workspaceCwd: string }).workspaceCwd === '/untrusted',
        ),
      ).toBe(false);
    },
  );
});

// 【補足】hasCredential が undefined（認証情報を「読めなかった」）の場合は、失効（false）と区別して
// 記録を削除しないこと、ただし接続も試みないことを確認する。一時的な読み取り失敗で記録を失わないため。
it('keeps a connection whose credential cannot be read', async () => {
  await saveAgentHostConnection({ ...record, workspaceId: 'ws_unreadable' });
  hasCredential.mockResolvedValue(undefined);
  const work = runtime('/work');

  await restoring(
    (cwd) => (cwd === '/work' ? work : undefined),
    async () => {
      await vi.waitFor(() => expect(hasCredential).toHaveBeenCalled());
      expect(
        (await readAgentHostConnections()).map((entry) => entry.workspaceId),
      ).toContain('ws_unreadable');
      expect(startConnection).not.toHaveBeenCalled();
    },
  );
});

// 【補足】起動時にコーディネーターが落ちていて 1 回目の接続が ECONNREFUSED で失敗しても、
// retryMs 後に再試行して 2 回目で接続することを確認する。
it('retries a coordinator that is down at boot', async () => {
  await saveAgentHostConnection(record);
  hasCredential.mockResolvedValue(true);
  isRunning.mockReturnValue(true);
  startConnection
    .mockRejectedValueOnce(new Error('ECONNREFUSED'))
    .mockResolvedValue(undefined);
  const work = runtime('/work');

  await restoring(
    () => work,
    async () => {
      await vi.waitFor(() => expect(startConnection).toHaveBeenCalledTimes(2));
    },
  );
});

// 【補足】起動直後はランタイムが無く（ワークスペース未信頼・未起動）接続しないが、50ms 後に利用可能になると
// 監視ループ（watchMs ごと）がそれを検出して接続することを確認する。
it('connects a workspace that becomes available after boot', async () => {
  await saveAgentHostConnection(record);
  hasCredential.mockResolvedValue(true);
  isRunning.mockReturnValue(true);
  startConnection.mockResolvedValue(undefined);
  let available: AgentHostRestoreRuntime | undefined;

  await restoring(
    () => available,
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(startConnection).not.toHaveBeenCalled();
      available = runtime('/work');
      await vi.waitFor(() => expect(startConnection).toHaveBeenCalledOnce());
    },
  );
});

// 【補足】ループ開始後に保存された記録（実行中のデーモンに対して `qwen agents join` した場合）も
// 監視対象として拾い、接続することを確認する。
it('supervises a connection saved after boot', async () => {
  hasCredential.mockResolvedValue(true);
  isRunning.mockReturnValue(true);
  startConnection.mockResolvedValue(undefined);
  const work = runtime('/work');

  await restoring(
    () => work,
    async () => {
      // `qwen agents join` against the running daemon saves the record later.
      // 実行中のデーモンに対する `qwen agents join` は、後から記録を保存する。
      await saveAgentHostConnection(record);
      await vi.waitFor(() =>
        expect(startConnection).toHaveBeenCalledWith({
          ...record,
          bridge: work.bridge,
          generationGuard: work.generationGuard,
        }),
      );
    },
  );
});

// 【補足】ランタイム差し替えと記録削除の検証:
// 1. 最初のランタイムで接続（1 回目）
// 2. 新しいランタイムに切り替え、古い方の generationGuard を close → 新しいブリッジで再接続（2 回目）
// 3. 記録を削除し、接続も停止状態（isRunning=false）にする → 再接続されない（回数は 2 回のまま）
it('reconnects on the new runtime when the old one is replaced, and lets a removed record go', async () => {
  await saveAgentHostConnection(record);
  hasCredential.mockResolvedValue(true);
  isRunning.mockReturnValue(true);
  startConnection.mockResolvedValue(undefined);
  let current = runtime('/work');
  const first = current;

  await restoring(
    () => current,
    async () => {
      await vi.waitFor(() => expect(startConnection).toHaveBeenCalledOnce());
      current = runtime('/work');
      first.generationGuard.close();
      await vi.waitFor(() => expect(startConnection).toHaveBeenCalledTimes(2));
      expect(startConnection).toHaveBeenLastCalledWith(
        expect.objectContaining({ bridge: current.bridge }),
      );

      // `DELETE hosts/connect` forgets it; a stopped connection stays down.
      // `DELETE hosts/connect` で記録が忘れられた。停止した接続は停止したままになる。
      await removeAgentHostConnection(record);
      isRunning.mockReturnValue(false);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(startConnection).toHaveBeenCalledTimes(2);
    },
  );
});

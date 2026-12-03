/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Integration coverage for the runtime.json sidecar wiring through
 * Config.startNewSession(). The unit tests in runtimeStatus.test.ts
 * exercise the module in isolation; this file pins the contract that
 * /clear, /reset, /new and /resume — all of which flow through
 * startNewSession() — actually drive the sidecar swap, and only when
 * the interactive UI bootstrap has flipped runtimeStatusEnabled on.
 */

// 【補足】このファイルの役割（上のヘッダー内の説明の訳）:
// Config.startNewSession() を経由した runtime.json サイドカー（sidecar）連携の結合テスト。
// runtimeStatus.test.ts の単体テストはモジュール単体を検証するが、このファイルは
// /clear、/reset、/new、/resume — いずれも startNewSession() を通る — が実際にサイドカーの差し替えを行い、
// しかもそれは対話 UI の起動処理が runtimeStatusEnabled を有効にした場合に限られる、という契約を固定する。
// 【補足】「サイドカー」とは、セッションの会話記録（chats/<sessionId>.jsonl）の隣に置く
// <sessionId>.runtime.json のこと。実行中プロセスの pid・作業ディレクトリ・バージョンなどを書き、
// 外部ツールが「このセッションを今どのプロセスが動かしているか」を知るのに使う。
// 後半ではグローバルなセッションレジストリ（services/session-registry.ts、`qwen sessions ps` が参照）も
// 新しいセッション ID に更新されることを検証する。

import { mkdtemp, readdir, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { readRuntimeStatus, writeRuntimeStatus } from './runtimeStatus.js';
import {
  listLiveSessions,
  registerSession,
  unregisterSession,
} from '../services/session-registry.js';

// 【補足】テストごとに一時ディレクトリを作り、QWEN_RUNTIME_DIR をそこへ向けて実環境のファイルを汚さないようにする。
let tmpDir: string;
let runtimeDir: string;
let prevRuntimeEnv: string | undefined;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qwen-rt-cfg-'));
  runtimeDir = path.join(tmpDir, 'runtime');
  prevRuntimeEnv = process.env['QWEN_RUNTIME_DIR'];
  process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
});

afterEach(async () => {
  if (prevRuntimeEnv === undefined) {
    delete process.env['QWEN_RUNTIME_DIR'];
  } else {
    process.env['QWEN_RUNTIME_DIR'] = prevRuntimeEnv;
  }
  await rm(tmpDir, { recursive: true, force: true });
});

// 【補足】テスト用の最小限の Config を作る。bareMode: true で余計な初期化（拡張や設定ファイル読み込みなど）を省く【推測】。
function makeConfig(sessionId: string): Config {
  return new Config({
    sessionId,
    cwd: tmpDir,
    targetDir: tmpDir,
    debugMode: false,
    model: 'test-model',
    usageStatisticsEnabled: false,
    bareMode: true,
    cliVersion: '0.0.0-test',
  });
}

// The IIFE in startNewSession is fire-and-forget. Poll the filesystem
// briefly instead of guessing a fixed sleep — keeps the test fast on
// happy paths and resilient on slow CI.
//
// 日本語
// startNewSession 内の即時実行関数（IIFE）は投げっぱなし（fire-and-forget、完了を待たない）である。
// 固定時間の sleep を当て推量するのではなく、ファイルシステムを短時間ポーリングする。
// これにより正常時はテストが速く、遅い CI でも安定する。
// 【補足】predicate が null 以外を返すまで 25ms 間隔で繰り返し、timeoutMs を過ぎたら null を返す。
async function waitFor<T>(
  predicate: () => Promise<T | null>,
  timeoutMs = 1000,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value !== null) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

// 【補足】セッション切り替え時の runtime.json の差し替え（古いファイルの削除と新しいファイルの書き込み）を検証する。
describe('Config.startNewSession runtime.json swap', () => {
  it('leaves sibling sidecars alone when this process did not bootstrap one', async () => {
    const sessionA = 'aaaaaaaa-1111-2222-3333-aaaaaaaaaaaa';
    const sessionB = 'bbbbbbbb-1111-2222-3333-bbbbbbbbbbbb';
    const config = makeConfig(sessionA);

    // Pretend a *different* process owns this session id and wrote its
    // own sidecar (e.g. a long-lived shell). A non-interactive `/clear`
    // in our process must not delete it.
    //
    // 日本語
    // *別の* プロセスがこのセッション ID を所有し、自分のサイドカーを書いたと仮定する（例: 長時間動いているシェル）。
    // 自プロセスでの非対話の `/clear` がそれを削除してはならない。
    // 【補足】markRuntimeStatusEnabled() を呼んでいないので、このプロセスはサイドカーの所有者ではない。
    const aPath = config.storage.getRuntimeStatusPath(sessionA);
    await writeRuntimeStatus(aPath, {
      sessionId: sessionA,
      workDir: tmpDir,
      qwenVersion: '0.0.0-test',
    });

    config.startNewSession(sessionB);
    // Drain microtasks + any in-flight I/O the IIFE could have queued.
    // マイクロタスクと、IIFE がキューに積んだかもしれない進行中の I/O を消化させる。
    // 【補足】ここは「何も起きないこと」の確認なので waitFor は使えず、固定時間だけ待っている。
    await new Promise((r) => setTimeout(r, 100));

    expect(await readRuntimeStatus(aPath)).not.toBeNull();
    const bPath = config.storage.getRuntimeStatusPath(sessionB);
    expect(await readRuntimeStatus(bPath)).toBeNull();
  });

  it('clears the old sidecar and writes a new one when this process owns it', async () => {
    const sessionA = 'aaaaaaaa-1111-2222-3333-aaaaaaaaaaaa';
    const sessionB = 'bbbbbbbb-1111-2222-3333-bbbbbbbbbbbb';
    const config = makeConfig(sessionA);

    // Mimic what startInteractiveUI() does on launch: write the initial
    // sidecar, then mark this Config as the owner.
    //
    // 日本語
    // 起動時に startInteractiveUI() が行うことを真似る: 最初のサイドカーを書き、その後この Config を所有者として印を付ける。
    // 【補足】期待結果は「新セッション B の runtime.json が自分の pid で作られ、旧セッション A のものは削除される」こと。
    const aPath = config.storage.getRuntimeStatusPath(sessionA);
    await writeRuntimeStatus(aPath, {
      sessionId: sessionA,
      workDir: tmpDir,
      qwenVersion: '0.0.0-test',
    });
    config.markRuntimeStatusEnabled();

    config.startNewSession(sessionB);

    const bPath = config.storage.getRuntimeStatusPath(sessionB);
    const after = await waitFor(() => readRuntimeStatus(bPath));
    expect(after).not.toBeNull();
    expect(after!.sessionId).toBe(sessionB);
    expect(after!.pid).toBe(process.pid);

    expect(await readRuntimeStatus(aPath)).toBeNull();
  });

  it('skips the swap when the session id does not change', async () => {
    const sessionA = 'aaaaaaaa-1111-2222-3333-aaaaaaaaaaaa';
    const config = makeConfig(sessionA);

    const aPath = config.storage.getRuntimeStatusPath(sessionA);
    await writeRuntimeStatus(aPath, {
      sessionId: sessionA,
      workDir: tmpDir,
      qwenVersion: '0.0.0-test',
    });
    config.markRuntimeStatusEnabled();

    const before = await readRuntimeStatus(aPath);

    // Pass the same id back in — startNewSession should be a no-op for
    // the sidecar so we don't churn the file (and lose started_at).
    //
    // 日本語
    // 同じ ID をそのまま渡す — startNewSession はサイドカーに対して何もしないべきで、
    // そうすればファイルを無駄に書き換えずに済む（started_at も失わない）。
    config.startNewSession(sessionA);
    await new Promise((r) => setTimeout(r, 100));

    const after = await readRuntimeStatus(aPath);
    expect(after?.startedAt).toBe(before?.startedAt);

    // No stray sidecars created in the chats/ dir.
    // chats/ ディレクトリに余計なサイドカーが作られていないこと。
    const chatsDir = path.dirname(aPath);
    const entries = await readdir(chatsDir);
    expect(entries.filter((e) => e.endsWith('.runtime.json'))).toEqual([
      `${sessionA}.runtime.json`,
    ]);
  });
});

describe('Config.startNewSession session-registry patch', () => {
  let prevQwenHome: string | undefined;

  beforeEach(() => {
    // Keep the registry inside this test's tmpdir — the patch seam must
    // be exercised against the real registerSession/listLiveSessions
    // round trip, and the default location is the runner's real home.
    //
    // 日本語
    // レジストリをこのテストの一時ディレクトリ内に置く — 更新の継ぎ目（patch seam）は本物の
    // registerSession/listLiveSessions の往復に対して検証しなければならず、既定の保存場所は
    // テスト実行者の本物のホームディレクトリだからである。
    prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(tmpDir, 'qwen-home');
  });

  afterEach(async () => {
    await unregisterSession();
    if (prevQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = prevQwenHome;
    }
  });

  it('keeps the registry record pointing at the swapped session id', async () => {
    const sessionA = 'aaaaaaaa-1111-2222-3333-aaaaaaaaaaaa';
    const sessionB = 'bbbbbbbb-1111-2222-3333-bbbbbbbbbbbb';
    const config = makeConfig(sessionA);
    config.markRuntimeStatusEnabled();
    // registerSession never throws — it returns false on a failed write.
    // Assert the seam itself before relying on anything downstream of
    // it, or a write failure surfaces as a confusing patch-path error.
    //
    // 日本語
    // registerSession は例外を投げない — 書き込みに失敗した場合は false を返す。
    // その先に依存する前に、まず継ぎ目そのものを検証しておく。さもないと、書き込み失敗が
    // 分かりにくい更新経路のエラーとして表面化してしまう。
    const registration = await registerSession({
      sessionId: sessionA,
      cwd: tmpDir,
      qwenVersion: '0.0.0-test',
    });
    expect(registration.registered).toBe(true);
    // The real outcome rather than a stand-in: it carries the slot the
    // record was written under, which is what the patch below has to name.
    // 代用品ではなく本物の結果を渡す: これにはレコードが書き込まれたスロットが含まれており、
    // 下の更新処理はそのスロットを指定する必要があるからである。
    config.trackSessionRegistration(Promise.resolve(registration));

    const [before] = await listLiveSessions();

    config.startNewSession(sessionB);

    // Without the patch seam, `qwen sessions ps --json` would keep
    // advertising sessionA's transcript for this live session — the exact
    // stale-pointer bug the seam exists to prevent.
    //
    // 日本語
    // この更新の継ぎ目が無いと、`qwen sessions ps --json` はこの稼働中セッションについて sessionA の
    // 会話記録を表示し続けてしまう — まさにこの継ぎ目が防ぐために存在する、古いポインター（stale pointer）のバグである。
    const after = await waitFor(async () => {
      const [record] = await listLiveSessions();
      return record?.sessionId === sessionB ? record : null;
    });
    expect(after).not.toBeNull();
    expect(after!.pid).toBe(process.pid);
    expect(after!.cwd).toBe(tmpDir);
    // `name` is deliberately not patched on /clear: deriveSessionName
    // hashes the session id into the suffix, so re-deriving it would
    // rename the session a user just read out of `ps`.
    //
    // 日本語
    // `/clear` では `name` を意図的に更新しない: deriveSessionName はセッション ID のハッシュを
    // 接尾辞に使うので、再導出するとユーザーが `ps` で読んだばかりのセッション名が変わってしまう。
    expect(after!.name).toBe(before!.name);
  });

  it('patches the registry even when the sidecar write failed at startup', async () => {
    // The two failure domains are independent: the sidecar lives in the
    // project's chats/ dir, the registry in the global dir. When the
    // sidecar write fails but registration succeeds, the patches must
    // keep going — otherwise `ps` shows stale values until exit.
    //
    // 日本語
    // 2 つの失敗領域は独立している: サイドカーはプロジェクトの chats/ ディレクトリに、レジストリは
    // グローバルなディレクトリにある。サイドカーの書き込みが失敗しても登録が成功した場合は、
    // 更新を続けなければならない — さもないと `ps` は終了するまで古い値を表示し続ける。
    const sessionA = 'aaaaaaaa-1111-2222-3333-aaaaaaaaaaaa';
    const sessionB = 'bbbbbbbb-1111-2222-3333-bbbbbbbbbbbb';
    const config = makeConfig(sessionA);
    // No markRuntimeStatusEnabled(): models the failed sidecar write.
    // markRuntimeStatusEnabled() を呼ばない: サイドカーの書き込みに失敗した状況を模している。
    const registration = await registerSession({
      sessionId: sessionA,
      cwd: tmpDir,
      qwenVersion: '0.0.0-test',
    });
    expect(registration.registered).toBe(true);
    // The real outcome rather than a stand-in: it carries the slot the
    // record was written under, which is what the patch below has to name.
    // 代用品ではなく本物の結果を渡す: レコードが書き込まれたスロットを含み、下の更新処理がそれを指定する必要がある。
    config.trackSessionRegistration(Promise.resolve(registration));

    config.startNewSession(sessionB);

    const after = await waitFor(async () => {
      const [record] = await listLiveSessions();
      return record?.sessionId === sessionB ? record : null;
    });
    expect(after).not.toBeNull();
  });
});

// 【補足】サイドカーのパスが <プロジェクトディレクトリ>/chats/<sessionId>.runtime.json になることを確認する（会話記録と同じ場所に置く設計）。
describe('Storage.getRuntimeStatusPath', () => {
  it('co-locates the sidecar under <projectDir>/chats/', () => {
    const storage = new Storage(tmpDir);
    const p = storage.getRuntimeStatusPath('abc-123');
    expect(p.endsWith(path.join('chats', 'abc-123.runtime.json'))).toBe(true);
    expect(p.startsWith(storage.getProjectDir())).toBe(true);
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 並行起動の一方が失敗すると、実在しないメンバーが config.json に残る問題 #10208 と、失敗した起動を補正する書き込みの要否をコミット状況から判定する変更 #10297 の回帰テストです。
 * @fileoverview Regression tests for #10208 — failed concurrent spawn
 * can persist a ghost member in config.json — and for the #10297
 * commit-aware failed-spawn compensating-write gate.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { TeamFile } from './types.js';
import { formatAgentId, readTeamFile } from './teamHelpers.js';
import * as teamHelpers from './teamHelpers.js';
import { TeamCoordinationHarness } from './test-utils/coordination-harness.js';
import type { FakeBackend } from './test-utils/fake-backend.js';
import { Storage } from '../../config/storage.js';

vi.mock('../../config/storage.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../config/storage.js')>();
  let mockGlobalDir = '';
  return {
    ...original,
    Storage: {
      ...original.Storage,
      getGlobalQwenDir: () => mockGlobalDir,
      __setMockGlobalDir: (dir: string) => {
        mockGlobalDir = dir;
      },
    },
  };
});

function setMockDir(dir: string): void {
  (
    Storage as unknown as {
      __setMockGlobalDir: (d: string) => void;
    }
  ).__setMockGlobalDir(dir);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Gates teammate spawns behind per-agent promises while each agent still
 * registers synchronously in the backend map. This is the suite's most
 * delicate contract: `FakeBackend.spawnAgent` creates the FakeAgent before
 * its first await, which keeps these races deterministic. Calling the
 * original fire-and-forget keeps that registration (`getAgentFromBackend`
 * finds the handle while the spawn is gated); returning the gate lets each
 * test choose when the gated `spawnTeammate` continues past its await.
 * Ungated agents throw, or with `passthroughUnknown` spawn normally.
 *
 * 日本語
 * バックエンドのマップへのエージェント登録は同期的に行い、チームメイトの起動完了はエージェントごとの Promise で待機させます。このスイートで競合の順序を再現できるのは、`FakeBackend.spawnAgent` が最初の await より前に FakeAgent を作るためです。元の関数を完了を待たずに呼ぶことで、この登録は行われ、起動待ちの間も `getAgentFromBackend` でハンドルを取得できます。待機を制御する Promise を返し、`spawnTeammate` が await の先へ進む時点は各テストで決めます。制御対象外のエージェントは例外とし、`passthroughUnknown` を指定した場合は通常どおり起動します。
 */
function gateSpawns(
  backend: FakeBackend,
  gates: Map<string, Promise<void>>,
  options?: { passthroughUnknown?: boolean },
): void {
  const originalSpawnAgent = backend.spawnAgent.bind(backend);
  backend.spawnAgent = (config) => {
    const gate = gates.get(config.agentId);
    if (gate) {
      void originalSpawnAgent(config);
      return gate;
    }
    if (options?.passthroughUnknown) {
      return originalSpawnAgent(config);
    }
    throw new Error(`Unexpected agent: ${config.agentId}`);
  };
}

const spawn = (h: TeamCoordinationHarness, name: string) =>
  h.teamManager.spawnTeammate({ name, cwd: h.tmpDir });

/** Lets gated spawnAgent calls start (agents created in the backend map). （待機を設定した spawnAgent 呼び出しを開始させます。これでエージェントがバックエンドのマップに作られます。） */
const letSpawnsStart = () => new Promise((r) => setTimeout(r, 50));

const enospc = () => new Error('ENOSPC: no space left on device');

/** Gates alpha's and beta's spawns (see gateSpawns) behind fresh deferreds. （alpha と beta の起動を、それぞれ新しい遅延完了用の Promise で待機させます（gateSpawns 参照）。） */
function gateAlphaBeta(
  h: TeamCoordinationHarness,
  options?: { passthroughUnknown?: boolean },
) {
  const deferredA = createDeferred<void>();
  const deferredB = createDeferred<void>();
  gateSpawns(
    h.backend,
    new Map([
      [formatAgentId('alpha', h.teamName), deferredA.promise],
      [formatAgentId('beta', h.teamName), deferredB.promise],
    ]),
    options,
  );
  return { deferredA, deferredB };
}

/**
 * Spies on writeTeamFile and holds the first roster write until `release()`.
 * The held write then persists a `snapshot` taken when it started, persists
 * the `live` roster it was handed (serialized only after the await, like the
 * real writer after `await fs.mkdir`), or `reject`s with ENOSPC. Later
 * writes go straight through.
 *
 * 日本語
 * writeTeamFile を監視し、最初のメンバー一覧の書き込みを `release()` まで待機させます。解放後は、開始時の `snapshot` を保存するか、受け取った `live` の一覧を保存するか、ENOSPC で `reject` します。`live` の場合は、本番の書き込み処理が `await fs.mkdir` の後に行うのと同じく、待機後にシリアライズします。2 回目以降の書き込みはそのまま通します。
 */
function holdFirstWrite(mode: 'snapshot' | 'live' | 'reject') {
  const realWriteTeamFile = teamHelpers.writeTeamFile;
  let writeCalls = 0;
  let release!: () => void;
  const firstWriteGate = new Promise<void>((r) => {
    release = r;
  });
  vi.spyOn(teamHelpers, 'writeTeamFile').mockImplementation(
    async (name, tf) => {
      writeCalls++;
      if (writeCalls === 1) {
        const held: TeamFile =
          mode === 'snapshot' ? JSON.parse(JSON.stringify(tf)) : tf;
        await firstWriteGate;
        if (mode === 'reject') throw enospc();
        return realWriteTeamFile(name, held);
      }
      return realWriteTeamFile(name, tf);
    },
  );
  return { writeCalls: () => writeCalls, release };
}

/** Reads config.json, asserting it exists; returns it and its member names. （config.json が存在することを確認して読み取り、内容とメンバー名の一覧を返します。） */
async function readPersisted(h: TeamCoordinationHarness) {
  const persisted = await readTeamFile(h.teamName);
  expect(persisted).toBeDefined();
  return {
    persisted: persisted!,
    names: persisted!.members.map((m) => m.name),
  };
}

const inMemoryNames = (h: TeamCoordinationHarness) =>
  (h.teamManager as unknown as { teamFile: TeamFile }).teamFile.members.map(
    (m) => m.name,
  );

let harness: TeamCoordinationHarness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  vi.restoreAllMocks();
});

async function createHarness(): Promise<TeamCoordinationHarness> {
  const h = await TeamCoordinationHarness.create();
  setMockDir(h.tmpDir);
  harness = h;
  return h;
}

describe('TeamManager ghost member regression (#10208)', () => {
  it('does not persist a failed concurrent spawn in config.json', async () => {
    const h = await createHarness();

    // Controlled spawn: gate each agent's promise while the agent
    // still registers synchronously in the backend map (gateSpawns).
    //
    // 日本語
    // 起動の進行を制御します。バックエンドのマップにエージェントが同期的に登録される動作は保ちながら、
    // 各エージェントの Promise の完了を待機させます（gateSpawns）。
    const { deferredA, deferredB } = gateAlphaBeta(h);

    // Start two concurrent spawns.
    //
    // 日本語
    // 2 件の起動を並行して開始します。
    const spawnA = spawn(h, 'alpha');
    const spawnB = spawn(h, 'beta');
    await letSpawnsStart();

    // A succeeds → continues to writeTeamFile (serializes both A and B).
    //
    // 日本語
    // A の起動が成功して writeTeamFile に進み、A と B の両方がシリアライズされます。
    deferredA.resolve();
    await spawnA;

    // B fails → rollback removes B from memory; the compensating write
    // re-persists the roster without B.
    //
    // 日本語
    // B の起動が失敗すると、ロールバックがメモリ上の B を取り除き、
    // 補正の書き込みで B を除いたメンバー一覧を保存し直します。
    deferredB.reject(new Error('spawn failed'));
    await expect(spawnB).rejects.toThrow('spawn failed');

    const { names } = await readPersisted(h);
    expect(names).toContain('alpha');
    // Bug: B should NOT be in the persisted file after failed spawn.
    //
    // 日本語
    // 不具合の確認です。起動に失敗した B が保存済みファイルに残ってはいけません。
    expect(names).not.toContain('beta');
  });

  it('preserves both members when concurrent spawns both succeed', async () => {
    const h = await createHarness();

    // Both spawns succeed concurrently.
    //
    // 日本語
    // 並行して開始した 2 件の起動がどちらも成功します。
    await Promise.all([spawn(h, 'alpha'), spawn(h, 'beta')]);

    const { persisted, names } = await readPersisted(h);
    expect(names).toContain('alpha');
    expect(names).toContain('beta');
    expect(persisted.members).toHaveLength(2);
  });

  it('keeps the roster ghost-free when a slow success write lands last (write serialization)', async () => {
    const h = await createHarness();
    const { deferredA, deferredB } = gateAlphaBeta(h);

    // Hold A's roster write after it snapshots the roster. The real write
    // serializes synchronously when it starts, so the snapshot is
    // [alpha, beta] while beta is still pending; the rename lands only
    // when the gate opens. Without serialized writes the compensating
    // write commits [alpha] first and this stale snapshot lands last,
    // re-persisting ghost beta (#10208 symptom).
    //
    // 日本語
    // A の書き込みがメンバー一覧のスナップショットを取った後で待機させます。本来の書き込みは
    // 開始時に同期的にシリアライズするので、beta が起動待ちの時点のスナップショットは
    // [alpha, beta] です。名前変更による確定は、この待機を解除した時点で行います。
    // 書き込みを直列化しないと、先に補正の書き込みが
    // [alpha] を保存し、後からこの古いスナップショットが確定して、
    // 実在しない beta が再び残ってしまいます（#10208 の症状）。
    const write = holdFirstWrite('snapshot');

    const spawnA = spawn(h, 'alpha');
    const spawnB = spawn(h, 'beta');
    await letSpawnsStart();

    // A succeeds and its roster write starts (held at the gate).
    //
    // 日本語
    // A の起動が成功し、メンバー一覧の書き込みが開始されます。書き込みはここで保留します。
    deferredA.resolve();
    await vi.waitFor(() => expect(write.writeCalls()).toBe(1));

    // B fails while A's stale write is still in flight; rollback removes
    // B from memory and queues the compensating write.
    //
    // 日本語
    // A の古い書き込みがまだ進行中に B が失敗します。ロールバックが
    // メモリ上の B を取り除き、補正の書き込みをキューに入れます。
    deferredB.reject(new Error('spawn failed'));

    // Release A's stale write; the compensating write must land after it
    // with the post-rollback state.
    //
    // 日本語
    // A の古い書き込みの待機を解除します。その後に補正の書き込みが確定し、
    // ロールバック後の状態が保存される必要があります。
    write.release();
    await spawnA;
    await expect(spawnB).rejects.toThrow('spawn failed');
    expect(write.writeCalls()).toBe(2);

    const { names } = await readPersisted(h);
    expect(names).toContain('alpha');
    expect(names).not.toContain('beta');
  });

  it('still rejects with the original spawn error when the compensating write fails', async () => {
    const h = await createHarness();

    // Gate alpha and beta; later agents (gamma) pass through to the
    // original backend spawn.
    //
    // 日本語
    // alpha と beta の起動だけを待機させます。その後に起動するエージェント（gamma）には、
    // 元のバックエンドの起動処理をそのまま使います。
    const { deferredA, deferredB } = gateAlphaBeta(h, {
      passthroughUnknown: true,
    });

    // Start both spawns so beta is already in the live roster when
    // alpha's success write runs — that write persists beta, which is
    // what makes beta's compensating write necessary (the gate must
    // let it through).
    //
    // 日本語
    // 両方の起動を開始し、alpha の成功時の書き込みが行われる時点で、
    // beta がすでにメモリ上の一覧に含まれるようにします。この書き込みは beta も保存するため、
    // beta の起動に失敗した際に補正の書き込みが必要になります。判定は
    // その書き込みを通す必要があります。
    const spawnA = spawn(h, 'alpha');
    const spawnB = spawn(h, 'beta');
    await letSpawnsStart();

    // A succeeds; its success write lands before we arm the spy.
    //
    // 日本語
    // A が成功し、その書き込みが確定してから、以後の書き込みをスパイで監視します。
    deferredA.resolve();
    await spawnA;

    // Witness for the leader notification (see below).
    //
    // 日本語
    // 後述するリーダーへの通知を確認するための記録です。
    const leaderSpy = vi.fn();
    h.teamManager.setLeaderMessageCallback(leaderSpy);

    // Make the next roster write (B's compensating write) fail.
    //
    // 日本語
    // 次のメンバー一覧の書き込み、つまり B の補正の書き込みを失敗させます。
    const writeSpy = vi
      .spyOn(teamHelpers, 'writeTeamFile')
      .mockRejectedValueOnce(enospc());

    deferredB.reject(new Error('spawn failed'));

    // The compensating write failure must not mask the spawn error...
    //
    // 日本語
    // 補正の書き込みが失敗しても元の起動エラーを隠してはいけません。
    await expect(spawnB).rejects.toThrow('spawn failed');
    expect(writeSpy).toHaveBeenCalledTimes(1);

    // ...and beta must be rolled back from the in-memory roster.
    //
    // 日本語
    // また、beta はメモリ上のメンバー一覧から取り除かれている必要があります。
    expect(inMemoryNames(h)).toContain('alpha');
    expect(inMemoryNames(h)).not.toContain('beta');

    // The failure must also be surfaced to the leader — a debug-only
    // trail is invisible in production.
    //
    // 日本語
    // 本番ではデバッグログだけに記録しても見えないため、
    // この失敗をリーダーにも通知する必要があります。
    const notice = leaderSpy.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes('Compensating team-file write'),
    );
    expect(notice).toBeDefined();
    expect(notice![0]).toContain('<team_error>');
    expect(notice![0]).toContain(formatAgentId('beta', h.teamName));

    // A rejected write must not poison the write queue: a subsequent
    // normal spawn has to land its roster write on disk.
    //
    // 日本語
    // 1 件の書き込みが拒否されても書き込みキューは使い続けられる必要があります。その後に
    // 通常の起動が成功したら、そのメンバー一覧がディスクに保存されることを確認します。
    await spawn(h, 'gamma');

    const { names } = await readPersisted(h);
    expect(names).toContain('alpha');
    expect(names).toContain('gamma');
    expect(names).not.toContain('beta');
  });

  it('does not persist in-flight siblings when the failed spawn is the first write (compensating-write gate)', async () => {
    const h = await createHarness();
    const { deferredA, deferredB } = gateAlphaBeta(h);

    // Watch roster writes: when no earlier write could have persisted
    // the failed member, the compensating write must not run at all.
    //
    // 日本語
    // メンバー一覧の書き込みを監視します。失敗したメンバーを保存し得る先行書き込みが
    // なければ、補正の書き込みは一切行いません。
    const writeSpy = vi.spyOn(teamHelpers, 'writeTeamFile');

    // Start two concurrent spawns; both members are pushed to the live
    // roster while both spawnAgent calls are still gated.
    //
    // 日本語
    // 2 件の並行起動を開始します。どちらの spawnAgent もまだ待機中ですが、両方のメンバーが
    // メモリ上の一覧に追加されています。
    const spawnA = spawn(h, 'alpha');
    const spawnB = spawn(h, 'beta');
    await letSpawnsStart();

    // Alpha fails BEFORE any roster write has started. The compensating
    // write must be skipped: it would serialize the live roster and
    // persist beta, whose spawn is still pending — a ghost member if
    // the process exits before beta resolves (#10208 symptom).
    //
    // 日本語
    // alpha は、メンバー一覧を初めて書き込み始めるよりも前に失敗します。この場合は
    // 補正の書き込みを省きます。実行するとメモリ上の一覧をシリアライズし、
    // 起動待ちの beta まで保存します。beta の起動が決着する前にプロセスが終了すると、
    // 実在しないメンバーが残ってしまいます（#10208 の症状）。
    deferredA.reject(new Error('spawn failed'));
    await expect(spawnA).rejects.toThrow('spawn failed');
    expect(writeSpy).not.toHaveBeenCalled();

    const { persisted, names } = await readPersisted(h);
    expect(names).not.toContain('alpha');
    expect(names).not.toContain('beta');
    expect(persisted.members).toHaveLength(0);

    // The gate must not break the normal path: beta then succeeds and
    // its own success write persists the roster.
    //
    // 日本語
    // この判定は正常経路に影響してはいけません。次に beta が成功すると、
    // beta 自身の成功時の書き込みでメンバー一覧が保存されます。
    deferredB.resolve();
    await spawnB;
    expect((await readPersisted(h)).names).toEqual(['beta']);
  });

  it('excludes members pushed during the fs-await window of a held write (snapshot at counted point)', async () => {
    const h = await createHarness();
    const { deferredA, deferredB } = gateAlphaBeta(h);

    // Mirror the real `writeTeamFile` order (await fs.mkdir, then
    // stringify). If the queued task handed the writer the live roster
    // instead of a snapshot taken synchronously at the counted start, the
    // member pushed during the held await would be persisted by a write
    // the gate counts as pre-push, and its compensating write would be
    // skipped — re-persisting the ghost #10208 removes.
    //
    // 日本語
    // 本来の `writeTeamFile` と同じ順序、つまり await fs.mkdir の後に
    // 文字列化する動作を再現します。キュー内の処理が、開始回数を数える時点で同期的に取得した
    // スナップショットではなくメモリ上の一覧をそのまま渡すと、await 中に追加したメンバーが
    // 実際のファイルにも保存されます。一方、判定ではその書き込みを追加前のものと数え、
    // 補正の書き込みを省いてしまうため、
    // #10208 で取り除いたはずのメンバーが再び残ります。
    const write = holdFirstWrite('live');

    const spawnA = spawn(h, 'alpha');
    await letSpawnsStart();

    // Alpha succeeds; its roster write starts (counter 0->1) and hangs
    // in the mocked fs await. Only now is beta pushed, capturing
    // writesStartedAtPush = 1.
    //
    // 日本語
    // alpha が成功し、書き込み開始でカウンターが 0 から 1 に進み、モックしたファイル操作の await で待機します。
    // その後で初めて beta を追加し、その時点の値を
    // writesStartedAtPush = 1 として記録します。
    deferredA.resolve();
    await vi.waitFor(() => expect(write.writeCalls()).toBe(1));

    const spawnB = spawn(h, 'beta');
    await letSpawnsStart();

    // Release alpha's write: serialization happens now. Beta's spawn
    // then fails; the gate sees no write started after beta's push and
    // skips the compensating write — correct only if alpha's write did
    // not serialize beta.
    //
    // 日本語
    // alpha の書き込みを解放し、この時点でシリアライズします。その後 beta の起動が
    // 失敗します。判定では beta の追加後に始まった書き込みはないため、
    // 補正の書き込みを省きます。この判断が正しいのは、alpha の書き込みが
    // beta をシリアライズしていない場合だけです。
    write.release();
    await spawnA;

    deferredB.reject(new Error('spawn failed'));
    await expect(spawnB).rejects.toThrow('spawn failed');
    expect(write.writeCalls()).toBe(1);

    const { names } = await readPersisted(h);
    expect(names).toContain('alpha');
    expect(names).not.toContain('beta');

    expect(inMemoryNames(h)).toEqual(['alpha']);
  });

  it('still rejects with the original spawn error when the compensating-write failure notice throws', async () => {
    const h = await createHarness();
    const { deferredA, deferredB } = gateAlphaBeta(h, {
      passthroughUnknown: true,
    });

    // Start both spawns so beta is already in the live roster when
    // alpha's success write lands — that write is what gates beta's
    // compensating write in.
    //
    // 日本語
    // 両方の起動を開始し、alpha の成功時の書き込みが行われる時点で、
    // alpha の成功時の書き込みが確定します。この書き込みがあるため、
    // beta を取り除く補正の書き込みが許可されます。
    const spawnA = spawn(h, 'alpha');
    const spawnB = spawn(h, 'beta');
    await letSpawnsStart();

    // A succeeds; its success write lands before we arm the spy.
    //
    // 日本語
    // A が成功し、その書き込みが確定してから、以後の書き込みをスパイで監視します。
    deferredA.resolve();
    await spawnA;

    // The leader notification for a failed compensating write sits in an
    // inner try/catch: if the callback throws, the original spawn error
    // must stay the rejection reason instead of being masked.
    //
    // 日本語
    // 補正の書き込みが失敗したことをリーダーに知らせる処理には、内側の try/catch を置きます。
    // 通知コールバックが例外を送出しても、Promise の拒否理由には元の起動エラーを残し、
    // 通知の例外で隠してはいけません。
    const leaderSpy = vi.fn().mockImplementation(() => {
      throw new Error('cb boom');
    });
    h.teamManager.setLeaderMessageCallback(leaderSpy);

    // Make the next roster write (beta's compensating write) fail.
    //
    // 日本語
    // 次のメンバー一覧の書き込み、つまり beta の補正の書き込みを失敗させます。
    vi.spyOn(teamHelpers, 'writeTeamFile').mockRejectedValueOnce(enospc());

    deferredB.reject(new Error('spawn failed'));

    await expect(spawnB).rejects.toThrow('spawn failed');
    // The throwing notification was attempted exactly once.
    //
    // 日本語
    // 例外を送出する通知コールバックはちょうど 1 回呼ばれました。
    expect(leaderSpy).toHaveBeenCalledTimes(1);

    expect(inMemoryNames(h)).toContain('alpha');
    expect(inMemoryNames(h)).not.toContain('beta');
  });
});

describe('TeamManager commit-aware compensating-write gate (#10297)', () => {
  it('skips the compensating write when the only write in the window rejected (solo)', async () => {
    const h = await createHarness();

    const leaderSpy = vi.fn();
    h.teamManager.setLeaderMessageCallback(leaderSpy);

    // Disk full: the member's own roster write rejects, and a
    // compensating write attempted while the disk is still full would
    // reject too.
    //
    // 日本語
    // ディスクが満杯の場合、そのメンバー自身の一覧書き込みは拒否され、
    // 空きがないまま補正の書き込みを試しても
    // やはり拒否されます。
    const writeSpy = vi
      .spyOn(teamHelpers, 'writeTeamFile')
      .mockRejectedValueOnce(enospc())
      .mockRejectedValueOnce(enospc());

    await expect(spawn(h, 'alpha')).rejects.toThrow('ENOSPC');

    // The only write that ran in the member's window rejected and
    // persisted nothing, so there is nothing to compensate: exactly one
    // write attempt...
    //
    // 日本語
    // そのメンバーが一覧にいた間に行われた唯一の書き込みは拒否され、
    // 何も保存しなかったので、補正の対象がありません。書き込みの試行は
    // ちょうど 1 回です。
    expect(writeSpy).toHaveBeenCalledTimes(1);
    // ...and no ghost-member notice reaches the leader on top of the
    // spawn error that already carries the real cause (disk full).
    //
    // 日本語
    // また、本当の原因（ディスクが満杯）が分かる起動エラーに加えて、
    // 実在しないメンバーが残ったという通知をリーダーに送ることもありません。
    expect(leaderSpy).not.toHaveBeenCalled();

    // The member is rolled back in memory and nothing reached the disk.
    //
    // 日本語
    // メモリ上ではメンバーの追加を取り消し、ディスクには何も保存されません。
    expect(inMemoryNames(h)).toHaveLength(0);
    const { persisted } = await readPersisted(h);
    expect(persisted.members).toHaveLength(0);
  });

  it('still repairs a member persisted by a committed window write (five-step interleaving)', async () => {
    // The issue's counterexample to decrement-on-reject:
    // 1. alpha's write starts (snapshot taken) and hangs in an fs await;
    // 2. beta is pushed while it is in flight;
    // 3. alpha's write rejects — a decrement would drop the counter
    //    back to beta's push watermark;
    // 4. gamma's write starts, reusing that counter value, and commits
    //    a snapshot that still contains beta;
    // 5. beta's spawn fails — the gate must still fire the repair,
    //    or gamma's committed write leaves ghost beta on disk (#10208).
    //
    // 日本語
    // 書き込みが拒否されたときにカウンターを減らす方式への、Issue で挙がった反例です。
    // 1. alpha の書き込みが開始してスナップショットを取り、ファイル操作の await で待機します。
    // 2. この書き込みの途中で beta を一覧に追加します。
    // 3. alpha の書き込みが拒否されます。カウンターを減らすと、値は
    // beta を追加したときに記録した基準値まで戻ります。
    // 4. gamma の書き込みはその値を再利用して始まり、まだ beta を含む
    // スナップショットをディスクに確定します。
    // 5. beta の起動が失敗します。この場合も判定が補正の書き込みを行わなければ、
    // gamma が保存した、実在しない beta がディスクに残ります（#10208）。
    const h = await createHarness();
    const { deferredA, deferredB } = gateAlphaBeta(h, {
      passthroughUnknown: true,
    });
    const write = holdFirstWrite('reject');

    const spawnA = spawn(h, 'alpha');
    await letSpawnsStart();

    // Alpha succeeds; its write starts and hangs, then beta is pushed
    // while it is in flight.
    //
    // 日本語
    // alpha が成功して書き込みが始まり、待機している間に
    // beta を一覧に追加します。
    deferredA.resolve();
    await vi.waitFor(() => expect(write.writeCalls()).toBe(1));

    const spawnB = spawn(h, 'beta');
    await letSpawnsStart();

    // Alpha's write rejects; alpha rolls back. Nothing has committed.
    //
    // 日本語
    // alpha の書き込みが拒否され、alpha の追加を取り消します。確定した書き込みはまだありません。
    write.release();
    await expect(spawnA).rejects.toThrow('ENOSPC');

    // Gamma succeeds; its write snapshots the live roster — beta is
    // still in it — and commits beta to disk.
    //
    // 日本語
    // gamma の起動が成功します。その書き込みが、まだ beta を含むメモリ上の一覧の
    // スナップショットを取り、beta をディスクに保存します。
    await spawn(h, 'gamma');

    // Beta's spawn fails. A write inside beta's window committed a
    // snapshot containing beta, so the compensating write must run.
    //
    // 日本語
    // beta の起動が失敗します。beta が一覧にいた期間中の書き込みが beta を含む
    // スナップショットを確定したため、補正の書き込みを行う必要があります。
    deferredB.reject(new Error('spawn failed'));
    await expect(spawnB).rejects.toThrow('spawn failed');

    const { names } = await readPersisted(h);
    expect(names).toContain('gamma');
    expect(names).not.toContain('alpha');
    expect(names).not.toContain('beta');
  });
});

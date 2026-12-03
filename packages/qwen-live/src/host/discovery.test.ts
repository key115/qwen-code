/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - ./discovery.ts（Live デーモンのディスカバリーファイル <baseDir>/live/daemon.json の読み書き）の単体テスト。
// - モックは使わず、OS の一時ディレクトリ（os.tmpdir()）に本物のファイルを作って検証する。
//   権限ビット・シンボリックリンク・ロックディレクトリなど、実ファイルシステムでしか確かめられない
//   安全性チェックが主な対象のため。
// - 検証の柱は次の 3 つ:
//   1. 書き込みの安全性（0600/0700 権限、アトミック置換で .tmp が残らない、シンボリックリンク拒否）
//   2. 所有者の排他（pid + instanceNonce が一致しないと削除できない、同時起動は 1 つだけ成功）
//   3. 古い所有者の扱い（死んだプロセスのレコードも勝手に上書きせず、handoff 経由でのみ回収する）
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getLiveDiscoveryPath,
  handoffLiveDiscoveryOwner,
  LiveDiscoveryOwnerActiveError,
  LiveDiscoveryStateError,
  removeLiveDiscoveryFile,
  writeLiveDiscoveryFile,
  type LiveDiscoveryRecord,
} from './discovery.js';
import { LIVE_HOST_PROTOCOL_VERSION } from './types.js';

// 【補足】テストで作った一時ディレクトリの一覧。afterEach でまとめて削除する。
const temporaryDirectories: string[] = [];

// 【補足】テストごとに独立したランタイムベースディレクトリ（本番の ~/.qwen 相当）を作る。
// fs.mkdtemp は接頭辞の後ろにランダム文字列を付けた新しいディレクトリを作る。
async function temporaryRuntime(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-live-'));
  temporaryDirectories.push(directory);
  return directory;
}

// 【補足】テスト用のディスカバリーレコードを作るヘルパー。
// pid の既定値は自分自身（＝必ず生きているプロセス）。999_999 のような大きな値を渡すと
// 「存在しない＝死んだ」所有者を表せる（数値リテラルの _ は桁区切りで、Java の 999_999 と同じ）。
// instanceNonce は NONCE_PATTERN（16 文字以上の英数字・_・-）を満たす必要がある。
function record(instanceNonce: string, pid = process.pid): LiveDiscoveryRecord {
  return {
    url: 'http://127.0.0.1:3210',
    token: 'not-a-real-token',
    protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    pid,
    instanceNonce,
  };
}

// 【補足】splice(0) は配列を空にしつつ中身を取り出す。これで次のテストに一覧が持ち越されない。
afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe('Live discovery file', () => {
  // 【補足】基本の書き込み: 戻り値のパスが getLiveDiscoveryPath と一致し、内容が JSON で往復でき、
  // 権限が 0600（所有者のみ読み書き）で、アトミック書き込み用の一時ファイル（*.tmp）が残らないこと。
  // ファイルには Bearer トークンが入るため、他ユーザーに読まれない権限であることが重要。
  it('publishes an atomic mode-0600 record below the runtime directory', async () => {
    const runtime = await temporaryRuntime();
    const expected = record('daemon_instance_nonce_0001');

    const writtenPath = await writeLiveDiscoveryFile(runtime, expected);

    expect(writtenPath).toBe(getLiveDiscoveryPath(runtime));
    expect(JSON.parse(await fs.readFile(writtenPath, 'utf8'))).toEqual(
      expected,
    );
    // Windows has no POSIX permission bits; the read side already skips
    // the mode check there (see discovery.ts).
    // Windows には POSIX の権限ビットが無い。読み込み側もそこでは権限チェックを省いている（discovery.ts 参照）。
    if (process.platform !== 'win32') {
      expect((await fs.stat(writtenPath)).mode & 0o777).toBe(0o600);
    }
    expect(
      (await fs.readdir(path.dirname(writtenPath))).filter((name) =>
        name.endsWith('.tmp'),
      ),
    ).toEqual([]);
  });

  // 【補足】任意項目 configPath（スタンドアロン版の設定ファイルの場所）が欠けずに書き込まれること。
  // パスに空白を含めて、エスケープ等で壊れないことも確かめている。
  it('preserves the optional standalone configuration path', async () => {
    const runtime = await temporaryRuntime();
    const expected = {
      ...record('daemon_instance_nonce_config_01'),
      configPath: path.join(runtime, 'custom data', 'config.json'),
    };

    const writtenPath = await writeLiveDiscoveryFile(runtime, expected);

    expect(JSON.parse(await fs.readFile(writtenPath, 'utf8'))).toEqual(
      expected,
    );
  });

  // 【補足】ランタイムディレクトリが深い階層ごと存在しなくても作成でき、
  // live ディレクトリが 0700（所有者のみアクセス可）で作られること。
  it('safely creates a missing nested runtime directory tree', async () => {
    const parent = await temporaryRuntime();
    const runtime = path.join(parent, 'nested', 'runtime', 'base');
    const expected = record('daemon_instance_nonce_nested_01');

    await expect(writeLiveDiscoveryFile(runtime, expected)).resolves.toBe(
      getLiveDiscoveryPath(runtime),
    );
    await expect(
      fs.readFile(getLiveDiscoveryPath(runtime), 'utf8'),
    ).resolves.toContain(expected.instanceNonce);
    if (process.platform !== 'win32') {
      expect(
        (await fs.stat(path.dirname(getLiveDiscoveryPath(runtime)))).mode &
          0o777,
      ).toBe(0o700);
    }
  });

  // 【補足】ランタイムベースがシンボリックリンクだったら拒否し、リンク先に何も書かないこと。
  // 攻撃者がリンクを仕込んで別の場所にトークン入りファイルを書かせるのを防ぐ。
  // Windows ではシンボリックリンク作成に特権が要るためスキップする。
  it('rejects a symlinked runtime base without publishing through it', async () => {
    if (process.platform === 'win32') return;
    const parent = await temporaryRuntime();
    const target = path.join(parent, 'target');
    const runtimeBaseDir = path.join(parent, 'runtime-link');
    await fs.mkdir(target, { mode: 0o700 });
    await fs.symlink(target, runtimeBaseDir);

    await expect(
      writeLiveDiscoveryFile(
        runtimeBaseDir,
        record('daemon_instance_nonce_symlink_01'),
      ),
    ).rejects.toBeInstanceOf(LiveDiscoveryStateError);
    await expect(fs.readdir(target)).resolves.toEqual([]);
  });

  // 【補足】proper-lockfile のロック（.daemon.lock）は本来ディレクトリ。そこに通常ファイルが置かれている
  // 不正な状態では、ロックを勝手に消して作り直さず LiveDiscoveryStateError で止まること。
  // 既存ファイルが残っていること、ディスカバリーファイルが作られていないこと（ENOENT）も確認する。
  it('rejects an unsafe discovery lock shape without replacing it', async () => {
    const runtime = await temporaryRuntime();
    const discoveryDirectory = path.dirname(getLiveDiscoveryPath(runtime));
    const lockPath = path.join(discoveryDirectory, '.daemon.lock');
    await fs.mkdir(discoveryDirectory, { mode: 0o700 });
    await fs.writeFile(lockPath, 'unsafe', { mode: 0o600 });

    await expect(
      writeLiveDiscoveryFile(
        runtime,
        record('daemon_instance_nonce_unsafe_lock_01'),
      ),
    ).rejects.toBeInstanceOf(LiveDiscoveryStateError);

    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe('unsafe');
    await expect(fs.stat(getLiveDiscoveryPath(runtime))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】削除は「pid と instanceNonce の両方が一致する所有者」だけに許される。
  // nonce 違い・pid 違いのどちらでも拒否されてファイルが残り、両方一致したときだけ削除されて true が返る。
  // これにより、終了処理中の古いデーモンが、新しいデーモンの公開したファイルを消してしまう事故を防ぐ。
  it('only removes a record owned by the matching daemon pid and nonce', async () => {
    const runtime = await temporaryRuntime();
    const current = record('daemon_instance_nonce_0002');
    await writeLiveDiscoveryFile(runtime, current);

    await expect(
      removeLiveDiscoveryFile(runtime, {
        pid: current.pid,
        instanceNonce: 'daemon_instance_nonce_old0',
      }),
    ).rejects.toBeInstanceOf(LiveDiscoveryStateError);
    await expect(
      removeLiveDiscoveryFile(runtime, {
        pid: current.pid + 1,
        instanceNonce: current.instanceNonce,
      }),
    ).rejects.toBeInstanceOf(LiveDiscoveryStateError);
    await expect(
      fs.readFile(getLiveDiscoveryPath(runtime), 'utf8'),
    ).resolves.toContain(current.instanceNonce);

    expect(await removeLiveDiscoveryFile(runtime, current)).toBe(true);
    await expect(fs.stat(getLiveDiscoveryPath(runtime))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】2 つのデーモンが同時に書き込もうとした場合の排他。Promise.allSettled で両方を並行実行し、
  // ちょうど 1 つが成功、もう 1 つが LiveDiscoveryOwnerActiveError で失敗することを確認する。
  // どちらが勝つかは不定なので、公開された nonce がどちらかであることだけを検証している。
  // （allSettled は Promise.all と違い、失敗があっても全結果を {status, value|reason} で返す）
  it('allows only one concurrent healthy owner', async () => {
    const runtime = await temporaryRuntime();
    const first = record('daemon_instance_nonce_0003');
    const second = record('daemon_instance_nonce_0004');

    const results = await Promise.allSettled([
      writeLiveDiscoveryFile(runtime, first),
      writeLiveDiscoveryFile(runtime, second),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({
      status: 'rejected',
      reason: expect.any(LiveDiscoveryOwnerActiveError),
    });
    const published = JSON.parse(
      await fs.readFile(getLiveDiscoveryPath(runtime), 'utf8'),
    ) as LiveDiscoveryRecord;
    expect([first.instanceNonce, second.instanceNonce]).toContain(
      published.instanceNonce,
    );
  });

  // 【補足】既存の所有者のプロセスが死んでいても（isProcessAlive が false）、通常の write では上書きしない。
  // 古い所有者の回収は handoffLiveDiscoveryOwner の明示的な手順でのみ行う、という設計の確認。
  // isProcessAlive を差し替えるのは、実際のプロセス存在確認（process.kill(pid, 0)）に依存せず
  // 「死んでいる」状況を確実に作るため。渡された pid が既存所有者のものかもあわせて検証している。
  it('does not publish over a stale foreign owner without a handoff', async () => {
    const runtime = await temporaryRuntime();
    const previous = record('daemon_instance_nonce_0005', 999_999);
    const replacement = record('daemon_instance_nonce_0006');
    await writeLiveDiscoveryFile(runtime, previous);

    await expect(
      writeLiveDiscoveryFile(runtime, replacement, {
        isProcessAlive: (pid) => {
          expect(pid).toBe(previous.pid);
          return false;
        },
      }),
    ).rejects.toBeInstanceOf(LiveDiscoveryStateError);
    expect(
      JSON.parse(await fs.readFile(getLiveDiscoveryPath(runtime), 'utf8')),
    ).toEqual(previous);
  });

  // 【補足】旧プロトコル（protocolVersion: 2）のデーモンが書いたレコードも、同様に write では上書きしない。
  // writeLiveDiscoveryFile は現行バージョンしか書けないため、旧形式のファイルは fs.writeFile で直接用意している。
  // 拒否後も内容と 0600 権限がそのまま残ることを確認する。
  it('does not publish over a stale legacy-protocol owner without a handoff', async () => {
    const runtime = await temporaryRuntime();
    const discoveryPath = getLiveDiscoveryPath(runtime);
    const previous = {
      ...record('daemon_instance_nonce_legacy_01', 999_998),
      protocolVersion: 2,
    };
    const replacement = record('daemon_instance_nonce_current_01');
    await fs.mkdir(path.dirname(discoveryPath), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(discoveryPath, `${JSON.stringify(previous)}\n`, {
      mode: 0o600,
    });

    await expect(
      writeLiveDiscoveryFile(runtime, replacement, {
        isProcessAlive: (pid) => {
          expect(pid).toBe(previous.pid);
          return false;
        },
      }),
    ).rejects.toBeInstanceOf(LiveDiscoveryStateError);
    expect(JSON.parse(await fs.readFile(discoveryPath, 'utf8'))).toEqual(
      previous,
    );
    if (process.platform !== 'win32') {
      expect((await fs.stat(discoveryPath)).mode & 0o777).toBe(0o600);
    }
  });

  // 【補足】it.each は同じテストを表の各行で繰り返す（JUnit の @ParameterizedTest 相当）。
  // 現行プロトコルと旧プロトコルの両方について、handoff なら死んだ所有者を回収できることを確認する。
  // 期待する流れ:
  //   1. 既存所有者が死んでいる → commitOwner コールバックが呼ばれる（committed = true）
  //   2. Host が切り替えに気付けるよう、猶予時間 handoffGraceMs（ここでは 37ms）で wait が 1 回呼ばれる
  //   3. 古いディスカバリーファイルは削除され、{ reclaimed: true } が返る
  // wait を vi.fn で即座に解決するモックにして、実際に待たずにテストを速く終わらせている。
  it.each([
    ['current', LIVE_HOST_PROTOCOL_VERSION, 999_996],
    ['legacy', 2, 999_995],
  ])(
    'reclaims a valid stale %s-protocol owner during handoff',
    async (_label, protocolVersion, pid) => {
      const runtime = await temporaryRuntime();
      const discoveryPath = getLiveDiscoveryPath(runtime);
      const previous = {
        ...record('daemon_instance_nonce_handoff_old', pid),
        protocolVersion,
      };
      const replacement = record('daemon_instance_nonce_handoff_new');
      await fs.mkdir(path.dirname(discoveryPath), {
        recursive: true,
        mode: 0o700,
      });
      await fs.writeFile(discoveryPath, `${JSON.stringify(previous)}\n`, {
        mode: 0o600,
      });
      let committed = false;
      const wait = vi.fn(async () => undefined);

      await expect(
        handoffLiveDiscoveryOwner(
          runtime,
          replacement,
          async () => {
            committed = true;
          },
          {
            wait,
            handoffGraceMs: 37,
            isProcessAlive: (ownerPid) => {
              expect(ownerPid).toBe(previous.pid);
              return false;
            },
          },
        ),
      ).resolves.toEqual({ reclaimed: true });
      expect(committed).toBe(true);
      expect(wait).toHaveBeenCalledOnce();
      expect(wait).toHaveBeenCalledWith(37);
      await expect(fs.stat(discoveryPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  // 【補足】旧プロトコルでも所有者のプロセスが生きているなら置き換えない（OwnerActiveError）。
  // 「バージョンが古い」ことは所有者を奪う理由にならない、という仕様の確認。
  it('does not replace a live owner only because its protocol is legacy', async () => {
    const runtime = await temporaryRuntime();
    const discoveryPath = getLiveDiscoveryPath(runtime);
    const previous = {
      ...record('daemon_instance_nonce_legacy_02', 999_997),
      protocolVersion: 2,
    };
    await fs.mkdir(path.dirname(discoveryPath), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(discoveryPath, `${JSON.stringify(previous)}\n`, {
      mode: 0o600,
    });

    await expect(
      writeLiveDiscoveryFile(
        runtime,
        record('daemon_instance_nonce_current_02'),
        {
          isProcessAlive: (pid) => {
            expect(pid).toBe(previous.pid);
            return true;
          },
        },
      ),
    ).rejects.toBeInstanceOf(LiveDiscoveryOwnerActiveError);
    expect(JSON.parse(await fs.readFile(discoveryPath, 'utf8'))).toEqual(
      previous,
    );
  });

  // 【補足】既存ファイルが壊れた JSON のときは、誰のものか判断できないので上書きせずエラーにする。
  // 原因調査のため、壊れたファイルの内容がそのまま残ることも確認する。
  it('does not overwrite an invalid existing record', async () => {
    const runtime = await temporaryRuntime();
    const discoveryPath = getLiveDiscoveryPath(runtime);
    await fs.mkdir(path.dirname(discoveryPath), { recursive: true });
    await fs.writeFile(discoveryPath, '{broken', { mode: 0o600 });

    await expect(
      writeLiveDiscoveryFile(runtime, record('daemon_instance_nonce_0007')),
    ).rejects.toThrow('Existing Live discovery record is invalid.');
    await expect(fs.readFile(discoveryPath, 'utf8')).resolves.toBe('{broken');
  });

  // 【補足】レコード検証: url がループバック以外（外部ホスト）なら拒否（トークンを外部に送らせない）、
  // nonce が短すぎる（NONCE_PATTERN に合わない）場合も拒否すること。
  it('rejects non-loopback URLs and malformed nonces', async () => {
    const runtime = await temporaryRuntime();
    await expect(
      writeLiveDiscoveryFile(runtime, {
        ...record('daemon_instance_nonce_0005'),
        url: 'https://example.com',
      }),
    ).rejects.toThrow(/loopback/);
    await expect(
      writeLiveDiscoveryFile(runtime, record('short')),
    ).rejects.toThrow(/invalid/);
  });

  // 【補足】127.0.0.1 だけでなく 127.0.0.0/8 の範囲（127.x.x.x）全体をループバックとして受け入れること。
  it('accepts concrete IPv4 loopback addresses in 127/8', async () => {
    const runtime = await temporaryRuntime();
    await expect(
      writeLiveDiscoveryFile(runtime, {
        ...record('daemon_instance_nonce_0006'),
        url: 'http://127.12.34.56:3210',
      }),
    ).resolves.toBe(getLiveDiscoveryPath(runtime));
  });
});

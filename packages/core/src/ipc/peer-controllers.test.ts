/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import {
  addPeerController,
  CONTROLLER_TOKEN_PREFIX,
  hashControllerToken,
  getPeerControllerRegistryPath,
  listPeerControllers,
  matchControllerToken,
  MAX_CONTROLLER_LABEL_CHARS,
  MAX_CONTROLLERS,
  mintControllerToken,
  PEER_CONTROLLER_SCHEMA_VERSION,
  PeerControllerError,
  type PeerControllerRecord,
  readPeerControllerRegistrySync,
  resetPeerControllerRegistryPathForTest,
  removePeerController,
  resolveControllerToken,
} from './peer-controllers.js';
import { mockCompromisedLock } from '../test-utils/mock-compromised-lock.js';

// 【補足】このファイルの役割: peer-controllers.ts（ユーザーが発行する「コントローラー権限（controller grant）」
// のトークンを管理する処理）の単体テスト。コントローラーとは音声フロントエンドや自動化 daemon など、
// セッション外からユーザー自身の指示を中継するプロセスで、トークンを提示すれば受信ゲートで審査なしに配送される。
// トークンの発行・失効は packages/cli/src/commands/sessions/controllers.ts（`qwen sessions controllers` 系）、
// 認証時の照合は packages/cli/src/peerMessaging/peer-messaging.ts の resolveControllerToken() 呼び出しで行われる。
// 検証の柱:
// - トークン生成（接頭辞 + 32 バイト乱数）とハッシュ化。ファイルには平文を残さず sha256 だけを保存する。
// - レジストリファイル（peer-controllers.json）の安全な書き込み: 0600/0700 の権限、テンポラリファイルを残さない、
//   シンボリックリンク経由の書き込み拒否、壊れた/未知バージョンのファイルを上書きしない。
// - 同時書き込みの制御: プロセス内 Mutex で直列化、proper-lockfile によるプロセス間ロック、stale ロックの待機、
//   楽観的並行性制御（書き込み直前にファイルが変わっていたら最大 3 回までやり直す）。
// - 同期版の読み取り（readPeerControllerRegistrySync）は失敗時に「権限なし」として安全側に倒す（fail closed）。
// 各テストは一時ディレクトリに専用のレジストリを作って実ファイルで検証する（fs はモックしない）。

const isWindows = process.platform === 'win32';

let tmpDir: string;
let registryPath: string;

// 【補足】テストごとに新しい一時ディレクトリを作り、既定パスのキャッシュもリセットする。
beforeEach(async () => {
  resetPeerControllerRegistryPathForTest();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-controllers-'));
  registryPath = path.join(tmpDir, 'peer-controllers.json');
});

afterEach(async () => {
  resetPeerControllerRegistryPathForTest();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// 【補足】以下はレジストリファイルを直接読み書きするヘルパーと、対象 API の短縮形。
// fileMode() は stat の mode から下位 9 ビット（rwx の権限部分）だけを取り出す。
async function writeRaw(contents: string): Promise<void> {
  await fs.writeFile(registryPath, contents, 'utf8');
}

async function readRaw(): Promise<{
  schemaVersion: number;
  controllers: PeerControllerRecord[];
}> {
  return JSON.parse(await fs.readFile(registryPath, 'utf8'));
}

const add = (label: string) => addPeerController(label, registryPath);
const list = () => listPeerControllers(registryPath);
const remove = (id: string) => removePeerController(id, registryPath);
const readFile = () => fs.readFile(registryPath, 'utf8');
const fileMode = async (p: string) => (await fs.stat(p)).mode & 0o777;
const registry = () => readPeerControllerRegistrySync(registryPath);
/** The grants the sync reader sees. （同期版の読み取りから見える権限一覧） */
const grants = () => registry().controllers;

/** A current-schema registry file holding `controllers` (plus `extra` keys). （現行スキーマで `controllers`（と `extra` のキー）を持つレジストリの JSON 文字列を作る） */
const registryJson = (controllers: unknown, extra: object = {}) =>
  JSON.stringify({
    schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION,
    controllers,
    ...extra,
  });

/**
 * Lands `rivalWrite` inside each of the next `count` mutation attempts,
 * after the attempt has read the registry but before it commits, as a
 * waiter that took over a stalled holder's lock would. The mutation
 * reads synchronously as soon as it holds the lock and then waits on
 * I/O, so a `setImmediate` queued at lock time runs in between.
 *
 * 日本語
 * 次の `count` 回の変更処理それぞれで、処理がレジストリを読んだ後・確定する前に `rivalWrite` を割り込ませる。
 * 停止した保持者のロックを奪った待機者が書き込むのと同じ状況を再現する。変更処理はロックを取るとすぐ同期的に
 * 読み込み、その後 I/O を待つので、ロック取得時に `setImmediate` で積んだ処理がちょうどその間に実行される。
 * 【補足】lockfile.lock を spy で包み、本物のロックを取った直後に「競合する書き込み」を予約している。
 * 書き込み直前のファイル再確認（楽観的並行性制御）が働くかを確かめるための仕掛け。
 */
function landWriteAfterReads(rivalWrite: () => void, count = 1) {
  const realLock = lockfile.lock.bind(lockfile);
  let left = count;
  return vi
    .spyOn(lockfile, 'lock')
    .mockImplementation(async (file, options) => {
      const release = await realLock(file, options);
      if (left-- > 0) setImmediate(rivalWrite);
      return release;
    });
}

/** Makes registryPath a symlink to `elsewhere.json`, which `fill` creates. （registryPath を、`fill` が作成する `elsewhere.json` へのシンボリックリンクにする） */
async function symlinkRegistry(
  fill: (real: string) => Promise<unknown> = (real) =>
    fs.writeFile(real, '{}', 'utf8'),
): Promise<string> {
  const real = path.join(tmpDir, 'elsewhere.json');
  await fill(real);
  await fs.symlink(real, registryPath);
  return real;
}

// 【補足】トークンは接頭辞 'qpc_' + 32 バイトの乱数（16 進 64 文字）。推測不能かつ重複しないことを確認する。
describe('mintControllerToken', () => {
  it('carries the prefix and 32 bytes of entropy', () => {
    const token = mintControllerToken();
    expect(token.startsWith(CONTROLLER_TOKEN_PREFIX)).toBe(true);
    expect(token.slice(CONTROLLER_TOKEN_PREFIX.length)).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it('never repeats', () => {
    const tokens = new Set(
      Array.from({ length: 64 }, () => mintControllerToken()),
    );
    expect(tokens.size).toBe(64);
  });
});

// 【補足】ハッシュは決定的（同じ入力なら同じ値）で、元のトークンを含まない sha256 の 16 進表現であること。
describe('hashControllerToken', () => {
  it('is stable and hides the token', () => {
    const token = mintControllerToken();
    expect(hashControllerToken(token)).toBe(hashControllerToken(token));
    expect(hashControllerToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashControllerToken(token)).not.toContain(token);
  });
});

describe('addPeerController', () => {
  it('returns the token once and stores only its hash', async () => {
    const { record, token } = await add('voice');

    expect(record.id).toMatch(/^c_[0-9a-f]{8}$/);
    expect(record.label).toBe('voice');
    expect(record.tokenHash).toBe(hashControllerToken(token));

    // The plaintext must not survive anywhere on disk: this is the whole
    // reason the file holds a hash rather than the credential.
    // 平文はディスク上のどこにも残ってはならない: ファイルが資格情報そのものではなくハッシュを保持する理由はまさにそれ。
    // 【補足】モデルがファイルを `cat` するよう誘導されても、使えるトークンが漏れないようにするため。
    const raw = await readFile();
    expect(raw).not.toContain(token);
    expect(raw).not.toContain(token.slice(CONTROLLER_TOKEN_PREFIX.length));
    expect(raw).toContain(record.tokenHash);
  });

  // 【補足】POSIX のパーミッション検証は Windows では意味がないので it.skipIf で飛ばす。
  // ディレクトリは 0700、ファイルは 0600（所有者のみ読み書き）で作られること。
  it.skipIf(isWindows)('creates a private registry directory', async () => {
    const nestedRegistry = path.join(tmpDir, 'qwen-home', 'controllers.json');
    await addPeerController('voice', nestedRegistry);
    expect(await fileMode(path.dirname(nestedRegistry))).toBe(0o700);
  });

  it.skipIf(isWindows)('writes the file 0600', async () => {
    await add('voice');
    expect(await fileMode(registryPath)).toBe(0o600);
  });

  it.skipIf(isWindows)('heals an over-permissive file', async () => {
    // A copy restored from a backup at 0644 is a credential file the
    // world can read; the next write must fix it rather than preserve it.
    // バックアップから 0644 で復元されたコピーは誰でも読める資格情報ファイルである。次の書き込みはそれを保つのではなく修正しなければならない。
    await add('voice');
    await fs.chmod(registryPath, 0o644);
    await add('second');
    expect(await fileMode(registryPath)).toBe(0o600);
  });

  // 【補足】書き込みはテンポラリファイル → リネームのアトミック書き込みだが、テンポラリファイルが残らないこと。
  it('leaves no temp file behind', async () => {
    await add('voice');
    const entries = await fs.readdir(tmpDir);
    expect(entries).toEqual(['peer-controllers.json']);
  });

  it('appends to the existing grants', async () => {
    const first = await add('one');
    const second = await add('two');
    const stored = await readRaw();
    expect(stored.schemaVersion).toBe(PEER_CONTROLLER_SCHEMA_VERSION);
    expect(stored.controllers.map((record) => record.label)).toEqual([
      'one',
      'two',
    ]);
    expect(first.record.id).not.toBe(second.record.id);
  });

  // 【補足】4 件を同時に追加しても、どれも失われず全件が保存される（ロックで直列化されている）こと。
  it('serializes concurrent additions', async () => {
    await Promise.all(['one', 'two', 'three', 'four'].map(add));
    expect((await list()).map((record) => record.label).sort()).toEqual([
      'four',
      'one',
      'three',
      'two',
    ]);
  });

  it('lets one same-process writer reach the file lock at a time', async () => {
    // #15581: concurrent writers in one process used to contend for the
    // file lock, and the last one ran out of retries whenever the
    // holder's fsync was slow. They now queue in memory first.
    // #15581: 以前は同一プロセス内の並行する書き込み側がファイルロックを奪い合い、保持者の fsync が遅いと
    // 最後の 1 つが再試行回数を使い切っていた。現在はまずメモリ上（Mutex）で順番待ちする。
    // 【補足】lockfile.lock を spy で包んで同時保持数のピーク（peak）を測り、常に 1 であることを確認する。
    const realLock = lockfile.lock.bind(lockfile);
    let inFlight = 0;
    let peak = 0;
    const lockSpy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementation(async (file, options) => {
        peak = Math.max(peak, ++inFlight);
        try {
          const release = await realLock(file, options);
          return async () => {
            try {
              await release();
            } finally {
              inFlight--;
            }
          };
        } catch (error) {
          inFlight--;
          throw error;
        }
      });
    try {
      await Promise.all(['one', 'two', 'three', 'four'].map(add));
      expect(lockSpy).toHaveBeenCalledTimes(4);
      expect(peak).toBe(1);
    } finally {
      lockSpy.mockRestore();
    }
  });

  it('waits out a lock that a crashed process left behind', async () => {
    // #15991: the wait used to end after about 0.7 s, long before a dead
    // holder's lock goes stale (5 s), so the next writer failed. This lock
    // was last refreshed 3 s ago and goes stale in about 2 s.
    // #15991: 以前は待機が約 0.7 秒で終わり、死んだ保持者のロックが stale（古い）になる（5 秒）よりずっと前だったので、
    // 次の書き込み側が失敗していた。このロックは最終更新が 3 秒前なので、約 2 秒後に stale になる。
    // 【補足】proper-lockfile のロックは `<file>.lock` ディレクトリとして表現されるので、それを手で作り、
    // utimes で更新時刻を 3 秒前にしてクラッシュしたプロセスの置き土産を再現している（実時間で約 2 秒かかる）。
    const lockDir = `${registryPath}.lock`;
    await fs.mkdir(lockDir);
    const lastRefresh = new Date(Date.now() - 3000);
    await fs.utimes(lockDir, lastRefresh, lastRefresh);
    const startedAt = Date.now();
    const added = await add('voice');
    // The wait shows the planted lock was in the way; a lock the code
    // never looked at would let the write through in milliseconds.
    // 待ち時間の長さが、仕込んだロックが実際に障害になっていたことを示す。コードが見てもいないロックなら、書き込みは数ミリ秒で通るはず。
    expect(Date.now() - startedAt).toBeGreaterThan(1500);
    expect((await readRaw()).controllers).toEqual([added.record]);
  });

  it("waits longer than a dead holder's lock can take to go stale", async () => {
    // A lock stamped just before its holder crashed can take `stale` plus
    // 1 s to go stale: proper-lockfile stamps a process's first lock up to
    // 1 s ahead. The writer must still be waiting by then.
    // 保持者がクラッシュする直前に刻印されたロックは、stale になるまで `stale` + 1 秒かかり得る:
    // proper-lockfile はプロセスの最初のロックに最大 1 秒先の時刻を刻むからだ。書き込み側はその時点でもまだ待っていなければならない。
    // 【補足】lock を常に ELOCKED（他者が保持中）で失敗させ、偽のタイマーで待機を最後まで進めて、
    // 諦めるまでの経過時間が stale + 1000ms を超えていることを確認する。
    vi.useFakeTimers();
    const lockSpy = vi.spyOn(lockfile, 'lock').mockRejectedValue(
      Object.assign(new Error('Lock file is already being held'), {
        code: 'ELOCKED',
      }),
    );
    try {
      const startedAt = Date.now();
      const outcome = add('voice').catch((error: unknown) => error);
      await vi.waitFor(() => expect(lockSpy).toHaveBeenCalled());
      await vi.runAllTimersAsync();
      expect(await outcome).toMatchObject({ code: 'ELOCKED' });
      const { stale } = lockSpy.mock.calls[0][1]!;
      expect(Date.now() - startedAt).toBeGreaterThan(stale! + 1000);
    } finally {
      lockSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // POSIX only: what rmdir reports for a regular file is platform-specific.
  // POSIX 限定: 通常ファイルに対して rmdir が返すエラーはプラットフォーム依存のため。
  it.skipIf(isWindows)('fails at once when waiting cannot help', async () => {
    // A regular file where the lock directory goes cannot be removed as a
    // stale lock (ENOTDIR), however long the writer waits.
    // ロックディレクトリの位置にある通常ファイルは、書き込み側がどれだけ待っても stale ロックとして削除できない（ENOTDIR）。
    // 【補足】待っても解決しないエラー（ELOCKED 以外）は再試行せず即座に失敗する（lock の呼び出しは 1 回だけ）。
    const lockPath = `${registryPath}.lock`;
    await fs.writeFile(lockPath, '');
    const longAgo = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, longAgo, longAgo);
    const lockSpy = vi.spyOn(lockfile, 'lock');
    try {
      await expect(add('voice')).rejects.toMatchObject({ code: 'ENOTDIR' });
      expect(lockSpy).toHaveBeenCalledTimes(1);
    } finally {
      lockSpy.mockRestore();
    }
  });

  // 【補足】追加処理の読み込み後に別の書き込み（rival）が割り込んだ場合、書き込み直前の再確認で変化を検知して
  // 読み直しからやり直し、rival の権限を消さずに自分の権限を追加すること（lock 呼び出しが 2 回＝1 回やり直し）。
  it('keeps a grant that landed while an add was in flight', async () => {
    const rival = {
      id: 'c_0000000a',
      label: 'rival',
      tokenHash: 'a'.repeat(64),
      createdAt: 1,
    };
    const lockSpy = landWriteAfterReads(() =>
      writeFileSync(registryPath, registryJson([rival])),
    );
    try {
      const added = await add('voice');
      expect((await readRaw()).controllers).toEqual([rival, added.record]);
      expect(lockSpy).toHaveBeenCalledTimes(2);
    } finally {
      lockSpy.mockRestore();
    }
  });

  it('gives up, saving nothing, when the registry keeps changing', async () => {
    // A rival lands a fresh write inside every attempt, up to five times.
    // Only three attempts should run. The rival stops after five, so a
    // missing bound ends in a sixth attempt that succeeds instead of
    // looping forever.
    // 競合者が毎回の試行の中に新しい書き込みを最大 5 回割り込ませる。実行される試行は 3 回だけのはず。
    // 競合者は 5 回で止まるので、上限が欠けていた場合でも無限ループにはならず、6 回目の試行が成功して終わる
    // （その場合はこのテストが失敗して上限の欠落を検出できる）。
    const rivals: PeerControllerRecord[] = [];
    const lockSpy = landWriteAfterReads(() => {
      rivals.push({
        id: `c_0000000${rivals.length}`,
        label: `rival ${rivals.length}`,
        tokenHash: 'a'.repeat(64),
        createdAt: 1,
      });
      writeFileSync(registryPath, registryJson(rivals));
    }, 5);
    try {
      const failure = await add('voice').catch((error: unknown) => error);
      // The CLI prints a PeerControllerError's message as it stands,
      // without adding the path, so the message has to name the file and
      // the contention itself.
      // CLI は PeerControllerError のメッセージをパスを付け足さずにそのまま表示するので、
      // メッセージ自身がファイル名と競合したことを述べていなければならない。
      expect(failure).toBeInstanceOf(PeerControllerError);
      expect(failure).toMatchObject({
        code: 'registry-changed',
        message: `${registryPath} kept changing while this write was in progress; nothing was saved. Try again.`,
      });
      expect(lockSpy).toHaveBeenCalledTimes(3);
      expect((await readRaw()).controllers).toEqual(rivals);
    } finally {
      lockSpy.mockRestore();
    }
  });

  // 【補足】ロックが stale として他者に奪われた（ECOMPROMISED）状況を mockCompromisedLock で再現する。
  // その後の release() が ERELEASED で失敗しても、完了した書き込みを失敗扱いにしないこと。
  it('completes a write after a stale-lock takeover', async () => {
    const { lockSpy, getOnCompromised } = mockCompromisedLock();
    try {
      const added = await add('voice');
      expect(added.record.label).toBe('voice');
      expect(getOnCompromised()).toBeTypeOf('function');
      expect((await readRaw()).controllers).toContainEqual(added.record);
    } finally {
      lockSpy.mockRestore();
    }
  });

  // 【補足】ここから 3 つは「壊れている・不正なエントリを含む・巨大すぎる/未知のスキーマ」のレジストリを
  // 上書きせず invalid-registry で拒否し、ファイル内容を一切変えないことの確認（ユーザーのデータを勝手に消さない）。
  it('refuses to overwrite a malformed registry', async () => {
    await writeRaw('{ not json');
    await expect(add('voice')).rejects.toMatchObject({
      code: 'invalid-registry',
    });
    expect(await readFile()).toBe('{ not json');
  });

  it('refuses to overwrite a registry with a malformed entry', async () => {
    const malformed = registryJson([
      {
        id: 'c_00000001',
        label: 'voice',
        tokenHash: 'f'.repeat(64),
        createdAt: 'yesterday',
      },
    ]);
    await writeRaw(malformed);
    await expect(add('second')).rejects.toMatchObject({
      code: 'invalid-registry',
    });
    expect(await readFile()).toBe(malformed);
  });

  it('refuses to overwrite an oversized or foreign-version registry', async () => {
    const inputs = [
      registryJson([], { padding: 'x'.repeat(64 * 1024) }),
      JSON.stringify({ schemaVersion: 2, controllers: [] }),
    ];
    for (const raw of inputs) {
      await writeRaw(raw);
      await expect(add('voice')).rejects.toMatchObject({
        code: 'invalid-registry',
      });
      expect(await readFile()).toBe(raw);
    }
  });

  it('flattens a label before storing it', async () => {
    // The label is printed into an envelope attribute and a terminal
    // listing, so a newline in it would render as free-standing text.
    // ラベルはエンベロープの属性や端末の一覧に表示されるので、改行が含まれると独立したテキストとして描画されてしまう。
    // 【補足】入力文字列にはゼロ幅スペース（U+200B）と改行が含まれ、空白 1 つに平坦化されて前後がトリムされる。
    const { record } = await add('  voice​bridge\n ');
    expect(record.label).toBe('voice bridge');
  });

  it('refuses a label that is empty once flattened', async () => {
    await expect(add('   ')).rejects.toMatchObject({
      code: 'invalid-label',
    });
    await expect(add('​​')).rejects.toBeInstanceOf(PeerControllerError);
  });

  it('refuses a label past the length cap', async () => {
    await expect(
      add('x'.repeat(MAX_CONTROLLER_LABEL_CHARS + 1)),
    ).rejects.toMatchObject({ code: 'invalid-label' });
    // The boundary itself is allowed.
    // 境界値（ちょうど上限の長さ）自体は許可される。
    const { record } = await add('x'.repeat(MAX_CONTROLLER_LABEL_CHARS));
    expect(record.label).toHaveLength(MAX_CONTROLLER_LABEL_CHARS);
  });

  it('refuses a duplicate label, whatever its case', async () => {
    await add('Voice');
    const lockSpy = vi.spyOn(lockfile, 'lock');
    try {
      await expect(add('voice')).rejects.toMatchObject({
        code: 'duplicate-label',
      });
      // A refusal is final; only a registry that changed under the
      // mutation is worth redoing.
      // 拒否は最終的な結果である。やり直す価値があるのは、変更処理の最中にレジストリが変わった場合だけ。
      expect(lockSpy).toHaveBeenCalledTimes(1);
    } finally {
      lockSpy.mockRestore();
    }
    expect(await list()).toHaveLength(1);
  });

  it('refuses to grow past the cap', async () => {
    for (let i = 0; i < MAX_CONTROLLERS; i++) {
      await add(`c${i}`);
    }
    await expect(add('one-too-many')).rejects.toMatchObject({
      code: 'too-many',
    });
    expect(await list()).toHaveLength(MAX_CONTROLLERS);
  });

  it.skipIf(isWindows)('refuses to write through a symlink', async () => {
    // Replacing the link would silently destroy something the user
    // placed on purpose, and the read path ignores a symlinked registry
    // anyway — so say so instead of doing either.
    // リンクを置き換えると、ユーザーが意図して置いたものを黙って壊すことになり、しかも読み取り側はシンボリックリンクの
    // レジストリをどのみち無視する — だからどちらもせず、unsafe-path エラーでそう伝える。
    const real = await symlinkRegistry();
    await expect(add('voice')).rejects.toMatchObject({ code: 'unsafe-path' });
    expect(await fs.readFile(real, 'utf8')).toBe('{}');
  });
});

// 【補足】権限の失効（削除）。ID の大文字小文字・前後空白を許容し、存在しない ID では何も書かない。
// 同時失効や割り込み書き込みでも、一度失効した権限が復活しないことを確認する。
describe('removePeerController', () => {
  it('removes by id and reports what went', async () => {
    const { record } = await add('voice');
    await add('other');

    const removed = await remove(record.id);
    expect(removed?.label).toBe('voice');
    expect((await list()).map((r) => r.label)).toEqual(['other']);
  });

  it('matches an id whatever its case, and tolerates surrounding space', async () => {
    const { record } = await add('voice');
    expect(await remove(` ${record.id.toUpperCase()} `)).not.toBeNull();
    expect(await list()).toHaveLength(0);
  });

  it('returns null for an id nothing holds, and writes nothing', async () => {
    await add('voice');
    const before = await readFile();
    expect(await remove('c_deadbeef')).toBeNull();
    expect(await readFile()).toBe(before);
  });

  it('is a no-op on a registry that does not exist', async () => {
    expect(await remove('c_deadbeef')).toBeNull();
    await expect(fs.stat(registryPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('serializes concurrent revocations without resurrecting a grant', async () => {
    const first = await add('one');
    const second = await add('two');
    await Promise.all([remove(first.record.id), remove(second.record.id)]);
    expect(await list()).toEqual([]);
  });

  it('keeps a revocation that landed while a revoke was in flight', async () => {
    const first = await add('one');
    const second = await add('two');
    // The rival revokes "two" while this call is revoking "one".
    // この呼び出しが "one" を失効させている間に、競合者が "two" を失効させる。
    const lockSpy = landWriteAfterReads(() =>
      writeFileSync(registryPath, registryJson([first.record])),
    );
    try {
      expect(await remove(first.record.id)).toEqual(first.record);
      expect(await list()).toEqual([]);
      expect(
        resolveControllerToken(second.token, registryPath),
      ).toBeUndefined();
      expect(lockSpy).toHaveBeenCalledTimes(2);
    } finally {
      lockSpy.mockRestore();
    }
  });

  // 【補足】同じトークンハッシュを持つレコードが複数あれば、1 つの ID を指定した失効で全部消し、
  // そのトークンでは二度と認証できないようにする（一部だけ残ると失効したつもりの資格情報が生き残る）。
  it('revokes every record that carries the same credential', async () => {
    const token = mintControllerToken();
    const tokenHash = hashControllerToken(token);
    await writeRaw(
      registryJson([
        { id: 'c_00000001', label: 'first', tokenHash, createdAt: 1 },
        { id: 'c_00000002', label: 'second', tokenHash, createdAt: 2 },
      ]),
    );

    await expect(remove('c_00000001')).resolves.toMatchObject({
      id: 'c_00000001',
    });
    expect(resolveControllerToken(token, registryPath)).toBeUndefined();
    expect(await list()).toEqual([]);
  });

  // 【補足】失効時は不正なエントリを読み飛ばす（skipMalformedEntries）ので、同じ ID の壊れたコピーも書き戻されず消える。
  it('drops malformed entries while revoking a valid grant', async () => {
    const { record, token } = await add('voice');
    await writeRaw(
      registryJson([{ ...record, createdAt: 'yesterday' }, record]),
    );

    expect(await list()).toEqual([record]);
    await expect(remove(record.id)).resolves.toMatchObject({ id: record.id });
    expect(resolveControllerToken(token, registryPath)).toBeUndefined();
    expect((await readRaw()).controllers).toEqual([]);
  });

  it.skipIf(isWindows)('still refuses a symlinked registry', async () => {
    await symlinkRegistry();
    await expect(list()).rejects.toMatchObject({ code: 'unsafe-path' });
    await expect(remove('c_00000001')).rejects.toMatchObject({
      code: 'unsafe-path',
    });
  });
});

// 【補足】認証のたびに使われる同期版の寛容な読み取り。ファイルが無い・壊れている・未知スキーマ・
// シンボリックリンク・サイズ超過のいずれでも例外を投げず「権限なし」を返す（fail closed）。
// 一方、一覧表示（list）は同じ壊れたファイルに対し invalid-registry を投げてユーザーに修復を促す。
describe('readPeerControllerRegistrySync', () => {
  it('reads back what add wrote', async () => {
    const { record } = await add('voice');
    expect(registry()).toEqual({
      schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION,
      controllers: [record],
    });
  });

  it('treats a missing file as no grants', () => {
    expect(grants()).toEqual([]);
  });

  it('treats unparseable JSON as no grants', async () => {
    await writeRaw('{ not json');
    expect(grants()).toEqual([]);
    await expect(list()).rejects.toMatchObject({
      code: 'invalid-registry',
      message: expect.not.stringContaining('Refusing to modify'),
    });
  });

  it('treats a schema it does not know as no grants', async () => {
    // Failing closed: a newer build's file may mean something this one
    // would misread, and no grant is the safe reading.
    // 安全側に倒す（fail closed）: 新しいビルドのファイルは、このビルドが誤読しかねない意味を持つかもしれず、「権限なし」が安全な解釈である。
    await add('voice');
    const stored = await readRaw();
    await writeRaw(JSON.stringify({ ...stored, schemaVersion: 2 }));
    expect(grants()).toEqual([]);
  });

  it('treats a non-array controllers field as no grants', async () => {
    await writeRaw(registryJson({ id: 'c_00000000' }));
    expect(grants()).toEqual([]);
  });

  it.skipIf(isWindows)('ignores a symlinked registry', async () => {
    await symlinkRegistry((real) => addPeerController('voice', real));
    expect(grants()).toEqual([]);
  });

  it('ignores a file past the size cap', async () => {
    await add('voice');
    const stored = await readRaw();
    await writeRaw(
      JSON.stringify({ ...stored, padding: 'x'.repeat(64 * 1024) }),
    );
    expect(grants()).toEqual([]);
  });

  it('skips a malformed entry and keeps the rest', async () => {
    // Discarding the whole file would silently revoke the good grants;
    // the cost of the bad one is that its controller is re-added.
    // ファイル全体を捨てると正常な権限まで黙って失効させてしまう。不正なエントリの代償は、そのコントローラーを登録し直すことだけで済む。
    const { record } = await add('voice');
    await writeRaw(
      registryJson([
        { ...record, id: 'not-an-id' },
        { ...record, tokenHash: 'zz' },
        { ...record, label: '' },
        { ...record, createdAt: 'yesterday' },
        null,
        record,
      ]),
    );
    expect(grants()).toEqual([record]);
  });
});

// 【補足】提示されたトークンをハッシュ化してレジストリと照合し、一致した権限の id と label だけを返す。
describe('matchControllerToken', () => {
  it('names the grant a token belongs to, and nothing else', async () => {
    const { record, token } = await add('voice');
    await add('other');

    const matched = matchControllerToken(registry(), token);
    expect(matched).toEqual({ id: record.id, label: 'voice' });
    // The hash is a credential's shadow and has no business travelling
    // with a message.
    // ハッシュは資格情報の影であり、メッセージと一緒に運ばれる筋合いはない。
    expect(matched).not.toHaveProperty('tokenHash');
  });

  it('rejects a token no grant holds', async () => {
    await add('voice');
    expect(
      matchControllerToken(registry(), mintControllerToken()),
    ).toBeUndefined();
  });

  it('matches a grant after the first registry entry', async () => {
    await add('first');
    const second = await add('second');
    expect(matchControllerToken(registry(), second.token)).toEqual({
      id: second.record.id,
      label: 'second',
    });
  });

  it('scans every record and returns the last matching identity', () => {
    const token = mintControllerToken();
    const tokenHash = hashControllerToken(token);
    expect(
      matchControllerToken(
        {
          schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION,
          controllers: [
            { id: 'c_00000001', label: 'first', tokenHash, createdAt: 1 },
            { id: 'c_00000002', label: 'second', tokenHash, createdAt: 2 },
          ],
        },
        token,
      ),
    ).toEqual({ id: 'c_00000002', label: 'second' });
  });

  it('rejects a token without the prefix', async () => {
    const { token } = await add('voice');
    expect(
      matchControllerToken(
        registry(),
        token.slice(CONTROLLER_TOKEN_PREFIX.length),
      ),
    ).toBeUndefined();
  });

  // 【補足】形として不正な（長すぎる）トークンは、仮にそのハッシュがレジストリにあってもハッシュ計算前に拒否する。
  // 巨大な入力を毎回ハッシュさせる負荷を避けるため【推測】（上限は MAX_PRESENTED_TOKEN_CHARS）。
  it('rejects an oversized presentation without hashing it', async () => {
    const presented = CONTROLLER_TOKEN_PREFIX + 'x'.repeat(4096);
    await writeRaw(
      registryJson([
        {
          id: 'c_0123abcd',
          label: 'voice',
          tokenHash: hashControllerToken(presented),
          createdAt: Date.now(),
        },
      ]),
    );
    expect(matchControllerToken(registry(), presented)).toBeUndefined();
  });

  it('matches nothing against an empty registry', () => {
    expect(
      matchControllerToken(
        { schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION, controllers: [] },
        mintControllerToken(),
      ),
    ).toBeUndefined();
  });
});

// 【補足】認証行で使われる入口。キャッシュせず毎回ファイルを読むので、失効は即座に反映される。
describe('resolveControllerToken', () => {
  it('reads the current file, so a revocation takes effect at once', async () => {
    const { record, token } = await add('voice');
    expect(resolveControllerToken(token, registryPath)).toEqual({
      id: record.id,
      label: 'voice',
    });

    await remove(record.id);
    expect(resolveControllerToken(token, registryPath)).toBeUndefined();
  });

  it('answers without reading anything when the shape is wrong', () => {
    // The registry path does not even exist here: a token that cannot be
    // a grant is rejected before the file is consulted.
    // ここではレジストリのパスすら存在しない: 権限になり得ない形のトークンは、ファイルを見る前に拒否される。
    expect(
      resolveControllerToken('a'.repeat(64), path.join(tmpDir, 'absent.json')),
    ).toBeUndefined();
  });
});

// 【補足】既定のレジストリパス（$QWEN_HOME/peer-controllers.json）の解決。相対パスの QWEN_HOME は最初の呼び出し時点の
// cwd で絶対パス化して固定し、その後 cwd が変わってもパスがぶれないこと、発行・照合・一覧・失効が同じパスを使うことを確認する。
describe('getPeerControllerRegistryPath', () => {
  it('pins a relative QWEN_HOME before the working directory changes', () => {
    const originalCwd = process.cwd();
    const originalHome = process.env['QWEN_HOME'];
    try {
      process.env['QWEN_HOME'] = 'relative-qwen-home';
      process.chdir(tmpDir);
      const expected = path.resolve(
        'relative-qwen-home',
        'peer-controllers.json',
      );
      const first = getPeerControllerRegistryPath();
      process.chdir(path.dirname(tmpDir));
      expect(getPeerControllerRegistryPath()).toBe(first);
      expect(first).toBe(expected);
    } finally {
      process.chdir(originalCwd);
      if (originalHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalHome;
    }
  });

  it('uses one default path for minting, resolving, listing, and revoking', async () => {
    const originalHome = process.env['QWEN_HOME'];
    try {
      process.env['QWEN_HOME'] = path.join(tmpDir, 'qwen-home');
      resetPeerControllerRegistryPathForTest();
      const { record, token } = await addPeerController('voice');
      expect(resolveControllerToken(token)).toEqual({
        id: record.id,
        label: 'voice',
      });
      expect(await listPeerControllers()).toEqual([record]);
      expect(await removePeerController(record.id)).toEqual(record);
      expect(resolveControllerToken(token)).toBeUndefined();
    } finally {
      if (originalHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalHome;
      resetPeerControllerRegistryPathForTest();
    }
  });
});

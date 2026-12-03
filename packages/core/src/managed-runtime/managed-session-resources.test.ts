/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-session-resources.ts の LocalManagedSessionResourceStore
// （マネージドセッションの resource を <runtimeBaseDir>/resources/<sessionId>/<kind>/<resourceId> に保存・読み出すストア）を、
// 一時ディレクトリ上の実ファイルと node:fs/promises の部分モック（障害注入）で検証する。
// 検証観点:
// - 基本動作: 往復（publish → read）、内容ダイジェストでなく不透明な ID で命名、一時ファイルを残さない、サイズ上限の境界。
// - 改ざん・破損検出: ダイジェスト不一致・長さ変化・読み込み中の切り詰め・通常ファイルでなくなる、の各ケースで拒否。
// - パストラバーサル（../ 等）とシンボリックリンク経由の読み書きの拒否、ディレクトリ権限 0700 の強制。
// - rename がセッションディレクトリ外に着地した場合の検出（ディレクトリすり替え攻撃）。
// - LocalManagedSessionAuthority（managed-session-authority.ts）を使った、再起動後の入力内容の復元。
// - ディレクトリ fsync 拒否の扱い（Windows で特定エラーコードだけ許容）。
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  LocalManagedSessionResourceStore,
  MANAGED_SESSION_RESOURCE_LIMITS,
} from './managed-session-resources.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { UNVERIFIABLE_IDENTITY_CODE } from '../utils/no-follow-open.js';

// 【補足】以下は vi.hoisted で作る障害注入用の共有状態（vi.mock のファクトリから参照するため巻き上げが必要）:
// - directorySyncFault: target のディレクトリを 'r' で開いたハンドルの sync()（fsync）を error で失敗させ、hits に記録する。
// - chmodFault: chmod（fs.chmod とハンドルの chmod）を失敗させる。
// - lstatFault: 指定パスの lstat を「シンボリックリンクではない 0755 のディレクトリ」と偽装する
//   （lstat 確認と実際の操作の間にすり替えられた状況の再現）。
type DirectorySyncFault = (Error & NodeJS.ErrnoException) | null;

const directorySyncFault = vi.hoisted<{
  error: DirectorySyncFault;
  target: string | null;
  hits: string[];
}>(() => ({ error: null, target: null, hits: [] }));

const chmodFault = vi.hoisted<{
  error: (Error & NodeJS.ErrnoException) | null;
}>(() => ({ error: null }));

const lstatFault = vi.hoisted<{ path: string | null }>(() => ({
  path: null,
}));

// Simulates a path-based rename resolving inside a swapped directory: the
// bytes land outside the session tree and no entry appears at `target`.
// パスに基づく rename が、すり替えられたディレクトリの中で解決される状況を模擬する:
// バイト列はセッションツリーの外に着地し、`target` にはエントリが現れない。
const renameRedirect = vi.hoisted<{ directory: string | null }>(() => ({
  directory: null,
}));

// Simulates the persistent shape: the bytes land outside and the kind
// directory keeps pointing there, so a target-only identity check resolves
// the outside file and compares it to itself.
// 持続的な形を模擬する: バイト列は外に着地し、kind ディレクトリは（シンボリックリンクで）そこを指し続ける。
// そのため target だけを見る同一性チェックでは外部ファイルが解決され、それ自身と比較されてしまう（＝すり抜ける）。
const renameSwap = vi.hoisted<{ outside: string | null }>(() => ({
  outside: null,
}));

// 【補足】directoryOpens: 'r'（読み取り専用）で開かれたパスの記録（ディレクトリ fsync の回数・対象の検証用）。
// noFollowFault: openNoFollow の呼び出し記録、強制エラー、または任意の偽ハンドルを返す override。
const directoryOpens = vi.hoisted<string[]>(() => []);

const noFollowFault = vi.hoisted<{
  error: (Error & { code?: string }) | null;
  calls: string[];
  override: null | ((filePath: string) => Promise<unknown>);
}>(() => ({ error: null, calls: [], override: null }));

// Everything stays real except the directory fsync. The store imports `open`
// by name, so `vi.spyOn` cannot reach it; the seam is the same one
// `services/sessionService.test.ts` uses for its own directory-sync fault
// case. `syncDirectory` opens the containing directory read-only purely to
// fsync it, while `publish` opens the pending file `'wx'` — so fault only the
// `'r'` handle, and only when it names the kind directory. The ancestor syncs
// this change added run first and must keep succeeding, or `publish` never
// reaches the post-rename guard these cases pin.
//
// 日本語
// ディレクトリの fsync 以外はすべて本物のまま。ストアは `open` を名前付きで import しているので
// `vi.spyOn` では届かない。差し込み口（seam）は、`services/sessionService.test.ts` が自身のディレクトリ同期障害の
// ケースで使っているのと同じもの（モジュールモック）。`syncDirectory` は fsync のためだけに親ディレクトリを
// 読み取り専用で開き、`publish` は一時ファイルを `'wx'` で開く — そのため `'r'` のハンドルだけを、しかも
// kind ディレクトリを指す場合だけ失敗させる。この変更で追加された祖先ディレクトリの sync が先に走り、それらは
// 成功し続けなければならない。さもないと `publish` は、これらのケースが固定したい rename 後のガードに到達しない。
// 【補足】rename / chmod / lstat も同様に、対応する障害状態が設定されているときだけ挙動を変える。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (args[1] === 'r') {
        directoryOpens.push(args[0] as string);
      }
      if (chmodFault.error !== null) {
        handle.chmod = () => Promise.reject(chmodFault.error!);
      }
      const failure = directorySyncFault.error;
      if (
        failure !== null &&
        args[1] === 'r' &&
        args[0] === directorySyncFault.target
      ) {
        directorySyncFault.hits.push(args[0] as string);
        handle.sync = () => Promise.reject(failure);
      }
      return handle;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const [from, to] = args;
      if (renameRedirect.directory !== null) {
        return actual.rename(
          from,
          path.join(renameRedirect.directory, path.basename(to as string)),
        );
      }
      if (renameSwap.outside !== null) {
        const outside = renameSwap.outside;
        await actual.rename(
          from,
          path.join(outside, path.basename(to as string)),
        );
        const directory = path.dirname(to as string);
        await actual.rm(directory, { recursive: true, force: true });
        await actual.symlink(outside, directory);
        return;
      }
      return actual.rename(from, to);
    },
    chmod: async (...args: Parameters<typeof actual.chmod>) => {
      if (chmodFault.error !== null) throw chmodFault.error;
      return actual.chmod(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (lstatFault.path !== null && args[0] === lstatFault.path) {
        return {
          isSymbolicLink: () => false,
          isDirectory: () => true,
          mode: 0o755,
        } as Awaited<ReturnType<typeof actual.lstat>>;
      }
      return actual.lstat(...args);
    },
  };
});

// `openNoFollow` reaches `fs.promises.open` through the default `node:fs`
// import, so the mock above is not a seam for it. The helper module is.
// `openNoFollow` は `node:fs` のデフォルト import 経由で `fs.promises.open` に到達するので、上のモックでは
// 差し込めない。差し込み口はヘルパーモジュール（../utils/no-follow-open.js）自体である。
vi.mock('../utils/no-follow-open.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/no-follow-open.js')>();
  return {
    ...actual,
    openNoFollow: async (filePath: string) => {
      noFollowFault.calls.push(filePath);
      if (noFollowFault.override !== null) {
        return (await noFollowFault.override(filePath)) as Awaited<
          ReturnType<typeof actual.openNoFollow>
        >;
      }
      if (noFollowFault.error !== null) throw noFollowFault.error;
      return actual.openNoFollow(filePath);
    },
  };
});

// 【補足】テストごとの後片付け: 作成した一時ディレクトリを削除し、rename 系の障害設定と記録をリセットする。
// createRoot は一時ディレクトリを作って後片付け対象に登録し、createStore はその下の runtime ディレクトリで
// ストアを作る（create は同期的なファクトリでディレクトリはまだ作らない）。
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
  renameRedirect.directory = null;
  renameSwap.outside = null;
  directoryOpens.length = 0;
});

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-resources-'),
  );
  temporaryDirectories.add(root);
  return root;
}

const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: 'session-1',
};

async function createStore(): Promise<{
  store: LocalManagedSessionResourceStore;
  runtimeBaseDir: string;
}> {
  const root = await createRoot();
  const runtimeBaseDir = path.join(root, 'runtime');
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  return {
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
    runtimeBaseDir,
  };
}

// 【補足】ストア単体の振る舞い。各 it の名前が検証内容をそのまま表している。
// 'names resources opaquely ...' は、同じ内容でも resourceId が別になり、ID にダイジェストが含まれないこと
// （内容から ID を推測させない・同一内容の別 resource を区別する）を確認する。
describe('managed session resource store', () => {
  it('round trips published bytes', async () => {
    const { store } = await createStore();
    const content = Buffer.from('list the files in this repository', 'utf8');
    const ref = await store.publish('managed-input', content);

    expect(ref.kind).toBe('managed-input');
    expect(ref.schemaVersion).toBe(1);
    expect(ref.byteLength).toBe(content.byteLength);
    expect(ref.digest).toBe(createHash('sha256').update(content).digest('hex'));
    expect(await store.read(ref)).toEqual(content);
  });

  it('names resources opaquely rather than by content digest', async () => {
    const { store } = await createStore();
    const content = Buffer.from('same bytes', 'utf8');
    const first = await store.publish('managed-input', content);
    const second = await store.publish('managed-input', content);

    expect(first.digest).toBe(second.digest);
    expect(first.resourceId).not.toBe(second.resourceId);
    expect(first.resourceId).not.toContain(first.digest);
    expect(await store.read(first)).toEqual(content);
    expect(await store.read(second)).toEqual(content);
  });

  it('leaves no pending file behind', async () => {
    const { store } = await createStore();
    const ref = await store.publish('managed-input', Buffer.from('x', 'utf8'));
    const entries = await fs.readdir(path.join(store.sessionRoot, ref.kind));
    expect(entries).toEqual([ref.resourceId]);
  });

  it('stores resources under the controlled runtime directory', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const ref = await store.publish('managed-input', Buffer.from('x', 'utf8'));
    expect(store.sessionRoot).toBe(
      path.join(runtimeBaseDir, 'resources', sessionKey.sessionId),
    );
    await expect(
      fs.stat(path.join(store.sessionRoot, ref.kind, ref.resourceId)),
    ).resolves.toBeDefined();
  });

  it('rejects content that no longer matches its digest', async () => {
    const { store } = await createStore();
    const ref = await store.publish(
      'managed-input',
      Buffer.from('original', 'utf8'),
    );
    await fs.writeFile(
      path.join(store.sessionRoot, ref.kind, ref.resourceId),
      'tampered',
      'utf8',
    );
    await expect(store.read(ref)).rejects.toThrow(
      /does not match its recorded digest/,
    );
  });

  it('rejects content whose length changed', async () => {
    const { store } = await createStore();
    const ref = await store.publish(
      'managed-input',
      Buffer.from('original', 'utf8'),
    );
    await fs.writeFile(
      path.join(store.sessionRoot, ref.kind, ref.resourceId),
      'short',
      'utf8',
    );
    await expect(store.read(ref)).rejects.toThrow(
      /on disk where 8 was recorded/,
    );
  });

  // 【補足】以下 2 つは openNoFollow を偽ハンドルに差し替え、「stat ではサイズ 8 だが読むと 5 バイト」
  // 「open 後の stat で通常ファイルでない」という競合状態（読み込み中の変化）を再現する。
  it('rejects content truncated after it was read', async () => {
    const { store } = await createStore();
    const ref = await store.publish(
      'managed-input',
      Buffer.from('original', 'utf8'),
    );
    noFollowFault.override = async () => ({
      stat: async () => ({ isFile: () => true, size: 8 }),
      readFile: async () => Buffer.from('short'),
      close: async () => undefined,
    });
    try {
      await expect(store.read(ref)).rejects.toThrow(
        /is 5 bytes where 8 was recorded/,
      );
    } finally {
      noFollowFault.override = null;
    }
  });

  it('refuses a leaf that stops being a regular file while it is opened', async () => {
    const { store } = await createStore();
    const ref = await store.publish(
      'managed-input',
      Buffer.from('original', 'utf8'),
    );
    noFollowFault.override = async () => ({
      stat: async () => ({ isFile: () => false, size: 8 }),
      readFile: async () => {
        throw new Error('must not be read');
      },
      close: async () => undefined,
    });
    try {
      await expect(store.read(ref)).rejects.toThrow(
        /changed while it was being read/,
      );
    } finally {
      noFollowFault.override = null;
    }
  });

  it('reports a missing resource rather than returning empty content', async () => {
    const { store } = await createStore();
    const ref: ManagedSessionDurableRef = {
      resourceId: 'absent',
      kind: 'managed-input',
      schemaVersion: 1,
      byteLength: 1,
      digest: 'a'.repeat(64),
    };
    await expect(store.read(ref)).rejects.toThrow(/is not present for session/);
  });

  it('refuses a kind or resource id that escapes its directory', async () => {
    const { store } = await createStore();
    await expect(
      store.publish('../escape', Buffer.from('x', 'utf8')),
    ).rejects.toThrow(/kind must be a single path segment/);
    await expect(
      store.read({
        resourceId: '../../etc/passwd',
        kind: 'managed-input',
        schemaVersion: 1,
        byteLength: 1,
        digest: 'a'.repeat(64),
      }),
    ).rejects.toThrow(/resourceId must be a single path segment/);
  });

  it('refuses a client-chosen resource id that escapes its directory on publish', async () => {
    const { store } = await createStore();
    const bytes = Buffer.from('payload', 'utf8');
    for (const resourceId of ['../../escaped', '..', 'a/b', '.']) {
      await expect(
        store.publish('managed-input', bytes, resourceId),
      ).rejects.toThrow(/resourceId must be a single path segment/);
    }
    // Nothing landed outside the kind directory. '../../escaped' from the
    // kind dir (sessionRoot/managed-input) would resolve to
    // dirname(sessionRoot)/escaped, so aim the on-disk check there too.
    //
    // 日本語
    // kind ディレクトリの外には何も着地していない。kind ディレクトリ（sessionRoot/managed-input）から見た
    // '../../escaped' は dirname(sessionRoot)/escaped に解決されるので、ディスク上の確認はそこにも向ける。
    const kindDir = path.join(store.sessionRoot, 'managed-input');
    const entries = await fs.readdir(kindDir).catch(() => []);
    expect(entries).toEqual([]);
    await expect(
      fs.stat(path.join(store.sessionRoot, 'escaped')),
    ).rejects.toThrow();
    await expect(
      fs.stat(path.join(path.dirname(store.sessionRoot), 'escaped')),
    ).rejects.toThrow();
    // A well-formed client-chosen id still publishes and reads back under it.
    // 正しい形式のクライアント指定 ID なら、引き続きその ID で publish でき、読み戻せる。
    const ref = await store.publish('managed-input', bytes, 'worker-chosen-id');
    expect(ref.resourceId).toBe('worker-chosen-id');
    expect(await store.read(ref)).toEqual(bytes);
  });

  // 【補足】以下の権限系テストは POSIX のパーミッションに依存するため Windows ではスキップする。
  // - 新規ディレクトリは 0700 で作られる。既存の 0755 ディレクトリは 0700 に締められる。
  // - chmod が EPERM で失敗しても publish 自体は成功する（締められなくても致命的にしない）。
  // - lstat を偽装して kind ディレクトリのシンボリックリンクを見逃させても、リンク先（outside）の権限を
  //   chmod で書き換えない（パスではなく開いたハンドル経由で操作している）こと。
  it.skipIf(process.platform === 'win32')(
    'creates the session and kind directories privately',
    async () => {
      const { store } = await createStore();
      const ref = await store.publish(
        'managed-input',
        Buffer.from('x', 'utf8'),
      );

      for (const directory of [
        store.sessionRoot,
        path.join(store.sessionRoot, ref.kind),
      ]) {
        const stat = await fs.stat(directory);
        expect(stat.mode & 0o777).toBe(0o700);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'tightens a pre-existing directory to 0700',
    async () => {
      const { store } = await createStore();
      const kindDir = path.join(store.sessionRoot, 'managed-input');
      await fs.mkdir(kindDir, { recursive: true, mode: 0o755 });
      await fs.chmod(store.sessionRoot, 0o755);
      await fs.chmod(kindDir, 0o755);

      const ref = await store.publish(
        'managed-input',
        Buffer.from('x', 'utf8'),
      );

      for (const directory of [
        store.sessionRoot,
        path.join(store.sessionRoot, ref.kind),
      ]) {
        const stat = await fs.stat(directory);
        expect(stat.mode & 0o777).toBe(0o700);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'publishes when a directory cannot be tightened',
    async () => {
      const { store } = await createStore();
      const kindDir = path.join(store.sessionRoot, 'managed-input');
      await fs.mkdir(kindDir, { recursive: true, mode: 0o755 });
      await fs.chmod(store.sessionRoot, 0o755);
      await fs.chmod(kindDir, 0o755);
      chmodFault.error = Object.assign(new Error('EPERM'), {
        code: 'EPERM',
      });
      try {
        const ref = await store.publish(
          'managed-input',
          Buffer.from('x', 'utf8'),
        );
        expect(await store.read(ref)).toEqual(Buffer.from('x', 'utf8'));
      } finally {
        chmodFault.error = null;
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not chmod through a replaced directory entry',
    async () => {
      const { store, runtimeBaseDir } = await createStore();
      const outside = path.join(runtimeBaseDir, 'outside');
      await fs.mkdir(outside, { recursive: true, mode: 0o755 });
      await fs.chmod(outside, 0o755);
      const kindDir = path.join(store.sessionRoot, 'managed-input');
      await fs.mkdir(store.sessionRoot, { recursive: true });
      await fs.symlink(outside, kindDir);
      lstatFault.path = kindDir;
      try {
        await store
          .publish('managed-input', Buffer.from('x', 'utf8'))
          .catch(() => undefined);
        expect((await fs.stat(outside)).mode & 0o777).toBe(0o755);
      } finally {
        lstatFault.path = null;
      }
    },
  );

  // 【補足】セッション / resources / kind の各ディレクトリがシンボリックリンクに置き換えられている場合、
  // publish を 'resource directory is not private' で拒否すること（リンク先の任意の場所に書き込ませない）。
  it('refuses to publish through a symlinked session directory', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const outside = path.join(runtimeBaseDir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(path.dirname(store.sessionRoot), { recursive: true });
    await fs.symlink(outside, store.sessionRoot);

    await expect(
      store.publish('managed-input', Buffer.from('x', 'utf8')),
    ).rejects.toThrow(/resource directory is not private/);
  });

  it('refuses to publish through a symlinked resources directory', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const outside = path.join(runtimeBaseDir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.dirname(store.sessionRoot));

    await expect(
      store.publish('managed-input', Buffer.from('x', 'utf8')),
    ).rejects.toThrow(/resource directory is not private/);
  });

  it('refuses to publish through a symlinked kind directory', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const outside = path.join(runtimeBaseDir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(store.sessionRoot, { recursive: true });
    await fs.symlink(outside, path.join(store.sessionRoot, 'managed-input'));

    await expect(
      store.publish('managed-input', Buffer.from('x', 'utf8')),
    ).rejects.toThrow(/resource directory is not private/);
  });

  // 【補足】rename 後の同一性ガード: rename の行き先がすり替えでセッション外になった場合（一時的・持続的の両方）を
  // 検出して拒否すること。
  it('refuses a publish whose rename landed outside the session directory', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const outside = path.join(runtimeBaseDir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    renameRedirect.directory = outside;

    await expect(
      store.publish('managed-input', Buffer.from('x', 'utf8')),
    ).rejects.toThrow(/was not published inside its session directory/);
    expect(
      await fs.readdir(path.join(store.sessionRoot, 'managed-input')),
    ).toEqual([]);
  });

  it('refuses a publish whose kind directory is still swapped after the rename', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const outside = path.join(runtimeBaseDir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    renameSwap.outside = outside;

    await expect(
      store.publish('managed-input', Buffer.from('x', 'utf8')),
    ).rejects.toThrow(/was not published inside its session directory/);
  });

  // 【補足】2 回目以降の publish では、既に存在する祖先ディレクトリを再 fsync せず kind ディレクトリだけを
  // fsync すること（性能上の回帰防止）。
  it('syncs only the kind directory once the directories exist', async () => {
    const { store } = await createStore();
    await store.publish('managed-input', Buffer.from('warm', 'utf8'));
    directoryOpens.length = 0;

    await store.publish('managed-input', Buffer.from('steady', 'utf8'));

    expect(directoryOpens).toEqual([
      path.join(store.sessionRoot, 'managed-input'),
    ]);
  });

  // 【補足】read 側のシンボリックリンク対策: 末端ファイル・kind ディレクトリがリンクに置き換えられていたら拒否し、
  // openNoFollow のエラー（ELOOP・同一性検証不能）も記録エラー（ManagedSessionRecordError）に変換すること。
  // 'never opens a symlinked leaf' は、lstat の段階で弾き、リンクの末端を open すらしないことを確認する。
  it('refuses to read a resource replaced by a symlink', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const ref = await store.publish(
      'managed-input',
      Buffer.from('original', 'utf8'),
    );
    const outside = path.join(runtimeBaseDir, 'outside');
    await fs.writeFile(outside, 'original', 'utf8');
    await fs.unlink(path.join(store.sessionRoot, ref.kind, ref.resourceId));
    await fs.symlink(
      outside,
      path.join(store.sessionRoot, ref.kind, ref.resourceId),
    );

    await expect(store.read(ref)).rejects.toThrow(/is not a regular file/);
  });

  it('refuses to read through a symlinked kind directory', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const content = Buffer.from('outside copy', 'utf8');
    const ref = await store.publish('managed-input', content);
    const kindDir = path.join(store.sessionRoot, ref.kind);
    const outside = path.join(runtimeBaseDir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, ref.resourceId), content);
    await fs.rm(kindDir, { recursive: true, force: true });
    await fs.symlink(outside, kindDir);

    await expect(store.read(ref)).rejects.toThrow(
      /resource directory is not private/,
    );
  });

  it('maps an ELOOP from the no-follow open to a record error', async () => {
    const { store } = await createStore();
    const ref = await store.publish('managed-input', Buffer.from('x', 'utf8'));
    noFollowFault.error = Object.assign(new Error('ELOOP'), {
      code: 'ELOOP',
    });
    try {
      await expect(store.read(ref)).rejects.toThrow(/is not a regular file/);
    } finally {
      noFollowFault.error = null;
    }
  });

  it('maps an unverifiable identity to a record error', async () => {
    const { store } = await createStore();
    const ref = await store.publish('managed-input', Buffer.from('x', 'utf8'));
    noFollowFault.error = Object.assign(new Error('EUNVERIFIABLE'), {
      code: UNVERIFIABLE_IDENTITY_CODE,
    });
    try {
      await expect(store.read(ref)).rejects.toThrow(
        /could not be identity-verified/,
      );
    } finally {
      noFollowFault.error = null;
    }
  });

  it('never opens a symlinked leaf', async () => {
    const { store, runtimeBaseDir } = await createStore();
    const ref = await store.publish('managed-input', Buffer.from('x', 'utf8'));
    const outside = path.join(runtimeBaseDir, 'outside');
    await fs.writeFile(outside, 'x', 'utf8');
    const leaf = path.join(store.sessionRoot, ref.kind, ref.resourceId);
    await fs.unlink(leaf);
    await fs.symlink(outside, leaf);
    noFollowFault.calls = [];

    await expect(store.read(ref)).rejects.toThrow(/is not a regular file/);
    expect(noFollowFault.calls).not.toContain(leaf);
  });

  it('refuses a publish above the byte limit', async () => {
    const { store } = await createStore();
    const bytes = Buffer.alloc(
      MANAGED_SESSION_RESOURCE_LIMITS.maxResourceBytes + 1,
    );

    await expect(store.publish('managed-tool-outcome', bytes)).rejects.toThrow(
      /is the maximum/,
    );
  });

  it('accepts a publish exactly at the byte limit', async () => {
    const { store } = await createStore();
    const bytes = Buffer.alloc(
      MANAGED_SESSION_RESOURCE_LIMITS.maxResourceBytes,
    );
    const ref = await store.publish('managed-tool-outcome', bytes);
    expect(ref.byteLength).toBe(
      MANAGED_SESSION_RESOURCE_LIMITS.maxResourceBytes,
    );
  });
});

// 【補足】統合寄りのテスト: 入力内容を resource として publish し、LocalManagedSessionAuthority で
// submitInput（input.accepted イベントをジャーナルに記録）した後、ライターリースを解放して再オープン（コールド再起動）し、
// ジャーナルのイベントが持つ contentRef から新しいストアで元のプロンプトを読み戻せることを確認する。
// SessionWriterLease は 1 セッションに同時に 1 つの書き手しか存在しないことを保証する排他ロック。
describe('managed session input durability', () => {
  it('recovers the original prompt content after a cold reopen', async () => {
    const root = await createRoot();
    const runtimeBaseDir = path.join(root, 'runtime');
    const transcriptPath = path.join(root, 'chats', 'session-1.jsonl');
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });

    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    const prompt = Buffer.from('summarise the design docs', 'utf8');
    const contentRef = await store.publish('managed-input', prompt);
    const admissionRef = await store.publish(
      'managed-admission',
      Buffer.from('{"source":"web_shell"}', 'utf8'),
    );

    const definitionRef = await store.publish(
      'managed-definition',
      Buffer.from('{}', 'utf8'),
    );
    const rootSnapshotRef = await store.publish(
      'managed-root',
      Buffer.from('{}', 'utf8'),
    );

    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      create: { definitionRef, rootSnapshotRef, createdBy: 'daemon' },
    });
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: 'cmd-1',
        sessionKey,
        contentDigest: contentRef.digest,
      },
      {
        inputId: 'in-1',
        turnId: 'turn-1',
        source: 'web_shell',
        contentRef,
        deadline: null,
        admissionRef,
        wakeReason: 'input',
      },
    );
    await lease.release();

    // Cold reopen: nothing from the first authority survives in memory.
    // コールド再オープン: 最初の authority のものは何もメモリ上に残っていない。
    const reopenLease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    const reopened = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        reopenLease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
    });
    const accepted = reopened.readEvents()[0];
    expect(accepted.kind).toBe('input.accepted');

    const recoveredRef = accepted.payload[
      'contentRef'
    ] as unknown as ManagedSessionDurableRef;
    const recoveredStore = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    expect(await recoveredStore.read(recoveredRef)).toEqual(prompt);
    await reopenLease.release();
  });
});

describe('directory sync refusal', () => {
  // `syncDirectory` tolerates a refused directory fsync only on win32, and
  // only for the three codes the sibling stores carrying this identical guard
  // tolerate (`services/session-writer-lease.ts`, `serve/conversations/
  // standalone-deletion-journal.ts`). Neither premise was pinned before: a
  // real directory fsync succeeds on the Linux lane that gates this PR, so the
  // whole catch body never ran. Widening it is not harmless — `publish` would
  // resolve a ref whose rename was never persisted, the transaction would
  // record it, and the loss would surface much later as `read` reporting the
  // resource absent ("a failure, not a cache miss").
  //
  // 日本語
  // `syncDirectory` がディレクトリ fsync の拒否を許容するのは win32 の場合だけで、しかも同じガードを持つ
  // 兄弟ストア（`services/session-writer-lease.ts`、`serve/conversations/standalone-deletion-journal.ts`）が
  // 許容する 3 つのエラーコードに限られる。以前はどちらの前提もテストで固定されていなかった: この PR を
  // ゲートする Linux の CI レーンでは本物のディレクトリ fsync が成功するので、catch 節全体が一度も実行されて
  // いなかった。許容範囲を広げるのは無害ではない — `publish` は rename が永続化されていない ref を返し、
  // トランザクションはそれを記録し、その損失はずっと後になって `read` が resource が存在しないと報告する
  // 形で表面化する（「キャッシュミスではなく障害」）。
  // 【補足】withDirectorySyncRefusal は process.platform を一時的に偽装し、kind ディレクトリの fsync を
  // 指定コードで失敗させた状態で body を実行するヘルパー。finally で必ず元に戻す。
  async function withDirectorySyncRefusal<T>(
    platform: NodeJS.Platform,
    code: string,
    body: (context: {
      store: LocalManagedSessionResourceStore;
      failure: Error & NodeJS.ErrnoException;
    }) => Promise<T>,
  ): Promise<T> {
    const platformStub = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue(platform);
    const failure = Object.assign(new Error('directory sync refused'), {
      code,
    });
    directorySyncFault.error = failure;
    directorySyncFault.hits = [];
    try {
      const { store } = await createStore();
      // Arm the fault on the kind directory so it reaches the post-rename
      // sync; the ancestor syncs this change added must keep succeeding.
      // 障害を kind ディレクトリに仕掛け、rename 後の sync に届くようにする。この変更で追加された
      // 祖先ディレクトリの sync は成功し続けなければならない。
      directorySyncFault.target = path.join(store.sessionRoot, 'managed-input');
      return await body({ store, failure });
    } finally {
      // This file's `afterEach` does not restore mocks, so both the fault and
      // the platform stub are cleared here or they leak into every later case.
      // このファイルの `afterEach` はモックを元に戻さないので、障害設定とプラットフォームのスタブの両方を
      // ここで解除する。さもないと後続のすべてのケースに漏れ出す。
      directorySyncFault.error = null;
      directorySyncFault.target = null;
      directorySyncFault.hits = [];
      platformStub.mockRestore();
    }
  }

  // 【補足】win32 で EACCES / EINVAL / EPERM なら fsync 拒否を許容して publish・read が成功すること、
  // win32 でもそれ以外のコード（EIO）や、win32 以外での同じコードは握りつぶさずにそのエラーで失敗すること。
  it.each(['EACCES', 'EINVAL', 'EPERM'] as const)(
    'tolerates the win32 %s refusal and still round trips the bytes',
    async (code) => {
      await withDirectorySyncRefusal('win32', code, async ({ store }) => {
        const content = Buffer.from('bytes that outlive the refusal', 'utf8');
        const ref = await store.publish('managed-input', content);
        expect(ref.byteLength).toBe(content.byteLength);
        expect(directorySyncFault.hits).toContain(
          path.join(store.sessionRoot, 'managed-input'),
        );
        expect(await store.read(ref)).toEqual(content);
      });
    },
  );

  it('rejects a win32 refusal outside the tolerated codes', async () => {
    await withDirectorySyncRefusal(
      'win32',
      'EIO',
      async ({ store, failure }) => {
        await expect(
          store.publish('managed-input', Buffer.from('x', 'utf8')),
        ).rejects.toBe(failure);
      },
    );
  });

  it('does not swallow the same refusal off win32', async () => {
    await withDirectorySyncRefusal(
      'linux',
      'EPERM',
      async ({ store, failure }) => {
        await expect(
          store.publish('managed-input', Buffer.from('x', 'utf8')),
        ).rejects.toBe(failure);
      },
    );
  });
});

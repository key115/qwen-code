/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: conversation-workspace.ts（Live 会話用ルートディレクトリ
// 既定 ~/Documents/Qwen Code/Conversations と、その直下のセッションごとのプライベートディレクトリを
// 「同一性（device + inode）」で検証しながら安全に扱うクラス）の単体テスト。
// 本物の一時ディレクトリを使い、実際にリネーム・シンボリックリンク・権限変更を行ってすり替えを再現する。
// 大きく 2 系統を検証する:
// 1. Live 会話用: getRoot / revalidate / assertExactRoot / materializeConversationDirectory 等。
//    エラーは設定フラグ名（--conversations-dir / QWEN_CONVERSATIONS_DIR）を含むユーザー向けメッセージになる
// 2. standalone セッション用: prepare / inspect / ensure / stage / restore / remove 等。
//    エラーは ConversationDirectoryIdentityError（scope と reason を持つ）のまま返され、
//    呼び出し側 standalone-session-service.ts が分岐に使う
import { realpathSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertExactConversationRoot,
  ConversationWorkspace,
  getConversationRootPath,
  revalidateConversationRoot,
} from './conversation-workspace.js';
import { ConversationDirectoryIdentityError } from '../../utils/conversation-directory-identity.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// 【補足】モックの動作を各テストから切り替えるためのフラグ（vi.mock から参照するので vi.hoisted で作る）:
// - plantOnExpectedInspect: 最終の同一性再検査の直後に、ディレクトリへファイルを紛れ込ませる
// - enoentOnInspect: 次の同一性検査を 1 回だけ ENOENT（ディレクトリ消失）で失敗させる
const plantOnExpectedInspect = vi.hoisted(() => ({ armed: false }));
const enoentOnInspect = vi.hoisted(() => ({ armed: false }));

// 【補足】os.platform() を vi.fn で包み、テストごとに 'win32' を返させて Windows のパス規則を検証できるようにする。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, platform: vi.fn(actual.platform) };
});

// 【補足】同一性検査ユーティリティを部分モックし、inspectConversationDirectoryIdentity だけを差し替える。
// 通常は本物を呼ぶが、上記フラグが立っていれば「消失（ENOENT）」や「検査直後の割り込み書き込み」を注入する。
vi.mock(
  '../../utils/conversation-directory-identity.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../utils/conversation-directory-identity.js')
      >();
    return {
      ...actual,
      inspectConversationDirectoryIdentity: async (
        ...args: Parameters<typeof actual.inspectConversationDirectoryIdentity>
      ) => {
        if (enoentOnInspect.armed) {
          enoentOnInspect.armed = false;
          throw new actual.ConversationDirectoryIdentityError(
            'root',
            'io_error',
            Object.assign(new Error('root vanished'), { code: 'ENOENT' }),
          );
        }
        const identity = await actual.inspectConversationDirectoryIdentity(
          ...args,
        );
        // Arms only on the final re-inspection (the sole caller passing
        // `expected`): plants an entry into the child before the caller's
        // emptiness snapshot, so a stale readdir ordering is observable.
        // 最終の再検査（`expected` を渡す唯一の呼び出し）でのみ発動する: 呼び出し側が空かどうかを
        // 確認する前に子ディレクトリへエントリを置き、readdir の順序が古い（再検査より前）場合に検出できるようにする。
        if (plantOnExpectedInspect.armed && args[2] !== undefined && identity) {
          plantOnExpectedInspect.armed = false;
          await writeFile(join(identity.canonicalPath, 'planted.txt'), 'x');
        }
        return identity;
      },
    };
  },
);

// 【補足】各テストで作った一時ディレクトリを afterEach でまとめて削除する。
// os.platform のモックも mockReset() で本物の挙動に戻す。
const cleanup: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(os.platform).mockReset();
  await Promise.all(
    cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

// 【補足】ホームディレクトリ代わりの一時ディレクトリを作る。realpathSync.native で
// os.tmpdir() のシンボリックリンク（macOS の /var → /private/var 等）を先に解決しておくことで、
// 「正規化パス（canonicalPath）と一致するか」の比較がテスト環境に左右されないようにしている。
async function tempHome(): Promise<string> {
  const home = await mkdtemp(
    join(realpathSync.native(os.tmpdir()), 'qwen-live-home-'),
  );
  cleanup.push(home);
  return home;
}

describe('Live conversation workspace root', () => {
  // 【補足】明示指定のルート（末尾スペース付きの名前も有効）について:
  // 1. コンストラクタ時点ではディレクトリを作らない（遅延作成）
  // 2. セッション ID から決まる子ディレクトリ名は決定的（大文字小文字を区別しない）で、
  //    デーモン再起動（新しいインスタンス）後も同じディレクトリが再利用され、中のファイルも残る
  // 3. 明示指定時は既定ルート（~/Documents/...）を作らない
  it('uses an explicit root lazily and reuses its deterministic child after restart', async () => {
    const home = await tempHome();
    const rootPath = join(home, 'persistent files ');
    const workspace = new ConversationWorkspace({ homeDir: home, rootPath });
    expect(workspace.rootPath).toBe(rootPath);
    await expect(lstat(rootPath)).rejects.toMatchObject({ code: 'ENOENT' });

    const sessionId = '22345678-1234-4234-9234-123456789ABC';
    const child = await workspace.materializeConversationDirectory(sessionId);
    expect(dirname(child)).toBe(realpathSync.native(rootPath));
    await writeFile(join(child, 'persistent.txt'), 'kept');
    const restarted = new ConversationWorkspace({ rootPath });
    expect(
      await restarted.materializeConversationDirectory(sessionId.toLowerCase()),
    ).toBe(child);
    expect(
      await restarted.ensureStandaloneDirectory(sessionId.toLowerCase()),
    ).toMatchObject({
      status: 'ready',
      identity: { canonicalPath: child },
    });
    expect((await lstat(join(child, 'persistent.txt'))).isFile()).toBe(true);
    await expect(lstat(getConversationRootPath(home))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】空文字・空白・相対パス・チルダ（~ はシェルでしか展開されない）・NUL 文字入りなど、
  // 完全修飾の絶対パスでない明示ルートはコンストラクタで即エラーにし、既定ルートへ黙って切り替えない。
  // %j はテスト名に引数を JSON 形式で埋め込むプレースホルダー。
  it.each(['', ' ', 'relative/root', '~/conversations', '/root\0invalid'])(
    'rejects invalid explicit root %j without falling back',
    (rootPath) => {
      expect(() => new ConversationWorkspace({ rootPath })).toThrow(
        /QWEN_CONVERSATIONS_DIR.*fully qualified absolute path/,
      );
    },
  );

  // 【補足】os.platform() を 'win32' に偽装し、Windows 特有の不完全なパスを拒否することを検証:
  // 'C:relative'（ドライブのカレントディレクトリ依存）、'\rooted' や '/rooted'（現在のドライブ依存）、
  // '\\server'（UNC パスで共有名が無い）。
  it.each(['C:relative', '\\rooted', '/rooted', '\\\\server'])(
    'rejects Windows root %j that depends on the current drive or lacks a share',
    (rootPath) => {
      vi.mocked(os.platform).mockReturnValue('win32');
      expect(() => new ConversationWorkspace({ rootPath })).toThrow(
        /fully qualified absolute path/,
      );
    },
  );

  // 【補足】明示ルートがシンボリックリンク（Windows ではジャンクション）の場合、getRoot() 時に
  // 設定フラグ名を含むメッセージで拒否し、既定ルートへのフォールバックもしないことを検証する。
  it('keeps filesystem acceptance lazy and rejects an explicit symlink root', async () => {
    const home = await tempHome();
    const rootPath = join(home, 'configured');
    const target = join(home, 'target');
    await mkdir(target, { mode: 0o700 });
    await symlink(
      target,
      rootPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const workspace = new ConversationWorkspace({ homeDir: home, rootPath });
    await expect(workspace.getRoot()).rejects.toThrow(
      `Live conversation root ${JSON.stringify(rootPath)} must be a non-symlink directory; check --conversations-dir / QWEN_CONVERSATIONS_DIR.`,
    );
    await expect(lstat(getConversationRootPath(home))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】既定ルートは getRoot() で初めて作られ、同時呼び出しでも同じ同一性オブジェクトを共有すること、
  // device / inode が実ファイルの lstat と一致し、POSIX では他ユーザーの権限ビット（0o077）が 0 であることを検証。
  // inode が安全整数で表せない環境では 0（検証不能）として扱われる。
  it('lazily creates the injected default root with a private canonical identity', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const expected = join(home, 'Documents', 'Qwen Code', 'Conversations');

    expect(workspace.rootPath).toBe(expected);
    expect(getConversationRootPath(home)).toBe(expected);
    await expect(lstat(expected)).rejects.toMatchObject({ code: 'ENOENT' });

    const [first, second] = await Promise.all([
      workspace.getRoot(),
      workspace.getRoot(),
    ]);

    expect(first).toBe(second);
    expect(first.configuredRoot).toBe(expected);
    expect(first.canonicalRoot).toBe(realpathSync.native(expected));
    const stats = await lstat(expected);
    expect(stats.isDirectory()).toBe(true);
    expect(first).toMatchObject({
      device: stats.dev,
      inode: Number.isSafeInteger(stats.ino) && stats.ino > 0 ? stats.ino : 0,
    });
    if (process.platform !== 'win32') {
      expect(stats.mode & 0o077).toBe(0);
    }
  });

  // 【補足】不正なルートを 4 種類まとめて検証（POSIX のみ）:
  // 1. シンボリックリンク → 拒否。ただしリンクを消せば同じインスタンスで再試行して成功する（失敗をキャッシュしない）
  // 2. 普通のファイル → 拒否
  // 3. 0755（他ユーザーがアクセス可能）→「所有者だけがアクセスできる必要がある」で拒否
  // 4. 他ユーザー所有 → process.getuid を一時的に差し替えて「デーモンのユーザーと違う」状態を作り拒否
  // expect.soft は失敗しても即中断せず残りの検証を続けるアサーション。
  it('rejects symlink, non-directory, permissive, and foreign-owned roots', async () => {
    if (process.platform === 'win32') return;

    const symlinkHome = await tempHome();
    const symlinkRoot = getConversationRootPath(symlinkHome);
    await mkdir(join(symlinkHome, 'Documents', 'Qwen Code'), {
      recursive: true,
    });
    const target = join(symlinkHome, 'target');
    await mkdir(target, { mode: 0o700 });
    await symlink(target, symlinkRoot);
    const symlinkWorkspace = new ConversationWorkspace({
      homeDir: symlinkHome,
    });
    await expect(symlinkWorkspace.getRoot()).rejects.toThrow(/non-symlink/);
    await rm(symlinkRoot);
    expect((await symlinkWorkspace.getRoot()).configuredRoot).toBe(symlinkRoot);

    const fileHome = await tempHome();
    const fileRoot = getConversationRootPath(fileHome);
    await mkdir(join(fileHome, 'Documents', 'Qwen Code'), { recursive: true });
    await writeFile(fileRoot, 'not a directory');
    await expect(
      new ConversationWorkspace({ homeDir: fileHome }).getRoot(),
    ).rejects.toThrow(/non-symlink/);

    const permissiveHome = await tempHome();
    const permissiveRoot = getConversationRootPath(permissiveHome);
    await mkdir(permissiveRoot, { recursive: true, mode: 0o700 });
    await chmod(permissiveRoot, 0o755);
    await expect
      .soft(new ConversationWorkspace({ rootPath: permissiveRoot }).getRoot())
      .rejects.toThrow(
        `Live conversation root ${JSON.stringify(permissiveRoot)} must be accessible only to its owner; check --conversations-dir / QWEN_CONVERSATIONS_DIR.`,
      );

    const ownerHome = await tempHome();
    const ownerRoot = getConversationRootPath(ownerHome);
    const getuid = process.getuid;
    if (!getuid) return;
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      process,
      'getuid',
    );
    Object.defineProperty(process, 'getuid', {
      configurable: true,
      value: () => getuid() + 1,
    });
    try {
      await expect
        .soft(new ConversationWorkspace({ rootPath: ownerRoot }).getRoot())
        .rejects.toThrow(
          `Live conversation root ${JSON.stringify(ownerRoot)} must be owned by the daemon user; check --conversations-dir / QWEN_CONVERSATIONS_DIR.`,
        );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, 'getuid', originalDescriptor);
      } else {
        Reflect.deleteProperty(process, 'getuid');
      }
    }
  });

  // 【補足】revalidate() は問題が無ければ同じオブジェクトを返し、ルートが同名の別ディレクトリに
  // すり替えられたら（rename して作り直す）'identity changed' で拒否することを検証する。
  // inode を検証できない環境では後半を ctx.skip() でスキップする。
  it('revalidates both canonical identity and the configured path', async (ctx) => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const identity = await workspace.getRoot();

    // Both revalidations return the SAME object and skip the inode whenever
    // `inodeVerifiable` is false on both sides, so they hold on a host with
    // unverifiable inodes — gate them away and a mutant returning a fresh
    // object goes undetected there. Only the swap below needs a real inode.
    // 両方の再検証は同じオブジェクトを返し、`inodeVerifiable` が双方 false のときは inode 比較を省くので、
    // inode を検証できないホストでも成り立つ。これらまでスキップすると、そうした環境で
    // 「新しいオブジェクトを返す」誤った実装（ミュータント）を見逃してしまう。実 inode が必要なのは下のすり替えだけ。
    expect(await workspace.revalidate()).toBe(identity);
    expect(await revalidateConversationRoot(identity)).toBe(identity);

    if (!identity.inodeVerifiable) {
      ctx.skip();
      return;
    }

    await rename(identity.configuredRoot, `${identity.configuredRoot}-old`);
    await mkdir(identity.configuredRoot, { mode: 0o700 });

    await expect(workspace.revalidate()).rejects.toThrow(/identity changed/);
  });

  // 【補足】ルートがファイルに置き換えられた場合、Live 系 API はユーザー向けメッセージで、
  // standalone 系 API は ConversationDirectoryIdentityError（scope='root', reason='not_directory'）で
  // 失敗することを検証。2 系統でエラーの形が違うのは呼び出し側の扱いが違うため。
  it('identifies an invalid root during revalidation without changing standalone errors', async () => {
    const home = await tempHome();
    const rootPath = join(home, 'configured');
    const workspace = new ConversationWorkspace({ rootPath });
    const root = await workspace.getRoot();
    await rename(rootPath, `${rootPath}-old`);
    await writeFile(rootPath, 'not a directory');
    const message = `Live conversation root ${JSON.stringify(rootPath)} must be a non-symlink directory; check --conversations-dir / QWEN_CONVERSATIONS_DIR.`;

    await expect(revalidateConversationRoot(root)).rejects.toThrow(message);
    await expect(assertExactConversationRoot(root, rootPath)).rejects.toThrow(
      message,
    );
    await expect(
      workspace.inspectStandaloneDirectory('standalone'),
    ).rejects.toMatchObject({
      name: 'ConversationDirectoryIdentityError',
      scope: 'root',
      reason: 'not_directory',
    });
  });

  // 【補足】ルートが消えた場合、Live 系は元の ENOENT をそのまま投げ、standalone 系はすり替え時に
  // scope='root', reason='identity_changed' の識別エラーを返すことを検証する。
  it('preserves Live filesystem errors while standalone keeps root scope', async (ctx) => {
    const liveHome = await tempHome();
    const liveWorkspace = new ConversationWorkspace({ homeDir: liveHome });
    const liveRoot = await liveWorkspace.getRoot();
    await rm(liveRoot.configuredRoot, { recursive: true });
    await expect(liveWorkspace.revalidate()).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const standaloneHome = await tempHome();
    const standaloneWorkspace = new ConversationWorkspace({
      homeDir: standaloneHome,
    });
    const standaloneRoot = await standaloneWorkspace.getRoot();
    if (!standaloneRoot.inodeVerifiable) {
      ctx.skip();
      return;
    }
    await rename(
      standaloneRoot.configuredRoot,
      `${standaloneRoot.configuredRoot}-old`,
    );
    await mkdir(standaloneRoot.configuredRoot, { mode: 0o700 });
    await expect(
      standaloneWorkspace.inspectStandaloneDirectory('standalone'),
    ).rejects.toMatchObject({
      name: 'ConversationDirectoryIdentityError',
      scope: 'root',
      reason: 'identity_changed',
    });
  });

  // 【補足】assertExactRoot() は設定パスまたは正規化パスそのものだけを受け付け、
  // 子ディレクトリやシンボリックリンクの別名（alias）は拒否する。
  // ConversationRuntimeManager がランタイムの cwd が正確にルートであることを確かめるのに使う。
  it('accepts only the exact configured or canonical root identity', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const identity = await workspace.getRoot();
    const child = join(identity.canonicalRoot, 'child');
    await mkdir(child, { mode: 0o700 });

    expect(await workspace.assertExactRoot(identity.configuredRoot)).toBe(
      identity,
    );
    expect(
      await assertExactConversationRoot(identity, identity.canonicalRoot),
    ).toBe(identity);
    await expect(workspace.assertExactRoot(child)).rejects.toThrow(/exact/);

    const alias = join(home, 'conversation-alias');
    await symlink(identity.canonicalRoot, alias);
    await expect(workspace.assertExactRoot(alias)).rejects.toThrow(/exact/);
  });

  // 【補足】セッションごとにルート直下の子ディレクトリが 1 つ作られ、同じ ID なら同じパス（冪等）、
  // 別 ID なら別パス、POSIX では 0700 であることを検証する。
  it('materializes one private direct child per conversation session', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });

    const first = await workspace.materializeConversationDirectory('first');
    const same = await workspace.materializeConversationDirectory('first');
    const second = await workspace.materializeConversationDirectory('second');
    const root = await workspace.getRoot();

    expect(same).toBe(first);
    expect(second).not.toBe(first);
    expect(dirname(first)).toBe(root.canonicalRoot);
    expect(dirname(second)).toBe(root.canonicalRoot);
    if (process.platform !== 'win32') {
      expect((await lstat(first)).mode & 0o777).toBe(0o700);
      expect((await lstat(second)).mode & 0o777).toBe(0o700);
    }
  });

  // 【補足】子ディレクトリが外部へのシンボリックリンクにすり替えられた場合は拒否する
  // （会話の作業ディレクトリがルート外を指すのを防ぐ）。
  it('rejects a replaced conversation child symlink', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const child = await workspace.materializeConversationDirectory('replace');
    const outside = join(home, 'outside');
    await mkdir(outside, { mode: 0o700 });
    await rm(child, { recursive: true });
    await symlink(outside, child);

    await expect(
      workspace.materializeConversationDirectory('replace'),
    ).rejects.toThrow(/non-symlink/);
  });

  // 【補足】discardEmptyConversationDirectory() は空のディレクトリだけを削除して true を返し、
  // 既に無い・中身がある場合は false で何もしない（ユーザーのファイルを消さない）。
  it('discards only an empty expected conversation child', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const empty = await workspace.materializeConversationDirectory('empty');
    const occupied =
      await workspace.materializeConversationDirectory('occupied');
    await writeFile(join(occupied, 'keep.txt'), 'keep');

    await expect(
      workspace.discardEmptyConversationDirectory('empty'),
    ).resolves.toBe(true);
    await expect(lstat(empty)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      workspace.discardEmptyConversationDirectory('empty'),
    ).resolves.toBe(false);
    await expect(
      workspace.discardEmptyConversationDirectory('occupied'),
    ).resolves.toBe(false);
    expect((await lstat(occupied)).isDirectory()).toBe(true);
  });

  // 【補足】検査中にルートが消えた（ENOENT）場合は「既に破棄済み」として false を返し、例外にしない。
  // enoentOnInspect フラグでモックに 1 回だけ ENOENT を注入している。
  it('treats a root that vanishes mid-inspection as already discarded', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    await workspace.materializeConversationDirectory('empty-racy');

    enoentOnInspect.armed = true;
    try {
      await expect(
        workspace.discardEmptyConversationDirectory('empty-racy'),
      ).resolves.toBe(false);
    } finally {
      enoentOnInspect.armed = false;
    }
  });

  // 【補足】prepareStandaloneDirectory(): 新規なら created=true、既存の空ディレクトリなら再利用して created=false。
  // 中身があれば scope='child', reason='not_empty' で拒否し、そのディレクトリは消さずに残す。
  it('prepares only a new or reusable empty standalone child', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });

    const created = await workspace.prepareStandaloneDirectory('standalone');
    const reused = await workspace.prepareStandaloneDirectory('standalone');
    expect(created.created).toBe(true);
    expect(reused.created).toBe(false);
    expect(reused.identity).toEqual(created.identity);

    await writeFile(join(created.identity.canonicalPath, 'keep.txt'), 'keep');
    await expect(
      workspace.prepareStandaloneDirectory('standalone'),
    ).rejects.toMatchObject({
      name: 'ConversationDirectoryIdentityError',
      scope: 'child',
      reason: 'not_empty',
    });
    expect((await lstat(created.identity.canonicalPath)).isDirectory()).toBe(
      true,
    );
  });

  // 【補足】同一性の最終再検査「後」に中身が書き込まれた場合でも not_empty を検出できることを検証する。
  // 空かどうかの確認（readdir）を再検査の後で行う実装でなければ、この割り込みを見逃してしまう。
  it('rejects as not_empty when an entry appears during the final identity re-inspection', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });

    // The interposed inspect plants an entry after the identity verdict but
    // before the caller's readdir; only a post-inspect entries snapshot can
    // see it — the pre-inspect ordering resolves as empty here.
    // 割り込んだ inspect は、同一性の判定後・呼び出し側の readdir 前にエントリを置く。これを検出できるのは
    // 検査後に取った一覧（snapshot）だけで、検査前に一覧を取る順序だとここでは空と判定されてしまう。
    plantOnExpectedInspect.armed = true;
    try {
      await expect(
        workspace.prepareStandaloneDirectory('standalone'),
      ).rejects.toMatchObject({
        name: 'ConversationDirectoryIdentityError',
        scope: 'child',
        reason: 'not_empty',
      });
    } finally {
      plantOnExpectedInspect.armed = false;
    }
  });

  // Where permission bits do not bind (Windows, or root bypassing the
  // 0o000 chmod below via CAP_DAC_OVERRIDE), the EACCES guard this test
  // provokes never fires.
  // 権限ビットが効かない環境（Windows、または CAP_DAC_OVERRIDE で下の 0o000 chmod を無視できる root）では、
  // このテストが引き起こそうとする EACCES のガードが発動しないためスキップする。
  // 【補足】子ディレクトリを 0000 にして EACCES を起こし、エラーが scope='child', reason='io_error' になり、
  // メッセージにも JSON 化した内容にも実際のパスが含まれないこと（API 応答へのパス漏えい防止）を検証する。
  it.skipIf(!arePermissionBitsEnforced())(
    'sanitizes standalone child filesystem errors',
    async () => {
      const home = await tempHome();
      const workspace = new ConversationWorkspace({ homeDir: home });
      const prepared = await workspace.prepareStandaloneDirectory('standalone');
      await chmod(prepared.identity.canonicalPath, 0o000);
      try {
        const error = await workspace
          .prepareStandaloneDirectory('standalone')
          .catch((cause: unknown) => cause);
        expect(error).toMatchObject({
          name: 'ConversationDirectoryIdentityError',
          scope: 'child',
          reason: 'io_error',
        });
        expect((error as Error).message).not.toContain(
          prepared.identity.canonicalPath,
        );
        expect(JSON.stringify(error)).not.toContain(
          prepared.identity.canonicalPath,
        );
      } finally {
        await chmod(prepared.identity.canonicalPath, 0o700);
      }
    },
  );

  // 【補足】inspect → missing、ensure → created、期待同一性付き inspect → ready の正常な流れと、
  // 同名の別ディレクトリにすり替えた場合に compromised（reason='unexpected_identity'）を
  // 例外ではなく値として返すことを検証。inode が 0（検証不能）の環境では途中で終了する。
  it('inspects, creates, and rejects replaced standalone child identities', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });

    await expect(
      workspace.inspectStandaloneDirectory('standalone'),
    ).resolves.toEqual({ status: 'missing' });
    const created = await workspace.ensureStandaloneDirectory('standalone');
    expect(created.status).toBe('created');
    if (created.status !== 'created') throw new Error('expected creation');
    if (created.identity.inode === 0) return;

    await expect(
      workspace.inspectStandaloneDirectory('standalone', created.identity),
    ).resolves.toMatchObject({ status: 'ready' });

    // Keep the original inode alive under a sibling name so the replacement
    // cannot reuse it (ext4/overlayfs recycle freed inodes immediately).
    // 元の inode を兄弟名で生かしておき、置き換え側が同じ inode を再利用できないようにする
    // （ext4/overlayfs は解放された inode をすぐ再利用するため、そうしないとすり替えを検出できない）。
    const preserved = `${created.identity.canonicalPath}.preserved`;
    await rename(created.identity.canonicalPath, preserved);
    await mkdir(created.identity.canonicalPath, { mode: 0o700 });
    const compromised = await workspace.inspectStandaloneDirectory(
      'standalone',
      created.identity,
    );
    expect(compromised.status).toBe('compromised');
    if (compromised.status !== 'compromised') {
      throw new Error('expected compromised');
    }
    expect(compromised.error).toBeInstanceOf(
      ConversationDirectoryIdentityError,
    );
    expect(compromised.error.reason).toBe('unexpected_identity');
  });

  // 【補足】以前の同一性を知っているディレクトリが消えていた場合、ensure は作り直して status='recreated' を返す
  // （パスは同じ、inode は別）。呼び出し側はこれで「ユーザーのファイルが失われた可能性」を知ることができる。
  it('reports recreated only when a known identity vanished', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');
    // Keep the original inode alive under a sibling name so the replacement
    // cannot reuse it and accidentally satisfy the expected identity.
    // 元の inode を兄弟名で生かしておき、作り直したディレクトリが同じ inode を再利用して
    // たまたま期待同一性を満たしてしまうことを防ぐ。
    await rename(
      prepared.identity.canonicalPath,
      `${prepared.identity.canonicalPath}.preserved`,
    );

    const ensured = await workspace.ensureStandaloneDirectory(
      'standalone',
      prepared.identity,
    );
    expect(ensured.status).toBe('recreated');
    if (ensured.status !== 'recreated') throw new Error('expected recreate');
    expect(ensured.identity.canonicalPath).toBe(
      prepared.identity.canonicalPath,
    );
    if (prepared.identity.inode !== 0) {
      expect(ensured.identity.inode).not.toBe(prepared.identity.inode);
    }
  });

  // 【補足】ここから 5 つは ensureStandaloneDirectory() の競合（race）処理の検証。
  // inspectStandaloneDirectory を spyOn し、1 回目だけ 'missing' を返させることで
  // 「検査では無かったのに作成しようとしたら既に誰かが作っていた」状況を再現する。
  // このケースでは作成をやめて再検査し、その結果（ready）をそのまま返す（inspect は計 2 回）。
  it('returns the raced inspection when a concurrent creator wins the ensure race', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');

    const inspect = vi.spyOn(workspace, 'inspectStandaloneDirectory');
    inspect.mockResolvedValueOnce({ status: 'missing' });

    const ensured = await workspace.ensureStandaloneDirectory(
      'standalone',
      prepared.identity,
    );
    expect(ensured).toMatchObject({
      status: 'ready',
      identity: prepared.identity,
    });
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  // 【補足】作成が競合したのに再検査でも 'missing' のまま（ありえない状態）なら、
  // 期待同一性ありの場合は compromised（reason='identity_changed'）にする。
  it('reports compromised when the raced ensure inspection still finds nothing', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');

    vi.spyOn(workspace, 'inspectStandaloneDirectory').mockResolvedValue({
      status: 'missing',
    });

    const ensured = await workspace.ensureStandaloneDirectory(
      'standalone',
      prepared.identity,
    );
    expect(ensured.status).toBe('compromised');
    if (ensured.status !== 'compromised') {
      throw new Error('expected compromised');
    }
    expect(ensured.error).toBeInstanceOf(ConversationDirectoryIdentityError);
    expect(ensured.error.reason).toBe('identity_changed');
  });

  // 【補足】再検査が compromised を返した場合、その error オブジェクトを加工せずそのまま返すこと
  // （理由 'unexpected_identity' が 'identity_changed' に書き換わらないこと）を検証する。
  it('propagates a raced compromised inspection verbatim from the ensure race', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');

    const racedError = new ConversationDirectoryIdentityError(
      'child',
      'unexpected_identity',
    );
    const inspect = vi.spyOn(workspace, 'inspectStandaloneDirectory');
    inspect
      .mockResolvedValueOnce({ status: 'missing' })
      .mockResolvedValueOnce({ status: 'compromised', error: racedError });

    const ensured = await workspace.ensureStandaloneDirectory(
      'standalone',
      prepared.identity,
    );
    expect(ensured.status).toBe('compromised');
    if (ensured.status !== 'compromised') {
      throw new Error('expected compromised');
    }
    // A narrowed `raced.status === 'ready'` pass-through would instead
    // surface a fresh identity_changed here; the raced reason must survive.
    // `raced.status === 'ready'` だけを素通しする狭い実装だと、ここでは新たな identity_changed が出てしまう。
    // 競合した検査の理由（unexpected_identity）がそのまま残ることを確かめる。
    expect(ensured.error).toBe(racedError);
  });

  // 【補足】期待同一性を渡さない場合でも、作成競合時には再検査して ready を返すことを検証する。
  it('re-inspects a raced standalone directory even without an expected identity', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');

    const inspect = vi.spyOn(workspace, 'inspectStandaloneDirectory');
    inspect.mockResolvedValueOnce({ status: 'missing' });

    const ensured = await workspace.ensureStandaloneDirectory('standalone');
    expect(ensured).toMatchObject({
      status: 'ready',
      identity: prepared.identity,
    });
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  // 【補足】期待同一性なしでも、再検査の compromised（ここでは reason='wrong_mode'）がそのまま伝わることを検証。
  it('propagates a raced compromised verdict when no identity is expected', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    await workspace.prepareStandaloneDirectory('standalone');

    const racedError = new ConversationDirectoryIdentityError(
      'child',
      'wrong_mode',
    );
    const inspect = vi.spyOn(workspace, 'inspectStandaloneDirectory');
    inspect
      .mockResolvedValueOnce({ status: 'missing' })
      .mockResolvedValueOnce({ status: 'compromised', error: racedError });

    const ensured = await workspace.ensureStandaloneDirectory('standalone');
    expect(ensured.status).toBe('compromised');
    if (ensured.status !== 'compromised') {
      throw new Error('expected compromised');
    }
    expect(ensured.error).toBe(racedError);
  });

  // 【補足】削除の 2 段階処理の検証。stage（退避）でディレクトリは "<名前>.deleting" へ rename され、
  // device / inode は変わらない（＝同じ実体の移動であり、中身もそのまま）。
  // inspectStandaloneDeletionPaths は 'staged' を返し、restore で元の名前に戻すと中身（19 バイトのファイル）も残っている。
  // クラッシュ時は standalone-deletion-journal.ts の記録を元に、この restore か remove で後始末する。
  it('stages and restores the exact standalone directory identity', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');
    await writeFile(
      join(prepared.identity.canonicalPath, 'transient.txt'),
      'keep during staging',
    );

    const staged = await workspace.stageStandaloneDirectory(
      'standalone',
      prepared.identity,
    );

    expect(staged.name).toBe(`${prepared.identity.name}.deleting`);
    expect(staged.canonicalPath).toBe(
      `${prepared.identity.canonicalPath}.deleting`,
    );
    expect(staged).toMatchObject({
      storageSessionId: prepared.identity.storageSessionId,
      device: prepared.identity.device,
      inode: prepared.identity.inode,
    });
    await expect(
      workspace.inspectStandaloneDeletionPaths('standalone', prepared.identity),
    ).resolves.toMatchObject({ status: 'staged' });

    const restored = await workspace.restoreStagedStandaloneDirectory(
      'standalone',
      prepared.identity,
    );
    expect(restored).toMatchObject({
      name: prepared.identity.name,
      canonicalPath: prepared.identity.canonicalPath,
      device: prepared.identity.device,
      inode: prepared.identity.inode,
    });
    await expect(
      lstat(join(restored.canonicalPath, 'transient.txt')),
    ).resolves.toMatchObject({ size: 19 });
  });

  // 【補足】ジャーナルに保存された device / inode / inodeVerifiable から期待同一性を復元する処理の検証。
  // 整合していれば元の同一性と等しくなり、inode=0 なのに inodeVerifiable=true のような矛盾した値は拒否する
  // （改ざんされたジャーナルを信用しないため）。
  it('reconstructs only internally consistent deletion expectations', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');

    await expect(
      workspace.createStandaloneDeletionExpectation('standalone', {
        device: prepared.identity.device,
        inode: prepared.identity.inode,
        inodeVerifiable: prepared.identity.inode !== 0,
      }),
    ).resolves.toEqual(prepared.identity);
    await expect(
      workspace.createStandaloneDeletionExpectation('standalone', {
        device: prepared.identity.device,
        inode: 0,
        inodeVerifiable: true,
      }),
    ).rejects.toMatchObject({
      name: 'ConversationDirectoryIdentityError',
      reason: 'unexpected_identity',
    });
  });

  // 【補足】退避済み（.deleting）のディレクトリを、入れ子の中身ごと削除できること、
  // 親のルートディレクトリは消えないことを検証する。
  it('removes only a matching staged standalone directory', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');
    await mkdir(join(prepared.identity.canonicalPath, 'nested'), {
      mode: 0o700,
    });
    await writeFile(
      join(prepared.identity.canonicalPath, 'nested', 'remove.txt'),
      'remove',
    );
    const staged = await workspace.stageStandaloneDirectory(
      'standalone',
      prepared.identity,
    );

    await workspace.removeStagedStandaloneDirectory(
      'standalone',
      prepared.identity,
    );

    await expect(lstat(staged.canonicalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(
      (await lstat((await workspace.getRoot()).canonicalRoot)).isDirectory(),
    ).toBe(true);
  });

  // 【補足】confirmStandaloneRootDurability() はルートディレクトリを fsync して rename/unlink を永続化する。
  // FileHandle のプロトタイプの sync を spyOn で 1 回だけ失敗（EIO）させ、そのエラーが握りつぶされず
  // 呼び出し元へ伝わることを検証する。プロトタイプを差し替えるのは、実装内部で開かれるハンドルにも効かせるため。
  it('surfaces root directory sync failures', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const root = await workspace.getRoot();
    const probe = await open(root.canonicalRoot, 'r');
    const prototype = Object.getPrototypeOf(probe) as {
      sync(): Promise<void>;
    };
    await probe.close();
    const syncError = Object.assign(new Error('root sync failed'), {
      code: 'EIO',
    });
    vi.spyOn(prototype, 'sync').mockRejectedValueOnce(syncError);

    await expect(workspace.confirmStandaloneRootDurability(root)).rejects.toBe(
      syncError,
    );
  });

  // 【補足】記録時と inodeVerifiable の値が変わったルート同一性は拒否する（検証条件を下げる方向の改ざんを防ぐ）。
  it('rejects a root whose inode verifiability changed', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const root = await workspace.getRoot();
    const changedRoot = root.inodeVerifiable
      ? { ...root, inode: 0, inodeVerifiable: false }
      : { ...root, inode: 1, inodeVerifiable: true };

    await expect(
      workspace.confirmStandaloneRootDurability(changedRoot),
    ).rejects.toBeInstanceOf(ConversationDirectoryIdentityError);
  });

  // 【補足】Windows ではディレクトリ fsync が未対応のため省略されるが、その手前の stat 失敗（EACCES）まで
  // 「未対応だから無視」と扱ってはいけない。process.platform を 'win32' に偽装し、stat のエラーが伝わることを検証。
  it('does not treat root inspection failures as unsupported Windows sync', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const root = await workspace.getRoot();
    const probe = await open(root.canonicalRoot, 'r');
    const prototype = Object.getPrototypeOf(probe) as {
      stat(): ReturnType<typeof probe.stat>;
    };
    await probe.close();
    const statError = Object.assign(new Error('root stat failed'), {
      code: 'EACCES',
    });
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(prototype, 'stat').mockRejectedValueOnce(statError);

    await expect(workspace.confirmStandaloneRootDurability(root)).rejects.toBe(
      statError,
    );
  });

  // 【補足】通常名と ".deleting" 名の両方が存在するのは異常な状態なので、どちらかを選ばず compromised にする（fail closed）。
  it('fails closed when both normal and staged deletion paths exist', async () => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');
    await mkdir(`${prepared.identity.canonicalPath}.deleting`, { mode: 0o700 });

    const inspected = await workspace.inspectStandaloneDeletionPaths(
      'standalone',
      prepared.identity,
    );

    expect(inspected.status).toBe('compromised');
    if (inspected.status !== 'compromised') {
      throw new Error('expected compromised');
    }
    expect(inspected.error.reason).toBe('unexpected_identity');
  });

  // 【補足】退避（stage）しようとしたディレクトリが同名の別ディレクトリにすり替えられていたら、
  // rename せず 'unexpected_identity' で拒否する。別物を削除対象にしてしまうのを防ぐため。
  it('rejects a replacement directory during deletion staging', async (ctx) => {
    const home = await tempHome();
    const workspace = new ConversationWorkspace({ homeDir: home });
    const prepared = await workspace.prepareStandaloneDirectory('standalone');
    if (prepared.identity.inode === 0) {
      ctx.skip();
      return;
    }
    await rename(
      prepared.identity.canonicalPath,
      `${prepared.identity.canonicalPath}.preserved`,
    );
    await mkdir(prepared.identity.canonicalPath, { mode: 0o700 });

    await expect(
      workspace.stageStandaloneDirectory('standalone', prepared.identity),
    ).rejects.toMatchObject({
      name: 'ConversationDirectoryIdentityError',
      reason: 'unexpected_identity',
    });
  });
});

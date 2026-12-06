/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync, type Stats } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConversationDirectoryIdentityError,
  createConversationRootIdentity,
  getConversationDirectoryName,
  inspectConversationDirectoryIdentity,
  materializeConversationDirectoryIdentity,
  revalidateConversationRootIdentity,
} from './conversation-directory-identity.js';

// 【補足】このファイルの役割: conversation-directory-identity.ts の単体テスト。
// 本体は `qwen serve` の会話（Conversations）機能で、会話ごとの作業ディレクトリ
// （ルート配下の `conversation-<sha256>` という子ディレクトリ）を作成・検証する
// （主な利用元: serve/conversations/conversation-workspace.ts）。
// ディレクトリの「同一性（identity）」をデバイス番号 + inode 番号で記録し、後で検証するときに
// 「同じパスだが別物に置き換えられた」「シンボリックリンクにすり替えられた」「権限が緩められた」などを検出する。
// 検証と利用の間にファイルを差し替える TOCTOU（time-of-check to time-of-use）攻撃を防ぐのが目的。
// テストでは実ファイルシステム上に一時ルートを作り、fs 関数をスパイして処理の途中に差し替えを割り込ませる。

// fs-interception seam: lets a test commit a rename exactly between two fs
// calls inside the module under test.
//
// 日本語
// ファイルシステム操作を差し替え、テスト対象モジュール内の 2 つの呼び出しの
// ちょうど間で名前変更を確定できるようにする。
vi.mock('node:fs/promises', { spy: true });

// 【補足】`{ spy: true }` は実装を保ったまま全関数をスパイにする指定。普段は本物の fs として動き、
// 特定のテストだけ mockImplementation で振る舞いを変えられる。差し替えた実装の中から本物を呼ぶために、
// vi.importActual で元のモジュールを別途取得しておく（トップレベル await は ESM なので使える）。
const realFsPromises =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

// 【補足】テストで作った一時ディレクトリの一覧。afterEach でまとめて削除する。
const cleanup: string[] = [];

// 【補足】本体の normalizedInode() と同じ規則の期待値計算用: 0 や安全な整数範囲外の inode は
// 同一性の証明に使えないため 0 として扱う。
const normalizedInode = (inode: number): number =>
  Number.isSafeInteger(inode) && inode > 0 ? inode : 0;

afterEach(async () => {
  await Promise.all(
    cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

// 【補足】一時ディレクトリの下に Conversations ルートを作り、その同一性（ConversationRootIdentity）を返すヘルパー。
// tmpdir を realpathSync.native で正規化するのは、macOS の /tmp のようなリンク経由のパスで正規パス比較がずれないため。
async function tempRoot() {
  const base = await mkdtemp(
    join(realpathSync.native(tmpdir()), 'qwen-conversation-identity-'),
  );
  cleanup.push(base);
  const configuredRoot = join(base, 'Conversations');
  return {
    base,
    root: await createConversationRootIdentity(configuredRoot),
  };
}

describe('conversation directory identity', () => {
  // 【補足】セッション ID から子ディレクトリ名を SHA-256 で決定的に導出する。
  // 大文字小文字の違いは別名になり、空の ID は例外になることを確認する。
  // ID をそのままパスに使わないのは、`../` などを含む ID でルートの外に出られないようにするため【推測】。
  it('derives a deterministic case-sensitive child name', () => {
    expect(getConversationDirectoryName('session-a')).toMatch(
      /^conversation-[a-f0-9]{64}$/,
    );
    expect(getConversationDirectoryName('session-a')).toBe(
      getConversationDirectoryName('session-a'),
    );
    expect(getConversationDirectoryName('SESSION-A')).not.toBe(
      getConversationDirectoryName('session-a'),
    );
    expect(() => getConversationDirectoryName('')).toThrowError(
      ConversationDirectoryIdentityError,
    );
  });

  // 【補足】エラークラスの cause プロパティは、指定したときだけ存在し、どちらの場合も列挙されない
  // （Object.keys に出ない）ことを確認する。JSON 化やログ出力で `cause: undefined` が混ざらないようにするため。
  it('exposes an error cause only when one was provided', () => {
    const bare = new ConversationDirectoryIdentityError('child', 'not_empty');
    expect('cause' in bare).toBe(false);
    expect(Object.keys(bare)).not.toContain('cause');

    const cause = new Error('boom');
    const wrapped = new ConversationDirectoryIdentityError(
      'child',
      'io_error',
      cause,
    );
    expect(wrapped.cause).toBe(cause);
    expect('cause' in wrapped).toBe(true);
    expect(Object.keys(wrapped)).not.toContain('cause');
  });

  it('pins root and direct-child device and inode identity', async () => {
    const { root } = await tempRoot();
    const result = await materializeConversationDirectoryIdentity(
      root,
      'session-a',
    );
    const stats = await lstat(result.identity.canonicalPath);

    expect(result.created).toBe(true);
    expect(result.identity).toMatchObject({
      root,
      storageSessionId: 'session-a',
      name: getConversationDirectoryName('session-a'),
      device: stats.dev,
      inode: normalizedInode(stats.ino),
    });
    await expect(
      inspectConversationDirectoryIdentity(root, 'session-a', result.identity),
    ).resolves.toEqual(result.identity);
  });

  it('reports a missing child without guessing an identity', async () => {
    const { root } = await tempRoot();

    await expect(
      inspectConversationDirectoryIdentity(root, 'missing'),
    ).resolves.toBeUndefined();
  });

  it('reports a child deleted between the lstat and the realpath as missing', async () => {
    const { root } = await tempRoot();
    const created = await materializeConversationDirectoryIdentity(
      root,
      'vanish',
    );

    const realRealpath = realFsPromises.realpath;
    vi.mocked(realpath).mockImplementation((async (path: string) => {
      if (path.endsWith(created.identity.name)) {
        await rm(created.identity.canonicalPath, { recursive: true });
      }
      return realRealpath(path);
    }) as unknown as typeof realpath);
    try {
      await expect(
        inspectConversationDirectoryIdentity(root, 'vanish'),
      ).resolves.toBeUndefined();
    } finally {
      vi.mocked(realpath).mockRestore();
    }
  });

  it('rejects same-path replacement against an expected identity', async () => {
    const { root } = await tempRoot();
    const original = await materializeConversationDirectoryIdentity(
      root,
      'replace',
    );
    if (original.identity.inode === 0) return;
    // Keep the original inode alive under a sibling name so the replacement
    // cannot reuse it (ext4/overlayfs recycle freed inodes immediately).
    //
    // 日本語
    // 元の inode を同じ階層の別名で残して、置き換え先が再利用できないようにする。
    // ext4 と overlayfs は、解放済みの inode をすぐ再利用するため。
    const preserved = `${original.identity.canonicalPath}.preserved`;
    await rename(original.identity.canonicalPath, preserved);
    await mkdir(original.identity.canonicalPath, { mode: 0o700 });

    await expect(
      inspectConversationDirectoryIdentity(root, 'replace', original.identity),
    ).rejects.toMatchObject({
      scope: 'child',
      reason: 'unexpected_identity',
    });
  });

  it('does not follow a replacement symlink', async () => {
    const { base, root } = await tempRoot();
    const original = await materializeConversationDirectoryIdentity(
      root,
      'replace',
    );
    const outside = join(base, 'outside');
    await mkdir(outside, { mode: 0o700 });
    await rm(original.identity.canonicalPath, { recursive: true });
    await symlink(outside, original.identity.canonicalPath);

    await expect(
      inspectConversationDirectoryIdentity(root, 'replace'),
    ).rejects.toMatchObject({ scope: 'child', reason: 'not_directory' });
  });

  it('rejects permissive existing children without changing their mode', async () => {
    if (process.platform === 'win32') return;
    const { root } = await tempRoot();
    const original = await materializeConversationDirectoryIdentity(
      root,
      'permissive',
    );
    await chmod(original.identity.canonicalPath, 0o755);

    await expect(
      inspectConversationDirectoryIdentity(root, 'permissive'),
    ).rejects.toMatchObject({ scope: 'child', reason: 'wrong_mode' });
    expect((await lstat(original.identity.canonicalPath)).mode & 0o777).toBe(
      0o755,
    );
  });

  it('rejects a replaced root identity', async () => {
    const { root } = await tempRoot();
    if (!root.inodeVerifiable) return;
    await rename(root.configuredRoot, `${root.configuredRoot}-old`);
    await mkdir(root.configuredRoot, { mode: 0o700 });

    await expect(
      revalidateConversationRootIdentity(root),
    ).rejects.toMatchObject({ scope: 'root', reason: 'identity_changed' });
  });

  it('rejects a root swap committed during child inspection', async () => {
    const { root } = await tempRoot();
    const created = await materializeConversationDirectoryIdentity(
      root,
      'swapme',
    );
    if (!root.inodeVerifiable) return;

    // Fire after the child's post-realpath stat, before the trailing root
    // revalidation: rename the validated root aside and recreate it empty.
    //
    // 日本語
    // 子に対する realpath 後の stat と、最後にルートを再検証する処理との間で実行する。
    // 検証済みのルートを別名に移し、元のパスに空のルートを作り直す。
    const realLstat = realFsPromises.lstat;
    let hits = 0;
    vi.mocked(lstat).mockImplementation((async (path: string) => {
      const stats = (await realLstat(path)) as Stats;
      if (path.endsWith(created.identity.name) && ++hits === 2) {
        await rename(root.configuredRoot, `${root.configuredRoot}-old`);
        await mkdir(root.configuredRoot, { mode: 0o700 });
      }
      return stats;
    }) as unknown as typeof lstat);
    try {
      await expect(
        inspectConversationDirectoryIdentity(root, 'swapme'),
      ).rejects.toMatchObject({ scope: 'root', reason: 'identity_changed' });
    } finally {
      vi.mocked(lstat).mockRestore();
    }
  });

  it.each([0, Number.MAX_SAFE_INTEGER + 1])(
    'degrades instead of comparing an unverifiable inode value %s',
    async (inode) => {
      const { base } = await tempRoot();
      const configuredRoot = join(base, 'Inodeless');
      const realLstat = realFsPromises.lstat;
      vi.mocked(lstat).mockImplementation((async (path: string) => {
        const stats = (await realLstat(path)) as Stats;
        return {
          ...stats,
          ino: inode,
          isDirectory: () => stats.isDirectory(),
          isSymbolicLink: () => stats.isSymbolicLink(),
        } as Stats;
      }) as unknown as typeof lstat);
      try {
        const root = await createConversationRootIdentity(configuredRoot);
        expect(root).toMatchObject({ inode: 0, inodeVerifiable: false });
        await expect(
          revalidateConversationRootIdentity(root),
        ).resolves.toMatchObject({ inode: 0, inodeVerifiable: false });
        const created = await materializeConversationDirectoryIdentity(
          root,
          'inodeless',
        );
        expect(created.identity).toMatchObject({
          name: getConversationDirectoryName('inodeless'),
          inode: 0,
        });
      } finally {
        vi.mocked(lstat).mockRestore();
      }
    },
  );

  it('still requires matching inodes when the filesystem reports them', async () => {
    const { root } = await tempRoot();
    if (!root.inodeVerifiable) return;
    expect(root.inodeVerifiable).toBe(true);
    await rename(root.configuredRoot, `${root.configuredRoot}-old`);
    await mkdir(root.configuredRoot, { mode: 0o700 });

    await expect(
      revalidateConversationRootIdentity(root),
    ).rejects.toMatchObject({ scope: 'root', reason: 'identity_changed' });
  });
});

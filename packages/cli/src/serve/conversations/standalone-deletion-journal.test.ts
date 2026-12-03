/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: standalone-deletion-journal.ts（standalone 会話セッションの削除を
// クラッシュ安全に行うための先行書き込みジャーナル: prepared → staged → clear の 2 段階記録）の単体テスト。
// 本物の一時ディレクトリ上で ConversationWorkspace と StandaloneDeletionJournal を動かし、
// node:fs/promises の open / lstat だけをラップして「fsync の失敗」「途中でのディレクトリすり替え」
// 「64 ビット inode（NTFS）環境」などを再現する。
// 主な検証観点:
// 1. レコードの書き込み・読み込み・削除と、ファイル 0600 / ディレクトリ 0700 の権限
// 2. ジャーナルディレクトリやその親がすり替えられたら、どの操作も 'compromised' で拒否し、何も作り直さない
// 3. ディレクトリの fsync が確認できるまでは「記録が残っている」扱いを続ける（クラッシュ時の整合性）
// 4. レコードは不変（immutable）で、上書きや矛盾する staged は拒否される
import * as fs from 'node:fs/promises';
import type { PathLike } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConversationDirectoryName } from '../../utils/conversation-directory-identity.js';
import { ConversationWorkspace } from './conversation-workspace.js';
import {
  StandaloneDeletionJournal,
  StandaloneDeletionJournalError,
  type StandaloneDeletionRecordV2,
} from './standalone-deletion-journal.js';

// 【補足】vi.mock のファクトリから参照する共有オブジェクト（巻き上げのため vi.hoisted で作る）。
// openMock は fs.open の差し替え用で、各テストが mockImplementation で一時的に挙動を変えられる。
const { openMock, bigInodeVolume } = vi.hoisted(() => ({
  openMock: vi.fn(),
  // Lets a test pose as a volume whose 64-bit file ids exceed the JS
  // safe-integer range (NTFS): while enabled, every lstat and every
  // directory-handle stat reports the real inode lifted above 2^60, in
  // whichever representation the caller asked for. The lift preserves
  // distinctness, so a physically replaced tree still reports a different
  // id; the number form rounds into the unsafe range, which is the
  // pre-#11848 failure shape.
  // テストから「64 ビットのファイル ID が JS の安全整数範囲を超えるボリューム（NTFS）」のふりをするためのスイッチ。
  // 有効な間は、すべての lstat とディレクトリハンドルの stat が、本物の inode に 2^60 を足した値を
  // 呼び出し側が求めた表現（number か bigint）で返す。足し上げても値の区別は保たれるので、
  // 物理的にすり替えたディレクトリは依然として別の ID になる。number 表現では安全でない範囲に丸められ、
  // これが #11848 修正前の不具合の形（ID が丸められて区別できなくなる）を再現する。
  bigInodeVolume: { enabled: false },
}));
// 【補足】node:fs/promises を部分モックする。open と lstat だけを差し替え、それ以外は本物のまま:
// - poseStats: bigInodeVolume.enabled のとき stats.ino を 2^60 以上へ持ち上げる（NTFS の巨大な ID を模擬）
// - open: 本物で開いたハンドルの stat をラップし、同じ持ち上げを行う
// - lstat: 本物の結果に同じ持ち上げを行う
// `2n ** 60n` の `n` 接尾辞は BigInt リテラル（任意精度整数。Java の BigInteger に相当）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const poseStats = (
    stats: { ino: number | bigint },
    bigint: boolean,
  ): void => {
    if (!bigInodeVolume.enabled) return;
    stats.ino = bigint
      ? 2n ** 60n + BigInt(stats.ino)
      : Number(2n ** 60n + BigInt(stats.ino));
  };
  openMock.mockImplementation(
    async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const stat = handle.stat.bind(handle);
      // Forward the stat options through, as the statSync mocks in
      // no-follow-open.test.ts and session-writer-lease.test.ts do: the
      // journal stats directory handles with `{ bigint: true }`, and a
      // wrapper that dropped the options bag would silently un-ask the
      // exact id the fix relies on.
      // no-follow-open.test.ts や session-writer-lease.test.ts の statSync モックと同様に、stat のオプションを
      // そのまま転送する。ジャーナルはディレクトリハンドルを `{ bigint: true }` で stat するので、
      // オプションを捨てるラッパーだと、修正が頼りにしている正確な ID の要求を黙って取り消してしまう。
      handle.stat = (async (options?: { bigint?: boolean }) => {
        const bigint = options?.bigint === true;
        const stats = await (bigint ? stat({ bigint: true }) : stat());
        poseStats(stats as { ino: number | bigint }, bigint);
        return stats;
      }) as typeof handle.stat;
      return handle;
    },
  );
  const lstat = (async (filePath: PathLike, options?: { bigint?: boolean }) => {
    const bigint = options?.bigint === true;
    const stats = await (bigint
      ? actual.lstat(filePath, { bigint: true })
      : actual.lstat(filePath));
    poseStats(stats as { ino: number | bigint }, bigint);
    return stats;
  }) as typeof actual.lstat;
  return { ...actual, open: openMock, lstat };
});

// 【補足】テスト用のセッション ID（UUID 形式）。ジャーナルファイル名 delete-<UUID>.<phase>.json の一部になる。
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('StandaloneDeletionJournal', () => {
  let homeDir: string;
  let stableBaseDir: string;
  let ownerDirectory: string;
  let workspace: ConversationWorkspace;
  let journal: StandaloneDeletionJournal;

  // 【補足】各テストごとに新しい一時ホームを作り、<home>/.qwen/conversations（ジャーナルの親、0700）を用意する。
  // umask の影響で mkdir の mode どおりにならない場合があるので、POSIX では chmod で 0700 を明示する。
  beforeEach(async () => {
    homeDir = await fs.mkdtemp(path.join(tmpdir(), 'qwen-deletion-journal-'));
    stableBaseDir = path.join(homeDir, '.qwen');
    ownerDirectory = path.join(stableBaseDir, 'conversations');
    await fs.mkdir(ownerDirectory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await fs.chmod(ownerDirectory, 0o700);
    }
    workspace = new ConversationWorkspace({ homeDir });
    journal = new StandaloneDeletionJournal(stableBaseDir);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  // 【補足】ジャーナルファイルの期待パス: <home>/.qwen/conversations/deletions/delete-<UUID>.<phase>.json
  const journalPath = (phase: 'prepared' | 'staged') =>
    path.join(
      ownerDirectory,
      'deletions',
      `delete-${SESSION_ID}.${phase}.json`,
    );

  // 【補足】V2 形式のジャーナルレコードを作るヘルパー。root には実際のルートディレクトリの同一性を入れ、
  // transcriptParent（会話ログの親ディレクトリ）はダミー値。directory は既定で「ディレクトリ無し（absent）」。
  // storageSessionId を大文字にしているのは、大文字小文字の違いを許容して扱えるかも併せて確かめるため【推測】。
  const makeRecord = async (
    phase: 'prepared' | 'staged',
    directory: StandaloneDeletionRecordV2['directory'] = { kind: 'absent' },
  ): Promise<StandaloneDeletionRecordV2> => {
    const root = await workspace.getRoot();
    return {
      version: 2,
      phase,
      sessionId: SESSION_ID,
      storageSessionId: SESSION_ID.toUpperCase(),
      transcriptLocation: 'active',
      transcriptParent: {
        device: 11,
        inode: 12,
        inodeVerifiable: true,
      },
      root: {
        canonicalPath: root.canonicalRoot,
        device: root.device,
        inode: root.inode,
        inodeVerifiable: root.inodeVerifiable,
      },
      directory,
    };
  };

  // 【補足】基本動作: prepared レコードを書いて読み戻せること、hasRecord が true になること、
  // POSIX ではファイル 0600・ディレクトリ 0700（他ユーザーから読めない）であることを検証する。
  it('writes and reads an owner-only prepared record', async () => {
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');

    await journal.writePrepared(record, root);

    await expect(journal.read(SESSION_ID, root)).resolves.toEqual({
      prepared: record,
    });
    await expect(journal.hasRecord(SESSION_ID)).resolves.toBe(true);
    if (process.platform !== 'win32') {
      expect((await fs.stat(journalPath('prepared'))).mode & 0o777).toBe(0o600);
      expect(
        (await fs.stat(path.dirname(journalPath('prepared')))).mode & 0o777,
      ).toBe(0o700);
    }
  });

  // 【補足】conversations ディレクトリが無くても、ジャーナルは自分で作成して動く（所有者ファイル runtime-owner.json は作らない）。
  // また ~/.qwen 自体が過去のバージョンで 0755 で作られていても受け入れる（既存ユーザー環境との互換性）。
  // ジャーナル用の conversations ディレクトリは 0700 で作られる。
  it('bootstraps its state parent without an owner and accepts a historical 0755 base', async () => {
    await fs.rmdir(ownerDirectory);
    if (process.platform !== 'win32') await fs.chmod(stableBaseDir, 0o755);
    const root = await workspace.getRoot();
    await expect(journal.listSessionIds()).resolves.toEqual([]);
    await journal.writePrepared(await makeRecord('prepared'), root);
    await expect(
      fs.lstat(path.join(ownerDirectory, 'runtime-owner.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(journal.hasRecord(SESSION_ID)).resolves.toBe(true);
    if (process.platform !== 'win32') {
      expect((await fs.stat(stableBaseDir)).mode & 0o777).toBe(0o755);
      expect((await fs.stat(ownerDirectory)).mode & 0o777).toBe(0o700);
    }
  });

  // 【補足】一度観測したジャーナルの親ディレクトリが後から消えた場合、5 種類すべての操作が 'compromised' で拒否され、
  // ディレクトリを勝手に作り直さないことを検証する（作り直すと、すり替えに気付けなくなるため）。
  it('rejects a vanished previously observed state directory without recreating it', async () => {
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');
    await journal.writePrepared(record, root);
    await journal.clear(SESSION_ID, root);
    await fs.rmdir(path.join(ownerDirectory, 'deletions'));
    await fs.rmdir(ownerDirectory);

    for (const operation of [
      () => journal.hasRecord(SESSION_ID),
      () => journal.listSessionIds(),
      () => journal.read(SESSION_ID, root),
      () => journal.clear(SESSION_ID, root),
      () => journal.writePrepared(record, root),
    ]) {
      await expect(operation()).rejects.toMatchObject({
        reason: 'compromised',
      });
      await expect(fs.lstat(ownerDirectory)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  });

  // The regression witness for #11848, now running on every platform. It
  // was gated off on win32 because the gate's red was witnessing a real
  // production gap, not a portability artifact: `sameDirectoryIdentity`
  // compared EQUAL for a complete private replacement of the journal tree
  // when `inodeVerifiable` was false on both sides, so on NTFS the swap
  // detection was inert and `hasRecord` answered `false` over an
  // attacker-created empty tree instead of rejecting with `reason:
  // 'compromised'` (measured on two independent Windows self-hosted arms at
  // the base of #11787: `25 tests | 5 failed`, `promise resolved "false"
  // instead of rejecting`). The root cause was `fs.lstat(directory)` in
  // `standalone-deletion-journal.ts` asking for a number-backed `Stats`,
  // which rounds a 64-bit NTFS file index; the `{ bigint: true }`
  // conversion keeps the id exact, and is what let the win32 gate come off.
  //
  // 日本語
  // #11848 の回帰テスト（regression witness）で、現在は全プラットフォームで実行される。以前は win32 で
  // スキップされていたが、そこで失敗していたのは移植性の問題ではなく本番の実際の欠陥を示していた:
  // `inodeVerifiable` が双方 false のとき、`sameDirectoryIdentity` はジャーナルのツリーを丸ごと
  // 別のプライベートなツリーにすり替えても「等しい」と判定していた。そのため NTFS ではすり替え検出が無効で、
  // 攻撃者が作った空のツリーに対して `hasRecord` が `reason: 'compromised'` で拒否せず `false` を返していた
  // （#11787 の基点で、独立した 2 つの Windows セルフホスト環境で計測: `25 tests | 5 failed`、
  // `promise resolved "false" instead of rejecting`）。根本原因は `standalone-deletion-journal.ts` の
  // `fs.lstat(directory)` が number 型の `Stats` を要求していたことで、64 ビットの NTFS ファイルインデックスが
  // 丸められていた。`{ bigint: true }` への変更で ID が正確に保たれ、win32 のスキップを外せるようになった。
  // 【補足】検証手順: 1. prepared を書く 2. 親ディレクトリ（'base' = ~/.qwen 相当、'state' = conversations）を
  // 退避して、同じ構造・同じ権限（0700・自ユーザー所有）の空ツリーを作り直す（inode だけが違う）
  // 3. 5 種類の操作すべてが 'compromised' で拒否されること 4. 退避先の元レコードは無傷、新ツリーは空のまま。
  // 見た目が完全に正しくても inode の違いで偽物を見抜けることが重要。
  it.each(['base', 'state'] as const)(
    'rejects a complete private replacement %s tree on every operation',
    async (parent) => {
      const root = await workspace.getRoot();
      const record = await makeRecord('prepared');
      await journal.writePrepared(record, root);
      const directory = parent === 'base' ? stableBaseDir : ownerDirectory;
      const saved = `${directory}.saved`;
      const original = await fs.lstat(directory, { bigint: true });
      const originalRecord = await fs.readFile(journalPath('prepared'), 'utf8');
      await fs.rename(directory, saved);
      await fs.mkdir(path.join(ownerDirectory, 'deletions'), {
        recursive: true,
        mode: 0o700,
      });
      for (const candidate of [
        stableBaseDir,
        ownerDirectory,
        path.join(ownerDirectory, 'deletions'),
      ]) {
        const stat = await fs.lstat(candidate);
        expect(stat.isDirectory()).toBe(true);
        expect(stat.isSymbolicLink()).toBe(false);
        if (process.platform !== 'win32') {
          expect(stat.mode & 0o777).toBe(0o700);
          expect(stat.uid).toBe(process.getuid?.());
        }
      }
      expect((await fs.lstat(directory, { bigint: true })).ino).not.toBe(
        original.ino,
      );
      for (const operation of [
        () => journal.hasRecord(SESSION_ID),
        () => journal.listSessionIds(),
        () => journal.read(SESSION_ID, root),
        () => journal.clear(SESSION_ID, root),
        () => journal.writePrepared(record, root),
      ]) {
        await expect(operation()).rejects.toMatchObject({
          reason: 'compromised',
        });
      }
      const savedOwnerDirectory =
        parent === 'base' ? path.join(saved, 'conversations') : saved;
      await expect(
        fs.readFile(
          path.join(
            savedOwnerDirectory,
            'deletions',
            path.basename(journalPath('prepared')),
          ),
          'utf8',
        ),
      ).resolves.toBe(originalRecord);
      await expect(
        fs.readdir(path.join(ownerDirectory, 'deletions')),
      ).resolves.toEqual([]);
    },
  );

  // 【補足】上のテストを bigInodeVolume を有効にした状態（2^60 以上の inode）で行う。下のコメント参照。
  it.each(['base', 'state'] as const)(
    'rejects a private replacement %s tree on a volume with 64-bit file ids',
    async (parent) => {
      // The #11848 acceptance shape, platform-independent by construction:
      // every stat reports its real inode lifted above 2^60, as an NTFS
      // volume would. With number-backed stats both sides of the comparison
      // round into the unsafe range, `inodeVerifiable` turns false on both,
      // and `sameDirectoryIdentity` compares EQUAL for the replacement — the
      // fail-open the win32 arms measured. With bigint stats the ids stay
      // exact and the swap is detected on every operation.
      // #11848 の受け入れ条件の形を、構造上プラットフォームに依存せず再現する: NTFS ボリュームのように
      // すべての stat が本物の inode を 2^60 以上に引き上げて返す。number 型の stat だと比較の両側が
      // 安全でない範囲に丸められて `inodeVerifiable` が双方 false になり、`sameDirectoryIdentity` は
      // すり替えを「等しい」と判定する — win32 環境で計測された fail-open（安全側に倒れない失敗）である。
      // bigint 型の stat なら ID は正確なまま保たれ、すべての操作ですり替えが検出される。
      const root = await workspace.getRoot();
      const record = await makeRecord('prepared');
      bigInodeVolume.enabled = true;
      try {
        await journal.writePrepared(record, root);
        const directory = parent === 'base' ? stableBaseDir : ownerDirectory;
        const saved = `${directory}.saved`;
        await fs.rename(directory, saved);
        await fs.mkdir(path.join(ownerDirectory, 'deletions'), {
          recursive: true,
          mode: 0o700,
        });
        for (const operation of [
          () => journal.hasRecord(SESSION_ID),
          () => journal.listSessionIds(),
          () => journal.read(SESSION_ID, root),
          () => journal.clear(SESSION_ID, root),
          () => journal.writePrepared(record, root),
        ]) {
          await expect(operation()).rejects.toMatchObject({
            reason: 'compromised',
          });
        }
      } finally {
        bigInodeVolume.enabled = false;
      }
    },
  );

  // 【補足】親ディレクトリを空の新ディレクトリに置き換えた（中に deletions も無い）場合も、全操作が 'compromised'。
  it.each(['base', 'state'] as const)(
    'rejects a replaced %s parent on every operation',
    async (parent) => {
      const root = await workspace.getRoot();
      const record = await makeRecord('prepared');
      await journal.writePrepared(record, root);
      const directory = parent === 'base' ? stableBaseDir : ownerDirectory;
      await fs.rename(directory, `${directory}.saved`);
      await fs.mkdir(directory, { mode: 0o700 });
      for (const operation of [
        () => journal.hasRecord(SESSION_ID),
        () => journal.listSessionIds(),
        () => journal.read(SESSION_ID, root),
        () => journal.clear(SESSION_ID, root),
        () => journal.writePrepared(record, root),
      ]) {
        await expect(operation()).rejects.toMatchObject({
          reason: 'compromised',
        });
      }
    },
  );

  // 【補足】さらに上位の祖先ディレクトリを、元の実体を指すシンボリックリンクに置き換えたケース（POSIX のみ）。
  // リンク経由なのでジャーナルディレクトリ自体の inode は変わらないが、パスの途中にリンクが挟まった時点で拒否する。
  it.skipIf(process.platform === 'win32')(
    'rejects an ancestor redirect even when the state inode is unchanged',
    async () => {
      const root = await workspace.getRoot();
      const parent = path.join(homeDir, 'journal-parent');
      const redirectedJournal = new StandaloneDeletionJournal(
        path.join(parent, '.qwen'),
      );
      await redirectedJournal.writePrepared(await makeRecord('prepared'), root);
      await fs.rename(parent, `${parent}.saved`);
      await fs.symlink(`${parent}.saved`, parent);
      await expect(
        redirectedJournal.read(SESSION_ID, root),
      ).rejects.toMatchObject({ reason: 'compromised' });
    },
  );

  // 【補足】旧形式 V1 レコード（transcriptParent が無い）を読み込めること、そして読み込み時に
  // 存在しない transcriptParent を勝手に補わない（＝検証していない証拠をでっち上げない）ことを検証する。
  // 分割代入 `const { transcriptParent: _transcriptParent, ...legacyFields } = current` で
  // transcriptParent だけを取り除いた残りのプロパティを legacyFields に集めている。
  it('reads the exact legacy V1 record without inventing parent proof', async () => {
    const root = await workspace.getRoot();
    const current = await makeRecord('prepared');
    const { transcriptParent: _transcriptParent, ...legacyFields } = current;
    const legacy = { ...legacyFields, version: 1 as const };
    const journalDirectory = path.dirname(journalPath('prepared'));
    await fs.mkdir(journalDirectory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await fs.chmod(journalDirectory, 0o700);
    }
    await fs.writeFile(journalPath('prepared'), JSON.stringify(legacy), {
      mode: 0o600,
    });

    await expect(journal.read(SESSION_ID, root)).resolves.toEqual({
      prepared: legacy,
    });
  });

  // 【補足】レコード書き込み後のディレクトリ fsync の直前に、ジャーナルディレクトリがすり替えられた場合の検証。
  // openMock を一時的に差し替え、ジャーナルディレクトリのハンドルの sync を「初回だけ rename + mkdir してから本物の sync」にする。
  // 期待: 'compromised' で拒否、元のディレクトリ（退避先）にはレコードが残り、新しいディレクトリにはレコードが無い。
  // finally でモックとディレクトリを元に戻し、後片付け（clear）する。
  it('rejects journal directory replacement during phase sync', async (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');
    const journalDirectory = path.dirname(journalPath('prepared'));
    const originalDirectory = `${journalDirectory}.original`;
    const originalOpen = openMock.getMockImplementation();
    if (!originalOpen) throw new Error('expected fs.open implementation');
    let replaced = false;
    openMock.mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]) === journalDirectory) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (!replaced) {
            replaced = true;
            await fs.rename(journalDirectory, originalDirectory);
            await fs.mkdir(journalDirectory, { mode: 0o700 });
          }
          await sync();
        };
      }
      return handle;
    });

    try {
      await expect(journal.writePrepared(record, root)).rejects.toMatchObject({
        reason: 'compromised',
      });
      await expect(
        fs.stat(
          path.join(originalDirectory, path.basename(journalPath('prepared'))),
        ),
      ).resolves.toBeDefined();
      await expect(fs.lstat(journalPath('prepared'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      openMock.mockImplementation(originalOpen);
      await fs.rmdir(journalDirectory);
      await fs.rename(originalDirectory, journalDirectory);
      await journal.clear(SESSION_ID, root);
    }
  });

  // 【補足】clear()（レコード削除）後のディレクトリ fsync が失敗した場合の検証。手順:
  // 1. 1 回目の sync を EIO で失敗させる → clear() はエラー
  // 2. 削除の永続化が確認できていないので、hasRecord / read は「まだ記録がある」と答え、
  //    同じセッションの新しい prepared の書き込みは 'conflict' で拒否される（＝同じセッションへの柵（fence）が残る）
  // 3. その状態で親ディレクトリをすり替えると、どの操作も 'compromised'
  // 4. ディレクトリを元に戻して clear() を再試行すると、今度は fsync が成功して記録が消える
  // クラッシュでファイル削除が失われた場合に、削除処理が二重に走るのを防ぐための挙動。
  it('retains a same-session fence until clear durability is confirmed', async (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    const root = await workspace.getRoot();
    const prepared = await makeRecord('prepared');
    await journal.writePrepared(prepared, root);
    const journalDirectory = path.dirname(journalPath('prepared'));
    const originalOpen = openMock.getMockImplementation();
    if (!originalOpen) throw new Error('expected fs.open implementation');
    let failSync = true;
    openMock.mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]) === journalDirectory) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (failSync) {
            failSync = false;
            throw Object.assign(new Error('directory sync failed'), {
              code: 'EIO',
            });
          }
          await sync();
        };
      }
      return handle;
    });

    try {
      await expect(journal.clear(SESSION_ID, root)).rejects.toMatchObject({
        code: 'EIO',
      });
      await expect(journal.hasRecord(SESSION_ID)).resolves.toBe(true);
      await expect(journal.read(SESSION_ID, root)).resolves.toEqual({
        prepared,
      });
      await expect(journal.writePrepared(prepared, root)).rejects.toMatchObject(
        { reason: 'conflict' },
      );

      await fs.rename(ownerDirectory, `${ownerDirectory}.saved`);
      await fs.mkdir(ownerDirectory, { mode: 0o700 });
      await expect(journal.hasRecord(SESSION_ID)).rejects.toMatchObject({
        reason: 'compromised',
      });
      await expect(journal.read(SESSION_ID, root)).rejects.toMatchObject({
        reason: 'compromised',
      });
      await expect(journal.clear(SESSION_ID, root)).rejects.toMatchObject({
        reason: 'compromised',
      });
      await fs.rmdir(ownerDirectory);
      await fs.rename(`${ownerDirectory}.saved`, ownerDirectory);

      await expect(journal.clear(SESSION_ID, root)).resolves.toBeUndefined();
      await expect(journal.hasRecord(SESSION_ID)).resolves.toBe(false);
    } finally {
      openMock.mockImplementation(originalOpen);
    }
  });

  // 【補足】レコードを書く前に親ディレクトリ（conversations）の fsync が必要で、それが失敗したら
  // レコードを書かずにそのエラー（EIO）を返すことを検証。openMock.mockImplementationOnce で
  // 最初の open だけを stat / sync / close を持つ偽ハンドルに置き換えている。
  it('requires the journal owner directory to sync before writing a phase', async () => {
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');
    // The journal stats the open handle with `{ bigint: true }` (the #11848
    // conversion), so the fake handle must answer in kind — a number-backed
    // `Stats` would miscompare against the bigint identity and reject as
    // 'compromised' before the sync failure under test ever fires.
    // ジャーナルは開いたハンドルを `{ bigint: true }`（#11848 の変更）で stat するので、偽のハンドルも
    // 同じ形式で答える必要がある。number 型の `Stats` を返すと bigint の同一性と比較が合わず、
    // 検証したい sync 失敗が起きる前に 'compromised' で拒否されてしまう。
    const ownerStats = await fs.stat(ownerDirectory, { bigint: true });
    const syncError = Object.assign(new Error('owner sync failed'), {
      code: 'EIO',
    });
    openMock.mockImplementationOnce(async (filePath: PathLike) => {
      expect(filePath.toString()).toBe(ownerDirectory);
      return {
        stat: async () => ownerStats,
        sync: async () => Promise.reject(syncError),
        close: async () => undefined,
      } as unknown as fs.FileHandle;
    });

    await expect(journal.writePrepared(record, root)).rejects.toBe(syncError);
    await expect(fs.lstat(journalPath('prepared'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】open したハンドルの実体（stat の結果）が期待した親ディレクトリと違う（別ディレクトリにすり替わった）場合、
  // 何かを作成する前に 'compromised' で拒否することを検証する。
  it('refuses an owner handle whose identity disagrees with the expected one', async () => {
    // The at-open guard in `openDurableDirectory` is the only check covering
    // the lstat→open window: the post-open `assertDirectoryIdentity` re-lstats
    // the PATH, so it cannot see an fd bound to a substituted inode. Before
    // the `{ bigint: true }` conversion the guard was silently inert on a
    // >2^53 NTFS id (both sides unverifiable → device-only compare → a
    // substituted same-device directory passed); now it discriminates, so it
    // needs a witness. Dropping only the `sameDirectoryIdentity` term used to
    // leave the suite green: the pre-sync re-check in `syncDurableDirectory`
    // backstops the same substituted handle and still rejects — but only
    // AFTER the journal directory was created inside it. The ENOENT assertion
    // below is what makes this case mutation-visible.
    // `openDurableDirectory` の open 時ガードは、lstat→open の間の隙間をカバーする唯一のチェックである:
    // open 後の `assertDirectoryIdentity` は「パス」を lstat し直すため、すり替えた inode に紐づいた
    // ファイルディスクリプタ（fd）を見抜けない。`{ bigint: true }` への変更前は、2^53 を超える NTFS の ID では
    // このガードが黙って無効になっていた（双方検証不能 → device だけ比較 → 同じデバイス上のすり替えディレクトリが通る）。
    // 今は判別できるので、それを示すテストが必要。以前は `sameDirectoryIdentity` の条件だけを外しても
    // テストは緑のままだった: `syncDurableDirectory` の sync 前再チェックが同じすり替えハンドルを拒否して
    // 補っていたからだ — ただし、その中にジャーナルディレクトリを作成した「後」で。
    // 下の ENOENT の検証が、このケースをミューテーション（実装の改変）で検出可能にしている。
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');
    // BigIntStats of a DIFFERENT same-device directory. The fake handle must
    // answer in bigint: a number-backed one rejects on the representation
    // mismatch (`dev: number !== bigint`) instead of the identity mismatch,
    // witnessing nothing — the same reason the sync case above stats with
    // `{ bigint: true }`.
    // 同じデバイス上の「別の」ディレクトリの BigIntStats。偽のハンドルは bigint で答える必要がある:
    // number 型だと同一性の不一致ではなく表現の不一致（`dev: number !== bigint`）で拒否され、
    // 何も検証したことにならない — 上の sync のケースで `{ bigint: true }` を使うのと同じ理由。
    const substituted = await fs.stat(stableBaseDir, { bigint: true });
    openMock.mockImplementationOnce(async (filePath: PathLike) => {
      expect(filePath.toString()).toBe(ownerDirectory);
      return {
        stat: async () => substituted,
        sync: async () => undefined,
        close: async () => undefined,
      } as unknown as fs.FileHandle;
    });

    await expect(journal.writePrepared(record, root)).rejects.toMatchObject({
      reason: 'compromised',
    });
    // The guard fired before any side effect: the journal directory was never
    // created, so nothing was written into the substituted tree.
    // ガードはいかなる副作用よりも前に発動した: ジャーナルディレクトリは作成されておらず、
    // すり替えられたツリーには何も書き込まれていない。
    await expect(
      fs.lstat(path.join(ownerDirectory, 'deletions')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】Windows ではディレクトリの fsync を省略するが、その前のディレクトリ open の失敗（EACCES）まで
  // 握りつぶしてはいけない。process.platform を 'win32' に偽装し、エラーがそのまま返りレコードが書かれないことを検証。
  it('does not hide Windows journal owner open failures', async () => {
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');
    const openError = Object.assign(new Error('owner open failed'), {
      code: 'EACCES',
    });
    const platform = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    openMock.mockRejectedValueOnce(openError);

    try {
      await expect(journal.writePrepared(record, root)).rejects.toBe(openError);
      await expect(fs.lstat(journalPath('prepared'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      platform.mockRestore();
    }
  });

  // 【補足】正常系の一連の流れ: prepared → staged（phase 以外は同一内容）を書き、read で両方取得、
  // listSessionIds にセッションが現れ、clear() 後は read が undefined になる。
  // テスト名の通り、clear は staged を先に消してから prepared を消す（途中でクラッシュしても prepared なしの staged が残らない）。
  it('writes matching immutable phases and clears staged before prepared', async () => {
    const root = await workspace.getRoot();
    const prepared = await makeRecord('prepared');
    const staged = { ...prepared, phase: 'staged' as const };
    await journal.writePrepared(prepared, root);
    await journal.writeStaged(staged, root);

    await expect(journal.read(SESSION_ID, root)).resolves.toEqual({
      prepared,
      staged,
    });
    await expect(journal.listSessionIds()).resolves.toEqual([SESSION_ID]);

    await journal.clear(SESSION_ID, root);

    await expect(journal.read(SESSION_ID, root)).resolves.toBeUndefined();
  });

  // 【補足】clear() の途中（fsync 直前）でジャーナルディレクトリがすり替えられた場合、'compromised' で拒否されることを検証。
  // inode が 0（検証不能）の環境ではスキップする。
  it('rejects journal directory replacement while clearing phases', async (ctx) => {
    const root = await workspace.getRoot();
    const prepared = await makeRecord('prepared');
    await journal.writePrepared(prepared, root);
    const journalDirectory = path.dirname(journalPath('prepared'));
    const journalStats = await fs.lstat(journalDirectory, { bigint: true });
    if (journalStats.ino === 0n) {
      ctx.skip();
      return;
    }
    const originalDirectory = `${journalDirectory}.original`;
    const originalOpen = openMock.getMockImplementation();
    if (!originalOpen) throw new Error('expected fs.open implementation');
    let replaced = false;
    openMock.mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]) === journalDirectory) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (!replaced) {
            replaced = true;
            await fs.rename(journalDirectory, originalDirectory);
            await fs.mkdir(journalDirectory, { mode: 0o700 });
          }
          await sync();
        };
      }
      return handle;
    });

    try {
      await expect(journal.clear(SESSION_ID, root)).rejects.toMatchObject({
        reason: 'compromised',
      });
      await expect(
        fs.lstat(
          path.join(originalDirectory, path.basename(journalPath('prepared'))),
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      openMock.mockImplementation(originalOpen);
    }
  });

  // 【補足】既に prepared がある状態で再度 writePrepared すると 'conflict'（上書き禁止）。
  it('refuses to overwrite an immutable prepared phase', async () => {
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');
    await journal.writePrepared(record, root);

    await expect(journal.writePrepared(record, root)).rejects.toMatchObject({
      reason: 'conflict',
    });
  });

  // 【補足】staged の内容が prepared と（phase 以外で）食い違う場合は 'compromised' で拒否し、staged ファイルを作らない。
  // 削除の途中で対象が変わることは無いはずなので、改ざんや不具合の兆候とみなす。
  it('rejects a staged phase whose immutable fields differ', async () => {
    const root = await workspace.getRoot();
    const prepared = await makeRecord('prepared');
    await journal.writePrepared(prepared, root);

    await expect(
      journal.writeStaged(
        { ...prepared, phase: 'staged', transcriptLocation: 'archived' },
        root,
      ),
    ).rejects.toMatchObject({ reason: 'compromised' });
    await expect(fs.lstat(journalPath('staged'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】prepared なしに staged だけが存在するのはありえない状態（prepared が削除の「許可」に当たる）なので、
  // read はエラーにする。
  it('rejects a staged record without its prepared authorization', async () => {
    const root = await workspace.getRoot();
    const staged = await makeRecord('staged');
    await fs.mkdir(path.dirname(journalPath('staged')), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(journalPath('staged'), JSON.stringify(staged), {
      mode: 0o600,
    });

    await expect(journal.read(SESSION_ID, root)).rejects.toBeInstanceOf(
      StandaloneDeletionJournalError,
    );
  });

  // 【補足】レコードに余分なキーがあれば read は 'compromised' で拒否するが、hasRecord は true を返し続ける
  // （内容が読めなくても「何かが存在する」ことは認め、安全側で削除処理を進ませない＝fail closed）。
  it('rejects extra record keys and retains fail-closed presence', async () => {
    const root = await workspace.getRoot();
    const record = { ...(await makeRecord('prepared')), extra: true };
    await fs.mkdir(path.dirname(journalPath('prepared')), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(journalPath('prepared'), JSON.stringify(record), {
      mode: 0o600,
    });

    await expect(journal.hasRecord(SESSION_ID)).resolves.toBe(true);
    await expect(journal.read(SESSION_ID, root)).rejects.toMatchObject({
      reason: 'compromised',
    });
  });

  // 【補足】ジャーナルディレクトリが 0755 に変えられたら、hasRecord も read も 'compromised' で拒否する（POSIX のみ）。
  it('fails closed when the journal directory loses its private identity', async () => {
    if (process.platform === 'win32') return;
    const root = await workspace.getRoot();
    await journal.writePrepared(await makeRecord('prepared'), root);
    await fs.chmod(path.dirname(journalPath('prepared')), 0o755);

    await expect(journal.hasRecord(SESSION_ID)).rejects.toMatchObject({
      reason: 'compromised',
    });
    await expect(journal.read(SESSION_ID, root)).rejects.toMatchObject({
      reason: 'compromised',
    });
  });

  // 【補足】レコードに記録されたルート同一性と、呼び出し時に渡されたルート同一性（device が違う）が一致しなければ拒否。
  // ルートが別物になっているのに古い削除記録を適用すると、無関係なディレクトリを消しかねないため。
  it('rejects a record tied to another root identity', async () => {
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');
    await journal.writePrepared(record, root);

    await expect(
      journal.read(SESSION_ID, { ...root, device: root.device + 1 }),
    ).rejects.toMatchObject({ reason: 'compromised' });
  });

  // 【補足】ジャーナルファイル自体がシンボリックリンク（外部の JSON を指す）なら読まずに拒否する（POSIX のみ）。
  it('rejects a symlinked record', async () => {
    if (process.platform === 'win32') return;
    const root = await workspace.getRoot();
    const record = await makeRecord('prepared');
    const target = path.join(homeDir, 'foreign.json');
    await fs.writeFile(target, JSON.stringify(record), { mode: 0o600 });
    await fs.mkdir(path.dirname(journalPath('prepared')), {
      recursive: true,
      mode: 0o700,
    });
    await fs.symlink(target, journalPath('prepared'));

    await expect(journal.read(SESSION_ID, root)).rejects.toMatchObject({
      reason: 'compromised',
    });
  });

  // 【補足】listSessionIds(limit) は正規のファイル名（delete-<UUID>.<phase>.json）だけを対象にし、
  // 一時ファイル（.unfinished.tmp）は無視、ソート順で上限件数（ここでは 1 件）までを返すことを検証する。
  it('lists only canonical phase files in sorted bounded order', async () => {
    const root = await workspace.getRoot();
    const secondId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const first = await makeRecord('prepared');
    const second: StandaloneDeletionRecordV2 = {
      ...first,
      sessionId: secondId,
      storageSessionId: secondId,
    };
    await journal.writePrepared(first, root);
    await journal.writePrepared(second, root);
    await fs.writeFile(
      path.join(path.dirname(journalPath('prepared')), '.unfinished.tmp'),
      'ignored',
    );

    await expect(journal.listSessionIds(1)).resolves.toEqual([SESSION_ID]);
  });

  // 【補足】'../escape' のような不正なセッション ID は、パスを組み立てる前に拒否する（パストラバーサル対策）。
  it('rejects invalid caller ids before deriving a path', async () => {
    await expect(journal.hasRecord('../escape')).rejects.toMatchObject({
      reason: 'compromised',
    });
  });

  // 【補足】directory.kind='present' の場合、normalName はセッション ID から決定的に導かれる名前
  // （getConversationDirectoryName）で、stagedName はその末尾に ".deleting" を付けたものでなければならない。
  // 正しい組み合わせなら書き込み・読み込みができることを検証する。
  it('validates deterministic names for present directories', async () => {
    const root = await workspace.getRoot();
    const normalName = getConversationDirectoryName(SESSION_ID);
    const record = await makeRecord('prepared', {
      kind: 'present',
      normalName,
      stagedName: `${normalName}.deleting`,
      device: 1,
      inode: 2,
      inodeVerifiable: true,
    });

    await journal.writePrepared(record, root);

    await expect(journal.read(SESSION_ID, root)).resolves.toEqual({
      prepared: record,
    });
  });
});

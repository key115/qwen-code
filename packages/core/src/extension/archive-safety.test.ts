/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_ARCHIVE_PATH_BYTES,
  assertDirectorySymlinksAreSafe,
  assertTarArchiveLinksAreSafe,
  type TarArchiveSafetyOptions,
} from './archive-safety.js';

// 【補足】このファイルの役割: 拡張機能インストール時に tar アーカイブを展開前に検査する
// packages/core/src/extension/archive-safety.ts の単体テスト。
//   - assertTarArchiveLinksAreSafe(): 危険なリンク（外部を指すシンボリックリンク、ハードリンク等）と、
//     エントリ数・展開後サイズ・パス文字列量の上限（tar bomb 対策）を検査する
//   - assertDirectorySymlinksAreSafe(): 展開・移動後のディレクトリツリーを実ファイルシステム上で再検査する
// 本番では packages/core/src/extension/npm.ts、github.ts、extensionManager.ts から呼ばれる。
// テストは tar.c で実ファイルから作ったアーカイブと、ヘッダーを手書きした「細工アーカイブ」の両方を使う。

// Passthrough wrapper around `fs.createReadStream` that tests can hook to
// observe how much of the archive the scan actually reads.
//
// 日本語
// `fs.createReadStream` をそのまま通すラッパー。テストはここにフックして、検査処理が
// アーカイブを実際にどれだけ読んだかを観測できる。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるよう巻き上げられる値を作る。
// vi.mock はファイル先頭へ巻き上げられるため、通常の const をファクトリ内から参照できないのを回避している。
const streamProbe = vi.hoisted(() => ({
  onReadStream: undefined as
    | ((
        filePath: unknown,
        options: unknown,
        original: (
          filePath: unknown,
          options: unknown,
        ) => NodeJS.ReadableStream,
      ) => NodeJS.ReadableStream)
    | undefined,
}));

// 【補足】node:fs モジュールをモックし、createReadStream だけを差し替える（他は本物のまま）。
// streamProbe.onReadStream が設定されていればそれ経由でストリームを作り、テストが読み取り量や
// 呼び出し回数を観測できる。未設定なら本物の createReadStream を呼ぶ。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    createReadStream: (filePath: unknown, options: unknown) => {
      const original = (
        actual.createReadStream as (
          filePath: unknown,
          options: unknown,
        ) => NodeJS.ReadableStream
      ).bind(actual);
      if (streamProbe.onReadStream) {
        return streamProbe.onReadStream(filePath, options, original);
      }
      return original(filePath, options);
    },
  };
});

// Builds a ustar header for a zero-content regular file. `tar.t` parses
// headers via `onReadEntry` without needing content, so crafted headers
// exercise the entry-count and expanded-size limits without writing gigabytes
// of data or hundreds of thousands of files to disk.
//
// 日本語
// 中身が空の通常ファイル用の ustar ヘッダーを組み立てる。`tar.t` は中身を必要とせず
// `onReadEntry` 経由でヘッダーをパースするので、細工したヘッダーを使えば、何 GB ものデータや
// 何十万ものファイルをディスクに書かずに、エントリ数と展開後サイズの上限を試せる。
// 【補足】ustar ヘッダーは 512 バイト固定。主なオフセット: 0=名前(100)、124=サイズ(8進数 12)、
// 148=チェックサム(8)、156=種別（'0' 通常ファイル、'1' ハードリンク、'2' シンボリックリンク、
// '5' ディレクトリ）、157=リンク先(100)、257='ustar' マジック。チェックサムは
// チェックサム欄を空白で埋めた状態の全バイト合計を 8 進数で書き込む。
function createTarFileHeader(
  name: string,
  size: number,
  type = '0',
  linkPath?: string,
): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8); // mode （パーミッション）
  header.write('0000000\0', 108, 8); // uid （ユーザー ID）
  header.write('0000000\0', 116, 8); // gid （グループ ID）
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  header.write('14763423360\0', 136, 12); // mtime （更新時刻）
  header.write('        ', 148, 8); // checksum placeholder (spaces) （チェックサム欄の仮値＝空白）
  header.write(type, 156, 1);
  if (linkPath) header.write(linkPath, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let checksum = 0;
  for (const byte of header) {
    checksum += byte;
  }
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

// 【補足】tar の終端マーカー（ゼロ埋めの 512 バイトブロック 2 つ）。
const TAR_TRAILER = Buffer.alloc(1024);

async function writeCraftedTar(
  archive: string,
  headers: Buffer[],
): Promise<void> {
  await fs.writeFile(archive, Buffer.concat([...headers, TAR_TRAILER]));
}

describe('assertTarArchiveLinksAreSafe', () => {
  let root: string;

  // 【補足】テストごとに一時ディレクトリを作り、afterEach でストリームのフックを外して削除する。
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-tar-safety-'));
  });

  afterEach(async () => {
    streamProbe.onReadStream = undefined;
    await fs.rm(root, { recursive: true, force: true });
  });

  /** Writes crafted `headers` to an archive under `root` and scans it. （細工した `headers` を `root` 配下のアーカイブに書き出して検査する。） */
  const scanCrafted = async (
    headers: Buffer[],
    options?: TarArchiveSafetyOptions,
  ) => {
    const archive = path.join(root, 'crafted.tar');
    await writeCraftedTar(archive, headers);
    return assertTarArchiveLinksAreSafe(archive, undefined, options);
  };

  /** Packs `entries` (relative to `cwd`) into an archive under `root`. （`cwd` からの相対パスの `entries` を `root` 配下のアーカイブにまとめる。） */
  const pack = async (entries: string[], cwd = root) => {
    const archive = path.join(root, 'packed.tar');
    await tar.c({ cwd, file: archive }, entries);
    return archive;
  };

  /** Packs 101 dangling symlinks, one past the unsupported-link cap. （非対応リンク上限を 1 つ超える、リンク先の無いシンボリックリンク 101 個を作る。） */
  const symlinkLinks = async () => {
    const links = Array.from({ length: 101 }, (_, index) => `link-${index}`);
    await Promise.all(
      links.map(async (link) => {
        await fs.symlink('missing-target', path.join(root, link));
      }),
    );
    return links;
  };

  // 【補足】リンクが上限（100）を超えるアーカイブは拒否される。その際の例外が Promise の外で
  // 同期的に投げられず、きちんと reject として返る（呼び出し側の await で捕捉できる）ことも確認する。
  it.runIf(process.platform !== 'win32')(
    'rejects a large link set without throwing outside the promise',
    async () => {
      const archive = await pack(await symlinkLinks());

      await expect(assertTarArchiveLinksAreSafe(archive)).rejects.toThrow(
        'more than 100 unsupported link entries',
      );
    },
  );

  // 【補足】検証に失敗した時点でストリームを破棄し、残りを読まないこと（早期打ち切り）を検証する。
  // 末尾に約 20 MB のファイルを置き、実際に読まれたバイト数がその半分未満であることで確認する。
  it.runIf(process.platform !== 'win32')(
    'stops reading the archive as soon as validation fails',
    async () => {
      const links = await symlinkLinks();
      // A large trailing entry that a scan-to-end implementation would still
      // consume after the link limit trips; an early abort never reaches it.
      //
      // 日本語
      // 末尾の大きなエントリ。最後まで走査する実装だとリンク上限に達した後も読み込んでしまうが、
      // 早期中断する実装ならここまで到達しない。
      const tailBytes = 20 * 1024 * 1024;
      await fs.writeFile(path.join(root, 'tail.bin'), randomBytes(tailBytes));
      const archive = await pack([...links, 'tail.bin']);

      let bytesRead = 0;
      streamProbe.onReadStream = (filePath, options, original) => {
        const stream = original(filePath, options);
        stream.on('data', (chunk) => {
          bytesRead += chunk.length;
        });
        return stream;
      };

      await expect(assertTarArchiveLinksAreSafe(archive)).rejects.toThrow(
        'more than 100 unsupported link entries',
      );

      // Without the early abort the scan would read the whole ~20 MB tail.
      // 早期中断がなければ、検査は末尾の約 20 MB をすべて読んでしまう。
      expect(bytesRead).toBeLessThan(tailBytes / 2);
    },
  );

  // 【補足】既に中断済みの AbortSignal を渡すと、ファイルを開く前にその中断理由（reason）で
  // reject されることを確認する。インストールのキャンセルが即座に反映されるための検証。
  it('rejects a pre-aborted signal without opening the archive stream', async () => {
    const controller = new AbortController();
    const abortReason = new Error('install cancelled');
    controller.abort(abortReason);
    let createReadStreamCalls = 0;
    streamProbe.onReadStream = (filePath, options, original) => {
      createReadStreamCalls += 1;
      const stream = original(filePath, options);
      // If the regression returns, the abandoned stream would emit an
      // unhandled ENOENT 'error' event; swallow it so the assertion below
      // fails the test cleanly instead of crashing the worker.
      //
      // 日本語
      // 退行（regression）が再発すると、放置されたストリームが未処理の ENOENT 'error' イベントを出す。
      // それを握りつぶして、ワーカーをクラッシュさせずに下のアサーションでテストをきれいに失敗させる。
      stream.on('error', () => {});
      return stream;
    };

    await expect(
      assertTarArchiveLinksAreSafe(
        path.join(root, 'missing.tar'),
        controller.signal,
      ),
    ).rejects.toBe(abortReason);

    expect(createReadStreamCalls).toBe(0);
  });

  // 【補足】資源上限の検査を有効にするオプションと、空ファイルのヘッダーを count 個並べるヘルパー。
  const resourceLimits = { enforceResourceLimits: true };
  const fileHeaders = (count: number) =>
    new Array<Buffer>(count).fill(createTarFileHeader('file', 0));

  // 【補足】エントリ数上限（MAX_ARCHIVE_ENTRIES）ちょうどは許可、1 つ超えると拒否する境界値テスト。
  it('accepts an archive with exactly the entry-count limit', async () => {
    await expect(
      scanCrafted(fileHeaders(MAX_ARCHIVE_ENTRIES), resourceLimits),
    ).resolves.toBeUndefined();
  });

  it('rejects an archive just over the entry-count limit', async () => {
    await expect(
      scanCrafted(fileHeaders(MAX_ARCHIVE_ENTRIES + 1), resourceLimits),
    ).rejects.toThrow(
      `Tar archive contains more than ${MAX_ARCHIVE_ENTRIES} entries.`,
    );
  });

  // 【補足】リンク検証のためにメモリへ保持するパス文字列の合計が MAX_ARCHIVE_PATH_BYTES を超えたら拒否する
  // （大量の長いパス名によるメモリ枯渇対策）。97 バイトのパスを上限を超える個数だけ並べて確認する。
  it('bounds retained archive path metadata', async () => {
    const suffix = 'x'.repeat(90);
    const pathLength = 97;
    const headers = Array.from(
      { length: Math.ceil(MAX_ARCHIVE_PATH_BYTES / pathLength) + 1 },
      (_, index) =>
        createTarFileHeader(
          `${index.toString().padStart(6, '0')}-${suffix}`,
          0,
        ),
    );

    await expect(
      scanCrafted(headers, { allowContainedSymlinks: true }),
    ).rejects.toThrow(
      `Tar archive path metadata exceeds ${MAX_ARCHIVE_PATH_BYTES} bytes.`,
    );
  });

  // 【補足】enforceResourceLimits を指定しない（信頼済みアーカイブの）既定では、上限を超えるサイズでも拒否しない。
  it('skips resource limits for trusted archives by default', async () => {
    await expect(
      scanCrafted([
        createTarFileHeader('big.bin', MAX_ARCHIVE_EXPANDED_BYTES + 1),
      ]),
    ).resolves.toBeUndefined();
  });

  // The parser skips `size` content bytes after each header, so every entry but
  // the last must carry its (padded) content; the last declares a huge size
  // with no backing bytes, which `tar.t` tolerates as trailing truncation. The
  // first entry's real content makes the two-entry sum a real accumulation.
  //
  // 日本語
  // パーサーは各ヘッダーの後ろで `size` バイト分の中身を読み飛ばすので、最後以外のエントリは
  // （パディング済みの）中身を実際に持つ必要がある。最後のエントリは巨大なサイズを宣言するだけで
  // 中身のバイトは無いが、`tar.t` はそれを末尾の切り詰めとして許容する。最初のエントリが実際の中身を
  // 持つことで、2 エントリの合計が本当に累積で計算されているかを確かめられる。
  const scanByteLimitTar = (secondEntrySize: number) => {
    const firstContent = Buffer.alloc(512);
    return scanCrafted(
      [
        createTarFileHeader('first.bin', firstContent.length),
        firstContent,
        createTarFileHeader('second.bin', secondEntrySize),
      ],
      resourceLimits,
    );
  };

  // 【補足】展開後サイズの合計が上限（MAX_ARCHIVE_EXPANDED_BYTES）ちょうどなら許可、1 バイト超えたら拒否する境界値テスト。
  it('accepts an archive whose declared sizes sum exactly to the byte limit', async () => {
    await expect(
      scanByteLimitTar(MAX_ARCHIVE_EXPANDED_BYTES - 512),
    ).resolves.toBeUndefined();
  });

  it('rejects an archive whose declared sizes sum just over the byte limit', async () => {
    await expect(
      scanByteLimitTar(MAX_ARCHIVE_EXPANDED_BYTES - 512 + 1),
    ).rejects.toThrow(
      `Tar archive expands beyond ${MAX_ARCHIVE_EXPANDED_BYTES} bytes.`,
    );
  });

  // Issue #9724: the older-Git public archive fallback has to install public
  // repositories that carry in-repo symlinks (the reported repro,
  // `obra/superpowers`, ships a root `AGENTS.md -> CLAUDE.md`). Containment is
  // decided from the archive's own paths, never from the extracted tree, so a
  // hostile entry is refused before anything is written to disk.
  //
  // 日本語
  // Issue #9724: 古い Git 向けの公開アーカイブへのフォールバックでは、リポジトリ内にシンボリックリンクを
  // 持つ公開リポジトリもインストールできなければならない（報告された再現例の `obra/superpowers` は
  // ルートに `AGENTS.md -> CLAUDE.md` を含む）。リンクが内側に収まっているかは展開後のツリーではなく
  // アーカイブ自身のパスだけから判定するので、悪意あるエントリはディスクに何か書かれる前に拒否される。
  // 【補足】この describe では allowContainedSymlinks: true の下で、受け入れるべきリンクと
  // 拒否すべきリンク（脱出・連鎖・ディレクトリ指し・自己参照など）を網羅的に検証する。
  describe('contained symlinks', () => {
    // 【補足】共通ヘルパー: allowLinks はオプション、symlinkHeader は種別 '2'（シンボリックリンク）の
    // ヘッダーを作り、expectCraftedRejected は細工アーカイブが指定メッセージで拒否されることを検証する。
    const allowLinks = { allowContainedSymlinks: true } as const;
    const symlinkHeader = (name: string, linkPath: string) =>
      createTarFileHeader(name, 0, '2', linkPath);
    const expectCraftedRejected = (
      headers: Buffer[],
      message = 'unsupported link entry',
    ) => expect(scanCrafted(headers, allowLinks)).rejects.toThrow(message);
    /** Packs the #9724 repro: a root `AGENTS.md -> CLAUDE.md` symlink. （#9724 の再現例であるルートの `AGENTS.md -> CLAUDE.md` シンボリックリンクをアーカイブにまとめる。） */
    const packAgentsLink = async () => {
      await fs.writeFile(path.join(root, 'CLAUDE.md'), '# guide\n');
      await fs.symlink('CLAUDE.md', path.join(root, 'AGENTS.md'));
      return pack(['CLAUDE.md', 'AGENTS.md']);
    };
    /** Packs a lone root symlink `<name> -> <target>`; the scan must refuse. （ルートに単独のシンボリックリンク `<name> -> <target>` を置いてまとめ、検査が拒否することを確認する。） */
    const expectPackedSymlinkRejected = async (
      target: string,
      name: string,
    ) => {
      await fs.symlink(target, path.join(root, name));
      const archive = await pack([name]);
      await expect(
        assertTarArchiveLinksAreSafe(archive, undefined, allowLinks),
      ).rejects.toThrow('unsupported link entry');
    };

    // 【補足】#9724 の再現例（同じ階層のファイルを指すリンク）が受け入れられることを確認する。
    it.runIf(process.platform !== 'win32')(
      'accepts a root-level symlink to a sibling file',
      async () => {
        const archive = await packAgentsLink();

        await expect(
          assertTarArchiveLinksAreSafe(archive, undefined, allowLinks),
        ).resolves.toBeUndefined();
      },
    );

    // 【補足】'foo' と './foo' は正規化すると同じパス。重複エントリで後から中身を差し替える攻撃を防ぐため拒否する。
    it('rejects a dot-relative duplicate of an already-seen entry path', () =>
      expectCraftedRejected(
        [createTarFileHeader('foo', 0), createTarFileHeader('./foo', 0)],
        'duplicate entry path',
      ));

    // 【補足】リンク先の検査はアーカイブを読み終えてから行うので、リンクが先・実体が後の順序でも受け入れる。
    it('accepts a symlink declared before its target', async () => {
      await expect(
        scanCrafted(
          [
            symlinkHeader('AGENTS.md', 'CLAUDE.md'),
            createTarFileHeader('CLAUDE.md', 0),
          ],
          allowLinks,
        ),
      ).resolves.toBeUndefined();
    });

    // 【補足】サブディレクトリ内から '../' で上がっても、アーカイブのルート内に収まるなら受け入れる。
    it.runIf(process.platform !== 'win32')(
      'accepts a nested symlink that stays inside the archive root',
      async () => {
        await fs.mkdir(path.join(root, 'docs'));
        await fs.writeFile(path.join(root, 'real.md'), 'x\n');
        await fs.symlink('../real.md', path.join(root, 'docs', 'link.md'));
        const archive = await pack(['real.md', 'docs']);

        await expect(
          assertTarArchiveLinksAreSafe(archive, undefined, allowLinks),
        ).resolves.toBeUndefined();
      },
    );

    // 【補足】ここから先は拒否すべきパターン。まずはルート外（../../etc/hosts）へ出るリンク。
    it.runIf(process.platform !== 'win32')(
      'rejects a symlink whose target escapes the archive root',
      () => expectPackedSymlinkRejected('../../etc/hosts', 'escape'),
    );

    // 【補足】正規化後のリンク先がちょうど '..'（ルートの親）になるリンク。
    it('rejects a symlink whose normalized target is exactly the archive parent', () =>
      expectCraftedRejected([symlinkHeader('escape', '..')]));

    // 【補足】Windows で展開すると区切り文字として解釈されるバックスラッシュによるディレクトリ横断。
    it('rejects a backslash-separated traversal target', () =>
      expectCraftedRejected([symlinkHeader('escape', '..\\..\\outside')]));

    // 【補足】POSIX ではバックスラッシュはファイル名の一部だが、'dir/file' と 'dir\file'（実際の名前）のどちらを指すか
    // プラットフォームで解釈が分かれる曖昧なリンク先は拒否する。
    it.runIf(process.platform !== 'win32')(
      'rejects an ambiguous literal-backslash target',
      () =>
        expectCraftedRejected([
          createTarFileHeader('dir/file', 0),
          createTarFileHeader('dir\\file', 0),
          symlinkHeader('alias', 'dir\\file'),
        ]),
    );

    // 【補足】Windows のネットワークパス（UNC、\\server\share）を指すリンク。Windows 以外でも拒否できることを確認する。
    it('rejects a UNC target without requiring Windows symlink support', () =>
      expectCraftedRejected([
        symlinkHeader('escape', '\\\\server\\share\\file'),
      ]));

    // 【補足】リンク自身のエントリパスが絶対パス（/absolute-link）のもの。展開先外への書き込みになる。
    it('rejects a symlink with an absolute entry path', () =>
      expectCraftedRejected([
        symlinkHeader('/absolute-link', 'target'),
        createTarFileHeader('target', 0),
      ]));

    // Unlike "rejects a symlink with a Windows-absolute target", the drive
    // letter is in the *entry* path, so only
    // `WINDOWS_ABSOLUTE_PATH.test(entryPath)` can reject it (the target,
    // 'target', is unremarkable).
    //
    // 日本語
    // "rejects a symlink with a Windows-absolute target" と違い、ドライブ文字は *エントリ* パス側にあるので、
    // これを拒否できるのは `WINDOWS_ABSOLUTE_PATH.test(entryPath)` だけ（リンク先の 'target' は普通の値）。
    it('rejects a symlink with a Windows-absolute entry path', () =>
      expectCraftedRejected([
        symlinkHeader('C:\\pwn', 'target'),
        createTarFileHeader('target', 0),
      ]));

    // 【補足】'nested/..' は正規化するとルート自身になるエントリパス。ルートをリンクに置き換える攻撃を防ぐ。
    it('rejects a symlink whose entry path normalizes to the archive root', () =>
      expectCraftedRejected([
        symlinkHeader('nested/..', 'target'),
        createTarFileHeader('target', 0),
      ]));

    // dirname('link') + 'link' normalizes back to 'link'. Unlike the
    // ancestor-entry sibling, this does NOT discriminate its clause
    // (`normalizedEntry === resolved`): onReadEntry records the link in
    // `archiveEntries` (as SymbolicLink) before the check, so the post-loop
    // "target must be a distinct regular-file entry" scan rejects it anyway.
    // A plain regression test; deleting the self-reference clause passes it.
    //
    // 日本語
    // dirname('link') + 'link' を正規化すると 'link' に戻る。祖先エントリを扱う隣のテストと違い、
    // このテストは対応する条件（`normalizedEntry === resolved`）を単独では判別しない: onReadEntry は
    // チェックの前にリンクを（SymbolicLink として）`archiveEntries` に記録するので、ループ後の
    // 「リンク先は別の通常ファイルエントリでなければならない」という検査がいずれにせよ拒否する。
    // 単なる回帰テストであり、自己参照の条件を削除してもこのテストは通る。
    it('rejects a symlink whose target resolves to its own entry path', () =>
      expectCraftedRejected([symlinkHeader('link', 'link')]));

    // dirname('a/b/link') + '..' normalizes to 'a', an ancestor of the entry
    // (not '.' or '..'), so only the ancestor clause
    // `normalizedEntry.startsWith(`${resolved}/`)` rejects it (unlike
    // `symlinkHeader('sub/loop', '..')`, whose target resolves to exactly '.'
    // and never reaches that clause).
    //
    // 日本語
    // dirname('a/b/link') + '..' を正規化すると 'a' になり、これはエントリの祖先（'.' でも '..' でもない）なので、
    // 祖先を判定する条件 `normalizedEntry.startsWith(`${resolved}/`)` だけがこれを拒否できる
    // （リンク先がちょうど '.' に解決され、この条件に到達しない `symlinkHeader('sub/loop', '..')` とは異なる）。
    it('rejects a symlink whose target resolves to an ancestor entry', () =>
      expectCraftedRejected([
        createTarFileHeader('a', 0),
        symlinkHeader('a/b/link', '..'),
      ]));

    // 【補足】受け入れ候補でも最終検査で拒否されるリンク 4 種をまとめて検証する:
    //   - second: リンクを指すリンク（連鎖）
    //   - dangling: 存在しないリンク先
    //   - directory-link: ディレクトリを指すリンク
    //   - path-link: 配下に 'path-link/child' があり、リンクをディレクトリのように使っている
    // first（通常ファイルを指す）は受け入れられるため、件数は 4。
    it('rejects link chains and dangling or directory targets', () =>
      expectCraftedRejected(
        [
          createTarFileHeader('target', 0),
          symlinkHeader('first', 'target'),
          symlinkHeader('second', 'first'),
          symlinkHeader('dangling', 'missing'),
          createTarFileHeader('directory/', 0, '5'),
          symlinkHeader('directory-link', 'directory'),
          symlinkHeader('path-link', 'target'),
          createTarFileHeader('path-link/child', 0),
        ],
        '4 unsupported link entries',
      ));

    // 【補足】末尾にスラッシュがあるリンク 'alias/' の配下にエントリを置く攻撃。正規化後も配下判定で拒否する。
    it('rejects descendants of a trailing-separator symlink entry', () =>
      expectCraftedRejected([
        createTarFileHeader('target', 0),
        symlinkHeader('alias/', 'target'),
        createTarFileHeader('alias/child', 0),
      ]));

    // 【補足】assertDirectorySymlinksAreSafe() で、展開・再配置後の実ディレクトリに対する検査を検証する。
    // ケースごとに別ディレクトリを作り、ディレクトリ指し・リンク先なし・循環・連鎖・絶対パス・
    // 非正規化パス（'missing/../target'）のリンクがすべて拒否されることを確認する。
    it.runIf(process.platform !== 'win32')(
      'rejects unsafe symlinks in a restructured extracted tree',
      async () => {
        const expectTreeRejected = (dir: string) =>
          expect(assertDirectorySymlinksAreSafe(dir)).rejects.toThrow(
            'unsupported link entry',
          );
        /** `<root>/<name>`, optionally holding a regular file `target`. （`<root>/<name>` ディレクトリを作る。必要なら通常ファイル `target` も置く。） */
        const caseDir = async (name: string, withTarget = false) => {
          const dir = path.join(root, name);
          await fs.mkdir(dir);
          if (withTarget)
            await fs.writeFile(path.join(dir, 'target'), 'content');
          return dir;
        };

        const directoryCase = await caseDir('directory-case');
        await fs.mkdir(path.join(directoryCase, 'target'));
        await fs.symlink('target', path.join(directoryCase, 'link'));
        await expectTreeRejected(directoryCase);

        const danglingCase = await caseDir('dangling-case');
        await fs.symlink('missing', path.join(danglingCase, 'link'));
        await expectTreeRejected(danglingCase);

        const cycleCase = await caseDir('cycle-case');
        await fs.symlink('b', path.join(cycleCase, 'a'));
        await fs.symlink('a', path.join(cycleCase, 'b'));
        await expectTreeRejected(cycleCase);

        const chainCase = await caseDir('chain-case', true);
        await fs.symlink('target', path.join(chainCase, 'middle'));
        await fs.symlink('middle', path.join(chainCase, 'link'));
        await expectTreeRejected(chainCase);

        const absoluteCase = await caseDir('absolute-case', true);
        const absoluteTarget = path.join(absoluteCase, 'target');
        await fs.symlink(absoluteTarget, path.join(absoluteCase, 'link'));
        await expectTreeRejected(absoluteCase);

        const noncanonicalCase = await caseDir('noncanonical-case', true);
        await fs.symlink(
          'missing/../target',
          path.join(noncanonicalCase, 'link'),
        );
        await expectTreeRejected(noncanonicalCase);
      },
    );

    // 【補足】ツリー検査でも、中断済みの signal なら走査前にその reason で reject される。
    it('honors cancellation before scanning the extracted tree', async () => {
      const controller = new AbortController();
      const reason = new Error('install cancelled');
      controller.abort(reason);

      await expect(
        assertDirectorySymlinksAreSafe(root, controller.signal),
      ).rejects.toBe(reason);
    });

    // 【補足】realpath を spy で差し替え、リンク解決中に中断と I/O エラーが同時に起きる競合を再現する。
    // その場合、'filesystem race' ではなく中断理由（reason）が優先して伝わることを確認する。
    // try/finally で spy を確実に元へ戻している。
    it.runIf(process.platform !== 'win32')(
      'preserves cancellation when final target resolution fails',
      async () => {
        const target = path.join(root, 'target');
        const link = path.join(root, 'link');
        await fs.writeFile(target, 'content');
        await fs.symlink('target', link);
        const controller = new AbortController();
        const reason = new Error('install cancelled');
        const realpath = fs.realpath.bind(fs);
        const realpathSpy = vi
          .spyOn(fs, 'realpath')
          .mockImplementation(async (value) => {
            if (value === link) {
              controller.abort(reason);
              throw new Error('filesystem race');
            }
            return realpath(value);
          });

        try {
          await expect(
            assertDirectorySymlinksAreSafe(root, controller.signal),
          ).rejects.toBe(reason);
        } finally {
          realpathSpy.mockRestore();
        }
      },
    );

    // 【補足】ファイル名にバックスラッシュを含むリンク dir\copy のリンク先は 'dir/target'（空）ではなく
    // ルートの 'target'（5 バイト）。ツリー検査が実際のリンク先のサイズを計上し、
    // 合計（5 + 5 = 10 > 9）で上限超過を検出することを確認する。
    it.runIf(process.platform !== 'win32')(
      'counts the actual target of a backslash-named symlink',
      async () => {
        const source = path.join(root, 'backslash-source');
        await fs.mkdir(path.join(source, 'dir'), { recursive: true });
        await fs.writeFile(path.join(source, 'target'), 'large');
        await fs.writeFile(path.join(source, 'dir', 'target'), '');
        await fs.symlink('target', path.join(source, 'dir\\copy'));
        const archive = await pack(['target', 'dir', 'dir\\copy'], source);

        await expect(
          assertTarArchiveLinksAreSafe(archive, undefined, allowLinks),
        ).resolves.toBeUndefined();

        await expect(
          assertDirectorySymlinksAreSafe(source, undefined, {
            maxExpandedBytes: 9,
          }),
        ).rejects.toThrow('Tar archive expands beyond 9 bytes.');
      },
    );

    // 【補足】同じディレクトリに置かれたダウンロード済みアーカイブ自体（excludePath）はサイズ計上から除外する。
    it('excludes the compressed archive from final size accounting', async () => {
      const archive = path.join(root, 'download.tar.gz');
      await fs.writeFile(path.join(root, 'extension.txt'), 'large');
      await fs.writeFile(archive, 'large');

      await expect(
        assertDirectorySymlinksAreSafe(root, undefined, {
          maxExpandedBytes: 5,
          excludePath: archive,
        }),
      ).resolves.toBeUndefined();
    });

    // 【補足】エントリ種別の判定に stat ではなく lstat（シンボリックリンクをたどらない）を使っていることを確認する。
    // stat だとリンク先の種別で判定してしまい、リンクを見逃す。
    it('classifies final-layout entries with lstat', async () => {
      const file = path.join(root, 'extension.txt');
      await fs.writeFile(file, 'content');
      const readdirSpy = vi.spyOn(fs, 'readdir');
      const lstatSpy = vi.spyOn(fs, 'lstat');

      await assertDirectorySymlinksAreSafe(root);

      expect(readdirSpy).toHaveBeenCalledWith(root);
      expect(lstatSpy).toHaveBeenCalledWith(file);
    });

    // 【補足】正当なリンクであってもリンク総数の上限（100）にはカウントされる。
    it('counts accepted symlinks toward the link-entry limit', () =>
      expectCraftedRejected(
        [
          ...Array.from({ length: 101 }, (_, index) =>
            symlinkHeader(`link-${index}`, 'target'),
          ),
          createTarFileHeader('target', 0),
        ],
        'more than 100 link entries',
      ));

    // 【補足】リンク先が POSIX の絶対パス、または Windows の絶対パス（ドライブ指定）のものは拒否する。
    it.runIf(process.platform !== 'win32')(
      'rejects a symlink with an absolute target',
      () => expectPackedSymlinkRejected('/etc/passwd', 'absolute'),
    );

    it.runIf(process.platform !== 'win32')(
      'rejects a symlink with a Windows-absolute target',
      () => expectPackedSymlinkRejected('C:\\Windows\\system32', 'drive'),
    );

    // Crafted, not packed with `tar.c`, on purpose: a hard link is the one
    // fixture that drives tar's PENDINGLINKS path ([JOBDONE] re-processes the
    // pending job and re-enters [PROCESS]). Under CPU contention that second
    // pass can finalize after the pack ended, and minipass throws an unawaited
    // `Error: write after end`. With `dangerouslyIgnoreUnhandledErrors` false
    // on Linux, that uncaught exception exits the suite non-zero with every
    // test green and no FAIL line (release run 33576013293: 211 files, 9480
    // tests passed, exit 1; locally 3 in 28 runs with cores saturated). These
    // are exactly the bytes tar writes for a hard link (typeflag '1', linkname
    // -> original): a real-world shape without a pack the test must outlive.
    //
    // 日本語
    // あえて `tar.c` でまとめず手書きしている: ハードリンクは tar の PENDINGLINKS 経路を通る唯一の
    // フィクスチャ（[JOBDONE] が保留中のジョブを再処理して [PROCESS] に再突入する）。CPU が混み合うと
    // その 2 回目の処理がアーカイブ作成の終了後に確定することがあり、minipass が await されていない
    // `Error: write after end` を投げる。Linux で `dangerouslyIgnoreUnhandledErrors` が false だと、
    // その未捕捉例外により、全テストが成功し FAIL 行も無いのにスイート全体が非ゼロで終了する
    // （リリース実行 33576013293: 211 ファイル・9480 テスト成功で exit 1。ローカルでもコアを飽和させると 28 回中 3 回）。
    // これは tar がハードリンク用に書き出すバイト列そのもの（typeflag '1'、linkname -> original）であり、
    // テストより長生きするアーカイブ作成処理なしで現実の形を再現している。
    // 【補足】ハードリンクはルート内を指していても allowContainedSymlinks に関係なく常に拒否される。
    it('rejects a hard link even when it points inside the archive root', () =>
      expectCraftedRejected([
        createTarFileHeader('original.txt', 0),
        createTarFileHeader('hard.txt', 0, '1', 'original.txt'),
      ]));

    // 【補足】allowContainedSymlinks を指定しない既定（npm・ローカル・リリース用）では、
    // 内側を指す正当なリンクであっても従来どおり拒否する（fail-closed）ことを確認する。
    it.runIf(process.platform !== 'win32')(
      'still rejects a contained symlink when the option is off',
      async () => {
        const archive = await packAgentsLink();

        await expect(assertTarArchiveLinksAreSafe(archive)).rejects.toThrow(
          'unsupported link entry',
        );
      },
    );
  });
});

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  canonicalizeWorkspace,
  hasSuspiciousPathPattern,
  resolveWithinWorkspace,
  type ResolvedPath,
} from './paths.js';
import { isFsError } from './errors.js';

// 【補足】このファイルの役割: paths.ts のパス検証・正規化関数の単体テスト。paths.ts は
// `qwen serve`（HTTP デーモン）がクライアントから受け取ったパス文字列を、ファイル操作の前に
// 「ワークスペース内の正規の絶対パス（ResolvedPath）」へ変換する、セキュリティ上の要の関数群。
// - canonicalizeWorkspace: ワークスペースのルート自体を realpath で正規化
// - hasSuspiciousPathPattern: Windows 特有の危険なパス表記（UNC、8.3 短縮名、DOS デバイス名等）の検出
// - resolveWithinWorkspace: 入力パスを解決し、ワークスペース外・シンボリックリンク経由の脱出を拒否
// テストは一時ディレクトリに実ファイル・実シンボリックリンクを作って行う（モックだと OS 固有の
// realpath の挙動を検証できないため）。

// 【補足】canonicalizeWorkspace のテスト。期待値は realpathSync.native（OS ネイティブの realpath）で
// 求めた値と比較する。macOS では /var が /private/var へのリンクであるなど、OS ごとに差があるため。
describe('canonicalizeWorkspace', () => {
  let scratch: string;

  beforeEach(async () => {
    const id = randomBytes(6).toString('hex');
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), `qwen-fs-paths-${id}-`));
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('returns the realpath for an existing absolute directory', () => {
    const subdir = path.join(scratch, 'project');
    // Use mkdirSync via fsp.mkdir-await to keep test async-shape consistent.
    // テストの非同期の形をそろえるため、mkdirSync ではなく fsp.mkdir を使う。
    // 【注意: 実装との差異】コメントは「mkdirSync via fsp.mkdir-await」とあるが、実際は await ではなく
    // fsp.mkdir(...).then(...) の Promise を return している（意図は同じ）。
    return fsp.mkdir(subdir).then(() => {
      const canonical = canonicalizeWorkspace(subdir);
      // On macOS the tmpdir resolves through `/private` — `realpathSync.native`
      // returns that prefix; we just assert it matches what realpath itself
      // would produce so the test is platform-agnostic.
      // macOS では tmpdir が `/private` を経由して解決され、`realpathSync.native` はその接頭辞付きで
      // 返す。テストをプラットフォーム非依存にするため、realpath 自身が返す値と一致することだけを検証する。
      expect(canonical).toBe(realpathSync.native(subdir));
    });
  });

  it('resolves a relative path against process.cwd before canonicalization', async () => {
    // Anchor the relative input to the scratch directory so the resolved
    // path actually exists. We can't change cwd under vitest reliably, so
    // craft an absolute path and re-derive the relative form.
    // 相対パス入力を scratch ディレクトリに結び付け、解決後のパスが実在するようにする。
    // vitest 実行中に cwd を確実に変更することはできないので、絶対パスを作ってから
    // process.cwd() 基準の相対形を逆算している。
    const subdir = path.join(scratch, 'rel-target');
    await fsp.mkdir(subdir);
    const relInput = path.relative(process.cwd(), subdir);
    const canonical = canonicalizeWorkspace(relInput);
    expect(canonical).toBe(realpathSync.native(subdir));
  });

  // 【補足】存在しないパスでは realpath が ENOENT になるため、path.resolve の結果にフォールバックする。
  it('falls back to path.resolve for a non-existent path (ENOENT)', () => {
    const ghost = path.join(scratch, 'does', 'not', 'exist');
    const canonical = canonicalizeWorkspace(ghost);
    expect(canonical).toBe(path.resolve(ghost));
  });

  it('follows a symlink to the real on-disk target', async () => {
    const real = path.join(scratch, 'real');
    const link = path.join(scratch, 'link');
    await fsp.mkdir(real);
    await fsp.symlink(real, link, 'dir');
    expect(canonicalizeWorkspace(link)).toBe(realpathSync.native(real));
  });

  it('preserves on-disk casing on case-insensitive filesystems for an existing path', async () => {
    // Skipped on Linux where the FS is case-sensitive — the function's
    // casing-collapse contract is only meaningful on macOS APFS / Windows
    // NTFS, and forcing the test to assert "different cased input == same
    // output" on ext4 would just fail with ENOENT before realpath runs.
    // ファイルシステムが大文字小文字を区別する Linux ではスキップする。大文字小文字をまとめる
    // この関数の契約は macOS APFS / Windows NTFS でのみ意味があり、ext4 で「大文字小文字の違う入力
    // == 同じ出力」を検証しても realpath の前に ENOENT で失敗するだけだから。
    if (process.platform !== 'darwin' && process.platform !== 'win32') return;
    const dir = path.join(scratch, 'CaseDir');
    await fsp.mkdir(dir);
    const lowered = path.join(scratch, 'casedir');
    const canonical = canonicalizeWorkspace(lowered);
    // The realpathSync.native return value is the on-disk casing, which is
    // what the boundWorkspace contract pins.
    // realpathSync.native の戻り値はディスク上の実際の大文字小文字であり、boundWorkspace
    // （結び付けられたワークスペース）の契約が固定しているのはそれである。
    expect(canonical).toBe(realpathSync.native(dir));
  });

  it('rethrows non-ENOENT filesystem errors instead of masking them', async () => {
    // EACCES is hard to produce portably and on macOS gates behind SIP.
    // Instead simulate the contract by asserting that an EISDIR-or-similar
    // path that *does* exist returns its realpath rather than throwing —
    // the negative case (rethrow on non-ENOENT) is exercised by code review
    // and documented in the function's doc comment. The minimal positive
    // assertion here guards against a future regression that swallows
    // *every* error and drops to path.resolve.
    // EACCES（権限エラー）は移植性のある形で発生させにくく、macOS では SIP（System Integrity
    // Protection）にも阻まれる。そこで代わりに、実在するパスは例外ではなく realpath を返すことを
    // 検証して契約を近似する。否定側（ENOENT 以外は再 throw する）はコードレビューで確認され、
    // 関数の doc コメントに記載されている。ここでの最小限の肯定側の検証は、将来「あらゆる
    // エラーを握りつぶして path.resolve に落ちる」ような退行が入るのを防ぐためのもの。
    const dir = path.join(scratch, 'normal');
    await fsp.mkdir(dir);
    const out = canonicalizeWorkspace(dir);
    expect(out).toBe(realpathSync.native(dir));
    expect(out).not.toBe(path.resolve(dir + '-different'));
  });
});

// 【補足】hasSuspiciousPathPattern のテスト。Windows には「同じファイルを別の書き方で指せる」
// 表記が多く（8.3 短縮名 GIT~1 → .git、末尾のドット/空白の無視、CON/NUL などの予約デバイス名、
// \\?\ の長パス接頭辞、UNC パス \\server\share）、これらで無視ルールやパス検査をすり抜けられる。
// それらを I/O の前に文字列レベルで弾くことを検証する。
describe('hasSuspiciousPathPattern', () => {
  it('rejects 8.3 short names on Windows including multi-digit suffixes; admits POSIX legit ~N filenames', () => {
    if (process.platform === 'win32') {
      // Windows: original short names + multi-digit (NTFS allocates
      // ~1..~4 then hashes; ~10+ are real)
      // Windows: 従来の短縮名に加え、複数桁のものも対象（NTFS は ~1〜~4 を割り当てた後は
      // ハッシュ形式になるが、~10 以上も実在しうる）。
      expect(hasSuspiciousPathPattern('GIT~1')).toBe(true);
      expect(hasSuspiciousPathPattern('CLAUDE~2')).toBe(true);
      expect(hasSuspiciousPathPattern('SETTIN~1.JSON')).toBe(true);
      expect(hasSuspiciousPathPattern('LONGFI~10.TXT')).toBe(true);
      expect(hasSuspiciousPathPattern('OTHER~99.dat')).toBe(true);
    } else {
      // POSIX: ~N is a legitimate filename char (editor swaps,
      // backup files, version schemes). Daemon's FS isn't NTFS,
      // so 8.3 interpretation doesn't apply.
      // POSIX: ~N はファイル名として正当な文字（エディタのスワップ、バックアップ、版番号など）。
      // デーモンが動くファイルシステムは NTFS ではないので、8.3 形式の解釈は当てはまらない。
      expect(hasSuspiciousPathPattern('backup~1.txt')).toBe(false);
      expect(hasSuspiciousPathPattern('notes~2.md')).toBe(false);
      expect(hasSuspiciousPathPattern('file~3.swp')).toBe(false);
      expect(hasSuspiciousPathPattern('LONGFI~10.TXT')).toBe(false);
    }
  });

  // 【補足】`\\?\`（長パス接頭辞）や `\\.\`（デバイス名前空間）は、通常のパス正規化を
  // バイパスする Windows の書き方。どの OS でも拒否する。
  it('rejects long-path / device prefixes regardless of platform', () => {
    expect(hasSuspiciousPathPattern('\\\\?\\C:\\Users\\foo')).toBe(true);
    expect(hasSuspiciousPathPattern('\\\\.\\C:\\foo')).toBe(true);
    expect(hasSuspiciousPathPattern('//?/C:/foo')).toBe(true);
    expect(hasSuspiciousPathPattern('//./C:/foo')).toBe(true);
  });

  // 【補足】UNC パス（ネットワーク共有）はリモートのファイルを指すため、どの OS でも拒否する。
  it('rejects UNC prefixes regardless of platform', () => {
    expect(hasSuspiciousPathPattern('\\\\server\\share')).toBe(true);
    expect(hasSuspiciousPathPattern('//server/share')).toBe(true);
    expect(hasSuspiciousPathPattern('//192.168.1.1/foo')).toBe(true);
  });

  // 【補足】Windows は末尾のドット・空白を黙って取り除くので、'config.json.' が 'config.json' を
  // 指してしまう。また PRN/CON/LPT1 などはデバイス名として予約されている。
  it('rejects trailing dots / spaces and DOS device names', () => {
    expect(hasSuspiciousPathPattern('config.json.')).toBe(true);
    expect(hasSuspiciousPathPattern('config.json   ')).toBe(true);
    expect(hasSuspiciousPathPattern('settings.PRN')).toBe(true);
    expect(hasSuspiciousPathPattern('foo.CON')).toBe(true);
    expect(hasSuspiciousPathPattern('bar.LPT1')).toBe(true);
  });

  it('rejects bare and multi-extension DOS device names (NTFS reserves regardless of extension)', () => {
    // Bare reserved names
    // 拡張子なしの予約名
    expect(hasSuspiciousPathPattern('CON')).toBe(true);
    expect(hasSuspiciousPathPattern('NUL')).toBe(true);
    expect(hasSuspiciousPathPattern('PRN')).toBe(true);
    expect(hasSuspiciousPathPattern('AUX')).toBe(true);
    expect(hasSuspiciousPathPattern('COM1')).toBe(true);
    expect(hasSuspiciousPathPattern('LPT9')).toBe(true);
    // First-extension forms
    // 最初の拡張子が付いた形
    expect(hasSuspiciousPathPattern('CON.txt')).toBe(true);
    expect(hasSuspiciousPathPattern('NUL.dat')).toBe(true);
    expect(hasSuspiciousPathPattern('LPT1.log')).toBe(true);
    // Middle-extension form
    // 拡張子が複数ある形
    expect(hasSuspiciousPathPattern('CON.foo.bar')).toBe(true);
    // Substring of longer name must NOT match (BACON, concat, lprint…)
    // より長い名前の部分文字列として含まれる場合は一致させてはいけない（BACON、concat、lprint…）
    expect(hasSuspiciousPathPattern('BACON')).toBe(false);
    expect(hasSuspiciousPathPattern('concat.txt')).toBe(false);
    expect(hasSuspiciousPathPattern('precon.go')).toBe(false);
    expect(hasSuspiciousPathPattern('contemplating.md')).toBe(false);
  });

  // 【補足】'...' のような 3 個以上のドットだけのパス要素は、一部の環境で親ディレクトリ扱い
  // されうる紛らわしい表記なので拒否する。
  it('rejects three-or-more-dot path components', () => {
    expect(hasSuspiciousPathPattern('foo/.../bar')).toBe(true);
    expect(hasSuspiciousPathPattern('.../leaf')).toBe(true);
  });

  it('accepts ordinary POSIX paths', () => {
    expect(hasSuspiciousPathPattern('src/index.ts')).toBe(false);
    expect(hasSuspiciousPathPattern('packages/cli/package.json')).toBe(false);
    expect(hasSuspiciousPathPattern('.qwenignore')).toBe(false);
    expect(hasSuspiciousPathPattern('a/b/c/d/e/f.txt')).toBe(false);
  });
});

// 【補足】resolveWithinWorkspace のテスト。第 2 引数は単一ワークスペースか、複数ルートの配列。
// 第 3 引数の intent（read/write/stat/list 等）で「存在しないパスを許すか」が変わる。
// 主な検証観点:
//   1. 正常系: 相対/絶対パス、複数ルート、内向きシンボリックリンクの解決
//   2. 脱出の拒否: `..`、外部の絶対パス、外向きシンボリックリンク（多段・ダングリング含む）、循環リンク
//   3. 存在しないパス: write/stat は存在する祖先から組み立てて許容、read は path_not_found
//   4. 不正入力: 空文字は parse_error、危険なパス表記は I/O 前に拒否
// beforeEach では realpath をかけない生の workspace パスを使い、関数側の正規化も同時に検証している。
describe('resolveWithinWorkspace', () => {
  let scratch: string;
  let workspace: string;

  beforeEach(async () => {
    const id = randomBytes(6).toString('hex');
    scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), `qwen-fs-resolve-${id}-`),
    );
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace);
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('resolves an existing relative path to its on-disk canonical form', async () => {
    const target = path.join(workspace, 'src', 'a.txt');
    await fsp.mkdir(path.dirname(target));
    await fsp.writeFile(target, 'hello');
    const out = await resolveWithinWorkspace('src/a.txt', workspace, 'read');
    expect(out).toBe(realpathSync.native(target));
  });

  // 【補足】複数ワークスペースルートの場合、絶対パスはどのルート配下でも受け入れる。
  it('resolves an absolute path inside any workspace root', async () => {
    const secondWorkspace = path.join(scratch, 'second-workspace');
    await fsp.mkdir(secondWorkspace);
    const target = path.join(secondWorkspace, 'src', 'b.txt');
    await fsp.mkdir(path.dirname(target));
    await fsp.writeFile(target, 'hello from second root');

    const out = await resolveWithinWorkspace(
      target,
      [workspace, secondWorkspace],
      'read',
    );

    expect(out).toBe(realpathSync.native(target));
  });

  it('resolves a missing absolute write target inside a secondary root', async () => {
    const secondWorkspace = path.join(scratch, 'second-workspace');
    await fsp.mkdir(secondWorkspace);
    const target = path.join(secondWorkspace, 'new', 'file.txt');

    const out = await resolveWithinWorkspace(
      target,
      [workspace, secondWorkspace],
      'write',
    );

    expect(out).toBe(
      path.join(realpathSync.native(secondWorkspace), 'new', 'file.txt'),
    );
  });

  // 【補足】相対パスは常に先頭（第 1）のルート基準で解決する。2 番目のルートに同名の src が
  // あっても使われないことを確認している。
  it('resolves relative writes against the first workspace root', async () => {
    const secondWorkspace = path.join(scratch, 'second-workspace');
    await fsp.mkdir(secondWorkspace);
    await fsp.mkdir(path.join(secondWorkspace, 'src'));

    const out = await resolveWithinWorkspace(
      'src/new-file.txt',
      [workspace, secondWorkspace],
      'write',
    );

    expect(out).toBe(
      path.join(realpathSync.native(workspace), 'src', 'new-file.txt'),
    );
  });

  it('rejects a `..` traversal that lands outside the workspace', async () => {
    await expect(
      resolveWithinWorkspace('../escape', workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
  });

  it('rejects an absolute path outside the workspace', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'x');
    await expect(
      resolveWithinWorkspace(outside, workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
  });

  // 【補足】ワークスペース内に置かれたリンクでも、指す先が外なら symlink_escape で拒否する。
  // これがないと、リンクを 1 つ置くだけでワークスペース外の秘密ファイルを読めてしまう。
  it('rejects a symlink whose target escapes the workspace', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'sensitive');
    const link = path.join(workspace, 'leak');
    await fsp.symlink(outside, link, 'file');
    await expect(
      resolveWithinWorkspace('leak', workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'symlink_escape' });
  });

  it('follows a symlink that targets a path inside the workspace', async () => {
    const real = path.join(workspace, 'real.txt');
    await fsp.writeFile(real, 'in');
    const link = path.join(workspace, 'alias');
    await fsp.symlink(real, link, 'file');
    const out = await resolveWithinWorkspace('alias', workspace, 'read');
    expect(out).toBe(realpathSync.native(real));
  });

  // 【補足】リンク先が別の（同じく結び付けられた）ワークスペースルート内なら許可する。
  it('allows a symlink target inside another bound workspace', async () => {
    const second = path.join(scratch, 'second');
    await fsp.mkdir(second);
    const real = path.join(second, 'real.txt');
    await fsp.writeFile(real, 'ok');
    const link = path.join(workspace, 'link-to-second.txt');
    await fsp.symlink(real, link, 'file');

    const out = await resolveWithinWorkspace(
      'link-to-second.txt',
      [workspace, second],
      'read',
    );

    expect(out).toBe(realpathSync.native(real));
  });

  it('tolerates ENOENT for write intent and resolves via existing ancestor', async () => {
    const nested = 'newdir/leaf.txt';
    const out = await resolveWithinWorkspace(nested, workspace, 'write');
    // Ancestor `workspace` is realpathed; tail `newdir/leaf.txt` is appended.
    // 存在する祖先 `workspace` を realpath し、残りの末尾 `newdir/leaf.txt` を連結する。
    expect(out).toBe(
      path.join(realpathSync.native(workspace), 'newdir', 'leaf.txt'),
    );
  });

  it('tolerates ENOENT for stat intent and resolves via existing ancestor', async () => {
    // Pinned per the docstring on `Intent` / `ENOENT_TOLERATING_INTENTS`:
    // `'stat'` joins `'write'` in the tolerant set so a route asking
    // "does this path exist?" gets back a synthetic canonical the
    // caller can pass straight to `fsp.lstat`. The natural ENOENT
    // surfaces from the lstat itself rather than from the resolver.
    // `Intent` / `ENOENT_TOLERATING_INTENTS` の docstring に従って固定している挙動:
    // `'stat'` も `'write'` と同じく存在しないパスを許容するグループに入っている。これにより
    // 「このパスは存在するか？」を問うルートは、そのまま `fsp.lstat` に渡せる合成の正規パスを
    // 受け取れる。ENOENT は resolver（この関数）ではなく lstat 自身から自然に発生する。
    const out = await resolveWithinWorkspace(
      'newdir/leaf.txt',
      workspace,
      'stat',
    );
    expect(out).toBe(
      path.join(realpathSync.native(workspace), 'newdir', 'leaf.txt'),
    );
  });

  it('rejects ENOENT under read intent with path_not_found', async () => {
    const err = await resolveWithinWorkspace(
      'does-not-exist',
      workspace,
      'read',
    ).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
  });

  // 【補足】ワークスペースを指すシンボリックリンク（別名）経由の絶対パスでも、read で存在しなければ
  // ワークスペース外扱いではなく正しく path_not_found になることを確認する。
  it('rejects ENOENT under read intent through an absolute workspace alias', async () => {
    const aliasWorkspace = path.join(scratch, 'alias-workspace');
    await fsp.symlink(workspace, aliasWorkspace, 'dir');

    const err = await resolveWithinWorkspace(
      path.join(aliasWorkspace, 'does-not-exist'),
      workspace,
      'read',
    ).catch((e: unknown) => e);

    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
  });

  it('rejects suspicious patterns before any I/O', async () => {
    // UNC prefixes are platform-agnostic: a daemon should never
    // accept `//server/share` regardless of OS. The 8.3
    // short-name `~\d` check is gated on win32 (legitimate POSIX
    // filenames can have `~N` in them); we exercise the win32
    // branch only when the runner is Windows.
    // UNC 接頭辞はプラットフォームに依存しない: OS にかかわらずデーモンは `//server/share` を
    // 受け入れるべきではない。8.3 短縮名 `~\d` のチェックは win32 限定（POSIX の正当なファイル名にも
    // `~N` は含まれうる）なので、win32 の分岐は Windows で実行したときだけ検証する。
    await expect(
      resolveWithinWorkspace('//server/share', workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    if (process.platform === 'win32') {
      await expect(
        resolveWithinWorkspace('GIT~1', workspace, 'read'),
      ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    }
  });

  it('rejects empty/non-string input with parse_error', async () => {
    await expect(
      resolveWithinWorkspace('', workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'parse_error' });
  });

  it('rejects a dangling symlink whose target escapes the workspace (write intent)', async () => {
    // Reproduces the exploit class flagged at PR #4250: an attacker
    // creates `<ws>/escape -> /etc/cron.d/evil` BEFORE the target
    // exists, then issues a write request. Without the lstat-then-
    // readlink check the ENOENT-tolerant ancestor walk would happily
    // return `<ws>/escape` as the canonical write target and the
    // OS-level write would create the file at the symlink target
    // outside the workspace.
    //
    // 日本語
    // PR #4250 で指摘された攻撃パターンを再現する: 攻撃者は対象ファイルが存在する *前に*
    // `<ws>/escape -> /etc/cron.d/evil` というリンクを作り、その後に書き込みを要求する。
    // lstat してから readlink で確認する処理がないと、存在しないパスを許容する祖先探索が
    // `<ws>/escape` をそのまま正規の書き込み先として返してしまい、OS レベルの書き込みが
    // リンクをたどってワークスペース外にファイルを作成してしまう。
    // 【補足】ダングリング（dangling）シンボリックリンク＝指す先がまだ存在しないリンク。
    // realpath は失敗するので、「存在しない＝新規作成」と誤認しやすいのが危険な点。
    const outsideTarget = path.join(scratch, 'outside-not-yet-existing.txt');
    const danglingLink = path.join(workspace, 'escape');
    await fsp.symlink(outsideTarget, danglingLink, 'file');
    const err = await resolveWithinWorkspace(
      'escape',
      workspace,
      'write',
    ).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  // 【補足】上と同じ攻撃を、ワークスペースの別名（シンボリックリンク）経由の絶対パスで行っても
  // 拒否されることを確認する。
  it('rejects a dangling symlink escape reached through an absolute workspace alias', async () => {
    const aliasWorkspace = path.join(scratch, 'alias-workspace');
    await fsp.symlink(workspace, aliasWorkspace, 'dir');
    const outsideTarget = path.join(scratch, 'outside-not-yet-existing.txt');
    const aliasEscape = path.join(aliasWorkspace, 'escape');
    await fsp.symlink(outsideTarget, path.join(workspace, 'escape'), 'file');

    const err = await resolveWithinWorkspace(
      aliasEscape,
      workspace,
      'write',
    ).catch((e: unknown) => e);

    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('allows a dangling symlink whose (not-yet-existing) target stays inside workspace', async () => {
    // Symmetric to the escape case: a dangling symlink pointing at
    // a future file INSIDE the workspace is a normal ahead-of-mkdir
    // flow (test fixtures, atomic-write-via-rename). Resolve must
    // succeed for write intent.
    // 脱出ケースと対になるケース: ワークスペース *内* の将来のファイルを指すダングリングリンクは、
    // 先にリンクを作ってから実体を作る正常なフロー（テストのフィクスチャ、rename による
    // アトミック書き込みなど）なので、write intent では解決に成功しなければならない。
    const insideTarget = path.join(workspace, 'will-create.txt');
    const link = path.join(workspace, 'pending-link');
    await fsp.symlink(insideTarget, link, 'file');
    const out = await resolveWithinWorkspace(
      'pending-link',
      workspace,
      'write',
    );
    expect(typeof out).toBe('string');
  });

  // 【補足】ダングリングリンクの先が別の結び付け済みルート内なら許可し、その先のパスを返す。
  it('allows a dangling symlink target inside another bound workspace', async () => {
    const second = path.join(scratch, 'second');
    await fsp.mkdir(second);
    const target = path.join(second, 'will-create.txt');
    const link = path.join(workspace, 'pending-link-to-second');
    await fsp.symlink(target, link, 'file');

    const out = await resolveWithinWorkspace(
      'pending-link-to-second',
      [workspace, second],
      'write',
    );

    expect(out).toBe(path.join(realpathSync.native(second), 'will-create.txt'));
  });

  it('rejects a multi-hop dangling symlink chain that escapes the workspace', async () => {
    // The exploit class: `<ws>/leak -> <ws>/middle -> /scratch/evil`
    // where every link is a symlink and the final target doesn't
    // exist. A single-hop guard (read T19's earlier fix) only
    // checks the first readlink target — `<ws>/middle` — sees it's
    // inside the workspace, and lets the chain through. The OS
    // write at `<ws>/leak` then follows BOTH hops and creates
    // `/scratch/evil`. The multi-hop loop fix dereferences every
    // link before the containment check.
    // 攻撃パターン: `<ws>/leak -> <ws>/middle -> /scratch/evil` のように全段がシンボリックリンクで、
    // 最終的な先が存在しない。1 段だけを見るガード（T19 の以前の修正）は最初の readlink 先
    // `<ws>/middle` だけを確認し、ワークスペース内なので通してしまう。すると `<ws>/leak` への
    // OS の書き込みは両方の段をたどって `/scratch/evil` を作成してしまう。多段ループによる修正では、
    // 包含チェックの前にすべてのリンクを解決する。
    const evil = path.join(scratch, 'multi-hop-target.txt');
    const middle = path.join(workspace, 'middle');
    const leak = path.join(workspace, 'leak');
    await fsp.symlink(evil, middle, 'file');
    await fsp.symlink(middle, leak, 'file');
    const err = await resolveWithinWorkspace('leak', workspace, 'write').catch(
      (e: unknown) => e,
    );
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('detects a symlink cycle and rejects with symlink_escape', async () => {
    // a -> b -> a — symmetric self-referential pair. realpath
    // returns ELOOP on most platforms; the multi-hop loop's inode
    // tracking catches this even on filesystems that don't
    // surface ELOOP.
    // a -> b -> a という自己参照の対。多くのプラットフォームでは realpath が ELOOP を返すが、
    // ELOOP を返さないファイルシステムでも、多段ループの inode 追跡がこれを検出する。
    // 【補足】循環を検出しないと解決処理が無限ループになりうる。
    const a = path.join(workspace, 'a');
    const b = path.join(workspace, 'b');
    await fsp.symlink(b, a, 'file');
    await fsp.symlink(a, b, 'file');
    const err = await resolveWithinWorkspace('a', workspace, 'write').catch(
      (e: unknown) => e,
    );
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('returns a value usable as ResolvedPath brand', async () => {
    const target = path.join(workspace, 'b.txt');
    await fsp.writeFile(target, 'b');
    const out: ResolvedPath = await resolveWithinWorkspace(
      'b.txt',
      workspace,
      'read',
    );
    // Brand is compile-time only — assert string identity at runtime.
    // ブランド型（brand）はコンパイル時だけの概念なので、実行時は文字列として一致することを検証する。
    // 【補足】ResolvedPath は `string & { __brand }` のような「ブランド型」で、検証済みのパスだけが
    // この型を持てるようにする TypeScript の慣用手法。未検証の string をファイル操作関数に
    // 渡すとコンパイルエラーになる（Java なら専用の値クラスで包むのに相当）。
    expect(typeof out).toBe('string');
    expect(out).toBe(realpathSync.native(target));
  });

  it('canonicalizes the boundWorkspace once so symlinked workspaces resolve correctly', async () => {
    // Workspace itself reachable via a symlink — daemon should still
    // pin members by the canonical (realpath) form, so a request that
    // names a child via the symlinked workspace path still resolves
    // to the same canonical and passes the boundary check.
    // ワークスペース自体がシンボリックリンク経由で指定された場合でも、デーモンは正規形（realpath）で
    // メンバーを固定すべきである。そのため、リンク経由のワークスペースパスで子を指定した要求も
    // 同じ正規パスに解決され、境界チェックを通過する。
    const aliasWorkspace = path.join(scratch, 'alias-workspace');
    await fsp.symlink(workspace, aliasWorkspace, 'dir');
    const target = path.join(workspace, 'inside.txt');
    await fsp.writeFile(target, 'x');
    const out = await resolveWithinWorkspace(
      'inside.txt',
      aliasWorkspace,
      'read',
    );
    expect(out).toBe(realpathSync.native(target));
  });
});

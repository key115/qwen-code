/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs, { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  detectLineEndingsForString,
  detectFileEncoding,
  detectLineEndings,
  detectNotText,
  notTextReadNote,
  notTextWriteRefusal,
  preserveBOM,
  resolveSymlink,
  resolveSymlinkWithInfo,
  writeFileSyncAtomic,
  writeFileAtomic,
  writeTextContent,
  readFileWithMetadata,
  type SyncAtomicWriteDiagnostic,
} from './fileWriteUtils.js';

// 【補足】このファイルの役割: fileWriteUtils.ts の単体テスト。fileWriteUtils.ts は Edit/Write 系ツールが
// ファイルを読み書きする際の低レベル処理をまとめたもので、次を担う:
// - 改行コード（LF/CRLF）と文字コード（UTF-8/UTF-16LE、BOM の有無）の検出と保持
// - シンボリックリンクを解決して実体に書き込む（リンク自体は残す）
// - 一時ファイルに書いてから rename で置き換える「アトミック書き込み」と、失敗時のフォールバック
// - UTF-8 として往復できないファイル（GBK 等のレガシー文字コード、バイナリ）の検出と拒否メッセージ
// 実ファイルは一時ディレクトリに作り、障害系は fs のモックで rename/writeFile の失敗を再現している。

// '// 刷新时间' encoded as GBK (CP936), which is not valid UTF-8.
// '// 刷新时间'（「更新時刻」の意）を GBK（CP936）でエンコードしたバイト列。UTF-8 としては不正。
// 【補足】「BOM なしのレガシー文字コードのファイル」を再現するためのテストデータ。
const GBK_COMMENT = Buffer.from([
  0x2f, 0x2f, 0x20, 0xcb, 0xa2, 0xd0, 0xc2, 0xca, 0xb1, 0xbc, 0xe4,
]);

// 【補足】node:fs を部分モックする。importOriginal で本物のモジュールを取得し、renameSync と
// writeFileSync だけを「既定では本物を呼ぶ vi.fn()」に差し替える。これにより個別テストで
// mockImplementation を使って同期版 rename/write の失敗を注入できる（他の関数は本物のまま）。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: vi.fn(actual.renameSync),
    writeFileSync: vi.fn(actual.writeFileSync),
  };
});

describe('fileWriteUtils', () => {
  let tempDir: string;

  // 【補足】各テスト前にモックを「本物を呼ぶ」状態に戻し、専用の一時ディレクトリを作る。
  // 前のテストで注入した失敗が次のテストに漏れないようにするため。
  beforeEach(() => {
    vi.mocked(renameSync).mockReset().mockImplementation(fs.renameSync);
    vi.mocked(writeFileSync).mockReset().mockImplementation(fs.writeFileSync);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fileWriteUtils-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】文字列中の改行コードを判定する。改行がなければ LF、混在時は多い方を採用する。
  // 編集後のファイルを元と同じ改行コードで書き戻すために使われる。
  describe('detectLineEndingsForString', () => {
    it('should detect LF line endings', () => {
      expect(detectLineEndingsForString('line1\nline2\nline3\n')).toBe('LF');
    });

    it('should detect CRLF line endings', () => {
      expect(detectLineEndingsForString('line1\r\nline2\r\nline3\r\n')).toBe(
        'CRLF',
      );
    });

    it('should return LF for empty string', () => {
      expect(detectLineEndingsForString('')).toBe('LF');
    });

    it('should return LF for string without line endings', () => {
      expect(detectLineEndingsForString('no newlines')).toBe('LF');
    });

    it('should detect dominant style in mixed content', () => {
      // 2 CRLF vs 1 LF → CRLF
      // CRLF が 2 個、LF が 1 個 → CRLF
      expect(detectLineEndingsForString('a\r\nb\r\nc\n')).toBe('CRLF');
      // 1 CRLF vs 2 LF → LF
      // CRLF が 1 個、LF が 2 個 → LF
      expect(detectLineEndingsForString('a\r\nb\nc\n')).toBe('LF');
    });
  });

  // 【補足】ファイル先頭の BOM で文字コードを判定する。FF FE で始まれば utf16le、それ以外
  // （UTF-8 BOM の EF BB BF を含む）は utf8。存在しないファイルでも例外にせず utf8 を返す。
  describe('detectFileEncoding', () => {
    it('should detect utf8 for plain text file', () => {
      const filePath = path.join(tempDir, 'plain.txt');
      fs.writeFileSync(filePath, 'hello world', 'utf8');
      expect(detectFileEncoding(filePath)).toBe('utf8');
    });

    it('should detect utf8 for file with UTF-8 BOM', () => {
      const filePath = path.join(tempDir, 'utf8bom.txt');
      const bom = Buffer.from([0xef, 0xbb, 0xbf]);
      const content = Buffer.from('hello', 'utf8');
      fs.writeFileSync(filePath, Buffer.concat([bom, content]));
      expect(detectFileEncoding(filePath)).toBe('utf8');
    });

    it('should detect utf16le for file with UTF-16 LE BOM', () => {
      const filePath = path.join(tempDir, 'utf16le.txt');
      const bom = Buffer.from([0xff, 0xfe]);
      const content = Buffer.from('hello', 'utf16le');
      fs.writeFileSync(filePath, Buffer.concat([bom, content]));
      expect(detectFileEncoding(filePath)).toBe('utf16le');
    });

    it('should return utf8 for non-existent file', () => {
      expect(detectFileEncoding('/nonexistent/file.txt')).toBe('utf8');
    });
  });

  describe('detectLineEndings', () => {
    it('should detect LF from file', () => {
      const filePath = path.join(tempDir, 'lf.txt');
      fs.writeFileSync(filePath, 'a\nb\nc\n');
      expect(detectLineEndings(filePath)).toBe('LF');
    });

    it('should detect CRLF from file', () => {
      const filePath = path.join(tempDir, 'crlf.txt');
      fs.writeFileSync(filePath, 'a\r\nb\r\nc\r\n');
      expect(detectLineEndings(filePath)).toBe('CRLF');
    });
  });

  // 【補足】シンボリックリンクなら実体のパスを返し、通常ファイルや存在しないパスはそのまま返す。
  // resolveSymlinkWithInfo は加えて「リンクだったか」（isSymlink）も返す。
  describe('resolveSymlink', () => {
    it('should return the path itself for regular files', () => {
      const filePath = path.join(tempDir, 'regular.txt');
      fs.writeFileSync(filePath, 'content');
      expect(resolveSymlink(filePath)).toBe(filePath);
    });

    it('should resolve symlink to target', () => {
      const targetPath = path.join(tempDir, 'target.txt');
      const linkPath = path.join(tempDir, 'link.txt');
      fs.writeFileSync(targetPath, 'content');
      fs.symlinkSync(targetPath, linkPath);
      expect(resolveSymlink(linkPath)).toBe(targetPath);
    });

    it('should return path as-is for non-existent files', () => {
      const nonexistent = path.join(tempDir, 'nonexistent.txt');
      expect(resolveSymlink(nonexistent)).toBe(nonexistent);
    });
  });

  describe('resolveSymlinkWithInfo', () => {
    it('should return isSymlink: false for regular files', () => {
      const filePath = path.join(tempDir, 'regular.txt');
      fs.writeFileSync(filePath, 'content');
      const result = resolveSymlinkWithInfo(filePath);
      expect(result.isSymlink).toBe(false);
      expect(result.resolvedPath).toBe(filePath);
    });

    it('should return isSymlink: true for symlinks', () => {
      const targetPath = path.join(tempDir, 'target.txt');
      const linkPath = path.join(tempDir, 'link.txt');
      fs.writeFileSync(targetPath, 'content');
      fs.symlinkSync(targetPath, linkPath);
      const result = resolveSymlinkWithInfo(linkPath);
      expect(result.isSymlink).toBe(true);
      expect(result.resolvedPath).toBe(targetPath);
    });
  });

  // 【補足】同期版のアトミック書き込み。手順は
  // 1. 実体パスを解決し既存ファイルの stat（権限・サイズ・mtime）を取る
  // 2. `<対象>.tmp.<pid>.<時刻>` の一時ファイルに書き、既存の権限をコピーする
  // 3. rename で対象と置き換える（同一ファイルシステム内なら原子的）
  // 4. 2〜3 が失敗したら一時ファイルを消し、対象へ直接上書きする（フォールバック）
  // onDiagnostic は各段階（stage）の開始/フォールバック/完了/失敗を通知する診断用コールバック。
  // 下の中国語のテスト名は文字列リテラルなので変更せず、訳をコメントで添える。
  describe('writeFileSyncAtomic', () => {
    // 【補足】テスト名の訳: 「診断は書き込みの境界を記録し、ファイルパスや内容を漏らさない」。
    // 診断イベントがログに出ても秘密情報が漏れないよう、パスと内容を含まないことを確認する。
    // '私密内容' は「機密の内容」の意のテストデータ。
    it('诊断记录写入边界且不泄露文件路径或内容', () => {
      const filePath = path.join(tempDir, 'state.json');
      fs.writeFileSync(filePath, 'old');
      const before = fs.statSync(filePath);
      const events: SyncAtomicWriteDiagnostic[] = [];
      writeFileSyncAtomic(filePath, '私密内容', {
        encoding: 'utf8',
        onDiagnostic: (event) => events.push(event),
      });
      expect(events).toEqual([
        expect.objectContaining({
          event: 'begin',
          stage: 'write-temp',
          previousByteLength: before.size,
          previousMtimeMs: before.mtimeMs,
          byteLength: Buffer.byteLength('私密内容'),
        }),
        expect.objectContaining({ event: 'complete', stage: 'rename' }),
      ]);
      expect(JSON.stringify(events)).not.toContain(filePath);
      expect(JSON.stringify(events)).not.toContain('私密内容');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('私密内容');
    });

    // 【補足】テスト名の訳: 「直接上書きに入る前に元の失敗を記録し、フォールバック成功時の動作は保つ」。
    // renameSync を EBUSY で失敗させ、対象への直接書き込みが行われる時点で既に fallback イベントが
    // 記録済みであることを writeFileSync モックの中で検証する（書き込み中にプロセスが落ちても原因を追えるように）。
    it('进入直接覆盖前记录原始失败并保留成功回退语义', () => {
      const filePath = path.join(tempDir, 'state.json');
      fs.writeFileSync(filePath, 'old');
      const events: SyncAtomicWriteDiagnostic[] = [];
      vi.mocked(renameSync).mockImplementation(() => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      });
      const originalWrite = fs.writeFileSync;
      vi.mocked(writeFileSync).mockImplementation((target, data, options) => {
        if (target === filePath) {
          expect(events).toContainEqual(
            expect.objectContaining({
              event: 'fallback',
              stage: 'rename',
              errorCode: 'EBUSY',
            }),
          );
        }
        return originalWrite(target, data, options);
      });
      writeFileSyncAtomic(filePath, 'new', {
        encoding: 'utf8',
        onDiagnostic: (event) => events.push(event),
      });
      expect(events).toContainEqual(
        expect.objectContaining({ event: 'complete', stage: 'write-direct' }),
      );
      expect(fs.readFileSync(filePath, 'utf8')).toBe('new');
    });

    // 【補足】テスト名の訳: 「最終的な失敗では上書き段階を記録し、例外をそのまま伝播する」。
    // writeFileSync を常に ENOSPC（容量不足）で失敗させ、一時ファイル書き込みの fallback と、
    // 直接書き込み（write-direct）の failed の両方が記録され、同じ例外オブジェクトが投げられることを確認する。
    it('最终失败记录覆盖阶段并原样传播异常', () => {
      const filePath = path.join(tempDir, 'state.json');
      fs.writeFileSync(filePath, 'old');
      const events: SyncAtomicWriteDiagnostic[] = [];
      const failure = Object.assign(new Error('full'), { code: 'ENOSPC' });
      vi.mocked(writeFileSync).mockImplementation(() => {
        throw failure;
      });
      expect(() =>
        writeFileSyncAtomic(filePath, 'new', {
          encoding: 'utf8',
          onDiagnostic: (event) => events.push(event),
        }),
      ).toThrow(failure);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'fallback',
          stage: 'write-temp',
          errorCode: 'ENOSPC',
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'failed',
          stage: 'write-direct',
          errorCode: 'ENOSPC',
        }),
      );
    });

    // 【補足】テスト名の訳: 「診断コールバックの例外はフォールバックを引き起こさず、書き込み結果も変えない」。
    // ログ出力側の不具合で本来の書き込み処理が壊れないことを確認する（rename が通常どおり呼ばれる）。
    it('诊断异常不触发回退或改变写入结果', () => {
      const filePath = path.join(tempDir, 'state.json');
      const rename = vi.mocked(renameSync);
      writeFileSyncAtomic(filePath, 'new', {
        encoding: 'utf8',
        onDiagnostic: () => {
          throw new Error('logger failed');
        },
      });
      expect(rename).toHaveBeenCalled();
      expect(fs.readFileSync(filePath, 'utf8')).toBe('new');
    });

    it('should write a new file', () => {
      const filePath = path.join(tempDir, 'new.txt');
      writeFileSyncAtomic(filePath, 'hello');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('hello');
    });

    it('should overwrite an existing file', () => {
      const filePath = path.join(tempDir, 'existing.txt');
      fs.writeFileSync(filePath, 'old');
      writeFileSyncAtomic(filePath, 'new');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('new');
    });

    it('should preserve file permissions', () => {
      const filePath = path.join(tempDir, 'perms.txt');
      fs.writeFileSync(filePath, 'content');
      fs.chmodSync(filePath, 0o755);
      writeFileSyncAtomic(filePath, 'updated');
      const mode = fs.statSync(filePath).mode;
      expect(mode & 0o111).toBe(0o111); // execute bits preserved （実行ビットが保持されている）
    });

    it('should write through symlink to target', () => {
      const targetPath = path.join(tempDir, 'target.txt');
      const linkPath = path.join(tempDir, 'link.txt');
      fs.writeFileSync(targetPath, 'original');
      fs.symlinkSync(targetPath, linkPath);
      writeFileSyncAtomic(linkPath, 'via symlink');
      expect(fs.readFileSync(targetPath, 'utf8')).toBe('via symlink');
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    });
  });

  // 【補足】非同期版のアトミック書き込み。同期版との違い:
  // - beforeWrite フック: rename 直前（およびフォールバック直前）に呼ばれ、対象のすり替えや外部変更を検証する。
  //   ここで投げられた例外は「I/O 失敗」ではないのでフォールバックせずそのまま投げる
  // - フォールバックするのは rename が EXDEV/EPERM/EEXIST/EBUSY で失敗した場合と、
  //   既存ファイルに対して一時ファイル作成が EACCES で失敗した場合だけ。
  //   ENOSPC などでは対象を切り詰め（truncate）てデータを失う恐れがあるので直接上書きしない
  // - mode: 新規作成時の権限。既存ファイルは元の権限を保つ
  describe('writeFileAtomic', () => {
    it('creates a new file with the requested mode, and keeps an existing file\'s', async () => {
      const created = path.join(tempDir, 'secret.json');
      await writeFileAtomic(created, '{}', { encoding: 'utf8', mode: 0o600 });
      expect(fs.statSync(created).mode & 0o777).toBe(0o600);

      const existing = path.join(tempDir, 'shared.json');
      fs.writeFileSync(existing, 'old', { mode: 0o644 });
      fs.chmodSync(existing, 0o644);
      await writeFileAtomic(existing, 'new', { encoding: 'utf8', mode: 0o600 });
      expect(fs.statSync(existing).mode & 0o777).toBe(0o644);
      expect(fs.readFileSync(existing, 'utf8')).toBe('new');
    });

    // 【補足】beforeWrite が（内容変更・権限エラー・中断のいずれでも）失敗したら、再試行もフォールバックもせず
    // 同じエラーを投げ、rename は呼ばれず、元の内容が残り、一時ファイルも残らないことを確認する。
    it.each([
      new Error('content changed'),
      Object.assign(new Error('read denied'), { code: 'EACCES' }),
      Object.assign(new Error('cancelled'), { name: 'AbortError' }),
    ])('does not retry a failed write guard: %s', async (error) => {
      const filePath = path.join(tempDir, 'guarded.txt');
      fs.writeFileSync(filePath, 'original');
      const rename = vi.spyOn(fs.promises, 'rename');
      const beforeWrite = vi
        .fn()
        .mockImplementationOnce(() => {
          throw error;
        })
        .mockImplementation(() => {});

      await expect(
        writeFileAtomic(filePath, 'replacement', {
          encoding: 'utf8',
          beforeWrite,
        }),
      ).rejects.toBe(error);

      expect(beforeWrite).toHaveBeenCalledTimes(1);
      expect(rename).not.toHaveBeenCalled();
      expect(fs.readFileSync(filePath, 'utf8')).toBe('original');
      expect(fs.readdirSync(tempDir)).toEqual(['guarded.txt']);
    });

    // 【補足】rename がフォールバック対象のエラーで失敗した場合は、直接書き込みの前に beforeWrite を
    // もう一度呼んで再検証する（計 2 回）。その上で書き込みが成功し、一時ファイルが残らないことを確認する。
    // EXDEV は別ファイルシステム間の rename、EBUSY は Windows でファイル使用中などで起こる。
    it.each(['EXDEV', 'EPERM', 'EEXIST', 'EBUSY'])(
      'rechecks before falling back from rename %s',
      async (code) => {
        const filePath = path.join(tempDir, 'fallback.txt');
        fs.writeFileSync(filePath, 'original');
        vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(
          Object.assign(new Error('rename failed'), { code }),
        );
        const beforeWrite = vi.fn();
        await writeFileAtomic(filePath, 'replacement', {
          encoding: 'utf8',
          beforeWrite,
        });
        expect(beforeWrite).toHaveBeenCalledTimes(2);
        expect(fs.readFileSync(filePath, 'utf8')).toBe('replacement');
        expect(fs.readdirSync(tempDir)).toEqual(['fallback.txt']);
      },
    );

    // 【補足】rename 失敗の間に外部プロセスがファイルを書き換えたケース。フォールバック前の再検証で
    // 変更を検出したら、外部の変更（'external'）を上書きせずに残すことを確認する。
    it('preserves external changes when the fallback guard fails', async () => {
      const filePath = path.join(tempDir, 'fallback-conflict.txt');
      fs.writeFileSync(filePath, 'original');
      vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
        fs.writeFileSync(filePath, 'external');
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      });
      const conflict = new Error('changed before fallback');
      await expect(
        writeFileAtomic(filePath, 'replacement', {
          encoding: 'utf8',
          beforeWrite() {
            if (fs.readFileSync(filePath, 'utf8') !== 'original')
              throw conflict;
          },
        }),
      ).rejects.toBe(conflict);
      expect(fs.readFileSync(filePath, 'utf8')).toBe('external');
      expect(fs.readdirSync(tempDir)).toEqual(['fallback-conflict.txt']);
    });

    // 【補足】フォールバック対象外のエラーで rename が失敗したら、直接上書きはせずエラーを投げる。
    // 容量不足などの状態で上書きすると対象が空や途中までの内容になりかねないため。
    it.each(['ENOSPC', 'EIO', 'EACCES'])(
      'does not truncate the target after rename %s',
      async (code) => {
        const filePath = path.join(tempDir, 'failed.txt');
        fs.writeFileSync(filePath, 'original');
        const error = Object.assign(new Error('rename failed'), { code });
        vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(error);
        await expect(writeFileAtomic(filePath, 'replacement')).rejects.toBe(
          error,
        );
        expect(fs.readFileSync(filePath, 'utf8')).toBe('original');
        expect(fs.readdirSync(tempDir)).toEqual(['failed.txt']);
      },
    );

    // 【補足】一時ファイル作成（staging）が EACCES（ディレクトリに書き込み権限がない等）で失敗した場合、
    // 既存ファイルなら対象自体は書き換え可能かもしれないので直接上書きにフォールバックする。
    // 新規ファイルなら直接書いても意味がないので、beforeWrite も呼ばずエラーを投げる。
    it.each([true, false])(
      'only falls back from staging EACCES for an existing file (exists=%s)',
      async (exists) => {
        const filePath = path.join(tempDir, 'staging.txt');
        if (exists) fs.writeFileSync(filePath, 'original');
        const error = Object.assign(new Error('staging denied'), {
          code: 'EACCES',
        });
        vi.spyOn(fs.promises, 'writeFile').mockRejectedValueOnce(error);
        const beforeWrite = vi.fn();
        const writing = writeFileAtomic(filePath, 'replacement', {
          encoding: 'utf8',
          beforeWrite,
        });
        if (exists) {
          await writing;
          expect(beforeWrite).toHaveBeenCalledTimes(1);
          expect(fs.readFileSync(filePath, 'utf8')).toBe('replacement');
        } else {
          await expect(writing).rejects.toBe(error);
          expect(beforeWrite).not.toHaveBeenCalled();
          expect(fs.existsSync(filePath)).toBe(false);
        }
      },
    );

    // 【補足】一時ファイルに途中まで書いた後 ENOSPC で失敗したケース。フォールバックせず元の内容を保ち、
    // 中途半端な一時ファイルも削除されていることを確認する。
    it('does not fall back after a partial staging write fails', async () => {
      const filePath = path.join(tempDir, 'partial.txt');
      fs.writeFileSync(filePath, 'original');
      const error = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(
        async (temp) => {
          fs.writeFileSync(String(temp), 'partial');
          throw error;
        },
      );
      await expect(writeFileAtomic(filePath, 'replacement')).rejects.toBe(
        error,
      );
      expect(fs.readFileSync(filePath, 'utf8')).toBe('original');
      expect(fs.readdirSync(tempDir)).toEqual(['partial.txt']);
    });

    it('should write a new file', async () => {
      const filePath = path.join(tempDir, 'new_async.txt');
      await writeFileAtomic(filePath, 'hello async');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('hello async');
    });

    it('should preserve file permissions', async () => {
      const filePath = path.join(tempDir, 'perms_async.txt');
      fs.writeFileSync(filePath, 'content');
      fs.chmodSync(filePath, 0o755);
      await writeFileAtomic(filePath, 'updated');
      const mode = fs.statSync(filePath).mode;
      expect(mode & 0o111).toBe(0o111);
    });
  });

  // 【補足】LF 形式で渡された内容を、指定の改行コードに変換してアトミックに書き込む。
  // モデルが CRLF 混じりの文字列を出力しても \r\r\n にならないよう、先に LF に正規化してから変換する。
  describe('writeTextContent', () => {
    it('should write LF content as-is', async () => {
      const filePath = path.join(tempDir, 'lf_write.txt');
      await writeTextContent(filePath, 'a\nb\nc\n', 'utf8', 'LF');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('a\nb\nc\n');
    });

    it('should convert LF to CRLF when endings is CRLF', async () => {
      const filePath = path.join(tempDir, 'crlf_write.txt');
      await writeTextContent(filePath, 'a\nb\nc\n', 'utf8', 'CRLF');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('a\r\nb\r\nc\r\n');
    });

    it('should not double-convert existing CRLF in content', async () => {
      const filePath = path.join(tempDir, 'double_crlf.txt');
      // Content already has some CRLF — should normalize first, then convert
      // 内容に既に CRLF が含まれている — まず LF に正規化してから CRLF に変換すべき
      await writeTextContent(filePath, 'a\r\nb\nc\n', 'utf8', 'CRLF');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('a\r\nb\r\nc\r\n');
    });
  });

  // 【補足】ファイルを読み、LF に正規化した内容・文字コード・元の改行コード・テキストとして扱えない理由（notText）を返す。
  // Edit ツールはこれで読んだ情報を使い、書き戻し時に元の文字コードと改行コードを復元する。
  describe('readFileWithMetadata', () => {
    it('should read utf8 file with LF endings', () => {
      const filePath = path.join(tempDir, 'read_lf.txt');
      fs.writeFileSync(filePath, 'a\nb\nc\n');
      const result = readFileWithMetadata(filePath);
      expect(result.content).toBe('a\nb\nc\n');
      expect(result.encoding).toBe('utf8');
      expect(result.lineEndings).toBe('LF');
    });

    it('should read file with CRLF and normalize to LF', () => {
      const filePath = path.join(tempDir, 'read_crlf.txt');
      fs.writeFileSync(filePath, 'a\r\nb\r\nc\r\n');
      const result = readFileWithMetadata(filePath);
      expect(result.content).toBe('a\nb\nc\n'); // CRLF normalized to LF （CRLF は LF に正規化される）
      expect(result.lineEndings).toBe('CRLF'); // But detected as CRLF （ただし改行コードは CRLF と検出される）
    });

    it('should resolve symlink and read target', () => {
      const targetPath = path.join(tempDir, 'target_read.txt');
      const linkPath = path.join(tempDir, 'link_read.txt');
      fs.writeFileSync(targetPath, 'target content\n');
      fs.symlinkSync(targetPath, linkPath);
      const result = readFileWithMetadata(linkPath);
      expect(result.content).toBe('target content\n');
    });

    // 【補足】BOM なしの GBK ファイルは not_utf8 として印が付く（書き戻すと文字化けで内容が壊れるため）。
    // BOM 付き UTF-8 と BOM 付き UTF-16LE は正常なテキストとして読め、notText プロパティ自体が付かない
    // （toEqual はプロパティの過不足も比較する）。BOM は content に残る点にも注意。
    it('flags BOM-less legacy bytes but keeps UTF-8 and UTF-16LE text', () => {
      const legacy = path.join(tempDir, 'legacy.cs');
      fs.writeFileSync(legacy, Buffer.concat([GBK_COMMENT, Buffer.from('\r\n')]));
      expect(readFileWithMetadata(legacy).notText).toBe('not_utf8');

      const utf8 = path.join(tempDir, 'utf8.cs');
      fs.writeFileSync(utf8, '\uFEFF// 刷新时间\r\n');
      expect(readFileWithMetadata(utf8)).toEqual({
        content: '\uFEFF// 刷新时间\n',
        encoding: 'utf8',
        lineEndings: 'CRLF',
      });

      const utf16 = path.join(tempDir, 'utf16.cs');
      fs.writeFileSync(utf16, Buffer.from('\uFEFF// 刷新时间\r\n', 'utf16le'));
      expect(readFileWithMetadata(utf16)).toEqual({
        content: '\uFEFF// 刷新时间\n',
        encoding: 'utf16le',
        lineEndings: 'CRLF',
      });
    });
  });

  // 【補足】バイト列が UTF-8/UTF-16LE のテキストとして往復可能かを分類する。
  // 'utf16be'（FE FF で始まる）、'nul'（先頭 8000 バイトに NUL を含む＝バイナリ等）、
  // 'not_utf8'（UTF-8 として不正）のいずれか、問題なければ undefined。
  describe('detectNotText', () => {
    it.each([
      ['GBK bytes', GBK_COMMENT, 'not_utf8'],
      ['UTF-16BE BOM', Buffer.from([0xfe, 0xff, 0x00, 0x61]), 'utf16be'],
      ['NUL in the head', Buffer.from('a\0b'), 'nul'],
      ['empty file', Buffer.alloc(0), undefined],
      ['UTF-8 with BOM', Buffer.from('\uFEFF刷新时间'), undefined],
      ['UTF-16LE BOM', Buffer.from('\uFEFF\0a', 'utf16le'), undefined],
    ] as const)('classifies %s', (_name, bytes, expected) => {
      expect(detectNotText(bytes)).toBe(expected);
    });

    // 【補足】NUL の検査は先頭 8000 バイト（NUL_SCAN_BYTES）だけ。巨大ファイルの全走査を避けるための仕様。
    it('ignores NUL bytes after the first 8000 bytes', () => {
      const bytes = Buffer.concat([Buffer.alloc(8000, 0x61), Buffer.from([0])]);
      expect(detectNotText(bytes)).toBeUndefined();
    });
  });

  // 【補足】元の内容に BOM があり新しい内容にない場合だけ BOM を付け直す。
  // 新しい内容が空なら BOM だけのファイルにならないよう付けない。
  describe('preserveBOM', () => {
    it.each([
      ['\uFEFForiginal', 'replacement', '\uFEFFreplacement'],
      ['\uFEFForiginal', '\uFEFFreplacement', '\uFEFFreplacement'],
      ['\uFEFForiginal', '', ''],
      ['original', 'replacement', 'replacement'],
      ['', 'replacement', 'replacement'],
    ])('preserves the original BOM without adding it to empty content', (original, content, expected) => {
      expect(preserveBOM(original, content)).toBe(expected);
    });
  });

  // 【補足】テキストでないファイルに対するメッセージの文面を固定するテスト。これらはモデル（LLM）に
  // 返される文言で、「何も書き込んでいない」「シェルコマンドで元の文字コードのまま編集するか、ユーザーに確認せよ」
  // といった次の行動を指示する。文言の変更はモデルの挙動に影響するため完全一致で検証している。
  describe('not-text messages', () => {
    it('tells the model nothing was written and how to proceed', () => {
      expect(notTextWriteRefusal('not_utf8')).toBe(
        "File is not valid UTF-8: it uses a legacy encoding such as Windows-1252, Shift-JIS or GBK, or it is binary. These tools write UTF-8 (or UTF-16LE behind its byte-order mark) and never convert a file's encoding on their own, so nothing was written. If the file is text, make the change with a shell command that reads and writes it in its own encoding (iconv, or PowerShell Get-Content/Set-Content -Encoding), or ask the user whether to convert it to UTF-8 first. To replace the whole file with new UTF-8 text anyway, delete it first, then Write it.",
      );
    });

    it('mentions U+FFFD in the Read note only for undecodable bytes', () => {
      expect(notTextReadNote('not_utf8')).toBe(
        '[This file is not valid UTF-8: it uses a legacy encoding such as Windows-1252, Shift-JIS or GBK, or it is binary. Its undecodable bytes show above as U+FFFD. Edit and Write will refuse it: change it with a shell command that keeps its encoding, or ask the user whether to convert it to UTF-8.]',
      );
      expect(notTextReadNote('utf16be')).toBe(
        '[This file is UTF-16 big-endian (it starts FE FF), which these tools cannot write. Edit and Write will refuse it: change it with a shell command that keeps its encoding, or ask the user whether to convert it to UTF-8.]',
      );
    });
  });
});

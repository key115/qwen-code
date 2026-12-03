/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
import * as os from 'node:os';
import { detect as chardetDetect } from 'chardet';

// 【補足】このファイルの役割: systemEncoding.ts（シェルコマンドの出力バイト列を正しい文字コードで
// デコードするための文字コード判定ユーティリティ）の単体テスト。シェルツールの出力が
// Windows の CP-866 や GBK などで返ってきても文字化けしないようにするのが目的。
// 判定順序（getCachedEncodingForBuffer）は次のとおりで、テストはこの順序を固定している:
//   1. バイト列が正しい UTF-8 なら 'utf-8'
//   2. OS の文字コード（Windows は chcp、Unix は LC_ALL/LC_CTYPE/LANG または locale charmap）が
//      UTF-8 以外で、TextDecoder が扱えるラベルならそれを使う（結果はキャッシュ）
//   3. chardet ライブラリでバイト列から推定（キャッシュしない）
//   4. すべて失敗したら 'utf-8'
// 【補足】vi.mock でモジュールごと差し替える。vi.mock の呼び出しは vitest によってファイル先頭へ
// 巻き上げ（hoist）られるので、下の import は差し替え済みのモックを受け取る。
// 実際に chcp / locale コマンドを実行したり OS 種別に依存したりせず、各分岐を再現できる。
vi.mock('child_process');
vi.mock('os');
vi.mock('chardet');

import {
  getCachedEncodingForBuffer,
  getSystemEncoding,
  windowsCodePageToEncoding,
  detectEncodingFromBuffer,
  resetEncodingCache,
} from './systemEncoding.js';

/** Bytes that are NOT valid UTF-8, so the UTF-8-first check fails. （UTF-8 として不正なバイト列。最初の UTF-8 判定をわざと失敗させ、後段の判定を通すために使う） */
const notUtf8 = (...bytes: number[]) => Buffer.from(bytes);

/** Makes a mocked call (execSync or chardet) throw `message`. （モック化した execSync や chardet が `message` の例外を投げるようにする） */
function throwOnCall(
  mock: { mockImplementation(fn: () => never): unknown },
  message: string,
) {
  mock.mockImplementation(() => {
    throw new Error(message);
  });
}

describe('Shell Command Processor - Encoding Functions', () => {
  let mockedExecSync: ReturnType<typeof vi.mocked<typeof execSync>>;
  let mockedOsPlatform: ReturnType<typeof vi.mocked<() => string>>;
  let mockedChardetDetect: ReturnType<typeof vi.mocked<typeof chardetDetect>>;

  /** System encoding while `chcp` / `locale charmap` prints `output`. （`chcp` / `locale charmap` が `output` を出力する状況でのシステム文字コードを返す） */
  const encodingFromExec = (output: string) => {
    mockedExecSync.mockReturnValue(output);
    return getSystemEncoding();
  };

  /** Sets locale variables, then reads the system encoding. （ロケール環境変数を設定してからシステム文字コードを読む） */
  const encodingWithEnv = (env: Record<string, string>) => {
    Object.assign(process.env, env);
    return getSystemEncoding();
  };

  // 【補足】システム文字コードはモジュール内にキャッシュされるため、resetEncodingCache() で
  // 毎回消してテスト間の干渉を防ぐ。ロケール環境変数も消して実行環境の影響を排除する。
  beforeEach(() => {
    mockedExecSync = vi.mocked(execSync);
    mockedOsPlatform = vi.mocked(os.platform);
    mockedChardetDetect = vi.mocked(chardetDetect);

    resetEncodingCache();

    // Clear environment variables that might affect tests
    // テストに影響し得る環境変数を消す
    delete process.env['LC_ALL'];
    delete process.env['LC_CTYPE'];
    delete process.env['LANG'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetEncodingCache();
  });

  // 【補足】Windows のコードページ番号（chcp の出力）を、TextDecoder が受け付ける WHATWG の
  // 文字コードラベルへ変換する対応表のテスト。例: 932 → 'shift_jis'、65001 → 'utf-8'。
  describe('windowsCodePageToEncoding', () => {
    it('should map common Windows code pages correctly', () => {
      expect(windowsCodePageToEncoding(866)).toBe('ibm866');
      expect(windowsCodePageToEncoding(65001)).toBe('utf-8');
      expect(windowsCodePageToEncoding(1252)).toBe('windows-1252');
      expect(windowsCodePageToEncoding(932)).toBe('shift_jis');
      expect(windowsCodePageToEncoding(936)).toBe('gbk');
      expect(windowsCodePageToEncoding(949)).toBe('euc-kr');
      expect(windowsCodePageToEncoding(950)).toBe('big5');
      expect(windowsCodePageToEncoding(1200)).toBe('utf-16le');
      expect(windowsCodePageToEncoding(1201)).toBe('utf-16be');
    });

    it('should return null for DOS code pages TextDecoder does not support (437/850/852)', () => {
      // WHATWG has no cp437/cp850/cp852; returning null lets callers fall
      // back to chardet/UTF-8 instead of throwing in `new TextDecoder(...)`.
      //
      // 日本語
      // WHATWG 仕様には cp437/cp850/cp852 が無い。null を返すことで、呼び出し側が
      // `new TextDecoder(...)` で例外を出す代わりに chardet / UTF-8 へフォールバックできる。
      expect(windowsCodePageToEncoding(437)).toBe(null);
      expect(windowsCodePageToEncoding(850)).toBe(null);
      expect(windowsCodePageToEncoding(852)).toBe(null);
    });

    it('should return null for unmapped code pages and warn', () => {
      expect(windowsCodePageToEncoding(99999)).toBe(null);
    });

    it('should handle all Windows-specific code pages', () => {
      for (const cp of [874, 1250, 1251, 1253, 1254, 1255, 1256, 1257, 1258]) {
        expect(windowsCodePageToEncoding(cp)).toBe(`windows-${cp}`);
      }
    });
  });

  // 【補足】chardet による推定のラッパー。結果を小文字に正規化し、例外・null・文字列以外の
  // 戻り値はすべて null（推定不能）として扱うことを確認する。
  describe('detectEncodingFromBuffer', () => {
    const detect = () =>
      detectEncodingFromBuffer(Buffer.from('test content', 'utf8'));

    it('should detect encoding using chardet successfully', () => {
      mockedChardetDetect.mockReturnValue('UTF-8');
      expect(detect()).toBe('utf-8');
      expect(mockedChardetDetect).toHaveBeenCalledWith(
        Buffer.from('test content', 'utf8'),
      );
    });

    it('should handle chardet returning mixed case encoding', () => {
      mockedChardetDetect.mockReturnValue('ISO-8859-1');
      expect(detect()).toBe('iso-8859-1');
    });

    it('should return null when chardet fails', () => {
      throwOnCall(mockedChardetDetect, 'Detection failed');
      expect(detect()).toBe(null);
    });

    it('should return null when chardet returns null', () => {
      mockedChardetDetect.mockReturnValue(null);
      expect(detect()).toBe(null);
    });

    it('should return null when chardet returns non-string', () => {
      mockedChardetDetect.mockReturnValue([
        'utf-8',
        'iso-8859-1',
      ] as unknown as string);
      expect(detect()).toBe(null);
    });
  });

  // 【補足】Windows では chcp コマンドの出力（"Active code page: 65001" など）を解析する。
  // 出力形式の揺れ・余分な空白・コマンド失敗・数値でない値・未知のコードページを扱う。
  describe('getSystemEncoding - Windows', () => {
    beforeEach(() => {
      mockedOsPlatform.mockReturnValue('win32');
    });

    it('should parse Windows chcp output correctly', () => {
      expect(encodingFromExec('Active code page: 65001')).toBe('utf-8');
      expect(mockedExecSync).toHaveBeenCalledWith('chcp', { encoding: 'utf8' });
    });

    it('should handle different chcp output formats', () => {
      expect(encodingFromExec('Current code page: 1252')).toBe('windows-1252');
    });

    it('should handle chcp output with extra whitespace', () => {
      expect(encodingFromExec('Active code page:   1252   ')).toBe(
        'windows-1252',
      );
    });

    it('should return null when chcp command fails', () => {
      throwOnCall(mockedExecSync, 'Command failed');
      expect(getSystemEncoding()).toBe(null);
    });

    it('should return null when chcp output cannot be parsed', () => {
      expect(encodingFromExec('Unexpected output format')).toBe(null);
    });

    it('should return null when code page is not a number', () => {
      expect(encodingFromExec('Active code page: abc')).toBe(null);
    });

    it('should return null when code page maps to null', () => {
      expect(encodingFromExec('Active code page: 99999')).toBe(null);
    });
  });

  // 【補足】Unix 系では環境変数 LC_ALL > LC_CTYPE > LANG の優先順で "en_US.UTF-8" の "." 以降を読み、
  // どれも無ければ locale charmap コマンドを実行する。
  describe('getSystemEncoding - Unix-like', () => {
    beforeEach(() => {
      mockedOsPlatform.mockReturnValue('linux');
    });

    it('should parse locale from LC_ALL environment variable', () => {
      expect(encodingWithEnv({ LC_ALL: 'en_US.UTF-8' })).toBe('utf-8');
    });

    it('should parse locale from LC_CTYPE when LC_ALL is not set', () => {
      expect(encodingWithEnv({ LC_CTYPE: 'fr_FR.ISO-8859-1' })).toBe(
        'iso-8859-1',
      );
    });

    it('should parse locale from LANG when LC_ALL and LC_CTYPE are not set', () => {
      expect(encodingWithEnv({ LANG: 'de_DE.UTF-8' })).toBe('utf-8');
    });

    it('should handle locale charmap command when environment variables are empty', () => {
      expect(encodingFromExec('UTF-8\n')).toBe('utf-8');
      expect(mockedExecSync).toHaveBeenCalledWith('locale charmap', {
        encoding: 'utf8',
      });
    });

    it('should handle locale charmap with mixed case', () => {
      expect(encodingFromExec('ISO-8859-1\n')).toBe('iso-8859-1');
    });

    it('should return null when locale charmap fails', () => {
      throwOnCall(mockedExecSync, 'Command failed');
      expect(getSystemEncoding()).toBe(null);
    });

    it('should return null for a locale label TextDecoder cannot decode (LANG=C)', () => {
      // 'c' is not a valid WHATWG encoding label; handing it to consumers
      // that call `new TextDecoder(encoding)` would throw RangeError.
      //
      // 日本語
      // 'c' は有効な WHATWG 文字コードラベルではない。これを `new TextDecoder(encoding)` を呼ぶ
      // 利用側に渡すと RangeError が発生してしまう。
      expect(encodingWithEnv({ LANG: 'C' })).toBe(null);
    });

    it('should handle empty locale environment variables', () => {
      Object.assign(process.env, { LC_ALL: '', LC_CTYPE: '', LANG: '' });
      expect(encodingFromExec('UTF-8')).toBe('utf-8');
    });

    it('should return null when locale format has no dot and the label is undecodable', () => {
      expect(encodingWithEnv({ LANG: 'invalid_format' })).toBe(null);
    });

    it('should prioritize LC_ALL over other environment variables', () => {
      process.env['LC_ALL'] = 'en_US.UTF-8';
      process.env['LC_CTYPE'] = 'fr_FR.ISO-8859-1';
      process.env['LANG'] = 'de_DE.CP1252';
      expect(getSystemEncoding()).toBe('utf-8');
    });

    it('should prioritize LC_CTYPE over LANG', () => {
      process.env['LC_CTYPE'] = 'fr_FR.ISO-8859-1';
      process.env['LANG'] = 'de_DE.CP1252';
      expect(getSystemEncoding()).toBe('iso-8859-1');
    });
  });

  // 【補足】実際にシェル出力のデコードで使われる getCachedEncodingForBuffer() の判定順序と
  // キャッシュ方針（システム文字コードはキャッシュ、chardet の結果はバッファごとに毎回推定）を確認する。
  describe('getEncodingForBuffer', () => {
    beforeEach(() => {
      mockedOsPlatform.mockReturnValue('linux');
    });

    it('should return utf-8 for valid UTF-8 buffers regardless of system encoding', () => {
      // System encoding is GBK, but buffer is valid UTF-8
      // システム文字コードは GBK だが、バッファは正しい UTF-8
      mockedOsPlatform.mockReturnValue('win32');
      mockedExecSync.mockReturnValue('Active code page: 936');

      const buffer = Buffer.from('Hello 你好', 'utf-8');
      expect(getCachedEncodingForBuffer(buffer)).toBe('utf-8');
    });

    it('should return utf-8 for pure ASCII buffers', () => {
      // ASCII is valid UTF-8 — should return utf-8 immediately
      // ASCII は正しい UTF-8 なので、すぐに utf-8 を返すべき
      const buffer = Buffer.from('hello world');
      expect(getCachedEncodingForBuffer(buffer)).toBe('utf-8');
    });

    it('should use cached system encoding on subsequent calls', () => {
      process.env['LANG'] = 'en_US.UTF-8';
      const buffer = Buffer.from('test');
      expect(getCachedEncodingForBuffer(buffer)).toBe('utf-8');

      // Changing the environment must not affect the cached result
      // 環境変数を変えてもキャッシュ済みの結果には影響しないこと
      process.env['LANG'] = 'fr_FR.ISO-8859-1';
      expect(getCachedEncodingForBuffer(buffer)).toBe('utf-8');
    });

    it('should fall back to buffer detection when system encoding fails', () => {
      throwOnCall(mockedExecSync, 'locale command failed');
      const buffer = notUtf8(0x80, 0x81, 0x82);
      mockedChardetDetect.mockReturnValue('ISO-8859-1');

      expect(getCachedEncodingForBuffer(buffer)).toBe('iso-8859-1');
      expect(mockedChardetDetect).toHaveBeenCalledWith(buffer);
    });

    it('should fall back to utf-8 when both system and buffer detection fail', () => {
      throwOnCall(mockedExecSync, 'locale command failed');
      throwOnCall(mockedChardetDetect, 'chardet failed');
      expect(getCachedEncodingForBuffer(Buffer.from('test'))).toBe('utf-8');
    });

    it('should not cache buffer detection results', () => {
      throwOnCall(mockedExecSync, 'locale command failed');
      mockedChardetDetect
        .mockReturnValueOnce('ISO-8859-1')
        .mockReturnValueOnce('UTF-16');

      const result1 = getCachedEncodingForBuffer(notUtf8(0x80, 0x81));
      const result2 = getCachedEncodingForBuffer(notUtf8(0x82, 0x83));

      expect(result1).toBe('iso-8859-1');
      expect(result2).toBe('utf-16');
      expect(mockedChardetDetect).toHaveBeenCalledTimes(2);
    });

    it('should handle Windows system encoding', () => {
      mockedOsPlatform.mockReturnValue('win32');
      mockedExecSync.mockReturnValue('Active code page: 1252');
      // Non-UTF-8 bytes fall through to system encoding detection
      // UTF-8 でないバイト列は、システム文字コードの判定へ進む
      const buffer = notUtf8(0x80, 0x81, 0x82);
      expect(getCachedEncodingForBuffer(buffer)).toBe('windows-1252');
    });

    it('should prioritize UTF-8 detection over Windows system encoding', () => {
      mockedOsPlatform.mockReturnValue('win32');
      mockedExecSync.mockReturnValue('Active code page: 936'); // GBK （簡体字中国語の文字コード）
      mockedChardetDetect.mockReturnValue('UTF-8');
      expect(getCachedEncodingForBuffer(Buffer.from('test'))).toBe('utf-8');
    });

    it('should cache null system encoding result', () => {
      resetEncodingCache();
      mockedOsPlatform.mockReturnValue('linux');
      throwOnCall(mockedExecSync, 'locale command failed');
      mockedChardetDetect
        .mockReturnValueOnce('ISO-8859-1')
        .mockReturnValueOnce('UTF-16');
      mockedExecSync.mockClear(); // drop calls from earlier setup or tests （それ以前のセットアップやテストでの呼び出し記録を消す）

      const result1 = getCachedEncodingForBuffer(notUtf8(0x80, 0x81));
      const result2 = getCachedEncodingForBuffer(notUtf8(0x82, 0x83));

      // System encoding is only a fallback after UTF-8 and chardet both fail;
      // chardet returns results here, so execSync may not be called.
      //
      // 日本語
      // システム文字コードは UTF-8 判定と chardet の両方が失敗した後のフォールバックにすぎない。
      // ここでは chardet が結果を返すので、execSync は呼ばれないこともある。
      // 【注意: 実装との差異】下の describe('detection order') が示すとおり、現在の実装は
      // 「UTF-8 → システム文字コード → chardet」の順なので、このコメントの順序説明は古い可能性がある
      // （このテストではシステム文字コード取得が失敗するため、どちらの順序でも結果は同じ）。
      expect(result1).toBe('iso-8859-1');
      expect(result2).toBe('utf-16');

      // A third call shows chardet runs every time (not cached)
      // 3 回目の呼び出しで、chardet が毎回実行される（キャッシュされない）ことを示す
      mockedChardetDetect.mockReturnValueOnce('UTF-32');
      expect(getCachedEncodingForBuffer(notUtf8(0x84, 0x85))).toBe('utf-32');
    });
  });

  // 【補足】issue #8278 の回帰テスト。以前は chardet を先に使っていたため、Windows の CP-866
  // （ロシア語などのキリル文字）出力を chardet が windows-1252 と誤判定し文字化けしていた。
  // UTF-8 でないバイト列では「UTF-8 以外のシステムコードページ」を chardet より優先すること、
  // そして返すラベルは必ず TextDecoder で使える値であることを確認する。
  describe('detection order (issue #8278)', () => {
    it('should prefer a non-UTF-8 system code page over chardet for non-UTF-8 bytes (CP-866 regression)', () => {
      mockedOsPlatform.mockReturnValue('win32');
      mockedExecSync.mockReturnValue('Active code page: 866');
      // chardet misclassifies CP-866 Cyrillic as windows-1252 (see issue table)
      // chardet は CP-866 のキリル文字を windows-1252 と誤判定する（issue の表を参照）
      mockedChardetDetect.mockReturnValue('windows-1252');

      // "Ощибка" in CP-866 (verified via TextDecoder('ibm866') on Node 24)
      // CP-866 で表した "Ощибка"（Node 24 の TextDecoder('ibm866') で確認済み）
      const buffer = Buffer.from([0x8e, 0xe9, 0xa8, 0xa1, 0xaa, 0xa0]);
      const result = getCachedEncodingForBuffer(buffer);

      expect(result).toBe('ibm866');
      expect(mockedChardetDetect).not.toHaveBeenCalled();
    });

    it('should fall through to chardet (never an undecodable label) on Unix when LANG=C', () => {
      mockedOsPlatform.mockReturnValue('linux');
      process.env['LANG'] = 'C'; // 'c' is not a valid TextDecoder label （'c' は TextDecoder の有効なラベルではない）
      // chardet misclassifies CP-866 Cyrillic as windows-1252 (see issue table)
      // chardet は CP-866 のキリル文字を windows-1252 と誤判定する（issue の表を参照）
      mockedChardetDetect.mockReturnValue('windows-1252');

      // "Ощибка" in CP-866 (verified via TextDecoder('ibm866') on Node 24)
      // CP-866 で表した "Ощибка"（Node 24 の TextDecoder('ibm866') で確認済み）
      const buffer = Buffer.from([0x8e, 0xe9, 0xa8, 0xa1, 0xaa, 0xa0]);
      const result = getCachedEncodingForBuffer(buffer);

      expect(result).not.toBe('c');
      expect(result).toBe('windows-1252');
      // Consumers call `new TextDecoder(encoding)` unguarded in places
      // (decodeBufferedOutput); the returned label must always be valid.
      // 利用側は例外処理なしで `new TextDecoder(encoding)` を呼ぶ箇所がある（decodeBufferedOutput）ため、
      // 返すラベルは常に有効でなければならない。
      expect(() => new TextDecoder(result)).not.toThrow();
      expect(mockedChardetDetect).toHaveBeenCalledWith(buffer);
    });

    it('should still use chardet for non-UTF-8 bytes when the system encoding is UTF-8', () => {
      mockedOsPlatform.mockReturnValue('win32');
      mockedExecSync.mockReturnValue('Active code page: 65001'); // UTF-8
      mockedChardetDetect.mockReturnValue('windows-1251');

      // 【補足】システムが UTF-8 なのにバイト列が UTF-8 でない場合、システム文字コードは役に立たないので chardet に任せる。
      const buffer = Buffer.from([0x80, 0x81, 0x82]); // not valid UTF-8 （UTF-8 として不正）
      const result = getCachedEncodingForBuffer(buffer);

      expect(result).toBe('windows-1251');
      expect(mockedChardetDetect).toHaveBeenCalledWith(buffer);
    });

    it('should gracefully fall back to UTF-8 (never throw) when chcp=437, which TextDecoder does not support', () => {
      mockedOsPlatform.mockReturnValue('win32');
      mockedExecSync.mockReturnValue('Active code page: 437');
      mockedChardetDetect.mockReturnValue(null); // even chardet gives up （chardet も推定をあきらめる）

      const buffer = Buffer.from([0x80, 0x81, 0x82]); // not valid UTF-8 （UTF-8 として不正）
      const encoding = getCachedEncodingForBuffer(buffer);

      expect(encoding).toBe('utf-8');
      // Consumers call `new TextDecoder(encoding)` unguarded in places
      // (decodeBufferedOutput); the returned label must always be valid.
      // 利用側は例外処理なしで `new TextDecoder(encoding)` を呼ぶ箇所がある（decodeBufferedOutput）ため、
      // 返すラベルは常に有効でなければならない。
      expect(() => new TextDecoder(encoding)).not.toThrow();
    });

    it('should map code page 866 to the WHATWG ibm866 label and decode CP-866 bytes correctly', () => {
      const label = windowsCodePageToEncoding(866);
      expect(label).toBe('ibm866');
      const bytes = Buffer.from([0x8e, 0xe9, 0xa8, 0xa1, 0xaa, 0xa0]);
      expect(new TextDecoder(label!).decode(bytes)).toBe('Ощибка');
    });
  });

  // 【補足】win32 以外（macOS / FreeBSD / 未知の OS）はすべて Unix 系として環境変数を読むことを確認。
  describe('Cross-platform behavior', () => {
    it.each([
      ['should work correctly on macOS', 'darwin'],
      ['should work correctly on other Unix-like systems', 'freebsd'],
      ['should handle unknown platforms as Unix-like', 'unknown'],
    ])('%s', (_title, platform) => {
      mockedOsPlatform.mockReturnValue(platform as NodeJS.Platform);
      process.env['LANG'] = 'en_US.UTF-8';
      expect(getSystemEncoding()).toBe('utf-8');
    });
  });

  // 【補足】空バッファ・1MB の大きなバッファ・多言語や絵文字を含む UTF-8 でも問題なく utf-8 になることを確認。
  describe('Edge cases and error handling', () => {
    it('should handle empty buffer gracefully', () => {
      mockedOsPlatform.mockReturnValue('linux');
      process.env['LANG'] = 'en_US.UTF-8';
      expect(getCachedEncodingForBuffer(Buffer.alloc(0))).toBe('utf-8');
    });

    it('should handle very large buffers', () => {
      mockedOsPlatform.mockReturnValue('linux');
      process.env['LANG'] = 'en_US.UTF-8';
      const buffer = Buffer.alloc(1024 * 1024, 'a');
      expect(getCachedEncodingForBuffer(buffer)).toBe('utf-8');
    });

    it('should handle Unicode content', () => {
      mockedOsPlatform.mockReturnValue('linux');
      throwOnCall(mockedExecSync, 'locale command failed');
      mockedChardetDetect.mockReturnValue('UTF-8');
      const buffer = Buffer.from('你好世界 🌍 ñoño', 'utf8');
      expect(getCachedEncodingForBuffer(buffer)).toBe('utf-8');
    });
  });
});

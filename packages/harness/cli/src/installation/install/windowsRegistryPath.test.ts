/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readWindowsRegistryPath } from './windowsRegistryPath.js';

// 【補足】このファイルの役割: windowsRegistryPath.ts の readWindowsRegistryPath() の単体テスト。
// この関数は `reg export HKCU\Environment <file>` の出力（BOM 付き UTF-16LE の .reg ファイル）を
// 解析し、ユーザー環境変数 PATH の値と型（REG_SZ / REG_EXPAND_SZ）を返す。
// pathConfigWindows.ts から呼ばれ、インストール時に PATH へ qwen の bin dir を追加する際に使われる。
// 実際に reg.exe は実行せず、runReg コールバックの代わりにテスト側で .reg ファイルを書き出すため、
// Linux/macOS 上でも解析ロジックを検証できる。
// 重要な性質: 「解析できない/壊れた出力」を「PATH が存在しない」と誤認しないこと
// （誤認すると既存の PATH を上書きして消してしまう危険がある）。

// 【補足】正常な .reg エクスポートの先頭部分（バージョン行 + HKCU\Environment セクション）。
const header =
  'Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Environment]\r\n';
// 【補足】テスト用ヘルパー。readWindowsRegistryPath() に偽の runReg を渡し、
// 1. 渡された引数が `export HKCU\Environment <一時ファイル>` であること
// 2. 一時ファイルが専用プレフィックス付きの一時ディレクトリ内にあること
// を検証したうえで、body を .reg ファイルとして書き込む。body が文字列なら BOM（\ufeff）付き
// UTF-16LE に変換し、Buffer ならそのまま書く（不正なエンコーディングを試すため）。
// finally で、成功・失敗どちらでも一時ディレクトリが削除済みであることを確認する
// （エクスポートには他の環境変数も含まれ得るので残してはいけない）。
function readExport(body: string | Buffer) {
  let file = '';
  try {
    return readWindowsRegistryPath((args) => {
      expect(args.slice(0, 2)).toEqual(['export', 'HKCU\\Environment']);
      file = args[2];
      const prefix =
        process.env['BRAND_REGISTRY_PATH_PREFIX'] || 'qwen-code-registry-path-';
      expect(basename(dirname(file)).startsWith(prefix)).toBe(true);
      writeFileSync(
        file,
        typeof body === 'string'
          ? Buffer.from('\ufeff' + body, 'utf16le')
          : body,
      );
    });
  } finally {
    expect(existsSync(dirname(file))).toBe(false);
  }
}

describe('Unicode registry PATH export', () => {
  // 【補足】文字列形式（"Path"="..."）の値で、前後の空白・引用符付きパス・%USERPROFILE% のような
  // 未展開変数・中国語や絵文字（ANSI コードページ = ACP で表せない文字）がそのまま保持されること。
  it('preserves quoted paths, percent variables, whitespace and non-ACP characters', () => {
    const value = ' C:\\Users\\中文用户\\工具😀;"%USERPROFILE%\\bin"; ';
    expect(
      readExport(header + '"Path"=' + JSON.stringify(value) + '\r\n\r\n'),
    ).toEqual({ value, type: 'REG_SZ' });
  });

  it.each([
    ['1', 'REG_SZ'],
    ['2', 'REG_EXPAND_SZ'],
  ])('reads wrapped hex(%s) without expanding variables', (kind, type) => {
    // 【補足】hex(1)=REG_SZ、hex(2)=REG_EXPAND_SZ の 16 進バイト列形式。行末 "\" による
    // 継続行で折り返された値を連結し、UTF-16LE として復号できること、%変数% を展開しないこと、
    // 先頭の \ufeff 文字や末尾の NUL 終端の扱いが正しいことを確認する。
    const value = '\ufeffC:\\Users\\中文用户\\工具😀;%USERPROFILE%\\bin';
    const bytes = [...Buffer.from(value + '\0', 'utf16le')].map((b) =>
      b.toString(16).padStart(2, '0'),
    );
    const hex =
      bytes.slice(0, 8).join(',') + ',\\\r\n  ' + bytes.slice(8).join(',');
    expect(readExport(header + `"pAtH"=hex(${kind}):${hex}\r\n\r\n`)).toEqual({
      value,
      type,
    });
  });

  // 【補足】null（＝PATH 未設定）を返してよいのは、正しい形式のエクスポートで Path が無い場合だけ。
  // サブキー [HKCU\Environment\Child] 内の "Path" は対象外として無視されることも確認する。
  it('returns null only for a valid export without a user PATH, ignoring subkeys', () => {
    expect(
      readExport(
        header +
          '"Other"="value"\r\n\r\n[HKEY_CURRENT_USER\\Environment\\Child]\r\n"Path"="unrelated"\r\n\r\n',
      ),
    ).toBeNull();
  });

  it.each([
    ['missing BOM', Buffer.from(header + '"Path"="ok"\r\n', 'utf16le')],
    ['legacy ANSI', Buffer.from(header + '"Path"="ok"\r\n', 'utf8')],
    ['incomplete export', header + '"Other"="value"'],
    [
      'malformed PATH name/value separator',
      header + '"Path" : "value"\r\n\r\n',
    ],
    ['odd UTF-16 length', Buffer.from([0xff, 0xfe, 0x43])],
    ['invalid UTF-16', Buffer.from([0xff, 0xfe, 0x00, 0xd8])],
    [
      'wrong root key',
      'Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Other]\r\n"Path"="ok"\r\n\r\n',
    ],
    ['unknown type', header + '"Path"=dword:00000001\r\n\r\n'],
    ['truncated hex', header + '"Path"=hex(2):43,00\r\n\r\n'],
    ['malformed hex', header + '"Path"=hex(2):43,00,gg,00,00,00\r\n\r\n'],
    ['invalid hex UTF-16', header + '"Path"=hex(2):00,d8,00,00\r\n\r\n'],
    ['embedded NUL', header + '"Path"=hex(2):43,00,00,00,44,00,00,00\r\n\r\n'],
    ['duplicate PATH', header + '"Path"="a"\r\n"PATH"="b"\r\n\r\n'],
  ])('rejects %s instead of reporting PATH absent', (_name, data) => {
    // 【補足】BOM 欠落・ANSI/UTF-8 出力・途中で切れた出力・不正な UTF-16・未知の型・不正な hex・
    // NUL の埋め込み・Path の重複などは、すべて例外にする。null（PATH なし）と判定すると
    // 呼び出し側が PATH を新規作成して既存値を消してしまうため、安全側に倒している。
    expect(() => readExport(data)).toThrow();
  });

  // 【補足】reg.exe の実行自体が失敗した場合（例: 'ERROR: Access is denied'）は、そのエラーを
  // 呼び出し元へ伝播させ、途中まで書かれた一時ファイルもディレクトリごと削除されることを確認する。
  it('propagates export errors including localized ERROR messages and removes temp files', () => {
    let file = '';
    expect(() =>
      readWindowsRegistryPath((args) => {
        file = args[2];
        writeFileSync(file, 'partial export');
        throw new Error('ERROR: Access is denied');
      }),
    ).toThrow('Access is denied');
    expect(existsSync(dirname(file))).toBe(false);
  });
});

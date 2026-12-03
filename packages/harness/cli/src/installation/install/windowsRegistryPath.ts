/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Windows のユーザー PATH（HKCU\Environment\Path）を、
// 文字化けや型の取り違えなしに読み取る。
// - 呼び出し元: install/pathConfigWindows.ts の readRegistryPath()。
// - `reg export` で一時ファイルに書き出し、BOM 付き UTF-16LE の .reg 形式を自前で解析する。
// - 想定外の形式はすべて例外にする（不確かな値で PATH を上書きしないため）。

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】一時ディレクトリ名の接頭辞。BRAND_REGISTRY_PATH_PREFIX 環境変数で差し替えられる
// （別ブランドのビルド向け【推測】）。
const registryPathPrefix =
  process.env['BRAND_REGISTRY_PATH_PREFIX'] || 'qwen-code-registry-path-';

// 【補足】読み取った PATH の値と型。REG_EXPAND_SZ は %USERPROFILE% などの環境変数を
// 展開する文字列型、REG_SZ は展開しない文字列型。書き戻すときに同じ型を使う。
export interface RegistryPathEntry {
  value: string;
  type: 'REG_SZ' | 'REG_EXPAND_SZ';
}

/**
 * reg query writes in the active code page, not necessarily UTF-8. Export uses
 * a BOM-marked UTF-16LE file, including unexpanded variables and the value type.
 * Keep this reader independent of the CLI so npm postinstall uses it too.
 * The caller supplies reg execution (and any timeout/retry policy).
 */
// reg query は現在のコードページで出力するため、UTF-8 とは限らない。
// エクスポートは BOM 付き UTF-16LE のファイルを使い、未展開の変数と値の型も保持する。
// npm の postinstall でも使えるよう、この読み取り処理は CLI に依存させない。
// reg の実行方法と、必要なタイムアウト・再試行の方針は呼び出し元が渡す。
export function readWindowsRegistryPath(
  runReg: (args: string[]) => unknown,
): RegistryPathEntry | null {
  const directory = mkdtempSync(join(tmpdir(), registryPathPrefix));
  try {
    const file = join(directory, 'environment.reg');
    runReg(['export', 'HKCU\\Environment', file, '/y']);
    return parseRegistryPathExport(readFileSync(file));
  } finally {
    // The export may include other user environment variables. Never retain it.
    // エクスポートにはほかのユーザー環境変数が含まれ得るため、決して残さない。
    rmSync(directory, { recursive: true, force: true });
  }
}

// 【補足】.reg ファイルの解析手順:
// 1. 先頭が UTF-16LE の BOM（FF FE）で、ヘッダー行と末尾の空行がそろっているか検証する。
// 2. 行末の "\" による継続行を連結してから行に分割する。
// 3. [HKEY_CURRENT_USER\Environment] セクション内の "Path" 行だけを探す。
// 4. 値の形式で型を判定する:
//    "Path"="C:\\foo;..."       → JSON 文字列として解釈し REG_SZ。
//    "Path"=hex(2):43,00,...     → UTF-16LE のバイト列。hex(2) は REG_EXPAND_SZ、hex(1) は REG_SZ。
// 5. Path 行が重複・不正なら例外。Path が無ければ null（新規作成してよい状態）を返す。
function parseRegistryPathExport(bytes: Buffer): RegistryPathEntry | null {
  if (bytes.length % 2 !== 0 || bytes[0] !== 0xff || bytes[1] !== 0xfe) {
    throw new Error('Registry export is not BOM-marked UTF-16LE');
  }
  const text = new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
  if (
    !text.startsWith('Windows Registry Editor Version 5.00\r\n') ||
    !text.endsWith('\r\n\r\n')
  ) {
    throw new Error('Unexpected registry export header');
  }
  const lines = text.replace(/\\\r?\n[ \t]*/g, '').split(/\r?\n/);
  let inEnvironment = false;
  let foundEnvironment = false;
  let entry: RegistryPathEntry | null = null;
  for (const line of lines) {
    if (line.startsWith('[')) {
      inEnvironment = /^\[HKEY_CURRENT_USER\\Environment\]$/i.test(line);
      foundEnvironment ||= inEnvironment;
      continue;
    }
    if (!inEnvironment || !/^"Path"/i.test(line)) continue;
    if (!/^"Path"=/i.test(line)) {
      throw new Error('Malformed PATH entry in registry export');
    }
    if (entry !== null) throw new Error('Duplicate PATH in registry export');
    const data = line.slice('"Path"='.length);
    if (data.startsWith('"')) {
      const value: unknown = JSON.parse(data);
      if (typeof value !== 'string' || value.includes('\0')) {
        throw new Error('Invalid registry PATH string');
      }
      entry = { value, type: 'REG_SZ' };
      continue;
    }
    const hex = /^hex\(([12])\):((?:[0-9a-f]{2},)*[0-9a-f]{2})$/i.exec(data);
    if (!hex) throw new Error('Unsupported or malformed registry PATH value');
    const valueBytes = Buffer.from(hex[2].replace(/,/g, ''), 'hex');
    if (
      valueBytes.length < 2 ||
      valueBytes.length % 2 !== 0 ||
      valueBytes.readUInt16LE(valueBytes.length - 2) !== 0
    ) {
      throw new Error('Invalid registry PATH string terminator');
    }
    // Do not consume a leading U+FEFF in a value as an encoding marker.
    // 値の先頭にある U+FEFF を、符号化方式を示す印として取り除かない。
    const value = new TextDecoder('utf-16le', {
      fatal: true,
      ignoreBOM: true,
    }).decode(valueBytes.subarray(0, -2));
    if (value.includes('\0')) throw new Error('Invalid registry PATH string');
    entry = { value, type: hex[1] === '2' ? 'REG_EXPAND_SZ' : 'REG_SZ' };
  }
  if (!foundEnvironment) throw new Error('Registry export omitted Environment');
  return entry;
}

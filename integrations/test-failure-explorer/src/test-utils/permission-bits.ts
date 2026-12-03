/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト用ユーティリティ。「chmod でファイル権限を剥奪すると本当に
// 読み書きが失敗するか」を実際に試して判定する arePermissionBitsEnforced() を提供する。
// 例: report-store.test.ts は「書き込み不可ディレクトリで保存が失敗する」ことを確かめたいが、
// Windows や root 実行では chmod 000 にしても読み書きできてしまい、テストが誤って失敗する。
// そこで it.skipIf(!arePermissionBitsEnforced()) としてスキップ判定に使う。
// 判定できなかった場合は false（= スキップ）を返し、理由を stderr に出す。
import { createRequire } from 'node:module';
import { expect } from 'vitest';

/** The node:fs calls the probe makes. （プローブが使う node:fs の関数だけを抜き出した型。自前テストで偽物を差し込むためのもの） */
export interface ProbeFs {
  mkdtempSync(prefix: string): string;
  chmodSync(path: string, mode: number): void;
  readdirSync(path: string): unknown;
  writeFileSync(path: string, data: string): void;
  rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
}

// The real node:fs, node:os and node:path, even when the test file that asks
// has vi.mock()ed them: vitest mocks its own module graph, not a builtin loaded
// through Node's require. A mocked fs or path would answer for the mock, not
// the kernel. A vi.spyOn on node:fs's default export at collection time would
// still reach the probe, since that export is this same module object.
//
// 日本語
// 呼び出し元のテストファイルが node:fs / node:os / node:path を vi.mock() していても、
// ここでは本物を使う。vitest のモックは vitest 自身のモジュールグラフ（ESM import）にしか
// 効かず、Node の require 経由で読み込んだ組み込みモジュールには効かないため。
// モックされた fs/path を使うと、カーネルではなくモックの答えを測ってしまう。
// ただし、テスト収集時に node:fs の default export へ vi.spyOn した場合はこのプローブにも
// 影響する（その export はここで得るのと同じモジュールオブジェクトだから）。
// 【補足】createRequire(import.meta.url) は ESM から CommonJS の require を作る定番手法。
const nodeRequire = createRequire(import.meta.url);
const realFs = nodeRequire('node:fs') as typeof import('node:fs');
const realOs = nodeRequire('node:os') as typeof import('node:os');
const realPath = nodeRequire('node:path') as typeof import('node:path');

/**
 * Whether file permission bits bind this process, for tests that force a
 * failure with `chmod`. They do not on Windows, which ignores Unix-style
 * bits, nor for root, which bypasses them (on Linux through
 * CAP_DAC_OVERRIDE and CAP_DAC_READ_SEARCH). ci.yml drops both
 * capabilities when it runs unit tests as root (package-scripts.test.js
 * pins that), so asking the kernel, rather than checking for uid 0, keeps
 * those tests running there. A probe that cannot measure also answers
 * false, and says so on stderr.
 * `fs` is for this helper's own tests; every caller probes the real one.
 *
 * 日本語
 * このプロセスにファイル権限ビットが効いているか（chmod で強制的に失敗させるテストが
 * 成立するか）を返す。Windows は Unix 形式の権限ビットを無視し、root は権限を無視できる
 * （Linux では CAP_DAC_OVERRIDE と CAP_DAC_READ_SEARCH ケーパビリティによる）ので、
 * どちらも false になる。ci.yml は root でユニットテストを動かす際にこの 2 つの
 * ケーパビリティを外している（package-scripts.test.js がそれを固定している）。
 * そのため uid 0 かどうかで判断せず、カーネルに実際に試させることで CI でもテストが走る。
 * 測定自体ができなかった場合も false を返し、その旨を stderr に出す。
 * 引数 `fs` はこのヘルパー自身のテスト用で、通常の呼び出し元は本物の fs を使う。
 *
 * 【補足】手順:
 *   1. 一時ディレクトリを作り chmod 000（誰も読み書き不可）にする。
 *   2. readdir と writeFile を試し、両方が EACCES（権限エラー）で拒否されたら true。
 *   3. finally で権限を 700 に戻してから削除する（後片付けの失敗は無視）。
 */
export function arePermissionBitsEnforced(fs: ProbeFs = realFs): boolean {
  if (process.platform === 'win32') return false;
  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(
      realPath.join(realOs.tmpdir(), 'qwen-permission-probe-'),
    );
    fs.chmodSync(dir, 0o000);
    const probe = dir;
    return (
      refused(() => fs.readdirSync(probe)) &&
      refused(() => fs.writeFileSync(realPath.join(probe, 'probe'), ''))
    );
  } catch (error) {
    // A temp directory that cannot hold the probe, or refuses chmod,
    // cannot hold these tests' fixtures either, though after a transient
    // ENOSPC it may hold them again by the time they run, so say which it
    // was rather than skip silently.
    // 日本語
    // プローブ用ファイルを置けない、または chmod を拒否する一時ディレクトリは、テストの
    // フィクスチャも置けないはず。ただし一時的な ENOSPC（ディスク満杯）なら本番実行時には
    // 回復しているかもしれないので、黙ってスキップせず原因を出力する。
    inconclusive(error);
    return false;
  } finally {
    if (dir !== undefined) {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Best effort, like the removal below: newer Node versions refuse
        // to remove even an empty mode-000 directory.
        // 日本語
        // 下の削除と同様にベストエフォート。新しい Node はモード 000 のディレクトリを、
        // 空であっても削除できないため、先に権限を戻している。
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort: a leftover probe must not fail the test file.
        // ベストエフォート: プローブの残骸があってもテストファイルを失敗させてはならない。
      }
    }
  }
}

// 【補足】操作が EACCES で拒否されたら true。成功したら false（権限が効いていない）、
// それ以外のエラーなら判定不能として stderr に出して false。
function refused(attempt: () => unknown): boolean {
  try {
    attempt();
    return false;
  } catch (error) {
    if (errnoOf(error) === 'EACCES') return true;
    inconclusive(error);
    return false;
  }
}

// 【補足】エラーから errno コード（'EACCES' など）を安全に取り出す。error が何であっても
// 例外を出さないよう attempt() で包んでいる（getter が throw するような値への備え）。
function errnoOf(error: unknown): string | undefined {
  const code = attempt(
    () => (error as NodeJS.ErrnoException | null | undefined)?.code,
  );
  return typeof code === 'string' ? code : undefined;
}

/**
 * Names a probe that could not measure, and the test file that asked, so
 * the skips it causes are not mistaken for a Windows or root run. vitest's
 * `silent: true` drops console output, so this writes to stderr directly.
 * Under GitHub Actions the line opens with a workflow command, so the skips
 * show in the check UI and not only deep in the log.
 *
 * 日本語
 * 測定できなかったプローブと、それを要求したテストファイル名を出力する。これにより、
 * それが原因のスキップを Windows や root 実行によるスキップと取り違えずに済む。
 * vitest の `silent: true` は console 出力を捨てるので、stderr に直接書く。
 * GitHub Actions 上では行頭にワークフローコマンド（`::warning::`）を付け、
 * ログの奥だけでなくチェック UI にも警告として表示させる。
 */
function inconclusive(error: unknown): void {
  try {
    process.stderr.write(
      `${process.env['GITHUB_ACTIONS'] === 'true' ? '::warning::' : ''}` +
        `[permission-bits] probe inconclusive (${causeOf(error)})${askedBy()}; ` +
        'treating permission bits as unenforced, so chmod-based tests skip\n',
    );
  } catch {
    // A diagnostic must never fail the test file it is meant to explain.
    // 診断出力のせいで、説明対象のテストファイルが失敗することがあってはならない。
  }
}

// 【補足】原因の短い説明を作る。例: 'ENOSPC in mkdtemp'。errno が無ければ String(error) の 1 行目。
function causeOf(error: unknown): string {
  const code = errnoOf(error);
  if (code === undefined) {
    return (
      attempt(() => String(error).split('\n', 1)[0]) ?? 'an unprintable value'
    );
  }
  const syscall = attempt(() => (error as NodeJS.ErrnoException).syscall);
  return typeof syscall === 'string' ? `${code} in ${syscall}` : code;
}

// 【補足】現在実行中のテストファイルパス（vitest の expect.getState().testPath）を
// cwd からの相対パスで ' for <path>' 形式にして返す。取れなければ空文字。
function askedBy(): string {
  const testPath = attempt(() => expect.getState().testPath);
  if (!testPath) return '';
  return ` for ${attempt(() => realPath.relative(process.cwd(), testPath)) ?? testPath}`;
}

// 【補足】read() を実行し、例外が出たら undefined を返すだけの小さなヘルパー（ジェネリクス T で戻り値型を保つ）。
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

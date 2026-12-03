/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import { expect } from 'vitest';

// 【補足】このファイルの役割: テスト用ヘルパー。「この実行環境で Unix のファイル権限ビット
// （chmod で設定する rwx）が本当に効くか」を実際に試して判定する。
// chmod 000 にしたディレクトリへのアクセス失敗（EACCES）を前提にするテストは、
// Windows や root 実行では権限が無視されて失敗してしまうため、事前にこの判定で
// スキップできるようにする。
// 主な利用元: test/unit/peer/registry.test.ts の `it.runIf(arePermissionBitsEnforced())(...)`。
// 判定不能なときは false（スキップ側）に倒し、理由を stderr に出す。

/** The node:fs calls the probe makes. （プローブ（probe: 試し打ち）が使う node:fs の関数だけを抜き出したインターフェース） */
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
// テストファイル側が vi.mock() で node:fs / node:os / node:path をモックしていても、
// ここでは本物のモジュールを使う。vitest のモックは vitest 自身の（ESM の）モジュール
// グラフにしか効かず、Node の require で読み込んだ組み込みモジュールには効かないため。
// モックされた fs/path を使うと、カーネルではなくモックが答えてしまい判定が無意味になる。
// なお、収集時（collection time）に node:fs のデフォルトエクスポートへ vi.spyOn を
// 仕掛けた場合は、同じモジュールオブジェクトなのでプローブにも影響する点に注意。
// 【補足】createRequire(import.meta.url) は ESM から CommonJS 形式の require() を使うための
// Node の標準 API。`as typeof import('node:fs')` は戻り値（unknown 扱い）に型を付けるキャスト。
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
 * このプロセスに対してファイル権限ビットが実際に効くかどうかを返す。`chmod` で意図的に
 * 失敗を起こすテスト向け。Windows は Unix 形式の権限ビットを無視し、root は権限を
 * 迂回する（Linux では CAP_DAC_OVERRIDE と CAP_DAC_READ_SEARCH ケーパビリティによる）
 * ため、どちらも効かない。ci.yml はユニットテストを root で動かす際にこの 2 つの
 * ケーパビリティを落としている（package-scripts.test.js がそれを固定している）ので、
 * 「uid が 0 か」ではなくカーネルに実際に尋ねることで、CI でもこれらのテストを
 * 実行し続けられる。測定できなかった場合も false を返し、その旨を stderr に出す。
 * 引数 `fs` はこのヘルパー自身のテスト用で、通常の呼び出し元は本物の fs を使う。
 *
 * 【補足】手順:
 *   1. 一時ディレクトリを作り、chmod 000（誰も読み書き不可）にする。
 *   2. そのディレクトリの一覧取得（readdir）とファイル書き込みを試す。
 *   3. 両方とも EACCES で拒否されたら「権限ビットが効いている」→ true。
 *   4. finally で権限を 0o700 に戻してから削除する（後片付けの失敗は無視）。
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
    // 一時ディレクトリにプローブを置けない、または chmod を拒否される環境では、
    // これらのテストのフィクスチャも置けない。ただし一時的な ENOSPC（ディスク容量不足）なら
    // テスト実行時には回復しているかもしれないので、黙ってスキップせず原因を出力する。
    inconclusive(error);
    return false;
  } finally {
    if (dir !== undefined) {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Best effort, like the removal below: newer Node versions refuse
        // to remove even an empty mode-000 directory.
        // 下の削除と同じくベストエフォート。新しい Node は、空であっても
        // モード 000 のディレクトリの削除を拒否するため、先に権限を戻している。
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort: a leftover probe must not fail the test file.
        // ベストエフォート: プローブ用ディレクトリが残っても、テストファイルを失敗させてはならない。
      }
    }
  }
}

// 【補足】attempt を実行し、EACCES（権限拒否）で失敗したときだけ true を返す。
// 成功してしまった（＝権限が効いていない）なら false。EACCES 以外のエラーは
// 判定不能として stderr に記録し false。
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

// 【補足】エラーオブジェクトから errno 文字列（'EACCES' 等）を安全に取り出す。
// error が null や奇妙なオブジェクトでも例外にならないよう attempt() で包んでいる。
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
 * それが原因のスキップを「Windows や root で実行したから」と誤解されないようにする。
 * vitest の `silent: true` はコンソール出力を捨てるので、stderr に直接書き込む。
 * GitHub Actions 上では行頭にワークフローコマンド（`::warning::`）を付けるため、
 * スキップがログの奥だけでなくチェック画面（check UI）にも警告として表示される。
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
    // 診断メッセージの出力自体が、説明対象のテストファイルを失敗させてはならない。
  }
}

// 【補足】エラーの原因を短い文字列にする。errno があれば「EACCES in open」のように
// システムコール名と合わせ、無ければ String(error) の 1 行目を使う。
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

// 【補足】現在実行中のテストファイルのパス（cwd からの相対パス）を「 for xxx」形式で返す。
// expect.getState() は vitest が持つ実行中テストの情報。テスト外から呼ばれた場合は空文字。
function askedBy(): string {
  const testPath = attempt(() => expect.getState().testPath);
  if (!testPath) return '';
  return ` for ${attempt(() => realPath.relative(process.cwd(), testPath)) ?? testPath}`;
}

// 【補足】read() を実行し、例外が出たら undefined を返すだけの小さなユーティリティ。
// <T> はジェネリクス（Java の <T> と同じ）で、read の戻り値型をそのまま引き継ぐ。
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import { expect } from 'vitest';

// 【補足】このファイルの役割: 「chmod でファイル権限を外せば、このプロセスは本当にアクセスを拒否されるか」を
// 実際に試して調べるテストヘルパー。権限エラー（EACCES）を意図的に起こすテストは、Windows や root 実行時には
// 権限ビットが効かないため失敗してしまう。そこで各テストは
// `it.skipIf(!arePermissionBitsEnforced())(…)` のように使い、効かない環境ではスキップする。
// 多数の CLI テストから利用される（例: packages/cli/src/config/*.test.ts）。

/** The node:fs calls the probe makes. （プローブが使う node:fs の関数群。自身のテストで差し替えられるよう型を切り出している） */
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
// 問い合わせたテストファイルが vi.mock() で node:fs・node:os・node:path をモックしていても、ここでは本物を使う。
// vitest がモックするのは自分のモジュールグラフ（ESM の import）であり、Node の require で読み込んだ組み込み
// モジュールではないからだ。モックされた fs や path では、カーネル（OS）ではなくモックの答えになってしまう。
// ただし、テスト収集時に node:fs のデフォルトエクスポートへ vi.spyOn した場合はプローブにも届く。
// そのエクスポートはここで得るのと同じモジュールオブジェクトだからである。
// 【補足】createRequire(import.meta.url) は、ESM のファイルから CommonJS の require() を使うための関数。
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
 * ファイル権限ビットがこのプロセスに効くかどうか。`chmod` で失敗を強制するテスト向け。
 * Windows（Unix 形式の権限ビットを無視する）と root（権限ビットを迂回する。Linux では
 * CAP_DAC_OVERRIDE と CAP_DAC_READ_SEARCH ケーパビリティによる）では効かない。
 * ci.yml は root でユニットテストを実行する際にこの 2 つのケーパビリティを外している
 * （package-scripts.test.js がそれを固定している）ので、uid 0 かを調べるのではなくカーネルに実際に尋ねることで、
 * そうした環境でもこれらのテストを実行し続けられる。測定できなかった場合も false を返し、その旨を stderr に出す。
 * 引数 `fs` はこのヘルパー自身のテスト用で、通常の呼び出し元はすべて本物の fs で調べる。
 * 【補足】手順: 1. 一時ディレクトリを作る → 2. 権限を 000（誰も何もできない）にする →
 * 3. 一覧取得と書き込みの両方が EACCES で拒否されれば true → 4. finally で権限を戻して削除する。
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
    // プローブ用の一時ディレクトリを作れない、または chmod を拒否する環境では、これらのテストの
    // フィクスチャも作れない。ただし一時的な ENOSPC（ディスク容量不足）なら、テスト実行時には回復している
    // かもしれない。だから黙ってスキップせず、何が原因だったかを出力する。
    inconclusive(error);
    return false;
  } finally {
    if (dir !== undefined) {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Best effort, like the removal below: newer Node versions refuse
        // to remove even an empty mode-000 directory.
        // 下の削除と同じくベストエフォート（失敗しても無視）: 新しい Node は、空であっても
        // 権限 000 のディレクトリの削除を拒否するため、先に権限を戻している。
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort: a leftover probe must not fail the test file.
        // ベストエフォート: プローブの残骸が残っても、テストファイルを失敗させてはならない。
      }
    }
  }
}

// 【補足】操作が EACCES（権限拒否）で失敗したら true。成功したら false。
// EACCES 以外のエラーは「判定不能」として診断を出し false を返す。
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

// 【補足】エラーオブジェクトから errno コード（'EACCES' など）を安全に取り出す。
// 何が throw されたか分からない（null や getter が例外を投げる値もあり得る）ので attempt() で包んでいる。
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
 * 測定できなかったプローブと、問い合わせたテストファイルを名指しで出力する。そうすれば、それによる
 * スキップが Windows や root での実行によるものと誤解されない。vitest の `silent: true` は console 出力を
 * 捨ててしまうので、stderr に直接書き込む。GitHub Actions 上では行頭をワークフローコマンド（::warning::）に
 * するので、スキップがログの奥だけでなくチェック画面にも警告として表示される。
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
    // 診断出力が、それが説明しようとしているテストファイル自体を失敗させてはならない。
  }
}

// 【補足】診断メッセージ用に原因を文字列化する。例: 'ENOSPC in mkdtemp'。errno が無ければ
// エラーの文字列表現の 1 行目を使う。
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

// 【補足】現在実行中のテストファイルのパス（cwd からの相対）を ' for <path>' の形で返す。
// expect.getState() は vitest が持つ現在のテスト状態。テスト外から呼ばれた場合は空文字。
function askedBy(): string {
  const testPath = attempt(() => expect.getState().testPath);
  if (!testPath) return '';
  return ` for ${attempt(() => realPath.relative(process.cwd(), testPath)) ?? testPath}`;
}

// 【補足】read() を実行し、例外が出たら undefined を返す小さなヘルパー（診断処理を絶対に失敗させないため）。
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

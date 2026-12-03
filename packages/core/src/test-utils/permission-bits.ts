/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「この実行環境でファイルのパーミッションビット（chmod の rwx）が実際に効くか」を
// カーネルに問い合わせて判定する arePermissionBitsEnforced() を提供する。
// テストの中には chmod 000 で「読めない／書けないファイル」を作り、エラー処理を確認するものがある。
// しかし Windows や root ユーザーではパーミッションが無視されるため、そうしたテストは失敗してしまう。
// そこで `it.skipIf(!arePermissionBitsEnforced())` のように使い、効かない環境ではスキップする。
// 主な利用元: packages/core/src/skills/skill-curator.test.ts、packages/core/src/config/managed-session-log.test.ts、
// packages/core/src/agents/runtime/workflow-extension.test.ts など（packages/cli や browser-use からも使われる）。

import { createRequire } from 'node:module';
import { expect } from 'vitest';

/** The node:fs calls the probe makes. （プローブ（判定処理）が使う node:fs の関数群） */
// 【補足】テストで偽の fs を注入できるよう、必要な関数だけを持つインターフェースとして切り出している（依存性注入）。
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
// 本物の node:fs・node:os・node:path を取得する。呼び出し元のテストファイルがこれらを vi.mock() していても有効。
// vitest がモックするのは自分のモジュールグラフ（ESM の import）であり、Node の require で読み込んだ
// 組み込みモジュールではないため。モックされた fs や path では、カーネルではなくモックが答えてしまう。
// なお、収集時に node:fs の default export へ vi.spyOn した場合は、その export がこれと同じモジュールオブジェクトなので
// プローブにも影響する。
// 【補足】createRequire(import.meta.url) は ESM のファイルから CommonJS の require() を使うための標準的な方法。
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
 * ファイルのパーミッションビットがこのプロセスに効くかどうか。`chmod` で失敗を起こすテスト向け。
 * Windows（Unix 形式のビットを無視する）と root（Linux では CAP_DAC_OVERRIDE と CAP_DAC_READ_SEARCH
 * ケーパビリティでビットを無視できる）では効かない。ci.yml は root でユニットテストを実行する際に
 * この 2 つのケーパビリティを落としている（package-scripts.test.js がそれを固定している）。
 * そのため uid が 0 かを調べるのではなくカーネルに実際に問い合わせることで、そこでもこれらのテストを実行し続けられる。
 * 計測できなかったプローブも false を返し、その旨を stderr に出力する。
 * 引数 `fs` はこのヘルパー自身のテスト用で、通常の呼び出し元はすべて本物の fs で判定する。
 *
 * 【補足】判定手順:
 * 1. Windows なら即 false。
 * 2. 一時ディレクトリを作り chmod 000（誰も読み書きできない）にする。
 * 3. readdir（読み取り）と writeFile（書き込み）の両方が EACCES（権限拒否）で失敗したら true。
 *    片方でも成功したら（root 等）false。EACCES 以外のエラーは「判定不能」として警告し false。
 * 4. finally で権限を 700 に戻してから削除する（失敗しても無視する）。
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
    // プローブを置けない、または chmod を拒否する一時ディレクトリには、これらのテストのフィクスチャも置けない。
    // ただし一時的な ENOSPC（ディスク容量不足）の後なら、テスト実行時には置けるようになっているかもしれない。
    // だから黙ってスキップせず、何が原因だったかを出力する。
    inconclusive(error);
    return false;
  } finally {
    if (dir !== undefined) {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Best effort, like the removal below: newer Node versions refuse
        // to remove even an empty mode-000 directory.
        // 下の削除と同じくベストエフォート。新しい Node のバージョンは、空であっても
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

// 【補足】attempt を実行し、EACCES（権限拒否）で失敗したときだけ true。成功なら false、
// それ以外のエラーは「判定不能」として stderr に警告して false を返す。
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

// 【補足】エラーから errno コード（'EACCES' 等）を安全に取り出す。error が null や
// プロパティアクセスで例外を投げる奇妙な値でも落ちないよう attempt() で包んでいる。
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
 * 計測できなかったプローブと、それを依頼したテストファイル名を出力する。これにより、それが原因のスキップを
 * Windows や root での実行によるスキップと取り違えないようにする。vitest の `silent: true` は console 出力を
 * 捨てるので、stderr に直接書き込む。GitHub Actions 上では行頭をワークフローコマンド（`::warning::`）にするので、
 * スキップがログの奥深くだけでなくチェック UI にも表示される。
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
    // 診断出力が、説明対象のテストファイル自体を失敗させてはならない。
  }
}

// 【補足】警告メッセージ用に原因を文字列化する。例: 'ENOSPC in mkdtemp'。errno が無ければ
// エラーの文字列表現の 1 行目、それも取れなければ 'an unprintable value' を返す。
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

// 【補足】現在実行中のテストファイルのパス（vitest の expect.getState().testPath）を
// カレントディレクトリからの相対パスで ' for <path>' 形式にして返す。テスト外なら ''。
function askedBy(): string {
  const testPath = attempt(() => expect.getState().testPath);
  if (!testPath) return '';
  return ` for ${attempt(() => realPath.relative(process.cwd(), testPath)) ?? testPath}`;
}

// 【補足】read() を実行し、例外が出たら undefined を返す小さなユーティリティ（ジェネリクス <T> で戻り値の型を保つ）。
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

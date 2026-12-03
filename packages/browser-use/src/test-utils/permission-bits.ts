/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト用ユーティリティ。「このプロセスでファイルの
// パーミッションビット（chmod）が実際に効くか」をカーネルに問い合わせて判定する
// arePermissionBitsEnforced() を提供する。chmod で失敗を強制するテストは、Windows や
// root 実行ではパーミッションが効かないため、`it.skipIf(!arePermissionBitsEnforced())`
// の形で skip 判定に使う（例: packages/browser-use/src/runtime.test.ts、
// native-host-installer.test.ts）。
// 【補足】同一内容のコピーが packages/cli・packages/core・packages/sdk-typescript・
// integrations/test-failure-explorer にもあり、scripts/tests/package-scripts.test.js の
// 「keeps every copy of the permission-bit probe identical」が全コピーのバイト一致を検証する。
// 片方だけ変更するとそのテストが落ちる点に注意。
import { createRequire } from 'node:module';
import { expect } from 'vitest';

/** The node:fs calls the probe makes. （プローブが使う node:fs の関数群） */
// 【補足】テストから偽の fs を差し込めるよう、必要なメソッドだけを型として切り出したもの。
// TypeScript の interface は構造的型付け（structural typing）なので、Java と違い
// `implements` を書かなくても同じ形のオブジェクト（本物の node:fs や vi.fn() の集合）を渡せる。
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
// 呼び出し側のテストファイルが vi.mock() で node:fs / node:os / node:path を差し替えて
// いても、ここでは本物を使う。vitest がモックするのは自前のモジュールグラフであり、
// Node の require 経由で読み込んだ組み込みモジュールには及ばないため。モックされた fs や
// path を使うと、カーネルではなくモックの振る舞いを答えてしまう。なお、テスト収集時に
// node:fs のデフォルトエクスポートへ vi.spyOn を仕掛けた場合は、そのエクスポートが
// ここで得るのと同一のモジュールオブジェクトなので、プローブにも届く。
// 【補足】createRequire(import.meta.url) は ESM から CommonJS の require を得る方法。
// ESM の import は vitest がフックできるが、require はフックの外になる。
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
 * ファイルのパーミッションビットがこのプロセスを実際に縛るかどうかを返す。`chmod` で
 * 失敗を強制するテスト向け。Windows は Unix 式のビットを無視し、root はビットを素通り
 * する（Linux では CAP_DAC_OVERRIDE と CAP_DAC_READ_SEARCH ケーパビリティによる）ため、
 * どちらの場合も効かない。ci.yml は root でユニットテストを走らせる際にこの 2 つの
 * ケーパビリティを落としている（package-scripts.test.js がそれを固定している）ので、
 * uid 0 かどうかを見るのではなくカーネルに実際に尋ねることで、CI 上でもそれらの
 * テストが実行され続ける。計測できなかったプローブも false を返し、その旨を stderr に出す。
 * 引数 `fs` はこのヘルパー自身のテスト用であり、通常の呼び出し元はすべて本物の fs を調べる。
 * 【補足】手順: (1) 一時ディレクトリを作成 → (2) chmod 000 にする → (3) 一覧取得と
 * ファイル書き込みの両方が EACCES で拒否されたら true。途中で想定外のエラーが出たら
 * 「判定不能（inconclusive）」として false。最後に必ず権限を戻して削除する。
 */
export function arePermissionBitsEnforced(fs: ProbeFs = realFs): boolean {
  // 【補足】Windows では POSIX のパーミッションビットが意味を持たないので、試さずに false。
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
    // 一時ディレクトリにプローブを作れない、あるいは chmod を拒否するなら、これらの
    // テストのフィクスチャも置けない。ただし一時的な ENOSPC（ディスク容量不足）なら
    // テスト実行時には回復しているかもしれないので、黙って skip せず原因を出力する。
    inconclusive(error);
    return false;
  } finally {
    if (dir !== undefined) {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Best effort, like the removal below: newer Node versions refuse
        // to remove even an empty mode-000 directory.
        // ベストエフォート（下の削除と同様）。新しい Node は、空であっても
        // モード 000 のディレクトリの削除を拒否するため、先に権限を戻しておく。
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

// 【補足】attempt() が EACCES（権限拒否）で失敗したときだけ true。成功した場合は
// パーミッションが効いていないので false。EACCES 以外の例外は判定不能として報告し false。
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

// 【補足】例外から errno 文字列（'EACCES' 等）を安全に取り出す。code プロパティの
// getter 自体が例外を投げる、code が Symbol である、といった異常値にも耐えるよう
// attempt() で包み、文字列以外は undefined を返す。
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
 * 計測できなかったプローブと、それを要求したテストファイルを名指しで出力する。これにより、
 * それが原因の skip が Windows や root 実行によるものと誤解されないようにする。vitest の
 * `silent: true` はコンソール出力を捨てるため、stderr に直接書き込む。GitHub Actions 上では
 * 行頭にワークフローコマンド（`::warning::`）を付け、ログの奥だけでなくチェック UI にも
 * 警告として表示されるようにする。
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
    // 診断出力が、説明対象のテストファイル自体を失敗させてはならない（EPIPE 等を握りつぶす）。
  }
}

// 【補足】診断メッセージ用の原因文字列を作る。errno があれば「EMFILE in scandir」のように
// syscall 名を添え、無ければエラーの 1 行目（文字列化できなければ 'an unprintable value'）。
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

// 【補足】vitest の expect.getState().testPath から、プローブを呼んだテストファイルの
// 相対パスを得て「 for <path>」を返す。テスト実行外などで取れなければ空文字。
function askedBy(): string {
  const testPath = attempt(() => expect.getState().testPath);
  if (!testPath) return '';
  return ` for ${attempt(() => realPath.relative(process.cwd(), testPath)) ?? testPath}`;
}

// 【補足】read() を実行し、例外が出たら undefined を返す汎用ヘルパー（ジェネリクス <T> で
// 戻り値型を保つ）。診断処理そのものが例外で落ちないようにするための防御。
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

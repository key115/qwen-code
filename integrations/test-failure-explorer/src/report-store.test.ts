/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: report-store.ts の ReportStore（Vitest JSON レポートの取り込みと、
// 不変スナップショットの保存・読込）の単体テスト。実際の一時ディレクトリをワークスペースに見立てて動かす。
// 主な検証観点:
//   - 不変性: 元ファイルを上書き・削除・再起動しても、取り込み済みスナップショットは同じ内容で読める
//   - 並行性: 同時取り込みでも 1 つのスナップショットに収束し、上書きしない
//   - セキュリティ: ワークスペース外のパス、シンボリックリンクによる脱出、FIFO、巨大ファイル、
//     改ざんされたキャッシュを拒否し、ワークスペース外へ書き込まない
//   - サイズ上限: 元ファイル（MAX_SOURCE_BYTES）とスナップショット（MAX_SNAPSHOT_BYTES）の境界値
// ReportStore は mcp.ts の test_report_import / test_report_query / test_report_show から使われる。
import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_SNAPSHOT_BYTES, MAX_SOURCE_BYTES } from './contracts.js';
import { ReportStore } from './report-store.js';
import { parseVitestReport } from './vitest-report.js';
import { arePermissionBitsEnforced } from './test-utils/permission-bits.js';

// 【補足】テストごとに一時ワークスペースを作るヘルパー群。
//   - workspace(): 一時ディレクトリを作り、afterEach で消すために roots に記録する
//   - source(): フィクスチャ mixed.json をワークスペース直下の report.json としてコピーする
const roots: string[] = [];
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'qwen-report-store-'));
  roots.push(root);
  return root;
}
async function source(root: string): Promise<void> {
  await writeFile(
    join(root, 'report.json'),
    await readFile(new URL('../test-fixtures/mixed.json', import.meta.url)),
  );
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

// 【補足】ワークスペース内のレポートスナップショットに関するテスト群。
describe('workspace report snapshots', () => {
  // 【補足】不変性の検証。手順:
  //   1. report.json を取り込む。'./report.json' と書き方を変えても同じスナップショット（同じ ID）になる
  //   2. report.json を別内容（statuses.json）で上書きして取り込むと、別の reportId になる
  //   3. 元ファイルを削除し、ReportStore を作り直しても（＝サーバー再起動）、両方のスナップショットを読める
  // LLM が後から証拠を参照したとき、テスト再実行でレポートが変わっていても当時の内容を見られることが目的。
  it('persists immutable evidence across overwrite, deletion and restart', async () => {
    const root = await workspace();
    await source(root);
    const store = await ReportStore.create(root);
    const first = await store.importReport('report.json');
    expect(await store.importReport('./report.json')).toEqual(first);
    await writeFile(
      join(root, 'report.json'),
      await readFile(
        new URL('../test-fixtures/statuses.json', import.meta.url),
      ),
    );
    const second = await store.importReport('report.json');
    expect(second.reportId).not.toBe(first.reportId);
    await rm(join(root, 'report.json'));
    const restarted = await ReportStore.create(root);
    expect(await restarted.load(first.reportId)).toEqual(first);
    expect(await restarted.load(second.reportId)).toEqual(second);
  });

  // 【補足】8 個の ReportStore から同じファイルを同時に取り込んでも、全員が同じ内容を得て、
  // キャッシュディレクトリには 1 ファイルだけが残ることを確認する（先に公開されたものを置き換えない）。
  // report-store.ts はテンポラリファイル → ハードリンクで公開するので、並行時も不完全なファイルが見えない。
  it('converges concurrent imports without replacing the winning snapshot', async () => {
    const root = await workspace();
    await source(root);
    const stores = await Promise.all(
      Array.from({ length: 8 }, () => ReportStore.create(root)),
    );
    const snapshots = await Promise.all(
      stores.map((store) => store.importReport('report.json')),
    );
    expect(
      snapshots.every(
        (snapshot) => JSON.stringify(snapshot) === JSON.stringify(snapshots[0]),
      ),
    ).toBe(true);
    expect(
      await readdir(join(root, '.qwen/test-failure-explorer/reports')),
    ).toEqual([`${snapshots[0].reportId}.json`]);
  });

  // 【補足】reportId はワークスペースルート（実パス）を含めて計算されるので、
  // 別ワークスペース b の同名・同内容ファイルは別 ID になる。さらに:
  //   - a のスナップショットファイルを b のキャッシュにコピーしても、b では読めない（REPORT_UNAVAILABLE）
  //   - a を指すシンボリックリンク（alias）をルートにしても、実パスに正規化されるので a と同じ ID になる
  it('scopes IDs to canonical workspace roots and refuses copied foreign snapshots', async () => {
    const [a, b] = await Promise.all([workspace(), workspace()]);
    await Promise.all([source(a), source(b)]);
    const [storeA, storeB] = await Promise.all([
      ReportStore.create(a),
      ReportStore.create(b),
    ]);
    const [snapshotA, snapshotB] = await Promise.all([
      storeA.importReport('report.json'),
      storeB.importReport('report.json'),
    ]);
    expect(snapshotA.reportId).not.toBe(snapshotB.reportId);
    const directory = join(b, '.qwen/test-failure-explorer/reports');
    await writeFile(
      join(directory, `${snapshotA.reportId}.json`),
      await readFile(
        join(
          a,
          '.qwen/test-failure-explorer/reports',
          `${snapshotA.reportId}.json`,
        ),
      ),
    );
    await expect(storeB.load(snapshotA.reportId)).rejects.toMatchObject({
      code: 'REPORT_UNAVAILABLE',
    });
    const alias = join(b, 'alias');
    await symlink(a, alias, 'dir');
    expect(
      (await (await ReportStore.create(alias)).importReport('report.json'))
        .reportId,
    ).toBe(snapshotA.reportId);
  });

  // 【補足】起動時のワークスペースルートが不正（未指定、相対パス、未展開のプレースホルダー '${workspacePath}'、
  // 存在しないパス）なら、カレントディレクトリへ黙ってフォールバックせず PATH_OUTSIDE_WORKSPACE で失敗する。
  it.each([
    undefined,
    'relative',
    '${workspacePath}',
    '/no-such-qwen-test-workspace',
  ])('rejects invalid startup root %s', async (root) => {
    await expect(ReportStore.create(root)).rejects.toMatchObject({
      code: 'PATH_OUTSIDE_WORKSPACE',
    });
  });

  // 【補足】LLM が渡すパスは信頼できないので、ワークスペース外を指すもの（../、Windows 形式の ..\\、
  // 絶対パス）と .json 以外の拡張子を拒否する。ワークスペース内に置かれた「外を指すシンボリックリンク」も拒否し、
  // その過程でワークスペースに何も書き込まないこと（escape.json 以外が無い）を確認する。
  it('refuses traversal, absolute paths, non-JSON and escaping symlinks', async () => {
    const [root, outside] = await Promise.all([workspace(), workspace()]);
    await source(outside);
    const store = await ReportStore.create(root);
    for (const path of [
      '../report.json',
      '..\\report.json',
      join(outside, 'report.json'),
      'report.txt',
    ]) {
      await expect(store.importReport(path)).rejects.toMatchObject({
        code: 'PATH_OUTSIDE_WORKSPACE',
      });
    }
    await symlink(join(outside, 'report.json'), join(root, 'escape.json'));
    await expect(store.importReport('escape.json')).rejects.toMatchObject({
      code: 'PATH_OUTSIDE_WORKSPACE',
    });
    expect(await readdir(root)).toEqual(['escape.json']);
  });

  // 【補足】ワークスペース内のファイルを指すシンボリックリンク（alias.json）は許可され、
  // リンク先に正規化されるので、元ファイルと同じスナップショット（重複なし）になる。
  it('resolves an internal source alias without duplicating the snapshot', async () => {
    const root = await workspace();
    await source(root);
    await symlink(join(root, 'report.json'), join(root, 'alias.json'));
    const store = await ReportStore.create(root);
    expect(await store.importReport('alias.json')).toEqual(
      await store.importReport('report.json'),
    );
  });

  // 【補足】壊れた入力の拒否と、その際にキャッシュ（.qwen ディレクトリ）を作らないことを確認する:
  // 途中で切れた JSON、不正な UTF-8（0xff）、Vitest レポートの形でない JSON（{}）→ INVALID_REPORT、
  // 上限超えのファイル → REPORT_TOO_LARGE、ディレクトリ → INVALID_REPORT。
  it('rejects incomplete JSON, invalid UTF-8, oversized sources and directories without writing cache', async () => {
    const root = await workspace();
    const store = await ReportStore.create(root);
    for (const bytes of [
      Buffer.from('{'),
      Buffer.from([0xff]),
      Buffer.from('{}'),
    ]) {
      await writeFile(join(root, 'bad.json'), bytes);
      await expect(store.importReport('bad.json')).rejects.toMatchObject({
        code: 'INVALID_REPORT',
      });
    }
    await writeFile(join(root, 'big.json'), Buffer.alloc(MAX_SOURCE_BYTES + 1));
    await expect(store.importReport('big.json')).rejects.toMatchObject({
      code: 'REPORT_TOO_LARGE',
    });
    await mkdir(join(root, 'directory.json'));
    await expect(store.importReport('directory.json')).rejects.toMatchObject({
      code: 'INVALID_REPORT',
    });
    expect(await readdir(root)).not.toContain('.qwen');
  });

  // 【補足】FIFO（名前付きパイプ）を開くと、書き込み側が現れるまで読み込みがブロックしてサーバーが固まる。
  // 通常ファイル以外として即座に拒否されることを確認する。Windows には mkfifo が無いので skipIf で除外する。
  it.skipIf(process.platform === 'win32')(
    'rejects a FIFO without waiting for a writer',
    async () => {
      const root = await workspace();
      execFileSync('mkfifo', [join(root, 'pipe.json')]);
      await expect(
        (await ReportStore.create(root)).importReport('pipe.json'),
      ).rejects.toMatchObject({ code: 'INVALID_REPORT' });
    },
  );

  // 【補足】元ファイルは上限内でも、正規化後のスナップショットが大きくなりすぎる（長いファイル名 × 2 万件）場合、
  // チェックサム計算のための全体シリアライズ（JSON.stringify）より前に REPORT_TOO_LARGE で拒否することを確認する。
  // JSON.stringify をスパイして、schemaVersion を持つオブジェクト（＝スナップショット全体）が
  // 文字列化されたら例外にすることで、「巨大な文字列を作ってからサイズ判定する」実装を検出する（メモリ浪費の防止）。
  // finally で mockRestore() し、本物の JSON.stringify に戻す。
  it('rejects snapshot expansion before checksum serialization or cache creation', async () => {
    const root = await workspace();
    const data = JSON.parse(
      await readFile(
        new URL('../test-fixtures/mixed.json', import.meta.url),
        'utf8',
      ),
    );
    const file = data.testResults[0];
    file.name = 'p'.repeat(30_000);
    file.assertionResults = Array.from({ length: 20_000 }, () => ({
      ancestorTitles: [],
      fullName: 'a',
      title: 'a',
      status: 'passed',
      failureMessages: [],
    }));
    data.testResults = [file];
    await writeFile(join(root, 'report.json'), JSON.stringify(data));
    const stringify = JSON.stringify;
    const guard = vi.spyOn(JSON, 'stringify').mockImplementation((value) => {
      if (
        value !== null &&
        typeof value === 'object' &&
        'schemaVersion' in value
      ) {
        throw new Error('Oversized snapshot reached full serialization');
      }
      return stringify(value);
    });
    try {
      await expect(
        (await ReportStore.create(root)).importReport('report.json'),
      ).rejects.toMatchObject({ code: 'REPORT_TOO_LARGE' });
    } finally {
      guard.mockRestore();
    }
    expect(await readdir(root)).toEqual(['report.json']);
  });

  // 【補足】スナップショットのサイズ上限 MAX_SNAPSHOT_BYTES の境界値テスト（UTF-8 バイト数、JSON エスケープとメタ情報込み）。手順:
  //   1. 100 件の小さなレポートを取り込み、基準（baseline）とする
  //   2. ファイル名にマルチバイト文字・絵文字・エスケープが必要な文字（" \ \u0000）・不正なサロゲート（\ud800）を入れる
  //   3. snapshotBytes() でスナップショットのバイト数を見積もり、診断メッセージの長さを調整して上限ちょうどにする
  //      （調整で JSON 全体のバイト数も変わるため、3 回繰り返して収束させる）
  //   4. ちょうど上限なら取り込め、読み戻しても一致する
  //   5. 1 バイト増やすと REPORT_TOO_LARGE になり、キャッシュには 2 件（baseline と exact）だけが残る
  it('keeps the exact UTF-8 JSON snapshot limit including escapes and metadata', async () => {
    const root = await workspace();
    const data = JSON.parse(
      await readFile(
        new URL('../test-fixtures/mixed.json', import.meta.url),
        'utf8',
      ),
    );
    const file = data.testResults[0];
    file.assertionResults = Array.from({ length: 100 }, () => ({
      ancestorTitles: [],
      fullName: 'a',
      title: 'a',
      status: 'passed',
      failureMessages: [],
    }));
    data.testResults = [file];
    await writeFile(join(root, 'report.json'), JSON.stringify(data));
    const store = await ReportStore.create(root);
    const baseline = await store.importReport('report.json');
    file.name = '\u4e2d\ud83d\udca1"\\\u0000\ud800' + 'p'.repeat(200_000);
    const messages = file.assertionResults[0].failureMessages;
    const snapshotBytes = () =>
      Buffer.byteLength(
        JSON.stringify({
          ...baseline,
          ...parseVitestReport(data),
          source: {
            ...baseline.source,
            bytes: Buffer.byteLength(JSON.stringify(data)),
          },
        }),
      );
    for (let pass = 0; pass < 3; pass++) {
      const gap = MAX_SNAPSHOT_BYTES - snapshotBytes();
      const diagnostic = messages[0] ?? '';
      messages[0] =
        gap >= 0 ? diagnostic + 'x'.repeat(gap) : diagnostic.slice(0, gap);
    }
    expect(snapshotBytes()).toBe(MAX_SNAPSHOT_BYTES);
    await writeFile(join(root, 'report.json'), JSON.stringify(data));
    const exact = await store.importReport('report.json');
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(MAX_SNAPSHOT_BYTES);
    expect(await store.load(exact.reportId)).toEqual(exact);
    messages[0] += 'x';
    expect(snapshotBytes()).toBe(MAX_SNAPSHOT_BYTES + 1);
    await writeFile(join(root, 'report.json'), JSON.stringify(data));
    await expect(store.importReport('report.json')).rejects.toMatchObject({
      code: 'REPORT_TOO_LARGE',
    });
    expect(
      (await readdir(join(root, '.qwen/test-failure-explorer/reports'))).sort(),
    ).toEqual([`${baseline.reportId}.json`, `${exact.reportId}.json`].sort());
  });

  // 【補足】キャッシュディレクトリ .qwen がワークスペース外へのシンボリックリンクなら拒否し、
  // リンク先（outside）に何も書き込まないことを確認する。
  it('rejects a symlinked cache and never writes outside the workspace', async () => {
    const [root, outside] = await Promise.all([workspace(), workspace()]);
    await source(root);
    await symlink(outside, join(root, '.qwen'), 'dir');
    await expect(
      (await ReportStore.create(root)).importReport('report.json'),
    ).rejects.toMatchObject({ code: 'PATH_OUTSIDE_WORKSPACE' });
    expect(await readdir(outside)).toEqual([]);
  });

  // 【補足】保存済みスナップショットを改ざん（importedAt を変更）すると、チェックサム不一致で読込が
  // REPORT_UNAVAILABLE になる。同じ元ファイルを再取り込みしても、壊れた既存ファイルを上書きせず
  // エラーにする（証拠を勝手に差し替えない）ことを確認する。
  it('detects snapshot tampering and leaves the corrupt existing ID untouched', async () => {
    const root = await workspace();
    await source(root);
    const store = await ReportStore.create(root);
    const snapshot = await store.importReport('report.json');
    const path = join(
      root,
      '.qwen/test-failure-explorer/reports',
      `${snapshot.reportId}.json`,
    );
    const altered = JSON.stringify({
      ...snapshot,
      importedAt: '2020-01-01T00:00:00.000Z',
    });
    await writeFile(path, altered);
    await expect(store.load(snapshot.reportId)).rejects.toMatchObject({
      code: 'REPORT_UNAVAILABLE',
    });
    await expect(store.importReport('report.json')).rejects.toMatchObject({
      code: 'REPORT_UNAVAILABLE',
    });
    expect(await readFile(path, 'utf8')).toBe(altered);
  });

  // 【補足】書き込み不可（0o500）のキャッシュディレクトリでは STORAGE_ERROR となり、
  // 取り込み成功と偽らないことを確認する。root 実行などパーミッションが効かない環境ではスキップする
  // （arePermissionBitsEnforced() で事前に判定）。finally で権限を戻し、afterEach で削除できるようにする。
  it.skipIf(!arePermissionBitsEnforced())(
    'reports an actually unwritable cache without claiming an import',
    async () => {
      const root = await workspace();
      await source(root);
      const directory = join(root, '.qwen');
      await mkdir(directory);
      await chmod(directory, 0o500);
      try {
        await expect(
          (await ReportStore.create(root)).importReport('report.json'),
        ).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
        expect(await readdir(directory)).toEqual([]);
      } finally {
        await chmod(directory, 0o700);
      }
    },
  );

  // 【補足】キャッシュが使えない状況への耐性:
  //   1. .qwen がディレクトリでなく通常ファイル → 安全側に倒して PATH_OUTSIDE_WORKSPACE
  //   2. 中断された取り込みの残骸（.import-interrupted.tmp）があっても、通常の取り込み・読込は成功する
  //   3. 存在しない ID は REPORT_UNAVAILABLE、形式不正な ID（'../bad'）は INVALID_QUERY
  it('fails safely for an unusable cache and ignores interrupted temporary files', async () => {
    const root = await workspace();
    await source(root);
    await writeFile(join(root, '.qwen'), 'not a directory');
    const store = await ReportStore.create(root);
    await expect(store.importReport('report.json')).rejects.toMatchObject({
      code: 'PATH_OUTSIDE_WORKSPACE',
    });
    await rm(join(root, '.qwen'));
    const directory = join(root, '.qwen/test-failure-explorer/reports');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, '.import-interrupted.tmp'), '{');
    const snapshot = await store.importReport('report.json');
    expect(await store.load(snapshot.reportId)).toEqual(snapshot);
    await expect(store.load(`r1_${'a'.repeat(64)}`)).rejects.toMatchObject({
      code: 'REPORT_UNAVAILABLE',
    });
    await expect(store.load('../bad')).rejects.toMatchObject({
      code: 'INVALID_QUERY',
    });
  });

  // 【補足】読み込み開始前に中断（AbortSignal が abort 済み）された取り込みは失敗し、
  // キャッシュを何も作らないことを確認する。MCP のツール呼び出しがキャンセルされたときの挙動。
  it('does not publish an import cancelled before reading', async () => {
    const root = await workspace();
    await source(root);
    const controller = new AbortController();
    controller.abort();
    await expect(
      (await ReportStore.create(root)).importReport(
        'report.json',
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(await readdir(root)).toEqual(['report.json']);
  });
});

/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupTmpDir,
  createTmpDir,
} from '../../test-utils/file-system-test-helpers.js';
import { FileDiscoveryService } from '../../services/fileDiscoveryService.js';
import { FileSearchFactory, type FileSearch } from './fileSearch.js';
import * as gitFileList from './gitFileList.js';

// 【補足】このファイルの役割: fileSearch.ts の RecursiveFileSearch が Git リポジトリ内で動くときの
// 結合テスト（本物の git コマンドを実行する。git がインストールされている前提）。
// RecursiveFileSearch は Git リポジトリでは次の順でファイル候補を集める:
//   1. `git ls-files --recurse-submodules` で追跡済み（tracked）ファイルを同期的に取得して索引を作る
//   2. `git ls-files --others [--exclude-standard]` で未追跡（untracked）ファイルをバックグラウンド取得し、
//      取得でき次第索引に合流させる（初回検索を待たせないため）
//   3. 検索のたびに .git/index の更新時刻（mtime）を見て、変化していればバックグラウンドで再読み込みする
// FileSearch は CLI の @ ファイル補完（packages/cli 側の useAtCompletion 等）から使われる。

// 【補足】promisify で「コールバック形式の execFile」を「Promise を返す関数」に変換している
// （Node.js の古い API を async/await で使うための定番イディオム）。
const execFileAsync = promisify(execFile);

// 【補足】テスト用リポジトリを準備するための git コマンド実行ヘルパー。
async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd });
}

// 【補足】未追跡ファイルの取得や再読み込みはバックグラウンドで非同期に行われるため、
// 結果に expectedPath が現れるまで最大 3 秒、20ms 間隔でポーリングして検索し直すヘルパー。
// タイムアウトしたら最後の結果を返し、呼び出し側の expect で失敗させる。
async function waitForSearchResult(
  search: FileSearch,
  pattern: string,
  expectedPath: string,
): Promise<string[]> {
  const deadline = Date.now() + 3000;
  let results: string[] = [];
  do {
    results = await search.search(pattern);
    if (results.includes(expectedPath)) return results;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  return results;
}

describe('FileSearch Git integration', () => {
  let repoRoot: string;

  // 【補足】一時リポジトリの削除、vi.stubEnv で差し替えた環境変数の復元、スパイの解除を行う。
  afterEach(async () => {
    if (repoRoot) await cleanupTmpDir(repoRoot);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // 【補足】1 本のテストで次のことをまとめて検証している:
  //   - 追跡済みファイルが検索できる。.gitignore に一致しても追跡済み（git add -f）なら表示される
  //   - リポジトリルートの .ignore（'/workspace/RootHidden.kt'）とワークスペースの .rgignore が効く
  //   - projectRoot（workspace/）の外にある sibling/ のファイルは出ない（ワークスペース境界）
  //   - 未追跡ファイルはバックグラウンドで合流し、.gitignore 対象の未追跡ファイルは出ない
  //   - 親プロセスの GIT_DIR / GIT_WORK_TREE 環境変数に影響されない
  //   - .git/index の変化で再読み込みが走り、同時検索でも再読み込みは 1 回だけ
  //   - 未追跡ファイルの再取得が失敗しても、以前取得した未追跡ファイルは残る
  // 構成: repoRoot/（Git ルート）の下に workspace/（projectRoot）と sibling/ を置く。
  it('uses tracked files first, merges untracked files, and keeps workspace boundaries', async () => {
    repoRoot = await createTmpDir({
      '.gitignore': 'workspace/Ignored*.kt',
      '.ignore': '/workspace/RootHidden.kt',
      sibling: ['Sibling.kt'],
      workspace: {
        '.rgignore': 'LocalHidden.kt',
        'PreviewFragment.kt': '',
        'IgnoredTracked.kt': '',
        'IgnoredUntracked.kt': '',
        'UntrackedVisible.kt': '',
        'RootHidden.kt': '',
        'LocalHidden.kt': '',
      },
    });
    const workspaceRoot = path.join(repoRoot, 'workspace');

    await git(repoRoot, ['init', '-q']);
    await git(repoRoot, [
      'add',
      '.gitignore',
      '.ignore',
      'sibling/Sibling.kt',
      'workspace/.rgignore',
      'workspace/PreviewFragment.kt',
      'workspace/RootHidden.kt',
      'workspace/LocalHidden.kt',
    ]);
    await git(repoRoot, ['add', '-f', 'workspace/IgnoredTracked.kt']);
    // 【補足】存在しない GIT_DIR / GIT_WORK_TREE を環境変数に設定する。listGitFiles は
    // createGitCommandEnv()（gitUtils.ts）でこれらを除いた環境で git を起動するため、
    // 親プロセス（例: git hook 内から起動された場合）の設定に引きずられず正しく動くはず。
    vi.stubEnv('GIT_DIR', path.join(repoRoot, 'missing-git-dir'));
    vi.stubEnv('GIT_WORK_TREE', path.join(repoRoot, 'missing-worktree'));

    const search = FileSearchFactory.create({
      projectRoot: workspaceRoot,
      fileDiscoveryService: new FileDiscoveryService(workspaceRoot, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
      respectGitIgnore: true,
    });

    await search.initialize();

    // 【補足】initialize() 完了時点で追跡済みファイルは索引済み。
    // IgnoredTracked.kt は .gitignore に一致するが追跡済みなので表示される（git と同じ考え方）。
    // RootHidden / LocalHidden は .ignore / .rgignore で除外、Sibling はワークスペース外なので出ない。
    expect(await search.search('PreviewFragment')).toContain(
      'PreviewFragment.kt',
    );
    expect(await search.search('IgnoredTracked')).toContain(
      'IgnoredTracked.kt',
    );
    expect(await search.search('RootHidden')).toEqual([]);
    expect(await search.search('LocalHidden')).toEqual([]);
    expect(await search.search('Sibling')).toEqual([]);

    expect(
      await waitForSearchResult(
        search,
        'UntrackedVisible',
        'UntrackedVisible.kt',
      ),
    ).toContain('UntrackedVisible.kt');
    // 【補足】未追跡かつ .gitignore 対象のファイルは --exclude-standard により除外される。
    expect(await search.search('IgnoredUntracked')).toEqual([]);

    // 【補足】ここから再読み込み（refresh）の検証。listGitFiles をスパイし、未追跡ファイル取得
    // （--others）だけを失敗させ、追跡済み取得は本物の実装に委ねる。
    // 直後の search() では .git/index が変わっておらず再読み込み間隔（5 秒）も経っていないため、
    // 追跡済み取得（--recurse-submodules）は 1 回も呼ばれないことを確認する。
    const realListGitFiles = gitFileList.listGitFiles;
    const listSpy = vi
      .spyOn(gitFileList, 'listGitFiles')
      .mockImplementation((options) =>
        options.args.includes('--others')
          ? Promise.reject(new Error('untracked refresh failed'))
          : realListGitFiles(options),
      );
    await search.search('PreviewFragment');
    expect(
      listSpy.mock.calls.filter(([options]) =>
        options.args.includes('--recurse-submodules'),
      ),
    ).toHaveLength(0);

    // 【補足】テスト自身の git() は process.env を引き継ぐので、先に環境変数を元に戻してから git add する。
    // git add で .git/index の mtime が変わる → 次の search() が再読み込みを開始する。
    // 2 つの search() を同時に投げても、refreshPromise による重複排除で再読み込みは 1 回だけになるはず。
    vi.unstubAllEnvs();
    await fs.writeFile(path.join(workspaceRoot, 'AddedLater.kt'), '');
    await git(repoRoot, ['add', 'workspace/AddedLater.kt']);
    await Promise.all([
      search.search('AddedLater'),
      search.search('AddedLater'),
    ]);
    expect(
      await waitForSearchResult(search, 'AddedLater', 'AddedLater.kt'),
    ).toContain('AddedLater.kt');
    // 【補足】未追跡ファイルの再取得はモックで失敗させたが、前回取得した UntrackedVisible.kt は
    // 消えずに残る（失敗時に untrackedFiles を空で上書きしない）ことを確認する。
    // 最後に、追跡済み取得・未追跡取得がそれぞれちょうど 1 回だけ呼ばれたことを確認する。
    expect(await search.search('UntrackedVisible')).toContain(
      'UntrackedVisible.kt',
    );
    expect(
      listSpy.mock.calls.filter(([options]) =>
        options.args.includes('--recurse-submodules'),
      ),
    ).toHaveLength(1);
    expect(
      listSpy.mock.calls.filter(([options]) =>
        options.args.includes('--others'),
      ),
    ).toHaveLength(1);
  });

  // 【補足】respectGitIgnore=false のときは未追跡ファイル取得が `--others` のみ（--exclude-standard なし）
  // になり、.gitignore 対象の未追跡ファイルも候補に出ることを確認する。
  it('includes gitignored untracked files when respectGitIgnore is false', async () => {
    repoRoot = await createTmpDir({
      '.gitignore': 'workspace/IgnoredUntracked.kt',
      workspace: {
        'Tracked.kt': '',
        'IgnoredUntracked.kt': '',
      },
    });
    const workspaceRoot = path.join(repoRoot, 'workspace');

    await git(repoRoot, ['init', '-q']);
    await git(repoRoot, ['add', '.gitignore', 'workspace/Tracked.kt']);

    const search = FileSearchFactory.create({
      projectRoot: workspaceRoot,
      fileDiscoveryService: new FileDiscoveryService(workspaceRoot, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
      respectGitIgnore: false,
    });

    await search.initialize();

    expect(
      await waitForSearchResult(
        search,
        'IgnoredUntracked',
        'IgnoredUntracked.kt',
      ),
    ).toContain('IgnoredUntracked.kt');
  });
});

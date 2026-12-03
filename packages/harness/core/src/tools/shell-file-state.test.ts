/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createIsolatedPermissionSession } from '../test-utils/config.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PermissionRules } from '../permissions/manager/decision/index.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import { initializeShellParsers } from '../utils/shell-utils.js';
import {
  createFileStateCacheWithSizeLimit,
  type FileStateCache,
} from '../utils/fileStateCache.js';
import {
  shellChangedFilesHint,
  snapshotShellFileState,
  snapshotKnownShellFileState,
} from './shell-file-state.js';

// 【補足】このファイルの役割: shell-file-state.ts のテスト。
// エージェントが Read ツールで一度読んだファイル（FileStateCache に記録済み）を、
// シェルコマンド（例: `pnpm format`, `sed -i`）が裏で書き換えたときに、
// 「このファイルは変わったので編集前に読み直して」というヒント文をモデルへ返す仕組みを検証する。
// - snapshotShellFileState(): Bash 用。コマンド文字列から「書き込みそうか」を判定し、必要なときだけ実行前の mtime を記録
// - snapshotKnownShellFileState(): PowerShell 用。コマンド解析をせず既知ファイルをすべて記録
// - shellChangedFilesHint(): 実行後に mtime を比較し、変化したファイルのヒント文を作る
// 呼び出し元: tools/shell.ts（Bash ツール）と tools/powerShell.ts（PowerShell ツール）。
// このヒントが無いと、モデルは古い内容のまま Edit して外部変更を上書きしてしまう恐れがある。
describe('Bash changed-file hints', () => {
  beforeAll(async () => {
    await initializeShellParsers();
  });
  let cwd: string;
  let file: string;
  let cache: FileStateCache;
  let config: Config;
  let rules: PermissionRules;
  let permission: ReturnType<typeof createIsolatedPermissionSession>;

  // 【補足】各テストごとに一時ディレクトリと sample.txt を作り、
  // 空の権限ルール・最小限の Config モック（getTargetDir と permission だけ）を用意する。
  // `as unknown as Config` は、必要なメソッドだけ持つオブジェクトを Config 型として扱うための型キャスト
  // （Java の強制キャストに近いが、実行時チェックは行われない）。
  beforeEach(() => {
    cwd = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'shell-read-state-'),
    );
    file = path.join(cwd, 'sample.txt');
    fs.writeFileSync(file, 'one\ntwo\nthree\n');
    cache = createFileStateCacheWithSizeLimit(10);
    rules = { allow: {}, deny: {}, ask: {} };
    permission = createIsolatedPermissionSession({
      permissionMode: 'default',
      additionalDirectories: [],
      cwd,
      rules,
      toolCheckerMap: new Map(),
    });
    config = {
      getTargetDir: () => cwd,
      permission,
    } as unknown as Config;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // 【補足】「モデルが Read ツールで sample.txt を読み済み」の状態をキャッシュに再現するヘルパー。
  // timestamp には現在のファイル mtime を入れる（後で mtime を進めると「変更あり」と判定される）。
  function seed() {
    cache.set(file, {
      content: 'one\ntwo\nthree\n',
      timestamp: Math.floor(fs.statSync(file).mtimeMs),
      offset: undefined,
      limit: undefined,
    });
  }

  // 【補足】PowerShell など Bash 以外のシェル向け API（snapshotKnownShellFileState）の検証。
  // 1. コマンド解析なしで既知ファイルを監視対象にできる
  // 2. 監視・ヒント生成でキャッシュのエントリーを書き換えない（＝勝手に「読んだ」扱いにしない）
  // 3. 中断済みシグナル（AbortSignal.abort()）なら空配列を返す
  it('lets another shell observe known files without Bash syntax or implicit reads', async () => {
    seed();
    const original = cache.get(file);
    const watched = await snapshotKnownShellFileState(cache);
    expect(watched).toHaveLength(1);
    expect(cache.get(file)).toBe(original);
    const time = new Date(Date.now() + 2000);
    fs.writeFileSync(file, 'changed by PowerShell');
    fs.utimesSync(file, time, time);
    expect(await shellChangedFilesHint(watched, cache, config)).toContain(
      'Read the relevant content before editing',
    );
    expect(cache.get(file)).toBe(original);
    expect(
      await snapshotKnownShellFileState(cache, AbortSignal.abort()),
    ).toEqual([]);
  });

  // 【補足】書き込みの兆候が無い／読み取り専用と判定されるコマンドでは、
  // fs.promises.stat を一切呼ばない（＝無駄なファイルスキャンをしない）ことを確認する。
  // `ls format` は "format" という単語を含むが読み取り専用なので除外される、という境界ケース。
  // vi.spyOn は本物の関数を包んで呼び出し回数を記録するモック（Java の Mockito.spy に相当）。
  it.each([
    'python --version',
    'node --version',
    'sed -n 1p sample.txt',
    'ls format',
    'echo ok > /dev/null',
  ])('does not scan for a read-only command: %s', async (command) => {
    seed();
    const stat = vi.spyOn(fs.promises, 'stat');
    expect(await snapshotShellFileState(command, cache, { cwd })).toEqual([]);
    expect(stat).not.toHaveBeenCalled();
  });

  // 【補足】キャッシュに大量のファイルがあっても、同時に走る stat 呼び出しは最大 16 件
  // （実装側の FILE_STAT_CONCURRENCY）に抑えられることを検証する。
  // stat をモックし、呼び出し中の件数 active の最大値 peak を記録している。
  // setImmediate で 1 ティック待たせることで、並行実行が本当に重なる状況を作っている。
  // stat の呼び出し回数が count * 2 なのは、実行前のスナップショットと実行後の比較で 1 回ずつ呼ぶため。
  // 上限が無いと、数千ファイルで一斉に stat してファイルディスクリプタ枯渇などを起こしうる。
  it.each([0, 100, 5000])(
    'bounds stat concurrency with %i cached files',
    async (count) => {
      cache = createFileStateCacheWithSizeLimit(5000);
      for (let i = 0; i < count; i++) {
        cache.set(path.join(cwd, String(i)), {
          content: 'known',
          timestamp: 1000,
          offset: undefined,
          limit: undefined,
        });
      }
      let active = 0;
      let peak = 0;
      const stats = fs.statSync(file);
      stats.mtimeMs = 1000;
      const bigintStats = fs.statSync(file, { bigint: true });
      const stat = vi
        .spyOn(fs.promises, 'stat')
        .mockImplementation(async (_path, options) => {
          active++;
          peak = Math.max(peak, active);
          await new Promise<void>((resolve) => setImmediate(resolve));
          active--;
          return options?.bigint ? bigintStats : stats;
        });
      const watched = await snapshotShellFileState('pnpm run format', cache, {
        cwd,
      });
      expect(watched).toHaveLength(count);
      expect(
        await shellChangedFilesHint(watched, cache, config),
      ).toBeUndefined();
      expect(stat).toHaveBeenCalledTimes(count * 2);
      expect(peak).toBeLessThanOrEqual(16);
    },
  );

  // 【補足】ユーザーが中断（Esc 等）した後はスナップショット取得自体を行わないことを確認する。
  it('stops scanning after cancellation', async () => {
    seed();
    const signal = AbortSignal.abort();
    const stat = vi.spyOn(fs.promises, 'stat');
    expect(
      await snapshotShellFileState('touch sample.txt', cache, { signal }),
    ).toEqual([]);
    expect(stat).not.toHaveBeenCalled();
  });

  // 【補足】セキュリティ観点のテスト。Read 権限が deny / ask（確認が必要）に設定されているファイルについては、
  // 「変更されたファイルのパス」すらヒントに含めない（情報漏えい防止）。
  // permission.check が 1 回呼ばれていることで、権限チェックを経由して除外されたことを確認している。
  // `as const` は配列要素を 'deny' | 'ask' のリテラル型として扱わせる TypeScript 構文。
  it.each(['deny', 'ask'] as const)(
    'does not disclose changed paths restricted by %s',
    async (behavior) => {
      seed();
      const watched = await snapshotShellFileState('touch sample.txt', cache);
      fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
      permission.setRules({
        allow: {},
        deny: {},
        ask: {},
        [behavior]: { session: ['Read'] },
      });
      const ask = vi.spyOn(permission, 'check');
      expect(
        await shellChangedFilesHint(watched, cache, config),
      ).toBeUndefined();
      expect(ask).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】変更ファイルが多いとき、ヒントに列挙するパスは 5 件までに絞り、
  // 総数（7 件）と残数（and 2 more）は正しく伝えることを確認する。モデルへの出力が長くなりすぎないための制限。
  it('limits displayed paths and preserves the total changed count', async () => {
    for (let i = 0; i < 7; i++) {
      const current = path.join(cwd, `file-${i}.txt`);
      fs.writeFileSync(current, 'before');
      cache.set(current, {
        content: 'before',
        timestamp: 1,
        offset: undefined,
        limit: undefined,
      });
    }
    const watched = await snapshotShellFileState('pnpm format', cache);
    for (const current of cache.keys())
      fs.utimesSync(current, new Date(), new Date(Date.now() + 2000));
    const hint = await shellChangedFilesHint(watched, cache, config);
    expect(hint).toContain(
      '7 previously read file(s) changed during this command',
    );
    expect(hint?.match(/file-\d\.txt/g)).toHaveLength(5);
    expect(hint).toContain('and 2 more');
  });

  // 【補足】ファイルが変わっていても、ツール実行コンテキストのシグナルが中断済みならヒントを返さない。
  it('does not emit a hint after cancellation', async () => {
    seed();
    const watched = await snapshotShellFileState('touch sample.txt', cache);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
    expect(
      await shellChangedFilesHint(watched, cache, config, {
        signal: AbortSignal.abort(),
      } as ToolUseContext),
    ).toBeUndefined();
  });

  // 【補足】競合状態（race condition）のテスト。同じターンで並行実行された別の Read ツールが、
  // ヒント生成中の権限チェックの「最中」にキャッシュを更新した場合、もう読み直し済みなのでヒントは不要。
  // permission.check を 1 回だけ差し替え（mockImplementationOnce）、その中で seed() してキャッシュ更新を再現している。
  it('drops a stale hint if a sibling Read refreshes during permission checking', async () => {
    seed();
    const watched = await snapshotShellFileState('touch sample.txt', cache);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
    const checkPermission = permission.check.bind(permission);
    vi.spyOn(permission, 'check').mockImplementationOnce(
      async (...args) => {
        seed();
        return checkPermission(...args);
      },
    );
    expect(await shellChangedFilesHint(watched, cache, config)).toBeUndefined();
  });

  // 【補足】シェルによる書き換えをヒントで知らせる一方、キャッシュの内容は古いまま維持すること
  // （新しい内容をモデルが「読んだ」ことにしない）を確認する。読んだことにすると、
  // モデルが新内容を見ないまま Edit できてしまうため。
  it('hints about a shell write without marking the new contents read', async () => {
    cache.set(file, {
      content: 'one\ntwo\nthree\n',
      timestamp: Math.floor(fs.statSync(file).mtimeMs),
      offset: undefined,
      limit: undefined,
    });
    const previous = cache.get(file)!;
    const watched = await snapshotShellFileState(
      'python3 rewrite.py --write',
      cache,
    );
    fs.writeFileSync(file, 'changed\n');
    fs.utimesSync(file, new Date(), new Date(previous.timestamp + 2000));
    expect(await shellChangedFilesHint(watched, cache, config)).toContain(
      JSON.stringify(file),
    );
    expect(cache.get(file)).toBe(previous);
    expect(previous.content).toBe('one\ntwo\nthree\n');
  });

  it('does not hint when a sibling read has already refreshed the file', async () => {
    cache.set(file, {
      content: 'one\ntwo\nthree\n',
      timestamp: Math.floor(fs.statSync(file).mtimeMs),
      offset: undefined,
      limit: undefined,
    });
    const watched = await snapshotShellFileState('touch sample.txt', cache);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
    // Model a sibling Read committing a new cache entry.
    // 並行実行された別の Read が新しいキャッシュエントリーを書き込んだ状態を再現する。
    // 【補足】実装はエントリーのオブジェクト同一性（cache.get(path) !== state）で更新を検知するため、
    // 新しいオブジェクトを set すればヒント対象外になる。
    cache.set(file, {
      content: 'one\ntwo\nthree\n',
      timestamp: Math.floor(fs.statSync(file).mtimeMs),
      offset: 1,
      limit: undefined,
    });
    expect(await shellChangedFilesHint(watched, cache, config)).toBeUndefined();
  });
});

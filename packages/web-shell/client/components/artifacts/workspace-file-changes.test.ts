import { describe, expect, it } from 'vitest';
import type { TurnOutputFileChange } from './TurnOutputs';
import {
  filterWorkspaceFileChanges,
  fileChangeOwnerSessionId,
  workspaceRelativeChangePath,
  loadGitIgnoredChangePaths,
} from './workspace-file-changes';

// 【補足】このファイルの役割: workspace-file-changes.ts（会話ターンごとの「変更されたファイル」一覧を
// ワークスペース内の正当なファイルだけに絞り込む純粋関数群）のテスト。これらの関数は
// useWorkspaceFileChanges.ts（React フック）や App.tsx から使われ、変更一覧パネルに何を出すかを決める。
// パス境界チェック（ワークスペース外・ホーム・'..' 脱出の拒否）はセキュリティ上も重要なので網羅的に検証する。

describe('workspace file changes', () => {
  // 【補足】loadGitIgnoredChangePaths は 256 件ずつバッチで .gitignore 判定を問い合わせる。
  // 257 件渡して 2 バッチ目を失敗させ、(1) 2 回呼ばれる（=バッチ分割される）、(2) 1 バッチ目で
  // 得た判定結果（known.log）は捨てずに返す、ことを確認する。
  it('keeps earlier ignored verdicts when a later batch fails', async () => {
    const paths = [
      'known.log',
      ...Array.from({ length: 256 }, (_, index) => `file-${index}.ts`),
    ];
    let calls = 0;
    const ignored = await loadGitIgnoredChangePaths(paths, async () => {
      if (++calls > 1) throw new Error('offline');
      return { ignoredPaths: ['known.log'] };
    });
    expect(calls).toBe(2);
    expect([...ignored]).toEqual(['known.log']);
  });

  // 【補足】サブエージェントの仮想セッション ID（'subagent.<base64url(親ID)>.<base64url(agentId)>'）から
  // 親セッション ID を取り出せること、通常 ID はそのまま返ること、そして不正な形式や
  // デコード結果が '../parent' のような許可外文字列になる ID は undefined（拒否）になることを検証する。
  it('resolves a virtual child to the real parent and rejects malformed encodings', () => {
    expect(fileChangeOwnerSessionId('parent-session')).toBe('parent-session');
    expect(
      fileChangeOwnerSessionId(
        `subagent.${btoa('parent-session').replace(/=+$/, '')}.YWdlbnQ`,
      ),
    ).toBe('parent-session');
    expect(fileChangeOwnerSessionId('subagent.invalid')).toBeUndefined();
    expect(
      fileChangeOwnerSessionId(
        `subagent.${btoa('../parent').replace(/=+$/, '')}.YWdlbnQ`,
      ),
    ).toBeUndefined();
  });
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 各行は [変更パス, ワークスペースルート, 期待する相対パス（外側なら undefined）]。
  // 確認している観点: 絶対/相対パス、'..' による脱出、接頭辞だけ一致する別ディレクトリ（/project-other）、
  // Windows のドライブレター形式、ルートが '/' や 'C:/' の場合、空のルート、'~'（ホーム）始まりの拒否、
  // ':' を含む通常のファイル名がドライブ指定と誤認されないこと。
  it.each([
    ['/project/src/a.ts', '/project', 'src/a.ts'],
    ['src/../a.ts', '/project', 'a.ts'],
    ['/project-other/a.ts', '/project', undefined],
    ['/project/../outside/a.ts', '/project', undefined],
    ['../outside/a.ts', '/project', undefined],
    ['/global/memory/a.md', '/project', undefined],
    ['C:\\project\\src\\a.ts', 'C:\\project', 'src/a.ts'],
    ['C:\\outside\\a.ts', 'C:\\project', undefined],
    ['C:\\project\\..\\..\\outside.ts', 'C:\\project', undefined],
    ['C:/../../outside.ts', 'C:/project', undefined],
    ['C:/project/../source.ts', 'C:/', 'source.ts'],
    ['/src/a.ts', '/', 'src/a.ts'],
    ['src/a.ts', '', undefined],
    ['~/secrets/a.ts', '/project', undefined],
    ['release:2026-11-03.md', '/project', 'release:2026-11-03.md'],
    ['~', '/project', undefined],
  ])('resolves %s inside %s', (file, cwd, expected) => {
    expect(workspaceRelativeChangePath(file, cwd)).toBe(expected);
  });

  // 【補足】filterWorkspaceFileChanges が、git 無視対象（ignored.log）とワークスペース外の変更
  // （/global/memory.md、../external）を除外し、変更が残らないターン（noise）は結果から消すこと、
  // かつ入力の配列（transcript から作られたデータ）を破壊的に変更しないことを検証する。
  it('excludes ignored and external changes without mutating transcript-derived inputs', () => {
    const change = (path: string): TurnOutputFileChange => ({
      path,
      status: 'created',
      toolCallId: path,
      isArtifact: false,
      diffs: [],
    });
    const changes = [
      change('/project/src/a.ts'),
      change('temporary.py'),
      change('/project/ignored.log'),
      change('/global/memory.md'),
    ];
    const input = new Map([
      ['turn', changes],
      ['noise', [change('../external')]],
    ]);
    const result = filterWorkspaceFileChanges(
      input,
      '/project',
      new Set(['ignored.log']),
    );
    expect(result.get('turn')).toEqual(changes.slice(0, 2));
    expect(result.has('noise')).toBe(false);
    expect(changes).toHaveLength(4);
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-skills-status.ts の createWorkspaceSkillsStatusProvider を
// `autoDiscover: true`（設定画面用カタログの自動検出）で使ったときの挙動を検証するテスト。
// 自動検出 = chokidar によるスキルディレクトリのファイル監視 + 一定間隔（1 秒）ごとの
// バックグラウンド再検証（stale-while-revalidate）。主な利用元は server.ts のスキル設定画面用プロバイダー。
// - chokidar の watch は EventEmitter ベースの偽 Watcher に差し替え、emit('all'/'error') で
//   ファイルイベントや監視エラーを手動で発生させる。
// - Date.now をスパイして now 変数で時刻を制御し、再検証間隔（1 秒）の境界を再現する。
// - SkillManager.prototype.listSkills をスパイして「新規（cold）スキャン」の回数を数えたり、
//   gate（deferred）でスキャンを途中で止めたりして、並行実行や順序の問題を再現する。
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SkillManager } from '@qwen-code/qwen-code-core/skills/skill-manager.js';
import { createWorkspaceSkillsStatusProvider } from './workspace-skills-status.js';

// 【補足】chokidar の watch と stderr 出力をモックに差し替える。node:fs/promises は
// 本物を返すだけのモックにしているが、こうすると vi.spyOn(fs, 'readdir') でモジュールの
// エクスポートを差し替えられるようになる（ESM の名前空間オブジェクトは本来書き換え不可のため）。
const { watch, stderr } = vi.hoisted(() => ({
  watch: vi.fn(),
  stderr: vi.fn(),
}));
vi.mock('chokidar', () => ({ watch }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof fs>()),
}));
vi.mock('../utils/stdioHelpers.js', () => ({ writeStderrLine: stderr }));

// 【補足】chokidar の FSWatcher の代わり。EventEmitter なので emit でイベントを発火でき、
// close はスパイとして呼び出し回数を検証できる。
class Watcher extends EventEmitter {
  close = vi.fn(async () => {
    this.removeAllListeners();
  });
}

// 【補足】外から resolve できる Promise（テストでスキャンを一時停止させる「ゲート」として使う）。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('configuration catalog automatic discovery', () => {
  let root: string;
  let workspace: string;
  let home: string;
  let now: number;
  let providers: Array<ReturnType<typeof createWorkspaceSkillsStatusProvider>>;
  let watchers: Map<string, Watcher>;

  // 【補足】各テストごとに一時ディレクトリにワークスペースと QWEN_HOME（ユーザーレベルの
  // スキル置き場 home/skills）を作り、safe mode を無効、時刻を 1,000,000 に固定する。
  // watch は呼ばれるたびに偽 Watcher を作り、ディレクトリ別に watchers に記録する。
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-catalog-discovery-'));
    workspace = path.join(root, 'workspace');
    home = path.join(root, 'home');
    await fs.mkdir(workspace);
    await fs.mkdir(home);
    await fs.mkdir(path.join(home, 'skills'));
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv('QWEN_CODE_SAFE_MODE', '0');
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    providers = [];
    watchers = new Map();
    watch.mockImplementation((directory: string) => {
      const watcher = new Watcher();
      watchers.set(directory, watcher);
      return watcher;
    });
  });

  afterEach(async () => {
    await Promise.all(providers.map((provider) => provider.dispose?.()));
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    watch.mockReset();
    stderr.mockReset();
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】autoDiscover を有効にしたプロバイダーを作り、afterEach で dispose するために記録する。
  function create(
    options: Parameters<typeof createWorkspaceSkillsStatusProvider>[0] = {},
  ) {
    const provider = createWorkspaceSkillsStatusProvider({
      autoDiscover: true,
      ...options,
    });
    providers.push(provider);
    return provider;
  }

  // 【補足】<cwd>/.qwen/skills/<name>/SKILL.md を書き出す（project レベルのスキル）。
  async function writeSkill(name: string, description = name, cwd = workspace) {
    const directory = path.join(cwd, '.qwen', 'skills', name);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\nInstructions\n`,
    );
    return directory;
  }

  // 【補足】GET（provider 呼び出し）が無くても、ファイル監視イベントだけで再検証が走ること、
  // そしてスキャン実行中に来た追加イベントは 1 回の後続スキャンにまとめられる（合計 2 回）ことを検証する。
  // 最後の読み取りで余計なスキャンが起きない（scans が 2 のまま）ことも確認する。
  it('refreshes from filesystem events without a GET and coalesces events during a scan', async () => {
    await writeSkill('existing');
    const provider = create();
    await provider(workspace);
    const gate = deferred();
    const scanned = deferred();
    const original = SkillManager.prototype.listSkills;
    let scans = 0;
    vi.spyOn(SkillManager.prototype, 'listSkills').mockImplementation(
      async function (this: SkillManager, options) {
        const cold = this.getCachedSkills() === null;
        const result = await original.call(this, options);
        if (cold && ++scans === 1) {
          scanned.resolve();
          await gate.promise;
        }
        return result;
      },
    );
    const watcher = watchers.get(path.join(workspace, '.qwen', 'skills'))!;
    await writeSkill('first');
    watcher.emit('all', 'add', 'first/SKILL.md');
    await scanned.promise;
    await writeSkill('second');
    watcher.emit('all', 'add', 'second/SKILL.md');
    gate.resolve();
    await vi.waitFor(() => expect(scans).toBe(2));
    await vi.waitFor(async () =>
      expect((await provider(workspace)).skills.map((s) => s.name)).toContain(
        'second',
      ),
    );
    await provider(workspace);
    expect(scans).toBe(2);
  });

  // 【補足】監視対象外（まだ存在しないディレクトリ等）の変更は、読み取り時の定期再検証で取り込むこと:
  // 1. 前回から 999ms では再検証しない（スキャン 1 回のまま）。1000ms で再検証して新スキルが見える。
  // 2. settings.json の無効化設定は、再スキャンを待たずにウォーム読み取りで即反映される。
  // 3. 内容の編集・ディレクトリ削除も、その後の再検証ウィンドウで反映される。
  it('reconciles missing directories over successive windows and applies settings on warm reads', async () => {
    const provider = create();
    const original = SkillManager.prototype.listSkills;
    let scans = 0;
    vi.spyOn(SkillManager.prototype, 'listSkills').mockImplementation(function (
      this: SkillManager,
      options,
    ) {
      if (this.getCachedSkills() === null) scans++;
      return original.call(this, options);
    });
    await provider(workspace);
    const directory = await writeSkill('external', 'first');
    now += 999;
    expect((await provider(workspace)).skills.map((s) => s.name)).not.toContain(
      'external',
    );
    expect(scans).toBe(1);
    now += 1;
    await vi.waitFor(async () =>
      expect((await provider(workspace)).skills.map((s) => s.name)).toContain(
        'external',
      ),
    );
    expect(scans).toBe(2);
    await fs.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { disabled: ['external'] } }),
    );
    expect(
      (await provider(workspace)).skills.find((s) => s.name === 'external')
        ?.status,
    ).toBe('disabled');
    await writeSkill('external', 'edited');
    now += 1000;
    await vi.waitFor(async () =>
      expect(
        (await provider(workspace)).skills.find((s) => s.name === 'external')
          ?.description,
      ).toBe('edited'),
    );
    await fs.rm(directory, { recursive: true });
    now += 1000;
    await vi.waitFor(async () =>
      expect(
        (await provider(workspace)).skills.map((s) => s.name),
      ).not.toContain('external'),
    );
  });

  // 【補足】ユーザーレベルのディレクトリ（home/skills）の監視は複数ワークスペースで 1 つを共有すること、
  // 他ワークスペースのスキルが混ざらないこと、invalidate したワークスペース固有の監視だけが閉じられ
  // 共有監視は残ること、dispose で全監視が閉じられ以後は未初期化を返すことを検証する。
  it('shares subscriptions across workspaces and releases only the removed workspace', async () => {
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    await writeSkill('one');
    await writeSkill('two', 'two', other);
    const provider = create();
    await Promise.all([provider(workspace), provider(other)]);
    const userDirectory = path.join(home, 'skills');
    expect(
      watch.mock.calls.filter(([dir]) => dir === userDirectory),
    ).toHaveLength(1);
    expect((await provider(other)).skills.map((s) => s.name)).not.toContain(
      'one',
    );
    const shared = watchers.get(userDirectory)!;
    const own = watchers.get(path.join(workspace, '.qwen', 'skills'))!;
    provider.invalidate?.(workspace);
    expect(own.close).toHaveBeenCalledOnce();
    expect(shared.close).not.toHaveBeenCalled();
    await provider.dispose?.();
    expect(shared.close).toHaveBeenCalledOnce();
    expect((await provider(workspace)).initialized).toBe(false);
  });

  // 【補足】未信頼ワークスペース（workspaceTrusted: false）で不活性なスキル一覧を表示する設定
  // （includeUntrustedSkills: true）では、
  // - ワークスペースの settings.json（無効化指定）を読まない（status が 'ok' のまま）
  // - ファイル監視を作らず、定期再検証だけで新スキルを取り込む
  // - .agents ディレクトリ等を勝手に作らない（ディスクに副作用を残さない）
  // - safe mode に入ると bundled（同梱）スキルだけになり、その後もその方針を守る
  // ことを検証する。
  it('keeps safe and inert untrusted catalogs inside their trust policy across cycles', async () => {
    await writeSkill('project');
    await fs.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { disabled: ['project'] } }),
    );
    const provider = create({
      workspaceTrusted: false,
      includeUntrustedSkills: true,
    });
    expect(
      (await provider(workspace)).skills.find((s) => s.name === 'project')
        ?.status,
    ).toBe('ok');
    await writeSkill('later');
    now += 1000;
    await vi.waitFor(async () =>
      expect((await provider(workspace)).skills.map((s) => s.name)).toContain(
        'later',
      ),
    );
    expect(watch).not.toHaveBeenCalled();
    await expect(
      fs.stat(path.join(workspace, '.agents')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
    vi.stubEnv('QWEN_CODE_SAFE_MODE', '1');
    expect(
      (await provider(workspace)).skills.every((s) => s.level === 'bundled'),
    ).toBe(true);
    now += 1000;
    expect(
      (await provider(workspace)).skills.every((s) => s.level === 'bundled'),
    ).toBe(true);
    expect(watch).not.toHaveBeenCalled();
  });

  // 【補足】信頼済みワークスペースでも safe mode に入った瞬間に、既存の監視をすべて閉じること。
  it('drops trusted subscriptions immediately on entering safe mode', async () => {
    await writeSkill('project');
    const provider = create();
    await provider(workspace);
    const priorWatchers = [...watchers.values()];
    vi.stubEnv('QWEN_CODE_SAFE_MODE', '1');
    expect(
      (await provider(workspace)).skills.every((s) => s.level === 'bundled'),
    ).toBe(true);
    for (const watcher of priorWatchers)
      expect(watcher.close).toHaveBeenCalledOnce();
  });

  // 【補足】snapshot() 呼び出しや autoDiscover なしのプロバイダー（ランタイムのフォールバック用）では
  // ファイル監視を開始しないことを検証する。
  it('does not start watchers for snapshots or non-config fallback callers', async () => {
    await writeSkill('project');
    const provider = create();
    expect(
      (await provider.snapshot(workspace)).skills.map((s) => s.name),
    ).toContain('project');
    const fallback = create({ autoDiscover: false });
    await fallback(workspace);
    now += 10_000;
    await fallback(workspace);
    expect(watch).not.toHaveBeenCalled();
  });

  // 【補足】初回（cold）スキャンの途中で invalidate / dispose された場合、その古いスキャン結果を
  // キャッシュに入れず監視も開始しない（フェンスする）こと。invalidate 後の読み取りは新規スキャンで
  // 新しいスキルを返し、dispose 後は未初期化を返すことを検証する。
  it.each(['invalidate', 'dispose'] as const)(
    'fences a cold scan during %s',
    async (operation) => {
      await writeSkill('old');
      const gate = deferred();
      const scanned = deferred();
      const original = SkillManager.prototype.listSkills;
      vi.spyOn(SkillManager.prototype, 'listSkills').mockImplementationOnce(
        async function (this: SkillManager, options) {
          const result = await original.call(this, options);
          scanned.resolve();
          await gate.promise;
          return result;
        },
      );
      const provider = create();
      const oldRead = provider(workspace);
      await scanned.promise;
      if (operation === 'dispose') await provider.dispose?.();
      else provider.invalidate?.(workspace);
      gate.resolve();
      await oldRead;
      expect(watch).not.toHaveBeenCalled();
      if (operation === 'invalidate') {
        await writeSkill('new');
        expect((await provider(workspace)).skills.map((s) => s.name)).toContain(
          'new',
        );
      } else {
        expect((await provider(workspace)).initialized).toBe(false);
      }
    },
  );

  // 【補足】遅いバックグラウンドスキャンが進行中でも、同時に来た 20 件の読み取りは新たなスキャンを
  // 起こさず（scans は 1 のまま）、キャッシュ済みの一覧を待たずに即返すことを検証する。
  it('shares a slow background scan without delaying concurrent readers', async () => {
    await writeSkill('retained');
    const provider = create();
    await provider(workspace);
    const gate = deferred();
    const scanned = deferred();
    const original = SkillManager.prototype.listSkills;
    let scans = 0;
    vi.spyOn(SkillManager.prototype, 'listSkills').mockImplementation(
      async function (this: SkillManager, options) {
        if (this.getCachedSkills() === null) {
          scans++;
          scanned.resolve();
          await gate.promise;
        }
        return original.call(this, options);
      },
    );
    now += 1000;
    await provider(workspace);
    await scanned.promise;
    now += 1000;
    const results = await Promise.all(
      Array.from({ length: 20 }, () => provider(workspace)),
    );
    expect(scans).toBe(1);
    expect(
      results.every((result) =>
        result.skills.some((s) => s.name === 'retained'),
      ),
    ).toBe(true);
    gate.resolve();
  });

  // 【補足】バックグラウンドスキャンが 5 秒のタイムアウトを超えた場合の扱いを 3 シナリオで検証する。
  // - late-success: 枠は解放されるが、遅れて成功した結果は（より新しい結果が無ければ）反映される。
  // - newer-success: 枠の解放後に始まった新しいスキャンが先に反映されたら、遅い結果では上書きしない。
  // - invalidate: 無効化後に完了した遅い結果は反映しない。
  // タイムアウトが実時間で動くため、5.1 秒実際に待つ（テストのタイムアウトを 15 秒に延長）。
  it.each(['late-success', 'newer-success', 'invalidate'] as const)(
    'releases a timed-out slot and fences %s',
    async (scenario) => {
      await writeSkill('initial');
      const provider = create();
      await provider(workspace);
      const gate = deferred();
      const scanned = deferred();
      const original = SkillManager.prototype.listSkills;
      let scans = 0;
      vi.spyOn(SkillManager.prototype, 'listSkills').mockImplementation(
        async function (this: SkillManager, options) {
          const cold = this.getCachedSkills() === null;
          const result = await original.call(this, options);
          if (cold && ++scans === 1) {
            scanned.resolve();
            await gate.promise;
          }
          return result;
        },
      );
      await writeSkill('slow');
      now += 1000;
      await provider(workspace);
      await scanned.promise;
      // The timer is already running on real time; switching timers would lose it.
      // タイマーは既に実時間で動いているので、ここで偽タイマーに切り替えるとそのタイマーが失われる。
      await new Promise((resolve) => setTimeout(resolve, 5100));
      if (scenario !== 'late-success') {
        await fs.rm(path.join(workspace, '.qwen', 'skills', 'slow'), {
          recursive: true,
        });
        await writeSkill('newer');
        if (scenario === 'invalidate') provider.invalidate?.(workspace);
        now += 6000;
        await vi.waitFor(async () =>
          expect(
            (await provider(workspace)).skills.map((s) => s.name),
          ).toContain('newer'),
        );
      }
      gate.resolve();
      if (scenario === 'late-success') {
        await vi.waitFor(async () =>
          expect(
            (await provider(workspace)).skills.map((s) => s.name),
          ).toContain('slow'),
        );
      } else {
        await new Promise((resolve) => setImmediate(resolve));
        expect(
          (await provider(workspace)).skills.map((s) => s.name),
        ).not.toContain('slow');
      }
    },
    15000,
  );

  // 【補足】スキルディレクトリが読めない（EACCES）一時的な障害時は、欠けた一覧を反映せず完全な
  // 保持済みカタログを返し続け、エラーは stderr に記録する。回復後の再検証で新スキルが反映されることを検証する。
  it('retains a complete catalog after an unreadable directory and retries after recovery', async () => {
    await writeSkill('retained');
    const provider = create();
    await provider(workspace);
    const original = fs.readdir;
    const failing = vi.spyOn(fs, 'readdir').mockImplementation((...args) => {
      if (String(args[0]) === path.join(workspace, '.qwen', 'skills')) {
        return Promise.reject(
          Object.assign(new Error('unreadable'), { code: 'EACCES' }),
        );
      }
      return original(...args);
    });
    now += 1000;
    await provider(workspace);
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('unreadable'),
      ),
    );
    expect((await provider(workspace)).skills.map((s) => s.name)).toContain(
      'retained',
    );
    failing.mockRestore();
    await writeSkill('recovered');
    now += 1000;
    await vi.waitFor(async () =>
      expect((await provider(workspace)).skills.map((s) => s.name)).toContain(
        'recovered',
      ),
    );
  });

  // 【補足】列挙中に読み取りエラーがあった（hasDiscoveryReadErrors が true）部分的なカタログは
  // 反映せず古い一覧を維持し、後の完全なスキャンでは正しく置き換わる（削除・追加の両方が反映される）ことを検証する。
  it('rejects a partially discovered catalog and publishes a later complete scan', async () => {
    const directory = await writeSkill('retained');
    const provider = create();
    await provider(workspace);
    await fs.rm(directory, { recursive: true });
    await writeSkill('replacement');
    const failedDiscovery = vi
      .spyOn(SkillManager.prototype, 'hasDiscoveryReadErrors')
      .mockReturnValue(true);
    now += 1000;
    await provider(workspace);
    await vi.waitFor(() => expect(failedDiscovery).toHaveBeenCalled());
    const retained = (await provider(workspace)).skills.map((s) => s.name);
    expect(retained).toContain('retained');
    expect(retained).not.toContain('replacement');
    failedDiscovery.mockRestore();
    now += 1000;
    await vi.waitFor(async () => {
      const refreshed = (await provider(workspace)).skills.map((s) => s.name);
      expect(refreshed).toContain('replacement');
      expect(refreshed).not.toContain('retained');
    });
  });

  // 【補足】監視が非同期にエラーを出した場合、その監視を閉じ、30 秒間は再作成しない
  // （読み取りのたびに作り直して stderr を埋めない）こと、その間も読み取り時の再検証で変更を
  // 取り込めること、30 秒後の読み取りで監視が再作成されることを検証する。
  it('recovers from asynchronous watcher failure using read reconciliation', async () => {
    await writeSkill('initial');
    const provider = create();
    await provider(workspace);
    const watcher = watchers.get(path.join(workspace, '.qwen', 'skills'))!;
    watcher.emit('error', new Error('watch unavailable'));
    expect(watcher.close).toHaveBeenCalledOnce();
    for (let read = 0; read < 3; read++) await provider(workspace);
    const projectWatches = () =>
      watch.mock.calls.filter(
        ([dir]) => dir === path.join(workspace, '.qwen', 'skills'),
      ).length;
    expect(projectWatches()).toBe(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    await writeSkill('recovered');
    now += 1000;
    await vi.waitFor(async () =>
      expect((await provider(workspace)).skills.map((s) => s.name)).toContain(
        'recovered',
      ),
    );
    expect(projectWatches()).toBe(1);
    now += 30_000;
    await provider(workspace);
    expect(projectWatches()).toBe(2);
  });
});

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つの設定サービス（createCliSettingsService() が返す SettingsService）を
// 複数プロジェクトで共有したときの「設定ソース（ユーザー / プロジェクト / ローカル / フラグ）」の扱いを、
// 実ファイルで検証する結合テスト。主な確認点:
//   - ユーザー設定の生テキスト（raw）はプロジェクト間で共有・キャッシュされるが、各ロード結果（ビュー）は独立したコピー
//   - キャッシュは明示的な無効化（clearSettingsCache / reload）までディスク変更を反映しない
//   - ファイル監視（watchChanges）でユーザー設定の変更は全プロジェクトへ、プロジェクト / ローカル設定の変更は
//     そのプロジェクトだけへ伝わる
//   - 旧来の書き込み経路（mutateSettingsFile）でも読み手のキャッシュが正しく無効化される
// 対話モードで複数プロジェクトを切り替える（daemon / Web Shell など）場合に、設定が混ざったり古いまま残ったりしないための保証。
import { createCliSettingsService } from './createCliSettingsService.js';
import { loadSettingsWithService } from '../test-utils/resolveSettings.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

// 【補足】ユーザー設定ディレクトリ（Storage.getGlobalConfigDir / getGlobalSettingsPath）を一時ディレクトリに
// 差し替える。settings.ts の USER_SETTINGS_PATH はモジュール読み込み時に Storage から計算される定数なので、
// 環境変数ではなく core モジュール自体をモックし、import より前（vi.mock の巻き上げ）に差し替えている。
// paths は vi.hoisted で作った共有オブジェクトで、モックのファクトリ内で決めたパスを afterAll の後片付けから参照するためのもの。
// ディレクトリ名に中文と空白を含め、パスのエスケープ不備も検出できるようにしている。
const paths = vi.hoisted(() => ({ root: '' }));
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  paths.root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'shared-user-settings-中文 空格-'),
  );
  return {
    ...actual,
    Storage: class extends actual.Storage {
      static override getGlobalConfigDir(): string {
        return paths.root;
      }
      static override getGlobalSettingsPath(): string {
        return path.join(paths.root, 'settings.json');
      }
    },
  };
});

import { CONFIG_DIR } from '@qwen-code/core';
import { UserSettingsSource } from '@qwen-code/resource';
import { mutateSettingsFile } from './settingsPersistence.js';
import {
  USER_SETTINGS_PATH,
  setFlagSettingsPath,
  clearSettingsCache,
  SettingScope,
} from './settings.js';

afterAll(() => {
  vi.unstubAllEnvs();
  setFlagSettingsPath(undefined);
  rmSync(paths.root, { recursive: true, force: true });
});

// 【補足】sources に ['user'] だけを指定したロードでは、プロジェクト設定のソースを取得すらしない
// （getProjectSettingsSources が呼ばれない）ことを確認する。project は読み取り専用の空扱いになる。
// その後、指定なしの通常ロードでは初めてプロジェクト設定が読まれる。
it('keeps an explicit user-only load from acquiring project sources', async () => {
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  const projectDir = join(paths.root, 'user-only-project');
  mkdirSync(join(projectDir, CONFIG_DIR), { recursive: true });
  writeFileSync(
    join(projectDir, CONFIG_DIR, 'settings.json'),
    JSON.stringify({ context: { fileName: 'project.md' } }),
  );
  const getProject = vi.spyOn(service, 'getProjectSettingsSources');
  const userOnly = loadSettingsWithService(projectDir, service, ['user']);
  expect(getProject).not.toHaveBeenCalled();
  expect(userOnly.project.readOnly).toBe(true);
  expect(userOnly.merged.context.fileName).not.toBe('project.md');
  const complete = loadSettingsWithService(projectDir, service);
  expect(getProject).toHaveBeenCalledOnce();
  expect(complete.merged.context.fileName).toBe('project.md');
  await service.dispose();
});

// 【補足】共有キャッシュと独立ビューの関係を段階的に確認する長いテスト。流れ:
//   1. プロジェクト A / B とユーザー設定を用意し、A をロード（ui.theme は環境変数 ${SHARED_TEST_THEME} = dark で展開）。
//   2. ディスク上のファイルをすべて書き換え、環境変数も light に変える。
//   3. B と A（2 回目）をロード → ファイル内容は共有キャッシュのまま（A.md / 11）だが、環境変数の展開はロードごとに
//      行われるので B の theme は light。各ロード結果は別オブジェクト。
//   4. A のビューを未信頼にしたり、A の user 設定を書き換えたりしても、他のビューには影響しない。
//   5. フラグ設定（プロセス全体: setFlagSettingsPath / セッション固有: 第 4 引数）の優先順位を確認。
//   6. clearSettingsCache() 後のロードで初めてディスクの変更が反映される。
//   7. 個別ビューの reload() でも最新のディスク内容が読み直される。
it('shares raw user text across projects while each load produces an independent session snapshot', async () => {
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  const aDir = join(paths.root, '项目 A');
  const bDir = join(paths.root, '项目 B');
  for (const [dir, name] of [
    [aDir, 'A.md'],
    [bDir, 'B.md'],
  ]) {
    mkdirSync(join(dir, CONFIG_DIR), { recursive: true });
    writeFileSync(
      join(dir, CONFIG_DIR, 'settings.json'),
      JSON.stringify({ context: { fileName: name } }),
    );
  }
  writeFileSync(
    join(aDir, CONFIG_DIR, 'settings.local.json'),
    JSON.stringify({ context: { discoveryMaxDirs: 11 } }),
  );
  writeFileSync(
    USER_SETTINGS_PATH,
    JSON.stringify({
      security: { folderTrust: { enabled: false } },
      ui: { theme: '${SHARED_TEST_THEME}' },
    }),
  );
  vi.stubEnv('SHARED_TEST_THEME', 'dark');
  service.invalidateAll();
  const a = loadSettingsWithService(aDir, service);
  // Physical changes stay behind the shared raw snapshots until invalidation.
  // ディスク上の変更は、共有の生のスナップショットを無効化するまでビューに現れない。
  writeFileSync(
    USER_SETTINGS_PATH,
    JSON.stringify({ ui: { theme: 'physically-changed' } }),
  );
  writeFileSync(
    join(aDir, CONFIG_DIR, 'settings.json'),
    JSON.stringify({ context: { fileName: 'project-physically-changed.md' } }),
  );
  writeFileSync(
    join(aDir, CONFIG_DIR, 'settings.local.json'),
    JSON.stringify({ context: { discoveryMaxDirs: 22 } }),
  );
  vi.stubEnv('SHARED_TEST_THEME', 'light');
  const b = loadSettingsWithService(bDir, service);
  const sameProject = loadSettingsWithService(aDir, service);
  expect(a).not.toBe(sameProject);
  expect(a.user.settings).not.toBe(b.user.settings);
  expect(a.user.settings.ui?.theme).toBe('dark');
  expect(b.user.settings.ui?.theme).toBe('light');
  expect(a.merged.context.fileName).toBe('A.md');
  expect(b.merged.context.fileName).toBe('B.md');
  expect(sameProject.merged.context.fileName).toBe('A.md');
  expect(sameProject.merged.context.discoveryMaxDirs).toBe(11);
  // 【補足】A のビューだけを未信頼にすると、そのビューのプロジェクト設定は空になるが、同じプロジェクトの
  // 別ビュー（sameProject）には影響しない。
  a.setTrusted(false);
  expect(a.project.settings).toEqual({});
  expect(sameProject.merged.context.fileName).toBe('A.md');
  // 【補足】ビューの設定オブジェクトを直接書き換えても、他プロジェクトのビューに漏れない（深いコピーである）ことを確認。
  // `!` は非 null アサーション（non-null assertion）で、「ここでは undefined でない」とコンパイラに伝える TypeScript の記法。
  a.user.settings.ui!.theme = 'private';
  expect(b.user.settings.ui?.theme).toBe('light');
  const flag = join(paths.root, 'flag.json');
  writeFileSync(flag, JSON.stringify({ context: { fileName: 'FLAG.md' } }));
  // 【補足】プロセス全体のフラグ設定パスを設定すると、それ以降のロードではフラグ層が最優先になる。
  // 既にロード済みのビュー（sameProject）は変わらない。
  setFlagSettingsPath(flag);
  const flagged = loadSettingsWithService(aDir, service);
  expect(flagged.merged.context.fileName).toBe('FLAG.md');
  expect(sameProject.merged.context.fileName).toBe('A.md');
  // An explicit per-session flag path wins over the process-level one and
  // leaves sibling projections on the process-level layer untouched.
  // セッション固有のフラグパスを明示した場合はプロセス全体のパスより優先する。
  // プロセス全体のフラグ層を使う他のビューには影響しない。
  const sessionFlag = join(paths.root, 'session-flag.json');
  writeFileSync(
    sessionFlag,
    JSON.stringify({ context: { fileName: 'SESSION-FLAG.md' } }),
  );
  const sessionFlagged = loadSettingsWithService(
    aDir,
    service,
    undefined,
    sessionFlag,
  );
  expect(sessionFlagged.flag.path).toBe(sessionFlag);
  expect(sessionFlagged.merged.context.fileName).toBe('SESSION-FLAG.md');
  expect(loadSettingsWithService(aDir, service).merged.context.fileName).toBe(
    'FLAG.md',
  );
  setFlagSettingsPath(undefined);
  // 【補足】共有キャッシュを破棄すると、以降のロードで手順 2 で書き換えたディスク内容が反映される。
  clearSettingsCache();
  const cleared = loadSettingsWithService(aDir, service);
  expect(cleared.user.settings.ui?.theme).toBe('physically-changed');
  expect(cleared.merged.context.fileName).toBe('project-physically-changed.md');
  expect(cleared.merged.context.discoveryMaxDirs).toBe(22);
  writeFileSync(
    USER_SETTINGS_PATH,
    JSON.stringify({ ui: { theme: 'manually-reloaded' } }),
  );
  writeFileSync(
    join(aDir, CONFIG_DIR, 'settings.json'),
    JSON.stringify({ context: { fileName: 'project-manually-reloaded.md' } }),
  );
  writeFileSync(
    join(aDir, CONFIG_DIR, 'settings.local.json'),
    JSON.stringify({ context: { discoveryMaxDirs: 33 } }),
  );
  // 【補足】既存ビューの reload() でも最新内容が読み直される（ユーザー設定 / プロジェクト設定 / ローカル設定すべて）。
  b.reload();
  expect(b.user.settings.ui?.theme).toBe('manually-reloaded');
  sameProject.reload();
  expect(sameProject.merged.context.fileName).toBe(
    'project-manually-reloaded.md',
  );
  expect(sameProject.merged.context.discoveryMaxDirs).toBe(33);
  await service.dispose();
});

// 【補足】ファイル監視（watchChanges）による変更伝播のテスト。A・A（2 つ目のビュー）・B の 3 ビューに
// onChange（変更通知）と acceptChange（変更を受け入れるかを決めるフック。true で受け入れ）を登録して確認する:
//   1. ユーザー設定を変更 → 3 ビューすべてに反映され、'userSettings' として 1 回ずつ通知。
//   2. A のプロジェクト設定を変更 → A の 2 ビューだけに反映され、B は変わらない。
//   3. B のローカル設定を変更 → B だけに反映される。
//   4. A 経由でユーザー設定を保存（setValue）→ 他のビューには通知が届くが、書いた本人の A には
//      自分の書き込みが「外部変更」として跳ね返ってこない（エコーしない）。
// vi.waitFor() は条件を満たすまで繰り返し評価して待つ関数で、ファイル監視のような非同期の反映を待つのに使う。
it('watches shared user settings across projects while isolating project and local edits', async () => {
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  const aDir = join(paths.root, '监听项目 A');
  const bDir = join(paths.root, '监听项目 B');
  const aProject = join(aDir, CONFIG_DIR, 'settings.json');
  const bLocal = join(bDir, CONFIG_DIR, 'settings.local.json');
  for (const [dir, name, maxDirs] of [
    [aDir, 'A.md', 11],
    [bDir, 'B.md', 22],
  ] as const) {
    mkdirSync(join(dir, CONFIG_DIR), { recursive: true });
    writeFileSync(
      join(dir, CONFIG_DIR, 'settings.json'),
      JSON.stringify({ context: { fileName: name } }),
    );
    writeFileSync(
      join(dir, CONFIG_DIR, 'settings.local.json'),
      JSON.stringify({ context: { discoveryMaxDirs: maxDirs } }),
    );
  }
  writeFileSync(
    USER_SETTINGS_PATH,
    JSON.stringify({
      security: { folderTrust: { enabled: false } },
      ui: { theme: 'Default Dark' },
    }),
  );
  const stops: Array<() => void> = [];
  try {
    // Raw loading and watching need neither initialize() nor Skill resources.
    // 生ファイルの読み込みや監視に initialize() やスキルのリソースは不要。
    const a = loadSettingsWithService(aDir, service);
    const sameProject = loadSettingsWithService(aDir, service);
    const b = loadSettingsWithService(bDir, service);
    const aChange = vi.fn();
    const sameProjectChange = vi.fn();
    const bChange = vi.fn();
    const aHook = vi.fn(async () => true);
    const sameProjectHook = vi.fn(async () => true);
    const bHook = vi.fn(async () => true);
    // 【補足】各ビューに監視を登録し、戻り値の停止関数を stops に集めて finally で必ず止める（監視を残すとテストが終わらない）。
    for (const [settings, onChange, acceptChange] of [
      [a, aChange, aHook],
      [sameProject, sameProjectChange, sameProjectHook],
      [b, bChange, bHook],
    ] as const) {
      stops.push(await settings.watchChanges({ acceptChange, onChange }));
    }

    writeFileSync(
      USER_SETTINGS_PATH,
      JSON.stringify({
        security: { folderTrust: { enabled: false } },
        ui: { theme: 'Default Light' },
      }),
    );
    await vi.waitFor(
      () => {
        for (const settings of [a, sameProject, b]) {
          expect(settings.merged.ui.theme).toBe('Default Light');
        }
        for (const onChange of [aChange, sameProjectChange, bChange]) {
          expect(onChange).toHaveBeenCalledExactlyOnceWith('userSettings');
        }
      },
      { timeout: 8000 },
    );
    expect(a.user.settings).not.toBe(b.user.settings);

    writeFileSync(
      aProject,
      JSON.stringify({ context: { fileName: 'A-updated.md' } }),
    );
    await vi.waitFor(
      () => {
        expect(a.merged.context.fileName).toBe('A-updated.md');
        expect(sameProject.merged.context.fileName).toBe('A-updated.md');
      },
      { timeout: 8000 },
    );
    expect(b.merged.context.fileName).toBe('B.md');
    // 【補足】B の acceptChange はユーザー設定の変更時の 1 回だけ呼ばれ、A のプロジェクト設定変更では呼ばれていない。
    expect(bHook).toHaveBeenCalledExactlyOnceWith(
      'user_settings',
      USER_SETTINGS_PATH,
    );

    writeFileSync(
      bLocal,
      JSON.stringify({ context: { discoveryMaxDirs: 33 } }),
    );
    await vi.waitFor(() => expect(b.merged.context.discoveryMaxDirs).toBe(33), {
      timeout: 8000,
    });
    expect(a.merged.context.discoveryMaxDirs).toBe(11);
    expect(sameProject.merged.context.discoveryMaxDirs).toBe(11);
    expect(aChange.mock.calls).toEqual([['userSettings'], ['projectSettings']]);
    expect(sameProjectChange.mock.calls).toEqual(aChange.mock.calls);
    expect(bChange.mock.calls).toEqual([['userSettings'], ['localSettings']]);

    // A persisted user write crosses project boundaries but never echoes to A.
    // ユーザー設定への書き込みは別のプロジェクトにも届くが、書き込んだ A には通知が戻らない。
    expect(a.setValue(SettingScope.User, 'ui.theme', 'Default Dark')).toBe(
      true,
    );
    await vi.waitFor(() => {
      expect(sameProject.merged.ui.theme).toBe('Default Dark');
      expect(b.merged.ui.theme).toBe('Default Dark');
      expect(sameProjectChange).toHaveBeenCalledTimes(3);
      expect(bChange).toHaveBeenCalledTimes(3);
    });
    expect(aHook).toHaveBeenCalledTimes(2);
    expect(aChange).toHaveBeenCalledTimes(2);
    expect(sameProjectHook).toHaveBeenLastCalledWith(
      'user_settings',
      USER_SETTINGS_PATH,
    );
    expect(bHook).toHaveBeenLastCalledWith('user_settings', USER_SETTINGS_PATH);
    expect(sameProject.merged.context.fileName).toBe('A-updated.md');
    expect(b.merged.context.fileName).toBe('B.md');
    expect(b.merged.context.discoveryMaxDirs).toBe(33);
  } finally {
    for (const stop of stops) stop();
    await service.dispose();
  }
});

// 【補足】mutateSettingsFile（旧来の書き込み口）で書き込んだとき、同じファイルを読む UserSettingsSource や
// プロジェクト / ローカルの設定ソースのキャッシュが無効化され、次の read() で新しい内容が返ることを確認する。
// 書き込みは comment-json 経由なのでコメント（// retained comment）が保持され、整形（"value": 2）される。
// 変更なし（false を返す）の書き込みでも、その時点のディスク内容（"value":3）が読み手に反映される。
it('legacy writers invalidate user and project readers without migrating the write transaction', async () => {
  const root = mkdtempSync(join(tmpdir(), 'user-settings-write-中文 空格-'));
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  try {
    const file = join(root, 'settings.json');
    writeFileSync(file, '// retained comment\n{"value":1}');
    const a = new UserSettingsSource(file);
    const b = new UserSettingsSource(file);
    expect(a.read()).toContain('"value":1');
    b.read();
    mutateSettingsFile(file, (latest) => {
      latest['value'] = 2;
      return true;
    });
    expect(a.read()).toContain('"value": 2');
    expect(b.read()).toContain('"value": 2');
    expect(a.read()).toContain('// retained comment');
    writeFileSync(file, '{"value":3}');
    mutateSettingsFile(file, () => false);
    expect(a.read()).toContain('"value":3');

    const projectFile = join(root, 'project', CONFIG_DIR, 'settings.json');
    const localFile = join(root, 'project', CONFIG_DIR, 'settings.local.json');
    mkdirSync(join(root, 'project', CONFIG_DIR), { recursive: true });
    writeFileSync(projectFile, '{"value":1}');
    writeFileSync(localFile, '{"value":1}');
    const projectSources = service.getProjectSettingsSources(
      projectFile,
      localFile,
    );
    projectSources.project.read();
    projectSources.local.read();
    mutateSettingsFile(projectFile, (latest) => {
      latest['value'] = 2;
      return true;
    });
    mutateSettingsFile(localFile, (latest) => {
      latest['value'] = 3;
      return true;
    });
    expect(projectSources.project.read()).toContain('"value": 2');
    expect(projectSources.local.read()).toContain('"value": 3');
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

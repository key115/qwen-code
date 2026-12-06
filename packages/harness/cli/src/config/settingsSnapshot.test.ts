/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  normalizeLegacyThemeNames,
  migrateDeprecatedSettings,
} from './settings.js';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsService } from '@qwen-code/resource';
import { LoadedSettings, SettingScope, mergeSettings } from './settings.js';
import { getSettingsSchema } from './settingsSchema.js';
import { getSettingsZodSchema } from './settings-validation.js';

// 【補足】このファイルの役割: CLI の設定（settings.json）を読み込んだ結果のスナップショット
// （LoadedSettings）が、@qwen-code/resource パッケージの SettingsService と正しく連携するかを
// 実ファイルを使って検証する統合寄りのテスト。
// - user / project / local / flag の 4 層の設定がどう合成（merge）されるか
// - JSONC（コメント付き JSON）や環境変数展開前の原文が書き戻し時に保たれるか
// - 信頼されていないプロジェクト（folder trust）の設定が除外されるか
// - 外部編集の監視（watch）とリロード
// を確認する。対象コードは ./settings.ts（CLI 側の再エクスポートと補助関数）と
// @qwen-code/resource の SettingsService / LoadedSettings。

// 【補足】各テストで使う一時ディレクトリとファイルパス。beforeEach で毎回作り直し、
// afterEach で削除するので、テスト同士が設定ファイルを共有しない（Java の JUnit の @TempDir に相当）。
let root: string;
let userDir: string;
let projectPath: string;
let userPath: string;
let projectFile: string;
let service: SettingsService;
// 【補足】ディレクトリ名に「中文 空格」（中国語と空白）を含めるのは、非 ASCII 文字や空白を含む
// パスでも読み書き・監視が壊れないことを同時に確かめるため。
// SettingsService には本番 CLI と同等のオプションを渡す:
// - normalizeDisplaySettings: 旧テーマ名（例: "VS"）を新名称へ正規化する
// - onResolved: 解決後に非推奨設定を新しいキーへ移行する
// - homeDir / environment: 実ユーザーの ~ や環境変数に依存しないよう差し替える
//   （AGENT_MODEL は "${AGENT_MODEL}" 展開の検証に使う）
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agents-settings-中文 空格-'));
  userDir = join(root, 'user');
  projectPath = join(root, 'project');
  mkdirSync(userDir);
  mkdirSync(join(projectPath, '.qwen'), { recursive: true });
  userPath = join(userDir, 'settings.json');
  projectFile = join(projectPath, '.qwen/settings.json');
  service = new SettingsService(
    { schema: getSettingsSchema(), validation: getSettingsZodSchema() },
    {
      headless: false,
      hideUntrustedProject: true,
      recomputeTrust: false,
      mergeSettings,
      normalizeDisplaySettings: normalizeLegacyThemeNames,
      onResolved: (settings) => {
        migrateDeprecatedSettings(settings);
      },
      homeDir: root,
      environment: { AGENT_MODEL: 'test-model' },
    },
  );
});
afterEach(async () => {
  await service.dispose();
  rmSync(root, { recursive: true, force: true });
});
// 【補足】テスト用ヘルパー。SettingsService を初期化してから projectPath を固定して resolve する。
// options の型 `Omit<Parameters<...>[0], 'projectPath'>` は「resolve の第 1 引数の型から
// projectPath を除いたもの」という意味（TypeScript のユーティリティ型。Java にはない型演算）。
function load(
  options: Omit<Parameters<SettingsService['resolve']>[0], 'projectPath'> = {},
) {
  service.initialize({ userConfigDir: userDir });
  return service.resolve({ projectPath, ...options });
}

// 【補足】BOM（﻿）・行コメント・未展開の ${AGENT_MODEL} を含む設定を読み込み、
// 1) rawJson に原文がそのまま残る、2) originalSettings は展開前、merged は展開後の値、
// 3) 旧テーマ名 "VS" は merged で "Default Light" に正規化される、
// 4) 別キーを setValue で書き戻してもコメントや ${...} が失われない、ことを確認する。
// これが壊れるとユーザーが手書きした設定ファイルを CLI が勝手に書き換えてしまう。
it('retains unexpanded originals and JSONC while preserving unrelated fields on write', () => {
  const raw =
    '\uFEFF{ // keep comment\n"model":{"name":"${AGENT_MODEL}"},"ui":{"theme":"VS"}}';
  writeFileSync(userPath, raw);
  const settings = load();
  expect(settings.user.rawJson).toBe(raw);
  expect(settings.user.originalSettings.model?.name).toBe('${AGENT_MODEL}');
  expect(settings.merged.model.name).toBe('test-model');
  expect(settings.merged.ui.theme).toBe('Default Light');
  expect(
    settings.setValue(SettingScope.User, 'ui.showLineNumbers', false),
  ).toBe(true);
  expect(readFileSync(userPath, 'utf8')).toContain('${AGENT_MODEL}');
  expect(readFileSync(userPath, 'utf8')).toContain('keep comment');
});

// 【補足】sources: ['user'] で user 層だけを有効にした場合、project / local は読み取り専用になる。
// setValue 自体は true を返すが実ファイルは書き換わらず、reload 後も project の値は合成されない
// ことを確認する（無効化した層への書き込みがディスクに漏れないことの保証）。
it('keeps disabled sources read-only and excludes them on refresh', () => {
  writeFileSync(userPath, JSON.stringify({ model: { name: 'user-model' } }));
  writeFileSync(
    projectFile,
    JSON.stringify({ model: { name: 'project-model' } }),
  );
  const settings = load({ sources: ['user'] });
  expect(settings.project.readOnly).toBe(true);
  expect(settings.local.readOnly).toBe(true);
  expect(settings.setValue(SettingScope.Project, 'model.name', 'changed')).toBe(
    true,
  );
  expect(JSON.parse(readFileSync(projectFile, 'utf8')).model.name).toBe(
    'project-model',
  );
  settings.reload();
  expect(settings.merged.model.name).toBe('user-model');
});

// 【補足】folderTrust が有効でプロジェクトが未信頼の場合の互換挙動を検証する。
// - forScope(Project) は空、forScope(Local) は従来どおり読める（レガシー互換）
// - ただし merged（実際に使われる値）には project / local が入らず user の値になる
// - setTrusted(true) で信頼すると project / local が合成され、優先度の高い local が勝つ
// 未信頼リポジトリの設定で任意の挙動を注入されるのを防ぐセキュリティ上の確認でもある。
it('preserves legacy untrusted scoped reads while excluding project and local from merged', () => {
  writeFileSync(
    userPath,
    JSON.stringify({
      security: { folderTrust: { enabled: true } },
      model: { name: 'user-model' },
    }),
  );
  writeFileSync(
    projectFile,
    JSON.stringify({ model: { name: 'project-model' } }),
  );
  writeFileSync(
    join(projectPath, '.qwen/settings.local.json'),
    JSON.stringify({ model: { name: 'local-model' } }),
  );
  const settings = load();
  expect(settings.isTrusted).toBe(false);
  expect(settings.forScope(SettingScope.Project).settings).toEqual({});
  expect(settings.forScope(SettingScope.Local).settings.model?.name).toBe(
    'local-model',
  );
  expect(settings.merged.model.name).toBe('user-model');
  settings.setTrusted(true);
  expect(settings.forScope(SettingScope.Project).settings.model?.name).toBe(
    'project-model',
  );
  expect(settings.merged.model.name).toBe('local-model');
});

// 【補足】flag 層（コマンドライン引数由来の設定）はディスク上に無いため、reload でディスクを
// 読み直しても消えてはいけない。user ファイルの更新は反映されつつ、merged では flag が勝つことを確認。
it('refreshes disk settings without discarding the flag layer', () => {
  writeFileSync(userPath, JSON.stringify({ model: { name: 'first' } }));
  const settings = load({ flagSettings: { model: { name: 'flag-model' } } });
  writeFileSync(userPath, JSON.stringify({ model: { name: 'second' } }));
  settings.reload();
  expect(settings.user.settings.model?.name).toBe('second');
  expect(settings.flag.originalSettings.model?.name).toBe('flag-model');
  expect(settings.merged.model.name).toBe('flag-model');
});

// 【補足】壊れた JSON（'{broken'）の user 設定は「読み込み拒否」状態として記録され、
// setValue が false を返してファイルを上書きしないことを確認する。
// 上書きを許すとユーザーの（壊れているが手書きの）内容が失われるため。
it('retains rejected user load state and does not replace an invalid file', () => {
  writeFileSync(userPath, '{broken');
  service.initialize({ userConfigDir: userDir });
  const snapshot = service.resolve({ projectPath });
  expect(snapshot.isUserSettingsLoadRejected()).toBe(true);
  const settings = snapshot;
  expect(settings.errors).toHaveLength(1);
  expect(settings.setValue(SettingScope.User, 'model.name', 'changed')).toBe(
    false,
  );
  expect(readFileSync(userPath, 'utf8')).toBe('{broken');
});

// 【補足】スナップショットを SettingsService の監視に紐付け（attachSettingsService）、
// 外部からファイルを書き換えると merged が更新され onChange('userSettings') が呼ばれることを確認する。
// ファイル監視は非同期なので vi.waitFor で最大 8 秒ポーリングして待つ。
// finally で stop を呼び、監視ハンドルを残さない（残すとテストプロセスが終わらない）。
it('attaches the adopted snapshot to SettingsService watching and reloads external edits', async () => {
  writeFileSync(
    userPath,
    JSON.stringify({ context: { fileName: 'before.md' } }),
  );
  const settings = load({ sources: ['user'] });
  let stop: (() => void) | undefined;
  try {
    settings.attachSettingsService(service);
    const onChange = vi.fn();
    stop = await settings.watchChanges({
      acceptChange: async () => true,
      onChange,
    });
    writeFileSync(
      userPath,
      JSON.stringify({ context: { fileName: 'after.md' } }),
    );
    await vi.waitFor(
      () => {
        expect(settings.merged.context.fileName).toBe('after.md');
        expect(onChange).toHaveBeenCalledWith('userSettings');
      },
      { timeout: 8000 },
    );
  } finally {
    stop?.();
  }
});

// 【補足】性能と独立性の確認。
// - 2 回目の resolve では SettingsService が計算済みの merged を流用し、computeMergedSettings
//   （private メソッドなので unknown 経由で型を偽ってスパイ）が呼ばれない
// - ただし merged は別オブジェクト（toEqual だが not.toBe）で、片方を setValue しても
//   もう片方のスナップショットに影響しない
it('adopts Service merged values without a full merge and keeps snapshots isolated', () => {
  service.initialize({ userConfigDir: userDir });
  const snapshot = service.resolve({ projectPath });
  const compute = vi.spyOn(
    LoadedSettings.prototype as unknown as {
      computeMergedSettings: () => unknown;
    },
    'computeMergedSettings',
  );
  try {
    const settings = service.resolve({ projectPath });
    expect(compute).not.toHaveBeenCalled();
    expect(settings.merged).toEqual(snapshot.merged);
    expect(settings.merged).not.toBe(snapshot.merged);
    settings.setValue(SettingScope.User, 'model.name', 'updated');
    expect(compute).toHaveBeenCalled();
    expect(snapshot.merged['model']).not.toEqual(settings.merged.model);
  } finally {
    compute.mockRestore();
  }
});

// 【補足】it.each で local / flag の 2 パターンを実行するパラメータ化テスト（JUnit の
// @ParameterizedTest 相当）。`as const` で配列要素をリテラル型 'local' | 'flag' に固定している。
// user 層の旧テーマ名は正規化されるが、優先度の高い層（local / flag）が勝つ場合は
// その値（VS2015）を正規化せずそのまま採用することを確認する。
it.each(['local', 'flag'] as const)(
  'does not normalize a winning %s theme',
  (source) => {
    writeFileSync(
      userPath,
      JSON.stringify({
        ui: { theme: 'VS' },
        permissions: { trustDirectories: [projectPath] },
      }),
    );
    if (source === 'local')
      writeFileSync(
        join(projectPath, '.qwen/settings.local.json'),
        JSON.stringify({ ui: { theme: 'VS2015' } }),
      );
    const settings = load(
      source === 'flag' ? { flagSettings: { ui: { theme: 'VS2015' } } } : {},
    );
    expect(settings.user.settings.ui?.theme).toBe('Default Light');
    expect(settings.merged.ui.theme).toBe('VS2015');
  },
);

// 【補足】hooks の合成ルールを検証する。
// - 既知のイベント（PreToolUse など）は user → project の順に配列が連結される
// - 未知のカスタムイベント（CustomEvent）は従来どおり上位層（project）で置き換え
// 最後に、Service 経由の merged が mergeSettings 関数を直接呼んだ結果と一致することも確認する。
it('keeps legacy custom hook replacement while named hook events concatenate', () => {
  const hook = (command: string) => [{ hooks: [{ type: 'command', command }] }];
  writeFileSync(
    userPath,
    JSON.stringify({
      permissions: { trustDirectories: [projectPath] },
      hooks: { CustomEvent: hook('user'), PreToolUse: hook('user') },
    }),
  );
  writeFileSync(
    projectFile,
    JSON.stringify({
      hooks: { CustomEvent: hook('project'), PreToolUse: hook('project') },
    }),
  );
  const settings = load();
  expect(
    (settings.merged.hooks as Record<string, unknown>)['CustomEvent'],
  ).toEqual(hook('project'));
  expect(settings.merged.hooks.PreToolUse).toEqual([
    ...hook('user'),
    ...hook('project'),
  ]);
  expect(settings.merged).toEqual(
    mergeSettings(
      settings.user.settings,
      settings.project.settings,
      settings.isTrusted,
      settings.local.settings,
      settings.flag.settings,
    ),
  );
});

// 【補足】CLI の ./settings.js が export する LoadedSettings が、@qwen-code/resource のクラスを
// そのまま再エクスポートしたもの（互換用サブクラスではない）であることを確認する。
// サブクラスが挟まると instanceof やプロトタイプ比較が食い違うため。
it('re-exports the Resource class without a compatibility subclass', async () => {
  const resource = await import('@qwen-code/resource');
  expect(LoadedSettings).toBe(resource.LoadedSettings);
  expect(Object.getPrototypeOf(load())).toBe(resource.LoadedSettings.prototype);
});

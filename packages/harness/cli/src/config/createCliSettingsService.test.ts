/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: createCliSettingsService()（createCliSettingsService.ts）のテスト。
// この関数は @qwen-code/resource の SettingsService に CLI 固有の既定値・検証スキーマ・フック
// （信頼判定、マージ、.env 読み込み、致命的エラー生成など）を設定して返す。
// environmentPolicy には 2 種類あり、違いを検証するのが主目的:
//   - 'command'（既定）: 単発コマンド用。.env は読まず、信頼状態は毎回再計算する
//   - 'session': 対話セッション用。.env を process.env に注入し、--settings の壊れた JSON は致命的エラー
// 外部から注入した既存サービス（ホスト側が用意したもの）を再構成する場合の互換性も確認する。
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage, FatalConfigError, runLogger, CONFIG_DIR, ENV_GIT_BASH_PATH, ENV_SHELL_PREFIX } from '@qwen-code/core';
import { LoadedSettings, SettingsService } from '@qwen-code/resource';
import { createCliSettingsService } from './createCliSettingsService.js';
import { restoreLoadedEnvironment } from './settings.js';

// 【補足】core の実装は本物を使い、ヘッドレス判定だけ false（対話モード扱い）に固定する。
// ヘッドレス（非対話）だとフォルダーを信頼済みとみなす挙動があるため、それを避ける目的。
vi.mock('@qwen-code/core', async (original) => ({
  ...(await original<typeof import('@qwen-code/core')>()),
  isHeadlessMode: () => false,
}));
let root: string;
let project: string;
// 【補足】一時ディレクトリに user 設定ディレクトリと project/.qwen/settings.json（model.name = 'project'）を用意する。
// Storage.getGlobalConfigDir をスパイして、実際のホームディレクトリ（~/.qwen）に触れないようにする。
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'settings-factory-中文 空格-'));
  project = join(root, 'project');
  mkdirSync(join(root, 'user'));
  mkdirSync(join(project, CONFIG_DIR), { recursive: true });
  vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(join(root, 'user'));
  writeFileSync(
    join(project, CONFIG_DIR, 'settings.json'),
    JSON.stringify({ model: { name: 'project' } }),
  );
});
// 【補足】restoreLoadedEnvironment() で .env から注入した環境変数を取り除き、テスト間の汚染を防ぐ。
afterEach(() => {
  restoreLoadedEnvironment();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

// 【補足】command / session どちらの方針でも、resolve() が LoadedSettings の新しいインスタンスを返すこと、
// flagSettings（--settings 相当）が最優先でマージされること、sources: []（読み込み元なし）では
// user スコープが読み取り専用になること、reload() 後もフラグの値が保たれることを確認する。
// `as const` は配列を読み取り専用のリテラル型にする TypeScript の指定（'command' | 'session' として扱われる）。
it('creates initialized standalone and session services returning the same concrete class', async () => {
  for (const environmentPolicy of ['command', 'session'] as const) {
    const service = createCliSettingsService({ environmentPolicy });
    try {
      const first = service.resolve({
        projectPath: project,
        flagSettings: { model: { name: 'first' } },
      });
      const second = service.resolve({
        projectPath: project,
        sources: [],
        flagSettings: { model: { name: 'second' } },
      });
      expect(first).toBeInstanceOf(LoadedSettings);
      expect(second).toBeInstanceOf(LoadedSettings);
      expect(first).not.toBe(second);
      expect(first.merged.model.name).toBe('first');
      expect(second.merged.model.name).toBe('second');
      expect(second.user.readOnly).toBe(true);
      first.reload();
      expect(first.merged.model.name).toBe('first');
    } finally {
      await service.dispose();
    }
  }
});

// 【補足】未信頼プロジェクトの .qwen/.env の扱いが方針で異なることを確認する:
//   - command: .env を読まない（process.env に値が入らない）
//   - session: 未信頼でも .env を読み込む（旧来のセッション挙動との互換性）
// テスト後は環境変数を元の値に戻す（他テストへの影響防止）。
it('preserves the different command and session policies for an untrusted project env', async () => {
  const key = 'CLI_SETTINGS_FACTORY_TEST';
  const previous = process.env[key];
  delete process.env[key];
  writeFileSync(join(project, CONFIG_DIR, '.env'), `${key}=project-value\n`);
  try {
    const command = createCliSettingsService();
    expect(command.resolve({ projectPath: project }).isTrusted).toBe(false);
    expect(process.env[key]).toBeUndefined();
    await command.dispose();
    const session = createCliSettingsService({ environmentPolicy: 'session' });
    expect(session.resolve({ projectPath: project }).isTrusted).toBe(false);
    expect(process.env[key]).toBe('project-value');
    await session.dispose();
  } finally {
    restoreLoadedEnvironment();
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

// 【補足】通常の設定ファイルが壊れていても errors に 1 件記録されるだけで続行するが、
// ユーザーが明示的に指定した --settings ファイル（flagSettings にパスを渡す）が壊れていると
// FatalConfigError で起動を止める。明示した指定の誤りは見逃さない、という方針。
it('keeps malformed explicit session flags fatal while ordinary files remain warnings', async () => {
  const flag = join(root, 'flag.json');
  writeFileSync(flag, '{broken');
  writeFileSync(join(project, CONFIG_DIR, 'settings.json'), '{broken');
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  try {
    expect(service.resolve({ projectPath: project }).errors).toHaveLength(1);
    expect(() =>
      service.resolve({ projectPath: project, flagSettings: flag }),
    ).toThrow(FatalConfigError);
  } finally {
    await service.dispose();
  }
});


// 【補足】ホスト側が用意した「素の」SettingsService（初期化済み/未初期化の両方）を渡したとき:
//   1. 同じインスタンスを返し、事前に取得した user 設定ソース（独自パスのファイル）を差し替えないこと
//   2. 既定値（model / tools / general）が補われること
//   3. 旧テーマ名 'VS2015' が normalizeLegacyThemeNames により新しい名前へ正規化されること
//   4. 未信頼時は project 設定が隠れ、setTrusted(true) で表示され、reload() 後も信頼状態が保たれること
it.each([false, true])('configures a bare injected service with session rules and its exact host-bound user file (initialized=%s)', async (initialized) => {
  const file = join(root, 'user', 'host-settings.custom.json');
  writeFileSync(file, JSON.stringify({ ui: { theme: 'VS2015' } }));
  const service = new SettingsService();
  const source = service.getUserSettingsSource(file);
  if (initialized) service.initialize({ userConfigDir: join(root, 'user'), userSettingsPath: file, projectConfigDirName: CONFIG_DIR });
  try {
    expect(createCliSettingsService({ service, environmentPolicy: 'session' })).toBe(service);
    expect(service.peekUserSettingsSource()).toBe(source);
    const settings = service.resolve({ projectPath: project });
    expect(settings.user.path).toBe(file);
    expect(settings.user.settings.ui?.theme).not.toBe('VS2015');
    expect(settings.merged.model).toBeDefined();
    expect(settings.merged.tools).toBeDefined();
    expect(() => settings.merged.tools.exclude).not.toThrow();
    expect(settings.merged.general).toBeDefined();
    expect(settings.isTrusted).toBe(false);
    expect(settings.project.settings).toEqual({});
    settings.setTrusted(true);
    expect(settings.merged.model.name).toBe('project');
    settings.reload();
    expect(settings.isTrusted).toBe(true);
  } finally {
    await service.dispose();
  }
});

// 【補足】ホストが初期化済み（projectConfigDirName: '.host'、headless: true）のサービスなら、
// CLI 側の設定で上書きしない（プロジェクト設定パスは .host のまま、ヘッドレスなので信頼済み）。
it('does not replace an initialized host service configuration', async () => {
  const service = new SettingsService(undefined, { headless: true });
  service.initialize({ userConfigDir: join(root, 'user'), projectConfigDirName: '.host' });
  try {
    expect(createCliSettingsService({ service, environmentPolicy: 'session' })).toBe(service);
    const settings = service.resolve({ projectPath: project });
    expect(settings.project.path).toBe(join(project, '.host', 'settings.json'));
    expect(settings.isTrusted).toBe(true);
  } finally {
    await service.dispose();
  }
});


// 【補足】command 方針で作ったサービスを session 方針で再構成しようとすると例外になること。
// 例外は設定変更の前に投げられるため、サービスは command の挙動（project 設定は見える、
// 信頼状態は毎回再計算されるので setTrusted(true) しても false のまま）を保つ。
// 同じ方針での再構成は許される。
it('rejects command-to-session reuse before changing command behavior', async () => {
  const service = createCliSettingsService();
  try {
    expect(() => createCliSettingsService({ service, environmentPolicy: 'session' })).toThrow('CLI policy is incompatible');
    expect(createCliSettingsService({ service })).toBe(service);
    const settings = service.resolve({ projectPath: project });
    expect(settings.isTrusted).toBe(false);
    expect(settings.project.settings.model?.name).toBe('project');
    settings.setTrusted(true);
    expect(settings.isTrusted).toBe(false);
  } finally { await service.dispose(); }
});

// 【補足】session 方針の再構成は何度行っても良く、setTrusted(true) で明示的に信頼した状態は reload() 後も維持される。
it('allows repeated session setup and preserves explicit trust adoption', async () => {
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  try {
    expect(createCliSettingsService({ service, environmentPolicy: 'session' })).toBe(service);
    const settings = service.resolve({ projectPath: project });
    settings.setTrusted(true);
    settings.reload();
    expect(settings.isTrusted).toBe(true);
    expect(settings.merged.model.name).toBe('project');
  } finally { await service.dispose(); }
});

// 【補足】ディスク上の設定に、修復の上限を超える数の不正値（additionalDirectories に数値 25 個）が
// 外部から書き込まれた状況でも、setValue で変更した model.name は保存・反映されること。
// 無関係な不正フィールドはそのまま残し（勝手に消さない）、警告ログ（runLogger.warn）を出す。
it('keeps a committed touched value when unrelated invalid fields exceed recovery limits', async () => {
  const file = join(root, 'user', 'settings.json');
  writeFileSync(file, JSON.stringify({ model: { name: 'before' } }));
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  const warning = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  try {
    const settings = service.resolve({ projectPath: project, sources: ['user'] });
    writeFileSync(file, JSON.stringify({
      model: { name: 'before' }, permissions: { additionalDirectories: Array(25).fill(123) },
    }));
    expect(settings.setValue('user', 'model.name', 'after')).toBe(true);
    expect(settings.user.settings.model?.name).toBe('after');
    expect(settings.merged.model.name).toBe('after');
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    expect(disk.model.name).toBe('after');
    expect(disk.permissions.additionalDirectories).toHaveLength(25);
    expect(warning).toHaveBeenCalled();
  } finally { await service.dispose(); }
});


// 【補足】ホストが headless: false を明示したサービスでは、プロセス側の判定で信頼を強制しない（未信頼のまま）。
it('honors an explicit non-headless host without forcing trust from the process', async () => {
  const service = new SettingsService(undefined, { headless: false });
  try {
    createCliSettingsService({ service, environmentPolicy: 'session' });
    expect(service.resolve({ projectPath: project }).isTrusted).toBe(false);
  } finally { await service.dispose(); }
});

// 【補足】resolve() に headless: true を渡したときだけ信頼済みとなり .env（ENV_GIT_BASH_PATH）が読み込まれる。
// その後に通常の resolve() をしても対話モードの信頼状態（未信頼）は変わらないこと。
it('uses session trust for project environment files without changing interactive trust', async () => {
  const key = ENV_GIT_BASH_PATH;
  const original = process.env[key];
  delete process.env[key];
  writeFileSync(join(project, CONFIG_DIR, '.env'), `${key}=/project/bash\n`);
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  try {
    expect(service.resolve({ projectPath: project }).isTrusted).toBe(false);
    expect(process.env[key]).toBeUndefined();
    const headless = service.resolve({ projectPath: project, headless: true });
    expect(headless.isTrusted).toBe(true);
    expect(process.env[key]).toBe('/project/bash');
    expect(service.resolve({ projectPath: project }).isTrusted).toBe(false);
  } finally {
    await service.dispose();
    restoreLoadedEnvironment();
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

// 【補足】--settings で folderTrust.enabled: false（フォルダー信頼機能を無効化）を指定した場合、
// isTrusted は false と報告されるが、信頼機能そのものがオフなので .env は通常どおり読み込まれること
// （旧 CLI と同じ挙動の維持）。headless が未指定/false の両方で確認する。
it.each([undefined, false])(
  'preserves ordinary CLI env trust from merged flag settings (headless=%s)',
  async (headless) => {
    const key = ENV_SHELL_PREFIX;
    const original = process.env[key];
    delete process.env[key];
    writeFileSync(join(project, CONFIG_DIR, '.env'), `${key}=flag-trust-probe\n`);
    const service = createCliSettingsService({ environmentPolicy: 'session' });
    try {
      const settings = service.resolve({
        projectPath: project,
        headless,
        flagSettings: { security: { folderTrust: { enabled: false } } },
      });
      expect(settings.isTrusted).toBe(false);
      expect(settings.merged.security.folderTrust.enabled).toBe(false);
      expect(process.env[key]).toBe('flag-trust-probe');
    } finally {
      await service.dispose();
      restoreLoadedEnvironment();
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  },
);

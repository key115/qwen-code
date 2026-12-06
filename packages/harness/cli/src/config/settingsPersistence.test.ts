/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ファイルの安全な書き込み処理のテスト。
// - 前半（settingsPersistence）: ./settingsPersistence.ts の mutateSettingsFile()（実体は
//   packages/harness/resource/src/settings/settingsPersistence.ts）を直接検証する。この関数は
//   「ファイルロック取得 → 最新内容を読み直す → 変更関数（mutation）を適用 → 一時ファイルに書いて rename で置換」
//   という読み込み・変更・保存のトランザクションを行う。コメント保持、変更なしなら書かない、失敗時に元ファイルを壊さない、
//   シンボリックリンク、再入防止、ロック競合などを確認する。
// - 後半（LoadedSettings transactional updates）: メモリ上の設定（LoadedSettings）を通した更新が、
//   読み込み後に他プロセスがファイルへ追加した内容（例: MCP サーバー）を古いスナップショットで上書き・削除しないことを確認する。
// 複数の CLI プロセスや外部エディタが同じ settings.json を触っても設定が失われないことが、このテスト群の目的。
import { createLoadedSettings } from './settings.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { lockSync } from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'comment-json';
import {
  deleteCommentJsonProperty,
  setCommentJsonProperty,
  toPlainJsonValue,
} from '../utils/commentJson.js';

// 【補足】vi.mock() のファクトリはファイル先頭に巻き上げられて import より先に実行されるため、そこから参照する
// モック関数も vi.hoisted() で先に作っておく必要がある。fs の書き込み系関数を差し替え可能にしておき、
// 既定では本物の fs をそのまま呼ぶ（resetFsMocks 参照）。失敗注入をしたいテストで個別に挙動を変えられるようにする意図。
// warn は runLogger.warn（診断ログ）を捕まえて、ロック解除失敗の警告が出たかを検証するためのもの。
const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  actualFs: undefined as typeof import('node:fs') | undefined,
  writeFileSync: vi.fn(),
  fsyncSync: vi.fn(),
  closeSync: vi.fn(),
  renameSync: vi.fn(),
  lstatSync: vi.fn(),
}));

// 【補足】node:fs を「本物 + 一部をモック関数に差し替え」たものにする。本物は mocks.actualFs に保存して、
// resetFsMocks() で本物への委譲を設定する。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  mocks.actualFs = actual;
  return {
    ...actual,
    writeFileSync: mocks.writeFileSync,
    fsyncSync: mocks.fsyncSync,
    closeSync: mocks.closeSync,
    renameSync: mocks.renameSync,
    lstatSync: mocks.lstatSync,
  };
});

// 【補足】core の runLogger.warn だけを差し替え、診断ログの出力内容を検証できるようにする。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    runLogger: { ...actual.runLogger, warn: mocks.warn },
  };
});

// 【補足】ここから下の import は vi.mock の後に書かれているが、ESM の import は巻き上げられるので
// 実行順に意味はない（vi.mock 自体が先頭へ巻き上げられるため、いずれにせよモックが適用される）。
import { mutateSettingsFile } from './settingsPersistence.js';
import { createPluginSettingsAccessor } from '@qwen-code/core/plugin-management';
import { disableSkill } from '../utils/skillSettings.js';
import { removeHook } from '../utils/hookSettings.js';
import { ConfigSource, type HookRegistryEntry } from '@qwen-code/core';
import type {
  LoadedSettings} from './settings.js';
import {
  SettingScope,
  type Settings,
  type SettingsFile,
} from './settings.js';

// 【補足】各モック関数をリセットし、引数をそのまま本物の fs 関数に渡す実装を設定する。
// Reflect.apply(fn, thisArg, args) は fn.apply(thisArg, args) と同じ意味（this を actual に固定して呼ぶ）。
function resetFsMocks(): void {
  const actual = mocks.actualFs!;
  mocks.writeFileSync.mockReset().mockImplementation((...args) =>
    Reflect.apply(actual.writeFileSync, actual, args),
  );
  mocks.fsyncSync.mockReset().mockImplementation((...args) =>
    Reflect.apply(actual.fsyncSync, actual, args),
  );
  mocks.closeSync.mockReset().mockImplementation((...args) =>
    Reflect.apply(actual.closeSync, actual, args),
  );
  mocks.renameSync.mockReset().mockImplementation((...args) =>
    Reflect.apply(actual.renameSync, actual, args),
  );
  mocks.lstatSync.mockReset().mockImplementation((...args) =>
    Reflect.apply(actual.lstatSync, actual, args),
  );
}

// 【補足】ユーザー設定だけを持つ LoadedSettings をテスト用に組み立てる。workspace / local は空の読み取り専用ファイル。
// structuredClone で深いコピーを渡すのは、settings と originalSettings が同じオブジェクトを共有して
// 片方の変更がもう片方に波及するのを防ぐため。
function makeLoadedSettings(
  userPath: string,
  userSettings: Settings,
): LoadedSettings {
  const emptyFile = (): SettingsFile => ({
    path: '',
    settings: {},
    originalSettings: {},
    readOnly: true,
  });
  return createLoadedSettings(
    {
      path: userPath,
      settings: structuredClone(userSettings),
      originalSettings: structuredClone(userSettings),
      rawJson: `${JSON.stringify(userSettings, null, 2)}\n`,
    },
    emptyFile(),
    emptyFile(),
    true,
  );
}

describe('settingsPersistence', () => {
  let tempDir: string;
  let settingsPath: string;
  // 【補足】外部ロック競合テストで取得したロックの解放関数。テストが失敗しても afterEach で必ず解放する。
  let releaseExternalLock: (() => void) | undefined;

  beforeEach(() => {
    resetFsMocks();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-settings-write-'));
    settingsPath = path.join(tempDir, 'settings.json');
    mocks.warn.mockReset();
  });

  afterEach(() => {
    releaseExternalLock?.();
    releaseExternalLock = undefined;
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】ui.theme だけを変更し、既存の // コメント・既存の mcpServers・スキーマにない unknown フィールドが
  // 保持されることを確認する。comment-json を使ってコメント付き JSON（JSONC）をそのまま往復させている。
  it('mutates only the requested path and preserves comments and unknown fields', () => {
    fs.writeFileSync(
      settingsPath,
      `{
  // Keep this comment
  "mcpServers": { "existing": { "command": "old" } },
  "unknown": { "keep": true }
}\n`,
    );

    const result = mutateSettingsFile(settingsPath, (latest) =>
      setCommentJsonProperty(latest, ['ui', 'theme'], 'dark'),
    );

    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed = toPlainJsonValue<Record<string, unknown>>(parse(raw));
    expect(result.changed).toBe(true);
    expect(raw).toContain('// Keep this comment');
    expect(parsed).toMatchObject({
      mcpServers: { existing: { command: 'old' } },
      unknown: { keep: true },
      ui: { theme: 'dark' },
    });
  });

  // 【補足】削除は deleteCommentJsonProperty で明示的に行ったものだけが反映される。
  // 「変更関数が触れなかったキー（mcpServers）」は省略扱いで削除されない、という区別の確認。
  it('supports explicit deletion without treating omission as deletion', () => {
    fs.writeFileSync(
      settingsPath,
      '{ "remove": true, "mcpServers": { "keep": { "command": "x" } } }\n',
    );

    mutateSettingsFile(settingsPath, (latest) =>
      deleteCommentJsonProperty(latest, 'remove'),
    );

    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))).toEqual({
      mcpServers: { keep: { command: 'x' } },
    });
  });

  // 【補足】変更関数が false（変更なし）を返したらファイルを書き直さない。不要な書き込みは
  // ファイル監視（watcher）の誤発火や更新時刻の変化を招くため。
  it('does not rewrite a no-op mutation', () => {
    const original = '{ "value": 1 }\n';
    fs.writeFileSync(settingsPath, original);

    const result = mutateSettingsFile(settingsPath, () => false);

    expect(result).toMatchObject({ changed: false, rawJson: original });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
  });

  // 【補足】失敗時の安全性を確認する:
  //   1. 既存ファイルが不正 JSON なら例外を投げ、ファイルはそのまま。
  //   2. 例外メッセージにファイル内容（API キーなどの秘密値 'private-value'）を含めない。
  //   3. 変更関数が例外を投げてもファイルはそのままで、一時ファイル（*.tmp.*）も残らない。
  it('leaves the original file intact when parsing or mutation fails', () => {
    const invalid = '{ "apiKey": "private-value", invalid';
    fs.writeFileSync(settingsPath, invalid);
    expect(() => mutateSettingsFile(settingsPath, () => true)).toThrow(
      'Settings file contains invalid JSON.',
    );
    try {
      mutateSettingsFile(settingsPath, () => true);
    } catch (error) {
      expect(String(error)).not.toContain('private-value');
    }
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(invalid);

    const valid = '{ "value": 1 }\n';
    fs.writeFileSync(settingsPath, valid);
    expect(() =>
      mutateSettingsFile(settingsPath, () => {
        throw new Error('mutation failed');
      }),
    ).toThrow('mutation failed');
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(valid);
    expect(fs.readdirSync(tempDir).filter((name) => name.includes('.tmp.'))).toEqual(
      [],
    );
  });

  // 【補足】一時ファイル + rename で置き換えても、既存ファイルのパーミッション（0o640）が維持されること、
  // 新規作成時は newFileMode（0o600 = 所有者のみ読み書き）が適用されることを確認する。
  // API キーを含みうるユーザー設定を他ユーザーに読まれないようにするため。
  it('preserves an existing mode and applies a private mode to a new user file', () => {
    fs.writeFileSync(settingsPath, '{}\n', { mode: 0o640 });
    mutateSettingsFile(settingsPath, (latest) =>
      setCommentJsonProperty(latest, 'value', 1),
    );
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o640);

    const privatePath = path.join(tempDir, 'private.json');
    mutateSettingsFile(
      privatePath,
      (latest) => setCommentJsonProperty(latest, 'value', 1),
      { newFileMode: 0o600 },
    );
    expect(fs.statSync(privatePath).mode & 0o777).toBe(0o600);
  });

  // 【補足】settings.json が相対パスのシンボリックリンク（symlink）の場合、リンク自体を通常ファイルで置き換えず、
  // リンク先の実ファイルを更新することを確認する（dotfiles 管理などでリンクを使う利用者への配慮）。
  it('updates a relative symlink target without replacing the symlink', () => {
    const targetDir = path.join(tempDir, 'target');
    fs.mkdirSync(targetDir);
    const targetPath = path.join(targetDir, 'actual.json');
    fs.writeFileSync(targetPath, '{ "existing": true }\n');
    fs.symlinkSync(path.join('target', 'actual.json'), settingsPath);

    mutateSettingsFile(settingsPath, (latest) =>
      setCommentJsonProperty(latest, 'added', true),
    );

    expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(targetPath, 'utf8'))).toEqual({
      existing: true,
      added: true,
    });
  });

  // 【補足】親ディレクトリがシンボリックリンク（Windows では junction）の場合も、リンク先ディレクトリ内の
  // ファイルへ正しく書き込めることを、ファイルが既にある場合とない場合の両方で確認する。
  it.each([false, true])(
    'writes through a directory symlink (existing file: %s)',
    (exists) => {
      const targetDir = path.join(tempDir, 'target');
      const linkedDir = path.join(tempDir, 'linked');
      fs.mkdirSync(targetDir);
      fs.symlinkSync(targetDir, linkedDir, 'junction');
      const targetPath = path.join(targetDir, 'settings.json');
      if (exists) fs.writeFileSync(targetPath, '{ "existing": true }\n');

      mutateSettingsFile(path.join(linkedDir, 'settings.json'), (latest) =>
        setCommentJsonProperty(latest, 'added', true),
      );

      expect(fs.lstatSync(linkedDir).isSymbolicLink()).toBe(true);
      expect(JSON.parse(fs.readFileSync(targetPath, 'utf8'))).toEqual({
        ...(exists ? { existing: true } : {}),
        added: true,
      });
    },
  );

  // 【補足】リンク先がまだ存在しない（dangling）シンボリックリンクでも、リンクを保ったままリンク先にファイルを作る。
  it('creates a dangling symlink target while preserving the link', () => {
    const targetDir = path.join(tempDir, 'target');
    fs.mkdirSync(targetDir);
    const targetPath = path.join(targetDir, 'actual.json');
    fs.symlinkSync(path.join('target', 'actual.json'), settingsPath);

    mutateSettingsFile(settingsPath, (latest) =>
      setCommentJsonProperty(latest, 'created', true),
    );

    expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(targetPath, 'utf8'))).toEqual({
      created: true,
    });
  });

  // 【補足】リンク先のディレクトリ自体が無い場合は例外にし、リンクを通常ファイルで上書きしたりしない。
  it('does not replace a dangling symlink when its target directory is missing', () => {
    const targetPath = path.join(tempDir, 'missing', 'actual.json');
    fs.symlinkSync(path.join('missing', 'actual.json'), settingsPath);

    expect(() =>
      mutateSettingsFile(settingsPath, (latest) =>
        setCommentJsonProperty(latest, 'created', true),
      ),
    ).toThrow();

    expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(targetPath)).toBe(false);
  });

  // 【補足】変更関数の中から同じファイルに対して mutateSettingsFile を再度呼ぶ（再入: reentrancy）と、
  // 同じロックを待ってデッドロックするため、即座に /Reentrant/ エラーにする。その後の通常の書き込みは成功し、
  // 再入検出用の状態が正しく後片付けされていることも確認する。
  it('rejects same-path reentrancy immediately and recovers for the next write', () => {
    fs.writeFileSync(settingsPath, '{}\n');
    expect(() =>
      mutateSettingsFile(settingsPath, () => {
        mutateSettingsFile(settingsPath, () => true);
        return true;
      }),
    ).toThrow(/Reentrant/);

    expect(
      mutateSettingsFile(settingsPath, (latest) =>
        setCommentJsonProperty(latest, 'recovered', true),
      ).changed,
    ).toBe(true);
  });

  // 【補足】別ファイルに対する入れ子の呼び出しは許可され、両方とも正しく書き込まれる。
  it('allows a nested mutation for a different settings file', () => {
    const otherPath = path.join(tempDir, 'other.json');
    fs.writeFileSync(settingsPath, '{}\n');
    fs.writeFileSync(otherPath, '{}\n');

    mutateSettingsFile(settingsPath, (latest) => {
      mutateSettingsFile(otherPath, (other) =>
        setCommentJsonProperty(other, 'other', true),
      );
      return setCommentJsonProperty(latest, 'first', true);
    });

    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))).toEqual({
      first: true,
    });
    expect(JSON.parse(fs.readFileSync(otherPath, 'utf8'))).toEqual({
      other: true,
    });
  });

  // 【補足】変更関数の中でロック用ディレクトリ（settings.json.lock）を消して同名の通常ファイルに置き換え、
  // ロック解除をわざと失敗させる。書き込み自体はコミット済みなので結果は成功扱いとし、
  // 解除失敗は警告ログ（'unlock (settings.json, ENOTDIR)'）として報告されるだけであることを確認する。
  it('treats unlock failures as post-commit diagnostics', () => {
    fs.writeFileSync(settingsPath, '{}\n');

    const result = mutateSettingsFile(settingsPath, (latest) => {
      fs.rmSync(`${settingsPath}.lock`, { recursive: true, force: true });
      fs.writeFileSync(`${settingsPath}.lock`, 'block release');
      return setCommentJsonProperty(latest, 'committed', true);
    });

    expect(result.changed).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))).toEqual({
      committed: true,
    });
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('unlock (settings.json, ENOTDIR)'),
    );
  });

  it(
    // 【補足】別プロセス相当のロックを proper-lockfile の lockSync で先に取っておき、mutateSettingsFile が
    // 約 3 秒待ってからタイムアウト例外を投げ、ファイルを変更しないことを確認する（テスト自体のタイムアウトは 6 秒）。
    'times out under external lock contention without changing the file',
    () => {
      const original = '{ "value": 1 }\n';
      fs.writeFileSync(settingsPath, original);
      releaseExternalLock = lockSync(settingsPath, {
        realpath: false,
        retries: 0,
        stale: 10_000,
        update: 5_000,
      });

      const startedAt = performance.now();
      expect(() => mutateSettingsFile(settingsPath, () => true)).toThrow();
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(2_900);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
    },
    6_000,
  );
});

describe('LoadedSettings transactional updates', () => {
  let tempDir: string;
  let settingsPath: string;

  beforeEach(() => {
    resetFsMocks();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-loaded-settings-'));
    settingsPath = path.join(tempDir, 'settings.json');
    mocks.warn.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】メモリ上のスナップショット（initial）が古く、ディスクには外部で追加された mcpServers・プラグイン・フックがある状態で、
  // プラグイン有効化の変更、スキル無効化（disableSkill）、フック削除（removeHook）を行う。
  // それぞれの変更が「最新のディスク内容を読み直してから差分だけ適用」されるため、
  // 外部追加分（external の MCP、keep@market、PostToolUse フック）が消えずに残ることを確認する。
  it('preserves external MCP and unrelated entries when plugin, skill and hook edits use a stale snapshot', () => {
    const hook = { type: 'command' as const, command: 'echo remove' };
    const initial: Settings = {
      enabledPlugins: { 'remove.v1@market': true },
      skills: { disabled: ['existing'] },
      hooks: { PreToolUse: [{ hooks: [hook] }] } as unknown as Settings['hooks'],
    };
    const loaded = makeLoadedSettings(settingsPath, initial);
    const latest = {
      ...initial,
      mcpServers: { external: { command: 'external' } },
      enabledPlugins: { ...initial.enabledPlugins, 'keep@market': true },
      hooks: {
        ...initial.hooks,
        PostToolUse: [{ hooks: [{ type: 'command', command: 'echo keep' }] }],
      },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(latest));

    expect(
      createPluginSettingsAccessor(loaded).patchScopedEnabledPlugins('user', {
        'remove.v1@market': undefined,
        'add.v2@market': true,
      }),
    ).toBe(true);
    expect(disableSkill(loaded, 'new', SettingScope.User).status).toBe('success');
    expect(
      removeHook(loaded, {
        source: ConfigSource.User,
        eventName: 'PreToolUse',
        config: hook,
      } as HookRegistryEntry).status,
    ).toBe('success');

    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(saved.mcpServers).toEqual(latest.mcpServers);
    expect(saved.enabledPlugins).toEqual({
      'keep@market': true,
      'add.v2@market': true,
    });
    expect(saved.skills.disabled).toEqual(['existing', 'new']);
    expect(saved.hooks).toEqual({ PostToolUse: latest.hooks.PostToolUse });
  });

  // 【補足】読み込み後に外部で MCP サーバーが 5 件追加された状態で ui.theme を変更しても、それらが削除されないこと。
  // さらに、ディスクの基準値（originalSettings）には外部追加分が取り込まれる一方、実行時の設定（settings）には
  // 反映されない（ホットロードしない）ことを確認する。
  it('does not delete MCP servers added after the settings snapshot was loaded', () => {
    const initial: Settings = { ui: { theme: 'default' } };
    fs.writeFileSync(settingsPath, `${JSON.stringify(initial, null, 2)}\n`);
    const loaded = makeLoadedSettings(settingsPath, initial);
    const externalServers = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [
        `server-${index}`,
        { command: `command-${index}` },
      ]),
    );
    fs.writeFileSync(
      settingsPath,
      `${JSON.stringify({ ...initial, mcpServers: externalServers }, null, 2)}\n`,
    );

    expect(
      loaded.setValue(SettingScope.User, 'ui.theme', 'ANSI Light'),
    ).toBe(true);

    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(persisted.mcpServers).toEqual(externalServers);
    expect(persisted.ui.theme).toBe('ANSI Light');
    expect(loaded.user.originalSettings.mcpServers).toEqual(externalServers);
    expect(loaded.user.settings.mcpServers).toBeUndefined();
  });

  // 【補足】同じ値を設定する（実質変更なし）場合でも、ディスク基準値（originalSettings / rawJson）は最新に更新するが、
  // 他のフィールドを実行時設定に取り込みはしないことを確認する。
  it('refreshes the disk baseline on a no-op without hot-loading other fields', () => {
    const initial: Settings = { ui: { theme: 'dark' } };
    fs.writeFileSync(settingsPath, `${JSON.stringify(initial)}\n`);
    const loaded = makeLoadedSettings(settingsPath, initial);
    fs.writeFileSync(
      settingsPath,
      `${JSON.stringify({
        ...initial,
        mcpServers: { external: { command: 'external' } },
      })}\n`,
    );

    expect(loaded.setValue(SettingScope.User, 'ui.theme', 'dark')).toBe(true);

    expect(loaded.user.originalSettings.mcpServers).toEqual({
      external: { command: 'external' },
    });
    expect(loaded.user.rawJson).toContain('external');
    expect(loaded.user.settings.mcpServers).toBeUndefined();
  });

  // 【補足】mutateScope() で複数の編集（set / update / delete）を一括で行うケース。
  // mutablePath を set 後に書き換えても影響しないこと（呼び出し時にパスがコピーされている）も確認している。
  // 触ったキーだけが実行時設定に反映され、外部追加の mcpServers は実行時には入らない。
  it('tracks batch edits automatically and refreshes touched no-op values only', () => {
    const initial: Settings = { ui: { theme: 'default' } };
    const loaded = makeLoadedSettings(settingsPath, initial);
    const latest = {
      ui: { theme: 'ANSI Light' },
      mcpServers: { external: { command: 'external' } },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(latest));
    const mutablePath = ['ui', 'theme'];

    expect(
      loaded.mutateScope(SettingScope.User, (editor) => {
        editor.set(mutablePath, 'ANSI Light');
        mutablePath[1] = 'unrelated';
        editor.update('general.preferredEditor', () => 'vim');
        editor.delete('ui.showLineNumbers');
      }),
    ).toBe(true);

    expect(loaded.user.settings.ui?.theme).toBe('ANSI Light');
    expect(loaded.user.settings.general?.preferredEditor).toBe('vim');
    expect(loaded.user.settings.mcpServers).toBeUndefined();
    expect(loaded.user.originalSettings.mcpServers).toEqual(latest.mcpServers);
  });

  // 【補足】最新のディスク内容が解析できない場合は書き込みを中止して false を返し、実行時の状態・基準値・ファイル内容の
  // いずれも変更しないことを確認する。
  it('keeps runtime state unchanged when the latest file cannot be parsed', () => {
    const initial: Settings = { ui: { theme: 'default' } };
    const loaded = makeLoadedSettings(settingsPath, initial);
    fs.writeFileSync(settingsPath, '{ invalid');

    expect(loaded.setValue(SettingScope.User, 'ui.theme', 'dark')).toBe(false);
    expect(loaded.user.settings.ui?.theme).toBe('default');
    expect(loaded.user.originalSettings).toEqual(initial);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{ invalid');
  });

  // 【補足】'model.preferences.model.v2/fast' のようにドット区切り文字列でパスを渡すと、モデル ID 中のドットで
  // 誤って分割されてしまう。配列でパスの各段（segment）を明示すれば、'model.v2/fast' を 1 つのキーとして扱えることを確認する。
  it('uses explicit segments for model IDs containing dots and slashes', () => {
    const initial: Settings = { model: { preferences: {} } };
    fs.writeFileSync(settingsPath, `${JSON.stringify(initial)}\n`);
    const loaded = makeLoadedSettings(settingsPath, initial);

    expect(
      loaded.updateValue(
        SettingScope.User,
        ['model', 'preferences', 'model.v2/fast'],
        () => ({ contextWindow: 64_000 }),
      ),
    ).toBe(true);

    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(persisted.model.preferences['model.v2/fast']).toEqual({
      contextWindow: 64_000,
    });
    expect(persisted.model.preferences.model).toBeUndefined();
  });
});

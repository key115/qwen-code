/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createCliSettingsService } from './createCliSettingsService.js';
import {
  loadSettings,
  loadSettingsWithService,
} from '../test-utils/resolveSettings.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/core';
import { SettingScope,
} from './settings.js';

// 【補足】このファイルの役割: プロジェクト設定ファイル（<workspace>/.qwen/settings.json）を
// 実際にディスク上で書き換え、SettingsService のファイル監視（watcher）経由で
// 設定スナップショット（LoadedSettings）が自動リロードされるかを検証する統合テスト。
// - createCliSettingsService（./createCliSettingsService.ts）で本番相当のサービスを作る
// - loadSettingsWithService / loadSettings（../test-utils/resolveSettings.ts）でスナップショットを得る
// - watchChanges({ acceptChange, onChange }) の acceptChange は「この変更を受け入れるか」の
//   承認フック（TUI では確認ダイアログに相当）、onChange は反映後の通知
// ファイル監視は非同期なので、各テストは vi.waitFor で最大 8 秒待つ。
// 各テストは finally で監視解除・service.dispose()・一時ディレクトリ削除を必ず行う
// （監視ハンドルが残るとテストプロセスが終了しない）。

// 【補足】1 つの SettingsService を共有する 2 つのスナップショットのうち、
// 1) 承認する側（settings）だけが外部編集 new.md を反映し、拒否する側（blocked）は old.md のまま
// 2) acceptChange フック内でさらにファイルを書き換え refreshSource: true を返すと、
//    フック内で書いた最新内容（hook.md）が読み直されて反映される
// ことを確認する。セッションごとに独立して承認/拒否できることの保証。
it('reloads a project Settings snapshot from the shared SettingsService watcher', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'settings-manager-watch-'));
  const filePath = new Storage(workspace).getWorkspaceSettingsPath();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify({ context: { fileName: 'old.md' } }));
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  let unwatch: (() => void) | undefined;
  let unwatchBlocked: (() => void) | undefined;
  try {
    const settings = loadSettingsWithService(workspace, service, ['project']);
    settings.setTrusted(true);
    const blocked = loadSettingsWithService(workspace, service, ['project']);
    blocked.setTrusted(true);
    expect(settings.merged.context.fileName).toBe('old.md');
    expect(blocked.merged.context.fileName).toBe('old.md');
    const snapshots: string[] = [];
    const onChange = vi.fn(() =>
      snapshots.push(settings.merged.context.fileName),
    );
    let rewriteInHook = false;
    unwatch = await settings.watchChanges({
      acceptChange: async () => {
        if (!rewriteInHook) return true;
        writeFileSync(
          filePath,
          JSON.stringify({ context: { fileName: 'hook.md' } }),
        );
        return { accepted: true, refreshSource: true };
      },
      onChange,
    });
    const blockedChange = vi.fn();
    unwatchBlocked = await blocked.watchChanges({
      acceptChange: async () => false,
      onChange: blockedChange,
    });
    writeFileSync(
      filePath,
      JSON.stringify({ context: { fileName: 'new.md' } }),
    );
    await vi.waitFor(
      () => {
        expect(settings.merged.context.fileName).toBe('new.md');
        expect(onChange).toHaveBeenCalledWith('projectSettings');
      },
      { timeout: 8000 },
    );
    expect(blocked.merged.context.fileName).toBe('old.md');
    expect(blockedChange).not.toHaveBeenCalled();
    rewriteInHook = true;
    writeFileSync(
      filePath,
      JSON.stringify({ context: { fileName: 'intermediate.md' } }),
    );
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(2), {
      timeout: 8000,
    });
    expect(snapshots[1]).toBe('hook.md');
    expect(blocked.merged.context.fileName).toBe('old.md');
  } finally {
    unwatch?.();
    unwatchBlocked?.();
    await service.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

// 【補足】自セッションの書き込みは「自分の変更なので通知しない（エコー抑止）」仕組みがある。
// その抑止が、監視開始前の書き込み（session.md）のせいで、監視開始後の最初の外部編集
// （external.md）まで誤って握りつぶさないことを確認する回帰テスト。
it('does not suppress the first external edit after a pre-watch session write', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'settings-manager-late-watch-'));
  const filePath = new Storage(workspace).getWorkspaceSettingsPath();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify({ context: { fileName: 'old.md' } }));
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  const settings = loadSettingsWithService(workspace, service, ['project']);
  settings.setTrusted(true);
  expect(
    settings.setValue(
      SettingScope.Project,
      ['context', 'fileName'],
      'session.md',
    ),
  ).toBe(true);
  const onChange = vi.fn();
  const stop = await settings.watchChanges({
    acceptChange: async () => true,
    onChange,
  });
  try {
    writeFileSync(
      filePath,
      JSON.stringify({ context: { fileName: 'external.md' } }),
    );
    await vi.waitFor(
      () => expect(settings.merged.context.fileName).toBe('external.md'),
      { timeout: 8000 },
    );
    expect(onChange).toHaveBeenCalledOnce();
  } finally {
    stop();
    await service.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

// 【補足】別の SettingsService で事前に読み込んだスナップショット（loadSettings の戻り値）を、
// 後から attachSettingsService で別サービスの監視に紐付けても外部編集が反映されることを確認する。
it('can attach a plain preloaded projection to SettingsService watching', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'settings-manager-attach-'));
  const filePath = new Storage(workspace).getWorkspaceSettingsPath();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify({ context: { fileName: 'old.md' } }));
  const settings = loadSettings(workspace, ['project']);
  settings.setTrusted(true);
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  settings.attachSettingsService(service);
  const stop = await settings.watchChanges({
    acceptChange: async () => true,
    onChange: vi.fn(),
  });
  try {
    writeFileSync(
      filePath,
      JSON.stringify({ context: { fileName: 'new.md' } }),
    );
    await vi.waitFor(
      () => expect(settings.merged.context.fileName).toBe('new.md'),
      { timeout: 8000 },
    );
  } finally {
    stop();
    await service.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

// 【補足】監視開始時に存在しない設定ファイルについて、作成 → 削除 → 再作成の 3 段階すべてで
// 変更が検知され onChange('projectSettings') が呼ばれることを確認する。
// 削除後は project 層が空（{}）に戻ること、mockClear で各段階の呼び出しを区別している点に注意。
it('observes project settings creation, deletion and recreation', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'settings-manager-create-'));
  const filePath = new Storage(workspace).getWorkspaceSettingsPath();
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  const settings = loadSettingsWithService(workspace, service, ['project']);
  settings.setTrusted(true);
  const onChange = vi.fn();
  const stop = await settings.watchChanges({
    acceptChange: async () => true,
    onChange,
  });
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      JSON.stringify({ context: { fileName: 'new.md' } }),
    );
    await vi.waitFor(
      () => expect(settings.merged.context.fileName).toBe('new.md'),
      { timeout: 8000 },
    );
    expect(onChange).toHaveBeenCalledWith('projectSettings');
    onChange.mockClear();

    rmSync(filePath);
    await vi.waitFor(
      () => {
        expect(settings.project.settings).toEqual({});
        expect(settings.merged.context.fileName).not.toBe('new.md');
        expect(onChange).toHaveBeenCalledWith('projectSettings');
      },
      { timeout: 8000 },
    );
    onChange.mockClear();

    writeFileSync(
      filePath,
      JSON.stringify({ context: { fileName: 'recreated.md' } }),
    );
    await vi.waitFor(
      () => {
        expect(settings.merged.context.fileName).toBe('recreated.md');
        expect(onChange).toHaveBeenCalledWith('projectSettings');
      },
      { timeout: 8000 },
    );
  } finally {
    stop();
    await service.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

// 【補足】同じワークスペースを開く 2 セッション（writer / reader）で、writer の setValue による
// 書き込みは reader には変更として届き（承認フックが 1 回呼ばれる）、
// writer 自身には跳ね返らない（自分の書き込みで承認ダイアログが出ない）ことを確認する。
it('delivers a session write to another session without echoing to the writer', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'settings-manager-write-'));
  const filePath = new Storage(workspace).getWorkspaceSettingsPath();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify({ context: { fileName: 'old.md' } }));
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  const writer = loadSettingsWithService(workspace, service, ['project']);
  const reader = loadSettingsWithService(workspace, service, ['project']);
  writer.setTrusted(true);
  reader.setTrusted(true);
  const writerHook = vi.fn(async () => true);
  const readerHook = vi.fn(async () => true);
  const stopWriter = await writer.watchChanges({
    acceptChange: writerHook,
    onChange: vi.fn(),
  });
  const stopReader = await reader.watchChanges({
    acceptChange: readerHook,
    onChange: vi.fn(),
  });
  try {
    expect(
      writer.setValue(SettingScope.Project, ['context', 'fileName'], 'new.md'),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(reader.merged.context.fileName).toBe('new.md'),
    );
    expect(writerHook).not.toHaveBeenCalled();
    expect(readerHook).toHaveBeenCalledTimes(1);
  } finally {
    stopWriter();
    stopReader();
    await service.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

// 【補足】承認フックが常に拒否する状態でも、ユーザーが明示的に reload() した場合は
// フックを経由せずに最新内容（blocked.md）を取り込み、subscribe したリスナーに 1 回通知される。
// 一方で reload 後の自動検知（blocked-again.md）は従来どおり承認が必要なまま、であることを確認する。
// 明示リロードが「以後ずっと自動反映を許可する」スイッチになってしまわないことの保証。
it('explicit reload bypasses a rejecting watcher hook and updates the same session', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'settings-explicit-reload-'));
  const filePath = new Storage(workspace).getWorkspaceSettingsPath();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify({ context: { fileName: 'old.md' } }));
  const service = createCliSettingsService({ environmentPolicy: 'session' });
  const settings = loadSettingsWithService(workspace, service, ['project']);
  settings.setTrusted(true);
  const acceptChange = vi.fn(async () => false);
  const onChange = vi.fn();
  const changed = vi.fn();
  settings.subscribe(changed);
  const stop = await settings.watchChanges({ acceptChange, onChange });
  try {
    writeFileSync(filePath, JSON.stringify({ context: { fileName: 'blocked.md' } }));
    await vi.waitFor(() => expect(acceptChange).toHaveBeenCalled(), { timeout: 8000 });
    expect(settings.merged.context.fileName).toBe('old.md');
    expect(onChange).not.toHaveBeenCalled();
    acceptChange.mockClear();
    settings.reload();
    expect(settings.merged.context.fileName).toBe('blocked.md');
    expect(acceptChange).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
    // Subsequent automatic edits still require approval.
    // それ以降の自動編集にも引き続き承認が必要。
    writeFileSync(filePath, JSON.stringify({ context: { fileName: 'blocked-again.md' } }));
    await vi.waitFor(() => expect(acceptChange).toHaveBeenCalled(), { timeout: 8000 });
    expect(settings.merged.context.fileName).toBe('blocked.md');
    expect(changed).toHaveBeenCalledOnce();
  } finally {
    stop();
    await service.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

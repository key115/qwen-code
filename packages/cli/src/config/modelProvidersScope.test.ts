/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SettingScope, type LoadedSettings } from './settings.js';
import {
  getOwnKeyScope,
  getPersistScopeForModelSelection,
  getWritableScopes,
} from './modelProvidersScope.js';

// 【補足】このファイルの役割: modelProvidersScope.ts の「設定をどのスコープ（User / Workspace）に
// 書き込むべきか」を決めるヘルパーの単体テスト。
// - getPersistScopeForModelSelection: モデル選択（/model コマンドや ModelDialog.tsx）を保存する先のスコープ
// - getWritableScopes: 書き込み可能なスコープの一覧（優先順）
// - getOwnKeyScope: あるキーを実際に定義している（所有している）スコープ
// 共通の前提として、信頼されていない（untrusted）ワークスペースの設定はマージ時に無視されるため、
// そこへ書き込んでも効果がない。よって untrusted のときは常に User スコープを選ぶことを検証している。
// LoadedSettings は本物を作ると設定ファイルの読み込みが必要になるため、必要なプロパティだけ持つスタブで代用する。

// A LoadedSettings stub exposing forScope()/user/workspace/isTrusted — enough
// for the scope-resolution helpers, which only read those.
//
// 日本語
// forScope()、user、workspace、isTrusted を公開する LoadedSettings のスタブ。
// スコープを解決するヘルパーが読むのはこれらだけなので、この構成で足りる。
function makeLoaded({
  isTrusted,
  user = {},
  workspace = {},
}: {
  isTrusted: boolean;
  user?: Record<string, unknown>;
  workspace?: Record<string, unknown>;
}): LoadedSettings {
  return {
    isTrusted,
    user: { settings: user },
    workspace: { settings: workspace },
    forScope: (scope: SettingScope) =>
      scope === SettingScope.Workspace
        ? { settings: workspace }
        : { settings: user },
  } as unknown as LoadedSettings;
}

// 【補足】makeLoaded との違い: forScope() を持たず、modelProviders キーの有無だけを切り替えられる簡易スタブ。
// `as unknown as X` は、型が合わないオブジェクトを一度 unknown を経由して強制的に X とみなす TypeScript の
// 二段キャスト（実行時の検査はない）。テスト用スタブでよく使う。
function makeSettings({
  isTrusted,
  userModelProviders,
  workspaceModelProviders,
}: {
  isTrusted: boolean;
  userModelProviders?: unknown;
  workspaceModelProviders?: unknown;
}) {
  const userSettings: Record<string, unknown> = {};
  const workspaceSettings: Record<string, unknown> = {};

  // When undefined, treat as "not present in this scope" (the key is omitted),
  // matching how LoadedSettings is shaped when a settings file doesn't define it.
  //
  // 日本語
  // undefined は、このスコープにキーが存在せず省略された場合として扱う。
  // 設定ファイルで定義していない場合の LoadedSettings と同じ形にする。
  if (userModelProviders !== undefined) {
    userSettings['modelProviders'] = userModelProviders;
  }
  if (workspaceModelProviders !== undefined) {
    workspaceSettings['modelProviders'] = workspaceModelProviders;
  }

  return {
    isTrusted,
    user: { settings: userSettings },
    workspace: { settings: workspaceSettings },
  } as unknown as import('./settings.js').LoadedSettings;
}

// 【補足】モデル選択の保存先スコープの決定ルール:
// 1. 信頼済みワークスペースが認証方式（qwen-subscription など）を持つならワークスペースに保存
// 2. 信頼済みワークスペースが modelProviders を定義していればワークスペース
// 3. それ以外（未信頼、またはどこにも定義がない）は User
describe('getPersistScopeForModelSelection', () => {
  it.each([true, false])(
    'keeps subscription selection in its owning workspace only when trusted (%s)',
    (isTrusted) => {
      const settings = makeLoaded({
        isTrusted,
        workspace: {
          security: { auth: { selectedType: 'qwen-subscription' } },
          model: { name: 'removed-model' },
        },
        user: { modelProviders: { openai: [] } },
      });
      expect(getPersistScopeForModelSelection(settings)).toBe(
        isTrusted ? SettingScope.Workspace : SettingScope.User,
      );
    },
  );

  it('prefers workspace when trusted and workspace defines modelProviders', () => {
    const settings = makeSettings({
      isTrusted: true,
      workspaceModelProviders: {},
      userModelProviders: { anything: true },
    });

    expect(getPersistScopeForModelSelection(settings)).toBe(
      SettingScope.Workspace,
    );
  });

  it('falls back to user when workspace does not define modelProviders', () => {
    const settings = makeSettings({
      isTrusted: true,
      workspaceModelProviders: undefined,
      userModelProviders: {},
    });

    expect(getPersistScopeForModelSelection(settings)).toBe(SettingScope.User);
  });

  it('ignores workspace modelProviders when workspace is untrusted', () => {
    const settings = makeSettings({
      isTrusted: false,
      workspaceModelProviders: {},
      userModelProviders: undefined,
    });

    expect(getPersistScopeForModelSelection(settings)).toBe(SettingScope.User);
  });

  it('falls back to legacy trust heuristic when neither scope defines modelProviders', () => {
    const trusted = makeSettings({
      isTrusted: true,
      userModelProviders: undefined,
      workspaceModelProviders: undefined,
    });
    expect(getPersistScopeForModelSelection(trusted)).toBe(SettingScope.User);

    const untrusted = makeSettings({
      isTrusted: false,
      userModelProviders: undefined,
      workspaceModelProviders: undefined,
    });
    expect(getPersistScopeForModelSelection(untrusted)).toBe(SettingScope.User);
  });
});

describe('getWritableScopes', () => {
  it('lists workspace then user when trusted', () => {
    expect(getWritableScopes(makeLoaded({ isTrusted: true }))).toEqual([
      SettingScope.Workspace,
      SettingScope.User,
    ]);
  });

  it('lists only user when untrusted (workspace is ignored on merge)', () => {
    expect(getWritableScopes(makeLoaded({ isTrusted: false }))).toEqual([
      SettingScope.User,
    ]);
  });
});

describe('getOwnKeyScope', () => {
  it('prefers workspace when trusted and workspace owns the key', () => {
    const loaded = makeLoaded({
      isTrusted: true,
      workspace: { modelFallbacks: 'a,b' },
      user: { modelFallbacks: 'c' },
    });
    expect(getOwnKeyScope(loaded, 'modelFallbacks')).toBe(
      SettingScope.Workspace,
    );
  });

  it('falls back to user when only user owns the key', () => {
    const loaded = makeLoaded({
      isTrusted: true,
      workspace: {},
      user: { modelFallbacks: 'c' },
    });
    expect(getOwnKeyScope(loaded, 'modelFallbacks')).toBe(SettingScope.User);
  });

  it('ignores a workspace-owned key when untrusted', () => {
    const loaded = makeLoaded({
      isTrusted: false,
      workspace: { modelFallbacks: 'a,b' },
      user: {},
    });
    expect(getOwnKeyScope(loaded, 'modelFallbacks')).toBeUndefined();
  });

  it('returns undefined when no writable scope owns the key', () => {
    const loaded = makeLoaded({ isTrusted: true, workspace: {}, user: {} });
    expect(getOwnKeyScope(loaded, 'modelFallbacks')).toBeUndefined();
  });

  // 【補足】空文字 '' は JavaScript では falsy（if で偽扱い）だが、明示的に設定された値なので「所有している」とみなす。
  // truthy 判定で実装すると、ユーザーがあえて空にした設定を見落とすため、その回帰を防ぐテスト。
  it('treats an explicitly-set falsy value as owned (hasOwnProperty, not truthiness)', () => {
    const loaded = makeLoaded({
      isTrusted: true,
      workspace: { modelFallbacks: '' },
      user: {},
    });
    expect(getOwnKeyScope(loaded, 'modelFallbacks')).toBe(
      SettingScope.Workspace,
    );
  });
});

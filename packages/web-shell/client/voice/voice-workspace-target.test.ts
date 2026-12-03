/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  loadVoiceStatus,
  resolveVoiceWorkspaceTarget,
  setVoiceModelSetting,
  supportsVoiceCapture,
  supportsVoiceModelSettings,
} from './voice-workspace-target';

// 【補足】このファイルの役割: voice/voice-workspace-target.ts のテスト。
// Web Shell はデーモン（qwen-code のバックエンドサーバー）に複数のワークスペース（作業ディレクトリ）を
// 登録できる。音声入力をどのワークスペース宛ての API ルートに送るかを決めるのが
// resolveVoiceWorkspaceTarget() で、App.tsx / components/ChatPane.tsx などから呼ばれる。
// ルートは 2 種類:
//   - 'legacy-primary'      : 旧来の単一ワークスペース用ルート（例: 'voice/stream'）。primary ワークスペースが使う
//   - 'workspace-qualified' : ワークスペースを URL で指定するルート（例: 'workspaces/<id>/voice/stream'）
// 宛先を間違えると「別のプロジェクトの設定・モデルで音声が処理される」ため、
// 曖昧・未信頼・未知のケースでは undefined を返して音声機能を無効化する（fail closed）ことを重点的に検証している。

// 【補足】テスト用のデーモン能力情報（DaemonCapabilities）を作るヘルパー。
// Partial<T> は「T の全プロパティを省略可能にした型」。スプレッド構文 `...overrides` で
// 既定値の上に必要な項目だけ上書きする（Java のビルダーパターンを簡略化したようなもの）。
function capabilities(
  overrides: Partial<DaemonCapabilities> = {},
): DaemonCapabilities {
  return {
    v: 1,
    mode: 'http-bridge',
    features: [],
    modelServices: [],
    ...overrides,
  };
}

// 【補足】テスト用のワークスペース 2 件。
// primary はデーモン起動時のメインワークスペース（trusted: false でも legacy ルートで使える）。
// secondary は後から登録された追加ワークスペース。id に空白を含めて URL エンコードの検証に使う。
const primary: DaemonWorkspaceCapability = {
  id: 'primary',
  cwd: '/repo/primary',
  primary: true,
  trusted: false,
};
const secondary: DaemonWorkspaceCapability = {
  id: 'secondary id',
  cwd: '/repo/secondary',
  primary: false,
  trusted: true,
};

describe('resolveVoiceWorkspaceTarget', () => {
  // 【補足】primary ワークスペースは従来どおり legacy ルート（'voice/stream'）を使い、
  // trusted: false でも弾かれないことを確認する。新しい信頼チェックを追加して既存利用者を壊さないため。
  it('keeps a registered primary on legacy routes without a new trust gate', () => {
    const target = resolveVoiceWorkspaceTarget({
      capabilities: capabilities({ workspaces: [primary, secondary] }),
      intendedCwd: primary.cwd,
    });

    expect(target).toMatchObject({
      route: 'legacy-primary',
      cwd: primary.cwd,
      streamPath: 'voice/stream',
    });
  });

  // 【補足】secondary ワークスペースは id が一意ならその id で指定し、URL 用に 1 回だけエンコードする
  // （'secondary id' → 'secondary%20id'。二重エンコードで '%2520' にならないこと）。
  // ownerKey にはセッション ID が含まれ、録音の所有者（どのセッションの入力か）を区別するのに使われる。
  it('uses a unique secondary id and encodes it once', () => {
    const target = resolveVoiceWorkspaceTarget({
      capabilities: capabilities({ workspaces: [primary, secondary] }),
      intendedCwd: secondary.cwd,
      sessionId: 'session-1',
    });

    expect(target).toMatchObject({
      route: 'workspace-qualified',
      cwd: secondary.cwd,
      selector: { kind: 'id', value: secondary.id },
      streamPath: 'workspaces/secondary%20id/voice/stream',
      sessionId: 'session-1',
    });
    expect(target?.ownerKey).toContain('session-1');
  });

  // 【補足】id が空文字のときは id で指定できないので、cwd（作業ディレクトリのパス）で指定する。
  // パス中の '/'・空白・漢字もすべて encodeURIComponent でエンコードされ、1 つの URL セグメントになる。
  it('falls back to an encoded cwd for duplicate or empty ids', () => {
    const target = resolveVoiceWorkspaceTarget({
      capabilities: capabilities({
        workspaces: [primary, { ...secondary, id: '', cwd: '/repo/二 次' }],
      }),
      intendedCwd: '/repo/二 次',
    });

    expect(target).toMatchObject({
      route: 'workspace-qualified',
      selector: { kind: 'cwd', value: '/repo/二 次' },
      streamPath: 'workspaces/%2Frepo%2F%E4%BA%8C%20%E6%AC%A1/voice/stream',
    });
  });

  // 【補足】同じ id を持つワークスペースが複数あると id では一意に特定できないため、cwd 指定に切り替える。
  it('falls back to cwd when a non-empty id is duplicated', () => {
    const target = resolveVoiceWorkspaceTarget({
      capabilities: capabilities({
        workspaces: [primary, secondary, { ...secondary, cwd: '/repo/other' }],
      }),
      intendedCwd: secondary.cwd,
    });

    expect(target).toMatchObject({
      route: 'workspace-qualified',
      selector: { kind: 'cwd', value: secondary.cwd },
      streamPath: 'workspaces/%2Frepo%2Fsecondary/voice/stream',
    });
  });

  it.each([
    [
      'Windows drive',
      'C:\\repo\\voice',
      'workspaces/C%3A%5Crepo%5Cvoice/voice/stream',
    ],
    [
      'UNC',
      '\\\\server\\share\\voice',
      'workspaces/%5C%5Cserver%5Cshare%5Cvoice/voice/stream',
    ],
    // 【補足】Windows のドライブパス（C:\...）と UNC パス（\\server\share）でも、
    // ':' や '\' が 1 回だけエンコードされることを確認する。
    // JS の文字列リテラルでは '\\' が 1 文字のバックスラッシュを表す点に注意。
  ])('encodes a %s cwd selector once', (_label, cwd, streamPath) => {
    const target = resolveVoiceWorkspaceTarget({
      capabilities: capabilities({
        workspaces: [primary, { ...secondary, id: '', cwd, trusted: true }],
      }),
      intendedCwd: cwd,
    });

    expect(target).toMatchObject({
      route: 'workspace-qualified',
      selector: { kind: 'cwd', value: cwd },
      streamPath,
    });
  });

  // 【補足】信頼（trusted）されていない secondary ワークスペースには音声を送らない（undefined を返す）。
  // 未信頼のプロジェクト設定で音声モデル等が動くのを防ぐセキュリティ上のゲート。
  it('fails closed for an untrusted secondary target', () => {
    expect(
      resolveVoiceWorkspaceTarget({
        capabilities: capabilities({
          workspaces: [primary, { ...secondary, trusted: false }],
        }),
        intendedCwd: secondary.cwd,
      }),
    ).toBeUndefined();
  });

  // 【補足】kind: 'live' はデーモン内部用（会話保存用）のワークスペースで、ユーザーの作業対象ではない。
  // 信頼済みでも音声の宛先にしないことを確認する。
  // `'live' as const` は文字列を string ではなくリテラル型 'live' として扱わせる TypeScript の書き方。
  it('does not expose the internal Live workspace as a voice target', () => {
    const live = {
      ...secondary,
      id: 'live',
      cwd: '/repo/conversations',
      kind: 'live' as const,
    };

    expect(
      resolveVoiceWorkspaceTarget({
        capabilities: capabilities({ workspaces: [primary, live] }),
        intendedCwd: live.cwd,
      }),
    ).toBeUndefined();
  });

  // 【補足】同じ cwd のワークスペースが 2 件ある（曖昧）場合と、登録されていない cwd（未知）の場合は
  // どちらも推測で選ばず undefined を返すことを確認する。
  it('fails closed for unknown and ambiguous secondary targets', () => {
    const duplicate = { ...secondary, id: 'other' };
    const caps = capabilities({
      workspaces: [primary, secondary, duplicate],
    });

    expect(
      resolveVoiceWorkspaceTarget({
        capabilities: caps,
        intendedCwd: secondary.cwd,
      }),
    ).toBeUndefined();
    expect(
      resolveVoiceWorkspaceTarget({
        capabilities: caps,
        intendedCwd: '/repo/missing',
      }),
    ).toBeUndefined();
  });

  // 【補足】セッション ID があるのに cwd が分からない場合は、primary に勝手にフォールバックしない。
  // セッションが別ワークスペースに属している可能性があり、誤った宛先に送るのを防ぐため。
  it('requires a live modern session to report its workspace cwd', () => {
    expect(
      resolveVoiceWorkspaceTarget({
        capabilities: capabilities({ workspaces: [primary, secondary] }),
        intendedCwd: undefined,
        sessionId: 'session-1',
      }),
    ).toBeUndefined();
  });

  // 【補足】後方互換性の確認。
  // 1. workspaces 一覧を返さず workspaceCwd だけを返す古いデーモン → legacy ルート
  // 2. ワークスペース情報を一切返さない、さらに古い（opaque な）デーモン → cwd なしの legacy ルート
  it('preserves old single-workspace and opaque legacy daemons', () => {
    expect(
      resolveVoiceWorkspaceTarget({
        capabilities: capabilities({ workspaceCwd: '/legacy' }),
        intendedCwd: '/legacy',
      }),
    ).toMatchObject({ route: 'legacy-primary', cwd: '/legacy' });
    const opaque = resolveVoiceWorkspaceTarget({
      capabilities: capabilities(),
      intendedCwd: undefined,
    });
    expect(opaque).toMatchObject({ route: 'legacy-primary' });
    expect(opaque?.cwd).toBeUndefined();
  });

  it.each([
    'dynamic_workspace_registration',
    'persistent_workspace_registration',
    'scratch_workspace_registration',
    'workspace_display_name',
    'workspace_runtime_removal',
    'multi_workspace_sessions',
    'multi_workspace_session_shell',
    'workspace_qualified_rest_core',
    'workspace_qualified_voice',
    // 【補足】ワークスペース情報が無くても、マルチワークスペース関連の feature を 1 つでも
    // 宣言しているデーモンは「新しいデーモン」とみなし、legacy ルートを勝手に組み立てない。
    // 新しいデーモンでは primary 以外のワークスペースがありうるため、推測で宛先を決めると危険。
  ])('does not synthesize opaque legacy ownership with %s', (feature) => {
    expect(
      resolveVoiceWorkspaceTarget({
        capabilities: capabilities({
          features: [feature],
        }),
        intendedCwd: undefined,
      }),
    ).toBeUndefined();
  });
});

// 【補足】supportsVoiceCapture()（音声入力そのものが使えるか）と
// supportsVoiceModelSettings()（音声モデル設定を読み書きできるか）の判定テスト。
// デーモンが宣言する feature 文字列の組み合わせで、UI のボタンや設定項目の表示可否が決まる。
describe('Voice target operation gates', () => {
  const legacy = resolveVoiceWorkspaceTarget({
    capabilities: capabilities({ workspaces: [primary] }),
    intendedCwd: primary.cwd,
  });
  const qualified = resolveVoiceWorkspaceTarget({
    capabilities: capabilities({ workspaces: [primary, secondary] }),
    intendedCwd: secondary.cwd,
  });

  // 【補足】secondary ワークスペースでは、音声入力は 'workspace_qualified_voice' だけで使えるが、
  // モデル設定には REST の core 機能と workspace_settings も揃っている必要がある。
  // 古めのデーモンで「入力はできるが設定 API が無い」状態を正しく扱うため。
  it('separates dictation from secondary model/settings support', () => {
    expect(supportsVoiceCapture(legacy, ['voice_transcribe'])).toBe(true);
    expect(supportsVoiceCapture(qualified, ['workspace_qualified_voice'])).toBe(
      true,
    );
    expect(
      supportsVoiceModelSettings(qualified, ['workspace_qualified_voice']),
    ).toBe(false);
    expect(
      supportsVoiceModelSettings(qualified, [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ]),
    ).toBe(true);
  });

  // 【補足】legacy ルートでは 'voice_transcribe' が無いと音声入力は不可だが、
  // モデル設定は従来から存在する API なので常に利用可能とする。
  it('keeps legacy model settings available without dictation', () => {
    expect(supportsVoiceCapture(legacy, [])).toBe(false);
    expect(supportsVoiceModelSettings(legacy, [])).toBe(true);
  });
});

// 【補足】loadVoiceStatus() / setVoiceModelSetting() が、宛先に応じて正しいクライアント API を呼ぶかのテスト。
// DaemonClient は SDK（@qwen-code/sdk/daemon）の HTTP クライアント。ここでは vi.fn() で作ったモック
// （Mockito の mock() に相当）を使い、どのメソッドが呼ばれたかだけを検証する。
describe('Voice target route adapters', () => {
  // 【補足】secondary 宛てでは client.workspaceById(id) で得たワークスペース専用クライアントだけを使い、
  // ルート（primary）側の workspaceVoice / setWorkspaceSetting は一切呼ばれないことを確認する。
  // root* のモックは「呼ばれてはいけない」ことの検出用。
  // `client as never` は型チェックを回避するキャスト（モックが DaemonClient の全メソッドを持たないため）。
  it('uses qualified reads and workspace writes without primary fallback', async () => {
    const workspaceVoice = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: secondary.cwd,
      enabled: true,
      mode: 'tap',
      language: 'en',
      voiceModel: null,
      availableVoiceModels: [],
    });
    const workspaceProviders = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: secondary.cwd,
      initialized: true,
      providers: [],
    });
    const setWorkspaceSetting = vi.fn().mockResolvedValue({
      key: 'voiceModel',
      scope: 'workspace',
      value: 'voice-1',
      requiresRestart: false,
    });
    const rootVoice = vi.fn();
    const rootProviders = vi.fn();
    const rootSet = vi.fn();
    const client = {
      workspaceVoice: rootVoice,
      workspaceProviders: rootProviders,
      setWorkspaceSetting: rootSet,
      workspaceById: vi.fn(() => ({
        workspaceVoice,
        workspaceProviders,
        setWorkspaceSetting,
      })),
    };
    const target = resolveVoiceWorkspaceTarget({
      capabilities: capabilities({ workspaces: [primary, secondary] }),
      intendedCwd: secondary.cwd,
    });
    if (!target) throw new Error('expected qualified target');

    await expect(
      loadVoiceStatus(client as never, target),
    ).resolves.toMatchObject({ workspaceCwd: secondary.cwd });
    await setVoiceModelSetting(client as never, target, 'workspace', 'voice-1');

    expect(client.workspaceById).toHaveBeenCalledWith(secondary.id);
    expect(workspaceVoice).toHaveBeenCalledTimes(1);
    expect(workspaceProviders).not.toHaveBeenCalled();
    expect(setWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'voiceModel',
      'voice-1',
    );
    expect(rootVoice).not.toHaveBeenCalled();
    expect(rootProviders).not.toHaveBeenCalled();
    expect(rootSet).not.toHaveBeenCalled();
  });

  // 【補足】サーバーの応答に含まれる workspaceCwd が宛先の cwd と違う場合は例外にする。
  // 古いデーモンがワークスペース指定を無視して primary の状態を返すような場合に、
  // 誤った音声設定を表示しないための防御。
  it('rejects a response for the wrong workspace', async () => {
    const client = {
      workspaceById: vi.fn(() => ({
        workspaceVoice: vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: '/wrong',
          enabled: true,
          mode: 'tap',
          language: 'en',
          voiceModel: null,
          availableVoiceModels: [],
        }),
      })),
    };
    const target = resolveVoiceWorkspaceTarget({
      capabilities: capabilities({ workspaces: [primary, secondary] }),
      intendedCwd: secondary.cwd,
    });
    if (!target) throw new Error('expected qualified target');

    await expect(loadVoiceStatus(client as never, target)).rejects.toThrow(
      'does not match',
    );
  });
});

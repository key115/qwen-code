/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useVoiceWorkspaceSettings } from './use-voice-workspace-settings';
import type { VoiceWorkspaceTarget } from './voice-workspace-target';

// 【補足】このファイルの役割: voice/use-voice-workspace-settings.ts のカスタムフック
// useVoiceWorkspaceSettings() のテスト。このフックは App.tsx から呼ばれ、
// secondary ワークスペース（'workspace-qualified' ルート）の設定一覧をデーモンから取得し、
// その中の音声モデル設定（key: 'voiceModel'）を UI に渡す。
// 非同期の取得中に宛先ワークスペースが切り替わると、古い応答が新しい画面を上書きする
// 「競合状態（race condition）」が起きうるため、それが防がれていることを中心に検証している。
// React のフックは React コンポーネントの中でしか呼べないので、結果を外に取り出すだけの
// ダミーコンポーネント Host を描画してテストする。

// 【補足】React に「テスト環境なので act() で状態更新を包む」ことを知らせるグローバルフラグ。
// これが無いと act() 関連の警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】切り替え検証用の 2 つの宛先ワークスペース（A と B）。ownerKey が異なるので別の所有者として扱われる。
const targetA: VoiceWorkspaceTarget = {
  route: 'workspace-qualified',
  cwd: '/a',
  workspaceKey: 'a',
  ownerKey: 'a:session',
  sessionId: 'session-a',
  selector: { kind: 'id', value: 'a' },
  streamPath: 'workspaces/a/voice/stream',
};
const targetB: VoiceWorkspaceTarget = {
  route: 'workspace-qualified',
  cwd: '/b',
  workspaceKey: 'b',
  ownerKey: 'b:session',
  sessionId: 'session-b',
  selector: { kind: 'id', value: 'b' },
  streamPath: 'workspaces/b/voice/stream',
};

// 【補足】デーモンの設定取得 API（workspaceSettings()）の応答を模したオブジェクトを作る。
// value に音声モデル名を入れ、どの応答が画面に反映されたかを判別できるようにする。
function settings(value: string) {
  return {
    v: 1 as const,
    settings: [
      {
        key: 'voiceModel',
        type: 'string',
        label: 'Voice model',
        category: 'model',
        requiresRestart: false,
        default: '',
        values: { effective: value, workspace: value },
      },
    ],
  };
}

// 【補足】テスト間で共有する状態。currentTarget / currentRevision を書き換えてから render() すると、
// Host が新しい引数でフックを再実行する（Props の代わりにモジュール変数で値を渡している）。
// result には直近のフックの戻り値が入る。
// client は DaemonClient のモックで、workspaceById(id) が id に応じて A 用 / B 用のモック関数を返す。
// `as unknown as DaemonClient` は必要なメソッドだけを持つモックを本物の型として扱うための二段キャスト。
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let currentTarget: VoiceWorkspaceTarget | undefined;
let currentRevision = '0';
let result: ReturnType<typeof useVoiceWorkspaceSettings> | undefined;
const workspaceSettingsA = vi.fn();
const workspaceSettingsB = vi.fn();
const client = {
  workspaceById: vi.fn((id: string) => ({
    workspaceSettings: id === 'a' ? workspaceSettingsA : workspaceSettingsB,
  })),
} as unknown as DaemonClient;

function Host() {
  result = useVoiceWorkspaceSettings(
    client,
    currentTarget,
    true,
    currentRevision,
  );
  return null;
}

// 【補足】初回はコンテナ要素と React ルートを作成し、2 回目以降は同じルートに再描画する
// （再マウントではなく再レンダーにすることで、フック内部の状態が保持された状態を検証できる）。
// act() 内で Promise.resolve() を 1 回 await し、useEffect 内で始まった非同期取得の解決を反映させる。
async function render() {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root?.render(<Host />);
    await Promise.resolve();
  });
}

// 【補足】テストごとにアンマウントして DOM とモックを初期化し、前のテストの状態が漏れないようにする。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  result = undefined;
  currentTarget = undefined;
  currentRevision = '0';
  workspaceSettingsA.mockReset();
  workspaceSettingsB.mockReset();
});

describe('useVoiceWorkspaceSettings', () => {
  // 【補足】基本動作: 宛先 A の設定を 1 回だけ取得し、voiceModel の値が descriptor として返ることを確認する。
  it('loads only the qualified Voice descriptor', async () => {
    currentTarget = targetA;
    workspaceSettingsA.mockResolvedValue(settings('voice-a'));

    await render();

    expect(result?.descriptor?.values.effective).toBe('voice-a');
    expect(workspaceSettingsA).toHaveBeenCalledOnce();
  });

  // 【補足】同じ宛先のまま revision（設定変更通知などで増える番号）が変わって再取得する間も、
  // 古い値（'voice-a'）を表示し続け、空表示にちらつかないことを確認する。
  // 手順:
  // 1. 'voice-a' を取得して表示
  // 2. 解決を手動で制御できる Promise（resolveRefresh）を返すようにして revision を '1' に変更
  // 3. 取得中も 'voice-a' のまま → resolveRefresh で 'new-a' を返すと表示が更新される
  it('keeps the current descriptor visible during a same-owner refresh', async () => {
    workspaceSettingsA.mockResolvedValueOnce(settings('voice-a'));
    currentTarget = targetA;
    await render();
    expect(result?.descriptor?.values.effective).toBe('voice-a');

    let resolveRefresh: (value: ReturnType<typeof settings>) => void = () =>
      undefined;
    workspaceSettingsA.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    currentRevision = '1';
    await render();
    expect(result?.descriptor?.values.effective).toBe('voice-a');

    await act(async () => {
      resolveRefresh(settings('new-a'));
      await Promise.resolve();
    });
    expect(result?.descriptor?.values.effective).toBe('new-a');
  });

  // 【補足】A → B → A と切り替えたとき、最初の A の遅延応答（'stale-a'）が後から届いても
  // 最新の A の結果（'new-a'）を上書きしないことを確認する。
  // フック内部ではリクエストごとに世代番号（requestRef）を振り、最新世代の応答だけを反映している。
  // ownerKey だけで判定すると「同じ A だから」と古い応答を受け入れてしまうため、世代番号が必要。
  it('rejects stale A to B to A responses by request generation', async () => {
    let resolveFirstA: (value: ReturnType<typeof settings>) => void = () =>
      undefined;
    workspaceSettingsA
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirstA = resolve;
        }),
      )
      .mockResolvedValueOnce(settings('new-a'));
    workspaceSettingsB.mockResolvedValue(settings('voice-b'));
    currentTarget = targetA;
    await render();

    currentTarget = targetB;
    await render();
    expect(result?.descriptor?.values.effective).toBe('voice-b');

    currentTarget = targetA;
    currentRevision = '1';
    await render();
    expect(result?.descriptor?.values.effective).toBe('new-a');

    await act(async () => {
      resolveFirstA(settings('stale-a'));
      await Promise.resolve();
    });
    expect(result?.descriptor?.values.effective).toBe('new-a');
  });

  // 【補足】宛先 A のときに取り出した reload 関数を、B に切り替えた後で呼んでも
  // 何もしない（A を再取得せず、B の表示も壊さない）ことを確認する。
  // 古いクロージャ（作成時の A の情報を保持した関数）がイベントハンドラ等に残っていても安全であるための検証。
  it('does not let an old target reload invalidate the current target', async () => {
    currentTarget = targetA;
    workspaceSettingsA.mockResolvedValue(settings('voice-a'));
    await render();
    const reloadA = result?.reload;
    if (!reloadA) throw new Error('target A reload was not available');

    workspaceSettingsB.mockResolvedValue(settings('voice-b'));
    currentTarget = targetB;
    await render();
    expect(result?.descriptor?.values.effective).toBe('voice-b');

    await act(async () => {
      await reloadA();
    });

    expect(workspaceSettingsA).toHaveBeenCalledOnce();
    expect(result?.descriptor?.values.effective).toBe('voice-b');
  });
});

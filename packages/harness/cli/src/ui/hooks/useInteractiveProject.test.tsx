/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { Config } from '@qwen-code/core';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { useInteractiveProject } from './useInteractiveProject.js';
import type { InteractiveProjectRuntime } from '../../interactiveProjectRuntime.js';

// 【補足】このファイルの役割: ./useInteractiveProject.ts の単体テスト。
// useInteractiveProject は interactiveCli.tsx から呼ばれ、/resume などで別プロジェクトのセッションを再開するとき、
// 実行時環境（InteractiveProjectRuntime = Config + 設定 + テーマエラー）を作り直して差し替える。
// 差し替えの流れ（resume()）:
//   1. runtime を undefined にして旧プロジェクトの UI をアンマウントさせ、それを待つ
//   2. rebuild（テストでは create モック）で新しい runtime を作る
//   3. 新 runtime をセットし、UI 側が onInitialResumeComplete(成功可否) を呼ぶまで resume() の Promise を保留する
//   4. 失敗時は新 Config を dispose し、resume() は false を返す
// ここではこの「UI の復元完了まで入力を受け付けない」「失敗時に古い Config を再マウントしない」ことを確認する。

// 【補足】テスト用の最小 runtime を作るヘルパー。Config は getProjectRoot だけ持つダミーで、
// `as Config` で型を合わせている（Java のキャストに近いが、TypeScript の as は実行時チェックをしない）。
function runtime(root: string): InteractiveProjectRuntime {
  return {
    config: { storage: { getProjectRoot: () => root } } as Config,
    settings: {} as InteractiveProjectRuntime['settings'],
    themeError: null,
  };
}

describe('TUI project replacement', () => {
  // 【補足】正常系: resume() 後に runtime が新しい Config に差し替わり、rebuild が (旧 Config, 再開データ) で呼ばれる。
  // ただし onInitialResumeComplete(true) が呼ばれるまで resume() の Promise は解決しない（settled が false のまま）。
  // これにより、会話履歴（transcript）の復元前にユーザー入力が送られてしまうことを防いでいる。
  it('unmounts the old project and keeps input unavailable until the selected transcript is restored', async () => {
    const first = runtime('/first');
    const next = runtime('/next');
    const create = vi.fn(async () => next);
    const data = {
      sessionId: 'selected',
      sessionPath: '/legacy/selected.jsonl',
      originalCwd: '/next',
      messages: [],
    };
    const { result, unmount } = await renderHook(() =>
      useInteractiveProject(first, create),
    );
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = result.current.resume(data, {});
    });
    await waitFor(() =>
      expect(result.current.runtime?.config).toBe(next.config),
    );
    expect(create).toHaveBeenCalledWith(first.config, data);
    expect(result.current.resumedSessionData).toBe(data);
    // 【補足】Promise がまだ解決していないことを観測するため、then で立てるフラグを用意する。
    // void は「戻り値の Promise を意図的に待たない」ことを明示し、lint の未処理 Promise 警告を避ける書き方。
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    await act(async () => {
      result.current.onInitialResumeComplete?.(true);
    });
    await expect(pending).resolves.toBe(true);
    unmount();
  });

  // 【補足】異常系: rebuild が例外を投げた場合、resume() は false で解決し、runtime は undefined のまま
  // （破棄済みの旧 Config を再びマウントしない）、error に Error が入ることを確認する。
  // 旧 Config を戻してしまうと、既に破棄された状態で UI が動いてしまうため。
  it('never remounts the disposed Config or resumes input when replacement fails', async () => {
    const first = runtime('/first');
    const create = vi.fn(async () => {
      throw new Error('resource initialization failed');
    });
    const { result, unmount } = await renderHook(() =>
      useInteractiveProject(first, create),
    );
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = result.current.resume(
        { sessionId: 'selected', originalCwd: '/next', messages: [] },
        {},
      );
    });
    await expect(pending).resolves.toBe(false);
    expect(result.current.runtime).toBeUndefined();
    expect(result.current.error).toBeInstanceOf(Error);
    unmount();
  });
});

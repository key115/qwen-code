/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: changelog/changelogRefresh.ts の startChangelogRefresh()（TUI 起動中に
// 変更履歴をバックグラウンドで取得し続ける仕組み）を検証する。実際のネットワーク取得・UI 言語状態・
// CLI 更新イベントはすべてモックにし、「どのイベントで、どの言語・URL・force フラグで取得が呼ばれるか」
// と「停止関数でイベント購読が確実に外れるか」を確認する。呼び出し元は ui/App.tsx の useEffect。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UiLocale } from '@qwen-code/core';
import { startChangelogRefresh } from './changelogRefresh.js';

// 【補足】モックの状態置き場。localeListeners / updateListeners は購読中のリスナー集合で、
// テストから publishLocale() / emitUpdateSuccess() でイベントを発火させたり、
// 購読解除後に空になったかを検証したりするのに使う。uiLocale は「UI がすでに確定させた表示言語」。
const mocks = vi.hoisted(() => ({
  getChangelogUrl: (locale: UiLocale) =>
    `https://default.example/${locale}/changelog`,
  fetchChangelogForLocale: vi.fn(),
  uiLocale: undefined as UiLocale | undefined,
  localeListeners: new Set<(locale: UiLocale) => void>(),
  updateListeners: new Set<() => void>(),
}));

vi.mock('./changelogFetch.js', () => ({
  getChangelogUrl: mocks.getChangelogUrl,
  fetchChangelogForLocale: mocks.fetchChangelogForLocale,
}));

vi.mock('../ui/i18n/uiLocaleState.js', () => ({
  getUiLocale: () => mocks.uiLocale,
  onUiLocaleChange: (listener: (locale: UiLocale) => void) => {
    mocks.localeListeners.add(listener);
    return () => mocks.localeListeners.delete(listener);
  },
}));

vi.mock('../utils/updateEventEmitter.js', () => ({
  onUpdateSuccess: (listener: () => void) => {
    mocks.updateListeners.add(listener);
    return () => mocks.updateListeners.delete(listener);
  },
}));

// 【補足】UI の表示言語が決まった／変わったことを通知する（uiLocaleState.ts の挙動を模倣）。
// `[...set]` で配列にコピーしてから回すのは、通知中にリスナーが増減しても安全にするため。
function publishLocale(locale: UiLocale): void {
  mocks.uiLocale = locale;
  for (const listener of [...mocks.localeListeners]) listener(locale);
}

// 【補足】CLI の自動更新が成功したことを通知する（utils/updateEventEmitter.ts の挙動を模倣）。
function emitUpdateSuccess(): void {
  for (const listener of [...mocks.updateListeners]) listener();
}

// 【補足】テストごとに取得モックと購読状態を初期化する。取得は既定で成功（undefined で resolve）。
beforeEach(() => {
  mocks.fetchChangelogForLocale.mockReset().mockResolvedValue(undefined);
  mocks.uiLocale = undefined;
  mocks.localeListeners.clear();
  mocks.updateListeners.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('startChangelogRefresh', () => {
  // 【補足】呼び出し側が渡した URL 生成関数（getUrl）が、言語変更時の取得にも、更新成功時の強制再取得
  // （第 3 引数 true）にもそのまま使われることを確認する。
  it('routes language and update events through the language dispatcher', () => {
    const getUrl = (locale: UiLocale) =>
      `https://custom.example/${locale}/changelog`;
    const stop = startChangelogRefresh(getUrl);
    publishLocale('zh-CN');
    expect(mocks.fetchChangelogForLocale).toHaveBeenLastCalledWith(
      'zh-CN',
      getUrl,
    );
    emitUpdateSuccess();
    expect(mocks.fetchChangelogForLocale).toHaveBeenLastCalledWith(
      'zh-CN',
      getUrl,
      true,
    );
    stop();
  });

  // 【補足】言語が決まるまでは取得しない → 'en' で取得 → 'zh-CN' に変わると取り直す。
  // 言語が変わっても更新成功の購読は 1 つだけ（古い言語用の購読は解除済み）で、更新成功時は最新言語で強制再取得する。
  // 最後に stop() で言語・更新両方のリスナーが空になる（メモリリークや停止後の取得を防ぐ）ことを確認する。
  it('follows language changes and removes its event listeners', () => {
    const stop = startChangelogRefresh();
    expect(mocks.fetchChangelogForLocale).not.toHaveBeenCalled();
    publishLocale('en');
    expect(mocks.fetchChangelogForLocale).toHaveBeenLastCalledWith(
      'en',
      mocks.getChangelogUrl,
    );
    publishLocale('zh-CN');
    expect(mocks.fetchChangelogForLocale).toHaveBeenLastCalledWith(
      'zh-CN',
      mocks.getChangelogUrl,
    );
    expect(mocks.updateListeners.size).toBe(1);
    emitUpdateSuccess();
    expect(mocks.fetchChangelogForLocale).toHaveBeenLastCalledWith(
      'zh-CN',
      mocks.getChangelogUrl,
      true,
    );
    stop();
    expect(mocks.localeListeners.size).toBe(0);
    expect(mocks.updateListeners.size).toBe(0);
  });

  // 【補足】開始時点で UI の言語が既に決まっていれば、イベントを待たずにすぐ取得を始める。
  it('starts from a locale already resolved by the UI', () => {
    mocks.uiLocale = 'en';
    const stop = startChangelogRefresh();
    expect(mocks.fetchChangelogForLocale).toHaveBeenCalledWith(
      'en',
      mocks.getChangelogUrl,
    );
    stop();
  });

  // 【補足】取得が失敗（reject）しても例外が外に漏れず、その後の言語変更にも追従し続けることを確認する。
  // `await Promise.resolve()` でマイクロタスクを 1 回進め、失敗の .catch() 処理を先に走らせている。
  it('keeps following after a failed request', async () => {
    mocks.fetchChangelogForLocale.mockRejectedValue(new Error('offline'));
    const stop = startChangelogRefresh();
    publishLocale('en');
    emitUpdateSuccess();
    await Promise.resolve();
    publishLocale('zh-CN');
    expect(mocks.fetchChangelogForLocale).toHaveBeenLastCalledWith(
      'zh-CN',
      mocks.getChangelogUrl,
    );
    stop();
  });
});

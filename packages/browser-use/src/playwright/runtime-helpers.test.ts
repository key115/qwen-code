/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: runtime-helpers.ts の小さな純粋関数・ヘルパーの単体テスト。
// 対象は次のとおり（いずれも playwright-runtime.ts / input-operations.ts / locator-operations.ts から使われる）。
// - providerTab / orderOpenTabs: Chrome 拡張（ブリッジ）が返すタブ情報の正規化と並べ替え
// - withTimeout: page.title() など決着しない可能性のある Promise に期限を付ける
// - withModifiers / pressKeyChord: 修飾キーやキーコードの押下と、失敗時の確実な解放
// - selectOptions: <select> 選択値の Playwright 形式への正規化
// Page は本物のブラウザを使わず、必要なメソッドだけを持つオブジェクトを `as unknown as Page`
// で型変換して渡す（Java の Mockito と違い、TypeScript では構造的型付けなので部分的な偽物で足りる）。
import type { Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandSchemas } from '../core/schemas.js';
import {
  orderOpenTabs,
  pressKeyChord,
  providerTab,
  selectOptions,
  withModifiers,
  withTimeout,
} from './runtime-helpers.js';
import type { ProviderTab } from './runtime-state.js';

// 【補足】Chrome 拡張から受け取ったタブ情報（ProviderTab）の正規化・並べ替えを検証する。
describe('provider tabs', () => {
  // 【補足】20,001 文字の title/url が 20,000 文字（MAX_TAB_TEXT_LENGTH）に切り詰められ、
  // その値が browser.user.claimTab コマンドのスキーマ（core/schemas.ts）を通ることを確認する。
  // 切り詰めが無いと、一覧に出たタブをモデルが claimTab しようとしてもスキーマ検証で弾かれてしまう。
  it('clamps title and url so a discovered tab round-trips through claimTab', () => {
    const tab = providerTab({
      providerTabId: 7,
      title: 't'.repeat(20_001),
      url: `https://app.example/?state=${'a'.repeat(20_001)}`,
    });
    expect(tab.title).toHaveLength(20_000);
    expect(tab.url).toHaveLength(20_000);
    expect(
      commandSchemas['browser.user.claimTab'].safeParse({
        browserId: 'chrome',
        tab: { id: 'open-1', title: tab.title, url: tab.url },
      }).success,
    ).toBe(true);
  });

  // 【補足】orderOpenTabs が (1) file:// などの非 http(s) タブ（id 4: 認証情報ファイル）を除外し、
  // (2) lastOpened の降順に並べ、(3) lastOpened が無い/解析できないタブ（id 2, 6）を末尾に回し、
  // (4) url が null のタブ（id 5）は残すことを検証する。最後の expect は元配列が破壊的に
  // 並べ替えられていない（filter で作った新しい配列をソートしている）ことの確認。
  it('lists only http(s) tabs, most recently opened first', () => {
    const tabs: ProviderTab[] = [
      {
        providerTabId: 1,
        title: 'Gmail',
        url: 'https://mail.example/a',
        lastOpened: '2026-09-01T00:00:00.000Z',
      },
      { providerTabId: 2, title: 'Gmail', url: 'https://mail.example/b' },
      {
        providerTabId: 3,
        title: 'Gmail',
        url: 'https://mail.example/c',
        lastOpened: '2026-09-07T00:00:00.000Z',
      },
      {
        providerTabId: 4,
        title: 'credentials',
        url: 'file:///Users/x/.aws/credentials',
        lastOpened: '2026-09-08T00:00:00.000Z',
      },
      {
        providerTabId: 5,
        title: null,
        url: null,
        lastOpened: '2026-09-01T00:00:00.000Z',
      },
      {
        providerTabId: 6,
        title: 'Docs',
        url: 'http://docs.example/',
        lastOpened: 'yesterday',
      },
    ];
    expect(orderOpenTabs(tabs).map((tab) => tab.providerTabId)).toEqual([
      3, 1, 5, 2, 6,
    ]);
    expect(tabs.map((tab) => tab.providerTabId)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

// 【補足】withTimeout（Promise.race で期限を付けるヘルパー）を偽タイマーで検証する。
// vi.useFakeTimers() で setTimeout を仮想化し、advanceTimersByTimeAsync で時間を進める。
// afterEach で本物のタイマーに戻し、他のテストへ影響させない。
describe('evaluation deadlines', () => {
  afterEach(() => vi.useRealTimers());

  // 【補足】永遠に決着しない Promise が 100ms 後に OPERATION_TIMEOUT で reject され、
  // その後タイマーが残っていない（getTimerCount() === 0）ことを確認する。
  it('rejects an unresolved evaluation when its deadline expires', async () => {
    vi.useFakeTimers();
    const result = withTimeout(new Promise(() => {}), 100).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】期限前に resolve/reject した場合はその値・エラーがそのまま返り、
  // finally の clearTimeout でタイマーが確実に解除されることを確認する（タイマーリーク防止）。
  it('preserves early results and errors and clears their timers', async () => {
    vi.useFakeTimers();
    await expect(withTimeout(Promise.resolve(42), 100)).resolves.toBe(42);
    expect(vi.getTimerCount()).toBe(0);
    const failure = new Error('script failed');
    await expect(withTimeout(Promise.reject(failure), 100)).rejects.toBe(
      failure,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});

// 【補足】keyboard.down / keyboard.up だけを持つ偽の Page を作る。withModifiers のテスト用。
function fixture() {
  const keyboard = {
    down: vi.fn(async (_key: string) => undefined),
    up: vi.fn(async (_key: string) => undefined),
  };
  return { keyboard, page: { keyboard } as unknown as Page };
}

// 【補足】withModifiers が、どの段階で失敗しても押したキーを必ず離すことを検証する。
// キーが押しっぱなしになると、以降のブラウザ操作すべてに修飾キーが効いてしまうため重要。
describe('modifier cleanup', () => {
  // 【補足】最初の keydown（Control）が失敗した場合: 押そうとした Control だけを解放し、
  // まだ押していない Shift は離さない。元の keydown エラーがそのまま伝わる。
  it('releases all attempted keys when keydown fails', async () => {
    const { page, keyboard } = fixture();
    const failure = new Error('keydown failed');
    keyboard.down.mockRejectedValueOnce(failure);
    await expect(
      withModifiers(page, ['Control', 'Shift'], vi.fn()),
    ).rejects.toBe(failure);
    expect(keyboard.up).toHaveBeenCalledExactlyOnceWith('Control');
  });

  // 【補足】1 回目の keyup（Shift）が失敗しても Control の解放を続け、
  // 呼び出し元には keyup のエラーではなく action のエラーが伝わることを確認する。
  it('continues releases after keyup fails and preserves the action error', async () => {
    const { page, keyboard } = fixture();
    const failure = new Error('action failed');
    keyboard.up.mockRejectedValueOnce(new Error('keyup failed'));
    await expect(
      withModifiers(page, ['Control', 'Shift'], async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(keyboard.up.mock.calls).toEqual([['Shift'], ['Control']]);
  });

  // 【補足】action が成功した後で keyup が失敗しても、結果は成功（resolve）のままであることを確認する。
  it('does not rewrite a completed action into a failure when a release fails', async () => {
    const { page, keyboard } = fixture();
    keyboard.up.mockRejectedValueOnce(new Error('keyup failed'));
    await expect(
      withModifiers(page, ['Control', 'Shift'], async () => undefined),
    ).resolves.toBeUndefined();
    expect(keyboard.up.mock.calls).toEqual([['Shift'], ['Control']]);
  });
});

// 【補足】pressKeyChord（キー配列を "A+B" 形式に連結して keyboard.press する）の失敗時回復を検証する。
// Playwright は不明なキーで失敗しても先に押したキーを離さないため、こちらで逆順に解放する必要がある。
describe('key chord press', () => {
  // 【補足】不明なキー "Bogus" で press が失敗したら、Bogus → Control の逆順で keyup することを確認する。
  it('releases every modifier when a chord token is rejected', async () => {
    const keyboard = {
      up: vi.fn(async (_key: string) => undefined),
      press: vi.fn(async (_chord: string) => {
        throw new Error('Unknown key: "Bogus"');
      }),
    };
    const page = { keyboard } as unknown as Page;
    await expect(pressKeyChord(page, ['Control', 'Bogus'])).rejects.toThrow(
      'Unknown key',
    );
    expect(keyboard.press).toHaveBeenCalledExactlyOnceWith('Control+Bogus');
    expect(keyboard.up.mock.calls).toEqual([['Bogus'], ['Control']]);
  });

  // 【補足】修飾キー以外（"a"）も押下済みとして解放対象になることを確認する。
  it('releases a held non-modifier token when a later chord token is rejected', async () => {
    const keyboard = {
      up: vi.fn(async (_key: string) => undefined),
      press: vi.fn(async (_chord: string) => {
        throw new Error('Unknown key: "Bogus"');
      }),
    };
    const page = { keyboard } as unknown as Page;
    await expect(
      pressKeyChord(page, ['Control', 'a', 'Bogus']),
    ).rejects.toThrow('Unknown key');
    expect(keyboard.up.mock.calls).toEqual([['Bogus'], ['a'], ['Control']]);
  });

  // 【補足】配列要素 1 つに '+' が埋め込まれていても（"Control+Alt+Del"）、呼び出し側の配列ではなく
  // Playwright 自身が分割するトークン（chordTokens の結果）を基準に解放することを確認する。
  it('releases the tokens Playwright derives when one element embeds a separator', async () => {
    const keyboard = {
      up: vi.fn(async (_key: string) => undefined),
      press: vi.fn(async (_chord: string) => {
        throw new Error('Unknown key: "Del"');
      }),
    };
    const page = { keyboard } as unknown as Page;
    await expect(pressKeyChord(page, ['Control+Alt+Del'])).rejects.toThrow(
      'Unknown key',
    );
    expect(keyboard.press).toHaveBeenCalledExactlyOnceWith('Control+Alt+Del');
    expect(keyboard.up.mock.calls).toEqual([['Del'], ['Alt'], ['Control']]);
  });

  // 【補足】単独の '+' は区切りではなくリテラルの「+ キー」として扱われる（Playwright と同じ規則）。
  // 連結結果は "Control+++Bogus" となり、解放対象は Bogus, +, Control の 3 つになる。
  it('treats a standalone separator as the literal plus key, as Playwright does', async () => {
    const keyboard = {
      up: vi.fn(async (_key: string) => undefined),
      press: vi.fn(async (_chord: string) => {
        throw new Error('Unknown key: "Bogus"');
      }),
    };
    const page = { keyboard } as unknown as Page;
    await expect(
      pressKeyChord(page, ['Control', '+', 'Bogus']),
    ).rejects.toThrow('Unknown key');
    expect(keyboard.press).toHaveBeenCalledExactlyOnceWith('Control+++Bogus');
    expect(keyboard.up.mock.calls).toEqual([['Bogus'], ['+'], ['Control']]);
  });

  // 【補足】成功時は press 自体がキーを押して離すので、追加の keyup は一切呼ばれないことを確認する。
  it('leaves the keyboard untouched after a successful chord', async () => {
    const keyboard = {
      up: vi.fn(async (_key: string) => undefined),
      press: vi.fn(async (_chord: string) => undefined),
    };
    const page = { keyboard } as unknown as Page;
    await pressKeyChord(page, ['Control', 'a']);
    expect(keyboard.press).toHaveBeenCalledExactlyOnceWith('Control+a');
    expect(keyboard.up).not.toHaveBeenCalled();
  });
});

// 【補足】selectOptions（<select> の選択値を Playwright の selectOption 引数形式へ変換）を検証する。
describe('select option values', () => {
  // 【補足】Playwright は文字列と記述子の混在配列を受け付けないため、混在時は文字列を { value } に揃える。
  it('normalizes a mixed string/descriptor array for Playwright', () => {
    expect(selectOptions(['a', { label: 'B' }])).toEqual([
      { value: 'a' },
      { label: 'B' },
    ]);
  });

  // 【補足】全要素が同じ種類の配列や単一値は、変換せずそのままの形で渡されることを確認する。
  it('keeps homogeneous arrays in their compact form', () => {
    expect(selectOptions(['a', 'b'])).toEqual(['a', 'b']);
    expect(selectOptions([{ value: 'a' }, { index: 2 }])).toEqual([
      { value: 'a' },
      { index: 2 },
    ]);
    expect(selectOptions('a')).toBe('a');
    expect(selectOptions({ index: 2 })).toEqual({ index: 2 });
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Locator, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import type { TabState } from './runtime-state.js';
import { snapshotRefLocator, snapshotTab } from './snapshot.js';

// 【補足】このファイルの役割: snapshot.ts の snapshotTab()（ページの AI 向けアクセシビリティ
// スナップショット取得）と snapshotRefLocator()（スナップショット中の [ref=e12] 等から
// Playwright の Locator を引く）の単体テスト。Playwright の Page / Locator は fakePage() /
// fakeLocator() の偽物で置き換え、ariaSnapshot が返すテキストを自由に与えて検証する。
// 主な検証観点: (1) Playwright の出力を加工せずそのまま返す、(2) 20,000 文字の上限で切り詰める、
// (3) 現在のスナップショットに含まれ、かつ実在する ref だけを解決する。

describe('Playwright AI snapshots', () => {
  // 【補足】ariaSnapshot を mode: 'ai' で呼び、iframe 内の ref（f1e2 のような接頭辞付き）も含めて
  // 文字列をそのまま返すこと。
  it('returns Playwright refs and preserves iframe refs', async () => {
    const raw = [
      '- generic [ref=e1]:',
      '  - button "Save" [ref=e2]',
      '  - iframe [ref=e3]:',
      '    - button "Inside" [ref=f1e2]',
    ].join('\n');
    const fixture = fakePage(raw);

    await expect(snapshotTab(tab(fixture.page))).resolves.toBe(raw);
    expect(fixture.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai' });
  });

  // 【補足】ロール・引用符付きキー・リンクの /url 子要素・[cursor=pointer] マーカー・
  // ノードのように見えるページ本文など、様々な形式の行を一切書き換えずに返すこと
  // （独自パースで誤変換しないことの確認）。
  it.each([
    {
      name: 'roles and static content without cursor markers',
      lines: [
        '- generic [ref=e1]:',
        '  - gridcell "Acme Corp" [ref=e2]',
        '  - cell "Native Cell" [ref=e3]',
        '  - heading "Title" [level=1] [ref=e4]',
        '  - paragraph [ref=e5]: Static paragraph',
      ],
    },
    {
      name: 'quoted keys, link properties, and child containers',
      lines: [
        '- generic [ref=e1]:',
        `  - 'button "Cart: 3 items" [ref=e2]'`,
        '  - link "Docs" [ref=e3]:',
        '    - /url: /docs/intro',
        '  - link "Plain" [ref=e4]:',
        '    - generic [ref=e5]',
      ],
    },
    {
      name: 'nested nodes with and without pointer cursor markers',
      lines: [
        '- generic "pointer container" [ref=e1] [cursor=pointer]:',
        '  - img "Nested Image" [ref=e2]',
        `- 'generic "Total: 3 items" [ref=e3] [cursor=pointer]'`,
        `- 'generic "Total: 4 items" [ref=e4] [cursor=pointer]':`,
        '  - text: Details',
      ],
    },
    {
      name: 'page text containing node-like syntax',
      lines: [
        '- generic [ref=e1]:',
        '  - text: "[cursor=pointer] Click here to continue [ref=e7]"',
        `  - 'paragraph "Sponsored: [cursor=pointer]" [ref=e3]'`,
        '  - paragraph "Sponsored [cursor=pointer]" [ref=e4]',
        '  - text: |-',
        '      - button "This is page text, not a node"',
        '  - button "Real save" [ref=e2]',
      ],
    },
  ])('preserves $name verbatim', async ({ lines }) => {
    const raw = lines.join('\n');
    const fixture = fakePage(raw);

    await expect(snapshotTab(tab(fixture.page))).resolves.toBe(raw);
  });

  // 【補足】1 行が予算（20,000 文字）を超えても、その行だけを切り詰めて後続の ref 行は残し、
  // 切り詰めた旨の注記を付け、全体が上限以内に収まること。
  it('keeps later refs when one snapshot line exceeds the budget', async () => {
    const fixture = fakePage(
      [`- text: ${'x'.repeat(25_000)}`, '- button "Save" [ref=e2]'].join('\n'),
    );

    const result = await snapshotTab(tab(fixture.page));

    expect(result).toContain('- button "Save" [ref=e2]');
    expect(result).toContain('[truncated: snapshot exceeded 20000 characters]');
    expect(result.length).toBeLessThanOrEqual(20_000);
  });

  // 【補足】行数が多い場合も固定の内部上限（20,000 文字）が適用されること。
  it('applies the fixed internal snapshot budget', async () => {
    const fixture = fakePage(`${'- button [ref=e1]\n'.repeat(2_000)}tail`);

    const result = await snapshotTab(tab(fixture.page));

    expect(result.length).toBeLessThanOrEqual(20_000);
    expect(result).toContain('[truncated: snapshot exceeded 20000 characters]');
  });

  // 【補足】snapshotRefLocator は 'aria-ref=<ref>' セレクタで Locator を作る。iframe 内 ref は解決でき、
  // スナップショットには出たが現在要素が無い ref（count()=0）や、そもそも出ていない ref は
  // INVALID_LOCATOR で拒否されること。
  it('uses only current Playwright aria refs', async () => {
    const fixture = fakePage(
      [
        '- button "Save" [ref=e1]',
        '- iframe [ref=e2]:',
        '  - button "Inside" [ref=f1e2]',
        '- button "Gone" [ref=e9]',
      ].join('\n'),
      {
        missing: new Set(['e9']),
      },
    );
    const state = tab(fixture.page);
    await snapshotTab(state);

    await expect(snapshotRefLocator(state, 'f1e2')).resolves.toBe(
      fixture.locators.get('f1e2')?.value,
    );
    // Emitted by the snapshot but matching no element right now.
    // スナップショットには出力されたが、現時点ではどの要素にも一致しない ref。
    await expect(snapshotRefLocator(state, 'e9')).rejects.toMatchObject({
      code: 'INVALID_LOCATOR',
    });
    await expect(snapshotRefLocator(state, 'n1')).rejects.toMatchObject({
      code: 'INVALID_LOCATOR',
    });
  });

  it('rejects a ref that only an earlier snapshot emitted', async () => {
    const fixture = fakePage('- button "Save" [ref=e1]');
    const state = tab(fixture.page);
    await snapshotTab(state);
    await expect(snapshotRefLocator(state, 'e1')).resolves.toBe(
      fixture.locators.get('e1')?.value,
    );

    // A cross-document navigation restarts Playwright's ref numbering, so
    // the same ref string can now belong to a different element; the old
    // snapshot's refs must stop resolving.
    // 別文書へのナビゲーションで Playwright の ref 番号は振り直されるため、同じ ref 文字列が
    // 今は別の要素を指しているかもしれない。古いスナップショットの ref は解決できなくならなければならない。
    // 【補足】最新のスナップショットに含まれる ref の集合だけが有効、という仕様の検証。
    fixture.ariaSnapshot.mockResolvedValue('- link "Docs" [ref=e2]');
    await snapshotTab(state);

    await expect(snapshotRefLocator(state, 'e1')).rejects.toMatchObject({
      code: 'INVALID_LOCATOR',
    });
    await expect(snapshotRefLocator(state, 'e2')).resolves.toBe(
      fixture.locators.get('e2')?.value,
    );
  });
});

// 【補足】テストに必要な page だけを持つ TabState を作る。`as unknown as` は無関係な型への
// 強制キャスト（TypeScript ではいったん unknown を経由しないと互換性のない型に変換できない）。
function tab(page: Page): TabState {
  return { page } as unknown as TabState;
}

// 【補足】Playwright Page の偽物。ariaSnapshot() は与えた文字列を返し、locator() は ref ごとに
// fakeLocator をキャッシュして返す（同じ ref なら同一オブジェクトになり toBe で比較できる）。
function fakePage(
  snapshot: string,
  options: {
    missing?: ReadonlySet<string>;
  } = {},
): {
  page: Page;
  ariaSnapshot: ReturnType<typeof vi.fn>;
  locators: Map<string, ReturnType<typeof fakeLocator>>;
} {
  const ariaSnapshot = vi.fn(async () => snapshot);
  const locators = new Map<string, ReturnType<typeof fakeLocator>>();
  const methods = {
    ariaSnapshot,
    locator: vi.fn((selector: string) => {
      const ref = selector.replace('aria-ref=', '');
      let locator = locators.get(ref);
      if (locator === undefined) {
        locator = fakeLocator(ref, options);
        locators.set(ref, locator);
      }
      return locator.value;
    }),
  };
  return {
    page: methods as unknown as Page,
    ariaSnapshot,
    locators,
  };
}

// 【補足】Playwright Locator の偽物。options.missing に含まれる ref は count() が 0（要素なし）を返す。
// boxes / rootSnapshot は型上の引数だが、このファイルでは使われていない。
function fakeLocator(
  ref: string,
  options: {
    boxes?: ReadonlyMap<
      string,
      { x: number; y: number; width: number; height: number }
    >;
    missing?: ReadonlySet<string>;
    rootSnapshot?: string;
  },
): {
  value: Locator;
  ariaSnapshot: ReturnType<typeof vi.fn>;
} {
  const ariaSnapshot = vi.fn(async () => '');
  const methods = {
    ariaSnapshot,
    count: vi.fn(async () => (options.missing?.has(ref) ? 0 : 1)),
  };
  return { value: methods as unknown as Locator, ariaSnapshot };
}

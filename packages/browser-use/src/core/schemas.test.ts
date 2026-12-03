/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import { commandSchemas, locatorStepsSchema } from './schemas.js';
import { MAX_SCREENSHOT_PIXELS } from './screenshot-budget.js';

// 【補足】このファイルの役割: src/core/schemas.ts の zod スキーマ（モデルが書いたコードから届く
// ブラウザー操作コマンドの引数検証）の単体テスト。commandSchemas は
// src/playwright/playwright-runtime.ts の dispatch がコマンド実行前に parse する。
// 主な観点:
//   - 再帰的なロケーター手順（and/or/filter has/hasNot）の入れ子を 32 段・32 手順に制限できること、
//     かつ同じスキーマで 2 回 parse しても性能劣化・ハングしないこと（Zod 4 のメモ化問題の回帰テスト）
//   - マッチャー文字列・正規表現フラグ・タイムアウト・入力長・スクリーンショット寸法などの境界値
//   - ランタイム内部専用のオプションをモデルに公開しないこと（コマンド契約の最小化）

// 【補足】ロケーター手順（locatorStepsSchema）の再帰構造の検証。
describe('recursive locator plans', () => {
  // 【補足】nested(levels) は「button を探す手順 + 1 段深い入れ子」を levels 段積み上げた計画を作る。
  // 各入れ子種別で、32 段は合格・33 段や 1000 段は不合格になること（深さ制限）、
  // 入れ子の無い平坦な手順も 32 個までは合格・33 個は不合格になること（幅制限）を確認する。
  it.each(['and', 'or', 'has', 'hasNot'])(
    'bounds %s nesting while preserving 32 levels and flat breadth',
    (kind) => {
      const nested = (levels: number): unknown[] => {
        let steps: unknown[] = [{ kind: 'locator', selector: 'button' }];
        for (let level = 1; level < levels; level++) {
          steps = [
            { kind: 'locator', selector: 'button' },
            kind === 'has' || kind === 'hasNot'
              ? { kind: 'filter', [kind]: steps }
              : { kind, steps },
          ];
        }
        return steps;
      };
      expect(locatorStepsSchema.safeParse(nested(32)).success).toBe(true);
      expect(locatorStepsSchema.safeParse(nested(33)).success).toBe(false);
      expect(locatorStepsSchema.safeParse(nested(1_000)).success).toBe(false);
      expect(
        locatorStepsSchema.safeParse(Array(32).fill({ kind: 'first' })).success,
      ).toBe(true);
      expect(
        locatorStepsSchema.safeParse(Array(33).fill({ kind: 'first' })).success,
      ).toBe(false);
    },
  );

  // 【補足】葉が不正（selector の無い locator）で 16 段入れ子の and/or 計画を、ヒープ上限 1GB の
  // 別プロセスで検証し、メモリを使い果たさずに「不合格」と判定できることを確認する。
  // 【推測】不正な入れ子の検証でエラー情報や試行が組み合わせ爆発的に膨らむ退行を検出するため、
  // 子プロセスに閉じ込めてメモリとタイムアウト（15 秒）を制限している。
  // `--import tsx` は TypeScript のソース（schemas.ts）を直接 import するためのローダー指定。
  it('rejects deeply nested invalid plans within a bounded process', () => {
    const probe = spawnSync(
      process.execPath,
      [
        // The cap bounds the probe's own allocations; it must also clear the
        // tsx loader's startup footprint, which alone exceeds 512MB on some
        // hosts.
        // この上限はプローブ自身のメモリ確保を抑えるためのもの。同時に、tsx ローダーの起動時の
        // 使用量（環境によってはそれだけで 512MB を超える）も上回っていなければならない。
        '--max-old-space-size=1024',
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          import { locatorStepsSchema } from ${JSON.stringify(new URL('./schemas.ts', import.meta.url).href)};
          for (const kind of ['and', 'or']) {
            let node = { kind: 'locator' };
            for (let depth = 0; depth < 16; depth++) {
              node = { kind, steps: [node] };
            }
            assert.equal(locatorStepsSchema.safeParse([node]).success, false);
          }
          console.log('rejected');
        `,
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(probe.error).toBeUndefined();
    expect(probe.status).toBe(0);
    expect(probe.stdout.trim()).toBe('rejected');
  }, 20_000);

  // The child process carries the hard timeout: at the unfixed baseline the
  // second parse of the shared module-level schema blocks synchronously, which
  // a vitest timeout cannot interrupt. spawnSync kills it, so this test fails
  // fast instead of turning the suite into a hang.
  //
  // 日本語
  // ハードなタイムアウトは子プロセス側に持たせる: 修正前の状態では、モジュールレベルで共有している
  // スキーマの 2 回目の parse が同期的に固まってしまい、vitest のタイムアウトでは中断できない。
  // spawnSync ならそれを kill できるので、このテストはスイート全体をハングさせずに素早く失敗する。
  // 【補足】4 種の入れ子それぞれで 32 段の計画を 2 回 parse し、2 回とも合格・結果が同一・33 段は不合格であること、
  // さらに正規表現マッチャーへの exact 指定や未知キー（extra）が不合格になることを確認する。
  // stderr が空であることも検証し、警告すら出ないことを求めている。
  it('parses the same 32-level plan twice through every recursive branch', () => {
    const probe = spawnSync(
      process.execPath,
      [
        '--max-old-space-size=1024',
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          import { locatorStepsSchema } from ${JSON.stringify(new URL('./schemas.ts', import.meta.url).href)};
          const plan = (levels, kind) => {
            let steps = [{ kind: 'locator', selector: 'button' }];
            for (let level = 1; level < levels; level++) {
              steps = [
                { kind: 'locator', selector: 'button' },
                kind === 'has' || kind === 'hasNot'
                  ? { kind: 'filter', [kind]: steps }
                  : { kind, steps },
              ];
            }
            return steps;
          };
          for (const kind of ['and', 'or', 'has', 'hasNot']) {
            const payload = plan(32, kind);
            const first = locatorStepsSchema.safeParse(payload);
            assert.equal(first.success, true);
            const second = locatorStepsSchema.safeParse(payload);
            assert.equal(second.success, true);
            assert.deepEqual(second.data, first.data);
            assert.equal(locatorStepsSchema.safeParse(plan(33, kind)).success, false);
          }
          assert.equal(
            locatorStepsSchema.safeParse([
              { kind: 'getByText', text: { regex: 'Save' }, exact: true },
            ]).success,
            false,
          );
          assert.equal(
            locatorStepsSchema.safeParse([
              { kind: 'locator', selector: 'button', extra: true },
            ]).success,
            false,
          );
          console.log('stable');
        `,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(probe.error).toBeUndefined();
    expect(probe.status).toBe(0);
    expect(probe.stderr).toBe('');
    expect(probe.stdout.trim()).toBe('stable');
  }, 15_000);

  // 【補足】and/or/filter を組み合わせた正当な計画は parse 後もそのままの形で返ること、
  // および入れ子の内側の葉でも .strict()（未知キー禁止）が効いていることを確認する。
  it('preserves nested combinations and strict leaf validation', () => {
    const steps = [
      { kind: 'locator', selector: 'button' },
      {
        kind: 'and',
        steps: [
          { kind: 'getByRole', role: 'button' },
          { kind: 'or', steps: [{ kind: 'getByText', text: 'Save' }] },
        ],
      },
      {
        kind: 'filter',
        has: [{ kind: 'locator', selector: 'span' }],
        hasNot: [{ kind: 'getByText', text: 'Disabled' }],
      },
    ];
    expect(locatorStepsSchema.parse(steps)).toEqual(steps);
    expect(
      locatorStepsSchema.safeParse([
        {
          kind: 'or',
          steps: [{ kind: 'locator', selector: 'button', extra: true }],
        },
      ]).success,
    ).toBe(false);
  });
});

// 【補足】getByText / getByRole などのマッチャー（文字列または { regex, flags }）の検証。
describe('locator matcher text', () => {
  // 【補足】空文字列や空の正規表現は不合格（何にでも一致してしまうため）、通常の文字列・正規表現は合格であること。
  it('rejects empty matcher text and empty regex sources', () => {
    for (const text of ['', { regex: '' }]) {
      expect(
        locatorStepsSchema.safeParse([{ kind: 'getByText', text }]).success,
      ).toBe(false);
    }
    expect(
      locatorStepsSchema.safeParse([{ kind: 'getByText', text: 'Save' }])
        .success,
    ).toBe(true);
    expect(
      locatorStepsSchema.safeParse([
        { kind: 'getByText', text: { regex: 'Save|Cancel' } },
      ]).success,
    ).toBe(true);
  });

  // 【補足】exact: true（完全一致）は文字列マッチャーとだけ組み合わせられ、正規表現マッチャーとの組み合わせは
  // 意味が矛盾するので不合格になること（getByText と getByRole の name の両方で確認）。
  it('rejects exact matching against a regex matcher', () => {
    expect(
      locatorStepsSchema.safeParse([
        { kind: 'getByText', text: { regex: 'save' }, exact: true },
      ]).success,
    ).toBe(false);
    expect(
      locatorStepsSchema.safeParse([
        {
          kind: 'getByRole',
          role: 'button',
          name: { regex: 'save' },
          exact: true,
        },
      ]).success,
    ).toBe(false);
    expect(
      locatorStepsSchema.safeParse([
        { kind: 'getByText', text: 'Save', exact: true },
      ]).success,
    ).toBe(true);
  });
});

describe('locator matcher flags', () => {
  // 【補足】状態を持たないフラグ（i/m/s など）は合格、lastIndex を持ち越す g（global）・y（sticky）を含むフラグは不合格であること。
  // Playwright は 1 つの RegExp を要素走査中に使い回すため、g/y があると一致を黙って取りこぼす。
  it('accepts stateless flags and rejects stateful g/y flags', () => {
    expect(
      locatorStepsSchema.safeParse([
        { kind: 'getByText', text: { regex: 'Save|Cancel', flags: 'ims' } },
      ]).success,
    ).toBe(true);
    for (const flags of ['g', 'y', 'gi', 'iy']) {
      expect(
        locatorStepsSchema.safeParse([
          { kind: 'getByText', text: { regex: 'Save', flags } },
        ]).success,
      ).toBe(false);
    }
  });
});

// 【補足】個々のコマンドスキーマ（commandSchemas['...']）の境界値と契約を検証する。
describe('browser command schemas', () => {
  // 【補足】待機を伴う各コマンドの timeoutMs は「正の整数かつ 120 秒以下」で省略可能であること:
  // 0・負数・120001 は不合格、未指定・1・1000・120000 は合格。
  it.each([
    ['locator.click', { steps: [{ kind: 'locator', selector: 'button' }] }],
    [
      'locator.waitFor',
      { steps: [{ kind: 'locator', selector: 'button' }], state: 'visible' },
    ],
    ['playwright.evaluate', { script: 'return 1;' }],
    ['playwright.waitForURL', { url: 'https://example.com/' }],
    ['playwright.waitForEvent', { event: 'filechooser' }],
  ] as const)(
    'requires a positive operation timeout for %s',
    (method, args) => {
      for (const timeoutMs of [0, -1, 120_001]) {
        expect(
          commandSchemas[method].safeParse({
            tabId: 'tab-1',
            ...args,
            timeoutMs,
          }).success,
        ).toBe(false);
      }
      for (const timeoutMs of [undefined, 1, 1_000, 120_000]) {
        expect(
          commandSchemas[method].safeParse({
            tabId: 'tab-1',
            ...args,
            timeoutMs,
          }).success,
        ).toBe(true);
      }
    },
  );

  // 【補足】playwright.waitForTimeout（単純な待機）だけは 0ms を許可し、負数と 120 秒超は不合格であること。
  it('preserves a zero delay without allowing negative or excessive delays', () => {
    for (const timeoutMs of [0, 1, 120_000]) {
      expect(
        commandSchemas['playwright.waitForTimeout'].safeParse({
          tabId: 'tab-1',
          timeoutMs,
        }).success,
      ).toBe(true);
    }
    for (const timeoutMs of [-1, 120_001]) {
      expect(
        commandSchemas['playwright.waitForTimeout'].safeParse({
          tabId: 'tab-1',
          timeoutMs,
        }).success,
      ).toBe(false);
    }
  });

  // 【補足】座標指定のクリック（cua.click）はマウスボタン番号 1〜5（Codex の CUA 仕様に合わせた形）を受け付け、6 は不合格。
  // locator.click には 'back' のような CUA 固有のボタン指定を許さないことも確認する。
  it('accepts the five coordinate CUA mouse buttons from Codex', () => {
    const base = { tabId: 'tab-1', x: 1, y: 1 };

    for (const button of [1, 2, 3, 4, 5]) {
      expect(
        commandSchemas['cua.click'].safeParse({ ...base, button }).success,
      ).toBe(true);
    }
    expect(
      commandSchemas['cua.click'].safeParse({ ...base, button: 6 }).success,
    ).toBe(false);
    expect(
      commandSchemas['locator.click'].safeParse({
        tabId: 'tab-1',
        steps: [{ kind: 'locator', selector: 'button' }],
        button: 'back',
      }).success,
    ).toBe(false);
  });

  // 【補足】locator.type（1 文字ずつ入力し、1 文字ごとに CDP 往復が発生）は 120 秒の上限内に打ち切れる
  // 60000 文字までに制限され、一括で値を設定する locator.fill はより長い値（100000 文字）も許すことを確認する。
  it('caps locator.type at the length its per-character budget can deliver', () => {
    const steps = [{ kind: 'locator', selector: '#field' }];
    expect(
      commandSchemas['locator.type'].safeParse({
        tabId: 'tab-1',
        steps,
        value: 'a'.repeat(60_000),
      }).success,
    ).toBe(true);
    expect(
      commandSchemas['locator.type'].safeParse({
        tabId: 'tab-1',
        steps,
        value: 'a'.repeat(60_001),
      }).success,
    ).toBe(false);
    // fill sets the value atomically and keeps the larger budget.
    // fill は値を一度にまとめて設定するので、より大きな上限のままでよい。
    expect(
      commandSchemas['locator.fill'].safeParse({
        tabId: 'tab-1',
        steps,
        value: 'a'.repeat(100_000),
      }).success,
    ).toBe(true);
  });

  // 【補足】dom_cua.click の node_id は Playwright の AI 向けスナップショットが付ける参照形式
  // （'e12'、フレーム付きの 'f1e3'）だけを受け付け、独自形式（'n12'）やパス形式（'e1/e2'）は不合格であること。
  it('accepts Playwright AI snapshot refs only', () => {
    for (const nodeId of ['e12', 'f1e3']) {
      expect(
        commandSchemas['dom_cua.click'].safeParse({
          tabId: 'tab-1',
          node_id: nodeId,
        }).success,
      ).toBe(true);
    }
    for (const nodeId of ['n12', 'n7/n3', 'e1/e2']) {
      expect(
        commandSchemas['dom_cua.click'].safeParse({
          tabId: 'tab-1',
          node_id: nodeId,
        }).success,
      ).toBe(false);
    }
  });

  // 【補足】dom_cua.type は「現在のフォーカス位置に入力する」設計なので node_id を受け付けない（指定すると不合格）。
  // 一方 dom_cua.scroll は node_id を省略（ページ全体）しても指定（要素内）してもよいことを確認する。
  it('keeps DOM CUA typing focus-based and scrolling optionally targeted', () => {
    expect(
      commandSchemas['dom_cua.type'].safeParse({
        tabId: 'tab-1',
        text: 'hello',
      }).success,
    ).toBe(true);
    expect(
      commandSchemas['dom_cua.type'].safeParse({
        tabId: 'tab-1',
        node_id: 'e1',
        text: 'hello',
      }).success,
    ).toBe(false);
    for (const node_id of [undefined, 'e1']) {
      expect(
        commandSchemas['dom_cua.scroll'].safeParse({
          tabId: 'tab-1',
          ...(node_id === undefined ? {} : { node_id }),
          x: 0,
          y: 100,
        }).success,
      ).toBe(true);
    }
  });

  // 【補足】ランタイム内部でしか使わない制御オプション（maxChars、force、scale、clear）はモデル向けの
  // コマンド契約に含めず不合格にすること、および内部専用・廃止済みのコマンド名がスキーマ表に存在しないことを確認する。
  // `'x' in obj` はオブジェクトがそのキーを持つかを調べる JS の演算子。
  it('keeps runtime-only controls out of the model command contract', () => {
    expect(
      commandSchemas['playwright.domSnapshot'].safeParse({
        tabId: 'tab-1',
        maxChars: 1_000,
      }).success,
    ).toBe(false);
    expect(
      commandSchemas['dom_cua.click'].safeParse({
        tabId: 'tab-1',
        node_id: 'e1',
        force: true,
      }).success,
    ).toBe(false);
    expect(
      commandSchemas['tab.screenshot'].safeParse({
        tabId: 'tab-1',
        scale: 2,
      }).success,
    ).toBe(false);
    expect(
      commandSchemas['dev.logs'].safeParse({
        tabId: 'tab-1',
        clear: true,
      }).success,
    ).toBe(false);
    expect('dom_cua.screenshot' in commandSchemas).toBe(false);
    expect('locator.setInputFiles' in commandSchemas).toBe(false);
    expect('dev.network' in commandSchemas).toBe(false);
    expect('download.path' in commandSchemas).toBe(false);
    expect(
      commandSchemas['locator.downloadMedia'].safeParse({
        tabId: 'tab-1',
        steps: [{ kind: 'locator', selector: 'img' }],
        timeoutMs: 1_000,
      }).success,
    ).toBe(true);
  });

  // 【補足】.refine()（zod の独自条件チェック）で書かれた追加条件をそれぞれ検証し、正当な形まで拒否していないことも確かめる:
  //   - tab.screenshot: clip と fullPage: true の併用は不可、clip の面積は MAX_SCREENSHOT_PIXELS まで
  //   - locator.selectOption: 空オブジェクトの選択肢は不可、{ index } と文字列の混在は可
  //   - browser.user.history: 空白だけの検索語や日付として解釈できない from/to は不可、
  //     ISO 文字列と Date オブジェクトは可
  it('enforces every refine predicate without over-rejecting legal shapes', () => {
    const screenshot = commandSchemas['tab.screenshot'];
    const width = 2_048;
    const height = MAX_SCREENSHOT_PIXELS / width;
    const clip = { x: 0, y: 0, width, height };
    expect(
      screenshot.safeParse({ tabId: 'tab-1', clip, fullPage: true }).success,
    ).toBe(false);
    expect(
      screenshot.safeParse({
        tabId: 'tab-1',
        clip: { ...clip, height: height + 1 },
      }).success,
    ).toBe(false);
    expect(screenshot.safeParse({ tabId: 'tab-1', clip }).success).toBe(true);
    expect(
      screenshot.safeParse({ tabId: 'tab-1', clip, fullPage: false }).success,
    ).toBe(true);
    expect(
      screenshot.safeParse({ tabId: 'tab-1', fullPage: true }).success,
    ).toBe(true);

    const selectOption = commandSchemas['locator.selectOption'];
    const steps = [{ kind: 'locator', selector: 'select' }];
    for (const value of [{}, [{}]]) {
      expect(
        selectOption.safeParse({ tabId: 'tab-1', steps, value }).success,
      ).toBe(false);
    }
    expect(
      selectOption.safeParse({
        tabId: 'tab-1',
        steps,
        value: [{ index: 0 }, 'b'],
      }).success,
    ).toBe(true);

    const history = commandSchemas['browser.user.history'];
    expect(
      history.safeParse({ browserId: 'b-1', options: { queries: [' '] } })
        .success,
    ).toBe(false);
    for (const bound of ['from', 'to']) {
      expect(
        history.safeParse({
          browserId: 'b-1',
          options: { [bound]: 'not-a-date' },
        }).success,
      ).toBe(false);
    }
    expect(
      history.safeParse({
        browserId: 'b-1',
        options: {
          queries: ['qwen'],
          from: '2026-01-01T00:00:00Z',
          to: new Date('2026-02-01T00:00:00Z'),
        },
      }).success,
    ).toBe(true);
  });
});

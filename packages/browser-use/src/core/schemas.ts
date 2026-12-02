/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK からランタイムへ送られる各コマンド（'tab.goto',
// 'locator.click' など）の引数を検証する zod スキーマを定義する。
// commandSchemas はコマンド名 → スキーマの対応表で、src/playwright/playwright-runtime.ts の
// dispatch がコマンド実行前に parse し、失敗すると errors.ts の invalidArguments() で
// INVALID_ARGUMENT に変換する。モデルが書いたコードからの入力を信用せず、型・長さ・範囲・
// 余分なキー（.strict()）をすべて検査するのが目的。
// 【補足】zod は実行時にデータを検証するライブラリ。Java の Bean Validation に近いが、
// スキーマから TypeScript の型も導出できる点が異なる。
import { z } from 'zod';

import {
  FINALIZE_TAB_STATUSES,
  SNAPSHOT_REF_PATTERN,
  type LocatorStep,
} from './primitives.js';
import {
  MAX_SCREENSHOT_EDGE,
  MAX_SCREENSHOT_PIXELS,
} from './screenshot-budget.js';

// 【補足】以下は複数コマンドで共有する部品スキーマ。timeoutMs は最大 120 秒、
// matcher は文字列または { regex, flags }（primitives.ts の LocatorMatcher に対応）。
const id = z.string().min(1).max(200);
const timeoutMs = z.number().int().positive().max(120_000);
const waitUntil = z.enum(['commit', 'domcontentloaded', 'load', 'networkidle']);
const loadState = z.enum(['domcontentloaded', 'load', 'networkidle']);
const matcher = z.union([
  z.string().min(1).max(20_000),
  z
    .object({
      regex: z.string().min(1).max(20_000),
      flags: z
        .string()
        // Playwright compiles one RegExp per locator matcher and reuses it
        // across the element walk; g and y carry lastIndex between elements
        // and silently skip matches.
        // Playwright はロケーターのマッチャーごとに RegExp を 1 つだけコンパイルし、要素を
        // 走査する間ずっと使い回す。g / y フラグは要素間で lastIndex を持ち越してしまい、
        // 一致を黙って取りこぼすため禁止する。
        .regex(/^[dimsuv]*$/, 'Locator matcher flags must not include g or y')
        .optional(),
    })
    .strict(),
]);

// 【補足】LocatorStep 1 手順分のスキーマを生成する。filter の has/hasNot や and/or は
// 入れ子の手順配列を持つ再帰構造なので、depth を 1 ずつ増やして自分自身を呼ぶ。
// depth が 32 を超えたら z.never()（どんな値も不合格）を返し、入れ子の深さを 32 段に制限する
// （悪意ある深い入れ子によるスタック溢れや検証コストの増大を防ぐ）。
function locatorStepSchema(depth: number): z.ZodType<LocatorStep> {
  if (depth > 32) return z.never();
  // Build the depth chain eagerly. A z.lazy() edge here leaves the shared
  // nested-steps branch unresolved after the first parse, and Zod 4's
  // recursive-schema memoizer then re-walks that shared subgraph on every
  // later parse, multiplying by the four branches that embed it.
  //
  // 日本語
  // 深さごとのスキーマの連鎖を先に（eager に）組み立てる。ここで z.lazy() の辺を使うと、
  // 共有している入れ子手順の分岐が最初の parse 後も未解決のまま残り、Zod 4 の再帰スキーマ用
  // メモ化機構がその共有部分グラフを以後の parse のたびに再走査してしまう。しかもそれを
  // 埋め込む 4 つの分岐（has / hasNot / and / or）の数だけ倍増する。
  const nestedSteps = z
    .array(locatorStepSchema(depth + 1))
    .min(1)
    .max(32);
  // 【補足】discriminatedUnion は kind プロパティの値で分岐先のスキーマを選ぶユニオン。
  // 各オブジェクトの .strict() は未知のキーがあれば不合格にする。
  const step = z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('locator'),
        selector: z.string().min(1).max(20_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal('frame'),
        selector: z.string().min(1).max(20_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal('getByRole'),
        role: z.string().min(1).max(100),
        name: matcher.optional(),
        exact: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('getByText'),
        text: matcher,
        exact: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('getByLabel'),
        text: matcher,
        exact: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('getByPlaceholder'),
        text: matcher,
        exact: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('getByTestId'),
        testId: z.string().max(20_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal('filter'),
        hasText: matcher.optional(),
        hasNotText: matcher.optional(),
        has: nestedSteps.optional(),
        hasNot: nestedSteps.optional(),
        visible: z.boolean().optional(),
      })
      .strict(),
    z.object({ kind: z.literal('first') }).strict(),
    z.object({ kind: z.literal('last') }).strict(),
    z
      .object({
        kind: z.literal('nth'),
        index: z.number().int().min(-10_000).max(10_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal('and'),
        steps: nestedSteps,
      })
      .strict(),
    z
      .object({
        kind: z.literal('or'),
        steps: nestedSteps,
      })
      .strict(),
  ]);
  // 【補足】superRefine は型チェック後に追加の独自検証を行うフック。
  // ここでは「exact: true と正規表現マッチャーの組み合わせ」を拒否する。
  return step.superRefine((value, ctx) => {
    if (
      (value.kind === 'getByRole' ||
        value.kind === 'getByText' ||
        value.kind === 'getByLabel' ||
        value.kind === 'getByPlaceholder') &&
      value.exact === true
    ) {
      const text = value.kind === 'getByRole' ? value.name : value.text;
      // Playwright silently drops exact for a regex matcher, so the gate
      // must reject the pair instead of certifying an unanchored match.
      // Playwright は正規表現マッチャーに対する exact を黙って無視するため、アンカーなしの
      // 一致を「完全一致」と保証してしまわないよう、この組み合わせ自体を拒否する。
      if (typeof text === 'object') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'exact matching requires a plain string, not a regex',
        });
      }
    }
  });
}

// 【補足】ロケーター手順の配列（1〜32 手順）。locator.* コマンドの steps 引数で使う。
export const locatorStepsSchema = z.array(locatorStepSchema(1)).min(1).max(32);

const browserArgs = z.object({ browserId: id }).strict();
const userTabInfo = z
  .object({
    id,
    title: z.string().max(20_000).nullable().optional(),
    url: z.string().max(20_000).nullable().optional(),
    lastOpened: z.string().max(200).optional(),
    tabGroup: z.string().max(1_000).optional(),
  })
  .strict();
const historyQuery = z
  .string()
  .max(1_000)
  .refine(
    (value) => value.trim() !== '',
    'History query terms must not be empty',
  );
// 【補足】履歴の from / to は文字列（Date.parse 可能な形式）か Date オブジェクトを受け付ける。
const historyTimestamp = z
  .union([z.string().max(200), z.date()])
  .refine((value) => {
    const timestamp =
      value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(timestamp);
  }, 'History timestamps must be valid dates');
const historyOptions = z
  .object({
    limit: z.number().int().positive().max(500).optional(),
    queries: z.array(historyQuery).min(1).max(20).optional(),
    from: historyTimestamp.optional(),
    to: historyTimestamp.optional(),
  })
  .strict();
const tabArgs = z.object({ tabId: id }).strict();
// 【補足】locator.* コマンド共通のフィールド。各スキーマでスプレッド構文 `...locatorFields`
// により展開して再利用する（Java の継承ではなくオブジェクトの合成で共通化している）。
const locatorFields = {
  tabId: id,
  steps: locatorStepsSchema,
} as const;
const locatorArgs = z.object(locatorFields).strict();
const locatorTimeoutArgs = z
  .object({ ...locatorFields, timeoutMs: timeoutMs.optional() })
  .strict();

const navigationOptions = {
  waitUntil: waitUntil.optional(),
  timeoutMs: timeoutMs.optional(),
};

const locatorActionOptions = {
  timeoutMs: timeoutMs.optional(),
};

// 【補足】clip（撮影範囲）は 1 辺と総ピクセル数の上限（screenshot-budget.ts）を引数検証の
// 段階でも確認し、撮影前に早期に弾く。
const screenshotClip = z
  .object({
    x: z.number().finite().nonnegative(),
    y: z.number().finite().nonnegative(),
    width: z.number().finite().positive().max(MAX_SCREENSHOT_EDGE),
    height: z.number().finite().positive().max(MAX_SCREENSHOT_EDGE),
  })
  .strict()
  .refine((value) => value.width * value.height <= MAX_SCREENSHOT_PIXELS, {
    message: `Screenshot clip must not exceed ${MAX_SCREENSHOT_PIXELS} pixels`,
  });

const selectOptionDescriptor = z
  .object({
    index: z.number().int().nonnegative().max(100_000).optional(),
    label: z.string().max(20_000).optional(),
    value: z.string().max(20_000).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.index !== undefined ||
      value.label !== undefined ||
      value.value !== undefined,
    {
      message: 'A select option descriptor must include index, label, or value',
    },
  );
const selectOption = z.union([z.string().max(20_000), selectOptionDescriptor]);
const mouseButtonName = z.enum(['left', 'middle', 'right']);
const modifierNames = z
  .array(z.enum(['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift']))
  .max(4);
const scrollDelta = z.number().finite().min(-100_000).max(100_000);
const coordinate = z.number().finite().nonnegative().max(100_000);
const coordinatePoint = z.object({ x: coordinate, y: coordinate }).strict();
const keyNames = z.array(z.string().min(1).max(100)).min(1).max(32);
const optionalKeyNames = z.array(z.string().min(1).max(100)).max(8).optional();
// 【補足】dom_cua の node_id は DOM スナップショットの参照 ID（"e12" / "f1e3" 形式）に限る。
// evaluate で送るスクリプトは最大 512,000 文字。
const domNodeId = z.string().regex(SNAPSHOT_REF_PATTERN);
const evaluateScript = z.string().min(1).max(512_000);
const pageEvaluateArgs = z
  .object({
    tabId: id,
    script: evaluateScript,
    timeoutMs: timeoutMs.optional(),
  })
  .strict();
const locatorEvaluateArgs = z
  .object({
    ...locatorFields,
    script: evaluateScript,
    timeoutMs: timeoutMs.optional(),
  })
  .strict();

// 【補足】コマンド名 → 引数スキーマの対応表。キーの接頭辞でグループ分けされる:
// browsers.* / browser.*（ブラウザ・ユーザータブ）、tabs.*（タブ管理）、tab.*（ナビゲーション・
// スクリーンショット・ダイアログ）、cua.*（座標ベース操作）、dom_cua.*（スナップショットの
// ノード ID ベース操作）、playwright.*（待機・評価）、locator.*（セマンティックロケーター操作）。
// 末尾の `as const satisfies Record<...>` は「リテラル型を保ったまま、全値が zod スキーマで
// あることだけをコンパイル時に確認する」TS 4.9 以降の構文。
export const commandSchemas = {
  'browsers.list': z.object({}).strict(),
  'browsers.get': z.object({ id }).strict(),
  'browser.documentation': browserArgs,
  'browser.nameSession': z
    .object({ browserId: id, name: z.string().min(1).max(200) })
    .strict(),
  'browser.user.openTabs': browserArgs,
  'browser.user.claimTab': z
    .object({ browserId: id, tab: z.union([id, userTabInfo]) })
    .strict(),
  'browser.user.history': z
    .object({ browserId: id, options: historyOptions.optional() })
    .strict(),

  'tabs.new': browserArgs,
  'tabs.list': browserArgs,
  'tabs.get': z.object({ browserId: id, tabId: id }).strict(),
  'tabs.selected': browserArgs,
  'tabs.finalize': z
    .object({
      browserId: id,
      keep: z
        .array(
          z
            .object({
              tabId: id,
              status: z.enum(FINALIZE_TAB_STATUSES),
            })
            .strict(),
        )
        .max(100)
        .optional(),
    })
    .strict(),

  'tab.goto': z
    .object({
      tabId: id,
      url: z.string().min(1).max(20_000),
    })
    .strict(),
  'tab.url': tabArgs,
  'tab.title': tabArgs,
  'tab.back': tabArgs,
  'tab.forward': tabArgs,
  'tab.reload': tabArgs,
  'tab.close': tabArgs,
  'tab.screenshot': z
    .object({
      tabId: id,
      clip: screenshotClip.optional(),
      fullPage: z.boolean().optional(),
    })
    .strict()
    .refine((value) => value.clip === undefined || value.fullPage !== true, {
      message: 'Screenshot clip and fullPage cannot be used together',
    }),

  'cua.click': z
    .object({
      tabId: id,
      x: coordinate,
      y: coordinate,
      button: z.number().int().min(1).max(5).optional(),
      keypress: optionalKeyNames,
    })
    .strict(),
  'cua.double_click': z
    .object({
      tabId: id,
      x: coordinate,
      y: coordinate,
      keypress: optionalKeyNames,
    })
    .strict(),
  'cua.drag': z
    .object({
      tabId: id,
      path: z.array(coordinatePoint).min(2).max(512),
      keys: optionalKeyNames,
    })
    .strict(),
  'cua.keypress': z.object({ tabId: id, keys: keyNames }).strict(),
  'cua.move': z
    .object({ tabId: id, x: coordinate, y: coordinate, keys: optionalKeyNames })
    .strict(),
  'cua.scroll': z
    .object({
      tabId: id,
      x: coordinate,
      y: coordinate,
      scrollX: scrollDelta,
      scrollY: scrollDelta,
      keypress: optionalKeyNames,
    })
    .strict(),
  'cua.type': z.object({ tabId: id, text: z.string().max(1_000_000) }).strict(),
  'dom_cua.get_visible_dom': tabArgs,
  'dom_cua.click': z
    .object({
      tabId: id,
      node_id: domNodeId,
    })
    .strict(),
  'dom_cua.double_click': z
    .object({
      tabId: id,
      node_id: domNodeId,
    })
    .strict(),
  'dom_cua.type': z
    .object({
      tabId: id,
      text: z.string().max(1_000_000),
    })
    .strict(),
  'dom_cua.keypress': z
    .object({
      tabId: id,
      keys: keyNames,
    })
    .strict(),
  'dom_cua.scroll': z
    .object({
      tabId: id,
      node_id: domNodeId.optional(),
      x: scrollDelta,
      y: scrollDelta,
    })
    .strict(),

  'tab.getJsDialog': tabArgs,
  'tab.dialog.accept': z
    .object({
      tabId: id,
      dialogId: id,
      promptText: z.string().max(20_000).optional(),
    })
    .strict(),
  'tab.dialog.dismiss': z.object({ tabId: id, dialogId: id }).strict(),
  'dev.logs': z
    .object({
      tabId: id,
      filter: z.string().max(1_000).optional(),
      levels: z
        .array(z.enum(['debug', 'info', 'log', 'warn', 'warning', 'error']))
        .max(6)
        .optional(),
      limit: z.number().int().min(1).max(1_000).optional(),
    })
    .strict(),
  'playwright.domSnapshot': tabArgs,
  'playwright.evaluate': pageEvaluateArgs,
  'playwright.waitForEvent': z
    .object({
      tabId: id,
      event: z.enum(['download', 'filechooser']),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'fileChooser.setFiles': z
    .object({
      tabId: id,
      chooserId: id,
      files: z.array(z.string().min(1).max(4_096)).min(1).max(50),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'playwright.waitForURL': z
    .object({
      tabId: id,
      url: z.string().min(1).max(20_000),
      ...navigationOptions,
    })
    .strict(),
  'playwright.expectNavigation.begin': z
    .object({
      tabId: id,
      url: z.string().min(1).max(20_000).optional(),
      waitUntil: loadState.optional(),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'playwright.expectNavigation.wait': z
    .object({ tabId: id, waiterId: id })
    .strict(),
  'playwright.expectNavigation.cancel': z
    .object({ tabId: id, waiterId: id })
    .strict(),
  'playwright.waitForLoadState': z
    .object({
      tabId: id,
      state: loadState.optional(),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'playwright.waitForTimeout': z
    .object({
      tabId: id,
      timeoutMs: z.number().int().nonnegative().max(120_000),
    })
    .strict(),

  'locator.count': locatorArgs,
  'locator.evaluate': locatorEvaluateArgs,
  'locator.evaluateAll': locatorEvaluateArgs,
  'locator.allTextContents': locatorTimeoutArgs,
  'locator.innerText': locatorTimeoutArgs,
  'locator.textContent': locatorTimeoutArgs,
  'locator.getAttribute': z
    .object({
      ...locatorFields,
      name: z.string().min(1).max(1_000),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'locator.isEnabled': locatorArgs,
  'locator.isVisible': locatorArgs,
  'locator.click': z
    .object({
      ...locatorFields,
      button: mouseButtonName.optional(),
      modifiers: modifierNames.optional(),
      force: z.boolean().optional(),
      ...locatorActionOptions,
    })
    .strict(),
  'locator.dblclick': z
    .object({
      ...locatorFields,
      button: mouseButtonName.optional(),
      modifiers: modifierNames.optional(),
      force: z.boolean().optional(),
      ...locatorActionOptions,
    })
    .strict(),
  'locator.downloadMedia': locatorTimeoutArgs,
  'locator.fill': z
    .object({
      ...locatorFields,
      value: z.string().max(1_000_000),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'locator.type': z
    .object({
      ...locatorFields,
      // pressSequentially pays a CDP round trip per character, so past this
      // length the per-character budget cannot fit inside the 120s ceiling
      // and typing would abort mid-string; fill has no per-character cost.
      // pressSequentially は 1 文字ごとに CDP の往復が発生するため、この長さを超えると
      // 1 文字あたりの時間予算が 120 秒の上限に収まらず、入力が文字列の途中で中断されてしまう。
      // fill には 1 文字ごとのコストがない。
      value: z.string().max(60_000),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'locator.press': z
    .object({
      ...locatorFields,
      value: z.string().min(1).max(200),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'locator.selectOption': z
    .object({
      ...locatorFields,
      value: z.union([selectOption, z.array(selectOption).min(1).max(1_000)]),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
  'locator.check': z
    .object({
      ...locatorFields,
      force: z.boolean().optional(),
      ...locatorActionOptions,
    })
    .strict(),
  'locator.uncheck': z
    .object({
      ...locatorFields,
      force: z.boolean().optional(),
      ...locatorActionOptions,
    })
    .strict(),
  'locator.setChecked': z
    .object({
      ...locatorFields,
      checked: z.boolean(),
      force: z.boolean().optional(),
      ...locatorActionOptions,
    })
    .strict(),
  'locator.waitFor': z
    .object({
      ...locatorFields,
      state: z.enum(['attached', 'detached', 'visible', 'hidden']),
      timeoutMs: timeoutMs.optional(),
    })
    .strict(),
} as const satisfies Record<string, z.ZodTypeAny>;

// 【補足】サポートするコマンド名の文字列リテラルのユニオン型（'browsers.list' | 'tab.goto' | ...）。
// `keyof typeof X` は値 X の型からキー集合を取り出す TS 特有の型演算。
export type SupportedCommand = keyof typeof commandSchemas;

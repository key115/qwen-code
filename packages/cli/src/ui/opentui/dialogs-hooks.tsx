/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI /hooks: a read-only browser over the hooks this session can run,
 * moving from events to matchers to hooks to one hook's details, like the
 * ink HooksManagementDialog. The rows come from core `buildHooksListing`, so
 * they carry the registry's real enabled state and include the hooks skills,
 * `/goal` and the SDK registered for this session.
 *
 * 日本語
 * OpenTUI 版 /hooks: このセッションで実行され得るフックを閲覧する読み取り専用ブラウザー。
 * ink の HooksManagementDialog と同様に、イベント → マッチャー → フック → 1 つのフックの詳細、と
 * 段階的に掘り下げていく。行データは core の `buildHooksListing` から得るので、レジストリ上の
 * 実際の有効/無効状態を反映し、スキル・`/goal`・SDK がこのセッション用に登録したフックも含まれる。
 */

// 【補足】このファイルの役割:
//  - フック（hooks: ツール実行前後などのイベントで設定済みのコマンド/HTTP/プロンプト等を走らせる仕組み）の
//    一覧を 4 段階（events / matchers / handlers / detail）で閲覧する OpenTuiHooksDialog を提供する。
//  - 段階遷移や表示文言を決める純粋関数（openHookEvent / previousHooksDialogView / hookDetailFields 等）も
//    export し、dialogs-hooks.test.tsx から単体テストされる。
//  - 主な利用元: opentui-dialog-mount.tsx（<OpenTuiHooksDialog> をマウント）。
//  - データ源: packages/core/src/hooks/hooks-listing.ts の buildHooksListing(config)。
//  - 編集機能は無く、追加・変更は settings.json を直接編集するよう案内するだけ。

import { useMemo, useRef, useState } from 'react';
import wrapAnsi from 'wrap-ansi';
import type { ScrollBoxRenderable } from '@opentui/core';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  HookType,
  type HookEventName,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  buildHooksListing,
  type HooksListing,
  type HooksListingDisabledReason,
  type HooksListingRow,
} from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import { isLegacyMillisecondHookTimeout } from '@qwen-code/qwen-code-core/hooks/hook-timeout.js';
import type { LoadedSettings } from '../../config/settings.js';
import { t } from '../../i18n/index.js';
import {
  DISPLAY_HOOK_EVENTS,
  getHookShortDescription,
  supportsMatchers,
} from '../components/hooks/constants.js';
import { normalizeMatcher } from '../components/hooks/matcherGrouping.js';
import { formatSourceLabel } from '../components/hooks/sourceLabels.js';
import { toOriginalKey } from './key-map.js';
import {
  DialogFrame,
  DialogSelect,
  FooterHint,
  dialogContentWidth,
  useDialogSelect,
  type DialogListItem,
} from './dialogs-shared.js';
import {
  chromeRows,
  regionListWindow,
  scrollDialogLayout,
  wrappedRows,
} from './dialogs-core.js';

import { clampDialogHeight } from '../utils/layoutUtils.js';
import {
  clipToWidth,
  getCachedStringWidth,
  sanitizeTerminalLine,
  truncateToWidth,
} from '../utils/textUtils.js';
import { readHooksEnabled } from './dialogs-misc.js';
import { C } from './theme.js';

// 【補足】MAX_ROWS: 一覧/本文の最大表示行数。DETAIL_LABEL_WIDTH: 詳細画面のラベル列の幅（桁数）。
const MAX_ROWS = 12;
const DETAIL_LABEL_WIDTH = 18;

// 【補足】長い文字列を指定幅で折り返し（wrapAnsi, hard: true で単語途中でも折る）、
// 1 行ずつ別々の <text height={1}> として並べる表示用コンポーネント。詳細画面や空表示のスクロール本文で使う。
function DetailText({
  value,
  width,
  dim = false,
  bold = false,
}: {
  value: string;
  width: number;
  dim?: boolean;
  bold?: boolean;
}) {
  // （下の JSX 内コメントの訳）物理行を分けておくと、ネイティブの複数行 Text がスクロール時に
  // 末尾を失う問題を避けられる。
  return (
    <box width={width} flexDirection="column" flexShrink={0}>
      {/* Separate physical rows avoid native multiline Text losing its tail when scrolled. */}
      {wrapAnsi(value, width, { hard: true, trim: false })
        .split('\n')
        .map((line, index) => (
          <text
            key={index}
            height={1}
            flexShrink={0}
            fg={dim ? C.dim : C.text}
            attributes={bold ? 1 : 0}
          >
            {line}
          </text>
        ))}
    </box>
  );
}

// 【補足】ダイアログの現在の画面（段階）を表す判別可能ユニオン型（discriminated union）。
// `step` の値で型が絞り込まれ、step ごとに持つフィールドが違う（Java の sealed interface + record に近い）。
//  - events: イベント一覧 / matchers: あるイベントのマッチャー一覧
//  - handlers: フック一覧（matcher 未指定ならイベント全体）/ detail: index 番目のフックの詳細
export type HooksDialogView =
  | { step: 'events' }
  | { step: 'matchers'; event: HookEventName }
  | { step: 'handlers'; event: HookEventName; matcher?: string }
  | { step: 'detail'; event: HookEventName; matcher?: string; index: number };

export interface HookEventSummary {
  event: HookEventName;
  count: number;
  description: string;
}

export interface HookMatcherSummary {
  matcher: string;
  count: number;
}

// 【補足】表示対象の全イベント（DISPLAY_HOOK_EVENTS の順）について、登録フック数と短い説明をまとめる。
// フックが 0 件のイベントも一覧に残す（件数表示を省くだけ）。
export function summarizeHookEvents(
  rows: readonly HooksListingRow[],
): HookEventSummary[] {
  return DISPLAY_HOOK_EVENTS.map((event) => ({
    event,
    count: rows.filter((row) => row.eventName === event).length,
    description: getHookShortDescription(event),
  }));
}

/**
 * Matcher groups of one event, in the order they first appear. （1 つのイベントのマッチャーごとのグループ。最初に現れた順）
 * 【補足】Map は挿入順を保持するので、出現順のまま件数を集計できる。normalizeMatcher で
 * 空や未指定のマッチャーを共通の表記にそろえてからグループ化している。
 */
export function summarizeHookMatchers(
  rows: readonly HooksListingRow[],
  event: HookEventName,
): HookMatcherSummary[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.eventName !== event) continue;
    const matcher = normalizeMatcher(row.matcher);
    counts.set(matcher, (counts.get(matcher) ?? 0) + 1);
  }
  return [...counts].map(([matcher, count]) => ({ matcher, count }));
}

/** The hooks under an event, narrowed to one matcher group when given. （イベント配下のフック。matcher 指定時はそのグループに絞る） */
export function selectHookRows(
  rows: readonly HooksListingRow[],
  event: HookEventName,
  matcher?: string,
): HooksListingRow[] {
  return rows.filter(
    (row) =>
      row.eventName === event &&
      (matcher === undefined || normalizeMatcher(row.matcher) === matcher),
  );
}

/** Enter on an event: events without matcher support skip the matcher step. （イベント上で Enter: マッチャー非対応のイベントはマッチャー段階を飛ばしてフック一覧へ進む） */
export function openHookEvent(event: HookEventName): HooksDialogView {
  return supportsMatchers(event)
    ? { step: 'matchers', event }
    : { step: 'handlers', event };
}

/**
 * Esc walks back one step; undefined means close the dialog. （Esc で 1 段階戻る。undefined はダイアログを閉じる意味）
 * 【補足】handlers から戻るとき、matcher 未指定（＝マッチャー段階を飛ばして来た）なら events へ戻る。
 * default 節の `const exhaustive: never = view` は網羅性チェックのイディオムで、
 * 新しい step を追加して case を書き忘れるとコンパイルエラーになる。
 */
export function previousHooksDialogView(
  view: HooksDialogView,
): HooksDialogView | undefined {
  switch (view.step) {
    case 'events':
      return undefined;
    case 'matchers':
      return { step: 'events' };
    case 'handlers':
      return view.matcher === undefined
        ? { step: 'events' }
        : { step: 'matchers', event: view.event };
    case 'detail':
      return { step: 'handlers', event: view.event, matcher: view.matcher };
    default: {
      const exhaustive: never = view;
      void exhaustive;
      return undefined;
    }
  }
}

// 【補足】セッション全体でフックが動かない理由があれば、タイトル下に黄色で出す警告文を返す。
// 優先順位は safe モード > bare モード > disableAllHooks 設定。どれでもなければ undefined（表示なし）。
export function hooksBannerText(listing: HooksListing): string | undefined {
  if (listing.safeMode) {
    return t('Safe mode is on, so no hooks run in this session.');
  }
  if (listing.bareMode) {
    return t('Bare mode is on, so no hooks run in this session.');
  }
  if (listing.allDisabled) {
    return t('All hooks are disabled by the disableAllHooks setting.');
  }
  return undefined;
}

/**
 * Timeout with its unit: function hooks count milliseconds, command hooks
 * still read 1000 or more as legacy milliseconds, everything else seconds.
 *
 * 日本語
 * 単位付きのタイムアウト表示: function フックはミリ秒、command フックは 1000 以上を旧形式の
 * ミリ秒として解釈し、それ以外はすべて秒。
 * 【補足】判定は packages/core/src/hooks/hook-timeout.ts の isLegacyMillisecondHookTimeout と同じ基準。
 * 例: command フックで 30 → "30 s"、5000 → "5000 ms"。
 */
export function formatHookTimeout(row: HooksListingRow): string {
  const timeout = row.timeout;
  if (typeof timeout !== 'number') return String(timeout);
  if (row.hookType === HookType.Function) return `${timeout} ms`;
  if (
    row.hookType === HookType.Command &&
    isLegacyMillisecondHookTimeout(timeout)
  ) {
    return `${timeout} ms`;
  }
  return `${timeout} s`;
}

// 【補足】詳細画面で「実行内容」を示すラベルをフック種別に応じて変える（HTTP は URL、prompt はプロンプト、他はコマンド）。
function literalLabel(hookType: HookType): string {
  switch (hookType) {
    case HookType.Http:
      return t('URL:');
    case HookType.Prompt:
      return t('Prompt:');
    default:
      return t('Command:');
  }
}

/** The Status value for a row: enabled, or disabled with the reason. （行の Status 値: enabled、または理由付きの disabled） */
export function hookStatusText(row: HooksListingRow): string {
  if (row.enabled) return t('enabled');
  return row.disabledReason
    ? disabledReasonText(row.disabledReason)
    : t('disabled');
}

// 【補足】無効化理由コード（core 側で判定）を表示文言に変換する。
// untrusted = フォルダー未信頼、pendingApproval = ユーザー未承認、rejected = 承認拒否、
// registryDisabled = このセッション中だけオフにされたもの。
function disabledReasonText(reason: HooksListingDisabledReason): string {
  switch (reason) {
    case 'bareMode':
      return t('disabled (bare mode)');
    case 'safeMode':
      return t('disabled (safe mode)');
    case 'allHooksDisabled':
      return t('disabled (disableAllHooks)');
    case 'untrusted':
      return t('disabled (folder not trusted)');
    case 'pendingApproval':
      return t('disabled (not approved)');
    case 'rejected':
      return t('disabled (rejected)');
    case 'registryDisabled':
      return t('disabled (turned off for this session)');
    default: {
      const exhaustive: never = reason;
      void exhaustive;
      return t('disabled');
    }
  }
}

// 【補足】詳細画面に並べる「ラベル, 値」の組（タプル配列）を作る。値があるものだけを順に追加する。
// `[label: string, value: string]` は名前付きタプル型で、実体は長さ 2 の配列。
// `.filter((option): option is string => ...)` は型ガード付きの filter で、
// 結果の型を (string | undefined)[] から string[] に絞り込む。
export function hookDetailFields(
  row: HooksListingRow,
): Array<[label: string, value: string]> {
  const fields: Array<[string, string]> = [[t('Event:'), row.eventName]];
  if (supportsMatchers(row.eventName)) {
    fields.push([t('Matcher:'), normalizeMatcher(row.matcher)]);
  }
  fields.push([t('Type:'), row.hookType]);
  fields.push([t('Source:'), formatSourceLabel(row.source)]);
  fields.push([t('Status:'), hookStatusText(row)]);
  if (row.name) fields.push([t('Name:'), row.name]);
  if (row.description) fields.push([t('Desc:'), row.description]);
  if (row.commandText !== undefined) {
    fields.push([literalLabel(row.hookType), row.commandText]);
  }
  if (row.timeout !== undefined) {
    fields.push([t('Timeout:'), formatHookTimeout(row)]);
  }
  if (row.statusMessage) {
    fields.push([t('Status message:'), row.statusMessage]);
  }
  if (row.condition) fields.push([t('Condition:'), row.condition]);
  const options = [
    row.runsInBackground ? t('runs in background') : undefined,
    row.runsOnce ? t('runs once') : undefined,
    row.sequential ? t('sequential') : undefined,
  ].filter((option): option is string => option !== undefined);
  if (options.length > 0) fields.push([t('Options:'), options.join(', ')]);
  if (row.skillRoot) fields.push([t('Skill:'), row.skillRoot]);
  return fields;
}

function hookCountLabel(count: number): string {
  return count === 1
    ? t('{{count}} hook', { count: String(count) })
    : t('{{count}} hooks', { count: String(count) });
}

// 【補足】config が無い場合（テストや初期化前）に使う空の一覧。disableAllHooks 設定だけは反映する。
function emptyListing(settings: LoadedSettings): HooksListing {
  return {
    rows: [],
    allDisabled: !readHooksEnabled(undefined, settings),
    safeMode: false,
    bareMode: false,
  };
}

export interface OpenTuiHooksDialogProps {
  config?: Config;
  settings: LoadedSettings;
  onClose: () => void;
  /** Optional line under the title, for a status such as a reload. （タイトル下に出す任意の行。再読み込みなどの状態表示用） */
  notice?: string;
  /** The popup region's row budget; every list step windows from it. （ポップアップ領域の行予算。各一覧段階はここから表示範囲を決める） */
  availableTerminalHeight?: number;
}

// 【補足】/hooks ダイアログ本体。処理の流れ:
//  1. buildHooksListing で一覧のスナップショットを作り、view（現在の段階）を state で持つ。
//  2. 各段階の一覧データ（イベント / マッチャー / フック行）を useMemo で導出する。
//  3. タイトル・注記・バナー・フッターの折り返し行数を測って枠（chrome）の行数を求め、
//     scrollDialogLayout / regionListWindow で一覧の表示行数を決める（低い端末でも枠がはみ出さない）。
//  4. 段階ごとに useDialogSelect を用意し、focused で現在の段階のものだけがキー入力に反応する。
//  5. Esc は previousHooksDialogView で 1 段階戻り、最上位なら onClose。
export function OpenTuiHooksDialog({
  config,
  settings,
  onClose,
  notice,
  availableTerminalHeight,
}: OpenTuiHooksDialogProps) {
  // A snapshot for the life of the dialog: it remounts on every open.
  // ダイアログ表示中は固定のスナップショット: 開くたびに再マウントされるので、それで最新になる。
  const listing = useMemo(
    () => (config ? buildHooksListing(config) : emptyListing(settings)),
    [config, settings],
  );
  const [view, setView] = useState<HooksDialogView>({ step: 'events' });

  const events = useMemo(
    () => summarizeHookEvents(listing.rows),
    [listing.rows],
  );
  const eventItems = useMemo<Array<DialogListItem<HookEventName>>>(
    () =>
      events.map((summary) => ({ key: summary.event, value: summary.event })),
    [events],
  );

  // 【補足】matcherEvent / handlerEvent は、現在の段階に応じて「どのイベントを表示中か」を取り出したもの。
  // 該当段階でなければ undefined にし、その段階の一覧は空配列になる（無駄な計算をしない）。
  const matcherEvent = view.step === 'matchers' ? view.event : undefined;
  const matchers = useMemo(
    () =>
      matcherEvent === undefined
        ? []
        : summarizeHookMatchers(listing.rows, matcherEvent),
    [listing.rows, matcherEvent],
  );
  const matcherItems = useMemo<Array<DialogListItem<string>>>(
    () =>
      matchers.map((group) => ({ key: group.matcher, value: group.matcher })),
    [matchers],
  );

  const handlerEvent =
    view.step === 'handlers' || view.step === 'detail' ? view.event : undefined;
  const handlerMatcher =
    view.step === 'handlers' || view.step === 'detail'
      ? view.matcher
      : undefined;
  const handlerRows = useMemo(
    () =>
      handlerEvent === undefined
        ? []
        : selectHookRows(listing.rows, handlerEvent, handlerMatcher),
    [listing.rows, handlerEvent, handlerMatcher],
  );
  // 【補足】フック一覧の項目値は handlerRows 内の添字（number）。detail 段階ではこの添字で行を引く。
  const handlerItems = useMemo<Array<DialogListItem<number>>>(
    () => handlerRows.map((_, index) => ({ key: String(index), value: index })),
    [handlerRows],
  );

  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const noticeRows = notice
    ? notice
        .split('\n')
        .reduce((rows, line) => rows + wrappedRows(line, contentWidth), 0)
    : 0;
  const banner = hooksBannerText(listing);
  const bannerRows = banner ? 1 + wrappedRows(banner, contentWidth) : 0;
  // The events step's read-only note wraps (95 columns at full width), so it
  // is charged by the row, like the notice and the banner.
  // events 段階の「読み取り専用です」という注記は折り返す（全幅で 95 桁）ので、
  // notice やバナーと同様に実際の行数で計上する。
  const eventsNoteRows = wrappedRows(
    t(
      'This menu is read-only. To add or modify hooks, edit settings.json directly or ask Qwen Code.',
    ),
    contentWidth,
  );
  // Every chrome text run is measured at the content width instead of
  // charged a flat row: the header's count, the step titles and — in the
  // handlers step — the user-supplied matcher all wrap on narrow terminals,
  // and a flat constant pays for one row where two paint.
  // 枠内のテキストはすべて、固定の 1 行として数えずに内容幅で測る。ヘッダーの件数、各段階の
  // タイトル、そして handlers 段階ではユーザーが設定したマッチャー文字列も、狭い端末では折り返す。
  // 固定値だと、実際は 2 行描かれるところを 1 行分しか確保しないことになる。
  const total = listing.rows.length;
  const countText =
    total === 1
      ? t('{{count}} hook configured', { count: String(total) })
      : t('{{count}} hooks configured', { count: String(total) });
  const headerRows = wrappedRows(`${t('Hooks')} · ${countText}`, contentWidth);
  const matchersHeaderRows =
    matcherEvent === undefined
      ? 1
      : wrappedRows(`${matcherEvent} - ${t('Matchers')}`, contentWidth);
  const handlersHeaderRows =
    handlerEvent === undefined
      ? 2
      : wrappedRows(
          handlerMatcher === undefined
            ? handlerEvent
            : `${handlerEvent} - ${t('Matcher:')} ${sanitizeTerminalLine(handlerMatcher)}`,
          contentWidth,
        ) + wrappedRows(getHookShortDescription(handlerEvent), contentWidth);
  // The rows no run can wrap into: the frame (4), the body's margin row (1),
  // the list's margin row (1) and the footer hint's margin (1). The footer
  // hint is charged the rows it wraps into at the content width, like the
  // header, the notice and the banner.
  // 折り返し得ない行: 枠 (4)、本文の余白行 (1)、一覧の余白行 (1)、フッターのヒントの余白 (1)。
  // フッターのヒント自体は、ヘッダー・notice・バナーと同様に内容幅で折り返した行数で計上する。
  // 【補足】この 4+1+1+1=7 が下の listChrome の fixed: 7。detail 段階は一覧の余白が無いので fixed: 6。
  const footerText =
    view.step === 'events'
      ? t('Enter to select · Esc to cancel')
      : view.step === 'detail'
        ? t('Esc to go back')
        : t('Enter to select · Esc to go back');
  const listChrome = (measuredRows: number) => ({
    fixed: 7,
    runs: [{ text: footerText, width: contentWidth }],
    measuredRows,
  });
  const eventsChrome = listChrome(
    headerRows + noticeRows + bannerRows + eventsNoteRows,
  );
  const matchersChrome = listChrome(
    headerRows + matchersHeaderRows + noticeRows + bannerRows,
  );
  const handlersChrome = listChrome(
    headerRows + handlersHeaderRows + noticeRows + bannerRows,
  );
  const detailChrome = {
    ...listChrome(headerRows + noticeRows + bannerRows),
    fixed: 6,
  };
  // 【補足】detail 段階でも index の行が存在しない（一覧が変わった等）場合は handlers 画面を描くので、
  // その場合は handlers の枠行数を使う（下の switch の描画分岐と一致させている）。
  const currentChrome =
    view.step === 'events'
      ? eventsChrome
      : view.step === 'matchers'
        ? matchersChrome
        : view.step === 'handlers' ||
            (view.step === 'detail' && !handlerRows[view.index])
          ? handlersChrome
          : detailChrome;
  const bodyLayout = scrollDialogLayout(
    regionHeight,
    chromeRows(currentChrome),
    MAX_ROWS,
  );
  // 【補足】一覧の表示行数を計算する。compact（領域が枠を払えないほど低い）ときは、
  // 枠線分（2 行、枠線も無ければ 0）だけを差し引く。`typeof eventsChrome` は値から型を取り出す構文。
  const windowFor = (chrome: typeof eventsChrome, count: number) =>
    regionListWindow(
      regionHeight,
      bodyLayout.compact ? { fixed: bodyLayout.border ? 2 : 0 } : chrome,
      count,
      MAX_ROWS,
    );
  const eventsWindow = windowFor(eventsChrome, eventItems.length);
  const matchersWindow = windowFor(matchersChrome, matcherItems.length);
  const handlersWindow = windowFor(handlersChrome, handlerItems.length);
  // 【補足】空表示や詳細画面のスクロールボックスへの参照。存在するとき ↑↓/PageUp 等でスクロールさせる。
  const bodyScroll = useRef<ScrollBoxRenderable>(null);
  // Every list row is charged one physical row in the windows above, so each
  // label's runs clip to the columns the row actually owns: the content width
  // minus DialogSelect's indicator and number columns.
  // 上の表示範囲計算では一覧の各行を物理 1 行として数えているので、各ラベルの文字列は
  // その行が実際に使える桁数（内容幅 − DialogSelect の選択マーカー列と番号列）で切り詰める。
  // 【補足】折り返して 2 行になると行数計算が狂うため、折り返さず切り詰めるのが重要。
  const labelBudget = (itemCount: number) =>
    Math.max(0, contentWidth - 4 - String(itemCount).length);
  // 【補足】段階ごとの選択リスト。resyncKey が変わる（別イベント/別マッチャーを開く）と
  // カーソル位置がリセットされる。onSelect で view を次の段階へ進める。
  const eventSelect = useDialogSelect({
    items: eventItems,
    focused: view.step === 'events',
    maxItemsToShow: eventsWindow.maxItemsToShow,
    onSelect: (event) => setView(openHookEvent(event)),
  });
  const matcherSelect = useDialogSelect({
    items: matcherItems,
    focused: view.step === 'matchers',
    resyncKey: `matchers:${matcherEvent ?? ''}`,
    maxItemsToShow: matchersWindow.maxItemsToShow,
    onSelect: (matcher) => {
      if (matcherEvent !== undefined) {
        setView({ step: 'handlers', event: matcherEvent, matcher });
      }
    },
  });
  const handlerSelect = useDialogSelect({
    items: handlerItems,
    focused: view.step === 'handlers',
    resyncKey: `handlers:${handlerEvent ?? ''}:${handlerMatcher ?? ''}`,
    maxItemsToShow: handlersWindow.maxItemsToShow,
    onSelect: (index) => {
      if (handlerEvent !== undefined) {
        setView({
          step: 'detail',
          event: handlerEvent,
          matcher: handlerMatcher,
          index,
        });
      }
    },
  });

  // 【補足】ダイアログ全体のキー処理。スクロールボックスが表示中ならスクロール操作を受け付け、
  // Esc なら 1 段階戻る（最上位なら閉じる）。一覧のカーソル移動は useDialogSelect 側が担当する。
  useKeyboard((key) => {
    const name = toOriginalKey(key).name;
    if (bodyScroll.current) {
      const scroll = bodyScroll.current;
      if (name === 'up') scroll.scrollBy(-1);
      if (name === 'down') scroll.scrollBy(1);
      if (name === 'pageup') scroll.scrollBy(-bodyLayout.bodyRows);
      if (name === 'pagedown') scroll.scrollBy(bodyLayout.bodyRows);
      if (name === 'home') scroll.scrollTo(0);
      if (name === 'end') scroll.scrollTo(scroll.scrollHeight);
    }
    if (name !== 'escape') return;
    const previous = previousHooksDialogView(view);
    if (previous) {
      setView(previous);
    } else {
      onClose();
    }
  });

  // 【補足】マウスホイール用のハンドラーを作る高階関数（関数を返す関数）。
  // wheel(select, length) が (direction) => {...} を返し、ハイライト位置を 0〜length-1 に収めて 1 つ動かす。
  const wheel =
    (
      select: {
        activeIndexRef: Readonly<{ current: number }>;
        highlightIndex: (index: number) => void;
      },
      length: number,
    ) =>
    (direction: 'up' | 'down') =>
      select.highlightIndex(
        Math.max(
          0,
          Math.min(
            length - 1,
            select.activeIndexRef.current + (direction === 'down' ? 1 : -1),
          ),
        ),
      );

  // 【補足】events 段階の描画。各行は「イベント名 (件数)  説明」で、使える桁数（budget）から
  // 前の部分の表示幅（getCachedStringWidth: 全角を 2 桁と数える）を引きながら順に切り詰める。
  const renderEvents = () => (
    <box flexDirection="column">
      {!bodyLayout.compact ? (
        <text fg={C.dim}>
          {t(
            'This menu is read-only. To add or modify hooks, edit settings.json directly or ask Qwen Code.',
          )}
        </text>
      ) : null}
      <box marginTop={bodyLayout.compact ? 0 : 1} flexDirection="column">
        <DialogSelect
          items={eventItems}
          activeIndex={eventSelect.activeIndex}
          scrollOffset={eventSelect.scrollOffset}
          maxItemsToShow={eventsWindow.maxItemsToShow}
          showScrollArrows={eventsWindow.showScrollArrows}
          focused={view.step === 'events'}
          onHover={eventSelect.highlightIndex}
          onWheel={wheel(eventSelect, eventItems.length)}
          onSelectIndex={eventSelect.selectIndex}
          renderLabel={(item, context) => {
            const summary = events.find((entry) => entry.event === item.value);
            const budget = labelBudget(eventItems.length);
            const nameRun = clipToWidth(item.value, budget);
            const countRun =
              summary && summary.count > 0
                ? clipToWidth(
                    ` (${summary.count})`,
                    Math.max(0, budget - getCachedStringWidth(nameRun)),
                  )
                : '';
            const descriptionRun = truncateToWidth(
              `  ${summary?.description ?? ''}`,
              Math.max(
                0,
                budget -
                  getCachedStringWidth(nameRun) -
                  getCachedStringWidth(countRun),
              ),
            );
            return (
              <box flexDirection="row">
                <text fg={context.titleColor}>{nameRun}</text>
                {countRun ? <text fg={C.green}>{countRun}</text> : null}
                {descriptionRun ? (
                  <text fg={C.dim}>{descriptionRun}</text>
                ) : null}
              </box>
            );
          }}
        />
      </box>
    </box>
  );

  // 【補足】一覧が空のときの案内文（スクロールボックス内に表示）。
  const renderEmpty = (message: string) => (
    <scrollbox
      ref={bodyScroll}
      key={`empty-${width}-${bodyLayout.bodyRows}-${bodyLayout.compact}`}
      height={bodyLayout.bodyRows}
      flexShrink={1}
      stickyScroll={false}
    >
      <DetailText value={message} width={Math.max(1, contentWidth - 1)} dim />
      <DetailText
        value={t('To add hooks, edit settings.json directly or ask Qwen.')}
        width={Math.max(1, contentWidth - 1)}
        dim
      />
    </scrollbox>
  );

  // 【補足】matchers 段階の描画。マッチャー文字列はユーザー設定由来なので、sanitizeTerminalLine で
  // 制御文字（ANSI エスケープシーケンス等）や双方向テキスト制御文字を除去し、改行もスペースに
  // 平らにしてから表示する（端末表示の改ざん防止と、1 行に収めて行数計算を崩さないため）。
  const renderMatchers = (event: HookEventName) => (
    <box flexDirection="column">
      {!bodyLayout.compact ? (
        <text fg={C.text}>{`${event} - ${t('Matchers')}`}</text>
      ) : null}
      <box marginTop={bodyLayout.compact ? 0 : 1} flexDirection="column">
        {matcherItems.length === 0 ? (
          renderEmpty(t('No hooks configured for this event.'))
        ) : (
          <DialogSelect
            items={matcherItems}
            activeIndex={matcherSelect.activeIndex}
            scrollOffset={matcherSelect.scrollOffset}
            maxItemsToShow={matchersWindow.maxItemsToShow}
            showScrollArrows={matchersWindow.showScrollArrows}
            focused={view.step === 'matchers'}
            onHover={matcherSelect.highlightIndex}
            onWheel={wheel(matcherSelect, matcherItems.length)}
            onSelectIndex={matcherSelect.selectIndex}
            renderLabel={(item, context) => {
              const group = matchers.find(
                (entry) => entry.matcher === item.value,
              );
              const budget = labelBudget(matcherItems.length);
              const nameRun = clipToWidth(
                sanitizeTerminalLine(item.value),
                budget,
              );
              const countRun = truncateToWidth(
                `  · ${hookCountLabel(group?.count ?? 0)}`,
                Math.max(0, budget - getCachedStringWidth(nameRun)),
              );
              return (
                <box flexDirection="row">
                  <text fg={context.titleColor}>{nameRun}</text>
                  {countRun ? <text fg={C.dim}>{countRun}</text> : null}
                </box>
              );
            }}
          />
        )}
      </box>
    </box>
  );

  // 【補足】handlers 段階の描画。各行は「[種別 (async)] 表示テキスト  · 出所  disabled」。
  // 無効なフックは黄色の disabled を付けて区別する。
  const renderHandlers = (event: HookEventName, matcher?: string) => (
    <box flexDirection="column">
      {!bodyLayout.compact ? (
        <>
          <text fg={C.text}>
            {matcher === undefined
              ? event
              : `${event} - ${t('Matcher:')} ${sanitizeTerminalLine(matcher)}`}
          </text>
          <text fg={C.dim}>{getHookShortDescription(event)}</text>
        </>
      ) : null}
      <box marginTop={bodyLayout.compact ? 0 : 1} flexDirection="column">
        {handlerItems.length === 0 ? (
          renderEmpty(
            matcher === undefined
              ? t('No hooks configured for this event.')
              : t('No hooks configured for this matcher.'),
          )
        ) : (
          <DialogSelect
            items={handlerItems}
            activeIndex={handlerSelect.activeIndex}
            scrollOffset={handlerSelect.scrollOffset}
            maxItemsToShow={handlersWindow.maxItemsToShow}
            showScrollArrows={handlersWindow.showScrollArrows}
            focused={view.step === 'handlers'}
            onHover={handlerSelect.highlightIndex}
            onWheel={wheel(handlerSelect, handlerItems.length)}
            onSelectIndex={handlerSelect.selectIndex}
            renderLabel={(item, context) => {
              const row = handlerRows[item.value];
              if (!row) return <text fg={context.titleColor}>{''}</text>;
              const type = row.runsInBackground
                ? `${row.hookType} async`
                : row.hookType;
              const budget = labelBudget(handlerItems.length);
              const mainRun = clipToWidth(
                sanitizeTerminalLine(`[${type}] ${row.displayText}`),
                budget,
              );
              const sourceRun = clipToWidth(
                `  · ${formatSourceLabel(row.source)}`,
                Math.max(0, budget - getCachedStringWidth(mainRun)),
              );
              const disabledRun = row.enabled
                ? ''
                : truncateToWidth(
                    `  ${t('disabled')}`,
                    Math.max(
                      0,
                      budget -
                        getCachedStringWidth(mainRun) -
                        getCachedStringWidth(sourceRun),
                    ),
                  );
              return (
                <box flexDirection="row">
                  <text fg={context.titleColor}>{mainRun}</text>
                  {sourceRun ? <text fg={C.dim}>{sourceRun}</text> : null}
                  {disabledRun ? (
                    <text fg={C.yellow}>{disabledRun}</text>
                  ) : null}
                </box>
              );
            }}
          />
        )}
      </box>
    </box>
  );

  const renderDetail = (row: HooksListingRow) => {
    // The native scrollbox reserves one column for its vertical scrollbar.
    // ネイティブのスクロールボックスは縦スクロールバー用に 1 桁を確保する。
    const scrollContentWidth = Math.max(1, contentWidth - 1);
    // 【補足】幅が狭くラベル列（18 桁）+ 値 2 桁も取れないときは、ラベルと値を横並びでなく縦積みにする。
    const stacked = scrollContentWidth < DETAIL_LABEL_WIDTH + 2;
    const valueWidth = stacked
      ? scrollContentWidth
      : scrollContentWidth - DETAIL_LABEL_WIDTH;
    return (
      <scrollbox
        ref={bodyScroll}
        key={`detail-${width}-${bodyLayout.bodyRows}-${bodyLayout.compact}`}
        height={bodyLayout.bodyRows}
        flexShrink={1}
        stickyScroll={false}
      >
        {!bodyLayout.compact ? (
          <DetailText
            value={t('Hook details')}
            width={scrollContentWidth}
            bold
          />
        ) : null}
        {hookDetailFields(row).map(([label, value]) => (
          <box
            key={label}
            flexDirection={stacked ? 'column' : 'row'}
            flexShrink={0}
          >
            <DetailText
              value={label}
              width={stacked ? scrollContentWidth : DETAIL_LABEL_WIDTH}
              dim
            />
            <DetailText value={value} width={valueWidth} />
          </box>
        ))}
        <box marginTop={1}>
          <DetailText
            value={t(
              'To modify or remove this hook, edit settings.json directly or ask Qwen to help.',
            )}
            width={scrollContentWidth}
            dim
          />
        </box>
      </scrollbox>
    );
  };

  // 【補足】現在の段階に応じて本文を選ぶ。detail で行が見つからなければ handlers 画面にフォールバックする。
  let body;
  let footer: string;
  switch (view.step) {
    case 'events':
      body = renderEvents();
      footer = footerText;
      break;
    case 'matchers':
      body = renderMatchers(view.event);
      footer = footerText;
      break;
    case 'handlers':
      body = renderHandlers(view.event, view.matcher);
      footer = footerText;
      break;
    case 'detail': {
      const row = handlerRows[view.index];
      body = row ? renderDetail(row) : renderHandlers(view.event, view.matcher);
      footer = footerText;
      break;
    }
    default: {
      const exhaustive: never = view;
      void exhaustive;
      body = null;
      footer = '';
    }
  }

  return (
    <DialogFrame bodyLayout={bodyLayout}>
      {!bodyLayout.compact ? (
        <>
          <text>
            <span fg={C.accent} attributes={1}>
              {t('Hooks')}
            </span>
            <span fg={C.dim}>{` · ${countText}`}</span>
          </text>
          {notice
            ? notice.split('\n').map((line, index) => (
                <text key={`notice-${index}`} fg={C.dim}>
                  {line}
                </text>
              ))
            : null}
          {banner ? (
            <box marginTop={1}>
              <text fg={C.yellow}>{banner}</text>
            </box>
          ) : null}
        </>
      ) : null}
      <box marginTop={bodyLayout.compact ? 0 : 1} flexDirection="column">
        {body}
      </box>
      {!bodyLayout.compact ? <FooterHint text={footer} /> : null}
    </DialogFrame>
  );
}

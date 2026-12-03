/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI /hooks dialog: the view helpers (event summaries, matcher groups,
 * banner, detail fields) and the drill-down through the dialog's keyboard
 * handlers. The native renderer is faked the same way as
 * dialogs-extensions.test.tsx: box/text render as div/span and every
 * useKeyboard consumer receives each key.
 *
 * 日本語
 * OpenTUI 版 /hooks ダイアログのテスト: 表示用ヘルパー（イベントごとの集計、matcher の
 * グループ化、バナー文言、詳細欄の項目）と、ダイアログのキーボードハンドラーを通じた
 * 階層の掘り下げ（drill-down）操作。ネイティブレンダラーは dialogs-extensions.test.tsx と
 * 同じ方法で偽装する: box/text は div/span として描画し、useKeyboard の全利用者に各キーを配る。
 */

// 【補足】このファイルの役割: ./dialogs-hooks.tsx を検証する。
// フック（hooks）は、ツール実行前（PreToolUse）や応答終了時（Stop）などのイベントで
// ユーザー定義のコマンド/HTTP/関数を自動実行する仕組み（packages/core/src/hooks/）。
// /hooks ダイアログは読み取り専用で、次の 4 段階の画面を行き来する:
//   1. events   … イベント一覧（各イベントのフック数つき）
//   2. matchers … ツール名などの matcher ごとのグループ（matcher 非対応イベントでは省略）
//   3. handlers … そのグループに属するフック一覧
//   4. detail   … 1 つのフックの詳細（種別・コマンド・タイムアウト・状態など）
// Enter で 1 段深く、Esc で 1 段戻り、events 画面での Esc でダイアログを閉じる。
// 後半では、端末が低い/狭いときに一覧の表示行数（ウィンドウ）と切り詰めが正しいかも検証する。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { render, screen } from '@testing-library/react';

// 【補足】vi.mock のファクトリから共有する状態（登録済みキーハンドラー・端末幅）と、
// OpenTUI の box/text/scrollbox を div/span に変換する JSX ランタイムの代替を巻き上げ定義する。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    width: 100,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text' || type === 'scrollbox') {
        return React.createElement(
          type === 'text' ? 'span' : 'div',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

// 【補足】useKeyboard の代替は useEffect でマウント時にハンドラーを登録し、アンマウント時に外す。
// ref 経由で常に最新のハンドラーを呼ぶので、再レンダーで登録し直す必要がない。
vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    useKeyboard: (handler: (key: unknown) => void) => {
      const ref = React.useRef(handler);
      ref.current = handler;
      React.useEffect(() => {
        const fn = (key: unknown) => ref.current(key);
        mocks.state.keyboardHandlers.push(fn);
        return () => {
          const index = mocks.state.keyboardHandlers.indexOf(fn);
          if (index >= 0) mocks.state.keyboardHandlers.splice(index, 1);
        };
      }, []);
    },
    useRenderer: () => ({
      addInputHandler: () => {},
      removeInputHandler: () => {},
    }),
    useTerminalDimensions: () => ({ width: mocks.state.width, height: 40 }),
  };
});

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】theme.js の色定義 C は、Proxy でどのプロパティを読んでも '#ffffff' を返す偽物に置き換える。
// Proxy は JavaScript の「プロパティアクセスを横取りする」仕組み（Java の動的プロキシに近い）。
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { HooksListingRow } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { LoadedSettings } from '../../config/settings.js';
import { DISPLAY_HOOK_EVENTS } from '../components/hooks/constants.js';
import {
  OpenTuiHooksDialog,
  formatHookTimeout,
  hookDetailFields,
  hooksBannerText,
  openHookEvent,
  previousHooksDialogView,
  selectHookRows,
  summarizeHookEvents,
  summarizeHookMatchers,
} from './dialogs-hooks.js';

// 【補足】テスト用のフック一覧行（HooksListingRow）を作るファクトリ。既定は
// 「User 設定由来・有効な PreToolUse のコマンドフック ./lint.sh」。overrides で一部だけ変える。
// config は hookType と整合させる必要があるため、展開（...overrides）の後で明示的に上書きしている。
function row(
  overrides: Partial<HooksListingRow> & { config?: HookConfig } = {},
): HooksListingRow {
  const config: HookConfig = overrides.config ?? {
    type: HookType.Command,
    command: './lint.sh',
  };
  return {
    eventName: HookEventName.PreToolUse,
    source: HooksConfigSource.User,
    origin: 'registry',
    enabled: true,
    hookType: config.type,
    displayText: './lint.sh',
    commandText: './lint.sh',
    ...overrides,
    config,
  };
}

// 【補足】merged（全スコープ統合後の設定値）だけを持つ最小の偽 LoadedSettings を作る。
const settingsWith = (merged: Record<string, unknown> = {}): LoadedSettings =>
  ({ merged }) as unknown as LoadedSettings;

// 【補足】描画を伴わない純粋なヘルパー関数のテスト群。
describe('hooks dialog helpers', () => {
  it('summarizes every displayed event with its hook count', () => {
    const summaries = summarizeHookEvents([
      row(),
      row(),
      row({ eventName: HookEventName.Stop }),
    ]);

    expect(summaries.map((summary) => summary.event)).toEqual(
      DISPLAY_HOOK_EVENTS,
    );
    expect(
      summaries.find((summary) => summary.event === HookEventName.PreToolUse)
        ?.count,
    ).toBe(2);
    expect(
      summaries.find((summary) => summary.event === HookEventName.Stop)?.count,
    ).toBe(1);
  });

  // 【補足】matcher は前後の空白を除いて正規化し、未指定は '*'（全ツール対象）として扱う。
  // グループの並びは最初に出現した順。selectHookRows は event と matcher で行を絞り込む。
  it('groups an event by normalized matcher in first-seen order', () => {
    const rows = [
      row({ matcher: 'write_file' }),
      row(),
      row({ matcher: '  write_file ' }),
      row({ eventName: HookEventName.Stop }),
    ];

    expect(summarizeHookMatchers(rows, HookEventName.PreToolUse)).toEqual([
      { matcher: 'write_file', count: 2 },
      { matcher: '*', count: 1 },
    ]);
    expect(selectHookRows(rows, HookEventName.PreToolUse, '*')).toEqual([
      rows[1],
    ]);
    expect(selectHookRows(rows, HookEventName.Stop)).toEqual([rows[3]]);
  });

  it('skips the matcher step for events without matcher support', () => {
    expect(openHookEvent(HookEventName.PreToolUse)).toEqual({
      step: 'matchers',
      event: HookEventName.PreToolUse,
    });
    expect(openHookEvent(HookEventName.Stop)).toEqual({
      step: 'handlers',
      event: HookEventName.Stop,
    });
  });

  // 【補足】Esc 1 回で 1 段階戻る遷移を検証。events 画面からはもう戻れない（undefined → 閉じる）。
  // matcher 非対応の Stop の handlers 画面からは matchers を飛ばして events に戻る。
  it('walks back one step at a time and closes from the event list', () => {
    const detail = {
      step: 'detail' as const,
      event: HookEventName.PreToolUse,
      matcher: '*',
      index: 0,
    };
    const handlers = previousHooksDialogView(detail);
    expect(handlers).toEqual({
      step: 'handlers',
      event: HookEventName.PreToolUse,
      matcher: '*',
    });
    const matchers = previousHooksDialogView(handlers!);
    expect(matchers).toEqual({
      step: 'matchers',
      event: HookEventName.PreToolUse,
    });
    expect(previousHooksDialogView(matchers!)).toEqual({ step: 'events' });
    expect(previousHooksDialogView({ step: 'events' })).toBeUndefined();
    expect(
      previousHooksDialogView({
        step: 'handlers',
        event: HookEventName.Stop,
      }),
    ).toEqual({ step: 'events' });
  });

  it('names the mode that turned hooks off, safe mode first', () => {
    const base = {
      rows: [],
      allDisabled: true,
      safeMode: false,
      bareMode: false,
    };
    expect(hooksBannerText({ ...base, safeMode: true, bareMode: true })).toBe(
      'Safe mode is on, so no hooks run in this session.',
    );
    expect(hooksBannerText({ ...base, bareMode: true })).toBe(
      'Bare mode is on, so no hooks run in this session.',
    );
    expect(hooksBannerText(base)).toBe(
      'All hooks are disabled by the disableAllHooks setting.',
    );
    expect(hooksBannerText({ ...base, allDisabled: false })).toBeUndefined();
  });

  // 【補足】タイムアウト値の単位はフック種別で異なる。ここでの期待値から、command と http は秒、
  // function はミリ秒として解釈される。ただし command で 5000 のような大きな値は、旧形式の
  // ミリ秒指定とみなして ms 表示になる（core の hooks/hook-timeout.ts の
  // isLegacyMillisecondHookTimeout と同じ判定）。
  it('shows timeouts in the unit each hook type reads them in', () => {
    expect(formatHookTimeout(row({ timeout: 10 }))).toBe('10 s');
    expect(formatHookTimeout(row({ timeout: 5000 }))).toBe('5000 ms');
    expect(
      formatHookTimeout(
        row({
          hookType: HookType.Http,
          timeout: 5000,
          config: { type: HookType.Http, url: 'https://h' },
        }),
      ),
    ).toBe('5000 s');
    expect(
      formatHookTimeout(
        row({
          hookType: HookType.Function,
          timeout: 50,
          config: {
            type: HookType.Function,
            callback: async () => undefined,
            errorMessage: 'x',
          },
        }),
      ),
    ).toBe('50 ms');
  });

  it('lists the matcher only for events that support one', () => {
    const toolFields = new Map(hookDetailFields(row({ matcher: 'Bash' })));
    expect(toolFields.get('Matcher:')).toBe('Bash');

    const stopFields = new Map(
      hookDetailFields(
        row({
          eventName: HookEventName.Stop,
          enabled: false,
          runsInBackground: true,
          sequential: true,
          statusMessage: 'Checking…',
          skillRoot: '/skills/review',
        }),
      ),
    );
    expect(stopFields.has('Matcher:')).toBe(false);
    expect(stopFields.get('Status:')).toBe('disabled');
    expect(stopFields.get('Options:')).toBe('runs in background, sequential');
    expect(stopFields.get('Status message:')).toBe('Checking…');
    expect(stopFields.get('Skill:')).toBe('/skills/review');
    expect(stopFields.get('Command:')).toBe('./lint.sh');
  });

  it('says why a disabled hook will not run', () => {
    const fields = new Map(
      hookDetailFields(row({ enabled: false, disabledReason: 'untrusted' })),
    );

    expect(fields.get('Status:')).toBe('disabled (folder not trusted)');
  });

  it('shows no reason for an enabled hook', () => {
    const fields = new Map(hookDetailFields(row({ enabled: true })));

    expect(fields.get('Status:')).toBe('enabled');
  });

  // 【補足】無効化理由ごとに異なる文言になること（Set のサイズ＝重複なし）を確認する。
  // 理由が区別できないと、ユーザーはどう直せば有効になるか判断できない。
  it('gives each disabled reason its own status text', () => {
    const reasons = [
      'bareMode',
      'safeMode',
      'allHooksDisabled',
      'untrusted',
      'pendingApproval',
      'rejected',
      'registryDisabled',
    ] as const;
    const texts = reasons.map((disabledReason) =>
      new Map(hookDetailFields(row({ enabled: false, disabledReason }))).get(
        'Status:',
      ),
    );

    expect(texts).toEqual([
      'disabled (bare mode)',
      'disabled (safe mode)',
      'disabled (disableAllHooks)',
      'disabled (folder not trusted)',
      'disabled (not approved)',
      'disabled (rejected)',
      'disabled (turned off for this session)',
    ]);
    expect(new Set(texts).size).toBe(reasons.length);
  });
});

// 【補足】OpenTUI の KeyEvent に似せたオブジェクトを作る。修飾キーはすべて false が既定。
function baseKeyEvent(overrides: Record<string, unknown> = {}) {
  return {
    name: 'a',
    sequence: 'a',
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    hyper: false,
    eventType: 'press',
    preventDefault: () => {},
    stopPropagation: () => {},
    ...overrides,
  };
}

// 【補足】登録済みの全キーハンドラーへキーを送る。async act() で囲み、state 更新と
// 非同期の再レンダーが終わるのを待ってから検証に進む。
async function press(name: string): Promise<void> {
  await act(async () => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler(baseKeyEvent({ name, sequence: name }));
    }
  });
}

// 【補足】ダイアログが参照する Config の最小限の偽物を作る。フック一覧は
// getHookSystem().getAllHooks() から取得され、disableAll で全フック無効の状態を再現できる。
// セーフモード/bare モードは常に OFF、フォルダーは信頼済みとして固定している。
function configWith(options: {
  entries?: Array<{
    config: HookConfig;
    eventName: HookEventName;
    matcher?: string;
    enabled?: boolean;
  }>;
  disableAll?: boolean;
}): Config {
  const hookSystem = {
    getAllHooks: () =>
      (options.entries ?? []).map((entry) => ({
        source: HooksConfigSource.User,
        enabled: true,
        ...entry,
      })),
    getSessionHooksManager: () => ({ getAllSessionHooks: () => [] }),
  };
  return {
    getHookSystem: () => hookSystem,
    getDisableAllHooks: () => options.disableAll ?? false,
    isSafeMode: () => false,
    getBareMode: () => false,
    getSessionId: () => 'session-1',
    isTrustedFolder: () => true,
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
    getExtensions: () => [],
  } as unknown as Config;
}

describe('OpenTuiHooksDialog', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it('charges the footer hint the rows it wraps into at a narrow width', () => {
    // At a 38-column terminal the 31-column events footer wraps to two rows:
    // the measured chrome pays it, so a fifteen-row region leaves the events
    // list one row, where the flat count left two — and the unshrinkable
    // frame grew a row past the region.
    //
    // 日本語
    // 38 桁の端末では、31 桁の events 画面のフッターが 2 行に折り返す。測定した枠行数にはその分も
    // 含めるので、15 行の領域ではイベント一覧に 1 行しか残らない。固定値で数えていた頃は 2 行残し、
    // 縮まない枠が領域から 1 行はみ出していた。
    mocks.state.width = 38;
    render(
      <OpenTuiHooksDialog
        config={configWith({})}
        settings={settingsWith()}
        onClose={vi.fn()}
        availableTerminalHeight={15}
      />,
    );

    expect(screen.getByText(DISPLAY_HOOK_EVENTS[0]!)).toBeTruthy();
    expect(screen.queryByText(DISPLAY_HOOK_EVENTS[1]!)).toBeNull();
  });

  // 【補足】Enter で events → matchers → handlers → detail と 3 回潜り、Esc で 1 段ずつ戻って、
  // events 画面での Esc で初めて onClose が呼ばれる、という一連の操作を通しで検証する。
  it('drills from an event through its matcher to a hook and back out', async () => {
    const onClose = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.PreToolUse,
              matcher: 'run_shell_command',
              config: {
                type: HookType.Command,
                command: './guard.sh',
                timeout: 10,
              },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('PreToolUse')).toBeTruthy();
    expect(screen.getByText(/^\s*\(1\)$/)).toBeTruthy();

    await press('return');
    expect(screen.getByText('PreToolUse - Matchers')).toBeTruthy();
    expect(screen.getByText('run_shell_command')).toBeTruthy();

    await press('return');
    expect(screen.getByText('[command] ./guard.sh')).toBeTruthy();

    await press('return');
    expect(screen.getByText('Hook details')).toBeTruthy();
    expect(screen.getByText('10 s')).toBeTruthy();

    await press('escape');
    expect(screen.getByText('[command] ./guard.sh')).toBeTruthy();
    await press('escape');
    expect(screen.getByText('PreToolUse - Matchers')).toBeTruthy();
    await press('escape');
    expect(screen.getByText(/^\s*\(1\)$/)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    await press('escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('opens a hook list straight away for an event without matchers', async () => {
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.Stop,
              config: { type: HookType.Command, command: './verify.sh' },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={vi.fn()}
      />,
    );

    const stopIndex = DISPLAY_HOOK_EVENTS.indexOf(HookEventName.Stop);
    for (let i = 0; i < stopIndex; i++) await press('down');
    await press('return');

    expect(screen.queryByText('Stop - Matchers')).toBeNull();
    expect(screen.getByText('[command] ./verify.sh')).toBeTruthy();
  });

  it('windows the event list to the region, so Enter only opens a painted row', async () => {
    // The constant twelve-row window overran a short region: the clip took
    // the tail while the cursor kept walking it. At a fifteen-row region the
    // chrome (frame, title, the two-row read-only note, margins, footer)
    // leaves the list four rows, two of them spent on the scroll arrows — so
    // exactly two events paint.
    //
    // 日本語
    // 以前の固定 12 行の表示範囲は低い領域からはみ出していた: クリップで末尾が切れているのに、
    // カーソルはその見えない行まで進めた。15 行の領域では、枠周り（外枠・タイトル・2 行の
    // 読み取り専用の注記・余白・フッター）を差し引くと一覧に 4 行残り、うち 2 行はスクロール矢印に
    // 使われるので、描かれるイベントはちょうど 2 つ。
    render(
      <OpenTuiHooksDialog
        config={configWith({})}
        settings={settingsWith()}
        onClose={vi.fn()}
        availableTerminalHeight={15}
      />,
    );

    expect(screen.getByText(DISPLAY_HOOK_EVENTS[0]!)).toBeTruthy();
    expect(screen.getByText(DISPLAY_HOOK_EVENTS[1]!)).toBeTruthy();
    expect(screen.queryByText(DISPLAY_HOOK_EVENTS[2]!)).toBeNull();

    // The window follows the cursor: two downs bring the third event into
    // the window, and Enter opens exactly that event's step.
    // 表示範囲はカーソルを追う: ↓ 2 回で 3 番目のイベントが範囲に入り、Enter でまさにそのイベントの画面が開く。
    await press('down');
    await press('down');
    expect(screen.getByText(DISPLAY_HOOK_EVENTS[2]!)).toBeTruthy();
    await press('return');
    // The read-only note only renders on the events step; its absence is the
    // navigation tell.
    // 読み取り専用の注記は events 画面にしか出ないので、それが消えたことが画面遷移した証拠になる。
    expect(screen.queryByText(/This menu is read-only/)).toBeNull();
    // And the opened step is the painted row's: the matchers header carries
    // the third event's name, so an Enter that committed the wrong row (say
    // items[0] instead of the cursor's) shows up here.
    // さらに、開いた画面は描かれていた行のもの: matchers のヘッダーに 3 番目のイベント名が入るので、
    // Enter が誤った行（カーソル位置でなく items[0] など）を確定した場合はここで検出できる。
    expect(
      screen.getByText(new RegExp(`${DISPLAY_HOOK_EVENTS[2]!} - `)),
    ).toBeTruthy();
  });

  it('clips a wrapping handler label to the one row the window charges for it', async () => {
    // Each list row is charged one physical row in the window budget; an
    // unclipped handler label wraps to two or three rows at this width and
    // the frame paints past the window it paid for. The label column here is
    // 92 - 2 (indicator) - 3 (number column) = 87 columns.
    //
    // 日本語
    // 一覧の各行は表示範囲の行予算で物理 1 行として計上される。切り詰めないと、この幅ではハンドラーの
    // ラベルが 2〜3 行に折り返し、枠が払った分の範囲を超えて描かれてしまう。ここでのラベル欄は
    // 92 - 2（カーソル記号）- 3（番号列）= 87 桁。
    // 【補足】'[command] '（10 桁）を除くと、コマンド本体は 77 桁で切られる。
    const longCommand = 'x'.repeat(200);
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.Stop,
              config: { type: HookType.Command, command: longCommand },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={vi.fn()}
      />,
    );

    // Stop has no matchers, so Enter on the event opens its handler list.
    // Stop は matcher を持たないので、イベント上で Enter するとハンドラー一覧が直接開く。
    const stopIndex = DISPLAY_HOOK_EVENTS.indexOf(HookEventName.Stop);
    for (let i = 0; i < stopIndex; i++) await press('down');
    await press('return');

    expect(screen.queryByText(`[command] ${'x'.repeat(200)}`)).toBeNull();
    expect(screen.getByText(`[command] ${'x'.repeat(77)}`)).toBeTruthy();
  });

  it('charges the handlers header the rows it wraps into', async () => {
    // The header interpolates the user-supplied matcher: at this width the
    // 200-column matcher wraps the header to four rows and the description
    // adds one, so the chrome is 8 + 1 + 5 = 14 and the region-16 window pays
    // two rows — not the four a flat two-row header charge would paint.
    //
    // 日本語
    // ヘッダーにはユーザー指定の matcher が埋め込まれる。この幅では 200 桁の matcher により
    // ヘッダーが 4 行に折り返し、説明文が 1 行加わるので、枠行数は 8 + 1 + 5 = 14。
    // 16 行の領域で一覧に払えるのは 2 行で、ヘッダーを固定 2 行として数えた場合の 4 行ではない。
    const entries: Array<{
      eventName: HookEventName;
      matcher: string;
      config: HookConfig;
    }> = ['./a.sh', './b.sh', './c.sh'].map((command) => ({
      eventName: HookEventName.PreToolUse,
      matcher: 'm'.repeat(200),
      config: { type: HookType.Command, command },
    }));
    render(
      <OpenTuiHooksDialog
        config={configWith({ entries })}
        settings={settingsWith()}
        onClose={vi.fn()}
        availableTerminalHeight={16}
      />,
    );

    await press('return'); // PreToolUse (first event) → matchers step （先頭イベント PreToolUse → matchers 画面へ）
    await press('return'); // the single matcher → handlers step （唯一の matcher → handlers 画面へ）

    expect(screen.getByText('[command] ./a.sh')).toBeTruthy();
    expect(screen.getByText('[command] ./b.sh')).toBeTruthy();
    expect(screen.queryByText('[command] ./c.sh')).toBeNull();
  });

  // 【補足】matcher が 12 個あるとき、15 行の領域では 3 個（matcher-0〜2）しか見えない。
  // ↓ で末尾まで進むと範囲がスクロールして matcher-11 が見え、Enter でその matcher が開くことを確認する。
  it('windows matchers and commits the visible final selection', async () => {
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: Array.from({ length: 12 }, (_, index) => ({
            eventName: HookEventName.PreToolUse,
            matcher: `matcher-${index}`,
            config: { type: HookType.Command, command: './lint.sh' },
          })),
        })}
        settings={settingsWith()}
        onClose={vi.fn()}
        availableTerminalHeight={15}
      />,
    );
    await press('return');
    expect(screen.getByText('matcher-2')).toBeTruthy();
    expect(screen.queryByText('matcher-3')).toBeNull();
    for (let index = 0; index < 11; index++) await press('down');
    expect(screen.getByText('matcher-11')).toBeTruthy();
    await press('return');
    expect(screen.getByText('PreToolUse - Matcher: matcher-11')).toBeTruthy();
    await press('escape');
    await press('escape');
    expect(screen.getByText('PreToolUse')).toBeTruthy();
  });

  // 【補足】領域が 1 行しかなくても、タイトル等を省いたコンパクト表示で選択可能な行を残し、
  // 詳細画面まで進めること（複数行コマンドも全行表示）と、Esc 4 回で閉じられることを検証する。
  it('retains a selectable row at a one-row region and walks back from details', async () => {
    const onClose = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.PreToolUse,
              matcher: 'Read',
              config: { type: HookType.Command, command: 'HEAD\nMIDDLE\nTAIL' },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={onClose}
        availableTerminalHeight={1}
      />,
    );
    expect(screen.queryByText('Hooks')).toBeNull();
    for (
      let i = 0;
      i < DISPLAY_HOOK_EVENTS.indexOf(HookEventName.PreToolUse);
      i++
    ) {
      await press('down');
    }
    await press('return');
    expect(screen.getByText('Read')).toBeTruthy();
    await press('return');
    await press('return');
    expect(screen.queryByText('Hook details')).toBeNull();
    expect(screen.getByText('Event:')).toBeTruthy();
    expect(screen.getByText('HEAD')).toBeTruthy();
    expect(screen.getByText('MIDDLE')).toBeTruthy();
    expect(screen.getByText('TAIL')).toBeTruthy();
    for (let i = 0; i < 4; i++) await press('escape');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('clips a wrapping matcher name to the one row the window charges for it', async () => {
    const longMatcher = 'm'.repeat(200);
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.PreToolUse,
              matcher: longMatcher,
              config: { type: HookType.Command, command: './lint.sh' },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={vi.fn()}
      />,
    );

    await press('return'); // PreToolUse is the first event → matchers step （PreToolUse は先頭のイベント → matchers 画面へ）

    expect(screen.queryByText('m'.repeat(200))).toBeNull();
    expect(screen.getByText('m'.repeat(87))).toBeTruthy();
  });

  it('says so when an event has no hooks', async () => {
    render(
      <OpenTuiHooksDialog
        config={configWith({})}
        settings={settingsWith()}
        onClose={vi.fn()}
      />,
    );

    await press('return');

    expect(
      screen.getByText('No hooks configured for this event.'),
    ).toBeTruthy();
  });

  // 【補足】disableAllHooks 時のバナーと、呼び出し側から渡された notice（例: 再読み込み完了の通知）の
  // 両方が表示されることを確認する。
  it('shows the disabled banner and a caller notice', () => {
    render(
      <OpenTuiHooksDialog
        config={configWith({ disableAll: true })}
        settings={settingsWith()}
        onClose={vi.fn()}
        notice="Hook registry reloaded."
      />,
    );

    expect(
      screen.getByText(
        'All hooks are disabled by the disableAllHooks setting.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Hook registry reloaded.')).toBeTruthy();
  });

  // 【補足】Config が無い（セッション初期化前など）場合は、設定ファイルの disableAllHooks で判定する。
  it('falls back to the settings switch when there is no config', () => {
    render(
      <OpenTuiHooksDialog
        settings={settingsWith({ disableAllHooks: true })}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        'All hooks are disabled by the disableAllHooks setting.',
      ),
    ).toBeTruthy();
  });
});

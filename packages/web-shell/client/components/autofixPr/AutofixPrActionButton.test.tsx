// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AutofixPrActionButton.tsx（PR 一覧に置く状態連動の `/autofix-pr` ボタン）の単体テスト。
// - jsdom 上で React 18/19 の createRoot に直接描画し、AutofixPrContext.Provider に偽の Context 値を渡して
//   「どの状態でどのラベル・data-autofix-pr-state になるか」「クリックでどのコマンドを送るか」を検証する。
// - ウォッチ索引は本物の utils/autofixPrWatches.ts の indexAutofixPrWatches で作るため、
//   フェーズ判定（watchPhase）やクローン間集約のロジックも結合的に検証される。
// - Context のメソッド（startInNewSession / openWatch 等）は vi.fn() のモックで、呼び出し引数を確認する。
// - 関連: components/autofixPr/AutofixPrContext.tsx（Context 定義）、App.tsx（本番の Context 値の組み立て）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonAutofixPrWatch } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from './AutofixPrContext';
import { AutofixPrActionButton } from './AutofixPrActionButton';

// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が「act() でラップされていない更新」を警告する
// テスト環境モードになる（Testing Library を使わず createRoot を直接使うために必要）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】各テスト後に React ルートをアンマウントし DOM から外して、テスト間で描画結果が漏れないようにする。
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

// 【補足】デーモンが返す 1 件分のウォッチ（DaemonAutofixPrWatch）を作るファクトリ。
// 既定値は「PR #42 を 2 分間隔で監視中（watch あり・checkedRecently=true・fix 無し）」＝ watching フェーズ。
// `Partial<T>` は全プロパティを省略可能にした型で、テストごとに必要な項目だけ上書きする（スプレッド `...over`）。
const makeWatch = (
  over: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch => ({
  pr: 42,
  repo: 'acme/widgets',
  host: 'github.com',
  url: 'https://github.com/acme/widgets/pull/42',
  headRefName: 'fix/ci',
  headSha: 'a'.repeat(40),
  pushes: 1,
  maxPushes: 10,
  session: 'session-watch',
  preparedAt: null,
  lastCheck: null,
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  ...over,
});

// 【補足】AutofixPrContextValue の偽物を作る。ワークスペースキー '' (cwd '/repo') 1 つに watches を載せ、
// 本物の indexAutofixPrWatches で索引化する。loaded=true / error=null で「状態取得済み」とし、
// canStartInWorkspace は常に true。overrides で個別のテスト条件（未ロード・エラー等）を差し込む。
function makeContext(
  watches: DaemonAutofixPrWatch[] = [],
  overrides: Partial<AutofixPrContextValue> = {},
): AutofixPrContextValue {
  const lists = new Map([['', { available: true, watches }]]);
  return {
    watchIndex: indexAutofixPrWatches(lists, new Map([['', '/repo']])),
    lists,
    error: null,
    loaded: true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: vi.fn(() => true),
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

// 【補足】I18nProvider（英語）と AutofixPrContext.Provider で包んでボタンを描画し、
// data-testid="autofix-pr-action" の要素を返す（描画されなければ null）。ctx に null を渡すと Provider 外を再現できる。
// `Parameters<typeof F>[0]` は関数 F の第 1 引数の型（= props 型）を取り出す TypeScript のユーティリティ型。
function renderButton(
  ctx: AutofixPrContextValue | null,
  props: Partial<Parameters<typeof AutofixPrActionButton>[0]> = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <AutofixPrContext.Provider value={ctx}>
          <AutofixPrActionButton
            prNumber={42}
            prUrl="https://github.com/acme/widgets/pull/42"
            prState="open"
            workspaceCwd="/repo"
            {...props}
          />
        </AutofixPrContext.Provider>
      </I18nProvider>,
    );
  });
  return container.querySelector<HTMLButtonElement>(
    '[data-testid="autofix-pr-action"]',
  );
}

describe('AutofixPrActionButton', () => {
  // 【補足】非表示条件の検証: Provider 外（ctx=null）、PR が merged / closed、起動先ワークスペースで
  // セッションを開始できない場合は、ボタンを一切描画しない（押しても意味が無い操作を出さないため）。
  it('renders nothing without context, on closed/merged PRs, or in an unavailable workspace', () => {
    expect(renderButton(null)).toBeNull();
    act(() => root?.unmount());
    expect(renderButton(makeContext(), { prState: 'merged' })).toBeNull();
    act(() => root?.unmount());
    expect(renderButton(makeContext(), { prState: 'closed' })).toBeNull();
    act(() => root?.unmount());
    expect(
      renderButton(makeContext([], { canStartInWorkspace: () => false })),
    ).toBeNull();
  });

  // 【補足】未監視のオープン PR: ラベル「Autofix」（state=start）を出し、クリックで onTriggered を呼んだうえ
  // `/autofix-pr <PR URL>` を新規セッション（タイトル「Autofix PR #42」）で開始することを検証する。
  // click 後の `await Promise.resolve()` は、runAction 内の非同期処理（マイクロタスク）を act の中で進めるため。
  it('starts /autofix-pr in a new session for an unwatched open PR', async () => {
    const ctx = makeContext();
    const onTriggered = vi.fn();
    const btn = renderButton(ctx, { onTriggered });
    expect(btn?.textContent).toBe('Autofix');
    expect(btn?.dataset.autofixPrState).toBe('start');

    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(onTriggered).toHaveBeenCalledOnce();
    expect(ctx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/acme/widgets/pull/42',
      workspaceCwd: '/repo',
      sessionTitle: 'Autofix PR #42',
    });
  });

  // 【補足】稼働中ウォッチ（fix.fresh=true → fixing フェーズ）: 「Fixing」ピルを出し、クリックでは
  // 新規セッションを作らず openWatch（ウォッチ所有セッションへの移動）を呼ぶことを検証する。
  it('shows active watch states and jumps to the watch when clicked', async () => {
    const fixing = makeWatch({
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
    });
    const ctx = makeContext([fixing]);
    const btn = renderButton(ctx);
    expect(btn?.textContent).toBe('Fixing');
    expect(btn?.dataset.autofixPrState).toBe('fixing');

    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(ctx.openWatch).toHaveBeenCalledWith(
      expect.objectContaining({ watch: fixing, phase: 'fixing' }),
    );
    expect(ctx.startInNewSession).not.toHaveBeenCalled();
  });

  // 【補足】人の判断待ち（needsHuman）が 1 件以上あれば、watching/fixing より優先して
  // 「Needs you (件数)」を表示し、state を needsHuman にすることを検証する（最も目立たせたい状態のため）。
  it('prioritizes needsHuman count over watching/fixing', () => {
    const ctx = makeContext([
      makeWatch({
        needsHuman: [
          { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Decision' },
          { sha: 'a'.repeat(40), at: '2026-11-28T00:01:00Z', text: 'Other' },
        ],
      }),
    ]);
    const btn = renderButton(ctx);
    expect(btn?.textContent).toBe('Needs you (2)');
    expect(btn?.dataset.autofixPrState).toBe('needsHuman');
  });

  // 【補足】checkedRecently=false のウォッチは idle フェーズ。「Resume」を出し、クリックで
  // `/autofix-pr resume 42`（PR 番号指定の再開コマンド）を新規セッションで送ることを検証する。
  it('offers Resume for an idle watch and sends /autofix-pr resume', async () => {
    const ctx = makeContext([makeWatch({ checkedRecently: false })]);
    const btn = renderButton(ctx);
    expect(btn?.textContent).toBe('Resume');
    expect(btn?.dataset.autofixPrState).toBe('idle');

    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(ctx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr resume 42',
      workspaceCwd: '/repo',
      sessionTitle: 'Autofix PR #42',
    });
  });

  // 【補足】再起動コマンドの組み立てを検証する。
  // 1) ended（終了済み）ウォッチ → 「Autofix」で通常の `/autofix-pr <URL>` を送る。
  // 2) watch=null（unscheduled）かつ inPlace=true のウォッチ → 元の起動オプションを引き継ぎ
  //    `--in-place --watch` 付きで再起動する（buildAutofixPrRestartCommand の挙動）。
  it('offers Autofix restart for an ended watch on an open PR, preserving --in-place --watch when inPlace is true', async () => {
    const ctx = makeContext([
      makeWatch({ ended: { at: '2026-11-28T00:00:00Z', reason: 'stopped' } }),
    ]);
    const btn = renderButton(ctx);
    expect(btn?.textContent).toBe('Autofix');
    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(ctx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/acme/widgets/pull/42',
      workspaceCwd: '/repo',
      sessionTitle: 'Autofix PR #42',
    });

    act(() => root?.unmount());
    const inPlaceCtx = makeContext([
      makeWatch({
        watch: null,
        inPlace: true,
        checkedRecently: false,
      }),
    ]);
    const inPlaceBtn = renderButton(inPlaceCtx);
    expect(inPlaceBtn?.textContent).toBe('Autofix');
    await act(async () => {
      inPlaceBtn!.click();
      await Promise.resolve();
    });
    expect(inPlaceCtx.startInNewSession).toHaveBeenCalledWith({
      prompt:
        '/autofix-pr https://github.com/acme/widgets/pull/42 --in-place --watch',
      workspaceCwd: '/repo',
      sessionTitle: 'Autofix PR #42',
    });
  });

  // 【補足】ワークスペース横断の再開: ボタンを表示している画面は /w/a だが、ウォッチは 'second'（/w/b）にある。
  // Resume は画面側ではなくウォッチを持つクローン（/w/b）で開始されることを検証する
  // （canStartInWorkspace も /w/b のみ true にして、誤って /w/a を使うと非表示になるよう仕掛けている）。
  it('prefers the watch clone workspaceCwd over the surface workspaceCwd when resuming across workspaces', async () => {
    const lists = new Map([
      ['', { available: true, watches: [] }],
      [
        'second',
        {
          available: true,
          watches: [makeWatch({ checkedRecently: false })],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([
          ['', '/w/a'],
          ['second', '/w/b'],
        ]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: vi.fn((cwd) => cwd === '/w/b'),
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    const btn = renderButton(ctx, { workspaceCwd: '/w/a' });
    expect(btn?.textContent).toBe('Resume');
    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(ctx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr resume 42',
      workspaceCwd: '/w/b',
      sessionTitle: 'Autofix PR #42',
    });
  });

  // 【補足】開始ボタンを抑止すべき各条件と、URL 正規化をまとめて検証する。
  // 未ロード・エラー時に出さないのは「未監視か不明なのに開始して二重ウォッチになる」のを防ぐため。
  // 不正な URL（%20 や `--yes` を含む）を弾くのは、コマンド文字列にオプションを注入されるのを防ぐため。
  it('suppresses start buttons when watch state is merged/closed, still loading, errored, or URL is malformed, and canonicalizes sub-page URLs', async () => {
    // Terminal watch state suppresses button even when session PR state is stale 'open'.
    // 終端状態（merged）のウォッチがあれば、セッション側の PR 状態が古い 'open' のままでもボタンを出さない。
    expect(
      renderButton(
        makeContext([makeWatch({ stopped: 'merged', checkedRecently: false })]),
        { prState: 'open' },
      ),
    ).toBeNull();
    act(() => root?.unmount());
    // Cold-start !loaded suppresses unwatched Autofix start button.
    // 起動直後で未ロード（!loaded）の間は、未監視 PR 向けの Autofix 開始ボタンを出さない。
    expect(renderButton(makeContext([], { loaded: false }))).toBeNull();
    act(() => root?.unmount());
    // Failed watch listing suppresses unwatched Autofix start button.
    // ウォッチ一覧の取得に失敗した場合も、未監視 PR 向けの Autofix 開始ボタンを出さない。
    expect(
      renderButton(makeContext([], { error: 'daemon offline' })),
    ).toBeNull();
    act(() => root?.unmount());
    // Hostile or malformed PR URL never renders an actionable trigger.
    // 悪意のある、または不正な形式の PR URL では、操作可能なボタンを決して描画しない。
    expect(
      renderButton(makeContext(), {
        prUrl: 'https://github.com/o%20--yes/r/pull/42',
      }),
    ).toBeNull();
    act(() => root?.unmount());
    // Sub-page PR URL is canonicalized before emitting /autofix-pr command.
    // PR のサブページ URL（/files?w=1 など）は、/autofix-pr コマンドを出す前に正規の PR URL へ正規化する。
    const subCtx = makeContext();
    const subBtn = renderButton(subCtx, {
      prUrl: 'https://github.com/acme/widgets/pull/42/files?w=1',
    });
    expect(subBtn?.textContent).toBe('Autofix');
    await act(async () => {
      subBtn!.click();
      await Promise.resolve();
    });
    expect(subCtx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/acme/widgets/pull/42',
      workspaceCwd: '/repo',
      sessionTitle: 'Autofix PR #42',
    });
  });

  // 【補足】同じ PR を別クローン（root が異なる 'a' と 'b'）で監視している場合の集約を検証する。
  // 1) クローン a が fixing、クローン b が needsHuman 2 件 → 件数はクローン間で合算され「Needs you (2)」を優先表示。
  // 2) どれか 1 つのクローンが merged を観測していれば、他クローンが watching でもボタンを出さない
  //    （indexAutofixPrWatches の PHASE_PRIORITY で merged/closed が最優先になるため）。
  it('surfaces cross-clone needsHuman count over a fixing clone and suppresses actions when any clone sees merged', () => {
    const fixingClone = makeWatch({
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
      needsHuman: [],
    });
    const waitingClone = makeWatch({
      checkedRecently: false,
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Decision A' },
        { sha: 'a'.repeat(40), at: '2026-11-28T00:01:00Z', text: 'Decision B' },
      ],
    });
    const lists = new Map([
      ['a', { available: true, root: '/clones/a', watches: [fixingClone] }],
      ['b', { available: true, root: '/clones/b', watches: [waitingClone] }],
    ]);
    const crossCloneCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    const btn = renderButton(crossCloneCtx);
    expect(btn?.textContent).toBe('Needs you (2)');
    expect(btn?.dataset.autofixPrState).toBe('needsHuman');

    act(() => root?.unmount());
    const mergedLists = new Map([
      [
        'a',
        {
          available: true,
          root: '/clones/a',
          watches: [makeWatch({ stopped: 'merged', checkedRecently: false })],
        },
      ],
      ['b', { available: true, root: '/clones/b', watches: [makeWatch()] }],
    ]);
    expect(
      renderButton({
        ...crossCloneCtx,
        watchIndex: indexAutofixPrWatches(mergedLists),
        lists: mergedLists,
      }),
    ).toBeNull();
  });
});

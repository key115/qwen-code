// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  DaemonTranscriptBlock,
  SessionSource,
} from '@qwen-code/sdk/daemon';
import {
  WebShellCustomizationProvider,
  type WebShellSourceIconResolver,
} from '../../customization';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { AssistantMessage } from '../messages/AssistantMessage';
import { WebShellTranscript } from '../WebShellTranscript';
import { MessageList } from '../MessageList';
import type { Message } from '../../adapters/types';
import { getSourceEntries } from './sourceEntries';

// 【補足】このファイルの役割: アシスタント回答の下に出る「N sources」ボタン（./TurnSources.tsx）と、
// それを組み込む AssistantMessage / MessageList / WebShellTranscript の結合テスト。主な検証観点:
// - 表示: ターンごとの情報源件数、フッター（コピーボタン等の行）への配置、脚注（footnote）との区別
// - 性能: ストリーミング中に過去ターンの情報源を再計算・アイコン再取得しないこと（メモ化）
// - キーボード/フォーカス: 項目を開いた後のフォーカス復帰、Shadow DOM 内のポータル対応
// - 安全性: ホスト（埋め込み先アプリ）が返すアイコン URL の検証と例外の封じ込め
// - データ: 情報源の到着・消失や参照（references）の変化に追従して再描画されること

// 【補足】共通の固定データとヘルパー:
// - web / file: URL 型とワークスペースファイル型の情報源。entries はその 2 件から作ったパネル用一覧。
// - selector: 「N sources」ボタン、popup: 開いたときの情報源一覧ポップオーバーの CSS セレクタ。
// - render: 初回だけ描画先 div と React ルートを作り、以後は同じルートに再描画する（props 変更の再現）。
//   I18nProvider で英語表示に固定し、文言（'1 source' 等）で検証できるようにしている。
// - click: 要素が存在することを確認してから act() 内でクリックする。
// - mask: ボタン内のアイコン要素の CSS mask-image（アイコン画像 URL が入る）を読む。
// afterEach で描画・偽タイマー・モック（vi.restoreAllMocks）をすべて元に戻す。

const web: SessionSource = {
  id: 'web',
  title: 'Web source',
  kind: 'link',
  locator: { type: 'url', url: 'https://example.com/source' },
  createdAt: '2025-01-01',
  updatedAt: '2025-01-01',
};
const file: SessionSource = {
  ...web,
  id: 'file',
  kind: 'file',
  title: 'data.csv',
  locator: { type: 'workspace_file', workspacePath: 'data.csv' },
  workspaceCwd: '/workspace',
};
const entries = getSourceEntries([web, file], []);
const selector = '[data-web-shell-turn-sources-trigger]';
const popup = '[data-web-shell-turn-sources]';
let root: Root;
let container: HTMLDivElement;
function render(node: ReactNode) {
  if (!container) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => root.render(<I18nProvider language="en">{node}</I18nProvider>));
}
function click(node: Element | null) {
  expect(node).not.toBeNull();
  act(() => (node as HTMLElement).click());
}
function mask() {
  return container
    .querySelector(selector)
    ?.querySelector<HTMLElement>('[aria-hidden]')?.style.maskImage;
}
afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined!;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】ストリーミング中（回答テキストが少しずつ伸びる）に、確定済みの過去ターンの情報源を
// 読み直したりアイコン関数を呼び直したりしないことを確認する（毎回の再計算は長い会話で重くなるため）。
// 仕組み: locator を getter にして読み取りを readLocator モックで数え、アイコン関数 icon も数える。
// 最初の描画後にカウンタをリセットし、テキストだけ変えて 2 回再描画しても、どちらも呼ばれないことを検証する。
// StrictMode（開発時に描画を二重実行するモード）でも成り立つことを確認している。
it('does not revisit historical sources or redraw their icons for streaming text', async () => {
  vi.useFakeTimers();
  const readLocator = vi.fn(() => web.locator);
  const source = {
    ...web,
    get locator() {
      return readLocator();
    },
  };
  const sources = getSourceEntries([source], []);
  const icon = vi.fn(() => '/sources.svg');
  const customization = {
    getAssistantSourcesIcon: icon,
    sourceReferences: [
      { sessionId: 'session', turnId: 'first', sourceId: web.id },
    ],
  };
  const history: Message[] = [
    { id: 'first', role: 'user', content: 'First question' },
    { id: 'done', role: 'assistant', content: 'Completed report' },
    { id: 'second', role: 'user', content: 'Second question' },
  ];
  const tree = (text: string) => (
    <StrictMode>
      <WebShellCustomizationProvider value={customization}>
        <MessageList
          messages={[
            ...history,
            { id: 'live', role: 'assistant', content: text, isStreaming: true },
          ]}
          isResponding
          pendingApproval={null}
          sourceEntries={sources}
          sourceSessionId="session"
        />
      </WebShellCustomizationProvider>
    </StrictMode>
  );
  render(tree('Partial'));
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(container.querySelector(selector)?.textContent).toBe('1 source');
  expect(icon).toHaveBeenCalled();
  readLocator.mockClear();
  icon.mockClear();
  render(tree('Partial report'));
  render(tree('Partial report continues'));
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(container.textContent).toContain('Partial report continues');
  expect(readLocator).not.toHaveBeenCalled();
  expect(icon).not.toHaveBeenCalled();
});

// 【補足】上のテストとは逆に、結果に影響する入力が変わったときはメモ化を破棄して再計算することを確認する。
// 初期状態: ターン 'first' には references 経由で web、record_source 経由で file → '2 sources'。
// 変更ごとの期待値:
// - inventory（情報源一覧）を空に → 0 件でボタン自体が消える
// - references を空に → record_source 由来の file だけ
// - session を別 ID に → references が対象外になり file だけ
// - workspace（cwd）を別に → ワークスペースファイルの locator が照合されず web だけ
// 最後のアイコン関数呼び出しの引数（情報源リスト）も期待どおりかを確認している。
it.each([
  ['inventory', []],
  ['references', [file.id]],
  ['session', [file.id]],
  ['workspace', [web.id]],
] as const)(
  'refreshes streaming sources when %s changes',
  (changed, expected) => {
    let sources = getSourceEntries([web, file], []);
    let references = [
      { sessionId: 'session', turnId: 'first', sourceId: web.id },
    ];
    let sessionId = 'session';
    let workspaceCwd = '/workspace';
    const icon = vi.fn<WebShellSourceIconResolver>(() => '/sources.svg');
    const history: Message[] = [
      { id: 'first', role: 'user', content: 'First question' },
      {
        id: 'registration',
        role: 'tool_group',
        tools: [
          {
            callId: 'register',
            toolName: 'record_source',
            status: 'completed',
            args: { locator: file.locator },
          },
        ],
      },
      { id: 'done', role: 'assistant', content: 'Completed report' },
      { id: 'second', role: 'user', content: 'Second question' },
    ];
    const tree = (text: string) => (
      <WebShellCustomizationProvider
        value={{ getAssistantSourcesIcon: icon, sourceReferences: references }}
      >
        <MessageList
          messages={[
            ...history,
            { id: 'live', role: 'assistant', content: text, isStreaming: true },
          ]}
          isResponding
          pendingApproval={null}
          sourceEntries={sources}
          sourceSessionId={sessionId}
          workspaceCwd={workspaceCwd}
        />
      </WebShellCustomizationProvider>
    );
    render(tree('Partial'));
    expect(container.querySelector(selector)?.textContent).toBe('2 sources');
    if (changed === 'inventory') sources = [];
    if (changed === 'references') references = [];
    if (changed === 'session') sessionId = 'other';
    if (changed === 'workspace') workspaceCwd = '/other';
    render(tree('Partial report'));
    if (!expected.length) expect(container.querySelector(selector)).toBeNull();
    else {
      expect(container.querySelector(selector)?.textContent).toBe('1 source');
      expect(
        icon.mock.calls
          .at(-1)?.[0]
          .map((entry) =>
            entry.type === 'source'
              ? entry.source.id
              : entry.attachment.attachmentId,
          ),
      ).toEqual(expected);
    }
  },
);

// 【補足】本文に脚注が無くても、実際の情報源があればボタンを出すこと。ボタンはコピーボタンと同じ
// フッター行に並ぶ。クリックで一覧が開き、脚注カードではなく情報源の行が並び、行を押すと
// onSourceOpen に該当エントリが渡されることを確認する。
it('shows real source entries on a report without footnotes and reuses its open action', () => {
  const open = vi.fn();
  render(
    <AssistantMessage
      content="A report without footnotes."
      showFooterActions
      turnSources={entries}
      onSourceOpen={open}
    />,
  );
  const sources = container.querySelector(selector)!;
  expect(sources.textContent).toBe('2 sources');
  expect(sources.parentElement).toBe(
    container.querySelector('[aria-label="Copy content"]')?.parentElement,
  );
  click(sources);
  const list = document.querySelector(popup)!;
  expect(list.textContent).toContain('Web source');
  expect(list.textContent).toContain('data.csv');
  expect(list.querySelector('[data-web-shell-footnote-card]')).toBeNull();
  click(list.querySelector('[aria-label="Open source Web source"]'));
  expect(open).toHaveBeenCalledWith(entries[0]);
});

// 【補足】一覧の項目を開いた後、ポップオーバーが閉じてフォーカスがボタン（trigger）へ戻ること。
// キーボード利用者がフォーカスを見失わないようにするためのアクセシビリティ要件。
it('returns keyboard focus to the trigger after activating a source', () => {
  const open = vi.fn();
  render(
    <AssistantMessage
      content="Report"
      showFooterActions
      turnSources={entries}
      onSourceOpen={open}
    />,
  );
  const trigger = container.querySelector<HTMLButtonElement>(selector)!;
  click(trigger);
  const row = document.querySelector<HTMLButtonElement>(
    '[aria-label="Open source Web source"]',
  )!;
  act(() => row.focus());
  click(row);
  expect(open).toHaveBeenCalledWith(entries[0]);
  expect(document.querySelector(popup)).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

// 【補足】Esc キー、または項目の選択でポップオーバーを閉じた後の、ホバー挙動の検証。手順:
// 1. ホバー → 離脱（250ms 経過）で閉じることをまず確認（閉じる遅延は 200ms）。
// 2. フォーカスで開き、行にフォーカス → Esc / クリックで閉じ、フォーカスはボタンへ戻る。
// 3. その後ホバーで開き、離れると閉じる（フォーカスがボタンに残っていても閉じる）ことを 2 回確認。
//    フォーカス復帰直後の状態が「開きっぱなし」として扱われないことが要点。
// 4. 一度 blur → 再フォーカスすると通常のフォーカスとして扱われ、ホバーを離れても開いたままになる。
// pointerover/pointerout は MouseEvent で代用し、relatedTarget で「body へ出た」ことを表している。
it.each(['Escape', 'source activation'])(
  'dismisses re-hovered sources after %s without losing keyboard focus',
  (action) => {
    vi.useFakeTimers();
    render(
      <AssistantMessage
        content="Report"
        showFooterActions
        turnSources={entries}
        onSourceOpen={vi.fn()}
      />,
    );
    const trigger = container.querySelector<HTMLButtonElement>(selector)!;
    const hover = () =>
      act(() => {
        trigger.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      });
    const leave = () => {
      act(() =>
        trigger.dispatchEvent(
          new MouseEvent('pointerout', {
            bubbles: true,
            relatedTarget: document.body,
          }),
        ),
      );
      act(() => vi.advanceTimersByTime(250));
    };
    hover();
    leave();
    expect(document.querySelector(popup)).toBeNull();

    act(() => trigger.focus());
    const row = document.querySelector<HTMLButtonElement>(
      '[aria-label="Open source Web source"]',
    )!;
    act(() => row.focus());
    if (action === 'Escape') {
      act(() =>
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        ),
      );
    } else {
      click(row);
    }
    expect(document.querySelector(popup)).toBeNull();
    expect(document.activeElement).toBe(trigger);
    for (let i = 0; i < 2; i++) {
      hover();
      expect(document.querySelector(popup)).not.toBeNull();
      leave();
      expect(document.querySelector(popup)).toBeNull();
      expect(document.activeElement).toBe(trigger);
    }

    act(() => trigger.blur());
    act(() => trigger.focus());
    hover();
    leave();
    expect(document.querySelector(popup)).not.toBeNull();
    expect(document.activeElement).toBe(trigger);
  },
);

// 【補足】ホスト側の onSourceOpen がフォーカスを別の要素（プレビュー画面など）へ移した場合は、
// それを尊重してボタンへフォーカスを奪い返さないこと。
it('preserves focus when the host moves it into the source preview', () => {
  const target = document.createElement('button');
  document.body.append(target);
  try {
    render(
      <AssistantMessage
        content="Report"
        showFooterActions
        turnSources={entries}
        onSourceOpen={() => target.focus()}
      />,
    );
    click(container.querySelector(selector));
    const row = document.querySelector<HTMLButtonElement>(
      '[aria-label="Open source Web source"]',
    )!;
    act(() => row.focus());
    click(row);
    expect(document.querySelector(popup)).toBeNull();
    expect(document.activeElement).toBe(target);
  } finally {
    target.remove();
  }
});

// 【補足】Web Shell が Shadow DOM 内に埋め込まれ、ポップオーバーがシャドウルート内のポータルに
// 描画されるケース。document.activeElement はシャドウホスト（host）しか返さないため、
// シャドウ内部まで見てフォーカスを判定・復帰できているかを確認する。
it('returns focus after activating a source inside a shadow portal', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const portal = document.createElement('div');
  host.attachShadow({ mode: 'open' }).append(portal);
  try {
    render(
      <WebShellPortalRootContext.Provider value={portal}>
        <AssistantMessage
          content="Report"
          showFooterActions
          turnSources={entries}
          onSourceOpen={vi.fn()}
        />
      </WebShellPortalRootContext.Provider>,
    );
    const trigger = container.querySelector<HTMLButtonElement>(selector)!;
    click(trigger);
    const row = portal.querySelector<HTMLButtonElement>(
      '[aria-label="Open source Web source"]',
    )!;
    act(() => row.focus());
    expect(document.activeElement).toBe(host);
    click(row);
    expect(portal.querySelector(popup)).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    host.remove();
  }
});

// 【補足】ターンの情報源が無いとき、脚注の数を代わりに「N sources」として出さないこと。
// 脚注は本文内の脚注トリガー（'2'）として表示されるだけで、情報源ボタンとは別物。
it('never substitutes footnote counts when turn sources are absent', () => {
  render(
    <AssistantMessage
      content={'Report[^a][^b].\n\n[^a]: One.\n[^b]: Two.'}
      showFooterActions
    />,
  );
  expect(container.querySelector(selector)).toBeNull();
  expect(
    container.querySelector('[data-web-shell-footnote-trigger]')?.textContent,
  ).toBe('2');
  expect(
    container.querySelector('[data-web-shell-footnote-sources-trigger]'),
  ).toBeNull();
});

// 【補足】カスタマイズの情報源アイコン関数（getAssistantSourcesIcon）にはターンの全情報源リストが渡り、
// その戻り値がボタンのアイコンに使われる。本文中の脚注アイコン（getInlineFootnoteIcon）とは独立しており、
// 互いの設定が混ざらないことを確認する（脚注用の位置補正クラス -translate-y-px も付かない）。
it('passes the full source list to its icon callback independently of inline footnote icons', () => {
  const icon = vi.fn<WebShellSourceIconResolver>(() => '/source-icon.svg');
  const inline = vi.fn(() => '/inline-icon.svg');
  render(
    <WebShellCustomizationProvider
      value={{
        getAssistantSourcesIcon: icon,
        markdown: { getInlineFootnoteIcon: inline },
      }}
    >
      <AssistantMessage
        content={'Report[^a].\n\n[^a]: Note.'}
        showFooterActions
        turnSources={entries}
      />
    </WebShellCustomizationProvider>,
  );
  expect(icon).toHaveBeenCalledWith(entries);
  expect(mask()).toContain('/source-icon.svg');
  expect(
    container
      .querySelector(`${selector} span`)
      ?.classList.contains('-translate-y-px'),
  ).toBe(false);
  expect(
    container
      .querySelector('[data-web-shell-footnote-trigger] span')
      ?.getAttribute('style'),
  ).toContain('/inline-icon.svg');
});

// 【補足】ホストが返すアイコン値が未指定・空、または危険な URL（javascript: スキーム、data: の SVG）の場合は
// 採用せず、既定アイコン（カスタマイズ無しで描画したときと同じ mask-image）にフォールバックすること。
// 任意の URL を CSS に流し込むとスクリプト実行や偽装表示のリスクがあるための安全策。
it.each([
  undefined,
  null,
  '',
  'javascript:alert(1)',
  'data:image/svg+xml;base64,PHN2Zz4=',
])('uses the default source icon for %s', (value) => {
  render(
    <AssistantMessage
      content="Report"
      showFooterActions
      turnSources={entries}
    />,
  );
  const fallback = mask();
  render(
    <WebShellCustomizationProvider
      value={{ getAssistantSourcesIcon: () => value }}
    >
      <AssistantMessage
        content="Report"
        showFooterActions
        turnSources={entries}
      />
    </WebShellCustomizationProvider>,
  );
  expect(mask()).toBe(fallback);
});

// 【補足】ホストのアイコン関数が例外を投げても画面全体を壊さない（例外を握りつぶして既定アイコン）こと。
// さらに、一覧を開いている最中に情報源が 0 件になったら、ボタンと開いていたポップオーバーの両方が消えること。
it('contains icon exceptions and removes an open source view when the list disappears', () => {
  const customization = {
    getAssistantSourcesIcon: () => {
      throw new Error('Host icon');
    },
  };
  const tree = (withSources: boolean) => (
    <WebShellCustomizationProvider value={customization}>
      <AssistantMessage
        content="Report"
        showFooterActions
        turnSources={withSources ? entries : []}
      />
    </WebShellCustomizationProvider>
  );
  render(tree(true));
  click(container.querySelector(selector));
  expect(document.querySelector(popup)).not.toBeNull();
  render(tree(false));
  expect(container.querySelector(selector)).toBeNull();
  expect(document.querySelector(popup)).toBeNull();
});

// 【補足】トランスクリプト全体（WebShellTranscript）での検証。各ターンの情報源はそのターンにだけ表示され、
// 途中の assistant ブロック（'step'）や thinking ではなく、ターンの最終回答にだけボタンが付く。
// 別セッション（'foreign'）の参照は無視されるので、結果は ['1 source', '2 sources'] になる。
// block はトランスクリプトのブロックを作るヘルパー（必要最小限のフィールドだけ持たせて型アサーション）。
it('keeps read-only source data scoped to its turn and renders the footer only on final answers', () => {
  const block = (
    id: string,
    kind: 'user' | 'assistant' | 'thinking',
    text: string,
  ): DaemonTranscriptBlock =>
    ({
      id,
      kind,
      text,
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    }) as DaemonTranscriptBlock;
  const blocks = [
    block('one', 'user', 'First question'),
    block('step', 'assistant', 'Intermediate'),
    block('thinking', 'thinking', 'Thinking'),
    block('answer-one', 'assistant', 'First report'),
    block('two', 'user', 'Second question'),
    block('answer-two', 'assistant', 'Second report'),
  ];
  render(
    <WebShellTranscript
      blocks={blocks}
      collapseCompletedTurns={false}
      sourceSessionId="session"
      sources={[web, file]}
      sourceReferences={[
        { sessionId: 'session', turnId: 'one', sourceId: web.id },
        { sessionId: 'session', turnId: 'two', sourceId: web.id },
        { sessionId: 'session', turnId: 'two', sourceId: file.id },
        { sessionId: 'foreign', turnId: 'one', sourceId: file.id },
      ]}
    />,
  );
  expect(
    [...container.querySelectorAll(selector)].map((node) => node.textContent),
  ).toEqual(['1 source', '2 sources']);
});

// 【補足】メッセージ行はキャッシュ（メモ化）されているが、情報源一覧があとから届いたり消えたりしたときは、
// ユーザー操作なしで行が再描画されることを確認する（0 件 → 1 件 → 0 件）。
it('updates cached message rows after sources arrive without another user interaction', () => {
  const blocks = [
    {
      id: 'question',
      kind: 'user',
      text: 'Question',
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    },
    {
      id: 'answer',
      kind: 'assistant',
      text: 'Answer',
      createdAt: 2,
      updatedAt: 2,
      clientReceivedAt: 2,
    },
  ] as DaemonTranscriptBlock[];
  const refs = [{ sessionId: 'session', turnId: 'question', sourceId: web.id }];
  const tree = (sources: readonly SessionSource[]) => (
    <WebShellTranscript
      blocks={blocks}
      sourceSessionId="session"
      sources={sources}
      sourceReferences={refs}
    />
  );
  render(tree([]));
  expect(container.querySelector(selector)).toBeNull();
  render(tree([web]));
  expect(container.querySelector(selector)?.textContent).toBe('1 source');
  render(tree([]));
  expect(container.querySelector(selector)).toBeNull();
});

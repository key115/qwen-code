// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TurndownService from 'turndown';
import { WebShellCustomizationProvider } from '../../customization';
import { getTranslator, I18nProvider } from '../../i18n';
import { getSelectedReplyContent } from '../../utils/selectionClipboard';
import { getSelectedReplyText as getTranscriptSelectedReplyText } from '../../utils/selectionClipboard.transcript-stub';
import type { SessionContentGenerator } from './AssistantMessage';
import { WebShellPortalRootContext } from '../../portalRoot';
import styles from './AssistantMessage.module.css';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';

// 【補足】このファイルの役割: ./AssistantMessage.tsx（アシスタント返信と思考 thinking の表示コンポーネント）の
// 振る舞いを jsdom 上で網羅的に検証するテスト。主な対象:
// - 思考（ThinkingMessage）: ラベル・経過時間・開閉・ドキュメントモード・中国語翻訳ボタン（LLM 呼び出し）
// - 返信本文: ストリーミング中の Markdown 間引き描画、表、コピー（本文/Markdown 原文）、クリップボード失敗時の代替
// - フッター: ツールチップ、満足/不満足ボタン、「ここから新しいチャット」（ブランチ）
// - Mod 行（./mod-rows.ts, ./ModAssistantMessage.tsx）: 拡張 Mod による返信・思考の書き換え
// - マルチエージェント（agent / squad）返信の表示、選択コピーのポップオーバー、選択範囲の Markdown 化
// 関連: ../../utils/selectionClipboard.ts（選択範囲→テキスト/Markdown 変換）、../../transcriptRenderMode.tsx（表示モード）。
// 【補足】IS_REACT_ACT_ENVIRONMENT=true は React に「テストでは act() で更新を包む」ことを伝える設定。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】WebShellContexts を CompactModeContext だけのスタブに差し替え、重い依存の読み込みを避ける。
vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
  };
});

// 【補足】モック登録後にテスト対象を動的 import する（トップレベル await。ESM のため可能）。
// vi.mock は巻き上げられるので静的 import でも効くが、ここでは読み込み順を明示している。
const {
  AssistantMessage,
  ThinkingMessage,
  formatThinkingDuration,
  getThinkingSummaryKey,
} = await import('./AssistantMessage');
const { ModRowAsker, ModRowAskerContext } = await import('./mod-rows');
const { ModAssistantMessage, ModRowsProvider } = await import(
  './ModAssistantMessage'
);

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】各テスト後: マウントした React ルートを unmount して DOM から除去し、
// 偽タイマー（fake timers）とスパイ（spyOn）を元に戻す。テスト間の状態漏れを防ぐ。
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】テスト用の描画ヘルパー。I18nProvider（UI 言語）・TranscriptRenderModeProvider（表示モード）・
// TranscriptDocumentExpandedProvider（ドキュメントモードで全体を展開するか）で包んでマウントする。
// renderMode: 'interactive'＝通常の操作可能な画面、'readonly'＝読み取り専用トランスクリプト、
// 'document'＝`/export html` 等の静的エクスポート文書。
function render(
  node: ReactNode,
  language: 'en' | 'zh-CN' | 'zh-TW' = 'en',
  renderMode: TranscriptRenderMode = 'interactive',
  documentExpanded = true,
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <TranscriptRenderModeProvider value={renderMode}>
          <TranscriptDocumentExpandedProvider value={documentExpanded}>
            {node}
          </TranscriptDocumentExpandedProvider>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

// 【補足】「ライブで観測した思考が durationMs 後に完了した」状態を作るヘルパー。
// 1. システム時刻 0 でストリーミング中（isStreaming=true）として描画
// 2. 時刻を durationMs に進めてストリーミング終了（false）で再描画
// これで ThinkingMessage が「思考中を観測→完了」と判断し、所要時間付きのラベルを固定表示する。
// vitest の setSystemTime は偽タイマー未使用でも Date.now() などの日時取得だけは差し替えるので、ここでは実タイマーのままでよい。
function renderCompletedThinking(
  durationMs: number,
  language: 'en' | 'zh-CN' = 'en',
): HTMLElement {
  vi.setSystemTime(0);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const tree = (isStreaming: boolean) => (
    <I18nProvider language={language}>
      <ThinkingMessage
        content="private chain of thought"
        isStreaming={isStreaming}
        timestamp={0}
      />
    </I18nProvider>
  );
  act(() => root.render(tree(true)));
  vi.setSystemTime(durationMs);
  act(() => root.render(tree(false)));
  return container;
}

// 【補足】思考表示のロジック（ラベルのキー選択、時間の整形、開閉、翻訳）を検証するグループ。
describe('AssistantMessage thinking logic', () => {
  // 【補足】ストリーミング中は「思考中」ラベル（thinking.running）を使うこと。
  it('uses the running summary while streaming before answer content', () => {
    expect(getThinkingSummaryKey({ isStreaming: true })).toBe(
      'thinking.running',
    );
  });

  // 【補足】完了後は 'thinking.done'。ただし所要時間が 1 秒未満なら「少しだけ考えた」（thinking.doneBriefly）になる境界値を確認。
  it('uses the finished summary after streaming ends', () => {
    expect(getThinkingSummaryKey({ isStreaming: false })).toBe('thinking.done');
    expect(getThinkingSummaryKey({})).toBe('thinking.done');
    expect(getThinkingSummaryKey({ durationMs: 999 })).toBe(
      'thinking.doneBriefly',
    );
    expect(getThinkingSummaryKey({ durationMs: 1000 })).toBe('thinking.done');
  });

  // 【補足】経過時間の整形: 負値・0 も最低 1s、四捨五入、1 分以上は "Xm Ys"、秒が 0 なら "Xm" のみ。
  it('formats thinking durations', () => {
    expect(formatThinkingDuration(-1000)).toBe('1s');
    expect(formatThinkingDuration(0)).toBe('1s');
    expect(formatThinkingDuration(1499)).toBe('1s');
    expect(formatThinkingDuration(59_400)).toBe('59s');
    expect(formatThinkingDuration(65_000)).toBe('1m 5s');
    expect(formatThinkingDuration(120_000)).toBe('2m');
  });

  // 【補足】履歴から再生された完了済み思考は所要時間が分からないので、時間なしの "Done thinking" を表示する。
  it('keeps replayed completed thinking durationless', () => {
    const container = render(
      <ThinkingMessage content="private chain of thought" timestamp={0} />,
    );

    expect(container.textContent).toContain('Done thinking');
    expect(container.textContent).not.toContain('Thought for');
  });

  // 【補足】ドキュメントモード（エクスポート文書）では思考を展開表示し、開閉ボタン（aria-expanded）は持たない。
  it('keeps thinking content expanded and inert in document mode', () => {
    const container = render(
      <ThinkingMessage content="document thinking detail" timestamp={0} />,
      'en',
      'document',
    );

    expect(container.textContent).toContain('document thinking detail');
    expect(container.querySelector('[aria-expanded]')).toBeNull();
  });

  // 【補足】ドキュメント全体の「折りたたみ」設定（documentExpanded=false）に従って本文を隠すが、ボタンは無効化のまま。
  it('honors the document-wide collapsed state without enabling controls', () => {
    const container = render(
      <ThinkingMessage content="document thinking detail" timestamp={0} />,
      'en',
      'document',
      false,
    );

    expect(container.textContent).not.toContain('document thinking detail');
    expect(container.querySelector('button')?.hasAttribute('disabled')).toBe(
      true,
    );
  });

  // 【補足】ライブ観測した思考の完了ラベルを境界値（999ms / 1000ms）で検証し、展開後もラベルが変わらないことを確認。
  // it.each の %d にはテーブルの第 1 要素が入る。`as const` はリテラル型として固定するための TypeScript 構文。
  it.each([
    [999, 'Thought briefly'],
    [1000, 'Thought for 1s'],
  ] as const)(
    'shows the completed label for a %dms live thought',
    (durationMs, expectedLabel) => {
      const container = renderCompletedThinking(durationMs);

      expect(container.textContent).toContain(expectedLabel);
      const toggle = container.querySelector<HTMLButtonElement>('button');
      act(() => toggle?.click());
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(container.textContent).toContain(expectedLabel);
    },
  );

  // 【補足】簡体中国語での「短時間の思考」ラベルの翻訳を確認。
  it('localizes a brief completed thought in Simplified Chinese', () => {
    const container = renderCompletedThinking(999, 'zh-CN');

    expect(container.textContent).toContain('思考片刻');
  });

  // 【補足】繁体中国語 UI でも翻訳ボタン（title="翻譯"）が出て、LLM へのプロンプトが繁体字への翻訳を指示すること。
  // generateContent はセッションの LLM 生成関数のモックで、async generator（async function*）で
  // 'delta'（差分テキスト）→'done'（完了・トークン数）というストリーミングイベントを順に返す。
  it('offers the zh-TW thought translation and asks for Traditional Chinese', async () => {
    const prompts: string[] = [];
    const generateContent: SessionContentGenerator = async function* (prompt) {
      prompts.push(prompt);
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'r1',
        seq: 0,
        text: '譯文',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'r1',
        model: 'fast-model',
        modelSource: 'fast' as const,
        inputTokens: 1,
        outputTokens: 1,
      };
    };
    const container = render(
      <ThinkingMessage
        content="zh-TW thought to translate"
        timestamp={0}
        generateContent={generateContent}
      />,
      'zh-TW',
    );
    const button =
      container.querySelector<HTMLButtonElement>('button[title="翻譯"]');
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    expect(prompts[0]).toContain('into Traditional Chinese');
  });

  // 【補足】ストリーミング中は「Thinking 2s」のように経過時間付きで表示し、本文は既定で折りたたまれていること。
  // ヘッダー（ボタンの親 div）をクリックして開閉できることも確認する。
  it('keeps the duration while thinking is running', () => {
    vi.setSystemTime(2_000);

    const container = render(
      <ThinkingMessage
        content="private chain of thought"
        isStreaming
        timestamp={0}
      />,
    );

    expect(container.textContent).toContain('Thinking 2s');
    expect(container.textContent).not.toContain('private chain of thought');

    const toggle = container.querySelector<HTMLButtonElement>('button');
    act(() => toggle?.parentElement?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('private chain of thought');

    act(() => toggle?.parentElement?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('private chain of thought');
  });

  // 【補足】チャンクごとに content が変わっても経過時間用の setInterval を作り直さないこと（性能・タイマー漏れ対策）。
  // 実装側は content 文字列ではなく hasContent（真偽値）を effect の依存に使っている。
  it('does not recreate the elapsed timer on every streamed chunk', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const tree = (content: string, isStreaming: boolean) => (
      <I18nProvider language="en">
        <ThinkingMessage
          content={content}
          isStreaming={isStreaming}
          timestamp={0}
        />
      </I18nProvider>
    );
    act(() => root.render(tree('first', true)));
    const intervalCountAfterMount = setIntervalSpy.mock.calls.length;

    act(() => root.render(tree('first second', true)));
    act(() => root.render(tree('first second third', true)));

    expect(setIntervalSpy.mock.calls.length).toBe(intervalCountAfterMount);
  });

  // 【補足】content が undefined（型を無理に通した異常系）のときはタイマーを開始しないこと。
  // `as unknown as string` は型チェックを回避する二段キャスト（Java の無理なキャストに近い）。
  it('does not start the elapsed timer for undefined content', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const intervalCountBeforeRender = setIntervalSpy.mock.calls.length;

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ThinkingMessage
            content={undefined as unknown as string}
            isStreaming
            timestamp={0}
          />
        </I18nProvider>,
      ),
    );

    expect(setIntervalSpy.mock.calls.length).toBe(intervalCountBeforeRender);
  });

  // 【補足】翻訳の流れを一通り検証する:
  // 1. 完了済みの思考で翻訳ボタンが出る
  // 2. クリックで LLM を呼び、翻訳結果とトークン数（发送 Token / 生成 Token）をポップオーバーに表示
  // 3. 閉じて再度開いても、メモリ上のキャッシュを再利用して LLM を再呼び出ししない
  // 4. 「重新翻译」（再翻訳）ボタンでは明示的にもう一度 LLM を呼ぶ
  // ポップオーバーはポータルで document.body 直下に描画されるため、container ではなく document.body を検索している。
  it('only translates completed thinking and reuses the in-memory result', async () => {
    const generateContent = vi.fn(async function* () {
      yield {
        v: 1 as const,
        type: 'started' as const,
        requestId: 'request-1',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
      yield {
        v: 1 as const,
        type: 'thinking' as const,
        requestId: 'request-1',
      };
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'request-1',
        seq: 0,
        text: '翻译结果',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'request-1',
        model: 'fast-model',
        modelSource: 'fast' as const,
        inputTokens: 12,
        outputTokens: 4,
      };
    });
    const container = render(
      <ThinkingMessage
        content="private chain of thought"
        generateContent={generateContent}
      />,
      'zh-CN',
    );
    const translateButton =
      container.querySelector<HTMLButtonElement>('button[title="翻译"]');
    expect(translateButton).not.toBeNull();
    expect(translateButton?.tagName).toBe('BUTTON');

    const thinkingToggle = container.querySelector<HTMLButtonElement>(
      'button[title="展开思考"]',
    );
    act(() => thinkingToggle?.click());

    await act(async () => translateButton?.click());
    expect(document.body.textContent).toContain('翻译结果');
    expect(document.body.textContent).toContain('发送 Token：12');
    expect(document.body.textContent).toContain('生成 Token：4');

    const closeButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === '关闭');
    expect(closeButton?.disabled).toBe(false);
    act(() => closeButton?.click());
    expect(document.body.textContent).not.toContain('思考翻译');

    await act(async () => translateButton?.click());
    expect(generateContent).toHaveBeenCalledTimes(1);

    const retranslateButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === '重新翻译');
    await act(async () => retranslateButton?.click());
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  // 【補足】翻訳ボタンは UI 言語が中国語のときだけ表示される（英語 UI では出ない）。
  it('only offers translation when the UI language is Chinese', () => {
    const container = render(
      <ThinkingMessage
        content="private chain of thought"
        generateContent={async function* () {}}
      />,
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title="Expand thinking"]')
        ?.click(),
    );
    expect(container.querySelector('button[title="Translate"]')).toBeNull();
  });

  // 【補足】生成が 'done' まで進んだのに翻訳テキストが 1 文字も来なかった場合は「翻译失败」（失敗）を表示し、
  // 「翻訳中…」のままにならないこと。
  it('shows a failure when generation completes without translated text', async () => {
    const generateContent = async function* () {
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'empty-translation',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
    };
    const container = render(
      <ThinkingMessage
        content="private chain of thought that fails"
        generateContent={generateContent}
      />,
      'zh-CN',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="翻译"]')
        ?.click();
    });

    expect(document.body.textContent).toContain('翻译失败');
    expect(document.body.textContent).not.toContain('正在翻译…');
  });

  // 【補足】翻訳中にポップオーバーの「取消」（キャンセル）を押すと、generateContent に渡した
  // AbortSignal（中断シグナル）が aborted になり、ポップオーバーも閉じること。
  // モックは abort イベントが来るまで待機し続ける Promise で「進行中のリクエスト」を再現している。
  it('cancels an in-flight translation from the popover footer', async () => {
    let requestSignal: AbortSignal | undefined;
    const generateContent = vi.fn(async function* (
      _prompt: string,
      opts?: { signal?: AbortSignal },
    ) {
      requestSignal = opts?.signal;
      yield {
        v: 1 as const,
        type: 'started' as const,
        requestId: 'cancel-translation',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
      await new Promise<void>((resolve) => {
        requestSignal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const container = render(
      <ThinkingMessage
        content="private chain of thought to cancel"
        generateContent={generateContent}
      />,
      'zh-CN',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="翻译"]')
        ?.click();
    });
    const cancelButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === '取消');
    expect(cancelButton?.disabled).toBe(false);
    await act(async () => cancelButton?.click());

    expect(requestSignal?.aborted).toBe(true);
    expect(document.body.textContent).not.toContain('思考翻译');
  });

  // 【補足】翻訳用 LLM が 'thinking' イベント（モデルが推論中）を送ってきたら「思考中…」を表示すること。
  // gate（外から resolve できる Promise）で生成を途中で止め、表示を確認してから続きを流している。
  it('shows a thinking status when generation emits thinking', async () => {
    let continueGeneration: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      continueGeneration = resolve;
    });
    const generateContent = async function* () {
      yield {
        v: 1 as const,
        type: 'started' as const,
        requestId: 'request-thinking',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
      yield {
        v: 1 as const,
        type: 'thinking' as const,
        requestId: 'request-thinking',
      };
      await gate;
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'request-thinking',
        seq: 0,
        text: '翻译结果',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'request-thinking',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
    };
    const container = render(
      <ThinkingMessage
        content="private chain of thought with thinking status"
        generateContent={generateContent}
      />,
      'zh-CN',
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title="展开思考"]')
        ?.click(),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="翻译"]')
        ?.click();
    });
    expect(document.body.textContent).toContain('思考中…');

    await act(async () => continueGeneration?.());
    expect(document.body.textContent).toContain('翻译结果');
  });

  // 【補足】思考がまだストリーミング中のときは翻訳ボタンを出さない（内容が確定していないため）。
  it('does not offer translation while thinking is streaming', () => {
    const container = render(
      <ThinkingMessage
        content="private chain of thought"
        isStreaming
        generateContent={async function* () {}}
      />,
      'zh-CN',
    );

    expect(container.querySelector('button[title="翻译"]')).toBeNull();
  });
});

// 【補足】ストリーミング中の返信本文の描画の間引き（throttle）を検証するグループ。
describe('AssistantMessage streaming markdown', () => {
  // 【補足】ストリーミング中は Markdown の再描画を 80ms 間隔に制限し（チャンクごとに描き直すと重いため）、
  // ストリーミング終了（isStreaming=false）時の最終内容は待たずに即座に反映すること。
  it('limits intermediate renders and flushes final content immediately', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const tree = (content: string, isStreaming: boolean) => (
      <I18nProvider language="en">
        <AssistantMessage content={content} isStreaming={isStreaming} />
      </I18nProvider>
    );

    act(() => root.render(tree('first', true)));
    act(() => root.render(tree('first second', true)));
    expect(container.textContent).toContain('first');
    expect(container.textContent).not.toContain('second');

    act(() => vi.advanceTimersByTime(80));
    expect(container.textContent).toContain('first second');

    act(() => root.render(tree('first second final', false)));
    expect(container.textContent).toContain('first second final');
  });

  // 【補足】前の内容の続きではない（単調増加でない）内容が来た場合は、間引かずに即座に置き換えること。
  // 【推測】再生成などで返信が丸ごと差し替わったケースを想定している。
  it('shows non-monotonic streaming content immediately', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const tree = (content: string, isStreaming: boolean) => (
      <I18nProvider language="en">
        <AssistantMessage content={content} isStreaming={isStreaming} />
      </I18nProvider>
    );

    act(() => root.render(tree('old response text', true)));
    expect(container.textContent).toContain('old response text');

    act(() => root.render(tree('new unrelated text', true)));
    expect(container.textContent).toContain('new unrelated text');
    expect(container.textContent).not.toContain('old response text');
  });
});

// 【補足】フッターのアクションボタンのツールチップを検証するグループ。
describe('AssistantMessage footer tooltips', () => {
  // 【補足】各ボタンにキーボードでフォーカスすると、ローカライズ済みのツールチップが
  // Web Shell のポータルルート（WebShellPortalRootContext で渡した要素）に表示されること。
  // - ネイティブの title 属性は使わない（二重表示防止）
  // - aria-describedby でツールチップと関連付ける（スクリーンリーダー対応）
  // - ツールチップがメッセージのコンテナ内には描画されない（ポータル経由であることの確認）
  it.each([
    [
      'en',
      [
        'Copy content',
        'Copy Markdown source',
        'Satisfied',
        'Not satisfied',
        'New chat from here',
      ],
    ],
    [
      'zh-CN',
      ['复制内容', '复制 Markdown 源文', '满意', '不满意', '从此处新建对话'],
    ],
  ] as const)(
    'shows localized tooltips in the Web Shell portal on keyboard focus in %s',
    async (language, labels) => {
      const portal = document.createElement('div');
      document.body.appendChild(portal);
      try {
        const container = render(
          <WebShellPortalRootContext.Provider value={portal}>
            <AssistantMessage
              content="answer"
              showFooterActions
              showAssistantFeedback
              showBranchAction
              onBranchSession={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>,
          language,
        );
        expect(container.querySelector('.lucide-split')).not.toBeNull();
        for (const label of labels) {
          const button = container.querySelector<HTMLButtonElement>(
            `button[aria-label="${label}"]`,
          )!;
          expect(button).not.toBeNull();
          expect(button.hasAttribute('title')).toBe(false);
          await act(async () => button.focus());
          const tooltip = portal.querySelector('[role="tooltip"]')!;
          expect(tooltip?.textContent).toBe(label);
          expect(button.getAttribute('aria-describedby')).toBe(tooltip.id);
          expect(container.querySelector('[role="tooltip"]')).toBeNull();
          await act(async () => button.blur());
        }
      } finally {
        portal.remove();
      }
    },
  );
});

// 【補足】「ここから新しいチャット」（セッションのブランチ）ボタンを検証するグループ。
describe('AssistantMessage branch action', () => {
  // 【補足】ホストの onBranchSession が返す Promise が解決するまでボタンを無効化し、二重実行を防ぐこと。
  // resolveBranch に resolve を退避しておき、任意のタイミングで解決させている。
  it('disables the selected action while the branch request is pending', async () => {
    let resolveBranch!: () => void;
    const onBranchSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveBranch = resolve;
        }),
    );
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showBranchAction
        onBranchSession={onBranchSession}
      />,
    );
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New chat from here"]',
    );

    act(() => button?.click());
    expect(button?.disabled).toBe(true);
    expect(onBranchSession).toHaveBeenCalledOnce();

    await act(async () => resolveBranch());
    expect(button?.disabled).toBe(false);
  });

  // 【補足】ホスト側のハンドラが reject しても、未処理の Promise 拒否（unhandledrejection）を漏らさず、
  // ボタンも再び押せる状態に戻ること。
  it('does not leak host branch handler rejections', async () => {
    const onBranchSession = vi
      .fn()
      .mockRejectedValue(new Error('host failure'));
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    try {
      const container = render(
        <AssistantMessage
          content="answer"
          showFooterActions
          showBranchAction
          onBranchSession={onBranchSession}
        />,
      );
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="New chat from here"]',
      );

      await act(async () => {
        button?.click();
      });
      // Flush microtasks so a leaked rejection would surface.
      // マイクロタスクを流し切り、もし拒否が漏れていればここで表面化させる。
      await act(async () => {});

      expect(onBranchSession).toHaveBeenCalledOnce();
      expect(button?.disabled).toBe(false);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
    }
  });
});

// 【補足】返信中の Markdown 表の描画モードを検証するグループ。
describe('AssistantMessage markdown tables', () => {
  const tableMarkdown = [
    '| Team | Score |',
    '| --- | ---: |',
    '| Alpha | 10 |',
  ].join('\n');

  // 【補足】カスタマイズ設定 markdownTableMode='advanced' のとき、コピーボタンや行詳細ボタン付きの高機能な表になること。
  it('uses advanced tables when configured', () => {
    const container = render(
      <WebShellCustomizationProvider value={{ markdownTableMode: 'advanced' }}>
        <AssistantMessage content={tableMarkdown} />
      </WebShellCustomizationProvider>,
    );

    expect(
      container.querySelector(
        '[data-selection-copy-table] button[aria-label="Copy"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="View details for row 1"]'),
    ).not.toBeNull();
  });

  // 【補足】ストリーミング中は表が未完成の可能性があるため、高機能表にせず素の <table> のままにすること。
  it('keeps streaming assistant tables plain', () => {
    const container = render(
      <AssistantMessage content={tableMarkdown} isStreaming />,
    );

    expect(container.querySelector('table')).not.toBeNull();
    expect(
      container.querySelector(
        '[data-selection-copy-table] button[aria-label="Copy"]',
      ),
    ).toBeNull();
  });
});

// 【補足】Mod（セッションに読み込まれた拡張）が返信本文を書き換える「Mod 行」機能を検証するグループ。
// ModRowAsker に渡す ask 関数をモックし、Mod の回答（answered + 書き換え後の props）を返させる。
describe('AssistantMessage Mod rows', () => {
  // 【補足】指定テキストへの書き換えを回答するモック ask 関数を作るヘルパー。
  const answered = (text: string, isFirstOfReply = true) =>
    vi.fn(async () => ({
      status: 'answered' as const,
      props: { text, isFirstOfReply },
    }));

  // 【補足】完了した返信を Mod の書き換え結果（ここでは中国語訳）で描画しつつ、
  // 「コピー」ボタンでは書き換え前の原文をコピーすること。
  // - ask には { component: 'AssistantMessage', props: { text, isFirstOfReply } } が渡る
  //   （直前にも assistant メッセージがあるので isFirstOfReply=false）
  // - 原文は hidden 要素に保持され、プレーンテキストコピーの元になる
  // navigator はグローバルを vi.stubGlobal で差し替えてクリップボードをモックしている。
  it("draws the Mods' rewrite of a complete reply and copies the original", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const ask = answered('**你好**', false);
      const content = '**Hello**';
      const container = render(
        <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
          <ModRowsProvider
            messages={[
              { id: 'earlier', role: 'assistant', content: 'Earlier' },
              { id: 'reply', role: 'assistant', content },
            ]}
          >
            <ModAssistantMessage
              messageId="reply"
              content={content}
              showFooterActions
            />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>,
      );
      await act(async () => {});
      expect(ask).toHaveBeenCalledWith({
        component: 'AssistantMessage',
        props: { text: '**Hello**', isFirstOfReply: false },
      });
      const body = container.querySelector(`.${styles.content}`)!;
      expect(body.textContent).toBe('你好');
      expect(container.querySelector('[hidden]')?.textContent).toBe('Hello');
      for (const [label, expected] of [
        ['Copy content', 'Hello'],
        ['Copy Markdown source', '**Hello**'],
      ]) {
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
            .click(),
        );
        expect(writeText).toHaveBeenLastCalledWith(expected);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】原文がブロックされた画像だけ（テキストを抽出すると空）のとき、コピーは Markdown 原文にフォールバックすること。
  it('falls back to the raw source when the original is only a blocked image', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const ask = answered('rewritten', false);
      const content = '![](https://example.com/a.png)';
      const container = render(
        <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
          <ModRowsProvider
            messages={[{ id: 'reply', role: 'assistant', content }]}
          >
            <ModAssistantMessage
              messageId="reply"
              content={content}
              showFooterActions
            />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>,
      );
      await act(async () => {});
      // The hidden document-mode copy source renders the fallback chip; its
      // text must not defeat the empty-extraction raw-markdown fallback.
      // hidden のドキュメントモード用コピー元には代替チップ（"Failed to load"）が描画されるが、
      // その文字列のせいで「抽出結果が空なら Markdown 原文を使う」フォールバックが無効化されてはならない。
      expect(container.querySelector('[hidden]')?.textContent).toBe(
        'Failed to load',
      );
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Copy content"]',
          )!
          .click(),
      );
      expect(writeText).toHaveBeenLastCalledWith(content);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】Mod への問い合わせは「返信が完了し」かつ「画面内に表示された」ときだけ行い、
  // 一度得た回答は画面外に出ても保持する（描き直さない）こと。
  // IntersectionObserver（要素の画面内表示を監視するブラウザ API）を偽クラスで差し替え、
  // コールバックを observers に溜めてテストから手動で呼び出している。
  // ストリーミング中（reply(true)）は observer 自体が作られないことも確認する。
  it('asks for a reply only once it is complete and on screen, and keeps the answer off it', async () => {
    const observers: Array<
      (entries: Array<{ isIntersecting: boolean }>) => void
    > = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(
          callback: (entries: Array<{ isIntersecting: boolean }>) => void,
        ) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const ask = answered('你好');
      const asker = new ModRowAsker(ask);
      const reply = (isStreaming: boolean) => (
        <ModRowAskerContext.Provider value={asker}>
          <ModRowsProvider
            messages={[{ id: 'reply', role: 'assistant', content: 'Hello' }]}
          >
            <ModAssistantMessage
              messageId="reply"
              content="Hello"
              isStreaming={isStreaming}
            />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>
      );
      render(reply(true));
      expect(observers).toHaveLength(0);
      const container = render(reply(false));
      const body = () =>
        container.querySelector(`.${styles.content}`)!.textContent;
      act(() => observers[0]!([{ isIntersecting: false }]));
      expect(ask).not.toHaveBeenCalled();
      await act(async () => observers[0]!([{ isIntersecting: true }]));
      expect(ask).toHaveBeenCalledOnce();
      expect(body()).toBe('你好');
      act(() => observers[0]!([{ isIntersecting: false }]));
      expect(body()).toBe('你好');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】ModRowAskerContext が無い（Mod 機能を使わないホスト）場合は、元の返信をそのまま描画すること。
  it('draws a reply as it is without a Mod row asker', () => {
    const container = render(<AssistantMessage content="Hello" />);
    expect(container.querySelector(`.${styles.content}`)!.textContent).toBe(
      'Hello',
    );
  });
});

// 【補足】思考（ThinkingMessage）に対する Mod 行の書き換えを検証するグループ。
describe('ThinkingMessage Mod rows', () => {
  // Each IntersectionObserver the rows create, by its callback.
  // 【補足】IntersectionObserver を偽物に差し替え、作られた observer のコールバック一覧を返すヘルパー。
  function watchScreen() {
    const observers: Array<
      (entries: Array<{ isIntersecting: boolean }>) => void
    > = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(
          callback: (entries: Array<{ isIntersecting: boolean }>) => void,
        ) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    return observers;
  }

  // 【補足】思考は「完了・展開済み・画面内」の 3 条件がそろったときにだけ Mod に問い合わせ、
  // 回答は画面外に出ても、折りたたみ→再展開しても保持され、問い合わせは 1 回だけであること。
  // 末尾の空行（'\n\n'）は ask に渡す前に取り除かれる。
  it('asks for a thought once it is complete, expanded and on screen, and keeps the answer', async () => {
    const observers = watchScreen();
    try {
      const ask = vi.fn(async () => ({
        status: 'answered' as const,
        props: { text: '先看队列。' },
      }));
      const asker = new ModRowAsker(ask);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const draw = (isStreaming: boolean) =>
        act(() =>
          root.render(
            <I18nProvider language="en">
              <ModRowAskerContext.Provider value={asker}>
                <ModRowsProvider messages={[]}>
                  <ThinkingMessage
                    content={'Check the queue.\n\n'}
                    isStreaming={isStreaming}
                    timestamp={0}
                  />
                </ModRowsProvider>
              </ModRowAskerContext.Provider>
            </I18nProvider>,
          ),
        );
      const toggle = () =>
        act(() =>
          container
            .querySelector<HTMLButtonElement>('button[aria-expanded]')!
            .click(),
        );
      const body = () =>
        container.querySelector(`.${styles.thinkingExpandedWrap}`)?.textContent;

      draw(true);
      toggle();
      expect(body()).toBe('Check the queue.');
      expect(observers).toHaveLength(0);
      draw(false);
      expect(observers).toHaveLength(1);
      act(() => observers[0]!([{ isIntersecting: false }]));
      expect(ask).not.toHaveBeenCalled();
      await act(async () => observers[0]!([{ isIntersecting: true }]));
      expect(ask).toHaveBeenCalledWith({
        component: 'Thinking',
        props: { text: 'Check the queue.' },
      });
      expect(body()).toBe('先看队列。');
      act(() => observers[0]!([{ isIntersecting: false }]));
      expect(body()).toBe('先看队列。');
      toggle();
      expect(body()).toBeUndefined();
      toggle();
      expect(body()).toBe('先看队列。');
      expect(ask).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】Mod が思考を書き換えた後は翻訳ボタンを隠すこと（既に書き換え済みの本文を翻訳しても意味がないため）。
  it('hides the translate button once a Mod rewrote the thought', async () => {
    const ask = vi.fn(async () => ({
      status: 'answered' as const,
      props: { text: '先看队列。' },
    }));
    // jsdom has no IntersectionObserver, so a mounted body counts as shown.
    // jsdom には IntersectionObserver が無いので、マウントされた本文は「表示中」とみなされる。
    const container = render(
      <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
        <ModRowsProvider messages={[]}>
          <ThinkingMessage
            content="Check the queue."
            generateContent={vi.fn()}
            timestamp={0}
          />
        </ModRowsProvider>
      </ModRowAskerContext.Provider>,
      'zh-CN',
    );
    const translate = () => container.querySelector('button[title="翻译"]');
    const toggle = () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-expanded]')!
        .click();
    expect(translate()).not.toBeNull();
    await act(async () => toggle());
    expect(ask).toHaveBeenCalledOnce();
    expect(translate()).toBeNull();
    act(() => toggle());
    expect(translate()).toBeNull();
  });

  // 【補足】同じ key の思考行が別の内容で再利用された（リプレイ後に内容が変わった/同じ）場合に、
  // 前回の Mod 書き換え状態が残らず、翻訳ボタンが復活することを、内容・折りたたみ状態・asker 有無の組み合わせで検証する。
  // 手順: 1. 元の思考を描画→展開→書き換え確認 2.（必要なら折りたたむ）3. 同じ key で再描画
  // 4. ヘッダーの DOM が同一（再マウントされていない）ことを確認 5. 新しい内容で問い合わせ・表示されること。
  it.each([
    { afterReplay: 'Read the file.', collapsed: false, hasAsker: true },
    { afterReplay: 'Read the file.', collapsed: true, hasAsker: true },
    { afterReplay: 'Check the queue.', collapsed: false, hasAsker: true },
    { afterReplay: 'Check the queue.', collapsed: false, hasAsker: false },
    { afterReplay: 'Check the queue.', collapsed: true, hasAsker: true },
    { afterReplay: 'Check the queue.', collapsed: true, hasAsker: false },
  ])(
    'restores Translate for a reused thought row ($afterReplay, collapsed: $collapsed, asker: $hasAsker)',
    async ({ afterReplay, collapsed, hasAsker }) => {
      const original = 'Check the queue.';
      const rewrite = '先看队列。';
      const originalAsker = new ModRowAsker(async () => ({
        status: 'answered',
        props: { text: rewrite },
      }));
      const askAfterReplay = vi.fn(async () => ({
        status: 'answered' as const,
      }));
      const replayAsker = new ModRowAsker(askAfterReplay);
      const generateContent = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const draw = (content: string, asker: typeof originalAsker | undefined) =>
        act(async () =>
          root.render(
            <I18nProvider language="zh-CN">
              <ModRowAskerContext.Provider value={asker}>
                <ModRowsProvider messages={[]}>
                  <ThinkingMessage
                    key="thought-2"
                    content={content}
                    generateContent={generateContent}
                    timestamp={0}
                  />
                </ModRowsProvider>
              </ModRowAskerContext.Provider>
            </I18nProvider>,
          ),
        );
      const summary = () =>
        container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
      const translate = () => container.querySelector('button[title="翻译"]');
      const body = () =>
        container.querySelector(`.${styles.thinkingExpandedWrap}`)?.textContent;

      await draw(original, originalAsker);
      const sameSummary = summary();
      await act(async () => sameSummary.click());
      expect(body()).toBe(rewrite);
      expect(translate()).toBeNull();
      if (collapsed) act(() => sameSummary.click());

      await draw(afterReplay, hasAsker ? replayAsker : undefined);
      expect(summary()).toBe(sameSummary);
      if (collapsed) {
        expect(body()).toBeUndefined();
        expect(askAfterReplay).not.toHaveBeenCalled();
        expect(translate()).not.toBeNull();
        await act(async () => sameSummary.click());
      }
      if (hasAsker) {
        expect(askAfterReplay).toHaveBeenCalledExactlyOnceWith({
          component: 'Thinking',
          props: { text: afterReplay },
        });
      } else {
        expect(askAfterReplay).not.toHaveBeenCalled();
      }
      expect(body()).toBe(afterReplay);
      expect(translate()).not.toBeNull();
    },
  );

  // 【補足】折りたたまれた思考・空白だけの思考・サブエージェントの思考は、いずれも Mod に問い合わせないこと。
  it("asks for neither a collapsed, a blank nor a subagent's thought", () => {
    const observers = watchScreen();
    try {
      const ask = vi.fn();
      const container = render(
        <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
          <ModRowsProvider messages={[]}>
            <ThinkingMessage content="Collapsed thought" timestamp={0} />
            <ThinkingMessage content={' \n'} timestamp={0} />
            <ThinkingMessage
              content="Subagent thought"
              fromSubagent
              timestamp={0}
            />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>,
      );
      const toggles = container.querySelectorAll<HTMLButtonElement>(
        'button[aria-expanded]',
      );
      act(() => {
        toggles[1]!.click();
        toggles[2]!.click();
      });
      expect(
        [...container.querySelectorAll(`.${styles.thinkingExpandedWrap}`)].map(
          (wrap) => wrap.textContent,
        ),
      ).toEqual(['', 'Subagent thought']);
      expect(observers).toHaveLength(0);
      expect(ask).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// 【補足】フッターのコピー機能（描画済みテキストのコピーと Markdown 原文のコピー）を検証するグループ。
describe('AssistantMessage Markdown copy', () => {
  // 【補足】「内容をコピー」と「Markdown 原文をコピー」が独立したフィードバック（チェックアイコン）を持つこと。
  // - Markdown ボタンはコピーボタンの直後に並び、title 属性は使わない
  // - それぞれのボタンを押すと、押した方だけがチェック表示（rect 要素＝コピーアイコンが消える）になる
  // - 2000ms 後に元のアイコンへ戻る（偽タイマーで進める）
  // - 「内容をコピー」は見出し・太字・リンク・コードを平文化したテキストになる
  it.each([
    ['en', 'Copy content', 'Copy Markdown source'],
    ['zh-CN', '复制内容', '复制 Markdown 源文'],
  ] as const)(
    'copies rendered content and source Markdown with independent feedback in %s',
    async (language, copyLabel, markdownLabel) => {
      vi.useFakeTimers();
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText } });
      try {
        const content =
          '## Heading\n\n**Bold** [link](https://example.com)\n\n- Item\n\n```ts\nconst x = 1;\n```';
        const container = render(
          <AssistantMessage content={content} showFooterActions />,
          language,
        );
        const copy = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${copyLabel}"]`,
        )!;
        const markdown = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${markdownLabel}"]`,
        )!;
        expect(copy.nextElementSibling).toBe(markdown);
        expect(markdown.hasAttribute('title')).toBe(false);
        expect(markdown.getAttribute('aria-label')).not.toBe(
          getTranslator(language)('assistant.copyMarkdown'),
        );
        await act(async () => markdown.click());
        expect(writeText).toHaveBeenCalledWith(content);
        expect(markdown.querySelector('rect')).toBeNull();
        expect(copy.querySelector('rect')).not.toBeNull();
        act(() => vi.advanceTimersByTime(2000));
        expect(markdown.querySelector('rect')).not.toBeNull();
        await act(async () => copy.click());
        expect(writeText).toHaveBeenLastCalledWith(
          'Heading\nBold link\nItem\nconst x = 1;',
        );
        expect(markdown.querySelector('rect')).not.toBeNull();
        expect(copy.querySelector('rect')).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  // 【補足】ユーザーが返信の一部を選択していても、「内容をコピー」は返信全体をコピーし、
  // しかもユーザーの選択範囲（Selection/Range）を壊さないこと。
  it('copies the whole rendered reply without replacing a partial selection', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const selection = window.getSelection()!;
    try {
      const container = render(
        <AssistantMessage content="Before **bold** after." showFooterActions />,
      );
      const range = document.createRange();
      range.selectNodeContents(container.querySelector('strong')!);
      selection.removeAllRanges();
      selection.addRange(range);
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy content"]',
      )!;
      await act(async () => button.click());
      expect(writeText).toHaveBeenCalledWith('Before bold after.');
      expect(selection.toString()).toBe('bold');
      expect(selection.getRangeAt(0)).toBe(range);
    } finally {
      selection.removeAllRanges();
      vi.unstubAllGlobals();
    }
  });

  // 【補足】内容が空・フッター非表示・ストリーミング中のいずれでも Markdown コピーボタンを出さないこと。
  // %j はテストケースのオブジェクトを JSON として名前に埋め込む書式。
  it.each([
    { content: '', showFooterActions: true },
    { content: 'answer', showFooterActions: false },
    { content: 'answer', showFooterActions: true, isStreaming: true },
  ])('honors footer visibility: %j', (props) => {
    const container = render(<AssistantMessage {...props} />);
    expect(
      container.querySelector('button[aria-label="Copy Markdown source"]'),
    ).toBeNull();
  });

  // 【補足】エクスポート文書（document モード）には Markdown コピーボタンを含めないこと。
  it('omits the Markdown control from exported documents', () => {
    const container = render(
      <AssistantMessage content="answer" showFooterActions />,
      'en',
      'document',
    );
    expect(
      container.querySelector('button[aria-label="Copy Markdown source"]'),
    ).toBeNull();
  });

  // 【補足】画像だけの返信のように平文テキストが空になる場合は、空文字ではなく Markdown 原文をコピーすること。
  it('falls back to the raw source when the reply renders no plain text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const content = '![](https://example.com/a.png)';
      const container = render(
        <AssistantMessage content={content} showFooterActions />,
      );
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy content"]',
      )!;
      await act(async () => button.click());
      expect(writeText).toHaveBeenCalledWith(content);
      expect(writeText).not.toHaveBeenCalledWith('');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】読み取り専用トランスクリプト用ビルドでは選択テキスト抽出がスタブ（selectionClipboard.transcript-stub）に
  // 差し替わり空文字を返す。その場合も原文にフォールバックすることを、spyOn で実装を差し替えて検証する。
  it('copies the raw source when the read-only transcript extracts an empty string', async () => {
    vi.spyOn(
      await import('../../utils/selectionClipboard'),
      'getSelectedReplyText',
    ).mockImplementation(getTranscriptSelectedReplyText);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const content = '![diagram](https://example.com/diagram.png)';
      const container = render(
        <AssistantMessage content={content} showFooterActions />,
        'en',
        'readonly',
      );
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy content"]',
      )!;
      await act(async () => button.click());
      expect(writeText).toHaveBeenCalledWith(content);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】プレーンテキストのコピーでは、HTML→Markdown 変換器（TurndownService）を走らせないこと（不要な重い処理の回避）。
  it('copies rendered text without running the Markdown converter', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const turndown = vi.spyOn(TurndownService.prototype, 'turndown');
    try {
      const container = render(
        <AssistantMessage content="Before **bold** after." showFooterActions />,
      );
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy content"]',
      )!;
      await act(async () => button.click());
      expect(turndown).not.toHaveBeenCalled();
      expect(writeText).toHaveBeenCalledWith('Before bold after.');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】footerAlwaysVisible を指定したときだけ、フッターを常時表示するクラスが付くこと（通常はホバー時のみ表示）。
  it('marks the footer persistently visible only when asked', () => {
    const shown = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        footerAlwaysVisible
      />,
    );
    expect(
      shown
        .querySelector(`.${styles.messageFooter}`)
        ?.classList.contains(styles.messageFooterVisible),
    ).toBe(true);
    const resting = render(
      <AssistantMessage content="answer" showFooterActions />,
    );
    expect(
      resting
        .querySelector(`.${styles.messageFooter}`)
        ?.classList.contains(styles.messageFooterVisible),
    ).toBe(false);
  });

  // 【補足】クリップボード書き込みが失敗した場合（API の reject と execCommand の false の両方）、
  // console.warn で報告し、成功のチェック表示にはしないこと。
  it('reports clipboard failure without a success flash', async () => {
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    const originalExecCommand = document.execCommand;
    document.execCommand = vi.fn().mockReturnValue(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const container = render(
        <AssistantMessage content="answer" showFooterActions />,
      );
      const markdown = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy Markdown source"]',
      )!;
      await act(async () => markdown.click());
      expect(warn).toHaveBeenCalledWith(
        '[web-shell] clipboard write failed:',
        expect.any(Error),
      );
      expect(markdown.querySelector('rect')).not.toBeNull();
    } finally {
      document.execCommand = originalExecCommand;
      vi.unstubAllGlobals();
    }
  });
});

// 【補足】コピー後のアイコン復帰タイマーの後始末を検証するグループ。
describe('AssistantMessage copy reset timer', () => {
  // 【補足】コピー直後に unmount したら、2 秒後のリセット用タイマーも解除されること。
  // navigator.clipboard は読み取り専用プロパティのため、defineProperty で差し替えて finally で元に戻している。
  // mounted.pop() で afterEach を待たずにこのテスト内で unmount している。
  it.each(['Copy content', 'Copy Markdown source'])(
    'cleans up the %s timer on unmount',
    async (label) => {
      vi.useFakeTimers();
      const descriptor = Object.getOwnPropertyDescriptor(
        navigator,
        'clipboard',
      );
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
      try {
        const container = render(
          <AssistantMessage content="copy me" showFooterActions />,
        );
        const button = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
        await act(async () => {
          button?.click();
          await Promise.resolve();
        });
        // The 2s reset is pending; unmounting must clear it, or it fires
        // after the file's environment is torn down and the unit suites'
        // unhandled-error gate turns an all-green run red.
        // 2 秒のリセットタイマーが保留中である。unmount でこれを解除しないと、テストファイルの環境が破棄された後に
        // 発火してしまい、ユニットテストの「未処理エラー」検出ゲートによって全テスト成功の実行が失敗扱いになる。
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        const { root, container: mountedContainer } = mounted.pop()!;
        act(() => root.unmount());
        mountedContainer.remove();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        if (descriptor) {
          Object.defineProperty(navigator, 'clipboard', descriptor);
        }
      }
    },
  );
});

// 【補足】非同期クリップボード API（navigator.clipboard）が無い環境（例: 非 HTTPS 接続）でのコピーを検証するグループ（issue #9485）。
describe('AssistantMessage copy without the async Clipboard API (issue #9485)', () => {
  // 【補足】navigator.clipboard を undefined にし、古い document.execCommand('copy') による代替経路でコピーできること。
  // execCommand のモックは、コピー時点で一時的に作られる textarea の値を記録する。
  it.each(['Copy content', 'Copy Markdown source'])(
    'falls back to execCommand for %s',
    async (label) => {
      const descriptor = Object.getOwnPropertyDescriptor(
        navigator,
        'clipboard',
      );
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      });
      let copiedViaFallback: string | null = null;
      const originalExecCommand = document.execCommand;
      const execCommandMock = vi.fn().mockImplementation((command: string) => {
        if (command === 'copy') {
          copiedViaFallback = document.querySelector('textarea')?.value ?? null;
        }
        return true;
      });
      document.execCommand = execCommandMock;

      try {
        const container = render(
          <AssistantMessage content="**copy me**" showFooterActions />,
        );
        const button = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
        expect(button).not.toBeNull();

        await act(async () => {
          button?.click();
        });

        expect(execCommandMock).toHaveBeenCalledWith('copy');
        expect(copiedViaFallback).toBe(
          label === 'Copy content' ? 'copy me' : '**copy me**',
        );
        // The button should flip to the check icon even without the async API.
        // 非同期 API が無くても、ボタンはチェックアイコンに切り替わるべき。
        expect(
          button?.querySelector('path[d="m3.5 8.3 3 3L12.8 5"]'),
        ).not.toBeNull();
      } finally {
        document.execCommand = originalExecCommand;
        if (descriptor) {
          Object.defineProperty(navigator, 'clipboard', descriptor);
        }
      }
    },
  );
});

// 【補足】返信への満足/不満足（フィードバック）ボタンを検証するグループ。
describe('AssistantMessage satisfied / not-satisfied marks', () => {
  // 【補足】aria-label でボタンを探す小さなヘルパー。
  const find = (container: HTMLElement, title: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${title}"]`);

  // 【補足】ホストが showAssistantFeedback で明示的に有効化しない限り、ボタンは出さない。
  it('offers no marks unless the host opts in', () => {
    const container = render(
      <AssistantMessage content="answer" showFooterActions />,
    );
    expect(find(container, 'Satisfied')).toBeNull();
    expect(find(container, 'Not satisfied')).toBeNull();
  });

  // 【補足】両方のボタンを表示し、現在の評価（assistantFeedbackRating）側に aria-pressed=true を付けること。
  it('offers both marks and marks the pressed one', () => {
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showAssistantFeedback
        assistantFeedbackRating="up"
      />,
    );
    expect(find(container, 'Satisfied')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(find(container, 'Not satisfied')?.getAttribute('aria-pressed')).toBe(
      'false',
    );
  });

  // 【補足】マウスクリック後はフォーカスを外し、キーボード操作（Enter/Space によるクリック）ではフォーカスを保つこと。
  // MouseEvent の detail はクリック回数で、キーボード由来の click では 0、ポインター由来では 1 以上になる。これで両者を区別している。
  it('releases focus after a pointer click but keeps it for keyboard activation', () => {
    const onRate = vi.fn();
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showAssistantFeedback
        onAssistantFeedbackRate={onRate}
      />,
    );
    const button = find(container, 'Satisfied')!;
    act(() => button.focus());
    expect(document.activeElement).toBe(button);

    // Keyboard activation: focus stays, so the hover-only row is still
    // reachable from the keyboard.
    // キーボードでの実行: フォーカスはそのまま。こうするとホバー時だけ表示される行にキーボードから引き続き到達できる。
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.activeElement).toBe(button);

    // Pointer click: a focused button would hold the row open through
    // `:focus-within` after the pointer leaves.
    // ポインターでのクリック: ボタンにフォーカスが残ると、ポインターが離れた後も `:focus-within` によって行が表示されたままになる。
    act(() => {
      button.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      );
    });
    expect(document.activeElement).not.toBe(button);
    expect(onRate).toHaveBeenCalledTimes(2);
  });

  // 【補足】評価の向き（up / down）に応じて、押されたボタンに専用の色クラスが付くこと。
  it('colours the mark by direction', () => {
    const unmarked = render(
      <AssistantMessage content="a1" showFooterActions showAssistantFeedback />,
    );
    expect(find(unmarked, 'Satisfied')?.className).toContain('feedbackButton');
    expect(find(unmarked, 'Satisfied')?.className).not.toContain(
      'feedbackButtonActiveUp',
    );

    const satisfied = render(
      <AssistantMessage
        content="a2"
        showFooterActions
        showAssistantFeedback
        assistantFeedbackRating="up"
      />,
    );
    expect(find(satisfied, 'Satisfied')?.className).toContain(
      'feedbackButtonActiveUp',
    );
    expect(find(satisfied, 'Not satisfied')?.className).not.toContain(
      'feedbackButtonActiveDown',
    );

    const dissatisfied = render(
      <AssistantMessage
        content="a3"
        showFooterActions
        showAssistantFeedback
        assistantFeedbackRating="down"
      />,
    );
    expect(find(dissatisfied, 'Not satisfied')?.className).toContain(
      'feedbackButtonActiveDown',
    );
  });

  // 【補足】クリックした評価をホストへ通知し、既に選択中の評価をもう一度押すと解除（null）として通知すること。
  it('reports the click to the host, and a repeat as a clear', () => {
    const onRate = vi.fn();
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showAssistantFeedback
        assistantFeedbackRating="down"
        onAssistantFeedbackRate={onRate}
      />,
    );
    act(() => find(container, 'Not satisfied')?.click());
    expect(onRate).toHaveBeenCalledWith(null);
    act(() => find(container, 'Satisfied')?.click());
    expect(onRate).toHaveBeenLastCalledWith('up');
  });

  // 【補足】ボタンのラベルが UI 言語に合わせて翻訳されること。
  it('translates the mark titles', () => {
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showAssistantFeedback
      />,
      'zh-CN',
    );
    expect(find(container, '满意')).not.toBeNull();
    expect(find(container, '不满意')).not.toBeNull();
  });
});

// 【補足】マルチエージェント環境で、エージェント（agent_message）からの返信を表示するケースを検証するグループ。
describe('AssistantMessage agent replies', () => {
  // 【補足】失敗した実行では、エージェント名・"Failed"・エラー内容・ステップ・トークン数を表示すること。
  // トークン数は toLocaleString() で桁区切りされるので、期待値も同じ方法で作っている。
  it('names the agent and reports a failed run with its error, steps and tokens', () => {
    const container = render(
      <AssistantMessage
        content=""
        author={{ name: 'reviewer', color: '#f80' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-1',
          status: 'failed',
          error: 'tool crashed',
          steps: [{ id: 's1', title: 'Bash: npm test', status: 'failed' }],
          totalTokens: 2048,
        }}
      />,
    );

    expect(container.textContent).toContain('reviewer');
    expect(container.textContent).toContain('Failed');
    expect(container.textContent).toContain('tool crashed');
    expect(container.textContent).toContain('Bash: npm test');
    expect(container.textContent).toContain(
      `${(2048).toLocaleString()} tokens`,
    );
  });

  // 【補足】正常完了した実行では状態語（role="status"）を出さず、本文と使用トークン数だけを表示すること。
  it('shows no status word on a completed run, only its text and usage', () => {
    const container = render(
      <AssistantMessage
        content="All good."
        author={{ name: 'reviewer' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-2',
          status: 'completed',
          totalTokens: 12,
        }}
      />,
      'zh-CN',
    );

    expect(container.textContent).toContain('All good.');
    expect(container.textContent).toContain('12 tokens');
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  // 【補足】エージェントの返信ではフッターにコピーボタンだけを出し、ブランチや評価ボタンは出さないこと。
  it("offers copy alone on an agent's reply", () => {
    // MessageList passes an agent's reply footer actions without feedback or
    // branch; the copy button and the status still render.
    // MessageList はエージェントの返信に対して、評価・ブランチ抜きでフッターアクションを渡す。
    // コピーボタンと状態表示は引き続き描画される。
    const container = render(
      <AssistantMessage
        content="Agent reply"
        author={{ name: 'reviewer' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-3',
          status: 'failed',
        }}
        showFooterActions
        showAssistantFeedback={false}
        showBranchAction={false}
        onBranchSession={vi.fn()}
      />,
    );

    expect(
      container.querySelector('button[aria-label="Copy content"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="New chat from here"]'),
    ).toBeNull();
    expect(container.querySelector('button[aria-pressed]')).toBeNull();
    expect(container.textContent).toContain('Failed');
  });
});

// 【補足】squad（リーダー 1 名とメンバーから成るエージェントのチーム）の返信表示を検証するグループ。
describe('AssistantMessage squad replies', () => {
  // 【補足】リーダーの返信には、率いる squad 名のタグ（data-squad-tag）を作者名の後ろに付けること。
  it('tags a leader reply with the squad it leads', () => {
    const container = render(
      <AssistantMessage
        content="@alice please take it"
        author={{ name: 'lead' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-4',
          status: 'completed',
          author: { agentId: 'ag_lead', name: 'lead', squadName: 'crew' },
        }}
      />,
    );
    const tag = container.querySelector('[data-squad-tag]');
    expect(tag?.getAttribute('data-squad-tag')).toBe('crew');
    expect(tag?.textContent).toBe('crew');
    // The tag sits on the author line, after the name; no middle dot.
    // タグは作者行の名前の後ろに置く。中黒（·）は使わない。
    expect(tag?.previousElementSibling?.textContent).toBe('lead');
    expect(container.textContent).not.toContain('·');
    expect(container.textContent).toContain('@alice please take it');
  });

  // 【補足】メンバーの返信には、そのメンバーが所属して回答した squad 名のタグを付けること。
  it('labels a member reply with the squad it answered for', () => {
    const container = render(
      <AssistantMessage
        content="Fixed in auth.ts."
        author={{ name: 'alice' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-9',
          status: 'completed',
          author: {
            agentId: 'ag_alice',
            name: 'alice',
            memberSquadName: 'crew',
          },
        }}
      />,
    );
    const tag = container.querySelector('[data-squad-tag="crew"]');
    expect(tag?.previousElementSibling?.textContent).toBe('alice');
    expect(container.textContent).toContain('Fixed in auth.ts.');
  });

  // 【補足】メンバーの空返信は「何もすることがなかった」（no_action）として扱わないこと。
  it('never renders an empty member reply as no_action', () => {
    // Only a leader's empty reply means "nothing to do".
    // リーダーの空返信だけが「何もすることがない」を意味する。
    const container = render(
      <AssistantMessage
        content={'\u200B'}
        author={{ name: 'alice' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-10',
          status: 'completed',
          author: {
            agentId: 'ag_alice',
            name: 'alice',
            memberSquadName: 'crew',
          },
        }}
      />,
    );
    expect(container.querySelector('[data-squad-outcome]')).toBeNull();
    expect(container.querySelector('[data-squad-tag="crew"]')).not.toBeNull();
  });

  // 【補足】squadOutcome が no_action の返信は、通常のメッセージではなく控えめな 1 行の注記（role="note"）として描画すること。
  it('renders a no_action reply as one muted line', () => {
    const container = render(
      <AssistantMessage
        content=""
        author={{ name: 'lead' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-5',
          status: 'completed',
          squadOutcome: 'no_action',
          author: { agentId: 'ag_lead', name: 'lead', squadName: 'crew' },
        }}
        showFooterActions
      />,
    );
    const line = container.querySelector('[data-squad-outcome="no_action"]');
    expect(line?.getAttribute('role')).toBe('note');
    // Not a message: no avatar row, no footer.
    // メッセージではない: アバター行もフッターも無い。
    expect(container.querySelector('button')).toBeNull();
    expect(container.childElementCount).toBe(1);
    // The squad's tag, then a plain sentence: no avatar, no middle dots.
    // squad のタグの後に平文の文が続く。アバターも中黒も無い。
    expect(line?.childElementCount).toBe(2);
    const [tag, sentence] = [...(line?.children ?? [])];
    expect(tag?.getAttribute('data-squad-tag')).toBe('crew');
    expect(tag?.querySelector('svg')).not.toBeNull();
    expect(sentence?.textContent).toBe('lead had nothing to do');
  });

  // 【補足】不可視文字（ゼロ幅スペース U+200B）だけのリーダー返信も no_action として描画すること。
  it('renders a leader reply of only invisible characters as no_action', () => {
    // Recorded before the daemon classified U+200B as no reply.
    // デーモンが U+200B を「返信なし」と分類するようになる前に記録されたデータへの対応。
    const container = render(
      <AssistantMessage
        content={'\u200B'}
        author={{ name: 'lead' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-7',
          status: 'completed',
          totalTokens: 42,
          author: { agentId: 'ag_lead', name: 'lead', squadName: 'crew' },
        }}
        showFooterActions
      />,
    );
    const line = container.querySelector('[data-squad-outcome="no_action"]');
    expect(line?.querySelector('[data-squad-tag="crew"]')).not.toBeNull();
    expect(line?.textContent).toBe('crewlead had nothing to do');
  });

  // 【補足】空白・不可視文字だけのエージェント返信では、空の吹き出しを出さないこと（名前は表示する）。
  it('shows no blank bubble for an agent reply of only invisible characters', () => {
    const container = render(
      <AssistantMessage
        content={' \u200B\u2060 '}
        author={{ name: 'bob' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-8',
          status: 'completed',
          author: { agentId: 'ag_bob', name: 'bob' },
        }}
        showFooterActions
      />,
    );
    expect(container.textContent).toContain('bob');
    expect(container.textContent).not.toContain('\u200B');
    expect(container.querySelector('[data-squad-outcome]')).toBeNull();
    // No copy footer for a reply with nothing to copy.
    // コピーするものが無い返信にはコピー用フッターを出さない。
    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】双方向テキスト制御文字（bidi marks: LRM や LRI/PDI）だけの返信でも空の吹き出しを出さないこと。
  it('shows no blank bubble for an agent reply of only bidi marks', () => {
    const container = render(
      <AssistantMessage
        content={'‎⁦⁩'}
        author={{ name: 'bob' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-9',
          status: 'completed',
          author: { agentId: 'ag_bob', name: 'bob' },
        }}
        showFooterActions
      />,
    );
    expect(container.textContent).toContain('bob');
    expect(container.textContent).not.toContain('‎');
    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】翻訳文字列が無い場合でも、辞書キー（'collab.' で始まる）がそのまま画面に出ないこと。
  it('never shows the dictionary key where the collaboration strings are absent', () => {
    // The transcript build stubs the collaboration dictionary; zh-CN here
    // still has it, so check the localized label instead.
    // トランスクリプト用ビルドではコラボレーション用の辞書がスタブになる。ここでの zh-CN にはまだ辞書があるので、
    // 代わりにローカライズ済みのラベルが出ることを確認する。
    const container = render(
      <AssistantMessage
        content=""
        author={{ name: 'lead' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-6',
          status: 'completed',
          squadOutcome: 'no_action',
        }}
      />,
      'zh-CN',
    );
    // No squad name on the record: the sentence alone, without a tag.
    // 記録に squad 名が無い: タグなしで文だけを表示する。
    expect(container.textContent).toBe('lead 这次无需动作');
    expect(container.querySelector('[data-squad-tag]')).toBeNull();
    expect(container.textContent).not.toContain('collab.');
  });
});

// 【補足】テキスト選択時に出る「選択コピー」ポップオーバーの表示条件を検証するグループ。
describe('AssistantMessage selection copy gate', () => {
  // 【補足】通常モードかつストリーミングしていないときだけポップオーバーを開く。readonly / document モードや
  // ストリーミング中は開かない。pointerdown→（選択範囲を設定）→pointerup の順にイベントを送って、
  // マウスでの選択操作を再現している。jsdom の MouseEvent には pointerType が無いので defineProperty で付与する。
  it.each([
    ['interactive', false, true],
    ['interactive', true, false],
    ['readonly', false, false],
    ['document', false, false],
  ] as const)(
    'mode=%s streaming=%s opens=%s',
    async (mode, streaming, opens) => {
      const container = render(
        <AssistantMessage
          content="Select **words** here."
          isStreaming={streaming}
        />,
        'en',
        mode,
      );
      const text = container.querySelector('strong')!.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const type of ['pointerdown', 'pointerup']) {
        if (type === 'pointerup') {
          window.getSelection()!.removeAllRanges();
          window.getSelection()!.addRange(range);
        }
        const event = new MouseEvent(type, { bubbles: true, button: 0 });
        Object.defineProperty(event, 'pointerType', { value: 'mouse' });
        await act(async () => text.parentElement!.dispatchEvent(event));
      }
      expect(!!document.querySelector('[data-slot="popover-content"]')).toBe(
        opens,
      );
      window.getSelection()!.removeAllRanges();
    },
  );
});

// 【補足】描画済みの返信から選択範囲を取り出したときの Markdown 化（getSelectedReplyContent）の正しさを検証するグループ。
describe('rendered code selection semantics', () => {
  // 【補足】タスクリストのチェック状態（[x] / [ ]）を Markdown に保持し、項目内の補足段落だけを選択したときには
  // チェック記号を付け足さないこと。
  it('preserves real loose task states without transferring them to notes', () => {
    const container = render(
      <AssistantMessage
        content={
          '- [x] Done\n\n  Completed note.\n\n- [ ] Pending\n\n  Pending note.'
        }
      />,
    );
    const range = document.createRange();
    range.selectNodeContents(container);
    const value = getSelectedReplyContent(container, range)!;
    expect(value.markdown).toMatch(/-\s+\[x\][^\S\n]+Done/);
    expect(value.markdown).toMatch(/-\s+\[ \][^\S\n]+Pending/);
    const items = container.querySelectorAll('li.task-list-item');
    expect(items).toHaveLength(2);
    for (const item of items) {
      const note = item.querySelectorAll('p')[1];
      expect(note).toBeDefined();
      range.selectNodeContents(note);
      expect(getSelectedReplyContent(container, range)!.markdown).not.toMatch(
        /\[[x ]\]/,
      );
    }
  });
  // 【補足】コードブロックを選択コピーすると、実際の言語（typescript）付きのフェンスに戻り、
  // 画面上のコードヘッダー（言語名やコピーボタン）の文字は含めないこと。コードは非同期で描画されるので waitFor で待つ。
  it('preserves the actual code language and omits its rendered header', async () => {
    const container = render(
      <AssistantMessage content={'```typescript\nconst answer = 42;\n```'} />,
    );
    await act(async () => {
      await vi.waitFor(() =>
        expect(container.querySelector('pre')).not.toBeNull(),
      );
    });
    const range = document.createRange();
    range.selectNodeContents(container);
    const value = getSelectedReplyContent(container, range)!;
    expect(value.text).toBe('const answer = 42;');
    expect(value.markdown).toBe('```typescript\nconst answer = 42;\n```');
    expect(
      container.querySelector(
        '[data-selection-code-language="typescript"] pre',
      ),
    ).not.toBeNull();
  });
  // 【補足】Mermaid 図の描画待ちプレースホルダー（"Rendering diagram"）の文字を、コピー結果に混ぜないこと。
  it('omits the actual Mermaid loading placeholder from copied prose', () => {
    vi.useFakeTimers();
    const container = render(
      <AssistantMessage
        content={'Before\n\n```mermaid\ngraph TD; A-->B\n```\n\nAfter'}
      />,
    );
    expect(container.textContent).toContain('Rendering diagram');
    const range = document.createRange();
    range.selectNodeContents(container);
    expect(getSelectedReplyContent(container, range)).toEqual({
      text: 'Before\nAfter',
      markdown: 'Before\n\nAfter',
    });
  });
});

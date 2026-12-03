// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  startTransition,
  StrictMode,
  Suspense,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import * as composerTag from '../../utils/composerTag';
import * as automaticTrigger from '../../utils/automatic-trigger';
import { WebShellCustomizationProvider } from '../../customization';
import { I18nProvider } from '../../i18n';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
} from '../../transcriptRenderMode';
import { MessageItem } from '../MessageItem';
import { UserMessage } from './UserMessage';

// 【補足】このファイルの役割: UserMessage.tsx（チャット画面のユーザーメッセージ吹き出し）の大規模な描画テスト。
// jsdom 上に実際に React で描画し、DOM の data-* 属性・テキスト・ボタン操作で挙動を検証する。主な観点:
// 1. 本文の描画: 行頭のスラッシュコマンド（/review など）の強調、URL のリンク化、改行（\n / \r\n / \r）の保持。
// 2. 参照チップ: 入力欄で挿入した @ファイル・拡張機能・MCP などの参照（inputAnnotations）をチップ表示する。
// 3. その場編集（editing）: 編集・送信・キャンセル・送信中の入力無視などのキーボード操作。
// 4. 自動入力: cron / loop などの自動トリガーやスケジュールタスク実行のメッセージを折りたたみカードで表示し、
//    重い解析（parse）を必要になるまで遅延させる最適化。
// 5. 添付: 画像・ファイルのプレビュー、送信失敗時の再送ボタン。
// 6. ホストアプリによるカスタマイズ（WebShellCustomizationProvider）: 本文パーサー・タグ描画の差し替えと、
//    それらが例外を投げたときのフォールバック。
// 1 行目の `@vitest-environment jsdom` は、このファイルを DOM が使える jsdom 環境で実行する指定。

// 【補足】React 18 以降に「act() を使うテスト環境である」ことを知らせるフラグ。これが無いと
// act() の警告が出る。globalThis は Java の static なグローバル領域に近い、実行環境全体の共有オブジェクト。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】描画したルートを記録し、afterEach でアンマウント・DOM 削除・spy/グローバル差し替えの復元をまとめて行う。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】React 要素を新しい div に描画して、その div を返すヘルパー（後片付け用に mounted に記録する）。
function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted.push({ root, container });
  return container;
}

// React tracks a controlled field's value internally, so writing `.value`
// directly is ignored; go through the prototype setter and fire `input`.
// React は制御コンポーネント（controlled component）の入力値を内部で追跡しているので、`.value` に直接
// 書き込んでも無視される。プロトタイプのセッターを経由して値を設定し、`input` イベントを発火させる。
function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

// 【補足】送信時の注釈（inputAnnotation）を作るヘルパー。本文 content 中で text が現れる位置を探し、
// その範囲 [start, end) を「参照（@ファイル等）」として表す。本文に text が無ければテストの書き間違いなので throw する。
function referenceAnnotation(
  content: string,
  text: string,
  reference: {
    id: string;
    kind?: string;
    label?: string;
    value?: string;
    serialized?: string;
    removable?: boolean;
  },
) {
  const start = content.indexOf(text);
  if (start < 0) {
    throw new Error(`Missing annotation text: ${text}`);
  }
  return {
    type: 'reference' as const,
    start,
    end: start + text.length,
    text,
    reference,
  };
}

// 【補足】title 属性が完全一致する要素を探すヘルパー（参照チップはツールチップ用に title を持つ）。
function findByTitle(container: HTMLElement, title: string): Element | null {
  return (
    Array.from(container.querySelectorAll('[title]')).find(
      (element) => element.getAttribute('title') === title,
    ) ?? null
  );
}

// 【補足】React の Suspense を意図的に発生させるテスト用コンポーネント。promise を throw すると、
// React はその Promise が解決するまで描画を保留（suspend）する。更新が途中で破棄された場合の挙動の検証に使う。
function SuspendingContent({
  promise,
  onSuspend,
}: {
  promise?: Promise<void>;
  onSuspend?: () => void;
}) {
  if (promise) {
    onSuspend?.();
    throw promise;
  }
  return null;
}

// 【補足】スケジュールタスク（定期実行）が起動したときにエージェントへ送られる本文の例。
// 先頭のメタ情報（タスク名・ID・スケジュール・起動時刻など）、定型の指示文、最後にユーザーの指示が続く。
// UserMessage はこの形式を認識して、コンパクトなカードとして表示する。
const scheduledTaskRunContent = [
  'Scheduled task: Review PRs',
  'Task ID: task-1',
  'Schedule: 0 * * * *',
  'Triggered at: 2026-08-26T07:27:00.000Z',
  'Trigger: scheduled',
  'Session: new chat for this run',
  '',
  'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.',
  '',
  'review the next PR',
].join('\n');

describe('UserMessage', () => {
  // 【補足】他セッションから届いたメッセージ（sentFrom）には「From <ワークスペース名> · <セッション名>」を表示し、
  // 送信先表示（sent-to）は出さないこと。
  it('names the session a message came from', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="look at this"
          sentFrom={{
            type: 'source',
            sessionId: 'caller',
            workspaceCwd: '/work/projA',
            title: 'Caller',
          }}
        />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toBe('From projA · Caller');
    expect(container.textContent).toContain('look at this');
    expect(container.querySelector('[data-web-shell-user-sent-to]')).toBeNull();
  });

  // 【補足】/send で他セッションへ送ったメッセージ（sentTo）には「To <ワークスペース名> · <セッション名>」を表示すること。
  // タイトルが無いセッションは "Untitled session" になる。
  it('names the session a /send message went to', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="look at this"
          sentTo={{ sessionId: 'kid', workspaceCwd: '/work/projB' }}
        />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-to]')?.textContent,
    ).toBe('To projB · Untitled session');
    expect(
      container.querySelector('[data-web-shell-user-sent-from]'),
    ).toBeNull();
  });

  it('renders content', () => {
    const container = render(<UserMessage content="hello world" />);
    expect(container.textContent).toContain('hello world');
  });

  // 【補足】改行コードが LF / CRLF / CR のどれでも、各行頭のスラッシュコマンドが強調され、
  // 表示テキストが送信した本文と 1 文字も変わらないこと。
  it.each(['\n', '\r\n', '\r'])(
    'preserves slash highlighting and the submitted text with %j line breaks',
    (lineBreak) => {
      const content = `/a2ui 你能做什么${lineBreak}/review changes`;
      const container = render(<UserMessage content={content} />);
      const commands = container.querySelectorAll(
        '[data-web-shell-user-slash-command]',
      );

      expect(Array.from(commands, (command) => command.textContent)).toEqual([
        '/a2ui',
        '/review',
      ]);
      expect(container.textContent).toBe(content);
    },
  );

  // 【補足】文中の /a2ui や、行頭に空白がある / はコマンドではないので強調しないこと。
  it('keeps inline slashes and indented text plain', () => {
    const content = 'Explain /a2ui here\n /review is an example';
    const container = render(<UserMessage content={content} />);

    expect(
      container.querySelector('[data-web-shell-user-slash-command]'),
    ).toBeNull();
    expect(container.textContent).toBe(content);
  });

  it.each([
    ['/review https://example.com/docs', '/review', 'https://example.com/docs'],
    [
      '/redirect:HTTP://EXAMPLE.COM',
      '/redirect:HTTP://EXAMPLE.COM',
      'HTTP://EXAMPLE.COM',
    ],
    [
      '/go?u=Https://Example.com/x',
      '/go?u=Https://Example.com/x',
      'Https://Example.com/x',
    ],
  ])(
    // 【補足】スラッシュコマンドの隣、またはコマンドのトークン内に含まれる URL も、強調と両立してリンクになること。
    // URL のスキームは大文字小文字が混ざっていても（HTTP:// / Https://）認識される。
    'keeps URLs clickable beside or inside a highlighted slash command: %s',
    (content, token, href) => {
      const container = render(<UserMessage content={content} />);

      expect(
        container.querySelector('[data-web-shell-user-slash-command]')
          ?.textContent,
      ).toBe(token);
      expect(container.querySelector('a')?.getAttribute('href')).toBe(href);
      expect(container.textContent).toBe(content);
    },
  );

  it.each(['/review @README.md/a2ui\n/help', '/review @README.md\n/help'])(
    // 【補足】参照チップ（@README.md）の直後に続く文字列は行頭ではないので強調せず、
    // 実際の改行の後の /help だけを強調すること。チップも正しく表示されること。
    'preserves actual line boundaries around references: %s',
    (content) => {
      const container = render(
        <UserMessage
          content={content}
          inputAnnotations={[
            referenceAnnotation(content, '@README.md', {
              id: 'file:README.md',
              kind: 'file',
              value: 'README.md',
              serialized: '@README.md',
            }),
          ]}
        />,
      );

      expect(
        Array.from(
          container.querySelectorAll('[data-web-shell-user-slash-command]'),
          (command) => command.textContent,
        ),
      ).toEqual(['/review', '/help']);
      expect(findByTitle(container, '@README.md')).not.toBeNull();
    },
  );

  // 【補足】本文先頭のチップの直後にある /review は、文字列としては断片の先頭でも本来の行頭ではないので強調しないこと。
  it('keeps a slash token plain right after a leading reference chip', () => {
    const content = '@README.md/review x\n/help';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@README.md', {
            id: 'file:README.md',
            kind: 'file',
            value: 'README.md',
            serialized: '@README.md',
          }),
        ]}
      />,
    );

    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-user-slash-command]'),
        (command) => command.textContent,
      ),
    ).toEqual(['/help']);
    expect(findByTitle(container, '@README.md')).not.toBeNull();
  });

  // 【補足】ホストアプリが本文パーサー（parseUserMessageContent）でテキストとタグに分割した場合でも、
  // 行頭のスラッシュコマンドだけを強調し、タグ直後の /inline は強調しないこと。
  it('highlights slash commands around host-parsed tags', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: '/review ' },
            {
              type: 'tag',
              tag: { id: 'context', value: 'orders' },
            },
            { type: 'text', text: '/inline\n/help' },
          ],
        }}
      >
        <UserMessage content="/review <context />/inline\n/help" />
      </WebShellCustomizationProvider>,
    );

    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-user-slash-command]'),
        (command) => command.textContent,
      ),
    ).toEqual(['/review', '/help']);
    expect(container.textContent).toBe('/review orders/inline\n/help');
  });

  // 【補足】ホストが解析したタグが本文の先頭にある場合も、その直後のスラッシュは行頭扱いしないこと。
  it('keeps a slash token plain right after a leading host-parsed tag', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: { id: 'context', value: 'orders' },
            },
            { type: 'text', text: '/inline\n/help' },
          ],
        }}
      >
        <UserMessage content="<context />/inline\n/help" />
      </WebShellCustomizationProvider>,
    );

    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-user-slash-command]'),
        (command) => command.textContent,
      ),
    ).toEqual(['/help']);
    expect(container.textContent).toBe('orders/inline\n/help');
  });

  it.each(['first line\n', 'first line\r\n', 'first line\r', ''])(
    // 【補足】ホストがテキストを改行の直後（または空文字列の後）で別の断片に分けた場合、2 つ目の断片の先頭は
    // 本当に行頭なので、/review を強調すること（断片の境界で行頭判定を誤らないこと）。
    'preserves line starts across adjacent host-parsed text parts: %j',
    (prefix) => {
      const content = `${prefix}/review changes`;
      const container = render(
        <WebShellCustomizationProvider
          value={{
            parseUserMessageContent: () => [
              { type: 'text', text: prefix },
              { type: 'text', text: '/review changes' },
            ],
          }}
        >
          <UserMessage content={content} />
        </WebShellCustomizationProvider>,
      );

      expect(
        container.querySelector('[data-web-shell-user-slash-command]')
          ?.textContent,
      ).toBe('/review');
      expect(container.textContent).toBe(content);
    },
  );

  // 【補足】ホストが 1 つのコマンドを '/rev' と 'iew changes' の 2 断片に分けても、連結して '/review' 全体を強調すること。
  it('highlights a slash token split across host-parsed text parts', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: '/rev' },
            { type: 'text', text: 'iew changes' },
          ],
        }}
      >
        <UserMessage content="/review changes" />
      </WebShellCustomizationProvider>,
    );

    expect(
      container.querySelector('[data-web-shell-user-slash-command]')
        ?.textContent,
    ).toBe('/review');
    expect(container.textContent).toBe('/review changes');
  });

  // 【補足】デーモンのトランスクリプトイベントを再生（replay）して作ったメッセージを、実際の描画経路である
  // MessageItem 経由で描画しても、スラッシュ強調と URL リンクが失われないこと。
  it('keeps the slash highlight and links when a replayed transcript renders through MessageItem', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'user.text.delta', text: '/review see https://example.com/docs' },
    ]);
    const message = transcriptBlocksToDaemonMessages(state.blocks)[0];
    expect(message?.role).toBe('user');
    if (message?.role !== 'user') throw new Error('Expected a user message');
    const container = render(<MessageItem message={message} />);

    expect(
      container.querySelector('[data-web-shell-user-slash-command]')
        ?.textContent,
    ).toBe('/review');
    expect(
      container.querySelector('a[href="https://example.com/docs"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain(
      '/review see https://example.com/docs',
    );
  });

  // 【補足】ここからその場編集（editing）の検証。editing のとき吹き出しが textarea に置き換わり、元の本文が
  // 入っていること。書き換えて Send を押すと onEditSubmit に編集後の文字列が渡されること。
  it('edits the message in place and submits the edited text', () => {
    const onEditSubmit = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          onEditSubmit={onEditSubmit}
          onEditCancel={vi.fn()}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');

    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe('hello world');
    const send = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Send',
    );

    act(() => {
      setTextareaValue(textarea!, 'edited text');
    });
    act(() => {
      send?.click();
    });

    expect(onEditSubmit).toHaveBeenCalledWith('edited text');
  });

  // 【補足】Escape キーで編集をキャンセルし、onEditCancel が 1 回だけ呼ばれること。
  it('cancels the in-place editor on Escape', () => {
    const onEditCancel = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          onEditSubmit={vi.fn()}
          onEditCancel={onEditCancel}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');

    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });

    expect(onEditCancel).toHaveBeenCalledTimes(1);
  });

  // 【補足】編集内容の送信中（submittingEdit）は、ボタンを「Sending…」にして全ボタンを無効化し、textarea を
  // 読み取り専用にすること。その間の Enter やクリックでは送信もキャンセルも起きないこと（二重送信防止）。
  it('shows progress and ignores input while the edit is being sent', () => {
    const onEditSubmit = vi.fn();
    const onEditCancel = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          submittingEdit
          onEditSubmit={onEditSubmit}
          onEditCancel={onEditCancel}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
    const buttons = [...container.querySelectorAll('button')];
    const send = buttons.find((button) => button.textContent === 'Sending…');

    expect(send).not.toBeUndefined();
    expect(buttons.every((button) => button.disabled)).toBe(true);
    expect(textarea?.readOnly).toBe(true);

    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      send?.click();
    });

    expect(onEditSubmit).not.toHaveBeenCalled();
    expect(onEditCancel).not.toHaveBeenCalled();
  });

  // 【補足】Shift+Enter は改行入力として送信しない。Enter 単独で送信すること（一般的なチャット UI と同じ操作）。
  it('submits on Enter and keeps Shift+Enter for a newline', () => {
    const onEditSubmit = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          onEditSubmit={onEditSubmit}
          onEditCancel={vi.fn()}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');

    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onEditSubmit).not.toHaveBeenCalled();

    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(onEditSubmit).toHaveBeenCalledWith('hello world');
  });

  // 【補足】空白だけの下書きでは Send ボタンを無効化し、押しても送信しないこと。
  it('disables Send while the draft is empty', () => {
    const onEditSubmit = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          onEditSubmit={onEditSubmit}
          onEditCancel={vi.fn()}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
    const send = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Send',
    );

    act(() => {
      setTextareaValue(textarea!, '   ');
    });
    expect(send?.disabled).toBe(true);

    act(() => {
      send?.click();
    });
    expect(onEditSubmit).not.toHaveBeenCalled();
  });

  it.each(['Enter', 'Escape'])(
    // 【補足】日本語・中国語の IME で変換を確定する Enter / Escape は、変換終了（compositionend）の直後に
    // isComposing=false・keyCode 229 として届くことがある。これを送信やキャンセルと誤認せず、
    // preventDefault もしない（IME の動作を邪魔しない）こと。日本語入力でも重要な挙動。
    'ignores IME-owned %s after compositionend',
    (key) => {
      const onEditSubmit = vi.fn();
      const onEditCancel = vi.fn();
      const container = render(
        <I18nProvider language="en">
          <UserMessage
            content="中文草稿"
            editing
            onEditSubmit={onEditSubmit}
            onEditCancel={onEditCancel}
          />
        </I18nProvider>,
      );
      const event = new KeyboardEvent('keydown', {
        key,
        keyCode: 229,
        isComposing: false,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        container.querySelector('textarea')!.dispatchEvent(event);
      });
      expect(onEditSubmit).not.toHaveBeenCalled();
      expect(onEditCancel).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    },
  );

  // 【補足】本文が空で画像だけのメッセージでも編集でき、添付があるので Send は有効で、空文字列で再送できること。
  it('can edit and resend an attachment-only message', () => {
    const onEditSubmit = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content=""
          images={[{ data: 'aW1hZ2U=', mimeType: 'image/png' }]}
          editing
          onEditSubmit={onEditSubmit}
        />
      </I18nProvider>,
    );
    expect(container.querySelector('textarea')).not.toBeNull();
    const send = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Send',
    )!;
    expect(send.disabled).toBe(false);
    act(() => {
      send.click();
    });
    expect(onEditSubmit).toHaveBeenCalledWith('');
  });

  // 【補足】editing を指定しなければ編集用の textarea は出ないこと。
  it('does not render an in-place editor by default', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage content="hello world" />
      </I18nProvider>,
    );
    expect(container.querySelector('textarea')).toBeNull();
  });

  // 【補足】文書（エクスポート）モードでは、長いメッセージでも折りたたまず全文を表示し、展開ボタンも出さないこと。
  // scrollHeight を 500px にモックして「長すぎる」状態を作っている（jsdom は実際のレイアウト計算をしないため）。
  it('does not visually clip an overflowing message in document mode', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <UserMessage content="full exported prompt" />
      </TranscriptRenderModeProvider>,
    );
    const content = container.querySelector('[class*="chatContent"]');

    expect(content?.className).not.toContain('chatContentCollapsed');
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toContain('full exported prompt');
  });

  it.each(['cron', 'loop'] as const)(
    // 【補足】ここから自動入力（cron / loop による自動トリガー）の検証。
    // source が cron / loop のメッセージは「Automatic trigger」のコンパクトなカードにし、本文は空白を詰めた 1 行の要約で
    // 表示する。「Show more」ボタン（1 つだけ）で展開すると、リンクやスラッシュ強調付きの全文が表示され、
    // ボタンは「Collapse」・aria-expanded=true に変わること。
    'renders %s input as a compact automatic trigger with expandable rich content',
    (source) => {
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(
        500,
      );
      const content =
        '/loop Check the release\n' +
        'Open https://example.test/releases and keep every original constraint.\n' +
        'Final instruction marker.';
      const container = render(
        <I18nProvider language="en">
          <UserMessage content={content} source={source} />
        </I18nProvider>,
      );
      const card = container.querySelector(
        '[data-web-shell-automatic-trigger-message]',
      );
      expect(card?.getAttribute('data-source')).toBe(source);
      expect(card?.textContent).toContain('Automatic trigger');
      expect(
        card?.querySelector('[data-web-shell-automatic-trigger-summary]')
          ?.textContent,
      ).toBe(content.replace(/\s+/g, ' '));
      expect(card?.querySelector('time')).toBeNull();
      expect(
        card?.querySelector('[data-web-shell-automatic-trigger-instructions]'),
      ).toBeNull();
      expect(card?.querySelectorAll('button')).toHaveLength(1);

      const toggle = card?.querySelector<HTMLButtonElement>('button');
      expect(toggle?.textContent).toBe('Show more');
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      act(() => toggle?.click());

      const instructions = card?.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      );
      expect(instructions?.textContent).toContain(content);
      expect(
        instructions?.querySelector('a[href="https://example.test/releases"]'),
      ).not.toBeNull();
      expect(
        instructions?.querySelector('[data-web-shell-user-slash-command]')
          ?.textContent,
      ).toBe('/loop');
      expect(toggle?.textContent).toBe('Collapse');
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(card?.querySelectorAll('button')).toHaveLength(1);
    },
  );

  it.each([undefined, 'goal_runtime', 'custom'])(
    // 【補足】cron / loop 以外の source（未指定・goal_runtime・custom）は通常の吹き出しで表示すること。
    'does not render an automatic trigger for source %s',
    (source) => {
      const container = render(
        <UserMessage content="ordinary full prompt" source={source} />,
      );
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-message]'),
      ).toBeNull();
      expect(container.textContent).toContain('ordinary full prompt');
    },
  );

  it.each([false, true])(
    // 【補足】ホストが本文描画（renderUserMessageContent）を差し替えている場合は、自動入力でもカード化せず
    // ホストの描画を 1 回だけ使い、生の本文（RAW-SECRET）を要約や title 属性にも漏らさないこと。
    // ホストが機密情報を隠すために差し替えている可能性があるため。対話・文書モードの両方で確認する。
    'lets a host override the complete automatic-input body (document=%s)',
    (documentMode) => {
      const content = 'RAW-SECRET\nwith details';
      const renderUserMessageContent = vi.fn(() => (
        <span>custom full automatic content</span>
      ));
      const container = render(
        <TranscriptRenderModeProvider
          value={documentMode ? 'document' : 'interactive'}
        >
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{ renderUserMessageContent }}>
              <UserMessage content={content} source="cron" />
            </WebShellCustomizationProvider>
          </I18nProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(container.textContent).toContain('custom full automatic content');
      expect(container.textContent).not.toContain('RAW-SECRET');
      expect(container.querySelector('[title="RAW-SECRET"]')).toBeNull();
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-message]'),
      ).toBeNull();
      expect(renderUserMessageContent).toHaveBeenCalledTimes(1);
      expect(renderUserMessageContent).toHaveBeenCalledWith(
        expect.objectContaining({ content }),
      );
    },
  );

  it.each([false, true])(
    // 【補足】ホストの本文パーサーが内容を伏せ字（[redacted]）にした場合も、自動入力カードの要約などから
    // 元の本文が漏れないこと。
    'respects parser redaction for automatic input (document=%s)',
    (documentMode) => {
      const content = 'RAW-SECRET\nwith details';
      const container = render(
        <TranscriptRenderModeProvider
          value={documentMode ? 'document' : 'interactive'}
        >
          <WebShellCustomizationProvider
            value={{
              parseUserMessageContent: () => [
                { type: 'text' as const, text: '[redacted]' },
              ],
            }}
          >
            <UserMessage content={content} source="cron" />
          </WebShellCustomizationProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(container.textContent).toBe('[redacted]');
      expect(container.textContent).not.toContain('RAW-SECRET');
      expect(container.querySelector('[title="RAW-SECRET"]')).toBeNull();
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-message]'),
      ).toBeNull();
    },
  );

  it.each([false, true])(
    // 【補足】ホストが参照タグの描画（renderComposerTag）を差し替えて伏せ字にした場合も、自動入力の要約に
    // タグの生の値（secret-token）を出さないこと。
    'respects custom composer-tag rendering (document=%s)',
    (documentMode) => {
      const content = '@secret-token';
      const container = render(
        <TranscriptRenderModeProvider
          value={documentMode ? 'document' : 'interactive'}
        >
          <WebShellCustomizationProvider
            value={{
              renderComposerTag: () => <span>[redacted]</span>,
            }}
          >
            <UserMessage
              content={content}
              source="cron"
              inputAnnotations={[
                referenceAnnotation(content, '@secret-token', {
                  id: 'secret',
                  kind: 'file',
                  label: '@secret-token',
                  value: 'secret-token',
                }),
              ]}
            />
          </WebShellCustomizationProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(container.textContent).toBe('[redacted]');
      expect(container.textContent).not.toContain('secret-token');
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-summary]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-message]'),
      ).toBeNull();
    },
  );

  // 【補足】自動入力のメッセージでも、添付画像・ファイルは表示され、編集時の textarea には要約ではなく全文が入ること。
  it('keeps attachments and the complete editor text for automatic input', () => {
    const content = '/loop full original instruction';
    const container = render(
      <UserMessage
        content={content}
        source="loop"
        editing
        images={[
          {
            data: 'data:image/png;base64,iVBORw0KGgo=',
            mimeType: 'image/png',
          },
        ]}
        files={[{ name: 'notes.txt', mimeType: 'text/plain', text: 'notes' }]}
      />,
    );
    expect(
      container.querySelector('[data-web-shell-user-images]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-user-files]'),
    ).not.toBeNull();
    expect(container.querySelector('textarea')?.value).toBe(content);
  });

  // 【補足】自動入力カードを展開した中でも参照チップが表示され、クリックでファイルプレビュー
  // （onAttachmentPreview）が開けること。
  it('preserves annotation chips and attachment previews beyond disclosure', () => {
    const content = '@README.md Review this\nsecond line';
    const onAttachmentPreview = vi.fn();
    const container = render(
      <UserMessage
        content={content}
        source="cron"
        inputAnnotations={[
          referenceAnnotation(content, '@README.md', {
            id: 'readme',
            kind: 'file',
            label: '@README.md',
            value: 'README.md',
          }),
        ]}
        onAttachmentPreview={onAttachmentPreview}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    act(() => toggle?.click());
    const chip = findByTitle(container, '@README.md');
    expect(chip).not.toBeNull();
    act(() => (chip as HTMLElement).click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'README.md',
      workspacePath: 'README.md',
    });
  });

  it.each([true, false])(
    // 【補足】文書モードでは展開ボタンを出さず、文書全体の「展開して出力」設定（TranscriptDocumentExpandedProvider）に
    // 従って全文を出すかどうかを決めること。全文を出さないときは、重い本文解析
    // （parseUserMessageContentSafely）を 1 回も呼ばないことを spy で確認する（性能最適化の検証）。
    'uses document expansion=%s for automatic input without controls',
    (documentExpanded) => {
      const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
      const container = render(
        <TranscriptRenderModeProvider value="document">
          <TranscriptDocumentExpandedProvider value={documentExpanded}>
            <UserMessage
              content={'full exported loop input\nwith a second line'}
              source="loop"
            />
          </TranscriptDocumentExpandedProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-summary]')
          ?.textContent,
      ).toBe('full exported loop input with a second line');
      expect(
        container.querySelector(
          '[data-web-shell-automatic-trigger-instructions]',
        ) !== null,
      ).toBe(documentExpanded);
      expect(parse).toHaveBeenCalledTimes(documentExpanded ? 1 : 0);
      expect(container.querySelector('button')).toBeNull();
      if (documentExpanded) {
        expect(container.textContent).toContain('full exported loop input');
      }
    },
  );

  // 【補足】最初は通常メッセージとして展開されていたものが、後から source=cron が届いて自動入力カードに
  // 変わったら、展開状態を引き継がず折りたたみに戻し、展開されるまで本文解析もしないこと。
  // StrictMode は開発時に描画を 2 回行うため、解析の呼び出し回数が 2 回になっている（論理的には 1 回）。
  it('resets expanded details when automatic source arrives', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const content = 'ordinary prompt\nwith details';
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const view = (source?: string) => (
      <I18nProvider language="en">
        <UserMessage content={content} source={source} />
      </I18nProvider>
    );
    act(() => root.render(<StrictMode>{view()}</StrictMode>));
    const genericToggle = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Show more');
    act(() => genericToggle?.click());
    expect(container.textContent).toContain('Collapse');
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockClear();

    act(() => root.render(<StrictMode>{view('cron')}</StrictMode>));
    const automaticToggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(automaticToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    act(() => automaticToggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  // 【補足】loop と cron の間で source が切り替わっても（同じ自動入力として正規化されるので）展開状態を保ち、
  // 本文が変わっていないので再解析もしないこと。
  it('keeps expanded details when loop normalizes to cron', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const content = 'First instruction\nSecond instruction';
    const view = (source: 'cron' | 'loop') => (
      <I18nProvider language="en">
        <UserMessage content={content} source={source} />
      </I18nProvider>
    );
    act(() => root.render(<StrictMode>{view('loop')}</StrictMode>));
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
    expect(parse).toHaveBeenCalled();
    parse.mockClear();

    act(() => root.render(<StrictMode>{view('cron')}</StrictMode>));
    expect(
      container
        .querySelector('[data-web-shell-automatic-trigger-message]')
        ?.getAttribute('data-source'),
    ).toBe('cron');
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);

    act(() => root.render(<StrictMode>{view('loop')}</StrictMode>));
    expect(
      container
        .querySelector('[data-web-shell-automatic-trigger-message]')
        ?.getAttribute('data-source'),
    ).toBe('loop');
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
    expect(parse).not.toHaveBeenCalled();
  });

  // 【補足】ホストがタグのツールチップ描画（renderComposerTagTooltip）だけを差し替えている場合、自動入力を
  // カード化せずにチップを表示し、ツールチップ描画にユーザーメッセージ用・読み取り専用の引数を渡すこと。
  it('honors a tooltip-only host renderer for cron input', () => {
    const content = '@README.md';
    const renderComposerTagTooltip = vi.fn(() => null);
    const container = render(
      <WebShellCustomizationProvider value={{ renderComposerTagTooltip }}>
        <UserMessage
          content={content}
          source="cron"
          inputAnnotations={[
            referenceAnnotation(content, '@README.md', {
              id: 'file:README.md',
              kind: 'file',
              value: 'README.md',
              serialized: '@README.md',
            }),
          ]}
        />
      </WebShellCustomizationProvider>,
    );

    expect(findByTitle(container, '@README.md')).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).toBeNull();
    expect(renderComposerTagTooltip).toHaveBeenCalledWith({
      tag: expect.objectContaining({ id: 'file:README.md' }),
      placement: 'user-message',
      readonly: true,
    });
  });

  // 【補足】編集中に textarea の内容が変わっても、元の自動入力の本文は変わらないので、
  // 「詳細の無い定型エコーか」の判定（isDetailFreeAutomaticEcho）を毎回やり直さないこと（入力のたびの無駄な処理を防ぐ）。
  it('does not rescan an unchanged automatic instruction during edits', () => {
    const matcher = vi.spyOn(automaticTrigger, 'isDetailFreeAutomaticEcho');
    const content = 'Original automatic prompt\nwith details';
    const container = render(
      <UserMessage editing content={content} source="cron" />,
    );
    const editor = container.querySelector('textarea');
    expect(editor).not.toBeNull();
    act(() => setTextareaValue(editor as HTMLTextAreaElement, 'edited once'));
    const calls = matcher.mock.calls.length;
    act(() => setTextareaValue(editor as HTMLTextAreaElement, 'edited twice'));
    expect(matcher).toHaveBeenCalledTimes(calls);
  });

  // 【補足】展開済みの自動入力カードの本文が別の内容に変わったら、折りたたみに戻して要約を新しい本文に更新し、
  // ユーザーが再び展開するまで新しい本文を解析しないこと（StrictMode のため解析回数は 2 回で 1 回分）。
  it('collapses changed automatic content without re-parsing it', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const view = (content: string) => (
      <I18nProvider language="en">
        <UserMessage content={content} source="cron" />
      </I18nProvider>
    );
    act(() =>
      root.render(
        <StrictMode>{view('First automatic instruction')}</StrictMode>,
      ),
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockClear();

    act(() =>
      root.render(
        <StrictMode>{view('Second automatic instruction')}</StrictMode>,
      ),
    );
    const nextToggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(nextToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-summary]')
        ?.textContent,
    ).toBe('Second automatic instruction');
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    act(() => nextToggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe('Second automatic instruction');
    expect(parse).toHaveBeenCalledTimes(2);
  });

  // 【補足】添付画像の数が増えるなど内容が変わった場合も、展開状態をリセットし、再展開まで解析しないこと。
  it('collapses an image update before parsing it again', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const view = (images: Array<{ data: string; mimeType: string }>) => (
      <UserMessage
        content="Instructions with image attachments"
        source="cron"
        images={images}
      />
    );
    act(() =>
      root.render(
        view([{ data: 'data:image/png;base64,YQ==', mimeType: 'image/png' }]),
      ),
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockClear();

    act(() =>
      root.render(
        view([
          { data: 'data:image/png;base64,YQ==', mimeType: 'image/png' },
          { data: 'data:image/png;base64,Yg==', mimeType: 'image/png' },
        ]),
      ),
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe('Instructions with image attachments');
    expect(parse).toHaveBeenCalledTimes(1);
  });

  // 【補足】React の並行描画（concurrent rendering）に関する検証。startTransition で本文 'beta' への更新を始めるが、
  // 同じ Suspense 境界内の SuspendingContent が保留（suspend）するため、その更新は確定（commit）されない。
  // その後 'alpha' に戻したとき、確定されなかった更新の影響で展開状態がリセットされたり再解析されたりせず、
  // 確定済みの「展開中」状態が保たれていることを確認する。状態のリセットを描画中ではなく確定時に行う設計の検証。
  // finally で保留中の Promise を解決し、テスト終了後に描画が宙ぶらりんにならないようにしている。
  it('keeps committed expanded details after an abandoned update', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    let attempted = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const view = (content: string, promise?: Promise<void>) => (
      <StrictMode>
        <I18nProvider language="en">
          <Suspense fallback={<p>pending-boundary</p>}>
            <UserMessage content={content} source="cron" />
            <SuspendingContent
              promise={promise}
              onSuspend={() => {
                attempted += 1;
              }}
            />
          </Suspense>
        </I18nProvider>
      </StrictMode>
    );
    act(() => root.render(view('alpha')));
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe('alpha');
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockClear();

    try {
      await act(async () => {
        startTransition(() => root.render(view('beta', blocked)));
        await Promise.resolve();
      });
      await vi.waitFor(() => {
        expect(attempted).toBeGreaterThan(0);
      });
      act(() => root.render(view('alpha')));
      const instructions = container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      );
      expect(instructions?.textContent).toBe('alpha');
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(parse).not.toHaveBeenCalled();
    } finally {
      await act(async () => release());
    }
  });

  it.each(['images', 'files'] as const)(
    // 【補足】添付の件数は同じで 1 件が差し替わっただけ（画像またはファイル）なら、展開状態を保ったまま
    // 新しい添付を表示すること（直前のテストの「件数が変わったら折りたたむ」との違いに注意）。
    'keeps automatic details expanded when one %s attachment is replaced',
    (kind) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const view = (attachments: {
        images?: Array<{ data: string; mimeType: string }>;
        files?: Array<{ name: string; mimeType: string; text: string }>;
      }) => (
        <UserMessage
          content="Instructions with attachments"
          source="cron"
          {...attachments}
        />
      );
      const initial =
        kind === 'images'
          ? {
              images: [
                { data: 'data:image/png;base64,YQ==', mimeType: 'image/png' },
              ],
            }
          : {
              files: [{ name: 'one.txt', mimeType: 'text/plain', text: 'one' }],
            };
      const replacement =
        kind === 'images'
          ? {
              images: [
                { data: 'data:image/png;base64,Yg==', mimeType: 'image/png' },
              ],
            }
          : {
              files: [{ name: 'two.txt', mimeType: 'text/plain', text: 'two' }],
            };
      act(() => root.render(view(initial)));
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-automatic-trigger-message] button',
      );
      act(() => toggle?.click());
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      act(() => root.render(view(replacement)));
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(
        container.querySelector(
          '[data-web-shell-automatic-trigger-instructions]',
        )?.textContent,
      ).toBe('Instructions with attachments');
      if (kind === 'images') {
        expect(container.querySelector('img')?.getAttribute('src')).toBe(
          'data:image/png;base64,Yg==',
        );
      } else {
        expect(container.textContent).toContain('two.txt');
      }
    },
  );

  // 【補足】ファイル添付が追加された（件数が変わった）場合は、折りたたみに戻して再展開まで解析しないこと。
  it('collapses a files attachment update before parsing it again', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const view = (
      files: { name: string; mimeType: string; text: string }[],
    ) => (
      <UserMessage
        content="Instructions with attachments"
        source="cron"
        files={files}
      />
    );
    const attachments = [
      { name: 'one.txt', mimeType: 'text/plain', text: 'one' },
    ];
    act(() => root.render(view(attachments)));
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockClear();

    act(() =>
      root.render(
        view([
          ...attachments,
          { name: 'two.txt', mimeType: 'text/plain', text: 'two' },
        ]),
      ),
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe('Instructions with attachments');
    expect(parse).toHaveBeenCalledTimes(1);
  });

  // 【補足】通常の吹き出しは高さ（scrollHeight）を測り ResizeObserver で監視して「長ければ折りたたむ」が、
  // 自動入力カードは最初からコンパクト表示なので、測定も監視もしないこと（無駄なレイアウト計算を避ける）。
  // 通常メッセージに切り替えたら測定・監視が始まり「Show more」が出ることも確認する。
  // vi.stubGlobal でグローバルの ResizeObserver をモックに差し替えている（afterEach で元に戻す）。
  it('does not measure automatic cards or subscribe ResizeObserver', () => {
    const height = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(500);
    const observer = vi.fn(() => ({ observe: vi.fn(), disconnect: vi.fn() }));
    vi.stubGlobal('ResizeObserver', observer);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (source?: string) => (
      <I18nProvider language="en">
        <UserMessage content="Long message\nwith details" source={source} />
      </I18nProvider>
    );
    act(() => root.render(view('cron')));
    expect(height).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();

    act(() => root.render(view(undefined)));
    expect(height).toHaveBeenCalled();
    expect(observer).toHaveBeenCalled();
    const toggle = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Show more');
    expect(toggle).toBeDefined();
  });

  // 【補足】通常メッセージから自動入力カードに変わったら、それまでの ResizeObserver を disconnect すること（監視の解除漏れ防止）。
  it('disconnects the ordinary observer when becoming an automatic card', () => {
    const disconnect = vi.fn();
    const observer = vi.fn(() => ({ observe: vi.fn(), disconnect }));
    vi.stubGlobal('ResizeObserver', observer);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (source?: string) => (
      <UserMessage content="Long message\nwith details" source={source} />
    );
    act(() => root.render(view()));
    expect(observer).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();

    act(() => root.render(view('cron')));
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledTimes(1);
  });

  // 【補足】前のテストで差し替えた ResizeObserver が afterEach の vi.unstubAllGlobals で元に戻っていること
  // （テスト間でモックが漏れないことの確認。テストの実行順に依存したテストになっている）。
  it('restores the baseline ResizeObserver after each test', () => {
    expect(vi.isMockFunction(globalThis.ResizeObserver)).toBe(false);
    expect(new globalThis.ResizeObserver(() => {}).unobserve).toBeTypeOf(
      'function',
    );
  });

  // 【補足】展開中の自動入力を編集モードにすると textarea に全文が入り、編集を終えると折りたたみに戻ること。
  // その後も再び展開できること。
  it('resets automatic instructions after editing and lets them reopen', () => {
    const content = '/loop inspect the edited copy\n\nrestore this detail';
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (editing: boolean) => (
      <I18nProvider language="en">
        <UserMessage content={content} source="cron" editing={editing} />
      </I18nProvider>
    );
    const toggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-automatic-trigger-message] button',
      );
    const instructions = () =>
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      );
    act(() => root.render(view(false)));
    expect(toggle()?.textContent).toBe('Show more');
    act(() => toggle()?.click());
    expect(instructions()?.textContent).toBe(content);
    act(() => root.render(view(true)));
    expect(container.querySelector('textarea')?.value).toBe(content);
    act(() => root.render(view(false)));
    expect(instructions()).toBeNull();
    expect(toggle()?.textContent).toBe('Show more');
    act(() => toggle()?.click());
    expect(instructions()?.textContent).toBe(content);
  });

  // 【補足】読み取り専用（readonly）モードでも、自動入力は折りたたまれていて、ボタンで展開できること
  // （文書モードと違い、閲覧者が操作できる画面なので展開ボタンを出す）。
  it('keeps readonly automatic instructions behind a disclosure', () => {
    const content = 'readonly automatic prompt\nsecond line';
    const container = render(
      <TranscriptRenderModeProvider value="readonly">
        <I18nProvider language="en">
          <UserMessage content={content} source="cron" />
        </I18nProvider>
      </TranscriptRenderModeProvider>,
    );
    const card = container.querySelector(
      '[data-web-shell-automatic-trigger-message]',
    );
    const toggle = card?.querySelector<HTMLButtonElement>('button');
    expect(toggle?.textContent).toBe('Show more');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      card?.querySelector('[data-web-shell-automatic-trigger-instructions]'),
    ).toBeNull();
    act(() => toggle?.click());
    expect(
      card?.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
  });

  // 【補足】自動入力の本文解析は、展開されるまで遅延させること（ループで大量に届く自動入力の描画を軽くするため）。
  it('defers default parsing until automatic instructions are opened', () => {
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const content = '/loop inspect the queue\nsecond line';
    const container = render(<UserMessage content={content} source="cron" />);
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(parse).not.toHaveBeenCalled();
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  // 【補足】"Autonomous loop tick" のような、ランタイムが自動で付ける定型文だけ（詳細の無いエコー）のメッセージは、
  // 文書モードでも詳細欄を出さず、本文解析もしないこと。
  it('skips document parsing for a detail-free runtime echo', () => {
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <UserMessage content="Autonomous loop tick" source="loop" />
      </TranscriptRenderModeProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
  });

  it.each([
    'Autonomous loop tick',
    'Loop tick — tasks from project loop.md',
    'Loop tick — tasks from home loop.md',
    'Loop tick — loop.md temporarily unavailable',
  ])('keeps instructions following the runtime echo %s', (echo) => {
    // 【補足】定型文の後ろに本物の指示が続いている場合は、エコーとはみなさず全文を詳細欄に出すこと。
    const content = `${echo}\nreal trailing instruction`;
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <UserMessage content={content} source="loop" />
      </TranscriptRenderModeProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
  });

  it.each([
    'Autonomous loop tick',
    'Loop tick — tasks from project loop.md',
    'Loop tick — tasks from home loop.md',
    'Loop tick — loop.md temporarily unavailable',
  ])('does not offer a redundant disclosure for runtime echo %s', (content) => {
    // 【補足】定型文だけのメッセージでは、要約がすでに全文なので、意味の無い「Show more」ボタンを出さないこと。
    const container = render(
      <I18nProvider language="en">
        <UserMessage content={content} source="loop" />
      </I18nProvider>,
    );
    const card = container.querySelector(
      '[data-web-shell-automatic-trigger-message]',
    );
    expect(card?.textContent).toContain(content);
    expect(card?.querySelector('button')).toBeNull();
    expect(
      card?.querySelector('[data-web-shell-automatic-trigger-instructions]'),
    ).toBeNull();
  });

  it.each([
    'Loop tick — real instruction\nsecond line',
    `Loop tick — tasks from ${'x'.repeat(600)} FINAL-MARKER`,
  ])(
    // 【補足】"Loop tick — " で始まっても、複数行の指示や、定型文と一致しない長い文は本物の指示なので、
    // 展開ボタンと詳細欄を残すこと（接頭辞だけでエコーと誤判定しない）。
    'retains details for a real instruction with a Loop tick prefix',
    (content) => {
      const container = render(
        <I18nProvider language="en">
          <UserMessage content={content} source="cron" />
        </I18nProvider>,
      );
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-automatic-trigger-message] button',
      );
      expect(toggle?.textContent).toBe('Show more');
      act(() => toggle?.click());
      expect(
        container.querySelector(
          '[data-web-shell-automatic-trigger-instructions]',
        )?.textContent,
      ).toBe(content);
    },
  );

  // 【補足】既知の定型文と一致しない "Loop tick — ..." は、文書エクスポートでも全文を残すこと（ボタンは出さない）。
  // 将来ランタイムが新しい定型文を追加しても、内容が黙って消えないようにするため。
  it('keeps a Loop tick-prefixed prompt in exported documents', () => {
    const content = 'Loop tick — tasks from an unrecognized future source';
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <UserMessage content={content} source="cron" />
      </TranscriptRenderModeProvider>,
    );
    const instructions = container.querySelector(
      '[data-web-shell-automatic-trigger-instructions]',
    );
    expect(instructions?.textContent).toBe(content);
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-message] button',
      ),
    ).toBeNull();
  });

  // 【補足】1 行で短い自動入力でも、定型エコーでなければ展開ボタンを出して詳細（スラッシュ強調付き）を見られること。
  it('keeps details available for short non-echo automatic input', () => {
    const content = '/loop check PR';
    const container = render(
      <I18nProvider language="en">
        <UserMessage content={content} source="loop" />
      </I18nProvider>,
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle?.textContent).toBe('Show more');
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
  });

  // 【補足】空白・改行だけの自動入力では、カードも吹き出しも作らないこと（空の吹き出しが並ぶのを防ぐ）。
  it('does not create an empty automatic bubble', () => {
    const container = render(<UserMessage content={' \n'} source="cron" />);
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).toBeNull();
    expect(container.querySelector('[data-web-shell-user-bubble]')).toBeNull();
  });

  // 【補足】ここからスケジュールタスク実行メッセージの検証。本文がスケジュールタスク実行の形式なら、
  // source=cron であっても汎用の自動トリガーカードではなく、構造化された専用カードを優先して表示すること。
  it('prioritizes the structured per-run card over an automatic source without host overrides', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage content={scheduledTaskRunContent} source="cron" />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-scheduled-task-run-message]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).toBeNull();
  });

  // 【補足】スケジュールタスク実行カードは、メタ情報（タスク名・ID・起動方法・セッション）を表示言語（ここでは中国語）に
  // 翻訳して表示し、ユーザーの指示文を表示する。一方、エージェント向けの定型の注意書き
  // （"Do not create or modify a schedule"）は表示しないこと。この専用カードはホストの本文描画の差し替えよりも優先される。
  it('renders scheduled-task context as a compact localized card', () => {
    const renderUserMessageContent = vi.fn(() => <span>custom message</span>);
    const content = scheduledTaskRunContent;
    const container = render(
      <I18nProvider language="zh-CN">
        <WebShellCustomizationProvider value={{ renderUserMessageContent }}>
          <UserMessage content={content} source="cron" />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(
      container.querySelector('[data-web-shell-scheduled-task-run-message]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).toBeNull();
    expect(container.textContent).toContain('定时任务运行');
    expect(container.textContent).toContain('Review PRs');
    expect(container.textContent).toContain('任务 ID: task-1');
    expect(container.textContent).toContain('定时触发');
    expect(container.textContent).toContain('每次新会话');
    expect(container.textContent).toContain('review the next PR');
    expect(container.textContent).not.toContain(
      'Do not create or modify a schedule',
    );
    expect(renderUserMessageContent).not.toHaveBeenCalled();
  });

  // 【補足】スケジュールタスク実行カード内のユーザー指示でも、スラッシュコマンドの強調と URL のリンク化が効くこと。
  // URL 直後の ", then reply" がリンクに含まれず残ることも確認する。
  it('highlights slash commands and linkifies URLs inside a scheduled-task prompt', () => {
    const content =
      'Scheduled task: Check incidents\n' +
      'Task ID: task-2\n' +
      'Schedule: 0 * * * *\n' +
      'Triggered at: 2026-08-26T07:27:00.000Z\n' +
      'Trigger: scheduled\n' +
      'Session: new chat for this run\n\n' +
      'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.\n\n' +
      '/review check https://status.example.com/incidents, then reply';
    const container = render(<UserMessage content={content} />);

    const message = container.querySelector(
      '[data-web-shell-scheduled-task-run-message]',
    );
    expect(message).not.toBeNull();
    const link = message?.querySelector(
      'a[href="https://status.example.com/incidents"]',
    );
    expect(link).not.toBeNull();
    expect(
      message?.querySelector('[data-web-shell-user-slash-command]')
        ?.textContent,
    ).toBe('/review');
    expect(container.textContent).toContain(', then reply');
  });

  // 【補足】送信失敗（sendFailed）のメッセージには、吹き出しの左側（DOM 上で吹き出しより前）に「!」の再送ボタンを出し、
  // クリックで onRetrySend が 1 回呼ばれること。compareDocumentPosition で DOM 上の前後関係を確認している。
  it('renders a left exclamation resend button for a failed send', () => {
    const onRetrySend = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          sendFailed
          onRetrySend={onRetrySend}
        />
      </I18nProvider>,
    );

    const retry = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resend"]',
    );
    const bubble = container.querySelector('[data-web-shell-user-bubble]');
    expect(retry).not.toBeNull();
    expect(retry?.type).toBe('button');
    expect(retry?.getAttribute('data-send-failed-status')).toBe('failed');
    expect(bubble).not.toBeNull();
    expect(
      Boolean(
        retry!.compareDocumentPosition(bubble!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    act(() => retry?.click());
    expect(onRetrySend).toHaveBeenCalledTimes(1);
  });

  // 【補足】送信結果が不明（uncertain。通信が途切れて届いたか分からない）の場合は、「送信されていないかも —
  // クリックで再送」という別のラベルにし、data-send-failed-status を uncertain にすること。
  it('uses an uncertain-delivery label when sendFailedStatus is uncertain', () => {
    const onRetrySend = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          sendFailed
          sendFailedStatus="uncertain"
          onRetrySend={onRetrySend}
        />
      </I18nProvider>,
    );

    const retry = container.querySelector<HTMLButtonElement>(
      'button[aria-label="May not have sent — click to resend"]',
    );
    expect(retry).not.toBeNull();
    expect(retry?.getAttribute('data-send-failed-status')).toBe('uncertain');
  });

  // 【補足】送信失敗でなければ再送ボタンは出さないこと。
  it('does not render send failure controls by default', () => {
    const container = render(<UserMessage content="hello world" />);

    expect(container.querySelector('[data-send-failed-status]')).toBeNull();
    expect(container.querySelector('button[aria-label="Resend"]')).toBeNull();
  });

  // 【補足】ここから参照チップの検証。送信時の注釈（inputAnnotations）で範囲指定された @.qwen/ を、
  // 先頭の @ を除いた表示（.qwen/）のチップにし、title にはシリアライズ形式（@.qwen/）を持たせること。
  it('renders file references as chips from input annotations', () => {
    const content = 'list @.qwen/ files';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@.qwen/', {
            id: 'file:@.qwen/',
            kind: 'file',
            value: '.qwen/',
            serialized: '@.qwen/',
          }),
        ]}
      />,
    );
    const chip = container.querySelector('[title="@.qwen/"]');

    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe('.qwen/');
    expect(container.textContent).toContain('list .qwen/ files');
  });

  // 【補足】ホストが種類ごとのアイコン（composerTagIcons）を設定していれば、チップのアイコンにその画像を
  // CSS 変数 --user-message-tag-icon-url 経由で使うこと。
  it('uses configured composer tag icons for annotation chips', () => {
    const content = 'list @.qwen/ files';
    const container = render(
      <WebShellCustomizationProvider
        value={{
          composerTagIcons: { file: '/custom-file.svg' },
        }}
      >
        <UserMessage
          content={content}
          inputAnnotations={[
            referenceAnnotation(content, '@.qwen/', {
              id: 'file:@.qwen/',
              kind: 'file',
              value: '.qwen/',
              serialized: '@.qwen/',
            }),
          ]}
        />
      </WebShellCustomizationProvider>,
    );
    const icon = container.querySelector<HTMLElement>(
      '[title="@.qwen/"] [aria-hidden="true"]',
    );

    expect(icon).not.toBeNull();
    expect(icon?.style.getPropertyValue('--user-message-tag-icon-url')).toBe(
      'url("/custom-file.svg")',
    );
  });

  // 【補足】ファイル以外の参照（拡張機能 @ext:・MCP @mcp:）もチップになり、本文には値（browser / docs）が表示されること。
  it('renders extension and MCP references as chips from input annotations', () => {
    const content = '@ext:browser and @mcp:docs';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@ext:browser', {
            id: 'extension:@ext:browser',
            kind: 'extension',
            value: 'browser',
            serialized: '@ext:browser',
          }),
          referenceAnnotation(content, '@mcp:docs', {
            id: 'mcp:@mcp:docs',
            kind: 'mcp',
            value: 'docs',
            serialized: '@mcp:docs',
          }),
        ]}
      />,
    );

    expect(container.querySelector('[title="@ext:browser"]')).not.toBeNull();
    expect(container.querySelector('[title="@mcp:docs"]')).not.toBeNull();
    expect(container.textContent).toContain('browser and docs');
  });

  it.each(['extension', 'file', 'mcp', 'skill'] as const)(
    // 【補足】組み込みの種類（extension / file / mcp / skill）には、ホストの設定が無くても既定のアイコンが付くこと。
    'renders the built-in %s icon for annotation chips',
    (kind) => {
      const serialized = `@${kind}:reference`;
      const container = render(
        <UserMessage
          content={serialized}
          inputAnnotations={[
            referenceAnnotation(serialized, serialized, {
              id: `${kind}:reference`,
              kind,
              value: kind,
              serialized,
            }),
          ]}
        />,
      );

      expect(
        container.querySelector(`[title="${serialized}"] [aria-hidden="true"]`),
      ).not.toBeNull();
    },
  );

  // 【補足】注釈の無いメールアドレス中の @ を参照チップと誤認しないこと。
  it('does not render inline email addresses as chips', () => {
    const container = render(<UserMessage content="mail me at a@b.test" />);

    expect(container.querySelector('[title="@b.test"]')).toBeNull();
    expect(container.textContent).toContain('a@b.test');
  });

  // 【補足】ホストの本文パーサーが返したテキスト断片内の URL も、リンクに変換されること。
  it('linkifies URLs in text parts from a host-provided parser', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: 'see https://example.com/parsed ' },
            {
              type: 'tag',
              tag: {
                id: 'file:readme',
                kind: 'file',
                value: 'readme',
                serialized: '@file:readme',
              },
            },
          ],
        }}
      >
        <UserMessage content="see https://example.com/parsed @file:readme" />
      </WebShellCustomizationProvider>,
    );

    expect(
      container.querySelector('a[href="https://example.com/parsed"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('readme');
  });

  // 【補足】本文中の URL は新しいタブで開く外部リンク（target="_blank"）にし、rel="noopener noreferrer" を付けること。
  // noopener が無いと、開いた先のページが window.opener 経由で元のページを操作できてしまう（タブナビング攻撃）。
  // URL 直後の "," はリンクに含めないことも確認する。
  it('renders URLs in message text as external links', () => {
    const container = render(
      <UserMessage content="see https://example.com/docs, then reply" />,
    );

    const link = container.querySelector(
      '[data-web-shell-user-bubble] a[href="https://example.com/docs"]',
    );
    expect(link).not.toBeNull();
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.textContent).toContain(
      'see https://example.com/docs, then reply',
    );
  });

  // 【補足】URL のリンク化と参照チップが同じメッセージ内で両立すること。
  it('renders URLs as links alongside annotated reference chips', () => {
    const content = 'open https://example.com with @ext:browser';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@ext:browser', {
            id: '@ext:browser',
            kind: 'extension',
            value: 'browser',
            serialized: '@ext:browser',
          }),
        ]}
      />,
    );

    expect(
      container.querySelector('a[href="https://example.com"]'),
    ).not.toBeNull();
    expect(container.querySelector('[title="@ext:browser"]')).not.toBeNull();
  });

  // 【補足】注釈が無い場合は、@ で始まる文字列を推測でチップにせず、そのままテキストとして表示すること。
  // チップ化の根拠は送信時に記録された注釈だけ、という設計。
  it('keeps references as text without input annotations', () => {
    const container = render(<UserMessage content="open @dataset:users" />);

    expect(container.querySelector('[title="@dataset:users"]')).toBeNull();
    expect(container.textContent).toContain('open @dataset:users');
  });

  // 【補足】拡張子の無いファイル名（Makefile）でも、注釈があればファイル参照チップになること。
  it('renders extensionless file references from input annotations', () => {
    const content = 'open @Makefile and @src/Makefile';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@Makefile', {
            id: 'file:@Makefile',
            kind: 'file',
            value: 'Makefile',
            serialized: '@Makefile',
          }),
          referenceAnnotation(content, '@src/Makefile', {
            id: 'file:@src/Makefile',
            kind: 'file',
            value: 'src/Makefile',
            serialized: '@src/Makefile',
          }),
        ]}
      />,
    );

    expect(container.querySelector('[title="@Makefile"]')).not.toBeNull();
    expect(container.querySelector('[title="@src/Makefile"]')).not.toBeNull();
    expect(container.textContent).toContain('open Makefile and src/Makefile');
  });

  // 【補足】MCP リソースの参照では、`:` などの区切り文字を `\:` でエスケープしてシリアライズする。
  // 末尾の '.' を含む参照でも注釈の範囲どおりにチップ化し、表示ではエスケープを外した値（docs:res://doc.）を出すこと。
  it('keeps MCP resource trailing punctuation from input annotations', () => {
    const serialized = '@docs\\:res\\://doc.';
    const content = `open ${serialized} now`;
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, serialized, {
            id: `mcp:${serialized}`,
            kind: 'mcp',
            value: 'docs:res://doc.',
            serialized,
          }),
        ]}
      />,
    );

    expect(findByTitle(container, serialized)).not.toBeNull();
    expect(container.textContent).toContain('open docs:res://doc. now');
  });

  // 【補足】末尾がエスケープされた記号（`\:`）の参照でも、末尾の記号を落とさずにチップ化すること。
  it('keeps escaped trailing punctuation from input annotations', () => {
    const serialized = '@path\\:';
    const content = `open ${serialized}`;
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, serialized, {
            id: `file:${serialized}`,
            kind: 'file',
            value: 'path:',
            serialized,
          }),
        ]}
      />,
    );

    expect(findByTitle(container, serialized)).not.toBeNull();
    expect(container.textContent).toContain('open path:');
  });

  // 【補足】ホストが独自に追加した参照の種類（dataset）も、ラベル（Dataset）と値（users）、ホスト設定のアイコンでチップ化されること。
  // ここでは referenceAnnotation ヘルパーを使わず、注釈オブジェクトの形（start/end は文字位置）をそのまま書いている。
  it('renders custom provider references from input annotations', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          composerTagIcons: { dataset: '/dataset.svg' },
        }}
      >
        <UserMessage
          content="open @dataset:users"
          inputAnnotations={[
            {
              type: 'reference',
              start: 5,
              end: 19,
              text: '@dataset:users',
              reference: {
                id: 'dataset:users',
                kind: 'dataset',
                label: 'Dataset',
                value: 'users',
                serialized: '@dataset:users',
              },
            },
          ]}
        />
      </WebShellCustomizationProvider>,
    );
    const chip = container.querySelector('[title="@dataset:users"]');
    const icon = chip?.querySelector<HTMLElement>('[aria-hidden="true"]');

    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe('Datasetusers');
    expect(icon?.style.getPropertyValue('--user-message-tag-icon-url')).toBe(
      'url("/dataset.svg")',
    );
  });

  // 【補足】ここから添付の検証。画像は base64 データから data: URL を組み立てて <img> で表示すること。
  it('renders images when provided', () => {
    const container = render(
      <UserMessage
        content="check this"
        images={[{ data: 'abc', mimeType: 'image/png' }]}
      />,
    );
    expect(container.textContent).toContain('check this');
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('data:image/png;base64,abc');
  });

  // 【補足】画像のクリックでプレビュー（onImagePreview）が開くこと。本文が空なので吹き出しは作らないことも確認する。
  // 第 3 引数は添付の出所情報で、通常の画像では undefined。
  it('opens the image preview on click', () => {
    const onImagePreview = vi.fn();
    const container = render(
      <UserMessage
        content=""
        images={[{ data: 'abc', mimeType: 'image/png' }]}
        onImagePreview={onImagePreview}
      />,
    );
    const img = container.querySelector('img')!;
    expect(container.querySelector('[data-web-shell-user-bubble]')).toBeNull();
    act(() => img.click());
    expect(onImagePreview).toHaveBeenCalledWith(
      'data:image/png;base64,abc',
      expect.any(String),
      undefined,
    );
  });

  // 【補足】アップロード済みの画像（attachmentId あり）は、プレビューに添付 ID を渡し、元の添付データを参照できるようにすること。
  it('keeps uploaded images attachment-backed when opening the preview', () => {
    const onImagePreview = vi.fn();
    const container = render(
      <UserMessage
        content=""
        images={[
          {
            data: 'abc',
            mimeType: 'image/png',
            attachmentId: 'photo.png',
          },
        ]}
        onImagePreview={onImagePreview}
      />,
    );

    act(() => container.querySelector('img')?.click());
    expect(onImagePreview).toHaveBeenCalledWith(
      'data:image/png;base64,abc',
      expect.any(String),
      { kind: 'attachment', attachmentId: 'photo.png' },
    );
  });

  // 【補足】BMP 画像も共通の安全な画像ソース判定（許可する MIME タイプの方針）を通って表示されること。
  it('renders BMP images through the shared safe-source policy', () => {
    const container = render(
      <UserMessage
        content=""
        images={[{ data: 'Qk0=', mimeType: 'image/bmp' }]}
      />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/bmp;base64,Qk0=',
    );
  });

  // 【補足】ファイル添付はファイル名入りのチップとして表示されること。
  it('renders file attachment chips when provided', () => {
    const container = render(
      <UserMessage
        content="check this"
        files={[{ name: 'app.log', mimeType: 'text/plain' }]}
      />,
    );
    expect(container.textContent).toContain('check this');
    expect(container.textContent).toContain('app.log');
  });

  // 【補足】ファイルだけで本文が空のメッセージでは、空の吹き出しを作らずファイル一覧だけを表示すること。
  it('does not render an empty bubble for a file-only message', () => {
    const container = render(
      <UserMessage
        content=""
        files={[{ name: 'app.log', mimeType: 'text/plain' }]}
      />,
    );

    expect(
      container.querySelector('[data-web-shell-user-files]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-web-shell-user-bubble]')).toBeNull();
  });

  // 【補足】検索などでメッセージの位置へ移動したときの点滅強調（isLocateFlashing）は、吹き出しが無いファイルだけの
  // メッセージでは外側の要素に付けること（付ける先が無くて強調されない、という事態を防ぐ）。
  it('flashes the wrapper for a located file-only message', () => {
    const container = render(
      <UserMessage
        content=""
        files={[{ name: 'app.log', mimeType: 'text/plain' }]}
        isLocateFlashing
      />,
    );

    expect(
      container.querySelector('[data-web-shell-user-files]')?.parentElement
        ?.className,
    ).toContain('flash');
  });

  it.each([
    ['report.HTML', 'text/html', 'HTML', 'html'],
    ['README', 'text/plain', 'text/plain', 'file-text'],
    ['LICENSE', '', 'FILE', 'file'],
  ])('renders attachment metadata for %s', (name, mimeType, type, icon) => {
    // 【補足】添付ファイルのカードに名前・種類表示・アイコンが出ること。種類は拡張子があればそれを大文字で（HTML）、
    // 無ければ MIME タイプ（text/plain）、どちらも無ければ "FILE" になる。表の列は [ファイル名, MIME, 種類表示, アイコン]。
    const container = render(
      <UserMessage content="" files={[{ name, mimeType }]} />,
    );
    const card = container.querySelector('[data-web-shell-user-files]');
    expect(card?.querySelector(`[title="${name}"]`)?.textContent).toBe(name);
    expect(card?.querySelector(`[title="${type}"]`)?.textContent).toBe(type);
    expect(
      card?.querySelector(
        icon === 'file-text'
          ? 'svg.lucide-file-text'
          : `[data-file-type-icon="${icon}"]`,
      ),
    ).not.toBeNull();
  });

  // 【補足】送信済みのテキスト添付のチップをクリックすると、その内容でプレビュー（onAttachmentPreview）が開くこと。
  // チップが本文の吹き出しの外側に置かれていることも確認する。
  it('previews a sent text attachment when its chip is clicked', () => {
    const onAttachmentPreview = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="check this"
          files={[
            {
              name: 'app.log',
              mimeType: 'text/plain',
              text: 'line one',
            },
          ]}
          onAttachmentPreview={onAttachmentPreview}
        />
      </I18nProvider>,
    );

    act(() => {
      (container.querySelector('[role="button"]') as HTMLElement).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'app.log',
      mimeType: 'text/plain',
      text: 'line one',
    });
    const chip = container.querySelector('[role="button"]') as HTMLElement;
    expect(
      container.querySelector('[data-web-shell-user-bubble]')?.contains(chip),
    ).toBe(false);
  });

  // 【補足】履歴から再生したメッセージの添付は本文を持たず、デーモン上の添付 ID だけを持つ。
  // その場合は ID を渡してプレビューすること（プレビュー側がデーモンから内容を取得する）。
  it('previews a replayed daemon attachment by id', () => {
    const onAttachmentPreview = vi.fn();
    const container = render(
      <UserMessage
        content="check this"
        files={[
          {
            name: 'data.json',
            mimeType: 'text/plain',
            attachmentId: 'attachment-1',
          },
        ]}
        onAttachmentPreview={onAttachmentPreview}
      />,
    );

    act(() => {
      (container.querySelector('[role="button"]') as HTMLElement).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'data.json',
      mimeType: 'text/plain',
      attachmentId: 'attachment-1',
    });
  });

  it.each(['Enter', ' '])(
    // 【補足】キーボード操作（Enter / スペース）でもチップからプレビューを開けること（アクセシビリティ対応。
    // role="button" の要素はキーボードでも押せる必要がある）。
    'previews a file attachment with the %s key',
    (key) => {
      const onAttachmentPreview = vi.fn();
      const container = render(
        <UserMessage
          content="check this"
          files={[
            {
              name: 'data.json',
              mimeType: 'application/json',
              attachmentId: 'data.json',
            },
          ]}
          onAttachmentPreview={onAttachmentPreview}
        />,
      );
      const chip = container.querySelector('[role="button"]') as HTMLElement;

      act(() => {
        chip.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true }),
        );
      });

      expect(onAttachmentPreview).toHaveBeenCalledWith({
        name: 'data.json',
        mimeType: 'application/json',
        attachmentId: 'data.json',
      });
    },
  );

  // 【補足】送信に失敗したメッセージの添付は、まだブラウザ内の Blob として手元にあるので、それを渡してプレビューすること。
  it('previews a local attachment blob after a failed send', () => {
    const onAttachmentPreview = vi.fn();
    const data = new Blob(['draft']);
    const container = render(
      <UserMessage
        content="check this"
        files={[{ name: 'draft.txt', mimeType: 'text/plain', data }]}
        onAttachmentPreview={onAttachmentPreview}
      />,
    );

    act(() => {
      (container.querySelector('[role="button"]') as HTMLElement).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'draft.txt',
      mimeType: 'text/plain',
      data,
    });
  });

  // 【補足】ワークスペース内のファイルを参照したタグ（@docs/notes.txt）は、クリックでワークスペースのパスを
  // 渡してプレビューすること。表示名はファイル名（notes.txt）で、テキストファイルのアイコンが付く。
  it('previews a sent workspace file tag by path', () => {
    const onAttachmentPreview = vi.fn();
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'file:docs/notes.txt',
                value: 'docs/notes.txt',
                kind: 'file',
                serialized: '@docs/notes.txt',
              },
            },
          ],
        }}
      >
        <UserMessage
          content="@docs/notes.txt"
          onAttachmentPreview={onAttachmentPreview}
        />
      </WebShellCustomizationProvider>,
    );

    act(() => {
      (container.querySelector('[role="button"]') as HTMLElement).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      workspacePath: 'docs/notes.txt',
    });
    expect(container.querySelector('svg.lucide-file-text')).not.toBeNull();
    expect(container.textContent).toContain('docs/notes.txt');
  });

  // 【補足】ディレクトリを参照したタグ（metadata.fileKind = 'directory'）はプレビューできないので、ボタンにしないこと。
  it('does not make a sent directory tag previewable', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'file:@docs/',
                value: 'docs',
                kind: 'file',
                metadata: { fileKind: 'directory' },
                serialized: '@docs/',
              },
            },
          ],
        }}
      >
        <UserMessage content="@docs/" onAttachmentPreview={vi.fn()} />
      </WebShellCustomizationProvider>,
    );

    expect(container.querySelector('[role="button"]')).toBeNull();
  });

  // 【補足】ここからホストアプリによるカスタマイズの検証。本文描画（renderUserMessageContent）が指定されていれば、
  // 既定の描画の代わりにそれを使い、本文と注釈を引数として渡すこと。
  it('uses a custom content renderer when provided', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          renderUserMessageContent: ({ content, inputAnnotations }) => (
            <span data-testid="tag-chip">
              {content.slice(1)}:{inputAnnotations?.length ?? 0}
            </span>
          ),
        }}
      >
        <UserMessage
          content="@.husky/_/husky.sh xuyao"
          inputAnnotations={[
            {
              type: 'reference',
              start: 0,
              end: 19,
              text: '@.husky/_/husky.sh',
              reference: {
                id: 'file:@.husky/_/husky.sh',
                kind: 'file',
                value: '.husky/_/husky.sh',
                serialized: '@.husky/_/husky.sh',
              },
            },
          ]}
        />
      </WebShellCustomizationProvider>,
    );

    expect(container.querySelector('[data-testid="tag-chip"]')).not.toBeNull();
    expect(container.textContent).toContain('.husky/_/husky.sh xuyao:1');
  });

  // 【補足】ホストの本文パーサーが返したタグ断片（<context /> など独自タグ）を、ラベルと値を持つチップとして描画すること。
  it('renders parsed user-message tag parts', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: 'open ' },
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                label: 'Table',
                value: 'orders',
                serialized: '<context />',
              },
            },
          ],
        }}
      >
        <UserMessage content="open <context />" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toContain('open ');
    expect(container.textContent).toContain('Table');
    expect(container.textContent).toContain('orders');
  });

  // 【補足】セキュリティの検証。ホストが返したタグのアイコンが `javascript:` のような危険な URL の場合、
  // HTML にも CSS 変数にも出力しないこと（スクリプト実行などに悪用される URL をそのまま使わない）。
  it('guards parsed tag mask icon sources', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                label: 'Table',
                value: 'orders',
                icon: 'javascript:alert(1)',
              },
            },
          ],
        }}
      >
        <UserMessage content="<context />" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toContain('orders');
    expect(container.innerHTML).not.toContain('javascript:alert');
    expect(
      container.querySelector('[style*="--user-message-tag-icon-url"]'),
    ).toBeNull();
  });

  // 【補足】kind（ここでは table）を持つタグは入力欄のチップと同じ見た目で描画し、生のラベル（'@'）は表示しないこと。
  it('renders kind-based tags like composer chips without the raw label', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: 'explain ' },
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                label: '@',
                value: 'project.orders',
                kind: 'table',
                serialized: '<context />',
              },
            },
            { type: 'text', text: ' now' },
          ],
        }}
      >
        <UserMessage content="explain <context /> now" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toBe('explain project.orders now');
    expect(container.querySelector('[title="project.orders"]')).not.toBeNull();
  });

  // 【補足】ホストの本文パーサー由来のタグでも、composerTagIcons に設定した種類別アイコンが使われること。
  it('uses custom composer tag icons for parsed user-message tags', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          composerTagIcons: {
            table: 'https://example.test/table.svg',
          },
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                value: 'project.orders',
                kind: 'table',
                serialized: '<context />',
              },
            },
          ],
        }}
      >
        <UserMessage content="<context />" />
      </WebShellCustomizationProvider>,
    );

    expect(
      container.querySelector('[style*="https://example.test/table.svg"]'),
    ).not.toBeNull();
  });

  // 【補足】タグのクリック（および Enter キー）で、ホストのハンドラー onComposerTagClick が呼ばれること。
  // 引数には「ユーザーメッセージ上のタグである」こと（placement: 'user-message'）、読み取り専用であること、
  // ポップアップ表示位置の基準となる矩形（anchorRect）が含まれる。
  it('fires user-message tag clicks with the user-message placement', () => {
    const onComposerTagClick = vi.fn();
    const container = render(
      <WebShellCustomizationProvider
        value={{
          onComposerTagClick,
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                value: 'project.orders',
                kind: 'table',
                serialized: '<context />',
              },
            },
          ],
        }}
      >
        <UserMessage content="<context />" />
      </WebShellCustomizationProvider>,
    );
    const chip = container.querySelector('[role="button"]') as HTMLElement;

    act(() => chip.click());
    expect(onComposerTagClick).toHaveBeenCalledWith(
      expect.objectContaining({
        placement: 'user-message',
        readonly: true,
        tag: expect.objectContaining({ id: 'ctx-1' }),
        anchorRect: expect.any(Object),
      }),
    );

    act(() => {
      chip.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(onComposerTagClick).toHaveBeenCalledTimes(2);
    expect(onComposerTagClick).toHaveBeenLastCalledWith(
      expect.objectContaining({
        placement: 'user-message',
        readonly: true,
      }),
    );
  });

  // 【補足】ここから例外時のフォールバックの検証。ホストの本文パーサーが例外を投げても画面全体を壊さず、
  // 生の本文を（URL のリンク化だけ行って）表示すること。console.warn は出力を抑えて監視する。
  it('falls back to raw content when user-message parsing throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => {
            throw new Error('bad host payload');
          },
        }}
      >
        <UserMessage content="raw <broken /> https://example.com/x" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toBe('raw <broken /> https://example.com/x');
    expect(
      container.querySelector('a[href="https://example.com/x"]'),
    ).not.toBeNull();
    warn.mockRestore();
  });

  // 【補足】ホストのタグ描画・ツールチップ描画が例外を投げても、既定のチップ（ラベルと値）で表示し、
  // それぞれの例外を決まったメッセージで console.warn に記録すること。
  it('falls back when user-message tag rendering throws', () => {
    const renderError = new Error('bad tag renderer');
    const tooltipError = new Error('bad tag tooltip');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                label: 'Table',
                value: 'orders',
                serialized: '<context />',
              },
            },
          ],
          renderComposerTag: () => {
            throw renderError;
          },
          renderComposerTagTooltip: () => {
            throw tooltipError;
          },
        }}
      >
        <UserMessage content="<context />" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toContain('Table');
    expect(container.textContent).toContain('orders');
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] user message tag render failed',
      renderError,
    );
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] user message tag tooltip render failed',
      tooltipError,
    );
    warn.mockRestore();
  });
});

// 【補足】ワークスペースエージェント（複数エージェントの協調機能）が投稿したメッセージでは、
// 投稿者（author）のエージェント名を本文と一緒に表示すること。
describe('UserMessage author', () => {
  it('names the agent that posted the message', () => {
    const container = render(
      <UserMessage
        content="@writer your turn"
        author={{ name: 'reviewer', color: '#f80' }}
      />,
    );
    expect(container.textContent).toContain('reviewer');
    expect(container.textContent).toContain('@writer your turn');
  });
});

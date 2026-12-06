// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
  type UserMessageContentParser,
} from '../customization';
import { getTranslator } from '../i18n';
import { QueuedPromptDisplay, type QueuedPrompt } from './QueuedPromptDisplay';

// 【補足】このファイルの役割: QueuedPromptDisplay（エージェントの応答中にユーザーが送ったプロンプトの
// 送信待ちキューを入力欄の上に一覧表示するコンポーネント。components/ComposerStatusStack.tsx から描画される）
// の単体テスト。表示文言は zh-CN の翻訳（getTranslator('zh-CN')）で検証している。
// 主な検証観点:
// 1. 表示: 空なら何も出さない / テキスト・画像サムネイル・添付ファイルの並び / 安全でない画像 data URI を出さない
// 2. 状態ラベル: サーバー側キュー済み（serverState）・ターン途中挿入待ち（midTurnState）・送信中のスピナー
// 3. ボタンの出し分けと有効/無効: 挿入（insert）・今すぐ送信（send-now）・削除・編集が、
//    デーモンの対応機能（canMutateMidTurn 等）や行の状態に応じて正しく制御されること
// 4. 参照タグ（inputAnnotations / カスタムパーサー）のタグ表示と、壊れた入力での生テキストへのフォールバック
// 5. プレビューの文字数上限（240 文字）での切り詰め

// 【補足】React に act() 対応のテスト環境であることを知らせるフラグ（未設定だと act() 使用時に警告が出る）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = getTranslator('zh-CN');
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】新しい <div> に描画して mounted に記録するヘルパー。afterEach でまとめてアンマウント・除去する。
function render(node: React.ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

// 【補足】コンポーネントを描画する共通ヘルパー。
// - overrides: props の上書き（Partial<React.ComponentProps<...>> は「コンポーネントの props 型の全項目を
//   省略可能にした型」。Java でいえば Builder で一部だけ指定するイメージ）。
// - customization: WebShellCustomizationProvider に渡す設定（ここではユーザーメッセージのパーサー差し替えに使う）。
// 既定では 2 件のローカルキュー行と canMutateMidTurn=true（ターン途中の操作が可能）で描画し、
// onDelete / onInsert / onEdit をモック関数として返すので、テスト側で呼び出し引数を検証できる。
// JSX の {...handlers} {...overrides} はスプレッド属性で、後に書いた overrides が既定値を上書きする。
function setup(
  overrides: Partial<React.ComponentProps<typeof QueuedPromptDisplay>> = {},
  customization: WebShellCustomization = {},
) {
  const handlers = {
    onDelete: vi.fn(),
    onInsert: vi.fn(),
    onEdit: vi.fn(),
  };
  const prompts: QueuedPrompt[] = overrides.prompts
    ? [...overrides.prompts]
    : [
        { id: 1, text: '排队消息一' },
        { id: 2, text: '排队消息二' },
      ];
  const container = render(
    <WebShellCustomizationProvider value={customization}>
      <QueuedPromptDisplay
        prompts={prompts}
        t={t}
        canMutateMidTurn
        {...handlers}
        {...overrides}
      />
    </WebShellCustomizationProvider>,
  );
  return { container, handlers };
}

describe('QueuedPromptDisplay', () => {
  // キューが空なら何も描画しない（入力欄の上に空の枠を出さない）。
  it('renders nothing when the queue is empty', () => {
    const { container } = setup({ prompts: [] });
    expect(container.textContent).toBe('');
  });

  // キューの各行のテキストが表示される。
  it('lists each queued prompt', () => {
    const { container } = setup();
    expect(container.textContent).toContain('排队消息一');
    expect(container.textContent).toContain('排队消息二');
  });

  // 画像付きプロンプトでは、テキストの「後ろ」に data URI のサムネイル画像と代替テキストが出ることを確認する。
  // 【補足】compareDocumentPosition の戻り値はビットフラグ。DOCUMENT_POSITION_FOLLOWING が立っていれば
  // img がテキスト要素より文書順で後ろにある。
  it('renders image thumbnails after the text', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '带图消息',
          images: [{ data: 'aW1n', media_type: 'image/png' }],
        },
      ],
    });
    expect(container.textContent).toContain('带图消息');
    const img = container.querySelector<HTMLImageElement>(
      'img[class*="queuedPromptImage"]',
    );
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,aW1n');
    expect(img?.getAttribute('alt')).toBe('用户上传的图片 1');
    // The thumbnail sits in the row after the text span.
    // サムネイルは同じ行の中で、テキストの span の後ろに置かれる。
    const row = container.querySelector('[class*="queuedPromptText"]');
    expect(row).not.toBeNull();
    const position = row?.compareDocumentPosition(img as Node) ?? 0;
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // 添付ファイルもテキストの後ろにボタンとして並び、クリックで onAttachmentPreview に
  // ファイル名・MIME タイプ・添付 ID が渡されることを確認する（media_type → mimeType への詰め替えも検証）。
  it('renders attached files after the text and opens their preview', () => {
    const onAttachmentPreview = vi.fn();
    const file = {
      name: 'notes.txt',
      media_type: 'text/plain',
      attachmentId: 'attachment-1',
    };
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '带附件消息',
          files: [file],
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
        },
      ],
      onAttachmentPreview,
    });

    const text = container.querySelector('[class*="queuedPromptText"]');
    const fileButton = container.querySelector<HTMLButtonElement>(
      '[class*="queuedPromptFile"]',
    );
    expect(text?.nextElementSibling).toContain(fileButton);
    expect(fileButton?.textContent).toContain('notes.txt');
    act(() => fileButton?.click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      mimeType: 'text/plain',
      attachmentId: 'attachment-1',
    });
  });

  // media_type が画像でない data URI（ここでは text/html = '<script>' の base64）は img として描画しない。
  // 任意の data URI を src に入れるとスクリプト注入などの危険があるため（isSafeImageSrc で判定）。
  it('does not render unsafe image data URIs', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '不安全图片',
          images: [{ data: 'PHNjcmlwdD4=', media_type: 'text/html' }],
        },
      ],
    });

    expect(
      container.querySelector('img[class*="queuedPromptImage"]'),
    ).toBeNull();
    expect(container.querySelector('[class*="queuedPromptImages"]')).toBeNull();
  });

  // サムネイルはクリックでも、キーボード（Enter / スペース）でもプレビューを開ける。
  // role=button と tabIndex=0 で、キーボード操作とスクリーンリーダーからもボタンとして扱えることを確認する。
  // クリック 1 回 + Enter + スペースで合計 3 回呼ばれる。
  it('calls onImagePreview when a thumbnail is clicked', () => {
    const onImagePreview = vi.fn();
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '带图消息',
          images: [{ data: 'aW1n', media_type: 'image/png' }],
        },
      ],
      onImagePreview,
    });
    const img = container.querySelector<HTMLImageElement>(
      'img[class*="queuedPromptImage"]',
    );
    expect(img).not.toBeNull();
    expect(img?.classList.toString()).toContain('queuedPromptImageInteractive');
    act(() => img?.click());
    expect(onImagePreview).toHaveBeenCalledWith(
      'data:image/png;base64,aW1n',
      '用户上传的图片 1',
    );
    expect(img?.getAttribute('role')).toBe('button');
    expect(img?.tabIndex).toBe(0);
    act(() => {
      img?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      img?.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
      );
    });
    expect(onImagePreview).toHaveBeenCalledTimes(3);
  });

  // サーバー側のキューに入った行（serverState: 'queued'）は「服务器排队中（サーバーで待機中）」と表示し、
  // スピナーは出さない。ボタンは削除と編集の 2 つだけで、挿入（插入）ボタンは出さない。
  it('shows server queue status without an insert action', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '等待处理', serverState: 'queued' }],
    });

    expect(container.textContent).toContain('服务器排队中...');
    expect(container.querySelector('[role="status"]')).toBeTruthy();
    expect(
      container.querySelector('[class*="queuedPromptSpinner"]'),
    ).toBeNull();
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => !button.disabled)).toBe(true);
    expect(container.textContent).not.toContain('插入');
  });

  // ローカルに保持しているだけの行には、ターン途中へ明示的に挿入する「插入（挿入）」ボタンを出す。
  it('shows an explicit insert action for a locally held message', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '等待主动插入' }],
    });
    expect(container.textContent).toContain('插入');
  });

  // デーモンがターン途中の操作に対応していない（canMutateMidTurn=false）なら挿入ボタンを出さない。
  it('hides insert when mid-turn mutation is unavailable', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '等待主动插入' }],
      canMutateMidTurn: false,
    });
    expect(
      container.querySelector(`[aria-label="${t('queue.insert')}"]`),
    ).toBeNull();
  });

  // 実行中のターンが無い（canInsertMidTurn=false）なら挿入先が無いので挿入ボタンを出さない。
  it('hides insert when there is no running turn', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '等待主动插入' }],
      canInsertMidTurn: false,
    });
    expect(
      container.querySelector(`[aria-label="${t('queue.insert')}"]`),
    ).toBeNull();
  });

  // 参照タグ（inputAnnotations）付きのプロンプトは挿入不可【推測: ターン途中挿入の経路が注釈を運べないため】。
  it('hides insert for prompts with input annotations', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: 'inspect this file',
          inputAnnotations: [
            {
              type: 'reference',
              start: 8,
              end: 17,
              text: 'this file',
              reference: {
                id: 'file-1',
                kind: 'data-table',
                label: 'File',
                value: '/tmp/a.ts',
                serialized: 'this file',
              },
            },
          ],
        },
      ],
    });
    expect(
      container.querySelector(`[aria-label="${t('queue.insert')}"]`),
    ).toBeNull();
  });

  // 添付ファイル付きのプロンプトも挿入ボタンを出さない。
  it('hides insert for prompts with file attachments', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: 'inspect this file',
          files: [
            {
              name: 'a.ts',
              media_type: 'text/typescript',
              text: 'export {};',
            },
          ],
        },
      ],
    });
    expect(
      container.querySelector(`[aria-label="${t('queue.insert')}"]`),
    ).toBeNull();
  });

  // サーバーから要約しか受け取っていない行（payloadCompleteness: 'summary-only'）は、元の内容を復元できないため
  // 編集は無効（理由をツールチップ title で表示）、削除は可能。キュー下部の案内文（queue.footer）も出さない。
  it('allows deleting but not editing a summary-only server row', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '[image]',
          serverPromptId: 'server-1',
          serverState: 'queued',
          payloadCompleteness: 'summary-only',
        },
      ],
    });

    const deleteButton = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.delete')}"]`,
    );
    const editButton = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.edit')}"]`,
    );
    expect(deleteButton?.disabled).toBe(false);
    expect(editButton?.disabled).toBe(true);
    expect(editButton?.title).toBe(t('queue.summaryEditDisabled'));
    expect(container.textContent).not.toContain(t('queue.footer'));
  });

  // ターン途中挿入の行（midTurnState: 'queued'）は、実際に会話へ注入されるまで「排队中（待機中）」と表示する。
  // DOM 構造として「テキスト → 状態（role=status）→ ボタン 2 つ」の順に並び、ボタンは押せる状態であること。
  it('keeps a mid-turn prompt queued until injection', () => {
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text: '补充信息',
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
        },
      ],
    });

    expect(container.textContent).toContain('排队中...');
    expect(container.querySelectorAll('button')).toHaveLength(2);
    const status = container.querySelector('[role="status"]');
    expect(status?.previousElementSibling?.textContent).toBe('补充信息');
    expect(status?.nextElementSibling?.querySelectorAll('button')).toHaveLength(
      2,
    );
    expect(
      [...container.querySelectorAll('button')].every(
        (button) => !button.disabled,
      ),
    ).toBe(true);
  });

  // デーモンが「今すぐ送信」に対応（canSendMidTurnNow）していれば、ターン途中挿入待ちの行にだけ
  // send-now ボタンを出す（ローカル保持の行 id=1 には出ない）。クリックで onSendNow に行 id が渡る。
  it('offers send-now on a queued mid-turn row when the daemon supports it', () => {
    const onSendNow = vi.fn();
    const { container } = setup({
      canSendMidTurnNow: true,
      onSendNow,
      prompts: [
        { id: 1, text: '本地排队' },
        {
          id: 2,
          text: '补充信息',
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
        },
      ],
    });

    const sendNow = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].filter((button) => button.textContent === t('queue.sendNow'));
    expect(sendNow).toHaveLength(1);
    expect(sendNow[0]?.title).toBe(t('queue.sendNowTip'));
    act(() => sendNow[0]?.click());
    expect(onSendNow).toHaveBeenCalledWith(2);
  });

  // send-now ボタンを出さない 4 パターン: (1) 機能非対応 (2) まだ送信中（submitting）でデーモンが行を
  // 受け取っていない (3) 古いデーモンでメッセージ ID が無い (4) onSendNow ハンドラーが無い。
  it('hides send-now without the capability or before the daemon owns the row', () => {
    const queued: QueuedPrompt = {
      id: 1,
      text: '补充信息',
      midTurnState: 'queued',
      midTurnMessageId: 'mid-1',
    };
    const labels = (container: HTMLElement) =>
      [...container.querySelectorAll('button')].map(
        (button) => button.textContent,
      );

    expect(
      labels(setup({ onSendNow: vi.fn(), prompts: [queued] }).container),
    ).not.toContain(t('queue.sendNow'));
    expect(
      labels(
        setup({
          canSendMidTurnNow: true,
          onSendNow: vi.fn(),
          prompts: [{ ...queued, midTurnState: 'submitting' }],
        }).container,
      ),
    ).not.toContain(t('queue.sendNow'));
    // An older daemon that answered without a message id.
    // メッセージ ID を返さない古いデーモンの場合。
    expect(
      labels(
        setup({
          canSendMidTurnNow: true,
          onSendNow: vi.fn(),
          prompts: [{ ...queued, midTurnMessageId: undefined }],
        }).container,
      ),
    ).not.toContain(t('queue.sendNow'));
    expect(
      labels(setup({ canSendMidTurnNow: true, prompts: [queued] }).container),
    ).not.toContain(t('queue.sendNow'));
  });

  // 古いデーモンがメッセージ ID を返さなかった行は、削除・編集の対象を特定できないので両ボタンとも無効にする。
  it('keeps actions disabled when an older daemon returns no message id', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '补充信息', midTurnState: 'queued' }],
    });

    const buttons = [...container.querySelectorAll('button')];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });

  // ターン途中操作の機能が無い場合、ターン途中挿入行には操作ボタンを 1 つも出さない。
  it('hides mid-turn mutation actions without the capability', () => {
    const { container } = setup({
      canMutateMidTurn: false,
      prompts: [
        {
          id: 1,
          text: '补充信息',
          midTurnState: 'queued',
          midTurnMessageId: 'mid-1',
        },
      ],
    });

    expect(container.querySelectorAll('button')).toHaveLength(0);
  });

  // まだ送信中（serverState: 'submitting'）の行には「提交中（送信中）」とスピナーを表示する。
  it('keeps the spinner while a prompt is still submitting', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '正在发送', serverState: 'submitting' }],
    });

    expect(container.textContent).toContain('提交中...');
    expect(
      container.querySelector('[class*="queuedPromptSpinner"]'),
    ).toBeTruthy();
  });

  // 通常の送信中の行（id=1）は削除できるが、ターン途中挿入の送信中（id=2）と実行中（id=3）の行は削除不可。
  // 編集も無効。削除ボタンで onDelete に行 id が渡ることも確認する。
  it('allows deleting an ordinary submission while keeping other busy actions locked', () => {
    const { container, handlers } = setup({
      prompts: [
        { id: 1, text: 'pending admission', serverState: 'submitting' },
        { id: 2, text: 'mid-turn admission', midTurnState: 'submitting' },
        { id: 3, text: 'already running', serverState: 'running' },
      ],
    });
    const deletes = container.querySelectorAll<HTMLButtonElement>(
      `[aria-label="${t('queue.delete')}"]`,
    );
    expect([...deletes].map((button) => button.disabled)).toEqual([
      false,
      true,
      true,
    ]);
    expect(
      container.querySelector<HTMLButtonElement>(
        `[aria-label="${t('queue.edit')}"]`,
      )?.disabled,
    ).toBe(true);
    act(() => deletes[0]!.click());
    expect(handlers.onDelete).toHaveBeenCalledWith(1);
  });

  // inputAnnotations の参照（reference）は、シリアライズされた生の <context> 文字列ではなく
  // ラベルと値のタグとして表示されることを確認する。
  it('renders queued reference annotations as tags', () => {
    const serialized = '<context id="orders">orders</context>';
    const text = `inspect ${serialized} now`;
    const start = text.indexOf(serialized);
    const { container } = setup({
      prompts: [
        {
          id: 1,
          text,
          inputAnnotations: [
            {
              type: 'reference',
              start,
              end: start + serialized.length,
              text: serialized,
              reference: {
                id: 'orders',
                kind: 'data-table',
                label: 'Table',
                value: 'orders',
                serialized,
              },
            },
          ],
        },
      ],
    });

    expect(container.textContent).toContain('inspect');
    expect(container.textContent).toContain('Table');
    expect(container.textContent).toContain('orders');
    expect(container.textContent).not.toContain(serialized);
  });

  // 注釈を持たない旧形式のプロンプトは、カスタムパーサー（parseUserMessageContent）に「全文」を渡して
  // タグを復元してから表示する（プレビュー用に切り詰めた後の文字列を渡すとタグが壊れるため）。
  it('parses the complete legacy queued prompt before rendering its tag', () => {
    const serialized = `<context>${'x'.repeat(300)}</context>`;
    const text = `${serialized} explain the table`;
    const parser = vi.fn(() => [
      {
        type: 'tag' as const,
        tag: { id: 'orders', value: 'orders', serialized },
      },
      { type: 'text' as const, text: ' explain the table' },
    ]);
    const { container } = setup(
      { prompts: [{ id: 1, text }] },
      { parseUserMessageContent: parser },
    );

    expect(parser).toHaveBeenCalledWith(text);
    expect(container.textContent).toContain('orders');
    expect(container.textContent).not.toContain(serialized);
  });

  // パーサーの出力を連結しても元のテキストを再現できない場合は、パーサー結果を信用せず生テキストを表示する。
  it('falls back to raw queued text when parser output cannot recreate it', () => {
    const text = '<context id="orders">orders</context>';
    const { container } = setup(
      { prompts: [{ id: 1, text }] },
      {
        parseUserMessageContent: () => [
          { type: 'text', text: 'different content' },
        ],
      },
    );

    expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain('different content');
  });

  // タグのフィールドが不正（serialized が数値）な場合も生テキストにフォールバックする。
  // 【補足】as unknown as UserMessageContentParser は、型的に不正な値をあえて渡すための二段キャスト。
  it('falls back to raw queued text when a tag field is malformed', () => {
    const text = '<context id="orders">orders</context>';
    const malformedParser = (() => [
      {
        type: 'tag',
        tag: { id: 'orders', serialized: 1 },
      },
    ]) as unknown as UserMessageContentParser;
    const { container } = setup(
      { prompts: [{ id: 1, text }] },
      { parseUserMessageContent: malformedParser },
    );

    expect(container.textContent).toContain(text);
  });

  // タグは途中で切れない不可分（atomic）な要素なので、表示テキストが上限（240 文字）を超えるタグは
  // 丸ごと省いて「...」だけを表示する。
  it('omits an atomic tag that exceeds the visible preview budget', () => {
    const visibleTag = 'x'.repeat(241);
    const serialized = `<context>${visibleTag}</context>`;
    const { container } = setup(
      { prompts: [{ id: 1, text: serialized }] },
      {
        parseUserMessageContent: () => [
          {
            type: 'tag',
            tag: { id: 'orders', value: visibleTag, serialized },
          },
        ],
      },
    );

    expect(container.textContent).toContain('...');
    expect(container.textContent).not.toContain(visibleTag);
    expect(container.textContent).not.toContain(serialized);
  });

  // テキストのみの行は先頭 240 文字 + 「...」に切り詰める。
  it('truncates a text-only queued prompt at the visible preview budget', () => {
    const text = 'x'.repeat(300);
    const { container } = setup({ prompts: [{ id: 1, text }] });

    expect(
      container.querySelector('[class*="queuedPromptText"]')?.textContent,
    ).toBe(`${text.slice(0, 240)}...`);
  });

  // ちょうど 240 文字のタグで上限を使い切ったら、その後ろのテキストは出さず「...」で終える。
  it('truncates trailing text after an atomic tag consumes the visible preview budget', () => {
    const visibleTag = 'x'.repeat(240);
    const serialized = `<context>${visibleTag}</context>`;
    const trailingText = ' explain the table';
    const { container } = setup(
      { prompts: [{ id: 1, text: `${serialized}${trailingText}` }] },
      {
        parseUserMessageContent: () => [
          {
            type: 'tag',
            tag: { id: 'orders', value: visibleTag, serialized },
          },
          { type: 'text', text: trailingText },
        ],
      },
    );

    expect(
      container.querySelector('[class*="queuedPromptText"]')?.textContent,
    ).toBe(`${visibleTag}...`);
  });

  // パーサーが例外を投げても画面を壊さず生テキストを表示し、console.warn で記録することを確認する。
  it('falls back to raw queued text when parsing throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container } = setup(
      { prompts: [{ id: 1, text: 'raw <broken /> content' }] },
      {
        parseUserMessageContent: () => {
          throw new Error('bad host payload');
        },
      },
    );

    expect(container.textContent).toContain('raw <broken /> content');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  // 行ごとの削除ボタンで、その行の id（42）が onDelete に渡る。
  it('passes the prompt id to per-row delete', () => {
    const { container, handlers } = setup({
      prompts: [{ id: 42, text: 'only one' }],
    });
    const del = [...container.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === t('queue.delete'),
    );
    act(() => del!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(handlers.onDelete).toHaveBeenCalledWith(42);
  });

  // スラッシュコマンド（'/help me' など）はターン途中に挿入できないので、挿入ボタンは無効にし理由を title で示す。
  it('disables the insert action for a command prompt', () => {
    const { container } = setup({
      prompts: [{ id: 1, text: '/help me' }],
    });
    expect(container.querySelectorAll('button')).toHaveLength(3);
    const insert = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t('queue.insert')}"]`,
    );
    expect(insert?.disabled).toBe(true);
    expect(insert?.title).toBe(t('queue.insertCommandDisabled'));
  });
});

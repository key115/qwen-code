// @vitest-environment jsdom
// 【補足】このファイルの役割: ConversationSearch.tsx（会話内メッセージの全文検索ダイアログ。App.tsx から使われる）のテスト。
// 主な検証観点:
// 1. 検索ボタンの表示条件（メッセージ数が threshold を超えたときだけ。未ロードの履歴はデーモンに問い合わせて件数を確定）
// 2. 検索の実行（250ms のデバウンス、古い検索結果の破棄、失敗時のエラー表示と再試行、切断中は読み込み済み分だけ検索）
// 3. 結果の選択とスクロール（読み込み済みは scrollToMessage、未ロードの履歴は scrollToSearchHit）と失敗・キャンセル時の扱い
// 4. キーボード操作（矢印・Enter・Escape・IME 変換確定の Enter・修飾キー付き）と ARIA（combobox / listbox）の対応
// 5. ライブのメッセージと保存済み履歴の検索結果の重複排除、メモ化されたタイムラインを無駄に再描画しないこと
import { act, memo, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  createDaemonTurnNavigationStore,
  type ConversationSearchResult,
} from '../daemon/session/turn-navigation-store';
import { ConversationSearch } from './ConversationSearch';
import type { MessageListHandle } from './MessageList';

// 【補足】vi.hoisted() で作ったオブジェクトは vi.mock() のファクトリ（ファイル先頭へ巻き上げられて import より先に実行される）
// からも参照できる。各テストはこの mocks の中身を書き換えて、トランスクリプト・ナビゲーション状態・ビューポート状態・
// 履歴検索（scan）の結果を制御する。t は翻訳キーをそのまま返すので、文言はキー名（例: chat.searchFailed）で検証できる。
// - transcript: 画面に読み込み済みのメッセージ（ライブブロック）
// - navigation.mode: 履歴ナビゲーションの状態（idle / ready / legacy）。ready のとき履歴検索 API が使える
// - viewport: revision（履歴の版。変わると検索結果を無効化）と connected（デーモンと接続中か）
const mocks = vi.hoisted(() => ({
  transcript: { blocks: [] as DaemonTranscriptBlock[] },
  navigation: { mode: 'idle', sessionId: 'session' },
  viewport: { revision: 0, connected: true },
  scan: vi.fn(),
  subscribe: () => () => {},
  t: (key: string) => key,
}));
// 【補足】トランスクリプト取得フック、履歴ナビゲーションストア、i18n をそれぞれモックに差し替える。
vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => mocks.transcript,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => historyStore,
}));
vi.mock('../i18n', () => ({ useI18n: () => ({ t: mocks.t }) }));
// 【補足】履歴ナビゲーションストアの偽物。scanConversation（保存済み履歴の検索）だけをモック関数 scan で差し替えている。
// historyStore は vi.mock のファクトリ内から参照されるが、ファクトリはフックが呼ばれたとき（テスト実行時）に評価されるので問題ない。
const historyStore = {
  subscribe: mocks.subscribe,
  getSnapshot: () => mocks.navigation,
  getViewportSnapshot: () => mocks.viewport,
  scanConversation: mocks.scan,
};
let root: Root | undefined;
let container: HTMLDivElement;
// 【補足】MessageList（メッセージ一覧）が公開する命令的ハンドル（ref 経由で呼ぶメソッド）の偽物。
// scrollToMessage: 読み込み済みメッセージへスクロール。scrollToSearchHit: 未ロードの履歴を読み込んでからスクロール（非同期）。
// `as unknown as ...` は、ref の形だけを満たす簡易オブジェクトを props の型として扱わせるための二段キャスト。
const scrollToMessage = vi.fn(() => true);
const scrollToSearchHit = vi.fn<
  NonNullable<MessageListHandle['scrollToSearchHit']>
>(async () => true);
const props = {
  messageListRef: { current: { scrollToMessage, scrollToSearchHit } },
} as unknown as ComponentProps<typeof ConversationSearch>;

// 【補足】ユーザー / アシスタントが交互に並ぶ count 件のテスト用メッセージを作る（id は message-0, message-1, ...）。
function blocks(count: number): DaemonTranscriptBlock[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `message-${index}`,
    kind: index % 2 ? 'assistant' : 'user',
    text: `Message ${index}`,
    streaming: false,
    createdAt: index,
    updatedAt: index,
    clientReceivedAt: index,
  }));
}
// 【補足】履歴検索の結果（ConversationSearchResult）を作るファクトリ。既定はヒット 0 件・メッセージ数 11・完了（complete: true）。
// complete: false は「履歴の全ページを走査し終えていない（途中で失敗・打ち切り）」ことを表す。
function result(
  overrides: Partial<ConversationSearchResult> = {},
): ConversationSearchResult {
  return {
    hits: [],
    messageCount: 11,
    matchCount: 0,
    complete: true,
    truncated: false,
    ...overrides,
  };
}
// 【補足】外部から解決できる Promise を作るヘルパー（応答タイミングをテスト側で制御するため）。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
// 【補足】ConversationSearch を（再）描画するヘルパー。extra で props を追加・上書きする。
async function render(
  extra: Partial<ComponentProps<typeof ConversationSearch>> = {},
) {
  await act(async () =>
    root!.render(<ConversationSearch {...props} {...extra} />),
  );
}
// 【補足】trigger(): 検索ボタン（無ければ null）。open(): ボタンを押してダイアログを開く。
function trigger() {
  return container.querySelector<HTMLButtonElement>(
    'button[aria-label="chat.searchConversation"]',
  );
}
async function open() {
  await act(async () => trigger()!.click());
}
// 【補足】検索欄に文字を入力したことにするヘルパー。React は input の value セッターを独自に監視しているため、
// input.value = ... と直接代入すると変更を検知できない。そこで HTMLInputElement.prototype の本来のセッターを呼んでから
// input イベントを発火させる（React 製フォームのテストでよく使う手法）。
async function type(query: string) {
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
// 【補足】検索のデバウンス時間（250ms）だけ偽タイマーを進め、履歴検索を実行させるヘルパー。
async function debounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
}
// 【補足】各テストの前に偽タイマーを有効にし、モックの状態を初期値（読み込み済み 11 件・idle・接続中）に戻す。
beforeEach(() => {
  vi.useFakeTimers();
  mocks.transcript = { blocks: blocks(11) };
  mocks.navigation = { mode: 'idle', sessionId: 'session' };
  mocks.viewport = { revision: 0, connected: true };
  mocks.scan.mockReset().mockResolvedValue(result());
  scrollToMessage.mockClear();
  scrollToSearchHit.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  vi.useRealTimers();
});

// 【補足】既定のしきい値は 10 件。ツール呼び出しや思考（thought）ブロックはメッセージとして数えないので、
// 会話 10 件 + ツール + 思考ではボタンを出さず、会話 11 件で初めて出すことを確認する。
it('shows only above the default threshold, ignoring tool and thought blocks', async () => {
  mocks.transcript = {
    blocks: [
      ...blocks(10),
      {
        id: 'tool',
        kind: 'tool',
        toolCallId: 'tool',
        title: 'Tool',
        status: 'completed',
        preview: { kind: 'generic' },
        createdAt: 20,
        updatedAt: 20,
        clientReceivedAt: 20,
      },
      {
        id: 'thought',
        kind: 'thought',
        text: 'Thinking',
        streaming: false,
        createdAt: 21,
        updatedAt: 21,
        clientReceivedAt: 21,
      },
    ],
  };
  await render();
  expect(trigger()).toBeNull();
  mocks.transcript = { blocks: blocks(11) };
  await render();
  expect(trigger()).not.toBeNull();
});
// 【補足】threshold は「この件数を超えたら表示」。2 件で threshold=2 なら非表示、1 なら表示。
// threshold=0 でも、メッセージが 0 件なら非表示、1 件あれば表示することを確認する。
it('honors a custom threshold and zero', async () => {
  mocks.transcript = { blocks: blocks(2) };
  await render({ threshold: 2 });
  expect(trigger()).toBeNull();
  await render({ threshold: 1 });
  expect(trigger()).not.toBeNull();
  mocks.transcript = { blocks: [] };
  await render({ threshold: 0 });
  expect(trigger()).toBeNull();
  mocks.transcript = { blocks: blocks(1) };
  await render({ threshold: 0 });
  expect(trigger()).not.toBeNull();
});
// 【補足】読み込み済みは 2 件だけでも、履歴が使える（ready）なら履歴を問い合わせて件数を確認する。
// ただし全件は数えず、しきい値を超えるのに必要な 11 件で打ち切る（stopAfterMessages: 11）ことを確認する（無駄な通信を避けるため）。
it('probes unloaded history only far enough to establish the threshold', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.transcript = { blocks: blocks(2) };
  await render();
  expect(mocks.scan).toHaveBeenCalledWith(
    '',
    expect.objectContaining({ stopAfterMessages: 11 }),
  );
  expect(trigger()).not.toBeNull();
});
// 【補足】件数確認（プローブ）のやり直し条件を確認する:
// 1. ストリーミング中のテキストが伸びるだけでは再プローブしない（毎チャンク問い合わせるのは無駄）
// 2. ストリーミングが終わりメッセージの識別情報（sourceRecordIds）が確定したら、件数が同じでも再プローブする
//    （ライブのメッセージと保存済み履歴が同一だと分かり、重複を除いた件数が 10 に減ってボタンが消える）
// expect.soft は失敗してもテストを中断せず、後続のアサーションも実行する。
it('reprobes the threshold when live message identities settle without changing the count', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.transcript = {
    blocks: blocks(10).map((block) =>
      block.kind === 'assistant' ? { ...block, streaming: true } : block,
    ),
  };
  mocks.scan
    .mockResolvedValueOnce(result({ messageCount: 11 }))
    .mockResolvedValue(result({ messageCount: 10 }));
  await render();
  expect(mocks.scan).toHaveBeenCalledTimes(1);
  expect(trigger()).not.toBeNull();

  mocks.transcript = {
    blocks: mocks.transcript.blocks.map((block) =>
      block.kind === 'assistant'
        ? { ...block, text: `${block.text} streaming delta` }
        : block,
    ),
  };
  await render();
  expect(mocks.scan).toHaveBeenCalledTimes(1);

  mocks.transcript = {
    blocks: mocks.transcript.blocks.map((block) =>
      block.kind === 'assistant'
        ? {
            ...block,
            streaming: false,
            sourceRecordIds: [`record-${block.id}`],
          }
        : block,
    ),
  };
  await render();
  expect.soft(mocks.scan).toHaveBeenCalledTimes(2);
  expect(trigger()).toBeNull();
});
// 【補足】中国語や正規表現の特殊文字を含む文字列も、正規表現ではなく文字どおりに一致させること、
// 一致部分が <mark> で強調されること、結果をクリックすると該当メッセージへスクロールしてダイアログが閉じることを確認する。
it.each(['搜索', '[a.b]'])(
  'matches literal Chinese/code text and navigates to its message: %s',
  async (query) => {
    mocks.transcript = {
      blocks: [
        {
          ...blocks(1)[0],
          kind: 'user',
          text: '请搜索代码 [a.b]',
          streaming: false,
        },
      ],
    };
    await render({ threshold: 0 });
    await open();
    await type(query);
    expect(document.querySelector('mark')?.textContent).toBe(query);
    const match = document.querySelector<HTMLButtonElement>('ol button')!;
    await act(async () => match.click());
    expect(scrollToMessage).toHaveBeenCalledWith('message-0');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  },
);
// 【補足】入力直後は履歴検索せず 250ms 後に実行すること、クエリが変わると前の検索は isCurrent() が false になり、
// 後から返ってきた古い結果（old result）を表示しないことを確認する。
// isCurrent はコンポーネントが scanConversation に渡すコールバックで、検索がまだ最新かどうかを問い合わせるのに使われる。
it('debounces queries and ignores an earlier search after the query changes', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  const old = deferred<ConversationSearchResult>();
  mocks.scan.mockReturnValueOnce(old.promise).mockResolvedValue(result());
  await render();
  await open();
  await type('old');
  expect(mocks.scan).not.toHaveBeenCalled();
  await debounce();
  const oldOptions = mocks.scan.mock.calls[0][1];
  await type('new');
  expect(oldOptions.isCurrent()).toBe(false);
  await debounce();
  await act(async () =>
    old.resolve(
      result({
        hits: [
          {
            sessionId: 'session',
            snapshot: 's',
            revision: 1,
            recordId: 'old',
            turnId: 't',
            turnOrdinal: 0,
            role: 'user',
            snippet: 'old result',
            matchStart: 0,
            matchEnd: 3,
          },
        ],
      }),
    ),
  );
  expect(document.querySelector('ol')?.textContent).not.toContain('old result');
  expect(mocks.scan).toHaveBeenLastCalledWith('new', expect.any(Object));
});
// 【補足】履歴検索が失敗したら「一致なし」ではなくエラー（role="alert"）を表示し、再試行ボタンで検索し直せることを確認する。
// 失敗を「見つからなかった」と誤表示しないための検証。
it('reports history failure instead of no matches and can retry', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(result());
  await render();
  await open();
  await type('missing');
  await debounce();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'chat.searchFailed',
  );
  expect(document.querySelector('[role="status"]')?.textContent).not.toContain(
    'chat.searchNoResults',
  );
  const retry = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'common.retry',
  )!;
  await act(async () => retry.click());
  await debounce();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(mocks.scan).toHaveBeenCalledTimes(2);
});
// 【補足】Escape で検索中の処理を無効化してダイアログを閉じても、入力欄（composer）の未送信の下書きは変わらず、
// フォームの submit も発生しないことを確認する。
it('Escape cancels pending search without submitting or changing a composer draft', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  const pending = deferred<ConversationSearchResult>();
  mocks.scan.mockReturnValue(pending.promise);
  const draft = document.createElement('textarea');
  draft.value = 'Unsent draft';
  document.body.append(draft);
  const submit = vi.fn();
  document.addEventListener('submit', submit);
  await render();
  await open();
  await type('missing');
  await debounce();
  const options = mocks.scan.mock.calls[0][1];
  await act(async () =>
    document
      .querySelector('input')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(options.isCurrent()).toBe(false);
  expect(draft.value).toBe('Unsent draft');
  expect(submit).not.toHaveBeenCalled();
  document.removeEventListener('submit', submit);
  draft.remove();
});
// 【補足】コンポーネントがアンマウントされたら、実行中の検索が isCurrent() = false（無効）になることを確認する。
it('invalidates an in-flight search when the session component unmounts', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan.mockReturnValue(new Promise(() => {}));
  await render();
  await open();
  await type('pending');
  await debounce();
  const options = mocks.scan.mock.calls[0][1];
  await act(async () => root!.unmount());
  root = undefined;
  expect(options.isCurrent()).toBe(false);
});

// 【補足】未ロードの履歴の結果を選ぶと scrollToSearchHit で移動を試みること、位置の特定に失敗（false）したら
// ダイアログを開いたままエラーを表示し、もう一度選んで成功したら閉じることを確認する。
it('navigates to an unloaded historical result and keeps the dialog open on location failure', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  const hit = {
    sessionId: 'session',
    snapshot: 's',
    revision: 0,
    recordId: 'history',
    turnId: 't',
    turnOrdinal: 0,
    role: 'assistant' as const,
    snippet: 'older text',
    matchStart: 0,
    matchEnd: 5,
  };
  mocks.scan.mockResolvedValue(result({ hits: [hit], matchCount: 1 }));
  scrollToSearchHit.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await render();
  await open();
  await type('older');
  await debounce();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('ol button')!.click(),
  );
  expect(scrollToSearchHit).toHaveBeenCalledWith(hit, expect.any(Function));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    'chat.searchLocateFailed',
  );
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('ol button')!.click(),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
// 【補足】履歴の revision（版）が変わると検索結果を無効化して件数を再確認し、件数が減ればボタンを隠すことを確認する。
it('invalidates search and reprobes visibility when the history revision changes', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.transcript = { blocks: blocks(2) };
  await render();
  expect(trigger()).not.toBeNull();
  mocks.scan.mockResolvedValue(result({ messageCount: 2 }));
  mocks.viewport = { revision: 1, connected: true };
  await render();
  expect(trigger()).toBeNull();
  expect(mocks.scan).toHaveBeenCalledTimes(2);
});
// 【補足】ダイアログを開いている間は registerInteractionBlocker で入力欄のショートカットをブロックし、
// 閉じたら戻り値の解除関数（release）を呼ぶことを確認する。
it('blocks composer shortcuts while open and releases the blocker when closed', async () => {
  const release = vi.fn();
  const register = vi.fn(() => release);
  await render({ registerInteractionBlocker: register });
  expect(register).not.toHaveBeenCalled();
  await open();
  expect(register).toHaveBeenCalledTimes(1);
  await act(async () =>
    document
      .querySelector('input')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
  );
  expect(release).toHaveBeenCalledTimes(1);
});

// 【補足】履歴検索は onProgress で途中経過を通知する。後のページで失敗しても、それまでに見つかった結果は残しつつ
// エラーも表示する（「一致なし」とは表示しない）ことを確認する。
it('retains progressive matches when a later history page fails', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan.mockImplementation(async (_query, options) => {
    options.onProgress(
      result({
        complete: false,
        hits: [
          {
            sessionId: 'session',
            snapshot: 's',
            revision: 0,
            recordId: 'history',
            turnId: 't',
            turnOrdinal: 0,
            role: 'assistant',
            snippet: 'older match',
            matchStart: 0,
            matchEnd: 5,
          },
        ],
        matchCount: 1,
      }),
    );
    throw new Error('later page unavailable');
  });
  await render();
  await open();
  await type('older');
  await debounce();
  expect(document.querySelector('ol')?.textContent).toContain('older match');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'chat.searchFailed',
  );
  expect(document.querySelector('[role="status"]')?.textContent).not.toContain(
    'chat.searchNoResults',
  );
});

// 【補足】ダイアログを閉じるとき、本来戻すべきトリガーボタンが消えていたら、ホスト側の onRestoreFocus に
// フォーカス復元を任せることを確認する（フォーカスが行方不明になるのを防ぐ）。
it('restores focus through the host when the timeline trigger disappears', async () => {
  const fallback = document.createElement('button');
  document.body.append(fallback);
  const onRestoreFocus = vi.fn(() => fallback.focus());
  try {
    await render({ onRestoreFocus, children: (entry) => <div>{entry}</div> });
    await open();
    await render({ onRestoreFocus, children: () => <div /> });
    expect(trigger()).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onRestoreFocus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(fallback);
  } finally {
    fallback.remove();
  }
});

// 【補足】Safari などの WebKit では、IME（日本語・中国語入力）の変換確定の Enter が isComposing=false・keyCode=229 で届く。
// これを結果選択の Enter と誤認しないことを確認する（日本語入力ユーザーにとって重要）。
it('does not select a result on a WebKit IME committing Enter', async () => {
  await render();
  await open();
  await type('Message 0');
  expect(document.querySelector('ol button')).not.toBeNull();
  await act(async () => {
    document
      .querySelector<HTMLInputElement>('input[type="search"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 229,
          isComposing: false,
          bubbles: true,
        }),
      );
  });
  expect(scrollToMessage).not.toHaveBeenCalled();
  expect(scrollToSearchHit).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});

// 【補足】一度ボタン表示が確定した後は、オフライン等で不完全な検索結果（件数 0）が返ってもボタンを消さないこと、
// 再接続したら件数を再確認することを確認する。
it('preserves the established threshold after an incomplete search and reprobes on reconnect', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.transcript = { blocks: blocks(2) };
  mocks.scan.mockResolvedValue(result({ messageCount: 11, complete: false }));
  await render();
  expect(trigger()).not.toBeNull();
  await open();
  mocks.scan.mockResolvedValue(result({ messageCount: 0, complete: false }));
  await type('offline query');
  await debounce();
  await act(async () =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  expect(trigger()).not.toBeNull();
  mocks.viewport = { ...mocks.viewport, connected: false };
  await render();
  mocks.scan.mockClear();
  mocks.scan.mockResolvedValue(result({ messageCount: 11, complete: false }));
  mocks.viewport = { ...mocks.viewport, connected: true };
  await render();
  expect(mocks.scan).toHaveBeenCalledWith(
    '',
    expect.objectContaining({ stopAfterMessages: 11 }),
  );
});

// 【補足】切断中にライブのメッセージが更新されても、件数の再確認（問い合わせ）をせず、確定済みのボタンを維持することを確認する。
it('keeps the established entry when a disconnected live update would trigger a probe', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.transcript = { blocks: blocks(2) };
  mocks.scan.mockResolvedValue(result({ messageCount: 11, complete: false }));
  await render();
  expect(trigger()).not.toBeNull();
  mocks.scan.mockClear();
  mocks.scan.mockResolvedValue(result({ messageCount: 0, complete: false }));
  mocks.viewport = { ...mocks.viewport, connected: false };
  mocks.transcript = { blocks: blocks(3) };
  await render();
  expect(trigger()).not.toBeNull();
  expect(mocks.scan).not.toHaveBeenCalled();
});

// 【補足】矢印キーで読み込み済みの結果（3 番目）を選んだ後に履歴の途中結果が届いて一覧が増えても、選択は同じメッセージのまま、
// Enter でそのメッセージ（message-2）へ移動することを確認する（結果の追加で選択位置がずれないこと）。
it('keeps the selected live identity and Enter target when historical results arrive', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  const pending = deferred<ConversationSearchResult>();
  mocks.scan.mockReturnValue(pending.promise);
  await render();
  await open();
  await type('Message');
  await debounce();
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  for (let index = 0; index < 2; index++) {
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
  }
  const selectedText = document.querySelector(
    '[aria-current="true"]',
  )?.textContent;
  expect(selectedText).toBe('chat.searchUserMessage 2');
  const progress = result({
    complete: false,
    hits: [
      {
        sessionId: 'session',
        snapshot: 's',
        revision: 0,
        recordId: 'old-message',
        turnId: 'old-turn',
        turnOrdinal: 0,
        role: 'user',
        snippet: 'Message from history',
        matchStart: 0,
        matchEnd: 7,
      },
    ],
    matchCount: 1,
  });
  await act(async () => mocks.scan.mock.calls[0][1].onProgress(progress));
  expect(document.querySelector('[aria-current="true"]')?.textContent).toBe(
    selectedText,
  );
  await act(async () =>
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  expect(scrollToMessage).toHaveBeenCalledWith('message-2');
  expect(scrollToSearchHit).not.toHaveBeenCalled();
});

// 【補足】エラーではなく成功したが不完全（complete: false）な走査結果の場合も、失敗表示と再試行ボタンを出し、
// クエリを編集し直さなくても再試行で同じクエリを検索できることを確認する。
it('retries a successful but incomplete history scan without editing the query', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan
    .mockResolvedValueOnce(result({ complete: false, messageCount: 0 }))
    .mockResolvedValueOnce(result());
  await render();
  await open();
  await type('missing');
  await debounce();
  const retry = Array.from(
    document.querySelectorAll<HTMLButtonElement>('button'),
  ).find((button) => button.textContent === 'common.retry');
  expect(retry).toBeDefined();
  expect(retry!.parentElement?.textContent).toContain('chat.searchFailed');
  await act(async () => retry!.click());
  await debounce();
  expect(mocks.scan).toHaveBeenCalledTimes(2);
  expect(mocks.scan).toHaveBeenLastCalledWith(
    'missing',
    expect.objectContaining({ onProgress: expect.any(Function) }),
  );
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

// 【補足】アクセシビリティ: 検索欄は role="combobox"、結果一覧は role="listbox" で aria-controls により結び付き、
// 選択中の項目を aria-activedescendant と aria-selected で示すこと、途中結果が届いても選択項目が 1 つだけ正しく保たれることを確認する。
it('connects combobox selection to the active listbox option across arrows and progress', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan.mockReturnValue(new Promise(() => {}));
  await render();
  await open();
  await type('Message');
  await debounce();
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  expect(input.getAttribute('role')).toBe('combobox');
  expect(input.getAttribute('aria-expanded')).toBe('true');
  const list = document.getElementById(input.getAttribute('aria-controls')!);
  expect(list?.getAttribute('role')).toBe('listbox');
  const options = Array.from(list!.querySelectorAll('[role="option"]'));
  expect(options).toHaveLength(11);
  expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id);
  for (let index = 0; index < 2; index++) {
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
  }
  expect(input.getAttribute('aria-activedescendant')).toBe(options[2]!.id);
  expect(options[2]!.getAttribute('aria-selected')).toBe('true');
  expect(options[0]!.getAttribute('aria-selected')).toBe('false');
  await act(async () =>
    mocks.scan.mock.calls[0][1].onProgress(
      result({
        complete: false,
        hits: [
          {
            sessionId: 'session',
            snapshot: 's',
            revision: 0,
            recordId: 'older',
            turnId: 'turn',
            turnOrdinal: 0,
            role: 'user',
            snippet: 'Message from history',
            matchStart: 0,
            matchEnd: 7,
          },
        ],
      }),
    ),
  );
  const active = document.getElementById(
    input.getAttribute('aria-activedescendant')!,
  );
  expect(active?.textContent).toBe('chat.searchUserMessage 2');
  expect(active?.getAttribute('aria-selected')).toBe('true');
  expect(list!.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);
});

// 【補足】修飾キー付きの矢印・Enter は検索ダイアログが横取りせず、入力欄本来の動作（テキスト選択など）に任せることを確認する。
it.each(['metaKey', 'ctrlKey', 'altKey', 'shiftKey'])(
  'leaves %s modified arrows and Enter to the input',
  async (modifier) => {
    await render();
    await open();
    await type('Message');
    const input = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const selected = input.getAttribute('aria-activedescendant');
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter']) {
      const event = new KeyboardEvent('keydown', {
        key,
        [modifier]: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => input.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      expect(input.getAttribute('aria-activedescendant')).toBe(selected);
      expect(scrollToMessage).not.toHaveBeenCalled();
      expect(scrollToSearchHit).not.toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    }
  },
);

// 【補足】切断中は履歴検索をせず「読み込み済みの範囲だけを検索している」と明示し（一致なしとは断言しない）、
// 再接続したら履歴検索を実行して通常の結果表示に戻ることを確認する。
it('discloses loaded-only search while disconnected and resumes on reconnect', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.viewport = { revision: 0, connected: false };
  await render();
  await open();
  await type('missing');
  await debounce();
  expect(mocks.scan).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'chat.searchLoadedOnly',
  );
  expect(document.querySelector('[role="status"]')?.textContent).not.toContain(
    'chat.searchNoResults',
  );
  mocks.viewport = { revision: 0, connected: true };
  await render();
  await debounce();
  expect(mocks.scan).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(
    'chat.searchLoadedOnly',
  );
  expect(document.querySelector('[role="status"]')?.textContent).toContain(
    'chat.searchNoResults',
  );
});

// 【補足】チャットが非アクティブ（active: false。別の画面に切り替えたなど）になったら、ダイアログを閉じ、
// 実行中の検索を無効化し、ショートカットのブロックを解除し、フォーカス復元はしないこと、
// 再び開いたときは検索欄が空になっていることを確認する。
it('closes and invalidates an in-flight search when chat becomes inactive', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan.mockReturnValue(new Promise(() => {}));
  const onRestoreFocus = vi.fn();
  const release = vi.fn();
  const registerInteractionBlocker = vi.fn(() => release);
  const extra = { onRestoreFocus, registerInteractionBlocker };
  await render(extra);
  await open();
  await type('pending');
  await debounce();
  const options = mocks.scan.mock.calls[0][1];
  await render({ ...extra, active: false });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(trigger()).toBeNull();
  expect(options.isCurrent()).toBe(false);
  expect(release).toHaveBeenCalledOnce();
  expect(onRestoreFocus).not.toHaveBeenCalled();
  await render(extra);
  await open();
  expect(
    document.querySelector<HTMLInputElement>('input[type="search"]')?.value,
  ).toBe('');
});

// 【補足】移動処理がキャンセルされた（'cancelled'）場合は、エラーを出さずダイアログを開いたまま操作可能な状態に戻すことを確認する。
it('keeps the dialog usable without a locate error when navigation is cancelled', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan.mockResolvedValue(
    result({
      hits: [
        {
          sessionId: 'session',
          snapshot: 's',
          revision: 0,
          recordId: 'history',
          turnId: 't',
          turnOrdinal: 0,
          role: 'assistant',
          snippet: 'older text',
          matchStart: 0,
          matchEnd: 5,
        },
      ],
    }),
  );
  scrollToSearchHit.mockResolvedValueOnce('cancelled');
  await render();
  await open();
  await type('older');
  await debounce();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('ol button')!.click(),
  );
  expect(scrollToSearchHit).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelector<HTMLButtonElement>('ol button')!.disabled).toBe(
    false,
  );
});

// 【補足】履歴への移動中にチャットが非アクティブになったら、その移動を無効化（isCurrent() = false）し、
// 後から失敗が返ってきても、次に開いたときにエラーを表示しないことを確認する。
it('invalidates a pending historical navigation when chat becomes inactive', async () => {
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan.mockResolvedValue(
    result({
      hits: [
        {
          sessionId: 'session',
          snapshot: 's',
          revision: 0,
          recordId: 'history',
          turnId: 't',
          turnOrdinal: 0,
          role: 'assistant',
          snippet: 'older text',
          matchStart: 0,
          matchEnd: 5,
        },
      ],
    }),
  );
  const pending = deferred<boolean>();
  scrollToSearchHit.mockReturnValueOnce(pending.promise);
  await render();
  await open();
  await type('older');
  await debounce();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('ol button')!.click(),
  );
  const isCurrent = scrollToSearchHit.mock.calls[0][1]!;
  expect(isCurrent()).toBe(true);
  await render({ active: false });
  expect(isCurrent()).toBe(false);
  await act(async () => pending.resolve(false));
  await render();
  await open();
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

// 【補足】legacy モード（履歴検索 API が無い古い方式）で切断中は、読み込み済みだけを検索している旨と「一致なし」を表示し、
// エラーにはしないことを確認する。
it('reports no matches for legacy loaded-only search without a daemon connection', async () => {
  mocks.navigation = { mode: 'legacy', sessionId: 'session' };
  mocks.viewport = { revision: 0, connected: false };
  await render();
  await open();
  await type('missing');
  await debounce();
  expect(mocks.scan).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'chat.searchLoadedOnly',
  );
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    'chat.searchNoResults',
  );
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

// 【補足】本物の turn-navigation-store を使った結合寄りのテスト。ライブで表示中のメッセージ（まだ保存 ID を持たない
// 「エコー」）と、保存済み履歴の検索ヒットの重複排除を検証する:
// 1. 保存済み: u1, a1, u2, pre-tool, a2（u1 と u2 は同じ文言 'Repeated prompt' だが別ターン）
// 2. ライブ: u2 のエコー（live-user）、pre-tool のエコー、a2、まだ保存されていない新しいユーザー入力（同じ文言）
// 3. 'Repeated prompt' の検索結果は 3 件（u1、u2 = live-user と同一とみなして 1 件、未保存の新規入力）。
//    同じ文言でも別ターンのものはまとめない
// 4. 'Before tool text' はライブのエコーと保存済みが同一なので 1 件
// recordPromptAdmitted はプロンプト ID と表示ブロックを結び付ける（どのライブブロックがどの保存済みターンかの手がかり）。
it('merges identity-free live echoes with actual scan hits without merging equal text across turns', async () => {
  const recorded = blocks(5).map((block, index) => ({
    ...block,
    id: ['u1', 'a1', 'u2', 'pre-tool', 'a2'][index]!,
    promptId: index < 2 ? 'prompt-u1' : 'prompt-u2',
    sourceRecordIds: [['u1'], ['a1'], ['u2'], ['pre-tool'], ['a2']][index]!,
    kind:
      index === 0 || index === 2 ? ('user' as const) : ('assistant' as const),
    text:
      index === 0 || index === 2
        ? 'Repeated prompt'
        : index === 3
          ? 'Before tool text'
          : `Final answer ${index}`,
  }));
  mocks.transcript = {
    blocks: [
      {
        ...recorded[2]!,
        id: 'live-user',
        sourceRecordIds: undefined,
        promptId: undefined,
      },
      {
        ...recorded[3]!,
        id: 'live-pre-tool',
        sourceRecordIds: undefined,
      },
      recorded[4]!,
      {
        ...recorded[2]!,
        id: 'new-unpersisted-user',
        sourceRecordIds: undefined,
        promptId: undefined,
      },
    ],
  };
  const realStore = createDaemonTurnNavigationStore();
  realStore.configure({
    sessionId: 'session',
    supported: true,
    client: {
      owner: {},
      getTurnIndexPage: async () => ({
        v: 1,
        sessionId: 'session',
        snapshot: 'frozen',
        totalTurns: 2,
        start: 0,
        turns: ['u1', 'u2'].map((turnId, ordinal) => ({
          ordinal,
          turnId,
          kind: 'prompt',
          label: turnId,
          promptId: `prompt-${turnId}`,
        })),
      }),
      getTranscriptPage: async () => ({
        v: 1,
        sessionId: 'session',
        targetRecordId: 'u1',
        events: recorded.map((data) => ({ v: 1, type: 'test', data })),
        hasMore: false,
      }),
      materializeTranscriptEvents: (events, nextOrdinal) => ({
        blocks: events.map((event) => event.data as DaemonTranscriptBlock),
        nextBlockOrdinal: nextOrdinal + events.length,
        encounteredRecordIds: recorded.flatMap(
          (block) => block.sourceRecordIds,
        ),
      }),
    },
  });
  await act(async () => {
    await Promise.resolve();
  });
  realStore.observeLiveBlocks(mocks.transcript.blocks);
  realStore.recordPromptAdmitted({
    promptId: 'prompt-u2',
    blockId: 'live-user',
    label: 'Repeated prompt',
  });
  mocks.navigation = { mode: 'ready', sessionId: 'session' };
  mocks.scan.mockImplementation((query, options) =>
    realStore.scanConversation(query, options),
  );
  await render({ threshold: 0 });
  await open();
  await type('Repeated prompt');
  await debounce();
  expect.soft(document.querySelectorAll('ol button')).toHaveLength(3);
  await type('Before tool text');
  await debounce();
  expect(document.querySelectorAll('ol button')).toHaveLength(1);
});

// 【補足】保存済みのヒットに紐付くライブブロックが、検索語に一致しない、またはメモリから追い出された（evicted）場合でも、
// 保存済みのヒットを結果に残し、選択すると scrollToSearchHit で移動することを確認する（結果が消えてしまわないこと）。
it.each(['nonmatching', 'evicted'] as const)(
  'keeps a persisted hit when its linked live block is %s',
  async (liveState) => {
    mocks.navigation = { mode: 'ready', sessionId: 'session' };
    const hit = {
      sessionId: 'session',
      snapshot: 's',
      revision: 0,
      recordId: 'archived-record',
      turnId: 'turn',
      turnOrdinal: 0,
      role: 'user' as const,
      snippet: 'Archived needle',
      matchStart: 0,
      matchEnd: 8,
      liveBlockId: liveState === 'nonmatching' ? 'message-0' : 'evicted-block',
    };
    mocks.scan.mockResolvedValue(result({ hits: [hit], matchCount: 1 }));
    await render();
    await open();
    await type('Archived');
    await debounce();
    const rows = document.querySelectorAll<HTMLButtonElement>('ol button');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('Archived needle');
    await act(async () => rows[0]!.click());
    expect(scrollToSearchHit).toHaveBeenCalledWith(hit, expect.any(Function));
  },
);

// 【補足】children として渡すタイムライン（React.memo でメモ化）が、ストリーミングによるテキスト更新や検索欄への入力で
// 再描画されないことを確認する（検索ボタン要素 action の参照が安定していること = パフォーマンスの検証）。
it('keeps the memoized timeline unchanged across streaming text and search typing', async () => {
  const timelineRender = vi.fn();
  const Timeline = memo(function Timeline({ action }: { action: ReactNode }) {
    timelineRender();
    return <div>{action}</div>;
  });
  const children = (action: ReactNode) => <Timeline action={action} />;
  await render({ children });
  const initialRenders = timelineRender.mock.calls.length;
  mocks.transcript = {
    blocks: mocks.transcript.blocks.map((block) =>
      block.kind === 'assistant'
        ? { ...block, text: `${block.text} chunk` }
        : block,
    ),
  };
  await render({ children });
  expect.soft(timelineRender).toHaveBeenCalledTimes(initialRenders);
  await open();
  const openRenders = timelineRender.mock.calls.length;
  await type('Message');
  expect(timelineRender).toHaveBeenCalledTimes(openRenders);
});

// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonSessionTranscriptPage,
} from '@qwen-code/sdk/daemon';
import {
  createDaemonTurnNavigationStore,
  type DaemonHistoryNavigationStore,
  type DaemonTurnNavigationClient,
} from '../daemon/session/turn-navigation-store';
import { HistoricalTranscriptPageTable } from '../daemon/session/transcript-page-table';
import type { MessageListHandle, MessageListProps } from './MessageList';

// 【補足】このファイルの役割: TranscriptViewport（＋注入される DaemonTranscriptViewport）の
// 「履歴ページ追加読み込み時のスクロール位置（読書位置）復元」と「ターン索引が使えない時のフォールバック」を検証する。
// - 実物のターンナビゲーションストア（turn-navigation-store.ts の createDaemonTurnNavigationStore）を
//   偽のデーモンクライアントで動かし、MessageList だけを軽量モックに差し替える。
// - jsdom はレイアウト計算をしないため、installGeometry() で scrollTop/scrollHeight/getBoundingClientRect を
//   行の data-row-height から計算する偽実装に置き換え、画面上の位置を再現している。
// - requestAnimationFrame もフレームを手動で進められる偽物（settleFrames）に置き換える。
// 関連: DaemonTranscriptViewport.tsx の load()/loadAtEdge()/handleScrollIntent()、
//       hooks/useTranscriptViewport.ts、daemon/session/transcript-page-table.ts。

// 【補足】メッセージ削除機能はこのテストの関心外なので、何もしないフックに差し替える。
vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: () => undefined,
}));

// 【補足】モックとテスト本体で共有する可変状態。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて
// import より先に実行されるため、共有変数も vi.hoisted() で同じく先に作っておく必要がある。
// - store: DaemonSessionProvider のフックが返すストア（setup() で設定）
// - props: モック MessageList が最後に受け取った props（テストから検査する）
// - collapseRows: 各メッセージ行の下に、同じ source を持つ「折りたたみ行（tc:）」を追加する
// - hideRows: 行を一時的に描画しない（仮想スクロールで行が未マウントの状態を再現）
const observed = vi.hoisted(() => ({
  store: undefined as DaemonHistoryNavigationStore | undefined,
  props: undefined as MessageListProps | undefined,
  collapseRows: false,
  hideRows: false,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => observed.store,
  useOptionalDaemonHistoryNavigationStore: () => observed.store,
}));
// 【補足】翻訳関数はキーをそのまま返す。ボタン文言をキー（例: 'history.openEarlier'）で照合できるようにするため。
vi.mock('../i18n', () => {
  const t = (key: string) => key;
  return { useI18n: () => ({ t }) };
});
// 【補足】MessageList の軽量モック。実際の仮想スクロールの代わりに、各メッセージを
// data-message-row-key / data-source-block-ids / data-row-height 付きの div として描画する。
// DaemonTranscriptViewport はこれらの data 属性から読書アンカーを取得・復元するので、属性名は実物と揃えてある。
// forwardRef + useImperativeHandle で、親が ref 経由で呼ぶ scrollToBottom/scrollToMessage も最低限用意する。
vi.mock('./MessageList', () => ({
  MessageList: forwardRef<MessageListHandle, MessageListProps>(
    function List(props, ref) {
      observed.props = props;
      useImperativeHandle(
        ref,
        () => ({ scrollToBottom: vi.fn(), scrollToMessage: () => true }),
        [],
      );
      return (
        <div data-web-shell-message-list>
          {(observed.hideRows ? [] : props.messages).flatMap((message) => [
            <div
              key={message.id}
              data-message-row-key={`msg:${message.id}`}
              data-source-block-ids={message.sourceBlockIds?.join(',')}
              data-row-height={observed.collapseRows ? 60 : 80}
            >
              {message.id}
            </div>,
            ...(observed.collapseRows
              ? [
                  <div
                    key={`tc:${message.id}`}
                    data-message-row-key={`tc:${message.id}`}
                    data-source-block-ids={message.sourceBlockIds?.join(',')}
                    data-row-height={32}
                  >
                    collapse
                  </div>,
                ]
              : []),
          ])}
        </div>
      );
    },
  ),
}));
// 【補足】モック登録後に動的 import（トップレベル await。ESM ならではの書き方）で本体を読み込み、
// モック済みの MessageList / i18n などが確実に使われるようにしている。
const { TranscriptViewport } = await import('./TranscriptViewport');
const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');
let root: Root | undefined;
let container: HTMLDivElement | undefined;
// 【補足】各テスト後に React ルートをアンマウントし、共有フラグ・スパイ・グローバルのスタブを元に戻す。
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  observed.collapseRows = false;
  observed.hideRows = false;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】テスト用のトランスクリプトページを作る。ids ごとに user_message_chunk イベントを 1 件作り、
// hasMore=true なら「さらに古いページあり」として nextCursor も付ける。
function page(ids: string[], hasMore = false): DaemonSessionTranscriptPage {
  return {
    v: 1,
    sessionId: 'session',
    events: ids.map(
      (recordId) =>
        ({ type: 'user_message_chunk', data: { recordId } }) as DaemonEvent,
    ),
    hasMore,
    targetRecordId: 'u1',
    hasOlder: hasMore,
    ...(hasMore ? { nextCursor: `older-${ids[0]}` } : {}),
  };
}
// 【補足】イベント列を表示用ブロックへ変換する処理（materializeTranscriptEvents）の簡易版。
// recordId をそのままブロック ID とし、excluded に含まれる ID（既に表示済みのもの）は除外する。
// 型注釈 `DaemonTurnNavigationClient['materializeTranscriptEvents']` はインターフェースのメンバー型を
// 取り出す「インデックスアクセス型」で、Java には無い書き方。
const materialize: DaemonTurnNavigationClient['materializeTranscriptEvents'] = (
  events,
  ordinal,
  excluded,
) => {
  const ids = events.map(
    (event) => (event.data as { recordId: string }).recordId,
  );
  const retained = ids.filter((id) => !excluded.has(id));
  return {
    blocks: retained.map((id) => ({
      id,
      kind: 'user' as const,
      text: id,
      sourceRecordIds: [id],
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    })),
    nextBlockOrdinal: ordinal + retained.length,
    encounteredRecordIds: ids,
  };
};

// 【補足】jsdom にはレイアウトエンジンが無いため、スクロール関連プロパティを偽装する。
// - clientHeight: リスト本体は 100px、各行は data-row-height の値
// - scrollHeight: 子孫の行の高さの合計
// - scrollTop: WeakMap に保存し、設定時は 0〜(scrollHeight - clientHeight) に丸める（実ブラウザと同様）
// - getBoundingClientRect: 自分より前の行の高さ合計 − リストの scrollTop を top とする
// これで「スクロール量を変えると行の画面上の位置が変わる」という実ブラウザの関係を再現できる。
function installGeometry() {
  const tops = new WeakMap<HTMLElement, number>();
  const rowElements = (list: HTMLElement) => [
    ...list.querySelectorAll<HTMLElement>('[data-row-height]'),
  ];
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return this.hasAttribute('data-web-shell-message-list')
        ? 100
        : Number(this.dataset.rowHeight ?? 0);
    },
  );
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return rowElements(this).reduce(
        (sum, row) => sum + Number(row.dataset.rowHeight),
        0,
      );
    },
  );
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(
    function (this: HTMLElement) {
      return tops.get(this) ?? 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(
    function (this: HTMLElement, value: number) {
      tops.set(
        this,
        Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)),
      );
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const list = this.closest<HTMLElement>('[data-web-shell-message-list]');
      const rows = list ? rowElements(list) : [];
      const index = rows.indexOf(this);
      const top =
        index < 0
          ? 0
          : rows
              .slice(0, index)
              .reduce((sum, row) => sum + Number(row.dataset.rowHeight), 0) -
            list!.scrollTop;
      const height = this.clientHeight;
      return {
        top,
        bottom: top + height,
        height,
        left: 0,
        right: 100,
        width: 100,
        x: 0,
        y: top,
        toJSON: () => ({}),
      };
    },
  );
}

// 【補足】各テスト共通の準備。手順:
// 1. requestAnimationFrame を手動実行できる偽物に差し替える（settleFrames で溜まったフレームを最大 20 巡実行）
// 2. 偽ジオメトリを入れる
// 3. 偽デーモンクライアント（最初のページ u1〜u5、ターン索引 4 件）で実物のナビゲーションストアを構成
//    - degraded=true ならターン索引取得を失敗させ、ストアを degraded モードにする
// 4. ストアの初期読み込み完了を待ってから TranscriptViewport を描画
// 戻り値の click() はラベルで操作を切り替える:
//   'history.openEarlier' → ターンナビゲーションのボタン（[data-turn-ordinal]）をクリックして履歴表示へ
//   'history.loadEarlier' / 'history.loadNewer' → 上/下方向のホイールイベントで端の追加読み込みを誘発
async function setup(
  options: { degraded?: boolean; collapseRows?: boolean } = {},
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const settleFrames = () =>
    act(() => {
      for (let round = 0; frames.size > 0 && round < 20; round++) {
        const current = [...frames.entries()];
        frames.clear();
        current.forEach(([, callback]) => callback(round));
      }
    });
  installGeometry();
  observed.collapseRows = options.collapseRows ?? false;
  const getTranscriptPage = vi
    .fn<DaemonTurnNavigationClient['getTranscriptPage']>()
    .mockResolvedValue(page(['u1', 'u2', 'u3', 'u4', 'u5'], true));
  const getTurnIndexPage = vi
    .fn<DaemonTurnNavigationClient['getTurnIndexPage']>()
    .mockImplementation(async () => {
      if (options.degraded) throw new Error('turn index unavailable');
      return {
        v: 1,
        sessionId: 'session',
        snapshot: 's',
        totalTurns: 4,
        start: 0,
        turns: Array.from({ length: 4 }, (_, ordinal) => ({
          ordinal,
          turnId: ordinal === 0 ? 'u1' : `turn-${ordinal}`,
          kind: 'prompt' as const,
          label: 'u1',
        })),
      };
    });
  const client: DaemonTurnNavigationClient = {
    owner: {},
    getTurnIndexPage,
    getTranscriptPage,
    materializeTranscriptEvents: materialize,
  };
  const store = createDaemonTurnNavigationStore({
    captureLiveBoundary: () => ({
      beforeRecordId: 'live',
      reachable: true,
      isCurrent: () => true,
    }),
  });
  store.configure({ sessionId: 'session', supported: true, client });
  await vi.waitFor(() => expect(store.getSnapshot().mode).not.toBe('loading'));
  observed.store = store;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const legacyLoad = vi.fn();
  const render = () =>
    act(() =>
      root!.render(
        <TranscriptViewport
          sessionViewportComponent={DaemonTranscriptViewport}
          messages={[
            { id: 'live', role: 'user', content: 'live', timestamp: 1 },
          ]}
          pendingApproval={null}
          isResponding={false}
          hasOlderHistory
          onLoadOlderHistory={legacyLoad}
        />,
      ),
    );
  render();
  const click = async (label: string) => {
    await act(async () => {
      if (label === 'history.openEarlier')
        container!
          .querySelector<HTMLButtonElement>('[data-turn-ordinal]')!
          .click();
      else
        list().dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            deltaY: label === 'history.loadEarlier' ? -1 : 1,
          }),
        );
    });
  };
  const list = () =>
    container!.querySelector<HTMLElement>('[data-web-shell-message-list]')!;
  const row = (key: string) =>
    container!.querySelector<HTMLElement>(`[data-message-row-key="${key}"]`)!;
  return {
    store,
    getTranscriptPage,
    getTurnIndexPage,
    legacyLoad,
    click,
    list,
    row,
    settleFrames,
    render,
  };
}

describe('TranscriptViewport scroll restoration and fallback', () => {
  // 【補足】行が未マウント（hideRows）の間は読書アンカーが取れないので、古いページの読み込みを保留し、
  // 行が現れた次のフレームで読み込みを実行すること、さらに読み込み後に対象行の画面位置が変わらないことを検証。
  // getTranscriptPage の 1 回目は履歴表示を開いた時のもの、2 回目が保留されていた追加読み込み。
  it('waits for virtualized rows before loading and preserving the reading position', async () => {
    const { click, list, row, getTranscriptPage, settleFrames, render } =
      await setup();
    await click('history.openEarlier');
    settleFrames();
    list().scrollTop = 170;
    const targetKey = `msg:${observed.props!.messages[2]!.id}`;
    const before = row(targetKey).getBoundingClientRect().top;
    let resolve!: (value: DaemonSessionTranscriptPage) => void;
    getTranscriptPage.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    observed.hideRows = true;
    render();
    await click('history.loadEarlier');
    expect(getTranscriptPage).toHaveBeenCalledTimes(1);
    observed.hideRows = false;
    render();
    settleFrames();
    expect(getTranscriptPage).toHaveBeenCalledTimes(2);
    await act(async () => resolve(page(['old1', 'old2'])));
    settleFrames();
    expect(row(targetKey).getBoundingClientRect().top).toBe(before);
  });

  // 【補足】保留中の端読み込みは、ユーザーが再度操作（pointerdown）したら取り消されることを検証。
  // 取り消さないと、ユーザーが既に別の場所へスクロールした後で古い意図の読み込みが走ってしまう。
  // 取り消し後に改めてホイール操作すれば、通常どおり読み込みが行われることも確認している。
  it('cancels a deferred boundary load when the user interacts again', async () => {
    const { click, list, getTranscriptPage, settleFrames, render } =
      await setup();
    await click('history.openEarlier');
    settleFrames();
    observed.hideRows = true;
    render();
    await click('history.loadEarlier');
    act(() =>
      list().dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    observed.hideRows = false;
    render();
    settleFrames();
    expect(getTranscriptPage).toHaveBeenCalledTimes(1);
    await click('history.loadEarlier');
    expect(getTranscriptPage).toHaveBeenCalledTimes(2);
  });

  // 【補足】ページ取得が完了する前（応答待ち中）に各種入力があっても、追加ページの先頭挿入後に
  // 読書行の位置が保たれることを入力の種類ごとに検証（it.each はパラメータ化テスト。JUnit の @ParameterizedTest 相当）。
  // 'scroll' だけは実際に 20px スクロールしているので、期待値はその分だけ上にずれた位置になる。
  // `as const` は配列をリテラル型のタプルとして扱わせ、input の型を 'none' | 'wheel' | ... に絞るための指定。
  it.each(['none', 'wheel', 'pointerdown', 'keydown', 'scroll'] as const)(
    'preserves the reading row through a deferred prepend after %s input',
    async (input) => {
      const { click, list, row, getTranscriptPage, settleFrames } =
        await setup();
      await click('history.openEarlier');
      settleFrames();
      list().scrollTop = 170;
      const targetKey = `msg:${observed.props!.messages[2]!.id}`;
      const before = row(targetKey).getBoundingClientRect().top;
      let resolve!: (value: DaemonSessionTranscriptPage) => void;
      getTranscriptPage.mockImplementation(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      await click('history.loadEarlier');
      expect(getTranscriptPage).toHaveBeenCalledTimes(2);
      act(() => {
        if (input === 'wheel' || input === 'scroll')
          list().dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
        if (input === 'pointerdown')
          list().dispatchEvent(new Event('pointerdown', { bubbles: true }));
        if (input === 'keydown')
          list().dispatchEvent(
            new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }),
          );
        if (input === 'scroll') {
          list().scrollTop += 20;
          list().dispatchEvent(new Event('scroll', { bubbles: true }));
        }
      });
      const expected = before - (input === 'scroll' ? 20 : 0);
      settleFrames();
      await act(async () => resolve(page(['old1', 'old2'])));
      settleFrames();
      expect(
        row(targetKey).getBoundingClientRect().top,
        `${input}: saved ${expected}, restored ${row(targetKey).getBoundingClientRect().top}`,
      ).toBe(expected);
    },
  );

  // 【補足】行は DOM にあるが画面外（top=1000）にある間はアンカーにできないので読み込みを保留し、
  // 行が見えるようになったら読み込むことを検証。leaveEdge=true では、その間にユーザーが端から
  // 離れた（scrollTop=250）ので、保留していた読み込みを実行しない（呼び出し回数が 1 のまま）ことを確認する。
  it.each([false, true])(
    'waits for visible virtual rows before loading an edge (leave edge: %s)',
    async (leaveEdge) => {
      const { click, list, row, getTranscriptPage, settleFrames } =
        await setup();
      await click('history.openEarlier');
      settleFrames();
      list().scrollTop = 0;
      const targetKey = `msg:${observed.props!.messages[0]!.id}`;
      const before = row(targetKey).getBoundingClientRect().top;
      const getRect = HTMLElement.prototype.getBoundingClientRect;
      let rowsMounted = false;
      vi.spyOn(
        HTMLElement.prototype,
        'getBoundingClientRect',
      ).mockImplementation(function (this: HTMLElement) {
        const rect = getRect.call(this);
        return !rowsMounted && this.hasAttribute('data-source-block-ids')
          ? { ...rect, top: 1000, bottom: 1000 + rect.height }
          : rect;
      });
      let resolve!: (value: DaemonSessionTranscriptPage) => void;
      getTranscriptPage.mockImplementation(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      await click('history.loadEarlier');
      expect(getTranscriptPage).toHaveBeenCalledTimes(1);
      if (leaveEdge) list().scrollTop = 250;
      rowsMounted = true;
      await act(async () => settleFrames());
      expect(getTranscriptPage).toHaveBeenCalledTimes(leaveEdge ? 1 : 2);
      if (!leaveEdge) {
        await act(async () => resolve(page(['old1', 'old2'])));
        settleFrames();
        expect(row(targetKey).getBoundingClientRect().top).toBe(before);
      }
    },
  );

  // 【補足】境界ページの要求開始後に行が再マウント・スクロールされた場合でも、ページを取り込む直前の
  // 最新位置をアンカーとして使い、その位置を復元することを検証（要求開始時点の古いアンカーを使わない）。
  it('captures rows materialized after a boundary request starts before admitting the page', async () => {
    const { click, list, row, getTranscriptPage, settleFrames, render } =
      await setup();
    await click('history.openEarlier');
    settleFrames();
    const targetKey = `msg:${observed.props!.messages[0]!.id}`;
    let resolve!: (value: DaemonSessionTranscriptPage) => void;
    getTranscriptPage.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await click('history.loadEarlier');
    expect(getTranscriptPage).toHaveBeenCalledTimes(2);
    observed.hideRows = true;
    render();
    observed.hideRows = false;
    render();
    list().scrollTop += 20;
    const before = row(targetKey).getBoundingClientRect().top;
    await act(async () => resolve(page(['old1', 'old2'])));
    settleFrames();
    expect(row(targetKey).getBoundingClientRect().top).toBe(before);
  });

  // 【補足】同じ source ブロック ID を共有する 2 行（プロンプト行 msg: と折りたたみ行 tc:）があるとき、
  // source だけでなく行キー（rowKey）でアンカーを照合し、折りたたみ行そのものの位置（-16px）を復元することを検証。
  // source だけで照合すると兄弟のプロンプト行に合わせてしまい、位置がずれる。
  it('restores a collapse row independently of its sibling prompt sharing its source', async () => {
    const { click, list, row, getTranscriptPage, settleFrames } = await setup({
      collapseRows: true,
    });
    await click('history.openEarlier');
    settleFrames();
    const id = observed.props!.messages[1]!.id;
    const key = `tc:${id}`;
    expect(row(key).dataset.sourceBlockIds).toBe(
      row(`msg:${id}`).dataset.sourceBlockIds,
    );
    list().scrollTop = 168;
    const before = row(key).getBoundingClientRect().top;
    expect(before).toBe(-16);
    getTranscriptPage.mockResolvedValue(page(['old1']));
    await click('history.loadEarlier');
    settleFrames();
    expect(row(key).getBoundingClientRect().top).toBe(before);
  });

  // 【補足】ターン索引の取得に失敗してストアが degraded になった場合、新しい履歴ナビゲーションを出さず、
  // 従来の onLoadOlderHistory / hasOlderHistory をそのまま MessageList へ渡す（後方互換のフォールバック）ことを検証。
  it('preserves the legacy loader when the turn index is degraded', async () => {
    const { store, legacyLoad } = await setup({
      degraded: true,
    });
    expect(store.getSnapshot()).toMatchObject({
      mode: 'degraded',
      fallbackReason: 'initial_error',
    });
    expect(observed.props?.onLoadOlderHistory).toBe(legacyLoad);
    expect(observed.props?.hasOlderHistory).toBe(true);
    expect(
      [...container!.querySelectorAll('button')].some(
        (button) => button.textContent === 'history.openEarlier',
      ),
    ).toBe(false);
  });

  // 【補足】ページテーブル上で「古い範囲（a）の newer 側の隣が、キャッシュ済みの新しい範囲（b）」という状態を作り、
  // 下端から newer 方向へ進んだときに、その新しい範囲の最も古い端（先頭ページの先頭ブロック）から表示し、
  // スクロール位置が先頭（scrollTop=0）になることを検証。手順:
  // 1. HistoricalTranscriptPageTable を直接操作して範囲 b（b1〜b5）と範囲 a（a1〜a3）を作り、a.newer を b に接続
  // 2. ストアの getViewportSnapshot / locateViewportOrdinal をスパイで差し替え、範囲 a の末尾を表示させる
  // 3. 最下部までスクロールしてから newer 方向のホイール操作
  it('enters the oldest edge of a newer cached neighbor', async () => {
    const { store, click, list, settleFrames, render } = await setup();
    const table = new HistoricalTranscriptPageTable({
      maxPages: 10,
      maxRetainedBytes: 1024 * 1024,
      materialize,
    });
    const newer = table.admitBefore(
      'live-b',
      's',
      page(['b3', 'b4', 'b5'], true),
    )!;
    table.beginBoundaryLoad(newer.rangeId, 'older');
    table.admitBoundary(newer.rangeId, 'older', 's', page(['b1', 'b2']));
    const older = table.admitBefore('live-a', 's', page(['a1', 'a2', 'a3']))!;
    table.reopenLiveBoundary(older.rangeId, 'live-c', 's');
    table.beginBoundaryLoad(older.rangeId, 'newer');
    table.admitBoundary(older.rangeId, 'newer', 's', page(['b1', 'b2'], true));
    expect(
      table.getSnapshot().ranges.find((range) => range.id === older.rangeId)
        ?.newer,
    ).toEqual({ kind: 'cached', rangeId: newer.rangeId });
    const snapshot = { ...store.getViewportSnapshot(), ...table.getSnapshot() };
    vi.spyOn(store, 'getViewportSnapshot').mockReturnValue(snapshot);
    vi.spyOn(store, 'locateViewportOrdinal').mockResolvedValue({
      view: 'historical',
      blockId: table.getSnapshot().pages.get(older.pageId)!.blocks.at(-1)!.id,
      turnId: 'a3',
      rangeId: older.rangeId,
      pageId: older.pageId,
    });
    render();
    await click('history.openEarlier');
    settleFrames();
    list().scrollTop = list().scrollHeight - list().clientHeight;
    await click('history.loadNewer');
    settleFrames();
    const firstPage = table
      .getSnapshot()
      .ranges.find((range) => range.id === newer.rangeId)!.pageIds[0]!;
    expect(observed.props!.messages[0]!.sourceBlockIds).toContain(
      table.getSnapshot().pages.get(firstPage)!.blocks[0]!.id,
    );
    expect(list().scrollTop).toBe(0);
  });
});

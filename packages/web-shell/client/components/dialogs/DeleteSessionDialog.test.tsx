// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { dp } from './dialogStyles';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { DaemonUnavailableError } from '../../daemon/availability.js';
import { offlineDaemon } from '../../daemon/availability.test-fixtures.js';

// 【補足】このファイルの役割: 複数セッションをチェックして一括削除する DeleteSessionDialog
// （./DeleteSessionDialog.tsx。App.tsx から開かれる）の単体テスト。
// useScopedSessions フック（セッション一覧と削除 API）とデーモン SDK の useConnection をモックし、
// 主に次を検証する:
//   - キーボードのカーソル位置とチェック状態は別物で、Enter はチェックの切り替えのみ（削除しない）
//   - 実行中の現在セッションや、バックグラウンド作業中のセッションは選択不可（「拒否」）
//   - チェック後に忙しくなった行は送信対象から外れ、件数表示とも一致する
//   - ヒント欄（1 枠）に何を出すかの優先順位: デーモン停止 > 削除中/削除結果 > 読み込みエラー > 拒否理由
//   - フィルター変更・一覧更新時のチェック解除、PR 番号での絞り込み、一括削除 API の呼び出し
// 【補足】行の「拒否（refusal）」= 削除できない行をクリックしたときに理由をヒントに出す仕組み。

// 【補足】React の act() をテスト環境内として扱わせるフラグ（無いと act 警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom には scrollIntoView が無いため空関数で補う（polyfill）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// 【補足】モックの useScopedSessions が返すセッション一覧。テストごとに差し替え、afterEach で
// initialSessions に戻す。'me' が現在接続中（attached）のセッションを表す。
let sessions: DaemonSessionSummary[] = [
  {
    sessionId: 's0',
    workspaceCwd: '/work/repo',
    displayName: 'S0',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 's1',
    workspaceCwd: '/work/repo',
    displayName: 'S1',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 'me',
    workspaceCwd: '/work/repo',
    displayName: 'Current Session',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
];

// 【補足】モックの状態変数群。deleteSessionsMock は一括削除 API（{removed, notFound, errors} を返す）、
// scopedSessionsOptions はフックに渡されたオプションの記録、Error/Loading は一覧取得の状態。
// 【補足】vi.mock のファクトリは巻き上げられるが、中の関数（useScopedSessions など）は
// 描画時に呼ばれるため、その時点で初期化済みのこれらの let 変数を参照できる。
const deleteSessionMock = vi.fn();
const deleteSessionsMock = vi.fn();
let scopedSessionsOptions: unknown;
let scopedSessionsError: Error | undefined;
let scopedSessionsLoading = false;
const initialSessions = sessions.slice();

// 【補足】このブラウザタブが接続している（attached）セッション ID。切り替えテストで変更する。
let attachedSessionId = 'me';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({ sessionId: attachedSessionId }),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: (_workspaceCwd: unknown, options: unknown) => {
    scopedSessionsOptions = options;
    return {
      sessions,
      loading: scopedSessionsLoading,
      error: scopedSessionsError,
      deleteSession: deleteSessionMock,
      deleteSessions: deleteSessionsMock,
    };
  },
}));

// 【補足】モック登録後に動的 import（トップレベル await）して、モック済み依存で読み込む。
const { DeleteSessionDialog } = await import('./DeleteSessionDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onDeleted: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;
let onClose: ReturnType<typeof vi.fn>;

// 【補足】ダイアログを描画する。availability（デーモン到達性の監視オブジェクト）を渡すと
// DaemonAvailabilityContext で包み、デーモン停止時の表示を再現できる。
function renderDialog(availability?: ReturnType<typeof offlineDaemon>) {
  const dialog = (
    <DeleteSessionDialog
      onDeleted={onDeleted}
      onError={onError}
      onClose={onClose}
    />
  );
  root!.render(
    <I18nProvider language="en">
      {availability ? (
        <DaemonAvailabilityContext.Provider value={availability.availability}>
          {dialog}
        </DaemonAvailabilityContext.Provider>
      ) : (
        dialog
      )}
    </I18nProvider>,
  );
}

function mount(availability?: ReturnType<typeof offlineDaemon>) {
  onDeleted = vi.fn();
  onError = vi.fn();
  onClose = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    renderDialog(availability);
  });
}

// 【補足】sessions などのモック状態を書き換えた後に再描画し、「一覧のポーリング更新」を模擬する。
function rerender() {
  act(() => {
    renderDialog();
  });
}

// 【補足】以下は DOM 取得用の小さなヘルパー: rows() は一覧の各行（role="option"）、
// hint() はフィルター欄横のヒント文言（件数・拒否理由・エラー等を出す 1 つの枠）、
// dangerButton() は削除実行ボタン。dp() は dialogStyles のクラス名プレフィックス付与関数。
function rows(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('[role="option"]'));
}

function hint(): string {
  return (
    container!.querySelector<HTMLElement>(`.${dp('picker-search-hint')}`)
      ?.textContent ?? ''
  );
}

function dangerButton(): HTMLButtonElement {
  return Array.from(container!.querySelectorAll('button')).find((b) =>
    b.className.includes(dp('dialog-danger-button')),
  ) as HTMLButtonElement;
}

// 【補足】ダイアログはキー操作を window の keydown で受けるため、window にイベントを送る。
function press(key: string) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

function clickRow(index: number) {
  act(() => {
    rows()[index].dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// 【補足】React 管理下の <input> の値を変えるには、プロトタイプの value セッターを直接呼んでから
// input イベントを送る必要がある（el.value = ... だと React が変更を検知しない）。
const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
  window.HTMLInputElement.prototype,
  'value',
)!.set!;

function typeFilter(value: string) {
  act(() => {
    const el = container!.querySelector('input')!;
    nativeInputValueSetter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// 【補足】isCursor: キーボードのカーソル（ハイライト）がある行か。isChecked: チェック
// （削除対象に選択）済みの行か。行テキスト中の "[x]" で判定している。
const isCursor = (el: HTMLElement) => el.className.includes(dp('selected'));
const isChecked = (el: HTMLElement) => el.textContent?.includes('[x]') === true;

// 【補足】各テスト前にモックと状態を初期値へ戻し、テスト間の汚染を防ぐ。
beforeEach(() => {
  deleteSessionMock.mockReset();
  deleteSessionsMock.mockReset();
  scopedSessionsError = undefined;
  scopedSessionsLoading = false;
  attachedSessionId = 'me';
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  sessions = initialSessions.slice();
});

describe('DeleteSessionDialog selection', () => {
  // 【補足】sourceType が 'qwen-live'（Qwen Live のタスク由来）のセッションは、完全削除の
  // 対象一覧に出さないことを検証する。
  it('excludes Qwen Live tasks from permanent deletion', () => {
    sessions = [
      {
        ...initialSessions[0],
        sourceType: 'qwen-live',
        displayName: 'Live task',
      },
      initialSessions[1],
    ];
    mount();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('S1');
    expect(container!.textContent).not.toContain('Live task');
  });

  // 【補足】キーボード操作の基本仕様: カーソル移動とチェックは独立しており、Enter はチェックの
  // 切り替えだけで削除は実行しない（誤削除防止）。また一覧は autoLoad・最大 1 秒の鮮度
  // （maxAgeMs）で取得されることもオプションの記録から確認している。
  it('keeps the keyboard cursor separate from the checked set; Enter only toggles', () => {
    mount();

    expect(scopedSessionsOptions).toEqual({
      autoLoad: true,
      maxAgeMs: 1_000,
    });

    // Opens with no highlight and nothing checked; delete stays disabled.
    // （訳）開いた直後はハイライトもチェックも無く、削除ボタンは無効のまま。
    expect(rows().some(isCursor)).toBe(false);
    expect(rows().some(isChecked)).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // The first ArrowDown lands the cursor on row 0 without checking it.
    // （訳）最初の ArrowDown でカーソルが行 0 に乗るが、チェックはされない。
    press('ArrowDown');
    expect(isCursor(rows()[0])).toBe(true);
    expect(isChecked(rows()[0])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // Enter toggles the cursor row's checkbox — it must not delete anything.
    // （訳）Enter はカーソル行のチェックボックスを切り替える — 何も削除してはならない。
    press('Enter');
    expect(isChecked(rows()[0])).toBe(true);
    expect(dangerButton().disabled).toBe(false);
    expect(deleteSessionsMock).not.toHaveBeenCalled();
    expect(deleteSessionMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Moving the cursor keeps prior checks intact (multi-select).
    // （訳）カーソルを動かしても、それまでのチェックは保持される（複数選択）。
    press('ArrowDown');
    expect(isCursor(rows()[1])).toBe(true);
    expect(isChecked(rows()[0])).toBe(true);
    expect(isChecked(rows()[1])).toBe(false);

    press('Enter');
    expect(isChecked(rows()[1])).toBe(true);

    // Enter on an already-checked row unchecks it.
    // （訳）チェック済みの行で Enter を押すとチェックが外れる。
    press('Enter');
    expect(isChecked(rows()[1])).toBe(false);
    expect(isChecked(rows()[0])).toBe(true);
  });

  // 【補足】現在接続中のセッション（'me'）でも、アイドル状態なら他の行と同様に選択・削除でき、
  // 削除後に onDeleted(削除 ID, { attachedSessionId }) と onClose が呼ばれることを検証する。
  // attachedSessionId を渡すのは、呼び出し側（App.tsx）が現在セッション消失時の後処理をするため【推測】。
  it('checks and deletes the current session row when it is idle', async () => {
    deleteSessionsMock.mockResolvedValue({
      removed: ['me'],
      notFound: [],
      errors: [],
    });
    mount();

    // A click checks the current session row like any other row (#12619).
    // （訳）クリックすると、現在のセッション行も他の行と同じようにチェックされる（#12619）。
    clickRow(2);
    expect(isChecked(rows()[2])).toBe(true);
    expect(dangerButton().disabled).toBe(false);

    // Keyboard Enter toggles the current row's checkbox too.
    // （訳）キーボードの Enter でも現在の行のチェックを切り替えられる。
    press('ArrowDown');
    press('ArrowDown');
    press('ArrowDown');
    expect(isCursor(rows()[2])).toBe(true);
    press('Enter');
    expect(isChecked(rows()[2])).toBe(false);
    press('Enter');
    expect(isChecked(rows()[2])).toBe(true);

    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(deleteSessionsMock).toHaveBeenCalledWith(['me']);
    expect(onDeleted).toHaveBeenCalledWith(['me'], {
      attachedSessionId: 'me',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】現在のセッションがプロンプト実行中（hasActivePrompt）なら、クリックでも
  // Enter でもチェックできず、削除ボタンも無効のままであることを検証する。
  it('keeps the current session row unselectable while it is running', () => {
    sessions = [
      initialSessions[0],
      initialSessions[1],
      { ...initialSessions[2], hasActivePrompt: true },
    ];
    mount();

    clickRow(2);
    expect(isChecked(rows()[2])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // Keyboard Enter on the running current row must not check it either.
    // （訳）実行中の現在行は、キーボードの Enter でもチェックされてはならない。
    press('ArrowDown');
    press('ArrowDown');
    press('ArrowDown');
    expect(isCursor(rows()[2])).toBe(true);
    press('Enter');
    expect(isChecked(rows()[2])).toBe(false);
    expect(dangerButton().disabled).toBe(true);
  });

  // 【補足】ターンはアイドル（activeWorkState: 'idle'）でもバックグラウンドタスク実行中
  // （hasRunningBackgroundTasks）なら、現在セッション行は選択できないことを検証する。
  it('keeps the current session row unselectable while only background work runs', () => {
    // The sidebar refuses to delete this row; the dialog must agree, or the
    // two entry points disagree about what "still working" means.
    // （訳）サイドバーはこの行の削除を拒否する。ダイアログも同じ判断をしないと、
    // 2 つの入口で「まだ作業中」の意味が食い違ってしまう。
    sessions = [
      initialSessions[0],
      initialSessions[1],
      {
        ...initialSessions[2],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
    ];
    mount();

    clickRow(2);
    expect(isChecked(rows()[2])).toBe(false);
    expect(dangerButton().disabled).toBe(true);
  });

  // 【補足】チェックした後で（一覧のポーリング更新により）忙しくなった行の扱いを検証する。
  // 手順:
  //   1. アイドルの現在行をチェック → 削除ボタン有効。
  //   2. その行だけが選択された状態で忙しくなる → ボタン無効化・チェック解除。
  //   3. 行 0 と現在行を選択（件数 2）→ 現在行が忙しくなる → ボタンは有効のまま、
  //      件数表示は 1 に減り、実際の削除リクエストにも行 0 だけが含まれる。
  it('refuses to confirm a row that turned busy after it was ticked', async () => {
    // The guard has to sit on the request, not only on the click: a blocked
    // row can no longer be unchecked, so a stale checked set would otherwise
    // still reach the multi-select delete.
    //
    // 日本語
    // ガードはクリック時だけでなくリクエスト送信時にも必要である: ブロックされた行は
    // もう手動でチェックを外せないので、古いチェック集合がそのまま複数選択削除に届いてしまう。
    deleteSessionsMock.mockResolvedValue({
      removed: [initialSessions[0].sessionId],
      notFound: [],
      errors: [],
    });
    const idle = [
      initialSessions[0],
      initialSessions[1],
      { ...initialSessions[2], activeWorkState: 'idle' },
    ];
    const busy = [
      initialSessions[0],
      initialSessions[1],
      {
        ...initialSessions[2],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
    ];
    sessions = idle;
    mount();
    clickRow(2);
    expect(isChecked(rows()[2])).toBe(true);
    expect(dangerButton().disabled).toBe(false);

    // Alone, the stale selection must disarm the button and uncheck the row:
    // a blocked row cannot be unchecked by hand, so leaving it ticked would
    // count a session the request omits.
    //
    // 日本語
    // それ単独の場合、古くなった選択はボタンを無効化し行のチェックを外さなければならない:
    // ブロックされた行は手でチェックを外せないので、チェックが残るとリクエストに含まれない
    // セッションまで件数に数えてしまう。
    sessions = busy;
    rerender();
    expect(dangerButton().disabled).toBe(true);
    expect(isChecked(rows()[2])).toBe(false);
    expect(deleteSessionsMock).not.toHaveBeenCalled();

    // Alongside another row the button stays armed, so the request itself has
    // to drop the row that turned busy — and the count the user reads must
    // agree with what is actually sent.
    //
    // 日本語
    // 他の行と一緒に選択されている場合はボタンが有効のままなので、リクエスト自体から
    // 忙しくなった行を除外しなければならない — そしてユーザーが読む件数も、実際に
    // 送られる内容と一致していなければならない。
    sessions = idle;
    rerender();
    clickRow(2);
    clickRow(0);
    expect(hint()).toContain('2');
    sessions = busy;
    rerender();
    expect(dangerButton().disabled).toBe(false);
    expect(isChecked(rows()[2])).toBe(false);
    expect(hint()).toContain('1');
    expect(hint()).not.toContain('2');
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(deleteSessionsMock).toHaveBeenCalledWith([
      initialSessions[0].sessionId,
    ]);
  });

  // 【補足】現在セッション以外の行でも、バックグラウンド作業中になれば選択不可
  // （aria-disabled="true"）になり、送信対象から外れることを検証する。
  it('refuses a non-attached row whose only activity is background work', async () => {
    // The sidebar row already refuses this session and the delete route has no
    // idle guard, so the dialog must not be the way around it.
    // （訳）サイドバーの行はすでにこのセッションの削除を拒否しており、削除ルート
    // （デーモン API）にはアイドル判定のガードが無い。だからダイアログが抜け道になってはならない。
    deleteSessionsMock.mockResolvedValue({
      removed: ['s1'],
      notFound: [],
      errors: [],
    });
    const busyFirst = {
      ...initialSessions[0],
      hasRunningBackgroundTasks: true,
      activeWorkState: 'idle' as const,
    };
    sessions = initialSessions.slice();
    mount();
    clickRow(0);
    clickRow(1);
    expect(dangerButton().disabled).toBe(false);

    sessions = [busyFirst, initialSessions[1], initialSessions[2]];
    rerender();
    expect(rows()[0]!.getAttribute('aria-disabled')).toBe('true');
    expect(isChecked(rows()[0]!)).toBe(false);
    expect(hint()).toContain('1');
    expect(hint()).not.toContain('2');
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(deleteSessionsMock).toHaveBeenCalledWith(['s1']);
  });

  // 【補足】現在セッション以外でターン実行中（hasActivePrompt）の行は選択できることを検証する
  // （他行をブロックするのはバックグラウンド作業だけ、というサイドバーとの整合）。
  it('keeps a non-attached row with a running turn selectable', () => {
    // Only background work blocks other rows. Widening the guard to every
    // kind of live work would make this row untickable here while the sidebar
    // still offers Delete for it.
    //
    // 日本語
    // 他の行をブロックするのはバックグラウンド作業だけである。ガードをあらゆる実行中の
    // 作業に広げると、サイドバーではまだ削除を提供しているのに、ここではこの行が
    // チェックできなくなってしまう。
    sessions = [
      { ...initialSessions[0], hasActivePrompt: true },
      initialSessions[1],
      initialSessions[2],
    ];
    mount();
    clickRow(0);
    expect(isChecked(rows()[0]!)).toBe(true);
    expect(dangerButton().disabled).toBe(false);
  });

  // 【補足】選択不可の行をクリックしたとき、ヒント欄に拒否理由（バックグラウンド作業中／
  // 現在セッション実行中）を表示し、正常にチェックできたらその理由を消して件数表示に戻ることを検証する。
  it('names the reason when a refused row is clicked', () => {
    // The danger button is disabled in this state, so the click on the row is
    // the only place the refusal can reach the user.
    // （訳）この状態では削除ボタンが無効なので、行のクリックが拒否理由をユーザーに伝えられる唯一の場所である。
    sessions = [
      {
        ...initialSessions[0],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
      initialSessions[1],
      { ...initialSessions[2], hasActivePrompt: true },
    ];
    mount();
    clickRow(0);
    expect(isChecked(rows()[0]!)).toBe(false);
    expect(hint()).toBe(
      'A session with background work cannot be deleted; deleting would stop it',
    );
    clickRow(2);
    expect(isChecked(rows()[2]!)).toBe(false);
    expect(hint()).toBe(
      'Cannot delete the current session while it is running.',
    );
    // A successful tick clears the refusal so the count is readable again.
    // （訳）チェックに成功すると拒否理由が消え、件数が再び読めるようになる。
    clickRow(1);
    expect(isChecked(rows()[1]!)).toBe(true);
    expect(hint()).toContain('1');
  });

  // 【補足】拒否理由は「現在の状態」の説明であり、行がブロック解除されたら（クリックが無くても）
  // 消えること、再び忙しくなっても勝手には復活しないこと、解除後は再びチェックできることを検証する。
  it('drops the refusal once the row stops being blocked', () => {
    // The refusal describes live state, not a durable error: when the
    // background command finishes, the hint must stop asserting it even
    // though no further click happened.
    //
    // 日本語
    // 拒否理由は永続的なエラーではなく、その時点の状態を説明するものである: バックグラウンドの
    // コマンドが終われば、それ以上クリックが無くてもヒントはその主張をやめなければならない。
    // 【補足】firstRowBusy は行 0 の忙しさだけを切り替えて sessions を作り直すヘルパー。
    const firstRowBusy = (busy: boolean) => {
      sessions = [
        {
          ...initialSessions[0],
          hasRunningBackgroundTasks: busy,
          activeWorkState: 'idle',
        },
        initialSessions[1],
        initialSessions[2],
      ];
    };
    firstRowBusy(true);
    mount();
    clickRow(1);
    clickRow(0);
    expect(hint()).toBe(
      'A session with background work cannot be deleted; deleting would stop it',
    );
    firstRowBusy(false);
    rerender();
    expect(hint()).toContain('1');
    expect(hint()).not.toContain('background work');
    // And it must not come back on its own: a later busy tick is not a click.
    // （訳）しかも勝手に復活してはならない: 後で忙しくなった更新はクリックではない。
    firstRowBusy(true);
    rerender();
    expect(hint()).toContain('1');
    expect(hint()).not.toContain('background work');
    // The guard must not latch either: once idle, the row ticks again.
    // （訳）ガードが掛かりっぱなし（ラッチ）になってもいけない: アイドルに戻れば行は再びチェックできる。
    firstRowBusy(false);
    rerender();
    clickRow(0);
    expect(isChecked(rows()[0]!)).toBe(true);
  });

  // 【補足】拒否理由はクリック時点の文言を保存せず、行の現在状態から毎回読み直すことを検証する。
  // 接続先セッションが 'me' → 's1' に変わると、同じ行でも「現在セッション実行中」から
  // 「バックグラウンド作業中」へ理由が変わる。
  it('re-reads the refusal reason from the row instead of the click', () => {
    // The row stays refused across an attachment change, but which rule
    // refuses it does not stay the same.
    // （訳）接続先が変わってもこの行は拒否されたままだが、どのルールで拒否されるかは変わる。
    sessions = [
      initialSessions[0],
      initialSessions[1],
      {
        ...initialSessions[2],
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
    ];
    mount();
    clickRow(2);
    expect(hint()).toBe(
      'Cannot delete the current session while it is running.',
    );
    attachedSessionId = 's1';
    rerender();
    expect(hint()).toBe(
      'A session with background work cannot be deleted; deleting would stop it',
    );
  });

  // 【補足】ここから下はヒント欄（1 枠）の優先順位に関するテスト群。
  // この件: 読み込みエラーがあるときは、拒否理由よりエラーの表示を優先する。
  it('lets an error keep the hint over a refusal', () => {
    // Deliberate: the hint has one slot and an error is the durable statement,
    // so a refused row stays untickable without taking that slot.
    // （訳）意図的な仕様: ヒントの枠は 1 つで、エラーのほうが永続的な情報である。
    // そのため拒否された行はチェック不可のまま、その枠を奪わない。
    scopedSessionsError = new Error('load boom');
    sessions = [
      {
        ...initialSessions[0],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
      initialSessions[1],
      initialSessions[2],
    ];
    mount();
    clickRow(0);
    expect(isChecked(rows()[0]!)).toBe(false);
    expect(hint()).toContain('load boom');
  });

  // 【補足】行をチェックしても（拒否理由のクリア処理で）読み込みエラー表示が消えないことを検証する。
  it('keeps a load error in the hint when a row is ticked', () => {
    // Clearing the refusal must not clobber an unrelated error sharing the hint.
    // （訳）拒否理由を消す処理が、同じヒント枠を共有する無関係なエラーまで消してはならない。
    scopedSessionsError = new Error('load boom');
    sessions = initialSessions.slice();
    mount();
    expect(hint()).toContain('load boom');
    clickRow(1);
    expect(isChecked(rows()[1]!)).toBe(true);
    expect(hint()).toContain('load boom');
  });

  // 【補足】フィルター文字列を変えると、見えなくなった行を誤って削除しないよう
  // チェックとカーソルを全解除し、削除ボタンを無効化することを検証する。
  it('clears checked rows and disarms delete when the filter changes', () => {
    mount();

    clickRow(0);
    clickRow(1);
    expect(isChecked(rows()[0])).toBe(true);
    expect(isChecked(rows()[1])).toBe(true);
    expect(dangerButton().disabled).toBe(false);

    typeFilter('s1');
    expect(rows()).toHaveLength(1);
    expect(isChecked(rows()[0])).toBe(false);
    expect(rows().some(isCursor)).toBe(false);
    expect(dangerButton().disabled).toBe(true);
  });

  // 【補足】セッションに紐付いた PR（prs）の番号 "#9517" でもフィルターに一致することを検証する。
  it('matches a session by its bound PR number in the filter', () => {
    sessions = [
      {
        sessionId: 'pr-session',
        workspaceCwd: '/work/repo',
        displayName: 'Fix CI',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
        prs: [{ number: 9517, url: 'https://github.com/o/r/pull/9517' }],
      },
      {
        sessionId: 'other',
        workspaceCwd: '/work/repo',
        displayName: 'Unrelated',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
    mount();

    typeFilter('#9517');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('Fix CI');

    typeFilter('#9999');
    expect(rows()).toHaveLength(0);
  });

  // 【補足】一覧の更新でチェック済みのセッションが消えた場合、チェック集合から
  // 存在しない ID を取り除き（prune）、削除ボタンを無効化することを検証する。
  it('prunes stale checked ids after an unfiltered session refresh', async () => {
    mount();

    clickRow(0);
    clickRow(1);
    expect(dangerButton().disabled).toBe(false);

    sessions = [
      {
        sessionId: 'me',
        displayName: 'Current Session',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
    rerender();

    expect(rows()).toHaveLength(1);
    expect(isChecked(rows()[0])).toBe(false);
    expect(dangerButton().disabled).toBe(true);
  });

  // 【補足】削除の結果（一部失敗: errors 配列）は、古い読み込みエラーより優先して表示されることを検証する。
  it('shows a delete outcome ahead of a stale load error', async () => {
    scopedSessionsError = new Error('boom');
    deleteSessionsMock.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 's0', error: 'locked' }],
    });
    mount();

    clickRow(0);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(hint()).toContain('Failed to delete 1 session(s): locked');
    expect(hint()).not.toContain('boom');
  });

  // 【補足】拒否理由が出ている状態で削除を実行すると、実行中は「Deleting...」、完了後は
  // 削除結果が拒否理由より優先されることを検証する。settle に resolve を保存して、
  // 削除 Promise の完了タイミングをテスト側で制御している（手動で解決する Deferred パターン）。
  it('shows a delete outcome ahead of an outstanding refusal', async () => {
    let settle: (v: unknown) => void = () => {};
    deleteSessionsMock.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    sessions = [
      {
        ...initialSessions[0],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
      initialSessions[1],
      initialSessions[2],
    ];
    mount();
    clickRow(1);
    clickRow(0);
    expect(hint()).toContain('background work');

    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Confirming supersedes the refusal for the whole request, not just for
    // the outcome at the end of it.
    // （訳）確定操作は、最後の結果表示だけでなくリクエスト全体の間、拒否理由に優先する。
    expect(hint()).toBe('Deleting...');

    await act(async () => {
      settle({
        removed: [],
        notFound: [],
        errors: [{ sessionId: 's1', error: 'locked' }],
      });
    });
    expect(hint()).toContain('Failed to delete 1 session(s): locked');
    expect(hint()).not.toContain('background work');
  });

  // 【補足】エラー表示中のクリックでは拒否理由を「保留状態として記録」すらしないので、
  // エラーが消えた後に拒否理由が突然現れないことを検証する。
  it('does not arm a refusal while an error holds the hint', () => {
    // Arming is refused, not just out-ranked: once the error clears, a click
    // from that earlier state must not resurface as a refusal.
    // （訳）拒否理由は優先度で負けるだけでなく、そもそも記録（arm）されない: エラーが消えた後に、
    // それ以前の状態でのクリックが拒否理由として再浮上してはならない。
    scopedSessionsError = new Error('load boom');
    sessions = [
      {
        ...initialSessions[0],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
      initialSessions[1],
      initialSessions[2],
    ];
    mount();
    clickRow(0);
    expect(hint()).toContain('load boom');

    scopedSessionsError = undefined;
    rerender();
    expect(hint()).toBe('');
  });

  // 【補足】削除リクエスト実行中にブロックされた行をクリックしても「Deleting...」表示を奪わず、
  // 完了後は削除結果が表示されることを検証する。
  it('keeps a refusal armed mid-delete from hiding that delete outcome', async () => {
    let settle: (v: unknown) => void = () => {};
    deleteSessionsMock.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    sessions = [
      {
        ...initialSessions[0],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
      initialSessions[1],
      initialSessions[2],
    ];
    mount();
    clickRow(1);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(hint()).toBe('Deleting...');

    // A blocked row clicked while the request is in flight must not take the
    // hint over: the failure below is about a different row entirely.
    // （訳）リクエスト実行中にクリックされたブロック行がヒントを奪ってはならない:
    // 下の失敗はまったく別の行についてのものである。
    clickRow(0);
    expect(hint()).toBe('Deleting...');

    await act(async () => {
      settle({
        removed: [],
        notFound: [],
        errors: [{ sessionId: 's1', error: 'locked' }],
      });
    });
    expect(hint()).toContain('Failed to delete 1 session(s): locked');
    expect(hint()).not.toContain('background work');
  });

  // 【補足】1 回目の削除結果（失敗）が表示された後、2 回目の削除を開始したら
  // 古い結果ではなく「Deleting...」（進行中）を表示することを検証する。
  it('lets a second delete report progress instead of the first outcome', async () => {
    deleteSessionsMock.mockResolvedValueOnce({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 's1', error: 'locked' }],
    });
    let settle: (v: unknown) => void = () => {};
    deleteSessionsMock.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    sessions = initialSessions.slice();
    mount();
    clickRow(1);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(hint()).toContain('Failed to delete 1 session(s): locked');

    clickRow(2);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(hint()).toBe('Deleting...');
    await act(async () => {
      settle({ removed: ['me'], notFound: [], errors: [] });
    });
  });

  // 【補足】回帰テスト: 確定時に存在した読み込みエラーが次のポーリングで消えても、
  // 削除失敗の結果表示は残り続けることを検証する。
  it('keeps a delete outcome when a load error present at confirm time clears', async () => {
    // The outcome and the load error used to share one slot, so the mirror
    // wiped the failure on the next successful poll.
    // （訳）以前は削除結果と読み込みエラーが 1 つの状態を共有していたため、エラーを反映（mirror）する
    // 処理が、次のポーリング成功時に失敗表示を消してしまっていた。
    scopedSessionsError = new Error('load boom');
    deleteSessionsMock.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 's1', error: 'locked' }],
    });
    sessions = initialSessions.slice();
    mount();
    clickRow(1);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(hint()).toContain('Failed to delete 1 session(s): locked');

    scopedSessionsError = undefined;
    rerender();
    expect(hint()).toContain('Failed to delete 1 session(s): locked');
    expect(rows().length).toBe(3);
  });

  // 【補足】エラーを伴わない再描画（一覧更新）が何度あっても削除結果表示が消えないことを検証する。
  it('keeps a delete outcome across a refresh that carries no load error', async () => {
    // Mirroring the load error must not reach outcomes: the effect only runs
    // when the error itself changes.
    // （訳）読み込みエラーの反映処理が削除結果に及んではならない: その effect は
    // エラー自体が変化したときだけ実行される。
    deleteSessionsMock.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 's1', error: 'locked' }],
    });
    sessions = initialSessions.slice();
    mount();
    clickRow(1);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(hint()).toContain('Failed to delete 1 session(s): locked');
    rerender();
    rerender();
    expect(hint()).toContain('Failed to delete 1 session(s): locked');
  });

  // 【補足】読み込みエラーが解消された後は、拒否理由が再び表示できることを検証する。
  it('lets the refusal speak again once a load error clears', () => {
    // The list refetches every second, so one failed poll must not mute the
    // refusal for the rest of the dialog's life.
    // （訳）一覧は毎秒再取得されるので、1 回のポーリング失敗で、ダイアログが開いている間ずっと
    // 拒否理由が表示されなくなってはならない。
    scopedSessionsError = new Error('load boom');
    sessions = [
      {
        ...initialSessions[0],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
      initialSessions[1],
      initialSessions[2],
    ];
    mount();
    expect(hint()).toContain('load boom');

    scopedSessionsError = undefined;
    rerender();
    expect(hint()).toBe('');
    clickRow(0);
    expect(isChecked(rows()[0]!)).toBe(false);
    expect(hint()).toBe(
      'A session with background work cannot be deleted; deleting would stop it',
    );
  });

  // 【補足】完了済みの削除失敗の表示中にブロック行をクリックしても、失敗表示が残ることを検証する。
  it('keeps a settled delete failure in the hint when a blocked row is clicked', async () => {
    // The failure text has no second rendering site in this dialog, so a later
    // refusal must not be able to take the slot away from it.
    // （訳）このダイアログには失敗の文言を出す場所が他に無いので、後から来た拒否理由が
    // その枠を奪えてはならない。
    deleteSessionsMock.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 's1', error: 'locked' }],
    });
    sessions = [
      {
        ...initialSessions[0],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
      initialSessions[1],
      initialSessions[2],
    ];
    mount();
    clickRow(1);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(hint()).toContain('Failed to delete 1 session(s): locked');

    clickRow(0);
    expect(isChecked(rows()[0]!)).toBe(false);
    expect(hint()).toContain('Failed to delete 1 session(s): locked');
  });

  // 【補足】拒否された行がフィルターで一旦見えなくなり、また戻ってきた場合、拒否理由は
  // 消えたままで復活しないことを検証する（フィルター中は "1 matches" の件数表示になる）。
  it('drops the refusal when the refused row filters away and back', () => {
    sessions = [
      {
        ...initialSessions[0],
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      },
      initialSessions[1],
      initialSessions[2],
    ];
    mount();
    clickRow(0);
    expect(hint()).toContain('background work');

    typeFilter('S1');
    expect(hint()).toBe('1 matches');
    // Coming back must not re-assert a refusal nobody triggered in this state.
    // （訳）戻ってきたときに、この状態では誰も引き起こしていない拒否理由を再表示してはならない。
    typeFilter('');
    expect(hint()).toBe('');
  });

  // 【補足】再読み込み中（loading）は、古い読み込みエラーよりも「Loading...」を一覧に表示することを検証する。
  it('keeps the loading placeholder above a stale load error', () => {
    scopedSessionsLoading = true;
    scopedSessionsError = new Error('boom');
    mount();

    const list = container!.querySelector('[role="listbox"]')!;
    expect(list.textContent).toContain('Loading...');
    expect(list.textContent).not.toContain('boom');
  });

  // 【補足】以下 3 件はデーモン停止（outage）時の表示。offlineDaemon() は常に到達不能な
  // 擬似デーモンの availability を作るテスト用フィクスチャで、check(true) で即座に
  // 到達性チェックを行い「停止中」状態にする。終了時は dispose() で監視を止める。
  // この件: 一覧が loading 中でも「Cannot reach the service.」を優先して表示する。
  it('keeps the outage copy visible while the catalog reports loading', async () => {
    scopedSessionsLoading = true;
    const { availability } = offlineDaemon();
    mount({ availability });
    await act(async () => {
      await availability.check(true);
    });

    const list = container!.querySelector('[role="listbox"]')!;
    expect(list.textContent).toContain('Cannot reach the service.');
    availability.dispose();
  });

  // 【補足】削除 API が DaemonUnavailableError で失敗したとき、onError には生の例外ではなく
  // ローカライズ済みの「Cannot reach the service.」メッセージの Error が渡されることを検証する。
  it('reports an outage during delete as the localized service message', async () => {
    const { availability } = offlineDaemon();
    deleteSessionsMock.mockRejectedValue(new DaemonUnavailableError());
    mount({ availability });
    await act(async () => {
      await availability.check(true);
    });
    clickRow(0);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe(
      'Cannot reach the service.',
    );
    availability.dispose();
  });

  // 【補足】デーモン停止中は、削除結果（失敗）よりも停止メッセージを優先して表示することを検証する。
  it('keeps the outage copy ahead of a delete outcome', async () => {
    const { availability } = offlineDaemon();
    deleteSessionsMock.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 's0', error: 'locked' }],
    });
    mount({ availability });
    await act(async () => {
      await availability.check(true);
    });
    clickRow(0);
    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(hint()).toContain('Cannot reach the service.');
    expect(hint()).not.toContain('Failed to delete 1 session(s): locked');
    availability.dispose();
  });

  // 【補足】正常系: チェックした複数セッションを一括削除 API（deleteSessions）で 1 回にまとめて
  // 削除し、onDeleted を呼んでダイアログを閉じる（エラーは無し）ことを検証する。
  it('deletes the checked sessions via the batch API and closes', async () => {
    deleteSessionsMock.mockResolvedValue({
      removed: ['s0', 's1'],
      notFound: [],
      errors: [],
    });
    mount();

    clickRow(0);
    clickRow(1);
    expect(dangerButton().disabled).toBe(false);

    await act(async () => {
      dangerButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(deleteSessionsMock).toHaveBeenCalledWith(['s0', 's1']);
    expect(onDeleted).toHaveBeenCalledWith(['s0', 's1'], {
      attachedSessionId: 'me',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});

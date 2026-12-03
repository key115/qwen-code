// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ActivityView,
  useActivityOperations,
  type ActivityViewProps,
} from './ActivityView';
import { ACTIVITY_MESSAGES_EN } from './activity-messages';
import type { ActivityEntry } from './activity-model';
import { installSidebarDomShims } from '../../test/sidebarHarness';

// 【補足】このファイルの役割: ActivityView.tsx（サイドバーの「アクティビティ」ビュー）のテスト。
// アクティビティビューは、対応が必要なセッションを「優先（priority）」、ピン留めを「ピン留め（pinned）」、
// それ以外を「最近（recent）」セクションに並べ、既読化・一括アーカイブ・元に戻す（Undo）を提供する。
// 検証の柱:
// 1. 一括操作の進捗と Undo が、ビューを閉じても保持される／ワークスペースを切り替えたら破棄される
//    （状態は useActivityOperations フックで親側に保持する設計）
// 2. 表示オプションメニュー（セクションの表示切替・リセット）と、セクション折りたたみ時の表示件数（行の予算 budget）
// 3. プレビュー文の読み込みは表示中の行だけ、古いプレビュー結果は捨てる
// 4. 部分的な失敗・拒否・読み込み中・空状態の区別
// 呼び出し元は WebShellSidebar.tsx。

// 【補足】i18n をモックし、本物の英語メッセージ（ACTIVITY_MESSAGES_EN）で文言を解決する。
// メッセージが関数（変数埋め込み型）なら vars を渡して呼ぶ。これでテストは実際の英語表示で検証できる。
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    language: 'en',
    t: (key: string, vars?: Record<string, string | number>) => {
      const message = ACTIVITY_MESSAGES_EN[key];
      return typeof message === 'function' ? message(vars) : (message ?? key);
    },
  }),
}));

// 【補足】テスト用エントリのファクトリ。既定は未読（unread: true）なので「優先」セクションに入る。
// 「最近」セクションに入れたいテストでは unread: false にし、updatedAt を現在時刻にしている。
const stamp = '2026-10-31T12:00:00.000Z';
const makeEntry = (key: string): ActivityEntry => ({
  key,
  unread: true,
  session: {
    sessionId: key,
    workspaceCwd: '/project',
    displayName: `Chat ${key}`,
    updatedAt: stamp,
  },
});
let container: HTMLDivElement;
let root: Root;
let props: Omit<ActivityViewProps, 'operations'>;
const openSession = vi.fn();
// 【補足】保留中の Promise のコールバック（マイクロタスク）を 1 回分進めて、非同期の状態更新を反映させるヘルパー。
const settle = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};
// 【補足】表示テキストまたは aria-label が一致するボタンを document 全体から探す（ダイアログはポータル内にあるため）。
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (element) =>
      element.textContent === text ||
      element.getAttribute('aria-label') === text,
  )!;
const click = async (text: string) => {
  await act(async () => {
    button(text).click();
  });
};
// 【補足】「Activity options」メニューを Enter キーで開く。menuClick はメニューを開いてから指定項目をクリックする。
// role^="menuitem" は menuitem / menuitemcheckbox / menuitemradio のいずれにも一致する属性セレクタ（前方一致）。
const menu = async () => {
  await act(async () => {
    button('Activity options').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
};
const menuClick = async (text: string) => {
  await menu();
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
  ].find((element) => element.textContent === text)!;
  expect(item).toBeDefined();
  await act(async () => {
    item.click();
  });
};
// 【補足】テスト用のハーネス。useActivityOperations(scope) を「ビューの外側」で呼び、visible=false でビューだけを消せるようにする。
// 実アプリでも WebShellSidebar.tsx が同じ構造で使うので、「ビューを閉じても一括操作の状態が残るか」を再現できる。
function ActivityHarness({
  visible,
  scope,
}: {
  visible: boolean;
  scope: string;
}) {
  const operations = useActivityOperations(scope);
  return visible ? <ActivityView {...props} operations={operations} /> : null;
}
const render = async (visible = true, scope = 'workspace') => {
  await act(async () => {
    root.render(<ActivityHarness visible={visible} scope={scope} />);
  });
};

// 【補足】各テストの前準備。既定は未読エントリ 2 件（a, b）。各コールバックは成功を返すモックで、
// loadPreview は「Assistant preview」というプレビュー文を返す。installSidebarDomShims は jsdom に無い DOM API を補う。
beforeEach(() => {
  openSession.mockReset();
  installSidebarDomShims();
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  props = {
    entries: [makeEntry('a'), makeEntry('b')],
    loading: false,
    unavailable: false,
    hasMore: false,
    onLoadMore: vi.fn(),
    onRetry: vi.fn(),
    renderSession: vi.fn((entry: ActivityEntry, preview?: string) => (
      <button
        type="button"
        data-shared-session
        onClick={() => openSession(entry)}
      >
        {entry.session.displayName}
        {preview && <span>{preview}</span>}
      </button>
    )),
    onMarkRead: vi.fn().mockResolvedValue(undefined),
    onArchive: vi.fn().mockResolvedValue({ succeeded: [], failed: 0 }),
    onUndo: vi.fn().mockResolvedValue({ succeeded: [], failed: 0 }),
    loadPreview: vi.fn().mockResolvedValue('Assistant preview'),
    canArchive: true,
    pinnedExpanded: true,
    onPinnedExpandedChange: vi.fn(),
  };
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
});

describe('ActivityView', () => {
  // 【補足】一括アーカイブ中にビューを閉じても、進捗と結果・Undo が失われないことを検証する。手順:
  // 1. アーカイブを開始し（応答は保留）、ビューを閉じる
  // 2. （パラメータ true の場合）完了前に再表示すると、実行中なので「Archive chats」が無効化されている
  // 3. アーカイブが「成功 1・失敗 1」で完了 → 再表示すると結果と Undo ボタンが表示され、a の行は消えている
  // 4. Undo を押してからまたビューを閉じ、Undo 完了後に再表示すると、a が戻り Undo ボタンは消えている
  it.each([false, true])(
    'retains archive progress and undo across closing the view (reopen before completion: %s)',
    async (reopenBeforeCompletion) => {
      const archived = props.entries[0];
      let finishArchive!: (value: {
        succeeded: ActivityEntry[];
        failed: number;
      }) => void;
      props.onArchive = vi.fn(
        () =>
          new Promise((resolve) => {
            finishArchive = resolve;
          }),
      );
      let finishUndo!: (value: {
        succeeded: ActivityEntry[];
        failed: number;
      }) => void;
      props.onUndo = vi.fn(
        () =>
          new Promise((resolve) => {
            finishUndo = resolve;
          }),
      );
      await render();
      await menuClick('Archive chats');
      await click('Archive');
      await render(false);
      expect(container.querySelector('[data-web-shell-activity]')).toBeNull();
      if (reopenBeforeCompletion) {
        await render();
        await menu();
        const archive = [
          ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ].find((item) => item.textContent === 'Archive chats')!;
        expect(archive.getAttribute('data-disabled')).not.toBeNull();
        await act(async () => {
          archive
            .closest('[role="menu"]')!
            .dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            );
        });
      }
      props.entries = props.entries.filter(
        (entry) => entry.key !== archived.key,
      );
      await act(async () =>
        finishArchive({ succeeded: [archived], failed: 1 }),
      );
      await render();
      expect(container.textContent).toContain('1 succeeded · 1 failed');
      expect(container.querySelector('[data-activity-key="a"]')).toBeNull();
      await click('Undo');
      expect(props.onUndo).toHaveBeenCalledWith([archived]);
      await render(false);
      props.entries = [archived, ...props.entries];
      await act(async () => finishUndo({ succeeded: [archived], failed: 0 }));
      await render();
      expect(button('Undo')).toBeUndefined();
      expect(container.textContent).toContain('1 succeeded · 0 failed');
      expect(container.querySelector('[data-activity-key="a"]')).not.toBeNull();
    },
  );

  // 【補足】アーカイブ実行中にワークスペース（scope）を切り替えたら、後から届いた古い結果は破棄されること。
  // 別ワークスペースの画面に、前のワークスペースの「成功」表示や Undo が出てしまうのを防ぐ。
  it('discards pending operation results when the workspace scope changes', async () => {
    let finishArchive!: (value: {
      succeeded: ActivityEntry[];
      failed: number;
    }) => void;
    props.onArchive = vi.fn(
      () =>
        new Promise((resolve) => {
          finishArchive = resolve;
        }),
    );
    await render();
    await menuClick('Archive chats');
    await click('Archive');
    await render(false, 'another-workspace');
    await render();
    await act(async () =>
      finishArchive({ succeeded: [props.entries[0]], failed: 0 }),
    );
    expect(button('Undo')).toBeUndefined();
    expect(container.textContent).not.toContain('succeeded');
    expect(container.querySelector('[data-activity-key="a"]')).not.toBeNull();
  });

  // 【補足】オプションメニューのボタンは 1 つだけで、表示中の最初のセクションの見出しに付くこと（固定の h2 見出しは無い）。
  // 優先 → （優先を非表示・ピン留めを表示）ピン留め → （ピン留めも非表示）最近、と付け先が移る。
  // エントリが 0 件でも「Today」セクションにメニューが付き、操作できること。
  it('anchors its only options menu to the first enabled section without a fixed title', async () => {
    props.entries = [
      makeEntry('priority'),
      {
        ...makeEntry('pin'),
        session: { ...makeEntry('pin').session, isPinned: true },
      },
      {
        ...makeEntry('recent'),
        unread: false,
        session: {
          ...makeEntry('recent').session,
          updatedAt: new Date().toISOString(),
        },
      },
    ];
    await render();
    const anchor = () =>
      button('Activity options')
        .closest('[data-activity-section]')
        ?.getAttribute('data-activity-section');
    expect(container.querySelector('h2')).toBeNull();
    expect(anchor()).toBe('priority');
    await menuClick('Pinned');
    await menuClick('Priority section');
    expect(anchor()).toBe('pinned');
    await menuClick('Pinned');
    expect(anchor()).toBe('recent');
    expect(
      container.querySelectorAll('button[aria-label="Activity options"]'),
    ).toHaveLength(1);
    props.entries = [];
    await render();
    expect(
      button('Activity options').closest('[data-activity-section]')
        ?.textContent,
    ).toContain('Today');
    await menu();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  // 【補足】ピン留めセクションが折りたたまれているときは、その行を描画せず、表示件数の予算（最初は 10 件）も消費せず、
  // プレビュー文も読み込まないこと。10 件はすべて「最近」セクションの行に使われ、「Show more」で 12 件になる。
  // ピン留めを展開すると onPinnedExpandedChange(true) が呼ばれ、親がそれを反映すると 12 件が表示される。
  // localStorage の 'qwen-code-activity-options-v1' は表示オプション（どのセクションを出すか）の保存先。
  it('does not spend the row budget or load previews for collapsed pinned rows', async () => {
    localStorage.setItem(
      'qwen-code-activity-options-v1',
      JSON.stringify({ priority: false, pinned: true, scheduled: false }),
    );
    props.pinnedExpanded = false;
    props.entries = [
      ...Array.from({ length: 12 }, (_, i) => ({
        ...makeEntry(`pin-${i}`),
        unread: false,
        session: { ...makeEntry(`pin-${i}`).session, isPinned: true },
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        ...makeEntry(`recent-${i}`),
        unread: false,
        session: {
          ...makeEntry(`recent-${i}`).session,
          updatedAt: new Date().toISOString(),
        },
      })),
    ];
    await render();
    expect(button('Pinned').getAttribute('aria-expanded')).toBe('false');
    expect(
      container
        .querySelector('[data-activity-section="pinned"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(0);
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(10);
    expect(props.loadPreview).toHaveBeenCalledTimes(10);
    expect(
      vi
        .mocked(props.loadPreview)
        .mock.calls.every(([entry]) => entry.key.startsWith('recent-')),
    ).toBe(true);
    await click('Show more');
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(12);
    expect(button('Show more')).toBeUndefined();
    await click('Pinned');
    expect(props.onPinnedExpandedChange).toHaveBeenCalledWith(true);
    props.pinnedExpanded = true;
    await render();
    expect(
      container
        .querySelector('[data-activity-section="pinned"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(12);
  });

  // 【補足】優先セクションを折りたたんでも、オプションメニューは優先セクションの見出しに残ること（メニューが消えると戻せなくなる）。
  // 折りたたみ中の優先の行は予算を消費せず、「最近」の行が 10 件表示される。再展開すると優先の 10 件が表示される。
  it('folds priority without hiding its menu or consuming recent rows budget', async () => {
    props.entries = [
      ...Array.from({ length: 12 }, (_, i) => makeEntry(`priority-${i}`)),
      ...Array.from({ length: 12 }, (_, i) => ({
        ...makeEntry(`recent-${i}`),
        unread: false,
        session: {
          ...makeEntry(`recent-${i}`).session,
          updatedAt: new Date().toISOString(),
        },
      })),
    ];
    await render();
    await click('Priority');
    expect(button('Priority').getAttribute('aria-expanded')).toBe('false');
    expect(
      button('Activity options')
        .closest('[data-activity-section]')
        ?.getAttribute('data-activity-section'),
    ).toBe('priority');
    expect(
      container
        .querySelector('[data-activity-section="priority"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(0);
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(10);
    expect(
      vi
        .mocked(props.loadPreview)
        .mock.calls.slice(10)
        .every(([entry]) => entry.key.startsWith('recent-')),
    ).toBe(true);
    await click('Priority');
    expect(button('Priority').getAttribute('aria-expanded')).toBe('true');
    expect(
      container
        .querySelector('[data-activity-section="priority"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(10);
  });

  // 【補足】表示オプションが既定のときはリセットボタンを出さず、既定から変えたときだけ「Display」見出しの横に
  // アイコンのみのリセットボタン（aria-label で名前を持つ）を出すこと。
  // キーボード（Enter）で押すと既定（優先のみ表示）に戻り、メニューは開いたまま最初のチェック項目にフォーカスが移り、
  // リセットボタン自体は消えること（フォーカスを失わないためのアクセシビリティ配慮）。
  it('offers a keyboard-accessible icon reset in the Display header', async () => {
    await render();
    await menu();
    expect(
      document.querySelector('[aria-label="Reset display options"]'),
    ).toBeNull();
    await act(async () => {
      document
        .querySelector('[role="menu"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await menuClick('Pinned');
    await menuClick('Scheduled tasks');
    await menuClick('Priority section');
    await menu();
    const reset = document.querySelector<HTMLElement>(
      '[role="menuitem"][aria-label="Reset display options"]',
    )!;
    expect(reset).not.toBeNull();
    expect(reset.textContent).toBe('');
    expect(reset.parentElement?.textContent).toContain('Display');
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].some(
        (item) => item.textContent === 'Reset display options',
      ),
    ).toBe(false);
    await act(async () => {
      reset.focus();
      reset.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const checks = [...document.querySelectorAll('[role="menuitemcheckbox"]')];
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.activeElement).toBe(checks[0]);
    expect(
      document.querySelector('[aria-label="Reset display options"]'),
    ).toBeNull();
    expect(
      checks.map((item) => [
        item.textContent,
        item.getAttribute('aria-checked'),
      ]),
    ).toEqual([
      ['Priority section', 'true'],
      ['Pinned', 'false'],
      ['Scheduled tasks', 'false'],
    ]);
  });

  // 【補足】12 件のうち表示される 10 件分だけプレビューを読み込むこと。行の描画は共通の renderSession に委譲し、
  // 第 2 引数に読み込んだプレビュー文を渡すこと、行クリックでセッションが開くこと、「Show more」で残りも読み込むことを確認する。
  it('loads only the shared visible budget and delegates rows and previews to the shared renderer', async () => {
    props.entries = Array.from({ length: 12 }, (_, i) =>
      makeEntry(String(i).padStart(2, '0')),
    );
    await render();
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(10);
    expect(props.loadPreview).toHaveBeenCalledTimes(10);
    const row = container.querySelector<HTMLButtonElement>(
      '[data-activity-key="00"] button',
    )!;
    expect(row.type).toBe('button');
    await act(async () => row.click());
    expect(openSession).toHaveBeenCalledWith(props.entries[0]);
    expect(props.renderSession).toHaveBeenCalledWith(
      props.entries[0],
      'Assistant preview',
    );
    await click('Show more');
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(12);
    expect(props.loadPreview).toHaveBeenCalledTimes(12);
  });

  // 【補足】「すべて既読にする」で既読になっても、行は優先セクションに残る（閲覧中に行が勝手に消えないスナップショット方式）。
  // 「既読のチャットを消去」を明示的に選んだときに初めて優先セクションから取り除かれること。
  it('keeps read rows in the snapshot but clears them explicitly', async () => {
    await render();
    await menuClick('Mark all as read');
    expect(props.onMarkRead).toHaveBeenCalledWith(props.entries);
    props.entries = props.entries.map((entry) => ({
      ...entry,
      unread: false,
    }));
    await render();
    expect(
      container
        .querySelector('[data-activity-section="priority"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(2);
    await menuClick('Clear read chats');
    expect(
      container
        .querySelector('[data-activity-section="priority"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(0);
  });

  // 【補足】一括アーカイブが一部失敗した場合、「1 succeeded · 1 failed」と表示し、成功した a だけを消すこと。
  // 確認ダイアログに「最近・ピン留めは対象外」の注意が出ること、Undo は成功分（a）だけを対象にし、元の並び順に戻ることも確認する。
  it('reports partial archive failure and undoes only successful entries', async () => {
    props.onArchive = vi
      .fn()
      .mockResolvedValue({ succeeded: [props.entries[0]], failed: 1 });
    props.onUndo = vi
      .fn()
      .mockResolvedValue({ succeeded: [props.entries[0]], failed: 0 });
    await render();
    await menuClick('Archive chats');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Recent and separately pinned conversations are not included.',
    );
    await click('Archive');
    expect(props.onArchive).toHaveBeenCalledWith(props.entries);
    expect(container.textContent).toContain('1 succeeded · 1 failed');
    expect(container.querySelector('[data-activity-key="a"]')).toBeNull();
    expect(container.querySelector('[data-activity-key="b"]')).not.toBeNull();
    await click('Undo');
    expect(props.onUndo).toHaveBeenCalledWith([props.entries[0]]);
    expect(
      [...container.querySelectorAll('[data-activity-key]')].map((row) =>
        row.getAttribute('data-activity-key'),
      ),
    ).toEqual(['a', 'b']);
  });

  // 【補足】バックグラウンドタスクだけが動いているセッションでも、アーカイブ時に「実行中の作業が止まる」警告と
  // 「Stop and archive」ボタンを表示すること（ターン実行中でなくても作業が失われ得るため）。
  it('warns that background-only work will stop when archiving', async () => {
    // Nothing else about this entry is busy: no turn, and the daemon grades it
    // idle, so only the background flag can produce the warning and the
    // stop-and-archive label.
    // このエントリはバックグラウンドフラグ以外は何も実行中でない（ターンなし、デーモンの判定も idle）。
    // よって警告と「停止してアーカイブ」ラベルを出せる要因はバックグラウンドフラグだけになる。
    const base = makeEntry('a');
    props.entries = [
      {
        ...base,
        session: {
          ...base.session,
          hasRunningBackgroundTasks: true,
          activeWorkState: 'idle',
        },
      },
    ];
    await render();
    await menuClick('Archive chats');
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(
      'Running work in these conversations will stop.',
    );
    expect(dialog?.textContent).toContain('Stop and archive');
  });

  // 【補足】一括の既読化・アーカイブは「優先」セクションの行だけが対象で、別セクションに表示されているピン留め・最近の行は
  // 含めないこと（ユーザーが意図しないセッションまでまとめてアーカイブされるのを防ぐ）。
  it('excludes separate pinned and recent sections from bulk operations', async () => {
    const recentStamp = new Date().toISOString();
    props.entries = [
      makeEntry('priority'),
      {
        ...makeEntry('pin'),
        session: { ...makeEntry('pin').session, isPinned: true },
      },
      {
        ...makeEntry('recent'),
        unread: false,
        session: {
          ...makeEntry('recent').session,
          updatedAt: recentStamp,
        },
      },
    ];
    await render();
    await menuClick('Pinned');
    expect(
      container.querySelector('[data-activity-section="pinned"]')?.textContent,
    ).toContain('Chat pin');
    expect(
      container.querySelector('[data-activity-section="recent"]')?.textContent,
    ).toContain('Chat recent');
    await menuClick('Mark all as read');
    expect(props.onMarkRead).toHaveBeenCalledWith([props.entries[0]]);
    await menuClick('Archive chats');
    await click('Archive');
    expect(props.onArchive).toHaveBeenCalledWith([props.entries[0]]);
  });

  // 【補足】Undo 直後、親の一覧（catalog）がまだ更新されていなくても、行を元の位置（a, b の順）に即座に戻すこと。
  // その後、親の一覧が復元を反映した後に再び a が消えた場合は、それに従って a を表示しないこと
  // （Undo 用の一時的な補正が、その後の本当の更新を上書きし続けないことの確認）。
  it('restores the original position before the catalog sees an undo', async () => {
    const original = props.entries;
    props.onArchive = vi.fn().mockResolvedValue({
      succeeded: [original[0]],
      failed: 1,
    });
    props.onUndo = vi.fn().mockResolvedValue({
      succeeded: [original[0]],
      failed: 0,
    });
    await render();
    await menuClick('Archive chats');
    await click('Archive');
    props.entries = [original[1]];
    await render();
    await click('Undo');
    expect(
      [...container.querySelectorAll('[data-activity-key]')].map((row) =>
        row.getAttribute('data-activity-key'),
      ),
    ).toEqual(['a', 'b']);
    props.entries = [...original];
    await render();
    props.entries = [original[1]];
    await render();
    expect(container.querySelector('[data-activity-key="a"]')).toBeNull();
  });

  // 【補足】プレビュー読み込みが失敗したら「Preview unavailable · Retry preview」で再試行でき、成功すれば表示が消えること。
  // 一括アーカイブが例外（Promise の reject）で失敗したら「The action failed.」を表示し、行は 2 件とも残すこと。
  it('preserves rows after rejected bulk actions and exposes retry for previews', async () => {
    props.onArchive = vi.fn().mockRejectedValue(new Error('offline'));
    props.loadPreview = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue('Recovered');
    await render();
    expect(container.textContent).toContain('Preview unavailable');
    await click('Preview unavailable · Retry preview');
    expect(container.textContent).not.toContain('Preview unavailable');
    await menuClick('Archive chats');
    await click('Archive');
    expect(container.textContent).toContain('The action failed.');
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(2);
  });

  // 【補足】「一部取得できない（unavailable）」「確認中（loading）」「本当に対応不要（空）」の 3 状態を区別して表示すること。
  // 取得失敗や読み込み中に「対応が必要な会話はありません」と表示すると、ユーザーを誤解させてしまうため。
  it('distinguishes partial failure and loading from an empty queue', async () => {
    props.entries = [];
    props.unavailable = true;
    await render();
    expect(container.textContent).toContain(
      'Some conversations are unavailable.',
    );
    expect(container.textContent).not.toContain(
      'No conversations need attention.',
    );
    await click('Retry');
    expect(props.onRetry).toHaveBeenCalledOnce();
    props.unavailable = false;
    props.loading = true;
    await render();
    expect(container.textContent).toContain('Checking conversations');
    props.loading = false;
    await render();
    expect(container.textContent).toContain('No conversations need attention.');
  });

  // 【補足】競合状態の検証: 1 回目のプレビュー読み込み中に行が更新（updatedAt が変化）されたら、
  // 後から届いた古いプレビュー（Stale preview）は捨て、新しく読み込んだプレビュー（New preview）を表示すること。
  it('does not apply a stale preview after the row changes', async () => {
    let finish: (value: string) => void = () => {};
    props.loadPreview = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue('New preview');
    props.entries = [makeEntry('a')];
    await render();
    props.entries = [
      {
        ...props.entries[0],
        session: {
          ...props.entries[0].session,
          updatedAt: '2026-11-01T00:00:00Z',
        },
      },
    ];
    await render();
    await act(async () => finish('Stale preview'));
    await settle();
    expect(container.textContent).toContain('New preview');
    expect(container.textContent).not.toContain('Stale preview');
  });
});

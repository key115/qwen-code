// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonRewindSnapshotInfo,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { RewindDialog } from './RewindDialog';

// 【補足】このファイルの役割: RewindDialog.tsx（/rewind 相当。過去のユーザーターンまで会話を巻き戻すダイアログ）のテスト。
// App.tsx で DialogShell の子として描画され、loadSnapshots でデーモンの巻き戻しスナップショット一覧を取得し、
// rewind(promptId) で実際に巻き戻す。検証する主な点:
// 1. 矢印キーはハイライトを動かすだけで、Enter で「対象確定」、危険ボタンで初めて rewind が呼ばれる 2 段階操作
// 2. ターン番号（#N）はスナップショットの turnIndex から決まり、トランスクリプトの欠落や注入行で狂わない
// 3. 識別子（daemonPromptId）が欠落/重複したスナップショットは推測せず選択不可にする
// 4. 実行中のキーボード無効化、失敗時のダイアログ内エラー表示、読み込み後のフォーカス移動
// 子コンポーネントのモックは使わず、実物を jsdom 上に描画して DOM を検査する。

// 【補足】act() 前提の環境であることを React に伝える（未設定だと act 警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom に無い scrollIntoView を空実装で補う（ダイアログがカーソル行をスクロール表示するため）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// 【補足】テスト用のトランスクリプト。各ユーザーブロックの promptId がスナップショットの daemonPromptId と
// 対応付けられ、行のプレビュー文（'first turn' など）になる。as unknown as は型を強制変換する
// TypeScript の二段キャスト（必要なフィールドだけを持つ簡易オブジェクトを渡すため）。
const blocks = [
  { id: 'user-A', kind: 'user', text: 'first turn', promptId: 'daemon-A' },
  { id: 'user-B', kind: 'user', text: 'second turn', promptId: 'daemon-B' },
] as unknown as DaemonTranscriptBlock[];

// 【補足】2 ターン分の巻き戻しスナップショット。promptId は rewind() に渡す ID、daemonPromptId はトランスクリプトとの
// 対応付けに使う識別子、turnIndex は 0 始まりのターン番号（表示は +1 して #1, #2）。
const snapshots: DaemonRewindSnapshotInfo[] = [
  {
    promptId: 'p0',
    daemonPromptId: 'daemon-A',
    turnIndex: 0,
    timestamp: '2026-01-01T00:00:00.000Z',
  },
  {
    promptId: 'p1',
    daemonPromptId: 'daemon-B',
    turnIndex: 1,
    timestamp: '2026-01-01T00:01:00.000Z',
  },
] as unknown as DaemonRewindSnapshotInfo[];

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】RewindDialog を I18nProvider（英語）で包んで描画するヘルパー。rewind はテストごとのモック、
// entries/transcriptBlocks は省略時に既定のスナップショット/トランスクリプトを使う（デフォルト引数）。
async function mount(
  rewind: (id: string) => Promise<void>,
  entries = snapshots,
  transcriptBlocks = blocks,
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <RewindDialog
          blocks={transcriptBlocks}
          loadSnapshots={() => Promise.resolve({ snapshots: entries })}
          rewind={rewind}
          onError={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
  // Flush the async loadSnapshots() effect.
  // 非同期の loadSnapshots() を呼ぶ effect の完了（Promise の解決と state 更新）を流し切る。
  await act(async () => {});
}

// 【補足】window に keydown を送るヘルパー。ダイアログのキーボード操作（useListboxKeyboard）は window で受けている。
function press(key: string) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, cancelable: true }),
    );
  });
}

// 【補足】テスト間で DOM と React ルートを片付け、状態が次のテストに漏れないようにする。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('RewindDialog keyboard', () => {
  // 【補足】テキストに "rewind" を含むボタン（巻き戻しを実行する危険ボタン）を探す。
  function rewindButton(): HTMLButtonElement {
    return Array.from(container!.querySelectorAll('button')).find((el) =>
      /rewind/i.test(el.textContent || ''),
    ) as HTMLButtonElement;
  }

  // 【補足】矢印キーではハイライトが動くだけで対象は未確定（ボタンは無効のまま）、Enter で確定してもまだ
  // rewind は呼ばれない（確定とボタン押下の 2 段階）ことを検証する。誤操作で巻き戻さないための設計。
  it('does not confirm a target until Enter — the button stays disabled', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind);

    // Moving the cursor with arrows must not confirm anything yet.
    // 矢印キーでカーソルを動かしただけでは、まだ何も確定してはならない。
    press('ArrowDown');
    press('ArrowUp');
    expect(rewind).not.toHaveBeenCalled();
    expect(rewindButton().disabled).toBe(true);

    // Enter commits the cursor row; it still does not run the rewind itself.
    // Enter でカーソル行が対象として確定するが、巻き戻し自体はまだ実行しない。
    press('Enter');
    expect(rewind).not.toHaveBeenCalled();
    expect(rewindButton().disabled).toBe(false);
  });

  // 【補足】キーボードで確定した行（2 番目）がボタン押下で巻き戻され、rewind に promptId 'p1' が渡ることを検証する。
  it('the button rewinds the snapshot confirmed via keyboard', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind);
    expect(container!.textContent).toContain('#2 second turn');

    // Move cursor to the 2nd snapshot and confirm it with Enter.
    // カーソルを 2 番目のスナップショットへ移し、Enter で確定する。
    press('ArrowDown');
    press('Enter');
    act(() => {
      rewindButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(rewind).toHaveBeenCalledWith('p1');
  });

  // 【補足】スナップショットが 2 番目だけ残っている場合でも、表示位置（一覧の 1 行目）ではなく turnIndex で
  // '#2' と番号付けされ、別ターンのプレビュー文（'first turn'）を誤って表示しないことを検証する。
  it('does not relabel a retained checkpoint as an earlier visible turn', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, [snapshots[1]!]);
    expect(container!.textContent).toContain('#2 second turn');
    expect(container!.textContent).not.toContain('first turn');
    press('Enter');
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p1');
  });

  // 【補足】古いトランスクリプトブロックがメモリから追い出された（evict）状態でも、ターン番号はセッション全体の
  // turnIndex（40 → '#41'）に基づき、読み込み済みブロック数から数え直さないことを検証する。
  it('keeps session turn numbers after earlier transcript blocks are evicted', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, [{ ...snapshots[1]!, turnIndex: 40 }], [blocks[1]!]);
    expect(container!.querySelector('[role="option"]')?.textContent).toContain(
      '#41 second turn',
    );
    press('Enter');
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p1');
  });

  // 【補足】ターン途中で注入されたメッセージ（mid_turn_message_injected）の行があっても、番号が '#3' にずれず
  // チャット表示と同じ '#2' になり、プレビューは通常のユーザーブロックから取ることを検証する。
  it('numbers the checkpoint the way the chat numbers it past an injected row', async () => {
    // The injected row shares the daemon prompt identity; the preview must
    // still come from the ordinary user block.
    //
    // 日本語
    // 注入行はデーモンのプロンプト識別子を共有しているが、プレビューはそれでも通常のユーザーブロックから
    // 取らなければならない。
    const withInjected = [
      blocks[0]!,
      {
        id: 'injected',
        kind: 'user',
        text: 'injected mid turn',
        promptId: 'daemon-B',
        meta: { source: 'mid_turn_message_injected' },
      },
      blocks[1]!,
    ] as unknown as DaemonTranscriptBlock[];
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, [snapshots[1]!], withInjected);
    expect(container!.textContent).toContain('#2 second turn');
    expect(container!.textContent).not.toContain('#3');
  });

  // 【補足】it.each は引数の配列ごとに同じテストを繰り返す（%s に値が入る）。daemonPromptId が欠落している、
  // または複数のスナップショットで重複している場合は、対応するターンを推測せず選択不可（ボタン無効）にし、
  // 欠落時は理由（'no prompt identity'）を表示することを検証する。誤ったターンへの巻き戻しを防ぐため。
  it.each(['missing', 'duplicate'])(
    'refuses a %s association instead of guessing an ordinal',
    async (kind) => {
      const entry = {
        ...snapshots[0]!,
        daemonPromptId: kind === 'missing' ? undefined : 'daemon-A',
      };
      const rewind = vi.fn().mockResolvedValue(undefined);
      await mount(
        rewind,
        kind === 'duplicate'
          ? [entry, { ...entry, promptId: 'duplicate' }]
          : [entry],
      );
      press('Enter');
      expect(rewindButton().disabled).toBe(true);
      expect(rewind).not.toHaveBeenCalled();
      if (kind === 'missing') {
        expect(container!.textContent).toContain('no prompt identity');
      }
    },
  );

  // 【補足】識別子はあるが読み込み済みトランスクリプトに対応ブロックが無い（ページング外の）スナップショットも、
  // 番号（#1）と識別子由来のラベル（'Prompt …'）で表示され、巻き戻し可能であることを検証する。
  it('keeps a turn outside the loaded window rewindable by its identity', async () => {
    // The loaded transcript is a window, not the session: a truncated replay
    // leaves snapshots whose blocks were never paged in. The rewind itself
    // carries only the prompt identity, so those rows stay targetable and keep
    // their snapshot number even without preview text.
    //
    // 日本語
    // 読み込み済みのトランスクリプトはセッション全体ではなく一部の窓にすぎない。切り詰められたリプレイでは、
    // ブロックが一度もページ読み込みされていないスナップショットが残る。巻き戻し自体はプロンプト識別子だけを
    // 送るので、そうした行もプレビュー文が無くても対象として選べ、スナップショットの番号も保持する。
    const entry = { ...snapshots[0]!, daemonPromptId: 'not-paged-in' };
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, [entry]);
    // The snapshot still supplies its number; only the preview falls back to
    // the identity-derived label.
    //
    // 日本語
    // 番号は引き続きスナップショットから得る。プレビューだけが識別子由来のラベルにフォールバックする。
    expect(container!.textContent).toContain('Prompt');
    expect(container!.textContent).toContain('#1');
    press('Enter');
    expect(rewindButton().disabled).toBe(false);
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith(entry.promptId);
  });

  // 【補足】巻き戻し実行中は矢印キーでハイライトが動かないこと（useListboxKeyboard の enabled: false）を、
  // aria-activedescendant（現在ハイライト中の option の id）で検証する。
  it('disables keyboard navigation while a rewind is in flight', async () => {
    // A rewind that never settles keeps isRewinding true.
    // 決して解決しない Promise を返す rewind にすることで、isRewinding を true のまま保つ。
    const rewind = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    await mount(rewind);

    const activeDescendant = () =>
      container!
        .querySelector('[role="listbox"]')!
        .getAttribute('aria-activedescendant');

    press('ArrowDown');
    press('Enter');
    expect(activeDescendant()).toBe('rewind-snapshot-list-opt-1');
    act(() => {
      rewindButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(rewind).toHaveBeenCalledWith('p1');

    // While rewinding, arrows must not move the highlight (enabled: false).
    // 巻き戻し中は、矢印キーでハイライトが動いてはならない（enabled: false）。
    press('ArrowUp');
    expect(activeDescendant()).toBe('rewind-snapshot-list-opt-1');
  });

  // 【補足】rewind が reject（失敗）したとき、エラー文 'boom' をダイアログ内に表示し、ボタンを再度押せる
  // （再試行可能な）状態に戻すことを検証する。
  it('shows an inline error and re-enables the button when rewind fails', async () => {
    const rewind = vi.fn().mockRejectedValue(new Error('boom'));
    await mount(rewind);

    press('ArrowDown');
    press('Enter');
    await act(async () => {
      rewindButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // The failure is visible in-dialog (toasts may be deduplicated upstream)
    // and the user can retry.
    //
    // 日本語
    // 失敗はダイアログ内に表示され（上流のトーストは重複抑止される可能性があるため）、ユーザーは再試行できる。
    expect(container!.textContent).toContain('boom');
    expect(rewindButton().disabled).toBe(false);
  });

  // 【補足】読み込み中はフォーカス可能な要素が無いためフォーカスがダイアログパネルに置かれるが、スナップショット
  // 到着後にリストボックスへフォーカスが移り、すぐキーボード操作できることを検証する。
  it('pulls focus into the listbox once snapshots arrive, if parked on the panel', async () => {
    // Simulate DialogShell's fallback: nothing focusable during loading, so
    // focus sits on the dialog panel.
    //
    // 日本語
    // DialogShell のフォールバック動作を再現する: 読み込み中はフォーカス可能な要素が無いので、
    // フォーカスはダイアログパネル（role="dialog"、tabIndex=-1）に置かれる。
    const panel = document.createElement('div');
    panel.setAttribute('role', 'dialog');
    panel.tabIndex = -1;
    document.body.appendChild(panel);
    panel.focus();
    expect(document.activeElement).toBe(panel);

    await mount(vi.fn().mockResolvedValue(undefined));

    const listbox = container!.querySelector<HTMLElement>('[role="listbox"]');
    expect(document.activeElement).toBe(listbox);
    panel.remove();
  });
});

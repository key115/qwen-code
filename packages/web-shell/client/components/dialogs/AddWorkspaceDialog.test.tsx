// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';

// 【補足】このファイルの役割: AddWorkspaceDialog（Web Shell に新しいワークスペース
// ＝daemon 側のディレクトリや SSH ワークスペース URL を登録するダイアログ）のテスト。
// 主な検証対象:
// 1. ディレクトリピッカー（onPick: daemon ホストのネイティブ/ホスト UI のフォルダ選択）の
//    ライフサイクル — 中断シグナル（AbortSignal）、キャンセル、アンマウント、遅れて届く結果の破棄、
//    ポインター/フォーカス制御、スクロール位置の保存。
// 2. 入力検証（絶対パス必須）、表示名・永続化（persist）オプション、onAdd 失敗時の表示。
// 3. パス補完候補（onSuggest）のリスト表示 — デバウンス、blur タイマーによる閉じ処理、
//    シーケンスカウンターによる古い検索結果の無効化、キーボード操作。
// 呼び出し元: AddWorkspaceDialog はワークスペース追加 UI（App.tsx 等）から開かれる【推測】。
// 【補足】React の act() 環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】上のグローバル設定の後でモジュールを読み込むため、トップレベル await の動的 import を使う。
const { AddWorkspaceDialog } = await import('./AddWorkspaceDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】mount は通常描画、mountStrict は StrictMode（開発時に effect を 2 回実行して副作用の
// 不備をあぶり出すモード）で描画する。
function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

function mountStrict(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StrictMode>
        <I18nProvider language="en">{node}</I18nProvider>
      </StrictMode>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

// The dialog is portaled to document.body, so query the document, not container.
// 日本語
// ダイアログは document.body へポータル描画されるので、container ではなく document から探す。
const input = () =>
  document.querySelector<HTMLInputElement>('#add-workspace-path')!;
const displayNameInput = () =>
  document.querySelector<HTMLInputElement>('#add-workspace-display-name')!;
const alert = () => document.querySelector('[role="alert"]');
const submitButton = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.getAttribute('type') === 'submit',
  )!;
const browseButton = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) =>
      button.textContent === 'Browse…' ||
      button.textContent === 'Choosing directory…',
  )!;

// 【補足】React 管理下の input に値を入れる。prototype の value setter を直接呼んでから input
// イベントを発火する（el.value = x の代入だけでは React が変更を検知しない）。
function typeInto(target: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    setter.call(target, value);
    target.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function type(value: string) {
  typeInto(input(), value);
}

function typeDisplayName(value: string) {
  typeInto(displayNameInput(), value);
}

// 【補足】submit ボタンをクリックしてフォームを送信する。
function submit() {
  act(() => {
    submitButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('AddWorkspaceDialog', () => {
  // 【補足】ディレクトリピッカー（Browse…）のライフサイクルに関するテスト群。
  describe('directory picker lifecycle', () => {
    // 【補足】外から resolve / reject を操作できる Promise（deferred）を作る。ピッカーが
    // 開いたまま（未解決）の状態を作り、任意のタイミングで結果を返すために使う。
    function deferredPick() {
      let resolve!: (path: string | undefined) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<string | undefined>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      return { promise, resolve, reject };
    }

    // 【補足】同じ root にプロップを変えて再描画する。
    function rerender(node: React.ReactNode) {
      act(() => {
        root!.render(<I18nProvider language="en">{node}</I18nProvider>);
      });
    }

    // 【補足】ピッカーに AbortSignal を渡し、選択中は入力と Browse を無効化し、選んだパスは
    // 入力欄に入るだけで、Add を押すまで登録（onAdd）しないことを確認。
    it('passes a signal and fills the path without registering until Add', async () => {
      const pending = deferredPick();
      let signal: AbortSignal | undefined;
      const onPick = vi.fn((opts?: { signal?: AbortSignal }) => {
        signal = opts?.signal;
        return pending.promise;
      });
      const onAdd = vi.fn().mockResolvedValue(undefined);
      mount(
        <AddWorkspaceDialog onClose={vi.fn()} onAdd={onAdd} onPick={onPick} />,
      );

      act(() => browseButton().click());
      expect(input().disabled).toBe(true);
      expect(browseButton().disabled).toBe(true);
      expect(onAdd).not.toHaveBeenCalled();
      await act(async () => pending.resolve('/daemon/project'));

      expect(input().value).toBe('/daemon/project');
      expect(input().disabled).toBe(false);
      expect(onAdd).not.toHaveBeenCalled();
      expect(signal).toBeInstanceOf(AbortSignal);
      await act(async () => submitButton().click());
      expect(onAdd).toHaveBeenCalledExactlyOnceWith('/daemon/project', true);
    });

    // 【補足】既にパスが入っていても、ピッカー保留中は Add を無効にすることを確認。
    it('disables Add while a picker is pending even when a path is already filled', async () => {
      const pending = deferredPick();
      const onAdd = vi.fn().mockResolvedValue(undefined);
      mount(
        <AddWorkspaceDialog
          initialPath="/daemon/original"
          onClose={vi.fn()}
          onAdd={onAdd}
          onPick={() => pending.promise}
        />,
      );

      act(() => browseButton().click());
      expect(submitButton().disabled).toBe(true);
      await act(async () => submitButton().click());
      expect(onAdd).not.toHaveBeenCalled();
      await act(async () => pending.resolve('/daemon/selected'));
      expect(submitButton().disabled).toBe(false);
      await act(async () => submitButton().click());
      expect(onAdd).toHaveBeenCalledExactlyOnceWith('/daemon/selected', true);
    });

    // 【補足】Browse のクリックと同じフレームで送信が起きても、保留中は無視することを確認（state 反映前の競合対策）。
    it('ignores a same-frame form submission while a picker is pending', async () => {
      const pending = deferredPick();
      const onAdd = vi.fn().mockResolvedValue(undefined);
      mount(
        <AddWorkspaceDialog
          initialPath="/daemon/original"
          onClose={vi.fn()}
          onAdd={onAdd}
          onPick={() => pending.promise}
        />,
      );

      await act(async () => {
        browseButton().click();
        input().form!.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      });
      expect(onAdd).not.toHaveBeenCalled();
      await act(async () => pending.resolve('/daemon/selected'));
      await act(async () => submitButton().click());
      expect(onAdd).toHaveBeenCalledExactlyOnceWith('/daemon/selected', true);
    });

    // 【補足】ピッカーが undefined（キャンセル）または AbortError で終わっても、エラーを出さず
    // 元の値のまま使える状態に戻り、次の Browse が動くことを確認。
    it.each(['undefined', 'AbortError'] as const)(
      'keeps the dialog usable after picker cancellation via %s',
      async (outcome) => {
        const onPick = vi
          .fn()
          .mockImplementationOnce(() =>
            outcome === 'undefined'
              ? Promise.resolve(undefined)
              : Promise.reject(new DOMException('Dismissed', 'AbortError')),
          )
          .mockResolvedValue('/daemon/next');
        const onAdd = vi.fn();
        mount(
          <AddWorkspaceDialog
            initialPath="/daemon/original"
            onClose={vi.fn()}
            onAdd={onAdd}
            onPick={onPick}
          />,
        );

        await act(async () => browseButton().click());
        expect(input().value).toBe('/daemon/original');
        expect(input().disabled).toBe(false);
        expect(alert()).toBeNull();
        expect(onAdd).not.toHaveBeenCalled();
        await act(async () => browseButton().click());
        expect(input().value).toBe('/daemon/next');
        expect(onAdd).not.toHaveBeenCalled();
      },
    );

    // 【補足】Cancel ボタンまたは Escape で閉じたら、親がアンマウントする前でもピッカーを中断（abort）し、
    // 遅れて届いた結果を反映しないことを確認。
    it.each(['Cancel', 'Escape'] as const)(
      'aborts the picker when dismissed with %s before the parent unmounts',
      async (dismiss) => {
        const pending = deferredPick();
        let signal: AbortSignal | undefined;
        const onPick = (opts?: { signal?: AbortSignal }) => {
          signal = opts?.signal;
          return pending.promise;
        };
        const onClose = vi.fn();
        const onAdd = vi.fn();
        mount(
          <AddWorkspaceDialog
            initialPath="/daemon/original"
            onClose={onClose}
            onAdd={onAdd}
            onPick={onPick}
          />,
        );
        act(() => browseButton().click());
        act(() => {
          if (dismiss === 'Cancel') {
            Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
              .find((button) => button.textContent === 'Cancel')!
              .click();
          } else {
            document.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Escape',
                bubbles: true,
                cancelable: true,
              }),
            );
          }
        });
        expect(onClose).toHaveBeenCalledOnce();
        await act(async () => pending.resolve('/daemon/late'));
        expect(input().value).toBe('/daemon/original');
        expect(onAdd).not.toHaveBeenCalled();
        expect(signal?.aborted).toBe(true);
      },
    );

    // 【補足】アンマウント時に中断し、遅れて届いた reject（失敗）を未処理のまま残さず消費することを確認。
    it('aborts on unmount and consumes a late rejected result', async () => {
      const pending = deferredPick();
      let signal: AbortSignal | undefined;
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={(opts?: { signal?: AbortSignal }) => {
            signal = opts?.signal;
            return pending.promise;
          }}
        />,
      );
      act(() => browseButton().click());
      act(() => root!.unmount());
      root = null;
      await act(async () => pending.reject(new Error('Late failure')));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(signal?.aborted).toBe(true);
    });

    // 【補足】選択中の接続先（location）や接続（connection＝pickerTarget）が変わったら、
    // 古いピッカーを無効化（abort）し、別のピッカーが保留中に古い結果（成功/失敗）が届いても無視することを確認。
    // 別の daemon で選んだパスを誤って使わないための検証。
    it.each([
      ['location', 'resolve'],
      ['location', 'reject'],
      ['connection', 'resolve'],
      ['connection', 'reject'],
    ] as const)(
      'invalidates a picker on %s change and ignores its late %s while another is pending',
      async (change, outcome) => {
        const oldPick = deferredPick();
        const nextPick = deferredPick();
        const signals: Array<AbortSignal | undefined> = [];
        const onPick = vi.fn((opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return signals.length === 1 ? oldPick.promise : nextPick.promise;
        });
        const onAdd = vi.fn();
        const connection = {};
        const renderDialog = (changed: boolean) => (
          <AddWorkspaceDialog
            initialPath="/daemon/original"
            onClose={vi.fn()}
            onAdd={onAdd}
            onPick={onPick}
            selectedLocation={
              changed && change === 'location' ? 'https://other.example' : ''
            }
            pickerTarget={changed && change === 'connection' ? {} : connection}
          />
        );
        mount(renderDialog(false));
        act(() => browseButton().click());
        rerender(renderDialog(true));
        expect(input().disabled).toBe(false);
        expect(browseButton().disabled).toBe(false);
        act(() => browseButton().click());
        await act(async () => {
          if (outcome === 'resolve') oldPick.resolve('/wrong-daemon/project');
          else oldPick.reject(new Error('Old daemon failed'));
        });
        expect(input().value).toBe('/daemon/original');
        expect(input().disabled).toBe(true);
        expect(browseButton().disabled).toBe(true);
        expect(alert()).toBeNull();
        expect(onAdd).not.toHaveBeenCalled();
        expect(signals[0]?.aborted).toBe(true);
        expect(signals[1]?.aborted).toBe(false);

        await act(async () => nextPick.resolve('/current-daemon/project'));
        expect(input().value).toBe('/current-daemon/project');
        expect(input().disabled).toBe(false);
        expect(onAdd).not.toHaveBeenCalled();
      },
    );

    // 【補足】ホスト UI のピッカー保留中は、「親フォルダ」ボタンや候補リストなど、パスを書き換える他の
    // 経路をロックすることを確認。vi.useFakeTimers() で時間を手動で進めている（最後に必ず戻す）。
    // expect.soft は失敗してもテストを止めずに残りの検証を続ける assert。
    it.each(['parent folder', 'suggestion'] as const)(
      'locks the %s path writer while a host picker is pending',
      async (writer) => {
        vi.useFakeTimers();
        try {
          const pending = deferredPick();
          const onAdd = vi.fn().mockResolvedValue(undefined);
          mount(
            <AddWorkspaceDialog
              browseDirectories
              pickerUsesHostUi
              initialPath="/daemon/original"
              onClose={vi.fn()}
              onAdd={onAdd}
              onPick={() => pending.promise}
              onSuggest={async () => ({
                dir: '/daemon/',
                sep: '/',
                suggestions: [{ name: 'other', path: '/daemon/other' }],
                truncated: false,
              })}
            />,
          );
          await act(async () => vi.advanceTimersByTimeAsync(200));
          expect(
            document.querySelector('[role="option"]')?.textContent,
          ).toContain('other');
          await act(async () => browseButton().click());
          expect(document.body.style.pointerEvents).toBe('');
          if (writer === 'parent folder') {
            const parent = document.querySelector<HTMLButtonElement>(
              'button[aria-label="Parent folder"]',
            )!;
            act(() => parent.click());
            expect.soft(parent.disabled).toBe(true);
          } else {
            const option = document.querySelector('[role="option"]');
            if (option) {
              act(() =>
                option.dispatchEvent(
                  new MouseEvent('mousedown', {
                    bubbles: true,
                    cancelable: true,
                  }),
                ),
              );
            }
            expect.soft(document.querySelector('[role="listbox"]')).toBeNull();
          }
          expect.soft(input().value).toBe('/daemon/original');
          expect(document.querySelector('[role="status"]')).toBeNull();
          expect(submitButton().disabled).toBe(true);
          expect(onAdd).not.toHaveBeenCalled();

          await act(async () => pending.resolve('/daemon/original'));
          expect.soft(input().value).toBe('/daemon/original');
          expect(document.activeElement).toBe(browseButton());
          expect(document.activeElement).not.toBe(input());
          expect(
            document.querySelector<HTMLButtonElement>(
              'button[aria-label="Parent folder"]',
            )!.disabled,
          ).toBe(false);
          await act(async () => submitButton().click());
          expect(onAdd).toHaveBeenCalledExactlyOnceWith(
            '/daemon/original',
            true,
          );
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】host / native ピッカー × 結果 4 通り。結果がキャンセル・同じパス・エラーのときだけ
    // フォルダ候補リストのスクロール位置（180）を復元し、新しいパスのときは 0 に戻すことを確認。
    it.each(
      (['host', 'native'] as const).flatMap((picker) =>
        (['cancel', 'same path', 'new path', 'error'] as const).map(
          (outcome) => [picker, outcome] as const,
        ),
      ),
    )(
      'preserves only the unchanged folder list scroll after a %s picker returns %s',
      async (picker, outcome) => {
        vi.useFakeTimers();
        try {
          const pending = deferredPick();
          const onAdd = vi.fn();
          mount(
            <AddWorkspaceDialog
              browseDirectories
              pickerUsesHostUi={picker === 'host'}
              initialPath="/daemon/original"
              onClose={vi.fn()}
              onAdd={onAdd}
              onPick={() => pending.promise}
              onSuggest={async (path) => ({
                dir: path,
                sep: '/',
                suggestions: Array.from({ length: 24 }, (_, index) => ({
                  name: `folder-${index}`,
                  path: `${path}/folder-${index}`,
                })),
                truncated: false,
              })}
            />,
          );
          const list = () =>
            document.querySelector<HTMLUListElement>('[role="listbox"]')!;
          await act(async () => vi.advanceTimersByTimeAsync(200));
          expect(list().children).toHaveLength(24);
          list().scrollTop = 180;
          await act(async () => browseButton().click());
          expect(list()).toBeNull();
          expect(input().getAttribute('aria-expanded')).toBe('false');
          expect(input().hasAttribute('aria-controls')).toBe(false);

          await act(async () => {
            if (outcome === 'error') pending.reject(new Error('picker failed'));
            else
              pending.resolve(
                outcome === 'cancel'
                  ? undefined
                  : outcome === 'same path'
                    ? '/daemon/original'
                    : '/daemon/selected',
              );
          });
          await act(async () => vi.advanceTimersByTimeAsync(200));
          expect(list().children).toHaveLength(24);
          expect(list().scrollTop).toBe(outcome === 'new path' ? 0 : 180);
          expect(input().value).toBe(
            outcome === 'new path' ? '/daemon/selected' : '/daemon/original',
          );
          expect(onAdd).not.toHaveBeenCalled();

          // Navigating later must not reuse the picker snapshot for new results.
          // 日本語
          // 後で別のパスへ移動したときに、新しい結果へピッカー前のスナップショット（スクロール位置）を流用してはならない。
          type('/daemon/another');
          await act(async () => vi.advanceTimersByTimeAsync(200));
          expect(list().children).toHaveLength(24);
          expect(list().scrollTop).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】同じ pickerTarget のまま onPick がインライン関数として再生成されても（再描画のたびに
    // 新しい関数になる）、実行中のピッカーを中断しないことを確認。
    it('keeps an invocation alive across inline callback rerenders on the same target', async () => {
      const pending = deferredPick();
      let signal: AbortSignal | undefined;
      const onAdd = vi.fn();
      const target = {};
      const renderDialog = (
        onPick: (opts?: {
          signal?: AbortSignal;
        }) => Promise<string | undefined>,
      ) => (
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={onAdd}
          onPick={onPick}
          pickerTarget={target}
        />
      );
      mount(
        renderDialog((opts) => {
          signal = opts?.signal;
          return pending.promise;
        }),
      );
      act(() => browseButton().click());
      const nextPicker = vi.fn().mockResolvedValue('/daemon/second');
      rerender(renderDialog(nextPicker));
      expect(input().disabled).toBe(true);
      expect(signal?.aborted).toBe(false);
      await act(async () => pending.resolve('/daemon/first'));
      expect(input().value).toBe('/daemon/first');
      expect(nextPicker).not.toHaveBeenCalled();
      await act(async () => browseButton().click());
      expect(input().value).toBe('/daemon/second');
      expect(onAdd).not.toHaveBeenCalled();
    });

    // 【補足】Radix のモーダルは body に pointer-events: none を付ける。ホスト UI ピッカーの間だけ
    // それを外し（ホスト側 UI を操作できるように）、終わったら元に戻すことを確認。
    it.each([
      ['host', 'resolve'],
      ['host', 'cancel'],
      ['native', 'resolve'],
      ['native', 'cancel'],
    ] as const)(
      'keeps the %s picker pointer boundary correct through %s',
      async (picker, outcome) => {
        const pending = deferredPick();
        mount(
          <AddWorkspaceDialog
            onClose={vi.fn()}
            onAdd={vi.fn()}
            onPick={() => pending.promise}
            pickerUsesHostUi={picker === 'host'}
          />,
        );
        expect(document.body.style.pointerEvents).toBe('none');

        await act(async () => browseButton().click());
        expect(document.body.style.pointerEvents).toBe(
          picker === 'host' ? '' : 'none',
        );
        await act(async () =>
          pending.resolve(outcome === 'resolve' ? '/daemon/picked' : undefined),
        );
        expect(document.body.style.pointerEvents).toBe('none');
        expect(input().value).toBe(
          outcome === 'resolve' ? '/daemon/picked' : '',
        );
      },
    );

    // 【補足】ホストピッカーがフォーカスを取らない場合は、処理中（aria-busy）のパネルにフォーカスを置き、
    // 終わったら Browse ボタンにフォーカスを戻すことを確認。
    it('parks unclaimed host-picker focus on the busy panel and restores Browse after settling', async () => {
      const pending = deferredPick();
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={() => pending.promise}
          pickerUsesHostUi
        />,
      );

      await act(async () => {
        browseButton().focus();
        browseButton().click();
      });
      const pendingPanel = document.querySelector('[data-web-shell-dialog]')!;
      expect.soft(document.activeElement).toBe(pendingPanel);
      expect.soft(pendingPanel.getAttribute('aria-busy')).toBe('true');
      expect(browseButton().textContent).toBe('Choosing directory…');
      await act(async () => pending.resolve('/daemon/picked'));
      const settledPanel = document.querySelector('[data-web-shell-dialog]')!;
      expect(settledPanel.getAttribute('aria-busy')).not.toBe('true');
      expect(document.activeElement).toBe(browseButton());
      expect(input().value).toBe('/daemon/picked');
    });

    // 【補足】ピッカーの前後でダイアログのスクロール位置を保ち、フォーカスを先頭のフィールドではなく Browse に戻すことを確認。
    it.each(['plain', 'service selector'] as const)(
      'preserves the %s dialog scroll position and restores Browse instead of its first field',
      async (configuration) => {
        const pending = deferredPick();
        mount(
          <AddWorkspaceDialog
            initialPath="/daemon/original"
            displayNameEnabled
            executionMode={
              configuration === 'service selector' ? 'daemon' : undefined
            }
            onExecutionModeChange={
              configuration === 'service selector' ? vi.fn() : undefined
            }
            onClose={vi.fn()}
            onAdd={vi.fn()}
            onPick={() => pending.promise}
            pickerUsesHostUi
          />,
        );
        input().form!.parentElement!.scrollTop = 120;
        await act(async () => {
          browseButton().focus();
          browseButton().click();
        });
        expect.soft(input().form!.parentElement!.scrollTop).toBe(120);
        await act(async () => pending.resolve('/daemon/picked'));
        expect.soft(input().form!.parentElement!.scrollTop).toBe(120);
        expect(document.activeElement).toBe(browseButton());
        expect(document.activeElement).not.toBe(input());
        expect(input().value).toBe('/daemon/picked');
      },
    );

    // 【補足】ホストピッカーが受け渡し中にフォーカスを取った場合は、それを奪い返さず、ダイアログも閉じないことを確認。
    it('leaves focus with a host picker that claims it during the handoff', async () => {
      const pending = deferredPick();
      const onClose = vi.fn();
      function HostPicker() {
        const [open, setOpen] = useState(false);
        return (
          <>
            {open && <input id="host-picker-focus" autoFocus />}
            <AddWorkspaceDialog
              onClose={onClose}
              onAdd={vi.fn()}
              pickerUsesHostUi
              onPick={() => {
                setOpen(true);
                return pending.promise;
              }}
            />
          </>
        );
      }
      mount(<HostPicker />);

      await act(async () => browseButton().click());
      const hostInput =
        document.querySelector<HTMLInputElement>('#host-picker-focus')!;
      expect(document.activeElement).toBe(hostInput);
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => pending.resolve(undefined));
    });

    // 【補足】ホストピッカーがダイアログ外で pointerdown や focus を受けても、「外側クリック」として
    // ダイアログを閉じたりピッカーを中断したりしないことを確認。
    it('does not dismiss Add Workspace when the host picker receives outside pointer and focus events', async () => {
      const pending = deferredPick();
      const onClose = vi.fn();
      let signal: AbortSignal | undefined;
      mount(
        <>
          <input id="host-picker-outside" />
          <AddWorkspaceDialog
            onClose={onClose}
            onAdd={vi.fn()}
            pickerUsesHostUi
            onPick={(opts) => {
              signal = opts?.signal;
              return pending.promise;
            }}
          />
        </>,
      );
      await act(async () => browseButton().click());
      const hostInput = document.querySelector<HTMLInputElement>(
        '#host-picker-outside',
      )!;
      act(() => {
        hostInput.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true }),
        );
        hostInput.focus();
      });
      expect(document.activeElement).toBe(hostInput);
      expect(onClose).not.toHaveBeenCalled();
      expect(signal?.aborted).toBe(false);
      await act(async () => pending.resolve('/daemon/picked'));
      expect(input().value).toBe('/daemon/picked');
    });

    // 【補足】同じフレームで Browse が 2 回押されたら、古い呼び出しを中断して置き換え、
    // その結果が来ても新しい呼び出しの処理中状態を解除しないことを確認。
    it('replaces a same-frame invocation and ignores its result without releasing the new busy state', async () => {
      const oldPick = deferredPick();
      const nextPick = deferredPick();
      const signals: Array<AbortSignal | undefined> = [];
      const onPick = vi.fn((opts?: { signal?: AbortSignal }) => {
        signals.push(opts?.signal);
        return signals.length === 1 ? oldPick.promise : nextPick.promise;
      });
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
        />,
      );
      act(() => {
        browseButton().click();
        browseButton().click();
      });
      expect(onPick).toHaveBeenCalledTimes(2);
      await act(async () => oldPick.resolve('/daemon/stale'));
      expect(input().value).toBe('');
      expect(input().disabled).toBe(true);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);
      await act(async () => nextPick.resolve('/daemon/current'));
      expect(input().value).toBe('/daemon/current');
      expect(input().disabled).toBe(false);
    });
  });

  // 【補足】実行サービス（Local (daemon) / Managed）の選択肢を出し、選択を変えても送信はせず
  // onExecutionModeChange だけを呼ぶことを確認。
  it('offers the owning service before directory registration without submitting on a mode change', async () => {
    const onAdd = vi.fn();
    const onExecutionModeChange = vi.fn();
    mount(
      <AddWorkspaceDialog
        executionMode="daemon"
        onExecutionModeChange={onExecutionModeChange}
        onClose={vi.fn()}
        onAdd={onAdd}
      />,
    );
    const trigger = [
      ...document.querySelectorAll<HTMLElement>('[role="combobox"]'),
    ].find((item) => item.textContent?.includes('Local (daemon)'))!;
    await act(async () => trigger.click());
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((item) => item.textContent === 'Managed (Managed Agent)')!;
    await act(async () => option.click());
    expect(onExecutionModeChange).toHaveBeenCalledExactlyOnceWith('managed');
    expect(onAdd).not.toHaveBeenCalled();
  });

  // 【補足】ローカルディレクトリの登録中は実行サービスの選択をロックすることを確認。
  it('locks execution choice while a local directory is being registered', async () => {
    let resolve: () => void = () => {};
    const onAdd = vi.fn(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    mount(
      <AddWorkspaceDialog
        executionMode="daemon"
        onExecutionModeChange={vi.fn()}
        initialPath="/projects/example"
        onClose={vi.fn()}
        onAdd={onAdd}
      />,
    );
    submit();
    const trigger = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="combobox"]'),
    ].find((item) => item.textContent?.includes('Local (daemon)'))!;
    expect(trigger.disabled).toBe(true);
    await act(async () => resolve());
  });
  // 【補足】開いたときにパス入力にフォーカスがあることを確認。
  it('focuses the path input when opened', () => {
    mount(<AddWorkspaceDialog onClose={vi.fn()} onAdd={vi.fn()} />);

    expect(document.activeElement).toBe(input());
  });

  // 【補足】ホストがディレクトリを選べない（onPick なし）ときは Browse… を描画しないことを確認。
  it('renders no Browse… button when the host cannot pick a directory', () => {
    // #9406 R1-7: every other browseButton() call site passes onPick, and
    // App.test.tsx mocks this dialog out entirely, so nothing observed the
    // `{onPick && (` guard — turning it into an unconditional render shipped
    // green. On a headless daemon host that puts back the dead affordance
    // this PR exists to remove: a Browse… button whose handler returns
    // immediately.
    // 日本語
    // #9406 R1-7: 他の browseButton() の呼び出し箇所はすべて onPick を渡しており、App.test.tsx は
    // このダイアログを丸ごとモックしているため、`{onPick && (` のガードを観測するテストが無かった —
    // それを無条件描画に変えてもテストは green のまま出荷された。ヘッドレスな daemon ホストでは、
    // この PR が取り除こうとした「押しても即座に何もせず戻る Browse… ボタン」という死んだ導線が復活してしまう。
    mount(<AddWorkspaceDialog onClose={vi.fn()} onAdd={vi.fn()} />);

    expect(browseButton()).toBeUndefined();
  });

  // 【補足】ホストがディレクトリを選べるときは Browse… を描画することを確認。
  it('renders the Browse… button when the host can pick a directory', () => {
    mount(
      <AddWorkspaceDialog onClose={vi.fn()} onAdd={vi.fn()} onPick={vi.fn()} />,
    );

    expect(browseButton()).toBeDefined();
  });

  // 【補足】daemon が表示名に対応していない場合は表示名フィールドを隠すことを確認。
  it('hides the display name field unless the daemon supports it', () => {
    mount(<AddWorkspaceDialog onClose={vi.fn()} onAdd={vi.fn()} />);

    expect(document.querySelector('#add-workspace-display-name')).toBeNull();
  });

  // 【補足】初期状態では入力がヒントだけに関連付けられ、エラー表示が無いことを確認。
  it('describes the input with the hint and no error initially', () => {
    mount(<AddWorkspaceDialog onClose={vi.fn()} onAdd={vi.fn()} />);
    // Hint is always associated; error id is only added once an error exists so
    // aria-describedby never points at a missing node.
    // 日本語
    // ヒントは常に関連付ける。エラーの id はエラーが存在してから追加するので、
    // aria-describedby が存在しない要素を指すことはない。
    expect(input().getAttribute('aria-describedby')).toBe('add-workspace-hint');
    expect(input().getAttribute('aria-invalid')).toBeNull();
    expect(alert()).toBeNull();
  });

  // 【補足】絶対パスでない入力はアクセシブルなエラー（role="alert"・aria-invalid）で拒否し、onAdd を呼ばないことを確認。
  it('rejects a non-absolute path with an accessible error and does not call onAdd', () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    mount(<AddWorkspaceDialog onClose={vi.fn()} onAdd={onAdd} />);

    type('relative/path');
    submit();

    const err = alert();
    expect(err?.textContent).toBe(
      'Enter an absolute path or an SSH workspace URL.',
    );
    expect(input().getAttribute('aria-invalid')).toBe('true');
    expect(input().getAttribute('aria-describedby')).toBe(
      'add-workspace-error add-workspace-hint',
    );
    expect(onAdd).not.toHaveBeenCalled();

    // Editing the field clears the error.
    // 日本語
    // フィールドを編集するとエラーが消える。
    type('/absolute/path');
    expect(alert()).toBeNull();
    expect(input().getAttribute('aria-invalid')).toBeNull();
  });

  // 【補足】前後の空白を除いた絶対パスを送信し、成功したら閉じることを確認。onAdd の第 2 引数 true は永続化（persist）。
  it('submits a trimmed absolute path and closes on success', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    mount(<AddWorkspaceDialog onClose={onClose} onAdd={onAdd} />);

    type('  /abs/project  ');
    submit();
    // Let the awaited onAdd resolve.
    // 日本語
    // await している onAdd が解決するのを待つ。
    await act(async () => {
      await Promise.resolve();
    });

    expect(onAdd).toHaveBeenCalledWith('/abs/project', true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】任意の表示名も前後空白を除いて送信し、最大長 256 とヒントの関連付けがあることを確認。
  it('submits an optional trimmed display name', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    mount(
      <AddWorkspaceDialog onClose={onClose} onAdd={onAdd} displayNameEnabled />,
    );

    expect(displayNameInput().maxLength).toBe(256);
    expect(displayNameInput().getAttribute('aria-describedby')).toBe(
      'add-workspace-display-name-hint',
    );
    type('/abs/project');
    typeDisplayName('  Payments API  ');
    submit();
    await act(async () => {
      await Promise.resolve();
    });

    expect(onAdd).toHaveBeenCalledWith('/abs/project', true, 'Payments API');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】永続化スイッチをオフにすると persist=false で送信することを確認。
  it('submits a display name with persist=false', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    mount(
      <AddWorkspaceDialog onClose={onClose} onAdd={onAdd} displayNameEnabled />,
    );

    // Toggle the persist switch off (Radix renders it as a button[role="switch"]).
    // 日本語
    // 永続化スイッチをオフにする（Radix はこれを button[role="switch"] として描画する）。
    const sw = document.querySelector<HTMLButtonElement>(
      '#add-workspace-persist',
    )!;
    act(() => {
      sw.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    type('/abs/project');
    typeDisplayName('Local workspace');
    submit();
    await act(async () => {
      await Promise.resolve();
    });

    expect(onAdd).toHaveBeenCalledWith(
      '/abs/project',
      false,
      'Local workspace',
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】永続化に対応していない場合はスイッチを隠し、常に false で送信することを確認。
  it('hides persistence and always submits false when unsupported', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={onAdd}
        persistenceSupported={false}
      />,
    );

    expect(document.querySelector('[role="switch"]')).toBeNull();
    type('/abs/project');
    submit();
    await act(async () => {
      await Promise.resolve();
    });

    expect(onAdd).toHaveBeenCalledWith('/abs/project', false);
  });

  // 【補足】onAdd が失敗したら、インラインのエラーとして表示し、ダイアログは開いたままにすることを確認。
  it('surfaces an onAdd failure as an inline error and stays open', async () => {
    const onAdd = vi.fn().mockRejectedValue(new Error('daemon unreachable'));
    const onClose = vi.fn();
    mount(<AddWorkspaceDialog onClose={onClose} onAdd={onAdd} />);

    type('/abs/project');
    submit();
    await act(async () => {
      await Promise.resolve();
    });

    expect(alert()?.textContent).toBe('daemon unreachable');
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】Windows 形式の絶対パス（C:\...）も受け付けることを確認。
  it('accepts a Windows-style absolute path', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    mount(<AddWorkspaceDialog onClose={onClose} onAdd={onAdd} />);

    type('C:\\Users\\me\\project');
    submit();
    await act(async () => {
      await Promise.resolve();
    });

    expect(onAdd).toHaveBeenCalledWith('C:\\Users\\me\\project', true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(alert()).toBeNull();
  });

  // 【補足】onAdd が Error 以外の値で reject した場合は、汎用のエラーメッセージにフォールバックすることを確認。
  it('falls back to the generic error when onAdd rejects with a non-Error', async () => {
    const onAdd = vi.fn().mockRejectedValue('boom');
    const onClose = vi.fn();
    mount(<AddWorkspaceDialog onClose={onClose} onAdd={onAdd} />);

    type('/abs/project');
    submit();
    await act(async () => {
      await Promise.resolve();
    });

    expect(alert()?.textContent).toBe('Failed to add workspace');
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】パス補完（autocomplete）と daemon 上のフォルダブラウザのテスト群。onSuggest は
  // 入力中のパス接頭辞に対する候補ディレクトリを daemon から取得する関数。
  // beforeEach で偽タイマー（fake timers）に切り替え、デバウンスや blur タイマーを手動で進める。
  describe('path autocomplete', () => {
    // 【補足】onSuggest の応答例。dir は検索した親ディレクトリ、sep は区切り文字、truncated は件数上限で切られたか。
    const SUGGESTIONS = {
      dir: '/home/me',
      sep: '/',
      suggestions: [
        { name: 'code', path: '/home/me/code' },
        { name: 'coding-katas', path: '/home/me/coding-katas' },
      ],
      truncated: false,
    };
    // 【補足】listbox / options: 候補リストの取得。keydown: 入力欄へのキー送信。
    // settle: 偽タイマーを 200ms 進めてデバウンスと非同期取得を完了させる。
    const listbox = () => document.querySelector('[role="listbox"]');
    const options = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    const keydown = (key: string) => {
      act(() => {
        input().dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    };
    const settle = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // 【補足】SSH ワークスペース URL を入力した場合はローカルのフォルダ候補を取得・表示せず、
    // Enter を抑止しないのでフォームがそのまま送信され、前後空白を除いた URL で onAdd されることを確認。
    it('submits an SSH URL with Enter without browsing the local filesystem', async () => {
      const onAdd = vi.fn().mockResolvedValue(undefined);
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={onAdd}
          onSuggest={onSuggest}
          browseDirectories
          initialPath="/local/"
        />,
      );
      await settle();
      expect(onSuggest).toHaveBeenCalledWith('/local/');
      expect(
        document.querySelector('button[aria-label="Parent folder"]'),
      ).not.toBeNull();
      expect(document.body.textContent).toContain('ssh://');
      onSuggest.mockClear();
      const url = 'ssh://alice@build-box:2222/srv/project';
      type(`  ${url}  `);
      await settle();
      expect(onSuggest).not.toHaveBeenCalled();
      expect(
        document.querySelector('button[aria-label="Parent folder"]'),
      ).toBeNull();
      const enter = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        input().dispatchEvent(enter);
      });
      expect(enter.defaultPrevented).toBe(false);
      expect(input().value.trim()).toBe(url);
      await act(async () => {
        input().form!.requestSubmit();
      });
      expect(onAdd).toHaveBeenCalledWith(url, true);
    });

    // 【補足】browseDirectories 指定時はリモートのフォルダブラウザを常時表示し、フォルダの取得元（location）と
    // 案内文、「Add this folder」ボタンを出し、blur しても閉じないことを確認。
    it('renders a persistent remote directory browser', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          browseDirectories
          initialPath="/home/me/"
          locations={[
            {
              origin: 'http://localhost',
              label: 'This computer',
              remote: false,
            },
            {
              origin: 'https://remote.example:4170',
              label: 'remote.example:4170',
              remote: true,
            },
          ]}
          selectedLocation="https://remote.example:4170"
          onLocationChange={vi.fn()}
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      await settle();

      expect(input().value).toBe('/home/me/');
      expect(listbox()).not.toBeNull();
      expect(document.body.textContent).toContain('Folder source');
      expect(document.body.textContent).toContain('remote.example:4170');
      expect(document.body.textContent).toContain(
        'Choose a folder below, or type an absolute path.',
      );
      expect(submitButton().textContent).toBe('Add this folder');

      act(() => input().blur());
      expect(listbox()).not.toBeNull();
    });

    // 【補足】ブラウザ内の選択欄からフォルダの取得元を切り替えると onLocationChange が呼ばれることを確認。
    it('switches the folder source from inside the browser', async () => {
      const onLocationChange = vi.fn();
      mount(
        <AddWorkspaceDialog
          browseDirectories
          initialPath="/home/me/"
          locations={[
            {
              origin: 'http://localhost',
              label: 'This computer',
              remote: false,
            },
            {
              origin: 'https://remote.example:4170',
              label: 'remote.example:4170',
              remote: true,
            },
          ]}
          selectedLocation="http://localhost"
          onLocationChange={onLocationChange}
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={vi.fn().mockResolvedValue(SUGGESTIONS)}
        />,
      );

      act(() => {
        document
          .querySelector<HTMLButtonElement>(
            'button[aria-labelledby="workspace-location-label"]',
          )!
          .click();
      });
      const remote = Array.from(
        document.querySelectorAll<HTMLElement>('[role="option"]'),
      ).find((option) => option.textContent === 'remote.example:4170');
      act(() => remote!.click());

      expect(onLocationChange).toHaveBeenCalledWith(
        'https://remote.example:4170',
      );
    });

    // 【補足】「親フォルダ」ボタンは送信せず、パスを 1 階層上に移すだけであることを確認。
    it('navigates to the parent directory without submitting', async () => {
      const onAdd = vi.fn();
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          browseDirectories
          initialPath="/home/me/code/"
          onClose={vi.fn()}
          onAdd={onAdd}
          onSuggest={onSuggest}
        />,
      );

      act(() => {
        document
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Parent folder"]',
          )!
          .click();
      });

      expect(input().value).toBe('/home/me/');
      expect(onAdd).not.toHaveBeenCalled();
    });

    // 【補足】ブラウザモードでは Enter で登録せず、入力したディレクトリを開く（末尾に区切り文字を付ける）ことを確認。
    it('opens the typed directory on Enter instead of registering it', async () => {
      const onAdd = vi.fn();
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          browseDirectories
          initialPath="/home/me"
          onClose={vi.fn()}
          onAdd={onAdd}
          onSuggest={onSuggest}
        />,
      );

      act(() => {
        input().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });

      expect(input().value).toBe('/home/me/');
      expect(onAdd).not.toHaveBeenCalled();
    });

    // 【補足】パスが変わったら、古いリモート候補をすぐに隠すことを確認（別ディレクトリの候補を見せない）。
    it('hides stale remote suggestions as soon as the path changes', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          browseDirectories
          initialPath="/home/me/"
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      await settle();
      expect(listbox()).not.toBeNull();

      type('/other/');
      expect(listbox()).toBeNull();
    });

    // 【補足】リモートのディレクトリ取得が失敗したらエラーを表示することを確認。
    it('reports a failed remote directory lookup', async () => {
      const onSuggest = vi.fn().mockRejectedValue(new Error('offline'));
      mount(
        <AddWorkspaceDialog
          browseDirectories
          initialPath="/home/me/"
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      await settle();

      expect(alert()?.textContent).toContain('Could not read folders');
    });

    // 【補足】絶対パスの接頭辞に対する候補取得はデバウンスされ、待機後にディレクトリ一覧（末尾 /）が表示され
    // aria-expanded="true" になることを確認。
    it('debounces a suggestion fetch for an absolute prefix and lists directories', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      expect(onSuggest).not.toHaveBeenCalled(); // debounce window （デバウンス待機中）
      await settle();

      expect(onSuggest).toHaveBeenCalledWith('/home/me/co');
      expect(listbox()).not.toBeNull();
      expect(options().map((o) => o.textContent)).toEqual([
        'code/',
        'coding-katas/',
      ]);
      expect(input().getAttribute('aria-expanded')).toBe('true');
    });

    // 【補足】システムのピッカーで選んだ絶対パスを入力欄に入れ、フォーカスを入力欄に移さず、候補リストも開かないことを確認。
    it('opens the system picker and fills the selected absolute path', async () => {
      const onPick = vi.fn().mockResolvedValue('/Users/me/code');
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
          onSuggest={onSuggest}
        />,
      );

      await act(async () => {
        browseButton().click();
        await Promise.resolve();
      });

      expect(onPick).toHaveBeenCalledTimes(1);
      expect(input().value).toBe('/Users/me/code');
      expect(document.activeElement).not.toBe(input());
      await settle();
      expect(listbox()).toBeNull();
    });

    // 【補足】blur した後に取得が完了しても候補リストを開かないことを確認。
    it('keeps suggestions closed when a lookup finishes after blur', async () => {
      let resolveSuggestions!: (value: typeof SUGGESTIONS) => void;
      const onSuggest = vi.fn(
        () =>
          new Promise<typeof SUGGESTIONS>((resolve) => {
            resolveSuggestions = resolve;
          }),
      );
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      act(() => input().blur());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        resolveSuggestions(SUGGESTIONS);
        await Promise.resolve();
      });

      expect(listbox()).toBeNull();
    });

    // 【補足】入力欄が blur すると（blur タイマー経過後に）候補リストが閉じることを確認。
    it('closes the suggestion list when the input blurs', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      expect(listbox()).not.toBeNull();

      act(() => input().blur());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(listbox()).toBeNull();
    });

    // 【補足】blur 後、タイマーが発火する前にフォーカスが戻ったら、保留中の閉じ処理を取り消すことを確認。
    it('cancels the pending blur dismiss when focus returns to the input', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      expect(listbox()).not.toBeNull();

      act(() => input().blur());
      act(() => input().focus());
      // Cross the blur timer's deadline: a still-pending timer would close
      // the list and invalidate in-flight lookups via the sequence counter.
      // 日本語
      // blur タイマーの期限を越える: タイマーがまだ保留されていれば、リストを閉じ、
      // シーケンスカウンター（sequence counter）経由で進行中の検索を無効化してしまう。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(listbox()).not.toBeNull();

      type('/home/me/cod');
      await settle();
      expect(listbox()).not.toBeNull();
    });

    // 【補足】blur の待機時間内に blur→focus→blur を繰り返しても、タイマーが重複せず、最初の編集で候補が開くことを確認。
    it('opens suggestions on the first edit after a re-blur within the blur window', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      act(() => input().blur());
      act(() => input().focus());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });
      // Second blur while the first blur timer is still pending: it must
      // cancel that timer rather than stack a second one on top of it.
      // 日本語
      // 最初の blur タイマーがまだ保留中のうちに 2 回目の blur: そのタイマーを取り消さなければならず、
      // 2 つ目のタイマーを上に積み重ねてはならない。
      act(() => input().blur());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      act(() => input().focus());
      // Cross the first timer's original deadline: an uncancelled timer
      // would have bumped the sequence counter by now.
      // 日本語
      // 最初のタイマーの本来の期限を越える: 取り消されていないタイマーがあれば、この時点までに
      // シーケンスカウンターを進めてしまっているはずだ。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });

      type('/home/me/co');
      await settle();

      expect(listbox()).not.toBeNull();
    });

    // 【補足】blur による閉じ処理が発火した後でも、戻って最初に編集したときに候補が再び開くことを確認。
    it('opens suggestions on the first edit after the blur dismiss fired', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      expect(listbox()).not.toBeNull();

      // Stay blurred past the dismiss window so the timer fires.
      // 日本語
      // 閉じ処理の待機時間を越えて blur したままにし、タイマーを発火させる。
      act(() => input().blur());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(listbox()).toBeNull();

      // Returning and editing must reopen the list on the first edit.
      // 日本語
      // 戻ってきて編集したら、最初の編集でリストを再び開かなければならない。
      act(() => input().focus());
      type('/home/me/cod');
      await settle();

      expect(listbox()).not.toBeNull();
    });

    // 【補足】blur 前に始まった検索が、再フォーカス後に完了しても（編集なしに）候補リストを開かないことを確認。
    it('keeps suggestions closed when a pre-blur lookup resolves after refocus', async () => {
      let resolveSuggestions!: (value: typeof SUGGESTIONS) => void;
      const onSuggest = vi.fn(
        () =>
          new Promise<typeof SUGGESTIONS>((resolve) => {
            resolveSuggestions = resolve;
          }),
      );
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      // Let the debounce fire so the lookup is in flight, then blur past the
      // dismiss window so the timer fires while the lookup is pending.
      // 日本語
      // デバウンスを発火させて検索を進行中にし、その後、閉じ処理の待機時間を越えて blur して、
      // 検索が保留中のうちにタイマーを発火させる。
      await settle();
      act(() => input().blur());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      // Refocus before the stale lookup resolves: the dismiss must
      // invalidate it, not let it pop the list open with zero edits.
      // 日本語
      // 古い検索が完了する前に再フォーカスする: 閉じ処理はその検索を無効化しなければならず、
      // 編集ゼロのままリストを開かせてはならない。
      act(() => input().focus());
      await act(async () => {
        resolveSuggestions(SUGGESTIONS);
        await Promise.resolve();
      });

      expect(listbox()).toBeNull();
    });

    // 【補足】blur による閉じ処理で古い候補を捨てるので、再フォーカスや ArrowDown で古い候補が再表示されないことを確認。
    it('drops stale suggestions on blur dismiss so refocus cannot reopen them', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      expect(listbox()).not.toBeNull();

      // Blur past the dismiss window while the second lookup is still
      // debounced: the timer invalidates it, so it never refreshes the
      // stale entries from the first prefix.
      // 日本語
      // 2 回目の検索がまだデバウンス待ちの間に、閉じ処理の待機時間を越えて blur する: タイマーがそれを
      // 無効化するので、最初の接頭辞で得た古い候補がその結果で更新されることはない。
      type('/home/me/cod');
      act(() => input().blur());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });

      // Refocusing without editing must not reopen the stale entries.
      // 日本語
      // 編集せずに再フォーカスしても、古い候補を再表示してはならない。
      act(() => input().focus());
      keydown('ArrowDown');

      expect(listbox()).toBeNull();
    });

    // 【補足】Shadow DOM 内のポータルルートに描画された場合でも、フォーカス中の入力に対して候補が開くことを確認
    // （Web Shell が他ページへ埋め込まれるケース）。
    it('opens suggestions for a focused input in a shadow-DOM portal root', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      const host = document.createElement('div');
      document.body.append(host);
      container = host;
      const shadowRoot = host.attachShadow({ mode: 'open' });
      const portalRoot = document.createElement('div');
      shadowRoot.append(portalRoot);
      const dialogContainer = document.createElement('div');
      shadowRoot.append(dialogContainer);
      root = createRoot(dialogContainer);
      act(() => {
        root!.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <I18nProvider language="en">
              <AddWorkspaceDialog
                onClose={vi.fn()}
                onAdd={vi.fn()}
                onSuggest={onSuggest}
              />
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });

      const shadowInput = shadowRoot.querySelector<HTMLInputElement>(
        '#add-workspace-path',
      )!;
      // document.activeElement retargets to the shadow host in this mode.
      // 日本語
      // このモードでは document.activeElement は shadow host に付け替えられる（retarget）。
      expect(shadowRoot.activeElement).toBe(shadowInput);
      expect(document.activeElement).toBe(host);

      typeInto(shadowInput, '/home/me/co');
      await settle();

      expect(shadowRoot.querySelector('[role="listbox"]')).not.toBeNull();
    });

    // 【補足】システムピッカーがキャンセルされたらパスを変えないことを確認。
    it('leaves the path unchanged when the system picker is cancelled', async () => {
      const onPick = vi.fn().mockResolvedValue(undefined);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
        />,
      );

      await act(async () => {
        browseButton().click();
        await Promise.resolve();
      });

      expect(input().value).toBe('');
    });

    // 【補足】ピッカーをキャンセルした後でも、最初の編集で候補が開くことを確認。
    it('opens suggestions on the first edit after a cancelled picker', async () => {
      let resolvePick!: (value: string | undefined) => void;
      const onPick = vi.fn(
        () =>
          new Promise<string | undefined>((resolve) => {
            resolvePick = resolve;
          }),
      );
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
          onSuggest={onSuggest}
        />,
      );

      act(() => {
        browseButton().click();
      });
      // Simulate the picker staying open well past the blur window.
      // 日本語
      // ピッカーが blur の待機時間を大きく越えて開いたままになる状況を再現する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        resolvePick(undefined);
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => input().focus());
      type('/home/me/co');
      await settle();

      expect(onSuggest).toHaveBeenCalledWith('/home/me/co');
      expect(listbox()).not.toBeNull();
    });

    // 【補足】入力済みと同じパスをピッカーで選んだ後でも、最初の編集で候補が開くことを確認。
    it('opens suggestions on the first edit after picking the typed path', async () => {
      let resolvePick!: (value: string | undefined) => void;
      const onPick = vi.fn(
        () =>
          new Promise<string | undefined>((resolve) => {
            resolvePick = resolve;
          }),
      );
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      expect(listbox()).not.toBeNull();

      act(() => {
        browseButton().click();
      });
      // Browse closes the open list while the picker is up.
      // 日本語
      // ピッカー表示中は、Browse が開いていたリストを閉じる。
      expect(listbox()).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        // Same value as typed: setPath bails out, so no path-change effect.
        // 日本語
        // 入力済みと同じ値: setPath は（値が同じなので）何もせず、パス変更の effect は走らない。
        resolvePick('/home/me/co');
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => input().focus());
      type('/home/me/cod');
      await settle();

      expect(listbox()).not.toBeNull();
    });

    // 【補足】同じ値のピッカー選択が進行中の検索と競合した場合、再フォーカスだけで候補リストが開かないことを確認。
    it('does not pop suggestions open on refocus when a same-value pick raced an in-flight lookup', async () => {
      let resolvePick!: (value: string | undefined) => void;
      const onPick = vi.fn(
        () =>
          new Promise<string | undefined>((resolve) => {
            resolvePick = resolve;
          }),
      );
      let resolveSuggestions!: (value: typeof SUGGESTIONS) => void;
      const onSuggest = vi.fn(
        () =>
          new Promise<typeof SUGGESTIONS>((resolve) => {
            resolveSuggestions = resolve;
          }),
      );
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      // Browse while the first lookup is still debounced, then let the
      // debounce fire so the lookup is in flight while the picker is open.
      // 日本語
      // 最初の検索がまだデバウンス待ちの間に Browse し、その後デバウンスを発火させて、
      // ピッカーが開いている間に検索が進行中になるようにする。
      act(() => {
        browseButton().click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      await act(async () => {
        resolvePick('/home/me/co');
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => input().focus());
      await act(async () => {
        resolveSuggestions(SUGGESTIONS);
        await Promise.resolve();
      });

      // The lookup predates Browse; the same-value pick must invalidate it
      // so a bare refocus cannot pop the list open.
      // 日本語
      // この検索は Browse より前のもの。同じ値の選択でそれを無効化しなければならず、
      // 単なる再フォーカスでリストが開いてはならない。
      expect(listbox()).toBeNull();

      type('/home/me/cod');
      await settle();
      await act(async () => {
        // resolveSuggestions now points at the second lookup's resolver.
        // 日本語
        // resolveSuggestions は今や 2 回目の検索の resolve 関数を指している。
        resolveSuggestions(SUGGESTIONS);
        await Promise.resolve();
      });
      expect(listbox()).not.toBeNull();
    });

    // 【補足】ピッカー選択によって始まった検索結果は、最初の編集までリストを開かないことを確認。
    it('keeps the pick-triggered lookup closed until the first edit', async () => {
      let resolvePick!: (value: string | undefined) => void;
      const onPick = vi.fn(
        () =>
          new Promise<string | undefined>((resolve) => {
            resolvePick = resolve;
          }),
      );
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
          onSuggest={onSuggest}
        />,
      );

      act(() => {
        browseButton().click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        resolvePick('/Users/me/code');
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(input().value).toBe('/Users/me/code');
      // Refocusing to fine-tune the picked path while its lookup is still
      // pending must not pop the list open; only a real edit may.
      // 日本語
      // 選んだパスを微調整するために再フォーカスしても、その検索が保留中ならリストを開いてはならない。
      // 開いてよいのは実際の編集があったときだけ。
      act(() => input().focus());
      await settle();
      expect(listbox()).toBeNull();

      type('/Users/me/code/s');
      await settle();
      expect(listbox()).not.toBeNull();
    });

    // 【補足】システムピッカーが失敗したらエラーを表示し、その後も最初の編集で候補が開くことを確認。
    it('shows an error when the system picker fails', async () => {
      const onPick = vi.fn().mockRejectedValue(new Error('boom'));
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
          onSuggest={onSuggest}
        />,
      );

      // The picker rejects instantly (e.g. no zenity/osascript on a
      // headless host).
      // 日本語
      // ピッカーが即座に reject する（例: ヘッドレスなホストに zenity / osascript が無い）。
      await act(async () => {
        browseButton().click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(alert()?.textContent).toContain(
        'Unable to open the folder picker',
      );

      // No blur timer is pending here — pickDirectory cancels it right
      // after blur(). Cross the dismiss deadline anyway: even a leaked
      // dismiss must not stop the first edit below from opening the list.
      // 日本語
      // ここでは blur タイマーは保留されていない — pickDirectory は blur() の直後にそれを取り消す。
      // それでも閉じ処理の期限を越えてみる: 仮に閉じ処理が漏れていても、下の最初の編集で
      // リストが開くのを妨げてはならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      act(() => input().focus());
      type('/home/me/co');
      await settle();

      expect(onSuggest).toHaveBeenCalledWith('/home/me/co');
      expect(listbox()).not.toBeNull();
    });

    // 【補足】絶対パスでない値では候補を問い合わせないことを確認。
    it('never queries for a non-absolute value', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('relative/pa');
      await settle();

      expect(onSuggest).not.toHaveBeenCalled();
      expect(listbox()).toBeNull();
    });

    // 【補足】ArrowDown でハイライトした候補を Enter で確定し（フォームは送信しない）、
    // そのディレクトリに降りて新しい接頭辞で再検索することを確認。
    it('accepts the highlighted entry with Enter without submitting the form', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      const onAdd = vi.fn().mockResolvedValue(undefined);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={onAdd}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      keydown('ArrowDown');
      expect(options()[0]?.getAttribute('aria-selected')).toBe('true');
      keydown('Enter');

      expect(input().value).toBe('/home/me/code/');
      expect(onAdd).not.toHaveBeenCalled();
      // Accepting descends into the directory: the follow-up fetch runs for
      // the new prefix.
      // 日本語
      // 確定するとそのディレクトリに降りる: 新しい接頭辞で後続の取得が走る。
      await settle();
      expect(onSuggest).toHaveBeenLastCalledWith('/home/me/code/');
    });

    // 【補足】候補が 1 つだけなら Tab で確定できることを確認（シェルの補完と同様）。
    it('accepts a single suggestion with Tab', async () => {
      const single = {
        ...SUGGESTIONS,
        suggestions: [SUGGESTIONS.suggestions[0]],
      };
      const onSuggest = vi.fn().mockResolvedValue(single);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/cod');
      await settle();
      keydown('Tab');

      expect(input().value).toBe('/home/me/code/');
    });

    // 【補足】mousedown で候補を確定できることを確認（click だと blur が先に起きてリストが閉じるため mousedown を使う【推測】）。
    it('accepts a suggestion on mousedown', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      act(() => {
        options()[1]!.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, cancelable: true }),
        );
      });

      expect(input().value).toBe('/home/me/coding-katas/');
    });

    // 【補足】Escape は候補リストだけを閉じ、ダイアログは開いたままにすることを確認。
    it('closes only the list on Escape, keeping the dialog open', async () => {
      const onSuggest = vi.fn().mockResolvedValue(SUGGESTIONS);
      const onClose = vi.fn();
      mount(
        <AddWorkspaceDialog
          onClose={onClose}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();
      expect(listbox()).not.toBeNull();

      keydown('Escape');

      expect(listbox()).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    });

    // 【補足】候補の取得が失敗したらリストを出さず、エラーも表示しないこと（ベストエフォート）を確認。
    it('shows no list when the lookup fails', async () => {
      const onSuggest = vi.fn().mockRejectedValue(new Error('offline'));
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onSuggest={onSuggest}
        />,
      );

      type('/home/me/co');
      await settle();

      expect(listbox()).toBeNull();
      expect(alert()).toBeNull(); // best-effort: no error surfaced （ベストエフォート: エラーは表示しない）
    });
  });

  // 【補足】送信中は「Adding…」表示で各操作を無効化し、閉じるボタンも Escape も効かず、完了後に閉じることを確認。
  it('shows the adding state and disables controls while submitting', async () => {
    let resolveAdd!: () => void;
    const onAdd = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAdd = resolve;
        }),
    );
    const onClose = vi.fn();
    mount(<AddWorkspaceDialog onClose={onClose} onAdd={onAdd} />);

    type('/abs/project');
    submit();

    // The awaited onAdd is still pending, so the dialog stays in its submitting
    // state: the button shows the localized "Adding…" label and the controls
    // are disabled.
    // 日本語
    // await している onAdd はまだ保留中なので、ダイアログは送信中の状態のまま:
    // ボタンはローカライズされた「Adding…」ラベルを表示し、各操作は無効になる。
    expect(submitButton().textContent).toBe('Adding…');
    expect(submitButton().disabled).toBe(true);
    expect(input().disabled).toBe(true);
    expect(document.querySelector('button[aria-label="Close"]')).toBeNull();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    resolveAdd();
    await act(async () => {
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】以下は Git リポジトリを clone して追加する機能（gitClone）のテスト用ヘルパー。
  // gitUrlInput / gitTargetInput: clone 元 URL と clone 先パスの入力欄。selectGitSource: 追加元の
  // 選択欄で「Git repository」を選ぶ。flushAsync: マイクロタスクを数回進める。
  function gitUrlInput() {
    return document.querySelector<HTMLInputElement>('#add-workspace-git-url')!;
  }

  function gitTargetInput() {
    return document.querySelector<HTMLInputElement>(
      '#add-workspace-git-target',
    )!;
  }

  async function selectGitSource() {
    const trigger = document.querySelector<HTMLElement>(
      '#add-workspace-source',
    )!;
    await act(async () => trigger.click());
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((item) => item.textContent === 'Git repository')!;
    await act(async () => option.click());
  }

  async function flushAsync() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  // 【補足】Git の clone 先の親フォルダをピッカーで選ぶ間は、送信や他の入力をロックし、
  // native/host のモーダル挙動（pointer-events）を保ち、選んだ親フォルダ + リポジトリ名を clone 先に入れることを確認。
  it.each([false, true])(
    'guards Git parent picking and preserves native/host modality (host=%s)',
    async (host) => {
      let resolve!: (value: string | undefined) => void;
      const pending = new Promise<string | undefined>((done) => {
        resolve = done;
      });
      let signal: AbortSignal | undefined;
      const onPick = vi.fn((opts?: { signal?: AbortSignal }) => {
        signal = opts?.signal;
        return pending;
      });
      const start = vi.fn();
      const onAdd = vi.fn();
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={onAdd}
          onPick={onPick}
          pickerUsesHostUi={host}
          gitClone={{ start, poll: vi.fn(), cancel: vi.fn() }}
        />,
      );
      await selectGitSource();
      typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
      typeInto(gitTargetInput(), '/old/repo');
      act(() => {
        browseButton().click();
        document
          .querySelector('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal!.aborted).toBe(false);
      expect(start).not.toHaveBeenCalled();
      expect(onAdd).not.toHaveBeenCalled();
      expect(document.body.style.pointerEvents).toBe(host ? '' : 'none');
      expect(
        document
          .querySelector('[data-web-shell-dialog]')
          ?.getAttribute('aria-busy'),
      ).toBe('true');
      expect(gitUrlInput().disabled).toBe(true);
      expect(gitTargetInput().disabled).toBe(true);
      expect(browseButton().disabled).toBe(true);
      expect(submitButton().disabled).toBe(true);
      expect(
        document.querySelector<HTMLButtonElement>('#add-workspace-source')!
          .disabled,
      ).toBe(true);

      await act(async () => resolve('/selected-parent'));
      expect(gitTargetInput().value).toBe('/selected-parent/repo');
      expect(gitUrlInput().disabled).toBe(false);
      expect(browseButton().disabled).toBe(false);
      expect(submitButton().disabled).toBe(false);
      expect(document.body.style.pointerEvents).toBe('none');
      expect(
        document
          .querySelector('[data-web-shell-dialog]')
          ?.hasAttribute('aria-busy'),
      ).toBe(false);
      if (host) expect(document.activeElement).toBe(browseButton());
      expect(start).not.toHaveBeenCalled();
      expect(onAdd).not.toHaveBeenCalled();
    },
  );

  // 【補足】Git の親フォルダ選択中にダイアログを閉じたら中断し、遅れて届いた選択を無視することを確認。
  it('aborts a Git parent pick on close and ignores its late selection', async () => {
    let resolve!: (value: string) => void;
    let signal: AbortSignal | undefined;
    const pending = new Promise<string>((done) => {
      resolve = done;
    });
    const onClose = vi.fn();
    const start = vi.fn();
    mount(
      <AddWorkspaceDialog
        onClose={onClose}
        onAdd={vi.fn()}
        pickerUsesHostUi
        onPick={(opts) => {
          signal = opts?.signal;
          return pending;
        }}
        gitClone={{ start, poll: vi.fn(), cancel: vi.fn() }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/old/repo');
    act(() => browseButton().click());
    const cancel = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Cancel')!;
    act(() => cancel.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
    await act(async () => resolve('/late'));
    expect(gitTargetInput().value).toBe('/old/repo');
    expect(start).not.toHaveBeenCalled();
  });

  // 【補足】clone 機能（gitClone）が途中で無効になったら親フォルダ選択を無効化し、遅れた結果を反映しないことを確認。
  it('invalidates a Git parent pick when cloning is withdrawn', async () => {
    let resolve!: (value: string) => void;
    let signal: AbortSignal | undefined;
    const pending = new Promise<string>((done) => {
      resolve = done;
    });
    const onPick = (opts?: { signal?: AbortSignal }) => {
      signal = opts?.signal;
      return pending;
    };
    const controls = { start: vi.fn(), poll: vi.fn(), cancel: vi.fn() };
    const render = (enabled: boolean) => (
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        onPick={onPick}
        pickerUsesHostUi
        gitClone={enabled ? controls : undefined}
      />
    );
    mount(render(true));
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/old/repo');
    act(() => browseButton().click());
    act(() =>
      root!.render(<I18nProvider language="en">{render(false)}</I18nProvider>),
    );
    expect(signal?.aborted).toBe(true);
    await act(async () => resolve('/late'));
    expect(input().value).toBe('');
    act(() =>
      root!.render(<I18nProvider language="en">{render(true)}</I18nProvider>),
    );
    await selectGitSource();
    expect(gitTargetInput().value).toBe('/old/repo');
    expect(controls.start).not.toHaveBeenCalled();
  });

  // 【補足】Git の親フォルダピッカーの AbortError はエラーではなくキャンセルとして扱うことを確認。
  it('treats AbortError from a Git parent picker as cancellation', async () => {
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        pickerUsesHostUi
        onPick={async () => {
          throw new DOMException('Cancelled', 'AbortError');
        }}
        gitClone={{ start: vi.fn(), poll: vi.fn(), cancel: vi.fn() }}
      />,
    );
    await selectGitSource();
    typeInto(gitTargetInput(), '/old/repo');
    await act(async () => browseButton().click());
    expect(alert()).toBeNull();
    expect(gitTargetInput().value).toBe('/old/repo');
    expect(browseButton().disabled).toBe(false);
  });

  // 【補足】daemon が clone 機能を公開していなければ、追加元の選択欄（Git 選択肢）を出さないことを確認。
  it('hides the Git source when the daemon does not advertise cloning', () => {
    mount(<AddWorkspaceDialog onClose={vi.fn()} onAdd={vi.fn()} />);
    expect(document.querySelector('#add-workspace-source')).toBeNull();
  });

  // 【補足】clone の基本フロー: start でジョブを開始 → poll で状態確認 → succeeded なら clone 先を onAdd で登録して閉じる。
  it('clones into the target and registers the cloned directory', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const start = vi.fn().mockResolvedValue({ jobId: 'job-1' });
    const poll = vi.fn().mockResolvedValue({
      jobId: 'job-1',
      status: 'succeeded',
      percent: 100,
      cwd: '/home/me/repo',
    });
    mount(
      <AddWorkspaceDialog
        onClose={onClose}
        onAdd={onAdd}
        gitClone={{ start, poll, cancel: vi.fn() }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();

    expect(start).toHaveBeenCalledWith({
      url: 'https://example.com/org/repo.git',
      target: '/home/me/repo',
    });
    expect(poll).toHaveBeenCalledWith('job-1');
    expect(onAdd).toHaveBeenCalledWith('/home/me/repo', true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】clone の進捗（%）を表示し、「Cancel clone」でジョブを取り消せることを確認。
  it('shows clone progress and cancels the job', async () => {
    let polls = 0;
    const poll = vi.fn().mockImplementation(async () => {
      polls++;
      return polls === 1
        ? { jobId: 'job-2', status: 'running', percent: 42 }
        : { jobId: 'job-2', status: 'cancelled' };
    });
    const cancel = vi.fn().mockResolvedValue(undefined);
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        gitClone={{
          start: vi.fn().mockResolvedValue({ jobId: 'job-2' }),
          poll,
          cancel,
        }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();

    expect(document.body.textContent).toContain('Cloning… 42%');
    const cancelButton = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Cancel clone')!;
    await act(async () => {
      cancelButton.click();
      await Promise.resolve();
    });
    await flushAsync();

    expect(cancel).toHaveBeenCalledWith('job-2');
    expect(document.body.textContent).toContain('Clone cancelled.');
  });

  // 【補足】clone 失敗時は git のエラーメッセージを表示し、「Back」でフォームに戻れることを確認。
  it('surfaces a clone failure and returns to the form', async () => {
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        gitClone={{
          start: vi.fn().mockResolvedValue({ jobId: 'job-3' }),
          poll: vi.fn().mockResolvedValue({
            jobId: 'job-3',
            status: 'failed',
            error: { code: 'clone_failed', message: 'fatal: not found' },
          }),
          cancel: vi.fn(),
        }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();

    expect(document.body.textContent).toContain('fatal: not found');
    const back = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Back')!;
    await act(async () => back.click());
    expect(gitUrlInput()).not.toBeNull();
  });

  // 【補足】相対パスの clone 先は clone を開始せずに拒否することを確認。
  it('rejects a relative target without starting a clone', async () => {
    const start = vi.fn();
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        gitClone={{ start, poll: vi.fn(), cancel: vi.fn() }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), 'relative/repo');
    submit();
    await flushAsync();

    expect(start).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'Enter an absolute target path.',
    );
  });

  // 【補足】ポーリング（状態確認）が失敗した場合は、結果が不明なので（古いかもしれない）キャンセル操作ではなく
  // 「Check again（再確認）」を提示し、再確認で成功が分かれば登録することを確認。
  it('offers recheck after a polling failure before the stale cancel action', async () => {
    let polls = 0;
    const poll = vi.fn().mockImplementation(async () => {
      polls++;
      if (polls === 1) throw new Error('network down');
      return {
        jobId: 'job-unknown',
        status: 'succeeded',
        percent: 100,
        cwd: '/home/me/repo',
      };
    });
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    mount(
      <AddWorkspaceDialog
        onClose={onClose}
        onAdd={onAdd}
        gitClone={{
          start: vi.fn().mockResolvedValue({ jobId: 'job-unknown' }),
          poll,
          cancel: vi.fn(),
        }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();

    expect(document.body.textContent).toContain(
      'Could not confirm the clone result.',
    );
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
    const recheck = buttons.find(
      (button) => button.textContent === 'Check again',
    );
    expect(recheck).toBeTruthy();
    expect(
      buttons.some((button) => button.textContent === 'Cancel clone'),
    ).toBe(false);

    await act(async () => {
      recheck!.click();
      await Promise.resolve();
    });
    await flushAsync();
    expect(onAdd).toHaveBeenCalledWith('/home/me/repo', true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】StrictMode（effect が 2 回走る）でも clone の登録が 1 回だけであることを確認（二重登録防止）。
  it('registers a clone under StrictMode', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    mountStrict(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={onAdd}
        gitClone={{
          start: vi.fn().mockResolvedValue({ jobId: 'job-strict' }),
          poll: vi.fn().mockResolvedValue({
            jobId: 'job-strict',
            status: 'succeeded',
            percent: 100,
            cwd: '/home/me/repo',
          }),
          cancel: vi.fn(),
        }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();

    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith('/home/me/repo', true);
  });

  // 【補足】ディレクトリ欄に入力済みのパスを clone 先の親として再利用し、リポジトリ名を付け足すことを確認。
  it('reuses the directory path as the clone parent', async () => {
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        gitClone={{ start: vi.fn(), poll: vi.fn(), cancel: vi.fn() }}
      />,
    );
    typeInto(input(), '/home/me/src');
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');

    expect(gitTargetInput().value).toBe('/home/me/src/repo');
  });

  // 【補足】ディレクトリのパスが既にリポジトリ名で終わっていれば、そのまま clone 先にすることを確認。
  it('keeps a directory path that already ends with the repository name', async () => {
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        gitClone={{ start: vi.fn(), poll: vi.fn(), cancel: vi.fn() }}
      />,
    );
    typeInto(input(), '/home/me/src/repo');
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');

    expect(gitTargetInput().value).toBe('/home/me/src/repo');
  });

  // 【補足】ユーザーが手で編集した clone 先は、URL を変えても上書きしないことを確認。
  it('does not overwrite a manually edited clone target', async () => {
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        gitClone={{ start: vi.fn(), poll: vi.fn(), cancel: vi.fn() }}
      />,
    );
    typeInto(input(), '/home/me/src');
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/custom/target');
    typeInto(gitUrlInput(), 'https://example.com/org/other.git');

    expect(gitTargetInput().value).toBe('/custom/target');
  });

  // 【補足】clone 先の入力でもディレクトリ候補を使って親フォルダを選べることを確認（実タイマーで 400ms 待つ）。
  it('selects a clone parent from directory suggestions', async () => {
    const onSuggest = vi.fn().mockResolvedValue({
      dir: '/home/me',
      sep: '/',
      suggestions: [{ name: 'src', path: '/home/me/src' }],
      truncated: false,
    });
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        onSuggest={onSuggest}
        gitClone={{ start: vi.fn(), poll: vi.fn(), cancel: vi.fn() }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(onSuggest).toHaveBeenCalledWith('/home/me/');
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((item) => item.textContent?.startsWith('src'));
    expect(option).toBeTruthy();
    await act(async () => {
      option!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(gitTargetInput().value).toBe('/home/me/src/repo');
  });

  // 【補足】clone 機能が消えたら、追加元をディレクトリに戻すことを確認。Harness は状態を外から変えるためのテスト用ラッパー。
  it('returns to the directory source when the clone capability disappears', async () => {
    const controls = {
      start: vi.fn(),
      poll: vi.fn(),
      cancel: vi.fn(),
    };
    function Harness() {
      const [enabled, setEnabled] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setEnabled(false)}>
            drop-capability
          </button>
          <AddWorkspaceDialog
            onClose={vi.fn()}
            onAdd={vi.fn()}
            gitClone={enabled ? controls : undefined}
          />
        </>
      );
    }
    mount(<Harness />);
    await selectGitSource();
    expect(document.querySelector('#add-workspace-git-url')).not.toBeNull();
    const drop = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'drop-capability')!;
    await act(async () => drop.click());
    expect(document.querySelector('#add-workspace-path')).not.toBeNull();
    expect(document.querySelector('#add-workspace-git-url')).toBeNull();
  });

  // 【補足】daemon 側でジョブが削除済み（404 clone_job_not_found）なら、永遠に再確認を勧めず「もう利用できない」と報告することを確認。
  it('reports a pruned clone job instead of offering recheck forever', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mount(
      <AddWorkspaceDialog
        onClose={vi.fn()}
        onAdd={vi.fn()}
        gitClone={{
          start: vi.fn().mockResolvedValue({ jobId: 'job-gone' }),
          poll: vi.fn().mockRejectedValue(
            new DaemonHttpError(
              404,
              {
                error: 'Workspace clone job not found',
                code: 'clone_job_not_found',
              },
              'GET /workspace-git-clone-jobs/job-gone',
            ),
          ),
          cancel: vi.fn(),
        }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();

    expect(document.body.textContent).toContain('no longer available');
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.some((button) => button.textContent === 'Check again')).toBe(
      false,
    );
  });

  // 【補足】ユーザーがキャンセルを要求した後に（競合で）成功が返っても、その clone を登録しないことを確認。
  it('does not register a clone the user asked to cancel', async () => {
    let polls = 0;
    const poll = vi.fn().mockImplementation(async () => {
      polls++;
      return polls === 1
        ? { jobId: 'job-race', status: 'running', percent: 10 }
        : {
            jobId: 'job-race',
            status: 'succeeded',
            percent: 100,
            cwd: '/home/me/repo',
          };
    });
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const cancel = vi.fn().mockResolvedValue(undefined);
    mount(
      <AddWorkspaceDialog
        onClose={onClose}
        onAdd={onAdd}
        gitClone={{
          start: vi.fn().mockResolvedValue({ jobId: 'job-race' }),
          poll,
          cancel,
        }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();

    const cancelButton = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Cancel clone')!;
    await act(async () => {
      cancelButton.click();
      await Promise.resolve();
    });
    await flushAsync();

    expect(cancel).toHaveBeenCalledWith('job-race');
    expect(onAdd).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const back = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Back');
    expect(back).toBeTruthy();
  });

  // 【補足】結果が未確認の clone では、フッターの Cancel はジョブを取り消さずにダイアログを閉じるだけであることを確認。
  it('closes instead of cancelling an unconfirmed clone', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    mount(
      <AddWorkspaceDialog
        onClose={onClose}
        onAdd={vi.fn()}
        gitClone={{
          start: vi.fn().mockResolvedValue({ jobId: 'job-unknown-2' }),
          poll: vi.fn().mockRejectedValue(new Error('network down')),
          cancel,
        }}
      />,
    );
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();

    const footerCancel = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Cancel')!;
    await act(async () => footerCancel.click());

    expect(cancel).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】clone 中に機能が消えたら、clone パネルを片付けてディレクトリ入力に戻ることを確認。
  it('tears the clone panel down when the capability disappears mid-clone', async () => {
    const controls = {
      start: vi.fn().mockResolvedValue({ jobId: 'job-drop' }),
      poll: vi.fn().mockResolvedValue({
        jobId: 'job-drop',
        status: 'running',
        percent: 7,
      }),
      cancel: vi.fn(),
    };
    function Harness() {
      const [enabled, setEnabled] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setEnabled(false)}>
            drop-capability
          </button>
          <AddWorkspaceDialog
            onClose={vi.fn()}
            onAdd={vi.fn()}
            gitClone={enabled ? controls : undefined}
          />
        </>
      );
    }
    mount(<Harness />);
    await selectGitSource();
    typeInto(gitUrlInput(), 'https://example.com/org/repo.git');
    typeInto(gitTargetInput(), '/home/me/repo');
    submit();
    await flushAsync();
    expect(document.body.textContent).toContain('Cloning');

    const drop = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'drop-capability')!;
    await act(async () => drop.click());
    await flushAsync();

    expect(document.querySelector('#add-workspace-path')).not.toBeNull();
    expect(document.body.textContent).not.toContain('Cloning');
    expect(document.body.textContent).not.toContain('Cancel clone');
  });
});

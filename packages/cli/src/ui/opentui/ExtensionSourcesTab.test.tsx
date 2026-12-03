/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI 版 /extensions ダイアログの「Sources（取得元）」タブ
// OpenTuiExtensionSourcesTab（./ExtensionSourcesTab.tsx）のテスト。
// このタブは拡張機能のマーケットプレイス取得元（source）の一覧・追加・更新・削除と、
// パス/URL を直接指定した拡張機能のインストールを扱う。画面のリストは上から
// 「+ Install a new extension」「Add（取得元の追加）」「各 source」の順に並ぶ。
// テストの重点: 入力欄の編集（Ctrl+C クリアと Ctrl+Z 取り消し、長い入力の表示）、
// 失敗時に再試行できる状態に戻すこと、所有者差し替えや非アクティブ化の間の非同期処理の扱い、
// 見えていない入力・削除確認を確定させないこと。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import {
  catalogKey,
  catalogDeferred as deferred,
} from '../../test-utils/opentui-catalog.js';
import type { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';

// 【補足】キーボード／貼り付けハンドラーの登録先と疑似端末幅（vi.mock より先に初期化）。
const mocks = vi.hoisted(() => {
  const state = {
    keyboard: [] as Array<(event: unknown) => void>,
    paste: [] as Array<(event: unknown) => void>,
    width: 100,
  };
  return { state };
});

vi.mock(
  '@opentui/core',
  async () =>
    (await import('../../test-utils/opentui-catalog.js')).catalogNativeCore,
);
vi.mock('@opentui/react', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogHooks(
    mocks.state.keyboard,
    mocks.state.paste,
    () => ({ width: mocks.state.width, height: 40 }),
  ),
);
vi.mock('@opentui/react/jsx-runtime', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogRuntime(true),
);
vi.mock('@opentui/react/jsx-dev-runtime', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogRuntime(true),
);
vi.mock('./theme.js', () => ({ C: new Proxy({}, { get: () => '#ffffff' }) }));

import {
  OpenTuiExtensionSourcesTab,
  type OpenTuiExtensionSourcesTabProps,
} from './ExtensionSourcesTab.js';

// 【補足】ReturnType<...>[number] は「getSources() が返す配列の要素型」を取り出す型演算。
// source() はローカル取得元のテストデータ、marketplace は読み込みに成功した場合の内容。
type Source = ReturnType<ExtensionManager['getSources']>[number];
const source = (name: string): Source => ({
  name,
  source: `/owned/${name}`,
  type: 'local',
  addedAt: '2026-10-24T00:00:00Z',
});
const marketplace = {
  name: 'alpha',
  owner: { name: 'Owned', email: 'owned@example.invalid' },
  plugins: [],
};

// 【補足】キー押下・貼り付けを、登録中の全ハンドラーへイベントとして送って再現する補助関数。
async function press(...names: string[]) {
  for (const name of names)
    await act(async () => {
      const event = catalogKey(name, name.length === 1 ? name : '');
      for (const handler of [...mocks.state.keyboard]) handler(event);
    });
}
async function paste(text: string) {
  await act(async () => {
    const event = {
      bytes: new TextEncoder().encode(text),
      preventDefault() {},
    };
    for (const handler of [...mocks.state.paste]) handler(event);
  });
}
// 【補足】（必要なら上下移動してから）Enter で入力欄を開き、値を貼り付けて Enter で送信する。
// direction なしなら先頭の「Install a new extension」、'down' なら「Add」を開く。
async function submitSource(value: string, direction?: 'up' | 'down') {
  if (direction) await press(direction);
  await press('return');
  await paste(value);
  await press('return');
}

// 【補足】テスト用の ExtensionManager モックと props を作る。sources はクロージャ内の可変配列で、
// addSource / markSourceUpdated が呼ばれると中身が更新される（実物のレジストリの代用）。
// replaceSources() でテストから一覧を差し替えられる。
function fixture(initial: Source[] = []) {
  let sources = initial;
  const methods = {
    refreshCache: vi.fn(async () => {}),
    getSources: vi.fn(() => sources),
    getLoadedExtensions: vi.fn(() => []),
    addSource: vi.fn(async (_value: string, _options: { cwd: string }) => {
      const added = source('added');
      sources = [...sources, added];
      return added;
    }),
    loadSource: vi.fn(
      async (_value: string, _options: { cwd: string }) =>
        marketplace as typeof marketplace | null,
    ),
    markSourceUpdated: vi.fn((name: string) => {
      const updated = {
        ...source(name),
        lastUpdatedAt: '2026-10-24T01:00:00Z',
      };
      sources = sources.map((entry) => (entry.name === name ? updated : entry));
      return updated;
    }),
    removeSource: vi.fn((_name: string) => true),
  };
  const props: OpenTuiExtensionSourcesTabProps = {
    manager: methods as unknown as ExtensionManager,
    cwd: '/owned/workspace',
    isActive: true,
    isCurrent: () => true,
    reloadSignal: 0,
    availableTerminalHeight: 30,
    onLockChange: vi.fn(),
    onStatus: vi.fn(),
    onChanged: vi.fn(),
    onBrowse: vi.fn(),
    onFooter: vi.fn(),
    install: vi.fn(async () => ({
      type: 'success' as const,
      text: 'Installed',
    })),
  };
  return {
    methods,
    props,
    replaceSources(next: Source[]) {
      sources = next;
    },
  };
}
// 【補足】描画後、マウント時の非同期処理（一覧読み込み）を act で 1 回流してから返す。
async function mount(props: OpenTuiExtensionSourcesTabProps) {
  const rendered = render(<OpenTuiExtensionSourcesTab {...props} />);
  await act(async () => {});
  return rendered;
}
async function openSource(index = 0) {
  // Disabled headings are skipped: Install -> Add -> first source.
  // 日本語: 無効な見出し行は飛ばされるので、Install → Add → 最初の source の順に移動する。
  for (let n = 0; n < index + 2; n++) await press('down');
  await press('return');
}

beforeEach(() => {
  mocks.state.keyboard.length = 0;
  mocks.state.paste.length = 0;
  mocks.state.width = 100;
});
afterEach(cleanup);

describe('OpenTuiExtensionSourcesTab', () => {
  // 【補足】「Add」入力欄と「Install」入力欄の両方に同じ Ctrl+C 系の仕様を適用する（describe.each）。
  // Ctrl+C は入力中の文字を消す（問い合わせ自体は閉じない）、という所有関係を検証する。
  describe.each(['add', 'install-extension'] as const)(
    '%s Ctrl+C owner',
    (view) => {
      async function openInput() {
        const f = fixture();
        await mount(f.props);
        if (view === 'add') await press('down');
        await press('return');
        return f;
      }
      function expectSubmitted(f: ReturnType<typeof fixture>, value: string) {
        if (view === 'add') {
          expect(f.methods.addSource).toHaveBeenCalledExactlyOnceWith(value, {
            cwd: '/owned/workspace',
          });
          expect(f.props.install).not.toHaveBeenCalled();
        } else {
          expect(f.props.install).toHaveBeenCalledExactlyOnceWith(
            value,
            'user',
          );
          expect(f.methods.addSource).not.toHaveBeenCalled();
        }
      }
      async function control(name: string, shift = false) {
        await act(async () => {
          const event = { ...catalogKey(name, ''), ctrl: true, shift };
          for (const handler of [...mocks.state.keyboard]) handler(event);
        });
      }

      // 【補足】Ctrl+C と Enter が同じ読み取りで届いても、先にクリアしてから Enter を処理する
      // （古い値を送信しない）ことを検証。その後に入れた値だけが送信される。
      it('clears before same-read Enter and submits only the replacement', async () => {
        const f = await openInput();
        await paste('./old');
        await act(async () => {
          for (const event of [
            { ...catalogKey('c', ''), ctrl: true },
            catalogKey('return', ''),
          ]) {
            for (const handler of [...mocks.state.keyboard]) handler(event);
          }
        });
        expect(f.methods.addSource).not.toHaveBeenCalled();
        expect(f.props.install).not.toHaveBeenCalled();
        await paste('./replacement');
        await press('return');
        expectSubmitted(f, './replacement');
      });

      // 【補足】空欄で Ctrl+C を押してもクリア履歴を壊さず、Ctrl+Z で 1 回分戻せば
      // 元の文字列（マルチバイト・絵文字を含む）がそのまま復元されることを検証。
      it('undoes one clear after an empty clear without losing the accepted text', async () => {
        const f = await openInput();
        await paste('./owned-界😀');
        await control('c');
        await control('c');
        await control('z');
        await press('return');
        expectSubmitted(f, './owned-界😀');
      });

      // 【補足】Shift+Ctrl+C ではクリアしないことを検証。
      it('does not clear for shifted Ctrl+C', async () => {
        const f = await openInput();
        await paste('./unchanged');
        await control('c', true);
        await press('return');
        expectSubmitted(f, './unchanged');
      });
    },
  );
  // 【補足】Add では前後の空白を除いた値と明示的な cwd で addSource を呼び、
  // 一覧再読み込み後も選択位置が Add のまま（新しい行を飛ばさない）ことを検証。
  it('adds with the explicit cwd and keeps Add selected after refresh', async () => {
    const f = fixture();
    await mount(f.props);
    await submitSource('  ./marketplace  ', 'down');
    expect(f.methods.addSource).toHaveBeenCalledExactlyOnceWith(
      './marketplace',
      { cwd: '/owned/workspace' },
    );
    expect(f.props.install).not.toHaveBeenCalled();
    // Reload must not silently reset selection to Install or skip the new row.
    // 日本語: 再読み込みで選択が黙って Install に戻ったり、新しい行を飛ばしたりしてはならない。
    await press('down', 'return');
    expect(f.methods.loadSource).toHaveBeenCalledExactlyOnceWith(
      '/owned/added',
      { cwd: '/owned/workspace' },
    );
    await press('return');
    expect(f.props.onBrowse).toHaveBeenCalledExactlyOnceWith('added');
  });

  // 【補足】直接インストールは親から渡された install() に user スコープで委譲するだけで、
  // 取得元の追加（addSource）はしないことを検証。
  it('delegates direct installation only to the parent with user scope', async () => {
    const f = fixture();
    await mount(f.props);
    await submitSource('./owned-extension');
    expect(f.props.install).toHaveBeenCalledExactlyOnceWith(
      './owned-extension',
      'user',
    );
    expect(f.methods.addSource).not.toHaveBeenCalled();
    expect(f.props.onChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】インストールの Promise が拒否されたら、エラーを表示して同じ入力のまま再送信できる状態に戻すことを検証。
  it('re-arms the same input after a rejected installation promise', async () => {
    const f = fixture();
    const install = vi
      .fn()
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce({ type: 'success', text: 'Installed' });
    await mount({ ...f.props, install });
    await submitSource('./retained');
    expect(f.props.onStatus).toHaveBeenLastCalledWith({
      type: 'error',
      text: 'Permission denied',
    });
    expect(f.props.onChanged).not.toHaveBeenCalled();
    await press('return');
    expect(install.mock.calls).toEqual([
      ['./retained', 'user'],
      ['./retained', 'user'],
    ]);
    expect(f.props.onChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】読み込み失敗（null）の取得元で R キーによる再読み込みをしても、
  // 「更新日時」の記録（markSourceUpdated）はしないことを検証。長いパスや種別表示も確認する。
  // expect.soft は失敗してもテストを止めずに続行するアサーション。
  it('R retries loading without stamping an update, including a null result', async () => {
    const sourcePath =
      '/owned/' + 'long-marketplace-directory/'.repeat(8) + 'alpha';
    const f = fixture([{ ...source('alpha'), source: sourcePath }]);
    f.methods.loadSource
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    await mount(f.props);
    expect.soft(screen.queryByText(/\(local\)/)).not.toBeNull();
    await openSource();
    expect.soft(screen.queryByText(sourcePath)).not.toBeNull();
    expect(screen.getByText('Could not load this marketplace.')).toBeTruthy();
    await press('r');
    expect(screen.getByText('Could not load this marketplace.')).toBeTruthy();
    expect(f.methods.markSourceUpdated).not.toHaveBeenCalled();
    await press('r');
    expect(screen.getByText('0 available extensions')).toBeTruthy();
    expect(f.methods.loadSource).toHaveBeenCalledTimes(3);
    expect(f.methods.markSourceUpdated).not.toHaveBeenCalled();
    expect(f.props.onChanged).not.toHaveBeenCalled();
  });

  // 【補足】Update（更新）が失敗したら更新日時を記録せず、成功したときだけ記録することを検証。
  it('does not timestamp a failed Update and timestamps only a successful Update', async () => {
    const f = fixture([source('alpha')]);
    f.methods.loadSource
      .mockResolvedValueOnce(marketplace)
      .mockResolvedValueOnce(null);
    await mount(f.props);
    await openSource();
    await press('down', 'return');
    expect(f.methods.markSourceUpdated).not.toHaveBeenCalled();
    expect(f.props.onStatus).toHaveBeenLastCalledWith({
      type: 'error',
      text: 'Could not update marketplace "alpha".',
    });
    await press('r', 'escape', 'return');
    // Detail re-entry selects Browse, rather than retaining the old Update row.
    // 日本語: 詳細画面に入り直すと、前回の Update 行ではなく Browse が選択される。
    await press('return');
    expect(f.props.onBrowse).toHaveBeenCalledExactlyOnceWith('alpha');
    expect(f.methods.markSourceUpdated).not.toHaveBeenCalled();
    await press('return', 'down', 'return');
    expect(f.methods.markSourceUpdated).toHaveBeenCalledExactlyOnceWith(
      'alpha',
    );
    expect(f.props.onChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】削除処理が例外を投げてもエラー表示にとどめ、一覧はそのまま操作できることを検証。
  // 'd' で削除、'y' で確認。
  it('contains a thrown remove failure and leaves the list usable', async () => {
    const f = fixture([source('alpha')]);
    f.methods.removeSource.mockImplementationOnce(() => {
      throw new Error('Read-only registry');
    });
    await mount(f.props);
    await press('down', 'down', 'd', 'y');
    expect(f.methods.removeSource).toHaveBeenCalledExactlyOnceWith('alpha');
    expect(f.props.onStatus).toHaveBeenLastCalledWith({
      type: 'error',
      text: 'Read-only registry',
    });
    expect(f.props.onChanged).not.toHaveBeenCalled();
    await press('return');
    expect(f.methods.loadSource).toHaveBeenCalledTimes(1);
  });

  // 【補足】インストール中に権限確認のオーバーレイ（同意画面）でタブが非アクティブ化されても、
  // 進行中の操作は保持され、その間のキー入力はタブに届かず、完了結果は正しく反映されることを検証。
  it('retains a pending operation while the permission overlay deactivates the tab', async () => {
    const f = fixture();
    const pending = deferred<{ type: 'success'; text: string }>();
    const install = vi.fn(() => pending.promise);
    const props = { ...f.props, install };
    const ui = await mount(props);
    await submitSource('./permission-owned');
    expect(mocks.state.keyboard).toHaveLength(1);
    ui.rerender(<OpenTuiExtensionSourcesTab {...props} isActive={false} />);
    expect(mocks.state.keyboard).toHaveLength(0);
    await press('escape');
    await paste('not-owned');
    await act(async () => {
      pending.resolve({ type: 'success', text: 'Installed after consent' });
    });
    expect(install).toHaveBeenCalledExactlyOnceWith(
      './permission-owned',
      'user',
    );
    expect(f.props.onChanged).toHaveBeenCalledTimes(1);
    expect(f.props.onStatus).toHaveBeenLastCalledWith({
      type: 'success',
      text: 'Installed after consent',
    });
    ui.rerender(<OpenTuiExtensionSourcesTab {...props} />);
    expect(mocks.state.keyboard).toHaveLength(2);
    expect(screen.getByText('+ Install a new extension')).toBeTruthy();
  });

  // 【補足】所有者が差し替わった後、古い所有者の追加処理が遅れて完了しても、
  // 後継の操作を完了扱いにしたりロックを解除したりしないことを検証。
  it('does not let a replaced owner settle or unlock the successor operation', async () => {
    const f = fixture();
    const old = deferred<Source>();
    const next = deferred<{ type: 'success'; text: string }>();
    f.methods.addSource.mockImplementationOnce(() => old.promise);
    const install = vi.fn(() => next.promise);
    const props = { ...f.props, install };
    const ui = await mount(props);
    await submitSource('./old', 'down');
    const successor = { ...props, isCurrent: () => true };
    ui.rerender(<OpenTuiExtensionSourcesTab {...successor} />);
    await submitSource('./new', 'up');
    await act(async () => {
      old.resolve(source('old'));
    });
    expect(f.props.onChanged).not.toHaveBeenCalled();
    expect(screen.getByText('Installing...')).toBeTruthy();
    await press('return');
    expect(install).toHaveBeenCalledExactlyOnceWith('./new', 'user');
    await act(async () => {
      next.resolve({ type: 'success', text: 'Current installed' });
    });
    expect(f.props.onChanged).toHaveBeenCalledTimes(1);
    expect(f.props.onStatus).toHaveBeenLastCalledWith({
      type: 'success',
      text: 'Current installed',
    });
  });

  // 【補足】再読み込みで並び順が変わっても、選択は位置ではなく source のキー（名前）に追従することを検証。
  it('follows the source key across a reordered reload', async () => {
    const f = fixture([source('alpha'), source('beta')]);
    const ui = await mount(f.props);
    await press('down', 'down', 'down');
    f.replaceSources([source('beta'), source('alpha')]);
    ui.rerender(<OpenTuiExtensionSourcesTab {...f.props} reloadSignal={1} />);
    await act(async () => {});
    await press('return');
    expect(f.methods.loadSource).toHaveBeenCalledExactlyOnceWith(
      '/owned/beta',
      { cwd: '/owned/workspace' },
    );
  });

  // 【補足】高さ不足で入力欄や削除確認が見えていない間は、Enter や y で確定しないことを検証（誤操作防止）。
  it('does not submit a hidden input or confirm a hidden removal', async () => {
    const f = fixture([source('alpha')]);
    const ui = await mount(f.props);
    await press('down', 'return');
    await paste('./visible');
    ui.rerender(
      <OpenTuiExtensionSourcesTab {...f.props} availableTerminalHeight={10} />,
    );
    await paste('/hidden');
    await press('return');
    expect(f.methods.addSource).not.toHaveBeenCalled();
    ui.rerender(<OpenTuiExtensionSourcesTab {...f.props} />);
    await press('return');
    expect(f.methods.addSource).toHaveBeenCalledExactlyOnceWith('./visible', {
      cwd: '/owned/workspace',
    });
    await press('down', 'd');
    ui.rerender(
      <OpenTuiExtensionSourcesTab {...f.props} availableTerminalHeight={9} />,
    );
    await press('y');
    expect(f.methods.removeSource).not.toHaveBeenCalled();
    ui.rerender(<OpenTuiExtensionSourcesTab {...f.props} />);
    await press('y');
    expect(f.methods.removeSource).toHaveBeenCalledExactlyOnceWith('alpha');
  });

  // 【補足】狭い画面では長い入力の末尾とカーソル（caret）を表示し、途中の編集も実際の値に反映されることを検証。
  it('shows the long-input tail and caret, and submits an actual middle edit', async () => {
    mocks.state.width = 42;
    const f = fixture();
    const ui = await mount(f.props);
    await press('down', 'return');
    const value =
      '/owned/very-long-marketplace-directory/child/TAIL-9876543210';
    await paste(value);
    const caret = () => ui.container.querySelector('[data-caret="true"]');
    expect(caret()?.textContent).toBe(' ');
    expect(caret()?.parentElement?.textContent).toContain('TAIL-9876543210');
    for (let n = 0; n < 5; n++) await press('left');
    expect(caret()?.textContent).toBe('4');
    await press('X');
    expect(caret()?.parentElement?.textContent).toContain('TAIL-98765X43210');
    await press('return');
    expect(f.methods.addSource).toHaveBeenCalledExactlyOnceWith(
      '/owned/very-long-marketplace-directory/child/TAIL-98765X43210',
      { cwd: '/owned/workspace' },
    );
  });
});

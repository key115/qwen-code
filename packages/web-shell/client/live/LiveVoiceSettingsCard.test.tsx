// @vitest-environment jsdom

// 【補足】このファイルの役割: 設定画面の「Live Voice」カード LiveVoiceSettingsCard
// （live/LiveVoiceSettingsCard.tsx）のテスト。カードでは有効/無効スイッチ、接続先エンドポイント、
// API キー、リアルタイムモデル、音声（voice）、グローバルショートカットを編集する。
// 重要な設計: 入力はすぐには保存されず「下書き（draft）」として溜め、[保存] ボタンで変更された
// 項目だけをまとめて setup.update() に送る。さらにデーモン側の値が裏で更新された（refresh）場合に、
// 未保存の下書きと衝突（conflict）しないかを判定する。テストの多くはこの下書き管理の細かい規則を検証している。
// 用語:
// - nativeHost: デスクトップ版 Live Host を使える環境か（false なら Host のインストール等の UI を出さない）。
// - keySource: 'route' はモデルプロバイダー設定（modelProviders）の「ルート」が環境変数（keyEnv）から
//   キーを取る状態。'settings' は設定ファイルに保存したキー（storedKey）を使う状態。
// - apiKey: { operation: 'replace' | 'clear' } はキーの置き換え/削除の要求。
// setup（useLiveVoiceSetup() の戻り値）は setupResult() で偽物を作って直接渡す。
// i18n Provider を付けない場合は翻訳キーがそのまま表示されるので、キー文字列で判定している。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLiveSetupStatus } from '@qwen-code/sdk';
import { LiveVoiceSettingsCard } from './LiveVoiceSettingsCard';
import type { UseLiveVoiceSetupResult } from './useLiveVoiceSetup';
import { I18nProvider } from '../i18n';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Radix Select opens on pointer events jsdom does not fully implement
// (mirrors the sidebar and SessionOverviewPanel test setups).
// （訳）Radix の Select（プルダウン部品）は pointer イベントで開くが、jsdom はそれを完全には実装して
// いないので補う（サイドバーや SessionOverviewPanel のテストと同じ準備）。
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】useLiveVoiceSetup() の戻り値の偽物を作る。status は既定値（有効・キー設定済み・
// Host 未インストール）に、引数で渡した項目を上書きしたもの。update 等は呼び出しを記録するモック。
function setupResult(
  status: Partial<DaemonLiveSetupStatus>,
): UseLiveVoiceSetupResult {
  return {
    supported: true,
    loading: false,
    mutating: false,
    error: undefined,
    refresh: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
    retryInstall: vi.fn(async () => undefined),
    launchHost: vi.fn(async () => undefined),
    status: {
      v: 1,
      enabled: true,
      keyConfigured: true,
      model: 'qwen3.5-omni-plus-realtime',
      shortcut: 'Command+E',
      install: {
        state: 'error',
        message: 'Qwen Live Host is available only on macOS.',
      },
      live: {
        v: 1,
        available: false,
        state: 'unavailable',
        shortcut: 'Command+E',
        requirements: { host: 'missing', provider: 'ready' },
      },
      ...status,
    } as DaemonLiveSetupStatus,
  };
}

function mount(
  setup: UseLiveVoiceSetupResult,
  options?: { i18n?: boolean },
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const card = <LiveVoiceSettingsCard setup={setup} />;
  act(() =>
    root.render(
      options?.i18n ? <I18nProvider language="en">{card}</I18nProvider> : card,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function removeKeyButton(container: HTMLElement): HTMLElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('settings.liveSetup.removeKey'),
  );
}

// 【補足】Radix の部品が反応するよう、pointerdown → mousedown → pointerup → click の順に
// 本物のクリックに近いイベント列を発火する。
function click(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

// 【補足】React 管理の input に値を入れるヘルパー。input.value = … と直接代入すると React が
// 変更を検知しないため、HTMLInputElement.prototype の value セッターを直接呼んでから input イベントを出す。
function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  document.body.replaceChildren();
});

describe('LiveVoiceSettingsCard', () => {
  // 【補足】裏で状態を再取得中（loading=true）でも、編集中の下書きは操作・保存できることを検証。
  it('keeps a loaded draft editable and saveable during background refresh', async () => {
    const setup = setupResult({ nativeHost: false, enabled: false });
    const container = mount(setup);
    act(() =>
      container.querySelector<HTMLButtonElement>('[role="switch"]')!.click(),
    );
    const save = container.querySelector<HTMLButtonElement>(
      '[data-live-settings-save]',
    )!;
    expect(save.disabled).toBe(false);
    act(() =>
      mounted
        .at(-1)!
        .root.render(
          <LiveVoiceSettingsCard setup={{ ...setup, loading: true }} />,
        ),
    );
    expect(save.disabled).toBe(false);
    expect(
      container.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled,
    ).toBe(false);
    await act(async () => save.click());
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({ enabled: true });
  });

  // 【補足】nativeHost=false の環境では、Host のインストール状態・OS 権限・macOS 専用エラー・
  // グローバルショートカットなど、ネイティブ Host 用の UI を出さない（ショートカット欄は hidden）。
  it('drops everything about the native Host where none can attach', () => {
    const container = mount(setupResult({ nativeHost: false }));
    const text = container.textContent ?? '';

    expect(text).toContain('settings.liveSetup.browserDescription');
    // No install state, no OS permission grid, no "only on macOS" error...
    // （訳）インストール状態も、OS 権限の一覧も、「macOS 専用」のエラーも出さない……
    expect(text).not.toContain('settings.liveSetup.host');
    expect(text).not.toContain('settings.liveSetup.permission.');
    expect(text).not.toContain('only on macOS');
    // ...and no global shortcut a page could never register.
    // （訳）……さらに、Web ページでは登録できないグローバルショートカットも出さない。
    expect(container.querySelector('[hidden]')?.textContent ?? '').toContain(
      'settings.liveSetup.shortcut',
    );
  });

  // 【補足】インストールするものが無い（nativeHost=false）なら、有効化時に確認ダイアログを出さずに保存する。
  it('enables without the install confirmation where there is nothing to install', async () => {
    const setup = setupResult({ nativeHost: false, enabled: false });
    const container = mount(setup);
    const toggle = container.querySelector('[role="switch"]');
    if (!toggle) throw new Error('enable switch was not rendered');

    act(() => {
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(setup.update).not.toHaveBeenCalled();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
        .click(),
    );
    expect(setup.update).toHaveBeenCalledWith({ enabled: true });
    expect(document.body.textContent).not.toContain(
      'settings.liveSetup.confirmTitle',
    );
  });

  it.each([true, undefined])(
    // 【補足】nativeHost が true、または未定義（古いデーモンは返さない）ならネイティブ用のカードを維持し、
    // 有効化時は Host のダウンロード・インストール前に確認ダイアログを出す。
    'keeps the native card when nativeHost is %s (older daemons omit it)',
    async (nativeHost) => {
      const setup = setupResult({ nativeHost, enabled: false });
      const container = mount(setup);
      expect(container.textContent).toContain('settings.liveSetup.description');
      expect(container.querySelector('[hidden]')).toBeNull();

      const toggle = container.querySelector('[role="switch"]');
      act(() => {
        toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .click(),
      );
      // Still asks before downloading and installing the Host.
      // （訳）Host をダウンロード・インストールする前に、引き続き確認を求める。
      expect(setup.update).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain(
        'settings.liveSetup.confirmTitle',
      );
    },
  );

  // 【補足】各項目を編集しても update は呼ばれず、[保存] を押したときに前後の空白を除いた値を
  // 1 回の update にまとめて送ること、保存後はキー入力欄を空に戻す（秘密情報を画面に残さない）ことを検証。
  it('submits enabled, endpoint, key, model and voice together only on Save', async () => {
    const setup = setupResult({
      nativeHost: false,
      enabled: false,
      keyConfigured: false,
      endpoint: '',
      models: [],
      voice: 'Tina',
    });
    const container = mount(setup);
    act(() => {
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-endpoint')!,
        ' https://dashscope-intl.aliyuncs.com/compatible-mode/v1 ',
      );
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-key')!,
        ' new-key ',
      );
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-voice')!,
        ' Ethan ',
      );
      container.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
    });
    await act(async () =>
      click(container.querySelector<HTMLElement>('#live-realtime-model')!),
    );
    await act(async () =>
      click(
        Array.from(
          document.querySelectorAll<HTMLElement>('[role="option"]'),
        ).find((el) =>
          el.textContent?.includes('settings.liveSetup.modelCustom'),
        )!,
      ),
    );
    act(() =>
      setInputValue(
        container.querySelector<HTMLInputElement>('[data-live-model-input]')!,
        ' new-model ',
      ),
    );
    expect(setup.update).not.toHaveBeenCalled();
    expect(
      container.querySelectorAll('[data-live-settings-save]'),
    ).toHaveLength(1);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
        .click(),
    );
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({
      enabled: true,
      endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      apiKey: { operation: 'replace', value: 'new-key' },
      model: 'new-model',
      voice: 'Ethan',
    });
    expect(
      container.querySelector<HTMLInputElement>('#live-realtime-key')!.value,
    ).toBe('');
  });

  // 【補足】インストール確認ダイアログでキャンセルしても編集内容は失われず、確認すれば送信されることを検証。
  it('retains all edits when native enable confirmation is cancelled and submits them on confirmation', async () => {
    const setup = setupResult({ enabled: false, endpoint: '', voice: 'Tina' });
    const container = mount(setup);
    act(() => {
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-voice')!,
        'Ethan',
      );
      container.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
    });
    const save = container.querySelector<HTMLButtonElement>(
      '[data-live-settings-save]',
    )!;
    act(() => save.click());
    expect(setup.update).not.toHaveBeenCalled();
    await act(async () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[role="alertdialog"] button',
        ),
      )
        .find((el) => el.textContent === 'settings.liveSetup.cancel')!
        .click(),
    );
    expect(
      container.querySelector<HTMLInputElement>('#live-realtime-voice')!.value,
    ).toBe('Ethan');
    expect(
      container.querySelector('[role="switch"]')!.getAttribute('aria-checked'),
    ).toBe('true');
    act(() => save.click());
    await act(async () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[role="alertdialog"] button',
        ),
      )
        .find((el) => el.textContent === 'settings.liveSetup.confirm')!
        .click(),
    );
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({
      enabled: true,
      voice: 'Ethan',
    });
  });

  // 【補足】モデルを「ルート」（modelProviders で定義済みのモデル）に切り替えたら、接続先とキーは
  // ルート側が決めるので、入力済みのエンドポイントやキーは送らない（キー欄自体も消える）。
  it('omits typed endpoint and key when the draft switches to a provider route', async () => {
    const setup = setupResult({
      endpoint: '',
      models: [{ id: 'route-model', provider: 'openai' }],
    });
    const container = mount(setup);
    act(() => {
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-endpoint')!,
        'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      );
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-key')!,
        'ignored-key',
      );
    });
    await act(async () =>
      click(container.querySelector<HTMLElement>('#live-realtime-model')!),
    );
    await act(async () =>
      click(
        Array.from(
          document.querySelectorAll<HTMLElement>('[role="option"]'),
        ).find((el) => el.textContent === 'route-model')!,
      ),
    );
    expect(container.querySelector('#live-realtime-key')).toBeNull();
    expect(setup.update).not.toHaveBeenCalled();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
        .click(),
    );
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({
      model: 'route-model',
    });
  });

  it.each([
    undefined,
    '',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  ])(
    // 【補足】ルートから独自モデルに切り替える場合、エンドポイントは明示的に編集したときだけ送る
    // （空欄のままなら「変更しない」扱い）。また保存済みキーが無いのでキー入力は必須になることを検証。
    // it.each の値: undefined = 未編集、'' = 一度入力して空に戻した、URL = 値を入力した。
    'only submits an explicitly edited endpoint (%s) when leaving a route',
    async (endpointDraft) => {
      const setup = setupResult({
        endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        keySource: 'route',
        model: 'route-model',
        models: [{ id: 'route-model', provider: 'openai' }],
      });
      const container = mount(setup);
      await act(async () =>
        click(container.querySelector<HTMLElement>('#live-realtime-model')!),
      );
      await act(async () =>
        click(
          Array.from(
            document.querySelectorAll<HTMLElement>('[role="option"]'),
          ).find((el) =>
            el.textContent?.includes('settings.liveSetup.modelCustom'),
          )!,
        ),
      );
      act(() =>
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-live-model-input]')!,
          'custom-model',
        ),
      );
      expect(
        container.querySelector<HTMLInputElement>('#live-realtime-endpoint')!
          .value,
      ).toBe('');
      expect(
        container.querySelector<HTMLInputElement>('#live-realtime-endpoint')!
          .placeholder,
      ).toBe('settings.liveSetup.endpointUnchanged');
      if (endpointDraft !== undefined) {
        act(() =>
          setInputValue(
            container.querySelector<HTMLInputElement>(
              '#live-realtime-endpoint',
            )!,
            'https://temporary.example/v1',
          ),
        );
        act(() =>
          setInputValue(
            container.querySelector<HTMLInputElement>(
              '#live-realtime-endpoint',
            )!,
            endpointDraft,
          ),
        );
      }
      const key =
        container.querySelector<HTMLInputElement>('#live-realtime-key')!;
      expect(key.getAttribute('aria-required')).toBe('true');
      expect(
        container.querySelector(
          'label[for="live-realtime-key"] .text-destructive',
        )?.textContent,
      ).toBe('*');
      expect(container.textContent).not.toContain(
        'settings.liveSetup.notConfigured',
      );
      act(() => setInputValue(key, 'custom-key'));
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .click(),
      );
      expect(setup.update).toHaveBeenCalledExactlyOnceWith({
        model: 'custom-model',
        ...(endpointDraft !== undefined ? { endpoint: endpointDraft } : {}),
        apiKey: { operation: 'replace', value: 'custom-key' },
      });
    },
  );

  it.each([false, true])(
    // 【補足】裏の更新で voice が 'Alice' に変わった場合:
    // - dirty=false（編集したが元に戻した）: 新しい値 'Alice' を表示する。
    // - dirty=true（未保存の編集 'Ethan' がある）: 編集を残しつつ衝突（conflict）を表示して保存を止め、
    //   「設定を再読み込み」で最新値に合わせてから再編集・保存できる。他人の変更を黙って上書きしないため。
    'refreshes reverted edits and blocks conflicting dirty edits (dirty=%s)',
    async (dirty) => {
      const setup = setupResult({ voice: 'Tina', nativeHost: false });
      const container = mount(setup);
      const voice = () =>
        container.querySelector<HTMLInputElement>('#live-realtime-voice')!;
      const save = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-live-settings-save]',
        )!;
      act(() => setInputValue(voice(), 'Ethan'));
      if (!dirty) act(() => setInputValue(voice(), 'Tina'));
      const refreshed = {
        ...setup,
        status: { ...setup.status!, voice: 'Alice' },
      };
      act(() =>
        mounted
          .at(-1)!
          .root.render(<LiveVoiceSettingsCard setup={refreshed} />),
      );
      expect(voice().value).toBe(dirty ? 'Ethan' : 'Alice');
      expect(save().disabled).toBe(true);
      await act(async () => save().click());
      expect(setup.update).not.toHaveBeenCalled();
      if (dirty) {
        expect(container.textContent).toContain('settings.liveSetup.conflict');
        act(() =>
          Array.from(container.querySelectorAll('button'))
            .find((button) =>
              button.textContent?.includes('settings.liveSetup.reloadSettings'),
            )!
            .click(),
        );
        expect(voice().value).toBe('Alice');
        expect(save().disabled).toBe(true);
        act(() => setInputValue(voice(), 'Ethan'));
        await act(async () => save().click());
        expect(setup.update).toHaveBeenCalledExactlyOnceWith({
          voice: 'Ethan',
        });
      }
    },
  );

  // 【補足】裏の更新の結果が下書きと同じ値になった（収束した）なら、その編集は完了扱いにし、
  // 以後の編集は新しい値を基準に比較する（古い基準で誤って衝突表示しない）。
  it('does not block an edit made after the saved value converges onto the draft', async () => {
    const setup = setupResult({ voice: 'Tina', nativeHost: false });
    const container = mount(setup);
    const voice = () =>
      container.querySelector<HTMLInputElement>('#live-realtime-voice')!;
    const save = () =>
      container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!;
    act(() => setInputValue(voice(), 'Ethan'));

    // The refresh converges onto the staged value: the edit is settled, so the
    // draft field and its conflict baseline must be forgotten.
    // （訳）再取得の結果が下書きの値に収束した。編集は確定したので、下書きの項目と、
    // 衝突判定の基準値（baseline）は忘れなければならない。
    act(() =>
      mounted
        .at(-1)!
        .root.render(
          <LiveVoiceSettingsCard
            setup={{ ...setup, status: { ...setup.status!, voice: 'Ethan' } }}
          />,
        ),
    );
    expect(save().disabled).toBe(true);

    // The next edit compares against the converged value — never against the
    // stale baseline from before the refresh.
    // （訳）次の編集は収束後の値と比べる。再取得前の古い基準値とは決して比べない。
    act(() => setInputValue(voice(), 'Carol'));
    expect(container.textContent).not.toContain('settings.liveSetup.conflict');
    expect(save().disabled).toBe(false);
    await act(async () => save().click());
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({ voice: 'Carol' });
  });

  // 【補足】下書きが前後に空白付き（' Ethan '）でも、保存時は空白を除くので、
  // 裏の値が 'Ethan' になれば収束したとみなす。
  it('settles a padded draft when the refresh converges on its trimmed form', async () => {
    const setup = setupResult({ voice: 'Tina', nativeHost: false });
    const container = mount(setup);
    const voice = () =>
      container.querySelector<HTMLInputElement>('#live-realtime-voice')!;
    const save = () =>
      container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!;
    act(() => setInputValue(voice(), ' Ethan '));

    // Submit paths trim, so a refresh converging on the trimmed form of a
    // padded draft has still converged: the draft and its conflict baseline
    // must be forgotten.
    // （訳）送信時は空白を除去するので、空白付きの下書きの除去後の形に再取得が収束した場合も
    // 収束とみなす。下書きと衝突判定の基準値は忘れなければならない。
    act(() =>
      mounted
        .at(-1)!
        .root.render(
          <LiveVoiceSettingsCard
            setup={{ ...setup, status: { ...setup.status!, voice: 'Ethan' } }}
          />,
        ),
    );
    expect(voice().value).toBe('Ethan');
    expect(save().disabled).toBe(true);

    act(() => setInputValue(voice(), 'Carol'));
    expect(container.textContent).not.toContain('settings.liveSetup.conflict');
    expect(save().disabled).toBe(false);
    await act(async () => save().click());
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({ voice: 'Carol' });
  });

  // 【補足】入力中（1 文字ずつ打っている途中で、一時的に保存値 'Tina' と一致する瞬間がある）に、
  // 下書きを勝手に確定・置き換えて入力中の文字を消さないことを検証。
  it('does not settle a draft while the user is typing into it', async () => {
    const setup = setupResult({ voice: 'Tina', nativeHost: false });
    const container = mount(setup);
    const voice = () =>
      container.querySelector<HTMLInputElement>('#live-realtime-voice')!;
    const save = () =>
      container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!;

    // No status refresh happens while typing, so the padded draft keeps its
    // in-progress characters even when its trimmed form matches the saved
    // value.
    // （訳）入力中は状態の再取得が起きないので、空白付きの下書きは、空白除去後の形が保存値と
    // 一致していても、入力途中の文字（末尾の空白など）を保持する。
    act(() => setInputValue(voice(), ''));
    for (const character of 'Tina Smith') {
      act(() => {
        const input = voice();
        setInputValue(input, input.value + character);
      });
    }
    expect(voice().value).toBe('Tina Smith');

    await act(async () => save().click());
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({
      voice: 'Tina Smith',
    });
  });

  // 【補足】'Tina '（保存値 + 空白）は送信内容としては変更なしなので、保存ボタンは無効のまま。
  it('keeps a padded draft that trims onto the saved value until a refresh converges it', () => {
    const setup = setupResult({ voice: 'Tina', nativeHost: false });
    const container = mount(setup);
    const voice = () =>
      container.querySelector<HTMLInputElement>('#live-realtime-voice')!;
    const save = () =>
      container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!;

    act(() => setInputValue(voice(), 'Tina '));
    expect(voice().value).toBe('Tina ');

    // A trimmed draft is excluded from the update payload, so Save stays
    // disabled until the value diverges from the saved one.
    // （訳）空白除去後に保存値と同じになる下書きは更新内容から除外されるので、
    // 値が保存値と異なるまで保存ボタンは無効のまま。
    expect(save().disabled).toBe(true);
  });

  // 【補足】定期取得で中身が同じ（でも新しいオブジェクト）の status が届いても、編集中の下書きを消さない。
  // オブジェクトの同一性（参照）ではなく値の変化で判断していることの確認。
  it('does not settle a padded draft when a poll returns unchanged values', () => {
    const setup = setupResult({ voice: 'Tina', nativeHost: false });
    const container = mount(setup);
    const voice = () =>
      container.querySelector<HTMLInputElement>('#live-realtime-voice')!;
    const save = () =>
      container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!;

    act(() => setInputValue(voice(), 'Tina '));

    // The daemon SDK hands out a fresh status object per fetch. An install
    // poll or focus refresh that returns unchanged saved values therefore
    // arrives with a new identity but nothing converged, and must leave the
    // in-progress draft alone.
    // （訳）デーモン SDK は取得のたびに新しい status オブジェクトを返す。インストール状況のポーリングや
    // フォーカス時の再取得で保存値が変わっていなくても、参照としては別物として届くが、何も収束していない。
    // その場合、入力中の下書きには手を付けてはならない。
    act(() =>
      mounted
        .at(-1)!
        .root.render(
          <LiveVoiceSettingsCard
            setup={{ ...setup, status: { ...setup.status! } }}
          />,
        ),
    );
    expect(voice().value).toBe('Tina ');

    act(() => setInputValue(voice(), 'Tina Smith'));
    expect(save().disabled).toBe(false);
  });

  // 【補足】保存が「一部だけ成功」したケース。デーモンはキーを保存した後に有効化（setEnabled）で失敗し、
  // update は例外になる。その後の再取得でキーが保存済みに変わっても、それは自分の書き込みなので
  // 衝突扱いにせず、同じ内容で再試行できることを検証。
  it('re-baselines the request keys after a partially landed save', async () => {
    const setup = setupResult({
      enabled: false,
      keyConfigured: false,
      nativeHost: false,
    });
    setup.update.mockRejectedValueOnce(new Error('setEnabled failed'));
    const container = mount(setup);
    const save = () =>
      container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!;

    act(() =>
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-key')!,
        'K',
      ),
    );
    act(() =>
      container.querySelector<HTMLButtonElement>('[role="switch"]')!.click(),
    );
    expect(save().disabled).toBe(false);

    // The daemon persisted the key and only failed setEnabled after that,
    // so the request rejects while the write stands.
    // （訳）デーモンはキーを永続化した後で setEnabled だけ失敗したので、要求は失敗（reject）するが書き込みは残っている。
    await act(async () => save().click());

    // The refresh comes back with keyConfigured/storedKey flipped by the
    // card's own write. The re-baseline must run against this new status —
    // asserting here, before the refresh promise chain rewinds, would race
    // the effect.
    // （訳）再取得の結果は、このカード自身の書き込みで keyConfigured/storedKey が反転した状態で返ってくる。
    // 基準値の取り直し（re-baseline）はこの新しい status に対して行う必要がある。再取得の Promise チェーンが
    // 戻る前にここで検証すると、effect の実行と競合してしまう。
    act(() =>
      mounted.at(-1)!.root.render(
        <LiveVoiceSettingsCard
          setup={{
            ...setup,
            status: {
              ...setup.status!,
              keyConfigured: true,
              storedKey: true,
            },
          }}
        />,
      ),
    );

    // The card's own write must never be the elsewhere a conflict is
    // reported against: no conflict message, Save stays usable for the
    // enable retry, and the retry carries the same staged fields.
    // （訳）カード自身の書き込みを「他所での変更」とみなして衝突を報告してはならない。衝突メッセージは出さず、
    // 有効化の再試行のために保存ボタンは使えるままにし、再試行では同じ下書き項目を送る。
    expect(container.textContent).not.toContain('settings.liveSetup.conflict');
    expect(save().disabled).toBe(false);
    expect(setup.refresh).toHaveBeenCalled();

    await act(async () => save().click());
    expect(setup.update).toHaveBeenLastCalledWith({
      enabled: true,
      apiKey: { operation: 'replace', value: 'K' },
    });
  });

  // 【補足】状態がまだ読み込まれていない間は、ショートカット入力を無効にする（比較元の値が無いため）。
  it('keeps the shortcut capture disabled until the status loads', () => {
    const setup = { ...setupResult({}), status: undefined };
    const container = mount(setup);
    const capture = container.querySelector<HTMLButtonElement>(
      'button[aria-label="settings.liveShortcut.capture"]',
    )!;
    expect(capture.disabled).toBe(true);
  });

  // 【補足】衝突判定は項目ごと。編集中の voice と無関係な endpoint が裏で変わっても、voice の保存は止めない。
  it('does not block a dirty voice when an unrelated field refreshes', async () => {
    const setup = setupResult({
      voice: 'Tina',
      endpoint: 'https://old.example/v1',
      nativeHost: false,
    });
    const container = mount(setup);
    act(() =>
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-voice')!,
        'Ethan',
      ),
    );
    act(() =>
      mounted.at(-1)!.root.render(
        <LiveVoiceSettingsCard
          setup={{
            ...setup,
            status: { ...setup.status!, endpoint: 'https://new.example/v1' },
          }}
        />,
      ),
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
        .click(),
    );
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({ voice: 'Ethan' });
  });

  // 【補足】キー削除を保留中（未保存）の状態で有効/無効を切り替えても、保留表示と「元に戻す」が残ることを検証。
  // 元に戻せば変更なしとなり保存ボタンは無効。
  it('keeps staged key removal visible and undoable after re-enabling', async () => {
    const setup = setupResult({
      nativeHost: false,
      enabled: true,
      storedKey: true,
    });
    const container = mount(setup);
    const toggle =
      container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => toggle.click());
    act(() => removeKeyButton(container)!.click());
    act(() => toggle.click());
    expect(container.textContent).toContain(
      'settings.liveSetup.keyRemovalPending',
    );
    act(() =>
      Array.from(container.querySelectorAll('button'))
        .find((button) =>
          button.textContent?.includes('settings.liveSetup.undoRemoveKey'),
        )!
        .click(),
    );
    expect(
      container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!
        .disabled,
    ).toBe(true);
    expect(setup.update).not.toHaveBeenCalled();
  });

  // 【補足】ショートカットの解除（Clear）も即保存せず下書きに入れ、他の編集と一緒に保存する。
  it('stages shortcut clearing with other edits', async () => {
    const setup = setupResult({ voice: 'Tina' });
    const container = mount(setup);
    act(() =>
      setInputValue(
        container.querySelector<HTMLInputElement>('#live-realtime-voice')!,
        'Ethan',
      ),
    );
    await act(async () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((el) => el.textContent === 'settings.liveShortcut.clear')!
        .click(),
    );
    expect(setup.update).not.toHaveBeenCalled();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
        .click(),
    );
    expect(setup.update).toHaveBeenCalledExactlyOnceWith({
      voice: 'Ethan',
      shortcut: '',
    });
  });

  // 【補足】API キー・モデル・音声の各欄の表示条件と保存内容を検証するグループ。
  describe('key, model and voice', () => {
    function type(input: HTMLInputElement, value: string): void {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }

    // 【補足】ルートが環境変数からキーを取る場合、キー入力欄の代わりに環境変数名を案内する
    // （入力させても使われない）。ただし保存済みキーがあれば削除（clear）はできる。
    it('names the variable instead of asking for a key the route would ignore', async () => {
      const setup = setupResult({
        keySource: 'route',
        keyEnv: 'DASHSCOPE_API_KEY',
        keyConfigured: true,
        storedKey: true,
        enabled: false,
      });
      const container = mount(setup);

      // The daemon refuses `apiKey: replace` for a route; offering the field
      // would only produce that error.
      // （訳）デーモンはルートに対する `apiKey: replace` を拒否するので、入力欄を出してもそのエラーになるだけ。
      expect(container.querySelector('#live-realtime-key')).toBeNull();
      expect(
        container.querySelector('[data-live-key-route]')?.textContent,
      ).toBe('settings.liveSetup.keyFromEnv');
      // A stored key stays revocable: the daemon accepts `clear` for a route.
      // （訳）保存済みのキーは取り消せるままにする。デーモンはルートに対しても `clear` は受け付ける。
      const remove = removeKeyButton(container);
      expect(remove).toBeDefined();
      act(() => {
        remove?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(setup.update).not.toHaveBeenCalled();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .click(),
      );
      expect(setup.update).toHaveBeenCalledWith({
        apiKey: { operation: 'clear' },
      });
    });

    // 【補足】保存済みキーが無ければ削除ボタンも出さない。
    it('offers no key removal for a route when nothing is stored', () => {
      const container = mount(
        setupResult({
          keySource: 'route',
          keyEnv: 'DASHSCOPE_API_KEY',
          keyConfigured: true,
          enabled: false,
        }),
      );
      // The key lives in the environment; there is nothing to remove.
      // （訳）キーは環境変数にあるので、削除するものは何もない。
      expect(removeKeyButton(container)).toBeUndefined();
    });

    // 【補足】モデルをルート外に変えても、保存済みキーが無ければ削除ボタンは出ない。
    it('still offers no key removal after a model edit leaves the route', async () => {
      const container = mount(
        setupResult({
          keySource: 'route',
          keyEnv: 'DASHSCOPE_API_KEY',
          keyConfigured: true,
          storedKey: false,
          enabled: false,
          model: 'route-model',
          models: [{ id: 'route-model', provider: 'openai' }],
        }),
      );
      // Editing the model onto a non-route id moves the key off the route for
      // the candidate, but nothing is stored, so there is still nothing to
      // remove.
      // （訳）モデルをルートでない id に編集すると、その候補ではキーがルート由来でなくなるが、
      // 保存済みのものは無いので、やはり削除するものは無い。
      await act(async () =>
        click(container.querySelector<HTMLElement>('#live-realtime-model')!),
      );
      await act(async () =>
        click(
          Array.from(
            document.querySelectorAll<HTMLElement>('[role="option"]'),
          ).find((el) =>
            el.textContent?.includes('settings.liveSetup.modelCustom'),
          )!,
        ),
      );
      act(() =>
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-live-model-input]')!,
          'custom-model',
        ),
      );
      expect(removeKeyButton(container)).toBeUndefined();
    });

    // 【補足】ルート外のモデルに変えても、使える保存済みキーがあればキー入力は必須にしない（* を付けない）。
    it('does not mark the key required for a stored key when a model edit leaves the route', async () => {
      const container = mount(
        setupResult({
          keySource: 'route',
          keyEnv: 'DASHSCOPE_API_KEY',
          keyConfigured: true,
          storedKey: true,
          enabled: false,
          model: 'route-model',
          models: [{ id: 'route-model', provider: 'openai' }],
        }),
      );
      await act(async () =>
        click(container.querySelector<HTMLElement>('#live-realtime-model')!),
      );
      await act(async () =>
        click(
          Array.from(
            document.querySelectorAll<HTMLElement>('[role="option"]'),
          ).find((el) =>
            el.textContent?.includes('settings.liveSetup.modelCustom'),
          )!,
        ),
      );
      act(() =>
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-live-model-input]')!,
          'custom-model',
        ),
      );
      // The stored key still applies to the candidate model, so the field is
      // optional: a new key is required only when nothing usable is stored.
      // （訳）保存済みキーは候補モデルにも使えるので、入力は任意。新しいキーが必須になるのは、
      // 使える保存済みキーが無いときだけ。
      const key =
        container.querySelector<HTMLInputElement>('#live-realtime-key')!;
      expect(key.getAttribute('aria-required')).not.toBe('true');
      expect(
        container.querySelector(
          'label[for="live-realtime-key"] .text-destructive',
        ),
      ).toBeNull();
    });

    // 【補足】モデル名が曖昧で解決できない（modelError あり）状態でも、保存済みキーは削除できる。
    it('keeps a stored key revocable while the model does not resolve', async () => {
      const setup = setupResult({
        enabled: false,
        keySource: 'settings',
        keyConfigured: false,
        storedKey: true,
        model: 'omni-realtime',
        models: [
          { id: 'omni-realtime', provider: 'openai' },
          { id: 'omni-realtime', provider: 'dashscope-intl' },
        ],
        modelError:
          "experimental.liveVoice.model 'omni-realtime' matches more than one realtimeOnly route; qualify it as provider:modelId.",
      });
      const container = mount(setup);

      // keyConfigured is false here, yet the stored key exists and the
      // daemon accepts `clear` — hiding Remove would strand it.
      // （訳）ここでは keyConfigured は false だが、保存済みキーは存在し、デーモンは `clear` を受け付ける。
      // 削除ボタンを隠すと、そのキーを消す手段がなくなってしまう。
      const remove = removeKeyButton(container);
      expect(remove).toBeDefined();
      act(() => {
        remove?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(setup.update).not.toHaveBeenCalled();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .click(),
      );
      expect(setup.update).toHaveBeenCalledWith({
        apiKey: { operation: 'clear' },
      });
    });

    // 【補足】最初の状態が届くまでキー入力欄を出さない。
    it('withholds the key input until the first status arrives', () => {
      const container = mount({ ...setupResult({}), status: undefined });
      // The key's source is unknown during the initial load; rendering the
      // input would invite a write the daemon may refuse (route models).
      // （訳）初回読み込み中はキーの出どころが不明。入力欄を出すと、デーモンが拒否するかもしれない
      // 書き込み（ルートモデルの場合）を誘ってしまう。
      expect(container.querySelector('#live-realtime-key')).toBeNull();
    });

    // 【補足】ルートの設定自体が不正でキーを作れない場合（keyError）、「環境変数が未設定」ではなく本当の原因を表示する。
    it('reports why a route cannot produce a credential instead of blaming the environment', () => {
      const container = mount(
        setupResult({
          keySource: 'route',
          keyConfigured: false,
          keyError:
            "Live Voice model 'omni-realtime' must declare baseUrl and envKey in modelProviders.",
        }),
      );
      expect(container.querySelector('[data-live-key-route]')).toBeNull();
      expect(container.textContent).not.toContain(
        'settings.liveSetup.keyFromEnvMissing',
      );
      expect(
        container.querySelector('[data-live-key-error]')?.textContent,
      ).toContain('must declare baseUrl and envKey');
    });

    // 【補足】本物の i18n Provider を使い、案内文に環境変数名が埋め込まれることを確認。
    it('names the route key variable in the rendered sentence', () => {
      const container = mount(
        setupResult({
          keySource: 'route',
          keyEnv: 'DASHSCOPE_API_KEY',
          keyConfigured: true,
          enabled: false,
        }),
        { i18n: true },
      );
      expect(
        container.querySelector('[data-live-key-route]')?.textContent,
      ).toContain('DASHSCOPE_API_KEY');
    });

    it('says the variable is unset rather than just "not configured"', () => {
      const container = mount(
        setupResult({
          keySource: 'route',
          keyEnv: 'DASHSCOPE_API_KEY',
          keyConfigured: false,
        }),
      );
      expect(
        container.querySelector('[data-live-key-route]')?.textContent,
      ).toBe('settings.liveSetup.keyFromEnvMissing');
    });

    it.each(['settings', undefined] as const)(
      // 【補足】keySource が 'settings' または未定義（古いデーモン）ならキー入力欄を出す。
      'keeps the key field when keySource is %s (older daemons omit it)',
      (keySource) => {
        const container = mount(setupResult({ keySource }));
        expect(container.querySelector('#live-realtime-key')).not.toBeNull();
        expect(container.querySelector('[data-live-key-route]')).toBeNull();
      },
    );

    // 【補足】モデルが解決できない間はキー入力欄を隠し、エラー表示で対処方法を伝える。
    it('hides the key input while the configured model does not resolve', () => {
      const container = mount(
        setupResult({
          keySource: 'settings',
          keyConfigured: false,
          model: 'omni-realtime',
          models: [
            { id: 'omni-realtime', provider: 'openai' },
            { id: 'omni-realtime', provider: 'dashscope-intl' },
          ],
          modelError:
            "experimental.liveVoice.model 'omni-realtime' matches more than one realtimeOnly route; qualify it as provider:modelId.",
        }),
      );

      // applyUpdate refuses `apiKey: replace` with invalid_live_model here;
      // the modelError alert carries the remediation on its own.
      // （訳）この状態ではデーモンの applyUpdate が `apiKey: replace` を invalid_live_model で拒否する。
      // 対処方法は modelError のアラートだけで伝わる。
      expect(container.querySelector('#live-realtime-key')).toBeNull();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'matches more than one realtimeOnly route',
      );
    });

    // 【補足】変更した項目（voice）だけを、空白を除いて送る。変更が無い間は保存ボタンは無効。
    it('saves a changed voice and nothing else', async () => {
      const setup = setupResult({ voice: 'Tina' });
      const container = mount(setup);
      const input = container.querySelector<HTMLInputElement>(
        '#live-realtime-voice',
      )!;
      const save = container.querySelector<HTMLButtonElement>(
        '[data-live-settings-save]',
      )!;
      expect(input.value).toBe('Tina');
      expect(save.disabled).toBe(true);

      type(input, '  Ethan ');
      expect(save.disabled).toBe(false);
      await act(async () => {
        save.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(setup.update).toHaveBeenCalledExactlyOnceWith({ voice: 'Ethan' });
    });

    // 【補足】保存が失敗しても入力した値は消さない（修正して再保存できるように）。
    it('retains the draft voice when the provider rejects the configuration', async () => {
      const setup = setupResult({ voice: 'Tina' });
      vi.mocked(setup.update).mockRejectedValueOnce(new Error('unknown voice'));
      const container = mount(setup);
      const input = container.querySelector<HTMLInputElement>(
        '#live-realtime-voice',
      )!;
      type(input, 'Nope');
      await act(async () => {
        container
          .querySelector('[data-live-settings-save]')!
          .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(input.value).toBe('Nope');
    });

    // 【補足】モデルが解決できない間は voice の変更も拒否されるので、入力欄を無効にする。
    it('makes the voice control read-only while the model does not resolve', () => {
      const container = mount(
        setupResult({
          voice: 'Tina',
          models: [],
          modelError:
            "experimental.liveVoice.model 'openai:gpt-realtime' names no realtimeOnly route under modelProviders.openai.",
        }),
      );
      const input = container.querySelector<HTMLInputElement>(
        '#live-realtime-voice',
      );
      // Every voice change is refused invalid_live_model here; offering the
      // control would only discard what the user typed.
      // （訳）ここでは voice の変更はすべて invalid_live_model で拒否される。入力欄を出しても、
      // ユーザーが入力した内容を捨てることになるだけ。
      expect(input?.disabled).toBe(true);
      expect(
        container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .disabled,
      ).toBe(true);
    });

    // 【補足】voice の選択に未対応の古いデーモンでは、voice 欄を無効にする。
    it('offers no voice control when the daemon predates selectable voices', () => {
      const container = mount(setupResult({}));
      const input = container.querySelector<HTMLInputElement>(
        '#live-realtime-voice',
      );
      // `voice` is absent on daemons predating #12173; an update there is
      // refused with empty_live_setup_update, so the control must not invite
      // one.
      // （訳）#12173 より前のデーモンには `voice` が無く、そこへの更新は empty_live_setup_update で
      // 拒否されるので、入力を誘ってはいけない。
      expect(input?.disabled).toBe(true);
      expect(
        container.querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .disabled,
      ).toBe(true);
    });

    it('notes that model and voice changes apply to the next call', () => {
      const container = mount(setupResult({ enabled: true, voice: 'Tina' }));
      expect(container.textContent).toContain(
        'settings.liveSetup.appliesNextCall',
      );
    });

    // 【補足】ルートが 1 つも無くても、モデル選択には現在の設定値と「その他のモデル id」が並ぶ。
    it('offers the configured model and another id even without routes', async () => {
      const single = mount(setupResult({ model: 'omni-realtime', models: [] }));
      const trigger = single.querySelector<HTMLElement>('#live-realtime-model');
      expect(trigger?.getAttribute('role')).toBe('combobox');
      expect(trigger?.textContent).toContain('omni-realtime');

      await act(async () => {
        click(trigger!);
        await Promise.resolve();
      });
      const labels = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="option"]'),
      ).map((option) => option.textContent);
      expect(labels).toEqual([
        'omni-realtime',
        'settings.liveSetup.modelCustom',
      ]);
    });

    it('lists routes by name in the picker', () => {
      const several = mount(
        setupResult({
          model: 'omni-realtime',
          models: [
            { id: 'omni-realtime', provider: 'openai', name: 'Omni Realtime' },
            { id: 'omni-flash-realtime', provider: 'openai' },
          ],
        }),
      );
      const picker = several.querySelector('#live-realtime-model');
      expect(picker?.textContent).toContain('Omni Realtime');
    });

    // 【補足】「その他のモデル id」を選ぶと入力欄が出て、入力した id（空白除去後）を保存する。
    it('saves a typed model id picked through "other model id"', async () => {
      const setup = setupResult({ models: [] });
      const container = mount(setup);
      await act(async () => {
        click(container.querySelector<HTMLElement>('#live-realtime-model')!);
        await Promise.resolve();
      });
      const other = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="option"]'),
      ).find((option) =>
        option.textContent?.includes('settings.liveSetup.modelCustom'),
      );
      await act(async () => {
        click(other!);
        await Promise.resolve();
      });
      const input = container.querySelector<HTMLInputElement>(
        '[data-live-model-input]',
      );
      if (!input) throw new Error('custom model input was not rendered');
      act(() => setInputValue(input, ' qwen3-omni-flash-realtime '));
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .click();
        await Promise.resolve();
      });

      expect(setup.update).toHaveBeenCalledWith({
        model: 'qwen3-omni-flash-realtime',
      });
    });

    // 【補足】同じ id が複数プロバイダーにある場合、選んだ選択肢は "provider:id" 形式で保存される。
    it('saves the qualified model picked from the picker', async () => {
      const setup = setupResult({
        model: 'omni-realtime',
        models: [
          { id: 'omni-realtime', provider: 'openai' },
          { id: 'omni-realtime', provider: 'dashscope-intl' },
        ],
        modelError:
          "experimental.liveVoice.model 'omni-realtime' matches more than one realtimeOnly route; qualify it as provider:modelId.",
      });
      const container = mount(setup);
      const trigger = container.querySelector<HTMLElement>('[role="combobox"]');
      if (!trigger) throw new Error('model picker was not rendered');

      await act(async () => {
        click(trigger);
        await Promise.resolve();
      });
      const option = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="option"]'),
      ).find((candidate) => candidate.textContent?.includes('dashscope-intl'));
      if (!option) throw new Error('qualified option was not rendered');
      await act(async () => {
        click(option);
        await Promise.resolve();
      });

      expect(setup.update).not.toHaveBeenCalled();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .click(),
      );
      expect(setup.update).toHaveBeenCalledWith({
        model: 'dashscope-intl:omni-realtime',
      });
    });

    // 【補足】ここから数件はモデル欄のヒント文の表示条件（ルートが無いとき・解決エラー時に出し、
    // 状態未取得や route 一覧未対応の古いデーモンでは出さない）。
    it('explains how to get a picker when no realtime route exists', () => {
      const container = mount(setupResult({ models: [] }));
      expect(container.textContent).toContain('settings.liveSetup.modelHint');
    });

    it('shows the model hint next to the resolution error', () => {
      const container = mount(
        setupResult({
          models: [],
          modelError:
            "experimental.liveVoice.model 'openai:gpt-realtime' names no realtimeOnly route under modelProviders.openai.",
        }),
      );
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'names no realtimeOnly route',
      );
      expect(container.textContent).toContain('settings.liveSetup.modelHint');
    });

    it('shows no model hint before the status has loaded', () => {
      const container = mount({ ...setupResult({}), status: undefined });
      expect(container.textContent).not.toContain(
        'settings.liveSetup.modelHint',
      );
    });

    it('shows no model hint on a daemon that predates the route list', () => {
      // `models` absent means "older daemon": no configuration change can
      // produce a picker there, so the instruction would be a dead end.
      // （訳）`models` が無いのは古いデーモンという意味。そこではどんな設定変更をしても選択肢は出ないので、
      // 案内しても行き止まりになる。
      const container = mount(setupResult({}));
      expect(container.textContent).not.toContain(
        'settings.liveSetup.modelHint',
      );
    });

    it('shows why the configured model does not resolve', () => {
      const container = mount(
        setupResult({
          models: [
            { id: 'omni-realtime', provider: 'openai' },
            { id: 'omni-realtime', provider: 'dashscope-intl' },
          ],
          model: 'omni-realtime',
          modelError:
            "experimental.liveVoice.model 'omni-realtime' matches more than one realtimeOnly route; qualify it as provider:modelId.",
        }),
      );
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'matches more than one realtimeOnly route',
      );
    });
  });

  // 【補足】接続先エンドポイント（DashScope 等の API ベース URL）欄のテストグループ。
  // デーモンが endpoint を返さなければ欄を出さず、ルートの場合は読み取り専用で表示する。
  describe('endpoint', () => {
    const dedicated =
      'https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';

    function endpointInput(container: HTMLElement): HTMLInputElement {
      const input = container.querySelector<HTMLInputElement>(
        '#live-realtime-endpoint',
      );
      if (!input) throw new Error('endpoint input was not rendered');
      return input;
    }

    async function save(container: HTMLElement): Promise<void> {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
          .click();
        await Promise.resolve();
      });
    }

    it('hides the control on daemons that do not report an endpoint', () => {
      const container = mount(setupResult({}));
      expect(container.querySelector('[data-live-endpoint]')).toBeNull();
    });

    // 【補足】欄の並び順（エンドポイント → キー → モデル → 音声）と、未設定時は空欄で既定 URL をプレースホルダー表示することを検証。
    it('comes first, next to the key, and starts empty with the default as a hint', () => {
      const container = mount(setupResult({ endpoint: '' }));
      const input = endpointInput(container);
      expect(input.value).toBe('');
      expect(input.placeholder).toBe(
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      );
      const fields = Array.from(
        container.querySelectorAll(
          '#live-realtime-endpoint, #live-realtime-key, #live-realtime-model, #live-realtime-voice',
        ),
      ).map((element) => element.id);
      expect(fields).toEqual([
        'live-realtime-endpoint',
        'live-realtime-key',
        'live-realtime-model',
        'live-realtime-voice',
      ]);
    });

    it('saves a base URL together with a key typed next to it', async () => {
      const setup = setupResult({ endpoint: '' });
      const container = mount(setup);
      act(() =>
        setInputValue(
          container.querySelector<HTMLInputElement>('#live-realtime-key')!,
          'dedicated-secret',
        ),
      );
      act(() => setInputValue(endpointInput(container), ` ${dedicated} `));
      await save(container);

      expect(setup.update).toHaveBeenCalledWith({
        endpoint: dedicated,
        apiKey: { operation: 'replace', value: 'dedicated-secret' },
      });
    });

    // 【補足】保存済みの URL を空にして保存すると endpoint: '' が送られ、既定に戻る。
    it('clears a stored base URL back to the default', async () => {
      const setup = setupResult({ endpoint: dedicated });
      const container = mount(setup);
      const input = endpointInput(container);
      expect(input.value).toBe(dedicated);
      const button = container.querySelector<HTMLButtonElement>(
        '[data-live-settings-save]',
      )!;
      expect(button.disabled).toBe(true);

      act(() => setInputValue(input, ''));
      expect(button.disabled).toBe(false);
      await save(container);

      expect(setup.update).toHaveBeenCalledWith({ endpoint: '' });
    });

    // 【補足】許可されていないホストの URL が保存されている場合、デーモンからのエラー（endpointError）を表示する。
    it('names a stored endpoint a call would refuse', () => {
      const container = mount(
        setupResult({
          endpoint: 'https://example.com/compatible-mode/v1',
          endpointError:
            'The endpoint must be a DashScope or Model Studio (*.maas.aliyuncs.com) base URL, such as https://dashscope.aliyuncs.com/compatible-mode/v1.',
        }),
      );
      expect(
        container.querySelector('[data-live-endpoint-error]')?.textContent,
      ).toContain('DashScope or Model Studio');
    });

    it('shows a route base URL read-only', () => {
      const container = mount(
        setupResult({
          endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          keySource: 'route',
          keyEnv: 'DASHSCOPE_API_KEY',
        }),
      );
      const section = container.querySelector('[data-live-endpoint]')!;
      expect(section.querySelector('input')).toBeNull();
      expect(section.textContent).toContain(
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      );
      expect(section.textContent).toContain(
        'settings.liveSetup.endpointFromRoute',
      );
    });
  });
});

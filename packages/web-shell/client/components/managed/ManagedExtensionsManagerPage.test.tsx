// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type {
  ManagedExtensionCatalog,
  ManagedExtensionSnapshot,
} from './managed-extension-types';
import { I18nProvider } from '../../i18n';
import { ManagedExtensionsManagerPage } from './ManagedExtensionsManagerPage';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';

// 【補足】このファイルの役割: マネージドモードの拡張機能管理画面 ManagedExtensionsManagerPage.tsx のテスト。
// ワークスペースの拡張カタログ（公開済みパッケージ）から、現在のセッションで使うパッケージをチェックボックスで
// 選び「Apply selection」でセッション構成に反映する。反映（apply）は楽観的排他制御
// （expectedConfigRevision: 期待する構成リビジョン）と冪等キー（idempotencyKey）で守られ、
// 結果が不確定な失敗では「元のリクエストを再試行」、確定的な拒否では最新状態を取り直して新規リクエストにする。
// その振る舞いと、静的スキル一覧の表示、32 パッケージの上限、セッション切替時の古い応答の破棄を検証する。
// 呼び出し元は extensions/ExtensionsManagerPage.tsx（マネージドモード時に切り替わる）と plugins/PluginManagerPage.tsx。
// 【補足】daemon 用ワークスペースは使わない（マネージドモード）ので、useOptionalWorkspace は undefined を返すモックにする。
vi.mock('../../daemon-react-sdk', () => ({
  useOptionalWorkspace: () => undefined,
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let container: HTMLDivElement;
let root: Root;
// 【補足】公開済みパッケージを特定するピン（拡張 ID・パッケージのリビジョン・ダイジェスト）。
const pin = {
  extensionId: 'ext_00000000-0000-4000-8000-000000000001',
  packageRevision: 1,
  packageDigest: 'a'.repeat(64),
};
const catalog: ManagedExtensionCatalog = {
  supported: true,
  extensions: [
    {
      pin,
      manifest: {
        schemaVersion: 1,
        compilerVersion: 1,
        name: 'Example',
        version: '1',
        target: { platform: 'linux', arch: 'x64' },
        components: ['skills'],
      },
    },
  ],
};

// 【補足】指定セッションの拡張構成スナップショット（Example パッケージが有効、構成リビジョン 1）を作る。
function snapshot(sessionId: string): ManagedExtensionSnapshot {
  return {
    sessionId,
    supported: true,
    revision: 1,
    extensions: [pin],
    requestedExtensions: [pin],
  };
}
// 【補足】拡張機能 API のモック一式と、それを持つプロバイダー（value）を返す。テストから個々のモックを操作できるよう両方返す。
function provider() {
  const extensions = {
    storageScope: 'test',
    list: vi.fn(async () => catalog),
    query: vi.fn(async (id: string) => snapshot(id)),
    apply: vi.fn(),
    resume: vi.fn(),
    publish: vi.fn(),
    settings: vi.fn(async () => ({ settingsRevision: 5, configuredKeys: [] })),
    saveSettings: vi.fn(),
  };
  return {
    extensions,
    value: { extensions } as unknown as ManagedAgentProvider,
  };
}
// 【補足】管理画面を描画する。view で表示タブ（拡張機能 / MCP / スキル）を切り替える。
async function render(
  value: ManagedAgentProvider,
  sessionId = 'session-a',
  view: 'extensions' | 'mcp' | 'skills' = 'extensions',
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedExtensionsManagerPage
          provider={value}
          workspaceId="workspace"
          sessionId={sessionId}
          view={view}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
}
// 【補足】Example のチェックボックスが操作可能（読み込み完了）になるまで待つ。
async function ready() {
  await vi.waitFor(() =>
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="Example"]')
        ?.disabled,
    ).toBe(false),
  );
}
beforeEach(() => {
  sessionStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

// 【補足】スキル一覧の再読み込みが失敗しても、直前に取得できた一覧（fixed-skill）を消さずにエラーだけ表示することを検証。
it('keeps the last good static skills and shows an error when refresh fails', async () => {
  const target = provider();
  const list = vi
    .fn()
    .mockResolvedValueOnce({
      skills: [{ name: 'fixed-skill', description: 'Fixed instructions' }],
    })
    .mockRejectedValueOnce(new Error('request failed'));
  target.value.skills = { list } as unknown as ManagedAgentProvider['skills'];
  await render(target.value, 'session-a', 'skills');
  await vi.waitFor(() =>
    expect(container.textContent).toContain('fixed-skill'),
  );
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
      .click(),
  );
  await vi.waitFor(() =>
    expect(container.textContent).toContain(
      'The request could not be confirmed. Refresh status or retry the original request.',
    ),
  );
  expect(container.textContent).toContain('fixed-skill');
  expect(target.extensions.list).toHaveBeenCalledTimes(2);
  expect(target.extensions.query).toHaveBeenCalledTimes(2);
});

// 【補足】1 セッションで選べるパッケージは 32 個まで。上限に達すると 33 個目のチェックボックスと
// 「保存済み設定を使う」ボタンが無効になり、1 つ外すと再び選べることを検証。
it('limits checkbox and saved-settings additions to 32 selected packages', async () => {
  const target = provider();
  const entries = Array.from({ length: 33 }, (_, index) => ({
    ...catalog.extensions[0]!,
    pin: {
      ...pin,
      extensionId: `ext_00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    },
    manifest: {
      ...catalog.extensions[0]!.manifest,
      name: `Package ${index + 1}`,
    },
  }));
  target.extensions.list.mockResolvedValue({ ...catalog, extensions: entries });
  target.extensions.query.mockImplementation(async (id) => ({
    ...snapshot(id),
    extensions: entries.slice(0, 32).map((entry) => entry.pin),
    requestedExtensions: entries.slice(0, 32).map((entry) => entry.pin),
  }));
  await render(target.value);
  const last = () =>
    container.querySelector<HTMLInputElement>('[aria-label="Package 33"]')!;
  await vi.waitFor(() => expect(last()).toBeDefined());
  expect(last().disabled).toBe(true);
  const buttons = [
    ...container.querySelectorAll<HTMLButtonElement>('button'),
  ].filter((item) => item.textContent === 'Settings');
  await act(async () => buttons.at(-1)!.click());
  const useSettings = () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent === 'Use saved settings revision 5',
    )!;
  await vi.waitFor(() => expect(useSettings()).toBeDefined());
  expect(useSettings().disabled).toBe(true);
  const close = [
    ...document.querySelectorAll<HTMLButtonElement>('button'),
  ].find((item) => item.textContent === 'Close')!;
  await act(async () => close.click());
  await act(async () =>
    container
      .querySelector<HTMLInputElement>('[aria-label="Package 1"]')!
      .click(),
  );
  expect(last().disabled).toBe(false);
  await act(async () => last().click());
  expect(last().checked).toBe(true);
  expect(
    [
      ...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ].filter((item) => item.checked),
  ).toHaveLength(32);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

// 【補足】パッケージ選択と apply の状態管理を検証するグループ。
describe('Managed extension selection', () => {
  // 【補足】「すべて外す」という空の要求が回復待ち（recovery_required）の場合、まだ有効な古いパッケージに
  // 引きずられてチェックを付け直したり、勝手に apply したりしないことを検証。
  it('preserves an explicitly empty pending selection while old packages remain active', async () => {
    const target = provider();
    target.extensions.query.mockImplementation(async (id) => ({
      ...snapshot(id),
      requestedExtensions: [],
      operation: {
        operationId: '00000000-0000-4000-8000-000000000001',
        state: 'recovery_required',
        mode: 'apply',
        revision: 2,
      },
    }));
    await render(target.value);
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Recovery blocked'),
    );
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="Example"]')
        ?.checked,
    ).toBe(false);
    expect(target.extensions.apply).not.toHaveBeenCalled();
  });

  // 【補足】セッション a から b に切り替えたら a への照会を AbortSignal で中断し、遅れて届いた a の応答で表示を上書きしないことを検証。
  it('aborts the previous target and discards its late response', async () => {
    const target = provider();
    let resolveOld!: (value: ManagedExtensionSnapshot) => void;
    target.extensions.query.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    await render(target.value);
    await render(target.value, 'session-b');
    await ready();
    const oldSignal = target.extensions.query.mock.calls[0]?.[1] as
      | { signal?: AbortSignal }
      | undefined;
    expect(oldSignal?.signal?.aborted).toBe(true);
    await act(async () =>
      resolveOld({ ...snapshot('session-a'), requestedExtensions: [] }),
    );
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="Example"]')
        ?.checked,
    ).toBe(true);
  });

  // 【補足】apply の応答が失われた（結果不明）場合、「元のリクエストを再試行」で同じ選択・同じ冪等キーを再送することを検証
  // （サーバー側で二重適用されないようにするため）。
  it('retries an unknown apply with the original selection and idempotency key', async () => {
    const target = provider();
    target.extensions.apply
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(snapshot('session-a'));
    await render(target.value);
    await ready();
    await act(async () =>
      container
        .querySelector<HTMLInputElement>('[aria-label="Example"]')!
        .click(),
    );
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find(
        (item) => item.textContent === label,
      )!;
    await act(async () => button('Apply selection').click());
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Retry original request'),
    );
    await act(async () => button('Retry original request').click());
    await vi.waitFor(() =>
      expect(target.extensions.apply).toHaveBeenCalledTimes(2),
    );
    expect(target.extensions.apply.mock.calls[0]?.slice(0, 2)).toEqual(
      target.extensions.apply.mock.calls[1]?.slice(0, 2),
    );
    expect(target.extensions.apply.mock.calls[0]?.[2].idempotencyKey).toBe(
      target.extensions.apply.mock.calls[1]?.[2].idempotencyKey,
    );
  });

  // 【補足】新しいパッケージリビジョンへ更新するとき、紐づく設定リビジョン（settingsRevision: 5）を引き継ぐことを検証。
  it('keeps the exact settings revision when selecting a newer package', async () => {
    const target = provider();
    target.extensions.list.mockResolvedValue({
      ...catalog,
      extensions: catalog.extensions.map((entry) => ({
        ...entry,
        pin: { ...pin, packageRevision: 2, packageDigest: 'b'.repeat(64) },
      })),
    });
    target.extensions.query.mockImplementation(async (id) => ({
      ...snapshot(id),
      extensions: [{ ...pin, settingsRevision: 5 }],
      requestedExtensions: [{ ...pin, settingsRevision: 5 }],
    }));
    target.extensions.apply.mockResolvedValue(snapshot('session-a'));
    await render(target.value);
    await ready();
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find(
        (item) => item.textContent === label,
      )!;
    await act(async () => button('Update selected extension').click());
    await act(async () => button('Apply selection').click());
    await vi.waitFor(() => expect(target.extensions.apply).toHaveBeenCalled());
    expect(target.extensions.apply.mock.calls[0]?.[1]).toEqual({
      expectedConfigRevision: 1,
      extensions: [
        {
          ...pin,
          packageRevision: 2,
          packageDigest: 'b'.repeat(64),
          settingsRevision: 5,
        },
      ],
    });
  });
});

// 【補足】構成リビジョンの競合（409）は確定的な拒否なので、最新状態を取り直して操作をロック解除し、ジャーナルを消し、
// 次の apply は新しいリビジョンと新しい冪等キーで送ることを検証。
it.each(['extension_config_revision_conflict'])(
  'refreshes and unlocks a definitive %s rejection for a new request',
  async (code) => {
    const target = provider();
    target.extensions.apply.mockRejectedValue(
      new JavaManagedAgentHttpError(409, code, 'Refresh current configuration'),
    );
    target.extensions.query
      .mockResolvedValueOnce(snapshot('session-a'))
      .mockResolvedValue({ ...snapshot('session-a'), revision: 2 });
    await render(target.value);
    await ready();
    const checkbox = () =>
      container.querySelector<HTMLInputElement>('[aria-label="Example"]')!;
    await act(async () => checkbox().click());
    const apply = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Apply selection',
    )!;
    await act(async () => apply.click());
    await vi.waitFor(() =>
      expect(target.extensions.apply).toHaveBeenCalledTimes(1),
    );
    await vi.waitFor(() =>
      expect(target.extensions.query).toHaveBeenCalledTimes(2),
    );
    expect(checkbox().disabled).toBe(false);
    expect(container.textContent).not.toContain('Retry original request');
    expect(
      sessionStorage.getItem(
        'managed-extension-apply:test:workspace:session-a',
      ),
    ).toBeNull();
    target.extensions.apply.mockResolvedValueOnce(snapshot('session-a'));
    await act(async () => checkbox().click());
    await act(async () => apply.click());
    expect(
      target.extensions.apply.mock.calls[1]?.[1].expectedConfigRevision,
    ).toBe(2);
    expect(target.extensions.apply.mock.calls[1]?.[2].idempotencyKey).not.toBe(
      target.extensions.apply.mock.calls[0]?.[2].idempotencyKey,
    );
  },
);

// 【補足】受理やコミットの成否が不確定なエラー（コミット競合・プロトコル更新要求・結果不明 503）では、
// 元の apply を保持して選択をロックし、再試行時に同じ冪等キーを使うことを検証。
// テスト名の `$code` は each に渡したオブジェクトの code プロパティで置き換えられる。
it.each([
  new JavaManagedAgentHttpError(
    409,
    'hosted_extension_configuration_conflict',
    'Commit conflict',
  ),
  new JavaManagedAgentHttpError(
    409,
    'extension_selection_upgrade_required',
    'Unsupported selection protocol',
  ),
  new JavaManagedAgentHttpError(
    503,
    'session_config_outcome_unknown',
    'Query original operation',
  ),
])(
  'preserves an original apply when admission or commit is uncertain: $code',
  async (error) => {
    const target = provider();
    target.extensions.apply
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(snapshot('session-a'));
    await render(target.value);
    await ready();
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find(
        (item) => item.textContent === label,
      )!;
    await act(async () => button('Apply selection').click());
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Retry original request'),
    );
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="Example"]')!
        .disabled,
    ).toBe(true);
    await act(async () => button('Retry original request').click());
    expect(target.extensions.apply.mock.calls[1]?.[2].idempotencyKey).toBe(
      target.extensions.apply.mock.calls[0]?.[2].idempotencyKey,
    );
  },
);

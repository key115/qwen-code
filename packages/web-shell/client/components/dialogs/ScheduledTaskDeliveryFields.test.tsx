// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonChannelDelivery,
  DaemonChannelTypeDescriptor,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: ScheduledTaskDeliveryFields.tsx（スケジュールタスクの結果を外部チャネルへ配信する
// 「配信先」入力欄。ScheduledTasksDialog.tsx のタスク編集フォームから描画される）のテスト。
// 特に「既定配信先（defaultDeliveryTarget）を宣言するチャネル種別」（例: 設定で送信先グループが固定される
// DingTalk Webhook）の扱いを検証する:
// 1. チャネルを選ぶだけで既定配信先が入り、ID 入力欄・連絡先候補の取得は不要になる
// 2. 保存済みの配信先は、描画しただけでは書き換えない（onChange を勝手に呼ばない）
// 3. 既定配信先と食い違う保存値は保持し、ユーザーが明示的に「既定の配信先を使う」を押すまで修復しない
// 4. チャネル一覧の読み込み中・欠落時・カタログ未対応時も保存値を失わない
// デーモン通信フック useChannels と useWorkspaceActions はモックに差し替え、返す値をテストごとに制御する。

// 【補足】vi.hoisted() は vi.mock() と同様にファイル先頭へ巻き上げられて実行されるため、vi.mock のファクトリ内から
// 参照するモック関数はここで作る（通常の const だと、ファクトリ実行時にまだ初期化されていない）。
const { useChannels, actions } = vi.hoisted(() => ({
  useChannels: vi.fn(),
  actions: { listChannelObservedContacts: vi.fn() },
}));

// 【補足】デーモン用 React SDK をモックに置き換える。useChannels はチャネル一覧、actions.listChannelObservedContacts は
// 観測済み連絡先（過去にやり取りしたユーザー/グループ）の取得 API。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannels,
  useWorkspaceActions: () => actions,
}));

// 【補足】モック適用後にテスト対象を動的 import する（トップレベル await。ESM で使える）。
const { ScheduledTaskDeliveryFields } = await import(
  './ScheduledTaskDeliveryFields'
);
const { I18nProvider } = await import('../../i18n');

// 【補足】act() 前提の環境であることを React に伝える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト用データ:
// - configuredTarget: チャネル種別が宣言する既定配信先（type: 'chat', id: 'default'）。
//   `as const` は 'chat' を string ではなくリテラル型として扱わせる指定。
// - webhookType: 既定配信先を持つ送信専用（outboundOnly）のチャネル種別 'dingtalk-webhook' のカタログ項目。
// - instances: 設定済みのチャネル。'webhook-bot' は既定配信先あり、'app-bot'（アプリ型ボット）は手動入力が必要、
//   'receiver' は汎用 Webhook（テストによってはカタログに追加する）。
// - configuredDelivery: 'webhook-bot' の既定配信先を指す配信設定（チャネル選択時に期待される値）。
const configuredTarget = {
  type: 'chat' as const,
  id: 'default',
  label: 'Configured DingTalk group',
};
const webhookType: DaemonChannelTypeDescriptor = {
  type: 'dingtalk-webhook',
  displayName: 'DingTalk webhook',
  manageable: true,
  fields: [],
  outboundOnly: true,
  defaultDeliveryTarget: configuredTarget,
};
const instances = {
  'webhook-bot': { config: { type: 'dingtalk-webhook' } },
  'app-bot': { config: { type: 'dingtalk' } },
  receiver: { config: { type: 'generic-webhook' } },
};
const configuredDelivery: DaemonChannelDelivery = {
  kind: 'channel',
  target: { channelName: 'webhook-bot', type: 'chat', id: 'default' },
};

describe('ScheduledTaskDeliveryFields configured destinations', () => {
  let root: Root;
  let container: HTMLDivElement;
  const onChange = vi.fn();
  let catalog: DaemonChannelTypeDescriptor[];

  // 【補足】各テストの前にモックの呼び出し履歴を消し、カタログを webhookType だけに戻し、useChannels は
  // 読み込み済み・エラーなしの状態を返すようにする。連絡先候補は空で即解決させる。
  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    catalog = [webhookType];
    useChannels.mockImplementation(() => ({
      data: { catalog, snapshot: { instances } },
      catalog,
      channels: instances,
      loading: false,
      error: undefined,
    }));
    actions.listChannelObservedContacts.mockResolvedValue({
      users: [],
      groups: [],
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  // 【補足】配信設定 delivery を渡してコンポーネントを描画するヘルパー。overrides で一部の props を上書きでき
  // （Partial<ComponentProps<...>> は「コンポーネントの props 型の全プロパティを省略可能にした型」）、language で
  // 表示言語を切り替える。同じ root に再描画すると props 更新（親の再レンダー）を模擬できる。
  async function render(
    delivery: DaemonChannelDelivery | null,
    overrides: Partial<ComponentProps<typeof ScheduledTaskDeliveryFields>> = {},
    language: 'en' | 'zh-CN' = 'en',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
          <ScheduledTaskDeliveryFields
            delivery={delivery}
            onChange={onChange}
            available
            observedContactsAvailable
            workspaceId="secondary"
            workspaceCwd="/repo/secondary"
            workspaceMissing={false}
            perRun={false}
            disabled={false}
            {...overrides}
          />
        </I18nProvider>,
      );
    });
  }

  // 【補足】チャネル選択の <select> の値を変えて change イベントを送る（ユーザーのチャネル選択を模擬）。
  function selectChannel(value: string) {
    const select = container.querySelector<HTMLSelectElement>(
      '#scheduled-task-delivery-channel',
    )!;
    act(() => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  // 【補足】ID 入力欄に値を入力し、onChange に渡された最新の配信設定で再描画する（制御コンポーネントの親の動きを模擬）。
  // React が input に仕込む値の追跡機構を通すため、プロトタイプのネイティブなセッター経由で値を設定している。
  async function editTargetId(value: string) {
    const input = container.querySelector<HTMLInputElement>(
      '#scheduled-task-delivery-id',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await render(onChange.mock.lastCall![0]);
  }

  // 【補足】既定配信先を持つチャネルを選ぶと onChange に既定配信先がそのまま渡り、描画後は「このチャネルに設定された
  // グループへ送信」というヒントだけを表示し、種別/ID 入力欄・候補欄を出さず、連絡先 API も呼ばないことを検証する。
  // 未選択（null）で描画しただけでは onChange が呼ばれないことと、useChannels に渡す引数も確認する。
  it('selects the declared target without requiring or fabricating contacts', async () => {
    await render(null);
    expect(onChange).not.toHaveBeenCalled();
    selectChannel('webhook-bot');
    expect(onChange).toHaveBeenLastCalledWith(configuredDelivery);
    await render(configuredDelivery);
    expect(container.textContent).toContain(
      'Messages are sent to the group configured for this Channel.',
    );
    expect(container.textContent).not.toContain(configuredTarget.label);
    expect(container.textContent).not.toContain('webhook-bot · Chat · default');
    expect(container.querySelector('#scheduled-task-delivery-id')).toBeNull();
    expect(container.querySelector('#scheduled-task-delivery-type')).toBeNull();
    expect(
      container.querySelector('#scheduled-task-delivery-suggestion'),
    ).toBeNull();
    expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
    expect(useChannels).toHaveBeenLastCalledWith({
      workspaceCwd: '/repo/secondary',
      enabled: true,
      autoLoad: true,
    });
  });

  // 【補足】保存済みの既定配信先を開いたとき onChange を呼ばず（勝手に再保存しない）、チャネルが選択状態で表示され、
  // 空の選択（''）に戻すと配信オフ（null）が通知されることを検証する。
  it('round-trips a saved configured target without updating it', async () => {
    await render(configuredDelivery);
    expect(onChange).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLSelectElement>(
        '#scheduled-task-delivery-channel',
      )?.value,
    ).toBe('webhook-bot');
    expect(container.textContent).not.toContain('webhook-bot · Chat · default');
    selectChannel('');
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  // 【補足】汎用 Webhook（generic-webhook）チャネルでは、英語・中国語の両方で「グループ（Chat/群聊）」ではなく
  // 「エンドポイント（Endpoint/端点）」という文言を使うことを検証する。既定配信先と一致する場合はヒントのみ、
  // 一致しない保存値（saved-id）では "receiver · Endpoint · saved-id" と ID 入力欄を表示し、どちらも onChange を呼ばない。
  // $language は it.each のオブジェクト引数のプロパティをタイトルに埋め込む書式。
  it.each([
    {
      language: 'en' as const,
      hint: 'Messages are sent to the endpoint configured for this Channel.',
      endpoint: 'Endpoint',
      group: 'Chat',
    },
    {
      language: 'zh-CN' as const,
      hint: '消息会发送到此频道配置的端点。',
      endpoint: '端点',
      group: '群聊',
    },
  ])(
    'uses endpoint wording for generic delivery in $language',
    async (copy) => {
      catalog.push({
        ...webhookType,
        type: 'generic-webhook',
        displayName: 'Generic Webhook',
        defaultDeliveryTarget: {
          ...configuredTarget,
          label: 'Configured endpoint',
        },
      });
      const delivery: DaemonChannelDelivery = {
        kind: 'channel',
        target: { channelName: 'receiver', type: 'chat', id: 'default' },
      };
      await render(null, {}, copy.language);
      selectChannel('receiver');
      expect(onChange).toHaveBeenLastCalledWith(delivery);
      onChange.mockClear();
      await render(delivery, {}, copy.language);
      expect(container.textContent).toContain(copy.hint);
      expect(container.textContent).not.toContain(copy.group);
      expect(container.querySelector('#scheduled-task-delivery-id')).toBeNull();
      expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
      expect(onChange).not.toHaveBeenCalled();

      await render(
        { ...delivery, target: { ...delivery.target, id: 'saved-id' } },
        {},
        copy.language,
      );
      expect(container.textContent).toContain(
        `receiver · ${copy.endpoint} · saved-id`,
      );
      expect(container.textContent).not.toContain(copy.group);
      expect(
        container.querySelector<HTMLInputElement>('#scheduled-task-delivery-id')
          ?.value,
      ).toBe('saved-id');
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  // 【補足】チャネル名が Object.prototype のメソッド名（'toString' など）と同じでも、チャネル一覧の読み込み中・
  // 該当チャネルが存在しない場合に保存値（チャネル名と ID）を保持し、状態メッセージを表示して onChange を呼ばないことを
  // 検証する。実装が Object.hasOwn を使い、プロトタイプ由来のキーを設定済みチャネルと誤認しないことの回帰テスト。
  it.each(['toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'])(
    'preserves the saved %s channel while discovery is pending or it is missing',
    async (channelName) => {
      const saved: DaemonChannelDelivery = {
        kind: 'channel',
        target: { channelName, type: 'chat', id: 'saved-id' },
      };
      for (const loading of [true, false]) {
        useChannels.mockReturnValue({
          data: loading ? undefined : { catalog, snapshot: { instances: {} } },
          catalog,
          channels: {},
          loading,
          error: undefined,
        });
        await render(saved);
        expect(
          container.querySelector<HTMLSelectElement>(
            '#scheduled-task-delivery-channel',
          )?.value,
        ).toBe(channelName);
        expect(
          container.querySelector<HTMLInputElement>(
            '#scheduled-task-delivery-id',
          )?.value,
        ).toBe('saved-id');
        expect(container.textContent).toContain(
          loading ? 'Loading Channels' : 'This Channel is unavailable',
        );
        expect(onChange).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】既定配信先と異なる ID（'old'）を手で編集している間は、一時的に既定値 'default' と一致しても手動編集欄を
  // アンマウントせず（同じ input 要素のままフォーカスも維持）、さらに入力を続けられることを検証する。
  // 編集欄が消えるのは、「既定の配信先を使う」ボタン（repair）か、別チャネルを選んでから戻す（reselect）という
  // 明示的な操作をしたときだけで、その時点で既定配信先に置き換わる。入力途中に欄が消えるのを防ぐための挙動。
  it.each(['repair', 'reselect'])(
    'keeps the manual editor mounted until explicit %s',
    async (action) => {
      await render({
        ...configuredDelivery,
        target: { ...configuredDelivery.target, id: 'old' },
      });
      const input = container.querySelector<HTMLInputElement>(
        '#scheduled-task-delivery-id',
      )!;
      input.focus();
      await editTargetId('default');
      expect(container.querySelector('#scheduled-task-delivery-id')).toBe(
        input,
      );
      expect(document.activeElement).toBe(input);
      await editTargetId('default-2');
      expect(input.value).toBe('default-2');
      expect(onChange).toHaveBeenLastCalledWith({
        ...configuredDelivery,
        target: { ...configuredDelivery.target, id: 'default-2' },
      });
      if (action === 'repair') {
        const repair = Array.from(container.querySelectorAll('button')).find(
          (element) => element.textContent === 'Use configured destination',
        )!;
        act(() => repair.click());
      } else {
        selectChannel('app-bot');
        await render(onChange.mock.lastCall![0]);
        selectChannel('webhook-bot');
      }
      await render(onChange.mock.lastCall![0]);
      expect(onChange).toHaveBeenLastCalledWith(configuredDelivery);
      expect(container.querySelector('#scheduled-task-delivery-id')).toBeNull();
    },
  );

  // 【補足】ID が既定値と同じでも種別が違う（'user'）なら既定配信先とはみなさず、種別/ID 欄と "User" 表記を表示し、
  // 修復ボタンで既定配信先（種別 'chat'）に置き換えられることを検証する。
  it('requires the configured target type as well as its ID to match', async () => {
    await render({
      ...configuredDelivery,
      target: { ...configuredDelivery.target, type: 'user' },
    });
    expect(
      container.querySelector<HTMLSelectElement>(
        '#scheduled-task-delivery-type',
      )?.value,
    ).toBe('user');
    expect(
      container.querySelector<HTMLInputElement>('#scheduled-task-delivery-id')
        ?.value,
    ).toBe('default');
    expect(container.textContent).toContain('webhook-bot · User · default');
    const repair = Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent === 'Use configured destination',
    )!;
    expect(repair).toBeDefined();
    act(() => repair.click());
    expect(onChange).toHaveBeenLastCalledWith(configuredDelivery);
  });

  // 【補足】チャネル情報の取得が終わる前（未取得・読み込み中）は連絡先 API を呼ばず、「最近の候補に無い配信先」という
  // 警告を出さないことを検証する。取得がエラーで終わった場合は連絡先を問い合わせ、候補に無ければ警告を出す。
  // いずれの場合も保存値は書き換えない。
  it('does not claim a saved destination is unobserved before discovery finishes', async () => {
    const saved: DaemonChannelDelivery = {
      kind: 'channel',
      target: { channelName: 'app-bot', type: 'chat', id: 'group' },
    };
    for (const loading of [false, true]) {
      useChannels.mockReturnValue({
        data: undefined,
        catalog: [],
        channels: {},
        loading,
        error: undefined,
      });
      await render(saved);
      expect(container.textContent).not.toContain(
        'This destination is not in the recent suggestions',
      );
      expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
    }
    expect(container.textContent).toContain('Loading Channels');
    useChannels.mockReturnValue({
      data: undefined,
      catalog: [],
      channels: {},
      loading: false,
      error: new Error('Channel discovery unavailable'),
    });
    await render(saved);
    expect(actions.listChannelObservedContacts).toHaveBeenCalledWith(
      'secondary',
    );
    expect(container.textContent).toContain(
      'This destination is not in the recent suggestions',
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  // 【補足】保存済みの既定配信先について、カタログ読み込み中は連絡先を取得せず、読み込み後に既定配信先と判明すれば
  // 連絡先取得自体が不要（ID 手入力が要らない）なので呼ばないことを検証する。無駄な API 呼び出しを防ぐ。
  it('waits for the catalog before discovering contacts for a saved target', async () => {
    useChannels.mockReturnValue({
      data: undefined,
      catalog: [],
      channels: {},
      loading: true,
      error: undefined,
    });
    await render(configuredDelivery);
    expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
    useChannels.mockReturnValue({
      data: { catalog, snapshot: { instances } },
      catalog,
      channels: instances,
      loading: false,
      error: undefined,
    });
    await render(configuredDelivery);
    expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  // 【補足】既定配信先を持つチャネルに、前後に空白を含む古い ID（' old-id '）と種別 'user' が保存されていても、そのまま
  // 表示・保持し（自動でトリムや修復をしない）、ユーザーが修復ボタンを押したときだけ既定配信先に置き換わり、
  // 置き換え後は ID 入力欄が消えることを検証する。
  it('preserves an unsupported saved ID until the user explicitly selects the configured destination', async () => {
    const saved: DaemonChannelDelivery = {
      kind: 'channel',
      target: { channelName: 'webhook-bot', type: 'user', id: ' old-id ' },
    };
    await render(saved);
    expect(onChange).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLInputElement>('#scheduled-task-delivery-id')
        ?.value,
    ).toBe(' old-id ');
    expect(
      container.querySelector<HTMLSelectElement>(
        '#scheduled-task-delivery-type',
      )?.value,
    ).toBe('user');
    const button = Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent === 'Use configured destination',
    )!;
    expect(button).toBeDefined();
    act(() => button.click());
    expect(onChange).toHaveBeenLastCalledWith(configuredDelivery);
    await render(configuredDelivery);
    expect(container.querySelector('#scheduled-task-delivery-id')).toBeNull();
  });

  // 【補足】下書き描画後にカタログ情報（既定配信先の宣言）が遅れて届いても、保存値 'legacy-id' を書き換えず、
  // 修復ボタンを提示するだけであることを検証する。
  it('does not rewrite a target when catalog metadata arrives after the draft', async () => {
    catalog = [];
    const saved: DaemonChannelDelivery = {
      kind: 'channel',
      target: { channelName: 'webhook-bot', type: 'chat', id: 'legacy-id' },
    };
    await render(saved);
    catalog = [webhookType];
    await render(saved);
    expect(onChange).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLInputElement>('#scheduled-task-delivery-id')
        ?.value,
    ).toBe('legacy-id');
    expect(container.textContent).toContain('Use configured destination');
  });

  // 【補足】既定配信先を宣言しない古いカタログでは、チャネル選択時に ID 空の手動配信先になること、アプリ型ボット
  // （'app-bot'）を選んだ場合も手動入力（種別選択と ID 欄、連絡先候補の取得あり）になることを検証する。
  // 種別 'chat' の選択肢が英語 'Chat'・中国語 '群聊' と翻訳されることも確認する。
  it('keeps manual targets for older catalogs and application bots', async () => {
    catalog = [];
    await render(null);
    selectChannel('webhook-bot');
    expect(onChange).toHaveBeenLastCalledWith({
      kind: 'channel',
      target: { channelName: 'webhook-bot', type: 'chat', id: '' },
    });
    catalog = [webhookType];
    await render(configuredDelivery);
    selectChannel('app-bot');
    const manualDelivery: DaemonChannelDelivery = {
      kind: 'channel',
      target: { channelName: 'app-bot', type: 'chat', id: '' },
    };
    expect(onChange).toHaveBeenLastCalledWith(manualDelivery);
    for (const [language, chat] of [
      ['en', 'Chat'],
      ['zh-CN', '群聊'],
    ] as const) {
      await render(manualDelivery, {}, language);
      expect(
        container.querySelector(
          '#scheduled-task-delivery-type option[value="chat"]',
        )?.textContent,
      ).toBe(chat);
    }
    expect(
      container.querySelector('#scheduled-task-delivery-id'),
    ).not.toBeNull();
    expect(actions.listChannelObservedContacts).toHaveBeenCalledWith(
      'secondary',
    );
  });

  // 【補足】フォーム全体が無効（disabled: true。送信中など）のときは修復ボタンも無効で、onChange が呼ばれないことを検証する。
  it('keeps configured target repair disabled when delivery changes are unavailable', async () => {
    await render(
      {
        ...configuredDelivery,
        target: { ...configuredDelivery.target, id: 'wrong-id' },
      },
      { disabled: true },
    );
    const button = Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent === 'Use configured destination',
    )!;
    expect(button.disabled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });
});

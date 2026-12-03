/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ChannelsManagerPage.tsx（チャネル＝DingTalk/WeCom/Feishu/Email 等の
// 外部チャットとエージェントを繋ぐ接続設定の管理ページ。App.tsx から表示される）の単体テスト。
// - daemon-react-sdk の useChannels / useStatusReport / useWorkspace を vi.mock で差し替え、
//   channelState / statusState / workspaceState を各テストで書き換えて画面と呼び出し引数を検証する。
// - 主な観点: プラットフォームタイルの絞り込みとグループ化（アプリ bot / Webhook / Callback）、
//   送信専用（outbound）チャネルの準備状態表示、言語切り替え時の翻訳、起動/停止/再起動/削除、
//   ワークスペース切り替えと非同期処理の競合、認証（bearer トークン）が無いときの読み取り専用化。
// 【補足】IS_REACT_ACT_ENVIRONMENT は React に「テストの act() 環境である」と知らせるフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.hoisted() は vi.mock() より先に評価される（vi.mock は import より前に巻き上げられる）ため、
// モックファクトリから参照する状態オブジェクトはここで作る。`.current` を差し替えることで
// テストごとにフックの戻り値を変えられる。useChannelsMock はフックに渡されたオプションの記録用。
const {
  channelState,
  statusState,
  useChannelsMock,
  useStatusReportMock,
  workspaceState,
} = vi.hoisted(() => ({
  channelState: {
    current: {
      catalog: [] as Array<{
        type: string;
        displayName: string;
        manageable: boolean;
        outboundOnly?: boolean;
        fields: Array<{
          key: string;
          label: string;
          kind: 'string' | 'secret';
          required?: boolean;
        }>;
      }>,
      channels: {} as Record<
        string,
        {
          name: string;
          config: { type: string };
          secrets: Record<
            string,
            { present: boolean; source?: 'literal' | 'environment' }
          >;
          startsWithServe: boolean;
          runtime: {
            state: 'stopped' | 'starting' | 'connected' | 'partial' | 'error';
            lastError?: string;
          };
        }
      >,
      snapshot: {
        revision: '1',
        instances: {},
      } as
        | {
            revision: string;
            instances: Record<string, unknown>;
          }
        | undefined,
      loading: false,
      error: undefined as Error | undefined,
      reload: vi.fn(),
      createOrUpdate: vi.fn(),
      remove: vi.fn(),
      setStartup: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      restart: vi.fn(),
      pairing: {
        list: vi.fn(),
        approve: vi.fn(),
        approvals: vi.fn(),
        revoke: vi.fn(),
      },
    },
  },
  useChannelsMock: vi.fn(),
  useStatusReportMock: vi.fn(),
  statusState: {
    current: {
      report: undefined as
        | {
            security: {
              tokenConfigured: boolean;
              requireAuth: boolean;
              loopbackBind: boolean;
            };
          }
        | undefined,
      loading: false,
      error: undefined as Error | undefined,
    },
  },
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/demo',
      token: 'secret',
      capabilities: {
        features: ['channel_management'],
        workspaces: [] as Array<{
          id: string;
          cwd: string;
          displayName?: string;
          primary: boolean;
          trusted: boolean;
          kind?: 'live';
        }>,
      },
    },
  },
}));

// 【補足】ページが使う SDK フックをモックに置き換える。実デーモンへの HTTP 通信は発生しない。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannels: (options: unknown) => {
    useChannelsMock(options);
    return channelState.current;
  },
  useStatusReport: (options: unknown) => {
    useStatusReportMock(options);
    return statusState.current;
  },
  useWorkspace: () => workspaceState.current,
}));

// 【補足】モック登録後に動的 import（トップレベル await）することで、モック済みの依存で読み込ませる。
const { ChannelsManagerPage } = await import('./ChannelsManagerPage');
const { I18nProvider } = await import('../../i18n');
const { CHANNEL_METHOD_PLATFORMS } = await import('./channel-platform');

let container: HTMLDivElement;
let root: Root;

// 【補足】テスト用のチャネルインスタンスを作るヘルパー。name は表示名、type はプラットフォーム種別、
// state は実行時状態（runtime.state）。
function channel(
  name: string,
  type: string,
  state: 'stopped' | 'starting' | 'connected' | 'partial' | 'error',
) {
  return {
    name,
    config: { type },
    secrets: {},
    startsWithServe: false,
    runtime: { state },
  };
}

// 【補足】I18nProvider で言語を指定してページを描画する。同じ root に再度呼ぶと再レンダー（props 更新）になる。
async function renderPage(
  language: 'en' | 'zh-CN' = 'en',
  props: { clientId?: string; sessionWorkspaceCwd?: string } = {},
) {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <ChannelsManagerPage onClose={vi.fn()} {...props} />
      </I18nProvider>,
    );
  });
}

// 【補足】React の制御コンポーネントは input.value を直接代入しても onChange が発火しないため、
// プロトタイプの value セッターを呼んでから input イベントを送り、ユーザー入力を再現する。
function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// 【補足】ラベル文字列から <label htmlFor> 経由で対応する入力欄を探すヘルパー。
function inputByLabel(label: string): HTMLInputElement | null {
  const match = Array.from(document.querySelectorAll('label')).find((item) =>
    item.textContent?.includes(label),
  );
  return match?.htmlFor
    ? document.querySelector<HTMLInputElement>(`#${match.htmlFor}`)
    : null;
}

// 【補足】各テスト前に DOM コンテナを作り、カタログ（dingtalk / wecom / feishu / telegram）と
// 既存チャネル 2 件、モック関数の戻り値をすべて初期状態に戻す。テスト間の状態漏れを防ぐため。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  channelState.current.catalog = [
    {
      type: 'dingtalk',
      displayName: 'DingTalk',
      manageable: true,
      fields: [
        {
          key: 'clientId',
          label: 'Client ID',
          kind: 'string',
          required: true,
        },
        {
          key: 'clientSecret',
          label: 'Client Secret',
          kind: 'secret',
          required: true,
        },
      ],
    },
    {
      type: 'wecom',
      displayName: 'WeCom',
      manageable: true,
      fields: [],
    },
    {
      type: 'feishu',
      displayName: 'Feishu',
      manageable: true,
      fields: [],
    },
    {
      type: 'telegram',
      displayName: 'Telegram',
      manageable: true,
      fields: [],
    },
  ];
  channelState.current.channels = {
    ding: channel('DingTalk Bot', 'dingtalk', 'stopped'),
    hidden: channel('Telegram Bot', 'telegram', 'connected'),
  };
  channelState.current.snapshot = {
    revision: '1',
    instances: channelState.current.channels,
  };
  channelState.current.loading = false;
  channelState.current.error = undefined;
  useChannelsMock.mockReset();
  useStatusReportMock.mockReset();
  statusState.current = {
    report: undefined,
    loading: false,
    error: undefined,
  };
  channelState.current.reload.mockReset().mockResolvedValue(undefined);
  channelState.current.createOrUpdate.mockReset().mockResolvedValue(undefined);
  channelState.current.remove.mockReset().mockResolvedValue(undefined);
  channelState.current.setStartup.mockReset().mockResolvedValue(undefined);
  channelState.current.start.mockReset().mockResolvedValue(undefined);
  channelState.current.stop.mockReset().mockResolvedValue(undefined);
  channelState.current.restart.mockReset().mockResolvedValue(undefined);
  channelState.current.pairing.list
    .mockReset()
    .mockResolvedValue({ requests: [] });
  channelState.current.pairing.approve.mockReset();
  channelState.current.pairing.approvals
    .mockReset()
    .mockResolvedValue({ senderIds: [] });
  channelState.current.pairing.revoke.mockReset();
  workspaceState.current = {
    workspaceCwd: '/workspace/demo',
    token: 'secret',
    capabilities: { features: ['channel_management'], workspaces: [] },
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('ChannelsManagerPage', () => {
  const webhookType = {
    type: 'dingtalk-webhook',
    displayName: 'DingTalk Webhook',
    manageable: true,
    outboundOnly: true,
    fields: [
      {
        key: 'webhookUrl',
        label: 'Webhook URL',
        kind: 'secret' as const,
        required: true,
      },
    ],
  };

  // 【補足】汎用 Webhook（generic-webhook）は方式選択ダイアログを挟まず、直接エディタが開くことを英中両言語で検証する。
  it.each([
    {
      language: 'en' as const,
      name: 'Generic Webhook',
      title: 'Configure Generic Webhook',
      methodTitle: 'Choose a Generic Webhook connection',
      url: 'Webhook URL',
    },
    {
      language: 'zh-CN' as const,
      name: '通用 Webhook',
      title: '配置通用 Webhook',
      methodTitle: '选择通用 Webhook的连接方式',
      url: 'Webhook 地址',
    },
  ])(
    'opens a standalone generic endpoint editor in $language',
    async (copy) => {
      channelState.current.catalog.push({
        ...webhookType,
        type: 'generic-webhook',
        displayName: 'Generic Webhook',
      });
      channelState.current.channels = {
        receiver: channel('receiver', 'generic-webhook', 'connected'),
      };
      await renderPage(copy.language);
      const platform = container.querySelector<HTMLButtonElement>(
        '[data-testid="channel-platform-generic-webhook"]',
      )!;
      expect(platform.textContent).toContain(copy.name);
      expect(platform.querySelector('[aria-hidden="true"]')?.textContent).toBe(
        'WH',
      );
      expect(platform.getAttribute('aria-label')).toBe(copy.title);
      expect(
        container.querySelector('[data-slot="card"]')?.textContent,
      ).toContain(copy.name);
      await act(async () => platform.click());
      expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain(copy.title);
      expect(inputByLabel(copy.url)).not.toBeNull();
      expect(
        Array.from(
          document.querySelectorAll('h2'),
          (heading) => heading.textContent,
        ),
      ).not.toContain(copy.methodTitle);
    },
  );

  // 【補足】DingTalk のアプリ bot と Webhook が 1 つのタイルにまとめられ、方式選択から Webhook を選ぶと
  // 受信用の設定（アクセス制御・会話管理）を含まない送信専用エディタが開くことを検証する。
  it('groups DingTalk methods and opens an outbound editor without receive policies', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    expect(
      container.querySelectorAll('[data-testid^="channel-platform-"]'),
    ).toHaveLength(3);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="channel-platform-dingtalk"]',
        )
        ?.click();
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Choose a DingTalk connection',
    );
    expect(document.body.textContent).toContain('Application bot');
    const webhookMethod = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Webhook (send only)'),
    );
    await act(async () => {
      webhookMethod?.click();
    });
    expect(inputByLabel('Webhook URL')).not.toBeNull();
    expect(
      document.querySelector('[role="dialog"]')?.textContent,
    ).not.toContain('Access control');
    expect(
      document.querySelector('[role="dialog"]')?.textContent,
    ).not.toContain('Conversation management');
  });

  // 【補足】送信専用チャネルが connected のとき「送信可能」と表示しつつ、資格情報の実際の検証は送信時に
  // 行われる旨を表示する（接続時に検証済みだと誤認させない）ことを検証する。
  it('describes outbound readiness without claiming remote credential validation', async () => {
    channelState.current.catalog.push(webhookType);
    channelState.current.channels = {
      webhook: channel('webhook', 'dingtalk-webhook', 'connected'),
    };
    await renderPage();
    expect(container.textContent).toContain('Ready to send');
    expect(container.textContent).toContain(
      'Remote credentials are checked when sending',
    );
  });

  // 【補足】connected 以外の状態では「送信可能」と表示しないことを各状態で検証する。
  it.each(['stopped', 'starting', 'partial', 'error'] as const)(
    'does not claim outbound readiness while %s',
    async (state) => {
      channelState.current.catalog.push(webhookType);
      channelState.current.channels = {
        webhook: channel('webhook', 'dingtalk-webhook', state),
      };
      await renderPage();
      expect(container.textContent).toContain(
        'Not ready to send notifications.',
      );
      expect(container.textContent).not.toContain(
        'Sends notifications to the configured destination.',
      );
      expect(container.textContent).not.toContain('Ready to send');
    },
  );

  // 【補足】DingTalk の方式選択から「Application bot」を選ぶと、受信ポリシー付きのアプリ用エディタが開くことを検証する。
  it('opens the application bot editor from the DingTalk method chooser', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="channel-platform-dingtalk"]',
        )!
        .click();
    });
    const appMethod = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Application bot'),
    )!;
    expect(appMethod).toBeDefined();
    await act(async () => appMethod.click());
    expect(inputByLabel('Client ID (AppKey)')).not.toBeNull();
    expect(inputByLabel('Webhook URL')).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Access control',
    );
  });

  // 【補足】Feishu でもアプリ bot と Webhook が 1 タイルにまとまり、カタログ上の並び順（Webhook が先かどうか）に
  // 関係なく、タイルとダイアログの表示・アプリ用エディタが正しいことを検証する。
  it.each([false, true])(
    'groups Feishu methods and preserves the application editor (webhook first: %s)',
    async (webhookFirst) => {
      const feishu = channelState.current.catalog.find(
        (entry) => entry.type === 'feishu',
      )!;
      feishu.displayName = 'Feishu application bot';
      feishu.fields = [
        { key: 'clientId', label: 'App ID', kind: 'string', required: true },
        {
          key: 'clientSecret',
          label: 'App Secret',
          kind: 'secret',
          required: true,
        },
      ];
      const webhook = {
        ...webhookType,
        type: 'feishu-webhook',
        displayName: 'Feishu Webhook',
      };
      if (webhookFirst) {
        channelState.current.catalog.unshift(webhook);
      } else {
        channelState.current.catalog.push(webhook);
      }
      channelState.current.channels = {
        notices: channel('Feishu notices', 'feishu-webhook', 'connected'),
      };
      await renderPage();
      expect(container.textContent).toContain('Feishu notices');
      expect(container.textContent).toContain('Ready to send');
      expect(container.textContent).toContain(
        'Remote credentials are checked when sending',
      );
      expect(
        container.querySelectorAll('[data-testid="channel-platform-feishu"]'),
      ).toHaveLength(1);
      expect(
        container.querySelector(
          '[data-testid="channel-platform-feishu-webhook"]',
        ),
      ).toBeNull();
      const platform = container.querySelector<HTMLButtonElement>(
        '[data-testid="channel-platform-feishu"]',
      )!;
      expect(platform.getAttribute('aria-label')).toBe('Configure Feishu');
      await act(async () => platform.click());
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(
        document.getElementById(dialog.getAttribute('aria-labelledby')!)
          ?.textContent,
      ).toBe('Choose a Feishu connection');
      expect(dialog.textContent).toContain(
        'Choose how this Channel connects to Feishu.',
      );
      expect(dialog.textContent).not.toContain('DingTalk');
      const appMethod = Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Application bot'),
      )!;
      await act(async () => appMethod.click());
      expect(inputByLabel('App ID')).not.toBeNull();
      expect(inputByLabel('App Secret')).not.toBeNull();
      expect(inputByLabel('Webhook URL')).toBeNull();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    },
  );

  // 【補足】WeCom では Webhook と intelligent bot がまとめられる一方、Callback（wecom-callback）は
  // 別タイルとして独立し、方式選択に混ざらないことを検証する。
  it.each([false, true])(
    'groups WeCom methods and keeps Callback independent (webhook first: %s)',
    async (webhookFirst) => {
      const wecom = channelState.current.catalog.find(
        (entry) => entry.type === 'wecom',
      )!;
      wecom.fields = [
        { key: 'botId', label: 'Bot ID', kind: 'string', required: true },
        { key: 'secret', label: 'Bot Secret', kind: 'secret', required: true },
      ];
      const webhook = {
        ...webhookType,
        type: 'wecom-webhook',
        displayName: 'WeCom Webhook',
      };
      if (webhookFirst) {
        channelState.current.catalog.unshift(webhook);
      } else {
        channelState.current.catalog.push(webhook);
      }
      channelState.current.catalog.push({
        type: 'wecom-callback',
        displayName: 'WeCom Callback',
        manageable: true,
        fields: [
          { key: 'corpId', label: 'Corp ID', kind: 'string', required: true },
        ],
      });
      channelState.current.channels = {
        notices: channel('WeCom notices', 'wecom-webhook', 'connected'),
      };
      await renderPage();
      expect(container.textContent).toContain('WeCom notices');
      expect(container.textContent).toContain('Ready to send');
      expect(
        container.querySelectorAll('[data-testid="channel-platform-wecom"]'),
      ).toHaveLength(1);
      expect(
        container.querySelector(
          '[data-testid="channel-platform-wecom-webhook"]',
        ),
      ).toBeNull();
      const callback = container.querySelector<HTMLButtonElement>(
        '[data-testid="channel-platform-wecom-callback"]',
      )!;
      expect(callback).not.toBeNull();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="channel-platform-wecom"]',
          )!
          .click();
      });
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain('Choose a WeCom connection');
      expect(dialog.textContent).not.toContain('Application bot');
      expect(dialog.textContent).not.toContain('Callback');
      const intelligentBot = Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Intelligent bot'),
      )!;
      await act(async () => intelligentBot.click());
      expect(inputByLabel('Bot ID')).not.toBeNull();
      expect(inputByLabel('Bot Secret')).not.toBeNull();
      expect(inputByLabel('Webhook URL')).toBeNull();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
      await act(async () => {
        Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
          .find((button) => button.textContent?.trim() === 'Cancel')!
          .click();
      });
      await act(async () => callback.click());
      expect(inputByLabel('Corp ID')).not.toBeNull();
      expect(inputByLabel('Webhook URL')).toBeNull();
    },
  );

  // 【補足】方式選択ダイアログを開いたまま言語を切り替えても、同じダイアログ要素のままタイル・見出し・説明文
  // （aria-labelledby / aria-describedby の参照先）が翻訳されることを検証する。
  it.each([
    { type: 'dingtalk', english: 'DingTalk', chinese: '钉钉' },
    { type: 'feishu', english: 'Feishu', chinese: '飞书' },
    { type: 'wecom', english: 'WeCom', chinese: '企业微信' },
  ])(
    'localizes the open $type chooser when language changes',
    async (platform) => {
      channelState.current.catalog.push({
        ...webhookType,
        type: `${platform.type}-webhook`,
        displayName: `${platform.english} Webhook`,
      });
      await renderPage('zh-CN');
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            `[data-testid="channel-platform-${platform.type}"]`,
          )!
          .click();
      });
      const dialog = document.querySelector('[role="dialog"]')!;
      for (const language of ['zh-CN', 'en', 'zh-CN'] as const) {
        await renderPage(language);
        const card = container.querySelector<HTMLButtonElement>(
          `[data-testid="channel-platform-${platform.type}"]`,
        )!;
        expect(card.textContent).toContain(
          language === 'zh-CN' ? platform.chinese : platform.english,
        );
        expect(card.getAttribute('aria-label')).toBe(
          language === 'zh-CN'
            ? `配置${platform.chinese}`
            : `Configure ${platform.english}`,
        );
        expect(document.querySelector('[role="dialog"]')).toBe(dialog);
        if (platform.type === 'wecom') {
          expect(dialog.textContent).toContain(
            language === 'zh-CN' ? '智能机器人' : 'Intelligent bot',
          );
          expect(dialog.textContent).toContain(
            language === 'zh-CN'
              ? '通过智能机器人接收消息并回复。'
              : 'Receive messages and reply using an intelligent bot.',
          );
        }
        expect(
          document.getElementById(dialog.getAttribute('aria-labelledby')!)
            ?.textContent,
        ).toBe(
          language === 'zh-CN'
            ? `选择${platform.chinese}的连接方式`
            : `Choose a ${platform.english} connection`,
        );
        expect(
          document.getElementById(dialog.getAttribute('aria-describedby')!)
            ?.textContent,
        ).toBe(
          language === 'zh-CN'
            ? `选择此频道连接${platform.chinese}的方式。`
            : `Choose how this Channel connects to ${platform.english}.`,
        );
      }
    },
  );

  // 【補足】CHANNEL_METHOD_PLATFORMS（channel-platform.ts）を一時的に書き換え、翻訳の無いプラットフォームでは
  // グループ名（displayName）がそのまま使われることを検証する。finally で元の定義に戻す。
  it('uses the group name when a platform translation is missing', async () => {
    const previous = { ...CHANNEL_METHOD_PLATFORMS };
    const platform = {
      type: 'test-untranslated-platform',
      displayName: 'Example platform',
    };
    try {
      CHANNEL_METHOD_PLATFORMS['wecom'] = platform;
      CHANNEL_METHOD_PLATFORMS['wecom-callback'] = platform;
      channelState.current.catalog.unshift({
        type: 'wecom-callback',
        displayName: 'Example callback',
        manageable: true,
        fields: [],
      });
      await renderPage('zh-CN');
      const card = container.querySelector<HTMLButtonElement>(
        '[data-testid="channel-platform-test-untranslated-platform"]',
      )!;
      await act(async () => card.click());
      const dialog = document.querySelector('[role="dialog"]')!;
      for (const language of ['zh-CN', 'en'] as const) {
        await renderPage(language);
        expect(card.textContent).toContain('Example platform');
        expect(card.getAttribute('aria-label')).toBe(
          language === 'zh-CN'
            ? '配置Example platform'
            : 'Configure Example platform',
        );
        expect(document.querySelector('[role="dialog"]')).toBe(dialog);
        expect(
          document.getElementById(dialog.getAttribute('aria-labelledby')!)
            ?.textContent,
        ).toBe(
          language === 'zh-CN'
            ? '选择Example platform的连接方式'
            : 'Choose a Example platform connection',
        );
        expect(
          document.getElementById(dialog.getAttribute('aria-describedby')!)
            ?.textContent,
        ).toBe(
          language === 'zh-CN'
            ? '选择此频道连接Example platform的方式。'
            : 'Choose how this Channel connects to Example platform.',
        );
      }
    } finally {
      for (const type of ['wecom', 'wecom-callback']) {
        if (previous[type]) {
          CHANNEL_METHOD_PLATFORMS[type] = previous[type];
        } else {
          delete CHANNEL_METHOD_PLATFORMS[type];
        }
      }
    }
  });

  // 【補足】タイルは有効な 3 プラットフォームのみ表示され、対象外（Telegram）の既存インスタンスも一覧に出ないことを検証する。
  it('shows only the three enabled platforms and configured instances', async () => {
    await renderPage();

    expect(container.textContent).toContain('DingTalk Bot');
    expect(container.textContent).toContain(
      'Offline and not receiving messages.',
    );
    expect(container.textContent).not.toContain('Telegram Bot');
    expect(
      container.querySelectorAll('[data-testid^="channel-platform-"]'),
    ).toHaveLength(3);
    expect(container.textContent).toContain('DingTalk');
    expect(container.textContent).toContain('WeCom');
    expect(container.textContent).toContain('Feishu');
    expect(container.textContent).not.toContain('Telegram');
  });

  // 【補足】チャネルが 0 件のときの空状態の案内文に WeChat が含まれることを英中で検証する（回帰テスト）。
  it.each(['en', 'zh-CN'] as const)(
    'names WeChat in the empty state in %s',
    async (language) => {
      // The platform tiles are filtered by capability, but this sentence is a
      // fixed list: it named every supported platform except WeChat.
      // プラットフォームのタイルは機能（capability）で絞り込まれるが、この文は固定のリストで、
      // 対応プラットフォームのうち WeChat だけが抜けていた。
      channelState.current.channels = {};
      channelState.current.snapshot = { revision: '1', instances: {} };

      await renderPage(language);

      expect(container.textContent).toContain(
        language === 'zh-CN'
          ? '配置微信、钉钉、企业微信、飞书、GitHub、GitLab 或 Email'
          : 'Configure WeChat, DingTalk, WeCom, Feishu, GitHub, GitLab, or Email',
      );
    },
  );

  // 【補足】Email チャネルが一覧に表示され、タイルからエディタを開けることを検証する（回帰テスト）。
  it('lists a configured Email channel and offers its editor', async () => {
    channelState.current.catalog = [
      ...channelState.current.catalog,
      { type: 'email', displayName: 'Email', manageable: true, fields: [] },
    ];
    channelState.current.channels = {
      ...channelState.current.channels,
      mail: channel('Agent Mailbox', 'email', 'connected'),
    };
    channelState.current.snapshot = {
      revision: '1',
      instances: channelState.current.channels,
    };

    await renderPage();

    // The instance list filtered on the same allowlist as the picker, so a
    // running Email channel was omitted from the page entirely and read as
    // "the configuration did not take effect".
    // インスタンス一覧がタイル選択と同じ許可リストで絞り込まれていたため、稼働中の Email チャネルが
    // ページから完全に消え、「設定が反映されていない」ように見えていた。
    expect(container.textContent).toContain('Agent Mailbox');
    expect(container.textContent).toContain('Email');
    // Admitting Email must not admit the platforms still deliberately excluded.
    // Email を許可しても、意図的に除外しているプラットフォームまで許可してはならない。
    expect(container.textContent).not.toContain('Telegram Bot');
    expect(container.textContent).not.toContain('Telegram');

    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-email"]',
    );
    expect(platform?.tagName).toBe('BUTTON');
    await act(async () => {
      platform?.click();
    });
    expect(document.body.textContent).toContain('Configure Email');
  });

  // 【補足】停止中チャネルのカードの「Start」で start(name) が呼ばれることを検証する。
  it('starts a stopped Channel from its card', async () => {
    await renderPage();

    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(button).toBeDefined();
    await act(async () => {
      button?.click();
    });

    expect(channelState.current.start).toHaveBeenCalledWith('DingTalk Bot');
  });

  // 【補足】「serve 起動時に自動起動するか」のスイッチで setStartup が楽観ロック用の expectedRevision 付きで呼ばれることを検証する。
  it('updates whether a Channel starts with serve', async () => {
    await renderPage();

    const toggle =
      container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle?.click();
    });

    expect(channelState.current.setStartup).toHaveBeenCalledWith(
      'DingTalk Bot',
      {
        expectedRevision: '1',
        enabled: true,
      },
    );
  });

  // 【補足】プラットフォームタイルから種別ごとの入力項目を持つエディタが開くことを検証する。
  it('opens the typed editor from an available platform', async () => {
    await renderPage();

    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    );
    expect(platform?.tagName).toBe('BUTTON');
    await act(async () => {
      platform?.click();
    });

    expect(document.body.textContent).toContain('Configure DingTalk');
    expect(document.body.textContent).toContain('Client ID (AppKey)');
    expect(document.body.textContent).toContain('Client Secret (AppSecret)');
  });

  // 【補足】既定ではプライマリワークスペースを管理対象とし、ワークスペース選択で useChannels の
  // workspaceCwd が切り替わることを検証する（現在の workspaceCwd が secondary でも既定は primary）。
  it('manages the primary workspace by default and switches to a registered workspace', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      workspaceCwd: '/workspace/secondary',
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage();

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/main',
    });

    const trigger = document.querySelector<HTMLElement>(
      '[aria-label="Workspace"]',
    );
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => {
      secondary?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/secondary',
    });
  });

  // 【補足】QR ログイン用の clientId は、タブのセッションが属するワークスペースを選んでいる間だけ渡され、
  // 他のワークスペースに切り替えると undefined になることを検証する。
  it('attributes QR logins only on the workspace this tab session lives on', async () => {
    // The client id is registered with the session workspace's bridge, and the
    // daemon validates the header against the TARGET workspace's bridge. A
    // foreign id is a hard 400, so it must be withheld rather than sent.
    // クライアント ID はセッションのワークスペースのブリッジに登録されており、デーモンはヘッダーを
    // 対象（TARGET）ワークスペースのブリッジに照らして検証する。他所の ID は 400 エラーになるため、
    // 送らずに保留しなければならない。
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', {
      clientId: 'tab-a',
      sessionWorkspaceCwd: '/workspace/main',
    });

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/main',
      clientId: 'tab-a',
    });

    const trigger = document.querySelector<HTMLElement>(
      '[aria-label="Workspace"]',
    );
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => {
      secondary?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/secondary',
      clientId: undefined,
    });
  });

  // 【補足】エディタで保存中（Promise 未解決）にダイアログを閉じ、別ワークスペースに切り替えた後で保存が
  // 完了しても、新しい選択（third）が保存時のワークスペースで上書きされないことを検証する（非同期の競合対策）。
  it('keeps a newer workspace selection when a dismissed save finishes', async () => {
    let finishSave!: () => void;
    channelState.current.createOrUpdate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
    );
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
          {
            id: 'third',
            cwd: '/workspace/third',
            displayName: 'Third repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage();

    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    );
    await act(async () => platform?.click());
    const dialog = document.querySelector('[role="dialog"]');
    const workspaceLabel = Array.from(
      dialog?.querySelectorAll<HTMLLabelElement>('label') ?? [],
    ).find((label) => label.textContent?.includes('Workspace'));
    const workspaceTrigger = workspaceLabel?.htmlFor
      ? document.getElementById(workspaceLabel.htmlFor)
      : undefined;
    await act(async () => {
      workspaceTrigger?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => secondary?.click());

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'ding-client-id');
      setInputValue(inputByLabel('Client Secret')!, 'ding-client-secret');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save?.click());
    expect(channelState.current.createOrUpdate).toHaveBeenCalledTimes(1);

    const cancel = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel',
    );
    await act(async () => cancel?.click());
    const toolbarWorkspace = document.querySelector<HTMLElement>(
      '[aria-label="Workspace"]',
    );
    await act(async () => {
      toolbarWorkspace?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const third = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Third repo');
    await act(async () => third?.click());
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/third',
    });

    await act(async () => finishSave());
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/third',
    });
  });

  // 【補足】既存チャネルの編集では名前欄が無効化され、ペアリング要求一覧（pairing.list）が読み込まれることを検証する。
  it('opens an existing Channel for editing', async () => {
    channelState.current.channels.ding = {
      ...channelState.current.channels.ding,
      config: {
        type: 'dingtalk',
        clientId: 'stored-id',
        privatePolicy: 'pairing',
      },
      secrets: {
        clientSecret: { present: true, source: 'literal' },
      },
    };
    channelState.current.pairing.list.mockResolvedValue({
      requests: [
        {
          senderId: 'user-42',
          senderName: 'Ada',
          code: 'ABCD1234',
          createdAt: Date.now(),
        },
      ],
    });
    await renderPage();

    const edit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Edit DingTalk Bot',
    );
    await act(async () => {
      edit?.click();
    });

    expect(document.body.textContent).toContain('Edit DingTalk');
    const name = Array.from(document.querySelectorAll('input')).find(
      (input) => input.value === 'DingTalk Bot',
    );
    expect(name?.disabled).toBe(true);
    expect(channelState.current.pairing.list).toHaveBeenCalledWith(
      'DingTalk Bot',
    );
    expect(document.body.textContent).toContain('ABCD1234');
  });

  // 【補足】オーバーフローメニューから削除し、確認ダイアログで remove が expectedRevision 付きで呼ばれることを検証する。
  // 【補足】radix の DropdownMenu は click ではなく pointerdown で開くため、pointerdown イベントを送っている。
  it('deletes a Channel with the current revision', async () => {
    await renderPage();

    const more = Array.from(container.querySelectorAll('button')).find(
      (button) =>
        button.getAttribute('aria-label') === 'More actions for DingTalk Bot',
    );
    await act(async () => {
      more?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const remove = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.getAttribute('aria-label') === 'Delete DingTalk Bot');
    await act(async () => {
      remove?.click();
    });
    expect(document.body.textContent).toContain('Delete DingTalk Bot?');

    const dialog = document.querySelector('[role="alertdialog"]');
    const confirm = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Delete',
    );
    await act(async () => {
      confirm?.click();
    });

    expect(channelState.current.remove).toHaveBeenCalledWith('DingTalk Bot', {
      expectedRevision: '1',
    });
  });

  // 【補足】起動失敗のエラー表示が、そのチャネルを削除した後には残らないことを検証する。
  it('clears a stale lifecycle error after deleting the channel', async () => {
    channelState.current.start.mockRejectedValueOnce(
      new Error('stale start failure'),
    );
    await renderPage();

    const start = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start',
    );
    await act(async () => start?.click());
    expect(container.textContent).toContain('stale start failure');

    const more = Array.from(container.querySelectorAll('button')).find(
      (button) =>
        button.getAttribute('aria-label') === 'More actions for DingTalk Bot',
    );
    await act(async () => {
      more?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const remove = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.getAttribute('aria-label') === 'Delete DingTalk Bot');
    await act(async () => remove?.click());
    const confirm = Array.from(
      document
        .querySelector('[role="alertdialog"]')
        ?.querySelectorAll('button') ?? [],
    ).find((button) => button.textContent?.trim() === 'Delete');
    await act(async () => confirm?.click());

    expect(container.textContent).not.toContain('stale start failure');
  });

  // 【補足】ワークスペースごとにライフサイクル操作の実行中状態が独立していることを検証する。
  // 1. primary で Start（未完了） 2. secondary に切り替えて Start できる 3. primary に戻ると実行中（スピナー）表示
  // 4. primary の完了は secondary のボタン状態に影響せず、secondary の完了で初めて再び押せるようになる。
  it('allows an independent lifecycle action after switching workspaces', async () => {
    let finishPrimaryStart!: () => void;
    let finishSecondaryStart!: () => void;
    channelState.current.start
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishPrimaryStart = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishSecondaryStart = resolve;
          }),
      );
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage();

    const start = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start',
    );
    await act(async () => start?.click());
    const workspaceTrigger = container.querySelector<HTMLButtonElement>(
      '[aria-label="Workspace"]',
    );
    expect(workspaceTrigger?.disabled).toBe(false);
    await act(async () => {
      workspaceTrigger?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => {
      secondary?.click();
    });

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/secondary',
    });
    const secondaryStart = Array.from(
      container.querySelectorAll('button'),
    ).find((button) => button.textContent?.trim() === 'Start');
    expect(secondaryStart?.disabled).toBe(false);
    await act(async () => secondaryStart?.click());
    expect(channelState.current.start).toHaveBeenCalledTimes(2);
    expect(secondaryStart?.disabled).toBe(true);

    await act(async () => {
      workspaceTrigger?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const primary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.includes('Main repo'));
    expect(primary).toBeDefined();
    await act(async () => primary?.click());
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/main',
    });
    const primaryStart = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start',
    );
    expect(primaryStart?.disabled).toBe(true);
    expect(primaryStart?.querySelector('[data-slot="spinner"]')).not.toBeNull();

    await act(async () => {
      workspaceTrigger?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const secondaryAgain = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => secondaryAgain?.click());

    await act(async () => finishPrimaryStart());
    expect(secondaryStart?.disabled).toBe(true);

    await act(async () => finishSecondaryStart());
    expect(secondaryStart?.disabled).toBe(false);
  });

  // 【補足】稼働中チャネルの再起動はカード上ではなくオーバーフローメニューにあり、restart が呼ばれることを検証する。
  it('keeps restart in the overflow menu for a running Channel', async () => {
    channelState.current.channels.ding = channel(
      'DingTalk Bot',
      'dingtalk',
      'connected',
    );
    channelState.current.snapshot = {
      revision: '1',
      instances: channelState.current.channels,
    };
    await renderPage();

    const more = Array.from(container.querySelectorAll('button')).find(
      (button) =>
        button.getAttribute('aria-label') === 'More actions for DingTalk Bot',
    );
    await act(async () => {
      more?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const restart = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === 'Restart');
    await act(async () => {
      restart?.click();
    });

    expect(channelState.current.restart).toHaveBeenCalledWith('DingTalk Bot');
  });

  // 【補足】エディタを開いたまま選択中ワークスペースが変わる（別リビジョン）と、エディタが閉じられることを検証する。
  it('closes an editor when the selected workspace changes', async () => {
    await renderPage();
    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    );
    await act(async () => {
      platform?.click();
    });
    expect(document.body.textContent).toContain('Configure DingTalk');

    workspaceState.current = {
      ...workspaceState.current,
      workspaceCwd: '/workspace/other',
    };
    channelState.current.snapshot = {
      revision: 'other-1',
      instances: {},
    };
    channelState.current.channels = {};
    await renderPage();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】トークン無しでも、認証不要かつループバック（127.0.0.1 等）バインドの信頼できる環境では
  // 操作可能であることを検証する。
  it('allows lifecycle controls without a bearer token on trusted loopback', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      token: '',
    };
    statusState.current.report = {
      security: {
        tokenConfigured: false,
        requireAuth: false,
        loopbackBind: true,
      },
    };
    await renderPage();

    expect(container.textContent).not.toContain(
      'Channel management is read-only',
    );
    const start = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(start?.disabled).toBe(false);
    await act(async () => {
      start?.click();
    });
    expect(channelState.current.start).toHaveBeenCalledWith('DingTalk Bot');
  });

  // 【補足】トークン無しかつループバックでない場合は操作権限が無いとみなし、読み取り専用表示・ボタン無効化を検証する。
  it('disables lifecycle controls without operator authority', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      token: '',
    };
    statusState.current.report = {
      security: {
        tokenConfigured: false,
        requireAuth: false,
        loopbackBind: false,
      },
    };
    await renderPage();

    expect(container.textContent).toContain('Channel management is read-only');
    const start = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(start?.disabled).toBe(true);
  });

  // 【補足】トークン設定済み・require-auth・ステータス取得不可のいずれでも、bearer が無ければ安全側に倒して
  // （fail closed）読み取り専用になることを検証する。
  it.each([
    [
      'a configured daemon token',
      { tokenConfigured: true, requireAuth: false, loopbackBind: true },
    ],
    [
      'require-auth',
      { tokenConfigured: false, requireAuth: true, loopbackBind: true },
    ],
    ['an unavailable status report', undefined],
  ])('fails closed without a bearer under %s', async (_label, security) => {
    workspaceState.current = {
      ...workspaceState.current,
      token: '',
    };
    statusState.current.report = security ? { security } : undefined;
    statusState.current.error = security
      ? undefined
      : new Error('status unavailable');
    await renderPage();

    expect(container.textContent).toContain('Channel management is read-only');
    const start = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(start?.disabled).toBe(true);
  });

  // 【補足】デーモンが channel_management 機能を持たないときは、チャネル API を読み込まず（autoLoad/enabled=false）
  // 未対応メッセージを表示し、ワークスペース選択も無効化することを検証する。
  it('does not load Channel routes when the capability is unavailable', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: { features: [], workspaces: [] },
    };
    await renderPage();

    expect(container.textContent).toContain(
      'Channel management is not supported',
    );
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: false,
      enabled: false,
      workspaceCwd: '/workspace/demo',
    });
    expect(
      document.querySelector<HTMLButtonElement>('[aria-label="Workspace"]')
        ?.disabled,
    ).toBe(true);
  });

  // 【補足】initialWorkspaceCwd の初期選択と、navigationRequest（外部からのナビゲーション要求カウンタ）が
  // 増えたときに再度そのワークスペースへ切り替えることを検証する。
  it('selects initialWorkspaceCwd and switches when navigationRequest advances', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/demo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/other',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelsManagerPage
            onClose={vi.fn()}
            initialWorkspaceCwd="/workspace/other"
            navigationRequest={1}
          />
        </I18nProvider>,
      );
    });
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/other',
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelsManagerPage
            onClose={vi.fn()}
            initialWorkspaceCwd="/workspace/demo"
            navigationRequest={2}
          />
        </I18nProvider>,
      );
    });
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/demo',
    });
  });
});

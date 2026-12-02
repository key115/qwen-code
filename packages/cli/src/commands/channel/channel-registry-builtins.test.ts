import { describe, expect, it, vi } from 'vitest';
import type { ChannelPlugin } from '@qwen-code/channel-base';

// 【補足】このファイルの役割: channel-registry.ts の組み込みチャネル読み込み（ensureBuiltins）と
// 管理用メタデータ検証（registerWithManagementValidation）の結合テスト。
// @qwen-code/channel-dingtalk だけを「管理用メタデータが不正な」プラグインに差し替え、
// - 不正なプラグインは管理機能（management）だけ外されてチャネル本体は登録され続けること
// - 他の組み込みチャネルは影響を受けずに管理可能として一覧に並ぶこと
// を確認する。channel-registry.test.ts と分かれているのは、レジストリがモジュールスコープの状態を持ち、
// vi.mock による組み込みパッケージの差し替えをファイル単位で隔離する必要があるため【推測】。

// 【補足】vi.hoisted は vi.mock より先に評価されるため、モック工場関数から参照する値はここで作る。

const { dingtalkPlugin } = vi.hoisted(() => {
  // A prototype-based (class-instance) plugin, a shape the extension loader
  // accepts: createChannel lives on the prototype, not as an own property.
  // 拡張機能のローダーが受け付けるクラスのインスタンス型のプラグイン。
  // createChannel は自身のプロパティではなくプロトタイプ上にある。
  class InvalidDingtalkPlugin {
    channelType = 'dingtalk';
    displayName = 'DingTalk';
    requiredConfigFields = ['clientId', 'clientSecret'];
    envResolvableConfigFields = ['clientId', 'clientSecret'];
    defaultSessionScope = 'thread';
    management = {
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          required: true,
        },
      ],
    };
    createChannel(): never {
      throw new Error('not used');
    }
  }
  return { dingtalkPlugin: new InvalidDingtalkPlugin() };
});

// 【補足】DingTalk パッケージをモックに置き換える。plugin は不正な管理メタデータを持つクラス型、
// webhookPlugin は送信専用（outboundOnly）でフィールドが空の正しい定義。
vi.mock('@qwen-code/channel-dingtalk', () => ({
  plugin: dingtalkPlugin,
  webhookPlugin: {
    channelType: 'dingtalk-webhook',
    displayName: 'DingTalk Webhook',
    outboundOnly: true,
    defaultDeliveryTarget: { type: 'chat', id: 'default' },
    management: { fields: [] },
    createChannel() {
      throw new Error('not used');
    },
  },
}));

import {
  getPlugin,
  registerPlugin,
  supportedChannelCatalog,
} from './channel-registry.js';

describe('built-in channel registry', () => {
  // 【補足】不正な組み込みプラグインがあっても:
  //   1. dws など他のチャネルには共通のアクセス制御フィールド（privatePolicy の 4 択、既定 pairing）が補われる
  //   2. dingtalk は manageable: false・fields 空でカタログに残る
  //   3. 管理可能なチャネルの一覧と順序が ensureBuiltins の登録順どおり
  //   4. 標準エラーに検証エラーの理由が出る
  //   5. getPlugin('dingtalk') は元とは別のコピーを返すが、プロトタイプ上の createChannel や
  //      各設定項目は保持され、management だけが undefined になる
  // を検証する。クラス型プラグインのメソッドがコピーで失われるとチャネル起動自体が壊れるため重要。
  it('keeps an invalid built-in channel running without management metadata', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    const catalog = await supportedChannelCatalog();
    expect(
      catalog
        .find((entry) => entry.type === 'dws')
        ?.fields.find((field) => field.key === 'privatePolicy'),
    ).toMatchObject({
      kind: 'enum',
      default: 'pairing',
      options: [
        { value: 'disabled', label: 'Disabled' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'open', label: 'Open' },
      ],
    });

    expect(catalog.find((entry) => entry.type === 'dingtalk')).toEqual({
      type: 'dingtalk',
      displayName: 'DingTalk',
      manageable: false,
      supportsQrLogin: false,
      fields: [],
    });
    expect(catalog.map((entry) => entry.type)).toContain('gitlab');
    expect(
      catalog.filter((entry) => entry.manageable).map((entry) => entry.type),
    ).toEqual([
      'weixin',
      'dingtalk-webhook',
      'dws',
      'email',
      'wecom',
      'wecom-callback',
      'wecom-webhook',
      'feishu',
      'feishu-webhook',
      'generic-webhook',
      'qq',
      'github',
      'gitlab',
    ]);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'Invalid management metadata in "dingtalk" channel: Channel field "settings" cannot be a required object.',
      ),
    );

    const plugin = await getPlugin('dingtalk');
    expect(plugin?.management).toBeUndefined();
    expect(plugin).not.toBe(dingtalkPlugin);
    expect(plugin?.createChannel).toBeTypeOf('function');
    expect(plugin?.createChannel).toBe(dingtalkPlugin.createChannel);
    expect(plugin?.channelType).toBe('dingtalk');
    expect(plugin?.requiredConfigFields).toEqual(['clientId', 'clientSecret']);
    expect(plugin?.envResolvableConfigFields).toEqual([
      'clientId',
      'clientSecret',
    ]);
    expect(plugin?.defaultSessionScope).toBe('thread');

    stderr.mockRestore();
  });

  // 【補足】object フィールドの子プロパティに "type" というキー名を使っても、
  // 予約語や判別用キーと誤認されて検証エラーにならないことを確認する（回帰テスト）。
  // あわせて、カタログではプラグイン定義のフィールドの後に共通フィールド（messageRoutes〜instructions）が
  // この順で補われること、instructions が複数行入力で DingTalk の置き換え動作に合った説明文を持つことも固定する。
  it('registers a nested property keyed "type" with management intact', async () => {
    const plugin: ChannelPlugin = {
      channelType: 'valid-nested-type-key',
      displayName: 'valid-nested-type-key',
      management: {
        fields: [
          {
            key: 'settings',
            label: 'Settings',
            kind: 'object',
            properties: [{ key: 'type', label: 'Type', kind: 'string' }],
          },
        ],
      },
      createChannel() {
        throw new Error('not used');
      },
    };
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    registerPlugin(plugin);

    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('Invalid management metadata'),
    );
    stderr.mockRestore();

    const registered = await getPlugin('valid-nested-type-key');
    expect(registered?.management).toBe(plugin.management);

    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'valid-nested-type-key',
    );
    expect(entry).toMatchObject({
      type: 'valid-nested-type-key',
      displayName: 'valid-nested-type-key',
      manageable: true,
    });
    expect(entry?.fields[0]).toEqual({
      key: 'settings',
      label: 'Settings',
      kind: 'object',
      properties: [{ key: 'type', label: 'Type', kind: 'string' }],
    });
    expect(entry?.fields.map((field) => field.key)).toEqual([
      'settings',
      'messageRoutes',
      'defaultMessageRoute',
      'privatePolicy',
      'allowedUsers',
      'groupPolicy',
      'operators',
      'sessionScope',
      'multiSession',
      'instructions',
    ]);
    expect(
      entry?.fields.find((field) => field.key === 'privatePolicy'),
    ).toMatchObject({ default: 'pairing' });
    // The shared descriptor is injected into every manageable channel, and
    // dingtalk substitutes its own default block instead of composing with it
    // (DingtalkAdapter.ts:908), so pin both the multiline render hint and the
    // neutral copy: neither survives an accidental revert to a plain string
    // field or to text that promises additive guidance.
    // すべての管理可能なチャネルに共通の記述子を補うが、DingTalk はその指示に追記せず、自分の既定ブロックと置き換える（DingtalkAdapter.ts:908）。
    // 複数行の表示ヒントと、追記を約束しない中立な説明文の両方を確かめ、単なる文字列入力や古い説明へ戻るのを検出する。
    const instructions = entry?.fields.find(
      (field) => field.key === 'instructions',
    );
    expect(instructions).toMatchObject({ kind: 'string', multiline: true });
    expect(instructions?.description).toContain(
      'replace their own default guidance',
    );
  });
});

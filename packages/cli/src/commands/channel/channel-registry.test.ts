import { describe, expect, it, vi } from 'vitest';
import type { ChannelPlugin } from '@qwen-code/channel-base';
import {
  getPlugin,
  registerPlugin,
  supportedChannelCatalog,
} from './channel-registry.js';

// 【補足】このファイルの役割: channel-registry.ts の単体テスト。主に次の 3 点を検証する。
//   1. registerPlugin() 時の管理用メタデータ（management: Web UI の設定フォーム定義）の検証と、
//      不正なときに「管理機能だけ外してチャネル本体は登録する」フェイルクローズ動作
//   2. supportedChannelCatalog() が Web UI / SDK 向けに返すカタログの形（共通フィールドの自動補完、
//      送信専用チャネルの配信先メタデータ、旧来の形の互換性）
//   3. 実際の組み込みチャネル（telegram, dingtalk, github など）が公開するフィールド定義
// レジストリはモジュールスコープの Map でテスト間で共有されるため、各テストは 'valid-…' / 'invalid-…' の
// 一意な channelType を使い、最後のテストではそれらを除外して組み込みチャネルだけを見る。
// カタログの利用者は packages/cli/src/serve/routes/workspace-channel-management.ts（デーモンの管理 API）。

// 【補足】management.fields に任意の（不正な）値を入れたテスト用プラグインを作るヘルパー。
// `as unknown as ChannelPlugin` は型検査を意図的に回避する二段キャスト（Java の (Object) を経由したキャスト相当）で、
// 型上は書けない不正値を渡して実行時検証を試すために使う。
function invalidPlugin(
  type: string,
  fields: readonly unknown[],
): ChannelPlugin {
  return {
    channelType: type,
    displayName: type,
    management: { fields },
    createChannel() {
      throw new Error('not used');
    },
  } as unknown as ChannelPlugin;
}

describe('channel registry', () => {
  // 【補足】送信専用（outboundOnly）チャネルは会話を受信しないため、privatePolicy などの共通アクセス制御
  // フィールドを補わず、プラグイン定義のフィールドだけを公開することを検証する。
  // 既定の配信先（defaultDeliveryTarget）はコピーして返す（toBe でない＝元オブジェクトを外部に漏らさない）。
  it('publishes an outbound destination without injecting conversation controls', async () => {
    const plugin: ChannelPlugin = {
      channelType: 'valid-outbound-only',
      displayName: 'Outbound only',
      outboundOnly: true,
      defaultDeliveryTarget: {
        type: 'chat',
        id: 'default',
        label: 'Configured group',
      },
      management: {
        fields: [
          {
            key: 'webhookUrl',
            label: 'Webhook URL',
            kind: 'secret',
            required: true,
            envResolvable: true,
          },
        ],
      },
      createChannel() {
        throw new Error('not used');
      },
    };
    registerPlugin(plugin);

    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === plugin.channelType,
    );
    expect(entry).toEqual({
      type: plugin.channelType,
      displayName: plugin.displayName,
      manageable: true,
      supportsQrLogin: false,
      outboundOnly: true,
      defaultDeliveryTarget: {
        type: 'chat',
        id: 'default',
        label: 'Configured group',
      },
      fields: plugin.management?.fields,
    });
    expect(entry?.defaultDeliveryTarget).not.toBe(plugin.defaultDeliveryTarget);
  });

  // 【補足】配信先メタデータを持たないチャネルでは outboundOnly / defaultDeliveryTarget のキー自体を
  // 出力しない（undefined を含めない）ことを検証する。古いクライアントが期待する形を保つため。
  it('keeps the legacy catalog shape when delivery metadata is omitted', async () => {
    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'dingtalk',
    );
    expect(Object.keys(entry!).sort()).toEqual([
      'displayName',
      'fields',
      'manageable',
      'supportsQrLogin',
      'type',
    ]);
    expect(entry?.fields).toContainEqual(
      expect.objectContaining({ key: 'privatePolicy' }),
    );
  });

  // 【補足】配信先 ID の上限ちょうど（2048 文字 = MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH）と、
  // 前後に空白を含む ID は有効として受け付け、値も変更しないことを検証する。
  // it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest 相当）で、$name がテスト名に展開される。
  it.each([
    { name: 'length-boundary', id: 'x'.repeat(2048) },
    { name: 'surrounding-whitespace', id: ' default ' },
  ])('preserves a valid $name target ID', async ({ name, id }) => {
    const plugin: ChannelPlugin = {
      ...invalidPlugin(`valid-delivery-${name}`, []),
      defaultDeliveryTarget: { type: 'chat', id },
    };
    registerPlugin(plugin);
    expect(
      (await supportedChannelCatalog()).find(
        (candidate) => candidate.type === plugin.channelType,
      ),
    ).toMatchObject({
      manageable: true,
      defaultDeliveryTarget: { type: 'chat', id },
    });
  });

  // 【補足】配信先メタデータの不正パターン（真偽値でない outboundOnly、null/配列の配信先、未知の type、
  // 空白だけの ID、上限超過、URL そのものを ID にしたもの（Webhook のトークンが漏れる）、数値のラベル、
  // 認証情報らしき余分なキー）では、管理機能と配信ヒントをすべて外して登録することを検証する。
  // URL や秘密情報が Web UI に公開されるのを防ぐセキュリティ上の検証でもある。
  it.each([
    { name: 'outbound-flag', metadata: { outboundOnly: 'true' } },
    { name: 'null-target', metadata: { defaultDeliveryTarget: null } },
    { name: 'array-target', metadata: { defaultDeliveryTarget: [] } },
    {
      name: 'target-type',
      metadata: { defaultDeliveryTarget: { type: 'url', id: 'default' } },
    },
    {
      name: 'target-id',
      metadata: { defaultDeliveryTarget: { type: 'chat', id: '   ' } },
    },
    {
      name: 'oversize-target-id',
      metadata: {
        defaultDeliveryTarget: { type: 'chat', id: 'x'.repeat(2049) },
      },
    },
    ...[
      'https://oapi.dingtalk.com/robot/send?access_token=private-token',
      ' HTTPS://oapi.dingtalk.com/robot/send?access_token=private-token ',
    ].map((id, index) => ({
      name: `url-target-id-${index}`,
      metadata: { defaultDeliveryTarget: { type: 'chat', id } },
    })),
    {
      name: 'target-label',
      metadata: {
        defaultDeliveryTarget: { type: 'chat', id: 'default', label: 3 },
      },
    },
    {
      name: 'target-credentials',
      metadata: {
        defaultDeliveryTarget: {
          type: 'chat',
          id: 'default',
          webhookUrl: 'https://example.invalid/secret',
        },
      },
    },
  ])('does not publish invalid $name metadata', async ({ name, metadata }) => {
    const plugin = {
      ...invalidPlugin(`invalid-delivery-${name}`, []),
      ...metadata,
    } as unknown as ChannelPlugin;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      registerPlugin(plugin);
      const registered = await getPlugin(plugin.channelType);
      expect(registered?.createChannel).toBe(plugin.createChannel);
      expect(registered?.management).toBeUndefined();
      expect(registered?.outboundOnly).toBeUndefined();
      expect(registered?.defaultDeliveryTarget).toBeUndefined();
      expect(
        (await supportedChannelCatalog()).find(
          (candidate) => candidate.type === plugin.channelType,
        ),
      ).toEqual({
        type: plugin.channelType,
        displayName: plugin.displayName,
        manageable: false,
        supportsQrLogin: false,
        fields: [],
      });
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】配信先メタデータ自体は正しくても、フィールド定義など他の管理用メタデータが不正なら
  // outboundOnly / defaultDeliveryTarget も一緒に外すことを検証する（部分的に公開しない）。
  it('strips delivery hints when other management metadata is invalid', async () => {
    const plugin: ChannelPlugin = {
      ...invalidPlugin('invalid-outbound-management', [
        { key: 'token', label: 'Token', kind: 'unsupported' },
      ]),
      outboundOnly: true,
      defaultDeliveryTarget: { type: 'chat', id: 'default' },
    };
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      registerPlugin(plugin);
      expect(
        (await supportedChannelCatalog()).find(
          (entry) => entry.type === plugin.channelType,
        ),
      ).toEqual({
        type: plugin.channelType,
        displayName: plugin.displayName,
        manageable: false,
        supportsQrLogin: false,
        fields: [],
      });
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】supportsOutputMode: true を宣言したプラグインにだけ、共通の outputMode フィールド
  // （per_task / per_response / per_turn、既定 per_turn）が 1 つだけ補われることを検証する。
  it('adds the shared output descriptor only when a plugin opts in', async () => {
    registerPlugin({
      channelType: 'valid-output-mode',
      displayName: 'Shared output mode',
      supportsOutputMode: true,
      management: { fields: [] },
      createChannel() {
        throw new Error('not used');
      },
    });
    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'valid-output-mode',
    );
    const fields = entry?.fields.filter((field) => field.key === 'outputMode');
    expect(fields).toHaveLength(1);
    expect(fields?.[0]).toMatchObject({
      kind: 'enum',
      options: [
        { value: 'per_task' },
        { value: 'per_response' },
        { value: 'per_turn' },
      ],
    });
    expect(fields?.[0]?.default).toBe('per_turn');
  });

  // 【補足】プラグインが自前で sessionScope フィールドを宣言した場合は共通フィールドを重複して補わず、
  // 既定値には実行時の defaultSessionScope（ここでは thread）を入れることを検証する。
  it('publishes a plugin session-scope descriptor once with its runtime default', async () => {
    registerPlugin({
      channelType: 'valid-custom-session-scope',
      displayName: 'Custom scope',
      defaultSessionScope: 'thread',
      management: {
        fields: [
          {
            key: 'sessionScope',
            label: 'Conversation scope',
            kind: 'enum',
            options: [
              { value: 'user', label: 'User' },
              { value: 'thread', label: 'Thread' },
            ],
          },
        ],
      },
      createChannel() {
        throw new Error('not used');
      },
    });

    const descriptor = (await supportedChannelCatalog()).find(
      (entry) => entry.type === 'valid-custom-session-scope',
    );
    const scopeFields = descriptor?.fields.filter(
      (field) => field.key === 'sessionScope',
    );
    expect(scopeFields).toHaveLength(1);
    expect(scopeFields?.[0]).toMatchObject({
      label: 'Conversation scope',
      default: 'thread',
    });
  });

  // 【補足】defaultSessionScope が許可された値（user / thread / chat_thread / single）以外なら管理機能を外す。
  // `as never` はどんな型にも代入できる never 型へのキャストで、型検査を通して不正値を渡すための手段。
  it('strips management for an invalid runtime session-scope default', async () => {
    registerPlugin({
      channelType: 'invalid-session-scope-default',
      displayName: 'Invalid scope',
      defaultSessionScope: 'workspace' as never,
      management: { fields: [] },
      createChannel() {
        throw new Error('not used');
      },
    });

    await expect(getPlugin('invalid-session-scope-default')).resolves.toEqual(
      expect.objectContaining({ management: undefined }),
    );
  });

  // 【補足】フィールド定義の不正パターンを網羅した表。各ケースについて、標準エラーに期待どおりの理由が出て、
  // 管理機能だけが外され（manageable: false, fields: []）、createChannel は保持されることを検証する。
  // 主な分類: 共通フィールドの自前宣言、入れ子での secret / 環境変数参照、必須の object、予約キー
  // （__proto__ などプロトタイプ汚染の恐れがある名前と "type"）、enum の選択肢、数値の範囲指定、
  // ラベル・説明・既定値の型、object の properties、キーの重複。
  it.each([
    {
      type: 'invalid-output-mode-descriptor',
      fields: [
        {
          key: 'outputMode',
          label: 'Output Mode',
          kind: 'enum',
          options: [{ value: 'all', label: 'All' }],
        },
      ],
      message:
        'Channel field "outputMode" is shared; declare supportsOutputMode instead.',
    },
    {
      type: 'invalid-nested-secret',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: [{ key: 'token', label: 'Token', kind: 'secret' }],
        },
      ],
      message: 'Channel field "settings.token" cannot declare a nested secret.',
    },
    {
      type: 'invalid-nested-environment',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: [
            {
              key: 'endpoint',
              label: 'Endpoint',
              kind: 'string',
              envResolvable: true,
            },
          ],
        },
      ],
      message:
        'Channel field "settings.endpoint" cannot resolve environment references.',
    },
    {
      type: 'invalid-required-object',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          required: true,
        },
      ],
      message: 'Channel field "settings" cannot be a required object.',
    },
    {
      type: 'invalid-truthy-required-object',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          required: 'true',
        },
      ],
      message: 'Channel field "settings" cannot be a required object.',
    },
    {
      type: 'invalid-truthy-nested-environment',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: [
            {
              key: 'endpoint',
              label: 'Endpoint',
              kind: 'string',
              envResolvable: 'yes',
            },
          ],
        },
      ],
      message:
        'Channel field "settings.endpoint" cannot resolve environment references.',
    },
    {
      type: 'invalid-env-resolvable-object',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          envResolvable: true,
        },
      ],
      message:
        'Channel field "settings" cannot resolve environment references.',
    },
    {
      type: 'invalid-reserved-field-key',
      fields: [
        {
          key: 'constructor',
          label: 'Constructor',
          kind: 'string',
        },
      ],
      message: 'Channel field "constructor" cannot use a reserved key.',
    },
    {
      type: 'invalid-reserved-property-key',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: [
            { key: 'prototype', label: 'Prototype', kind: 'string' },
          ],
        },
      ],
      message: 'Channel field "settings.prototype" cannot use a reserved key.',
    },
    {
      type: 'invalid-depth2-nested-secret',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: [
            {
              key: 'inner',
              label: 'Inner',
              kind: 'object',
              properties: [{ key: 'token', label: 'Token', kind: 'secret' }],
            },
          ],
        },
      ],
      message:
        'Channel field "settings.inner.token" cannot declare a nested secret.',
    },
    {
      type: 'invalid-depth2-reserved-key',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: [
            {
              key: 'inner',
              label: 'Inner',
              kind: 'object',
              properties: [
                { key: '__proto__', label: 'Proto', kind: 'string' },
              ],
            },
          ],
        },
      ],
      message:
        'Channel field "settings.inner.__proto__" cannot use a reserved key.',
    },
    {
      type: 'invalid-reserved-type-key',
      fields: [
        {
          key: 'type',
          label: 'Type',
          kind: 'string',
        },
      ],
      message: 'Channel field "type" cannot use the reserved key "type".',
    },
    {
      type: 'invalid-field-without-key',
      fields: [{ label: 'Token', kind: 'string', required: true }],
      message: 'Channel field "undefined" must declare a non-empty string key.',
    },
    {
      type: 'invalid-unknown-kind',
      fields: [{ key: 'retries', label: 'Retries', kind: 'sting' }],
      message: 'Channel field "retries" declares an unknown kind "sting".',
    },
    {
      type: 'invalid-enum-without-options',
      fields: [
        {
          key: 'mode',
          label: 'Mode',
          kind: 'enum',
          required: true,
        },
      ],
      message: 'Channel field "mode" must declare at least one option.',
    },
    {
      type: 'invalid-enum-empty-options',
      fields: [{ key: 'mode', label: 'Mode', kind: 'enum', options: [] }],
      message: 'Channel field "mode" must declare at least one option.',
    },
    {
      type: 'invalid-enum-string-options',
      fields: [
        {
          key: 'mode',
          label: 'Mode',
          kind: 'enum',
          options: ['allowlist', 'open'],
        },
      ],
      message:
        'Channel field "mode" must declare non-empty string option values.',
    },
    {
      type: 'invalid-enum-empty-option-value',
      fields: [
        {
          key: 'mode',
          label: 'Mode',
          kind: 'enum',
          options: [{ value: '', label: 'Empty' }],
        },
      ],
      message:
        'Channel field "mode" must declare non-empty string option values.',
    },
    {
      type: 'invalid-enum-duplicate-option-values',
      fields: [
        {
          key: 'mode',
          label: 'Mode',
          kind: 'enum',
          options: [
            { value: 'fast', label: 'Fast' },
            { value: 'fast', label: 'Fastest' },
          ],
        },
      ],
      message: 'Channel field "mode" declares duplicate option values.',
    },
    {
      type: 'invalid-non-finite-exclusive-minimum',
      fields: [
        {
          key: 'retries',
          label: 'Retries',
          kind: 'number',
          exclusiveMinimum: Number.NaN,
        },
      ],
      message:
        'Channel field "retries" must declare a finite exclusiveMinimum.',
    },
    {
      type: 'invalid-exclusive-minimum-on-string',
      fields: [
        {
          key: 'retentionDays',
          label: 'Retention days',
          kind: 'string',
          exclusiveMinimum: 0,
        },
      ],
      message:
        'Channel field "retentionDays" can only declare exclusiveMinimum on number fields.',
    },
    {
      type: 'invalid-maximum-on-string',
      fields: [
        {
          key: 'retentionDays',
          label: 'Retention days',
          kind: 'string',
          maximum: 0,
        },
      ],
      message:
        'Channel field "retentionDays" can only declare maximum on number fields.',
    },
    {
      type: 'invalid-non-finite-maximum',
      fields: [
        {
          key: 'retries',
          label: 'Retries',
          kind: 'number',
          maximum: Number.NaN,
        },
      ],
      message: 'Channel field "retries" must declare a finite maximum.',
    },
    {
      type: 'invalid-maximum-leaves-no-valid-value',
      fields: [
        {
          key: 'retries',
          label: 'Retries',
          kind: 'number',
          exclusiveMinimum: 5,
          maximum: 5,
        },
      ],
      message:
        'Channel field "retries" declares a maximum that leaves no valid value.',
    },
    {
      type: 'invalid-non-finite-minimum',
      fields: [
        {
          key: 'retries',
          label: 'Retries',
          kind: 'number',
          minimum: Number.NaN,
        },
      ],
      message: 'Channel field "retries" must declare a finite minimum.',
    },
    {
      type: 'invalid-minimum-on-string',
      fields: [
        {
          key: 'retentionDays',
          label: 'Retention days',
          kind: 'string',
          minimum: 0,
        },
      ],
      message:
        'Channel field "retentionDays" can only declare minimum on number fields.',
    },
    {
      type: 'invalid-maximum-below-inclusive-minimum',
      fields: [
        {
          key: 'retries',
          label: 'Retries',
          kind: 'number',
          minimum: 6,
          maximum: 5,
        },
      ],
      message:
        'Channel field "retries" declares a maximum that leaves no valid value.',
    },
    {
      type: 'invalid-env-resolvable-number',
      fields: [
        {
          key: 'timeout',
          label: 'Timeout',
          kind: 'number',
          envResolvable: true,
        },
      ],
      message: 'Channel field "timeout" cannot resolve environment references.',
    },
    {
      type: 'invalid-env-resolvable-enum',
      fields: [
        {
          key: 'mode',
          label: 'Mode',
          kind: 'enum',
          envResolvable: true,
          options: [{ value: 'safe', label: 'Safe' }],
        },
      ],
      message: 'Channel field "mode" cannot resolve environment references.',
    },
    {
      type: 'invalid-env-resolvable-boolean',
      fields: [
        {
          key: 'enabled',
          label: 'Enabled',
          kind: 'boolean',
          envResolvable: true,
        },
      ],
      message: 'Channel field "enabled" cannot resolve environment references.',
    },
    {
      type: 'invalid-missing-label',
      fields: [{ key: 'token', kind: 'string' }],
      message: 'Channel field "token" must declare a string label.',
    },
    {
      type: 'invalid-object-label',
      fields: [{ key: 'token', label: { en: 'Token' }, kind: 'secret' }],
      message: 'Channel field "token" must declare a string label.',
    },
    {
      type: 'invalid-non-string-description',
      fields: [
        {
          key: 'token',
          label: 'Token',
          kind: 'string',
          description: ['rich'],
        },
      ],
      message: 'Channel field "token" must declare a string description.',
    },
    {
      type: 'invalid-non-string-default',
      fields: [
        {
          key: 'mode',
          label: 'Mode',
          kind: 'enum',
          default: 42,
          options: [{ value: 'safe', label: 'Safe' }],
        },
      ],
      message: 'Channel field "mode" must declare a string default.',
    },
    {
      type: 'invalid-enum-default-not-in-options',
      fields: [
        {
          key: 'mode',
          label: 'Mode',
          kind: 'enum',
          default: 'turbo',
          options: [
            { value: 'safe', label: 'Safe' },
            { value: 'fast', label: 'Fast' },
          ],
        },
      ],
      message:
        'Channel field "mode" declares a default that is not one of its options.',
    },
    {
      type: 'invalid-object-properties-not-array',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: '',
        },
      ],
      message: 'Channel field "settings" must declare a properties array.',
    },
    {
      type: 'invalid-object-without-properties',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
        },
      ],
      message: 'Channel field "settings" must declare a properties array.',
    },
    {
      type: 'invalid-object-with-empty-properties',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: [],
        },
      ],
      message: 'Channel field "settings" must declare at least one property.',
    },
    {
      type: 'invalid-duplicate-top-level-field',
      fields: [
        { key: 'token', label: 'Token', kind: 'secret' },
        { key: 'token', label: 'Token', kind: 'string' },
      ],
      message: 'Channel field "token" is declared more than once.',
    },
    {
      type: 'invalid-duplicate-nested-field',
      fields: [
        {
          key: 'settings',
          label: 'Settings',
          kind: 'object',
          properties: [
            { key: 'enabled', label: 'Enabled', kind: 'boolean' },
            { key: 'enabled', label: 'Enabled', kind: 'boolean' },
          ],
        },
      ],
      message: 'Channel field "settings.enabled" is declared more than once.',
    },
  ])(
    'registers $type without management metadata',
    async ({ type, fields, message }) => {
      const plugin = invalidPlugin(type, fields);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      registerPlugin(plugin);

      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          `Invalid management metadata in "${type}" channel: ${message}`,
        ),
      );
      stderr.mockRestore();

      const registered = await getPlugin(type);
      expect(registered?.management).toBeUndefined();
      expect(registered).not.toBe(plugin);
      expect(registered?.createChannel).toBe(plugin.createChannel);

      const entry = (await supportedChannelCatalog()).find(
        (candidate) => candidate.type === type,
      );
      expect(entry).toEqual({
        type,
        displayName: type,
        manageable: false,
        supportsQrLogin: false,
        fields: [],
      });
    },
  );

  // 【補足】QR コードログイン（qrLogin）の宣言が不正（null、オブジェクトでない、start がない、関数でない）でも
  // 登録時に例外を投げず、管理機能を外すだけで済ませることを検証する。
  // %s は配列形式の it.each で 1 番目の要素がテスト名に入るプレースホルダー。
  it.each([
    ['null', null],
    ['a non-object', 'qr'],
    ['an object without start', {}],
    ['a non-function start', { start: 42 }],
  ])(
    'strips management when qrLogin is %s instead of throwing',
    async (_label, qrLogin) => {
      const type = `invalid-qr-login-${_label.replace(/[^a-z]+/g, '-')}`;
      const plugin = {
        channelType: type,
        displayName: type,
        management: { fields: [], qrLogin },
        createChannel() {
          throw new Error('not used');
        },
      } as unknown as ChannelPlugin;
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      registerPlugin(plugin);

      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          'Channel management metadata must declare qrLogin.start as a function.',
        ),
      );
      stderr.mockRestore();

      const registered = await getPlugin(type);
      expect(registered?.management).toBeUndefined();
    },
  );

  // 【補足】start が関数の正しい qrLogin なら管理機能を残し、カタログで supportsQrLogin: true になることを検証する。
  it('keeps management when qrLogin declares a start function', async () => {
    const plugin = {
      channelType: 'valid-qr-login',
      displayName: 'valid-qr-login',
      management: { fields: [], qrLogin: { start: () => () => {} } },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin;

    registerPlugin(plugin);

    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'valid-qr-login',
    );
    expect(entry?.manageable).toBe(true);
    expect(entry?.supportsQrLogin).toBe(true);
  });

  // 【補足】management に fields 配列がない場合も、チャネル本体は登録し管理機能だけを外すことを検証する。
  it('registers a plugin whose management descriptor lacks a fields array without management metadata', async () => {
    const plugin = {
      channelType: 'invalid-missing-fields-array',
      displayName: 'invalid-missing-fields-array',
      management: {},
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    registerPlugin(plugin);

    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'Invalid management metadata in "invalid-missing-fields-array" channel: Channel management metadata must declare a fields array.',
      ),
    );
    stderr.mockRestore();

    const registered = await getPlugin('invalid-missing-fields-array');
    expect(registered?.management).toBeUndefined();
    expect(registered).not.toBe(plugin);
    expect(registered?.createChannel).toBe(plugin.createChannel);

    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'invalid-missing-fields-array',
    );
    expect(entry).toEqual({
      type: 'invalid-missing-fields-array',
      displayName: 'invalid-missing-fields-array',
      manageable: false,
      supportsQrLogin: false,
      fields: [],
    });
  });

  // 【補足】validateConfig（設定保存前の追加検証フック）が関数でなければ管理機能を外すことを検証する。
  it('registers a plugin whose validateConfig is not a function without management metadata', async () => {
    const plugin = {
      channelType: 'invalid-validate-config',
      displayName: 'invalid-validate-config',
      management: {
        fields: [{ key: 'token', label: 'Token', kind: 'string' }],
        validateConfig: { report: true },
      },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    registerPlugin(plugin);

    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'Invalid management metadata in "invalid-validate-config" channel: Channel management metadata must declare validateConfig as a synchronous function.',
      ),
    );
    stderr.mockRestore();

    const registered = await getPlugin('invalid-validate-config');
    expect(registered?.management).toBeUndefined();
    expect(registered).not.toBe(plugin);
    expect(registered?.createChannel).toBe(plugin.createChannel);

    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'invalid-validate-config',
    );
    expect(entry).toEqual({
      type: 'invalid-validate-config',
      displayName: 'invalid-validate-config',
      manageable: false,
      supportsQrLogin: false,
      fields: [],
    });
  });

  // 【補足】validateConfig は同期関数でなければならない。async 関数は Promise を返すため、
  // 呼び出し側で検証結果を同期的に得られず、検証をすり抜ける恐れがある。そのため拒否されることを検証する。
  it('registers a plugin whose validateConfig is async without management metadata', async () => {
    const plugin = {
      channelType: 'invalid-async-validate-config',
      displayName: 'invalid-async-validate-config',
      management: {
        fields: [{ key: 'token', label: 'Token', kind: 'string' }],
        validateConfig: async () => undefined,
      },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    registerPlugin(plugin);

    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'Invalid management metadata in "invalid-async-validate-config" channel: Channel management metadata must declare validateConfig as a synchronous function.',
      ),
    );
    stderr.mockRestore();

    const registered = await getPlugin('invalid-async-validate-config');
    expect(registered?.management).toBeUndefined();
    expect(registered).not.toBe(plugin);
    expect(registered?.createChannel).toBe(plugin.createChannel);

    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'invalid-async-validate-config',
    );
    expect(entry).toEqual({
      type: 'invalid-async-validate-config',
      displayName: 'invalid-async-validate-config',
      manageable: false,
      supportsQrLogin: false,
      fields: [],
    });
  });

  // 【補足】Object.create(null) で作ったプロトタイプのないプラグインでも、管理機能を外したコピーは
  // Object.prototype を継承する（toString などが使える）ことを検証する。
  // コピー作成時の `Object.getPrototypeOf(plugin) ?? Object.prototype` のフォールバック経路の確認。
  it('registers a null-prototype plugin without management metadata and keeps Object.prototype behavior', async () => {
    const plugin = Object.assign(Object.create(null), {
      channelType: 'invalid-null-prototype-plugin',
      displayName: 'invalid-null-prototype-plugin',
      management: {
        fields: [
          {
            key: 'settings',
            label: 'Settings',
            kind: 'object',
            required: true,
          },
        ],
      },
      createChannel() {
        throw new Error('not used');
      },
    }) as ChannelPlugin;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    registerPlugin(plugin);

    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'Invalid management metadata in "invalid-null-prototype-plugin" channel: Channel field "settings" cannot be a required object.',
      ),
    );
    stderr.mockRestore();

    const registered = await getPlugin('invalid-null-prototype-plugin');
    expect(registered?.management).toBeUndefined();
    expect(registered).not.toBe(plugin);
    expect(Object.getPrototypeOf(registered)).toBe(Object.prototype);
    expect(registered?.createChannel).toBe(plugin.createChannel);
  });

  // 【補足】management がクラスの getter（setter なし）で定義されていると、単純な代入では上書きできない。
  // registry 側が defineProperty でコピー上に undefined の値を定義して隠すことで、
  // 例外なく管理機能を外せることを検証する。
  it('registers a plugin whose management is a getter-only accessor without management metadata', async () => {
    class GetterManagementPlugin {
      channelType = 'invalid-getter-management';
      displayName = 'invalid-getter-management';
      get management() {
        return {
          fields: [
            {
              key: 'settings',
              label: 'Settings',
              kind: 'object',
              required: true,
            },
          ],
        };
      }
      createChannel(): never {
        throw new Error('not used');
      }
    }
    const plugin = new GetterManagementPlugin() as unknown as ChannelPlugin;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    registerPlugin(plugin);

    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'Invalid management metadata in "invalid-getter-management" channel: Channel field "settings" cannot be a required object.',
      ),
    );
    stderr.mockRestore();

    const registered = await getPlugin('invalid-getter-management');
    expect(registered?.management).toBeUndefined();
    expect(registered).not.toBe(plugin);
    expect(registered?.createChannel).toBe(plugin.createChannel);
  });

  // 【補足】object フィールドは required: true を禁止しているが、明示的な required: false は許可されることを検証する。
  // 正常なプラグインはコピーされず元のオブジェクトがそのまま登録される（toBe(plugin)）。
  // あわせて共通の sessionScope フィールドに 4 択と実行時の既定値 thread が入ることも確認する。
  it('registers an object field declaring required: false with management intact', async () => {
    const plugin: ChannelPlugin = {
      channelType: 'valid-optional-required-object',
      displayName: 'valid-optional-required-object',
      defaultSessionScope: 'thread',
      management: {
        fields: [
          {
            key: 'settings',
            label: 'Settings',
            kind: 'object',
            required: false,
            properties: [{ key: 'enabled', label: 'Enabled', kind: 'boolean' }],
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

    const registered = await getPlugin('valid-optional-required-object');
    expect(registered).toBe(plugin);
    expect(registered?.management).toBe(plugin.management);

    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'valid-optional-required-object',
    );
    expect(entry?.manageable).toBe(true);
    expect(
      entry?.fields.find((field) => field.key === 'sessionScope'),
    ).toMatchObject({
      default: 'thread',
      options: [
        { value: 'user' },
        { value: 'thread' },
        { value: 'chat_thread' },
        { value: 'single' },
      ],
    });
  });

  // 【補足】minimum と maximum が同じ（有効値がちょうど 1 つ）の数値フィールドを有効として受け付けることを検証する。
  it('registers a single-value interval whose maximum equals its inclusive floor', async () => {
    // The inclusive clause must stay strict `<`. Copying the exclusive
    // sibling's `<=` one line above would refuse a field with exactly one
    // legal value and drop that channel's whole management surface — and
    // every other new case here is a rejection, so nothing else notices.
    // 境界を含む方の条件では厳密な < を使う。
    // 上の境界を含まない欄の <= を転記すると、有効な値がちょうど1つのフィールドを拒否し、チャネルの管理機能全体が使えなくなる。
    // 他の追加ケースはすべて拒否を検証するので、この違いを検出できない。
    const plugin: ChannelPlugin = {
      channelType: 'valid-single-value-interval',
      displayName: 'valid-single-value-interval',
      defaultSessionScope: 'thread',
      management: {
        fields: [
          {
            key: 'retries',
            label: 'Retries',
            kind: 'number',
            minimum: 5,
            maximum: 5,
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

    const entry = (await supportedChannelCatalog()).find(
      (candidate) => candidate.type === 'valid-single-value-interval',
    );
    expect(entry?.manageable).toBe(true);
    expect(
      entry?.fields.find((field) => field.key === 'retries'),
    ).toMatchObject({ minimum: 5, maximum: 5 });
  });

  // 【補足】実際の組み込みチャネルのカタログを総合的に固定するテスト。検証内容:
  //   - 組み込みチャネルの一覧と順序、telegram だけが管理不可（Web UI から設定できない）であること
  //   - outputMode を持つのは dingtalk だけ、weixin の groupPolicy は disabled のみ、weixin に baseUrl がないこと
  //   - 受信チャネルの instructions が 1 つで複数行入力になっていること
  //   - Webhook 系（dingtalk / feishu / wecom / generic）は送信専用で、秘密情報を secret 種別・環境変数参照可で公開すること
  //   - dingtalk / wecom / feishu と github / gitlab のアクセス制御・セッション範囲の既定値
  //   - カタログを JSON 化しても関数（createChannel）が含まれないこと
  // テスト内で登録した 'valid-' / 'invalid-' 系のプラグインは除外してから比較する。
  it('only marks the manually configurable built-in types as manageable', async () => {
    const catalog = await supportedChannelCatalog();
    const builtinCatalog = catalog.filter(
      (entry) =>
        !entry.type.startsWith('invalid-') && !entry.type.startsWith('valid-'),
    );
    expect(builtinCatalog.map((entry) => entry.type)).toEqual([
      'telegram',
      'weixin',
      'dingtalk',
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
    expect(
      builtinCatalog
        .filter((entry) => entry.manageable)
        .map((entry) => entry.type),
    ).toEqual([
      'weixin',
      'dingtalk',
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
    expect(
      builtinCatalog
        .filter((entry) =>
          entry.fields.some((field) => field.key === 'outputMode'),
        )
        .map((entry) => entry.type),
    ).toEqual(['dingtalk']);
    // WeChat's iLink Bot only produces direct messages, so its group policy
    // must offer nothing else. Without this the shared four-option descriptor
    // would silently come back and let an operator enable a mode the adapter
    // can never reach.
    // WeChat の iLink Bot はダイレクトメッセージだけを受け取るので、グループポリシーにも他の選択肢を表示しない。
    // 共通の4択に戻って、アダプターが処理できないモードを運用者が有効にできてしまうのを防ぐ。
    expect(
      builtinCatalog
        .find((entry) => entry.type === 'weixin')
        ?.fields.find((field) => field.key === 'groupPolicy'),
    ).toMatchObject({
      kind: 'enum',
      required: true,
      default: 'disabled',
      options: [{ value: 'disabled', label: 'Disabled' }],
    });
    // No API-root knob: `connect()` replaces the configured root with the one
    // stored at login, and both login paths always store one, so the field
    // would promise an override that can never reach a request.
    // API のルートを設定する項目は用意しない。
    // どちらのログイン経路もルートを保存し、connect() が設定上のルートをその値で置き換えるので、入力してもリクエストには反映されない。
    expect(
      builtinCatalog
        .find((entry) => entry.type === 'weixin')
        ?.fields.some((field) => field.key === 'baseUrl'),
    ).toBe(false);
    // The registry skips the shared `instructions` injection for any channel
    // that declares its own, so pin the render invariants the editor depends on
    // for every manageable inbound type: one field, plus the multiline hint
    // (without it the editor falls back to a single-line input that flattens
    // stored guidance on the first edit). The copy guarantee is scoped to the
    // injected descriptor, because a channel declaring its own `instructions`
    // takes the skip branch and may carry tailored neutral copy, and it is
    // asserted where an operator actually reads it
    // (ChannelEditorDialog.test.tsx): fieldDescription resolves
    // `${labelKey}.description` and falls back to this literal only when that
    // i18n key is missing.
    // 独自に instructions を宣言するチャネルには共通のフィールドを補わない。
    // そのため管理可能な受信チャネルの種類ごとに、フィールドが1つで複数行表示のヒントを持つことを確かめる。
    // ヒントが欠けるとエディターは1行入力に戻り、最初の編集で保存済みの指示の改行をなくしてしまう。
    // 独自の instructions には用途に合わせた中立な説明があり得るため、文面の検証は自動補完した記述子に限る。
    // 運用者が実際に読む場所の ChannelEditorDialog.test.tsx で、fieldDescription がラベルキーの description を参照し、対訳がないときだけこの文字列を使う経路を確かめる。
    for (const entry of builtinCatalog.filter(
      (item) => item.manageable && !item.outboundOnly,
    )) {
      const instructions = entry.fields.filter(
        (field) => field.key === 'instructions',
      );
      expect(instructions).toHaveLength(1);
      expect(instructions[0]).toMatchObject({
        kind: 'string',
        multiline: true,
      });
      const declaresOwnInstructions = (
        await getPlugin(entry.type)
      )?.management?.fields?.some((field) => field.key === 'instructions');
      if (!declaresOwnInstructions) {
        expect(instructions[0].description).toContain(
          'replace their own default guidance',
        );
      }
    }
    expect(
      catalog.find((entry) => entry.type === 'dingtalk')?.fields,
    ).toContainEqual(
      expect.objectContaining({
        key: 'clientSecret',
        kind: 'secret',
        required: true,
      }),
    );
    for (const type of ['dingtalk-webhook', 'feishu-webhook']) {
      const webhook = catalog.find((entry) => entry.type === type);
      expect(webhook).toMatchObject({
        manageable: true,
        outboundOnly: true,
        defaultDeliveryTarget: { type: 'chat', id: 'default' },
      });
      expect(webhook?.fields).toEqual([
        expect.objectContaining({
          key: 'webhookUrl',
          kind: 'secret',
          required: true,
          envResolvable: true,
        }),
        expect.objectContaining({
          key: 'signingSecret',
          kind: 'secret',
          envResolvable: true,
        }),
      ]);
    }
    expect(
      catalog.find((entry) => entry.type === 'wecom-webhook'),
    ).toMatchObject({
      manageable: true,
      outboundOnly: true,
      defaultDeliveryTarget: { type: 'chat', id: 'default' },
      fields: [
        {
          key: 'webhookUrl',
          label: 'Webhook URL',
          kind: 'secret',
          required: true,
          envResolvable: true,
        },
      ],
    });
    const genericWebhook = catalog.find(
      (entry) => entry.type === 'generic-webhook',
    );
    expect(genericWebhook).toMatchObject({
      manageable: true,
      outboundOnly: true,
      defaultDeliveryTarget: { type: 'chat', id: 'default' },
    });
    expect(genericWebhook?.fields).toEqual([
      expect.objectContaining({
        key: 'webhookUrl',
        kind: 'secret',
        required: true,
        envResolvable: true,
      }),
      expect.objectContaining({
        key: 'bearerToken',
        kind: 'secret',
        envResolvable: true,
      }),
      expect.objectContaining({
        key: 'allowPrivateNetwork',
        kind: 'boolean',
      }),
    ]);
    // 【補足】会話型の IM チャネルでは、共通のアクセス制御 4 択（既定: DM は pairing）と、
    // ユーザー単位のセッション（sessionScope 既定 user）が補われていることを確認する。
    // `as const` は配列をリテラル型のタプルとして扱わせる指定（要素型が string でなく 'dingtalk' 等になる）。
    for (const type of ['dingtalk', 'wecom', 'feishu'] as const) {
      const fields = catalog.find((entry) => entry.type === type)?.fields;
      expect(fields).not.toContainEqual(
        expect.objectContaining({
          key: 'messagePrefix',
          kind: 'string',
        }),
      );
      expect(
        fields
          ?.find((field) => field.key === 'privatePolicy')
          ?.options?.map((option) => option.value),
      ).toEqual(['disabled', 'pairing', 'allowlist', 'open']);
      expect(
        fields?.find((field) => field.key === 'privatePolicy'),
      ).toMatchObject({ default: 'pairing' });
      expect(fields).toContainEqual(
        expect.objectContaining({
          key: 'allowedUsers',
          kind: 'string-list',
        }),
      );
      expect(
        fields
          ?.find((field) => field.key === 'groupPolicy')
          ?.options?.map((option) => option.value),
      ).toEqual(['disabled', 'pairing', 'allowlist', 'open']);
      expect(
        fields?.find((field) => field.key === 'sessionScope'),
      ).toMatchObject({
        kind: 'enum',
        required: true,
        default: 'user',
        options: [
          { value: 'user' },
          { value: 'thread' },
          { value: 'chat_thread' },
          { value: 'single' },
        ],
      });
    }
    // 【補足】GitHub / GitLab は自前でアクセス制御とセッション範囲を宣言するため、
    // 共通フィールドと重複せずに 1 つずつだけ存在し、セッション範囲の既定が chat_thread（Issue/PR 単位）であることを確認する。
    for (const type of ['github', 'gitlab'] as const) {
      const fields = catalog.find((entry) => entry.type === type)?.fields;
      expect(fields).not.toContainEqual(
        expect.objectContaining({
          key: 'messagePrefix',
          kind: 'string',
        }),
      );
      expect(
        fields?.filter((field) => field.key === 'privatePolicy'),
      ).toHaveLength(1);
      expect(
        fields?.filter((field) => field.key === 'groupPolicy'),
      ).toHaveLength(1);
      expect(fields).toContainEqual(
        expect.objectContaining({
          key: 'groupPolicy',
          kind: 'enum',
          required: true,
        }),
      );
      expect(
        fields
          ?.find((field) => field.key === 'groupPolicy')
          ?.options?.map((option) => option.value),
      ).toContain('pairing');
      expect(fields).toContainEqual(
        expect.objectContaining({
          key: 'privatePolicy',
          kind: 'enum',
          required: true,
        }),
      );
      expect(fields).toContainEqual(
        expect.objectContaining({
          key: 'allowedUsers',
          kind: 'string-list',
        }),
      );
      expect(
        fields?.filter((field) => field.key === 'sessionScope'),
      ).toHaveLength(1);
      expect(
        fields?.find((field) => field.key === 'sessionScope'),
      ).toMatchObject({
        kind: 'enum',
        required: true,
        default: 'chat_thread',
      });
    }
    expect(
      catalog.find((entry) => entry.type === 'github')?.fields,
    ).toContainEqual(
      expect.objectContaining({
        key: 'sessionScope',
        default: 'chat_thread',
      }),
    );
    expect(
      catalog.find((entry) => entry.type === 'telegram')?.fields,
    ).not.toContainEqual(expect.objectContaining({ key: 'sessionScope' }));
    expect(
      catalog.find((entry) => entry.type === 'dingtalk')?.fields,
    ).toContainEqual(
      expect.objectContaining({
        key: 'interactiveCards',
        kind: 'object',
        properties: expect.arrayContaining([
          expect.objectContaining({ key: 'enabled', kind: 'boolean' }),
          expect.objectContaining({ key: 'statusCard', kind: 'object' }),
          expect.objectContaining({ key: 'questionCard', kind: 'object' }),
        ]),
      }),
    );
    expect(
      catalog.find((entry) => entry.type === 'gitlab')?.fields,
    ).toContainEqual(
      expect.objectContaining({
        key: 'token',
        kind: 'secret',
        required: true,
      }),
    );
    // 【補足】GitHub はローカルの gh CLI の認証（useLocalGh）でも動くため、token は必須ではない。
    const githubFields = catalog.find(
      (entry) => entry.type === 'github',
    )?.fields;
    expect(githubFields).toContainEqual(
      expect.objectContaining({
        key: 'token',
        kind: 'secret',
      }),
    );
    expect(
      githubFields?.find((field) => field.key === 'token'),
    ).not.toHaveProperty('required');
    expect(githubFields).toContainEqual(
      expect.objectContaining({
        key: 'useLocalGh',
        kind: 'boolean',
      }),
    );
    expect(JSON.stringify(catalog)).not.toContain('createChannel');
  });
});

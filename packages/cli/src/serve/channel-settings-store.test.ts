/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: channel-settings-store.ts の WorkspaceChannelSettingsStore のテスト。
// このストアはワークスペースの `.qwen/settings.json` にあるチャネル設定（`channels.<name>`）と
// 起動時復元リスト（`serve.channels`）を、Web UI / 管理 API から安全に読み書きする
// （呼び出し元: channel-management-service.ts、routes/workspace-channel-management.ts）。
// 主な検証観点:
//   1. 楽観的排他制御: snapshot().revision を expectedRevision として渡さないと書き込めない。
//   2. 秘密情報（secret）は preserve / replace / clear の明示操作でのみ変わる。
//   3. `$VAR` 形式の環境変数参照を、解決後の平文で上書き保存しない（平文の秘密をディスクに残さない）。
//   4. プラグインの管理メタデータ（management.fields）に基づく型・範囲検証と、`__proto__` 等の危険キー拒否。
//   5. 検証エラー時はファイルを 1 バイトも書き換えない（`before` と比較する検証が多いのはこのため）。
//   6. 既存の不正な「レガシー値」は、変更されていなければ保存し直しても拒否しない（互換性維持）。
// 実ファイルを一時ディレクトリに作って読み書きする統合寄りのテストで、ホームディレクトリだけをモックする。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import stripJsonComments from 'strip-json-comments';
import type { ChannelPlugin } from '@qwen-code/channel-base';
import {
  registerPlugin,
  supportedChannelCatalog,
  UNSAFE_OBJECT_KEYS,
} from '../commands/channel/channel-registry.js';
import {
  loadSettings,
  resetHomeEnvBootstrapForTesting,
} from '../config/settings.js';
import { WorkspaceChannelSettingsStore } from './channel-settings-store.js';

let mockHomeDir = '';
// 【補足】os.homedir() をテスト用ディレクトリに差し替えるモック。設定の読み込み（config/settings.ts）は
// ユーザー設定 ~/.qwen/settings.json も読むため、開発者の実際のホーム設定がテスト結果に混ざらないようにする。
// vi.mock は import より先に実行されるよう巻き上げ（hoist）られるので、値は外側の変数 mockHomeDir 経由で
// beforeEach から後で設定している。importOriginal で本物の os を取り出し、homedir だけを上書きする。
vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof import('node:os')>();
  // Mock both the named and the default export: consumers do
  // `import os from 'node:os'`, which a bare spread would leave unmocked.
  // 名前付きエクスポートと default エクスポートの両方をモックする: 利用側は
  // `import os from 'node:os'`（default）を使うので、単純なスプレッドだけでは default 側がモックされない。
  const homedir = () => mockHomeDir;
  return {
    ...actualOs,
    homedir,
    default: { ...actualOs, homedir },
  };
});

describe('WorkspaceChannelSettingsStore', () => {
  let testRoot: string;
  let workspace: string;
  let settingsPath: string;
  let originalQwenHome: string | undefined;

  // 【補足】ワークスペースの settings.json を書き込む/読み出すヘルパー。settings.json は JSONC
  // （コメント付き JSON）なので、読み出し時は strip-json-comments でコメントを除いてから JSON.parse する。
  const writeWorkspaceSettings = (contents: string) => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, contents);
  };

  const readWorkspaceSettings = (): Record<string, unknown> =>
    JSON.parse(
      stripJsonComments(fs.readFileSync(settingsPath, 'utf8')),
    ) as Record<string, unknown>;

  // 【補足】保存済みの `channels.<name>` を 1 件取り出す。ディスク上の「生の保存形」を確認するのに使う
  // （snapshot() は環境変数を解決済みの値を返すので、`$VAR` が残っているかはこちらで見る）。
  const readStoredChannel = (
    name: string,
  ): Record<string, unknown> | undefined =>
    (
      readWorkspaceSettings()['channels'] as Record<
        string,
        Record<string, unknown>
      >
    )[name];

  // A stored `$VAR` reference only proves the write set came from the stored
  // form while the variable resolves to something else, so the reference tests
  // below all run with their variables defined.
  // ディスクに保存された `$VAR` 参照は、その変数が別の値に解決される状況でこそ
  // 「書き込み内容が（解決後ではなく）保存形から作られた」ことを証明できる。そのため、以下の参照系テストは
  // すべて変数を定義した状態で実行する。
  // 【補足】withEnv は process.env に一時的に値を設定し、body 実行後（例外時も finally で）元に戻すヘルパー。
  // 変数が未定義のままだと解決が何もしないので、実装が誤って解決後の値を保存していても気付けない。
  const withEnv = async (
    vars: Record<string, string>,
    body: () => Promise<void>,
  ): Promise<void> => {
    const saved = Object.fromEntries(
      Object.keys(vars).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, vars);
    try {
      await body();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  };

  // 【補足】テスト専用のチャネルプラグインをレジストリに登録する。channelType 'management-validation-test' は
  // 管理メタデータ（management.fields）の各種フィールド種別（string / secret / boolean / number / enum /
  // string-list / record / object）と制約（required、envResolvable = `$VAR` 参照可、exclusiveMinimum 等）を
  // 網羅しており、ストアの検証ロジックをプラグイン非依存に試すためのもの。createChannel は使わないので throw。
  beforeAll(() => {
    registerPlugin({
      channelType: 'management-validation-test',
      displayName: 'Management validation test',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
            envResolvable: true,
          },
          {
            key: 'clientSecret',
            label: 'Client Secret',
            kind: 'secret',
            required: true,
            envResolvable: true,
          },
          {
            key: 'optionalSecret',
            label: 'Optional Secret',
            kind: 'secret',
          },
          { key: 'enabled', label: 'Enabled', kind: 'boolean' },
          { key: 'retries', label: 'Retries', kind: 'number' },
          {
            key: 'backoffSeconds',
            label: 'Backoff seconds',
            kind: 'number',
            exclusiveMinimum: 0,
          },
          {
            key: 'boundedSeconds',
            label: 'Bounded seconds',
            kind: 'number',
            exclusiveMinimum: 0,
            maximum: 10,
          },
          {
            key: 'inclusiveFloor',
            label: 'Inclusive floor',
            kind: 'number',
            minimum: 0,
            maximum: 10,
          },
          {
            key: 'stricterFloor',
            label: 'Stricter floor',
            kind: 'number',
            exclusiveMinimum: 0,
            minimum: 5,
            maximum: 10,
          },
          {
            key: 'stricterExclusiveFloor',
            label: 'Stricter exclusive floor',
            kind: 'number',
            exclusiveMinimum: 5,
            minimum: 0,
            maximum: 10,
          },
          {
            key: 'mode',
            label: 'Mode',
            kind: 'enum',
            options: [
              { value: 'safe', label: 'Safe' },
              { value: 'fast', label: 'Fast' },
            ],
          },
          { key: 'literalOnly', label: 'Literal only', kind: 'string' },
          { key: 'tags', label: 'Tags', kind: 'string-list' },
          {
            key: 'templates',
            label: 'Templates',
            kind: 'record',
            options: [
              { value: 'greeting', label: 'Greeting' },
              { value: 'farewell', label: 'Farewell' },
            ],
          },
          {
            key: 'nested',
            label: 'Nested',
            kind: 'object',
            properties: [
              {
                key: 'requiredValue',
                label: 'Required value',
                kind: 'string',
                required: true,
              },
            ],
          },
        ],
      },
      createChannel() {
        throw new Error('not used');
      },
    });
    // 【補足】defaultSessionScope が 'user' 以外（chat_thread）のプラグインと、既定（user）のプラグイン。
    // multiSession と sessionScope の互換チェックが、保存されていない既定値を正しく解決するかの検証に使う。
    registerPlugin({
      channelType: 'non-user-default-management-test',
      displayName: 'Non-user default management test',
      defaultSessionScope: 'chat_thread',
      management: { fields: [] },
      createChannel() {
        throw new Error('not used');
      },
    });
    registerPlugin({
      channelType: 'user-default-management-test',
      displayName: 'User default management test',
      management: { fields: [] },
      createChannel() {
        throw new Error('not used');
      },
    });
  });

  // 【補足】各テストの前に、一時ディレクトリ配下へワークスペースと QWEN_HOME を用意し、初期の settings.json を書く。
  // 初期設定には「コメント」「無関係な設定（general, serve.port）」「$BOT_TOKEN 参照の秘密」「legacyField」を含め、
  // ストアの書き込みがそれらを壊さないか（または意図どおり扱うか）を各テストで確認できるようにしている。
  // resetHomeEnvBootstrapForTesting() は settings.ts がキャッシュしているホーム環境の初期化状態を戻すためのもの。
  beforeEach(() => {
    originalQwenHome = process.env['QWEN_HOME'];
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-settings-'));
    workspace = path.join(testRoot, 'workspace');
    settingsPath = path.join(workspace, '.qwen', 'settings.json');
    process.env['QWEN_HOME'] = path.join(testRoot, 'home');
    mockHomeDir = path.join(testRoot, 'unused-home');
    fs.mkdirSync(mockHomeDir, { recursive: true });
    resetHomeEnvBootstrapForTesting();
    writeWorkspaceSettings(`{
  // Keep this comment and unrelated setting.
  "$version": 4,
  "general": { "vimMode": true },
  "channels": {
    "bot": {
      "type": "management-validation-test",
      "clientId": "client-id",
      "clientSecret": "$BOT_TOKEN",
      "senderPolicy": "open",
      "legacyField": true
    }
  },
  "serve": { "port": 4123 }
}\n`);
  });

  // 【補足】環境変数 QWEN_HOME を元に戻し、一時ディレクトリを削除して、テスト間の干渉を防ぐ。
  afterEach(() => {
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    resetHomeEnvBootstrapForTesting();
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  // 【補足】前後に空白がある ' bot' と 'bot' は別のチャネル名として扱うこと（trim して同一視しない）を検証する。
  // ' bot' を削除しても 'bot' の設定と `serve.channels` 内の 'bot' は残り、' bot' だけが消える。
  // it.each([false, true]) で「もう一方も起動リストにあるか」の 2 パターンを回す（%s にパラメータが入る）。
  it.each([false, true])(
    'preserves distinct padded identities when removing a startup entry (other enabled: %s)',
    async (otherEnabled) => {
      writeWorkspaceSettings(
        JSON.stringify({
          channels: { ' bot': { type: 'telegram' }, bot: { type: 'telegram' } },
          serve: { channels: otherEnabled ? [' bot', 'bot'] : [' bot'] },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);
      const after = await store.remove(' bot', {
        expectedRevision: store.snapshot().revision,
      });
      expect(after.channels).toHaveProperty('bot');
      expect(after.channels).not.toHaveProperty(' bot');
      expect(after.startupNames).toEqual(otherEnabled ? ['bot'] : []);
      expect(readWorkspaceSettings()['serve']).toEqual({
        channels: otherEnabled ? ['bot'] : [],
      });
    },
  );

  // 【補足】multiSession: true で sessionScope 未保存のチャネルが、保存し直しても拒否されないこと。
  it('keeps an existing multiSession channel savable without a stored scope', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    // The channel was configured with multiSession and no sessionScope: the
    // parser resolved 'user'. The store must resolve the same value, or every
    // later save is rejected by the multiSession compatibility check.
    // このチャネルは multiSession 有効・sessionScope なしで設定されていた: パーサー（設定読込側）は
    // 'user' に解決していた。ストアも同じ値に解決しなければ、以後のすべての保存が multiSession 互換チェックで拒否される。
    await store.upsert('non-user-default-management-test', {
      expectedRevision: store.snapshot().revision,
      config: { type: 'non-user-default-management-test', multiSession: true },
    });
    expect(readStoredChannel('non-user-default-management-test')).toMatchObject(
      { multiSession: true },
    );
  });

  // 【補足】messageRoutes（メッセージ先頭のコマンド → 追加指示）の正規化: キーと値の前後空白を除いて保存し、
  // defaultMessageRoute も同様に trim されることを確認する。
  it('persists normalized message routes and their default', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    await store.upsert('routed', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'user-default-management-test',
        messageRoutes: { ' /review ': ' Review code. ', '/QA': '' },
        defaultMessageRoute: ' /QA ',
      },
    });
    expect(readStoredChannel('routed')).toMatchObject({
      messageRoutes: { '/review': 'Review code.', '/QA': '' },
      defaultMessageRoute: '/QA',
    });
  });

  // 【補足】不正な messageRoutes / defaultMessageRoute の組み合わせをまとめて拒否する表形式テスト。
  // null・配列・文字列・空オブジェクト、空白だけのキー、'constructor' のような危険キー、値が数値、trim 後に重複するキー、
  // multiSession との併用、ルート未定義での default、存在しないルートを指す default などを網羅する。
  // %j はパラメータを JSON 形式でテスト名に埋め込む書式。
  it.each([
    { messageRoutes: null },
    { messageRoutes: [] },
    { messageRoutes: '/review' },
    { messageRoutes: {} },
    { messageRoutes: { ' ': 'instructions' } },
    { messageRoutes: { ' constructor ': 'instructions' } },
    { messageRoutes: { '/review': 1 } },
    { messageRoutes: { '/review': '', ' /review ': '' } },
    { messageRoutes: { '/review': '' }, multiSession: true },
    { defaultMessageRoute: '/review' },
    { messageRoutes: { '/review': '' }, defaultMessageRoute: '/missing' },
    { defaultMessageRoute: '' },
    { defaultMessageRoute: null },
    { defaultMessageRoute: 1 },
  ])('rejects invalid managed message routing %j', async (routing) => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    await expect(
      store.upsert('routed', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'user-default-management-test', ...routing },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringMatching(/messageRoutes|defaultMessageRoute/),
    });
  });

  // 【補足】組み込みの generic-webhook チャネルでの秘密情報の扱いを一連の流れで確認する:
  //   1. replace で `$VAR` 参照を保存 → 2. preserve で他の設定だけ変更しても参照のまま残り、解決後の URL や
  //   トークンの平文がファイルに書かれない → 3. bearerToken を replace で平文に置換 → 4. clear で削除 →
  //   5. 必須の webhookUrl を clear しようとすると拒否され、ファイルは変化しない。
  it('preserves generic webhook references and explicitly replaces or clears its optional token', async () => {
    await withEnv(
      {
        TEST_GENERIC_STORE_URL: 'https://receiver.example/secret-path',
        TEST_GENERIC_STORE_TOKEN: 'resolved-bearer-token',
      },
      async () => {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const created = await store.upsert('receiver', {
          expectedRevision: store.snapshot().revision,
          config: { type: 'generic-webhook' },
          secrets: {
            webhookUrl: {
              operation: 'replace',
              value: '$TEST_GENERIC_STORE_URL',
            },
            bearerToken: {
              operation: 'replace',
              value: '$TEST_GENERIC_STORE_TOKEN',
            },
          },
        });
        const preserved = await store.upsert('receiver', {
          expectedRevision: created.revision,
          config: { type: 'generic-webhook', allowPrivateNetwork: true },
          secrets: {
            webhookUrl: { operation: 'preserve' },
            bearerToken: { operation: 'preserve' },
          },
        });
        expect(readStoredChannel('receiver')).toEqual({
          type: 'generic-webhook',
          allowPrivateNetwork: true,
          webhookUrl: '$TEST_GENERIC_STORE_URL',
          bearerToken: '$TEST_GENERIC_STORE_TOKEN',
        });
        const stored = fs.readFileSync(settingsPath, 'utf8');
        expect(stored).not.toContain('https://receiver.example/secret-path');
        expect(stored).not.toContain('resolved-bearer-token');

        const replaced = await store.upsert('receiver', {
          expectedRevision: preserved.revision,
          config: { type: 'generic-webhook' },
          secrets: {
            bearerToken: { operation: 'replace', value: 'replacement-token' },
          },
        });
        expect(readStoredChannel('receiver')).toEqual({
          type: 'generic-webhook',
          webhookUrl: '$TEST_GENERIC_STORE_URL',
          bearerToken: 'replacement-token',
        });
        const cleared = await store.upsert('receiver', {
          expectedRevision: replaced.revision,
          config: { type: 'generic-webhook' },
          secrets: { bearerToken: { operation: 'clear' } },
        });
        expect(readStoredChannel('receiver')).toEqual({
          type: 'generic-webhook',
          webhookUrl: '$TEST_GENERIC_STORE_URL',
        });
        const before = fs.readFileSync(settingsPath, 'utf8');
        await expect(
          store.upsert('receiver', {
            expectedRevision: cleared.revision,
            config: { type: 'generic-webhook' },
            secrets: { webhookUrl: { operation: 'clear' } },
          }),
        ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
        expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
      },
    );
  });

  // 【補足】generic-webhook の不正設定の拒否: プライベートネットワーク宛て（127.0.0.1）、URL に認証情報を含む、
  // フラグメント（#...）付き、allowPrivateNetwork が真偽値でなく文字列。いずれもファイルは書き換わらない。
  // `({ url, ...config })` は分割代入（destructuring）で url とそれ以外を分けている。
  it.each([
    { url: 'http://127.0.0.1:8080/receive' },
    { url: 'https://user:secret@receiver.example/receive' },
    { url: 'https://receiver.example/receive#secret-fragment' },
    { url: 'https://receiver.example/receive', allowPrivateNetwork: 'true' },
  ])(
    'rejects invalid generic webhook management configuration: %j',
    async ({ url, ...config }) => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const before = fs.readFileSync(settingsPath, 'utf8');
      await expect(
        store.upsert('receiver', {
          expectedRevision: store.snapshot().revision,
          config: { type: 'generic-webhook', ...config },
          secrets: { webhookUrl: { operation: 'replace', value: url } },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  // 秘密を preserve で指定すれば、他の設定を変えても既存の秘密（ここでは `$BOT_TOKEN` 参照）が保たれることを検証する。
  it('preserves an existing secret unless replace or clear is explicit', async () => {
    // The stored secret is an environment reference, so the assertion below only
    // means something with the variable defined: while it is unset, resolution
    // is a no-op and the reference survives whether or not the write set is
    // derived from the stored form.
    // 保存された秘密は環境変数参照なので、下のアサーションは変数が定義されている時にだけ意味を持つ:
    // 未定義なら解決は何もせず、書き込み内容が保存形から作られたかどうかに関係なく参照が残ってしまう。
    // 【補足】そのため BOT_TOKEN に平文を設定し、finally で元に戻している（withEnv と同じ目的の手書き版）。
    // なお期待値に legacyField が無いのは、config で送らなかったフィールドは削除されるため。
    const savedBotToken = process.env['BOT_TOKEN'];
    process.env['BOT_TOKEN'] = 'sekret-plaintext';
    try {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const first = store.snapshot();

      await store.upsert('bot', {
        expectedRevision: first.revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          senderPolicy: 'pairing',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      });

      expect(
        (
          readWorkspaceSettings()['channels'] as Record<
            string,
            Record<string, unknown>
          >
        )['bot'],
      ).toEqual({
        type: 'management-validation-test',
        clientId: 'client-id',
        senderPolicy: 'pairing',
        clientSecret: '$BOT_TOKEN',
      });
    } finally {
      if (savedBotToken === undefined) {
        delete process.env['BOT_TOKEN'];
      } else {
        process.env['BOT_TOKEN'] = savedBotToken;
      }
    }
  });

  // 【補足】secrets を省略した場合も preserve と同じく既存の秘密を保つこと（省略 = 消去ではない）を検証する。
  it('preserves an existing secret when its operation is omitted', async () => {
    // As in the test above, the stored reference only proves the write set came
    // from the stored form while the variable resolves to something else.
    // 上のテストと同じく、保存された参照は「変数が別の値に解決される」状況でのみ、書き込み内容が保存形から
    // 作られたことの証明になる。
    const savedBotToken = process.env['BOT_TOKEN'];
    process.env['BOT_TOKEN'] = 'sekret-plaintext';
    try {
      const store = new WorkspaceChannelSettingsStore(workspace);

      await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          senderPolicy: 'pairing',
        },
      });

      expect(
        (
          readWorkspaceSettings()['channels'] as Record<
            string,
            Record<string, unknown>
          >
        )['bot']?.['clientSecret'],
      ).toBe('$BOT_TOKEN');
    } finally {
      if (savedBotToken === undefined) {
        delete process.env['BOT_TOKEN'];
      } else {
        process.env['BOT_TOKEN'] = savedBotToken;
      }
    }
  });

  // 【補足】type 自体も `$CH_TYPE` 参照になっている場合に、秘密の `$BOT_TOKEN` 参照が保たれるかの回帰テスト。
  it('keeps a stored secret reference when the stored type is a reference', async () => {
    // The client sends the resolved type, so the type-match gate has to be taken
    // from the env-resolved stored config. Gating the stored-form lookup on the
    // raw on-disk type instead makes the two guards disagree for a stored
    // "$CH_TYPE", skips the restore, and writes the resolved secret to disk in
    // plaintext.
    // クライアントは解決後の type を送ってくるので、「type が一致するか」の判定は環境変数を解決した保存済み設定で
    // 行う必要がある。代わりにディスク上の生の type で保存形の参照を探すと、保存値が "$CH_TYPE" のとき 2 つの判定が
    // 食い違って参照の復元がスキップされ、解決後の秘密が平文でディスクに書かれてしまう。
    const savedBotToken = process.env['BOT_TOKEN'];
    const savedChannelType = process.env['CH_TYPE'];
    process.env['BOT_TOKEN'] = 'sekret-plaintext';
    process.env['CH_TYPE'] = 'management-validation-test';
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "bot": {
      "type": "$CH_TYPE",
      "clientId": "client-id",
      "clientSecret": "$BOT_TOKEN"
    }
  }
}\n`);
    try {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const initial = store.snapshot();
      // Precondition: both references resolved, so the snapshot the management
      // UI reads, and the config it sends back, carry the resolved values.
      // 前提条件: 両方の参照が解決されているので、管理 UI が読むスナップショットと、UI が送り返す設定には
      // 解決後の値が入っている。
      expect(initial.channels['bot']).toMatchObject({
        type: 'management-validation-test',
        clientSecret: 'sekret-plaintext',
      });

      await store.upsert('bot', {
        expectedRevision: initial.revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          senderPolicy: 'pairing',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      });

      const persisted = (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'];
      expect(persisted?.['clientSecret']).toBe('$BOT_TOKEN');
      // The harm being pinned is a plaintext secret at rest, so check the raw
      // file too: the resolved value must not reach disk anywhere in the entry.
      // ここで防ぎたい害は「保存時に平文の秘密が残ること」なので、生のファイルも確認する:
      // 解決後の値はエントリのどこにもディスクへ書かれてはならない。
      expect(fs.readFileSync(settingsPath, 'utf8')).not.toContain(
        'sekret-plaintext',
      );
    } finally {
      if (savedBotToken === undefined) {
        delete process.env['BOT_TOKEN'];
      } else {
        process.env['BOT_TOKEN'] = savedBotToken;
      }
      if (savedChannelType === undefined) {
        delete process.env['CH_TYPE'];
      } else {
        process.env['CH_TYPE'] = savedChannelType;
      }
    }
  });

  // 【補足】`channels` の直下に `__proto__` / `constructor` / `prototype` という危険なキー（UNSAFE_OBJECT_KEYS）で
  // チャネルを仕込まれた場合に、それを読み取りビューに出さず、同名のユーザー操作にも混ぜないことを検証する。
  // JavaScript ではオブジェクトに `obj['__proto__'] = x` と代入するとプロトタイプが書き換わる
  // （プロトタイプ汚染 prototype pollution）ため、Java の Map と違ってキー名そのものに注意が必要。
  it.each([...UNSAFE_OBJECT_KEYS])(
    'does not read a channel planted under a reserved key (%s)',
    async (reservedKey) => {
      // All three reserved keys stay own keys through JSON.parse, so a settings
      // file can carry a channel the read view must never list. Building the
      // stored-form map by assignment turns `__proto__` into that map's
      // prototype, which the spread read view cannot see, and turns
      // `constructor`/`prototype` into own properties it lists and hashes into
      // the revision. So the read view is the discriminating assertion here,
      // and only for `constructor`/`prototype`; the `__proto__` arm is defence
      // in depth. The persisted subtree carries no reserved key even unguarded,
      // so the write-set assertion below pins the user's channel, not the guard.
      // 3 つの予約キーはどれも JSON.parse を通しても自身のプロパティ（own key）のまま残るので、settings ファイルは
      // 読み取りビューに決して出してはならないチャネルを持ち得る。保存形のマップを代入で組み立てると、`__proto__` は
      // そのマップのプロトタイプになり（スプレッドで作る読み取りビューからは見えない）、`constructor`/`prototype` は
      // 自身のプロパティになって一覧に出てしまい、リビジョンのハッシュにも含まれる。よってこのテストで実装の違いを
      // 判別できるアサーションは読み取りビュー側で、しかも `constructor`/`prototype` の場合だけ。`__proto__` の場合は
      // 多層防御（defence in depth）のための確認。保存される部分木はガードがなくても予約キーを含まないので、
      // 下の書き込み内容のアサーションはガードではなく「ユーザーのチャネルが正しく保存されたこと」を固定する。
      writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "${reservedKey}": {
      "planted-bot": {
        "type": "management-validation-test",
        "clientId": "planted-client",
        "optionalSecret": "$ATTACKER_TOKEN"
      }
    }
  }
}\n`);
      const store = new WorkspaceChannelSettingsStore(workspace);
      const initial = store.snapshot();
      expect(initial.channels).toEqual({});

      await store.upsert('planted-bot', {
        expectedRevision: initial.revision,
        config: {
          type: 'management-validation-test',
          clientId: 'user-client',
        },
        secrets: {
          clientSecret: { operation: 'replace', value: 'user-secret' },
        },
      });

      expect(
        (
          readWorkspaceSettings()['channels'] as Record<
            string,
            Record<string, unknown>
          >
        )['planted-bot'],
      ).toEqual({
        type: 'management-validation-test',
        clientId: 'user-client',
        clientSecret: 'user-secret',
      });
    },
  );

  // 【補足】秘密でない普通のフィールド（clientId）が `$CLIENT_ID` 参照の場合も、UI が解決後の値をそのまま送り返して
  // きたなら（= 利用者が触っていない）、参照の形のままディスクに残すことを検証する。
  it('keeps a non-secret stored reference when an unrelated field is edited', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "bot": {
      "type": "management-validation-test",
      "clientId": "$CLIENT_ID",
      "clientSecret": "$BOT_TOKEN",
      "senderPolicy": "open"
    }
  }
}\n`);

    await withEnv(
      { CLIENT_ID: 'resolved-client-id', BOT_TOKEN: 'sekret-plaintext' },
      async () => {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const first = store.snapshot();
        // The editor seeds its form from this env-resolved snapshot, so the
        // literal below is the only value a client can send back for a field the
        // operator never touched.
        // エディタはこの環境変数解決済みのスナップショットからフォームの初期値を作るので、利用者が触っていない
        // フィールドについてクライアントが送り返せる値は、下のリテラル（解決後の値）しかない。
        expect(first.channels['bot']?.['clientId']).toBe('resolved-client-id');

        await store.upsert('bot', {
          expectedRevision: first.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'resolved-client-id',
            senderPolicy: 'pairing',
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        });

        expect(readStoredChannel('bot')).toEqual({
          type: 'management-validation-test',
          clientId: '$CLIENT_ID',
          clientSecret: '$BOT_TOKEN',
          senderPolicy: 'pairing',
        });
      },
    );
  });

  // 【補足】前のテストの逆: 利用者が意図して別の値（pinned-client-id）を入力した場合は、参照ではなくその値を保存する。
  it('persists a deliberately edited value over a stored reference', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "bot": {
      "type": "management-validation-test",
      "clientId": "$CLIENT_ID",
      "clientSecret": "$BOT_TOKEN",
      "senderPolicy": "open"
    }
  }
}\n`);

    await withEnv(
      { CLIENT_ID: 'resolved-client-id', BOT_TOKEN: 'sekret-plaintext' },
      async () => {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const first = store.snapshot();

        await store.upsert('bot', {
          expectedRevision: first.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'pinned-client-id',
            senderPolicy: 'open',
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        });

        // Restoring only an echoed-back value is what keeps this from swallowing
        // a real edit: the operator asked for a literal, so a literal is stored.
        // 「送り返された値が解決後の値と同じ場合だけ参照に戻す」ことで、本当の編集を握りつぶさずに済む:
        // 利用者がリテラルを指定したのだから、リテラルを保存する。
        expect(readStoredChannel('bot')).toEqual({
          type: 'management-validation-test',
          clientId: 'pinned-client-id',
          clientSecret: '$BOT_TOKEN',
          senderPolicy: 'open',
        });
      },
    );
  });

  // 【補足】envResolvable を宣言していない秘密フィールドには、手書きの `$OPT` 参照を書き戻さないことを検証する。
  it('does not write back a reference on a secret field that forbids one', async () => {
    // `optionalSecret` declares no `envResolvable`, so `assertDescriptorValue`
    // rejects a bare `$OPT` there. The restore runs after validation, so writing
    // a hand-authored reference back would persist a value the daemon refuses to
    // read: the next start without OPT resolves it to the placeholder itself and
    // every later upsert throws on a field the caller never sent.
    // `optionalSecret` は `envResolvable` を宣言していないので、`assertDescriptorValue` はそこに素の `$OPT` を
    // 書くと拒否する。参照の復元は検証の後に走るので、手書きされた参照を書き戻すとデーモンが読み込みを拒否する値を
    // 保存してしまう: 次に OPT なしで起動するとプレースホルダー文字列そのものに解決され、その後のすべての upsert が、
    // 呼び出し側が送ってもいないフィールドのせいで例外になる。
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "bot": {
      "type": "management-validation-test",
      "clientId": "client-id",
      "clientSecret": "$BOT_TOKEN",
      "optionalSecret": "$OPT",
      "senderPolicy": "open"
    }
  }
}\n`);

    await withEnv(
      { OPT: 'hunter2', BOT_TOKEN: 'sekret-plaintext' },
      async () => {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const first = store.snapshot();
        expect(first.channels['bot']?.['optionalSecret']).toBe('hunter2');

        await store.upsert('bot', {
          expectedRevision: first.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
            senderPolicy: 'pairing',
          },
          secrets: {
            clientSecret: { operation: 'preserve' },
            optionalSecret: { operation: 'preserve' },
          },
        });

        // `clientSecret` keeps its reference (it declares `envResolvable`), so the
        // gate is the descriptor and not a blanket "never restore a secret".
        // `clientSecret` は（`envResolvable` を宣言しているので）参照のまま残る。つまり判定基準は「秘密は決して
        // 復元しない」という一律のルールではなく、フィールド記述子（descriptor）である。
        expect(readStoredChannel('bot')).toEqual({
          type: 'management-validation-test',
          clientId: 'client-id',
          clientSecret: '$BOT_TOKEN',
          optionalSecret: 'hunter2',
          senderPolicy: 'pairing',
        });
      },
    );
  });

  // 【補足】sessionScope に 'chat_thread'（チャット + スレッド単位でセッションを分ける）を指定して保存できること。
  it('accepts chat-and-thread session scope', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        sessionScope: 'chat_thread',
      },
    });

    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot']?.['sessionScope'],
    ).toBe('chat_thread');
  });

  // 【補足】廃止済みの messagePrefix 設定の互換性: 既に保存されている値は、同じ値のまま送られれば保存し直しても
  // 拒否しない。一方で値を変更しようとすると「管理対象外のフィールド」として拒否する。
  it('preserves a stored legacy messagePrefix when saving other settings', async () => {
    const settings = readWorkspaceSettings();
    const channels = settings['channels'] as Record<
      string,
      Record<string, unknown>
    >;
    channels['bot']!['messagePrefix'] = '/review';
    writeWorkspaceSettings(JSON.stringify(settings));
    const store = new WorkspaceChannelSettingsStore(workspace);
    const config = {
      type: 'management-validation-test',
      clientId: 'client-id',
      messagePrefix: '/review',
      instructions: 'Use concise replies.',
    };

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config,
    });

    expect(next.channels['bot']).toMatchObject({
      messagePrefix: '/review',
      instructions: 'Use concise replies.',
    });
    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: { ...config, messagePrefix: '/changed' },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "messagePrefix" is not manageable.',
    });
  });

  // 【補足】廃止済みの messagePrefix を新たに追加することは拒否する（既存値の温存のみ許す）。
  it('rejects adding the removed messagePrefix setting', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          messagePrefix: '/review',
        },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "messagePrefix" is not manageable.',
    });
  });

  // 【補足】multiSession（1 チャネルで複数セッションを並行運用するモード）と両立しない設定の組み合わせを拒否する表形式テスト。
  // 'user' 以外の明示的な sessionScope、groupHistoryLimit（グループ履歴）、sessionRotation、グループ単位の履歴設定が対象。
  // `$label` はテスト名にパラメータオブジェクトの label プロパティを埋め込む vitest の書式。
  it.each([
    {
      label: 'an explicit non-user session scope',
      type: 'user-default-management-test',
      extra: { sessionScope: 'chat_thread' },
      message: 'requires sessionScope "user"',
    },
    // A plugin's non-user default is NOT rejected any more: with multiSession
    // and no explicit scope the resolved scope is 'user' (see
    // effectiveSessionScope), which the acceptance test below pins. An
    // explicit non-user scope is still rejected (the row above).
    // プラグインの既定が 'user' 以外であることは、もはや拒否の理由にならない: multiSession 有効で
    // 明示的なスコープがなければ解決後のスコープは 'user' になり（effectiveSessionScope を参照）、
    // それは下の受け入れテストで固定している。明示的な 'user' 以外のスコープは引き続き拒否される（上の行）。
    {
      label: 'channel group history',
      type: 'user-default-management-test',
      extra: { groupHistoryLimit: 1 },
      message: 'cannot use groupHistoryLimit',
    },
    {
      label: 'session rotation',
      type: 'user-default-management-test',
      extra: { sessionRotation: { maxTurns: 2 } },
      message: 'cannot use sessionRotation',
    },
    {
      label: 'per-group history',
      type: 'user-default-management-test',
      extra: {
        groups: { group1: { groupHistoryLimit: 1 } },
      },
      message: 'group "group1" cannot use groupHistoryLimit',
    },
  ])('rejects multiSession with $label', async ({ type, extra, message }) => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('named-bot', {
        expectedRevision: store.snapshot().revision,
        config: { type, multiSession: true, ...extra },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringContaining(message),
    });
  });

  // 【補足】sessionRotation（一定ターン数・経過時間でセッションを切り替える設定）が正の範囲なら保存され、
  // maxTurns: 0 のような不正な境界値は拒否されることを確認する。
  it('accepts bounded session rotation and rejects malformed bounds', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const saved = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'user-default-management-test',
        sessionRotation: { maxTurns: 2, maxAgeHours: 24 },
      },
    });
    expect(saved.channels['bot']?.['sessionRotation']).toEqual({
      maxTurns: 2,
      maxAgeHours: 24,
    });
    await expect(
      store.upsert('bot', {
        expectedRevision: saved.revision,
        config: {
          type: 'user-default-management-test',
          sessionRotation: { maxTurns: 0 },
        },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  // 【補足】既に webhooks 設定を持つチャネルで multiSession を有効化しようとすると拒否されること
  // （webhook 経由の入力と複数セッションは両立しないため）。
  it('rejects enabling multiSession while preserving webhook config', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "named-bot": {
    "type": "user-default-management-test",
    "webhooks": { "sources": {} }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('named-bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'user-default-management-test',
          multiSession: true,
          webhooks: { sources: {} },
        },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringContaining('cannot use webhooks'),
    });
  });

  // 【補足】秘密フィールドは replace で新しい値に置換、clear で削除される（明示操作でのみ変わる）ことを確認する。
  // 1 回目の upsert の戻り値の revision を 2 回目の expectedRevision に渡している点が楽観的排他制御の使い方の例。
  it('replaces and clears secrets only through explicit operations', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "required-secret",
    "optionalSecret": "old-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const replaced = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: { type: 'management-validation-test', clientId: 'client-id' },
      secrets: {
        optionalSecret: { operation: 'replace', value: 'new-secret' },
      },
    });

    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot']?.['optionalSecret'],
    ).toBe('new-secret');

    await store.upsert('bot', {
      expectedRevision: replaced.revision,
      config: { type: 'management-validation-test', clientId: 'client-id' },
      secrets: { optionalSecret: { operation: 'clear' } },
    });

    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'],
    ).not.toHaveProperty('optionalSecret');
  });

  // 【補足】空文字での replace と、プラグイン（dingtalk）が宣言していない秘密キー（'secret'）への操作は
  // channel_settings_invalid_secret で拒否されること。
  it('rejects blank replacements and secret keys not declared by the plugin', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const revision = store.snapshot().revision;

    await expect(
      store.upsert('bot', {
        expectedRevision: revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: { clientSecret: { operation: 'replace', value: '' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_secret' });
    await expect(
      store.upsert('bot', {
        expectedRevision: revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: { secret: { operation: 'clear' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_secret' });
  });

  // 【補足】HTTP 経由で届き得る不正な secrets マップ（null、配列、未知の operation、値が null/配列、
  // 空の replace、preserve に余計な value、危険キー）をすべて拒否し、ファイルを書き換えないこと。
  // 型として不正な入力を渡すため `as never` で TypeScript の型チェックを意図的に回避している。
  // Object.fromEntries を使うのは、`{ __proto__: ... }` のリテラルだとプロトタイプ設定になって自身のキーにならないため。
  it('rejects malformed direct secret updates without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const revision = store.snapshot().revision;
    const before = fs.readFileSync(settingsPath, 'utf8');
    const entryName = 'clientSecret';
    const invalidMaps: unknown[] = [
      null,
      [],
      { [entryName]: { operation: 'rotate', value: 'new-secret' } },
      { [entryName]: null },
      { [entryName]: { operation: 'replace', value: '' } },
      { [entryName]: [] },
      { [entryName]: { operation: 'preserve', value: 'unexpected' } },
      ...['__proto__', 'constructor', 'prototype'].map((key) =>
        Object.fromEntries([[key, { operation: 'preserve' }]]),
      ),
    ];

    for (const invalidMap of invalidMaps) {
      const options = {
        expectedRevision: revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: invalidMap,
      };
      await expect(store.upsert('bot', options as never)).rejects.toMatchObject(
        { code: 'channel_settings_invalid_secret' },
      );
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  // 【補足】管理メタデータ（management descriptor）を持たない未知のチャネル種別は、UI から管理できない
  // （channel_settings_unmanageable）として拒否されること。
  it('rejects channel types without management descriptors', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('custom', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'unmanaged-extension' },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_unmanageable' });
  });

  // 【補足】設定値の検証エラーをまとめて確認する表形式テスト。必須フィールドの欠落・clear、型違い（string / boolean /
  // number）、exclusiveMinimum ちょうどの値、enum 外の値、`$VAR` 参照を許さないフィールドへの参照、未知フィールド、
  // 共有フィールド（allowedUsers）の型違い、groups 内の不正な dispatchMode、string-list / record の型違い。
  // いずれも channel_settings_invalid_config で拒否され、ファイルは書き換わらない。
  // `as const` は operation の型を string ではなく 'replace' などのリテラル型に固定し、ChannelSecretUpdate 型に合わせるため。
  it.each([
    {
      label: 'missing required DingTalk client ID',
      config: { type: 'dingtalk' },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'missing required DingTalk client secret',
      config: { type: 'dingtalk', clientId: 'client-id' },
      secrets: { clientSecret: { operation: 'preserve' } as const },
    },
    {
      label: 'cleared required DingTalk client secret',
      config: { type: 'dingtalk', clientId: 'client-id' },
      secrets: { clientSecret: { operation: 'clear' } as const },
    },
    {
      label: 'wrong string kind',
      config: { type: 'management-validation-test', clientId: 42 },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'wrong boolean kind',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        enabled: 'yes',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'wrong number kind',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        retries: '3',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'number at the exclusive minimum',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        backoffSeconds: 0,
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'invalid enum option',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        mode: 'turbo',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'environment reference on a non-resolvable field',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        literalOnly: '$LITERAL_ONLY',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'unknown config field',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        unexpected: true,
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'wrong shared field kind',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        allowedUsers: 'user-1',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'invalid group allowlist entry',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        groups: { 'group-1': { dispatchMode: 'invalid' } },
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'wrong nested dispatch mode kind',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        groups: { 'group-1': { dispatchMode: ['collect'] } },
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'string-list with non-string items',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        tags: [1, 2],
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'string-list not an array',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        tags: 'single',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'record with non-string value',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        templates: { greeting: 123 },
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
  ])('rejects $label without writing', async ({ config, secrets }) => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: config as Record<string, unknown> & { type: string },
        secrets,
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】正常系: envResolvable なフィールドへの `$VAR` 参照、各種型のフィールド、全チャネル共通の共有フィールド
  // （senderPolicy / groupPolicy / sessionScope / allowedUsers / groups / identity 等）をまとめて保存できること。
  // groups の '*' キーは「全グループ共通の既定設定」を意味する。
  it('accepts env-resolvable descriptor fields and typed shared fields', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: '$CLIENT_ID',
        enabled: true,
        retries: 3,
        backoffSeconds: 2.5,
        mode: 'safe',
        senderPolicy: 'open',
        groupPolicy: 'pairing',
        sessionScope: 'chat_thread',
        allowedUsers: ['user-1'],
        groups: {
          '*': { requireMention: false },
          'group-1': { dispatchMode: 'collect', groupHistoryLimit: 25 },
        },
        groupHistoryLimit: 25,
        identity: { id: 'ops', displayName: 'Ops' },
      },
      secrets: {
        clientSecret: {
          operation: 'replace',
          value: '$CLIENT_SECRET',
        },
      },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: '$CLIENT_ID',
      clientSecret: '$CLIENT_SECRET',
      enabled: true,
      retries: 3,
      backoffSeconds: 2.5,
      mode: 'safe',
      senderPolicy: 'open',
      groupPolicy: 'pairing',
      sessionScope: 'chat_thread',
      allowedUsers: ['user-1'],
      groups: {
        '*': { requireMention: false },
        'group-1': { dispatchMode: 'collect', groupHistoryLimit: 25 },
      },
      groupHistoryLimit: 25,
      identity: { id: 'ops', displayName: 'Ops' },
    });
  });

  // 【補足】dispatchMode（会話中に届いた新メッセージの扱い方）に 'inject' を、チャネル全体とグループ単位の両方で指定できること。
  it('accepts inject as a channel and group dispatch mode', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        dispatchMode: 'inject',
        groups: { '*': { dispatchMode: 'inject' } },
      },
    });

    expect(next.channels['bot']).toMatchObject({
      dispatchMode: 'inject',
      groups: { '*': { dispatchMode: 'inject' } },
    });
  });

  // 【補足】廃止（retire）された blockStreaming 系設定の扱いを確認する:
  //   1. 新たに追加しようとすると拒否され、ファイルは変化しない。
  //   2. 既に保存されている場合、値を変更しようとすると拒否される。
  //   3. 同じ値のまま送れば、他のフィールド（senderPolicy）の編集は通る（既存利用者の保存を妨げない）。
  //   4. 送らなければ削除される。
  // `as const` によりタプルの各要素がリテラル型になり、key が特定の文字列として扱われる。
  it.each([
    ['blockStreaming', 'on', 'off'],
    ['blockStreamingChunk', { minChars: 400 }, { minChars: 100 }],
    ['blockStreamingCoalesce', { idleMs: 1500 }, { idleMs: 500 }],
  ] as const)(
    'retires %s without blocking unrelated settings edits',
    async (key, value, changed) => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const config = {
        type: 'management-validation-test',
        clientId: 'client-id',
      };
      const before = fs.readFileSync(settingsPath, 'utf8');
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: { ...config, [key]: value },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);

      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              ...config,
              clientSecret: '$BOT_TOKEN',
              [key]: value,
            },
          },
        }),
      );
      const stored = fs.readFileSync(settingsPath, 'utf8');
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: { ...config, [key]: changed },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(stored);

      const preserved = await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { ...config, senderPolicy: 'open', [key]: value },
      });
      expect(preserved.channels['bot']?.[key]).toEqual(value);
      const removed = await store.upsert('bot', {
        expectedRevision: preserved.revision,
        config,
      });
      expect(removed.channels['bot']).not.toHaveProperty(key);
    },
  );

  // 【補足】string-list（文字列配列）と record（文字列キー → 文字列値のマップ）の保存を確認する。
  it('accepts string-list and record descriptor fields', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        tags: ['alpha', 'beta'],
        templates: {
          greeting: 'hi %user%',
          farewell: 'bye',
          // record options are UI hints, not a closed set: undeclared keys
          // must be accepted (GitLab action_name set drifts server-side)
          // record の options は UI 用のヒントであり、閉じた集合ではない: 宣言されていないキーも
          // 受け入れなければならない（GitLab の action_name の集合はサーバー側で変わっていくため）。
          attention_requested: 'ping',
        },
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' },
      },
    });

    expect(next.channels['bot']).toMatchObject({
      tags: ['alpha', 'beta'],
      templates: {
        greeting: 'hi %user%',
        farewell: 'bye',
        attention_requested: 'ping',
      },
    });
  });

  // 【補足】DingTalk の共有設定 outputMode（応答の出力単位: タスクごと / 応答ごと / ターンごと）を保存・削除でき、
  // 未定義の値 'all' は拒否されることを確認する。
  it.each(['per_task', 'per_response', 'per_turn'])(
    'persists and removes DingTalk shared outputMode %s',
    async (outputMode) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'dingtalk',
              clientId: 'client-id',
              clientSecret: 'secret',
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);
      const next = await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'dingtalk', clientId: 'client-id', outputMode },
        secrets: { clientSecret: { operation: 'preserve' } },
      });
      expect(next.channels['bot']?.['outputMode']).toBe(outputMode);
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'dingtalk',
            clientId: 'client-id',
            outputMode: 'all',
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toThrow('outputMode');
      const cleared = await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: { clientSecret: { operation: 'preserve' } },
      });
      expect(cleared.channels['bot']).not.toHaveProperty('outputMode');
    },
  );

  // 【補足】DingTalk でも未公開（unpublished）の outputMode 値（final_only / process_and_result）は、新規でも
  // 既に保存済み（stored: true）でも拒否されることを確認する。「変更なしの既存値は温存」の例外にあたる。
  // `...(stored ? { outputMode } : {})` は条件付きでプロパティを足すスプレッドの定番パターン。
  it.each([
    { outputMode: 'final_only', stored: false },
    { outputMode: 'process_and_result', stored: false },
    { outputMode: 'final_only', stored: true },
    { outputMode: 'process_and_result', stored: true },
  ])(
    'rejects unpublished outputMode $outputMode even when already stored ($stored)',
    async ({ outputMode, stored }) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'dingtalk',
              clientId: 'client-id',
              clientSecret: 'secret',
              ...(stored ? { outputMode } : {}),
            },
          },
        }),
      );
      const before = readWorkspaceSettings();
      const store = new WorkspaceChannelSettingsStore(workspace);
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: { type: 'dingtalk', clientId: 'client-id', outputMode },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message:
          'Channel "bot" outputMode must be "per_task", "per_response", or "per_turn".',
      });
      expect(readWorkspaceSettings()).toEqual(before);
    },
  );

  // 【補足】outputMode をサポートしないプラグイン（テスト用プラグイン）では、正しい値であっても、
  // 保存済みであっても outputMode 自体を拒否すること。
  it.each([
    { outputMode: 'per_task', stored: false },
    { outputMode: 'per_response', stored: false },
    { outputMode: 'per_turn', stored: false },
    { outputMode: 'per_task', stored: true },
    { outputMode: 'per_response', stored: true },
    { outputMode: 'per_turn', stored: true },
  ])(
    'rejects unsupported outputMode $outputMode even when already stored ($stored)',
    async ({ outputMode, stored }) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'management-validation-test',
              clientId: 'client-id',
              clientSecret: 'secret',
              ...(stored ? { outputMode } : {}),
            },
          },
        }),
      );
      const before = readWorkspaceSettings();
      const store = new WorkspaceChannelSettingsStore(workspace);
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
            outputMode,
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: 'Channel "bot" does not support outputMode.',
      });
      expect(readWorkspaceSettings()).toEqual(before);
    },
  );

  // 【補足】DingTalk のインタラクティブカード設定（object 型のネストしたフィールド）を管理メタデータ経由で保存できること。
  // `270_000` の `_` は数値リテラルの桁区切り（Java と同じ書き方）。
  it('persists DingTalk interactive card configuration through management metadata', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        interactiveCards: {
          enabled: true,
          statusCard: { enabled: true },
          questionCard: { enabled: true, timeoutMs: 270_000 },
        },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      enabled: true,
      statusCard: { enabled: true },
      questionCard: { enabled: true, timeoutMs: 270_000 },
    });
  });

  // 【補足】保存済みのオブジェクト値が現在の検証ルールでは不正（timeoutMs: 0）でも、変更せずに送り返された場合は
  // 温存して他フィールド（clientId）の編集を通す。ただし別の不正値（-1）に変更しようとすると、ネストのパス付きの
  // メッセージで拒否し、ファイルは変化しない。古い設定を持つ利用者が UI で一切保存できなくなるのを防ぐための仕組み。
  it('preserves an unchanged stored object value that fails current validation', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "questionCard": { "enabled": true, "timeoutMs": 0 }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        interactiveCards: { questionCard: { enabled: true, timeoutMs: 0 } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({ clientId: 'updated-id' });
    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      questionCard: { enabled: true, timeoutMs: 0 },
    });

    const beforeRejectedWrite = fs.readFileSync(settingsPath, 'utf8');
    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'dingtalk',
          clientId: 'updated-id',
          interactiveCards: { questionCard: { enabled: true, timeoutMs: -1 } },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "interactiveCards.questionCard.timeoutMs" has an invalid value.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(beforeRejectedWrite);
  });

  // 【補足】groups 内の未知（レガシー）のフィールド mentionKeywords も、変更されていなければ温存されること。
  it('preserves unchanged legacy group settings while editing another field', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "groups": { "group-1": { "mentionKeywords": ["@bot"] } }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'updated-id',
        groups: { 'group-1': { mentionKeywords: ['@bot'] } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: 'updated-id',
      groups: { 'group-1': { mentionKeywords: ['@bot'] } },
    });
  });

  // 【補足】groups 自体がオブジェクトでない（null や配列）保存値も、変更なしなら温存し、別の不正値へ変えると拒否する。
  it.each([
    { stored: null, changed: [] },
    { stored: [], changed: null },
  ])(
    'preserves unchanged non-record groups but rejects a changed value',
    async ({ stored, changed }) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'management-validation-test',
              clientId: 'client-id',
              clientSecret: 'existing-secret',
              groups: stored,
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups: stored,
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      });

      expect(next.channels['bot']).toMatchObject({
        clientId: 'updated-id',
        groups: stored,
      });

      await expect(
        store.upsert('bot', {
          expectedRevision: next.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'updated-id',
            groups: changed,
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    },
  );

  // 【補足】groups の値全体ではなく、その中の個々のエントリが不正な場合は、変更なしでも毎回拒否されること。
  it('rejects a non-record per-entry group value even when it is unchanged', async () => {
    // The tolerance above covers the whole `groups` value, not an entry inside
    // it. A hand-written non-record entry is therefore refused on every save,
    // so an editor that passes one through cannot promise a no-op — it has to
    // refuse earlier with a message that names the entry.
    // 上の許容（tolerance）は `groups` の値全体に対するもので、その中のエントリには及ばない。そのため手書きされた
    // レコードでないエントリは保存のたびに拒否される。よってそれをそのまま通すエディタは「何も変えない保存」を
    // 約束できず、もっと手前でエントリ名を示すメッセージを出して拒否する必要がある。
    const groups = {
      'Acme/Widgets': 'hand-written-garbage',
      'acme/widgets': { senders: 'open' },
    };
    writeWorkspaceSettings(
      JSON.stringify({
        $version: 4,
        channels: {
          bot: {
            type: 'management-validation-test',
            clientId: 'client-id',
            clientSecret: 'existing-secret',
            groups,
          },
        },
      }),
    );
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          groups,
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "groups.Acme/Widgets" is invalid.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】変更なしの不正な groups（配列）であっても、中に `__proto__` という危険キーを含むなら温存せず拒否する。
  // JSON.parse 経由なのは、オブジェクトリテラル `{ __proto__: ... }` だとプロトタイプ設定になり自身のキーにならないため。
  it('rejects unchanged non-record groups containing an unsafe key', async () => {
    const groups = [JSON.parse('{"__proto__":{"polluted":true}}') as unknown];
    writeWorkspaceSettings(
      JSON.stringify({
        $version: 4,
        channels: {
          bot: {
            type: 'management-validation-test',
            clientId: 'client-id',
            clientSecret: 'existing-secret',
            groups,
          },
        },
      }),
    );
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups,
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  // 【補足】既知のグループフィールド（requireMention）に入った不正なレガシー値（"yes"）も、変更なしなら温存され、
  // 同じエントリの別フィールド（dispatchMode）の編集は通る。値を "no" に変えると拒否される。
  it('preserves unchanged legacy values in known group fields', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "groups": {
      "*": { "requireMention": "yes", "dispatchMode": "collect" }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'updated-id',
        groups: { '*': { requireMention: 'yes', dispatchMode: 'steer' } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: 'updated-id',
      groups: { '*': { requireMention: 'yes', dispatchMode: 'steer' } },
    });

    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups: { '*': { requireMention: 'no', dispatchMode: 'steer' } },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  // 【補足】GitLab のようにグループキー（リポジトリ名）の大文字小文字を区別しないプラットフォームでは、
  // エディタが小文字化したキー（Owner/Repo → owner/repo）でも、元のレガシー値の温存が引き継がれることを確認する。
  it('follows a re-cased group key for the unchanged-value tolerance', async () => {
    // A repository-only editor lower-cases group keys on save. The unchanged
    // legacy value must keep its tolerance across the case rewrite, mirroring
    // GroupGate's exact-then-normalized lookup. Only case-folding platforms
    // (GitHub/GitLab) get this fallback; the real GitLab plugin is used here.
    // リポジトリ専用のエディタは保存時にグループキーを小文字化する。変更されていないレガシー値は、この大文字小文字の
    // 書き換えをまたいでも許容を保たなければならない（GroupGate の「完全一致 → 正規化して一致」の検索順に合わせる）。
    // このフォールバックは大文字小文字を同一視するプラットフォーム（GitHub/GitLab）だけに適用される。ここでは本物の
    // GitLab プラグインを使っている。
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "gitlab",
    "token": "existing-token",
    "groupPolicy": "open",
    "action_prompt_template": { "mentioned": "%project%" },
    "groups": {
      "Owner/Repo": { "groupHistoryLimit": "50" }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'gitlab',
        groupPolicy: 'open',
        action_prompt_template: { mentioned: '%project%' },
        groups: { 'owner/repo': { groupHistoryLimit: '50' } },
      },
      secrets: { token: { operation: 'preserve' } },
    });
    expect(next.channels['bot']).toMatchObject({
      groups: { 'owner/repo': { groupHistoryLimit: '50' } },
    });

    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'gitlab',
          groupPolicy: 'open',
          action_prompt_template: { mentioned: '%project%' },
          groups: { 'owner/repo': { groupHistoryLimit: '60' } },
        },
        secrets: { token: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  // 【補足】上と同じ確認を GitHub プラグインでも行う。
  it('follows a re-cased group key for the unchanged-value tolerance on github', async () => {
    // The github arm of the case-folding gate is load-bearing: the editor
    // lower-cases group keys for every repository-only channel, GitHub
    // included, so a legacy mixed-case GitHub key relies on this fallback too.
    // 大文字小文字を同一視する判定の github 分岐は欠かせない: エディタは GitHub を含むすべてのリポジトリ専用チャネルで
    // グループキーを小文字化するので、大文字小文字が混在するレガシーの GitHub キーもこのフォールバックに依存している。
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "github",
    "token": "existing-token",
    "groupPolicy": "open",
    "groups": {
      "Owner/Repo": { "groupHistoryLimit": "50" }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'github',
        groupPolicy: 'open',
        groups: { 'owner/repo': { groupHistoryLimit: '50' } },
      },
      secrets: { token: { operation: 'preserve' } },
    });
    expect(next.channels['bot']).toMatchObject({
      groups: { 'owner/repo': { groupHistoryLimit: '50' } },
    });

    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'github',
          groupPolicy: 'open',
          groups: { 'owner/repo': { groupHistoryLimit: '60' } },
        },
        secrets: { token: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  // 【補足】大文字小文字を区別するプラットフォームでは、Team-A の許容を team-a に流用しないこと。
  it('does not borrow tolerance across case for a non-folding platform', async () => {
    // Chat platforms treat case-variant group keys as distinct groups (their
    // normalizeGroupId is identity), so the re-cased-key fallback must not
    // apply: a legacy value under 'Team-A' cannot be carried onto 'team-a'.
    // チャットプラットフォームでは大文字小文字違いのグループキーは別のグループとして扱われる（normalizeGroupId は
    // 恒等関数）ので、キーを書き換えた場合のフォールバックを適用してはならない: 'Team-A' のレガシー値を 'team-a' に引き継げない。
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "groups": {
      "Team-A": { "groupHistoryLimit": "50" }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups: { 'team-a': { groupHistoryLimit: '50' } },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  // 【補足】既知のグループフィールドの中に `__proto__` を含むレガシー値は、変更なしでも温存せず拒否すること。
  it('rejects reserved keys inside unchanged known group fields', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "groups": {
      "*": { "requireMention": { "__proto__": { "legacy": true } } }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups: {
            '*': {
              requireMention: JSON.parse(
                '{"__proto__":{"legacy":true}}',
              ) as unknown,
            },
          },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】型が合わないスカラー値は、変更なしで送り返されても温存せず検証し直して拒否する。number 型の retries に
  // 保存された文字列 "3" はこのケース。（一方、型は正しいが範囲外の数値や選択肢外の enum 文字列は、ファイル末尾の
  // 'numeric bounds and unchanged stored values' のテスト群のとおり、変更なしなら許容される。）
  it('re-validates an unchanged stored scalar instead of preserving it', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "retries": "3"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          retries: '3',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "retries" has an invalid value.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】グループ単位の senders に、廃止済み（pairing）や未対応（inherit）の値を指定すると拒否されること。
  it.each(['pairing', 'inherit'])(
    'rejects removed or unsupported group senders %s',
    async (senders) => {
      writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
      const store = new WorkspaceChannelSettingsStore(workspace);
      const before = fs.readFileSync(settingsPath, 'utf8');

      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
            groups: { '*': { senders } },
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: 'Channel field "groups.*.senders" is invalid.',
      });

      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  // 【補足】privatePolicy（個別チャットの受け付け方針）を 4 種類それぞれ保存できることを確認する。
  it.each(['disabled', 'allowlist', 'pairing', 'open'])(
    'stores privatePolicy=%s alongside deprecated keys',
    async (privatePolicy) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'management-validation-test',
              clientId: 'client-id',
              clientSecret: 'existing-secret',
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);
      // 【補足】新しい privatePolicy と、非推奨（deprecated）の senderPolicy / dmPolicy が同時に保存できる
      // （古いキーを持つ設定と共存できる）ことを確認する。
      await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          privatePolicy,
          senderPolicy: 'open',
          dmPolicy: 'disabled',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      });
      expect(store.snapshot().channels['bot']).toMatchObject({
        privatePolicy,
        senderPolicy: 'open',
        dmPolicy: 'disabled',
      });
    },
  );

  // 【補足】グループ単位の senders: 'allowlist' と、そのグループ専用の許可ユーザー一覧 allowedUsers を保存できること。
  it('stores per-group senders with their own member list', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        groups: { ops: { senders: 'allowlist', allowedUsers: ['member1'] } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'],
    ).toMatchObject({
      groups: { ops: { senders: 'allowlist', allowedUsers: ['member1'] } },
    });
  });

  // 【補足】トップレベルの groupSenderPolicy は groups["*"].senders へ移動済みなので、移動先を案内するメッセージで拒否すること。
  it('refuses the moved top-level group sender keys', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          groupSenderPolicy: 'open',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "groupSenderPolicy" moved to groups["*"].senders.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】operators（管理操作を許可するユーザー一覧）は文字列配列なら保存され、単一文字列だと拒否されること。
  it('stores an operators list and refuses one that is not a string array', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        operators: ['admin'],
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });
    const before = fs.readFileSync(settingsPath, 'utf8');
    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'],
    ).toMatchObject({ operators: ['admin'] });

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          operators: 'admin',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "operators" must be a string array.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】ネストしたオブジェクトの一部（enabled）を変えても、兄弟の不正な既存値（questionCard.timeoutMs: 0）が
  // 変更されていなければ温存されること。温存の判定はフィールド全体ではなくネストの値単位で行われる。
  it('preserves an unchanged invalid nested object while a sibling property changes', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "enabled": false,
      "questionCard": { "enabled": true, "timeoutMs": 0 }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        interactiveCards: {
          enabled: true,
          questionCard: { enabled: true, timeoutMs: 0 },
        },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      enabled: true,
      questionCard: { enabled: true, timeoutMs: 0 },
    });
  });

  // 【補足】object 型フィールドに保存された null（オブジェクトでない値）も、変更なしなら温存し、
  // 別の不正値（配列）へ変えると拒否してファイルを変えないこと。
  it('preserves an unchanged stored non-record object value', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": null
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        interactiveCards: null,
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: 'updated-id',
      interactiveCards: null,
    });

    const beforeRejectedWrite = fs.readFileSync(settingsPath, 'utf8');
    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'dingtalk',
          clientId: 'updated-id',
          interactiveCards: [],
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "interactiveCards" has an invalid value.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(beforeRejectedWrite);
  });

  // 【補足】後から必須になったネストプロパティ（nested.requiredValue）を欠く既存の値も、変更なしなら温存されること。
  it('preserves an unchanged stored object that omits a now-required nested property', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "nested": {}
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'updated-id',
        nested: {},
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({ clientId: 'updated-id' });
    expect(next.channels['bot']?.['nested']).toEqual({});
  });

  // 【補足】config から object フィールドを省略すると、そのフィールドは削除され、ネストの必須チェックも行われないこと。
  it('drops an omitted object field and leaves its nested required unchecked', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "nested": { "requiredValue": "kept" }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'updated-id',
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({ clientId: 'updated-id' });
    expect(next.channels['bot']).not.toHaveProperty('nested');
    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'],
    ).not.toHaveProperty('nested');
  });

  // 【補足】ネストしたオブジェクトは部分マージではなく丸ごと置換されること（保存済みの timeoutMs: 270000 は残らない）。
  // UI が送ってきた値を「完全な新しい値」として扱う設計を固定する。
  it('replaces nested object values wholesale without merging partial writes', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "enabled": false,
      "questionCard": { "enabled": true, "timeoutMs": 270000 }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        interactiveCards: {
          enabled: true,
          questionCard: { enabled: true },
        },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      enabled: true,
      questionCard: { enabled: true },
    });
    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot']?.['interactiveCards'],
    ).toEqual({ enabled: true, questionCard: { enabled: true } });
  });

  // 【補足】envResolvable に true 以外の truthy 値（'yes'）を持つ古い/型外れのプラグインでも `$VAR` 参照を許可すること。
  // 型定義に合わない値なので `as unknown as ChannelPlugin` で型を強制している（unknown を経由した二段キャスト）。
  it('accepts environment references on fields with truthy non-boolean envResolvable', async () => {
    registerPlugin({
      channelType: 'untyped-env-resolvable',
      displayName: 'Untyped env resolvable',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
          },
          {
            key: 'endpoint',
            label: 'Endpoint',
            kind: 'string',
            envResolvable: 'yes',
          },
        ],
      },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'untyped-env-resolvable',
        clientId: 'client-id',
        endpoint: '$ENDPOINT',
      },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: 'client-id',
      endpoint: '$ENDPOINT',
    });
  });

  // 【補足】新規入力で nested の必須プロパティを欠くと、ネストのパス付きメッセージで拒否し、ファイルを書かないこと。
  it('rejects an omitted required nested descriptor property without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          nested: {},
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "nested.requiredValue" is required.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】`$VAR` 参照を許さないネストフィールドへの参照は、エラーメッセージにドット区切りの完全なパスを含めること。
  it('reports the full path for nested environment references', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'dingtalk',
          clientId: 'client-id',
          interactiveCards: { statusCard: { enabled: '$STATUS_CARD' } },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "interactiveCards.statusCard.enabled" does not support environment references.',
    });
  });

  // 【補足】ネスト内の未知（レガシー）フィールド legacyFlag は、値が同じなら兄弟フィールドを変更しても温存され、
  // 値を変えると「管理対象外」として拒否されること。
  it('only preserves unknown nested legacy fields when they are unchanged', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "enabled": true,
      "questionCard": {
        "enabled": true,
        "legacyFlag": 1
      }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        interactiveCards: {
          enabled: true,
          questionCard: { enabled: false, legacyFlag: 1 },
        },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({ clientId: 'updated-id' });
    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      enabled: true,
      questionCard: { enabled: false, legacyFlag: 1 },
    });

    const beforeRejectedWrite = fs.readFileSync(settingsPath, 'utf8');
    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'dingtalk',
          clientId: 'updated-id',
          interactiveCards: {
            enabled: true,
            questionCard: { enabled: false, legacyFlag: 2 },
          },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "interactiveCards.questionCard.legacyFlag" is not manageable.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(beforeRejectedWrite);
  });

  // 【補足】DingTalk の cardTemplateId（カードテンプレート ID）が管理対象フィールドとして宣言されたことの回帰テスト。
  // （H5e R1-7）はレビュー指摘の識別子と思われる【推測】。
  it('manages cardTemplateId on a dingtalk channel (H5e R1-7)', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    // Before the field was declared this upsert threw "cardTemplateId is not
    // manageable"; declaring it in the plugin lets an editor enable cards.
    // このフィールドが宣言される前は、この upsert は "cardTemplateId is not manageable" で例外になっていた。
    // プラグインで宣言したことで、エディタからカードを有効化できるようになった。
    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        cardTemplateId: 'tpl.schema',
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });
    expect(next.channels['bot']?.['cardTemplateId']).toBe('tpl.schema');

    // The descriptor is exposed to management UIs / settings-API clients.
    // このフィールド記述子は管理 UI / 設定 API のクライアントに公開される。
    // 【補足】supportedChannelCatalog() は UI がフォームを組み立てるためのチャネル種別一覧（channel-registry.ts）。
    const catalog = await supportedChannelCatalog();
    const dingtalk = catalog.find((entry) => entry.type === 'dingtalk');
    expect(
      dingtalk?.fields.some(
        (field) => field.key === 'cardTemplateId' && field.kind === 'string',
      ),
    ).toBe(true);

    // A changed value upserts too (manageable, not a preserved unknown key).
    // 値を変更しても upsert できる（管理対象フィールドであり、「温存される未知のキー」ではない）。
    const again = await store.upsert('bot', {
      expectedRevision: next.revision,
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        cardTemplateId: 'tpl-2.schema',
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });
    expect(again.channels['bot']?.['cardTemplateId']).toBe('tpl-2.schema');

    // envResolvable like clientId/clientSecret: a per-deployment environment
    // reference upserts and is kept (R2-3). Without the flag this throws
    // "does not support environment references".
    // clientId/clientSecret と同様に envResolvable: デプロイ環境ごとの環境変数参照を upsert でき、参照のまま
    // 保持される（R2-3）。このフラグがなければ "does not support environment references" で例外になる。
    expect(
      dingtalk?.fields.find((field) => field.key === 'cardTemplateId')
        ?.envResolvable,
    ).toBe(true);
    await withEnv(
      { DINGTALK_CARD_TEMPLATE_ID: 'tpl-resolved.schema' },
      async () => {
        const ref = await store.upsert('bot', {
          expectedRevision: again.revision,
          config: {
            type: 'dingtalk',
            clientId: 'client-id',
            cardTemplateId: '$DINGTALK_CARD_TEMPLATE_ID',
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        });
        // The reference is accepted (without envResolvable the upsert throws
        // "does not support environment references") and resolves in the
        // returned snapshot.
        // 参照は受け入れられ（envResolvable がなければ upsert は "does not support environment references" で例外になる）、
        // 返されるスナップショットでは解決後の値になる。
        expect(ref.channels['bot']?.['cardTemplateId']).toBe(
          'tpl-resolved.schema',
        );
      },
    );
  });

  // 【補足】ネスト内の予約キー（constructor）は、変更なしで送り返されても温存せず拒否すること（プロトタイプ汚染対策）。
  it('rejects an unchanged reserved nested key instead of preserving it', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "questionCard": {
        "enabled": true,
        "constructor": { "legacy": true }
      }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'dingtalk',
          clientId: 'client-id',
          interactiveCards: {
            questionCard: { enabled: true, constructor: { legacy: true } },
          },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "interactiveCards.questionCard.constructor" is not manageable.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】チャネル直下の予約キー（prototype）も同様に、変更なしでも温存せず拒否すること。
  it('rejects an unchanged reserved top-level key instead of preserving it', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "prototype": { "legacy": true }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          prototype: { legacy: true },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "prototype" is not manageable.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】保存済みの interactiveCards の中に、レガシーキー配下や配列内として予約キーが隠れている場合も拒否すること。
  // `${JSON.stringify(legacy)}` はテンプレートリテラル内で値を JSON 文字列として埋め込む。
  it.each([
    {
      label: 'reserved key nested under a legacy key',
      legacy: { constructor: { legacy: true } },
    },
    {
      label: 'reserved key inside a legacy array',
      legacy: [{ ['__proto__']: { legacy: true } }],
    },
  ])(
    'rejects a stored interactiveCards value with a $label',
    async ({ legacy }) => {
      writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": { "legacy": ${JSON.stringify(legacy)} }
  } }
}\n`);
      const store = new WorkspaceChannelSettingsStore(workspace);
      const before = fs.readFileSync(settingsPath, 'utf8');

      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'dingtalk',
            clientId: 'client-id',
            interactiveCards: { legacy },
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message:
          'Channel field "interactiveCards.legacy" cannot use a reserved key.',
      });

      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  // 【補足】record 型フィールドの値の中の `__proto__` キーも拒否すること。`['__proto__']` という計算プロパティ名
  // （computed property name）で書くと、プロトタイプ設定ではなく通常の自身のキーとして作られる。
  it('rejects reserved keys inside record field values without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          templates: { ['__proto__']: 'polluted' },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "templates" has an invalid value.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】プラグインの validateConfig（相互フィールド検証フック）は同期的にエラー文字列（または undefined）を
  // 返す約束。Promise を返す誤った実装は「検証済み」とみなさず拒否すること（await しないので結果を確認できないため）。
  it('rejects a validateConfig that returns a Promise instead of an error message', async () => {
    registerPlugin({
      channelType: 'promise-validate-config',
      displayName: 'Promise validate config',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
          },
        ],
        validateConfig: () => Promise.resolve(undefined),
      },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'promise-validate-config', clientId: 'client-id' },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel validateConfig must return a string error message.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】validateConfig が reject される Promise を返した場合、拒否するだけでなく、その reject が
  // 「未処理の Promise 拒否（unhandledRejection）」としてプロセスに漏れないことを確認する。
  // Node.js では未処理の拒否がプロセスを異常終了させ得るため、デーモンにとって重要。
  // process.on('unhandledRejection') でリスナーを一時的に登録して監視し、finally で必ず外す。
  it('does not leak a rejection when validateConfig returns a rejected Promise', async () => {
    registerPlugin({
      channelType: 'rejected-promise-validate-config',
      displayName: 'Rejected promise validate config',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
          },
        ],
        validateConfig: () => Promise.reject(new Error('network down')),
      },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'rejected-promise-validate-config',
            clientId: 'client-id',
          },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: 'Channel validateConfig must return a string error message.',
      });
      // Give the rejection a tick to surface if it were left unhandled.
      // 未処理のまま残された場合に表面化するよう、reject に少し時間（イベントループの数ティック）を与える。
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】validateConfig が例外を投げた場合は、その例外メッセージを含む invalid_config エラーに変換すること。
  it('rejects a throwing validateConfig as an invalid config error', async () => {
    registerPlugin({
      channelType: 'throwing-validate-config',
      displayName: 'Throwing validate config',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
          },
        ],
        validateConfig: (): string => {
          throw new TypeError('note is missing');
        },
      },
      createChannel() {
        throw new Error('not used');
      },
    });
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'throwing-validate-config', clientId: 'client-id' },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel validateConfig failed: note is missing',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】DingTalk の interactiveCards の不正値（オブジェクトでない、enabled が文字列、ネストの enabled が文字列、
  // timeoutMs が 0、未知のネストフィールド）を、それぞれ期待どおりのパス付きメッセージで拒否すること。
  it.each([
    {
      label: 'non-object value',
      interactiveCards: 'enabled',
      expectedMessage: 'Channel field "interactiveCards" has an invalid value.',
    },
    {
      label: 'string enabled flag',
      interactiveCards: { enabled: 'true' },
      expectedMessage:
        'Channel field "interactiveCards.enabled" has an invalid value.',
    },
    {
      label: 'invalid nested enabled flag',
      interactiveCards: { statusCard: { enabled: 'true' } },
      expectedMessage:
        'Channel field "interactiveCards.statusCard.enabled" has an invalid value.',
    },
    {
      label: 'non-positive question timeout',
      interactiveCards: { questionCard: { timeoutMs: 0 } },
      expectedMessage:
        'Channel field "interactiveCards.questionCard.timeoutMs" has an invalid value.',
    },
    {
      label: 'unknown nested field',
      interactiveCards: { unexpected: true },
      expectedMessage:
        'Channel field "interactiveCards.unexpected" is not manageable.',
    },
  ])(
    'rejects DingTalk interactive card configuration with $label',
    async ({ interactiveCards, expectedMessage }) => {
      writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
      const store = new WorkspaceChannelSettingsStore(workspace);
      const before = fs.readFileSync(settingsPath, 'utf8');

      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'dingtalk',
            clientId: 'client-id',
            interactiveCards,
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: expectedMessage,
      });

      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  // 【補足】GitHub チャネルは token か、ローカルの gh CLI 認証（useLocalGh）のどちらかが必要。両方ないと拒否する
  // （GitHub プラグインの validateConfig による検証）。
  it('rejects a github channel with neither token nor local gh authentication without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'github',
          senderPolicy: 'allowlist',
          groupPolicy: 'open',
        },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringContaining('local GitHub CLI authentication'),
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】token を clear して認証手段がなくなる操作も同様に拒否し、ファイルは変化しないこと。
  it('rejects clearing the github token without local gh authentication', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "github",
    "token": "existing-token",
    "senderPolicy": "allowlist",
    "groupPolicy": "open"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'github',
          senderPolicy: 'allowlist',
          groupPolicy: 'open',
        },
        secrets: { token: { operation: 'clear' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringContaining('local GitHub CLI authentication'),
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】useLocalGh: true なら token なしでも GitHub チャネルを保存できること。
  it('accepts a github channel that enables local gh authentication without a token', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'github',
        useLocalGh: true,
        senderPolicy: 'allowlist',
        groupPolicy: 'open',
        allowedUsers: ['operator'],
      },
    });

    expect(next.channels['bot']).toMatchObject({
      type: 'github',
      useLocalGh: true,
      senderPolicy: 'allowlist',
      groupPolicy: 'open',
    });
  });

  // 【補足】チャネルの type を gitlab → github に変えたとき、以前の type の秘密（token の `$GL_TOKEN` 参照や
  // その平文）を新しい type に持ち越さないこと。秘密の温存は「type が同じ場合」に限られることを固定する。
  it("does not carry a previous type's stored secret into a changed type", async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "gitlab",
    "token": "$GL_TOKEN",
    "senderPolicy": "open",
    "groupPolicy": "open"
  } }
}\n`);

    await withEnv({ GL_TOKEN: 'gl-pat-PLAIN' }, async () => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const initial = store.snapshot();

      await store.upsert('bot', {
        expectedRevision: initial.revision,
        config: {
          type: 'github',
          useLocalGh: true,
          senderPolicy: 'open',
          groupPolicy: 'open',
        },
      });

      // gitlab and github both declare `token`, but github's is optional and
      // `useLocalGh` satisfies its validation, so nothing on the write path
      // rejects a reference carried over from the previous type.
      // gitlab と github はどちらも `token` を宣言しているが、github では任意で、`useLocalGh` が検証を満たすので、
      // 書き込み経路のどこにも、以前の type から持ち越された参照を拒否する箇所がない。
      // 【補足】つまり拒否ではなく「最初から持ち越さない」ことでしか防げないため、このテストで固定している。
      const persisted = readStoredChannel('bot');
      expect(persisted).toMatchObject({ type: 'github', useLocalGh: true });
      expect(persisted).not.toHaveProperty('token');
      expect(fs.readFileSync(settingsPath, 'utf8')).not.toContain(
        'gl-pat-PLAIN',
      );
    });
  });

  // 【補足】必須の秘密（DingTalk の clientSecret）の clear は拒否し、ファイルを書き換えないこと。
  it('rejects clearing an existing required secret without writing', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: { clientSecret: { operation: 'clear' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】beforeEach で保存済みの未知フィールド legacyField: true は、同じ値で送り返せば保存できること。
  it('allows unknown legacy fields only when preserved unchanged', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        senderPolicy: 'pairing',
        legacyField: true,
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']?.['legacyField']).toBe(true);
  });

  // 【補足】楽観的排他制御: 古い（一致しない）revision での操作は channel_settings_conflict で拒否し、何も書かない。
  // 別のタブ・別クライアントでの変更を誤って上書きしないための仕組み。
  it('rejects a stale revision without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.remove('bot', { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】チャネル設定があっても、serve.channels に書かれていなければ自動起動対象とはみなさないこと。
  it('does not infer startup from existing channel config', () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    expect(store.snapshot().startupNames).toEqual([]);
  });

  // 【補足】手書きされた不正なチャネル値（null、数値、配列）はスナップショットから除外され、UI に出ないこと。
  it('ignores invalid stored channel values in snapshots', () => {
    writeWorkspaceSettings(`{
  "channels": {
    "valid": { "type": "management-validation-test" },
    "null": null,
    "scalar": 42,
    "array": []
  }
}\n`);

    expect(
      new WorkspaceChannelSettingsStore(workspace).snapshot().channels,
    ).toEqual({
      valid: { type: 'management-validation-test' },
    });
  });

  // 【補足】`__proto__` 等の予約名はチャネル名として upsert も remove もできないこと。
  it('rejects unsafe channel names without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    for (const name of ['__proto__', 'constructor', 'prototype']) {
      await expect(
        store.upsert(name, {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
          },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_name' });
      await expect(
        store.remove(name, { expectedRevision: store.snapshot().revision }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_name' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  // 【補足】'all' は serve.channels で「全チャネル」を意味する特別な名前（番兵値 sentinel）なので、
  // 前後に空白があってもチャネル名として使えないこと。
  it('rejects names reserved for the all startup sentinel without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    for (const name of ['all', ' all ']) {
      await expect(
        store.upsert(name, {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
          },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_name' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  // 【補足】setStartupNames は serve.channels だけを書き換え、他の設定（serve.port、general）と
  // JSONC のコメントを保持すること（ユーザーが手で書いた設定ファイルを壊さない）。
  it('writes startup names separately while preserving settings and formatting', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.setStartupNames(['bot'], {
      expectedRevision: store.snapshot().revision,
    });

    const settings = readWorkspaceSettings();
    expect(settings['serve']).toEqual({ port: 4123, channels: ['bot'] });
    expect(settings['general']).toEqual({ vimMode: true });
    expect(fs.readFileSync(settingsPath, 'utf8')).toContain(
      '// Keep this comment and unrelated setting.',
    );
    expect(next.startupNames).toEqual(['bot']);
  });

  // 【補足】起動リストにも予約名は入れられないこと。
  it('rejects unsafe startup names without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    for (const name of ['__proto__', 'constructor', 'prototype']) {
      await expect(
        store.setStartupNames([name], {
          expectedRevision: store.snapshot().revision,
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_name' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  // 【補足】setStartupNames も古い revision では conflict で拒否すること。
  it('rejects stale startup names without changing workspace settings', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.setStartupNames(['bot'], { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】チャネル削除時は、そのチャネルの設定と serve.channels 内の名前を同時に取り除くこと。
  it('removes the channel and its startup selection together', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": { "type": "telegram", "token": "$BOT_TOKEN" } },
  "serve": { "channels": ["other", "bot"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove('bot', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({});
    expect(next.startupNames).toEqual(['other']);
    expect(readWorkspaceSettings()).toEqual({
      $version: 4,
      channels: {},
      serve: { channels: ['other'] },
    });
  });

  // 【補足】存在しない名前を削除しても、レガシーの 'all' 起動設定は書き換えず、ファイルもスナップショットも
  // 変化しないこと（古い revision なら conflict になる点も確認）。
  it('does not rewrite legacy all startup when deleting an absent name', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "all": { "type": "telegram", "token": "$ALL_TOKEN" } },
  "serve": { "channels": ["all"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');
    const current = store.snapshot();

    await expect(
      store.remove('missing', { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });
    const next = await store.remove('missing', {
      expectedRevision: current.revision,
    });

    expect(next).toEqual(current);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】設定のない名前（missing）が serve.channels に残っている場合、削除でその名前だけを起動リストから取り除き、
  // 他の名前（'other' や 'all'）は保つこと。2 回目の削除が何も変えない（冪等 idempotent）ことも確認する。
  it.each([['other'], ['all']])(
    'removes only the absent channel startup name while preserving %s',
    async (remaining) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: { [remaining]: { type: 'telegram', token: '$TEST_TOKEN' } },
          serve: { channels: [remaining, 'missing'] },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);
      const current = store.snapshot();

      const next = await store.remove('missing', {
        expectedRevision: current.revision,
      });
      const repeated = await store.remove('missing', {
        expectedRevision: next.revision,
      });

      expect(next.channels).toEqual(current.channels);
      expect(next.startupNames).toEqual([remaining]);
      expect(repeated).toEqual(next);
      const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      expect(persisted.serve.channels).toEqual([remaining]);
    },
  );

  // 【補足】スナップショットから除外される不正なエントリ（legacy: 'telegram' という文字列値）も、
  // 起動リストの掃除の際にディスク上から消さないこと。
  it('preserves filtered channel entries when removing an absent channel startup name', async () => {
    writeWorkspaceSettings(
      JSON.stringify({
        $version: 4,
        channels: {
          bot: { type: 'telegram', token: '$TEST_TOKEN' },
          legacy: 'telegram',
        },
        serve: { channels: ['bot', 'ghost'] },
      }),
    );
    const store = new WorkspaceChannelSettingsStore(workspace);
    const current = store.snapshot();

    const next = await store.remove('ghost', {
      expectedRevision: current.revision,
    });

    expect(next.channels).toEqual(current.channels);
    expect(next.startupNames).toEqual(['bot']);
    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(persisted.channels.legacy).toBe('telegram');
    expect(persisted.serve.channels).toEqual(['bot']);
  });

  // 【補足】削除は自分のワークスペースの設定ファイルだけに作用し、別ワークスペースのファイルは変えないこと。
  it("removes a stale startup name only from its own scope, leaving another workspace's file untouched", async () => {
    const otherWorkspace = path.join(testRoot, 'other-workspace');
    const otherSettingsPath = path.join(
      otherWorkspace,
      '.qwen',
      'settings.json',
    );
    fs.mkdirSync(path.dirname(otherSettingsPath), { recursive: true });
    fs.writeFileSync(
      otherSettingsPath,
      JSON.stringify({ $version: 4, serve: { channels: ['ghost'] } }),
    );
    writeWorkspaceSettings(
      JSON.stringify({ $version: 4, serve: { channels: ['ghost'] } }),
    );
    const otherBefore = fs.readFileSync(otherSettingsPath, 'utf8');
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove('ghost', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.startupNames).toEqual([]);
    expect(readWorkspaceSettings()['serve']).toEqual({ channels: [] });
    expect(fs.readFileSync(otherSettingsPath, 'utf8')).toBe(otherBefore);
  });

  // 【補足】設定にも起動リストにもない名前の削除は、ファイルをバイト単位で一切変えないこと（無用な書き込みを避ける）。
  it('leaves the settings file byte-identical when deleting a channel that was never persisted', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": { "type": "telegram", "token": "$BOT_TOKEN" } },
  "serve": { "port": 4123 }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    const next = await store.remove('missing', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.startupNames).toEqual([]);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  // 【補足】'all' という名前のレガシーチャネル設定を削除しても、他のチャネルが残っていれば serve.channels の
  // 'all'（全チャネル起動の意味）は保持すること。
  it('preserves the all sentinel when removing a legacy all config beside other instances', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "all": { "type": "telegram", "token": "$ALL_TOKEN" },
    "bot": { "type": "telegram", "token": "$BOT_TOKEN" }
  },
  "serve": { "channels": ["all"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove('all', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({
      bot: { type: 'telegram', token: '$BOT_TOKEN' },
    });
    expect(next.startupNames).toEqual(['all']);
  });

  // 【補足】'all' 設定が唯一のチャネルなら、削除後は起動対象がなくなるので 'all' 番兵値も消すこと。
  it('clears the all sentinel when removing the only legacy all config', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "all": { "type": "telegram", "token": "$ALL_TOKEN" }
  },
  "serve": { "channels": ["all"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove('all', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({});
    expect(next.startupNames).toEqual([]);
  });

  // 【補足】空白付きの ' all ' は正規化されて 'all' 番兵値として扱われ、削除後は 'all' に揃えられること。
  it('canonicalizes a whitespace all sentinel when removing its legacy config', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    " all ": { "type": "telegram", "token": "$ALL_TOKEN" },
    "bot": { "type": "telegram", "token": "$BOT_TOKEN" }
  },
  "serve": { "channels": [" all ", "bot"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove(' all ', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({
      bot: { type: 'telegram', token: '$BOT_TOKEN' },
    });
    expect(next.startupNames).toEqual(['all']);
  });

  // 【補足】空白付きの ' all ' で、選択可能なチャネルが残らない場合は番兵値も消すこと。
  it('clears a whitespace all sentinel when no selectable configs remain', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    " all ": { "type": "telegram", "token": "$ALL_TOKEN" }
  },
  "serve": { "channels": [" all "] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove(' all ', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({});
    expect(next.startupNames).toEqual([]);
  });

  // 【補足】内容が変わらなければ revision（内容の SHA-256 ハッシュ）も同じになる（決定的である）こと。
  it('produces the same revision for unchanged persisted values', () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    expect(store.snapshot().revision).toBe(store.snapshot().revision);
  });

  // 【補足】ワークスペースがホームディレクトリそのもの（例: ~ で `qwen serve` を起動）の場合のテスト群。
  // このときワークスペース設定 ~/.qwen/settings.json はユーザー設定と同じファイルになるため、settings.ts は
  // ワークスペーススコープを無効化し、そのファイルをユーザースコープとして扱う。
  // ストアが「読み込み元のスコープ」と「書き込み先のスコープ」を一致させないと、書いた設定が誰にも読まれない
  // （UI では保存できたように見えるのに実際は反映されない）、または秘密の平文が漏れるといった不具合になる。
  describe('home-directory workspace', () => {
    // The home-directory layout with the user scope redirected away from
    // `<workspace>/.qwen`, so a write that targets the workspace scope lands in
    // a file no scope reads. `mockHomeDir` has to be a directory that exists:
    // the loader calls `realpathSync` on the home directory unguarded.
    // ホームディレクトリ構成で、ユーザースコープを `<workspace>/.qwen` 以外へリダイレクトしたもの。この場合、
    // ワークスペーススコープを狙った書き込みは、どのスコープからも読まれないファイルに書かれてしまう。
    // `mockHomeDir` は実在するディレクトリでなければならない: ローダーはホームディレクトリに対してガードなしで
    // `realpathSync` を呼ぶため。
    // 【補足】useRedirectedUserScope は QWEN_HOME を別ディレクトリへ向けてユーザー設定を書き、homedir() を
    // ワークスペースにする準備関数。戻り値はユーザー設定ファイルのパス。
    const useRedirectedUserScope = (userSettings: Record<string, unknown>) => {
      const redirectedHome = path.join(testRoot, 'redirected-home');
      const userSettingsPath = path.join(redirectedHome, 'settings.json');
      fs.mkdirSync(redirectedHome, { recursive: true });
      fs.writeFileSync(userSettingsPath, JSON.stringify(userSettings));
      process.env['QWEN_HOME'] = redirectedHome;
      mockHomeDir = workspace;
      resetHomeEnvBootstrapForTesting();
      return userSettingsPath;
    };

    const readUserSettings = (userSettingsPath: string) =>
      JSON.parse(
        stripJsonComments(fs.readFileSync(userSettingsPath, 'utf8')),
      ) as {
        channels?: Record<string, Record<string, unknown>>;
        serve?: { channels?: string[] };
      };

    it('keeps channel configs readable when the workspace is the home directory', async () => {
      // A daemon whose workspace is the user's home directory disables the
      // workspace settings scope; the shared settings file is attributed to
      // the user scope instead. Point the user scope at the workspace file
      // (no QWEN_HOME redirect, homedir() === workspace) to reproduce it.
      // ホームディレクトリをワークスペースとするデーモンでは、ワークスペース設定スコープが無効になり、共有の
      // 設定ファイルは代わりにユーザースコープのものとみなされる。それを再現するため、ユーザースコープを
      // ワークスペースのファイルに向ける（QWEN_HOME のリダイレクトなし、homedir() === workspace）。
      const savedQwenHome = process.env['QWEN_HOME'];
      delete process.env['QWEN_HOME'];
      mockHomeDir = workspace;
      resetHomeEnvBootstrapForTesting();
      try {
        // The node:os mock has to cover the default export too: consumers that
        // do `import os from 'node:os'` (this file, core's paths.ts) would
        // otherwise resolve the real home directory and write outside
        // testRoot while the suite still reports green.
        // node:os のモックは default エクスポートもカバーしなければならない: `import os from 'node:os'` を使う
        // 利用側（このファイルや core の paths.ts）が本物のホームディレクトリを解決してしまい、テストスイートは
        // 緑のまま testRoot の外に書き込んでしまうため。
        expect(os.homedir()).toBe(workspace);
        // Pin the branch under test: the loader has to attribute the shared
        // settings file to the user scope. Mocking `os.homedir()` alone does not
        // prove that — if the mock ever stops reaching the loader, this test
        // would silently exercise the workspace-scope branch against the real
        // `~/.qwen/settings.json` and still pass.
        // テスト対象の分岐を固定する: ローダーは共有の設定ファイルをユーザースコープのものとみなさなければならない。
        // `os.homedir()` をモックしただけではそれを証明できない — もしモックがローダーに届かなくなったら、このテストは
        // 気付かないうちにワークスペーススコープの分岐を本物の `~/.qwen/settings.json` に対して実行し、それでも合格してしまう。
        expect(
          loadSettings(workspace, { skipLoadEnvironment: true })
            .workspaceSettingsActive,
        ).toBe(false);

        const store = new WorkspaceChannelSettingsStore(workspace);
        const initial = store.snapshot();
        expect(initial.channels).toHaveProperty('bot');

        const next = await store.upsert('home-bot', {
          expectedRevision: initial.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'home-client',
            senderPolicy: 'open',
          },
          secrets: { clientSecret: { operation: 'replace', value: 's' } },
        });
        expect(next.channels).toHaveProperty('home-bot');
        // saveSettings replaces the whole `channels` subtree, so the
        // pre-existing channel survives only because the write set is derived
        // from the scope this store reads.
        // saveSettings は `channels` の部分木全体を置き換えるので、既存のチャネル（bot）が残るのは、書き込み内容が
        // このストアが読んでいるスコープから作られている場合だけである。
        expect(next.channels).toHaveProperty('bot');

        // The written config must survive a fresh read from disk.
        // 書き込んだ設定は、ディスクから新たに読み直しても残っていなければならない。
        const reread = new WorkspaceChannelSettingsStore(workspace);
        expect(reread.snapshot().channels['home-bot']).toMatchObject({
          type: 'management-validation-test',
          clientId: 'home-client',
        });
        expect(reread.snapshot().channels).toHaveProperty('bot');
      } finally {
        if (savedQwenHome === undefined) {
          delete process.env['QWEN_HOME'];
        } else {
          process.env['QWEN_HOME'] = savedQwenHome;
        }
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('writes channel configs to the scope it reads them from', async () => {
      // Same home-directory layout, but QWEN_HOME redirects the user scope to
      // another directory. Reads come from the redirected file, so writes have
      // to land there too instead of `<workspace>/.qwen/settings.json`, which
      // no scope reads in this layout.
      // 同じホームディレクトリ構成だが、QWEN_HOME がユーザースコープを別ディレクトリにリダイレクトしている。
      // 読み込みはリダイレクト先のファイルから行われるので、書き込みもそこへ行わなければならない。この構成では
      // どのスコープも読まない `<workspace>/.qwen/settings.json` に書いてはいけない。
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          'user-bot': {
            type: 'management-validation-test',
            clientId: 'user-client',
            clientSecret: 'user-secret',
          },
        },
      });
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const initial = store.snapshot();
        expect(initial.channels).toHaveProperty('user-bot');

        const next = await store.upsert('home-bot', {
          expectedRevision: initial.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'home-client',
            senderPolicy: 'open',
          },
          secrets: { clientSecret: { operation: 'replace', value: 's' } },
        });
        expect(next.channels).toHaveProperty('home-bot');
        expect(next.channels).toHaveProperty('user-bot');

        expect(readUserSettings(userSettingsPath).channels).toHaveProperty(
          'home-bot',
        );
        // The workspace-scope file must not turn into a second channel store
        // that no read path consults.
        // ワークスペーススコープのファイルが、どの読み込み経路も参照しない「2 つ目のチャネル保存先」になってはならない。
        expect(readWorkspaceSettings()['channels']).not.toHaveProperty(
          'home-bot',
        );
      } finally {
        resetHomeEnvBootstrapForTesting();
      }
    });

    // 【補足】ホームディレクトリ構成でも、新しいチャネル（alerts）を保存する際に、兄弟チャネル bot の `$BOT_TOKEN`
    // 参照が平文に置き換わらずに残ること。
    it("keeps a sibling channel's stored environment reference on save", async () => {
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          bot: {
            type: 'management-validation-test',
            clientId: 'client-id',
            clientSecret: '$BOT_TOKEN',
          },
        },
      });
      const savedBotToken = process.env['BOT_TOKEN'];
      process.env['BOT_TOKEN'] = 'sekret-plaintext';
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        // A save replaces the whole `channels` subtree, so the untouched
        // sibling is rewritten from whatever the write set is derived from.
        // Deriving it from the resolved settings would leave the literal token
        // at rest in the user-global file.
        // 保存は `channels` の部分木全体を置き換えるので、触っていない兄弟チャネルも、書き込み内容の元になったデータから
        // 書き直される。解決済みの設定から作ると、リテラルのトークンがユーザー共通の設定ファイルに平文で残ってしまう。
        await store.upsert('alerts', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'alerts-client',
          },
          secrets: { clientSecret: { operation: 'replace', value: 'a' } },
        });

        expect(
          readUserSettings(userSettingsPath).channels?.['bot']?.[
            'clientSecret'
          ],
        ).toBe('$BOT_TOKEN');
        // Pin the destination too: the redirected user file already holds
        // `bot.clientSecret: '$BOT_TOKEN'`, so without these the assertion above
        // still passes when the write goes to the workspace scope instead.
        // 書き込み先も固定する: リダイレクト先のユーザーファイルには既に `bot.clientSecret: '$BOT_TOKEN'` があるので、
        // これらのアサーションがないと、書き込みがワークスペーススコープへ行った場合でも上のアサーションは合格してしまう。
        expect(readUserSettings(userSettingsPath).channels).toHaveProperty(
          'alerts',
        );
        expect(readWorkspaceSettings()['channels']).not.toHaveProperty(
          'alerts',
        );
      } finally {
        if (savedBotToken === undefined) {
          delete process.env['BOT_TOKEN'];
        } else {
          process.env['BOT_TOKEN'] = savedBotToken;
        }
        resetHomeEnvBootstrapForTesting();
      }
    });

    // 【補足】削除も読み込み元と同じスコープ（ユーザー設定ファイル）に対して行われること。
    it('removes channel configs from the scope it reads them from', async () => {
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          'user-bot': {
            type: 'management-validation-test',
            clientId: 'user-client',
            clientSecret: 'user-secret',
          },
        },
      });
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        const next = await store.remove('user-bot', {
          expectedRevision: store.snapshot().revision,
        });

        expect(next.channels).not.toHaveProperty('user-bot');
        expect(readUserSettings(userSettingsPath).channels).not.toHaveProperty(
          'user-bot',
        );
        // A remove aimed at the workspace scope would still answer with a
        // snapshot that looks empty while the channel and its credentials stay
        // in the file every read path consults.
        // ワークスペーススコープを狙った削除でも、返されるスナップショットは空に見えてしまう。ところが実際には、
        // チャネルとその認証情報は、すべての読み込み経路が参照するファイルに残り続ける。
        // 【補足】ワークスペース側のファイルの bot が残っていること = ワークスペース側を触っていない証拠。
        expect(readWorkspaceSettings()['channels']).toHaveProperty('bot');
      } finally {
        resetHomeEnvBootstrapForTesting();
      }
    });

    it("keeps a surviving channel's stored secret reference on remove", async () => {
      // A save replaces the whole `channels` subtree, so a remove rewrites every
      // surviving sibling: the write set has to come from the stored form, or the
      // sibling's "$BOT_TOKEN" lands in the user-global file as the resolved
      // plaintext. The variable has to be set for that to be observable at all.
      // 保存は `channels` の部分木全体を置き換えるので、削除は生き残るすべての兄弟チャネルを書き直す: 書き込み内容は
      // 保存形から作らなければならない。さもないと兄弟の "$BOT_TOKEN" が解決後の平文としてユーザー共通のファイルに
      // 書かれてしまう。それを観測できるようにするには、変数が設定されている必要がある。
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          bot: {
            type: 'management-validation-test',
            clientId: 'client-id',
            clientSecret: '$BOT_TOKEN',
          },
          other: {
            type: 'management-validation-test',
            clientId: 'other-client',
            clientSecret: 'other-secret',
          },
        },
      });
      const savedBotToken = process.env['BOT_TOKEN'];
      process.env['BOT_TOKEN'] = 'sekret-plaintext';
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        const next = await store.remove('other', {
          expectedRevision: store.snapshot().revision,
        });

        expect(next.channels).not.toHaveProperty('other');
        expect(
          readUserSettings(userSettingsPath).channels?.['bot']?.[
            'clientSecret'
          ],
        ).toBe('$BOT_TOKEN');
        expect(fs.readFileSync(userSettingsPath, 'utf8')).not.toContain(
          'sekret-plaintext',
        );
      } finally {
        if (savedBotToken === undefined) {
          delete process.env['BOT_TOKEN'];
        } else {
          process.env['BOT_TOKEN'] = savedBotToken;
        }
        resetHomeEnvBootstrapForTesting();
      }
    });

    // 【補足】起動リスト（serve.channels）の書き込みも、読み込み元のユーザースコープへ行われること。
    it('writes the startup channel list to the scope it reads it from', async () => {
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          'home-bot': {
            type: 'management-validation-test',
            clientId: 'home-client',
            clientSecret: 'home-secret',
          },
        },
        serve: { channels: [] },
      });
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        const next = await store.setStartupNames(['home-bot'], {
          expectedRevision: store.snapshot().revision,
        });

        expect(next.startupNames).toEqual(['home-bot']);
        expect(readUserSettings(userSettingsPath).serve?.channels).toEqual([
          'home-bot',
        ]);
        // Written to the workspace scope instead, the toggle is a silent no-op:
        // nothing reads that file in this layout.
        // ワークスペーススコープに書いてしまうと、起動トグルは何も起きない（silent no-op）: この構成ではそのファイルを誰も読まない。
        expect(readWorkspaceSettings()['serve']).not.toHaveProperty('channels');
      } finally {
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('removes a stale startup name from the user scope without touching the workspace file', async () => {
      // The missing-config branch writes only the resolved scope: with the
      // workspace collapsed onto the shared user file, the stale startup name
      // leaves the user file and the unread workspace file stays as it was.
      // 設定の無い名前を扱う分岐は、解決されたスコープだけに書き込む: ワークスペースが共有のユーザーファイルに
      // まとめられた構成では、古い起動名はユーザーファイルから消え、読まれないワークスペースファイルはそのまま残る。
      const workspaceBefore = fs.readFileSync(settingsPath, 'utf8');
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        serve: { channels: ['ghost'] },
      });
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        const next = await store.remove('ghost', {
          expectedRevision: store.snapshot().revision,
        });

        expect(next.startupNames).toEqual([]);
        expect(readUserSettings(userSettingsPath).serve?.channels).toEqual([]);
        expect(fs.readFileSync(settingsPath, 'utf8')).toBe(workspaceBefore);
      } finally {
        resetHomeEnvBootstrapForTesting();
      }
    });
  });

  // 【補足】数値の範囲制約（minimum / maximum / exclusiveMinimum）と enum の選択肢に関するテスト群。
  // 基本方針は「新しく入力・変更された値は厳密に検証するが、既に保存されている値を変更せずに送り返した場合は、
  // 後から追加・厳格化された制約に違反していても許容する」。エディタ UI は保存のたびに全フィールドを送り返すため、
  // この許容がないと古い設定を持つ利用者は無関係な項目すら編集できなくなる。
  // 各テストの `as never` は、テスト用プラグイン固有のフィールドを config の型チェックに通すための型の回避。
  describe('numeric bounds and unchanged stored values', () => {
    const baseConfig = {
      type: 'management-validation-test',
      clientId: 'client-id',
    };

    it('tolerates re-sending a stored number a newer bound would reject', async () => {
      // The editor re-sends stored values verbatim on every save. Declaring a
      // field must not block an unrelated edit to a channel whose stored value
      // the runtime already tolerates.
      // エディタは保存のたびに保存済みの値をそのまま送り返す。フィールドを（制約付きで）宣言したことによって、
      // 実行時には既に許容されている保存値を持つチャネルの、無関係な編集をブロックしてはならない。
      // 【補足】backoffSeconds は exclusiveMinimum: 0 なので 0 は本来不正だが、保存済みで変更なしなら許容され、retries の編集が通る。
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: {
              ...baseConfig,
              clientSecret: '$BOT_TOKEN',
              backoffSeconds: 0,
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, backoffSeconds: 0, retries: 4 } as never,
        secrets: {},
      });

      expect(next.channels['bounded']['backoffSeconds']).toBe(0);
      expect(next.channels['bounded']['retries']).toBe(4);
    });

    it('tolerates re-sending a stored enum a narrowed option list excludes', async () => {
      // A channel that narrows its own options (WeChat's group policy offers
      // only `disabled`) must not strand an unrelated edit for an operator who
      // configured a wider value in settings.json before the narrowing.
      // 自身の選択肢を狭めるチャネル（WeChat のグループポリシーは `disabled` しか提示しない）は、狭める前に
      // settings.json でより広い値を設定していた運用者の無関係な編集を、立ち往生させてはならない。
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: {
              ...baseConfig,
              clientSecret: '$BOT_TOKEN',
              mode: 'legacy',
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, mode: 'legacy', retries: 4 } as never,
        secrets: {},
      });

      expect(next.channels['bounded']['mode']).toBe('legacy');
      expect(next.channels['bounded']['retries']).toBe(4);
    });

    // 【補足】許容は「変更なし」の場合だけ。正しい値（safe）から選択肢外の値（legacy）へ変更するのは拒否する。
    it('still rejects an enum the operator changed to an unlisted value', async () => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, mode: 'safe' } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });

      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, mode: 'legacy' } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    });

    // 【補足】enum に文字列以外（数値 7）が入っている場合は、変更なしでも型違いとして拒否する。
    it('still rejects a non-string enum even when it is unchanged', async () => {
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: { ...baseConfig, clientSecret: '$BOT_TOKEN', mode: 7 },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, mode: 7 } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    });

    // 【補足】数値も同様に、正しい値（5）から不正な値（0）への変更は拒否する。
    it('still rejects a number the operator changed to an invalid value', async () => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, backoffSeconds: 5 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });

      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, backoffSeconds: 0 } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    });

    // 【補足】maximum: 10 は上限を含む（10 は可、11 は不可）ことを確認する。
    it('enforces a declared maximum', async () => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const revision = store.snapshot().revision;

      await expect(
        store.upsert('bounded', {
          expectedRevision: revision,
          config: { ...baseConfig, boundedSeconds: 11 } as never,
          secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, boundedSeconds: 10 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });
      expect(next.channels['bounded']['boundedSeconds']).toBe(10);
    });

    it('enforces a declared inclusive minimum, admitting the bound itself', async () => {
      // The daemon validates against the descriptor too, not just the editor.
      // A field that moved from exclusiveMinimum: -1 to minimum: 0 would lose
      // its floor here if this layer only knew the exclusive bound.
      // デーモンも（エディタだけでなく）フィールド記述子で検証する。exclusiveMinimum: -1 から minimum: 0 に
      // 変わったフィールドは、この層が排他的な下限しか知らなかったら、ここで下限を失ってしまう。
      // 【補足】minimum は下限を含む（0 は可）、-0.5 や -1 は不可。
      const store = new WorkspaceChannelSettingsStore(workspace);

      for (const value of [-0.5, -1]) {
        await expect(
          store.upsert('bounded', {
            expectedRevision: store.snapshot().revision,
            config: { ...baseConfig, inclusiveFloor: value } as never,
            secrets: {
              clientSecret: { operation: 'replace', value: 'secret' },
            },
          }),
        ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      }

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, inclusiveFloor: 0 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });
      expect(next.channels['bounded']['inclusiveFloor']).toBe(0);
    });

    it('tolerates re-sending a stored number above a newly declared maximum', async () => {
      // The minimum half alone would leave an operator storing 300000000
      // stranded on every unrelated edit once a ceiling is declared, which is
      // the regression the tolerance exists to prevent.
      // 下限側の許容だけだと、上限が宣言された時点で 300000000 を保存していた運用者は、無関係な編集のたびに
      // 立ち往生してしまう。これを防ぐことこそ、この許容が存在する理由である。
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: {
              ...baseConfig,
              clientSecret: '$BOT_TOKEN',
              boundedSeconds: 300,
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, boundedSeconds: 300, retries: 4 } as never,
        secrets: {},
      });

      expect(next.channels['bounded']['boundedSeconds']).toBe(300);
      expect(next.channels['bounded']['retries']).toBe(4);
    });

    it('applies the stricter of two declared lower bounds', async () => {
      // Both bounds may be declared, and the conjunction is what makes the
      // stricter one win. An exclusive-wins precedence would keep both keys in
      // use and start admitting 3 here, on the path that serves hand-edited
      // settings files and daemon API clients.
      // 両方の下限が宣言されることもあり、両条件の論理積（AND）をとることで厳しい方が勝つ。もし「排他的下限が優先」
      // という実装だと、両方のキーを使い続けたまま、ここで 3 を受け入れ始めてしまう（手で編集された設定ファイルと
      // デーモン API クライアントに対応する経路で）。
      // 【補足】stricterFloor は exclusiveMinimum: 0 かつ minimum: 5 なので、実質「5 以上」。3 と 0 は不可、5 は可。
      const store = new WorkspaceChannelSettingsStore(workspace);

      for (const value of [3, 0]) {
        await expect(
          store.upsert('bounded', {
            expectedRevision: store.snapshot().revision,
            config: { ...baseConfig, stricterFloor: value } as never,
            secrets: {
              clientSecret: { operation: 'replace', value: 'secret' },
            },
          }),
        ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      }

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, stricterFloor: 5 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });
      expect(next.channels['bounded']['stricterFloor']).toBe(5);

      // The mirror shape: an inclusive-wins precedence would survive the case
      // above and admit 5 here, where the exclusive bound is the stricter one.
      // 鏡像のケース: 「包含的下限が優先」という実装は上のケースを通過してしまうが、排他的下限の方が厳しい
      // ここでは 5 を受け入れてしまう。【補足】stricterExclusiveFloor は「5 より大きい」なので 5 は不可、6 は可。
      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, stricterExclusiveFloor: 5 } as never,
          secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });

      const mirrored = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, stricterExclusiveFloor: 6 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });
      expect(mirrored.channels['bounded']['stricterExclusiveFloor']).toBe(6);
    });

    it('tolerates re-sending a stored number below a newly declared minimum', async () => {
      // The forgiveness wraps the whole range, not just the exclusive bound and
      // the ceiling. Without it an operator whose settings file predates the
      // floor cannot edit that channel at all — the accept-then-fail mismatch
      // this change removes, reintroduced on the daemon path.
      // Descriptor layer only: this fixture plugin declares no validateConfig.
      // A plugin that re-checks the field still refuses the save — see the
      // plugin-hook case below.
      // この許容は範囲全体（排他的下限と上限だけでなく包含的下限も）に適用される。これがないと、下限が追加される
      // 前からの設定ファイルを持つ運用者は、そのチャネルを一切編集できなくなる — この変更で取り除いた
      // 「受け付けた後に失敗する」不整合が、デーモン側の経路で再発することになる。
      // これはフィールド記述子の層だけの話: このテスト用プラグインは validateConfig を宣言していない。
      // そのフィールドを再検査するプラグインでは保存は拒否される — 下のプラグインフックのケースを参照。
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: {
              ...baseConfig,
              clientSecret: '$BOT_TOKEN',
              inclusiveFloor: -0.5,
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, inclusiveFloor: -0.5, retries: 4 } as never,
        secrets: {},
      });
      expect(next.channels['bounded']['inclusiveFloor']).toBe(-0.5);
      expect(next.channels['bounded']['retries']).toBe(4);

      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, inclusiveFloor: -0.2 } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    });

    it('still refuses an unchanged below-floor value the plugin re-checks', async () => {
      // The forgiveness above is descriptor-layer only. GitHub's validateConfig
      // refuses a negative reserve unconditionally, so a hand-edited settings
      // file holding one passes both forgiveness layers and fails at the hook.
      // The plugin's own message, not the store's, is what proves the seam.
      // 上の許容はフィールド記述子の層だけのもの。GitHub の validateConfig は負の reserve を無条件に拒否するので、
      // 手で編集した設定ファイルにそれがあると、両方の許容層を通過した後でフックで失敗する。
      // （ストアではなく）プラグイン自身のメッセージが返ることが、この境目（seam）を証明する。
      // 【補足】ここでは GitHub 本体ではなく、同じ振る舞いを模したテスト用プラグイン plugin-rechecks-floor を登録している。
      registerPlugin({
        channelType: 'plugin-rechecks-floor',
        displayName: 'Plugin rechecks floor',
        management: {
          fields: [
            {
              key: 'reserve',
              label: 'Reserve',
              kind: 'number',
              minimum: 0,
            },
            { key: 'note', label: 'Note', kind: 'string' },
          ],
          validateConfig: (config: Record<string, unknown>) =>
            typeof config['reserve'] === 'number' && config['reserve'] < 0
              ? 'reserve must be a non-negative number.'
              : undefined,
        },
        createChannel() {
          throw new Error('not used');
        },
      } as unknown as ChannelPlugin);
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            rechecked: { type: 'plugin-rechecks-floor', reserve: -0.5 },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      await expect(
        store.upsert('rechecked', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'plugin-rechecks-floor',
            reserve: -0.5,
            note: 'an unrelated edit',
          } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: 'reserve must be a non-negative number.',
      });
    });
  });
});

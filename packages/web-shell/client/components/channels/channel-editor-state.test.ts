/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./channel-editor-state.ts（チャネル編集ダイアログの状態ロジック）の単体テスト。
// - createChannelEditorDraft（保存済み設定 → フォーム用下書き）、validateChannelEditorDraft（下書きの検証）、
//   buildChannelUpsertRequest（下書き → デーモン保存 API のリクエスト）の 3 段を中心に、往復（round-trip）で
//   設定が壊れない・勝手に広がらない（アクセス許可が意図せず拡大しない）ことを検証する。
// - UI 側の利用者は ./ChannelEditorDialog.tsx。デーモン側の保存処理・検証との整合性は channel-editor-parity.test.ts でも見ている。
// - 大きなテーマ: 送信専用（webhook）チャネル、出力モード・セッションスコープの既定値、DM / グループのアクセスポリシー、
//   シークレットの preserve / replace / clear、数値フィールドの下限、GitHub / GitLab（リポジトリ専用）と Email（DM 専用）の
//   特別扱い、リポジトリ単位の上書き設定（groups["owner/repo"]）、GitHub のポーリング間隔とリポジトリフィルター。
// - テスト内の「store」はデーモン側の設定ストア（settings.json への保存と検証）、「runtime」はチャネル実行時（ChannelBase 等）を指す。
import { describe, expect, it } from 'vitest';
import type {
  DaemonChannelInstanceSnapshot,
  DaemonChannelTypeDescriptor,
} from '@qwen-code/sdk/daemon';
import {
  buildChannelUpsertRequest,
  createChannelEditorDraft,
  GITHUB_RESERVED_URL_PATHS,
  invalidRepositoryGroupEntries,
  isRepoFilterActive,
  normalizeRepositoryFilterInput,
  repositoryAllowlistIds,
  retainedRepositorySettings,
  validateChannelEditorDraft,
} from './channel-editor-state';
import type {
  ChannelEditorDraft,
  ChannelGroupOverrideDraft,
} from './channel-editor-state';

// 【補足】DingTalk チャネルのフィールド定義（記述子）のテスト用最小版。kind は入力欄の種類
// （string / secret / enum / object など）、envResolvable は「$ENV_VAR 形式で環境変数から値を解決できる」の意味。
// object 種別（interactiveCards）はフォームでは編集せず、既存値をそのまま保持する対象。
const DINGTALK: DaemonChannelTypeDescriptor = {
  type: 'dingtalk',
  displayName: 'DingTalk',
  manageable: true,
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
      key: 'sessionScope',
      label: 'Session scope',
      kind: 'enum',
      required: true,
      default: 'user',
      options: [
        { value: 'user', label: 'Per user and chat' },
        { value: 'thread', label: 'Per thread' },
        { value: 'chat_thread', label: 'Per chat and thread' },
        { value: 'single', label: 'One shared session' },
      ],
    },
    {
      key: 'interactiveCards',
      label: 'Interactive Cards',
      kind: 'object',
      properties: [{ key: 'enabled', label: 'Enabled', kind: 'boolean' }],
    },
  ],
};

// 【補足】受信を行わない送信専用（outboundOnly）の webhook チャネル 3 種を describe.each で同じ観点から検証する。
// '%s' には種別名が入る。wecom-webhook だけは署名用シークレット（signingSecret）を持たない（signed=false）。
describe.each(['dingtalk-webhook', 'feishu-webhook', 'wecom-webhook'])(
  '%s outbound-only channel editing',
  (type) => {
    const signed = type !== 'wecom-webhook';
    const descriptor: DaemonChannelTypeDescriptor = {
      type,
      displayName: type,
      manageable: true,
      outboundOnly: true,
      fields: [
        {
          key: 'webhookUrl',
          label: 'Webhook URL',
          kind: 'secret',
          required: true,
        },
        ...(signed
          ? [
              {
                key: 'signingSecret',
                label: 'Signing secret',
                kind: 'secret' as const,
              },
            ]
          : []),
      ],
    };

    // 【補足】新規作成時、受信しないチャネルなので privatePolicy（DM の受け付けポリシー）を勝手に作らず ''（未設定）のままにし、
    // 検証エラー無しで config には type だけが入ることを確認する。未入力の任意シークレット signingSecret は clear 操作になる。
    it('validates and saves without inventing a receive policy', () => {
      const draft = createChannelEditorDraft(descriptor);
      draft.name = 'notices';
      draft.secrets.webhookUrl = {
        operation: 'replace',
        value: '$GROUP_WEBHOOK_URL',
      };
      expect(draft.privatePolicy).toBe('');
      expect(validateChannelEditorDraft(descriptor, draft, [])).toEqual({});
      expect(buildChannelUpsertRequest(descriptor, draft, '1')).toEqual({
        expectedRevision: '1',
        config: { type },
        secrets: {
          webhookUrl: { operation: 'replace', value: '$GROUP_WEBHOOK_URL' },
          ...(signed ? { signingSecret: { operation: 'clear' } } : {}),
        },
      });
    });

    // 【補足】編集時は保存済みシークレットを preserve（値はブラウザに返らないので「維持」という操作で送る）にすること、
    // 任意の signingSecret は clear してよいが、必須の webhookUrl を clear すると 'required' エラーになることを検証する。
    it('preserves required saved secrets but rejects clearing the endpoint', () => {
      const instance: DaemonChannelInstanceSnapshot = {
        name: 'notices',
        config: { type },
        secrets: {
          webhookUrl: { present: true, source: 'environment' },
          ...(signed
            ? { signingSecret: { present: true, source: 'literal' as const } }
            : {}),
        },
        startsWithServe: false,
        runtime: { state: 'stopped' },
      };
      const draft = createChannelEditorDraft(descriptor, instance);
      expect(
        validateChannelEditorDraft(descriptor, draft, [], instance),
      ).toEqual({});
      expect(
        buildChannelUpsertRequest(descriptor, draft, '1', instance).secrets,
      ).toEqual({
        webhookUrl: { operation: 'preserve' },
        ...(signed ? { signingSecret: { operation: 'preserve' } } : {}),
      });
      if (signed) {
        draft.secrets.signingSecret = { operation: 'clear' };
        expect(
          validateChannelEditorDraft(descriptor, draft, [], instance),
        ).toEqual({});
        expect(
          buildChannelUpsertRequest(descriptor, draft, '1', instance).secrets
            ?.signingSecret,
        ).toEqual({ operation: 'clear' });
      }
      draft.secrets.webhookUrl = { operation: 'clear' };
      expect(
        validateChannelEditorDraft(descriptor, draft, [], instance),
      ).toEqual({ webhookUrl: 'required' });
    });
  },
);

// 【補足】DM（privatePolicy / allowedUsers）とグループ（groupPolicy）のアクセス制御フィールドを持つ DingTalk 記述子。
// 実際のデーモンはレジストリがこれらのフィールドを管理可能なチャネルに注入する。
const DINGTALK_WITH_ACCESS: DaemonChannelTypeDescriptor = {
  ...DINGTALK,
  fields: [
    ...DINGTALK.fields,
    {
      key: 'privatePolicy',
      label: 'Private Policy',
      kind: 'enum',
      required: true,
      default: 'pairing',
      options: [
        { value: 'disabled', label: 'Disabled' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'open', label: 'Open' },
      ],
    },
    {
      key: 'allowedUsers',
      label: 'Allowed Users',
      kind: 'string-list',
    },
    {
      key: 'groupPolicy',
      label: 'Group Policy',
      kind: 'enum',
      required: true,
      default: 'disabled',
      options: [
        { value: 'disabled', label: 'Disabled' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'open', label: 'Open' },
      ],
    },
  ],
};

// 【補足】出力モード（outputMode: タスク単位 / 応答単位 / ターン単位で返信をまとめる）を持つ DingTalk 記述子。
const DINGTALK_WITH_OUTPUT: DaemonChannelTypeDescriptor = {
  ...DINGTALK,
  fields: [
    ...DINGTALK.fields,
    {
      key: 'outputMode',
      label: 'Output Mode',
      kind: 'enum',
      default: 'per_turn',
      options: [
        { value: 'per_task', label: 'Per task' },
        { value: 'per_response', label: 'Per response' },
        { value: 'per_turn', label: 'Per turn (default)' },
      ],
    },
  ],
};

// 【補足】保存済みチャネルインスタンスのスナップショット（デーモンが返す編集前の状態）。テストごとに新しいオブジェクトを
// 返す関数にしているのは、テストがこれを書き換えても他のテストに影響しないようにするため。
// model や interactiveCards はフォームに出ない「隠れた設定」で、保存時に失われないことを検証するために入れている。
function configuredInstance(): DaemonChannelInstanceSnapshot {
  return {
    name: 'release-bot',
    config: {
      type: 'dingtalk',
      clientId: 'stored-id',
      privatePolicy: 'open',
      sessionScope: 'thread',
      model: 'qwen3-coder-plus',
      interactiveCards: {
        enabled: true,
        statusCard: { enabled: true },
      },
    },
    secrets: {
      clientSecret: { present: true, source: 'environment' },
    },
    startsWithServe: false,
    runtime: { state: 'stopped' },
  };
}

// 【補足】チャネル編集状態の基本的な振る舞い（既定値・往復保存・シークレット・数値検証など）をまとめたテスト群。
describe('Channel editor state', () => {
  // 【補足】outputMode が未設定なら、新規（editing=false）でも編集（editing=true）でも既定値 'per_turn' を選び、保存時にも書き込むこと。
  it.each([false, true])(
    'selects the per-turn default for an unconfigured output mode (editing=%s)',
    (editing) => {
      const instance = editing ? configuredInstance() : undefined;
      const draft = createChannelEditorDraft(DINGTALK_WITH_OUTPUT, instance);

      expect(draft.values.outputMode).toBe('per_turn');
      expect(
        buildChannelUpsertRequest(
          DINGTALK_WITH_OUTPUT,
          draft,
          'revision-output',
          instance,
        ).config.outputMode,
      ).toBe('per_turn');
    },
  );

  // 【補足】明示的に設定済みの outputMode は、どの値でも下書き・保存リクエストでそのまま保持されること。
  it.each(['per_task', 'per_response', 'per_turn'])(
    'preserves explicitly configured output mode %s',
    (outputMode) => {
      const instance = configuredInstance();
      instance.config.outputMode = outputMode;
      const draft = createChannelEditorDraft(DINGTALK_WITH_OUTPUT, instance);

      expect(draft.values.outputMode).toBe(outputMode);
      expect(
        buildChannelUpsertRequest(
          DINGTALK_WITH_OUTPUT,
          draft,
          'revision-output',
          instance,
        ).config.outputMode,
      ).toBe(outputMode);
    },
  );

  // 【補足】記述子に outputMode フィールドが無いチャネルでは、下書きにも保存設定にも outputMode を足さないこと。
  it('does not add output mode to descriptors that do not support it', () => {
    const instance = configuredInstance();
    const draft = createChannelEditorDraft(DINGTALK, instance);

    expect(draft.values).not.toHaveProperty('outputMode');
    expect(
      buildChannelUpsertRequest(DINGTALK, draft, 'revision-output', instance)
        .config,
    ).not.toHaveProperty('outputMode');
  });

  // 【補足】outputMode だけが特別に既定値を補われる。他の任意 enum（customMode）は既定値 'safe' があっても編集時は
  // ''（未設定）のままにし、保存設定にも書き込まないこと（ランタイム側の既定値を固定化しないため）。
  it('keeps unrelated optional enums unset when editing', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK_WITH_OUTPUT,
      fields: [
        ...DINGTALK_WITH_OUTPUT.fields,
        {
          key: 'customMode',
          label: 'Custom Mode',
          kind: 'enum',
          default: 'safe',
          options: [{ value: 'safe', label: 'Safe' }],
        },
      ],
    };
    const instance = configuredInstance();
    const draft = createChannelEditorDraft(descriptor, instance);

    expect(draft.values.outputMode).toBe('per_turn');
    expect(draft.values.customMode).toBe('');
    expect(
      buildChannelUpsertRequest(descriptor, draft, 'revision-output', instance)
        .config,
    ).not.toHaveProperty('customMode');
  });

  it.each([
    // 【補足】旧形式の設定からの DM ポリシーの読み取りを検証する。[旧設定, 期待される privatePolicy] の組:
    // - 何も無ければ安全側の 'allowlist'
    // - 旧キー senderPolicy があればそれを使う
    // - dmPolicy: 'disabled' は senderPolicy より優先
    // - 新キー privatePolicy があれば最優先
    // 保存時は旧キー（senderPolicy / dmPolicy）も削除せず残すことを toMatchObject で確認する。
    // '%j' はテスト名に引数を JSON として埋め込む書式。
    [{}, 'allowlist'],
    [{ senderPolicy: 'pairing' }, 'pairing'],
    [{ senderPolicy: 'open', dmPolicy: 'disabled' }, 'disabled'],
    [
      {
        privatePolicy: 'open',
        senderPolicy: 'allowlist',
        dmPolicy: 'disabled',
      },
      'open',
    ],
  ])(
    'reads private access from %j and preserves deprecated keys on save',
    (legacy, expected) => {
      const instance = configuredInstance();
      instance.config = { type: 'dingtalk', ...legacy };
      const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);
      expect(draft.values.privatePolicy).toBe(expected);
      expect(createChannelEditorDraft(DINGTALK, instance).privatePolicy).toBe(
        expected,
      );
      const request = buildChannelUpsertRequest(
        DINGTALK_WITH_ACCESS,
        draft,
        'revision-1',
        instance,
      );
      expect(request.config).toMatchObject({
        ...legacy,
        privatePolicy: expected,
      });
    },
  );

  // 【補足】新規作成で、入力値・既定値（sessionScope 'user'、privatePolicy 'pairing'）とシークレットの replace 操作から
  // 保存リクエスト全体が正しく組み立てられることを検証する。expectedRevision は楽観的排他制御（optimistic locking）用のリビジョン。
  it('builds a new typed configuration with an explicit secret replacement', () => {
    const draft = createChannelEditorDraft(DINGTALK);
    draft.name = 'release-bot';
    draft.values.clientId = 'ding-client-id';
    draft.secrets.clientSecret = {
      operation: 'replace',
      value: 'ding-client-secret',
    };

    expect(buildChannelUpsertRequest(DINGTALK, draft, 'revision-1')).toEqual({
      expectedRevision: 'revision-1',
      config: {
        type: 'dingtalk',
        clientId: 'ding-client-id',
        sessionScope: 'user',
        privatePolicy: 'pairing',
      },
      secrets: {
        clientSecret: {
          operation: 'replace',
          value: 'ding-client-secret',
        },
      },
    });
  });

  // 【補足】編集時、フォームに出ない設定（model、interactiveCards の入れ子など）と保存済みシークレットが失われないこと。
  it('preserves hidden public settings and stored secrets when editing', () => {
    const instance = configuredInstance();
    const draft = createChannelEditorDraft(DINGTALK, instance);
    draft.values.clientId = 'updated-id';

    expect(
      buildChannelUpsertRequest(DINGTALK, draft, 'revision-2', instance),
    ).toEqual({
      expectedRevision: 'revision-2',
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        privatePolicy: 'open',
        sessionScope: 'thread',
        model: 'qwen3-coder-plus',
        interactiveCards: {
          enabled: true,
          statusCard: { enabled: true },
        },
      },
      secrets: {
        clientSecret: { operation: 'preserve' },
      },
    });
  });

  // 【補足】カンマ区切りの入力文字列が、ランタイムの設定形式（allowedUsers は文字列配列、許可グループは groups の
  // キー）に変換されることを検証する。`as ReturnType<...> & { allowedGroupIds?: string }` は下書き型に任意プロパティを
  // 足すための交差型（intersection type）キャスト。
  it('serializes sender and group allowlists in the runtime config shapes', () => {
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS) as ReturnType<
      typeof createChannelEditorDraft
    > & { allowedGroupIds?: string };
    draft.name = 'release-bot';
    draft.values.clientId = 'ding-client-id';
    draft.values.privatePolicy = 'allowlist';
    draft.values.allowedUsers = 'staff-a, staff-b';
    draft.values.groupPolicy = 'allowlist';
    draft.values.sessionScope = 'chat_thread';
    draft.allowedGroupIds = 'group-a, group-b';
    draft.secrets.clientSecret = {
      operation: 'replace',
      value: 'ding-client-secret',
    };

    expect(
      buildChannelUpsertRequest(DINGTALK_WITH_ACCESS, draft, 'revision-access')
        .config,
    ).toEqual({
      type: 'dingtalk',
      clientId: 'ding-client-id',
      privatePolicy: 'allowlist',
      allowedUsers: ['staff-a', 'staff-b'],
      groupPolicy: 'allowlist',
      sessionScope: 'chat_thread',
      groups: {
        'group-a': {},
        'group-b': {},
      },
    });
  });

  // 【補足】非推奨の sessionScope 'thread' も、既存インスタンスの保存値ならそのまま保持すること（勝手に書き換えない）。
  it('preserves the deprecated thread scope when editing', () => {
    const instance = configuredInstance();

    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);

    expect(draft.values.sessionScope).toBe('thread');
    expect(
      buildChannelUpsertRequest(
        DINGTALK_WITH_ACCESS,
        draft,
        'revision-session-scope',
        instance,
      ).config.sessionScope,
    ).toBe('thread');
  });

  // 【補足】新規作成時は、プラグインの既定値が旧 'thread' でも後継の 'chat_thread' を選ぶこと。
  it('uses chat_thread for a new Channel whose plugin default is legacy thread', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: DINGTALK.fields.map((field) =>
        field.key === 'sessionScope' ? { ...field, default: 'thread' } : field,
      ),
    };

    const draft = createChannelEditorDraft(descriptor);

    expect(draft.values.sessionScope).toBe('chat_thread');
  });

  // 【補足】選択肢に chat_thread が無いプラグインでは、画面に存在する選択肢（'user'）を選ぶこと。
  it('uses a visible scope for a new Channel without chat_thread support', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: DINGTALK.fields.map((field) =>
        field.key === 'sessionScope'
          ? {
              ...field,
              default: 'thread',
              options: field.options?.filter(
                (option) => option.value !== 'chat_thread',
              ),
            }
          : field,
      ),
    };

    const draft = createChannelEditorDraft(descriptor);

    expect(draft.values.sessionScope).toBe('user');
  });

  // 【補足】既存インスタンスに sessionScope が無く、プラグインの既定値 'thread' を継承して動いている場合は、
  // 編集時も 'thread' を保持して保存すること（実際の動作を変えないため）。
  it('preserves an inherited legacy thread default when editing', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: DINGTALK.fields.map((field) =>
        field.key === 'sessionScope' ? { ...field, default: 'thread' } : field,
      ),
    };
    const instance = configuredInstance();
    delete instance.config.sessionScope;

    const draft = createChannelEditorDraft(descriptor, instance);

    expect(draft.values.sessionScope).toBe('thread');
    expect(
      buildChannelUpsertRequest(
        descriptor,
        draft,
        'revision-session-scope',
        instance,
      ).config.sessionScope,
    ).toBe('thread');
  });

  // 【補足】sessionScope の既定値を 'chat_thread' にした記述子を作るヘルパー（multiSession 関連のテストで使う）。
  const chatThreadDefaultDescriptor = (): DaemonChannelTypeDescriptor => ({
    ...DINGTALK,
    fields: DINGTALK.fields.map((field) =>
      field.key === 'sessionScope'
        ? { ...field, default: 'chat_thread' }
        : field,
    ),
  });

  // 【補足】以下の multiSession 関連テスト: multiSession（1 チャネルで複数セッション）を有効にしたチャネルは
  // スコープ 'user' でしか動かないため、未設定なら 'user' を事前入力すること、明示値は書き換えないことを検証する。
  it('pre-fills user for a multiSession instance whose plugin default is non-user', () => {
    const descriptor = chatThreadDefaultDescriptor();
    const instance = configuredInstance();
    instance.config.multiSession = true;
    delete instance.config.sessionScope;

    const draft = createChannelEditorDraft(descriptor, instance);

    // A multiSession channel only runs scope 'user'; submitting the plugin's
    // 'chat_thread' default would make the store reject every save.
    // 日本語: multiSession のチャネルはスコープ 'user' でしか動かない。プラグインの既定値 'chat_thread' を送ると、
    // ストアが毎回の保存を拒否してしまう。
    expect(draft.values.sessionScope).toBe('user');
    expect(
      buildChannelUpsertRequest(
        descriptor,
        draft,
        'revision-multi-session',
        instance,
      ).config.sessionScope,
    ).toBe('user');
  });

  // 【補足】multiSession でなければ、プラグインの既定値 'chat_thread' をそのまま使うこと（'user' への補正は multiSession 限定）。
  it('preserves a non-user default for an instance without multiSession', () => {
    const descriptor = chatThreadDefaultDescriptor();
    const instance = configuredInstance();
    delete instance.config.sessionScope;

    const draft = createChannelEditorDraft(descriptor, instance);

    expect(draft.values.sessionScope).toBe('chat_thread');
  });

  it('pre-fills user for a multiSession instance whose plugin default is legacy thread', () => {
    // The legacy `field.default === 'thread'` branch below returns 'thread'
    // for an existing instance, which the store rejects for multiSession —
    // this is the QQ plugin's own shape.
    // 日本語: 旧来の `field.default === 'thread'` 分岐（実装側）は既存インスタンスに対して 'thread' を返すが、
    // multiSession ではストアがそれを拒否する — これは QQ プラグイン自身の形である。
    // 【補足】そのため、この分岐よりも multiSession の 'user' 補正が優先されることを確認する。
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: DINGTALK.fields.map((field) =>
        field.key === 'sessionScope' ? { ...field, default: 'thread' } : field,
      ),
    };
    const instance = configuredInstance();
    instance.config.multiSession = true;
    delete instance.config.sessionScope;

    const draft = createChannelEditorDraft(descriptor, instance);

    expect(draft.values.sessionScope).toBe('user');
    expect(
      buildChannelUpsertRequest(
        descriptor,
        draft,
        'revision-multi-session-thread',
        instance,
      ).config.sessionScope,
    ).toBe('user');
  });

  // 【補足】sessionScope に既定値が無いプラグインでも、multiSession なら 'user' を事前入力すること。
  it('pre-fills user for a multiSession instance whose sessionScope field has no default', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: DINGTALK.fields.map((field) =>
        field.key === 'sessionScope' ? { ...field, default: undefined } : field,
      ),
    };
    const instance = configuredInstance();
    instance.config.multiSession = true;
    delete instance.config.sessionScope;

    const draft = createChannelEditorDraft(descriptor, instance);

    expect(draft.values.sessionScope).toBe('user');
  });

  it('keeps an explicit non-user scope so the store still rejects it', () => {
    const descriptor = chatThreadDefaultDescriptor();
    const instance = configuredInstance();
    instance.config.multiSession = true;
    instance.config.sessionScope = 'chat_thread';

    const draft = createChannelEditorDraft(descriptor, instance);

    // Not pre-fill: the stored value is explicit, so the editor must not
    // silently rewrite it; the store's compatibility check rejects the save.
    // 日本語: 事前入力はしない。保存値は明示的に指定されたものなので、エディターがそれを黙って書き換えてはならない。
    // 保存はストアの互換性チェックが拒否する（利用者にエラーとして見せる）。
    expect(draft.values.sessionScope).toBe('chat_thread');
  });

  // 【補足】ポリシーが無い旧インスタンスの編集では、安全側の既定値（DM は 'allowlist'、グループは記述子既定の 'disabled'）
  // で埋め、そのまま検証エラー無しで保存できること。
  it('fills safe policy defaults when editing a legacy instance', () => {
    const instance = configuredInstance();
    delete instance.config.privatePolicy;

    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);

    expect(draft.values.privatePolicy).toBe('allowlist');
    expect(draft.values.groupPolicy).toBe('disabled');
    expect(validateChannelEditorDraft(DINGTALK_WITH_ACCESS, draft, [])).toEqual(
      {},
    );
  });

  // 【補足】グループ許可リストの入力欄（allowedGroupIds、カンマ区切り）を書き換えたとき、ワイルドカード '*' の設定と、
  // 残したグループ（group-a）の個別設定は保持され、外したグループ（group-removed）は削除、新規グループは空の {} で追加されること。
  it('changes group allowlist membership without losing wildcard or retained group settings', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      ...configuredInstance(),
      config: {
        ...configuredInstance().config,
        privatePolicy: 'allowlist',
        allowedUsers: ['staff-a'],
        groupPolicy: 'allowlist',
        groups: {
          '*': { requireMention: false },
          'group-a': { dispatchMode: 'collect' },
          'group-removed': { requireMention: true },
        },
      },
    };
    const draft = createChannelEditorDraft(
      DINGTALK_WITH_ACCESS,
      instance,
    ) as ReturnType<typeof createChannelEditorDraft> & {
      allowedGroupIds?: string;
    };

    expect(draft.allowedGroupIds).toBe('group-a, group-removed');
    draft.allowedGroupIds = 'group-a, group-new';

    expect(
      buildChannelUpsertRequest(
        DINGTALK_WITH_ACCESS,
        draft,
        'revision-groups',
        instance,
      ).config.groups,
    ).toEqual({
      '*': { requireMention: false },
      'group-a': { dispatchMode: 'collect' },
      'group-new': {},
    });
  });

  // 【補足】グループ内の発言者ポリシー（groups["*"].senders）が未設定なら、下書きは ''、保存時も書き足さないこと。
  it('leaves an unset group senders default out of the saved config', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      ...configuredInstance(),
      config: {
        ...configuredInstance().config,
        groupPolicy: 'open',
        groups: { '*': { requireMention: false } },
      },
    };
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);

    expect(draft.groupSenders).toBe('');
    expect(
      buildChannelUpsertRequest(
        DINGTALK_WITH_ACCESS,
        draft,
        'revision-senders',
        instance,
      ).config.groups,
    ).toEqual({ '*': { requireMention: false } });
  });

  // 【補足】発言者ポリシーとメンバーを選ぶと groups["*"] の既存設定（requireMention）の横に書き込まれ、
  // メンバーは重複除去（'alice' が 1 つになる）され、他のグループ（ops）の設定は触られないこと。
  it('writes the chosen group senders into groups["*"] beside its other settings', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      ...configuredInstance(),
      config: {
        ...configuredInstance().config,
        groupPolicy: 'open',
        groups: {
          '*': { requireMention: false },
          ops: { senders: 'open' },
        },
      },
    };
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);
    draft.groupSenders = 'allowlist';
    draft.groupAllowedUsers = 'alice, bob, alice';

    expect(
      buildChannelUpsertRequest(
        DINGTALK_WITH_ACCESS,
        draft,
        'revision-senders',
        instance,
      ).config.groups,
    ).toEqual({
      '*': {
        requireMention: false,
        senders: 'allowlist',
        allowedUsers: ['alice', 'bob'],
      },
      ops: { senders: 'open' },
    });
  });

  // 【補足】保存済みの senders / allowedUsers を読み込み、何も変えずに保存すると同じ形に戻ること（往復の不変性）。
  it('round-trips configured group senders and their member list', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      ...configuredInstance(),
      config: {
        ...configuredInstance().config,
        groupPolicy: 'open',
        groups: { '*': { senders: 'allowlist', allowedUsers: ['alice'] } },
      },
    };
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);

    expect(draft.groupSenders).toBe('allowlist');
    expect(draft.groupAllowedUsers).toBe('alice');
    expect(
      buildChannelUpsertRequest(
        DINGTALK_WITH_ACCESS,
        draft,
        'revision-senders',
        instance,
      ).config.groups,
    ).toEqual({ '*': { senders: 'allowlist', allowedUsers: ['alice'] } });
  });

  // 【補足】明示的な空配列 []（誰も許可しない）を、未設定（= 既定へのフォールバックで範囲が広がりうる）に変えてしまわないこと。
  // 入力欄は '' と表示されるが、保存時は [] のまま。値を入れれば ['admin'] になる。
  it('keeps an explicitly empty list instead of widening it to unset', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK_WITH_ACCESS,
      fields: [
        ...DINGTALK_WITH_ACCESS.fields,
        { key: 'operators', label: 'Session Operators', kind: 'string-list' },
      ],
    };
    const instance: DaemonChannelInstanceSnapshot = {
      ...configuredInstance(),
      config: { ...configuredInstance().config, operators: [] },
    };
    const draft = createChannelEditorDraft(descriptor, instance);

    expect(draft.values.operators).toBe('');
    expect(
      buildChannelUpsertRequest(descriptor, draft, 'revision-ops', instance)
        .config.operators,
    ).toEqual([]);

    draft.values.operators = 'admin';
    expect(
      buildChannelUpsertRequest(descriptor, draft, 'revision-ops', instance)
        .config.operators,
    ).toEqual(['admin']);
  });

  // 【補足】'__proto__' のようなキーはオブジェクトのプロトタイプ汚染（prototype pollution）につながるため、
  // グループ ID として検証段階で 'invalidGroupId' として拒否すること。
  it('rejects unsafe group allowlist keys before building the request', () => {
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS);
    draft.name = 'release-bot';
    draft.values.clientId = 'ding-client-id';
    draft.values.privatePolicy = 'allowlist';
    draft.values.groupPolicy = 'allowlist';
    draft.allowedGroupIds = '__proto__';
    draft.secrets.clientSecret = {
      operation: 'replace',
      value: 'ding-client-secret',
    };

    expect(
      validateChannelEditorDraft(DINGTALK_WITH_ACCESS, draft, []),
    ).toMatchObject({ allowedGroupIds: 'invalidGroupId' });
  });

  // 【補足】グループポリシーが allowlist 以外（open）のときは許可リスト欄は非表示なので、そこに残った値は検証も保存もしないこと。
  it('ignores a hidden group allowlist outside allowlist policy', () => {
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS);
    draft.name = 'release-bot';
    draft.values.clientId = 'ding-client-id';
    draft.values.privatePolicy = 'allowlist';
    draft.values.groupPolicy = 'open';
    draft.allowedGroupIds = '__proto__';
    draft.secrets.clientSecret = {
      operation: 'replace',
      value: 'ding-client-secret',
    };

    expect(validateChannelEditorDraft(DINGTALK_WITH_ACCESS, draft, [])).toEqual(
      {},
    );
    expect(
      buildChannelUpsertRequest(DINGTALK_WITH_ACCESS, draft, 'revision-open')
        .config,
    ).not.toHaveProperty('groups');
  });

  // 【補足】allowlist から open に切り替えると、「許可リストへの所属」だけを表す空エントリ（group-a: {}）は削除されるが、
  // 挙動に関わる設定（requireMention、dispatchMode 等）を持つエントリは保持されること。
  it('removes allowlist-only groups but keeps behavior settings when leaving allowlist', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      ...configuredInstance(),
      config: {
        ...configuredInstance().config,
        groupPolicy: 'allowlist',
        groups: {
          '*': { requireMention: false },
          'group-a': {},
          'group-b': { requireMention: true },
          'group-c': { dispatchMode: 'collect', groupHistoryLimit: 25 },
        },
      },
    };
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);
    draft.values.groupPolicy = 'open';

    expect(
      buildChannelUpsertRequest(
        DINGTALK_WITH_ACCESS,
        draft,
        'revision-open',
        instance,
      ).config.groups,
    ).toEqual({
      '*': { requireMention: false },
      'group-b': { requireMention: true },
      'group-c': { dispatchMode: 'collect', groupHistoryLimit: 25 },
    });
  });

  // 【補足】allowlist 以外のポリシー（pairing）のまま無関係な項目だけを編集した場合、groups はそのまま保持されること。
  it('preserves stored group settings for an unchanged non-allowlist policy', () => {
    const groups = {
      '*': { requireMention: false },
      'group-a': { dispatchMode: 'collect', groupHistoryLimit: 25 },
    };
    const instance: DaemonChannelInstanceSnapshot = {
      ...configuredInstance(),
      config: {
        ...configuredInstance().config,
        groupPolicy: 'pairing',
        groups,
      },
    };
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);
    draft.values.clientId = 'updated-id';

    expect(
      buildChannelUpsertRequest(
        DINGTALK_WITH_ACCESS,
        draft,
        'revision-pairing',
        instance,
      ).config.groups,
    ).toEqual(groups);
  });

  // 【補足】sessionScope が無い旧インスタンスでは、実際に有効な既定値（記述子の default 'user'）を表示すること。
  it('shows the effective scope default for a legacy instance', () => {
    const instance = configuredInstance();
    delete instance.config.sessionScope;

    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);

    expect(draft.values.sessionScope).toBe('user');
  });

  // 【補足】保存済みシークレットを明示的に削除（clear 操作）できること。
  it('supports explicitly clearing a stored secret', () => {
    const instance = configuredInstance();
    const draft = createChannelEditorDraft(DINGTALK, instance);
    draft.secrets.clientSecret = { operation: 'clear' };

    expect(
      buildChannelUpsertRequest(DINGTALK, draft, 'revision-3', instance)
        .secrets,
    ).toEqual({
      clientSecret: { operation: 'clear' },
    });
  });

  // 【補足】シークレットの値は trim（前後空白の除去）しないこと。空白も値の一部である可能性があるため、改変せずそのまま送る。
  it('does not change whitespace in a replacement secret', () => {
    const draft = createChannelEditorDraft(DINGTALK);
    draft.name = 'release-bot';
    draft.values.clientId = 'ding-client-id';
    draft.secrets.clientSecret = {
      operation: 'replace',
      value: '  exact-secret  ',
    };

    expect(
      buildChannelUpsertRequest(DINGTALK, draft, 'revision-4').secrets,
    ).toEqual({
      clientSecret: {
        operation: 'replace',
        value: '  exact-secret  ',
      },
    });
  });

  // 【補足】空白だけの置換値を「削除（clear）」と解釈して必須シークレットを消してしまわないこと（replace のまま送る）。
  it('does not clear a required secret from a blank replacement', () => {
    const draft = createChannelEditorDraft(DINGTALK);
    draft.name = 'release-bot';
    draft.values.clientId = 'ding-client-id';
    draft.secrets.clientSecret = { operation: 'replace', value: ' ' };

    expect(
      buildChannelUpsertRequest(DINGTALK, draft, 'revision-5').secrets,
    ).toEqual({
      clientSecret: { operation: 'replace', value: ' ' },
    });
  });

  // 【補足】新規作成時の検証: 名前の重複（第 3 引数は既存チャネル名の一覧）、必須項目の未入力、必須シークレットの未入力、
  // DM ポリシー未選択がそれぞれのエラーコードで報告されること。
  it('requires a unique name, required fields, a replacement secret, and an access policy', () => {
    const draft = createChannelEditorDraft(DINGTALK);
    draft.name = 'existing';
    draft.privatePolicy = '';

    expect(validateChannelEditorDraft(DINGTALK, draft, ['existing'])).toEqual({
      name: 'duplicate',
      clientId: 'required',
      clientSecret: 'required',
      privatePolicy: 'policy',
    });
  });

  // 【補足】object 種別のフィールドはフォームで扱わないので、下書きの values に含めないこと。
  it('keeps object fields out of the editor draft', () => {
    const draft = createChannelEditorDraft(DINGTALK, configuredInstance());
    expect(draft.values).not.toHaveProperty('interactiveCards');
  });

  // 【補足】object 種別は required でも検証対象外にすること（入力欄が無いのに 'required' を出すと保存できなくなる）。
  // `as unknown as ...['fields']` は型定義上許されない組み合わせ（object + required）をテストのために押し通すキャスト。
  it('ignores object fields during validation even when marked required', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'interactiveCards',
          label: 'Interactive Cards',
          kind: 'object',
          required: true,
        },
      ] as unknown as DaemonChannelTypeDescriptor['fields'],
    };

    const draft = createChannelEditorDraft(descriptor);
    draft.name = 'example';
    draft.values.interactiveCards = '';

    expect(validateChannelEditorDraft(descriptor, draft, [])).toEqual({});
  });

  // 【補足】数値フィールドの exclusiveMinimum（その値ちょうどは不可の下限）で 0 が 'outOfRange' になり、正の値は通ること。
  it('rejects number values at or below the exclusive minimum', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'timeoutMs',
          label: 'Timeout (ms)',
          kind: 'number',
          exclusiveMinimum: 0,
        },
      ],
    };

    const invalid = createChannelEditorDraft(descriptor);
    invalid.name = 'example';
    invalid.values.timeoutMs = '0';
    expect(validateChannelEditorDraft(descriptor, invalid, [])).toEqual({
      timeoutMs: 'outOfRange',
    });

    const valid = createChannelEditorDraft(descriptor);
    valid.name = 'example';
    valid.values.timeoutMs = '270000';
    expect(validateChannelEditorDraft(descriptor, valid, [])).toEqual({});
  });

  it('rejects values below an inclusive minimum but admits the bound itself', () => {
    // The gap this closes: a field whose real floor is 0 could only say
    // exclusiveMinimum: -1, which admits (-1, 0). The editor accepted -0.5 and
    // the adapter refused it at save, so the operator learned the constraint
    // only after pressing Save.
    // 日本語: このテストが塞ぐ穴: 実際の下限が 0 のフィールドは、以前は exclusiveMinimum: -1 としか表現できず、
    // (-1, 0) の範囲を許してしまっていた。エディターは -0.5 を受け入れ、保存時にアダプターが拒否したため、
    // 運用者は Save を押した後で初めて制約を知ることになった。
    // 【補足】inclusive な minimum（その値ちょうどは可）と maximum の両方を検証する。
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'reserve',
          label: 'Reserve',
          kind: 'number',
          minimum: 0,
          maximum: 5000,
        },
      ],
    };

    for (const value of ['-0.5', '-1', '-0.0001']) {
      const draft = createChannelEditorDraft(descriptor);
      draft.name = 'example';
      draft.values.reserve = value;
      expect(validateChannelEditorDraft(descriptor, draft, [])).toEqual({
        reserve: 'outOfRange',
      });
    }

    // 0 is the point of the inclusive bound — it disables the gate.
    // 日本語: 0 を許すことこそ inclusive な下限の目的である — 0 はそのゲート（機能）を無効にする値。
    for (const value of ['0', '200', '200.5', '5000']) {
      const draft = createChannelEditorDraft(descriptor);
      draft.name = 'example';
      draft.values.reserve = value;
      expect(validateChannelEditorDraft(descriptor, draft, [])).toEqual({});
    }
  });

  // 【補足】exclusiveMinimum と minimum が両方ある場合は、より厳しい方の下限が適用されること。
  it('applies the stricter floor when both lower bounds are declared', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'reserve',
          label: 'Reserve',
          kind: 'number',
          exclusiveMinimum: 0,
          minimum: -1,
        },
      ],
    };

    // exclusiveMinimum: 0 is stricter than minimum: -1, so 0 stays refused.
    // 日本語: exclusiveMinimum: 0 は minimum: -1 より厳しいので、0 は拒否されたままになる。
    const draft = createChannelEditorDraft(descriptor);
    draft.name = 'example';
    draft.values.reserve = '0';
    expect(validateChannelEditorDraft(descriptor, draft, [])).toEqual({
      reserve: 'outOfRange',
    });

    const valid = createChannelEditorDraft(descriptor);
    valid.name = 'example';
    valid.values.reserve = '1';
    expect(validateChannelEditorDraft(descriptor, valid, [])).toEqual({});
  });

  it('does not strand an edit over a stored value below a newly declared floor', () => {
    // The store forgives an unchanged stored number for the whole range, so the
    // editor has to forgive the inclusive bound too. Otherwise a channel whose
    // settings file predates the floor cannot be edited at all.
    // 日本語: ストアは「変更されていない保存済みの数値」を範囲全体について大目に見るので、エディターも inclusive な下限について
    // 同様に見逃す必要がある。そうしないと、下限が宣言される前から settings ファイルにある値を持つチャネルは、一切編集できなくなる。
    // 【補足】保存値 -0.5 のままなら検証を通すが、利用者が新たに範囲外の値（-0.2）を入力した場合は拒否することを確認する。
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'reserve',
          label: 'Reserve',
          kind: 'number',
          minimum: 0,
          maximum: 5000,
        },
      ],
    };
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'example',
      config: { type: 'example', reserve: -0.5 },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(descriptor, instance);
    draft.name = 'example';
    expect(draft.values.reserve).toBe('-0.5');

    expect(validateChannelEditorDraft(descriptor, draft, [], instance)).toEqual(
      {},
    );

    draft.values.reserve = '-0.2';
    expect(validateChannelEditorDraft(descriptor, draft, [], instance)).toEqual(
      { reserve: 'outOfRange' },
    );
  });

  // 【補足】空白だけの数値入力は「不正値」ではなく「未入力」として扱い、保存設定にもキーを書かないこと。
  it('treats a whitespace-only number draft as empty instead of invalid', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'timeoutMs',
          label: 'Timeout (ms)',
          kind: 'number',
          exclusiveMinimum: 0,
        },
      ],
    };

    const draft = createChannelEditorDraft(descriptor);
    draft.name = 'example';
    draft.values.timeoutMs = '   ';

    expect(validateChannelEditorDraft(descriptor, draft, [])).toEqual({});
    expect(
      buildChannelUpsertRequest(descriptor, draft, 'revision-1').config,
    ).toEqual({ type: 'example', privatePolicy: 'pairing' });
  });

  // 【補足】数値として解釈できない入力は 'number' エラーになること。
  it('rejects a non-numeric value for a number field', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'port',
          label: 'Port',
          kind: 'number',
          required: false,
        },
      ],
    };
    const draft = createChannelEditorDraft(descriptor);
    draft.name = 'example';
    draft.values.port = 'not-a-number';

    expect(validateChannelEditorDraft(descriptor, draft, [])).toEqual({
      port: 'number',
    });
  });
});

// 【補足】GitHub チャネルの記述子（テスト用）。token（個人アクセストークン）か useLocalGh（ローカルの gh CLI 認証を使う）の
// どちらかが必要。groupPolicy / privatePolicy / allowedUsers は記述子自身が宣言している（ハードコードされた経路を使わない）。
const GITHUB: DaemonChannelTypeDescriptor = {
  type: 'github',
  displayName: 'GitHub',
  manageable: true,
  fields: [
    {
      key: 'token',
      label: 'Personal Access Token',
      kind: 'secret',
    },
    {
      key: 'useLocalGh',
      label: 'Use Local GitHub CLI Authentication',
      kind: 'boolean',
    },
    {
      key: 'groupPolicy',
      label: 'Group Policy',
      kind: 'enum',
      required: true,
      default: 'open',
      options: [
        { value: 'open', label: 'Open' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'disabled', label: 'Disabled' },
      ],
    },
    {
      key: 'privatePolicy',
      label: 'Private Policy',
      kind: 'enum',
      required: true,
      default: 'allowlist',
      options: [
        { value: 'disabled', label: 'Disabled' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'open', label: 'Open' },
      ],
    },
    {
      key: 'allowedUsers',
      label: 'Allowed Users',
      kind: 'string-list',
    },
  ],
};

// GitLab declares groupPolicy itself and receives the same injected
// privatePolicy/allowedUsers as GitHub; its adapter is group-only too.
// 日本語: GitLab は groupPolicy を自分で宣言し、GitHub と同じく注入された privatePolicy / allowedUsers を受け取る。
// GitLab のアダプターもグループ専用（すべてリポジトリ＝プロジェクト単位のグループ通信）である。
// 【補足】GitHub との違いは、グループ ID が `group/subgroup/project` のような多階層パスを取りうる点。
const GITLAB: DaemonChannelTypeDescriptor = {
  type: 'gitlab',
  displayName: 'GitLab',
  manageable: true,
  fields: [
    {
      key: 'token',
      label: 'Personal Access Token',
      kind: 'secret',
    },
    {
      key: 'groupPolicy',
      label: 'Group Policy',
      kind: 'enum',
      required: true,
      default: 'open',
      options: [
        { value: 'open', label: 'Open' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'disabled', label: 'Disabled' },
      ],
    },
    {
      key: 'privatePolicy',
      label: 'Private Policy',
      kind: 'enum',
      required: true,
      default: 'allowlist',
      options: [
        { value: 'disabled', label: 'Disabled' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'open', label: 'Open' },
      ],
    },
    {
      key: 'allowedUsers',
      label: 'Allowed Users',
      kind: 'string-list',
    },
  ],
};

// 【補足】GitHub の PR 監視イベント（prWatchEvents、非推奨キー）と、PR に紐づいたセッションへの配信
// （deliverToBoundSessions）との関係の検証。テスト名は「bound delivery が必要」だが、非推奨キーなので現在は
// delivery がオフでも拒否しない（デーモンと同じ寛容さ）ことを確認している。
describe('GitHub watch events require bound delivery', () => {
  const BOUND: DaemonChannelTypeDescriptor = {
    ...GITHUB,
    fields: [
      ...GITHUB.fields,
      {
        key: 'deliverToBoundSessions',
        label: 'Deliver To PR-Bound Sessions',
        kind: 'boolean',
      },
      {
        key: 'prWatchEvents',
        label: 'PR Watch Events',
        kind: 'string-list',
        options: [
          { value: 'ci_failure', label: 'ci_failure' },
          { value: 'merge_conflict', label: 'merge_conflict' },
        ],
      },
    ],
  };

  // 【補足】useLocalGh で資格情報の検証を通し、prWatchEvents だけを変えた下書きを作るヘルパー。
  function draftWithEvents(events: string): ChannelEditorDraft {
    const draft = createChannelEditorDraft(BOUND);
    draft.name = 'my-bot';
    draft.values.useLocalGh = true;
    draft.values.prWatchEvents = events;
    return draft;
  }

  // 【補足】bound delivery がオフでも、非推奨の監視イベント選択はエラーにしないこと。
  it('accepts the deprecated watch selection while bound delivery is off', () => {
    expect(
      validateChannelEditorDraft(BOUND, draftWithEvents('ci_failure'), []),
    ).toEqual({});
  });

  // 【補足】bound delivery がオンなら当然許可されること。
  it('allows the selection once bound delivery is on', () => {
    const draft = draftWithEvents('ci_failure');
    draft.values.deliverToBoundSessions = true;
    expect(validateChannelEditorDraft(BOUND, draft, [])).toEqual({});
  });

  // 【補足】未選択ならエラーにならないこと。
  it('leaves an empty selection alone with delivery off', () => {
    expect(validateChannelEditorDraft(BOUND, draftWithEvents(''), [])).toEqual(
      {},
    );
  });

  it('accepts an unknown deprecated watch value', () => {
    // The daemon accepts the deprecated key and warns at connect; blocking the
    // save here would leave the editor stricter than the authority it mirrors.
    // 日本語: デーモンはこの非推奨キーを受け付け、接続時に警告を出すだけである。ここで保存をブロックすると、
    // エディターが本来の権威（デーモン）より厳しくなってしまう。
    // 【補足】そのため選択肢に無い値（typo_event）でもエラーにしない。
    expect(
      validateChannelEditorDraft(BOUND, draftWithEvents('typo_event'), []),
    ).toEqual({});
  });
});

// 【補足】「レビュー / 検証セッションでは監視中であることを必須にする」ゲート（requireBoundWatch）は、
// bound delivery がオンのときだけ意味を持つため、オフのままオンにすると検証エラーにすることを確認する。
describe('GitHub requireBoundWatch requires bound delivery', () => {
  const BOUND: DaemonChannelTypeDescriptor = {
    ...GITHUB,
    fields: [
      ...GITHUB.fields,
      {
        key: 'deliverToBoundSessions',
        label: 'Deliver To PR-Bound Sessions',
        kind: 'boolean',
      },
      {
        key: 'requireBoundWatch',
        label: 'Require Active Watch For Review/Verify Sessions',
        kind: 'boolean',
      },
    ],
  };

  // 【補足】requireBoundWatch の値だけを変えた下書きを作るヘルパー。
  function draftWithGate(on: boolean): ChannelEditorDraft {
    const draft = createChannelEditorDraft(BOUND);
    draft.name = 'my-bot';
    draft.values.useLocalGh = true;
    draft.values.requireBoundWatch = on;
    return draft;
  }

  // 【補足】delivery オフでゲートをオンにすると 'requiresBoundDeliveryForWatchGate' エラーになること。
  it('refuses the gate while bound delivery is off', () => {
    expect(validateChannelEditorDraft(BOUND, draftWithGate(true), [])).toEqual({
      requireBoundWatch: 'requiresBoundDeliveryForWatchGate',
    });
  });

  // 【補足】delivery オンならゲートをオンにできること。
  it('allows the gate once bound delivery is on', () => {
    const draft = draftWithGate(true);
    draft.values.deliverToBoundSessions = true;
    expect(validateChannelEditorDraft(BOUND, draft, [])).toEqual({});
  });

  // 【補足】両方オフならエラーは出ないこと。
  it('leaves the gate off alone with delivery off', () => {
    expect(validateChannelEditorDraft(BOUND, draftWithGate(false), [])).toEqual(
      {},
    );
  });
});

// 【補足】記述子が privatePolicy 等を自分で宣言しているチャネル（GitHub など）での、記述子主導のフォーム生成・検証・保存の検証。
// privatePolicy をフォームの通常フィールド（draft.values.privatePolicy）として扱い、
// 共通の DM ポリシー UI（draft.privatePolicy、4 択のラジオカード）は使わない。
describe('Descriptor-driven privatePolicy', () => {
  // 【補足】新規作成時の enum 既定値が入り、共通の draft.privatePolicy は ''（使わない）になること。
  it('defaults enum fields to the first option for new channels', () => {
    const draft = createChannelEditorDraft(GITHUB);
    expect(draft.values.groupPolicy).toBe('open');
    expect(draft.values.privatePolicy).toBe('allowlist');
    expect(draft.privatePolicy).toBe('');
  });

  // 【補足】保存済みの enum 値と文字列リスト（配列 → 'alice, bob' のカンマ区切り文字列）を下書きに読み込むこと。
  it('reads stored enum and string-list values when editing', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'my-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        privatePolicy: 'pairing',
        allowedUsers: ['alice', 'bob'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    expect(draft.values.groupPolicy).toBe('allowlist');
    expect(draft.values.privatePolicy).toBe('pairing');
    expect(draft.values.allowedUsers).toBe('alice, bob');
  });

  // 【補足】保存値が無い旧インスタンスでは、記述子の default ではなくランタイムが実際に使うフォールバック値
  // （グループは 'disabled'、DM は 'allowlist'）を表示すること。動作中の挙動と画面表示を一致させるため。
  it('uses runtime policy fallbacks when editing an instance that lacks them', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'legacy-bot',
      config: { type: 'github' },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    expect(draft.values.groupPolicy).toBe('disabled');
    expect(draft.values.privatePolicy).toBe('allowlist');
  });

  // 【補足】privatePolicy を記述子のフィールドとして保存すること（共通 UI 用のハードコード経路ではない）。
  // type を 'dws'（リポジトリ専用ではない種別）にして、DM 設定が実際に書かれるケースを確認している。
  it('writes privatePolicy via descriptor fields, not the hardcoded path', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...GITHUB,
      type: 'dws',
      displayName: 'DWS',
    };
    const draft = createChannelEditorDraft(descriptor);
    draft.name = 'my-bot';
    draft.secrets.token = { operation: 'replace', value: 'ghp_test' };
    draft.values.allowedUsers = 'alice, bob';

    const request = buildChannelUpsertRequest(descriptor, draft, 'rev-1');
    expect(request.config).toEqual({
      type: 'dws',
      useLocalGh: false,
      groupPolicy: 'open',
      privatePolicy: 'allowlist',
      allowedUsers: ['alice', 'bob'],
    });
  });

  // 【補足】トークンも useLocalGh も無ければ 'credential' エラーになること（GitHub API に認証できないため）。
  it('requires a token or explicit local gh authentication', () => {
    const draft = createChannelEditorDraft(GITHUB);
    draft.name = 'my-bot';

    expect(validateChannelEditorDraft(GITHUB, draft, [])).toEqual({
      token: 'credential',
    });
  });

  // 【補足】useLocalGh を選べばトークン無しで保存でき、空白だけのトークン置換は clear として送られること。
  it('allows a new GitHub channel to opt into local gh authentication', () => {
    const draft = createChannelEditorDraft(GITHUB);
    draft.name = 'my-bot';
    draft.values.useLocalGh = true;
    draft.secrets.token = { operation: 'replace', value: '  ' };

    expect(validateChannelEditorDraft(GITHUB, draft, [])).toEqual({});
    const request = buildChannelUpsertRequest(GITHUB, draft, 'rev-1');
    expect(request.config).toMatchObject({ useLocalGh: true });
    expect(request.secrets).toEqual({ token: { operation: 'clear' } });
  });

  // 【補足】保存済みの useLocalGh: true が下書き・保存リクエストで保持されること。
  it('round-trips useLocalGh from an existing channel draft', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'my-bot',
      config: {
        type: 'github',
        useLocalGh: true,
        groupPolicy: 'open',
        privatePolicy: 'allowlist',
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    expect(draft.values.useLocalGh).toBe(true);
    const request = buildChannelUpsertRequest(GITHUB, draft, 'rev-1', instance);
    expect(request.config).toMatchObject({ useLocalGh: true });
  });

  // 【補足】任意（required でない）シークレットは、空白だけの置換値を clear として扱うこと（必須シークレットとの違いに注意）。
  it('clears an existing optional secret from a blank replacement', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'my-bot',
      config: {
        type: 'github',
        useLocalGh: true,
        groupPolicy: 'open',
        privatePolicy: 'allowlist',
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.secrets.token = { operation: 'replace', value: '  ' };

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).secrets,
    ).toEqual({ token: { operation: 'clear' } });
  });

  // 【補足】空白でない値なら通常どおり replace で送ること。
  it('replaces an existing optional secret with a non-blank value', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'my-bot',
      config: {
        type: 'github',
        useLocalGh: true,
        groupPolicy: 'open',
        privatePolicy: 'allowlist',
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.secrets.token = { operation: 'replace', value: 'ghp_new' };

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-6', instance).secrets,
    ).toEqual({ token: { operation: 'replace', value: 'ghp_new' } });
  });

  // 【補足】保存済みトークン（present: true）を変更していなければ、資格情報の検証を通ること。
  it('keeps an unchanged stored token valid while editing an existing channel', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'my-bot',
      config: {
        type: 'github',
        groupPolicy: 'open',
        privatePolicy: 'allowlist',
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);

    expect(validateChannelEditorDraft(GITHUB, draft, [])).toEqual({});
  });

  // 【補足】記述子が privatePolicy を宣言していれば、共通 UI 用の privatePolicy 検証（'policy' エラー）は行わないこと。
  it('skips privatePolicy validation when descriptor declares it', () => {
    const draft = createChannelEditorDraft(GITHUB);
    draft.name = 'my-bot';
    draft.secrets.token = { operation: 'replace', value: 'ghp_test' };

    const errors = validateChannelEditorDraft(GITHUB, draft, []);
    expect(errors).toEqual({});
  });

  // 【補足】空の文字列リスト入力は保存設定から省くこと（明示的な空配列が保存済みだった場合は別テストで保持を確認済み）。
  it('omits empty string-list fields from the upsert config', () => {
    const draft = createChannelEditorDraft(GITHUB);
    draft.name = 'my-bot';
    draft.secrets.token = { operation: 'replace', value: 'ghp_test' };
    draft.values.allowedUsers = '';

    const request = buildChannelUpsertRequest(GITHUB, draft, 'rev-1');
    expect(request.config).not.toHaveProperty('allowedUsers');
  });

  // 【補足】enum に明示的な default があれば、先頭の選択肢より優先すること。
  it('uses an explicit enum default over the first option for new channels', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'policy',
          label: 'Policy',
          kind: 'enum',
          required: true,
          default: 'disabled',
          options: [
            { value: 'open', label: 'Open' },
            { value: 'disabled', label: 'Disabled' },
          ],
        },
      ],
    };
    const draft = createChannelEditorDraft(descriptor);
    expect(draft.values.policy).toBe('disabled');
  });

  // 【補足】選択肢付きの文字列リストで、選択肢外の値は 'invalidOption'。大文字小文字は区別しない（'Mention' は可）。
  it('flags string-list values outside the declared options', () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'reasons',
          label: 'Reasons',
          kind: 'string-list',
          options: [
            { value: 'mention', label: 'mention' },
            { value: 'assign', label: 'assign' },
          ],
        },
      ],
    };

    const valid = createChannelEditorDraft(descriptor);
    valid.name = 'example';
    valid.values.reasons = 'Mention, assign';
    expect(validateChannelEditorDraft(descriptor, valid, [])).toEqual({});

    const invalid = createChannelEditorDraft(descriptor);
    invalid.name = 'example';
    invalid.values.reasons = 'mention, typo';
    expect(validateChannelEditorDraft(descriptor, invalid, [])).toEqual({
      reasons: 'invalidOption',
    });
  });
});

// The registry injects privatePolicy/allowedUsers into every manageable
// channel, but GitHub traffic is always group traffic, so the adapter never
// reads them and group IDs are repository full names.
// 日本語: レジストリは管理可能なすべてのチャネルに privatePolicy / allowedUsers を注入するが、GitHub のトラフィックは
// 常にグループ通信なので、アダプターはそれらを読まず、グループ ID はリポジトリのフルネーム（owner/repo）になる。
// 【補足】この describe では、リポジトリ専用チャネルで DM 設定を保存しないこと、リポジトリ ID の形式検証・正規化
// （小文字化）、大文字小文字違いの別名（alias）の扱いを検証する。
describe('Repository-only channel access config', () => {
  // 【補足】GitHub では allowedUsers を入力しても、DM 用の privatePolicy / allowedUsers を保存設定に書かないこと。
  it('does not persist the direct-message policy', () => {
    const draft = createChannelEditorDraft(GITHUB);
    draft.name = 'release-bot';
    draft.secrets.token = { operation: 'replace', value: 'ghp_test' };
    draft.values.allowedUsers = 'alice';

    const request = buildChannelUpsertRequest(GITHUB, draft, 'rev-1');
    expect(request.config).toEqual({
      type: 'github',
      useLocalGh: false,
      groupPolicy: 'open',
    });
  });

  // 【補足】以前の保存で残った DM 設定の残骸（privatePolicy / allowedUsers）を、再保存時に取り除くこと。
  it('drops the private-access residue stored by an earlier save', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'github',
        groupPolicy: 'open',
        privatePolicy: 'pairing',
        allowedUsers: ['alice'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);

    const request = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance);
    expect(request.config).not.toHaveProperty('privatePolicy');
    expect(request.config).not.toHaveProperty('allowedUsers');
  });

  // 【補足】同じ残骸の除去が GitLab でも行われること。
  it('drops the private-access residue for GitLab too', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'open',
        privatePolicy: 'pairing',
        allowedUsers: ['alice'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITLAB, instance);

    const request = buildChannelUpsertRequest(GITLAB, draft, 'rev-2', instance);
    expect(request.config).not.toHaveProperty('privatePolicy');
    expect(request.config).not.toHaveProperty('allowedUsers');
  });

  // 【補足】GitLab ではサブグループを含む多階層パス（mygroup/subgroup/project）を許可リストに入れられ、groups のキーとして保存されること。
  it('admits a nested GitLab project path and saves it as a group key', () => {
    const draft = createChannelEditorDraft(GITLAB);
    draft.name = 'release-bot';
    draft.secrets.token = { operation: 'replace', value: 'glpat-test' };
    draft.values.groupPolicy = 'allowlist';
    draft.allowedGroupIds = 'mygroup/subgroup/project';

    expect(validateChannelEditorDraft(GITLAB, draft, [])).toEqual({});
    const request = buildChannelUpsertRequest(GITLAB, draft, 'rev-1');
    expect(request.config['groups']).toEqual({
      'mygroup/subgroup/project': {},
    });
  });

  // 【補足】GitLab でも 1 階層だけ（'solo'）はプロジェクト ID として不正で 'invalidRepoId' になること。
  it('still rejects a malformed GitLab allowlist entry', () => {
    const draft = createChannelEditorDraft(GITLAB);
    draft.name = 'release-bot';
    draft.secrets.token = { operation: 'replace', value: 'glpat-test' };
    draft.values.groupPolicy = 'allowlist';
    draft.allowedGroupIds = 'solo';

    expect(validateChannelEditorDraft(GITLAB, draft, [])).toEqual({
      allowedGroupIds: 'invalidRepoId',
    });
  });

  // 【補足】GitHub は厳密に owner/repo の 2 階層だけを許し、3 階層は拒否すること。
  it('keeps GitHub strict to owner/repo for the allowlist', () => {
    const draft = createChannelEditorDraft(GITHUB);
    draft.name = 'release-bot';
    draft.secrets.token = { operation: 'replace', value: 'ghp_test' };
    draft.values.groupPolicy = 'allowlist';
    draft.allowedGroupIds = 'owner/repo/extra';

    expect(validateChannelEditorDraft(GITHUB, draft, [])).toEqual({
      allowedGroupIds: 'invalidRepoId',
    });
  });

  it('keeps GitHub strict even when the off-shape key is already stored', () => {
    // The stored-entry tolerance is GitLab-only (the newly admitted platform).
    // GitHub must keep rejecting an off-shape key even when it is present in
    // storage, so its behavior is unchanged by this PR.
    // 日本語: 保存済みエントリに対する寛容さ（形式チェックの免除）は GitLab 専用（新たに対象になったプラットフォーム）である。
    // GitHub はストレージに既に存在する場合でも形式外のキーを拒否し続けなければならず、この PR で挙動は変わらない。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        groups: { 'owner/repo/extra': {} },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual({
      allowedGroupIds: 'invalidRepoId',
    });
  });

  it('keeps a nested GitLab project narrowed during a temporary switch when the save lands on Open', () => {
    // The non-Allowlist save path projects draft-only repositories through
    // repositoryAllowlistIds, which must use the GitLab shape: a nested path
    // typed during this visit survives the switch back to Open. With the
    // GitHub shape (the default if the channel type is not threaded) the
    // 3-segment path is filtered out and its restriction silently vanishes.
    // 日本語: Allowlist 以外で保存する経路では、下書きにしか無いリポジトリを repositoryAllowlistIds で射影（抽出）する。
    // その際は GitLab の形式を使わなければならない: この編集中に入力した多階層パスが、Open に戻した後も残るように。
    // GitHub の形式（チャネル種別を引き回さなかった場合の既定）だと、3 階層のパスは除外され、そのリポジトリへの制限が黙って消える。
    // 【補足】「一時的に Allowlist にして行の設定を絞り、Open に戻して保存」という操作で、絞り込み（senders/allowedUsers）が残ることを確認する。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'open',
        groups: { '*': { senders: 'open' } },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITLAB, instance);
    draft.values.groupPolicy = 'open';
    draft.allowedGroupIds = 'mygroup/subgroup/newproj';
    draft.groupOverrides['mygroup/subgroup/newproj'] = {
      requireMention: '',
      senders: 'allowlist',
      allowedUsers: 'alice',
    };

    expect(validateChannelEditorDraft(GITLAB, draft, [], instance)).toEqual({});
    const groups = buildChannelUpsertRequest(GITLAB, draft, 'rev-2', instance)
      .config['groups'] as Record<string, unknown>;
    expect(groups['mygroup/subgroup/newproj']).toEqual({
      senders: 'allowlist',
      allowedUsers: ['alice'],
    });
  });

  it('leaves a preserved GitLab repoFilter untouched on save', () => {
    // repoFilter is GitHub-only; a GitLab channel may carry it as a preserved
    // unmanaged key. The save path must not canonicalize it (the daemon rejects
    // a modified unmanaged field), matching the GitHub-gated validator.
    // 日本語: repoFilter は GitHub 専用の設定である。GitLab チャネルが管理外（unmanaged）キーとして保持していることがあり得る。
    // 保存経路でそれを正規化（小文字化など）してはならない（デーモンは変更された管理外フィールドを拒否する）。
    // これは GitHub に限定されたバリデーターと同じ扱いである。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'open',
        repoFilterMode: 'allowlist',
        repoFilter: ['MyGroup/SubProject'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITLAB, instance);
    const request = buildChannelUpsertRequest(GITLAB, draft, 'rev-2', instance);
    expect(request.config['repoFilter']).toEqual(['MyGroup/SubProject']);
  });

  it('tolerates a stored GitLab allowlist entry that predates the shape check', () => {
    // A single-segment key was storable before GitLab joined the repository-only
    // set; an unrelated edit must not be blocked by a shape check the entry was
    // never validated against. The stored key is mixed-case and non-empty so
    // this pins both halves of the tolerance: the case-insensitive comparison
    // (the draft seeds the lower-cased 'mygroup') and the round-trip — the
    // entry must be preserved with its sender policy, not silently dropped.
    // 日本語: 1 階層のキーは、GitLab がリポジトリ専用の集合に加わる前は保存可能だった。そのエントリが一度も受けていない
    // 形式チェックによって、無関係な編集がブロックされてはならない。保存済みのキーは大文字小文字混在かつ空でない設定にしてあり、
    // 寛容さの両面を固定している: 大文字小文字を区別しない比較（下書きには小文字化した 'mygroup' が入る）と、
    // 往復保存 — エントリは発言者ポリシーと一緒に保持され、黙って捨てられてはならない。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: {
          MyGroup: { senders: 'allowlist', allowedUsers: ['alice'] },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITLAB, instance);
    expect(validateChannelEditorDraft(GITLAB, draft, [], instance)).toEqual({});
    const saved = buildChannelUpsertRequest(GITLAB, draft, 'rev-2', instance)
      .config['groups'] as Record<string, unknown>;
    expect(saved['mygroup']).toEqual({
      senders: 'allowlist',
      allowedUsers: ['alice'],
    });
  });

  // 【補足】保存済みエントリへの寛容さは、新たに入力された不正なエントリ（'solo'）には及ばないこと。
  it('still rejects a newly typed malformed GitLab entry', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: { 'mygroup/project': {} },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITLAB, instance);
    draft.allowedGroupIds = 'mygroup/project, solo';
    expect(validateChannelEditorDraft(GITLAB, draft, [], instance)).toEqual({
      allowedGroupIds: 'invalidRepoId',
    });
  });

  it('still rejects a typed "*" on a channel that stores the wildcard default', () => {
    // The stored-entry tolerance must not exempt the '*' wildcard: it is not a
    // project id, and assignGroups skips it, so tolerating it would report a
    // successful save that admits nothing. The storedIds filter excludes '*'.
    // 日本語: 保存済みエントリへの寛容さで '*' ワイルドカードを免除してはならない: '*' はプロジェクト ID ではなく、
    // assignGroups はそれを読み飛ばすので、許容すると「保存は成功したが誰も許可されない」状態を報告してしまう。
    // 実装側の storedIds フィルターは '*' を除外している。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: { '*': { senders: 'open' }, 'mygroup/project': {} },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITLAB, instance);
    draft.allowedGroupIds = '*';
    expect(validateChannelEditorDraft(GITLAB, draft, [], instance)).toEqual({
      allowedGroupIds: 'invalidRepoId',
    });
  });

  // 【補足】大文字小文字混在で保存された GitLab プロジェクトが、再保存でも設定ごと残ること。
  it('keeps a stored mixed-case GitLab project and its sender policy across a re-save', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: {
          'CalcProgrammer1/OpenRGB': {
            senders: 'allowlist',
            allowedUsers: ['alice'],
          },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITLAB, instance);
    expect(validateChannelEditorDraft(GITLAB, draft, [], instance)).toEqual({});
    const groups = buildChannelUpsertRequest(GITLAB, draft, 'rev-2', instance)
      .config['groups'] as Record<string, unknown>;
    // Assert the behaviour (the project survives with its settings), not the
    // spelling the editor canonicalizes to.
    // 日本語: エディターがどの綴りに正規化するかではなく、振る舞い（プロジェクトが設定ごと残ること）を検証する。
    const entry = Object.entries(groups).find(
      ([id]) => id.toLowerCase() === 'calcprogrammer1/openrgb',
    );
    expect(entry).toBeDefined();
    expect(entry?.[1]).toEqual({
      senders: 'allowlist',
      allowedUsers: ['alice'],
    });
  });

  // 【補足】GitHub の許可リストには owner/repo 形式が必要で、'qwen-code' 単体は不正、ドットを含む名前（widgets.js）は可。
  it('requires owner/repo for an allowlisted repository', () => {
    const draft = createChannelEditorDraft(GITHUB);
    draft.name = 'release-bot';
    draft.secrets.token = { operation: 'replace', value: 'ghp_test' };
    draft.values.groupPolicy = 'allowlist';
    draft.allowedGroupIds = 'qwen-code';

    expect(validateChannelEditorDraft(GITHUB, draft, [])).toEqual({
      allowedGroupIds: 'invalidRepoId',
    });

    draft.allowedGroupIds = 'QwenLM/qwen-code, acme/widgets.js';
    expect(validateChannelEditorDraft(GITHUB, draft, [])).toEqual({});
  });

  it('stores repository allowlists under the canonical lower-case key', () => {
    // The adapter matches the canonical `owner/repo` GitHub reports, so the
    // editor must not certify a spelling that never matches at runtime.
    // 日本語: アダプターは GitHub が報告する正規形の `owner/repo` と照合するので、エディターは実行時に一致しない綴りを
    // 正しいものとして通してはならない。【補足】入力の大文字小文字に関係なく小文字のキーで保存されることを確認する。
    for (const typed of ['qwenlm/qwen-code', 'QwenLM/Qwen-Code']) {
      const draft = createChannelEditorDraft(GITHUB);
      draft.name = 'release-bot';
      draft.secrets.token = { operation: 'replace', value: 'ghp_test' };
      draft.values.groupPolicy = 'allowlist';
      draft.allowedGroupIds = typed;

      const request = buildChannelUpsertRequest(GITHUB, draft, 'rev-1');
      expect(Object.keys(request.config['groups'] as object)).toEqual([
        'qwenlm/qwen-code',
      ]);
    }
  });

  it('refuses to save when stored repository aliases carry different settings', () => {
    // Both spellings are one repository to GitHub, but the runtime resolves an
    // exact key first. Collapsing them would keep the empty entry and drop the
    // sender restriction on a save the operator meant as a no-op.
    // 日本語: どちらの綴りも GitHub にとっては同じリポジトリだが、ランタイムはまず完全一致するキーを解決する。
    // それらを 1 つに畳むと空のエントリが残り、発言者の制限が落ちる — 運用者は何も変えないつもりの保存なのに。
    // 【補足】そのため、設定の異なる別名が保存されている場合は 'conflictingRepoAliases' で保存を拒否する。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        groups: {
          'QwenLM/qwen-code': { senders: 'allowlist', allowedUsers: ['alice'] },
          'qwenlm/qwen-code': {},
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);

    expect(draft.allowedGroupIds).toBe('qwenlm/qwen-code');
    expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual({
      allowedGroupIds: 'conflictingRepoAliases',
    });
  });

  // 【補足】設定が同一の別名なら、小文字の正規キー 1 つに安全に畳んでよいこと。
  it('collapses repository aliases that carry identical settings', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        groups: {
          'QwenLM/qwen-code': { senders: 'allowlist', allowedUsers: ['alice'] },
          'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: ['alice'] },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);

    expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual({});
    const request = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance);
    expect(request.config['groups']).toEqual({
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: ['alice'] },
    });
  });

  it('treats aliases that differ only in key or allowlist order as identical', () => {
    // Neither ordering carries meaning, so reporting a conflict here would
    // block an unrelated save with a message that does not match the reason.
    // 日本語: キーの順序も許可リスト内の順序も意味を持たないので、ここで衝突を報告すると、理由と合わないメッセージで
    // 無関係な保存をブロックしてしまう。
    const orderings: Array<[Record<string, unknown>, Record<string, unknown>]> =
      [
        [
          { senders: 'allowlist', requireMention: true },
          { requireMention: true, senders: 'allowlist' },
        ],
        [
          { senders: 'allowlist', allowedUsers: ['alice', 'bob'] },
          { senders: 'allowlist', allowedUsers: ['bob', 'alice'] },
        ],
      ];
    for (const [first, second] of orderings) {
      const instance: DaemonChannelInstanceSnapshot = {
        name: 'release-bot',
        config: {
          type: 'github',
          groupPolicy: 'allowlist',
          groups: { 'QwenLM/qwen-code': first, 'qwenlm/qwen-code': second },
        },
        secrets: { token: { present: true, source: 'literal' } },
        startsWithServe: false,
        runtime: { state: 'stopped' },
      };
      const draft = createChannelEditorDraft(GITHUB, instance);

      expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual(
        {},
      );
      const request = buildChannelUpsertRequest(
        GITHUB,
        draft,
        'rev-2',
        instance,
      );
      expect(Object.keys(request.config['groups'] as object)).toEqual([
        'qwenlm/qwen-code',
      ]);
    }
  });

  // 【補足】保存済みキーが大文字混在でも、小文字の正規キーへ移す際にリポジトリ単位の設定が引き継がれること。
  it('keeps per-repository settings when the allowlist case changes', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        groups: {
          'QwenLM/qwen-code': {
            senders: 'allowlist',
            allowedUsers: ['alice'],
          },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    expect(draft.allowedGroupIds).toBe('qwenlm/qwen-code');

    const request = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance);
    expect(request.config['groups']).toEqual({
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: ['alice'] },
    });
  });

  // 【補足】useLocalGh が有効なら、保存済みトークンは使われないので下書きの時点で clear にし、保存時に削除すること。
  it('drops a stored token once local gh authentication is selected', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: { type: 'github', useLocalGh: true, groupPolicy: 'open' },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };

    const draft = createChannelEditorDraft(GITHUB, instance);

    expect(draft.secrets.token).toEqual({ operation: 'clear' });
    expect(buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance)).toEqual(
      expect.objectContaining({
        secrets: { token: { operation: 'clear' } },
      }),
    );
  });
});

/**
 * Email's descriptor as the daemon ships it. The plugin declares its own
 * `privatePolicy` without `pairing`, so the registry injects `groupPolicy` and
 * the other shared access fields but no private policy. The parity suite drives
 * the real plugin; this fixture keeps the projection cases readable.
 *
 * 日本語
 * デーモンが配布するとおりの Email チャネル記述子。プラグインは `pairing` を含まない独自の
 * `privatePolicy` を宣言しているため、レジストリは `groupPolicy` などの共通アクセスフィールドは
 * 注入するが、プライベート（DM）ポリシーは注入しない。パリティ（parity）スイートは実プラグインを
 * 動かして検証し、このフィクスチャは射影（projection）系のケースを読みやすく保つためのもの。
 * 【補足】Email は「DM 専用（private-only）」チャネルで、グループの概念を持たない。そのためエディタは
 * groupPolicy を描画せず、保存時にも書き込まない／既存値を壊さない、というのが下の describe の検証対象。
 */
const EMAIL: DaemonChannelTypeDescriptor = {
  type: 'email',
  displayName: 'Email',
  manageable: true,
  fields: [
    {
      key: 'address',
      label: 'Mailbox Address',
      kind: 'string',
      required: true,
    },
    {
      key: 'imapHost',
      label: 'IMAP Host',
      kind: 'string',
      required: true,
    },
    {
      key: 'imapPassword',
      label: 'IMAP Password',
      kind: 'secret',
      required: true,
    },
    {
      key: 'smtpPassword',
      label: 'SMTP Password',
      kind: 'secret',
      required: true,
    },
    {
      key: 'proactiveRecipients',
      label: 'Proactive Recipients',
      kind: 'string-list',
    },
    {
      key: 'privatePolicy',
      label: 'Private Policy',
      kind: 'enum',
      required: true,
      default: 'allowlist',
      options: [
        { value: 'disabled', label: 'Disabled' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'open', label: 'Open' },
      ],
    },
    {
      key: 'groupPolicy',
      label: 'Group Policy',
      kind: 'enum',
      required: true,
      default: 'disabled',
      options: [
        { value: 'disabled', label: 'Disabled' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'open', label: 'Open' },
      ],
    },
    {
      key: 'allowedUsers',
      label: 'Allowed Users',
      kind: 'string-list',
    },
    {
      key: 'operators',
      label: 'Session Operators',
      kind: 'string-list',
    },
  ],
};

// 【補足】DM 専用チャネル（Email）のアクセス設定。注入された groupPolicy を保存しない・検証しない・
// 既存の groupPolicy/groups を壊さない、パスワード 2 種の preserve、proactiveRecipients の往復を検証する。
// 最後の it はグループ対応チャネル（DingTalk）では従来どおり groupPolicy を書くこと（対照群）を確認する。
describe('Private-only channel access config', () => {
  function emailDraft(): ChannelEditorDraft {
    const draft = createChannelEditorDraft(EMAIL);
    draft.name = 'agent-mail';
    draft.values.address = 'agent@example.com';
    draft.values.imapHost = 'imap.example.com';
    draft.secrets.imapPassword = { operation: 'replace', value: 'imap-secret' };
    draft.secrets.smtpPassword = { operation: 'replace', value: 'smtp-secret' };
    return draft;
  }

  function emailInstance(
    config: Record<string, unknown>,
  ): DaemonChannelInstanceSnapshot {
    return {
      name: 'agent-mail',
      config: {
        type: 'email',
        address: 'agent@example.com',
        imapHost: 'imap.example.com',
        privatePolicy: 'allowlist',
        ...config,
      },
      secrets: {
        imapPassword: { present: true, source: 'environment' },
        smtpPassword: { present: true, source: 'environment' },
      },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
  }

  it('does not persist the injected group policy', () => {
    const request = buildChannelUpsertRequest(EMAIL, emailDraft(), 'rev-1');
    expect(request.config).not.toHaveProperty('groupPolicy');
    expect(request.config).not.toHaveProperty('groups');
    expect(request.config['privatePolicy']).toBe('allowlist');
  });

  it('takes the plugin private policy, never the shared pairing default', () => {
    const draft = createChannelEditorDraft(EMAIL);
    expect(draft.values['privatePolicy']).toBe('allowlist');
    // '' selects the descriptor-declared enum instead of the four-card radio
    // group, which is the only place `pairing` is offered.
    // （訳）'' は 4 枚のカード型ラジオグループ（`pairing` を選べる唯一の場所）ではなく、
    // 記述子が宣言した enum を使うことを意味する。
    expect(draft.privatePolicy).toBe('');
    expect(draft.values).not.toHaveProperty('groupPolicy');
  });

  it('does not ask for the group policy it never renders', () => {
    expect(validateChannelEditorDraft(EMAIL, emailDraft(), [])).toEqual({});
  });

  it('does not flag a required group policy the draft deliberately omits', () => {
    // Pins the validator's private-only skip: with a blank groupPolicy value
    // present, the required-check would otherwise report 'required' for a
    // control the editor never renders. Without the skip this goes red.
    // （訳）検証関数の「DM 専用ならスキップ」を固定するテスト。空の groupPolicy 値があると、
    // スキップが無ければエディタが描画しない項目に対して 'required' エラーを出してしまう。
    // スキップを外すとこのテストは失敗する。
    const draft = emailDraft();
    draft.values['groupPolicy'] = '';
    expect(
      validateChannelEditorDraft(EMAIL, draft, [])['groupPolicy'],
    ).toBeUndefined();
  });

  it('leaves a non-record stored group entry untouched on save', () => {
    // Pins the save-path private-only guard: without it, assignGroups() would
    // rebuild groups and coerce a non-record entry to {}, rewriting stored
    // data the editor does not model. Email has no invalidGroupEntry backstop.
    // （訳）保存経路の「DM 専用ガード」を固定する。これが無いと assignGroups() が groups を再構築し、
    // レコードでないエントリを {} に変換して、エディタが扱わない保存済みデータを書き換えてしまう。
    // Email には invalidGroupEntry による最終防衛線（バックストップ）が無い。
    const instance = emailInstance({
      groupPolicy: 'allowlist',
      groups: { g1: 'not-a-record' },
    });
    const draft = createChannelEditorDraft(EMAIL, instance);
    const request = buildChannelUpsertRequest(EMAIL, draft, 'rev-9', instance);
    expect(request.config['groups']).toEqual({ g1: 'not-a-record' });
  });

  it('preserves a stored group policy and groups on an unrelated save', () => {
    // Skipping the field in the draft but not in the save would let
    // assignField() read an absent key as empty and delete both.
    // （訳）下書きではフィールドをスキップし保存ではスキップしないと、assignField() が
    // 存在しないキーを空として読み、groupPolicy と groups の両方を削除してしまう。
    const instance = emailInstance({
      groupPolicy: 'allowlist',
      groups: { 'legacy-group': { senders: 'open' } },
    });
    const draft = createChannelEditorDraft(EMAIL, instance);
    draft.values.address = 'renamed@example.com';

    const request = buildChannelUpsertRequest(EMAIL, draft, 'rev-2', instance);
    expect(request.config['groupPolicy']).toBe('allowlist');
    expect(request.config['groups']).toEqual({
      'legacy-group': { senders: 'open' },
    });
    expect(request.config['address']).toBe('renamed@example.com');
  });

  // 【補足】Email の groupPolicy enum に無い値でも、DM 専用なので検証エラーにせずそのまま保持すること。
  it('preserves a stored pairing group policy without validating against it', () => {
    const instance = emailInstance({
      groupPolicy: 'pairing',
      groups: { '*': { senders: 'allowlist', allowedUsers: ['alice'] } },
    });
    const draft = createChannelEditorDraft(EMAIL, instance);

    expect(validateChannelEditorDraft(EMAIL, draft, [], instance)).toEqual({});
    const request = buildChannelUpsertRequest(EMAIL, draft, 'rev-3', instance);
    expect(request.config['groupPolicy']).toBe('pairing');
    expect(request.config['groups']).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['alice'] },
    });
  });

  it('keeps both password secrets preserved on an existing channel', () => {
    const instance = emailInstance({});
    const draft = createChannelEditorDraft(EMAIL, instance);

    expect(
      buildChannelUpsertRequest(EMAIL, draft, 'rev-4', instance).secrets,
    ).toEqual({
      imapPassword: { operation: 'preserve' },
      smtpPassword: { operation: 'preserve' },
    });
  });

  // 【補足】string-list 種別はフォーム上ではカンマ区切り文字列、保存時は配列。その相互変換が往復で一致すること。
  it('round-trips proactive recipients through the comma-separated input', () => {
    const draft = emailDraft();
    draft.values.proactiveRecipients = 'a@x.com, b@x.com';

    const request = buildChannelUpsertRequest(EMAIL, draft, 'rev-5');
    expect(request.config['proactiveRecipients']).toEqual([
      'a@x.com',
      'b@x.com',
    ]);

    const reopened = createChannelEditorDraft(
      EMAIL,
      emailInstance({ proactiveRecipients: ['a@x.com', 'b@x.com'] }),
    );
    expect(reopened.values['proactiveRecipients']).toBe('a@x.com, b@x.com');
  });

  it('still writes the group policy for a group-capable sibling', () => {
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS);
    draft.name = 'release-bot';
    draft.values.clientId = 'id';
    draft.secrets.clientSecret = { operation: 'replace', value: 'secret' };

    const request = buildChannelUpsertRequest(
      DINGTALK_WITH_ACCESS,
      draft,
      'rev-6',
    );
    expect(request.config['groupPolicy']).toBe('disabled');
  });
});

/**
 * Stored per-repository shapes the sweeps cross with edits and policies. Shared
 * by the override, non-Allowlist and conflicting-alias sweeps so a new shape
 * reaches every one of them.
 *
 * 日本語
 * スイープ（総当たり）テストが編集操作やポリシーと掛け合わせる、保存済みのリポジトリ単位設定の形。
 * 上書き（override）・非 Allowlist・衝突エイリアスの各スイープで共有しているので、
 * 新しい形を追加すればそのすべてに行き渡る。
 * 【補足】各要素は [ラベル, groups["owner/repo"] に保存されている値] のタプル。'unmodelled' は
 * フォームが扱わないキー（dispatchMode など）、'mixed-types' は不正な型を含む値で、保存で壊さないかを見る。
 */
const SWEEP_SHAPES: Array<[string, Record<string, unknown>]> = [
  ['empty', {}],
  ['open', { senders: 'open' }],
  ['allowlist', { senders: 'allowlist' }],
  ['allowlist+empty', { senders: 'allowlist', allowedUsers: [] }],
  ['allowlist+names', { senders: 'allowlist', allowedUsers: ['alice'] }],
  ['list-only-empty', { allowedUsers: [] }],
  ['list-only-names', { allowedUsers: ['alice'] }],
  ['mention-true', { requireMention: true }],
  ['mention-false', { requireMention: false }],
  ['unmodelled', { dispatchMode: 'collect', groupHistoryLimit: 25 }],
  ['dup-names', { senders: 'allowlist', allowedUsers: ['alice', 'alice'] }],
  ['mixed-types', { senders: 'allowlist', allowedUsers: ['alice', 42] }],
];

// 【補足】GitHub チャネルのリポジトリ単位上書き（groups["owner/repo"] の requireMention / senders / allowedUsers）。
// 下書き（groupOverrides）への読み込み、''（= 継承 inherit）の扱い、未編集保存で値を「具体化（materialize）」
// しないこと、明示した値だけを書き込み inherit で削除すること、等を検証する。
// draftFor() は allowlist（allowedGroupIds）を指定した下書きを作るヘルパー。
describe('Per-repository overrides', () => {
  function githubInstance(
    groups: Record<string, unknown>,
  ): DaemonChannelInstanceSnapshot {
    return {
      name: 'release-bot',
      config: { type: 'github', groupPolicy: 'allowlist', groups },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
  }

  function draftFor(
    instance: DaemonChannelInstanceSnapshot,
    allowedGroupIds = 'qwenlm/qwen-code',
  ) {
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.allowedGroupIds = allowedGroupIds;
    return draft;
  }

  it('reads a stored override into the draft', () => {
    const instance = githubInstance({
      '*': { senders: 'open' },
      'qwenlm/qwen-code': {
        requireMention: false,
        senders: 'allowlist',
        allowedUsers: ['alice', 'bob'],
      },
    });

    expect(draftFor(instance).groupOverrides).toEqual({
      'qwenlm/qwen-code': {
        requireMention: 'false',
        senders: 'allowlist',
        allowedUsers: 'alice, bob',
      },
    });
  });

  it('keys the draft overrides by the canonical repository id', () => {
    // The rows are looked up by the canonical id the allowlist produces, so a
    // mixed-case stored key must not leave its own row showing "inherit".
    // （訳）各行は allowlist が生成する正規 ID で引かれるため、大文字混在で保存されたキーの行が
    // 「inherit（継承）」表示のまま取り残されてはいけない。
    const instance = githubInstance({
      'QwenLM/Qwen-Code': { requireMention: false },
    });

    expect(Object.keys(draftFor(instance).groupOverrides)).toEqual([
      'qwenlm/qwen-code',
    ]);
  });

  // 【補足】キーが無い＝継承。'*'（全リポジトリ共通設定）から解決した値を下書きに入れてはいけない。
  it('reads an absent key as inherit rather than as the resolved default', () => {
    const instance = githubInstance({
      '*': { requireMention: false, senders: 'allowlist' },
      'qwenlm/qwen-code': {},
    });

    expect(draftFor(instance).groupOverrides['qwenlm/qwen-code']).toEqual({
      requireMention: '',
      senders: '',
      allowedUsers: '',
    });
  });

  it('round-trips an untouched channel without materializing inherited values', () => {
    // Writing the resolved default into every repository would freeze today's
    // inheritance and stop a later change to "*" from reaching them.
    // （訳）解決済みの既定値を各リポジトリに書き込むと現在の継承関係が固定され、
    // 後で "*" を変更しても各リポジトリに反映されなくなる。
    const groups = {
      '*': {
        requireMention: false,
        senders: 'allowlist',
        allowedUsers: ['op'],
      },
      'qwenlm/qwen-code': {},
      'acme/widgets': { dispatchMode: 'collect', groupHistoryLimit: 25 },
    };
    // Clone into the instance: comparing against the same reference would let
    // an in-place mutation of the stored config satisfy the assertion.
    // （訳）インスタンスには複製を渡す。同じ参照と比較すると、保存済み設定をその場で書き換える
    // バグがあってもアサーションが通ってしまうため。
    const instance = githubInstance(structuredClone(groups));

    const request = buildChannelUpsertRequest(
      GITHUB,
      draftFor(instance, 'qwenlm/qwen-code, acme/widgets'),
      'rev-2',
      instance,
    );

    expect(request.config['groups']).toEqual(groups);
  });

  it('keeps shapes the form cannot express when nothing was edited', () => {
    // An empty allowlist means "nobody", and a list with no policy beside it
    // inherits the policy but overrides the members. Neither may be normalized
    // away by a save the operator meant as a no-op.
    // （訳）空の allowlist は「誰も許可しない」を意味し、ポリシー無しでリストだけある形は
    // ポリシーを継承しつつメンバーだけ上書きする。運用者が何も変えないつもりの保存で、
    // これらが正規化されて消えてはいけない。
    const groups = {
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: [] },
      'acme/widgets': { allowedUsers: ['alice'] },
    };
    const instance = githubInstance(structuredClone(groups));

    const request = buildChannelUpsertRequest(
      GITHUB,
      draftFor(instance, 'qwenlm/qwen-code, acme/widgets'),
      'rev-2',
      instance,
    );

    expect(request.config['groups']).toEqual(groups);
  });

  // 【補足】フォームの文字列 'true'/'false' は真偽値として保存され、''（継承）に戻すとキー自体が削除されること。
  it('writes an explicit require-mention as a boolean and deletes it on inherit', () => {
    const instance = githubInstance({ 'qwenlm/qwen-code': {} });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].requireMention = 'false';
    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({ 'qwenlm/qwen-code': { requireMention: false } });

    draft.groupOverrides['qwenlm/qwen-code'].requireMention = 'true';
    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({ 'qwenlm/qwen-code': { requireMention: true } });

    draft.groupOverrides['qwenlm/qwen-code'].requireMention = '';
    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({ 'qwenlm/qwen-code': {} });
  });

  // 【補足】カンマ区切りの発言者リスト入力が文字列配列として保存されること。
  it('writes an explicit speaker allowlist as a string array', () => {
    const instance = githubInstance({ 'qwenlm/qwen-code': {} });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].senders = 'allowlist';
    draft.groupOverrides['qwenlm/qwen-code'].allowedUsers = 'alice, bob';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      'qwenlm/qwen-code': {
        senders: 'allowlist',
        allowedUsers: ['alice', 'bob'],
      },
    });
  });

  // 【補足】明示 allowlist のリストを空にしたら「誰も許可しない（[]）」として保存し、キー削除（= '*' からの継承）にしないこと。
  // 継承にしてしまうと '*' のメンバー（op）が許可され、意図せずアクセスが広がる。
  it('treats an emptied explicit allowlist as nobody, not as inherit', () => {
    const instance = githubInstance({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: ['alice'] },
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].allowedUsers = '';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: [] },
    });
  });

  it('writes nobody when a row is switched to an allowlist and the box is left empty', () => {
    // The operator changed only the policy, never the text. Omitting the key
    // would hand the channel-wide list back through the runtime's `??`
    // fallback, so the most restrictive action available would silently keep
    // the wider audience while the row claims "empty means nobody".
    // （訳）運用者はポリシーだけを変え、テキストは触っていない。ここでキーを省略すると、
    // 実行時の `??` フォールバックによってチャネル全体のリストが戻ってきてしまう。つまり最も厳しい
    // 操作のつもりが、行の表示は「空 = 誰も許可しない」なのに、黙ってより広い対象を許したままになる。
    const instance = githubInstance({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': {},
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].senders = 'allowlist';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: [] },
    });
  });

  it('keeps inheriting the member list when an untouched row already had an allowlist policy', () => {
    // A stored policy with no list legitimately means "allowlist, members
    // inherited". Writing [] here would narrow a channel nobody edited, so the
    // empty-list rule fires only when the operator actually changed the policy.
    // （訳）リスト無しで保存されたポリシーは「allowlist、メンバーは継承」という正当な意味を持つ。
    // ここで [] を書くと誰も編集していないチャネルを狭めてしまうため、空リストのルールは
    // 運用者が実際にポリシーを変更したときだけ発動する。
    const groups = {
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { senders: 'allowlist' },
    };
    const instance = githubInstance(structuredClone(groups));

    const request = buildChannelUpsertRequest(
      GITHUB,
      draftFor(instance),
      'rev-2',
      instance,
    );

    expect(request.config['groups']).toEqual(groups);
  });

  it('returns a repository to the channel-wide list when the policy is set back to inherit', () => {
    // The mirror of the case above. An empty array is not nullish, so leaving
    // it behind keeps denying everyone while the row reads "Inherit" and the
    // hint promises the channel-wide list is back.
    // （訳）上のケースの鏡像。空配列は nullish（null/undefined）ではないので、残したままだと
    // 行は「Inherit」と表示され、ヒントもチャネル全体のリストに戻ったと約束しているのに、全員を拒否し続ける。
    const instance = githubInstance({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: [] },
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].senders = '';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': {},
    });
  });

  it('keeps a typed speaker list when the policy is set back to inherit', () => {
    // The box still shows the list, so keeping it matches what the operator
    // sees; only an empty box means "no per-repository list".
    // （訳）入力欄にはまだリストが表示されているので、それを保持するのが運用者の見ている内容と一致する。
    // 入力欄が空のときだけ「リポジトリ単位のリスト無し」を意味する。
    const instance = githubInstance({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: ['alice'] },
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].senders = '';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { allowedUsers: ['alice'] },
    });
  });

  it('keeps a stored list when the policy moves to an allowlist without editing the text', () => {
    // A row that already carries members must not have them clobbered with []
    // just because the policy moved.
    // （訳）すでにメンバーを持つ行は、ポリシーが変わったというだけで [] に上書きされてはならない。
    const instance = githubInstance({
      'qwenlm/qwen-code': { senders: 'open', allowedUsers: ['alice'] },
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].senders = 'allowlist';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      'qwenlm/qwen-code': { senders: 'allowlist', allowedUsers: ['alice'] },
    });
  });

  // 【補足】requireMention と senders を両方 ''（継承）に戻すと、エントリは空オブジェクトになること。
  it('returns a stored require-mention and policy to inheritance', () => {
    const instance = githubInstance({
      'qwenlm/qwen-code': { requireMention: true, senders: 'open' },
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].requireMention = '';
    draft.groupOverrides['qwenlm/qwen-code'].senders = '';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({ 'qwenlm/qwen-code': {} });
  });

  it('writes a speaker list while the policy stays inherited', () => {
    // The reason the speaker box is shown for an inheriting row at all.
    // （訳）継承中の行にも発言者リスト欄が表示されている理由そのもの（ポリシーは継承しつつメンバーだけ上書きできる）。
    const instance = githubInstance({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': {},
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].allowedUsers = 'alice';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { allowedUsers: ['alice'] },
    });
  });

  // 【補足】継承ポリシーの行でリストを空にした場合は「誰も許可しない」ではなく、リポジトリ単位リストの削除（継承へ戻す）になること。
  it('drops the per-repository list when an inheriting row is cleared', () => {
    const instance = githubInstance({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { allowedUsers: ['alice'] },
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].allowedUsers = '';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': {},
    });
  });

  // 【補足】フォームが扱わないキー（dispatchMode / groupHistoryLimit）は、同じエントリの別キーを編集しても消えないこと。
  it('preserves unmodelled keys beside an edited one', () => {
    const instance = githubInstance({
      'qwenlm/qwen-code': { dispatchMode: 'collect', groupHistoryLimit: 25 },
    });
    const draft = draftFor(instance);

    draft.groupOverrides['qwenlm/qwen-code'].requireMention = 'false';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      'qwenlm/qwen-code': {
        dispatchMode: 'collect',
        groupHistoryLimit: 25,
        requireMention: false,
      },
    });
  });

  it('keeps the settings when the repository is retyped in another case', () => {
    const instance = githubInstance({
      // Unmodelled keys on purpose: with only `requireMention` the draft would
      // reproduce the entry even if the save path stopped folding the stored
      // keys, so the case-fold itself would go unwitnessed.
      // （訳）あえてフォーム対象外のキーを入れている。`requireMention` だけだと、保存経路が保存済みキーの
      // 大文字小文字の畳み込み（case-fold）をやめても下書きからエントリが再現されてしまい、
      // 畳み込み自体を検証できなくなるため。
      'QwenLM/Qwen-Code': {
        requireMention: false,
        dispatchMode: 'collect',
        groupHistoryLimit: 25,
      },
    });
    const draft = draftFor(instance, 'qwenlm/qwen-code');

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({
      'qwenlm/qwen-code': {
        requireMention: false,
        dispatchMode: 'collect',
        groupHistoryLimit: 25,
      },
    });
  });

  // 【補足】allowlist から外したリポジトリの上書きエントリは保存時に削除されること。
  it('drops the entry of a repository removed from the allowlist', () => {
    const instance = githubInstance({
      'qwenlm/qwen-code': { requireMention: false },
      'acme/widgets': { senders: 'open' },
    });
    const draft = draftFor(instance, 'qwenlm/qwen-code');

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({ 'qwenlm/qwen-code': { requireMention: false } });
  });

  it('keeps a row edit made before the policy was switched away from allowlist', () => {
    // The rows hide once the policy leaves Allowlist, but the draft still holds
    // the edit and the runtime keeps resolving these entries under open and
    // pairing. Rebuilding groups from the stored config would report success
    // while silently restoring the value the operator just changed.
    // （訳）ポリシーが Allowlist 以外になると行は非表示になるが、下書きには編集が残っており、
    // 実行時も open や pairing の下でこれらのエントリを解決し続ける。保存済み設定から groups を
    // 再構築すると、成功と報告しつつ運用者が今変更した値を黙って元に戻してしまう。
    const instance = githubInstance({
      '*': {},
      'acme/widgets': { requireMention: true },
    });
    const draft = draftFor(instance, 'acme/widgets');
    draft.groupOverrides['acme/widgets'].requireMention = 'false';
    draft.values.groupPolicy = 'pairing';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({ '*': {}, 'acme/widgets': { requireMention: false } });
  });

  it('still drops empty entries when the policy leaves allowlist', () => {
    // Projecting the edits must not start retaining entries that carry nothing:
    // acceptance criterion 9 keeps stored settings, not empty placeholders.
    // （訳）編集内容を反映する（projection）処理が、何も持たないエントリを残し始めてはならない。
    // 受け入れ基準 9 が保持を求めているのは保存済みの設定であり、空のプレースホルダーではない。
    const instance = githubInstance({
      '*': {},
      'acme/widgets': {},
      'qwenlm/qwen-code': { requireMention: true },
    });
    const draft = draftFor(instance, 'acme/widgets, qwenlm/qwen-code');
    draft.values.groupPolicy = 'open';

    expect(
      buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
        'groups'
      ],
    ).toEqual({ '*': {}, 'qwenlm/qwen-code': { requireMention: true } });
  });

  // 【補足】リポジトリ単位上書きは GitHub/GitLab 専用。チャット系（DingTalk）では groupOverrides を作らず、
  // グループ ID の大文字小文字も変えずに groups をそのまま往復させること（回帰防止）。
  it('leaves chat platforms reading and writing groups exactly as before', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'chat-bot',
      config: {
        type: 'dingtalk',
        clientId: 'id',
        clientSecret: 'secret',
        groupPolicy: 'allowlist',
        // Mixed case on purpose: chat group IDs are case-sensitive, so a
        // lower-cased fixture could not detect the repository case-fold
        // leaking into other platforms.
        // （訳）あえて大文字混在にしている。チャットのグループ ID は大文字小文字を区別するため、
        // 小文字だけのフィクスチャではリポジトリ用の case-fold が他プラットフォームに漏れても検出できない。
        groups: { 'Group-A': { requireMention: false } },
      },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);
    draft.allowedGroupIds = 'Group-A';

    expect(draft.groupOverrides).toEqual({});
    expect(
      buildChannelUpsertRequest(DINGTALK_WITH_ACCESS, draft, 'rev-2', instance)
        .config['groups'],
    ).toEqual({ 'Group-A': { requireMention: false } });
  });

  // 【補足】repositoryAllowlistIds は allowlist 入力から「実際に許可され得るリポジトリ ID」だけを
  // 小文字化・重複排除して返す（GitHub では owner/repo 形式以外を除外）。上書き行の一覧表示に使われる。
  it('names only the repositories the allowlist can actually admit', () => {
    expect(
      repositoryAllowlistIds(
        'QwenLM/qwen-code, qwen-code, acme/widgets, QwenLM/Qwen-Code',
        'github',
      ),
    ).toEqual(['qwenlm/qwen-code', 'acme/widgets']);
  });

  // 【補足】GitLab はサブグループを含む多階層パス（group/sub/project）を許容し、1 セグメントだけのものは除外すること。
  it('names nested GitLab project paths the allowlist can admit', () => {
    expect(
      repositoryAllowlistIds(
        'MyGroup/SubGroup/Project, mygroup/project, solo, a/b/c/d',
        'gitlab',
      ),
    ).toEqual(['mygroup/subgroup/project', 'mygroup/project', 'a/b/c/d']);
  });

  it('keeps GitHub strict to owner/repo while GitLab accepts nested paths', () => {
    // The same multi-segment id is rejected for GitHub (no repository has that
    // shape) but admitted for GitLab (a project in a subgroup).
    // （訳）同じ多セグメントの ID でも、GitHub では拒否（その形のリポジトリは存在しない）、
    // GitLab では許可（サブグループ内のプロジェクト）される。
    expect(repositoryAllowlistIds('owner/repo/extra', 'github')).toEqual([]);
    expect(repositoryAllowlistIds('owner/repo/extra', 'gitlab')).toEqual([
      'owner/repo/extra',
    ]);
  });

  // Invariant sweep over stored shapes x single-field edits, run through the
  // real save path. The cases above pin individual decisions; these assert the
  // rules those decisions have to keep holding for shapes nobody enumerated.
  // （訳）保存済みの形 × 単一フィールド編集の不変条件（invariant）スイープ。実際の保存経路を通して実行する。
  // 上のケースは個々の判断を固定するもので、こちらは誰も列挙していない形についても
  // それらの判断が守り続けるべきルールをアサートする。
  // 【補足】SWEEP_WILDCARD は '*' の設定、SWEEP_SENDERS / USERS / MENTION は各入力欄が取り得る値の候補。
  // sweepDraft / sweepGroups は「保存済み形 + 任意の行編集」を保存経路に通した結果の groups を返すヘルパー。
  const SWEEP_WILDCARD = {
    senders: 'allowlist',
    allowedUsers: ['op', 'release-bot'],
  };
  const SWEEP_SENDERS = ['', 'open', 'allowlist'] as const;
  const SWEEP_USERS = ['', 'alice', 'alice, bob'] as const;
  const SWEEP_MENTION = ['', 'true', 'false'] as const;

  function sweepDraft(stored: Record<string, unknown>) {
    const instance = githubInstance({
      '*': structuredClone(SWEEP_WILDCARD),
      'qwenlm/qwen-code': structuredClone(stored),
    });
    return { instance, draft: draftFor(instance) };
  }

  function sweepGroups(
    stored: Record<string, unknown>,
    override?: ChannelGroupOverrideDraft,
  ): Record<string, Record<string, unknown>> {
    const { instance, draft } = sweepDraft(stored);
    if (override) {
      draft.groupOverrides['qwenlm/qwen-code'] = override;
    }
    return buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
      'groups'
    ] as Record<string, Record<string, unknown>>;
  }

  // The runtime resolves each key per-repository -> "*" -> built-in, so an
  // absent list is the wildcard's members, not an empty set.
  // （訳）実行時は各キーを リポジトリ単位 → "*" → 組み込み既定 の順で解決するため、
  // リストが無いことは空集合ではなく、ワイルドカード（"*"）のメンバーを意味する。
  // 【補足】sweepAdmits はこの解決規則を模して、保存後のエントリで who が許可されるかを判定する。
  function sweepAdmits(entry: Record<string, unknown>, who: string): boolean {
    const policy =
      (entry['senders'] as string | undefined) ?? SWEEP_WILDCARD.senders;
    if (policy !== 'allowlist') {
      return true;
    }
    const members =
      (entry['allowedUsers'] as string[] | undefined) ??
      SWEEP_WILDCARD.allowedUsers;
    return members.includes(who);
  }

  // 【補足】行を編集しなければ、どの保存済み形も JSON 文字列として完全一致で保存し直されること。
  it('reproduces every stored shape byte-for-byte when the row is untouched', () => {
    const violations: string[] = [];
    for (const [name, stored] of SWEEP_SHAPES) {
      const saved = sweepGroups(stored)['qwenlm/qwen-code'];
      if (JSON.stringify(saved) !== JSON.stringify(stored)) {
        violations.push(
          `${name}: ${JSON.stringify(stored)} -> ${JSON.stringify(saved)}`,
        );
      }
    }
    expect(violations).toEqual([]);
  });

  // 【補足】入力欄が空のときダイアログが出すヒント（「誰も許可しない」or「チャネル全体のリストを継承」）が、
  // 実際に保存される内容と矛盾しないことを全組み合わせで検証する。
  it('keeps the empty-box hint honest about what the save admits', () => {
    const violations: string[] = [];
    for (const [name, stored] of SWEEP_SHAPES) {
      for (const senders of SWEEP_SENDERS) {
        for (const users of SWEEP_USERS) {
          for (const mention of SWEEP_MENTION) {
            // The dialog derives the hint from an EMPTY box, so sweep that
            // hypothetical rather than the draft the operator is typing in.
            // （訳）ダイアログは「空の」入力欄からヒントを導くので、運用者が入力中の下書きではなく、その仮定のケースをスイープする。
            const saved = sweepGroups(stored, {
              requireMention: mention,
              senders,
              allowedUsers: '',
            })['qwenlm/qwen-code'];
            const policy =
              (saved['senders'] as string | undefined) ??
              SWEEP_WILDCARD.senders;
            if (policy !== 'allowlist') {
              continue;
            }
            const members =
              (saved['allowedUsers'] as string[] | undefined) ??
              SWEEP_WILDCARD.allowedUsers;
            // Owning a list is what makes the hint say "nobody", so an owned
            // list has to be empty and an absent one has to inherit members.
            // （訳）ヒントが「誰も許可しない」となるのは自前のリストを持つ場合なので、自前のリストなら空、
            // リストが無いならメンバーを継承していなければならない。
            if (
              Array.isArray(saved['allowedUsers']) !==
              (members.length === 0)
            ) {
              violations.push(
                `${name} senders=${senders} users=${users} mention=${mention} ` +
                  `saved=${JSON.stringify(saved)}`,
              );
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  // 【補足】セキュリティ上最重要の不変条件: 行で明示的に求めない限り、許可されるユーザー集合が保存によって広がらないこと。
  // 保存前に拒否されていた who が保存後に許可されたら、それが「open を選んだ」「名前を入力した」等の
  // 明示的な拡大操作によるものかを askedWider で判定し、そうでなければ違反として記録する。
  it('never widens the admitted set without the row asking for it', () => {
    const violations: string[] = [];
    for (const [name, stored] of SWEEP_SHAPES) {
      const initialSenders =
        stored['senders'] === 'open' || stored['senders'] === 'allowlist'
          ? stored['senders']
          : '';
      for (const senders of SWEEP_SENDERS) {
        for (const users of SWEEP_USERS) {
          const saved = sweepGroups(stored, {
            requireMention: '',
            senders,
            allowedUsers: users,
          });
          const after = saved['qwenlm/qwen-code'];
          // Every identity any fixture names: the stored one, the typed ones,
          // and both channel-wide members a silent inheritance would admit.
          // （訳）フィクスチャに登場するすべての ID: 保存済みのもの、入力されたもの、そして黙って継承した場合に許可される
          // チャネル全体の 2 メンバー。
          for (const who of ['alice', 'bob', 'op', 'release-bot']) {
            if (sweepAdmits(stored, who) || !sweepAdmits(after, who)) {
              continue;
            }
            const askedWider =
              senders === 'open' ||
              (senders === '' && initialSenders === 'allowlist') ||
              users.split(',').some((user) => user.trim() === who) ||
              // Clearing the box under an INHERITED policy hands the repository
              // the channel-wide list, and the row's hint says exactly that. An
              // explicit allowlist is the opposite promise — empty means nobody
              // — so it must never be excused by the list it ended up without.
              // （訳）継承ポリシーのまま入力欄を空にすると、リポジトリにはチャネル全体のリストが渡り、行のヒントもそう表示する。
              // 明示 allowlist はその逆の約束（空 = 誰も許可しない）なので、結果的にリストを失ったことを理由に
              // 拡大が許容されてはならない。
              (users === '' &&
                after['senders'] !== 'allowlist' &&
                !Array.isArray(after['allowedUsers']));
            if (!askedWider) {
              violations.push(
                `${name} senders=${senders} users=${users} who=${who}: ` +
                  `${JSON.stringify(stored)} -> ${JSON.stringify(after)}`,
              );
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  // The dimension the sweep above missed: it only ever ran under Allowlist. The
  // runtime resolves senders and members without consulting groupPolicy, so the
  // policy a save lands on must not change what a row writes or who it admits.
  // （訳）上のスイープが見落としていた次元: それは Allowlist ポリシーの下でしか実行していなかった。
  // 実行時は groupPolicy を参照せずに senders とメンバーを解決するため、保存先のポリシーが何であっても、
  // 行が書き込む内容や許可する相手が変わってはならない。
  // 【補足】sweepPolicyGroups は「保存済みポリシー storedPolicy → 保存時ポリシー finalPolicy」の切り替えを
  // 加えた保存結果を返す。draftOnly は今回の編集で追加された（保存済みエントリの無い）リポジトリ acme/new 用。
  const SWEEP_POLICIES = ['allowlist', 'open', 'pairing', 'disabled'] as const;

  function sweepPolicyGroups(
    stored: Record<string, unknown>,
    storedPolicy: string,
    finalPolicy: string,
    override?: ChannelGroupOverrideDraft,
    draftOnly?: ChannelGroupOverrideDraft,
  ): Record<string, unknown> {
    const instance = githubInstance({
      '*': structuredClone(SWEEP_WILDCARD),
      'qwenlm/qwen-code': structuredClone(stored),
    });
    instance.config['groupPolicy'] = storedPolicy;
    const draft = draftFor(instance);
    draft.values['groupPolicy'] = finalPolicy;
    if (override) {
      draft.groupOverrides['qwenlm/qwen-code'] = override;
    }
    if (draftOnly) {
      // A repository typed during this visit: a draft with no stored entry,
      // which is the shape iterating storage alone cannot see.
      // （訳）今回の訪問中に入力されたリポジトリ: 保存済みエントリの無い下書きで、保存済みデータだけを
      // 反復しても見えない形。
      draft.allowedGroupIds = 'qwenlm/qwen-code, acme/new';
      draft.groupOverrides['acme/new'] = draftOnly;
    }
    return buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
      'groups'
    ] as Record<string, unknown>;
  }

  // An empty entry is membership under Allowlist and carries nothing once the
  // policy leaves it, so the two paths differ in whether they keep the key —
  // never in what it admits.
  // （訳）空のエントリは Allowlist 下では「メンバーである」印だが、ポリシーが Allowlist でなくなれば何も意味しない。
  // そのため 2 つの経路はキーを残すかどうかが異なるだけで、許可する対象は決して変わらない。
  // 【補足】sweepEntry はキーが無い場合を {} として扱い、両経路を同じ土俵で比較できるようにする。
  function sweepEntry(
    groups: Record<string, unknown>,
    repositoryId = 'qwenlm/qwen-code',
  ): Record<string, unknown> {
    return (groups[repositoryId] ?? {}) as Record<string, unknown>;
  }

  // 【補足】Allowlist→Allowlist で保存した結果を基準（reference）とし、保存済み/保存時ポリシーを変えても
  // 既存リポジトリ・新規リポジトリ（acme/new）のエントリ内容が同一であることを総当たりで検証する。
  it('writes the same repository entry whatever policy the save lands on', () => {
    const violations: string[] = [];
    for (const [name, stored] of SWEEP_SHAPES) {
      for (const senders of SWEEP_SENDERS) {
        for (const users of SWEEP_USERS) {
          const override: ChannelGroupOverrideDraft = {
            requireMention: '',
            senders,
            allowedUsers: users,
          };
          const reference = sweepPolicyGroups(
            stored,
            'allowlist',
            'allowlist',
            override,
            override,
          );
          for (const repositoryId of ['qwenlm/qwen-code', 'acme/new']) {
            const expected = JSON.stringify(
              sweepEntry(reference, repositoryId),
            );
            for (const storedPolicy of ['allowlist', 'open']) {
              for (const finalPolicy of SWEEP_POLICIES) {
                const actual = JSON.stringify(
                  sweepEntry(
                    sweepPolicyGroups(
                      stored,
                      storedPolicy,
                      finalPolicy,
                      override,
                      override,
                    ),
                    repositoryId,
                  ),
                );
                if (actual !== expected) {
                  violations.push(
                    `${name} ${repositoryId} senders=${senders} users=${users} ` +
                      `${storedPolicy}->${finalPolicy}: ${expected} -> ${actual}`,
                  );
                }
              }
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  // 【補足】行を編集せずポリシーだけを切り替えた保存で、各 ID の許可/拒否が保存前と変わらないこと。
  it('admits the same people after an untouched policy switch', () => {
    const violations: string[] = [];
    const identities = ['alice', 'bob', 'op', 'release-bot'];
    for (const [name, stored] of SWEEP_SHAPES) {
      for (const storedPolicy of ['allowlist', 'open']) {
        for (const finalPolicy of SWEEP_POLICIES) {
          const saved = sweepPolicyGroups(stored, storedPolicy, finalPolicy);
          for (const who of identities) {
            if (
              sweepAdmits(stored, who) !== sweepAdmits(sweepEntry(saved), who)
            ) {
              violations.push(
                `${name} ${storedPolicy}->${finalPolicy} who=${who}: ` +
                  `${JSON.stringify(stored)} -> ${JSON.stringify(saved)}`,
              );
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

// 【補足】ポリシーが Open / Pairing 等（Allowlist 以外）のときのリポジトリ単位設定の保存。
// 行が非表示でも実行時には効き続けるので、編集の取りこぼしや意図しないアクセス拡大が無いことを、
// admits()（実行時の解決規則の模倣）で「誰が許可されるか」まで確認する。
describe('Repository settings under a non-Allowlist policy', () => {
  // Per-repository senders and members are resolved without consulting
  // groupPolicy (ChannelBase.groupSendersFor / groupAllowedUsersFor), so these
  // entries keep deciding who may drive the agent under open and pairing. Each
  // case asserts the admitted set, not just the saved shape: every one of these
  // paths used to widen a repository while reporting a successful save.
  // （訳）リポジトリ単位の senders とメンバーは groupPolicy を参照せずに解決される
  // （ChannelBase.groupSendersFor / groupAllowedUsersFor）ため、これらのエントリは open や pairing の下でも
  // 誰がエージェントを操作できるかを決め続ける。各ケースは保存された形だけでなく許可される集合をアサートする:
  // これらの経路はどれも、かつては保存成功と報告しながらリポジトリのアクセスを広げてしまっていた。
  function admits(
    groups: Record<string, unknown>,
    repositoryId: string,
    who: string,
  ): boolean {
    const entry = (groups[repositoryId] ?? {}) as Record<string, unknown>;
    const wildcard = (groups['*'] ?? {}) as Record<string, unknown>;
    const policy = entry['senders'] ?? wildcard['senders'] ?? 'open';
    if (policy !== 'allowlist') return true;
    const members = (entry['allowedUsers'] ??
      wildcard['allowedUsers'] ??
      []) as string[];
    return members.includes(who);
  }

  function githubStored(
    groups: Record<string, unknown>,
    groupPolicy: string,
  ): DaemonChannelInstanceSnapshot {
    return {
      name: 'release-bot',
      config: { type: 'github', groupPolicy, groups },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
  }

  function savedGroups(
    instance: DaemonChannelInstanceSnapshot,
    edit: (draft: ReturnType<typeof createChannelEditorDraft>) => void,
  ) {
    const draft = createChannelEditorDraft(GITHUB, instance);
    edit(draft);
    expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual({});
    return buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance).config[
      'groups'
    ] as Record<string, unknown>;
  }

  it('keeps a row narrowed during a temporary switch on a channel stored Open', () => {
    // The alert tells the operator to switch back to Allowlist to edit a row, so
    // "switch, narrow, switch back, save" is a flow the UI invites. Gating the
    // write on the STORED policy dropped the edit and left the repository open.
    // （訳）警告表示は行を編集するには Allowlist に戻すよう運用者に促すので、「切り替え→絞り込み→元に戻す→保存」は
    // UI が誘導する操作フローである。書き込み可否を「保存済み」ポリシーで判定していたため、編集が捨てられ
    // リポジトリが open のまま残っていた。
    const instance = githubStored(
      { '*': { senders: 'open' }, 'acme/widgets': { senders: 'open' } },
      'open',
    );
    const groups = savedGroups(instance, (draft) => {
      draft.values['groupPolicy'] = 'open';
      draft.allowedGroupIds = 'acme/widgets';
      draft.groupOverrides['acme/widgets'] = {
        requireMention: '',
        senders: 'allowlist',
        allowedUsers: 'alice',
      };
    });

    expect(groups['acme/widgets']).toEqual({
      senders: 'allowlist',
      allowedUsers: ['alice'],
    });
    expect(admits(groups, 'acme/widgets', 'bob')).toBe(false);
    expect(admits(groups, 'acme/widgets', 'alice')).toBe(true);
  });

  it('keeps a repository added while Allowlist when the save lands on Open', () => {
    // Iterating stored groups alone cannot see a repository that only exists in
    // the draft, so its restriction vanished and it fell back to the wildcard.
    // （訳）保存済み groups だけを反復すると下書きにしか無いリポジトリが見えないため、その制限が消えて
    // ワイルドカード（"*"）にフォールバックしていた。
    const instance = githubStored(
      { '*': { senders: 'open' }, 'acme/widgets': {} },
      'allowlist',
    );
    const groups = savedGroups(instance, (draft) => {
      draft.values['groupPolicy'] = 'open';
      draft.allowedGroupIds = 'acme/widgets, acme/new';
      draft.groupOverrides['acme/new'] = {
        requireMention: '',
        senders: 'allowlist',
        allowedUsers: 'alice',
      };
    });

    expect(groups['acme/new']).toEqual({
      senders: 'allowlist',
      allowedUsers: ['alice'],
    });
    expect(admits(groups, 'acme/new', 'bob')).toBe(false);
  });

  it('leaves conflicting aliases as stored when only the policy moves', () => {
    // The draft keeps one entry per lower-cased id, so it cannot say which
    // spelling an edit was meant for. Projecting the last alias's draft onto
    // both turned an alice-only repository open while validation stayed silent,
    // because the conflict check only runs when the final policy is Allowlist.
    // （訳）下書きは小文字化した ID ごとに 1 エントリしか持たないため、編集がどの綴りに対するものか判別できない。
    // 最後のエイリアスの下書きを両方に反映すると、alice 専用だったリポジトリが open になるのに検証は何も言わなかった。
    // 衝突チェックは最終ポリシーが Allowlist のときしか実行されないためである。
    const instance = githubStored(
      {
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
        'Acme/Widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
        'acme/widgets': { senders: 'open' },
      },
      'allowlist',
    );
    const groups = savedGroups(instance, (draft) => {
      draft.values['groupPolicy'] = 'open';
    });

    expect(groups['Acme/Widgets']).toEqual({
      senders: 'allowlist',
      allowedUsers: ['alice'],
    });
    expect(groups['acme/widgets']).toEqual({ senders: 'open' });
    // The runtime prefers an exact key, and GitHub keeps the repository's case.
    // （訳）実行時は完全一致するキーを優先し、GitHub はリポジトリ名の大文字小文字を保持する。
    expect(admits(groups, 'Acme/Widgets', 'bob')).toBe(false);
  });

  // 【補足】ポリシーが Allowlist のままなら、大文字小文字違いの衝突エイリアスは従来どおり検証エラー（conflictingRepoAliases）になること。
  it('still refuses the same conflict when the policy stays Allowlist', () => {
    const instance = githubStored(
      {
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
        'Acme/Widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
        'acme/widgets': { senders: 'open' },
      },
      'allowlist',
    );
    const draft = createChannelEditorDraft(GITHUB, instance);

    expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual({
      allowedGroupIds: 'conflictingRepoAliases',
    });
  });

  // 【補足】非 Allowlist のチャネルを何も編集せず保存したら、groups がキー順を含めて完全一致で再現されること。
  it('reproduces an untouched non-Allowlist channel byte-for-byte', () => {
    const groups = {
      '*': { senders: 'open' },
      'acme/widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
      'acme/other': { dispatchMode: 'collect', groupHistoryLimit: 25 },
      'Acme/Mixed': { requireMention: false },
    };
    const instance = githubStored(structuredClone(groups), 'open');
    const draft = createChannelEditorDraft(GITHUB, instance);

    const saved = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance)
      .config['groups'];
    expect(JSON.stringify(saved)).toBe(JSON.stringify(groups));
  });

  it('keeps an already-empty entry when an unrelated edit lands on Open', () => {
    // The channel never had an allowlist, so its stored entries are not
    // membership markers this save may clean up. Dropping the empty one
    // rewrote settings.json on an edit that never touched groups. Admission is
    // the same either way — an absent key and an empty entry both fall through
    // to "*" — which is why this is about the file, not about access.
    // （訳）このチャネルは一度も allowlist を持たなかったので、保存済みエントリはこの保存で掃除してよい
    // メンバー印ではない。空のエントリを削除すると、groups に触れていない編集で settings.json が書き換わっていた。
    // 許可の結果はどちらでも同じ（キーが無いのも空エントリも "*" にフォールスルーする）なので、
    // これはアクセスの問題ではなくファイル内容の問題である。
    const stored = { '*': { senders: 'open' }, 'acme/widgets': {} };
    const instance = githubStored(structuredClone(stored), 'open');
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.values['baseUrl'] = 'https://ghe.example.com/api/v3';

    expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual({});
    const groups = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance)
      .config['groups'];
    expect(JSON.stringify(groups)).toBe(JSON.stringify(stored));
  });

  it('still drops a draft-only repository that carries no settings', () => {
    // Preserving stored empty entries must not materialize new ones: a
    // repository typed into the allowlist with nothing set has no entry to keep.
    // （訳）保存済みの空エントリを保持することが、新しいエントリの具体化につながってはならない:
    // 何も設定せず allowlist に入力しただけのリポジトリには、保持すべきエントリが無い。
    const instance = githubStored({ '*': { senders: 'open' } }, 'open');
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.allowedGroupIds = 'acme/widgets';

    const groups = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance)
      .config['groups'] as Record<string, unknown>;
    expect(Object.hasOwn(groups, 'acme/widgets')).toBe(false);
  });

  it('refuses a lone non-record repository entry and does not delete it', () => {
    // With only one spelling there is no alias ambiguity, so that exemption
    // does not apply — but an entry the form cannot represent is still not
    // ours to delete. Validation refuses the save and names it instead.
    // （訳）綴りが 1 つだけならエイリアスの曖昧さは無いので、その例外は当てはまらない。それでもフォームで
    // 表現できないエントリを勝手に削除してよいわけではない。代わりに検証が保存を拒否し、そのエントリ名を示す。
    // 【補足】invalidRepositoryGroupEntries はレコード（オブジェクト）でないリポジトリエントリのキー一覧を返す。
    const instance = githubStored(
      {
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
        'acme/widgets': 'hand-written-garbage',
      },
      'allowlist',
    );
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.values['groupPolicy'] = 'open';

    expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual({
      groupPolicy: 'invalidGroupEntry',
    });
    expect(invalidRepositoryGroupEntries(instance)).toEqual(['acme/widgets']);
    const groups = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance)
      .config['groups'] as Record<string, unknown>;
    expect(groups['acme/widgets']).toBe('hand-written-garbage');
  });

  it('does not invent repository entries for a chat platform', () => {
    // The union with the typed allowlist is repository-only: chat group ids are
    // case-sensitive and are not derived from that field once the policy leaves
    // Allowlist.
    // （訳）入力された allowlist との和集合を取るのはリポジトリ系だけ。チャットのグループ ID は大文字小文字を
    // 区別し、ポリシーが Allowlist でなくなった後はその欄から導出されない。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'chat-bot',
      config: {
        type: 'dingtalk',
        clientId: 'id',
        clientSecret: 'secret',
        groupPolicy: 'open',
        groups: {
          '*': { senders: 'open' },
          'Group-A': { requireMention: false },
        },
      },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(DINGTALK_WITH_ACCESS, instance);
    draft.allowedGroupIds = 'Group-A, Group-B';

    expect(
      buildChannelUpsertRequest(DINGTALK_WITH_ACCESS, draft, 'rev-2', instance)
        .config['groups'],
    ).toEqual({
      '*': { senders: 'open' },
      'Group-A': { requireMention: false },
    });
  });
});

// 【補足】同じリポジトリの大文字小文字違いの 2 つのキー（エイリアス）が食い違う設定を持つ場合の、ポリシー別の扱い。
// resolveEntry / aliasAdmits は実行時（ChannelBase.groupConfigFor）の解決順を模したヘルパー、
// aliasSave は「'Acme/Widgets' = upper, 'acme/widgets' = open」の保存済み設定に対し編集・ポリシー変更・検証・保存を行う。
describe('Conflicting repository aliases across policies', () => {
  // Two spellings of one repository that disagree. The draft keeps a single
  // lower-cased entry, so it cannot say which spelling an edit was meant for,
  // and the runtime resolves an exact own key first and only then falls back to
  // the first case-insensitive match (ChannelBase.groupConfigFor). Both facts
  // are load-bearing: an empty exact entry inherits "*", while deleting it lets
  // the fallback reach a wider alias.
  // （訳）同じリポジトリの 2 つの綴りが食い違うケース。下書きは小文字化した 1 エントリしか持たないので、
  // 編集がどちらの綴り向けか判別できない。また実行時はまず完全一致する自身のキーを解決し、無い場合にだけ
  // 大文字小文字を無視した最初の一致にフォールバックする（ChannelBase.groupConfigFor）。どちらの事実も重要で、
  // 空の完全一致エントリは "*" を継承するが、それを削除するとフォールバックがより広いエイリアスに届いてしまう。
  const ALIAS_WILDCARD = { senders: 'allowlist', allowedUsers: ['op'] };
  const OPEN_ALIAS = { senders: 'open' };
  const OTHER_POLICIES = ['open', 'pairing', 'disabled'] as const;

  function resolveEntry(
    groups: Record<string, unknown>,
    chatId: string,
  ): Record<string, unknown> {
    if (Object.hasOwn(groups, chatId)) {
      return groups[chatId] as Record<string, unknown>;
    }
    const normalized = chatId.toLowerCase();
    for (const [groupId, group] of Object.entries(groups)) {
      if (groupId.toLowerCase() === normalized) {
        return group as Record<string, unknown>;
      }
    }
    return {};
  }

  function aliasAdmits(
    groups: Record<string, unknown>,
    chatId: string,
    who: string,
  ): boolean {
    const entry = resolveEntry(groups, chatId);
    const wildcard = resolveEntry(groups, '*');
    const policy = entry['senders'] ?? wildcard['senders'] ?? 'open';
    if (policy !== 'allowlist') return true;
    const members = (entry['allowedUsers'] ??
      wildcard['allowedUsers'] ??
      []) as string[];
    return members.includes(who);
  }

  function aliasInstance(
    upper: unknown,
    storedPolicy: string,
  ): DaemonChannelInstanceSnapshot {
    return {
      name: 'release-bot',
      config: {
        type: 'github',
        groupPolicy: storedPolicy,
        groups: {
          '*': structuredClone(ALIAS_WILDCARD),
          'Acme/Widgets': structuredClone(upper),
          'acme/widgets': structuredClone(OPEN_ALIAS),
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
  }

  function aliasSave(
    upper: unknown,
    storedPolicy: string,
    finalPolicy: string,
    edit?: Partial<ChannelGroupOverrideDraft>,
  ) {
    const instance = aliasInstance(upper, storedPolicy);
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.values['groupPolicy'] = finalPolicy;
    if (edit) {
      draft.groupOverrides['acme/widgets'] = {
        ...draft.groupOverrides['acme/widgets'],
        ...edit,
      };
    }
    const errors = validateChannelEditorDraft(GITHUB, draft, [], instance);
    const groups = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance)
      .config['groups'] as Record<string, unknown>;
    return { errors, groups, stored: instance.config['groups'] };
  }

  it('keeps an empty ambiguous alias on an untouched Open save', () => {
    // The empty entry is what makes the exact key inherit the wildcard's
    // allowlist. Dropping it as "carrying nothing" hands the repository to the
    // open alias through the case-insensitive fallback, on a save that changed
    // nothing at all.
    // （訳）完全一致キーがワイルドカードの allowlist を継承するのは、この空エントリがあるから。
    // 「何も持たない」として削除すると、何も変えていない保存なのに、大文字小文字を無視したフォールバックで
    // リポジトリが open なエイリアスに渡ってしまう。
    const { errors, groups, stored } = aliasSave({}, 'open', 'open');

    expect(errors).toEqual({});
    expect(Object.hasOwn(groups, 'Acme/Widgets')).toBe(true);
    expect(groups['Acme/Widgets']).toEqual({});
    expect(JSON.stringify(groups)).toBe(JSON.stringify(stored));
    expect(
      aliasAdmits(stored as Record<string, unknown>, 'Acme/Widgets', 'bob'),
    ).toBe(false);
    expect(aliasAdmits(groups, 'Acme/Widgets', 'bob')).toBe(false);
  });

  it('refuses an edited ambiguous row once the policy leaves Allowlist', () => {
    // The visible row is the canonical id, which shows the open alias. Editing
    // it and switching away used to save successfully while discarding the
    // edit, so the hint's "Empty means nobody" never happened.
    // （訳）表示される行は正規 ID で、open なエイリアスの内容を表示している。それを編集して Allowlist から
    // 切り替えると、以前は編集を捨てたまま保存に成功し、ヒントの「空 = 誰も許可しない」が実現されなかった。
    for (const allowedUsers of ['', 'alice']) {
      const { errors } = aliasSave(
        { senders: 'allowlist', allowedUsers: ['alice'] },
        'allowlist',
        'open',
        { senders: 'allowlist', allowedUsers },
      );
      expect(errors).toEqual({ groupPolicy: 'conflictingRepoAliases' });
    }
  });

  // 【補足】曖昧な行では requireMention の編集だけでも、非 Allowlist への切り替え時に保存を拒否すること。
  it('refuses an edited mention on an ambiguous row too', () => {
    const { errors } = aliasSave(
      { senders: 'allowlist', allowedUsers: ['alice'] },
      'allowlist',
      'pairing',
      { requireMention: 'false' },
    );
    expect(errors).toEqual({ groupPolicy: 'conflictingRepoAliases' });
  });

  // 【補足】曖昧な行を編集せずポリシーだけ切り替えた場合は保存を許可し、両方の綴りを保存済みのまま残すこと。
  it('still saves an untouched ambiguous switch and keeps both spellings', () => {
    const { errors, groups, stored } = aliasSave(
      { senders: 'allowlist', allowedUsers: ['alice'] },
      'allowlist',
      'open',
    );

    expect(errors).toEqual({});
    expect(JSON.stringify(groups)).toBe(JSON.stringify(stored));
    expect(aliasAdmits(groups, 'Acme/Widgets', 'bob')).toBe(false);
  });

  // 【補足】Allowlist のままなら、編集の有無にかかわらず曖昧なエイリアスは allowedGroupIds の検証エラーになること。
  it('still refuses any ambiguous save while the policy is Allowlist', () => {
    const instance = aliasInstance({ senders: 'allowlist' }, 'allowlist');
    const draft = createChannelEditorDraft(GITHUB, instance);

    expect(validateChannelEditorDraft(GITHUB, draft, [], instance)).toEqual({
      allowedGroupIds: 'conflictingRepoAliases',
    });
  });

  it('refuses a hand-written non-record alias instead of deleting it', () => {
    // The store rejects a non-record group entry on every save, unchanged or
    // not — its tolerance covers the whole `groups` value, not an entry inside
    // it — so this cannot be promised as a no-op. Deleting the entry instead
    // would remove the exact key and let the case-insensitive fallback reach
    // the open alias. Refuse with the entry named, and still do not delete it.
    // （訳）ストアは変更の有無にかかわらず、すべての保存でレコードでないグループエントリを拒否する
    // （寛容に扱うのは `groups` 値全体であって、その中のエントリではない）ため、これを no-op（何もしない保存）として
    // 約束することはできない。かといってエントリを削除すると完全一致キーが消え、大文字小文字を無視した
    // フォールバックが open なエイリアスに届いてしまう。エントリ名を示して拒否し、それでも削除はしない。
    const { errors, groups, stored } = aliasSave(
      'hand-written-garbage',
      'open',
      'open',
    );

    expect(errors).toEqual({ groupPolicy: 'invalidGroupEntry' });
    expect(groups['Acme/Widgets']).toBe('hand-written-garbage');
    expect(JSON.stringify(groups)).toBe(JSON.stringify(stored));
    expect(
      aliasAdmits(stored as Record<string, unknown>, 'Acme/Widgets', 'bob'),
    ).toBe(false);
    expect(aliasAdmits(groups, 'Acme/Widgets', 'bob')).toBe(false);
  });

  it('still drops a non-ambiguous empty entry when the policy leaves Allowlist', () => {
    // The exemption is for aliases the draft cannot tell apart, not for every
    // empty entry: a lone repository returned to inherit must not leave a stub.
    // （訳）例外は下書きが区別できないエイリアスに対するもので、すべての空エントリが対象ではない:
    // 単独のリポジトリが継承に戻ったなら、空の残骸（stub）を残してはならない。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        groups: {
          '*': structuredClone(ALIAS_WILDCARD),
          'qwenlm/qwen-code': {},
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.values['groupPolicy'] = 'open';

    const groups = buildChannelUpsertRequest(GITHUB, draft, 'rev-2', instance)
      .config['groups'] as Record<string, unknown>;
    expect(Object.hasOwn(groups, 'qwenlm/qwen-code')).toBe(false);
  });

  // The alias dimension the earlier sweeps did not cross: every stored shape,
  // as the upper spelling, against a fixed open lower spelling, over every
  // stored and final policy. An untouched save must be a no-op and an edited
  // row must be refused — the two failures this path actually shipped.
  // （訳）これまでのスイープが掛け合わせていなかったエイリアスの次元: 保存済みのあらゆる形を大文字側の綴りとし、
  // 固定の open な小文字側の綴りと対にして、すべての保存済み/最終ポリシーで試す。未編集の保存は no-op でなければならず、
  // 編集された行は拒否されなければならない — この経路で実際に出荷されてしまった 2 種類の不具合。
  // 【補足】noopViolations は「未編集なのに内容・許可が変わった／拒否された」、editViolations は「編集したのに拒否されなかった」を集める。
  it('is a no-op untouched and refuses an edit, for every shape and policy', () => {
    const noopViolations: string[] = [];
    const editViolations: string[] = [];
    const identities = ['alice', 'bob', 'op'];
    for (const [name, shape] of SWEEP_SHAPES) {
      if (JSON.stringify(shape) === JSON.stringify(OPEN_ALIAS)) continue;
      for (const storedPolicy of ['allowlist', 'open']) {
        for (const finalPolicy of OTHER_POLICIES) {
          const untouched = aliasSave(shape, storedPolicy, finalPolicy);
          const label = `${name} ${storedPolicy}->${finalPolicy}`;
          if (
            JSON.stringify(untouched.groups) !==
            JSON.stringify(untouched.stored)
          ) {
            noopViolations.push(
              `${label}: ${JSON.stringify(untouched.stored)} -> ${JSON.stringify(untouched.groups)}`,
            );
          }
          if (Object.keys(untouched.errors).length > 0) {
            noopViolations.push(
              `${label} refused: ${JSON.stringify(untouched.errors)}`,
            );
          }
          for (const who of identities) {
            const before = aliasAdmits(
              untouched.stored as Record<string, unknown>,
              'Acme/Widgets',
              who,
            );
            if (before !== aliasAdmits(untouched.groups, 'Acme/Widgets', who)) {
              noopViolations.push(`${label} who=${who} admission changed`);
            }
          }
          // Whether an edit is real depends on the shape: the draft collapses
          // to the open alias, so "choose open" is a no-op for most shapes and
          // must still save. Assert both directions rather than assuming.
          // （訳）編集が実質的な変更かどうかは形に依存する: 下書きは open なエイリアスに畳まれるので、
          // 多くの形で「open を選ぶ」は no-op であり、保存できなければならない。決めつけず両方向をアサートする。
          const seeded = createChannelEditorDraft(
            GITHUB,
            aliasInstance(shape, storedPolicy),
          ).groupOverrides['acme/widgets'];
          for (const edit of [
            { senders: 'allowlist', allowedUsers: '' },
            { senders: 'allowlist', allowedUsers: 'carol' },
            { senders: 'open' },
            { requireMention: 'false' },
          ] as Array<Partial<ChannelGroupOverrideDraft>>) {
            const next = { ...seeded, ...edit };
            const changed =
              !seeded ||
              next.requireMention !== seeded.requireMention ||
              next.senders !== seeded.senders ||
              next.allowedUsers !== seeded.allowedUsers;
            const edited = aliasSave(shape, storedPolicy, finalPolicy, edit);
            if (changed) {
              if (edited.errors['groupPolicy'] !== 'conflictingRepoAliases') {
                editViolations.push(
                  `${label} edit=${JSON.stringify(edit)} errors=${JSON.stringify(edited.errors)}`,
                );
              }
            } else if (Object.keys(edited.errors).length > 0) {
              noopViolations.push(
                `${label} no-op edit=${JSON.stringify(edit)} refused: ${JSON.stringify(edited.errors)}`,
              );
            }
          }
        }
      }
    }
    expect(noopViolations).toEqual([]);
    expect(editViolations).toEqual([]);
  });
});

// 【補足】retainedRepositorySettings（保存後も効き続けるリポジトリ単位設定の一覧）の検証。ダイアログは
// ポリシーを Allowlist 以外にして保存するとき、この一覧を運用者に告知する。applies は「今も挙動を変えるか」。
// announce() は保存済み groups / ポリシーと編集から下書きを作り、その結果を返すヘルパー。
describe('Retained repository settings announcement', () => {
  function announce(
    storedGroups: Record<string, unknown>,
    storedPolicy: string,
    finalPolicy: string,
    edit?: (draft: ReturnType<typeof createChannelEditorDraft>) => void,
  ) {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'release-bot',
      config: {
        type: 'github',
        groupPolicy: storedPolicy,
        groups: storedGroups,
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(GITHUB, instance);
    draft.values['groupPolicy'] = finalPolicy;
    if (edit) edit(draft);
    return retainedRepositorySettings(GITHUB, draft, instance);
  }

  it('names a repository the save writes but storage has never seen', () => {
    // Typing a repository, narrowing its row and switching the policy away
    // writes an entry that keeps deciding who may drive it. Enumerating stored
    // groups named nothing, so the dialog reported success in silence.
    // （訳）リポジトリを入力して行を絞り込み、ポリシーを切り替えると、誰が操作できるかを決め続けるエントリが書き込まれる。
    // 保存済み groups だけを列挙すると何も挙がらず、ダイアログは黙って成功を報告していた。
    const named = announce(
      { '*': { senders: 'allowlist', allowedUsers: ['op'] } },
      'allowlist',
      'open',
      (draft) => {
        draft.allowedGroupIds = 'acme/widgets';
        draft.groupOverrides['acme/widgets'] = {
          requireMention: '',
          senders: 'allowlist',
          allowedUsers: 'alice',
        };
      },
    );

    expect(named).toEqual([{ repositoryId: 'acme/widgets', applies: true }]);
  });

  it('does not announce a speaker list the resolved policy makes inert', () => {
    // senderGateFor builds an allowlist only when the resolved policy is
    // allowlist, so an array beside an inherited open policy restricts nobody.
    // （訳）senderGateFor は解決後のポリシーが allowlist のときだけ allowlist を構築するので、
    // 継承した open ポリシーの横にある配列は誰も制限しない（applies: false）。
    const named = announce(
      {
        '*': { senders: 'open' },
        'acme/widgets': { allowedUsers: ['alice'] },
      },
      'allowlist',
      'open',
    );

    expect(named).toEqual([{ repositoryId: 'acme/widgets', applies: false }]);
  });

  // 【補足】フォーム対象外のキーしか無いエントリは、アクセス制御に影響しないので applies: false になること。
  it('does not announce an entry whose only keys are unmodelled', () => {
    const named = announce(
      { '*': { senders: 'open' }, 'acme/widgets': { groupHistoryLimit: 25 } },
      'allowlist',
      'open',
    );

    expect(named).toEqual([{ repositoryId: 'acme/widgets', applies: false }]);
  });

  // 【補足】エントリ固有の senders / requireMention が継承値と異なれば applies: true、同じなら false になること。
  it('announces an entry-level policy or mention that still changes behaviour', () => {
    const named = announce(
      {
        '*': { senders: 'open', requireMention: true },
        'acme/policy': { senders: 'allowlist', allowedUsers: ['alice'] },
        'acme/mention': { requireMention: false },
        'acme/same': { requireMention: true },
      },
      'allowlist',
      'open',
    );

    expect(named).toEqual([
      { repositoryId: 'acme/policy', applies: true },
      { repositoryId: 'acme/mention', applies: true },
      // Equal to the inherited value, so it changes nothing today.
      // （訳）継承値と同じなので、現時点では何も変えない。
      { repositoryId: 'acme/same', applies: false },
    ]);
  });

  // 【補足】リポジトリ単位のエントリが無ければ告知は空配列。
  it('announces nothing when the save keeps no repository settings', () => {
    expect(announce({ '*': { senders: 'open' } }, 'open', 'open')).toEqual([]);
  });
});

// 【補足】GitHub チャネルのポーリング間隔（pollInterval、ミリ秒）フィールド。新規時は未設定のままにする、
// 数値として保存、空でキー削除、範囲外（0 以下 / 1 日超）の拒否、既存の許容値で無関係な編集を妨げない、を検証する。
describe('GitHub poll interval', () => {
  const GITHUB_POLLING: DaemonChannelTypeDescriptor = {
    ...GITHUB,
    fields: [
      ...GITHUB.fields,
      {
        key: 'pollInterval',
        label: 'Poll Interval (ms)',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: 86_400_000,
        default: '60000',
      },
    ],
  };

  function pollingDraft(value?: number) {
    const instance: DaemonChannelInstanceSnapshot | undefined =
      value === undefined
        ? undefined
        : {
            name: 'release-bot',
            config: {
              type: 'github',
              groupPolicy: 'open',
              pollInterval: value,
            },
            secrets: { token: { present: true, source: 'literal' } },
            startsWithServe: false,
            runtime: { state: 'stopped' },
          };
    const draft = createChannelEditorDraft(GITHUB_POLLING, instance);
    draft.name = 'release-bot';
    draft.secrets.token = { operation: 'replace', value: 'ghp_test' };
    return { draft, instance };
  }

  it('leaves a new channel unset instead of persisting the descriptor default', () => {
    // The runtime owns the 60-second default. Writing it here would freeze
    // today's value into every channel created from the form.
    // （訳）60 秒の既定値は実行時側が持つ。ここで書き込むと、フォームから作られた全チャネルに現在の値が固定されてしまう。
    const { draft } = pollingDraft();

    expect(draft.values.pollInterval).toBe('');
    expect(
      buildChannelUpsertRequest(GITHUB_POLLING, draft, 'rev-1').config,
    ).not.toHaveProperty('pollInterval');
  });

  // 【補足】保存済みの数値は文字列として下書きに読み込まれ、入力値は数値に変換して保存されること。
  it('reads a stored interval and saves a typed one as a number', () => {
    const { draft, instance } = pollingDraft(30000);
    expect(draft.values.pollInterval).toBe('30000');

    draft.values.pollInterval = '45000';
    expect(
      buildChannelUpsertRequest(GITHUB_POLLING, draft, 'rev-2', instance)
        .config['pollInterval'],
    ).toBe(45000);
  });

  // 【補足】入力欄を空にすると pollInterval キーが削除され、実行時の既定値に戻ること。
  it('clears the key when the input is emptied', () => {
    const { draft, instance } = pollingDraft(30000);

    draft.values.pollInterval = '';

    expect(
      buildChannelUpsertRequest(GITHUB_POLLING, draft, 'rev-2', instance)
        .config,
    ).not.toHaveProperty('pollInterval');
  });

  // 【補足】exclusiveMinimum: 0 なので 0 は outOfRange、数値でない文字列は number エラーになること。
  it('rejects a non-positive interval', () => {
    const { draft } = pollingDraft();

    draft.values.pollInterval = '0';
    expect(validateChannelEditorDraft(GITHUB_POLLING, draft, [])).toEqual({
      pollInterval: 'outOfRange',
    });

    draft.values.pollInterval = 'soon';
    expect(validateChannelEditorDraft(GITHUB_POLLING, draft, [])).toEqual({
      pollInterval: 'number',
    });
  });

  it('rejects an interval above the ceiling that would become a hot loop', () => {
    // Node clamps a timeout above its 32-bit range to 1ms, so "once a month"
    // would poll in a tight loop and burn the API quota.
    // （訳）Node.js は 32 ビット範囲を超えるタイムアウトを 1ms に丸める（clamp）ため、「月 1 回」のつもりが
    // 密なループでポーリングし、API のクォータを使い果たしてしまう。
    const { draft } = pollingDraft();

    draft.values.pollInterval = '2592000000';
    expect(validateChannelEditorDraft(GITHUB_POLLING, draft, [])).toEqual({
      pollInterval: 'outOfRange',
    });

    draft.values.pollInterval = '86400000';
    expect(validateChannelEditorDraft(GITHUB_POLLING, draft, [])).toEqual({});
  });

  it('does not block an unrelated edit over a stored interval the runtime tolerates', () => {
    // PollingChannelBase falls back to 60s for a non-positive stored value and
    // clamps one above the ceiling, so a channel carrying 0, -5 or 300000000
    // works today. Declaring the field must not strand its operator on a
    // setting they never touched — both halves of the range, not just the floor.
    // （訳）PollingChannelBase は 0 以下の保存値なら 60 秒にフォールバックし、上限超えなら上限に丸めるので、
    // 0・-5・300000000 を持つチャネルも現状は動作する。フィールドを宣言したことで、運用者が触ってもいない設定のせいで
    // 保存できなくなってはならない — 下限だけでなく範囲の両端について。
    for (const stored of [0, -5, 300_000_000]) {
      const { draft, instance } = pollingDraft(stored);
      draft.values.useLocalGh = true;

      expect(
        validateChannelEditorDraft(GITHUB_POLLING, draft, [], instance),
      ).toEqual({});
      expect(
        buildChannelUpsertRequest(GITHUB_POLLING, draft, 'rev-2', instance)
          .config['pollInterval'],
      ).toBe(stored);
    }
  });

  // 【補足】ただし運用者が実際に入力した範囲外の値は、既存インスタンスでも拒否すること。
  it('still rejects an out-of-range interval the operator actually typed', () => {
    const { draft, instance } = pollingDraft(30000);

    draft.values.pollInterval = '0';
    expect(
      validateChannelEditorDraft(GITHUB_POLLING, draft, [], instance),
    ).toEqual({ pollInterval: 'outOfRange' });
  });
});

// 【補足】GitHub チャネルのリポジトリイベントフィルター（repoFilterMode: off / allowlist / blocklist と repoFilter リスト）。
// normalizeRepositoryFilterInput は貼り付けられた URL を owner/repo に短縮・小文字化・重複排除する共有正規化関数で、
// エディタ（検証）とデーモン（保存）で同じ結果になることが重要。リポジトリ以外の URL を誤って短縮しないことも検証する。
describe('GitHub repository event filter', () => {
  const REPO_FILTER: DaemonChannelTypeDescriptor = {
    ...GITHUB,
    fields: [
      ...GITHUB.fields,
      {
        key: 'baseUrl',
        label: 'Base URL',
        kind: 'string',
        envResolvable: true,
      },
      {
        key: 'repoFilterMode',
        label: 'Repository Filter',
        kind: 'enum',
        default: 'off',
        options: [
          { value: 'off', label: 'off' },
          { value: 'allowlist', label: 'allowlist' },
          { value: 'blocklist', label: 'blocklist' },
        ],
      },
      {
        key: 'repoFilter',
        label: 'Filtered Repositories',
        kind: 'string-list',
      },
    ],
  };

  function filterDraft(
    mode: string,
    list: string,
    instance?: DaemonChannelInstanceSnapshot,
  ): ChannelEditorDraft {
    const draft = createChannelEditorDraft(REPO_FILTER, instance);
    draft.name = 'my-bot';
    draft.values.useLocalGh = true;
    draft.values.repoFilterMode = mode;
    draft.values.repoFilter = list;
    return draft;
  }

  describe('normalizeRepositoryFilterInput', () => {
    // 【補足】github.com のリポジトリ URL（PR などのサブパス付き含む）が owner/repo に短縮され、重複が除かれること。
    it('shortens pasted GitHub web URLs to owner/repo', () => {
      expect(
        normalizeRepositoryFilterInput(
          'https://github.com/Octo/Repo, https://github.com/Octo/Repo/pull/123, octo/repo',
        ),
      ).toBe('octo/repo');
    });

    it('shortens URLs on the GHES host derived from baseUrl', () => {
      expect(
        normalizeRepositoryFilterInput(
          'https://ghe.example.com/octo/repo.git/',
          'https://ghe.example.com/api/v3',
        ),
      ).toBe('octo/repo');
      // Without the channel's baseUrl, the same host is not shortenable.
      // （訳）チャネルの baseUrl が無ければ、同じホストでも短縮できない。
      expect(
        normalizeRepositoryFilterInput(
          'https://ghe.example.com/octo/repo.git/',
        ),
      ).toBe('https://ghe.example.com/octo/repo.git/');
    });

    it('does not shorten URLs on hosts other than the channel GitHub host', () => {
      // The structural half of the guard: the first two path segments of an
      // arbitrary host are not a repository. Each of these once shortened to
      // a plausible owner/repo that both validators accepted.
      // （訳）ガードの構造的な半分: 任意のホストのパス先頭 2 セグメントはリポジトリではない。
      // これらはいずれも、かつてもっともらしい owner/repo に短縮され、両方の検証関数に受け入れられていた。
      const foreign = [
        'https://api.github.com/repos/octo/repo',
        'https://api.github.com/repos/QwenLM/qwen-code/issues/42',
        'https://gist.github.com/octocat/6cad1f0e5d3b2a9c',
        'https://gitlab.com/group/project',
      ];
      for (const url of foreign) {
        expect(normalizeRepositoryFilterInput(url)).toBe(url.toLowerCase());
        expect(
          validateChannelEditorDraft(
            REPO_FILTER,
            filterDraft('allowlist', url),
            [],
          ),
        ).toEqual({ repoFilter: 'invalidRepoId' });
      }
    });

    // 【補足】クエリ文字列（?tab=...）やフラグメント（#readme）付きの URL も owner/repo に短縮されること。
    it('shortens URLs carrying a query or fragment', () => {
      expect(
        normalizeRepositoryFilterInput(
          'https://github.com/Octo/Repo?tab=readme-ov-file, https://github.com/Octo/Repo#readme',
        ),
      ).toBe('octo/repo');
    });

    it('rejects REST-shaped URLs on the channel own API host', () => {
      // The host gate must not re-admit the channel's own API host: with
      // baseUrl set, a REST URL (the shape `gh api` prints) must pass through
      // for validation to reject, not shorten to `repos/octo` or `api/v3`.
      // （訳）ホストのゲートがチャネル自身の API ホストを再び許してはならない: baseUrl が設定されていても、
      // REST の URL（`gh api` が出力する形）は短縮せずにそのまま通し、検証で拒否させる。`repos/octo` や `api/v3` に短縮してはいけない。
      const cases = [
        ['https://api.github.com/repos/octo/repo', 'https://api.github.com'],
        [
          'https://ghe.example.com/api/v3/repos/octo/repo',
          'https://ghe.example.com/api/v3',
        ],
      ];
      for (const [url, baseUrl] of cases) {
        expect(normalizeRepositoryFilterInput(url!, baseUrl)).toBe(
          url!.toLowerCase(),
        );
        const draft = filterDraft('allowlist', url!);
        draft.values.baseUrl = baseUrl!;
        expect(validateChannelEditorDraft(REPO_FILTER, draft, [])).toEqual({
          repoFilter: 'invalidRepoId',
        });
      }
    });

    // 【補足】文章からコピーした URL の末尾の句読点（. や )）を取り除いて短縮すること。
    it('strips trailing sentence punctuation from a pasted URL', () => {
      expect(
        normalizeRepositoryFilterInput(
          'https://github.com/octo/repo., https://github.com/octo/repo)',
        ),
      ).toBe('octo/repo');
      expect(
        validateChannelEditorDraft(
          REPO_FILTER,
          filterDraft('blocklist', 'https://github.com/octo/repo.'),
          [],
        ),
      ).toEqual({});
    });

    it('binds the GHES host through both the validator and the save path', () => {
      // Dropping either baseUrl argument must fail here: the validator would
      // reject the paste while the save path still shortens it (or vice
      // versa) — the editor/daemon divergence the shared normalizer prevents.
      // （訳）どちらかの baseUrl 引数を落とすとここで失敗しなければならない: 検証関数は貼り付けを拒否するのに保存経路は
      // 短縮する（あるいはその逆）という、エディタとデーモンの食い違いを共有の正規化関数が防いでいる。
      const instance: DaemonChannelInstanceSnapshot = {
        name: 'my-bot',
        config: {
          type: 'github',
          useLocalGh: true,
          baseUrl: 'https://ghe.example.com/api/v3',
        },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'stopped' },
      };
      const draft = filterDraft(
        'blocklist',
        'https://ghe.example.com/octo/repo',
        instance,
      );
      expect(
        validateChannelEditorDraft(REPO_FILTER, draft, [], instance),
      ).toEqual({});
      const request = buildChannelUpsertRequest(
        REPO_FILTER,
        draft,
        'rev-1',
        instance,
      );
      expect(request.config['repoFilter']).toEqual(['octo/repo']);
    });

    it('does not shorten non-repository GitHub URLs', () => {
      // Regression pins for the measured verify-round shapes: each of these
      // once shortened to a plausible-but-nonexistent owner/repo that both
      // validators accepted — fatal under an allowlist. The capitalized
      // variant pins the guard's own lowercasing of the path root.
      // （訳）検証ラウンドで計測された形に対する回帰防止の固定テスト: これらはいずれも、かつては実在しない
      // もっともらしい owner/repo に短縮され、両方の検証関数に受け入れられていた — allowlist 下では致命的。
      // 大文字の変種は、ガード自身がパスの先頭を小文字化していることを固定する。
      const hostile = [
        'https://github.com/orgs/community',
        'https://github.com/Orgs/community',
        'https://github.com/settings/profile',
        'https://github.com/apps/renovate',
        'https://github.com/features/copilot',
        'https://github.com/trending/typescript',
        'https://github.com/pricing/enterprise',
        'https://github.com/advisories/GHSA-xxxx-xxxx-xxxx',
        'https://github.com/copilot/c/abc123',
      ];
      for (const url of hostile) {
        expect(normalizeRepositoryFilterInput(url)).toBe(url.toLowerCase());
        expect(
          validateChannelEditorDraft(
            REPO_FILTER,
            filterDraft('allowlist', url),
            [],
          ),
        ).toEqual({ repoFilter: 'invalidRepoId' });
      }
    });

    it('pins the whole reserved-area set, not a sample of it', () => {
      // A snapshot over every member: removing any root from the set fails
      // here, which the it.each enumeration alone cannot witness (it would
      // simply run one case fewer).
      // （訳）全メンバーに対するスナップショット: 集合から予約パスを 1 つでも削除するとここで失敗する。
      // これは it.each の列挙だけでは検出できない（単にケースが 1 つ減って実行されるだけ）。
      // 【補足】GITHUB_RESERVED_URL_PATHS は github.com 上でリポジトリ所有者名として解釈してはいけない予約パス（orgs, settings など）の集合。
      expect([...GITHUB_RESERVED_URL_PATHS].sort()).toEqual(
        [
          'about',
          'account',
          'accounts',
          'advisories',
          'apps',
          'codespaces',
          'collections',
          'contact',
          'copilot',
          'customer-stories',
          'discussions',
          'enterprise',
          'enterprises',
          'events',
          'explore',
          'features',
          'followers',
          'following',
          'issues',
          'join',
          'login',
          'logout',
          'marketplace',
          'mobile',
          'new',
          'notifications',
          'orgs',
          'organizations',
          'password_reset',
          'premium-support',
          'pricing',
          'pulls',
          'readme',
          'search',
          'security',
          'sessions',
          'settings',
          'signup',
          'site',
          'sponsors',
          'stars',
          'team',
          'topics',
          'trending',
          'users',
          'watching',
        ].sort(),
      );
    });

    it.each([...GITHUB_RESERVED_URL_PATHS])(
      'rejects every reserved GitHub area root: %s',
      (root) => {
        // Enumerates the whole guard set so a newly added root is covered the
        // moment it lands, instead of waiting for a hand-picked fixture.
        // （訳）ガード集合全体を列挙するので、新しく追加された予約パスも手作業でフィクスチャを足すのを待たず、追加した瞬間から網羅される。
        const url = `https://github.com/${root}/some-page`;
        expect(normalizeRepositoryFilterInput(url)).toBe(url);
        expect(
          validateChannelEditorDraft(
            REPO_FILTER,
            filterDraft('blocklist', url),
            [],
          ),
        ).toEqual({ repoFilter: 'invalidRepoId' });
      },
    );

    // 【補足】URL でない普通の owner/repo 入力も小文字化・重複排除されること。
    it('lowercases and deduplicates plain entries', () => {
      expect(
        normalizeRepositoryFilterInput('Owner/Repo, owner/repo, other/repo'),
      ).toBe('owner/repo, other/repo');
    });

    // 【補足】正規化関数は不正な入力を捨てずにそのまま返し、どれが不正かは検証関数が示す（空白のみは空文字列）。
    it('passes non-URL entries through for validation to name', () => {
      expect(normalizeRepositoryFilterInput('not-a-repo, a/b')).toBe(
        'not-a-repo, a/b',
      );
      expect(normalizeRepositoryFilterInput('  ')).toBe('');
    });
  });

  // 【補足】フィルターが有効なのは allowlist / blocklist のときだけ（off や未設定は無効）。
  it('isRepoFilterActive only accepts the two list modes', () => {
    expect(isRepoFilterActive('allowlist')).toBe(true);
    expect(isRepoFilterActive('blocklist')).toBe(true);
    expect(isRepoFilterActive('off')).toBe(false);
    expect(isRepoFilterActive(undefined)).toBe(false);
  });

  // 【補足】新規作成時もキーの無い既存インスタンスも、フィルターモードの初期値は off になること。
  it('seeds Off for a new draft and for an instance without the keys', () => {
    expect(createChannelEditorDraft(REPO_FILTER).values.repoFilterMode).toBe(
      'off',
    );
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'my-bot',
      config: { type: 'github', useLocalGh: true },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    expect(
      createChannelEditorDraft(REPO_FILTER, instance).values.repoFilterMode,
    ).toBe('off');
  });

  // 【補足】モードが有効なのにリストが空（空白のみ含む）なら repoFilterRequired エラーになること。
  it('requires a non-empty list while a mode is active', () => {
    expect(
      validateChannelEditorDraft(REPO_FILTER, filterDraft('allowlist', ''), []),
    ).toEqual({ repoFilter: 'repoFilterRequired' });
    expect(
      validateChannelEditorDraft(
        REPO_FILTER,
        filterDraft('blocklist', '  '),
        [],
      ),
    ).toEqual({ repoFilter: 'repoFilterRequired' });
  });

  // 【補足】正規化後も owner/repo 形式でないエントリは invalidRepoId になること。
  it('rejects entries that are not owner/repo after normalization', () => {
    expect(
      validateChannelEditorDraft(
        REPO_FILTER,
        filterDraft('blocklist', 'not-a-repo'),
        [],
      ),
    ).toEqual({ repoFilter: 'invalidRepoId' });
  });

  // 【補足】PR URL の貼り付けは受け入れ、off のときはリストの内容を検証しないこと。
  it('accepts pasted URLs and ignores the list while off', () => {
    expect(
      validateChannelEditorDraft(
        REPO_FILTER,
        filterDraft('allowlist', 'https://github.com/Octo/Repo/pull/1'),
        [],
      ),
    ).toEqual({});
    expect(
      validateChannelEditorDraft(
        REPO_FILTER,
        filterDraft('off', 'not-a-repo'),
        [],
      ),
    ).toEqual({});
  });

  // 【補足】保存リクエストではリストが正規化済みの配列として送られること。
  it('normalizes the list in the save payload while a mode is active', () => {
    const request = buildChannelUpsertRequest(
      REPO_FILTER,
      filterDraft(
        'blocklist',
        'https://github.com/Octo/Repo/pull/9, Other/Repo',
      ),
      'rev-1',
    );
    expect(request.config['repoFilterMode']).toBe('blocklist');
    expect(request.config['repoFilter']).toEqual(['octo/repo', 'other/repo']);
  });

  // 【補足】モードが off の間は、保存済みのリスト（一時的に「駐車」されたもの）を正規化せず保存済みのまま保持すること。
  // 再び有効化したときに運用者のリストが復元できるようにするため。
  it('keeps a parked list exactly as stored while the mode is off', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'my-bot',
      config: {
        type: 'github',
        useLocalGh: true,
        repoFilterMode: 'off',
        repoFilter: ['Owner/Parked'],
      },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(REPO_FILTER, instance);
    draft.name = 'my-bot';
    const request = buildChannelUpsertRequest(
      REPO_FILTER,
      draft,
      'rev-1',
      instance,
    );
    expect(request.config['repoFilter']).toEqual(['Owner/Parked']);
  });
});

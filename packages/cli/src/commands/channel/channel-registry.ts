// 【補足】このファイルの役割: チャネル種別（type: "telegram" 等）→ チャネルプラグイン（ChannelPlugin）の
// レジストリ（登録簿）。組み込みチャネルは初回利用時に動的 import で一括読み込みし、拡張機能（extension）が
// 提供するチャネルは runtime.ts から registerPlugin() で追加登録される。
// 主な利用者:
//   - config-utils.ts の parseChannelConfig()（getPlugin / supportedTypes で type を検証）
//   - packages/cli/src/serve/routes/workspace-channel-management.ts（supportedChannelCatalog で
//     Web UI の設定フォーム用のフィールド定義一覧を返す）
// また、プラグインが宣言する「管理用メタデータ」（Web UI のフォーム定義など）を登録時に厳しく検証し、
// 不正なら管理機能だけを外して登録する（チャネル本体の動作は止めない）。
import type {
  ChannelConfigFieldDescriptor,
  ChannelConfigFieldKind,
  ChannelPlugin,
  SessionScope,
} from '@qwen-code/channel-base';
import { CHANNEL_OUTPUT_MODE_FIELD } from '@qwen-code/channel-base';
import { MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';

// 【補足】Web UI（チャネル管理画面）に返すチャネル種別の説明。manageable は UI から設定可能か、
// fields は設定フォームの項目定義、outboundOnly は送信専用（受信しない webhook 型など）を表す。
export interface ChannelTypeDescriptor {
  type: string;
  displayName: string;
  manageable: boolean;
  supportsQrLogin?: boolean;
  fields: readonly ChannelConfigFieldDescriptor[];
  outboundOnly?: boolean;
  defaultDeliveryTarget?: ChannelPlugin['defaultDeliveryTarget'];
}

// 【補足】モジュールスコープの状態（Java でいう static フィールド相当）。registry はプロセス内で共有される。
// builtinsPromise は組み込みプラグイン読み込みの Promise をキャッシュし、同時に何度呼ばれても
// 読み込みが 1 回だけ行われるようにする（非同期版のシングルトン初期化）。
// UNSAFE_OBJECT_KEYS はプロトタイプ汚染を防ぐため、設定キーとして禁止する名前。
const registry = new Map<string, ChannelPlugin>();
let builtinsPromise: Promise<void> | null = null;
export const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const FIELD_KINDS: ReadonlySet<ChannelConfigFieldKind> = new Set([
  'string',
  'secret',
  'boolean',
  'number',
  'enum',
  'string-list',
  'record',
  'object',
]);

// 【補足】どのチャネルにも共通するアクセス制御系の設定項目（Web UI のフォーム定義）。
// privatePolicy（DM を誰が始められるか）と groupPolicy（どのグループで使えるか）は
// disabled / pairing（ペアリング承認制）/ allowlist / open から選ぶ。既定値はそれぞれ pairing と disabled で、
// 安全側（勝手に誰でも使えない）になっている。プラグインが同じキーを自前で宣言していればそちらを優先する。
const SHARED_ACCESS_FIELDS: readonly ChannelConfigFieldDescriptor[] = [
  {
    key: 'messageRoutes',
    label: 'Message Routes',
    kind: 'record',
    description:
      'Map message prefixes to instructions in separate route sessions',
  },
  {
    key: 'defaultMessageRoute',
    label: 'Default Message Route',
    kind: 'string',
    description:
      'Route unmatched messages through this configured message route',
  },
  {
    key: 'privatePolicy',
    label: 'Private Policy',
    kind: 'enum',
    required: true,
    default: 'pairing',
    description: 'Controls who can start direct conversations',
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
    description: 'Stable user IDs allowed without pairing',
  },
  {
    key: 'groupPolicy',
    label: 'Group Policy',
    kind: 'enum',
    required: true,
    default: 'disabled',
    description: 'Controls which group conversations can use this Channel',
    options: [
      { value: 'disabled', label: 'Disabled' },
      { value: 'pairing', label: 'Pairing' },
      { value: 'allowlist', label: 'Allowlist' },
      { value: 'open', label: 'Open' },
    ],
  },
  {
    key: 'operators',
    label: 'Session Operators',
    kind: 'string-list',
    description:
      'User IDs who may approve tool use and run /cancel, /clear or /loop in shared sessions; empty grants no shared-session operator permissions',
  },
];

// 【補足】sessionScope（会話をどの単位でエージェントのセッションに対応付けるか）の選択肢。
// user=利用者×チャットごと / thread=スレッドごと（旧形式）/ chat_thread=チャット×スレッドごと / single=全員で 1 つ。
const SESSION_SCOPE_OPTIONS: ReadonlyArray<{
  value: SessionScope;
  label: string;
}> = [
  { value: 'user', label: 'Per User and Chat' },
  { value: 'thread', label: 'Per Thread (Legacy)' },
  { value: 'chat_thread', label: 'Per Chat and Thread' },
  { value: 'single', label: 'One Shared Session' },
];

// 【補足】プラグイン固有のフィールド定義に、共通項目（outputMode・アクセス制御・sessionScope・
// multiSession・instructions）を「プラグインが宣言していなければ」付け足して返す。
// sessionScope を宣言していても既定値が無ければ、プラグインの defaultSessionScope を補う。
function managementFieldsWithSharedControls(
  fields: readonly ChannelConfigFieldDescriptor[],
  defaultSessionScope: SessionScope,
  supportsOutputMode: boolean,
): readonly ChannelConfigFieldDescriptor[] {
  const declared = new Set(fields.map((field) => field.key));
  const normalizedFields = fields.map((field) =>
    field.key === 'sessionScope' && field.default === undefined
      ? { ...field, default: defaultSessionScope }
      : field,
  );
  return [
    ...normalizedFields,
    ...(supportsOutputMode ? [CHANNEL_OUTPUT_MODE_FIELD] : []),
    ...SHARED_ACCESS_FIELDS.filter((field) => !declared.has(field.key)),
    ...(declared.has('sessionScope')
      ? []
      : [
          {
            key: 'sessionScope',
            label: 'Session Scope',
            kind: 'enum' as const,
            required: true,
            default: defaultSessionScope,
            description:
              'Controls how conversations share persistent agent sessions',
            options: SESSION_SCOPE_OPTIONS,
          },
        ]),
    ...(declared.has('multiSession')
      ? []
      : [
          {
            key: 'multiSession',
            label: 'Named Sessions',
            kind: 'boolean' as const,
            description:
              'Retain an owner-scoped catalog of named tasks in daemon-managed mode',
          },
        ]),
    ...(declared.has('instructions')
      ? []
      : [
          {
            key: 'instructions',
            label: 'Instructions',
            kind: 'string' as const,
            multiline: true,
            description:
              'Guidance injected into each channel session context; some channels replace their own default guidance when this is set',
          },
        ]),
  ];
}

// 【補足】フィールド定義の配列を検証する（キーの空・重複を禁止）。object 型のフィールドは
// properties を持てるので、assertManagementField と相互再帰で入れ子も検証する（nested=true）。
function assertManagementFields(
  fields: readonly ChannelConfigFieldDescriptor[],
  parentPath?: string,
  nested = false,
): void {
  const seen = new Set<string>();
  for (const field of fields) {
    const path = parentPath ? `${parentPath}.${field.key}` : field.key;
    if (typeof field.key !== 'string' || field.key.length === 0) {
      throw new Error(
        `Channel field "${path}" must declare a non-empty string key.`,
      );
    }
    if (seen.has(field.key)) {
      throw new Error(`Channel field "${path}" is declared more than once.`);
    }
    seen.add(field.key);
    assertManagementField(field, path, nested);
  }
}

// 【補足】フィールド定義 1 件の検証。プラグイン（拡張機能由来のこともある）は信頼できない入力として扱い、
// 主に次を確認する: kind が既知か / 予約キー（__proto__, type, outputMode）を使っていないか /
// secret や環境変数展開が入れ子で使われていないか / 数値の min・max が矛盾しないか /
// enum の選択肢が空・重複でなく既定値が選択肢に含まれるか / object 型が properties を持つか。
function assertManagementField(
  field: ChannelConfigFieldDescriptor,
  path: string,
  nested: boolean,
): void {
  if (!FIELD_KINDS.has(field.kind)) {
    throw new Error(
      `Channel field "${path}" declares an unknown kind "${field.kind}".`,
    );
  }
  if (UNSAFE_OBJECT_KEYS.has(field.key)) {
    throw new Error(`Channel field "${path}" cannot use a reserved key.`);
  }
  if (!nested && field.key === 'type') {
    throw new Error(
      `Channel field "${path}" cannot use the reserved key "type".`,
    );
  }
  if (!nested && field.key === 'outputMode') {
    throw new Error(
      'Channel field "outputMode" is shared; declare supportsOutputMode instead.',
    );
  }
  if (typeof field.label !== 'string' || field.label.length === 0) {
    throw new Error(`Channel field "${path}" must declare a string label.`);
  }
  if (
    field.description !== undefined &&
    typeof field.description !== 'string'
  ) {
    throw new Error(
      `Channel field "${path}" must declare a string description.`,
    );
  }
  if (field.default !== undefined && typeof field.default !== 'string') {
    throw new Error(`Channel field "${path}" must declare a string default.`);
  }
  const envResolvable = Boolean(field.envResolvable);
  const required = Boolean(field.required);
  if (field.kind === 'secret' && nested) {
    throw new Error(`Channel field "${path}" cannot declare a nested secret.`);
  }
  if (
    envResolvable &&
    (nested || (field.kind !== 'string' && field.kind !== 'secret'))
  ) {
    throw new Error(
      `Channel field "${path}" cannot resolve environment references.`,
    );
  }
  const exclusiveMinimum = (field as { exclusiveMinimum?: unknown })
    .exclusiveMinimum;
  if (exclusiveMinimum !== undefined) {
    if (field.kind !== 'number') {
      throw new Error(
        `Channel field "${path}" can only declare exclusiveMinimum on number fields.`,
      );
    }
    if (
      typeof exclusiveMinimum !== 'number' ||
      !Number.isFinite(exclusiveMinimum)
    ) {
      throw new Error(
        `Channel field "${path}" must declare a finite exclusiveMinimum.`,
      );
    }
  }
  const minimum = (field as { minimum?: unknown }).minimum;
  if (minimum !== undefined) {
    if (field.kind !== 'number') {
      throw new Error(
        `Channel field "${path}" can only declare minimum on number fields.`,
      );
    }
    if (typeof minimum !== 'number' || !Number.isFinite(minimum)) {
      throw new Error(`Channel field "${path}" must declare a finite minimum.`);
    }
  }
  const maximum = (field as { maximum?: unknown }).maximum;
  if (maximum !== undefined) {
    if (field.kind !== 'number') {
      throw new Error(
        `Channel field "${path}" can only declare maximum on number fields.`,
      );
    }
    if (typeof maximum !== 'number' || !Number.isFinite(maximum)) {
      throw new Error(`Channel field "${path}" must declare a finite maximum.`);
    }
    if (
      (field.exclusiveMinimum !== undefined &&
        maximum <= field.exclusiveMinimum) ||
      (field.minimum !== undefined && maximum < field.minimum)
    ) {
      throw new Error(
        `Channel field "${path}" declares a maximum that leaves no valid value.`,
      );
    }
  }
  if (field.kind === 'enum') {
    if (!Array.isArray(field.options) || field.options.length === 0) {
      throw new Error(
        `Channel field "${path}" must declare at least one option.`,
      );
    }
    if (
      field.options.some(
        (option) =>
          typeof option?.value !== 'string' || option.value.length === 0,
      )
    ) {
      throw new Error(
        `Channel field "${path}" must declare non-empty string option values.`,
      );
    }
    if (
      new Set(field.options.map((option) => option.value)).size !==
      field.options.length
    ) {
      throw new Error(
        `Channel field "${path}" declares duplicate option values.`,
      );
    }
    if (
      field.default !== undefined &&
      !field.options.some((option) => option.value === field.default)
    ) {
      throw new Error(
        `Channel field "${path}" declares a default that is not one of its options.`,
      );
    }
  }
  if (field.kind !== 'object') return;
  if (required) {
    throw new Error(`Channel field "${path}" cannot be a required object.`);
  }
  if (!Array.isArray(field.properties)) {
    throw new Error(`Channel field "${path}" must declare a properties array.`);
  }
  if (field.properties.length === 0) {
    throw new Error(
      `Channel field "${path}" must declare at least one property.`,
    );
  }
  assertManagementFields(field.properties, path, true);
}

// 【補足】プラグイン全体の管理用メタデータを検証する。defaultDeliveryTarget（アダプターが持つ論理的な既定送信先。
// 長さ上限を cronTasksFile.ts から取り込んでいるので cron タスクの配信先に使われると思われる【推測】）は
// type が user/chat、id が空でなく URL 形式（"xxx://"）でもなく長さ上限内であることを確認する。
// validateConfig を同期関数に限定しているのは、設定保存時の検証を同期的に行う前提のため【推測】
// （constructor.name === 'AsyncFunction' で async 関数を見分けている）。
function assertManagementDescriptor(plugin: ChannelPlugin): void {
  if (
    plugin.outboundOnly !== undefined &&
    typeof plugin.outboundOnly !== 'boolean'
  ) {
    throw new Error('Channel outboundOnly must be a boolean.');
  }
  const target = plugin.defaultDeliveryTarget;
  if (
    target !== undefined &&
    (target === null ||
      typeof target !== 'object' ||
      Array.isArray(target) ||
      (target.type !== 'user' && target.type !== 'chat') ||
      typeof target.id !== 'string' ||
      target.id.trim().length === 0 ||
      /^[a-z][a-z0-9+.-]*:\/\//i.test(target.id.trim()) ||
      target.id.length > MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH ||
      (target.label !== undefined && typeof target.label !== 'string') ||
      Object.keys(target).some(
        (key) => key !== 'type' && key !== 'id' && key !== 'label',
      ))
  ) {
    throw new Error('Channel defaultDeliveryTarget is invalid.');
  }
  const management = plugin.management;
  if (management === undefined) return;
  const defaultSessionScope: unknown = plugin.defaultSessionScope ?? 'user';
  if (
    !SESSION_SCOPE_OPTIONS.some(
      (option) => option.value === defaultSessionScope,
    )
  ) {
    throw new Error('Channel defaultSessionScope is invalid.');
  }
  if (
    management.validateConfig !== undefined &&
    (typeof management.validateConfig !== 'function' ||
      management.validateConfig.constructor.name === 'AsyncFunction')
  ) {
    throw new Error(
      'Channel management metadata must declare validateConfig as a synchronous function.',
    );
  }
  if (
    management.qrLogin !== undefined &&
    (management.qrLogin === null ||
      typeof management.qrLogin !== 'object' ||
      typeof management.qrLogin.start !== 'function')
  ) {
    throw new Error(
      'Channel management metadata must declare qrLogin.start as a function.',
    );
  }
  if (!Array.isArray(management.fields)) {
    throw new Error('Channel management metadata must declare a fields array.');
  }
  assertManagementFields(management.fields);
  const sessionScopeField = management.fields.find(
    (field) => field.key === 'sessionScope',
  );
  if (sessionScopeField) {
    if (sessionScopeField.kind !== 'enum') {
      throw new Error('Channel field "sessionScope" must be an enum.');
    }
    if (
      !sessionScopeField.options?.some(
        (option: { value: string }) => option.value === defaultSessionScope,
      )
    ) {
      throw new Error(
        'Channel field "sessionScope" must include the channel defaultSessionScope.',
      );
    }
  }
}

// 【補足】組み込みチャネルを並行に動的 import して登録する。Promise.allSettled を使うので、
// 1 つのパッケージが読み込めなくても（依存関係の欠落など）他のチャネルは登録される。
// 失敗したものは標準エラーに出すだけで例外にしない。1 パッケージが複数のプラグインを持つ場合
// （例: dingtalk と dingtalk-webhook）は .then で { plugin: ... } の形に揃えている。
function ensureBuiltins(): Promise<void> {
  if (!builtinsPromise) {
    builtinsPromise = (async () => {
      const labelled = [
        { name: 'telegram', promise: import('@qwen-code/channel-telegram') },
        { name: 'weixin', promise: import('@qwen-code/channel-weixin') },
        { name: 'dingtalk', promise: import('@qwen-code/channel-dingtalk') },
        {
          name: 'dingtalk-webhook',
          promise: import('@qwen-code/channel-dingtalk').then(
            ({ webhookPlugin }) => ({ plugin: webhookPlugin }),
          ),
        },
        { name: 'dws', promise: import('@qwen-code/channel-dws') },
        { name: 'email', promise: import('@qwen-code/channel-email') },
        { name: 'wecom', promise: import('@qwen-code/channel-wecom') },
        {
          name: 'wecom-callback',
          promise: import('@qwen-code/channel-wecom').then(
            ({ callbackPlugin }) => ({ plugin: callbackPlugin }),
          ),
        },
        {
          name: 'wecom-webhook',
          promise: import('@qwen-code/channel-wecom').then(
            ({ webhookPlugin }) => ({ plugin: webhookPlugin }),
          ),
        },
        { name: 'feishu', promise: import('@qwen-code/channel-feishu') },
        {
          name: 'feishu-webhook',
          promise: import('@qwen-code/channel-feishu').then(
            ({ webhookPlugin }) => ({ plugin: webhookPlugin }),
          ),
        },
        {
          name: 'generic-webhook',
          promise: import('@qwen-code/channel-generic-webhook'),
        },
        { name: 'qqbot', promise: import('@qwen-code/channel-qqbot') },
        { name: 'github', promise: import('@qwen-code/channel-github') },
        { name: 'gitlab', promise: import('@qwen-code/channel-gitlab') },
      ];

      const results = await Promise.allSettled(labelled.map((l) => l.promise));

      for (let i = 0; i < results.length; i++) {
        const result = results[i]!;
        if (result.status === 'fulfilled') {
          registerWithManagementValidation(
            result.value.plugin,
            labelled[i]!.name,
          );
        } else {
          process.stderr.write(
            `[channel-registry] Failed to load "${labelled[i]!.name}" channel: ${result.reason}\n`,
          );
        }
      }
    })();
  }
  return builtinsPromise;
}

// 【補足】拡張機能が提供するチャネルプラグインを登録する（runtime.ts から呼ばれる）。
// 同じ type の二重登録（組み込みの上書きを含む）は禁止。
export function registerPlugin(plugin: ChannelPlugin): void {
  if (registry.has(plugin.channelType)) {
    throw new Error(
      `Channel type "${plugin.channelType}" is already registered.`,
    );
  }
  registerWithManagementValidation(plugin, plugin.channelType);
}

function registerWithManagementValidation(
  plugin: ChannelPlugin,
  label: string,
): void {
  try {
    assertManagementDescriptor(plugin);
  } catch (error) {
    // Fail closed on the management surface only; the channel runtime keeps
    // working with management stripped. The copy over the original prototype
    // keeps prototype methods (e.g. class-instance plugins) alive, and
    // defineProperty shadows getter-only accessors that would reject an
    // assignment. The copy only carries own enumerable state, so ES #private
    // fields and non-enumerable own properties do not survive it.
    // 問題があれば管理機能だけを無効にし、チャネル自体の実行は続ける。
    // 元のプロトタイプを継承したコピーを使えば、クラス型プラグインなどのメソッドを維持できる。
    // getter だけで代入できないアクセサーは defineProperty で上書きする。
    // コピーするのは列挙可能な自身の状態だけなので、ES の #private フィールドや列挙不可の自身のプロパティは引き継がれない。
    process.stderr.write(
      `[channel-registry] Invalid management metadata in "${label}" channel: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    const stripped = Object.assign(
      Object.create(
        Object.getPrototypeOf(plugin) ?? Object.prototype,
      ) as ChannelPlugin,
      plugin,
    );
    for (const key of ['management', 'outboundOnly', 'defaultDeliveryTarget']) {
      Object.defineProperty(stripped, key, {
        value: undefined,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    registry.set(plugin.channelType, stripped);
    return;
  }
  registry.set(plugin.channelType, plugin);
}

// 【補足】以下 3 関数は、必ず ensureBuiltins() の完了を待ってからレジストリを参照する。
export async function getPlugin(
  channelType: string,
): Promise<ChannelPlugin | undefined> {
  await ensureBuiltins();
  return registry.get(channelType);
}

export async function supportedTypes(): Promise<string[]> {
  await ensureBuiltins();
  return [...registry.keys()];
}

// 【補足】Web UI 向けに全チャネル種別の説明を返す。送信専用（outboundOnly）のチャネルには
// アクセス制御などの共通項目を付け足さず、プラグイン定義のフィールドだけを返す。
export async function supportedChannelCatalog(): Promise<
  ChannelTypeDescriptor[]
> {
  await ensureBuiltins();
  return [...registry.values()].map(
    ({
      channelType,
      displayName,
      management,
      defaultSessionScope,
      supportsOutputMode,
      outboundOnly,
      defaultDeliveryTarget,
    }) => ({
      type: channelType,
      displayName,
      manageable: management !== undefined,
      supportsQrLogin: management?.qrLogin !== undefined,
      ...(outboundOnly !== undefined ? { outboundOnly } : {}),
      ...(defaultDeliveryTarget !== undefined
        ? {
            defaultDeliveryTarget: {
              type: defaultDeliveryTarget.type,
              id: defaultDeliveryTarget.id,
              ...(defaultDeliveryTarget.label !== undefined
                ? { label: defaultDeliveryTarget.label }
                : {}),
            },
          }
        : {}),
      fields: management
        ? outboundOnly === true
          ? management.fields
          : managementFieldsWithSharedControls(
              management.fields,
              defaultSessionScope ?? 'user',
              supportsOutputMode === true,
            )
        : [],
    }),
  );
}

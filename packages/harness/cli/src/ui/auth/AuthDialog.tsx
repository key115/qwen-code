/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「プロバイダー接続（Connect a Provider）」ダイアログ AuthDialog の実装。
// LLM を使うための接続先を選んで認証情報を設定する、TUI 上のウィザード画面。主な接続方法:
//   - Qoder: リージョン選択 → ブラウザでデバイス認証 → モデル選択（QoderLogin）
//   - Qwen Account: Qwen 会員（Plus/Pro）でサインイン → 会員資格を確認（QwenAccountLogin）
//   - QwenCloud / Alibaba Cloud / その他: プリセットを選び、API キー等を入力（ProviderSetup）
//   - Custom Provider: プロトコル・ベース URL・API キー・モデル ID を自分で指定（ProviderSetup）
// 設定はユーザー設定（settings.json の providers / security.auth）に保存され、完了時に onDone で
// 選んだモデルのキーを呼び出し元へ返す。呼び出し元は auth/authGate.tsx（起動時・/auth 実行時のゲート）。
// 画面遷移は Page 型の状態（page.kind）で管理する、小さな状態機械（state machine）になっている。
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { Box, Text, useStdout } from 'ink';
import {
  AuthType,
  QODER_ENV_ACCOUNT_REGION,
  QODER_PROVIDER_ID,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  QwenSubscriptionOAuthError,
  QwenSubscriptionSession,
  buildProviderSettingsEntry,
  buildQwenSubscriptionProviderEntry,
  createQoderClient,
  discoverProviderModels,
  getQwenSubscriptionAuthorizationUrl,
  getQwenSubscriptionPlansUrl,
  isGenerationModelId,
  isQoderAccountRegion,
  openBrowserSecurely,
  parseCustomProviderSettings,
  resolveQoderAccountRegion,
  runLogger,
  selectQwenSubscriptionModel,
  toSubscriptionOAuthError,
  type Config,
  type PresetEndpoint,
  type PresetModel,
  type PresetProtocol,
  type ProviderPreset,
  type QoderAccountRegion,
  type QwenSubscriptionUserInfo,
} from '@qwen-code/core';
import { resolveEnvVarsInObject } from '@qwen-code/resource';

import {
  RadioButtonSelect,
  type RadioSelectItem,
} from '../components/shared/RadioButtonSelect.js';
import { createQoderProviders } from '../../auth/qoderProviders.js';
import { InputField } from '../components/shared/InputField.js';
import { Link } from '../components/shared/Link.js';
import { useSearchBuffer } from '../hooks/useSearchBuffer.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';
import { useRegisterActionHandlers } from '../contexts/ActionHandlerRegistry.js';
import { theme } from '../semantic-colors.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import {
  ALIBABA_PRESETS,
  QWENCLOUD_PRESETS,
  THIRD_PARTY_PRESETS,
  customProviderPreset,
} from '@qwen-code/core';

// 【補足】接続完了時に onDone へ渡す結果。modelKey は「<プロバイダーID>/<モデルID>」形式の完全なキー。
export interface AuthDoneSelection {
  /** Full model key to activate (and persist) after the dialog closes. */
  // ダイアログを閉じた後に有効化して保存するモデルの完全なキー。
  readonly modelKey: string;
}

export interface AuthDialogProps {
  readonly config: Config;
  readonly settings: LoadedSettings;
  /** Whether Esc may dismiss the dialog into the running session. */
  // Esc でダイアログを閉じ、実行中のセッションに戻れるか。
  readonly canClose: boolean;
  /** Called when the user dismisses the dialog. */
  // ユーザーがダイアログを閉じたときに呼ぶ。
  readonly onClose: () => void;
  /** Called when a provider or account is connected. */
  // プロバイダーまたはアカウントを接続したときに呼ぶ。
  readonly onDone: (selection?: AuthDoneSelection) => void;
}

// 【補足】画面下部に出す利用規約 URL と、各画面のフッターに出す操作ヒント文字列。
const TERMS_URL =
  'https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/';
const MENU_HINT = 'Enter to select, ↑↓ to navigate, Esc to go back';
const MODEL_HINT =
  'Enter to submit, ↑↓ navigate, Space toggle, / search, Esc back';
const STEP_HINT = 'Enter to submit, Esc to go back';

// 【補足】プリセット（あらかじめ用意された接続先定義）をまとめるグループ。メイン画面の選択肢に対応する。
type PreconnectGroup = 'qwencloud' | 'alibaba' | 'third-party';

// 【補足】メイン画面の選択値。`remove-invalid:${string}` はテンプレートリテラル型で、
// 「remove-invalid: で始まる任意の文字列」を表す（壊れたカスタムプロバイダーの削除項目用）。
type MainMenuValue =
  | 'qoder'
  | 'qwen-account'
  | 'qwencloud'
  | 'alibaba'
  | 'third-party'
  | 'custom'
  | `remove-invalid:${string}`;

// 【補足】ダイアログ内の現在ページ。kind で種類を判別する判別可能ユニオン（discriminated union）で、
// ページごとに必要なデータ（group, preset, region など）だけを持つ。Java の sealed interface + record に近い。
type Page =
  | { readonly kind: 'main' }
  | { readonly kind: 'presets'; readonly group: PreconnectGroup }
  | { readonly kind: 'setup'; readonly preset: ProviderPreset }
  | { readonly kind: 'qoder-region' }
  | { readonly kind: 'qoder-login'; readonly region: QoderAccountRegion }
  | { readonly kind: 'qwen-account' }
  | { readonly kind: 'remove-invalid'; readonly providerId: string };

const REMOVE_INVALID_PREFIX = 'remove-invalid:';

// 【補足】ProviderSetup ウィザードの手順。プリセットによっては一部の手順が省略される
// （例: 既定のベース URL を持つプリセットでは baseUrl 入力が不要）。
type SetupStep =
  | 'protocol'
  | 'wireApi'
  | 'baseUrl'
  | 'endpoint'
  | 'apiKey'
  | 'models'
  | 'advancedConfig'
  | 'review';

const STEP_LABELS: Record<SetupStep, string> = {
  protocol: 'Protocol',
  wireApi: 'API',
  baseUrl: 'Base URL',
  endpoint: 'Endpoint',
  apiKey: 'API Key',
  models: 'Model IDs',
  advancedConfig: 'Advanced Config',
  review: 'Review',
};

/** Default budget for the advanced "Enable thinking" toggle. */
// 詳細設定で思考を有効にしたときに使う既定の予算。
const ADVANCED_THINKING_BUDGET = 16_384;

// 【補足】API プロトコルから、設定に保存する認証方式（AuthType）への対応表。
// Record<K, V> は「K の全キーを必ず持つオブジェクト」型で、キーの書き漏れをコンパイル時に検出できる。
const AUTH_TYPE_FOR_PROTOCOL: Record<PresetProtocol, AuthType> = {
  openai: AuthType.USE_OPENAI,
  'openai-responses': AuthType.USE_OPENAI_RESPONSES,
  anthropic: AuthType.USE_ANTHROPIC,
  gemini: AuthType.USE_GEMINI,
};

/** Gemini appends its own API version; the other protocols keep it in the URL. */
// Gemini は API バージョンを自分で付加する。
// ほかのプロトコルでは URL に残す。
const BASE_URL_PLACEHOLDER: Record<PresetProtocol, string> = {
  openai: 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com',
};


// 【補足】ProviderSetup ウィザードの入力状態。主なフィールド:
// - step: 現在の手順 / protocol, wireApi, baseUrl, endpoint, apiKey: 接続情報
// - modelIdsText: 直接入力したモデル ID（カンマ・改行区切り）/ modelOptions: プロバイダーから取得した候補
// - modelsSearch*: モデル一覧の絞り込み検索 / primaryModelId: 接続後に有効化するモデル
// - thinking*, modality*, contextWindowSize, advancedFocus: 詳細設定（Advanced Config）の値とフォーカス位置
// - discovering: モデル一覧を取得中 / busy: 保存中 / error: 表示するエラー
interface SetupState {
  readonly preset: ProviderPreset;
  readonly step: SetupStep;
  readonly protocol: PresetProtocol;
  readonly wireApi: 'chat-completions' | 'responses';
  readonly baseUrl: string;
  readonly endpoint?: PresetEndpoint;
  readonly apiKey: string;
  readonly modelIdsText: string;
  readonly modelOptions: readonly string[];
  readonly modelsCustomInput: boolean;
  readonly modelsSearch: string;
  readonly modelsSearchFocused: boolean;
  readonly primaryModelId: string;
  readonly thinkingEnabled: boolean;
  readonly modalityEnabled: boolean;
  readonly modalityImage: boolean;
  readonly contextWindowSize: string;
  readonly advancedFocus: number;
  readonly discovering: boolean;
  readonly busy: boolean;
  readonly error?: string;
}

// 【補足】状態更新の種類: step（手順移動）、patch（部分更新）、discovered（取得したモデル一覧の反映）。
// useReducer と組み合わせて使う（Redux 風の「アクションを投げて新しい状態を返す」パターン）。
type SetupAction =
  | { readonly type: 'step'; readonly step: SetupStep }
  | { readonly type: 'patch'; readonly patch: Partial<SetupState> }
  | { readonly type: 'discovered'; readonly ids: readonly string[] };

function setupReducer(state: SetupState, action: SetupAction): SetupState {
  if (action.type === 'step') return { ...state, step: action.step };
  if (action.type === 'discovered') {
    // The provider list replaces the selectable candidates; ids that were
    // saved earlier but are absent from this response stay selected and are
    // surfaced through the direct model-ids editor instead.
    // プロバイダーの一覧で選択候補を入れ替える。
    // 以前保存した ID が今回の応答になくても選択状態を保ち、モデル ID の直接編集欄に表示する。
    return {
      ...state,
      modelOptions: [...action.ids],
      error: undefined,
    };
  }
  return { ...state, ...action.patch };
}

// 【補足】メイン画面に並ぶ接続方法の選択肢。
const MAIN_ITEMS: Array<RadioSelectItem<MainMenuValue>> = [
  {
    key: 'qoder',
    value: 'qoder' as const,
    label: 'Qoder',
    sublabel:
      'Sign in to claim free Qwen model access during a limited-time promotion.',
  },
  {
    key: 'qwen-account',
    value: 'qwen-account' as const,
    label: 'Qwen Account',
    sublabel: 'Sign in with a Qwen account with an active Plus or Pro plan.',
  },
  {
    key: 'qwencloud',
    value: 'qwencloud' as const,
    label: 'QwenCloud',
    sublabel: 'Connect with a Token Plan or a standard API key.',
  },
  {
    key: 'alibaba',
    value: 'alibaba' as const,
    label: 'Alibaba Cloud Model Studio',
    sublabel:
      'Connect with a Coding Plan, Token Plan, or a standard API key.',
  },
  {
    key: 'third-party',
    value: 'third-party' as const,
    label: 'Other Providers',
    sublabel: 'Choose a supported provider and connect with an API key.',
  },
  {
    key: 'custom',
    value: 'custom' as const,
    label: 'Custom Provider',
    sublabel:
      'Configure a local model server, proxy, or another compatible API endpoint.',
  },
];

const GROUP_TITLES: Record<PreconnectGroup, string> = {
  qwencloud: 'QwenCloud · Access Method',
  alibaba: 'Alibaba Cloud Model Studio · Access Method',
  'third-party': 'Other Providers · Provider',
};

// 【補足】Qoder アカウントのリージョン（国際版 qoder.com / 中国版 qoder.cn）の選択肢。
const QODER_REGION_ITEMS: Array<RadioSelectItem<QoderAccountRegion>> = [
  {
    key: 'global',
    value: 'global',
    label: 'International',
    sublabel: 'Sign in with a Qoder account on qoder.com',
  },
  {
    key: 'cn',
    value: 'cn',
    label: 'China',
    sublabel: 'Sign in with a Qoder account on qoder.cn',
  },
];

function presetsForGroup(group: PreconnectGroup): readonly ProviderPreset[] {
  if (group === 'qwencloud') return QWENCLOUD_PRESETS;
  if (group === 'alibaba') return ALIBABA_PRESETS;
  return THIRD_PARTY_PRESETS;
}

// 【補足】ユーザー設定（User スコープ）にある、内容が不正なカスタムプロバイダーの ID 一覧を返す。
// メイン画面に「Remove invalid Custom Provider: <id>」として削除項目を出すために使う。
// 手順:
//   1. 実行時の検証結果（config.getCustomProvidersState の issues）と、設定を改めてパースした結果の issues を集める
//   2. '*'（全体に関する問題）や、マージ後の providers に存在しない ID は除外する
//   3. フラグ／プロジェクト／ローカル設定（信頼済みワークスペースのみ）で上書きされている ID も除外する
//      （ここで削除できるのは User スコープの設定だけなので、上書き元がある ID は削除しても直らないため）
function invalidUserCustomProviderIds(
  config: Config,
  settings: LoadedSettings,
): string[] {
  const providers = settings.merged?.providers ?? {};
  const state = config.getCustomProvidersState?.();
  const stateIssues = state && 'issues' in state ? (state.issues ?? []) : [];
  const parsed = parseCustomProviderSettings(
    resolveEnvVarsInObject(providers),
  );
  const overrides = [
    settings.flag,
    ...(settings.isTrusted ? [settings.project, settings.local] : []),
  ].filter((file) => file !== undefined);
  const ids = new Set<string>();
  for (const issue of [...stateIssues, ...parsed.issues]) {
    const id = issue.providerId;
    if (id === '*' || !Object.hasOwn(providers, id)) continue;
    if (
      overrides.some((file) =>
        Object.hasOwn(file.settings.providers ?? {}, id),
      )
    )
      continue;
    ids.add(id);
  }
  return [...ids];
}

/** Model id column width, matching the catalog label layout. */
// カタログのラベル配置とそろえたモデル ID 列の幅。
const MODEL_LABEL_COLUMN = 28;

// 【補足】モデル選択一覧の 1 行分のラベルを作る。例: 「◉ qwen3-coder-plus   1,000,000 tokens, thinking, text」
// （選択マーク、列幅をそろえたモデル ID、コンテキスト長・思考対応・入力種別）。
function modelOptionLabel(
  id: string,
  selected: boolean,
  model: PresetModel | undefined,
): string {
  const mark = selected ? '◉' : '○';
  const details: string[] = [];
  if (model?.contextWindow) {
    details.push(`${model.contextWindow.toLocaleString('en-US')} tokens`);
  }
  if (model?.thinking) details.push('thinking');
  details.push(model?.vision ? 'text/image' : 'text');
  return `${mark} ${id.padEnd(MODEL_LABEL_COLUMN)} ${details.join(', ')}`;
}

/** Qwen Code separates menu options with one blank line. */
// Qwen Code はメニューの選択肢の間に空行を1行置く。
function menuRenderer<T>(items: ReadonlyArray<RadioSelectItem<T>>) {
  return (item: RadioSelectItem<T>, { titleColor }: { titleColor: string }) => (
    <Box
      flexDirection="column"
      marginBottom={item.key === items[items.length - 1]?.key ? 0 : 1}
    >
      <Text color={titleColor} wrap="wrap">
        {item.label}
      </Text>
      {item.sublabel ? (
        <Text color={theme.text.secondary} wrap="wrap">
          {item.sublabel}
        </Text>
      ) : null}
    </Box>
  );
}

// 【補足】ダイアログ本体。page の種類に応じて表示する画面を切り替える。
// - main: 接続方法の一覧（Esc は canClose なら閉じ、そうでなければ接続必須の警告を出す）
// - remove-invalid: 不正なカスタムプロバイダーの削除確認
// - presets: グループ内のプリセット一覧 → 選ぶと setup へ
// - qoder-region → qoder-login: Qoder のサインイン
// - qwen-account: Qwen 会員のサインイン
// - setup（最後の分岐）: ProviderSetup ウィザード
// useReducer を「次の値をそのまま採用する」単純な形で使っており、実質 useState と同じ。
export function AuthDialog({
  config,
  settings,
  canClose,
  onClose,
  onDone,
}: AuthDialogProps): React.JSX.Element {
  const [page, setPage] = useReducer(
    (_current: Page, next: Page) => next,
    { kind: 'main' } as Page,
  );
  const [mainError, setMainError] = useState<string>();
  const invalidProviderIds = invalidUserCustomProviderIds(config, settings);
  const mainItems: Array<RadioSelectItem<MainMenuValue>> =
    invalidProviderIds.length > 0
      ? [
          ...MAIN_ITEMS,
          ...invalidProviderIds.map((id) => ({
            key: `${REMOVE_INVALID_PREFIX}${id}`,
            value: `${REMOVE_INVALID_PREFIX}${id}` as const,
            label: `Remove invalid Custom Provider: ${id}`,
            sublabel:
              'Its settings are ignored by the model catalog until removed.',
          })),
        ]
      : MAIN_ITEMS;

  // 【補足】メイン画面で Esc を押したときの処理。
  const leaveMain = (): void => {
    if (canClose) {
      onClose();
      return;
    }
    setMainError(
      'You must connect a provider to proceed. Press Ctrl+C again to exit.',
    );
  };

  if (page.kind === 'main') {
    return (
      <Frame
        title="Connect a Provider"
        error={mainError}
        footer={MENU_HINT}
        showTerms
      >
        <RadioButtonSelect
          showNumbers={false}
          selectionColor={theme.status.success}
          items={mainItems}
          renderItem={menuRenderer(mainItems)}
          onSelect={(value) => {
            if (value.startsWith(REMOVE_INVALID_PREFIX)) {
              setPage({
                kind: 'remove-invalid',
                providerId: value.slice(REMOVE_INVALID_PREFIX.length),
              });
            } else if (value === 'custom') {
              setPage({ kind: 'setup', preset: customProviderPreset });
            } else if (value === 'qoder') {
              setPage({ kind: 'qoder-region' });
            } else if (value === 'qwen-account') {
              setPage({ kind: 'qwen-account' });
            } else if (
              value === 'qwencloud' ||
              value === 'alibaba' ||
              value === 'third-party'
            ) {
              setPage({ kind: 'presets', group: value });
            }
          }}
          onCancel={leaveMain}
        />
      </Frame>
    );
  }

  if (page.kind === 'remove-invalid') {
    return (
      <Frame
        title="Remove Invalid Custom Provider"
        error={mainError}
        footer={MENU_HINT}
      >
        <Text>{page.providerId}</Text>
        <RadioButtonSelect
          showNumbers={false}
          items={[
            { key: 'cancel', value: false, label: 'Cancel' },
            { key: 'remove', value: true, label: 'Remove' },
          ]}
          onCancel={() => setPage({ kind: 'main' })}
          onSelect={(confirmed) => {
            if (!confirmed) {
              setPage({ kind: 'main' });
              return;
            }
            // 【補足】ユーザー設定から providers.<id> を削除し、成功したらモデル設定をディスクから読み直す。
            // reloadModelConfigFromDisk は実装されていない Config もあるため typeof で存在を確認し、
            // .call(config) で this を config に固定して呼び出している。
            if (
              !settings.deleteValue(SettingScope.User, [
                'providers',
                page.providerId,
              ])
            ) {
              setMainError('Could not remove the invalid custom provider.');
              setPage({ kind: 'main' });
              return;
            }
            const reload = config.reloadModelConfigFromDisk;
            if (typeof reload !== 'function') {
              setPage({ kind: 'main' });
              return;
            }
            void reload
              .call(config)
              .then(() => setPage({ kind: 'main' }))
              .catch(() => {
                setMainError(
                  'Could not reload custom provider settings from disk.',
                );
                setPage({ kind: 'main' });
              });
          }}
        />
      </Frame>
    );
  }

  if (page.kind === 'presets') {
    const presets = presetsForGroup(page.group);
    const items = presets.map((preset) => ({
      key: preset.id,
      value: preset.id,
      label: preset.label,
      sublabel: preset.description,
    }));
    return (
      <Frame title={GROUP_TITLES[page.group]} footer={MENU_HINT}>
        <RadioButtonSelect
          showNumbers={false}
          selectionColor={theme.status.success}
          items={items}
          renderItem={menuRenderer(items)}
          onSelect={(id) => {
            const preset = presets.find((entry) => entry.id === id);
            if (preset) setPage({ kind: 'setup', preset });
          }}
          onCancel={() => setPage({ kind: 'main' })}
        />
      </Frame>
    );
  }

  if (page.kind === 'qoder-region') {
    // 【補足】最初にカーソルを置くリージョンの優先順位: 環境変数 → 保存済み設定 → 自動判定（resolveQoderAccountRegion）。
    const savedRegion = settings.merged.security?.auth?.qoderRegion;
    const envRegion = process.env[QODER_ENV_ACCOUNT_REGION]
      ?.trim()
      .toLowerCase();
    const preferred = isQoderAccountRegion(envRegion)
      ? envRegion
      : isQoderAccountRegion(savedRegion)
        ? savedRegion
        : resolveQoderAccountRegion();
    const initialIndex = Math.max(
      0,
      QODER_REGION_ITEMS.findIndex((item) => item.value === preferred),
    );
    return (
      <Frame title="Qoder · Region" footer={MENU_HINT}>
        <RadioButtonSelect
          showNumbers={false}
          selectionColor={theme.status.success}
          items={QODER_REGION_ITEMS}
          initialIndex={initialIndex}
          renderItem={menuRenderer(QODER_REGION_ITEMS)}
          onSelect={(region) => setPage({ kind: 'qoder-login', region })}
          onCancel={() => setPage({ kind: 'main' })}
        />
      </Frame>
    );
  }

  if (page.kind === 'qoder-login') {
    return (
      <QoderLogin
        config={config}
        settings={settings}
        region={page.region}
        onBack={() => setPage({ kind: 'qoder-region' })}
        onDone={onDone}
      />
    );
  }

  if (page.kind === 'qwen-account') {
    return (
      <QwenAccountLogin
        config={config}
        settings={settings}
        onBack={() => setPage({ kind: 'main' })}
        onDone={onDone}
      />
    );
  }

  // 【補足】ここまでで他の kind はすべて return 済みなので、page は 'setup' に絞り込まれている
  // （TypeScript の制御フロー解析による型の絞り込み = narrowing）。
  // 戻る操作は、カスタムならメイン画面、プリセットならそのグループの一覧に戻る。
  const presetGroup = page.preset.group;
  return (
    <ProviderSetup
      settings={settings}
      preset={page.preset}
      onBack={() =>
        presetGroup === 'custom'
          ? setPage({ kind: 'main' })
          : setPage({ kind: 'presets', group: presetGroup })
      }
      onDone={onDone}
    />
  );
}

// 【補足】各画面共通の枠。タイトル・本体（children）・エラー表示・フッター（操作ヒント）を描画する。
// showTerms のときはフッターの代わりに、端末幅に合わせた区切り線と利用規約 URL を表示する。
function Frame({
  title,
  children,
  error,
  footer,
  showTerms = false,
}: {
  readonly title: string;
  readonly children: React.ReactNode;
  readonly error?: string;
  readonly footer?: string;
  readonly showTerms?: boolean;
}): React.JSX.Element {
  const { stdout } = useStdout();
  const separator = '─'.repeat(Math.max(20, (stdout?.columns ?? 80) - 4));
  return (
    <Box
      borderStyle="single"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingX={1}
      paddingY={1}
      width="100%"
    >
      <Text bold>{title}</Text>
      <Box marginTop={1} flexDirection="column">
        {children}
      </Box>
      {error ? (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{error}</Text>
        </Box>
      ) : null}
      {showTerms ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.border.default}>{separator}</Text>
          <Box marginTop={1}>
            <Text>Terms of Services and Privacy Notice:</Text>
          </Box>
          <Text color={theme.text.secondary} underline>
            {TERMS_URL}
          </Text>
        </Box>
      ) : footer ? (
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>{footer}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

// 【補足】1 行テキスト入力欄。useSearchBuffer で入力バッファ（カーソル位置などの編集状態）を管理し、
// 共通部品 InputField に渡す。mask を指定すると API キーなどを伏せ字で表示する。
// onKeyBeforeInput は、入力欄が文字として処理する前にキーを横取りするためのフック（true を返すと消費）。
function TextField({
  value,
  placeholder,
  mask,
  onSubmit,
  onCancel,
  onChange,
  focus = true,
  onKeyBeforeInput,
  variant,
}: {
  readonly value: string;
  readonly placeholder?: string;
  readonly mask?: string;
  readonly onSubmit: (value: string) => void;
  readonly onCancel: () => void;
  readonly onChange?: (value: string) => void;
  readonly focus?: boolean;
  readonly onKeyBeforeInput?: (key: Key) => boolean;
  readonly variant?: 'framed' | 'inline';
}): React.JSX.Element {
  const buffer = useSearchBuffer({
    initialText: value,
    onChange: onChange ?? (() => {}),
  });
  return (
    <InputField
      buffer={buffer}
      placeholder={placeholder}
      mask={mask}
      focus={focus}
      onKeyBeforeInput={onKeyBeforeInput}
      onSubmit={onSubmit}
      onCancel={onCancel}
      variant={variant}
    />
  );
}

// 【補足】ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す型演算子。
// buildProviderSettingsEntry() が返す { providerId, value } 形式の設定エントリを指す。
type ProviderEntry = ReturnType<typeof buildProviderSettingsEntry>;

// 【補足】カスタムプロバイダーの「思考（thinking）」設定値を作る。有効なら既定予算 16,384 トークン付きで有効化、
// 無効なら disabled。connect() で model.preferences.<provider>/<model>.reasoning.thinking に保存される。
function thinkingPreference(enabled: boolean): {
  reasoning: { thinking: { type: 'enabled'; budgetTokens: number } | { type: 'disabled' } };
} {
  return {
    reasoning: {
      thinking: enabled
        ? { type: 'enabled', budgetTokens: ADVANCED_THINKING_BUDGET }
        : { type: 'disabled' },
    },
  };
}

/**
 * Mirror Qwen Code's advanced step onto the fields this stack persists:
 * thinking capability, image input and the context window tier. Video/audio/
 * PDF toggles stay presentational until the model contract carries them.
 */
// Qwen Code の詳細設定のうち、この実装で保存できる思考機能、画像入力、コンテキストウィンドウの大きさを対応付ける。
// 動画、音声、PDF のスイッチは、モデル側の定義が対応するまでは表示だけに使う。
// 【注意: 実装との差異】このコメントは直後の isRecord ではなく、下の applyCustomAdvanced() の説明になっている。
// 【補足】isRecord は型ガード（戻り値型 `value is Record<...>`）。true を返した後、呼び出し側では
// value がプレーンなオブジェクト型として扱える（Java の instanceof 後のキャストを自動で行うイメージ）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】設定のモデル項目（{ model: 'id', ... }）からモデル ID を安全に取り出す。形式が違えば undefined。
function readModelId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const id = value['model'];
  return typeof id === 'string' ? id : undefined;
}

/**
 * Reconnecting the same custom endpoint keeps the models saved by earlier
 * wizard runs. The provider id is derived from protocol + base URL, so a
 * write would otherwise replace the whole entry with only the new models.
 */
// 同じカスタムエンドポイントに再接続したときは、ウィザードで以前保存したモデルも保つ。
// プロバイダー ID はプロトコルとベース URL から決まるので、そのまま書くと項目全体が新しいモデルだけに置き換わってしまう。
function mergeCustomProviderModels(
  existing: { readonly models?: unknown } | undefined,
  entry: ProviderEntry,
): void {
  if (!existing || !Array.isArray(existing.models)) return;
  // 【補足】ID をキーにした Map で既存モデル → 新規モデルの順に詰め、同じ ID は新しい内容で上書き（項目単位でマージ）する。
  // Map は挿入順を保つため、既存のモデル順も維持される。entry.value をその場で書き換える（戻り値なし）。
  const merged = new Map<string, Record<string, unknown>>();
  for (const model of existing.models) {
    const id = readModelId(model);
    if (!id || !isRecord(model)) continue;
    merged.set(id, model);
  }
  const incoming = Array.isArray(entry.value['models'])
    ? entry.value['models']
    : [];
  for (const model of incoming) {
    const id = readModelId(model);
    if (!id || !isRecord(model)) continue;
    merged.set(id, { ...(merged.get(id) ?? {}), ...model });
  }
  if (merged.size > 0) entry.value['models'] = [...merged.values()];
}

// 【補足】カスタムプロバイダーの場合のみ、詳細設定（Advanced Config）の値を各モデル定義へ書き込む:
// - コンテキストウィンドウ長が正の整数なら model.contextWindow に設定
// - 思考を有効にしたら capabilities.thinking、画像入力を有効にしたら capabilities.vision を設定
function applyCustomAdvanced(entry: ProviderEntry, state: SetupState): void {
  if (state.preset.group !== 'custom') return;
  const contextWindow = Number.parseInt(state.contextWindowSize, 10);
  const hasContextWindow =
    Number.isFinite(contextWindow) && contextWindow > 0;
  const models = Array.isArray(entry.value['models'])
    ? (entry.value['models'] as Array<Record<string, unknown>>)
    : [];
  for (const model of models) {
    if (hasContextWindow) model['contextWindow'] = contextWindow;
    if (
      !state.thinkingEnabled &&
      !(state.modalityEnabled && state.modalityImage)
    ) {
      continue;
    }
    const capabilities = isRecord(model['capabilities'])
      ? model['capabilities']
      : {};
    if (state.thinkingEnabled) {
      capabilities['thinking'] = {
        modes: ['enabled'],
        supportsEffort: false,
      };
    }
    if (state.modalityEnabled && state.modalityImage) {
      capabilities['vision'] = true;
    }
    model['capabilities'] = capabilities;
  }
}

// 【補足】API キー方式のプロバイダー接続ウィザード。プリセット（QwenCloud 等）とカスタムプロバイダーの両方を扱う。
// 手順（steps）: [protocol → wireApi → baseUrl]（カスタムのみ）→ [endpoint]（複数エンドポイントがある場合）
//   → apiKey → models → [advancedConfig → review]（カスタムのみ）
// 完了時は connect() で settings.json（User スコープ）に providers.<id> と security.auth.selectedType を保存し、
// 選んだ主モデルのキーを onDone で返す。
function ProviderSetup({
  settings,
  preset,
  onBack,
  onDone,
}: {
  readonly settings: LoadedSettings;
  readonly preset: ProviderPreset;
  readonly onBack: () => void;
  readonly onDone: (selection?: AuthDoneSelection) => void;
}): React.JSX.Element {
  // 【補足】開始手順: カスタムはプロトコル選択から、複数エンドポイントのプリセットはエンドポイント選択から、
  // それ以外は API キー入力から始める。
  const initialStep: SetupStep =
    preset.group === 'custom'
      ? 'protocol'
      : preset.endpoints.length > 1
        ? 'endpoint'
        : 'apiKey';
  const [focusedModelKey, setFocusedModelKey] = useState<string>();
  // Reconnecting a preset starts from its saved entry, like Qwen Code's
  // provider edit flow; custom providers have no stable id until a URL exists.
  // プリセットへの再接続は、Qwen Code のプロバイダー編集と同様に保存済みの項目から始める。
  // カスタムプロバイダーは URL が決まるまで一定の ID を持たない。
  const existingProvider =
    preset.group === 'custom' ? undefined : settings.merged.providers?.[preset.id];
  // 【補足】保存済みのモデル ID のうち、プリセットのカタログにあるもの、または画像生成などの
  // 「会話に使えない生成モデル」ではないものだけを初期選択として引き継ぐ。
  const savedModelIds =
    existingProvider?.models
      ?.map((model) => model.model)
      .filter((id) => Boolean(id))
      .filter(
        (id) =>
          preset.models.some((model) => model.id === id) ||
          !isGenerationModelId(id),
      ) ?? [];
  const savedEndpoint = preset.endpoints.find(
    (endpoint) => endpoint.url === existingProvider?.baseUrl,
  );
  const savedModelIdsText =
    savedModelIds.length > 0
      ? savedModelIds.join(', ')
      : preset.models.map((model) => model.id).join(', ');
  // 【補足】ウィザード状態の初期値。保存済み設定があればその値（ベース URL、API キー、モデル）から始める。
  // modelOptions は new Set で重複を除いた「プリセットのモデル + 保存済みモデル」。
  const [state, dispatch] = useReducer(setupReducer, {
    preset,
    step: initialStep,
    protocol: preset.protocol,
    wireApi:
      existingProvider?.protocol === 'openai-responses'
        ? 'responses'
        : 'chat-completions',
    baseUrl: existingProvider?.baseUrl ?? '',
    endpoint: savedEndpoint ?? preset.endpoints[0],
    apiKey: existingProvider?.apiKey?.trim() ?? '',
    modelIdsText: savedModelIdsText,
    modelOptions: [
      ...new Set([
        ...preset.models.map((model) => model.id),
        ...savedModelIds,
      ]),
    ],
    modelsCustomInput: false,
    modelsSearch: '',
    modelsSearchFocused: false,
    primaryModelId: '',
    thinkingEnabled: false,
    modalityEnabled: false,
    modalityImage: true,
    contextWindowSize: '',
    advancedFocus: 0,
    discovering: false,
    busy: false,
  });

  // 【補足】models 手順に入ったとき、プリセットがモデル探索に対応していれば、入力された API キーで
  // プロバイダーの API からモデル一覧を取得（discoverProviderModels）して候補を差し替える。
  // cancelled フラグは、取得完了前に手順が変わった・アンマウントされた場合に古い結果を反映しないための仕組み
  // （useEffect の cleanup で true にする。AbortController を使わない簡易版のキャンセル）。
  useEffect(() => {
    if (
      state.step !== 'models' ||
      !state.preset.supportsModelDiscovery ||
      !state.endpoint
    ) {
      return;
    }
    let cancelled = false;
    dispatch({ type: 'patch', patch: { discovering: true } });
    void discoverProviderModels({
      baseUrl: state.endpoint.url,
      apiKey: state.apiKey,
    })
      .then((ids) => {
        if (!cancelled && ids) {
          dispatch({ type: 'discovered', ids });
        }
      })
      .finally(() => {
        if (!cancelled) {
          dispatch({ type: 'patch', patch: { discovering: false } });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    state.step,
    state.preset.supportsModelDiscovery,
    state.endpoint,
    state.apiKey,
  ]);

  // 【補足】OpenAI 互換で wireApi に Responses API を選んだ場合は、保存上のプロトコルを 'openai-responses' にする。
  const effectiveProtocol: PresetProtocol =
    state.protocol === 'openai' && state.wireApi === 'responses'
      ? 'openai-responses'
      : state.protocol;
  // 【補足】現在の入力から providers.<id> に保存する設定エントリを組み立てる（カンマ区切りのモデル ID を分割）。
  const buildEntry = (modelIdsText: string) => {
    const entry = buildProviderSettingsEntry({
      preset: { ...preset, protocol: effectiveProtocol },
      baseUrl: state.endpoint?.url ?? state.baseUrl,
      apiKey: state.apiKey,
      modelIds: modelIdsText.split(','),
    });
    applyCustomAdvanced(entry, state);
    return entry;
  };
  // 【補足】接続を確定して設定を保存する。手順:
  //   1. busy にしてエラーを消す
  //   2. エントリを組み立て、カスタムなら既存のモデル定義とマージ
  //   3. providers.<id> と security.auth.selectedType を User 設定に書き込む（失敗したら例外 → エラー表示）
  //   4. カスタムなら各モデルの思考設定を model.preferences に保存
  //   5. 主モデル（明示指定 → state.primaryModelId → 先頭のモデル ID の順）を決めて onDone で返す
  // overrides は、モデル一覧画面などから state 更新を待たずに値を直接渡して確定するための引数。
  const connect = async (overrides?: {
    modelIdsText?: string;
    primaryModelId?: string;
  }): Promise<void> => {
    dispatch({ type: 'patch', patch: { busy: true, error: undefined } });
    try {
      const modelIdsText = overrides?.modelIdsText ?? state.modelIdsText;
      const entry = buildEntry(modelIdsText);
      if (preset.group === 'custom') {
        mergeCustomProviderModels(
          settings.merged.providers?.[entry.providerId],
          entry,
        );
      }
      const savedProvider = settings.setValue(
        SettingScope.User,
        ['providers', entry.providerId],
        entry.value,
      );
      const savedAuthType = settings.setValue(
        SettingScope.User,
        'security.auth.selectedType',
        AUTH_TYPE_FOR_PROTOCOL[effectiveProtocol],
      );
      if (!savedProvider || !savedAuthType) {
        throw new Error(
          'Could not write provider settings to settings.json.',
        );
      }
      if (preset.group === 'custom') {
        const preference = thinkingPreference(state.thinkingEnabled);
        for (const id of modelIdsText
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)) {
          const saved = settings.setValue(
            SettingScope.User,
            [
              'model',
              'preferences',
              `${entry.providerId}/${id}`,
              'reasoning',
              'thinking',
            ],
            preference.reasoning.thinking,
          );
          if (!saved) {
            runLogger.warn(
              `[auth] could not persist thinking preference for ${entry.providerId}/${id}`,
            );
          }
        }
      }
      const primaryModel =
        overrides?.primaryModelId ??
        (state.primaryModelId || modelIdsText.split(',')[0]?.trim());
      dispatch({ type: 'patch', patch: { busy: false } });
      onDone(
        primaryModel
          ? { modelKey: `${entry.providerId}/${primaryModel}` }
          : undefined,
      );
    } catch (error) {
      dispatch({
        type: 'patch',
        patch: {
          busy: false,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  };

  // 【補足】ここから下はモデル選択画面（models 手順）用の派生データ。選択状態は
  // modelIdsText（カンマ区切り文字列）が正（source of truth）で、そこから配列や Set を作っている。
  // useMemo は依存値が変わったときだけ再計算するキャッシュ。
  const selectedModelIds = state.modelIdsText
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const selectedModelSet = useMemo(
    () =>
      new Set(
        state.modelIdsText
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    [state.modelIdsText],
  );
  // Saved ids the provider no longer returns are only kept as direct entries
  // when they are not part of the preset catalog. Catalog entries that the
  // provider stopped serving are dropped on submit, matching the wizard.
  // 保存済みでプロバイダーがもう返さない ID は、プリセットカタログの対象外である場合だけ直接指定として残す。
  // カタログにあるのに提供されなくなった項目は、ウィザードと同じく送信時に取り除く。
  const extraSelectedIds = selectedModelIds.filter(
    (id) =>
      !state.modelOptions.includes(id) &&
      !preset.models.some((model) => model.id === id),
  );
  const orderedSelectedIds = [
    ...state.modelOptions.filter((id) => selectedModelSet.has(id)),
    ...extraSelectedIds,
  ];
  // 【補足】モデルの選択/解除を切り替え、候補一覧の順 → 一覧外の直接指定 ID の順に並べ直して保存する。
  const toggleModel = (id: string): void => {
    const next = new Set(selectedModelSet);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    const ordered = [
      ...state.modelOptions.filter((option) => next.has(option)),
      ...[...next].filter(
        (option) =>
          !state.modelOptions.includes(option) &&
          !preset.models.some((model) => model.id === option),
      ),
    ];
    dispatch({
      type: 'patch',
      patch: { modelIdsText: ordered.join(', '), error: undefined },
    });
  };
  const handleModelsSearchChange = useCallback((value: string) => {
    dispatch({
      type: 'patch',
      patch: { modelsSearch: value, error: undefined },
    });
  }, []);
  const modelSearchQuery = state.modelsSearch.trim().toLowerCase();
  const filteredModelOptions = useMemo(
    () =>
      modelSearchQuery
        ? state.modelOptions.filter((id) =>
            id.toLowerCase().includes(modelSearchQuery),
          )
        : state.modelOptions,
    [state.modelOptions, modelSearchQuery],
  );
  const presetModelById = useMemo(
    () => new Map(preset.models.map((model) => [model.id, model])),
    [preset.models],
  );
  // 【補足】画像・動画などの生成専用モデルは会話に使えないため、新たには選べないようにする
  // （既に選択済みのものは解除できるよう一覧に残す）。プリセットのカタログにある ID は対象外。
  const isGenerationModel = useCallback(
    (id: string) => !presetModelById.has(id) && isGenerationModelId(id),
    [presetModelById],
  );
  const selectableModelOptions = useMemo(
    () =>
      filteredModelOptions.filter(
        (id) => !isGenerationModel(id) || selectedModelSet.has(id),
      ),
    [filteredModelOptions, isGenerationModel, selectedModelSet],
  );
  // 【補足】絞り込みなどでフォーカス中のモデルが一覧から消えたら、先頭の選択可能なモデルにフォーカスを移す。
  useEffect(() => {
    if (state.step !== 'models' || state.modelsCustomInput) return;
    const next = selectableModelOptions[0];
    if (focusedModelKey === next) return;
    if (!focusedModelKey || !selectableModelOptions.includes(focusedModelKey)) {
      if (next !== undefined || focusedModelKey !== undefined) {
        setFocusedModelKey(next);
      }
    }
  }, [
    state.step,
    state.modelsCustomInput,
    selectableModelOptions,
    focusedModelKey,
  ]);
  // 【補足】useKeypress はキー入力を購読するフック。isActive が true の間だけ有効になる。
  // ここではモデル一覧画面で Space を押したとき、フォーカス中のモデルの選択を切り替える
  // （'__custom__' は「モデル ID を直接入力」の項目なので対象外）。
  useKeypress(
    (key) => {
      if (key.name !== 'space' && key.sequence !== ' ') return;
      if (!focusedModelKey || focusedModelKey === '__custom__') return;
      if (
        isGenerationModel(focusedModelKey) &&
        !selectedModelSet.has(focusedModelKey)
      ) {
        return;
      }
      toggleModel(focusedModelKey);
    },
    { isActive: state.step === 'models' && !state.modelsCustomInput },
  );
  // Match /model: `/` enters the filter, so typing stays free for the list.
  // /model と同じく、スラッシュで絞り込みに入るため、通常の入力は一覧の操作に使える。
  useKeypress(
    (key) => {
      if (
        key.sequence !== '/' ||
        key.ctrl ||
        key.alt ||
        key.cmd ||
        state.modelsSearchFocused
      ) {
        return;
      }
      dispatch({ type: 'patch', patch: { modelsSearchFocused: true } });
      return true;
    },
    { isActive: state.step === 'models' && !state.modelsCustomInput },
  );
  // 【補足】モデル一覧の取得中に Esc を押したら、取得を待たずに API キー入力へ戻る。
  useKeypress(
    (key) => {
      if (key.name !== 'escape') return;
      dispatch({
        type: 'patch',
        patch: { step: 'apiKey', error: undefined, discovering: false },
      });
    },
    { isActive: state.step === 'models' && state.discovering },
  );

  // 【補足】このプリセットで実際に表示する手順の一覧。`...(条件 ? [x] : [])` は条件付きで配列要素を足す書き方。
  // `as const` で要素をリテラル型（'protocol' など）として扱い、SetupStep[] に代入できるようにしている。
  const steps: SetupStep[] = [
    ...(preset.group === 'custom' ? (['protocol'] as const) : []),
    ...(preset.group === 'custom' && state.protocol === 'openai'
      ? (['wireApi'] as const)
      : []),
    ...(preset.group === 'custom' ? (['baseUrl'] as const) : []),
    ...(preset.endpoints.length > 1 ? (['endpoint'] as const) : []),
    'apiKey',
    'models',
    ...(preset.group === 'custom'
      ? (['advancedConfig', 'review'] as const)
      : []),
  ];
  /** Esc always returns to the previous visible step, like Qwen Code. */
  // Qwen Code と同様に、Esc で必ず直前の表示ステップに戻る。
  const goBackStep = (): void => {
    const index = steps.indexOf(state.step);
    if (index <= 0) {
      onBack();
      return;
    }
    dispatch({
      type: 'patch',
      patch: { step: steps[index - 1], error: undefined },
    });
  };
  // 【補足】詳細設定画面の項目は [0: 思考, 1: マルチモーダル, (2: 画像 ※マルチモーダル有効時のみ), 最後: コンテキスト長]。
  // そのためコンテキスト長入力欄の位置はマルチモーダルの有効/無効で 3 か 2 になる。
  const advancedContextIndex = state.modalityEnabled ? 3 : 2;
  // 【補足】詳細設定を確定する。コンテキスト長は空（既定値を使う）か正の整数のみ許可し、review 手順へ進む。
  const submitAdvanced = (contextWindowValue: string): void => {
    const raw = contextWindowValue.trim();
    if (raw) {
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        dispatch({
          type: 'patch',
          patch: { error: 'Context window must be a positive number.' },
        });
        return;
      }
    }
    dispatch({
      type: 'patch',
      patch: {
        contextWindowSize: raw,
        error: undefined,
        step: 'review',
      },
    });
  };
  // 【補足】詳細設定画面で、フォーカス位置 index のスイッチを切り替える。
  const toggleAdvanced = (index: number): void => {
    if (index === 0) {
      dispatch({
        type: 'patch',
        patch: { thinkingEnabled: !state.thinkingEnabled, error: undefined },
      });
    } else if (index === 1) {
      dispatch({
        type: 'patch',
        patch: { modalityEnabled: !state.modalityEnabled, error: undefined },
      });
    } else if (state.modalityEnabled && index === 2) {
      dispatch({
        type: 'patch',
        patch: { modalityImage: !state.modalityImage, error: undefined },
      });
    }
  };
  const handleContextWindowChange = useCallback((value: string) => {
    dispatch({
      type: 'patch',
      patch: { contextWindowSize: value, error: undefined },
    });
  }, []);
  // 【補足】詳細設定画面のフォーカスを上下に移動する。剰余（%）で末尾 ↔ 先頭を循環させる
  // （delta = -1 でも負にならないよう、項目数を足してから剰余を取っている）。
  const moveAdvancedFocus = (delta: number): void => {
    dispatch({
      type: 'patch',
      patch: {
        advancedFocus:
          (state.advancedFocus + delta + advancedContextIndex + 1) %
          (advancedContextIndex + 1),
      },
    });
  };
  // The inline context-window field owns keys while it is focused; row
  // navigation is handled in its onKeyBeforeInput so arrows cannot get stuck
  // in the text buffer.
  // インラインのコンテキストウィンドウ入力欄は、フォーカスがある間キーを受け持つ。
  // 矢印キーがテキストバッファに留まらないよう、行移動はその onKeyBeforeInput で処理する。
  useKeypress(
    (key) => {
      if (state.step !== 'advancedConfig') return false;
      if (state.advancedFocus === advancedContextIndex) return false;
      switch (key.name) {
        case 'up':
          moveAdvancedFocus(-1);
          return true;
        case 'down':
          moveAdvancedFocus(1);
          return true;
        case 'space':
          toggleAdvanced(state.advancedFocus);
          return true;
        case 'enter':
          submitAdvanced(state.contextWindowSize);
          return true;
        case 'escape':
          goBackStep();
          return true;
        default:
          return false;
      }
    },
    { isActive: state.step === 'advancedConfig' },
  );
  // 【補足】確認（review）画面: Enter で接続を確定（保存中の二重実行は busy で防ぐ）、Esc で前の手順へ戻る。
  useKeypress(
    (key) => {
      if (state.step !== 'review') return;
      if (key.name === 'enter') {
        if (!state.busy) {
          void connect({
            primaryModelId: state.primaryModelId || undefined,
          });
        }
      } else if (key.name === 'escape') {
        goBackStep();
      }
    },
    { isActive: state.step === 'review' },
  );
  // 【補足】ここから下は手順ごとの画面描画。タイトルは「<フロー名> · Step n/全体 · <手順名>」形式。
  const stepIndex = Math.max(1, steps.indexOf(state.step) + 1);
  const stepLabel =
    state.step === 'endpoint'
      ? preset.endpointStepTitle
      : STEP_LABELS[state.step];
  const stepTitle = `${preset.flowTitle} · Step ${stepIndex}/${steps.length} · ${stepLabel}`;

  // 【補足】protocol 手順（カスタムのみ）: API の形式を選ぶ。OpenAI 互換なら次に wireApi、それ以外は baseUrl へ。
  if (state.step === 'protocol') {
    const items = [
      {
        key: 'openai',
        value: 'openai',
        label: 'OpenAI-compatible',
        sublabel: 'Standard OpenAI API format (most common)',
      },
      {
        key: 'anthropic',
        value: 'anthropic',
        label: 'Anthropic-compatible',
        sublabel: 'Anthropic Messages API format',
      },
      {
        key: 'gemini',
        value: 'gemini',
        label: 'Gemini-compatible',
        sublabel: 'Google Gemini API format',
      },
    ];
    return (
      <Frame title={stepTitle} footer={MENU_HINT}>
        <RadioButtonSelect
          showNumbers={false}
          selectionColor={theme.status.success}
          items={items}
          renderItem={menuRenderer(items)}
          onSelect={(value) => {
            const protocol = value as PresetProtocol;
            dispatch({
              type: 'patch',
              patch: {
                protocol,
                step: protocol === 'openai' ? 'wireApi' : 'baseUrl',
              },
            });
          }}
          onCancel={goBackStep}
        />
      </Frame>
    );
  }

  // 【補足】wireApi 手順: OpenAI 互換の通信形式（Chat Completions か Responses API か）を選ぶ。
  if (state.step === 'wireApi') {
    const wireApiItems = [
      {
        key: 'chat-completions',
        value: 'chat-completions',
        label: 'Chat Completions',
        sublabel: 'Standard OpenAI API format (most common)',
      },
      {
        key: 'responses',
        value: 'responses',
        label: 'Responses',
        sublabel: 'OpenAI Responses API — streaming reasoning + tool use',
      },
    ];
    return (
      <Frame title={stepTitle} footer={MENU_HINT}>
        <Text color={theme.text.secondary}>
          Choose the wire format used by this OpenAI-compatible endpoint.
        </Text>
        <Box marginTop={1}>
          <RadioButtonSelect
            showNumbers={false}
            selectionColor={theme.status.success}
              items={wireApiItems}
            renderItem={menuRenderer(wireApiItems)}
            onSelect={(value) => {
              dispatch({
                type: 'patch',
                patch: {
                  wireApi: value as 'chat-completions' | 'responses',
                  step: 'baseUrl',
                },
              });
            }}
            onCancel={goBackStep}
          />
        </Box>
      </Frame>
    );
  }

  // 【補足】baseUrl 手順: API のベース URL を入力する（空なら既定値）。
  // 【推測】TextField の key="gemini-base-url" などの名前は、元実装（Gemini CLI 系）からの名残。key は React が
  // 要素を区別するための値で、手順ごとに異なる key にすることで入力欄の状態を作り直している。
  if (state.step === 'baseUrl') {
    return (
      <Frame title={stepTitle} footer={STEP_HINT}>
        <Text color={theme.text.secondary}>
          Enter the API endpoint for this protocol.
        </Text>
        <Box marginTop={1}>
          <TextField
            key="gemini-base-url"
            value={state.baseUrl}
            placeholder={BASE_URL_PLACEHOLDER[state.protocol]}
            onSubmit={(value) => {
              // Empty input adopts the placeholder default, matching the
              // visible hint and upstream behavior.
              // 未入力ならプレースホルダーに示した既定値を使い、画面の案内と元の実装の挙動にそろえる。
              const effective =
                value.trim() || BASE_URL_PLACEHOLDER[state.protocol];
              dispatch({
                type: 'patch',
                patch: {
                  baseUrl: effective,
                  error: undefined,
                  step: 'apiKey',
                },
              });
            }}
            onCancel={goBackStep}
          />
        </Box>
        <ErrorLine error={state.error} />
      </Frame>
    );
  }

  // 【補足】endpoint 手順: プリセットに複数の接続先（例: 国際版/中国版、Coding Plan/通常 API）がある場合に選ぶ。
  if (state.step === 'endpoint') {
    const items = preset.endpoints.map((endpoint) => ({
      key: endpoint.id,
      value: endpoint.id,
      label: endpoint.label,
      sublabel: endpoint.url,
    }));
    const savedEndpointIndex = items.findIndex(
      (item) => item.key === state.endpoint?.id,
    );
    return (
      <Frame title={stepTitle} footer={MENU_HINT}>
        <RadioButtonSelect
          showNumbers={false}
          selectionColor={theme.status.success}
          initialIndex={savedEndpointIndex >= 0 ? savedEndpointIndex : 0}
          items={items}
          renderItem={menuRenderer(items)}
          onSelect={(id) => {
            const endpoint = preset.endpoints.find((entry) => entry.id === id);
            if (endpoint) {
              dispatch({
                type: 'patch',
                patch: { endpoint, step: 'apiKey' },
              });
            }
          }}
          onCancel={goBackStep}
        />
      </Frame>
    );
  }

  // 【補足】apiKey 手順: API キーを入力する。空ならエラー、プリセット固有の形式チェック（validateApiKey）があれば実施。
  // 通過したら models 手順へ進み、モデル探索に対応していれば discovering を true にして取得中表示にする。
  if (state.step === 'apiKey') {
    return (
      <Frame title={stepTitle} footer={STEP_HINT}>
        <Text color={theme.text.secondary}>
          Paste the API key for {state.endpoint?.label ?? preset.label}.
        </Text>
        <Box marginTop={1}>
          <TextField
            key="gemini-api-key"
            value={state.apiKey}
            placeholder={preset.apiKeyPlaceholder ?? 'sk-...'}
            onSubmit={(value) => {
              const trimmed = value.trim();
              if (!trimmed) {
                dispatch({
                  type: 'patch',
                  patch: { error: 'An API key is required.' },
                });
                return;
              }
              const keyError = preset.validateApiKey?.(trimmed);
              if (keyError) {
                dispatch({ type: 'patch', patch: { error: keyError } });
                return;
              }
              dispatch({
                type: 'patch',
                patch: {
                  apiKey: trimmed,
                  error: undefined,
                  step: 'models',
                  discovering: preset.supportsModelDiscovery,
                },
              });
            }}
            onCancel={goBackStep}
          />
        </Box>
        {state.endpoint?.documentationUrl ? (
          <Box marginTop={1}>
            <Link href={state.endpoint.documentationUrl}>
              <Text color={theme.text.link} underline>
                Documentation: {state.endpoint.documentationUrl}
              </Text>
            </Link>
          </Box>
        ) : null}
        <ErrorLine error={state.error} />
      </Frame>
    );
  }

  // 【補足】models 手順: 次の 4 つの表示を出し分ける。
  //   1. モデル一覧の取得中 → 「Loading models…」
  //   2. 候補が 1 つもない → モデル ID をカンマ区切りで直接入力（カスタムは詳細設定へ、プリセットは即接続）
  //   3. 直接入力モード（modelsCustomInput）→ 一覧にない ID を追加入力し、チェック済みモデルと統合
  //   4. 通常 → 検索欄付きのチェックリストで有効にするモデルを選ぶ
  if (state.step === 'models') {
    if (state.discovering) {
      return (
        <Frame title={stepTitle} footer={STEP_HINT}>
          <Text color={theme.text.secondary}>
            Loading models from provider…
          </Text>
        </Frame>
      );
    }
    if (state.modelOptions.length === 0) {
      return (
        <Frame title={stepTitle} footer={STEP_HINT}>
          <Text color={theme.text.secondary}>
            Enter model IDs separated by commas.
          </Text>
          <Box marginTop={1}>
            <TextField
              key="gemini-model-ids-empty"
              value={state.modelIdsText}
              placeholder="model-id-1, model-id-2"
              onSubmit={(value) => {
                if (state.busy) return;
                const ids = value
                  .split(',')
                  .map((id) => id.trim())
                  .filter(Boolean);
                if (ids.length === 0) {
                  dispatch({
                    type: 'patch',
                    patch: { error: 'Choose at least one model.' },
                  });
                  return;
                }
                dispatch({
                  type: 'patch',
                  patch: {
                    modelIdsText: ids.join(', '),
                    error: undefined,
                  },
                });
                if (preset.group === 'custom') {
                  dispatch({
                    type: 'patch',
                    patch: { primaryModelId: ids[0], step: 'advancedConfig' },
                  });
                } else {
                  void connect({
                    modelIdsText: ids.join(', '),
                    primaryModelId: ids[0],
                  });
                }
              }}
              onCancel={goBackStep}
            />
          </Box>
          <ErrorLine error={state.error} />
        </Frame>
      );
    }
    if (state.modelsCustomInput) {
      return (
        <Frame title={stepTitle} footer={STEP_HINT}>
          <Text color={theme.text.secondary}>
            Model ids outside the provider list, separated by commas. Enter to
            apply them together with the checked models.
          </Text>
          <Box marginTop={1}>
            <TextField
              key="gemini-model-ids"
              value={extraSelectedIds.join(', ')}
              placeholder="model-id"
              onSubmit={(value) => {
                const ids = value
                  .split(',')
                  .map((id) => id.trim())
                  .filter(Boolean);
                // Checked provider models lead, matching the wizard's
                // "selections + direct ids" merge on submit.
                // チェック済みのプロバイダーモデルを先に並べ、ウィザードが送信時に選択項目と直接指定の ID を統合する順序に合わせる。
                const checkedOptionIds = state.modelOptions.filter((id) =>
                  selectedModelSet.has(id),
                );
                const merged = [...new Set([...checkedOptionIds, ...ids])];
                if (merged.length === 0) {
                  dispatch({
                    type: 'patch',
                    patch: { error: 'Choose at least one model.' },
                  });
                  return;
                }
                dispatch({
                  type: 'patch',
                  patch: {
                    modelIdsText: merged.join(', '),
                    modelsCustomInput: false,
                    error: undefined,
                  },
                });
              }}
              onCancel={() =>
                dispatch({
                  type: 'patch',
                  patch: {
                    modelsCustomInput: false,
                    error: undefined,
                  },
                })
              }
            />
          </Box>
          <ErrorLine error={state.error} />
        </Frame>
      );
    }
    return (
      <Frame title={stepTitle} footer={MODEL_HINT}>
        <Text color={theme.text.secondary}>
          Select the models to enable
        </Text>
        {extraSelectedIds.length > 0 ? (
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              Also enabled (not returned by the provider):{' '}
              {extraSelectedIds.join(', ')}
            </Text>
          </Box>
        ) : null}
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.text.secondary}>Search</Text>
          <TextField
            key="model-search"
            value={state.modelsSearch}
            placeholder={
              state.modelsSearchFocused ? 'search' : 'press / to filter'
            }
            focus={state.modelsSearchFocused}
            onChange={handleModelsSearchChange}
            onKeyBeforeInput={(key) => {
              if (
                key.name === 'up' ||
                key.name === 'down' ||
                key.name === 'tab' ||
                key.name === 'enter'
              ) {
                dispatch({
                  type: 'patch',
                  patch: { modelsSearchFocused: false },
                });
                return true;
              }
              return false;
            }}
            onSubmit={() =>
              dispatch({
                type: 'patch',
                patch: { modelsSearchFocused: false },
              })
            }
            onCancel={() =>
              dispatch({
                type: 'patch',
                patch: { modelsSearch: '', modelsSearchFocused: false },
              })
            }
          />
        </Box>
        {modelSearchQuery && filteredModelOptions.length === 0 ? (
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>No models match.</Text>
          </Box>
        ) : null}
        <Box marginTop={1}>
          <RadioButtonSelect
            selectionColor={theme.status.success}
            showNumbers={false}
            isFocused={!state.modelsSearchFocused}
            items={[
              ...filteredModelOptions.map((id) => {
                const selected = selectedModelSet.has(id);
                const generation = isGenerationModel(id);
                return {
                  key: id,
                  value: id,
                  label: modelOptionLabel(
                    id,
                    selected,
                    presetModelById.get(id),
                  ),
                  ...(generation
                    ? {
                        disabled: !selected,
                        sublabel:
                          'Image/video/audio generation model — not available for chat',
                      }
                    : {}),
                };
              }),
              {
                key: '__custom__',
                value: '__custom__',
                label: 'Enter custom model ids…',
                sublabel: 'Add model ids the catalog does not list',
              },
            ]}
            onHighlight={setFocusedModelKey}
            onSelect={(value) => {
              if (state.busy) return;
              if (value === '__custom__') {
                dispatch({
                  type: 'patch',
                  patch: {
                    modelsCustomInput: true,
                    error: undefined,
                  },
                });
                return;
              }
              if (isGenerationModel(value)) {
                // Legacy selections can be checked off; new selections are
                // disabled before reaching this handler.
                // 従来の選択項目はチェックを外せる。
                // 新たな選択はこのハンドラーに届く前に無効化される。
                if (selectedModelSet.has(value)) toggleModel(value);
                return;
              }
              // Activate the highlighted model; keep the rest of the
              // checked set enabled in the provider entry.
              // 強調中のモデルを有効にし、ほかのチェック済みモデルもプロバイダーの項目で有効なまま保つ。
              const nextSelected = selectedModelSet.has(value)
                ? orderedSelectedIds
                : [...orderedSelectedIds, value];
              const nextModelIds = nextSelected.join(', ');
              if (preset.group === 'custom') {
                dispatch({
                  type: 'patch',
                  patch: {
                    modelIdsText: nextModelIds,
                    primaryModelId: value,
                    error: undefined,
                    step: 'advancedConfig',
                  },
                });
              } else {
                dispatch({
                  type: 'patch',
                  patch: { modelIdsText: nextModelIds, error: undefined },
                });
                void connect({
                  modelIdsText: nextModelIds,
                  primaryModelId: value,
                });
              }
            }}
            onCancel={goBackStep}
          />
        </Box>
        <ErrorLine error={state.error} />
      </Frame>
    );
  }

  // 【補足】advancedConfig 手順（カスタムのみ）: 思考・マルチモーダル（画像）・コンテキスト長を設定する。
  // row() は 1 行分のチェック項目を描画するローカル関数。フォーカス中の行は '›' と色で強調する。
  // コンテキスト長はインライン入力欄で、↑↓・Enter・Esc は onKeyBeforeInput で横取りしてフォーカス移動等に使う。
  if (state.step === 'advancedConfig') {
    const checkmark = (value: boolean) => (value ? '◉' : '○');
    const row = (
      index: number,
      label: string,
      value: boolean,
      marginLeft = 2,
    ) => (
      <Box marginTop={1} marginLeft={marginLeft}>
        <Text
          color={
            state.advancedFocus === index ? theme.status.success : undefined
          }
        >
          {state.advancedFocus === index ? '›' : ' '} {checkmark(value)} {label}
        </Text>
      </Box>
    );
    const modalityIndex = 2;
    return (
      <Frame
        title={stepTitle}
        footer="↑↓ to navigate, Space to toggle, Enter to continue, Esc to go back"
      >
        <Text color={theme.text.secondary}>
          Optional: configure advanced generation settings.
        </Text>
        {row(0, 'Enable thinking', state.thinkingEnabled)}
        <Box marginLeft={4}>
          <Text color={theme.text.secondary}>
            Allows the model to perform extended reasoning before responding.
          </Text>
        </Box>
        {row(1, 'Enable modality', state.modalityEnabled)}
        <Box marginLeft={4}>
          <Text color={theme.text.secondary}>
            Enables multimodal input capabilities (image, video, etc.).
          </Text>
        </Box>
        {state.modalityEnabled ? (
          <Box marginLeft={6} marginTop={0}>
            <Text
              color={
                state.advancedFocus === modalityIndex
                  ? theme.status.success
                  : undefined
              }
            >
              {state.advancedFocus === modalityIndex ? '›' : ' '}{' '}
              {checkmark(state.modalityImage)} Image
            </Text>
          </Box>
        ) : null}
        <Box marginTop={1} marginLeft={2} flexDirection="row">
          <Text
            color={
              state.advancedFocus === advancedContextIndex
                ? theme.status.success
                : undefined
            }
          >
            {state.advancedFocus === advancedContextIndex ? '›' : ' '} Context
            window:{' '}
          </Text>
          <TextField
            key="advanced-context-window"
            value={state.contextWindowSize}
            placeholder="auto"
            variant="inline"
            focus={state.advancedFocus === advancedContextIndex}
            onChange={handleContextWindowChange}
            onKeyBeforeInput={(key) => {
              if (key.name === 'up' || key.name === 'down') {
                moveAdvancedFocus(key.name === 'up' ? -1 : 1);
                return true;
              }
              if (key.name === 'space' || key.sequence === ' ') return true;
              if (key.name === 'enter') {
                submitAdvanced(state.contextWindowSize);
                return true;
              }
              if (key.name === 'escape') {
                goBackStep();
                return true;
              }
              return false;
            }}
            onSubmit={submitAdvanced}
            onCancel={goBackStep}
          />
        </Box>
        <Box marginLeft={4}>
          <Text color={theme.text.secondary}>
            Max input tokens (leave empty to auto-detect from model name).
          </Text>
        </Box>
        <ErrorLine error={state.error} />
      </Frame>
    );
  }

  // 【補足】review 手順（カスタムのみ）: settings.json に保存される JSON をプレビュー表示する。
  // 実際の保存（connect）は上の useKeypress で Enter を押したときに行われる。
  // reduce で「<プロバイダーID>/<モデルID>」→ 思考設定 のオブジェクトを組み立てている。
  if (state.step === 'review') {
    let preview: Record<string, unknown> | undefined;
    let previewError: string | undefined;
    try {
      const entry = buildEntry(state.modelIdsText);
      const preferences = state.modelIdsText
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
        .reduce<Record<string, unknown>>((all, id) => {
          all[`${entry.providerId}/${id}`] = thinkingPreference(
            state.thinkingEnabled,
          );
          return all;
        }, {});
      preview = {
        [entry.providerId]: entry.value,
        model: { preferences },
      };
    } catch (error) {
      previewError = error instanceof Error ? error.message : String(error);
    }
    return (
      <Frame title={stepTitle} footer="Enter to save, Esc to go back">
        <Text color={theme.text.primary}>
          The following JSON will be saved to settings.json:
        </Text>
        <Box marginTop={1} flexDirection="column">
          {preview ? (
            <Text>{JSON.stringify(preview, null, 2)}</Text>
          ) : (
            <Text color={theme.status.error}>{previewError}</Text>
          )}
        </Box>
        {state.busy ? (
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>Saving…</Text>
          </Box>
        ) : null}
        <ErrorLine error={state.error} />
      </Frame>
    );
  }

  return (
    <Frame title={stepTitle} footer={STEP_HINT}>
      <ErrorLine error={state.error} />
    </Frame>
  );
}

// 【補足】Qoder アカウントのサインイン画面。デバイス認証フロー（device flow: 表示した URL をブラウザで開いて
// 承認すると CLI 側が完了を検知する方式）でログインし、Qoder のモデル一覧から使うモデルを選ばせる。
// 状態（phase）の遷移: starting → waiting（ブラウザでの承認待ち）→ loading-models → models（選択）
//   いずれかで失敗すると error（再試行 / 戻る を選べる）。
function QoderLogin({
  config,
  settings,
  region,
  onBack,
  onDone,
}: {
  readonly config: Config;
  readonly settings: LoadedSettings;
  readonly region: QoderAccountRegion;
  readonly onBack: () => void;
  readonly onDone: (selection?: AuthDoneSelection) => void;
}): React.JSX.Element {
  const [state, dispatch] = useReducer(
    (
      current: {
        readonly phase:
          | 'starting'
          | 'waiting'
          | 'loading-models'
          | 'models'
          | 'error';
        readonly authUrl?: string;
        readonly error?: string;
        readonly models?: ReadonlyArray<{
          key: string;
          displayName: string;
          isDefault: boolean;
        }>;
      },
      next: Partial<{
        readonly phase:
          | 'starting'
          | 'waiting'
          | 'loading-models'
          | 'models'
          | 'error';
        readonly authUrl?: string;
        readonly error?: string;
        readonly models?: ReadonlyArray<{
          key: string;
          displayName: string;
          isDefault: boolean;
        }>;
      }>,
    ) => ({ ...current, ...next }),
    {
      phase: 'starting' as const,
    },
  );

  // 【補足】loginRef: 進行中のデバイスログインのハンドル（キャンセル用）。
  // cancelledRef: ユーザーが戻った・アンマウントされたことを示すフラグ。await の後で確認し、
  // 既に画面を離れていれば状態を更新しない（非同期処理の結果が古い画面に反映されるのを防ぐ）。
  const loginRef = useRef<{ cancel(): void } | undefined>(undefined);
  const cancelledRef = useRef(false);

  // 【補足】開始中・承認待ちの間だけ、ダイアログの Esc 操作を横取りしてログインを中止し、リージョン選択へ戻る。

  useRegisterActionHandlers(
    'Dialog',
    {
      'dialog:escape': () => {
        cancelledRef.current = true;
        loginRef.current?.cancel();
        loginRef.current = undefined;
        onBack();
        return true;
      },
    },
    state.phase === 'starting' || state.phase === 'waiting',
  );

  // 【補足】ログイン成功後の処理: リージョンと認証方式を設定に保存 → Qoder プロバイダーを登録 →
  // キャッシュを使わずにモデル一覧を取り直し、Qoder 由来のモデルだけを選択肢にする。
  const finishLogin = async (): Promise<void> => {
    persist(settings, region);
    dispatch({ phase: 'loading-models', error: undefined });
    // The session may have started with another auth type, so the Qoder
    // provider might not exist yet; register it before listing models.
    // 別の認証方式でセッションを開始していると Qoder プロバイダーがまだ存在しない場合があるため、モデルを列挙する前に登録する。
    const manager = config.getModelProviderManager();
    for (const provider of createQoderProviders(
      config.getSettingsService(),
      config.getModelTransportManager(),
      region,
    )) {
      await manager.registerAccountProvider(provider).catch((error: unknown) => {
        runLogger.warn(
          `[qoder-login] provider registration failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }
    const listed = await manager.listModels({ skipCache: true }).catch(() => []);
    if (cancelledRef.current) return;
    const qoderModels = listed
      .filter((model) => model.source === QODER_PROVIDER_ID)
      .map((model) => ({
        key: model.key,
        displayName: model.displayName,
        isDefault: model.isDefault === true,
      }));
    if (qoderModels.length === 0) {
      dispatch({
        phase: 'error',
        error:
          'Signed in, but no Qoder models are available for this account. Check your network or choose another provider.',
      });
      return;
    }
    dispatch({ phase: 'models', models: qoderModels });
  };

  // 【補足】サインインを開始する。認証 URL を表示し、ブラウザ起動が抑止されていなければ自動で開く。
  // handle.completion（承認完了を表す Promise）を待ち、完了したら finishLogin() へ進む。
  const start = async (): Promise<void> => {
    cancelledRef.current = false;
    dispatch({ phase: 'starting', error: undefined });
    try {
      const client = createQoderClient({ region });
      // Always run the full device flow: /auth is an explicit sign-in action,
      // so an existing account must not skip the browser step.
      // /auth は明示的なサインイン操作なので、既存アカウントがあってもブラウザーの手順を省かず、常にデバイス認証を最初から行う。
      const handle = client.api.auth.startDeviceLogin();
      loginRef.current = handle;
      dispatch({ phase: 'waiting', authUrl: handle.authUrl });
      if (!config.isBrowserLaunchSuppressed?.()) {
        void openBrowserSecurely(handle.authUrl).catch((error: unknown) => {
          runLogger.debug(
            `[qoder-login] could not open the browser: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      }
      await handle.completion;
      loginRef.current = undefined;
      if (cancelledRef.current) return;
      await finishLogin();
    } catch (error) {
      loginRef.current = undefined;
      if (cancelledRef.current) return;
      dispatch({
        phase: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // 【補足】マウント時にサインインを開始し、アンマウント時（cleanup）は進行中のログインをキャンセルする。
  useEffect(() => {
    void start();
    return () => {
      cancelledRef.current = true;
      loginRef.current?.cancel();
      loginRef.current = undefined;
    };
    // Start once on mount; retries go through the error screen.
    // マウント時に一度だけ開始する。
    // 再試行はエラー画面から行う。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (state.phase === 'models') {
    return (
      <Frame title="Qoder · Select Model" footer={MENU_HINT}>
        <Text color={theme.text.secondary}>
          Choose the model this session should use, or press Esc to keep the
          current one.
        </Text>
        <Box marginTop={1}>
          <RadioButtonSelect
            showNumbers={false}
            selectionColor={theme.status.success}
            items={(state.models ?? []).map((model) => ({
              key: model.key,
              value: model.key,
              label: model.displayName,
              sublabel: model.key,
            }))}
            onSelect={(key) => onDone({ modelKey: key })}
            onCancel={() => {
              // Esc keeps an explicitly configured session model. Without one
              // the anchor still resolves to the shared 'auto' fallback, which
              // the Qoder catalog does not serve, so adopt the catalog default
              // instead of leaving the session unusable.
              // Esc では明示的に設定したセッションのモデルを維持する。
              // 設定がなければ参照先は共通の代替値 auto になるが、Qoder のカタログでは提供されないため、セッションで使えるようカタログの既定値を採用する。
              const current = settings.merged.model?.name;
              if (current && current !== 'auto') {
                onDone();
                return;
              }
              const fallback =
                (state.models ?? []).find((model) => model.isDefault) ??
                state.models?.[0];
              onDone(fallback ? { modelKey: fallback.key } : undefined);
            }}
          />
        </Box>
      </Frame>
    );
  }

  return (
    <Frame
      title="Qoder Sign-in"
      footer={
        state.phase === 'waiting' ? 'Esc to cancel sign-in' : undefined
      }
    >
      {state.phase === 'starting' && (
        <Text color={theme.text.secondary}>Starting sign-in…</Text>
      )}
      {state.phase === 'loading-models' && (
        <Text color={theme.text.secondary}>Loading models…</Text>
      )}
      {state.phase === 'waiting' && (
        <Box flexDirection="column">
          <Text color={theme.text.secondary}>
            Open this URL to sign in to Qoder:
          </Text>
          <Text color={theme.text.primary}>{state.authUrl}</Text>
          <Text color={theme.text.secondary}>Waiting for authorization…</Text>
        </Box>
      )}
      {state.phase === 'error' && (
        <Box flexDirection="column">
          <Text color={theme.status.error}>{state.error}</Text>
          <RadioButtonSelect
            showNumbers={false}
            selectionColor={theme.status.success}
            items={[
              {
                key: 'retry',
                value: 'retry',
                label: 'Try again',
                sublabel: 'Start a new sign-in',
              },
              {
                key: 'back',
                value: 'back',
                label: 'Back',
                sublabel: 'Return to region selection',
              },
            ]}
            onSelect={(value) => {
              if (value === 'back') onBack();
              else void start();
            }}
          />
        </Box>
      )}
    </Frame>
  );
}

// 【補足】Qoder ログインの結果として、リージョンと認証方式（QODER_OAUTH）をユーザー設定に保存する。
// 書き込みに失敗したら例外を投げる（呼び出し元 finishLogin → start の catch でエラー画面になる）。
function persist(
  settings: LoadedSettings,
  region: QoderAccountRegion,
): void {
  const savedRegion = settings.setValue(
    SettingScope.User,
    'security.auth.qoderRegion',
    region,
  );
  const savedType = settings.setValue(
    SettingScope.User,
    'security.auth.selectedType',
    AuthType.QODER_OAUTH,
  );
  if (!savedRegion || !savedType) {
    throw new Error('Could not write Qoder account settings to settings.json.');
  }
}

// 【補足】購入ページ表示中に会員資格を問い合わせる間隔（5 秒）と、問い合わせを続ける上限時間（2 分）。
// `5_000` の `_` は数値の桁区切り（Java と同じ）。
const PURCHASE_POLL_INTERVAL_MS = 5_000;
const PURCHASE_POLL_TIMEOUT_MS = 120_000;

// 【補足】Qwen アカウントのサインイン画面の状態:
// starting（開始中）→ waiting（ブラウザでの承認待ち）→ purchase（有料プランでないため購入待ち）
// → activating（モデルの有効化中）→ success（完了）/ error（失敗）
type QwenAccountPhase =
  | 'starting'
  | 'waiting'
  | 'purchase'
  | 'activating'
  | 'success'
  | 'error';

interface QwenAccountState {
  readonly phase: QwenAccountPhase;
  readonly authUrl?: string;
  readonly userCode?: string;
  readonly email?: string;
  readonly plan?: string;
  readonly model?: string;
  readonly message?: string;
  readonly checking?: boolean;
}

/**
 * Qwen membership sign-in: device authorization, membership confirmation and
 * model activation. Plus/Pro accounts are connected immediately; other plans
 * stay on a purchase page that polls membership until the window expires.
 */
// Qwen メンバーシップへのサインインでは、デバイス認証、会員資格の確認、モデルの有効化を行う。
// Plus と Pro はすぐ接続する。
// ほかのプランは購入ページに留まり、期限まで会員資格を定期的に問い合わせる。
// 【補足】呼び出し元は AuthDialog（page.kind === 'qwen-account'）。成功すると providers に Qwen サブスクリプションの
// プロバイダー定義を保存し、security.auth.selectedType を QWEN_SUBSCRIPTION にする（authGate.tsx が有効性を確認する）。
function QwenAccountLogin({
  config,
  settings,
  onBack,
  onDone,
}: {
  readonly config: Config;
  readonly settings: LoadedSettings;
  readonly onBack: () => void;
  readonly onDone: (selection?: AuthDoneSelection) => void;
}): React.JSX.Element {
  // 【補足】attempt: 試行回数。値を増やすと下の useEffect が再実行され、サインインを最初からやり直す
  // （「Try again」「Use another account」で使用）。
  // lifetime: 今回の試行の AbortController。中止（abort）すると進行中の通信・待機がすべて打ち切られる。
  // sessionRef / activateRef: useEffect 内で作ったセッションと有効化関数を、外側のボタン処理（checkAgain 等）から使うための参照。
  const [attempt, setAttempt] = useState(0);
  const [state, dispatch] = useReducer(
    (current: QwenAccountState, patch: Partial<QwenAccountState>) => ({
      ...current,
      ...patch,
    }),
    { phase: 'starting' } as QwenAccountState,
  );
  const lifetime = useRef<AbortController | undefined>(undefined);
  const sessionRef = useRef<QwenSubscriptionSession | undefined>(undefined);
  const activateRef = useRef<
    ((info: QwenSubscriptionUserInfo) => Promise<void>) | undefined
  >(undefined);

  // 【補足】進行中の試行を中止する（AbortSignal を受け取っている通信や waitFor が中断される）。
  const cancel = (): void => {
    lifetime.current?.abort();
    lifetime.current = undefined;
  };

  useRegisterActionHandlers(
    'Dialog',
    {
      'dialog:escape': () => {
        cancel();
        onBack();
        return true;
      },
    },
    state.phase !== 'success',
  );

  // 【補足】サインイン処理の本体。attempt が変わるたびに最初から実行し直す。手順:
  //   1. AbortController とサブスクリプションセッションを用意
  //   2. session.signIn() でデバイス認証を開始。認証 URL が決まったらコールバックで画面に表示し、ブラウザを開く
  //   3. 承認されたら会員情報（info）で applyMembership():
  //      - Plus/Pro → activate(): モデル一覧を取得 → 使うモデルを選定 → providers と認証方式を設定に保存 → success
  //      - それ以外 → purchase 画面にして pollPurchase() で 5 秒ごとに会員資格を確認（最大 2 分）
  //   4. 途中の例外は subscriptionErrorPatch() で利用者向けメッセージに変換して error 画面へ
  // cleanup では alive = false と abort() により、以後の状態更新と通信を止める。
  // patch() は「まだ有効な試行のときだけ状態を更新する」ためのラッパー。
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    lifetime.current = controller;
    const session = new QwenSubscriptionSession();
    sessionRef.current = session;
    let alive = true;
    const patch = (next: Partial<QwenAccountState>): void => {
      if (alive && !signal.aborted) dispatch(next);
    };

    const activate = async (info: QwenSubscriptionUserInfo): Promise<void> => {
      patch({
        phase: 'activating',
        email: info.email,
        plan: planLabel(info.member_type),
        message: undefined,
      });
      const { models } = await session.getModels(signal);
      signal.throwIfAborted();
      const modelId = selectQwenSubscriptionModel(models);
      if (!modelId) throw new QwenSubscriptionOAuthError('models_unavailable');
      const entry = buildQwenSubscriptionProviderEntry(models);
      const savedProvider = settings.setValue(
        SettingScope.User,
        ['providers', entry.providerId],
        entry.value,
      );
      const savedAuthType = settings.setValue(
        SettingScope.User,
        'security.auth.selectedType',
        AuthType.QWEN_SUBSCRIPTION,
      );
      if (!savedProvider || !savedAuthType) {
        throw new Error(
          'Could not write Qwen account settings to settings.json.',
        );
      }
      patch({
        phase: 'success',
        email: info.email,
        plan: planLabel(info.member_type),
        model: modelId,
      });
    };
    activateRef.current = activate;

    const applyMembership = async (
      info: QwenSubscriptionUserInfo,
    ): Promise<void> => {
      if (isPaidPlan(info.member_type)) {
        await activate(info);
        return;
      }
      patch({
        phase: 'purchase',
        email: info.email,
        plan: planLabel(info.member_type),
        message: undefined,
      });
      await pollPurchase(session, signal, patch, activate);
    };

    void (async () => {
      patch({ phase: 'starting' });
      const info = await session.signIn((device) => {
        if (!alive || signal.aborted) return;
        const url = getQwenSubscriptionAuthorizationUrl(device);
        patch({
          phase: 'waiting',
          authUrl: url,
          userCode: device.user_code,
        });
        if (!config.isBrowserLaunchSuppressed?.()) {
          void openBrowserSecurely(url).catch((error: unknown) => {
            runLogger.debug(
              `[qwen-subscription] could not open the browser: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
        }
      }, signal);
      signal.throwIfAborted();
      await applyMembership(info);
    })().catch((error: unknown) => {
      if (signal.aborted) return;
      patch(subscriptionErrorPatch(error));
    });

    return () => {
      alive = false;
      controller.abort();
      if (lifetime.current === controller) lifetime.current = undefined;
    };
  }, [attempt, config, settings]);

  // 【補足】購入画面の「Check again」: 会員情報を 1 回だけ問い合わせ、有料プランになっていれば有効化する。
  // まだなら案内メッセージを出す。確認中（checking）の二重実行は防ぐ。
  const checkAgain = (): void => {
    const session = sessionRef.current;
    const signal = lifetime.current?.signal;
    const activate = activateRef.current;
    if (!session || !signal || signal.aborted || state.checking || !activate) {
      return;
    }
    dispatch({ checking: true, message: undefined });
    void session
      .getUserInfo(signal)
      .then(async (info) => {
        if (signal.aborted) return;
        if (!info) throw new QwenSubscriptionOAuthError('session_changed');
        if (isPaidPlan(info.member_type)) {
          dispatch({ checking: false });
          await activate(info);
          return;
        }
        dispatch({
          checking: false,
          message: choosePlanMessage,
        });
      })
      .catch((error: unknown) => {
        if (!signal.aborted) dispatch(subscriptionErrorPatch(error));
      });
  };

  // 【補足】「Use another account」: 現在の試行を中止し、ローカルでサインアウトしてから attempt を増やして再サインインする。
  const switchAccount = (): void => {
    const session = sessionRef.current;
    cancel();
    void (async () => {
      await session?.signOut().catch(() => undefined);
      setAttempt((value) => value + 1);
    })();
  };

  // 【補足】「View Plans」: プラン購入ページをブラウザで開く。開けない・ブラウザ起動が抑止されている場合は URL を表示する。
  const openPlans = (): void => {
    const url = getQwenSubscriptionPlansUrl();
    if (!config.isBrowserLaunchSuppressed?.()) {
      void openBrowserSecurely(url).catch(() => {
        dispatch({ message: `Open this page to manage your plan: ${url}` });
      });
      return;
    }
    dispatch({ message: `Open this page to manage your plan: ${url}` });
  };

  // 【補足】success 画面: Continue（または Esc）で、選定したモデルのキーを onDone に渡して完了する。
  if (state.phase === 'success') {
    return (
      <Frame title="Qwen Account" footer="Enter to continue">
        <Text color={theme.text.primary}>
          Signed in as {state.email ?? 'your Qwen account'}.
        </Text>
        <Text color={theme.text.primary}>
          Plan: {state.plan ?? 'Active'} · Model: {state.model}
        </Text>
        <Box marginTop={1}>
          <RadioButtonSelect
            showNumbers={false}
            selectionColor={theme.status.success}
            items={[
              {
                key: 'continue',
                value: 'continue',
                label: 'Continue',
                sublabel: 'Start using Qwen models',
              },
            ]}
            onSelect={() =>
              onDone(
                state.model
                  ? {
                      modelKey: `${QWEN_SUBSCRIPTION_PROVIDER_ID}/${state.model}`,
                    }
                  : undefined,
              )
            }
            onCancel={() =>
              onDone(
                state.model
                  ? {
                      modelKey: `${QWEN_SUBSCRIPTION_PROVIDER_ID}/${state.model}`,
                    }
                  : undefined,
              )
            }
          />
        </Box>
      </Frame>
    );
  }

  if (state.phase === 'error') {
    return (
      <Frame title="Qwen Account" footer={MENU_HINT}>
        <Text color={theme.status.error}>
          {state.message ?? 'Qwen sign-in failed. Please try again.'}
        </Text>
        <Box marginTop={1}>
          <RadioButtonSelect
            showNumbers={false}
            selectionColor={theme.status.success}
            items={[
              {
                key: 'retry',
                value: 'retry',
                label: 'Try again',
                sublabel: 'Start a new sign-in',
              },
              {
                key: 'back',
                value: 'back',
                label: 'Back',
                sublabel: 'Return to the provider menu',
              },
            ]}
            onSelect={(value) => {
              if (value === 'back') {
                cancel();
                onBack();
              } else {
                setAttempt((current) => current + 1);
              }
            }}
            onCancel={onBack}
          />
        </Box>
      </Frame>
    );
  }

  // 【補足】purchase 画面: 有料プランでない場合に、プラン購入・再確認・アカウント切り替え・戻る、を選ばせる。
  if (state.phase === 'purchase') {
    return (
      <Frame title="Qwen Account" footer={MENU_HINT}>
        <Text color={theme.text.primary}>
          Signed in as {state.email ?? 'your Qwen account'}.
        </Text>
        <Text color={theme.text.primary}>
          Plan: {state.plan ?? 'Free'} · Qwen Code requires Plus or Pro
        </Text>
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.text.secondary}>
            {state.message ?? choosePlanMessage}
          </Text>
          {state.checking ? (
            <Text color={theme.text.secondary}>Checking membership…</Text>
          ) : null}
        </Box>
        <Box marginTop={1}>
          <RadioButtonSelect
            showNumbers={false}
            selectionColor={theme.status.success}
            items={[
              {
                key: 'plans',
                value: 'plans',
                label: 'View Plans',
                sublabel: 'Open the Qwen plans page in your browser',
              },
              {
                key: 'check',
                value: 'check',
                label: 'Check again',
                sublabel: 'Recheck membership after completing payment',
              },
              {
                key: 'switch',
                value: 'switch',
                label: 'Use another account',
                sublabel: 'Sign out locally and start a new sign-in',
              },
              {
                key: 'back',
                value: 'back',
                label: 'Back',
                sublabel: 'Return to the provider menu',
              },
            ]}
            onSelect={(value) => {
              if (value === 'plans') openPlans();
              else if (value === 'check') checkAgain();
              else if (value === 'switch') switchAccount();
              else {
                cancel();
                onBack();
              }
            }}
            onCancel={() => {
              cancel();
              onBack();
            }}
          />
        </Box>
      </Frame>
    );
  }

  return (
    <Frame
      title="Qwen Account"
      footer={
        state.phase === 'waiting' ? 'Esc to cancel sign-in' : undefined
      }
    >
      {state.phase === 'starting' && (
        <Text color={theme.text.secondary}>Starting sign-in…</Text>
      )}
      {state.phase === 'activating' && (
        <Text color={theme.text.secondary}>
          Signed in as {state.email ?? 'your Qwen account'}. Loading
          models…
        </Text>
      )}
      {state.phase === 'waiting' && (
        <Box flexDirection="column">
          <Text color={theme.text.secondary}>
            Open this URL to sign in to Qwen:
          </Text>
          <Text color={theme.text.primary}>{state.authUrl}</Text>
          {state.userCode ? (
            <Text color={theme.text.secondary}>
              Confirmation code: {state.userCode}
            </Text>
          ) : null}
          <Text color={theme.text.secondary}>Waiting for authorization…</Text>
        </Box>
      )}
    </Frame>
  );
}

const choosePlanMessage =
  "Your subscription isn't active yet. If you've completed payment, please wait a moment and check again.";

// 【補足】Qwen Code を使える有料プラン（Plus / Pro）かどうか。大文字小文字は区別しない。
function isPaidPlan(memberType: string): boolean {
  const value = memberType.toLowerCase();
  return value === 'plus' || value === 'pro';
}

// 【補足】プラン名を表示用に先頭だけ大文字にする（例: 'plus' → 'Plus'）。
function planLabel(memberType: string): string {
  const value = memberType.toLowerCase();
  return value.charAt(0).toUpperCase() + value.slice(1);
}

// 【補足】認証情報そのものが無効になった（別セッションに切り替わった、リフレッシュトークンが拒否された）エラーかどうか。
// pollPurchase では、一時的な通信エラーは無視して再試行し、この種のエラーだけは即座に中断するために使う。
function isCredentialFailure(error: unknown): boolean {
  const failure = toSubscriptionOAuthError(error, 'userinfo');
  return (
    failure.code === 'session_changed' ||
    (failure.stage === 'refresh' && failure.code === 'invalid_grant')
  );
}

// 【補足】購入完了を待つポーリング（定期的な問い合わせ）。期限（2 分）まで 5 秒ごとに会員情報を取得し、
// 有料プランになったら activate() して終了する。期限切れなら購入画面のまま案内メッセージを出して終わる。
// 中止（signal.aborted）や認証情報エラーは例外として呼び出し元に伝える。
async function pollPurchase(
  session: QwenSubscriptionSession,
  signal: AbortSignal,
  patch: (next: Partial<QwenAccountState>) => void,
  activate: (info: QwenSubscriptionUserInfo) => Promise<void>,
): Promise<void> {
  const deadline = Date.now() + PURCHASE_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await waitFor(PURCHASE_POLL_INTERVAL_MS, signal);
    signal.throwIfAborted();
    let info: QwenSubscriptionUserInfo | null;
    try {
      info = await session.getUserInfo(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (isCredentialFailure(error)) throw error;
      continue;
    }
    if (!info) throw new QwenSubscriptionOAuthError('session_changed');
    if (isPaidPlan(info.member_type)) {
      await activate(info);
      return;
    }
  }
  patch({
    phase: 'purchase',
    checking: false,
    message: choosePlanMessage,
  });
}

// 【補足】サインイン関連のエラーを、error 画面に表示する状態（メッセージ）へ変換する。
// 優先順位: (1) 認可の待ち時間切れ → (2) 認証情報が無効（再度 /auth を案内）→ (3) 失敗した段階（stage）ごとの定型文。
// (3) では拒否・レート制限（429）・OAuth の代表的なエラーコードに応じて補足を追記する。
function subscriptionErrorPatch(
  error: unknown,
): Partial<QwenAccountState> {
  const failure = toSubscriptionOAuthError(error, 'exchange');
  if (failure.code === 'expired_token' && failure.stage === 'exchange') {
    return {
      phase: 'error',
      message:
        'Authentication timed out. Please try again or select a different authentication method.',
    };
  }
  if (
    failure.code === 'session_changed' ||
    (failure.stage === 'refresh' && failure.code === 'invalid_grant') ||
    (failure.stage === 'userinfo' &&
      (failure.status === 401 || failure.code === 'invalid_token'))
  ) {
    return {
      phase: 'error',
      message:
        'Your login credentials are no longer valid. Run /auth to sign in again.',
    };
  }
  const messages: Record<string, string> = {
    device: 'Could not request an authorization link. Please try again.',
    exchange: 'Could not complete authorization. Please try again.',
    credentials:
      'Could not read or save Qwen credentials. Check local file permissions and disk space.',
    userinfo: "Couldn't check your subscription status. Please try again.",
    refresh: 'Could not refresh your Qwen session. Please try again.',
    revoke:
      'You are signed out locally, but the remote session could not be revoked.',
    cleanup:
      'Could not remove local Qwen credentials. Check local file permissions.',
  };
  let message =
    messages[failure.stage ?? 'exchange'] ??
    'Qwen sign-in failed. Please try again.';
  if (failure.code === 'access_denied') {
    message += ' Authorization or access was denied.';
  } else if (failure.status === 429) {
    message += ' Too many requests. Please try again later.';
  } else if (
    [
      'invalid_grant',
      'invalid_client',
      'invalid_scope',
      'invalid_request',
      'unsupported_grant_type',
    ].includes(failure.code)
  ) {
    message += ` (${failure.code})`;
  }
  return { phase: 'error', message };
}

// 【補足】中止可能な sleep。ms ミリ秒後に resolve し、途中で signal が中止されたらタイマーを解除して reject する。
// どちらの経路でも、もう一方の後始末（タイマー解除 / イベントリスナー解除）を行ってリークを防いでいる。
function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// 【補足】エラーメッセージがあるときだけ赤字で 1 行表示する小さなコンポーネント。
function ErrorLine({ error }: { readonly error?: string }): React.JSX.Element | null {
  return error ? (
    <Box marginTop={1}>
      <Text color={theme.status.error}>{error}</Text>
    </Box>
  ) : null;
}

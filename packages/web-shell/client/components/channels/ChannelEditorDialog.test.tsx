/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

// 【補足】このファイルの役割: ChannelEditorDialog.tsx（チャネル＝外部サービス連携の作成・編集ダイアログ）の単体テスト。
// - jsdom 上で createRoot に直接描画し、DOM 操作（入力・クリック・Radix の Select/RadioGroup 操作）で
//   ユーザー操作を再現して、表示内容（i18n 済みのラベル・説明・セクション配置）と onSave に渡る
//   保存リクエスト（config / secrets / expectedRevision）を検証する。
// - チャネル種別ディスクリプタ（DaemonChannelTypeDescriptor）はテスト用の固定値（下の定数群）を使い、
//   ラベルはわざと i18n の訳と異なる文字列（"(descriptor)" 付き等）にして「訳が欠けたら検知できる」ようにしている。
// - 対象範囲: 汎用/Feishu/WeCom Webhook、DingTalk、GitHub/GitLab（リポジトリ別設定・PR バウンドセッション）、
//   WeChat ログイン、Email、QR バインド、詳細設定パネルの段階的開示（progressive disclosure）など。
// - 関連: ./channel-editor-state.ts（下書き生成・検証・保存リクエスト組み立て）、../../i18n（訳語辞書）、
//   ./ChannelsManagerPage.tsx（本番での呼び出し元）。
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonChannelInstanceSnapshot,
  DaemonChannelTypeDescriptor,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { plugin as emailPlugin } from '@qwen-code/channel-email';

// 【補足】React に「テスト環境なので act() 外の state 更新を警告せよ」と伝えるフラグ。
// Testing Library を使わず createRoot を直接使うため、自前で設定する必要がある。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】DingTalk チャネルのテスト用ディスクリプタ（フォームの元になるフィールド定義一覧）。
// string（clientId）/ secret（clientSecret）/ enum（sessionScope）/ object（interactiveCards）の各種別を含み、
// 種別ごとにどの入力部品が描画されるかの基準になる。object 型はテキスト入力として描画されないことも検証対象。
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
    },
    {
      key: 'clientSecret',
      label: 'Client Secret',
      kind: 'secret',
      required: true,
    },
    {
      key: 'sessionScope',
      // Descriptor labels intentionally differ from the i18n values so a
      // missing i18n key surfaces the untranslated fallback instead of
      // passing the copy assertions below.
      // 日本語
      // ディスクリプタのラベルは意図的に i18n の訳語と異ならせてあり、i18n キーが欠けた場合は
      // 未翻訳のフォールバック文字列が表示されて、下のコピー（文言）検証で失敗するようにしている。
      label: 'Session scope (descriptor)',
      kind: 'enum',
      required: true,
      default: 'user',
      options: [
        { value: 'user', label: 'Descriptor per user' },
        { value: 'thread', label: 'Descriptor per thread' },
        { value: 'chat_thread', label: 'Descriptor per chat' },
        { value: 'single', label: 'Descriptor shared' },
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

// 【補足】DINGTALK にアクセス制御フィールド（privatePolicy＝DM ポリシー / allowedUsers / groupPolicy）を足したもの。
// ポリシーは disabled（無効）/ pairing（ペアリング承認制）/ allowlist（許可リスト）/ open（誰でも）の 4 種。
const DINGTALK_WITH_ACCESS: DaemonChannelTypeDescriptor = {
  ...DINGTALK,
  fields: [
    ...DINGTALK.fields,
    {
      key: 'privatePolicy',
      label: 'Private Policy',
      kind: 'enum',
      required: true,
      default: 'allowlist',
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

// Same field keys as the real GitHub descriptor; labels/descriptions
// intentionally differ from the i18n values so a missing FIELD_LABEL_KEYS
// entry or i18n key surfaces the untranslated descriptor fallback.
//
// 日本語
// フィールドキーは実際の GitHub ディスクリプタと同じ。ラベル/説明は意図的に i18n の訳語と異ならせてあり、
// FIELD_LABEL_KEYS のエントリや i18n キーが欠けた場合に、未翻訳のディスクリプタ文字列が表示されて検知できる。
// 【補足】deliverToBoundSessions（PR に紐づいたセッションへ配信する）、requireBoundWatch（レビュー/検証セッションに
// 稼働中ウォッチを要求する）、prWatchEvents（非推奨の監視イベント選択）が「PR バウンドセッション」パネルの対象。
const GITHUB_BOUND: DaemonChannelTypeDescriptor = {
  type: 'github',
  displayName: 'GitHub',
  manageable: true,
  fields: [
    { key: 'token', label: 'Token (descriptor)', kind: 'secret' },
    {
      key: 'deliverToBoundSessions',
      label: 'Bound sessions (descriptor)',
      kind: 'boolean',
      default: 'false',
      description: 'Descriptor description for bound sessions',
    },
    {
      key: 'requireBoundWatch',
      label: 'Bound watch gate (descriptor)',
      kind: 'boolean',
      default: 'false',
      description: 'Descriptor description for the bound watch gate',
    },
    {
      key: 'prWatchEvents',
      label: 'Watch events (descriptor)',
      kind: 'string-list',
      description: 'Descriptor description for watch events',
      options: [
        { value: 'ci_failure', label: 'ci_failure' },
        { value: 'merge_conflict', label: 'merge_conflict' },
      ],
    },
  ],
};

// 【補足】clientSecret を任意（required: false）にした DingTalk。保存済み任意シークレットに「Clear」操作が出るかの検証用。
const OPTIONAL_SECRET: DaemonChannelTypeDescriptor = {
  ...DINGTALK,
  fields: DINGTALK.fields.map((field) =>
    field.key === 'clientSecret' ? { ...field, required: false } : field,
  ),
};

// 【補足】groupPolicy が required でなく default も無い GitHub 型ディスクリプタ。
// ディスクリプタ駆動の groupPolicy 下書きからペアリング UI が出るかの検証に使う。
const GROUP_POLICY_DESCRIPTOR: DaemonChannelTypeDescriptor = {
  type: 'github',
  displayName: 'GitHub',
  manageable: true,
  fields: [
    ...DINGTALK.fields,
    {
      key: 'groupPolicy',
      label: 'Group Policy',
      kind: 'enum',
      required: false,
      options: [
        { value: 'open', label: 'Open' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'disabled', label: 'Disabled' },
      ],
    },
  ],
};

// 【補足】token と useLocalGh（ローカルの gh CLI 認証を使う）だけを持つ最小の GitHub ディスクリプタ。
const GITHUB_LOCAL_GH: DaemonChannelTypeDescriptor = {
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
  ],
};

// Mirrors the registry-composed GitHub catalog: the plugin fields plus the
// injected privatePolicy/allowedUsers that the adapter never reads.
//
// 日本語
// レジストリが合成した GitHub カタログを再現したもの: プラグイン自身のフィールドに、
// アダプターが一切読まない privatePolicy / allowedUsers が注入されている。
// 【補足】envResolvable: true は「`$ENV_NAME` のように環境変数参照で値を指定できる」フィールドを表す【推測】。
const GITHUB_CONFIGURED: DaemonChannelTypeDescriptor = {
  type: 'github',
  displayName: 'GitHub',
  manageable: true,
  fields: [
    {
      key: 'token',
      label: 'Personal Access Token',
      kind: 'secret',
      envResolvable: true,
    },
    {
      key: 'useLocalGh',
      label: 'Use Local GitHub CLI Authentication',
      kind: 'boolean',
    },
    {
      key: 'baseUrl',
      label: 'Base URL',
      kind: 'string',
      envResolvable: true,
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
      key: 'reasonFilter',
      label: 'Reason Filter',
      kind: 'string-list',
      options: [
        { value: 'mention', label: 'mention' },
        { value: 'review_requested', label: 'review_requested' },
        { value: 'ci_activity', label: 'ci_activity' },
        { value: 'comment', label: 'comment' },
      ],
    },
    {
      key: 'privatePolicy',
      label: 'Private Policy',
      kind: 'enum',
      required: true,
      default: 'pairing',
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

// GitLab mirrors GitHub's shape: it declares groupPolicy itself and receives
// the injected privatePolicy/allowedUsers that its group-only adapter never
// reads (GitlabAdapter builds every envelope with isGroup: true).
//
// 日本語
// GitLab は GitHub と同じ形: groupPolicy を自前で宣言し、グループ専用のアダプターが読まない
// privatePolicy / allowedUsers を注入される（GitlabAdapter はすべてのエンベロープを isGroup: true で組み立てる）。
const GITLAB_CONFIGURED: DaemonChannelTypeDescriptor = {
  type: 'gitlab',
  displayName: 'GitLab',
  manageable: true,
  fields: [
    {
      key: 'token',
      label: 'Personal Access Token',
      kind: 'secret',
      envResolvable: true,
    },
    {
      key: 'baseUrl',
      label: 'Base URL',
      kind: 'string',
      envResolvable: true,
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
      default: 'pairing',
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

// 【補足】exclusiveMinimum: 0（0 より大きいこと＝0 自体は不可）を持つ number フィールド。範囲外メッセージの検証用。
const EXCLUSIVE_MINIMUM: DaemonChannelTypeDescriptor = {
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

// The shared `instructions` control the channel registry injects into every
// manageable channel (channel-registry.ts), plus a plain string sibling. The
// descriptor label and description for `instructions` intentionally differ from
// the i18n values so a missing i18n key surfaces the untranslated fallback
// instead of passing the assertions below.
//
// 日本語
// チャネルレジストリ（channel-registry.ts）が管理可能な全チャネルに注入する共通の `instructions` 入力と、
// 普通の string フィールドを 1 つ並べたもの。`instructions` のディスクリプタ上のラベルと説明は意図的に
// i18n の訳語と異ならせてあり、i18n キーが欠けたら未翻訳のフォールバックが表示されて下の検証が失敗する。
const MULTILINE_INSTRUCTIONS: DaemonChannelTypeDescriptor = {
  type: 'example',
  displayName: 'Example',
  manageable: true,
  fields: [
    {
      key: 'instructions',
      label: 'Session instructions (descriptor)',
      description: 'DESCRIPTOR FALLBACK COPY',
      kind: 'string',
      multiline: true,
    },
    {
      key: 'apiEndpoint',
      label: 'API endpoint (descriptor)',
      kind: 'string',
    },
  ],
};

// A non-GitHub channel carrying the connection and routing field keys the
// section split keys on, so the split is not pinned to the GitHub editor.
//
// 日本語
// セクション分割のキーになる接続系・ルーティング系のフィールドキーを持つ GitHub 以外のチャネル。
// これにより、セクション分割が GitHub エディタ専用の実装に固定されていないことを確かめる。
const GITLAB_ROUTING: DaemonChannelTypeDescriptor = {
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
      key: 'baseUrl',
      label: 'Instance URL',
      kind: 'string',
    },
    {
      key: 'defaultMessageRoute',
      label: 'Default Message Route',
      kind: 'string',
    },
    {
      key: 'messageRoutes',
      label: 'Message Routes',
      kind: 'record',
    },
  ],
};

// 【補足】編集対象の既存インスタンス（保存済みチャネル）のスナップショット。
// secrets には値そのものではなく「保存済みか（present）・どこにあるか（source）」だけが入る。
// ブラウザへ秘密値を返さない設計のため、UI は「保存済み → preserve / replace / clear」を扱う。
const INSTANCE: DaemonChannelInstanceSnapshot = {
  name: 'release-bot',
  config: {
    type: 'dingtalk',
    clientId: 'stored-id',
    privatePolicy: 'open',
  },
  secrets: {
    clientSecret: { present: true, source: 'environment' },
  },
  startsWithServe: false,
  runtime: { state: 'stopped' },
};

// 【補足】DM ポリシーが pairing で、設定済み許可リスト（allowedUsers）を持つインスタンス。
const PAIRING_INSTANCE: DaemonChannelInstanceSnapshot = {
  ...INSTANCE,
  config: {
    ...INSTANCE.config,
    privatePolicy: 'pairing',
    allowedUsers: ['configured-user'],
  },
};

// 【補足】ダイアログのワークスペース選択肢。primary（主ワークスペース）が既定で選ばれる。
const WORKSPACES: DaemonWorkspaceCapability[] = [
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
];

// 【補足】テスト対象と i18n はトップレベル await の動的 import で読み込む。上の
// IS_REACT_ACT_ENVIRONMENT 設定などが済んだ後でモジュールを評価させるため【推測】。
// （ESM ではトップレベル await が使える。Java の static 初期化順序の制御に近い意図。）
const { ChannelEditorDialog } = await import('./ChannelEditorDialog');
const { I18nProvider, getTranslator } = await import('../../i18n');

let container: HTMLDivElement;
let root: Root;

// 【補足】ダイアログを描画する共通ヘルパー。既定は「DingTalk の新規作成・英語 UI・2 ワークスペース」で、
// コールバック類はすべて vi.fn() のモック。props で一部を上書きできる。
// 同じ root に再度 render すると再マウントではなく props 更新になるので、
// テスト内で 2 回呼ぶと「ワークスペース切替」「インスタンス読み込み」などの props 変化を再現できる。
async function renderDialog({
  language = 'en',
  ...props
}: Partial<React.ComponentProps<typeof ChannelEditorDialog>> & {
  language?: 'en' | 'zh-CN';
} = {}) {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <ChannelEditorDialog
          open
          descriptor={DINGTALK}
          expectedRevision="revision-1"
          existingNames={[]}
          workspaces={WORKSPACES}
          workspaceCwd="/workspace/main"
          onWorkspaceChange={vi.fn()}
          onOpenChange={vi.fn()}
          onSave={vi.fn().mockResolvedValue(undefined)}
          onReload={vi.fn().mockResolvedValue(undefined)}
          listPairingRequests={vi.fn().mockResolvedValue({ requests: [] })}
          approvePairingRequest={vi.fn()}
          listPairingApprovals={vi.fn().mockResolvedValue({ senderIds: [] })}
          revokePairingApproval={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】ラベル文字列を含む <label> を探し、その htmlFor が指す要素を返すヘルパー群。
// アクセシブルな「ラベル → 入力」関連付けが正しいこと自体も間接的に検証している。
function inputByLabel(label: string): HTMLInputElement | null {
  const labels = Array.from(document.querySelectorAll('label'));
  const match = labels.find((item) => item.textContent?.includes(label));
  const id = match?.htmlFor;
  return id ? document.querySelector<HTMLInputElement>(`#${id}`) : null;
}

function fieldByLabel(label: string): HTMLElement | null {
  const labels = Array.from(document.querySelectorAll('label'));
  const match = labels.find((item) => item.textContent?.includes(label));
  return match?.htmlFor
    ? document.querySelector<HTMLElement>(`#${match.htmlFor}`)
    : null;
}

// 【補足】Radix の Select を操作するヘルパー: トリガーをクリックしてポップアップを開き、
// role="option" の中から表示名が一致するものをクリックする。
async function selectOption(label: string, optionLabel: string) {
  const trigger = fieldByLabel(label);
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const option = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((item) => item.textContent?.trim() === optionLabel);
  expect(option).toBeDefined();
  await act(async () => {
    option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// 【補足】ラジオボタンの選択肢を、そのラベル要素のクリックで選ぶヘルパー。
async function chooseRadioOption(optionLabel: string) {
  const option = Array.from(document.querySelectorAll('label')).find(
    (label) => label.textContent?.trim() === optionLabel,
  );
  expect(option).not.toBeNull();
  await act(async () => {
    option!.click();
  });
}

// Advanced fields unmount while the panel is collapsed; tests that exercise
// them expand it first. A panel that auto-opened on configured values is left
// alone so the helper never toggles it shut.
//
// 日本語
// 詳細設定のフィールドはパネルが折りたたまれている間はアンマウントされるため、それを操作するテストは先に展開する。
// 設定済みの値によって自動で開いているパネルはそのままにし、ヘルパーが誤って閉じてしまわないようにする。
async function expandAdvancedSettings(label = 'Advanced settings') {
  const trigger = Array.from(document.querySelectorAll('button')).find(
    (button) => button.textContent?.includes(label),
  );
  expect(trigger).toBeDefined();
  if (trigger!.getAttribute('data-state') === 'open') return;
  await act(async () => {
    trigger!.click();
  });
}

// 【補足】React 管理下の input/textarea に値を入れるヘルパー。`input.value = x` と直接代入すると
// React の値追跡が変化を検知しないため、プロトタイプの本来の setter を呼んでから input イベントを発火させる
// （React の onChange を確実に動かす定番の手法）。
function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

// 【補足】要素が属する <section> の見出し（h3）文字列を返す。フィールドがどのセクションに配置されたかの検証用。
function sectionHeadingOf(element: HTMLElement | null): string | null {
  const heading = element
    ?.closest('section')
    ?.querySelector('h3')
    ?.textContent?.trim();
  return heading ?? null;
}

// Record fields render their label without targeting a control, so resolve the
// section from the label text instead of the control id.
// 日本語
// record 型フィールドはラベルが特定の入力部品を指さないため、コントロールの id ではなくラベル文字列からセクションを解決する。
function sectionHeadingOfLabel(labelText: string): string | null {
  const label = Array.from(document.querySelectorAll('label')).find((item) =>
    item.textContent?.includes(labelText),
  );
  const heading = label?.closest('section')?.querySelector('h3');
  return heading?.textContent?.trim() ?? null;
}

// FieldShell renders the field description as the first <p> inside the field
// wrapper that also holds the control, after the label header.
// 日本語
// FieldShell は、ラベルのヘッダーの後、コントロールと同じフィールドラッパー内の最初の <p> としてフィールドの説明を描画する。
function descriptionOf(element: HTMLElement | null): string {
  return element?.parentElement?.querySelector('p')?.textContent?.trim() ?? '';
}

// 【補足】各テストごとに新しいコンテナと React ルートを用意し、終了時にアンマウントして body を空にする。
// Radix のポータル（ダイアログ・Select のポップアップ）は body 直下に描画されるため、body ごと消している。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('ChannelEditorDialog', () => {
  // 【補足】送信専用（outboundOnly）の汎用 Webhook を英語/中国語の両方で検証する（it.each でパラメータ化）。
  // - URL / トークンは secret 扱いで password 入力になり、ディスクリプタのラベルは表示されない（i18n が効く）。
  // - allowPrivateNetwork（ローカル/私設ネットワーク宛てを許可）は詳細設定パネル内にあり、展開して初めて出る。
  // - 送信専用なのでアクセス制御・会話管理・ペアリングのセクションは出ない。
  // - 新規保存では secrets が replace（`$ENV` 参照の文字列のまま送る）、既存編集では入力欄が出ず preserve になる。
  it.each([
    {
      language: 'en' as const,
      title: 'Configure Generic Webhook',
      name: 'Instance name',
      url: 'Webhook URL',
      token: 'Bearer token',
      advanced: 'Advanced settings',
      networkDescription: 'Network access for this endpoint.',
      private: 'Allow local and private endpoints',
      hint: 'Localhost refers to the Qwen Code daemon host or container.',
      save: 'Save',
      hidden: ['Access control', 'Conversation management', 'Pairing'],
    },
    {
      language: 'zh-CN' as const,
      title: '配置通用 Webhook',
      name: '实例名称',
      url: 'Webhook 地址',
      token: 'Bearer 令牌',
      advanced: '高级设置',
      networkDescription: '此端点的网络访问设置。',
      private: '允许本地和私网端点',
      hint: 'localhost 指 Qwen Code daemon 所在的主机或容器。',
      save: '保存',
      hidden: ['访问控制', '会话管理', '配对'],
    },
  ])(
    'edits a generic endpoint with advanced network intent in $language',
    async (copy) => {
      const descriptor: DaemonChannelTypeDescriptor = {
        type: 'generic-webhook',
        displayName: 'Generic Webhook',
        manageable: true,
        outboundOnly: true,
        fields: [
          {
            key: 'webhookUrl',
            label: 'Endpoint (descriptor)',
            kind: 'secret',
            required: true,
            envResolvable: true,
          },
          {
            key: 'bearerToken',
            label: 'Token (descriptor)',
            kind: 'secret',
            envResolvable: true,
          },
          {
            key: 'allowPrivateNetwork',
            label: 'Network (descriptor)',
            kind: 'boolean',
          },
        ],
      };
      const onSave = vi.fn().mockResolvedValue(undefined);
      await renderDialog({ descriptor, language: copy.language, onSave });
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        copy.title,
      );
      expect(inputByLabel(copy.url)?.type).toBe('password');
      expect(inputByLabel(copy.token)?.type).toBe('password');
      expect(fieldByLabel(copy.private)).toBeNull();
      await expandAdvancedSettings(copy.advanced);
      const network = fieldByLabel(copy.private)!;
      expect(network.getAttribute('aria-checked')).toBe('false');
      expect(
        network.closest('[data-slot="collapsible"]')?.textContent,
      ).toContain(copy.networkDescription);
      expect(document.body.textContent).toContain(copy.hint);
      expect(document.body.textContent).not.toContain('(descriptor)');
      for (const hidden of copy.hidden) {
        expect(
          document.querySelector('[role="dialog"]')?.textContent,
        ).not.toContain(hidden);
      }
      await act(async () => {
        setInputValue(inputByLabel(copy.name)!, 'receiver');
        setInputValue(inputByLabel(copy.url)!, '$GENERIC_WEBHOOK_URL');
        setInputValue(inputByLabel(copy.token)!, '$GENERIC_WEBHOOK_TOKEN');
        network.click();
      });
      const save = Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === copy.save,
      )!;
      await act(async () => save.click());
      expect(onSave).toHaveBeenCalledWith('receiver', {
        expectedRevision: 'revision-1',
        config: { type: 'generic-webhook', allowPrivateNetwork: true },
        secrets: {
          webhookUrl: { operation: 'replace', value: '$GENERIC_WEBHOOK_URL' },
          bearerToken: {
            operation: 'replace',
            value: '$GENERIC_WEBHOOK_TOKEN',
          },
        },
      });

      onSave.mockClear();
      await renderDialog({
        descriptor,
        language: copy.language,
        onSave,
        instance: {
          name: 'receiver',
          config: { type: 'generic-webhook', allowPrivateNetwork: true },
          secrets: {
            webhookUrl: { present: true, source: 'environment' },
            bearerToken: { present: true, source: 'environment' },
          },
          startsWithServe: false,
          runtime: { state: 'stopped' },
        },
      });
      expect(inputByLabel(copy.url)).toBeNull();
      expect(inputByLabel(copy.token)).toBeNull();
      expect(fieldByLabel(copy.private)?.getAttribute('aria-checked')).toBe(
        'true',
      );
      await act(async () => fieldByLabel(copy.private)!.click());
      await act(async () => save.click());
      expect(onSave).toHaveBeenCalledWith('receiver', {
        expectedRevision: 'revision-1',
        config: { type: 'generic-webhook', allowPrivateNetwork: false },
        secrets: {
          webhookUrl: { operation: 'preserve' },
          bearerToken: { operation: 'preserve' },
        },
      });
    },
  );

  // 【補足】送信専用の Feishu Webhook エディタ（URL と署名シークレット）を英語/中国語で検証する。
  // 説明文が i18n 済みであること、受信系セクションが隠れること、両シークレットが replace で保存されることを確認する。
  it.each([
    {
      language: 'en' as const,
      nameLabel: 'Instance name',
      urlLabel: 'Webhook URL',
      secretLabel: 'Signing secret',
      description: 'The secret webhook address of your custom bot.',
      saveLabel: 'Save',
      hidden: ['Access control', 'Conversation management', 'Pairing'],
    },
    {
      language: 'zh-CN' as const,
      nameLabel: '实例名称',
      urlLabel: 'Webhook 地址',
      secretLabel: '加签密钥',
      description: '自定义机器人的私密 Webhook 地址。',
      saveLabel: '保存',
      hidden: ['访问控制', '会话管理', '配对'],
    },
  ])('saves a localized send-only Feishu editor in $language', async (copy) => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'feishu-webhook',
      displayName: 'Feishu Webhook',
      manageable: true,
      outboundOnly: true,
      fields: [
        {
          key: 'webhookUrl',
          label: 'Endpoint (descriptor)',
          kind: 'secret',
          required: true,
          envResolvable: true,
        },
        {
          key: 'signingSecret',
          label: 'Signature (descriptor)',
          kind: 'secret',
          envResolvable: true,
        },
      ],
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor, language: copy.language, onSave });
    expect(document.body.textContent).toContain(copy.description);
    expect(document.body.textContent).not.toContain('(descriptor)');
    for (const hidden of copy.hidden) {
      expect(
        document.querySelector('[role="dialog"]')?.textContent,
      ).not.toContain(hidden);
    }
    expect(inputByLabel(copy.urlLabel)?.type).toBe('password');
    expect(inputByLabel(copy.secretLabel)?.type).toBe('password');
    await act(async () => {
      setInputValue(inputByLabel(copy.nameLabel)!, 'feishu-notices');
      setInputValue(inputByLabel(copy.urlLabel)!, '$FEISHU_WEBHOOK_URL');
      setInputValue(inputByLabel(copy.secretLabel)!, '$FEISHU_SIGNING_SECRET');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === copy.saveLabel,
    )!;
    await act(async () => save.click());
    expect(onSave).toHaveBeenCalledWith('feishu-notices', {
      expectedRevision: 'revision-1',
      config: { type: 'feishu-webhook' },
      secrets: {
        webhookUrl: { operation: 'replace', value: '$FEISHU_WEBHOOK_URL' },
        signingSecret: {
          operation: 'replace',
          value: '$FEISHU_SIGNING_SECRET',
        },
      },
    });
  });

  // 【補足】WeCom Webhook は URL だけを持つ。署名シークレットや Bot ID/Secret の入力が出ないこと、
  // 受信系セクションが隠れること、URL が replace で保存されることを英語/中国語で検証する。
  it.each([
    {
      language: 'en' as const,
      name: 'Instance name',
      url: 'Webhook URL',
      save: 'Save',
      secret: 'Signing secret',
      hidden: ['Access control', 'Conversation management', 'Pairing'],
    },
    {
      language: 'zh-CN' as const,
      name: '实例名称',
      url: 'Webhook 地址',
      save: '保存',
      secret: '加签密钥',
      hidden: ['访问控制', '会话管理', '配对'],
    },
  ])('saves a URL-only WeCom webhook editor in $language', async (copy) => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'wecom-webhook',
      displayName: 'WeCom Webhook',
      manageable: true,
      outboundOnly: true,
      fields: [
        {
          key: 'webhookUrl',
          label: 'Endpoint (descriptor)',
          kind: 'secret',
          required: true,
          envResolvable: true,
        },
      ],
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor, language: copy.language, onSave });
    expect(inputByLabel(copy.url)?.type).toBe('password');
    expect(inputByLabel(copy.secret)).toBeNull();
    expect(inputByLabel('Bot ID')).toBeNull();
    expect(inputByLabel('Bot Secret')).toBeNull();
    expect(document.body.textContent).not.toContain('(descriptor)');
    for (const hidden of copy.hidden) {
      expect(
        document.querySelector('[role="dialog"]')?.textContent,
      ).not.toContain(hidden);
    }
    await act(async () => {
      setInputValue(inputByLabel(copy.name)!, 'wecom-notices');
      setInputValue(inputByLabel(copy.url)!, '$WECOM_WEBHOOK_URL');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === copy.save,
    )!;
    await act(async () => save.click());
    expect(onSave).toHaveBeenCalledWith('wecom-notices', {
      expectedRevision: 'revision-1',
      config: { type: 'wecom-webhook' },
      secrets: {
        webhookUrl: { operation: 'replace', value: '$WECOM_WEBHOOK_URL' },
      },
    });
  });

  // 【補足】outputMode（出力モード: per_task / per_response / per_turn）が未設定の既存チャネルでは既定値「Per turn (default)」を表示し、
  // 会話管理セクションに置かれ、変更した値が保存されることを検証する。後半は zh-CN の表示・選択肢も確認する。
  it('shows the default output mode for an existing unconfigured channel and saves a changed mode', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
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
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor, instance: INSTANCE, onSave });

    expect(fieldByLabel('Output Mode')?.textContent).toBe('Per turn (default)');
    expect(sectionHeadingOf(fieldByLabel('Output Mode'))).toBe(
      'Conversation management',
    );
    await selectOption('Output Mode', 'Per task');
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save?.click());

    expect(onSave).toHaveBeenCalledWith(
      'release-bot',
      expect.objectContaining({
        config: expect.objectContaining({ outputMode: 'per_task' }),
      }),
    );
    await renderDialog({
      descriptor,
      instance: { ...INSTANCE },
      language: 'zh-CN',
    });
    expect(fieldByLabel('输出模式')?.textContent).toBe('按轮（默认）');
    expect(sectionHeadingOf(fieldByLabel('输出模式'))).toBe('会话管理');
    expect(document.body.textContent).toContain('默认按轮输出：主回复独立结束');
    await selectOption('输出模式', '按任务');
    expect(fieldByLabel('输出模式')?.textContent).toBe('按任务');
    await selectOption('输出模式', '按回复');
    expect(fieldByLabel('输出模式')?.textContent).toBe('按回复');
    await selectOption('输出模式', '按轮（默认）');
    expect(fieldByLabel('输出模式')?.textContent).toBe('按轮（默认）');
  });

  // 【補足】DM の 4 種ポリシー（disabled/pairing/allowlist/open）を編集できること、
  // そして旧キー（senderPolicy / dmPolicy）は UI に出さないが保存時にそのまま残す（勝手に消さない）ことを検証する。
  it('edits private access with four policies while preserving deprecated keys', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK_WITH_ACCESS,
      fields: DINGTALK_WITH_ACCESS.fields.filter((field) =>
        ['privatePolicy', 'groupPolicy', 'allowedUsers'].includes(field.key),
      ),
      type: 'dws',
      displayName: 'DingTalk Workspace',
    };
    const instance: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      name: 'dws-bot',
      config: {
        type: 'dws',
        senderPolicy: 'open',
        dmPolicy: 'disabled',
        groupPolicy: 'open',
      },
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor, instance, onSave });
    expect(fieldByLabel('Direct message policy')?.textContent).toContain(
      'Disabled',
    );
    expect(fieldByLabel('Direct message access')).toBeNull();
    await selectOption('Direct message policy', 'Pairing');
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save!.click());
    expect(onSave).toHaveBeenCalledWith(
      'dws-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          senderPolicy: 'open',
          dmPolicy: 'disabled',
          privatePolicy: 'pairing',
          groupPolicy: 'open',
        }),
      }),
    );
  });

  // 【補足】ワークスペース選択の既定は primary（"Main repo" + "Primary" 表示）で、
  // 別の登録済みワークスペースを選ぶと onWorkspaceChange にその cwd が渡ることを検証する。
  it('defaults to the primary workspace and allows a registered workspace', async () => {
    const onWorkspaceChange = vi.fn();
    await renderDialog({ onWorkspaceChange });

    expect(fieldByLabel('Workspace')?.textContent).toContain('Main repo');
    expect(fieldByLabel('Workspace')?.textContent).toContain('Primary');

    await selectOption('Workspace', 'Secondary repo');

    expect(onWorkspaceChange).toHaveBeenCalledWith('/workspace/secondary');
  });

  // 【補足】旧来の「スレッド単位（legacy）」セッションスコープは、新規作成や通常の既存チャネルでは選択肢に出さず、
  // 保存値が 'thread' の既存チャネル（またはディスクリプタ既定が 'thread' で未保存）にだけ出して選択状態にする。
  // 互換性のために残すが新規利用は促さない、という設計の検証。
  it('offers the legacy thread scope only for an existing legacy Channel', async () => {
    await renderDialog();

    expect(document.body.textContent).not.toContain('By thread (legacy)');

    await renderDialog({ instance: INSTANCE });

    expect(document.body.textContent).not.toContain('By thread (legacy)');

    await renderDialog({
      instance: {
        ...INSTANCE,
        config: { ...INSTANCE.config, sessionScope: 'thread' },
      },
    });

    expect(document.body.textContent).toContain('By thread (legacy)');
    expect(
      document
        .querySelector('[role="radio"][value="thread"]')
        ?.getAttribute('data-state'),
    ).toBe('checked');

    const defaultThreadDescriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: DINGTALK.fields.map((field) =>
        field.key === 'sessionScope' ? { ...field, default: 'thread' } : field,
      ),
    };
    const defaultThreadInstance: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      config: { ...INSTANCE.config },
    };
    delete defaultThreadInstance.config.sessionScope;
    await renderDialog({
      descriptor: defaultThreadDescriptor,
      instance: defaultThreadInstance,
    });

    expect(document.body.textContent).toContain('By thread (legacy)');
    expect(
      document
        .querySelector('[role="radio"][value="thread"]')
        ?.getAttribute('data-state'),
    ).toBe('checked');
  });

  // 【補足】multiSession（名前付きタスク）が i18n 済みで表示され、ONにするとセッションスコープが
  // 自動で 'user'（ユーザー単位）へ切り替わることを検証する（名前付きタスクは所有者単位のカタログのため）。
  it('localizes named tasks and switches their session scope to user', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: [
        ...DINGTALK.fields,
        {
          key: 'multiSession',
          label: 'Named Sessions (descriptor)',
          description: 'Descriptor description',
          kind: 'boolean',
        },
      ],
    };
    await renderDialog({ descriptor });
    await expandAdvancedSettings();

    expect(document.body.textContent).toContain('Named tasks');
    expect(document.body.textContent).toContain(
      'Keep a separate owner-scoped catalog of named tasks',
    );
    await chooseRadioOption('By chat or thread');
    const toggle = fieldByLabel('Named tasks');
    expect(toggle).not.toBeNull();
    await act(async () => toggle!.click());

    expect(
      document
        .querySelector('[role="radio"][value="user"]')
        ?.getAttribute('data-state'),
    ).toBe('checked');
  });

  // 【補足】名前重複の検証エラー（aria-invalid=true）が出た後にワークスペースを切り替えると、
  // エラー表示がクリアされることを検証する（別ワークスペースでは既存名一覧が変わるため古いエラーは無意味）。
  it('clears validation errors when switching workspaces', async () => {
    await renderDialog({ existingNames: ['duplicate'] });

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'duplicate');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save?.click());
    expect(document.body.textContent).toContain(
      'A Channel with this name already exists.',
    );
    expect(inputByLabel('Instance name')?.getAttribute('aria-invalid')).toBe(
      'true',
    );

    await renderDialog({
      existingNames: [],
      workspaceCwd: '/workspace/secondary',
    });

    expect(document.body.textContent).not.toContain(
      'A Channel with this name already exists.',
    );
    expect(inputByLabel('Instance name')?.getAttribute('aria-invalid')).toBe(
      'false',
    );
  });

  // 【補足】保存失敗（リビジョン競合）のエラーと「Reload latest」ボタンも、ワークスペース切替でクリアされることを検証する。
  it('clears submit errors when switching workspaces', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('Revision conflict.'));
    await renderDialog({ onSave });

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'ding-client-id');
      setInputValue(inputByLabel('Client Secret')!, 'ding-client-secret');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save?.click());
    expect(document.body.textContent).toContain('Revision conflict.');
    expect(document.body.textContent).toContain('Reload latest');

    await renderDialog({ workspaceCwd: '/workspace/secondary' });

    expect(document.body.textContent).not.toContain('Revision conflict.');
    expect(document.body.textContent).not.toContain('Reload latest');
  });

  // 【補足】object 型のメタデータ（interactiveCards）はテキスト入力として描画されないことを検証する。
  it('does not render object metadata as a text field', async () => {
    await renderDialog();

    expect(inputByLabel('Interactive Cards')).toBeNull();
  });

  // 【補足】保存済みシークレットは「Stored in environment」と表示され、入力欄は出ない（preserve）。
  // 「Replace」を明示的に押したときだけ入力欄が現れる。必須シークレットには「Clear」が出ず、
  // 既存インスタンスではワークスペース選択が無効化されることも確認する。
  it('preserves a stored secret until Replace is explicitly selected', async () => {
    await renderDialog({ instance: INSTANCE });

    expect(document.body.textContent).toContain('Edit DingTalk');
    expect(document.body.textContent).toContain('Stored in environment');
    expect(document.body.textContent).not.toContain('Clear');
    expect(inputByLabel('Client Secret')).toBeNull();
    expect(fieldByLabel('Workspace')).toHaveProperty('disabled', true);

    const replace = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Replace',
    );
    await act(async () => {
      replace?.click();
    });

    expect(inputByLabel('Client Secret')).not.toBeNull();
  });

  // 【補足】任意（required: false）の保存済みシークレットには「Clear」（削除）操作が出ることを検証する。
  it('offers Clear for an optional stored secret', async () => {
    await renderDialog({ descriptor: OPTIONAL_SECRET, instance: INSTANCE });

    const clear = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Clear',
    );
    expect(clear).toBeDefined();
  });

  // 【補足】実効のセッションスコープ（既定 'user'＝"By user"）が「会話管理」セクションに表示されることを検証する。
  it('shows the effective session scope in its own section', async () => {
    await renderDialog({ instance: INSTANCE });

    expect(document.body.textContent).toContain('Conversation management');
    expect(document.body.textContent).toContain('Conversation isolation');
    expect(document.body.textContent).toContain('By user');
  });

  // 【補足】multiline: true の string フィールドは textarea、それ以外は input で描画されることを検証する。
  it('renders a multiline string field as a textarea and leaves a plain one as an input', async () => {
    await renderDialog({ descriptor: MULTILINE_INSTRUCTIONS });
    await expandAdvancedSettings();

    const instructions = fieldByLabel('Instructions');
    const endpoint = fieldByLabel('API endpoint (descriptor)');

    expect(instructions?.tagName).toBe('TEXTAREA');
    expect(endpoint?.tagName).toBe('INPUT');
  });

  // 【補足】共通の instructions 入力は詳細設定パネルに置かれ、普通の資格情報文字列は Credentials セクションに残ることを検証する。
  it('files the shared instructions control under advanced settings', async () => {
    await renderDialog({ descriptor: MULTILINE_INSTRUCTIONS });
    await expandAdvancedSettings();

    // `instructions` is rarely changed tuning: it lives in the advanced
    // disclosure panel rather than the catch-all credentials panel, while a
    // plain credential string stays in Credentials.
    //
    // 日本語
    // `instructions` はめったに変えない調整項目なので、何でも入る資格情報パネルではなく詳細設定の開閉パネルに置く。
    // 一方、普通の資格情報の文字列は Credentials に残る。
    const panel = fieldByLabel('Instructions')?.closest(
      '[data-slot="collapsible"]',
    );
    expect(panel?.textContent).toContain('Advanced settings');
    expect(sectionHeadingOf(fieldByLabel('API endpoint (descriptor)'))).toBe(
      'Credentials',
    );
  });

  // 【補足】instructions の説明文がディスクリプタのリテラルではなく i18n の訳文で表示され、
  // 「既定のガイダンスを置き換える（追記ではない）」旨を伝えていることを検証する。
  it('renders the localized instructions copy above the textarea instead of the descriptor literal', async () => {
    await renderDialog({ descriptor: MULTILINE_INSTRUCTIONS });
    await expandAdvancedSettings();

    // `instructions` is the only multiline field in the fixture, so the single
    // textarea anchors the field. fieldDescription resolves
    // `${labelKey}.description` and returns the i18n value whenever the key
    // translates, so this — not the registry literal the catalog serves — is
    // what an operator reads. It is also the only place the replace-not-append
    // behaviour is documented: an additive promise would have a DingTalk
    // operator save over the default identity block that DingtalkAdapter.ts
    // installs only when config.instructions is falsy.
    //
    // 日本語
    // フィクスチャで multiline フィールドは `instructions` だけなので、唯一の textarea がこのフィールドの目印になる。
    // fieldDescription は `${labelKey}.description` を解決し、キーが訳せる限り i18n の値を返すので、
    // カタログが配信するレジストリのリテラルではなくこちらがオペレーターの目にする文言になる。
    // また「追記ではなく置換」という挙動が文書化されているのはここだけである: もし「追加される」と約束すると、
    // DingTalk のオペレーターは、config.instructions が falsy のときにだけ DingtalkAdapter.ts が組み込む
    // 既定のアイデンティティブロックを、上書き保存で消してしまうことになる。
    const description = descriptionOf(document.querySelector('textarea'));
    expect(description).toContain('replace their own default guidance');
    expect(description).not.toContain('DESCRIPTOR FALLBACK COPY');
  });

  // 【補足】PR バウンドセッション関連 3 フィールドのラベルと説明が英語の i18n 訳で表示され、
  // ディスクリプタの文字列が漏れないこと、prWatchEvents の説明が「非推奨・serve.sessionPrWatch を使う」旨を含むことを検証する。
  it('renders the bound-session fields with translated EN labels', async () => {
    await renderDialog({ descriptor: GITHUB_BOUND });
    const labels = Array.from(document.querySelectorAll('label')).map(
      (l) => l.textContent ?? '',
    );
    expect(labels.some((t) => t.includes('Deliver To PR-Bound Sessions'))).toBe(
      true,
    );
    expect(
      labels.some((t) =>
        t.includes('Require Active Watch For Review/Verify Sessions'),
      ),
    ).toBe(true);
    expect(labels.some((t) => t.includes('PR Watch Events'))).toBe(true);
    // No descriptor fallback may leak through for these keys.
    // これらのキーでは、ディスクリプタのフォールバックが一切漏れてはならない。
    expect(labels.some((t) => t.includes('(descriptor)'))).toBe(false);
    // fieldDescription falls back to field.description whenever the
    // `<labelKey>.description` key is missing, so label-only assertions would
    // stay green with the raw descriptor copy rendered under each field.
    //
    // 日本語
    // fieldDescription は `<labelKey>.description` キーが無いと field.description にフォールバックするので、
    // ラベルだけの検証では、各フィールドの下に生のディスクリプタ文言が表示されていても通ってしまう。
    expect(document.body.textContent ?? '').not.toContain(
      'Descriptor description',
    );
    expect(
      descriptionOf(fieldByLabel('Deliver To PR-Bound Sessions')),
    ).toContain('instead of a channel-owned session');
    expect(descriptionOf(fieldByLabel('PR Watch Events'))).toContain(
      'Deprecated',
    );
    expect(descriptionOf(fieldByLabel('PR Watch Events'))).toContain(
      'configure serve.sessionPrWatch',
    );
  });

  // 【補足】上と同じ内容を zh-CN で検証する。説明文の中国語の部分文字列まで固定し、訳の欠落を検知する。
  it('renders the bound-session fields with translated zh-CN labels', async () => {
    await renderDialog({ descriptor: GITHUB_BOUND, language: 'zh-CN' });
    const labels = Array.from(document.querySelectorAll('label')).map(
      (l) => l.textContent ?? '',
    );
    expect(labels.some((t) => t.includes('投递到 PR 绑定会话'))).toBe(true);
    expect(labels.some((t) => t.includes('评审/验证会话须有活跃监视'))).toBe(
      true,
    );
    expect(labels.some((t) => t.includes('PR 状态监视事件'))).toBe(true);
    expect(labels.some((t) => t.includes('(descriptor)'))).toBe(false);
    // With the `.description` keys dropped from BOTH locale maps the
    // translator falls through to field.description, so pin the rendered
    // description copy too — the ZH substrings occur in no other locale.
    //
    // 日本語
    // `.description` キーを両方のロケール辞書から削除すると翻訳関数は field.description にフォールバックするため、
    // 描画される説明文も固定する — この中国語の部分文字列は他のロケールには現れない。
    expect(document.body.textContent ?? '').not.toContain(
      'Descriptor description',
    );
    expect(descriptionOf(fieldByLabel('投递到 PR 绑定会话'))).toContain(
      '以 prompt 形式投递进该会话，而不是频道自有会话',
    );
    // The field no longer watches; the copy must say so and point at the
    // daemon setting, or the editor advertises a control that does nothing.
    //
    // 日本語
    // このフィールドはもう監視を行わない。文言がそれを明言し、デーモン側の設定を案内しなければ、
    // エディタは何もしない操作部品を宣伝することになる。
    expect(descriptionOf(fieldByLabel('PR 状态监视事件'))).toContain('已弃用');
  });

  // 【補足】配信設定（deliverToBoundSessions）と監視イベント（prWatchEvents）が同じ <section>
  // 「PR-bound sessions」にまとめて置かれることを検証する。
  it('frames both bound-session fields in one panel', async () => {
    await renderDialog({ descriptor: GITHUB_BOUND });

    const delivery = fieldByLabel('Deliver To PR-Bound Sessions');
    const watch = fieldByLabel('PR Watch Events');
    expect(delivery).not.toBeNull();
    expect(watch).not.toBeNull();
    expect(delivery!.closest('section')).toBe(watch!.closest('section'));
    expect(sectionHeadingOf(delivery)).toBe('PR-bound sessions');
  });

  // 【補足】配信（deliverToBoundSessions）が OFF の間は監視イベントのチェックボックスを無効化し、
  // 行に data-disabled="true" を付けてインラインのヒントを出す。スイッチを ON にすると有効化されヒントが消える。
  it('disables the watch boxes with an inline hint until delivery is on', async () => {
    await renderDialog({ descriptor: GITHUB_BOUND });

    const boxes = () =>
      Array.from(
        document.querySelectorAll<HTMLInputElement>(
          '[role="group"][aria-label="PR Watch Events"] input[type="checkbox"]',
        ),
      );
    expect(boxes().length).toBeGreaterThan(0);
    expect(boxes().every((box) => box.disabled)).toBe(true);
    // The dimmed-row styling hook must track the gate, not just the input.
    // 行を薄く表示するスタイル用フックも、input だけでなくゲート状態に連動していなければならない。
    expect(
      boxes().every(
        (box) => box.closest('label')?.getAttribute('data-disabled') === 'true',
      ),
    ).toBe(true);
    expect(document.body.textContent).toContain(
      'Enable "Deliver To PR-Bound Sessions" above to select watch events.',
    );

    const toggle = document.querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    );
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });

    expect(boxes().every((box) => box.disabled)).toBe(false);
    expect(document.body.textContent).not.toContain(
      'above to select watch events.',
    );
  });

  // 【補足】上記の無効時ヒント（監視イベント / 稼働中ウォッチ要求の 2 種）が zh-CN で表示されることを検証する。
  it('shows the disabled hint in zh-CN', async () => {
    await renderDialog({ descriptor: GITHUB_BOUND, language: 'zh-CN' });

    expect(document.body.textContent).toContain(
      '开启上方「投递到 PR 绑定会话」后即可选择监视事件。',
    );
    expect(document.body.textContent).toContain(
      '开启上方「投递到 PR 绑定会话」后即可要求活跃监视。',
    );
  });

  // 【補足】requireBoundWatch のスイッチも配信 OFF の間は無効化され、ヒントが aria-describedby で
  // スイッチに関連付けられる（スクリーンリーダーが理由を読み上げられる）。配信を ON にすると有効化される。
  it('disables the watch gate switch with an inline hint until delivery is on', async () => {
    await renderDialog({ descriptor: GITHUB_BOUND });

    const gate = fieldByLabel(
      'Require Active Watch For Review/Verify Sessions',
    ) as HTMLButtonElement;
    expect(gate).not.toBeNull();
    expect(gate.getAttribute('role')).toBe('switch');
    expect(gate.disabled).toBe(true);
    expect(document.body.textContent).toContain(
      'Enable "Deliver To PR-Bound Sessions" above to require an active watch.',
    );
    const describedBy = gate.getAttribute('aria-describedby');
    expect(describedBy).not.toBeNull();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      'above to require an active watch',
    );

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('button[role="switch"]')!
        .click();
    });

    expect(gate.disabled).toBe(false);
    expect(document.body.textContent).not.toContain(
      'above to require an active watch.',
    );
  });

  // 【補足】配信 OFF のまま requireBoundWatch=true が保存されている場合:
  // - スイッチは true 表示で、解除できるよう無効化はしない。
  // - 保存すると onSave は呼ばれず、このフィールド自身のエラー（配信を有効にせよ）が出る（監視イベント側の文言ではない）。
  // - スイッチを外すとそれ自体が解決策なので、再保存しなくてもエラー表示が消える。
  it('names the delivery dependency when a stored watch gate lacks it', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        requireBoundWatch: true,
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_BOUND, instance, onSave });

    const gate = fieldByLabel(
      'Require Active Watch For Review/Verify Sessions',
    ) as HTMLButtonElement;
    expect(gate.getAttribute('aria-checked')).toBe('true');
    // A stored true stays clearable while the prerequisite is off.
    // 保存済みの true は、前提条件が OFF の間もクリア（解除）できる状態のままにする。
    expect(gate.disabled).toBe(false);

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).not.toHaveBeenCalled();
    // The gate field's own message — not the prWatchEvents one, which names a
    // control this operator never touched.
    //
    // 日本語
    // ゲートフィールド自身のメッセージを出す — prWatchEvents 側のメッセージは、
    // このオペレーターが触ってもいない操作部品を名指ししてしまうので出さない。
    expect(document.body.textContent).toContain(
      'Enable "Deliver To PR-Bound Sessions" to require an active watch.',
    );
    expect(document.body.textContent).not.toContain(
      'to save the selected watch events.',
    );

    // Unticking the gate is itself a remedy: it re-derives the shown error
    // without another Save (a valid draft must not keep a stale alert).
    //
    // 日本語
    // ゲートのチェックを外すこと自体が解決策になる: 再保存しなくても表示中のエラーを再計算する
    // （妥当になった下書きに古い警告を残してはならない）。
    await act(async () => {
      gate.click();
    });
    expect(gate.getAttribute('aria-checked')).toBe('false');
    // The validation error is gone; the disabled hint (which says "above to
    // require…") legitimately remains while delivery is still off.
    //
    // 日本語
    // 検証エラーは消えた。配信がまだ OFF なので、無効時ヒント（「above to require…」という文言）は残っていて正しい。
    expect(document.body.textContent).not.toContain(
      'Enable "Deliver To PR-Bound Sessions" to require an active watch.',
    );
  });

  // 【補足】aria-live（スクリーンリーダーに変化を読み上げさせる領域）のアクセシビリティ検証。
  it('keeps the gate hint live region mounted before the hint appears', async () => {
    // A live region that enters the DOM already filled is never announced.
    // The region must exist (empty) while delivery is on, then carry the hint
    // when delivery toggles off — the same node throughout.
    //
    // 日本語
    // 最初から中身が入った状態で DOM に入ったライブリージョンは読み上げられない。
    // 配信が ON の間はリージョンが（空で）存在し、配信が OFF に切り替わったらヒントを持つ必要がある — 終始同じノードで。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: { type: 'github', deliverToBoundSessions: true },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_BOUND, instance });

    const gate = fieldByLabel(
      'Require Active Watch For Review/Verify Sessions',
    ) as HTMLButtonElement;
    const region = Array.from(
      document.querySelectorAll<HTMLElement>('span[aria-live="polite"]'),
    ).find((node) => node.id.endsWith('-requireBoundWatch-disabled-hint'));
    expect(region).toBeDefined();
    expect(region!.textContent).toBe('');

    // Toggle delivery off (the first switch).
    // 配信を OFF にする（最初のスイッチ）。
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('button[role="switch"]')!
        .click();
    });
    expect(region!.isConnected).toBe(true);
    expect(region!.textContent).toContain('above to require an active watch');
    expect(gate.disabled).toBe(true);
  });

  // 【補足】配信を ON にしてから監視イベント（ci_failure）を選ぶと、両方が config に入って保存されることを検証する。
  it('saves the selected watch events once delivery is enabled', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: GITHUB_BOUND, onSave });

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'github-bot');
      setInputValue(inputByLabel('Personal Access Token')!, 'ghp_test');
      document
        .querySelector<HTMLButtonElement>('button[role="switch"]')!
        .click();
    });
    const box = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '[role="group"][aria-label="PR Watch Events"] input[type="checkbox"]',
      ),
    ).find((b) => b.closest('label')?.textContent?.includes('ci_failure'));
    expect(box).toBeDefined();
    await act(async () => {
      box!.click();
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      'github-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          deliverToBoundSessions: true,
          prWatchEvents: ['ci_failure'],
        }),
      }),
    );
  });

  // 【補足】非推奨の prWatchEvents は、配信 OFF でも保存済みの選択をブロックせずそのまま保存することを検証する。
  it('saves the deprecated watch selection while delivery is off', async () => {
    // The adapter no longer watches: the daemon reads the key as a per-host
    // alias only when delivery is on, and it warns rather than rejects, so the
    // editor must not block a save the authority takes.
    //
    // 日本語
    // アダプターはもう監視しない: デーモンは配信が ON のときだけこのキーをホスト単位のエイリアスとして読み、
    // 拒否ではなく警告にとどめるので、権威側が受け付ける保存をエディタが妨げてはならない。
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        prWatchEvents: ['ci_failure'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_BOUND, instance, onSave });

    const box = document.querySelector<HTMLInputElement>(
      '[role="group"][aria-label="PR Watch Events"] input[type="checkbox"]',
    );
    expect(box!.checked).toBe(true);

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0][1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['prWatchEvents']).toEqual(['ci_failure']);
    expect(request.config['deliverToBoundSessions']).toBe(false);
  });

  // 【補足】配信 OFF でも、保存済みで選択中のチェックボックスだけは外せる（未選択のものは無効のまま）。
  // 外して保存すると prWatchEvents が config から消えることを検証する。
  it('lets a stored selection be cleared while delivery is off', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        prWatchEvents: ['ci_failure'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_BOUND, instance, onSave });

    const boxes = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '[role="group"][aria-label="PR Watch Events"] input[type="checkbox"]',
      ),
    );
    const selected = boxes.find((b) =>
      b.closest('label')?.textContent?.includes('ci_failure'),
    )!;
    expect(selected.checked).toBe(true);
    expect(selected.disabled).toBe(false);
    expect(boxes.filter((b) => b !== selected).every((b) => b.disabled)).toBe(
      true,
    );
    // A clearable stored row keeps the selected styling, not the dimmed one.
    // クリア可能な保存済みの行は、薄い表示ではなく選択中のスタイルのままにする。
    expect(selected.closest('label')?.getAttribute('data-disabled')).toBe(
      'false',
    );
    expect(
      boxes
        .filter((b) => b !== selected)
        .every(
          (b) => b.closest('label')?.getAttribute('data-disabled') === 'true',
        ),
    ).toBe(true);

    await act(async () => {
      selected.click();
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0][1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['prWatchEvents']).toBeUndefined();
    expect(request.config['deliverToBoundSessions']).toBe(false);
  });

  // 【補足】最初の保存操作より前には検証エラー（role="alert"）を出さないことを検証する。
  it('does not surface validation before the first submit', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        prWatchEvents: ['ci_failure', 'merge_conflict'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_BOUND, instance });
    expect(document.querySelectorAll('[role="alert"]').length).toBe(0);

    // A legitimate gated edit must not reveal validation state the operator
    // never submitted; submit stays the only population site.
    //
    // 日本語
    // ゲートされた正当な編集で、オペレーターがまだ送信していない検証状態を見せてはならない。
    // 検証結果を表示に反映するのは送信時だけである。
    const box = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '[role="group"][aria-label="PR Watch Events"] input[type="checkbox"]',
      ),
    ).find((b) => b.closest('label')?.textContent?.includes('merge_conflict'))!;
    await act(async () => {
      box.click();
    });
    expect(document.querySelectorAll('[role="alert"]').length).toBe(0);
  });

  // 【補足】該当フィールドを持たないチャネル（DingTalk）では「PR-bound sessions」パネル自体が出ないことを検証する。
  it('renders no bound-session panel for channels without the fields', async () => {
    await renderDialog({ descriptor: DINGTALK });
    expect(document.body.textContent).not.toContain('PR-bound sessions');
  });

  // 【補足】上と同じ検証の zh-CN 版。
  it('renders no bound-session panel for channels without the fields (zh-CN)', async () => {
    await renderDialog({ descriptor: DINGTALK, language: 'zh-CN' });
    expect(document.body.textContent).not.toContain('PR 绑定会话');
  });

  // 【補足】詳細設定外のフィールド（requireBoundWatch）の検証エラーは、保存時に scrollIntoView({block:'center'}) で
  // 画面中央にスクロールされることを検証する。prototype を差し替えるので finally で必ず元に戻す。
  it('scrolls a non-advanced watch-gate error into view on save', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        requireBoundWatch: true,
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    // jsdom has no scrollIntoView; stub it so the scroll is observable.
    // jsdom には scrollIntoView が無いので、スクロールを観測できるようスタブに差し替える。
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      await renderDialog({ descriptor: GITHUB_BOUND, instance });
      await act(async () => {
        (
          Array.from(document.querySelectorAll('button')).find(
            (button) => button.textContent?.trim() === 'Save',
          ) as HTMLButtonElement
        ).click();
      });
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
      const target = scrollIntoView.mock.instances[0] as HTMLElement;
      expect(target.id.endsWith('-requireBoundWatch')).toBe(true);
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  // 【補足】監視イベントのチェックボックスグループが aria-describedby で無効時ヒント（aria-live="polite"）に
  // 関連付けられ、配信を ON にするとその関連付けが外れることを検証する。
  it('associates the disabled hint with the checkbox group', async () => {
    await renderDialog({ descriptor: GITHUB_BOUND });

    const group = document.querySelector(
      '[role="group"][aria-label="PR Watch Events"]',
    )!;
    const describedBy = group.getAttribute('aria-describedby');
    expect(describedBy).not.toBeNull();
    const hint = document.getElementById(describedBy!);
    expect(hint?.textContent).toContain('above to select watch events');
    expect(hint?.getAttribute('aria-live')).toBe('polite');

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('button[role="switch"]')!
        .click();
    });
    expect(group.getAttribute('aria-describedby')).toBeNull();
  });

  // 【補足】配信 ON で保存済みのインスタンスを開くと、監視イベントは有効化され保存済みの選択がチェックされ、
  // ヒントは出ない。さらに配信を OFF にしたとき、同じライブリージョンにヒントが入ることを検証する。
  it('mounts a stored delivery-on instance with its events enabled', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        deliverToBoundSessions: true,
        prWatchEvents: ['ci_failure'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_BOUND, instance });

    const boxes = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '[role="group"][aria-label="PR Watch Events"] input[type="checkbox"]',
      ),
    );
    expect(boxes.length).toBeGreaterThan(0);
    expect(boxes.every((box) => !box.disabled)).toBe(true);
    expect(
      boxes.find((b) =>
        b.closest('label')?.textContent?.includes('ci_failure'),
      )!.checked,
    ).toBe(true);
    expect(document.body.textContent).not.toContain(
      'above to select watch events.',
    );

    // The live region must exist (empty) before the hint appears, and the
    // same node must survive the transition — a region mounted together
    // with its text is exactly what aria-live cannot announce.
    //
    // 日本語
    // ライブリージョンはヒントが出る前から（空で）存在し、遷移の間も同じノードが生き残らなければならない —
    // 文字列と一緒にマウントされたリージョンは、aria-live がまさに読み上げられないものである。
    const region = Array.from(
      document.querySelectorAll<HTMLElement>('span[aria-live="polite"]'),
    ).find((node) => node.id.endsWith('-prWatchEvents-disabled-hint'));
    expect(region).toBeDefined();
    expect(region!.textContent).toBe('');
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('button[role="switch"]')!
        .click();
    });
    expect(region!.isConnected).toBe(true);
    expect(region!.textContent).toContain('above to select watch events');
  });

  // 【補足】instructions の説明文が zh-CN で訳されていることを、中国語にしか現れない語「替换」で検証する。
  it('localizes the instructions copy for zh-CN operators', async () => {
    await renderDialog({
      descriptor: MULTILINE_INSTRUCTIONS,
      language: 'zh-CN',
    });
    await expandAdvancedSettings('高级设置');

    // getTranslator resolves `messages[key] ?? EN[key] ?? key`, so an assertion
    // phrased only as "not the raw key", or as an English substring, still
    // passes on the EN fallback once the ZH entry is deleted. `替换` occurs only
    // in the ZH value, so this goes red on that mutation.
    //
    // 日本語
    // getTranslator は `messages[key] ?? EN[key] ?? key` で解決するため、「生のキーではない」や英語の部分文字列だけの
    // 検証では、中国語エントリを削除しても英語フォールバックで通ってしまう。`替换` は中国語の値にしか現れないので、
    // その変更（ミューテーション）で失敗する。
    const description = descriptionOf(document.querySelector('textarea'));
    expect(description).toContain('替换');
    expect(description).not.toContain('DESCRIPTOR FALLBACK COPY');
  });

  // 【補足】複数行の instructions を保存すると、前後の空白は除去されるが途中の改行は保持されることを検証する。
  it('saves a multi-line instructions value with the newline intact', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: MULTILINE_INSTRUCTIONS, onSave });
    await expandAdvancedSettings();

    const instructions = fieldByLabel('Instructions');
    expect(instructions).toBeInstanceOf(HTMLTextAreaElement);

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setTextareaValue(
        instructions as HTMLTextAreaElement,
        '  line one\nline two  ',
      );
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    // assignField trims the outer whitespace but must not flatten the
    // embedded newline, or the control cannot carry multi-line guidance.
    //
    // 日本語
    // assignField は外側の空白をトリムするが、埋め込まれた改行を潰してはならない。
    // 潰すとこの入力で複数行のガイダンスを渡せなくなる。
    expect(onSave).toHaveBeenCalledWith(
      'release-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          instructions: 'line one\nline two',
        }),
      }),
    );
  });

  // 【補足】保存済みの複数行 instructions が textarea にそのまま読み込まれ、変更せず保存すると同じ値に戻る（往復一致）ことを検証する。
  it('loads a stored multi-line instructions value into the textarea and saves it unchanged', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    // Edit mode: createChannelEditorDraft loads a stored string untrimmed
    // (channel-editor-state.ts:110) while assignField trims on save
    // (channel-editor-state.ts:249), so the fixture carries no outer
    // whitespace and the round trip must be exact. Without the draft value
    // threaded into the Textarea, an operator editing a configured channel
    // sees an empty box and their first keystroke replaces the whole block.
    //
    // 日本語
    // 編集モード: createChannelEditorDraft は保存済み文字列をトリムせずに読み込み（channel-editor-state.ts:110）、
    // assignField は保存時にトリムする（channel-editor-state.ts:249）。そのためフィクスチャには外側の空白を入れず、
    // 往復が完全一致しなければならない。下書きの値が Textarea に渡されていないと、設定済みチャネルを編集する
    // オペレーターには空の欄が見え、最初のキー入力でブロック全体が置き換わってしまう。
    await renderDialog({
      descriptor: MULTILINE_INSTRUCTIONS,
      instance: {
        ...INSTANCE,
        config: { ...INSTANCE.config, instructions: 'line one\nline two' },
      },
      onSave,
    });

    const instructions = fieldByLabel('Instructions');
    expect(instructions).toBeInstanceOf(HTMLTextAreaElement);
    expect((instructions as HTMLTextAreaElement).value).toBe(
      'line one\nline two',
    );

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      'release-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          instructions: 'line one\nline two',
        }),
      }),
    );
  });

  // 【補足】record 型（キー → 値の辞書）フィールドの検証。新規状態では行を並べず「追加ピッカー」だけを出し、
  // ピッカーで追加したキーの行（textarea）に値を入れる。空にした行は保存時に除外され、他の行は残ることを確認する。
  it('renders record entries on demand and filters empty values on save', async () => {
    // The channel validators reject empty template values. The editor keeps
    // an added-but-empty row in the draft so it holds its place, and the save
    // serializer filters empty values regardless. Pin the end-to-end outcome:
    // the cleared key is absent from the upsert config, the untouched sibling
    // survives.
    //
    // 日本語
    // チャネルのバリデーターは空のテンプレート値を拒否する。エディタは「追加したが空」の行を位置を保つため下書きに残し、
    // 保存時のシリアライザーがいずれにせよ空の値を除外する。エンドツーエンドの結果を固定する:
    // クリアしたキーは upsert の config に無く、触っていない兄弟キーは残る。
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: [
        ...DINGTALK.fields,
        {
          key: 'boundSessionActions',
          label: 'Bound Session Actions',
          kind: 'record',
          options: [
            {
              value: 'review:watch:head_change',
              label: 'review:watch:head_change',
            },
            { value: 'fix:comment', label: 'fix:comment' },
          ],
        },
      ],
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor, instance: INSTANCE, onSave });

    // A fresh draft shows the add picker, not one row per descriptor option.
    // 新しい下書きでは、ディスクリプタの選択肢ごとに 1 行ずつではなく、追加ピッカーを表示する。
    expect(document.querySelectorAll('textarea')).toHaveLength(0);
    expect(fieldByLabel('Bound Session Actions')).not.toBeNull();
    // This fixture is dingtalk-typed, where the field has no label-key
    // registration, so the generic entry copy applies (the template-worded
    // override is pinned in the github-typed cases below).
    //
    // 日本語
    // このフィクスチャは dingtalk 型で、このフィールドにはラベルキーの登録が無いため汎用のエントリ文言が適用される
    // （テンプレート向けの言い回しへの上書きは、下の github 型のケースで固定している）。
    expect(document.body.textContent).toContain('No entries configured yet.');

    // Record row ids embed the option key (colons included), which is not a
    // valid CSS selector — resolve through getElementById, not #id.
    //
    // 日本語
    // record の行 id にはオプションのキー（コロンを含む）が埋め込まれ、有効な CSS セレクターにならない —
    // そのため #id ではなく getElementById で解決する。
    const recordTextarea = (labelText: string): HTMLTextAreaElement | null => {
      const label = Array.from(document.querySelectorAll('label')).find(
        (item) => item.textContent?.includes(labelText),
      );
      const id = label?.htmlFor;
      return id
        ? (document.getElementById(id) as HTMLTextAreaElement | null)
        : null;
    };

    await selectOption('Bound Session Actions', 'review:watch:head_change');
    await selectOption('Bound Session Actions', 'fix:comment');
    const reviewRow = recordTextarea('review:watch:head_change');
    const fixRow = recordTextarea('fix:comment');
    expect(reviewRow).toBeInstanceOf(HTMLTextAreaElement);
    expect(fixRow).toBeInstanceOf(HTMLTextAreaElement);

    await act(async () => {
      setTextareaValue(reviewRow!, 'Run /review %pr%');
      setTextareaValue(fixRow!, 'Address the comments');
    });
    await act(async () => {
      setTextareaValue(reviewRow!, '');
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      'release-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          boundSessionActions: { 'fix:comment': 'Address the comments' },
        }),
      }),
    );
  });

  // 【補足】record の行を削除ボタン（aria-label="Remove <キー>"）で消すと、保存時に config からそのフィールドが消えることを検証する。
  it('removes a record entry through its delete button', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: [
        ...DINGTALK.fields,
        {
          key: 'boundSessionActions',
          label: 'Bound Session Actions',
          kind: 'record',
          options: [{ value: 'fix:comment', label: 'fix:comment' }],
        },
      ],
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor, instance: INSTANCE, onSave });

    await selectOption('Bound Session Actions', 'fix:comment');
    const remove = Array.from(document.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Remove fix:comment',
    );
    expect(remove).toBeDefined();
    await act(async () => {
      remove!.click();
    });
    expect(document.querySelectorAll('textarea')).toHaveLength(0);

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    const request = onSave.mock.calls[0]?.[1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['boundSessionActions']).toBeUndefined();
  });

  // 【補足】ディスクリプタの選択肢に無い保存済みキー（custom:key）も行として表示し、保存で失わないことを検証する。
  it('keeps stored record keys the descriptor does not enumerate', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: [
        ...DINGTALK.fields,
        {
          key: 'boundSessionActions',
          label: 'Bound Session Actions',
          kind: 'record',
          options: [{ value: 'fix:comment', label: 'fix:comment' }],
        },
      ],
    };
    const instance: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      config: {
        ...INSTANCE.config,
        boundSessionActions: { 'custom:key': 'Do the custom thing' },
      },
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor, instance, onSave });

    const label = Array.from(document.querySelectorAll('label')).find((item) =>
      item.textContent?.includes('custom:key'),
    );
    expect(label).toBeDefined();
    const textarea = document.getElementById(
      label!.htmlFor,
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe('Do the custom thing');

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });
    expect(onSave).toHaveBeenCalledWith(
      'release-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          boundSessionActions: { 'custom:key': 'Do the custom thing' },
        }),
      }),
    );
  });

  // 【補足】選択肢を持たない record フィールド（messageRoutes）は、汎用の空状態文言を使い追加ピッカーを出さないこと、
  // 保存済みのエントリは編集可能な行として表示されることを検証する。
  it('uses generic copy and no picker for an options-less record field', async () => {
    // messageRoutes is a record field with no options: the empty state must
    // not call routes "templates", and there is nothing to add from.
    //
    // 日本語
    // messageRoutes は選択肢の無い record フィールドである: 空状態でルートを「テンプレート」と呼んではならず、
    // 追加元となる選択肢も無い。
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      fields: [
        ...DINGTALK.fields,
        { key: 'messageRoutes', label: 'Message Routes', kind: 'record' },
      ],
    };
    await renderDialog({ descriptor });
    await expandAdvancedSettings();

    expect(document.body.textContent).toContain('No entries configured yet.');
    expect(document.body.textContent).not.toContain(
      'No templates configured yet.',
    );
    // No add picker: the field label targets no control.
    // 追加ピッカーが無い: フィールドのラベルはどのコントロールも指さない。
    expect(fieldByLabel('Message Routes')).toBeNull();

    // Stored routes still render as editable rows without a picker.
    // 保存済みのルートは、ピッカーが無くても編集可能な行として描画される。
    const instance: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      config: {
        ...INSTANCE.config,
        messageRoutes: { '/qa': 'Answer questions' },
      },
    };
    await renderDialog({ descriptor, instance });
    await expandAdvancedSettings();
    const label = Array.from(document.querySelectorAll('label')).find((item) =>
      item.textContent?.includes('/qa'),
    );
    expect(label).toBeDefined();
    const textarea = document.getElementById(
      label!.htmlFor,
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe('Answer questions');
    expect(fieldByLabel('Message Routes')).toBeNull();
  });

  // 【補足】GitHub 型の boundSessionActions（テンプレート）は、配信が OFF の間は追加ピッカーを無効化し、
  // 前提条件（配信を有効に）を明示する。テンプレート向けの文言が使われ、配信を ON にするとピッカーが有効になる。
  it('gates adding templates on bound delivery and names the prerequisite', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'github',
      displayName: 'GitHub',
      manageable: true,
      fields: [
        {
          key: 'useLocalGh',
          label: 'Use Local GitHub CLI Authentication',
          kind: 'boolean',
        },
        {
          key: 'deliverToBoundSessions',
          label: 'Deliver To PR-Bound Sessions',
          kind: 'boolean',
          default: 'false',
        },
        {
          key: 'boundSessionActions',
          label: 'Bound Session Actions',
          kind: 'record',
          options: [{ value: 'fix:comment', label: 'fix:comment' }],
        },
      ],
    };
    await renderDialog({ descriptor });

    const picker = fieldByLabel('Bound Session Actions') as HTMLButtonElement;
    expect(picker.disabled).toBe(true);
    expect(document.body.textContent).toContain(
      'Enable "Deliver To PR-Bound Sessions" above to add templates.',
    );
    // The github-typed field keeps the template-worded empty state and
    // add-picker placeholder through its field label-key overrides.
    //
    // 日本語
    // github 型のフィールドは、フィールドのラベルキー上書きによって、テンプレート向けの空状態と追加ピッカーの
    // プレースホルダー文言を保つ。
    expect(document.body.textContent).toContain('No templates configured yet.');
    expect(document.body.textContent).toContain('Add template…');

    // Resolve the delivery switch by its label instead of guessing ids.
    // id を推測せず、ラベルから配信スイッチを解決する。
    const deliveryLabel = Array.from(document.querySelectorAll('label')).find(
      (item) =>
        item.textContent?.includes('Deliver To PR-Bound Sessions') &&
        item.htmlFor,
    );
    const deliverySwitch = document.getElementById(deliveryLabel!.htmlFor)!;
    await act(async () => {
      deliverySwitch.click();
    });
    expect(
      (fieldByLabel('Bound Session Actions') as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  // 【補足】全画面トグルボタンの aria-pressed / aria-label が切り替わり、元に戻せることを検証する。
  it('toggles the editor dialog fullscreen and back', async () => {
    await renderDialog();
    const toggle = Array.from(document.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Fullscreen',
    );
    expect(toggle).toBeDefined();
    expect(toggle!.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      toggle!.click();
    });
    expect(toggle!.getAttribute('aria-pressed')).toBe('true');
    expect(toggle!.getAttribute('aria-label')).toBe('Exit fullscreen');
    await act(async () => {
      toggle!.click();
    });
    expect(toggle!.getAttribute('aria-pressed')).toBe('false');
  });

  // 【補足】boundSessionActions のラベル・説明・空状態・ピッカーのグループ見出し・キーごとの説明が zh-CN 辞書から出ることを検証する。
  it('resolves the boundSessionActions label and description in Chinese', async () => {
    // FIELD_LABEL_KEYS.github must register the field, or the zh-CN editor
    // falls back to the descriptor's English label and description.
    //
    // 日本語
    // FIELD_LABEL_KEYS.github にこのフィールドが登録されていなければ、zh-CN のエディタは
    // ディスクリプタの英語ラベルと説明にフォールバックしてしまう。
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK,
      type: 'github',
      displayName: 'GitHub',
      fields: [
        {
          key: 'deliverToBoundSessions',
          label: 'Deliver To PR-Bound Sessions',
          kind: 'boolean',
          default: 'false',
        },
        {
          key: 'boundSessionActions',
          label: 'Bound Session Actions',
          kind: 'record',
          options: [
            { value: 'default', label: 'default', group: 'any' },
            {
              value: 'watch:ci_failure',
              label: 'watch:ci_failure',
              group: 'any',
            },
          ],
        },
      ],
    };
    const instance: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      config: { ...INSTANCE.config, deliverToBoundSessions: true },
    };
    await renderDialog({ descriptor, instance, language: 'zh-CN' });
    expect(document.body.textContent).toContain('绑定会话动作模板');
    expect(document.body.textContent).toContain(
      '投递给 PR 绑定会话的 operator 指令模板',
    );
    // The template-worded empty state comes from the zh-CN field override.
    // テンプレート向けの空状態文言は zh-CN のフィールド上書きから来る。
    expect(document.body.textContent).toContain('尚未配置模板。');

    // The picker group header and the per-key description must both come
    // from the zh-CN dictionary, not the English descriptor fallback.
    //
    // 日本語
    // ピッカーのグループ見出しとキーごとの説明は、どちらも英語ディスクリプタのフォールバックではなく zh-CN 辞書から来なければならない。
    const trigger = fieldByLabel('绑定会话动作模板')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('任意角色');
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.includes('watch:ci_failure'));
    expect(option).toBeDefined();
    expect(option!.textContent).toContain('head 提交上的 CI 检查变红');
    await act(async () => {
      option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('head 提交上的 CI 检查变红');
  });

  // 【補足】新規インスタンスの保存リクエスト全体を検証する: 現在のリビジョン（楽観ロック用 expectedRevision）、
  // 入力値と既定値（sessionScope: 'user'、privatePolicy: 'pairing'）を含む config、シークレットの replace 操作。
  it('submits a new instance with typed fields and the current revision', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ onSave });

    const name = inputByLabel('Instance name');
    const clientId = inputByLabel('Client ID');
    const clientSecret = inputByLabel('Client Secret');
    expect(name).not.toBeNull();
    expect(clientId).not.toBeNull();
    expect(clientSecret).not.toBeNull();

    await act(async () => {
      setInputValue(name!, 'release-bot');
      setInputValue(clientId!, 'ding-client-id');
      setInputValue(clientSecret!, 'ding-client-secret');
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith('release-bot', {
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

  // 【補足】保存中（onSave の Promise が未解決）でもキャンセルでダイアログを閉じられ、
  // 保存がバックグラウンドで完了しても onOpenChange が二重に呼ばれないことを検証する。保存中はワークスペース選択が無効になる。
  it('can be dismissed while a save finishes in the background', async () => {
    let finishSave!: () => void;
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
    );
    const onOpenChange = vi.fn();
    await renderDialog({ onSave, onOpenChange });

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'ding-client-id');
      setInputValue(inputByLabel('Client Secret')!, 'ding-client-secret');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });
    expect((fieldByLabel('Workspace') as HTMLButtonElement).disabled).toBe(
      true,
    );
    const cancel = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel',
    );

    expect(cancel?.disabled).toBe(false);
    await act(async () => {
      cancel?.click();
    });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    await act(async () => finishSave());
    expect(onOpenChange).toHaveBeenCalledTimes(1);
  });

  // 【補足】許可グループ ID に __proto__ などの予約語を入れると保存を拒否し、そのフィールドに専用のエラーを出すことを検証する
  // （オブジェクトのキーに使うとプロトタイプ汚染（prototype pollution）につながるため）。
  it('explains reserved group IDs under the allowlist field', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: DINGTALK_WITH_ACCESS, onSave });

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'ding-client-id');
      setInputValue(inputByLabel('Client Secret')!, 'ding-client-secret');
    });
    await selectOption('Group policy', 'Allowlist');
    await act(async () => {
      setInputValue(inputByLabel('Allowed group IDs')!, '__proto__');
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(
      inputByLabel('Allowed group IDs')?.getAttribute('aria-invalid'),
    ).toBe('true');
    expect(document.body.textContent).toContain(
      'Enter a group ID other than __proto__, constructor, or prototype.',
    );
    expect(document.body.textContent).not.toContain(
      'Choose a different instance name.',
    );
  });

  // 【補足】DM 許可リスト（allowedUsers 配列）とグループ許可リスト（groups オブジェクト `{ id: {} }`）が
  // ランタイム設定の形に変換されて保存されること、会話管理セクションがアクセス制御より前に並ぶこと、
  // セッションスコープの説明文が選択に応じて変わることを検証する。
  it('submits sender and group allowlists in their runtime config shapes', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: DINGTALK_WITH_ACCESS, onSave });

    const name = inputByLabel('Instance name');
    const clientId = inputByLabel('Client ID');
    const clientSecret = inputByLabel('Client Secret');
    await act(async () => {
      setInputValue(name!, 'release-bot');
      setInputValue(clientId!, 'ding-client-id');
      setInputValue(clientSecret!, 'ding-client-secret');
    });

    const allowedUsers = inputByLabel('Allowed user IDs');
    expect(allowedUsers).not.toBeNull();
    await selectOption('Direct message policy', 'Pairing');
    expect(inputByLabel('Allowed user IDs')).not.toBeNull();
    await selectOption('Direct message policy', 'Allowlist');
    await act(async () => {
      setInputValue(inputByLabel('Allowed user IDs')!, 'staff-a, staff-b');
    });

    await selectOption('Group policy', 'Allowlist');
    const allowedGroups = inputByLabel('Allowed group IDs');
    expect(allowedGroups).not.toBeNull();
    await act(async () => {
      setInputValue(allowedGroups!, 'group-a, group-b');
    });

    const dialogText = document.body.textContent ?? '';
    expect(dialogText).toContain('Conversation management');
    expect(dialogText.indexOf('Conversation management')).toBeLessThan(
      dialogText.indexOf('Access control'),
    );
    expect(dialogText).toContain(
      "The same user's messages continue in one conversation; users stay isolated from each other.",
    );
    await chooseRadioOption('By chat or thread');
    expect(document.body.textContent).toContain(
      'Messages in the same group or topic share one conversation; best for collaboration.',
    );

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith('release-bot', {
      expectedRevision: 'revision-1',
      config: {
        type: 'dingtalk',
        clientId: 'ding-client-id',
        privatePolicy: 'allowlist',
        allowedUsers: ['staff-a', 'staff-b'],
        groupPolicy: 'allowlist',
        sessionScope: 'chat_thread',
        groups: { 'group-a': {}, 'group-b': {} },
      },
      secrets: {
        clientSecret: {
          operation: 'replace',
          value: 'ding-client-secret',
        },
      },
    });
  });

  // 【補足】グループ内で発言できる人（Who can talk in groups）の設定とセッションオペレーターの編集を検証する。
  // グループポリシーが disabled 以外のときだけ出現し、「Listed members only」を選ぶと groups['*'] に
  // senders: 'allowlist' と allowedUsers が保存される。
  it('edits who can talk in groups and the session operators', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...DINGTALK_WITH_ACCESS,
      fields: [
        ...DINGTALK_WITH_ACCESS.fields,
        { key: 'operators', label: 'Session Operators', kind: 'string-list' },
      ],
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor, onSave });
    // Operators is a permission grant: it renders in Access control, not in
    // the advanced panel, so no expansion is needed here.
    //
    // 日本語
    // オペレーターは権限の付与なので、詳細設定パネルではなくアクセス制御に描画される。そのためここで展開は不要。
    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'ding-client-id');
      setInputValue(inputByLabel('Client Secret')!, 'ding-client-secret');
    });

    expect(fieldByLabel('Who can talk in groups')).toBeNull();
    await selectOption('Group policy', 'Pairing');
    expect(fieldByLabel('Who can talk in groups')?.textContent).toContain(
      'Any group member',
    );
    await selectOption('Group policy', 'Open');
    expect(fieldByLabel('Who can talk in groups')?.textContent).toContain(
      'Any group member',
    );
    expect(inputByLabel('Allowed group member IDs')).toBeNull();

    await selectOption('Who can talk in groups', 'Listed members only');
    await act(async () => {
      setInputValue(inputByLabel('Allowed group member IDs')!, 'alice, bob');
      setInputValue(inputByLabel('Session operators')!, 'admin');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      'release-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          groupPolicy: 'open',
          operators: ['admin'],
          groups: {
            '*': { senders: 'allowlist', allowedUsers: ['alice', 'bob'] },
          },
        }),
      }),
    );
  });

  // 【補足】新規チャネルでは、ペアリング要求は pairing モードで保存した後に表示される旨の説明が出ることを検証する。
  it('explains that pairing requests appear after a new Channel is saved', async () => {
    await renderDialog();

    expect(document.body.textContent).toContain('Save pairing mode first');
    expect(document.body.textContent).toContain(
      'Pending requests will appear here after this Channel is saved in pairing mode.',
    );
  });

  // 【補足】古いリビジョンでの書き込み（競合）で保存が失敗しても、ダイアログは開いたままエラーと「Reload latest」を出すことを検証する。
  it('keeps the dialog open and offers a reload after a stale write', async () => {
    const onSave = vi
      .fn()
      .mockRejectedValue(
        new Error('Channel settings changed; reload before trying again.'),
      );
    await renderDialog({ instance: INSTANCE, onSave });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(document.body.textContent).toContain(
      'Channel settings changed; reload before trying again.',
    );
    expect(document.body.textContent).toContain('Reload latest');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  // 【補足】「Reload latest」による再読み込み自体が失敗しても、ダイアログを閉じずにエラーを表示することを検証する。
  it('keeps the dialog open when reloading the latest configuration fails', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('Revision conflict.'));
    const onReload = vi
      .fn()
      .mockRejectedValue(new Error('Reload is temporarily unavailable.'));
    await renderDialog({ instance: INSTANCE, onSave, onReload });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });
    const reload = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Reload latest',
    );
    await act(async () => {
      reload?.click();
    });

    expect(document.body.textContent).toContain(
      'Reload is temporarily unavailable.',
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  // 【補足】pairing の DM ポリシーでも、設定済みの許可リスト（configured-user）を表示することを検証する。
  it('shows the configured allowlist for a pairing Channel and hides it without one', async () => {
    await renderDialog({ instance: PAIRING_INSTANCE });

    expect(document.body.textContent).toContain('Configured allowlist');
    expect(document.body.textContent).toContain('configured-user');
  });

  // 【補足】ローカル gh CLI 認証のスイッチを ON にして保存すると useLocalGh: true になり、
  // トークンは clear（削除）操作で送られる（トークンが gh より優先されるため）ことを検証する。
  it('saves the local GitHub CLI opt-in when the switch is toggled', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: GITHUB_LOCAL_GH, onSave });

    const name = inputByLabel('Instance name');
    const toggle = document.querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    );
    expect(name).not.toBeNull();
    expect(toggle).not.toBeNull();

    await act(async () => {
      setInputValue(name!, 'github-bot');
      toggle!.click();
    });

    // The pre-existing hint call sites pass no hintId: the local-gh hint
    // must keep rendering without an id or a live region.
    //
    // 日本語
    // 既存のヒント呼び出し箇所は hintId を渡さない: ローカル gh のヒントは id もライブリージョンも無いまま描画され続けなければならない。
    expect(document.querySelectorAll('span[aria-live]').length).toBe(0);
    expect(document.querySelectorAll('span[id]').length).toBe(0);

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith('github-bot', {
      expectedRevision: 'revision-1',
      config: {
        type: 'github',
        useLocalGh: true,
      },
      secrets: { token: { operation: 'clear' } },
    });
  });

  // 【補足】reasonFilter（GitHub 通知の理由フィルター）が説明付きのチェックボックス群として描画され、
  // チェックした理由だけが配列で保存されることを検証する。
  it('renders the reason filter as checkboxes and saves the checked reasons', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: GITHUB_CONFIGURED, onSave });
    await expandAdvancedSettings();

    const group = document.querySelector(
      '[role="group"][aria-label="Reason Filter"]',
    );
    const boxes = Array.from(
      group?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [],
    );
    expect(boxes.map((box) => box.closest('label')?.textContent)).toEqual([
      'mention — the bot is @mentioned',
      'review_requested — the bot, or a team it belongs to, was asked to review a pull request',
      'ci_activity — a workflow run the bot triggered completed',
      'comment — the bot commented on the thread',
    ]);

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'github-bot');
      setInputValue(inputByLabel('Personal Access Token')!, 'ghp_test');
    });
    for (const label of [
      'mention — the bot is @mentioned',
      'ci_activity — a workflow run the bot triggered completed',
    ]) {
      await act(async () => {
        Array.from(
          group?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ??
            [],
        )
          .find((box) => box.closest('label')?.textContent === label)
          ?.click();
      });
    }

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      'github-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          reasonFilter: ['mention', 'ci_activity'],
        }),
      }),
    );
  });

  // 【補足】保存済みの大文字の値（COMMENT）は、正規形の comment のチェックボックスにチェックを付けることを検証する。
  it('ticks the canonical reason box for a stored upper-case value', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'open',
        reasonFilter: ['COMMENT'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance });

    const boxes = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '[role="group"][aria-label="Reason Filter"] input[type="checkbox"]',
      ),
    );
    // The adapter lowercases both sides, so `COMMENT` is the canonical
    // `comment` reason: it must tick that box, not add a sixteenth entry that
    // keeps processing comments after the operator unticks `comment`.
    //
    // 日本語
    // アダプターは両側を小文字化するので `COMMENT` は正規形の `comment` 理由である: その箱にチェックを付けるべきで、
    // 余分なエントリを追加してはならない（追加すると、オペレーターが `comment` のチェックを外した後もコメントを処理し続ける）。
    expect(boxes).toHaveLength(4);
    const byLabel = new Map(
      boxes.map((box) => [box.closest('label')?.textContent, box.checked]),
    );
    expect(byLabel.get('comment — the bot commented on the thread')).toBe(true);
    expect(byLabel.get('mention — the bot is @mentioned')).toBe(false);
  });

  // 【補足】選択肢に無い手書きの理由（typo_reason）はチェック済みとして見えるまま残し、黙って捨てずに
  // 保存時に「許可リストに無い値を削除せよ」というエラーで止めることを検証する。
  it('keeps a hand-written reason visible instead of dropping it on save', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'open',
        reasonFilter: ['mention', 'typo_reason'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance, onSave });

    const unknown = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '[role="group"][aria-label="Reason Filter"] input[type="checkbox"]',
      ),
    ).find((box) => box.closest('label')?.textContent === 'typo_reason');
    expect(unknown).toBeDefined();
    expect(unknown!.checked).toBe(true);

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(document.body.textContent).toContain(
      "Remove values that aren't in the allowed list.",
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  // 【補足】ローカル gh 認証を選ぶとトークン入力欄が消え、ここでは編集できない旨の説明が出ることを検証する。
  it('locks the token input while local gh authentication is selected', async () => {
    await renderDialog({ descriptor: GITHUB_CONFIGURED });

    expect(inputByLabel('Personal Access Token')).not.toBeNull();

    const toggle = document.querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    );
    await act(async () => {
      toggle!.click();
    });

    expect(inputByLabel('Personal Access Token')).toBeNull();
    expect(document.body.textContent).toContain(
      'Local gh authentication is selected. The token cannot be edited here,',
    );
  });

  // 【補足】ローカル gh を ON→OFF に戻すと、保存済みトークンの削除予約が取り消され preserve で保存できることを検証する。
  it('keeps the stored token when local gh authentication is switched back off', async () => {
    // The switch is a preference. Turning it on queues the token for removal
    // because a token outranks gh; turning it back off must undo that, or the
    // operator is locked out of saving until they retype a PAT.
    //
    // 日本語
    // このスイッチは好み（優先設定）である。トークンは gh より優先されるので、ON にするとトークンの削除が予約される。
    // OFF に戻したらそれを取り消さねばならず、さもないとオペレーターは PAT を打ち直すまで保存できなくなる。
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: { type: 'github', groupPolicy: 'open', useLocalGh: false },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance, onSave });

    const toggle = document.querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await act(async () => {
      toggle!.click();
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(document.body.textContent).not.toContain(
      'Enter a token or enable local GitHub CLI authentication.',
    );
    expect(onSave).toHaveBeenCalledWith(
      'github-bot',
      expect.objectContaining({
        config: expect.objectContaining({ useLocalGh: false }),
        secrets: { token: { operation: 'preserve' } },
      }),
    );
  });

  // 【補足】新規入力した PAT は、ローカル gh を ON→OFF に戻しても入力値が残り、replace で保存されることを検証する。
  it('keeps a newly entered PAT when local gh is switched on and back off', async () => {
    // Restoring `preserve` unconditionally would drop the token the operator
    // just typed: a new channel would then submit no credential at all, with
    // the input gone so it cannot be re-entered.
    //
    // 日本語
    // 無条件に `preserve` へ戻すと、オペレーターが入力したばかりのトークンが失われる: 新規チャネルは資格情報を
    // 何も送らなくなり、入力欄も消えているので再入力もできない。
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: GITHUB_CONFIGURED, onSave });

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'github-bot');
      setInputValue(inputByLabel('Personal Access Token')!, 'ghp_typed');
    });
    const toggle = document.querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await act(async () => {
      toggle!.click();
    });

    expect(inputByLabel('Personal Access Token')?.value).toBe('ghp_typed');

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      'github-bot',
      expect.objectContaining({
        config: expect.objectContaining({ useLocalGh: false }),
        secrets: { token: { operation: 'replace', value: 'ghp_typed' } },
      }),
    );
  });

  // 【補足】既存トークンを「Replace」で置き換え入力した後にローカル gh を ON→OFF しても、置換値が残り replace で保存されることを検証する。
  it('keeps a replacement PAT when local gh is switched on and back off', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: { type: 'github', groupPolicy: 'open', useLocalGh: false },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance, onSave });

    const replace = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Replace',
    );
    await act(async () => {
      replace!.click();
    });
    await act(async () => {
      setInputValue(inputByLabel('Personal Access Token')!, 'ghp_replacement');
    });
    const toggle = document.querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await act(async () => {
      toggle!.click();
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      'github-bot',
      expect.objectContaining({
        config: expect.objectContaining({ useLocalGh: false }),
        secrets: { token: { operation: 'replace', value: 'ghp_replacement' } },
      }),
    );
  });

  // 【補足】保存済みトークンがある状態でローカル gh を ON にすると、Keep/Replace/Clear ボタンがすべて無効化され、
  // 保存時にトークンは clear、useLocalGh は true で送られることを検証する。
  it('clears a stored token when local gh authentication is switched on', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: { type: 'github', groupPolicy: 'open', useLocalGh: false },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance, onSave });

    const toggle = document.querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    );
    await act(async () => {
      toggle!.click();
    });

    // The stored credential cannot be re-opened for editing while gh is
    // selected, otherwise Replace would silently outrank the switch again.
    //
    // 日本語
    // gh を選択している間は、保存済みの資格情報を編集のために開き直せない。
    // さもないと Replace がまた黙ってスイッチより優先されてしまう。
    for (const label of ['Keep', 'Replace', 'Clear']) {
      const button = Array.from(document.querySelectorAll('button')).find(
        (item) => item.textContent?.trim() === label,
      );
      expect(button).toBeDefined();
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      'github-bot',
      expect.objectContaining({
        config: expect.objectContaining({ useLocalGh: true }),
        secrets: { token: { operation: 'clear' } },
      }),
    );
  });

  // 【補足】大文字小文字だけが違う同一リポジトリのキー（QwenLM/qwen-code と qwenlm/qwen-code）に異なる設定がある場合、
  // 勝手に 1 つにまとめず、保存を拒否してエラーを出すことを検証する。
  it('refuses to collapse repository aliases that carry different settings', async () => {
    // GitHub treats both spellings as one repository, but the runtime resolves
    // an exact key first. Collapsing them would keep the empty entry and widen
    // the sender policy on a save the operator meant as a no-op.
    //
    // 日本語
    // GitHub は両方の綴りを 1 つのリポジトリとして扱うが、ランタイムはまず完全一致のキーで解決する。
    // まとめてしまうと空のエントリが残り、オペレーターが何も変えないつもりの保存で送信者ポリシーが広がってしまう。
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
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
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance, onSave });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(document.body.textContent).toContain(
      'This channel lists one repository twice with different settings',
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  // 【補足】GitHub では Base URL（エンドポイント）は Connection セクションに残り、通知の調整項目（Reason Filter）だけが
  // 詳細設定に移ること、トークンは Credentials にあること、Base URL のプレースホルダーを検証する。
  it('files connection and notification tuning under advanced settings', async () => {
    await renderDialog({ descriptor: GITHUB_CONFIGURED });
    await expandAdvancedSettings();

    // The endpoint stays in Connection; only the notification tuning moves.
    // エンドポイントは Connection に残る。移動するのは通知の調整項目だけ。
    expect(sectionHeadingOf(inputByLabel('Base URL'))).toBe('Connection');
    const panel = fieldByLabel('Reason Filter')?.closest(
      '[data-slot="collapsible"]',
    );
    expect(panel?.textContent).toContain('Advanced settings');
    expect(sectionHeadingOf(inputByLabel('Personal Access Token'))).toBe(
      'Credentials',
    );
    expect(inputByLabel('Base URL')?.placeholder).toBe(
      'https://ghe.example.com/api/v3',
    );
  });

  // 【補足】GitHub 以外（GitLab）でも同じセクション分割が適用され、ルーティング系（Message Routes /
  // Default Message Route）が同じ詳細設定パネルに入ることを検証する。
  it('files connection and routing tuning under advanced settings for a non-GitHub channel', async () => {
    // A stored default route keeps its field visible even without routes, so
    // the fixture can assert the whole routing group inside the panel.
    //
    // 日本語
    // 保存済みの既定ルートがあると、ルートが無くてもそのフィールドは表示されたままになる。
    // そのためフィクスチャはルーティング系のグループ全体がパネル内にあることを検証できる。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: { type: 'gitlab', defaultMessageRoute: '/qa' },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITLAB_ROUTING, instance });
    await expandAdvancedSettings();

    expect(sectionHeadingOfLabel('Personal Access Token')).toBe('Credentials');
    expect(sectionHeadingOfLabel('Instance URL')).toBe('Connection');
    const panelOf = (labelText: string) =>
      Array.from(document.querySelectorAll('label'))
        .find((item) => item.textContent?.includes(labelText))
        ?.closest('[data-slot="collapsible"]');
    const panel = panelOf('Message Routes');
    expect(panel?.textContent).toContain('Advanced settings');
    expect(panel?.textContent).toContain(
      'Rarely changed tuning for connection, routing, and session behavior.',
    );
    expect(panelOf('Default Message Route')).toBe(panel);
  });

  // 【補足】GitHub でグループポリシーを Allowlist にすると「Allowed repositories」（プレースホルダー owner/repo）が出て、
  // owner/repo 形式でない入力は保存を拒否してエラーを出すことを検証する。
  it('asks for repository full names when GitHub groups are allowlisted', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: GITHUB_CONFIGURED, onSave });

    await selectOption('Group Policy', 'Allowlist');
    const repos = inputByLabel('Allowed repositories');
    expect(repos?.placeholder).toBe('owner/repo');

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'github-bot');
      setInputValue(inputByLabel('Personal Access Token')!, 'ghp_test');
      setInputValue(repos!, 'qwen-code');
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(document.body.textContent).toContain(
      'Enter each repository as owner/repo.',
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  // 【補足】リポジトリ専用チャネル（GitHub）では、注入された DM ポリシー・許可ユーザー入力を表示しないことを検証する。
  it('hides the direct-message policy for a repository-only channel', async () => {
    await renderDialog({ descriptor: GITHUB_CONFIGURED });

    expect(document.body.textContent).not.toContain('Direct message policy');
    expect(document.body.textContent).not.toContain('Allowed user IDs');
  });

  // 【補足】GitLab も同様にリポジトリ（プロジェクト）専用なので DM 側の入力を隠し、グループポリシーだけ編集可能にすることを検証する。
  it('hides the direct-message policy for repository-only GitLab too', async () => {
    // GitLab builds every envelope with isGroup: true, exactly like GitHub, so
    // the injected private controls must be suppressed for it as well.
    //
    // 日本語
    // GitLab は GitHub とまったく同じくすべてのエンベロープを isGroup: true で組み立てるので、
    // 注入された DM 用の操作部品はこちらでも抑止しなければならない。
    await renderDialog({ descriptor: GITLAB_CONFIGURED });

    expect(document.body.textContent).not.toContain('Direct message policy');
    expect(document.body.textContent).not.toContain('Allowed user IDs');
    // The group axis stays editable: only the private axis is inert.
    // グループ軸は編集可能のまま: 無効なのは DM 軸だけ。
    expect(document.body.textContent).toContain('Group Policy');
  });

  // 【補足】GitLab の許可リストはプロジェクトパス（group/subgroup/project）の文言・プレースホルダーを使い、
  // ネストしたパスにもリポジトリ別の上書き行が出ることを検証する。
  it('shows project-path copy and a row for a nested GitLab allowlist', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: { 'mygroup/subgroup/project': {} },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITLAB_CONFIGURED, instance });

    // The allowlist field uses GitLab project-path wording, not owner/repo.
    // 許可リストのフィールドは owner/repo ではなく GitLab のプロジェクトパスの言い回しを使う。
    const allowlist = fieldByLabel('Allowed projects');
    expect(allowlist).not.toBeNull();
    expect(allowlist?.getAttribute('placeholder')).toBe('group/project');
    expect(descriptionOf(allowlist)).toContain('group/subgroup/project');
    expect(document.body.textContent).not.toContain('owner/repo');
    // The nested project path gets a per-repository override row.
    // ネストしたプロジェクトパスにも、リポジトリ別の上書き行が付く。
    expect(document.body.textContent).toContain('mygroup/subgroup/project');
  });

  // 【補足】GitLab の許可リスト文言（ラベル・説明・プレースホルダー）が zh-CN で訳されることを検証する。
  it('localizes the GitLab allowlist copy for zh-CN', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: { 'mygroup/subgroup/project': {} },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({
      descriptor: GITLAB_CONFIGURED,
      instance,
      language: 'zh-CN',
    });

    const allowlist = fieldByLabel('允许的项目');
    expect(allowlist).not.toBeNull();
    expect(descriptionOf(allowlist)).toContain('项目路径');
    expect(allowlist?.getAttribute('placeholder')).toBe('group/project');
  });

  // 【補足】GitLab のプロジェクト別発言者の説明が zh-CN で「GitLab 用户名」になり、GitHub 向けの文言が出ないことを検証する。
  it('localizes the GitLab speakers copy for zh-CN', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: {
          'mygroup/subgroup/project': {
            senders: 'allowlist',
            allowedUsers: ['alice'],
          },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({
      descriptor: GITLAB_CONFIGURED,
      instance,
      language: 'zh-CN',
    });

    expect(document.body.textContent).toContain('GitLab 用户名');
    expect(document.body.textContent).not.toContain('GitHub 登录名');
  });

  // 【補足】不正な GitLab プロジェクトパス（1 セグメントの solo）を保存したときの是正メッセージが zh-CN で出ることを検証する。
  it('localizes the GitLab project-path remedy for zh-CN', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: { 'mygroup/subgroup/project': {} },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITLAB_CONFIGURED,
      instance,
      language: 'zh-CN',
      onSave,
    });

    const allowlist = fieldByLabel('允许的项目') as HTMLInputElement;
    await act(async () => {
      setInputValue(allowlist, 'solo');
    });
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '保存')
        ?.click();
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('项目需写成路径形式');
    expect(document.body.textContent).not.toContain('owner/repo');
  });

  // 【補足】不正な GitLab 許可リスト項目を保存すると、owner/repo ではなくプロジェクトパスとしての是正メッセージが出ることを検証する。
  it('shows a project-path remedy for a malformed GitLab allowlist entry', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: { 'mygroup/subgroup/project': {} },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: GITLAB_CONFIGURED, instance, onSave });

    // Replace the valid path with a single segment and submit: the remedy must
    // describe a project path, not GitHub's owner/repo.
    //
    // 日本語
    // 有効なパスを 1 セグメントのものに置き換えて送信する: 是正メッセージは GitHub の owner/repo ではなく、
    // プロジェクトパスを説明しなければならない。
    const allowlist = fieldByLabel('Allowed projects') as HTMLInputElement;
    await act(async () => {
      setInputValue(allowlist, 'solo');
    });
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === 'Save')
        ?.click();
    });

    expect(onSave).not.toHaveBeenCalled();
    // Assert the remedy sentence itself: the field description also contains
    // "group/subgroup/project", so that substring alone would not distinguish
    // a correct remedy from a wrong one.
    //
    // 日本語
    // 是正メッセージの文そのものを検証する: フィールドの説明にも "group/subgroup/project" が含まれるため、
    // その部分文字列だけでは正しい是正メッセージと誤ったものを区別できない。
    expect(document.body.textContent).toContain('Enter each project as a path');
    expect(document.body.textContent).not.toContain('owner/repo');
  });

  // 【補足】GitLab のプロジェクト別発言者は「GitLab usernames」と説明され、GitHub の文言が出ないことを検証する。
  it('describes GitLab project speakers as GitLab usernames', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: {
          'mygroup/subgroup/project': {
            senders: 'allowlist',
            allowedUsers: ['alice'],
          },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITLAB_CONFIGURED, instance });

    expect(document.body.textContent).toContain('GitLab usernames');
    expect(document.body.textContent).not.toContain('GitHub logins');
  });

  // 【補足】逆方向の検証: GitHub のリポジトリ別発言者は「GitHub logins」の文言のままであること。
  it('describes GitHub repository speakers as GitHub logins', async () => {
    // The mirror direction: the speaker-copy selection must keep the GitHub
    // wording for GitHub, not unconditionally render the GitLab copy.
    //
    // 日本語
    // 逆方向: 発言者の文言の選択は、GitLab の文言を無条件に描画するのではなく、GitHub では GitHub の言い回しを保たなければならない。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        groups: {
          'acme/widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance });

    expect(document.body.textContent).toContain(
      'GitHub logins allowed to start tasks in this repository',
    );
    expect(document.body.textContent).not.toContain('GitLab usernames');
  });

  // 【補足】チャネル全体（'*'）の発言者リストを継承する GitLab プロジェクト行では、継承用の文言が出ることを検証する。
  it('describes an inherited GitLab speaker list with the inherited copy', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: {
          '*': { senders: 'allowlist', allowedUsers: ['op'] },
          'mygroup/subgroup/project': { senders: 'allowlist' },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITLAB_CONFIGURED, instance });

    expect(document.body.textContent).toContain(
      'GitLab usernames allowed in this project',
    );
    expect(document.body.textContent).not.toContain('GitHub logins');
  });

  // 【補足】上記の継承用文言の zh-CN 版を検証する。
  it('localizes the inherited GitLab speaker copy for zh-CN', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: {
          '*': { senders: 'allowlist', allowedUsers: ['op'] },
          'mygroup/subgroup/project': { senders: 'allowlist' },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({
      descriptor: GITLAB_CONFIGURED,
      instance,
      language: 'zh-CN',
    });

    expect(document.body.textContent).toContain(
      '可以在该项目发言的 GitLab 用户名',
    );
    expect(document.body.textContent).not.toContain('GitHub 登录名');
  });

  // 【補足】大文字小文字違いの GitLab キー（Group/Project と group/project）の競合では保存を拒否し、
  // プロジェクト向けの競合メッセージ（owner/repo ではない）を出すことを検証する。
  it('shows a project-path conflict remedy for case-variant GitLab keys', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: {
          'Group/Project': { senders: 'open' },
          'group/project': { senders: 'allowlist', allowedUsers: ['alice'] },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ descriptor: GITLAB_CONFIGURED, instance, onSave });

    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === 'Save')
        ?.click();
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('lists one project twice');
    expect(document.body.textContent).not.toContain('owner/repo');
  });

  // 【補足】上記の GitLab 競合メッセージの zh-CN 版を検証する。
  it('localizes the GitLab conflict remedy for zh-CN', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        groupPolicy: 'allowlist',
        groups: {
          'Group/Project': { senders: 'open' },
          'group/project': { senders: 'allowlist', allowedUsers: ['alice'] },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITLAB_CONFIGURED,
      instance,
      language: 'zh-CN',
      onSave,
    });

    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '保存')
        ?.click();
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      '同一个项目以不同大小写写了两次',
    );
    expect(document.body.textContent).not.toContain('owner/repo');
  });

  // 【補足】旧エディタが注入した privatePolicy: 'pairing' を持つリポジトリ専用チャネルで、グループポリシーを下書き上で
  // pairing にしても、DM のペアリング承認パネルは開かず「先に pairing モードを保存して」と案内することを検証する。
  it('asks a repository-only channel to save group pairing before showing approvals', async () => {
    // Channels saved by the previous editor carry the injected
    // privatePolicy: 'pairing'. That legacy value must not open the
    // direct-message pairing panel when the operator switches the *group*
    // policy to pairing in the draft.
    //
    // 日本語
    // 以前のエディタで保存されたチャネルは、注入された privatePolicy: 'pairing' を持っている。オペレーターが下書きで
    // *グループ* ポリシーを pairing に切り替えたとき、その旧来の値が DM のペアリングパネルを開いてはならない。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'open',
        privatePolicy: 'pairing',
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance });

    await selectOption('Group Policy', 'Pairing');

    expect(document.body.textContent).toContain('Save pairing mode first');
    expect(document.body.textContent).not.toContain('Pairing approvals');
  });

  // 【補足】保存済みのグループポリシーが pairing のリポジトリ専用チャネルではペアリング承認を表示し要求一覧を取得するが、
  // DM 用の allowedUsers は「設定済み許可リスト」として表示しないことを検証する。
  it('still shows group pairing approvals for a repository-only channel', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'pairing',
        allowedUsers: ['alice'],
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const listPairingRequests = vi.fn().mockResolvedValue({ requests: [] });
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance,
      listPairingRequests,
    });

    expect(document.body.textContent).toContain('Pairing approvals');
    expect(listPairingRequests).toHaveBeenCalledWith('github-bot');
    // The private user list is not the effective sender allowlist for a
    // repository, so it must not be presented as one.
    //
    // 日本語
    // DM のユーザー一覧はリポジトリにとって実効的な送信者許可リストではないので、そのように見せてはならない。
    expect(document.body.textContent).not.toContain('Configured allowlist');
    expect(document.body.textContent).not.toContain('alice');
  });

  // 【補足】pairing で許可ユーザーが未設定なら、「Configured allowlist」の表示を出さないことを検証する。
  it('does not show the allowlist alert when no users are configured', async () => {
    const pairingNoAllowlist: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      config: { ...INSTANCE.config, privatePolicy: 'pairing' },
    };
    await renderDialog({ instance: pairingNoAllowlist });

    expect(document.body.textContent).toContain('Pairing approvals');
    expect(document.body.textContent).not.toContain('Configured allowlist');
  });

  // 【補足】既存インスタンスの編集では、UI に出ない object 型設定（interactiveCards）も保存時にそのまま再送し、
  // シークレットは preserve になることを検証する（保存で設定を失わないため）。
  it('re-sends the stored object config when editing an existing instance', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      config: {
        ...INSTANCE.config,
        interactiveCards: { enabled: true, statusCard: { enabled: true } },
      },
    };
    await renderDialog({ instance, onSave });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(onSave).toHaveBeenCalledWith('release-bot', {
      expectedRevision: 'revision-1',
      config: {
        type: 'dingtalk',
        clientId: 'stored-id',
        privatePolicy: 'open',
        sessionScope: 'user',
        interactiveCards: { enabled: true, statusCard: { enabled: true } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });
  });

  // 【補足】exclusiveMinimum: 0 の数値フィールドにちょうど 0 を入れると「0 より大きい数」の範囲外メッセージが出ることを検証する。
  it('shows the out-of-range message for a number at the exclusive minimum', async () => {
    await renderDialog({ descriptor: EXCLUSIVE_MINIMUM });

    const name = inputByLabel('Instance name');
    const timeoutMs = inputByLabel('Timeout (ms)');
    expect(name).not.toBeNull();
    expect(timeoutMs).not.toBeNull();
    await act(async () => {
      setInputValue(name!, 'example-bot');
      setInputValue(timeoutMs!, '0');
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(document.body.textContent).toContain(
      'Enter a number greater than 0.',
    );
  });

  // 【補足】ディスクリプタ駆動の groupPolicy を下書きで pairing に変えると「先に pairing モードを保存して」の案内が出ることを検証する。
  it('shows pairing affordance from a descriptor-driven groupPolicy draft', async () => {
    const groupPolicyInstance: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      config: {
        ...INSTANCE.config,
        privatePolicy: 'open',
        groupPolicy: 'open',
      },
    };
    await renderDialog({
      descriptor: GROUP_POLICY_DESCRIPTOR,
      instance: groupPolicyInstance,
    });

    expect(document.body.textContent).not.toContain('Save pairing mode first');

    const trigger = inputByLabel('Group Policy');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Pairing');
    expect(option).toBeDefined();
    await act(async () => {
      option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(document.body.textContent).toContain('Save pairing mode first');
  });

  // 【補足】DM は open でもグループだけ pairing が有効なら、ペアリング承認パネルを表示し要求一覧を取得することを検証する。
  it('shows pairing management when only group pairing is enabled', async () => {
    const groupPairingInstance: DaemonChannelInstanceSnapshot = {
      ...INSTANCE,
      config: {
        ...INSTANCE.config,
        privatePolicy: 'open',
        groupPolicy: 'pairing',
      },
    };
    const listPairingRequests = vi.fn().mockResolvedValue({ requests: [] });

    await renderDialog({
      instance: groupPairingInstance,
      listPairingRequests,
    });

    expect(document.body.textContent).toContain('Pairing approvals');
    expect(listPairingRequests).toHaveBeenCalledWith('release-bot');
  });
});

// 【補足】GitHub のリポジトリ別設定（groups のキーごとの requireMention / senders / allowedUsers の上書き行）の検証群。
// groups の '*' はチャネル全体の既定（ワイルドカード）で、各リポジトリ行は「継承（Inherit）」か明示的な上書きを持つ。
// 末尾には、数値フィールドの範囲外メッセージ（minimum / exclusiveMinimum / maximum の言い回し）の検証も含まれる。
describe('GitHub per-repository settings', () => {
  // 【補足】GITHUB_CONFIGURED にポーリング間隔（pollInterval: 0 より大、最大 1 日、既定 60000ms）を足したもの。
  const GITHUB_POLLING: DaemonChannelTypeDescriptor = {
    ...GITHUB_CONFIGURED,
    fields: [
      ...GITHUB_CONFIGURED.fields,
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

  // 【補足】groupPolicy: 'allowlist' と指定した groups を持つ既存 GitHub インスタンスを作るヘルパー。
  function githubInstance(
    groups: Record<string, unknown>,
  ): DaemonChannelInstanceSnapshot {
    return {
      name: 'github-bot',
      config: { type: 'github', groupPolicy: 'allowlist', groups },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
  }

  // 【補足】リポジトリ行の操作ヘルパー: rowLabels はラベル文字列の一致数（＝行数）の確認用、
  // rowControl は id の末尾「-<種別>-<リポジトリ>」で行内の部品を探す（`$=` は CSS の後方一致セレクター）。
  // chooseRowOption は行内の Select で選択肢を選び、save は「Save」ボタンを押す。
  function rowLabels(text: string): HTMLElement[] {
    return Array.from(document.querySelectorAll('label')).filter((label) =>
      label.textContent?.includes(text),
    );
  }

  function rowControl(
    repositoryId: string,
    kind: 'mention' | 'senders' | 'speakers',
  ): HTMLElement | null {
    return document.querySelector(`[id$="-${kind}-${repositoryId}"]`);
  }

  async function chooseRowOption(
    repositoryId: string,
    kind: 'mention' | 'senders',
    optionLabel: string,
  ) {
    const trigger = rowControl(repositoryId, kind);
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === optionLabel);
    expect(option).toBeDefined();
    await act(async () => {
      option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  async function save() {
    const button = Array.from(document.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Save',
    );
    await act(async () => {
      button?.click();
    });
  }

  // 【補足】許可リスト上のリポジトリごとに 1 行（'*' は除く）が描画されることを検証する。
  it('renders one row per allowlisted repository', async () => {
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': {},
        'qwenlm/qwen-code': {},
        'acme/widgets': {},
      }),
    });

    expect(rowLabels('Require a mention')).toHaveLength(2);
    expect(rowLabels('Who may speak')).toHaveLength(2);
    expect(document.body.textContent).toContain('qwenlm/qwen-code');
    expect(document.body.textContent).toContain('acme/widgets');
  });

  // 【補足】許可リストの入力欄にリポジトリを打ち込んだ時点で（保存前でも）行が追加されることを検証する。
  it('adds a row as soon as a repository is typed into the allowlist', async () => {
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({ 'qwenlm/qwen-code': {} }),
    });
    expect(rowLabels('Require a mention')).toHaveLength(1);

    const allowlist = inputByLabel('Allowed repositories');
    expect(allowlist).not.toBeNull();
    await act(async () => {
      setInputValue(allowlist!, 'qwenlm/qwen-code, acme/widgets');
    });

    expect(rowLabels('Require a mention')).toHaveLength(2);
    expect(rowControl('acme/widgets', 'mention')).not.toBeNull();
  });

  // 【補足】「Inherit」選択肢に、'*' から継承される実際の値（例: メンション不要・許可リストのみ）が併記されることを検証する。
  it('names the inherited value in the inherit option', async () => {
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { requireMention: false, senders: 'allowlist' },
        'qwenlm/qwen-code': {},
      }),
    });

    expect(rowControl('qwenlm/qwen-code', 'mention')?.textContent).toContain(
      'Inherit (answer without a mention)',
    );
    expect(rowControl('qwenlm/qwen-code', 'senders')?.textContent).toContain(
      'Inherit (allowlist only)',
    );
  });

  // 【補足】発言者（speakers）入力は、行の送信者ポリシーが許可リストになって初めて表示されることを検証する。
  it('shows the speaker input only once the row allows a list', async () => {
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'open' },
        'qwenlm/qwen-code': {},
      }),
    });
    expect(rowControl('qwenlm/qwen-code', 'speakers')).toBeNull();

    await chooseRowOption('qwenlm/qwen-code', 'senders', 'Allowlist only');

    expect(rowControl('qwenlm/qwen-code', 'speakers')).not.toBeNull();
  });

  // 【補足】'*' から許可リストを継承する行には、最初から発言者入力が表示されることを検証する。
  it('shows the speaker input for a row inheriting an allowlist', async () => {
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
        'qwenlm/qwen-code': {},
      }),
    });

    expect(rowControl('qwenlm/qwen-code', 'speakers')).not.toBeNull();
    expect(rowControl('qwenlm/qwen-code', 'senders')?.textContent).toContain(
      'Inherit (allowlist only)',
    );
  });

  // 【補足】行で明示的に選んだ上書き（メンション不要・許可リスト・alice/bob）が groups に保存されることを検証する。
  it('saves an explicit per-repository override', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({ 'qwenlm/qwen-code': {} }),
      onSave,
    });

    await chooseRowOption(
      'qwenlm/qwen-code',
      'mention',
      'Answer without a mention',
    );
    await chooseRowOption('qwenlm/qwen-code', 'senders', 'Allowlist only');
    await act(async () => {
      setInputValue(
        rowControl('qwenlm/qwen-code', 'speakers') as HTMLInputElement,
        'alice, bob',
      );
    });
    await save();

    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0][1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['groups']).toEqual({
      'qwenlm/qwen-code': {
        requireMention: false,
        senders: 'allowlist',
        allowedUsers: ['alice', 'bob'],
      },
    });
  });

  // 【補足】各行が role="group" と aria-labelledby（行見出し h4 の id）を持ち、同名の操作部品が繰り返されても
  // スクリーンリーダーでどのリポジトリの部品か区別できることを検証する。
  it('labels each row so repeated control names stay distinguishable', async () => {
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        'qwenlm/qwen-code': {},
        'acme/widgets': {},
      }),
    });

    const rows = Array.from(
      document.querySelectorAll('[role="group"][aria-labelledby]'),
    ).filter((row) => row.querySelector('h4'));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.querySelector('h4')?.textContent)).toEqual([
      'qwenlm/qwen-code',
      'acme/widgets',
    ]);
    for (const row of rows) {
      expect(row.getAttribute('aria-labelledby')).toBe(
        row.querySelector('h4')?.id,
      );
    }
  });

  // 【補足】ポーリング間隔が詳細設定パネル内に number 入力として描画されることを検証する。
  it('renders the poll interval under advanced settings', async () => {
    await renderDialog({ descriptor: GITHUB_POLLING });
    await expandAdvancedSettings();

    const panel = Array.from(document.querySelectorAll('label'))
      .find((item) => item.textContent?.includes('Poll Interval (ms)'))
      ?.closest('[data-slot="collapsible"]');
    expect(panel?.textContent).toContain('Advanced settings');
    expect(inputByLabel('Poll Interval (ms)')?.type).toBe('number');
  });

  // 【補足】詳細設定への振り分けはフィールド名で決まるため、Email の pollInterval も詳細設定に入ることを検証する。
  it('files the poll interval under advanced settings for any platform declaring it', async () => {
    // The advanced map is keyed by field name, so Email's existing interval
    // moves too. Pin the documented side effect instead of leaving it to prose.
    //
    // 日本語
    // 詳細設定の対応表はフィールド名をキーにしているので、Email の既存の間隔設定も移動する。
    // その副作用を文章任せにせず、テストで固定しておく。
    const email: DaemonChannelTypeDescriptor = {
      type: 'email',
      displayName: 'Email',
      manageable: true,
      fields: [
        {
          key: 'pollInterval',
          label: 'Poll Interval (ms)',
          kind: 'number',
          exclusiveMinimum: 0,
          default: '60000',
        },
      ],
    };
    await renderDialog({ descriptor: email });
    await expandAdvancedSettings();

    const panel = Array.from(document.querySelectorAll('label'))
      .find((item) => item.textContent?.includes('Poll Interval (ms)'))
      ?.closest('[data-slot="collapsible"]');
    expect(panel?.textContent).toContain('Advanced settings');
    expect(document.body.textContent).not.toContain('Per-repository settings');
  });

  // 【補足】チャット系プラットフォーム（DingTalk）では、groups に owner/repo 形のキーがあってもリポジトリ行を出さないことを検証する。
  it('keeps repository rows away from chat platforms', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'chat-bot',
      config: {
        type: 'dingtalk',
        clientId: 'id',
        clientSecret: 'secret',
        groupPolicy: 'allowlist',
        // Shaped like a repository on purpose: a `group-a` fixture would pass
        // even if the platform gate were removed, because the owner/repo
        // filter would hide the rows anyway.
        //
        // 日本語
        // わざとリポジトリの形にしている: `group-a` のようなフィクスチャだと、プラットフォームの判定を取り除いても
        // owner/repo のフィルターがいずれにせよ行を隠すため、テストが通ってしまう。
        groups: { 'acme/widgets': {} },
      },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: DINGTALK_WITH_ACCESS, instance });

    expect(rowLabels('Require a mention')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('Per-repository settings');
  });

  // 【補足】発言者欄のヒントは、下書き上のポリシーではなく「保存したときに行が持つことになる値」から導くことを検証する。
  // ポリシーだけでリスト無し → 「空ならチャネル全体のリストを使う」、リストだけでポリシー無し → 「空は誰も許可しない」。
  it('derives the speaker hint from what the save will own, not the draft policy', async () => {
    // Two stored shapes this PR deliberately preserves. A policy with no list
    // inherits the channel-wide members; a list with no policy admits nobody.
    // Reading the hint off the draft policy tells both the opposite.
    //
    // 日本語
    // この PR が意図的に保持する 2 つの保存形式。リストの無いポリシーはチャネル全体のメンバーを継承し、
    // ポリシーの無いリストは誰も許可しない。下書きのポリシーからヒントを読むと、どちらにも逆のことを告げてしまう。
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'allowlist', allowedUsers: ['op', 'release-bot'] },
        'qwenlm/qwen-code': { senders: 'allowlist' },
        'acme/widgets': { allowedUsers: [] },
      }),
    });

    expect(descriptionOf(rowControl('qwenlm/qwen-code', 'speakers'))).toContain(
      'Leave empty to use the channel-wide list',
    );
    expect(descriptionOf(rowControl('acme/widgets', 'speakers'))).toContain(
      'Empty means nobody',
    );
  });

  // 【補足】各行には自分の保存済み発言者が表示され、ある行を編集してもその行だけが変わる（他の行・'*' は不変）ことを検証する。
  it('shows each row its own stored speakers and edits only that row', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
        'qwenlm/qwen-code': {
          senders: 'allowlist',
          allowedUsers: ['alice', 'bob'],
        },
        'acme/widgets': {},
      }),
      onSave,
    });

    expect(
      (rowControl('qwenlm/qwen-code', 'speakers') as HTMLInputElement).value,
    ).toBe('alice, bob');
    expect(
      (rowControl('acme/widgets', 'speakers') as HTMLInputElement).value,
    ).toBe('');

    await act(async () => {
      setInputValue(
        rowControl('acme/widgets', 'speakers') as HTMLInputElement,
        'carol',
      );
    });
    await save();

    const request = onSave.mock.calls[0][1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['groups']).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': {
        senders: 'allowlist',
        allowedUsers: ['alice', 'bob'],
      },
      'acme/widgets': { allowedUsers: ['carol'] },
    });
  });

  // 【補足】明示的に open が保存された行は「継承」ではなく「Anyone」と表示され、発言者入力は出ないことを検証する。
  it('shows an explicitly open row as Anyone rather than as inheriting', async () => {
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
        'qwenlm/qwen-code': { senders: 'open' },
      }),
    });

    expect(rowControl('qwenlm/qwen-code', 'senders')?.textContent).toContain(
      'Anyone',
    );
    expect(rowControl('qwenlm/qwen-code', 'speakers')).toBeNull();
  });

  // 【補足】ポーリング間隔のラベルが zh-CN で訳されることを検証する（英語はディスクリプタと同一文字列のため zh-CN でしか証明できない）。
  it('renders the localized interval label, not the descriptor fallback', async () => {
    // The fixture's descriptor label is byte-identical to the English string,
    // so only a zh-CN render proves the label mapping is load-bearing.
    //
    // 日本語
    // フィクスチャのディスクリプタのラベルは英語の文字列とバイト単位で同一なので、
    // ラベルの対応付けが実際に効いていることを証明できるのは zh-CN での描画だけである。
    await renderDialog({ descriptor: GITHUB_POLLING, language: 'zh-CN' });
    await expandAdvancedSettings('高级设置');

    expect(inputByLabel('轮询间隔（毫秒）')).not.toBeNull();
    const panel = Array.from(document.querySelectorAll('label'))
      .find((item) => item.textContent?.includes('轮询间隔（毫秒）'))
      ?.closest('[data-slot="collapsible"]');
    expect(panel?.textContent).toContain('高级设置');
  });

  // 【補足】グループポリシーを allowlist 以外（open）にしても、リポジトリ別設定は効き続けるため、
  // 行は隠すがその設定が残って適用中であることをリポジトリ名付きで警告することを検証する。
  it('names the repositories whose settings outlive the allowlist policy', async () => {
    // The runtime resolves per-repository senders without consulting
    // groupPolicy, so switching the policy away must not make those entries
    // invisible while they still decide who may drive the agent.
    //
    // 日本語
    // ランタイムはリポジトリ別の送信者を groupPolicy を参照せずに解決する。そのため、ポリシーを切り替えても、
    // 誰がエージェントを動かせるかをまだ決めているエントリを見えなくしてはならない。
    const instance = githubInstance({
      '*': {},
      'acme/widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
    });
    instance.config['groupPolicy'] = 'open';
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance });

    expect(rowLabels('Require a mention')).toHaveLength(0);
    expect(document.body.textContent).toContain(
      'Repository settings still apply',
    );
    expect(document.body.textContent).toContain('acme/widgets');
  });

  // 【補足】残存するリポジトリ別設定が無ければ、警告を出さないことを検証する。
  it('says nothing about retained settings when there are none', async () => {
    const instance = githubInstance({ '*': { senders: 'open' } });
    instance.config['groupPolicy'] = 'open';
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance });

    expect(document.body.textContent).not.toContain(
      'Repository settings still apply',
    );
  });

  // 【補足】スキーマ上は範囲外（0）でもランタイムが許容する保存済みのポーリング間隔は、無関係な編集の保存を妨げず
  // そのまま再送されることを検証する。
  it('saves an unrelated edit on a channel whose stored interval the runtime tolerates', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: { type: 'github', groupPolicy: 'open', pollInterval: 0 },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_POLLING, instance, onSave });

    expect(inputByLabel('Poll Interval (ms)')?.value).toBe('0');
    await save();

    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0][1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['pollInterval']).toBe(0);
  });

  // 【補足】ポリシーは継承でリスト（alice）だけを持つ行のヒントが「空ならチャネル全体のリストを使う」であり、
  // 実際に空にして保存すると行のリストが消え（{}）、ワイルドカードのリストに戻ることを検証する。
  it('tells a stored list under an inherited policy that clearing it returns the channel-wide list', async () => {
    // The hint promises what an EMPTY box will do. Asking the projection about
    // the untouched draft would say "nobody" here, while clearing the box
    // actually deletes the list and widens the repository back to the wildcard.
    // The repository's own list is the admitted set until then, so the hint has
    // to say the channel-wide list will be *used*, not that it is already kept.
    //
    // 日本語
    // ヒントは「空の欄」が何をするかを約束するものである。未変更の下書きを射影に問い合わせるとここでは「誰も許可しない」と
    // 答えるが、実際に欄を空にするとリストが削除され、リポジトリはワイルドカードへと広がる。それまではリポジトリ自身の
    // リストが許可対象なので、ヒントは「チャネル全体のリストが既に保たれている」ではなく「使われるようになる」と言う必要がある。
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'allowlist', allowedUsers: ['op', 'release-bot'] },
        'qwenlm/qwen-code': { allowedUsers: ['alice'] },
      }),
      onSave,
    });

    const speakers = rowControl(
      'qwenlm/qwen-code',
      'speakers',
    ) as HTMLInputElement;
    expect(speakers.value).toBe('alice');
    expect(descriptionOf(speakers)).toContain(
      'Leave empty to use the channel-wide list',
    );

    await act(async () => setInputValue(speakers, ''));
    await save();

    // What the hint promised: the repository no longer owns a list, so the
    // runtime's `??` hands it the two channel-wide members instead of alice.
    //
    // 日本語
    // ヒントが約束したとおり: リポジトリはもう自分のリストを持たないので、ランタイムの `??` は alice ではなく
    // チャネル全体の 2 人のメンバーを渡す。
    const request = onSave.mock.calls[0][1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['groups']).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op', 'release-bot'] },
      'qwenlm/qwen-code': {},
    });
  });

  // 【補足】グループポリシーが disabled のときは、残存設定は「保持されるが適用されない」と表示することを検証する。
  it('says the retained settings are kept but inert while the policy is Disabled', async () => {
    // The group gate drops every envelope before the mention or sender lookup,
    // so "still apply" would be false under Disabled.
    //
    // 日本語
    // グループのゲートはメンションや送信者の参照より前にすべてのエンベロープを捨てるので、
    // Disabled の下で「まだ適用される」と言うのは誤りになる。
    const instance = githubInstance({
      '*': {},
      'acme/widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
    });
    instance.config['groupPolicy'] = 'disabled';
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance });

    expect(document.body.textContent).toContain(
      'Repository settings are kept but not applied',
    );
    expect(document.body.textContent).not.toContain(
      'Repository settings still apply',
    );
    expect(document.body.textContent).toContain('acme/widgets');
  });

  // 【補足】大文字小文字違いで競合する許可リストを持つチャネルで、行を編集してからポリシーを open に切り替えると、
  // その編集は捨てられてしまうため保存を拒否することを検証する。
  it('refuses an edited row when the policy leaves a conflicting allowlist', async () => {
    // The rows disappear once the policy leaves Allowlist and the save path
    // keeps both spellings as stored, so an edit made before switching would be
    // discarded while the dialog closes on success. The error has to land on a
    // control still on screen — the policy select, not the hidden allowlist.
    //
    // 日本語
    // ポリシーが Allowlist を離れると行は消え、保存処理は両方の綴りを保存されたまま残す。そのため切り替え前の編集は
    // 捨てられるのにダイアログは成功として閉じてしまう。エラーはまだ画面にある操作部品
    // — 隠れた許可リストではなくポリシーの Select — に出さなければならない。
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        groups: {
          '*': { senders: 'allowlist', allowedUsers: ['op'] },
          'Acme/Widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
          'acme/widgets': { senders: 'open' },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance, onSave });

    await chooseRowOption('acme/widgets', 'senders', 'Allowlist only');
    await selectOption('Group Policy', 'Open');
    await save();

    expect(document.body.textContent).toContain(
      'This channel lists one repository twice with different settings',
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  // 【補足】一方、行を触らずにポリシーだけを切り替えた場合は、競合する両方の綴りをそのまま残して保存できることを検証する。
  it('still saves an untouched switch away from a conflicting allowlist', async () => {
    // Refusing every save would strand an operator who only changed the policy:
    // keeping both spellings verbatim is what the runtime already resolved.
    //
    // 日本語
    // すべての保存を拒否すると、ポリシーだけを変えたオペレーターが身動きできなくなる:
    // 両方の綴りをそのまま保つことは、ランタイムが既に解決している状態そのものである。
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'allowlist',
        groups: {
          '*': { senders: 'allowlist', allowedUsers: ['op'] },
          'Acme/Widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
          'acme/widgets': { senders: 'open' },
        },
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITHUB_CONFIGURED, instance, onSave });

    await selectOption('Group Policy', 'Open');
    await save();

    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0][1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['groups']).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'Acme/Widgets': { senders: 'allowlist', allowedUsers: ['alice'] },
      'acme/widgets': { senders: 'open' },
    });
  });

  // 【補足】まだ保存されていない（新たに入力した）リポジトリの行を絞り込んでからポリシーを切り替えた場合も、
  // 残存設定の警告にそのリポジトリ名が出ることを検証する。
  it('names a repository the save writes but storage has never seen', async () => {
    // Typing a repository, narrowing its row and switching the policy away
    // writes an entry that keeps deciding who may drive that repository. The
    // alert used to enumerate stored groups, so it named nothing and the
    // dialog reported success in silence.
    //
    // 日本語
    // リポジトリを入力し、その行を絞り込み、ポリシーを切り替えると、そのリポジトリを誰が動かせるかを決め続ける
    // エントリが書き込まれる。以前の警告は保存済みのグループを列挙していたため何も名指しせず、
    // ダイアログは黙って成功を報告していた。
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
      }),
      onSave,
    });

    await act(async () => {
      setInputValue(inputByLabel('Allowed repositories')!, 'acme/widgets');
    });
    await chooseRowOption('acme/widgets', 'senders', 'Allowlist only');
    await act(async () => {
      setInputValue(
        rowControl('acme/widgets', 'speakers') as HTMLInputElement,
        'alice',
      );
    });
    await selectOption('Group Policy', 'Open');

    expect(document.body.textContent).toContain(
      'Repository settings still apply',
    );
    expect(document.body.textContent).toContain('acme/widgets');
  });

  // 【補足】解決後のポリシーが open なら発言者リストは誰も制限しないので、「まだ適用される」と警告しないことを検証する。
  it('does not announce a speaker list the resolved open policy makes inert', async () => {
    // senderGateFor builds an allowlist only when the resolved policy is
    // allowlist, so this array restricts nobody and must not be announced as a
    // setting that still applies.
    //
    // 日本語
    // senderGateFor は解決後のポリシーが allowlist のときだけ許可リストを作るので、この配列は誰も制限しない。
    // よって「まだ適用される設定」として告知してはならない。
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'open' },
        'acme/widgets': { allowedUsers: ['alice'] },
      }),
    });

    await selectOption('Group Policy', 'Open');

    expect(document.body.textContent).not.toContain(
      'Repository settings still apply',
    );
  });

  // 【補足】オブジェクトでない groups エントリ（手書きの文字列）が保存されている場合、保存を拒否して
  // そのエントリ名と修正場所（settings.json）を示し、エントリ自体は削除しないことを検証する。
  it('refuses a save while a stored group entry is not an object, and names it', async () => {
    // The store rejects such an entry on every save, unchanged or not, and no
    // row can represent it. A generic daemon error would leave the operator
    // with nothing to act on, so the refusal names the entry and where to fix
    // it — and the entry is still not deleted, which would widen the alias.
    //
    // 日本語
    // ストアはそのようなエントリを、変更の有無にかかわらず毎回の保存で拒否し、どの行もそれを表現できない。
    // 汎用のデーモンエラーではオペレーターは何もできないので、拒否メッセージはエントリと修正場所を名指しする —
    // そしてエントリは削除しない（削除するとエイリアスの範囲が広がってしまう）。
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
        'Acme/Widgets': 'hand-written-garbage',
      }),
      onSave,
    });

    await selectOption('Group Policy', 'Open');
    await save();

    expect(document.body.textContent).toContain(
      'stores a group entry that is not an object',
    );
    expect(document.body.textContent).toContain('Acme/Widgets');
    expect(document.body.textContent).toContain('settings.json');
    expect(onSave).not.toHaveBeenCalled();
  });

  // 【補足】行の Select で「Inherit」を選ぶと、そのキーが保存時に groups から消える（不在＝継承）ことを検証する。
  // 入力済みのリスト（allowedUsers）は残り、消えるのはポリシーの 2 キーだけ。
  it('maps the Inherit option back to an absent key in both row selects', async () => {
    // The widget's `inherit` sentinel only becomes the draft's '' here, and a
    // cast hides a regression from the type checker: passing the raw value
    // through would write requireMention = ('inherit' === 'true') = false.
    //
    // 日本語
    // ウィジェットの `inherit` という番兵値（sentinel）は、ここで初めて下書きの '' になる。また型キャストが
    // 退行を型チェッカーから隠してしまう: 生の値をそのまま渡すと requireMention = ('inherit' === 'true') = false が書き込まれる。
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_CONFIGURED,
      instance: githubInstance({
        '*': { senders: 'allowlist', allowedUsers: ['op'] },
        'qwenlm/qwen-code': {
          requireMention: false,
          senders: 'allowlist',
          allowedUsers: ['alice'],
        },
      }),
      onSave,
    });

    await chooseRowOption(
      'qwenlm/qwen-code',
      'mention',
      'Inherit (require a mention)',
    );
    await chooseRowOption(
      'qwenlm/qwen-code',
      'senders',
      'Inherit (allowlist only)',
    );
    await save();

    const request = onSave.mock.calls[0][1] as {
      config: Record<string, unknown>;
    };
    // A typed list survives a return to Inherit; only the two policy keys go.
    // 入力したリストは Inherit に戻しても残る。消えるのはポリシーの 2 キーだけ。
    expect(request.config['groups']).toEqual({
      '*': { senders: 'allowlist', allowedUsers: ['op'] },
      'qwenlm/qwen-code': { allowedUsers: ['alice'] },
    });
  });

  // 【補足】ここから数値範囲メッセージの検証。ディスクリプタが宣言した境界（ここでは maximum だけ）しか文言に出さないことを確認する。
  it('names only the bounds the descriptor declares in the range message', async () => {
    const maxOnly: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'concurrency',
          label: 'Concurrency',
          kind: 'number',
          maximum: 4,
        },
      ],
    };
    await renderDialog({ descriptor: maxOnly });
    await act(async () => {
      setInputValue(inputByLabel('Concurrency')!, '9');
    });
    await save();

    expect(document.body.textContent).toContain('Enter a number at most 4.');
    expect(document.body.textContent).not.toContain('greater than');
  });

  // 【補足】exclusiveMinimum と maximum の両方があれば「0 より大きく 86400000 以下」と両方を述べることを検証する。
  it('names both bounds when the descriptor declares both', async () => {
    await renderDialog({ descriptor: GITHUB_POLLING });
    await expandAdvancedSettings();
    await act(async () => {
      setInputValue(inputByLabel('Poll Interval (ms)')!, '2592000000');
    });
    await save();

    expect(document.body.textContent).toContain(
      'Enter a number greater than 0 and at most 86400000.',
    );
  });

  // 【補足】包含的な下限（minimum）は「greater than」ではなく「at least」と表現することを検証する。
  it('words an inclusive floor as "at least", not "greater than"', async () => {
    // Naming the exclusive bound here would tell the operator "greater than
    // -1" — a floor the validator does not enforce, and one that reads as if
    // -0.5 were legal.
    //
    // 日本語
    // ここで排他的な境界を述べると、オペレーターに「-1 より大きい」と伝えてしまう — バリデーターが強制しない下限であり、
    // -0.5 が許されるかのように読めてしまう。
    const inclusive: DaemonChannelTypeDescriptor = {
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
    await renderDialog({ descriptor: inclusive });
    await act(async () => {
      setInputValue(inputByLabel('Reserve')!, '-0.5');
    });
    await save();

    expect(document.body.textContent).toContain(
      'Enter a number at least 0 and at most 5000.',
    );
    expect(document.body.textContent).not.toContain('greater than');
  });

  // 【補足】exclusiveMinimum と minimum が同値（5）なら、等号が拒否されるので排他的な下限（greater than 5）を述べることを検証する。
  it('names the exclusive floor on a tie, because equality is rejected', async () => {
    // Both bounds at 5: the validator rejects 5, so "at least 5" would name a
    // floor it does not enforce — the very defect this change removes.
    //
    // 日本語
    // 両方の境界が 5: バリデーターは 5 を拒否するので、「5 以上」はバリデーターが強制しない下限を述べることになる —
    // まさにこの変更が取り除く欠陥である。
    const tie: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'reserve',
          label: 'Reserve',
          kind: 'number',
          exclusiveMinimum: 5,
          minimum: 5,
          maximum: 10,
        },
      ],
    };
    await renderDialog({ descriptor: tie });
    await act(async () => {
      setInputValue(inputByLabel('Reserve')!, '5');
    });
    await save();

    expect(document.body.textContent).toContain(
      'Enter a number greater than 5 and at most 10.',
    );
    expect(document.body.textContent).not.toContain('at least');
  });

  // 【補足】排他的な下限のほうが厳しい（5 > 2）場合は、排他的な下限を述べることを検証する。
  it('names the exclusive floor when it is stricter than the inclusive one', async () => {
    // Dropping the comparison entirely would always name the inclusive bound,
    // and here that is the weaker one: the validator rejects 5, so "at least
    // 2" would advertise a value the save refuses.
    //
    // 日本語
    // 比較を丸ごと省くと常に包含的な境界を述べることになるが、ここではそれが弱い側である:
    // バリデーターは 5 を拒否するので、「2 以上」では保存が拒否する値を宣伝してしまう。
    const weakerInclusive: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'reserve',
          label: 'Reserve',
          kind: 'number',
          exclusiveMinimum: 5,
          minimum: 2,
          maximum: 10,
        },
      ],
    };
    await renderDialog({ descriptor: weakerInclusive });
    await act(async () => {
      setInputValue(inputByLabel('Reserve')!, '3');
    });
    await save();

    expect(document.body.textContent).toContain(
      'Enter a number greater than 5 and at most 10.',
    );
    expect(document.body.textContent).not.toContain('at least');
  });

  // 【補足】包含的な下限のほうが厳密に上（2 > 0）なら、包含的な下限（at least 2）を述べることを検証する。
  it('names the inclusive floor when it is strictly above the exclusive one', async () => {
    const both: DaemonChannelTypeDescriptor = {
      type: 'example',
      displayName: 'Example',
      manageable: true,
      fields: [
        {
          key: 'reserve',
          label: 'Reserve',
          kind: 'number',
          exclusiveMinimum: 0,
          minimum: 2,
          maximum: 10,
        },
      ],
    };
    await renderDialog({ descriptor: both });
    await act(async () => {
      setInputValue(inputByLabel('Reserve')!, '1');
    });
    await save();

    expect(document.body.textContent).toContain(
      'Enter a number at least 2 and at most 10.',
    );
    expect(document.body.textContent).not.toContain('greater than');
  });
});

// 【補足】段階的開示（progressive disclosure）の検証群: めったに変えない調整項目は「詳細設定（Advanced settings）」の
// 折りたたみパネルに入れ、新規下書きでは閉じ、設定済みの値があれば自動で開き、閉じているときは設定済み件数をバッジ表示する。
// 主要なエンドポイント（Base URL 等）は常に Connection セクションに見せる。
describe('Channel editor progressive disclosure', () => {
  // 【補足】詳細設定パネルの開閉トリガー（ボタン）の取得・クリックと、保存ボタン押下のヘルパー。
  // data-state 属性は Radix Collapsible が付ける開閉状態（'open' / 'closed'）。
  function advancedTrigger(): HTMLButtonElement | undefined {
    return Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Advanced settings'),
    );
  }

  async function clickAdvancedTrigger() {
    const trigger = advancedTrigger();
    expect(trigger).toBeDefined();
    await act(async () => {
      trigger!.click();
    });
  }

  async function saveDialog() {
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });
  }

  // 【補足】ルートが 1 件も無い間は「Default Message Route」（既定ルート）を表示しないことを検証する。
  it('hides the default message route until a route exists', async () => {
    await renderDialog({ descriptor: GITLAB_ROUTING });
    await expandAdvancedSettings();

    // Record fields render a label without a control id, so assert on the
    // label text rather than fieldByLabel.
    //
    // 日本語
    // record 型フィールドはコントロール id を持たないラベルを描画するので、fieldByLabel ではなくラベル文字列で検証する。
    const labels = Array.from(document.querySelectorAll('label')).map(
      (label) => label.textContent ?? '',
    );
    expect(labels.some((text) => text.includes('Message Routes'))).toBe(true);
    expect(labels.some((text) => text.includes('Default Message Route'))).toBe(
      false,
    );
  });

  // 【補足】ルートが設定済みなら既定ルートの入力が表示されることを検証する。
  it('shows the default message route when routes are configured', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        messageRoutes: { '/qa': 'Answer questions' },
      },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITLAB_ROUTING, instance });
    await expandAdvancedSettings();

    expect(fieldByLabel('Default Message Route')).not.toBeNull();
  });

  // 【補足】新規下書きでは詳細設定が閉じており（Reason Filter はアンマウント）、件数バッジも無く、
  // 開くとフィールドが現れることを検証する。Base URL は閉じていても Connection に見えている。
  it('collapses advanced settings on a fresh draft', async () => {
    await renderDialog({ descriptor: GITHUB_CONFIGURED });

    expect(advancedTrigger()?.getAttribute('data-state')).toBe('closed');
    // The primary endpoint stays visible; only tuning collapses.
    // 主要なエンドポイントは表示されたまま。折りたたまれるのは調整項目だけ。
    expect(sectionHeadingOf(inputByLabel('Base URL'))).toBe('Connection');
    expect(fieldByLabel('Reason Filter')).toBeNull();
    // No count badge while nothing is configured (the word also occurs in
    // unrelated field copy, so scope the check to the trigger).
    //
    // 日本語
    // 何も設定されていない間は件数バッジを出さない（この単語は無関係なフィールドの文言にも現れるので、検証範囲をトリガーに限定する）。
    expect(advancedTrigger()?.textContent).not.toContain('configured');

    await clickAdvancedTrigger();
    expect(advancedTrigger()?.getAttribute('data-state')).toBe('open');
    expect(fieldByLabel('Reason Filter')).not.toBeNull();
  });

  // 【補足】詳細設定パネルのタイトルは、トリガーボタンの中の span ではなく、トリガーを包む本物の見出し（h3）であることを検証する。
  it('renders the advanced panel title as a heading outside the trigger', async () => {
    await renderDialog({ descriptor: GITHUB_CONFIGURED });

    // ARIA makes a button's descendants presentational, so the section title
    // must be a real heading wrapping the trigger, not a span inside it.
    //
    // 日本語
    // ARIA ではボタンの子孫は表示目的（presentational）扱いになるので、セクションタイトルはトリガー内の span ではなく、
    // トリガーを包む本物の見出しでなければならない。
    const heading = Array.from(document.querySelectorAll('h3')).find((h) =>
      h.textContent?.includes('Advanced settings'),
    );
    expect(heading).toBeDefined();
    const trigger = advancedTrigger();
    expect(trigger?.tagName).toBe('BUTTON');
    expect(heading!.contains(trigger!)).toBe(true);
  });

  // 【補足】設定済みの詳細値（reasonFilter と instructions の 2 件）があればパネルが自動で開き、
  // 閉じると「2 configured」のバッジが出ることを検証する。
  it('opens advanced settings for configured values and badges the count when collapsed', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...GITHUB_CONFIGURED,
      fields: [
        ...GITHUB_CONFIGURED.fields,
        {
          key: 'instructions',
          label: 'Instructions',
          kind: 'string',
          multiline: true,
        },
      ],
    };
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'open',
        reasonFilter: ['mention'],
        instructions: 'Review carefully',
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor, instance });

    expect(advancedTrigger()?.getAttribute('data-state')).toBe('open');
    expect(fieldByLabel('Instructions')).toHaveProperty(
      'value',
      'Review carefully',
    );

    await clickAdvancedTrigger();
    expect(advancedTrigger()?.getAttribute('data-state')).toBe('closed');
    expect(advancedTrigger()?.textContent).toContain('2 configured');
  });

  // 【補足】保存済みの boolean（multiSession: true）も「設定済み」とみなしてパネルを自動で開くことを検証する。
  it('opens advanced settings for a stored boolean value', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...GITHUB_CONFIGURED,
      fields: [
        ...GITHUB_CONFIGURED.fields,
        { key: 'multiSession', label: 'Named Sessions', kind: 'boolean' },
      ],
    };
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: { type: 'github', groupPolicy: 'open', multiSession: true },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor, instance });

    // Pins the boolean arm of the configured predicate: without it the
    // stored value would open collapsed out of sight.
    //
    // 日本語
    // 「設定済み」判定の boolean 分岐を固定する: それが無いと、保存済みの値が折りたたまれて見えないまま開いてしまう。
    expect(advancedTrigger()?.getAttribute('data-state')).toBe('open');
  });

  // 【補足】保存済みの record（messageRoutes）も「設定済み」とみなしてパネルを自動で開くことを検証する。
  it('opens advanced settings for stored message routes', async () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'gitlab-bot',
      config: {
        type: 'gitlab',
        messageRoutes: { '/qa': 'Answer questions' },
      },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor: GITLAB_ROUTING, instance });

    // Pins the record arm of the configured predicate, without the tolerant
    // expand helper so the auto-open itself is what passes the test.
    //
    // 日本語
    // 「設定済み」判定の record 分岐を固定する。寛容な展開ヘルパーを使わないので、自動で開くこと自体がテストの合否を決める。
    expect(advancedTrigger()?.getAttribute('data-state')).toBe('open');
  });

  // 【補足】閉じたパネル内のフィールドに検証エラーがある状態で保存すると、パネルを強制的に開き、
  // エラーのある入力そのものを scrollIntoView で画面中央に表示し、保存は行わないことを検証する。
  it('forces advanced settings open and scrolls the erroring field into view', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...GITHUB_CONFIGURED,
      fields: [
        ...GITHUB_CONFIGURED.fields,
        {
          key: 'pollInterval',
          label: 'Poll Interval (ms)',
          kind: 'number',
          exclusiveMinimum: 0,
          maximum: 86_400_000,
        },
      ],
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    // jsdom has no scrollIntoView; stub it so the scroll is observable.
    // jsdom には scrollIntoView が無いので、スクロールを観測できるようスタブに差し替える。
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      await renderDialog({ descriptor, onSave });
      await expandAdvancedSettings();
      await act(async () => {
        setInputValue(inputByLabel('Poll Interval (ms)')!, '2592000000');
      });
      await clickAdvancedTrigger();
      expect(advancedTrigger()?.getAttribute('data-state')).toBe('closed');

      await saveDialog();

      expect(advancedTrigger()?.getAttribute('data-state')).toBe('open');
      expect(document.body.textContent).toContain(
        'Enter a number greater than 0 and at most 86400000.',
      );
      expect(onSave).not.toHaveBeenCalled();
      // Opening the panel is not enough: the error must be brought into
      // view, on the erroring control itself.
      //
      // 日本語
      // パネルを開くだけでは不十分: エラーを、エラーのあるコントロールそのものの上で、画面内に表示しなければならない。
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
      expect(scrollIntoView.mock.instances[0]).toBe(
        inputByLabel('Poll Interval (ms)'),
      );
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  // 【補足】詳細設定パネルを閉じたまま（フィールドがアンマウントされた状態で）保存しても、値が変わらず保存されることを検証する。
  it('saves collapsed advanced values unchanged', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...GITHUB_CONFIGURED,
      fields: [
        ...GITHUB_CONFIGURED.fields,
        {
          key: 'instructions',
          label: 'Instructions',
          kind: 'string',
          multiline: true,
        },
      ],
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'open',
        reasonFilter: ['mention', 'comment'],
        instructions: 'Review carefully',
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({ descriptor, instance, onSave });
    await clickAdvancedTrigger();
    expect(advancedTrigger()?.getAttribute('data-state')).toBe('closed');

    await saveDialog();

    expect(onSave).toHaveBeenCalledWith(
      'github-bot',
      expect.objectContaining({
        config: expect.objectContaining({
          reasonFilter: ['mention', 'comment'],
          instructions: 'Review carefully',
        }),
      }),
    );
  });

  // 【補足】WeCom の WebSocket URL / Base URL（トークンの送信先を決めるエンドポイント）は Connection に残り、
  // ポーリング間隔だけが詳細設定へ移ることを検証する。
  it('keeps primary endpoints in Connection while tuning moves to advanced', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      type: 'wecom',
      displayName: 'WeCom',
      manageable: true,
      fields: [
        { key: 'botId', label: 'Bot ID', kind: 'string', required: true },
        { key: 'wsUrl', label: 'WebSocket URL', kind: 'string' },
        { key: 'baseUrl', label: 'Base URL', kind: 'string' },
        {
          key: 'pollInterval',
          label: 'Poll Interval (ms)',
          kind: 'number',
          exclusiveMinimum: 0,
        },
      ],
    };
    await renderDialog({ descriptor });
    await expandAdvancedSettings();

    // Both endpoints decide where a token is sent, so a fresh draft must
    // show them; only genuine tuning collapses.
    //
    // 日本語
    // どちらのエンドポイントもトークンの送信先を決めるので、新規下書きでも表示しなければならない。折りたたむのは本当の調整項目だけ。
    expect(sectionHeadingOf(fieldByLabel('WebSocket URL'))).toBe('Connection');
    expect(sectionHeadingOf(fieldByLabel('Base URL'))).toBe('Connection');
    const panel = fieldByLabel('Poll Interval (ms)')?.closest(
      '[data-slot="collapsible"]',
    );
    expect(panel?.textContent).toContain('Advanced settings');
  });

  // 【補足】詳細設定パネルと件数バッジ（「已配置 2 项」）が zh-CN で訳されることを検証する。
  it('localizes the advanced panel and its count badge for zh-CN', async () => {
    const descriptor: DaemonChannelTypeDescriptor = {
      ...GITHUB_CONFIGURED,
      fields: [
        ...GITHUB_CONFIGURED.fields,
        {
          key: 'instructions',
          label: 'Instructions',
          kind: 'string',
          multiline: true,
        },
      ],
    };
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'github-bot',
      config: {
        type: 'github',
        groupPolicy: 'open',
        reasonFilter: ['mention'],
        instructions: 'Review carefully',
      },
      secrets: { token: { present: true, source: 'literal' } },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    await renderDialog({
      descriptor,
      instance,
      language: 'zh-CN',
    });

    const trigger = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('高级设置'),
    );
    expect(trigger).toBeDefined();
    expect(trigger?.getAttribute('data-state')).toBe('open');
    await act(async () => {
      trigger!.click();
    });
    expect(trigger?.textContent).toContain('已配置 2 项');
  });
});

// 【補足】GitHub のリポジトリイベントフィルター（repoFilterMode: off / allowlist / blocklist と repoFilter のリスト）の検証群。
// モードが off の間はリスト入力を隠し、有効なモードでは owner/repo 形式に正規化して保存する。
describe('GitHub repository event filter', () => {
  // Same field keys as the real descriptor; labels intentionally differ from
  // the i18n values so a missing FIELD_LABEL_KEYS entry surfaces the
  // untranslated descriptor fallback instead of passing the assertions.
  //
  // 日本語
  // フィールドキーは実際のディスクリプタと同じ。ラベルは意図的に i18n の訳語と異ならせてあり、
  // FIELD_LABEL_KEYS のエントリが欠けた場合は、検証が通ってしまうのではなく未翻訳のディスクリプタ文字列が表示される。
  const GITHUB_REPO_FILTER: DaemonChannelTypeDescriptor = {
    ...GITHUB_LOCAL_GH,
    fields: [
      ...GITHUB_LOCAL_GH.fields,
      {
        key: 'repoFilterMode',
        label: 'Repo filter mode (descriptor)',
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
        label: 'Repo filter list (descriptor)',
        kind: 'string-list',
      },
    ],
  };

  // 【補足】ローカル gh 認証の既存 GitHub インスタンス（トークン入力不要にしてフィルター部分に集中するため）。
  const FILTER_INSTANCE: DaemonChannelInstanceSnapshot = {
    name: 'github-bot',
    config: { type: 'github', useLocalGh: true },
    secrets: {},
    startsWithServe: false,
    runtime: { state: 'stopped' },
  };

  async function saveDialog() {
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });
  }

  // 【補足】既定は Off で、対象リポジトリの入力は隠れていることを検証する。
  it('defaults to Off and hides the repository list', async () => {
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: FILTER_INSTANCE,
    });

    expect(fieldByLabel('Repository Filter')).not.toBeNull();
    expect(inputByLabel('Filtered Repositories')).toBeNull();
  });

  // 【補足】フィルターのラベルと選択肢が zh-CN で表示され、ブラックリストを選ぶとリスト入力が出ることを検証する。
  it('renders the Chinese labels', async () => {
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: FILTER_INSTANCE,
      language: 'zh-CN',
    });

    expect(fieldByLabel('按仓库过滤')).not.toBeNull();
    await selectOption('按仓库过滤', '黑名单 — 除列出的仓库以外');
    expect(inputByLabel('过滤的仓库')).not.toBeNull();
  });

  // 【補足】有効なモード（blocklist）でリストが現れ、PR の URL や重複を含む入力が owner/repo 形式（小文字・重複除去）に
  // 正規化されて保存されることを検証する。
  it('reveals the list for an active mode and saves normalized repositories', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: FILTER_INSTANCE,
      onSave,
    });

    await selectOption(
      'Repository Filter',
      'Blocklist — all except listed repositories',
    );
    const input = inputByLabel('Filtered Repositories');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, 'https://github.com/Octo/Repo/pull/123, octo/repo');
    });
    await saveDialog();

    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0]![1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['repoFilterMode']).toBe('blocklist');
    expect(request.config['repoFilter']).toEqual(['octo/repo']);
  });

  // 【補足】有効なモードでリストが空なら保存を拒否してエラーを出し、Off に戻すとエラーが消える。
  // さらに再度有効にしてもエラーが復活しない（モード切替で表示エラーを再計算している）ことを検証する。
  it('blocks an active mode with an empty list and retires the error on Off', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: FILTER_INSTANCE,
      onSave,
    });

    await selectOption(
      'Repository Filter',
      'Allowlist — only listed repositories',
    );
    await saveDialog();

    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'List at least one repository, or set Repository Filter to Off.',
    );

    await selectOption('Repository Filter', 'Off — all repositories');
    expect(document.body.textContent).not.toContain(
      'List at least one repository, or set Repository Filter to Off.',
    );
    expect(inputByLabel('Filtered Repositories')).toBeNull();

    // The discriminating half: while Off the field is unmounted, so the
    // assertion above cannot see a stale error. Switching back remounts it —
    // the message must stay retired, which only happens if the mode switch
    // re-derived the shown errors instead of leaving them in the map.
    //
    // 日本語
    // 判別力のある後半: Off の間はフィールドがアンマウントされているので、上の検証では古いエラーが見えない。
    // 元に戻すと再マウントされる — メッセージは消えたままでなければならず、それはモード切替が表示中のエラーを
    // マップに残したままにせず再計算した場合にだけ成り立つ。
    await selectOption(
      'Repository Filter',
      'Allowlist — only listed repositories',
    );
    expect(inputByLabel('Filtered Repositories')).not.toBeNull();
    expect(document.body.textContent).not.toContain(
      'List at least one repository, or set Repository Filter to Off.',
    );
    await selectOption('Repository Filter', 'Off — all repositories');

    await saveDialog();
    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0]![1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['repoFilterMode']).toBe('off');
  });

  // 【補足】空リストのエラー表示後、有効な項目を入力すると保存しなくてもエラーが消えることを検証する。
  it('retires the shown error when a valid entry is typed, without saving', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: FILTER_INSTANCE,
      onSave,
    });

    await selectOption(
      'Repository Filter',
      'Allowlist — only listed repositories',
    );
    await saveDialog();
    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'List at least one repository, or set Repository Filter to Off.',
    );

    await act(async () => {
      setInputValue(inputByLabel('Filtered Repositories')!, 'octo/repo');
    });
    expect(document.body.textContent).not.toContain(
      'List at least one repository, or set Repository Filter to Off.',
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  // 【補足】形式エラー（owner/repo でない）の表示後、正しい値に直すと保存しなくてもエラーが消えることを検証する。
  it('retires the format error when the entry is corrected, without saving', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: FILTER_INSTANCE,
      onSave,
    });

    await selectOption(
      'Repository Filter',
      'Blocklist — all except listed repositories',
    );
    await act(async () => {
      setInputValue(inputByLabel('Filtered Repositories')!, 'not-a-repo');
    });
    await saveDialog();
    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'Enter each repository as owner/repo.',
    );

    await act(async () => {
      setInputValue(inputByLabel('Filtered Repositories')!, 'octo/repo');
    });
    expect(document.body.textContent).not.toContain(
      'Enter each repository as owner/repo.',
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  // 【補足】有効なモードで保存済みのインスタンスを開くとリストが表示され、保存すると両キーが再送されることを検証する。
  it('opens on a stored active mode with its list and re-saves both keys', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: {
        ...FILTER_INSTANCE,
        config: {
          ...FILTER_INSTANCE.config,
          repoFilterMode: 'blocklist',
          repoFilter: ['octo/repo'],
        },
      },
      onSave,
    });

    const input = inputByLabel('Filtered Repositories');
    expect(input).not.toBeNull();
    expect(input).toHaveProperty('value', 'octo/repo');

    await saveDialog();
    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0]![1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['repoFilterMode']).toBe('blocklist');
    expect(request.config['repoFilter']).toEqual(['octo/repo']);
  });

  // 【補足】Off にするとリスト入力は隠れるが、値は保持され、再び有効にすると元の値で復元されることを検証する。
  it('hides the list while Off and restores it on re-enable', async () => {
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: {
        ...FILTER_INSTANCE,
        config: {
          ...FILTER_INSTANCE.config,
          repoFilterMode: 'blocklist',
          repoFilter: ['octo/repo'],
        },
      },
    });

    expect(inputByLabel('Filtered Repositories')).toHaveProperty(
      'value',
      'octo/repo',
    );

    await selectOption('Repository Filter', 'Off — all repositories');
    expect(inputByLabel('Filtered Repositories')).toBeNull();

    await selectOption(
      'Repository Filter',
      'Blocklist — all except listed repositories',
    );
    expect(inputByLabel('Filtered Repositories')).toHaveProperty(
      'value',
      'octo/repo',
    );
  });

  // 【補足】正規化しても owner/repo にならない項目は保存を拒否し、形式エラーを出すことを検証する。
  it('rejects entries that are not owner/repo after normalization', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: FILTER_INSTANCE,
      onSave,
    });

    await selectOption(
      'Repository Filter',
      'Blocklist — all except listed repositories',
    );
    await act(async () => {
      setInputValue(inputByLabel('Filtered Repositories')!, 'not-a-repo');
    });
    await saveDialog();

    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'Enter each repository as owner/repo.',
    );
  });

  // 【補足】モードが off の間「待機中（parked）」の保存済みリストは、正規化せず保存時のままの文字列（大文字含む）で再送されることを検証する。
  it('keeps a parked list exactly as stored while the mode is off', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: GITHUB_REPO_FILTER,
      instance: {
        ...FILTER_INSTANCE,
        config: {
          ...FILTER_INSTANCE.config,
          repoFilterMode: 'off',
          repoFilter: ['Owner/Parked'],
        },
      },
      onSave,
    });

    await saveDialog();

    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0]![1] as {
      config: Record<string, unknown>;
    };
    expect(request.config['repoFilterMode']).toBe('off');
    expect(request.config['repoFilter']).toEqual(['Owner/Parked']);
  });
});

// 【補足】WeChat（weixin）チャネルのログインパネル（WeixinLoginPanel）の組み込みを検証する群。
// WeChat の資格情報は QR ログインで得るため、トークン入力欄は出さず、ホストが weixinLogin API を渡したときだけパネルを出す。
describe('ChannelEditorDialog WeChat login', () => {
  // Mirrors the weixin plugin's management fields plus the shared controls the
  // registry appends. Hand-built because @qwen-code/channel-weixin is not a
  // web-shell devDependency; channel-editor-parity.test.ts owns the drift check
  // for the platform it can import.
  //
  // 日本語
  // weixin プラグインの管理用フィールドに、レジストリが追加する共通の操作部品を加えたものを再現している。
  // @qwen-code/channel-weixin は web-shell の devDependency ではないため手作りしている。
  // インポートできるプラットフォームについては channel-editor-parity.test.ts がずれの検査を担当する。
  const WEIXIN: DaemonChannelTypeDescriptor = {
    type: 'weixin',
    displayName: 'WeChat',
    manageable: true,
    fields: [
      {
        key: 'groupPolicy',
        label: 'Group Policy',
        kind: 'enum',
        required: true,
        default: 'disabled',
        options: [{ value: 'disabled', label: 'Disabled' }],
      },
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
      { key: 'allowedUsers', label: 'Allowed Users', kind: 'string-list' },
    ],
  };

  // 【補足】WeChat ログイン API のモック（status / start / poll / cancel / revoke）。status は「未ログイン」を返す。
  function loginApi() {
    return {
      status: vi.fn().mockResolvedValue({ enabled: true, configured: false }),
      start: vi.fn(),
      poll: vi.fn(),
      cancel: vi.fn(),
      revoke: vi.fn(),
    };
  }

  async function saveDialog() {
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save?.click();
    });
  }

  // 【補足】WeChat チャネルではログインパネルが描画され、status を問い合わせて「Not logged in」を表示することを検証する。
  it('renders the login panel for a WeChat channel', async () => {
    const api = loginApi();
    await renderDialog({ descriptor: WEIXIN, weixinLogin: api });

    expect(api.status).toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="weixin-login-panel"]'),
    ).not.toBeNull();
    expect(document.body.textContent).toContain('Not logged in');
  });

  // 【補足】他のプラットフォーム（DingTalk）では API を渡してもパネルを出さず、status も呼ばないことを検証する。
  it('does not render the panel for other platforms', async () => {
    const api = loginApi();
    await renderDialog({ descriptor: DINGTALK, weixinLogin: api });

    expect(api.status).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="weixin-login-panel"]'),
    ).toBeNull();
  });

  // 【補足】WeChat の「Credentials」見出しはパネル自身のものだけで、フィールドループ側が 2 つ目を出さないことを検証する。
  it('renders exactly one credentials heading for WeChat', async () => {
    // The panel brings its own "Credentials" section. The field loop must not
    // add a second one: groupPolicy/privatePolicy/allowedUsers are shared
    // access fields and baseUrl is a connection field, so the loop's
    // credentials section has no fields and does not render.
    //
    // 日本語
    // パネルは独自の「Credentials」セクションを持ち込む。フィールドループが 2 つ目を足してはならない:
    // groupPolicy/privatePolicy/allowedUsers は共通のアクセス系フィールド、baseUrl は接続系フィールドなので、
    // ループ側の資格情報セクションにはフィールドが無く、描画されない。
    await renderDialog({ descriptor: WEIXIN, weixinLogin: loginApi() });

    const headings = Array.from(document.querySelectorAll('h3')).filter(
      (heading) => heading.textContent?.trim() === 'Credentials',
    );
    expect(headings).toHaveLength(1);
  });

  // 【補足】ホストがログイン API を渡さなければパネルを出さないことを検証する。
  it('omits the panel when the host supplies no login API', async () => {
    await renderDialog({ descriptor: WEIXIN });

    expect(
      document.querySelector('[data-testid="weixin-login-panel"]'),
    ).toBeNull();
  });

  // 【補足】トークンは QR ログインで得るため、パスワード入力やトークン/シークレットのラベルが無いことを検証する。
  it('renders no credential input, because the token comes from QR login', async () => {
    await renderDialog({ descriptor: WEIXIN, weixinLogin: loginApi() });

    expect(document.querySelector('input[type="password"]')).toBeNull();
    const labels = Array.from(document.querySelectorAll('label')).map(
      (label) => label.textContent ?? '',
    );
    expect(labels.some((text) => /token|secret/i.test(text))).toBe(false);
  });

  // 【補足】未ログインでもチャネル設定は保存できる（ログイン状態は設定保存の条件ではない）ことを検証する。
  it('saves a WeChat channel while logged out', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: WEIXIN,
      weixinLogin: loginApi(),
      onSave,
    });

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'my-weixin');
    });
    await saveDialog();

    expect(onSave).toHaveBeenCalledTimes(1);
    const [name, request] = onSave.mock.calls[0] as [
      string,
      { config: Record<string, unknown> },
    ];
    expect(name).toBe('my-weixin');
    expect(request.config['type']).toBe('weixin');
    // Login state must not gate configuration: the credential is independent.
    // ログイン状態で設定をゲートしてはならない: 資格情報は独立している。
    expect(request.config['groupPolicy']).toBe('disabled');
  });

  // 【補足】WeChat のラベル・ログイン関連文言が zh-CN で訳され、英語のディスクリプタラベルが漏れないことを検証する。
  it('localizes the WeChat field labels in zh-CN', async () => {
    await renderDialog({
      descriptor: WEIXIN,
      weixinLogin: loginApi(),
      language: 'zh-CN',
    });

    expect(document.body.textContent).toContain('未登录');
    expect(document.body.textContent).toContain('扫码登录');
    const labels = Array.from(document.querySelectorAll('label')).map(
      (label) => label.textContent ?? '',
    );
    expect(labels.some((text) => text.includes('群聊策略'))).toBe(true);
    // Descriptor labels are English, so a missing i18n key would surface them.
    // ディスクリプタのラベルは英語なので、i18n キーが欠けていればそれが表示されてしまう。
    expect(labels.some((text) => text.includes('Group Policy'))).toBe(false);
  });

  // 【補足】WeChat の許可リスト欄が「任意（空でよい）」であり、ペアリングの保留中要求を案内し、
  // WeChat のユーザー ID の形（oAbCd…@im.wechat）を示すことを英語/中国語で検証する（%s はパラメータの言語に置換される）。
  it.each(['en', 'zh-CN'] as const)(
    'tells the operator the allowlist is optional and wants a platform id in %s',
    async (language) => {
      // The shared copy says "stable user IDs", which reads as a WeChat handle
      // and yields a silently inert entry. The platform override must say the
      // field can stay empty, name the pairing block, and show the id shape.
      //
      // 日本語
      // 共通の文言は「stable user IDs（安定したユーザー ID）」と言っており、WeChat のアカウント名と読まれて
      // 黙って効かないエントリを生む。プラットフォーム別の上書きは、欄を空のままにしてよいこと、ペアリングの
      // ブロックの名前、そして ID の形を示さなければならない。
      await renderDialog({
        descriptor: WEIXIN,
        weixinLogin: loginApi(),
        language,
      });

      const text = document.body.textContent ?? '';
      if (language === 'zh-CN') {
        expect(text).toContain('预先放行的用户（可留空）');
        expect(text).toContain('建议留空');
        expect(text).toContain('待处理的配对请求');
        expect(text).toContain('填微信号或昵称不会生效');
      } else {
        expect(text).toContain('Pre-approved users (optional)');
        expect(text).toContain('Leave empty');
        expect(text).toContain('Pending requests');
        expect(text).toContain('A WeChat name or handle does not match');
      }
      // Both locales show the id shape, and neither falls back to the shared
      // wording that caused the confusion.
      //
      // 日本語
      // どちらのロケールも ID の形を示し、混乱の原因になった共通の言い回しへフォールバックしない。
      expect(text).toContain('oAbCd…@im.wechat');
      expect(text).not.toContain('Comma-separated stable user IDs');
      expect(text).not.toContain('用英文逗号分隔稳定用户 ID');

      const input = inputByLabel(
        language === 'zh-CN' ? '预先放行的用户' : 'Pre-approved users',
      );
      expect(input?.getAttribute('placeholder')).toBe('oAbCd…@im.wechat');
    },
  );
});

/**
 * Email's access shape as the daemon ships it: the plugin declares
 * `privatePolicy` without `pairing`, and the registry injects `groupPolicy`
 * because the plugin does not declare it. The adapter builds every envelope
 * with `isGroup: false`, so the injected group controls must not reach the
 * operator.
 *
 * The credential labels are deliberately the raw config keys and the
 * descriptions are deliberately not the final copy. `fieldLabel` and
 * `fieldDescription` fall back to the descriptor, so a fixture carrying the
 * finished English text would pass with the whole i18n layer deleted. The real
 * plugin's own labels are pinned at the producer, by
 * `packages/cli/src/commands/channel/email-baseline.test.ts`.
 *
 * 日本語
 * デーモンが出荷する Email のアクセス設定の形: プラグインは `pairing` を含まない `privatePolicy` を宣言し、
 * プラグインが `groupPolicy` を宣言していないのでレジストリがそれを注入する。アダプターはすべてのエンベロープを
 * `isGroup: false` で組み立てるので、注入されたグループ用の操作部品をオペレーターに見せてはならない。
 *
 * 資格情報のラベルは意図的に生の設定キーにしてあり、説明文も意図的に最終的な文言にしていない。
 * `fieldLabel` と `fieldDescription` はディスクリプタにフォールバックするので、完成した英語の文言を持つ
 * フィクスチャだと、i18n 層をまるごと削除しても通ってしまう。実際のプラグイン自身のラベルは、生成側の
 * `packages/cli/src/commands/channel/email-baseline.test.ts` で固定されている。
 *
 * 【補足】Email は DM（個別メール）専用チャネルなので、グループ系の UI が出ないことが以下のテストの主眼。
 */
const EMAIL: DaemonChannelTypeDescriptor = {
  type: 'email',
  displayName: 'Email',
  manageable: true,
  fields: [
    { key: 'address', label: 'address', kind: 'string', required: true },
    { key: 'imapHost', label: 'imapHost', kind: 'string', required: true },
    {
      key: 'imapPassword',
      label: 'imapPassword',
      kind: 'secret',
      required: true,
    },
    {
      key: 'smtpPassword',
      label: 'smtpPassword',
      kind: 'secret',
      required: true,
    },
    {
      key: 'imapSecure',
      label: 'IMAP Implicit TLS',
      kind: 'boolean',
      default: 'true',
      description: 'Descriptor description',
    },
    {
      key: 'proactiveRecipients',
      label: 'Proactive Recipients',
      kind: 'string-list',
      description: 'Descriptor description',
    },
    // The rest of the plugin's field table, so the locale sweep below renders
    // every key FIELD_LABEL_KEYS.email maps rather than only the six the
    // targeted assertions name.
    //
    // 日本語
    // プラグインのフィールド表の残り。これにより下のロケール一括検査は、個別の検証が名指しする 6 つだけでなく、
    // FIELD_LABEL_KEYS.email が対応付けるすべてのキーを描画する。
    { key: 'imapUser', label: 'imapUser', kind: 'string', required: true },
    { key: 'smtpHost', label: 'smtpHost', kind: 'string', required: true },
    { key: 'smtpUser', label: 'smtpUser', kind: 'string', required: true },
    { key: 'folder', label: 'IMAP Folder', kind: 'string', default: 'INBOX' },
    {
      key: 'imapPort',
      label: 'IMAP Port',
      kind: 'number',
      exclusiveMinimum: 0,
    },
    {
      key: 'smtpPort',
      label: 'SMTP Port',
      kind: 'number',
      exclusiveMinimum: 0,
    },
    {
      key: 'smtpSecure',
      label: 'SMTP Implicit TLS',
      kind: 'boolean',
      default: 'true',
      description: 'Descriptor description',
    },
    {
      key: 'pollInterval',
      label: 'Poll Interval (ms)',
      kind: 'number',
      exclusiveMinimum: 0,
      default: '60000',
    },
    {
      key: 'maxMessageBytes',
      label: 'Message Size Limit (bytes)',
      kind: 'number',
      exclusiveMinimum: 0,
    },
    {
      key: 'maxAttachmentBytes',
      label: 'Attachment Size Limit (bytes)',
      kind: 'number',
      exclusiveMinimum: 0,
    },
    {
      key: 'maxTextLength',
      label: 'Text Character Limit',
      kind: 'number',
      exclusiveMinimum: 0,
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
    { key: 'allowedUsers', label: 'Allowed Users', kind: 'string-list' },
    { key: 'operators', label: 'Session Operators', kind: 'string-list' },
  ],
};

// Derive the checked field keys from the REAL plugin descriptor (not a hand
// copy) so a newly declared Email field cannot silently escape the sweep.
// privatePolicy uses the shared label; allowedUsers/operators are shared keys
// that Email overrides with address-specific copy.
//
// 日本語
// 検査するフィールドキーは（手書きのコピーではなく）本物のプラグインのディスクリプタから導出する。
// そうすれば新たに宣言された Email フィールドが黙って一括検査から漏れることはない。
// privatePolicy は共通ラベルを使い、allowedUsers/operators は Email がアドレス向けの文言で上書きする共通キーである。
// 【補足】emailPlugin は @qwen-code/channel-email パッケージから import した本物のプラグイン定義。
const EMAIL_MAPPED_FIELDS = [
  ...(emailPlugin.management?.fields ?? [])
    .map((f) => f.key)
    .filter((k) => k !== 'privatePolicy'),
  'allowedUsers',
  'operators',
];
// 【補足】Email の既存インスタンス。2 つのパスワードは環境変数に保存済み（値はブラウザに来ない）。
const EMAIL_INSTANCE: DaemonChannelInstanceSnapshot = {
  name: 'agent-mail',
  config: {
    type: 'email',
    address: 'agent@example.com',
    imapHost: 'imap.example.com',
    imapUser: 'agent@example.com',
    smtpHost: 'smtp.example.com',
    smtpUser: 'agent@example.com',
    privatePolicy: 'allowlist',
  },
  secrets: {
    imapPassword: { present: true, source: 'environment' },
    smtpPassword: { present: true, source: 'environment' },
  },
  startsWithServe: false,
  runtime: { state: 'stopped' },
};

// 【補足】Email チャネルエディタの検証群: 生の設定キーではなく読みやすいラベル（英語/中国語）、セクション配置、
// グループ系 UI の非表示、DM ポリシーの選択肢（pairing を含まない 3 種）、保存リクエストの形を確認する。
describe('Email channel editor', () => {
  function labelTexts(): string[] {
    return Array.from(document.querySelectorAll('label')).map(
      (label) => label.textContent ?? '',
    );
  }

  // 【補足】英語 UI で、生のキー（address / imapHost 等）ではなく読みやすいラベルが出て、説明文も i18n の文言であることを検証する。
  it('renders readable English labels instead of raw config keys', async () => {
    await renderDialog({ descriptor: EMAIL, instance: EMAIL_INSTANCE });

    const labels = labelTexts();
    expect(labels.some((t) => t.includes('Mailbox Address'))).toBe(true);
    expect(labels.some((t) => t.includes('IMAP Host'))).toBe(true);
    expect(labels.some((t) => t.includes('IMAP Password'))).toBe(true);
    expect(labels.some((t) => t.includes('SMTP Password'))).toBe(true);
    // The descriptor used to carry `label: key` for all seven required fields.
    // Exact match on the star-stripped label: a raw fallback renders exactly the
    // key, while a legitimate label like "Allowed email addresses" merely
    // contains "address" as a substring and must not trip the guard.
    //
    // 日本語
    // ディスクリプタはかつて 7 つの必須フィールドすべてに `label: key` を持っていた。
    // 末尾の星印を除いたラベルで完全一致を見る: 生のフォールバックはキーそのものを描画するが、
    // "Allowed email addresses" のような正当なラベルは "address" を部分文字列として含むだけなので、このガードに引っかかってはならない。
    const normalized = labels.map((t) => t.replace(/\*+$/, '').trim());
    for (const raw of [
      'address',
      'imapHost',
      'imapUser',
      'smtpHost',
      'smtpUser',
      'imapPassword',
      'smtpPassword',
    ]) {
      expect(normalized).not.toContain(raw);
    }
    expect(document.body.textContent ?? '').not.toContain(
      'Descriptor description',
    );
    expect(descriptionOf(fieldByLabel('IMAP Implicit TLS'))).toContain(
      'STARTTLS is mandatory',
    );
    expect(descriptionOf(fieldByLabel('Proactive Recipients'))).toContain(
      'Empty disables proactive email',
    );
  });

  // 【補足】上と同じ内容を zh-CN で検証する（ラベルと説明文の中国語訳）。
  it('renders readable zh-CN labels instead of raw config keys', async () => {
    await renderDialog({
      descriptor: EMAIL,
      instance: EMAIL_INSTANCE,
      language: 'zh-CN',
    });

    const labels = labelTexts();
    expect(labels.some((t) => t.includes('邮箱地址'))).toBe(true);
    expect(labels.some((t) => t.includes('IMAP 服务器'))).toBe(true);
    expect(labels.some((t) => t.includes('IMAP 密码'))).toBe(true);
    expect(labels.some((t) => t.includes('SMTP 密码'))).toBe(true);
    const normalized = labels.map((t) => t.replace(/\*+$/, '').trim());
    for (const raw of [
      'address',
      'imapHost',
      'imapUser',
      'smtpHost',
      'smtpUser',
      'imapPassword',
      'smtpPassword',
    ]) {
      expect(normalized).not.toContain(raw);
    }
    // getTranslator resolves messages[key] ?? EN[key] ?? key, so a zh-CN gap
    // renders the ENGLISH copy, not the descriptor. These per-locale label and
    // description assertions are therefore what pin the translation; the
    // both-locale sweep below cannot see a single-locale gap.
    //
    // 日本語
    // getTranslator は messages[key] ?? EN[key] ?? key で解決するので、zh-CN の欠落はディスクリプタではなく「英語」の文言を描画する。
    // したがって訳を固定しているのはこのロケール別のラベル・説明の検証であり、下の両ロケール一括検査では片方のロケールだけの欠落は見えない。
    expect(document.body.textContent ?? '').not.toContain(
      'Descriptor description',
    );
    expect(descriptionOf(fieldByLabel('IMAP 隐式 TLS'))).toContain(
      '关闭后必须使用 STARTTLS',
    );
    expect(descriptionOf(fieldByLabel('SMTP 隐式 TLS'))).toContain(
      '关闭后必须使用 STARTTLS',
    );
    expect(descriptionOf(fieldByLabel('主动投递收件人'))).toContain(
      '留空则禁用主动投递邮件',
    );
    expect(descriptionOf(fieldByLabel('允许的邮箱地址'))).toContain(
      '裸邮箱地址',
    );
  });

  // 【補足】本物のプラグインが宣言する全フィールドについて、両ロケールでラベルが訳語辞書の値どおりに
  // 正しいフィールドへ対応付けられて描画されることを網羅的に検査する（キーの入れ違いも検知する）。
  it('renders every mapped Email label from the catalog in both locales', async () => {
    // This sweep catches a key missing from BOTH locale maps: getTranslator
    // falls back to EN before it returns the raw key, so a single-locale gap
    // renders English and stays green here — the targeted per-locale
    // assertions above pin each language. What this adds is the both-missing
    // case across the WHOLE map, where the operator would see the raw catalog
    // key as the field's label.
    // The fixture must carry every field the real plugin declares, so a new
    // plugin field cannot escape the sweep by being absent from the fixture.
    //
    // 日本語
    // この一括検査は「両方の」ロケール辞書から欠けたキーを捕まえる: getTranslator は生のキーを返す前に EN へフォールバックするので、
    // 片方のロケールだけの欠落は英語で描画されてここでは通ってしまう — 各言語は上のロケール別の検証が固定している。
    // ここで追加されるのは、辞書「全体」にわたる両方欠落のケースで、その場合オペレーターはフィールドのラベルとして生のカタログキーを目にする。
    // フィクスチャは本物のプラグインが宣言するすべてのフィールドを持たなければならない。そうすれば新しいプラグインフィールドが
    // フィクスチャに無いことで一括検査を逃れることはない。
    for (const key of emailPlugin.management?.fields ?? []) {
      expect(EMAIL.fields.some((f) => f.key === key.key)).toBe(true);
    }
    for (const [language, advancedLabel] of [
      ['en', 'Advanced settings'],
      ['zh-CN', '高级设置'],
    ] as const) {
      await renderDialog({
        descriptor: EMAIL,
        instance: EMAIL_INSTANCE,
        language,
      });
      await expandAdvancedSettings(advancedLabel);

      const labels = labelTexts();
      expect(
        labels.filter((text) => text.includes('channels.editor.field.')),
      ).toEqual([]);
      // Guard against a vacuous sweep: the fields must actually have rendered.
      // 空振りの一括検査を防ぐ: フィールドが実際に描画されていなければならない。
      expect(labels.length).toBeGreaterThan(15);

      // Per-key, per-locale: the catalog must actually contain the key (a
      // single-locale gap falls back to EN, which the raw-key sweep above
      // cannot see), and the rendered label must be that catalog value. This
      // is what pins each translation rather than only the both-missing case.
      //
      // 日本語
      // キーごと・ロケールごと: カタログは実際にそのキーを含まなければならず（片方のロケールの欠落は EN にフォールバックし、
      // 上の生キー検査では見えない）、描画されたラベルはそのカタログ値でなければならない。
      // これが両方欠落のケースだけでなく、各訳を固定する部分である。
      const t = getTranslator(language);
      const en = getTranslator('en');
      // Pin the field->label ASSOCIATION, not just the set of strings: each
      // control's label carries htmlFor ending in the field key, so transposing
      // two catalog entries (imapUser <-> smtpUser) must go red here even though
      // both strings still appear once in the flattened list.
      //
      // 日本語
      // 文字列の集合だけでなく、フィールド → ラベルの「対応関係」を固定する: 各コントロールのラベルはフィールドキーで終わる
      // htmlFor を持つので、2 つのカタログエントリを入れ替えると（imapUser <-> smtpUser）、平らにしたリストには
      // 両方の文字列が 1 回ずつ現れていても、ここで失敗しなければならない。
      for (const field of EMAIL_MAPPED_FIELDS) {
        const i18nKey = `channels.editor.field.email.${field}`;
        const catalog = t(i18nKey);
        expect(catalog).not.toBe(i18nKey);
        const label = document.querySelector(`label[for$="-${field}"]`);
        expect(label).not.toBeNull();
        // Required labels render a trailing aria-hidden asterisk.
        // 必須のラベルは末尾に aria-hidden のアスタリスクを描画する。
        const text = (label?.textContent ?? '').replace(/\*+$/, '').trim();
        expect(text).toBe(catalog);
        // A zh-CN gap silently falls back to EN (rendered == catalog == EN), so
        // requiring zh != en is what pins the zh catalog entry's presence.
        //
        // 日本語
        // zh-CN の欠落は黙って EN にフォールバックする（描画値 == カタログ値 == EN）ので、
        // zh != en を要求することが zh カタログのエントリの存在を固定する。
        if (language === 'zh-CN') expect(catalog).not.toBe(en(i18nKey));
      }
    }
  });

  // 【補足】IMAP/SMTP のホスト・ポート・暗黙 TLS は Connection、メールアドレスは Credentials に置かれることを検証する。
  it('files the mailbox endpoints under Connection, not Credentials', async () => {
    await renderDialog({ descriptor: EMAIL, instance: EMAIL_INSTANCE });

    expect(sectionHeadingOf(fieldByLabel('IMAP Host'))).toBe('Connection');
    expect(sectionHeadingOf(fieldByLabel('SMTP Host'))).toBe('Connection');
    expect(sectionHeadingOf(fieldByLabel('IMAP Port'))).toBe('Connection');
    expect(sectionHeadingOf(fieldByLabel('SMTP Port'))).toBe('Connection');
    expect(sectionHeadingOf(fieldByLabel('IMAP Implicit TLS'))).toBe(
      'Connection',
    );
    expect(sectionHeadingOf(fieldByLabel('SMTP Implicit TLS'))).toBe(
      'Connection',
    );
    expect(sectionHeadingOf(fieldByLabel('Mailbox Address'))).toBe(
      'Credentials',
    );
  });

  // 【補足】監視フォルダーと 3 つのサイズ上限は詳細設定パネルに置かれ、Credentials には入らないことを検証する。
  it('files mailbox tuning under Advanced, not Credentials', async () => {
    await renderDialog({ descriptor: EMAIL, instance: EMAIL_INSTANCE });
    await expandAdvancedSettings();

    // The polled folder and the three size caps are rarely changed tuning,
    // not credentials. Each must live in the advanced disclosure panel; if a
    // key drops out of ADVANCED_FIELD_KEYS it falls back to Credentials and
    // this assertion goes red.
    //
    // 日本語
    // ポーリング対象のフォルダーと 3 つのサイズ上限は、資格情報ではなく、めったに変えない調整項目である。
    // それぞれ詳細設定の開閉パネルに置かれなければならない。キーが ADVANCED_FIELD_KEYS から抜けると Credentials に
    // フォールバックし、この検証が失敗する。
    for (const label of [
      'IMAP Folder',
      'Message Size Limit (bytes)',
      'Attachment Size Limit (bytes)',
      'Text Character Limit',
    ]) {
      const control = fieldByLabel(label);
      expect(control).not.toBeNull();
      const panel = control?.closest('[data-slot="collapsible"]');
      expect(panel).not.toBeNull();
      expect(panel?.textContent).toContain('Advanced settings');
      expect(sectionHeadingOf(control)).not.toBe('Credentials');
    }
  });

  // 【補足】DM 専用チャネル（Email）ではグループ系の操作部品を出さず、DM ポリシーは編集可能で、
  // 許可リスト等の文言はメールアドレス向け（ペアリング前提の文言ではない）であることを検証する。
  it('offers no group control for a private-only channel', async () => {
    await renderDialog({ descriptor: EMAIL, instance: EMAIL_INSTANCE });

    const labels = labelTexts();
    expect(labels.some((t) => t.includes('Group policy'))).toBe(false);
    expect(labels.some((t) => t.includes('Allowed group IDs'))).toBe(false);
    expect(labels.some((t) => t.includes('Who can talk in groups'))).toBe(
      false,
    );
    // Direct-message access is still editable: only the group axis is inert.
    // DM のアクセス設定は編集可能なまま: 無効なのはグループ軸だけ。
    expect(labels.some((t) => t.includes('Direct message policy'))).toBe(true);
    // Email overrides the shared "user IDs / without pairing" copy with
    // address-specific hints, since the adapter only accepts bare mailboxes.
    //
    // 日本語
    // アダプターは素のメールアドレスしか受け付けないため、Email は共通の「ユーザー ID / ペアリング無しで」という文言を
    // アドレス向けのヒントで上書きする。
    expect(labels.some((t) => t.includes('Allowed email addresses'))).toBe(
      true,
    );
    expect(labels.some((t) => t.includes('Session operator addresses'))).toBe(
      true,
    );
    expect(descriptionOf(fieldByLabel('Allowed email addresses'))).toContain(
      'bare mailbox addresses',
    );
    expect(
      descriptionOf(fieldByLabel('Allowed email addresses')),
    ).not.toContain('without pairing');
  });

  // 【補足】保存済みのグループポリシーが pairing でも、Email ではグループ系の UI やペアリングパネルを復活させないことを検証する。
  it('does not resurrect group controls from a stored pairing policy', async () => {
    await renderDialog({
      descriptor: EMAIL,
      instance: {
        ...EMAIL_INSTANCE,
        config: {
          ...EMAIL_INSTANCE.config,
          groupPolicy: 'pairing',
          groups: { '*': { senders: 'allowlist', allowedUsers: ['alice'] } },
        },
      },
    });

    const labels = labelTexts();
    expect(labels.some((t) => t.includes('Group policy'))).toBe(false);
    expect(labels.some((t) => t.includes('Allowed group IDs'))).toBe(false);
    // The panel's real headings are "Pending requests" / "Pairing approvals";
    // "Pairing requests" never renders, so asserting its absence was vacuous.
    //
    // 日本語
    // パネルの本当の見出しは "Pending requests" / "Pairing approvals" である。"Pairing requests" は描画されることが無いので、
    // それが無いことを検証しても意味が無かった。
    expect(document.body.textContent ?? '').not.toContain('Pending requests');
    expect(document.body.textContent ?? '').not.toContain('Pairing approvals');
  });

  // 【補足】ディスクリプタに groupPolicy が無い場合でも、保存済みの pairing からペアリングパネルが開かないことを検証する。
  it('keeps the pairing panel closed when the descriptor lacks the group field', async () => {
    // The registry always injects groupPolicy today, so the stored-config
    // fallback arm of effectiveGroupPolicy is normally unreachable. Drive it
    // anyway: with the field absent from the descriptor, only the private-only
    // branch stops a stored 'pairing' from resurrecting the panel.
    //
    // 日本語
    // 現在レジストリは常に groupPolicy を注入するので、effectiveGroupPolicy の「保存済み設定へのフォールバック」分岐には
    // 通常到達しない。それでもあえて通す: フィールドがディスクリプタに無い場合、保存済みの 'pairing' がパネルを
    // 復活させるのを止めるのは DM 専用の分岐だけである。
    const noGroupDescriptor = {
      ...EMAIL,
      fields: EMAIL.fields.filter((f) => f.key !== 'groupPolicy'),
    };
    await renderDialog({
      descriptor: noGroupDescriptor,
      instance: {
        ...EMAIL_INSTANCE,
        config: {
          ...EMAIL_INSTANCE.config,
          groupPolicy: 'pairing',
          groups: { '*': { senders: 'allowlist', allowedUsers: ['alice'] } },
        },
      },
    });

    expect(document.body.textContent ?? '').not.toContain('Pending requests');
    expect(document.body.textContent ?? '').not.toContain('Pairing approvals');
  });

  // 【補足】DM ポリシーの選択肢が、アダプターが対応する 3 種（Disabled / Allowlist / Open、pairing は無し）だけであることを検証する。
  it('offers exactly the three private policies the adapter supports', async () => {
    await renderDialog({ descriptor: EMAIL, instance: EMAIL_INSTANCE });

    const trigger = fieldByLabel('Direct message policy');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const options = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).map((option) => option.textContent?.trim());
    expect(options).toEqual(['Disabled', 'Allowlist', 'Open']);
  });

  // 【補足】proactiveRecipients（能動送信の宛先）は選択肢付きのチェックボックス群ではなく、カンマ区切りのテキスト入力であることを検証する。
  it('renders proactive recipients as a comma-separated text input', async () => {
    await renderDialog({ descriptor: EMAIL, instance: EMAIL_INSTANCE });

    const input = inputByLabel('Proactive Recipients');
    expect(input).not.toBeNull();
    expect(input!.type).toBe('text');
    expect(
      document.querySelectorAll(
        '[role="group"][aria-label="Proactive Recipients"]',
      ).length,
    ).toBe(0);
  });

  // 【補足】Email の保存では groupPolicy / groups を書き込まず、privatePolicy と 2 つのパスワードの preserve だけを送ることを検証する。
  it('saves without writing a group policy', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await renderDialog({
      descriptor: EMAIL,
      instance: EMAIL_INSTANCE,
      onSave,
    });

    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save?.click());

    expect(onSave).toHaveBeenCalledTimes(1);
    const request = onSave.mock.calls[0]![1] as {
      config: Record<string, unknown>;
      secrets: Record<string, { operation: string }>;
    };
    expect(request.config).not.toHaveProperty('groupPolicy');
    expect(request.config).not.toHaveProperty('groups');
    expect(request.config['privatePolicy']).toBe('allowlist');
    expect(request.secrets['imapPassword']).toEqual({ operation: 'preserve' });
    expect(request.secrets['smtpPassword']).toEqual({ operation: 'preserve' });
  });

  // 【補足】対照実験: グループ対応のチャネル（DingTalk）ではグループ系の操作部品が残っていることを確認する。
  it('leaves the group controls on a group-capable sibling', async () => {
    await renderDialog({ descriptor: DINGTALK_WITH_ACCESS });

    const labels = labelTexts();
    expect(labels.some((t) => t.includes('Group policy'))).toBe(true);
  });
});

// 【補足】エディタ内の QR バインド（QR コードでのログイン連携、ChannelQrLogin）の検証群。
describe('QR bind inside the editor', () => {
  // 【補足】QR バインドに成功したら、onReload で最新設定を読み直しエディタを閉じる（onOpenChange(false)）ことを検証する。
  // vi.useFakeTimers() で偽タイマーに切り替え、advanceTimersByTime(2000) でポーリングを進めて成功状態を返させる。
  it('closes the editor on a successful bind so the stale draft cannot unbind it', async () => {
    // The draft is seeded from the pre-bind instance. Leaving the editor open
    // would let the next Save submit the old empty credentials, which the
    // upsert maps to a secret clear — silently undoing the bind.
    //
    // 日本語
    // 下書きはバインド前のインスタンスから作られている。エディタを開いたままにすると、次の Save が古い空の資格情報を送り、
    // upsert はそれをシークレットの削除に対応付ける — 黙ってバインドを取り消してしまう。
    const qqDescriptor: DaemonChannelTypeDescriptor = {
      type: 'qq',
      displayName: 'QQ',
      manageable: true,
      supportsQrLogin: true,
      fields: [
        { key: 'appID', label: 'App ID', kind: 'string' },
        { key: 'appSecret', label: 'App Secret', kind: 'secret' },
      ],
    };
    const instance = {
      name: 'qq-bot',
      config: { type: 'qq' },
      secrets: { appSecret: { present: false } },
      startsWithServe: false,
      runtime: { state: 'stopped' as const },
    };
    const pending = {
      loginId: 'login-1',
      channelType: 'qq',
      channelName: 'qq-bot',
      status: 'pending' as const,
      expiresAt: 9_999_999,
      qrCodeDataUrl: 'data:image/png;base64,AAAA',
    };
    const onOpenChange = vi.fn();
    const onReload = vi.fn().mockResolvedValue(undefined);
    const qrLoginActions = {
      start: vi.fn().mockResolvedValue({ ...pending, attached: false }),
      state: vi.fn().mockResolvedValue({
        ...pending,
        status: 'succeeded' as const,
        qrCodeDataUrl: undefined,
      }),
      cancel: vi.fn(),
      release: vi.fn().mockResolvedValue(undefined),
    };
    vi.useFakeTimers();
    try {
      await renderDialog({
        descriptor: qqDescriptor,
        instance: instance as never,
        qrLoginActions,
        onOpenChange,
        onReload,
      });
      const scan = [...document.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Scan to bind'),
      );
      expect(scan).toBeDefined();
      await act(async () => {
        scan!.click();
      });
      expect(onOpenChange).not.toHaveBeenCalled();
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      expect(onReload).toHaveBeenCalled();
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】実際のダイアログをキャンセルボタンで閉じる（open を親が持つ Host コンポーネントで再現）と、
  // パネルのアンマウント時の後始末で保留中のログインが cancel(loginId) されることを検証する。
  it('releases the login when the real dialog closes', async () => {
    // The panel's release hangs off unmount, so the premise needs exercising:
    // a host that owns `open`, closed through the dialog's own Cancel button.
    // If the dialog ever keeps its content mounted on close, this goes red.
    //
    // 日本語
    // パネルの解放処理はアンマウントにぶら下がっているので、その前提を実際に通す必要がある:
    // `open` を所有するホストで、ダイアログ自身の Cancel ボタンから閉じる。
    // もしダイアログが閉じてもコンテンツをマウントしたままにするようになったら、このテストは失敗する。
    const qqDescriptor: DaemonChannelTypeDescriptor = {
      type: 'qq',
      displayName: 'QQ',
      manageable: true,
      supportsQrLogin: true,
      fields: [
        { key: 'appID', label: 'App ID', kind: 'string' },
        { key: 'appSecret', label: 'App Secret', kind: 'secret' },
      ],
    };
    const instance = {
      name: 'qq-bot',
      config: { type: 'qq' },
      secrets: { appSecret: { present: false } },
      startsWithServe: false,
      runtime: { state: 'stopped' as const },
    };
    const pending = {
      loginId: 'login-1',
      channelType: 'qq',
      channelName: 'qq-bot',
      status: 'pending' as const,
      expiresAt: 9_999_999,
      qrCodeDataUrl: 'data:image/png;base64,AAAA',
    };
    const qrLoginActions = {
      start: vi.fn().mockResolvedValue({ ...pending, attached: false }),
      state: vi.fn().mockResolvedValue(pending),
      cancel: vi.fn().mockResolvedValue({ ...pending, status: 'cancelled' }),
      release: vi.fn().mockResolvedValue(undefined),
    };

    // 【補足】open 状態を自前の useState で持ち、onOpenChange={setOpen} でダイアログ自身に閉じさせる本番同様のホスト。
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <I18nProvider language="en">
          <ChannelEditorDialog
            open={open}
            descriptor={qqDescriptor}
            instance={instance as never}
            expectedRevision="revision-1"
            existingNames={[]}
            workspaces={WORKSPACES}
            workspaceCwd="/workspace/main"
            onWorkspaceChange={vi.fn()}
            onOpenChange={setOpen}
            onSave={vi.fn().mockResolvedValue(undefined)}
            onReload={vi.fn().mockResolvedValue(undefined)}
            qrLoginActions={qrLoginActions}
            listPairingRequests={vi.fn().mockResolvedValue({ requests: [] })}
            approvePairingRequest={vi.fn()}
            listPairingApprovals={vi.fn().mockResolvedValue({ senderIds: [] })}
            revokePairingApproval={vi.fn()}
          />
        </I18nProvider>
      );
    }

    vi.useFakeTimers();
    try {
      await act(async () => {
        root.render(<Host />);
      });
      const scan = [...document.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Scan to bind'),
      );
      expect(scan).toBeDefined();
      await act(async () => {
        scan!.click();
      });
      expect(qrLoginActions.cancel).not.toHaveBeenCalled();

      // The footer Cancel is the last button carrying that label; the panel's
      // own Cancel comes earlier in the tree.
      //
      // 日本語
      // フッターの Cancel は、そのラベルを持つ最後のボタンである。パネル自身の Cancel はツリー内でそれより前にある。
      const cancels = [...document.querySelectorAll('button')].filter((b) =>
        b.textContent?.includes('Cancel'),
      );
      expect(cancels.length).toBeGreaterThan(0);
      await act(async () => {
        cancels[cancels.length - 1]!.click();
      });

      expect(qrLoginActions.cancel).toHaveBeenCalledWith('login-1');
    } finally {
      vi.useRealTimers();
    }
  });
});

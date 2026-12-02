/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（DingTalk / WeChat / WeCom / Feishu / GitHub / GitLab / Email / Webhook 等の
// 外部サービス連携）の作成・編集ダイアログ。
// - デーモンが返すチャネル種別ディスクリプタ（DaemonChannelTypeDescriptor: フィールド定義の一覧）から
//   フォームを動的に生成する（資格情報・接続・アクセス制御・セッション・バウンドセッション・詳細設定の各セクション）。
// - 下書き（draft）の生成・検証・保存リクエスト組み立ては ./channel-editor-state.ts に分離されている
//   （createChannelEditorDraft / validateChannelEditorDraft / buildChannelUpsertRequest）。
// - 親: ./ChannelsManagerPage.tsx。保存は onSave（デーモンのチャネル upsert API）、楽観ロックは expectedRevision。
// - 子: ChannelPairingRequests（ペアリング承認）、ChannelQrLogin（QR ログイン）、WeixinLoginPanel（WeChat ログイン）。
// - シークレット（トークン等）は値そのものを返さず「保存済みか」だけを受け取り、preserve / replace / clear の
//   操作として送る設計（ブラウザに秘密値を戻さないため）。
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ExpandIcon,
  KeyRoundIcon,
  ShrinkIcon,
  Trash2Icon,
} from 'lucide-react';
import type {
  DaemonChannelConfigFieldDescriptor,
  DaemonChannelInstanceSnapshot,
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  DaemonChannelTypeDescriptor,
  DaemonChannelUpsertRequest,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { workspaceLabel } from '../../utils/workspace';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Button } from '../ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { Label } from '../ui/label';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';
import styles from './ChannelEditorDialog.module.css';
import { ChannelPairingRequests } from './ChannelPairingRequests';
import { ChannelQrLogin } from './ChannelQrLogin';
import type { DaemonChannelQrLoginHandlers } from '../../daemon/workspace/types';
import { WeixinLoginPanel, type WeixinLoginApi } from './WeixinLoginPanel';
import {
  buildChannelUpsertRequest,
  createChannelEditorDraft,
  defaultGroupSenders,
  hasDescriptorGroupPolicy,
  hasDescriptorPrivatePolicy,
  configuredPrivatePolicy,
  GROUP_ONLY_FIELD_KEYS,
  PRIVATE_ONLY_FIELD_KEYS,
  invalidRepositoryGroupEntries,
  isRepoFilterActive,
  projectRepositoryGroup,
  recordHasRoute,
  repositoryAllowlistIds,
  retainedRepositorySettings,
  toList,
  validateChannelEditorDraft,
  type ChannelEditorDraft,
  type ChannelSecretDraft,
  type ChannelEditorValidationCode,
  type ChannelGroupOverrideDraft,
  type ChannelGroupSenders,
} from './channel-editor-state';
import {
  isPrivateOnlyChannelType,
  isRepositoryOnlyChannelType,
  PLATFORM_MARKS,
} from './channel-platform';

// 【補足】チャネル種別 → フィールドキー → i18n 翻訳キー の対応表。ディスクリプタの英語ラベルの代わりに
// 翻訳済みラベルを出すために使う（fieldLabel / fieldDescription / fieldOptionLabel）。
// `Record<K, V>` は Java の Map<K, V> に相当するオブジェクト型。
const FIELD_LABEL_KEYS: Record<string, Record<string, string>> = {
  dingtalk: {
    clientId: 'channels.editor.field.dingtalk.clientId',
    clientSecret: 'channels.editor.field.dingtalk.clientSecret',
  },
  'dingtalk-webhook': {
    webhookUrl: 'channels.editor.field.webhook.webhookUrl',
    signingSecret: 'channels.editor.field.webhook.signingSecret',
  },
  weixin: {
    groupPolicy: 'channels.editor.field.weixin.groupPolicy',
    allowedUsers: 'channels.editor.field.weixin.allowedUsers',
  },
  wecom: {
    botId: 'channels.editor.field.wecom.botId',
    secret: 'channels.editor.field.wecom.secret',
    wsUrl: 'channels.editor.field.wecom.wsUrl',
  },
  'wecom-webhook': {
    webhookUrl: 'channels.editor.field.webhook.webhookUrl',
  },
  feishu: {
    clientId: 'channels.editor.field.feishu.clientId',
    clientSecret: 'channels.editor.field.feishu.clientSecret',
  },
  'feishu-webhook': {
    webhookUrl: 'channels.editor.field.webhook.webhookUrl',
    signingSecret: 'channels.editor.field.webhook.signingSecret',
  },
  'generic-webhook': {
    webhookUrl: 'channels.editor.field.genericWebhook.webhookUrl',
    bearerToken: 'channels.editor.field.genericWebhook.bearerToken',
    allowPrivateNetwork:
      'channels.editor.field.genericWebhook.allowPrivateNetwork',
  },
  dws: {
    privatePolicy: 'channels.editor.field.dws.privatePolicy',
  },
  github: {
    token: 'channels.editor.field.github.token',
    useLocalGh: 'channels.editor.field.github.useLocalGh',
    baseUrl: 'channels.editor.field.github.baseUrl',
    pollInterval: 'channels.editor.field.github.pollInterval',
    groupPolicy: 'channels.editor.field.github.groupPolicy',
    reasonFilter: 'channels.editor.field.github.reasonFilter',
    repoFilterMode: 'channels.editor.field.github.repoFilterMode',
    repoFilter: 'channels.editor.field.github.repoFilter',
    deliverToBoundSessions:
      'channels.editor.field.github.deliverToBoundSessions',
    requireBoundWatch: 'channels.editor.field.github.requireBoundWatch',
    prCommentWatch: 'channels.editor.field.github.prCommentWatch',
    prWatchEvents: 'channels.editor.field.github.prWatchEvents',
    boundSessionActions: 'channels.editor.field.github.boundSessionActions',
  },
  gitlab: {
    token: 'channels.editor.field.gitlab.token',
    baseUrl: 'channels.editor.field.gitlab.baseUrl',
    groupPolicy: 'channels.editor.field.gitlab.groupPolicy',
    action_prompt_template:
      'channels.editor.field.gitlab.action_prompt_template',
  },
  email: {
    address: 'channels.editor.field.email.address',
    imapHost: 'channels.editor.field.email.imapHost',
    imapUser: 'channels.editor.field.email.imapUser',
    imapPassword: 'channels.editor.field.email.imapPassword',
    smtpHost: 'channels.editor.field.email.smtpHost',
    smtpUser: 'channels.editor.field.email.smtpUser',
    smtpPassword: 'channels.editor.field.email.smtpPassword',
    folder: 'channels.editor.field.email.folder',
    imapPort: 'channels.editor.field.email.imapPort',
    smtpPort: 'channels.editor.field.email.smtpPort',
    imapSecure: 'channels.editor.field.email.imapSecure',
    smtpSecure: 'channels.editor.field.email.smtpSecure',
    proactiveRecipients: 'channels.editor.field.email.proactiveRecipients',
    pollInterval: 'channels.editor.field.email.pollInterval',
    maxMessageBytes: 'channels.editor.field.email.maxMessageBytes',
    maxAttachmentBytes: 'channels.editor.field.email.maxAttachmentBytes',
    maxTextLength: 'channels.editor.field.email.maxTextLength',
    // The shared hints say "stable user IDs ... without pairing", but the
    // Email adapter only accepts bare mailbox addresses and rejects pairing.
    // 共通のヒント文は「ペアリング無しで安定したユーザー ID…」と言うが、Email アダプターは素の
    // メールアドレスしか受け付けず、ペアリングも拒否するため、Email 専用のラベルを用意している。
    allowedUsers: 'channels.editor.field.email.allowedUsers',
    operators: 'channels.editor.field.email.operators',
  },
};

// 【補足】フィールドをセクションに振り分けるためのキー集合。
// - SHARED_ACCESS_FIELD_KEYS: アクセス制御セクション（誰がボットを使えるか）
// - GROUP_SENDERS_OPTIONS: グループ内の発言者制限の選択肢（open=誰でも / allowlist=許可リストのみ）
// - SHARED_SESSION_FIELD_KEYS: セッション（出力モード・セッション単位・指示文）セクション
const SHARED_ACCESS_FIELD_KEYS = new Set([
  'privatePolicy',
  'allowedUsers',
  'groupPolicy',
  'operators',
]);
const GROUP_SENDERS_OPTIONS = ['open', 'allowlist'] as const;
const SHARED_SESSION_FIELD_KEYS = new Set([
  'outputMode',
  'sessionScope',
  'multiSession',
  'instructions',
]);
// One panel: watch events, the watch limit, and action templates only mean
// something with bound delivery enabled.
// 1 つのパネルにまとめる: ウォッチ対象イベント、ウォッチ制限、アクションテンプレートは、
// バウンド配信（deliverToBoundSessions: 既存セッションへの通知配信）が有効な場合にのみ意味を持つため。
const BOUND_SESSION_FIELD_KEYS = new Set([
  'deliverToBoundSessions',
  'requireBoundWatch',
  'prCommentWatch',
  'prWatchEvents',
  'boundSessionActions',
]);

const SHARED_FIELD_LABEL_KEYS: Record<string, string> = {
  outputMode: 'channels.editor.field.shared.outputMode',
  privatePolicy: 'channels.editor.field.shared.privatePolicy',
  allowedUsers: 'channels.editor.field.shared.allowedUsers',
  groupPolicy: 'channels.editor.field.shared.groupPolicy',
  operators: 'channels.editor.field.shared.operators',
  sessionScope: 'channels.editor.field.shared.sessionScope',
  multiSession: 'channels.editor.field.shared.multiSession',
  instructions: 'channels.editor.field.shared.instructions',
};

/** Per-platform placeholders that spell out the expected value shape. （期待される値の形を示す、プラットフォーム別のプレースホルダー） */
const FIELD_PLACEHOLDER_KEYS: Record<string, string> = {
  'github.baseUrl': 'https://ghe.example.com/api/v3',
  'github.repoFilter': 'owner/repo, owner/repo',
  'email.allowedUsers': 'you@example.com, colleague@example.com',
  'email.operators': 'you@example.com',
  // The id shape, not a WeChat handle: an operator who reads "user ID" and
  // types their WeChat name gets a silently inert allowlist entry.
  // WeChat のハンドル名ではなく ID の形を示す: 「ユーザー ID」と読んで WeChat の名前を入力した
  // オペレーターは、黙って何にもマッチしない許可リスト項目を作ってしまうため。
  'weixin.allowedUsers': 'oAbCd…@im.wechat',
};

// Email's endpoint and TLS keys are declared by no other channel, so listing
// them here moves only Email's fields: they decide where the mailbox
// credentials are sent, which is Connection rather than Credentials.
//
// 日本語
// Email のエンドポイントと TLS 関連キーは他のどのチャネルも宣言しないので、ここに列挙しても
// 移動するのは Email のフィールドだけ。これらはメールボックスの資格情報の送信先を決めるので、
// 「資格情報」ではなく「接続」セクションに属する。
const CONNECTION_FIELD_KEYS = new Set([
  'baseUrl',
  'wsUrl',
  'pollInterval',
  'imapHost',
  'imapPort',
  'imapSecure',
  'smtpHost',
  'smtpPort',
  'smtpSecure',
]);
/**
 * Rarely changed tuning, collapsed into one disclosure panel. Primary
 * endpoints stay out: `wsUrl` (WeCom) and `baseUrl` (GitHub Enterprise /
 * self-hosted GitLab) decide where a token is sent, so a fresh draft must
 * show them. `operators` stays out too: it grants permissions, which belongs
 * in Access control, not behind a tuning disclosure. Only non-enum keys
 * belong here — `initialFieldValue` pre-fills enums from their default, so
 * an enum key would count every fresh draft as configured and auto-open the
 * panel, quietly undoing the slim default view.
 *
 * 日本語
 * めったに変更しないチューニング項目。1 つの折りたたみパネルにまとめる。主要なエンドポイントは含めない:
 * `wsUrl`（WeCom）と `baseUrl`（GitHub Enterprise / セルフホスト GitLab）はトークンの送信先を決めるので、
 * 新規の下書きでも表示しなければならない。`operators` も含めない: 権限を付与する項目なので、
 * チューニングの折りたたみの奥ではなくアクセス制御に置くべき。ここに入れてよいのは enum 以外のキーだけ —
 * `initialFieldValue` は enum を既定値で事前入力するため、enum キーを入れると新規下書きが毎回
 * 「設定済み」と数えられてパネルが自動で開き、すっきりした既定表示が台無しになる。
 */
const ADVANCED_FIELD_KEYS = new Set([
  'allowPrivateNetwork',
  'pollInterval',
  'reasonFilter',
  'messageRoutes',
  'defaultMessageRoute',
  'multiSession',
  'instructions',
  // Email tuning: the polled mailbox folder (defaults to INBOX) and the size
  // caps are rarely changed, not credentials. `folder` is a plain string, so
  // unlike an enum it is not pre-filled on a fresh draft and does not auto-open
  // this panel.
  // Email のチューニング: ポーリングするメールボックスフォルダ（既定は INBOX）とサイズ上限は
  // めったに変更されず、資格情報でもない。`folder` は単なる文字列なので、enum と違って新規下書きで
  // 事前入力されず、このパネルを自動で開くこともない。
  'folder',
  'maxMessageBytes',
  'maxAttachmentBytes',
  'maxTextLength',
]);

/** Every repository starts fully inheriting; nothing is materialized. （どのリポジトリも最初は全項目を継承した状態で始まり、何も個別設定として具体化されない） */
const EMPTY_GROUP_OVERRIDE: ChannelGroupOverrideDraft = {
  requireMention: '',
  senders: '',
  allowedUsers: '',
};

// 【補足】資格情報系フィールドを「接続」と「資格情報」のどちらの小見出しに置くかを決める。
function fieldSectionKey(
  field: DaemonChannelConfigFieldDescriptor,
): 'credentials' | 'connection' {
  if (CONNECTION_FIELD_KEYS.has(field.key)) return 'connection';
  return 'credentials';
}

// 【補足】ダイアログの props。主なもの:
// - descriptor: チャネル種別の定義（フィールド一覧・QR ログイン対応可否など）。instance: 編集対象（新規なら undefined）
// - expectedRevision: 保存時の楽観的排他制御用リビジョン（他者の変更と衝突したら保存が拒否される）
// - existingNames: 名前重複チェック用。workspaces / workspaceCwd: 保存先ワークスペースの選択
// - onSave / onReload: 保存と最新状態の再読込。各 Pairing 関数: ChannelPairingRequests にそのまま渡す
export interface ChannelEditorDialogProps {
  open: boolean;
  descriptor: DaemonChannelTypeDescriptor;
  instance?: DaemonChannelInstanceSnapshot;
  expectedRevision: string;
  existingNames: readonly string[];
  workspaces: readonly DaemonWorkspaceCapability[];
  workspaceCwd: string;
  workspaceLoading?: boolean;
  onWorkspaceChange: (workspaceCwd: string) => void;
  onOpenChange: (open: boolean) => void;
  onSave: (
    name: string,
    request: DaemonChannelUpsertRequest,
  ) => Promise<unknown>;
  onReload: () => Promise<unknown>;
  qrLoginActions?: DaemonChannelQrLoginHandlers;
  listPairingRequests: (
    name: string,
  ) => Promise<DaemonChannelPairingRequestsSnapshot>;
  approvePairingRequest: (
    name: string,
    code: string,
  ) => Promise<DaemonChannelPairingApprovalResult>;
  listPairingApprovals: (
    name: string,
  ) => Promise<DaemonChannelPairingApprovalsSnapshot>;
  revokePairingApproval: (
    name: string,
    request: DaemonChannelPairingRevocationRequest,
  ) => Promise<DaemonChannelPairingRevocationResult>;
  /**
   * WeChat login is process-global rather than workspace-scoped, so it arrives
   * as its own injected API instead of riding the channel management client.
   * Absent when the host cannot supply it; the panel then does not render.
   *
   * 日本語
   * WeChat ログインはワークスペース単位ではなくプロセス全体（グローバル）のものなので、チャネル管理
   * クライアントに相乗りせず、独自に注入される API として渡される。ホストが提供できない場合は未指定で、
   * そのときパネルは描画されない。
   */
  weixinLogin?: WeixinLoginApi;
}

// 【補足】保存済み設定の allowedUsers（固定許可リスト）から文字列だけを取り出す。
// `(item): item is string =>` は型ガード（type predicate）で、filter 後の配列型を string[] に絞り込める。
function configuredAllowedUsers(instance?: DaemonChannelInstanceSnapshot) {
  const value = instance?.config['allowedUsers'];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

// 【補足】プレーンなオブジェクト（null・配列でない object）かを判定する型ガード。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Draft-value adapter over the shared record rule in channel-editor-state. （channel-editor-state の共通レコード判定を、下書きの値に適用するアダプター） */
function draftHasRoute(value: string | boolean | undefined): boolean {
  return typeof value === 'string' && recordHasRoute(value);
}

// 【補足】詳細設定フィールドが「設定済み」か（boolean は true、record はルートあり、文字列は非空）。
// 設定済みの件数表示と、ダイアログを開いたときに詳細パネルを自動で開くかの判定に使う。
function isAdvancedFieldConfigured(
  field: DaemonChannelConfigFieldDescriptor,
  value: string | boolean | undefined,
): boolean {
  if (field.kind === 'boolean') return value === true;
  if (field.kind === 'record') return draftHasRoute(value);
  return typeof value === 'string' && value.trim() !== '';
}

// 【補足】1 フィールド分の共通レイアウト（ラベル・必須マーク・ヒント・説明・エラー）を描く小コンポーネント。
// 中身の入力部品は children として受け取る。error は role="alert" で支援技術に即時通知される。
function FieldShell({
  id,
  label,
  required,
  hint,
  hintId,
  description,
  error,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  hint?: string;
  hintId?: string;
  description?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className={styles.field}>
      <div className={styles.fieldHeader}>
        <Label htmlFor={id}>
          {label}
          {required ? (
            <span className={styles.required} aria-hidden="true">
              *
            </span>
          ) : null}
        </Label>
        {hint || hintId ? (
          // A hintId keeps the live region mounted while the hint is empty,
          // so screen readers announce the hint when it appears.
          // hintId があればヒントが空でもライブリージョンをマウントしたままにするので、
          // ヒントが現れたときにスクリーンリーダーが読み上げる。
          <span
            id={hintId}
            className={styles.hint}
            aria-live={hintId ? 'polite' : undefined}
          >
            {hint}
          </span>
        ) : null}
      </div>
      {children}
      {description ? (
        <p className={styles.fieldDescription}>{description}</p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * 【補足】チャネル編集ダイアログ本体。処理の流れ:
 * 1. open になるたびに descriptor / instance から下書き（draft）を作り直す
 * 2. ユーザー入力で draft を更新（既に表示中のエラーだけ refreshErrors で再評価）
 * 3. submit で validateChannelEditorDraft → エラーがあれば該当フィールドへスクロール、
 *    無ければ buildChannelUpsertRequest で保存リクエストを組み立てて onSave
 * 4. 保存成功でダイアログを閉じる（保存中にユーザーが閉じていれば何もしない）
 */
export function ChannelEditorDialog({
  open,
  descriptor,
  instance,
  expectedRevision,
  existingNames,
  workspaces,
  workspaceCwd,
  workspaceLoading = false,
  onWorkspaceChange,
  onOpenChange,
  onSave,
  onReload,
  qrLoginActions,
  listPairingRequests,
  approvePairingRequest,
  listPairingApprovals,
  revokePairingApproval,
  weixinLogin,
}: ChannelEditorDialogProps) {
  const { t } = useI18n();
  const formId = useId();
  const [draft, setDraft] = useState<ChannelEditorDraft>(() =>
    createChannelEditorDraft(descriptor, instance),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [scrollToErrorKey, setScrollToErrorKey] = useState<string>();
  // 【補足】dismissedRef: 保存中にユーザーがダイアログを閉じたかどうか（閉じた後に onOpenChange(false) を重ねて呼ばない）。
  const dismissedRef = useRef(false);
  /** The token draft as it stood before local gh auth overrode it. （ローカルの gh 認証で上書きされる前のトークン下書き） */
  const tokenBeforeLocalGh = useRef<ChannelSecretDraft | undefined>(undefined);
  // 【補足】ディスクリプタのフィールドを各セクションへ振り分ける。sessionScope の 'thread' 選択肢は、
  // 既に thread で保存されている（または既存インスタンスで既定値が thread）場合だけ残す
  // （新規には勧めないが、既存設定は壊さない）【推測】。
  const accessFields = descriptor.fields.filter(
    (field) =>
      SHARED_ACCESS_FIELD_KEYS.has(field.key) &&
      !ADVANCED_FIELD_KEYS.has(field.key),
  );
  const sessionFields = descriptor.fields.filter(
    (field) =>
      SHARED_SESSION_FIELD_KEYS.has(field.key) &&
      !ADVANCED_FIELD_KEYS.has(field.key),
  );
  const advancedFields = descriptor.fields.filter((field) =>
    ADVANCED_FIELD_KEYS.has(field.key),
  );
  const sessionScopeField = sessionFields.find(
    (field) => field.key === 'sessionScope' && field.kind === 'enum',
  );
  const sessionScopeOptions = (sessionScopeField?.options ?? []).filter(
    (option) =>
      option.value !== 'thread' ||
      instance?.config.sessionScope === 'thread' ||
      (instance !== undefined &&
        instance.config.sessionScope === undefined &&
        sessionScopeField?.default === 'thread'),
  );
  const remainingSessionFields = sessionFields.filter(
    (field) => field !== sessionScopeField,
  );
  const credentialFields = descriptor.fields.filter(
    (field) =>
      !SHARED_ACCESS_FIELD_KEYS.has(field.key) &&
      !SHARED_SESSION_FIELD_KEYS.has(field.key) &&
      !ADVANCED_FIELD_KEYS.has(field.key) &&
      !BOUND_SESSION_FIELD_KEYS.has(field.key),
  );
  const boundSessionFields = descriptor.fields.filter((field) =>
    BOUND_SESSION_FIELD_KEYS.has(field.key),
  );

  // 【補足】ダイアログが開くたび（または descriptor / instance が変わるたび）に状態を初期化する。
  useEffect(() => {
    if (!open) return;
    dismissedRef.current = false;
    tokenBeforeLocalGh.current = undefined;
    const fresh = createChannelEditorDraft(descriptor, instance);
    setDraft(fresh);
    // Configured tuning must not hide behind a collapsed panel on open.
    // 設定済みのチューニング項目が、開いた時点で折りたたまれたパネルに隠れていてはならない。
    setAdvancedOpen(
      descriptor.fields.some(
        (field) =>
          ADVANCED_FIELD_KEYS.has(field.key) &&
          isAdvancedFieldConfigured(field, fresh.values[field.key]),
      ),
    );
    setErrors({});
    setSubmitError(undefined);
    setFullscreen(false);
  }, [descriptor, instance, open]);

  // 【補足】保存先ワークスペースを切り替えたら、前のワークスペースでのエラー表示を消す。
  useEffect(() => {
    setErrors({});
    setSubmitError(undefined);
  }, [workspaceCwd]);

  useEffect(() => {
    if (!scrollToErrorKey) return;
    // Runs after the forced-open panel content mounts (submit sets both in
    // one batch); the id is the same one FieldShell renders, so the scroll
    // lands on the erroring control. The optional call keeps jsdom (no
    // scrollIntoView) from throwing.
    //
    // 日本語
    // 強制的に開いたパネルの中身がマウントされた後に実行される（submit は両方の state を 1 回の
    // バッチで設定する）。id は FieldShell が描画するものと同じなので、スクロールはエラーのある入力部品に
    // 着地する。オプショナル呼び出し `?.()` にしているのは、jsdom（テスト環境。scrollIntoView が無い）で
    // 例外が出ないようにするため。
    document
      .getElementById(`${formId}-${scrollToErrorKey}`)
      ?.scrollIntoView?.({ block: 'center' });
    setScrollToErrorKey(undefined);
  }, [advancedOpen, scrollToErrorKey, formId]);

  const isFieldVisible = (field: DaemonChannelConfigFieldDescriptor) => {
    // A stored default route must stay repairable even with no routes left.
    // 保存済みの既定ルートは、ルートが 1 つも残っていなくても修正できるよう表示し続ける必要がある。
    if (field.key === 'defaultMessageRoute')
      return (
        draftHasRoute(draft.values['messageRoutes']) ||
        String(draft.values['defaultMessageRoute'] ?? '').trim() !== ''
      );
    return true;
  };

  const advancedConfiguredCount = advancedFields.filter((field) =>
    isAdvancedFieldConfigured(field, draft.values[field.key]),
  ).length;

  // 【補足】ラベル・説明・選択肢ラベルの解決。チャネル固有の翻訳キー → 共通の翻訳キー → ディスクリプタの
  // 英語文言の順にフォールバックする。t() は翻訳が無いとキー文字列をそのまま返すので、
  // 「戻り値 !== キー」で翻訳の有無を判定している。
  const fieldLabel = (field: DaemonChannelConfigFieldDescriptor) => {
    const key =
      FIELD_LABEL_KEYS[descriptor.type]?.[field.key] ??
      SHARED_FIELD_LABEL_KEYS[field.key];
    return key ? t(key) : field.label;
  };

  const fieldDescription = (field: DaemonChannelConfigFieldDescriptor) => {
    const labelKey =
      FIELD_LABEL_KEYS[descriptor.type]?.[field.key] ??
      SHARED_FIELD_LABEL_KEYS[field.key];
    if (labelKey) {
      const descKey = `${labelKey}.description`;
      const translated = t(descKey);
      if (translated !== descKey) return translated;
    }
    return field.description;
  };

  const fieldOptionLabel = (
    field: DaemonChannelConfigFieldDescriptor,
    value: string,
    fallback: string,
  ) => {
    const labelKeys = [
      FIELD_LABEL_KEYS[descriptor.type]?.[field.key],
      SHARED_FIELD_LABEL_KEYS[field.key],
    ].filter((key): key is string => Boolean(key));
    for (const labelKey of labelKeys) {
      const optionKey = `${labelKey}.option.${value}`;
      const translated = t(optionKey);
      if (translated !== optionKey) return translated;
    }
    return fallback;
  };

  // 【補足】検証エラーコード（channel-editor-state.ts の ChannelEditorValidationCode）を表示文言に変換する。
  // GitLab ではリポジトリではなく「プロジェクトパス」と呼ぶため文言を切り替えている。
  const validationMessage = (
    field: DaemonChannelConfigFieldDescriptor | undefined,
    code: ChannelEditorValidationCode,
  ) => {
    if (code === 'duplicate') return t('channels.editor.validation.duplicate');
    if (code === 'credential')
      return t('channels.editor.validation.credential');
    if (code === 'invalid') return t('channels.editor.validation.invalidName');
    if (code === 'invalidGroupId')
      return t('channels.editor.validation.invalidGroupId');
    if (code === 'invalidRepoId')
      return t(
        descriptor.type === 'gitlab'
          ? 'channels.editor.validation.invalidProjectPath'
          : 'channels.editor.validation.invalidRepoId',
      );
    if (code === 'repoFilterRequired')
      return t('channels.editor.validation.repoFilterRequired');
    if (code === 'conflictingRepoAliases')
      return t(
        descriptor.type === 'gitlab'
          ? 'channels.editor.validation.conflictingProjectAliases'
          : 'channels.editor.validation.conflictingRepoAliases',
      );
    if (code === 'invalidOption')
      return t('channels.editor.validation.invalidOption');
    if (code === 'requiresBoundDeliveryForWatchGate')
      return t('channels.editor.validation.requiresBoundDeliveryForWatchGate');
    if (code === 'number') return t('channels.editor.validation.number');
    if (code === 'outOfRange') {
      const numberField = field && field.kind === 'number' ? field : undefined;
      // Only name the bounds the descriptor actually declares: a field with a
      // maximum and no lower bound has no floor, and inventing "greater than
      // 0" would state a constraint the validator does not enforce.
      // ディスクリプタが実際に宣言している範囲だけを示す: 最大値だけで下限が無いフィールドに
      // 「0 より大きい」と勝手に書くと、検証器が強制していない制約を述べてしまう。
      const exclusive = numberField?.exclusiveMinimum;
      const inclusive = numberField?.minimum;
      // Name whichever floor the validator actually enforces at the margin.
      // On a tie the exclusive bound is stricter, since it also rejects equality.
      // 境界で実際に検証器が強制する下限の方を示す。同値の場合は、等号も拒否する
      // 排他的下限（exclusiveMinimum）の方が厳しい。
      const floorIsInclusive =
        inclusive !== undefined &&
        (exclusive === undefined || inclusive > exclusive);
      return t('channels.editor.validation.outOfRange', {
        ...(floorIsInclusive
          ? { minInclusive: inclusive }
          : exclusive !== undefined
            ? { min: exclusive }
            : {}),
        ...(numberField?.maximum !== undefined
          ? { max: numberField.maximum }
          : {}),
      });
    }
    if (code === 'invalidGroupEntry') {
      // Name the entries: the form has no row for them, so a generic refusal
      // would leave the operator with nothing to act on.
      // 該当項目を名指しする: フォームにはそれらの行が無いので、一般的な拒否文言だけでは
      // オペレーターは何をすればよいか分からない。
      return t('channels.editor.validation.invalidGroupEntry', {
        repositories: invalidRepositoryGroupEntries(instance).join(', '),
      });
    }
    if (code === 'policy') return t('channels.editor.validation.policy');
    return t('channels.editor.validation.required', {
      label: field ? fieldLabel(field) : t('channels.editor.instanceName'),
    });
  };

  // Re-derive only the errors already on screen, so each remedy (switch in
  // either direction, untick) retires exactly the instruction it satisfies —
  // including invalidOption, whose remedy is unticking the offending value —
  // without surfacing an error the operator never submitted. Submit stays the
  // only population site; deriving through validateChannelEditorDraft keeps
  // the daemon precedence that the parity table pins.
  //
  // 日本語
  // 既に画面に出ているエラーだけを再評価する。これにより各対処（どちら向きのスイッチ切り替えや
  // チェック外し）が、それによって満たされた指示だけをちょうど取り下げる — 該当値のチェックを外すことが
  // 対処となる invalidOption も含めて — 一方で、オペレーターがまだ送信していないエラーを表に出すことはない。
  // エラーを新たに登録するのは引き続き submit だけ。validateChannelEditorDraft を通して導出することで、
  // パリティテーブル（デーモンとの整合テスト）が固定しているデーモン側の優先順位が保たれる。
  const refreshErrors = (values: ChannelEditorDraft['values']) =>
    setErrors((current) => {
      const shown = Object.keys(current);
      if (shown.length === 0) return current;
      const validation = validateChannelEditorDraft(
        descriptor,
        { ...draft, values },
        existingNames,
        instance,
      );
      const next = { ...current };
      for (const key of shown) {
        const code = validation[key];
        if (code) {
          next[key] = validationMessage(
            descriptor.fields.find((field) => field.key === key),
            code,
          );
        } else {
          delete next[key];
        }
      }
      return next;
    });

  // 【補足】フォーム送信。検証エラーがあればエラー表示＋スクロールして終了、無ければ保存して閉じる。
  // event.preventDefault() はブラウザ既定のフォーム送信（ページ遷移）を止めるため。
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validation = validateChannelEditorDraft(
      descriptor,
      draft,
      existingNames,
      instance,
    );
    if (Object.keys(validation).length > 0) {
      // An error below the fold or on a collapsed field would otherwise be
      // invisible: open the advanced panel when needed and bring the first
      // erroring field — advanced or not — into view.
      // 画面外や折りたたまれたフィールドのエラーはそのままでは見えない: 必要なら詳細パネルを開き、
      // 最初のエラーフィールド（詳細設定かどうかに関わらず）を表示領域に入れる。
      const advancedErrorKey = Object.keys(validation).find((key) =>
        ADVANCED_FIELD_KEYS.has(key),
      );
      if (advancedErrorKey) setAdvancedOpen(true);
      setScrollToErrorKey(advancedErrorKey ?? Object.keys(validation)[0]);
      setErrors(
        Object.fromEntries(
          Object.entries(validation).map(([key, code]) => [
            key,
            validationMessage(
              descriptor.fields.find((field) => field.key === key),
              code,
            ),
          ]),
        ),
      );
      return;
    }
    setSaving(true);
    setSubmitError(undefined);
    try {
      await onSave(
        draft.name.trim(),
        buildChannelUpsertRequest(
          descriptor,
          draft,
          expectedRevision,
          instance,
        ),
      );
      if (!dismissedRef.current) onOpenChange(false);
    } catch (error) {
      setSubmitError(extractErrorDetail(error));
    } finally {
      setSaving(false);
    }
  };

  // 【補足】最新状態の再読込（リビジョン衝突時などに使う【推測】）。再読込後にダイアログを閉じる。
  const reloadLatest = async () => {
    setReloading(true);
    try {
      await onReload();
      onOpenChange(false);
    } catch (error) {
      setSubmitError(extractErrorDetail(error));
    } finally {
      setReloading(false);
    }
  };

  // 【補足】シークレット（トークン・パスワード等）フィールドの描画。保存済みなら「保持（preserve）/
  // 置換（replace）/ 消去（clear）」の操作を選ばせ、replace のときだけ入力欄を出す。必須フィールドには
  // clear を出さない。値そのものはサーバーから返ってこない（stored.present で有無だけ分かる）。
  const renderSecret = (field: DaemonChannelConfigFieldDescriptor) => {
    const id = `${formId}-${field.key}`;
    const stored = instance?.secrets[field.key];
    const secret = draft.secrets[field.key] ?? {
      operation: 'replace' as const,
      value: '',
    };
    const error = errors[field.key];
    // The GitHub channel reads a token before local gh auth, so an editable
    // token while local gh is selected would silently win over the switch.
    // GitHub チャネルはローカルの gh 認証よりも先にトークンを読むので、ローカル gh を選択中に
    // トークンが編集可能だと、スイッチの設定より黙って優先されてしまう。そのためロックする。
    const lockedByLocalGh =
      field.key === 'token' &&
      isRepositoryOnlyChannelType(descriptor.type) &&
      draft.values['useLocalGh'] === true;
    const showInput = secret.operation === 'replace' && !lockedByLocalGh;
    const operations = field.required
      ? (['preserve', 'replace'] as const)
      : (['preserve', 'replace', 'clear'] as const);
    return (
      <FieldShell
        key={field.key}
        id={id}
        label={fieldLabel(field)}
        required={field.required}
        description={fieldDescription(field)}
        hint={
          lockedByLocalGh
            ? t('channels.editor.field.github.token.localGhHint')
            : field.envResolvable
              ? t('channels.editor.environmentReference')
              : undefined
        }
        error={error}
      >
        {stored?.present ? (
          <div className={styles.secretState}>
            <span className={styles.secretStatus}>
              <CheckCircle2Icon size={15} />
              {stored.source === 'environment'
                ? t('channels.editor.secret.environment')
                : t('channels.editor.secret.stored')}
            </span>
            <div className={styles.secretActions}>
              {operations.map((operation) => (
                <Button
                  key={operation}
                  type="button"
                  size="xs"
                  variant={
                    secret.operation === operation ? 'secondary' : 'ghost'
                  }
                  disabled={lockedByLocalGh}
                  aria-pressed={secret.operation === operation}
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      secrets: {
                        ...current.secrets,
                        [field.key]:
                          operation === 'replace'
                            ? { operation, value: '' }
                            : { operation },
                      },
                    }))
                  }
                >
                  {t(`channels.editor.secret.${operation}`)}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
        {showInput ? (
          <Input
            id={id}
            type="password"
            autoComplete="new-password"
            value={secret.value ?? ''}
            aria-invalid={Boolean(error)}
            aria-required={field.required}
            placeholder={t('channels.editor.secret.placeholder', {
              label: fieldLabel(field),
            })}
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                secrets: {
                  ...current.secrets,
                  [field.key]: {
                    operation: 'replace',
                    value: event.target.value,
                  },
                },
              }))
            }
          />
        ) : null}
        {secret.operation === 'clear' ? (
          <p className={styles.hint}>{t('channels.editor.secret.clearHint')}</p>
        ) : null}
      </FieldShell>
    );
  };

  // 【補足】ディスクリプタの field.kind に応じて入力部品を切り替える汎用フィールド描画。
  // kind: secret → renderSecret、boolean → Switch、enum → Select、選択肢付き string-list → チェックボックス群、
  // record → キー/値の行エディタ（JSON 文字列として下書きに保持）、それ以外 → テキスト入力。object は描画しない。
  // update() は下書き値を更新する共通関数（multiSession を ON にすると sessionScope を 'user' に揃える）。
  const renderField = (field: DaemonChannelConfigFieldDescriptor) => {
    if (field.kind === 'object') return null;
    if (field.kind === 'secret') return renderSecret(field);
    const id = `${formId}-${field.key}`;
    const value = draft.values[field.key];
    const error = errors[field.key];
    const update = (next: string | boolean) => {
      if (field.key === 'repoFilterMode' || field.key === 'repoFilter') {
        // Both remedies retire a shown error: switching to off hides the
        // list, and typing a valid entry satisfies the instruction. Submit
        // stays the only site that populates errors.
        // どちらの対処でも表示中のエラーは取り下げられる: off に切り替えればリストが隠れ、有効な項目を
        // 入力すれば指示が満たされる。エラーを新たに登録するのは引き続き submit だけ。
        refreshErrors({ ...draft.values, [field.key]: next });
      }
      setDraft((current) => ({
        ...current,
        values: {
          ...current.values,
          [field.key]: next,
          ...(field.key === 'multiSession' && next === true
            ? { sessionScope: 'user' }
            : {}),
        },
      }));
    };
    if (field.kind === 'boolean') {
      const isLocalGhSwitch =
        field.key === 'useLocalGh' &&
        isRepositoryOnlyChannelType(descriptor.type);
      // Same prerequisite gate as prWatchEvents: name it at the field
      // instead of letting the daemon reject the whole draft after submit.
      // A stored true stays switchable OFF while gated, so turning delivery
      // off never strands the operator with a flag they cannot clear.
      //
      // 日本語
      // prWatchEvents と同じ前提条件ゲート: 送信後にデーモンが下書き全体を拒否するのではなく、
      // フィールド上で前提条件を示す。保存済みの true はゲート中でも OFF に切り替えられるので、
      // 配信を off にしたせいでオペレーターが消せないフラグに閉じ込められることはない。
      const gateField =
        field.key === 'requireBoundWatch' && descriptor.type === 'github';
      const gatedBoundWatch =
        gateField && draft.values['deliverToBoundSessions'] !== true;
      const updateSwitch = (checked: boolean) => {
        if (
          field.key === 'deliverToBoundSessions' ||
          field.key === 'requireBoundWatch'
        ) {
          // Both directions re-derive shown errors: on retires the dependency
          // instruction, off keeps a shown one instead of dropping it silently.
          // Unticking the gate is itself a remedy for its dependency error.
          // どちら向きでも表示中のエラーを再評価する: on は依存関係の指示を取り下げ、off は表示中の
          // ものを黙って消さずに残す。ゲート（依存元）のチェックを外すこと自体も依存エラーへの対処になる。
          refreshErrors({
            ...draft.values,
            [field.key]: checked,
          });
        }
        if (!isLocalGhSwitch) {
          update(checked);
          return;
        }
        // Read both outside the updater: it runs lazily during the next
        // render, by which point the ref below has already been reassigned.
        // 両方とも updater の外で読む: updater は次の描画時に遅延実行されるため、その時点では
        // 下の ref は既に再代入されている。
        // 【補足】setDraft に渡す関数（updater）は即時ではなく React の再描画時に呼ばれる点が要注意。
        const tokenBeforeToggle = draft.secrets['token'];
        const tokenToRestore = tokenBeforeLocalGh.current;
        setDraft((current) => {
          const secrets = { ...current.secrets };
          if (checked) {
            const hasToken =
              instance?.secrets['token']?.present === true ||
              Boolean(current.secrets['token']?.value?.trim());
            // A stored token outranks local gh auth; clear it so the switch
            // actually takes effect when the draft is saved.
            // 保存済みトークンはローカル gh 認証より優先されるので、下書き保存時にスイッチが実際に
            // 効くよう、トークンを消去（clear）にする。
            if (hasToken) secrets['token'] = { operation: 'clear' };
          } else if (secrets['token']?.operation === 'clear') {
            // The switch is a preference: flipping it back restores whatever
            // the operator had, including a PAT they just typed. Falling back
            // to `preserve` unconditionally would discard a new or replacement
            // token and submit the wrong credential operation.
            // スイッチは好みの設定にすぎない: 戻したときは、オペレーターが直前に入力した PAT
            // （Personal Access Token）も含めて元の状態を復元する。無条件に `preserve` に戻すと、
            // 新規・差し替えのトークンを捨てて誤った資格情報操作を送ってしまう。
            secrets['token'] =
              tokenToRestore ??
              (instance?.secrets['token']?.present
                ? { operation: 'preserve' }
                : { operation: 'replace', value: '' });
          }
          return {
            ...current,
            values: { ...current.values, [field.key]: checked },
            secrets,
          };
        });
        tokenBeforeLocalGh.current = checked ? tokenBeforeToggle : undefined;
      };
      // （下の hintId 属性に付いた英語コメントの訳）
      // 最初の描画からライブリージョンをマウントしたままにする（ゲート状態ではなくフィールドをキーにする）:
      // 既に中身が入った状態で DOM に入ったリージョンは、ヒントが現れても読み上げられないため。
      return (
        <FieldShell
          key={field.key}
          id={id}
          label={fieldLabel(field)}
          required={field.required}
          description={fieldDescription(field)}
          hint={
            gatedBoundWatch
              ? t('channels.editor.field.github.requireBoundWatch.disabledHint')
              : undefined
          }
          // Keep the live region mounted from first render (keyed off the
          // field, not the gated state): a region that enters the DOM already
          // filled is never announced when the hint appears.
          hintId={gateField ? `${id}-disabled-hint` : undefined}
          error={error}
        >
          <Switch
            id={id}
            checked={value === true}
            aria-required={field.required}
            disabled={gatedBoundWatch && value !== true}
            aria-describedby={gateField ? `${id}-disabled-hint` : undefined}
            onCheckedChange={updateSwitch}
          />
        </FieldShell>
      );
    }
    if (field.kind === 'enum') {
      return (
        <FieldShell
          key={field.key}
          id={id}
          label={fieldLabel(field)}
          required={field.required}
          description={fieldDescription(field)}
          error={error}
        >
          <Select value={String(value ?? '')} onValueChange={update}>
            <SelectTrigger
              id={id}
              className="w-full"
              aria-required={field.required}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {field.options?.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {fieldOptionLabel(field, option.value, option.label)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FieldShell>
      );
    }
    if (field.kind === 'string-list' && field.options?.length) {
      const options = field.options;
      // Same scope as the validation mirror in channel-editor-state.
      // channel-editor-state 内の検証側ミラーと同じ適用範囲。
      const watchField =
        field.key === 'prWatchEvents' && descriptor.type === 'github';
      const gated =
        watchField && draft.values['deliverToBoundSessions'] !== true;
      const selected = toList(String(value ?? ''));
      // The adapter matches these values case-insensitively, so a stored
      // `COMMENT` has to tick the canonical `comment` box instead of rendering
      // a second, stray entry beside it.
      // アダプターはこれらの値を大文字小文字を区別せずに照合するので、保存済みの `COMMENT` は
      // 横に余計な 2 つ目の項目を出すのではなく、正規形の `comment` のチェックボックスにチェックを付ける必要がある。
      const selectedKeys = new Set(
        selected.map((entry) => entry.toLowerCase()),
      );
      const known = new Set(
        options.map((option) => option.value.toLowerCase()),
      );
      // Values written by hand that the descriptor does not know stay visible
      // and removable instead of disappearing on the next save.
      // ディスクリプタが知らない手書きの値は、次の保存で消えるのではなく、表示されて削除できる状態で残す。
      const stored = selected.filter(
        (entry) => !known.has(entry.toLowerCase()),
      );
      const toggleValue = (target: string, checked: boolean) => {
        const next = new Set(selectedKeys);
        if (checked) next.add(target.toLowerCase());
        else next.delete(target.toLowerCase());
        const joined = [
          ...options
            .map((option) => option.value)
            .filter((entry) => next.has(entry.toLowerCase())),
          ...stored.filter((entry) => next.has(entry.toLowerCase())),
        ].join(', ');
        // Unticking is a remedy too: re-derive so a satisfied instruction
        // retires without waiting for a second Save.
        // チェックを外すのも対処の一つ: 再評価して、満たされた指示が 2 回目の保存を待たずに取り下げられるようにする。
        if (watchField) {
          refreshErrors({ ...draft.values, [field.key]: joined });
        }
        update(joined);
      };
      return (
        <FieldShell
          key={field.key}
          id={id}
          label={fieldLabel(field)}
          required={field.required}
          description={fieldDescription(field)}
          hint={
            gated
              ? t('channels.editor.field.github.prWatchEvents.disabledHint')
              : undefined
          }
          hintId={watchField ? `${id}-disabled-hint` : undefined}
          error={error}
        >
          <div
            id={id}
            className={styles.optionGrid}
            role="group"
            aria-label={fieldLabel(field)}
            aria-describedby={gated ? `${id}-disabled-hint` : undefined}
          >
            {[
              ...options,
              ...stored.map((entry) => ({ value: entry, label: entry })),
            ].map((option) => {
              const isSelected = selectedKeys.has(option.value.toLowerCase());
              // A stored selection stays clearable while gated, so turning
              // delivery off never strands the operator with events they
              // cannot remove.
              // 保存済みの選択はゲート中でも外せるので、配信を off にしたせいで消せないイベントに
              // 閉じ込められることはない。
              const optionDisabled = gated && !isSelected;
              const optionLabel = fieldOptionLabel(
                field,
                option.value,
                option.label,
              );
              return (
                <label
                  key={option.value}
                  className={styles.optionRow}
                  data-selected={isSelected}
                  data-disabled={optionDisabled}
                >
                  <input
                    type="checkbox"
                    className={styles.optionCheckbox}
                    checked={isSelected}
                    disabled={optionDisabled}
                    onChange={(event) =>
                      toggleValue(option.value, event.target.checked)
                    }
                  />
                  <span className={styles.optionLabel}>{optionLabel}</span>
                </label>
              );
            })}
          </div>
        </FieldShell>
      );
    }
    if (field.kind === 'record') {
      let record: Record<string, string> = {};
      if (typeof value === 'string' && value) {
        try {
          const parsed: unknown = JSON.parse(value);
          if (isRecord(parsed)) {
            record = Object.fromEntries(
              Object.entries(parsed).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === 'string',
              ),
            );
          }
        } catch {
          /* malformed — render empty */
          // 不正な JSON — 空として描画する
        }
      }
      const options = field.options ?? [];
      const optionByKey = new Map(
        options.map((option) => [option.value, option]),
      );
      const labelKey =
        FIELD_LABEL_KEYS[descriptor.type]?.[field.key] ??
        SHARED_FIELD_LABEL_KEYS[field.key];
      const translateWithFallback = (suffix: string, fallback: string) => {
        if (!labelKey) return fallback;
        const key = `${labelKey}.${suffix}`;
        const translated = t(key);
        return translated !== key ? translated : fallback;
      };
      // Translated description, else the descriptor's own, else a
      // descriptive option label (GitLab spells the meaning into the label).
      // 翻訳済みの説明、無ければディスクリプタ自身の説明、それも無ければ説明的な選択肢ラベル
      // （GitLab はラベルに意味を書き込んでいる）を使う。
      const optionDescription = (key: string): string => {
        const option = optionByKey.get(key);
        const translated = translateWithFallback(
          `optionDescription.${key}`,
          '',
        );
        if (translated) return translated;
        if (option?.description) return option.description;
        const optionLabel = option
          ? fieldOptionLabel(field, option.value, option.label)
          : '';
        return optionLabel !== key ? optionLabel : '';
      };
      // Empty values stay in the draft while editing so a freshly added or
      // cleared row keeps its place; the explicit remove button deletes the
      // key, and the save serializer (parseRouteRecord) filters empty values
      // regardless, so no empty entry can reach the channel validators.
      //
      // 日本語
      // 編集中は空の値も下書きに残し、追加したばかりの行や空にした行の位置が保たれるようにする。
      // キーを削除するのは明示的な削除ボタンで、保存時のシリアライザ（parseRouteRecord）はいずれにせよ
      // 空の値を除外するので、空の項目がチャネルの検証器に届くことはない。
      const writeRecord = (next: Record<string, string>) => {
        update(JSON.stringify(next));
      };
      const setEntry = (key: string, val: string) => {
        writeRecord({ ...record, [key]: val });
      };
      const removeEntry = (key: string) => {
        const next = { ...record };
        delete next[key];
        writeRecord(next);
      };
      // Same gate as prWatchEvents: name the prerequisite at the field
      // instead of surfacing a raw daemon rejection after submit. Stored
      // rows stay editable and removable while gated.
      // prWatchEvents と同じゲート: 送信後にデーモンの生の拒否を表示するのではなく、フィールド上で
      // 前提条件を示す。保存済みの行はゲート中でも編集・削除できる。
      // 【補足】available は未追加の選択肢。option.group が連続するものを 1 グループにまとめて Select に出す。
      const gated =
        field.key === 'boundSessionActions' &&
        descriptor.type === 'github' &&
        draft.values['deliverToBoundSessions'] !== true;
      const available = options.filter((option) => !(option.value in record));
      const groups: Array<{
        name: string | undefined;
        options: typeof available;
      }> = [];
      for (const option of available) {
        const last = groups[groups.length - 1];
        if (last && last.name === option.group) last.options.push(option);
        else groups.push({ name: option.group, options: [option] });
      }
      const renderOption = (option: (typeof available)[number]) => {
        const label = fieldOptionLabel(field, option.value, option.label);
        const description = optionDescription(option.value);
        return (
          <SelectItem key={option.value} value={option.value}>
            <span className={styles.recordOption}>
              <span>{label}</span>
              {description && description !== label ? (
                <span className={styles.recordOptionDescription}>
                  {description}
                </span>
              ) : null}
            </span>
          </SelectItem>
        );
      };
      const recordKeys = Object.keys(record);
      return (
        <FieldShell
          key={field.key}
          id={id}
          label={fieldLabel(field)}
          required={field.required}
          description={fieldDescription(field)}
          hint={
            gated
              ? t(
                  'channels.editor.field.github.boundSessionActions.disabledHint',
                )
              : undefined
          }
          hintId={gated ? `${id}-disabled-hint` : undefined}
          error={error}
        >
          <div className={styles.recordFields}>
            {recordKeys.length === 0 ? (
              <p className={styles.recordEmpty}>
                {translateWithFallback(
                  'empty',
                  t('channels.editor.record.empty'),
                )}
              </p>
            ) : null}
            {recordKeys.map((key) => {
              const description = optionDescription(key);
              return (
                <div key={key} className={styles.recordRow}>
                  <div className={styles.recordRowHeader}>
                    <Label
                      htmlFor={`${id}-${key}`}
                      className={styles.recordLabel}
                    >
                      {key}
                    </Label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('channels.editor.record.remove', { key })}
                      title={t('channels.editor.record.remove', { key })}
                      onClick={() => removeEntry(key)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                  {description ? (
                    <p className={styles.recordDescription}>{description}</p>
                  ) : null}
                  <Textarea
                    id={`${id}-${key}`}
                    value={record[key] ?? ''}
                    onChange={(event) => setEntry(key, event.target.value)}
                  />
                </div>
              );
            })}
            {options.length > 0 ? (
              <Select
                value=""
                disabled={gated || available.length === 0}
                onValueChange={(key) => setEntry(key, '')}
              >
                <SelectTrigger
                  id={id}
                  className="w-full"
                  aria-describedby={gated ? `${id}-disabled-hint` : undefined}
                >
                  <SelectValue
                    placeholder={translateWithFallback(
                      'addPlaceholder',
                      t('channels.editor.record.addPlaceholder'),
                    )}
                  />
                </SelectTrigger>
                <SelectContent>
                  {groups.map((group) =>
                    group.name === undefined ? (
                      group.options.map(renderOption)
                    ) : (
                      <SelectGroup key={group.name}>
                        <SelectLabel>
                          {translateWithFallback(
                            `group.${group.name}`,
                            group.name,
                          )}
                        </SelectLabel>
                        {group.options.map(renderOption)}
                      </SelectGroup>
                    ),
                  )}
                </SelectContent>
              </Select>
            ) : null}
          </div>
        </FieldShell>
      );
    }
    if (field.kind === 'string' && field.multiline) {
      return (
        <FieldShell
          key={field.key}
          id={id}
          label={fieldLabel(field)}
          required={field.required}
          description={fieldDescription(field)}
          error={error}
        >
          <Textarea
            id={id}
            value={String(value ?? '')}
            aria-invalid={Boolean(error)}
            aria-required={field.required}
            onChange={(event) => update(event.target.value)}
          />
        </FieldShell>
      );
    }
    return (
      <FieldShell
        key={field.key}
        id={id}
        label={fieldLabel(field)}
        required={field.required}
        description={fieldDescription(field)}
        hint={
          field.envResolvable
            ? t('channels.editor.environmentReference')
            : undefined
        }
        error={error}
      >
        <Input
          id={id}
          type={field.kind === 'number' ? 'number' : 'text'}
          value={String(value ?? '')}
          placeholder={
            FIELD_PLACEHOLDER_KEYS[`${descriptor.type}.${field.key}`]
          }
          aria-invalid={Boolean(error)}
          aria-required={field.required}
          onChange={(event) => update(event.target.value)}
        />
      </FieldShell>
    );
  };

  // 【補足】リポジトリ単位の上書き設定（requireMention / senders / allowedUsers）を部分更新する。
  // `Partial<T>` は T の全プロパティを省略可能にした型（パッチ用途）。
  const updateGroupOverride = (
    repositoryId: string,
    patch: Partial<ChannelGroupOverrideDraft>,
  ) => {
    setDraft((current) => {
      const existing =
        current.groupOverrides[repositoryId] ?? EMPTY_GROUP_OVERRIDE;
      return {
        ...current,
        groupOverrides: {
          ...current.groupOverrides,
          [repositoryId]: { ...existing, ...patch },
        },
      };
    });
  };

  // 【補足】GitHub / GitLab チャネルで、リポジトリ許可リストに挙げた各リポジトリの個別設定 UI を描く。
  // 各項目は「継承（inherit）」が既定で、チャネル全体（ワイルドカード `*` グループ）の設定を引き継ぐ。
  // 例: requireMention（ボットへのメンション必須か）、senders（open / allowlist）、allowlist 時の発言者リスト。
  const renderRepositoryOverrides = () => {
    const repositories = repositoryAllowlistIds(
      draft.allowedGroupIds,
      descriptor.type,
    );
    if (repositories.length === 0) return null;
    // Speakers are GitHub logins or GitLab usernames; only the copy differs.
    // 発言者は GitHub のログイン名か GitLab のユーザー名。違うのは文言だけ。
    const speakerCopyKey =
      descriptor.type === 'gitlab'
        ? 'channels.editor.field.gitlab.repositorySpeakers'
        : 'channels.editor.field.github.repositorySpeakers';
    const groups = instance?.config['groups'];
    // Fold the stored keys the same way the save path does, so a mixed-case
    // stored repository still finds its own row.
    // 保存処理と同じ方法で保存済みキーを（小文字に）正規化する。大文字小文字が混在した
    // 保存済みリポジトリでも、自分の行を見つけられるようにするため。
    const storedGroups = isRecord(groups)
      ? Object.fromEntries(
          Object.entries(groups).map(([key, value]) => [
            key.toLowerCase(),
            value,
          ]),
        )
      : {};
    const wildcard = isRecord(storedGroups['*']) ? storedGroups['*'] : {};
    const inheritedRequireMention =
      typeof wildcard['requireMention'] === 'boolean'
        ? wildcard['requireMention']
        : true;
    const inheritedSenders = draft.groupSenders || defaultGroupSenders();
    return (
      <div className={styles.repositoryList}>
        <p className={styles.repositoryListTitle}>
          {t('channels.editor.field.github.repositorySettings')}
        </p>
        <p className={styles.fieldDescription}>
          {t('channels.editor.field.github.repositorySettings.description')}
        </p>
        {repositories.map((repositoryId) => {
          const override =
            draft.groupOverrides[repositoryId] ?? EMPTY_GROUP_OVERRIDE;
          const effectiveSenders = override.senders || inheritedSenders;
          const storedGroup = isRecord(storedGroups[repositoryId])
            ? storedGroups[repositoryId]
            : {};
          // The hint promises what an EMPTY box will do, so ask the projection
          // about that hypothetical rather than about the current draft. A
          // stored list under an inherited policy is deleted when the box is
          // cleared, handing the repository back the channel-wide members —
          // asking about the untouched draft would promise "nobody" instead.
          //
          // 日本語
          // ヒントは「入力欄を空にしたらどうなるか」を約束するものなので、現在の下書きではなくその仮定について
          // projectRepositoryGroup に問い合わせる。継承ポリシーの下で保存されたリストは、入力欄を空にすると
          // 削除され、リポジトリにはチャネル全体のメンバーが戻る — 手を付けていない下書きについて問い合わせると、
          // 代わりに「誰も発言できない」と約束してしまう。
          const ownsSpeakerList = Array.isArray(
            projectRepositoryGroup(storedGroup, {
              ...override,
              allowedUsers: '',
            })['allowedUsers'],
          );
          const headingId = `${formId}-repo-${repositoryId}`;
          const mentionId = `${formId}-mention-${repositoryId}`;
          const sendersId = `${formId}-senders-${repositoryId}`;
          const speakersId = `${formId}-speakers-${repositoryId}`;
          // （下の return 直後にある英語コメントの訳）
          // 自身の見出しでラベル付けする。複数のリポジトリが並んだときに、繰り返し現れる同名の
          // 入力部品を区別できるようにするため。
          return (
            // Labelled by its own heading so the repeated control names are
            // distinguishable once more than one repository is listed.
            <div
              key={repositoryId}
              className={styles.repositoryRow}
              role="group"
              aria-labelledby={headingId}
            >
              <h4 id={headingId} className={styles.repositoryName}>
                {repositoryId}
              </h4>
              <FieldShell
                id={mentionId}
                label={t('channels.editor.field.github.requireMention')}
              >
                <Select
                  value={override.requireMention || 'inherit'}
                  onValueChange={(value) =>
                    updateGroupOverride(repositoryId, {
                      requireMention:
                        value === 'inherit'
                          ? ''
                          : (value as ChannelGroupOverrideDraft['requireMention']),
                    })
                  }
                >
                  <SelectTrigger id={mentionId} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">
                      {t(
                        inheritedRequireMention
                          ? 'channels.editor.field.github.requireMention.inheritOn'
                          : 'channels.editor.field.github.requireMention.inheritOff',
                      )}
                    </SelectItem>
                    <SelectItem value="true">
                      {t('channels.editor.field.github.requireMention.on')}
                    </SelectItem>
                    <SelectItem value="false">
                      {t('channels.editor.field.github.requireMention.off')}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </FieldShell>
              <FieldShell
                id={sendersId}
                label={t('channels.editor.field.github.repositorySenders')}
              >
                <Select
                  value={override.senders || 'inherit'}
                  onValueChange={(value) =>
                    updateGroupOverride(repositoryId, {
                      senders:
                        value === 'inherit'
                          ? ''
                          : (value as ChannelGroupOverrideDraft['senders']),
                    })
                  }
                >
                  <SelectTrigger id={sendersId} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">
                      {t(
                        inheritedSenders === 'allowlist'
                          ? 'channels.editor.field.github.repositorySenders.inheritAllowlist'
                          : 'channels.editor.field.github.repositorySenders.inheritOpen',
                      )}
                    </SelectItem>
                    <SelectItem value="open">
                      {t('channels.editor.field.github.repositorySenders.open')}
                    </SelectItem>
                    <SelectItem value="allowlist">
                      {t(
                        'channels.editor.field.github.repositorySenders.allowlist',
                      )}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </FieldShell>
              {effectiveSenders === 'allowlist' ? (
                <FieldShell
                  id={speakersId}
                  label={t('channels.editor.field.github.repositorySpeakers')}
                  description={t(
                    ownsSpeakerList
                      ? `${speakerCopyKey}.description`
                      : `${speakerCopyKey}.inherited`,
                  )}
                >
                  <Input
                    id={speakersId}
                    value={override.allowedUsers}
                    placeholder={t(
                      'channels.editor.field.github.repositorySpeakers.placeholder',
                    )}
                    onChange={(event) =>
                      updateGroupOverride(repositoryId, {
                        allowedUsers: event.target.value,
                      })
                    }
                  />
                </FieldShell>
              ) : null}
            </div>
          );
        })}
      </div>
    );
  };

  // 【補足】グループポリシーを変えてリポジトリ個別設定の UI が隠れても、保存済みの個別設定が残る（効き続ける/
  // 無効のまま保持される）ことを警告表示する。policy は呼び出し元が判定したグループポリシー。
  const renderRetainedRepositoryOverrides = (policy: string) => {
    // Read the list back from the request this save builds, not from storage:
    // a repository typed during this visit is written by the save but absent
    // from the stored groups, and announcing only stored entries would let the
    // dialog report success without naming it.
    // 一覧は保存済みデータではなく、この保存が組み立てるリクエストから読み戻す: 今回の編集中に入力した
    // リポジトリは保存で書き込まれるが保存済みグループには無いので、保存済みだけを告知すると、
    // それを名指ししないままダイアログが成功を報告してしまう。
    const retained = retainedRepositorySettings(descriptor, draft, instance);
    // Under open/pairing the runtime resolves per-repository senders and
    // requireMention without consulting groupPolicy, so an entry that can still
    // restrict someone keeps deciding who may drive the agent — but an
    // `allowedUsers` array beside an inherited `open` policy restricts nobody,
    // and naming it as "still applying" would be false. Under disabled the group
    // gate drops every envelope before either lookup, so every retained entry is
    // kept but inert. The policy is the caller's, so the copy cannot disagree
    // with the gate that decided to show this alert.
    //
    // 日本語
    // open / pairing の下では、実行時にリポジトリ単位の senders と requireMention を groupPolicy を見ずに
    // 解決するので、まだ誰かを制限しうる項目は引き続き「誰がエージェントを操作できるか」を決める —
    // ただし継承した `open` ポリシーの横にある `allowedUsers` 配列は誰も制限しないので、それを
    // 「まだ適用中」と名指しするのは誤り。disabled の下ではグループゲートがどちらの参照よりも前に
    // すべてのエンベロープ（受信メッセージ）を捨てるので、保持された項目はすべて残るが効果は無い。
    // ポリシーは呼び出し元のものを使うので、文言がこの警告を出すと決めたゲートと食い違うことはない。
    const disabled = policy === 'disabled';
    const named = disabled
      ? retained.map((entry) => entry.repositoryId)
      : retained.filter((entry) => entry.applies).map((e) => e.repositoryId);
    if (named.length === 0) return null;
    const variant = disabled ? '.disabled' : '';
    return (
      <Alert>
        <KeyRoundIcon />
        <AlertTitle>
          {t(
            `channels.editor.field.github.retainedRepositorySettings${variant}.title`,
          )}
        </AlertTitle>
        <AlertDescription>
          {t(
            `channels.editor.field.github.retainedRepositorySettings${variant}.description`,
            { repositories: named.join(', ') },
          )}
        </AlertDescription>
      </Alert>
    );
  };

  // 【補足】ダイアログの描画構成（上から順に）:
  // 1. ヘッダー（プラットフォームのマーク・タイトル・全画面切り替え）
  // 2. 保存エラー（「最新を再読込」ボタン付き）
  // 3. 識別情報（チャネル名・保存先ワークスペース。既存チャネルでは変更不可）
  // 4. WeChat ログイン（weixin のみ）、資格情報 / 接続セクション
  // 5. バウンドセッション、セッション設定（sessionScope はラジオボタン）
  // 6. アクセス制御（private / group ポリシー、許可リスト、リポジトリ個別設定、QR ログイン、ペアリング）
  // 7. 詳細設定（折りたたみ）、フッター（キャンセル / 保存）
  // 保存ボタンは expectedRevision が無い（チャネル一覧の取得前）と押せない。
  //
  // （詳細設定パネル内の JSX コメント `{/* Heading outside the trigger ... */}` の訳）
  // 見出しはトリガーの外に置く: ARIA ではボタンの子孫は表示専用（presentational）として扱われるので、
  // ボタン内の span にタイトルを置くと見出しナビゲーションから見えなくなるため。
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) dismissedRef.current = true;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className={
          fullscreen
            ? 'flex h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] flex-col p-5 sm:max-w-[calc(100vw-2rem)]'
            : 'max-w-[calc(100%-2rem)] p-5 sm:max-w-xl'
        }
      >
        <DialogHeader>
          <div className={styles.platformHeader}>
            <span className={styles.platformMark} aria-hidden="true">
              {PLATFORM_MARKS[descriptor.type] ??
                descriptor.displayName[0]?.toUpperCase() ??
                '?'}
            </span>
            <div className={styles.platformHeaderText}>
              <DialogTitle>
                {t(
                  instance
                    ? 'channels.editor.editTitle'
                    : 'channels.editor.addTitle',
                  {
                    platform:
                      descriptor.type === 'generic-webhook'
                        ? t('channels.platform.name.generic-webhook')
                        : descriptor.displayName,
                  },
                )}
              </DialogTitle>
              <DialogDescription className="mt-1">
                {t(
                  descriptor.outboundOnly
                    ? 'channels.statusDescription.outbound'
                    : instance
                      ? 'channels.editor.editDescription'
                      : 'channels.editor.addDescription',
                )}
              </DialogDescription>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={styles.fullscreenToggle}
              onClick={() => setFullscreen((value) => !value)}
              aria-label={t(
                fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
              )}
              aria-pressed={fullscreen}
              title={t(
                fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
              )}
            >
              {fullscreen ? <ShrinkIcon /> : <ExpandIcon />}
            </Button>
          </div>
        </DialogHeader>
        <form
          className={
            fullscreen ? `${styles.form} ${styles.formFullscreen}` : styles.form
          }
          onSubmit={submit}
        >
          <div
            className={
              fullscreen
                ? `${styles.body} ${styles.bodyFullscreen}`
                : styles.body
            }
          >
            {submitError ? (
              <Alert variant="destructive">
                <KeyRoundIcon />
                <AlertTitle>{t('channels.editor.saveError')}</AlertTitle>
                <AlertDescription>{submitError}</AlertDescription>
                <Button
                  className="mt-2 w-fit"
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={reloading}
                  onClick={() => void reloadLatest()}
                >
                  {reloading ? <Spinner /> : null}
                  {t('channels.editor.reloadLatest')}
                </Button>
              </Alert>
            ) : null}

            <section className={styles.section}>
              <h3 className={styles.sectionHeading}>
                {t('channels.editor.section.identity')}
              </h3>
              <FieldShell
                id={`${formId}-name`}
                label={t('channels.editor.instanceName')}
                required
                error={errors['name']}
              >
                <Input
                  id={`${formId}-name`}
                  value={draft.name}
                  disabled={Boolean(instance)}
                  aria-invalid={Boolean(errors['name'])}
                  aria-required
                  placeholder={t('channels.editor.instanceNamePlaceholder')}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      name: event.target.value,
                    }))
                  }
                />
              </FieldShell>
              <FieldShell
                id={`${formId}-workspace`}
                label={t('channels.editor.workspace')}
                required
                description={t(
                  instance
                    ? 'channels.editor.workspace.lockedDescription'
                    : 'channels.editor.workspace.description',
                )}
              >
                <Select
                  value={workspaceCwd}
                  disabled={Boolean(instance) || workspaceLoading || saving}
                  onValueChange={onWorkspaceChange}
                >
                  <SelectTrigger
                    id={`${formId}-workspace`}
                    className="w-full"
                    aria-required
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {workspaces.map((entry) => (
                      <SelectItem
                        key={entry.id}
                        value={entry.cwd}
                        disabled={!entry.trusted}
                      >
                        {workspaceLabel(entry)}
                        {entry.primary
                          ? ` · ${t('channels.workspace.primary')}`
                          : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FieldShell>
            </section>

            {descriptor.type === 'weixin' && weixinLogin ? (
              <section className={styles.section}>
                <h3 className={styles.sectionHeading}>
                  {t('channels.editor.section.credentials')}
                </h3>
                <WeixinLoginPanel api={weixinLogin} />
              </section>
            ) : null}

            {(['credentials', 'connection'] as const).map((section) => {
              const sectionFields = credentialFields.filter(
                (field) =>
                  fieldSectionKey(field) === section &&
                  // The repository list only means something while a filter
                  // mode is active; validation is gated on the same
                  // predicate, so the hidden field can never strand a save.
                  // リポジトリ一覧はフィルターモードが有効なときにだけ意味を持つ。検証も同じ条件で
                  // ゲートされているので、隠れたフィールドのせいで保存できなくなることはない。
                  !(
                    field.key === 'repoFilter' &&
                    isRepositoryOnlyChannelType(descriptor.type) &&
                    !isRepoFilterActive(draft.values['repoFilterMode'])
                  ),
              );
              if (sectionFields.length === 0) return null;
              return (
                <section key={section} className={styles.section}>
                  <h3 className={styles.sectionHeading}>
                    {t(`channels.editor.section.${section}`)}
                  </h3>
                  {sectionFields.map(renderField)}
                </section>
              );
            })}

            {!descriptor.outboundOnly && boundSessionFields.length > 0 ? (
              <section className={styles.settingsPanel}>
                <div className={styles.settingsPanelHeader}>
                  <h3 className={styles.settingsPanelTitle}>
                    {t('channels.editor.section.boundSessions')}
                  </h3>
                  <p className={styles.settingsPanelDescription}>
                    {t('channels.editor.section.boundSessions.description')}
                  </p>
                </div>
                {boundSessionFields.map(renderField)}
              </section>
            ) : null}

            {!descriptor.outboundOnly && sessionFields.length > 0 ? (
              <section className={styles.settingsPanel}>
                <h3 className={styles.settingsPanelTitle}>
                  {t('channels.editor.section.session')}
                </h3>
                {sessionScopeField ? (
                  <div className={styles.sessionScopeField}>
                    <span className={styles.sessionScopeLabel}>
                      {t('channels.editor.session.isolation')}
                    </span>
                    <RadioGroup
                      className={styles.sessionScopeControl}
                      value={String(draft.values[sessionScopeField.key] ?? '')}
                      aria-label={t('channels.editor.session.isolation')}
                      aria-invalid={Boolean(errors[sessionScopeField.key])}
                      aria-required={sessionScopeField.required}
                      onValueChange={(value) =>
                        setDraft((current) => ({
                          ...current,
                          values: {
                            ...current.values,
                            [sessionScopeField.key]: value,
                          },
                        }))
                      }
                    >
                      {sessionScopeOptions.map((option) => (
                        <Label
                          key={option.value}
                          htmlFor={`${formId}-${sessionScopeField.key}-${option.value}`}
                          className={styles.sessionScopeOption}
                          data-selected={
                            draft.values[sessionScopeField.key] === option.value
                          }
                        >
                          <RadioGroupItem
                            id={`${formId}-${sessionScopeField.key}-${option.value}`}
                            className={styles.sessionScopeRadio}
                            value={option.value}
                          />
                          <span>
                            {fieldOptionLabel(
                              sessionScopeField,
                              option.value,
                              option.label,
                            )}
                          </span>
                        </Label>
                      ))}
                    </RadioGroup>
                    <p
                      className={styles.sessionScopeDescription}
                      aria-live="polite"
                    >
                      {t(
                        `channels.editor.field.shared.sessionScope.detail.${String(
                          draft.values[sessionScopeField.key] ?? 'user',
                        )}`,
                      )}
                    </p>
                    {errors[sessionScopeField.key] ? (
                      <p role="alert" className="text-xs text-destructive">
                        {errors[sessionScopeField.key]}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {remainingSessionFields.map(renderField)}
              </section>
            ) : null}

            {(() => {
              if (descriptor.outboundOnly) return null;
              const repositoryOnly = isRepositoryOnlyChannelType(
                descriptor.type,
              );
              // GitLab allowlists nested project paths; GitHub lists owner/repo.
              // GitLab はネストしたプロジェクトパスを許可リストに入れ、GitHub は owner/repo を並べる。
              const repositoryAllowlistKey =
                descriptor.type === 'gitlab'
                  ? 'channels.editor.field.gitlab.allowedRepos'
                  : 'channels.editor.field.github.allowedRepos';
              const privateOnly = isPrivateOnlyChannelType(descriptor.type);
              const descriptorPolicy = hasDescriptorPrivatePolicy(descriptor);
              const effectivePolicy = repositoryOnly
                ? ''
                : descriptorPolicy
                  ? String(draft.values['privatePolicy'] ?? '')
                  : draft.privatePolicy;
              const showRadioGroup = !descriptorPolicy && !repositoryOnly;
              const descriptorGroupPolicy =
                hasDescriptorGroupPolicy(descriptor);
              // Mirror of the repository-only branch above. The draft skip is
              // what normally keeps this empty: it omits groupPolicy from
              // draft.values, so the descriptor arm below reads ''. This
              // ternary is the guard for the other arm — if the descriptor ever
              // lacked the injected field, the fallback would read the STORED
              // config, and a stored 'pairing' must not resurrect the panel.
              //
              // 日本語
              // 上のリポジトリ専用分岐のミラー。通常これを空に保っているのは下書き側のスキップで、
              // draft.values から groupPolicy を除外するので、下の descriptor 側の分岐は '' を読む。
              // この三項演算子はもう一方の分岐のためのガード — もしディスクリプタに注入されたフィールドが
              // 無かった場合、フォールバックは「保存済み」設定を読むことになり、保存済みの 'pairing' で
              // ペアリングパネルを復活させてはならない。
              // 【補足】ポリシー: disabled=拒否 / allowlist=許可リストのみ / pairing=ペアリング承認制 / open=誰でも。
              // privatePolicy は 1 対 1 の会話、groupPolicy はグループ（GitHub/GitLab ではリポジトリ）向け。
              // ペアリングパネルは保存済みポリシーが pairing のときだけ表示し、未保存なら「先に保存」を案内する。
              const effectiveGroupPolicy = privateOnly
                ? ''
                : descriptorGroupPolicy
                  ? String(draft.values['groupPolicy'] ?? '')
                  : String(instance?.config.groupPolicy ?? '');
              const showPairing =
                effectivePolicy === 'pairing' ||
                effectiveGroupPolicy === 'pairing';
              const visibleAccessFields = accessFields.filter(
                (field) =>
                  field.key !== 'operators' &&
                  !(repositoryOnly && PRIVATE_ONLY_FIELD_KEYS.has(field.key)) &&
                  !(privateOnly && GROUP_ONLY_FIELD_KEYS.has(field.key)) &&
                  (field.key !== 'allowedUsers' ||
                    effectivePolicy === 'allowlist' ||
                    effectivePolicy === 'pairing'),
              );
              const operatorsField = accessFields.find(
                (field) => field.key === 'operators',
              );
              const showGroupSenders =
                descriptorGroupPolicy &&
                effectiveGroupPolicy !== '' &&
                effectiveGroupPolicy !== 'disabled';
              const effectiveGroupSenders =
                draft.groupSenders || defaultGroupSenders();
              if (
                !showRadioGroup &&
                visibleAccessFields.length === 0 &&
                !showGroupSenders &&
                !operatorsField &&
                !showPairing
              ) {
                return null;
              }
              return (
                <section className={styles.settingsPanel}>
                  <div className={styles.settingsPanelHeader}>
                    <h3 className={styles.settingsPanelTitle}>
                      {t('channels.editor.section.access')}
                    </h3>
                    <p className={styles.settingsPanelDescription}>
                      {t('channels.editor.section.access.description')}
                    </p>
                  </div>
                  {showRadioGroup ? (
                    <>
                      <RadioGroup
                        className={styles.policyGrid}
                        value={draft.privatePolicy}
                        aria-invalid={Boolean(errors['privatePolicy'])}
                        onValueChange={(value) =>
                          setDraft((current) => ({
                            ...current,
                            privatePolicy:
                              value === 'disabled' ||
                              value === 'allowlist' ||
                              value === 'pairing' ||
                              value === 'open'
                                ? value
                                : '',
                          }))
                        }
                      >
                        {(
                          ['disabled', 'allowlist', 'pairing', 'open'] as const
                        ).map((policy) => (
                          <Label
                            key={policy}
                            className={styles.policyCard}
                            data-selected={draft.privatePolicy === policy}
                          >
                            <RadioGroupItem value={policy} />
                            <span className={styles.policyCopy}>
                              <span className={styles.policyTitle}>
                                {t(`channels.editor.policy.${policy}.title`)}
                              </span>
                              <span className={styles.policyDescription}>
                                {t(
                                  `channels.editor.policy.${policy}.description`,
                                )}
                              </span>
                            </span>
                          </Label>
                        ))}
                      </RadioGroup>
                      {errors['privatePolicy'] ? (
                        <p role="alert" className="text-xs text-destructive">
                          {errors['privatePolicy']}
                        </p>
                      ) : null}
                    </>
                  ) : null}
                  {visibleAccessFields.map(renderField)}
                  {effectiveGroupPolicy === 'allowlist' ? (
                    <FieldShell
                      id={`${formId}-allowedGroupIds`}
                      label={t(
                        repositoryOnly
                          ? repositoryAllowlistKey
                          : 'channels.editor.field.shared.allowedGroupIds',
                      )}
                      description={t(
                        repositoryOnly
                          ? `${repositoryAllowlistKey}.description`
                          : 'channels.editor.field.shared.allowedGroupIds.description',
                      )}
                      error={errors['allowedGroupIds']}
                    >
                      <Input
                        id={`${formId}-allowedGroupIds`}
                        value={draft.allowedGroupIds}
                        aria-invalid={Boolean(errors['allowedGroupIds'])}
                        placeholder={t(
                          repositoryOnly
                            ? `${repositoryAllowlistKey}.placeholder`
                            : 'channels.editor.field.shared.allowedGroupIds.placeholder',
                        )}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            allowedGroupIds: event.target.value,
                          }))
                        }
                      />
                    </FieldShell>
                  ) : null}
                  {repositoryOnly && effectiveGroupPolicy === 'allowlist'
                    ? renderRepositoryOverrides()
                    : null}
                  {repositoryOnly && effectiveGroupPolicy !== 'allowlist'
                    ? renderRetainedRepositoryOverrides(effectiveGroupPolicy)
                    : null}
                  {showGroupSenders ? (
                    <FieldShell
                      id={`${formId}-groupSenders`}
                      label={t('channels.editor.field.shared.groupSenders')}
                      description={t(
                        'channels.editor.field.shared.groupSenders.description',
                      )}
                    >
                      <Select
                        value={effectiveGroupSenders}
                        onValueChange={(value) =>
                          setDraft((current) => ({
                            ...current,
                            groupSenders: value as ChannelGroupSenders,
                          }))
                        }
                      >
                        <SelectTrigger
                          id={`${formId}-groupSenders`}
                          className="w-full"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {GROUP_SENDERS_OPTIONS.map((option) => (
                            <SelectItem key={option} value={option}>
                              {t(
                                `channels.editor.field.shared.groupSenders.option.${option}`,
                              )}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </FieldShell>
                  ) : null}
                  {showGroupSenders && effectiveGroupSenders === 'allowlist' ? (
                    <FieldShell
                      id={`${formId}-groupAllowedUsers`}
                      label={t(
                        'channels.editor.field.shared.groupAllowedUsers',
                      )}
                      description={t(
                        'channels.editor.field.shared.groupAllowedUsers.description',
                      )}
                    >
                      <Input
                        id={`${formId}-groupAllowedUsers`}
                        value={draft.groupAllowedUsers}
                        placeholder={t(
                          'channels.editor.field.shared.groupAllowedUsers.placeholder',
                        )}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            groupAllowedUsers: event.target.value,
                          }))
                        }
                      />
                    </FieldShell>
                  ) : null}
                  {operatorsField ? renderField(operatorsField) : null}
                  {descriptor.supportsQrLogin && instance && qrLoginActions ? (
                    <ChannelQrLogin
                      channelName={instance.name}
                      actions={qrLoginActions}
                      onBound={() => {
                        // The draft was seeded from the pre-bind instance, so
                        // saving it would submit the old empty credentials and
                        // clear the binding just made. Close instead of leaving
                        // a stale draft over a changed store.
                        // 下書きはバインド前のインスタンスから作られているので、それを保存すると古い空の
                        // 資格情報が送られ、今作ったバインドを消してしまう。変更されたストアの上に古い
                        // 下書きを残すのではなく、ダイアログを閉じる。
                        void onReload();
                        onOpenChange(false);
                      }}
                    />
                  ) : null}

                  {showPairing ? (
                    instance &&
                    ((!repositoryOnly &&
                      configuredPrivatePolicy(instance) === 'pairing') ||
                      instance.config.groupPolicy === 'pairing') ? (
                      <ChannelPairingRequests
                        channelName={instance.name}
                        listRequests={listPairingRequests}
                        approveRequest={approvePairingRequest}
                        listApprovals={listPairingApprovals}
                        revokeApproval={revokePairingApproval}
                        staticAllowedUsers={
                          repositoryOnly ? [] : configuredAllowedUsers(instance)
                        }
                      />
                    ) : (
                      <Alert>
                        <KeyRoundIcon />
                        <AlertTitle>
                          {t('channels.editor.pairing.saveFirst.title')}
                        </AlertTitle>
                        <AlertDescription>
                          {t('channels.editor.pairing.saveFirst.description')}
                        </AlertDescription>
                      </Alert>
                    )
                  ) : null}
                </section>
              );
            })()}

            {advancedFields.length > 0 ? (
              <Collapsible
                open={advancedOpen}
                onOpenChange={setAdvancedOpen}
                className={styles.settingsPanel}
              >
                {/* Heading outside the trigger: ARIA makes a button's
                    descendants presentational, so a span-in-button title
                    would be invisible to heading navigation. */}
                <h3 className={styles.settingsPanelTitle}>
                  <CollapsibleTrigger className={styles.advancedTrigger}>
                    <ChevronDownIcon
                      size={15}
                      className={styles.advancedChevron}
                      aria-hidden="true"
                    />
                    <span>{t('channels.editor.section.advanced')}</span>
                    {!advancedOpen && advancedConfiguredCount > 0 ? (
                      <span className={styles.advancedBadge}>
                        {t('channels.editor.section.advanced.configuredCount', {
                          count: advancedConfiguredCount,
                        })}
                      </span>
                    ) : null}
                  </CollapsibleTrigger>
                </h3>
                <CollapsibleContent className={styles.advancedContent}>
                  <p className={styles.settingsPanelDescription}>
                    {t(
                      descriptor.type === 'generic-webhook'
                        ? 'channels.editor.field.genericWebhook.networkDescription'
                        : 'channels.editor.section.advanced.description',
                    )}
                  </p>
                  {advancedFields.filter(isFieldVisible).map(renderField)}
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </div>
          <DialogFooter className="mt-4">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                dismissedRef.current = true;
                onOpenChange(false);
              }}
            >
              {t('channels.editor.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={
                saving || reloading || workspaceLoading || !expectedRevision
              }
            >
              {saving ? <Spinner /> : null}
              {t('channels.editor.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

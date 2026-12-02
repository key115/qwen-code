// 【補足】このファイルの役割: Web Shell の「設定」画面（`/settings` で開くパネル）。
// デーモンが返す設定項目の一覧（DaemonSettingDescriptor[]: キー・型・カテゴリ・ワークスペース/ユーザー
// それぞれの値）をカテゴリ別に並べ、型（真偽値・列挙・数値・文字列）に応じた入力部品で編集させる。
// - 左側のカテゴリ一覧と右側の設定行の 2 カラム構成。上部のタブで保存先スコープ（workspace/user）を切り替える。
// - デーモン由来の設定に加えて、ブラウザ側だけの設定（チャット幅・矢印キー履歴・ブラウザ通知）や、
//   ライブ音声・ローカルコントロール・モデル管理・接続・アーカイブ済みセッション・追加ディレクトリなどの
//   専用セクションを同じカテゴリ構造に差し込む。
// - 呼び出し元: App.tsx（activePanel === 'settings' のとき renderSettingsPanel() から SettingsMessage を描く）。
//   値の読み書きは settingsState（useSettings() の戻り値: reload / setValue）経由でデーモンに送られる。
// - 表示する項目の絞り込みは ../../settings.ts の isSettingVisible() / isItemVisible()（埋め込み時のホスト設定）。
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  BotIcon,
  CableIcon,
  ArchiveIcon,
  DatabaseIcon,
  FlaskConicalIcon,
  PaletteIcon,
  ServerIcon,
  Settings2Icon,
  ShieldIcon,
  SlidersHorizontalIcon,
  WrenchIcon,
} from 'lucide-react';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
  DaemonWorkspaceSettingsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  WEB_SHELL_LANGUAGES,
  languageLabel,
  languageSettingToWebShellLanguage,
  useI18n,
  type WebShellLanguage,
} from '../../i18n';
import { ArrowKeyHistoryContext } from '../../WebShellContexts';
import { useBrowserNotificationSettings } from '../../browser-turn-notifications';
import { LiveVoiceSettingsCard } from '../../live/LiveVoiceSettingsCard';
import type { UseLiveVoiceSetupResult } from '../../live/useLiveVoiceSetup';
import {
  WEB_SHELL_THEMES,
  WebShellThemeId,
  THEME_SETTING_KEY,
  LANGUAGE_SETTING_KEY,
  themeSettingToWebShellTheme,
  useTheme,
  webShellThemeToSettingValue,
  type WebShellTheme,
} from '../../themeContext';
import {
  ModelManagementSection,
  type ModelManagementProps,
} from './ModelManagementSection';
import { WorkspaceModelPreferencesSection } from './ModelPreferencesSection';
import { LocalControlSettingsCard } from './LocalControlSettingsCard';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '../ui/empty';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldTitle,
} from '../ui/field';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Separator } from '../ui/separator';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';

import {
  isItemVisible,
  isSettingVisible,
  OUTPUT_LANGUAGE_SETTING_KEY,
  type WebShellSettingsOptions,
} from '../../settings';

// 【補足】チャット欄の幅: '1000' = 最大 1000px 程度の通常幅、'wide' = 画面幅いっぱい。
type ChatWidthMode = '1000' | 'wide';

// 【補足】props の多くは App.tsx 側の状態やコールバック。ReactNode 型のもの（connections など）は
// 呼び出し元が組み立てた UI 部品をそのまま差し込むための「スロット」。
interface SettingsMessageProps {
  settingsState: SettingsMessageSettingsState;
  presentation?: WebShellSettingsOptions;
  onLanguageChange: (language: WebShellLanguage, scope: Scope) => void;
  /**
   * Applies a model output language through `/language output`. Resolves to
   * whether the value was applied, so a rejected commit can restore the saved
   * value instead of leaving an unsaved draft on screen.
   *
   * 日本語
   * `/language output` を通じてモデルの出力言語を適用する。値が適用されたかどうか（true/false）で
   * 解決されるので、確定が拒否された場合は保存されていない下書きを画面に残さず、保存済みの値に戻せる。
   */
  onOutputLanguageChange: (language: string) => Promise<boolean> | boolean;
  onSubDialog: (settingKey: string, scope: Scope) => void;
  onThemeChange: (theme: WebShellTheme) => void;
  chatWidthMode: ChatWidthMode;
  onChatWidthModeChange: (mode: ChatWidthMode) => void;
  /** Model list/add/delete/select, rendered inside the Model category. （モデルの一覧/追加/削除/選択。Model カテゴリの中に描画する） */
  modelManagementSectionProps?: ModelManagementProps;
  modelPreferencesWorkspaceCwd?: string;
  /** Browser-local remote computer catalog and connection controls. （ブラウザローカルに保存されたリモートコンピューターの一覧と接続操作） */
  connections?: ReactNode;
  archivedSessions?: ReactNode;
  /**
   * Extra-directory management for the selected workspace. Rendered only on
   * the Workspace scope tab; omitted when the daemon cannot manage them.
   *
   * 日本語
   * 選択中のワークスペースの追加ディレクトリの管理 UI。Workspace スコープのタブでのみ描画する。
   * デーモンが管理できない場合は省略される。
   */
  workspaceDirectoriesSection?: ReactNode;
  /** Optional workspace switcher rendered beside the scope tabs. （スコープのタブの横に出す、任意のワークスペース切り替え UI） */
  workspaceControl?: ReactNode;
  embedded?: boolean;
  /** Category to select on open (deep link, e.g. 'Daemon'). （開いたときに選択するカテゴリ（ディープリンク。例: 'Daemon'）） */
  initialCategory?: string;
  /**
   * Whether the active session may write workspace settings. Standalone
   * sessions cannot: their `/language ui --project` is refused, so the UI
   * language row is offered only under the User tab, the one scope it can
   * persist.
   *
   * 日本語
   * アクティブなセッションがワークスペース設定を書き込めるかどうか。スタンドアロンのセッションは書き込めない:
   * その `/language ui --project` は拒否されるので、UI 言語の行は、保存できる唯一のスコープである
   * User タブでのみ提示する。
   */
  workspaceSettingsWritable?: boolean;
}

// 【補足】設定データの状態と操作。status: デーモンの設定状態（警告を含む）、settings: 設定項目の一覧、
// reload: 再読み込み、setValue: スコープとキーを指定して値を書き込む（requiresRestart などの結果を返す）。
// liveSetup: ライブ音声のセットアップ状態（対応している環境でのみ）。
export interface SettingsMessageSettingsState {
  status: DaemonWorkspaceSettingsStatus | undefined;
  settings: DaemonSettingDescriptor[];
  loading: boolean;
  error: Error | undefined;
  reload: () => Promise<DaemonWorkspaceSettingsStatus | undefined>;
  setValue: (
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult>;
  liveSetup?: UseLiveVoiceSetupResult;
}

// 【補足】SUB_DIALOG_KEYS: 行内で直接編集せず、ボタンから別ダイアログ（モデル選択など）を開く設定。
// HIDDEN_SETTING_KEYS: 設定画面に出さない設定。LIVE_SETTING_KEYS: ライブ音声カードがまとめて扱うので
// 通常の行としては出さない設定。
const SUB_DIALOG_KEYS = new Set([
  'advisorModel',
  'imageModel',
  'fastModel',
  'visionModel',
  'voiceModel',
  'modelFallbacks',
]);
const HIDDEN_SETTING_KEYS = new Set([
  'ui.allowedApprovalModes',
  'ui.hideTips',
  'ui.enableUserFeedback',
  // Compact behavior is fixed on in the web shell; the daemon schema still
  // carries the retired setting, so keep it hidden from the panel.
  // Web Shell ではコンパクト表示は常に有効で固定。デーモンのスキーマには廃止済みの設定がまだ残っているので、
  // パネルからは隠しておく。
  'ui.compactMode',
  'mcpServers',
  'model.reasoningEffort',
  // Read by the composer to default new sessions to worktree mode; the
  // configuration surface is settings.json, not a panel row.
  // 入力欄（composer）が新規セッションを既定で worktree モードにするために読む設定。
  // 設定する場所は settings.json であり、パネルの行ではない。
  'worktree.defaultForNewSessions',
]);
const LIVE_SETTING_KEYS = new Set([
  'experimental.liveVoice.enabled',
  'experimental.liveVoice.shortcut',
]);

type Scope = 'user' | 'workspace';

// 【補足】i18n の t 関数の型。キーと差し込み変数を受け取り、訳文を返す。
type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

// 【補足】翻訳キーに訳が無いと t() はキーそのものを返す仕様なので、その場合はデーモンが送ってきた
// 英語の文言（fallback）を使う。以下の format〜 関数は、カテゴリ・ラベル・説明・選択肢それぞれのキーを組み立てる。
// 例: ラベルなら `settings.label.<設定キー>`、選択肢なら `settings.option.<設定キー>.<値>`。
function translateSettingText(
  t: Translator,
  key: string,
  fallback: string,
): string {
  const translated = t(key);
  return translated === key ? fallback : translated;
}

function formatSettingCategory(category: string, t: Translator): string {
  return translateSettingText(t, `settings.category.${category}`, category);
}

export function formatSettingLabel(
  setting: DaemonSettingDescriptor,
  t: Translator,
): string {
  return translateSettingText(
    t,
    `settings.label.${setting.key}`,
    setting.label,
  );
}

function formatSettingDescription(
  setting: DaemonSettingDescriptor,
  t: Translator,
): string | undefined {
  if (!setting.description) return undefined;
  return translateSettingText(
    t,
    `settings.description.${setting.key}`,
    setting.description,
  );
}

function formatSettingOption(
  setting: DaemonSettingDescriptor,
  value: unknown,
  label: string,
  t: Translator,
): string {
  return translateSettingText(
    t,
    `settings.option.${setting.key}.${String(value)}`,
    label,
  );
}

// 【補足】サブダイアログ用ボタンに表示する現在値の文字列を作る。種類ごとに表示を変え
// （空文字のモデル指定は「メインと同じ」/「無効」、テーマ・言語・真偽値・列挙は訳語）、
// それ以外は文字列化して NUL 区切り（複数値）を ' · ' にし、24 文字を超えたら省略記号で切り詰める。
function formatValue(
  setting: DaemonSettingDescriptor,
  scope: Scope,
  t: Translator,
): string {
  const effective = resolveValue(setting, scope);
  if (effective === undefined || effective === null) return '';
  if (setting.key === 'advisorModel' && effective === '')
    return t('model.useMain');
  if (setting.key === 'imageModel' && effective === '')
    return t('model.disabled');
  if (setting.key === THEME_SETTING_KEY) {
    const theme = themeSettingToWebShellTheme(effective, WebShellThemeId.Dark);
    return t(`theme.${theme}`);
  }
  if (setting.key === LANGUAGE_SETTING_KEY) {
    const language = languageSettingToWebShellLanguage(effective);
    return language ? languageLabel(language) : String(effective);
  }
  if (setting.type === 'boolean')
    return effective === true
      ? t('settings.value.on')
      : t('settings.value.off');
  if (setting.type === 'enum' && setting.options) {
    const opt = setting.options.find((o) => o.value === effective);
    return opt
      ? formatSettingOption(setting, opt.value, opt.label, t)
      : String(effective);
  }
  const s = String(effective).replaceAll('\0', ' · ');
  return s.length > 24 ? `${s.slice(0, 21)}…` : s;
}

// 【補足】選択中のスコープ（user/workspace）にこの設定の値が保存されているかどうか。
function scopeHasValue(
  setting: DaemonSettingDescriptor,
  scope: Scope,
): boolean {
  const val = scope === 'user' ? setting.values.user : setting.values.workspace;
  return val !== undefined;
}

/* Mirrors the native CLI's getScopeMessageForSetting(): "(Modified in X)"
   when only the other scope has a value, "(Also modified in X)" when both
   do. Returns the i18n key; undefined when the other scope is untouched. */
// ネイティブ CLI の getScopeMessageForSetting() と同じ挙動: 他方のスコープだけに値があれば
// 「(X で変更済み)」、両方にあれば「(X でも変更済み)」。i18n キーを返し、他方のスコープが
// 未変更なら undefined を返す。
function scopeHintKey(
  setting: DaemonSettingDescriptor,
  scope: Scope,
): 'settings.modifiedIn' | 'settings.alsoModifiedIn' | undefined {
  if (setting.key === 'general.displayLanguage') return undefined;
  const otherHasValue =
    scope === 'workspace'
      ? setting.values.user !== undefined
      : setting.values.workspace !== undefined;
  if (!otherHasValue) return undefined;
  return scopeHasValue(setting, scope)
    ? 'settings.alsoModifiedIn'
    : 'settings.modifiedIn';
}

// 【補足】表示する値: 選択中のスコープに値があればそれ、無ければ実効値（effective: 全スコープと既定値を
// 合成した最終的な値）。
function resolveValue(setting: DaemonSettingDescriptor, scope: Scope): unknown {
  const scopeVal =
    scope === 'user' ? setting.values.user : setting.values.workspace;
  return scopeVal !== undefined ? scopeVal : setting.values.effective;
}

interface CategoryGroup {
  category: string;
  items: DaemonSettingDescriptor[];
}

// 【補足】ブラウザ側だけの設定項目の ID（埋め込み時の表示/非表示指定で使う）。`as const` を付けると
// 値が string ではなく 'builtin:chat-width' などのリテラル型として扱われ、読み取り専用になる。
const LOCAL_SETTING_IDS = {
  chatWidth: 'builtin:chat-width',
  arrowKeyHistory: 'builtin:arrow-key-history',
  browserNotifications: 'builtin:browser-notifications',
} as const;

type LocalSettingItem = {
  type: 'local';
  localKey: keyof typeof LOCAL_SETTING_IDS;
};

// 【補足】カテゴリ内に並べる項目の種類。type で区別する判別可能なユニオン型（discriminated union）で、
// 'setting' はデーモン設定の 1 行、それ以外は専用の UI セクション。
type SettingsPageItem =
  | { type: 'setting'; setting: DaemonSettingDescriptor }
  | LocalSettingItem
  | { type: 'local-control' }
  | { type: 'live' }
  | { type: 'connections' }
  | { type: 'archived-sessions' }
  | { type: 'workspace-directories' }
  | { type: 'model-management' };

interface SettingsPageCategory {
  id: string;
  label: string;
  items: SettingsPageItem[];
}

// 【補足】設定項目をカテゴリ名ごとにまとめる。Map は挿入順を保つので、カテゴリは最初に現れた順になる。
function groupByCategory(settings: DaemonSettingDescriptor[]): CategoryGroup[] {
  const map = new Map<string, DaemonSettingDescriptor[]>();
  for (const s of settings) {
    let group = map.get(s.category);
    if (!group) {
      group = [];
      map.set(s.category, group);
    }
    group.push(s);
  }
  return Array.from(map.entries()).map(([category, items]) => ({
    category,
    items,
  }));
}

// 【補足】カテゴリ名（小文字化して部分一致）からアイコンを選ぶ。どれにも当たらなければ歯車アイコン。
function CategoryIcon({ category }: { category: string }) {
  const normalized = category.toLowerCase();
  const Icon =
    normalized === 'archived'
      ? ArchiveIcon
      : normalized.includes('ui')
        ? PaletteIcon
        : normalized.includes('tool')
          ? WrenchIcon
          : normalized.includes('context')
            ? DatabaseIcon
            : normalized.includes('privacy')
              ? ShieldIcon
              : normalized.includes('model')
                ? BotIcon
                : normalized.includes('connection')
                  ? CableIcon
                  : normalized.includes('daemon')
                    ? ServerIcon
                    : normalized.includes('advanced')
                      ? SlidersHorizontalIcon
                      : normalized.includes('experimental')
                        ? FlaskConicalIcon
                        : Settings2Icon;
  return <Icon data-icon="inline-start" aria-hidden="true" />;
}

// 【補足】設定 1 行のレイアウト（左: タイトル・バッジ・説明、右: 入力部品）。
function SettingsRow({
  title,
  description,
  metadata,
  control,
}: {
  title: string;
  description?: string;
  metadata?: ReactNode;
  control: ReactNode;
}) {
  return (
    <Field
      orientation="responsive"
      className="min-h-20 gap-6 px-5 py-4 max-md:px-4"
    >
      <FieldContent className="min-w-0">
        <FieldTitle>
          {title}
          {metadata}
        </FieldTitle>
        {description && (
          <FieldDescription className="max-w-3xl">
            {description}
          </FieldDescription>
        )}
      </FieldContent>
      <div className="flex min-w-0 justify-end max-md:justify-start">
        {control}
      </div>
    </Field>
  );
}

// A commit may be rejected (busy session, failed command). The saved value
// does not change in that case, so the draft has to be restored explicitly.
// 確定（commit）は拒否されることがある（セッションが処理中、コマンドの失敗など）。その場合は保存値が
// 変わらないので、下書きを明示的に元へ戻す必要がある。
// 【補足】result は Promise か値のどちらか。then 関数を持つかで Promise を見分け（thenable 判定）、
// false で解決されたか reject されたら restore() を呼ぶ。
function applyCommitResult(result: unknown, restore: () => void): void {
  if (result && typeof (result as Promise<unknown>).then === 'function') {
    void (result as Promise<unknown>).then(
      (applied) => {
        if (applied === false) restore();
      },
      () => restore(),
    );
    return;
  }
  if (result === false) restore();
}

// 【補足】モデルの出力言語を選ぶコンボボックス（入力欄 + 候補リスト）。候補から選ぶことも、任意の言語名を
// 自由入力することもできる。空文字は「自動（ユーザーの入力に合わせる）」を意味する。
// 状態: draft = 入力中の文字列、open = 候補リストの開閉、activeIndex = 強調中の候補、
// navigated = ユーザーが矢印キー/マウスで候補を移動したか、pending = 保存中か、
// lastCommittedRef = 直前に確定した値（blur と Enter の二重送信を防ぐ）。
function OutputLanguageCombobox({
  name,
  label,
  value,
  options,
  disabled,
  placeholder,
  onCommit,
}: {
  name: string;
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string | number; label: string }>;
  disabled: boolean;
  placeholder: string;
  onCommit: (value: string) => unknown;
}) {
  const { t } = useI18n();
  const currentValue = value;
  const [draft, setDraft] = useState(currentValue);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  // Enter takes the highlighted row only after the user moved through the
  // list; otherwise it keeps the exact typed text.
  // Enter で強調中の行を採用するのは、ユーザーがリスト内を移動した後だけ。そうでなければ入力した文字列そのものを使う。
  const [navigated, setNavigated] = useState(false);
  const [pending, setPending] = useState(false);
  const lastCommittedRef = useRef<string | null>(null);
  const listId = `${name}-options`;

  // 【補足】保存済みの値が変わったら（保存成功・外部からの変更）、入力状態をその値にリセットする。
  useEffect(() => {
    setDraft(currentValue);
    setNavigated(false);
    setActiveIndex(0);
    lastCommittedRef.current = null;
  }, [currentValue]);

  const items = useMemo(() => {
    const all = [
      { value: '', label: placeholder },
      ...options.map((option) => ({
        value: String(option.value),
        label: option.label,
      })),
    ];
    const query = draft.trim().toLowerCase();
    // Opening on the saved value shows every suggestion; only an edited draft
    // narrows the list.
    // 保存済みの値のまま開いたときは候補をすべて見せる。入力が編集されたときだけリストを絞り込む。
    if (!query || query === currentValue.trim().toLowerCase()) return all;
    const matches = all.filter(
      (item) =>
        item.value.toLowerCase().includes(query) ||
        item.label.toLowerCase().includes(query),
    );
    if (matches.length > 0) return matches;
    // The setting accepts any language name, so an unmatched draft stays
    // selectable as free-form input.
    // この設定は任意の言語名を受け付けるので、一致しない入力も自由入力として選べるように残す。
    return [
      {
        value: draft.trim(),
        label: t('settings.option.general.outputLanguage.useCustom', {
          value: draft.trim(),
        }),
      },
    ];
  }, [currentValue, draft, options, placeholder, t]);

  // 【補足】値の確定。保存中は受け付けない。保存済みの値や直前に確定した値と同じなら何もしない。
  // onCommit の結果（Promise か値）が false なら保存されなかったとみなし、表示を保存済みの値に戻す。
  const commit = (next: string) => {
    if (pending) return;
    const trimmed = next.trim();
    setOpen(false);
    setNavigated(false);
    setActiveIndex(0);
    if (
      trimmed === currentValue.trim() ||
      trimmed === lastCommittedRef.current
    ) {
      setDraft(currentValue);
      return;
    }
    lastCommittedRef.current = trimmed;
    // Show the value being saved so a later blur cannot resubmit the query.
    // 保存中の値を表示しておき、後の blur（フォーカス喪失）で入力途中の文字列が再送信されないようにする。
    setDraft(trimmed);
    setPending(true);
    const settle = (applied: unknown) => {
      setPending(false);
      if (applied === false) {
        lastCommittedRef.current = null;
        setDraft(currentValue);
      }
    };
    const result = onCommit(trimmed);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      void (result as Promise<unknown>).then(settle, () => settle(false));
    } else {
      settle(result);
    }
  };

  // Enter keeps the exact typed text (or the saved value) unless the user
  // explicitly moved through the list; only an exact or unique-prefix match
  // resolves to a suggestion.
  // Enter では、ユーザーが明示的にリスト内を移動しない限り、入力した文字列（または保存済みの値）をそのまま使う。
  // 候補に解決するのは、完全一致か、前方一致が 1 件だけのときに限る。
  const commitDraft = () => {
    const trimmed = draft.trim();
    if (trimmed === currentValue.trim()) {
      setDraft(currentValue);
      setOpen(false);
      return;
    }
    const lower = trimmed.toLowerCase();
    const all = [
      { value: '', label: placeholder },
      ...options.map((option) => ({
        value: String(option.value),
        label: option.label,
      })),
    ];
    const exact = all.find(
      (item) =>
        item.value.toLowerCase() === lower ||
        item.label.toLowerCase() === lower,
    );
    if (exact) {
      commit(exact.value);
      return;
    }
    const prefixMatches = trimmed
      ? all.filter(
          (item) =>
            item.value.toLowerCase().startsWith(lower) ||
            item.label.toLowerCase().startsWith(lower),
        )
      : [];
    commit(prefixMatches.length === 1 ? prefixMatches[0].value : trimmed);
  };

  return (
    <div className="relative">
      <Input
        role="combobox"
        name={name}
        autoComplete="off"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={
          open && items[activeIndex] ? `${listId}-${activeIndex}` : undefined
        }
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        className="w-[min(200px,50vw)] max-md:w-full"
        onChange={(event) => {
          setDraft(event.target.value);
          setActiveIndex(0);
          setNavigated(false);
          setOpen(true);
        }}
        onFocus={() => {
          // A new interaction starts un-navigated, so Enter keeps the saved
          // value instead of reusing the previous round's highlight.
          // 新しい操作は「未移動」の状態から始めるので、Enter は前回の強調を使い回さず、保存済みの値を保つ。
          setNavigated(false);
          setActiveIndex(0);
          setOpen(true);
        }}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
            setNavigated(true);
            setActiveIndex((index) => Math.min(index + 1, items.length - 1));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setNavigated(true);
            setActiveIndex((index) => Math.max(index - 1, 0));
          } else if (event.key === 'Enter') {
            event.preventDefault();
            const picked = open && navigated ? items[activeIndex] : undefined;
            if (picked) commit(picked.value);
            else commitDraft();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setOpen(false);
            setNavigated(false);
            setDraft(currentValue);
          }
        }}
      />
      {open && !disabled && (
        <div
          role="listbox"
          id={listId}
          className="absolute left-0 top-full z-20 mt-1 max-h-64 w-[min(240px,80vw)] overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
          // Keep focus in the input so clicking an option does not commit the
          // typed draft first.
          // フォーカスを入力欄に残し、候補をクリックしたときに先に入力中の下書きが確定されないようにする。
          onMouseDown={(event) => event.preventDefault()}
        >
          {items.map((item, index) => (
            <div
              key={item.value || 'auto'}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              className={`flex w-full cursor-pointer items-center rounded-sm px-2 py-1.5 text-left text-sm ${
                index === activeIndex
                  ? 'bg-accent text-accent-foreground'
                  : 'hover:bg-accent/60'
              }`}
              onMouseEnter={() => {
                setActiveIndex(index);
                setNavigated(true);
              }}
              onClick={() => commit(item.value)}
            >
              <span className="truncate">{item.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// 【補足】数値/文字列の設定用入力欄。入力中は draft だけを更新し、blur（Enter でも blur させる）時に確定する。
// 数値として不正なら元に戻して onInvalid() でエラー表示。Esc は入力を破棄する。
function SettingInput({
  name,
  label,
  type,
  value,
  disabled,
  onCommit,
  onInvalid,
  placeholder,
  className = 'w-[min(80px,50vw)] max-md:w-full',
}: {
  name: string;
  label: string;
  type: 'number' | 'text';
  value: unknown;
  disabled: boolean;
  onCommit: (value: unknown) => unknown;
  onInvalid: () => void;
  placeholder?: string;
  className?: string;
}) {
  const currentValue = String(value ?? '');
  const [draft, setDraft] = useState(currentValue);

  useEffect(() => setDraft(currentValue), [currentValue]);

  const commit = () => {
    if (type === 'number') {
      const trimmed = draft.trim();
      const parsed = Number(trimmed);
      if (!trimmed || !Number.isFinite(parsed)) {
        setDraft(currentValue);
        onInvalid();
        return;
      }
      if (parsed !== value) {
        applyCommitResult(onCommit(parsed), () => setDraft(currentValue));
      }
      return;
    }
    if (draft !== currentValue) {
      applyCommitResult(onCommit(draft), () => setDraft(currentValue));
    }
  };

  return (
    <Input
      type={type}
      name={name}
      autoComplete="off"
      aria-label={label}
      value={draft}
      disabled={disabled}
      placeholder={placeholder}
      className={className}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          setDraft(currentValue);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

// 【補足】設定一覧を 1 列に平坦化したときの行の型（カテゴリ見出し行・設定行・ローカル設定行）。
// nextSettingIdx() のテスト（SettingsMessage.test.ts）で使われる。
export type FlatRow =
  | { type: 'header'; category: string }
  | { type: 'setting'; setting: DaemonSettingDescriptor }
  | LocalSettingItem;

/* Wraps around at both ends (matching the native CLI) while skipping
   category-header rows. Exported for tests. */
// 両端で折り返しつつ（ネイティブ CLI と同じ）、カテゴリ見出しの行は飛ばす。テストのために export している。
// 【補足】dir=1 で次、-1 で前の選択可能な行の index を返す。(i + dir + n) % n で負にならずに一周する。
// 選択可能な行が無ければ current をそのまま返す。
export function nextSettingIdx(
  rows: FlatRow[],
  current: number,
  dir: 1 | -1,
): number {
  const n = rows.length;
  if (n === 0) return current;
  let i = current;
  for (let step = 0; step < n; step++) {
    i = (i + dir + n) % n;
    if (rows[i]!.type === 'setting' || rows[i]!.type === 'local') return i;
  }
  return current;
}

// 【補足】設定画面のメインコンポーネント。embedded=true のときは見出し・枠・フッターを省き、
// 親（App.tsx のパネル）の中に埋め込んで表示する。
export function SettingsMessage({
  settingsState,
  presentation,
  onLanguageChange,
  onOutputLanguageChange,
  onSubDialog,
  onThemeChange,
  chatWidthMode,
  onChatWidthModeChange,
  modelManagementSectionProps,
  modelPreferencesWorkspaceCwd,
  connections,
  archivedSessions,
  workspaceDirectoriesSection,
  workspaceControl,
  embedded = false,
  initialCategory,
  workspaceSettingsWritable = true,
}: SettingsMessageProps) {
  const settingsId = useId();
  const { language: selectedLanguage, t } = useI18n();
  const selectedTheme = useTheme();
  const arrowKeyHistory = useContext(ArrowKeyHistoryContext);
  const notifications = useBrowserNotificationSettings();
  // 【補足】画面を開くたびにブラウザの通知許可の状態を取り直す（ブラウザ側の設定で変わっている可能性があるため）。
  const refreshNotificationPermission = notifications?.refreshPermission;
  useEffect(() => {
    refreshNotificationPermission?.();
  }, [refreshNotificationPermission]);
  const { status, settings, loading, error, reload, setValue, liveSetup } =
    settingsState;
  // A standalone session has no workspace to write, so opening the panel on
  // the Workspace tab would only offer rows whose session-routed writes are
  // refused (the UI language row). Start on the User tab there instead.
  // スタンドアロンのセッションには書き込み先のワークスペースが無いので、Workspace タブで開くと、
  // セッション経由の書き込みが拒否される行（UI 言語の行）しか出せない。その場合は User タブで開く。
  const [scope, setScope] = useState<Scope>(
    workspaceSettingsWritable ? 'workspace' : 'user',
  );
  // 【補足】busyKey: 保存中の設定キー（その行はスピナー表示）。message: 上部の警告/エラー文言。
  // restartPending: 再起動が必要な設定を変更したか（「再起動が必要」バッジを出す）。
  const [activeCategory, setActiveCategory] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [restartPending, setRestartPending] = useState(false);

  const hasArrowKeyHistory = arrowKeyHistory !== null;
  const hasNotifications = notifications !== undefined;
  const showInitialLoading = loading && !status;
  // 【補足】左側に出すカテゴリと、その中の項目の一覧を組み立てる（依存値が変わったときだけ再計算）。
  // 1. 隠す設定を除き（UI 言語は User タブのみ）、デーモン設定をカテゴリごとにまとめる。
  // 2. ブラウザ側の設定（チャット幅・矢印キー履歴）を UI カテゴリのテーマ設定の直後に差し込む
  //    （UI カテゴリが無ければ新設）。ブラウザ通知が使えれば末尾に追加。
  // 3. ライブ音声は Experimental、ローカルコントロールは Daemon の先頭へ。モデル管理・接続・アーカイブ・
  //    追加ディレクトリ（Workspace タブのみ）のセクションを、渡されていれば追加する。
  // 4. 埋め込み時のホスト指定（presentation）で項目を絞り込み、空になったカテゴリを除く。
  // splice/push で配列を直接書き換えているが、この関数内で新しく作った配列なので外部への影響は無い。
  const categories = useMemo(() => {
    const visibleSettings = settings.filter(
      (setting) =>
        !HIDDEN_SETTING_KEYS.has(setting.key) &&
        !LIVE_SETTING_KEYS.has(setting.key) &&
        (scope === 'user' || setting.key !== 'general.displayLanguage'),
    );
    const groups: SettingsPageCategory[] = groupByCategory(visibleSettings).map(
      (group) => ({
        id: group.category,
        label: formatSettingCategory(group.category, t),
        items: group.items.map((setting) => ({
          type: 'setting' as const,
          setting,
        })),
      }),
    );
    const localItems: LocalSettingItem[] = [
      { type: 'local', localKey: 'chatWidth' },
    ];
    if (hasArrowKeyHistory) {
      localItems.push({ type: 'local', localKey: 'arrowKeyHistory' });
    }
    const uiGroup =
      groups.find((group) => group.id === 'UI') ??
      groups.find((group) =>
        group.items.some(
          (item) =>
            item.type === 'setting' && item.setting.key === THEME_SETTING_KEY,
        ),
      );
    if (uiGroup) {
      const themeIndex = uiGroup.items.findIndex(
        (item) =>
          item.type === 'setting' && item.setting.key === THEME_SETTING_KEY,
      );
      uiGroup.items.splice(themeIndex + 1, 0, ...localItems);
    } else {
      groups.push({
        id: 'UI',
        label: formatSettingCategory('UI', t),
        items: localItems,
      });
    }
    if (hasNotifications) {
      (uiGroup?.items ?? localItems).push({
        type: 'local',
        localKey: 'browserNotifications',
      });
    }
    if (liveSetup?.supported) {
      const experimental = groups.find((group) => group.id === 'Experimental');
      if (experimental) {
        experimental.items.unshift({ type: 'live' });
      } else {
        groups.push({
          id: 'Experimental',
          label: formatSettingCategory('Experimental', t),
          items: [{ type: 'live' }],
        });
      }
    }
    const daemon = groups.find((group) => group.id === 'Daemon');
    if (daemon) {
      daemon.items.unshift({ type: 'local-control' });
    } else {
      groups.push({
        id: 'Daemon',
        label: formatSettingCategory('Daemon', t),
        items: [{ type: 'local-control' }],
      });
    }
    if (modelManagementSectionProps && !showInitialLoading) {
      const model = groups.find((group) => group.id === 'Model');
      if (model) model.items.push({ type: 'model-management' });
      else
        groups.push({
          id: 'Model',
          label: formatSettingCategory('Model', t),
          items: [{ type: 'model-management' }],
        });
    }
    if (connections) {
      groups.push({
        id: 'Connections',
        label: formatSettingCategory('Connections', t),
        items: [{ type: 'connections' }],
      });
    }
    if (archivedSessions) {
      groups.push({
        id: 'Archived',
        label: formatSettingCategory('Archived', t),
        items: [{ type: 'archived-sessions' }],
      });
    }
    // Extra directories are a workspace-scope concept; the User tab has no
    // equivalent list to show.
    // 追加ディレクトリはワークスペーススコープの概念で、User タブには対応する一覧が無い。
    if (workspaceDirectoriesSection && scope === 'workspace') {
      groups.push({
        id: 'Workspace',
        label: t('workspaceDirectories.title'),
        items: [{ type: 'workspace-directories' }],
      });
    }
    return groups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => {
          if (item.type === 'setting') {
            return isSettingVisible(item.setting.key, presentation);
          }
          const id =
            item.type === 'local'
              ? LOCAL_SETTING_IDS[item.localKey]
              : item.type === 'live'
                ? 'builtin:live-setup'
                : item.type === 'local-control'
                  ? 'builtin:local-control'
                  : item.type === 'connections'
                    ? 'builtin:connections'
                    : item.type === 'archived-sessions'
                      ? 'builtin:archived-sessions'
                      : item.type === 'workspace-directories'
                        ? 'builtin:workspace-directories'
                        : 'builtin:model-management';
          return isItemVisible(id, presentation);
        }),
      }))
      .filter((group) => group.items.length > 0);
  }, [
    liveSetup,
    settings,
    t,
    hasArrowKeyHistory,
    hasNotifications,
    modelManagementSectionProps,
    connections,
    archivedSessions,
    workspaceDirectoriesSection,
    scope,
    presentation,
    showInitialLoading,
  ]);

  useEffect(() => {
    if (categories.length === 0) return;
    if (!categories.some((category) => category.id === activeCategory)) {
      // A deep link (initialCategory) only matters while no valid category
      // is selected, so it wins on mount but never overrides a later manual
      // switch. Keeping this in one effect avoids two effects racing to set
      // the initial category under StrictMode double-invocation.
      // ディープリンク（initialCategory）が意味を持つのは有効なカテゴリが選ばれていない間だけなので、
      // マウント時には優先されるが、後の手動切り替えを上書きすることはない。これを 1 つの effect に
      // まとめることで、StrictMode の二重実行の下で 2 つの effect が初期カテゴリの設定を競合するのを避ける。
      // 【補足】選択中のカテゴリが一覧から消えた場合（スコープ切り替えで項目が無くなった等）もここで選び直す。
      const preferred =
        initialCategory &&
        categories.some((category) => category.id === initialCategory)
          ? initialCategory
          : categories[0]!.id;
      setActiveCategory(preferred);
    }
  }, [activeCategory, categories, initialCategory]);

  // 【補足】読み込みエラー、または設定ファイル破損の警告（デーモンが復旧したかどうか）を上部に表示する。
  // どちらも無く設定が読めていればメッセージを消す。
  useEffect(() => {
    if (error) setMessage(error.message);
    else if (status?.warnings?.length)
      setMessage(
        status.warnings
          .map((w) =>
            t('settings.corrupted', {
              recovered: w.recovered ? 'true' : 'false',
            }),
          )
          .join('; '),
      );
    else if (settings.length > 0) setMessage(null);
  }, [error, settings, status, t]);

  // 【補足】設定値の保存。選択中のスコープに書き込み、成功したら onSaved（テーマの即時反映など）を呼んで
  // 一覧を再読み込みする。デーモンが requiresRestart を返したら「再起動が必要」を表示する
  // （UI 言語はその場で反映されるので除外）。失敗したらエラー文言を表示。
  const handleSetValue = useCallback(
    (key: string, value: unknown, onSaved?: () => void) => {
      if (!restartPending) setMessage(null);
      setBusyKey(key);
      setValue(scope, key, value)
        .then(async (result) => {
          onSaved?.();
          try {
            await reload();
          } catch {
            // reload failure is non-fatal — the value was already saved
            // 再読み込みの失敗は致命的ではない — 値はすでに保存されている
          }
          if (result?.requiresRestart && key !== LANGUAGE_SETTING_KEY) {
            setRestartPending(true);
          }
        })
        .catch((err: unknown) => {
          setMessage(err instanceof Error ? err.message : String(err));
        })
        .finally(() => setBusyKey(null));
    },
    [reload, restartPending, scope, setValue],
  );

  const activeGroup =
    categories.find((category) => category.id === activeCategory) ??
    categories[0];

  // 【補足】activeRows: 選択中カテゴリのうち、カード内に 1 行ずつ並べる項目。モデル管理・接続・アーカイブ・
  // 追加ディレクトリは独自のレイアウトを持つので別枠（show〜 フラグ）で描く。
  const activeRows =
    activeGroup?.items.filter(
      (item) =>
        item.type !== 'model-management' &&
        item.type !== 'connections' &&
        item.type !== 'archived-sessions' &&
        item.type !== 'workspace-directories',
    ) ?? [];
  const showModelManagement = activeGroup?.items.some(
    (item) => item.type === 'model-management',
  );
  const modelPreferencesCwd =
    showModelManagement &&
    modelManagementSectionProps &&
    modelPreferencesWorkspaceCwd;
  const showArchivedSessions = activeGroup?.id === 'Archived';
  const showConnections = activeGroup?.items.some(
    (item) => item.type === 'connections',
  );
  const showWorkspaceDirectories = activeGroup?.items.some(
    (item) => item.type === 'workspace-directories',
  );

  // 【補足】ドロップダウン（shadcn/Radix の Select）を描く小さなヘルパー。
  const renderSelect = (
    value: string,
    onChange: (value: string) => void,
    options: Array<{ value: string; label: string }>,
    ariaLabel: string,
    disabled = false,
  ) => (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger
        size="sm"
        aria-label={ariaLabel}
        className="w-[min(160px,50vw)] bg-background max-md:w-full"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" align="end">
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );

  // 【補足】設定 1 行の右側の入力部品を、設定のキーと型で選ぶ:
  // テーマ/UI 言語 → 専用のドロップダウン、出力言語 → コンボボックス、サブダイアログ対象 → ボタン、
  // boolean → スイッチ、enum → ドロップダウン（値は選択肢の index で扱う）、それ以外 → テキスト/数値入力。
  const renderSettingControl = (
    setting: DaemonSettingDescriptor,
    unsetBadgeId: string | undefined,
  ) => {
    const value = resolveValue(setting, scope);
    const isBusy = busyKey === setting.key;
    // User-scope settings are editable (this PR enables user-scope writes); the
    // daemon rejects disallowed keys regardless of scope.
    // ユーザースコープの設定も編集できる（この PR でユーザースコープへの書き込みを有効化した）。
    // 許可されていないキーは、スコープにかかわらずデーモンが拒否する。
    const disabled = isBusy;

    // Theme is a daemon-backed setting, so update both the live shell and the
    // settings API. Language is applied through the language callback (which
    // forwards the selected scope to the /language command). Both controls
    // reflect the value for the SELECTED scope, falling back to the live value.
    // テーマはデーモンに保存される設定なので、動作中のシェルと設定 API の両方を更新する。言語は言語用の
    // コールバック（選択したスコープを /language コマンドに渡す）を通じて適用する。どちらのコントロールも
    // *選択中の* スコープの値を表示し、無ければ現在動作中の値にフォールバックする。
    // 【補足】テーマの即時反映（onThemeChange）は User スコープに保存したときだけ行う。
    if (setting.key === THEME_SETTING_KEY) {
      return renderSelect(
        themeSettingToWebShellTheme(value) ?? selectedTheme,
        (next) => {
          const theme = next as WebShellTheme;
          handleSetValue(
            THEME_SETTING_KEY,
            webShellThemeToSettingValue(theme),
            scope === 'user' ? () => onThemeChange(theme) : undefined,
          );
        },
        WEB_SHELL_THEMES.map((theme) => ({
          value: theme,
          label: t(`theme.${theme}`),
        })),
        formatSettingLabel(setting, t),
        disabled,
      );
    }

    if (setting.key === LANGUAGE_SETTING_KEY) {
      return renderSelect(
        languageSettingToWebShellLanguage(value) ?? selectedLanguage,
        (next) => onLanguageChange(next as WebShellLanguage, scope),
        WEB_SHELL_LANGUAGES.map((language) => ({
          value: language,
          label: languageLabel(language),
        })),
        formatSettingLabel(setting, t),
        disabled,
      );
    }

    if (setting.key === OUTPUT_LANGUAGE_SETTING_KEY) {
      // Model output language is a user-level preference applied by the
      // language command (which rewrites output-language.md and refreshes
      // running sessions); an empty value means follow the user's input. The
      // combobox offers the supported names but still accepts any language.
      // モデルの出力言語はユーザー単位の設定で、言語コマンドが適用する（output-language.md を書き換え、
      // 実行中のセッションを更新する）。空の値は「ユーザーの入力に合わせる」を意味する。コンボボックスは
      // 対応している言語名を候補に出すが、任意の言語も受け付ける。
      // 【補足】保存値 'auto' は空文字（自動）として表示する。
      const effective = String(value ?? '').trim();
      return (
        <OutputLanguageCombobox
          name={setting.key}
          label={formatSettingLabel(setting, t)}
          value={effective.toLowerCase() === 'auto' ? '' : effective}
          options={setting.options ?? []}
          placeholder={t('settings.placeholder.general.outputLanguage')}
          disabled={disabled}
          onCommit={(next) => onOutputLanguageChange(String(next ?? '').trim())}
        />
      );
    }

    if (SUB_DIALOG_KEYS.has(setting.key)) {
      return (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          className="max-w-[260px] truncate"
          onClick={() => onSubDialog(setting.key, scope)}
        >
          {formatValue(setting, scope, t) || t('settings.action.select')}
        </Button>
      );
    }

    // 【補足】値が未設定の真偽値を切り替えるときは、スキーマが指定する unsetToggleValue を書き込む
    // （CLI の設定ダイアログと同じ挙動）。未設定であることは「未設定」バッジ（aria-describedby）で示す。
    if (setting.type === 'boolean') {
      const checked = value === true;
      const unsetToggleValue =
        value === undefined ? setting.unsetToggleValue : undefined;
      return (
        <Switch
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) =>
            handleSetValue(setting.key, unsetToggleValue ?? next)
          }
          aria-label={formatSettingLabel(setting, t)}
          aria-describedby={unsetBadgeId}
        />
      );
    }

    if (setting.type === 'enum' && setting.options?.length) {
      const currentIndex = setting.options.findIndex(
        (option) => option.value === value,
      );
      return renderSelect(
        currentIndex >= 0 ? String(currentIndex) : '',
        (next) => {
          const option = setting.options?.[Number(next)];
          if (option) handleSetValue(setting.key, option.value);
        },
        setting.options.map((option, index) => ({
          value: String(index),
          label: formatSettingOption(setting, option.value, option.label, t),
        })),
        formatSettingLabel(setting, t),
        disabled,
      );
    }

    return (
      <SettingInput
        name={setting.key}
        label={formatSettingLabel(setting, t)}
        type={
          setting.type === 'number' || setting.type === 'integer'
            ? 'number'
            : 'text'
        }
        value={value}
        disabled={disabled}
        className={
          setting.type === 'number' || setting.type === 'integer'
            ? undefined
            : 'w-[min(220px,50vw)] max-md:w-full'
        }
        onCommit={(next) => handleSetValue(setting.key, next)}
        onInvalid={() => setMessage(t('settings.invalidNumber'))}
      />
    );
  };

  // 【補足】画面構成: 見出し（埋め込みでなければ）→ 警告/読み込み中 → スコープのタブ（接続・アーカイブ表示時は
  // 出さない）→ 左: カテゴリ一覧 / 右: 選択カテゴリの内容。設定行の描画では、ブラウザ側設定（矢印キー履歴・
  // ブラウザ通知・チャット幅）、ライブ音声、ローカルコントロール、デーモン設定の順に type で分岐する。
  // ブラウザ通知の状態は unavailable → requesting → denied → error → enabled/waiting → disabled の優先順で決める。
  // TabsContent の forceMount は、スコープを切り替えても内容をアンマウントしないための指定。
  return (
    <div
      className={
        embedded
          ? 'flex min-h-0 flex-1 flex-col text-sm text-foreground'
          : 'flex max-w-[min(var(--chat-regular-content-width,1000px),calc(100vw-64px))] flex-col overflow-hidden rounded-xl border border-border bg-background text-sm text-foreground'
      }
      data-keyboard-scope
    >
      {!embedded && (
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-balance">
              {t('settings.title')}
            </h2>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {t('settings.scope.workspace')}
            </div>
          </div>
        </div>
      )}

      {(message || showInitialLoading) && (
        <Alert className="mx-4 mt-3 w-auto">
          {showInitialLoading && <Spinner />}
          <AlertDescription>
            {message || t('settings.loading')}
          </AlertDescription>
        </Alert>
      )}

      <Tabs
        value={scope}
        className="flex min-h-0 flex-1 flex-col gap-0"
        onValueChange={(next) => {
          setScope(next as Scope);
        }}
      >
        {restartPending &&
          (activeGroup?.id === 'Connections' || showArchivedSessions) && (
            <div className="border-b border-border px-3 py-2">
              <Badge variant="secondary">{t('settings.requiresRestart')}</Badge>
            </div>
          )}
        {activeGroup?.id !== 'Connections' && !showArchivedSessions && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-3 py-2">
            <TabsList className="p-0">
              <TabsTrigger value="workspace">
                {t('settings.scope.workspace')}
              </TabsTrigger>
              <TabsTrigger value="user">{t('settings.scope.user')}</TabsTrigger>
            </TabsList>
            <div className="flex items-center gap-2">
              {scope === 'workspace' ? workspaceControl : null}
              {restartPending && (
                <Badge variant="secondary">
                  {t('settings.requiresRestart')}
                </Badge>
              )}
            </div>
          </div>
        )}

        <TabsContent
          value={scope}
          forceMount
          className="grid min-h-0 flex-1 grid-cols-[190px_minmax(0,1fr)] outline-none max-md:grid-cols-1"
        >
          <nav
            className="flex min-h-0 flex-col gap-1 overflow-y-auto border-r border-border bg-muted/20 p-3 max-md:flex-row max-md:overflow-x-auto max-md:border-r-0 max-md:border-b"
            aria-label={t('settings.title')}
          >
            {categories.map((category) => (
              <Button
                key={category.id}
                type="button"
                variant={category.id === activeCategory ? 'secondary' : 'ghost'}
                size="sm"
                aria-current={
                  category.id === activeCategory ? 'page' : undefined
                }
                className="w-full justify-start gap-2 px-2.5 max-md:w-auto max-md:shrink-0"
                onClick={() => setActiveCategory(category.id)}
              >
                <CategoryIcon category={category.id} />
                <span className="min-w-0 flex-1 truncate text-left">
                  {category.label}
                </span>
                {category.id !== 'Archived' && (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {Math.max(
                      1,
                      category.items.filter(
                        (item) => item.type !== 'model-management',
                      ).length,
                    )}
                  </span>
                )}
              </Button>
            ))}
          </nav>

          <section className="min-h-0 min-w-0 overflow-y-auto bg-background p-5 max-md:p-3">
            {!loading && !activeGroup && (
              <Empty className="min-h-60">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Settings2Icon />
                  </EmptyMedia>
                  <EmptyTitle>{t('settings.empty')}</EmptyTitle>
                </EmptyHeader>
              </Empty>
            )}
            {activeGroup && (
              <div className="mx-auto w-full max-w-5xl">
                {modelPreferencesCwd && (
                  <WorkspaceModelPreferencesSection
                    workspaceCwd={modelPreferencesCwd}
                    scope={scope}
                  />
                )}
                {activeRows.length > 0 && (
                  <Card className={modelPreferencesCwd ? 'mt-4' : undefined}>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        <CategoryIcon category={activeGroup.id} />
                        {activeGroup.label}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="-mb-(--card-spacing) p-0">
                      <FieldGroup className="gap-0">
                        {activeRows.map((item, index) => {
                          const separator = index > 0 && (
                            <Separator className="mx-5 w-auto max-md:mx-4" />
                          );
                          if (
                            item.type === 'local' &&
                            item.localKey === 'arrowKeyHistory' &&
                            arrowKeyHistory
                          ) {
                            const label = t('settings.arrowKeyHistory.label');
                            const disabled =
                              arrowKeyHistory.setEnabled === undefined;
                            return (
                              <div key={item.localKey}>
                                {separator}
                                <SettingsRow
                                  title={label}
                                  description={t(
                                    disabled
                                      ? 'settings.arrowKeyHistory.disabledByHost'
                                      : 'settings.arrowKeyHistory.description',
                                  )}
                                  control={
                                    <Switch
                                      aria-label={label}
                                      checked={arrowKeyHistory.enabled}
                                      disabled={disabled}
                                      onCheckedChange={
                                        arrowKeyHistory.setEnabled
                                      }
                                    />
                                  }
                                />
                              </div>
                            );
                          }
                          if (
                            item.type === 'local' &&
                            item.localKey === 'browserNotifications' &&
                            notifications
                          ) {
                            const unavailable =
                              notifications.permission === 'unavailable';
                            const status = unavailable
                              ? 'unavailable'
                              : notifications.pending
                                ? 'requesting'
                                : notifications.permission === 'denied'
                                  ? 'denied'
                                  : notifications.error
                                    ? 'error'
                                    : notifications.enabled
                                      ? notifications.permission === 'granted'
                                        ? 'enabled'
                                        : 'waiting'
                                      : 'disabled';
                            return (
                              <div key={item.localKey}>
                                {separator}
                                <SettingsRow
                                  title={t('browserNotifications.label')}
                                  description={[
                                    t('browserNotifications.description'),
                                    t(`browserNotifications.${status}`),
                                    ...(!notifications.persistent
                                      ? [t('browserNotifications.temporary')]
                                      : []),
                                  ].join(' ')}
                                  control={
                                    <div className="flex items-center gap-2">
                                      {notifications.enabled &&
                                        notifications.permission ===
                                          'default' && (
                                          <Button
                                            variant="outline"
                                            size="sm"
                                            disabled={notifications.pending}
                                            onClick={() =>
                                              void notifications.setEnabled(
                                                true,
                                              )
                                            }
                                          >
                                            {t('browserNotifications.allow')}
                                          </Button>
                                        )}
                                      <Switch
                                        aria-label={t(
                                          'browserNotifications.label',
                                        )}
                                        checked={notifications.enabled}
                                        disabled={
                                          notifications.pending ||
                                          (unavailable &&
                                            !notifications.enabled)
                                        }
                                        onCheckedChange={(enabled) =>
                                          void notifications.setEnabled(enabled)
                                        }
                                      />
                                    </div>
                                  }
                                />
                              </div>
                            );
                          }
                          if (item.type === 'local') {
                            return (
                              <div key={item.localKey}>
                                {separator}
                                <SettingsRow
                                  title={t('settings.label.ui.chatWidth')}
                                  description={t(
                                    'settings.description.ui.chatWidth',
                                  )}
                                  control={renderSelect(
                                    chatWidthMode,
                                    (next) =>
                                      onChatWidthModeChange(
                                        next as ChatWidthMode,
                                      ),
                                    [
                                      {
                                        value: '1000',
                                        label: t(
                                          'settings.option.ui.chatWidth.1000',
                                        ),
                                      },
                                      {
                                        value: 'wide',
                                        label: t(
                                          'settings.option.ui.chatWidth.wide',
                                        ),
                                      },
                                    ],
                                    t('settings.label.ui.chatWidth'),
                                    false,
                                  )}
                                />
                              </div>
                            );
                          }
                          if (item.type === 'live') {
                            return liveSetup ? (
                              <div key="live-voice-setup">
                                {separator}
                                <LiveVoiceSettingsCard setup={liveSetup} />
                              </div>
                            ) : null;
                          }
                          if (item.type === 'local-control') {
                            return (
                              <div key="local-control">
                                {separator}
                                <LocalControlSettingsCard />
                              </div>
                            );
                          }

                          if (
                            (item.setting.key === LANGUAGE_SETTING_KEY ||
                              item.setting.key === 'visionBridgeTimeoutMs') &&
                            scope === 'workspace' &&
                            !workspaceSettingsWritable
                          ) {
                            // Standalone sessions can edit these settings at
                            // user scope only.
                            // スタンドアロンのセッションは、これらの設定をユーザースコープでしか編集できない。
                            return null;
                          }

                          if (
                            item.setting.key === OUTPUT_LANGUAGE_SETTING_KEY &&
                            scope === 'workspace'
                          ) {
                            // The language command persists this at user
                            // scope only; showing it under the workspace tab
                            // would imply a workspace override that the write
                            // path cannot honor.
                            // 言語コマンドはこれをユーザースコープにしか保存しない。Workspace タブに出すと、
                            // 書き込み処理が実現できないワークスペース単位の上書きがあるように見えてしまう。
                            return null;
                          }

                          // 【補足】デーモン設定の行。説明文にスコープの注意書き（他方のスコープでも変更済み等）を
                          // 連結し、選択中スコープに値があればスコープ名のバッジ、真偽値が未設定なら「未設定」バッジを出す。
                          const setting = item.setting;
                          const description = formatSettingDescription(
                            setting,
                            t,
                          );
                          const hintKey = scopeHintKey(setting, scope);
                          const hasScopeValue = scopeHasValue(setting, scope);
                          const unsetBadgeId =
                            setting.type === 'boolean' &&
                            resolveValue(setting, scope) === undefined
                              ? `${settingsId}-unset-${setting.key}`
                              : undefined;
                          const scopeHint = hintKey
                            ? t(hintKey, {
                                scope: t(
                                  scope === 'workspace'
                                    ? 'settings.scope.user'
                                    : 'settings.scope.workspace',
                                ),
                              })
                            : undefined;
                          return (
                            <div key={setting.key}>
                              {separator}
                              <SettingsRow
                                title={formatSettingLabel(setting, t)}
                                description={
                                  [description, scopeHint]
                                    .filter(Boolean)
                                    .join(' · ') || undefined
                                }
                                metadata={
                                  hasScopeValue ? (
                                    <Badge variant="secondary">
                                      {scope === 'workspace'
                                        ? t('settings.scope.workspace')
                                        : t('settings.scope.user')}
                                    </Badge>
                                  ) : unsetBadgeId ? (
                                    <Badge id={unsetBadgeId} variant="outline">
                                      {t('settings.value.unset')}
                                    </Badge>
                                  ) : undefined
                                }
                                control={
                                  busyKey === setting.key ? (
                                    <Spinner />
                                  ) : (
                                    renderSettingControl(setting, unsetBadgeId)
                                  )
                                }
                              />
                            </div>
                          );
                        })}
                      </FieldGroup>
                    </CardContent>
                  </Card>
                )}
                {showModelManagement && modelManagementSectionProps && (
                  <div
                    className={
                      activeRows.length > 0 || modelPreferencesCwd
                        ? 'mt-4'
                        : undefined
                    }
                  >
                    {modelPreferencesCwd ? (
                      <details>
                        <summary className="mb-2 cursor-pointer text-sm font-medium">
                          {t('settings.modelPreferences.providerSettings')}
                        </summary>
                        <ModelManagementSection
                          {...modelManagementSectionProps}
                        />
                      </details>
                    ) : (
                      <ModelManagementSection
                        {...modelManagementSectionProps}
                      />
                    )}
                  </div>
                )}
                {showConnections && connections}
                {showArchivedSessions && (
                  <div>
                    <h2 className="mb-4 flex items-center gap-2 text-base font-semibold">
                      <ArchiveIcon size={18} aria-hidden="true" />
                      {activeGroup.label}
                    </h2>
                    {archivedSessions}
                  </div>
                )}
                {showWorkspaceDirectories && workspaceDirectoriesSection}
              </div>
            )}
          </section>
        </TabsContent>
      </Tabs>

      {!embedded && (
        <div className="border-t border-border px-5 py-3 text-xs text-muted-foreground">
          {t('settings.footer')}
        </div>
      )}
    </div>
  );
}

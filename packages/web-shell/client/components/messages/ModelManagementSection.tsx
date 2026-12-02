import type { WebShellModelManagementOptions } from '../../modelManagement';
import { useEffect, useId, useState } from 'react';
import type {
  DaemonModelConfiguration,
  DaemonModelConfigurationUpdateResult,
} from '@qwen-code/sdk/daemon';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Field, FieldLabel, FieldDescription } from '../ui/field';
import type {
  DaemonWorkspaceProviderModel,
  DaemonWorkspaceProviderStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { isDiscontinuedSettingsModel } from '../../utils/composerModels';
import styles from './ModelManagementSection.module.css';

// 【補足】このファイルの役割: Web Shell の設定画面（Settings）にある「モデル管理」セクションの UI。
// - デーモン（daemon）から取得したプロバイダー一覧（DaemonWorkspaceProviderStatus[]）と、
//   設定ファイルに保存済みのモデル設定（DaemonModelConfiguration[]）をマージして、プロバイダーごとにモデル行を表示する。
// - 各行で「現在のモデルに設定」「削除（インライン確認付き）」「コンテキストウィンドウ（context window）サイズの編集」ができる。
// - 呼び出し元: packages/web-shell/client/components/messages/SettingsMessage.tsx が
//   modelManagementSectionProps を渡して <ModelManagementSection> を描画する。
// - 実際の選択・削除・保存処理はコールバック（onSelectModel / onDeleteModel / onUpdateContextWindow）として
//   親から注入され、このコンポーネント自身は通信を行わない（表示と入力検証のみ）。
// - テスト: 同ディレクトリの ModelManagementSection.dom.test.tsx。

// 【補足】削除対象モデルを特定するための情報。key は保存済み設定のキー（ある場合のみ）。
// 同じ modelId でも baseUrl（エンドポイント）が違えば別モデルなので baseUrl も持つ。
export interface ModelDeleteTarget {
  key?: string;
  authType: string;
  modelId: string;
  baseUrl?: string;
}

// 【補足】WebShellModelManagementOptions（allowAdd / allowDelete）を継承（extends）し、
// ホストアプリ側のポリシーで「追加」「削除」ボタンの表示可否を切り替えられるようにしている。
// onUpdateContextWindow は省略可能（?）で、未指定ならウィンドウサイズ編集 UI 自体を出さない。
export interface ModelManagementProps extends WebShellModelManagementOptions {
  providers: DaemonWorkspaceProviderStatus[];
  configurations?: DaemonModelConfiguration[];
  onUpdateContextWindow?: (
    key: string,
    size: number | null,
  ) => Promise<DaemonModelConfigurationUpdateResult>;
  /** Effective current model id (ACP or base form), for the "current" badge. （「現在」バッジ表示用の、実際に有効な現在のモデル ID。ACP 形式または base 形式） */
  currentModelId: string | undefined;
  loading: boolean;
  error: Error | undefined;
  /** True while a select/delete request is in flight. （選択・削除リクエストの処理中は true） */
  busy: boolean;
  onSelectModel: (modelId: string) => void;
  onDeleteModel: (target: ModelDeleteTarget) => void;
  onAddModel: () => void;
}

// 【補足】モデル行を一意に識別するキー（React の key と「現在行」「削除確認中の行」の判定に使う）。
// authType・modelId・baseUrl を連結し、同一モデル ID でもエンドポイントが違えば別行として扱う。
function rowKeyFor(
  provider: DaemonWorkspaceProviderStatus,
  model: DaemonWorkspaceProviderModel,
): string {
  return `${provider.authType}:${model.modelId}:${model.baseUrl ?? ''}`;
}

/**
 * Resolves the single row that is "current", returning its row key. Preferring a
 * provider-qualified `modelId` match identifies an endpoint variant precisely.
 * A bare id is used only when it has one possible row; ambiguous ids defer to
 * the server's `isCurrent` flag instead of guessing the first endpoint.
 *
 * 日本語
 * 「現在のモデル」に該当する行を 1 つだけ決め、その行キーを返す。プロバイダー修飾付きの
 * `modelId` との完全一致を優先することで、どのエンドポイントのバリアントかを正確に特定できる。
 * 修飾なしの素の ID（base id）は候補が 1 行しかない場合にだけ使い、曖昧な場合は先頭の
 * エンドポイントを推測で選ばずに、サーバーが付けた `isCurrent` フラグに従う。
 *
 * 【補足】判定順序:
 * 1. currentModelId と model.modelId の完全一致
 * 2. currentModelId と model.baseModelId が一致する行がちょうど 1 つ
 * 3. サーバー側の isCurrent が true の行
 * どれにも該当しなければ undefined（「現在」バッジを出さない）。
 */
function findCurrentRowKey(
  providers: DaemonWorkspaceProviderStatus[],
  currentModelId: string | undefined,
): string | undefined {
  const all = providers.flatMap((provider) =>
    provider.models.map((model) => ({ provider, model })),
  );
  if (currentModelId) {
    const exact = all.find(({ model }) => model.modelId === currentModelId);
    if (exact) return rowKeyFor(exact.provider, exact.model);
    const byBase = all.filter(
      ({ model }) => model.baseModelId === currentModelId,
    );
    if (byBase.length === 1) {
      return rowKeyFor(byBase[0]!.provider, byBase[0]!.model);
    }
  }
  const flagged = all.find(({ model }) => model.isCurrent);
  return flagged ? rowKeyFor(flagged.provider, flagged.model) : undefined;
}

export function ModelManagementSection({
  allowAdd = true,
  allowDelete = true,
  providers,
  configurations = [],
  onUpdateContextWindow,
  currentModelId,
  loading,
  error,
  busy,
  onSelectModel,
  onDeleteModel,
  onAddModel,
}: ModelManagementProps) {
  const { t } = useI18n();
  // 【補足】削除の確認表示中の行キー。null なら確認中の行は無い（同時に確認できるのは 1 行だけ）。
  const [confirmKey, setConfirmKey] = useState<string | null>(null);

  // 【補足】ホストのポリシーで削除が禁止に切り替わったら、表示中の確認 UI も閉じる。
  useEffect(() => {
    if (!allowDelete) setConfirmKey(null);
  }, [allowDelete]);

  // Escape dismisses the inline delete confirmation — the conventional gesture,
  // so keyboard users don't have to Tab to Cancel.
  //
  // 日本語
  // Escape キーでインラインの削除確認を閉じる（一般的な操作慣習）。これによりキーボード利用者が
  // Tab で「キャンセル」ボタンまで移動しなくて済む。
  // 【補足】確認中のときだけ document に keydown リスナーを登録し、useEffect の戻り値（クリーンアップ関数）で
  // 解除する。確認が終わる・アンマウントされると自動で外れるのでリスナーが漏れない。
  useEffect(() => {
    if (confirmKey === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setConfirmKey(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [confirmKey]);

  // 【補足】表示用リストの組み立て手順:
  // 1. providers を浅くコピー（models 配列も複製）して displayProviders とする（props を直接変更しないため）。
  // 2. 保存済み設定を key で重複排除（Map に入れると同じ key は後勝ちで 1 件になる）。
  // 3. どのプロバイダーのモデルにも紐付いていない設定（missing）を探し、
  //    同じ authType のプロバイダーに行として追加する。該当プロバイダーが無ければ仮のプロバイダーを作る。
  //    こうすることで「保存はされているが現在のランタイムには無い」設定も一覧に表示・削除できる。
  // 4. 廃止済みの組み込み OAuth モデルを除外する（下のコメント参照）。
  const displayProviders = providers.map((provider) => ({
    ...provider,
    models: [...provider.models],
  }));
  const uniqueConfigurations = [
    ...new Map(configurations.map((config) => [config.key, config])).values(),
  ];
  const missing = uniqueConfigurations.filter(
    (config) =>
      !providers.some((provider) =>
        provider.models.some((model) => model.configurationKey === config.key),
      ),
  );
  for (const config of missing) {
    let provider = displayProviders.find(
      (item) => item.authType === config.authType,
    );
    if (!provider) {
      provider = {
        kind: 'model_provider',
        status: 'ok',
        authType: config.authType,
        current: false,
        models: [],
      };
      displayProviders.push(provider);
    }
    provider.models.push({
      configurationKey: config.key,
      modelId: config.key,
      baseModelId: config.modelId,
      name: config.name || config.modelId,
      baseUrl: config.baseUrl,
      envKey: config.envKey,
      contextLimit: config.contextWindowSize,
      isCurrent: false,
      isRuntime: false,
    });
  }
  // Settings is the third surface that has to drop the discontinued built-in
  // OAuth entry, so it asks the shared policy rather than restating it. The
  // filter runs on the merged list, not on `providers`, because the loop above
  // recreates the row from a persisted configuration after the provider input
  // has been read (issue #13965).
  //
  // 日本語
  // 廃止された組み込み OAuth のエントリを除外しなければならない画面は 3 つあり、設定画面はその 3 つ目。
  // そのためルールをここで書き直さず、共通のポリシー関数（isDiscontinuedSettingsModel）に問い合わせる。
  // フィルターを `providers` ではなくマージ後のリストに適用するのは、上のループが provider 入力を
  // 読み終えた後に、保存済み設定から行を作り直してしまうため（issue #13965）。
  // 【補足】isDiscontinuedSettingsModel は packages/web-shell/client/utils/composerModels.ts にあり、
  // コンポーザーで表示対象外かつ現在使用中でないモデルを「廃止」と判定する（使用中なら残す）。
  for (const provider of displayProviders) {
    provider.models = provider.models.filter(
      (model) => !isDiscontinuedSettingsModel(provider, model),
    );
  }
  const hasModels = displayProviders.some((p) => p.models.length > 0);
  const currentRowKey = findCurrentRowKey(providers, currentModelId);

  // 【補足】描画内容:
  // - ヘッダー（タイトルと、allowAdd 時の「追加」ボタン）
  // - エラー / 読み込み中 / 空 の各メッセージ
  // - プロバイダーごとのモデル行。各行は情報欄（名前・バッジ・説明・baseUrl・コンテキスト長・
  //   モダリティ・認証用環境変数名・用途・ウィンドウ編集）と操作欄（現在に設定・削除）から成る。
  // - baseUrl は表示時に `?` や `#` 以降（クエリ文字列など）を切り落とす。
  //   【推測】クエリにトークン等が含まれる可能性を考え、画面に出さないため。
  return (
    <div className={styles.section} data-testid="model-management">
      <div className={styles.header}>
        <span className={styles.title}>{t('settings.models.title')}</span>
        {allowAdd && (
          <button
            type="button"
            className={styles.addButton}
            disabled={busy}
            onClick={onAddModel}
          >
            {t('settings.models.add')}
          </button>
        )}
      </div>

      {error && <div className={styles.hint}>{error.message}</div>}
      {loading && !hasModels && (
        <div className={styles.hint}>{t('settings.models.loading')}</div>
      )}
      {!loading && !hasModels && !error && (
        <div className={styles.empty}>{t('settings.models.empty')}</div>
      )}

      {displayProviders.map((provider, providerIndex) =>
        provider.models.length === 0 ? null : (
          // Include the index: two providers can share an authType (e.g. two
          // OpenAI-compatible endpoints), which would collide on authType alone.
          // インデックスも含める: 2 つのプロバイダーが同じ authType を持つことがあり（例: OpenAI 互換の
          // エンドポイントが 2 つ）、authType だけだとキーが衝突するため。
          <div
            className={styles.provider}
            key={`${provider.authType}:${providerIndex}`}
          >
            <div className={styles.providerName}>{provider.authType}</div>
            {provider.models.map((model) => {
              // 【補足】この行に対応する保存済み設定。同じ key の設定がちょうど 1 件の場合だけ採用し、
              // 0 件や複数件（曖昧）のときは undefined にして用途表示・ウィンドウ編集を出さない。
              const candidates = configurations.filter(
                (config) => config.key === model.configurationKey,
              );
              const configuration =
                candidates.length === 1 ? candidates[0] : undefined;
              // 【補足】元の providers（ランタイム由来）に含まれる行だけ「現在に設定」できる。
              // 上で保存済み設定から補った行は includes で見つからないので選択不可となり、
              // 「保存済み設定（savedConfiguration）」バッジが付く。
              const canSelect = providers.some((source) =>
                source.models.includes(model),
              );
              const rowKey = rowKeyFor(provider, model);
              const current = rowKey === currentRowKey;
              const confirming = confirmKey === rowKey;
              // Screen-reader label so identically-named row actions are
              // distinguishable by which model they target.
              // スクリーンリーダー用のラベル。同じ名前の行操作ボタン（「削除」など）が、どのモデルを
              // 対象にしているかで区別できるようにする（aria-label に連結して使う）。
              const modelLabel = model.name || model.baseModelId;
              // 【補足】削除は 2 段階: 「削除」→ 同じ位置に「削除を確定」「キャンセル」を表示。
              // 確定時は configurationKey・baseUrl がある場合だけスプレッド構文（...）で
              // オブジェクトに含める（undefined のプロパティを送らないための書き方）。
              // ランタイム由来（isRuntime）のモデルは設定ファイルに無いため削除ボタン自体を出さない。
              return (
                <div className={styles.modelRow} key={rowKey}>
                  <div className={styles.modelInfo}>
                    <span className={styles.modelName}>
                      {model.name || model.baseModelId}
                    </span>
                    {current && (
                      <span className={styles.currentBadge}>
                        {t('settings.models.current')}
                      </span>
                    )}
                    {model.isRuntime && (
                      <span className={styles.runtimeBadge}>
                        {t('settings.models.runtime')}
                      </span>
                    )}
                    {!canSelect && (
                      <span className={styles.runtimeBadge}>
                        {t('settings.models.savedConfiguration')}
                      </span>
                    )}
                    {model.name && model.name !== model.baseModelId && (
                      <span className={styles.modelId}>
                        {model.baseModelId}
                      </span>
                    )}
                    {model.description && (
                      <div className={styles.modelDescription}>
                        {model.description}
                      </div>
                    )}
                    {model.baseUrl && (
                      <span className={styles.modelBaseUrl}>
                        {model.baseUrl.split(/[?#]/)[0]}
                      </span>
                    )}
                    {(model.contextLimit ||
                      model.modalities ||
                      model.envKey) && (
                      <div className={styles.modelDetails}>
                        {model.contextLimit !== undefined &&
                          model.contextLimit > 0 && (
                            <span>
                              {t('settings.models.context', {
                                tokens: model.contextLimit.toLocaleString(),
                              })}
                            </span>
                          )}
                        {(
                          [
                            ['image', 'auth.advanced.modalityImage'],
                            ['video', 'auth.advanced.modalityVideo'],
                            ['audio', 'auth.advanced.modalityAudio'],
                            ['pdf', 'auth.advanced.modalityPdf'],
                          ] as const
                        ).map(([key, label]) =>
                          model.modalities?.[key] ? (
                            <span className={styles.capability} key={key}>
                              {t(label)}
                            </span>
                          ) : null,
                        )}
                        {model.envKey && (
                          <span>
                            {t('settings.models.credentialEnv')}:{' '}
                            <code>{model.envKey}</code>
                          </span>
                        )}
                      </div>
                    )}
                    {configuration && (
                      <>
                        {configuration.purpose !== 'chat' && (
                          <span className={styles.capability}>
                            {t(`auth.purpose.${configuration.purpose}`)}
                          </span>
                        )}
                        {configuration.canEditContextWindow === false && (
                          <div className={styles.modelDescription}>
                            {t('settings.models.ambiguousWindow')}
                          </div>
                        )}
                        {onUpdateContextWindow &&
                          configuration.canEditContextWindow !== false && (
                            <ModelWindowEditor
                              configuration={configuration}
                              busy={busy}
                              onSave={onUpdateContextWindow}
                            />
                          )}
                      </>
                    )}
                  </div>
                  <div className={styles.modelActions}>
                    {!current && canSelect && (
                      <button
                        type="button"
                        className={styles.actionButton}
                        disabled={busy}
                        aria-label={`${t('settings.models.setCurrent')} ${modelLabel}`}
                        onClick={() => onSelectModel(model.modelId)}
                      >
                        {t('settings.models.setCurrent')}
                      </button>
                    )}
                    {allowDelete &&
                      !model.isRuntime &&
                      (confirming ? (
                        <>
                          <button
                            type="button"
                            className={styles.confirmButton}
                            disabled={busy}
                            aria-label={`${t('settings.models.confirmDelete')} ${modelLabel}`}
                            onClick={() => {
                              if (!allowDelete) return;
                              setConfirmKey(null);
                              onDeleteModel({
                                ...(model.configurationKey
                                  ? { key: model.configurationKey }
                                  : {}),
                                authType: provider.authType,
                                modelId: model.baseModelId,
                                ...(model.baseUrl
                                  ? { baseUrl: model.baseUrl }
                                  : {}),
                              });
                            }}
                          >
                            {t('settings.models.confirmDelete')}
                          </button>
                          <button
                            type="button"
                            className={styles.actionButton}
                            disabled={busy}
                            aria-label={`${t('settings.models.cancel')} ${modelLabel}`}
                            onClick={() => setConfirmKey(null)}
                          >
                            {t('settings.models.cancel')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className={styles.deleteButton}
                          disabled={busy}
                          aria-label={`${t('settings.models.delete')} ${modelLabel}`}
                          onClick={() => setConfirmKey(rowKey)}
                        >
                          {t('settings.models.delete')}
                        </button>
                      ))}
                  </div>
                </div>
              );
            })}
          </div>
        ),
      )}
    </div>
  );
}

// 【補足】保存済みモデル設定のコンテキストウィンドウ（context window）サイズを編集する小さなフォーム。
// - 非編集時は「編集」ボタンと、直前の保存結果メッセージ（notice）だけを表示する。
// - 入力値は空（= 自動 / null を送る）か、1〜10,000,000 の整数のみ有効。
// - 送信時は onSave（親の onUpdateContextWindow）の Promise を待ち、結果に応じて
//   「ランタイムへの同期失敗」「再起動が必要な保存」「保存完了」のいずれかを通知する。
//   失敗（reject）時はエラーメッセージを role="alert" で表示し、finally で保存中フラグを戻す。
function ModelWindowEditor({
  configuration,
  busy,
  onSave,
}: {
  configuration: DaemonModelConfiguration;
  busy: boolean;
  onSave: NonNullable<ModelManagementProps['onUpdateContextWindow']>;
}) {
  const { t } = useI18n();
  // 【補足】useId は React が生成する一意 ID。label の htmlFor と input の id、説明文の aria-describedby を結ぶ。
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const valid =
    !value.trim() ||
    (/^\d+$/.test(value.trim()) &&
      Number(value) >= 1 &&
      Number(value) <= 10_000_000);
  if (!editing)
    return (
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          aria-label={`${t('settings.models.editWindow')} ${configuration.name || configuration.modelId}`}
          onClick={() => {
            setValue(configuration.contextWindowSize?.toString() ?? '');
            setError('');
            setNotice('');
            setEditing(true);
          }}
        >
          {t('settings.models.editWindow')}
        </Button>
        {notice && (
          <span role="status" className="text-xs text-muted-foreground">
            {notice}
          </span>
        )}
      </div>
    );
  return (
    <form
      className="mt-3 flex max-w-md flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || saving || busy) return;
        setSaving(true);
        setError('');
        onSave(configuration.key, value.trim() ? Number(value) : null)
          .then((result) => {
            setEditing(false);
            setNotice(
              result.runtimeSync?.status === 'failed'
                ? t('settings.models.runtimeSyncFailed')
                : result.requiresRestart
                  ? t('settings.models.windowSaved')
                  : t('settings.models.saved'),
            );
          })
          .catch((err: unknown) =>
            setError(err instanceof Error ? err.message : String(err)),
          )
          .finally(() => setSaving(false));
      }}
    >
      <Field>
        <FieldLabel htmlFor={id}>{t('settings.models.editWindow')}</FieldLabel>
        <Input
          id={id}
          value={value}
          inputMode="numeric"
          placeholder={t('common.auto')}
          disabled={saving || busy}
          aria-invalid={!valid}
          aria-describedby={`${id}-hint`}
          onChange={(event) => setValue(event.target.value)}
        />
        <FieldDescription id={`${id}-hint`}>
          {valid
            ? t('settings.models.windowHint')
            : t('auth.advanced.tokenLimitInvalid', {
                field: t('auth.advanced.contextWindow'),
              })}
        </FieldDescription>
      </Field>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          aria-label={`${t('common.save')} ${configuration.name || configuration.modelId}`}
          disabled={!valid || saving || busy}
        >
          {t('common.save')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={saving || busy}
          aria-label={`${t('settings.models.cancel')} ${configuration.name || configuration.modelId}`}
          onClick={() => setEditing(false)}
        >
          {t('settings.models.cancel')}
        </Button>
      </div>
    </form>
  );
}

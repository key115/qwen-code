/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useId, useMemo, useState } from 'react';
import {
  DaemonHttpError,
  type DaemonModelPreference,
  type DaemonModelPreferenceEffort,
  type DaemonModelPreferenceField,
  type DaemonModelPreferenceRow,
  type DaemonModelPreferenceScope,
  type DaemonModelPreferences,
  type DaemonModelPreferencesPatch,
  type DaemonClient,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonWorkspaceEventSignals } from '../../daemon/session/DaemonSessionProvider';
import { useDaemonResource } from '../../daemon/workspace/hooks/useDaemonResource';
import { useWorkspaceEventReload } from '../../daemon/workspace/hooks/useWorkspaceEventReload';
import { useI18n } from '../../i18n';
import { isDiscontinuedSettingsModel } from '../../utils/composerModels';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Switch } from '../ui/switch';
import styles from './ModelPreferencesSection.module.css';

// 【補足】このファイルの役割: 設定画面の「モデルごとの設定（Model Preferences）」テーブル UI。
// - モデルごとに「思考（thinking）の有効/無効」「推論の強さ（reasoning effort）」「コンテキストウィンドウ」を
//   user スコープ（ユーザー全体）または workspace スコープ（そのワークスペースだけ）で上書きできる。
// - データはデーモンの REST API（GET/PATCH /workspaces/:workspace/model-preferences）から取得・保存する
//   （packages/sdk-typescript/src/daemon/DaemonClient.ts の modelPreferences() / updateModelPreferences()）。
// - 呼び出し元: packages/web-shell/client/components/messages/SettingsMessage.tsx が
//   <WorkspaceModelPreferencesSection workspaceCwd scope> を描画する。
// - 編集内容はすぐには送らず「下書き（draft）」としてスコープ別に保持し、「保存」で差分だけを PATCH する。
// - 構成: WorkspaceModelPreferencesSection（接続先の選択）→ ScopedModelPreferencesSection（読み込み・再読込）
//   → ModelPreferencesSection（下書き管理・保存）→ ModelPreferenceRow（1 モデル分の行）。

// 【補足】1 モデル分の下書き。各フィールドは 3 状態を取る:
// - undefined: 未編集（サーバーの値をそのまま表示）
// - null: 「継承に戻す」を選んだ（保存時に null を送り、このスコープの上書きを削除する）
// - 値あり: 新しい値で上書きする
// contextWindow は入力途中の文字列をそのまま持つため string 型。
type DraftRow = {
  contextWindow?: string | null;
  enabled?: boolean | null;
  effort?: DaemonModelPreferenceEffort | null;
};
// 【補足】スコープ 1 つ分の下書き。キーはモデルの key。modelName は、カタログ再読込でモデルが消えた場合にも
// 「このモデルの編集は適用できない」と名前付きで表示するために保持しておく表示名。
// `DraftRow & {...}` は交差型（intersection type）で、Java の継承に近いが型の合成として扱われる。
type ScopeDraft = Record<string, DraftRow & { modelName: string }>;

// 【補足】各フィールドの見出しに使う i18n キー。`as const` で値をリテラル型として固定し、
// t(FIELDS[field]) が正しい翻訳キー型として扱われるようにしている。
const FIELDS = {
  enabled: 'reasoning.thinking',
  effort: 'reasoning.effort',
  contextWindow: 'settings.modelPreferences.contextWindow',
} as const;

// 【補足】設定オブジェクトから指定フィールドの値を取り出す。contextWindow だけ直下にあり、
// enabled / effort は reasoning の下にネストしているため分岐している。
function fieldValue(
  value: DaemonModelPreference,
  field: DaemonModelPreferenceField,
) {
  return field === 'contextWindow'
    ? value.contextWindow
    : value.reasoning?.[field];
}

// 【補足】入力されたコンテキストウィンドウ値の検証。数字のみ・安全な整数範囲（Number.isSafeInteger）・
// 1 以上・モデルの上限（contextLimit）以下であれば有効。
function isValidContextWindow(value: string, limit: number): boolean {
  const count = Number(value);
  return (
    /^\d+$/u.test(value.trim()) &&
    Number.isSafeInteger(count) &&
    count >= 1 &&
    count <= limit
  );
}

export function WorkspaceModelPreferencesSection({
  workspaceCwd,
  scope,
}: {
  workspaceCwd: string;
  scope: DaemonModelPreferenceScope;
}) {
  const { client, baseUrl } = useWorkspace();
  // 【補足】key に接続先 baseUrl とワークスペースのパスを含めることで、どちらかが変わったら
  // 子コンポーネントを作り直し（再マウント）、古いワークスペースの下書きや読み込み状態を持ち越さない。
  return (
    <ScopedModelPreferencesSection
      key={`${baseUrl}:${workspaceCwd}`}
      client={client}
      workspaceCwd={workspaceCwd}
      scope={scope}
    />
  );
}

function ScopedModelPreferencesSection({
  client,
  workspaceCwd,
  scope,
}: {
  client: DaemonClient;
  workspaceCwd: string;
  scope: DaemonModelPreferenceScope;
}) {
  // 【補足】データ取得の流れ:
  // 1. workspaceByCwd で対象ワークスペース用の API クライアントを作る（useMemo で再生成を抑える）。
  // 2. useDaemonResource が初回に自動で modelPreferences() を呼び、data/loading/error を管理する。
  // 3. ワークスペースのイベント（settingsVersion の変化 = 他所で設定が変わった）を受けたら再読込する。
  // 4. 保存時は PATCH の応答（更新後の全データ）で replaceData し、再取得の往復を省く。
  const target = useMemo(
    () => client.workspaceByCwd(workspaceCwd),
    [client, workspaceCwd],
  );
  const load = useCallback(() => target.modelPreferences(), [target]);
  const { data, loading, error, reload, replaceData } = useDaemonResource(
    load,
    {
      autoLoad: true,
    },
  );
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(signals?.settingsVersion, reload, true, true);

  return (
    <ModelPreferencesSection
      scope={scope}
      data={data}
      loading={loading}
      error={error}
      onReload={reload}
      onSave={async (patch) => {
        replaceData(await target.updateModelPreferences(patch));
      }}
    />
  );
}

// 【補足】表示と下書き管理を担う本体（データ取得からは独立しており、テストでは props を直接与えられる）。
// onSave は PATCH を行う非同期関数で、失敗時は例外を投げる前提。
export function ModelPreferencesSection({
  scope,
  data,
  loading,
  error,
  onReload,
  onSave,
}: {
  scope: DaemonModelPreferenceScope;
  data?: DaemonModelPreferences;
  loading?: boolean;
  error?: Error;
  onReload?: () => void;
  onSave: (patch: DaemonModelPreferencesPatch) => Promise<void>;
}) {
  const { t } = useI18n();
  // 【補足】下書きと保存結果はスコープ（user / workspace）ごとに分けて保持する。
  // スコープのタブを切り替えても、もう一方の未保存の編集が消えないようにするため。
  // Partial<Record<K, V>> は「K の各キーを省略可能にした辞書型」。
  const [drafts, setDrafts] = useState<
    Partial<Record<DaemonModelPreferenceScope, ScopeDraft>>
  >({});
  const [feedback, setFeedback] = useState<
    Partial<
      Record<
        DaemonModelPreferenceScope,
        { saving?: boolean; error?: string; saved?: boolean }
      >
    >
  >({});
  // 【補足】保存が 409（Conflict: サーバー側のカタログが変わっていた）で失敗したときの data を記録する。
  // data が同じオブジェクトのまま（= まだ再読込していない）なら needsReload となり、保存を禁止して
  // 「再読込」ボタンを出す。再読込で data が新しいオブジェクトに変われば自動的に解除される。
  const [staleData, setStaleData] = useState<DaemonModelPreferences>();
  const needsReload = staleData !== undefined && staleData === data;
  const draft = drafts[scope] ?? {};
  const entries = Object.entries(draft);
  const status = feedback[scope];
  const dirty = entries.length > 0;
  // 【補足】user スコープは常に書き込み可。workspace スコープはサーバーが書き込み可と返した場合のみ
  // （【推測】信頼されていないワークスペース等では workspace 設定を書けないため）。
  const writable = scope === 'user' || data?.workspaceWritable === true;
  // 【補足】廃止済みの組み込みモデルは ModelManagementSection と同じ共通ポリシーで除外する。
  const models = (data?.models ?? []).filter(
    (model) =>
      !isDiscontinuedSettingsModel(model, {
        baseModelId: model.modelId,
        isCurrent: model.isCurrent,
      }),
  );
  const byKey = new Map(models.map((model) => [model.key, model]));
  // 【補足】下書きはあるが、現在のカタログに存在しないモデル（再読込で消えた等）。警告と「破棄」ボタンを出す。
  const unavailable = entries.filter(([key]) => !byKey.has(key));
  // 【補足】同名モデルの数。2 つ以上あるときだけ行にプロバイダー名を併記して区別する。
  const nameCounts = new Map<string, number>();
  for (const { name } of models) {
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const valid = entries.every(([key, row]) => {
    const model = byKey.get(key);
    return (
      model &&
      (row.contextWindow == null ||
        isValidContextWindow(row.contextWindow, model.contextLimit))
    );
  });
  // 【補足】どちらかのスコープが保存中なら保存不可（同時に 2 つの PATCH を走らせない）。
  // 保存可能条件: 変更あり・全行が有効・書き込み可・保存中でない・読み込み中でない・再読込待ちでない。
  const saving = feedback.user?.saving || feedback.workspace?.saving;
  const canSave =
    dirty && valid && writable && !saving && !loading && !needsReload;
  const setStatus = (next: typeof status) =>
    setFeedback((previous) => ({ ...previous, [scope]: next }));
  const clearDraft = () =>
    setDrafts((previous) => ({ ...previous, [scope]: undefined }));
  // 【補足】行からの編集を下書きにマージする。既存の下書きフィールドを残したまま value で上書きし、
  // 表示名（modelName）も記録する。編集したら前回の「保存しました」等の表示は消す。
  const edit = (
    { key, name, provider, authType }: DaemonModelPreferenceRow,
    value: DraftRow,
  ) => {
    setDrafts((previous) => ({
      ...previous,
      [scope]: {
        ...previous[scope],
        [key]: {
          ...previous[scope]?.[key],
          ...value,
          modelName: `${name} (${provider ?? authType})`,
        },
      },
    }));
    setStatus(undefined);
  };
  const discardUnavailable = (key: string) => {
    setDrafts((previous) => {
      const remaining = { ...previous[scope] };
      delete remaining[key];
      return { ...previous, [scope]: remaining };
    });
    setStatus(undefined);
  };
  // 【補足】保存処理:
  // 1. 下書きを DaemonModelPreferencesPatch に変換する。undefined のフィールドは含めず（変更なし）、
  //    null は「上書き解除」としてそのまま送る。contextWindow は文字列から数値に変換する。
  // 2. 成功したら下書きを消して「保存しました」を表示する。
  // 3. 409 Conflict の場合はカタログが古いとみなし、staleData を記録して再読込を促す（エラー表示はしない）。
  // 4. それ以外の失敗はエラーメッセージを表示する（下書きは残るので再試行できる）。
  const save = async () => {
    setStatus({ saving: true });
    try {
      await onSave({
        scope,
        changes: entries.map(([key, { contextWindow, enabled, effort }]) => ({
          key,
          ...(contextWindow !== undefined
            ? {
                contextWindow:
                  contextWindow === null ? null : Number(contextWindow),
              }
            : {}),
          ...(enabled !== undefined || effort !== undefined
            ? {
                reasoning: {
                  ...(enabled !== undefined ? { enabled } : {}),
                  ...(effort !== undefined ? { effort } : {}),
                },
              }
            : {}),
        })),
      });
      clearDraft();
      setStatus({ saved: true });
    } catch (cause) {
      if (cause instanceof DaemonHttpError && cause.status === 409) {
        setStaleData(data);
        setStatus(undefined);
        return;
      }
      setStatus({
        error:
          cause instanceof Error
            ? cause.message
            : t('settings.modelPreferences.saveFailed'),
      });
    }
  };

  // 【補足】フォームの送信（Enter キー含む）は canSave のときだけ save() を呼ぶ。
  // `void save()` は Promise を意図的に待たないことを示す書き方（未処理 Promise の lint 警告回避）。
  return (
    <form
      className={styles.panel}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) void save();
      }}
    >
      <h3 className={styles.title}>{t('settings.modelPreferences.title')}</h3>
      {(error || needsReload) && (
        <div className={styles.error}>
          <span role="alert">
            {error?.message ?? t('settings.modelPreferences.catalogChanged')}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onReload}
            disabled={loading}
          >
            {t(
              needsReload
                ? 'settings.modelPreferences.reload'
                : 'settings.modelPreferences.retry',
            )}
          </Button>
        </div>
      )}
      {!data && !error && <p role="status">{t('settings.models.loading')}</p>}
      {data && models.length === 0 && <p>{t('settings.models.empty')}</p>}
      {models.length > 0 && (
        <table
          className={styles.table}
          aria-label={t('settings.modelPreferences.title')}
        >
          <thead>
            <tr>
              <th scope="col">{t('settings.modelPreferences.name')}</th>
              <th scope="col">{t(FIELDS.enabled)}</th>
              <th scope="col">{t(FIELDS.effort)}</th>
              <th scope="col">{t(FIELDS.contextWindow)}</th>
            </tr>
          </thead>
          <tbody>
            {models.map((model) => (
              <ModelPreferenceRow
                key={model.key}
                model={model}
                showProvider={(nameCounts.get(model.name) ?? 0) > 1}
                scope={scope}
                draft={draft[model.key] ?? {}}
                readOnly={!writable || status?.saving === true}
                onEdit={(value) => edit(model, value)}
              />
            ))}
          </tbody>
        </table>
      )}
      {unavailable.map(([key, { modelName }]) => (
        <div key={key} className={styles.error}>
          <span role="alert">
            {t('settings.modelPreferences.unavailableModel', {
              model: modelName,
            })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={`${t('settings.modelPreferences.discardEdits')} · ${modelName}`}
            disabled={status?.saving}
            onClick={() => discardUnavailable(key)}
          >
            {t('settings.modelPreferences.discardEdits')}
          </Button>
        </div>
      ))}
      {status?.error && (
        <p className={styles.error} role="alert">
          {status.error}
        </p>
      )}
      {status?.saved && <p role="status">{t('settings.models.saved')}</p>}
      {data && (
        <footer className={styles.footer}>
          <p>{t('settings.modelPreferences.appliesNextTurn')}</p>
          <div className={styles.actions}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!dirty || status?.saving}
              onClick={() => {
                clearDraft();
                setStatus(undefined);
              }}
            >
              {t('settings.models.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={!canSave}>
              {t('settings.modelPreferences.save')}
            </Button>
          </div>
        </footer>
      )}
    </form>
  );
}

// 【補足】テーブルの 1 行（1 モデル）。表示値は「下書き → このスコープの保存値 → 継承値」の優先順で決まる。
// - scoped: 現在のスコープで保存されている値
// - inherited: このスコープで上書きしない場合に適用される値（workspace なら user 設定やモデル既定値）
// - effective: 最終的に適用される値（locked = システム側で固定されたフィールドはこちらを表示）
function ModelPreferenceRow({
  model,
  showProvider,
  scope,
  draft,
  readOnly,
  onEdit,
}: {
  model: DaemonModelPreferenceRow;
  showProvider: boolean;
  scope: DaemonModelPreferenceScope;
  draft: DraftRow;
  readOnly: boolean;
  onEdit: (draft: DraftRow) => void;
}) {
  const { t, language } = useI18n();
  const limitId = useId();
  const scoped = model.values[scope];
  const inherited = model.values.inherited[scope];
  const effective =
    scope === 'user' ? model.values.userEffective : model.values.effective;
  const ownEffort =
    draft.effort === null
      ? undefined
      : (draft.effort ?? scoped.reasoning?.effort);
  const inheritedEnabled =
    scope === 'workspace' ? model.values.user.reasoning?.enabled : undefined;
  // 【補足】思考（thinking）トグルの表示値。判定の概要:
  // 1. 無効化できないモデル（canDisable === false）は常に true 扱い。
  // 2. locked、または enabled/effort をどちらも編集していなければ、サーバー計算済みの effective 値。
  // 3. 編集中なら「下書き（null なら継承値）→ 保存値 → 継承値」の順で決め、それでも未定なら
  //    effort を指定していて「effort 指定で思考が有効になる」モデルなら true、そうでなければ継承値。
  const enabled =
    model.reasoning?.canDisable === false ||
    (model.locked.includes('enabled') ||
    (draft.enabled === undefined && draft.effort === undefined)
      ? effective.reasoning?.enabled
      : ((draft.enabled === null
          ? inheritedEnabled
          : (draft.enabled ?? scoped.reasoning?.enabled ?? inheritedEnabled)) ??
        (ownEffort && model.reasoning?.effortEnablesThinking
          ? true
          : inherited.reasoning?.enabled)));
  const effort = model.locked.includes('effort')
    ? effective.reasoning?.effort
    : (ownEffort ?? inherited.reasoning?.effort);
  const inheritedWindow = inherited.contextWindow ?? model.contextLimit;
  const scopedWindow = scoped.contextWindow ?? inheritedWindow;
  // 【補足】入力欄に表示するコンテキストウィンドウ文字列。locked なら実効値、
  // 「継承に戻す」(null) なら継承値、編集中ならその文字列、それ以外は保存値（上限で頭打ち）。
  const context = model.locked.includes('contextWindow')
    ? String(model.values.effective.contextWindow ?? model.contextLimit)
    : draft.contextWindow === null
      ? String(inheritedWindow)
      : (draft.contextWindow ??
        String(Math.min(scopedWindow, model.contextLimit)));
  const validContext = isValidContextWindow(context, model.contextLimit);
  const maxTokens = model.contextLimit.toLocaleString(language);
  const provider = showProvider ? (model.provider ?? model.authType) : null;
  const name = provider ? `${model.name} · ${provider}` : model.name;
  const label = (field: DaemonModelPreferenceField) =>
    `${name} · ${t(FIELDS[field])}`;
  const editable = (field: DaemonModelPreferenceField) =>
    !readOnly && !model.locked.includes(field);
  // 【補足】各セルの下に「値の出どころ（system / user / workspace / model）」を表示する小部品。
  // このスコープで値が設定されている（または下書きで設定した）場合は「継承に戻す」ボタンも出し、
  // 押すと下書きに null を入れる（保存時に上書きを削除）。
  const fieldSource = (field: DaemonModelPreferenceField) => {
    const value = draft[field];
    const set =
      value !== undefined
        ? value !== null
        : fieldValue(scoped, field) !== undefined;
    const source = model.locked.includes(field)
      ? 'system'
      : set
        ? scope
        : model.inheritedSources[scope][field];
    return (
      <div className={styles.source}>
        <span>{t(`settings.modelPreferences.source.${source}`)}</span>
        {set && editable(field) && (
          <button
            type="button"
            className={styles.reset}
            aria-label={`${label(field)} · ${t('settings.modelPreferences.inherit')}`}
            onClick={() => onEdit({ [field]: null })}
          >
            {t('settings.modelPreferences.inherit')}
          </button>
        )}
      </div>
    );
  };
  return (
    <tr className={styles.modelRow}>
      <th scope="row">
        <span className={styles.name}>{model.name}</span>
        {provider && <span className={styles.provider}>{provider}</span>}
      </th>
      <td>
        <span className={styles.compactLabel} aria-hidden="true">
          {t(FIELDS.enabled)}
        </span>
        {!model.reasoning ? (
          '—'
        ) : !model.reasoning.canDisable ? (
          <span>{t('settings.modelPreferences.alwaysOn')}</span>
        ) : (
          <>
            <Switch
              className={styles.thinkingToggle}
              aria-label={label('enabled')}
              checked={enabled === true}
              disabled={
                !editable('enabled') ||
                (enabled !== true && !model.reasoning.canEnable)
              }
              onCheckedChange={(value) => onEdit({ enabled: value })}
            />
            {fieldSource('enabled')}
          </>
        )}
      </td>
      <td>
        <span className={styles.compactLabel} aria-hidden="true">
          {t(FIELDS.effort)}
        </span>
        {model.reasoning?.efforts.length ? (
          <>
            <Select
              value={effort ?? ''}
              disabled={!editable('effort') || enabled !== true}
              onValueChange={(value) =>
                onEdit({ effort: value as DaemonModelPreferenceEffort })
              }
            >
              <SelectTrigger
                className={styles.effort}
                aria-label={label('effort')}
                size="sm"
              >
                <SelectValue
                  placeholder={t('settings.modelPreferences.providerDefault')}
                />
              </SelectTrigger>
              <SelectContent>
                {model.reasoning.efforts.map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`reasoning.effort.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {fieldSource('effort')}
          </>
        ) : (
          '—'
        )}
      </td>
      <td className={styles.contextCell}>
        <span className={styles.compactLabel} aria-hidden="true">
          {t(FIELDS.contextWindow)}
        </span>
        <div className={styles.contextControls}>
          <div className={styles.windowField}>
            <Input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              aria-label={label('contextWindow')}
              aria-invalid={!validContext}
              aria-describedby={
                validContext ? limitId : `${limitId} ${limitId}-error`
              }
              value={context}
              disabled={!editable('contextWindow')}
              onChange={(event) =>
                onEdit({ contextWindow: event.currentTarget.value })
              }
            />
            <span className={styles.windowUnit} aria-hidden="true">
              {t('settings.modelPreferences.tokens')}
            </span>
          </div>
          <span id={limitId} className={styles.windowLimit}>
            {t('settings.modelPreferences.limit', { tokens: maxTokens })}
          </span>
        </div>
        {!validContext && (
          <div id={`${limitId}-error`} role="alert" className={styles.error}>
            {t('settings.modelPreferences.invalidWindow', {
              tokens: maxTokens,
            })}
          </div>
        )}
        {fieldSource('contextWindow')}
      </td>
    </tr>
  );
}

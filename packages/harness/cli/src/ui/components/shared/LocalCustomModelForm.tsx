/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { useEffect, useReducer, useRef } from 'react';
import { Box, Text } from 'ink';
import {
  CUSTOM_MODEL_PROVIDER_CONFIG_ERROR,
  CustomModelProviderConfigError,
  DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS,
  ModelInferenceError,
  type Config,
  type CustomModelProviderProtocol,
  type CustomProviderModelEdit,
} from '@qwen-code/core';
import {
  createLocalProviderFromTui,
  updateLocalModelFromTui,
} from '../../utils/localCustomModels.js';
import type { CustomProviderModelSetting } from '../../../config/settingsSchema.js';
import { RadioButtonSelect } from './RadioButtonSelect.js';
import { InputField } from './InputField.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useKeyMatchers } from '../../hooks/useKeyMatchers.js';
import { Command } from '../../key/keyMatchers.js';
import { useSearchBuffer } from '../../hooks/useSearchBuffer.js';
import { useRegisterHints } from '../../contexts/HintRegistryContext.js';
import { useI18nService } from '../../i18n/index.js';
import { theme } from '../../semantic-colors.js';

// 【補足】このファイルの役割: カスタムモデル（ユーザーが登録する OpenAI / Anthropic / Gemini 互換の
// LLM エンドポイント）を新規登録・編集するための多画面フォーム。
// - 新規登録: ./CustomModelWizard.tsx から開かれ、保存時に createLocalProviderFromTui() が
//   実際にエンドポイントへ確認リクエストを送り（接続チェック）、成功したらユーザー設定に保存する。
// - 編集: edit を渡して開かれ（../ModelSelector.tsx から）、updateLocalModelFromTui() で上書きする。
// 画面（Page）の遷移:
//   form（基本項目一覧）─ 項目選択 → input（1 項目のテキスト入力）→ form に戻る
//   form → capabilities（コンテキスト長・最大出力・画像入力・思考制御）→ thinking → modes / levels
//   form → review（確認）→ 保存。コンテキスト長が未設定なら budget（128K 既定値を使う警告）を挟む。
// 状態はすべて useReducer の 1 つの State にまとめ、ページ切り替えも state.page の書き換えで表現する。

// 【補足】form 画面で編集できるテキスト項目。ユニオン型なので、これ以外の文字列はコンパイルエラーになる。
type Field =
  | 'baseUrl'
  | 'model'
  | 'displayName'
  | 'apiKey'
  | 'contextWindow'
  | 'maxOutputTokens';
type Page =
  | 'form'
  | 'input'
  | 'capabilities'
  | 'thinking'
  | 'modes'
  | 'levels'
  | 'review'
  | 'budget';
// 【補足】設定スキーマの型から「思考（thinking / extended reasoning）設定」部分の型を取り出している。
// NonNullable<X> は X から null / undefined を除いた型。capabilities も thinking も省略可能なので 2 回剥がす。
// Level は supportedEffortLevels 配列の要素型（[number] で配列の要素型を参照する TypeScript の書き方）。
type Thinking = NonNullable<
  NonNullable<CustomProviderModelSetting['capabilities']>['thinking']
>;
type Level = NonNullable<Thinking['supportedEffortLevels']>[number];
const levels: Level[] = ['low', 'medium', 'high', 'xhigh', 'max'];
// 【補足】フォーム全体の状態。
// - page / field: 表示中の画面と、input 画面で編集中の項目
// - focus: 各メニューの初期カーソル位置
// - selections: ページごとに最後にハイライトした項目キー（戻ってきたときにカーソル位置を復元する）
// - baseUrl / apiKey: プロバイダー単位の設定。model: モデル単位の設定（モデル ID・表示名・能力など）
// - saving / checking: 保存中 / 接続チェック中（checking 中だけ Esc でチェックを中断できる）
interface State {
  page: Page;
  field: Field;
  focus: number;
  selections: Partial<Record<Page, string>>;
  baseUrl: string;
  apiKey: string;
  model: CustomProviderModelSetting;
  error?: string;
  saving: boolean;
  checking: boolean;
}
type Action =
  | { type: 'remember'; page: Page; key: string }
  | { type: 'patch'; patch: Partial<State> }
  | { type: 'model'; patch: Partial<CustomProviderModelSetting> };
// 【補足】アクションは判別可能なユニオン（discriminated union）。type の値で中身の形が決まる。
// - remember: ページごとの最終ハイライト位置を記録
// - patch: State の一部を上書き
// - model: state.model の一部を上書きし、モデル設定が変わったのでエラー表示を消す
// いずれも既存オブジェクトを変更せずスプレッド構文で新しいオブジェクトを作る（React の不変更新の作法）。
function reducer(state: State, action: Action): State {
  if (action.type === 'remember')
    return {
      ...state,
      selections: { ...state.selections, [action.page]: action.key },
    };
  return action.type === 'patch'
    ? { ...state, ...action.patch }
    : {
        ...state,
        model: { ...state.model, ...action.patch },
        error: undefined,
      };
}
export function LocalCustomModelForm({
  config,
  protocol,
  edit,
  onClose,
  onSaved,
  providerIdPrefix = 'custom',
}: {
  config: Config;
  protocol: CustomModelProviderProtocol;
  edit?: CustomProviderModelEdit;
  onClose: () => void;
  onSaved: (key?: string, applied?: boolean) => void;
  /** Product namespace for generated provider IDs. */
  // 生成するプロバイダー ID に使う製品の名前空間。
  providerIdPrefix?: string;
}) {
  const i18n = useI18nService();
  const [state, dispatch] = useReducer(reducer, {
    page: 'form',
    field: 'baseUrl',
    focus: 0,
    selections: {},
    baseUrl: edit?.baseUrl ?? '',
    apiKey: '',
    model: edit?.model ?? {
      model: '',
      maxOutputTokens: DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS,
    },
    saving: false,
    checking: false,
  });
  // 【補足】新規登録時のプロバイダー ID は「custom-<UUID>」のようにランダム生成し、useRef で再描画をまたいで固定する
  // （描画のたびに UUID が変わると、保存時の ID が画面表示時と食い違うため）。
  const providerId = useRef(
    edit?.providerId ?? `${providerIdPrefix}-${randomUUID()}`,
  );
  // 【補足】saving は二重保存防止フラグ（state.saving は表示用、こちらは即時判定用）。
  // checkController は接続チェック中の HTTP リクエストを中断するための AbortController。
  const saving = useRef(false);
  const checkController = useRef<AbortController | undefined>(undefined);
  const keyMatchers = useKeyMatchers();
  // 【補足】アンマウント時（フォームが閉じられたとき）に実行中の接続チェックを中断するクリーンアップ。
  // useEffect のコールバックが返す関数がクリーンアップとして呼ばれる。
  useEffect(() => () => checkController.current?.abort(), []);
  // 【補足】接続チェック中（state.checking）だけ有効なキー処理。Esc でチェックを中断する。
  // 中断されると save() の catch でフォーム画面に戻る。
  useKeypress(
    (key) => {
      if (keyMatchers[Command.ESCAPE](key)) {
        checkController.current?.abort();
        return true;
      }
      return false;
    },
    { isActive: state.checking },
  );
  // 【補足】dispatch を短く呼ぶための小さなヘルパー群。go(page) はページ遷移でエラーとカーソル位置をリセットする。
  const patch = (patch: Partial<State>) => dispatch({ type: 'patch', patch });
  const modelPatch = (patch: Partial<CustomProviderModelSetting>) =>
    dispatch({ type: 'model', patch });
  const go = (page: Page) => patch({ page, error: undefined, focus: 0 });
  const thinking = state.model.capabilities?.thinking;
  const setThinking = (value: Thinking) =>
    modelPatch({
      capabilities: { ...state.model.capabilities, thinking: value },
    });
  // 【補足】以下は表示用の文字列: api（API 種別の表示名）、context（コンテキスト長。未設定なら既定 128K の旨）、
  // thinkingLabel（思考制御の要約。未設定なら「—」、努力レベルがあればその一覧）、labels（項目名）。
  const api =
    protocol === 'anthropic'
      ? 'Anthropic · Messages'
      : protocol === 'gemini'
        ? 'Google · Gemini'
        : protocol === 'openai-responses'
          ? 'OpenAI · Responses'
          : 'OpenAI · Chat Completions';
  const context = state.model.contextWindow
    ? `${state.model.contextWindow.toLocaleString('en-US')} tokens`
    : i18n.get('models.local.defaultBudget');
  const thinkingLabel = !thinking?.modes.length
    ? '—'
    : thinking.supportedEffortLevels?.length
      ? thinking.supportedEffortLevels.join(' / ')
      : i18n.get('models.local.configured');
  const labels: Record<Field, string> = {
    baseUrl: 'Base URL',
    model: 'Model ID',
    displayName: i18n.get('models.local.reviewName'),
    apiKey: 'API Key',
    contextWindow: i18n.get('models.local.contextCapacity'),
    maxOutputTokens: i18n.get('models.local.maxOutput'),
  };
  useRegisterHints('LocalCustomModelForm', [
    {
      label: i18n.get(
        state.checking
          ? 'models.local.checkingKeys'
          : state.saving
            ? 'models.local.saving'
            : state.page === 'review' || state.page === 'budget'
              ? 'models.local.reviewKeys'
              : 'models.local.formKeys',
      ),
      order: 20,
    },
  ]);
  const beginField = (field: Field, focus: number) =>
    patch({ page: 'input', field, focus, error: undefined });
  // 【補足】保存処理。手順:
  // 1. 二重実行を防ぎ、新規登録なら接続チェック中断用の AbortController を作る（編集時はチェックしない）。
  // 2. 表示名が空ならモデル ID を表示名として使う。
  // 3. 編集なら updateLocalModelFromTui()（API キーは入力があったときだけ上書き）、
  //    新規なら createLocalProviderFromTui() を呼ぶ。新規では protocol に応じて認証方式を決める
  //    （Anthropic: 'api-key'、Gemini: 'google-api-key'、OpenAI 系: 'bearer'＝Authorization: Bearer ヘッダー）。
  //    接続チェックが終わり設定ファイルへの書き込みが始まる直前に onPersist が呼ばれ、以降は中断不可になる。
  // 4. 成功したら onSaved(モデルキー, 適用できたか) で呼び出し元に通知する。
  // 5. Esc で中断された場合はエラーにせずフォーム画面へ戻る。それ以外はエラー内容に応じたメッセージを表示。
  const save = async () => {
    if (saving.current) return;
    saving.current = true;
    const controller = edit ? undefined : new AbortController();
    checkController.current = controller;
    patch({ saving: true, checking: !edit, error: undefined });
    try {
      const savedModel = {
        ...state.model,
        displayName: state.model.displayName || state.model.model,
      };
      const result = edit
        ? await updateLocalModelFromTui(config, edit, {
            baseUrl: state.baseUrl,
            ...(state.apiKey ? { apiKey: state.apiKey } : {}),
            model: savedModel,
          })
        : await createLocalProviderFromTui(
            config,
            {
              providerId: providerId.current,
              type: 'openai-compatible',
              protocol,
              authType:
                protocol === 'anthropic'
                  ? 'api-key'
                  : protocol === 'gemini'
                    ? 'google-api-key'
                    : 'bearer',
              baseUrl: state.baseUrl,
              apiKey: state.apiKey,
              model: state.model.model,
              displayName: state.model.displayName || state.model.model,
              models: [savedModel],
            },
            {
              signal: controller?.signal,
              onPersist: () => {
                checkController.current = undefined;
                patch({ checking: false });
              },
            },
          );
      onSaved(result.modelKey, result.applied);
    } catch (error) {
      if (controller?.signal.aborted) {
        go('form');
        return;
      }
      // Surface the real reason when the save gate rejects the account or the
      // upstream rejects the check request; other failures keep the generic hint.
      // 保存条件でアカウントが拒否された場合や接続先が確認要求を拒否した場合は本来の理由を示し、それ以外の失敗では共通の案内を使う。
      patch({
        error:
          error instanceof CustomModelProviderConfigError &&
          error.code === CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.accessDenied
            ? i18n.get('models.local.accessDenied')
            : error instanceof ModelInferenceError
              ? i18n.get('models.local.checkFailed', { reason: error.message })
              : i18n.get('models.local.saveFailed'),
      });
    } finally {
      saving.current = false;
      checkController.current = undefined;
      patch({ saving: false, checking: false });
    }
  };
  // 【補足】「確認して保存」選択時の入力検証。問題なければ review 画面へ進む。
  // - Base URL: http/https のみ。ユーザー名・パスワード・クエリ・フラグメントを含む URL は拒否する
  //   （認証情報を URL に埋め込ませない・API パスの組み立てを壊さないため）。new URL() が例外を投げる不正形式も同様。
  // - モデル ID は必須。
  // - Anthropic で努力レベルだけ選んで思考モードが未選択の設定は不完全として拒否する。
  const review = () => {
    try {
      // Existing environment references stay intact unless the URL was changed.
      // URL を変更しなければ、既存の環境変数参照をそのまま保つ。
      if (!edit || state.baseUrl !== edit.baseUrl) {
        const url = new URL(state.baseUrl);
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw new Error();
      }
    } catch {
      patch({ error: i18n.get('models.local.invalidUrl') });
      return;
    }
    if (!state.model.model.trim()) {
      patch({ error: i18n.get('models.local.modelRequired') });
      return;
    }
    if (
      protocol === 'anthropic' &&
      thinking?.supportedEffortLevels?.length &&
      !thinking.modes.length
    ) {
      patch({ error: i18n.get('models.local.thinkingIncomplete') });
      return;
    }
    go('review');
  };
  // 【補足】各ページ共通のメニュー描画ヘルパー。項目ごとに run（選択時の処理）を持たせ、
  // RadioButtonSelect には value として key を渡し、選択されたら key から run を引いて実行する。
  // - key に page と focus を含めることで、ページが変わるとコンポーネントを作り直し初期位置を反映させる。
  // - 'capabilities' / 'review' / 'done' 項目の直前には 1 行の余白を入れてグループを区切る。
  // - valueText（現在値）があれば項目名を 20 桁幅に揃え、その右に灰色で値を表示する。
  // - 初期位置は「このページで最後にハイライトした項目」を優先し、無ければ initialIndex。
  const menu = (
    items: Array<{
      key: string;
      label: string;
      sublabel?: string;
      valueText?: string;
      run: () => void;
    }>,
    back: () => void,
    initialIndex = 0,
  ) => (
    <RadioButtonSelect
      key={`${state.page}:${state.focus}`}
      showNumbers={false}
      enableNumericSelection={false}
      maxItemsToShow={10}
      renderItem={(item, { titleColor }) => {
        const row = items.find((entry) => entry.key === item.key)!;
        return (
          <Box
            marginBottom={
              ['capabilities', 'review', 'done'].includes(
                items[items.findIndex((entry) => entry.key === item.key) + 1]
                  ?.key,
              )
                ? 1
                : 0
            }
            flexDirection="column"
          >
            <Box>
              <Box
                width={row.valueText === undefined ? undefined : 20}
                flexShrink={0}
              >
                <Text color={titleColor}>{item.label}</Text>
              </Box>
              {row.valueText !== undefined && (
                <Text color={theme.text.secondary}>{row.valueText}</Text>
              )}
            </Box>
            {row.sublabel && (
              <Text color={theme.text.secondary}>{row.sublabel}</Text>
            )}
          </Box>
        );
      }}
      initialIndex={Math.max(
        0,
        state.selections[state.page]
          ? items.findIndex((item) => item.key === state.selections[state.page])
          : initialIndex,
      )}
      isFocused={!state.saving}
      items={items.map((item) => ({ ...item, value: item.key }))}
      onHighlight={(highlighted) => {
        dispatch({ type: 'remember', page: state.page, key: highlighted });
      }}
      onCancel={back}
      onSelect={(key) => {
        dispatch({ type: 'remember', page: state.page, key });
        items.find((item) => item.key === key)?.run();
      }}
    />
  );
  // 【補足】テキスト項目 1 行分のメニュー項目を作る。必須項目（Base URL とモデル ID）には「 *」を付け、
  // 選択されたら input ページへ遷移する。index は input から戻ったときのカーソル位置計算に使う。
  const fieldRow = (field: Field, value: string, index: number) => ({
    key: field,
    label: `${labels[field]}${field === 'baseUrl' || field === 'model' ? ' *' : ''}`,
    valueText: value || '—',
    run: () => beginField(field, index),
  });
  // 【補足】以下の JSX は state.page ごとに表示内容を切り替える（`条件 && <要素>` は条件が真のときだけ描画）。
  // - form: 編集時はモデル ID を変更不可として表示し、モデル ID 行を出さない（変えたい場合は新規登録する）。
  //   API キーは入力済み・既存キーありなら伏せ字で表示する。
  // - input: 1 項目の入力。数値項目（コンテキスト長・最大出力）は正の整数のみ受け付け、
  //   コンテキスト長は空欄可（既定値扱い）、最大出力は必須。確定後は次の項目にカーソルを進めて form に戻る。
  //   API キーは貼り付けた値をそのまま保持し、他の項目は前後の空白を除く。
  // - capabilities: コンテキスト長・最大出力・画像入力（Vision）の切り替え・思考制御。ハイライト中の項目の説明を下に出す。
  // - thinking: Anthropic のみ思考モード（modes）の設定があり、全プロトコル共通で努力レベル（levels）を選ぶ。
  // - modes: adaptive / enabled のチェック切り替え。enabled なら思考トークン予算（budget_tokens）必須か、
  //   両方選んだ場合は優先モードも選べる。外したモードに依存する設定は undefined に戻す。
  // - levels: low〜max の努力レベルを複数選択。Anthropic 以外ではモード未設定なら 'enabled' を自動で補い、
  //   順序は levels 配列の順に揃える。最後の 1 つを外すと supportsEffort を false にする。
  // - review / budget: 入力内容の要約と保存ボタン。コンテキスト長未設定なら一度 budget ページで
  //   「128K の予算を使うが、プロバイダーの上限は検証しない」と警告し、再度選択で保存する。
  return (
    <Box flexDirection="column">
      <Text bold>
        {i18n.get(
          state.page === 'review' || state.page === 'budget'
            ? 'models.local.reviewTitle'
            : ['thinking', 'modes', 'levels'].includes(state.page)
              ? 'models.local.thinkingControls'
              : state.page === 'capabilities'
                ? 'models.local.capabilitiesTitle'
                : edit
                  ? 'models.local.editTitle'
                  : 'models.local.addTitle',
        )}
      </Text>
      {state.page !== 'review' && state.page !== 'budget' && (
        <Text color={theme.text.secondary}>{api}</Text>
      )}
      {state.error && <Text color={theme.status.error}>{state.error}</Text>}
      <Box marginTop={1} flexDirection="column">
        {state.page === 'form' && (
          <>
            {edit && (
              <Text color={theme.text.secondary}>
                {i18n.get('models.local.identityFixed', {
                  model: state.model.model,
                })}
              </Text>
            )}
            {menu(
              [
                fieldRow('baseUrl', state.baseUrl, 0),
                ...(!edit ? [fieldRow('model', state.model.model, 1)] : []),
                fieldRow(
                  'displayName',
                  state.model.displayName ?? '',
                  edit ? 1 : 2,
                ),
                fieldRow(
                  'apiKey',
                  state.apiKey || edit?.hasApiKey ? '••••••••' : '',
                  edit ? 2 : 3,
                ),
                {
                  key: 'capabilities',
                  label: i18n.get('models.local.capabilities'),

                  run: () => go('capabilities'),
                },
                {
                  key: 'review',
                  label: i18n.get('models.local.reviewAction'),
                  run: review,
                },
              ],
              onClose,
              state.focus,
            )}
          </>
        )}
        {state.page === 'form' && (
          <Text color={theme.text.secondary}>
            {i18n.get('models.local.requiredHint')}
          </Text>
        )}
        {state.page === 'input' && (
          <>
            <Text>{labels[state.field]}</Text>
            {state.field === 'displayName' && (
              <Text color={theme.text.secondary}>
                {i18n.get('models.local.nameHint')}
              </Text>
            )}
            {state.field === 'maxOutputTokens' && (
              <Text color={theme.text.secondary}>
                {i18n.get('models.local.outputHelp')}
              </Text>
            )}
            {state.field === 'apiKey' && (
              <Text color={theme.text.secondary}>
                {i18n.get(
                  edit ? 'models.local.keepKey' : 'models.local.keyHint',
                )}
              </Text>
            )}
            {state.field === 'contextWindow' && (
              <Text color={theme.text.secondary}>
                {i18n.get('models.local.contextHelp')}
              </Text>
            )}
            <LocalTextInput
              key={state.field}
              value={
                state.field === 'baseUrl'
                  ? state.baseUrl
                  : state.field === 'apiKey'
                    ? state.apiKey
                    : String(state.model[state.field] ?? '')
              }
              onCancel={() =>
                go(
                  state.field === 'contextWindow' ||
                    state.field === 'maxOutputTokens'
                    ? 'capabilities'
                    : 'form',
                )
              }
              onSubmit={(value) => {
                if (
                  state.field === 'contextWindow' ||
                  state.field === 'maxOutputTokens'
                ) {
                  const parsed = value.trim() ? Number(value) : undefined;
                  if (
                    (parsed !== undefined &&
                      (!/^\d+$/.test(value.trim()) ||
                        !Number.isSafeInteger(parsed) ||
                        parsed <= 0)) ||
                    (state.field === 'maxOutputTokens' && parsed === undefined)
                  ) {
                    patch({ error: i18n.get('models.local.positiveTokens') });
                    return;
                  }
                  modelPatch({ [state.field]: parsed });
                  go('capabilities');
                } else {
                  if (state.field === 'baseUrl' || state.field === 'apiKey')
                    patch({
                      [state.field]:
                        state.field === 'apiKey' ? value : value.trim(),
                    });
                  else modelPatch({ [state.field]: value.trim() });
                  dispatch({
                    type: 'remember',
                    page: 'form',
                    key:
                      state.field === 'baseUrl'
                        ? edit
                          ? 'displayName'
                          : 'model'
                        : state.field === 'model'
                          ? 'displayName'
                          : state.field === 'displayName'
                            ? 'apiKey'
                            : 'capabilities',
                  });
                  patch({
                    page: 'form',
                    focus: state.focus + 1,
                    error: undefined,
                  });
                }
              }}
            />
          </>
        )}
        {state.page === 'capabilities' && (
          <>
            {menu(
              [
                fieldRow(
                  'contextWindow',
                  state.model.contextWindow
                    ? state.model.contextWindow.toLocaleString('en-US')
                    : '',
                  0,
                ),
                fieldRow(
                  'maxOutputTokens',
                  (
                    state.model.maxOutputTokens ??
                    DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS
                  ).toLocaleString('en-US'),
                  1,
                ),
                {
                  key: 'vision',
                  label: 'Vision',
                  valueText: state.model.capabilities?.vision ? 'On' : 'Off',
                  run: () =>
                    modelPatch({
                      capabilities: {
                        ...state.model.capabilities,
                        vision: !state.model.capabilities?.vision,
                      },
                    }),
                },
                {
                  key: 'thinking',
                  label: i18n.get('models.local.thinkingControls'),
                  valueText: thinkingLabel,
                  run: () => go('thinking'),
                },
                {
                  key: 'done',
                  label: i18n.get('models.local.done'),
                  run: () => go('form'),
                },
              ],
              () => go('form'),
            )}
          </>
        )}
        {state.page === 'capabilities' && (
          <Text color={theme.text.secondary}>
            {i18n.get(
              state.selections[state.page] === 'vision'
                ? 'models.local.visionHelp'
                : state.selections[state.page] === 'thinking'
                  ? 'models.local.controlsHelp'
                  : state.selections[state.page] === 'maxOutputTokens'
                    ? 'models.local.outputHelp'
                    : 'models.local.contextHelp',
            )}
          </Text>
        )}
        {state.page === 'thinking' &&
          menu(
            [
              ...(protocol === 'anthropic'
                ? [
                    {
                      key: 'modes',
                      label: i18n.get('models.local.supportedModes'),
                      valueText: thinking?.modes.join(' / ') || '—',
                      run: () => go('modes'),
                    },
                  ]
                : []),
              {
                key: 'levels',
                label: i18n.get('models.local.effortLevels'),
                valueText: thinking?.supportedEffortLevels?.join(' / ') || '—',
                run: () => go('levels'),
              },
              {
                key: 'done',
                label: i18n.get('models.local.done'),
                run: () => go('capabilities'),
              },
            ],
            () => go('capabilities'),
          )}
        {state.page === 'modes' && (
          <>
            <Text color={theme.text.secondary}>
              {i18n.get('models.local.modesHelp')}
            </Text>
            {menu(
              [
                ...(['adaptive', 'enabled'] as const).map((mode) => ({
                  key: mode,
                  label: `${thinking?.modes.includes(mode) ? '[x]' : '[ ]'} ${mode}`,
                  run: () => {
                    const modes = thinking?.modes.includes(mode)
                      ? thinking.modes.filter((v) => v !== mode)
                      : [...(thinking?.modes ?? []), mode];
                    setThinking({
                      ...thinking,
                      modes,
                      requiresBudgetForEnabled: modes.includes('enabled')
                        ? thinking?.requiresBudgetForEnabled
                        : undefined,
                      preferredMode:
                        thinking?.preferredMode &&
                        modes.includes(thinking.preferredMode)
                          ? thinking?.preferredMode
                          : undefined,
                    });
                  },
                })),
                ...(thinking?.modes.includes('enabled')
                  ? [
                      {
                        key: 'budgetRequired',
                        label: i18n.get('models.local.budgetRequired'),
                        valueText:
                          thinking.requiresBudgetForEnabled === false
                            ? 'No'
                            : 'Yes',
                        run: () =>
                          setThinking({
                            ...thinking,
                            requiresBudgetForEnabled:
                              thinking.requiresBudgetForEnabled === false,
                          }),
                      },
                    ]
                  : []),
                ...(thinking?.modes.length === 2
                  ? [
                      {
                        key: 'preferred',
                        label: i18n.get('models.local.preferredMode'),
                        valueText: thinking.preferredMode ?? '—',
                        run: () =>
                          setThinking({
                            ...thinking,
                            preferredMode:
                              thinking.preferredMode === undefined
                                ? 'adaptive'
                                : thinking.preferredMode === 'adaptive'
                                  ? 'enabled'
                                  : undefined,
                          }),
                      },
                    ]
                  : []),
                {
                  key: 'done',
                  label: i18n.get('models.local.done'),
                  run: () => go('thinking'),
                },
              ],
              () => go('thinking'),
            )}
          </>
        )}
        {state.page === 'levels' && (
          <>
            <Text color={theme.text.secondary}>
              {i18n.get('models.local.levelsHelp')}
            </Text>
            {menu(
              [
                ...levels.map((level) => ({
                  key: level,
                  label: `${thinking?.supportedEffortLevels?.includes(level) ? '[x]' : '[ ]'} ${level}`,
                  run: () => {
                    const selected = thinking?.supportedEffortLevels ?? [];
                    setThinking({
                      ...thinking,
                      modes: thinking?.modes.length
                        ? thinking.modes
                        : protocol === 'anthropic'
                          ? []
                          : ['enabled'],
                      requiresBudgetForEnabled: (
                        thinking?.modes.length
                          ? thinking.modes.includes('enabled')
                          : protocol !== 'anthropic'
                      )
                        ? (thinking?.requiresBudgetForEnabled ?? false)
                        : undefined,
                      supportsEffort: !(
                        selected.includes(level) && selected.length === 1
                      ),
                      supportedEffortLevels: selected.includes(level)
                        ? selected.filter((value) => value !== level)
                        : levels.filter(
                            (value) =>
                              value === level || selected.includes(value),
                          ),
                    });
                  },
                })),
                {
                  key: 'done',
                  label: i18n.get('models.local.done'),
                  run: () => go('thinking'),
                },
              ],
              () => go('thinking'),
            )}
          </>
        )}
        {(state.page === 'review' || state.page === 'budget') && (
          <>
            <Box flexDirection="column" marginLeft={2} marginY={1}>
              {state.model.displayName && (
                <Summary
                  label={i18n.get('models.local.reviewName')}
                  value={state.model.displayName}
                />
              )}
              <Summary label="Model ID" value={state.model.model} />
              <Summary label="API" value={api} />
              <Summary label="Base URL" value={state.baseUrl} />
              <Summary
                label={i18n.get('models.options.context')}
                value={context}
              />
              <Summary
                label={i18n.get('models.local.maxOutput')}
                value={String(
                  state.model.maxOutputTokens ??
                    DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS,
                )}
              />
              <Summary
                label={i18n.get('models.local.thinkingControls')}
                value={thinkingLabel}
              />
              {protocol === 'anthropic' && (
                <>
                  <Summary
                    label={i18n.get('models.local.supportedModes')}
                    value={thinking?.modes.join(' / ') || '—'}
                  />
                  {thinking?.modes.includes('enabled') && (
                    <Summary
                      label={i18n.get('models.local.budgetRequired')}
                      value={
                        thinking.requiresBudgetForEnabled === false
                          ? 'No'
                          : 'Yes'
                      }
                    />
                  )}
                </>
              )}
              <Summary
                label={i18n.get('models.local.vision')}
                value={i18n.get(
                  state.model.capabilities?.vision
                    ? 'models.local.yes'
                    : 'models.local.no',
                )}
              />
            </Box>
            <Text color={theme.text.secondary}>
              {i18n.get('models.local.saveHint')}
            </Text>
            {state.page === 'budget' && (
              <Text color={theme.status.warning}>
                {i18n.get('models.local.budgetHelp')}
              </Text>
            )}
            {menu(
              [
                {
                  key: 'save',
                  label: state.checking
                    ? i18n.get('models.local.checking')
                    : state.saving
                      ? i18n.get('models.local.saving')
                      : i18n.get(
                          state.page === 'budget'
                            ? 'models.local.confirmBudget'
                            : 'models.local.save',
                        ),
                  run: () =>
                    state.model.contextWindow || state.page === 'budget'
                      ? void save()
                      : go('budget'),
                },
              ],
              () => go('form'),
            )}
          </>
        )}
      </Box>
    </Box>
  );
}
// 【補足】input ページで使う 1 項目分のテキスト入力。初期値 value からバッファを作る。
// 呼び出し側で key={state.field} を指定しているため、編集項目が変わるとバッファごと作り直される。
// mask は伏せ字表示用のオプションだが、現状このファイル内の呼び出しでは指定されていない（API キー入力中も伏せ字にならない）。
function LocalTextInput({
  value,
  mask,
  onSubmit,
  onCancel,
}: {
  value: string;
  mask?: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const buffer = useSearchBuffer({ initialText: value, onChange: () => {} });
  return (
    <InputField
      buffer={buffer}
      mask={mask ? '*' : undefined}
      onSubmit={onSubmit}
      onCancel={onCancel}
    />
  );
}
// 【補足】review 画面の「ラベル: 値」1 行。ラベルは 18 桁幅で揃え、長い値は折り返す。
function Summary({ label, value }: { label: string; value: string }) {
  return (
    <Box>
      <Box width={18} flexShrink={0}>
        <Text color={theme.text.secondary}>{label}</Text>
      </Box>
      <Box flexShrink={1}>
        <Text>{value}</Text>
      </Box>
    </Box>
  );
}

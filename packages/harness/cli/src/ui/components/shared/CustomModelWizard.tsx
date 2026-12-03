/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useReducer } from 'react';
import { Box, Text } from 'ink';
import type { Config, CustomModelProviderProtocol } from '@qwen-code/core';
import { LocalCustomModelForm } from './LocalCustomModelForm.js';
import { useI18nService } from '../../i18n/index.js';
import { useRegisterHints } from '../../contexts/HintRegistryContext.js';
import { ProviderSelectionList } from './ProviderSelectionList.js';
import { useRegisterFallbackHandler } from '../../contexts/ActionHandlerRegistry.js';
import { useKeyMatchers } from '../../hooks/useKeyMatchers.js';
import { Command } from '../../key/keyBindings.js';
import { RadioButtonSelect } from './RadioButtonSelect.js';

// 【補足】このファイルの役割: カスタムモデル（ユーザーが自分で API エンドポイントを登録する LLM）を
// 追加するウィザード。../ModelSelector.tsx（/model 画面）から使われる。画面（page）は 3 つ:
// 1. 'provider': OpenAI 互換 / Anthropic 互換 / Gemini 互換のどれを登録するか選ぶ
// 2. 'protocol': OpenAI 互換のみ、Chat Completions API か Responses API かを選ぶ
// 3. 'local': ./LocalCustomModelForm.tsx の入力フォーム（Base URL・API キー・モデル名など）
// 戻る操作は local → protocol（OpenAI のみ）→ provider → ウィザード終了 の順。

// 【補足】ウィザードを途中のページから開始したいときの入口。ユニオン型（文字列リテラルの列挙）で、
// Java の enum に近いが実体はただの文字列。
export type CustomModelWizardEntry = 'openai' | 'anthropic' | 'gemini';

interface Props {
  config?: Config;
  /**
   * Skips the provider page and opens the given protocol directly. Backing out
   * of that protocol closes the wizard, so a host with its own provider page
   * can embed this one for the Custom Provider branch.
   */
  // プロバイダーのページを飛ばし、指定したプロトコルを直接開く。
  // そのページから戻ればウィザードが閉じるため、独自のプロバイダー選択画面を持つホストでも、カスタムプロバイダーの分岐にこれを組み込める。
  entry?: CustomModelWizardEntry;
  onSaved: (modelKey?: string, applied?: boolean) => void;
  onClose: () => void;
  providerIdPrefix?: string;
}
// 【補足】ウィザードの状態は useReducer で管理する（Redux 風: dispatch(action) → reducer が新しい state を返す）。
// アクションは 'patch' の 1 種類だけで、渡された一部のフィールド（Partial<State>）を既存 state に上書きマージする。
// focusKey は provider 画面でハイライト中の項目キーで、ページを戻ったときにカーソル位置を復元するために保持する。
type State = {
  page: 'provider' | 'protocol' | 'local';
  protocol: CustomModelProviderProtocol;
  focusKey?: string;
};
type Action = { type: 'patch'; patch: Partial<State> };
function reducer(state: State, action: Action): State {
  return { ...state, ...action.patch };
}

export function CustomModelWizard(props: Props) {
  const i18n = useI18nService();
  const [state, dispatch] = useReducer(reducer, {
    page: props.entry
      ? props.entry === 'openai'
        ? 'protocol'
        : 'local'
      : 'provider',
    protocol: props.entry ?? 'openai',
  });
  // Account gating is the caller's job; this only checks that providers are
  // stored locally rather than managed by the server.
  // アカウント利用条件の判定は呼び出し側が担当する。
  // ここではサーバー管理ではなくローカル保存のプロバイダーかだけを確認する。
  const customAvailable =
    props.config?.getCustomProviderAccessMode() === 'local';
  const backToProvider = () =>
    props.entry
      ? props.onClose()
      : dispatch({ type: 'patch', patch: { page: 'provider' } });
  // 【補足】provider 画面のときだけ有効なフォールバックキー処理。PROVIDER_CUSTOM に割り当てられたキーが
  // 押されたら「カスタムプロバイダー」セクションの先頭へフォーカスをジャンプさせる。
  // true を返すとキーを消費、false なら他のハンドラーに回す。第 3 引数が有効/無効の切り替え。
  const keyMatchers = useKeyMatchers();
  useRegisterFallbackHandler(
    'Select',
    (key) => {
      if (!customAvailable || !keyMatchers[Command.PROVIDER_CUSTOM](key))
        return false;
      dispatch({
        type: 'patch',
        patch: { focusKey: state.focusKey ?? '__local_openai__' },
      });
      return true;
    },
    state.page === 'provider',
  );
  // 【補足】画面下部のキー操作ヒントを登録する。local ページではフォーム側が独自のヒントを出すので空にする。
  // `.filter(Boolean)` で空文字（カスタム不可時のジャンプ案内）を除いてから「 · 」で連結している。
  useRegisterHints(
    'CustomModelWizard',
    state.page === 'local'
      ? []
      : [
          {
            label:
              state.page === 'provider'
                ? [
                    i18n.get('models.local.providerNavigate'),
                    customAvailable ? i18n.get('models.local.jumpCustom') : '',
                    i18n.get('models.local.wizardKeys'),
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : i18n.get('models.local.wizardKeys'),
            order: 20,
          },
        ],
  );

  // 【補足】ここから下は page に応じた描画の切り替え（早期 return で分岐）。
  // local ページはフォームを描画。config が無い場合は保存先が無いので最後の protocol 画面に落ちる。
  if (state.page === 'local' && props.config)
    return (
      <LocalCustomModelForm
        config={props.config}
        protocol={state.protocol}
        onClose={() =>
          state.protocol === 'openai'
            ? dispatch({ type: 'patch', patch: { page: 'protocol' } })
            : backToProvider()
        }
        onSaved={props.onSaved}
        providerIdPrefix={props.providerIdPrefix}
      />
    );
  // 【補足】provider ページ: ローカル保存が使える場合のみ 3 種類の互換プロバイダーを並べる。
  // 選択値 '__local_xxx__' から次のページと protocol を決める（OpenAI だけ protocol 選択画面を挟む）。
  if (state.page === 'provider') {
    const items = customAvailable
      ? [
          {
            key: '__local_openai__',
            label: 'OpenAI-compatible...',
            value: '__local_openai__',
            sublabel: i18n.get('models.local.openai'),
          },
          {
            key: '__local_anthropic__',
            label: 'Anthropic-compatible...',
            value: '__local_anthropic__',
            sublabel: i18n.get('models.local.anthropic'),
          },
          {
            key: '__local_gemini__',
            label: 'Gemini-compatible...',
            value: '__local_gemini__',
            sublabel: i18n.get('models.local.gemini'),
          },
        ]
      : [];
    return (
      <Box flexDirection="column">
        <ProviderSelectionList
          items={items}
          customCount={items.length}
          customTitle={i18n.get('models.local.customProviders')}
          presetTitle={i18n.get('models.local.presets')}
          focusKey={state.focusKey}
          customFocus={state.focusKey}
          onHighlight={(focusKey) =>
            dispatch({ type: 'patch', patch: { focusKey } })
          }
          onCancel={props.onClose}
          onSelect={(value) =>
            dispatch({
              type: 'patch',
              patch: {
                focusKey: value,
                page: value === '__local_openai__' ? 'protocol' : 'local',
                protocol:
                  value === '__local_openai__'
                    ? 'openai'
                    : value === '__local_anthropic__'
                      ? 'anthropic'
                      : 'gemini',
              },
            })
          }
        />
      </Box>
    );
  }
  // 【補足】protocol ページ: OpenAI 互換の API 形式を選ぶ。'openai' は Chat Completions、
  // 'openai-responses' は新しい Responses API。`as const` で値をリテラル型に固定し、
  // onSelect の引数が CustomModelProviderProtocol 型として受け取れるようにしている。
  return (
    <Box flexDirection="column">
      <Text bold>OpenAI-compatible</Text>
      <RadioButtonSelect
        items={[
          { key: 'chat', label: 'Chat Completions', value: 'openai' as const },
          {
            key: 'responses',
            label: 'Responses',
            value: 'openai-responses' as const,
          },
        ]}
        initialIndex={state.protocol === 'openai-responses' ? 1 : 0}
        onCancel={backToProvider}
        onSelect={(protocol) =>
          dispatch({ type: 'patch', patch: { protocol, page: 'local' } })
        }
      />
    </Box>
  );
}

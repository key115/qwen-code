/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useRef } from 'react';
import { Box, Text } from 'ink';
import type { Config } from '@qwen-code/core';
import {
  deleteLocalProviderFromTui,
  getLocalProviderDeletionBlock,
} from '../../utils/localCustomModels.js';
import { useI18nService } from '../../i18n/index.js';
import { theme } from '../../semantic-colors.js';
import { RadioButtonSelect } from './RadioButtonSelect.js';

// 【補足】このファイルの役割: /model のモデル選択画面（../ModelSelector.tsx）から開かれる、
// ユーザー定義のカスタムモデルを削除する確認ダイアログ。
// - ローカル保存のプロバイダー（isLocalProvider）は deleteLocalProviderFromTui() で
//   ユーザー設定ファイルから削除する。それ以外（旧形式）は呼び出し元の onDeleteLegacy() に任せる。
// - 「現在使用中のモデル」や「削除できない事情（deletionBlock）」がある場合は警告を出し、
//   選択肢を「キャンセル」だけにして削除できないようにする。
// Props の型を別 interface にせず引数の分割代入に直接書いている（TypeScript のインライン型注釈）。
export function CustomModelDeleteDialog({
  config,
  modelKey,
  isLocalProvider,
  name,
  currentModel,
  onDeleteLegacy,
  onDeleted,
  onClose,
}: {
  config?: Config;
  modelKey: string;
  isLocalProvider: boolean;
  name: string;
  currentModel?: string;
  onDeleteLegacy: () => void;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const i18n = useI18nService();
  const [status, setStatus] = useState<'idle' | 'saving' | 'error'>('idle');
  // 【補足】busy は二重実行防止フラグ。useState と違い useRef の値は変更しても再描画を起こさず、
  // 同じ描画サイクル内で連打されても即座に true が見えるため、非同期削除の多重起動を確実に防げる。
  const busy = useRef(false);
  // 【補足】削除対象モデルを含むプロバイダーを探す。`?.` はオプショナルチェーンで、
  // config が undefined なら以降を評価せず undefined を返す（Java の null チェックを省略した書き方）。
  const provider = config
    ?.getCustomProviderRegistry()
    .getPublicProviders()
    .find((entry) => entry.models.some((model) => model.key === modelKey));
  // 【補足】ローカルプロバイダーを削除できない理由（../../utils/localCustomModels.ts で判定）:
  // - 'source': 定義がユーザー設定以外（プロジェクト設定やフラグ）にある、または設定が読み取り専用など
  // - 'shared': 同じプロバイダーに複数モデルがあり、プロバイダーごと消すと他モデルも消える
  // - 'unavailable': ローカルモードでない・config が無いなど判定不能
  // undefined なら削除可能。
  const deletionBlock = isLocalProvider
    ? config
      ? getLocalProviderDeletionBlock(config, modelKey)
      : 'unavailable'
    : undefined;
  const current =
    modelKey === currentModel ||
    provider?.models.some(
      (model) =>
        model.key === currentModel || model.displayName === currentModel,
    );
  // 【補足】使用中モデルを消すと次の LLM 呼び出しが失敗するため、current の場合は削除させない
  // （画面上で「先に別モデルへ切り替えて」と案内する）。
  // 失敗時は status を 'error' にして画面に保存失敗メッセージを出し、ダイアログは開いたままにする。
  const remove = async () => {
    if (busy.current || current || deletionBlock) return;
    busy.current = true;
    setStatus('saving');
    try {
      if (isLocalProvider && config)
        await deleteLocalProviderFromTui(config, modelKey);
      else onDeleteLegacy();
      onDeleted();
    } catch {
      setStatus('error');
    } finally {
      busy.current = false;
    }
  };
  // 【補足】選択肢は常に「キャンセル」(value: false)。削除可能なときだけ「削除」(value: true) を
  // スプレッド構文 `...(条件 ? [項目] : [])` で追加する。保存中は isFocused を false にして入力を受け付けない。
  // `void remove()` は Promise を待たずに捨てることを明示する書き方（lint の floating promise 対策）。
  return (
    <Box flexDirection="column">
      <Text bold>{i18n.get('models.customProvider.deleteTitle')}</Text>
      <Text>{name}</Text>
      {deletionBlock && (
        <Text color={theme.status.warning}>
          {i18n.get(
            deletionBlock === 'shared'
              ? 'models.local.deleteShared'
              : 'models.local.deleteSource',
          )}
        </Text>
      )}
      {current && (
        <Text color={theme.status.warning}>
          {i18n.get('models.local.switchBeforeDelete')}
        </Text>
      )}
      {status === 'error' && (
        <Text color={theme.status.error}>
          {i18n.get('models.local.saveFailed')}
        </Text>
      )}
      <RadioButtonSelect
        isFocused={status !== 'saving'}
        items={[
          {
            key: 'cancel',
            value: false,
            label: i18n.get('models.local.cancel'),
          },
          ...(!current && !deletionBlock
            ? [
                {
                  key: 'delete',
                  value: true,
                  label: i18n.get('models.local.delete'),
                },
              ]
            : []),
        ]}
        onCancel={onClose}
        onSelect={(confirmed) => (confirmed ? void remove() : onClose())}
      />
    </Box>
  );
}

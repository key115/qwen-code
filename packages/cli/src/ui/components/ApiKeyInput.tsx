/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useState } from 'react';
import { Box, Text } from 'ink';
import { TextInput } from './shared/TextInput.js';
import { theme } from '../semantic-colors.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';
import Link from 'ink-link';

// 【補足】このファイルの役割: 認証設定で API キーを 1 行入力させる小さなフォーム。
// Enter で送信（空・検証エラーなら赤字でエラー表示して送信しない）、Esc でキャンセル（前の画面に戻る）。
// プラン（Coding Plan / Token Plan など）ごとに、キー取得先 URL・説明文・プレースホルダー・検証関数を
// ApiKeyInputPlan として外から差し込む。
// 【推測】現時点の本番コードでは import 元が見当たらず（Grep では shared/TextInput.tsx のコメントと
// auth/AuthDialog.test.tsx の関数名に名前が出るのみ）、認証 UI の再構成で使われなくなった可能性がある。

// 【補足】validate は任意。エラーメッセージ文字列を返すと送信を止め、null なら有効とみなす。
export interface ApiKeyInputPlan {
  apiKeyUrl: string;
  helpText: string;
  placeholder: string;
  validate?: (apiKey: string) => string | null;
}

interface ApiKeyInputProps {
  onSubmit: (apiKey: string) => void;
  onCancel: () => void;
  plan: ApiKeyInputPlan;
}

// 【補足】各プランの API キー発行ページ（Alibaba Cloud Bailian / Model Studio のコンソール）。
// CODING_PLAN_* は中国版と国際版（INTL）、TOKEN_PLAN_* は Token Plan のドキュメントページ。
export const CODING_PLAN_API_KEY_URL =
  'https://bailian.console.aliyun.com/?tab=model#/efm/coding_plan';

export const CODING_PLAN_INTL_API_KEY_URL =
  'https://modelstudio.console.alibabacloud.com/?tab=dashboard#/efm/coding_plan';

export const TOKEN_PLAN_API_KEY_URL =
  'https://bailian.console.aliyun.com/cn-beijing?tab=doc#/doc/?type=model&url=3028856';

export function ApiKeyInput({
  onSubmit,
  onCancel,
  plan,
}: ApiKeyInputProps): React.JSX.Element {
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState<string | null>(null);

  // 【補足】useKeypress は端末のキー入力を購読するフック（../hooks/useKeypress.ts）。
  // 文字入力そのものは TextInput が処理し、ここでは Enter/Esc だけを拾う。
  // `plan.validate?.(x)` はオプショナルチェーン呼び出しで、validate が未定義なら呼ばずに undefined になる。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onCancel();
      } else if (key.name === 'return') {
        const trimmedKey = apiKey.trim();
        if (!trimmedKey) {
          setError(t('API key cannot be empty.'));
          return;
        }
        const validationError = plan.validate?.(trimmedKey);
        if (validationError) {
          setError(validationError);
          return;
        }
        onSubmit(trimmedKey);
      }
    },
    { isActive: true },
  );

  // 【補足】ink-link の Link は対応端末で URL をクリック可能なハイパーリンク（OSC 8）として出力する。
  // fallback={false} は非対応端末で「テキスト (URL)」の形に URL を重複表示しない指定。
  return (
    <Box flexDirection="column">
      <TextInput
        value={apiKey}
        onChange={setApiKey}
        placeholder={plan.placeholder}
        ellipsizeOverflow
      />
      {error && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{error}</Text>
        </Box>
      )}
      <Box marginTop={1}>
        <Text>{plan.helpText}</Text>
      </Box>
      <Box marginTop={0}>
        <Link url={plan.apiKeyUrl} fallback={false}>
          <Text color={theme.text.link} underline>
            {plan.apiKeyUrl}
          </Text>
        </Link>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('Enter to submit, Esc to go back')}
        </Text>
      </Box>
    </Box>
  );
}

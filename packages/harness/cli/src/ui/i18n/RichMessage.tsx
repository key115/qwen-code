/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { tokenizeMessage } from '@qwen-code/core';
import type { MessageParams, UiMessageKey } from './types.js';
import { useI18nService } from './I18nServiceContext.js';

// 【補足】このファイルの役割: 翻訳文の中に React 要素（色付きテキストやリンクなど）を埋め込める
// コンポーネント <T> を提供する。文字列だけでよい場合は i18n.get(key, params) を使えばよいが、
// 「{command} を実行してください」の {command} 部分だけ太字にしたい、のように一部を JSX で
// 差し込みたい場合にこれを使う。index.ts から T として再エクスポートされる。
//
// 使用例: <T id="some.key" values={{ count: 3 }} slots={{ command: <Text bold>/help</Text> }} />
// 処理手順:
//   1. 現在のロケールのテンプレート文字列（例: "Run {command} to see {count} items"）を取得
//   2. tokenizeMessage で「テキスト」と「プレースホルダー {name}」のトークン列に分解
//   3. 各プレースホルダーは slots（React 要素）を優先し、無ければ values（文字列/数値）で置換
//   4. どちらにも無ければ "{name}" をそのまま表示（翻訳漏れ・引数漏れに気づけるようにするため）
// 戻り値は配列（React は配列の ReactNode をそのまま描画できる）。slot 要素には key を付けて
// React の「リストの要素には key が必要」という警告を避けている。
export function T({
  id,
  values = {},
  slots = {},
}: {
  id: UiMessageKey;
  values?: MessageParams;
  slots?: Readonly<Record<string, React.ReactNode>>;
}): React.ReactNode {
  const i18n = useI18nService();
  const template = i18n.getTemplate(id);

  // 【補足】getTemplate はプレースホルダーを置換していない生のテンプレートを返す（置換はこの下で行う）。
  // 同じ名前が slots と values の両方にあれば slots（React 要素）が優先される。

  return tokenizeMessage(template).map((token, index) => {
    if (token.kind === 'text') return token.value;
    const slot = slots[token.name];
    if (slot !== undefined) {
      return (
        <React.Fragment key={`${token.name}-${index}`}>{slot}</React.Fragment>
      );
    }
    const value = values[token.name];
    return value === undefined ? `{${token.name}}` : String(value);
  });
}

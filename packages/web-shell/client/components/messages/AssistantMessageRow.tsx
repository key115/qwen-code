/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アシスタント（AI）の返信 1 行分を描画するラッパーコンポーネント。
// - 通常は AssistantMessage（./AssistantMessage.tsx）をそのまま描画する。
// - ただし AssistantMessageComponentContext に別のコンポーネントが供給されていれば、そちらで描画する。
//   ModAssistantMessage.tsx の ModRowsProvider が、Mod（ユーザー拡張）による返信の書き換え表示用に
//   ModAssistantMessage を供給する。
// - 呼び出し元: packages/web-shell/client/components/MessageItem.tsx。
// - トランスクリプト用ビルドでは AssistantMessageRow.transcript-stub.tsx に差し替えられる。
import { createContext, useContext, type ComponentType } from 'react';
import {
  AssistantMessage,
  type AssistantMessageProps,
} from './AssistantMessage';

// 【補足】AssistantMessage の props に messageId を足した交差型（&）。Java の継承ではなく、型の合成で表現している。
type AssistantMessageRowProps = AssistantMessageProps & { messageId: string };

// 【補足】描画に使うコンポーネント自体を値として流す React Context。
// 既定値は undefined（＝差し替え無し）。Provider で値が与えられたサブツリーだけ差し替えが効く。
// 依存性注入（DI）の簡易版と考えるとわかりやすい。
export const AssistantMessageComponentContext = createContext<
  ComponentType<AssistantMessageRowProps> | undefined
>(undefined);

export function AssistantMessageRow(props: AssistantMessageRowProps) {
  // 【補足】Context に値が無ければ（??: null/undefined のときだけ右辺を使う）標準の AssistantMessage を使う。
  const Component =
    useContext(AssistantMessageComponentContext) ?? AssistantMessage;
  return <Component {...props} />;
}

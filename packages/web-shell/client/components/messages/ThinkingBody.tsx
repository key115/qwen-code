/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ComponentType,
} from 'react';
import { Markdown } from './Markdown';

// 【補足】このファイルの役割: 展開された「思考（thinking / reasoning）」ブロックの本文を描画する。
// - 既定では Markdown（source="thinking"）として表示する。
// - ThinkingBodyComponentContext に別コンポーネントが与えられていれば、そちらで描画を差し替える
//   （ModAssistantMessage.tsx が mod 用の ModThinkingBody を Provider で注入する）。
// - useThinkingBodyRewrite() は「表示中の本文が書き換え版かどうか」を呼び出し側に返すフック。
//   AssistantMessage.tsx の ThinkingMessage と ToolGroup.tsx から呼ばれ、書き換え時は
//   翻訳ボタンを隠す（hideTranslateWhenClosed）判定に使われる。
// - トランスクリプト用ビルドでは ThinkingBody.transcript-stub.tsx に差し替えられる（vite.lib.config.ts）。

// 【補足】ThinkingBody と差し替え用コンポーネントが共通で受け取る props。
export interface ThinkingBodyProps {
  content: string;
  isStreaming?: boolean;
  /** A subagent's thought, drawn outside its tool card. （サブエージェントの思考で、そのツールカードの外側に描画されるもの。） */
  fromSubagent?: boolean;
  /** Reports the source text of the displayed rewrite, if any. （書き換え版を表示している場合、その元になった本文を通知する。書き換えが無ければ undefined。） */
  onRewrittenChange?: (source: string | undefined) => void;
}

// 【補足】思考本文の描画コンポーネントを差し替えるための React Context。
// 値が undefined（Provider 無し）なら既定の Markdown 描画が使われる。
// `ComponentType<P>` は「props P を受け取る関数/クラスコンポーネント」の型。
export const ThinkingBodyComponentContext = createContext<
  { Body: ComponentType<ThinkingBodyProps> } | undefined
>(undefined);

// 【補足】表示中の思考本文が差し替えコンポーネントによって書き換えられているかを判定するフック。
// 戻り値は `[rewritten, onRewrittenChange]` のタプル:
// - onRewrittenChange を ThinkingBody の props に渡すと、差し替えコンポーネントが
//   書き換えの元テキスト（または undefined）を通知してくる。
// - rewritten は「通知時の renderer が現在の renderer と同じ」かつ「通知された元テキストが
//   現在の content と一致する」場合だけ true。ストリーミングで content が伸びたり、
//   Context の renderer が変わったりした後に古い通知で誤って true にならないようにするため。
export function useThinkingBodyRewrite(content: string) {
  const renderer = useContext(ThinkingBodyComponentContext);
  const [rewrite, setRewrite] = useState<{
    renderer: NonNullable<typeof renderer>;
    source: string;
  }>();
  const onRewrittenChange = useCallback(
    (source: string | undefined) => {
      setRewrite(
        renderer && source !== undefined ? { renderer, source } : undefined,
      );
    },
    [renderer],
  );
  const rewritten =
    rewrite?.renderer === renderer && rewrite?.source === content;
  return [rewritten, onRewrittenChange] as const;
}

/** The body an expanded thought shows. （展開された思考が表示する本文。） */
// 【補足】Context に差し替えコンポーネントがあればそれに props をそのまま渡し、無ければ Markdown で描画する。
export function ThinkingBody(props: ThinkingBodyProps) {
  const renderer = useContext(ThinkingBodyComponentContext);
  if (renderer) return <renderer.Body {...props} />;
  return (
    <Markdown
      content={props.content}
      source="thinking"
      isStreaming={props.isStreaming}
    />
  );
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mod（ユーザーが追加するセッション拡張。フックで UI の行を書き換えられる）
// による「アシスタント返信」と「思考（thinking）本文」の書き換え表示を担う。
// - ModRowsProvider: トランスクリプト全体を包み、Mod 用の描画コンポーネントを Context で差し込む。
//   呼び出し元は components/TranscriptViewport.tsx と components/DaemonTranscriptViewport.tsx。
// - ModAssistantMessage: AssistantMessageRow.tsx の AssistantMessageComponentContext 経由で
//   標準の AssistantMessage の代わりに使われる。
// - ModThinkingBody: ThinkingBody.tsx の ThinkingBodyComponentContext 経由で思考本文の代わりに使われる。
// 実際の「Mod への問い合わせ」とキャッシュは ./mod-rows.ts の ModRowAsker / useModRow が行う。

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import type { ReactNode } from 'react';
import type { Message } from '../../adapters/types';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import {
  AssistantMessage,
  type AssistantMessageProps,
} from './AssistantMessage';
import { AssistantMessageComponentContext } from './AssistantMessageRow';
import { Markdown } from './Markdown';
import {
  modReplyRows,
  ModRowAskerContext,
  useModRow,
  useOnScreen,
} from './mod-rows';
import {
  ThinkingBodyComponentContext,
  type ThinkingBodyProps,
} from './ThinkingBody';

// 【補足】メッセージ ID → 「その返信ブロックが一連の返信の先頭か」のマップを配る Context。
// mod-rows.ts の modReplyRows() が作る。マップに無い（undefined）メッセージは Mod の書き換え対象外
// （ツール呼び出し配下・サブエージェント・ローカルコマンド出力など）を意味する。
const FirstOfReplyContext = createContext<
  ReadonlyMap<string, boolean> | undefined
>(undefined);

// 【補足】ModRowAskerContext に asker（Mod への問い合わせ役）が無い場合、つまり Mod が有効でない
// セッションでは各 Context に undefined を流し、標準の描画（AssistantMessage / ThinkingBody）に任せる。
/** Draws the Mods' rewrites of this transcript's reply and thinking rows. （このトランスクリプトの返信行・思考行について、Mod による書き換えを描画する） */
export function ModRowsProvider({
  messages,
  children,
}: {
  messages: readonly Message[];
  children: ReactNode;
}) {
  const asker = useContext(ModRowAskerContext);
  const rows = useMemo(
    () => (asker ? modReplyRows(messages) : undefined),
    [asker, messages],
  );
  // The renderer identity scopes remembered rewrites to this connection.
  // レンダラーのオブジェクト同一性によって、記憶した書き換えをこの接続の範囲に限定する。
  // 【補足】ThinkingBody.tsx の useThinkingBodyRewrite() は「書き換え時の renderer と現在の renderer が
  // 同一オブジェクトか」を比べる。useMemo で asker ごとに新しいオブジェクトを作るので、接続（asker）が
  // 変わると古い書き換え状態が無効になる。
  const thinkingRenderer = useMemo(
    () => (asker ? { Body: ModThinkingBody } : undefined),
    [asker],
  );
  return (
    <FirstOfReplyContext.Provider value={rows}>
      <AssistantMessageComponentContext.Provider
        value={asker ? ModAssistantMessage : undefined}
      >
        <ThinkingBodyComponentContext.Provider value={thinkingRenderer}>
          {children}
        </ThinkingBodyComponentContext.Provider>
      </AssistantMessageComponentContext.Provider>
    </FirstOfReplyContext.Provider>
  );
}

/**
 * An expanded thought's body: once complete and on screen, a thought of the
 * session's own model is asked for, and drawn with the text its hooks wrote.
 *
 * 日本語
 * 展開された思考（thought）の本文。セッション自身のモデルの思考が完了して画面内に表示されたら
 * Mod に問い合わせ、フックが書いたテキストで描画する。
 * 【補足】サブエージェントの思考・ストリーミング中・空文字は問い合わせない（row が undefined）。
 */
export function ModThinkingBody({
  content,
  isStreaming,
  fromSubagent,
  onRewrittenChange,
}: ThinkingBodyProps) {
  const asker = useContext(ModRowAskerContext);
  const bodyRef = useRef<HTMLDivElement>(null);
  const text = content.trimEnd();
  const row =
    !fromSubagent && !isStreaming && text.trim()
      ? { component: 'Thinking', props: { text } }
      : undefined;
  const answer = useModRow(
    asker,
    row,
    useOnScreen(bodyRef, row !== undefined),
  )?.['text'];
  // 【補足】回答が文字列で、かつ元のテキストと異なる場合だけ「書き換えあり」とみなす。
  const rewrite =
    typeof answer === 'string' && answer !== text ? answer : undefined;
  const rewrittenSource = rewrite === undefined ? undefined : content;
  // 【補足】書き換えの有無を親（ThinkingBody を使う側）に通知する。描画前に反映させたいので
  // useEffect ではなく useLayoutEffect（DOM 反映直後・ブラウザ描画前に同期実行）を使う。
  useLayoutEffect(() => {
    onRewrittenChange?.(rewrittenSource);
  }, [rewrittenSource, onRewrittenChange]);
  return (
    <div ref={bodyRef}>
      <Markdown
        content={rewrite ?? content}
        source="thinking"
        isStreaming={isStreaming}
      />
    </div>
  );
}

// 【補足】Mod 書き換え対応版のアシスタント返信。
// 1. FirstOfReplyContext に messageId が無ければ書き換え対象外として標準の AssistantMessage を描く。
// 2. ストリーミング完了後・画面内に入った時点で { component: 'AssistantMessage', props } を Mod に問い合わせる。
// 3. 回答の text が元と異なれば displayContent として表示し、コピー用には元の Markdown を
//    非表示（hidden）の DOM に描いて copySource として渡す（コピーでは原文を得られるようにするため）。
// `AssistantMessageProps & { messageId: string }` は交差型（intersection type）で、両方のプロパティを持つ型。
export function ModAssistantMessage({
  messageId,
  ...props
}: AssistantMessageProps & { messageId: string }) {
  const asker = useContext(ModRowAskerContext);
  const isFirstOfReply = useContext(FirstOfReplyContext)?.get(messageId);
  const rowRef = useRef<HTMLDivElement>(null);
  const copySource = useRef<HTMLDivElement>(null);
  const row =
    isFirstOfReply !== undefined && !props.isStreaming && props.content
      ? {
          component: 'AssistantMessage',
          props: { text: props.content, isFirstOfReply },
        }
      : undefined;
  const rewrite = useModRow(asker, row, useOnScreen(rowRef, row !== undefined));
  const text = rewrite?.['text'];
  const rewritten = typeof text === 'string' && text !== props.content;
  const copyOriginal = rewritten && props.showFooterActions;
  if (isFirstOfReply === undefined) return <AssistantMessage {...props} />;
  return (
    <div ref={rowRef}>
      <AssistantMessage
        {...props}
        displayContent={rewritten ? text : undefined}
        copySource={copyOriginal ? copySource : undefined}
      />
      {copyOriginal && (
        <div hidden>
          <div ref={copySource}>
            <TranscriptRenderModeProvider value="document">
              <Markdown content={props.content} tableMode="basic" />
            </TranscriptRenderModeProvider>
          </div>
        </div>
      )}
    </div>
  );
}

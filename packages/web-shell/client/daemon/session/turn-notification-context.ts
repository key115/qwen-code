/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターン（プロンプト→応答）の完了・失敗や、権限承認/質問待ちを
// ブラウザ通知として出すための「観測（observer）」ロジックと React コンテキストを定義する。
// - createTurnNotificationObserver(): 通知の重複排除と、自分が送ったプロンプト（pending）の追跡を行う
//   観測者を作る。browser-turn-notifications.tsx が 1 個生成し、TurnNotificationContext で配る。
// - useTurnNotificationBinding(): DaemonSessionProvider.tsx が使うフック。現在のセッション
//   （daemon の URL + コンテキスト + cwd + sessionId を「scope」文字列にしたもの）を観測者に登録し、
//   daemon イベントを observe() に流す。
// - getTurnNotificationContent(): トランスクリプトから通知本文（プロンプト文・応答文）を組み立てる。
// - TurnNotificationNavigationContext: 通知クリック時にセッションへ移動するための EventTarget。

import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import type { DaemonEvent, DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { splitInsightSegments } from '@qwen-code/qwen-code-core/utils/insight-segments.js';
import {
  MAX_NOTIFICATION_SOURCE_LENGTH,
  notificationTextLines,
} from '../../notification-text.js';
import { assistantBlockRendersAsSystemNotice } from '../../adapters/transcriptToMessages.js';
import { extractPendingPermission } from '../../adapters/transcriptAdapter.js';
import { isAskUserPermission } from '../../utils/askUserPermission.js';
import type {
  DaemonConnectionState,
  DaemonProductSessionContext,
} from './types.js';

// 【補足】通知をクリックしたときの移動先（どのコンテキストのどのセッションか）。
export interface TurnNotificationTarget {
  sessionId: string;
  sessionContext: DaemonProductSessionContext;
}

// 【補足】通知クリック → セッション移動を伝えるための EventTarget を配る React コンテキスト。
// browser-turn-notifications.tsx が Provider を置き、App.tsx が購読する。
export const TurnNotificationNavigationContext = createContext<
  EventTarget | undefined
>(undefined);

// 【補足】通知の表示内容。attention は承認待ち（approval）か質問（question）かを表す。
export interface TurnNotificationContent {
  target?: TurnNotificationTarget;
  sessionTitle?: string;
  promptText?: string;
  responseText?: string;
  attention?: 'approval' | 'question';
}

// 【補足】実際に通知される 1 件。key は重複排除用の一意キー、outcome は通知の種類。
export interface TurnNotification extends TurnNotificationContent {
  key: string;
  outcome:
    | 'completed'
    | 'failed'
    | 'ended'
    | 'cancelled'
    | 'approval'
    | 'question';
}

// 【補足】観測者のインターフェース（実装は下の createTurnNotificationObserver）。
// - retain(scope): scope の参照カウントを増やし、戻り値の関数で解放する。参照が 0 の scope のイベントは無視。
// - admit(scope, promptId, label): このクライアントが送って受理されたプロンプトを pending に登録する。
// - remove(scope, promptId): 通知不要になったプロンプトを消費済みにする。
// - observe(...): daemon イベントを受け取り、条件を満たせば通知する。replay=true は再生された過去イベント。
export interface TurnNotificationObserver {
  retain(scope: string): () => void;
  admit(scope: string, promptId: string, label?: string): void;
  remove(scope: string, promptId: string): void;
  observe(
    scope: string,
    sessionId: string,
    event: DaemonEvent,
    replay?: boolean,
    content?:
      | TurnNotificationContent
      | (() => TurnNotificationContent | undefined),
  ): void;
}

export const TurnNotificationContext = createContext<
  TurnNotificationObserver | undefined
>(undefined);

// 【補足】通知の「持ち主」になるオブジェクト（DaemonSessionProvider 内のセッションクライアント等）が
// 最低限持つプロパティ。TypeScript は構造的型付け（structural typing）なので、これらのプロパティを
// 持つ任意のオブジェクトを渡せる（Java のように implements 宣言は不要）。
interface NotificationOwner {
  sessionId: string;
  workspaceCwd: string;
}

// 【補足】DaemonSessionProvider.tsx から呼ばれるフック。セッションクライアント（owner）ごとに
// scope を記憶し、現在アクティブな scope だけを観測者に retain して、そこからのイベントを通知に流す。
// 戻り値の handlers（remember / activate / admit / remove / observe）を Provider が呼び分ける。
// 【補足】observer を useRef にも入れているのは、useMemo 内のクロージャから常に最新の observer を
// 参照するため（依存配列に observer を入れて handlers を作り直さずに済む）。
export function useTurnNotificationBinding(
  baseUrl: string | undefined,
  connection: DaemonConnectionState,
) {
  const observer = useContext(TurnNotificationContext);
  const observerRef = useRef(observer);
  observerRef.current = observer;
  const binding = useRef<
    | {
        scope: string;
        sessionId: string;
        kind: string;
        cwd: string;
        release(): void;
      }
    | undefined
  >(undefined);
  const generation = useRef(0);
  // 【補足】owners は WeakMap（キーのオブジェクトが他から参照されなくなれば GC で自動的に消える Map）。
  // セッションクライアントが破棄されてもエントリが残り続けないようにしている。
  const handlers = useMemo(() => {
    const owners = new WeakMap<
      NotificationOwner,
      {
        scope: string;
        sessionId: string;
        kind: string;
        cwd: string;
        target: TurnNotificationTarget;
      }
    >();
    // 【補足】owner の scope を「現在の binding」にする。scope が変わる場合だけ、古い scope を解放
    // （release）して新しい scope を retain し直す。remember() されていない owner なら undefined。
    const activate = (owner: NotificationOwner) => {
      const next = owners.get(owner);
      if (!next) return undefined;
      if (binding.current?.scope !== next.scope) {
        binding.current?.release();
        binding.current = {
          ...next,
          release: observerRef.current?.retain(next.scope) ?? (() => {}),
        };
      }
      return next.scope;
    };
    return {
      // 【補足】owner に対応する scope を計算して記憶する。scope は
      // [daemon の origin, パス（末尾 / 除去）, コンテキスト種別, cwd, sessionId] の JSON 文字列で、
      // 同じ daemon・同じセッションなら別ペインでも同じ scope になる（重複通知を防ぐ鍵）。
      // ジェネリクス `<T extends NotificationOwner>` で、渡した owner をそのままの型で返す。
      remember<T extends NotificationOwner>(
        owner: T,
        context: DaemonProductSessionContext,
      ): T {
        if (!baseUrl) return owner;
        const url = new URL(baseUrl, 'http://localhost');
        const cwd = context.kind === 'workspace' ? owner.workspaceCwd : '';
        owners.set(owner, {
          scope: JSON.stringify([
            url.origin,
            url.pathname.replace(/\/$/, ''),
            context.kind,
            cwd,
            owner.sessionId,
          ]),
          sessionId: owner.sessionId,
          kind: context.kind,
          cwd,
          target: {
            sessionId: owner.sessionId,
            sessionContext:
              context.kind === 'workspace'
                ? { kind: 'workspace', cwd }
                : { kind: context.kind },
          },
        });
        return owner;
      },
      activate,
      admit(owner: NotificationOwner, promptId: string, label?: string) {
        const scope = activate(owner);
        if (scope) observerRef.current?.admit(scope, promptId, label);
      },
      remove(owner: NotificationOwner, promptId: string) {
        const scope = owners.get(owner)?.scope;
        if (scope) observerRef.current?.remove(scope, promptId);
      },
      observe(
        owner: NotificationOwner,
        event: DaemonEvent,
        replay = false,
        content?:
          | TurnNotificationContent
          | (() => TurnNotificationContent | undefined),
      ) {
        // 【補足】現在アクティブな scope のイベントだけを転送する。content は遅延評価（関数）に包み、
        // 実際に通知するときだけトランスクリプトから本文を組み立てる。target は必ず source のものに揃える。
        const source = owners.get(owner);
        if (source && binding.current?.scope === source.scope)
          observerRef.current?.observe(
            source.scope,
            owner.sessionId,
            event,
            replay,
            () => ({
              ...(typeof content === 'function' ? content() : content),
              target: source.target,
            }),
          );
      },
    };
  }, [baseUrl]);
  // 【補足】観測者（コンテキストの値）が入れ替わったら、現在の scope を新しい観測者で retain し直す。
  useEffect(() => {
    const current = binding.current;
    if (!current) return;
    current.release();
    current.release = observer?.retain(current.scope) ?? (() => {});
  }, [observer]);
  // 【補足】接続が別セッション・別コンテキスト種別・別ワークスペースへ移ったら、古い binding を解放する。
  useEffect(() => {
    const current = binding.current;
    if (
      current &&
      (connection.sessionId !== current.sessionId ||
        (connection.sessionContext &&
          connection.sessionContext.kind !== current.kind) ||
        (current.kind === 'workspace' &&
          connection.workspaceCwd !== undefined &&
          connection.workspaceCwd !== current.cwd))
    ) {
      current.release();
      binding.current = undefined;
    }
  }, [
    connection.sessionId,
    connection.sessionContext,
    connection.workspaceCwd,
  ]);
  // 【補足】アンマウント（または handlers 再生成）時の後始末。queueMicrotask で解放を少し遅らせ、
  // 世代番号が変わっていなければ（＝すぐ再マウントされていなければ）解放する。React StrictMode の
  // 「マウント→即アンマウント→再マウント」で binding を無駄に手放さないための工夫【推測】。
  useEffect(() => {
    const lifecycle = generation;
    const current = ++lifecycle.current;
    return () => {
      queueMicrotask(() => {
        if (current !== lifecycle.current) return;
        binding.current?.release();
        binding.current = undefined;
      });
    };
  }, [handlers]);
  return handlers;
}

// 【補足】通知用にプロンプト文を整える。最大長で切り詰め、末尾に並ぶ添付参照行
// （`@attachment:///...`）を取り除く。
function notificationPromptText(text: string): string {
  const lines = text
    .slice(0, MAX_NOTIFICATION_SOURCE_LENGTH)
    .trimEnd()
    .split('\n');
  while (lines.at(-1)?.startsWith('@attachment:///')) lines.pop();
  return lines.join('\n').trimEnd();
}

// 【補足】daemon イベントとトランスクリプトのブロック列から通知本文を組み立てる。
// DaemonSessionProvider.tsx が observe() に渡す content 関数の中で呼ぶ。
// 1. permission_request: 該当する未処理の権限要求を探し、ask-user 型なら question、それ以外は approval。
// 2. turn_complete / turn_error: promptId が一致するトップレベル（サブエージェント外）のユーザー発言を
//    promptText にし、セッションタイトルが無ければその 1 行目をタイトル代わりにする。
// 3. turn_complete のときだけ、末尾から同じ promptId の assistant ブロックを探して responseText にする。
// それ以外のイベントでは undefined を返す。
export function getTurnNotificationContent(
  event: DaemonEvent,
  blocks: readonly DaemonTranscriptBlock[],
  sessionTitle: string | undefined,
): TurnNotificationContent | undefined {
  if (event.type === 'permission_request') {
    const requestId = (event.data as { requestId?: unknown } | undefined)
      ?.requestId;
    const request = extractPendingPermission(
      blocks.filter(
        (block) => block.kind === 'permission' && block.requestId === requestId,
      ),
    );
    if (!request) return;
    return {
      sessionTitle,
      attention: isAskUserPermission(request) ? 'question' : 'approval',
    };
  }
  if (event.type !== 'turn_complete' && event.type !== 'turn_error') return;
  const content: TurnNotificationContent = { sessionTitle };
  const promptId = (event.data as { promptId?: unknown } | undefined)?.promptId;
  if (typeof promptId !== 'string' || !promptId.trim()) return content;
  const request = blocks.find(
    (block) =>
      block.kind === 'user' &&
      block.promptId === promptId &&
      block.parentToolCallId === undefined &&
      block.text.trim(),
  );
  if (request?.kind === 'user') {
    content.promptText = notificationPromptText(request.text);
    if (!sessionTitle?.trim())
      content.sessionTitle = notificationTextLines(content.promptText)[0];
  }
  if (event.type === 'turn_error') return content;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index];
    if (
      block?.kind === 'assistant' &&
      block.promptId === promptId &&
      block.parentToolCallId === undefined &&
      // A notice rendered as a `role: 'system'` row is not the turn's response,
      // so the answer before it is. The adapter decides which those are: the
      // compression notice carries `meta.source: 'slash_command'` and is
      // recognised by its payload keys instead (#12141).
      // 日本語
      // `role: 'system'` の行として描画される通知はターンの応答ではないので、その前にある回答が応答になる。
      // どれがそれに当たるかはアダプター側が判断する。圧縮（compression）通知は
      // `meta.source: 'slash_command'` を持つため、代わりにペイロードのキーで判別される（#12141）。
      !assistantBlockRendersAsSystemNotice(block) &&
      block.text.trim()
    ) {
      // 【補足】insight セグメント（応答に埋め込まれた構造化データ）を除いた、表示されるテキスト部分だけを
      // 通知に使う。insight の JSON 断片が残っている場合は応答文を付けない。
      const segments = splitInsightSegments(block.text);
      const visibleText = segments
        ? segments
            .filter((segment) => segment.kind === 'text')
            .map((segment) => segment.text)
            .join('\n')
            .trim()
        : block.text;
      if (
        visibleText &&
        !/\{\s*"insight_(?:progress|ready|error)"\s*:/.test(visibleText)
      )
        content.responseText = visibleText;
      break;
    }
  }
  return content;
}

// 【補足】handled / pending に保持する件数の上限。超えたら最も古いものから捨てる（メモリ肥大の防止）。
const MAX_RECENT_TURNS = 1024;

// 【補足】ターン通知の観測者を作る。browser-turn-notifications.tsx が 1 個だけ生成する。
// 内部状態:
// - scopes: scope ごとの参照カウントと pending（このクライアント発で、まだ通知していない promptId →
//   通知用ラベル）。pending にあるプロンプトだけが再生（replay）イベントでも通知対象になる。
// - handled: 通知済み（または通知不要と決まった）キーの集合。同じターンを二度通知しないための重複排除。
//   JS の Set は挿入順を保つので、values().next() が最も古い要素になる（簡易な FIFO）。
export function createTurnNotificationObserver(
  notify: (notification: TurnNotification) => void,
): TurnNotificationObserver {
  const scopes = new Map<
    string,
    { references: number; pending: Map<string, string | undefined> }
  >();
  const handled = new Set<string>();
  const keyFor = (scope: string, promptId: string) =>
    JSON.stringify([scope, promptId]);
  // 【補足】key を「処理済み」として確保する。初回だけ true を返す（二重通知防止）。
  const claim = (key: string) => {
    if (handled.has(key)) return false;
    handled.add(key);
    if (handled.size > MAX_RECENT_TURNS)
      handled.delete(handled.values().next().value!);
    return true;
  };
  const consume = (scope: string, promptId: string) => {
    scopes.get(scope)?.pending.delete(promptId);
    return claim(keyFor(scope, promptId));
  };
  return {
    // 【補足】参照カウント方式。解放関数は二重呼び出しに安全で、カウントが 0 になったら
    // マイクロタスク後に（その間に再 retain されていなければ）scope ごと状態を破棄する。
    retain(scope) {
      let state = scopes.get(scope);
      if (!state) {
        state = { references: 0, pending: new Map() };
        scopes.set(scope, state);
      }
      state.references++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        state.references--;
        queueMicrotask(() => {
          if (state.references === 0 && scopes.get(scope) === state)
            scopes.delete(scope);
        });
      };
    },
    admit(scope, promptId, label) {
      if (promptId && !handled.has(keyFor(scope, promptId)))
        scopes
          .get(scope)
          ?.pending.set(
            promptId,
            label === undefined
              ? undefined
              : notificationPromptText(label).trim(),
          );
      const pending = scopes.get(scope)?.pending;
      if (pending && pending.size > MAX_RECENT_TURNS)
        pending.delete(pending.keys().next().value!);
    },
    remove(scope, promptId) {
      if (scopes.has(scope) && promptId) consume(scope, promptId);
    },
    // 【補足】イベント処理の流れ:
    // 1. retain されていない scope、セッション ID が一致しないイベントは無視する。
    // 2. permission_request（ライブのみ）: 承認/質問待ちを requestId 単位で 1 回だけ通知する。
    // 3. mid_turn_message_injected: ターン途中に注入されたメッセージは独立したターンにならないので消費する。
    // 4. pending_prompt_added / started（ライブのみ）: キューに入った自プロンプトを pending に追加する。
    // 5. pending_prompt_completed（state=removed）: 取り消されたプロンプトを消費する。
    // 6. turn_complete / turn_error: 再生イベントなら pending にあるものだけ対象。stopReason から
    //    outcome（completed / cancelled / ended / failed）を決めて通知する。
    observe(scope, sessionId, event, replay = false, content) {
      const state = scopes.get(scope);
      if (!state || state.references === 0) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      const value = data as Record<string, unknown>;
      const promptId = value['promptId'];
      const envelopeSessionId = (event as DaemonEvent & { sessionId?: unknown })
        .sessionId;
      if (
        value['sessionId'] !== sessionId ||
        (envelopeSessionId !== undefined && envelopeSessionId !== sessionId)
      )
        return;
      if (event.type === 'permission_request') {
        const requestId = value['requestId'];
        if (replay || typeof requestId !== 'string' || !requestId.trim())
          return;
        const key = JSON.stringify([scope, 'permission', requestId]);
        if (handled.has(key)) return;
        try {
          const resolvedContent =
            typeof content === 'function' ? content() : content;
          if (!resolvedContent?.attention) return;
          const { attention, ...details } = resolvedContent;
          if (claim(key)) notify({ ...details, key, outcome: attention });
        } catch {
          // Notification observers must never interrupt session event handling.
          // 通知の観測処理が、セッションのイベント処理を決して中断させてはならない。
        }
        return;
      }
      if (
        event.type === 'mid_turn_message_injected' &&
        Array.isArray(value['messageIds'])
      ) {
        for (const id of value['messageIds']) {
          if (typeof id === 'string' && state.pending.has(id))
            consume(scope, id);
        }
        return;
      }
      if (
        typeof promptId !== 'string' ||
        !promptId.trim() ||
        (event.promptId !== undefined && event.promptId !== promptId)
      )
        return;
      if (
        !replay &&
        (event.type === 'pending_prompt_added' ||
          event.type === 'pending_prompt_started')
      ) {
        if (
          !handled.has(keyFor(scope, promptId)) &&
          !state.pending.has(promptId)
        )
          state.pending.set(
            promptId,
            typeof value['text'] === 'string'
              ? notificationPromptText(value['text']).trim()
              : undefined,
          );
        if (state.pending.size > MAX_RECENT_TURNS)
          state.pending.delete(state.pending.keys().next().value!);
        return;
      }
      if (
        event.type === 'pending_prompt_completed' &&
        value['state'] === 'removed'
      ) {
        if (!replay || state.pending.has(promptId)) consume(scope, promptId);
        return;
      }
      if (event.type !== 'turn_complete' && event.type !== 'turn_error') return;
      if (replay && !state.pending.has(promptId)) return;
      if (
        event.type === 'turn_complete' &&
        typeof value['stopReason'] !== 'string'
      )
        return;
      const pendingText = state.pending.get(promptId);
      if (!consume(scope, promptId)) return;
      try {
        const resolvedContent =
          typeof content === 'function' ? content() : content;
        const promptText = resolvedContent?.promptText || pendingText;
        const sessionTitle =
          resolvedContent?.sessionTitle ||
          (promptText ? notificationTextLines(promptText)[0] : undefined);
        notify({
          ...resolvedContent,
          ...(sessionTitle ? { sessionTitle } : {}),
          ...(promptText ? { promptText } : {}),
          key: keyFor(scope, promptId),
          outcome:
            event.type === 'turn_error'
              ? 'failed'
              : value['stopReason'] === 'cancelled'
                ? 'cancelled'
                : value['stopReason'] === 'end_turn'
                  ? 'completed'
                  : 'ended',
        });
      } catch {
        // Notification observers must never interrupt session event handling.
        // 通知の観測処理が、セッションのイベント処理を決して中断させてはならない。
      }
    },
  };
}

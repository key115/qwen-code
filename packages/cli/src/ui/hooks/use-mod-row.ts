/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ModRenderInput } from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';

// 【補足】このファイルの役割: 会話履歴（transcript）の 1 行を Mods（ユーザー拡張）が
// 描き換える場合に、その描画用 props を取得する React フック。
// 実処理は packages/cli/src/services/interactive-mod-session.ts の
// InteractiveModSession（watchRow / rowProps / rowSession / ready）に委譲している。
// 主な呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx、
// packages/cli/src/ui/opentui/transcript-view.tsx。
// 戻り値が undefined のときは、呼び出し側が通常の（Mods 無しの）描画を行う。

// 【補足】購読しない場合の no-op 解除関数と、セッション切り替えを購読しない場合の subscribe 関数。
const unsubscribed = () => {};
const noSessions = () => unsubscribed;

/**
 * The props the Mods' hooks draw a transcript row with, while it is shown:
 * undefined until they answer, and when they leave it as it is. Offscreen rows
 * can read a cached answer without asking the Mods to render it again. Pass
 * no input for a row they do not draw, such as one still streaming.
 *
 * 日本語
 * Mods のフックが会話履歴の行を描くための props を、その行が表示されている間返す。
 * Mods が応答するまでは undefined、Mods が行をそのまま残すと判断した場合も undefined。
 * 画面外の行は、Mods に再描画を依頼せずキャッシュ済みの応答を読める。
 * ストリーミング中の行など、Mods が描かない行には input を渡さない（undefined）。
 *
 * 【補足】ジェネリクス `<T extends ModRenderInput>` は Java の `<T extends X>` と同様の上限境界。
 * 戻り値型 `T['props']` は「T の props プロパティの型」を取り出すインデックスアクセス型。
 */
export function useModRow<T extends ModRenderInput>(
  config: Config | undefined,
  sessionId: string | undefined,
  input: T | undefined,
  visible = true,
): T['props'] | undefined {
  const session =
    config && input ? getInteractiveModSession(config) : undefined;
  // A row shown before the Mods have loaded is offered to them once they do.
  // Mods の読み込み完了前に表示された行は、読み込み完了後に Mods へ改めて渡される。
  // 【補足】session.ready（Promise）の解決を待って ready=true にし、下の subscribe を有効化する。
  // live フラグはアンマウント後に setState しないためのガード（Promise はキャンセルできないため）。
  const [ready, setReady] = useState(() =>
    Boolean(session && !session.starting),
  );
  useEffect(() => {
    if (!session || ready) return;
    let live = true;
    session.ready.then(
      () => {
        if (live) setReady(true);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [session, ready]);
  // The session the Mods draw rows for. A transcript may switch sessions
  // before the Mods adopt the new one; its rows ask again once they do.
  // Mods が行を描いている対象のセッション。会話履歴は Mods が新しいセッションを採用する前に
  // セッションを切り替えることがあり、その場合の行は Mods が採用した後に改めて問い合わせる。
  const rowSession = useSyncExternalStore(
    session?.subscribeSession ?? noSessions,
    () => session?.rowSession,
  );
  const key = input ? JSON.stringify(input) : '';
  // The input is read through its key, so a re-created equal input keeps the
  // subscription.
  // 入力はキー（JSON 文字列）経由で参照するため、内容が等しい入力が再生成されても購読は維持される。
  // 【補足】親が毎レンダーで新しいオブジェクトを渡しても、JSON が同じなら stable は同一参照のまま。
  // これにより subscribe/snapshot の useCallback が作り直されず、無駄な再購読を防ぐ。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stable = useMemo(() => input, [key]);

  // 【補足】表示中・準備完了・入力あり・セッション一致のすべてを満たすときだけ watchRow で購読する。
  // `a && b && ... || unsubscribed` は「条件が一つでも偽なら no-op の解除関数を返す」短絡評価のイディオム。
  // snapshot も同様にセッション一致時だけ Mods のキャッシュ（rowProps）を返す。
  const subscribe = useCallback(
    (listener: () => void) =>
      (visible &&
        ready &&
        stable &&
        sessionId !== undefined &&
        sessionId === rowSession &&
        session?.watchRow(sessionId, stable, listener)) ||
      unsubscribed,
    [session, sessionId, rowSession, visible, ready, stable],
  );
  const snapshot = useCallback(
    () =>
      stable && sessionId !== undefined && sessionId === rowSession
        ? (session?.rowProps(sessionId, stable) as T['props'] | undefined)
        : undefined,
    [session, sessionId, rowSession, stable],
  );
  return useSyncExternalStore(subscribe, snapshot);
}

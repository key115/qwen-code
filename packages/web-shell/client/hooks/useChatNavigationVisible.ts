// 【補足】このファイルの役割: チャット履歴の横にナビゲーション用レール（セッションタイムライン等）を
// 表示する余白があるかを DOM のレイアウトから判定し、表示可否（boolean）を返す React フック。
// - 呼び出し元: client/components/MessageList.tsx（isSessionTimelineVisible）と
//   client/components/DaemonTranscriptViewport.tsx（navigationVisible）。
// - ResizeObserver（要素サイズ変化）と MutationObserver（ストリーミングでの DOM 追加・シェルの style 変化）で
//   再計算し、requestAnimationFrame で 1 フレーム 1 回に間引く。
// - `type RefObject` はインライン型インポートで、実行時には消える（ESM の verbatimModuleSyntax 用）。
import { useLayoutEffect, useState, type RefObject } from 'react';

// 【補足】引数: ref は判定対象の要素（メッセージ一覧のルート）、enabled は判定自体を行うか。
// useLayoutEffect を使うのは、ブラウザが描画する前に同期的に計測して表示のちらつきを防ぐため。
export function useChatNavigationVisible(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !enabled) {
      setVisible(false);
      return;
    }
    // 【補足】container: 履歴のスクロール領域（無ければ要素自身）。この幅に対する余白を測る。
    // observedContent: 現在 ResizeObserver で監視中のメッセージ行。行が差し替わったら監視対象を付け替える。
    const container = element.closest('[data-history-viewport]') ?? element;
    let observedContent: HTMLElement | null = null;
    let resize: ResizeObserver | null = null;
    // 【補足】update(): 表示可否を計算する。条件は
    //   1. CSS 変数 --chat-content-width が '100%'（全幅表示）でない
    //   2. メッセージ行が存在し、その幅が 440px 以上
    //   3. メッセージ行の左右それぞれに 56px 以上の余白がある（レールを置く場所）
    const update = () => {
      const style = getComputedStyle(element);
      const content = element.querySelector<HTMLElement>(
        '[data-web-shell-message-row]',
      );
      if (content !== observedContent) {
        if (observedContent) resize?.unobserve(observedContent);
        observedContent = content;
        if (content) resize?.observe(content);
      }
      const containerRect = container.getBoundingClientRect();
      const contentRect = content?.getBoundingClientRect();
      // Reserve rail space and keep at least 440px for transcript text.
      // レール用の余白を確保しつつ、会話本文には少なくとも 440px の幅を残す。
      setVisible(
        style.getPropertyValue('--chat-content-width').trim() !== '100%' &&
          contentRect !== undefined &&
          contentRect.width >= 440 &&
          contentRect.left - containerRect.left >= 56 &&
          containerRect.right - contentRect.right >= 56,
      );
    };
    // 【補足】ResizeObserver が無い環境（テストの jsdom 等）では null にして、監視なしで動かす。
    resize =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    resize?.observe(container);
    update();
    let frame: number | null = null;
    // Coalesce streaming DOM mutations into one layout read per frame.
    // ストリーミング中の大量の DOM 変更をまとめ、レイアウト読み取りを 1 フレームにつき 1 回に抑える。
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };
    // 【補足】要素配下の子要素追加（メッセージのストリーミング）と、Web Shell ルートの style 属性変化
    // （--chat-content-width 等の CSS 変数の変更）を監視して再計算を予約する。
    // クリーンアップで保留中のフレーム・各 Observer をすべて解除する（リーク防止）。
    const shell = element.closest('[data-web-shell-root]');
    const mutation = new MutationObserver(schedule);
    mutation.observe(element, { childList: true, subtree: true });
    if (shell)
      mutation.observe(shell, { attributes: true, attributeFilter: ['style'] });
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      resize?.disconnect();
      mutation.disconnect();
    };
  }, [ref, enabled]);
  return visible;
}

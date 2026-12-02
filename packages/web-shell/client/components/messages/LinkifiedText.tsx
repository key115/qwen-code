// 【補足】このファイルの役割: ユーザーメッセージ中のプレーンテキストに含まれる http(s) URL を
// クリック可能なリンク（<a>）に変換して描画する小さな React コンポーネント。
// 主な呼び出し元: ./UserMessage.tsx の renderUserMessageText()（`://` を含む断片だけを渡す）。
// URL の切り出しは ../../utils/linkify.ts の splitTextByUrls()、href の安全判定は ./Markdown.tsx の
// isSafeHref()、デスクトップ版シェルでの外部ブラウザ起動は ../../hooks/useExternalLinkOpener.ts が担当する。
// アシスタント側の Markdown リンク（MarkdownLink）と同じ安全性・挙動に揃えることが設計意図。
import { memo, useMemo } from 'react';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { splitTextByUrls } from '../../utils/linkify';
import { isSafeHref } from './Markdown';
import styles from './Markdown.module.css';

/**
 * Plain-text renderer that turns explicit http(s) URLs into anchors. Mirrors
 * MarkdownLink's safety (`isSafeHref`) and desktop-host routing
 * (`useExternalLinkOpener`); text without URLs passes through untouched.
 *
 * 日本語
 * プレーンテキストを描画し、明示的な http(s) URL をアンカー（<a>）に変換するレンダラー。
 * MarkdownLink と同じ安全性チェック（`isSafeHref`）とデスクトップホスト向けのリンク振り分け
 * （`useExternalLinkOpener`）を踏襲する。URL を含まないテキストはそのまま素通しする。
 *
 * 【補足】`memo(...)` は props（text）が変わらない限り再描画を省く React の最適化。
 * 戻り値は文字列または (string | JSX)[] の配列で、React はどちらも子要素として描画できる
 * （Java の UI フレームワークと違い、文字列や配列をそのまま「要素」として返せる）。
 */
export const LinkifiedText = memo(function LinkifiedText({
  text,
}: {
  text: string;
}) {
  const openExternalLink = useExternalLinkOpener();
  // 【補足】useMemo で text が変わったときだけ URL 分割（正規表現走査）をやり直す。
  // segments は { type: 'text' | 'url', value } （LinkifySegment）の配列。
  const segments = useMemo(() => splitTextByUrls(text), [text]);
  // 【補足】URL が 1 つも無ければ元の文字列をそのまま返す（余計な配列や key を作らない早期リターン）。
  if (segments.every((segment) => segment.type === 'text')) {
    return text;
  }
  return segments.map((segment, index) => {
    if (segment.type === 'text') return segment.value;
    // A bare `%` (not followed by two ASCII alphanumerics) is percent-encoded
    // in the href only — byte-identical to the assistant markdown path's
    // normalizeUri on every reachable input — while the visible text stays
    // verbatim. `[`, `]`, `{` and `}` stay raw where normalizeUri encodes
    // them (recorded in the design doc's known deltas).
    //
    // 日本語
    // 単独の `%`（直後に ASCII 英数字 2 文字が続かないもの）は href 側だけで `%25` に
    // パーセントエンコードする。これは到達し得るすべての入力で、アシスタントの Markdown 経路の
    // normalizeUri とバイト単位で同一の結果になる。一方、画面に表示するテキストは原文のまま。
    // `[`、`]`、`{`、`}` は normalizeUri ならエンコードするが、ここでは生のまま残す
    // （この差異は設計ドキュメントの「既知の差分（known deltas）」に記録済み）。
    const href = segment.value.replace(/%(?![0-9A-Za-z]{2})/g, '%25');
    // 【補足】http/https/mailto 等の安全なスキーム以外（javascript: など）は href を付けない
    // （undefined なら React は href 属性自体を出力しない）。XSS 対策。
    const safeHref = isSafeHref(href) ? href : undefined;
    // 【補足】rel="noopener noreferrer" は新しいタブから window.opener 経由で元ページを操作される
    // のを防ぐ定石。onClick はデスクトップ版シェルでのみ preventDefault して専用の外部オープナーで開く
    // （通常ブラウザでは何もせずネイティブのリンク動作に任せる）。key は配列描画で React が要素を識別するため。
    return (
      <a
        key={index}
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        className={styles.link}
        onClick={(event) => openExternalLink(event, safeHref)}
      >
        {segment.value}
      </a>
    );
  });
});

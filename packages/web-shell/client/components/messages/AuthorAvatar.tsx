/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 名前付きアシスタント（エージェント）の頭文字を丸いアバターとして
// 表示する小さな表示専用コンポーネント。
// 主な利用箇所: ./AssistantMessage.tsx（返信の発言者表示）、./UserMessage.tsx、
// ../workspace-agents/ThreadsPage.tsx・squads-section.tsx・session-agent-live-runs.tsx。
// スタイルは AuthorAvatar.module.css（squad-tag.tsx も同じ CSS を共有している）。
// 【補足】`import type` は型だけを取り込む ESM 構文で、実行時の JS からは消える（Java の import と違い
// 値の import と型の import を区別する。verbatimModuleSyntax 設定により必須）。
import type { CSSProperties } from 'react';
import styles from './AuthorAvatar.module.css';

/**
 * The initial of a named assistant voice, tinted with its color when it has
 * one. The same mark stands for an agent in its replies, the Team panel and
 * the Agents page, so a reader learns it once.
 *
 * 日本語
 * 名前付きアシスタントの発言者（voice）の頭文字を表示し、色が設定されていればその色で着色する。
 * 同じマークがエージェントの返信・Team パネル・Agents ページで共通して使われるので、
 * 読み手は一度覚えればどこでも同じエージェントだと識別できる。
 *
 * 【補足】props: name=表示名（先頭 1 文字を使う）、color=任意の着色（CSS 変数 --author-color に渡す）、
 * size='sm' | 'md'（ユニオン型で取り得る文字列を限定。Java の enum に近い役割）、className=追加クラス。
 */
export function AuthorAvatar({
  name,
  color,
  size = 'sm',
  className,
}: {
  name: string;
  color?: string;
  size?: 'sm' | 'md';
  className?: string;
}) {
  // 【補足】Array.from(文字列) はコードポイント単位で分割するため、絵文字やサロゲートペアの
  // 1 文字目も壊さずに取り出せる（name[0] だと UTF-16 の半分だけになり得る）。
  // 空文字なら `?.` で undefined になり、`??`（null/undefined のときだけ右辺）で '?' を表示する。
  const initial = Array.from(name.trim())[0]?.toUpperCase() ?? '?';
  // 【補足】aria-hidden: 頭文字は装飾なのでスクリーンリーダーには読ませない（名前は周囲のテキストで伝わる）。
  // data-tinted は CSS 側で着色スタイルを切り替えるためのフラグ。color はインライン CSS 変数として渡す
  // （`as CSSProperties` は独自 CSS 変数キーを React の style 型に通すための型アサーション）。
  return (
    <span
      aria-hidden="true"
      className={[styles.avatar, styles[size], className]
        .filter(Boolean)
        .join(' ')}
      data-tinted={color ? 'true' : undefined}
      style={color ? ({ '--author-color': color } as CSSProperties) : undefined}
    >
      {initial}
    </span>
  );
}

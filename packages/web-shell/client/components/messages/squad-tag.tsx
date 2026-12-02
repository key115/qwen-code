/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スクワッド（複数エージェントのチーム）名を示す小さなタグ部品 SquadTag を提供する。
// スタイルは AuthorAvatar と共有の CSS Modules（./AuthorAvatar.module.css）を使う。
import { UsersIcon } from 'lucide-react';
import styles from './AuthorAvatar.module.css';

/**
 * "This belongs to squad X": a small muted pill, the squad's counterpart to
 * AuthorAvatar. Used on a leader's and a member's author line, the leader's
 * no-action line and the live engagement bar, so a reader learns it once.
 *
 * Renders in exported transcripts: no collaboration strings here.
 *
 * 日本語
 * 「これはスクワッド X に属する」ことを示す、小さく控えめな色のピル（丸角ラベル）。
 * AuthorAvatar（発言者アバター）のスクワッド版。リーダーとメンバーの発言者行、
 * リーダーの「アクションなし」行、ライブのエンゲージメントバーで使われるので、
 * 読み手は一度覚えれば済む。
 *
 * エクスポートされたトランスクリプトにも描画されるので、ここには
 * コラボレーション機能用の文字列を置かない。
 *
 * 【補足】スクワッド（squad）は複数エージェントのチーム。name は表示名で、data-squad-tag 属性と
 * title（ホバー時のツールチップ）にも入る。className は呼び出し側の追加クラスで、
 * filter(Boolean) により undefined を取り除いてから空白区切りで結合している。
 * 主な呼び出し元: ./AssistantMessage.tsx、../workspace-agents/session-agent-live-runs.tsx。
 */
export function SquadTag({
  name,
  className,
}: {
  name: string;
  className?: string;
}) {
  return (
    <span
      className={[styles.squadTag, className].filter(Boolean).join(' ')}
      data-squad-tag={name}
      title={name}
    >
      <UsersIcon aria-hidden="true" className={styles.squadTagIcon} />
      <span className={styles.squadTagName}>{name}</span>
    </span>
  );
}

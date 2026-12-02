// 【補足】このファイルの役割: 入力欄（composer）の上に積み重ねて表示する「状態スタック」コンポーネント。
// キュー済みプロンプト一覧（QueuedPromptDisplay）と、進行中のゴール表示（GoalStatusStrip）を
// 1 つの縦並びコンテナにまとめる。
// 主な呼び出し元: packages/web-shell/client/components/ChatPane.tsx と
// packages/web-shell/client/App.tsx（どちらも「キューが空でない or ゴールがある」時だけマウントする）。
import type { ComponentProps } from 'react';
import { GoalStatusStrip, type GoalStatusStripProps } from './GoalStatusStrip';
import { QueuedPromptDisplay } from './QueuedPromptDisplay';
import styles from './ComposerStatusStack.module.css';

// 【補足】ComponentProps<typeof QueuedPromptDisplay> は「QueuedPromptDisplay が受け取る props の型」を
// コンポーネント定義から逆算して取り出す TypeScript のユーティリティ型。Java のように props 用の
// クラスを別途定義しなくても、型を再利用できる。
export interface ComposerStatusStackProps {
  queued: ComponentProps<typeof QueuedPromptDisplay>;
  goal?: GoalStatusStripProps;
}

// The host decides whether to mount the stack (queue non-empty or a live
// goal); the goal strip renders only while the snapshot still carries a goal.
// Keeping both gates here would duplicate the host's mount condition.
//
// 日本語
// スタック自体をマウントするかどうか（キューが空でない、または進行中のゴールがある）はホスト側が決める。
// ゴール表示（GoalStatusStrip）は、スナップショットがまだゴールを持っている間だけ描画する。
// 両方の判定をここにも置くと、ホスト側のマウント条件を二重に持つことになる。
export function ComposerStatusStack({
  queued,
  goal,
}: ComposerStatusStackProps) {
  // 【補足】goal?.snapshot.goal はオプショナルチェーン（?.）。goal が undefined なら式全体が undefined に
  // なり、&& の短絡評価でゴール表示を描画しない（Java の null チェックを 1 式で書く書き方）。
  return (
    <div className={styles.root} data-testid="composer-status-stack">
      <QueuedPromptDisplay {...queued} />
      {goal?.snapshot.goal && <GoalStatusStrip {...goal} />}
    </div>
  );
}

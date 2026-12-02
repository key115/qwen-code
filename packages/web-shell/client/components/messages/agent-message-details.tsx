/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Check, LoaderCircle, Minus, X } from 'lucide-react';
import type {
  QwenAgentMessageMeta,
  SessionAgentStep,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import styles from './agent-message-details.module.css';

// 【補足】このファイルの役割: セッションエージェント（他エージェントに依頼した作業の実行）の
// 返信に付く詳細表示部品をまとめたもの。
// - AgentStepList: ツール呼び出しごとのステップ一覧（実行中/完了/失敗/停止のアイコン付き）。
// - AgentTokenUsage: 使用トークン数の表示。
// - AgentMessageDetails: 完了済み返信の状態・エラー・ステップ・トークンをまとめて表示。
// - isBlankAgentText: 本文が実質空かどうかの判定。
// 主な呼び出し元: ./AssistantMessage.tsx（記録済みの返信）、
// ../workspace-agents/session-agent-live-runs.tsx（実行中のライブカード）。

/**
 * Whitespace plus the invisible characters a model may answer with when it
 * means "nothing": every default-ignorable code point (zero-width characters,
 * U+FEFF, soft hyphen, bidi marks and isolates, ...); `trim()` keeps most of
 * them. Mirrors `isBlankAgentText` in core's session-agents contract.ts
 * (web-shell cannot import core).
 *
 * 日本語
 * 空白文字に加え、モデルが「何もない」という意味で返してくることがある不可視文字に一致する正規表現。
 * 対象はすべての既定無視可能コードポイント（Default_Ignorable_Code_Point: ゼロ幅文字、U+FEFF、
 * ソフトハイフン、双方向制御マークやアイソレートなど）。`trim()` はこれらの多くを除去しない。
 * core の session-agents contract.ts にある `isBlankAgentText` と同じ判定を写したもの
 * （web-shell は core を import できないため）。
 * 【補足】`u` フラグは Unicode モードで、`\p{...}`（Unicode プロパティエスケープ）を使うのに必要。
 */
const BLANK_AGENT_TEXT = /^[\s\p{Default_Ignorable_Code_Point}]*$/u;

/** True when an agent's text shows nothing: render it as no text at all. （エージェントの本文が何も表示しない内容なら true。その場合は本文なしとして描画する） */
export function isBlankAgentText(text: string): boolean {
  return BLANK_AGENT_TEXT.test(text);
}

/**
 * One line per tool call an agent made, like a CI job's step list. Shared by
 * the live run card and the finished reply, so a run reads the same before
 * and after its record lands.
 *
 * Renders in exported transcripts: only `agentMessage.*` strings (i18n.tsx),
 * never the collaboration dictionary.
 *
 * 日本語
 * エージェントが行ったツール呼び出し 1 回につき 1 行を、CI ジョブのステップ一覧のように並べる。
 * 実行中カードと完了後の返信の両方で共有しているので、記録が確定する前と後で同じ見た目になる。
 *
 * エクスポートされたトランスクリプトにも描画されるので、使う文字列は
 * `agentMessage.*`（i18n.tsx）のみとし、コラボレーション用辞書は使わない。
 *
 * 【補足】ステップのアイコンは次の優先順で決まる:
 * 1. status が running でも settled（実行自体は終了済み）なら「停止」（Minus）。
 * 2. running → 回転するローダー、completed → チェック、それ以外（failed など）→ ×。
 * 実行中のテキストには data-running 属性を付けて CSS で強調する（false のときは undefined にして属性ごと出さない）。
 * ステップが 0 件なら何も描画しない（null を返す）。
 */
export function AgentStepList({
  steps,
  label,
  settled = false,
}: {
  steps: readonly SessionAgentStep[];
  label?: string;
  /**
   * The run has ended (completed, failed, stopped, offline). A step still
   * marked running then never finished; show it as stopped, not spinning.
   *
   * 日本語
   * 実行が終了している（完了・失敗・停止・オフライン）。この時点でまだ running の
   * ステップは結局終わらなかったので、回転表示ではなく「停止」として表示する。
   */
  settled?: boolean;
}) {
  const { t } = useI18n();
  if (steps.length === 0) return null;
  return (
    <ol aria-label={label ?? t('agentMessage.steps')} className={styles.steps}>
      {steps.map((step) => (
        <li key={step.id} className={styles.step}>
          {step.status === 'running' && settled ? (
            <Minus
              aria-label={t('agentMessage.step.stopped')}
              className={`${styles.stepIcon} ${styles.stepIconStopped}`}
            />
          ) : step.status === 'running' ? (
            <LoaderCircle
              aria-label={t('agentMessage.step.running')}
              className={`${styles.stepIcon} ${styles.stepIconRunning}`}
            />
          ) : step.status === 'completed' ? (
            <Check
              aria-label={t('agentMessage.step.completed')}
              className={`${styles.stepIcon} ${styles.stepIconDone}`}
            />
          ) : (
            <X
              aria-label={t('agentMessage.step.failed')}
              className={`${styles.stepIcon} ${styles.stepIconFailed}`}
            />
          )}
          <span
            className={styles.stepText}
            data-running={(step.status === 'running' && !settled) || undefined}
          >
            {step.title}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** "1,234 tokens", or nothing when the run reported no usage. （「1,234 tokens」のように表示する。使用量の報告が無ければ何も出さない） */
// 【補足】toLocaleString() でブラウザのロケールに応じた桁区切りにする。0 以下や undefined は null。
export function AgentTokenUsage({ totalTokens }: { totalTokens?: number }) {
  const { t } = useI18n();
  if (totalTokens === undefined || totalTokens <= 0) return null;
  return (
    <span className={styles.tokens}>
      {t('agentMessage.tokens', { count: totalTokens.toLocaleString() })}
    </span>
  );
}

/**
 * Status, error, steps and token usage of a finished agent reply. A completed
 * run shows no status word: its text is the result.
 *
 * 日本語
 * 完了したエージェント返信の状態・エラー・ステップ・トークン使用量を表示する。
 * 正常完了した実行には状態の文言を出さない（本文そのものが結果だから）。
 *
 * 【補足】表示する状態語は failed / cancelled / offline のみ（それ以外は undefined）。
 * 状態語・エラー・ステップ・トークンのいずれも無ければ null を返し、余計な枠を出さない。
 * 呼び出し元: ./AssistantMessage.tsx（agentMessage メタ情報を持つアシスタント返信）。
 */
export function AgentMessageDetails({ meta }: { meta: QwenAgentMessageMeta }) {
  const { t } = useI18n();
  const status =
    meta.status === 'failed' ||
    meta.status === 'cancelled' ||
    meta.status === 'offline'
      ? meta.status
      : undefined;
  const steps = meta.steps ?? [];
  if (
    !status &&
    !meta.error &&
    steps.length === 0 &&
    (meta.totalTokens ?? 0) <= 0
  ) {
    return null;
  }
  // 【補足】下の JSX コメント「A recorded reply is always a finished run.」の訳:
  // 記録済みの返信は常に終了した実行である（そのため AgentStepList に settled を渡す）。
  return (
    <div className={styles.details} data-agent-status={meta.status}>
      {(status || meta.error) && (
        <div className={styles.status} role="status">
          {status && (
            <span className={styles.statusLabel}>
              {t(`agentMessage.status.${status}`)}
            </span>
          )}
          {meta.error && <span className={styles.error}>{meta.error}</span>}
        </div>
      )}
      {/* A recorded reply is always a finished run. */}
      <AgentStepList steps={steps} settled />
      <AgentTokenUsage totalTokens={meta.totalTokens} />
    </div>
  );
}

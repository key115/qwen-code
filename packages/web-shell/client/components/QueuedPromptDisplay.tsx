/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptFile, PromptImage } from '../adapters/promptTypes';
import type { AttachmentPreviewRequest } from '../adapters/messageTypes';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { Fragment } from 'react';
import deleteIconUrl from '../assets/icons/delete.svg';
import editIconUrl from '../assets/icons/edit.svg';
import insertIconUrl from '../assets/icons/insert.svg';
import queueIconUrl from '../assets/icons/queue.svg';
import sendNowIconUrl from '../assets/icons/send-now.svg';
import type { getTranslator } from '../i18n';
import { isCommandPrompt } from '../utils/localCommandQueue';
import {
  useWebShellCustomization,
  type UserMessageContentParser,
  type WebShellComposerTag,
} from '../customization';
import {
  parseUserMessageContentSafely,
  splitComposerTagContentByAnnotations,
} from '../utils/composerTag';
import { cssUrlVar } from '../utils/cssUrlVar';
import { ReadonlyComposerTag } from './messages/UserMessage';
import { FileTypeIcon } from './FileTypeIcon';
import { isSafeImageSrc } from './messages/Markdown';
import styles from '../App.module.css';

// 【補足】このファイルの役割: エージェントが応答中（ターン実行中）にユーザーが送ったプロンプトの
// 「送信待ちキュー」を入力欄の上に一覧表示する。各行にはテキストのプレビュー（240 文字まで）、
// 添付画像・ファイル、状態ラベル（送信中 / サーバー側キュー済み / ターン途中挿入待ち等）と、
// 操作ボタン（挿入 / 今すぐ送信 / 削除 / 編集）を表示する。
// キューの状態管理と各操作の実処理は hooks/useQueuedPrompts.ts（insertQueuedPrompt() など）が担い、
// このコンポーネントは表示とボタンの有効/無効判定のみを行う。
// 主な呼び出し元: components/ComposerStatusStack.tsx（`<QueuedPromptDisplay {...queued} />`）。

// 【補足】プレビュー表示の最大文字数（タグは表示テキストの長さで数える）。
const MAX_QUEUED_PROMPT_PREVIEW_CHARS = 240;

// 【補足】プレビューを構成する部品。type フィールドで区別する判別可能なユニオン型
// （discriminated union）で、`part.type === 'text'` と比較すると TypeScript が自動的に型を絞り込む
// （Java の sealed interface + instanceof パターンに近い）。
// - text: プレーンテキスト
// - tag: 入力欄のタグ（@ファイル参照などのチップ）。preserveCustomKindLabel は独自種別ラベルを保持するか
type QueuedPromptPreviewPart =
  | { type: 'text'; text: string }
  | {
      type: 'tag';
      tag: WebShellComposerTag;
      preserveCustomKindLabel: boolean;
    };

// 【補足】タグの表示テキスト。value → label → id の順に、空でない最初のものを使う
// （`||` は空文字も偽として扱うので、空白のみの値は次の候補へフォールバックする）。
function getTagDisplayText(tag: WebShellComposerTag): string {
  return tag.value?.trim() || tag.label?.trim() || tag.id;
}

// 【補足】キュー済みプロンプトのテキストをプレビュー部品に分解する。
// 1. inputAnnotations（タグの位置情報）があれば、それに従ってテキストとタグに分割する
// 2. 無ければカスタマイズ用パーサー（ホスト提供の parseUserMessageContent）で解析する
// 3. 解析に失敗したらテキスト全体を 1 つのテキスト部品として返す
function getQueuedPromptParts(
  prompt: QueuedPrompt,
  parser: UserMessageContentParser | undefined,
): QueuedPromptPreviewPart[] {
  if (prompt.inputAnnotations && prompt.inputAnnotations.length > 0) {
    return splitComposerTagContentByAnnotations(
      prompt.text,
      prompt.inputAnnotations,
    ).map((segment) =>
      segment.type === 'text'
        ? segment
        : {
            type: 'tag',
            tag: segment.tag,
            preserveCustomKindLabel: true,
          },
    );
  }

  const parsed = parseUserMessageContentSafely(
    prompt.text,
    parser,
    '[WebShell] failed to parse queued prompt content',
    { requireSourcePreservation: true },
  );
  if (!parsed) return [{ type: 'text', text: prompt.text }];
  return parsed.map((part) =>
    part.type === 'text'
      ? part
      : { type: 'tag', tag: part.tag, preserveCustomKindLabel: false },
  );
}

// 【補足】プレビュー部品を最大文字数に収まるよう切り詰める。
// - テキストは連続空白を 1 つにまとめ、先頭部品なら前方空白を除去。残り文字数を超えたら途中で切る
// - タグは分割できないので、丸ごと収まらなければそこで打ち切る
// - 最後のテキスト部品の末尾空白を除去し、空になれば取り除く
// 戻り値の truncated が true なら、呼び出し側で末尾に "..." を付ける。
function truncateQueuedPromptParts(parts: readonly QueuedPromptPreviewPart[]): {
  parts: QueuedPromptPreviewPart[];
  truncated: boolean;
} {
  const preview: QueuedPromptPreviewPart[] = [];
  let remaining = MAX_QUEUED_PROMPT_PREVIEW_CHARS;
  let truncated = false;

  for (const part of parts) {
    if (part.type === 'tag') {
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const visibleLength = getTagDisplayText(part.tag).length;
      if (visibleLength > remaining) {
        truncated = true;
        break;
      }
      preview.push(part);
      remaining -= visibleLength;
      continue;
    }

    let text = part.text.replace(/\s+/g, ' ');
    if (preview.length === 0) text = text.trimStart();
    if (!text) continue;
    if (text.length > remaining) {
      if (remaining > 0)
        preview.push({ type: 'text', text: text.slice(0, remaining) });
      truncated = true;
      break;
    }
    preview.push({ type: 'text', text });
    remaining -= text.length;
  }

  const last = preview[preview.length - 1];
  if (last?.type === 'text') {
    const text = last.text.trimEnd();
    if (text) last.text = text;
    else preview.pop();
  }
  return { parts: preview, truncated };
}

// 【補足】キュー内の 1 プロンプト。hooks/useQueuedPrompts.ts で生成・更新される。主なフィールド:
// - id: クライアント内の連番 ID。serverPromptId: デーモン側に受理されたときの ID
// - serverState: デーモン側の状態（submitting=送信中、queued=サーバーのキューで待機、running=実行中）
// - midTurnState / midTurnMessageId: 実行中のターンに「途中挿入」したメッセージの状態と ID
// - midTurnFailedAction: 途中挿入メッセージの削除/編集が失敗したときの操作種別
// - isInserting / isEditing / isRemoving: 各操作の処理中フラグ（スピナー表示とボタン無効化に使う）
// - payloadCompleteness: 'summary-only' は本文の要約しか手元に無い（画像等が復元できていない）状態で、編集不可
// - onComplete / onAdmitted: 完了時・デーモン受理時のコールバック
export interface QueuedPrompt {
  submittedPrompt?: string;
  id: number;
  sessionId?: string;
  text: string;
  images?: PromptImage[];
  files?: PromptFile[];
  inputAnnotations?: DaemonInputAnnotation[];
  onComplete?: () => void;
  onAdmitted?: () => void;
  serverPromptId?: string;
  serverState?: 'submitting' | 'queued' | 'running';
  /**
   * The pending-prompts refresh sequence at the moment a submit body bound
   * this row to `serverPromptId`; a bind the sync performed itself leaves it
   * unset. A flight dispatched before that binding may have been served
   * before the daemon admitted the prompt, so its snapshot can omit the row
   * without the row having been removed: the sync's retention filter keeps a
   * row bound at or after that flight's dispatch.
   *
   * 日本語
   * 送信リクエストの本体がこの行を `serverPromptId` に紐づけた時点での、保留プロンプト一覧の
   * リフレッシュ通番。同期処理が自ら紐づけた場合は未設定のままとなる。その紐づけより前に
   * 送り出された取得リクエスト（flight）は、デーモンがプロンプトを受理する前に処理された可能性があるため、
   * その取得結果（スナップショット）には、行が削除されていなくてもその行が含まれないことがある。
   * そこで同期処理の保持フィルタは、その取得リクエストの送出時点以降に紐づけられた行を残す。
   */
  boundAtSeq?: number;
  /**
   * Provenance, not state: the daemon refused this message once with
   * `session_idle`. A row carrying it is confirmed against a pending-prompt
   * snapshot when it is eventually submitted — immediately, or later when a
   * hold lifts and the drain releases it — instead of being echoed on the
   * activity mirror's say-so, which another client's queued prompt can lag.
   *
   * 日本語
   * 状態ではなく「由来」を表す: このメッセージはデーモンから一度 `session_idle` で拒否されたことがある。
   * このフラグを持つ行は、最終的に送信されたとき（即座に、あるいは保留が解除されてキューの
   * 排出処理（drain）が放出したときに）、保留プロンプトのスナップショットと照合して確認される。
   * アクティビティのミラー（状態の写し）の申告だけを根拠にエコー表示するのではない。
   * ミラーは他クライアントのキュー済みプロンプトによって遅れることがあるため。
   */
  resubmittedAfterIdleRejection?: boolean;
  midTurnState?: 'submitting' | 'queued';
  midTurnMessageId?: string;
  midTurnFailedAction?: 'delete' | 'edit';
  isInserting?: boolean;
  isEditing?: boolean;
  isRemoving?: boolean;
  payloadCompleteness?: 'complete' | 'summary-only';
}

// 【補足】キュー一覧コンポーネント本体。Props:
// - prompts: 表示するキュー（readonly 配列。このコンポーネントは変更しない）
// - t: 翻訳関数（ReturnType<typeof getTranslator> で関数の戻り値型を流用）
// - canMutateMidTurn: ターン途中のメッセージを操作（挿入・削除・編集）できるか
// - canInsertMidTurn: 「挿入」（実行中のターンへ割り込ませる）を許可するか
// - canSendMidTurnNow: デーモンが途中挿入待ちメッセージの即時配送に対応しているか
// - onDelete / onInsert / onSendNow / onEdit: 各ボタン押下時に行 ID を渡して呼ぶ
// - onImagePreview / onAttachmentPreview: 添付のプレビューを開く（未指定ならクリック不可）
export function QueuedPromptDisplay({
  prompts,
  t,
  canMutateMidTurn = false,
  canInsertMidTurn = true,
  canSendMidTurnNow = false,
  onDelete,
  onInsert,
  onSendNow,
  onEdit,
  onImagePreview,
  onAttachmentPreview,
}: {
  prompts: readonly QueuedPrompt[];
  t: ReturnType<typeof getTranslator>;
  canMutateMidTurn?: boolean;
  canInsertMidTurn?: boolean;
  /** The daemon can deliver queued mid-turn messages on request. （デーモンが、待機中のターン途中メッセージを要求に応じて配送できる） */
  canSendMidTurnNow?: boolean;
  onDelete: (id: number) => void;
  onInsert: (id: number) => void;
  onSendNow?: (id: number) => void;
  onEdit: (id: number) => void;
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
}) {
  const {
    parseUserMessageContent,
    composerTagIcons,
    renderComposerTag,
    renderComposerTagTooltip,
    onComposerTagClick,
  } = useWebShellCustomization();
  if (prompts.length === 0) return null;
  // 【補足】最新（末尾）のプロンプトが「ローカルでのみ待機中」で、どの操作も処理中でなく、
  // 本文が完全に揃っているときだけ、キュー操作のショートカット案内（queue.footer）をフッターに出す。
  const latestPrompt = prompts[prompts.length - 1];
  const showQueueShortcuts =
    latestPrompt !== undefined &&
    latestPrompt.midTurnState === undefined &&
    latestPrompt.serverState !== 'submitting' &&
    latestPrompt.serverState !== 'running' &&
    !latestPrompt.isEditing &&
    !latestPrompt.isRemoving &&
    !latestPrompt.isInserting &&
    latestPrompt.payloadCompleteness !== 'summary-only';

  // 【補足】各行について、描画前に次を計算する:
  // 1. テキストのプレビュー（分解 → 切り詰め）
  // 2. 安全な画像のみを data URL 化（isSafeImageSrc で検査。flatMap で「不正なら空配列」として除外）
  // 3. 添付件数のラベル（例:「画像 2 件, ファイル 1 件」）
  // 4. 状態フラグ: isBusy=何らかの処理中で操作不可、isMidTurnLocked=途中挿入の送信中または
  //    ID 未確定で操作不可、canInsert=ローカル待機中かつ添付・タグ無しのときのみ「挿入」可能、
  //    canSendNow=途中挿入待ちで ID 確定済みかつデーモン対応時のみ「今すぐ送信」可能
  // 5. 編集・削除ボタンの無効化理由に応じたツールチップ文言
  // 状態ラベルは 削除中 → 編集中 → 挿入中 → 途中挿入待ち → サーバー側キュー済み → 送信中 の優先順で選ぶ。
  // 「挿入」は、スラッシュコマンド（isCommandPrompt）の場合は無効化される。
  return (
    <div className={styles.queuedPrompts} data-web-shell-queued-prompts="">
      {prompts.map((prompt) => {
        const preview = truncateQueuedPromptParts(
          getQueuedPromptParts(prompt, parseUserMessageContent),
        );
        const safeImages = (prompt.images ?? []).flatMap((image, index) => {
          const src = `data:${image.media_type};base64,${image.data}`;
          return isSafeImageSrc(src) ? [{ index, src }] : [];
        });
        const imageCount = safeImages.length;
        const fileCount = prompt.files?.length ?? 0;
        const attachmentLabel = [
          imageCount > 0 ? t('queue.imageCount', { count: imageCount }) : '',
          fileCount > 0 ? t('queue.fileCount', { count: fileCount }) : '',
        ]
          .filter(Boolean)
          .join(', ');
        const isSubmitting = prompt.serverState === 'submitting';
        const isQueued = prompt.serverState === 'queued';
        const isRunning = prompt.serverState === 'running';
        const isMidTurnPending = prompt.midTurnState !== undefined;
        const isMidTurnLocked =
          prompt.midTurnState === 'submitting' ||
          (prompt.midTurnState === 'queued' && !prompt.midTurnMessageId);
        const isSummaryOnly = prompt.payloadCompleteness === 'summary-only';
        const showActions = !isMidTurnPending || canMutateMidTurn;
        const isRemoving = prompt.isRemoving === true;
        const isInserting = prompt.isInserting === true;
        const canInsert =
          canMutateMidTurn &&
          canInsertMidTurn &&
          prompt.serverState === undefined &&
          prompt.serverPromptId === undefined &&
          !isMidTurnPending &&
          imageCount === 0 &&
          fileCount === 0 &&
          (prompt.inputAnnotations?.length ?? 0) === 0;
        const canSendNow =
          canSendMidTurnNow &&
          onSendNow !== undefined &&
          prompt.midTurnState === 'queued' &&
          prompt.midTurnMessageId !== undefined;
        const hasStateSpinner =
          isSubmitting ||
          prompt.midTurnState === 'submitting' ||
          prompt.isEditing === true ||
          isRemoving ||
          isInserting;
        const isBusy =
          isSubmitting ||
          isRunning ||
          isMidTurnLocked ||
          prompt.isEditing === true ||
          isRemoving ||
          isInserting;
        const isEditDisabled = isBusy || isSummaryOnly;
        const isDeleteDisabled =
          isRunning ||
          isMidTurnLocked ||
          prompt.isEditing === true ||
          isRemoving ||
          isInserting;
        let editTitle = t('queue.editTip');
        if (isEditDisabled) {
          editTitle = isSummaryOnly
            ? t('queue.summaryEditDisabled')
            : t('queue.submittingDisabled');
        }
        const deleteTitle = isDeleteDisabled
          ? t('queue.submittingDisabled')
          : t('queue.deleteTip');
        return (
          <div key={prompt.id} className={styles.queuedPrompt}>
            <span className={styles.queuedPromptIcon} aria-hidden="true">
              <span
                className={styles.queuedPromptMaskIcon}
                style={cssUrlVar('--queued-icon-url', queueIconUrl)}
              />
            </span>
            <span className={styles.queuedPromptText}>
              {preview.parts.map((part, index) =>
                part.type === 'text' ? (
                  <Fragment key={index}>{part.text}</Fragment>
                ) : (
                  <ReadonlyComposerTag
                    key={`${part.tag.id}:${index}`}
                    tag={part.tag}
                    composerTagIcons={composerTagIcons}
                    renderComposerTag={renderComposerTag}
                    renderComposerTagTooltip={renderComposerTagTooltip}
                    onComposerTagClick={onComposerTagClick}
                    preserveCustomKindLabel={part.preserveCustomKindLabel}
                  />
                ),
              )}
              {preview.truncated ? '...' : null}
            </span>
            {imageCount > 0 || fileCount > 0 ? (
              <span
                className={styles.queuedPromptImages}
                aria-label={attachmentLabel}
                title={attachmentLabel}
              >
                {safeImages.map(({ index, src }) => {
                  const alt = t('user.uploadedImage', { index: index + 1 });
                  return (
                    <img
                      key={index}
                      className={`${styles.queuedPromptImage}${
                        onImagePreview
                          ? ` ${styles.queuedPromptImageInteractive}`
                          : ''
                      }`}
                      src={src}
                      alt={alt}
                      role={onImagePreview ? 'button' : undefined}
                      tabIndex={onImagePreview ? 0 : undefined}
                      onClick={
                        onImagePreview
                          ? () => onImagePreview(src, alt)
                          : undefined
                      }
                      onKeyDown={
                        onImagePreview
                          ? (event) => {
                              if (event.key !== 'Enter' && event.key !== ' ')
                                return;
                              event.preventDefault();
                              onImagePreview(src, alt);
                            }
                          : undefined
                      }
                    />
                  );
                })}
                {prompt.files?.map((file, index) => {
                  const previewable = Boolean(
                    onAttachmentPreview &&
                      (file.data !== undefined ||
                        file.text !== undefined ||
                        file.attachmentId),
                  );
                  return (
                    <button
                      key={`${file.name}-${index}`}
                      type="button"
                      className={styles.queuedPromptFile}
                      disabled={!previewable}
                      title={file.name}
                      onClick={() =>
                        onAttachmentPreview?.({
                          name: file.name,
                          mimeType: file.media_type,
                          ...(file.data !== undefined
                            ? { data: file.data }
                            : {}),
                          ...(file.text !== undefined
                            ? { text: file.text }
                            : {}),
                          ...(file.attachmentId
                            ? { attachmentId: file.attachmentId }
                            : {}),
                        })
                      }
                    >
                      <FileTypeIcon
                        name={file.name}
                        mimeType={file.media_type}
                        size={14}
                        aria-hidden="true"
                      />
                      <span>{file.name}</span>
                    </button>
                  );
                })}
              </span>
            ) : null}
            {isSubmitting ||
            isQueued ||
            isMidTurnPending ||
            prompt.isEditing ||
            isRemoving ||
            isInserting ? (
              <span
                className={`${styles.queuedPromptState}${
                  hasStateSpinner ? ` ${styles.queuedPromptStateLoading}` : ''
                }`}
                role="status"
              >
                {hasStateSpinner && (
                  <span className={styles.queuedPromptSpinner} />
                )}
                <span className={styles.queuedPromptStateLabel}>
                  {isRemoving
                    ? t('queue.removing')
                    : prompt.isEditing
                      ? t('queue.editing')
                      : isInserting
                        ? t('queue.inserting')
                        : isMidTurnPending
                          ? t('queue.midTurnQueued')
                          : isQueued
                            ? t('queue.serverQueued')
                            : t('queue.submitting')}
                </span>
              </span>
            ) : null}
            <span className={styles.queuedPromptActions}>
              {showActions ? (
                <>
                  {canInsert && (
                    <button
                      type="button"
                      className={styles.queuedPromptAction}
                      onClick={() => onInsert(prompt.id)}
                      disabled={isBusy || isCommandPrompt(prompt.text)}
                      aria-label={t('queue.insert')}
                      title={
                        isCommandPrompt(prompt.text)
                          ? t('queue.insertCommandDisabled')
                          : isBusy
                            ? t('queue.submittingDisabled')
                            : t('queue.insertTip')
                      }
                    >
                      <span
                        className={styles.queuedPromptActionIcon}
                        style={cssUrlVar('--queued-icon-url', insertIconUrl)}
                        aria-hidden="true"
                      />
                      {t('queue.insert')}
                    </button>
                  )}
                  {canSendNow && (
                    <button
                      type="button"
                      className={styles.queuedPromptAction}
                      onClick={() => onSendNow?.(prompt.id)}
                      disabled={isBusy}
                      aria-label={t('queue.sendNow')}
                      title={
                        isBusy
                          ? t('queue.submittingDisabled')
                          : t('queue.sendNowTip')
                      }
                    >
                      <span
                        className={styles.queuedPromptActionIcon}
                        style={cssUrlVar('--queued-icon-url', sendNowIconUrl)}
                        aria-hidden="true"
                      />
                      {t('queue.sendNow')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.queuedPromptAction}
                    onClick={() => onDelete(prompt.id)}
                    disabled={isDeleteDisabled}
                    aria-label={t('queue.delete')}
                    title={deleteTitle}
                  >
                    <span
                      className={styles.queuedPromptActionIcon}
                      style={cssUrlVar('--queued-icon-url', deleteIconUrl)}
                      aria-hidden="true"
                    />
                  </button>
                  <button
                    type="button"
                    className={styles.queuedPromptAction}
                    onClick={() => onEdit(prompt.id)}
                    disabled={isEditDisabled}
                    aria-label={t('queue.edit')}
                    title={editTitle}
                  >
                    <span
                      className={styles.queuedPromptActionIcon}
                      style={cssUrlVar('--queued-icon-url', editIconUrl)}
                      aria-hidden="true"
                    />
                  </button>
                </>
              ) : null}
            </span>
          </div>
        );
      })}
      {showQueueShortcuts ? (
        <div className={styles.queuedHint}>{t('queue.footer')}</div>
      ) : null}
    </div>
  );
}

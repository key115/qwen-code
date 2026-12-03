/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collectGitContext,
  takeSystemContextPrefetch,
} from '../../context/system-context.js';
import type { Message } from '../../protocol/transcript/message.js';
import { getCwd, runWithShellSession } from '../../utils/Shell.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  SessionContextAttachment,
  isSessionContextMessage,
  SESSION_CONTEXT_FIELDS,
  sessionContextSchema,
  type SessionContext,
  type SessionContextInput,
  type SessionContextReason,
} from '../models/session-context-attachment.js';
import type { AttachmentToolUseContext } from '../types.js';

// 【補足】このファイルの役割:
// - セッション文脈（ユーザーのメールアドレス、紐づくプロジェクト、Git の状態、Perforce モード）を
//   session_context 添付としてモデルに伝える。
// - 呼び出し元は event-bus/llm/request-preparation.ts（LLM リクエストの準備処理）。
//   ほかの添付ジェネレーターと違い、get-attachments.ts の getAttachments() からは呼ばれない。
// - 基準は会話履歴に残っている直近の session_context 添付（findLast で探す）。
//   変化がなければ何も出さず、変化があれば changed=true と理由（reason）付きで出す。
// - Git の状態は「保持されている会話の開始時点」を表すものとして一度だけ集め、以後は使い回す。

/**
 * Git describes the start of the retained conversation, not each tool round.
 * Only missing/unreadable history triggers Git collection. Other context fields
 * are compared with the last announcement. Empty contexts are baselines too.
 *
 * 日本語
 * Git 情報は、ツール実行のラウンドごとではなく「保持されている会話の開始時点」を表す。
 * 履歴に告知が無い・読めない場合だけ Git の収集を行う。その他の文脈フィールドは
 * 直近の告知と比較する。空の文脈も基準（baseline）として扱う。
 *
 * 【補足】処理手順:
 *   1. サブエージェントでなければ、起動時に先読み（prefetch）された Git 情報を取り出す（取り出し＝消費）。
 *   2. 履歴から直近の session_context を zod で検証して previous とする。
 *      補助的なリクエスト（isAuxiliary）で previous があれば何もしない。
 *   3. 新しい文脈は options.sessionContext（権威あるスナップショット）か、なければ previous を引き継ぐ。
 *   4. gitStatus は previous のものを維持し、previous が無いときだけ（prefetch か collectGitContext で）集める。
 *   5. 全フィールドが previous と同じなら []、そうでなければ添付を 1 件返す。
 */
export async function getSessionContextAttachments(
  ctx: AttachmentToolUseContext,
  messages: readonly Message[],
  options: {
    sessionId: string;
    isSubagent?: boolean;
    omitGitStatus?: boolean;
    /** Authoritative non-Git snapshot. Omission preserves inherited values. （Git 以外の項目についての権威あるスナップショット。省略すると引き継いだ値を維持する） */
    sessionContext?: SessionContextInput;
    reason?: SessionContextReason;
    /** Utility requests reuse an existing announcement without updating it. （補助的なリクエストは、既存の告知を更新せずにそのまま再利用する） */
    isAuxiliary?: boolean;
    signal?: AbortSignal;
  },
): Promise<SessionContextAttachment[]> {
  if (!ctx.config) return [];
  const cwd = runWithShellSession(ctx.config, getCwd);
  // Consume even on resume: a startup prefetch must not survive until a later
  // compaction and masquerade as the freshly collected post-compact state.
  // resume 時でも消費する: 起動時の先読み結果が後の圧縮まで残り、圧縮後に新しく
  // 集めた状態のふりをしてしまってはならないため。
  const prefetch = options.isSubagent
    ? undefined
    : takeSystemContextPrefetch(options.sessionId, cwd);
  const parsedPrevious = sessionContextSchema.safeParse(
    messages.findLast(isSessionContextMessage)?.attachment.context,
  );
  const previous = parsedPrevious.success ? parsedPrevious.data : undefined;
  if (previous && options.isAuxiliary) return [];
  const { gitStatus: retainedGit, ...retainedContext } = previous ?? {};
  const context: SessionContext = sessionContextSchema.parse(
    options.sessionContext?.context ?? retainedContext,
  );
  delete context.gitStatus;
  // Never let a context refresh or omission policy replace retained Git.
  // 文脈の更新や省略ポリシーによって、保持済みの Git 情報が置き換えられることは決してないようにする。
  // 【補足】`const { gitStatus: retainedGit, ...retainedContext } = ...` は分割代入（destructuring）で、
  // gitStatus を別名 retainedGit で取り出し、残りのプロパティを retainedContext にまとめている。
  if (previous) {
    if (retainedGit !== undefined) context.gitStatus = retainedGit;
  } else if (!options.omitGitStatus) {
    try {
      const { gitStatus } = await (prefetch ??
        collectGitContext(cwd, options.signal));
      if (gitStatus !== undefined) context.gitStatus = gitStatus;
    } catch (error) {
      // 【補足】中断（AbortSignal）による失敗なら例外を投げ直し、それ以外の Git 収集失敗は警告ログだけ残して続行する。
      options.signal?.throwIfAborted();
      runLogger.warn('[SessionContext] Failed to collect Git context:', error);
    }
  }
  if (
    previous &&
    SESSION_CONTEXT_FIELDS.every((field) => previous[field] === context[field])
  )
    return [];
  return [
    new SessionContextAttachment({
      type: 'session_context',
      context,
      ...(previous && {
        changed: true,
        reason:
          options.sessionContext?.reason ?? options.reason ?? 'session_start',
      }),
    }),
  ];
}

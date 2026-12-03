/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ターン途中（mid-turn）メッセージ」の重複除去。
// エージェントが応答を生成している最中にユーザーが追加で送ったメッセージは、ローカルの
// 待ち行列（キュー）に表示されつつデーモンへ送られ、ツール呼び出しの区切りで会話へ注入（inject）される。
// 注入されたことが SSE イベントで届いたら、ローカルキューの対応する行を消さないと二重表示になる。
// hooks/useQueuedPrompts.ts がその照合処理としてここの removeInjectedFromQueue() を呼ぶ。

// 【補足】ローカルキューの 1 行。midTurnState は 'submitting'（デーモンへ送信中）/'queued'
// （デーモンが受理済み）で、undefined は通常のキュー（次ターンで送る）に戻ったことを示す。
// midTurnMessageId は受理時にデーモンが採番（または送信時にクライアントが生成）した照合用 ID。
export interface MidTurnQueueItem {
  text: string;
  images?: unknown[];
  files?: unknown[];
  midTurnState?: 'submitting' | 'queued';
  midTurnMessageId?: string;
  isInserting?: boolean;
}

// 【補足】デーモンから届く「注入済み」通知 1 回分。messages と messageIds は同じ添字で対応する
// （古いデーモンは messageIds を送らない）。
export interface MidTurnInjectedBatch {
  sessionId: string;
  messages: readonly string[];
  messageIds?: readonly string[];
  /** Trusted client id that queued the messages (from the SSE envelope). （メッセージをキューに入れたクライアントの ID。SSE のエンベロープ由来なので信頼できる値） */
  originatorClientId?: string;
}

/**
 * Reconcile injected mid-turn messages against the local pending queue: remove
 * the entry matching each injected message for `sessionId`, across ALL `batches`
 * (a multi-batch turn drains once per tool batch, so the consumer must process
 * every accumulated batch, not just the latest).
 *
 * Each injected message is matched in two passes. The first pass is a strict
 * `midTurnMessageId` match (the daemon mints an id at admission and echoes it on
 * injection); it wins regardless of array position, so two same-text sends can't
 * steal each other's removal when their admission responses arrive out of order.
 * Image rows are only matched here — the id proves the daemon owns them, while
 * a text comparison can't verify their attachments. File rows are never
 * matched — files are not pushed mid-turn, so they stay queued for the next
 * turn. Only when no id match exists does the second pass fall back to the
 * first text-only entry with matching text — any mid-turn row when the batch
 * carries no ids (older daemon), or a still-`submitting` row that hasn't
 * received its id yet. Matching stays count-based — one removal per injected
 * message — so a queue that holds the same text twice loses one entry per
 * matching injection. An entry that already fell back to the ordinary path
 * (`midTurnState === undefined`) is never matched.
 *
 * Text fallback skips batches from another originator so coincidentally equal
 * messages are not removed. In strict-id mode, an exact id still wins because
 * a refreshed client can adopt a session-wide daemon-owned row.
 *
 * Returns a NEW array when something was removed, or `null` when nothing matched
 * (so the caller can skip a redundant state update). `strictMessageIds`
 * disables the submitting-row text fallback for daemons that accept the
 * client-generated ids used by reconciliation; older daemons still need the
 * fallback because they mint their id after the request arrives.
 *
 * 日本語
 * 注入されたターン途中メッセージを、ローカルの保留キューと突き合わせる。`sessionId` の注入
 * メッセージそれぞれについて、一致するエントリを `batches` の「全部」にわたって取り除く
 * （複数バッチのターンではツールのバッチごとに 1 回ずつ吐き出されるので、利用側は最新だけでなく
 * 溜まったバッチをすべて処理しなければならない）。
 *
 * 各注入メッセージは 2 段階で照合する。第 1 段階は `midTurnMessageId` の厳密一致
 * （デーモンが受付時に ID を採番し、注入時にそれを返す）。これは配列上の位置に関係なく優先されるので、
 * 同じ文面を 2 回送って受付応答が逆順に届いても、互いの削除を横取りしない。
 * 画像付きの行はこの段階でしか照合しない。ID はデーモンがその行を所有している証明になるが、
 * 文面比較では添付まで検証できないからである。ファイル付きの行は決して照合しない。
 * ファイルはターン途中には送られないので、次のターンまでキューに残る。
 * ID 一致が無いときだけ、第 2 段階として文面が一致する最初の「テキストのみ」のエントリに
 * フォールバックする。対象は、バッチに ID が無い場合（古いデーモン）はターン途中の任意の行、
 * そうでなければまだ ID を受け取っていない `submitting` 状態の行。照合は件数ベース
 * （注入 1 件につき削除 1 件）なので、同じ文面が 2 件あるキューは、一致する注入ごとに 1 件ずつ減る。
 * 既に通常経路に戻ったエントリ（`midTurnState === undefined`）は決して照合しない。
 *
 * 文面フォールバックは、別の送信元（originator）からのバッチを飛ばす。偶然同じ文面のメッセージを
 * 消さないため。厳密 ID モードでは、ページを再読み込みしたクライアントがセッション全体の
 * デーモン所有行を引き継げるため、完全な ID 一致は送信元が違っても有効とする。
 *
 * 何かを削除した場合は「新しい」配列を、何も一致しなければ `null` を返す（呼び出し側が無駄な
 * state 更新を省けるように）。`strictMessageIds` は、照合用にクライアント生成 ID を受け付ける
 * デーモン向けに、submitting 行の文面フォールバックを無効にする。古いデーモンはリクエスト到着後に
 * ID を採番するので、引き続きフォールバックが必要になる。
 *
 * 【補足】具体例: キューに [A(id=1,queued), A(submitting, id 未取得)] があり、バッチが
 * messages=["A"], messageIds=["1"] なら第 1 段階で先頭行が消え、2 行目は残る。
 * `<T extends MidTurnQueueItem>` はジェネリクスの上限境界（Java の <T extends X> と同じ）で、
 * 呼び出し側の具体的な行型をそのまま返り値の型として保てる。
 */
export function removeInjectedFromQueue<T extends MidTurnQueueItem>(
  prompts: readonly T[],
  batches: readonly MidTurnInjectedBatch[],
  sessionId: string,
  clientId?: string,
  strictMessageIds = false,
): T[] | null {
  // 【補足】入力配列は変更せずコピーを操作する（React の state はイミュータブルに扱うため）。
  const remaining = [...prompts];
  const isTextOnly = (prompt: T) =>
    (!prompt.images || prompt.images.length === 0) &&
    (!prompt.files || prompt.files.length === 0);
  const hasNoFiles = (prompt: T) => !prompt.files || prompt.files.length === 0;
  let changed = false;
  for (const batch of batches) {
    if (batch.sessionId !== sessionId) continue;
    const originatorMatches =
      batch.originatorClientId === undefined ||
      batch.originatorClientId === clientId;
    // 【補足】送信元が不明（undefined）または自分なら originatorMatches。別クライアント発の
    // バッチは、厳密 ID モードでなければ丸ごと無視する（ID 一致でも消さない）。
    if (!originatorMatches && !strictMessageIds) continue;
    for (const [messageIndex, message] of batch.messages.entries()) {
      const messageId = batch.messageIds?.[messageIndex];
      // A strict id match wins regardless of position — and is the only pass
      // that may remove image rows; file rows are never matched because files
      // are not pushed mid-turn. The text fallback below only runs for rows
      // the id can't reach (no ids in the batch, or a row still awaiting its
      // admission id).
      //
      // 日本語
      // 厳密な ID 一致は位置に関係なく優先され、画像付きの行を削除してよい唯一の段階でもある。
      // ファイルはターン途中に送られないので、ファイル付きの行は決して照合しない。下の文面
      // フォールバックは、ID では届かない行（バッチに ID が無い、または受付 ID をまだ待っている行）
      // に対してだけ動く。
      let index =
        messageId !== undefined
          ? remaining.findIndex(
              (prompt) =>
                (prompt.midTurnState !== undefined || prompt.isInserting) &&
                prompt.midTurnMessageId === messageId &&
                hasNoFiles(prompt),
            )
          : -1;
      // 【補足】文面フォールバック。条件は「ターン途中の行」かつ「バッチに ID が無い、または
      // （submitting/挿入中の行で、かつ厳密モードでないか行がまだ ID を持たない）」かつ
      // 「文面一致」かつ「画像もファイルも無い」。
      if (index < 0 && originatorMatches) {
        index = remaining.findIndex(
          (prompt) =>
            (prompt.midTurnState !== undefined || prompt.isInserting) &&
            (messageId === undefined ||
              ((prompt.midTurnState === 'submitting' || prompt.isInserting) &&
                (!strictMessageIds ||
                  prompt.midTurnMessageId === undefined))) &&
            prompt.text === message &&
            isTextOnly(prompt),
        );
      }
      if (index >= 0) {
        remaining.splice(index, 1);
        changed = true;
      }
    }
  }
  return changed ? remaining : null;
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）の「プロンプト終端台帳（prompt terminal ledger）」の serve 層部分。
// 台帳はセッションごとの追記専用ファイルで、各プロンプトの受付（in_flight）と終端（completed / interrupted 等）を記録する。
// - createPromptLedgerSink(): ACP ブリッジに渡す書き込み口（PromptLedgerSink）を作る
// - reconcileDanglingPromptTerminals(): デーモンが落ちて終端が書かれなかったプロンプトを、トランスクリプト
//   （会話記録）から推定して後付けで終端を記録する（確信できなければ何もしない＝フェイルクローズ）
// - readRecentPromptTerminals()/withPromptTerminals(): セッション読み込み応答に直近の終端を添える
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（シンク生成）、
// packages/cli/src/serve/server/session-restore.ts（POST /session/:id/load での照合と応答生成）。
// 設計: docs/design/2026-08-19-prompt-terminal-ledger-design.md
import type { Content } from '@google/genai';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import {
  buildSessionHistoryFromConversation,
  detectTurnInterruption,
  effectiveHistoryEnd,
  SessionService,
  TURN_INTERRUPTION_HISTORY_TAIL_COUNT,
  type ChatRecord,
  type ResumedSessionData,
  type SlashCommandRecordPayload,
} from '@qwen-code/qwen-code-core';
import {
  appendPromptLedgerRecord,
  danglingInFlightPromptIds,
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecords,
  recentPromptTerminalRecords,
  type PromptLedgerInFlightRecord,
  type PromptLedgerRecord,
  type PromptLedgerTerminalRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import type { PromptLedgerSink } from '@qwen-code/acp-bridge/bridgeOptions';
import type { BridgeRestoredSession } from '@qwen-code/acp-bridge/bridgeTypes';

/**
 * Serve-layer assembly of the bridge's ledger sink: the bridge only calls
 * `appendSync`, and this module owns the path layout via `SessionService`
 * (the ledger lives beside the transcript in the session storage dir).
 *
 * 日本語
 * ブリッジ用の台帳シンクを serve 層で組み立てる。ブリッジは `appendSync` を呼ぶだけで、ファイルの
 * 配置はこのモジュールが `SessionService` を通じて決める（台帳はセッション保存ディレクトリ内で
 * トランスクリプトの隣に置かれる）。
 * 【補足】transcriptTailUuid() は受付時点のトランスクリプト末尾レコードの uuid（ディスパッチマーカー）を返し、
 * ブリッジはこれを in_flight レコードの tailUuid として記録する。後の照合で「受付後に書かれたか」の判定に使う。
 */
export function createPromptLedgerSink(
  workspaceCwd: string,
  sessionRuntimeBaseDir: string,
): PromptLedgerSink {
  const sessionService = new SessionService(workspaceCwd, {
    runtimeBaseDir: sessionRuntimeBaseDir,
  });
  return {
    appendSync(sessionId, record) {
      appendPromptLedgerRecord(
        sessionService.getPromptLedgerPath(sessionId),
        record,
      );
    },
    transcriptTailUuid(sessionId) {
      return readTranscriptTailUuid(
        sessionService.getSessionTranscriptPath(sessionId),
      );
    },
  };
}

/**
 * Byte window for the dispatch-marker read: only the trailing record
 * matters, so the hot admission path never reads (or JSON-parses) a whole
 * multi-megabyte transcript. A final record larger than the window (or a
 * torn tail) simply yields no marker — admission and reconciliation both
 * degrade to the marker-less evidence chain.
 *
 * 日本語
 * ディスパッチマーカー読み取り用のバイト幅。必要なのは末尾のレコードだけなので、受付時のホットパスが
 * 数 MB のトランスクリプト全体を読んだり JSON 解析したりすることはない。最終レコードがこの幅より大きい
 * （または末尾が途中で切れている）場合は単にマーカーなしとなり、受付も照合もマーカーなしの証拠チェーンに
 * 縮退する。
 */
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

/**
 * Uuid of the transcript's last record, or `undefined` without readable
 * evidence (missing file, empty file, torn/corrupt tail). Best-effort by
 * contract: any failure maps to "no marker", never to an admission error.
 *
 * 日本語
 * トランスクリプトの最終レコードの uuid。読める証拠が無い場合（ファイルなし、空ファイル、末尾の破損や途中切れ）
 * は `undefined`。契約としてベストエフォートであり、どんな失敗も「マーカーなし」に対応させ、受付エラーにはしない。
 * 【補足】ファイル末尾の最大 64KiB だけを同期 I/O で読み、改行区切り（JSONL）の最後の空でない行を JSON 解析する。
 */
export function readTranscriptTailUuid(
  transcriptPath: string,
): string | undefined {
  let contents: string;
  try {
    const size = statSync(transcriptPath).size;
    if (size === 0) return undefined;
    const windowBytes = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(windowBytes);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buffer, 0, windowBytes, size - windowBytes);
    } finally {
      closeSync(fd);
    }
    contents = buffer.toString('utf8');
  } catch {
    return undefined;
  }
  const lines = contents.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined || line.length === 0) continue;
    try {
      const uuid = (JSON.parse(line) as { uuid?: unknown }).uuid;
      return typeof uuid === 'string' && uuid.length > 0 ? uuid : undefined;
    } catch {
      return undefined; // Torn or corrupt final line: no reliable marker. （最終行が途中切れか破損: 信頼できるマーカーなし）
    }
  }
  return undefined;
}

/**
 * Close the loop for prompts left `in_flight` by a daemon that died before
 * publishing (and persisting) their terminal. Called on the cold
 * `POST /session/:id/load` path after `bridge.loadSession` returned:
 *
 * - dangling detection on the ledger (a prompt with `in_flight` and no
 *   terminal);
 * - `detectTurnInterruption` on the transcript tail decides the outcome;
 * - the verdict is appended back to the ledger so the response (and every
 *   later load) sees it.
 *
 * Attribution is guarded four ways (each mirrors a concrete wrong-terminal
 * probe; see the design doc): the dispatch marker (when admission recorded
 * the transcript tail uuid, the target must have written a visible record
 * beyond it — an identity check immune to clock skew), the temporal
 * evidence measured on the same projection the verdict uses, a compression
 * checkpoint after the target's admission voiding the evidence chain, and
 * under FIFO admission the visible tail being strictly newer than every
 * other prompt's settled terminal (a same-millisecond tail, and any tail
 * behind a `prompt_deadline_exceeded` terminal whose wedged turn may still
 * be writing, cannot be attributed).
 *
 * Fail-closed invariant: when the outcome cannot be attributed with
 * confidence, nothing is appended and the prompt stays "unknown" — a
 * wrong terminal is never synthesized.
 *
 * 日本語
 * 終端を公開（および永続化）する前に死んだデーモンによって `in_flight` のまま残されたプロンプトの
 * ループを閉じる。`bridge.loadSession` が戻った後、コールドな `POST /session/:id/load` 経路から呼ばれる:
 *
 * - 台帳上で宙に浮いた（dangling）ものを検出する（`in_flight` があり終端がないプロンプト）。
 * - トランスクリプト末尾に対する `detectTurnInterruption` が結果を決める。
 * - 判定結果を台帳に追記し、今回の応答（と以後のすべての読み込み）がそれを参照できるようにする。
 *
 * 帰属（その結果が本当に対象プロンプトのものか）は 4 つの方法で守られている（それぞれ、誤った終端を生む
 * 具体的な検証ケースに対応する。設計ドキュメント参照）:
 * ディスパッチマーカー（受付時にトランスクリプト末尾の uuid を記録していれば、対象はそれより後に可視レコードを
 * 書いていなければならない。時計のずれに影響されない同一性チェック）、判定と同じ射影（projection）上で測った
 * 時間的証拠、対象の受付後に圧縮チェックポイントがあれば証拠チェーンを無効にすること、そして FIFO 受付の下では
 * 可視の末尾が他のどのプロンプトの確定済み終端よりも厳密に新しいこと（同一ミリ秒の末尾や、固まったターンが
 * まだ書き込んでいるかもしれない `prompt_deadline_exceeded` 終端より後ろの末尾は帰属できない）。
 *
 * フェイルクローズの不変条件: 結果を確信をもって帰属できない場合は何も追記せず、プロンプトは
 * 「unknown」のままとする。誤った終端を合成することは決してない。
 *
 * 【補足】処理の全体像:
 * 1. 台帳を読み、宙に浮いたプロンプトがちょうど 1 件で、それが最後の未確定 in_flight であることを確認する。
 * 2. トランスクリプトを読み込み、マーカー証拠・時間的証拠・圧縮・ローカルスラッシュコマンド完了を調べる。
 * 3. FIFO 証拠（他プロンプトの終端より新しいか）を確認する。
 * 4. API 履歴の末尾を切り出して中断判定（detectTurnInterruption + ID なし functionCall ガード）を行う。
 * 5. 完了判定は provenance（書き手の由来）に基づくガードで裏付けが取れる場合のみ許可する。
 * 6. TOCTOU 対策として台帳を再読込し、件数が変わっていなければ interrupted/daemon_lost か
 *    completed/reconstructed_from_transcript の終端を追記する。
 */
export async function reconcileDanglingPromptTerminals(
  sessionService: SessionService,
  sessionId: string,
): Promise<void> {
  const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
  let records: PromptLedgerRecord[];
  try {
    records = readPromptLedgerRecords(ledgerPath);
  } catch {
    return; // Unreadable ledger: no evidence, fail-closed. （台帳が読めない: 証拠なしなのでフェイルクローズ）
  }
  const snapshotLength = records.length;
  const dangling = danglingInFlightPromptIds(records);
  if (dangling.length === 0) return;
  // Fail closed on multiple dangling prompts. Under FIFO admission the
  // visible transcript tail belongs to the OLDEST running prompt, but with
  // several prompts dangling the tail's owner cannot be verified (the
  // queued ones never wrote a turn): synthesizing a terminal for any of
  // them — including the newest — could attribute an earlier prompt's turn
  // to the wrong id. They all stay `unknown`
  // (see docs/design/2026-08-19-prompt-terminal-ledger-design.md).
  //
  // 日本語
  // 宙に浮いたプロンプトが複数ある場合はフェイルクローズする。FIFO 受付の下では、可視のトランスクリプト末尾は
  // 実行中だった「最も古い」プロンプトのものだが、複数が宙に浮いていると末尾の持ち主を検証できない
  // （キュー待ちのものはターンを一切書いていない）。そのどれか（最新のものを含む）に終端を合成すると、
  // 先行プロンプトのターンを誤った ID に帰属させかねない。すべて `unknown` のままにする
  // （docs/design/2026-08-19-prompt-terminal-ledger-design.md 参照）。
  if (dangling.length > 1) return;
  const target = dangling[0];
  if (target === undefined) return;
  // Attribution guard: skip the in_flight records of prompts that settled
  // (a terminal record exists for them) and require the last remaining
  // in_flight record to be target's own admission. In `[A if, B if,
  // B cancelled]` (B queued then cancelled while A still ran) the tail
  // belongs to A even though B's in_flight is the later record — the naive
  // "last in_flight must match target" guard wrongly vetoed A with B's
  // settled in_flight.
  //
  // 日本語
  // 帰属ガード: 確定済み（終端レコードが存在する）プロンプトの in_flight レコードを飛ばし、残った最後の
  // in_flight レコードが対象自身の受付であることを要求する。`[A if, B if, B cancelled]`（A の実行中に B が
  // キューに入り、その後キャンセルされた）では、B の in_flight の方が後のレコードでも末尾は A のものである。
  // 素朴な「最後の in_flight が対象と一致すること」というガードでは、B の確定済み in_flight によって
  // A を誤って拒否していた。
  const settledPromptIds = new Set(
    records.filter(isPromptLedgerTerminalRecord).map((r) => r.promptId),
  );
  let targetAdmission: PromptLedgerInFlightRecord | undefined;
  for (const record of records) {
    if (
      !isPromptLedgerTerminalRecord(record) &&
      !settledPromptIds.has(record.promptId)
    ) {
      targetAdmission = record;
    }
  }
  if (targetAdmission === undefined || targetAdmission.promptId !== target) {
    return;
  }
  let resumed: ResumedSessionData | undefined;
  try {
    resumed = await sessionService.loadSession(sessionId);
  } catch {
    return; // Degraded transcript: fail-closed. （トランスクリプトが劣化している: フェイルクローズ）
  }
  if (resumed === undefined) return;
  const messages = resumed.conversation.messages;
  // Dispatch marker evidence: when admission recorded the transcript tail
  // uuid, the target's turn must have written at least one visible record
  // beyond it (the transcript is append-only, so anything after the marker
  // postdates admission). This is an identity/ordering check immune to
  // clock skew; a marker missing from the projection, or present with no
  // visible write after it, fails closed.
  //
  // 日本語
  // ディスパッチマーカーの証拠: 受付時にトランスクリプト末尾の uuid を記録していた場合、対象のターンは
  // それより後に少なくとも 1 つの可視レコードを書いていなければならない（トランスクリプトは追記専用なので、
  // マーカー以降のものはすべて受付より後）。これは時計のずれに影響されない同一性/順序のチェックである。
  // 射影の中にマーカーが見つからない場合や、マーカーの後に可視の書き込みが無い場合はフェイルクローズする。
  const admissionMarker = targetAdmission.tailUuid;
  let markerIndex = -1;
  if (admissionMarker !== undefined) {
    markerIndex = messages.findIndex(
      (record) => record.uuid === admissionMarker,
    );
    let wroteAfterMarker = false;
    for (let i = markerIndex + 1; i < messages.length; i++) {
      const record = messages[i];
      if (record === undefined || record.type === 'system') continue;
      if (!record.message || record.subtype === 'realtime_message') continue;
      wroteAfterMarker = true;
      break;
    }
    if (markerIndex < 0 || !wroteAfterMarker) return;
  }
  // Projection-consistent temporal evidence: only records that actually
  // enter the api history the verdict runs on can prove the target's turn
  // wrote anything. System records (ui_telemetry, custom_title, ...) stay
  // outside the projection, and a compression candidate replaces it wholesale
  // (mirrors SessionApiHistoryAccumulator, packages/core). Measuring the
  // last write on the raw stream instead would let evidence that the
  // verdict never sees pass the guard.
  //
  // 日本語
  // 射影と整合した時間的証拠: 対象のターンが何かを書いたと証明できるのは、判定が対象とする API 履歴に実際に
  // 入るレコードだけである。システムレコード（ui_telemetry、custom_title など）は射影の外にあり、圧縮候補は
  // 射影を丸ごと置き換える（packages/core の SessionApiHistoryAccumulator と同じ扱い）。生のストリーム上で
  // 最後の書き込みを測ると、判定からは見えない証拠でガードを通過させてしまう。
  let lastVisibleWriteMs = NaN;
  let lastVisibleNonSystem: ChatRecord | undefined;
  let compressedAfterAdmission = false;
  let localCommandCompleted = false;
  // Marker-bearing admissions order by position: anything past the marker
  // postdates admission, so a backward clock step cannot hide a
  // post-admission write. Marker-less admissions fall back to the wall clock.
  // マーカー付きの受付は位置で順序付ける。マーカー以降はすべて受付より後なので、時計が逆戻りしても
  // 受付後の書き込みを隠せない。マーカーなしの受付は実時間（wall clock）による比較にフォールバックする。
  const admissionAt = targetAdmission.at;
  const isAfterAdmission = (idx: number, writeMs: number): boolean =>
    admissionMarker !== undefined
      ? idx > markerIndex
      : Number.isFinite(writeMs) && writeMs >= admissionAt;
  for (let idx = 0; idx < messages.length; idx++) {
    const record = messages[idx];
    const writeMs = Date.parse(record.timestamp);
    if (record.type === 'system') {
      if (isCompressionResetRecord(record)) {
        if (isAfterAdmission(idx, writeMs)) compressedAfterAdmission = true;
      } else if (
        !localCommandCompleted &&
        isAfterAdmission(idx, writeMs) &&
        isLocalSlashCommandResult(record, lastVisibleNonSystem)
      ) {
        // A LOCALLY handled slash command (`/help`, `/docs`, `/export md`, ...)
        // completes without ever reaching the model: `Session.prompt()` records
        // the prompt as an ordinary user message, the command writes a
        // `system` / `slash_command` `phase: 'result'` record, and
        // `SessionApiHistoryAccumulator` pops the user entry back out of the
        // projection (session-api-history.test.ts asserts the projection is
        // `[]` for exactly these commands). The verdict below therefore reads
        // `none` while the last visible non-system write is still
        // `type: 'user'` — the result record is the only completion evidence
        // this shape has, so recognise it here instead of leaving the promptId
        // permanently `unknown` (the ledger is append-only and
        // `settledPromptIds` filters it, so nothing would ever resolve it).
        //
        // 日本語
        // ローカルで処理されるスラッシュコマンド（`/help`、`/docs`、`/export md` など）はモデルに一切届かずに
        // 完了する。`Session.prompt()` はプロンプトを通常のユーザーメッセージとして記録し、コマンドは
        // `system` / `slash_command` の `phase: 'result'` レコードを書き、`SessionApiHistoryAccumulator` は
        // そのユーザーエントリを射影から取り除く（session-api-history.test.ts は、まさにこれらのコマンドで
        // 射影が `[]` になることを検証している）。そのため下の判定は `none` となる一方、最後の可視の非システム
        // 書き込みは `type: 'user'` のままである。この形で完了を示す証拠は result レコードだけなので、
        // promptId を永久に `unknown` のままにするのではなくここで認識する（台帳は追記専用で、
        // `settledPromptIds` がそれを除外するため、ほかに解決する手段がない）。
        localCommandCompleted = true;
      }
      continue;
    }
    if (!record.message || record.subtype === 'realtime_message') continue;
    // Entering the projection is necessary but not sufficient: the record also
    // has to be the target turn's OWN write. A system-injected background
    // notification is not — `createNotificationRecord`
    // (packages/core/src/services/chatRecordingService.ts) stamps
    // `provenance: 'system'` on a user-role record the daemon persists BEFORE
    // the automatic turn runs, and it does enter the projection. Counting one
    // as evidence lets a notification-only post-admission tail pass
    // attribution for a prompt that never dispatched, and what the classifier
    // then sees is whatever the PREVIOUS turn left behind once the
    // notification is trimmed: a dangling `functionCall` there upgrades the
    // verdict, so a wrong `interrupted / daemon_lost` terminal is appended.
    // (When the previous turn ended in model text instead, the tail reads
    // `none` and the provenance-bound completion guard below vetoes the shape
    // on its own — so this skip is what keeps the ATTRIBUTION direction
    // honest, not what prevents that second shape.) Everything a prompt's own
    // turn writes is `real_user` / `assistant_output` / `tool_result`
    // (`createBaseRecord`), so this skip can only veto the notification/cron
    // family. The verdict's tail is deliberately NOT trimmed here — the
    // classifier owns that trim (`effectiveHistoryEnd` below).
    //
    // 日本語
    // 射影に入ることは必要条件だが十分条件ではない。そのレコードは対象ターン「自身」の書き込みでなければならない。
    // システムが注入するバックグラウンド通知はそうではない。`createNotificationRecord`
    // （packages/core/src/services/chatRecordingService.ts）は、自動ターンが走る「前に」デーモンが永続化する
    // user ロールのレコードに `provenance: 'system'` を付け、しかもそれは射影に入る。これを証拠として数えると、
    // 一度もディスパッチされなかったプロンプトでも、受付後の末尾が通知だけで帰属を通過してしまい、通知を
    // 取り除いた後に分類器が見るのは「前の」ターンが残したものになる。そこに宙に浮いた `functionCall` があれば
    // 判定が格上げされ、誤った `interrupted / daemon_lost` 終端が追記される。（前のターンがモデルのテキストで
    // 終わっていた場合は末尾が `none` となり、下の provenance に基づく完了ガードがその形を単独で拒否する。
    // つまりこのスキップが守っているのは「帰属」の方向の正しさであり、2 つ目の形を防いでいるのではない。）
    // プロンプト自身のターンが書くものはすべて `real_user` / `assistant_output` / `tool_result`
    // （`createBaseRecord`）なので、このスキップが拒否しうるのは通知/cron 系だけである。判定用の末尾は
    // ここでは意図的に切り詰めない。その切り詰めは分類器の担当である（下の `effectiveHistoryEnd`）。
    if (record.provenance === 'system') continue;
    // Session multi-agent records are written by the daemon on an agent's
    // behalf (an `agent_mention` keeps `real_user` provenance), never by the
    // target prompt's own turn, so they are no evidence either.
    // セッションのマルチエージェント用レコードは、デーモンがエージェントの代わりに書くもので
    // （`agent_mention` は `real_user` の provenance を保つ）、対象プロンプト自身のターンが書くことはない。
    // よってこれらも証拠にはならない。
    if (
      record.subtype === 'agent_mention' ||
      record.subtype === 'agent_message'
    ) {
      continue;
    }
    if (Number.isFinite(writeMs)) lastVisibleWriteMs = writeMs;
    lastVisibleNonSystem = record;
  }
  // FIFO evidence: under FIFO admission the target's turn can only start
  // after every other prompt settled, so any visible tail not strictly
  // newer than some other prompt's terminal belongs to that prompt's turn
  // — a queued prompt that never dispatched and a stale dangling left by a
  // restore path that skips reconciliation both fail here. Equality is
  // vetoed as well: both clocks are 1 ms-granularity `Date.now()` reads, so
  // a same-millisecond tail cannot be attributed with confidence.
  //
  // 日本語
  // FIFO 証拠: FIFO 受付の下では、対象のターンは他のすべてのプロンプトが確定した後にしか始まらない。
  // したがって、他のいずれかのプロンプトの終端より厳密に新しくない可視の末尾は、そのプロンプトのターンに属する。
  // 一度もディスパッチされなかったキュー待ちのプロンプトや、照合を省略する復元経路が残した古い dangling は
  // いずれもここで弾かれる。等しい場合も拒否する。どちらの時刻も 1ms 粒度の `Date.now()` なので、
  // 同一ミリ秒の末尾は確信をもって帰属できない。
  let lastOtherTerminalAt = 0;
  for (const record of records) {
    if (isPromptLedgerTerminalRecord(record) && record.promptId !== target) {
      // A `prompt_deadline_exceeded` terminal does not fence its turn's
      // writes: the deadline path releases the FIFO while the wedged agent
      // is explicitly allowed to keep streaming (DAEMON-003), so stale
      // writes postdating the terminal could be attributed to the target.
      // `prompt_deadline_exceeded` 終端は、そのターンの書き込みを遮断しない。期限切れの経路は FIFO を解放する一方、
      // 固まったエージェントはストリーミングを続けることが明示的に許されている（DAEMON-003）。そのため、
      // 終端より後の古い書き込みが対象に帰属されてしまう可能性がある。
      // 【補足】よってこの終端が 1 件でもあれば照合を諦めて return する。
      if (record.code === 'prompt_deadline_exceeded') return;
      lastOtherTerminalAt = Math.max(lastOtherTerminalAt, record.at);
    }
  }
  if (
    compressedAfterAdmission ||
    !Number.isFinite(lastVisibleWriteMs) ||
    lastVisibleWriteMs <= targetAdmission.at ||
    lastVisibleWriteMs <= lastOtherTerminalAt
  ) {
    return;
  }
  const { apiHistory, completedToolCallIds } =
    buildSessionHistoryFromConversation(resumed.conversation);
  // Trim BEFORE windowing: the bounded tail has to be cut from the
  // classifiable projection, not from the raw one. Slicing first lets a run of
  // trailing system-injected notifications fill the entire window — they are
  // unbounded, since `#persistDaemonBackgroundNotification` (packages/core
  // Session.ts) persists each one on enqueue and
  // `MAX_BACKGROUND_NOTIFICATION_QUEUE` bounds the PENDING queue, not the
  // persisted records. An all-notification window leaves the classifiable tail
  // empty while the attribution loop above, which walks the WHOLE transcript
  // rather than the window, still reports the model entry as the last visible
  // non-system write: detection reads `none` (`boundary >= end` with
  // `end === 0`), the id-less guard below has nothing to upgrade, and the
  // provenance-bound guard accepts that `assistant` tail — stamping
  // `completed` for a prompt that died mid tool-run. Cost is unchanged: the
  // window still holds at most TURN_INTERRUPTION_HISTORY_TAIL_COUNT entries.
  //
  // 日本語
  // ウィンドウで切り出す「前に」トリムする。有界の末尾は、生の射影ではなく分類可能な射影から切り出す必要がある。
  // 先にスライスすると、末尾に連続するシステム注入の通知がウィンドウ全体を埋めてしまうことがある。通知の数には
  // 上限がない。`#persistDaemonBackgroundNotification`（packages/core の Session.ts）はキュー投入のたびに
  // 1 件ずつ永続化し、`MAX_BACKGROUND_NOTIFICATION_QUEUE` が制限するのは「保留中」のキューであって
  // 永続化済みのレコードではないからだ。ウィンドウが通知だけだと分類可能な末尾は空になるが、上の帰属ループは
  // ウィンドウではなくトランスクリプト「全体」を走査するので、最後の可視の非システム書き込みとしてモデルの
  // エントリを報告し続ける。結果として検出は `none`（`end === 0` で `boundary >= end`）、下の ID なしガードには
  // 格上げする対象がなく、provenance に基づくガードはその `assistant` 末尾を受け入れてしまい、ツール実行中に
  // 死んだプロンプトに `completed` を刻むことになる。コストは変わらない。ウィンドウは依然として最大
  // TURN_INTERRUPTION_HISTORY_TAIL_COUNT 件しか保持しない。
  const classifiableEnd = effectiveHistoryEnd(apiHistory);
  const historyTail = apiHistory.slice(
    Math.max(0, classifiableEnd - TURN_INTERRUPTION_HISTORY_TAIL_COUNT),
    classifiableEnd,
  );
  const verdict = detectTurnInterruption(historyTail, completedToolCallIds);
  // Id-less tool-call guard: `detectTurnInterruption` ignores functionCalls
  // without an id (they cannot be paired on the wire), but reconciliation
  // needs no wire pairing — a model tail holding ANY functionCall means the
  // daemon died mid tool-run, so upgrade the verdict to interrupted
  // (`interrupted_turn` semantics).
  //
  // The guard reads the SAME tail the verdict read, which the trim-first
  // window above now guarantees by construction: no trailing notification can
  // hide the model entry from this guard while detection trims it away, the
  // both-miss-at-once shape that stamped a mid-tool-run death `completed`.
  //
  // 日本語
  // ID なしツール呼び出しのガード: `detectTurnInterruption` は ID の無い functionCall を無視する（ワイヤー上で
  // 応答と対応付けられないため）。しかし照合ではワイヤー上の対応付けは不要で、モデルの末尾に「何らかの」
  // functionCall があれば、デーモンはツール実行中に死んだことを意味する。そこで判定を interrupted に格上げする
  // （`interrupted_turn` の意味）。
  //
  // このガードは判定が読んだのと「同じ」末尾を読む。上のトリム優先のウィンドウによって、構造上それが保証される。
  // 検出がトリムで消したモデルのエントリを末尾の通知がこのガードから隠す、という両方同時に見逃す形
  // （ツール実行中の死を `completed` と刻んでいた形）はもう起こらない。
  const interrupted =
    verdict.kind !== 'none' || tailHoldsAnyFunctionCall(historyTail);
  // Provenance-bound completion guard. A `none` verdict rests on the
  // classifier's TEXT-SHAPE trim, which cannot tell a real prompt whose whole
  // text happens to be an envelope (pasted out of a transcript, or forwarded
  // verbatim by a channel/SDK client — `createBaseRecord` stamps it
  // `provenance: 'real_user'`, so the attribution loop above counts it as the
  // target's own write) from a system-injected one. Trimming that entry
  // exposes the PREVIOUS turn's model text as the tail, so `verdict.kind` is
  // `none` and `tailHoldsAnyFunctionCall` is false, and a `completed`
  // terminal would be synthesized for a prompt the model never answered —
  // then served by every later load, because the ledger is append-only and
  // `settledPromptIds` filters it. Only a model-facing write by the target's
  // own turn can certify completion, so bind the stamp to the authoritative
  // `provenance` signal instead of to the shape-derived verdict.
  //
  // `tool_result` is accepted alongside `assistant` for the GOAL-BOUNDARY
  // shape only. `boundary >= end` in `detectTurnInterruption` requires the
  // closing call id to be in `completedToolCallIds`, and that set has exactly
  // two producers — the `goal_turn_end` branch and the compression payload,
  // both in `packages/core/src/services/session-api-history.ts`. An ordinary
  // closed tool pair never reaches this guard: it classifies as
  // `interrupted_prompt` and takes the interrupted path above.
  //
  // A LOCALLY handled slash command is the one user-role tail that does prove
  // completion, and it is recognised from its own authoritative record (the
  // `slash_command` result the attribution loop matched above), not from the
  // shape of any text.
  //
  // 日本語
  // provenance に基づく完了ガード。`none` 判定は分類器の「テキストの形」によるトリムに依存しているが、それでは
  // テキスト全体がたまたまエンベロープ形式になっている本物のプロンプト（トランスクリプトから貼り付けたものや、
  // チャネル/SDK クライアントがそのまま転送したもの。`createBaseRecord` は `provenance: 'real_user'` を付けるので、
  // 上の帰属ループはそれを対象自身の書き込みと数える）と、システムが注入したものを区別できない。そのエントリを
  // トリムすると「前の」ターンのモデルテキストが末尾として露出するので、`verdict.kind` は `none`、
  // `tailHoldsAnyFunctionCall` は false となり、モデルが一度も答えていないプロンプトに `completed` 終端が
  // 合成されてしまう。しかも台帳は追記専用で `settledPromptIds` がそれを除外するので、以後のすべての読み込みで
  // それが返される。完了を証明できるのは対象自身のターンによるモデル向けの書き込みだけなので、形から導いた
  // 判定ではなく、信頼できる `provenance` のシグナルに結び付ける。
  //
  // `tool_result` を `assistant` と並んで受け入れるのは、ゴール境界（GOAL-BOUNDARY）の形に限られる。
  // `detectTurnInterruption` の `boundary >= end` は、閉じる呼び出しの ID が `completedToolCallIds` に含まれる
  // ことを要求し、その集合を作るのはちょうど 2 か所、`goal_turn_end` の分岐と圧縮ペイロードだけである
  // （どちらも `packages/core/src/services/session-api-history.ts`）。通常の閉じたツールのペアはこのガードには
  // 到達しない。それは `interrupted_prompt` に分類され、上の interrupted 経路を通る。
  //
  // ローカルで処理されたスラッシュコマンドは、完了を証明する唯一の user ロールの末尾であり、テキストの形からでは
  // なく、それ自身の信頼できるレコード（上の帰属ループが照合した `slash_command` の result）から認識される。
  const lastVisibleNonSystemType = lastVisibleNonSystem?.type;
  if (
    !interrupted &&
    lastVisibleNonSystemType !== 'assistant' &&
    lastVisibleNonSystemType !== 'tool_result' &&
    !localCommandCompleted
  ) {
    // Fail closed: a user-role tail with no local-command result cannot prove
    // the turn completed. The veto is silent — reconciliation runs in the
    // serve daemon, which binds no debug-log session (no `runWithDebugLogSession`
    // or `sessionIdContext` binding exists in `packages/cli/src/serve` or
    // `packages/acp-bridge`, and the agent child that constructs Configs is a
    // separate spawned process), so a `debug()` call here would be dropped
    // before writing. The observable consequence is the ledger itself: no
    // record is appended, so this promptId keeps reporting `unknown`.
    //
    // 日本語
    // フェイルクローズ: ローカルコマンドの result が無い user ロールの末尾では、ターンの完了を証明できない。
    // この拒否はログを出さない。照合は serve デーモン内で動き、デーモンはデバッグログのセッションを結び付けて
    // いない（`packages/cli/src/serve` にも `packages/acp-bridge` にも `runWithDebugLogSession` や
    // `sessionIdContext` の結び付けは無く、Config を構築するエージェントの子は別に起動されたプロセスである）
    // ため、ここで `debug()` を呼んでも書き込まれる前に捨てられてしまう。観測可能な結果は台帳そのものであり、
    // レコードが追記されないので、この promptId は引き続き `unknown` を報告する。
    return;
  }
  // TOCTOU fence: a prompt admitted while `loadSession` ran appended its
  // `in_flight` after the snapshot above, and the visible tail may now
  // belong to it — the verdict computed from the snapshot must not be
  // stamped onto the old dangling id. The ledger is append-only, so an
  // unchanged length proves no record landed during the window.
  //
  // 日本語
  // TOCTOU（検査時と使用時の差）の防護柵: `loadSession` の実行中に受け付けられたプロンプトは、上のスナップショットの
  // 後に `in_flight` を追記しており、可視の末尾は今やそのプロンプトのものかもしれない。スナップショットから
  // 計算した判定を古い dangling の ID に刻んではならない。台帳は追記専用なので、件数が変わっていなければ
  // その間にレコードが書かれていないことが証明できる。
  let refetch: PromptLedgerRecord[];
  try {
    refetch = readPromptLedgerRecords(ledgerPath);
  } catch {
    return;
  }
  if (refetch.length !== snapshotLength) return;
  const record: PromptLedgerTerminalRecord = interrupted
    ? {
        v: 1,
        promptId: target,
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: Date.now(),
      }
    : {
        v: 1,
        promptId: target,
        terminal: 'completed',
        stopReason: 'reconstructed_from_transcript',
        at: Date.now(),
      };
  try {
    appendPromptLedgerRecord(ledgerPath, record);
  } catch {
    // Best-effort: the dangling prompt stays unknown.
    // ベストエフォート: 追記に失敗しても、宙に浮いたプロンプトが unknown のままになるだけ。
  }
}

/**
 * Whether a system record resets the api history projection: a
 * `chat_compression` record carrying a `compressedHistory` payload (the
 * accumulator swaps the whole history for it). Kept inline instead of
 * importing `isApiHistoryCompressionCandidate` so this module stays inside
 * the cli package; the predicate mirrors that helper.
 *
 * 日本語
 * システムレコードが API 履歴の射影をリセットするかどうか。`compressedHistory` ペイロードを持つ
 * `chat_compression` レコードが該当する（アキュムレーターは履歴全体をそれに置き換える）。このモジュールを
 * cli パッケージ内に閉じておくため、`isApiHistoryCompressionCandidate` を import せずにここに直接書いている。
 * この述語はそのヘルパーと同じ判定をする。
 */
function isCompressionResetRecord(record: ChatRecord): boolean {
  if (record.type !== 'system' || record.subtype !== 'chat_compression') {
    return false;
  }
  return Boolean(
    (record.systemPayload as { compressedHistory?: unknown } | undefined)
      ?.compressedHistory,
  );
}

/**
 * Whether `record` is the result half of a LOCALLY handled slash command
 * whose input is `previous`: the exact shape `SessionApiHistoryAccumulator`
 * pops out of the api history projection
 * (`packages/core/src/services/session-api-history.ts`). The payload is read
 * through core's exported `SlashCommandRecordPayload` (a type-only barrel
 * import, like `ChatRecord` above), so renaming or retyping any field named
 * below is a compile error here instead of a silent `undefined` comparison
 * that would leave `localCommandCompleted` false forever — and, the ledger
 * being append-only, every later load of that session reporting `unknown`.
 *
 * The CONDITIONS stay mirrored rather than shared: sharing them means exporting
 * a predicate from core and handing it the accumulator's notion of `previous`
 * (`lastMaterialRecord`, which does NOT skip `provenance: 'system'` records and
 * is cleared after a pop), whereas this loop passes `lastVisibleNonSystem`
 * (which skips them and is never cleared) — wiring the wrong one through would
 * make a notification-interleaved ordering pop in one module and not the
 * other. Drift is asymmetric, and only one direction is safe: if the
 * accumulator STOPS popping a shape, that shape's user entry stays in the
 * projection, the verdict classifies it, and this predicate's answer no longer
 * matters. If it STARTS popping one, or relaxes a condition, the projection
 * loses the user entry while this mirror returns false, so the completion guard
 * vetoes and that command's promptId stays `unknown` — a MISSING terminal, the
 * failure this module is allowed to have, never a wrong one.
 *
 * 日本語
 * `record` が、入力が `previous` である「ローカルで処理された」スラッシュコマンドの結果側の半分かどうか。
 * これは `SessionApiHistoryAccumulator` が API 履歴の射影から取り除く形そのものである
 * （`packages/core/src/services/session-api-history.ts`）。ペイロードは core が公開する
 * `SlashCommandRecordPayload`（上の `ChatRecord` と同様に型のみのバレル import）を通じて読むので、下で
 * 参照するフィールドの名前変更や型変更はここでコンパイルエラーになる。黙って `undefined` と比較してしまい
 * `localCommandCompleted` が永遠に false になる（台帳は追記専用なので、そのセッションの以後の読み込みが
 * すべて `unknown` を報告する）ことはない。
 *
 * 「条件」は共有せずに写し（ミラー）として保つ。共有するには core から述語を公開し、アキュムレーターの
 * `previous` の概念（`lastMaterialRecord`。`provenance: 'system'` のレコードを飛ばさず、取り除いた後に
 * クリアされる）を渡す必要があるが、このループが渡すのは `lastVisibleNonSystem`（それらを飛ばし、クリア
 * されない）である。間違った方を配線すると、通知が挟まった順序で一方のモジュールでは取り除かれ、もう一方では
 * 取り除かれない、ということが起きる。ずれ（drift）は非対称で、安全なのは一方向だけである。アキュムレーターが
 * ある形の除去を「やめた」場合、その形のユーザーエントリは射影に残り、判定がそれを分類するので、この述語の
 * 答えは関係なくなる。逆に除去を「始めた」り条件を緩めたりした場合は、射影からユーザーエントリが消える一方で
 * この写しは false を返すので、完了ガードが拒否し、そのコマンドの promptId は `unknown` のままになる。
 * それは「欠けた」終端であり、このモジュールに許された失敗である。誤った終端には決してならない。
 * 【補足】判定条件: result フェーズでモデルに送られておらず、出力項目が 1 件以上かつすべて assistant 型であり、
 * 直前のレコードが subtype なしの user メッセージで、テキスト 1 パートのみ・その内容がコマンド文字列（rawCommand）と一致すること。
 */
function isLocalSlashCommandResult(
  record: ChatRecord,
  previous: ChatRecord | undefined,
): boolean {
  if (record.subtype !== 'slash_command') return false;
  const payload = record.systemPayload as SlashCommandRecordPayload | undefined;
  const items = payload?.outputHistoryItems;
  const parts = previous?.message?.parts;
  const first = parts?.[0];
  return (
    payload?.phase === 'result' &&
    payload.sentToModel !== true &&
    Array.isArray(items) &&
    items.length > 0 &&
    items.every((item) => item['type'] === 'assistant') &&
    previous?.type === 'user' &&
    previous.subtype === undefined &&
    previous.message?.role === 'user' &&
    parts?.length === 1 &&
    first !== undefined &&
    typeof first.text === 'string' &&
    Object.keys(first).length === 1 &&
    first.text === payload.rawCommand
  );
}

/**
 * Whether the history tail's last entry is a model turn holding at least
 * one `functionCall` part (id or not). See the id-less tool-call guard in
 * {@link reconcileDanglingPromptTerminals}.
 *
 * 日本語
 * 履歴末尾の最後のエントリが、`functionCall` パートを 1 つ以上（ID の有無を問わず）持つモデルのターンかどうか。
 * {@link reconcileDanglingPromptTerminals} の ID なしツール呼び出しガードを参照。
 */
function tailHoldsAnyFunctionCall(history: Content[]): boolean {
  const last = history[history.length - 1];
  if (last?.role !== 'model') return false;
  return (last.parts ?? []).some((part) => part.functionCall !== undefined);
}

/**
 * Tail byte window for load-response reads. Records are ~150 bytes and the
 * response caps at 64 terminals, so 256 KiB holds hundreds of terminals even
 * with in_flight lines interleaved — the response is the full trailing
 * window for any realistic session while the per-load hot path never reads
 * (or JSON-parses) a whole multi-megabyte ledger. Sessions whose ledger
 * outgrows the window return a best-effort subset, which the response
 * contract already allows.
 *
 * 日本語
 * 読み込み応答用に台帳末尾を読むバイト幅。レコードは約 150 バイトで、応答の上限は 64 終端なので、
 * 256KiB あれば in_flight 行が挟まっていても数百の終端を保持できる。現実的なセッションでは応答は末尾の
 * ウィンドウ全体となり、しかも読み込みごとのホットパスで数 MB の台帳全体を読んだり JSON 解析したりすることはない。
 * 台帳がこの幅を超えたセッションではベストエフォートの部分集合を返すが、これは応答の契約上すでに許されている。
 */
const RECENT_TERMINALS_TAIL_BYTES = 256 * 1024;

/**
 * The most recent ledger terminals for the load response, or `undefined`
 * when there is no ledger evidence (field omitted entirely — old clients
 * and no-ledger sessions see the exact pre-existing response shape).
 *
 * 日本語
 * 読み込み応答用の直近の台帳終端。台帳の証拠が無い場合は `undefined`（フィールド自体を省略するので、
 * 古いクライアントや台帳の無いセッションには従来とまったく同じ応答の形が見える）。
 */
export function readRecentPromptTerminals(
  sessionService: SessionService,
  sessionId: string,
): PromptLedgerTerminalRecord[] | undefined {
  try {
    const terminals = recentPromptTerminalRecords(
      readPromptLedgerRecords(sessionService.getPromptLedgerPath(sessionId), {
        tailBytes: RECENT_TERMINALS_TAIL_BYTES,
      }),
    );
    return terminals.length > 0 ? terminals : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Attach `promptTerminals` to a load response. Kept as a wrapper (rather
 * than mutating the bridge's `BridgeRestoredSession` type) so the serve
 * layer owns this response extension alone.
 *
 * 日本語
 * 読み込み応答に `promptTerminals` を付ける。ブリッジの `BridgeRestoredSession` 型を変更するのではなく
 * ラッパーにしているのは、この応答の拡張を serve 層だけで所有するため。
 * 【補足】`<T extends BridgeRestoredSession>` は上限付きジェネリクス（Java の `<T extends X>` と同様）。
 * 戻り値型 `T & { promptTerminals: ... }` は交差型で、元の型にフィールドを足した型を表す。
 */
export function withPromptTerminals<T extends BridgeRestoredSession>(
  session: T,
  terminals: readonly PromptLedgerTerminalRecord[] | undefined,
): T | (T & { promptTerminals: PromptLedgerTerminalRecord[] }) {
  if (terminals === undefined || terminals.length === 0) return session;
  return { ...session, promptTerminals: [...terminals] };
}

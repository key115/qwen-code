/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import {
  getStartupContextLength,
  isSystemReminderContent,
  TASK_NOTIFICATION_CLOSE,
  TASK_NOTIFICATION_OPEN,
} from './environmentContext.js';
import { isAgentEnvelopeContent } from '../agents/session-agents/envelope.js';
import { isApiHistoryDirectoryContext } from '../utils/api-history-metadata.js';

// 【補足】このファイルの役割: 保存済みのチャット履歴（Content[]）だけを見て、前回のターンが途中で
// 止まったか（ユーザー入力に応答が無い／ツール呼び出しに結果が無い）を判定する純粋関数群。
// プロセス再起動後のセッション再開（crash recovery）で使う。
// 主な呼び出し元:
//   - session-recovery.ts の buildSessionRecoveryPlanFromApiHistory()（detectTurnInterruption /
//     buildSyntheticToolResponseParts）
//   - llm-chat.ts（recoveryHistoryBoundary / effectiveHistoryEnd / buildSyntheticToolResponseParts）
//   - packages/cli/src/serve/prompt-terminal-ledger.ts、packages/cli/src/nonInteractive/session.ts、
//     packages/cli/src/acp-integration/session/Session.ts（TURN_INTERRUPTION_HISTORY_TAIL_COUNT 等）
// 難所: バックグラウンドタスクの通知（<task-notification>）は user ロールのエントリとして履歴に入るため、
// 「未応答のユーザー入力」と見分ける必要がある。そのための形状判定と、記録側の正確な件数
// （trailingSystemNotifications）による絞り込みが下の長い JSDoc の主題。

/**
 * Classification of how a session's last turn ended, computed from persisted
 * chat history alone (no in-memory request refs), so it works across process
 * restarts — unlike the Ctrl+Y retry path, which depends on
 * `lastPromptRef` surviving in the same process.
 *
 * The history tail determines the classification:
 *  - `interrupted_prompt`: the tail is one or more non-structural `user`
 *    entries — a prompt (or a tool_result submission) whose model response
 *    never landed. Continuing means re-submitting their `parts` with Retry
 *    semantics: the send path strips the orphaned trailing user entries and
 *    re-pushes the same content under the same logical turn, so the transcript
 *    gains no new user message.
 *  - `interrupted_turn`: the tail is a `model` entry carrying `functionCall`s
 *    that no `functionResponse` ever answered (crash/abort mid tool run).
 *    Continuing means closing each pair with a synthesized error
 *    `functionResponse` submitted as a ToolResult — a legal continuation
 *    signal that needs no synthetic user text.
 *  - `none`: the turn ended cleanly (model text tail), the tail is a
 *    structural pure system-reminder entry (strip refuses to pop those, so a
 *    Retry would duplicate content), the tail is only system-injected
 *    background notifications (recorded before their automatic turn ran, so
 *    nothing owes them a response), or history is empty.
 *
 * A model text tail that was truncated mid-stream is indistinguishable from
 * a clean finish without persisted stop_reason metadata, so it classifies as
 * `none` here; recovering that case needs provider prefill support and is
 * tracked separately.
 *
 * 日本語
 * セッションの最後のターンがどう終わったかの分類。永続化されたチャット履歴だけから計算する
 * （メモリ上のリクエスト参照は使わない）ので、プロセスの再起動をまたいでも機能する — 同じプロセス内で
 * `lastPromptRef` が残っていることに依存する Ctrl+Y の再試行経路とはそこが異なる。
 *
 * 分類は履歴の末尾で決まる:
 *  - `interrupted_prompt`: 末尾が 1 つ以上の構造的でない `user` エントリ — モデルの応答が届かなかった
 *    プロンプト（またはツール結果の送信）。継続とは、それらの `parts` を Retry の意味論で再送すること:
 *    送信経路が取り残された末尾の user エントリを取り除き、同じ内容を同じ論理ターンとして積み直すので、
 *    トランスクリプトに新しいユーザーメッセージは増えない。
 *  - `interrupted_turn`: 末尾が、どの `functionResponse` にも応答されていない `functionCall` を持つ
 *    `model` エントリ（ツール実行中のクラッシュ／中断）。継続とは、各ペアを合成したエラーの
 *    `functionResponse` で閉じ、ToolResult として送ること — 合成のユーザーテキストを必要としない、
 *    正当な継続のシグナルである。
 *  - `none`: ターンが正常に終わった（末尾がモデルのテキスト）、末尾が構造的な純粋 system-reminder
 *    エントリ（取り除き処理はそれを pop しないので、Retry すると内容が重複してしまう）、末尾がシステムの
 *    注入したバックグラウンド通知だけ（自動ターンが走る前に記録されたもので、誰も応答する義務がない）、
 *    または履歴が空。
 *
 * ストリームの途中で切れたモデルテキストの末尾は、stop_reason のメタデータが永続化されていないと
 * 正常終了と区別できないため、ここでは `none` に分類される。そのケースの回復にはプロバイダーの
 * prefill（応答の先頭を指定して続きを生成させる機能）対応が必要で、別途追跡されている。
 *
 * 【補足】`kind` で判別するユニオン型。呼び出し側は `if (x.kind === 'interrupted_turn')` と書くと、
 * その分岐内で `x.danglingCalls` に型安全にアクセスできる。
 */
export type TurnInterruption =
  | { kind: 'none' }
  | { kind: 'interrupted_prompt'; parts: Part[] }
  | {
      kind: 'interrupted_turn';
      danglingCalls: Array<{ callId: string; name: string }>;
    };

// Continue detection only walks the final run of trailing user/model entries.
// Limit meaningful recovery history copied per probe; trailing notifications
// and agent envelopes are retained separately so retry cannot discard them.
// 継続の検出は、末尾に連続する user / model エントリだけを走査する。1 回の判定でコピーする
// 回復用の有意な履歴の量を制限する。末尾の通知とエージェントのエンベロープは別に保持されるので、
// 再試行によって捨てられることはない。
export const TURN_INTERRUPTION_HISTORY_TAIL_COUNT = 50;

// 【補足】完了済みと分かっているツール呼び出し ID（toolCallIds）に対応する functionResponse のうち、
// 最も後ろにあるものの「直後のインデックス」を返す（＝ここより前は回復対象外にできる境界）。
// 同じ ID の応答が複数ある、または user ロール以外に現れた場合は 0（境界として信用しない）にする。
// 呼び出し元: 同ファイルの recoveryHistoryBoundary()、llm-chat.ts。
export function completedToolCallBoundary(
  history: readonly Content[],
  toolCallIds: readonly string[] | undefined,
): number {
  if (!toolCallIds?.length) return 0;
  const ids = new Set(toolCallIds);
  const boundaries = new Map<string, number>();
  for (let i = 0; i < history.length; i++) {
    for (const part of history[i].parts ?? []) {
      const id = part.functionResponse?.id;
      if (!id || !ids.has(id)) continue;
      boundaries.set(
        id,
        boundaries.has(id) || history[i].role !== 'user' ? 0 : i + 1,
      );
    }
  }
  // 【補足】`...boundaries.values()` で Map の値を可変長引数として Math.max に展開している（空なら 0）。
  return Math.max(0, ...boundaries.values());
}

// 【補足】中断検出で「これより前は見ない」とする履歴上の境界インデックスを返す。
// 起動時に注入されるコンテキスト（環境情報・圧縮済み要約など。environmentContext.ts の getStartupContextLength）と、
// 完了済みツール呼び出しの境界のうち、後ろにある方を採用する。
export function recoveryHistoryBoundary(
  history: Content[],
  toolCallIds?: readonly string[],
): number {
  let prefix = getStartupContextLength(history, { includeCompressed: true });
  // A pending call is structural for rewind, but still needs recovery.
  // 保留中のツール呼び出しは巻き戻し（rewind）の観点では構造的な要素だが、それでも回復は必要である。
  // 【補足】起動コンテキストの最後が functionCall を含むなら、それを回復対象に含めるため境界を 1 つ戻す。
  if (history[prefix - 1]?.parts?.some((part) => part.functionCall)) prefix--;
  return Math.max(prefix, completedToolCallBoundary(history, toolCallIds));
}

// `<task-notification>`, the envelope the background registries wrap a
// notification's `modelText` in.
// Seven construction sites in six modules: `packages/cli/src/serve/create-sub-session.ts`,
// `packages/core/src/services/monitorRegistry.ts` (two),
// `packages/core/src/services/backgroundShellRegistry.ts`,
// `packages/core/src/agents/background-tasks.ts`,
// `packages/core/src/agents/workflow-run-registry.ts`, and
// `packages/core/src/agents/background-notification-queue.ts`.
//
// Most emitters escape their interpolated values with `escapeXml`, and monitor
// output additionally defangs these tag names (`sanitizeMonitorLine`), so a
// verbatim close tag inside those payloads can only come from the emitter —
// the same trust model `isSystemReminderContent` relies on for
// `<system-reminder>`. The escaping is not uniform, though
// (`background-notification-queue.ts` interpolates its status and summary
// raw), and model output is never defanged at all, so the envelope shape alone
// cannot prove provenance. The predicate below therefore gates on the role
// that does carry it: every real notification record is user-role.
//
// 日本語
// `<task-notification>` は、バックグラウンドのレジストリが通知の `modelText` を包むエンベロープである。
// 6 つのモジュールに 7 箇所の生成箇所がある: `packages/cli/src/serve/create-sub-session.ts`、
// `packages/core/src/services/monitorRegistry.ts`（2 箇所）、
// `packages/core/src/services/backgroundShellRegistry.ts`、
// `packages/core/src/agents/background-tasks.ts`、
// `packages/core/src/agents/workflow-run-registry.ts`、
// `packages/core/src/agents/background-notification-queue.ts`。
//
// ほとんどの生成元は埋め込む値を `escapeXml` でエスケープし、モニター出力はさらにこれらのタグ名を
// 無害化する（`sanitizeMonitorLine`）ので、それらのペイロード中にそのままの閉じタグが現れるとすれば
// 生成元自身によるものだけである — `isSystemReminderContent` が `<system-reminder>` について依拠している
// のと同じ信頼モデル。しかしエスケープは一様ではなく（`background-notification-queue.ts` はステータスと
// 要約をそのまま埋め込む）、モデルの出力はまったく無害化されないので、エンベロープの形だけでは
// 出自（provenance）を証明できない。そこで下の判定関数は、出自を確かに示す「ロール」で絞り込む:
// 本物の通知レコードはすべて user ロールである。

// 【補足】パートのテキストが open で始まり、末尾の空白を除いて close で終わるか（＝タグで包まれているか）。
function isWrappedIn(part: Part, open: string, close: string): boolean {
  const text = part.text;
  return (
    typeof text === 'string' &&
    text.startsWith(open) &&
    text.trimEnd().endsWith(close)
  );
}

/**
 * Whether `content` is a system-injected background notification rather than
 * user input: the entry is user-role and EVERY part is a `<task-notification>`
 * envelope.
 *
 * The role check is the provenance signal, and it has to come first: the
 * envelope shape is not defanged against model output (see the trust-model
 * note above), so a MODEL entry whose whole text is a bare envelope — the user
 * asked the model to echo a notification verbatim, or injected tool/web
 * content steered the reply into ending with one — would otherwise be trimmed
 * away. That exposes the prompt the model *did* answer as the tail and returns
 * `interrupted_prompt` for a session that ended cleanly, re-introducing the
 * exact false banner this trim exists to remove. Requiring user-role cannot
 * drop a real notification: `createNotificationRecord`
 * (`packages/core/src/services/chatRecordingService.ts`) builds every one from
 * `createBaseRecord('user')`.
 *
 * The "every part" requirement is what keeps a real prompt out, and it is
 * deliberately NOT relaxed for `<system-reminder>` parts: per-turn reminders
 * ride alongside the prompt text in the SAME `user` entry, and a mid-turn
 * drain can merge background parts into a genuine user message — both have a
 * non-structural part, so neither matches. A DELIVERED notification turn
 * (`[...systemReminders, ...notificationParts]` as one entry) is therefore
 * left in place on purpose. Only the cold projection this trim exists for is
 * single-part (`recordNotification([{ text: item.modelText }], …)` →
 * `createNotificationRecord` → `createUserContent`; a co-recorded
 * `droppedSummary` is a separate record, so adjacent cold entries each trim
 * individually). Allowing reminders would also trim a notification turn that
 * was admitted, ran and then failed mid-stream — no `functionCall` delivered,
 * so no model entry was pushed and that user entry is the tail with nothing in
 * flight — certifying `clean` for the textbook `interrupted_prompt` documented
 * above and leaving it with no re-drive at all. The in-flight window the
 * reminder allowance was meant to cover is refused independently by the
 * `#hasActiveTurn()` guard in `Session.getRecoveryStatus()`.
 *
 * Shape alone cannot separate that from a real user prompt whose entire text
 * IS a bare envelope (the user pasted one, or asked for a verbatim echo): the
 * entry is user-role, single-part and wrapped, so every clause above matches.
 * Trimming it exposes the PREVIOUS model turn as the tail and returns `none`,
 * certifying `clean` for a prompt that was never answered — and the next send
 * pops it out of live history through `stripOrphanedUserEntriesFromHistory`.
 * Callers that have the source records therefore pass
 * `trailingSystemNotifications` to {@link effectiveHistoryEnd}, which narrows
 * the trim to entries the recorder actually stamped as notifications. This
 * predicate stays shape-based because it is also the fallback for callers that
 * hold only raw `Content[]`.
 *
 * The same shape collision exists between a cold record and a FAILED live
 * notification turn whose entry carries no reminders (no plan mode, no output
 * style, no active todo chain): both are single-envelope user entries, and
 * both records carry `provenance: 'system'` + `subtype: 'notification'`.
 * `backgroundTurn` cannot separate them — the `channelTask` admission branch
 * runs the turn with `backgroundTurnContext.exit(...)` — so the recorder
 * stamps the turn's own entry `deliveredTurn: true` when the `client.ts` send
 * path admits it (chatRecordingService.ts), and the projection's count
 * excludes stamped entries. Wherever that count is forwarded — today only the
 * record-derived `buildSessionRecoveryPlan` callers (the TUI's resume and
 * session-switch paths) — a failed stamped turn is left in place and
 * classifies as the textbook `interrupted_prompt` documented above. Callers
 * that hold only raw `Content[]` (headless
 * `continueInterrupted`/`continue_last_turn`, and the daemon) forward no
 * count, keep the shape-only trim, and still trim a stamped envelope: with no
 * count `authoritativeFrom` is `-Infinity`, so the trim's only bail-out is
 * unreachable and every trailing envelope-shaped entry goes. When the count IS
 * supplied, only unstamped records — cold copies persisted before any turn
 * ran — are trimmed.
 *
 * The stamp is written on the `LlmClient.sendMessageStream` send path — the
 * TUI and headless runtimes. The ACP/serve daemon sends its notification
 * turns through `Session.#sendMessageStreamWithAutoCompression` →
 * `LlmChat.sendMessageStream`, which records nothing; its entry is written
 * either pre-admission by `recordNotificationStrict` (no stamp parameter) or
 * post-admission at send time by `recordNotification` (the unpersisted
 * registry-callback branch) — the latter overload takes the stamp, but both
 * sites write before the send commits, so an abort or a null `responseStream`
 * afterwards would stamp a turn that never ran. A reminder-less entry the
 * daemon delivered is therefore still unmarked, still counted, still trimmed
 * and still reported `clean`. That daemon residual of #12042 shape A stays
 * open
 * (`docs/design/session-crash-recovery/session-crash-recovery-interruption-detection.md`,
 * "Not covered yet"); closing it needs a marker written after the send
 * commits or a daemon-side re-drive, not a stamp at either existing site.
 * Stamping the cold record itself is not an option: it is written before
 * `assertCanStartTurn()`, so turns later refused or deferred would carry the
 * stamp too. The `LlmClient` stamp sits after admission but still above that
 * path's own pre-send refusal gates, so it carries the same imprecision on a
 * narrower set of exits; that residual is accepted and quantified on
 * `ChatRecord.deliveredTurn` rather than restated here.
 *
 * Needed at all because the record's `subtype: 'notification'` and
 * `provenance: 'system'` cannot ride along on `Content` (that type comes from
 * `@google/genai`), so the live history tail carries no metadata to read and
 * the projection has to report it separately (`session-api-history.ts`).
 *
 * 日本語
 * `content` がユーザー入力ではなく、システムが注入したバックグラウンド通知かどうか: エントリが user ロールで、
 * かつすべてのパートが `<task-notification>` エンベロープであること。
 *
 * ロールの確認が出自を示すシグナルであり、最初に行わなければならない: エンベロープの形はモデル出力に
 * 対して無害化されていない（上の信頼モデルの注記を参照）ので、本文全体が素のエンベロープだけの MODEL
 * エントリ — ユーザーがモデルに通知をそのまま繰り返させた場合や、注入されたツール／Web の内容によって
 * 応答がエンベロープで終わるよう誘導された場合 — が、そうしないと切り詰められてしまう。すると、モデルが
 * 実際に応答したプロンプトが末尾として露出し、正常に終わったセッションに対して `interrupted_prompt` を
 * 返してしまい、この切り詰めが取り除くために存在する偽のバナーそのものを再び出してしまう。user ロールを
 * 要求しても本物の通知を落とすことはない: `createNotificationRecord`
 * （`packages/core/src/services/chatRecordingService.ts`）はすべての通知を `createBaseRecord('user')` から作る。
 *
 * 「すべてのパート」という条件が本物のプロンプトを除外する鍵であり、`<system-reminder>` パートについて
 * 意図的に緩めていない: ターンごとのリマインダーはプロンプト本文と同じ `user` エントリに同乗し、
 * ターン途中の取り込み（drain）はバックグラウンドのパートを本物のユーザーメッセージに合流させることがある —
 * どちらも構造的でないパートを持つので、どちらも一致しない。したがって、配信済みの通知ターン
 * （`[...systemReminders, ...notificationParts]` が 1 エントリになったもの）は意図的にそのまま残される。
 * この切り詰めが対象とするコールドな射影（projection）だけが単一パートである
 * （`recordNotification([{ text: item.modelText }], …)` → `createNotificationRecord` → `createUserContent`。
 * 一緒に記録される `droppedSummary` は別レコードなので、隣接するコールドなエントリはそれぞれ個別に切り詰められる）。
 * リマインダーを許すと、受け入れられて実行され、ストリームの途中で失敗した通知ターン — `functionCall` が
 * 配信されていないので model エントリは積まれず、その user エントリが処理中のものの無い末尾になる — まで
 * 切り詰めてしまい、上で説明した典型的な `interrupted_prompt` を `clean` と認定して、再実行の手段を
 * まったく残さなくなる。リマインダーの許容が守ろうとしていた「処理中」の時間帯は、
 * `Session.getRecoveryStatus()` の `#hasActiveTurn()` ガードによって独立に拒否される。
 *
 * 形だけでは、本文全体が素のエンベロープである本物のユーザープロンプト（ユーザーが貼り付けた、
 * またはそのまま繰り返すよう頼んだ）と区別できない: そのエントリは user ロールで、単一パートで、
 * 包まれているので、上のすべての条件に一致する。それを切り詰めると前のモデルのターンが末尾として露出して
 * `none` を返し、応答されていないプロンプトを `clean` と認定してしまう — そして次の送信が
 * `stripOrphanedUserEntriesFromHistory` によってそれをライブの履歴から取り除く。そのため、元のレコードを
 * 持っている呼び出し側は `trailingSystemNotifications` を {@link effectiveHistoryEnd} に渡し、
 * 記録側が実際に通知として印を付けたエントリに切り詰めを限定する。この判定関数自体が形に基づいたままなのは、
 * 生の `Content[]` しか持たない呼び出し側のフォールバックでもあるからである。
 *
 * 同じ形の衝突は、コールドなレコードと、リマインダーを持たない（プランモードなし、出力スタイルなし、
 * 有効な todo チェーンなし）失敗したライブ通知ターンとの間にも存在する: どちらも単一エンベロープの
 * user エントリで、どちらのレコードも `provenance: 'system'` + `subtype: 'notification'` を持つ。
 * `backgroundTurn` では区別できない — `channelTask` の受け入れ分岐はターンを
 * `backgroundTurnContext.exit(...)` で実行する — ので、記録側は `client.ts` の送信経路がターンを
 * 受け入れたときにそのターン自身のエントリに `deliveredTurn: true` の印を付け（chatRecordingService.ts）、
 * 射影の件数は印の付いたエントリを除外する。その件数が渡される箇所 — 現時点ではレコード由来の
 * `buildSessionRecoveryPlan` の呼び出し側（TUI の再開とセッション切り替えの経路）だけ — では、
 * 印の付いた失敗ターンは残され、上で説明した典型的な `interrupted_prompt` に分類される。
 * 生の `Content[]` しか持たない呼び出し側（ヘッドレスの `continueInterrupted` / `continue_last_turn` と
 * デーモン）は件数を渡さず、形だけの切り詰めを維持し、印の付いたエンベロープも切り詰める: 件数が無いと
 * `authoritativeFrom` は `-Infinity` になり、切り詰めの唯一の脱出条件に到達しないので、エンベロープの形を
 * した末尾のエントリはすべて除かれる。件数が与えられた場合は、印の無いレコード — どのターンも走る前に
 * 永続化されたコールドなコピー — だけが切り詰められる。
 *
 * 印は `LlmClient.sendMessageStream` の送信経路 — TUI とヘッドレスのランタイム — で書き込まれる。
 * ACP / serve デーモンは通知ターンを `Session.#sendMessageStreamWithAutoCompression` →
 * `LlmChat.sendMessageStream` 経由で送り、こちらは何も記録しない。そのエントリは、受け入れ前に
 * `recordNotificationStrict`（印のパラメーター無し）で書かれるか、受け入れ後の送信時に
 * `recordNotification`（永続化されていないレジストリのコールバック分岐）で書かれる — 後者のオーバーロードは
 * 印を受け取るが、どちらの箇所も送信が確定する前に書き込むので、その後の中断や `responseStream` が null の
 * 場合に、実行されなかったターンに印を付けてしまうことになる。したがって、デーモンが配信した
 * リマインダー無しのエントリは依然として印が無く、件数に数えられ、切り詰められ、`clean` と報告される。
 * この #12042 の形 A のデーモン側の残課題は未解決のまま
 * （`docs/design/session-crash-recovery/session-crash-recovery-interruption-detection.md` の
 * 「Not covered yet」）。解決には、送信の確定後に書かれるマーカーか、デーモン側での再実行が必要で、
 * 既存のどちらかの箇所で印を付けることでは解決しない。コールドなレコード自体に印を付けることもできない:
 * それは `assertCanStartTurn()` より前に書かれるので、後で拒否・延期されたターンにも印が付いてしまう。
 * `LlmClient` の印は受け入れ後に付くが、それでもその経路自身の送信前の拒否ゲートより上にあるので、
 * より狭い範囲の終了経路で同じ不正確さを抱える。その残りは許容されており、ここで繰り返さず
 * `ChatRecord.deliveredTurn` 側で定量的に説明されている。
 *
 * そもそもこれが必要なのは、レコードの `subtype: 'notification'` と `provenance: 'system'` を
 * `Content`（その型は `@google/genai` 由来）に載せられないためで、ライブ履歴の末尾には読むべき
 * メタデータが無く、射影側（`session-api-history.ts`）が別途報告しなければならない。
 *
 * 【補足】要約: 「user ロール」かつ「全パートが <task-notification>…</task-notification>」なら通知とみなす。
 * これだけでは誤判定があり得るので、可能な呼び出し側は effectiveHistoryEnd() に記録由来の件数を渡して補正する。
 */
function isSystemNotificationContent(content: Content): boolean {
  if (content.role !== 'user') return false;
  const parts = content.parts;
  if (!parts || parts.length === 0) return false;
  return parts.every((part) =>
    isWrappedIn(part, TASK_NOTIFICATION_OPEN, TASK_NOTIFICATION_CLOSE),
  );
}

/**
 * Index just past the last entry {@link detectTurnInterruption} classifies
 * against: `history.length` minus any trailing system-injected background
 * notifications.
 *
 * Exported so a caller that applies its own guard to the same tail can trim it
 * identically instead of re-deriving the rule. Without that, a trailing
 * notification hides the model entry from the caller's guard while the trim
 * hides the notification from detection, and both miss at once — see
 * `tailHoldsAnyFunctionCall` in `packages/cli/src/serve/prompt-terminal-ledger.ts`.
 *
 * 日本語
 * {@link detectTurnInterruption} が分類の対象とする最後のエントリの直後のインデックス:
 * `history.length` から、末尾に連続するシステム注入のバックグラウンド通知を差し引いた位置。
 *
 * 同じ末尾に独自のガードを適用する呼び出し側が、規則を自前で導き直すのではなく同一の方法で
 * 切り詰められるように公開している。そうしないと、末尾の通知が呼び出し側のガードから model エントリを
 * 隠し、一方で切り詰めが検出から通知を隠して、両方が同時に見落とす —
 * `packages/cli/src/serve/prompt-terminal-ledger.ts` の `tailHoldsAnyFunctionCall` を参照。
 *
 * （@param history の訳）Gemini の `Content[]` 形式のチャット履歴。古い順。
 * （@param trailingSystemNotifications の訳）任意。末尾の `history` エントリのうち、記録側が元レコードに
 *   `provenance: 'system'` + `subtype: 'notification'` の印を付け、かつどのターンも走る前に永続化された
 *   コールドなコピー（`deliveredTurn !== true`。`session-api-history.ts` の `isSystemNotificationRecord` を参照）
 *   であるものの信頼できる件数で、`buildSessionHistoryFromConversation` が報告する。印は付いているが
 *   未応答のエントリはコールドな通知ではなく `interrupted_prompt` なので、件数から除外され切り詰めでも残る。
 *   与えられた場合は切り詰めを「狭める」: エントリは形が一致し、かつその信頼できる範囲内にある場合だけ
 *   切り詰められる。`undefined` を渡す（レコードのメタデータを持たないすべての呼び出し側がそうする）と
 *   形だけの挙動が正確に保たれるので、上のパッケージ外の呼び出し側は変更不要。切り詰めを「広げる」ことは
 *   決してない — 形の判定が依然としてすべてのエントリを制限する — ので、エンベロープ形の連続より大きな件数を
 *   渡しても、最初に一致しないエントリで止まるだけである。
 * （@returns の訳）分類可能な先頭部分の終端インデックス（その位置自体は含まない）。
 *
 * @param history - Chat history in Gemini `Content[]` form, oldest first.
 * @param trailingSystemNotifications - Optional authoritative count of trailing
 *   `history` entries whose source record the recorder stamped
 *   `provenance: 'system'` + `subtype: 'notification'` AND that is a cold copy
 *   persisted before any turn ran (`deliveredTurn !== true`; see
 *   `isSystemNotificationRecord` in `session-api-history.ts`), as reported by
 *   `buildSessionHistoryFromConversation`. A stamped-but-unanswered entry is
 *   an `interrupted_prompt`, not a cold notification, so it is excluded from
 *   the count and survives the trim. When supplied it NARROWS the trim:
 *   an entry is only trimmed if its shape matches AND it falls inside that
 *   authoritative run. Passing `undefined` (what every caller that has no
 *   record metadata does) preserves the shape-only behaviour exactly, so the
 *   cross-package caller above needs no change. It can never widen the trim —
 *   the shape predicate still gates every entry — so a count larger than the
 *   envelope-shaped run simply stops at the first non-matching entry.
 * @returns The exclusive end index of the classifiable prefix.
 */
export function effectiveHistoryEnd(
  history: readonly Content[],
  trailingSystemNotifications?: number,
): number {
  let end = history.length;
  // Index of the first entry the authoritative run covers. Entries before it
  // are not known to be system notifications, whatever they look like.
  // 信頼できる範囲が覆う最初のエントリのインデックス。それより前のエントリは、
  // どう見えようともシステム通知だとは分かっていない。
  const authoritativeFrom =
    trailingSystemNotifications === undefined
      ? -Infinity
      : history.length - trailingSystemNotifications;
  // 【補足】末尾から 1 件ずつ遡り、返信を求めないエントリ（エージェントのエンベロープ、ディレクトリ情報の更新、
  // 通知）を飛ばしていく。それ以外のエントリに当たったら止まる。
  while (end > 0) {
    const entry = history[end - 1]!;
    // Agent envelopes and marked directory refreshes do not ask for a reply.
    // TODO(multi-agent): an agent entry after trailing notifications shifts
    // the authoritative notification window below; revisit if that mixes.
    // エージェントのエンベロープと、印の付いたディレクトリ情報の更新は返信を求めない。
    // TODO(multi-agent): 末尾の通知の後にエージェントのエントリがあると、下の信頼できる通知の範囲が
    // ずれてしまう。両者が混在するようなら見直すこと。
    if (isAgentEnvelopeContent(entry) || isApiHistoryDirectoryContext(entry)) {
      end--;
      continue;
    }
    if (!isSystemNotificationContent(entry)) break;
    // Shape says notification, but the record's own provenance says this is
    // real user input that merely looks like an envelope. Trimming it would
    // expose the previous model turn as the tail, certify `clean` for a prompt
    // that was never answered, and the next send would pop it out of live
    // history — silent loss, and the one case shape alone cannot rule out.
    // 形は通知だと言っているが、レコード自身の出自は、これがエンベロープに見えるだけの本物の
    // ユーザー入力だと言っている。切り詰めると前のモデルのターンが末尾として露出し、応答されていない
    // プロンプトを `clean` と認定し、次の送信がそれをライブ履歴から取り除いてしまう — 黙った消失であり、
    // 形だけでは排除できない唯一のケースである。
    if (end - 1 < authoritativeFrom) break;
    end--;
  }
  return end;
}

/**
 * Detect whether the last turn of `history` was left unfinished, and if so
 * what kind of continuation applies. Pure read — never mutates `history`.
 *
 * Callers should pass enough tail entries to include all consecutive trailing
 * user entries. Accepting the full array keeps the function composable with
 * raw transcript fixtures in tests.
 *
 * 日本語
 * `history` の最後のターンが未完了のまま残されたかを検出し、そうならどの種類の継続を適用するかを返す。
 * 純粋な読み取りで、`history` を変更することは決してない。
 *
 * 呼び出し側は、末尾に連続する user エントリをすべて含むだけの末尾エントリを渡すべきである。
 * 配列全体を受け付けることで、テストで生のトランスクリプトの固定データと組み合わせやすくしている。
 *
 * （@param history の訳）Gemini の `Content[]` 形式のチャット履歴。古い順。
 * （@param completedToolCallIds の訳）呼び出し／応答のペアがすでに閉じている ID。
 * （@param trailingSystemNotifications の訳）任意。{@link effectiveHistoryEnd} に渡す、信頼できる通知の出自情報。
 *   呼び出し側が生の `Content[]` しか持たない場合は省略し、履歴がレコード自身の `provenance` を読める
 *   `buildSessionHistoryFromConversation` から来た場合は渡す。
 * （@returns の訳）中断の分類。{@link TurnInterruption} を参照。
 *
 * 【補足】判定の流れ:
 *   1. 回復対象の開始境界（boundary）と、末尾の通知等を除いた終端（end）を求める
 *   2. 末尾が user ロール → 末尾に連続する user エントリのパーツを集めて interrupted_prompt
 *      （ただし構造的な system-reminder だけなら none）
 *   3. 末尾が model ロールで ID 付き functionCall を含む → interrupted_turn
 *   4. それ以外 → none
 *
 * @param history - Chat history in Gemini `Content[]` form, oldest first.
 * @param completedToolCallIds - Ids whose call/response pair is already closed.
 * @param trailingSystemNotifications - Optional authoritative notification
 *   provenance forwarded to {@link effectiveHistoryEnd}. Omit it when the
 *   caller only has raw `Content[]`; supply it when the history came from
 *   `buildSessionHistoryFromConversation`, which can read the records' own
 *   `provenance`.
 * @returns The interruption classification; see {@link TurnInterruption}.
 */
export function detectTurnInterruption(
  history: Content[],
  completedToolCallIds?: readonly string[],
  trailingSystemNotifications?: number,
): TurnInterruption {
  const boundary = recoveryHistoryBoundary(history, completedToolCallIds);
  // Trailing background notifications are not an unfinished turn: the daemon
  // persists each one before its automatic turn runs, so a notification whose
  // turn never ran leaves a `user` tail that nothing will ever answer. Left in
  // place it classifies as `interrupted_prompt`, which keeps the recovery
  // banner pinned on a session whose last real turn ended cleanly.
  // 末尾のバックグラウンド通知は未完了のターンではない: デーモンは自動ターンが走る前に通知を 1 件ずつ
  // 永続化するので、ターンが走らなかった通知は、誰も決して応答しない `user` の末尾を残す。そのままにすると
  // `interrupted_prompt` に分類され、最後の本当のターンが正常に終わったセッションに回復バナーが
  // 出続けてしまう。
  const end = effectiveHistoryEnd(history, trailingSystemNotifications);
  if (boundary >= end) return { kind: 'none' };
  const last = history[end - 1];
  if (!last) {
    return { kind: 'none' };
  }

  if (last.role === 'user') {
    const trailingUserEntries: Content[] = [];
    // Walk from the REAL end, not the trimmed one, while the verdict above
    // still reads `history[end - 1]`. The Retry send path
    // (`stripOrphanedUserEntriesFromHistory`) pops the ENTIRE trailing user
    // run, including marked directory context that must be replayed with input.
    // Its structural break-guard is `isSystemReminderContent`, which is false
    // for an envelope — so the re-submission has to carry every entry the
    // strip removes. Collecting from `end - 1` instead would drop a
    // recorded-but-undelivered notification from live history permanently:
    // `enqueueBackgroundNotification` short-circuits on
    // `persistedBackgroundNotificationTaskIds`, which `collectSessionTurnState`
    // primes from the transcript itself, so nothing re-delivers it.
    // 上の判定はまだ `history[end - 1]` を読んでいるが、ここでは切り詰め後ではなく「本当の」末尾から遡る。
    // Retry の送信経路（`stripOrphanedUserEntriesFromHistory`）は、入力と一緒に再送しなければならない
    // 印付きのディレクトリ情報も含め、末尾に連続する user エントリを「すべて」取り除く。その構造的な
    // 停止条件は `isSystemReminderContent` で、エンベロープに対しては false なので、再送には取り除かれる
    // すべてのエントリを含めなければならない。`end - 1` から集めると、記録済みだが未配信の通知が
    // ライブ履歴から永久に失われてしまう: `enqueueBackgroundNotification` は
    // `persistedBackgroundNotificationTaskIds` で早期に打ち切り、それは `collectSessionTurnState` が
    // トランスクリプト自体から初期化するので、それを再配信するものが無くなる。
    for (let i = history.length - 1; i >= boundary; i--) {
      const entry = history[i];
      if (!entry || entry.role !== 'user') {
        break;
      }
      // Structural reminder entries are not orphaned turns; the strip pass
      // refuses to pop them, so re-submitting would duplicate the prompt.
      // The same holds for session multi-agent envelope entries.
      // 構造的なリマインダーのエントリは取り残されたターンではない。取り除き処理はそれらを pop しないので、
      // 再送するとプロンプトが重複してしまう。セッションのマルチエージェントのエンベロープも同様。
      if (isSystemReminderContent(entry) || isAgentEnvelopeContent(entry)) {
        break;
      }
      // 【補足】unshift は配列の先頭に追加する。末尾から遡っているので、これで古い順の並びになる。
      trailingUserEntries.unshift(entry);
    }
    // 【補足】末尾が構造的な system-reminder で、集めた user エントリがディレクトリ情報だけなら、
    // 未応答の本物の入力は無いので none。
    if (
      isSystemReminderContent(last) &&
      trailingUserEntries.every(isApiHistoryDirectoryContext)
    ) {
      return { kind: 'none' };
    }
    // Capture every part, including any per-turn system-reminder parts riding
    // alongside the prompt. The Retry send path does not re-inject per-turn
    // reminders, so replaying them keeps the continued turn complete. When a
    // continuation includes tool results, keep functionResponse parts first:
    // Anthropic-compatible backends require tool_result blocks before text.
    // プロンプトに同乗しているターンごとの system-reminder パートも含め、すべてのパートを取り込む。
    // Retry の送信経路はターンごとのリマインダーを再注入しないので、それらも再送することで継続ターンが
    // 完全なものになる。継続にツール結果が含まれる場合は functionResponse パートを先頭に置く:
    // Anthropic 互換のバックエンドは tool_result ブロックがテキストより前にあることを要求するため。
    const allParts = trailingUserEntries.flatMap((entry) => entry.parts ?? []);
    const parts = [
      ...allParts.filter((part) => part.functionResponse),
      ...allParts.filter((part) => !part.functionResponse),
    ];
    if (parts.length === 0) {
      return { kind: 'none' };
    }
    // Public helper boundary: callers may pass raw history, so return detached
    // parts even when current continuation callers only read them.
    // 公開ヘルパーの境界: 呼び出し側は生の履歴を渡すことがあるので、現在の継続処理の呼び出し側が
    // 読むだけであっても、元の履歴から切り離した（structuredClone で深くコピーした）パーツを返す。
    return { kind: 'interrupted_prompt', parts: structuredClone(parts) };
  }

  if (last.role === 'model') {
    // Nothing follows the final entry, so every id'd functionCall in it is
    // by definition unanswered. Calls without an id can't be paired on the
    // wire at all — the repair pass skips them too — so they're ignored.
    // 最後のエントリの後には何も続かないので、そこに含まれる ID 付きの functionCall はすべて定義上
    // 未応答である。ID の無い呼び出しはそもそもワイヤ上でペアにできない — 補修処理もそれらを飛ばす —
    // ので無視する。
    const danglingCalls: Array<{ callId: string; name: string }> = [];
    for (const part of last.parts ?? []) {
      const fc = part.functionCall;
      if (fc?.id) {
        danglingCalls.push({ callId: fc.id, name: fc.name ?? 'unknown' });
      }
    }
    if (danglingCalls.length > 0) {
      return { kind: 'interrupted_turn', danglingCalls };
    }
  }

  return { kind: 'none' };
}

/**
 * Build the error `functionResponse` parts that close the dangling
 * `functionCall`s of an `interrupted_turn`. Shape matches the repair pass's
 * synthesized responses (`applyRepair` in llm-chat.ts) so downstream
 * dedup and telemetry treat both identically.
 *
 * 日本語
 * `interrupted_turn` の未応答の `functionCall` を閉じる、エラーの `functionResponse` パートを作る。
 * 形は補修処理が合成する応答（llm-chat.ts の `applyRepair`）と同じにしてあり、後段の重複排除と
 * テレメトリが両者をまったく同じに扱えるようにしている。
 *
 * （@param danglingCalls の訳）{@link detectTurnInterruption} が返した未応答の呼び出し。
 * （@param reason の訳）各応答に入れるエラー文。補修処理との一貫性のため、呼び出し側は
 *   `ORPHAN_TOOL_USE_REPAIR_REASON` を渡す。
 * （@returns の訳）未応答の呼び出し 1 件につき 1 つの `functionResponse` パート（入力と同じ順序）。
 *
 * 【補足】呼び出し元: session-recovery.ts（再開時の継続パーツ作成）、llm-chat.ts。
 * 分割代入 `({ callId, name }) => ...` で配列要素のプロパティを直接引数として受け取っている。
 *
 * @param danglingCalls - The unanswered calls from {@link detectTurnInterruption}.
 * @param reason - Error text placed in each response; callers pass
 *   `ORPHAN_TOOL_USE_REPAIR_REASON` for consistency with the repair pass.
 * @returns One `functionResponse` part per dangling call, in input order.
 */
export function buildSyntheticToolResponseParts(
  danglingCalls: Array<{ callId: string; name: string }>,
  reason: string,
): Part[] {
  return danglingCalls.map(({ callId, name }) => ({
    functionResponse: { id: callId, name, response: { error: reason } },
  }));
}

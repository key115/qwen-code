/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントチーム（リーダー＝lead が子エージェント＝member を起動して協調させる機能）
// の「メンバー＝継続チェーン（continuation chain）」という考え方を実装する読み取り専用ユーティリティ群。
// - 呼び出しキー（call key）・ブロードキャスト/メンバーメッセージ ID の決定的な生成（リプレイしても同じ ID になる）
// - メンバーの各実行（run）の最初の指示に付ける <team-member> 前置き（preamble）の生成と判定
// - リーダーがコミット済みの child_run レコードからチェーン（起動→継続→継続…）を組み立てる HostedChildChains
// - メンバーの生存状態（HostedMemberView）や「開始しなかった継続」の説明文の生成
// 主な利用元: hosted-team-session.ts、hosted-session-message-session.ts、hosted-session-command-session.ts、
// hosted-child-agent-session.ts、hosted-workspace-tool-turn.ts、hosted-harness-session/turn.ts。
// 設計文書: docs/design/2026-10-11-managed-agent-team-mailbox.md
import { createHash } from 'node:crypto';
import {
  isChildSessionRun,
  parseChildRun,
  type ChildSessionRun,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { isTerminalRunState } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  parseSessionMessage,
  type SessionMessage,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-record.js';
import {
  MANAGED_TEAM_LIMITS,
  parseTeamPlan,
  parseTeamState,
  type TeamState,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-team-record.js';
import {
  assertManagedSessionDomainEnabled,
  assertManagedSessionDurableRef,
  type ManagedSessionDomain,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// H4e-b2 of #12827: what a team adds on top of H4d-b's Session messages —
// a member is its continuation chain, every run of that chain opens its
// instruction with who it is, and a broadcast's ids live where no single
// send or launch can reach them. Pure reads of the lead's committed
// records, shared by the team, child and message funnels and the tool
// turn. See docs/design/2026-10-11-managed-agent-team-mailbox.md.
//
// 日本語
// #12827 の H4e-b2: H4d-b のセッションメッセージに加えてチームが追加するもの —
// メンバーとはその継続チェーンのことであり、チェーンの各実行は自分が誰かを名乗る文で
// 指示を書き始め、ブロードキャストの ID は単発の送信や起動では到達できない名前空間に置かれる。
// いずれもリーダーがコミット済みのレコードを純粋に読むだけで、チーム・子・メッセージの各経路
// （funnel）とツールターンで共有される。docs/design/2026-10-11-managed-agent-team-mailbox.md を参照。

/** The most members a roster holds, so the most positions a broadcast has. （名簿（roster）が保持できる最大メンバー数。したがってブロードキャストの宛先位置の最大数でもある） */
export const HOSTED_BROADCAST_POSITIONS = MANAGED_TEAM_LIMITS.maxMembers;

/**
 * The Turn half of a call key. A wake turn acknowledging a child result —
 * an acceptance, a blocked outcome or a crash continuation — collapses to a digest, so its keys
 * never grow across hops; every other Turn keys its calls by its prompt id
 * verbatim.
 *
 * 日本語
 * 呼び出しキーの「ターン」部分。子の結果（受理・ブロック・クラッシュ後の継続）を通知する
 * wake ターンのプロンプト ID はダイジェストに畳み込まれるので、ホップを重ねてもキーが伸び続けない。
 * それ以外のターンはプロンプト ID をそのままキーに使う。
 * 【補足】ダイジェストは SHA-256 の先頭 16 桁。':accept:notify' 等の接尾辞を持つ ID は
 * 前のターンのキーを含んで連鎖的に長くなるため、ハッシュ化して長さを固定している。
 */
export function hostedPromptKey(promptId: string): string {
  return promptId.endsWith(':accept:notify') ||
    promptId.endsWith(':blocked:notify') ||
    promptId.startsWith('wake-recovery:')
    ? createHash('sha256').update(promptId).digest('hex').slice(0, 16)
    : promptId;
}

/** A call's replay-stable key: `${promptKey}:${callId}`, always with a colon. （呼び出しのリプレイ安定キー。常にコロンを含む `${promptKey}:${callId}` 形式） */
export function hostedCallKey(promptId: string, callId: string): string {
  return `${hostedPromptKey(promptId)}:${callId}`;
}

/**
 * Decision 4: the continuation run id of one broadcast recipient. It has
 * no colon, while every single-send and launch run id is a call key, so a
 * provider call id can never mint it.
 *
 * 日本語
 * 決定 4: ブロードキャストの受信者 1 人分の継続 run ID。コロンを含まない一方、単発送信や
 * 起動の run ID はすべて呼び出しキー（コロンを含む）なので、プロバイダー（LLM）が返す
 * call ID が偶然この ID を作り出すことはない。
 * 【補足】`\0` 区切りでハッシュすることで、フィールドの連結による衝突（"ab"+"c" と "a"+"bc"）を防いでいる。
 */
export function broadcastRunId(
  promptId: string,
  callId: string,
  position: number,
): string {
  return `bcast_${createHash('sha256')
    .update(`${hostedPromptKey(promptId)}\0${callId}\0${position}`)
    .digest('hex')
    .slice(0, 32)}`;
}

/**
 * Decision 4: the message id of one broadcast recipient. Single sends
 * mint `msg_` ids, so `msgb_` never meets them.
 *
 * 日本語
 * 決定 4: ブロードキャストの受信者 1 人分のメッセージ ID。単発送信は `msg_` の ID を
 * 発行するので、`msgb_` と衝突することはない。
 */
export function broadcastMessageId(params: {
  readonly senderSessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly position: number;
}): string {
  return `msgb_${createHash('sha256')
    .update(
      `${params.senderSessionId}\0${params.turnId}\0${params.callId}\0${params.position}`,
    )
    .digest('hex')
    .slice(0, 32)}`;
}

/** The id prefix under which only a lead's member messages live (decision 8). （リーダーのメンバーメッセージだけが置かれる ID 接頭辞（決定 8）） */
export const MEMBER_MESSAGE_ID_PREFIX = 'msgc_';

/**
 * Decision 8 (b3c): the message id of one member message's recipient. The
 * lead alone mints it while it executes a `member_message` command:
 * `msgc_` + 32 hex of sha256(`leadSessionId \0 commandId \0 position`),
 * where `position` is the recipient's 1-based roster position. Digesting
 * the command id lets a re-driven `execute` probe which positions the
 * first run already sent, exactly as H4e-b2's broadcast recovery does.
 *
 * 日本語
 * 決定 8（b3c）: メンバーメッセージの受信者 1 人分のメッセージ ID。`member_message` コマンドを
 * 実行中のリーダーだけが発行する: `msgc_` + sha256(`leadSessionId \0 commandId \0 position`) の 16 進 32 桁。
 * position は受信者の名簿上の位置（1 始まり）。コマンド ID をダイジェストに含めるので、
 * `execute` を再実行（re-drive）したとき、最初の実行がどの位置まで送信済みかを調べられる。
 * これは H4e-b2 のブロードキャスト復旧と同じ方式である。
 */
export function memberMessageId(params: {
  readonly leadSessionId: string;
  readonly commandId: string;
  readonly position: number;
}): string {
  return `${MEMBER_MESSAGE_ID_PREFIX}${createHash('sha256')
    .update(`${params.leadSessionId}\0${params.commandId}\0${params.position}`)
    .digest('hex')
    .slice(0, 32)}`;
}

/**
 * Decision 8's bounds: member messages share H4d-b's 8 in flight and 64
 * per run on the recipient's head with the lead's own messages, and take
 * at most 4 in flight and 16 in all per receiving run, so the lead always
 * keeps room for its own.
 *
 * 日本語
 * 決定 8 の上限: メンバーメッセージは、受信者のチェーン先頭（head）における H4d-b の
 * 「同時配送中 8 件・1 実行あたり 64 件」の枠をリーダー自身のメッセージと共有する。そのうえで
 * 受信する 1 実行あたり同時配送中 4 件・合計 16 件までに抑え、リーダー自身の分の枠を常に残す。
 */
export const HOSTED_MEMBER_MESSAGE_IN_FLIGHT = 4;
export const HOSTED_MEMBER_MESSAGE_PER_RUN = 16;

// 【補足】メンバーの前置き本文（英語のプロンプト文字列。LLM にそのまま渡るので変更不可）。
// 要旨: 「あなたはチームのメンバーで、起動した親がリーダー。最後に受けた指示への回答が結果になる。
// リーダーに質問するときは send_message で to "parent" を使う」。
const PREAMBLE_BODY_HEAD =
  'You are a member of this team. Your parent, the agent that launched you, is the team leader. Your result is your answer to the last instruction you receive: if another message from the leader arrives after you have answered, your answer to it becomes your whole result, so answer it in full and repeat anything from your earlier answers the leader still needs. To ask the leader something, use send_message with to "parent"; its reply reaches you after you have answered, as your next instruction.';

// 【補足】session_command ドメインが無効なとき（メンバー間メッセージやタスクボード編集ができないとき）に付ける一文。
const PREAMBLE_TAIL_NO_COMMANDS =
  "You cannot message other members or edit the team's task board.";

/**
 * H4e-b3 decision 5: what the body adds for a plan-mode run, in the
 * build before b3d — it never names `exit_plan_mode`, which this build
 * does not declare.
 *
 * 日本語
 * H4e-b3 決定 5: プランモードの実行で本文に追加する文（b3d より前のビルド向け）。
 * このビルドでは宣言していない `exit_plan_mode` ツールには言及しない。
 */
const PLAN_MODE_BODY =
  'You are in plan mode until the leader approves your plan: your calls may only read, and the decision arrives as your next instruction.';

/**
 * Decision 5: the fixed text every instruction of a member's chain opens
 * with. Names are sanitized to `[a-z0-9-]`, so they need no escaping.
 * H4e-b3 decision 5: the open tag carries `plan-mode="required"` while
 * the member's runs are plan-required (decision 9's composition rule).
 * The wording near the end also follows what the member can do: with
 * `session_command` disabled the member can neither message other
 * members nor edit the task board, and the body says so; with it
 * enabled this build carries both the board commands (b3b) and member
 * messages (b3c), so the closing sentence lifts entirely. The body is
 * composed with explicit single-space separators, so the default
 * commands-enabled non-plan-mode shape — the only build with no
 * trailing clause at all — never ends in whitespace.
 *
 * 日本語
 * 決定 5: メンバーのチェーンのすべての指示の先頭に付ける固定テキスト。名前は `[a-z0-9-]` に
 * 無害化済みなので、エスケープは不要。
 * H4e-b3 決定 5: メンバーの実行がプラン必須（決定 9 の合成規則）である間、開始タグに
 * `plan-mode="required"` を付ける。
 * 末尾付近の文言もメンバーができることに合わせる: `session_command` が無効なら、メンバーは
 * 他メンバーへのメッセージ送信もタスクボード編集もできないので本文でそう伝える。有効なら
 * このビルドはボードコマンド（b3b）とメンバーメッセージ（b3c）の両方を持つため、最後の一文はまるごと外す。
 * 本文は明示的な半角スペース 1 つで連結するので、末尾句を一切持たない唯一の形である
 * 「コマンド有効・非プランモード」のデフォルトでも、末尾が空白で終わることはない。
 * 【補足】assertManagedSessionDomainEnabled() は無効なら例外を投げる関数なので、
 * try/catch で「有効かどうか」の真偽値に変換している（機能フラグの確認）。
 */
export function teamMemberPreamble(
  member: {
    readonly name: string;
    readonly teamName: string;
  },
  planMode: boolean = false,
): string {
  let commandsEnabled = false;
  try {
    assertManagedSessionDomainEnabled('session_command');
    commandsEnabled = true;
  } catch {
    commandsEnabled = false;
  }
  const attribute = planMode ? ' plan-mode="required"' : '';
  let body = PREAMBLE_BODY_HEAD;
  if (!commandsEnabled) body += ' ' + PREAMBLE_TAIL_NO_COMMANDS;
  if (planMode) {
    body += ' ' + PLAN_MODE_BODY;
    try {
      assertManagedSessionDomainEnabled('team_plan');
      body += ' Submit your plan with exit_plan_mode, then end your turn.';
    } catch {
      // Rollback keeps the read restriction without advertising an absent tool.
      // （上の行の訳）ロールバック（team_plan 無効）時は「読み取りのみ」の制約は残しつつ、存在しないツールの案内はしない。
    }
  }
  return `<team-member name="${member.name}" team="${member.teamName}"${attribute}>\n${body}\n</team-member>\n\n`;
}

// 【補足】前置きブロックの厳格な書式（正規表現）。名前・チーム名は小文字英数字とハイフンのみ、
// 本文に '<' を含まず、閉じタグの後に空行が続く形だけを受け付ける。
const PREAMBLE_FORM =
  /^<team-member name="[a-z0-9]+(?:-[a-z0-9]+)*" team="[a-z0-9]+(?:-[a-z0-9]+)*"(?: plan-mode="required")?>\n[^<]*\n<\/team-member>\n\n/;

/**
 * Decision 9: the plan-mode attribute, read more widely than the member
 * preamble's form — any unescaped block that carries it restricts the
 * run, whatever its body says. A continuation's history is XML-escaped
 * (`&lt;`), so a literal tag is always the run's own block; matching the
 * opening tag alone, without the body's form, also fails closed on a
 * block whose body this build would not recognize.
 *
 * 日本語
 * 決定 9: プランモード属性は、メンバー前置きの書式より広く読み取る — 属性を持つ
 * エスケープされていないブロックがあれば、本文が何であれその実行を制限する。継続の履歴は
 * XML エスケープ（`&lt;`）されているので、生のタグは常にその実行自身のブロックである。
 * 本文の書式を問わず開始タグだけで照合するので、このビルドが認識できない本文のブロックに対しても
 * 安全側（制限する側）に倒れる（fail closed）。
 */
const PLAN_MODE_TAG =
  /<team-member name="[a-z0-9]+(?:-[a-z0-9]+)*" team="[a-z0-9]+(?:-[a-z0-9]+)*" plan-mode="required">/;

/** Whether a run's first input carries an unescaped plan-mode block. （実行の最初の入力が、エスケープされていないプランモードのブロックを含むかどうか） */
export function hasPlanModeBlock(text: string): boolean {
  return PLAN_MODE_TAG.test(text);
}

/**
 * The text of an input's published body. The `/prompt` route stores its
 * message as an array of content parts, while funnels writing their own
 * inputs (child results, notifications, messages) store a bare `{text}`.
 *
 * 日本語
 * 入力の公開済み本文のテキスト。`/prompt` ルートはメッセージをコンテンツパーツの配列として
 * 保存し、独自に入力を書く経路（子の結果・通知・メッセージ）は素の `{text}` を保存する。
 * 【補足】配列なら text を持つパーツを改行で連結し、どちらの形でもなければ undefined を返す。
 */
export function inputBodyText(body: unknown): string | undefined {
  if (Array.isArray(body)) {
    const parts: string[] = [];
    for (const part of body) {
      const text =
        typeof part === 'object' &&
        part !== null &&
        typeof (part as Record<string, unknown>)['text'] === 'string'
          ? ((part as Record<string, unknown>)['text'] as string)
          : undefined;
      if (text !== undefined) parts.push(text);
    }
    return parts.length > 0 ? parts.join('\n') : undefined;
  }
  if (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as Record<string, unknown>)['text'] === 'string'
  ) {
    return (body as Record<string, unknown>)['text'] as string;
  }
  return undefined;
}

/**
 * Decision 9's composition rule: whether a member's next run composes in
 * plan mode — its roster entry is plan-required and the lead holds no
 * approved plan of that member of that team yet. `team_plan` stays
 * disabled until b3d, so nothing here commits; the read keeps plan mode
 * on a b3d journal reopened by this build (decision 5's rollback floor).
 *
 * 日本語
 * 決定 9 の合成規則: メンバーの次の実行をプランモードで合成するかどうか — 名簿エントリが
 * プラン必須で、かつリーダーがそのチームのそのメンバーの承認済みプランをまだ持っていない場合。
 * `team_plan` は b3d まで無効なのでここで何かがコミットされることはないが、この読み取りにより、
 * b3d のジャーナルをこのビルドで開き直した場合でもプランモードが維持される（決定 5 のロールバック下限）。
 */
export function memberPlanModeRequired(
  team: TeamState,
  plans: ReadonlyArray<{ readonly record: unknown }>,
  memberName: string,
): boolean {
  if (team.lifecycle === 'deleted') return false;
  const member = team.members.find((each) => each.name === memberName);
  if (member === undefined || !member.planModeRequired) return false;
  return !plans.some((entry) => {
    const plan = parseTeamPlan(entry.record);
    return (
      plan.teamId === team.teamId &&
      plan.member === memberName &&
      plan.decision === 'approved'
    );
  });
}

/**
 * The text after a launch's `[description]` wrapper and blank line, or
 * after a continuation's `Your next instruction:` marker — whichever
 * gives this run's own unescaped start. History before the marker is
 * escaped, so only the run's own block can match a preamble form. This
 * one cut serves both callers that must see the same block: the boolean
 * gate and the identity parse (R1-9 — they must never disagree).
 *
 * 日本語
 * 起動時の `[description]` ラッパーと空行の後、または継続の `Your next instruction:` マーカーの後の
 * テキスト — いずれかが、その実行自身のエスケープされていない開始部分になる。マーカーより前の履歴は
 * エスケープされているので、前置きの書式に一致し得るのは実行自身のブロックだけである。
 * 同じブロックを見なければならない 2 つの呼び出し元（真偽値のゲートと名前の解析）が
 * この 1 つの切り出し処理を共有する（R1-9 — 両者の判定が食い違ってはならない）。
 * 【補足】lastIndexOf で「最後の」マーカーを探すのは、継続の入力に過去の指示が履歴として含まれるため。
 */
function memberPreambleBlockText(firstInput: string): string {
  const marker = 'Your next instruction:';
  const at = firstInput.lastIndexOf(marker);
  if (at >= 0) {
    return firstInput.slice(at + marker.length).replace(/^\s+/, '');
  }
  const wrapped = /^\[[\s\S]*?\]\n\n/.exec(firstInput);
  if (wrapped !== null) return firstInput.slice(wrapped[0].length);
  return firstInput;
}

/**
 * b3b decision 5: whether one run's first input declares member tools —
 * its instruction part opens with a well-formed preamble block, read
 * after a launch's `[description]` and its blank line, or after a
 * continuation's `Your next instruction:` marker (history before it is
 * escaped, so only the run's own block can match). A misread only ever
 * hides the tools: admission is the lead's, not the declaration's.
 *
 * 日本語
 * b3b 決定 5: ある実行の最初の入力がメンバー用ツールを宣言しているか — 指示部分が正しい形式の
 * 前置きブロックで始まるかを、起動時の `[description]` と空行の後、または継続の
 * `Your next instruction:` マーカーの後から読む（それより前の履歴はエスケープ済みなので、
 * 一致し得るのは実行自身のブロックだけ）。読み違えてもツールが隠れるだけで済む:
 * 参加の許可（admission）はリーダー側の判断であり、この宣言によるものではない。
 */
export function firstInputOpensWithMemberPreamble(firstInput: string): boolean {
  return PREAMBLE_FORM.test(memberPreambleBlockText(firstInput));
}

// 【補足】PREAMBLE_FORM と同じ文法に、名前・チーム名のキャプチャグループ（括弧）を付けた版。
const PREAMBLE_IDENTITY_FORM =
  /^<team-member name="([a-z0-9]+(?:-[a-z0-9]+)*)" team="([a-z0-9]+(?:-[a-z0-9]+)*)"(?: plan-mode="required")?>\n[^<]*\n<\/team-member>\n\n/;

/**
 * Decision 8 (b3c): who a run's first input says the member is — the name
 * and team its preamble block carries, cut the same way {@link
 * firstInputOpensWithMemberPreamble} cuts. The tool turn's local refusals
 * (self-addressing, `"leader"`) need the name before anything is sent.
 * Built on the same grammar source as the boolean gate, so
 * `firstInputOpensWithMemberPreamble(x) === true` exactly when
 * `memberPreambleIdentity(x) !== undefined`.
 *
 * 日本語
 * 決定 8（b3c）: ある実行の最初の入力が示すメンバーの正体 — 前置きブロックが持つ名前とチーム名を、
 * {@link firstInputOpensWithMemberPreamble} と同じ切り出し方で取り出す。ツールターンでの
 * ローカルな拒否（自分宛て、`"leader"` 宛て）は、何かを送信する前に名前を必要とする。
 * 真偽値のゲートと同じ文法から作っているので、`firstInputOpensWithMemberPreamble(x) === true` と
 * `memberPreambleIdentity(x) !== undefined` は常に一致する。
 */
export function memberPreambleIdentity(
  firstInput: string,
): { readonly name: string; readonly team: string } | undefined {
  const match = PREAMBLE_IDENTITY_FORM.exec(
    memberPreambleBlockText(firstInput),
  );
  return match === null ? undefined : { name: match[1]!, team: match[2]! };
}

/**
 * R1-10: the one read of a Session's first accepted input's text — an
 * OpenAI message-content array, or a plain {text} envelope for test-path
 * fixtures. A missing first input or a durable ref that is not a
 * 'managed-input' yields undefined; a read failure (malformed ref shape,
 * unreadable resource, unparsed body) propagates, so each caller keeps
 * its own fail direction on `undefined` vs on an exception.
 *
 * 日本語
 * R1-10: セッションで最初に受理された入力のテキストを読む唯一の処理 — OpenAI 形式の
 * メッセージコンテンツ配列、またはテスト用フィクスチャ向けの素の {text} 封筒。最初の入力が無い場合や、
 * 永続参照が 'managed-input' でない場合は undefined を返す。読み取りの失敗（参照の形が不正、
 * リソースが読めない、本文がパースできない）は例外として伝播させるので、各呼び出し元は
 * undefined の場合と例外の場合で、それぞれ独自にどちら側へ倒すかを決められる。
 * 【補足】引数の型は ManagedSession 全体ではなく必要なメソッドだけを構造的に列挙している
 * （TypeScript の構造的型付け。Java のように明示的な implements が無くても形が合えば渡せる）。
 */
export async function hostedFirstInputText(input: {
  readonly authority: {
    committedSequence: number;
    eventsInSequenceRange(
      from: number,
      through: number,
    ): ReadonlyArray<{
      readonly kind: string;
      readonly payload: Readonly<
        Partial<Record<string, ManagedSessionJsonValue>>
      >;
    }>;
  };
  readonly resources: {
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
}): Promise<string | undefined> {
  const first = input.authority
    .eventsInSequenceRange(1, input.authority.committedSequence)
    .find((event) => event.kind === 'input.accepted');
  const contentRef = first?.payload['contentRef'];
  if (contentRef === undefined) return undefined;
  const ref = assertManagedSessionDurableRef(contentRef, 'session first input');
  if (ref.kind !== 'managed-input') return undefined;
  const parsed: unknown = JSON.parse(
    (await input.resources.read(ref)).toString('utf8'),
  );
  return inputBodyText(parsed);
}

/**
 * Decision 5's replay evidence: whether a committed instruction is the
 * sent text alone, or one well-formed preamble block followed by it. The
 * block's form is read, never its wording, so a release that rewords the
 * preamble still recognizes what an earlier one committed.
 *
 * 日本語
 * 決定 5 のリプレイ証跡: コミット済みの指示が「送信テキストそのもの」か、
 * 「正しい形式の前置きブロック 1 つ＋送信テキスト」かを判定する。ブロックは書式だけを読み、
 * 文言は読まないので、前置きの文言を変えたリリースでも以前のリリースがコミットした内容を認識できる。
 */
export function isSentInstruction(committed: string, sent: string): boolean {
  if (committed === sent) return true;
  const block = PREAMBLE_FORM.exec(committed);
  return block !== null && committed.slice(block[0].length) === sent;
}

/** The lead's child Session runs, indexed once per call. （リーダーの子セッション実行（child run）を、呼び出しごとに一度だけ索引化したもの） */
// 【補足】byId は run ID → 実行、successors は「前任 run ID → その継続の一覧（コミット順）」。
// 起動（launch）を根として継続が枝分かれする木構造を表す（通常はほぼ一本道）。
export class HostedChildChains {
  private readonly byId = new Map<string, ChildSessionRun>();
  private readonly successors = new Map<string, ChildSessionRun[]>();

  constructor(records: ReadonlyArray<{ readonly record: unknown }>) {
    // Records come in their first commit's order, so a successor list
    // ends with the continuation committed last.
    // 【補足】（上の 2 行の訳）レコードは最初のコミット順に並んでいるので、
    // 後継リストの末尾は最後にコミットされた継続になる。
    for (const entry of records) this.add(entry.record);
  }

  /** Add a run committed during the call that owns this index. （このインデックスを所有する呼び出しの間にコミットされた実行を追加する） */
  add(record: unknown): void {
    const run = parseChildRun(record);
    if (!isChildSessionRun(run)) return;
    this.byId.set(run.childRunId, run);
    if (run.predecessorChildRunId !== null) {
      const list = this.successors.get(run.predecessorChildRunId) ?? [];
      list.push(run);
      this.successors.set(run.predecessorChildRunId, list);
    }
  }

  runs(): readonly ChildSessionRun[] {
    return [...this.byId.values()];
  }

  run(childRunId: string): ChildSessionRun | undefined {
    return this.byId.get(childRunId);
  }

  /** The launch a run's chain started from; a launch is its own root. （実行のチェーンの起点となった起動（launch）。起動はそれ自身が根になる） */
  root(childRunId: string): string {
    let id = childRunId;
    for (;;) {
      const predecessor = this.byId.get(id)?.predecessorChildRunId ?? null;
      if (predecessor === null) return id;
      id = predecessor;
    }
  }

  /**
   * The chain head as H4d-b's routing defines it: the newest continuation
   * that did not prove it never started. H4d-a decision 9 lets at most one
   * started continuation follow a run.
   *
   * 日本語
   * H4d-b のルーティングが定義するチェーン先頭（head）: 「開始しなかったことが証明されて
   * いない」最新の継続。H4d-a 決定 9 により、1 つの実行の後に続く「開始済み」の継続は高々 1 つ。
   * 【補足】根から後継を辿り、not_started_proven でない継続がある限り先へ進む。
   */
  head(childRunId: string): ChildSessionRun | undefined {
    let head = this.byId.get(childRunId);
    while (head !== undefined) {
      const next = (this.successors.get(head.childRunId) ?? []).find(
        (run) => run.run.execution !== 'not_started_proven',
      );
      if (next === undefined) return head;
      head = next;
    }
    return undefined;
  }

  /** The continuation of `childRunId` committed last, started or not. （`childRunId` の継続のうち最後にコミットされたもの（開始したかどうかは問わない）） */
  newestContinuation(childRunId: string): ChildSessionRun | undefined {
    const list = this.successors.get(childRunId);
    return list === undefined ? undefined : list[list.length - 1];
  }

  /**
   * The continuation its predecessor took just before this one. When there
   * is one, it had proved it never started by then, or routing would have
   * reached it instead (H4d-a decision 9).
   *
   * 日本語
   * この継続の直前に、前任の実行が作った継続。存在する場合、その時点で開始しなかったことが
   * 証明済みである（そうでなければルーティングはそちらに到達していたはず。H4d-a 決定 9）。
   */
  previousContinuation(childRunId: string): ChildSessionRun | undefined {
    const predecessor = this.byId.get(childRunId)?.predecessorChildRunId;
    if (predecessor === null || predecessor === undefined) return undefined;
    const list = this.successors.get(predecessor) ?? [];
    const index = list.findIndex((run) => run.childRunId === childRunId);
    return index > 0 ? list[index - 1] : undefined;
  }

  /** Every run of the chain a launch started, never-started ones included. （起動から始まるチェーンのすべての実行（開始しなかったものも含む）。深さ優先で列挙する） */
  chain(rootChildRunId: string): readonly ChildSessionRun[] {
    const runs: ChildSessionRun[] = [];
    const visit = (id: string) => {
      const run = this.byId.get(id);
      if (run === undefined) return;
      runs.push(run);
      for (const next of this.successors.get(id) ?? []) visit(next.childRunId);
    };
    visit(rootChildRunId);
    return runs;
  }
}

// 【補足】開いているチームの名簿上のメンバーと、そのチェーンの根（起動 run）の対応。
export interface HostedChainMember {
  readonly team: TeamState;
  readonly name: string;
  /** The roster entry's run: the launch the chain started from. （名簿エントリの実行: チェーンの起点となった起動） */
  readonly rootChildRunId: string;
}

/**
 * Decision 2: the member of the lead's open team whose chain a run belongs
 * to — its chain root on the open team's roster — or none.
 *
 * 日本語
 * 決定 2: 実行が属するチェーンの根が、リーダーの開いているチームの名簿上にあれば、そのメンバーを返す。
 * 無ければ undefined。
 */
export function hostedOpenTeamChainMember(
  teams: ReadonlyArray<{ readonly record: unknown }>,
  chains: HostedChildChains,
  childRunId: string,
): HostedChainMember | undefined {
  const root = chains.root(childRunId);
  for (const entry of teams) {
    const team = parseTeamState(entry.record);
    if (team.lifecycle === 'deleted') continue;
    const member = team.members.find((each) => each.childRunId === root);
    if (member !== undefined)
      return { team, name: member.name, rootChildRunId: root };
  }
  return undefined;
}

/** A member's liveness and what it can still take, read from its chain head. （チェーン先頭から読み取った、メンバーの生存状態と今後受け付けられる操作） */
export interface HostedMemberView {
  readonly head: ChildSessionRun | undefined;
  readonly state: 'running' | 'completed' | 'failed' | 'cancelled';
  /** Running, with a stop requested. （実行中で、停止が要求されている） */
  readonly stopping: boolean;
  /**
   * Stopping a continuation that has not attached a child Session yet: if
   * it ends without starting, the head goes back to its predecessor.
   *
   * 日本語
   * まだ子セッションを紐付けていない継続を停止中: 開始せずに終わると、先頭は前任の実行に戻る。
   */
  readonly stoppingBeforeStart: boolean;
  /** Settled after a stop was requested: completed, but never continued. （停止要求の後に確定した: 完了したが、継続はされない） */
  readonly stopRequestedCompletion: boolean;
  /** Completed with no stop requested: a message continues it. （停止要求なしで完了した: メッセージを送れば継続できる） */
  readonly continuable: boolean;
  /** The head's newest continuation, when it proved it never started. （先頭の最新の継続（開始しなかったことが証明済みの場合）） */
  readonly neverStarted: ChildSessionRun | undefined;
}

// 【補足】チェーンの根からメンバーの状態ビューを計算する。HostedMemberView の各フラグは
// チーム系ツール（メッセージ送信・継続・チーム削除など）の可否判定に使われる。
export function hostedMemberView(
  chains: HostedChildChains,
  rootChildRunId: string,
): HostedMemberView {
  const head = chains.head(rootChildRunId);
  // A rostered member always has a chain head. Treat a missing one as
  // running so callers fail closed by blocking continuation and deletion.
  // 【補足】（上の 2 行の訳）名簿上のメンバーには必ずチェーン先頭がある。無い場合は実行中として扱い、
  // 呼び出し側が継続や削除をブロックする安全側（fail closed）に倒れるようにする。
  const state: HostedMemberView['state'] =
    head?.run.state === 'settled'
      ? 'completed'
      : head?.run.state === 'failed' || head?.run.state === 'cancelled'
        ? head.run.state
        : 'running';
  // Every continuation the head took proved it never started, or the
  // newest that did not would be the head.
  // 【補足】（上の 2 行の訳）先頭が作った継続はすべて開始しなかったことが証明済みである
  // （そうでなければ、そのうち最新のものが先頭になっているはず）。
  const newest =
    head === undefined ? undefined : chains.newestContinuation(head.childRunId);
  return {
    head,
    state,
    stopping: state === 'running' && head?.stopRequested === true,
    stoppingBeforeStart:
      state === 'running' &&
      head?.stopRequested === true &&
      head.predecessorChildRunId !== null &&
      head.childSessionId === null,
    stopRequestedCompletion:
      state === 'completed' && head?.stopRequested === true,
    continuable:
      state === 'completed' &&
      head?.kind === 'child_agent' &&
      head.stopReason === 'completed' &&
      !head.stopRequested,
    neverStarted: newest,
  };
}

/** Why a continuation that never started ended, for the lead to read. （開始しなかった継続が終わった理由（リーダーが読むためのもの）） */
function neverStartedReason(run: ChildSessionRun): string {
  return run.stopReason ?? run.run.state;
}

/**
 * A run that proved it never started, as the lead must read it: the work
 * it carried did not arrive, nor did the messages sent to it while it
 * waited (H4d-b cancels a message to a run that ended before its
 * handover). A failed child sends no notification, so an answer or the
 * roster is how the lead learns of it. One cancelled before its start, at
 * a user's request (H4f), is told apart: that work may no longer be wanted.
 *
 * 日本語
 * 開始しなかったことを証明した実行を、リーダーが読むべき形で表したもの: 運んでいた作業は届かず、
 * 待機中に送られたメッセージも届いていない（H4d-b は、引き渡し前に終わった実行宛てのメッセージを
 * キャンセルする）。失敗した子は通知を送らないので、リーダーは回答か名簿でそれを知る。
 * ユーザーの要求で開始前にキャンセルされたもの（H4f）は区別する: その作業はもう不要かもしれないため。
 */
export interface HostedNeverStarted {
  readonly childRunId: string;
  /** Null for a launch: there is no earlier run to send to again. （起動の場合は null: 再送先となる以前の実行が無い） */
  readonly predecessorChildRunId: string | null;
  readonly reason: string;
  readonly cancelled: boolean;
  /** The messages sent to it, none of which arrived. （この実行宛てに送られたが、どれも届かなかったメッセージの数） */
  readonly lostMessages: number;
}

// 【補足】ChildSessionRun とリーダーの送信メッセージ一覧から HostedNeverStarted を組み立てる。
export function hostedNeverStarted(
  run: ChildSessionRun,
  messages: readonly SessionMessage[],
): HostedNeverStarted {
  return {
    childRunId: run.childRunId,
    predecessorChildRunId: run.predecessorChildRunId,
    reason: neverStartedReason(run),
    cancelled: run.run.state === 'cancelled',
    // b3c: a member message's sender is another member, so the
    // never-started note never tells the lead to send it again (decision 8).
    // 【補足】（上の 2 行の訳）b3c: メンバーメッセージの送信者は別のメンバーなので、
    // 「開始しなかった」旨の注記でリーダーに再送を促すことはない（決定 8）。そのため msgc_ は数えない。
    lostMessages: messages.filter(
      (message) =>
        message.childRunId === run.childRunId &&
        !message.messageId.startsWith(MEMBER_MESSAGE_ID_PREFIX),
    ).length,
  };
}

/** "never started (creation_failed)", or "was cancelled before it started
 * (stop_requested)". （「never started (creation_failed)」または「was cancelled before it started (stop_requested)」という文を作る） */
export function neverStartedPhrase(neverStarted: HostedNeverStarted): string {
  return neverStarted.cancelled
    ? `was cancelled before it started (${neverStarted.reason})`
    : `never started (${neverStarted.reason})`;
}

/** "1 message sent to it", "2 messages sent to it". （「1 message sent to it」「2 messages sent to it」のように単数・複数を切り替えた文を作る） */
export function messagesSentToIt(count: number): string {
  return `${count} message${count === 1 ? '' : 's'} sent to it`;
}

// 【補足】失われたメッセージについて「send_message の回答がすでに再送を求めていない場合に限り再送せよ」
// という LLM 向けの英文を組み立てる（単数・複数で it/them、its/their などを切り替える）。
export function lostMessagesAction(count: number): string {
  const them = count === 1 ? 'it' : 'them';
  return `${messagesSentToIt(count)} also did not arrive; resend ${them} only if ${count === 1 ? 'its' : 'their'} own send_message ${count === 1 ? 'answer has' : 'answers have'} not already asked you to resend ${them}`;
}

/**
 * "never started (creation_failed), so the work it carried did not
 * arrive, nor did 1 message sent to it" — said of a continuation.
 *
 * 日本語
 * 継続について述べる文: 「never started (creation_failed), so the work it carried did not
 * arrive, nor did 1 message sent to it」（開始しなかったので、運んでいた作業も 1 件のメッセージも届かなかった）。
 */
export function neverStartedClause(neverStarted: HostedNeverStarted): string {
  return (
    `${neverStartedPhrase(neverStarted)}, so the work it carried did not arrive` +
    (neverStarted.lostMessages > 0
      ? `, nor did ${messagesSentToIt(neverStarted.lostMessages)}`
      : '')
  );
}

/**
 * H4e-b2: what a committed send reached, as its answer must tell it. A
 * replay or a recovered answer reads it again, so it may find what the
 * first answer could not: the run the send reached has proved since that
 * it never started.
 *
 * 日本語
 * H4e-b2: コミット済みの送信が何に到達したか（その回答で伝えるべき内容）。リプレイや復旧された
 * 回答はこれを読み直すので、最初の回答では分からなかったこと — 送信が到達した実行が、
 * その後開始しなかったと証明されたこと — を見つける場合がある。
 */
export interface HostedRouteDetails {
  /** The open team member whose chain the send reached. （送信が到達したチェーンを持つ、開いているチームのメンバー） */
  readonly member?: { readonly name: string; readonly teamName: string };
  /** The run the send reached — the continuation it launched, or the
   * waiting run a message was queued for — never started, so the send did
   * not arrive. （送信が到達した実行（起動した継続、またはメッセージを待ち行列に入れた待機中の実行）が開始しなかったため、送信は届かなかった） */
  readonly ownNeverStarted?: HostedNeverStarted;
  /** The continuation taken just before the one the send launched, which
   * never started. （送信が起動した継続の直前に作られ、開始しなかった継続） */
  readonly previousNeverStarted?: HostedNeverStarted;
  /**
   * The message's own delivery ended, or must end, with no receipt —
   * cancelled before its handover, or rejected by its target — so it did
   * not arrive, though its run did not prove it never started. `chain`
   * says what a resend would meet: a chain that takes messages, one that
   * has ended, or one stopping a continuation that has not started yet.
   *
   * 日本語
   * メッセージ自体の配送が受領証なしで終わった（または終わるはずの）場合 — 引き渡し前にキャンセルされたか、
   * 対象に拒否された — ので届いていないが、実行自体は開始しなかったと証明されてはいない。
   * `chain` は再送した場合に何に当たるかを示す: メッセージを受け付けるチェーン（open）、
   * 終了したチェーン（ended）、まだ開始していない継続を停止中のチェーン（settling/stopping）。
   */
  readonly deliveryFailed?: {
    readonly state: 'cancelled' | 'rejected';
    readonly chain: 'open' | 'ended' | 'settling' | 'stopping';
  };
  /** The relay gave up without proving whether the message arrived. （中継（relay）がメッセージの到達を証明できないまま諦めた） */
  readonly deliveryUnconfirmed?: true;
}

// 【補足】送信（メッセージまたは継続）について HostedRouteDetails を計算する。
// send_message ツールの回答文を作る側（hosted-session-message-session.ts など）から呼ばれる。
// デフォルト引数 chains は、呼び出し元が既に索引を持っていれば再利用できるようにするためのもの。
export function hostedRouteDetails(
  authority: {
    extensionRecordsInDomain(
      domain: ManagedSessionDomain,
    ): ReadonlyArray<{ readonly record: unknown }>;
  },
  route: {
    readonly kind: 'message' | 'continuation';
    readonly childRunId: string;
  },
  /** The id a message route was committed under: its delivery is read. （メッセージ経路をコミットしたときの ID: その配送状態を読む） */
  messageId?: string,
  chains = new HostedChildChains(
    authority.extensionRecordsInDomain('child_run'),
  ),
): HostedRouteDetails {
  const messages = outboundChildMessages(
    authority.extensionRecordsInDomain('session_message'),
  );
  const member = hostedOpenTeamChainMember(
    authority.extensionRecordsInDomain('team_state'),
    chains,
    route.childRunId,
  );
  const reached = chains.run(route.childRunId);
  const previous =
    route.kind === 'continuation'
      ? chains.previousContinuation(route.childRunId)
      : undefined;
  // A run that never started says more than the cancel H4d-b gives its
  // messages, so that note takes precedence. A message never handed over
  // to a run that ended or is being stopped is one the relay cancels
  // (H4d-b), so an answer written before that step already reads it so.
  // 【補足】（上の 4 行の訳）開始しなかった実行の注記は、H4d-b がそのメッセージに与えるキャンセルより
  // 多くを語るので優先する。終了済み・停止中の実行に引き渡されていないメッセージは中継が
  // キャンセルする（H4d-b）ので、その段階より前に書かれた回答でも既にキャンセル扱いで読む。
  const sentState =
    route.kind === 'message' &&
    messageId !== undefined &&
    reached !== undefined &&
    reached.run.execution !== 'not_started_proven'
      ? messages.find((message) => message.messageId === messageId)?.run
          .delivery?.state
      : undefined;
  const delivery =
    sentState === 'planned' &&
    reached !== undefined &&
    (isTerminalRunState(reached.run.state) || reached.stopRequested)
      ? 'cancelled'
      : sentState;
  const view =
    delivery === 'cancelled' || delivery === 'rejected'
      ? hostedMemberView(chains, chains.root(route.childRunId))
      : undefined;
  // 【補足】`...(cond ? {...} : {})` を重ねて、該当する項目だけを持つオブジェクトを組み立てている。
  return {
    ...(member === undefined
      ? {}
      : { member: { name: member.name, teamName: member.team.name } }),
    ...(reached?.run.execution === 'not_started_proven'
      ? { ownNeverStarted: hostedNeverStarted(reached, messages) }
      : {}),
    ...(previous?.run.execution === 'not_started_proven'
      ? { previousNeverStarted: hostedNeverStarted(previous, messages) }
      : {}),
    ...((delivery === 'cancelled' || delivery === 'rejected') &&
    view !== undefined
      ? {
          deliveryFailed: {
            state: delivery,
            chain: view.stoppingBeforeStart
              ? ('settling' as const)
              : view.stopping
                ? ('stopping' as const)
                : isEndedMember(view)
                  ? ('ended' as const)
                  : ('open' as const),
          },
        }
      : {}),
    ...(delivery === 'unknown' ? { deliveryUnconfirmed: true as const } : {}),
  };
}

/** The lead's outbound messages to the child runs of one Session. （1 つのセッションにおける、リーダーから子の実行への送信メッセージ） */
export function outboundChildMessages(
  records: ReadonlyArray<{ readonly record: unknown }>,
): readonly SessionMessage[] {
  return records
    .map((entry) => parseSessionMessage(entry.record))
    .filter(
      (message) =>
        message.direction === 'outbound' && message.route === 'to_child',
    );
}

/**
 * Decision 7: whether an earlier call of the current Turn gave the member
 * work — a continuation of its chain that did not prove it never started,
 * or a message to one of its started runs that was not cancelled or
 * rejected. Both name their sending call's key, so the lead's records
 * decide it: a key belongs to the Turn when it starts with `turnPrefix`,
 * `${promptKey}:`. A prefix match is exact because no other Turn's prompt
 * key extends this one past a colon: a wake turn's `:accept:notify` or
 * `:blocked:notify` prompt id collapses to a digest (`hostedPromptKey`),
 * and every other prompt id is assigned whole.
 *
 * 日本語
 * 決定 7: 現在のターンのより前の呼び出しが、このメンバーに仕事を与えたかどうか — 開始しなかったと
 * 証明されていないチェーンの継続、またはキャンセル・拒否されていない開始済み実行へのメッセージ。
 * どちらも送信した呼び出しのキーを記録しているので、リーダーのレコードから判定できる:
 * キーが `turnPrefix`（`${promptKey}:`）で始まればそのターンのものである。前方一致で正確に判定できるのは、
 * 他のターンのプロンプトキーがコロンを挟んでこのキーを延長することがないから:
 * wake ターンの `:accept:notify` / `:blocked:notify` のプロンプト ID はダイジェストに畳み込まれ
 * （`hostedPromptKey`）、それ以外のプロンプト ID は丸ごと割り当てられる。
 */
export function givenWorkThisTurn(
  chains: HostedChildChains,
  rootChildRunId: string,
  messages: readonly SessionMessage[],
  turnPrefix: string,
): boolean {
  const chain = chains.chain(rootChildRunId);
  // A message to a continuation that never started never arrives (H4d-b
  // cancels it), so only the chain's runs that did start can take one.
  // 【補足】（上の 2 行の訳）開始しなかった継続へのメッセージは決して届かない（H4d-b がキャンセルする）ので、
  // メッセージを受け取れるのはチェーン中の開始した実行だけである。
  const ids = new Set(
    chain
      .filter((run) => run.run.execution !== 'not_started_proven')
      .map((run) => run.childRunId),
  );
  const fromThisTurn = (callKey: string | null) =>
    callKey !== null && callKey.startsWith(turnPrefix);
  return (
    chain.some(
      (run) =>
        run.predecessorChildRunId !== null &&
        run.run.execution !== 'not_started_proven' &&
        fromThisTurn(run.run.executionCallId),
    ) ||
    messages.some(
      (message) =>
        ids.has(message.childRunId) &&
        message.run.delivery?.state !== 'cancelled' &&
        message.run.delivery?.state !== 'rejected' &&
        fromThisTurn(message.run.executionCallId),
    )
  );
}

/**
 * Whether a run of the member's chain completed: it may have done a task's
 * work, so the member may be recorded on the task a call completes, as
 * #13846 records a completed member, whatever later runs of the chain did.
 *
 * 日本語
 * メンバーのチェーンのいずれかの実行が完了したかどうか: タスクの作業をした可能性があるので、
 * チェーンの後続の実行がどうであれ、#13846 が完了メンバーを記録するのと同様に、
 * 呼び出しが完了させるタスクにそのメンバーを記録してよい。
 */
export function hasCompletedRun(
  chains: HostedChildChains,
  rootChildRunId: string,
): boolean {
  return chains
    .chain(rootChildRunId)
    .some((run) => run.run.state === 'settled');
}

/**
 * What to do about the work a never-started continuation carried. Lost
 * messages are resent only when their own answers have not already asked.
 *
 * 日本語
 * 開始しなかった継続が運んでいた作業をどうするか（LLM への指示文）。失われたメッセージは、
 * その回答がまだ再送を求めていない場合に限り再送させる。
 */
export function neverStartedAction(
  neverStarted: HostedNeverStarted,
  owner: string,
): string {
  const work = neverStarted.cancelled
    ? `If that work is still wanted, send it again with send_message to "${owner}"`
    : `Send that work again with send_message to "${owner}"`;
  if (neverStarted.lostMessages === 0) return work;
  return `${work}; ${lostMessagesAction(neverStarted.lostMessages)}`;
}

/** A head that cannot take more work at all: it ended or is ending. （これ以上まったく仕事を受け付けられない先頭: 終了したか、終了しつつある） */
export function isEndedMember(view: HostedMemberView): boolean {
  return (
    view.state === 'failed' ||
    view.state === 'cancelled' ||
    view.stopping ||
    view.stopRequestedCompletion
  );
}

/** Whether a head still runs, stopping or not: `team_delete` waits for it. （先頭がまだ実行中か（停止中を含む）: `team_delete` はこれが終わるのを待つ） */
export function isRunningMember(view: HostedMemberView): boolean {
  return view.state === 'running';
}

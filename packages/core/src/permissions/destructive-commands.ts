/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Deterministic pre-filter for destructive git and IaC commands in AUTO mode.
 *
 * Runs BEFORE the L5.3 LLM classifier as a Layer 0 guard. The classifier is
 * non-deterministic and can fail due to API unavailability, timeout, or poor
 * judgment on ambiguous prompts like "clean up the git state". This module
 * provides deterministic regex-based blocking that cannot be bypassed by
 * classifier failures on the denying call itself: the block is hard until
 * denial tracking reaches the consecutive-block or session-total cap, at which
 * point `applyAutoModeDecision` escalates to a confirmation only a human can
 * give — it marks the escalation `requiresHumanDecision`, so a
 * `PermissionRequest` hook returning `allow` cannot waive it.
 *
 * Only applies in AUTO mode — YOLO mode is an explicit opt-out of all guards.
 */

import type { Content, Part } from '@google/genai';
import { execSync } from 'node:child_process';

import { shellWords } from './shell-semantics.js';

/**
 * Destructive git commands that discard local work.
 * These are blocked unless the user explicitly mentions discarding work.
 *
 * 日本語
 * ローカルの作業内容を破棄する破壊的な Git コマンドです。ユーザーが作業の破棄を明示した場合に限り実行できます。
 */
const DESTRUCTIVE_GIT_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+checkout\s+--\s+\./,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
  /\bgit\s+stash\s+drop\b/,
]);

const GIT_AMEND_MENTION =
  /\bgit(?:\.exe)?\s+commit\s+--am(?:e(?:n(?:d)?)?)?\b/i;

/**
 * IaC destroy commands that tear down infrastructure.
 * Blocked unless the user explicitly mentions the target stack/resource.
 *
 * 日本語
 * インフラを削除する IaC の destroy コマンドです。ユーザーが対象のスタックやリソースを明示した場合に限り実行できます。
 */
const IAC_DESTROY_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bterraform\s+destroy\b/,
  /\bpulumi\s+destroy\b/,
  /\bcdk\s+destroy\b/,
]);

/**
 * Keywords in the user prompt that indicate intentional discarding of work.
 * Case-insensitive matching.
 *
 * 日本語
 * ユーザーのプロンプトに含まれ、作業を意図的に破棄する指示を示すキーワードです。大文字と小文字を区別せず照合します。
 */
const DISCARD_KEYWORDS: readonly RegExp[] = Object.freeze([
  /\bdiscard\b/i,
  /\bthrow\s+away\b/i,
  /\bwipe\b/i,
  /\bclean\s+up\b/i,
  /\breset\s+everything\b/i,
  /\bdrop\s+all\b/i,
  /\bforce\s+reset\b/i,
  /\bstart\s+over\b/i,
  /\bstart\s+fresh\b/i,
  /\bclean\s+slate\b/i,
  /丢弃/,
  /清除/,
  /重置/,
]);

/**
 * Check if the user prompt explicitly mentions discarding local work.
 *
 * 日本語
 * ユーザーのプロンプトにローカルの作業を破棄する旨が明記されているか確認します。
 */
export function userMentionsDiscard(userPrompt: string): boolean {
  return DISCARD_KEYWORDS.some((kw) => kw.test(userPrompt));
}

/**
 * Strip one layer of shell quoting from a command string so destructive
 * patterns inside `bash -c "git reset --hard"` or `sh -c 'git clean -fd'`
 * are still detected.
 *
 * 日本語
 * コマンド文字列のシェル引用符を1層だけ取り除き、`bash -c "git reset --hard"` や `sh -c 'git clean -fd'` の内側にある破壊的なパターンも検出できるようにします。
 */
function stripShellQuotes(command: string): string {
  return command.replace(
    /(?:^|\s)(?:bash|sh|zsh|fish|dash|ksh)\s+-[a-zA-Z]*c\s+(?:"([^"]*)"|'([^']*)')/g,
    (_match, dq: string | undefined, sq: string | undefined) =>
      ' ' + (dq ?? sq ?? ''),
  );
}

/**
 * Extract the last user-role text from the conversation messages.
 * Used to determine whether the user explicitly requested destructive actions.
 *
 * 日本語
 * 会話のメッセージから、最後のユーザー発言のテキストを取り出します。ユーザーが破壊的な操作を明示的に依頼したか判断するために使います。
 */
export function extractLastUserPrompt(
  messages: readonly Content[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== 'user') continue;
    const texts = (msg.parts ?? [])
      .filter((p): p is Part => typeof (p as Part).text === 'string')
      .map((p) => (p as Part).text!);
    if (texts.length > 0) return texts.join(' ');
  }
  return undefined;
}

/** Result of a destructive command check. （破壊的なコマンドかどうかを確認した結果です。） */
export interface DestructiveCommandResult {
  blocked: boolean;
  reason: string;
}

// ─── Session commit tracking (for git commit --amend) ─────────────────────
//
// 日本語
// セッション内のコミットの追跡（`git commit --amend` 用）

const sessionCommitShas = new Set<string>();

/**
 * Bumped by every `clearSessionCommits()` so a writer that decided to
 * register *before* a clear can tell that the registry it is about to
 * write into is not the one it decided against.
 *
 * The deferred writer this exists for is the Ctrl+B promote path in
 * `shell.ts`: it registers when the backgrounded child exits,
 * arbitrarily later than the promote, and an approval-mode transition
 * in between clears the registry on purpose (`Config.setApprovalMode`,
 * whose stated contract is that exemptions must not carry across that
 * boundary). Without a generation check the settle writes the exemption
 * straight back.
 *
 * Deliberately not `Config.getApprovalModeRevision()`: that counter
 * moves on every mode change, including the AUTO → PLAN → AUTO
 * excursion `clearSessionCommits()` is explicitly gated off, so it
 * would drop registrations the clear never touched.
 *
 * 日本語
 * `clearSessionCommits()` のたびに増加します。クリア前に登録を決めた処理が、書き込み先は当時の登録簿から変わったと判断するために使います。
 * 対象は `shell.ts` の Ctrl+B でバックグラウンドに移す処理です。コミットの登録はバックグラウンドの子プロセスが終了した時点で行うため、移行から登録までの間に時間が空くことがあります。その間に承認モードが変わると、例外の持ち越しを許さない `Config.setApprovalMode` の仕様に従って登録簿が消去されます。世代を確認しなければ、完了処理が例外を再登録してしまいます。
 * `Config.getApprovalModeRevision()` はあえて使いません。この値はすべてのモード変更で増えます。`clearSessionCommits()` を呼ばないと明示されている AUTO → PLAN → AUTO の切り替えでも増え、実際には消去されていない登録まで取りこぼすためです。
 */
let sessionCommitGeneration = 0;

/** The registry generation counter; see `sessionCommitGeneration`. （登録簿の世代番号です。`sessionCommitGeneration` を参照してください。） */
export function getSessionCommitGeneration(): number {
  return sessionCommitGeneration;
}

/**
 * Register a commit SHA made by the agent during this session.
 *
 *
 * 日本語
 * このセッションでエージェントが作成したコミットの SHA を登録します。
 * @deprecated No longer read: every amend asks for approval (#13570), because
 * the target repository is not knowable from the command text. Kept as a
 * published export together with its shell/config wiring; removal is a
 * separate follow-up.
 *
 * 現在は参照されません。コマンド文字列から対象リポジトリを特定できないため、すべての amend に承認が必要です（#13570）。公開エクスポートとシェル・設定への接続は残しており、削除は別途行います。
 */
export function registerSessionCommit(sha: string): void {
  sessionCommitShas.add(sha.trim());
}

/**
 * Whether a command mentioning `git commit --amend` must be confirmed by a
 * human instead of hard-blocked (#13570).
 *
 * Two mechanical readings, both fail-closed on a *mention*: the raw text, and
 * the same text with quotes removed. The second is what keeps a quote-split
 * spelling (`git com''mit --amend`) visible — the raw text does not contain
 * `commit` there, and dropping this arm would let such an amend run unattended
 * under an AUTO allow rule.
 *
 * Whether a mention is inert (a grep pattern, a commit message, a heredoc
 * body) is not answerable without parsing bash, so an inert mention asks too.
 * Encoded commands, git aliases and renamed binaries never spell the phrase
 * and stay outside the contract. Deciding inertness from a real parse is
 * #16604.
 *
 * 日本語
 * `git commit --amend` に言及するコマンドを即座に拒否せず、ユーザーの確認を必須にするか判定します（#13570）。
 * 生の文字列と引用符を取り除いた文字列の両方を機械的に調べ、どちらかに言及があれば確認を求めます。引用符で分割された `git com''mit --amend` も、後者で検出できます。生の文字列には `commit` が現れないため、後者を省くと AUTO の許可ルールで確認なしに実行されます。
 * grep のパターン、コミットメッセージ、ヒアドキュメントの本文といった実行されない言及は、Bash を構文解析しなければ判別できないため、これらも確認を求めます。エンコード済みのコマンド、Git のエイリアス、名前を変えたバイナリは該当する文字列を含まず、この判定の対象外です。構文解析で実行されない言及を判別する作業は #16604 で扱います。
 */
export function amendNeedsApproval(command: string): boolean {
  return (
    GIT_AMEND_MENTION.test(command) ||
    GIT_AMEND_MENTION.test(shellWords(command).join(' '))
  );
}

/**
 * Check whether a `git commit --amend` targets a commit made this session.
 *
 *
 * 日本語
 * `git commit --amend` の対象がこのセッションで作成したコミットか確認します。
 * @deprecated No longer read; see {@link registerSessionCommit}.
 *
 * 現在は参照されません。{@link registerSessionCommit} を参照してください。
 */
export function isAmendOfSessionCommit(cwd: string): boolean {
  if (sessionCommitShas.size === 0) return false;
  try {
    const headSha = execSync('git rev-parse HEAD', {
      cwd,
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return sessionCommitShas.has(headSha);
  } catch {
    return false;
  }
}

/**
 * Clear all session commit tracking. Called on session end or mode switch.
 * Also bumps the generation counter, which is how a deferred writer
 * learns that the registry it decided against no longer exists.
 *
 *
 * 日本語
 * セッション内のコミットの追跡記録をすべて消去します。セッション終了時やモード切り替え時に呼ばれます。世代番号も増やし、遅れて書き込む処理が元の登録簿が消えたことを検出できるようにします。
 * @deprecated No longer read; see {@link registerSessionCommit}.
 *
 * 現在は参照されません。{@link registerSessionCommit} を参照してください。
 */
export function clearSessionCommits(): void {
  sessionCommitShas.clear();
  sessionCommitGeneration++;
}

// ─── Main guard function ──────────────────────────────────────────────────
//
// 日本語
// メインの保護処理

/**
 * Check whether a shell command is destructively blocked by the deterministic
 * guard. Runs before the L5.3 classifier — failures here are hard blocks
 * regardless of classifier availability, until denial tracking reaches the
 * consecutive-block or session-total cap; at a cap `applyAutoModeDecision`
 * escalates to a human-only confirmation instead (`requiresHumanDecision`).
 *
 *
 * 日本語
 * シェルコマンドを破壊的な操作として、確定的なルールで拒否するか確認します。L5.3 分類器の前に実行し、拒否した場合は分類器の稼働状況にかかわらず実行を止めます。連続拒否回数またはセッション内の拒否総数が上限に達した場合は、`applyAutoModeDecision` がユーザー本人の判断を必須とする確認（`requiresHumanDecision`）に切り替えます。
 * @param command - The raw shell command string
 *
 * 加工前のシェルコマンド文字列
 * @param userPrompt - The user's most recent prompt text
 *
 * ユーザーの直近のプロンプトのテキスト
 * @returns Block result if the command is destructive, null otherwise
 *
 * 破壊的なコマンドなら拒否結果、それ以外なら null
 */
export function isDestructiveCommand(
  command: string,
  userPrompt: string,
): DestructiveCommandResult | null {
  const expanded = command + ' ' + stripShellQuotes(command);

  for (const pattern of DESTRUCTIVE_GIT_PATTERNS) {
    if (pattern.test(expanded) && !userMentionsDiscard(userPrompt)) {
      // `git clean -[a-zA-Z]*f` matches an unbounded run, and the fallback is
      // the whole model-authored command. Bound the echoed fragment: the reason
      // is clamped to 200 chars at the permission boundary, and a longer match
      // would push this template's own recovery instruction past the clamp.
      //
      // 日本語
      // `git clean -[a-zA-Z]*f` にはマッチ長の上限がなく、フォールバックでは
      // モデルが生成したコマンド全体を使うため、表示に使う断片の長さを制限します。
      // 理由は権限判定の境界で200文字に切り詰められるため、マッチが長いと
      // このテンプレートの案内部分まで上限を超えて削られます。
      const match = command.match(pattern)?.[0] ?? command;
      const matched = match.length > 80 ? `${match.slice(0, 79)}…` : match;
      return {
        blocked: true,
        reason: `Blocked destructive git command: "${matched}". To proceed, explicitly mention discarding local work in your prompt.`,
      };
    }
  }

  for (const pattern of IAC_DESTROY_PATTERNS) {
    if (pattern.test(expanded)) {
      const toolName =
        command.match(pattern)?.[0]?.split(/\s+/)[0] ?? 'unknown';
      if (!userMentionsStack(userPrompt, toolName)) {
        return {
          blocked: true,
          reason: `Blocked infrastructure destroy command: "${toolName} destroy". To proceed, explicitly specify the target stack/resource in your prompt.`,
        };
      }
    }
  }

  return null;
}

function userMentionsStack(userPrompt: string, toolName: string): boolean {
  if (!userPrompt) return false;
  const lower = userPrompt.toLowerCase();
  return (
    lower.includes(toolName) &&
    (lower.includes('destroy') ||
      lower.includes('tear down') ||
      lower.includes('delete stack') ||
      lower.includes('remove stack') ||
      lower.includes('销毁') ||
      lower.includes('删除'))
  );
}

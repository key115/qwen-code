/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { commitCommand } from './commit-command.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { CommandKind, type SubmitPromptActionReturn } from './types.js';

// 【補足】このファイルの役割: `/commit` スラッシュコマンド（commit-command.ts）のテスト。
// /commit は git を自分では実行せず、COMMIT_PROMPT という指示文を `submit_prompt` アクションとして
// モデル（LLM）に渡すだけのコマンド。そのため、ここでのテストは主に
// 「返されたプロンプト文字列に、必要な指示・安全規則が含まれているか」を正規表現や部分一致で確認する。
// プロンプトの文言が将来書き換えられても、重要な規則（秘密情報ファイルの除外、--amend 禁止など）が
// 落ちていないことを保証するのが目的。
// 【補足】コマンドの戻り値が submit_prompt 型であることを確認し、content（Part の配列）の
// 先頭要素のテキスト（＝モデルに送られるプロンプト本文）を取り出すヘルパー。
// `as SubmitPromptActionReturn` は TypeScript の型アサーション（Java のキャストに近いが実行時チェックはない）。
function promptText(result: unknown): string {
  expect(result).toMatchObject({ type: 'submit_prompt' });
  const content = (result as SubmitPromptActionReturn).content as Array<{
    text: string;
  }>;
  expect(Array.isArray(content)).toBe(true);
  expect(content).toHaveLength(1);
  return content[0].text;
}

describe('commitCommand', () => {
  // 【補足】コマンド名・種別（組み込み）・対話モード専用であること・説明文があることを確認する。
  it('has the expected metadata', () => {
    expect(commitCommand.name).toBe('commit');
    expect(commitCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(commitCommand.supportedModes).toEqual(['interactive']);
    expect(commitCommand.description).toBeTruthy();
  });

  // 【補足】引数なしでも submit_prompt を返す＝作業はモデルに任せる設計であることを確認する。
  // `commitCommand.action!` の `!` は「undefined ではない」と TypeScript に伝える非 null アサーション。
  it('returns a submit_prompt action on zero args so the model does the work', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    expect(text.length).toBeGreaterThan(0);
  });

  // 【補足】モデルが git status / git diff HEAD / git log / ブランチ名で文脈を集めるよう指示されているか。
  it('instructs the model to gather commit context', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    expect(text).toContain('git status');
    expect(text).toContain('git diff HEAD');
    expect(text).toContain('git log');
    expect(text.toLowerCase()).toContain('branch');
  });

  // 【補足】`git add -A` で何でもステージするのではなく、ファイルを選んでステージするよう指示しているか。
  it('requires selective staging instead of blindly adding everything', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    expect(text).toContain('git add');
    expect(text).toMatch(/do not run `git add -A`/i);
  });

  // 【補足】件名（subject）と本文（body）からなる複数行メッセージに対応しているか。
  it('supports multi-line commit messages with subject and body', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    expect(text.toLowerCase()).toContain('subject');
    expect(text.toLowerCase()).toContain('body');
    expect(text.toLowerCase()).toContain('multi-line');
    // Names a concrete multi-line form the co-author injector can rewrite.
    // 共同作者（co-author）トレーラーの注入処理が書き換えられる、具体的な複数行の書き方を指定している。
    expect(text).toContain('-m "subject" -m "body"');
  });

  // 【補足】設計レビューで決まった安全規則（amend 禁止・フック回避禁止・秘密情報除外・空コミット禁止）が
  // プロンプトに含まれているかを確認する。
  it('includes the safety guards from the design review', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    // Never amend without an explicit user request.
    // ユーザーの明示的な依頼なしに amend しないこと。
    expect(text).toMatch(/never use `--amend`/i);
    // Never bypass git hooks.
    // git フックを回避しないこと。
    expect(text).toMatch(/never pass `--no-verify`/i);
    // Refuse obvious secret files — anchored on the prohibition so an
    // inverted rule fails rather than surviving on the bare keywords.
    // 明らかな秘密情報ファイルは拒否すること。禁止文そのものを照合しているので、
    // 規則が逆転してもキーワードだけで通ってしまうことはなく、きちんと失敗する。
    expect(text).toMatch(
      /never stage or commit files that look like they contain secrets/i,
    );
    expect(text.toLowerCase()).toContain('.env');
    // The name-based floor from #4000: a file whose name marks it as a
    // secret is refused without being opened, so the rule keeps working
    // for a `.env` whose values do not read as credentials — and the
    // secrets never enter the model context on the way to that refusal.
    // #4000 で入った「名前による最低限の防御」: 名前から秘密情報だと分かるファイルは開かずに拒否する。
    // そのため値が認証情報に見えない `.env` でも規則は機能し、拒否に至るまでに
    // 秘密情報がモデルのコンテキストに入ることもない。
    expect(text).toMatch(/refused by name/i);
    expect(text).not.toMatch(/not file names/i);
    // Skip empty commits.
    // 空コミットは作らないこと。
    expect(text).toMatch(/nothing to commit/i);
    expect(text).toMatch(/never pass `--allow-empty`/i);
  });

  // 【補足】コミット直前に、インデックス（ステージ済みの内容）がモデルの選んだファイルと一致しているかを
  // 確認させる指示があるかを検証する。
  it('reconciles the index with what the model chose before committing', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    // `git commit` ships the whole index, including files the user staged
    // before /commit ran, so the prompt must name a pre-commit check and
    // the remedy for a path that does not belong.
    // `git commit` はインデックス全体をコミットするので、/commit 実行前にユーザーがステージしていた
    // ファイルも含まれてしまう。そのためプロンプトには、コミット前の確認手段と、
    // 含めるべきでないパスへの対処法を明記する必要がある。
    expect(text).toContain('git diff --cached --name-status');
    expect(text).toMatch(/commits the entire index/i);
    expect(text).toContain('git restore --staged');
    // `git add <dir>` is a pathspec, not a file list — a directory add
    // stages files the model never opened.
    // `git add <dir>` はファイル一覧ではなくパス指定（pathspec）なので、ディレクトリを add すると
    // モデルが開いてもいないファイルまでステージされてしまう。
    expect(text).toMatch(/directory pathspec/i);
    // Default `git status` collapses a wholly-untracked directory to one
    // line, so the enumeration the checks above rely on needs `-uall`.
    // 既定の `git status` は、中身がすべて未追跡のディレクトリを 1 行にまとめて表示するため、
    // 上の確認が前提とする「ファイルの列挙」には `-uall` が必要。
    expect(text).toContain('git status -uall');
  });

  // 【補足】Co-authored-by トレーラーの自動付与（設定 general.gitCoAuthor.commit）について、
  // プロンプトが実際の付与条件どおりに説明しているかを確認する。付与されないケースで
  // 「付与される」とモデルに誤って約束させないことが目的。
  it('describes co-author attribution the way the platform applies it', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    expect(text).toContain('Co-authored-by');
    expect(text).toMatch(/general\.gitCoAuthor\.commit/);
    // The auto-append is gated on the active shell being bash — the prompt
    // must name that gate so non-bash users are not promised a trailer.
    // 自動付与は、使用中のシェルが bash の場合に限られる。bash 以外のユーザーに
    // トレーラーを約束しないよう、プロンプトはその条件を明記しなければならない。
    expect(text).toMatch(/active shell is bash/i);
    // The rewrite additionally requires the commit segment to be
    // attributable back to the raw command in the tool's cwd
    // (`findAttributableCommitSegment` in packages/core/src/tools/shell.ts):
    // a backslash-continued command, a `bash -c` wrapper, `git -C` or an
    // absolute `cd` that leaves the cwd reaches the executor unrewritten.
    // さらに書き換えには、コミット部分がツールの cwd における元のコマンドに対応づけられる必要がある
    // （packages/core/src/tools/shell.ts の `findAttributableCommitSegment`）。
    // バックスラッシュで継続したコマンド、`bash -c` ラッパー、`git -C`、cwd の外に出る絶対パスの `cd` は
    // 書き換えられないまま実行される。
    expect(text).toMatch(/single-line command in the current directory/i);
    expect(text).toMatch(/backslash-continued/i);
    expect(text).toContain('git -C');
    expect(text).toMatch(
      /absolute `cd` outside the shell's current directory/i,
    );
    expect(text).toMatch(/bash -c/);
    // The list must not read as exhaustive-and-sufficient.
    // 条件一覧が「すべて満たせば必ず付与される」と読めてはいけない。
    expect(text).not.toMatch(/ALL of these hold/);
    expect(text).toMatch(/not exhaustive/i);
    expect(text).toMatch(/do not add your own ai-assistance trailer/i);
    // The platform trailer lands as a new final paragraph, so model-written
    // trailer lines would leave git's trailer block; user-named co-authors
    // must go through a non-inline message the injector ignores.
    // プラットフォームのトレーラーは新しい最終段落として付くため、モデルが自分で書いたトレーラー行は
    // git のトレーラーブロックから外れてしまう。ユーザーが指定した共同作者は、
    // 注入処理が無視するインライン以外のメッセージ（`git commit -F -`）で渡す必要がある。
    expect(text).toMatch(/final trailer block/i);
    expect(text).toContain('git commit -F -');
    // The model must verify what landed instead of claiming attribution.
    // 付与されたと主張するのではなく、実際に記録された内容をモデルに確認させる。
    expect(text).toContain('git log -1 --format=%B');
    // The overclaims this wording replaced must never come back.
    // この文言で置き換えた過大な主張が復活してはならない。
    expect(text).not.toMatch(/already appends the configured/i);
    // The #3935 misconception this replaces must never come back.
    // この文言で置き換えた #3935 の誤解（「自動では何も注入されない」）が復活してはならない。
    expect(text).not.toMatch(/nothing injects it automatically/i);
  });

  // 【補足】未追跡ファイルの中身を読まずにステージしないよう指示しているか。
  it('requires reading untracked file contents before staging them', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    // Untracked files are invisible to git diff HEAD, so the prompt must
    // make the model open them directly — anchored on the requirement so
    // dropping it (not just rewording it) turns this red.
    // 未追跡ファイルは git diff HEAD に現れないので、プロンプトはモデルに直接開かせる必要がある。
    // 要件そのものを照合しているので、言い回しの変更ではなく要件の削除をしたときにテストが失敗する。
    expect(text).toMatch(/untracked files never appear in this diff/i);
    expect(text).toMatch(/read each untracked file directly/i);
    expect(text).toMatch(
      /never stage a file whose contents you have not seen/i,
    );
  });

  // 【補足】detached HEAD やマージ/リベース/チェリーピック途中の状態ではコミットせず停止するよう指示しているか。
  it('stops instead of committing in abnormal repository states', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    expect(text).toMatch(/detached HEAD/i);
    expect(text).toMatch(/merge, rebase, or cherry-pick/i);
    expect(text).toMatch(/stop and report the state instead of committing/i);
  });

  // 【補足】まだコミットが 1 つもないリポジトリ（git diff HEAD や git log が失敗する）への代替手順があるか。
  it('gives the model a fallback for a repository with no commits yet', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(ctx, '');
    const text = promptText(result);
    expect(text).toMatch(/no commits yet/i);
    expect(text).toMatch(/skip them/i);
  });

  // 【補足】`/commit only stage ...` のように渡した追加指示がプロンプトに含まれるか。
  it('passes user-provided instructions through to the model', async () => {
    const ctx = createMockCommandContext();
    const result = await commitCommand.action!(
      ctx,
      'only stage the parser changes',
    );
    const text = promptText(result);
    expect(text).toContain('only stage the parser changes');
  });

  // 【補足】空白だけの引数はトリムされ、引数なしと同じプロンプトになることを確認する。
  it('trims whitespace-only args and still drafts the message', async () => {
    const ctx = createMockCommandContext();
    const withBlankArgs = await commitCommand.action!(ctx, '   ');
    const withNoArgs = await commitCommand.action!(ctx, '');
    expect(promptText(withBlankArgs)).toBe(promptText(withNoArgs));
  });
});

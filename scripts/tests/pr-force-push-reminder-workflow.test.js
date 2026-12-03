/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: GitHub Actions ワークフロー
// .github/workflows/pr-force-push-reminder.yml の「中身の文字列」を検証するメタテスト。
// このワークフローは PR に force-push（履歴の書き換え）が行われたとき、
// 「レビュー中の PR では rebase/force-push しないで」というリマインダーコメントを自動投稿する。
// YAML を実際に GitHub 上で動かすことはできないため、ここでは YAML ファイルを
// テキストとして読み込み、安全上・運用上重要な記述が含まれているか（または含まれていないか）を
// toContain / not.toContain で固定（pin）している。
// AGENTS.md の方針により、このワークフローを変更したらこのテストも合わせて更新する必要がある。

// 【補足】ESM では CommonJS の __dirname が使えないため、import.meta.url（このファイル自身の
// file:// URL）からディレクトリを求め、2 階層上（scripts/tests → リポジトリルート）をルートとしている。
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

describe('pr force-push reminder workflow', () => {
  // 【補足】ワークフロー YAML を文字列として 1 回だけ読み込み、各 it で共有する。
  const workflow = readFileSync(
    path.join(repoRoot, '.github/workflows/pr-force-push-reminder.yml'),
    'utf8',
  );

  // 【補足】トリガーが pull_request_target の synchronize（PR ブランチへの push）だけであることを確認。
  // pull_request_target はベースリポジトリの権限（書き込みトークン）で動くため、
  // PR のコードをチェックアウトして実行すると悪意ある PR に権限を奪われる（pwn-request）危険がある。
  it('triggers only on pull_request_target synchronize', () => {
    expect(workflow).toContain('pull_request_target:');
    expect(workflow).toContain("- 'synchronize'");
    // Must not check out or run PR code: a github-script-only job needs no
    // checkout, which is what keeps pull_request_target safe from pwn-requests.
    // 日本語
    // PR のコードをチェックアウト・実行してはならない。github-script だけで完結するジョブには
    // checkout が不要であり、それこそが pull_request_target を pwn-request 攻撃から守っている。
    expect(workflow).not.toContain('actions/checkout');
  });

  // 【補足】フォーク先で勝手に動かないよう、本家リポジトリ（QwenLM/qwen-code）限定の条件があるか確認。
  it('only runs on the upstream repo', () => {
    expect(workflow).toContain("github.repository == 'QwenLM/qwen-code'");
  });

  // 【補足】コメント投稿 API に必要な最小権限（contents 読み取り、issues/pull-requests 書き込み）が
  // 宣言されているか確認。
  it('grants the permissions the comment endpoints need', () => {
    expect(workflow).toContain("contents: 'read'");
    expect(workflow).toContain("issues: 'write'");
    expect(workflow).toContain("pull-requests: 'write'");
  });

  it('uses no concurrency group so no push event is ever dropped', () => {
    // GitHub keeps at most one pending run per concurrency group, so a group
    // could cancel a still-pending force-push run before it posts. Idempotency
    // comes from the marker instead, so there must be no concurrency block.
    // 日本語
    // GitHub は 1 つの concurrency グループにつき保留中の実行を最大 1 つしか保持しないため、
    // グループを設定すると、まだ保留中の force-push 用の実行がコメント投稿前にキャンセルされうる。
    // 重複投稿の防止（冪等性）は代わりにマーカー文字列で実現するので、concurrency ブロックは置いてはならない。
    expect(workflow).not.toContain('concurrency:');
    expect(workflow).not.toContain('cancel-in-progress');
  });

  // 【補足】ジョブのタイムアウト（5 分）と、サプライチェーン攻撃対策として
  // github-script アクションをタグではなくコミット SHA で固定（pin）していることを確認。
  it('bounds the job and pins the github-script action by SHA', () => {
    expect(workflow).toContain('timeout-minutes: 5');
    expect(workflow).toContain(
      'actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3',
    );
  });

  // 【補足】push イベントの before/after SHA が無い、または全桁 0（ブランチ新規作成など）の場合に
  // 比較処理をスキップするガードがあるか確認。これが無いと compare API が無意味な呼び出しで失敗する。
  it('guards against missing or zero before/after SHAs', () => {
    expect(workflow).toContain('!before || !after || /^0+$/.test(before)');
  });

  it('skips bot and known-automation pushes', () => {
    // GitHub Apps arrive as sender.type Bot; the autofix bot force-pushes via a
    // PAT as a User account, so its login must be skipped explicitly.
    // 日本語
    // GitHub App からの push は sender.type が Bot として届く。一方 autofix ボットは
    // PAT（個人アクセストークン）を使い User アカウントとして force-push するため、
    // そのログイン名を明示的にスキップ対象にしなければならない。
    expect(workflow).toContain(
      "sender?.type === 'Bot' || KNOWN_AUTOMATION.has(sender?.login)",
    );
    for (const login of [
      'qwen-code-review-bot',
      'qwen-code-dev-bot',
      'github-actions',
      'github-actions[bot]',
      'gemini-cli-robot',
    ]) {
      expect(workflow).toContain(`'${login}'`);
    }
  });

  it('detects force-pushes with a 3-dot compare on the base repo', () => {
    // Verified against the live REST API: 3-dot returns diverged/behind for
    // force-pushes and resolves fork-PR commits, while 2-dot 404s. Do not
    // "simplify" this to two dots.
    // 日本語
    // 実際の REST API で確認済み: 3 点比較（before...after）は force-push に対して diverged/behind を返し、
    // フォーク PR のコミットも解決できるが、2 点比較（before..after）は 404 になる。
    // 「簡単にする」つもりで 2 点に変えてはいけない。
    expect(workflow).toContain('basehead: `${before}...${after}`');
    expect(workflow).not.toContain('basehead: `${before}..${after}`');
    // The base repo resolves fork-PR commits via refs/pull/N/head, so the
    // compare targets context.repo, not the (possibly deleted) head repo.
    // ベースリポジトリは refs/pull/N/head 経由でフォーク PR のコミットを解決できるので、
    // 比較対象は（削除されているかもしれない）head 側リポジトリではなく context.repo とする。
    expect(workflow).not.toContain('pr.head.repo');
    // Only ahead/identical is a normal push; behind/diverged is a force-push.
    // ahead（前進）/identical（同一）だけが通常の push で、behind/diverged は force-push とみなす。
    expect(workflow).toContain("status === 'ahead' || status === 'identical'");
  });

  it('skips on a 404 compare but surfaces other errors', () => {
    // A 404 means the old tip was orphaned by the force-push; anything else
    // (403/429/5xx) must fail the run loudly instead of a silent green no-op.
    // 日本語
    // 404 は force-push によって古い先端コミットが孤立した（参照されなくなった）ことを意味するのでスキップしてよい。
    // それ以外（403/429/5xx）は、何もせず成功（緑）で終わるのではなく、実行を明確に失敗させなければならない。
    expect(workflow).toContain('if (err.status === 404)');
    expect(workflow).toContain('throw err;');
    expect(workflow).not.toContain('Could not compare');
  });

  it('only trusts the dedup marker on its own bot comment', () => {
    // Otherwise any user could suppress all future reminders by pasting the
    // marker string into a comment.
    // 日本語
    // 重複投稿防止のマーカーは自分（ボット）のコメント上のものだけを信用する。
    // さもないと、任意のユーザーがマーカー文字列をコメントに貼るだけで今後のリマインダーを全部止められてしまう。
    expect(workflow).toContain('<!-- pr-force-push-reminder -->');
    expect(workflow).toContain("c.user?.type === 'Bot'");
    expect(workflow).toContain("c.user?.login === 'github-actions[bot]'");
    // Assert the skip path itself, so deleting the guard fails a test.
    // スキップ処理そのものも検証し、ガードが削除されたらテストが失敗するようにする。
    expect(workflow).toContain(
      'Reminder already posted by the bot on this PR; skipping.',
    );
  });

  it('wraps every GitHub write/read in error logging that rethrows', () => {
    // listComments, compare (via the 404 branch), and createComment must all
    // surface failures rather than swallowing them.
    // 日本語
    // listComments・compare（404 分岐経由）・createComment はいずれも、失敗を握りつぶさず表に出さなければならない。
    expect(workflow).toContain('Failed to list comments on PR #${pr.number}');
    expect(workflow).toContain('Failed to comment on PR #${pr.number}');
    expect(workflow).toContain('core.error(');
  });

  // 【補足】リマインダー本文が英語と中国語の 2 言語で書かれていることを確認する。
  it('posts a bilingual reminder', () => {
    expect(workflow).toContain('Please do not rebase or force-push');
    expect(workflow).toContain('squash all changes into a single commit');
    expect(workflow).toContain('<summary>中文</summary>');
    expect(workflow).toContain('请勿对活跃的 PR 执行 rebase 或 force-push');
  });
});

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: GitHub Issue のトリアージ（ラベル付け等の自動仕分け）を行う GitHub Actions
// ワークフローが「1 つだけ」であることを検証する。複数のワークフローが同じ issues イベントに反応すると、
// ラベル操作が二重に行われたり、互いに打ち消し合ったりするため、担当（owner）を qwen-triage.yml に一本化している。
// .qwen/skills/triage/references/issue-workflow.md（トリアージ用スキルの手順書）の記述も合わせて確認する。
// 【補足】相対パスで読んでいるので、リポジトリのルートをカレントディレクトリとして実行される前提。
const workflowsDir = '.github/workflows';
const issueWorkflow = readFileSync(
  '.qwen/skills/triage/references/issue-workflow.md',
  'utf8',
);
// 【補足】廃止済みの旧トリアージワークフロー。復活していないことを最後のテストで確認する。
const legacyWorkflows = [
  'check-issue-completeness.yml',
  'gemini-scheduled-pr-triage.yml',
  'qwen-automated-issue-triage.yml',
  'qwen-scheduled-issue-triage.yml',
];

// 【補足】ワークフロー YAML の `on:` が指定の issues イベント種別（opened 等）で起動するかを判定する。
// `on:` の書き方は複数あるため、すべてに対応する:
//   1. `on: issues` （文字列）→ すべての種別で起動
//   2. `on: [issues, push]` （配列）→ すべての種別で起動
//   3. `on: { issues: {...} }` で types 指定なし → すべての種別で起動
//   4. `on: { issues: { types: [opened, ...] } }` → types に含まれる種別だけ起動
// 【補足】`?.` と `??` は undefined/null 安全なアクセスとデフォルト値。types が無ければ false を返す。
function triggersOnIssuesEvent(workflow, eventType) {
  const on = workflow?.on;
  if (on === 'issues') return true;
  if (Array.isArray(on) && on.includes('issues')) return true;
  if (on?.issues != null && !on.issues?.types) return true;
  return on?.issues?.types?.includes(eventType) ?? false;
}

// 【補足】.github/workflows 内の全 .yml/.yaml を読み、指定イベントで起動するワークフローのファイル名一覧を返す。
function issueEventOwners(eventType) {
  return readdirSync(workflowsDir)
    .filter((file) => /\.ya?ml$/.test(file))
    .filter((file) => {
      const workflow = parse(readFileSync(`${workflowsDir}/${file}`, 'utf8'));
      return triggersOnIssuesEvent(workflow, eventType);
    });
}

describe('issue triage workflow ownership', () => {
  // 【補足】opened / reopened / edited のいずれも qwen-triage.yml だけが反応することを確認する。
  it('keeps one immediate owner for newly opened issues', () => {
    expect(issueEventOwners('opened')).toEqual(['qwen-triage.yml']);
  });

  it('keeps one immediate owner for reopened issues', () => {
    expect(issueEventOwners('reopened')).toEqual(['qwen-triage.yml']);
  });

  it('keeps edited issues under full triage for need-information cleanup', () => {
    expect(issueEventOwners('edited')).toEqual(['qwen-triage.yml']);
    // Writes are drafts now: the cleanup is a labels action the publisher
    // executes, not a direct gh issue edit.
    // 書き込みは今は「下書き（draft）」として出力される: クリーンアップ（status/need-information ラベルの除去）は
    // gh issue edit で直接行うのではなく、公開役（publisher）が実行する labels アクションになっている。
    // 【補足】手順書に、そのアクションを JSON で組み立てる jq コマンドがそのまま書かれていることを確認している。
    expect(issueWorkflow).toContain(
      'jq -cn \'{action:"labels",add:[],remove:["status/need-information"]}\'',
    );
  });

  it('removes disabled legacy triage workflows', () => {
    for (const file of legacyWorkflows) {
      expect(existsSync(`${workflowsDir}/${file}`)).toBe(false);
    }
  });
});

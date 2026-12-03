/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import type React from 'react';
import { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import {
  performReview,
  spawnAsync,
  type ReviewRequest,
} from '@qwen-code/core';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';
import { BaseTabDialog } from '../components/shared/BaseTabDialog.js';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from '../components/shared/RadioButtonSelect.js';
import { InputField } from '../components/shared/InputField.js';
import { useTextBuffer } from '../components/shared/text-buffer.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: スラッシュコマンド `/review`（コードレビュー依頼）の定義。
// - `/review <指示>` のように引数付きなら、その文字列をそのままモデルへのプロンプトとして送る。
// - 引数なしなら Ink（ターミナル用 React）製のダイアログを順に出し、レビュー対象
//   （現在の変更 / ベースブランチとの差分 / 特定コミット / 自由記述）をユーザーに選ばせる。
// - 選択結果は packages/harness/core/src/commands/review.ts の performReview() に渡され、
//   レビュー用プロンプトを組み立てた submit_prompt（モデルへ送信する指示）に変換される。
// 実際の差分取得やレビューはモデル（エージェント）側がツールを使って行う。このファイルは
// 「何をレビューするか」を決める UI だけを担う。

// 【補足】レビュー対象の種類。TypeScript の文字列リテラルのユニオン型（Java の enum に近いが、
// 実体はただの文字列）。Exclude<...> は「ユニオンから 'custom' を除いた型」を作る型演算。
// ReviewModeSelection は「組み込みモード名」か「自由記述指示を持つオブジェクト」のどちらか。
type ReviewMode = 'current_changes' | 'base_branch' | 'commit' | 'custom';
type BuiltInReviewMode = Exclude<ReviewMode, 'custom'>;
type ReviewModeSelection =
  | BuiltInReviewMode
  | { type: 'custom'; instructions: string };

// 【補足】対話的な選択フローの最終結果。type フィールドで種類を判別する
// 「判別可能ユニオン（discriminated union）」で、switch (result.type) により型が自動で絞り込まれる。
type InteractiveReviewResult =
  | { type: 'review'; request: ReviewRequest }
  | { type: 'custom'; instructions: string }
  | { type: 'cancelled' }
  | { type: 'error'; message: string };

interface BranchOption {
  name: string;
}

interface CommitOption {
  sha: string;
  title: string;
}

// 【補足】網羅性チェック用ヘルパー。引数型が never なので、switch で全ケースを処理し忘れると
// コンパイルエラーになる（新しいモードを追加した時の対応漏れを型で検出できる）。
// 実行時に到達した場合は想定外の状態として例外を投げる。
function assertUnreachable(value: never): never {
  throw new Error(`Unhandled review command state: ${JSON.stringify(value)}`);
}

// 【補足】`git branch --format=%(refname:short)` でローカルブランチ名を取得し、名前順に並べる。
// main（なければ master）があれば先頭に移動し、よく使うベースブランチをすぐ選べるようにしている。
// git が使えない・リポジトリ外の場合は spawnAsync が reject し、呼び出し側で catch してエラー表示する。
async function listLocalBranches(cwd: string): Promise<BranchOption[]> {
  const { stdout } = await spawnAsync(
    'git',
    ['branch', '--format=%(refname:short)'],
    { cwd },
  );
  const names = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  names.sort();

  const defaultBranch = names.includes('main')
    ? 'main'
    : names.includes('master')
      ? 'master'
      : undefined;
  if (defaultBranch) {
    const defaultBranchIndex = names.indexOf(defaultBranch);
    names.splice(defaultBranchIndex, 1);
    names.unshift(defaultBranch);
  }

  return names.map((name) => ({ name }));
}

// 【補足】直近 100 件のコミットを「SHA + NUL 文字(%x00) + 件名」の形式で取得して分解する。
// 区切りに NUL を使うのは、件名にタブや空白が含まれても確実に分割できるようにするため。
async function listRecentCommits(cwd: string): Promise<CommitOption[]> {
  const { stdout } = await spawnAsync(
    'git',
    ['log', '--no-decorate', '--pretty=format:%H%x00%s', '-n', '100'],
    { cwd },
  );
  return stdout
    .split('\n')
    .map((line) => {
      const [sha, title = ''] = line.split('\0');
      return { sha: sha?.trim() ?? '', title: title.trim() };
    })
    .filter((commit) => commit.sha.length > 0);
}

// 【補足】最初に表示するダイアログ（レビュー対象の種類を選ぶラジオボタン）。
// 「Custom instructions」にカーソルを合わせた時だけ、その項目の下に入力欄（InputField）を表示する。
// highlightedMode で現在カーソル位置を追跡し、下部のキーヒントも「選択」/「送信」で切り替える。
// Custom の行で Enter を押すと onSelect ではなく入力欄の内容（空でなければ）を送信する。
function ReviewModeSelector({
  onSelect,
  onCustomInstructions,
  onClose,
}: {
  onSelect: (mode: BuiltInReviewMode) => void;
  onCustomInstructions: (instructions: string) => void;
  onClose: () => void;
}): React.JSX.Element {
  const { columns } = useTerminalSize();
  const [highlightedMode, setHighlightedMode] =
    useState<ReviewMode>('current_changes');
  const customInstructionsBuffer = useTextBuffer({
    initialText: '',
    initialCursorOffset: 0,
    viewport: { width: Math.max(20, columns - 12), height: 4 },
  });

  const options: Array<RadioSelectItem<ReviewMode>> = [
    {
      label: 'Current changes',
      value: 'current_changes',
      key: 'current_changes',
      sublabel: 'Review staged, unstaged, and untracked files.',
    },
    {
      label: 'Base branch',
      value: 'base_branch',
      key: 'base_branch',
      sublabel: 'Review this branch against a selected local branch.',
    },
    {
      label: 'Commit',
      value: 'commit',
      key: 'commit',
      sublabel: 'Review one recent commit.',
    },
    {
      label: 'Custom instructions',
      value: 'custom',
      key: 'custom',
      sublabel: 'Submit your review instructions directly.',
    },
  ];

  const submitCustomInstructions = () => {
    const trimmed = customInstructionsBuffer.text.trim();
    if (trimmed.length > 0) {
      onCustomInstructions(trimmed);
    }
  };

  return (
    <BaseTabDialog
      title="Review"
      onClose={onClose}
      extraHints={[
        {
          label:
            highlightedMode === 'custom'
              ? SHORTCUT_HINTS.SUBMIT
              : SHORTCUT_HINTS.SELECT,
          order: 30,
        },
      ]}
    >
      <Box flexDirection="column">
        <RadioButtonSelect
          items={options}
          onSelect={(mode) => {
            if (mode === 'custom') {
              submitCustomInstructions();
              return;
            }
            onSelect(mode);
          }}
          onHighlight={setHighlightedMode}
          onCancel={onClose}
          isFocused
          maxItemsToShow={6}
          renderItem={(item, { titleColor }) => (
            <Box flexDirection="column">
              <Text color={titleColor} wrap="truncate">
                {item.label}
              </Text>
              {item.value === 'custom' && highlightedMode === 'custom' ? (
                <Box flexDirection="column">
                  <Text color={theme.text.secondary}>
                    Write the exact review request to send.
                  </Text>
                  <InputField
                    buffer={customInstructionsBuffer}
                    placeholder="e.g. Review changes against main."
                    onSubmit={submitCustomInstructions}
                    onCancel={onClose}
                  />
                </Box>
              ) : (
                item.sublabel && (
                  <Text color={theme.text.secondary} wrap="truncate">
                    {item.sublabel}
                  </Text>
                )
              )}
            </Box>
          )}
        />
      </Box>
    </BaseTabDialog>
  );
}

function BranchSelector({
  branches,
  onSelect,
  onClose,
}: {
  branches: BranchOption[];
  onSelect: (branch: string) => void;
  onClose: () => void;
}): React.JSX.Element {
  const options = useMemo<Array<RadioSelectItem<string>>>(
    () =>
      branches.map((branch) => ({
        label: branch.name,
        value: branch.name,
        key: branch.name,
      })),
    [branches],
  );

  return (
    <BaseTabDialog
      title="Review > Base branch"
      onClose={onClose}
      extraHints={[{ label: SHORTCUT_HINTS.SELECT, order: 30 }]}
    >
      <RadioButtonSelect
        items={options}
        onSelect={onSelect}
        onCancel={onClose}
        isFocused
        maxItemsToShow={8}
      />
    </BaseTabDialog>
  );
}

function CommitSelector({
  commits,
  onSelect,
  onClose,
}: {
  commits: CommitOption[];
  onSelect: (commit: CommitOption) => void;
  onClose: () => void;
}): React.JSX.Element {
  const options = useMemo<Array<RadioSelectItem<CommitOption>>>(
    () =>
      commits.map((commit) => ({
        label: commit.title || commit.sha.slice(0, 12),
        sublabel: commit.sha.slice(0, 12),
        value: commit,
        key: commit.sha,
      })),
    [commits],
  );

  return (
    <BaseTabDialog
      title="Review > Commit"
      onClose={onClose}
      extraHints={[{ label: SHORTCUT_HINTS.SELECT, order: 30 }]}
    >
      <RadioButtonSelect
        items={options}
        onSelect={onSelect}
        onCancel={onClose}
        isFocused
        maxItemsToShow={8}
      />
    </BaseTabDialog>
  );
}

// 【補足】pickReviewMode / pickBranch / pickCommit は共通パターン:
// 1. context.ui.setCustomDialog() でダイアログ（React 要素）を画面に表示する。
// 2. ユーザーが選択 or キャンセルしたコールバック内でダイアログを閉じ（null をセット）、Promise を resolve する。
// これにより「ダイアログでの選択」を await できる非同期関数として扱える（キャンセル時は null）。
async function pickReviewMode(
  context: CommandContext,
): Promise<ReviewModeSelection | null> {
  return new Promise((resolve) => {
    context.ui.setCustomDialog(
      <ReviewModeSelector
        onSelect={(mode) => {
          context.ui.setCustomDialog(null);
          resolve(mode);
        }}
        onCustomInstructions={(instructions) => {
          context.ui.setCustomDialog(null);
          resolve({ type: 'custom', instructions });
        }}
        onClose={() => {
          context.ui.setCustomDialog(null);
          resolve(null);
        }}
      />,
    );
  });
}

async function pickBranch(
  context: CommandContext,
  branches: BranchOption[],
): Promise<string | null> {
  return new Promise((resolve) => {
    context.ui.setCustomDialog(
      <BranchSelector
        branches={branches}
        onSelect={(branch) => {
          context.ui.setCustomDialog(null);
          resolve(branch);
        }}
        onClose={() => {
          context.ui.setCustomDialog(null);
          resolve(null);
        }}
      />,
    );
  });
}

async function pickCommit(
  context: CommandContext,
  commits: CommitOption[],
): Promise<CommitOption | null> {
  return new Promise((resolve) => {
    context.ui.setCustomDialog(
      <CommitSelector
        commits={commits}
        onSelect={(commit) => {
          context.ui.setCustomDialog(null);
          resolve(commit);
        }}
        onClose={() => {
          context.ui.setCustomDialog(null);
          resolve(null);
        }}
      />,
    );
  });
}

// 【補足】対話フロー全体の制御。
// 1. モード選択 → キャンセルなら cancelled、自由記述なら custom を返す。
// 2. 作業ディレクトリ（設定の working dir、なければ process.cwd()）を決める。
// 3. base_branch / commit の場合は git から候補を取得し、2 段目のダイアログで選ばせる。
// 4. 選択結果を core の ReviewRequest（レビュー対象 target）に変換して返す。
// git 失敗や候補 0 件は error として返し、action 側でエラーメッセージを表示する。
async function buildInteractiveReviewRequest(
  context: CommandContext,
): Promise<InteractiveReviewResult> {
  const mode = await pickReviewMode(context);
  if (!mode) {
    return { type: 'cancelled' };
  }
  if (typeof mode === 'object') {
    return { type: 'custom', instructions: mode.instructions };
  }

  const config = context.services.agentContext?.config;
  const cwd = config?.getWorkingDir() ?? process.cwd();

  switch (mode) {
    case 'current_changes':
      return {
        type: 'review',
        request: { target: { type: 'current_changes' } },
      };
    case 'base_branch': {
      let branches: BranchOption[];
      try {
        branches = await listLocalBranches(cwd);
      } catch {
        return {
          type: 'error',
          message:
            'Unable to list local Git branches. Run /review from a Git repository.',
        };
      }
      if (branches.length === 0) {
        return {
          type: 'error',
          message: 'No local Git branches found for review.',
        };
      }
      const branch = await pickBranch(context, branches);
      return branch
        ? {
            type: 'review',
            request: { target: { type: 'base_branch', branch } },
          }
        : { type: 'cancelled' };
    }
    case 'commit': {
      let commits: CommitOption[];
      try {
        commits = await listRecentCommits(cwd);
      } catch {
        return {
          type: 'error',
          message:
            'Unable to list recent Git commits. Run /review from a Git repository with commits.',
        };
      }
      if (commits.length === 0) {
        return {
          type: 'error',
          message: 'No Git commits found for review.',
        };
      }
      const commit = await pickCommit(context, commits);
      return commit
        ? {
            type: 'review',
            request: {
              target: {
                type: 'commit',
                sha: commit.sha,
                title: commit.title || undefined,
              },
            },
          }
        : { type: 'cancelled' };
    }
    default:
      return assertUnreachable(mode);
  }
}

// 【補足】/review コマンド本体。
// - bridgeCommandType: リモート制御/ブリッジ経由で呼ばれた場合、引数ありなら 'prompt'
//   （プロンプト送信のみなので実行可）、引数なしなら 'local-jsx'（TUI ダイアログが必要なので不可）と判定させる。
// - action の戻り値 submit_prompt は「この内容をモデルに送れ」という指示。isMeta: true は
//   ユーザーの通常発言ではなくコマンド由来のメタメッセージであることを示す。
//   自由記述の場合は isUserDecision: true も付け、ユーザー自身が決めた内容であることを伝える。
export const reviewCommand: SlashCommand = {
  name: 'review',
  description: 'Review code changes and find actionable issues',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  bridgeCommandType: (args) =>
    args.trim().length > 0 ? 'prompt' : 'local-jsx',
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn | void> => {
    const directInstructions = args.trim();
    if (directInstructions.length > 0) {
      return {
        type: 'submit_prompt',
        content: directInstructions,
        isMeta: true,
      };
    }

    const result = await buildInteractiveReviewRequest(context);

    switch (result.type) {
      case 'cancelled':
        return;
      case 'error':
        return {
          type: 'message',
          messageType: 'error',
          content: result.message,
        };
      case 'custom':
        return {
          type: 'submit_prompt',
          content: result.instructions,
          isMeta: true,
          isUserDecision: true,
        };
      case 'review':
        return performReview(result.request);
      default:
        return assertUnreachable(result);
    }
  },
};

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { execFile } from 'node:child_process';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core';
import { Colors } from '../colors.js';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from './shared/RadioButtonSelect.js';
import { useKeypress } from '../hooks/useKeypress.js';

// 【補足】このファイルの役割: git worktree（同じリポジトリの別ブランチを別ディレクトリに展開する仕組み）の
// 中で作業しているセッションを終了しようとしたときに表示される確認ダイアログ。
// 未コミットのファイル数と、worktree 作成以降の新規コミット数を git で調べて表示し、
// 「worktree を残して終了 / worktree とブランチを削除 / キャンセル」を選ばせる。
// - 描画: packages/cli/src/ui/components/DialogManager.tsx（uiState.showWorktreeExitDialog かつ activeWorktree があるとき）。
// - 選択後の処理（削除など）: packages/cli/src/ui/AppContainer.tsx の handleWorktreeExit()。
// - セキュリティ: git 呼び出しには core の NO_EXEC_CONFIG（packages/core/src/utils/gitUtils.ts）を付け、
//   リポジトリ側の設定（core.fsmonitor 等）で任意のプログラムが実行されるのを防ぐ。

// 【補足】props:
// - slug: worktree の識別名、branch: ブランチ名（detached HEAD なら空）、worktreePath: worktree のディレクトリ。
// - originalHeadCommit: 元のチェックアウトの HEAD コミット。
// - onKeep / onRemove / onCancel: 各選択肢が選ばれたときのコールバック。
interface WorktreeExitDialogProps {
  slug: string;
  branch: string;
  worktreePath: string;
  originalHeadCommit: string;
  /**
   * The commit the worktree was created at. Distinct from
   * `originalHeadCommit` (the HEAD of the original checkout) when a branch
   * worktree was created from a sibling managed worktree; the new-commit
   * count must range from the creation base, not the original checkout's
   * HEAD, or it includes commits the worktree never had.
   *
   * 日本語
   * worktree が作成された時点のコミット。ブランチ worktree を、管理下にある別の（兄弟の）worktree から作成した
   * 場合は `originalHeadCommit`（元のチェックアウトの HEAD）とは異なる。新規コミット数は元のチェックアウトの
   * HEAD ではなく、この作成基点から数える必要がある。そうしないと、worktree が持っていなかったコミットまで数えてしまう。
   */
  worktreeBase?: string;
  onKeep: () => void;
  onRemove: () => void;
  onCancel: () => void;
}

// 【補足】ダイアログの選択肢（keep = 残す、remove = 削除、cancel = セッションに留まる）。
type Choice = 'keep' | 'remove' | 'cancel';

// 【補足】execGit() の結果。例外を投げずに、成否を code / errno で表す設計。
interface GitResult {
  stdout: string;
  /**
   * Exit code from the git subprocess. `0` on success. Non-zero when git
   * exited with an error code (e.g. corrupt index, not a git repo).
   * Spawn-level failures (binary missing, EACCES, EPERM) carry the
   * libuv error string in {@link errno} below and leave `code` as `1`.
   *
   * 日本語
   * git サブプロセスの終了コード。成功時は `0`。git がエラーコードで終了した場合
   * （例: インデックスの破損、git リポジトリではない）は 0 以外。
   * プロセス起動自体の失敗（git バイナリが無い、EACCES、EPERM）の場合は、libuv のエラー文字列を
   * 下の {@link errno} に入れ、`code` は `1` にする。
   */
  code: number;
  /** libuv-level error string (e.g. `'ENOENT'`) when spawn itself failed. （プロセス起動自体が失敗したときの libuv レベルのエラー文字列（例: `'ENOENT'`）。） */
  errno?: string;
}

// 【補足】git コマンドを非同期に実行し、結果を GitResult として返す（reject しない Promise）。
// - execFile はシェルを介さずにプログラムを直接起動するので、引数がシェル解釈されない（コマンド注入対策）。
// - NO_EXEC_CONFIG（`-c core.fsmonitor=... -c log.showSignature=false` 等）を先頭に付け、
//   信頼できないリポジトリの設定経由で外部プログラムが実行されるのを防ぐ。
// - timeout: 5000 で 5 秒を超えたら打ち切る（巨大リポジトリやロックで UI が止まらないように）。
// - コールバック形式の API を `new Promise((resolve) => ...)` で包み、async/await で使えるようにしている。
function execGit(args: string[], cwd: string): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...NO_EXEC_CONFIG, ...args],
      { cwd, timeout: 5000 },
      (error, stdout: string | Buffer) => {
        const out = typeof stdout === 'string' ? stdout : stdout.toString();
        if (!error) {
          resolve({ stdout: out, code: 0 });
          return;
        }
        // child_process callback error has TWO different code fields:
        // - `.code` is a string for spawn failures (ENOENT, EACCES, …)
        //   or a number for subprocess exit codes (git status returning
        //   128 etc.). Node's typings collapse them into `code?: number`
        //   on ExecFileException but the runtime value is whichever the
        //   underlying failure produced.
        // - `.errno` mirrors libuv's numeric errno (less useful here).
        // Older code used `(error as NodeJS.ErrnoException).code` and a
        // `typeof === 'number'` test that always evaluated false because
        // for git exit codes the actual numeric value lives on `.code`
        // typed as `number` on ExecFileException. Read both shapes.
        //
        // 日本語
        // child_process のコールバックに渡される error には、2 種類の code 系フィールドがある:
        // - `.code` は、プロセス起動失敗（ENOENT, EACCES, …）なら文字列、サブプロセスの終了コード
        //   （git status が 128 を返す等）なら数値。Node の型定義では ExecFileException 上で
        //   `code?: number` にまとめられているが、実行時の値は実際に起きた失敗の種類に応じたものになる。
        // - `.errno` は libuv の数値 errno を反映したもの（ここではあまり役に立たない）。
        // 以前のコードは `(error as NodeJS.ErrnoException).code` と `typeof === 'number'` の判定を使っていたが、
        // git の終了コードの数値は ExecFileException 上で `number` 型の `.code` に入っているため、
        // その判定は常に false になっていた。両方の形を読み取る。
        // 【補足】判定順: code が数値ならそれ、次に status が数値ならそれ、どちらでもなければ 1。
        // code が文字列（起動失敗）なら errno として結果に含める。
        const errAny = error as Error & {
          code?: number | string;
          status?: number;
        };
        const numericCode =
          typeof errAny.code === 'number'
            ? errAny.code
            : typeof errAny.status === 'number'
              ? errAny.status
              : 1;
        const stringCode =
          typeof errAny.code === 'string' ? errAny.code : undefined;
        resolve({
          stdout: out,
          code: numericCode,
          ...(stringCode ? { errno: stringCode } : {}),
        });
      },
    );
  });
}

/**
 * Dialog shown when the user attempts to exit a session that has an active
 * worktree. Loads dirty-state info (uncommitted files + new commits since
 * worktree creation) on mount so the user has full context before choosing
 * keep / remove / cancel.
 *
 * The dialog does NOT auto-remove on a clean worktree (unlike claude-code) —
 * the user explicitly requested a confirmation prompt in every case so they
 * stay aware of which worktree is active.
 *
 * 日本語
 * アクティブな worktree があるセッションを終了しようとしたときに表示するダイアログ。
 * マウント時に変更状態（未コミットのファイル + worktree 作成以降の新規コミット）を読み込み、
 * ユーザーが「残す / 削除 / キャンセル」を選ぶ前に状況を完全に把握できるようにする。
 *
 * このダイアログは、変更のないきれいな worktree でも自動削除はしない（claude-code とは異なる）。
 * どの worktree がアクティブなのかをユーザーが常に意識できるよう、どの場合でも確認プロンプトを
 * 出してほしいという明示的な要望があったため。
 */
export function WorktreeExitDialog({
  slug,
  branch,
  worktreePath,
  originalHeadCommit,
  worktreeBase,
  onKeep,
  onRemove,
  onCancel,
}: WorktreeExitDialogProps) {
  // Count new commits from the worktree's creation base, falling back to
  // originalHeadCommit for sidecars written before worktreeBase existed.
  //
  // 日本語
  // 新規コミット数は worktree の作成基点から数える。worktreeBase が導入される前に書かれた
  // サイドカー（セッションに付随する worktree 情報ファイル <sessionId>.worktree.json。
  // core の services/sessionService.ts 参照）の場合は originalHeadCommit にフォールバックする。
  const creationBase = worktreeBase ?? originalHeadCommit;
  const [loading, setLoading] = useState(true);
  const [changedFilesCount, setChangedFilesCount] = useState(0);
  const [newCommitCount, setNewCommitCount] = useState(0);
  /**
   * Set to a short error string when `git status` / `git rev-list` failed
   * during dirty-state load. The dialog surfaces this so the user does
   * NOT see a misleading "0 files, 0 commits" on a corrupt index or
   * missing worktree dir and click Remove without realising state is
   * unknown.
   *
   * 日本語
   * 変更状態の読み込み中に `git status` / `git rev-list` が失敗した場合に、短いエラー文字列を設定する。
   * ダイアログはこれを表示するので、インデックスの破損や worktree ディレクトリの欠落時に
   * ユーザーが誤解を招く「0 ファイル、0 コミット」を見て、状態が不明なまま Remove を押してしまうことを防げる。
   */
  const [probeError, setProbeError] = useState<string | null>(null);

  // 【補足】マウント時（および worktreePath / creationBase の変更時）に変更状態を調べる副作用。
  // 1. `git status --porcelain`（未コミットのファイル一覧）と `git rev-list --count 基点..HEAD`（新規コミット数）を
  //    Promise.all で並行実行する。`--no-optional-locks` は status がインデックスのロックを取らないようにする指定。
  // 2. アンマウント済み（cancelled）なら結果を捨てる。useEffect の戻り値のクリーンアップ関数で
  //    cancelled = true にし、閉じた後の setState（警告・不整合の原因）を防ぐ。
  // 3. どちらかが失敗していれば probeError を設定し、件数を集計して loading を解除する。
  useEffect(() => {
    let cancelled = false;
    async function loadDirtyState() {
      const [statusRes, commitsRes] = await Promise.all<GitResult>([
        execGit(['--no-optional-locks', 'status', '--porcelain'], worktreePath),
        creationBase
          ? execGit(
              ['rev-list', '--count', `${creationBase}..HEAD`],
              worktreePath,
            )
          : Promise.resolve<GitResult>({ stdout: '0', code: 0 }),
      ]);
      if (cancelled) return;

      // Surface either subprocess error to the dialog. Both subprocess
      // exit codes (e.g. 128 "not a git repository") and spawn-level
      // errnos (e.g. ENOENT when git binary is missing) are shown — the
      // user needs to know dirty-state could not be measured before
      // choosing Remove on what may actually be a corrupted worktree.
      //
      // 日本語
      // どちらのサブプロセスのエラーもダイアログに表示する。サブプロセスの終了コード
      // （例: 128 "not a git repository"）とプロセス起動レベルの errno（例: git バイナリが無い場合の ENOENT）の
      // 両方を表示する。実際には壊れているかもしれない worktree で Remove を選ぶ前に、
      // 変更状態を測定できなかったことをユーザーが知る必要があるため。
      const probeFailure =
        statusRes.code !== 0
          ? `git status: ${statusRes.errno ?? 'exit ' + statusRes.code}`
          : commitsRes.code !== 0
            ? `git rev-list: ${commitsRes.errno ?? 'exit ' + commitsRes.code}`
            : null;
      setProbeError(probeFailure);

      const files = statusRes.stdout
        .split('\n')
        .filter((l) => l.trim().length > 0);
      setChangedFilesCount(files.length);
      const count = parseInt(commitsRes.stdout.trim(), 10);
      setNewCommitCount(Number.isFinite(count) ? count : 0);
      setLoading(false);
    }
    void loadDirtyState();
    return () => {
      cancelled = true;
    };
  }, [worktreePath, creationBase]);

  // 【補足】Esc でキャンセル（セッションに留まる）。読み込み中はキー入力を無効にしている。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onCancel();
      }
    },
    { isActive: !loading },
  );

  if (loading) {
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={Colors.AccentBlue}
        padding={1}
        marginLeft={1}
      >
        <Text>Checking worktree status…</Text>
      </Box>
    );
  }

  // 【補足】未コミットのファイルか新規コミットが 1 つでもあれば「dirty」。その場合は削除で失われる件数を
  // 選択肢のラベルにも明記し、誤って作業を捨てないよう注意を促す。
  const dirty = changedFilesCount > 0 || newCommitCount > 0;
  const removeLabel = dirty
    ? `Remove worktree and branch (discards ${newCommitCount} commit(s), ${changedFilesCount} file(s))`
    : 'Remove worktree and branch';

  const options: Array<RadioSelectItem<Choice>> = [
    {
      key: 'keep',
      label: 'Keep worktree (exit without deleting)',
      value: 'keep',
    },
    { key: 'remove', label: removeLabel, value: 'remove' },
    { key: 'cancel', label: 'Cancel (stay in session)', value: 'cancel' },
  ];

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={Colors.AccentBlue}
      padding={1}
      width="100%"
      marginLeft={1}
    >
      <Box flexDirection="column" marginBottom={1}>
        <Text color={Colors.AccentBlue} bold>
          {`⎇ Active worktree: "${slug}" (${branch || 'detached HEAD'})`}
        </Text>
      </Box>

      {probeError && (
        <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
          <Text color={Colors.AccentRed}>
            {`⚠ Could not measure worktree state (${probeError}).`}
          </Text>
          <Text color={Colors.Gray}>
            Dirty-state counts below may be unreliable.
          </Text>
        </Box>
      )}

      {dirty && (
        <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
          {newCommitCount > 0 && (
            <Text color={Colors.Gray}>
              {`• ${newCommitCount} new commit(s) on ${branch || 'detached HEAD'}`}
            </Text>
          )}
          {changedFilesCount > 0 && (
            <Text color={Colors.Gray}>
              {`• ${changedFilesCount} uncommitted file(s)`}
            </Text>
          )}
          <Text color={Colors.Gray}>
            Removing the worktree will discard everything above.
          </Text>
        </Box>
      )}

      <Box flexDirection="column" marginBottom={1}>
        <Text bold>What would you like to do?</Text>
      </Box>

      <RadioButtonSelect
        items={options}
        onSelect={(value: Choice) => {
          if (value === 'keep') onKeep();
          else if (value === 'remove') onRemove();
          else onCancel();
        }}
        isFocused
      />
    </Box>
  );
}

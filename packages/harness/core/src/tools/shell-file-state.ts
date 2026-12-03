/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルコマンド実行の「前後」でファイルの更新時刻（mtime）を比較し、
// モデルが以前 Read したファイルがコマンド（例: `prettier --write`, `sed -i`）によって書き換えられたかを検出する。
// 検出したら「このファイルが変わったので編集前に読み直して」というヒント文をツール結果に付ける。
// 主な呼び出し元:
//   - shell.ts: 実行前に snapshotShellFileState()、実行後に shellChangedFilesHint()
//   - powerShell.ts: 自前でコマンド解析した上で snapshotKnownShellFileState() と shellChangedFilesHint()
// これがないと、モデルは古い内容を前提に Edit を試みて失敗したり、意図しない上書きをしたりする。
// FileStateCache（utils/fileStateCache.ts）は「モデルが読んだファイルとその時点の状態」を保持するキャッシュ。
import fs from 'node:fs';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import type { FileState, FileStateCache } from '../utils/fileStateCache.js';
import { mapWithConcurrency } from '../utils/generators.js';
import { canReadFileWithoutPrompt } from './file-read-permission.js';
import { checkReadOnlyShellCommand } from './shell-permissions/shellReadOnlyValidation.js';

// 【補足】コマンド文字列に「ファイルを書き換えそうな兆候」があるかを判定する正規表現。
// 例: `--write` / `--fix` / `--in-place` / リダイレクト `>` / `sed -i` / `touch` / `gofmt` / `black` などのフォーマッタ、
// および単語としての format / fmt / fix。該当しなければスナップショット自体を取らない（stat のコスト削減）。
const WRITE_MARKERS =
  /(?:--write|--fix|--in-place|--auto-correct|>|\bsed\s+-i|\b(?:touch|gofmt|rustfmt|black|isort|swiftformat|phpcbf)\b|\b(?:format|fmt|fix)\b)/;
// 【補足】fs.stat を同時に何件まで並行実行するか。キャッシュ内のファイルが多い場合に
// ファイルディスクリプタやI/Oを一気に使い過ぎないよう上限を設ける。
const FILE_STAT_CONCURRENCY = 16;

// 【補足】実行前スナップショットの 1 エントリ。path=ファイルパス、state=その時点のキャッシュ状態オブジェクト、
// mtimeMs=実行前の更新時刻（ミリ秒）。
interface WatchedFile {
  path: string;
  state: FileState;
  mtimeMs: number;
}

/** Watch only already-known files; never turn a write into an implicit read. （監視するのは既にキャッシュにある＝モデルが読んだことのあるファイルだけ。書き込みを暗黙の読み取りに変えてはならない。） */
// 【補足】処理の流れ:
//   1. 中断済み、または WRITE_MARKERS に該当しないコマンドなら空配列（監視なし）
//   2. checkReadOnlyShellCommand() で読み取り専用コマンドと判定された場合も監視不要なので空配列
//   3. それ以外はキャッシュ済みファイル全件の mtime を記録する
// 「暗黙の読み取りにしない」とは、コマンドが新しく作ったファイルなどをキャッシュに追加しない、という意味。
// あくまで既知ファイルの変化を知らせるだけで、内容をモデルに読ませたことにはしない。
export async function snapshotShellFileState(
  command: string,
  cache: FileStateCache,
  options: { cwd?: string; signal?: AbortSignal } = {},
): Promise<WatchedFile[]> {
  if (
    options.signal?.aborted ||
    !WRITE_MARKERS.test(command) ||
    checkReadOnlyShellCommand(
      command,
      undefined,
      options.cwd === undefined ? undefined : { cwd: options.cwd },
    ).readonly
  )
    return [];
  return snapshotKnownShellFileState(cache, options.signal);
}

/** The caller supplies its own shell analysis; observation never evaluates a command. （コマンドの解析は呼び出し側が行う。この関数はコマンドを評価せず、観測だけを行う。） */
// 【補足】powerShell.ts のように bash 用の判定ロジック（WRITE_MARKERS 等）が当てはまらない呼び出し元向け。
// キャッシュ内の全ファイルを最大 16 並列で stat し、存在するものだけ WatchedFile として返す。
export async function snapshotKnownShellFileState(
  cache: FileStateCache,
  signal?: AbortSignal,
): Promise<WatchedFile[]> {
  if (signal?.aborted) return [];
  const watched = await mapWithConcurrency(
    [...cache.entries()],
    FILE_STAT_CONCURRENCY,
    async ([filePath, state]) => {
      if (signal?.aborted) return undefined;
      try {
        const stats = await fs.promises.stat(filePath);
        return { path: filePath, state, mtimeMs: stats.mtimeMs };
      } catch {
        // Missing or inaccessible paths cannot be compared after execution.
        // 存在しない・アクセスできないパスは、実行後に比較できないので監視対象から外す。
        return undefined;
      }
    },
  );
  // 【補足】`(entry): entry is WatchedFile => ...` は型ガード（type guard）。filter 後の配列型から
  // undefined を取り除いたことを TypeScript に伝える（Java にはない、戻り値で型を絞り込む仕組み）。
  return watched.filter((entry): entry is WatchedFile => entry !== undefined);
}

// 【補足】コマンド実行後に呼ばれ、変更されたファイルがあればモデル向けのヒント文を返す（なければ undefined）。
// 「変更された」と判定する条件（すべて満たす場合）:
//   1. キャッシュのエントリが実行前と同一オブジェクトのまま（他ツールが更新していない）
//   2. mtime が実行前と異なる
//   3. mtime（ミリ秒切り捨て）がキャッシュに記録された読み取り時刻 state.timestamp より新しい
// さらに、canReadFileWithoutPrompt() で「確認なしで読める（権限上問題ない）」ファイルだけをヒントに含める。
// 権限のないファイルのパスをモデルに漏らさないための配慮と考えられる【推測】。
// パスは最大 5 件まで表示し、残りは「and N more」とまとめる。
export async function shellChangedFilesHint(
  watched: WatchedFile[],
  cache: FileStateCache,
  config: Config,
  context?: ToolUseContext,
): Promise<string | undefined> {
  const stale = await mapWithConcurrency(
    watched,
    FILE_STAT_CONCURRENCY,
    async ({ path, state, mtimeMs }) => {
      if (context?.signal.aborted) return undefined;
      // A sibling Read/Edit may have already refreshed this entry.
      // 並行して動いた別の Read/Edit ツールが、このエントリを既に更新済みかもしれない（その場合は通知不要）。
      if (cache.get(path) !== state) return undefined;
      try {
        const after = await fs.promises.stat(path);
        return cache.get(path) === state &&
          after.mtimeMs !== mtimeMs &&
          Math.floor(after.mtimeMs) > state.timestamp
          ? { path, state }
          : undefined;
      } catch {
        // Detection is advisory; a deleted file will fail its next operation.
        // 検出はあくまで参考情報。削除されたファイルは次の操作時にエラーになるので、ここでは何もしない。
        return undefined;
      }
    },
  );
  const changed: string[] = [];
  for (const entry of stale) {
    if (context?.signal.aborted) return undefined;
    if (
      entry &&
      (await canReadFileWithoutPrompt(config, entry.path, context)) &&
      cache.get(entry.path) === entry.state
    )
      changed.push(entry.path);
  }
  if (changed.length === 0) return undefined;
  const paths = changed
    .slice(0, 5)
    .map((p) => JSON.stringify(p))
    .join(', ');
  const remainder = changed.length > 5 ? ` and ${changed.length - 5} more` : '';
  return `[${changed.length} previously read file(s) changed during this command: ${paths}${remainder}. Read the relevant content before editing.]`;
}

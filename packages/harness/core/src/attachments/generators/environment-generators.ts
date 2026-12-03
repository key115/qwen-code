/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';
import {
  EnvironmentAttachment,
  environmentAttachmentSchema,
  isEnvironmentMessage,
  type EnvironmentSnapshot,
  type EnvironmentChange,
} from '../models/environment-attachment.js';
import type { AttachmentToolUseContext } from '../types.js';
import type { Config } from '../../config/config.js';
import type { Message } from '../../protocol/transcript/message.js';
import { getCwd, runWithShellSession } from '../../utils/Shell.js';
import {
  findGitRootAsync,
  resolveGitRepositoryLayout,
} from '../../utils/gitUtils.js';
import {
  ENV_WINDOWS_SHELL_KIND,
  WINDOWS_SHELL_KIND_GIT_BASH,
} from '../../utils/windowsPaths.js';

// 【補足】このファイルの役割:
// - 実行環境（作業ディレクトリ、追加ワークスペース、Git リポジトリか、worktree か、
//   OS・シェル・CPU アーキテクチャ・Node バージョン）をモデルに伝える environment 添付を作る。
// - 初回は全項目のスナップショット（full）を送り、以降は変化した項目だけを差分（changes）として送る。
// - 呼び出し元は attachments/get-attachments.ts の getAttachments()（Layer 2。人間のターンと
//   ツール実行後の継続の両方）。
// - 比較の基準（baseline）はプロセス内キャッシュではなく、会話履歴に残っている直近の告知から求める。
//   そのため resume / rewind / fork / 圧縮後も、モデルが実際に見た内容と整合する。

// 【補足】`as const satisfies X` は「リテラル型を保ったまま、X 型に適合するかをコンパイル時に検査する」書き方。
// ここでは配列要素が EnvironmentSnapshot のキー名であることを保証している（タイプミス防止）。
/** Fields whose change invalidates deltas and requires a fresh full block. （変化したら差分ではなく、全項目のブロックを新たに送り直す必要があるフィールド） */
const MACHINE_FIELDS = [
  'platform',
  'shell',
  'osVersion',
  'architecture',
  'nodeVersion',
] as const satisfies ReadonlyArray<keyof EnvironmentSnapshot>;

interface GitEnvironment {
  isGitRepo: boolean;
  isWorktree: boolean;
}

// 【補足】Config インスタンスごとの Git 判定キャッシュ。WeakMap なので Config が
// 不要になれば（GC されれば）キャッシュも自動的に消える。generation（セッション ID と
// 対象ディレクトリの組）が変わったらキャッシュを作り直す。値は Promise をそのまま保持し、
// 同時に複数回呼ばれても probe（git の調査）が 1 回で済むようにしている。
const gitEnvironmentCaches = new WeakMap<
  Config,
  {
    generation: string;
    roots: Map<string, Promise<string | null>>;
    worktrees: Map<string, Promise<boolean>>;
  }
>();

// Completed probes (including non-Git) are reused for the session; failures
// are evicted so a later call can still recover and report.
// 完了した調査結果（Git でないという結果も含む）はセッション中は再利用する。
// 失敗はキャッシュから追い出すので、後の呼び出しで回復して結果を報告できる。
function memoizeProbe<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  probe: () => Promise<T>,
): Promise<T> {
  let pending = cache.get(key);
  if (!pending) {
    pending = probe().catch((error: unknown) => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, pending);
  }
  return pending;
}

// 【補足】cwd が Git リポジトリ内か、そのリポジトリが worktree かを判定する。
// Git ルートの探索に失敗した場合は「Git ではない」として扱う（例外を外に出さない）。
// `\0`（NUL 文字）は、パスに含まれ得ない区切り文字としてキーを連結するのに使っている。
async function getGitEnvironment(
  config: Config,
  cwd: string,
): Promise<GitEnvironment> {
  const generation = `${config.getSessionId?.()}\0${config.getTargetDir()}`;
  let cache = gitEnvironmentCaches.get(config);
  if (cache?.generation !== generation) {
    cache = { generation, roots: new Map(), worktrees: new Map() };
    gitEnvironmentCaches.set(config, cache);
  }
  let root: string | null;
  try {
    root = await memoizeProbe(cache.roots, path.resolve(cwd), () =>
      findGitRootAsync(cwd, { throwOnError: true }),
    );
  } catch {
    return {
      isGitRepo: false,
      isWorktree: false,
    };
  }
  // Unreadable worktree metadata does not undo a detected .git marker.
  // worktree のメタデータが読めなくても、検出済みの .git マーカー（＝Git リポジトリである判定）は取り消さない。
  const isWorktree =
    root !== null &&
    (await memoizeProbe(cache.worktrees, root, async () => {
      const layout = await resolveGitRepositoryLayout(root, {
        throwOnError: true,
      });
      return layout?.isWorktree === true;
    }).catch(() => false));
  return {
    isGitRepo: root !== null,
    isWorktree,
  };
}

// 【補足】前回の告知（previous）と今回（current）を比べ、差分として送るべき項目の一覧を作る。
// MACHINE_FIELDS 以外の「セッション中に変わり得る」項目だけが対象。
// 追加作業ディレクトリは集合として比較し、追加分・削除分を分けて記録する。
function changedFields(
  previous: EnvironmentSnapshot,
  current: EnvironmentSnapshot,
): EnvironmentChange[] {
  const changes: EnvironmentChange[] = [];
  if (previous.workingDirectory !== current.workingDirectory) {
    changes.push({
      field: 'workingDirectory',
      from: previous.workingDirectory,
    });
  }
  if (previous.isWorktree !== current.isWorktree) {
    changes.push({ field: 'isWorktree' });
  }
  if (previous.isGitRepo !== current.isGitRepo) {
    changes.push({ field: 'isGitRepo' });
  }
  const before = new Set(previous.additionalWorkingDirectories);
  const after = new Set(current.additionalWorkingDirectories);
  const added = [...after].filter((directory) => !before.has(directory));
  const removed = [...before].filter((directory) => !after.has(directory));
  if (added.length || removed.length) {
    changes.push({ field: 'additionalWorkingDirectories', added, removed });
  }
  return changes;
}

/**
 * The baseline is the last announcement the model saw; a malformed trailing
 * payload yields no baseline because the model never received it. Deltas also
 * need a full snapshot somewhere earlier in history to be meaningful.
 *
 * 日本語
 * 基準（baseline）は、モデルが最後に見た告知である。末尾の告知のペイロードが
 * 壊れている場合はモデルがそれを受け取っていないので、基準なしとする。また差分
 * （delta）が意味を持つには、それより前の履歴のどこかに全項目のスナップショットが必要である。
 *
 * 【補足】手順: 末尾から environment 添付を探し、最新のものの snapshot を基準候補にする。
 * さらに遡って全項目版（changes が undefined のもの）が見つかれば、その候補を基準として返す。
 * 見つからなければ undefined（→ 呼び出し側は全項目版を送り直す）。
 * safeParse() は zod スキーマ検証で、例外を投げずに success/data を返す。
 */
function findBaseline(
  messages: readonly Message[],
): EnvironmentSnapshot | undefined {
  let previous: EnvironmentSnapshot | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!isEnvironmentMessage(message)) continue;
    const parsed = environmentAttachmentSchema.safeParse(message.attachment);
    if (!previous) {
      if (!parsed.success) return undefined;
      previous = parsed.data.snapshot;
    }
    if (parsed.success && parsed.data.changes === undefined) {
      return previous;
    }
  }
  return undefined;
}

/**
 * Compare with announcements retained in model-visible history, not with a
 * generation-time cache. Undelivered candidates do not advance the baseline;
 * resume, rewind, fork and compaction naturally use their own retained history.
 *
 * 日本語
 * 生成時のキャッシュではなく、モデルに見える履歴に残っている告知と比較する。
 * 実際に届けられなかった候補は基準を進めない。resume・rewind・fork・圧縮では、
 * それぞれが保持している履歴がそのまま使われるので自然に整合する。
 *
 * 【補足】戻り値: 基準が無いかマシン系フィールドが変わったら全項目版を 1 件、
 * 差分があれば changes 付きを 1 件、何も変わっていなければ空配列。
 */
export async function getEnvironmentAttachments(
  ctx: AttachmentToolUseContext,
  messages: readonly Message[] = [],
): Promise<EnvironmentAttachment[]> {
  const { config } = ctx;
  if (!config) return [];

  // Config/attachment cwd can remain at the project root after Bash cd.
  // The Shell session/agent context owns the effective working directory.
  // Bash ツールで cd した後も、Config や添付側の cwd はプロジェクトルートのままの場合がある。
  // 実際の作業ディレクトリは Shell セッション／エージェントのコンテキストが管理している。
  const cwd = runWithShellSession(config, getCwd);
  const additionalWorkingDirectories = config
    .getWorkspaceContext()
    .getDirectories()
    .filter((directory) => directory !== config.getTargetDir());
  // 【補足】シェル名の決定順: SHELL 環境変数（Unix 系）→ Windows で Git Bash 指定なら
  // 'Git Bash' → COMSPEC（Windows の cmd.exe 等）→ 'unknown'。
  const shell =
    process.env['SHELL'] ??
    (process.env[ENV_WINDOWS_SHELL_KIND] === WINDOWS_SHELL_KIND_GIT_BASH
      ? 'Git Bash'
      : undefined) ??
    process.env['COMSPEC'] ??
    'unknown';
  const git = await getGitEnvironment(config, cwd);
  const snapshot: EnvironmentSnapshot = {
    workingDirectory: cwd,
    additionalWorkingDirectories,
    isWorktree: config.getWorktreeSettings?.() !== undefined || git.isWorktree,
    isGitRepo: git.isGitRepo,
    platform: process.platform,
    shell,
    osVersion: os.release(),
    architecture: process.arch,
    nodeVersion: process.version,
  };

  const previous = findBaseline(messages);
  if (
    !previous ||
    MACHINE_FIELDS.some((field) => previous[field] !== snapshot[field])
  ) {
    return [new EnvironmentAttachment({ type: 'environment', snapshot })];
  }
  const changes = changedFields(previous, snapshot);
  return changes.length > 0
    ? [new EnvironmentAttachment({ type: 'environment', snapshot, changes })]
    : [];
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH 越しのリモートワークスペース（sshWorkspace）向けの「境界」ミドルウェア。
// `/workspaces/:workspace/...` 配下のリクエストのうち、対象が SSH ワークスペースのものだけを横取りし、
// 1. SSH でも動作するルート（ファイル操作・セッション・ACP など）は next() で通常ルートへ素通しする
// 2. Git の状態・差分（/git, /git/diff, /git/diff/file, /git/check-ignore）は、ローカルの git ではなく
//    SSH 経由でリモートホストの git を実行して応答する（serveSshGit）
// 3. それ以外（ローカルでシェルを動かす前提の操作など）は 501 で拒否する
// 登録元: packages/cli/src/serve/server.ts の registerSshWorkspaceBoundary(app, workspaceRegistry)。
// SSH クライアント本体は packages/core/src/services/ssh-workspace.ts（SshWorkspaceClient）、
// リモート側で動くヘルパースクリプトは packages/core/src/services/ssh-workspace-script.ts。
// git 出力の解析は packages/core/src/utils/gitDiff.ts を共有している（ローカル版の git ルートと同じ応答形式）。

import path from 'node:path';
import type { Application, Request, Response } from 'express';
import {
  SshWorkspaceClient,
  quoteSshArgument,
} from '@qwen-code/qwen-code-core/services/ssh-workspace.js';
import {
  MAX_FILES,
  MAX_FILES_FOR_DETAILS,
  MAX_DIFF_SIZE_BYTES,
  MAX_LINES_PER_FILE,
  parseDeletedFromNameStatus,
  parseGitDiff,
  parseGitNumstat,
  parseStatusBranchLine,
  parseStatusEntries,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  isPortableAbsolutePath,
  resolveManagedWorkspaceRuntimeByPathSelector,
  resolveWorkspaceEntryFromParam,
  resolveWorkspaceRuntimeFromParam,
  requireTrustedWorkspaceRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';
import {
  collectGitIgnoredPaths,
  isGitIgnorePaths,
} from '../server/git-ignored.js';
import { safeBody } from '../server/request-helpers.js';

// 【補足】SSH ワークスペースでは未対応の操作に 501 Not Implemented を返す。export されているが、
// 現状の呼び出しはこのファイル内（serveSshGit() と registerSshWorkspaceBoundary()）のみ。
export function rejectSshWorkspaceOperation(
  res: Response,
  error = 'This operation is not supported for SSH workspaces. Use the remote agent or SSH terminal for project commands.',
): void {
  res.status(501).json({ code: 'ssh_workspace_operation_unsupported', error });
}

// 【補足】クエリで受け取ったパスが「リポジトリ内の安全な相対パス」なら正規化して返し、そうでなければ undefined。
// 絶対パス・Windows のドライブ指定（C: など）・`..` を含むパス・NUL 文字・4096 文字超を拒否する。
// リモートの git にワークツリー外のファイルを読ませないためのパストラバーサル対策。
function relativeGitPath(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4096 &&
    !path.posix.isAbsolute(value) &&
    !/^[a-zA-Z]:/.test(value) &&
    !value.split('/').includes('..') &&
    !value.includes('\0')
    ? path.posix.normalize(value)
    : undefined;
}

// 【補足】SSH ワークスペースでもそのまま通常ルートに渡してよい（SSH 用ファイルシステム抽象で動く）
// メソッドとパスの組を許可リスト（正規表現）で判定する。ここに無いルートは基本的に 501 で拒否される。
// 許可リスト方式なので、新しいルートを追加しても明示的に載せない限り SSH では安全側（拒否）に倒れる。
function isSshPassthroughRoute(req: Request): boolean {
  switch (req.method) {
    case 'GET':
      return /^\/(?:acp|file(?:\/bytes)?|stat|list|glob|trust|voice|runtime\/status|permissions|settings|providers|tools|sessions(?:\/(?:search|live-state))?|session-info|session-groups|session\/[^/]+\/(?:export|archive\/export|transcript|turn-index|tool-calls|turns\/[^/]+\/hooks))$/.test(
        req.path,
      );
    case 'POST':
      return /^\/(?:acp|voice(?:\/transcribe)?|file\/(?:write|edit|upload)|trust\/(?:request|grant)|runtime\/(?:ensure|stop)|permissions|settings|language|sessions\/(?:delete|archive|unarchive)|session-groups)$/.test(
        req.path,
      );
    case 'PATCH':
      return /^\/(?:session\/[^/]+\/(?:metadata|organization)|session-groups\/[^/]+)$/.test(
        req.path,
      );
    case 'DELETE':
      return /^\/(?:acp|session-groups\/[^/]+)$/.test(req.path);
    default:
      return false;
  }
}

// 【補足】SSH 経由でリモートの git を実行し、Git 関連の 4 ルートに応答する。
// - GET /git: ブランチ名・変更件数・stash 数・進行中の操作（rebase/merge 等）を返す（v: 2）
// - GET /git/diff: 変更ファイル一覧と行数統計（未追跡ファイル含む）
// - GET /git/diff/file: 1 ファイルの差分ハンク（hunk）
// - POST /git/check-ignore: 指定パスのうち .gitignore で無視されるものを返す
// 30 秒の全体タイムアウトとクライアント切断で中断する。各リモート実行の前後で
// generationGuard.assertOpen() を呼び、ワークスペースの世代が閉じられたら処理を打ち切る。
async function serveSshGit(
  req: Request,
  res: Response,
  runtime: WorkspaceRuntime,
): Promise<void> {
  applyReadHeaders(res);
  const connection = runtime.routeFileSystemFactory.sshWorkspace!;
  const client = new SshWorkspaceClient(connection);
  const abort = new AbortController();
  // 【補足】AbortSignal.any() は複数の中断シグナルのいずれかが発火したら中断される合成シグナルを作る
  // （ここではクライアント切断と 30 秒タイムアウトの OR）。
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]);
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.once('close', onClose);
  try {
    runtime.generationGuard?.assertOpen();
    if (
      req.query['cwd'] !== undefined &&
      req.query['cwd'] !== runtime.workspaceCwd
    ) {
      rejectSshWorkspaceOperation(res);
      return;
    }
    const filename = relativeGitPath(req.query['path']);
    const ignorePaths =
      req.path === '/git/check-ignore' ? safeBody(req)['paths'] : undefined;
    if (req.path === '/git/check-ignore' && !isGitIgnorePaths(ignorePaths)) {
      res.status(400).json({ error: 'invalid_paths', code: 'invalid_paths' });
      return;
    }
    const oldPath = relativeGitPath(req.query['oldPath']);
    if (
      req.path === '/git/diff/file' &&
      (!filename || (req.query['oldPath'] !== undefined && !oldPath))
    ) {
      res.status(400).json({
        code: 'invalid_path',
        error: 'A relative remote file path is required.',
      });
      return;
    }
    // 【補足】リモートで実行する git コマンド文字列を組み立てる。安全のための工夫:
    // - python3 経由で起動し、環境変数から GIT_* を全て除去して LC_ALL=C に固定する
    //   （GIT_DIR 等で別リポジトリを指されたり、ロケールで出力形式が変わったりするのを防ぐ）
    // - --no-optional-locks: 読み取りのみの操作でインデックスのロックを取らない
    // - --literal-pathspecs: パス中の * などをワイルドカードとして解釈させない（check-ignore は除く）
    // - core.fsmonitor=false / core.hooksPath=/dev/null: リポジトリ設定による任意コマンド実行を防ぐ
    // - 各引数は quoteSshArgument() でシェル用にクォートし、コマンドインジェクションを防ぐ
    const gitCommand = (args: string[]) =>
      [
        'python3',
        '-c',
        "import os,sys; env={k:v for k,v in os.environ.items() if not k.startswith('GIT_')}; env['LC_ALL']='C'; os.execvpe('git',['git']+sys.argv[1:],env)",
        '--no-pager',
        '--no-optional-locks',
        ...(args[0] === 'check-ignore' ? [] : ['--literal-pathspecs']),
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ]
        .map(quoteSshArgument)
        .join(' ');
    // 【補足】リモートでコマンドを 1 つ実行する（個別タイムアウト 15 秒）。allowFailure=false なら
    // 終了コード非 0 で例外にする。git() は gitCommand() と組み合わせた短縮形。
    const run = async (command: string, allowFailure = false) => {
      runtime.generationGuard?.assertOpen();
      const result = await client.execute(command, {
        signal,
        timeoutMs: 15_000,
      });
      runtime.generationGuard?.assertOpen();
      if (result.exitCode !== 0 && !allowFailure)
        throw new Error(result.stderr || 'Remote Git command failed.');
      return result;
    };
    const git = (args: string[], allowFailure = false) =>
      run(gitCommand(args), allowFailure);
    // 【補足】差分を計算できない／しない場合（Git リポジトリでない、マージ中など）の空応答。
    // パスによってファイル単位（hunks）か一覧（files）かの形を切り替える。
    const emptyDiff = () => ({
      v: 1,
      workspaceCwd: runtime.workspaceCwd,
      available: false,
      ...(req.path === '/git/diff/file'
        ? { path: req.query['path'], hunks: [] }
        : {
            filesCount: 0,
            linesAdded: 0,
            linesRemoved: 0,
            files: [],
            hiddenCount: 0,
          }),
    });
    // 【補足】まず Git リポジトリかどうかを確認する。リポジトリでなければ各ルートの「空」応答を返し、
    // それ以外の失敗（git が無い等）は例外として 503 に落とす。bare リポジトリ（ワークツリー無し）は 501。
    const repository = await git(['rev-parse', '--is-inside-work-tree'], true);
    if (repository.exitCode !== 0) {
      if (!repository.stderr.includes('not a git repository'))
        throw new Error(
          repository.stderr || 'Remote Git repository is unavailable.',
        );
      res.json(
        req.path === '/git/check-ignore'
          ? { v: 1, ignoredPaths: [] }
          : req.path === '/git'
            ? { v: 2, workspaceCwd: runtime.workspaceCwd, branch: null }
            : emptyDiff(),
      );
      return;
    }
    if (repository.stdout.trim() !== 'true') {
      rejectSshWorkspaceOperation(
        res,
        'SSH Git inspection requires a working tree.',
      );
      return;
    }
    // 【補足】check-ignore: パスを NUL 区切りで標準入力に流し込み、git check-ignore -z --stdin で判定する。
    // collectGitIgnoredPaths()（../server/git-ignored.ts）がパスを 16 件ずつのバッチに分けて問い合わせる
    // （第 4 引数 16 がバッチサイズ。既定値は 256）。
    if (isGitIgnorePaths(ignorePaths)) {
      const ignoredPaths = await collectGitIgnoredPaths(
        ignorePaths,
        (paths) =>
          run(
            `printf '%s\\0' ${paths.map((file) => quoteSshArgument(`./${file}`)).join(' ')} | ${gitCommand(['check-ignore', '-z', '--stdin'])}`,
            true,
          ),
        signal,
        16,
      );
      res.json({ v: 1, ignoredPaths });
      return;
    }
    const status = await git([
      'status',
      '--porcelain=v1',
      '--branch',
      '-z',
      '--',
      '.',
    ]);
    const tokens = status.stdout.split('\0').filter(Boolean);
    const header = tokens.shift() ?? '';
    const branch = parseStatusBranchLine(header);
    const counts = parseStatusEntries(tokens);
    // 【補足】.git ディレクトリ内のマーカーファイル名と、それが存在するときに進行中の Git 操作の対応表。
    // 下のシェルループで各マーカーの実パスを `git rev-parse --git-path` で求め、最初に存在したものを採用する。
    // `as const` によりキーと値がリテラル型になり、`keyof typeof operationNames` で安全に引ける。
    const operationNames = {
      'rebase-merge': 'rebase',
      'rebase-apply': 'rebase',
      MERGE_HEAD: 'merge',
      CHERRY_PICK_HEAD: 'cherry-pick',
      REVERT_HEAD: 'revert',
      BISECT_LOG: 'bisect',
    } as const;
    const operationResult = await run(
      `for marker in ${Object.keys(operationNames).map(quoteSshArgument).join(' ')}; do location=$(${gitCommand(['rev-parse', '--git-path'])} "$marker") || exit; if test -e "$location"; then printf '%s' "$marker"; break; fi; done; exit 0`,
    );
    const operation =
      operationNames[operationResult.stdout as keyof typeof operationNames];
    if (req.path === '/git') {
      const stash = await git(['stash', 'list', '--format=%H']);
      res.json({
        v: 2,
        workspaceCwd: runtime.workspaceCwd,
        ...branch,
        ...counts,
        stashCount: stash.stdout.split('\n').filter(Boolean).length,
        computedAt: Date.now(),
        ...(operation ? { operation } : {}),
      });
      return;
    }
    // 【補足】bisect 以外の操作（rebase/merge など）が進行中か、コンフリクトがあるときは空応答
    // （available: false）にする。途中状態の差分を表示しないため、また bisect は作業ツリーの変更を
    // 伴わないので除外している【推測】。
    if ((operation && operation !== 'bisect') || counts.conflicted > 0) {
      res.json(emptyDiff());
      return;
    }
    // 【補足】まだコミットが無い（unborn）ブランチでは HEAD が存在しないため、空ツリーのハッシュ
    // （`git hash-object -t tree /dev/null`）を比較基準にする。
    const unborn = /^## (?:No commits yet|Initial commit) on /.test(header);
    const base = unborn
      ? (await git(['hash-object', '-t', 'tree', '/dev/null'])).stdout.trim()
      : 'HEAD';
    const diffArgs = [
      'diff',
      '--relative',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      base,
    ];
    const untracked = (
      await git(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'])
    ).stdout
      .split('\0')
      .filter(Boolean);
    // 【補足】未追跡ファイルは git diff に現れないので、リモートのヘルパースクリプトの
    // 'gitUntrackedStats' 操作でサイズ・行数上限付きで内容（行）を読み出す。
    const readUntracked = async (name: string) => {
      const [read] = await client.request<
        Array<{ lines?: string[]; truncated: boolean }>
      >(
        'gitUntrackedStats',
        {
          paths: [name],
          maxBytes: MAX_DIFF_SIZE_BYTES,
          maxLines: MAX_LINES_PER_FILE,
        },
        signal,
      );
      runtime.generationGuard?.assertOpen();
      return { lines: read!.lines ?? [], truncated: read!.truncated };
    };
    if (req.path === '/git/diff') {
      const result = parseGitNumstat(
        (await git([...diffArgs, '--numstat', '-z', '--', '.'])).stdout,
      );
      // 【補足】変更ファイル数が多すぎる場合は詳細一覧を省き、件数だけを返す（hiddenCount に全件数）。
      if (result.stats.filesCount + untracked.length > MAX_FILES_FOR_DETAILS) {
        const filesCount = result.stats.filesCount + untracked.length;
        res.json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          available: true,
          ...result.stats,
          filesCount,
          files: [],
          hiddenCount: filesCount,
        });
        return;
      }
      const deleted = parseDeletedFromNameStatus(
        (await git([...diffArgs, '--name-status', '-z', '--', '.'])).stdout,
      );
      for (const [name, stats] of result.perFileStats)
        if (deleted.has(name)) stats.isDeleted = true;
      const untrackedStats = untracked.length
        ? await client.request<
            Array<{
              path: string;
              added: number;
              isBinary: boolean;
              truncated: boolean;
            }>
          >(
            'gitUntrackedStats',
            { paths: untracked, maxBytes: MAX_DIFF_SIZE_BYTES },
            signal,
          )
        : [];
      for (const stats of untrackedStats) {
        result.stats.linesAdded += stats.added;
        if (result.perFileStats.size < MAX_FILES) {
          result.perFileStats.set(stats.path, {
            added: stats.added,
            removed: 0,
            isBinary: stats.isBinary,
            isUntracked: true,
            truncated: stats.truncated,
          });
        }
      }
      result.stats.filesCount += untracked.length;
      runtime.generationGuard?.assertOpen();
      res.json({
        v: 1,
        workspaceCwd: runtime.workspaceCwd,
        available: true,
        ...result.stats,
        files: [...result.perFileStats].map(([name, stats]) => ({
          path: name,
          ...stats,
          isUntracked: stats.isUntracked ?? false,
          isDeleted: stats.isDeleted ?? false,
          truncated: stats.truncated ?? false,
        })),
        hiddenCount: Math.max(
          0,
          result.stats.filesCount - result.perFileStats.size,
        ),
      });
      return;
    }
    // 【補足】未追跡ファイルの「差分」は、全行を追加行（'+'）とする 1 つのハンクとして合成する。
    if (untracked.includes(filename!)) {
      const read = await readUntracked(filename!);
      runtime.generationGuard?.assertOpen();
      const lines = read.lines.slice(0, MAX_LINES_PER_FILE);
      res.json({
        v: 1,
        workspaceCwd: runtime.workspaceCwd,
        path: req.query['path'],
        available: lines.length > 0,
        ...(read.truncated || read.lines.length > lines.length
          ? { truncated: true }
          : {}),
        hunks: lines.length
          ? [
              {
                oldStart: 0,
                oldLines: 0,
                newStart: 1,
                newLines: lines.length,
                lines: lines.map((line) => '+' + line),
              },
            ]
          : [],
      });
      return;
    }
    const truncated = new Set<string>();
    const diff = await git([
      ...diffArgs,
      '--find-renames',
      '--',
      ...(oldPath ? [oldPath] : []),
      filename!,
    ]);
    const hunks = parseGitDiff(diff.stdout, truncated).get(filename!) ?? [];
    res.json({
      v: 1,
      workspaceCwd: runtime.workspaceCwd,
      path: req.query['path'],
      available: hunks.length > 0,
      hunks,
      ...(truncated.has(filename!) ? { truncated: true } : {}),
    });
  } catch (error) {
    // 【補足】世代が閉じられたエラーは専用の応答（sendGenerationClosedError）、それ以外は 503 として返す。
    if (!res.headersSent && !sendGenerationClosedError(res, error)) {
      res.status(503).json({
        code: 'ssh_workspace_unavailable',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    res.off('close', onClose);
    client.dispose();
  }
}

// 【補足】`/workspaces/:workspace` 配下に Express ミドルウェアを登録する。判定順:
// 1. セレクタ（ワークスペース ID または絶対パス）から候補ランタイムを引き、SSH ワークスペースでなければ next()
// 2. 正式なエントリ解決（見つからなければ resolve 側がエラー応答済み）
// 3. ワークスペース自体への GET/PATCH/DELETE（パス '/'）と、許可リストのルートは next() で素通し
// 4. Git の 4 ルートは信頼済みワークスペースに限り serveSshGit() で処理
// 5. それ以外は 501 で拒否
// Express ミドルウェアは登録順に評価されるため、server.ts ではワークスペース配下の通常ルートより前に登録される
// 必要がある（後に登録すると通常ルートが先に応答し、SSH の境界チェックを素通りしてしまう）。
export function registerSshWorkspaceBoundary(
  app: Application,
  registry: WorkspaceRegistry,
): void {
  app.use('/workspaces/:workspace', (req, res, next) => {
    const selector = req.params['workspace'] ?? '';
    const candidate =
      registry.getEntryByWorkspaceId(selector)?.current?.runtime ??
      (isPortableAbsolutePath(selector)
        ? resolveManagedWorkspaceRuntimeByPathSelector(registry, selector)
        : undefined);
    if (!candidate?.routeFileSystemFactory?.sshWorkspace) {
      next();
      return;
    }
    const entry = resolveWorkspaceEntryFromParam(registry, req, res);
    if (!entry) return;
    if (!entry.current?.runtime.routeFileSystemFactory?.sshWorkspace) {
      next();
      return;
    }
    if (req.path === '/' && ['DELETE', 'PATCH', 'GET'].includes(req.method)) {
      next();
      return;
    }
    if (isSshPassthroughRoute(req)) {
      next();
      return;
    }
    const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
    if (!runtime) return;
    if (
      (req.method === 'GET' &&
        /^\/git(?:\/diff(?:\/file)?)?$/.test(req.path)) ||
      (req.method === 'POST' && req.path === '/git/check-ignore')
    ) {
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      void serveSshGit(req, res, runtime);
      return;
    }
    rejectSshWorkspaceOperation(res);
  });
}

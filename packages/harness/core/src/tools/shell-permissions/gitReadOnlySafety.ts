/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「git の読み取り専用コマンド（git status / git log 等）を確認なしで自動許可してよいか」を、
// 作業ディレクトリ周辺の .git 構造を調べて判定する。
// なぜ必要か: git は読み取り系コマンドでも、リポジトリの設定（.git/config の core.fsmonitor や
// core.pager、hooks 等）経由で任意のプログラムを実行しうる。攻撃者が作業ツリー内に偽の .git や
// ベアリポジトリ風のファイル（HEAD / objects / refs）を仕込むと、`git status` だけで悪意あるコマンドが走る。
// そこで、git 自体は一切実行せずにファイルのメタデータだけを見て「普通の、信頼できるリポジトリか」を確認する。
// 主な呼び出し元: shellReadOnlyValidation.ts / shellPermissions.ts（bash）と powerShellPermissions.ts（PowerShell）の読み取り専用判定、
// および ShellReadOnlyContext 型は tool-checkers/checker-registry.ts 等で使われる。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyPathShape } from '../../utils/pathShape.js';

/** Execution context supplied by the host, never by model tool arguments. （ホスト側が与える実行コンテキスト。モデルのツール引数から受け取ることは決してない。） */
// 【補足】cwd をモデルが指定できると、判定対象のディレクトリをすり替えられてしまうため。
export interface ShellReadOnlyContext {
  cwd: string;
}

// 【補足】HEAD や `.git` ファイル（gitdir: ポインタ）のような制御ファイルの読み取り上限。
// 本物ならせいぜい数十バイト。巨大ファイルや特殊ファイルを読まされて固まるのを防ぐ。
const MAX_CONTROL_FILE_BYTES = 4096;

// 【補足】制御ファイルを安全に読む。lstat（シンボリックリンクを辿らない stat）で通常ファイルかつ
// 4096 バイト以下であることを確認し、NUL 文字を含む（バイナリっぽい）内容なら undefined を返す。
// ファイルが無いなどの例外はそのまま呼び出し元へ投げる。
function readControlFile(file: string): string | undefined {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_CONTROL_FILE_BYTES) return undefined;
  const text = fs.readFileSync(file, 'utf8');
  return text.includes('\0') ? undefined : text;
}

// 【補足】directory/HEAD が正しい形式かを確認する。許容する形式:
//   - "ref: refs/heads/main" のようなシンボリック参照
//   - 40 桁（SHA-1）または 64 桁（SHA-256）の 16 進コミットハッシュ（detached HEAD）
function hasGitHead(directory: string): boolean {
  try {
    const head = readControlFile(path.join(directory, 'HEAD'));
    return (
      head !== undefined &&
      /^(?:ref:[ \t]*refs\/|[0-9a-f]{40}(?:[0-9a-f]{24})?[ \t\r\n]*$)/.test(
        head,
      )
    );
  } catch {
    return false;
  }
}

// 【補足】directory（= .git ディレクトリ）が「普通のリポジトリ」かを確認する:
//   1. HEAD が正しい形式
//   2. objects と refs がディレクトリで、実行（検索）権限がある
//   3. commondir ファイルが無い（commondir は worktree が別リポジトリの共有データを指すための仕組みで、
//      ここでは追跡せず「普通ではない」とみなす）
function isRegularRepository(directory: string): boolean {
  if (!hasGitHead(directory)) return false;
  try {
    for (const name of ['objects', 'refs']) {
      const file = path.join(directory, name);
      if (!fs.statSync(file).isDirectory()) return false;
      fs.accessSync(file, fs.constants.X_OK);
    }
    return !fs.existsSync(path.join(directory, 'commondir'));
  } catch {
    return false;
  }
}

/** Inspect metadata only: running Git here could itself invoke repo config. （メタデータだけを調べる。ここで Git を実行すると、それ自体がリポジトリ設定を呼び出しかねないため。） */
// 【補足】戻り値: undefined なら「安全（自動許可してよい）」、文字列なら「確認が必要な理由」。
// 処理手順:
//   1. cwd がネットワークパス（UNC 等）なら検証不能として理由を返す
//   2. realpath で実体パスに解決し、比較用に NFC 正規化・小文字化（大文字小文字を区別しない FS 対策）
//   3. cwd から親ディレクトリへ 1 つずつ遡り、各階層で inspectGitEntry() により .git を調べる
//      - 'trusted'（信頼できるリポジトリを発見）→ undefined（安全）
//      - 'unverified'（.git はあるが検証できない）→ 理由を返す
//      - 'none'（.git が無い）→ その階層にベアリポジトリの痕跡（HEAD/objects/refs）が無いか確認して上へ進む
//   4. ルートまで何も無ければ undefined（git リポジトリ外なので git は危険な設定を読まない）
export function gitReadOnlyContextReason(
  context: ShellReadOnlyContext,
): string | undefined {
  const { cwd } = context;
  let resolvedCwd: string;
  let canonicalCwd: string;
  try {
    if (classifyPathShape(cwd).network.kind === 'network') {
      return 'Git working directory cannot be verified locally';
    }
    resolvedCwd = fs.realpathSync(cwd).normalize('NFC');
    canonicalCwd = resolvedCwd.toLowerCase();
  } catch {
    return 'Git working directory cannot be verified';
  }

  // 【補足】ある階層の `.git` エントリを分類する内部関数（関数内関数。外側の canonicalCwd を参照するクロージャ）。
  // 戻り値はユニオン型のリテラル 'trusted' | 'unverified' | 'none'（Java なら enum で表すところ）。
  //   - .git がディレクトリ → isRegularRepository() で判定
  //   - .git がシンボリックリンク → リンク先を追跡
  //   - .git がファイル → "gitdir: <path>" 形式のポインタ（worktree / submodule で使われる）を追跡
  //   - リンク先・ポインタ先は realpath で解決し、作業ツリー内を指していたり、パスに .git を含まなかったりしたら 'unverified'
  function inspectGitEntry(
    directory: string,
  ): 'trusted' | 'unverified' | 'none' {
    const entry = path.join(directory, '.git');
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(entry);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'none'
        : 'unverified';
    }
    try {
      if (stat.isDirectory()) {
        return isRegularRepository(entry) ? 'trusted' : 'none';
      }
      let target: string;
      if (stat.isSymbolicLink()) {
        target = fs.readlinkSync(entry);
      } else if (stat.isFile()) {
        const text = readControlFile(entry);
        if (text === undefined) return 'unverified';
        if (!text.startsWith('gitdir: ')) return 'none';
        target = text.slice(8).replace(/[\r\n]+$/, '');
      } else {
        return 'none';
      }
      if (classifyPathShape(target).network.kind === 'network')
        return 'unverified';
      const resolved = fs.realpathSync(path.resolve(directory, target));
      const normalized = resolved.normalize('NFC').toLowerCase();
      // A planted pointer into the working tree is not trusted. Linked
      // worktrees/submodules can point into another repository's .git tree.
      // 作業ツリー内を指すように仕込まれたポインタは信頼しない。
      // （正当な）リンクされた worktree や submodule は、別リポジトリの .git ツリー内を指すことがある。
      if (
        normalized === canonicalCwd ||
        normalized.startsWith(canonicalCwd + path.sep) ||
        !normalized.split(path.sep).includes('.git')
      )
        return 'unverified';
      return hasGitHead(resolved) ? 'trusted' : 'none';
    } catch {
      return 'unverified';
    }
  }

  // 【補足】終了条件のない for ループ。path.dirname() がルートで自分自身を返したら終了する。
  // 'none' の階層で HEAD がファイル/リンクとして、または objects / refs が（種類を問わず）存在したら、
  // ベアリポジトリ（.git を持たず直下に git データがある形式）とみなし、確認を要求する。
  for (let directory = resolvedCwd; ; ) {
    const state = inspectGitEntry(directory);
    if (state === 'trusted') return undefined;
    if (state === 'unverified')
      return 'Git directory redirection cannot be verified';
    for (const name of ['HEAD', 'objects', 'refs']) {
      try {
        const stat = fs.lstatSync(path.join(directory, name));
        if (name !== 'HEAD' || stat.isFile() || stat.isSymbolicLink()) {
          return 'Bare repository indicators require permission checks';
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return 'Git repository layout cannot be verified';
        }
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

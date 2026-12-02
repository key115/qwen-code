/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Which agent programs this machine can run (Host enrollment
 * and the local runtime both advertise the result).
 *
 * qwen is always available: it is this process. claude and codex are looked
 * up on PATH (or at `QWEN_AGENT_CLAUDE_PATH` / `QWEN_AGENT_CODEX_PATH`), asked
 * for `--version` with a 10s bound, and compared with `MIN_PROGRAM_VERSIONS`
 * (Multica server/pkg/agent/version.go, internal/daemon/agents_probe.go).
 * Results are cached for 60s per environment.
 *
 * 日本語
 * このマシンがどのエージェントプログラムを実行できるか（Host の登録（enrollment）とローカルランタイムの
 * 両方がこの結果を広告する）。
 *
 * qwen は常に利用可能（このプロセス自身であるため）。claude と codex は PATH 上
 * （または `QWEN_AGENT_CLAUDE_PATH` / `QWEN_AGENT_CODEX_PATH` で指定された場所）から探し、
 * 10 秒の制限付きで `--version` を問い合わせ、`MIN_PROGRAM_VERSIONS` と比較する
 * （Multica の server/pkg/agent/version.go、internal/daemon/agents_probe.go に倣った実装）。
 * 結果は環境ごとに 60 秒キャッシュされる。
 */

// 【補足】このファイルの役割: 外部エージェント CLI（claude / codex）がインストール済みか・最低バージョンを
// 満たすかを調べる「プローブ」。主な呼び出し元:
// - packages/cli/src/serve/agent-host-programs.ts（Host 参加時に利用可能プログラムを報告）
// - packages/cli/src/serve/routes/workspace-agents.ts（ワークスペースで選べるプログラム一覧）
// - ./adapters/index.ts の agentProgramExecutable()（実際に spawn する実行ファイルパスの決定）
// 子プロセス起動（execFile）を伴うため、テスト用の差し替え口（runVersion / isExecutable 等）を持つ。

import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import {
  MIN_PROGRAM_VERSIONS,
  type HostProgramProbe,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { CLAUDE_PATH_ENV } from './adapters/claude-cli.js';
import { CODEX_PATH_ENV } from './adapters/codex-app-server.js';

export const PROGRAM_PROBE_CACHE_MS = 60_000;
export const PROGRAM_VERSION_TIMEOUT_MS = 10_000;

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
type ProbedProgram = 'claude' | 'codex';

// 【補足】プローブ対象と、実行ファイルパスを上書きする環境変数名の対応表。
const PROGRAMS: ReadonlyArray<{ program: ProbedProgram; envVar: string }> = [
  { program: 'claude', envVar: CLAUDE_PATH_ENV },
  { program: 'codex', envVar: CODEX_PATH_ENV },
];

export interface ProbeAgentProgramsOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seams. （テスト用の差し替え口） */
  runVersion?: (executable: string, env: NodeJS.ProcessEnv) => Promise<string>;
  isExecutable?: (file: string) => boolean;
  platform?: NodeJS.Platform;
  now?: () => number;
}

// 【補足】通常ファイルであり、かつ（Windows 以外では）実行権限があるかを判定する。
// Windows には実行ビットの概念がないため X_OK のチェックを省く。例外はすべて「実行不可」とみなす。
function defaultIsExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Absolute path of `name` on `env.PATH`, honouring `PATHEXT` on Windows
 * (where an npm CLI is `claude.cmd`). A name with a path separator is
 * resolved as given.
 *
 * 日本語
 * `env.PATH` 上にある `name` の絶対パス。Windows では `PATHEXT` を考慮する
 * （Windows では npm 製 CLI の実体は `claude.cmd` になるため）。パス区切り文字を含む名前は、
 * そのまま（相対なら cwd 基準で）解決する。
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  isExecutable: (file: string) => boolean = defaultIsExecutable,
): string | undefined {
  // PATHEXT first, bare name last (as cmd.exe does): npm puts an
  // extension-less `sh` script beside `claude.cmd`, and that script cannot
  // be executed on Windows.
  // PATHEXT の拡張子を先に、拡張子なしの名前を最後に試す（cmd.exe と同じ順序）:
  // npm は `claude.cmd` の隣に拡張子なしの `sh` スクリプトを置くが、
  // そのスクリプトは Windows では実行できないため。
  const extensions =
    platform === 'win32'
      ? [
          ...(env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .filter(Boolean),
          '',
        ]
      : [''];
  // Windows file names are case-insensitive, so PATHEXT's case is fine.
  // Windows のファイル名は大文字小文字を区別しないので、PATHEXT の大文字表記のままで問題ない。
  const withExtensions = (base: string) => extensions.map((ext) => base + ext);
  if (name.includes('/') || (platform === 'win32' && name.includes('\\'))) {
    const base = isAbsolute(name) ? name : resolve(name);
    return withExtensions(base).find(isExecutable);
  }
  // 【補足】Windows では環境変数名が大文字小文字を区別せず `Path` 等の表記もあり得るため、
  // 実際のキー名を探してから参照する。
  const pathKey =
    platform === 'win32'
      ? (Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH')
      : 'PATH';
  for (const dir of (env[pathKey] ?? '').split(
    platform === 'win32' ? ';' : delimiter,
  )) {
    if (!dir) continue;
    const found = withExtensions(join(dir, name)).find(isExecutable);
    if (found) return found;
  }
  return undefined;
}

// 【補足】`<executable> --version` を子プロセスで実行し、標準出力を返す。
// - Windows の .cmd/.bat（npm のシム）は直接 execFile できないので shell 経由で、パスを引用符で囲んで起動する。
// - timeout 超過時は SIGKILL で確実に殺す。maxBuffer で出力量の上限を 64KB に制限する。
// - コールバック API を `new Promise` で包んで async/await で使えるようにしている。
function defaultRunVersion(
  executable: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const shim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable);
  return new Promise((resolvePromise, reject) => {
    execFile(
      shim ? `"${executable}"` : executable,
      ['--version'],
      {
        env,
        timeout: PROGRAM_VERSION_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        windowsHide: true,
        shell: shim,
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => {
        // The answer may be complete even if the CLI left a pipe open
        // (Multica `salvageProbeAnswer`); a recognisable version wins.
        // CLI がパイプを開いたままにした（そのためタイムアウト等でエラーになった）場合でも、
        // 応答自体は完結していることがある（Multica の `salvageProbeAnswer` と同じ考え方）。
        // 認識できるバージョンが出力にあれば、エラーより優先して成功とみなす。
        if (error && !parseSemver(String(stdout))) reject(error);
        else resolvePromise(String(stdout));
      },
    );
  });
}

// 【補足】タプル型: 長さ 3 の number 配列（major, minor, patch）。
type Semver = [number, number, number];

// 【補足】テキスト中の最初の `x.y.z`（先頭の v は任意）を抜き出す。見つからなければ undefined。
// 例: "2.1.3 (Claude Code)" → [2, 1, 3]
export function parseSemver(text: string): Semver | undefined {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

// 【補足】a < b を major → minor → patch の順で比較する。`!` は「undefined ではない」と
// コンパイラに伝える非 null アサーション（タプルなので実際には常に値がある）。
function lessThan(a: Semver, b: Semver): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return false;
}

/** The first line carrying a version, else the trimmed output. （バージョンを含む最初の行。なければ出力全体をトリムしたもの） */
function versionLine(output: string): string {
  for (const line of output.split('\n')) {
    if (parseSemver(line)) return line.trim();
  }
  return output.trim();
}

// 【補足】1 プログラム分のプローブ。手順:
// 1. 環境変数の上書き指定があればそれを、なければプログラム名で PATH 検索する。
// 2. 見つからなければ available: false と理由（UI 表示用）を返す。
// 3. `--version` を実行。失敗したら available: false。
// 4. バージョンが解析できなければ available: true（下の TODO 参照）。
// 5. 最低バージョン未満なら available: false とアップグレードを促す理由を返す。
// `Required<Omit<..., 'now'>>` は「now を除いた全プロパティを必須にした型」（ユーティリティ型）。
async function probeOne(
  program: ProbedProgram,
  envVar: string,
  options: Required<Omit<ProbeAgentProgramsOptions, 'now'>>,
): Promise<HostProgramProbe> {
  const { env } = options;
  const override = env[envVar]?.trim();
  const executable = findOnPath(
    override || program,
    env,
    options.platform,
    options.isExecutable,
  );
  if (!executable) {
    return {
      program,
      available: false,
      reason: override
        ? `${envVar}=${override} is not an executable file.`
        : `${program} was not found on PATH.`,
    };
  }
  let output: string;
  try {
    output = await options.runVersion(executable, env);
  } catch (error) {
    return {
      program,
      available: false,
      reason: `${program} --version failed: ${(error as Error).message}`,
    };
  }
  const version = versionLine(output);
  const detected = parseSemver(version);
  const minimum = parseSemver(MIN_PROGRAM_VERSIONS[program])!;
  if (!detected) {
    // TODO(multi-agent): an unparsable version is treated as available, so
    // an unusual build is not locked out; revisit if old CLIs slip through.
    // TODO(multi-agent): 解析できないバージョンは「利用可能」として扱い、珍しいビルドが締め出されないようにしている。
    // 古い CLI がすり抜けるようなら見直すこと。
    return { program, available: true, ...(version ? { version } : {}) };
  }
  if (lessThan(detected, minimum)) {
    return {
      program,
      version,
      available: false,
      reason: `${program} ${detected.join('.')} is below the minimum ${MIN_PROGRAM_VERSIONS[program]}; please upgrade.`,
    };
  }
  return { program, version, available: true };
}

// 【補足】プローブ結果のキャッシュ。値として Promise 自体を保持するので、同時に複数の呼び出しが来ても
// 子プロセスは 1 回しか起動されない（進行中の Promise を共有する）。
const cache = new Map<
  string,
  { at: number; result: Promise<HostProgramProbe[]> }
>();

// 【補足】キャッシュキーは結果に影響する環境変数（PATH, PATHEXT, 各上書き変数）の組。
function cacheKey(env: NodeJS.ProcessEnv): string {
  return JSON.stringify([
    env['PATH'] ?? env['Path'] ?? '',
    env['PATHEXT'] ?? '',
    ...PROGRAMS.map(({ envVar }) => env[envVar] ?? ''),
  ]);
}

/** Probes qwen, claude and codex; cached for {@link PROGRAM_PROBE_CACHE_MS}. （qwen・claude・codex をプローブする。結果は PROGRAM_PROBE_CACHE_MS の間キャッシュされる） */
// 【補足】claude と codex は Promise.all で並行に調べ、先頭に常に利用可能な qwen を加えて返す。
export function probeAgentPrograms(
  options: ProbeAgentProgramsOptions = {},
): Promise<HostProgramProbe[]> {
  const env = options.env ?? process.env;
  const now = (options.now ?? Date.now)();
  const key = cacheKey(env);
  const hit = cache.get(key);
  if (hit && now - hit.at < PROGRAM_PROBE_CACHE_MS) return hit.result;
  const resolved = {
    env,
    runVersion: options.runVersion ?? defaultRunVersion,
    isExecutable: options.isExecutable ?? defaultIsExecutable,
    platform: options.platform ?? process.platform,
  };
  const result = Promise.all(
    PROGRAMS.map(({ program, envVar }) => probeOne(program, envVar, resolved)),
  ).then((probes): HostProgramProbe[] => [
    { program: 'qwen', available: true },
    ...probes,
  ]);
  cache.set(key, { at: now, result });
  // A rejected probe (it should not reject) must not stick for 60s.
  // 失敗した（reject された）プローブ結果が 60 秒間キャッシュに残ってはならない（本来 reject はしない想定）。
  result.catch(() => cache.delete(key));
  return result;
}

/** Test seam: forget cached probes. （テスト用: キャッシュ済みのプローブ結果を破棄する） */
export function clearAgentProgramProbeCache(): void {
  cache.clear();
}

/** Executable to run for a program: the env override, else the bare name. （プログラムの実行に使う実行ファイル: 環境変数での上書きがあればそれ、なければ素の名前） */
// 【補足】【注意: 実装との差異】コメントは「なければ素の名前」とあるが、実装は PATH 上で解決した絶対パスを返し、
// 見つからなければ undefined を返す。./adapters/index.ts で claude / codex アダプターを作る際に呼ばれる。
export function agentProgramExecutable(
  program: ProbedProgram,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const envVar = PROGRAMS.find((entry) => entry.program === program)!.envVar;
  const override = env[envVar]?.trim();
  if (override) return override;
  // Resolve on PATH so a Windows `.cmd` shim is spawned through a shell.
  // PATH 上で解決しておくことで、Windows の `.cmd` シムを（拡張子から判断して）shell 経由で起動できるようにする。
  return findOnPath(program, env);
}

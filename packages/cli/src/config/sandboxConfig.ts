/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SandboxConfig } from '@qwen-code/qwen-code-core';
import {
  FatalSandboxError,
  stripAnsiAndControl,
} from '@qwen-code/qwen-code-core';
import commandExists from 'command-exists';
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import { getPackageJson } from '../utils/package.js';
import type { Settings } from './settings.js';
import { validateExecutionSandboxSelection } from './execution-sandbox-settings.js';

// This is a stripped-down version of the CliArgs interface from config.ts
// to avoid circular dependencies.
//
// 日本語
// config.ts の CliArgs インターフェースを、循環依存を避けるために
// 必要な部分だけに絞った型。
interface SandboxCliArgs {
  sandbox?: boolean | string;
  sandboxImage?: string;
}

const VALID_SANDBOX_COMMANDS: ReadonlyArray<SandboxConfig['command']> = [
  'docker',
  'podman',
  'sandbox-exec',
];

/**
 * Backends that start a container and therefore need an image. The others
 * confine the current process in place.
 *
 * 日本語
 * コンテナを起動するバックエンドにはイメージが必要。
 * ほかのバックエンドは、現在のプロセスをその場で隔離する。
 */
const CONTAINER_SANDBOX_COMMANDS: ReadonlyArray<SandboxConfig['command']> = [
  'docker',
  'podman',
];

function isContainerSandboxCommand(command: SandboxConfig['command']): boolean {
  return CONTAINER_SANDBOX_COMMANDS.includes(command);
}

function isSandboxCommand(value: string): value is SandboxConfig['command'] {
  return (VALID_SANDBOX_COMMANDS as readonly string[]).includes(value);
}

// A healthy `docker version` answers in roughly 200-500ms, so this is already
// an order of magnitude of headroom. Keeping it tight matters because a wedged
// daemon blocks startup for the full cap.
//
// 日本語
// 正常な `docker version` はおよそ 200～500 ms で応答するため、上限にはすでに一桁分の余裕がある。
// 応答しないデーモンで起動が上限時間いっぱい止まるので、
// 上限を長くしすぎないことが重要。
const SANDBOX_PROBE_TIMEOUT_MS = 5_000;

// `loadSandboxConfig` runs twice on a sandboxed startup — once for the sandbox
// hop and once inside loadCliConfig — so selection is entered more than once
// per process. Cache each command's probe outcome so a runtime is contacted at
// most once; otherwise the wedged-daemon-then-fallback case pays the timeout
// twice. Daemon state changing mid-startup is not worth serving. Mirrors the
// ripgrep health cache (`ripgrepUtils.ts`).
//
// 日本語
// サンドボックスを使う起動では `loadSandboxConfig` を、サンドボックスに入るときと
// loadCliConfig 内の 2 回呼ぶ。このため 1 プロセスで複数回選択する。
// コマンドごとの確認結果をキャッシュし、各ランタイムに最大 1 回だけ接続する。
// これがないと、応答しないデーモンから別の候補に切り替えるときも
// 2 回タイムアウトまで待つ。起動中のデーモン状態の変化はここでは扱わない。
// ripgrep の稼働確認のキャッシュ（`ripgrepUtils.ts`）と同じ考え方。
const probeCache = new Map<SandboxConfig['command'], string | undefined>();

/** Clears the per-process probe cache so tests stay hermetic. （プロセス単位の確認結果を消し、テスト間の状態を分離する。） */
export function resetSandboxProbeCacheForTest(): void {
  probeCache.clear();
}

/**
 * Confirms that a sandbox command can actually run, not merely that it is on
 * PATH. A present container CLI is not a usable one: Docker Desktop may be
 * stopped, the daemon may be unreachable, or the user may not be in the
 * `docker` group. `version` is the cheapest command that still contacts the
 * daemon, so it fails exactly when the runtime would fail later.
 *
 * `sandbox-exec` is a kernel facility rather than a daemon-backed client, so
 * its presence on PATH is already sufficient.
 *
 *
 * 日本語
 * サンドボックスコマンドが PATH にあるだけでなく、実際に実行できるかを調べる。
 * CLI が存在しても、Docker Desktop が止まっている、デーモンに接続できない、
 * ユーザーが `docker` グループに属さないといった理由で使えない場合がある。
 * `version` はデーモンに接続する最も軽いコマンドなので、後でランタイムを使えない場合にここで失敗する。
 * `sandbox-exec` はデーモンを使うクライアントではなくカーネルの機能なので、PATH 上にあれば足りる。
 * @returns The failure output when the command cannot run, or undefined when it
 *          is usable. The result is cached per command for the process.
 *
 * 実行できない場合は失敗時の出力、利用可能なら undefined。プロセス内でコマンドごとに結果をキャッシュする。
 */
function probeSandboxCommand(
  command: SandboxConfig['command'],
): string | undefined {
  if (command === 'sandbox-exec') {
    return undefined;
  }
  if (probeCache.has(command)) {
    return probeCache.get(command);
  }
  const failure = runSandboxProbe(command);
  probeCache.set(command, failure);
  return failure;
}

function runSandboxProbe(
  command: SandboxConfig['command'],
): string | undefined {
  try {
    const result = spawnSync(command, ['version'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: SANDBOX_PROBE_TIMEOUT_MS,
    });
    if (result.error) {
      return result.error.message;
    }
    if (result.status === 0) {
      return undefined;
    }
    const output = `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
    const firstLine = output
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    // The runtime's own output reaches a FatalSandboxError message, so strip
    // ANSI/control characters from that untrusted string before it hits the
    // terminal. Check for emptiness AFTER stripping: a line that is only
    // control characters strips to '', which is falsy — return that and the
    // caller reads the broken runtime as usable, the very bug this guards.
    //
    // 日本語
    // ランタイムの出力は FatalSandboxError のメッセージに入る。
    // 信頼できない文字列の ANSI エスケープと制御文字を、
    // 端末に出る前に取り除く。空かどうかは除去後に調べる。
    // 制御文字だけの行は '' になり、偽とみなされる。そのまま返すと、
    // 壊れたランタイムを呼び出し元が利用可能と判定する。この処理はそれを防ぐ。
    const stripped = firstLine ? stripAnsiAndControl(firstLine).trim() : '';
    const probeLabel = `${command} version`;
    return stripped || `'${probeLabel}' exited with ${result.status}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function getSandboxCommand(
  sandbox?: boolean | string,
): SandboxConfig['command'] | '' {
  // If the SANDBOX env var is set, we're already inside the sandbox.
  //
  // 日本語
  // SANDBOX が設定済みなら、すでにサンドボックス内で実行している。
  if (process.env['SANDBOX']) {
    return '';
  }

  // note environment variable takes precedence over argument (from command line or settings)
  //
  // 日本語
  // 環境変数は、コマンドラインや設定ファイルの引数より優先する。
  const environmentConfiguredSandbox =
    process.env['QWEN_SANDBOX']?.toLowerCase().trim() ?? '';
  sandbox =
    environmentConfiguredSandbox?.length > 0
      ? environmentConfiguredSandbox
      : sandbox;
  if (sandbox === '1' || sandbox === 'true') sandbox = true;
  else if (sandbox === '0' || sandbox === 'false' || !sandbox) sandbox = false;

  if (sandbox === false) {
    return '';
  }

  // An explicitly named command can come from QWEN_SANDBOX, --sandbox, or
  // tools.sandbox in settings. Naming the wrong one sends the user looking in
  // a place they never configured, so only claim the env var when it won.
  //
  // 日本語
  // コマンドの明示指定は QWEN_SANDBOX、--sandbox、または設定の tools.sandbox から得る。
  // 誤った取得元を示すとユーザーは設定していない箇所を調べるため、
  // 環境変数を表示するのはそれが優先された場合に限る。
  const sandboxSource =
    environmentConfiguredSandbox.length > 0 ? ' (from QWEN_SANDBOX)' : '';

  if (typeof sandbox === 'string' && sandbox) {
    if (!isSandboxCommand(sandbox)) {
      throw new FatalSandboxError(
        `Invalid sandbox command '${sandbox}'. Must be one of ${VALID_SANDBOX_COMMANDS.join(
          ', ',
        )}`,
      );
    }
    // confirm that specified command exists
    //
    // 日本語
    // 指定したコマンドが存在するか確認する。
    if (commandExists.sync(sandbox)) {
      // An explicit choice is never silently overridden — but it is still
      // probed, so the failure names the runtime instead of surfacing later as
      // an opaque container error.
      //
      // 日本語
      // 明示的な選択は通知なしに上書きしないが、稼働確認は行う。
      // ここで失敗を確認すれば、後から原因の分からないコンテナエラーになる前に、
      // 利用できないランタイムの名前を示せる。
      const failure = probeSandboxCommand(sandbox);
      if (failure) {
        throw new FatalSandboxError(
          `Sandbox command '${sandbox}'${sandboxSource} is installed but cannot run: ${failure}`,
        );
      }
      return sandbox;
    }
    throw new FatalSandboxError(
      `Missing sandbox command '${sandbox}'${sandboxSource}`,
    );
  }

  // look for seatbelt, docker, or podman, in that order
  // for container-based sandboxing, require sandbox to be enabled explicitly
  //
  // 日本語
  // seatbelt、Docker、Podman の順に探す。
  // コンテナを使うサンドボックスでは、明示的に有効にする必要がある。
  const candidates: Array<SandboxConfig['command']> = [];
  if (os.platform() === 'darwin' && commandExists.sync('sandbox-exec')) {
    candidates.push('sandbox-exec');
  }
  if (sandbox === true) {
    candidates.push('docker', 'podman');
  }

  // Selecting on presence alone would stop at an installed-but-unusable
  // runtime and leave a working one below it unreachable, so each candidate is
  // probed and the first one that actually runs wins.
  //
  // 日本語
  // インストールされているかだけで選ぶと、使えないランタイムで止まり、
  // その後の利用可能な候補に到達しない。候補ごとに確認し、
  // 実際に動く最初のランタイムを選ぶ。
  let firstFailure: { command: string; detail: string } | undefined;
  for (const candidate of candidates) {
    if (!commandExists.sync(candidate)) {
      continue;
    }
    const failure = probeSandboxCommand(candidate);
    if (!failure) {
      return candidate;
    }
    firstFailure ??= { command: candidate, detail: failure };
  }

  // throw an error if user requested sandbox but no command was found
  //
  // 日本語
  // ユーザーがサンドボックスを要求したのにコマンドが見つからなければ、エラーにする。
  if (sandbox === true) {
    // Sandboxing can be switched on by the env var, by --sandbox, or by
    // settings, so these messages name the env var only when it was the one
    // that enabled it — same reasoning as sandboxSource above.
    //
    // 日本語
    // サンドボックスは環境変数、--sandbox、設定のいずれからも有効にできる。
    // これらのメッセージでは、環境変数によって有効になった場合だけ変数名を出す。
    // 理由は上の sandboxSource と同じ。
    const enabledLabel = sandboxSource
      ? 'QWEN_SANDBOX is true'
      : 'Sandbox is enabled';
    const specifyHint = sandboxSource
      ? 'specify command in QWEN_SANDBOX'
      : 'specify command via --sandbox or QWEN_SANDBOX';
    // Report the runtime that actually broke rather than a generic
    // "nothing installed", which would send the user down the wrong path.
    //
    // 日本語
    // どのランタイムが実際に失敗したかを報告する。
    // 単に何もインストールされていないと示すと、ユーザーが誤った箇所を調べてしまう。
    if (firstFailure) {
      throw new FatalSandboxError(
        `${enabledLabel} and '${firstFailure.command}' is installed but cannot run: ` +
          `${firstFailure.detail}; start it, try another installed runtime, or ${specifyHint}`,
      );
    }
    throw new FatalSandboxError(
      `${enabledLabel} but failed to determine command for sandbox; ` +
        `install docker or podman or ${specifyHint}`,
    );
  }

  return '';
}

export async function loadSandboxConfig(
  settings: Settings,
  argv: SandboxCliArgs,
): Promise<SandboxConfig | undefined> {
  if (validateExecutionSandboxSelection(settings, argv)) return undefined;
  const sandboxOption = argv.sandbox ?? settings.tools?.sandbox;
  const command = getSandboxCommand(sandboxOption);

  const packageJson = await getPackageJson();
  const image =
    argv.sandboxImage ??
    process.env['QWEN_SANDBOX_IMAGE'] ??
    settings.tools?.sandboxImage ??
    packageJson?.config?.sandboxImageUri;

  if (!command) {
    return undefined;
  }
  // A container backend cannot start without an image, so a missing one still
  // means "no sandbox" for it. The in-place backends never pull an image, and
  // gating them on one would drop confinement the user explicitly asked for
  // whenever the packaged image URI is unreadable — a silent fail-open.
  //
  // 日本語
  // コンテナのバックエンドはイメージなしでは起動できないので、イメージがなければサンドボックスなしになる。
  // 現在のプロセスを隔離するバックエンドはイメージを取得しない。
  // そちらにもイメージを必須にすると、同梱イメージの URI が読めないだけで、ユーザーが明示した隔離が
  // 通知なしに無効になってしまう。
  if (isContainerSandboxCommand(command)) {
    return image ? { command, image } : undefined;
  }
  return { command };
}

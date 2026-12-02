/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import { hasUnsupportedCommandHookArgs } from '@qwen-code/qwen-code-core/hooks/hookRegistry.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import stripJsonComments from 'strip-json-comments';
import { normalizeProjectRoot } from './approval-project-root.js';
import { readProjectEnvFiles } from './environment.js';
import type { Settings } from './settingsSchema.js';
import {
  clipToWidth,
  cpLen,
  cpSlice,
  getCachedStringWidth,
  sanitizeTerminalLine,
} from '../ui/utils/textUtils.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

export const HOOK_APPROVALS_FILENAME = 'hookApprovals.json';

export type HookApprovalStatus = 'approved' | 'rejected';
export type HookApprovalState = HookApprovalStatus | 'pending';

/**
 * The user's persisted decision for the `hooks` block of a workspace
 * `.qwen/settings.json`. Like an MCP approval it is bound to the hash of the
 * exact configuration reviewed, and of the env sources the workspace controls:
 * any change to either returns the block to `pending`.
 *
 * 日本語
 * ワークスペースの `.qwen/settings.json` にある `hooks` ブロックに対し、
 * ユーザーが保存した判断。MCP の承認と同様に、レビューした設定そのものと、
 * ワークスペースが管理する環境変数の出所のハッシュに結び付く。どちらかが変わると、
 * ブロックは `pending` に戻る。
 */
export interface HookApprovalRecord {
  hash: string;
  status: HookApprovalStatus;
}

/** `{ [projectRoot]: record }` — user-local, one decision per project. （`{ [projectRoot]: record }` 形式。ユーザーごとにローカルへ保存し、プロジェクトごとに 1 件を記録する。） */
export type HookApprovalsConfig = Record<string, HookApprovalRecord>;

/** What one approval decision covers. （1 回の承認判断が対象とするもの。） */
export interface ProjectHooksApproval {
  /** The project whose `.qwen/settings.json` the hooks come from. （フックの取得元となる `.qwen/settings.json` があるプロジェクト。） */
  root: string;
  /**
   * The block before `${VAR}` resolution: startup and `/hooks` resolve
   * against different environments, so only this text hashes the same.
   *
   * 日本語
   * `${VAR}` を解決する前のブロック。起動時と `/hooks` では異なる環境で変数を解決するため、
   * 元のテキストだけが同じハッシュになる。
   */
  hooks: Record<string, unknown>;
  /** The resolved block: what the registry runs, so what the gate counts. （解決後のブロック。レジストリが実行する内容で、承認の判定もこれを使う。） */
  resolved: Record<string, unknown>;
  /**
   * The env the workspace supplies: its `.env` files and `settings.env`. A
   * hook, or a script it starts, can read any of it, so a change there can
   * change what runs without touching the block.
   *
   * 日本語
   * ワークスペースが提供する環境変数。`.env` ファイルと `settings.env` が対象。
   * フックやそれが起動するスクリプトは任意の変数を読めるため、ブロックに変更がなくても、
   * 環境変数が変わると実際の処理が変わり得る。
   */
  env: { files: Record<string, unknown>; settings: unknown };
}

export function getHookApprovalsPath(): string {
  if (process.env['QWEN_CODE_HOOK_APPROVALS_PATH']) {
    return process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
  }
  return path.join(Storage.getGlobalQwenDir(), HOOK_APPROVALS_FILENAME);
}

/** The project whose `.qwen/settings.json` the loaded workspace hooks come from. （読み込んだワークスペースフックの取得元である `.qwen/settings.json` を持つプロジェクト。） */
export function getProjectHooksRoot(settings: {
  workspace: { path: string };
}): string {
  return path.dirname(path.dirname(settings.workspace.path));
}

/** The workspace hooks the gate covers, or `undefined` when none would run. （承認の判定対象となるワークスペースのフック。実行するものがなければ `undefined`。） */
export function getProjectHooksForApproval(settings: {
  merged: Settings;
  getProjectHooks(): Record<string, unknown> | undefined;
  workspace: {
    path: string;
    originalSettings: { hooks?: unknown; env?: unknown };
  };
}): ProjectHooksApproval | undefined {
  // Already withheld in an untrusted folder.
  //
  // 日本語
  // 信頼されていないフォルダーでは、すでに適用対象から外れている。
  const resolved = settings.getProjectHooks();
  if (!isRecord(resolved) || summarizeProjectHooks(resolved).length === 0) {
    return undefined;
  }
  const hooks = settings.workspace.originalSettings.hooks;
  if (!isRecord(hooks)) return undefined;
  const root = getProjectHooksRoot(settings);
  return {
    root,
    hooks,
    resolved,
    env: {
      files: readProjectEnvFiles(settings.merged, root),
      settings: settings.workspace.originalSettings.env ?? null,
    },
  };
}

/**
 * The same approval subject built from the raw workspace file, for daemon
 * surfaces where the settings layer withheld the whole workspace scope
 * (feature on, folder untrusted). The hash inputs are identical to the
 * trusted path — raw hooks, raw settings.env, project .env files — so a
 * decision recorded here clears the gate after the folder is trusted.
 *
 * 日本語
 * デーモン側で設定層がワークスペースのスコープ全体を読み込まなかった場合（信頼機能が有効で、
 * フォルダーが未信頼）に、元のワークスペース設定から同じ承認対象を作る。
 * ハッシュの入力は信頼済みの場合と同じで、変数解決前のフック、変数解決前の settings.env、
 * プロジェクトの .env ファイルを使う。そのため、ここで記録した判断はフォルダーの信頼後に適用できる。
 */
export function getProjectHooksForApprovalFromRawWorkspace(settings: {
  merged: Settings;
  workspace: {
    path: string;
    originalSettings: { hooks?: unknown; env?: unknown };
  };
}): ProjectHooksApproval | undefined {
  const hooks = settings.workspace.originalSettings.hooks;
  if (!isRecord(hooks)) return undefined;
  const resolved = resolveEnvVarsInObject(hooks);
  if (summarizeProjectHooks(resolved, hooks).length === 0) return undefined;
  const root = getProjectHooksRoot(settings);
  return {
    root,
    hooks,
    resolved,
    env: {
      // The review subject covers the project's env regardless of the
      // folder's current trust state; otherwise a decision recorded while
      // untrusted would hash differently once the folder is trusted.
      //
      // 日本語
      // レビュー対象には、フォルダーの現在の信頼状態にかかわらずプロジェクトの環境変数を含める。
      // 含めなければ、信頼していない段階で判断を保存した場合と、
      // 後でフォルダーを信頼した段階とでハッシュが異なってしまう。
      files: readProjectEnvFiles(settings.merged, root, true),
      settings: settings.workspace.originalSettings.env ?? null,
    },
  };
}

/** The separated hook scopes `loadCliConfig` takes, with the block it gates. （`loadCliConfig` が受け取るスコープ別のフックと、承認の判定対象になるブロック。） */
export function getSeparatedHookSettings(
  settings: Parameters<typeof getProjectHooksForApproval>[0] & {
    getSystemHooks(): Record<string, unknown> | undefined;
    getUserHooks(): Record<string, unknown> | undefined;
  },
) {
  // A copy: the hook registry tags loaded definitions in place, and an ACP
  // daemon reuses one settings instance.
  //
  // 日本語
  // フックのレジストリは読み込んだ定義に直接タグを付けるので、ここでコピーする。
  // ACP デーモンは同じ設定インスタンスを再利用するため。
  const projectHooks = structuredClone(settings.getProjectHooks());
  const projectHooksApproval = getProjectHooksForApproval(settings);
  return {
    systemHooks: settings.getSystemHooks(),
    userHooks: settings.getUserHooks(),
    projectHooks,
    // Display-only: when the settings layer withheld the workspace scope,
    // the listing still shows the raw block as disabled (untrusted). This
    // never feeds execution — getProjectHooks() reads projectHooks only.
    //
    // 日本語
    // 表示専用。設定層がワークスペースのスコープを読み込まなかった場合も、
    // 一覧には元のブロックを無効（未信頼）として表示する。
    // 実行には使わない。getProjectHooks() が読むのは projectHooks だけ。
    projectHooksDisplayOnly: structuredClone(
      settings.workspace?.originalSettings?.hooks as
        | Record<string, unknown>
        | undefined,
    ),
    ...(projectHooksApproval ? { projectHooksApproval } : {}),
  };
}

/**
 * Sorted-key canonical hash so key order in the file does not matter. Null
 * prototypes keep an own `__proto__` key in the hashed output.
 *
 * 日本語
 * キーを並べ替えた正規形をハッシュ化するため、ファイル内のキー順序は結果に影響しない。
 * プロトタイプを null にすると、ハッシュ化する出力に独自の `__proto__` キーを残せる。
 */
export function hashProjectHooks(
  approval: Pick<ProjectHooksApproval, 'hooks' | 'env'>,
): string {
  const stable = JSON.stringify(
    { hooks: approval.hooks, env: approval.env },
    (_key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = Object.create(null);
        for (const k of Object.keys(obj).sort()) {
          sorted[k] = obj[k];
        }
        return sorted;
      }
      return value;
    },
  );
  return crypto.createHash('sha256').update(stable).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Repo-controlled text for the dialog: one row, no escapes or format
 * characters, and a cut that says so — the elided tail may be the payload.
 *
 * 日本語
 * ダイアログに出すリポジトリ由来のテキスト。1 行にし、エスケープや書式文字を除く。
 * 切り詰めたことも明示する。省いた末尾に問題のある入力が含まれる可能性があるため。
 */
function displayText(value: unknown, max = 200): string {
  const text = sanitizeTerminalLine(String(value ?? '')).replace(
    /\p{Cf}/gu,
    '',
  );
  const length = cpLen(text);
  return length > max
    ? `${cpSlice(text, 0, max)}… [${length} chars, full value in .qwen/settings.json]`
    : text;
}

/** `KEY=value` pairs: a command's env can rewrite what runs (`NODE_OPTIONS`, `${VAR}`). （`KEY=value` の組。コマンドに渡す環境変数は実際に実行される処理を変え得る（`NODE_OPTIONS`、`${VAR}`）。） */
function envList(value: unknown): string | undefined {
  if (!isRecord(value)) return keyList(value);
  return Object.entries(value)
    .map(([k, v]) => `${displayText(k)}=${displayText(v, 80)}`)
    .join(', ');
}

function keyList(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.map((v) => displayText(v)).join(', ');
  if (isRecord(value))
    return Object.keys(value)
      .map((k) => displayText(k))
      .join(', ');
  return undefined;
}

/**
 * `hook` is the resolved entry, which decides what runs; the text shown is
 * `raw`'s, as written, so resolved env values never reach the screen.
 *
 * 日本語
 * `hook` は変数解決後の項目で、実行する内容を決める。画面に出すのは `raw` に
 * 元から書かれていたテキストなので、解決済みの環境変数値は画面に出ない。
 */
function describeHook(
  hook: Record<string, unknown>,
  raw: Record<string, unknown>,
  matcher: unknown,
): string {
  const details: string[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value) details.push(`${label}: ${value}`);
  };
  let head: string;
  switch (hook['type']) {
    case 'command':
      head = displayText(raw['command']);
      // The approval hash binds the project env, but the row shows the
      // unresolved text; say so when a variable decides what actually runs.
      //
      // 日本語
      // 承認のハッシュにはプロジェクトの環境変数が含まれるが、
      // 行に出るのは解決前のテキスト。変数で実行内容が決まる場合は、その旨を表示する。
      if (
        typeof raw['command'] === 'string' &&
        /\$\{?\w/.test(raw['command'])
      ) {
        details.push(
          'resolves ${VAR} from the environment (project .env/settings.env or shell)',
        );
      }
      add('env', envList(raw['env']));
      if (raw['shell']) add('shell', displayText(raw['shell']));
      if (hook['async'] === true) details.push('async');
      break;
    case 'http':
      head = `http ${displayText(raw['url'])}`;
      add('headers', keyList(raw['headers']));
      add('allowedEnvVars', keyList(raw['allowedEnvVars']));
      break;
    default:
      head = `prompt "${displayText(raw['prompt'])}"`;
      if (raw['model']) add('model', displayText(raw['model'], 80));
  }
  if (raw['type'] !== hook['type']) add('type', displayText(raw['type']));
  // Last, so a long matcher cannot push what runs off the row.
  //
  // 日本語
  // 最後に置き、長いマッチ条件で実行内容が行から押し出されないようにする。
  if (matcher) add('matcher', displayText(matcher, 80));
  return details.length > 0 ? `${head} [${details.join('; ')}]` : head;
}

const HOOK_EVENTS = new Set<string>(Object.values(HookEventName));
// `function` hooks are absent: JSON settings cannot carry their callback.
//
// 日本語
// `function` フックは対象外。JSON の設定にはコールバックを保持できない。
const REQUIRED_FIELD: Record<string, string> = {
  command: 'command',
  http: 'url',
  prompt: 'prompt',
};

/** Mirrors the registry's checks: anything it would skip never runs. （レジストリと同じ条件で確認する。レジストリがスキップするものは実行されない。） */
function isRunnableHook(hook: unknown): hook is Record<string, unknown> {
  if (!isRecord(hook) || typeof hook['type'] !== 'string') return false;
  const field = REQUIRED_FIELD[hook['type']];
  return (
    field !== undefined &&
    Boolean(hook[field]) &&
    !hasUnsupportedCommandHookArgs(hook)
  );
}

function entry(value: unknown, key: string | number): unknown {
  if (Array.isArray(value) && typeof key === 'number') return value[key];
  return isRecord(value) ? value[key] : undefined;
}

/**
 * One display line per hook the registry would run in `resolved`, worded
 * from the matching entry of `raw` (the unresolved block) where it has one.
 * A block with no such line declares nothing executable and is not gated.
 *
 * 日本語
 * レジストリが `resolved` で実行するフックごとに 1 行表示する。対応する `raw`
 * （解決前のブロック）の項目があれば、その文言を使う。
 * 表示する行がないブロックには実行できる定義がないため、承認の対象外。
 */
export function summarizeProjectHooks(
  resolved: Record<string, unknown>,
  raw: Record<string, unknown> = resolved,
): string[] {
  const lines: string[] = [];
  for (const [event, definitions] of Object.entries(resolved)) {
    if (!HOOK_EVENTS.has(event) || !Array.isArray(definitions)) continue;
    definitions.forEach((definition, i) => {
      if (!isRecord(definition) || !Array.isArray(definition['hooks'])) return;
      const rawDefinition = entry(entry(raw, event), i);
      definition['hooks'].forEach((hook, j) => {
        if (!isRunnableHook(hook)) return;
        const rawHook = entry(entry(rawDefinition, 'hooks'), j);
        const rawMatcher = entry(rawDefinition, 'matcher');
        lines.push(
          `${displayText(event, 24)}  ${describeHook(
            hook,
            isRecord(rawHook) ? rawHook : hook,
            rawMatcher ?? definition['matcher'],
          )}`,
        );
      });
    });
  }
  return lines;
}

/**
 * The hook lines that fit in `maxRows`, the last row naming how many were
 * left out, so the options below the list always stay on screen.
 *
 * 日本語
 * `maxRows` に収まるフックの行を返す。最後の行で省略した件数を示し、
 * 一覧の下の選択肢が常に画面に残るようにする。
 */
export function fitHookLines(
  lines: readonly string[],
  maxRows: number,
): readonly string[] {
  const rows = Math.max(1, Math.floor(maxRows));
  if (lines.length <= rows) return lines;
  const shown = Math.max(0, rows - 1);
  return [
    ...lines.slice(0, shown),
    `… and ${lines.length - shown} more (see .qwen/settings.json)`,
  ];
}

/** `line` cut to `width` columns with a marker, so a clipped row never looks whole. （`line` を `width` 桁に切り詰め、切り詰めた印を付けて、行全体だと誤解されないようにする。） */
export function fitHookLine(line: string, width: number): string {
  if (getCachedStringWidth(line) <= width) return line;
  const total = cpLen(line);
  const marker = `… [+${total} chars]`;
  const kept = clipToWidth(line, width - getCachedStringWidth(marker));
  return `${kept}… [+${total - cpLen(kept)} chars]`;
}

export class LoadedHookApprovals {
  constructor(
    readonly file: { readonly path: string; config: HookApprovalsConfig },
    readonly errors: Array<{ message: string; path: string }>,
  ) {}

  getState(approval: ProjectHooksApproval): HookApprovalState {
    const record: unknown =
      this.file.config[normalizeProjectRoot(approval.root)];
    if (!isRecord(record) || record['hash'] !== hashProjectHooks(approval)) {
      return 'pending';
    }
    const status = record['status'];
    return status === 'approved' || status === 'rejected' ? status : 'pending';
  }

  /**
   * Re-reads the file and replaces only this project's record, so decisions
   * another process wrote meanwhile survive. Throws when the file cannot be
   * read or written rather than overwrite it or report a decision unsaved.
   *
   * 日本語
   * ファイルを読み直して、このプロジェクトの記録だけを置き換える。これにより、別のプロセスが
   * その間に書いた判断は残る。読み書きできなければ例外を投げ、ファイルを上書きしたり、
   * 未保存の判断を保存済みとして返したりしない。
   */
  async setState(
    approval: ProjectHooksApproval,
    status: HookApprovalStatus,
  ): Promise<void> {
    const { config, errors } = readHookApprovals(this.file.path);
    if (errors.length > 0) {
      throw new Error(`${errors[0].message} (${this.file.path})`);
    }
    Object.defineProperty(config, normalizeProjectRoot(approval.root), {
      value: { hash: hashProjectHooks(approval), status },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    fs.mkdirSync(path.dirname(this.file.path), { recursive: true });
    await atomicWriteFile(this.file.path, JSON.stringify(config, null, 2), {
      mode: 0o600,
      forceMode: true,
    });
    this.file.config = config;
  }
}

const warnedErrors = new Set<string>();

/** FOR TESTING ONLY. Forgets which file errors were already reported. （テスト専用。すでに報告したファイルエラーの記録を消す。） */
export function resetHookApprovalsForTesting(): void {
  warnedErrors.clear();
}

function readHookApprovals(filePath: string): {
  config: HookApprovalsConfig;
  errors: Array<{ message: string; path: string }>;
} {
  const errors: Array<{ message: string; path: string }> = [];
  let config: HookApprovalsConfig = Object.create(null);
  try {
    if (fs.existsSync(filePath)) {
      const parsed: unknown = JSON.parse(
        stripJsonComments(fs.readFileSync(filePath, 'utf-8')),
      );
      if (isRecord(parsed)) {
        config = Object.assign(Object.create(null), parsed);
      } else {
        errors.push({
          message: 'Hook approvals file is not a valid JSON object.',
          path: filePath,
        });
      }
    }
  } catch (error: unknown) {
    errors.push({ message: getErrorMessage(error), path: filePath });
  }
  return { config, errors };
}

/**
 * Read fresh on every call: the file is small, and a long-lived process (an
 * ACP daemon) must see decisions made in another session.
 *
 * 日本語
 * 呼び出しのたびに読み直す。ファイルは小さく、ACP デーモンのような長時間稼働するプロセスも、
 * 別のセッションで行われた判断を取得する必要があるため。
 */
export function loadHookApprovals(): LoadedHookApprovals {
  const filePath = getHookApprovalsPath();
  const { config, errors } = readHookApprovals(filePath);
  for (const error of errors) {
    if (warnedErrors.has(error.message)) continue;
    warnedErrors.add(error.message);
    writeStderrLine(`Warning: hook approvals file error: ${error.message}`);
  }
  return new LoadedHookApprovals({ path: filePath, config }, errors);
}

/**
 * Live approval state of a workspace's project hooks, or `undefined` when the
 * workspace declares nothing runnable. A repository can ship arbitrary
 * commands in its `.qwen/settings.json` hooks, so — like a project MCP
 * server — they run only after the user has approved this exact
 * configuration.
 *
 * 日本語
 * ワークスペースのプロジェクトフックについて、現在の承認状態を返す。実行可能な定義がなければ `undefined`。
 * リポジトリは `.qwen/settings.json` のフックで任意のコマンドを指定できるため、
 * プロジェクトの MCP サーバーと同様に、ユーザーがこの設定そのものを承認した場合だけ実行する。
 */
export function getProjectHooksApprovalState(
  approval: ProjectHooksApproval | undefined,
): HookApprovalState | undefined {
  return approval ? loadHookApprovals().getState(approval) : undefined;
}

/** Sets the session's gate from the stored decision and returns it. （保存済みの判断をセッションの承認状態に反映し、その状態を返す。） */
export function applyProjectHooksApproval(
  config: {
    setProjectHooksPendingApproval(pending: boolean, rejected?: boolean): void;
    isExplicitlyTrustedFolder?(): boolean;
  },
  approval: ProjectHooksApproval | undefined,
): HookApprovalState | undefined {
  const state = getProjectHooksApprovalState(approval);
  // Explicit folder trust is the co-equal authority (same rule as the
  // startup gate): re-applying the store must not re-pend a trusted
  // folder's hooks on a `/hooks` reload or a YOLO exit. Only an explicit
  // rejection of the exact block still wins over trust.
  //
  // 日本語
  // 起動時と同じ規則により、明示的なフォルダーの信頼は承認と同等の判断材料。
  // `/hooks` の再読み込みや YOLO の解除後にストアの判断を再適用しても、
  // 信頼済みフォルダーのフックを承認待ちに戻さない。
  // 信頼より優先するのは、同じブロックに対する明示的な拒否だけ。
  const trusted = config.isExplicitlyTrustedFolder?.() === true;
  config.setProjectHooksPendingApproval(
    state !== undefined &&
      state !== 'approved' &&
      !(trusted && state !== 'rejected'),
    state === 'rejected',
  );
  return state;
}

/** The stderr line a headless run prints for withheld project hooks. （ヘッドレス実行でプロジェクトフックを無効にした場合に、標準エラーへ出力する行。） */
export function getProjectHooksHeadlessWarning(
  state: HookApprovalState | undefined,
): string {
  return state === 'rejected'
    ? `Project hooks in .qwen/settings.json were not loaded: they were rejected for this folder and are not asked about again until they change (decisions are kept in ${getHookApprovalsPath()}).`
    : 'Project hooks in .qwen/settings.json were not loaded: they are not approved for this folder. Run qwen interactively here to review them.';
}

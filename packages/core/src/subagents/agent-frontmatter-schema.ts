/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 宣言型エージェントのフロントマターに使う定数とパーサーです。
 * Claude Code 2.1.168 の .claude/agents/<name>.md スキーマと同じ構造です。そのエージェントファイルを .qwen/agents/ に置いても同様に解析できます。検証で参照した内部名（DL7、Ig5、GN、kc、P37、_Y）は docs/design/declarative-agents-port.md に記載されています。
 * 解析では DL7 と同じ寛容な方針を採用します。不正な任意フィールドは例外にせず undefined にし、警告を表示するかは呼び出し側が決めます。ローダー内の既存の approvalMode は不正な値で例外を投げます。既存の .qwen/agents/*.md の挙動を維持するため、その方針は変更していません。
 * @fileoverview Declarative-agent frontmatter schema constants and parsers.
 *
 * Mirrors Claude Code 2.1.168's `.claude/agents/<name>.md` schema verbatim so
 * a user can drop a Claude Code agent file into `.qwen/agents/` and have it
 * parse identically. The internal verification source (DL7 / Ig5 / GN / kc /
 * P37 / _Y) is documented in `docs/design/declarative-agents-port.md`.
 *
 * Parsing follows DL7's "lenient" posture: invalid optional fields are dropped
 * to undefined rather than thrown — the caller layer is responsible for
 * deciding whether a dropped field surfaces a warning. This intentionally
 * differs from the strict throw-on-invalid posture used for `approvalMode`
 * elsewhere in the loader, because that field predates this port and changing
 * its semantics would break existing `.qwen/agents/*.md` files.
 */

import type { SubagentExecutorSpec } from './types.js';

/** Permission mode enum (DL7 `$E` / `kc` constant). （権限モードの列挙値です。DL7 の $E および kc に対応します。） */
export const PERMISSION_MODE_VALUES = [
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'default',
  'dontAsk',
  'plan',
] as const;
export type PermissionModeValue = (typeof PERMISSION_MODE_VALUES)[number];

/** Color allowlist (DL7 `_Y` constant). Values outside this list are silently dropped. （許可する色の一覧です。DL7 の _Y に対応します。一覧外の値は警告を出さずに除外します。） */
export const COLOR_VALUES = [
  'red',
  'blue',
  'green',
  'yellow',
  'purple',
  'orange',
  'pink',
  'cyan',
] as const;
export type ColorValue = (typeof COLOR_VALUES)[number];

/**
 * Mapping from Claude Code permissionMode → qwen-code approvalMode.
 *
 * Note: Claude's `dontAsk` denies any tool call that would prompt the user,
 * making it restrictive. We map it to `default` (which also requires approval)
 * rather than `auto-edit` (which auto-approves), preserving the restrictive
 * intent. `bypassPermissions` is the Claude mode that auto-approves everything.
 *
 * Use `Map` instead of a plain `Record` so a caller passing `'__proto__'` or
 * `'constructor'` cannot walk the prototype chain and get back a non-string
 * value (e.g. `Object.prototype`).
 *
 * 日本語
 * Claude Code の permissionMode から qwen-code の approvalMode への対応表です。
 * dontAsk は確認が必要なツール呼び出しを拒否するため、承認を求める default に対応づけます。自動承認する auto-edit は使わず、元の制約を維持します。Claude Code の bypassPermissions はすべてを自動承認するモードです。
 * Map を使うことで、許可されたキーだけを検索し、プロトタイプチェーンから文字列以外の値が返らないようにしています。
 */
const PERMISSION_MODE_TO_APPROVAL_MODE = new Map<string, string>([
  ['default', 'default'],
  ['plan', 'plan'],
  ['acceptEdits', 'auto-edit'],
  ['auto', 'auto-edit'],
  ['bypassPermissions', 'yolo'],
  ['dontAsk', 'default'],
]);

/**
 * Map a Claude Code `permissionMode` frontmatter value to a qwen-code
 * `approvalMode` value. Returns `undefined` for unknown / falsy input.
 *
 * Disambiguated from `packages/core/src/tools/agent/agent.ts`'s internal
 * `permissionModeToApprovalMode`, which maps the qwen `PermissionMode` enum
 * to the qwen `ApprovalMode` enum (different domain entirely). Importing the
 * wrong symbol via IDE auto-complete would silently return `undefined` for
 * every qwen enum value, hence the longer name.
 *
 * 日本語
 * Claude Code のフロントマターの permissionMode を、qwen-code の approvalMode に対応づけます。不明または偽と評価される値には undefined を返します。
 * packages/core/src/tools/agent/agent.ts 内の permissionModeToApprovalMode は、qwen の PermissionMode 列挙値を同じく qwen の ApprovalMode に変換する別の関数です。IDE の補完で誤ってインポートすると、qwen のすべての列挙値で通知なく undefined が返ります。区別できるよう長い名前を使っています。
 */
export function claudePermissionModeToApprovalMode(
  permissionMode: string | undefined,
): string | undefined {
  if (!permissionMode) return undefined;
  return PERMISSION_MODE_TO_APPROVAL_MODE.get(permissionMode);
}

/**
 * Parse a maxTurns value. Accepts a positive integer number or numeric string.
 * Returns `undefined` for anything else (matches DL7 `W46`).
 *
 * 日本語
 * maxTurns を解析します。正の整数または正の整数を表す文字列を受け付け、ほかの値には undefined を返します。DL7 の W46 と同じ挙動です。
 */
export function parseMaxTurns(value: unknown): number | undefined {
  let candidate: number;
  if (typeof value === 'number') {
    candidate = value;
  } else if (typeof value === 'string' && value.length > 0) {
    candidate = Number(value);
    if (Number.isNaN(candidate)) return undefined;
  } else {
    return undefined;
  }
  if (!Number.isFinite(candidate)) return undefined;
  if (!Number.isInteger(candidate)) return undefined;
  if (candidate <= 0) return undefined;
  return candidate;
}

/** Type guard: value is a valid PERMISSION_MODE_VALUES literal. （有効な PERMISSION_MODE_VALUES のリテラルかどうかを判定する型ガードです。） */
export function isPermissionMode(value: unknown): value is PermissionModeValue {
  return (
    typeof value === 'string' &&
    (PERMISSION_MODE_VALUES as readonly string[]).includes(value)
  );
}

/** Type guard: value is a valid COLOR_VALUES literal. （有効な COLOR_VALUES のリテラルかどうかを判定する型ガードです。） */
export function isColor(value: unknown): value is ColorValue {
  return (
    typeof value === 'string' &&
    (COLOR_VALUES as readonly string[]).includes(value)
  );
}

/**
 * Parse a frontmatter `mcpServers` value into the record-of-specs shape
 * qwen-code's MCP layer expects. Matches CC `gS8`'s shallow validation:
 *
 *   - non-object / array / null → undefined (whole field dropped)
 *   - string (CC's server-name reference form) → undefined; qwen-code does
 *     not support the reference form yet, so it is rejected at this layer
 *     rather than silently passed through and later confusing the MCP loader
 *   - record-of-records → keep entries whose value is a plain object,
 *     drop entries whose value is a scalar / array / null
 *
 * The deep `{ type, command, args, ... }` validation per spec is intentionally
 * deferred to the runtime MCP loader (which already owns the union for
 * stdio/sse/http/etc.). This mirrors CC, where Ig5 keeps mcpServers as
 * `z.unknown()` at parse time and gS8 / DL7 run per-item `safeParse` at
 * registration time. Drop-the-whole-field is preferred over throw so a
 * malformed mcpServers block doesn't kill the entire agent.
 *
 * 日本語
 * フロントマターの mcpServers を、qwen-code の MCP 層が受け取るサーバー仕様のマップに解析します。Claude Code の gS8 と同様、ここでは外側の構造を確認します。
 * - オブジェクト以外、配列、null の場合は undefined としてフィールド全体を除外します。
 * - サーバー名を参照する文字列形式にはまだ対応していないので、MCP ローダーへ渡さず undefined とします。
 * - エントリーの値が通常のオブジェクトであれば残し、スカラー、配列、null なら除外します。
 * 各仕様の type、command、args などの詳しい検証は実行時の MCP ローダーに任せます。stdio、sse、http などの型の判定をそこで管理しているためです。Claude Code でも、解析時には Ig5 が z.unknown() として保持し、登録時に gS8 と DL7 が項目ごとに safeParse を実行します。不正な mcpServers があってもエージェント全体を失敗させないため、例外の代わりにフィールドを除外します。
 */
export function parseAgentMcpServers(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  // `Object.create(null)` so a YAML key of literal `__proto__` lands as a
  // plain own property (instead of triggering the `__proto__` setter on
  // `Object.prototype` and silently mutating the result's prototype chain).
  // Matches the null-prototype guarantee `yaml-parser.ts:stripNullValues`
  // already enforces on the input record we receive from yaml.parse.
  //
  // 日本語
  // Object.create(null) を使ってプロトタイプのない出力オブジェクトを作ります。
  // これにより、YAML のキーによって出力のプロトタイプが意図せず変化するのを防ぎます。
  // yaml-parser.ts:stripNullValues も、yaml.parse から受け取る入力レコードに
  // プロトタイプがないことを保証しています。
  const result = Object.create(null) as Record<string, unknown>;
  for (const [name, spec] of Object.entries(record)) {
    if (spec !== null && typeof spec === 'object' && !Array.isArray(spec)) {
      result[name] = spec;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Parse a frontmatter `hooks` value into the record-of-event-matchers shape
 * qwen-code's hook layer expects. Matches CC `TKO` / `_u`'s shallow
 * validation:
 *
 *   - non-object / array / null → undefined (whole field dropped)
 *   - record → keep entries whose value is an array, drop entries whose
 *     value is a non-array (a scalar / object / null is never a valid
 *     HookMatcher list)
 *
 * Per-matcher / per-hook `{ type, command, ... }` validation is deferred to
 * the runtime hook subsystem (`SessionHooksManager` already owns the discriminated
 * union for command/http/function/prompt). Drop-the-whole-field is preferred
 * over throw, matching the rest of the DL7 lenient posture.
 *
 * 日本語
 * フロントマターの hooks を、qwen-code のフック層が受け取るイベント別のマッチャー一覧に解析します。Claude Code の TKO および _u と同様、ここでは外側の構造を確認します。
 * - オブジェクト以外、配列、null の場合は undefined としてフィールド全体を除外します。
 * - レコードの場合は値が配列の項目だけを残します。スカラー、オブジェクト、null は HookMatcher の一覧として無効です。
 * 各マッチャーやフックの type、command などは実行時のフック処理で検証します。SessionHooksManager が command、http、function、prompt の種類を判定するためです。DL7 の他の解析と同じく、不正なフィールドは例外にせず全体を除外します。
 */
export function parseAgentHooks(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  // See `parseAgentMcpServers` for why this uses a null-prototype object.
  //
  // 日本語
  // プロトタイプのないオブジェクトを使う理由は parseAgentMcpServers を参照してください。
  const result = Object.create(null) as Record<string, unknown>;
  for (const [eventName, matchers] of Object.entries(record)) {
    if (Array.isArray(matchers)) {
      result[eventName] = matchers;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Parse a frontmatter `executor` value into a `SubagentExecutorSpec`.
 *
 * Unlike `mcpServers` and `hooks`, this field is NOT part of the mirrored
 * Claude Code schema — it is a qwen-code extension (see
 * `docs/design/claude-code-web-shell-backend.md` §2). Because it names an
 * external process, it is validated strictly enough that a typo cannot
 * silently change what runs:
 *
 *   - non-object / array / null → undefined (whole field dropped)
 *   - `kind` absent or not `'acp'` / `'codex'` → undefined
 *   - `command` absent, non-string, or blank after trim → undefined
 *   - `args` present but not an array of strings → undefined. Dropped whole
 *     rather than filtered: running with silently-truncated arguments is
 *     worse than not running at all.
 *
 * The caller must reject a provided value when this returns undefined; it
 * must never drop the executor and fall back to in-process execution.
 *
 * 日本語
 * フロントマターの executor を SubagentExecutorSpec に解析します。
 * mcpServers や hooks と違い、Claude Code に対応するスキーマにはない qwen-code の拡張です。docs/design/claude-code-web-shell-backend.md の第2節を参照してください。外部プロセスを指定するため、入力の誤りで実行内容が通知なしに変わらないよう厳密に検証します。
 * - オブジェクト以外、配列、null の場合は undefined として全体を除外します。
 * - kind がないか 'acp' と 'codex' 以外の場合は undefined です。
 * - command がない、文字列でない、または前後の空白を除くと空になる場合は undefined です。
 * - args が指定され、文字列の配列でない場合は undefined です。引数の一部だけを除外して実行すると挙動が変わるため、指定全体を拒否します。
 * 指定された値が undefined になったときは呼び出し側で拒否します。executor を無視してプロセス内実行に切り替えないようにします。
 */
export function parseAgentExecutor(
  value: unknown,
): SubagentExecutorSpec | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const kind = record['kind'];
  if (kind !== 'acp' && kind !== 'codex') return undefined;
  const command = record['command'];
  if (typeof command !== 'string') return undefined;
  const trimmedCommand = command.trim();
  if (trimmedCommand === '') return undefined;
  const rawArgs = record['args'];
  if (rawArgs === undefined) {
    return { kind, command: trimmedCommand };
  }
  if (!Array.isArray(rawArgs)) return undefined;
  const args: string[] = [];
  for (const arg of rawArgs) {
    if (typeof arg !== 'string') return undefined;
    args.push(arg);
  }
  return { kind, command: trimmedCommand, args };
}

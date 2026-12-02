/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * JSONL ジャーナルを使い、同じセッション内でワークフローを再開します。実行中に agent() を起動するたび、<projectDir>/workflows/<runId>/journal.jsonl に started を追記します。値が返れば result を、値を得ずに終了したら failed を記録します。Workflow({resumeFromRunId}) で再実行するとジャーナルを読み、先頭から変わっていない最長範囲の agent() 呼び出しにキャッシュした結果を返します。直前までのハッシュ、プロンプト、オプションから作るハッシュが初めて変わるか、記録した結果がない呼び出し以降は、すべて実際に起動します。
 * 最初の行は launched です。開始時に一度だけ書き、再開時は書かないため、起動した実行のジャーナルは空ではありません。ディスクにジャーナルがなければ再開を拒否します。再生するものがなく、古い実行 ID で全エージェントを起動し直すと続行したように見えるためです。
 * started と failed は、同じキーの以前の結果を無効にします。初めてキャッシュに当たらなかった時点で、再利用範囲の後の結果を不可分に取り除き、その後に実際の起動を始めます。診断用の記録は残します。failed は前の起動が値を返さず終了したことを表し、started だけならエージェントの実行中に中断しました。ユーザーがキャンセルした実行は failed を記録しないため、未完のキーは失敗ではなく中断として扱います。
 * キーは上流の v2 と同じ方法で、prefixHash、prompt、canonicalOpts から v2:sha256 を導出します。prefixHash は直前の呼び出しのキーで、最初の呼び出しだけは空です。たとえば三つ目の呼び出しを編集するとそのキーが変わり、四つ目以降のキーへ順に伝わるため、変更箇所からキャッシュが無効になります。
 * canonicalOpts には実行に影響する schema、model、effort、isolation、agentType、workingDir、disallowedTools、tools だけを含めます。オブジェクトのキーを整列するため、スキーマの順序や label の変更ではキャッシュが無効になりません。
 * ワークフローのスクリプトには決定性が必要です。サンドボックス内では Date.now と Math.random が例外になり、agent() の順序とキーの連鎖が繰り返し実行しても安定する前提を支えます。
 * @fileoverview Same-session workflow resume via a JSONL journal. Every
 * `agent()` dispatch in a run appends a `started` line to
 * `<projectDir>/workflows/<runId>/journal.jsonl`, then a `result` line when
 * it returns a value or a `failed` line when it settles without one.
 * Re-running the workflow with `Workflow({resumeFromRunId})` loads the
 * journal and serves cached results for the longest UNCHANGED PREFIX of
 * `agent()` calls — the first call whose (rolling prefix + prompt + opts)
 * hash diverges, or that has no journaled result, runs live, and every call
 * after it runs live too.
 *
 * A run's first line is `launched`, written once at its start and never on a
 * resume, so the journal of a run that launched is never empty. A resume whose
 * journal is not on disk is refused: there is nothing to replay, and running
 * every agent again under the old run id would only read as a continuation.
 *
 * `started` and `failed` invalidate older results for the same key. On the
 * first cache miss, results outside the reused prefix are removed atomically
 * before live work begins. Diagnostic records remain to explain retries:
 * `failed` means the previous run's dispatch settled without a value, while
 * a bare `started` means the run was interrupted with that agent in flight.
 * A run the user cancelled writes no `failed` records at all, so every key it
 * left open reads as interrupted rather than as broken.
 *
 * Key derivation (matches upstream `v2`): each dispatch's key is
 * `v2:sha256(prefixHash ‖ prompt ‖ canonicalOpts)`, where `prefixHash` is
 * the PREVIOUS dispatch's key (rolling chain, empty for the first call).
 * Chaining is what gives "longest unchanged prefix" semantics: editing
 * call #3 changes its key, which changes #4's prefix, which changes #4's
 * key, and so on — so the cache naturally invalidates from the edit point.
 *
 * The `canonicalOpts` projection keeps only the dispatch-affecting opts
 * (`schema`, `model`, `effort`, `isolation`, `agentType`, `workingDir`,
 * `disallowedTools`, `tools`) with object keys sorted, so cosmetic opt
 * differences (a re-ordered schema, a `label` change) don't bust the cache.
 *
 * Determinism requirement: workflow scripts are deterministic (`Date.now`
 * / `Math.random` throw in the sandbox), so the sequence of `agent()`
 * calls — and therefore the key chain — is stable across runs. That is the
 * precondition that makes prefix-hash caching correct.
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import {
  parseLineTolerantWithIntegrity,
  writeLine,
} from '../../utils/jsonl-utils.js';
import { renameWithRetry } from '../../utils/atomicFileWrite.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { isSymlinkedRoot } from './workflow-saved.js';
import type { WorkflowAgentOpts } from './workflow-sandbox.js';
import {
  readWorkflowSourceRef,
  type WorkflowSourceRef,
} from '../workflow-correlation.js';

const debugLogger = createDebugLogger('WORKFLOW_JOURNAL');

/** Journal-format version tag, prefixed onto every key. （すべてのキーの先頭に付ける、ジャーナル形式のバージョンです。） */
export const JOURNAL_KEY_VERSION = 'v2';

export interface JournalStartedEntry {
  type: 'started';
  key: string;
  agentId: string;
}

export interface JournalResultEntry {
  type: 'result';
  key: string;
  agentId: string;
  result: unknown;
}

/**
 * The dispatch for this key settled without a result: it failed on its own
 * (turn/time cap, model error, setup error, or exhausted stall retries).
 *
 * Written only when the outcome belongs to the dispatch. A run the user
 * cancelled writes nothing, because that is a different thing on resume: an
 * interrupted agent is worth respawning quietly, one that actually failed is
 * worth saying so — and before this record the two were indistinguishable,
 * both leaving a `started` with no `result` behind.
 *
 * 日本語
 * このキーの起動は、ターン数や時間の上限、モデルや初期化のエラー、進展がなく再試行を使い切ったことなどで、結果を返さず終わりました。
 * 起動自身に原因がある場合にだけ記録します。ユーザーがキャンセルした実行では記録しません。中断なら何も通知せず再起動できますが、実際に失敗したならその旨を知らせる必要があります。この区別を記録する前は、どちらも result のない started だけが残っていました。
 */
export interface JournalFailedEntry {
  type: 'failed';
  key: string;
  agentId: string;
}

/**
 * The first record of every run, written once when the run starts and never on
 * a resume. It carries nothing: its job is to make the journal of a run that
 * launched non-empty before any agent settles, so "this run was interrupted
 * before its first result" and "this run's journal is gone" are different
 * files on disk.
 *
 * 日本語
 * 各実行の最初の記録です。起動時に一度だけ作り、再開時には作りません。データはありません。エージェントが結果を返す前からジャーナルを空でなくし、「最初の結果より前に中断した実行」と「ジャーナルが失われた実行」をディスク上で識別できるようにします。
 */
export interface JournalLaunchedEntry {
  type: 'launched';
  version: 1;
}

export type JournalEntry =
  | JournalLaunchedEntry
  | JournalStartedEntry
  | JournalResultEntry
  | JournalFailedEntry
  | { type: 'source'; version: 1; sourceRef: WorkflowSourceRef };

/**
 * What reading a run's journal found. `missing` and `unreadable` are kept
 * apart from an empty replay because a resume means something different for
 * each: an empty journal belongs to a run that had nothing to cache yet, while
 * a journal that is not there leaves nothing to resume at all.
 *
 * 日本語
 * ジャーナルを読んだ結果です。missing と unreadable は、読み取れた空のジャーナルと区別します。記録が空なら結果をキャッシュする前の実行ですが、ジャーナル自体がない場合は再開できるものがありません。
 */
export type JournalLoadResult =
  | { kind: 'loaded'; replay: JournalReplay }
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string };

/** Parsed journal: completed results + started-but-maybe-incomplete markers. （解析済みのジャーナルです。完了した結果と、開始後に未完了の可能性がある印を保持します。） */
export interface JournalReplay {
  sourceRef?: WorkflowSourceRef;
  sourceError?: string;
  /** key → the latest success, unless a later attempt invalidated it. （キーごとに直近の成功を保持します。後の試行が無効にした場合は除きます。） */
  results: Map<string, JournalResultEntry>;
  /** key → all `started` entries seen (length > 1 ⇒ prior respawns). （キーごとに読み取った全 started 記録を保持します。複数あれば以前に再起動しています。） */
  started: Map<string, JournalStartedEntry[]>;
  /** Keys whose dispatch settled without a result. See JournalFailedEntry. （結果を返さずに終了した起動のキーです。JournalFailedEntry を参照してください。） */
  failed: Set<string>;
}

/**
 * The `agent()` options that change what a dispatch does, as one list: the
 * resume key projects exactly these, and the orchestrator's fast path, which
 * hands the session config to the agent untouched, is taken only when every
 * one of them is absent. `label` / `phase` / `stallMs` are deliberately not
 * here: they are cosmetic or operational.
 *
 * 日本語
 * 起動の動作に影響する agent() のオプションを列挙します。再開キーがこれらだけを使い、オーケストレーターが設定を加工せずエージェントへ渡す経路はすべて未指定の場合にだけ使います。label、phase、stallMs は表示や運用のための値なので含めません。
 */
export const DISPATCH_AFFECTING_AGENT_OPTS = [
  'schema',
  'model',
  'effort',
  'isolation',
  'agentType',
  'workingDir',
  'disallowedTools',
  'tools',
] as const;

/**
 * Project the dispatch-affecting opts into a stable canonical string. Only
 * `schema` / `model` / `effort` / `isolation` / `agentType` / `workingDir` /
 * `disallowedTools` / `tools` change what the dispatch does; `label` / `phase` /
 * `stallMs` are cosmetic or operational and must NOT bust the cache. Object
 * keys are sorted recursively so a re-serialized schema with reordered keys
 * hashes the same.
 *
 * `effort`, `disallowedTools` and `tools` change how hard the agent thinks and
 * what it may do, so a resume that changed any of them has to run live. The
 * sandbox normalizes them before they get here — an effort alias to its tier, a
 * tool list to a sorted, de-duplicated array with built-in display names mapped
 * to tool names — so `'med'` and `'medium'`, `Edit` and `edit`, or the same
 * tools in another order, are one key. Any other name is kept as written, so
 * two spellings that reach the same MCP tool are two keys.
 *
 * `workingDir` is dispatch-affecting for the same reason it exists: the same
 * prompt run against two different worktrees is two different questions. Were
 * it projected away, a resume that changed only the directory would replay
 * the previous tree's answers as if they were this one's.
 *
 * 日本語
 * 起動に影響するオプションを、同じ内容なら同じ結果になる文字列へ変換します。動作を変えるのは schema、model、effort、isolation、agentType、workingDir、disallowedTools、tools だけです。label、phase、stallMs は表示や運用用なので、キャッシュを無効にしてはいけません。オブジェクトのキーは入れ子も含めて整列するため、シリアライズの際にスキーマのキー順が変わっても同じハッシュになります。
 * effort、disallowedTools、tools が変わると、エージェントの思考の深さや利用できる操作が変わるので、再開時に起動をやり直します。サンドボックスはここへ渡す前に effort の別名を階層名に統一し、ツールの一覧を整列して重複を除き、組み込みツールの表示名を正式名へ変換します。そのため 'med' と 'medium'、Edit と edit、順序だけ異なるツール一覧は同じキーになります。それ以外の名前は記述どおりに扱うので、同じ MCP ツールを指す別の表記は別キーになります。
 * 同じプロンプトを異なるワークツリーで実行すると質問の対象が異なるので、workingDir もキーに含めます。除いてしまうと、ディレクトリだけを変えた再開で、以前のツリーの回答を今回のツリーの回答として再生してしまいます。
 */
export function canonicalizeAgentOpts(opts: WorkflowAgentOpts): string {
  const projected: Record<string, unknown> = {};
  for (const k of DISPATCH_AFFECTING_AGENT_OPTS) {
    const v = opts[k];
    if (v === undefined || typeof v === 'function') continue;
    projected[k] = v;
  }
  const sortDeep = (val: unknown): unknown => {
    if (typeof val === 'function') return undefined;
    if (Array.isArray(val)) return val.map(sortDeep);
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(val as Record<string, unknown>).sort()) {
        if (key === '__proto__') continue;
        out[key] = sortDeep((val as Record<string, unknown>)[key]);
      }
      return out;
    }
    return val;
  };
  try {
    return JSON.stringify(sortDeep(projected));
  } catch {
    // A non-serializable opt (shouldn't happen — opts are JSON-revived
    // before crossing the vm boundary) falls back to an empty projection
    // so the dispatch still gets a stable (prompt-only) key.
    //
    // 日本語
    // シリアライズできないオプションがあれば、空の値として扱います。
    // オプションは VM の境界を越える前に JSON から復元するため、通常は起きません。
    // この場合もプロンプトだけに基づく安定したキーを作れます。
    return '{}';
  }
}

/**
 * Derive a dispatch's resume key from the rolling prefix hash, the prompt,
 * and the canonical opts. Returns `{key}`; the caller chains by setting the
 * next `prefixHash = key`.
 *
 * 日本語
 * 直前までの接頭ハッシュ、プロンプト、正規化したオプションから、起動を再開する際のキーを導出します。{key} を返すので、呼び出し元は次回に prefixHash = key として連鎖させます。
 */
export function deriveAgentKey(
  prefixHash: string,
  prompt: string,
  opts: WorkflowAgentOpts,
): string {
  const hash = createHash('sha256');
  hash.update(prefixHash);
  hash.update('\0');
  hash.update(prompt);
  hash.update('\0');
  hash.update(canonicalizeAgentOpts(opts));
  return `${JOURNAL_KEY_VERSION}:${hash.digest('hex')}`;
}

/**
 * Seed for the resume prefix-hash chain, derived from the run's `args`. Folding
 * `args` into the chain root means a resume with DIFFERENT args produces a
 * disjoint key space: every `agent()` call misses the journal and re-runs live
 * instead of silently replaying the previous run's results. (The tool documents
 * "pass the same args" as a user obligation; this enforces it.)
 *
 * 日本語
 *  再開に使う接頭ハッシュの連鎖を、実行の args から初期化します。args を起点に含めるため、引数が異なる再開では全ての agent() が以前のジャーナルのキーに一致せず、実際に起動します。ツールの説明で同じ引数を渡すよう求めていることを、ここでも保証します。
 */
export function deriveArgsSeed(args: unknown): string {
  const hash = createHash('sha256');
  let serialized: string;
  try {
    serialized = JSON.stringify(args ?? null) ?? 'null';
  } catch {
    // `args` is contractually JSON; a non-serializable value (cycle/BigInt)
    // hashes to a stable sentinel so the chain stays deterministic.
    //
    // 日本語
    // args は JSON を前提とします。循環参照や BigInt などシリアライズできない値は
    // 固定の代替値でハッシュ化し、連鎖の結果が実行ごとに変わらないようにします。
    serialized = 'non-serializable-args';
  }
  hash.update(serialized);
  return `${JOURNAL_KEY_VERSION}:${hash.digest('hex')}`;
}

/**
 * Build replay maps in record order: the latest attempt supersedes an older
 * success or failure. Starts accumulate for respawn telemetry.
 *
 * An entry type this build does not know is skipped rather than rejected, so
 * a journal written by a newer build still replays here for the records this
 * one understands.
 *
 * 日本語
 * 記録順に再生用のマップを構築します。最新の試行が以前の成功や失敗を置き換えます。開始記録は再起動のテレメトリ用に蓄積します。
 * このビルドが知らない記録の種類は拒否せずに飛ばします。そのため、新しいビルドが書いたジャーナルでも理解できる記録は再生できます。
 */
export function buildReplay(entries: JournalEntry[]): JournalReplay {
  let sourceRef: WorkflowSourceRef | undefined;
  let sourceError: string | undefined;
  const results = new Map<string, JournalResultEntry>();
  const started = new Map<string, JournalStartedEntry[]>();
  const failed = new Set<string>();
  for (const e of entries) {
    if (e.type === 'result') {
      results.set(e.key, e);
      failed.delete(e.key);
    } else if (e.type === 'started') {
      results.delete(e.key);
      // A later attempt supersedes the prior terminal failure. If it is
      // interrupted, the next resume must describe it as interrupted rather
      // than carrying the stale failure classification forward forever.
      //
      // 日本語
      // 後の試行が以前に確定した失敗を置き換えます。
      // その試行が中断されたなら、次の再開では中断と表示します。
      // 古い失敗の分類をそのまま引き継ぎ続けることを防ぎます。
      failed.delete(e.key);
      const list = started.get(e.key);
      if (list) list.push(e);
      else started.set(e.key, [e]);
    } else if (e.type === 'failed') {
      results.delete(e.key);
      failed.add(e.key);
    } else if (e.type === 'source') {
      try {
        const ref = readWorkflowSourceRef(e.sourceRef);
        if (
          e.version !== 1 ||
          !ref ||
          (sourceRef &&
            (sourceRef.id !== ref.id || sourceRef.revision !== ref.revision))
        ) {
          throw new Error('Conflicting or unsupported workflow source record.');
        }
        sourceRef = ref;
      } catch {
        sourceError = 'Workflow journal contains invalid source metadata.';
      }
    }
  }
  return {
    results,
    started,
    failed,
    ...(sourceRef ? { sourceRef } : {}),
    ...(sourceError ? { sourceError } : {}),
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WorkflowJournalWriteError extends Error {
  readonly __wfRunFailure = true;

  constructor(cause: unknown) {
    super(
      'Could not persist workflow replay invalidation; subsequent agents were not started. Check storage and retry.',
      { cause },
    );
    this.name = 'WorkflowJournalWriteError';
  }
}

async function readEntries(journalPath: string): Promise<JournalEntry[]> {
  const contents = await fs.readFile(journalPath, 'utf8');
  const entries: JournalEntry[] = [];
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    const parsed = parseLineTolerantWithIntegrity<Record<string, unknown>>(
      line,
      journalPath,
    );
    if (!parsed.complete)
      throw new Error('Workflow journal contains incomplete records.');
    for (const entry of parsed.records) {
      if (
        typeof entry['type'] !== 'string' ||
        (['started', 'failed', 'result'].includes(entry['type']) &&
          (typeof entry['key'] !== 'string' ||
            typeof entry['agentId'] !== 'string' ||
            (entry['type'] === 'result' && !Object.hasOwn(entry, 'result')))) ||
        (entry['type'] === 'launched' && entry['version'] !== 1)
      ) {
        throw new Error('Workflow journal contains invalid records.');
      }
      entries.push(entry as unknown as JournalEntry);
    }
  }
  return entries;
}

/**
 * JSONL journal with serialized append and atomic replay-prefix retention.
 * Ordinary appends are best-effort at the call site. Prefix retention must
 * succeed before a resumed run starts live work.
 *
 * 日本語
 * JSONL ジャーナルです。追記は直列化し、再開時に再利用する接頭部分は不可分に確定します。通常の追記は呼び出し元で失敗を許容しますが、再開時に実際の起動を始めるには、再利用範囲の確定に成功する必要があります。
 */
export class WorkflowJournal {
  private pending = Promise.resolve();
  private writeError: WorkflowJournalWriteError | undefined;
  readonly path: string;

  constructor(
    journalPath: string,
    private readonly root = path.dirname(path.dirname(journalPath)),
  ) {
    this.path = journalPath;
  }

  private async hasSymlinkedPath(): Promise<boolean> {
    if (
      (await isSymlinkedRoot(this.root)) ||
      (await isSymlinkedRoot(path.dirname(this.path)))
    ) {
      return true;
    }
    return fs
      .lstat(this.path)
      .then((stat) => stat.isSymbolicLink())
      .catch(() => false);
  }

  /** Ensure the advertised journal path exists without affecting the run. （実行結果に影響を与えず、案内したジャーナルのパスが存在するようにします。） */
  async ensureExists(): Promise<boolean> {
    try {
      if (await this.hasSymlinkedPath()) return false;
      await fs.mkdir(path.dirname(this.path), { recursive: true });
      if (await this.hasSymlinkedPath()) return false;
      const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
      const file = await fs.open(
        this.path,
        constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | noFollow,
        0o600,
      );
      try {
        await file.chmod(0o600);
      } finally {
        await file.close();
      }
      return true;
    } catch (error) {
      debugLogger.warn(
        `WorkflowJournal.ensureExists failed for ${this.path}: ${error}`,
      );
      return false;
    }
  }

  /**
   * Remove a never-registered run's journal file, best-effort.
   *
   * Waits for every append already queued first. An append still in flight
   * would otherwise land after the delete and recreate the file, leaving a run
   * id that never registered with a non-empty journal a later resume would
   * accept.
   *
   * 日本語
   * 登録されなかった実行のジャーナルファイルを削除します。失敗しても後続処理は続けます。
   * 先に、キューに入っている全ての追記の完了を待ちます。処理中の追記が削除後に実行されるとファイルが再作成され、未登録の実行 ID に空でないジャーナルが残り、後から再開できてしまいます。
   */
  async remove(): Promise<void> {
    await this.drain();
    try {
      if (await this.hasSymlinkedPath()) return;
      await fs.rm(this.path, { force: true });
      await fs.rmdir(path.dirname(this.path)).catch((error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
      });
    } catch (error) {
      debugLogger.warn(
        `WorkflowJournal.remove failed for ${this.path}: ${error}`,
      );
    }
  }

  /**
   * Load and parse every entry into replay maps. A file that is not there and
   * a file that cannot be read are reported as such rather than as an empty
   * replay; a file that exists and holds no entries is `loaded`.
   *
   * 日本語
   * すべての記録を読み、再生用のマップへ解析します。ファイルがない場合や読めない場合は、その状態を明示します。ファイルが存在し、記録がない場合は loaded です。
   */
  async load(): Promise<JournalLoadResult> {
    try {
      if (await this.hasSymlinkedPath())
        throw new Error('Workflow journal path is symlinked.');
      await fs.stat(this.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'missing' };
      }
      debugLogger.warn(`WorkflowJournal.load failed for ${this.path}: ${e}`);
      return { kind: 'unreadable', reason: describeError(e) };
    }
    try {
      const entries = await readEntries(this.path);
      return { kind: 'loaded', replay: buildReplay(entries) };
    } catch (e) {
      debugLogger.warn(`WorkflowJournal.load failed for ${this.path}: ${e}`);
      return { kind: 'unreadable', reason: describeError(e) };
    }
  }

  /**
   * Record that the run launched. Best-effort: the record only sharpens what a
   * later resume can say, so failing to write it must not fail the launch.
   *
   * 日本語
   * 実行が開始したことを記録します。この記録は後から再開時に説明できる情報を増やすだけなので、書き込みの失敗でワークフローの起動を失敗にしてはいけません。
   */
  async markLaunched(): Promise<void> {
    await this.append({ type: 'launched', version: 1 }).catch((error) =>
      debugLogger.warn(
        `WorkflowJournal.markLaunched failed for ${this.path}: ${error}`,
      ),
    );
  }

  retainReplayPrefix(keys: ReadonlySet<string>): Promise<void> {
    const prefix = new Set(keys);
    const operation = this.pending.then(async () => {
      if (this.writeError) throw this.writeError;
      let temporaryPath: string | undefined;
      try {
        if (await this.hasSymlinkedPath())
          throw new Error('Workflow journal path is symlinked.');
        const stat = await fs.stat(this.path);
        if (process.geteuid && stat.uid !== process.geteuid()) {
          throw new Error('Workflow journal is owned by another user.');
        }
        const entries = await readEntries(this.path);
        const replay = buildReplay(entries);
        if (replay.sourceError) throw new Error(replay.sourceError);
        const retained = entries.filter(
          (entry) => entry.type !== 'result' || prefix.has(entry.key),
        );
        const candidate = `${this.path}.${randomUUID()}.tmp`;
        const file = await fs.open(candidate, 'wx', 0o600);
        temporaryPath = candidate;
        try {
          await file.writeFile(
            retained.map((entry) => JSON.stringify(entry) + '\n').join(''),
            'utf8',
          );
          await file.sync();
        } finally {
          await file.close();
        }
        if (await this.hasSymlinkedPath())
          throw new Error('Workflow journal path is symlinked.');
        await renameWithRetry(temporaryPath, this.path, 3, 10, fs.rename);
        temporaryPath = undefined;
      } catch (cause) {
        this.writeError = new WorkflowJournalWriteError(cause);
        throw this.writeError;
      } finally {
        if (temporaryPath) {
          await fs
            .unlink(temporaryPath)
            .catch((error) =>
              debugLogger.warn(
                `Workflow journal temporary file cleanup failed: ${error}`,
              ),
            );
        }
      }
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  /** Append one entry; a failed invalidation blocks all later writes. （記録を一件追記します。無効化に失敗した場合、それ以降の書き込みは全て止めます。） */
  append(entry: JournalEntry): Promise<void> {
    const operation = this.pending.then(() => {
      if (this.writeError) throw this.writeError;
      return writeLine(this.path, entry);
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  /** Wait until every append issued so far has settled. （これまで要求した全ての追記の処理が終わるまで待ちます。） */
  drain(): Promise<void> {
    return this.pending;
  }
}

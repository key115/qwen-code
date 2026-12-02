/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Host side of the Agent Host protocol (v2).
 *
 * This daemon joins a coordinator's workspace as a runtime: it enrolls once
 * (credential under `~/.qwen/agent-hosts/`, 0600), heartbeats every 5 s with
 * its program probe and the leases it holds, long-polls for session turns and
 * runs up to {@link MAX_CONCURRENT_HOST_TURNS} at once through the same
 * adapters the coordinator uses locally. Adapter events stream back in
 * ordered batches; permission requests wait for the person's decision, which
 * a decisions long-poll (open only while a turn waits) brings back at once,
 * and heartbeat and event responses bring as well; the result carries the
 * program's native session id so the next turn resumes it. A run the person
 * stops on the coordinator is aborted here and posts no result.
 *
 * 日本語
 * Agent Host プロトコル（v2）の Host 側実装。
 *
 * このデーモンはランタイムとしてコーディネーターのワークスペースに参加する: 1 回だけ登録（enroll）し
 * （認証情報は `~/.qwen/agent-hosts/` 配下に 0600 で保存）、5 秒ごとにプログラムのプローブ結果と保持中の
 * リース（lease）を添えてハートビートを送り、セッションのターンをロングポーリング（long-poll）で受け取り、
 * コーディネーターがローカルで使うのと同じアダプターで最大 {@link MAX_CONCURRENT_HOST_TURNS} 件を同時実行する。
 * アダプターのイベントは順序付きのバッチで送り返す。権限リクエストは人の判定を待ち、その判定は
 * 判定用ロングポーリング（ターンが待っている間だけ開く）で即座に届くほか、ハートビートやイベント送信の応答にも
 * 含まれて届く。結果にはプログラム固有のネイティブセッション ID が含まれ、次のターンはそれを再開（resume）する。
 * コーディネーター上で人が停止した実行（run）は、ここで中断され結果を送らない。
 */

// 【補足】このファイルの役割（全体像）:
// - 認証情報・登録用シークレットの永続化（ロック付きアトミック書き込み）と、登録（enroll）/ 再参加 / 置き換え（Replace）
// - startAgentHostConnection(): 接続を開始し、ハートビート・ターン取得・判定ポーリングの各ループを回す
// - 割り当てられたターンを session-agents のアダプター（qwen / claude / codex）で実行し、イベントと結果をコーディネーターへ送信
// 主な呼び出し元: packages/cli/src/commands/serve.ts（`qwen serve --join` の起動時）、
// packages/cli/src/serve/routes/agent-host-connection.ts（`POST …/hosts/connect`）、
// packages/cli/src/serve/agent-host-connections.ts（起動時の再接続ループ）。
// コーディネーター側の対応するルートは packages/cli/src/serve/routes/agent-hosts.ts。

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { extractErrorMessage } from '@qwen-code/acp-bridge/bridge';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  HOST_PROTOCOL_VERSION,
  type AgentAdapterEvent,
  type AgentAdapterTurnInput,
  type AgentAdapterTurnResult,
  type HostLeaseStatus,
  type HostProgramProbe,
  type HostTurnAssignment,
  type HostTurnEventBatch,
  type HostTurnResult,
  type SessionAgentPermissionPrompt,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { WorkspaceGenerationGuard } from './workspace-registry.js';
import { isLoopbackBind } from './loopback-binds.js';
import { sessionAgentNativeSessionId } from '../runtime/agent-session-source.js';
import {
  AGENT_HOST_ALREADY_ENROLLED,
  AGENT_HOST_CREDENTIAL_REJECTED,
  AGENT_HOST_ENROLLMENT_REFUSED,
  AGENT_HOST_PROPOSED_SECRET_PATTERN,
  AGENT_HOST_REPLACEMENT_REQUIRED,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';
import {
  getAdapter,
  type QwenSessionSendBinding,
} from './session-agents/adapters/index.js';
import { updateSessionAgents } from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import {
  availablePrograms,
  getHostProgramProbe,
} from './agent-host-programs.js';
import {
  hasAgentHostRelay,
  openAgentHostRelayRun,
  type AgentHostRelayRun,
} from './agent-host-relay.js';
import {
  buildSessionSendServer,
  HOST_TURN_LEASE_MS,
} from './session-agents/orchestrator.js';
import {
  hostDecisionKey,
  type HostAwaitedPermission,
  type HostDecision,
} from './agent-host-decisions.js';

// 【補足】タイミングとサイズの上限定数群。HEARTBEAT_MS はハートビート間隔、RETRY_MS は通信失敗時の再試行間隔。
const HEARTBEAT_MS = 5_000;
const RETRY_MS = 2_000;
/** Adapter events are batched this long before they are posted. （アダプターのイベントは送信前にこの時間だけ溜めてバッチ化する） */
const EVENT_FLUSH_MS = 250;
/** How long one decisions long-poll stays open (the coordinator's maximum). （判定用ロングポーリング 1 回が開いている時間＝コーディネーター側の上限） */
const DECISIONS_WAIT_MS = 25_000;
/** Bounds the coordinator's validation of a decisions poll accepts. （判定ポーリングに対してコーディネーターの検証が受け付ける上限） */
const MAX_AWAITED = 16;
const MAX_SEEN_PER_AWAITED = 8;
/** With no renewal for a lease term the run is gone on the coordinator. （リース期間内に更新が無ければ、その run はコーディネーター上で消えている） */
const TURN_LEASE_MS = HOST_TURN_LEASE_MS;
/** Turns this Host runs at once. （この Host が同時に実行するターン数） */
export const MAX_CONCURRENT_HOST_TURNS = 4;
const MAX_BATCH_EVENTS = 500;
/** UTF-8 bytes of text per batch; the coordinator parses at most 2 MB. （1 バッチあたりのテキストの UTF-8 バイト数。コーディネーターは最大 2 MB まで解析する） */
const MAX_BATCH_BYTES = 1_000_000;
const MAX_RESULT_OUTPUT = 262_144;
const MAX_RESULT_ERROR = 4_096;

interface AgentHostCredential {
  schemaVersion: 1;
  serverUrl: string;
  workspaceId: string;
  hostId: string;
  secret: string;
  /**
   * {@link enrollmentTokenHash} of the token this credential enrolled with,
   * or last spent re-joining: run again, that command goes on with it.
   * Absent from what older versions wrote.
   *
   * 日本語
   * この認証情報が登録に使ったトークン、または最後に再参加で消費したトークンの {@link enrollmentTokenHash}。
   * 同じコマンドを再実行すれば、この認証情報でそのまま続行される。古いバージョンが書いたものには無い。
   */
  enrollmentTokenHash?: string;
}

// 【補足】接続開始時のオプション。bridge は Host 側でターンを実行するための ACP ブリッジ、
// enrollmentToken は初回登録・再参加時の 1 回限りトークン、generationGuard はワークスペースのランタイムが
// 置き換わった（世代が閉じた）ことを検知して接続を止めるためのガード。

export interface AgentHostConnectionOptions {
  bridge: AcpSessionBridge;
  serverUrl: string;
  workspaceId: string;
  workspaceCwd: string;
  enrollmentToken?: string;
  allowHttp?: boolean;
  name?: string;
  generationGuard?: WorkspaceGenerationGuard;
}

// 【補足】コーディネーター URL を検証・正規化する。http/https 以外やユーザー情報・クエリ・フラグメント付きは拒否し、
// ループバック以外への平文 http は allowHttp（--agent-host-allow-http）が無ければ拒否する（認証情報の盗聴対策）。
// 末尾の `/` は除去する。
export function normalizeServerUrl(value: string, allowHttp = false): string {
  const url = new URL(value);
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('--agent-host-server must be an HTTP(S) URL.');
  }
  if (url.protocol === 'http:' && !isLoopbackBind(url.hostname) && !allowHttp) {
    throw new Error(
      '--agent-host-server requires HTTPS outside loopback. For a trusted demo network only, explicitly pass --agent-host-allow-http.',
    );
  }
  return url.toString().replace(/\/$/, '');
}

// 【補足】（サーバー URL, ワークスペース ID, ローカルのワークスペースパス）の SHA-256 をファイル名にする。
// 接続ごとに別ファイルになり、パスに URL などの任意文字列が直接入らない。
function credentialPath(
  serverUrl: string,
  workspaceId: string,
  workspaceCwd: string,
): string {
  const key = createHash('sha256')
    .update(`${serverUrl}\0${workspaceId}\0${workspaceCwd}`)
    .digest('hex');
  return path.join(Storage.getGlobalQwenDir(), 'agent-hosts', `${key}.json`);
}

async function readCredential(
  filePath: string,
): Promise<AgentHostCredential | undefined> {
  try {
    const value = JSON.parse(
      await fs.readFile(filePath, 'utf8'),
    ) as Partial<AgentHostCredential>;
    if (
      value.schemaVersion === 1 &&
      typeof value.serverUrl === 'string' &&
      typeof value.workspaceId === 'string' &&
      typeof value.hostId === 'string' &&
      typeof value.secret === 'string'
    ) {
      return value as AgentHostCredential;
    }
    throw new Error(`Malformed Agent Host credential: ${filePath}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * `onlyOverSaved`: write only over a credential still saved, not one
 * removed meanwhile (revoked, say).
 *
 * 日本語
 * `onlyOverSaved`: まだ保存されている認証情報の上にだけ書き込み、その間に削除された（例えば失効した）
 * ものの上には書かない。
 *
 * 【補足】楽観的な整合性チェック: 現在のファイル内容が `expected`（呼び出し側が最後に見た値）とも
 * 新しい `credential` とも一致しなければ、他の処理が先に書き換えたとみなしてエラーにする。
 * 書き込みは一時ファイル（`wx`・0600）→ rename のアトミック方式で、各段階でロック保持を確認する。
 */
async function writeCredential(
  filePath: string,
  credential: AgentHostCredential,
  expected: AgentHostCredential | undefined,
  { onlyOverSaved = false } = {},
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lock = await lockCredential(filePath);
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  let completed = false;
  try {
    const current = await readCredential(filePath);
    lock.assertHeld();
    if (onlyOverSaved && !current) {
      throw new Error('Saved Agent Host credential was removed.');
    }
    if (
      current &&
      (current.hostId !== expected?.hostId ||
        current.secret !== expected?.secret) &&
      (current.hostId !== credential.hostId ||
        current.secret !== credential.secret)
    ) {
      throw new Error(
        'Saved Agent Host credential changed. Retry with the latest credential.',
      );
    }
    await fs.writeFile(temporary, `${JSON.stringify(credential, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    lock.assertHeld();
    await fs.rename(temporary, filePath);
    lock.assertHeld();
    completed = true;
  } finally {
    const cleanup = fs.rm(temporary, { force: true }).finally(lock.release);
    if (completed) {
      await cleanup;
    } else {
      await cleanup.catch((error) =>
        writeStderrLine(
          `Agent Host credential cleanup failed: ${extractErrorMessage(error)}`,
        ),
      );
    }
  }
}

/**
 * A secret this Host saved before it enrolled, and the tokens (as hashes)
 * it was sent with, which tell an enrollment a command ran from another
 * command's.
 *
 * 日本語
 * この Host が登録前に保存したシークレットと、それと一緒に送ったトークン（のハッシュ）。
 * トークンのハッシュによって、ある登録がどのコマンド実行から来たものかを区別できる。
 */
interface EnrollmentSecret {
  secret: string;
  tokenHashes: string[];
}

/** How many of the tokens a saved secret was sent with it keeps. （保存済みシークレットが、一緒に送ったトークンを何個まで覚えておくか） */
const MAX_ENROLLMENT_TOKENS = 8;

/** How a saved enrollment secret names its token. （保存済み登録シークレットがトークンを識別する方法＝トークンの SHA-256。平文トークンはディスクに残さない） */
function enrollmentTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * The secret this Host enrolls with, saved before it enrolls: the
 * coordinator keeps only its hash and spends the token in the same step, so
 * a secret that reached disk only from the answer was lost with an answer
 * that never came (a timeout, a dropped connection, this daemon stopping, a
 * failed save). A retry sends the saved one again, and the coordinator
 * answers it as the enrollment that went through. One that `enrolled`
 * already holds is from a finished enrollment, so a new one is made. The
 * secret returned is recorded as sent with `tokenHash`, so a rerun of this
 * command finds it. `replacing`: the saved one is of no use (a Replace found
 * it enrolled), so a new one replaces it, unless another enrollment of this
 * connection already did.
 *
 * 日本語
 * この Host が登録に使うシークレット。登録する「前に」保存しておく: コーディネーターはそのハッシュしか
 * 保持せず、同じ処理でトークンを消費してしまうので、応答を受け取ってから初めてディスクに書くシークレットは、
 * 応答が届かなかった場合（タイムアウト、接続断、このデーモンの停止、保存失敗）に失われる。再試行では保存済みの
 * シークレットを再送し、コーディネーターはそれを「成立済みの登録」として応答する。`enrolled` が既に保持している
 * シークレットは完了済みの登録のものなので、新しいシークレットを作る。返すシークレットは `tokenHash` と一緒に
 * 送ったものとして記録されるので、このコマンドを再実行すれば見つかる。`replacing`: 保存済みのものは役に立たない
 * （Replace が既に登録済みであることを見つけた）ので、この接続の別の登録が既に置き換えていない限り、
 * 新しいもので置き換える。
 *
 * 【補足】要するに「冪等な登録」のための仕組み。応答が失われても、同じシークレットで再送すれば二重登録にならない。
 */
async function enrollmentSecret(
  filePath: string,
  enrolled: AgentHostCredential | undefined,
  tokenHash: string,
  replacing?: string,
): Promise<EnrollmentSecret> {
  return withEnrollmentSecret(filePath, async (save) => {
    const kept = await readEnrollmentSecret(filePath);
    if (
      kept !== undefined &&
      (replacing === undefined
        ? kept.secret !== enrolled?.secret
        : kept.secret !== replacing)
    ) {
      if (kept.tokenHashes.includes(tokenHash)) return kept;
      const sent = {
        secret: kept.secret,
        tokenHashes: [...kept.tokenHashes, tokenHash].slice(
          -MAX_ENROLLMENT_TOKENS,
        ),
      };
      await save(sent);
      return sent;
    }
    const made = {
      secret: randomBytes(32).toString('base64url'),
      tokenHashes: [tokenHash],
    };
    await save(made);
    return made;
  });
}

/**
 * Puts `earlier` back in place of `refused`, the secret a Replace was
 * refused outright with after it replaced `earlier`: that Replace did
 * nothing, and the retry that finishes the earlier enrollment needs it. Only
 * while the file still holds `refused`, under one lock.
 *
 * 日本語
 * `refused`（`earlier` を置き換えた後に Replace が即座に拒否されたシークレット）の代わりに `earlier` を元に戻す:
 * その Replace は何もしておらず、以前の登録を完了させる再試行には `earlier` が必要になるため。
 * ファイルがまだ `refused` を保持している場合に限り、1 つのロックの下で行う。
 */
async function swapBackEnrollmentSecret(
  filePath: string,
  refused: string,
  earlier: EnrollmentSecret,
): Promise<void> {
  await withEnrollmentSecret(filePath, async (save) => {
    const saved = await readEnrollmentSecret(filePath).catch(() => undefined);
    if (saved?.secret === refused) await save(earlier);
  }).catch((error: unknown) =>
    writeStderrLine(
      `Agent Host enrollment secret could not be put back: ${extractErrorMessage(error)}`,
    ),
  );
}

/** Runs `run` under the saved secret's lock, with a way to save one. （保存済みシークレットのロックを取った状態で `run` を実行し、シークレットを保存する手段 `save` を渡す） */
// 【補足】`<T>` はジェネリクス（Java と同様）。run の戻り値の型がそのまま withEnrollmentSecret の戻り値になる。
async function withEnrollmentSecret<T>(
  filePath: string,
  run: (save: (saved: EnrollmentSecret) => Promise<void>) => Promise<T>,
): Promise<T> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lock = await lockCredential(filePath);
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    return await run(async (saved) => {
      await fs.writeFile(
        temporary,
        `${JSON.stringify({ schemaVersion: 1, ...saved }, null, 2)}\n`,
        { mode: 0o600, flag: 'wx' },
      );
      lock.assertHeld();
      await fs.rename(temporary, filePath);
      lock.assertHeld();
    });
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    await lock
      .release()
      .catch((error: unknown) =>
        writeStderrLine(
          `Agent Host enrollment secret cleanup failed: ${extractErrorMessage(error)}`,
        ),
      );
  }
}

/**
 * Undefined when none is saved. One that cannot be read, or is not one this
 * version wrote, stops the enrollment rather than being replaced: an
 * enrollment may hold it.
 *
 * 日本語
 * 保存されていなければ undefined。読めないもの、またはこのバージョンが書いた形式でないものは、置き換えずに
 * 登録自体を止める: 進行中の登録がそれを保持しているかもしれないため。
 */
async function readEnrollmentSecret(
  filePath: string,
): Promise<EnrollmentSecret | undefined> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const {
    schemaVersion,
    secret,
    tokenHashes = [],
  } = (typeof value === 'object' && value !== null ? value : {}) as {
    schemaVersion?: unknown;
    secret?: unknown;
    tokenHashes?: unknown;
  };
  if (
    schemaVersion !== 1 ||
    typeof secret !== 'string' ||
    !AGENT_HOST_PROPOSED_SECRET_PATTERN.test(secret) ||
    !Array.isArray(tokenHashes) ||
    tokenHashes.length > MAX_ENROLLMENT_TOKENS ||
    !tokenHashes.every(
      (hash) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash),
    )
  ) {
    throw Object.assign(
      new Error(`Malformed Agent Host enrollment secret: ${filePath}`),
      { code: MALFORMED_ENROLLMENT_SECRET },
    );
  }
  return { secret, tokenHashes: tokenHashes as string[] };
}

const MALFORMED_ENROLLMENT_SECRET = 'EMALFORMEDSECRET';

/** The enroll route's answer to an enrollment the coordinator turned down. （コーディネーターが登録を拒否したときの enroll ルートの応答か＝401 かつ拒否を示すメッセージ/フラグ） */
function isEnrollmentRefusal(error: unknown): boolean {
  return (
    (error as { status?: number }).status === 401 &&
    ((error as Error).message === AGENT_HOST_ENROLLMENT_REFUSED ||
      (error as { enrollmentRefused?: unknown }).enrollmentRefused === true)
  );
}

/**
 * Drops the saved enrollment secret `secret`, not one another enrollment of
 * this connection saved meanwhile. A failure is only logged: a secret a
 * saved credential holds is never enrolled again.
 *
 * `revoked`: `secret` was revoked, so a file that cannot be read (or is not
 * one) goes too, as it may hold it, and a failure is thrown: the caller
 * keeps the credential, so the next attempt drops both.
 *
 * 日本語
 * 保存済みの登録シークレット `secret` を削除する。その間にこの接続の別の登録が保存したものは消さない。
 * 失敗はログに残すだけ: 保存済みの認証情報が保持するシークレットが再び登録に使われることはないため。
 *
 * `revoked`: `secret` が失効しているので、読めない（または形式が違う）ファイルも、それを保持している可能性が
 * あるため削除し、失敗は例外として投げる: 呼び出し側は認証情報を残すので、次の試行で両方が削除される。
 */
async function clearEnrollmentSecret(
  filePath: string,
  secret: string,
  revoked = false,
): Promise<void> {
  try {
    const lock = await lockCredential(filePath);
    try {
      let saved: EnrollmentSecret | undefined;
      let unreadable = false;
      try {
        saved = await readEnrollmentSecret(filePath);
      } catch (error) {
        if (
          !revoked &&
          (error as { code?: unknown }).code !== MALFORMED_ENROLLMENT_SECRET
        ) {
          throw error;
        }
        unreadable = revoked;
      }
      if (saved?.secret === secret || unreadable) {
        lock.assertHeld();
        await fs.rm(filePath, { force: true });
      }
    } finally {
      await lock.release();
    }
  } catch (error) {
    if (revoked) throw error;
    writeStderrLine(
      `Agent Host enrollment secret cleanup failed: ${extractErrorMessage(error)}`,
    );
  }
}

// 【補足】認証情報ファイル用のロック（proper-lockfile）。短い間隔で最大 10 回再試行する。
// onCompromised を指定しないとロック喪失時にタイマー内で例外が投げられデーモンが落ちるため、記録だけ行い、
// assertHeld() で書き込み前に喪失を検出する。agent-host-connections.ts の lockConnections と同様の考え方。
async function lockCredential(filePath: string) {
  let compromised: Error | undefined;
  const release = await lockfile.lock(filePath, {
    realpath: false,
    retries: { retries: 10, minTimeout: 5, maxTimeout: 100 },
    onCompromised: (error) => {
      compromised = error;
      writeStderrLine(
        `Agent Host credential lock compromised: ${error.message}`,
      );
    },
  });
  return {
    assertHeld: () => {
      if (compromised) throw compromised;
    },
    release: () => (compromised ? Promise.resolve() : release()),
  };
}

// 【補足】失効した認証情報ファイルを削除する。ただしファイルの中身が `expected` と同じ（hostId と secret が一致）
// 場合だけ。その間に再登録で新しい認証情報に置き換わっていれば消さない。
async function removeRevokedCredential(
  filePath: string,
  expected: AgentHostCredential,
): Promise<void> {
  const lock = await lockCredential(filePath);
  try {
    const current = await readCredential(filePath);
    lock.assertHeld();
    if (
      current?.hostId === expected.hostId &&
      current.secret === expected.secret
    ) {
      await fs.rm(filePath, { force: true });
      lock.assertHeld();
    }
  } finally {
    await lock.release();
  }
}

// 【補足】コーディネーターへの JSON リクエストの共通処理。10 秒タイムアウト、リダイレクト禁止（`redirect: 'error'`。
// 【推測】認証ヘッダーをリダイレクト先の別ホストへ送らないため）。失敗時は Error に status や enrollmentRefused / cancelled フラグを
// Object.assign で付け足して投げ、呼び出し側が isRevocation / isCancellation 等で判定できるようにする。
// `...init` が後ろにあるので、呼び出し側が signal を渡せばデフォルトのタイムアウトは上書きされる。
async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
    ...init,
  });
  const result = (await response.json().catch(() => ({}))) as {
    error?: string;
    detail?: unknown;
    cancelled?: unknown;
  } & T;
  if (!response.ok) {
    const enrollmentRefused =
      response.status === 401 && result.error === AGENT_HOST_ENROLLMENT_REFUSED;
    throw Object.assign(
      new Error(
        enrollmentRefused && typeof result.detail === 'string'
          ? result.detail
          : (result.error ?? `Agent Host request failed (${response.status}).`),
      ),
      {
        status: response.status,
        ...(enrollmentRefused ? { enrollmentRefused: true } : {}),
        ...(result.cancelled === true ? { cancelled: true } : {}),
      },
    );
  }
  return result;
}

/** The coordinator's 409 for a run the person stopped. （人が停止した run に対してコーディネーターが返す 409 か） */
export function isCancellation(error: unknown): boolean {
  return (
    (error as { status?: number } | null | undefined)?.status === 409 &&
    (error as { cancelled?: unknown }).cancelled === true
  );
}

/** A 4xx the same request will get again; 408 and 429 are worth a retry. （同じリクエストを送っても再び返される 4xx か。408 と 429 は再試行する価値があるので除外） */
function isPermanentRejection(error: unknown): boolean {
  const status = (error as { status?: number }).status;
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

/**
 * True only for the agent-host route's own credential rejection. A bare 401
 * can also come from the coordinator's bearer gate while the runtime is
 * still starting, or while collaboration is off and the routes are
 * unmounted — neither says anything about this Host's credential, and
 * treating them as revocation deletes the credential and strands the Host
 * until an operator re-joins it by hand. The route answers with the same
 * exported constant, so the two halves cannot drift apart silently.
 *
 * 日本語
 * agent-host ルート自身による認証情報の拒否の場合だけ true。単なる 401 は、ランタイムの起動途中や、
 * コラボレーション機能がオフでルートがマウントされていない間に、コーディネーターの Bearer ゲートから
 * 返されることもある — どちらもこの Host の認証情報については何も示しておらず、それを失効と扱うと
 * 認証情報を削除してしまい、運用者が手作業で再参加させるまで Host が取り残される。ルートは同じ
 * エクスポート定数で応答するので、両側が気付かないうちに食い違うことはない。
 */
export function isRevocation(error: unknown): boolean {
  return (
    (error as { status?: number } | null | undefined)?.status === 401 &&
    (error as Error | null | undefined)?.message ===
      AGENT_HOST_CREDENTIAL_REJECTED
  );
}

/** Where the credential for this (coordinator, workspace, cwd) lives. （この（コーディネーター, ワークスペース, cwd）の認証情報の置き場所） */
function credentialFiles(
  serverUrl: string,
  workspaceId: string,
  workspaceCwd: string,
): { legacy: string; current: string; enrollment: string } {
  const legacy = credentialPath(serverUrl, workspaceId, workspaceCwd);
  // Old clients delete their legacy file on revocation without checking its
  // identity. Keep updated credentials outside that deletion path.
  // 古いクライアントは失効時に、中身を確認せずに旧形式（legacy）のファイルを削除する。更新後の認証情報は
  // その削除対象から外れた場所（`.v2.json`）に置く。
  return {
    legacy,
    current: legacy.replace(/\.json$/, '.v2.json'),
    // Its own file: an older client reading the credential would refuse a
    // record without a Host id.
    // 専用のファイルにする: 古いクライアントが認証情報として読むと、Host ID の無いレコードを拒否してしまうため。
    enrollment: legacy.replace(/\.json$/, '.enrolling.json'),
  };
}

/**
 * True when a saved credential would let this connection resume, false when
 * none exists, and undefined when one could not be read (malformed, EACCES,
 * I/O): that is not evidence of revocation, so callers must not prune on it.
 *
 * 日本語
 * 保存済みの認証情報でこの接続を再開できるなら true、存在しなければ false、読めなかった（形式不正、EACCES、
 * I/O エラー）なら undefined: 読めないことは失効の証拠ではないので、呼び出し側はそれを理由にレコードを
 * 削除してはならない。
 * 【補足】呼び出し元: agent-host-connections.ts の restoreAgentHostConnections()（再接続ループ）。
 */
export async function hasAgentHostCredential(target: {
  serverUrl: string;
  workspaceId: string;
  workspaceCwd: string;
  allowHttp?: boolean;
}): Promise<boolean | undefined> {
  let files: { legacy: string; current: string };
  try {
    files = credentialFiles(
      normalizeServerUrl(target.serverUrl, target.allowHttp),
      target.workspaceId,
      target.workspaceCwd,
    );
  } catch {
    // A target that does not normalize can never resume.
    // 正規化できない接続先は決して再開できない。
    return false;
  }
  try {
    return Boolean(
      (await readCredential(files.current)) ??
        (await readCredential(files.legacy)),
    );
  } catch {
    return undefined;
  }
}

function hostUrl(credential: AgentHostCredential, suffix: string): string {
  return `${credential.serverUrl}/agent-hosts/${encodeURIComponent(credential.workspaceId)}/${encodeURIComponent(credential.hostId)}/${suffix}`;
}

// 【補足】Host 用 API の認証ヘッダー。`Authorization: AgentHost <secret>` という独自スキームを使う
// （デーモン利用者向けの Bearer トークンとは別系統の認証）。
function hostHeaders(credential: AgentHostCredential): Record<string, string> {
  return {
    authorization: `AgentHost ${credential.secret}`,
    'content-type': 'application/json',
  };
}

// 【補足】ターン取得のロングポーリング。コーディネーターは最大 waitMs までリクエストを保留し、割り当てるターンが
// あれば返し、なければ 204 を返す。AbortSignal.any で「接続停止シグナル」と「待ち時間 + 10 秒のタイムアウト」の
// どちらかが発火すれば fetch を中断する。
async function pickup(
  credential: AgentHostCredential,
  waitMs = 25_000,
  stopSignal?: AbortSignal,
): Promise<HostTurnAssignment | undefined> {
  const response = await fetch(hostUrl(credential, 'pickup'), {
    method: 'POST',
    headers: hostHeaders(credential),
    body: JSON.stringify({ waitMs }),
    signal: stopSignal
      ? AbortSignal.any([stopSignal, AbortSignal.timeout(waitMs + 10_000)])
      : AbortSignal.timeout(waitMs + 10_000),
    redirect: 'error',
  });
  if (response.status === 204) return undefined;
  const result = (await response.json().catch(() => ({}))) as {
    assignment?: HostTurnAssignment;
    error?: string;
  };
  if (!response.ok || !result.assignment) {
    throw Object.assign(
      new Error(
        result.error ?? `Agent Host pickup failed (${response.status}).`,
      ),
      { status: response.status },
    );
  }
  return result.assignment;
}

/** One decisions long-poll; resolves with the decisions it brought. （判定のロングポーリング 1 回分。届いた判定の配列で resolve する） */
// 【補足】awaiting（待っている権限リクエストと使用済みキー）を送ることで、コーディネーターは未使用の判定が
// 出るまで応答を保留できる（agent-host-decisions.ts の decisionsForAwaited 参照）。
async function pollDecisions(
  credential: AgentHostCredential,
  awaiting: HostAwaitedPermission[],
  signal: AbortSignal,
): Promise<HostDecision[]> {
  const response = await requestJson<{ decisions?: HostDecision[] }>(
    hostUrl(credential, 'decisions'),
    {
      method: 'POST',
      headers: hostHeaders(credential),
      body: JSON.stringify({ waitMs: DECISIONS_WAIT_MS, awaiting }),
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(DECISIONS_WAIT_MS + 10_000),
      ]),
    },
  );
  return Array.isArray(response.decisions) ? response.decisions : [];
}

/** The `session_send` MCP server command for a run, or undefined. （run 用の `session_send` MCP サーバーのコマンド。リレーが無ければ undefined） */
export function sessionSendServerFor(
  relay: Pick<AgentHostRelayRun, 'url' | 'token'> | undefined,
): AgentAdapterTurnInput['sessionSendServer'] {
  return relay ? buildSessionSendServer(relay.url, relay.token) : undefined;
}

// 【補足】権限リクエスト 1 件に対する待機者。Promise の resolve/reject を保持し、判定が届いたら resolve(optionId) する。
interface PermissionWaiter {
  resolve(optionId: string): void;
  reject(error: Error): void;
}

/** One assignment this Host is executing. （この Host が実行中の割り当て 1 件分の状態） */
interface HostTurn {
  assignment: HostTurnAssignment;
  // 【補足】ターン中断用。人の停止・リース喪失・接続停止のいずれでも abort される。
  controller: AbortController;
  /**
   * The coordinator refused this lease, or the person stopped the run there;
   * nothing more is sent for it.
   *
   * 日本語
   * コーディネーターがこのリースを拒否した、または人がそちらで run を停止した。以後この run については何も送らない。
   */
  lost: boolean;
  relay?: AgentHostRelayRun;
  // 【補足】最後にリースが更新された時刻。TURN_LEASE_MS を超えて更新されなければ run は失われたとみなす。
  renewedAt: number;
  // 【補足】イベントバッチの連番。コーディネーターはこれで重複送信や順序を判定する。
  sequence: number;
  pending: AgentAdapterEvent[];
  /** Sent but unacknowledged; retried with the same sequence. （送信済みだが未確認のバッチ。同じ連番で再送する） */
  inflight?: Pick<HostTurnEventBatch, 'sequence' | 'events'>;
  // 【補足】送信処理を直列化する Promise チェーン（前の送信が終わってから次を送る）。
  sendChain: Promise<void>;
  flushTimer?: ReturnType<typeof setTimeout>;
  /** The current waiter per requestId; a re-armed wait replaces it. （requestId ごとの現在の待機者。再提示された待機はこれを置き換える） */
  waiters: Map<string, PermissionWaiter>;
  /** A decision no waiter took yet, per requestId (the newest wins). （まだどの待機者も受け取っていない判定。requestId ごとに最新のものが優先） */
  early: Map<string, { key: string; optionId: string }>;
  /**
   * Keys of the decisions each requestId's waiters already took. The
   * coordinator resends a decision until it sees `permission_resolved`; a
   * re-armed wait takes only a decision it has not used.
   *
   * 日本語
   * 各 requestId の待機者が既に受け取った判定のキー。コーディネーターは `permission_resolved` を見るまで
   * 判定を再送するので、再提示された待機は未使用の判定だけを受け取る。
   */
  used: Map<string, string[]>;
  /** requestIds the adapter reported resolved; later decisions are stale. （アダプターが解決済みと報告した requestId。以降に届く判定は古いもの） */
  resolved: Set<string>;
}

/** Splits off the next batch: bounded in count and in text size. （次のバッチを切り出す: 件数とテキストサイズの両方に上限がある） */
// 【補足】最低 1 件は必ず含める（count > 0 の条件）ので、1 件だけで上限を超える巨大イベントでも詰まらない。
// splice は配列から先頭 count 件を取り除いて返す（pending 自体が変更される）。
function takeBatch(pending: AgentAdapterEvent[]): AgentAdapterEvent[] {
  let bytes = 0;
  let count = 0;
  for (const event of pending) {
    const size = Buffer.byteLength(
      'text' in event ? event.text : JSON.stringify(event),
    );
    if (
      count > 0 &&
      (count >= MAX_BATCH_EVENTS || bytes + size > MAX_BATCH_BYTES)
    ) {
      break;
    }
    bytes += size;
    count += 1;
  }
  return pending.splice(0, count);
}

/** Bounded so the coordinator's validation never refuses an answer. （コーディネーターの検証が結果を拒否しないよう、出力とエラーの長さを切り詰める） */
function boundResult(result: AgentAdapterTurnResult): AgentAdapterTurnResult {
  return {
    ...result,
    outputText: result.outputText.slice(0, MAX_RESULT_OUTPUT),
    ...(result.error !== undefined
      ? { error: result.error.slice(0, MAX_RESULT_ERROR) }
      : {}),
  };
}

// 【補足】このプロセス内で稼働中の接続の一覧（モジュールスコープのシングルトン）。キーは connectionKey()。
// stop は接続全体を止める AbortController、start は接続開始処理の Promise（同じ接続要求の重複時に共有する）。
const activeConnections = new Map<
  string,
  {
    bridge: AcpSessionBridge;
    generationGuard?: WorkspaceGenerationGuard;
    stop: AbortController;
    start: Promise<{ recorded: boolean }>;
    /** {@link enrollmentTokenHash} of the join that started it, if any. （この接続を開始した参加（join）のトークンの {@link enrollmentTokenHash}。あれば） */
    tokenHash?: string;
  }
>();

function connectionKey(
  serverUrl: string,
  workspaceId: string,
  workspaceCwd: string,
): string {
  return JSON.stringify([serverUrl, workspaceId, workspaceCwd]);
}

/**
 * `recorded`: the credential file records this join's token, so the same
 * join again goes on with it; a rerun of one that records nothing is refused.
 *
 * 日本語
 * `recorded`: 認証情報ファイルがこの参加のトークンを記録しているので、同じ参加をもう一度行えばそれで続行できる。
 * 何も記録していない参加の再実行は拒否される。
 *
 * 【補足】接続を開始する公開エントリポイント。同じキーの接続が既にあり、同じブリッジ・同じ世代・同じトークン
 * （またはトークン無し）で、まだ停止していなければ、既存の start Promise をそのまま返す（重複接続を作らない）。
 * それ以外は既存接続を abort して置き換える。開始に失敗したら、自分が登録したエントリだけを一覧から外す。
 * 呼び出し元: commands/serve.ts（--join）、routes/agent-host-connection.ts、agent-host-connections.ts。
 */
export async function startAgentHostConnection(
  options: AgentHostConnectionOptions,
): Promise<{ recorded: boolean }> {
  const key = connectionKey(
    normalizeServerUrl(options.serverUrl, options.allowHttp),
    options.workspaceId,
    options.workspaceCwd,
  );
  const tokenHash =
    options.enrollmentToken !== undefined
      ? enrollmentTokenHash(options.enrollmentToken)
      : undefined;
  const existing = activeConnections.get(key);
  if (existing) {
    if (
      existing.bridge === options.bridge &&
      existing.generationGuard === options.generationGuard &&
      // The same join sent again waits for (or keeps) the one under way:
      // replacing it could cut off an answer that spent its token.
      // 同じ参加が再送された場合は、進行中のものを待つ（または維持する）: 置き換えると、トークンを
      // 消費済みの応答を途中で切ってしまうおそれがあるため。
      (!options.enrollmentToken || existing.tokenHash === tokenHash) &&
      !existing.stop.signal.aborted
    ) {
      return existing.start;
    }
    existing.stop.abort(new Error('Agent Host connection replaced.'));
    activeConnections.delete(key);
  }
  const stop = new AbortController();
  const start = connectAgentHost(options, stop);
  activeConnections.set(key, {
    bridge: options.bridge,
    generationGuard: options.generationGuard,
    stop,
    start,
    ...(tokenHash !== undefined ? { tokenHash } : {}),
  });
  try {
    return await start;
  } catch (error) {
    if (activeConnections.get(key)?.start === start)
      activeConnections.delete(key);
    throw error;
  }
}

/** True while a connection to this (coordinator, workspace, cwd) runs. （この（コーディネーター, ワークスペース, cwd）への接続が稼働中の間 true） */
export function isAgentHostConnectionRunning(target: {
  serverUrl: string;
  workspaceId: string;
  workspaceCwd: string;
  allowHttp?: boolean;
}): boolean {
  try {
    const existing = activeConnections.get(
      connectionKey(
        normalizeServerUrl(target.serverUrl, target.allowHttp),
        target.workspaceId,
        target.workspaceCwd,
      ),
    );
    return existing !== undefined && !existing.stop.signal.aborted;
  } catch {
    return false;
  }
}

/**
 * Stops a running connection (its turns are aborted and their leases lapse
 * on the coordinator). The saved credential stays; revocation is the
 * coordinator's call. Returns false when no such connection was running.
 *
 * 日本語
 * 稼働中の接続を停止する（そのターンは中断され、リースはコーディネーター上で期限切れになる）。
 * 保存済みの認証情報は残る。失効させるかどうかはコーディネーターが決めること。該当する接続が稼働して
 * いなければ false を返す。
 */
export function stopAgentHostConnection(target: {
  serverUrl: string;
  workspaceId: string;
  workspaceCwd: string;
  allowHttp?: boolean;
}): boolean {
  const key = connectionKey(
    normalizeServerUrl(target.serverUrl, target.allowHttp),
    target.workspaceId,
    target.workspaceCwd,
  );
  const existing = activeConnections.get(key);
  if (!existing) return false;
  existing.stop.abort(new Error('Agent Host connection stopped.'));
  activeConnections.delete(key);
  return true;
}

// 【補足】接続処理の本体。大まかな流れ:
// 1. 世代ガードと停止シグナルを確認し、URL を正規化（非ループバックの http なら警告を出す）
// 2. プログラムのプローブ → 認証情報の読み込み、無ければ登録（enroll）/ 再参加 / 置き換え
// 3. ハートビート・ターン取得（pickup）・判定ポーリングの各ループを開始し、割り当てられたターンを実行する
// assertOpen() は主要な await の後に呼ばれ、途中で世代が閉じたり停止されたりしたら例外で処理を打ち切る。
async function connectAgentHost(
  options: AgentHostConnectionOptions,
  stop: AbortController,
): Promise<{ recorded: boolean }> {
  const assertOpen = () => {
    options.generationGuard?.assertOpen();
    stop.signal.throwIfAborted();
  };
  assertOpen();
  const serverUrl = normalizeServerUrl(options.serverUrl, options.allowHttp);
  if (
    new URL(serverUrl).protocol === 'http:' &&
    !isLoopbackBind(new URL(serverUrl).hostname)
  ) {
    writeStderrLine(
      'WARNING: Agent Host HTTP demo mode sends credentials, task content and results without encryption. Use only on a trusted network.',
    );
  }
  let probes: HostProgramProbe[] = await getHostProgramProbe().catch(
    (error: unknown) => {
      writeStderrLine(
        `qwen serve: Agent Host program probe failed: ${extractErrorMessage(error)}`,
      );
      return [];
    },
  );
  // The qwen program is this daemon's own bridge, so it is always there; the
  // fallback only keeps enrollment (which needs one program) from failing on
  // a probe error.
  // qwen プログラムはこのデーモン自身のブリッジなので常に存在する。このフォールバックは、プローブの
  // エラーで登録（少なくとも 1 つのプログラムが必要）が失敗しないようにするためだけのもの。
  const providersFor = (current: readonly HostProgramProbe[]): string[] => {
    const ids = availablePrograms(current);
    return ids.length > 0 ? ids : ['qwen'];
  };
  const files = credentialFiles(
    serverUrl,
    options.workspaceId,
    options.workspaceCwd,
  );
  const filePath = files.current;
  const legacyFilePath = files.legacy;
  const savedCurrentCredential = await readCredential(filePath);
  const savedCredential =
    savedCurrentCredential ?? (await readCredential(legacyFilePath));
  let credential = savedCredential;
  const discardRevokedCredential = async (expected: AgentHostCredential) => {
    // Its enrollment secret first, should that have stayed: enrolled again
    // once the credential is gone, it would bring the revoked secret back.
    // 登録シークレットが残っていればそれを先に消す: 認証情報が消えた後に再登録されると、失効した
    // シークレットを復活させてしまうため。
    await clearEnrollmentSecret(files.enrollment, expected.secret, true);
    await removeRevokedCredential(filePath, expected);
    await removeRevokedCredential(legacyFilePath, expected);
  };
  assertOpen();
  const turns = new Map<string, HostTurn>();
  /**
   * `session_send` for remote `qwen` turns. The hidden session outlives a run
   * and its MCP servers are fixed when it is (re)created, so the relay token
   * belongs to the (chat session, agent) binding, like the coordinator's own
   * qwen agents (see qwen-acp.ts); posts go to that binding's current turn.
   *
   * 日本語
   * リモートの `qwen` ターン用の `session_send`。隠しセッションは run より長生きし、その MCP サーバーは
   * セッションの（再）作成時に固定されるので、リレーのトークンはコーディネーター自身の qwen エージェントと同様に
   * （チャットセッション, エージェント）のバインディングに属する（qwen-acp.ts 参照）。投稿はそのバインディングの
   * 現在のターンへ送られる。
   * 【補足】Claude/Codex は run ごとにリレーを開くが（下の runAssignment 内）、qwen はセッション単位で使い回す点が異なる。
   */
  const qwenRelayBindings = new Map<
    string,
    { relay: AgentHostRelayRun; runId?: string }
  >();
  const qwenRelayKey = (assignment: HostTurnAssignment) =>
    `${assignment.sessionId}\0${assignment.agent.agentId}`;
  const qwenSessionSendFor = (
    assignment: HostTurnAssignment,
  ): QwenSessionSendBinding => {
    const key = qwenRelayKey(assignment);
    const relayId = `qs-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
    return {
      // A daemon that cannot offer a relay has no token to lose: report the
      // binding current, or every turn would close and re-resume the hidden
      // session. Only a lost token on a relay-capable daemon is stale.
      // リレーを提供できないデーモンには失うトークンも無い: バインディングを「最新」と報告する。そうしないと
      // 毎ターン隠しセッションを閉じて再開してしまう。古いとみなすのは、リレー可能なデーモンでトークンを
      // 失った場合だけ。
      isCurrent: () => !hasAgentHostRelay() || qwenRelayBindings.has(key),
      rotate: () => {
        qwenRelayBindings.get(key)?.relay.close();
        qwenRelayBindings.delete(key);
        const relay = openAgentHostRelayRun(relayId, (text) => {
          const runId = qwenRelayBindings.get(key)?.runId;
          const current = runId ? turns.get(runId) : undefined;
          // A post outside a turn has nowhere to go: the coordinator only
          // accepts events for a leased run.
          // ターン外の投稿には行き先が無い: コーディネーターはリース中の run のイベントしか受け付けない。
          if (current) pushEvent(current, { type: 'session_send', text });
        });
        if (!relay) return undefined;
        qwenRelayBindings.set(key, { relay, runId: assignment.runId });
        return sessionSendServerFor(relay);
      },
    };
  };
  interface HeartbeatResponse {
    leases?: HostLeaseStatus[];
    decisions?: HostDecision[];
  }
  // 【補足】ハートビート送信。プロトコルバージョン・プログラム一覧・保持中の run（リース）を報告し、
  // 応答でリースの状態と未配送の判定を受け取る。enrollmentToken を付けると、既存の認証情報で再参加
  // （トークンの消費）を行う。
  const sendHeartbeat = async (
    target: AgentHostCredential,
    enrollmentToken?: string,
  ): Promise<HeartbeatResponse> =>
    requestJson<HeartbeatResponse>(hostUrl(target, 'heartbeat'), {
      method: 'POST',
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
      headers: hostHeaders(target),
      body: JSON.stringify({
        workspaceCwd: options.workspaceCwd,
        protocol: HOST_PROTOCOL_VERSION,
        providers: providersFor(probes),
        programs: probes,
        runs: [...turns.values()]
          .filter((turn) => !turn.lost)
          .map((turn) => ({
            runId: turn.assignment.runId,
            attempt: turn.assignment.attempt,
            leaseId: turn.assignment.leaseId,
          })),
        ...(enrollmentToken ? { enrollmentToken } : {}),
      }),
    });
  // 【補足】保存済み認証情報があり、かつトークン付きで参加し直す場合の分岐:
  // - トークン付きハートビートが成功 → この認証情報でトークンを消費した（再参加成功）
  // - 409 REPLACEMENT_REQUIRED → コーディネーターが置き換え（Replace）を求めているので新規登録へ
  // - 401 → トークン無しで再確認。失効なら認証情報を破棄して新規登録へ。認証情報が有効なら、トークンは
  //   既に消費済み。このコマンドの以前の実行が残した登録シークレットがあれば新規登録経路で再送し、
  //   無ければ「トークン無効/期限切れ」とする。
  if (savedCredential && options.enrollmentToken) {
    const tokenHash = enrollmentTokenHash(options.enrollmentToken);
    try {
      await sendHeartbeat(savedCredential, options.enrollmentToken);
      // This credential spent the token: run again, the command goes on.
      // この認証情報がトークンを消費した: コマンドを再実行すれば、そのまま続行できる。
      if (savedCredential.enrollmentTokenHash !== tokenHash) {
        credential = { ...savedCredential, enrollmentTokenHash: tokenHash };
      }
    } catch (error) {
      if (
        (error as { status?: number }).status === 409 &&
        (error as Error).message === AGENT_HOST_REPLACEMENT_REQUIRED
      ) {
        credential = undefined;
      } else {
        if ((error as { status?: number }).status !== 401) throw error;
        try {
          await sendHeartbeat(savedCredential);
        } catch (credentialError) {
          if (!isRevocation(credentialError)) {
            throw credentialError;
          }
          await discardRevokedCredential(savedCredential);
          credential = undefined;
        }
        // The saved credential works, and the token was spent. If this
        // command's first run got this credential and failed after that,
        // run again, it goes on with what it got; its record decides first,
        // so a secret left behind by its enrollment cannot outrank it.
        // 保存済みの認証情報は有効で、トークンは消費済み。このコマンドの最初の実行がこの認証情報を得た後に
        // 失敗したのなら、再実行すれば得たもので続行する。その記録を先に判定するので、その登録が残した
        // シークレットがそれより優先されることはない。
        if (credential && savedCredential.enrollmentTokenHash !== tokenHash) {
          // A Replace this command ran (the secret was sent with this
          // token), whose answer was lost, left a secret of its own: sent
          // again, it is answered as that enrollment. Another command's is
          // not taken, and whatever else this command did (a Replace
          // refused outright did nothing), it did not get this credential.
          // このコマンドが実行した Replace（シークレットはこのトークンと一緒に送られた）の応答が失われ、
          // 独自のシークレットが残っている場合: それを再送すれば、その登録として応答される。別のコマンドの
          // シークレットは使わない。このコマンドが他に何をしたにせよ（即座に拒否された Replace は何もしていない）、
          // この認証情報を得たわけではない。
          const pending = await readEnrollmentSecret(files.enrollment).catch(
            () => undefined,
          );
          if (
            pending === undefined ||
            pending.secret === savedCredential.secret ||
            !pending.tokenHashes.includes(tokenHash)
          ) {
            throw new Error('Invalid or expired Agent Host enrollment token.');
          }
          credential = undefined;
        }
      }
    }
    assertOpen();
  }
  // Whether the credential file records this join's token, so a failed
  // first heartbeat can point at a rerun that goes on with it.
  // 認証情報ファイルがこの参加のトークンを記録しているか。記録していれば、最初のハートビートが失敗しても
  // 「再実行すれば続行できる」と案内できる。
  let recorded = false;
  if (!credential) {
    if (!options.enrollmentToken) {
      throw new Error(
        'No saved Agent Host credential. Set QWEN_AGENT_HOST_ENROLLMENT_TOKEN once.',
      );
    }
    const enrollmentToken = options.enrollmentToken;
    const enroll = async (secret: string, keepOnRefusal = false) => {
      try {
        return await requestJson<{
          host: { id: string };
          secret: string;
        }>(`${serverUrl}/agent-hosts/enroll`, {
          method: 'POST',
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workspaceId: options.workspaceId,
            token: enrollmentToken,
            name: options.name?.trim() || os.hostname(),
            workspaceCwd: options.workspaceCwd,
            providers: providersFor(probes),
            secret,
          }),
        });
      } catch (error) {
        // Refused outright, it enrolled nothing with this secret (a staged
        // replacement under it takes a new one through its capability), and
        // kept it would carry a failed join's identity into the next. A
        // coordinator that could not complete says nothing of that.
        // 即座に拒否された場合、このシークレットでは何も登録されていない（その下で段階的に用意された置き換え（staged
        // replacement）は、自身のケイパビリティ（capability）を通じて新しいシークレットを取る）。残しておくと、失敗した参加の身元を次の参加に持ち込んでしまう。
        // 処理を完了できなかったコーディネーターの応答は、そのことについて何も示さない（なので消さない）。
        if (isEnrollmentRefusal(error) && !keepOnRefusal) {
          await clearEnrollmentSecret(files.enrollment, secret);
        }
        throw error;
      }
    };
    const tokenHash = enrollmentTokenHash(enrollmentToken);
    // Saved first: a save that fails here leaves the token unspent.
    // 先に保存する: ここで保存に失敗しても、トークンは未消費のまま残る。
    let proposed = await enrollmentSecret(
      files.enrollment,
      savedCredential,
      tokenHash,
    );
    assertOpen();
    let enrolled: Awaited<ReturnType<typeof enroll>>;
    try {
      enrolled = await enroll(proposed.secret);
    } catch (error) {
      if (
        (error as { status?: number }).status !== 409 ||
        (error as Error).message !== AGENT_HOST_ALREADY_ENROLLED
      ) {
        throw error;
      }
      // A Replace, and this Host's saved secret already enrolled it (an
      // earlier join whose answer was lost): the Replace takes one of its own.
      // Replace であり、この Host の保存済みシークレットが既にそれを登録していた（応答が失われた以前の参加）:
      // Replace は自分専用のシークレットを使う。
      const earlier = proposed;
      assertOpen();
      proposed = await enrollmentSecret(
        files.enrollment,
        savedCredential,
        tokenHash,
        earlier.secret,
      );
      assertOpen();
      try {
        enrolled = await enroll(proposed.secret, true);
      } catch (retryError) {
        // Refused outright (expired, or its target gone), the Replace did
        // nothing, and the earlier enrollment still needs its secret.
        // 即座に拒否された（期限切れ、または対象が消えた）場合、Replace は何もしておらず、以前の登録には
        // まだそのシークレットが必要なので元に戻す。
        if (isEnrollmentRefusal(retryError)) {
          await swapBackEnrollmentSecret(
            files.enrollment,
            proposed.secret,
            earlier,
          );
        }
        throw retryError;
      }
    }
    assertOpen();
    // An older coordinator ignores the proposed secret and mints its own.
    // 古いコーディネーターは提案したシークレットを無視して自分で発行するので、応答の secret を使う。
    credential = {
      schemaVersion: 1,
      serverUrl,
      workspaceId: options.workspaceId,
      hostId: enrolled.host.id,
      secret: enrolled.secret,
      enrollmentTokenHash: tokenHash,
    };
    await writeCredential(filePath, credential, savedCurrentCredential);
    recorded = true;
    await clearEnrollmentSecret(files.enrollment, proposed.secret);
  } else if (!savedCurrentCredential) {
    await writeCredential(filePath, credential, undefined);
    recorded = true;
  } else if (credential !== savedCurrentCredential) {
    // Only the token it spent changed. A failed save costs only a rerun of
    // this command, refused as it was before.
    // 変わったのは消費したトークンだけ。保存に失敗しても、このコマンドの再実行が以前と同様に拒否されるだけで済む。
    await writeCredential(filePath, credential, savedCurrentCredential, {
      onlyOverSaved: true,
    }).then(
      () => {
        recorded = true;
      },
      (error: unknown) =>
        writeStderrLine(
          `Agent Host credential could not record its enrollment: ${extractErrorMessage(error)}`,
        ),
    );
  } else {
    // The saved credential already records this token.
    // 保存済みの認証情報は既にこのトークンを記録している。
    recorded = true;
  }
  const activeCredential = credential;

  /* -------------------------------------------------------------------- */
  /* Turns                                                                */
  /* -------------------------------------------------------------------- */
  // ターン（Turns）: 実行中ターンの喪失・取消と、権限判定の受け渡し。

  /**
   * Stops a turn this Host may no longer finish: the adapter is cancelled,
   * then the `session_send` relay closes, and no result is posted.
   *
   * 日本語
   * この Host がもう完了できないターンを止める: アダプターをキャンセルし、次に `session_send` リレーを閉じ、
   * 結果は送らない。
   * 【補足】保留中のイベントは捨て、権限待ちの待機者はすべて reject し、判定ポーリングを張り直す。
   */
  const loseTurn = (turn: HostTurn, reason: string, cancelled = false) => {
    if (turn.lost) return;
    turn.lost = true;
    const error = new Error(reason);
    turn.controller.abort(error);
    turn.relay?.close();
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer);
      turn.flushTimer = undefined;
    }
    turn.pending = [];
    for (const waiter of turn.waiters.values()) waiter.reject(error);
    turn.waiters.clear();
    if (cancelled) {
      writeStderrLine(
        `qwen serve: run ${turn.assignment.runId} was stopped on the coordinator.`,
      );
    }
    refreshDecisionPoll();
  };

  const cancelTurn = (turn: HostTurn) =>
    loseTurn(turn, 'The run was cancelled on the coordinator.', true);

  /** Hands decision `key` to the current waiter of `requestId`. （判定 `key` を `requestId` の現在の待機者に渡す） */
  // 【補足】used には直近 MAX_SEEN_PER_AWAITED 件のキーだけを残す（`slice(1 - N)` で末尾 N-1 件 + 新しいキー）。
  const takeDecision = (
    turn: HostTurn,
    requestId: string,
    key: string,
    optionId: string,
  ): boolean => {
    const waiter = turn.waiters.get(requestId);
    if (!waiter) return false;
    turn.waiters.delete(requestId);
    turn.early.delete(requestId);
    turn.used.set(requestId, [
      ...(turn.used.get(requestId) ?? []).slice(1 - MAX_SEEN_PER_AWAITED),
      key,
    ]);
    waiter.resolve(optionId);
    return true;
  };

  /**
   * Applies decisions from any response. Idempotent: a resent decision is
   * taken once, and only by a waiter that has not used it.
   *
   * 日本語
   * どの応答から届いた判定でも適用する。冪等（idempotent）: 再送された判定は 1 回だけ、しかもまだそれを
   * 使っていない待機者にだけ受け取られる。
   * 【補足】待機者がまだいない（アダプターが権限要求を出す前に判定が届いた）場合は early に保持しておく。
   */
  const applyDecisions = (decisions: readonly HostDecision[] = []) => {
    let taken = false;
    for (const decision of decisions) {
      const turn = turns.get(decision.runId);
      if (
        !turn ||
        turn.lost ||
        turn.assignment.attempt !== decision.attempt ||
        turn.resolved.has(decision.requestId)
      ) {
        continue;
      }
      const key = hostDecisionKey(decision);
      if (turn.used.get(decision.requestId)?.includes(key)) continue;
      if (takeDecision(turn, decision.requestId, key, decision.optionId)) {
        taken = true;
        continue;
      }
      turn.early.set(decision.requestId, { key, optionId: decision.optionId });
    }
    if (taken) refreshDecisionPoll();
  };

  /* -------------------------------------------------------------------- */
  /* Decisions long-poll                                                  */
  /* -------------------------------------------------------------------- */
  // 判定のロングポーリング（Decisions long-poll）。

  /** The requests this Host's turns wait on, with the keys each has used. （この Host のターンが待っている権限リクエストと、それぞれが使用済みのキー） */
  const awaitedPermissions = (): HostAwaitedPermission[] => {
    const awaited: HostAwaitedPermission[] = [];
    for (const turn of turns.values()) {
      if (turn.lost) continue;
      for (const requestId of turn.waiters.keys()) {
        awaited.push({
          runId: turn.assignment.runId,
          attempt: turn.assignment.attempt,
          requestId,
          seen: turn.used.get(requestId) ?? [],
        });
      }
    }
    // TODO(multi-agent): past this many open requests the rest wait for the
    // heartbeat; 4 turns rarely hold more than one each.
    // TODO(multi-agent): この件数を超えた分の未解決リクエストはハートビートを待つ。4 ターンがそれぞれ
    // 2 件以上を抱えることはまれ。
    return awaited.slice(0, MAX_AWAITED);
  };

  let decisionPoll: AbortController | undefined;
  /**
   * Keeps exactly one decisions long-poll open while any turn waits on a
   * person, restarted whenever the set of waits changes so the coordinator
   * always matches against the current ones.
   *
   * 日本語
   * いずれかのターンが人の判断を待っている間、判定のロングポーリングをちょうど 1 本だけ開いておく。
   * 待ちの集合が変わるたびに張り直し、コーディネーターが常に現在の待ちと照合するようにする。
   * 【補足】古いポーリングは AbortController で中断する。ループは待ちが無くなるか中断されるまで続き、
   * 失効（revocation）を検知したら認証情報を破棄して接続全体（stop）を止める。
   */
  const refreshDecisionPoll = () => {
    decisionPoll?.abort();
    decisionPoll = undefined;
    if (stop.signal.aborted || awaitedPermissions().length === 0) return;
    const controller = new AbortController();
    decisionPoll = controller;
    const signal = AbortSignal.any([stop.signal, controller.signal]);
    void (async () => {
      while (!signal.aborted) {
        const awaiting = awaitedPermissions();
        if (awaiting.length === 0) break;
        try {
          applyDecisions(
            await pollDecisions(activeCredential, awaiting, signal),
          );
        } catch (error) {
          if (signal.aborted) break;
          if (isRevocation(error)) {
            await discardRevokedCredential(activeCredential).catch(
              () => undefined,
            );
            stop.abort(error);
            break;
          }
          // A coordinator without the decisions route answers 404 for
          // good; the heartbeat still brings decisions, so back off to it.
          // 判定ルートを持たないコーディネーターはずっと 404 を返す。ハートビートでも判定は届くので、
          // その間隔まで待機を延ばす。
          await delay(
            isPermanentRejection(error) ? HEARTBEAT_MS : RETRY_MS,
            undefined,
            { signal },
          ).catch(() => undefined);
        }
      }
      if (decisionPoll === controller) decisionPoll = undefined;
    })();
  };

  /** Posts the next batch (or retries the unacknowledged one). （次のバッチを送る＝未確認のバッチがあればそれを再送する） */
  // 【補足】inflight が無いときだけ連番を進めて新しいバッチを切り出す。送信失敗時は inflight を残し、
  // 同じ連番で再送することで、コーディネーター側で重複を除去できる（少なくとも 1 回配送 + 冪等化）。
  const sendBatch = async (turn: HostTurn): Promise<void> => {
    if (turn.lost || stop.signal.aborted) return;
    if (!turn.inflight) {
      if (turn.pending.length === 0) return;
      turn.sequence += 1;
      turn.inflight = {
        sequence: turn.sequence,
        events: takeBatch(turn.pending),
      };
    }
    const { assignment } = turn;
    const batch: HostTurnEventBatch = {
      sessionId: assignment.sessionId,
      runId: assignment.runId,
      attempt: assignment.attempt,
      leaseId: assignment.leaseId,
      ...turn.inflight,
    };
    try {
      const response = await requestJson<{
        decisions?: HostDecision[];
      }>(hostUrl(activeCredential, 'events'), {
        method: 'POST',
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
        headers: hostHeaders(activeCredential),
        body: JSON.stringify(batch),
      });
      turn.inflight = undefined;
      turn.renewedAt = Date.now();
      applyDecisions(response.decisions);
      if (turn.pending.length > 0) scheduleFlush(turn, 0);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (isCancellation(error)) {
        cancelTurn(turn);
        return;
      }
      if (status === 409 || status === 404 || isRevocation(error)) {
        // The run moved on (re-leased, or this Host was removed).
        // run は先に進んだ（別にリースし直された、またはこの Host が削除された）。
        loseTurn(turn, extractErrorMessage(error));
        return;
      }
      if (isPermanentRejection(error)) {
        // Resending gets the same answer (a batch too large, an event the
        // coordinator does not accept); drop it so the run is not stuck.
        // 再送しても同じ応答になる（バッチが大きすぎる、コーディネーターが受け付けないイベント）ので、
        // run が詰まらないよう、そのバッチは捨てる。
        writeStderrLine(
          `qwen serve: coordinator refused agent events; dropped ${turn.inflight?.events.length ?? 0}: ${extractErrorMessage(error)}`,
        );
        turn.inflight = undefined;
        if (turn.pending.length > 0) scheduleFlush(turn, 0);
        return;
      }
      // Transient: keep the batch and retry it with the same sequence (the
      // coordinator answers `duplicate` if the first one had landed).
      // 一時的な失敗: バッチを保持し、同じ連番で再送する（最初の送信が実は届いていた場合、
      // コーディネーターは `duplicate` と応答する）。
      scheduleFlush(turn, RETRY_MS);
    }
  };

  // 【補足】flush は送信を sendChain に連結して直列化する。scheduleFlush はタイマーで遅延実行し（既に予約済みなら
  // 何もしない）、unref() でこのタイマーがプロセス終了を妨げないようにする。pushEvent はイベントを溜めて
  // フラッシュを予約する。
  const flush = (turn: HostTurn): Promise<void> => {
    turn.sendChain = turn.sendChain.then(() => sendBatch(turn));
    return turn.sendChain;
  };

  const scheduleFlush = (turn: HostTurn, delayMs = EVENT_FLUSH_MS) => {
    if (turn.flushTimer || turn.lost) return;
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined;
      void flush(turn);
    }, delayMs);
    turn.flushTimer.unref?.();
  };

  const pushEvent = (turn: HostTurn, event: AgentAdapterEvent) => {
    if (turn.lost) return;
    if (event.type === 'permission_resolved') {
      turn.resolved.add(event.requestId);
      turn.early.delete(event.requestId);
      // Settled elsewhere (the adapter's own cancel): retire the waiter so the
      // decisions poll stops advertising it. A later awaitPermission for the
      // same id registers a fresh one.
      // 別の場所で決着した（アダプター自身によるキャンセル）: 待機者を退役させ、判定ポーリングがそれを
      // 待ち対象として広告しないようにする。同じ ID で後から awaitPermission が呼ばれれば新しい待機者が登録される。
      const waiter = turn.waiters.get(event.requestId);
      if (waiter) {
        turn.waiters.delete(event.requestId);
        waiter.reject(new Error('Permission resolved elsewhere.'));
        refreshDecisionPoll();
      }
    }
    turn.pending.push(event);
    scheduleFlush(turn);
  };

  // 【補足】アダプターが権限確認を必要としたときに呼ばれ、人の判定（選んだ選択肢 ID）で resolve する Promise を返す。
  // 既に early に判定が届いていれば即座に渡し、無ければ判定ポーリングを張り直して待つ。
  const awaitPermission = (
    turn: HostTurn,
    prompt: SessionAgentPermissionPrompt,
  ): Promise<string> => {
    if (turn.lost) {
      return Promise.reject(new Error('Agent Host lease lost.'));
    }
    const { requestId } = prompt;
    // Waiting again on a request reported resolved makes it live again.
    // 解決済みと報告されたリクエストを再び待つ場合は、それを再度有効にする。
    turn.resolved.delete(requestId);
    // A re-armed wait (the adapter's bridge refused the vote) replaces the
    // previous one; decisions go to the current waiter only.
    // 再提示された待機（アダプターのブリッジが投票を拒否した）は前の待機を置き換える。判定は現在の待機者にだけ渡る。
    const previous = turn.waiters.get(requestId);
    turn.waiters.delete(requestId);
    previous?.reject(new Error('Permission request re-armed.'));
    return new Promise<string>((resolve, reject) => {
      turn.waiters.set(requestId, { resolve, reject });
      const early = turn.early.get(requestId);
      if (
        early &&
        !turn.used.get(requestId)?.includes(early.key) &&
        takeDecision(turn, requestId, early.key, early.optionId)
      ) {
        return;
      }
      turn.early.delete(requestId);
      refreshDecisionPoll();
    });
  };

  /**
   * Drains every queued event; false if the lease or the Host went away. A
   * coordinator that keeps failing is given one lease term, then the result
   * goes out anyway (the heartbeat keeps the lease alive meanwhile).
   *
   * 日本語
   * キューにある全イベントを送り切る。リースまたは Host が失われたら false。失敗し続けるコーディネーターには
   * リース 1 期間分の猶予を与え、その後は結果を送ってしまう（その間ハートビートがリースを維持する）。
   */
  const drain = async (turn: HostTurn): Promise<boolean> => {
    const deadline = Date.now() + TURN_LEASE_MS;
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer);
      turn.flushTimer = undefined;
    }
    while (!turn.lost && !stop.signal.aborted) {
      await flush(turn);
      if (turn.flushTimer) {
        clearTimeout(turn.flushTimer);
        turn.flushTimer = undefined;
      }
      if (!turn.inflight && turn.pending.length === 0) return true;
      // The last batch landed and more is queued: send it right away.
      // 直前のバッチは届き、まだキューに残っている: すぐに送る。
      if (!turn.inflight) continue;
      if (Date.now() - turn.renewedAt >= TURN_LEASE_MS) return false;
      if (Date.now() >= deadline) {
        writeStderrLine(
          'qwen serve: could not deliver all agent events; posting the result.',
        );
        return true;
      }
      await delay(RETRY_MS, undefined, { signal: stop.signal }).catch(
        () => undefined,
      );
    }
    return false;
  };

  // 【補足】ターンの結果をコーディネーターへ送る。成功するまで RETRY_MS 間隔で再試行する（`for (;;)` は無限ループ）。
  // 409（取消済み・古い run）なら破棄、恒久的な 4xx なら結果を「失敗」に書き換えて 1 回だけ送り直し、
  // それも拒否されたら諦める。失効エラーは呼び出し側（pickup ループの catch）へ投げる。
  const returnResult = async (turn: HostTurn, initial: HostTurnResult) => {
    let result = initial;
    for (;;) {
      options.generationGuard?.assertOpen();
      stop.signal.throwIfAborted();
      if (turn.lost) return;
      try {
        await requestJson(hostUrl(activeCredential, 'result'), {
          method: 'POST',
          headers: hostHeaders(activeCredential),
          body: JSON.stringify(result),
          signal: AbortSignal.any([
            stop.signal,
            AbortSignal.timeout(TURN_LEASE_MS),
          ]),
        });
        return;
      } catch (error) {
        stop.signal.throwIfAborted();
        if (isRevocation(error)) throw error;
        const status = (error as { status?: number }).status;
        const message = extractErrorMessage(error);
        if (status === 409) {
          if (isCancellation(error)) {
            writeStderrLine(
              `qwen serve: run ${turn.assignment.runId} was stopped on the coordinator; result discarded.`,
            );
            return;
          }
          writeStderrLine(
            `qwen serve: discarded agent turn result (${message}).`,
          );
          return;
        }
        if (isPermanentRejection(error)) {
          // Retrying would get the same answer. A rejected answer becomes a
          // failure the session can show; a rejected failure is dropped and
          // the lease runs out.
          // 再試行しても同じ応答になる。拒否された「回答」はセッションに表示できる失敗に変換し、拒否された
          // 「失敗」は捨ててリースの期限切れに任せる。
          if (result.result.status === 'failed') {
            writeStderrLine(
              `qwen serve: agent turn result rejected; giving up: ${message}`,
            );
            return;
          }
          result = {
            ...result,
            result: {
              status: 'failed',
              outputText: '',
              error: `The coordinator rejected this result: ${message}`.slice(
                0,
                MAX_RESULT_ERROR,
              ),
              ...(result.result.nativeSessionId
                ? { nativeSessionId: result.result.nativeSessionId }
                : {}),
            },
          };
          continue;
        }
        writeStderrLine(
          `qwen serve: agent turn result upload failed; retrying: ${message}`,
        );
        // The heartbeat keeps renewing this run's lease meanwhile.
        // その間もハートビートがこの run のリースを更新し続ける。
        await delay(RETRY_MS, undefined, { signal: stop.signal });
      }
    }
  };

  // 【補足】割り当てられたターン 1 件を実行する。手順:
  // 1. HostTurn 状態を作って turns に登録し、接続停止（stop）でターンも中断されるようリスナーを付ける
  // 2. qwen ならネイティブセッション ID を決め、リモート用バインディング（remotePersona）を書き込む
  // 3. session_send リレーを用意（qwen はバインディング単位、他は run 単位）
  // 4. getAdapter() で program 用アダプターを取得し runTurn() を実行。イベントは pushEvent、権限は awaitPermission 経由
  // 5. 例外は cancelled / failed の結果に変換。finally でリレー・バインディング・待機者を後始末
  // 6. drain() でイベントを送り切ってから returnResult() で結果を送る
  const runAssignment = async (assignment: HostTurnAssignment) => {
    const turn: HostTurn = {
      assignment,
      controller: new AbortController(),
      lost: false,
      renewedAt: Date.now(),
      sequence: 0,
      pending: [],
      sendChain: Promise.resolve(),
      waiters: new Map(),
      early: new Map(),
      used: new Map(),
      resolved: new Set(),
    };
    turns.set(assignment.runId, turn);
    const stopTurn = () => turn.controller.abort(stop.signal.reason);
    if (stop.signal.aborted) stopTurn();
    else stop.signal.addEventListener('abort', stopTurn, { once: true });
    let relay: AgentHostRelayRun | undefined;
    let remoteQwenBound = false;
    let result: AgentAdapterTurnResult;
    try {
      // Qwen's hidden session id is planned per (agent, chat session), the
      // same id the coordinator would use locally.
      // Qwen の隠しセッション ID は（エージェント, チャットセッション）ごとに決まり、コーディネーターが
      // ローカルで使うのと同じ ID になる。
      const nativeSessionId =
        assignment.nativeSessionId ??
        (assignment.program === 'qwen'
          ? sessionAgentNativeSessionId(
              assignment.agent.agentId,
              assignment.sessionId,
            )
          : undefined);
      // A `qwen` turn runs in a hidden `sourceType: 'agent'` session on this
      // Host's own bridge. The ACP child authorizes that session only through
      // a session-agents binding naming it, and the agent is not in this
      // Host's roster, so write a binding that carries the coordinator's
      // persona (`remotePersona`, see acpAgent session authorization).
      // `qwen` のターンは、この Host 自身のブリッジ上の隠し `sourceType: 'agent'` セッションで動く。ACP 子プロセスは
      // そのセッションを名指しする session-agents バインディングを通じてしか許可せず、そのエージェントはこの Host の
      // 名簿に無いので、コーディネーターのペルソナ（`remotePersona`、acpAgent のセッション認可を参照）を持つ
      // バインディングを書き込む。
      if (assignment.program === 'qwen' && nativeSessionId) {
        await markRemoteQwenTurn(
          options.workspaceCwd,
          assignment,
          nativeSessionId,
        );
        remoteQwenBound = true;
      }
      // qwen: the per-binding relay above, handed to the adapter. Other
      // programs start a process per turn, so a per-run relay fits them.
      // qwen: 上で用意したバインディング単位のリレーをアダプターに渡す。他のプログラムはターンごとにプロセスを
      // 起動するので、run 単位のリレーが合う。
      const qwenSessionSend =
        assignment.program === 'qwen'
          ? qwenSessionSendFor(assignment)
          : undefined;
      if (qwenSessionSend) {
        const binding = qwenRelayBindings.get(qwenRelayKey(assignment));
        if (binding) binding.runId = assignment.runId;
      } else {
        relay = openAgentHostRelayRun(assignment.runId, (text) =>
          pushEvent(turn, { type: 'session_send', text }),
        );
      }
      turn.relay = relay;
      // Cancelled while the binding was being written: never start.
      // バインディングの書き込み中にキャンセルされた: 開始しない。
      if (turn.lost) relay?.close();
      turn.controller.signal.throwIfAborted();
      const sessionSendServer = sessionSendServerFor(relay);
      const adapter = getAdapter(assignment.program, {
        workspaceCwd: options.workspaceCwd,
        bridge: options.bridge,
        agentId: assignment.agent.agentId,
        ...(qwenSessionSend ? { sessionSend: qwenSessionSend } : {}),
      });
      result = await adapter.runTurn({
        prompt: assignment.prompt,
        ...(assignment.freshPrompt !== undefined
          ? { freshPrompt: assignment.freshPrompt }
          : {}),
        ...(assignment.agent.instructions
          ? { instructions: assignment.agent.instructions }
          : {}),
        ...(assignment.agent.model ? { model: assignment.agent.model } : {}),
        ...(nativeSessionId ? { nativeSessionId } : {}),
        cwd: options.workspaceCwd,
        ...(sessionSendServer ? { sessionSendServer } : {}),
        signal: turn.controller.signal,
        onEvent: (event) => pushEvent(turn, event),
        awaitPermission: (prompt) => awaitPermission(turn, prompt),
      });
    } catch (error) {
      result = {
        status: turn.controller.signal.aborted ? 'cancelled' : 'failed',
        outputText: '',
        error: extractErrorMessage(error),
      };
    } finally {
      stop.signal.removeEventListener('abort', stopTurn);
      relay?.close();
      if (remoteQwenBound) {
        await settleRemoteQwenTurn(options.workspaceCwd, assignment).catch(
          (error: unknown) =>
            writeStderrLine(
              `qwen serve: could not settle remote agent binding for run ${assignment.runId}: ${extractErrorMessage(error)}`,
            ),
        );
      }
      for (const waiter of turn.waiters.values()) {
        waiter.reject(new Error('Agent turn ended.'));
      }
      turn.waiters.clear();
      refreshDecisionPoll();
    }
    try {
      // Events (a `session_send` above all) must land before the result:
      // once the run is finished the coordinator refuses them.
      // イベント（とりわけ `session_send`）は結果より先に届いていなければならない: run が完了すると
      // コーディネーターはイベントを拒否するため。
      if (!(await drain(turn))) return;
      await returnResult(turn, {
        sessionId: assignment.sessionId,
        runId: assignment.runId,
        attempt: assignment.attempt,
        leaseId: assignment.leaseId,
        result: boundResult(result),
      });
    } finally {
      turns.delete(assignment.runId);
      refreshDecisionPoll();
    }
  };

  /* -------------------------------------------------------------------- */
  /* Heartbeat and pickup                                                  */
  /* -------------------------------------------------------------------- */
  // ハートビートとターン取得（Heartbeat and pickup）。

  // 【補足】offline は「直前のハートビートが失敗した」状態。失敗ログを連続して出さず、復帰時に 1 回だけ
  // 「reconnected」を出すために使う。heartbeat() はリースの状態（取消・更新・拒否）を各ターンに反映し、
  // 届いた判定を適用する。失敗時は失効や世代終了なら接続を止め、リース期間を超えたターンを喪失扱いにする。
  let offline = false;
  const heartbeat = async (): Promise<boolean> => {
    try {
      assertOpen();
      // Cached by the probe (60 s); a CLI installed later shows up here.
      // プローブ側で 60 秒キャッシュされる。後からインストールされた CLI もここで反映される。
      probes = await getHostProgramProbe().catch(() => probes);
      const response = await sendHeartbeat(activeCredential);
      const now = Date.now();
      for (const lease of response.leases ?? []) {
        const turn = turns.get(lease.runId);
        if (!turn) continue;
        if (lease.cancelled === true) cancelTurn(turn);
        else if (lease.ok) turn.renewedAt = now;
        else loseTurn(turn, 'The coordinator refused this run lease.');
      }
      applyDecisions(response.decisions);
      if (offline) {
        writeStderrLine(
          `qwen serve: Agent Host ${activeCredential.hostId} reconnected.`,
        );
      }
      offline = false;
      return true;
    } catch (error) {
      // Only the route's own credential rejection is a revocation; a bare
      // 401 also comes from the coordinator's bearer gate while the runtime
      // is still starting (or when collaboration is off), and deleting the
      // credential then strands the Host until someone re-joins it by hand.
      // ルート自身による認証情報の拒否だけが失効。単なる 401 は、ランタイムの起動途中（またはコラボレーションが
      // オフのとき）のコーディネーターの Bearer ゲートからも返され、そこで認証情報を削除すると、誰かが手作業で
      // 再参加させるまで Host が取り残される。
      if (isRevocation(error)) {
        await discardRevokedCredential(activeCredential).catch(() => undefined);
        stop.abort(error);
      }
      if (options.generationGuard?.closed) {
        stop.abort(error);
      }
      // A lease nobody renewed for a full term is gone on the coordinator.
      // 丸々 1 期間更新されなかったリースは、コーディネーター上では既に消えている。
      const now = Date.now();
      for (const turn of turns.values()) {
        if (now - turn.renewedAt >= TURN_LEASE_MS) {
          loseTurn(turn, 'Lost contact with the coordinator.');
        }
      }
      if (stop.signal.aborted) return false;
      if (!offline) {
        writeStderrLine(
          `qwen serve: Agent Host heartbeat failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      offline = true;
      return false;
    }
  };

  if (!(await heartbeat())) {
    stop.signal.throwIfAborted();
    // The same join again goes on with the credential only if it records
    // this token; a re-join whose record write failed has no such rerun,
    // so the advice must not send the operator into a refused one.
    // 同じ参加をもう一度行ってその認証情報で続行できるのは、認証情報がこのトークンを記録している場合だけ。
    // 記録の書き込みに失敗した再参加にはそのような再実行が無いので、拒否される再実行へ運用者を誘導してはならない。
    throw new Error(
      `Agent Host could not confirm its connection to the coordinator. Check the callback URL and saved credential${
        options.enrollmentToken && recorded
          ? ', then join again with the same token'
          : ''
      }.`,
    );
  }
  const timer = setInterval(() => void heartbeat(), HEARTBEAT_MS);
  timer.unref?.();
  writeStderrLine(
    `qwen serve: connected as Agent Host ${activeCredential.hostId} for ${options.workspaceId}.`,
  );

  // 【補足】ターン取得ループ（バックグラウンドで実行、connectAgentHost 自体は接続確認後すぐ return する）。
  // 実行中のターンが MAX_CONCURRENT_HOST_TURNS 件に達したら Promise.race でどれかの完了を待つ（同時実行数の制限）。
  // pickup() で割り当てを受け取り、runAssignment() を待たずに開始して running に追加する。
  // ループ終了時（finally）はハートビートタイマー停止、qwen リレーのクローズ、stop の発火、activeConnections からの
  // 自エントリ削除を行う。
  void (async () => {
    const running = new Set<Promise<void>>();
    try {
      for (;;) {
        assertOpen();
        while (running.size >= MAX_CONCURRENT_HOST_TURNS) {
          await Promise.race(running);
          assertOpen();
        }
        try {
          const assignment = await pickup(
            activeCredential,
            undefined,
            stop.signal,
          );
          assertOpen();
          if (!assignment) continue;
          if (assignment.protocol !== HOST_PROTOCOL_VERSION) {
            // A v1 coordinator hands out thread runs this Host no longer
            // executes; the run's lease lapses there.
            // v1 のコーディネーターは、この Host がもう実行しないスレッド run を割り当ててくる。その run の
            // リースはコーディネーター側で期限切れになる。
            writeStderrLine(
              'qwen serve: the coordinator speaks an older Agent Host protocol; upgrade it to run agents on this Host.',
            );
            await delay(25_000, undefined, { signal: stop.signal });
            continue;
          }
          writeStderrLine(
            `qwen serve: Agent Host ${activeCredential.hostId} running ${assignment.agent.name} (${assignment.program}).`,
          );
          const task: Promise<void> = runAssignment(assignment)
            .catch(async (error: unknown) => {
              if (isRevocation(error)) {
                await discardRevokedCredential(activeCredential).catch(
                  () => undefined,
                );
                stop.abort(error);
                return;
              }
              if (!stop.signal.aborted) {
                writeStderrLine(
                  `qwen serve: agent turn failed: ${extractErrorMessage(error)}`,
                );
              }
            })
            .finally(() => {
              running.delete(task);
            });
          running.add(task);
        } catch (error) {
          if (isRevocation(error)) {
            await discardRevokedCredential(activeCredential).catch(
              () => undefined,
            );
            stop.abort(error);
            return;
          }
          if (options.generationGuard?.closed || stop.signal.aborted) {
            return;
          }
          writeStderrLine(
            `qwen serve: Agent Host pickup failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          await delay(RETRY_MS);
        }
      }
    } catch (error) {
      if (!options.generationGuard?.closed && !stop.signal.aborted) {
        writeStderrLine(
          `qwen serve: Agent Host connection stopped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      clearInterval(timer);
      // A binding relay outlives its runs, not the connection. `close` is
      // identity-guarded, so a later connection's relay for the same
      // binding is left alone.
      // バインディングのリレーは run より長生きするが、接続よりは長生きしない。`close` は同一性チェック付きなので、
      // 同じバインディングに対する後続接続のリレーは影響を受けない。
      for (const binding of qwenRelayBindings.values()) binding.relay.close();
      qwenRelayBindings.clear();
      // Turns stop with the connection (their listeners abort on `stop`).
      // ターンは接続と一緒に止まる（各ターンのリスナーが `stop` で中断する）。
      if (!stop.signal.aborted) {
        stop.abort(new Error('Agent Host connection stopped.'));
      }
      const key = connectionKey(
        serverUrl,
        options.workspaceId,
        options.workspaceCwd,
      );
      const active = activeConnections.get(key);
      if (
        active?.bridge === options.bridge &&
        active.generationGuard === options.generationGuard &&
        active.stop === stop
      ) {
        activeConnections.delete(key);
      }
    }
  })();
  return { recorded };
}

/**
 * Bind a coordinator's `qwen` turn to this Host's hidden agent session (see
 * `SessionAgentBinding.remotePersona`). The run entry has no lease: from this
 * daemon's point of view the turn executes locally.
 *
 * 日本語
 * コーディネーターの `qwen` ターンを、この Host の隠しエージェントセッションに結び付ける
 * （`SessionAgentBinding.remotePersona` 参照）。run エントリはリースを持たない: このデーモンから見れば、
 * そのターンはローカルで実行される。
 * 【補足】packages/core の binding-store.ts（updateSessionAgents）でセッションの agents ファイルを更新し、
 * 同じ runId の古いエントリを除いてから status 'running' の run を追加する。
 */
async function markRemoteQwenTurn(
  workspaceCwd: string,
  assignment: HostTurnAssignment,
  nativeSessionId: string,
): Promise<void> {
  const agentId = assignment.agent.agentId;
  await updateSessionAgents(workspaceCwd, assignment.sessionId, (file) => {
    file.bindings[agentId] = {
      ...file.bindings[agentId],
      agentId,
      nativeSessionId,
      remotePersona: {
        name: assignment.agent.name,
        ...(assignment.agent.instructions
          ? { instructions: assignment.agent.instructions }
          : {}),
        ...(assignment.agent.model ? { model: assignment.agent.model } : {}),
      },
    };
    file.runs = file.runs.filter((run) => run.id !== assignment.runId);
    file.runs.push({
      id: assignment.runId,
      agentId,
      status: 'running',
      triggerRecordIds: [],
      chainDepth: 0,
      createdAt: Date.now(),
      startedAt: Date.now(),
      attempts: assignment.attempt,
    });
  });
}

// 【補足】ターン終了時に、markRemoteQwenTurn で追加した run がまだ running なら completed にして終了時刻を記録する。
async function settleRemoteQwenTurn(
  workspaceCwd: string,
  assignment: HostTurnAssignment,
): Promise<void> {
  await updateSessionAgents(workspaceCwd, assignment.sessionId, (file) => {
    for (const run of file.runs) {
      if (run.id === assignment.runId && run.status === 'running') {
        run.status = 'completed';
        run.endedAt = Date.now();
      }
    }
  });
}

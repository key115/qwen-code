/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed（管理された実行エンジン）が所有するセッションのトランスクリプトを、
// Legacy（従来の）経路が誤って実行・フォーク・記録・リネームしないこと（拒否＝refusal）を検証する結合テスト。
// 背景: 同じ <sessionId>.jsonl を 2 つのエンジンが扱えると、Legacy が書いたレコードを Managed が
// 「取り込めない履歴」として拒否するなど、セッションが壊れる。そこで所有者レコード
// （session_execution_engine）や Managed ヘッダー（managed_session_header_v1）を「証拠」として判定する。
// 主な対象:
//   - SessionService.assertLegacySessionExecution / forkSession / renameSession（sessionService.ts）
//   - ChatRecordingService.recordExecutionEngine（chatRecordingService.ts）
//   - sessionStorageUtils.ts の isManagedExecutionTranscriptSync / isManagedOwnerRecord /
//     isManagedSessionTranscriptSync（同期の簡易判定）
//   - session-transcript-reader.ts の readSessionTranscriptSnapshot（本格的な所有者判定）
// 後半では「簡易判定」と「本格的な所有者リーダー」の判断が食い違わないことを表形式で確認する。
import { LocalJsonlManagedSessionJournalStore } from '../managed-runtime/local-jsonl-managed-session-journal-store.js';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { LocalManagedSessionAuthority } from '../managed-runtime/managed-session-authority.js';
import { ChatRecordingService } from './chatRecordingService.js';
import { SessionExecutionEngineError } from './session-execution-engine.js';
import { readSessionTranscriptSnapshot } from './session-transcript-reader.js';
import { SessionWriterLease } from './session-writer-lease.js';
import {
  isManagedExecutionTranscriptSync,
  isManagedOwnerRecord,
  isManagedSessionTranscriptSync,
} from '../utils/sessionStorageUtils.js';

// 【補足】テスト対象のセッション ID と、フォーク先として使うセッション ID（どちらも UUID 形式）。
const SESSION_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const FORK_ID = '650e8400-e29b-41d4-a716-446655440000';

let root: string;
let projectDir: string;
let config: Config;

// 【補足】各テストで一時ディレクトリ配下にプロジェクトとランタイムディレクトリを用意し、
// 実物の Config（設定とサービス群の入口）を生成する。Storage.setRuntimeBaseDir() で
// セッション保存先をユーザーのホームではなく一時ディレクトリへ向ける（実環境を汚さないため）。
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-legacy-refusal-'));
  projectDir = path.join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  Storage.setRuntimeBaseDir(runtimeDir());
  config = new Config({
    sessionId: SESSION_ID,
    cwd: projectDir,
    targetDir: projectDir,
    debugMode: false,
    model: 'test-model',
    chatRecording: true,
    usageStatisticsEnabled: false,
    overrideExtensions: [],
  });
});

// 【補足】グローバルな保存先設定を null に戻し、他のテストファイルへ影響しないようにする。
afterEach(async () => {
  Storage.setRuntimeBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

function runtimeDir(): string {
  return path.join(root, 'runtime');
}

// 【補足】トランスクリプト 1 行分のレコードを作るヘルパー。uuid は毎回ランダムに生成する。
function line(fields: Record<string, unknown>): string {
  return JSON.stringify({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: new Date().toISOString(),
    cwd: projectDir,
    version: 'test',
    ...fields,
  });
}

// 【補足】所有者レコード（どのエンジンのセッションかを示すシステムレコード）を作る。
// 引数型 'legacy' | 'managed' はリテラル型のユニオン（Java の enum に近い制約）。
function owner(engine: 'legacy' | 'managed'): string {
  return line({
    type: 'system',
    subtype: 'session_execution_engine',
    systemPayload: { version: 1, engine },
  });
}

function userMessage(text: string): string {
  return line({ type: 'user', message: { role: 'user', parts: [{ text }] } });
}

// 【補足】Managed セッション作成時に必要な永続リソース参照（定義・ルートスナップショット）のダミー。
// digest は SHA-256 風の 64 文字。
function durableRef(kind: string) {
  return {
    resourceId: kind,
    kind,
    schemaVersion: 1,
    byteLength: 4,
    digest: 'b'.repeat(64),
  };
}

// 【補足】SessionService が使う正規のトランスクリプトパスに内容を書き込み、そのパスを返す。
async function writeTranscript(content: string): Promise<string> {
  const transcriptPath = config
    .getSessionService()
    .getSessionTranscriptPath(SESSION_ID);
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  await writeFile(transcriptPath, content);
  return transcriptPath;
}

// 【補足】Legacy 経路が Managed 所有のトランスクリプトを拒否することの検証グループ。
describe('Legacy refusal of Managed-owned transcripts', () => {
  // 【補足】Managed である証拠が「所有者レコードだけ」（Managed ヘッダーなし）でも、
  // 実行・フォーク・エンジン記録・リネーム（2 種）をすべて拒否し、
  // フォーク先ファイルも作られず、元のファイル内容が 1 バイトも変わらないことを確認する。
  it('refuses to execute, fork, record or rename a transcript whose only Managed evidence is its owner record', async () => {
    const transcriptPath = await writeTranscript(
      `${owner('managed')}\n${userMessage('hello')}\n`,
    );
    const before = await readFile(transcriptPath, 'utf8');
    const service = config.getSessionService();

    // Not a Managed Session log, so format-specific paths keep treating it as
    // an ordinary transcript; only its owner makes it Managed.
    // 日本語
    // Managed Session のログ形式ではないので、形式固有の経路は通常のトランスクリプトとして扱い続ける。
    // これを Managed にしているのは所有者レコードだけ。
    expect(isManagedSessionTranscriptSync(transcriptPath)).toBe(false);
    expect(isManagedExecutionTranscriptSync(transcriptPath)).toBe(true);

    expect(() => service.assertLegacySessionExecution(SESSION_ID)).toThrow(
      SessionExecutionEngineError,
    );
    expect(() => service.assertLegacySessionExecution(SESSION_ID)).toThrow(
      'belongs to managed, cannot execute with legacy',
    );

    await expect(service.forkSession(SESSION_ID, FORK_ID)).rejects.toThrow(
      'belongs to managed, cannot fork with the legacy session service',
    );
    await expect(
      stat(path.join(path.dirname(transcriptPath), `${FORK_ID}.jsonl`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const recorder = new ChatRecordingService(config, undefined, false);
    await expect(recorder.recordExecutionEngine('legacy')).rejects.toThrow(
      'belongs to managed, cannot record with legacy',
    );

    await expect(
      service.renameSession(SESSION_ID, 'renamed on Legacy'),
    ).rejects.toThrow(
      'belongs to managed, rename must go through its session authority',
    );
    await expect(
      service.renameSessionForLifecycle(
        SESSION_ID,
        'renamed on Legacy',
        'manual',
        'active',
      ),
    ).rejects.toThrow(
      'belongs to managed, rename must go through its session authority',
    );

    expect(await readFile(transcriptPath, 'utf8')).toBe(before);
  });

  // 【補足】アーカイブ済み（archive/ 配下）のトランスクリプトでも同様にリネームを拒否し、内容を変えないこと。
  it('refuses to rename an archived transcript whose only Managed evidence is its owner record', async () => {
    const archivedPath = path.join(
      path.dirname(
        config.getSessionService().getSessionTranscriptPath(SESSION_ID),
      ),
      'archive',
      `${SESSION_ID}.jsonl`,
    );
    await mkdir(path.dirname(archivedPath), { recursive: true });
    await writeFile(archivedPath, `${owner('managed')}\n`);
    const before = await readFile(archivedPath, 'utf8');

    await expect(
      config
        .getSessionService()
        .renameSession(SESSION_ID, 'renamed on Legacy', 'manual', 'archived'),
    ).rejects.toThrow(SessionExecutionEngineError);
    expect(await readFile(archivedPath, 'utf8')).toBe(before);
  });

  it('keeps a legacy transcript whose glued tail merely carries marker text on the legacy paths', async () => {
    // A torn append can glue unparseable marker-looking text onto a valid
    // line; the marker is quoted evidence, not a Managed header record.
    // 日本語
    // 途中で切れた追記（torn append）によって、マーカーのように見える解析不能なテキストが正しい行に
    // くっつくことがある。そのマーカーは文字列として引用されているだけで、Managed のヘッダーレコードではない。
    // 【補足】文字列の部分一致で誤判定すると、正常な Legacy セッションが使えなくなるため、その防止を確認する。
    const transcriptPath = await writeTranscript(
      `${owner('legacy')}\n${userMessage('hello')} and the raw bytes "subtype":"managed_session_header_v1" landed here\n`,
    );

    expect(isManagedSessionTranscriptSync(transcriptPath)).toBe(false);
    expect(isManagedExecutionTranscriptSync(transcriptPath)).toBe(false);
    expect(() =>
      config.getSessionService().assertLegacySessionExecution(SESSION_ID),
    ).not.toThrow();
    await expect(
      config.getSessionService().renameSession(SESSION_ID, 'renamed on Legacy'),
    ).resolves.toBe(true);
  });

  // 【補足】subtype が JSON のエスケープ（_ = '_'）で書かれていても、
  // 解析後の値で判定して Managed ヘッダーとして検出できることを確認する。
  it('detects a Managed header whose subtype is written with JSON escapes', async () => {
    const header = line({
      type: 'system',
      subtype: 'managed_session_header_v1',
      managedSession: { engine: 'managed' },
    }).replace(
      '"managed_session_header_v1"',
      '"managed\\u005fsession\\u005fheader\\u005fv1"',
    );
    const transcriptPath = await writeTranscript(
      `${owner('managed')}\n${header}\n`,
    );

    expect(isManagedSessionTranscriptSync(transcriptPath)).toBe(true);
  });

  it('keeps a Managed create that stopped before its header completable', async () => {
    // What a Managed create leaves when it stops between its owner record and
    // its header.
    // 日本語
    // Managed のセッション作成が、所有者レコードを書いた後・ヘッダーを書く前に停止した場合に残る状態。
    const transcriptPath = await writeTranscript(`${owner('managed')}\n`);

    await expect(
      config.getSessionService().renameSession(SESSION_ID, 'renamed on Legacy'),
    ).rejects.toThrow(SessionExecutionEngineError);

    // A Legacy record after the owner would make the next Managed open refuse
    // the transcript as history it cannot import.
    // 日本語
    // 所有者レコードの後に Legacy のレコードが書かれると、次に Managed が開くときに
    // 取り込めない履歴としてトランスクリプトを拒否してしまう。
    // 【補足】そこで Legacy のリネームは拒否し、ファイルを「Managed が作成を完了できる状態」のまま保つ。
    // 後半では実際に SessionWriterLease（書き込み権のリース＝排他ロック）を取得し、
    // LocalManagedSessionAuthority.open() で作成を再開してヘッダーが書けることを確認する。
    // try/finally でリースを必ず解放する（Java の try-finally と同じ）。
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: runtimeDir(),
      sessionId: SESSION_ID,
      transcriptPath,
    });
    try {
      const sessionKey = {
        tenantId: 'local',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      };
      const authority = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: projectDir,
        version: 'test',
        create: {
          definitionRef: durableRef('managed-definition'),
          rootSnapshotRef: durableRef('managed-root'),
          createdBy: 'test',
        },
      });
      expect(authority.sessionHeader.engine).toBe('managed');
    } finally {
      await lease.release();
    }
    expect(isManagedSessionTranscriptSync(transcriptPath)).toBe(true);
  });

  // 【補足】所有者レコードが無く Managed Session ヘッダーだけがある場合も、Legacy 実行は拒否される。
  it('still refuses a transcript that carries only the Managed Session header', async () => {
    const transcriptPath = await writeTranscript(
      `${line({
        type: 'system',
        subtype: 'managed_session_header_v1',
        managedSession: { engine: 'managed' },
      })}\n`,
    );

    expect(isManagedExecutionTranscriptSync(transcriptPath)).toBe(true);
    expect(() =>
      config.getSessionService().assertLegacySessionExecution(SESSION_ID),
    ).toThrow('belongs to managed, cannot execute with legacy');
  });

  // 【補足】Managed の証拠とみなしてはいけない（Legacy で実行・リネームを続けてよい）ケースの一覧:
  //   Legacy の所有者 / 所有者なし / 途中で切れた行 / 途中で切れた所有者レコード /
  //   本文中に引用された所有者レコード / 別 subtype のシステムレコード / system 以外の type のレコード。
  // どれも文字列としては 'managed' を含むが、正しく解析された所有者レコードではない点が共通。
  it.each([
    ['a Legacy owner', () => `${owner('legacy')}\n${userMessage('hello')}\n`],
    ['no owner record', () => `${userMessage('hello')}\n`],
    [
      'a line that does not parse whole',
      () => `${userMessage('hello')}\n{"type":"assistant","mess`,
    ],
    [
      'an owner record that does not parse whole',
      // Cut just before its closing braces, so the line still names the
      // Managed engine.
      // 日本語
      // 閉じ波括弧の直前で切っているので、この行はまだ Managed エンジンの名前を含んでいる。
      () => `${userMessage('hello')}\n${owner('managed').slice(0, -2)}`,
    ],
    [
      'an owner record quoted in message text',
      () =>
        `${userMessage(owner('managed'))}\n${userMessage('"engine":"managed"')}\n`,
    ],
    [
      'a system record of another subtype that mentions the owner',
      () =>
        `${line({
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            engine: 'managed',
            args: 'session_execution_engine',
          },
        })}\n`,
    ],
    [
      'an owner-shaped record that is not a system record',
      () =>
        `${line({
          type: 'user',
          subtype: 'session_execution_engine',
          systemPayload: { version: 1, engine: 'managed' },
        })}\n${userMessage('hello')}\n`,
    ],
  ])(
    'keeps executing and renaming a transcript with %s on Legacy',
    async (_name, content) => {
      const transcriptPath = await writeTranscript(content());
      const service = config.getSessionService();

      expect(isManagedExecutionTranscriptSync(transcriptPath)).toBe(false);
      expect(() =>
        service.assertLegacySessionExecution(SESSION_ID),
      ).not.toThrow();
      await expect(
        service.renameSession(SESSION_ID, 'renamed on Legacy'),
      ).resolves.toBe(true);
    },
  );

  // 【補足】Legacy 所有のトランスクリプトは通常どおりフォークできる（拒否が過剰に効かないこと）。
  it('forks a Legacy-owned transcript', async () => {
    await writeTranscript(`${owner('legacy')}\n${userMessage('hello')}\n`);

    await expect(
      config.getSessionService().forkSession(SESSION_ID, FORK_ID),
    ).resolves.toMatchObject({ copiedCount: expect.any(Number) });
  });
});

// 【補足】Legacy 側の簡易判定（isManagedOwnerRecord / isManagedExecutionTranscriptSync）と、
// 本格的な所有者リーダー（readSessionTranscriptSnapshot の executionEngine）が一致することの検証グループ。
describe('Managed owner evidence', () => {
  // 【補足】所有者レコード型の JSON オブジェクトを作るヘルパー（fields で type や systemPayload を上書き）。
  const ownerRecord = (fields: Record<string, unknown>) =>
    JSON.parse(
      line({ type: 'system', subtype: 'session_execution_engine', ...fields }),
    ) as Record<string, unknown>;

  // The owner reader decides which engine may open a session; the evidence
  // decides what Legacy refuses. Within the head window, a record the reader
  // verifies as Managed must be evidence, and evidence the reader rejects must
  // leave the owner unavailable, never Legacy.
  // 日本語
  // 所有者リーダーはどのエンジンがセッションを開いてよいかを決め、証拠は Legacy が何を拒否するかを決める。
  // 先頭ウィンドウ内では、リーダーが Managed と検証したレコードは必ず証拠でなければならず、
  // リーダーが拒否する証拠は所有者を unavailable にすべきで、決して Legacy にしてはならない。
  // 【補足】表の各行は [説明, レコードの上書き内容, Legacy 側で証拠とみなすか, リーダーの判定結果]。
  // 例: version の無い Managed 所有者は「証拠あり（Legacy は拒否）」かつ「リーダーは unavailable」で、
  // どちらのエンジンでも開けない安全側の状態になる。it.each<[...]> の型引数はタプル型で各列の型を指定している。
  it.each<[string, Record<string, unknown>, boolean, string]>([
    [
      'the owner record a Managed create writes',
      { systemPayload: { version: 1, engine: 'managed' } },
      true,
      'managed',
    ],
    [
      'a Managed owner without a version',
      { systemPayload: { engine: 'managed' } },
      true,
      'unavailable',
    ],
    [
      'a Managed owner of another version',
      { systemPayload: { version: 2, engine: 'managed' } },
      true,
      'unavailable',
    ],
    [
      'a Legacy owner',
      { systemPayload: { version: 1, engine: 'legacy' } },
      false,
      'legacy',
    ],
    [
      'an owner-shaped record that is not a system record',
      {
        type: 'user',
        systemPayload: { version: 1, engine: 'managed' },
      },
      false,
      'unavailable',
    ],
    [
      'an owner record without a payload',
      { engine: 'managed' },
      false,
      'unavailable',
    ],
  ])(
    'agrees with the owner reader on %s',
    async (_name, fields, evidence, readOwner) => {
      // Built here, after beforeEach, so the record carries the project
      // directory as a real one does.
      // 日本語
      // beforeEach の後であるここで作ることで、実際のレコードと同様にプロジェクトディレクトリを含める。
      const record = ownerRecord(fields);
      expect(isManagedOwnerRecord(record)).toBe(evidence);

      const transcriptPath = await writeTranscript(
        `${JSON.stringify(record)}\n${userMessage('hello')}\n`,
      );
      expect(isManagedExecutionTranscriptSync(transcriptPath)).toBe(evidence);
      const snapshot = await readSessionTranscriptSnapshot(
        transcriptPath,
        SESSION_ID,
      );
      const state = snapshot!.executionEngine;
      // 【補足】`snapshot!` の `!` は非 null アサーション（null でないとコンパイラに伝える。実行時チェックはしない）。
      // verified なら engine 名、そうでなければ status（'unavailable'）を期待値と比較する。
      expect(state.status === 'verified' ? state.engine : state.status).toBe(
        readOwner,
      );
    },
  );

  // The owner reader parses each line tolerantly: objects written back to back
  // on one line count separately, a leading byte-order mark is skipped, and
  // JSON escapes decode. Legacy reads the head lines the same way.
  // 日本語
  // 所有者リーダーは各行を寛容に解析する。1 行に連続して書かれたオブジェクトはそれぞれ数え、
  // 先頭のバイトオーダーマーク（BOM）は読み飛ばし、JSON エスケープはデコードする。
  // Legacy も先頭行を同じ方法で読む。
  // 【補足】表の各行は「Managed 所有者レコードの配置パターン」を作る関数。どの配置でも
  // リーダーは managed と判定し、Legacy 側は実行もリネームも拒否することを確認する。
  it.each<[string, (ownerLine: string) => string]>([
    [
      'on a line of its own',
      (ownerLine) => `${ownerLine}\n${userMessage('hello')}\n`,
    ],
    [
      'followed by another record on its line',
      (ownerLine) => `${ownerLine}${userMessage('hello')}\n`,
    ],
    [
      'preceded by another record on its line',
      (ownerLine) => `${userMessage('hello')}${ownerLine}\n`,
    ],
    [
      'on a later head line',
      (ownerLine) => `${userMessage('hello')}\n${ownerLine}\n`,
    ],
    [
      'after a byte-order mark',
      (ownerLine) => `\uFEFF${ownerLine}\n${userMessage('hello')}\n`,
    ],
    [
      'whose subtype is written with JSON escapes',
      (ownerLine) =>
        `${ownerLine.replace(
          '"session_execution_engine"',
          '"session\\u005fexecution\\u005fengine"',
        )}\n${userMessage('hello')}\n`,
    ],
  ])(
    'agrees with the owner reader on a Managed owner record %s',
    async (_name, layout) => {
      const transcriptPath = await writeTranscript(layout(owner('managed')));
      const snapshot = await readSessionTranscriptSnapshot(
        transcriptPath,
        SESSION_ID,
      );
      expect(snapshot!.executionEngine).toMatchObject({
        status: 'verified',
        engine: 'managed',
      });

      expect(isManagedExecutionTranscriptSync(transcriptPath)).toBe(true);
      expect(() =>
        config.getSessionService().assertLegacySessionExecution(SESSION_ID),
      ).toThrow(SessionExecutionEngineError);
      await expect(
        config
          .getSessionService()
          .renameSession(SESSION_ID, 'renamed on Legacy'),
      ).rejects.toThrow(SessionExecutionEngineError);
    },
  );
});

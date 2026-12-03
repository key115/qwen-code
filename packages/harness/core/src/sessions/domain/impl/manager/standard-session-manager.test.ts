/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: StandardSessionManager（standard-session-manager.ts）の結合テスト。
// StandardSessionManager は SessionManager インターフェースの既定実装で、ディスク上の
// セッション記録ファイル（<sessionId>.jsonl。1 行 1 JSON の JSON Lines 形式）を
// FileSystemSessionReader で読み、SessionTranscriptStore で追記する。
// 一覧（list / listAll）、読み込み（loadLatest / loadById / loadByIndex / loadByIdOrIndex / loadByStamp）、
// 削除（delete）、名前変更（rename）、複製（fork）、新規作成（create）、メタデータ取得（info）を検証する。
// モックは使わず、os.tmpdir() に一時ディレクトリを作って本物のファイル入出力で動かすのが特徴。
// 生成は factory/session-manager-factory.ts 経由で行われ、CLI の /resume 等のセッション操作の土台になる【推測】。
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import * as os from 'node:os';
import { StandardSessionManager } from './standard-session-manager.js';
import { FileSystemSessionReader } from '../../../infra/reader/file-system-reader.js';
import { SessionError } from '../../interface/exception/session-error.js';
import { createSessionTranscriptStore } from '../../../factory/session-transcript-store-factory.js';
import {
  resetConfigHomeDirCache,
  setConfigHomeDir,
} from '../../../config/sessions-config.js';

// 【補足】テスト用ヘルパー: オブジェクト配列を 1 行 1 JSON（JSONL）としてファイルに書き出す。
async function writeJsonl(
  filePath: string,
  lines: ReadonlyArray<Record<string, unknown>>,
): Promise<void> {
  const content = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
  await fs.writeFile(filePath, content, 'utf8');
}

// 【補足】ファイルの更新日時（mtime）を任意の日時に書き換える。一覧の並び順は mtime 由来の
// updatedAt で決まるため、並び順を決定的にする目的で使う（atime は現在時刻のままでよい）。
async function touch(filePath: string, mtime: Date): Promise<void> {
  const atime = new Date();
  await fs.utimes(filePath, atime, mtime);
}

// 【補足】listAll() 用の環境を作る。listAll は「設定ルート（~/.qwen 相当）/projects/<バケット>/」
// 配下の全バケットを走査するので、一時ディレクトリを設定ルートとして setConfigHomeDir() で差し替え、
// projects/bucket-a・bucket-b の 2 つのバケット（プロジェクトごとの保存ディレクトリ）を用意する。
// cleanup では store を閉じ、ディレクトリ削除とオーバーライド解除・キャッシュリセットまで行い、
// 他テストに設定ルートの変更が漏れないようにしている。
async function makeAllManager(): Promise<{
  manager: StandardSessionManager;
  store: ReturnType<typeof createSessionTranscriptStore>;
  configHome: string;
  projectA: string;
  projectB: string;
  cleanup: () => Promise<void>;
}> {
  const configHome = await fs.mkdtemp(
    nodePath.join(os.tmpdir(), 'test-sessions-all-'),
  );
  const projectA = nodePath.join(configHome, 'projects', 'bucket-a');
  const projectB = nodePath.join(configHome, 'projects', 'bucket-b');
  await fs.mkdir(projectA, { recursive: true });
  await fs.mkdir(projectB, { recursive: true });

  const store = createSessionTranscriptStore();
  const manager = new StandardSessionManager({
    repository: new FileSystemSessionReader(),
    store,
  });
  setConfigHomeDir(configHome);

  return {
    manager,
    store,
    configHome,
    projectA,
    projectB,
    cleanup: async () => {
      await store.close();
      await fs.rm(configHome, { recursive: true, force: true });
      setConfigHomeDir(undefined);
      resetConfigHomeDirCache();
    },
  };
}

// 【補足】単一プロジェクト用の環境を作る。projectDir（作業ディレクトリ）と bucketDir（その
// セッションファイルを置く場所）を分けて作り、各操作で options.bucketDir を明示的に渡すことで
// 実際の ~/.qwen を一切触らずにテストできるようにしている。
async function makeManager(): Promise<{
  manager: StandardSessionManager;
  store: ReturnType<typeof createSessionTranscriptStore>;
  projectDir: string;
  bucketDir: string;
  cleanup: () => Promise<void>;
}> {
  const tmpDir = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'test-sessions-'));
  const projectDir = nodePath.join(tmpDir, 'project');
  const bucketDir = nodePath.join(tmpDir, 'buckets', 'project');
  await fs.mkdir(bucketDir, { recursive: true });

  const store = createSessionTranscriptStore();
  const manager = new StandardSessionManager({
    repository: new FileSystemSessionReader(),
    store,
  });

  return {
    manager,
    store,
    projectDir,
    bucketDir,
    cleanup: async () => {
      await store.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('StandardSessionManager', () => {
  // 【補足】Awaited<ReturnType<typeof makeManager>> は「makeManager の戻り値 Promise を解決した後の型」。
  // Java で言えばメソッドの戻り値型を手で書かずにコンパイラに推論させる書き方。
  let ctx: Awaited<ReturnType<typeof makeManager>>;

  beforeEach(async () => {
    ctx = await makeManager();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  describe('rename', () => {
    // 【補足】rename は custom-title エントリを JSONL に追記し、更新後のセッションを返す。
    // 再読み込み（loadById）しても新タイトルが反映されていること＝ディスクに永続化されたことを確認する。
    it('appends a custom title and returns the updated session', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      const renamed = await ctx.manager.rename(
        ctx.projectDir,
        'a',
        'My Custom Title',
        { bucketDir: ctx.bucketDir },
      );

      expect(renamed.getSessionId()).toBe('a');
      expect(renamed.getCustomTitle()).toBe('My Custom Title');
      expect(renamed.getDisplayName()).toBe('My Custom Title');

      const reloaded = await ctx.manager.loadById(ctx.projectDir, 'a', {
        bucketDir: ctx.bucketDir,
      });
      expect(reloaded).not.toBeNull();
      expect(reloaded!.getCustomTitle()).toBe('My Custom Title');
      expect(reloaded!.getDisplayName()).toBe('My Custom Title');
    });

    // 【補足】前後の空白を削り、改行（\n や \r\n）を空白 1 つに置き換えてから保存すること。
    // 一覧表示で 1 行に収まるタイトルにするための正規化。
    it('normalizes titles by trimming and replacing newlines', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      const renamed = await ctx.manager.rename(
        ctx.projectDir,
        'a',
        '  Line\nBreak\r\nTitle  ',
        { bucketDir: ctx.bucketDir },
      );

      expect(renamed.getCustomTitle()).toBe('Line Break Title');
    });

    // 【補足】存在しないセッションの rename は SESSION_NOT_FOUND コードの SessionError になること。
    // rejects.toSatisfy は「reject された値が条件関数を満たす」ことを確かめる vitest のマッチャー。
    it('throws SESSION_NOT_FOUND for missing sessions', async () => {
      await expect(
        ctx.manager.rename(ctx.projectDir, 'missing', 'Title', {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'SESSION_NOT_FOUND',
      );
    });

    // 【補足】空白だけのタイトルは正規化後に空になるため INVALID_SESSION_TITLE で拒否される。
    it('throws INVALID_SESSION_TITLE for empty titles', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      await expect(
        ctx.manager.rename(ctx.projectDir, 'a', '   ', {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_TITLE',
      );
    });

    // 【補足】上限（MAX_SESSION_TITLE_LENGTH = 200 文字）を 1 文字超えると拒否される。境界値は末尾の edge cases で確認。
    it('throws INVALID_SESSION_TITLE for titles that are too long', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      await expect(
        ctx.manager.rename(ctx.projectDir, 'a', 'x'.repeat(201), {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_TITLE',
      );
    });
  });

  describe('list', () => {
    // 【補足】一覧はファイルの更新日時の新しい順に並び、表示用の index は 1 始まりで振られること。
    // JSON 内の timestamp ではなく touch() で設定した mtime 順（b → c → a）になる点に注意。
    it('returns sessions sorted by updatedAt descending', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      const pathB = nodePath.join(ctx.bucketDir, 'b.jsonl');
      const pathC = nodePath.join(ctx.bucketDir, 'c.jsonl');

      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);
      await writeJsonl(pathB, [{ timestamp: '2026-01-02T00:00:00.000Z' }]);
      await writeJsonl(pathC, [{ timestamp: '2026-01-03T00:00:00.000Z' }]);

      await touch(pathA, new Date('2026-01-01T00:00:00.000Z'));
      await touch(pathB, new Date('2026-01-03T00:00:00.000Z'));
      await touch(pathC, new Date('2026-01-02T00:00:00.000Z'));

      const sessions = await ctx.manager.list(ctx.projectDir, {
        bucketDir: ctx.bucketDir,
      });

      expect(sessions.map((s) => s.getSessionId())).toEqual(['b', 'c', 'a']);
      expect(sessions[0].getIndex()).toBe(1);
      expect(sessions[1].getIndex()).toBe(2);
      expect(sessions[2].getIndex()).toBe(3);
    });

    // 【補足】excludeSessionIds に指定した ID（ファイル名の拡張子を除いた部分）は一覧から除外される。
    it('filters excludeSessionIds', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      const pathB = nodePath.join(ctx.bucketDir, 'b.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);
      await writeJsonl(pathB, [{ timestamp: '2026-01-02T00:00:00.000Z' }]);

      const sessions = await ctx.manager.list(ctx.projectDir, {
        bucketDir: ctx.bucketDir,
        excludeSessionIds: ['a'],
      });

      expect(sessions.map((s) => s.getSessionId())).toEqual(['b']);
    });

    // 【補足】currentSessionId に一致するセッションには「現在のセッション」フラグが立つ（UI での強調表示用）。
    it('marks currentSessionId', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      const sessions = await ctx.manager.list(ctx.projectDir, {
        bucketDir: ctx.bucketDir,
        currentSessionId: 'a',
      });

      expect(sessions[0].isCurrentSession()).toBe(true);
    });

    // 【補足】バケットディレクトリが存在しなくても例外にせず空配列を返すこと（初回起動時など）。
    it('returns empty array when projectDir does not exist', async () => {
      const sessions = await ctx.manager.list(ctx.projectDir, {
        bucketDir: nodePath.join(ctx.bucketDir, 'missing')
      });
      expect(sessions).toEqual([]);
    });
  });

  // 【補足】listAll は特定プロジェクトに限らず、設定ルート配下の全バケットのセッションをまとめて返す。
  describe('listAll', () => {
    let allCtx: Awaited<ReturnType<typeof makeAllManager>>;

    beforeEach(async () => {
      allCtx = await makeAllManager();
    });

    afterEach(async () => {
      await allCtx.cleanup();
    });

    // 【補足】並び順は「プロジェクトディレクトリ名の昇順 → 同じプロジェクト内では更新日時の新しい順」。
    // プロジェクトディレクトリは JSONL 内の workspace-directories エントリから取られる。
    // index は全体を通して 1, 2, 3 と連番になる。
    it('returns sessions across all project buckets sorted by projectDir then updatedAt', async () => {
      const pathA1 = nodePath.join(allCtx.projectA, 'a1.jsonl');
      const pathA2 = nodePath.join(allCtx.projectA, 'a2.jsonl');
      const pathB1 = nodePath.join(allCtx.projectB, 'b1.jsonl');

      await writeJsonl(pathA1, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a1' },
        {
          type: 'workspace-directories',
          sessionId: 'a1',
          directories: ['/workspace/a'],
        },
      ]);
      await writeJsonl(pathA2, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a2' },
        {
          type: 'workspace-directories',
          sessionId: 'a2',
          directories: ['/workspace/a'],
        },
      ]);
      await writeJsonl(pathB1, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'b1' },
        {
          type: 'workspace-directories',
          sessionId: 'b1',
          directories: ['/workspace/b'],
        },
      ]);

      await touch(pathA1, new Date('2026-01-01T00:00:00.000Z'));
      await touch(pathA2, new Date('2026-01-03T00:00:00.000Z'));
      await touch(pathB1, new Date('2026-01-02T00:00:00.000Z'));

      const sessions = await allCtx.manager.listAll();

      expect(sessions.map((s) => s.getSessionId())).toEqual(['a2', 'a1', 'b1']);
      expect(sessions.map((s) => s.getProjectDir())).toEqual([
        '/workspace/a',
        '/workspace/a',
        '/workspace/b',
      ]);
      expect(sessions.map((s) => s.getIndex())).toEqual([1, 2, 3]);
    });

    // 【補足】workspace-directories エントリが無い古い記録では、先頭エントリの cwd をプロジェクトとして使う。
    it('falls back to cwd when workspace-directories is absent', async () => {
      const pathA1 = nodePath.join(allCtx.projectA, 'a1.jsonl');
      await writeJsonl(pathA1, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a1', cwd: '/fallback/cwd' },
      ]);
      await touch(pathA1, new Date('2026-01-01T00:00:00.000Z'));

      const sessions = await allCtx.manager.listAll();

      expect(sessions).toHaveLength(1);
      expect(sessions[0].getProjectDir()).toBe('/fallback/cwd');
    });

    // 【補足】listAll でも list と同様に除外・現在セッション指定のオプションが効くこと。
    it('honors excludeSessionIds and currentSessionId options', async () => {
      const pathA1 = nodePath.join(allCtx.projectA, 'a1.jsonl');
      const pathA2 = nodePath.join(allCtx.projectA, 'a2.jsonl');

      await writeJsonl(pathA1, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a1' },
        {
          type: 'workspace-directories',
          sessionId: 'a1',
          directories: ['/workspace/a'],
        },
      ]);
      await writeJsonl(pathA2, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a2' },
        {
          type: 'workspace-directories',
          sessionId: 'a2',
          directories: ['/workspace/a'],
        },
      ]);
      await touch(pathA1, new Date('2026-01-01T00:00:00.000Z'));
      await touch(pathA2, new Date('2026-01-02T00:00:00.000Z'));

      const sessions = await allCtx.manager.listAll({
        excludeSessionIds: ['a1'],
        currentSessionId: 'a2',
      });

      expect(sessions.map((s) => s.getSessionId())).toEqual(['a2']);
      expect(sessions[0].isCurrentSession()).toBe(true);
    });

    // 【補足】projects ディレクトリ自体が無い場合も例外にせず空配列を返す。
    it('returns empty array when the config root has no project buckets', async () => {
      await fs.rm(nodePath.join(allCtx.configHome, 'projects'), {
        recursive: true,
        force: true,
      });

      const sessions = await allCtx.manager.listAll();
      expect(sessions).toEqual([]);
    });

    // 【補足】filter コールバックは 2 段階で呼ばれる:
    //   1. バケット単位: sessionId が undefined、entryPath はバケットのディレクトリパス。
    //   2. ファイル単位: sessionId が付き、entryPath はその .jsonl のパス。
    // ここではバケット B をバケット段階で弾き、a1 をファイル段階で弾く。
    // 期待値として「弾かれたバケット B の中のファイル（b1）に対しては filter が呼ばれない」ことまで確認し、
    // 不要なディレクトリ走査をしない（無駄な I/O を省く）設計を担保している。
    it('filters sessions using the bucket name as projectDir', async () => {
      const pathA1 = nodePath.join(allCtx.projectA, 'a1.jsonl');
      const pathA2 = nodePath.join(allCtx.projectA, 'a2.jsonl');
      const pathB1 = nodePath.join(allCtx.projectB, 'b1.jsonl');

      await writeJsonl(pathA1, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a1' },
        {
          type: 'workspace-directories',
          sessionId: 'a1',
          directories: ['/workspace/a'],
        },
      ]);
      await writeJsonl(pathA2, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a2' },
        {
          type: 'workspace-directories',
          sessionId: 'a2',
          directories: ['/workspace/a'],
        },
      ]);
      await writeJsonl(pathB1, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'b1' },
        {
          type: 'workspace-directories',
          sessionId: 'b1',
          directories: ['/workspace/b'],
        },
      ]);

      const calls: Array<{ sessionId?: string; entryPath: string }> = [];
      const sessions = await allCtx.manager.listAll({
        filter: (options) => {
          calls.push(options);
          if (options.sessionId === undefined) {
            return options.entryPath !== allCtx.projectB;
          }
          return nodePath.basename(options.entryPath, '.jsonl') !== 'a1';
        },
      });

      expect(sessions.map((s) => s.getSessionId())).toEqual(['a2']);
      expect(calls).toContainEqual({ entryPath: allCtx.projectA });
      expect(calls).toContainEqual({ entryPath: allCtx.projectB });
      expect(calls).toContainEqual({
        sessionId: 'a2',
        entryPath: nodePath.join(allCtx.projectA, 'a2.jsonl'),
      });
      expect(calls).toContainEqual({
        sessionId: 'a1',
        entryPath: nodePath.join(allCtx.projectA, 'a1.jsonl'),
      });
      expect(calls).not.toContainEqual({
        sessionId: 'b1',
        entryPath: nodePath.join(allCtx.projectB, 'b1.jsonl'),
      });
    });

    // 【補足】バケット段階ですべて拒否すればセッションは 1 件も返らない。
    it('returns empty array when filter rejects every bucket', async () => {
      const pathA1 = nodePath.join(allCtx.projectA, 'a1.jsonl');
      await writeJsonl(pathA1, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a1' },
        {
          type: 'workspace-directories',
          sessionId: 'a1',
          directories: ['/workspace/a'],
        },
      ]);
      await touch(pathA1, new Date('2026-01-01T00:00:00.000Z'));

      const sessions = await allCtx.manager.listAll({ filter: () => false });

      expect(sessions).toEqual([]);
    });

    // 【補足】バケットは通す（sessionId === undefined のとき true）がファイルをすべて拒否するケース。
    it('returns empty array when filter rejects every file', async () => {
      const pathA1 = nodePath.join(allCtx.projectA, 'a1.jsonl');
      const pathA2 = nodePath.join(allCtx.projectA, 'a2.jsonl');
      await writeJsonl(pathA1, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a1' },
        {
          type: 'workspace-directories',
          sessionId: 'a1',
          directories: ['/workspace/a'],
        },
      ]);
      await writeJsonl(pathA2, [
        { timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'a2' },
        {
          type: 'workspace-directories',
          sessionId: 'a2',
          directories: ['/workspace/a'],
        },
      ]);
      await touch(pathA1, new Date('2026-01-01T00:00:00.000Z'));
      await touch(pathA2, new Date('2026-01-02T00:00:00.000Z'));

      const sessions = await allCtx.manager.listAll({
        filter: ({ sessionId }) => sessionId === undefined,
      });

      expect(sessions).toEqual([]);
    });

    // 【補足】filter と excludeSessionIds と currentSessionId を同時に指定したときの合成。
    // b1 はバケット B ごと filter で、a1 は filter で、a2 は excludeSessionIds で落ちるため結果は空。
    // currentSessionId に b1 を指定しても、除外されたものが復活しないことを確認している。
    // `as const` はタプルの要素型を文字列リテラル型として固定する TypeScript の構文（分割代入で型を保つため）。
    it('composes filter with excludeSessionIds and currentSessionId', async () => {
      const pathA1 = nodePath.join(allCtx.projectA, 'a1.jsonl');
      const pathA2 = nodePath.join(allCtx.projectA, 'a2.jsonl');
      const pathB1 = nodePath.join(allCtx.projectB, 'b1.jsonl');

      for (const [filePath, sessionId] of [
        [pathA1, 'a1'],
        [pathA2, 'a2'],
        [pathB1, 'b1'],
      ] as const) {
        await writeJsonl(filePath, [
          { timestamp: '2026-01-01T00:00:00.000Z', sessionId },
          {
            type: 'workspace-directories',
            sessionId,
            directories: ['/workspace/a'],
          },
        ]);
        await touch(filePath, new Date('2026-01-01T00:00:00.000Z'));
      }

      const sessions = await allCtx.manager.listAll({
        excludeSessionIds: ['a2'],
        currentSessionId: 'b1',
        filter: ({ sessionId, entryPath }) => {
          if (sessionId === undefined) {
            return entryPath !== allCtx.projectB;
          }
          return sessionId !== 'a1';
        },
      });

      expect(sessions.map((s) => s.getSessionId())).toEqual([]);
      expect(sessions).toEqual([]);
    });

    // 【補足】filter で間引いた後も index が飛び番にならず 1, 2 と連続して振り直されること。
    it('assigns contiguous indices after filter', async () => {
      const pathA1 = nodePath.join(allCtx.projectA, 'a1.jsonl');
      const pathA2 = nodePath.join(allCtx.projectA, 'a2.jsonl');
      const pathA3 = nodePath.join(allCtx.projectA, 'a3.jsonl');

      for (const [filePath, sessionId] of [
        [pathA1, 'a1'],
        [pathA2, 'a2'],
        [pathA3, 'a3'],
      ] as const) {
        await writeJsonl(filePath, [
          { timestamp: '2026-01-01T00:00:00.000Z', sessionId },
          {
            type: 'workspace-directories',
            sessionId,
            directories: ['/workspace/a'],
          },
        ]);
      }
      await touch(pathA1, new Date('2026-01-01T00:00:00.000Z'));
      await touch(pathA2, new Date('2026-01-02T00:00:00.000Z'));
      await touch(pathA3, new Date('2026-01-03T00:00:00.000Z'));

      const sessions = await allCtx.manager.listAll({
        filter: ({ sessionId }) => sessionId !== 'a2',
      });

      expect(sessions.map((s) => s.getSessionId())).toEqual(['a3', 'a1']);
      expect(sessions.map((s) => s.getIndex())).toEqual([1, 2]);
    });
  });

  describe('loadLatest', () => {
    // 【補足】loadLatest は更新日時が最も新しいセッションを返す（CLI の「直前のセッションを再開」に相当【推測】）。
    it('returns the most recently updated session', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      const pathB = nodePath.join(ctx.bucketDir, 'b.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);
      await writeJsonl(pathB, [{ timestamp: '2026-01-02T00:00:00.000Z' }]);
      await touch(pathA, new Date('2026-01-01T00:00:00.000Z'));
      await touch(pathB, new Date('2026-01-02T00:00:00.000Z'));

      const session = await ctx.manager.loadLatest(ctx.projectDir, {
        bucketDir: ctx.bucketDir,
      });

      expect(session.getSessionId()).toBe('b');
    });

    // 【補足】セッションが 1 件も無いときは NO_SESSIONS_FOUND の SessionError を投げる。
    // 1 回目は例外クラス、2 回目はエラーコードを確認している。
    it('throws NO_SESSIONS_FOUND when catalog is empty', async () => {
      await expect(
        ctx.manager.loadLatest(ctx.projectDir, {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toThrow(SessionError);

      await expect(
        ctx.manager.loadLatest(ctx.projectDir, {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy((error: SessionError) => error.code === 'NO_SESSIONS_FOUND');
    });
  });

  describe('loadById', () => {
    // 【補足】ID 指定の読み込みでは一覧に属さないため index は 0（未割り当て）になる。
    it('returns the session by id', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' }]);

      const session = await ctx.manager.loadById(ctx.projectDir, 'a', {
        bucketDir: ctx.bucketDir,
      });

      expect(session).not.toBeNull();
      expect(session!.getSessionId()).toBe('a');
      expect(session!.getCwd()).toBe('/tmp');
      expect(session!.getIndex()).toBe(0);
    });

    // 【補足】loadById は見つからない場合に例外ではなく null を返す（呼び出し側で分岐できるように）。
    it('returns null for non-existent id', async () => {
      const session = await ctx.manager.loadById(ctx.projectDir, 'missing', {
        bucketDir: ctx.bucketDir,
      });
      expect(session).toBeNull();
    });

    // 【補足】「../etc/passwd」のようなパストラバーサル（path traversal）を含む ID は、
    // ファイルを読みに行く前に安全でない ID として扱い null を返す（任意ファイル読み取りの防止）。
    it('returns null for unsafe id', async () => {
      const session = await ctx.manager.loadById(ctx.projectDir, '../etc/passwd', {
        bucketDir: ctx.bucketDir,
      });
      expect(session).toBeNull();
    });

    // 【補足】excludeSessionIds に含まれる ID は、ファイルがあっても SESSION_NOT_FOUND として扱う。
    it('throws SESSION_NOT_FOUND for excluded id', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      await expect(
        ctx.manager.loadById(ctx.projectDir, 'a', {
          bucketDir: ctx.bucketDir,
          excludeSessionIds: ['a'],
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'SESSION_NOT_FOUND',
      );
    });
  });

  describe('loadByIndex', () => {
    // 【補足】index は 1 始まりで、list() と同じ並び（更新日時の新しい順）に対応する。
    it('returns session by 1-based index', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      const pathB = nodePath.join(ctx.bucketDir, 'b.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);
      await writeJsonl(pathB, [{ timestamp: '2026-01-02T00:00:00.000Z' }]);
      await touch(pathA, new Date('2026-01-01T00:00:00.000Z'));
      await touch(pathB, new Date('2026-01-02T00:00:00.000Z'));

      const session = await ctx.manager.loadByIndex(ctx.projectDir, 1, {
        bucketDir: ctx.bucketDir,
      });

      expect(session.getSessionId()).toBe('b');
    });

    // 【補足】範囲外の index は INVALID_SESSION_IDENTIFIER になる。
    it('throws INVALID_SESSION_IDENTIFIER for out-of-range index', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      await expect(
        ctx.manager.loadByIndex(ctx.projectDir, 999, {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_IDENTIFIER',
      );
    });
  });

  // 【補足】loadByIdOrIndex はユーザーが入力した文字列（例: /resume の引数）を ID とも番号とも解釈できる入口。
  describe('loadByIdOrIndex', () => {
    it('resolves uuid-like argument by id', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      const session = await ctx.manager.loadByIdOrIndex(ctx.projectDir, 'a', {
        bucketDir: ctx.bucketDir,
      });

      expect(session.getSessionId()).toBe('a');
    });

    it('resolves numeric argument as index', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      const pathB = nodePath.join(ctx.bucketDir, 'b.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);
      await writeJsonl(pathB, [{ timestamp: '2026-01-02T00:00:00.000Z' }]);
      await touch(pathA, new Date('2026-01-01T00:00:00.000Z'));
      await touch(pathB, new Date('2026-01-02T00:00:00.000Z'));

      const session = await ctx.manager.loadByIdOrIndex(ctx.projectDir, '1', {
        bucketDir: ctx.bucketDir,
      });

      expect(session.getSessionId()).toBe('b');
    });

    // 【補足】「1」という名前のセッションファイルがある場合は、番号 1 ではなく ID「1」として解決する。
    // ID の完全一致を優先することで、数字だけの ID を持つセッションにも確実にアクセスできる。
    it('prefers exact id match over numeric index', async () => {
      const path1 = nodePath.join(ctx.bucketDir, '1.jsonl');
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(path1, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);
      await writeJsonl(pathA, [{ timestamp: '2026-01-02T00:00:00.000Z' }]);

      const session = await ctx.manager.loadByIdOrIndex(ctx.projectDir, '1', {
        bucketDir: ctx.bucketDir,
      });

      expect(session.getSessionId()).toBe('1');
    });

    // 【補足】ID としても番号としても解決できない入力は INVALID_SESSION_IDENTIFIER。
    it('throws INVALID_SESSION_IDENTIFIER when unresolved', async () => {
      await expect(
        ctx.manager.loadByIdOrIndex(ctx.projectDir, 'missing', {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_IDENTIFIER',
      );
    });
  });

  describe('delete', () => {
    // 【補足】delete はセッションファイルを削除し、削除できたら true を返す。fs.stat が失敗する＝ファイルが無いことを確認。
    it('removes the session file', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      const removed = await ctx.manager.delete(ctx.projectDir, 'a', {
        bucketDir: ctx.bucketDir,
      });
      expect(removed).toBe(true);

      const exists = await fs
        .stat(pathA)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    });

    // 【補足】存在しない ID の削除は例外にせず false を返す。
    it('returns false for non-existent id', async () => {
      const removed = await ctx.manager.delete(ctx.projectDir, 'missing', {
        bucketDir: ctx.bucketDir,
      });
      expect(removed).toBe(false);
    });

    // 【補足】パストラバーサルを含む ID ではバケット外のファイルを消さないよう、何もせず false を返す。
    it('returns false for unsafe id', async () => {
      const removed = await ctx.manager.delete(
        ctx.projectDir,
        '../etc/passwd',
        { bucketDir: ctx.bucketDir }
      );
      expect(removed).toBe(false);
    });
  });

  // 【補足】loadByStamp は SessionStamp（セッションを識別する最小情報: ID・パス・プロジェクト等）から
  // セッションを得る。ファイルがあればディスクから読み、無ければスタンプの値だけで組み立てる。
  describe('loadByStamp', () => {
    it('loads from disk when file exists', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z', cwd: '/disk' }]);

      const session = await ctx.manager.loadByStamp({
        sessionId: 'a',
        sessionPath: pathA,
        projectDir: ctx.projectDir
      });

      expect(session.getSessionId()).toBe('a');
      expect(session.getCwd()).toBe('/disk');
    });

    it('builds from stamp when file is missing', async () => {
      const session = await ctx.manager.loadByStamp({
        sessionId: 'a',
        projectDir: ctx.projectDir,
        cwd: '/stamp',
      });

      expect(session.getSessionId()).toBe('a');
      expect(session.getCwd()).toBe('/stamp');
    });
  });

  // 【補足】fork は既存セッションの会話履歴を新しいセッション ID のファイルへ複製する機能。
  // 複製された各メッセージには「どのセッションのどのメッセージから来たか」を示す forkedFrom が付く。
  describe('fork', () => {
    // 【補足】確認内容:
    //   1. 戻り値のセッション ID が指定した targetId で、メッセージが 2 件複製されている。
    //   2. 各メッセージの forkedFrom が「元セッション ID + そのメッセージ自身の UUID」になっている。
    //   3. 書き出された JSONL の各行で sessionId が新 ID に書き換わり、isSidechain が false に揃っている。
    //   4. メッセージの後に relocated（作業ディレクトリ情報）と worktree-state エントリが追記されている。
    it('forks a session and stamps forkedFrom on every copied message', async () => {
      const sourceId = '11111111-1111-4111-8111-111111111111';
      const targetId = '22222222-2222-4222-8222-222222222222';
      const sourcePath = nodePath.join(ctx.bucketDir, `${sourceId}.jsonl`);
      const userUuid = 'user-uuid-1';
      const assistantUuid = 'assistant-uuid-1';

      await writeJsonl(sourcePath, [
        {
          type: 'user',
          uuid: userUuid,
          timestamp: '2026-01-01T00:00:00.000Z',
          parentUuid: null,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'assistant',
          uuid: assistantUuid,
          timestamp: '2026-01-01T00:00:01.000Z',
          parentUuid: userUuid,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'assistant', content: 'world' },
        },
      ]);

      const forked = await ctx.manager.fork(ctx.projectDir, sourceId, {
        bucketDir: ctx.bucketDir,
        targetSessionId: targetId,
      });

      expect(forked.getSessionId()).toBe(targetId);
      expect(forked.getMessages()).toHaveLength(2);
      // Each message's forkedFrom.messageUuid is its own UUID.
      // 各メッセージの forkedFrom.messageUuid は、そのメッセージ自身の UUID になる。
      expect(forked.getMessages()[0].getForkedFrom()).toEqual({
        sessionId: sourceId,
        messageUuid: userUuid,
      });
      expect(forked.getMessages()[1].getForkedFrom()).toEqual({
        sessionId: sourceId,
        messageUuid: assistantUuid,
      });
      // isSidechain is explicitly reset to false (verified at JSONL level below).
      // isSidechain は明示的に false にリセットされる（下で JSONL レベルでも確認する）。
      // 【補足】isSidechain はサブエージェント等の脇道の会話を示すフラグ【推測】。複製先では本流として扱う。
      const targetPath = nodePath.join(ctx.bucketDir, `${targetId}.jsonl`);
      const targetLines = (await fs.readFile(targetPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      expect(targetLines[0]['sessionId']).toBe(targetId);
      expect(targetLines[0]['isSidechain']).toBe(false);
      expect(targetLines[0]['forkedFrom']).toEqual({
        sessionId: sourceId,
        messageUuid: userUuid,
      });
      expect(targetLines[1]['sessionId']).toBe(targetId);
      expect(targetLines[1]['isSidechain']).toBe(false);
      expect(targetLines[1]['forkedFrom']).toEqual({
        sessionId: sourceId,
        messageUuid: assistantUuid,
      });
      expect(targetLines[2]['type']).toBe('relocated');
      expect(targetLines[3]['type']).toBe('worktree-state');
    });

    // 【補足】resumeSessionAt に UUID を渡すと、そのメッセージまでで会話チェーンを打ち切って複製する。
    // ここではユーザー発言の時点で切るので、アシスタントの返答は含まれず 1 件になる。
    it('truncates the chain when resumeSessionAt is provided', async () => {
      const sourceId = '11111111-1111-4111-8111-111111111111';
      const targetId = '22222222-2222-4222-8222-222222222222';
      const sourcePath = nodePath.join(ctx.bucketDir, `${sourceId}.jsonl`);
      const userUuid = 'user-uuid-1';

      await writeJsonl(sourcePath, [
        {
          type: 'user',
          uuid: userUuid,
          timestamp: '2026-01-01T00:00:00.000Z',
          parentUuid: null,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'assistant',
          uuid: 'assistant-uuid-1',
          timestamp: '2026-01-01T00:00:01.000Z',
          parentUuid: userUuid,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'assistant', content: 'world' },
        },
      ]);

      const forked = await ctx.manager.fork(ctx.projectDir, sourceId, {
        bucketDir: ctx.bucketDir,
        targetSessionId: targetId,
        resumeSessionAt: userUuid,
      });

      expect(forked.getMessages()).toHaveLength(1);
      expect(forked.getMessages()[0].getForkedFrom()).toEqual({
        sessionId: sourceId,
        messageUuid: userUuid,
      });
    });

    // 【補足】複製元セッションが存在しなければ SESSION_NOT_FOUND。
    it('throws SESSION_NOT_FOUND for missing source sessions', async () => {
      await expect(
        ctx.manager.fork(ctx.projectDir, '11111111-1111-4111-8111-111111111111', {
          bucketDir: ctx.bucketDir,
          targetSessionId: '22222222-2222-4222-8222-222222222222',
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'SESSION_NOT_FOUND',
      );
    });

    // 【補足】targetSessionId を省略すると UUID v4 形式（randomUUID）で新しい ID が自動採番される。
    it('auto-generates targetSessionId when not provided', async () => {
      const sourceId = '11111111-1111-4111-8111-111111111111';
      const sourcePath = nodePath.join(ctx.bucketDir, `${sourceId}.jsonl`);
      await writeJsonl(sourcePath, [
        {
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-01-01T00:00:00.000Z',
          parentUuid: null,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'user', content: 'hello' },
        },
      ]);

      const forked = await ctx.manager.fork(ctx.projectDir, sourceId, {
        bucketDir: ctx.bucketDir,
      });

      expect(forked.getSessionId()).not.toBe(sourceId);
      expect(forked.getSessionId()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    });

    // 【補足】複製先 ID が複製元と同じだと元ファイルを壊しかねないため INVALID_SESSION_IDENTIFIER で拒否する。
    it('throws INVALID_SESSION_IDENTIFIER when target equals source', async () => {
      const sourceId = '11111111-1111-4111-8111-111111111111';
      const sourcePath = nodePath.join(ctx.bucketDir, `${sourceId}.jsonl`);
      await writeJsonl(sourcePath, [
        {
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-01-01T00:00:00.000Z',
          parentUuid: null,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'user', content: 'hello' },
        },
      ]);

      await expect(
        ctx.manager.fork(ctx.projectDir, sourceId, {
          bucketDir: ctx.bucketDir,
          targetSessionId: sourceId,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_IDENTIFIER',
      );
    });

    // 【補足】resumeSessionAt に存在しないメッセージ UUID を渡した場合も INVALID_SESSION_IDENTIFIER。
    it('throws INVALID_SESSION_IDENTIFIER for invalid resumeSessionAt', async () => {
      const sourceId = '11111111-1111-4111-8111-111111111111';
      const targetId = '22222222-2222-4222-8222-222222222222';
      const sourcePath = nodePath.join(ctx.bucketDir, `${sourceId}.jsonl`);
      await writeJsonl(sourcePath, [
        {
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-01-01T00:00:00.000Z',
          parentUuid: null,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'user', content: 'hello' },
        },
      ]);

      await expect(
        ctx.manager.fork(ctx.projectDir, sourceId, {
          bucketDir: ctx.bucketDir,
          targetSessionId: targetId,
          resumeSessionAt: 'non-existent-uuid',
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_IDENTIFIER',
      );
    });

    // 【補足】targetTitle を指定すると複製先のタイトルになり、元セッションの tag（タグ）は引き継がれる。
    // 戻り値だけでなく、複製先 JSONL に tag と custom-title の行が実際に書かれていることも確認する。
    it('propagates targetTitle and source metadata to forked session', async () => {
      const sourceId = '11111111-1111-4111-8111-111111111111';
      const targetId = '22222222-2222-4222-8222-222222222222';
      const sourcePath = nodePath.join(ctx.bucketDir, `${sourceId}.jsonl`);
      await writeJsonl(sourcePath, [
        {
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-01-01T00:00:00.000Z',
          parentUuid: null,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'custom-title',
          sessionId: sourceId,
          customTitle: 'Source Title',
        },
        {
          type: 'tag',
          sessionId: sourceId,
          tag: 'important',
        },
      ]);

      const forked = await ctx.manager.fork(ctx.projectDir, sourceId, {
        bucketDir: ctx.bucketDir,
        targetSessionId: targetId,
        targetTitle: 'Forked Copy',
      });

      expect(forked.getCustomTitle()).toBe('Forked Copy');
      expect(forked.getTag()).toBe('important');

      // Verify tag entry was written to target transcript.
      // タグのエントリが複製先の transcript に書き込まれたことを確認する。
      const targetPath = nodePath.join(ctx.bucketDir, `${targetId}.jsonl`);
      const targetContent = await fs.readFile(targetPath, 'utf8');
      const lines = targetContent.trim().split('\n').map((l) => JSON.parse(l));
      const tagLine = lines.find(
        (l: Record<string, unknown>) => l['type'] === 'tag',
      );
      expect(tagLine).toBeDefined();
      expect(tagLine['tag']).toBe('important');

      const titleLine = lines.find(
        (l: Record<string, unknown>) => l['type'] === 'custom-title',
      );
      expect(titleLine).toBeDefined();
      expect(titleLine['customTitle']).toBe('Forked Copy');
    });

    // 【補足】targetTitle を省略したときは元セッションのカスタムタイトルをそのまま引き継ぐ。
    it('inherits source customTitle when no targetTitle is provided', async () => {
      const sourceId = '11111111-1111-4111-8111-111111111111';
      const targetId = '22222222-2222-4222-8222-222222222222';
      const sourcePath = nodePath.join(ctx.bucketDir, `${sourceId}.jsonl`);
      await writeJsonl(sourcePath, [
        {
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-01-01T00:00:00.000Z',
          parentUuid: null,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'custom-title',
          sessionId: sourceId,
          customTitle: 'Source Title',
        },
      ]);

      const forked = await ctx.manager.fork(ctx.projectDir, sourceId, {
        bucketDir: ctx.bucketDir,
        targetSessionId: targetId,
      });

      expect(forked.getCustomTitle()).toBe('Source Title');
    });

    // 【補足】呼び出し側が forkedFrom を明示した場合は、メッセージごとの UUID ではなく
    // その値を全メッセージに付ける（例: 複製の複製で大元の出所を保ちたいとき【推測】）。
    it('applies explicit forkedFrom to all copied messages', async () => {
      const sourceId = '11111111-1111-4111-8111-111111111111';
      const targetId = '22222222-2222-4222-8222-222222222222';
      const sourcePath = nodePath.join(ctx.bucketDir, `${sourceId}.jsonl`);
      const explicitForkedFrom = {
        sessionId: 'original-session-id',
        messageUuid: 'original-message-uuid',
      };
      await writeJsonl(sourcePath, [
        {
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-01-01T00:00:00.000Z',
          parentUuid: null,
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-01-01T00:00:01.000Z',
          parentUuid: 'u1',
          isSidechain: false,
          cwd: ctx.projectDir,
          sessionId: sourceId,
          userType: 'external',
          version: '1.0.0',
          message: { role: 'assistant', content: 'world' },
        },
      ]);

      const forked = await ctx.manager.fork(ctx.projectDir, sourceId, {
        bucketDir: ctx.bucketDir,
        targetSessionId: targetId,
        forkedFrom: explicitForkedFrom,
      });

      // Both messages share the same explicit provenance.
      // 両方のメッセージが同じ明示的な出所（provenance）を共有する。
      expect(forked.getMessages()[0].getForkedFrom()).toEqual(
        explicitForkedFrom,
      );
      expect(forked.getMessages()[1].getForkedFrom()).toEqual(
        explicitForkedFrom,
      );
    });

    // 【補足】複製元 ID にパストラバーサルが含まれる場合は INVALID_SESSION_IDENTIFIER で拒否する。
    it('throws INVALID_SESSION_IDENTIFIER for unsafe source sessionId', async () => {
      await expect(
        ctx.manager.fork(ctx.projectDir, '../etc-passwd', {
          bucketDir: ctx.bucketDir,
          targetSessionId: '22222222-2222-4222-8222-222222222222',
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_IDENTIFIER',
      );
    });
  });

  describe('create', () => {
    // 【補足】create はファイルを読まずに空のセッションオブジェクトを作る。stamp 省略時は UUID v4 を採番。
    it('creates a session with auto-generated UUID when no stamp is provided', async () => {
      const session = await ctx.manager.create();

      expect(session.getSessionId()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(session.getMessages()).toEqual([]);
    });

    // 【補足】渡したスタンプの ID・プロジェクト・cwd がそのまま反映されること。
    it('creates a session with the provided stamp', async () => {
      const session = await ctx.manager.create({
        sessionId: 'custom-id',
        projectDir: '/my/project',
        cwd: '/my/project',
      });

      expect(session.getSessionId()).toBe('custom-id');
      expect(session.getProjectDir()).toBe('/my/project');
      expect(session.getCwd()).toBe('/my/project');
    });

    // 【補足】空オブジェクトのスタンプでも、省略された項目は既定値（自動採番 ID・空メッセージ）で埋まる。
    it('creates a session with default values for omitted stamp fields', async () => {
      const session = await ctx.manager.create({});

      expect(session.getSessionId()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(session.getMessages()).toEqual([]);
    });
  });

  describe('info', () => {
    // 【補足】info はメッセージ本体を読まずにメタデータ（タイトル・AI 生成タイトル・タグ・cwd）だけの
    // 軽量なセッション表現を返す。一覧の詳細表示など、全文読み込みが不要な場面向け。
    it('returns a metadata-only session projection', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [
        { timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp/project' },
        { type: 'custom-title', sessionId: 'a', customTitle: 'My Session' },
        { type: 'tag', sessionId: 'a', tag: 'debug' },
        { type: 'ai-title', sessionId: 'a', aiTitle: 'AI Generated Title' },
      ]);

      const session = await ctx.manager.info(ctx.projectDir, 'a', {
        bucketDir: ctx.bucketDir,
      });

      expect(session.getSessionId()).toBe('a');
      expect(session.getCustomTitle()).toBe('My Session');
      expect(session.getAiTitle()).toBe('AI Generated Title');
      expect(session.getTag()).toBe('debug');
      expect(session.getCwd()).toBe('/tmp/project');
    });

    // 【補足】loadById と違い、info は見つからないとき null ではなく SESSION_NOT_FOUND を投げる。
    it('throws SESSION_NOT_FOUND for non-existent session', async () => {
      await expect(
        ctx.manager.info(ctx.projectDir, 'missing', {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'SESSION_NOT_FOUND',
      );
    });

    // 【補足】安全でない ID も「見つからない」として扱う（存在の有無を漏らさない）。
    it('throws SESSION_NOT_FOUND for unsafe sessionId', async () => {
      await expect(
        ctx.manager.info(ctx.projectDir, '../etc-passwd', {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'SESSION_NOT_FOUND',
      );
    });
  });

  // 【補足】loadByIndex の境界値: セッションが無い場合、0、負数。
  describe('loadByIndex (edge cases)', () => {
    // 【補足】番号の範囲外より先に「そもそも 1 件も無い」ことを NO_SESSIONS_FOUND として報告する。
    it('throws NO_SESSIONS_FOUND for empty catalog', async () => {
      await expect(
        ctx.manager.loadByIndex(ctx.projectDir, 1, {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'NO_SESSIONS_FOUND',
      );
    });

    // 【補足】index は 1 始まりなので 0 は不正。
    it('throws INVALID_SESSION_IDENTIFIER for index 0', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      await expect(
        ctx.manager.loadByIndex(ctx.projectDir, 0, {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_IDENTIFIER',
      );
    });

    it('throws INVALID_SESSION_IDENTIFIER for negative index', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      await expect(
        ctx.manager.loadByIndex(ctx.projectDir, -1, {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_IDENTIFIER',
      );
    });
  });

  // 【補足】文字列入力からの解決における境界値。
  describe('loadByIdOrIndex (edge cases)', () => {
    it('throws INVALID_SESSION_IDENTIFIER for out-of-range numeric index', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      await expect(
        ctx.manager.loadByIdOrIndex(ctx.projectDir, '99', {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'INVALID_SESSION_IDENTIFIER',
      );
    });

    it('throws NO_SESSIONS_FOUND for numeric index with empty catalog', async () => {
      await expect(
        ctx.manager.loadByIdOrIndex(ctx.projectDir, '1', {
          bucketDir: ctx.bucketDir,
        }),
      ).rejects.toSatisfy(
        (error: SessionError) => error.code === 'NO_SESSIONS_FOUND',
      );
    });

    // 【補足】入力の前後の空白は取り除いてから ID / 番号として解釈する（コマンド引数の揺れ対策）。
    it('trims whitespace before resolving', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      const session = await ctx.manager.loadByIdOrIndex(
        ctx.projectDir,
        '  a  ',
        { bucketDir: ctx.bucketDir },
      );
      expect(session.getSessionId()).toBe('a');
    });
  });

  describe('rename (edge cases)', () => {
    // 【補足】ちょうど 200 文字は受け付ける（201 文字は上の rename テストで拒否を確認済み）。
    it('accepts a title at the maximum length boundary', async () => {
      const pathA = nodePath.join(ctx.bucketDir, 'a.jsonl');
      await writeJsonl(pathA, [{ timestamp: '2026-01-01T00:00:00.000Z' }]);

      const maxTitle = 'x'.repeat(200);
      const renamed = await ctx.manager.rename(
        ctx.projectDir,
        'a',
        maxTitle,
        { bucketDir: ctx.bucketDir },
      );

      expect(renamed.getCustomTitle()).toBe(maxTitle);
    });
  });
});

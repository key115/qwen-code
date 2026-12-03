/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import { acquireSessionArchiveWriteLock } from './session-archive-write-fence.js';
import { readSessionTitleSidecar } from './session-title-sidecar.js';
import { SessionService } from './sessionService.js';
import { SessionTranscriptChangedError } from './session-writer-lease.js';

// 【補足】このファイルの役割: session-archive-write-fence.ts の「書き込みフェンス」が、実際の
// ChatRecordingService（会話を JSONL ファイルに追記する記録処理）と SessionService（セッションの
// アーカイブ・復元・削除）を組み合わせたときに正しく働くかを、一時ディレクトリ上の実ファイルで検証する。
// 守りたい性質は主に 2 つ:
//   1. アーカイブ等の後に、それ以前から生きている古い記録処理（stale recorder）が書き込んで
//      ファイルを「復活」させたり内容を壊したりしないこと（SessionTranscriptChangedError で止まる）
//   2. ロック競合で一時的に待たされても、最初のプロンプトや書き込み順序が失われないこと
// 関連: chatRecordingService.ts（記録側）、sessionService.ts（アーカイブ側）、
// session-title-sidecar.ts（タイトルを別ファイル `.title.json` に保存する仕組み）。

const sessionId = '550e8400-e29b-41d4-a716-446655440000';

describe('archive fences legacy transcript writers', () => {
  let root: string;
  let service: SessionService;
  let livePath: string;
  let archivedPath: string;
  let liveTitlePath: string;
  let archivedTitlePath: string;

  // 【補足】テストごとに一時ディレクトリを作り、ライブ（通常）とアーカイブ先の
  // トランスクリプト/タイトルファイルのパスを計算しておく。アーカイブ先は同じディレクトリ配下の archive/。
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-archive-writer-'));
    service = new SessionService(root, {
      runtimeBaseDir: path.join(root, 'runtime'),
    });
    livePath = service.getSessionTranscriptPath(sessionId);
    archivedPath = path.join(
      path.dirname(livePath),
      'archive',
      path.basename(livePath),
    );
    liveTitlePath = livePath.replace(/\.jsonl$/, '.title.json');
    archivedTitlePath = archivedPath.replace(/\.jsonl$/, '.title.json');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  // 【補足】テスト用の ChatRecordingService を作るヘルパー。Config は必要なメソッドだけを持つ
  // 偽オブジェクトを `as unknown as Config` で型変換して渡している（TypeScript では構造が合わない
  // オブジェクトを強制的に型付けするとき unknown を経由する）。
  // resume を渡すと「既存セッションを再開した記録処理」として、既存レコードと末尾 UUID を引き継ぐ。
  function recorder(resume?: { records: ChatRecord[]; tail: string }) {
    return new ChatRecordingService(
      {
        getSessionId: () => sessionId,
        getProjectRoot: () => root,
        getCliVersion: () => 'test',
        storage: {
          getProjectDir: () => path.dirname(path.dirname(livePath)),
          getRuntimeBaseDir: () => path.join(root, 'runtime'),
        },
        getSessionService: () => service,
        getResumedSessionData: () =>
          resume
            ? {
                conversation: { messages: resume.records },
                lastCompletedUuid: resume.tail,
              }
            : undefined,
        getModel: () => 'test-model',
        getAuthType: () => 'openai',
        getApprovalMode: () => 'default',
      } as unknown as Config,
      undefined,
      false,
    );
  }

  // 【補足】プロンプトを 2 件記録してファイルに書き出し、その内容を返す共通の前準備。
  // 最初のプロンプトが自動的にセッションのタイトル（displayName）になることも確認している。
  async function seed() {
    const writer = recorder();
    writer.recordUserMessage([{ text: 'First prompt' }]);
    writer.recordUserMessage([{ text: 'Second prompt' }]);
    await writer.flush();
    const content = fs.readFileSync(livePath, 'utf8');
    expect(readSessionTitleSidecar(liveTitlePath)?.displayName).toBe(
      'First prompt',
    );
    return { writer, content };
  }

  // 【補足】別の SessionService インスタンス（＝別プロセスを想定）がアーカイブした後、
  // 元の記録処理がタイトル記録や flush をしても、ライブ側のファイルが再作成されず、
  // アーカイブ側の内容も変わらないことを確認。
  it('does not resurrect the active transcript or title after another service archives it', async () => {
    const { writer, content } = await seed();
    const other = new SessionService(root, {
      runtimeBaseDir: path.join(root, 'runtime'),
    });
    expect((await other.archiveSessions([sessionId])).archived).toEqual([
      sessionId,
    ]);

    await expect(
      writer.recordCustomTitle('Late automatic title', 'auto'),
    ).resolves.toBe(false);
    await expect(writer.flush()).rejects.toBeInstanceOf(
      SessionTranscriptChangedError,
    );
    expect(fs.existsSync(livePath)).toBe(false);
    expect(fs.existsSync(liveTitlePath)).toBe(false);
    expect(fs.readFileSync(archivedPath, 'utf8')).toBe(content);
    expect(readSessionTitleSidecar(archivedTitlePath)?.displayName).toBe(
      'First prompt',
    );
  });

  // 【補足】アーカイブ → 復元（unarchive）で同じファイルが戻ってきても、アーカイブ前から存在する
  // 記録処理（writer、および再開済みだが未書き込みの oldUnwrittenResume）は書き込めないままであること。
  // 一方、復元後に新しく再開した記録処理（restored）は正常に書き込め、末尾から正しく続くことを確認。
  it('fences a previously loaded recorder after explicit unarchive and permits a fresh resume', async () => {
    const { writer, content } = await seed();
    const records = content
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    const tail = records.at(-1)!.uuid;
    const oldUnwrittenResume = recorder({ records, tail });
    expect((await service.archiveSessions([sessionId])).archived).toEqual([
      sessionId,
    ]);
    expect((await service.unarchiveSessions([sessionId])).unarchived).toEqual([
      sessionId,
    ]);

    writer.recordUserMessage([{ text: 'Stale prompt' }]);
    await expect(writer.flush()).rejects.toBeInstanceOf(
      SessionTranscriptChangedError,
    );
    await expect(
      oldUnwrittenResume.recordCustomTitle('Also stale', 'auto'),
    ).resolves.toBe(false);
    expect(fs.readFileSync(livePath, 'utf8')).toBe(content);

    const restored = recorder({ records, tail });
    await expect(
      restored.recordCustomTitle('Restored title', 'manual'),
    ).resolves.toBe(true);
    await restored.flush();
    const title = JSON.parse(
      fs.readFileSync(livePath, 'utf8').trimEnd().split('\n').at(-1)!,
    ) as ChatRecord;
    expect(title).toMatchObject({ parentUuid: tail, subtype: 'custom_title' });
    expect(readSessionTitleSidecar(liveTitlePath)?.displayName).toBe(
      'Restored title',
    );
    expect(fs.existsSync(archivedPath)).toBe(false);
  });

  // 【補足】メッセージグループの削除（履歴編集）でも同様に、アーカイブ前の記録処理は
  // 書き込みリース（lease）を得られず、書き込み所有権も持たないことを確認。
  it('does not let a pre-archive recorder obtain a writer lease after restore', async () => {
    const { writer, content } = await seed();
    const before = await writer.getMessageGroups();
    expect(before.groups.length).toBeGreaterThan(0);
    expect((await service.archiveSessions([sessionId])).archived).toEqual([
      sessionId,
    ]);
    expect((await service.unarchiveSessions([sessionId])).unarchived).toEqual([
      sessionId,
    ]);

    await expect(
      writer.deleteMessageGroups({
        snapshot: before.snapshot,
        groupIds: [before.groups[0]!.id],
      }),
    ).rejects.toBeInstanceOf(SessionTranscriptChangedError);
    expect(writer.hasWriteOwnership()).toBe(false);
    expect(fs.readFileSync(livePath, 'utf8')).toBe(content);
  });

  // 【補足】アーカイブ後にアーカイブ側のコピーを削除しても、古い記録処理がファイルを
  // 新規作成して復活させないことを確認（世代が進んでいるのでフェンスが維持される）。
  it('keeps a completed archive fenced when the archived copy is later deleted', async () => {
    const { writer } = await seed();
    expect((await service.archiveSessions([sessionId])).archived).toEqual([
      sessionId,
    ]);
    expect((await service.removeSessions([sessionId])).removed).toEqual([
      sessionId,
    ]);

    await expect(
      writer.recordCustomTitle('Late title after delete', 'auto'),
    ).resolves.toBe(false);
    expect(fs.existsSync(livePath)).toBe(false);
    expect(fs.existsSync(liveTitlePath)).toBe(false);
    expect(fs.existsSync(archivedPath)).toBe(false);
  });

  // 【補足】他者がロックを持っている間は書き込みが保留され、ロック解放後の flush で
  // 最初のプロンプトとタイトルが失われずに書き出されることを確認。
  it('waits for an ordinary fence holder without losing a first prompt', async () => {
    fs.mkdirSync(path.dirname(livePath), { recursive: true });
    const lock = await acquireSessionArchiveWriteLock(livePath);
    const writer = recorder();
    try {
      writer.recordUserMessage([{ text: 'First prompt while busy' }]);
      expect(fs.existsSync(livePath)).toBe(false);
    } finally {
      await lock.release();
    }
    await writer.flush();
    expect(fs.readFileSync(livePath, 'utf8')).toContain(
      'First prompt while busy',
    );
    expect(readSessionTitleSidecar(liveTitlePath)?.displayName).toBe(
      'First prompt while busy',
    );
  });

  // 【補足】ロック競合が長引いた（900ms 待つ）場合でも、保留したプロンプトと解放後のプロンプトが
  // 順序どおり（2 件目の parentUuid が 1 件目の uuid を指す）に記録されることを確認。
  // `void flush.catch(() => {})` は、待っている間に未処理の Promise 拒否として警告されないようにするため。
  it('persists queued prompts in order after extended lock contention', async () => {
    fs.mkdirSync(path.dirname(livePath), { recursive: true });
    const lock = await acquireSessionArchiveWriteLock(livePath);
    const writer = recorder();
    writer.recordUserMessage([{ text: 'First prompt while busy' }]);
    const flush = writer.flush();
    void flush.catch(() => {});
    try {
      await delay(900);
      expect(fs.existsSync(livePath)).toBe(false);
    } finally {
      await lock.release();
    }
    await flush;

    writer.recordUserMessage([{ text: 'Second prompt after release' }]);
    await writer.flush();
    const records = fs
      .readFileSync(livePath, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ parentUuid: null, type: 'user' });
    expect(records[1]).toMatchObject({
      parentUuid: records[0]!.uuid,
      type: 'user',
    });
    expect(readSessionTitleSidecar(liveTitlePath)?.displayName).toBe(
      'First prompt while busy',
    );
  });

  // 【補足】タイトルファイルが欠けている状態でアーカイブ（または復元まで）した後、古い記録処理が
  // 新しいプロンプトを記録しても、タイトルファイルを勝手に作らず、トランスクリプトも変えないことを確認。
  // `as const` で配列要素をリテラル型 'archived' | 'restored' として扱っている。
  it.each(['archived', 'restored'] as const)(
    'does not let a stale recorder seed a missing title on a %s transcript',
    async (state) => {
      const { writer, content } = await seed();
      fs.rmSync(liveTitlePath);
      expect((await service.archiveSessions([sessionId])).archived).toEqual([
        sessionId,
      ]);
      if (state === 'restored') {
        expect(
          (await service.unarchiveSessions([sessionId])).unarchived,
        ).toEqual([sessionId]);
      }

      writer.recordUserMessage([{ text: 'Stale prompt' }]);
      expect(fs.existsSync(liveTitlePath)).toBe(false);
      await expect(writer.flush()).rejects.toBeInstanceOf(
        SessionTranscriptChangedError,
      );
      expect(fs.existsSync(livePath)).toBe(state === 'restored');
      expect(fs.existsSync(liveTitlePath)).toBe(false);
      expect(
        fs.readFileSync(state === 'restored' ? livePath : archivedPath, 'utf8'),
      ).toBe(content);
    },
  );

  // 【補足】最初のプロンプトを記録した時点ではロック中でタイトルを同期的に書けなくても、
  // 後で書き出すときに「2 件目」ではなく「最初のプロンプト」がタイトルになることを確認。
  it('keeps the first prompt label when its synchronous projection is busy', async () => {
    fs.mkdirSync(path.dirname(livePath), { recursive: true });
    const lock = await acquireSessionArchiveWriteLock(livePath);
    const writer = recorder();
    try {
      writer.recordUserMessage([{ text: 'First prompt' }]);
      expect(readSessionTitleSidecar(liveTitlePath)).toBeUndefined();
    } finally {
      await lock.release();
    }
    writer.recordUserMessage([{ text: 'Second prompt' }]);
    await writer.flush();
    expect(readSessionTitleSidecar(liveTitlePath)?.displayName).toBe(
      'First prompt',
    );
  });

  // 【補足】セッション再開時にタイトルが欠けていた場合、ロック競合後でも再開後のプロンプトではなく、
  // トランスクリプト中の本来の最初のプロンプトからタイトルが作られることを確認。
  it('seeds a resume from its actual first prompt after extended lock contention', async () => {
    const { content } = await seed();
    fs.rmSync(liveTitlePath);
    const records = content
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    const lock = await acquireSessionArchiveWriteLock(livePath);
    const resumed = recorder({ records, tail: records.at(-1)!.uuid });
    try {
      resumed.recordUserMessage([{ text: 'Prompt after resume' }]);
      await delay(900);
      expect(readSessionTitleSidecar(liveTitlePath)).toBeUndefined();
    } finally {
      await lock.release();
    }
    await resumed.flush();
    expect(fs.readFileSync(livePath, 'utf8')).toContain('Prompt after resume');
    expect(readSessionTitleSidecar(liveTitlePath)?.displayName).toBe(
      'First prompt',
    );
  });

  // 【補足】アーカイブ処理がファイル移動の直前（assertStorageUnchanged フック内）にいる最中に
  // タイトル記録を割り込ませる競合テスト。手順:
  //   1. フックで entered を解決し、resumed が解決されるまでアーカイブ処理を止めておく
  //   2. その隙にタイトル記録を開始し、resume() でアーカイブを再開させる
  //   3. アーカイブが成功し、タイトル記録は false（書き込まれない）になり、
  //      アーカイブ側の内容が変わらず、ライブ側に何も残らないことを確認
  // `let enter!: () => void` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('serializes a title queued while archive is inside the move boundary', async () => {
    const { writer, content } = await seed();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const archive = service.archiveSessions([sessionId], {
      async assertStorageUnchanged() {
        enter();
        await resumed;
      },
    });
    await entered;
    const lateTitle = writer.recordCustomTitle('Contending title', 'auto');
    resume();

    expect((await archive).archived).toEqual([sessionId]);
    await expect(lateTitle).resolves.toBe(false);
    expect(fs.readFileSync(archivedPath, 'utf8')).toBe(content);
    expect(fs.existsSync(livePath)).toBe(false);
    expect(fs.existsSync(liveTitlePath)).toBe(false);
  });
});

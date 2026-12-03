/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-team-runtime.ts（エージェントチームの永続化層）のテスト。
// チームの名簿（roster, config.json）とメンバーごとの受信箱（inbox, JSON ファイル）はディスク上に保存され、
// 複数のエージェント（並行実行される）がファイルロック（proper-lockfile）の中で読み書きする。
// 主な検証対象:
//   - 受信箱: メッセージの送信・読み出し・既読化（＝削除）、業務単位のバッチ読み出し、並行更新で消えないこと
//   - 名簿: メンバー予約時の色の割り当て、名前の正規化・重複回避、不正な名前やチーム状態の拒否
//   - 失敗の分類: AgentTeamReservationError の stage / code / commitState（書き込み済みか否か）
// 設定ディレクトリを一時ディレクトリに向けて、実ファイルを使って検証する。
import { ENV_CONFIG_DIR } from '../../config/brand.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetConfigHomeDirCache } from '../../utils/paths.js';

// 【補足】vi.hoisted() は、vi.mock() のファクトリ（ファイル先頭に巻き上げられて import より先に実行される）
// から参照できるよう、変数の初期化も同じく先頭へ巻き上げる仕組み。
// 普通の const で宣言すると、ファクトリ実行時にはまだ未初期化でエラーになる。
const properLockfileMocks = vi.hoisted(() => ({
  lock: vi.fn(),
}));

// 【補足】proper-lockfile の lock だけをスパイ可能なモックに差し替える。
// 既定では本物の lock をそのまま呼ぶ（mockImplementation(actual.lock)）ので通常のテストは実ロックで動く。
// 特定のテストだけ mockResolvedValueOnce で「ロック解放に失敗する」状況を作るための仕込み。
vi.mock('proper-lockfile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('proper-lockfile')>();
  properLockfileMocks.lock.mockImplementation(actual.lock);
  return {
    ...actual,
    lock: properLockfileMocks.lock,
  };
});

// 【補足】テスト対象の import は vi.mock の宣言より後に書かれているが、vi.mock は巻き上げられるため
// いずれにせよモック適用後のモジュールが読み込まれる。読みやすさのためにこの順にしている【推測】。
import {
  AgentTeamReservationError,
  ensureAgentTeam,
  getAgentTeamConfigPath,
  markTeamMessageRead,
  readAgentTeamConfig,
  readTeamInbox,
  reserveAgentTeamMember,
  sendTeamMessage,
} from './agent-team-runtime.js';

describe('agent team runtime', () => {
  let tempDir: string;

  // 【補足】テストごとに一時ディレクトリを設定ディレクトリにし（vi.stubEnv で環境変数を差し替え）、
  // 'session-team' というチームを作成しておく。ensureAgentTeam はリーダー（team-lead）を
  // 名簿の最初のメンバーとして登録する。
  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-agent-team-'));
    vi.stubEnv(ENV_CONFIG_DIR, tempDir);
    _resetConfigHomeDirCache();
    await ensureAgentTeam({
      teamName: 'session-team',
      leadSessionId: 'session-root',
    });
  });

  // 【補足】環境変数の差し替えを元に戻し、パスのキャッシュをクリアし、一時ディレクトリを削除する。
  afterEach(async () => {
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】業務情報（businessInfo）ごとのバッチ読み出しを検証する。
  // 受信箱に [業務1, 業務2, 業務1] の順でメッセージがあるとき、oneBusinessBatch: true で読むと
  // 先頭と同じ業務 1 のメッセージ 2 件だけが返り、業務 2 のものは未読として残る。
  // 異なる業務（別ターン・別モデル）の指示を 1 回のプロンプトにまとめて渡さないための仕組み。
  // あわせて、businessInfo と customContext がメッセージとともに保存・復元されることも確認する。
  it('persists business snapshots and reads only one billing batch atomically', async () => {
    const first = { version: '1', id: 'turn-1', model_key: 'ultimate' };
    const second = { version: '1', id: 'turn-2', model_key: 'auto' };
    const firstContext = { tenant: 'one' };
    const secondContext = { tenant: 'two' };
    const batches = [
      { businessInfo: first, customContext: firstContext },
      { businessInfo: second, customContext: secondContext },
      { businessInfo: first, customContext: firstContext },
    ];
    for (const batch of batches) {
      await sendTeamMessage({
        teamName: 'session-team',
        from: 'team-lead',
        to: 'worker',
        text: 'task',
        ...batch,
      });
    }
    const batch = await readTeamInbox({
      teamName: 'session-team',
      memberName: 'worker',
      unreadOnly: true,
      markRead: true,
      oneBusinessBatch: true,
    });
    expect(batch.map((message) => message.businessInfo)).toEqual([
      first,
      first,
    ]);
    expect(batch.map((message) => message.customContext)).toEqual([
      firstContext,
      firstContext,
    ]);
    const remaining = await readTeamInbox({
      teamName: 'session-team',
      memberName: 'worker',
      unreadOnly: true,
    });
    expect(remaining.map((message) => message.businessInfo)).toEqual([second]);
    expect(remaining.map((message) => message.customContext)).toEqual([
      secondContext,
    ]);
  });

  // 【補足】業務情報が同じでも customContext（テナント等）が異なるメッセージは、
  // 同じバッチにまとめないことを検証する。混ぜると別テナントの情報が同じプロンプトに入ってしまう。
  // `as const` は配列をタプル（各要素の型が固定された読み取り専用配列）として扱わせる指定で、
  // 分割代入 [text, customContext] の型を正確にするために付けている。
  it('does not batch messages with different customContext under one business snapshot', async () => {
    const business = { version: '1', id: 'turn-1', model_key: 'auto' };
    for (const [text, customContext] of [
      ['first', { tenant: 'one' }],
      ['second', { tenant: 'two' }],
    ] as const) {
      await sendTeamMessage({
        teamName: 'session-team',
        from: 'team-lead',
        to: 'worker',
        text,
        businessInfo: business,
        customContext,
      });
    }
    const batch = await readTeamInbox({
      teamName: 'session-team',
      memberName: 'worker',
      unreadOnly: true,
      markRead: true,
      oneBusinessBatch: true,
    });
    expect(batch.map((message) => message.text)).toEqual(['first']);
    const remaining = await readTeamInbox({
      teamName: 'session-team',
      memberName: 'worker',
      unreadOnly: true,
    });
    expect(remaining.map((message) => message.text)).toEqual(['second']);
  });

  // 【補足】メンバー予約時の表示色の割り当てを検証する。
  // 名簿に登録された順に 8 色（red, blue, ... cyan）を割り当て、9 人目は最初の red に戻る。
  // 名簿のメンバー数が 10 なのは、ensureAgentTeam で登録済みのリーダー 1 人 + 追加した 9 人のため。
  it('assigns teammate colors in roster order and cycles after eight members', async () => {
    const colors = [];
    for (let index = 0; index < 9; index++) {
      const reservation = await reserveAgentTeamMember({
        teamName: 'session-team',
        leadSessionId: 'session-root',
        member: {
          name: `worker-${index + 1}`,
          agentId: `agent-${index + 1}`,
          agentType: 'general-purpose',
          sessionId: 'session-root',
          status: 'running',
        },
      });
      colors.push(reservation.member.color);
    }

    expect(colors).toEqual([
      'red',
      'blue',
      'green',
      'yellow',
      'purple',
      'orange',
      'pink',
      'cyan',
      'red',
    ]);
    expect((await readAgentTeamConfig('session-team'))?.members).toHaveLength(
      10,
    );
  });

  // 【補足】メンバー名の正規化と重複回避を検証する。
  //   - 'reviewer' が既にいるとき 'Reviewer' を登録 → 大文字小文字を区別せず重複とみなし 'Reviewer-2'
  //   - 'code@reviewer' → '@' を '-' に置換して 'code-reviewer'（'@' は宛先指定の区切りと紛らわしいため【推測】）
  //   - 'code reviewer' → 空白はそのまま許可される
  it('normalizes names and appends a suffix for duplicates', async () => {
    await reserveAgentTeamMember({
      teamName: 'session-team',
      leadSessionId: 'session-root',
      member: {
        name: 'reviewer',
        agentId: 'agent-1',
        agentType: 'general-purpose',
        sessionId: 'session-root',
        status: 'running',
      },
    });

    const duplicate = await reserveAgentTeamMember({
      teamName: 'session-team',
      leadSessionId: 'session-root',
      member: {
        name: 'Reviewer',
        agentId: 'agent-2',
        agentType: 'general-purpose',
        sessionId: 'session-root',
        status: 'running',
      },
    });
    const normalized = await reserveAgentTeamMember({
      teamName: 'session-team',
      leadSessionId: 'session-root',
      member: {
        name: 'code@reviewer',
        agentId: 'agent-3',
        agentType: 'general-purpose',
        sessionId: 'session-root',
        status: 'running',
      },
    });
    const spaced = await reserveAgentTeamMember({
      teamName: 'session-team',
      leadSessionId: 'session-root',
      member: {
        name: 'code reviewer',
        agentId: 'agent-4',
        agentType: 'general-purpose',
        sessionId: 'session-root',
        status: 'running',
      },
    });

    expect(duplicate.member.name).toBe('Reviewer-2');
    expect(normalized.member.name).toBe('code-reviewer');
    expect(spaced.member.name).toBe('code reviewer');
  });

  // 【補足】登録を拒否すべき名前を検証する。
  //   - 改行などの制御文字を含む名前 → invalid_member_name（メッセージのタグやログを壊すため）
  //   - 'main' → reserved_member_name（SendMessage で 'main' はメイン会話への宛先として予約されているため）
  // いずれも検証段階（roster_validate）で失敗し、名簿には何も書き込まれない（commitState: 'not_written'）。
  it('rejects control characters and the main recipient name', async () => {
    const reserve = (name: string, agentId: string) =>
      reserveAgentTeamMember({
        teamName: 'session-team',
        leadSessionId: 'session-root',
        member: {
          name,
          agentId,
          agentType: 'general-purpose',
          sessionId: 'session-root',
          status: 'running',
        },
      });

    await expect(reserve('bad\nname', 'agent-1')).rejects.toMatchObject({
      name: 'AgentTeamReservationError',
      stage: 'roster_validate',
      code: 'invalid_member_name',
      commitState: 'not_written',
    });
    await expect(reserve('main', 'agent-2')).rejects.toMatchObject({
      name: 'AgentTeamReservationError',
      stage: 'roster_validate',
      code: 'reserved_member_name',
      commitState: 'not_written',
    });
  });

  // 【補足】チームがまだ作成されていない（名簿ファイルが無い）状態でメンバー登録しようとすると、
  // 名簿読み込み段階（roster_read）で team_not_found として失敗することを検証する。
  it('rejects member registration before the session team is initialized', async () => {
    await expect(
      reserveAgentTeamMember({
        teamName: 'missing-team',
        leadSessionId: 'session-root',
        member: {
          name: 'reviewer',
          agentId: 'agent-1',
          agentType: 'general-purpose',
          sessionId: 'session-root',
          status: 'running',
        },
      }),
    ).rejects.toMatchObject({
      name: 'AgentTeamReservationError',
      stage: 'roster_read',
      code: 'team_not_found',
      commitState: 'not_written',
    });
  });

  // 【補足】名簿の所有者（leadSessionId）と異なるセッションからの登録は、
  // lead_session_mismatch として拒否されることを検証する。別セッションのチームを乗っ取れないようにするため。
  it('classifies a roster owned by a different lead session', async () => {
    await expect(
      reserveAgentTeamMember({
        teamName: 'session-team',
        leadSessionId: 'another-session',
        member: {
          name: 'reviewer',
          agentId: 'agent-1',
          agentType: 'general-purpose',
          sessionId: 'another-session',
          status: 'running',
        },
      }),
    ).rejects.toMatchObject({
      name: 'AgentTeamReservationError',
      stage: 'roster_validate',
      code: 'lead_session_mismatch',
      commitState: 'not_written',
    });
  });

  // 【補足】名簿ファイルが壊れた JSON の場合、roster_parse_failed として分類されること、
  // かつエラーメッセージにファイルの中身（'{invalid'）が含まれないことを検証する。
  // ファイル内容をそのままエラーに出すと、ログやモデルへの出力に機密情報が漏れる可能性があるため。
  // try 内で成功してしまったら明示的に throw して、catch 側の検証で失敗させる書き方になっている。
  it('classifies invalid roster JSON without exposing file contents', async () => {
    await writeFile(getAgentTeamConfigPath('session-team'), '{invalid', 'utf8');

    try {
      await reserveAgentTeamMember({
        teamName: 'session-team',
        leadSessionId: 'session-root',
        member: {
          name: 'reviewer',
          agentId: 'agent-1',
          agentType: 'general-purpose',
          sessionId: 'session-root',
          status: 'running',
        },
      });
      throw new Error('Expected teammate reservation to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(AgentTeamReservationError);
      expect(error).toMatchObject({
        stage: 'roster_read',
        code: 'roster_parse_failed',
        commitState: 'not_written',
      });
      expect((error as Error).message).not.toContain('{invalid');
    }
  });

  // 【補足】名簿への書き込みは成功したが、その後のロック解放だけが失敗したケースを検証する。
  // このとき commitState: 'written'（＝書き込み済み）として報告し、
  // getReservedAgentIdForRollback() で予約済みの agentId を取り出せるようにする。
  // 呼び出し側はこの ID を使って名簿から予約を取り消し（ロールバック）、中途半端な登録が残らないようにする。
  it('exposes a committed reservation for rollback when lock release fails', async () => {
    // 【補足】lock() が返す「解放関数」を、EIO エラーを投げる関数に差し替える（この 1 回だけ）。
    properLockfileMocks.lock.mockResolvedValueOnce(async () => {
      throw Object.assign(new Error('release failed'), { code: 'EIO' });
    });

    try {
      await reserveAgentTeamMember({
        teamName: 'session-team',
        leadSessionId: 'session-root',
        member: {
          name: 'reviewer',
          agentId: 'agent-1',
          agentType: 'general-purpose',
          sessionId: 'session-root',
          status: 'running',
        },
      });
      throw new Error('Expected teammate reservation to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(AgentTeamReservationError);
      expect(error).toMatchObject({
        stage: 'lock_release',
        code: 'roster_lock_release_failed',
        commitState: 'written',
      });
      expect(
        (error as AgentTeamReservationError).getReservedAgentIdForRollback(),
      ).toBe('agent-1');
    }

    expect(await readAgentTeamConfig('session-team')).toMatchObject({
      members: expect.arrayContaining([
        expect.objectContaining({ agentId: 'agent-1' }),
      ]),
    });
  });

  // 【補足】メッセージ ID が UUID v4 形式であることを検証する。
  // 連番やタイムスタンプだと、並行して送られたメッセージ同士で ID が衝突する恐れがあるため。
  it('uses a UUID for each mailbox message identity', async () => {
    const message = await sendTeamMessage({
      teamName: 'session-team',
      from: 'team-lead',
      to: 'reviewer',
      text: 'Review the current implementation.',
    });

    expect(message.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  // 【補足】markRead: true で読んだメッセージは、受信箱ファイルから削除されることを検証する。
  // read フラグを立てて残すのではなく削除する実装なので、unreadOnly 無しで読んでも空になる。
  // 受信箱ファイルが際限なく大きくならないようにするための設計。
  it('removes messages consumed while reading the inbox', async () => {
    const first = await sendTeamMessage({
      teamName: 'session-team',
      from: 'team-lead',
      to: 'reviewer',
      text: 'Review the API contract.',
    });
    const second = await sendTeamMessage({
      teamName: 'session-team',
      from: 'team-lead',
      to: 'reviewer',
      text: 'Review the tests.',
    });

    await expect(
      readTeamInbox({
        teamName: 'session-team',
        memberName: 'reviewer',
        unreadOnly: true,
        markRead: true,
      }),
    ).resolves.toEqual([first, second]);
    await expect(
      readTeamInbox({
        teamName: 'session-team',
        memberName: 'reviewer',
      }),
    ).resolves.toEqual([]);
  });

  // 【補足】markTeamMessageRead で特定の 1 件だけを既読化（削除）し、他の未読メッセージは残ることを検証する。
  it('removes one delivered message and preserves other unread messages', async () => {
    const delivered = await sendTeamMessage({
      teamName: 'session-team',
      from: 'team-lead',
      to: 'reviewer',
      text: 'Review the API contract.',
    });
    const pending = await sendTeamMessage({
      teamName: 'session-team',
      from: 'team-lead',
      to: 'reviewer',
      text: 'Review the tests.',
    });

    await markTeamMessageRead({
      teamName: 'session-team',
      memberName: 'reviewer',
      messageId: delivered.id,
    });

    await expect(
      readTeamInbox({
        teamName: 'session-team',
        memberName: 'reviewer',
      }),
    ).resolves.toEqual([pending]);
  });

  // 【補足】既読化と新規送信が同時に起きても、新しいメッセージが失われないことを検証する。
  // ロックなしで「読む → 変更 → 書く」を並行すると、片方の書き込みがもう片方を上書きして消してしまう
  // （lost update）。ファイルロックで直列化されていることをこのテストで担保する。
  // `const [, pending]` は配列の 1 要素目を読み捨て、2 要素目だけを受け取る分割代入。
  it('does not drop a message sent while another message is acknowledged', async () => {
    const delivered = await sendTeamMessage({
      teamName: 'session-team',
      from: 'team-lead',
      to: 'reviewer',
      text: 'Review the API contract.',
    });

    const [, pending] = await Promise.all([
      markTeamMessageRead({
        teamName: 'session-team',
        memberName: 'reviewer',
        messageId: delivered.id,
      }),
      sendTeamMessage({
        teamName: 'session-team',
        from: 'team-lead',
        to: 'reviewer',
        text: 'Review the tests.',
      }),
    ]);

    await expect(
      readTeamInbox({
        teamName: 'session-team',
        memberName: 'reviewer',
      }),
    ).resolves.toEqual([pending]);
  });
});

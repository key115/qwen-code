/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: store.ts（ワークスペースエージェントの永続ストア）の単体テスト。
// ストアはプロジェクトごとのランタイムディレクトリ配下 (agent-host/) に次の JSON を持つ:
// - workspace.json: ワークスペース ID と A2A の権限付与など
// - agents.json: エージェント名簿（名前・実行場所 execution・有効/引退状態など）
// - hosts.json: Agent Host（エージェントを実行する別マシン／別プロセスのワーカー）の登録情報
// すべての書き込みはプロセス間ロック（proper-lockfile）の下で行い、スキーマのバージョン違いや破損は
// 空扱いせず拒否する（フェイルクローズ）。
// テストは大きく 3 群:
// 1. 'agent versioned store': スキーマ検証、トランザクション、Agent Host の登録 (enroll) と心拍 (heartbeat)
// 2. 'removing and replacing an Agent Host': Host の削除・置き換え (Replace) と、エージェント割り当ての移動
// 3. 'retiring an agent': エージェントの引退・有効化の状態遷移
// 本体の利用者: packages/cli/src/serve/routes/agent-hosts.ts（Host の登録 API）、
// packages/cli/src/serve/routes/workspace-agents.ts（名簿の管理 API）など。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Storage } from '../../config/storage.js';
import { mockCompromisedLock } from '../../test-utils/mock-compromised-lock.js';
import {
  getAgentsFilePath,
  getAgentHostsFilePath,
  getWorkspaceFilePath,
  AgentSchemaVersionError,
  AgentHostReplacementProgramError,
  readWorkspaceAgents,
  readAgentWorkspace,
  removeAgentHost,
  retireWorkspaceAgent,
  setWorkspaceAgentEnabled,
  updateWorkspaceAgent,
  issueAgentHostEnrollment,
  enrollAgentHost,
  isAgentHostEnrollmentRefusal,
  heartbeatAgentHost,
  normalizeHostProgramProbes,
  readAgentHosts,
  isAgentAddressable,
  updateWorkspaceAgents,
  withAgentStoreTransaction,
} from './store.js';
import {
  AGENT_HOST_ALREADY_ENROLLED,
  AGENT_HOST_REPLACEMENT_REQUIRED,
  AGENTS_SCHEMA_VERSION,
  hostAvailablePrograms,
  hostOffersProgram,
  type WorkspaceAgent,
} from './types.js';

// 【補足】fs.rename の失敗を注入するための共有状態。ストアは「一時ファイルに書いてから rename で置き換える」
// 原子的書き込み (atomic write) を使うので、rename を失敗させれば「ファイル書き込みの途中失敗」を再現できる。
// - path: 失敗させたい書き込み先（rename の第 2 引数）。undefined なら注入しない
// - skip: 何回目まで成功させるか（0 なら最初の rename で失敗。1 なら 1 回成功させて 2 回目で失敗）
// vi.mock のファクトリから参照するため vi.hoisted で巻き上げて定義している。
const renameFailure = vi.hoisted(() => ({
  path: undefined as string | undefined,
  skip: 0,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (args[1] === renameFailure.path && renameFailure.skip-- <= 0) {
        throw new Error('binding write failed');
      }
      return actual.rename(...args);
    },
  };
});

// 【補足】テスト用のプロジェクトルート（実在不要。ハッシュ化されてランタイムディレクトリ内の保存先が決まる）と、
// 名簿に入れるテスト用エージェント ALICE / BOB。
const PROJECT_ROOT = '/agent-store-test-project';
const ALICE: WorkspaceAgent = { id: 'ag_alice', name: 'alice', createdAt: 1 };
const BOB: WorkspaceAgent = { id: 'ag_bob', name: 'bob', createdAt: 1 };

// 【補足】ストアの API を通さずに JSON を直接書き込むヘルパー。新しいスキーマや旧形式・破損したファイルを
// 用意して、読み取り側の検証を試すために使う。
async function writeRaw(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value));
}

// 【補足】スキーマのバージョン管理・トランザクション・Agent Host の登録まわりのテスト群。
describe('agent versioned store', () => {
  let runtimeDir: string;

  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-store-test-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】検証内容: より新しいスキーマバージョンの workspace.json は AgentSchemaVersionError で拒否すること。
  // 古いビルドが新しい形式を誤解して上書きし、データを壊すのを防ぐ。
  it('fails closed on a newer workspace schema', async () => {
    await readAgentWorkspace(PROJECT_ROOT);
    await writeRaw(getWorkspaceFilePath(PROJECT_ROOT), {
      schemaVersion: AGENTS_SCHEMA_VERSION + 1,
      workspaceId: 'ws_newer',
    });

    await expect(readAgentWorkspace(PROJECT_ROOT)).rejects.toBeInstanceOf(
      AgentSchemaVersionError,
    );
  });

  // 【補足】検証内容: 現行バージョンでも中身が不正（workspaceId の形式違反）なら Malformed として拒否すること。
  it('fails closed on a malformed current workspace schema', async () => {
    await writeRaw(getWorkspaceFilePath(PROJECT_ROOT), {
      schemaVersion: AGENTS_SCHEMA_VERSION,
      workspaceId: 'not a valid id',
    });

    await expect(readAgentWorkspace(PROJECT_ROOT)).rejects.toThrow(
      /Malformed agent workspace record/,
    );
  });

  // 【補足】検証内容: agents.json についても、新しいスキーマは拒否すること。
  it('fails closed on a newer agents schema', async () => {
    await readAgentWorkspace(PROJECT_ROOT);
    await writeRaw(getAgentsFilePath(PROJECT_ROOT), {
      schemaVersion: AGENTS_SCHEMA_VERSION + 1,
      agents: [],
    });

    await expect(readWorkspaceAgents(PROJECT_ROOT)).rejects.toBeInstanceOf(
      AgentSchemaVersionError,
    );
  });

  // 【補足】検証内容: 初回アクセスで ws_ で始まるワークスペース ID を持つ記録を作り、名簿は空配列であること。
  it('creates the workspace record and an empty roster on first use', async () => {
    const workspace = await readAgentWorkspace(PROJECT_ROOT);
    expect(workspace).toEqual({
      schemaVersion: AGENTS_SCHEMA_VERSION,
      workspaceId: expect.stringMatching(/^ws_/),
    });
    await expect(readWorkspaceAgents(PROJECT_ROOT)).resolves.toEqual([]);
  });

  // 【補足】検証内容: 以前の設計（スレッド方式）のストアが書いた余分な項目 (nextRunSequence, hostSessionId) を
  // 含む記録も読めること（後方互換）。名簿側の description / maxConcurrentRuns も保持される。
  it('reads a workspace record written by the thread-era store', async () => {
    // Those records also carried a run counter and a host-session claim; both
    // are ignored now, and the grants beside them still load.
    //
    // 日本語
    // これらのレコードには以前、実行回数とホストセッションの確保情報もありました。
    // 現在はどちらも無視しますが、同じレコードにある権限付与は引き続き読み込みます。
    await writeRaw(getWorkspaceFilePath(PROJECT_ROOT), {
      schemaVersion: AGENTS_SCHEMA_VERSION,
      workspaceId: 'ws_legacy',
      nextRunSequence: 7,
      hostSessionId: 'session-1',
    });
    await writeRaw(getAgentsFilePath(PROJECT_ROOT), {
      schemaVersion: AGENTS_SCHEMA_VERSION,
      agents: [
        { ...ALICE, description: 'Reviews builds', maxConcurrentRuns: 2 },
      ],
    });

    await expect(readAgentWorkspace(PROJECT_ROOT)).resolves.toMatchObject({
      workspaceId: 'ws_legacy',
    });
    await expect(readWorkspaceAgents(PROJECT_ROOT)).resolves.toMatchObject([
      { id: ALICE.id, description: 'Reviews builds', maxConcurrentRuns: 2 },
    ]);
  });

  // 【補足】検証内容: スキーマバージョンを持たない旧形式（エージェント配列そのもの）は推測で移行せず拒否し、
  // ファイルも書き換えずに残すこと（唯一のコピーを失わないため）。
  it('refuses a pre-release (v0) roster instead of guessing at it', async () => {
    await writeRaw(getAgentsFilePath(PROJECT_ROOT), [ALICE]);

    await expect(readWorkspaceAgents(PROJECT_ROOT)).rejects.toBeInstanceOf(
      AgentSchemaVersionError,
    );
    // Left as it was: it is the only copy of that roster.
    //
    // 日本語
    // この名簿の唯一のコピーなので、元のまま残します。
    expect(
      JSON.parse(await fs.readFile(getAgentsFilePath(PROJECT_ROOT), 'utf8')),
    ).toEqual([ALICE]);
  });

  // 【補足】検証内容: トランザクション内から再びロックを取る操作 (readWorkspaceAgents) を呼ぶと、
  // 待ち続けるデッドロックではなく即座に例外になること。入れ子は AsyncLocalStorage で検出している。
  it('rejects nested workspace transactions instead of deadlocking', async () => {
    await expect(
      withAgentStoreTransaction(PROJECT_ROOT, () =>
        readWorkspaceAgents(PROJECT_ROOT),
      ),
    ).rejects.toThrow(/Nested agent workspace transactions/);
  });

  // 【補足】検証内容: ロックが途中で「奪われた (compromised)」扱いになっても、書き込み済みの結果は保たれ、
  // 解放時のエラー (ERELEASED) でトランザクション全体が失敗しないこと。
  // mockCompromisedLock（packages/core/src/test-utils/mock-compromised-lock.ts）が次の lock 呼び出しで
  // その状況を再現する。spy は finally で必ず元に戻す。
  it('keeps a transaction result when its workspace lock is compromised', async () => {
    const { lockSpy, getOnCompromised } = mockCompromisedLock();
    try {
      await expect(
        updateWorkspaceAgents(PROJECT_ROOT, () => [ALICE]),
      ).resolves.toEqual([ALICE]);
      expect(getOnCompromised()).toBeTypeOf('function');
    } finally {
      lockSpy.mockRestore();
    }
    await expect(readWorkspaceAgents(PROJECT_ROOT)).resolves.toEqual([ALICE]);
  });

  // 【補足】検証内容: 登録済み Host が正しい秘密値で心拍 (heartbeat) を送り、そこに新しい登録トークンが
  // 添えられていた場合、Host はそのまま維持され、トークンは消費されて他の Host の登録には使えなくなること。
  // （Host が登録コマンドを再実行した場合などを想定）
  it('consumes a fresh enrollment token without replacing a valid host', async () => {
    const first = await issueAgentHostEnrollment(PROJECT_ROOT);
    const enrolled = await enrollAgentHost(PROJECT_ROOT, {
      token: first.token,
      name: 'worker',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
    });
    const fresh = await issueAgentHostEnrollment(PROJECT_ROOT);

    await expect(
      heartbeatAgentHost(PROJECT_ROOT, enrolled.host.id, enrolled.secret, {
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
        enrollmentToken: fresh.token,
      }),
    ).resolves.toMatchObject({ id: enrolled.host.id });
    await expect(
      enrollAgentHost(PROJECT_ROOT, {
        token: fresh.token,
        name: 'other',
        workspaceCwd: '/other',
        providers: ['Qwen Code ACP'],
      }),
    ).rejects.toThrow('Invalid or expired Agent Host enrollment token.');
  });

  // 【補足】検証内容: Host が自分で生成・保存した秘密値 (secret) を提案して登録できること。
  // 応答が失われて同じ登録要求が再送された場合（使用済みトークンでも新しいトークンでも）、新しい Host は作らず
  // 最初の登録と同じ結果を返すこと（冪等性）。新しいトークンは消費されず別の Host に使えること。
  // ストアは秘密値のハッシュしか持たないので、Host 側が秘密値を先に保存しておく設計になっている。
  it('enrolls with the secret the Host proposes, and answers a repeat of it as that enrollment', async () => {
    const proposed = 'p'.repeat(43);
    const first = await issueAgentHostEnrollment(PROJECT_ROOT);
    const input = {
      token: first.token,
      name: 'worker',
      workspaceCwd: '/worker',
      providers: ['qwen'],
      secret: proposed,
    };
    const enrolled = await enrollAgentHost(PROJECT_ROOT, input);
    expect(enrolled.secret).toBe(proposed);
    await expect(
      heartbeatAgentHost(PROJECT_ROOT, enrolled.host.id, proposed, {
        workspaceCwd: '/worker',
        providers: ['qwen'],
      }),
    ).resolves.toMatchObject({ id: enrolled.host.id });

    // The answer was lost and the Host sends the same enrollment again,
    // with the spent token or a fresh one.
    //
    // 日本語
    // 応答が失われたため、Host が同じ登録要求を再送します。
    const repeat = { host: { id: enrolled.host.id }, secret: proposed };
    await expect(enrollAgentHost(PROJECT_ROOT, input)).resolves.toMatchObject(
      repeat,
    );
    const fresh = await issueAgentHostEnrollment(PROJECT_ROOT);
    await expect(
      enrollAgentHost(PROJECT_ROOT, { ...input, token: fresh.token }),
    ).resolves.toMatchObject(repeat);
    expect((await readAgentHosts(PROJECT_ROOT)).map((host) => host.id)).toEqual(
      [enrolled.host.id],
    );

    // The fresh token stays unspent for another Host.
    //
    // 日本語
    // 新しいトークンは未使用のまま、別の Host に使えます。
    await expect(
      enrollAgentHost(PROJECT_ROOT, {
        token: fresh.token,
        name: 'other',
        workspaceCwd: '/other',
        providers: ['qwen'],
      }),
    ).resolves.toMatchObject({ host: { name: 'other' } });
  });

  // 【補足】検証内容: 提案された秘密値の形式（43〜128 文字の base64url）に合わないものは拒否し、
  // その際トークンは消費しない（同じトークンで正しく登録し直せる）こと。
  it.each([
    ['too short', 'p'.repeat(42)],
    ['not base64url', `${'p'.repeat(42)}=`],
    ['too long', 'p'.repeat(129)],
  ])(
    'refuses a proposed secret that is %s, without spending the token',
    async (_label, secret) => {
      const { token } = await issueAgentHostEnrollment(PROJECT_ROOT);
      const input = {
        token,
        name: 'worker',
        workspaceCwd: '/worker',
        providers: ['qwen'],
      };
      await expect(
        enrollAgentHost(PROJECT_ROOT, { ...input, secret }),
      ).rejects.toThrow('Invalid Agent Host enrollment.');
      await expect(enrollAgentHost(PROJECT_ROOT, input)).resolves.toMatchObject(
        { host: { name: 'worker' } },
      );
    },
  );

  // 【補足】検証内容: 発行から 15 分（HOST_ENROLLMENT_TTL_MS）を過ぎたトークンは拒否されること。
  // vi.useFakeTimers({ toFake: ['Date'] }) で Date だけを偽装し、setSystemTime で 16 分後に進めている。
  // 拒否 (refusal) と判定されるので、Host は使われなかった秘密値を破棄してよい。
  it('refuses a token once it expired', async () => {
    const { token } = await issueAgentHostEnrollment(PROJECT_ROOT);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 16 * 60_000);
      const error = await enrollAgentHost(PROJECT_ROOT, {
        token,
        name: 'worker',
        workspaceCwd: '/worker',
        providers: ['qwen'],
        secret: 'p'.repeat(43),
      }).catch((failure: unknown) => failure);
      expect(error).toHaveProperty(
        'message',
        'Invalid or expired Agent Host enrollment token.',
      );
      // A refusal, so the Host drops a secret that enrolled nothing.
      //
      // 日本語
      // 登録が拒否されたので、Host はどの登録にも使われなかった秘密値を破棄します。
      expect(isAgentHostEnrollmentRefusal(error)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】検証内容: 登録済みの秘密値を持つ再送は、名前が長すぎるなど他の項目が不正でも最初の登録結果を返すこと。
  it('answers a repeat even when the rest of the request would be refused', async () => {
    // A retry with another name must not lose the answer to the first.
    //
    // 日本語
    // 別の名前で再試行しても、最初の要求に対する応答が失われてはいけません。
    const secret = 'p'.repeat(43);
    const input = {
      token: (await issueAgentHostEnrollment(PROJECT_ROOT)).token,
      name: 'worker',
      workspaceCwd: '/worker',
      providers: ['qwen'],
      secret,
    };
    const enrolled = await enrollAgentHost(PROJECT_ROOT, input);

    await expect(
      enrollAgentHost(PROJECT_ROOT, { ...input, name: 'n'.repeat(81) }),
    ).resolves.toMatchObject({ host: { id: enrolled.host.id }, secret });
  });

  // 【補足】検証内容: 名前・作業ディレクトリ・プロバイダーが不正な要求はそれぞれのメッセージで拒否し、
  // トークンは消費しないこと。`satisfies` は値が型に適合するかだけを検査し、推論された型自体は変えない演算子。
  it('refuses a request it cannot take, with a valid token left unspent', async () => {
    const { token } = await issueAgentHostEnrollment(PROJECT_ROOT);
    const input = {
      token,
      name: 'worker',
      workspaceCwd: '/worker',
      providers: ['qwen'],
      secret: 'p'.repeat(43),
    };
    for (const [refused, message] of [
      [{ ...input, name: '' }, 'Invalid Agent Host enrollment.'],
      [{ ...input, workspaceCwd: '' }, 'Invalid Agent Host workspace.'],
      [{ ...input, providers: [] }, 'Invalid Agent Host providers.'],
    ] satisfies Array<[typeof input, string]>) {
      await expect(enrollAgentHost(PROJECT_ROOT, refused)).rejects.toThrow(
        message,
      );
    }
    await expect(enrollAgentHost(PROJECT_ROOT, input)).resolves.toMatchObject({
      host: { name: 'worker' },
    });
  });

  // 【補足】検証内容: 登録の「拒否」(isAgentHostEnrollmentRefusal が true) と、I/O エラーなどの一時的な失敗を
  // 区別できること。Host は拒否なら秘密値を破棄し、一時的失敗なら（実は登録済みかもしれないので）保持して再試行する。
  it('marks the enrollments it refuses, and only those', async () => {
    const input = {
      token: 'spent',
      name: 'worker',
      workspaceCwd: '/worker',
      providers: ['qwen'],
    };
    for (const refused of [
      input,
      { ...input, secret: 'short' },
      { ...input, name: '' },
      { ...input, workspaceCwd: '' },
      { ...input, providers: [] },
    ]) {
      const error = await enrollAgentHost(PROJECT_ROOT, refused).catch(
        (failure: unknown) => failure,
      );
      expect(isAgentHostEnrollmentRefusal(error)).toBe(true);
    }
    expect(isAgentHostEnrollmentRefusal(new Error('EIO'))).toBe(false);
  });

  // 【補足】検証内容: 秘密値なしの不正な要求は、ロックもストア作成もせずに拒否すること
  // （未認証の経路なので、攻撃者に無駄なファイル作成をさせない）。
  it('refuses an invalid request without a secret before touching the store', async () => {
    // Without a secret it cannot be a repeat, and the route is
    // unauthenticated: no lock taken, no store created.
    //
    // 日本語
    // 秘密値がなければ既存の登録の再試行とは判断できません。この経路は
    // 未認証なので、ロックを取らず、ストアも作成しません。
    const error = await enrollAgentHost(PROJECT_ROOT, {
      token: 'any',
      name: '',
      workspaceCwd: '/worker',
      providers: ['qwen'],
    }).catch((failure: unknown) => failure);

    expect(error).toHaveProperty('message', 'Invalid Agent Host enrollment.');
    expect(isAgentHostEnrollmentRefusal(error)).toBe(true);
    await expect(
      fs.access(getWorkspaceFilePath(PROJECT_ROOT)),
    ).rejects.toThrow();
  });

  // 【補足】検証内容: 未登録の秘密値と無効なトークンの組では登録できないこと。
  it('does not answer a secret it never enrolled without a valid token', async () => {
    await expect(
      enrollAgentHost(PROJECT_ROOT, {
        token: 'spent',
        name: 'worker',
        workspaceCwd: '/worker',
        providers: ['qwen'],
        secret: 'p'.repeat(43),
      }),
    ).rejects.toThrow('Invalid or expired Agent Host enrollment token.');
  });

  // 【補足】検証内容: プロトコル v2 の心拍では、Host で使えるプログラム（qwen / claude / codex）の調査結果
  // (programs) を保存し、available なものだけが利用可能と判定されること。v1 の心拍に戻ると programs と
  // protocol を消し、旧来の providers 文字列から推定する（'Qwen Code ACP' → qwen のみ）こと。
  it('stores a v2 Host program probe and forgets it when the Host drops back to v1', async () => {
    const first = await issueAgentHostEnrollment(PROJECT_ROOT);
    const enrolled = await enrollAgentHost(PROJECT_ROOT, {
      token: first.token,
      name: 'mac',
      workspaceCwd: '/worker',
      providers: ['qwen'],
    });
    const programs = [
      { program: 'qwen' as const, available: true },
      { program: 'claude' as const, available: true, version: '2.1.0' },
      { program: 'codex' as const, available: false, reason: 'missing' },
    ];

    const host = await heartbeatAgentHost(
      PROJECT_ROOT,
      enrolled.host.id,
      enrolled.secret,
      { workspaceCwd: '/worker', providers: [], programs, protocol: 2 },
    );
    expect(host).toMatchObject({ programs, protocol: 2, providers: [] });
    expect(hostAvailablePrograms(host!)).toEqual(['qwen', 'claude']);
    expect((await readAgentHosts(PROJECT_ROOT))[0]).toMatchObject({
      programs,
      protocol: 2,
    });

    const v1 = await heartbeatAgentHost(
      PROJECT_ROOT,
      enrolled.host.id,
      enrolled.secret,
      { workspaceCwd: '/worker', providers: ['Qwen Code ACP'] },
    );
    expect(v1?.programs).toBeUndefined();
    expect(v1?.protocol).toBeUndefined();
    expect(hostOffersProgram(v1!, 'qwen')).toBe(true);
    expect(hostOffersProgram(v1!, 'claude')).toBe(false);
  });

  // 【補足】検証内容: 同じプログラムの重複は後のものを採用し、長すぎる version は 200 文字に切り詰め、
  // 未知のプログラム (vim) や配列でない入力は undefined（不正）として扱うこと。
  it('normalizes a Host program probe and rejects unknown programs', () => {
    expect(
      normalizeHostProgramProbes([
        { program: 'claude', available: false },
        { program: 'claude', available: true, version: 'v'.repeat(500) },
      ]),
    ).toEqual([
      { program: 'claude', available: true, version: 'v'.repeat(200) },
    ]);
    expect(
      normalizeHostProgramProbes([{ program: 'vim', available: true }]),
    ).toBeUndefined();
    expect(normalizeHostProgramProbes('qwen')).toBeUndefined();
  });

  // 【補足】検証内容: 誤った秘密値の心拍は認証失敗 (undefined) になり、添えられた新しいトークンは消費されないこと。
  // そのトークンで改めて登録（置き換え）できる。
  it('keeps a fresh enrollment token when the saved credential is invalid', async () => {
    const first = await issueAgentHostEnrollment(PROJECT_ROOT);
    const enrolled = await enrollAgentHost(PROJECT_ROOT, {
      token: first.token,
      name: 'worker',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
    });
    const fresh = await issueAgentHostEnrollment(PROJECT_ROOT);

    await expect(
      heartbeatAgentHost(PROJECT_ROOT, enrolled.host.id, 'invalid', {
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
        enrollmentToken: fresh.token,
      }),
    ).resolves.toBeUndefined();
    await expect(
      enrollAgentHost(PROJECT_ROOT, {
        token: fresh.token,
        name: 'replacement',
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
      }),
    ).resolves.toMatchObject({ host: { name: 'replacement' } });
  });
});

// 【補足】Host の削除と置き換え (Replace) のテスト群。置き換えは「古い Host を指定して発行したトークン」で
// 新しい Host を登録し、古い Host に割り当てられていたエージェントを新しい Host へ移す操作。
// 置き換えは hosts.json と agents.json の 2 ファイルにまたがるため、途中失敗からの再試行が重要になる。
describe('removing and replacing an Agent Host', () => {
  let runtimeDir: string;

  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-host-test-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】トークン発行と登録をまとめたヘルパー。supersedesHostId を渡すと置き換え用のトークンになる。
  const enroll = async (
    name: string,
    supersedesHostId?: string,
    providers = ['Qwen Code ACP'],
  ) => {
    const { token } = await issueAgentHostEnrollment(
      PROJECT_ROOT,
      supersedesHostId,
    );
    return enrollAgentHost(PROJECT_ROOT, {
      token,
      name,
      workspaceCwd: '/worker',
      providers,
    });
  };

  // 【補足】検証内容: Host を削除すると、その Host だけに割り当てられていたエージェント (ALICE) は
  // local 実行に戻り、他の Host にも割り当てがあるエージェント (BOB) はその Host の割り当てだけが外れること。
  it('unbinds agents and makes an agent whose only Host it was local', async () => {
    const a = await enroll('a');
    const b = await enroll('b');
    await updateWorkspaceAgents(PROJECT_ROOT, () => [
      { ...ALICE, execution: { mode: 'managed-host', hostIds: [a.host.id] } },
      {
        ...BOB,
        execution: { mode: 'managed-host', hostIds: [a.host.id, b.host.id] },
      },
    ]);

    await expect(removeAgentHost(PROJECT_ROOT, a.host.id)).resolves.toEqual({
      removed: true,
      agentsMadeLocal: [ALICE.id],
    });
    const roster = await readWorkspaceAgents(PROJECT_ROOT);
    expect(roster.find((agent) => agent.id === ALICE.id)?.execution).toEqual({
      mode: 'local',
    });
    expect(roster.find((agent) => agent.id === BOB.id)?.execution).toEqual({
      mode: 'managed-host',
      hostIds: [b.host.id],
    });
    expect((await readAgentHosts(PROJECT_ROOT)).map((host) => host.id)).toEqual(
      [b.host.id],
    );
  });

  // 【補足】検証内容: 存在しない Host の削除は removed: false を返し、名簿を変更しないこと。
  it('reports an unknown Host rather than touching the roster', async () => {
    await updateWorkspaceAgents(PROJECT_ROOT, () => [ALICE]);
    await expect(removeAgentHost(PROJECT_ROOT, 'host_nobody')).resolves.toEqual(
      { removed: false },
    );
    expect(await readWorkspaceAgents(PROJECT_ROOT)).toEqual([ALICE]);
  });

  // 【補足】検証内容: 置き換えでは古い Host の割り当てだけが新しい Host に置き換わり（順序も保持）、
  // 他の Host (sibling) への割り当ては維持され、古い Host は登録から消えること。
  it('moves bound agents onto the replacement Host', async () => {
    const old = await enroll('old');
    const sibling = await enroll('sibling');
    await updateWorkspaceAgents(PROJECT_ROOT, () => [
      {
        ...ALICE,
        execution: {
          mode: 'managed-host',
          hostIds: [old.host.id, sibling.host.id],
        },
      },
    ]);

    const replacement = await enroll('new', old.host.id);

    // Only the replaced Host's binding moves; the agent keeps its others.
    //
    // 日本語
    // 置き換える Host の割り当てだけを移します。エージェントが持つほかの割り当ては維持します。
    const [alice] = await readWorkspaceAgents(PROJECT_ROOT);
    expect(alice.execution).toEqual({
      mode: 'managed-host',
      hostIds: [replacement.host.id, sibling.host.id],
    });
    expect((await readAgentHosts(PROJECT_ROOT)).map((host) => host.id)).toEqual(
      [sibling.host.id, replacement.host.id],
    );
  });

  // 【補足】検証内容: 新しい Host が、エージェントが指定 (pin) したプログラムを提供できない場合
  // （ALICE は claude 指定だが新 Host は qwen のみ）、置き換えを丸ごと拒否し、両ファイルとも一切変更しないこと
  // （一部だけ移すと中途半端な状態になるため、全部か無しか）。
  it('leaves both agents bound to the old Host when only one pin is compatible', async () => {
    const old = await enroll('old', undefined, ['claude', 'qwen']);
    await updateWorkspaceAgents(PROJECT_ROOT, () =>
      [BOB, ALICE].map((agent) => ({
        ...agent,
        execution: {
          mode: 'managed-host',
          hostIds: [old.host.id],
          provider: agent.id === ALICE.id ? 'claude' : 'qwen',
        },
      })),
    );
    const { token } = await issueAgentHostEnrollment(PROJECT_ROOT, old.host.id);
    const hostsBefore = await fs.readFile(getAgentHostsFilePath(PROJECT_ROOT));
    const agentsBefore = await fs.readFile(getAgentsFilePath(PROJECT_ROOT));

    await expect(
      enrollAgentHost(PROJECT_ROOT, {
        token,
        name: 'new',
        workspaceCwd: '/worker',
        providers: ['qwen'],
      }),
    ).rejects.toThrow(`programs unavailable for agents: ${ALICE.id}.`);

    expect(await fs.readFile(getAgentHostsFilePath(PROJECT_ROOT))).toEqual(
      hostsBefore,
    );
    expect(await fs.readFile(getAgentsFilePath(PROJECT_ROOT))).toEqual(
      agentsBefore,
    );
  });

  // 【補足】検証内容: 非互換のエージェントをすべてエラーメッセージに列挙するが、名前ではなく ID で示すこと
  // （未認証の Host に対するエラーで名簿の名前を漏らさないため）。
  it('reports every incompatible agent by ID without exposing names', async () => {
    const old = await enroll('old', undefined, ['claude', 'codex']);
    const firstAgent = { ...ALICE, name: 'claude-review-fixture' };
    const secondAgent = { ...BOB, name: 'codex-review-fixture' };
    await updateWorkspaceAgents(PROJECT_ROOT, () =>
      [firstAgent, secondAgent].map((agent) => ({
        ...agent,
        execution: {
          mode: 'managed-host',
          hostIds: [old.host.id],
          provider: agent.id === firstAgent.id ? 'claude' : 'codex',
        },
      })),
    );

    const error = await enroll('new', old.host.id, ['qwen']).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(AgentHostReplacementProgramError);
    const { message } = error as Error;
    for (const agent of [firstAgent, secondAgent]) {
      expect(message).toContain(agent.id);
      expect(message).not.toContain(agent.name);
    }
  });

  // 【補足】検証内容: 無効化 (enabled: false) されたエージェントも非互換なら置き換えを拒否するが、
  // 引退済み (retiredAt) のエージェントは検査対象外であること。拒否時はファイルを変えず、拒否として扱われる。
  // その後、互換なプロバイダー（新旧どちらの表記でも）で再試行すると成功し、引退済みも含めて割り当てが移る。
  // 最後に、心拍で claude を利用不可と報告すると提供プログラムから外れることも確認する。
  it.each(['claude', 'Claude Code ACP'])(
    'refuses an incompatible disabled agent but remaps a retired one on retry with %s',
    async (provider) => {
      const old = await enroll('old', undefined, ['claude', 'codex']);
      await updateWorkspaceAgents(PROJECT_ROOT, () => [
        {
          ...ALICE,
          enabled: false,
          execution: {
            mode: 'managed-host',
            hostIds: [old.host.id],
            provider: 'claude',
          },
        },
        {
          ...BOB,
          retiredAt: 2,
          execution: {
            mode: 'managed-host',
            hostIds: [old.host.id],
            provider: 'codex',
          },
        },
      ]);
      const { token } = await issueAgentHostEnrollment(
        PROJECT_ROOT,
        old.host.id,
      );
      const input = {
        token,
        name: 'new',
        workspaceCwd: '/worker',
        providers: ['qwen'],
        secret: 'r'.repeat(43),
      };
      const hostsBefore = await fs.readFile(
        getAgentHostsFilePath(PROJECT_ROOT),
      );
      const agentsBefore = await fs.readFile(getAgentsFilePath(PROJECT_ROOT));

      await expect(
        enrollAgentHost(PROJECT_ROOT, { ...input, token: 'invalid' }),
      ).rejects.toThrow('Invalid or expired Agent Host enrollment token.');
      const error = await enrollAgentHost(PROJECT_ROOT, input).catch(
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(AgentHostReplacementProgramError);
      expect((error as Error).message).toContain(`agents: ${ALICE.id}.`);
      expect(isAgentHostEnrollmentRefusal(error)).toBe(true);
      expect(await fs.readFile(getAgentHostsFilePath(PROJECT_ROOT))).toEqual(
        hostsBefore,
      );
      expect(await fs.readFile(getAgentsFilePath(PROJECT_ROOT))).toEqual(
        agentsBefore,
      );

      const replacement = await enrollAgentHost(PROJECT_ROOT, {
        ...input,
        providers: [provider],
      });
      expect(replacement.secret).toBe(input.secret);
      const roster = await readWorkspaceAgents(PROJECT_ROOT);
      expect(roster.map((agent) => agent.execution)).toEqual([
        {
          mode: 'managed-host',
          hostIds: [replacement.host.id],
          provider: 'claude',
        },
        {
          mode: 'managed-host',
          hostIds: [replacement.host.id],
          provider: 'codex',
        },
      ]);
      expect(roster[1].retiredAt).toBe(2);
      await heartbeatAgentHost(
        PROJECT_ROOT,
        replacement.host.id,
        input.secret,
        {
          workspaceCwd: '/worker',
          providers: ['claude', 'codex'],
          protocol: 2,
          programs: [{ program: 'claude', available: false }],
        },
      );
      expect(
        hostOffersProgram((await readAgentHosts(PROJECT_ROOT))[0], 'claude'),
      ).toBe(false);
    },
  );

  // 【補足】検証内容: エージェントに他の Host (sibling) も割り当てられている場合、置き換え後も
  // 「現行プロトコルで指定プログラムが利用可能な Host」が残るかを確認すること。
  // sibling が v2 の心拍で available: true を報告していれば置き換え可、false や未報告 (v1 のまま) なら拒否。
  it.each([true, false, undefined])(
    'requires a compatible surviving Host on the current protocol (probe available=%s)',
    async (available) => {
      const old = await enroll('old', undefined, ['claude']);
      const sibling = await enroll('sibling', undefined, ['Claude Code ACP']);
      if (available !== undefined) {
        await heartbeatAgentHost(
          PROJECT_ROOT,
          sibling.host.id,
          sibling.secret,
          {
            workspaceCwd: '/worker',
            providers: ['claude'],
            protocol: 2,
            programs: [{ program: 'claude', available }],
          },
        );
      }
      await updateWorkspaceAgents(PROJECT_ROOT, () => [
        {
          ...ALICE,
          execution: {
            mode: 'managed-host',
            hostIds: [old.host.id, sibling.host.id],
            provider: 'claude',
          },
        },
      ]);
      if (!available) {
        await expect(enroll('new', old.host.id)).rejects.toBeInstanceOf(
          AgentHostReplacementProgramError,
        );
        return;
      }
      const replacement = await enroll('new', old.host.id);
      expect((await readWorkspaceAgents(PROJECT_ROOT))[0].execution).toEqual({
        mode: 'managed-host',
        hostIds: [replacement.host.id, sibling.host.id],
        provider: 'claude',
      });
    },
  );

  // 【補足】検証内容: 置き換えの途中で書き込みが失敗した場合の回復。
  // - 'roster': agents.json の書き込み（割り当ての移動）で失敗 → 割り当ては古い Host のまま
  // - 'final registry': agents.json は成功し、最後の hosts.json の書き込みで失敗 → 割り当ては新 ID に移済み
  // どちらでも新しい Host の ID は「準備中 (staged)」として残る。その状態で非互換な再送が来ると、
  // 秘密値が一致する再送だけは拒否扱いにせず（Host に秘密値を保持させる）、ファイルは変えない。
  // 最後に正しい再試行で、準備中の ID のまま置き換えが完了すること。
  it.each(['roster', 'final registry'])(
    'checks staged identity and bindings after a failed %s write',
    async (stage) => {
      const old = await enroll('old', undefined, ['claude']);
      await updateWorkspaceAgents(PROJECT_ROOT, () => [
        {
          ...ALICE,
          execution: {
            mode: 'managed-host',
            hostIds: [old.host.id],
            provider: 'claude',
          },
        },
      ]);
      const { token } = await issueAgentHostEnrollment(
        PROJECT_ROOT,
        old.host.id,
      );
      const input = {
        token,
        name: 'new',
        workspaceCwd: '/worker',
        providers: ['claude'],
        secret: 'r'.repeat(43),
      };
      renameFailure.path =
        stage === 'roster'
          ? getAgentsFilePath(PROJECT_ROOT)
          : getAgentHostsFilePath(PROJECT_ROOT);
      renameFailure.skip = stage === 'roster' ? 0 : 1;
      try {
        await expect(enrollAgentHost(PROJECT_ROOT, input)).rejects.toThrow(
          'binding write failed',
        );
      } finally {
        renameFailure.path = undefined;
        renameFailure.skip = 0;
      }
      const staged = (await readAgentHosts(PROJECT_ROOT)).find(
        (h) => h.id !== old.host.id,
      )!;
      expect(
        (await readWorkspaceAgents(PROJECT_ROOT))[0].execution,
      ).toMatchObject({
        hostIds: [stage === 'roster' ? old.host.id : staged.id],
      });
      const hostsBefore = await fs.readFile(
        getAgentHostsFilePath(PROJECT_ROOT),
      );
      const agentsBefore = await fs.readFile(getAgentsFilePath(PROJECT_ROOT));
      for (const secret of [input.secret, 's'.repeat(43), undefined]) {
        const error = await enrollAgentHost(PROJECT_ROOT, {
          ...input,
          secret,
          providers: ['qwen'],
        }).catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(AgentHostReplacementProgramError);
        expect(isAgentHostEnrollmentRefusal(error)).toBe(
          secret !== input.secret,
        );
        expect(await fs.readFile(getAgentHostsFilePath(PROJECT_ROOT))).toEqual(
          hostsBefore,
        );
        expect(await fs.readFile(getAgentsFilePath(PROJECT_ROOT))).toEqual(
          agentsBefore,
        );
      }
      const replacement = await enrollAgentHost(PROJECT_ROOT, input);
      expect(replacement.host.id).toBe(staged.id);
      expect((await readAgentHosts(PROJECT_ROOT)).map((h) => h.id)).toEqual([
        staged.id,
      ]);
      expect((await readWorkspaceAgents(PROJECT_ROOT))[0].execution).toEqual({
        mode: 'managed-host',
        hostIds: [staged.id],
        provider: 'claude',
      });
    },
  );

  // 【補足】検証内容: 中断された置き換えは、新規トークン発行や新旧どちらかの Host 削除で
  // 失われないよう「保留中の置き換えを先に再試行せよ」と拒否されること。再試行用トークンの
  // replacementHostId は準備中の ID を指し、それで登録すると準備中の ID で完了すること。
  it('keeps an interrupted replacement staged until it is retried', async () => {
    const old = await enroll('old');
    await updateWorkspaceAgents(PROJECT_ROOT, () => [
      { ...ALICE, execution: { mode: 'managed-host', hostIds: [old.host.id] } },
    ]);
    const { token } = await issueAgentHostEnrollment(PROJECT_ROOT, old.host.id);
    const input = {
      token,
      name: 'new',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
    };
    // The new identity is saved, then moving the bindings fails.
    //
    // 日本語
    // 新しい ID の保存には成功しましたが、その後の割り当ての移動が失敗した状態です。
    renameFailure.path = getAgentsFilePath(PROJECT_ROOT);
    try {
      await expect(enrollAgentHost(PROJECT_ROOT, input)).rejects.toThrow(
        'binding write failed',
      );
    } finally {
      renameFailure.path = undefined;
    }
    const staged = (await readAgentHosts(PROJECT_ROOT)).find(
      (host) => host.id !== old.host.id,
    )!;

    // Neither a fresh enrollment nor removing either side may drop it.
    //
    // 日本語
    // 新たな登録でも、どちらか一方の削除でも、この保留中の状態を失ってはいけません。
    await expect(issueAgentHostEnrollment(PROJECT_ROOT)).rejects.toThrow(
      'Retry the pending Agent Host replacement',
    );
    await expect(removeAgentHost(PROJECT_ROOT, old.host.id)).rejects.toThrow(
      'Retry the pending Agent Host replacement',
    );
    await expect(removeAgentHost(PROJECT_ROOT, staged.id)).rejects.toThrow(
      'Retry the pending Agent Host replacement',
    );

    // The retry finishes it under the staged identity.
    //
    // 日本語
    // 再試行では準備済みの ID を使って処理を完了します。
    const refreshed = await issueAgentHostEnrollment(PROJECT_ROOT, old.host.id);
    expect(refreshed.replacementHostId).toBe(staged.id);
    const replacement = await enrollAgentHost(PROJECT_ROOT, {
      ...input,
      token: refreshed.token,
    });
    expect(replacement.host.id).toBe(staged.id);
    expect((await readAgentHosts(PROJECT_ROOT)).map((host) => host.id)).toEqual(
      [staged.id],
    );
    expect((await readWorkspaceAgents(PROJECT_ROOT))[0]?.execution).toEqual({
      mode: 'managed-host',
      hostIds: [staged.id],
    });
  });

  // 【補足】検証内容: 秘密値を提案して置き換えが中断した場合、
  // 1. 書き込み失敗は「拒否」ではない（Host は秘密値を保持して再試行すべき）
  // 2. 秘密値だけ（無効なトークン）では準備中の ID を受け取れない（割り当てがまだ古い Host にあるため）
  // 3. 正しいトークンでの再試行で準備中の ID のまま完了し、その後の再送には同じ結果を返す
  // ことを確認する。
  it('finishes a staged replacement only through its enrollment when the Host sends its secret again', async () => {
    const old = await enroll('old');
    await updateWorkspaceAgents(PROJECT_ROOT, () => [
      { ...ALICE, execution: { mode: 'managed-host', hostIds: [old.host.id] } },
    ]);
    const { token } = await issueAgentHostEnrollment(PROJECT_ROOT, old.host.id);
    const input = {
      token,
      name: 'new',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
      secret: 'r'.repeat(43),
    };
    renameFailure.path = getAgentsFilePath(PROJECT_ROOT);
    try {
      await expect(enrollAgentHost(PROJECT_ROOT, input)).rejects.toThrow(
        'binding write failed',
      );
    } finally {
      renameFailure.path = undefined;
    }
    const staged = (await readAgentHosts(PROJECT_ROOT)).find(
      (host) => host.id !== old.host.id,
    )!;

    // That failure was not a refusal: an earlier attempt may have gone
    // through, so the Host keeps its secret.
    //
    // 日本語
    // この失敗は登録の拒否ではありません。以前の試行が成功している可能性があるため、
    // Host は自分の秘密値を保持します。
    renameFailure.path = getAgentsFilePath(PROJECT_ROOT);
    try {
      const failure = await enrollAgentHost(PROJECT_ROOT, input).catch(
        (error: unknown) => error,
      );
      expect((failure as Error).message).toContain('binding write failed');
      expect(isAgentHostEnrollmentRefusal(failure)).toBe(false);
    } finally {
      renameFailure.path = undefined;
    }

    // The secret alone does not hand out the staged identity: the bindings
    // are still on the old Host.
    //
    // 日本語
    // 秘密値だけで準備中の ID を引き渡しません。
    // 割り当てはまだ古い Host に残っているためです。
    await expect(
      enrollAgentHost(PROJECT_ROOT, { ...input, token: 'spent' }),
    ).rejects.toThrow('Invalid or expired Agent Host enrollment token.');

    const replacement = await enrollAgentHost(PROJECT_ROOT, input);
    expect(replacement).toEqual({
      host: expect.objectContaining({ id: staged.id }),
      secret: input.secret,
    });
    expect((await readAgentHosts(PROJECT_ROOT)).map((host) => host.id)).toEqual(
      [staged.id],
    );
    expect((await readWorkspaceAgents(PROJECT_ROOT))[0]?.execution).toEqual({
      mode: 'managed-host',
      hostIds: [staged.id],
    });
    // Finished, a repeat is answered as it was.
    //
    // 日本語
    // 処理が完了した後の再送には、最初と同じ結果を返します。
    await expect(enrollAgentHost(PROJECT_ROOT, input)).resolves.toEqual(
      replacement,
    );
  });

  // 【補足】検証内容: 置き換え (Replace) の要求に、既に別の Host（または置き換え対象の Host 自身）として
  // 登録済みの秘密値が付いていた場合、AGENT_HOST_ALREADY_ENROLLED で拒否し、置き換え用トークンを消費しないこと。
  // その秘密値の Host として応答すると置き換えが完了したように見えてしまい、そのまま置き換えると
  // 2 つの Host が同じ秘密値を持つことになるため。これは「拒否」扱いではない（秘密値は既存の登録用に保持させる）。
  // 新しい秘密値を使えば、同じトークンで置き換えが成功する。
  it.each([
    ['another Host', 'stranded'],
    ['the Host it replaces', 'old'],
  ])(
    'refuses a Replace sent with the secret of %s, leaving its capability unspent',
    async (_label, holder) => {
      // A join whose answer was lost left this machine's secret enrolled.
      //
      // 日本語
      // 応答が失われても、最初の参加要求でこのマシンの秘密値は登録済みです。
      const secret = 'u'.repeat(43);
      const stranded = await enrollAgentHost(PROJECT_ROOT, {
        token: (await issueAgentHostEnrollment(PROJECT_ROOT)).token,
        name: 'stranded',
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
        ...(holder === 'stranded' ? { secret } : {}),
      });
      const old = await enrollAgentHost(PROJECT_ROOT, {
        token: (await issueAgentHostEnrollment(PROJECT_ROOT)).token,
        name: 'old',
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
        ...(holder === 'old' ? { secret } : {}),
      });
      await updateWorkspaceAgents(PROJECT_ROOT, () => [
        {
          ...ALICE,
          execution: { mode: 'managed-host', hostIds: [old.host.id] },
        },
      ]);
      const { token } = await issueAgentHostEnrollment(
        PROJECT_ROOT,
        old.host.id,
      );
      const input = {
        token,
        name: 'new',
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
      };

      const error = await enrollAgentHost(PROJECT_ROOT, {
        ...input,
        secret,
      }).catch((failure: unknown) => failure);
      expect(error).toHaveProperty('message', AGENT_HOST_ALREADY_ENROLLED);
      // Not a refusal: the Host keeps that secret for the join it enrolled.
      //
      // 日本語
      // 登録が拒否されたわけではないので、Host はその参加時に登録した秘密値を保持します。
      expect(isAgentHostEnrollmentRefusal(error)).toBe(false);
      expect((await readWorkspaceAgents(PROJECT_ROOT))[0]?.execution).toEqual({
        mode: 'managed-host',
        hostIds: [old.host.id],
      });

      // With a secret of its own, the same capability replaces the Host.
      //
      // 日本語
      // 自分専用の秘密値を使えば、同じ置き換えの権限で Host を置き換えられます。
      const replacement = await enrollAgentHost(PROJECT_ROOT, {
        ...input,
        secret: 'r'.repeat(43),
      });
      expect(
        (await readAgentHosts(PROJECT_ROOT)).map((host) => host.id).sort(),
      ).toEqual([stranded.host.id, replacement.host.id].sort());
      expect((await readWorkspaceAgents(PROJECT_ROOT))[0]?.execution).toEqual({
        mode: 'managed-host',
        hostIds: [replacement.host.id],
      });
    },
  );

  // 【補足】検証内容: 期限切れの置き換え用トークンでも、登録済みの秘密値が付いていれば
  // 期限切れエラーではなく AGENT_HOST_ALREADY_ENROLLED を返すこと（拒否扱いではない）。
  it('refuses a Replace whose capability expired, sent with an enrolled secret', async () => {
    // Answered as the other Host, the Replace would look done.
    //
    // 日本語
    // 別の Host として応答してしまうと、置き換えが完了したように見えてしまいます。
    const secret = 'u'.repeat(43);
    await enrollAgentHost(PROJECT_ROOT, {
      token: (await issueAgentHostEnrollment(PROJECT_ROOT)).token,
      name: 'stranded',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
      secret,
    });
    const old = await enroll('old');
    const { token } = await issueAgentHostEnrollment(PROJECT_ROOT, old.host.id);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 16 * 60_000);
      const error = await enrollAgentHost(PROJECT_ROOT, {
        token,
        name: 'new',
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
        secret,
      }).catch((failure: unknown) => failure);
      expect(error).toHaveProperty('message', AGENT_HOST_ALREADY_ENROLLED);
      expect(isAgentHostEnrollmentRefusal(error)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】検証内容: 別の Host の置き換え用トークンが発行中でも、無関係な登録済み Host の再送には
  // 通常どおり最初の登録結果を返すこと。
  it('answers a repeat while another Host’s Replace is pending', async () => {
    const secret = 'u'.repeat(43);
    const enrolled = await enrollAgentHost(PROJECT_ROOT, {
      token: (await issueAgentHostEnrollment(PROJECT_ROOT)).token,
      name: 'worker',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
      secret,
    });
    const old = await enroll('old');
    await issueAgentHostEnrollment(PROJECT_ROOT, old.host.id);

    // The spent token is not that Replace's.
    //
    // 日本語
    // 使用済みのトークンは、保留中の置き換えのものではありません。
    await expect(
      enrollAgentHost(PROJECT_ROOT, {
        token: 'spent',
        name: 'worker',
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
        secret,
      }),
    ).resolves.toMatchObject({ host: { id: enrolled.host.id }, secret });
  });

  // 【補足】検証内容: 置き換え対象の Host 自身が、自分を置き換えるトークンを添えて心拍を送ると
  // AGENT_HOST_REPLACEMENT_REQUIRED で拒否され、トークンは消費されずに新しい Host の登録に使えること。
  it('refuses a heartbeat carrying a superseding token without consuming it', async () => {
    const old = await enroll('old');
    const { token } = await issueAgentHostEnrollment(PROJECT_ROOT, old.host.id);

    await expect(
      heartbeatAgentHost(PROJECT_ROOT, old.host.id, old.secret, {
        workspaceCwd: '/worker',
        providers: ['Qwen Code ACP'],
        enrollmentToken: token,
      }),
    ).rejects.toThrow(AGENT_HOST_REPLACEMENT_REQUIRED);

    // Unlike a fresh token (see 'consumes a fresh enrollment token without
    // replacing a valid host'), a superseding token survives the refused
    // heartbeat and still enrolls the replacement.
    //
    // 日本語
    // 新しいトークン（'consumes a fresh enrollment token without replacing a valid host' を参照）と違い、
    // 置き換え用のトークンは拒否された心拍の後も残り、置き換え先の Host を登録できます。
    const replacement = await enrollAgentHost(PROJECT_ROOT, {
      token,
      name: 'new',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
    });
    expect(replacement.host.id).not.toBe(old.host.id);
    expect((await readAgentHosts(PROJECT_ROOT)).map((host) => host.id)).toEqual(
      [replacement.host.id],
    );
  });

  // 【補足】検証内容: 置き換え用トークン発行後に古い Host を削除すると、そのトークンでの登録は
  // 「置き換え対象が見つからない」で拒否され、拒否扱いになること。
  it('rejects a superseding enrollment once the replaced Host is gone', async () => {
    const old = await enroll('old');
    const { token } = await issueAgentHostEnrollment(PROJECT_ROOT, old.host.id);

    await expect(
      removeAgentHost(PROJECT_ROOT, old.host.id),
    ).resolves.toMatchObject({ removed: true });
    const refusal = await enrollAgentHost(PROJECT_ROOT, {
      token,
      name: 'new',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
    }).catch((error: unknown) => error);
    expect((refusal as Error).message).toBe('Agent Host to replace not found.');
    // Refused, so a Host that replaced its saved secret puts it back.
    //
    // 日本語
    // 拒否された場合は、Host が保存済みの秘密値を置き換えていれば元に戻します。
    expect(isAgentHostEnrollmentRefusal(refusal)).toBe(true);
  });
});

// 【補足】エージェントの引退 (retire) と有効化/無効化のテスト群。引退は削除ではなく retiredAt を記録するだけで、
// 過去の発言の作者を引き続き参照できるようにする。
describe('retiring an agent', () => {
  let runtimeDir: string;

  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-retire-test-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】名簿を指定のエージェント一覧で初期化するヘルパー。
  const seed = (agents: WorkspaceAgent[]) =>
    updateWorkspaceAgents(PROJECT_ROOT, () => agents);

  // 【補足】検証内容: 引退しても名簿の行は残り（順序・名前も維持）、retiredAt に時刻が入ること。
  it('keeps the entry so every post it made still names its author', async () => {
    // The whole point: a chat session is read long after an agent stops
    // working, and removing the row would turn its side of the conversation
    // into an author nobody can look up.
    //
    // 日本語
    // エージェントが作業を終えてから長い時間がたっても、チャットセッションは読み返されます。
    // 名簿の行を削除すると、そのエージェントが書いた発言の
    // 著者を誰も確認できなくなってしまいます。
    await seed([ALICE, BOB]);

    await expect(retireWorkspaceAgent(PROJECT_ROOT, ALICE.id)).resolves.toBe(
      'updated',
    );

    const roster = await readWorkspaceAgents(PROJECT_ROOT);
    expect(roster.map((agent) => agent.id)).toEqual([ALICE.id, BOB.id]);
    const alice = roster.find((agent) => agent.id === ALICE.id);
    expect(alice?.name).toBe('alice');
    expect(alice?.retiredAt).toEqual(expect.any(Number));
  });

  // 【補足】検証内容: 引退したエージェントは isAgentAddressable が false（新しい依頼を受けない）になるが、
  // enabled フラグは変更しないこと。
  it('stops the identity taking new work without disabling it', async () => {
    // Retired and disabled are different refusals. `enabled` is untouched, so
    // a reader can tell which one happened.
    //
    // 日本語
    // 引退と無効化は別の拒否理由です。`enabled` は変更せず、
    // どちらが適用されたかを読み手が区別できるようにします。
    await seed([ALICE]);
    await retireWorkspaceAgent(PROJECT_ROOT, ALICE.id);

    const [alice] = await readWorkspaceAgents(PROJECT_ROOT);
    expect(isAgentAddressable(alice)).toBe(false);
    expect(alice.enabled).toBeUndefined();
  });

  // 【補足】検証内容: 2 回引退させても成功 ('updated') を返し、最初の retiredAt を上書きしないこと。
  it('is idempotent and does not restamp the first retirement', async () => {
    await seed([ALICE]);
    await retireWorkspaceAgent(PROJECT_ROOT, ALICE.id);
    const first = (await readWorkspaceAgents(PROJECT_ROOT))[0].retiredAt;

    await expect(retireWorkspaceAgent(PROJECT_ROOT, ALICE.id)).resolves.toBe(
      'updated',
    );

    expect((await readWorkspaceAgents(PROJECT_ROOT))[0].retiredAt).toBe(first);
  });

  // 【補足】検証内容: 引退したエージェントを有効化しようとすると 'retired' を返し、依頼不可のままであること。
  it('refuses to enable a retired identity instead of reporting success', async () => {
    // Enabling one would change nothing a caller can observe, since
    // `isAgentAddressable` still refuses it. Saying so beats a hollow 200.
    //
    // 日本語
    // 引退したエージェントは有効化しても isAgentAddressable が拒否し続けるため、
    // 呼び出し元から見た動作は変わりません。形だけの 200 を返さず、その旨を知らせます。
    await seed([ALICE]);
    await retireWorkspaceAgent(PROJECT_ROOT, ALICE.id);

    await expect(
      setWorkspaceAgentEnabled(PROJECT_ROOT, ALICE.id, true),
    ).resolves.toBe('retired');

    const [alice] = await readWorkspaceAgents(PROJECT_ROOT);
    expect(isAgentAddressable(alice)).toBe(false);
  });

  // 【補足】検証内容: 無効化は可逆で、再度有効化すれば依頼可能に戻ること（引退との違い）。
  it('makes a disabled agent addressable again when re-enabled', async () => {
    await seed([ALICE]);
    await setWorkspaceAgentEnabled(PROJECT_ROOT, ALICE.id, false);

    await expect(
      setWorkspaceAgentEnabled(PROJECT_ROOT, ALICE.id, true),
    ).resolves.toBe('updated');
    const [alice] = await readWorkspaceAgents(PROJECT_ROOT);
    expect(isAgentAddressable(alice)).toBe(true);
  });

  // 【補足】検証内容: 「managed-host への配置変更」と「モデル (persona) 設定の変更」を同時に実行したとき、
  // ロック下の最新の名簿に対してそれぞれ検証され、片方だけが成功すること。managed-host のエージェントは
  // 独自モデル設定をサポートしない (managed_host_persona_unsupported) ため、両方が通ると矛盾した状態になる。
  it('checks concurrent persona and placement patches against the locked roster', async () => {
    await seed([ALICE]);
    const enrollment = await issueAgentHostEnrollment(PROJECT_ROOT);
    const { host } = await enrollAgentHost(PROJECT_ROOT, {
      token: enrollment.token,
      name: 'worker',
      workspaceCwd: '/worker',
      providers: ['Qwen Code ACP'],
    });
    const results = await Promise.all([
      updateWorkspaceAgent(PROJECT_ROOT, ALICE.id, {
        execution: {
          mode: 'managed-host',
          hostIds: [host.id],
          provider: 'qwen',
        },
      }),
      updateWorkspaceAgent(PROJECT_ROOT, ALICE.id, {
        applyConfig: (agent) => ({ ...agent, model: 'custom-model' }),
      }),
    ]);
    expect(results.sort()).toEqual([
      'managed_host_persona_unsupported',
      'updated',
    ]);
    const [agent] = await readWorkspaceAgents(PROJECT_ROOT);
    expect(
      agent.execution?.mode === 'managed-host' && Boolean(agent.model),
    ).toBe(false);
  });

  // 【補足】検証内容: 存在しない ID の引退は 'not_found' を返し、名簿に行を追加しないこと。
  it('reports an unknown id rather than inventing an entry', async () => {
    await seed([ALICE]);

    await expect(retireWorkspaceAgent(PROJECT_ROOT, 'ag_nobody')).resolves.toBe(
      'not_found',
    );
    expect(await readWorkspaceAgents(PROJECT_ROOT)).toHaveLength(1);
  });
});

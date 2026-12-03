// 【補足】このファイルの役割: ChannelLoopStore（./ChannelLoopStore.ts）の単体テスト。
// チャネルのループ（cron 予約ジョブ）を JSON ファイルに保存するストアについて、
//   - 作成時の既定値・再読み込みでの永続化、ID 衝突時の連番付与
//   - 送信先（target）ごとの絞り込み（ルート・グループ・送信者・古い形式の isGroup 欠落）
//   - 有効ループ数の上限を直列化された書き込みの中で守ること
//   - ファイル権限（0o700/0o600）、壊れた JSON・不正要素・古い形式（runCount 無し）の読み込み
// を検証する。各テストは OS の一時ディレクトリに本物のファイルを作って実際に読み書きする。
// 実運用では ChannelLoopScheduler と CLI 側のループコントローラー（packages/cli/src/commands/channel/）が使う。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelLoopStore } from './ChannelLoopStore.js';
import type { ChannelLoopInput } from './ChannelLoopStore.js';

describe('ChannelLoopStore', () => {
  let tmpDir: string;
  let store: ChannelLoopStore;

  // 【補足】作成時の入力（ChannelLoopInput = id や状態系フィールドを除いた型）。毎日 9 時に要約を投稿するループ。
  // target は 1 対 1 チャット（isGroup: false）のスレッド thread-1。
  const input: ChannelLoopInput = {
    channelName: 'feishu-main',
    target: {
      channelName: 'feishu-main',
      senderId: 'alice',
      chatId: 'chat-1',
      threadId: 'thread-1',
      isGroup: false,
    },
    cwd: '/repo',
    cron: '0 9 * * *',
    prompt: 'post a daily summary',
    label: 'daily summary',
    recurring: true,
    createdBy: 'Alice',
  };

  // 【補足】テストごとに一意の一時ディレクトリを作り、その下の channels/loops.json を保存先にする
  // （channels/ ディレクトリはまだ存在しない → 初回書き込みで作成されることも間接的に検証できる）。
  // now と idFactory を固定し、作成時刻と ID を決定的にしている。afterEach で一時ディレクトリごと削除する。
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-loop-store-'));
    store = new ChannelLoopStore({
      filePath: path.join(tmpDir, 'channels', 'loops.json'),
      now: () => new Date('2026-06-30T01:02:03.000Z'),
      idFactory: () => 'job-1',
    });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】作成したループに既定の状態（enabled: true、createdAt、失敗数 0、実行回数 0、固定 ID）が入り、
  // 別インスタンスで同じファイルを読み直しても同じ内容が得られる（= ファイルに永続化されている）ことを確認する。
  it('creates and persists a channel loop with default status fields', async () => {
    const created = await store.create(input);

    expect(created).toEqual({
      ...input,
      target: { ...input.target, isGroup: false },
      id: 'job-1',
      enabled: true,
      createdAt: '2026-06-30T01:02:03.000Z',
      consecutiveFailures: 0,
      runCount: 0,
    });

    const reloaded = new ChannelLoopStore({
      filePath: path.join(tmpDir, 'channels', 'loops.json'),
    });
    await expect(reloaded.list()).resolves.toEqual([created]);
  });

  // 【補足】listForTarget が同じチャット（chatId）のループだけを返し、別チャット（chat-2）のものを含めないこと。
  // エージェントの channel_loop_list ツールは「今のチャットのループ」だけを見せるため、この絞り込みに依存する。
  it('lists only jobs for the current channel target', async () => {
    const first = await store.create(input);
    await store.create({
      ...input,
      target: { ...input.target, chatId: 'chat-2' },
      prompt: 'other chat',
    });

    await expect(
      store.listForTarget('feishu-main', input.target),
    ).resolves.toEqual([first]);
  });

  // 【補足】target.messageRoute（同じチャット内のメッセージルート、例: '/review'）が保存・再読み込みされ、
  // 絞り込みでもルートが区別されること。別ルート（'/QA'）やルート無しの target では見つからない。
  it('persists route identity and only lists jobs in that route', async () => {
    const target = { ...input.target, messageRoute: '/review' };
    const created = await store.create({ ...input, target });
    const reloaded = new ChannelLoopStore({
      filePath: path.join(tmpDir, 'channels', 'loops.json'),
    });
    await expect(
      reloaded.listForTarget(input.channelName, target),
    ).resolves.toEqual([created]);
    await expect(
      reloaded.listForTarget(input.channelName, {
        ...target,
        messageRoute: '/QA',
      }),
    ).resolves.toEqual([]);
    await expect(
      reloaded.listForTarget(input.channelName, input.target),
    ).resolves.toEqual([]);
  });

  // 【補足】isGroup: false で作ったループが、後で同じチャットが isGroup: true と判定されるようになっても
  // 一致すること（sameTarget は isGroup を比較しない）。グループ判定が後から確定する場合の互換性。
  it('matches targets after group context is promoted', async () => {
    const created = await store.create(input);

    await expect(
      store.listForTarget('feishu-main', {
        ...input.target,
        isGroup: true,
      }),
    ).resolves.toEqual([created]);
  });

  // 【補足】グループチャットでも送信者（senderId）ごとにループが分離されること。
  // 同じグループの bob からは alice のループが見えず、alice 本人からは見える。
  it('keeps group targets isolated by sender', async () => {
    const created = await store.create({
      ...input,
      target: { ...input.target, isGroup: true },
    });

    await expect(
      store.listForTarget('feishu-main', {
        ...input.target,
        senderId: 'bob',
        isGroup: true,
      }),
    ).resolves.toEqual([]);
    await expect(
      store.listForTarget('feishu-main', {
        ...input.target,
        isGroup: true,
      }),
    ).resolves.toEqual([created]);
  });

  // 【補足】createForTarget の上限（ここでは 1）は「有効な」ループだけを数えること。無効化済みのループが
  // 1 件あっても新規作成でき、合計 2 件になる。固定 idFactory の ID 'job-1' が衝突するので 'job-1-1' になる。
  it('creates for a target without counting disabled jobs against the cap', async () => {
    const disabled = await store.create(input);
    await store.disable(disabled.id);

    const created = await store.createForTarget(input, 1);

    expect(created).toMatchObject({
      id: 'job-1-1',
      enabled: true,
      prompt: 'post a daily summary',
    });
    await expect(
      store.listForTarget('feishu-main', input.target),
    ).resolves.toHaveLength(2);
  });

  // 【補足】上限 1 で createForTarget を Promise.all で同時に 2 回呼んでも、作成されるのは 1 件だけであること。
  // 「数える → 追加する」が直列化された updateJobs の中で行われるため、並行要求でも上限を超えない
  // （チェックと書き込みが別々だと、両方が「0 件」と判断して 2 件作ってしまう競合が起きる）。
  // 作成されなかった方は undefined を返すので、filter(Boolean) で作成できた数を数えている。
  it('enforces the enabled target cap inside the serialized write', async () => {
    let nextId = 0;
    const cappedStore = new ChannelLoopStore({
      filePath: path.join(tmpDir, 'channels', 'loops.json'),
      now: () => new Date('2026-06-30T01:02:03.000Z'),
      idFactory: () => `job-${++nextId}`,
    });

    const created = await Promise.all([
      cappedStore.createForTarget(input, 1),
      cappedStore.createForTarget(input, 1),
    ]);

    expect(created.filter(Boolean)).toHaveLength(1);
    await expect(
      cappedStore.listForTarget('feishu-main', input.target),
    ).resolves.toHaveLength(1);
  });

  // 【補足】isGroup フィールドが無い古い形式のファイルを読めること。読み込み後の isGroup は undefined のままで、
  // isGroup: false を持つ現在の target でも一致する（isGroup は比較対象外）。
  it('matches legacy one-to-one targets that omit isGroup', async () => {
    await fs.mkdir(path.join(tmpDir, 'channels'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'channels', 'loops.json'),
      JSON.stringify([
        {
          ...input,
          id: 'old-job',
          target: {
            channelName: 'feishu-main',
            senderId: 'alice',
            chatId: 'chat-1',
            threadId: 'thread-1',
          },
          enabled: true,
          createdAt: '2026-06-30T01:02:03.000Z',
          consecutiveFailures: 0,
        },
      ]),
      'utf8',
    );

    await expect(store.list()).resolves.toMatchObject([
      { id: 'old-job', target: { isGroup: undefined } },
    ]);
    await expect(
      store.listForTarget('feishu-main', input.target),
    ).resolves.toMatchObject([{ id: 'old-job' }]);
  });

  // 【補足】idFactory が毎回同じ 'job-1' を返しても、2 件目は 'job-1-1' になり ID が重複しないこと。
  it('keeps generated ids unique when the id factory collides', async () => {
    const first = await store.create(input);
    const second = await store.create(input);

    expect(first.id).toBe('job-1');
    expect(second.id).toBe('job-1-1');
  });

  // Windows has no POSIX permission bits, so skip (reportedly) rather than
  // passing a test that asserted nothing.
  //
  // 日本語
  // Windows には POSIX のパーミッションビットが無いので、何も検証していないテストを成功させるのではなく
  // （スキップしたことが報告される形で）スキップする。
  // 【補足】ループにはプロンプトなど他人に見せたくない内容が入るため、ディレクトリ 0o700・ファイル 0o600
  // （所有者のみ読み書き）で作られることを確認する。`mode & 0o777` で種別ビットを除いた権限部分だけを取り出す。
  it.skipIf(process.platform === 'win32')(
    'writes loop files with private permissions',
    async () => {
      await store.create(input);

      const channelsDir = path.join(tmpDir, 'channels');
      const filePath = path.join(channelsDir, 'loops.json');
      const dirMode = (await fs.stat(channelsDir)).mode & 0o777;
      const fileMode = (await fs.stat(filePath)).mode & 0o777;

      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
    },
  );

  // 【補足】disable() が enabled: false にするだけで、直前のエラー状態（lastStatus/lastError/失敗数）を残すこと。
  // 無効化後も「なぜ止まったか」を一覧で確認できるようにするため。
  it('disables a job without deleting its last status', async () => {
    const created = await store.create(input);
    await store.update(created.id, {
      lastStatus: 'error',
      lastError: 'adapter cannot send proactively',
      consecutiveFailures: 1,
    });

    const disabled = await store.disable(created.id);

    expect(disabled).toBe(true);
    await expect(store.list()).resolves.toEqual([
      {
        ...created,
        enabled: false,
        lastStatus: 'error',
        lastError: 'adapter cannot send proactively',
        consecutiveFailures: 1,
      },
    ]);
  });

  // 【補足】壊れた JSON（'{' だけ）を空のループ一覧として扱わず、エラーにすること。
  // 空扱いにすると次の書き込みで既存ジョブがすべて上書き消去されてしまうため。
  it('refuses to treat corrupt JSON as an empty loop', async () => {
    await fs.mkdir(path.join(tmpDir, 'channels'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'channels', 'loops.json'),
      '{',
      'utf8',
    );

    await expect(store.list()).rejects.toThrow(/Malformed JSON/);
  });

  // 【補足】JSON としては正しいが配列でない（'{}'）場合も、同じ理由でエラーにすること。
  it('refuses to treat non-array JSON as an empty loop', async () => {
    await fs.mkdir(path.join(tmpDir, 'channels'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'channels', 'loops.json'),
      '{}',
      'utf8',
    );

    await expect(store.list()).rejects.toThrow(/Expected a JSON array/);
  });

  // 【補足】配列内の不正な要素（空オブジェクト）は stderr に警告して読み飛ばし、正しい要素は残すこと。
  // 1 件の破損で全ループが読めなくなるのを防ぐ。stderr はスパイして警告文言を確認する。
  it('skips invalid loop entries while preserving valid loops', async () => {
    await fs.mkdir(path.join(tmpDir, 'channels'), { recursive: true });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    await fs.writeFile(
      path.join(tmpDir, 'channels', 'loops.json'),
      JSON.stringify([
        {},
        {
          ...input,
          id: 'job-1',
          enabled: true,
          createdAt: '2026-06-30T01:02:03.000Z',
          consecutiveFailures: 0,
          runCount: 0,
        },
      ]),
      'utf8',
    );

    await expect(store.list()).resolves.toMatchObject([{ id: 'job-1' }]);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Invalid channel loop at index 0'),
    );
    stderr.mockRestore();
  });

  // 【補足】runCount が追加される前に作られた古いジョブ（runCount 無し）を読めること。
  // 読み込み時に runCount: 0 が補われ、target の isGroup も boolean に正規化される。
  it('loads jobs created before lifecycle fields existed', async () => {
    await fs.mkdir(path.join(tmpDir, 'channels'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'channels', 'loops.json'),
      JSON.stringify([
        {
          ...input,
          id: 'old-job',
          enabled: true,
          createdAt: '2026-06-30T01:02:03.000Z',
          consecutiveFailures: 0,
        },
      ]),
      'utf8',
    );

    await expect(store.list()).resolves.toEqual([
      {
        ...input,
        id: 'old-job',
        enabled: true,
        createdAt: '2026-06-30T01:02:03.000Z',
        consecutiveFailures: 0,
        target: { ...input.target, isGroup: false },
        runCount: 0,
      },
    ]);
  });
});

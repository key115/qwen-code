// 【補足】このファイルの役割: PairingStore（チャネルのペアリング＝未知の送信者/グループを運用者がコードで承認する仕組みの
// 永続化ストア）の単体テスト。PairingStore は <qwen-home>/channels/<workspace-scope>/ 配下に
// `<channel>-pairing.json`（承認待ち要求）、`<channel>-allowlist.json`（承認済みユーザー）、
// `<channel>-groups.json`（承認済みグループ）を JSON で保存する。
// 主に次を検証する:
//   1. ワークスペース間の分離（#7017: 同じチャネル名でも別ワークスペースとは要求・許可を共有しない＝認可境界）
//   2. 要求の重複排除・送信者ごとの 1 件制限・全体上限（3 件）
//   3. 旧グローバル配置からの一回限りの移行（grandfathering）とその安全性
//   4. グループ許可リストの破損時の挙動（fail-closed、原子的書き込み）
// 本番では packages/channels/base/src/ChannelBase.ts が `new PairingStore(name, config.cwd)` で生成し、
// SenderGate / GroupGate に渡して使う。関連: ./PairingStore.ts、./paths.ts（getWorkspaceScopeDirName）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PairingStore } from './PairingStore.js';
import type { CreatePairingRequestResult } from './PairingStore.js';
import { getWorkspaceScopeDirName } from './paths.js';

// 【補足】要求作成結果（ユニオン型 `{ code } | { rejected }`）からコードを取り出すヘルパー。
// `'code' in result` が型ガードとなり、拒否（rejected）だった場合はテストを失敗させるために例外を投げる。
function codeOf(result: CreatePairingRequestResult): string {
  if ('code' in result) return result.code;
  throw new Error(
    `expected a pairing code, got rejection "${result.rejected}"`,
  );
}

// 【補足】ワークスペース単位のスコープ分離（Issue #7017）と、旧レイアウトからの移行を検証するテスト群。
// beforeEach で QWEN_HOME と 2 つのワークスペースを一時ディレクトリとして毎回作り直し、afterEach で元に戻して削除する。
describe('PairingStore workspace scoping (#7017)', () => {
  let qwenHome: string;
  let workspaceA: string;
  let workspaceB: string;
  let prevQwenHome: string | undefined;

  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-home-'));
    workspaceA = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-ws-a-'));
    workspaceB = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-ws-b-'));
    prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = prevQwenHome;
    }
    for (const dir of [qwenHome, workspaceA, workspaceB]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】旧（グローバル）レイアウトのルート <qwen-home>/channels。qwenHome は beforeEach で毎回変わるので関数にしている。
  const channelsRoot = () => path.join(qwenHome, 'channels');

  // 【補足】同じチャネル名でもワークスペース A の承認待ち要求が B から見えないことを検証。
  it('isolates pending requests between workspaces using the same channel name', () => {
    const storeA = new PairingStore('support-bot', workspaceA);
    const storeB = new PairingStore('support-bot', workspaceB);

    const result = storeA.createRequest('sender-1', 'Sender One');
    expect(result).toEqual({ code: expect.any(String) });

    expect(storeA.listPending()).toHaveLength(1);
    expect(storeB.listPending()).toHaveLength(0);
  });

  // 【補足】A で承認した送信者が B では未承認のままであることを検証（認可境界の分離）。
  it('isolates allowlists: approval in one workspace does not approve in another', () => {
    const storeA = new PairingStore('support-bot', workspaceA);
    const storeB = new PairingStore('support-bot', workspaceB);

    const code = codeOf(storeA.createRequest('sender-1', 'Sender One'));
    const approved = storeA.approve(code);
    expect(approved?.senderId).toBe('sender-1');

    expect(storeA.isApproved('sender-1')).toBe(true);
    expect(storeB.isApproved('sender-1')).toBe(false);
  });

  // 【補足】グループの要求を承認するとグループ許可リストにだけ追加され、要求したメンバー個人や
  // 同じ ID のユーザーはユーザー許可リストに入らないことを検証（グループ承認とユーザー承認は別物）。
  // `expect.objectContaining` は指定したプロパティだけを部分一致で検証するマッチャー（createdAt や code は検証外）。
  it('approves a group without approving the member who requested it', () => {
    const store = new PairingStore('support-bot', workspaceA);
    const result = store.createGroupRequest(
      'group-1',
      'Release Team',
      'sender-1',
      'Alice',
    );

    expect(result).toEqual({ code: expect.any(String) });
    expect(store.listPending()).toEqual([
      expect.objectContaining({
        senderId: 'sender-1',
        senderName: 'Alice',
        subject: {
          type: 'group',
          id: 'group-1',
          name: 'Release Team',
        },
      }),
    ]);

    store.approve(codeOf(result));

    expect(store.isGroupApproved('group-1')).toBe(true);
    expect(store.isApproved('group-1')).toBe(false);
    expect(store.revoke('group-1')).toBe(false);
    expect(store.isApproved('sender-1')).toBe(false);
  });

  // 【補足】同じグループへの要求は誰が発起しても 1 件にまとめられ、同じコードが返ることを検証（subject 単位の重複排除）。
  // 保存される senderId は最初に要求した alice のまま。
  it('reuses one pending request per group regardless of the initiating sender', () => {
    const store = new PairingStore('support-bot', workspaceA);

    const first = store.createGroupRequest(
      'group-1',
      'Release Team',
      'alice',
      'Alice',
    );
    const second = store.createGroupRequest(
      'group-1',
      'Release Team',
      'bob',
      'Bob',
    );

    expect(first).toEqual({ code: expect.any(String) });
    expect(second).toEqual(first);
    expect(store.listPending()).toEqual([
      expect.objectContaining({
        senderId: 'alice',
        senderName: 'Alice',
        subject: { type: 'group', id: 'group-1', name: 'Release Team' },
        code: codeOf(first),
      }),
    ]);
  });

  // 【補足】1 人の送信者が同時に持てる承認待ち要求は 1 件まで（sender_pending）であり、
  // 全体では MAX_PENDING=3 件で cap_reached になることを検証。1 人が共有枠を占有して他者を締め出すのを防ぐ仕様。
  it('limits each sender to one pending request across subjects', () => {
    const store = new PairingStore('support-bot', workspaceA);

    const first = store.createGroupRequest(
      'group-1',
      'Release Team',
      'alice',
      'Alice',
    );
    expect(first).toEqual({ code: expect.any(String) });

    // Same sender, different subjects: no additional slots.
    // 同じ送信者が別の対象（別グループ/自分自身）を要求しても、追加の枠は与えられない。
    expect(
      store.createGroupRequest('group-2', 'Platform Team', 'alice', 'Alice'),
    ).toEqual({ rejected: 'sender_pending' });
    expect(store.createRequest('alice', 'Alice')).toEqual({
      rejected: 'sender_pending',
    });

    // Re-mentioning the same subject still returns its existing code.
    // 同じ対象への再メンションは、引き続き既存のコードを返す。
    expect(
      store.createGroupRequest('group-1', 'Release Team', 'alice', 'Alice'),
    ).toEqual(first);

    // Other senders are unaffected until the shared cap (3) is reached.
    // 他の送信者は、共有の上限（3 件）に達するまでは影響を受けない。
    expect(
      store.createGroupRequest('group-2', 'Platform Team', 'bob', 'Bob'),
    ).toEqual({ code: expect.any(String) });
    expect(store.createRequest('carol', 'Carol')).toEqual({
      code: expect.any(String),
    });
    expect(store.createRequest('dave', 'Dave')).toEqual({
      rejected: 'cap_reached',
    });
  });

  // 【補足】承認されて承認待ちから消えれば、その送信者は新たな要求を出せるようになることを検証。
  it('frees the sender slot once their pending request is approved', () => {
    const store = new PairingStore('support-bot', workspaceA);
    const code = codeOf(
      store.createGroupRequest('group-1', 'Release Team', 'alice', 'Alice'),
    );

    expect(store.createRequest('alice', 'Alice')).toEqual({
      rejected: 'sender_pending',
    });

    store.approve(code);

    expect(store.createRequest('alice', 'Alice')).toEqual({
      code: expect.any(String),
    });
  });

  // 【補足】グループ承認の取り消し（revokeGroup）も、実行したワークスペースにだけ効くことを検証。
  it('isolates group approvals and revocation by workspace', () => {
    const storeA = new PairingStore('support-bot', workspaceA);
    const storeB = new PairingStore('support-bot', workspaceB);

    for (const store of [storeA, storeB]) {
      const code = codeOf(
        store.createGroupRequest(
          'group-1',
          'Release Team',
          'sender-1',
          'Alice',
        ),
      );
      store.approve(code);
    }

    expect(storeA.revokeGroup('group-1')).toBe(true);
    expect(storeA.isGroupApproved('group-1')).toBe(false);
    expect(storeB.isGroupApproved('group-1')).toBe(true);
  });

  // 【補足】チャネル 'support' のグループ許可ファイル（support-groups.json）と、名前の似たチャネル
  // 'support-group' のユーザー許可（support-group-allowlist.json）が混ざらないことを検証。
  // ファイル名の組み立て方次第では衝突しうるため、その回帰防止。
  it('keeps group approvals separate from similarly named channel user approvals', () => {
    const groupStore = new PairingStore('support', workspaceA);
    const userStore = new PairingStore('support-group', workspaceA);
    const code = codeOf(
      groupStore.createGroupRequest(
        'shared-id',
        'Release Team',
        'sender-1',
        'Alice',
      ),
    );

    groupStore.approve(code);

    expect(groupStore.isGroupApproved('shared-id')).toBe(true);
    expect(userStore.isApproved('shared-id')).toBe(false);
    expect(userStore.revoke('shared-id')).toBe(false);
    expect(groupStore.isGroupApproved('shared-id')).toBe(true);
  });

  // 【補足】ユーザー承認の取り消し（revoke）も、実行したワークスペースにだけ効くことを検証。
  it('revokes an approved sender only from the selected workspace', () => {
    const storeA = new PairingStore('support-bot', workspaceA);
    const storeB = new PairingStore('support-bot', workspaceB);

    for (const store of [storeA, storeB]) {
      const code = codeOf(store.createRequest('sender-1', 'Sender One'));
      store.approve(code);
    }

    expect(storeA.revoke('sender-1')).toBe(true);
    expect(storeA.isApproved('sender-1')).toBe(false);
    expect(storeB.isApproved('sender-1')).toBe(true);
  });

  it('keeps path-traversal channel names inside the workspace scope', () => {
    // Channel names come from unrestricted config keys. Without encoding,
    // `../support` climbs out of the scope directory and both workspaces
    // share one file at the channels root — silently undoing the isolation.
    //
    // 日本語
    // チャネル名は制約のない設定キーから来る。エンコードしなければ `../support` は
    // スコープディレクトリの外へ抜け出し、両ワークスペースが channels ルートの 1 つのファイルを共有してしまう
    // ——分離が黙って無効化される（パストラバーサル対策の検証。実装は encodeURIComponent を使う）。
    const storeA = new PairingStore('../support', workspaceA);
    const code = codeOf(storeA.createRequest('mallory', 'Mallory'));
    storeA.approve(code);

    const storeB = new PairingStore('../support', workspaceB);
    expect(storeB.isApproved('mallory')).toBe(false);

    // Nothing may leak to the channels root.
    // channels ルートには何も漏れ出してはならない。
    const rootFiles = fs
      .readdirSync(channelsRoot())
      .filter((f) => f.endsWith('.json'));
    expect(rootFiles).toEqual([]);
  });

  // 【補足】`<ws>/sub/..` のように表記が違っても同じディレクトリなら同じスコープ（同じファイル）を指すことを検証。
  // paths.ts の canonicalizeWorkspacePath（resolve + realpath）による正規化が効いているかの確認。
  it('maps equivalent spellings of the same workspace to the same store', () => {
    const store = new PairingStore('support-bot', workspaceA);
    const sameViaRelativeHop = new PairingStore(
      'support-bot',
      path.join(workspaceA, 'sub', '..'),
    );

    const result = store.createRequest('sender-1', 'Sender One');
    expect(result).toEqual({ code: expect.any(String) });
    expect(sameViaRelativeHop.listPending()).toHaveLength(1);
  });

  // 【補足】ワークスペース指定時のファイルがスコープディレクトリ配下に作られ、グローバル直下には作られないことを検証。
  it('writes scoped files under channels/<workspace-scope>/, not the global dir', () => {
    const store = new PairingStore('support-bot', workspaceA);
    store.createRequest('sender-1', 'Sender One');

    const scopeDir = path.join(
      channelsRoot(),
      getWorkspaceScopeDirName(workspaceA),
    );
    expect(fs.existsSync(path.join(scopeDir, 'support-bot-pairing.json'))).toBe(
      true,
    );
    expect(
      fs.existsSync(path.join(channelsRoot(), 'support-bot-pairing.json')),
    ).toBe(false);
  });

  // 【補足】workspaceCwd を省略した場合は後方互換の旧グローバル配置（channels 直下）に書くことを検証。
  it('keeps the legacy global layout when no workspace is given', () => {
    const store = new PairingStore('support-bot');
    const code = codeOf(store.createRequest('sender-1', 'Sender One'));
    store.approve(code);

    expect(
      fs.existsSync(path.join(channelsRoot(), 'support-bot-allowlist.json')),
    ).toBe(true);
  });

  // 【補足】旧グローバル配置からスコープ配置への一回限りの移行（既存承認の引き継ぎ＝grandfathering）を検証するテスト群。
  // 実装（PairingStore.migrateLegacyState）は「コピー（移動ではない）」「既存のスコープ側ファイルは上書きしない」
  // 「チャネルごとのセンチネルファイル `<channel>.migrated` で一度きりに制限」「失敗時はセンチネルを書かず次回再試行」という方針。
  describe('legacy migration (grandfathering)', () => {
    // 【補足】旧配置に承認済み送信者（legacy-sender）と承認待ち要求（pending-sender、コード ABCDEFGH）を用意する。
    // 承認待ちは subject を持たない旧形式で、読み込み時に user 種別として補完される。
    const seedLegacy = () => {
      fs.mkdirSync(channelsRoot(), { recursive: true });
      fs.writeFileSync(
        path.join(channelsRoot(), 'support-bot-allowlist.json'),
        JSON.stringify(['legacy-sender']),
      );
      fs.writeFileSync(
        path.join(channelsRoot(), 'support-bot-pairing.json'),
        JSON.stringify([
          {
            senderId: 'pending-sender',
            senderName: 'Pending',
            code: 'ABCDEFGH',
            createdAt: Date.now(),
          },
        ]),
      );
    };

    // 【補足】旧配置のグループ許可リストもスコープ側にコピーされることを検証。
    it('copies the legacy group allowlist into the scoped store', () => {
      fs.mkdirSync(channelsRoot(), { recursive: true });
      fs.writeFileSync(
        path.join(channelsRoot(), 'support-bot-groups.json'),
        JSON.stringify(['legacy-group']),
      );
      const store = new PairingStore('support-bot', workspaceA);

      expect(store.isGroupApproved('legacy-group')).toBe(true);
    });

    // 【補足】旧配置の許可リストと承認待ち要求がスコープ側にコピーされることを検証。
    it('copies legacy global state into the scoped store once', () => {
      seedLegacy();
      const store = new PairingStore('support-bot', workspaceA);

      expect(store.isApproved('legacy-sender')).toBe(true);
      expect(store.listPending().map((r) => r.senderId)).toEqual([
        'pending-sender',
      ]);
    });

    // 【補足】subject を持たない旧形式の承認待ち要求は user 種別として扱われ、承認するとユーザー許可リストに入り、
    // グループ許可リストには入らないことを検証。
    it('approves a legacy pending request as a user request', () => {
      seedLegacy();
      const store = new PairingStore('support-bot', workspaceA);

      const approved = store.approve('ABCDEFGH');

      expect(approved?.subject).toEqual({
        type: 'user',
        id: 'pending-sender',
        name: 'Pending',
      });
      expect(store.isApproved('pending-sender')).toBe(true);
      expect(store.getGroupAllowlist()).toEqual([]);
    });

    // 【補足】移行は「移動」ではなく「コピー」なので、複数ワークスペースがそれぞれ同じ旧状態を引き継げ、
    // 旧ファイル自体も残ることを検証（並行稼働中の旧バージョンがまだ読むため）。
    it('lets every workspace grandfather the same legacy baseline (copy, not move)', () => {
      seedLegacy();
      const storeA = new PairingStore('support-bot', workspaceA);
      const storeB = new PairingStore('support-bot', workspaceB);

      expect(storeA.isApproved('legacy-sender')).toBe(true);
      expect(storeB.isApproved('legacy-sender')).toBe(true);
      expect(
        fs.existsSync(path.join(channelsRoot(), 'support-bot-allowlist.json')),
      ).toBe(true);
    });

    // 【補足】移行後の新しい承認はそのワークスペースにだけ書かれ、旧グローバルファイルは変更されないことを検証。
    it('diverges after migration: post-migration approvals stay per-workspace', () => {
      seedLegacy();
      const storeA = new PairingStore('support-bot', workspaceA);
      const storeB = new PairingStore('support-bot', workspaceB);

      const code = codeOf(storeA.createRequest('new-sender', 'New Sender'));
      storeA.approve(code);

      expect(storeA.isApproved('new-sender')).toBe(true);
      expect(storeB.isApproved('new-sender')).toBe(false);
      // The legacy global file is left untouched by scoped writes.
      // スコープ側への書き込みは旧グローバルファイルに一切触れない。
      const legacy = JSON.parse(
        fs.readFileSync(
          path.join(channelsRoot(), 'support-bot-allowlist.json'),
          'utf-8',
        ),
      ) as string[];
      expect(legacy).toEqual(['legacy-sender']);
    });

    // 【補足】あるワークスペースでの取り消しが旧ベースラインを変えず、まだ移行していない別ワークスペースは
    // 旧状態どおり承認済みを引き継げることを検証。
    it('does not mutate the legacy baseline when revoking in one workspace', () => {
      seedLegacy();
      const storeA = new PairingStore('support-bot', workspaceA);

      expect(storeA.revoke('legacy-sender')).toBe(true);
      expect(storeA.isApproved('legacy-sender')).toBe(false);

      const storeB = new PairingStore('support-bot', workspaceB);
      expect(storeB.isApproved('legacy-sender')).toBe(true);
      const legacy = JSON.parse(
        fs.readFileSync(
          path.join(channelsRoot(), 'support-bot-allowlist.json'),
          'utf-8',
        ),
      ) as string[];
      expect(legacy).toEqual(['legacy-sender']);
    });

    // 【補足】運用者がスコープ側の許可ファイルを削除して取り消した後、再起動しても旧ファイルから再コピーされて
    // 承認が「復活」しないことを検証（移行済みの印が残っているため）。
    it('does not resurrect senders revoked by deleting the scoped allowlist file', () => {
      seedLegacy();
      const store = new PairingStore('support-bot', workspaceA);
      expect(store.isApproved('legacy-sender')).toBe(true);

      // Operator "revokes" by deleting the scoped allowlist file. The scope
      // directory itself remains, which marks the migration as done — the
      // legacy allowlist must not be copied back in on the next start.
      //
      // 日本語
      // 運用者がスコープ側の許可リストファイルを削除して「取り消す」。スコープディレクトリ自体は残り、
      // それが移行完了の印になる——次回起動時に旧許可リストがコピーし直されてはならない。
      // 【注意: 実装との差異】現在の実装では移行完了の印は「ディレクトリの存在」ではなく、
      // チャネルごとのセンチネルファイル `support-bot.migrated` である（PairingStore.migrateLegacyState 参照）。
      // テストの期待結果自体はセンチネルが残っているため成り立つ。
      const scopedDir = path.join(
        channelsRoot(),
        getWorkspaceScopeDirName(workspaceA),
      );
      fs.rmSync(path.join(scopedDir, 'support-bot-allowlist.json'));

      const reopened = new PairingStore('support-bot', workspaceA);
      expect(reopened.isApproved('legacy-sender')).toBe(false);
    });

    it('does not absorb a legacy file that appears after the scope is in use', () => {
      // Scope comes into existence with only a pending file in the legacy
      // layout — the allowlist shows up later (e.g. written by an older
      // version still running). An in-use scope must not import it.
      //
      // 日本語
      // 旧配置に承認待ちファイルだけがある状態でスコープが作られ、許可リストは後から現れる
      // （例: まだ動いている旧バージョンが書き込む）。すでに使用中のスコープはそれを取り込んではならない。
      fs.mkdirSync(channelsRoot(), { recursive: true });
      fs.writeFileSync(
        path.join(channelsRoot(), 'support-bot-pairing.json'),
        JSON.stringify([
          {
            senderId: 'pending-sender',
            senderName: 'Pending',
            code: 'ABCDEFGH',
            createdAt: Date.now(),
          },
        ]),
      );
      const store = new PairingStore('support-bot', workspaceA);
      expect(store.listPending().map((r) => r.senderId)).toEqual([
        'pending-sender',
      ]);

      fs.writeFileSync(
        path.join(channelsRoot(), 'support-bot-allowlist.json'),
        JSON.stringify(['late-legacy-sender']),
      );
      const reopened = new PairingStore('support-bot', workspaceA);
      expect(reopened.isApproved('late-legacy-sender')).toBe(false);
    });

    it('closes the migration gate even when no legacy files existed at first startup', () => {
      // Rolling upgrade: this workspace first runs on new code before any
      // legacy state exists; an older version writes the global files later.
      // The first construction must still mark the migration as done so the
      // late legacy allowlist is not absorbed afterwards.
      //
      // 日本語
      // ローリングアップグレード: このワークスペースは旧状態が存在する前に新コードで初回起動し、
      // 旧バージョンが後からグローバルファイルを書く。初回の生成時にも移行完了の印を付けておかないと、
      // 後から現れた旧許可リストを吸収してしまう（コピー対象が無くてもセンチネルは書かれる）。
      const first = new PairingStore('support-bot', workspaceA);
      expect(first.isApproved('legacy-sender')).toBe(false);

      seedLegacy();
      const reopened = new PairingStore('support-bot', workspaceA);
      expect(reopened.isApproved('legacy-sender')).toBe(false);
      expect(reopened.listPending()).toEqual([]);
    });

    it('starts empty and does not throw when a legacy file is unreadable', () => {
      // A directory masquerading as the legacy allowlist file makes
      // copyFileSync throw — the constructor must stay best-effort.
      //
      // 日本語
      // 旧許可リストファイルの名前でディレクトリを置くと copyFileSync が例外を投げる——
      // それでもコンストラクタはベストエフォートで動き続け、空のストアとして使えなければならない。
      fs.mkdirSync(path.join(channelsRoot(), 'support-bot-allowlist.json'), {
        recursive: true,
      });
      const store = new PairingStore('support-bot', workspaceA);
      expect(store.isApproved('anyone')).toBe(false);
      const result = store.createRequest('new-sender', 'New');
      expect(result).toEqual({ code: expect.any(String) });
    });

    it('migrates every channel of a workspace, not only the first one constructed', () => {
      // One process starts several channels in turn (channel start supports
      // this); a directory-level gate would let only the first migrate.
      //
      // 日本語
      // 1 つのプロセスが複数のチャネルを順に起動することがある（channel start はこれをサポートする）。
      // ディレクトリ単位のゲートだと最初のチャネルしか移行できないため、チャネルごとのセンチネルが必要。
      fs.mkdirSync(channelsRoot(), { recursive: true });
      fs.writeFileSync(
        path.join(channelsRoot(), 'chan-a-allowlist.json'),
        JSON.stringify(['sender-a']),
      );
      fs.writeFileSync(
        path.join(channelsRoot(), 'chan-b-allowlist.json'),
        JSON.stringify(['sender-b']),
      );

      const storeA = new PairingStore('chan-a', workspaceA);
      const storeB = new PairingStore('chan-b', workspaceA);
      expect(storeA.isApproved('sender-a')).toBe(true);
      expect(storeB.isApproved('sender-b')).toBe(true);
    });

    it('migrates a channel whose legacy file appears after another channel initialized the scope', () => {
      // chan-a runs first with no legacy state; chan-b's legacy allowlist
      // exists when chan-b starts later in the same (now existing) scope dir.
      //
      // 日本語
      // chan-a が旧状態なしで先に起動し、chan-b は後から同じ（既に存在する）スコープディレクトリで起動する。
      // そのとき chan-b の旧許可リストは存在しているので、chan-b 分は移行されなければならない。
      const storeA = new PairingStore('chan-a', workspaceA);
      expect(storeA.isApproved('anyone')).toBe(false);

      fs.mkdirSync(channelsRoot(), { recursive: true });
      fs.writeFileSync(
        path.join(channelsRoot(), 'chan-b-allowlist.json'),
        JSON.stringify(['sender-b']),
      );
      const storeB = new PairingStore('chan-b', workspaceA);
      expect(storeB.isApproved('sender-b')).toBe(true);
    });

    // 【補足】ファイル単位のベストエフォート: 承認待ちファイルのコピーに失敗しても許可リストは移行されることを検証。
    it('still migrates the allowlist when the legacy pairing file is unreadable', () => {
      fs.mkdirSync(channelsRoot(), { recursive: true });
      // Directory masquerading as the pairing file makes its copy throw.
      // 承認待ちファイルの名前でディレクトリを置き、そのコピーを失敗させる。
      fs.mkdirSync(path.join(channelsRoot(), 'support-bot-pairing.json'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(channelsRoot(), 'support-bot-allowlist.json'),
        JSON.stringify(['legacy-sender']),
      );

      const store = new PairingStore('support-bot', workspaceA);
      expect(store.isApproved('legacy-sender')).toBe(true);
    });

    it('migrates legacy files written under a raw channel name that encodes differently', () => {
      // Pre-scoping code wrote legacy files under the RAW name; the encoded
      // name is only for scoped destinations. A name with a space must still
      // find its legacy state.
      //
      // 日本語
      // スコープ化以前のコードは旧ファイルを生の（エンコードしない）名前で書いていた。エンコード名は
      // スコープ側の書き込み先にだけ使う。空白を含む名前（エンコードで %20 になる）でも旧状態を見つけられる必要がある。
      fs.mkdirSync(channelsRoot(), { recursive: true });
      fs.writeFileSync(
        path.join(channelsRoot(), 'my channel-allowlist.json'),
        JSON.stringify(['spaced-sender']),
      );
      const store = new PairingStore('my channel', workspaceA);
      expect(store.isApproved('spaced-sender')).toBe(true);
    });

    it('retries a partially failed migration instead of locking in incomplete state', () => {
      // First run: pairing file copies, allowlist copy fails (directory
      // masquerading as the file). The sentinel must NOT be written, so a
      // later construction — after the operator fixes the file — completes
      // the migration instead of silently dropping approved senders.
      //
      // 日本語
      // 初回: 承認待ちファイルはコピーされ、許可リストのコピーは失敗する（ファイル名のディレクトリを置く）。
      // センチネルは書かれてはならない。そうすれば運用者がファイルを直した後の生成で移行が完了し、
      // 承認済み送信者が黙って失われることがない。
      fs.mkdirSync(channelsRoot(), { recursive: true });
      fs.writeFileSync(
        path.join(channelsRoot(), 'support-bot-pairing.json'),
        JSON.stringify([
          {
            senderId: 'pending-sender',
            senderName: 'Pending',
            code: 'ABCDEFGH',
            createdAt: Date.now(),
          },
        ]),
      );
      const badAllowlist = path.join(
        channelsRoot(),
        'support-bot-allowlist.json',
      );
      fs.mkdirSync(badAllowlist, { recursive: true });

      const first = new PairingStore('support-bot', workspaceA);
      expect(first.listPending().map((r) => r.senderId)).toEqual([
        'pending-sender',
      ]);
      expect(first.isApproved('legacy-sender')).toBe(false);

      // Operator repairs the legacy allowlist; the next construction picks
      // it up because the gate never closed.
      // 運用者が旧許可リストを修復する。ゲートが閉じていないので、次の生成時に取り込まれる。
      fs.rmdirSync(badAllowlist);
      fs.writeFileSync(badAllowlist, JSON.stringify(['legacy-sender']));
      const second = new PairingStore('support-bot', workspaceA);
      expect(second.isApproved('legacy-sender')).toBe(true);
    });

    // 【補足】スコープ側にすでに状態がある場合、後から旧ファイルが現れても上書き・取り込みしないことを検証。
    it('never overwrites existing scoped state with legacy content', () => {
      const store = new PairingStore('support-bot', workspaceA);
      const code = codeOf(store.createRequest('scoped-sender', 'Scoped'));
      store.approve(code);

      seedLegacy();
      const reopened = new PairingStore('support-bot', workspaceA);
      expect(reopened.isApproved('scoped-sender')).toBe(true);
      expect(reopened.isApproved('legacy-sender')).toBe(false);
    });
  });
});

// 【補足】グループ許可リストファイル（認可に直結する成果物）の耐久性を検証するテスト群。
// 破損ファイルを空と見なして上書きすると既存の承認がすべて消えるため、承認時は例外で拒否し、
// 読み取り時は fail-closed（未承認扱い）＋ stderr への警告とする実装方針を確認する。
describe('group allowlist durability', () => {
  let qwenHome: string;
  let workspace: string;
  let prevQwenHome: string | undefined;

  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-home-'));
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-ws-'));
    prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = prevQwenHome;
    }
    for (const dir of [qwenHome, workspace]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const groupsPath = () =>
    path.join(
      qwenHome,
      'channels',
      getWorkspaceScopeDirName(workspace),
      'support-bot-groups.json',
    );

  // 【補足】JSON が途中で切れた（torn write）許可リストがあるとき、approve は例外を投げ、
  // 承認待ち要求は残り（コードは再利用可能）、破損ファイルも手つかずで残ることを検証。
  it('refuses to rebuild an unreadable group allowlist on approve', () => {
    const store = new PairingStore('support-bot', workspace);
    const code = codeOf(
      store.createGroupRequest('group-a', 'Group A', 'sender-1', 'Alice'),
    );
    fs.mkdirSync(path.dirname(groupsPath()), { recursive: true });
    fs.writeFileSync(groupsPath(), '["group-b", "group-c"'); // torn JSON （途中で切れた JSON）

    expect(() => store.approve(code)).toThrow(/unreadable group allowlist/);

    // The pending request must survive the failed approve so the code stays
    // usable, and the corrupt file must be left untouched for the operator.
    //
    // 日本語
    // 承認に失敗しても承認待ち要求は残ってコードが引き続き使えなければならず、
    // 破損ファイルは運用者のために手を付けずに残さなければならない。
    expect(store.listPending()).toHaveLength(1);
    expect(fs.readFileSync(groupsPath(), 'utf-8')).toBe(
      '["group-b", "group-c"',
    );
  });

  // 【補足】読めない許可リストは「承認なし」として扱い（fail-closed＝安全側に倒す）、stderr に警告を出すことを検証。
  // vi.spyOn(process.stderr, 'write') で実際の出力を抑止しつつ呼び出しを記録し、finally で必ず元に戻す。
  it('fails closed and logs when the group allowlist is unreadable', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const store = new PairingStore('support-bot', workspace);
      fs.mkdirSync(path.dirname(groupsPath()), { recursive: true });
      fs.writeFileSync(groupsPath(), 'not json');

      expect(store.isGroupApproved('group-b')).toBe(false);
      expect(store.getGroupAllowlist()).toEqual([]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('group allowlist'),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】正常な既存許可リストへの承認は既存エントリを保持したまま追記し、
  // 一時ファイル＋rename による原子的書き込みの一時ファイル（.tmp）が残らないことを検証。
  it('keeps stored approvals when approving into an existing allowlist', () => {
    const store = new PairingStore('support-bot', workspace);
    fs.mkdirSync(path.dirname(groupsPath()), { recursive: true });
    fs.writeFileSync(groupsPath(), JSON.stringify(['group-b'], null, 2));
    const code = codeOf(
      store.createGroupRequest('group-a', 'Group A', 'sender-1', 'Alice'),
    );

    const approved = store.approve(code);

    expect(approved?.subject.id).toBe('group-a');
    expect(store.getGroupAllowlist()).toEqual(['group-b', 'group-a']);
    // The atomic write must not leave a temp file behind.
    // 原子的書き込みは一時ファイルを残してはならない。
    expect(
      fs
        .readdirSync(path.dirname(groupsPath()))
        .filter((name) => name.includes('.tmp')),
    ).toEqual([]);
  });
});

// 【補足】paths.ts の getWorkspaceScopeDirName（ワークスペースのパスから `<basename>-<sha256 先頭12桁>` 形式の
// スコープディレクトリ名を作る関数）の検証。同じパスなら同じ名前（安定性）、別パスなら別名（一意性）、
// 人が見て分かる basename を残しつつ安全でない文字を `_` に置換することを確認する。
describe('getWorkspaceScopeDirName', () => {
  it('is stable for a given path and unique across paths', () => {
    const a = getWorkspaceScopeDirName('/projects/app');
    expect(getWorkspaceScopeDirName('/projects/app')).toBe(a);
    expect(getWorkspaceScopeDirName('/other/app')).not.toBe(a);
  });

  it('keeps a recognizable basename and sanitizes unsafe characters', () => {
    const scope = getWorkspaceScopeDirName('/projects/my app!');
    expect(scope.startsWith('my_app_-')).toBe(true);
    expect(scope).toMatch(/^[a-zA-Z0-9._-]+$/);
  });
});

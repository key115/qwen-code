// 【補足】このファイルの役割: チャネルの「ペアリング（pairing）」状態をファイルに永続化するストア。
// 未知の送信者やグループが bot に話しかけると 8 文字のペアリングコードを発行し、運用者が
// `qwen channel pairing approve <code>`（packages/cli/src/commands/channel/pairing.ts）や
// デーモンの管理 API（packages/cli/src/serve/channel-management-service.ts）で承認すると、
// その送信者/グループが許可リスト（allowlist）に入る。
// - 判定側: SenderGate（ユーザー単位）と GroupGate（グループ単位）が isApproved()/isGroupApproved() と
//   createRequest()/createGroupRequest() を呼ぶ。
// - 生成: ChannelBase のコンストラクタで privatePolicy か groupPolicy が 'pairing' のときだけ作られる。
// - 保存先: `<qwen-home>/channels/<workspace-scope>/<channel>-pairing.json`（保留中リクエスト）、
//   `-allowlist.json`（承認済みユーザー）、`-groups.json`（承認済みグループ）、`.migrated`（移行済み印）。
// 認可（誰が bot を使えるか）の境界そのものなので、ファイル破損や競合時に承認を失わない工夫が多い。
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getGlobalQwenDir, getWorkspaceScopeDirName } from './paths.js';

// Alphabet without ambiguous chars: 0/O, 1/I
// 見間違えやすい文字（0/O、1/I）を除いたアルファベット
const SAFE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// 【補足】ペアリングコードの長さ（8 文字）。
const CODE_LENGTH = 8;
const EXPIRY_MS = 60 * 60 * 1000; // 1 hour （1 時間。保留中リクエストの有効期限）
// 【補足】同時に保留できるリクエストの上限（チャネル全体で共有）。超えると 'cap_reached' で拒否する。
const MAX_PENDING = 3;

// 【補足】保留中のペアリングリクエスト 1 件。senderId は「話しかけた人」、subject は「承認される対象」
// （ユーザー自身、またはグループ）。グループペアリングでは senderId と subject.id が異なる。
export interface PairingRequest {
  senderId: string;
  senderName: string;
  subject: PairingSubject;
  code: string;
  createdAt: number; // epoch ms （エポックミリ秒）
}

// 【補足】承認対象。type が 'user' なら承認でユーザー許可リスト、'group' ならグループ許可リストに入る。
export interface PairingSubject {
  type: 'user' | 'group';
  id: string;
  name: string;
}

// 【補足】リクエスト作成結果のユニオン型。成功時は { code }、拒否時は { rejected: 理由 }。
// 呼び出し側は `'code' in result` のようにプロパティの有無で分岐する（Java の sealed 型の代わり）。
// - sender_pending: その送信者が別の対象について既に保留中リクエストを持っている
// - cap_reached: 保留中リクエスト数が上限（MAX_PENDING）に達している
export type CreatePairingRequestResult =
  | { code: string }
  | { rejected: 'sender_pending' | 'cap_reached' };

// 【補足】ファイル上の旧形式。subject フィールド導入前のデータは subject を持たないため省略可能にしている。
// `Omit<T, K>` は型 T からプロパティ K を除いた型、`&` は型の合成（交差型）。
// readPending() で subject が無ければユーザー対象として補完する。
type StoredPairingRequest = Omit<PairingRequest, 'subject'> & {
  subject?: PairingSubject;
};

export class PairingStore {
  private dir: string;
  private pendingPath: string;
  private allowlistPath: string;
  private groupAllowlistPath: string;
  private migratedSentinelPath: string;

  /**
   * 【補足】ペアリング状態のファイルパスを決め、必要なら旧配置からの移行を行うコンストラクタ。
   * <workspace-scope> は paths.ts の getWorkspaceScopeDirName() が作る
   * 「ディレクトリ名 + パスの SHA-256 先頭 12 桁」。コンストラクタはファイルパスを決めるだけで、
   * 読み書きは各メソッド呼び出しのたびに同期 I/O（fs.*Sync）で行う（キャッシュしない）。
   *
   * @param channelName Channel name the state is keyed by. （状態のキーとなるチャネル名）
   * @param workspaceCwd Workspace working directory to scope the state to.
   *   When provided, files live under
   *   `<qwen-home>/channels/<workspace-scope>/` so two workspaces using the
   *   same channel name never share pairing requests or allowlist entries
   *   (see #7017 — sharing them is an authorization-boundary violation in
   *   multi-workspace daemon deployments). Omitting it preserves the legacy
   *   global layout (`<qwen-home>/channels/`).
   *   （状態をスコープするワークスペースの作業ディレクトリ。指定した場合、ファイルは
   *   `<qwen-home>/channels/<workspace-scope>/` 配下に置かれ、同じチャネル名を使う
   *   2 つのワークスペースがペアリングリクエストや許可リストを共有しない
   *   （#7017 参照 — 共有はマルチワークスペースのデーモン運用で認可境界の侵害になる）。
   *   省略すると従来のグローバル配置（`<qwen-home>/channels/`）のまま）
   */
  constructor(channelName: string, workspaceCwd?: string) {
    const channelsRoot = path.join(getGlobalQwenDir(), 'channels');
    this.dir = workspaceCwd
      ? path.join(channelsRoot, getWorkspaceScopeDirName(workspaceCwd))
      : channelsRoot;
    // Channel names come from user configuration keys and are not otherwise
    // restricted; encode them so a name like `../support` cannot climb out
    // of the scope directory and land both workspaces on one shared file —
    // that would silently undo the workspace isolation this store exists
    // for. Mirrors the GroupHistoryStore file-name encoding. Common names
    // (letters, digits, `-`, `_`, `.`) encode to themselves, so existing
    // layouts are unaffected.
    //
    // 日本語
    // チャネル名はユーザー設定のキーから来ており他に制約がないため、エンコードする。
    // `../support` のような名前でスコープディレクトリの外に出て、両ワークスペースが 1 つの共有ファイルに
    // 行き着く — このストアが存在する目的であるワークスペース分離を黙って無効にする — のを防ぐ。
    // GroupHistoryStore のファイル名エンコードに合わせている。一般的な名前（英数字、`-`、`_`、`.`）は
    // そのままの文字列になるため、既存の配置には影響しない。
    const safeChannelName = encodeURIComponent(channelName);
    this.pendingPath = path.join(this.dir, `${safeChannelName}-pairing.json`);
    this.allowlistPath = path.join(
      this.dir,
      `${safeChannelName}-allowlist.json`,
    );
    this.groupAllowlistPath = path.join(
      this.dir,
      `${safeChannelName}-groups.json`,
    );
    this.migratedSentinelPath = path.join(
      this.dir,
      `${safeChannelName}.migrated`,
    );
    if (workspaceCwd) {
      this.migrateLegacyState(channelsRoot, channelName);
    }
  }

  /**
   * One-time grandfathering of pre-scoping state: the first time this
   * (workspace, channel) pair is constructed, copy the legacy GLOBAL files in
   * so senders that were already approved stay approved after upgrading.
   *
   * Gated by a per-channel sentinel file inside the scope directory — NOT by
   * the directory itself: one workspace can start several channels in turn,
   * and a directory-level gate would let only the first channel ever migrate.
   * The sentinel is written even when there was nothing to copy, so a legacy
   * file written later (e.g. by an older version still running concurrently)
   * is never absorbed into a scope that already went through this decision.
   *
   * Each file is copied independently and best-effort (an unreadable pairing
   * file must not block the allowlist, and vice versa), via a
   * uniquely-named temp file + atomic rename so a crash mid-copy cannot
   * leave a truncated scoped file behind the closed gate. A file the scoped
   * store already has is never overwritten.
   *
   * Copy, not move: another workspace upgrading later must be able to
   * grandfather the same baseline, and an older qwen version running
   * concurrently still reads the global files.
   *
   * Revocation therefore means removing entries from this store's allowlist,
   * not deleting files or mutating the legacy global baseline.
   *
   * 日本語
   * スコープ導入前の状態を一度だけ引き継ぐ（grandfathering）: この（ワークスペース, チャネル）の組が
   * 初めて構築されたとき、旧来のグローバルファイルをコピーし、アップグレード前に承認済みだった送信者が
   * アップグレード後も承認済みのままになるようにする。
   *
   * 実行するかどうかはスコープディレクトリ内のチャネル単位の印ファイル（sentinel）で判定し、
   * ディレクトリの有無では判定しない: 1 つのワークスペースが複数チャネルを順に起動し得るので、
   * ディレクトリ単位の判定だと最初のチャネルしか移行されない。印はコピー対象が無くても書く。
   * そうすることで、後から書かれた旧ファイル（例: 並行稼働中の旧バージョンが書いたもの）が、
   * 既にこの判断を終えたスコープへ取り込まれることはない。
   *
   * 各ファイルは独立かつベストエフォートでコピーする（ペアリングファイルが読めなくても許可リストの
   * 移行を妨げてはならず、その逆も同様）。一意名の一時ファイル + アトミックな rename を使うので、
   * コピー途中でクラッシュしても、ゲートが閉じた状態で切り詰められたスコープ側ファイルが残ることはない。
   * スコープ側ストアに既にあるファイルは決して上書きしない。
   *
   * 移動ではなくコピー: 後でアップグレードする別のワークスペースも同じ基準状態を引き継げる必要があり、
   * 並行稼働中の古い qwen は今もグローバルファイルを読むため。
   *
   * したがって承認の取り消しは、このストアの許可リストからエントリを削除することで行い、
   * ファイル削除や旧グローバル基準状態の変更では行わない。
   */
  private migrateLegacyState(channelsRoot: string, channelName: string): void {
    try {
      if (fs.existsSync(this.migratedSentinelPath)) {
        return;
      }
      // Legacy files were written by pre-scoping code under the RAW channel
      // name; the encoded name is only used for the scoped destinations. The
      // containment check keeps a traversal-style raw name (e.g. `../x`)
      // from reading files outside the channels root.
      //
      // 日本語
      // 旧ファイルはスコープ導入前のコードが「生の（エンコード前の）」チャネル名で書いたもの。
      // エンコード後の名前はスコープ側のコピー先にだけ使う。包含チェックにより、走査型の生の名前
      // （例: `../x`）でチャネルルート外のファイルを読むことを防ぐ。
      // 【補足】legacyPairs は [旧パス, コピー先パス] のタプル配列。Array<[string, string]> は
      // 要素 2 個固定の配列型（タプル型）で、for...of の分割代入で取り出している。
      const legacyPairs: Array<[string, string]> = [
        [
          path.join(channelsRoot, `${channelName}-pairing.json`),
          this.pendingPath,
        ],
        [
          path.join(channelsRoot, `${channelName}-allowlist.json`),
          this.allowlistPath,
        ],
        [
          path.join(channelsRoot, `${channelName}-groups.json`),
          this.groupAllowlistPath,
        ],
      ];
      this.ensureDir();
      let allSucceeded = true;
      for (const [legacyPath, scopedPath] of legacyPairs) {
        try {
          if (path.dirname(path.resolve(legacyPath)) !== channelsRoot) {
            continue;
          }
          if (fs.existsSync(scopedPath) || !fs.existsSync(legacyPath)) {
            continue;
          }
          // 【補足】プロセス ID 付きの一時ファイルへコピーしてから rename する。同一ファイルシステム内の
          // rename はアトミックなので、読み手は「完全なファイル」か「ファイル無し」しか見ない。
          const tmpPath = `${scopedPath}.${process.pid}.migrating`;
          fs.copyFileSync(legacyPath, tmpPath);
          fs.renameSync(tmpPath, scopedPath);
        } catch (err) {
          // Best-effort per file: an unreadable legacy file must not block
          // the other file or prevent the channel from starting. Leave the
          // sentinel unwritten so the next construction retries this file.
          // ファイル単位のベストエフォート: 読めない旧ファイルがあっても、他のファイルの移行や
          // チャネルの起動を妨げてはならない。印ファイルは書かずに残し、次回の構築時にこのファイルを
          // 再試行させる。
          allSucceeded = false;
          process.stderr.write(
            `[PairingStore] legacy migration of ${path.basename(legacyPath)} ` +
              `failed for channel "${channelName}": ` +
              `${(err as Error)?.message}; will retry on next start\n`,
          );
        }
      }
      // The sentinel closes the gate permanently, so it is only written once
      // every present legacy file has been copied (or was already there): a
      // partial failure (ENOSPC, transient I/O) must not lock in incomplete
      // state and silently drop previously-approved senders.
      // 印ファイルはゲートを恒久的に閉じるため、存在した旧ファイルすべてのコピーが済んだ
      // （または既にあった）ときにだけ書く: 部分的な失敗（ENOSPC、一時的な I/O エラー）で
      // 不完全な状態を確定させ、承認済みだった送信者を黙って失ってはならない。
      if (allSucceeded) {
        fs.writeFileSync(this.migratedSentinelPath, '');
      }
    } catch (err) {
      // Best-effort: migration problems must not prevent the channel from
      // starting; the scoped store just starts empty and the migration is
      // retried on the next construction.
      // ベストエフォート: 移行の問題でチャネルの起動を妨げてはならない。スコープ側ストアは空で始まり、
      // 移行は次回の構築時に再試行される。
      process.stderr.write(
        `[PairingStore] legacy migration failed for channel ` +
          `"${channelName}": ${(err as Error)?.message}; scoped store starts empty\n`,
      );
    }
  }

  // 【補足】ユーザーが承認済み（許可リストに含まれる）か。SenderGate の 'pairing' ポリシーから
  // メッセージ受信のたびに呼ばれ、毎回ファイルを読む（承認が即座に反映される）。
  isApproved(senderId: string): boolean {
    const list = this.readAllowlist();
    return list.includes(senderId);
  }

  // 【補足】グループが承認済みか。GroupGate の 'pairing' ポリシーから呼ばれる。
  isGroupApproved(groupId: string): boolean {
    return this.readGroupAllowlist().includes(groupId);
  }

  /**
   * Create a pairing request for an unknown sender.
   * Returns the code if created; if the subject already has a non-expired
   * pending request, returns that code. Rejects with `sender_pending` when
   * the sender already holds a request for another subject, or
   * `cap_reached` when the pending cap is reached.
   *
   * 日本語
   * 未知の送信者向けにペアリングリクエストを作成する。
   * 作成できればコードを返す。対象に期限切れでない保留中リクエストが既にあれば、そのコードを返す。
   * 送信者が別の対象についてリクエストを保持している場合は `sender_pending`、
   * 保留数が上限に達している場合は `cap_reached` で拒否する。
   * 【補足】SenderGate.check() から呼ばれ、返ったコードはチャネルが送信者に返信して運用者に伝えてもらう。
   */
  createRequest(
    senderId: string,
    senderName: string,
  ): CreatePairingRequestResult {
    return this.createSubjectRequest(
      { type: 'user', id: senderId, name: senderName },
      senderId,
      senderName,
    );
  }

  // 【補足】グループ承認用のリクエストを作成する（GroupGate.check() から、bot へのメンション/返信時に呼ばれる）。
  // 承認対象はグループだが、「誰が話しかけたか」として senderId も記録し、送信者ごとの保留数制限に使う。
  createGroupRequest(
    groupId: string,
    groupName: string,
    senderId: string,
    senderName: string,
  ): CreatePairingRequestResult {
    return this.createSubjectRequest(
      { type: 'group', id: groupId, name: groupName },
      senderId,
      senderName,
    );
  }

  // 【補足】ユーザー/グループ共通のリクエスト作成処理。手順:
  //   1. 保留中リクエストを読み、期限切れ（1 時間超）を除外する
  //   2. 同じ対象の保留があれば既存コードを返す（再メンションで新コードを乱発しない）
  //   3. 同じ送信者が別対象の保留を持っていれば sender_pending で拒否
  //   4. 上限（MAX_PENDING）到達なら cap_reached で拒否
  //   5. 新コードを生成して保存（期限切れ除外後の一覧で書き戻すので、ここで掃除も兼ねる）
  // 【補足】ファイルの読み→書きはロックしていないため、別プロセスと同時に書くと後勝ちになる【推測】。
  private createSubjectRequest(
    subject: PairingSubject,
    senderId: string,
    senderName: string,
  ): CreatePairingRequestResult {
    const pending = this.readPending();

    // Purge expired
    // 期限切れを除外する
    const now = Date.now();
    const active = pending.filter((r) => now - r.createdAt < EXPIRY_MS);

    // Check if the same user or group already has a pending request
    // 同じユーザーまたはグループに保留中のリクエストが既にあるか確認する
    const existing = active.find(
      (request) =>
        request.subject.type === subject.type &&
        request.subject.id === subject.id,
    );
    if (existing) {
      return { code: existing.code };
    }

    // One sender may hold only one pending request at a time: without this
    // limit one sender could occupy every shared slot and block all other
    // pairing requests until expiry. Subject-keyed dedup (above) keeps
    // re-mentions of the same group returning its existing code instead of
    // tripping this check.
    //
    // 日本語
    // 1 人の送信者が同時に保持できる保留中リクエストは 1 件だけ: この制限が無いと、1 人の送信者が
    // 共有の枠をすべて占有し、期限切れまで他のペアリングリクエストを全部ブロックできてしまう。
    // 対象単位の重複排除（上）により、同じグループへの再メンションはこのチェックに引っかからず、
    // 既存コードが返される。
    if (active.some((request) => request.senderId === senderId)) {
      return { rejected: 'sender_pending' };
    }

    // Cap check
    // 上限チェック
    if (active.length >= MAX_PENDING) {
      return { rejected: 'cap_reached' };
    }

    const code = generateCode();
    active.push({ senderId, senderName, subject, code, createdAt: now });
    this.writePending(active);
    return { code };
  }

  /**
   * Approve a pairing request by code.
   * Returns the request if found, or null if not found / expired.
   *
   * 日本語
   * コードを指定してペアリングリクエストを承認する。
   * 見つかればそのリクエストを、見つからない/期限切れなら null を返す。
   * 【補足】呼び出し元: packages/cli/src/commands/channel/pairing.ts（CLI の approve サブコマンド）と
   * packages/cli/src/serve/channel-management-service.ts（デーモンの管理 API）。コードは大文字化して
   * 比較するので、運用者が小文字で入力しても一致する。
   */
  approve(code: string): PairingRequest | null {
    const pending = this.readPending();
    const now = Date.now();
    const idx = pending.findIndex(
      (r) => r.code === code.toUpperCase() && now - r.createdAt < EXPIRY_MS,
    );
    if (idx === -1) return null;

    const request = pending[idx]!;

    // Persist the approval BEFORE consuming the request: if the allowlist
    // write fails (or an existing allowlist file is unreadable and we refuse
    // to rebuild it from []), the request stays pending and the code remains
    // usable instead of being silently burned.
    //
    // 日本語
    // リクエストを消費する「前に」承認を永続化する: 許可リストの書き込みが失敗した場合
    // （または既存の許可リストファイルが読めず、[] から作り直すことを拒否した場合）、リクエストは
    // 保留のまま残り、コードが黙って無効化されずに再利用できる。
    // 【注意: 実装との差異】「読めない既存ファイルを [] から作り直すことを拒否する」のは、
    // readGroupAllowlist(true)（strict）を使うグループ側だけ。ユーザー側の readAllowlist() は
    // 読めない場合も [] を返すため、破損したユーザー許可リストは今回の承認 1 件で上書きされ得る。
    if (request.subject.type === 'group') {
      const groups = this.readGroupAllowlist(true);
      if (!groups.includes(request.subject.id)) {
        groups.push(request.subject.id);
        this.writeGroupAllowlist(groups);
      }
    } else {
      const users = this.readAllowlist();
      if (!users.includes(request.subject.id)) {
        users.push(request.subject.id);
        this.writeAllowlist(users);
      }
    }

    pending.splice(idx, 1);
    this.writePending(pending);

    return request;
  }

  // 【補足】期限切れを除いた保留中リクエスト一覧（CLI の pairing list や管理 API 用）。ファイルは書き換えない。
  listPending(): PairingRequest[] {
    const pending = this.readPending();
    const now = Date.now();
    return pending.filter((r) => now - r.createdAt < EXPIRY_MS);
  }

  getAllowlist(): string[] {
    return this.readAllowlist();
  }

  getGroupAllowlist(): string[] {
    return this.readGroupAllowlist();
  }

  // 【補足】承認の取り消し。対象が許可リストに無ければ false を返し、ファイルを書かない。
  revoke(senderId: string): boolean {
    const list = this.readAllowlist();
    const next = list.filter((id) => id !== senderId);
    if (next.length === list.length) {
      return false;
    }
    this.writeAllowlist(next);
    return true;
  }

  revokeGroup(groupId: string): boolean {
    const list = this.readGroupAllowlist();
    const next = list.filter((id) => id !== groupId);
    if (next.length === list.length) {
      return false;
    }
    this.writeGroupAllowlist(next);
    return true;
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true });
    }
  }

  // 【補足】保留中リクエストを読む。ファイルが無い・壊れている場合は空配列（例外を外に出さない）。
  // 旧形式（subject 無し）のレコードは「送信者本人を対象とするユーザーリクエスト」として補完する。
  // `{ ...request, subject: ... }` はスプレッド構文によるコピー + 上書き。
  private readPending(): PairingRequest[] {
    try {
      const data = fs.readFileSync(this.pendingPath, 'utf-8');
      const requests = JSON.parse(data) as StoredPairingRequest[];
      return requests.map((request) => ({
        ...request,
        subject: request.subject ?? {
          type: 'user',
          id: request.senderId,
          name: request.senderName,
        },
      }));
    } catch {
      return [];
    }
  }

  private writePending(requests: PairingRequest[]): void {
    this.ensureDir();
    fs.writeFileSync(this.pendingPath, JSON.stringify(requests, null, 2));
  }

  private readAllowlist(): string[] {
    try {
      const data = fs.readFileSync(this.allowlistPath, 'utf-8');
      return JSON.parse(data) as string[];
    } catch {
      return [];
    }
  }

  private writeAllowlist(list: string[]): void {
    this.ensureDir();
    fs.writeFileSync(this.allowlistPath, JSON.stringify(list, null, 2));
  }

  // 【補足】グループ許可リストを読む。strict=true（approve() から使用）では、ファイルが存在するのに
  // 読めない場合に例外を投げ、空配列からの再構築で既存の承認を消してしまうのを防ぐ。
  // strict=false（通常の判定）では警告を stderr に出して空として扱う（安全側 = 全グループ未承認）。
  private readGroupAllowlist(strict = false): string[] {
    try {
      const data = fs.readFileSync(this.groupAllowlistPath, 'utf-8');
      return JSON.parse(data) as string[];
    } catch (err) {
      const exists = fs.existsSync(this.groupAllowlistPath);
      if (strict && exists) {
        // An existing-but-unreadable allowlist (torn write, permissions)
        // must not be silently rebuilt from []: that would permanently
        // discard every stored group approval on the next write.
        // 存在するのに読めない許可リスト（書き込み途中の破損、権限）を [] から黙って作り直しては
        // ならない: 次の書き込みで保存済みのグループ承認をすべて恒久的に失うことになる。
        throw new Error(
          `refusing to rewrite unreadable group allowlist ` +
            `"${path.basename(this.groupAllowlistPath)}": ` +
            `${(err as Error)?.message}`,
        );
      }
      if (exists) {
        process.stderr.write(
          `[PairingStore] group allowlist ` +
            `"${path.basename(this.groupAllowlistPath)}" is unreadable ` +
            `(${(err as Error)?.message}); treating as empty — stored group ` +
            `approvals are not in effect and will be lost on the next approve\n`,
        );
      }
      return [];
    }
  }

  private writeGroupAllowlist(list: string[]): void {
    this.ensureDir();
    // Atomic temp+rename: this file is an authorization artifact, and a torn
    // write left behind by a crash mid-write would read as "no approvals".
    // アトミックな一時ファイル + rename: このファイルは認可の成果物であり、書き込み途中のクラッシュで
    // 残った途切れたファイルは「承認なし」と読まれてしまう。
    const tmpPath = `${this.groupAllowlistPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(list, null, 2));
    fs.renameSync(tmpPath, this.groupAllowlistPath);
  }
}

// 【補足】ペアリングコードを生成する。Math.random ではなく暗号論的乱数 crypto.randomInt() を使い、
// コードを推測されて第三者が承認を横取りしにくくしている。32 文字 × 8 桁 = 約 1.1 兆通り。
function generateCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += SAFE_ALPHABET[crypto.randomInt(SAFE_ALPHABET.length)];
  }
  return code;
}

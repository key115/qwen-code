// 【補足】このファイルの役割: レガシー（単独起動用）Email チャンネルの永続状態（state.json）の
// 型定義・検証・読み書き。IMAP の UID 進捗、処理待ち UID、送信待ちメール、重複排除用ダイジェスト、
// 返信ルートを保存し、再起動後も同じメールを二重処理せず、スレッドを継続できるようにする。
// 呼び出し元: email-channel.ts の EmailChannel（EmailStateStore）。digest / isMessageId は
// message.ts・managed-state.ts・managed-email-adapter.ts からも使われる。
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  getGlobalQwenDir,
  getWorkspaceScopeDirName,
} from '@qwen-code/channel-base';
import type { EmailSettings } from './config.js';
import { normalizeAddress } from './config.js';

// 【補足】あるスレッドへの返信に必要な情報。sender = 相手アドレス、threadId = セッション振り分け用 ID、
// parent = 直接の返信先 Message-ID（In-Reply-To）、references = References ヘッダー、
// subject = 件名、ids = このスレッドに属すると判明している Message-ID 群（スレッド照合用）。
export interface ReplyRoute {
  sender: string;
  threadId: string;
  parent: string;
  references: string[];
  subject: string;
  ids: string[];
}

// 【補足】永続状態。version: 1 はリテラル型（値 1 しか許さない型。スキーマ版の識別用）。
// - uidValidity / lastUid: IMAP の UIDVALIDITY と処理済み最大 UID（新着の判定基準）。
//   UIDVALIDITY が変わるとサーバー側で UID が振り直されたことを意味する。
// - pending: 取得したがまだ処理し終えていない UID（再起動時に再処理）。
// - outboundPending: 送信中（結果未確定）の返信の Message-ID。
// - recent: 最近処理したメールのダイジェスト（重複排除用、SHA-256 の 16 進文字列）。
// - routes: 返信ルートの履歴。
export interface EmailState {
  version: 1;
  uidValidity: string;
  lastUid: number;
  pending: number[];
  outboundPending: string[];
  recent: string[];
  routes: ReplyRoute[];
}

// 【補足】SHA-256 の 16 進ダイジェスト。threadId や重複排除キーの生成に使う。
export const digest = (value: string): string =>
  createHash('sha256').update(value).digest('hex');
// 【補足】`<...>` 形式で空白・制御文字（\p{Cc}）を含まない 998 文字以内（メール 1 行の上限）の
// Message-ID かを判定する型ガード。`u` フラグは \p{...}（Unicode プロパティ）を使うために必要。
export const isMessageId = (value: unknown): value is string =>
  typeof value === 'string' && /^<[^<>\s\p{Cc}]{1,998}>$/u.test(value);
// 【補足】IMAP の UID は 1〜2^32-1 の符号なし 32 ビット整数。
const isUid = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  Number(value) > 0 &&
  Number(value) <= 0xffffffff;
const strings = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= max &&
  value.every((entry) => typeof entry === 'string');

// 【補足】読み込んだ JSON が EmailState として妥当かを厳密に検証する型ガード。
// 各配列の件数上限（pending 33、outboundPending 64、recent 1024、routes 256 など）も確認し、
// 改ざん・破損したファイルで巨大なデータを読み込んだり、ヘッダーに不正値が混入したりするのを防ぐ。
// `value as EmailState` は型アサーション（Java のキャストに近いが実行時チェックはない）なので、
// 以降のフィールドごとの検証で実際の形を確かめている。
export function validState(value: unknown): value is EmailState {
  if (!value || typeof value !== 'object') return false;
  const state = value as EmailState;
  return (
    state.version === 1 &&
    typeof state.uidValidity === 'string' &&
    /^\d+$/.test(state.uidValidity) &&
    isUid(Number(state.uidValidity)) &&
    (state.lastUid === 0 || isUid(state.lastUid)) &&
    Array.isArray(state.pending) &&
    state.pending.length <= 33 &&
    state.pending.every((uid) => isUid(uid) && uid <= state.lastUid) &&
    strings(state.outboundPending, 64) &&
    state.outboundPending.every(isMessageId) &&
    strings(state.recent, 1024) &&
    state.recent.every((id) => /^[a-f0-9]{64}$/.test(id)) &&
    Array.isArray(state.routes) &&
    state.routes.length <= 256 &&
    state.routes.every(
      (route) =>
        route &&
        typeof route.sender === 'string' &&
        normalizeAddress(route.sender) === route.sender &&
        typeof route.threadId === 'string' &&
        /^[a-f0-9]{64}$/.test(route.threadId) &&
        isMessageId(route.parent) &&
        strings(route.references, 30) &&
        route.references.length > 0 &&
        route.references.every(isMessageId) &&
        typeof route.subject === 'string' &&
        route.subject.length <= 200 &&
        !/[\r\n\0]/.test(route.subject) &&
        strings(route.ids, 64) &&
        route.ids.length > 0 &&
        route.ids.every(isMessageId),
    )
  );
}

// 【補足】state.json の保存場所の決定と読み書きを担う。
// 保存先: ~/.qwen/channels/<ワークスペース別ディレクトリ>/email-<設定のハッシュ>/state.json
export class EmailStateStore {
  readonly directory: string;
  readonly file: string;

  constructor(name: string, cwd: string, settings: EmailSettings) {
    // Keep standalone and daemon storage identical; credentials never define identity.
    // 単独起動とデーモンで保存場所を同一に保つ。認証情報（パスワード）は識別に使わない。
    // 【補足】チャンネル名・IMAP ホスト/ポート/ユーザー・フォルダ・アドレスのハッシュをキーにするため、
    // パスワードを変えても状態は引き継がれ、別のメールボックスを指すと別の状態になる。
    const key = digest(
      JSON.stringify([
        name,
        settings.imapHost.toLowerCase(),
        settings.imapPort,
        settings.imapUser,
        settings.folder,
        settings.address,
      ]),
    );
    this.directory = join(
      getGlobalQwenDir(),
      'channels',
      getWorkspaceScopeDirName(cwd),
      `email-${key}`,
    );
    this.file = join(this.directory, 'state.json');
  }

  // 【補足】状態を読み込む。ファイルが無ければ（初回起動）undefined。
  // 壊れている・不正な場合は勝手に初期化せず例外で停止する（メールの再処理や取りこぼしを避けるため）。
  load(): EmailState | undefined {
    try {
      const value: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!validState(value)) throw new Error('invalid state');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(
        'Email state is unreadable or invalid; restore it before restarting.',
      );
    }
  }

  // 【補足】アトミックな保存: 一時ファイルを排他作成（'wx'、権限 0600）→ 書き込み → fsync で
  // ディスクへ確実に書き出し → rename で置き換え。途中でクラッシュしても state.json が
  // 中途半端な内容にならない。finally で一時ファイルを必ず掃除する（rename 成功後は既に存在しない）。
  // ディレクトリ権限 0700 は他ユーザーからの閲覧を防ぐため。
  save(state: EmailState): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `${randomUUID()}.tmp`);
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(state));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.file);
    } catch {
      throw new Error('Email state could not be saved; admission stopped.');
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

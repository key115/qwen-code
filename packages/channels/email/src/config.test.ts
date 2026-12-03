// 【補足】このファイルの役割: Email チャンネル（IMAP 受信・SMTP 返信）の設定検証（config.ts）・
// 本文の整形（message.ts の boundedText）・永続状態（state.ts の EmailStateStore / validState）の単体テスト。
// メールは外部から誰でも送れる入力なので、アドレスの厳格な正規化（ヘッダーインジェクション防止）、
// 上限値の検証、壊れた状態ファイルを安全側で拒否すること（fail closed）を重点的に確認している。
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addressList, emailSettings, normalizeAddress } from './config.js';
import { EmailStateStore, validState } from './state.js';
import { boundedText } from './message.js';

// 【補足】必須項目だけを埋めた最小の有効設定。各テストでスプレッド構文 `{ ...settings, x: y }` により一部を上書きして使う。
const settings = {
  address: 'agent@example.com',
  imapHost: 'imap.example.com',
  imapUser: 'agent',
  imapPassword: 'secret',
  smtpHost: 'smtp.example.com',
  smtpUser: 'agent',
  smtpPassword: 'secret',
};
describe('email configuration and bounds', () => {
  // 【補足】normalizeAddress は前後空白除去・小文字化した「表示名なしの素のアドレス」だけを返す。
  // 表示名付き・カンマ/セミコロン区切りの複数宛先・改行入り（"\r\nBcc:" を差し込むヘッダーインジェクション）・
  // 空文字・undefined はすべて undefined（不正）になることを検証する。
  // addressList は配列を正規化して重複を除く。配列でなく文字列 1 つを渡すとエラー（'bare' を含むメッセージ）。
  it('normalizes bare addresses and rejects recipient lists/header injection', () => {
    expect(normalizeAddress(' ALICE@Example.Com ')).toBe('alice@example.com');
    for (const value of [
      'Alice <alice@example.com>',
      'a@example.com,b@example.com',
      'a@example.com\r\nBcc:b@example.com',
      'a@example.com; b@example.com',
      '',
      undefined,
    ])
      expect(normalizeAddress(value)).toBeUndefined();
    expect(
      addressList(['A@example.com', 'a@example.com'], 'allowedUsers'),
    ).toEqual(['a@example.com']);
    expect(() => addressList('a@example.com', 'allowedUsers')).toThrow('bare');
  });
  // 【補足】emailSettings() の既定値と検証を確認する。
  // - 既定は TLS 有効で、IMAP 993 / SMTP 465。TLS 無効なら 143 / 587（STARTTLS 用の標準ポート）に切り替わる。
  // - 真偽値に文字列 'false'、ポートに NaN、負やInfinityのサイズ、0 のポーリング間隔、メールでは使えない
  //   pairing ポリシーや dispatchMode（collect / inject）は例外になる。
  // - パスワードに改行が入っている場合のエラーメッセージに値そのものを含めない（秘密情報をログに出さない）。
  it('requires TLS modes and finite size/time/port bounds without echoing values', () => {
    expect(emailSettings(settings)).toMatchObject({
      imapPort: 993,
      smtpPort: 465,
      imapSecure: true,
      smtpSecure: true,
    });
    expect(
      emailSettings({ ...settings, imapSecure: false, smtpSecure: false }),
    ).toMatchObject({ imapPort: 143, smtpPort: 587 });
    for (const override of [
      { smtpSecure: 'false' },
      { imapPort: NaN },
      { maxTextLength: -1 },
      { maxMessageBytes: Infinity },
      { pollInterval: 0 },
      { privatePolicy: 'pairing' },
      { dispatchMode: 'collect' },
      { dispatchMode: 'inject' },
    ])
      expect(() => emailSettings({ ...settings, ...override })).toThrow();
    // The two modes email can honour keep their durable per-delivery claim.
    // メールが対応できる 2 つのモード（followup / steer）は、配信ごとの永続的な処理権（claim）の仕組みを維持したまま受け付けられる。
    expect(
      emailSettings({ ...settings, dispatchMode: 'followup' }),
    ).toBeTruthy();
    expect(emailSettings({ ...settings, dispatchMode: 'steer' })).toBeTruthy();
    expect(() =>
      emailSettings({ ...settings, smtpPassword: '\r\nsecret' }),
    ).toThrow('Email smtpPassword must be a non-empty single-line string.');
  });
  // 【補足】dispatchMode に null を明示しても「未設定」と同じ扱いになること、
  // 非対応モードのエラーメッセージには指定された値そのものが含まれること（設定ミスの原因が分かるように）を検証する。
  it('admits null as unset and names the refused dispatch mode', () => {
    // An explicit null is unset: the channel falls back to followup, exactly
    // as if the key had been omitted.
    // null を明示した場合は未設定とみなす: キーを省略したときとまったく同じく、チャンネルは followup にフォールバックする。
    expect(emailSettings({ ...settings, dispatchMode: null })).toEqual(
      emailSettings(settings),
    );
    // The refusal names the offending value instead of only the two it knows.
    // 拒否メッセージには、対応している 2 つのモード名だけでなく、問題の値そのものを含める。
    for (const dispatchMode of ['collect', 'inject', 'broadcast']) {
      expect(() => emailSettings({ ...settings, dispatchMode })).toThrow(
        `Email does not support dispatchMode "${dispatchMode}"`,
      );
    }
  });
  // 【補足】boundedText は本文から「> 引用」「-- 署名区切り」「On ... wrote:（返信元の引用見出し）」以降を
  // 取り除き、最大長で切り詰める。返信メールに含まれる過去のやり取りをエージェントへの新しい依頼と誤認しないため。
  it('bounds body text and removes conventional quote/signature blocks', () => {
    expect(boundedText('new\n\n> old', 200)).toBe('new');
    expect(boundedText('new\n-- \nsignature', 200)).toBe('new');
    expect(boundedText('new\nOn Monday Alice wrote:\nold', 200)).toBe('new');
    expect(boundedText('abcdef', 3)).toBe('abc');
  });
  // 【補足】EmailStateStore の保存先ファイル（state.json）がどう決まるかを検証する。
  // - シンボリックリンク経由の同じワークスペース、かつパスワードだけ変更（credential rotation）→ 同じファイル
  //   （パスワード変更で処理済み状態が失われ、古いメールに再返信してしまうのを防ぐ）。
  // - 別ワークスペース・別 IMAP ユーザー・別チャンネル名 → 別ファイル（状態の混線を防ぐ）。
  // 一時ディレクトリは finally で必ず削除する。
  it('isolates workspaces/accounts but keeps canonical paths and credential rotation stable', () => {
    const directory = mkdtempSync(join(tmpdir(), 'email-scope-'));
    try {
      const workspace = join(directory, 'workspace');
      mkdirSync(workspace);
      const alias = join(directory, 'alias');
      symlinkSync(workspace, alias, 'dir');
      const normal = new EmailStateStore(
        'mail',
        workspace,
        emailSettings(settings),
      );
      expect(
        new EmailStateStore(
          'mail',
          alias,
          emailSettings({ ...settings, imapPassword: 'rotated' }),
        ).file,
      ).toBe(normal.file);
      expect(
        new EmailStateStore(
          'mail',
          join(directory, 'other'),
          emailSettings(settings),
        ).file,
      ).not.toBe(normal.file);
      expect(
        new EmailStateStore(
          'mail',
          workspace,
          emailSettings({ ...settings, imapUser: 'other' }),
        ).file,
      ).not.toBe(normal.file);
      expect(
        new EmailStateStore('other-name', workspace, emailSettings(settings))
          .file,
      ).not.toBe(normal.file);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  // 【補足】validState は読み込んだ状態ファイルが正しい形かを判定する型ガード。
  // 負の lastUid、型の違う pending 要素、IMAP の UIDVALIDITY として不正な 0 や 32 ビット範囲外の値、
  // 空の route、null はすべて false（不正）とし、壊れた状態を信用して誤動作しない（fail closed）ことを確認する。
  it('fails closed on invalid durable state', () => {
    const empty = {
      version: 1,
      uidValidity: '1',
      lastUid: 0,
      pending: [],
      outboundPending: [],
      recent: [],
      routes: [],
    };
    expect(validState(empty)).toBe(true);
    expect(validState({ ...empty, lastUid: -1 })).toBe(false);
    expect(validState({ ...empty, pending: [1] })).toBe(false);
    expect(validState({ ...empty, uidValidity: '0' })).toBe(false);
    expect(validState({ ...empty, uidValidity: '4294967296' })).toBe(false);
    expect(validState({ ...empty, routes: [{}] })).toBe(false);
    expect(validState(null)).toBe(false);
  });
});

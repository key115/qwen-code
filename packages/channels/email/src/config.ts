// 【補足】このファイルの役割: Email チャンネル（IMAP で受信・SMTP で返信するメール連携）の設定値を
// 検証・正規化し、既定値を補った EmailSettings を作る。あわせてメールアドレスの正規化ヘルパーを提供する。
// 呼び出し元: email-channel.ts の EmailChannel コンストラクタ、managed-email-adapter.ts の
// ManagedEmailAdapter コンストラクタ、index.ts の validateConfig（設定保存時の検証）。
// 不正な設定は例外（Error）で知らせる。メッセージ文字列は UI/ログにそのまま出る。
import {
  MAX_POLL_INTERVAL_MS,
  resolvePrivatePolicy,
} from '@qwen-code/channel-base';

// Shared with the management descriptor's `maximum` so the editor's inline
// bound and the runtime's bound cannot drift apart (the convention
// PollingChannelBase documents for MAX_POLL_INTERVAL_MS).
//
// 日本語
// 管理用ディスクリプタの `maximum` と共有することで、エディター上の入力上限と実行時の上限が
// ずれないようにしている（PollingChannelBase が MAX_POLL_INTERVAL_MS について文書化している慣習と同じ）。
// 【補足】MAX_MESSAGE_BYTES / MAX_ATTACHMENT_BYTES は 1 通・添付 1 件あたりの上限設定値の最大（50MiB）、
// MAX_TEXT_LENGTH はエージェントに渡す本文の最大文字数の上限。実際の既定値は emailSettings() 内で指定。
export const MAX_MAILBOX_PORT = 65535;
export const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_TEXT_LENGTH = 100_000;
export { MAX_POLL_INTERVAL_MS };

// 【補足】メールアドレスを前後空白除去・小文字化し、「表示名なしの素の ASCII アドレス」
// （例: user@example.com）であれば返す。"Name <a@b>" やカンマ区切りの複数アドレスは undefined。
// 254 文字は RFC 上のアドレス長の上限。ヘッダーインジェクションや送信先の取り違えを防ぐ目的。
export function normalizeAddress(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const address = value.trim().toLowerCase();
  // Deliberately accept a bare ASCII mailbox, never an address list or display name.
  // 意図的に素の ASCII メールボックスだけを受け付け、アドレスリストや表示名付きは決して受け付けない。
  return address.length <= 254 &&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(
      address,
    )
    ? address
    : undefined;
}

// 【補足】アドレスの配列設定（allowedUsers / operators / proactiveRecipients）を検証し、
// 正規化・重複排除した配列を返す。1 件でも不正なら例外。未設定なら空配列。
// `normalizeAddress(item)!` の `!` は非 null アサーション（直前の some() で検証済みなので undefined ではない）。
export function addressList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => !normalizeAddress(item))) {
    throw new Error(`Email ${field} must contain bare email addresses.`);
  }
  return [...new Set(value.map((item) => normalizeAddress(item)!))];
}

// 【補足】生の設定オブジェクトを検証して型付きの設定値を返す。戻り値の型は明示せず推論させ、
// ファイル末尾で `ReturnType<typeof emailSettings>` として EmailSettings 型に再利用している。
// 内部のヘルパー:
// - text: 空でない 1 行文字列（CR/LF/NUL を含むとメールヘッダーやプロトコルに注入できるため拒否）。
// - number: 1〜max の安全な整数。
// - secure: TLS 直結にするか（既定 true）。false なら IMAP は STARTTLS、SMTP は requireTLS で暗号化を強制。
// ポート既定値: IMAP は 993（TLS）/143、SMTP は 465（TLS）/587。
// privatePolicy の pairing は使えない（メールではペアリングコードのやり取りを行わないため【推測】）。
export function emailSettings(raw: Readonly<Record<string, unknown>>) {
  const text = (key: string, fallback?: string): string => {
    const value = raw[key] ?? fallback;
    if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
      throw new Error(`Email ${key} must be a non-empty single-line string.`);
    }
    return value;
  };
  const number = (key: string, fallback: number, max: number): number => {
    const value = raw[key] ?? fallback;
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > max
    ) {
      throw new Error(`Email ${key} must be an integer between 1 and ${max}.`);
    }
    return value;
  };
  const secure = (key: string): boolean => {
    const value = raw[key] ?? true;
    if (typeof value !== 'boolean')
      throw new Error(`Email ${key} must be boolean.`);
    return value;
  };
  const address = normalizeAddress(raw['address']);
  if (!address)
    throw new Error('Email address must be a bare mailbox address.');
  if (resolvePrivatePolicy(raw) === 'pairing') {
    throw new Error(
      'Email supports privatePolicy allowlist, open or disabled; configure allowedUsers instead of pairing.',
    );
  }
  // Whitelist rather than exclude: a new dispatch mode must opt in explicitly,
  // because email's per-delivery durable claim only survives if every message
  // becomes its own turn — `collect` coalesces it into a later turn and
  // `inject` hands the text to a running one, so both release the claim as
  // soon as the message is queued. `null` is unset (the adapter falls back to
  // followup), not an unsupported value.
  //
  // 日本語
  // 除外リストではなく許可リストにする: 新しいディスパッチモードは明示的にオプトインさせる必要がある。
  // メールの「配信ごとの永続的な占有（durable claim）」は、各メッセージがそれぞれ独立したターンになる
  // 場合にしか保たれないからである — `collect` は後のターンにまとめてしまい、`inject` は実行中のターンに
  // テキストを渡すので、どちらもメッセージがキューに入った時点で占有を解放してしまう。
  // `null` は未設定（アダプターは followup にフォールバックする）であって、非対応の値ではない。
  // 【補足】`!= null` は null と undefined の両方を除外する（JS の緩い等価比較の定番用法）。
  const dispatchMode = raw['dispatchMode'];
  if (
    dispatchMode != null &&
    dispatchMode !== 'followup' &&
    dispatchMode !== 'steer'
  ) {
    throw new Error(
      `Email does not support dispatchMode "${String(dispatchMode)}"; use followup or steer so each delivery retains its durable claim.`,
    );
  }
  addressList(raw['allowedUsers'], 'allowedUsers');
  addressList(raw['operators'], 'operators');
  const imapSecure = secure('imapSecure');
  const smtpSecure = secure('smtpSecure');
  return {
    address,
    imapHost: text('imapHost'),
    imapPort: number('imapPort', imapSecure ? 993 : 143, MAX_MAILBOX_PORT),
    imapUser: text('imapUser'),
    imapPassword: text('imapPassword'),
    imapSecure,
    smtpHost: text('smtpHost'),
    smtpPort: number('smtpPort', smtpSecure ? 465 : 587, MAX_MAILBOX_PORT),
    smtpUser: text('smtpUser'),
    smtpPassword: text('smtpPassword'),
    smtpSecure,
    folder: text('folder', 'INBOX'),
    pollInterval: number('pollInterval', 60_000, MAX_POLL_INTERVAL_MS),
    maxMessageBytes: number(
      'maxMessageBytes',
      10 * 1024 * 1024,
      MAX_MESSAGE_BYTES,
    ),
    maxAttachmentBytes: number(
      'maxAttachmentBytes',
      5 * 1024 * 1024,
      MAX_ATTACHMENT_BYTES,
    ),
    maxTextLength: number('maxTextLength', 32_000, MAX_TEXT_LENGTH),
    proactiveRecipients: addressList(
      raw['proactiveRecipients'],
      'proactiveRecipients',
    ),
  };
}

// 【補足】ReturnType<typeof f> は関数 f の戻り値型を取り出すユーティリティ型。
// 型定義を手書きせず、emailSettings の実装と常に一致させられる。
export type EmailSettings = ReturnType<typeof emailSettings>;

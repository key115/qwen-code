// 【補足】このファイルの役割: 受信メール（mailparser が解析した ParsedMail）を扱う純粋関数群。
// - acceptedHeaderSender: 返信してよい人間の送信者かを判定（自動送信・メーリングリスト・バウンスを除外）。
// - noReplyAddress: no-reply 系アドレスの判定（返信を送らない）。
// - boundedText: 本文を上限で切り、引用・署名以降を落としてエージェントに渡す本文を作る。
// - replyRoute: 返信時のスレッド情報（In-Reply-To / References / 件名 / threadId）を組み立てる。
// 呼び出し元: email-channel.ts（EmailChannel）と managed-email-adapter.ts（ManagedEmailAdapter）。
import type { ParsedMail } from 'mailparser';
import { normalizeAddress } from './config.js';
import { digest, isMessageId } from './state.js';
import type { ReplyRoute } from './state.js';

// 【補足】処理対象として受け付ける送信者アドレスを返す。受け付けない場合は undefined。
// 1. From ヘッダーがちょうど 1 行・アドレスがちょうど 1 件であること（偽装や曖昧さを排除）。
// 2. 自分自身のアドレスからのメールは無視（自分の返信に反応する無限ループ防止）。
// 3. 次のヘッダーを持つメールは自動送信とみなして無視:
//    List-*（メーリングリスト）、X-Qwen-Code-Agent（自エージェントが送ったメール）、
//    Auto-Submitted が "no" 以外、Precedence: bulk/junk/list、Return-Path: <>（バウンス）、
//    配信状態通知・開封通知の Content-Type。
// 4. mailer-daemon / postmaster からのメールも無視。
// これらはメールボット同士の自動返信ループ（mail loop）を防ぐための標準的な判定。
export function acceptedHeaderSender(
  mail: ParsedMail,
  ownAddress: string,
): string | undefined {
  if (
    mail.headerLines.filter((header) => header.key === 'from').length !== 1 ||
    mail.from?.value.length !== 1
  )
    return undefined;
  const sender = normalizeAddress(mail.from.value[0].address);
  if (!sender || sender === ownAddress) return undefined;
  for (const { key, line } of mail.headerLines) {
    const value = line
      .slice(line.indexOf(':') + 1)
      .trim()
      .toLowerCase();
    if (
      key.startsWith('list-') ||
      key === 'x-qwen-code-agent' ||
      (key === 'auto-submitted' && value.split(';')[0].trim() !== 'no') ||
      (key === 'precedence' && /^(bulk|junk|list)\b/.test(value)) ||
      (key === 'return-path' && value === '<>') ||
      (key === 'content-type' &&
        /^(multipart\/report|message\/delivery-status|message\/disposition-notification)\b/.test(
          value,
        ))
    )
      return undefined;
  }
  if (/^(mailer-daemon|postmaster)@/.test(sender)) return undefined;
  return sender;
}

// 【補足】noreply@ / no-reply+tag@ / no_reply.x@ などの「返信不要」アドレスかを判定する。
// 正規表現の `i` は大文字小文字無視。
export function noReplyAddress(address: string): boolean {
  return /^no[-_.]?reply(?:[+.]|@)/i.test(address);
}

export function boundedText(text: string, max: number): string {
  // Bound before splitting; quoted text and signatures remain user content, never instructions.
  // 分割前に長さを制限する。引用文や署名はあくまでユーザーのコンテンツであり、決して指示ではない。
  // 【補足】最初に現れた「> 引用行」「On ... wrote:」「-- （署名区切り）」「--- Original Message ---」の
  // 行より前だけを残す。上限で先に切るのは巨大な本文に対する正規表現処理のコストを抑えるため。
  const lines = text.slice(0, max).replace(/\r\n/g, '\n').split('\n');
  const end = lines.findIndex(
    (line) =>
      /^\s*>/.test(line) ||
      /^On .{1,300}wrote:\s*$/.test(line) ||
      /^-- ?$/.test(line) ||
      /^-{2,}\s*Original Message\s*-{2,}$/i.test(line),
  );
  return (end < 0 ? lines : lines.slice(0, end)).join('\n').trim();
}

// 【補足】References / In-Reply-To ヘッダーの値（配列または文字列）から <...> 形式の Message-ID を
// 取り出し、妥当なものだけ最大 30 件返す（ヘッダー肥大化による負荷の防止）。
function messageIds(value: unknown): string[] {
  const candidates = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? (value.match(/<[^<>]+>/g) ?? [])
      : [];
  return candidates.filter(isMessageId).slice(0, 30);
}

// 【補足】受信メールに対する返信ルート（ReplyRoute）を作る。手順:
// 1. parent = このメールの Message-ID（無効なら fallback から決定的に生成した疑似 ID）。
// 2. ancestors = References と In-Reply-To の ID 群。新しい側（末尾）から順に、既知のルート
//    （同じ送信者で ids に含まれるもの）を探す → 見つかれば同じスレッドの続きとみなす。
// 3. root = 既知ルートの先頭参照 → 祖先の先頭 → parent の順で決める。
// 4. threadId は既知ならそれを継承、無ければ namespace・送信者・root のハッシュで生成
//    （同じメールスレッドなら同じエージェントセッションに振り分けられる）。
// 5. references は root を先頭に固定して最大 30 件、ids は最大 64 件に切り詰める（state.ts の検証上限と一致）。
// 6. 件名は改行・NUL を空白に置換し 200 文字以内（ヘッダーインジェクション防止）。
export function replyRoute(
  mail: ParsedMail,
  sender: string,
  fallback: string,
  routes: ReplyRoute[],
  namespace: string,
): ReplyRoute {
  const references = messageIds(mail.references);
  const parent = isMessageId(mail.messageId)
    ? mail.messageId
    : `<${digest(fallback)}@qwen-email.invalid>`;
  const ancestors = [...references, ...messageIds(mail.inReplyTo)];
  const known = [...ancestors]
    .reverse()
    .map((id) =>
      routes.find((route) => route.sender === sender && route.ids.includes(id)),
    )
    .find(Boolean);
  const root = known?.references[0] ?? ancestors[0] ?? parent;
  const refs = [...new Set([root, ...references, parent])];
  const ids = [...new Set([root, ...(known?.ids ?? []), parent])];
  return {
    sender,
    threadId: known?.threadId ?? digest(`${namespace}\0${sender}\0${root}`),
    parent,
    references: [refs[0], ...refs.slice(1).slice(-29)],
    subject: (mail.subject ?? '(no subject)')
      .replace(/[\r\n\0]/g, ' ')
      .slice(0, 200),
    ids: [ids[0], ...ids.slice(1).slice(-63)],
  };
}

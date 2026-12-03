/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The `<cross-session-message>` envelope.
 *
 * Peer text reaches the model inside this frame, mirroring the existing
 * `<teammate-message>` convention in `agents/teams/agent-team-peer-message.ts`. The
 * `from` attribute is the reply handle the model is told to copy back into
 * `SendMessage`.
 *
 * Parsing is validated by round-trip: after the regex extracts the attributes we
 * rebuild the envelope and require byte equality with the input. A body that
 * tries to smuggle extra attributes or a premature closing tag therefore cannot
 * produce a "successfully parsed" envelope with attacker-chosen metadata.
 *
 * 日本語
 * `<cross-session-message>` エンベロープ（封筒＝メッセージを包む枠）。
 *
 * 他セッション（ピア）からのテキストは、この枠に包まれてモデルに届く。これは
 * `agents/teams/agent-team-peer-message.ts` にある既存の `<teammate-message>` の慣習に倣ったもの。
 * `from` 属性は返信先のハンドルで、モデルはこれを `SendMessage` にそのままコピーして返信するよう指示される。
 *
 * 解析の正当性は往復（round-trip）で検証する。正規表現で属性を取り出した後、エンベロープを
 * 組み立て直し、入力とバイト単位で一致することを要求する。そのため、本文に余分な属性や早すぎる
 * 閉じタグを紛れ込ませようとしても、攻撃者が選んだメタデータで「解析成功」したエンベロープは作れない。
 *
 * 【補足】このファイルの役割: セッション間メッセージの直列化（build）と解析（parse）。
 * 例:
 *   <cross-session-message from="uds:/tmp/x.sock" from-name="api">
 *   こんにちは
 *   </cross-session-message>
 * 生成: messaging/uds-client.ts / uds-server.ts。解析: cli の PeerMessage.tsx（表示）、受信時のルーティング。
 * プロンプトインジェクション対策（本文に偽の枠を書いて送信元を偽装する等）が主な設計意図。
 */

import {
  HOP_ID_LENGTH,
  MAX_HOP_CHAIN,
  MAX_PEER_ADDRESS_LENGTH,
} from './peer-address.js';

export const CROSS_SESSION_MESSAGE_TAG = 'cross-session-message';

/** Permission-mode class a sender may declare, used for inbound mode parity. （送信側が申告できる権限モードの分類。受信時に権限モードの同等性（parity）を判定するのに使う） */
export type PeerModeClass = 'bypass' | 'prompting';

// 【補足】エンベロープの中身。from: 返信先アドレス、fromName: 表示名、fromMode: 送信側の権限モード、
// hopChain: 中継してきたセッション ID の列（無限転送ループの検出用）、body: 本文。
export interface CrossSessionEnvelope {
  from?: string;
  fromName?: string;
  fromMode?: PeerModeClass;
  hopChain?: string[];
  body: string;
}

// 【補足】各属性値として許す文字の正規表現。属性の順序は固定（from → hop-chain → from-name → from-mode）で、
// 全体を `^...$` で囲むので、余計な属性や前後の文字があると一致しない。
// ADDRESS_GROUP 内の `\\\\` はテンプレートリテラル → 正規表現で 2 回エスケープされ、最終的にバックスラッシュ 1 文字を表す。
const ADDRESS_GROUP = `[A-Za-z0-9%:_/.\\\\-]{1,${MAX_PEER_ADDRESS_LENGTH}}`;
const HOP_CHAIN_GROUP = `[0-9a-f]{${HOP_ID_LENGTH}}(?:,[0-9a-f]{${HOP_ID_LENGTH}})*`;
const NAME_GROUP = '[^"<>\\n\\r]{1,120}';

const ENVELOPE_PATTERN = new RegExp(
  `^<${CROSS_SESSION_MESSAGE_TAG}` +
    `(?: from="(${ADDRESS_GROUP})")?` +
    `(?: hop-chain="(${HOP_CHAIN_GROUP})")?` +
    `(?: from-name="(${NAME_GROUP})")?` +
    `(?: from-mode="(bypass|prompting)")?` +
    `>\\n([\\s\\S]*)\\n</${CROSS_SESSION_MESSAGE_TAG}>$`,
);

/**
 * Neutralizes the envelope tag inside a body so a message quoting the frame
 * cannot terminate it early. Mirrors `guardTeammateMessageText`.
 *
 * 日本語
 * 本文中のエンベロープのタグを無害化し、枠を引用したメッセージが枠を途中で閉じられないようにする。
 * `guardTeammateMessageText` と同じ考え方。
 * 【補足】例: 本文の `</cross-session-message>` を `<\/cross-session-message>` に変える
 * （`<` の直後に `\` を挿入）。unguardEnvelopeBody() はその逆変換。
 */
export function guardEnvelopeBody(body: string): string {
  return body.replace(
    new RegExp(`<(?=/?${CROSS_SESSION_MESSAGE_TAG}(?:[>\\s/]|$))`, 'gi'),
    '<\\',
  );
}

function unguardEnvelopeBody(body: string): string {
  return body.replace(
    new RegExp(`<\\\\(?=/?${CROSS_SESSION_MESSAGE_TAG}(?:[>\\s/]|$))`, 'gi'),
    '<',
  );
}

/** Strips characters that would break out of a double-quoted attribute. （ダブルクォートで囲んだ属性値から抜け出せてしまう文字を取り除く） */
function sanitizeName(name: string): string {
  return name.replace(/["<>\n\r]/g, '').trim().slice(0, 120);
}

function buildAttributes(envelope: Omit<CrossSessionEnvelope, 'body'>): string {
  const attrs: string[] = [];
  if (envelope.from) attrs.push(`from="${envelope.from}"`);
  if (envelope.hopChain?.length) {
    attrs.push(`hop-chain="${envelope.hopChain.join(',')}"`);
  }
  const safeName =
    envelope.fromName === undefined ? '' : sanitizeName(envelope.fromName);
  if (safeName) attrs.push(`from-name="${safeName}"`);
  if (envelope.fromMode) attrs.push(`from-mode="${envelope.fromMode}"`);
  return attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
}

/** Serializes a cross-session message frame. （セッション間メッセージの枠を文字列に直列化する） */
export function buildCrossSessionEnvelope(
  envelope: CrossSessionEnvelope,
): string {
  const attributes = buildAttributes(envelope);
  const body = guardEnvelopeBody(envelope.body);
  return `<${CROSS_SESSION_MESSAGE_TAG}${attributes}>\n${body}\n</${CROSS_SESSION_MESSAGE_TAG}>`;
}

/**
 * Parses a frame, or returns undefined when the input is not a frame this
 * function itself could have produced.
 *
 * 日本語
 * 枠を解析する。入力が「この関数群自身が生成しえた枠」でなければ undefined を返す。
 * 【補足】手順: 1) 正規表現で一致判定 2) hop-chain が上限（MAX_HOP_CHAIN）を超えたら拒否
 * 3) 取り出した値から組み立て直して入力と完全一致するか確認 4) 本文の無害化を元に戻して返す。
 * match[1]〜[5] は正規表現の各キャプチャグループ（from / hop-chain / from-name / from-mode / 本文）。
 */
export function parseCrossSessionEnvelope(
  raw: string,
): CrossSessionEnvelope | undefined {
  const match = raw.match(ENVELOPE_PATTERN);
  if (!match) return undefined;

  const hopChain = match[2] ? match[2].split(',') : undefined;
  if (hopChain && hopChain.length > MAX_HOP_CHAIN) return undefined;

  const parsed: CrossSessionEnvelope = {
    ...(match[1] !== undefined && { from: match[1] }),
    ...(hopChain && { hopChain }),
    ...(match[3] !== undefined && { fromName: match[3] }),
    ...(match[4] !== undefined && { fromMode: match[4] as PeerModeClass }),
    body: match[5] ?? '',
  };

  // Round-trip check: the captured fields must reproduce the exact input.
  // 往復チェック: 取り出したフィールドから、入力とまったく同じ文字列が再現できなければならない。
  if (buildCrossSessionEnvelope(parsed) !== raw) return undefined;

  return { ...parsed, body: unguardEnvelopeBody(parsed.body) };
}

/**
 * Best-effort metadata read used when routing an inbound frame. Returns
 * undefined for anything that is not a valid envelope.
 *
 * 日本語
 * 受信した枠を振り分ける（ルーティングする）ときに使う、ベストエフォートのメタデータ読み取り。
 * 有効なエンベロープでなければ undefined を返す。
 * 【補足】`const { body: _body, ...meta } = parsed` は分割代入で body だけを取り除いた残りを meta にする書き方。
 */
export function extractEnvelopeMeta(
  raw: string,
): Omit<CrossSessionEnvelope, 'body'> | undefined {
  const parsed = parseCrossSessionEnvelope(raw);
  if (!parsed) return undefined;
  const { body: _body, ...meta } = parsed;
  return meta;
}

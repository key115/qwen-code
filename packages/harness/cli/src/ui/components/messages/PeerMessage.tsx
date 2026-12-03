/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Feed row for a message that arrived from another session.
 *
 * A peer message is delivered as an `isMeta` prompt, so nothing in the ordinary
 * user-message path renders it: without this row the model answers a question
 * the user never saw asked. See
 * docs/designs/2026-08-08-cross-session-peer-messaging.md.
 *
 * Everything shown here is peer-authored. It is sanitized and bounded by the
 * core helpers this module calls — never by the caller — because this is the one
 * peer-facing surface with no approval gate in front of it.
 */
// 他セッションから届いたメッセージをフィードに表示する行。
// ピアのメッセージは isMeta プロンプトとして届き、通常のユーザーメッセージの経路では描画されないため、この行がないとユーザーが見ていない質問にモデルが答えることになる。
// 設計文書は docs/designs/2026-08-08-cross-session-peer-messaging.md を参照。
// 表示内容はすべて送信元が作成したもので、事前に承認画面を通らない唯一のピア向け表示なので、このモジュール自身がコアの補助関数を使って無害化と長さの制限を行う。

import type { FC } from 'react';
import { Box, Text } from 'ink';
import {
  boundPeerBodyForFeed,
  formatPeerAttribution,
  parseCrossSessionEnvelope,
  unwrapPeerMessageText,
  type PeerAttribution,
} from '@qwen-code/core';
import type { HistoryItemCustomContent } from '../../types.js';
import { theme } from '../../semantic-colors.js';
import { figures } from '../../utils/figures.js';

// 【補足】このファイルの役割（上の説明の補足）:
// 「ピアメッセージ（peer message）」= 同じマシンで動いている別の Qwen Code セッションから送られてきたメッセージ。
// 受信側ではモデルへの入力（isMeta = 画面に通常表示しないプロンプト）として届くため、ここで専用の表示行を作る。
// 表示例:  @ alice (unregistered) ›
//            本文…
//            … 3 more lines
// 主な呼び出し元: hooks/useLocalTuiSessionOrchestrator.ts（受信時）、AppContainer.tsx、
// utils/sessionUtils.ts（保存済みセッションを再開して履歴を復元するとき）。
// 他人が書いた文字列をそのまま端末に出すと、制御文字による画面改ざんなどの危険があるため、
// 無害化（sanitize）と行数制限を core の boundPeerBodyForFeed() に必ず通している。

/** The parts of a peer origin this row reads, from a command or a message. */
// コマンドまたはメッセージの送信元情報のうち、この行が読み取る部分。
export interface PeerOriginLike {
  from?: string;
  name?: string;
  body?: string;
  attachmentCount?: number;
  /** Registry membership of `from` on arrival; absent on older transcripts. */
  // 到着時に from がレジストリーに登録されていたかを示す。
  // 古い会話記録には含まれない。
  knownPeer?: boolean;
}

export interface PeerMessageProps {
  /** Sanitized and bounded by {@link boundPeerBodyForFeed}. */
  // boundPeerBodyForFeed で無害化し、長さを制限した内容。
  body: string;
  attribution: PeerAttribution;
  attachmentCount?: number;
  omittedLines?: number;
  /** The sender's address named no registered session when it arrived. */
  // 到着時、送信元アドレスに対応する登録済みセッションがなかった。
  unregistered?: boolean;
}

// 【補足】送信者名の表示。名前（自己申告）と、必要な場合だけ薄い色の実ハンドルを並べる。
// `<>...</>` は Fragment（余計な親要素を作らずに複数要素を返す書き方）。
function Attribution({
  attribution,
}: {
  attribution: PeerAttribution;
}) {
  return (
    <>
      {attribution.name}
      {attribution.handleSuffix ? (
        // A correction, not the subject: the handle only appears when it
        // disagrees with — or is missing from — what the sender called itself.
        // ハンドルは名乗りを補正するための補足。
        // 送信者が名乗った名前と食い違う場合や、その名前にハンドルが含まれない場合だけ表示する。
        <Text dimColor> {attribution.handleSuffix}</Text>
      ) : null}
    </>
  );
}

// 【補足】添付ファイルがこのセッションにコピーされたことを知らせる文言（単数/複数で語形を変える）。
function describeAttachments(count: number): string {
  return `${count} file${count === 1 ? '' : 's'} arrived with this message and ${
    count === 1 ? 'has' : 'have'
  } been copied into this session.`;
}

export const PeerMessage: FC<PeerMessageProps> = ({
  body,
  attribution,
  attachmentCount = 0,
  omittedLines = 0,
  unregistered = false,
}) => {
  // Exactly one sigil. `formatPeerAttribution` returns `@peer` for a sender it
  // could not identify, and prefixing that reads `@ @peer`. The test is on the
  // name rather than a comparison against the constant, which core owns — so a
  // later `@`-leading label is covered without this layer knowing its value.
  // 印は一つだけにする。
  // formatPeerAttribution は送信者を識別できないと @peer を返すので、さらに @ を付けると二重になる。
  // コアが持つ定数との等価比較ではなく名前の先頭を調べることで、将来別の @ 始まりのラベルが増えても、この層に値を持たずに対応できる。
  const sigil = attribution.name.startsWith('@') ? '' : '@ ';

  // No fold state is read, deliberately. A `custom_content` item stores an
  // already-built element, so anything conditional here would be captured at
  // whatever the state was when the message arrived. Rendering unconditionally
  // is what makes the stored element safe to replay, and it is why the row can
  // no longer claim to be expandable — see the overflow registration this
  // replaced.
  // 意図的に折りたたみ状態を参照しない。
  // custom_content は構築済みの要素を保存するため、ここで条件分岐すると、メッセージ到着時の状態が固定されてしまう。
  // 常に描くことで保存後に再表示できるようにし、以前のあふれた内容の登録方式と異なり、展開できる行とは表示しない。
  return (
    <Box flexDirection="column">
      <Text color={theme.ui.focus}>
        {sigil}
        <Attribution attribution={attribution} />
        {unregistered ? <Text dimColor> (unregistered)</Text> : null}{' '}
        {figures.pointer}
      </Text>
      <Box paddingLeft={2} flexDirection="column">
        <Text>{body}</Text>
        {omittedLines > 0 ? (
          <Text dimColor>
            {figures.ellipsis} {omittedLines} more line
            {omittedLines === 1 ? '' : 's'}
          </Text>
        ) : null}
        {attachmentCount > 0 ? (
          <Text color={theme.status.warning}>
            {describeAttachments(attachmentCount)}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
};

/**
 * Recovers what the peer actually wrote.
 *
 * `origin.body` is the message before the transport prefixed it with `@"path"`
 * attachment references, so it is preferred over the prompt wherever it exists —
 * on a live command always, and on a persisted message for anything this build
 * wrote. Parsing is the fallback for a transcript from an older build, and it
 * has to unwrap first because the stored text carries the header and safety
 * notice that `wrapPeerMessage` adds for the model.
 */
// ピアが実際に書いた本文を取得する。
// origin.body は通信処理が添付ファイル参照を先頭に付ける前の内容で、実行中のコマンドでは常に、また現行版が保存したメッセージでも存在するため、あればプロンプトより優先する。
// 古い版の記録では解析に戻す。
// 保存テキストには wrapPeerMessage がモデル向けに加えたヘッダーと注意書きが含まれるので、先に外側を取り除く。
function bodyOf(text: string, origin?: PeerOriginLike): string | undefined {
  if (typeof origin?.body === 'string') return origin.body;
  const envelope = parseCrossSessionEnvelope(unwrapPeerMessageText(text).trim());
  return envelope?.body;
}

/**
 * Builds the feed row for one inbound peer message.
 *
 * **Always returns an item.** A builder that can return `null` while the message
 * still reaches the model is what hid these rows in the first place: the message
 * ran, and nothing on screen said so. Every fallback above exists to keep that
 * unreachable, and the return type is what enforces it.
 */
// 受信したピアメッセージ 1 件の表示行を組み立て、必ず項目を返す。
// 従来、メッセージはモデルに届くのに表示側が null を返せたことが、処理されても画面に何も現れない原因だった。
// どの代替経路もこの状態を避けるためにあり、戻り値の型で保証する。
export function buildPeerMessageHistoryItem(source: {
  text: string;
  origin?: PeerOriginLike;
  displaySummary?: string;
}): HistoryItemCustomContent {
  const { origin } = source;
  // `??`, not `||`: an envelope may legitimately carry an empty body, and
  // treating that as "nothing to show" walked the fallback chain all the way
  // down to the envelope markup — putting the frame the model reads on screen
  // in place of the message that had none.
  // 空の本文も正当な値なので、論理和ではなく null 合体演算子を使う。
  // 空を「表示するものがない」とみなすと代替経路の末尾まで進み、本文の代わりにモデル用の外枠のマークアップが画面に出てしまう。
  const raw =
    bodyOf(source.text, origin) ?? source.displaySummary ?? source.text;
  // 【補足】無害化と行数制限を行い、省略した行数も受け取る。
  const { body, omittedLines } = boundPeerBodyForFeed(raw);
  // 【補足】`...(cond && { key: value })` は「条件が真のときだけプロパティを追加する」JS の慣用句。
  // false をスプレッドしても何も追加されない。値が undefined のプロパティを作らないための書き方
  // （exactOptionalPropertyTypes 的に「無い」と「undefined」を区別したい場合に使われる）。
  const attribution = formatPeerAttribution({
    ...(origin?.from !== undefined && { from: origin.from }),
    ...(origin?.name !== undefined && { claimedName: origin.name }),
  });

  return {
    type: 'custom_content',
    content: (
      <PeerMessage
        body={body}
        attribution={attribution}
        {...(origin?.attachmentCount !== undefined && {
          attachmentCount: origin.attachmentCount,
        })}
        {...(omittedLines > 0 && { omittedLines })}
        {...(origin?.knownPeer === false && { unregistered: true })}
      />
    ),
  };
}

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Peer-session @-mention attachment generator.
 *
 * A thin wrapper over `messaging/peer-mention.ts`, which owns the grammar and
 * the resolution. All this adds is the pipeline's two questions: has some
 * earlier pass already claimed this token, and is it worth enumerating peers at
 * all.
 *
 * Runs last of the three mention passes, because "already claimed" is answered
 * by what the first two *produced*.
 *
 * 日本語
 * 別セッション（ピア／peer）への @メンションの添付ジェネレーター。
 *
 * `messaging/peer-mention.ts` の薄いラッパーで、構文解析と名前解決はそちらが担う。
 * ここで追加するのは添付処理の流れにおける 2 つの判断だけである: そのトークンが
 * すでに前の処理で使われた（claimed）か、そもそもピアを列挙する価値があるか。
 *
 * 3 つあるメンション処理（エージェント・ファイル・ピア）のうち最後に実行される。
 * 「すでに使われたか」は、前の 2 つが実際に「生成したもの」で判断するからである。
 */

// 【補足】このファイルの役割:
// - 同じマシン上で動く他の Qwen Code セッション（ピア）を `@名前` で指定したとき、
//   それがどのセッションに解決されるか（一意／曖昧／見つからない）を peer_mention 添付で
//   モデルに伝える。モデルはその結果を使ってセッション間メッセージを送る。
// - 呼び出し元は attachments/get-attachments.ts の getAttachments()。TUI で人間が入力した
//   プロンプトの場合のみ、Layer 1 の結果を受け取ってから Layer 2 で他の処理と並行して実行される。

import * as path from 'node:path';
import { isCrossSessionMessagingEnabled } from '../../messaging/cross-session-feature.js';
import { listAllPeers } from '../../messaging/peer-listing.js';
import {
  parsePeerMentions,
  resolvePeerMentions,
} from '../../messaging/peer-mention.js';
import { type Attachment, PeerMentionAttachment } from '../types.js';

/**
 * The `@`-tokens an earlier pass has already spoken for.
 *
 * Keyed on what was *produced*, never on what a token looks like: a name that
 * matches the file regex but resolved to no file — a peer whose directory
 * basename contains a dot, say — has not been claimed by anything and must
 * still reach the peer parser.
 *
 * Note the two field names. Every file-ish attachment carries `filename`, but a
 * directory carries `path`; missing that would send every `@somedir/` prompt
 * through a peer enumeration.
 *
 * 日本語
 * 前の処理がすでに引き受けた `@` トークンの集合を求める。
 *
 * トークンの見た目ではなく、実際に「生成されたもの」をキーにする。ファイル用の正規表現に
 * マッチしても、実在するファイルに解決されなかった名前 — 例えばディレクトリのベース名に
 * ドットを含むピア — は何にも引き受けられていないので、ピアの解析処理まで届かなければならない。
 *
 * 2 つのフィールド名に注意。ファイル系の添付はすべて `filename` を持つが、ディレクトリは
 * `path` を持つ。後者を見落とすと、`@somedir/` を含むプロンプトのたびにピアの列挙が走ってしまう。
 */
function claimedTokens(produced: readonly Attachment[]): {
  paths: Set<string>;
  agents: Set<string>;
} {
  const paths = new Set<string>();
  const agents = new Set<string>();

  for (const attachment of produced) {
    if (attachment.type === 'agent_mention') {
      agents.add(attachment.agentType);
      continue;
    }
    if (attachment.type === 'directory') {
      paths.add(attachment.path);
      continue;
    }
    // 【補足】Attachment はユニオン型で filename を持たない種別もあるため、
    // `as { filename?: unknown }` で読み取り用に型を緩め、typeof で文字列か確認してから使う。
    const filename = (attachment as { filename?: unknown }).filename;
    if (typeof filename === 'string') paths.add(filename);
  }

  return { paths, agents };
}

/**
 * `peer_mention` attachments for a human-typed TUI prompt.
 *
 * Lazy by construction, in the order the guards get cheaper to fail: the
 * feature gate is an env read, `includes('@')` is a scan, and only a token that
 * survived both earlier passes justifies enumerating peers — which costs a
 * registry read plus a liveness probe per row.
 *
 * The listing is always read fresh. The completion may serve a throttled cache
 * because a stale suggestion is one the user can ignore, but a stale resolution
 * here is a label the model is told to send to.
 *
 * 日本語
 * TUI で人間が入力したプロンプトに対する `peer_mention` 添付を作る。
 *
 * 構造的に遅延評価になっており、ガードは失敗判定が安い順に並ぶ: 機能フラグの確認は
 * 環境変数の読み取り、`includes('@')` は文字列走査で済み、前の 2 つの処理を生き延びた
 * トークンがあるときだけピアの列挙を行う — 列挙はレジストリの読み取りに加え、
 * 1 行ごとに生存確認（liveness probe）を要する高コストな処理だからである。
 *
 * 一覧は常に最新を読み直す。入力補完側は間引かれたキャッシュを使ってもよい（古い候補は
 * ユーザーが無視できる）が、ここでの古い解決結果は「モデルに送信先として伝えるラベル」になってしまうため。
 *
 * 【補足】ファイルパスとの照合は path.resolve(cwd, mention) で絶対パスに揃えてから行う。
 */
export async function processPeerMentions(
  input: string,
  cwd: string,
  produced: readonly Attachment[],
): Promise<PeerMentionAttachment[]> {
  if (!input.includes('@')) return [];
  if (!isCrossSessionMessagingEnabled()) return [];

  const mentions = parsePeerMentions(input);
  if (mentions.length === 0) return [];

  const { paths, agents } = claimedTokens(produced);
  const unclaimed = mentions.filter(
    (mention) =>
      !agents.has(mention) && !paths.has(path.resolve(cwd, mention)),
  );
  if (unclaimed.length === 0) return [];

  const peers = await listAllPeers();
  if (peers.length === 0) return [];

  return resolvePeerMentions(unclaimed, peers).map(
    (resolution) =>
      new PeerMentionAttachment({
        type: 'peer_mention' as const,
        mention: resolution.mention,
        status: resolution.status,
        candidates: resolution.candidates,
        total: resolution.total,
      }),
  );
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The GitHub review-thread lifecycle: one finding, one thread (#9906).
//
// Two gaps lived here. A carried finding — Step 6's `still stands`,
// re-drafted under its original id — rode the next round's Create Review
// `comments[]` like any new finding, and that API opens a NEW thread per
// entry: only the replies endpoint joins an existing one. So a finding
// accumulated one unresolved thread per round it survived (#9659's R1-15
// alone had four), on a false premise ("GitHub stacks same-line comments
// in the original thread") that presubmit's re-post exemption was built
// on. And a finding ruled `fixed` retired from the ledger while its
// thread stayed open forever — nothing in the pipeline could resolve one,
// so the PR's unresolved list stopped meaning "still standing" (11 of 23
// open Critical threads on #9659 described defects already fixed).
//
// The fix, in code rather than in a rule the model is asked to keep: at
// submit time the PR's review threads are read ONCE, matched to findings
// by the carried id that leads the posted claim line (the same readback
// the ledger builder performs — nothing new is persisted), and the
// round's thread bookkeeping lands in the same posting pass:
//
//  - a carried finding REPLIES into its original thread instead of
//    opening a new one (only into an UNRESOLVED thread this account
//    opened — a resolved or foreign original means the re-post goes
//    inline and starts a fresh thread, which is what a still-standing
//    finding deserves). A `(fix-induced)` re-report is NOT diverted: it
//    is a new defect wearing the id, the ledger's fresh count treats it
//    as first-time work, and first-time work gets its own thread.
//  - a Step 6 `fixed` ruling replies its one line (`R1-2 fixed by
//    <what>` — the text the status table already renders) into EVERY
//    live thread this account opened under the id and resolves it, so
//    the unresolved list reads as "still standing" again.
//
// Matching keys on the id because the id LEADS every thread this pass
// posts: `submit` stamps each freshly drafted finding with the id the
// ledger mints for it (`stampCarriedId` — the write side of the readback
// carriedFindingOf reads), exactly the claim-line shape Step 6 writes on
// carried re-reports. A thread's root is reachable from the round it is
// born. Roots posted before the stamp existed carry no id — the matcher
// cannot reach them, and they degrade to the pre-fix behaviour: a
// re-post opens a new thread, a fixed ruling reports nothing to resolve.
//
// GitHub only: the Aone write path fans findings out as plain MR comments
// and has no review-thread graph to reply into or resolve.
//
// 日本語
// GitHub のレビュースレッドのライフサイクル: 1 つの指摘（finding）に 1 つのスレッド（#9906）。
//
// ここには 2 つの欠陥があった。1 つ目: 持ち越された指摘（Step 6 の `still stands`、元の ID のまま書き直されたもの）は、
// 新しい指摘と同じく次のラウンドの Create Review の `comments[]` に乗っていたが、この API はエントリごとに「新しい」
// スレッドを開く。既存スレッドに加わるのは replies エンドポイントだけである。そのため指摘は生き残ったラウンドごとに
// 未解決スレッドを 1 つずつ増やし（#9659 の R1-15 だけで 4 つ）、presubmit の再投稿免除は「GitHub は同じ行の
// コメントを元のスレッドにまとめる」という誤った前提の上に作られていた。2 つ目: `fixed` と判定された指摘は台帳
// （ledger）から退場するのに、スレッドは永遠に開いたままだった。パイプラインにはスレッドを解決（resolve）する手段が
// なく、PR の未解決一覧は「まだ有効な指摘」を意味しなくなっていた（#9659 の開いている Critical スレッド 23 件中
// 11 件はすでに修正済みの欠陥だった）。
//
// 修正は、モデルに守らせる規則ではなくコードで行う。submit 時に PR のレビュースレッドを 1 回だけ読み、投稿済みの
// claim 行の先頭にある持ち越し ID で指摘と対応付ける（台帳を作る処理と同じ読み戻しで、新たに保存するものはない）。
// そしてそのラウンドのスレッドの処理を同じ投稿処理の中で行う:
//
//  - 持ち越された指摘は、新しいスレッドを開かず元のスレッドに「返信」する（ただしこのアカウントが開いた「未解決」の
//    スレッドに限る。元のスレッドが解決済みか他人のものなら、再投稿はインラインで新しいスレッドを始める。まだ有効な
//    指摘にはそれがふさわしい）。`(fix-induced)` の再報告は振り替えない。ID を借りた新しい欠陥であり、台帳の新規件数でも
//    初回の作業として扱われ、初回の作業には専用のスレッドが与えられる。
//  - Step 6 の `fixed` 判定は、その 1 行（`R1-2 fixed by <what>`。状態表がすでに表示している文面）を、この
//    アカウントがその ID で開いた「すべての」生きているスレッドに返信して解決する。これで未解決一覧が再び
//    「まだ有効」を意味するようになる。
//
// ID で対応付けるのは、この処理が投稿するすべてのスレッドの先頭に ID があるから。`submit` は新しく作成した各指摘に、
// 台帳が割り当てた ID を付ける（`stampCarriedId`。carriedFindingOf が読む読み戻しの書き込み側）。これは Step 6 が
// 持ち越しの再報告で書く claim 行の形とまったく同じである。スレッドのルートは作られたラウンドから到達可能になる。
// この付与ができる前に投稿されたルートには ID がなく、対応付けでは到達できないので、修正前の挙動に戻る
// （再投稿は新しいスレッドを開き、fixed 判定は解決対象なしと報告する）。
//
// GitHub のみ対応。Aone の書き込み経路は指摘を通常の MR コメントとして展開し、返信・解決できるスレッド構造を持たない。
//
// 【補足】このファイルの役割（まとめ）: review/submit.ts から使われ、(1) fetchReviewThreads() で PR のスレッドを
// GraphQL で取得、(2) planThreadActions() で「どの持ち越し指摘をどのスレッドに返信するか」「どの fixed 判定で
// どのスレッドを解決するか」を純粋関数として計画、(3) postReviewReply() / resolveReviewThread() で実行する。
// stampCarriedId() は新規指摘の本文先頭に ID を書き込み、carriedFindingOf() はそれを読み戻す（両者は対になる）。
// 本文の構造を壊さないかの判定に Markdown パーサー（review-footer.ts の blockSkeleton）を使う点が実装の要。

import { gh, ghWithInput } from './gh.js';
import { canonicalLedgerId, readClaim } from './ledger.js';
import {
  CRITICAL_PREFIX,
  FIX_INDUCED_TOKEN_RE,
  LEADING_INVISIBLE_RE,
  SUGGESTION_PREFIX,
  bareClaimLine,
  maskHtmlComments,
  readClaimHead,
  residueLineBreaks,
  severityOf,
  stripSeverityPrefix,
  separatorColonAt,
  markerLineOpensHtmlBlock,
} from './inline-counts.js';
import { ledgerClaimLine, type FixedFinding } from '../compose-review.js';
import { blockSkeleton, stripForUnattributedPost } from './review-footer.js';

/** One review thread, reduced to what the lifecycle decisions read. （レビュースレッド 1 件を、ライフサイクルの判断に必要な情報だけに絞ったもの。） */
export interface ReviewThread {
  /** The GraphQL node id — `resolveReviewThread`'s handle. （GraphQL のノード ID。`resolveReviewThread` で使う識別子。） */
  threadId: string;
  isResolved: boolean;
  /** The root comment's REST id — the replies endpoint's handle. （ルートコメントの REST の ID。replies エンドポイントで使う識別子。） */
  rootCommentId: number;
  rootAuthor: string | null;
  rootCreatedAt: string;
  rootBody: string;
}

// 【補足】PR のレビュースレッドを 100 件ずつページングして取得する GraphQL クエリ。各スレッドについて
// 先頭（ルート）コメント 1 件の ID・本文・作成日時・作者だけを取る。
const THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: 1) {
            nodes { databaseId body createdAt author { login } }
          }
        }
      }
    }
  }
}`;

/**
 * A bound on pagination, not on threads: a thread-heavy PR (#9659 carried
 * 206) pages three times. Past the cap the read stops with what it has —
 * a partial view can only miss a match, and a missed match degrades to
 * the pre-fix behaviour (the carried finding posts inline), never to a
 * wrong reply or a wrong resolve.
 *
 * 日本語
 * スレッド数ではなくページングの上限。スレッドの多い PR（#9659 は 206 件）でも 3 ページで済む。上限を超えたら
 * それまでに読んだ分で止める。部分的な取得で起こり得るのは対応付けの見逃しだけで、見逃しは修正前の挙動
 * （持ち越し指摘をインラインで投稿）に戻るだけであり、誤った返信や誤った解決には決してならない。
 */
const MAX_THREAD_PAGES = 30;

/**
 * `gh` wraps its pretty-printed JSON in SGR colour when the operator's
 * environment forces colour (CLICOLOR_FORCE); the read parses the JSON,
 * not the terminal rendering — strip the wrappers or the parse dies on
 * the escape bytes (#9940 review).
 *
 * 日本語
 * 運用者の環境で色付けが強制される（CLICOLOR_FORCE）と、`gh` は整形済み JSON を SGR のカラーコードで囲む。
 * 読み取りは端末表示ではなく JSON を解析するので、その囲みを取り除かないとエスケープバイトで解析が失敗する（#9940 review）。
 */
// eslint-disable-next-line no-control-regex -- ESC is the character under test
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

/**
 * The PR's review threads, oldest-visible-page order preserved. Throws on
 * a transport or shape failure — the read runs BEFORE the review's write,
 * so a failure costs a retryable aborted submit, never a half-planned
 * posting pass.
 *
 * 日本語
 * PR のレビュースレッド。見えているページの古い順を保つ。通信や形式の失敗では例外を投げる。読み取りはレビューの
 * 書き込みより「前」に行うので、失敗しても再試行できる中断された submit になるだけで、半端に計画された投稿処理にはならない。
 * 【補足】`gh api graphql` を同期実行（lib/gh.ts）し、endCursor を使ってページを進める。同じスレッド ID は 1 回だけ採用する。
 */
export function fetchReviewThreads(repo: string, pr: number): ReviewThread[] {
  const [owner, name] = repo.split('/');
  const threads: ReviewThread[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < MAX_THREAD_PAGES; page++) {
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${THREADS_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `pr=${pr}`,
    ];
    if (after !== undefined) args.push('-f', `after=${after}`);
    const raw = gh(...args)
      .replace(ANSI_SGR_RE, '')
      .trim();
    // An empty read is the transport failing quietly (a 204, a silenced
    // call): `JSON.parse('')` dies as a bare `SyntaxError: Unexpected end
    // of JSON input`, which tells the operator nothing about which read
    // aborted their post (#9940 review, round 30).
    // 空の読み取りは通信が黙って失敗したことを示す（204 や、出力が抑止された呼び出し）。`JSON.parse('')` は素の
    // `SyntaxError: Unexpected end of JSON input` で失敗し、どの読み取りが投稿を中断させたのか運用者に何も伝えない。
    if (raw === '') {
      throw new Error(
        `Review threads: the thread query returned nothing (page ${page + 1}). ` +
          `Nothing was posted — retry, or check \`gh auth status\`.`,
      );
    }
    const response = JSON.parse(raw) as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string };
              nodes?: unknown;
            };
          };
        };
      };
    };
    const rt = response.data?.repository?.pullRequest?.reviewThreads;
    if (rt === undefined || !Array.isArray(rt.nodes)) {
      throw new Error(
        `reviewThreads read on ${repo}#${pr} returned no thread list — ` +
          `the thread lifecycle cannot plan without it.`,
      );
    }
    for (const node of rt.nodes as Array<{
      id?: unknown;
      isResolved?: unknown;
      comments?: { nodes?: unknown };
    }>) {
      const root = Array.isArray(node?.comments?.nodes)
        ? (node.comments.nodes[0] as
            | {
                databaseId?: unknown;
                body?: unknown;
                createdAt?: unknown;
                author?: { login?: unknown } | null;
              }
            | undefined)
        : undefined;
      // A thread with no readable root cannot be matched or replied into —
      // skip it rather than throw the whole read over one odd node.
      // 読めるルートのないスレッドは対応付けも返信もできない。おかしなノード 1 つのために全体の読み取りを
      // 失敗させず、読み飛ばす。
      if (
        typeof node?.id !== 'string' ||
        typeof root?.databaseId !== 'number' ||
        typeof root?.body !== 'string'
      ) {
        continue;
      }
      // A stale/echoed cursor — the known cursor-pagination failure
      // class — re-fetches the same page to the cap, and a moving
      // cursor can still echo an earlier page's node; the plan's
      // resolve leg is NOT idempotent (one reply per thread), so
      // duplicates would multiply a ruling's reply and resolve per
      // copy. Uniqueness holds here, at the read (#9940 review).
      // 古い・同じカーソルが返される（カーソル方式のページングで知られた失敗の類）と、上限まで同じページを取り直す。
      // 進むカーソルでも以前のページのノードが再び現れ得る。計画の解決処理は冪等ではない（スレッドごとに返信 1 回）ので、
      // 重複があると判定の返信と解決がコピーの数だけ増える。一意性はここ、読み取りの時点で保証する。
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      threads.push({
        threadId: node.id,
        isResolved: node.isResolved === true,
        rootCommentId: root.databaseId,
        rootAuthor:
          typeof root.author?.login === 'string' ? root.author.login : null,
        rootCreatedAt: typeof root.createdAt === 'string' ? root.createdAt : '',
        rootBody: root.body,
      });
    }
    if (rt.pageInfo?.hasNextPage !== true || !rt.pageInfo.endCursor) break;
    after = rt.pageInfo.endCursor;
  }
  return threads;
}

/**
 * The carried id a comment body's claim line carries, when it carries
 * one — the SAME read the ledger builder performs, with one extra leg:
 * an attribution-off post carries no severity marker, so the bare first
 * line is tried too. The id is read through `readClaim`'s head-slot
 * tokeniser — wherever the model placed it in the slot, axis and source
 * tags ahead of it included (#10291) — because the builder carries that
 * shape, and the matcher, the stamp and the contradiction gate must see
 * the same id: an anchored pre-gate here refused a tag-led carry while
 * the ledger still carried it, and the re-post opened a NEW thread the
 * fixed ruling never reached (#9940 review, round 12).
 *
 * The marked leg reads through `ledgerClaimLine` — the SAME projection
 * the ledger builder applies, forged footer spans and comment-marker
 * lines stripped — so the contradiction gate, the thread matcher and the
 * ledger builder can never disagree about which id a draft carries: a
 * forged span between the marker and the id used to hide the id from
 * this readback while the ledger still carried it (#9940 review).
 *
 * The bare leg MIRRORS presubmit's marker-less readback — leading
 * render-nothing residue stripped, CRLF-tolerant split — because both
 * ends read the SAME posted shape: an HTML comment that sat between the
 * severity marker and the id in the draft survives the prefix strip at
 * post time and leads the posted first line, and two readback ends that
 * disagree about one comment are the drift class the shared readback
 * exists to prevent.
 *
 * 日本語
 * コメント本文の claim 行が持ち越し ID を持っていれば、その ID。台帳を作る処理と「同じ」読み取りに、1 つだけ
 * 経路を加えたもの。帰属表示（attribution）オフの投稿には重大度マーカーがないので、素の 1 行目も試す。ID は
 * `readClaim` の先頭スロットのトークナイザーで読む。モデルがスロット内のどこに置いても（前に軸やソースのタグが
 * あっても、#10291）読めるのは、台帳を作る処理がその形を持ち越すからで、対応付け・ID 付与・矛盾検査は同じ ID を
 * 見なければならない。以前ここにあった先頭固定の事前検査は、台帳が持ち越しているのにタグで始まる持ち越しを拒否し、
 * 再投稿が fixed 判定の届かない「新しい」スレッドを開いていた（#9940 review, round 12）。
 *
 * マーカー付きの経路は `ledgerClaimLine` を通して読む。台帳を作る処理が適用するのと「同じ」投影（偽造された
 * フッター範囲やコメントマーカー行を除去）なので、矛盾検査・スレッドの対応付け・台帳作成が、下書きの持つ ID に
 * ついて食い違うことはない。マーカーと ID の間に偽造した範囲を置くと、以前は台帳が持ち越しているのにこの読み戻しから
 * ID が隠れていた（#9940 review）。
 *
 * 素の経路は presubmit のマーカーなしの読み戻しを「なぞる」（先頭の表示されない残留物を除去し、CRLF も許容して分割）。
 * 両端とも投稿された同じ形を読むからである。下書きで重大度マーカーと ID の間にあった HTML コメントは、投稿時の
 * 接頭辞除去を生き残って投稿後の 1 行目の先頭に来る。1 つのコメントについて 2 つの読み戻しが食い違うことこそ、
 * 共有の読み戻しが防ぐための「ずれ」の類である。
 * 【補足】戻り値: { id, fixInduced }（fixInduced は `(fix-induced)` 印が付いているか）、または持ち越し ID がなければ null。
 */
export function carriedFindingOf(body: unknown): {
  id: string;
  fixInduced: boolean;
} | null {
  if (typeof body !== 'string') return null;
  const marked = ledgerClaimLine(body);
  // The bare leg is the ONE shared read (`bareClaimLine`, presubmit uses
  // the same): an indented code block on the first line carries no
  // claim, so a code block that starts `R1-2:` is not a carry.
  // 素の経路は「1 つの」共有の読み取り（`bareClaimLine`。presubmit も同じものを使う）。1 行目のインデントされた
  // コードブロックは claim を持たないので、`R1-2:` で始まるコードブロックは持ち越しではない。
  const line = marked !== '' ? marked : bareClaimLine(body);
  if (line === null) return null;
  const { id, fixInduced } = readClaim(line);
  if (id === undefined) return null;
  if (fixInduced || marked === '') return { id, fixInduced };
  // The marked leg reads ONE line; the attribution-off exit rejoins a
  // footer span split across a soft break (`stripSplitFooterSpans`), and
  // a `(fix-induced)` token behind such a span reaches the head slot only
  // there. Both projections must agree, so the marking either reads
  // (#9940 review, audit 5).
  // マーカー付きの経路は「1 行」しか読まない。帰属表示オフの出口はソフト改行で分かれたフッター範囲をつなぎ直す
  // （`stripSplitFooterSpans`）ので、そうした範囲の後ろにある `(fix-induced)` トークンは、そこでしか先頭スロットに
  // 届かない。両方の投影が一致しなければならないので、印はどちらの投影で読めても採用する
  // （マーカー付きで読めれば上で返済み。ここでは帰属表示オフの投影で同じ ID に印が読めるかを確かめる）。
  const bare = bareClaimLine(stripForUnattributedPost(body));
  const other = bare === null ? null : readClaim(bare);
  return {
    id,
    fixInduced: other?.id === id && other.fixInduced === true,
  };
}

/**
 * The write side of the readback above: stamp a freshly drafted finding
 * with the id the ledger mints for it, so the posted thread root LEADS
 * with its id from birth — the same claim-line shape Step 6 writes on
 * carried re-reports, and the position `carriedFindingOf` reads. Without
 * the stamp a fresh finding's root is id-less, and no later carry or
 * `fixed` ruling can ever reach the thread (#9940 review).
 *
 * The post-marker region is NORMALIZED before the insertion — the whole
 * marker run, residue and separators collapse through the same
 * `stripSeverityPrefix` the attribution-off post applies — so the stamp
 * lands in the canonical `MARKER id: claim` shape whatever admitted draft
 * shape arrived: an id spliced between stacked markers breaks the
 * contiguous run the strip iterates, and one spliced before a glued
 * separator or comment lands in `id::` / `id:x` that the readback grammar
 * refuses (#9940 review). A body that already leads with a carried id
 * keeps it —
 * the model's carry stays verbatim, and a re-minted stray id keeps
 * whatever claim line it arrived with (the ledger records the re-mint;
 * the root and the marker disagree exactly as they did before stamps).
 * Returns the body unchanged when there is nothing to stamp into (no
 * marker), nothing to stamp (an id already leads), or the stamp would
 * break what the gate validated — a body whose code fence, HTML block,
 * blockquote, heading, list item, thematic break or raw-HTML opener
 * opens on the marker's projected first line, or whose indented code /
 * non-`1.` ordered list sits directly under the marker (#9940 review).
 *
 * 日本語
 * 上の読み戻しの書き込み側。新しく作成した指摘に台帳が割り当てた ID を付け、投稿されるスレッドのルートが
 * 生まれたときから ID で始まるようにする。Step 6 が持ち越しの再報告で書く claim 行と同じ形で、`carriedFindingOf` が
 * 読む位置である。これがないと新規指摘のルートには ID がなく、後の持ち越しも `fixed` 判定もそのスレッドに届かない。
 *
 * 挿入の前にマーカー以降の領域を「正規化」する。マーカーの連続全体・残留物・区切りを、帰属表示オフの投稿が適用するのと
 * 同じ `stripSeverityPrefix` で畳み込むので、どんな形の下書きが来ても付与結果は正規の `MARKER id: claim` の形になる。
 * 重ねたマーカーの間に ID を差し込むと除去処理が反復する連続が途切れ、くっついた区切りやコメントの前に差し込むと
 * 読み戻しの文法が拒否する `id::` / `id:x` になってしまう（#9940 review）。すでに持ち越し ID で始まる本文はそのまま残す。
 * モデルの持ち越しは原文のまま保ち、再割り当てされた迷子の ID は届いた claim 行のままになる（台帳が再割り当てを記録し、
 * ルートとマーカーは ID 付与以前と同じように食い違う）。
 * 付与先がない（マーカーなし）、付与するものがない（すでに ID が先頭）、または付与すると検査済みの構造が壊れる場合
 * （マーカーの投影後の 1 行目でコードフェンス・HTML ブロック・引用・見出し・リスト項目・区切り線・生 HTML が始まる、
 * またはマーカー直下にインデントされたコードや `1.` 以外の番号付きリストがある）は、本文を変更せずに返す。
 *
 * 【注意: 実装との差異】この JSDoc は直後の fixedRulingLine() ではなく、その下にある stampCarriedId() の説明
 * （間に fixedRulingLine の JSDoc と関数が挟まっている）。
 */
/**
 * The fixed ruling's reply line, `R<id> fixed` or `R<id> fixed by <by>`.
 * The compose gate refuses a `by` carrying the pipeline's comment-marker
 * grammar on either projection and the cap degrades one it left; this is
 * the last step before the write, so the same rule holds here too — a
 * clause that would post the marker degrades to a by-less ruling rather
 * than letting presubmit read the fixed reply as a posted finding (#9940
 * review, audit 2).
 *
 * 日本語
 * fixed 判定の返信行。`R<id> fixed` または `R<id> fixed by <by>`。compose の検査は、どちらの投影でもパイプラインの
 * コメントマーカー文法を含む `by` を拒否し、上限処理も残ったものを格下げする。ここは書き込み前の最後の段階なので
 * 同じ規則をここでも守る。マーカーを投稿してしまう句は、presubmit が fixed の返信を投稿済み指摘と読まないよう、
 * `by` なしの判定に格下げする（#9940 review, audit 2）。
 */
export function fixedRulingLine(id: string, by: string): string {
  const safe = /<!--\s*qwen-review\b/i.test(by) ? '' : by;
  return safe === '' ? `${id} fixed` : `${id} fixed by ${safe}`;
}

// 【補足】stampCarriedId の手順（説明は上の 2 つ前の JSDoc）:
// 1) すでに持ち越し ID があれば何もしない 2) 重大度マーカー（Critical/Suggestion）を特定
// 3) マーカー以降を正規化し、候補の形（1 行形式／改行を保つ形式）を作る
// 4) Markdown のブロック構造が帰属表示オン・オフの両方で変わらない候補だけを採用（変わるなら本文をそのまま返す）
// 5) 付与の結果 `(fix-induced)` 印と誤読されるなら、先頭スロットのトークンを除去する。
// 呼び出し元: review/submit.ts（新規指摘の投稿前）。
export function stampCarriedId(body: string, id: string): string {
  if (carriedFindingOf(body) !== null) return body;
  const sev = severityOf({ body });
  if (sev === null) return body;
  const marker = sev === 'critical' ? CRITICAL_PREFIX : SUGGESTION_PREFIX;
  const lead = LEADING_INVISIBLE_RE.exec(body)?.[0] ?? '';
  const visible = body.slice(lead.length);
  if (!visible.startsWith(marker)) return body;
  // Stripped from the WHOLE body: the residue before the marker tells the
  // strip whether the marker line is an HTML block (a comment opens it),
  // which decides whether the line after it can be a lazy continuation.
  // The result is a suffix of `visible` either way (#9940 review, audit 6).
  // 本文「全体」から除去する。マーカーより前の残留物は、マーカー行が HTML ブロックか（コメントがそれを開く）を
  // 除去処理に伝え、それが次の行を遅延継続行（lazy continuation）にできるかを決める。いずれにせよ結果は `visible` の末尾部分になる。
  let rest = stripSeverityPrefix(body);
  // The separator the strip consumed after the LAST marker. When it
  // carried a line break outside comments, the content began on a later
  // rendered line pre-stamp — a blank line then an indented code block,
  // a blockquote under the marker's own line — and re-serializing the
  // canonical `MARKER id: claim` on one line flattened that block into
  // the claim under attribution on (the strip alone flattens it under
  // attribution off). The break run is re-attached, so the arm below
  // judges the construct where it actually sits; a same-line separator
  // stays normalized (#9940 review, audit).
  // 除去処理が「最後の」マーカーの後で消費した区切り。それがコメント外の改行を含んでいた場合、付与前の内容は
  // 後の表示行から始まっていた（空行の後のインデントされたコードブロック、マーカー行の下の引用など）。正規の
  // `MARKER id: claim` を 1 行に直列化し直すと、帰属表示オンではそのブロックが claim に平たく押し込まれていた
  // （帰属表示オフでは除去処理だけで平たくなる）。改行の連続をつなぎ直すので、下の判定はその構造を実際の位置で評価する。
  // 同じ行の区切りは正規化したままにする。
  const consumed = visible.slice(0, visible.length - rest.length);
  // The last marker is found with comments masked — a marker string quoted
  // inside a comment in the separator is comment content, and slicing
  // from it took a comment's inner newline for a rendered break.
  // 最後のマーカーはコメントをマスクした状態で探す。区切り内のコメントに引用されたマーカー文字列はコメントの内容であり、
  // そこから切り出すとコメント内の改行を表示上の改行と取り違えていた。
  const maskedConsumed = maskHtmlComments(consumed);
  const lastMarker = Math.max(
    maskedConsumed.lastIndexOf(CRITICAL_PREFIX),
    maskedConsumed.lastIndexOf(SUGGESTION_PREFIX),
  );
  // Two shapes the stamp can write, in preference order: the canonical
  // one-line `MARKER id: claim`, and — when the separator after the last
  // marker carried a line-break run outside comments — the shape that
  // keeps that run, so content that opened a block of its own on a later
  // rendered line (a blank line then a code block, a blockquote under the
  // marker's line) stays on its line. Only breaks AFTER the separator
  // colon are the content's structure: a break before it is machine
  // grammar around the colon, normalized away (re-attaching it posted a
  // visible `:` line); with no colon the whole run is.
  // 付与で書ける形は 2 つ（優先順）: 正規の 1 行形式 `MARKER id: claim` と、最後のマーカー後の区切りがコメント外の
  // 改行の連続を含んでいた場合にそれを保つ形。後者により、後の表示行で独自のブロックを開いていた内容（空行の後の
  // コードブロック、マーカー行の下の引用）がその行に留まる。内容の構造なのは区切りのコロンより「後」の改行だけで、
  // 前の改行はコロン周りの機械的な文法として正規化で消す（つなぎ直すと `:` だけの行が表示されていた）。
  // コロンがなければ改行の連続全体が内容の構造である。
  const candidates: string[] = [rest];
  if (lastMarker !== -1) {
    const separator = consumed.slice(
      lastMarker +
        (consumed.startsWith(CRITICAL_PREFIX, lastMarker)
          ? CRITICAL_PREFIX.length
          : SUGGESTION_PREFIX.length),
    );
    const colonAt = separatorColonAt(separator, markerLineOpensHtmlBlock(lead));
    const afterColon =
      colonAt === -1 ? separator : separator.slice(colonAt + 1);
    const sepBreaks = residueLineBreaks(afterColon);
    if (sepBreaks.length > 0) {
      candidates.push(afterColon.slice(sepBreaks[0]!.index) + rest);
    }
  }
  // The CommonMark parser arbitrates — the ONE oracle, in place of the
  // hand-listed constructs five review rounds kept finding holes in
  // (fences, HTML blocks of seven kinds, setext underlines, list items
  // that can or cannot interrupt, link reference definitions, tables
  // with or without a leading `|`, lazy continuations …): a candidate is
  // written only if the body's top-level block skeleton is the same
  // before and after the insertion on BOTH projections — as drafted
  // (attribution on) and as the attribution-off post strips it. "The
  // same" is `keepsStructure`: every block after the first identical in
  // kind and text, the first block identical once the inserted `id: ` and
  // the normalized separator are discounted; the attribution-off
  // projection may gain the id's own paragraph IN FRONT of an otherwise
  // identical body (content that opens with a block no id can join, a
  // code block). No candidate keeps the structure: the documented
  // id-less degradation (#9940 review, round 28).
  // CommonMark パーサーが判定する。5 ラウンドのレビューで穴が見つかり続けた手書きの構文列挙（フェンス、7 種類の
  // HTML ブロック、setext 見出しの下線、割り込めるか否かのリスト項目、リンク参照定義、先頭 `|` の有無によるテーブル、
  // 遅延継続行…）の代わりに、唯一の判定役として使う。候補は、本文のトップレベルのブロック骨格が挿入の前後で
  // 「両方の」投影（下書きのまま＝帰属表示オン、帰属表示オフの投稿が除去した形）で同じ場合にだけ書き込む。
  // 「同じ」とは `keepsStructure` のことで、最初より後のブロックは種類とテキストが同一、最初のブロックは挿入した
  // `id: ` と正規化した区切りを差し引けば同一。帰属表示オフの投影では、ID 単独の段落が、それ以外は同一の本文の
  // 「前」に増えてもよい（どの ID も連結できないブロック、例えばコードブロックで始まる内容）。構造を保つ候補がなければ、
  // 文書化されたとおり ID なしに格下げする。
  const skeletonOn = renderedBlocks(body);
  const skeletonOff = renderedBlocks(stripForUnattributedPost(body));
  let stamped: string | undefined;
  for (const shape of candidates) {
    const candidate = `${lead}${marker} ${id}: ${shape}`;
    if (
      keepsStructure(skeletonOn, renderedBlocks(candidate), id) &&
      keepsStructure(
        skeletonOff,
        renderedBlocks(stripForUnattributedPost(candidate)),
        id,
      )
    ) {
      rest = shape;
      stamped = candidate;
      break;
    }
  }
  if (stamped === undefined) return body;
  // A FRESH claim that happens to carry the `(fix-induced)` prose token in
  // its head slot: read on the draft it is prose (no id for a marking to
  // hang on — the head-slot contract), but spliced behind the minted id
  // it becomes a genuine marking the readback honours from then on, and a
  // later still-standing carry would reply into this mislabelled root
  // ahead of the true original (marked threads lead the pairing). The
  // readback is the arbiter: when it reads the stamped body as marked,
  // every token inside the head slot — the part of the claim line before
  // the title the tokeniser hands back — is removed in one pass (#9940
  // review, round 26 and audit). Genuine carries never reach here — they
  // returned verbatim above.
  // 新規の claim が先頭スロットにたまたま `(fix-induced)` という文章上のトークンを含む場合: 下書きの上では文章
  // （印を付ける ID がない — 先頭スロットの契約）だが、割り当てた ID の後ろに差し込むと本物の印になり、以後の
  // 読み戻しがそれを尊重する。すると後の still-standing の持ち越しが、本当の元スレッドより先に、この誤った印の
  // ルートへ返信してしまう（印付きのスレッドが対応付けで優先されるため）。判定役は読み戻しで、付与後の本文が印付きと
  // 読まれるなら、先頭スロット（トークナイザーが返すタイトルより前の claim 行の部分）内のトークンをすべて 1 回で除去する。
  // 本物の持ち越しはここに来ない（上でそのまま返している）。
  // Both projections arbitrate: the attribution-off exit strips a footer
  // span split across a soft line break (`stripSplitFooterSpans`) that the
  // single-line marked read leaves standing, so a token behind such a span
  // read as prose here and as a marking on the posted bare body (#9940
  // review, audit).
  // 両方の投影で判定する。帰属表示オフの出口は、1 行のマーカー付き読み取りでは残るソフト改行をまたぐフッター範囲を
  // 除去する（`stripSplitFooterSpans`）ので、そうした範囲の後ろのトークンは、ここでは文章、投稿後の素の本文では印と読まれ得る。
  const readsMarked = (candidate: string): boolean =>
    carriedFindingOf(candidate)?.fixInduced === true ||
    carriedFindingOf(stripForUnattributedPost(candidate))?.fixInduced === true;
  if (!readsMarked(stamped)) return stamped;
  const nl = rest.search(/\r\n?|\n/);
  const line1 = nl === -1 ? rest : rest.slice(0, nl);
  const trimmed = line1.trimEnd();
  const head = readClaimHead(`${id}: ${trimmed}`);
  const slot = trimmed.slice(0, trimmed.length - head.title.length);
  let unmarked =
    slot.replace(new RegExp(FIX_INDUCED_TOKEN_RE.source, 'gi'), '') +
    head.title +
    line1.slice(trimmed.length);
  let out = `${lead}${marker} ${id}: ${unmarked}${rest.slice(line1.length)}`;
  // The readback projects the claim line through `ledgerClaimLine` —
  // forged footer spans and comment-marker lines stripped — so a token
  // the slot read above did not reach (a span stood before it) can still
  // read as a marking. The readback stays the arbiter: while it reads a
  // marking, the first token on the line goes; a line that yields nothing
  // more takes the id-less degradation rather than posting a mislabelled
  // root (#9940 review, audit).
  // Every token on the line goes per pass (a pass per token re-ran the
  // O(n) readback per token — two thousand tokens took two seconds); a
  // line that yields nothing more takes the id-less degradation.
  // 読み戻しは claim 行を `ledgerClaimLine`（偽造フッター範囲とコメントマーカー行を除去）を通して投影するので、
  // 上のスロット読み取りが届かなかったトークン（前に範囲があった）も印と読まれ得る。判定役は引き続き読み戻しで、
  // 印と読まれる間は行のトークンを除去する。それ以上除去できない行は、誤った印のルートを投稿せず ID なしに格下げする。
  // 1 回の処理で行のトークンをすべて除去する（トークン 1 つごとに処理すると O(n) の読み戻しをトークン数だけ
  // 繰り返し、2,000 トークンで 2 秒かかった）。
  while (readsMarked(out)) {
    const next = unmarked.replace(
      new RegExp(FIX_INDUCED_TOKEN_RE.source, 'gi'),
      '',
    );
    if (next === unmarked) return body;
    unmarked = next;
    out = `${lead}${marker} ${id}: ${unmarked}${rest.slice(line1.length)}`;
  }
  return out;
}

/** A top-level block the parser read, with its source text. （パーサーが読んだトップレベルのブロックと、その元テキスト。kind は markdown-it のトークン種別。） */
type RenderedBlock = { kind: string; text: string };

/**
 * The body's top-level blocks as GitHub renders them — the parser's
 * skeleton minus the HTML blocks that render NOTHING (a comment line, a
 * processing instruction, a declaration): those the attribution-off strip
 * removes as residue, and their absence changes no rendered structure.
 * Two GFM-table readings where markdown-it and cmark-gfm (GitHub's engine)
 * part are re-read the cmark way, measured against cmark-gfm on generated
 * bodies (#9940 review, audit 7): a paragraph whose line is a delimiter
 * row matching the line above it is that line's table (cmark needs no `|`
 * in the header row); a table whose header line opens with `<!--` is an
 * HTML block over a paragraph (cmark opens the block first).
 *
 * 日本語
 * GitHub が表示するとおりの本文のトップレベルブロック。パーサーの骨格から、何も表示しない HTML ブロック
 * （コメント行、処理命令、宣言）を除いたもの。それらは帰属表示オフの除去で残留物として消え、なくても表示上の構造は
 * 変わらない。markdown-it と cmark-gfm（GitHub のエンジン）で解釈が分かれる 2 つの GFM テーブルの読み方は、
 * 生成した本文で cmark-gfm と比較して測ったうえで cmark 流に読み直す（#9940 review, audit 7）: 上の行と一致する
 * 区切り行を持つ段落はその行のテーブルになる（cmark はヘッダー行に `|` を要求しない）。ヘッダー行が `<!--` で始まる
 * テーブルは、段落の上の HTML ブロックになる（cmark が先にブロックを開く）。
 */
function renderedBlocks(body: string): RenderedBlock[] {
  return blockSkeleton(body)
    .flatMap((b) => {
      if (b.kind === 'table_open' && /^ {0,3}<!--/.test(b.text)) {
        const nl = b.text.search(/\r\n?|\n/);
        const rest = nl === -1 ? '' : b.text.slice(nl + 1);
        return [
          {
            kind: 'html_block',
            text: nl === -1 ? b.text : b.text.slice(0, nl),
          },
          ...(rest.trim() === ''
            ? []
            : splitTable({ kind: 'paragraph_open', text: rest })),
        ];
      }
      return b.kind === 'paragraph_open' ? splitTable(b) : [b];
    })
    .filter(
      (b) =>
        b.kind !== 'html_block' ||
        maskHtmlComments(b.text)
          .replace(
            /<\?[\s\S]*?\?>|<![A-Za-z][\s\S]*?>|<!\[CDATA\[[\s\S]*?\]\]>/g,
            '',
          )
          .trim() !== '',
    );
}

/** A GFM delimiter row: `|`-separated cells of `-` runs, optional `:` ends. （GFM テーブルの区切り行。`|` で区切られた `-` の連続のセルで、両端に `:` を付けてもよい。例: `| --- | :-: |`） */
const TABLE_DELIMITER_ROW_RE =
  /^ {0,3}(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?\r?$/;

/** The cell count of a table row, leading and trailing `|` discounted. （テーブル行のセル数。先頭と末尾の `|` は数えず、`\|` でエスケープされた `|` は区切りとしない。） */
function tableCells(row: string): number {
  const inner = row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|[ \t]*$/, '');
  return inner.split(/(?<!\\)\|/).length;
}

/**
 * The cmark-gfm reading of a paragraph: a line followed by a delimiter row
 * of the same cell count opens a table there — the lines before stay a
 * paragraph. A bare `---` never reaches here: markdown-it reads it as the
 * setext underline it also is on GitHub, and the block is a heading.
 *
 * 日本語
 * 段落の cmark-gfm 流の読み方: ある行の後に同じセル数の区切り行が続けば、そこからテーブルが始まり、
 * それより前の行は段落のまま残る。素の `---` はここに来ない。markdown-it はそれを GitHub でも同様に setext 見出しの
 * 下線と読み、ブロックは見出しになる。
 */
function splitTable(block: RenderedBlock): RenderedBlock[] {
  const lines = block.text.split(/\r\n?|\n/);
  for (let i = 1; i < lines.length; i++) {
    const header = lines[i - 1]!;
    const delimiter = lines[i]!;
    if (
      TABLE_DELIMITER_ROW_RE.test(delimiter) &&
      tableCells(header) === tableCells(delimiter)
    ) {
      const before = lines.slice(0, i - 1).join('\n');
      return [
        ...(before.trim() === ''
          ? []
          : [{ kind: 'paragraph_open', text: before }]),
        { kind: 'table_open', text: lines.slice(i - 1).join('\n') },
      ];
    }
  }
  return [block];
}

/**
 * Rendered-equivalent text of the marker's block: soft breaks and runs of
 * whitespace are one space. Comments and format characters need no rule
 * of their own — the residue the marker strip discards carries them, and
 * the stamp touches no other text.
 *
 * 日本語
 * マーカーのブロックの、表示上等価なテキスト。ソフト改行と空白の連続を 1 つの空白にする。コメントや書式文字に
 * 専用の規則は不要。それらはマーカー除去で捨てられる残留物に含まれ、付与は他のテキストに触れない。
 */
function normalizedText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The stamp's acceptance test — see `stampCarriedId`. `insert` is the id
 * the candidate carries. The first block is compared through the marker
 * strip: the canonical shape normalizes the separator away and folds a
 * stacked marker run, and both are the stamp's own doing, not a change
 * to what the content renders as.
 *
 * 日本語
 * 付与の受け入れ判定（`stampCarriedId` 参照）。`insert` は候補が持つ ID。最初のブロックはマーカー除去を通して比較する。
 * 正規の形は区切りを正規化で消し、重なったマーカーの連続を畳み込むが、どちらも付与自身が行うことであり、内容の
 * 表示が変わるわけではない。
 * 【補足】ブロック数が同じなら「最初のブロックの種類と内容（ID 部分を除く）が同じ、かつ残りの種類が同じ」、
 * 1 つ増えたなら「先頭が `id:` だけの段落で、残りが元と同じ種類」の場合に true。
 */
function keepsStructure(
  before: RenderedBlock[],
  after: RenderedBlock[],
  insert: string,
): boolean {
  // Blocks after the first compare by KIND: the stamp writes into the
  // first block only, and a later block can change kind only through the
  // first block's extent changing, which the text comparison on the first
  // block already refuses — its text is the belt, this the braces.
  // 最初より後のブロックは「種類」で比較する。付与は最初のブロックにしか書き込まず、後のブロックの種類が変わるのは
  // 最初のブロックの範囲が変わった場合だけで、それは最初のブロックのテキスト比較がすでに拒否する。テキスト比較が
  // ベルト、これはサスペンダー（二重の安全策）である。
  const sameTail = (a: RenderedBlock[], b: RenderedBlock[]): boolean =>
    a.length === b.length && a.every((x, i) => x.kind === b[i]!.kind);
  const content = (text: string): string =>
    normalizedText(stripSeverityPrefix(text));
  if (before.length === 0) return false;
  if (after.length === before.length) {
    const [b0, a0] = [before[0]!, after[0]!];
    return (
      a0.kind === b0.kind &&
      content(a0.text).replace(`${insert}:`, '').trim() === content(b0.text) &&
      sameTail(after.slice(1), before.slice(1))
    );
  }
  return (
    after.length === before.length + 1 &&
    after[0]!.kind === 'paragraph_open' &&
    normalizedText(after[0]!.text) === `${insert}:` &&
    sameTail(after.slice(1), before)
  );
}

// 【補足】planThreadActions() が返す、このラウンドで行うスレッド操作の計画。submit.ts がこれに従って投稿する。
export interface ThreadActionPlan {
  /** Carried drafted-comment index → the original thread it replies into. （持ち越された下書きコメントの番号 → 返信先の元スレッド。） */
  replies: Array<{ index: number; id: string; commentId: number }>;
  /** Fixed rulings → every live own thread under the id, resolved. （fixed 判定 → その ID を持つ自分の生きている全スレッド。解決対象。） */
  resolves: Array<{
    id: string;
    by?: string;
    threadId: string;
    commentId: number;
  }>;
  /**
   * Fixed ids this plan does not act on: no live own thread carries them
   * (already resolved, or gone), or every thread that does is taking a
   * still-standing carry reply from this same pass.
   *
   * 日本語
   * この計画が対応しない fixed の ID。その ID を持つ自分の生きているスレッドがない（解決済み、または消えた）か、
   * 該当するスレッドがすべて同じ処理内で still-standing の持ち越し返信を受ける場合。
   */
  unmatchedFixed: string[];
}

/**
 * Match threads to findings. Pure — the decisions a unit test pins:
 *
 *  - only UNRESOLVED threads THIS account opened (a resolved original
 *    stays resolved — replying would not reopen it — and a foreign
 *    thread is never this pipeline's to answer or close);
 *  - a carried finding replies into the OLDEST matching thread that
 *    has no reply this round yet — one reply per thread per round, so
 *    an id with several live threads (a multiplied lineage) pairs
 *    further drafts with the REMAINING threads oldest-first, and a
 *    draft stays inline only once every live thread under the id took
 *    its reply. ONE exception: a `(fix-induced)` root is preferred
 *    over an unmarked
 *    one regardless of age, and among several marked threads the NEWEST
 *    leads — each fix-induced round opens its own marked thread, and the
 *    standing claim under the id is the LATEST re-report's. The flow
 *    reuses one id across two defects — the superseded original and the
 *    induced hole — and once a fix-induced re-report exists, a
 *    still-standing re-assertion belongs on the induced defect's own
 *    marked thread, not on the superseded original's older one (the
 *    readClaim contract: the new defect keeps its OWN thread);
 *  - a fixed ruling resolves EVERY matching thread — the one cleanup a
 *    multiplied pre-fix lineage (#9659's four R1-15 threads) gets.
 *
 * 日本語
 * スレッドを指摘に対応付ける。純粋関数で、単体テストが固定する判断は次のとおり:
 *
 *  - このアカウントが開いた「未解決」のスレッドだけを対象にする（解決済みの元スレッドは解決済みのまま — 返信しても
 *    再オープンされない — で、他人のスレッドはこのパイプラインが答えたり閉じたりするものではない）。
 *  - 持ち越し指摘は、このラウンドでまだ返信を受けていない対応スレッドのうち「最も古い」ものに返信する。スレッドごと
 *    ラウンドごとに返信は 1 回なので、生きたスレッドを複数持つ ID（増殖した系列）は、さらなる下書きを「残りの」
 *    スレッドと古い順に組み合わせ、その ID の生きたスレッドがすべて返信を受けたときに初めて下書きはインラインに残る。
 *    例外は 1 つ: `(fix-induced)` のルートは年齢に関係なく印なしのものより優先され、印付きが複数あれば「最新」が先頭になる。
 *    fix-induced のラウンドはそれぞれ専用の印付きスレッドを開き、その ID の下で有効な claim は「最新の」再報告のものだからである。
 *    この流れでは 1 つの ID が 2 つの欠陥（置き換えられた元の欠陥と、修正が生んだ穴）で再利用される。fix-induced の
 *    再報告が存在するようになれば、still-standing の再主張は置き換えられた元の古いスレッドではなく、誘発された欠陥自身の
 *    印付きスレッドに属する（readClaim の契約: 新しい欠陥は「自分の」スレッドを持つ）。
 *  - fixed 判定は対応する「すべての」スレッドを解決する。増殖した修正前の系列（#9659 の R1-15 の 4 スレッド）が
 *    片付けられる唯一の機会である。
 * 【補足】呼び出し元: review/submit.ts（fetchReviewThreads の結果、ログイン名、持ち越し指摘、fixed 判定を渡す）。
 */
export function planThreadActions(
  threads: ReviewThread[],
  login: string,
  carried: Array<{ index: number; id: string }>,
  fixed: FixedFinding[],
): ThreadActionPlan {
  const me = login.trim().toLowerCase();
  // An unknown account matches nothing. Empty is what `currentUser()`
  // returns when the token cannot name itself, and `''` compared against
  // a root author of `''` matched every such thread — the guard every
  // other member of the own-account family already carries (presubmit's
  // reply leg, `ownSignalReplies`, `isSelfReview`) (#9940 review, round
  // 30).
  // …but a ruling that could not be acted on is still disclosed: submit
  // prints one operator line per `unmatchedFixed` entry, and silence here
  // read as "there was nothing to resolve" (#9940 review, round 30
  // reverse audit).
  // 不明なアカウントは何にも一致させない。トークンが自分の名前を返せないとき `currentUser()` は空文字を返し、
  // `''` をルート作者の `''` と比較するとそうしたスレッドすべてに一致していた。自アカウント判定の仲間
  // （presubmit の返信経路、`ownSignalReplies`、`isSelfReview`）はすでにこの防御を持っている（#9940 review, round 30）。
  // …ただし対応できなかった判定はやはり開示する。submit は `unmatchedFixed` の各項目について運用者向けの行を 1 つ
  // 表示し、ここで黙っていると「解決するものがなかった」と読まれていた（#9940 review, round 30 の逆方向の監査）。
  if (me === '') {
    return {
      replies: [],
      resolves: [],
      unmatchedFixed: fixed.map((f) => f.id),
    };
  }
  const byId = new Map<
    string,
    Array<{ thread: ReviewThread; marked: boolean }>
  >();
  for (const t of threads) {
    if (t.isResolved) continue;
    if (t.rootAuthor === null || t.rootAuthor.toLowerCase() !== me) continue;
    const finding = carriedFindingOf(t.rootBody);
    if (finding === null) continue;
    const list = byId.get(finding.id) ?? [];
    list.push({ thread: t, marked: finding.fixInduced });
    byId.set(finding.id, list);
  }
  // 【補足】並べ替え: 印付き（fix-induced）を先に、印付き同士は新しい順、印なし同士は古い順。
  // `Number(b.marked) - Number(a.marked)` は boolean を 0/1 にして印付きを前へ、`||` で同順位のときだけ日時で比較する。
  for (const list of byId.values()) {
    list.sort(
      (a, b) =>
        Number(b.marked) - Number(a.marked) ||
        (a.marked
          ? b.thread.rootCreatedAt.localeCompare(a.thread.rootCreatedAt)
          : a.thread.rootCreatedAt.localeCompare(b.thread.rootCreatedAt)),
    );
  }

  const plan: ThreadActionPlan = {
    replies: [],
    resolves: [],
    unmatchedFixed: [],
  };
  // Both joins go through the canonical spelling: the roots are keyed by
  // the readback (canonical), and a caller's id is joined the same way
  // rather than trusted to be — `R01-2` names R1-2's thread (#9940
  // review, round 27).
  // どちらの結合も正規の表記を通す。ルートは読み戻し（正規形）をキーにしており、呼び出し側の ID も正規形だと
  // 信用せず同じ方法で結合する。`R01-2` は R1-2 のスレッドを指す（#9940 review, round 27）。
  for (const c of carried) {
    const target = byId
      .get(canonicalLedgerId(c.id))
      ?.find(
        ({ thread }) =>
          !plan.replies.some((r) => r.commentId === thread.rootCommentId),
      );
    if (target !== undefined) {
      plan.replies.push({
        index: c.index,
        id: c.id,
        commentId: target.thread.rootCommentId,
      });
    }
  }
  // One ruling per thread, whatever the caller passed. `postReviewReply`
  // is non-idempotent, so a second entry under the same id — two `fixed`
  // rulings spelling one id, or one thread already answered — posts the
  // note twice. Submit's ingestion dedups by id and its contradiction
  // gate refuses a ruling on a carried id, so neither is reachable
  // through it today; this function is exported and unit-tested as pure,
  // and a second caller would hit both (#9940 review, round 30).
  // 呼び出し側が何を渡しても、判定はスレッドごとに 1 回。`postReviewReply` は冪等ではないので、同じ ID の 2 件目
  // （同じ ID を表す 2 つの `fixed` 判定や、すでに答えたスレッド）は注記を 2 回投稿してしまう。submit の取り込みは
  // ID で重複を除き、その矛盾検査は持ち越し ID への判定を拒否するので、現在 submit 経由ではどちらも起こらない。
  // しかしこの関数は純粋関数としてエクスポート・単体テストされており、別の呼び出し元は両方に当たり得る。
  const ruled = new Set<string>();
  for (const f of fixed) {
    const targets = byId.get(canonicalLedgerId(f.id)) ?? [];
    let acted = false;
    for (const { thread } of targets) {
      if (ruled.has(thread.threadId)) {
        acted = true;
        continue;
      }
      // A thread this pass is replying a still-standing carry into is not
      // a thread this pass may close.
      // この処理が still-standing の持ち越しを返信しているスレッドは、この処理で閉じてよいスレッドではない。
      if (plan.replies.some((r) => r.commentId === thread.rootCommentId)) {
        continue;
      }
      ruled.add(thread.threadId);
      acted = true;
      plan.resolves.push({
        id: f.id,
        ...(f.by === undefined ? {} : { by: f.by }),
        threadId: thread.threadId,
        commentId: thread.rootCommentId,
      });
    }
    // No thread at all, or every one of them excluded: either way the
    // ruling went nowhere, and the operator is told rather than left to
    // infer it from a silent pass.
    // スレッドがまったくないか、すべて除外されたか。どちらにせよ判定は行き場がなかったので、何も言わない処理から
    // 推測させるのではなく、運用者に伝える。
    if (!acted) plan.unmatchedFixed.push(f.id);
  }
  return plan;
}

/**
 * Reply into a thread. Non-idempotent (a retried post duplicates), so the
 * transport is `ghWithInput` — no transient retry, exactly the discipline
 * the Create Review call itself follows.
 *
 * 日本語
 * スレッドに返信する。冪等ではない（再試行した投稿は重複する）ので、通信には `ghWithInput` を使い、一時的な
 * 障害でも再試行しない。Create Review の呼び出し自体と同じ方針である。
 * 【補足】REST API `POST repos/{repo}/pulls/{pr}/comments/{commentId}/replies` に本文 JSON を標準入力で渡す。
 */
export function postReviewReply(
  repo: string,
  pr: number,
  commentId: number,
  body: string,
): void {
  ghWithInput(
    JSON.stringify({ body }),
    'api',
    `repos/${repo}/pulls/${pr}/comments/${commentId}/replies`,
    '--input',
    '-',
  );
}

/** Resolve a thread. Idempotent — resolving a resolved thread is a no-op. （スレッドを解決する。冪等で、解決済みのスレッドを解決しても何も起きない。GraphQL の resolveReviewThread ミューテーションを使う。） */
export function resolveReviewThread(threadId: string): void {
  gh(
    'api',
    'graphql',
    '-f',
    'query=mutation($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } } }',
    '-f',
    `threadId=${threadId}`,
  );
}

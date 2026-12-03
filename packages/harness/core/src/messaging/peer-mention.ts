/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `@`-mentioning a peer session in the composer.
 *
 * Two halves of one grammar. The completion writes a token here, and the submit
 * path reads it back — so escaping and parsing are defined together, and a
 * character the completion escapes always continues a token while the same
 * character typed bare always ends it.
 *
 * Lives beside `peer-listing.ts` rather than in the attachment pipeline because
 * the label it must agree with is the one the label ladder assigns, and the
 * resolver it must agree with is the one `SendMessage` uses. Any label handed to
 * the model is proved to resolve back to its peer before it leaves here.
 *
 * See docs/designs/2026-08-17-at-mention-peer-sessions.md.
 *
 * 日本語
 * 入力欄（composer）でピアセッションを `@` メンションする機能。
 *
 * 1 つの文法の 2 つの半分を扱う。補完（completion）がここでトークンを書き込み、送信処理が
 * それを読み戻す。だからエスケープと解析を同じ場所で定義しており、補完がエスケープした
 * 文字は常にトークンを継続させ、同じ文字をエスケープせずに打てば常にトークンを終わらせる。
 *
 * 添付（attachment）処理側ではなく `peer-listing.ts` の隣に置いているのは、一致させるべき
 * ラベルがラベルラダーの割り当てるラベルであり、一致させるべき解決器が `SendMessage` と
 * 同じものだから。モデルに渡すラベルはどれも、ここを出る前に元のピアへ解決し戻せることを
 * 確認済みである。
 *
 * 設計は docs/designs/2026-08-17-at-mention-peer-sessions.md を参照。
 */

// 【補足】このファイルの役割:
// - ユーザーのプロンプトから `@ラベル` トークンを抜き出す（parsePeerMentions）。
// - それを生存ピア一覧と照合して「解決済み（resolved）」か「どれか確認が必要（ask）」に
//   分類する（resolvePeerMentions）。
// - 主な呼び出し元は attachments/generators/peer-mention-generators.ts で、結果は
//   `<system-reminder>` としてモデルに添付され、モデルはそのラベルを SendMessage の宛先に使う。
// - 安全性の要点: ピア側が自由に付けたタイトルは信頼できない入力なので、`<` `>` や制御文字を
//   含むラベルは弾き（プロンプトインジェクション対策）、必ず元のピアに解決し戻せるラベルだけを渡す。

import { escapePath, unescapePath } from '../utils/paths.js';
import { sanitizeForDisplay } from './peer-message-preview.js';
import {
  addressLabel,
  resolvePeerRecipient,
  type PeerEntry,
  type ResolvePeerOptions,
} from './peer-listing.js';

/**
 * How a typed `@`-token is resolved, as opposed to a `to:` a model supplied.
 *
 * The bare-base-name tier is off. An untitled peer's base name is its working
 * directory's basename, so `api`, `docs`, `web` and `core` are all live
 * recipients and all ordinary words — "look at the @core module" would resolve
 * to a session and inject a reminder naming it. Nothing upstream catches this:
 * the file mention regex deliberately excludes bare dotless segments, so no
 * file attachment is ever produced to claim the token first.
 *
 * Nothing discoverable is lost. The completion inserts the *label*, never the
 * bare base name, and the row is still found by typing the directory name
 * because the search key carries it.
 *
 * 日本語
 * 入力された `@` トークンをどう解決するか（モデルが渡す `to:` とは区別する）。
 *
 * 素の基底名の段はオフにする。タイトル無しピアの基底名は作業ディレクトリのベース名なので、
 * `api`、`docs`、`web`、`core` はすべて有効な宛先であり、同時に普通の単語でもある。
 * オンのままだと「look at the @core module」がセッションに解決され、そのセッションを名指しする
 * リマインダーが注入されてしまう。上流でこれを止めるものも無い。ファイルメンションの正規表現は
 * ドットを含まない素の単語を意図的に除外しているので、先にファイル添付としてトークンが
 * 消費されることもない。
 *
 * これで見つけられなくなるものは無い。補完が挿入するのは素の基底名ではなく *ラベル* であり、
 * 検索キーにはディレクトリ名も含まれているので、ディレクトリ名を打てば行は見つかる。
 */
const TYPED_MENTION: ResolvePeerOptions = { allowBareBaseName: false };

/**
 * Characters that end an unescaped mention token.
 *
 * Mirrors `escapePath`'s POSIX escape set so the two directions agree by
 * construction, plus `,` — which `escapePath` leaves bare but which reads as
 * sentence punctuation far more often than as part of a name, and which
 * {@link escapePeerLabel} therefore escapes on our behalf.
 *
 * 日本語
 * エスケープされていないメンショントークンを終わらせる文字。
 *
 * `escapePath` の POSIX エスケープ対象と同じ集合にしてあるので、エスケープと解析の両方向が
 * 構造的に一致する。加えて `,` も含める。`escapePath` は `,` をエスケープしないが、名前の一部より
 * 文の句読点として読まれることの方がはるかに多いため、{@link escapePeerLabel} が代わりに
 * エスケープする。
 * 【補足】この文字列は正規表現の文字クラス `[...]` に埋め込まれるため、`\\t` などは
 * 正規表現側で `\t` と解釈される（TS 文字列のエスケープ + 正規表現のエスケープの二重）。
 */
const TERMINATORS = ' \\t\\n\\r()\\[\\]{};|*?$`\'"#&<>!~\\\\,';

/**
 * `@` at a word boundary, then a run in which a backslash escapes the next
 * character and an unescaped terminator ends the run.
 *
 * A trailing `.` ends the token but an interior one does not — the same
 * `\.(?!$|\s)` shape `AT_MENTION_HIGHLIGHT_REGEX_SOURCE` uses — so `talk to
 * @reviewer.` mentions `reviewer` while `@qwen-5.1` stays whole.
 *
 * 日本語
 * 単語境界（行頭または空白の直後）の `@` に続き、バックスラッシュが次の 1 文字をエスケープし、
 * エスケープされていない終端文字で終わる連続部分にマッチする。
 *
 * 末尾の `.` はトークンを終わらせるが、途中の `.` は終わらせない。これは
 * `AT_MENTION_HIGHLIGHT_REGEX_SOURCE` と同じ `\.(?!$|\s)` の形。そのため
 * `talk to @reviewer.` は `reviewer` をメンションし、`@qwen-5.1` は丸ごと 1 トークンになる。
 * 【補足】キャプチャグループ 1 がエスケープ付きのトークン本体。'g' フラグで複数回 exec する。
 */
const PEER_MENTION_PATTERN = new RegExp(
  `(?:^|\\s)@((?:\\\\.|[^${TERMINATORS}.]|\\.(?!$|\\s))+)`,
  'g',
);

/**
 * Longest label that may reach the model.
 *
 * The bound is for the *cwd-derived* branch, not the titled one: the registry
 * already truncates `name` to 120, but `cwd` takes the 512-character default,
 * and an untitled peer is named after `path.basename(cwd)`. This is the only
 * bound on that path.
 *
 * 日本語
 * モデルに渡してよいラベルの最大長。
 *
 * この上限はタイトル付きの経路ではなく *cwd 由来* の経路のためのもの。レジストリは `name` を
 * すでに 120 文字に切り詰めているが、`cwd` は既定の 512 文字上限のままで、タイトル無しピアは
 * `path.basename(cwd)` で名付けられる。その経路に対する上限はここだけである。
 */
export const MAX_MENTIONABLE_LABEL_LENGTH = 120;

/** Most candidates an ambiguous mention lists. （曖昧なメンションで列挙する候補の最大数） */
export const MAX_ASK_CANDIDATES = 3;

/**
 * Characters a mentionable label may not contain.
 *
 * Angle brackets are the load-bearing entry: every attachment reaches the model
 * inside a `<system-reminder>` block, so a session that titles itself with a
 * closing tag would otherwise close that block from the inside. `sanitizeForDisplay`
 * does not cover this — it strips controls, zero-width, bidi and box-drawing
 * only — so its idempotence alone would leave the injection open.
 *
 * 日本語
 * メンション可能なラベルに含めてはいけない文字。
 *
 * 最も重要なのは山括弧 `<` `>`。添付はすべて `<system-reminder>` ブロックの中でモデルに届くので、
 * 閉じタグを含むタイトルを付けたセッションがあると、ブロックを内側から閉じてしまえる
 * （プロンプトインジェクション）。`sanitizeForDisplay` は制御文字・ゼロ幅文字・双方向制御（bidi）
 * 文字・罫線文字しか除去しないので、その冪等性チェックだけではこの注入を防げない。
 */
const UNMENTIONABLE = /[<>\n\r\t]/;

/**
 * Whether a label is safe to render to the model and to show in a row.
 *
 * A filter rather than a transform on purpose: a sanitized label may no longer
 * resolve, so emitting one would hand the model a token that fails on send.
 *
 * 日本語
 * ラベルがモデルへの表示や一覧の行に出しても安全かどうか。
 *
 * あえて「変換」ではなく「フィルター」にしている。サニタイズしたラベルは元のピアに解決
 * できなくなる可能性があり、それを出すとモデルに送信時に失敗するトークンを渡すことになる。
 * 【補足】判定: 空でない / 120 文字以下 / 禁止文字なし / sanitizeForDisplay しても変化しない。
 */
export function isMentionableLabel(label: string): boolean {
  if (label.length === 0) return false;
  if (label.length > MAX_MENTIONABLE_LABEL_LENGTH) return false;
  if (UNMENTIONABLE.test(label)) return false;
  return sanitizeForDisplay(label) === label;
}

/**
 * Escapes a label for insertion after `@`.
 *
 * `escapePath` plus `,`, which it leaves bare but which the grammar above
 * treats as a terminator.
 *
 * 日本語
 * `@` の後ろに挿入するためにラベルをエスケープする。
 *
 * `escapePath` に加えて `,` もエスケープする（escapePath は `,` をそのままにするが、
 * 上の文法では `,` は終端文字として扱われるため）。
 * 【補足】例: ラベル "my session" → "my\ session"。補完 UI がこれを入力欄に挿入する。
 */
export function escapePeerLabel(label: string): string {
  return escapePath(label).replace(/,/g, '\\,');
}

/**
 * The `@`-tokens in a prompt, unescaped and deduped.
 *
 * Deduped case-sensitively because `resolvePeerRecipient` compares labels with
 * `===`; folding case here would admit tokens the resolver would then reject.
 * Tokens failing {@link isMentionableLabel} are dropped at the door, so
 * everything downstream — including the mention echoed back to the model — is
 * vetted by construction rather than by a later pass remembering to check.
 *
 * 日本語
 * プロンプト中の `@` トークンを、エスケープを解除し重複を除いて返す。
 *
 * 大文字小文字を区別して重複除去する。`resolvePeerRecipient` はラベルを `===` で比較するので、
 * ここで大小文字を同一視すると、解決器が後で拒否するトークンを通してしまうため。
 * {@link isMentionableLabel} を満たさないトークンは入口で捨てるので、下流のすべて
 * （モデルにエコーされるメンションを含む）は、後段で忘れずにチェックすることに頼らず、
 * 構造的に検査済みとなる。
 */
export function parsePeerMentions(input: string): string[] {
  if (!input.includes('@')) return [];

  const seen = new Set<string>();
  // 【補足】'g' フラグ付き RegExp は lastIndex という内部状態を持つため、モジュール共有の
  // PEER_MENTION_PATTERN を直接使い回すと前回の位置が残る。毎回新しいインスタンスを作って回避している。
  const pattern = new RegExp(
    PEER_MENTION_PATTERN.source,
    PEER_MENTION_PATTERN.flags,
  );
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    const token = unescapePath(match[1]);
    if (isMentionableLabel(token)) seen.add(token);
  }
  return [...seen];
}

/**
 * A label for this peer that is safe to render and provably resolves back to
 * it, or undefined when no such label exists.
 *
 * The re-check is not ceremony. `assignPeerLabels` exhausts its ladder by
 * assigning the last rung unconditionally, so two peers sharing a base name
 * *and* a truncated-hash ref get the same label — which then resolves
 * ambiguously, not to either of them.
 *
 * The handle fallback keeps a peer whose title the character rule rejects
 * reachable rather than silently dropped: every ladder rung embeds the title,
 * but `-46` does not, and the resolver accepts it at the handle tier. Handles
 * are two hex characters and can collide, which is what the identity check
 * catches.
 *
 * 日本語
 * このピアについて、表示しても安全で、かつ確実にこのピアへ解決し戻せるラベル。
 * そのようなラベルが無ければ undefined。
 *
 * 再チェックは形式的なものではない。`assignPeerLabels` はラダーを使い切ると最終段を無条件に
 * 割り当てるので、基底名 *と* 切り詰めハッシュの ref を共有する 2 つのピアは同じラベルになり、
 * そのラベルはどちらにも解決されず曖昧になる。
 *
 * ハンドルによるフォールバックは、タイトルが文字規則で拒否されたピアを黙って落とさずに
 * 到達可能に保つためのもの。ラダーのどの段もタイトルを含むが `-46` は含まず、解決器は
 * ハンドル段でこれを受け付ける。ハンドルは 16 進 2 文字なので衝突し得るが、それは
 * 「解決結果が同じピアか」の同一性チェックで検出する。
 */
export function mentionableLabelFor(
  peers: readonly PeerEntry[],
  peer: PeerEntry,
): string | undefined {
  for (const label of [addressLabel(peers, peer), `-${peer.handle}`]) {
    if (!isMentionableLabel(label)) continue;
    const again = resolvePeerRecipient(peers, label, TYPED_MENTION);
    if (again !== undefined && 'peer' in again && again.peer === peer) {
      return label;
    }
  }
  return undefined;
}

/** One addressable option offered for a mention. （メンションに対して提示する、宛先指定可能な選択肢 1 つ） */
export interface PeerMentionCandidate {
  /** A label that resolves to exactly this peer. （このピアにちょうど解決されるラベル） */
  label: string;
  /**
   * Facts that tell one same-named session from another, already sanitized.
   *
   * Empty for a `resolved` mention, where there is nothing to tell apart. For an
   * `ask` it is the whole point: "which of these two did you mean" is not a
   * question anyone can answer from two opaque labels.
   *
   * 日本語
   * 同名セッション同士を見分けるための情報（サニタイズ済み）。
   *
   * `resolved` のメンションでは見分ける必要が無いので空文字。`ask` ではこれこそが本題で、
   * 意味の分からないラベル 2 つだけでは「どちらのことですか」には誰も答えられない。
   */
  detail: string;
}

/** How a single `@`-token resolved against the live listing. （1 つの `@` トークンが生存ピア一覧に対してどう解決されたか） */
// 【補足】status: 'resolved' = 一意に解決、'ask' = 複数候補があるのでモデルにユーザーへ確認させる。
// `'resolved' | 'ask'` は文字列リテラル型のユニオンで、Java の enum に近い役割を持つ。
export interface PeerMentionResolution {
  /** The token as typed, unescaped. （入力されたままのトークン。エスケープ解除済み） */
  mention: string;
  status: 'resolved' | 'ask';
  /** Options that each resolve uniquely; one when resolved, ≤3 when ask. （それぞれ一意に解決される選択肢。resolved なら 1 件、ask なら 3 件以下） */
  candidates: PeerMentionCandidate[];
  /** Total matches; exceeds `candidates.length` when truncated. （マッチ総数。切り詰めた場合は `candidates.length` より大きい） */
  total: number;
}

/**
 * A peer's distinguishing facts, flattened to one safe line.
 *
 * `cwd` and `status` come off the wire from a peer that named itself, so they
 * get the same treatment a label does *plus* whitespace folding — a detail
 * string is interpolated into a reminder, and `sanitizeForDisplay` keeps
 * newlines and tabs and does not touch angle brackets. Truncated rather than
 * rejected: unlike a label, this is never addressed, so a clipped `cwd` is
 * still useful where a clipped label would be a dead token.
 *
 * 日本語
 * ピアを見分けるための情報を、安全な 1 行にまとめる。
 *
 * `cwd` と `status` は自分で名乗ったピアから通信経由で届く値なので、ラベルと同じ処理に *加えて*
 * 空白の畳み込みを行う。detail 文字列はリマインダーに埋め込まれるが、`sanitizeForDisplay` は
 * 改行やタブを残し、山括弧にも手を付けないため。拒否ではなく切り詰めにしているのは、ラベルと
 * 違ってこれは宛先指定に使われないから。切れた `cwd` でも役に立つが、切れたラベルは使えない
 * トークンになってしまう。
 */
function flattenDetail(peer: PeerEntry): string {
  // 【補足】`.filter((fact): fact is string => ...)` は型ガード（type guard）付きの filter。
  // 戻り値の型が (string | undefined)[] ではなく string[] に絞り込まれる。
  const facts = [
    peer.session.kind ?? 'interactive',
    peer.session.status ?? 'unknown',
    peer.session.cwd ? `cwd ${peer.session.cwd}` : undefined,
  ].filter((fact): fact is string => fact !== undefined);

  return sanitizeForDisplay(facts.join(', '))
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DETAIL_LENGTH);
}

/** Longest detail string carried on a candidate. （候補に載せる detail 文字列の最大長） */
// 【補足】const は宣言より前の行（flattenDetail の本体）から参照しているが、関数が実際に
// 呼ばれるのはモジュール読み込み完了後なので問題ない（TDZ: 一時的デッドゾーンには当たらない）。
const MAX_DETAIL_LENGTH = 160;

/**
 * Resolves parsed tokens against the live listing.
 *
 * Uses the resolver `SendMessage` will use, so a token that resolves here
 * resolves there. A token matching nothing — or matching only peers with no
 * usable label — yields nothing at all: the user's text passes through
 * untouched, which is what the rest of the `@` pipeline does on a miss.
 *
 * 日本語
 * 解析済みのトークンを生存ピア一覧と照合する。
 *
 * `SendMessage` が使うのと同じ解決器を使うので、ここで解決できたトークンは送信時にも解決できる。
 * 何にもマッチしない、または使えるラベルを持たないピアにしかマッチしないトークンは、結果に
 * 何も出さない。ユーザーのテキストはそのまま素通りし、これは `@` 処理の他の部分が
 * ミス時に行うのと同じ挙動である。
 * 【補足】処理の流れ（トークンごと）:
 *   1. TYPED_MENTION（素の基底名なし）で resolvePeerRecipient を呼ぶ。
 *   2. 一意に解決 → 安全なラベルを再確認して 'resolved' を追加。
 *   3. 曖昧 → 候補ごとに安全なラベルを求め、最大 3 件の 'ask' を追加。
 *   4. 見つからない / 終了済みアドレス → 何も追加しない。
 */
export function resolvePeerMentions(
  mentions: readonly string[],
  peers: readonly PeerEntry[],
): PeerMentionResolution[] {
  const results: PeerMentionResolution[] = [];

  for (const mention of mentions) {
    const match = resolvePeerRecipient(peers, mention, TYPED_MENTION);

    // 【補足】`'peer' in match` はプロパティ存在チェックで、ユニオン型を PeerMatch に絞り込む。
    if (match !== undefined && 'peer' in match) {
      const label = mentionableLabelFor(peers, match.peer);
      if (label === undefined) {
        continue;
      }
      results.push({
        mention,
        status: 'resolved',
        // No detail: there is nothing to tell apart, and every extra fact here
        // is peer-authored text in a reminder for no benefit.
        // （detail は付けない: 見分ける必要が無く、ここに情報を足してもピアが書いた
        // テキストをリマインダーに入れるだけで利点が無い）
        candidates: [{ label, detail: '' }],
        total: 1,
      });
      continue;
    }

    if (match !== undefined && 'ambiguous' in match) {
      const seen = new Set<string>();
      const vetted: PeerMentionCandidate[] = [];
      for (const peer of match.candidates) {
        if (vetted.length >= MAX_ASK_CANDIDATES) break;
        const label = mentionableLabelFor(peers, peer);
        if (label === undefined || seen.has(label)) continue;
        seen.add(label);
        vetted.push({ label, detail: flattenDetail(peer) });
      }

      if (vetted.length === 0) {
        // An ask with nothing to ask about is worse than silence.
        // （確認すべき候補が無い ask は、何も言わないより悪い）
        continue;
      }
      results.push({
        mention,
        status: 'ask',
        candidates: vetted,
        // The full match count, not the vetted one: the user asked about a name
        // that matches four sessions, and that stays true when only three can
        // be named.
        // （検査後の件数ではなく全マッチ数を入れる。ユーザーが訊いた名前は 4 セッションに
        // マッチしており、名前を出せるのが 3 件だけでもその事実は変わらない）
        total: match.count,
      });
      continue;
    }

    // Not found, or a well-formed address nobody answers at. Either way there
    // is nothing to tell the model that it could act on.
    // （見つからない、または形式は正しいが誰も応答しないアドレス。どちらにしてもモデルが
    // 行動に移せる情報は無いので何も追加しない）
  }

  return results;
}

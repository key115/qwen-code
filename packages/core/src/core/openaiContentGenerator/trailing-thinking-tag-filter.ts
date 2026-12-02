/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 開きタグ無しで本文（content）の末尾にだけ漏れ出た孤立した閉じタグ
// （例: 回答の最後の行の `</think>`）を取り除くストリーミング用フィルター。
// 末尾の行が閉じタグ（またはその途中）に見える間は、その部分を保留（pending）して出力を遅らせ、
// ストリームが正常完了した時点で閉じタグだけの行なら捨てる。一方、コードブロックやタグを例示する
// 回答など「閉じタグがリテラルとして意図されている可能性」がある場合は literalContent ラッチを立て、
// 以後は一切取り除かずにそのまま返す（誤って本文を削らないことを優先）。
// 呼び出し元: core/openaiContentGenerator/converter.ts の convertOpenAITextToParts()
// （contentOnlyThinkingTagLeaks が有効なとき）と、pipeline.ts のストリーム終了時のフラッシュ処理。
// 【補足】回答の最終行に単独で現れる閉じタグ（改行 + 任意の空白 + </think> または </thinking> + 末尾空白）。
const CLOSING_TAG_LINE = /\r?\n[ \t]*<\/(think|thinking)[ \t]*>[ \t\r\n]*$/i;
/** Any already-released closing markup makes later suffix removal ambiguous. （既に出力済みのテキストに閉じマークアップが含まれていると、後の末尾除去が曖昧になる） */
const RELEASED_CLOSING_MARKUP = /<\//;
// The converter quarantines unresolved thinking-tag prefixes. Keep those
// prefixes available to that quarantine logic; complete `<think` or
// `<thinking` markup retains the existing literal-content behavior.
//
// 日本語
// converter は未確定の思考タグ接頭辞（`<t`, `<thi` など）を隔離（quarantine）して扱う。そうした
// 接頭辞はその隔離ロジックで使えるよう残しておく。完全な `<think` / `<thinking` のマークアップは
// 従来どおりリテラル本文として扱う。
// 【補足】否定先読み（`(?!...)`）で思考タグの途中形を除外したうえで、`<` の直後に英字・`!`・`?`
// が続く箇所（HTML/XML 風のタグなど）を検出する。見つかれば literalContent を立てる。
const LITERAL_OPENING_MARKUP =
  /<(?!(?:t|th|thi|thin|thinki|thinkin)\s*(?=<|$)|think(?=$)|thinking(?=$))[a-z!?]/i;
// 【補足】保留できる候補（末尾の閉じタグ行）の最大長。これより長ければ閉じタグ行とはみなさない。
const MAX_PENDING_LENGTH = 128;
/**
 * Rolling window over released text. Wide enough to hold a closer split
 * across calls, so the ambiguity latch below does not depend on where the
 * provider happened to cut the deltas.
 *
 * 日本語
 * 出力済みテキストに対するローリングウィンドウ（直近 N 文字の窓）。呼び出しをまたいで分割された
 * 閉じタグを保持できる幅があるので、下の曖昧さラッチはプロバイダーがデルタをどこで区切ったかに
 * 依存しない。
 */
const EMITTED_TAIL_LENGTH = 12;

// 【補足】1 つのレスポンス（ストリーム）ごとに 1 インスタンス。主な状態:
// - pending: まだ出力していない（末尾の閉じタグ候補かもしれない）テキスト
// - hasVisibleText: 空白以外の本文を一度でも出力したか（本文が無ければ除去しない）
// - literalContent: 閉じタグがリテラルの可能性があるので除去を止めるラッチ（一度 true になると戻らない）
// - markerTail / emittedTail: チャンク境界をまたぐマーカー検出用の直近テキスト
// - previousLineBlank / currentLineBlank / lineIndent: Markdown のインデントコードブロック検出用
// - sanitizedTagName: 実際に除去したタグ名。呼び出し側（converter.ts / pipeline.ts）が読み取って
//   protocolTagSanitized として記録した後、undefined に戻す。
export class TrailingThinkingTagFilter {
  private pending = '';
  private hasVisibleText = false;
  private literalContent = false;
  private markerTail = '';
  private emittedTail = '';
  private previousLineBlank = true;
  private currentLineBlank = true;
  private lineIndent = 0;
  sanitizedTagName?: 'think' | 'thinking';

  // 【補足】text: 新しく届いた本文デルタ。final: これが最後の呼び出しか。
  // completed: ストリームが正常に完了したか（途中切断なら除去せず全部返す）。
  // 戻り値: 今回呼び出し側に渡してよい（確定した）テキスト。
  parse(text: string, final: boolean, completed: boolean): string {
    this.pending += text;
    const markers = this.markerTail + text;
    // Bare closing tags are ambiguous in code or tagged examples. Keep those
    // answers verbatim rather than guessing which occurrence was intentional.
    // コードやタグ付きの例の中の素の閉じタグは曖昧である。どの出現が意図的なものかを
    // 推測するのではなく、そうした回答はそのまま（verbatim）残す。
    // 【補足】バッククォート、`~~~`（コードフェンス）、HTML 風の開きタグを検出したらラッチを立てる。
    // `||=` は「左辺が falsy のときだけ代入」する論理代入演算子。
    this.literalContent ||=
      /`|~{3}/.test(markers) || LITERAL_OPENING_MARKUP.test(markers);
    this.markerTail = markers.replace(/\s+$/, ' ').slice(-12);
    // 【補足】行ごとの空行判定とインデント幅（最大 4、タブは次の 4 の倍数まで）を追跡する。
    for (const character of text) {
      if (character === '\n') {
        this.previousLineBlank = this.currentLineBlank;
        this.currentLineBlank = true;
        this.lineIndent = 0;
      } else if (this.currentLineBlank && /[ \t\r]/.test(character)) {
        if (character !== '\r') {
          this.lineIndent = Math.min(
            4,
            this.lineIndent +
              (character === '\t' ? 4 - (this.lineIndent % 4) : 1),
          );
        }
      } else {
        // Indented code cannot interrupt a paragraph; one newline and four
        // spaces alone must still allow the known orphan suffix to be stripped.
        // インデントされたコードは段落を中断できない（Markdown の仕様）。改行 1 つと 4 スペース
        // だけの場合は、既知の孤立した末尾（閉じタグ）をなお除去できなければならない。
        // 【補足】直前の行が空行で、現在の行が 4 文字分以上の空白インデントの後に非空白文字で始まったら
        // インデントコードブロックとみなしてラッチを立てる。
        this.literalContent ||=
          this.currentLineBlank &&
          this.previousLineBlank &&
          this.lineIndent >= 4;
        this.currentLineBlank = false;
      }
    }

    // 【補足】保留候補の開始位置（candidateStart）を決める:
    //   - 完全な閉じタグ行があればその行頭（改行の位置）。
    //   - 無ければ最後の改行位置（最終行が閉じタグの途中かもしれない）。直前が \r ならそこまで含める。
    //   - 最終行が閉じタグの接頭辞でも未完成の閉じタグでもなければ -1（保留しない）。
    const closing = CLOSING_TAG_LINE.exec(this.pending);
    let candidateStart = closing?.index ?? this.pending.lastIndexOf('\n');
    if (!closing && this.pending.endsWith('\r')) {
      // The hold cannot depend on `candidateStart` still being -1: once the
      // answer has an earlier line break it comes from `lastIndexOf('\n')`,
      // and the `\r` is then released into the delivered prose.
      // この保留は `candidateStart` がまだ -1 であることに依存してはならない。回答に前の改行が
      // あると値は `lastIndexOf('\n')` から来るため、そのままだと `\r` が配信される本文に
      // 出力されてしまう。
      // 【補足】末尾が \r の場合、次のチャンクで \n が来て「\r\n</think>」となる可能性があるので保留する。
      candidateStart = Math.max(candidateStart, this.pending.length - 1);
    } else if (!closing && this.pending[candidateStart - 1] === '\r') {
      candidateStart--;
    }
    if (!closing && candidateStart >= 0) {
      const candidate = this.pending.slice(candidateStart).trimStart();
      if (
        !['</think>', '</thinking>'].some((tag) =>
          tag.startsWith(candidate.toLowerCase()),
        ) &&
        !/^<\/(?:think|thinking)[ \t]*>?[ \t\r\n]*$/i.test(candidate)
      ) {
        candidateStart = -1;
      }
    }

    const prefix =
      candidateStart >= 0
        ? this.pending.slice(0, candidateStart)
        : this.pending;
    // Earlier, already-released closing markup makes a later suffix
    // ambiguous. The markup can straddle a release boundary, so test it over
    // a cumulative view of what this filter has handed over plus this call's
    // prefix -- never the withheld candidate itself.
    //
    // 日本語
    // 以前に出力済みの閉じマークアップがあると、後の末尾が曖昧になる。マークアップは出力の境界を
    // またぐ可能性があるので、このフィルターがこれまでに渡したテキストと今回の prefix を合わせた
    // 累積ビューで検査する。保留中の候補自体は決して検査対象にしない。
    this.literalContent ||= RELEASED_CLOSING_MARKUP.test(
      this.emittedTail + prefix,
    );
    // 【補足】保留（または除去）してよい条件: リテラルの疑いが無い・候補がある・
    // 本文に可視テキストがある・候補が MAX_PENDING_LENGTH 以内。
    // さらに、途中（final=false）なら保留、最後（final=true）なら「正常完了かつ完全な閉じタグ行」の
    // 場合だけ候補を捨てて prefix のみ返す（ここでタグが実際に除去される）。
    const eligible =
      !this.literalContent &&
      candidateStart >= 0 &&
      (this.hasVisibleText || /\S/.test(prefix)) &&
      this.pending.length - candidateStart <= MAX_PENDING_LENGTH;
    if (eligible && (!final || (completed && closing))) {
      if (final && closing) {
        this.sanitizedTagName = closing[1]!.toLowerCase() as
          | 'think'
          | 'thinking';
      }
      this.pending = final ? '' : this.pending.slice(candidateStart);
      this.hasVisibleText ||= /\S/.test(prefix);
      this.noteReleased(prefix);
      return prefix;
    }

    // 【補足】保留しない場合: 保留分も含めて全部を出力する。
    const result = this.pending;
    this.pending = '';
    // This release hands back a region the latch above never saw (the eligible
    // branch only sees `prefix`), so a complete closer here has to arm it too:
    // otherwise the same bytes keep or lose their final closer by framing.
    //
    // 日本語
    // この出力は、上のラッチが一度も見ていない領域（eligible 分岐は `prefix` しか見ない）を返す。
    // そのため、ここに完全な閉じタグがあればラッチを立てる必要がある。そうしないと、同じバイト列でも
    // チャンクの区切り方（framing）次第で最後の閉じタグが残ったり消えたりしてしまう。
    this.literalContent ||= RELEASED_CLOSING_MARKUP.test(
      this.emittedTail + result,
    );
    this.hasVisibleText ||= /\S/.test(result);
    this.noteReleased(result);
    return result;
  }

  /**
   * Hands back a hold that is entirely whitespace. A tagged-thinking takeover
   * stops calling this filter for the rest of the turn, so whitespace it still
   * holds would otherwise be stranded -- and whitespace is model output. A
   * held tag fragment is deliberately left alone: draining it would leak the
   * fragment as prose.
   *
   * 日本語
   * 空白だけで構成される保留分を返す。タグ付き思考への切り替え（takeover）が起きると、そのターンの
   * 残りではこのフィルターは呼ばれなくなるため、保留中の空白は取り残されてしまう。空白もモデルの
   * 出力である。保留中のタグ断片は意図的にそのままにする: 吐き出すと断片が本文として漏れるため。
   * 【補足】呼び出し元: converter.ts（タグ付き思考パーサへ切り替える直前）。
   */
  drainWhitespace(): string {
    if (!/^\s+$/.test(this.pending)) return '';
    const held = this.pending;
    this.pending = '';
    this.noteReleased(held);
    return held;
  }

  /**
   * Records text this filter has handed to the consumer. A release can be
   * split across calls, so the earlier-closer latch needs a rolling view of
   * everything emitted rather than one call's prefix. Only released text is
   * fed here: a withheld candidate must never arm the latch, or the ordinary
   * strip would disable itself.
   *
   * 日本語
   * このフィルターが利用側に渡したテキストを記録する。出力は呼び出しをまたいで分割されうるので、
   * 「以前の閉じタグ」ラッチには 1 回の呼び出しの prefix ではなく、出力済み全体のローリングビューが
   * 必要になる。ここに渡すのは出力済みテキストだけ: 保留中の候補でラッチを立ててしまうと、
   * 通常の除去処理が自分自身を無効化してしまう。
   */
  private noteReleased(text: string): void {
    this.emittedTail = (this.emittedTail + text).slice(-EMITTED_TAIL_LENGTH);
  }
}

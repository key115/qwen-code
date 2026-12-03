/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sessionStorageUtils.ts の単体テスト。
// 会話記録（セッションのトランスクリプト）は 1 行 1 JSON の JSONL ファイルとして追記され、巨大になりうる。
// セッション一覧（packages/core/src/services/sessionService.ts）ではタイトル（customTitle / titleSource）や
// 現在の Goal（goal_state の objective）だけを高速に知りたいので、実装は次の工夫をしている:
// - JSON.parse せず、`"key":"value"` を文字列走査で抜き出す（途中で切れた行やクラッシュで壊れた行にも耐える）
// - ファイル末尾（tail）64KB を読み、無ければ先頭（head）64KB だけを読む（I/O を上限付きにする）
// テストの主な観点:
// 1. 文字列走査による抽出が、空白・エスケープ・切れた行・偽装された行（ユーザー本文中の同名キー）で正しいか
// 2. クラッシュで途中まで書かれた（torn / truncated）レコードや、改行なしで連結された（glued）レコードの扱い
// 3. 読み取り中にファイルが伸びた場合の再読み込み、呼び出し元から渡されたバッファの使い回し
// 4. シンボリックリンク経由で別ファイルを読まされない（O_NOFOLLOW が無い Windows 相当の経路も含む）こと
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractJsonStringField,
  extractLastJsonStringField,
  extractLastJsonStringFields,
  LITE_READ_BUF_SIZE,
  extractJsonStringFieldFromLastMatchingLine,
  readLastMatchingLineFieldSync,
  readLastJsonStringFieldSync,
  readLastJsonStringFieldsSync,
  unescapeJsonString,
  type MatchingRecordFieldReader,
} from './sessionStorageUtils.js';

// A custom_title record, with titleSource only when given.
// （訳）custom_title レコード（1 行分の JSON 文字列）を作る。titleSource は指定されたときだけ含める。
const rec = (title: string, source?: string) =>
  `{"subtype":"custom_title","customTitle":"${title}"${source === undefined ? '' : `,"titleSource":"${source}"`}}`;
// 【補足】n 文字の本文を持つユーザーメッセージ行を作る（埋め草＝filler 用）。
const userMsg = (n: number, ch = 'x') =>
  `{"type":"user","message":"${ch.repeat(n)}"}`;
// 【補足】label 行の後に、合計がおよそ byteCount バイトになるユーザー行を続けた文字列を作る。
const padTo = (label: string, byteCount: number) =>
  `${label}\n${userMsg(Math.max(0, byteCount - 30))}\n`;
// `line` with LITE_READ_BUF_SIZE + 16KB of filler on each side: it falls in
// neither the head nor the tail window.
// （訳）`line` の前後それぞれに LITE_READ_BUF_SIZE + 16KB の埋め草を置く。こうすると `line` は
// 先頭ウィンドウにも末尾ウィンドウにも入らない（＝実装が意図的に読まない中央部分に埋もれる）。
const buried = (line: string) =>
  padTo('{"type":"user"}', LITE_READ_BUF_SIZE + 16 * 1024) +
  `${line}\n` +
  padTo('{"type":"user"}', LITE_READ_BUF_SIZE + 16 * 1024);
// 【補足】複数フィールド読み取りの期待値 { customTitle, titleSource } を作るヘルパー。
const pair = (customTitle?: string, titleSource?: string) => ({
  customTitle,
  titleSource,
});
// 【補足】「一致する行が見つかり、値は value」という結果オブジェクト（value 省略＝行はあるがフィールドが無い）。
const hit = (value?: string) => ({ matched: true, value });

// Per-test temp dir for the enclosing describe (mocks restored after each
// test). The returned fn gives a path in it, writing `content` when given.
//
// 日本語
// 外側の describe 用に、テストごとの一時ディレクトリを用意する（各テスト後にモックも元に戻す）。
// 返す関数はその中のパスを返し、`content` が渡されればそのファイルを書き込む。
// 【補足】describe の中で呼ぶと、beforeEach / afterEach がその describe に登録される仕組みを利用している。
function useTmpFiles(prefix: string) {
  let tmpDir = '';
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return (name: string, content?: string) => {
    const p = path.join(tmpDir, name);
    if (content !== undefined) fs.writeFileSync(p, content);
    return p;
  };
}

// Appends `line` to `p` during the first fs.readSync: the file grows while
// the reader is mid-scan.
//
// 日本語
// 最初の fs.readSync 呼び出し中に `line` を `p` に追記する。つまり読み取り側が走査している最中に
// ファイルが伸びる状況（別プロセスが同時に記録を書き足す状況）を再現する。
function appendOnFirstRead(p: string, line: string) {
  const originalReadSync = fs.readSync;
  let readCount = 0;
  vi.spyOn(fs, 'readSync').mockImplementation(((
    ...args: Parameters<typeof fs.readSync>
  ) => {
    readCount++;
    if (readCount === 1) fs.appendFileSync(p, line);
    return originalReadSync(...args);
  }) as typeof fs.readSync);
}

describe('sessionStorageUtils', () => {
  // 【補足】goal_state レコードの行マーカーと、objective 付きの goal_state 行を作るヘルパー。
  // Goal（/goal コマンドで設定する目標）の状態は追記型のレコードで保存され、最新の行が現在の状態を表す。
  const GOAL = '"subtype":"goal_state"';
  const create = (objective: string) =>
    `{"type":"system","subtype":"goal_state","systemPayload":{"snapshot":{"goal":{"objective":"${objective}"}}}}`;

  // 【補足】JSON 文字列中のエスケープ（\n, \t, \", \\）を元の文字に戻す関数のテスト。
  describe('unescapeJsonString', () => {
    it('should return string as-is when no escapes', () => {
      expect(unescapeJsonString('hello world')).toBe('hello world');
    });

    it('should unescape JSON escape sequences', () => {
      expect(unescapeJsonString('hello\\nworld')).toBe('hello\nworld');
      expect(unescapeJsonString('tab\\there')).toBe('tab\there');
      expect(unescapeJsonString('quote\\"here')).toBe('quote"here');
    });

    it('should handle backslash', () => {
      expect(unescapeJsonString('path\\\\to\\\\file')).toBe('path\\to\\file');
    });
  });

  // 【補足】最初に見つかったフィールドの値を返す extractJsonStringField のテスト。
  // コロン前後の空白、エスケープ、途中で切れた行など、JSON.parse を使わない文字列走査ならではのケースを確認する。
  describe('extractJsonStringField', () => {
    const field = (text: string) => extractJsonStringField(text, 'customTitle');

    it('should extract field without space after colon', () => {
      expect(field('{"customTitle":"my-feature"}')).toBe('my-feature');
    });

    it('should extract field with space after colon', () => {
      expect(field('{"customTitle": "my-feature"}')).toBe('my-feature');
    });

    it('should extract field with same-line whitespace around colon', () => {
      expect(field('{"customTitle" \t: \t"my-feature"}')).toBe('my-feature');
    });

    it('should return first match', () => {
      const text = '{"customTitle":"first"}\n{"customTitle":"second"}';
      expect(field(text)).toBe('first');
    });

    it('should return undefined when field not found', () => {
      expect(field('{"type":"user","message":"hello"}')).toBeUndefined();
    });

    it('should handle escaped characters in value', () => {
      expect(field('{"customTitle":"hello\\nworld"}')).toBe('hello\nworld');
    });

    it('should handle escaped quotes in value', () => {
      expect(field('{"customTitle":"say \\"hi\\""}')).toBe('say "hi"');
    });

    it('should work on truncated/partial lines', () => {
      // Simulates reading from middle of a file where first line is cut
      // （訳）ファイルの途中から読み始め、最初の行が途中で切れている状況を再現する。
      const text = 'tle":"partial"}\n{"customTitle":"complete"}';
      expect(field(text)).toBe('complete');
    });
  });

  // 【補足】最後に出現した値を返す extractLastJsonStringField のテスト。タイトルは変更のたびに追記されるので
  // 「最後の値＝現在のタイトル」になる。lineContains（行に含まれるべきマーカー）で偽装行を除外する点も確認する。
  describe('extractLastJsonStringField', () => {
    // 【補足】`...lineContains: [string?]` は「省略可能な引数 1 つ」を表すタプル型の可変長引数。そのまま実関数に渡す。
    const last = (text: string, ...lineContains: [string?]) =>
      extractLastJsonStringField(text, 'customTitle', ...lineContains);

    it('should return last occurrence', () => {
      const text = '{"customTitle":"old-name"}\n{"customTitle":"new-name"}';
      expect(last(text)).toBe('new-name');
    });

    it('should handle single occurrence', () => {
      expect(last('{"customTitle":"only-one"}')).toBe('only-one');
    });

    it('should return undefined when not found', () => {
      expect(last('{"type":"user"}')).toBeUndefined();
    });

    it('should handle mixed spacing styles', () => {
      const text = '{"customTitle":"no-space"}\n{"customTitle": "with-space"}';
      expect(last(text)).toBe('with-space');
    });

    it('should return the latest match when the last field has whitespace around colon', () => {
      const text = `${rec('old')}\n{"subtype":"custom_title","customTitle" : "new"}`;
      expect(last(text, '"subtype":"custom_title"')).toBe('new');
    });

    it('should return globally last match when mixed patterns interleave', () => {
      // Bug fix: previously returned "middle" because the second pattern
      // ("key": "value") scan overwrote the result from the first pattern.
      // （訳）バグ修正: 以前は "middle" を返していた。2 つ目のパターン（"key": "value"、空白あり）の走査結果が、
      // 1 つ目のパターンの結果を上書きしていたため。
      // 【補足】正しくはパターンに関係なくファイル内で位置が最も後ろのもの（newest）を返す。
      const text =
        '{"customTitle":"old"}\n{"customTitle": "middle"}\n{"customTitle":"newest"}';
      expect(last(text)).toBe('newest');
    });

    // 【補足】ユーザー本文の中に `"customTitle":"fake"` という文字列が含まれていても、custom_title マーカーを
    // 持たない行なので無視されること（ユーザー入力によるタイトル偽装の防止）。
    it('should filter by lineContains when provided', () => {
      const text = [
        '{"type":"user","content":"I set customTitle to \\"customTitle\\":\\"fake\\""}',
        rec('real-title'),
      ].join('\n');
      expect(last(text, 'custom_title')).toBe('real-title');
    });

    // 【補足】閉じ引用符の無い途中切れの値が、次の行の `"` を閉じ引用符と誤認して行をまたがないこと。
    it('should not close a truncated value on the next JSONL record', () => {
      const text = `{"subtype":"custom_title","customTitle":"partial\n${rec('complete')}`;
      expect(last(text, 'custom_title')).toBe('complete');
    });

    // 【補足】値の末尾が `\`（エスケープの途中）で切れていても、その直後の改行をエスケープ対象として飛ばさないこと。
    it('should not skip a newline after a dangling escape', () => {
      const text =
        '{"subtype":"custom_title","customTitle":"partial\\\n{"type":"assistant","content":"hi"}';
      expect(last(text, 'custom_title')).toBeUndefined();
    });

    // 【補足】assistant 行に customTitle キーがあっても、custom_title マーカーが無い行なので採用しない。
    it('should ignore matches on lines without lineContains marker', () => {
      const text = `{"role":"assistant","customTitle":"spoofed"}\n${rec('legit')}`;
      expect(last(text, 'custom_title')).toBe('legit');
    });

    it('should return undefined when lineContains excludes all matches', () => {
      expect(
        last('{"customTitle":"no-subtype-here"}', 'custom_title'),
      ).toBeUndefined();
    });

    it('should not confuse different field names', () => {
      const text = '{"otherField":"other-value"}\n{"customTitle":"user-name"}';
      expect(last(text)).toBe('user-name');
      expect(extractLastJsonStringField(text, 'otherField')).toBe(
        'other-value',
      );
    });

    it('should handle many occurrences', () => {
      const lines = Array.from(
        { length: 10 },
        (_, i) => `{"customTitle":"title-${i}"}`,
      ).join('\n');
      expect(last(lines)).toBe('title-9');
    });
  });

  // 【補足】「マーカーを含む最後の行」から値を読む extractJsonStringFieldFromLastMatchingLine のテスト。
  // タイトルと違い Goal はライフサイクル（設定 → クリア）を持つため、「最新の goal_state 行に objective が
  // 無い」＝「クリア済み」と扱わなければならない（古い行の objective を拾うと、クリアした目標が復活してしまう）。
  // 引数: (テキスト, マーカー, キー, 先頭が行境界か, レコード判定関数, レコードから値を読む関数)。
  // 戻り値: { matched: 一致する行があったか, value: その行の値 }。
  describe('extractJsonStringFieldFromLastMatchingLine', () => {
    // 【補足】パース済みレコードが本物の goal_state（type: system）かを判定する関数。
    const isGoalStateRecord = (record: unknown) =>
      typeof record === 'object' &&
      record !== null &&
      (record as Record<string, unknown>)['type'] === 'system' &&
      (record as Record<string, unknown>)['subtype'] === 'goal_state';
    // 【補足】goal_state レコードなら systemPayload から objective を取り出す読み取り関数（MatchingRecordFieldReader）。
    // sessionService.ts の readGoalStateObjective に相当する役割をテスト用に用意したもの。
    const readGoalStateObjective = (record: unknown) => {
      if (!isGoalStateRecord(record)) {
        return { matched: false, value: undefined };
      }
      const payload = (record as Record<string, unknown>)['systemPayload'];
      return {
        matched: true,
        value:
          typeof payload === 'object' && payload !== null
            ? extractJsonStringField(JSON.stringify(payload), 'objective')
            : undefined,
      };
    };
    // 【補足】ツール呼び出しの引数の中に goal_state と同じ形のオブジェクトを埋め込んだ行（nestedMarkerLine）。
    // 行内にマーカー文字列は含まれるが、行そのものは assistant レコードなので、Goal として採用してはいけない。
    const nestedGoal = {
      type: 'system',
      subtype: 'goal_state',
      systemPayload: {
        snapshot: { goal: { objective: 'injected' } },
      },
    };
    const nestedMarkerLine = JSON.stringify({
      type: 'assistant',
      functionCall: { args: nestedGoal },
    });
    // `containing` cut right after its embedded nestedGoal.
    // （訳）`containing` を、埋め込まれた nestedGoal の直後で切った文字列を返す（途中まで書かれた行を再現）。
    const tornAfterNested = (containing: string) => {
      const nestedJson = JSON.stringify(nestedGoal);
      return containing.slice(
        0,
        containing.indexOf(nestedJson) + nestedJson.length,
      );
    };
    // `/goal clear` writes `goal: null` and a `clearedGoal` order — the line
    // carries no `objective` at all.
    // （訳）`/goal clear` は `goal: null` と `clearedGoal` を書き込む。この行には `objective` が一切含まれない。
    const clear =
      '{"type":"system","subtype":"goal_state","systemPayload":{"snapshot":{"goal":null,"clearedGoal":{"goalId":"g1"}}}}';
    // 【補足】「一致する行なし」の期待値。
    const MISS = { matched: false, value: undefined };
    // 【補足】scan は省略可能な追加引数（先頭が行境界か・レコード判定・値の読み取り関数）をそのまま渡すヘルパー。
    // scanRead は読み取り関数 readGoalStateObjective を使う版。
    const scan = (
      text: string,
      ...opts: [
        boolean?,
        ((record: unknown) => boolean)?,
        MatchingRecordFieldReader?,
      ]
    ) =>
      extractJsonStringFieldFromLastMatchingLine(
        text,
        GOAL,
        'objective',
        ...opts,
      );
    const scanRead = (text: string) =>
      scan(text, true, undefined, readGoalStateObjective);

    // 【補足】複数の goal_state 行があれば最後の行の値を返す。
    it('reads the field from the last matching line', () => {
      const text = [create('first'), create('second')].join('\n');
      expect(scan(text, true)).toEqual(hit('second'));
    });

    // 【補足】最後の行（クリア）に objective が無ければ、古い行の値ではなく「一致したが値なし」を返す。
    it('reports a matched line that omits the field, rather than an older value', () => {
      expect(scan([create('first'), clear].join('\n'), true)).toEqual(hit());
    });

    it('reports no match when no line carries the marker', () => {
      expect(scan('{"type":"user","message":"hi"}', true)).toEqual(MISS);
    });

    // 【補足】途中で切れたレコードの後ろに完全なレコードが続いて連結されている場合、後ろの完全なレコード（clear）を使う。
    it('uses a complete suffix record after an earlier torn record', () => {
      const torn = '{"type":"system","subtype":"note","text":"torn';
      expect(scan(`${create('old')}${torn}${clear}`, true)).toEqual(hit());
    });

    // 【補足】レコード判定関数を渡した場合、入れ子のマーカーを含む assistant 行は採用しない。
    it('rejects a nested marker when the containing record does not match', () => {
      expect(scan(nestedMarkerLine, true, isGoalStateRecord)).toEqual(MISS);
    });

    // 【補足】入れ子のマーカーの直後で切れた行（外側のレコードが閉じていない）でも、採用しない。
    it('rejects a nested marker at the end of a torn containing record', () => {
      const torn = tornAfterNested(nestedMarkerLine);
      expect(scan(torn, true, isGoalStateRecord)).toEqual(MISS);
    });

    // 【補足】途中で切れた行の配列要素に goal 形のオブジェクトがあっても、その値（injected）を読まない。
    // hit()（値なし）になるのは、行としてはマーカーに一致するが、信頼できる値は無いため。
    it('does not read a goal-shaped array element from a torn containing record', () => {
      const containing = JSON.stringify({
        type: 'assistant',
        parts: [nestedGoal],
      });
      expect(scanRead(tornAfterNested(containing))).toEqual(hit());
    });

    // 【補足】配列の 2 番目以降（カンマの後ろ）にある場合も同様に読まない。
    it('does not read a comma-positioned goal-shaped array element from a torn record', () => {
      const containing = JSON.stringify({
        type: 'assistant',
        parts: [{ type: 'text', text: 'before' }, nestedGoal],
      });
      expect(scanRead(tornAfterNested(containing))).toEqual(hit());
    });

    // 【補足】改行なしで 2 つの Goal レコードが連結された行（glued line）では、後ろ（新しい方）の値を使う。
    it('uses the newest value-returning Goal record on a glued line', () => {
      expect(scanRead(`${create('old')}${create('real')}`)).toEqual(
        hit('real'),
      );
    });

    // 【補足】連結行の後ろ側が却下される入れ子マーカーの場合は、その前にある本物の Goal レコードの値を採用する。
    it('re-attributes a rejected nested marker to an earlier glued Goal record', () => {
      expect(scanRead(`${create('real')}${nestedMarkerLine}`)).toEqual(
        hit('real'),
      );
    });

    // 【補足】最新のマーカー（clear）がどのレコードに属するか判断できない（直前が壊れている）場合、
    // 古い値（old）を復活させるより「値なし」を返す方が安全。
    it('does not recover an older value when the newest marker cannot be attributed', () => {
      const torn = '{"type":"system","subtype":"note","systemPayload":';
      expect(scanRead(`${create('old')}${torn}${clear}`)).toEqual(hit());
    });

    // 【補足】改行で区切られた別の行であれば、却下された行を飛ばしてより古い一致行（real）まで遡ってよい。
    it('continues past a rejected marker to an older matching record', () => {
      const text = [create('real'), nestedMarkerLine].join('\n');
      expect(scan(text, true, isGoalStateRecord)).toEqual(hit('real'));
    });

    // 【補足】第 4 引数（先頭が行境界か）を省略すると、テキスト先頭の行は途中から始まっている前提で無視する。
    it('ignores a leading partial line unless told the text starts on a boundary', () => {
      // A tail-window read starts mid-record: the marker is in view but the
      // fields that precede it are not.
      // （訳）末尾ウィンドウの読み取りはレコードの途中から始まる。マーカーは見えているが、その前にあるフィールドは見えていない。
      const partial = `"goal":{"objective":"cut off"}}}\n${create('whole')}`;
      expect(scan(`{"subtype":"goal_state","x":${partial}`)).toEqual(
        hit('whole'),
      );
      expect(scan('{"snapshot":{}},"subtype":"goal_state"}\n')).toEqual(MISS);
    });
  });

  // 【補足】ファイルから goal_state の最新行を読む readLastMatchingLineFieldSync のテスト（実ファイルを使用）。
  // 結果が見つからないときは理由（reason）を返す:
  // - 'absent': ファイル全体を見たがレコードが無い / 'out-of-window': 末尾 64KB に無く、届かない範囲にあるかもしれない
  // - 'unreadable': ファイルを読めなかった
  // タイトルと違い先頭ウィンドウへのフォールバックはしない（先頭にある古い Goal はクリア済みかもしれないため）。
  describe('readLastMatchingLineFieldSync', () => {
    const files = useTmpFiles('sst-lastline-');
    const writeLines = (name: string, lines: string[]) =>
      files(name, lines.join('\n') + '\n');
    const readGoal = (p: string) =>
      readLastMatchingLineFieldSync(p, GOAL, 'objective');
    const miss = (reason: string) => ({ matched: false, reason });
    const clear =
      '{"type":"system","subtype":"goal_state","systemPayload":{"snapshot":{"goal":null}}}';
    const truncated =
      '{"type":"system","subtype":"goal_state","objective":"partial';
    // 【補足】約 bytes バイト分のユーザー行（各 100 バイト程度）を作る埋め草。
    const filler = (bytes: number) =>
      Array.from(
        { length: Math.ceil(bytes / 100) },
        (_, i) => `{"type":"user","message":"${'x'.repeat(80)}-${i}"}`,
      ).join('\n');
    // Makes the first size-probing fstat report `initialSize`. Where
    // O_NOFOLLOW is unavailable (Windows), opening the file performs one extra
    // fstat for the symlink identity check before any tail read; that fstat is
    // not a size probe and must not consume the stale-size injection.
    //
    // 日本語
    // サイズを調べる最初の fstat が `initialSize` を報告するようにする。O_NOFOLLOW が使えない環境（Windows）では、
    // ファイルを開くときに末尾読み取りより前にシンボリックリンクの同一性チェック用の fstat が 1 回余分に行われる。
    // その fstat はサイズの調査ではないので、古いサイズを注入する対象として消費してはいけない。
    // 【補足】「stat した時点より実際のファイルが大きい」＝読み取り中にファイルが伸びた状況を再現するための仕掛け。
    function staleFirstSize(initialSize: number) {
      const originalFstatSync = fs.fstatSync;
      const oNofollow: number | undefined = fs.constants?.O_NOFOLLOW;
      const identityFstats = oNofollow === undefined ? 1 : 0;
      let fstatCalls = 0;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((
        ...args: Parameters<typeof fs.fstatSync>
      ) => {
        const stats = originalFstatSync(...args);
        if (fstatCalls++ === identityFstats) stats.size = initialSize;
        return stats;
      }) as typeof fs.fstatSync);
    }

    // 【補足】goal_state が 1 行だけならその objective を返す。
    it('returns the objective of the only goal record', () => {
      const p = writeLines('small.jsonl', [create('Ship it')]);
      expect(readGoal(p)).toEqual(hit('Ship it'));
    });

    // 【補足】後からクリアされた目標を、前の行から復活させないこと。
    it('does not resurrect a cleared objective from an earlier record', () => {
      const p = writeLines('cleared.jsonl', [
        create('Write the release notes'),
        clear,
      ]);
      expect(readGoal(p)).toEqual(hit());
    });

    // 【補足】1 つの物理行に連結された 2 レコードでは、新しい方（clear）を採用する。
    it('uses the newest goal record on a glued physical line', () => {
      const p = writeLines('glued.jsonl', [
        `${create('Write the release notes')}${clear}`,
      ]);
      expect(readGoal(p)).toEqual(hit());
    });

    // 【補足】途中で切れた goal レコードの後ろに連結された clear も認識する。
    it('recovers a clear glued after a torn goal record', () => {
      const p = writeLines('torn-glued.jsonl', [`${truncated}${clear}`]);
      expect(readGoal(p)).toEqual(hit());
    });

    // 【補足】クラッシュで途中まで書かれた最後の行は無視し、その前の完全な行を使う。
    it('skips a crash-truncated objective record', () => {
      const p = writeLines('truncated.jsonl', [create('Ship it'), truncated]);
      expect(readGoal(p)).toEqual(hit('Ship it'));
    });

    // 【補足】clear の後ろに途中切れの行があっても、clear が有効なまま（目標は復活しない）。
    it('keeps a clear authoritative before a crash-truncated record', () => {
      const p = writeLines('cleared-then-truncated.jsonl', [
        create('Ship it'),
        clear,
        truncated,
      ]);
      expect(readGoal(p)).toEqual(hit());
    });

    // 【補足】長いトランスクリプトでも clear が末尾ウィンドウ内にあれば正しく読める。
    it('reads the clear record when it sits at EOF of a long transcript', () => {
      const p = writeLines('long-cleared.jsonl', [
        create('Write the migration guide'),
        filler(LITE_READ_BUF_SIZE * 3),
        clear,
      ]);
      expect(readGoal(p)).toEqual(hit());
    });

    it('does not fall back to the head window when the goal record is out of reach', () => {
      // The clear record fell out of the tail window along with the create
      // record. A head-window hit would resurrect the long-cleared objective.
      // （訳）clear レコードは create レコードと一緒に末尾ウィンドウの外に押し出された。ここで先頭ウィンドウに
      // 当たったとすると、とっくにクリアされた目標を復活させてしまう。
      // 【補足】そのため値は返さず、'out-of-window'（届かない）を理由として返す。
      const p = writeLines('out-of-reach.jsonl', [
        create('Write the migration guide'),
        clear,
        filler(LITE_READ_BUF_SIZE * 3),
      ]);
      expect(readGoal(p)).toEqual(miss('out-of-window'));
    });

    // 【補足】goal 行が無い小さなファイルは 'absent'（ファイル全体を見たうえで存在しない）。
    it('reports an absent record for a file with no goal line', () => {
      const p = writeLines('none.jsonl', ['{"type":"user","message":"hi"}']);
      expect(readGoal(p)).toEqual(miss('absent'));
    });

    // 【補足】最初の stat ではファイルが小さく見え（legacy 行だけ）、読み取り時には clear が追記済みという状況。
    // 伸びた分を再読み込みして clear を拾えることを確認する。
    it('re-reads a clear appended during the first tail read', () => {
      const legacy = '{"type":"system","subtype":"slash_command"}';
      const p = writeLines('grows-with-clear.jsonl', [legacy, clear]);
      staleFirstSize(Buffer.byteLength(`${legacy}\n`));
      expect(readGoal(p)).toEqual(hit());
    });

    // 【補足】stat 時は 60KB だったが読み取り時に 66KB へ伸びた場合。伸びた量が 64KB 以内なので、
    // 再読み込みでファイル全体を見たことになり、'out-of-window' ではなく 'absent' と判断できる。
    it('reports absent when contiguous growth crosses the tail threshold', () => {
      const initial = `${'x'.repeat(60 * 1024 - 1)}\n`;
      const p = files(
        'grows-past-window.jsonl',
        initial + 'y'.repeat(6 * 1024),
      );
      staleFirstSize(Buffer.byteLength(initial));
      expect(readGoal(p)).toEqual(miss('absent'));
    });

    // 【補足】存在しないファイルは 'unreadable'（'absent' と区別することで、呼び出し元が「無い」と「読めない」を分けられる）。
    it('reports an unreadable file rather than an absent record', () => {
      expect(readGoal(files('nope.jsonl'))).toEqual(miss('unreadable'));
    });

    it('treats an empty file as an absent record', () => {
      expect(readGoal(files('empty.jsonl', ''))).toEqual(miss('absent'));
    });
  });

  // 【補足】タイトル（customTitle）を読む readLastJsonStringFieldSync のテスト。
  // 末尾ウィンドウを先に調べ、無ければ先頭ウィンドウを調べる。タイトルは古くなっても「間違い」ではないため、
  // Goal と違って先頭へのフォールバックが許される。scratch は呼び出し元が使い回すバッファ（任意）。
  describe('readLastJsonStringFieldSync', () => {
    const files = useTmpFiles('sst-readlast-');
    const readTitle = (p: string, ...scratch: [Buffer?]) =>
      readLastJsonStringFieldSync(p, 'customTitle', 'custom_title', ...scratch);

    it('returns undefined for a missing file', () => {
      expect(readTitle(files('does-not-exist.jsonl'))).toBeUndefined();
    });

    it('returns undefined for an empty file', () => {
      expect(readTitle(files('empty.jsonl', ''))).toBeUndefined();
    });

    it('returns the only match for a small file', () => {
      const p = files('small.jsonl', `{"type":"user"}\n${rec('only')}\n`);
      expect(readTitle(p)).toBe('only');
    });

    it('returns the last match when the tail contains the field', () => {
      const p = files('tail-hit.jsonl', `${rec('old')}\n${rec('new')}\n`);
      expect(readTitle(p)).toBe('new');
    });

    it('falls back to head window when tail has no match', () => {
      // Tail-first + head-fallback: the title record sits in the first 64KB
      // but filler pushes it out of the last 64KB. The head scan resolves it
      // without touching the middle of the file (bounded I/O). Modern sessions
      // don't reach this branch — the ChatRecordingService re-anchor invariant
      // keeps the title in the tail; this is the legacy safety net.
      //
      // 日本語
      // 末尾優先 + 先頭フォールバック: タイトルレコードは最初の 64KB にあるが、埋め草によって最後の 64KB からは
      // 押し出されている。先頭の走査で、ファイルの中央部分に触れずに（I/O に上限を設けたまま）解決できる。
      // 最近のセッションはこの分岐に到達しない —— ChatRecordingService がタイトルを再追記して末尾に保つ
      // 不変条件（re-anchor invariant）があるため。これは旧形式のための安全網である。
      const filler = userMsg(256);
      // ~4x the tail window, guaranteed to push the title line out of tail.
      // （訳）末尾ウィンドウのおよそ 4 倍。タイトル行を確実に末尾から押し出す。
      const fillerCount = Math.ceil((LITE_READ_BUF_SIZE * 4) / filler.length);
      const content =
        rec('in-head-window') +
        '\n' +
        Array.from({ length: fillerCount }, () => filler).join('\n') +
        '\n';

      const p = files('head-fallback.jsonl', content);
      expect(fs.statSync(p).size).toBeGreaterThan(LITE_READ_BUF_SIZE * 3);
      expect(readTitle(p)).toBe('in-head-window');
    });

    it('returns undefined when title is buried beyond both head and tail windows', () => {
      // Anti-test for the previous Phase-2 full-file scan: a title stranded in
      // the middle of a >2x tail-window file is intentionally NOT found.
      // Listing latency is bounded to 2 x LITE_READ_BUF_SIZE per file, at the
      // cost of legacy sessions whose writer never re-anchored the title;
      // callers downgrade to firstPrompt.
      //
      // 日本語
      // 以前の Phase-2（ファイル全体の走査）に対する逆テスト: 末尾ウィンドウの 2 倍を超えるファイルの中央に
      // 取り残されたタイトルは、意図的に見つけない。一覧表示の遅延はファイルあたり 2 × LITE_READ_BUF_SIZE に
      // 抑えられる。その代償として、書き込み側がタイトルを再追記していなかった旧セッションは見つけられないが、
      // 呼び出し元は firstPrompt（最初のプロンプト）の表示に格下げする。
      const p = files('buried.jsonl', buried(rec('buried-out-of-reach')));
      expect(readTitle(p)).toBeUndefined();
    });

    // 【補足】ユーザー行に customTitle キーがあっても、custom_title マーカーが無いので無視される。
    it('respects the lineContains filter when scanning', () => {
      const p = files(
        'filter.jsonl',
        `{"type":"user","customTitle":"spoofed-in-user-content"}\n${rec('legit')}\n`,
      );
      expect(readTitle(p)).toBe('legit');
    });

    it('returns undefined when neither head nor tail contains the field', () => {
      // Legacy "no title anywhere": a long stream of user records with no
      // metadata. Both windows scan in vain; we return undefined cheaply
      // instead of paying for a full-file scan.
      //
      // 日本語
      // 旧形式の「どこにもタイトルが無い」ケース: メタデータの無いユーザーレコードが長く続く。両方のウィンドウを
      // 走査しても見つからず、ファイル全体の走査にコストを払わずに、安価に undefined を返す。
      const line = userMsg(512);
      const lineCount = Math.ceil((LITE_READ_BUF_SIZE * 3) / line.length);
      const content =
        Array.from({ length: lineCount }, () => line).join('\n') + '\n';
      expect(readTitle(files('no-title.jsonl', content))).toBeUndefined();
    });

    // 【補足】最終行に改行が無くても読めること。
    it('handles a final line without a trailing newline', () => {
      const p = files(
        'no-trailing-newline.jsonl',
        `{"type":"user"}\n${rec('last')}`,
      );
      expect(readTitle(p)).toBe('last');
    });

    it('does not pick up a customTitle from a partial trailing line in the head window', () => {
      // The fixed 64KB head buffer can end mid-record. Untrimmed, the
      // extractor would take a partial line whose `customTitle` value closes
      // within the buffer as the latest match, returning a value from a record
      // we never saw end. The fix drops everything past the final newline, so
      // only complete lines vote. Layout: line1 is a complete custom_title
      // record; line2 shows `"customTitle":"phantom"` and the marker in the
      // head window but its `\n` lies past it; the tail filler pushes the file
      // past 2x LITE_READ_BUF_SIZE so head fallback runs (tail has no match).
      //
      // 日本語
      // 固定 64KB の先頭バッファはレコードの途中で終わることがある。切り詰めずにおくと、抽出処理は
      // `customTitle` の値がバッファ内で閉じている途中の行を最新の一致として採用し、終わりを確認していない
      // レコードの値を返してしまう。修正では最後の改行より後ろをすべて捨て、完全な行だけが判定に加わるようにした。
      // 配置: line1 は完全な custom_title レコード。line2 は `"customTitle":"phantom"` とマーカーが先頭ウィンドウ内に
      // 見えるが、その `\n` はウィンドウの外にある。末尾の埋め草でファイルを 2 × LITE_READ_BUF_SIZE 超にして、
      // 先頭フォールバックが走るようにする（末尾には一致が無い）。
      const line1 =
        '{"type":"system","subtype":"custom_title","customTitle":"complete"}\n';
      const line2 =
        '{"type":"system","subtype":"custom_title","customTitle":"phantom","filler":"' +
        'x'.repeat(LITE_READ_BUF_SIZE + 8 * 1024) +
        '"}\n';
      const tailFiller = userMsg(LITE_READ_BUF_SIZE + 4 * 1024, 'a') + '\n';
      const p = files('partial-line-head.jsonl', line1 + line2 + tailFiller);
      // Without the fix, "phantom" would win by being later in the buffer.
      // （訳）修正が無ければ、バッファ内でより後ろにある "phantom" が採用されてしまう。
      expect(readTitle(p)).toBe('complete');
    });

    it('reuses a caller-provided scratch buffer across tail and head reads', () => {
      // Buffer-pool plumbing (listSessions passes a scratch buffer per page):
      // results must match the no-buffer path, and one buffer backing tail
      // and head reads on files of different sizes must not leak bytes
      // between reads — bytesRead bounds the decode, never buffer capacity.
      //
      // 日本語
      // バッファプールの配線（listSessions はページごとに作業用バッファを渡す）: 結果はバッファ無しの経路と
      // 一致しなければならない。また 1 つのバッファでサイズの違うファイルの末尾・先頭読み取りを賄うとき、
      // 読み取り間でバイトが漏れてはいけない —— デコード範囲はバッファ容量ではなく bytesRead で決まる。
      const big = files('big.jsonl', `${rec('big-file')}\n`);
      const small = files('small.jsonl', `${rec('x')}\n`);
      const scratch = Buffer.alloc(LITE_READ_BUF_SIZE);
      // Sentinel fill: a decode reading past `bytesRead` corrupts the result.
      // （訳）番兵（sentinel）値で埋める: `bytesRead` を超えて読むデコードがあれば結果が壊れる（＝バグを検出できる）。
      scratch.fill(0x55);

      expect(readTitle(big, scratch)).toBe('big-file');
      expect(readTitle(small, scratch)).toBe('x');
    });

    // 【補足】末尾に一致が無かった最初の読み取り中に新しいタイトルが追記された場合、最新の末尾を 1 回だけ読み直して拾う。
    it('re-reads the latest tail once when the file grows during a tail miss', () => {
      const p = files(
        'grows-during-tail-miss.jsonl',
        `${rec('old')}\n${'x'.repeat(LITE_READ_BUF_SIZE + 16 * 1024)}\n`,
      );
      appendOnFirstRead(p, `${rec('new')}\n`);
      expect(readTitle(p)).toBe('new');
    });
  });

  // 【補足】主フィールド（customTitle）と従フィールド（titleSource: 'auto' か 'manual' か）を
  // 「同じ行から」まとめて読む extractLastJsonStringFields のテスト。
  // 別々に走査すると、新しいタイトルに古い行の titleSource が組み合わさる不整合が起きるため、1 回の走査で読む。
  describe('extractLastJsonStringFields', () => {
    const fields = (text: string) =>
      extractLastJsonStringFields(
        text,
        'customTitle',
        ['titleSource'],
        'custom_title',
      );

    // 【補足】主フィールドが無ければ全キーが undefined。
    it('returns undefined for every key when primary is absent', () => {
      expect(fields('{"type":"user","message":"hi"}')).toEqual(pair());
    });

    it('extracts secondary field from the same line as the primary', () => {
      expect(fields(`${rec('A', 'auto')}\n`)).toEqual(pair('A', 'auto'));
    });

    it('extracts fields with same-line whitespace around colons', () => {
      const text =
        '{"subtype":"custom_title","customTitle" : "A","titleSource"\t:\t"auto"}\n';
      expect(fields(text)).toEqual(pair('A', 'auto'));
    });

    it('when primary appears on multiple lines, picks the latest and its own secondary', () => {
      const text = `${rec('A', 'manual')}\n${rec('B', 'auto')}\n`;
      expect(fields(text)).toEqual(pair('B', 'auto'));
    });

    // 【補足】旧形式のレコード（titleSource 無し）が最新なら、titleSource は undefined。
    it('returns secondary=undefined when the winning line lacks it (legacy record)', () => {
      expect(fields(`${rec('legacy')}\n`)).toEqual(pair('legacy'));
    });

    it('never lets titleSource from an OLDER line leak into a NEWER primary match', () => {
      // Older record has both fields; newer record (wins) has only customTitle.
      // Two separate scans would leak titleSource from the older line — the
      // single-pass contract forbids this.
      //
      // 日本語
      // 古いレコードは両フィールドを持ち、新しい（採用される）レコードは customTitle だけを持つ。
      // 2 回別々に走査すると古い行の titleSource が漏れてしまう —— 1 回の走査という契約がそれを禁じている。
      const text = `${rec('old', 'auto')}\n${rec('new')}\n`;
      expect(fields(text)).toEqual(pair('new'));
    });

    it('respects lineContains — matches on non-tagged lines are ignored', () => {
      // A user message contains a customTitle substring, but the line lacks
      // "custom_title" so it's filtered out.
      // （訳）ユーザーメッセージに customTitle という部分文字列が含まれるが、その行には "custom_title" が無いので除外される。
      const text = `{"type":"user","message":"I want customTitle: \\"fake\\""}\n${rec('real', 'manual')}\n`;
      expect(fields(text)).toEqual(pair('real', 'manual'));
    });

    it('rejects a crash-truncated trailing record with no closing quote', () => {
      // A naive implementation would pick the truncated partial write as
      // "latest" and return titleSource=undefined (its source never got
      // written). We require both fields from the last VALID record.
      //
      // 日本語
      // 素朴な実装だと、途中まで書かれた切り詰められたレコードを「最新」として採用し、titleSource=undefined を
      // 返してしまう（その source は書き込まれる前にクラッシュした）。最後の「有効な」レコードから両フィールドを取る必要がある。
      const text = `${rec('A', 'auto')}\n{"subtype":"custom_title","customTitle":"B`;
      expect(fields(text)).toEqual(pair('A', 'auto'));
    });

    // 【補足】値の末尾が `\` で切れ、次の行の titleSource が同じレコードの値と誤認されないこと。
    it('rejects a truncated record with a dangling escape before newline', () => {
      const text =
        `${rec('A', 'auto')}\n` +
        '{"subtype":"custom_title","customTitle":"B\\\n{"type":"assistant","titleSource":"manual"}';
      expect(fields(text)).toEqual(pair('A', 'auto'));
    });

    it('handles escaped quotes inside the primary value', () => {
      expect(fields(`${rec('He said \\"hi\\"', 'manual')}\n`)).toEqual(
        pair('He said "hi"', 'manual'),
      );
    });
  });

  // 【補足】ファイル版の複数フィールド読み取り readLastJsonStringFieldsSync のテスト。
  // 単一フィールド版と同じく末尾 → 先頭の順に調べ、主・従フィールドを同じ行から読む。
  describe('readLastJsonStringFieldsSync', () => {
    const files = useTmpFiles('sst-readfields-');
    const readPair = (p: string, ...scratch: [Buffer?]) =>
      readLastJsonStringFieldsSync(
        p,
        'customTitle',
        ['titleSource'],
        'custom_title',
        ...scratch,
      );
    // A title pair at the start, pushed out of the tail by a big user record.
    // （訳）先頭にタイトルのペアを置き、大きなユーザーレコードで末尾ウィンドウから押し出したファイル内容。
    const headOnly = (title: string, ch: string) =>
      `${rec(title, 'auto')}\n${userMsg(LITE_READ_BUF_SIZE, ch)}\n`;

    it('returns all-undefined for a missing file', () => {
      expect(readPair(files('nope.jsonl'))).toEqual(pair());
    });

    it('returns the atomic pair when tail contains the match', () => {
      const p = files('tail.jsonl', `${rec('A', 'auto')}\n`);
      expect(readPair(p)).toEqual(pair('A', 'auto'));
    });

    it('falls through to head window when tail has no match and finds the pair', () => {
      // The head window catches the pair atomically — both fields come from
      // the same line, the whole point of the multi-field variant.
      // （訳）先頭ウィンドウがペアをまとめて捕まえる —— 両フィールドが同じ行から来ることこそ、複数フィールド版の要点。
      const p = files('head-fallback.jsonl', headOnly('X', 'x'));
      expect(readPair(p)).toEqual(pair('X', 'auto'));
    });

    it('returns all-undefined when the pair is buried beyond both head and tail windows', () => {
      // Anti-test mirroring the single-field variant: only the head and tail
      // windows are scanned, so a record stranded in the middle of a >2x
      // window file is not found and every field keeps the empty shape.
      //
      // 日本語
      // 単一フィールド版と対になる逆テスト: 先頭と末尾のウィンドウだけを走査するので、ウィンドウの 2 倍を超える
      // ファイルの中央に取り残されたレコードは見つからず、どのフィールドも空の形のままになる。
      const p = files('buried-pair.jsonl', buried(rec('buried', 'auto')));
      expect(readPair(p)).toEqual(pair());
    });

    // 【補足】途中切れの最終レコード（B）ではなく、その前の完全なレコード（A, auto）を返す。
    it('does not let a truncated trailing partial record win', () => {
      const p = files(
        'truncated.jsonl',
        `${rec('A', 'auto')}\n{"subtype":"custom_title","customTitle":"B`,
      );
      expect(readPair(p)).toEqual(pair('A', 'auto'));
    });

    it('reuses a caller-provided scratch buffer across tail and head reads', () => {
      // Mirror of the single-field pool test: one buffer runs tail-then-head,
      // so a decode ignoring `bytesRead` would see sentinel bytes left from
      // the previous (larger) read and corrupt a field. Drive a tail hit, then
      // a head fallback on a smaller file, sharing the buffer.
      //
      // 日本語
      // 単一フィールド版のプールのテストの対: 1 つのバッファで末尾 → 先頭の順に読むので、`bytesRead` を無視する
      // デコードがあれば、前回の（大きな）読み取りの番兵バイトが見えてフィールドが壊れる。末尾での一致と、
      // より小さなファイルでの先頭フォールバックを、バッファを共有して実行する。
      const tailHit = files('tail-pair.jsonl', `${rec('big', 'manual')}\n`);
      const headFallback = files('head-pair.jsonl', headOnly('x', 'y'));
      const scratch = Buffer.alloc(LITE_READ_BUF_SIZE);
      scratch.fill(0x55);

      expect(readPair(tailHit, scratch)).toEqual(pair('big', 'manual'));
      expect(readPair(headFallback, scratch)).toEqual(pair('x', 'auto'));
    });

    // 【補足】末尾に一致が無い読み取り中にファイルが伸びた場合、最新の末尾を 1 回読み直し、新しいペアを返す。
    it('re-reads the latest tail once when the file grows during a tail miss', () => {
      const p = files(
        'grows-during-tail-miss-pair.jsonl',
        `${rec('old', 'manual')}\n${'x'.repeat(LITE_READ_BUF_SIZE + 16 * 1024)}\n`,
      );
      appendOnFirstRead(p, `${rec('new', 'auto')}\n`);
      expect(readPair(p)).toEqual(pair('new', 'auto'));
    });
  });
});

describe('sessionStorageUtils when O_NOFOLLOW is unavailable (Windows flag set)', () => {
  // Windows has no O_NOFOLLOW; the constant is `undefined` there and flag
  // expressions like `(O_RDONLY | (O_NOFOLLOW ?? 0))` silently collapse to a
  // plain open that follows symlinks (#8227). Stub the constant away to run
  // that exact path on Linux CI and pin the compensating refusal.
  //
  // 日本語
  // Windows には O_NOFOLLOW が無い。その環境では定数が `undefined` になり、`(O_RDONLY | (O_NOFOLLOW ?? 0))`
  // のようなフラグ式は黙ってシンボリックリンクを辿る普通の open になってしまう（#8227）。定数をスタブで消して、
  // その経路を Linux の CI で実行し、それを補う拒否処理（シンボリックリンクなら読まない）を固定する。
  // 【補足】シンボリックリンクの作成に権限が必要な Windows 実機では、このテスト自体をスキップする（it.skip）。
  const itNoSymlink = process.platform === 'win32' ? it.skip : it;

  // Imports sessionStorageUtils afresh with the stub, then runs `check` on a
  // session.jsonl symlinked to a secret.jsonl holding `secret`.
  //
  // 日本語
  // スタブを適用した状態で sessionStorageUtils を新たに import し、secret.jsonl（`secret` を保持）への
  // シンボリックリンクである session.jsonl に対して `check` を実行する。
  // 【補足】攻撃シナリオ: セッションファイルの位置に他ファイルへのリンクを置かれると、本来読めない内容が
  // セッション一覧のタイトルとして表示（漏えい）されうる。それを防げているかを確認する。
  async function withSymlinkedSession(
    prefix: string,
    secret: string,
    check: (
      mod: typeof import('./sessionStorageUtils.js'),
      sessionPath: string,
    ) => void,
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      // sessionStorageUtils uses a DEFAULT import of node:fs, so the
      // `default` property must carry the stubbed constants too.
      // （訳）sessionStorageUtils は node:fs を default import で使っているので、`default` プロパティにも
      // スタブ済みの定数を持たせる必要がある。
      const modified = {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
      };
      return { ...modified, default: modified };
    });

    // 【補足】vi.doMock は巻き上げられないので、この後の動的 import（await import(...)）にだけ効く。
    // finally でモック解除とモジュールキャッシュの破棄を行い、他のテストに影響を残さない。
    try {
      const secretPath = path.join(dir, 'secret.jsonl');
      const sessionPath = path.join(dir, 'session.jsonl');
      fs.writeFileSync(secretPath, secret);
      fs.symlinkSync(secretPath, sessionPath);
      check(await import('./sessionStorageUtils.js'), sessionPath);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 【補足】単一フィールド版: シンボリックリンク経由ではタイトルを読まず undefined を返す。
  itNoSymlink(
    'does not read session metadata through a symlinked session file',
    () =>
      withSymlinkedSession(
        'session-storage-nofollow-',
        `${rec('leaked-secret')}\n`,
        (mod, sessionPath) =>
          expect(
            mod.readLastJsonStringFieldSync(
              sessionPath,
              'customTitle',
              'custom_title',
            ),
          ).toBeUndefined(),
      ),
  );

  itNoSymlink(
    'does not read session metadata through a symlinked session file (multi-field)',
    // Mirror for the plural variant, rerouted through the same helper in the
    // same pass: a symlink planted over the session file must not leak
    // customTitle / titleSource through readLastJsonStringFieldsSync either.
    // （訳）複数形の版の対になるテスト。同じ変更で同じヘルパーを通すようにしたもの: セッションファイルに
    // 置かれたシンボリックリンクが、readLastJsonStringFieldsSync 経由でも customTitle / titleSource を漏らしてはならない。
    () =>
      withSymlinkedSession(
        'session-storage-nofollow-fields-',
        `${rec('leaked-secret', 'auto')}\n`,
        (mod, sessionPath) =>
          expect(
            mod.readLastJsonStringFieldsSync(
              sessionPath,
              'customTitle',
              ['titleSource'],
              'custom_title',
            ),
          ).toEqual(pair()),
      ),
  );
});

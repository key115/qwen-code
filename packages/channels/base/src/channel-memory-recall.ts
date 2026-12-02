// 【補足】このファイルの役割: 保存済みのチャネルメモリ（ChannelMemoryEntry）の中から、受信メッセージに
// 関連しそうなものを軽量なルールで選び出す（ベクトル検索や LLM は使わない）。選ばれたエントリは
// プロンプトに添えてエージェントに渡される（＝ RAG の簡易版のような想起（recall）処理）。
// 呼び出し元: packages/channels/base/src/ChannelBase.ts の selectRelevantChannelMemory()。
// ChannelBase はメモリのリビジョンごとに createChannelMemoryRecallIndex() の結果をキャッシュし、
// メッセージごとに selectRelevantChannelMemoryFromIndex() を呼ぶ。
// コンテキストウィンドウを圧迫しないよう、件数（最大 3 件）と合計文字数（1200 コードポイント）に上限がある。
import { PROMPT_UNSAFE_INVISIBLES } from './sanitize.js';
import type { ChannelMemoryEntry } from './types.js';

// 【補足】想起の上限: 最大件数、合計コードポイント数、および「語が一致しなくても添える」短いエントリの最大長。
export const CHANNEL_MEMORY_RECALL_MAX_ENTRIES = 3;
export const CHANNEL_MEMORY_RECALL_MAX_CODE_POINTS = 1_200;
export const CHANNEL_MEMORY_RECALL_FALLBACK_CODE_POINTS = 120;

const CHANNEL_MEMORY_RECALL_TRUNCATION_SUFFIX = ' [truncated]';

// 【補足】同じ文字種が連続する部分（run）を抽出する正規表現。ラテン文字、数字、漢字、ひらがな、
// カタカナ、ハングルの連続をそれぞれ 1 つの run として取り出す。`\p{...}` は Unicode プロパティエスケープ。
const TERM_RUN_PATTERN =
  /\p{Script=Latin}+|\p{Decimal_Number}+|\p{Script_Extensions=Han}+|\p{Script_Extensions=Hiragana}+|\p{Script_Extensions=Katakana}+|\p{Script_Extensions=Hangul}+/gu;

// 【補足】インデックス済みの候補: 元エントリ、元の並び順（同点時の順位付けに使う）、抽出済みの語集合、
// 正規化後の長さ（コードポイント数）。メッセージごとに語抽出をやり直さないために事前計算しておく。
type IndexedCandidate = {
  entry: ChannelMemoryEntry;
  index: number;
  entryTerms: Set<string>;
  normalizedLength: number;
};

// 【補足】`&` は交差型（intersection type）。IndexedCandidate の全フィールドに score を加えた型
// （Java の継承に近いが、構造的に型を合成する）。
type Candidate = IndexedCandidate & {
  score: number;
};

export interface ChannelMemoryRecallIndex {
  readonly candidates: readonly IndexedCandidate[];
}

// 【補足】照合前の正規化: NFKC（全角英数→半角などの互換文字の統一）、小文字化、危険な不可視文字を空白に置換。
function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(PROMPT_UNSAFE_INVISIBLES, ' ');
}

// 【補足】正規化済みテキストから照合用の「語」集合を作る。
//   - ラテン文字・数字: 2 文字以上の連続をそのまま 1 語（例: `latin:deploy`, `number:2026`）。
//   - 漢字・かな・ハングル: 単語境界（空白）が無いので、隣接 2 文字の組（bigram）を語とする
//     （例:「部署手順」→ `han:部署`, `han:署手`, `han:手順`）。
// 文字種ごとに `latin:` などの名前空間を前置し、異なる文字種の語が偶然一致しないようにしている。
function terms(normalized: string): Set<string> {
  const result = new Set<string>();

  for (const match of normalized.matchAll(TERM_RUN_PATTERN)) {
    const run = Array.from(match[0]);
    const first = run[0];
    if (!first) continue;

    if (/\p{Script=Latin}/u.test(first)) {
      if (run.length >= 2) result.add(`latin:${run.join('')}`);
      continue;
    }

    if (/\p{Decimal_Number}/u.test(first)) {
      if (run.length >= 2) result.add(`number:${run.join('')}`);
      continue;
    }

    const namespace = /\p{Script_Extensions=Han}/u.test(first)
      ? 'han'
      : /\p{Script_Extensions=Hiragana}/u.test(first)
        ? 'hiragana'
        : /\p{Script_Extensions=Katakana}/u.test(first)
          ? 'katakana'
          : 'hangul';
    for (let index = 0; index + 1 < run.length; index += 1) {
      result.add(`${namespace}:${run[index]}${run[index + 1]}`);
    }
  }

  return result;
}

// 【補足】2 つの語集合の共通要素数。これがエントリの関連度スコアになる。
function overlapSize(left: Set<string>, right: Set<string>): number {
  let score = 0;
  for (const term of left) {
    if (right.has(term)) score += 1;
  }
  return score;
}

// 【補足】単独で予算を超える長いエントリを、末尾に ' [truncated]' を付けて予算ちょうどに切り詰める。
// サロゲートペアを壊さないよう Array.from でコードポイント単位に分割してから切る。
function truncateEntryToRecallBudget(
  entry: ChannelMemoryEntry,
): ChannelMemoryEntry {
  const suffix = Array.from(CHANNEL_MEMORY_RECALL_TRUNCATION_SUFFIX);
  const text = Array.from(entry.text)
    .slice(0, CHANNEL_MEMORY_RECALL_MAX_CODE_POINTS - suffix.length)
    .concat(suffix)
    .join('');
  return { ...entry, text };
}

// 【補足】キャッシュを使わない簡易版。その場でインデックスを作って選択する
// （ChannelBase でリビジョン API が無い場合などに使われる）。
export function selectRelevantChannelMemory(
  message: string,
  entries: readonly ChannelMemoryEntry[],
): ChannelMemoryEntry[] {
  return selectRelevantChannelMemoryFromIndex(
    message,
    createChannelMemoryRecallIndex(entries),
  );
}

// 【補足】エントリ一覧から想起用インデックスを作る。`{ ...entry }` はスプレッド構文による浅いコピーで、
// 呼び出し元が後でエントリを書き換えてもキャッシュ済みインデックスが影響を受けないようにしている。
export function createChannelMemoryRecallIndex(
  entries: readonly ChannelMemoryEntry[],
): ChannelMemoryRecallIndex {
  return {
    candidates: entries.map((entry, index) => {
      const normalized = normalize(entry.text);
      return {
        entry: { ...entry },
        index,
        entryTerms: terms(normalized),
        normalizedLength: Array.from(normalized).length,
      };
    }),
  };
}

// 【補足】インデックスからメッセージに関連するエントリを選ぶ。手順:
//   1. メッセージの語集合と各候補の共通語数をスコアにする。
//   2. スコア > 0 の候補をスコア降順（同点なら元の順）に並べる（positive）。
//   3. スコア 0 でも 120 コードポイント以下の短いエントリはフォールバック候補とする
//      （短い一般的な好み設定などは常に添える価値がある、という設計【推測】）。
//   4. positive → fallback の順に、件数上限と合計文字数上限を超えない範囲で採用する。
//      上限を超えるエントリはスキップ（continue）して次を試す。ただし最初の関連エントリが
//      単独で上限を超える場合だけは、切り詰めて 1 件だけ返す（関連情報がゼロになるのを避ける）。
export function selectRelevantChannelMemoryFromIndex(
  message: string,
  recallIndex: ChannelMemoryRecallIndex,
): ChannelMemoryEntry[] {
  const messageTerms = terms(normalize(message));
  const candidates: Candidate[] = recallIndex.candidates.map((candidate) => ({
    ...candidate,
    score: overlapSize(messageTerms, candidate.entryTerms),
  }));
  const positive = candidates
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) => right.score - left.score || left.index - right.index,
    );
  const fallback = candidates.filter(
    ({ score, normalizedLength }) =>
      score === 0 &&
      normalizedLength <= CHANNEL_MEMORY_RECALL_FALLBACK_CODE_POINTS,
  );
  const selected: ChannelMemoryEntry[] = [];
  let usedCodePoints = 0;

  for (const { entry, score } of [...positive, ...fallback]) {
    if (selected.length >= CHANNEL_MEMORY_RECALL_MAX_ENTRIES) break;
    const entryCodePoints = Array.from(entry.text).length;
    if (
      usedCodePoints + entryCodePoints >
      CHANNEL_MEMORY_RECALL_MAX_CODE_POINTS
    ) {
      if (
        score > 0 &&
        selected.length === 0 &&
        entryCodePoints > CHANNEL_MEMORY_RECALL_MAX_CODE_POINTS
      ) {
        selected.push(truncateEntryToRecallBudget(entry));
        break;
      }
      continue;
    }
    selected.push(entry);
    usedCodePoints += entryCodePoints;
  }

  return selected;
}

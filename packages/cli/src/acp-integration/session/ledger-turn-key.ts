// 【補足】このファイルの役割: ACP セッションで「同じターン内の自動継続（continuation）」に付ける
// プロンプト ID のサフィックス語彙を一元管理する。
// - 生成側: Session.ts が buildContinuationPromptId() で `<base>_<suffix>_<n>` 形式の ID を作る
//   （todo の停止ガード、Stop フック、バックグラウンド結果の注入などでモデルを再度呼ぶとき）。
// - 正規化側: Session.ts が deriveLedgerTurnKey() でサフィックスを剥がし、ターン単位の台帳（ledger）キーにする。
// 両者が同じ配列から導出されるので、片方だけ変更されてずれる事故を防げる。

/**
 * Single source of truth for the ACP mid-turn continuation suffix vocabulary.
 *
 * Mid-turn automatic continuations rewrite the prompt id with one of these
 * suffixes; the ledger must keep the turn's base key so a continuation does not
 * reset the turn's consumed marks. Both the id builders in `Session.ts` and the
 * normalizer below derive from this list, so the generation and stripping sides
 * cannot drift apart. Only the ledger key is normalized — the prompt id keeps
 * its prompt identity.
 *
 * 日本語
 * ACP のターン途中継続（mid-turn continuation）で使うサフィックス語彙の唯一の定義元（single source of truth）。
 *
 * ターン途中の自動継続は、プロンプト ID をこれらのサフィックスのいずれかで書き換える。台帳（ledger）は
 * ターンの基本キーを保持し続けなければならない。そうしないと継続のたびにそのターンの「消費済み」マークが
 * リセットされてしまう。`Session.ts` の ID 生成関数と下の正規化関数はどちらもこのリストから導出されるため、
 * 生成側と除去側が食い違うことはない。正規化するのは台帳キーだけで、プロンプト ID 自体はプロンプトとしての
 * 識別性を保つ。
 *
 * 【補足】`as const` を付けると配列が readonly のタプル型になり、各要素がリテラル型として保持される。
 * これにより下の LedgerContinuationSuffix が string ではなく 4 種の文字列リテラルのユニオン型になる
 * （Java の enum に近い使い方を、配列 1 つで値と型の両方に使う TypeScript のイディオム）。
 */
export const LEDGER_CONTINUATION_SUFFIXES = [
  'todo_stop_guard',
  'stop_hook',
  'background_result',
  'mid_turn',
] as const;

// 【補足】`(typeof 配列)[number]` は「配列要素の型」を取り出す書き方。
// 結果は 'todo_stop_guard' | 'stop_hook' | 'background_result' | 'mid_turn' のユニオン型。
export type LedgerContinuationSuffix =
  (typeof LEDGER_CONTINUATION_SUFFIXES)[number];

// 【補足】末尾の `_<サフィックス>_<数字>` に一致する正規表現。例: `abc_stop_hook_2` → `abc`。
// `$` で末尾に固定しているため、ID の途中に同じ文字列があっても誤って削られない。
// 剥がすのは末尾 1 段だけである点に注意（多段に付いた場合は最後の 1 つのみ除去）。
const CONTINUATION_SUFFIX_PATTERN = new RegExp(
  `_(${LEDGER_CONTINUATION_SUFFIXES.join('|')})_\\d+$`,
);

/** Appends a continuation suffix to a base prompt id (generation side). （基本プロンプト ID に継続サフィックスを付ける（生成側）。ordinal は同一ターン内の継続回数の通し番号） */
export function buildContinuationPromptId(
  basePromptId: string,
  suffix: LedgerContinuationSuffix,
  ordinal: number,
): string {
  return `${basePromptId}_${suffix}_${ordinal}`;
}

/** Strips a trailing continuation suffix back to the base key (ledger side). （末尾の継続サフィックスを除去して基本キーに戻す（台帳側）。サフィックスが無ければそのまま返す） */
export function deriveLedgerTurnKey(promptId: string): string {
  return promptId.replace(CONTINUATION_SUFFIX_PATTERN, '');
}

/**
 * Type-level pins for the QR-login identity contract: the tab's own client id is
 * not a per-call argument on anything the channels hook publishes.
 *
 * `tsc` is the runner — this file is never imported and never executed. Three
 * layers, because no single one is sufficient:
 *
 * 1. Identity: every published surface must be exactly the narrow handler type,
 *    so re-declaring a prop or the hook's return to something wider fails here.
 * 2. Arity of the contract itself: adding an *optional* parameter leaves the
 *    object types identical to the checker, so the contract's argument counts
 *    and first arguments are pinned too. An optional member makes the inferred
 *    tuple's length `1 | 2`.
 * 3. Positive controls: real calls, so renaming a member reds the build instead
 *    of leaving the assertions comparing types that no longer describe it.
 *
 * Sampling call shapes with `@ts-expect-error` cannot do any of this: a
 * suppression keeps swallowing an unrelated error (a renamed member, an excess
 * property) and goes silent about the thing it names.
 *
 * The collectors below are deliberately not generic: an indexed access into a
 * conditionally inferred tuple stays deferred inside a generic alias, so the
 * comparison would never resolve to a concrete tuple.
 *
 * The name avoids `*.test.ts`: this package's tsconfig excludes test files from
 * typechecking, which would make these pins inert.
 *
 * 日本語
 * QR ログインの識別子契約（identity contract）を型レベルで固定（pin）する: タブ自身のクライアント ID は、
 * チャネルフックが公開するどの関数でも「呼び出しごとの引数」になっていない。
 *
 * 実行するのは `tsc` であり、このファイルは import も実行もされない。単一の層では不十分なので 3 層で確認する:
 *
 * 1. 同一性（identity）: 公開されるすべての面（フックの戻り値・props）が、狭いハンドラー型と完全に一致すること。
 *    props やフックの戻り値をより広い型に宣言し直すと、ここで型エラーになる。
 * 2. 契約そのもののアリティ（引数の数）: *省略可能な* 引数を追加しても、型チェッカーにはオブジェクト型が
 *    同一に見えてしまう。そこで契約の引数の数と第 1 引数の型も固定する。省略可能な引数があると、
 *    推論されたタプルの length は `1 | 2` になる。
 * 3. ポジティブコントロール: 実際の呼び出しを書いておく。メンバー名を変えたらビルドが赤くなり、
 *    もはや実体を表していない型同士を比較し続ける（＝検査が空振りする）事態を防ぐ。
 *
 * 型エラー抑制ディレクティブ（ts-expect-error）で呼び出し形をサンプリングする方法ではどれも実現できない: その抑制コメントは
 * 無関係なエラー（メンバー名変更や余分なプロパティ）まで飲み込み続け、本来対象としたことについては沈黙してしまう。
 *
 * 下の収集用型（collector）は意図的にジェネリクスにしていない: 条件型で推論したタプルへのインデックス
 * アクセスはジェネリックな型エイリアス内では評価が遅延されたままになり、比較が具体的なタプルに解決されないため。
 *
 * ファイル名は `*.test.ts` を避けている: このパッケージの tsconfig はテストファイルを型チェック対象から
 * 除外しており、そうすると固定が無効になってしまうため。
 * 【補足】Java で言えば「コンパイルが通ること自体がテスト」のファイル。vitest からは実行されず、
 * `npm run typecheck`（tsc）でのみ検証される。検証対象の型は ../../daemon/workspace/types.ts の
 * DaemonChannelQrLoginHandlers（start / state / cancel / release の 4 関数）。
 */
import type { useDaemonChannels } from '../../daemon/workspace/hooks/useDaemonChannels';
import type { DaemonChannelQrLoginHandlers } from '../../daemon/workspace/types';
import type { ChannelEditorDialogProps } from './ChannelEditorDialog';
import type { ChannelQrLoginProps } from './ChannelQrLogin';

// 【補足】このファイルの役割: QR ログイン用ハンドラー（DaemonChannelQrLoginHandlers）の型契約を
// tsc で検証する「型テスト」。useDaemonChannels フック・ChannelQrLogin・ChannelEditorDialog の 3 箇所が
// 同じ狭い型を公開し続けることを保証する。上の `import type` は型情報だけを読み込み、実行時の JS には残らない。

// Mutual assignability is not identity: a function with an extra optional
// parameter is assignable in both directions.
// 相互に代入可能であることは同一性ではない: 省略可能な引数が 1 つ多い関数は、どちらの方向にも代入できてしまう。
// 【補足】Identical は「2 つの型が完全一致なら true」を返す型レベル関数の定番イディオム。
// 遅延評価される条件型 `<T>() => T extends A ? 1 : 2` 同士の比較はコンパイラ内部の厳密な同一性判定に頼るため、
// 単なる extends（代入可能性）より厳しい。Assert<T extends true> は true 以外を渡すと型エラーになる。
// Args<F> は関数型 F の引数リストをタプル型として取り出す（infer は条件型内での型推論）。
type Identical<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;
type Args<F> = F extends (...args: infer A) => unknown ? A : never;

// 【補足】検証対象の 3 つの公開面: useDaemonChannels() の戻り値の qrLogin、ChannelQrLogin の actions prop、
// ChannelEditorDialog の qrLoginActions prop（省略可能なので NonNullable で undefined を除く）。
type HookQrLogin = ReturnType<typeof useDaemonChannels>['qrLogin'];
type PanelQrLogin = ChannelQrLoginProps['actions'];
type EditorQrLogin = NonNullable<ChannelEditorDialogProps['qrLoginActions']>;

export type HookIdentity = Assert<
  Identical<HookQrLogin, DaemonChannelQrLoginHandlers>
>;
export type PanelIdentity = Assert<
  Identical<PanelQrLogin, DaemonChannelQrLoginHandlers>
>;
export type EditorIdentity = Assert<
  Identical<EditorQrLogin, DaemonChannelQrLoginHandlers>
>;

// Length and first argument are compared separately because tuple labels
// (`name` vs `loginId`) are part of tuple identity and are not what this pins.
// 引数の数と第 1 引数を別々に比較するのは、タプルのラベル（`name` か `loginId` か）もタプルの同一性に含まれてしまい、
// それはここで固定したいものではないため。
// 【補足】期待値: 4 関数とも引数はちょうど 1 個（[1, 1, 1, 1]）で、その型は string。
// クライアント ID のような 2 番目の引数（省略可能でも）が足されると length が 1 | 2 になり失敗する。
type ContractLengths = [
  Args<DaemonChannelQrLoginHandlers['start']>['length'],
  Args<DaemonChannelQrLoginHandlers['state']>['length'],
  Args<DaemonChannelQrLoginHandlers['cancel']>['length'],
  Args<DaemonChannelQrLoginHandlers['release']>['length'],
];
type ContractFirsts = [
  Args<DaemonChannelQrLoginHandlers['start']>[0],
  Args<DaemonChannelQrLoginHandlers['state']>[0],
  Args<DaemonChannelQrLoginHandlers['cancel']>[0],
  Args<DaemonChannelQrLoginHandlers['release']>[0],
];

export type ContractArities = Assert<Identical<ContractLengths, [1, 1, 1, 1]>>;
export type ContractFirstArgs = Assert<
  Identical<ContractFirsts, [string, string, string, string]>
>;

// 【補足】ポジティブコントロール（上記 3 層目）。declare const は値を持たない宣言だけの変数で、
// 実行されないが型チェックは行われる。メンバー名や引数の形が変わればここがコンパイルエラーになる。
declare const hook: HookQrLogin;
declare const panel: ChannelQrLoginProps;
declare const editor: ChannelEditorDialogProps;

void hook.start('bot');
void hook.state('login-1');
void hook.cancel('login-1');
void hook.release('login-1');
void panel.actions.start('bot');
void editor.qrLoginActions?.state('login-1');

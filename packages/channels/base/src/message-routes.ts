// 【補足】このファイルの役割: チャネル設定の「メッセージルート（message routes）」照合を行う純粋関数を提供する。
// メッセージルートとは「`/review 本文` のように本文が特定の接頭辞（prefix）で始まったら、その接頭辞に
// 対応する追加指示（instructions）を付けてエージェントに渡す」仕組み。
// 主な呼び出し元: packages/channels/base/src/ChannelBase.ts の admitsMessageRoute()（副作用なしの判定）と
// applyMessageRoute()（Envelope の本文を書き換える）。index.ts から公開 API としても再エクスポートされる。
// 外部ファイル・状態には依存しないため、単体テストしやすい形になっている。

// 【補足】照合に成功したルートの情報。prefix はルート名（接頭辞）、instructions はそのルートに設定された
// 追加指示、text は接頭辞（と先頭のメンション）を取り除いた残りの本文。
export interface MatchedMessageRoute {
  prefix: string;
  instructions: string;
  text: string;
}

// 【補足】本文 text をルート表 routes（接頭辞 → 追加指示 の Map）と照合する。
// 手順:
//   1. 接頭辞の長い順にソートして試す（`/review-pr` と `/review` が両方あるとき、長い方を優先するため）。
//   2. 本文先頭に `@bot ` や Slack 形式の `<@U123> ` といったメンションが付いていれば、接頭辞が見つかるまで
//      1 つずつ剥がす（グループチャットでは bot へのメンションが接頭辞の前に入ることが多いため）。
//   3. 接頭辞の直後が空白で、その後に空白以外の本文が 1 文字以上あれば一致とみなす
//      （`/review` だけで本文が空のメッセージや、`/reviewer` のように単語の途中で切れるものは一致しない）。
//   4. どれにも一致せず defaultRoute が指定されていて、かつ routes に存在すれば、本文全体（メンション除去なし）を
//      そのデフォルトルートに割り当てる。
//   5. それでも該当なしなら undefined（呼び出し側の ChannelBase ではメッセージを受け付けない扱いになる）。
// ReadonlyMap は Java の Collections.unmodifiableMap に近い「読み取り専用ビュー」の型（実行時の制約ではなく型上の制約）。
export function matchMessageRoute(
  text: string,
  routes: ReadonlyMap<string, string>,
  defaultRoute?: string,
): MatchedMessageRoute | undefined {
  for (const [prefix, instructions] of [...routes].sort(
    ([a], [b]) => b.length - a.length,
  )) {
    let candidate = text.trim();
    // 【補足】接頭辞＋空白（または本文末尾）で始まっていない間、先頭のメンションを 1 つずつ剥がす。
    // メンションが見つからなければ break してこのルートでの照合をあきらめる。
    while (
      !(
        candidate.startsWith(prefix) &&
        (candidate.length === prefix.length ||
          /\s/u.test(candidate.charAt(prefix.length)))
      )
    ) {
      const mention = candidate.match(/^(?:@[^@\s]+|<@[^>]{1,64}>)\s+/u)?.[0];
      if (!mention) break;
      candidate = candidate.slice(mention.length);
    }
    // 【補足】接頭辞の後に「空白 + 空白以外の文字を含む本文」が続く場合のみ一致とする。
    if (
      candidate.startsWith(prefix) &&
      /^\s+\S[\s\S]*$/u.test(candidate.slice(prefix.length))
    ) {
      return {
        prefix,
        instructions,
        text: candidate.slice(prefix.length).trim(),
      };
    }
  }
  // 【補足】どの接頭辞にも一致しなかったときのフォールバック。text は加工せず元のまま返す。
  if (defaultRoute !== undefined) {
    const instructions = routes.get(defaultRoute);
    if (instructions !== undefined) {
      return { prefix: defaultRoute, instructions, text };
    }
  }
  return undefined;
}

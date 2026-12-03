/**
 * Runtime probe for the local-files bridge.
 *
 * 日本語
 * ローカルファイルブリッジ（local-files bridge）が使えるかを実行時に調べるプローブ。
 *
 * The bridge needs three things the deployment cannot promise: a Chromium
 * picker, a secure context, and a top-level (or same-origin) document. A remote
 * daemon reached over plain http fails the second; the Chrome extension's side
 * panel fails the third, because it frames the Web Shell from a
 * `chrome-extension://` parent. `localhost` counts as a secure context, so an
 * SSH tunnel to the daemon host needs no TLS.
 *
 * ブリッジには、デプロイ側では保証できない 3 つの条件が必要になる:
 * Chromium 系のディレクトリピッカー（showDirectoryPicker）、セキュアコンテキスト
 * （secure context: HTTPS または localhost）、そしてトップレベル（または同一オリジン）の
 * ドキュメントであること。プレーン http で到達するリモートデーモンは 2 つ目で失敗し、
 * Chrome 拡張のサイドパネルは `chrome-extension://` の親フレームが Web Shell を
 * iframe で埋め込むため 3 つ目で失敗する。`localhost` はセキュアコンテキスト扱いなので、
 * デーモンホストへ SSH トンネルを張れば TLS は不要。
 *
 * 【補足】このファイルの役割:
 * ブラウザのローカルディレクトリを AI エージェントに MCP ツールとして公開する機能
 * （local-files bridge）の「使えるかどうか」と「使えない理由（blocker）」を判定する。
 * 主な呼び出し元: pick-directory.ts の pickDirectoryHandle()、useLocalFilesBridge.ts の
 * フック。blocker の値は components/LocalFilesPanel.tsx で説明文（i18n キー）に変換され、
 * 「Chrome を使って」「SSH トンネルを使って」などの対処方法として表示される。
 * window を直接読まず LocalFilesWindowLike を引数で受けるので、テストは DOM なしで書ける。
 */

// 【補足】Web Shell がどのフレーム構成で表示されているか。TypeScript の文字列リテラル
// ユニオン型（Java の enum に近いが、実体はただの文字列）。
export type LocalFilesFrame =
  | 'top-level'
  | 'same-origin-iframe'
  | 'cross-origin-iframe';

// 【補足】ブリッジを提供できない理由。null は「ブロッカーなし＝使える」を表す。
// 上 3 つ（ブラウザ/オリジン/フレーム）はこのファイルの detectLocalFilesCapability() が、
// 下 3 つ（workspace-* / unsupported-daemon）はデーモンやセッション情報を見る
// useLocalFilesBridge.ts 側で判定される。
export type LocalFilesBlocker =
  | 'unsupported-browser'
  | 'insecure-context'
  | 'cross-origin-frame'
  /** The session's workspace cannot host a bridge (untrusted or live). */
  /** （訳）セッションのワークスペースがブリッジを持てない（未信頼、または live 状態）。 */
  | 'workspace-ineligible'
  /** The workspace snapshot has not landed yet; judgement impossible. */
  /** （訳）ワークスペースのスナップショットがまだ届いておらず、判定できない。 */
  | 'workspace-resolving'
  /** The daemon does not advertise the reverse channel at all. */
  /** （訳）デーモンが逆方向チャネル（reverse channel）機能をそもそも公開していない。 */
  | 'unsupported-daemon'
  | null;

// 【補足】判定結果。pickerAvailable / secureContext / frame は診断用の生データ、
// blocker が最終判断（null なら利用可能）。
export interface LocalFilesCapability {
  pickerAvailable: boolean;
  secureContext: boolean;
  frame: LocalFilesFrame;
  /** Why the bridge cannot be offered here, or null when it can. */
  /** （訳）ここでブリッジを提供できない理由。提供できるなら null。 */
  blocker: LocalFilesBlocker;
}

/** （訳）プローブが読む `window` の一部分。差し替え可能なのでテストに DOM が不要。 */
// 【補足】本番では window オブジェクトそのものを渡す（TypeScript は構造的型付けなので、
// 必要なプロパティを持っていれば implements 宣言なしで代入できる。Java の interface とは異なる点）。
/** The slice of `window` the probe reads; injectable so tests need no DOM. */
export interface LocalFilesWindowLike {
  isSecureContext: boolean;
  showDirectoryPicker?: unknown;
  self: unknown;
  top: unknown;
}

// 【補足】自分がトップレベル / 同一オリジン iframe / クロスオリジン iframe のどれかを判定する。
// top === self ならトップレベル。iframe の場合は親の location.href を読んでみて、
// 例外（SecurityError）が出ればクロスオリジンと判断する。
function detectFrame(win: LocalFilesWindowLike): LocalFilesFrame {
  if (win.top === null || win.top === win.self) return 'top-level';
  // Reading the parent's location throws exactly when the frame is cross-origin.
  // 親の location を読むと、フレームがクロスオリジンのときに限って例外が投げられる。
  try {
    void (win.top as { location?: { href?: string } }).location?.href;
    return 'same-origin-iframe';
  } catch {
    return 'cross-origin-iframe';
  }
}

// 【補足】ブラウザ環境だけから判定できる 3 種類のブロッカーを調べて LocalFilesCapability を返す。
// 呼び出し元: pick-directory.ts の pickDirectoryHandle()、useLocalFilesBridge.ts。
export function detectLocalFilesCapability(
  win: LocalFilesWindowLike,
): LocalFilesCapability {
  const pickerAvailable = typeof win.showDirectoryPicker === 'function';
  const secureContext = win.isSecureContext === true;
  const frame = detectFrame(win);
  // A secure context is a precondition for the picker, not an independent
  // browser limitation: on a plain-http non-loopback origin the picker is
  // always absent, so diagnosing the missing picker first would report
  // "use Chrome" for a deployment problem and hide the SSH-tunnel guidance.
  // Diagnose the origin first, then the browser, then the frame.
  //
  // 日本語
  // セキュアコンテキストはピッカーの前提条件であり、ブラウザ固有の制限とは独立していない:
  // ループバック以外のプレーン http オリジンではピッカーが必ず存在しないので、
  // 先にピッカーの欠如を診断すると、デプロイ側の問題なのに「Chrome を使って」と報告し、
  // SSH トンネルの案内を隠してしまう。
  // そこで、オリジン → ブラウザ → フレームの順に診断する。
  // 【補足】ネストした三項演算子は if/else if の連鎖と同じ意味（最初に当てはまったものが採用される）。
  const blocker: LocalFilesBlocker = !secureContext
    ? 'insecure-context'
    : !pickerAvailable
      ? 'unsupported-browser'
      : frame === 'cross-origin-iframe'
        ? 'cross-origin-frame'
        : null;
  return { pickerAvailable, secureContext, frame, blocker };
}

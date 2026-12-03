/**
 * Clipboard write helper with a fallback for non-secure contexts.
 *
 * The async Clipboard API (`navigator.clipboard`) is only exposed in secure
 * contexts (HTTPS or loopback). The daemon serves the Web Shell over plain
 * HTTP, so opening it through a non-loopback address (e.g.
 * `http://10.x.x.x:4170`) leaves `navigator.clipboard` undefined and every
 * copy entry point used to fail. Fall back to the legacy
 * `document.execCommand('copy')` path so copying keeps working there.
 * See https://github.com/QwenLM/qwen-code/issues/9485.
 *
 * Known edge: in a secure context where clipboard-write permission has never
 * been decided, `writeText` only settles when the user answers the permission
 * prompt. If they block it after several seconds, the transient user
 * activation that `execCommand('copy')` needs may already have expired, so
 * the fallback can still fail. The common repeat-visit case (permission
 * already `denied`) is covered because `writeText` rejects promptly and the
 * fallback runs while the gesture is still active.
 *
 * `writeText` is invoked synchronously in the caller's tick (no permission
 * pre-query) so gesture-bound tests and click handlers observe the call
 * immediately; the rejection is the fallback trigger.
 *
 * 日本語
 * 非セキュアコンテキスト向けのフォールバック付き、クリップボード書き込みヘルパー。
 *
 * 非同期 Clipboard API（`navigator.clipboard`）はセキュアコンテキスト（HTTPS またはループバック）でしか
 * 公開されない。デーモンは Web Shell を素の HTTP で配信するので、ループバック以外のアドレス
 * （例: `http://10.x.x.x:4170`）で開くと `navigator.clipboard` が undefined になり、以前はすべての
 * コピー操作が失敗していた。そこで旧来の `document.execCommand('copy')` 経路にフォールバックし、
 * その環境でもコピーできるようにしている。https://github.com/QwenLM/qwen-code/issues/9485 を参照。
 *
 * 既知の端ケース: セキュアコンテキストでクリップボード書き込み権限がまだ一度も決まっていない場合、
 * `writeText` はユーザーが権限プロンプトに答えるまで決着しない。数秒後にブロックされると、
 * `execCommand('copy')` に必要な一時的なユーザー操作の有効期間（transient user activation）が
 * すでに切れていて、フォールバックも失敗しうる。よくある再訪問のケース（権限がすでに `denied`）は、
 * `writeText` がすぐに reject し、操作がまだ有効なうちにフォールバックが走るので問題ない。
 *
 * `writeText` は呼び出し元と同じティック内で同期的に呼び出す（事前に権限を問い合わせない）。
 * そのため、ユーザー操作に紐づくテストやクリックハンドラーは呼び出しを即座に観測できる。
 * reject されたことがフォールバックの合図になる。
 */
export async function writeClipboardText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Permission may be denied or the write may transiently fail; try
      // the legacy user-gesture path before giving up.
      // 権限が拒否されたか、書き込みが一時的に失敗した可能性がある。諦める前に、
      // ユーザー操作に紐づく旧来の経路を試す。
    }
  }

  if (copyViaExecCommand(text)) {
    return;
  }

  throw new Error(
    'Clipboard is not available. Open the page in a secure context (HTTPS or http://localhost) or copy the text manually.',
  );
}

/**
 * Single reporter for clipboard write failures. Call sites that only want to
 * log a failed copy (no user-visible error surface) attach
 * `.catch(warnClipboardWriteFailure)` so the prefix/format lives in one place;
 * callers that surface the failure in the UI keep their own handling.
 *
 * 日本語
 * クリップボード書き込み失敗を報告する唯一の関数。失敗をログに残すだけでよい呼び出し箇所
 * （ユーザーにエラーを見せない）は `.catch(warnClipboardWriteFailure)` を付け、接頭辞や書式を
 * 1 か所にまとめる。失敗を UI に表示する呼び出し側は独自の処理を持つ。
 */
export function warnClipboardWriteFailure(error: unknown): void {
  console.warn('[web-shell] clipboard write failed:', error);
}

// 【補足】旧来のコピー方式。見えない textarea を作って文字列を入れ、選択してから
// document.execCommand('copy') を実行し、最後に textarea を取り除いてフォーカスを元に戻す。
// 成功すれば true。
function copyViaExecCommand(text: string): boolean {
  if (typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  // Keep the element invisible and avoid any page jump while selecting.
  // 要素は見えないようにし、選択時にページがスクロールして飛ばないようにする。
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.opacity = '0';
  textarea.setAttribute('readonly', '');
  // Append inside the enclosing Radix layer when the copy button lives in a
  // dialog, menu or popover: an outside textarea leaves the FocusScope /
  // DismissableLayer, so the scope refocuses the button during select() and
  // execCommand copies nothing, or the focusin dismisses a popover mid-copy.
  // コピーボタンがダイアログ・メニュー・ポップオーバー内にあるときは、その Radix のレイヤー内に
  // textarea を追加する。外側に置くと textarea が FocusScope / DismissableLayer の外に出てしまい、
  // select() の最中にスコープがボタンへフォーカスを戻して execCommand が何もコピーしないか、
  // focusin イベントでコピー途中にポップオーバーが閉じてしまう。
  // 【補足】手順: 現在のフォーカス要素を Shadow DOM の内側までたどって特定し、そこから
  // シャドウルートの境界を越えながら外側へ、最も近いダイアログ/メニュー/ポッパー要素を探す。
  // 見つからなければ document.body に追加する。
  let previousFocus = document.activeElement;
  while (previousFocus?.shadowRoot?.activeElement)
    previousFocus = previousFocus.shadowRoot.activeElement;
  let ancestor = previousFocus;
  let layer: Element | null = null;
  while (ancestor && !layer) {
    layer = ancestor.closest(
      '[role="dialog"], [role="menu"], [data-radix-popper-content-wrapper]',
    );
    const root = ancestor.getRootNode();
    ancestor = root instanceof ShadowRoot ? root.host : null;
  }
  const layerContainer = layer ?? document.body;
  layerContainer.appendChild(textarea);

  try {
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    layerContainer.removeChild(textarea);
    if (previousFocus instanceof HTMLElement) {
      previousFocus.focus();
    }
  }
}

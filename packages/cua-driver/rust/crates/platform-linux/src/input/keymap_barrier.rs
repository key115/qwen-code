use super::*;
use crate::x11_client_pid::client_base;
use std::time::Instant;
use x11rb::protocol::Event;

// 【補足】このファイルの役割:
// - 文字入力（type_text 系）で、キーボードに存在しない文字（例: 日本語や記号）を打つときは
//   一時的に空きキーコードへその文字の keysym を割り当て（キーマップ変更）、キーイベントを送り、
//   後でマッピングを元に戻す。しかし対象アプリがイベントを処理する前に戻すと、別の文字として
//   解釈されてしまう。
// - そこで「対象の X クライアントが確かにイベントキューを処理し終えた」ことを確認する
//   バリア（障壁）として、EWMH の `_NET_WM_PING` を送り、応答（pong）が返るまで待つ。
// - あわせて「入力を送ったが反映を確認できない」エラー種別（QueueUnconfirmed）を定義する。
//   これは `tools/impl_.rs` の `linux_input_error()` で `text_delivery_unconfirmed`（sent: true）
//   として返され、エージェントに「再試行前に画面状態を確認せよ」と伝える（二重入力防止）。
// - 主な呼び出し元: `input/mod.rs` の `send_type_text_with_delay()` など、`input/mpx_keyboard.rs`。
// - 上の `use super::*;` により親モジュール（input/mod.rs）の import（x11rb の型、Result、bail! 等）を共有している。

// 【補足】「送信はしたかもしれないが、届いたか確認できない」ことを表す内部エラー型。
// anyhow::Error に包んだ後でも `error.is::<QueueUnconfirmed>()` で種類を判別できるよう、専用型にしている
// （Java で言えば特定の例外クラスを catch で見分けるのに相当）。thiserror の derive で Display/Error を自動実装。
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct QueueUnconfirmed(String);

pub(super) fn unconfirmed(reason: impl Into<String>) -> anyhow::Error {
    QueueUnconfirmed(reason.into()).into()
}

// 【補足】入力送信のクロージャ `send` を実行し、失敗したら「未確認（unconfirmed）」エラーに変換する。
// 送信処理の途中で失敗した場合、一部のキーイベントが既に届いている可能性があるため、
// 単純な失敗（未送信）ではなく「送ったかもしれない」として扱い、安易な再試行による二重入力を防ぐ。
pub(super) fn dispatch<T>(send: impl FnOnce() -> Result<T>) -> Result<T> {
    send().map_err(|error| unconfirmed(format!("{error:#}")))
}

// 【補足】エラーが QueueUnconfirmed 由来かを判定する。`tools/impl_.rs` の `linux_input_error()` から呼ばれる。
pub(crate) fn delivery_is_unconfirmed(error: &anyhow::Error) -> bool {
    error.is::<QueueUnconfirmed>()
}

/// A server round-trip does not let a busy client translate queued keycodes.
/// Keep temporary mappings until that same X client services a later ping.
/// This acknowledges its event queue, not the application's resulting text.
///
/// サーバーと1往復通信しただけでは、ビジーだったクライアントがキュー内の
/// キーコードを変換し終えたとはいえない。同じ X クライアントが後続の ping を
/// 処理するまで一時的なマッピングを保持する。これで確認できるのは
/// イベントキューが処理されたことで、アプリにどのテキストが入ったかではない。
///
/// 【補足】フィールドの意味:
/// - `conn`: X サーバーへの接続（`'a` はライフタイム。接続より長生きしないことをコンパイラが保証する）。
/// - `window`: ping を送る宛先（`_NET_WM_PING` を宣言しているトップレベル寄りのウィンドウ）。
/// - `root`: ルートウィンドウ。クライアントは pong をルートへ送り返すので、ここで受信を待つ。
/// - `protocols`: `WM_PROTOCOLS` アトム（ClientMessage の type）。
/// - `words`: ClientMessage の 32bit×5 データ。[ping アトム, nonce 下位, window, nonce 中位, nonce 上位]。
///   nonce（乱数）を埋め込み、応答が今回の ping に対するものか照合する。
/// - `focused_client`: 対象未指定（フォーカス中のウィンドウへ入力）の場合だけ、入力中に
///   フォーカスが別クライアントへ移っていないか確認するための持ち主 ID。
pub(super) struct KeymapBarrier<'a> {
    conn: &'a RustConnection,
    window: u32,
    root: u32,
    protocols: u32,
    words: [u32; 5],
    focused_client: Option<u32>,
}

impl<'a> KeymapBarrier<'a> {
    // 【補足】入力したい keysym がすべて現在のキーマップに既にあれば、一時マッピングは不要なので
    // バリアも不要（Ok(None)）。1 つでも足りなければバリアを準備し、準備できなければ
    // 「not_settable（何も送っていない）」として入力前に中止する。
    pub(super) fn prepare(
        conn: &'a RustConnection,
        target: Option<u32>,
        mapping: &GetKeyboardMappingReply,
        keysyms: impl IntoIterator<Item = u32>,
    ) -> Result<Option<Self>> {
        if !keysyms
            .into_iter()
            .any(|key| !mapping.keysyms.contains(&key))
        {
            return Ok(None);
        }
        Self::prepare_client(conn, target).map(Some).map_err(|error| {
            anyhow!("not_settable: temporary keyboard mapping needs a responsive X11 client queue: {error:#}; no input was sent")
        })
    }

    // 【補足】ping を送れるウィンドウを探す手順:
    // 1. 対象ウィンドウ（未指定なら現在の入力フォーカス）を起点とし、その XID から所有クライアント ID を求める
    //    （XID の上位ビット = クライアントのベース。`client_base()` で resource_id_mask を落として得る）。
    // 2. 同じクライアントが所有する範囲で親ウィンドウへ最大 64 階層たどり、`WM_PROTOCOLS` に
    //    `_NET_WM_PING` を含むウィンドウを探す（通常はトップレベルウィンドウが宣言している）。
    // 3. 見つかったらルートウィンドウに SUBSTRUCTURE_NOTIFY を設定する（pong はルート宛ての
    //    ClientMessage として返るため、受信できるようにする）。そして nonce 付きのデータを組み立てて返す。
    // 4. ルートに達しても見つからなければエラー（ping 非対応のクライアントは同期確認できない）。
    fn prepare_client(conn: &'a RustConnection, target: Option<u32>) -> Result<Self> {
        let mut window = match target {
            Some(window) => window,
            None => conn.get_input_focus()?.reply()?.focus,
        };
        let mask = conn.setup().resource_id_mask;
        let owner = client_base(window, mask);
        if window <= 1 || owner == 0 {
            bail!("no client window owns the target");
        }
        let protocols = conn.intern_atom(false, b"WM_PROTOCOLS")?.reply()?.atom;
        let ping = conn.intern_atom(false, b"_NET_WM_PING")?.reply()?.atom;
        for _ in 0..64 {
            if client_base(window, mask) != owner {
                break;
            }
            let tree = conn.query_tree(window)?.reply()?;
            let advertised = conn
                .get_property(false, window, protocols, AtomEnum::ATOM, 0, 256)?
                .reply()?;
            if advertised
                .value32()
                .is_some_and(|mut atoms| atoms.any(|atom| atom == ping))
            {
                conn.change_window_attributes(
                    tree.root,
                    &ChangeWindowAttributesAux::new().event_mask(EventMask::SUBSTRUCTURE_NOTIFY),
                )?
                .check()?;
                let nonce = uuid::Uuid::new_v4().as_u128();
                return Ok(Self {
                    conn,
                    window,
                    root: tree.root,
                    protocols,
                    words: [
                        ping,
                        nonce as u32,
                        window,
                        (nonce >> 32) as u32,
                        (nonce >> 64) as u32,
                    ],
                    focused_client: target.is_none().then_some(owner),
                });
            }
            if tree.parent == tree.root || tree.parent == window {
                break;
            }
            window = tree.parent;
        }
        bail!("the target's X client does not advertise _NET_WM_PING");
    }

    // 【補足】フォーカス中のウィンドウへ入力するモードで、入力途中にフォーカスが別アプリへ移っていたら
    // エラーにする（そのまま続けると別アプリに文字が入るため）。既に一部送信済みの可能性があるので、
    // メッセージで「再試行前に確認せよ」と伝える。
    pub(super) fn check_focus(&self) -> Result<()> {
        if let Some(owner) = self.focused_client {
            let focus = self.conn.get_input_focus()?.reply()?.focus;
            if client_base(focus, self.conn.setup().resource_id_mask) != owner {
                bail!("text_delivery_stalled: the input focus changed to another X client; input may have been sent; inspect before retrying");
            }
        }
        Ok(())
    }

    // 【補足】ping を送り pong を待つ。どんな失敗も「未確認（unconfirmed）」として返す
    // （キーイベント送信後に呼ばれるため、失敗しても入力自体は届いている可能性がある）。
    pub(super) fn wait(&self) -> Result<()> {
        self.wait_inner()
            .map_err(|error| unconfirmed(format!("{error:#}")))
    }

    // 【補足】処理の流れ:
    // 1. フォーカス確認後、`_NET_WM_PING` の ClientMessage を対象ウィンドウへ送信・flush する。
    // 2. 最大 5 秒間、X イベントをノンブロッキングで取り出し（poll_for_event）、ルート宛てで
    //    データが送ったものと完全一致する ClientMessage（= pong）を探す。X クライアントはイベントを
    //    順番に処理するので、pong が返った時点でそれより前に送ったキーイベントも処理済みと言える。
    // 3. イベントがなければ 5ms 待って再ポーリング（ビジーウェイトを避ける）。期限切れならエラー。
    fn wait_inner(&self) -> Result<()> {
        self.check_focus()?;
        let request = ClientMessageEvent::new(32, self.window, self.protocols, self.words);
        self.conn
            .send_event(false, self.window, EventMask::NO_EVENT, request)?
            .check()?;
        self.conn.flush()?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            while let Some(event) = self.conn.poll_for_event()? {
                if let Event::ClientMessage(event) = event {
                    if event.window == self.root
                        && event.format == 32
                        && event.type_ == self.protocols
                        && event.data.as_data32() == self.words
                    {
                        self.check_focus()?;
                        return Ok(());
                    }
                }
                if Instant::now() >= deadline {
                    break;
                }
            }
            if Instant::now() >= deadline {
                bail!("the X client did not acknowledge its input queue within 5000ms");
            }
            sleep(Duration::from_millis(5));
        }
    }
}

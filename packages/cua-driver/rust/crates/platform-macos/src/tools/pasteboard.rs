use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use cua_driver_contract::PasteFormat;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{class, declare_class, msg_send, msg_send_id, mutability, ClassType, DeclaredClass};
use objc2_app_kit::{
    NSAttributedStringDocumentFormats, NSCharacterEncodingDocumentOption,
    NSDocumentTypeDocumentOption, NSHTMLTextDocumentType, NSPasteboard,
    NSPasteboardContentsOptions, NSPasteboardItem, NSPasteboardItemDataProvider, NSPasteboardType,
    NSPasteboardWriting, NSTimeoutDocumentOption, NSWebPreferencesDocumentOption,
    NSWebResourceLoadDelegateDocumentOption,
};
use objc2_foundation::{
    NSArray, NSAttributedString, NSData, NSDictionary, NSNumber, NSObject, NSObjectProtocol,
    NSRange, NSString,
};

// 【補足】このファイルの役割: paste ツール（tools/paste.rs）が使う macOS クリップボード（NSPasteboard）操作の部品。
// 「一時的にクリップボードへ貼り付け内容を置き → Cmd+V を送り → 元のクリップボードを復元する」という
// トランザクション（Transaction）を、利用者のクリップボードを壊さないよう慎重に実装している。主な部品:
// - convert: text / Markdown / HTML を、クリップボードに置く複数の表現（UTI 型名 → バイト列）に変換する
// - PasteProvider: 遅延提供（lazy data provider）。アプリが実際に読みに来た時点でデータを渡し、「読まれた」ことを記録する
// - NativeTransaction: 元の内容のスナップショット取得・書き込み・復元（changeCount で他者の書き換えを検出）
// - Transaction / main_call: AppKit のクリップボード操作をメインスレッドで実行するためのラッパー
// - Signals: 「読まれた」「書いた」「提供終了」「編集が起きた」をスレッド間で共有するフラグ群

// 【補足】Representations: 1 つのクリップボード項目が持つ表現の一覧。(型名, データ) の組の配列。
// 例: [("public.html", HTML バイト列), ("public.rtf", RTF), ("public.utf8-plain-text", プレーンテキスト)]。
// 貼り付け先アプリは自分が扱える型を選んで読む。Snapshot は複数項目ぶんの保存形式。
pub(super) type Representations = Vec<(String, Vec<u8>)>;
type Snapshot = Vec<Representations>;

pub(super) fn general_pasteboard() -> anyhow::Result<Retained<NSPasteboard>> {
    // AppKit can return nil while the logged-in GUI session is unavailable.
    // ログイン中の GUI セッションが利用できないと、AppKit が nil を返す場合がある。
    let board: Option<Retained<NSPasteboard>> =
        unsafe { msg_send_id![NSPasteboard::class(), generalPasteboard] };
    board.ok_or_else(|| {
        anyhow!("the macOS clipboard is unavailable; retry after the desktop session is restored")
    })
}

// 【補足】全アプリ共通の貼り付け待ち行列。クリップボードはシステムに 1 つしかないので、
// 別アプリへの paste であっても同時に実行すると互いの内容を上書きしてしまう。
// paste.rs の invoke でこのロックを取得し、貼り付けを 1 件ずつ直列化する（tokio の非同期 Mutex なので待機中もスレッドを塞がない）。
pub(super) fn queue() -> Arc<tokio::sync::Mutex<()>> {
    static QUEUE: OnceLock<Arc<tokio::sync::Mutex<()>>> = OnceLock::new();
    Arc::clone(QUEUE.get_or_init(|| Arc::new(tokio::sync::Mutex::new(()))))
}

// 【補足】貼り付けの進行状況を表すフラグ群。AtomicBool なのは、AppKit のメインスレッド（提供側コールバック）、
// AX 通知のコールバック、paste のワーカースレッドなど複数スレッドから読み書きされるため。
// - consumed: どこかのアプリがクリップボードの内容を実際に読んだ
// - written: こちらの内容をクリップボードへ書き込み済み
// - finished: クリップボードが提供者を手放した（他の内容に置き換わった等）
// - effect: 書き込み・読み取りの後に、対象アプリで編集通知（AX）が観測された
#[derive(Default)]
pub(super) struct Signals {
    pub consumed: AtomicBool,
    pub written: AtomicBool,
    pub finished: AtomicBool,
    pub effect: AtomicBool,
}

impl Signals {
    // 【補足】AX の編集通知を受けたときに呼ばれる（paste.rs の effect_notification）。
    // 書き込みと読み取りの両方が済んだ後の通知だけを「貼り付けの効果」とみなす。
    // それ以前の通知は貼り付けと無関係な編集の可能性があるため無視する。
    pub(super) fn observe_effect(&self) {
        if self.consumed.load(Ordering::Acquire) && self.written.load(Ordering::Acquire) {
            self.effect.store(true, Ordering::Release);
        }
    }
}

struct ProviderIvars {
    representations: Representations,
    signals: Arc<Signals>,
}

// 【補足】declare_class! は objc2 のマクロで、Rust から Objective-C のクラスを定義する。
// PasteProvider は NSPasteboardItemDataProvider プロトコルを実装し、アプリが特定の型のデータを
// 要求したときに provide_data が呼ばれる（遅延提供）。要求された型を持っていればデータを渡し、consumed を立てる。
// これにより「アプリが実際に貼り付け内容を読んだか」を検出できる（ただし読んだアプリが対象アプリかどうかまでは分からない）。
declare_class!(
    struct PasteProvider;

    unsafe impl ClassType for PasteProvider {
        type Super = NSObject;
        type Mutability = mutability::InteriorMutable;
        const NAME: &'static str = "QwenCuaPasteProvider";
    }

    impl DeclaredClass for PasteProvider {
        type Ivars = ProviderIvars;
    }

    unsafe impl NSObjectProtocol for PasteProvider {}

    unsafe impl NSPasteboardItemDataProvider for PasteProvider {
        #[method(pasteboard:item:provideDataForType:)]
        unsafe fn provide_data(
            &self,
            _pasteboard: Option<&NSPasteboard>,
            item: &NSPasteboardItem,
            kind: &NSPasteboardType,
        ) {
            let requested = kind.to_string();
            if let Some((_, bytes)) = self.ivars().representations.iter().find(|(key, _)| key == &requested) {
                if item.setData_forType(&NSData::with_bytes(bytes), kind) {
                    self.ivars().signals.consumed.store(true, Ordering::Release);
                }
            }
        }

        #[method(pasteboardFinishedWithDataProvider:)]
        unsafe fn finished(&self, _pasteboard: &NSPasteboard) {
            self.ivars().signals.finished.store(true, Ordering::Release);
        }
    }
);

impl PasteProvider {
    fn new(representations: Representations, signals: Arc<Signals>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(ProviderIvars {
            representations,
            signals,
        });
        unsafe { msg_send_id![super(this), init] }
    }
}

// 【補足】HTML → リッチテキスト変換で WebKit が外部リソース（画像・CSS 等）を取りに行かないようにする遮断役。
// リクエストを常に nil（null）に差し替えて読み込みを止める。貼り付け内容に含まれる URL へ勝手に
// 通信が発生するのを防ぐセキュリティ・プライバシー対策。
declare_class!(
    struct ResourceLoadBlocker;

    unsafe impl ClassType for ResourceLoadBlocker {
        type Super = NSObject;
        type Mutability = mutability::InteriorMutable;
        const NAME: &'static str = "QwenCuaPasteResourceLoadBlocker";
    }

    impl DeclaredClass for ResourceLoadBlocker { type Ivars = (); }
    unsafe impl NSObjectProtocol for ResourceLoadBlocker {}

    unsafe impl ResourceLoadBlocker {
        #[method(webView:resource:willSendRequest:redirectResponse:fromDataSource:)]
        fn block_resource(
            &self,
            _view: *mut AnyObject,
            _resource: *mut AnyObject,
            _request: *mut AnyObject,
            _response: *mut AnyObject,
            _source: *mut AnyObject,
        ) -> *mut AnyObject {
            std::ptr::null_mut()
        }
    }
);

impl ResourceLoadBlocker {
    fn new() -> Retained<Self> {
        let this = Self::alloc().set_ivars(());
        unsafe { msg_send_id![super(this), init] }
    }
}

// 【補足】Markdown を pulldown_cmark で HTML に変換する（format=md の場合の前処理）。
fn markdown_html(text: &str) -> String {
    let mut html = String::new();
    pulldown_cmark::html::push_html(&mut html, pulldown_cmark::Parser::new(text));
    html
}

#[link(name = "WebKit", kind = "framework")]
extern "C" {}

// AppKit's HTML importer uses WebKit and must execute on its main thread.
// Nothing in this conversion path reads or modifies the pasteboard.
// AppKit の HTML インポーターは WebKit を使うため、そのメインスレッドで実行する
// 必要がある。この変換経路からペーストボードを読み取ったり変更したりすることはない。
// 【補足】JavaScript・Java・プラグイン・画像自動読み込みを無効にし、2 秒のタイムアウトとリソース遮断を指定して
// HTML を NSAttributedString に変換する。戻り値は HTML・RTF・プレーンテキストの 3 表現
// （リッチテキスト対応アプリは HTML/RTF、非対応アプリはプレーンテキストを読む）。
unsafe fn rich_representations(html: String) -> anyhow::Result<Representations> {
    let blocker = ResourceLoadBlocker::new();
    let preferences: Retained<AnyObject> = msg_send_id![class!(WebPreferences), new];
    let _: () = msg_send![&*preferences, setJavaScriptEnabled: false];
    let _: () = msg_send![&*preferences, setJavaEnabled: false];
    let _: () = msg_send![&*preferences, setPlugInsEnabled: false];
    let _: () = msg_send![&*preferences, setLoadsImagesAutomatically: false];
    let encoding = NSNumber::new_usize(4); // NSUTF8StringEncoding （UTF-8 を表す定数値）
    let timeout = NSNumber::new_f64(2.0);
    let options = NSDictionary::<NSString, AnyObject>::from_vec(
        &[
            NSDocumentTypeDocumentOption,
            NSCharacterEncodingDocumentOption,
            NSTimeoutDocumentOption,
            NSWebResourceLoadDelegateDocumentOption,
            NSWebPreferencesDocumentOption,
        ],
        vec![
            Retained::cast(NSString::from_str(&NSHTMLTextDocumentType.to_string())),
            Retained::cast(encoding),
            Retained::cast(timeout),
            Retained::cast(blocker),
            preferences,
        ],
    );
    let attributed = NSAttributedString::initWithData_options_documentAttributes_error(
        NSAttributedString::alloc(),
        &NSData::with_bytes(html.as_bytes()),
        &options,
        None,
    )
    .map_err(|_| anyhow!("HTML could not be converted to attributed text"))?;
    let rtf = attributed
        .RTFFromRange_documentAttributes(NSRange::new(0, attributed.length()), &NSDictionary::new())
        .ok_or_else(|| anyhow!("attributed text could not be converted to RTF"))?;
    Ok(vec![
        ("public.html".into(), html.into_bytes()),
        ("public.rtf".into(), rtf.bytes().to_vec()),
        (
            "public.utf8-plain-text".into(),
            attributed.string().to_string().into_bytes(),
        ),
    ])
}

struct Conversion {
    html: String,
    sender: tokio::sync::oneshot::Sender<Result<Representations, String>>,
}

extern "C" {
    static _dispatch_main_q: c_void;
    fn dispatch_async_f(
        queue: *const c_void,
        context: *mut c_void,
        work: unsafe extern "C" fn(*mut c_void),
    );
}

// 【補足】dispatch_async_f（GCD: Grand Central Dispatch）でメインキューに投入される C 関数。
// context は Box::into_raw で渡した Conversion で、Box::from_raw で所有権を取り戻して解放まで面倒を見る。
// 呼び出し側が既にタイムアウトして受信側を閉じていれば（sender.is_closed）、無駄な変換をしない。
unsafe extern "C" fn convert_on_main(context: *mut c_void) {
    let Conversion { html, sender } = *Box::from_raw(context as *mut Conversion);
    if sender.is_closed() {
        return;
    }
    let result = objc2::rc::autoreleasepool(|_| rich_representations(html));
    let _ = sender.send(result.map_err(|error| error.to_string()));
}

// 【補足】paste.rs の invoke から呼ばれる。text はそのまま 1 表現、md/html はメインスレッドで
// rich_representations を実行して 3 表現にする。oneshot チャネルで結果を受け取り、3 秒でタイムアウト。
pub(super) async fn convert(text: String, format: PasteFormat) -> anyhow::Result<Representations> {
    let html = match format {
        PasteFormat::Text => return Ok(vec![("public.utf8-plain-text".into(), text.into_bytes())]),
        PasteFormat::Md => markdown_html(&text),
        PasteFormat::Html => text,
    };
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let request = Box::new(Conversion { html, sender });
    unsafe {
        dispatch_async_f(
            &raw const _dispatch_main_q,
            Box::into_raw(request).cast(),
            convert_on_main,
        );
    }
    tokio::time::timeout(Duration::from_secs(3), receiver)
        .await
        .context("timed out converting rich paste content on the AppKit main thread")?
        .context("rich paste conversion stopped")?
        .map_err(anyhow::Error::msg)
}

// 【補足】現在のクリップボードの全項目・全型のデータを丸ごとコピーして保存する（後で復元するため）。
// 1 つでもデータを取得できない型があれば、完全には復元できないので失敗にして何も変更しない（安全側）。
unsafe fn snapshot_items(items: &NSArray<NSPasteboardItem>) -> anyhow::Result<Snapshot> {
    let mut snapshot = Vec::with_capacity(items.len());
    for item in items.to_vec() {
        let types = item.types();
        let mut representations = Vec::with_capacity(types.len());
        for kind in types.to_vec() {
            let data = item.dataForType(kind).ok_or_else(|| {
                anyhow!("clipboard snapshot is incomplete; original clipboard was not modified")
            })?;
            representations.push((kind.to_string(), data.bytes().to_vec()));
        }
        snapshot.push(representations);
    }
    Ok(snapshot)
}

// 【補足】スナップショットから復元用の NSPasteboardItem 配列を組み立てる。クリップボードを消去する「前」に
// 組み立てておくことで、復元準備に失敗したときに元の内容を失う事態を避ける。
unsafe fn restored_items(
    snapshot: &Snapshot,
) -> anyhow::Result<Retained<NSArray<ProtocolObject<dyn NSPasteboardWriting>>>> {
    let mut restored = Vec::with_capacity(snapshot.len());
    for representations in snapshot {
        let item = NSPasteboardItem::new();
        for (kind, bytes) in representations {
            if !item.setData_forType(&NSData::with_bytes(bytes), &NSString::from_str(kind)) {
                bail!("could not prepare complete clipboard restoration");
            }
        }
        restored.push(ProtocolObject::from_retained(item));
    }
    Ok(NSArray::from_vec(restored))
}

// 【補足】復元結果。Restored=元の内容に戻した / ExternalChange=途中で利用者や他アプリがクリップボードを
// 書き換えたので、その新しい内容を尊重して復元しなかった。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Restoration {
    Restored,
    ExternalChange,
}

// 【補足】メインスレッド上でだけ扱う、実際のクリップボード取引の状態。
// expected: こちらが書き込んだ直後の changeCount（クリップボードの変更回数カウンター）。
//   現在値がこれと一致する間は「まだ自分の内容がクリップボードにある」と判断できる（owns_clipboard）。
// active: 復元済みかどうか。Drop 時に未復元なら自動で復元する（Java の finally に相当する後始末）。
struct NativeTransaction {
    board: Retained<NSPasteboard>,
    restored: Retained<NSArray<ProtocolObject<dyn NSPasteboardWriting>>>,
    _provider: Retained<PasteProvider>,
    expected: isize,
    active: bool,
}

impl NativeTransaction {
    // 【補足】取引の開始手順:
    //   1. 貼り付け内容を遅延提供する PasteProvider と項目を用意
    //   2. 現在の内容をスナップショットし、復元用の項目も先に作る（途中で changeCount が変われば中止）
    //   3. prepareForNewContents で所有権を取り、その changeCount を expected として記録
    //   4. 自分の項目を書き込み、失敗したらその場で復元。成功したら written を立てる
    fn begin_on(
        board: Retained<NSPasteboard>,
        content: Representations,
        signals: Arc<Signals>,
    ) -> anyhow::Result<Self> {
        unsafe {
            let types = NSArray::from_vec(
                content
                    .iter()
                    .map(|(kind, _)| NSString::from_str(kind))
                    .collect(),
            );
            let provider = PasteProvider::new(content, Arc::clone(&signals));
            let item = NSPasteboardItem::new();
            if !item.setDataProvider_forTypes(ProtocolObject::from_ref(&*provider), &types) {
                bail!("could not register paste content provider");
            }
            let before = board.changeCount();
            let snapshot = match board.pasteboardItems() {
                Some(items) => snapshot_items(&items)?,
                None if board.types().is_some_and(|types| !types.is_empty()) => {
                    bail!("clipboard items are unavailable; original clipboard was not modified");
                }
                None => Vec::new(),
            };
            let restored = restored_items(&snapshot)?;
            if board.changeCount() != before {
                bail!("clipboard changed during snapshot; new clipboard was not modified");
            }
            let expected = board.prepareForNewContentsWithOptions(
                NSPasteboardContentsOptions::NSPasteboardContentsCurrentHostOnly,
            );
            let mut transaction = Self {
                board,
                restored,
                _provider: provider,
                expected,
                active: true,
            };
            let items = NSArray::from_vec(vec![ProtocolObject::from_retained(item)]);
            if !transaction.owns_clipboard() {
                bail!("clipboard changed before paste content was written; new clipboard was preserved");
            }
            if !transaction.board.writeObjects(&items) {
                let restore = transaction.restore();
                return Err(match restore {
                    Ok(_) => anyhow!("could not write generated paste content"),
                    Err(error) => error.context("could not write generated paste content"),
                });
            }
            signals.written.store(true, Ordering::Release);
            Ok(transaction)
        }
    }

    pub(super) fn owns_clipboard(&self) -> bool {
        unsafe { self.board.changeCount() == self.expected }
    }

    pub(super) fn restore(&mut self) -> anyhow::Result<Restoration> {
        if !self.active {
            bail!("paste clipboard transaction already ended");
        }
        self.active = false;
        if !self.owns_clipboard() {
            return Ok(Restoration::ExternalChange);
        }
        unsafe {
            // All item/type writes were checked while constructing `restored`,
            // before clearing. changeCount is the system's non-atomic ownership check.
            // 各項目・型の書き込みはクリア前に `restored` を構築する際に
            // 確認済み。changeCount はシステムの非アトミックな所有権確認を表す。
            self.board.clearContents();
            if !self.restored.is_empty() && !self.board.writeObjects(&self.restored) {
                bail!("could not restore the original clipboard");
            }
        }
        Ok(Restoration::Restored)
    }
}

impl Drop for NativeTransaction {
    fn drop(&mut self) {
        if self.active {
            if let Err(error) = self.restore() {
                tracing::error!("paste clipboard cleanup failed: {error}");
            }
        }
    }
}

// 【補足】NativeTransaction は AppKit オブジェクトを含みメインスレッド外に持ち出せないため、
// メインスレッドのスレッドローカルな表に ID で保管し、他スレッドには ID だけを持つ Transaction を渡す。
thread_local! {
    static TRANSACTIONS: RefCell<HashMap<u64, NativeTransaction>> = RefCell::new(HashMap::new());
}

struct MainCall<T> {
    work: Arc<Mutex<Option<Box<dyn FnOnce() -> anyhow::Result<T> + Send>>>>,
    sender: std::sync::mpsc::Sender<anyhow::Result<T>>,
}

// 【補足】メインキューで実行されるトランポリン関数。work は Option に包まれていて、
// 先に take() できた側だけが実行権を得る（タイムアウトした呼び出し側が先に取れば、ここでは何もしない）。
// パニックは catch_unwind で捕まえてエラーに変換する（C の呼び出し境界を越えてパニックを伝播させないため）。
unsafe extern "C" fn call_on_main<T: Send + 'static>(context: *mut c_void) {
    let MainCall { work, sender } = *Box::from_raw(context.cast::<MainCall<T>>());
    let Some(work) = work.lock().unwrap().take() else {
        return;
    };
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        objc2::rc::autoreleasepool(|_| work())
    }))
    .unwrap_or_else(|_| Err(anyhow!("pasteboard main-thread operation panicked")));
    let _ = sender.send(result);
}

// 【補足】クロージャを AppKit のメインスレッドで同期実行して結果を返す汎用関数。
// 既にメインスレッドならそのまま実行、そうでなければ GCD でメインキューに投げて受信を待つ。
// start_timeout を指定すると「開始されるまで」の待ち時間に上限を設ける（メインスレッドを回すホストが居ない
// 環境で永久に待たないため）。開始後は完了まで待つ。
fn main_call<T: Send + 'static>(
    work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
    start_timeout: Option<Duration>,
) -> anyhow::Result<T> {
    if objc2_foundation::MainThreadMarker::new().is_some() {
        return work();
    }
    let (sender, receiver) = std::sync::mpsc::channel();
    let work: Arc<Mutex<Option<Box<dyn FnOnce() -> anyhow::Result<T> + Send>>>> =
        Arc::new(Mutex::new(Some(Box::new(work))));
    let request = Box::new(MainCall {
        work: Arc::clone(&work),
        sender,
    });
    unsafe {
        dispatch_async_f(
            &raw const _dispatch_main_q,
            Box::into_raw(request).cast(),
            call_on_main::<T>,
        );
    }
    receive_main_call(receiver, &work, start_timeout)
}

fn receive_main_call<T>(
    receiver: std::sync::mpsc::Receiver<anyhow::Result<T>>,
    work: &Mutex<Option<Box<dyn FnOnce() -> anyhow::Result<T> + Send>>>,
    start_timeout: Option<Duration>,
) -> anyhow::Result<T> {
    if let Some(timeout) = start_timeout {
        match receiver.recv_timeout(timeout) {
            Ok(result) => return result,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                bail!("pasteboard main-thread operation stopped");
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                // Taking the pending closure prevents a late clipboard write
                // even if this host starts servicing its main queue later.
                // 保留中のクロージャを取り出すことで、ホストが後からメインキューの
                // 処理を始めても、遅れてクリップボードに書き込むことを防ぐ。
                if work.lock().unwrap().take().is_some() {
                    bail!("clipboard_main_thread_unavailable: the main-thread host did not start the paste operation; clipboard was not modified");
                }
            }
        }
    }
    // Once work has started, keep the clipboard/mutation leases until it
    // finishes. Cleanup must not race a still-running clipboard operation.
    // 処理開始後は終了するまでクリップボードと変更操作のリースを保持する。
    // 後片付けが、まだ実行中のクリップボード操作と競合してはならない。
    receiver
        .recv()
        .context("pasteboard main-thread operation stopped")?
}

// 【補足】paste.rs から使う取引ハンドル。中身は ID のみで、各操作は main_call 経由でメインスレッドの
// NativeTransaction に委譲する。Drop 時に未復元なら復元を試みる（エラー経路でもクリップボードを元に戻すため）。
pub(super) struct Transaction {
    id: u64,
    active: bool,
}

impl Transaction {
    pub(super) fn begin(content: Representations, signals: Arc<Signals>) -> anyhow::Result<Self> {
        Self::on_board(content, signals, general_pasteboard)
    }

    fn on_board(
        content: Representations,
        signals: Arc<Signals>,
        board: impl FnOnce() -> anyhow::Result<Retained<NSPasteboard>> + Send + 'static,
    ) -> anyhow::Result<Self> {
        main_call(
            move || {
                let transaction = NativeTransaction::begin_on(board()?, content, signals)?;
                static NEXT: AtomicU64 = AtomicU64::new(1);
                let id = NEXT.fetch_add(1, Ordering::Relaxed);
                TRANSACTIONS.with(|transactions| {
                    transactions.borrow_mut().insert(id, transaction);
                });
                Ok(Self { id, active: true })
            },
            Some(Duration::from_secs(3)),
        )
    }

    pub(super) fn owns_clipboard(&self) -> bool {
        let id = self.id;
        main_call(
            move || {
                TRANSACTIONS.with(|transactions| {
                    Ok(transactions
                        .borrow()
                        .get(&id)
                        .is_some_and(NativeTransaction::owns_clipboard))
                })
            },
            None,
        )
        .unwrap_or(false)
    }

    pub(super) fn restore(&mut self) -> anyhow::Result<Restoration> {
        if !self.active {
            bail!("paste clipboard transaction already ended");
        }
        self.active = false;
        let id = self.id;
        main_call(
            move || {
                let mut transaction = TRANSACTIONS
                    .with(|transactions| transactions.borrow_mut().remove(&id))
                    .ok_or_else(|| anyhow!("paste clipboard transaction is unavailable"))?;
                transaction.restore()
            },
            None,
        )
    }
}

impl Drop for Transaction {
    fn drop(&mut self) {
        if self.active {
            if let Err(error) = self.restore() {
                tracing::error!("paste clipboard cleanup failed: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    // 【補足】テスト: メインスレッド呼び出しのタイムアウト/キャンセル、Markdown 変換、スナップショットの完全性、
    // 遅延提供者と資源遮断の Objective-C セレクタ、効果判定の順序、貼り付けキューの直列化を検証する。
    use super::*;

    // 【補足】開始前にタイムアウトしたら保留中の処理が取り除かれ（キャプチャも解放され）、
    // 後からメインキューのコールバックが走っても処理が実行されない（遅れた書き込みが起きない）ことを確認。
    #[test]
    fn main_call_timeout_cancels_pending_work_before_any_late_callback() {
        let executed = Arc::new(AtomicBool::new(false));
        let captured = Arc::new(());
        let (sender, receiver) = std::sync::mpsc::channel();
        let flag = Arc::clone(&executed);
        let payload = Arc::clone(&captured);
        let work: Arc<Mutex<Option<Box<dyn FnOnce() -> anyhow::Result<()> + Send>>>> =
            Arc::new(Mutex::new(Some(Box::new(move || {
                flag.store(true, Ordering::Release);
                drop(payload);
                Ok(())
            }))));
        let request = Box::into_raw(Box::new(MainCall {
            work: Arc::clone(&work),
            sender,
        }));
        let result = receive_main_call(receiver, &work, Some(Duration::ZERO));
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("clipboard_main_thread_unavailable"));
        assert_eq!(Arc::strong_count(&captured), 1);
        unsafe { call_on_main::<()>(request.cast()) };
        assert!(!executed.load(Ordering::Acquire));
    }

    // 【補足】既に開始済みの処理はタイムアウト値に関係なく完了まで待つこと（実行中の操作と後片付けが競合しない）を確認。
    #[test]
    fn main_call_timeout_waits_for_work_that_already_started() {
        let (sender, receiver) = std::sync::mpsc::channel();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel();
        let work: Arc<Mutex<Option<Box<dyn FnOnce() -> anyhow::Result<u32> + Send>>>> =
            Arc::new(Mutex::new(Some(Box::new(move || {
                started_tx.send(()).unwrap();
                finish_rx.recv().unwrap();
                Ok(7)
            }))));
        let request = Box::into_raw(Box::new(MainCall {
            work: Arc::clone(&work),
            sender,
        })) as usize;
        let callback =
            std::thread::spawn(move || unsafe { call_on_main::<u32>(request as *mut c_void) });
        started_rx.recv().unwrap();
        let waiter =
            std::thread::spawn(move || receive_main_call(receiver, &work, Some(Duration::ZERO)));
        std::thread::sleep(Duration::from_millis(20));
        assert!(!waiter.is_finished());
        finish_tx.send(()).unwrap();
        assert_eq!(waiter.join().unwrap().unwrap(), 7);
        callback.join().unwrap();
    }

    // 【補足】Markdown の強調・リスト・リンク・非 ASCII 文字が HTML に正しく変換されることを確認。
    #[test]
    fn markdown_preserves_semantic_rich_content() {
        let html = markdown_html("**粗体** 😀\n\n- one\n- [two](https://example.com)");
        assert!(html.contains("<strong>粗体</strong> 😀"));
        assert!(html.contains("<ul>"));
        assert!(html.contains("href=\"https://example.com\""));
    }

    // 【補足】スナップショット → 復元用項目 → 再スナップショットの往復で、全項目・全型・バイナリデータが
    // 欠けずに保たれる（利用者のクリップボードを完全に戻せる）ことを確認。
    #[test]
    fn detached_items_preserve_every_binary_type_and_item() {
        objc2::rc::autoreleasepool(|_| unsafe {
            let snapshot = vec![
                vec![
                    (
                        "public.utf8-plain-text".into(),
                        "你好😀".as_bytes().to_vec(),
                    ),
                    ("com.example.private".into(), vec![0, 255, 17, 0]),
                ],
                vec![("public.png".into(), vec![137, 80, 78, 71])],
            ];
            let objects = restored_items(&snapshot).unwrap();
            let items: &NSArray<NSPasteboardItem> =
                &*(&*objects as *const _ as *const NSArray<NSPasteboardItem>);
            assert_eq!(snapshot_items(items).unwrap(), snapshot);
        });
    }

    // 【補足】実際の Objective-C セレクタ経由で呼ぶと、持っていない型の要求では何もせず、
    // 持っている型だけデータを渡して consumed を立てること（effect は立てない）を確認。
    #[test]
    fn provider_real_selector_supplies_only_requested_type() {
        objc2::rc::autoreleasepool(|_| unsafe {
            let signals = Arc::new(Signals::default());
            let provider = PasteProvider::new(
                vec![("public.utf8-plain-text".into(), b"payload".to_vec())],
                Arc::clone(&signals),
            );
            let item = NSPasteboardItem::new();
            let missing = NSString::from_str("com.example.missing");
            let _: () = msg_send![&*provider, pasteboard: std::ptr::null::<NSPasteboard>(), item: &*item, provideDataForType: &*missing];
            assert!(!signals.consumed.load(Ordering::Acquire));
            let kind = NSString::from_str("public.utf8-plain-text");
            let _: () = msg_send![&*provider, pasteboard: std::ptr::null::<NSPasteboard>(), item: &*item, provideDataForType: &*kind];
            assert_eq!(item.dataForType(&kind).unwrap().bytes(), b"payload");
            assert!(signals.consumed.load(Ordering::Acquire));
            assert!(!signals.effect.load(Ordering::Acquire));
        });
    }

    // 【補足】データを取得できない型を含むクリップボードはスナップショットがエラーになる（不完全な復元を防ぐ）ことを確認。
    #[test]
    fn incomplete_snapshot_refuses_missing_type_bytes() {
        objc2::rc::autoreleasepool(|_| unsafe {
            let provider = PasteProvider::new(Vec::new(), Arc::new(Signals::default()));
            let item = NSPasteboardItem::new();
            assert!(item.setDataProvider_forTypes(
                ProtocolObject::from_ref(&*provider),
                &NSArray::from_vec(vec![NSString::from_str("com.example.unavailable")])
            ));
            assert!(snapshot_items(&NSArray::from_vec(vec![item])).is_err());
        });
    }

    // 【補足】資源遮断デリゲートがリクエストを必ず null に置き換える（外部通信しない）ことを確認。
    #[test]
    fn resource_blocker_real_selector_rejects_requests() {
        objc2::rc::autoreleasepool(|_| unsafe {
            let blocker = ResourceLoadBlocker::new();
            let request = NSObject::new();
            let nil = std::ptr::null::<AnyObject>();
            let result: *mut AnyObject = msg_send![&*blocker, webView: nil, resource: nil, willSendRequest: &*request, redirectResponse: nil, fromDataSource: nil];
            assert!(result.is_null());
        });
    }

    // 【補足】効果フラグは「読まれた」かつ「書き込み済み」の後の通知でのみ立つことを確認。
    #[test]
    fn effect_notification_must_follow_write_and_supply() {
        let signals = Signals::default();
        signals.observe_effect();
        signals.consumed.store(true, Ordering::Release);
        signals.observe_effect();
        assert!(!signals.effect.load(Ordering::Acquire));
        signals.written.store(true, Ordering::Release);
        signals.observe_effect();
        assert!(signals.effect.load(Ordering::Acquire));
    }

    // 【補足】キューが別アプリ宛ての貼り付けも直列化し、待機中のタスクを中断（abort）しても
    // ロックが残らず次の取得ができることを確認。
    #[tokio::test]
    async fn paste_queue_serializes_different_apps_and_cancellation_releases_waiter() {
        let serial = queue();
        let first = Arc::clone(&serial).lock_owned().await;
        let second = tokio::spawn(async move { serial.lock_owned().await });
        tokio::task::yield_now().await;
        assert!(!second.is_finished());
        second.abort();
        assert!(second.await.unwrap_err().is_cancelled());
        drop(first);
        assert!(queue().try_lock_owned().is_ok());
    }
}

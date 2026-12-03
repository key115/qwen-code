//! Native background scrolling adapted from upstream #4861/#5079. Selection
//! is read-only; dispatch reveals one element without waiting or replaying.
//!
//! 上流の #4861 と #5079 をもとにしたネイティブのバックグラウンドスクロール。対象選択では
//! 状態を変更せず、実行時には1つの要素を表示範囲に移して、待機や再実行は行わない。

// 【補足】このファイルの役割: マウスホイールのイベントを送らずに（＝ユーザーの操作を奪わずに
// バックグラウンドで）スクロールを実現する。方法は「スクロールしたい方向・距離の先にある要素」を
// AX ツリーから 1 つ選び、その要素に AXScrollToVisible アクションを送って表示範囲へ移動させるというもの。
// - prepare(): 対象の選択（読み取りのみ・状態は変えない）。
// - RevealTarget::dispatch(): 実際にアクションを送る（1 回きり・再試行しない）。
// 主な呼び出し元: tools/scroll.rs（scroll ツールのネイティブ経路）。
// 座標はすべてスクリーン座標の矩形 [x, y, 幅, 高さ]（Rect 型）。
use core_foundation::base::{CFRelease, CFRetain, CFTypeRef};
use std::time::{Duration, Instant};

use super::bindings::{
    copy_children, copy_element_attr, copy_string_attr, element_at_screen_position,
    element_screen_rect, kAXErrorSuccess, perform_action, AXUIElementGetPid, AXUIElementRef,
};

type Rect = [f64; 4];

// 【補足】AX 要素（AXUIElementRef = CoreFoundation の参照カウント付きポインタ）を所有するラッパー。
// Drop（Java の try-with-resources の close に近い。スコープを抜けると自動で呼ばれる）で CFRelease し、
// 解放漏れを防ぐ。ポインタを usize で持つのは Send を実装しやすくするため。
struct Element(usize);

impl Drop for Element {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0 as CFTypeRef) };
    }
}

// Retained AX proxies already cross blocking workers in the element cache.
// 参照を保持した AX プロキシは、既存の要素キャッシュでも
// ブロッキング処理のワーカー間を移動する。
unsafe impl Send for Element {}

impl Element {
    fn ptr(&self) -> AXUIElementRef {
        self.0 as AXUIElementRef
    }
}

// 【補足】prepare() が選んだスクロール対象。container_role は見つかったスクロール領域の役割
// （AXScrollArea / AXWebArea など）で、呼び出し側が結果の報告などに使う。
pub(crate) struct RevealTarget {
    element: Element,
    pub container_role: String,
}

impl RevealTarget {
    pub fn element_ptr(&self) -> usize {
        self.element.0
    }

    /// The caller holds the background mutation lease and has just gated this
    /// exact element. Consume the target so no retry can follow an AX error.
    ///
    /// 呼び出し元がバックグラウンド変更のリースを保持し、直前にこの要素の操作可否を
    /// 確認済み。AX エラー後に再試行されないよう、対象の所有権を消費する。
    ///
    /// 【補足】self を値で受け取る（move）ので、dispatch 後は RevealTarget を再利用できない。
    /// これにより「失敗したらもう一度」という二重スクロールを型レベルで防いでいる。
    /// 送信直前に、要素がまだ同じ pid・同じウィンドウに属しているかを再確認する
    /// （選択から送信までの間にウィンドウが閉じた／入れ替わった場合の誤操作防止）。
    /// 戻り値の i32 は AX API のエラーコード（0 = 成功）。
    pub unsafe fn dispatch(self, pid: i32, window_id: u32) -> Result<i32, &'static str> {
        if !belongs_to(self.element.ptr(), pid, window_id)
            || crate::windows::resolve_window_owner(pid, window_id)
                != crate::windows::WindowOwner::SamePid
        {
            return Err("The native scroll target no longer belongs to the requested window.");
        }
        Ok(perform_action(self.element.ptr(), "AXScrollToVisible"))
    }
}

// 【補足】要素が指定 pid のプロセスに属し、かつ指定ウィンドウ内にあるかを判定する。
// 別アプリや別ウィンドウの要素を誤ってスクロールしないための安全確認。
unsafe fn belongs_to(element: AXUIElementRef, pid: i32, window_id: u32) -> bool {
    let mut owner = 0;
    AXUIElementGetPid(element, &mut owner) == kAXErrorSuccess
        && owner == pid
        && super::exact_target::element_window_id(element) == Some(window_id)
}

unsafe fn children(element: AXUIElementRef) -> Vec<Element> {
    copy_children(element)
        .into_iter()
        .map(|p| Element(p as usize))
        .collect()
}

// 【補足】すべて有限値（NaN/無限大でない）かつ幅・高さが正の矩形だけを有効とみなす。
fn valid_rect(rect: Rect) -> bool {
    rect.iter().all(|v| v.is_finite()) && rect[2] > 0.0 && rect[3] > 0.0
}

// 【補足】2 つの矩形の重なり部分を返す（重ならなければ None）。スクロール領域とウィンドウの重なり＝実際に見えている範囲（viewport）の計算に使う。
fn intersect(a: Rect, b: Rect) -> Option<Rect> {
    if !valid_rect(a) || !valid_rect(b) {
        return None;
    }
    let left = a[0].max(b[0]);
    let top = a[1].max(b[1]);
    let right = (a[0] + a[2]).min(b[0] + b[2]);
    let bottom = (a[1] + a[3]).min(b[1] + b[3]);
    (right > left && bottom > top).then_some([left, top, right - left, bottom - top])
}

// 【補足】矩形が枠（frame）の direction 側の端からはみ出しているかを判定する。
// 後半の条件（高さ/幅が 1.5 以下の「細い線（sliver）」で端に張り付いているもの）は、
// Chromium などが画面外の行を枠の端に押し込めて（clamp して）報告するケースを「はみ出し」とみなすためのもの。
// 1.0 / 2.5 といった値は座標の誤差を吸収する余裕（ピクセル）。
fn past_edge([fx, fy, fw, fh]: Rect, direction: &str, [x, y, w, h]: Rect) -> bool {
    match direction {
        "down" => y + h > fy + fh + 1.0 || (h <= 1.5 && y >= fy + fh - 2.5),
        "up" => y < fy - 1.0 || (h <= 1.5 && y <= fy + 1.5),
        "right" => x + w > fx + fw + 1.0 || (w <= 1.5 && x >= fx + fw - 2.5),
        "left" => x < fx - 1.0 || (w <= 1.5 && x <= fx + 1.5),
        _ => false,
    }
}

// 【補足】direction の軸（上下 or 左右）について、矩形が枠のどちらかの端で切れているか。
// 「この要素はこの軸方向に中身がはみ出している＝スクロール可能なコンテナらしい」という判定に使う。
fn clips_axis(frame: Rect, direction: &str, rect: Rect) -> bool {
    let opposite = match direction {
        "down" => "up",
        "up" => "down",
        "left" => "right",
        "right" => "left",
        _ => return false,
    };
    past_edge(frame, direction, rect) || past_edge(frame, opposite, rect)
}

// 【補足】候補ノード（nodes: (矩形, 葉ノードか)）から、AXScrollToVisible を送る要素の添字を選ぶ。
// 選び方は 2 段階:
// 1. 通常ケース: viewport の direction 側の外にはみ出していて、かつ viewport に収まるサイズの要素のうち、
//    「端の位置」が目標位置（viewport の端 + distance）に最も近いものを選ぶ。
//    例: 下方向に 360px なら、下端が「viewport 下端 + 360」に最も近い行を表示させる。
// 2. 1 で見つからない場合（Chromium が画面外の行を高さ 1px 程度に潰して端に寄せて報告するケース）:
//    a. 現在見えている葉ノードの並びから、文書順で最後（上方向なら最初）の可視要素を求める。
//    b. それより先にある「端に潰された細い行（clamped）」を候補にする。
//    c. 可視要素の行間隔（pitch。開始位置の差の中央値、無ければ 40px）から、
//       distance が何行分に当たるかを計算し、その行番目の候補を選ぶ。
// 該当なしなら None（呼び出し側は別のスクロール手段にフォールバックする想定【推測】）。
fn pick_target(
    viewport: Rect,
    direction: &str,
    distance: f64,
    nodes: &[(Rect, bool)],
) -> Option<usize> {
    let [vx, vy, vw, vh] = viewport;
    let mut best: Option<(usize, f64)> = None;
    for (index, (rect, _)) in nodes.iter().enumerate() {
        let [x, y, w, h] = *rect;
        if w <= 1.5 || h <= 1.5 {
            continue;
        }
        let (edge, goal, beyond, fits) = match direction {
            "down" => (y + h, vy + vh + distance, y + h > vy + vh + 1.0, h <= vh),
            "up" => (y, vy - distance, y < vy - 1.0, h <= vh),
            "right" => (x + w, vx + vw + distance, x + w > vx + vw + 1.0, w <= vw),
            "left" => (x, vx - distance, x < vx - 1.0, w <= vw),
            _ => return None,
        };
        let gap = (edge - goal).abs();
        if beyond && fits && best.is_none_or(|(_, old)| gap < old) {
            best = Some((index, gap));
        }
    }
    if let Some((index, _)) = best {
        return Some(index);
    }
    let vertical = matches!(direction, "up" | "down");
    let sliver = |r: &Rect| if vertical { r[3] <= 1.5 } else { r[2] <= 1.5 };
    let visible: Vec<(usize, f64)> = nodes
        .iter()
        .enumerate()
        .filter(|(_, (r, leaf))| {
            *leaf
                && !sliver(r)
                && r[0] >= vx
                && r[1] >= vy
                && r[0] + r[2] <= vx + vw
                && r[1] + r[3] <= vy + vh
        })
        .map(|(index, (r, _))| (index, if vertical { r[1] } else { r[0] }))
        .collect();
    let forward = matches!(direction, "down" | "right");
    let visible_edge = if forward {
        visible.last()
    } else {
        visible.first()
    }
    .map(|(index, _)| *index);
    let mut clamped: Vec<usize> = nodes
        .iter()
        .enumerate()
        .filter(|(index, (rect, leaf))| {
            // AX can clamp an earlier row to the far edge. Respect the known
            // visible document order before revealing another row.
            // AX は前の行の位置を表示領域の端に丸めることがある。別の行を
            // 見える位置へ移動する前に、判明している文書内の表示順を尊重する。
            *leaf
                && sliver(rect)
                && past_edge(viewport, direction, *rect)
                && visible_edge.is_none_or(|edge| {
                    if forward {
                        *index > edge
                    } else {
                        *index < edge
                    }
                })
        })
        .map(|(index, _)| index)
        .collect();
    if clamped.is_empty() {
        return None;
    }
    if matches!(direction, "up" | "left") {
        clamped.reverse();
    }
    let mut starts: Vec<f64> = visible.into_iter().map(|(_, start)| start).collect();
    starts.sort_by(f64::total_cmp);
    starts.dedup_by(|a, b| (*a - *b).abs() < 2.0);
    let mut gaps: Vec<f64> = starts.windows(2).map(|p| p[1] - p[0]).collect();
    gaps.sort_by(f64::total_cmp);
    let pitch = gaps.get(gaps.len() / 2).copied().unwrap_or(40.0).max(8.0);
    let half = if vertical { vh } else { vw } / 2.0;
    let rows = ((distance - half) / pitch + 0.5).round().max(1.0) as usize;
    Some(clamped[rows.min(clamped.len()) - 1])
}

// 【補足】起点要素から親（AXParent）を最大 40 段辿り、スクロールを担うコンテナを探す。
// - AXScrollArea / AXWebArea に着いたら、それ（または途中で見つけた内側のコンテナ）を返す。
// - AXWindow / AXApplication まで来たらスクロール領域が無いので None。
// - 途中で「子要素が direction の軸ではみ出している要素」を見つけたら、より内側のスクロール対象として覚えておく
//   （例: Web ページ内の独立してスクロールする div）。そのとき CFRetain して参照を 1 つ増やすのは、
//   element 変数が次の親で上書きされ Drop（解放）されても inner 側の参照が生き残るようにするため。
unsafe fn scroll_container(
    mut element: Element,
    direction: &str,
    deadline: Instant,
) -> Option<(Element, String)> {
    let mut inner = None;
    for _ in 0..40 {
        if Instant::now() >= deadline {
            return None;
        }
        let role = copy_string_attr(element.ptr(), "AXRole")?;
        if matches!(role.as_str(), "AXScrollArea" | "AXWebArea") {
            return Some(inner.unwrap_or((element, role)));
        }
        if matches!(role.as_str(), "AXWindow" | "AXApplication") {
            return None;
        }
        if inner.is_none() {
            if let Some(frame) = element_screen_rect(element.ptr()).filter(|r| valid_rect(*r)) {
                let clipped = children(element.ptr()).iter().any(|child| {
                    element_screen_rect(child.ptr())
                        .filter(|r| valid_rect(*r))
                        .is_some_and(|r| clips_axis(frame, direction, r))
                });
                if clipped {
                    CFRetain(element.ptr() as CFTypeRef);
                    inner = Some((Element(element.0), role));
                }
            }
        }
        element = Element(copy_element_attr(element.ptr(), "AXParent")? as usize);
    }
    None
}

/// Select from one exact window. The supplied element remains retained by the
/// blocking caller; the returned target owns its own reference across awaits.
///
/// 指定された1つのウィンドウから選択する。渡された要素の参照はブロッキング処理の
/// 呼び出し元が保持し、返却する対象は await をまたぐ間も自身の参照を保持する。
///
/// 【補足】tools/scroll.rs から呼ばれる。処理の流れ:
/// 1. 引数の妥当性（矩形・距離・方向・ウィンドウの所有者が pid 本人か）を確認。
/// 2. 起点要素を決める（element 指定があればそれ、無ければ point 座標にある要素）。
/// 3. scroll_container() でスクロールコンテナを見つけ、ウィンドウと重なる部分を viewport とする。
/// 4. コンテナ配下を深さ優先で走査し、候補ノード（矩形と葉かどうか）を集める。
///    スクロール方向の反対側（すでに通り過ぎた側）にある要素の子孫は辿らずに省く。
///    締め切り 1 秒・訪問 4000 件・深さ 80 を超えたら諦めて None。
/// 5. pick_target() で対象を選び、最後にもう一度ウィンドウへの所属を確認して返す。
pub(crate) unsafe fn prepare(
    pid: i32,
    window_id: u32,
    element: Option<usize>,
    point: (f64, f64),
    window: Rect,
    direction: &str,
    distance: f64,
) -> Option<RevealTarget> {
    if !valid_rect(window)
        || !distance.is_finite()
        || distance <= 0.0
        || !matches!(direction, "up" | "down" | "left" | "right")
        || crate::windows::resolve_window_owner(pid, window_id)
            != crate::windows::WindowOwner::SamePid
    {
        return None;
    }
    let deadline = Instant::now() + Duration::from_secs(1);
    let start = if let Some(ptr) = element {
        CFRetain(ptr as CFTypeRef);
        Element(ptr)
    } else {
        if !point.0.is_finite()
            || !point.1.is_finite()
            || point.0 < window[0]
            || point.1 < window[1]
            || point.0 >= window[0] + window[2]
            || point.1 >= window[1] + window[3]
        {
            return None;
        }
        Element(element_at_screen_position(pid, point.0, point.1)? as usize)
    };
    if !belongs_to(start.ptr(), pid, window_id) {
        return None;
    }
    let (container, role) = scroll_container(start, direction, deadline)?;
    if !belongs_to(container.ptr(), pid, window_id) {
        return None;
    }
    let viewport = intersect(element_screen_rect(container.ptr())?, window)?;
    let mut stack: Vec<(Element, usize)> = children(container.ptr())
        .into_iter()
        .rev()
        .map(|child| (child, 1))
        .collect();
    let mut elements = Vec::new();
    let mut nodes = Vec::new();
    let mut visited = 0;
    while let Some((element, depth)) = stack.pop() {
        if Instant::now() >= deadline || visited >= 4_000 {
            return None;
        }
        visited += 1;
        let rect = element_screen_rect(element.ptr()).filter(|r| valid_rect(*r));
        let behind = rect.is_some_and(|[x, y, w, h]| match direction {
            "down" => y + h < viewport[1],
            "up" => y > viewport[1] + viewport[3],
            "right" => x + w < viewport[0],
            "left" => x > viewport[0] + viewport[2],
            _ => false,
        });
        let mut leaf = true;
        if !behind {
            let descendants = children(element.ptr());
            leaf = descendants.is_empty();
            if depth >= 80 && !leaf {
                return None;
            }
            stack.extend(
                descendants
                    .into_iter()
                    .rev()
                    .map(|child| (child, depth + 1)),
            );
        }
        if let Some(rect) = rect.filter(|_| !behind) {
            nodes.push((rect, leaf));
            elements.push(element);
        }
    }
    if Instant::now() >= deadline {
        return None;
    }
    let index = pick_target(viewport, direction, distance, &nodes)?;
    let target = elements.swap_remove(index);
    belongs_to(target.ptr(), pid, window_id).then_some(RevealTarget {
        element: target,
        container_role: role,
    })
}

#[cfg(test)]
mod tests {
    // 【補足】pick_target / past_edge / clips_axis / intersect は純粋な幾何計算なので、
    // 実際の AX API なしで矩形データだけを与えて検証している。
    use super::*;

    // 【補足】50px 間隔の行が並ぶリストで、上下左右それぞれ目標位置に最も近い行が選ばれること、
    // コンテナの端（それ以上進めない）では None になることを検証する。
    #[test]
    fn directional_rows_and_container_end() {
        let viewport = [0.0, 100.0, 800.0, 500.0];
        let nodes: Vec<_> = (-10..30)
            .map(|i| ([10.0, 100.0 + 50.0 * i as f64, 600.0, 40.0], true))
            .collect();
        assert_eq!(
            nodes[pick_target(viewport, "down", 360.0, &nodes).unwrap()].0[1],
            900.0
        );
        assert_eq!(
            nodes[pick_target(viewport, "up", 120.0, &nodes).unwrap()].0[1],
            0.0
        );
        assert_eq!(
            pick_target(
                viewport,
                "down",
                120.0,
                &[([0.0, 100.0, 800.0, 3000.0], false)]
            ),
            None
        );
        let columns: Vec<_> = (0..20)
            .map(|i| ([100.0 * i as f64, 200.0, 90.0, 40.0], true))
            .collect();
        assert_eq!(
            columns[pick_target(viewport, "right", 120.0, &columns).unwrap()].0[0],
            800.0
        );
        assert_eq!(pick_target(viewport, "left", 120.0, &columns), None);
    }

    // 【補足】Chromium のように画面外の行を高さ 1px で下端（y=889）に潰して報告するケース。
    // 行間隔 45px から distance を行数に換算して clamped 行の何番目を選ぶかを検証する。
    #[test]
    fn chromium_clamped_rows_and_inner_clip() {
        let viewport = [500.0, 290.0, 800.0, 600.0];
        let mut nodes: Vec<_> = (0..13)
            .map(|i| ([518.0, 301.0 + 45.0 * i as f64, 600.0, 41.0], true))
            .collect();
        let first = nodes.len();
        nodes.extend((0..100).map(|_| ([518.0, 889.0, 600.0, 1.0], true)));
        assert_eq!(
            pick_target(viewport, "down", 360.0, &nodes),
            Some(first + 1)
        );
        assert_eq!(
            pick_target(viewport, "down", 600.0, &nodes),
            Some(first + 6)
        );
        assert_eq!(pick_target(viewport, "up", 120.0, &nodes), None);
        assert!(past_edge(
            [0.0, 100.0, 300.0, 128.0],
            "down",
            [0.0, 227.0, 300.0, 1.0]
        ));
        assert!(!past_edge(
            [0.0, 100.0, 300.0, 128.0],
            "down",
            [0.0, 110.0, 300.0, 16.0]
        ));
    }

    // 【補足】viewport 計算は重なりがあり、かつ有限値のときだけ成立することを確認する。
    #[test]
    fn viewport_requires_finite_overlap() {
        assert_eq!(
            intersect([0.0, 0.0, 1000.0, 3000.0], [10.0, 50.0, 800.0, 600.0]),
            Some([10.0, 50.0, 800.0, 600.0])
        );
        assert_eq!(
            intersect([0.0, 0.0, 10.0, 10.0], [20.0, 20.0, 5.0, 5.0]),
            None
        );
        assert_eq!(
            intersect([0.0, 0.0, f64::INFINITY, 10.0], [0.0, 0.0, 5.0, 5.0]),
            None
        );
    }

    // 【補足】内側コンテナが下端までスクロール済みでも、上側にはみ出しがあれば
    // その軸のスクロールコンテナとして認識されること（clips_axis は両端を見る）を検証する。
    #[test]
    fn inner_container_at_its_end_still_owns_the_scroll_axis() {
        let frame = [0.0, 100.0, 300.0, 128.0];
        let clipped_above = [0.0, 100.0, 200.0, 1.0];
        assert!(!past_edge(frame, "down", clipped_above));
        assert!(clips_axis(frame, "down", clipped_above));
        assert!(clips_axis(frame, "up", clipped_above));
        let clipped_right = [299.0, 110.0, 1.0, 16.0];
        assert!(!clips_axis(frame, "down", clipped_right));
        assert!(clips_axis(frame, "left", clipped_right));
    }

    // 【補足】文書順で可視要素より「前」にある細い行は、端に潰されていても対象にしない
    // （表示順を逆行してスクロールしてしまうのを防ぐ）ことを、下方向・上方向の両方で検証する。
    #[test]
    fn wrong_edge_slivers_cannot_reverse_the_visible_document_order() {
        let viewport = [144.0, 320.0, 360.0, 120.0];
        let mut nodes = vec![
            ([154.0, 439.0, 143.0, 1.0], true),
            ([154.0, 320.0, 143.0, 10.0], true),
            ([154.0, 344.0, 140.0, 18.0], true),
            ([154.0, 376.0, 143.0, 18.0], true),
            ([154.0, 408.0, 260.0, 24.0], true),
        ];
        assert_eq!(pick_target(viewport, "down", 120.0, &nodes), None);
        nodes.push(([154.0, 439.0, 143.0, 1.0], true));
        assert_eq!(pick_target(viewport, "down", 120.0, &nodes), Some(5));

        let mut mirrored = vec![
            ([154.0, 320.0, 143.0, 10.0], true),
            ([154.0, 344.0, 140.0, 18.0], true),
            ([154.0, 320.0, 143.0, 1.0], true),
        ];
        assert_eq!(pick_target(viewport, "up", 120.0, &mirrored), None);
        mirrored.insert(0, ([154.0, 320.0, 143.0, 1.0], true));
        assert_eq!(pick_target(viewport, "up", 120.0, &mirrored), Some(0));
    }

    // 【補足】可視要素が 1 つも無い（順序の手がかりが無い）場合は、従来どおり潰れた行を選ぶことを確認する。
    #[test]
    fn unanchored_clamped_geometry_retains_its_existing_behavior() {
        let viewport = [144.0, 320.0, 360.0, 120.0];
        assert_eq!(
            pick_target(
                viewport,
                "down",
                120.0,
                &[([154.0, 439.0, 143.0, 1.0], true)]
            ),
            Some(0)
        );
    }
}

//! Native-window ↔ CDP-target correlation (pure, side-effect free).
//!
//! The native entrypoint is `pid + window_id`. CDP exposes page targets
//! (tabs), each mappable to a CDP window via `Browser.getWindowForTarget`
//! + `Browser.getWindowBounds`. Correlation is unique-or-refuse:
//!
//! 1. Collapse page targets to one representative per proven CDP window;
//!    tabs are not independent native-window candidates.
//! 2. Filter candidates whose CDP window bounds match the native bounds
//!    within `tolerance` device pixels.
//! 3. Exactly one bounds match → **Exact** binding.
//! 4. Multiple distinct CDP windows can share maximized bounds. One unique
//!    active-tab title match disambiguates them; duplicate or absent title
//!    matches remain ambiguous.
//! 5. No bounds match → a unique title match degrades to **Heuristic**
//!    (read-only); otherwise **None**.
//!
//! ネイティブウィンドウと CDP ターゲットを対応付ける。副作用のない純粋な処理である。
//!
//! ネイティブ側の指定には `pid + window_id` を使う。CDP はページターゲット
//! （タブ）を公開しており、それぞれ `Browser.getWindowForTarget` と
//! 次のメソッドで CDP ウィンドウに対応付けられる。
//! さらに `Browser.getWindowBounds` を使う。一意に
//! 対応を確認できなければ拒否する手順は次のとおり。
//!
//! 1. 同一と確認できた CDP ウィンドウごとにページターゲットを一つの代表に
//! まとめる。タブを、それぞれ別のネイティブウィンドウの候補とはみなさない。
//! 2. CDP ウィンドウの境界が、ネイティブの境界と
//! `tolerance` デバイスピクセル以内で一致する候補に絞る。
//! 3. 境界の一致する候補が一つだけなら、バインディングの確度は Exact。
//! 4. 最大化した複数の CDP ウィンドウが同じ境界を持つことがある。
//! アクティブタブのタイトルで一つだけ一致すれば区別できる。
//! 同じタイトルが複数ある場合や一致しない場合は、あいまいなままである。
//! 5. 境界が一致しない場合、タイトルが一つだけ一致すれば
//! 確度を Heuristic（読み取り専用）に落とす。それ以外は None。

use super::types::{BindingQuality, NativeWindowInfo, Rect};

/// One CDP page target with its resolved CDP window geometry.
///
/// 解決済みの CDP ウィンドウの位置とサイズを持つ、一つの CDP ページターゲット。
#[derive(Debug, Clone, PartialEq)]
pub struct CdpWindowCandidate {
    pub cdp_target_id: String,
    /// Absent only when an embedded Chromium endpoint does not implement
    /// Browser.getWindowForTarget. Core may use the bounded single-page /
    /// single-native-window fallback in that case.
    ///
    /// 埋め込みの Chromium エンドポイントが Browser.getWindowForTarget を実装し
    /// ていない場合だけ値がない。その場合、コアはページとネイティブウィンドウが
    /// 一つずつであることを条件に、限られた代替手段を利用できる。
    pub cdp_window_id: Option<i64>,
    pub title: String,
    pub url: String,
    pub bounds: Option<Rect>,
}

/// Outcome of correlating one native window against the CDP candidates.
///
/// 一つのネイティブウィンドウと各 CDP 候補を照合した結果。
#[derive(Debug, Clone, PartialEq)]
pub enum BindingOutcome {
    Bound {
        candidate: CdpWindowCandidate,
        quality: BindingQuality,
    },
    /// Multiple candidates survived; refuse rather than guess. Carries
    /// only the count so native CDP target ids never escape the core.
    ///
    /// 候補が複数残った場合は推測で選ばず拒否する。CDP 自体の
    /// ターゲット ID をコアの外に出さないよう、候補の数だけを持つ。
    Ambiguous(usize),
    /// Nothing correlates at all.
    ///
    /// 対応する候補が一つもない。
    None,
}

/// Select the bounded fallback for embedded Chromium endpoints that omit the
/// Browser window APIs. Exactness comes from two independent cardinality
/// proofs: one CDP page and exactly one native window for the endpoint owner.
///
/// Browser ドメインのウィンドウ API がない埋め込み Chromium エンドポイント向けに、制限付きの
/// 代替経路を選ぶ。対象を厳密に判定する根拠は独立した二つの件数確認で、CDP ページが一つ、
/// エンドポイントの所有者のネイティブウィンドウがちょうど一つであることを確かめる。
pub fn embedded_single_page_candidate(
    candidates: &[CdpWindowCandidate],
    is_only_exact_native_window: Option<bool>,
) -> Option<CdpWindowCandidate> {
    let candidate = candidates.first()?;
    (candidates.len() == 1
        && candidate.cdp_window_id.is_none()
        && candidate.bounds.is_none()
        && is_only_exact_native_window == Some(true))
    .then(|| candidate.clone())
}

/// Select the only CDP window when the platform independently attests that the
/// endpoint owner has exactly one native window. This remains exact when a
/// tiling compositor overrides Chromium's requested bounds: one owned native
/// window and one owned CDP window form a proven one-to-one mapping.
///
/// エンドポイントの所有者にネイティブウィンドウが一つしかないとプラットフォーム側で
/// 独立に確認できれば、唯一の CDP ウィンドウを選ぶ。タイル型コンポジターが Chromium の
/// 要求したウィンドウ境界を上書きしても、所有が確認されたネイティブウィンドウ
/// 一つと CDP ウィンドウ一つの対応は一対一なので、確度は Exact のままとなる。
pub fn cardinality_exact_candidate(
    native_title: &str,
    candidates: &[CdpWindowCandidate],
    is_only_exact_native_window: Option<bool>,
) -> Option<CdpWindowCandidate> {
    if is_only_exact_native_window != Some(true) {
        return None;
    }
    if let Some(candidate) = embedded_single_page_candidate(candidates, Some(true)) {
        return Some(candidate);
    }
    let representatives = window_representatives(native_title, candidates);
    (representatives.len() == 1 && representatives[0].cdp_window_id.is_some())
        .then(|| representatives[0].clone())
}

/// Whether the native window title plausibly displays this tab's title.
/// Browsers render "<tab title> - <product>", so containment (not
/// equality) is the tie-break; empty tab titles never match.
///
/// ネイティブウィンドウのタイトルに、このタブのタイトルが表示されていると判断できるか。
/// ブラウザーは「タブのタイトル - 製品名」の形式で表示するため、候補を絞る際は文字列全体の
/// 一致ではなく、タイトルを含むかどうかを使う。空のタブタイトルは一致とみなさない。
fn title_matches(native_title: &str, candidate_title: &str) -> bool {
    !candidate_title.is_empty() && native_title.contains(candidate_title)
}

/// Prove the selected page in one already-correlated browser window without
/// activating a target. Chromium exposes the native window title but no
/// browser-level selected-tab bit. A unique title match is therefore proof;
/// duplicate, empty, absent, or substring-colliding titles remain unknown.
/// Embedded single-page endpoints are selected by cardinality.
///
/// すでに対応付けたブラウザーウィンドウ内で、ターゲットをアクティブにせず、どの
/// ページが選択されているかを確かめる。Chromium はネイティブウィンドウのタイトルを
/// 公開するが、ブラウザーレベルではタブの選択状態を示すビットはない。タイトルが
/// 一つだけ一致すれば選択の根拠となる一方、重複、空、一致なし、部分文字列の衝突の場合
/// は不明のままとする。埋め込みの単一ページエンドポイントは件数から選択を確定できる。
pub fn selected_tab_target_id<'a>(
    native_title: &str,
    candidates: &'a [CdpWindowCandidate],
    cdp_window_id: Option<i64>,
) -> Option<&'a str> {
    let tabs = candidates
        .iter()
        .filter(|candidate| match cdp_window_id {
            Some(window_id) => candidate.cdp_window_id == Some(window_id),
            None => candidate.cdp_window_id.is_none(),
        })
        .collect::<Vec<_>>();

    if cdp_window_id.is_none() {
        return (tabs.len() == 1).then(|| tabs[0].cdp_target_id.as_str());
    }

    let title_hits = tabs
        .into_iter()
        .filter(|candidate| title_matches(native_title, &candidate.title))
        .collect::<Vec<_>>();
    (title_hits.len() == 1).then(|| title_hits[0].cdp_target_id.as_str())
}

/// Reduce page targets to one representative per proven CDP window.
/// The representative prefers a tab title displayed by the native
/// window, but its target id is only a handle for the selected window;
/// the engine retains every original page target as a tab capability.
/// Candidates without a CDP window id remain independent because they
/// cannot prove they share a native surface.
///
/// 同一と確認できた CDP ウィンドウごとに、ページターゲットを一つの代表に
/// まとめる。ネイティブウィンドウで表示中のタイトルを持つタブを優先するが、
/// そのターゲット ID は選んだウィンドウのハンドルにすぎない。エンジンは元の
/// ページターゲットをすべてタブの操作権限として保持する。CDP ウィンドウ ID が
/// ない候補は同じネイティブ画面を共有すると証明できないため、別々に残す。
fn window_representatives(
    native_title: &str,
    candidates: &[CdpWindowCandidate],
) -> Vec<CdpWindowCandidate> {
    let mut representatives: Vec<CdpWindowCandidate> = Vec::new();
    for candidate in candidates {
        let Some(window_id) = candidate.cdp_window_id else {
            representatives.push(candidate.clone());
            continue;
        };
        match representatives
            .iter_mut()
            .find(|existing| existing.cdp_window_id == Some(window_id))
        {
            Some(existing)
                if !title_matches(native_title, &existing.title)
                    && title_matches(native_title, &candidate.title) =>
            {
                *existing = candidate.clone();
            }
            Some(_) => {}
            None => representatives.push(candidate.clone()),
        }
    }
    representatives
}

/// Correlate `native` against `candidates` with unique-or-refuse
/// semantics. `tolerance` is in device pixels (see [`Rect::approx_eq`]).
///
/// `native` と `candidates` を照合し、一意に確定できない場合は拒否する。
/// `tolerance` の単位はデバイスピクセル（[`Rect::approx_eq`] を参照）。
pub fn correlate(
    native: &NativeWindowInfo,
    candidates: &[CdpWindowCandidate],
    tolerance: f64,
) -> BindingOutcome {
    let candidates = window_representatives(&native.title, candidates);
    let bounds_matches: Vec<&CdpWindowCandidate> = if native.geometry_exact {
        candidates
            .iter()
            .filter(|c| {
                c.bounds
                    .is_some_and(|bounds| bounds.approx_eq(&native.bounds, tolerance))
            })
            .collect()
    } else {
        Vec::new()
    };

    match bounds_matches.len() {
        1 if bounds_matches[0].cdp_window_id.is_some() => BindingOutcome::Bound {
            candidate: bounds_matches[0].clone(),
            quality: BindingQuality::Exact,
        },
        1 => BindingOutcome::None,
        0 => {
            // No geometric evidence — title-only fallback is heuristic
            // and therefore read-only downstream.
            // 座標による裏付けがない場合、タイトルだけの照合は
            // 推定にとどまり、後続の操作も読み取り専用となる。
            let title_hits: Vec<&CdpWindowCandidate> = candidates
                .iter()
                .filter(|c| title_matches(&native.title, &c.title))
                .collect();
            match title_hits.len() {
                1 => BindingOutcome::Bound {
                    candidate: title_hits[0].clone(),
                    quality: BindingQuality::Heuristic,
                },
                count if count > 1 => BindingOutcome::Ambiguous(count),
                _ => BindingOutcome::None,
            }
        }
        _ => {
            let title_hits = bounds_matches
                .iter()
                .filter(|candidate| title_matches(&native.title, &candidate.title))
                .collect::<Vec<_>>();
            match title_hits.as_slice() {
                [candidate] if candidate.cdp_window_id.is_some() => BindingOutcome::Bound {
                    candidate: (**candidate).clone(),
                    quality: BindingQuality::Exact,
                },
                _ => BindingOutcome::Ambiguous(bounds_matches.len()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::types::{NativeOwnershipMethod, NativeOwnershipProof};

    fn native(title: &str, bounds: Rect) -> NativeWindowInfo {
        NativeWindowInfo {
            pid: 42,
            window_id: 7,
            title: title.into(),
            bounds,
            geometry_exact: true,
            ownership: NativeOwnershipProof {
                method: NativeOwnershipMethod::WindowServerOwner,
                owner_pid: 42,
                detail: None,
            },
        }
    }

    fn cand(id: &str, title: &str, bounds: Rect) -> CdpWindowCandidate {
        CdpWindowCandidate {
            cdp_target_id: id.into(),
            cdp_window_id: Some(1),
            title: title.into(),
            url: format!("https://example.test/{id}"),
            bounds: Some(bounds),
        }
    }

    fn embedded_cand(id: &str, title: &str) -> CdpWindowCandidate {
        CdpWindowCandidate {
            cdp_target_id: id.into(),
            cdp_window_id: None,
            title: title.into(),
            url: format!("file:///fixture/{id}"),
            bounds: None,
        }
    }

    const B: Rect = Rect {
        x: 100.0,
        y: 50.0,
        width: 1200.0,
        height: 800.0,
    };
    const OTHER: Rect = Rect {
        x: 900.0,
        y: 400.0,
        width: 640.0,
        height: 480.0,
    };

    #[test]
    fn unique_bounds_match_is_exact() {
        let n = native("Docs - Chrome", B);
        let cands = [cand("t1", "Docs", B), cand("t2", "Mail", OTHER)];
        match correlate(&n, &cands, 4.0) {
            BindingOutcome::Bound { candidate, quality } => {
                assert_eq!(candidate.cdp_target_id, "t1");
                assert_eq!(quality, BindingQuality::Exact);
            }
            other => panic!("expected exact bound, got {other:?}"),
        }
    }

    #[test]
    fn bounds_within_tolerance_still_match() {
        let n = native("Docs - Chrome", B);
        let shifted = Rect {
            x: B.x + 3.0,
            y: B.y - 3.0,
            ..B
        };
        let cands = [cand("t1", "Docs", shifted)];
        assert!(matches!(
            correlate(&n, &cands, 4.0),
            BindingOutcome::Bound {
                quality: BindingQuality::Exact,
                ..
            }
        ));
        // Same shift with a tighter tolerance → no geometric evidence,
        // and the title still rescues it as heuristic only.
        // ずれの量が同じでも許容差を狭めると、座標による裏付けはなくなる。
        // タイトルにより照合自体は成立するが、確度は Heuristic に限られる。
        assert!(matches!(
            correlate(&n, &cands, 2.0),
            BindingOutcome::Bound {
                quality: BindingQuality::Heuristic,
                ..
            }
        ));
    }

    #[test]
    fn outer_window_rect_restores_exact_match_when_visible_frame_is_inset() {
        let outer = B;
        let visible_frame = Rect {
            x: B.x + 8.0,
            y: B.y,
            width: B.width - 16.0,
            height: B.height - 8.0,
        };
        let candidate = cand("t1", "Docs", outer);

        assert!(matches!(
            correlate(
                &native("Docs - Chrome", visible_frame),
                std::slice::from_ref(&candidate),
                8.0
            ),
            BindingOutcome::Bound {
                quality: BindingQuality::Heuristic,
                ..
            }
        ));
        assert!(matches!(
            correlate(&native("Docs - Chrome", outer), &[candidate], 8.0),
            BindingOutcome::Bound {
                quality: BindingQuality::Exact,
                ..
            }
        ));
    }

    #[test]
    fn multiple_tabs_in_one_window_are_one_exact_candidate() {
        // Multiple page targets are tabs, not competing native windows.
        // 複数のページターゲットは複数のタブに当たるもの
        // で、別々のネイティブウィンドウの候補ではない。
        let n = native("Checkout — Shop - Chrome", B);
        let cands = [cand("t1", "Checkout — Shop", B), cand("t2", "Cart", B)];
        match correlate(&n, &cands, 4.0) {
            BindingOutcome::Bound { candidate, quality } => {
                assert_eq!(candidate.cdp_target_id, "t1");
                assert_eq!(quality, BindingQuality::Exact);
            }
            other => panic!("expected tie-broken exact bound, got {other:?}"),
        }
    }

    #[test]
    fn same_title_tabs_in_one_window_are_still_one_exact_candidate() {
        let n = native("Checkout - Chrome", B);
        let cands = [cand("t1", "Checkout", B), cand("t2", "Checkout", B)];
        assert!(matches!(
            correlate(&n, &cands, 4.0),
            BindingOutcome::Bound {
                quality: BindingQuality::Exact,
                ..
            }
        ));
    }

    #[test]
    fn selected_tab_requires_one_unique_native_title_match() {
        let tabs = [cand("first", "Checkout", B), cand("second", "Cart", B)];
        assert_eq!(
            selected_tab_target_id("Cart - Chrome", &tabs, Some(1)),
            Some("second")
        );

        let duplicate_titles = [cand("first", "Checkout", B), cand("second", "Checkout", B)];
        assert_eq!(
            selected_tab_target_id("Checkout - Chrome", &duplicate_titles, Some(1)),
            None
        );

        let substring_collision = [cand("first", "Mail", B), cand("second", "Mail Inbox", B)];
        assert_eq!(
            selected_tab_target_id("Mail Inbox - Chrome", &substring_collision, Some(1)),
            None
        );

        let empty_titles = [cand("first", "", B), cand("second", "", B)];
        assert_eq!(
            selected_tab_target_id("Chrome", &empty_titles, Some(1)),
            None
        );
    }

    #[test]
    fn embedded_single_page_is_selected_by_cardinality_only() {
        let one = [embedded_cand("only", "Fixture")];
        assert_eq!(selected_tab_target_id("Fixture", &one, None), Some("only"));

        let two = [
            embedded_cand("first", "Fixture"),
            embedded_cand("second", "Fixture"),
        ];
        assert_eq!(selected_tab_target_id("Fixture", &two, None), None);
    }

    #[test]
    fn unique_title_disambiguates_distinct_maximized_windows_with_shared_bounds() {
        let n = native("Docs - Chrome", B);
        let mut other_window = cand("t2", "Docs", B);
        other_window.cdp_window_id = Some(2);
        let cands = [cand("t1", "Mail", B), other_window];
        match correlate(&n, &cands, 4.0) {
            BindingOutcome::Bound { candidate, quality } => {
                assert_eq!(candidate.cdp_target_id, "t2");
                assert_eq!(quality, BindingQuality::Exact);
            }
            other => panic!("expected title-disambiguated exact bound, got {other:?}"),
        }
    }

    #[test]
    fn duplicate_titles_keep_distinct_maximized_windows_ambiguous() {
        let n = native("Docs - Chrome", B);
        let mut other_window = cand("t2", "Docs", B);
        other_window.cdp_window_id = Some(2);
        assert_eq!(
            correlate(&n, &[cand("t1", "Docs", B), other_window], 4.0),
            BindingOutcome::Ambiguous(2)
        );
    }

    #[test]
    fn geometry_without_a_cdp_window_id_is_not_exact() {
        let n = native("Docs - Chrome", B);
        let mut candidate = cand("t1", "Docs", B);
        candidate.cdp_window_id = None;
        assert_eq!(correlate(&n, &[candidate], 4.0), BindingOutcome::None);
    }

    #[test]
    fn no_bounds_match_with_unique_title_is_heuristic() {
        let n = native("Docs - Chrome", B);
        let cands = [cand("t1", "Docs", OTHER), cand("t2", "Mail", OTHER)];
        assert!(matches!(
            correlate(&n, &cands, 4.0),
            BindingOutcome::Bound {
                quality: BindingQuality::Heuristic,
                ..
            }
        ));
    }

    #[test]
    fn singleton_native_and_cdp_windows_are_exact_by_cardinality() {
        let candidates = [cand("t1", "Docs", B), cand("t2", "Mail", B)];
        let selected = cardinality_exact_candidate("Docs - Chrome", &candidates, Some(true))
            .expect("one native window and one CDP window must correlate");
        assert_eq!(selected.cdp_window_id, Some(1));
        assert_eq!(selected.cdp_target_id, "t1");
        assert!(cardinality_exact_candidate("Docs - Chrome", &candidates, Some(false)).is_none());
    }

    #[test]
    fn cardinality_never_picks_between_multiple_cdp_windows() {
        let mut second = cand("t2", "Docs", B);
        second.cdp_window_id = Some(2);
        assert!(cardinality_exact_candidate(
            "Docs - Chrome",
            &[cand("t1", "Docs", B), second],
            Some(true)
        )
        .is_none());
    }

    #[test]
    fn duplicate_title_only_matches_are_ambiguous() {
        let n = native("Docs - Chrome", B);
        let mut second = cand("t2", "Docs", OTHER);
        second.cdp_window_id = Some(2);
        assert_eq!(
            correlate(&n, &[cand("t1", "Docs", OTHER), second], 4.0),
            BindingOutcome::Ambiguous(2)
        );
    }

    #[test]
    fn unattested_geometry_never_mints_an_exact_binding() {
        let mut n = native("Docs - Chrome", B);
        n.geometry_exact = false;
        let cands = [cand("t1", "Docs", B)];
        assert!(matches!(
            correlate(&n, &cands, 4.0),
            BindingOutcome::Bound {
                quality: BindingQuality::Heuristic,
                ..
            }
        ));
    }

    #[test]
    fn embedded_fallback_requires_both_singleton_proofs() {
        let one = [embedded_cand("t1", "Fixture")];
        assert_eq!(
            embedded_single_page_candidate(&one, Some(true))
                .map(|candidate| candidate.cdp_target_id),
            Some("t1".to_owned())
        );
        assert!(embedded_single_page_candidate(&one, Some(false)).is_none());
        assert!(embedded_single_page_candidate(&one, None).is_none());
        let two = [embedded_cand("t1", "Fixture"), embedded_cand("t2", "Other")];
        assert!(embedded_single_page_candidate(&two, Some(true)).is_none());
        assert!(embedded_single_page_candidate(&[cand("t1", "Fixture", B)], Some(true)).is_none());
    }

    #[test]
    fn no_evidence_at_all_is_none() {
        let n = native("Spreadsheet - Chrome", B);
        let cands = [cand("t1", "Docs", OTHER), cand("t2", "Mail", OTHER)];
        assert_eq!(correlate(&n, &cands, 4.0), BindingOutcome::None);
        assert_eq!(correlate(&n, &[], 4.0), BindingOutcome::None);
    }

    #[test]
    fn empty_candidate_titles_never_title_match() {
        // An about:blank tab with an empty title must not win a
        // containment tie-break (every string contains "").
        // 空文字列はどの文字列にも含まれるため、タイトルが空の about:blank
        // タブを、部分文字列による候補選択で採用してはならない。
        let n = native("Docs - Chrome", B);
        let cands = [cand("t1", "", B), cand("t2", "Docs", B)];
        match correlate(&n, &cands, 4.0) {
            BindingOutcome::Bound { candidate, quality } => {
                assert_eq!(candidate.cdp_target_id, "t2");
                assert_eq!(quality, BindingQuality::Exact);
            }
            other => panic!("expected t2 exact, got {other:?}"),
        }
    }
}

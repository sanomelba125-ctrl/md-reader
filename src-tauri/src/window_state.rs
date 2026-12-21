//! 窗口位置、尺寸与最大化状态的记忆（第十一轮 `S2`，零插件）。
//!
//! 存在现有 SQLite 的 `ui_kv` 表里，键名 [`BOUNDS_KEY`]。**有意不进
//! [`crate::commands::UI_STATE_KEYS`]**：那份白名单是「前端会读写的偏好」，
//! 而窗口几何只有 Rust 侧读写；塞进去会让前端 `snapshot()` 少一个键、
//! 那条一一对应的单测直接挂。
//!
//! 三个 Windows 上一定会踩的坑（都在本模块里挡掉）：
//!
//! 1. **最小化时坐标是假的**：`outer_position()` 返回 `(-32000, -32000)`，
//!    尺寸返回 `(160, 28)`。原样存下来，下次启动窗口就飞到屏幕外。
//! 2. **拔掉副屏后坐标仍在**：上次在副屏 `x = 2400` 的位置，笔记本单独用
//!    时那个坐标不存在了，窗口恢复后「打开了但看不见」。所以恢复前必须
//!    用 `bounds_visible_on_any_monitor` 验一遍。
//! 3. **最大化时读到的尺寸是全屏尺寸**：直接存会把「恢复时的正常窗口大小」
//!    永久覆盖成全屏。所以最大化时只写 `maximized: true`，`x/y/width/height`
//!    保留上一次非最大化时的值。

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use crate::state::AppState;

/// 窗口几何在 `ui_kv` 里的键名。
pub const BOUNDS_KEY: &str = "windowBounds";

/// 窗口最小尺寸，必须与 `tauri.conf.json` 的 `minWidth`/`minHeight` 一致。
///
/// 恢复时小于这个值说明记录已损坏（或来自另一套配置），宁可丢弃。
pub const MIN_W: u32 = 620;
pub const MIN_H: u32 = 420;

/// 小于这个值的坐标视为「Windows 的假坐标」。
///
/// 最小化时是 `-32000`；`-16000` 留了足够余量——多显示器最左能到
/// `-7680` 量级（8K 横排三屏），再往左不是真实位置。
const HIDDEN_COORD: i32 = -16_000;

/// 两次落盘之间的最小间隔（`CloseRequested` 除外）。
pub const FLUSH_INTERVAL: Duration = Duration::from_millis(500);

/// 记下来的窗口几何。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

impl WindowBounds {
    /// 这个几何值是否可信（挡掉最小化假坐标与明显损坏的尺寸）。
    ///
    /// 只判断「值本身可信」，不判断「是否在屏幕上」——后者要看显示器列表。
    pub fn is_plausible(&self) -> bool {
        self.x > HIDDEN_COORD
            && self.y > HIDDEN_COORD
            && self.width >= MIN_W
            && self.height >= MIN_H
    }
}

/// 把窗口报告出来的原始几何过一遍滤网。
///
/// `minimized` 为真时直接返回 `None`：Windows 在最小化状态下报的一切位置
/// 与尺寸都不可信，此时唯一正确的做法是**什么都不记**。
pub fn usable_geometry(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    minimized: bool,
) -> Option<(i32, i32, u32, u32)> {
    if minimized {
        return None;
    }
    let b = WindowBounds {
        x,
        y,
        width,
        height,
        maximized: false,
    };
    if !b.is_plausible() {
        return None;
    }
    Some((x, y, width, height))
}

/// 一个矩形（全部用 `i64` 存，负坐标与大尺寸都不会溢出）。
///
/// 单独抽出来是因为「窗口可见性」要拿**两个**不同的窗口内切矩形（标题栏条、
/// 本体探针块）去和每台显示器比。用结构体传参还能让 `overlaps` 只有两个参数，
/// 不必为了讨好 clippy 的 `too_many_arguments` 把八个整数硬塞成元组。
#[derive(Debug, Clone, Copy)]
struct Rect {
    x: i64,
    y: i64,
    w: i64,
    h: i64,
}

impl Rect {
    fn new(x: i32, y: i32, w: u32, h: u32) -> Self {
        Self {
            x: i64::from(x),
            y: i64::from(y),
            w: i64::from(w),
            h: i64::from(h),
        }
    }

    /// 与另一个矩形的交集面积（无交集时宽/高为 0）。
    fn intersect(&self, other: &Rect) -> Rect {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let right = (self.x + self.w).min(other.x + other.w);
        let bottom = (self.y + self.h).min(other.y + other.h);
        Rect {
            x,
            y,
            w: (right - x).max(0),
            h: (bottom - y).max(0),
        }
    }

    /// 严格相交：边贴边不算（否则「窗口紧贴副屏右边缘」会被误判为可见）。
    fn overlaps(&self, other: &Rect) -> bool {
        self.x < other.x + other.w
            && other.x < self.x + self.w
            && self.y < other.y + other.h
            && other.y < self.y + self.h
    }
}

/// 这个窗口位置还能不能被用户看到。
///
/// 判据有两条，命中任一即算可见：
/// 1. **标题栏中间那一条**（`x+60 .. x+w-60`，`y+10 .. y+40`）与某台显示器相交——
///    这条保证用户能抓到标题栏把窗口拖回来；
/// 2. **窗口本体至少有 120×60 露在某台显示器上**——覆盖「标题栏刚好卡在
///    屏幕上方、但内容可见」这种最大化前的临界情形。
///
/// 两条都不成立说明副屏被拔了（或记录损坏），调用方应该改成居中。
pub fn bounds_visible_on_any_monitor(b: &WindowBounds, monitors: &[(i32, i32, u32, u32)]) -> bool {
    // 窗口很窄时 `width - 120` 会下溢，`.max(120)` 保证探针区域永远非空。
    let title_w = b.width.saturating_sub(120).max(120);
    let title_bar = Rect::new(b.x + 60, b.y + 10, title_w, 30);
    // 判据二用**整个窗口**去求交，而不是在窗口左上角钉一个 120×60 的探针块。
    // 后者只看左上角：窗口 `y = -800, height = 860` 时底部还有 60px 露在屏内，
    // 用户明明看得见，却会被判成「不可见」然后被挪到屏幕中央。
    let body = Rect::new(b.x, b.y, b.width, b.height);

    for &(mx, my, mw, mh) in monitors {
        let screen = Rect::new(mx, my, mw, mh);
        if title_bar.overlaps(&screen) {
            return true;
        }
        let visible = body.intersect(&screen);
        if visible.w >= 120 && visible.h >= 60 {
            return true;
        }
    }
    false
}

/// 启动时该拿记录怎么办。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestorePlan {
    /// 位置与尺寸都可用：照原样恢复（`maximized` 为真时恢复后再最大化）。
    Full(WindowBounds),
    /// 位置不可用（副屏拔了 / 数据损坏）：只用一个合法尺寸，然后居中。
    Centered { width: u32, height: u32 },
    /// 根本没有记录，什么都不做（交给 `tauri.conf.json` 的初始值）。
    Nothing,
}

/// 决定启动时怎么摆放窗口。**纯函数**，显示器列表由调用方注入，便于单测。
pub fn plan_restore(saved: Option<WindowBounds>, monitors: &[(i32, i32, u32, u32)]) -> RestorePlan {
    let Some(b) = saved else {
        return RestorePlan::Nothing;
    };
    if !b.is_plausible() {
        // 记录本身就不合法：只能保尺寸，位置交给系统居中。
        return RestorePlan::Centered {
            width: b.width.max(MIN_W),
            height: b.height.max(MIN_H),
        };
    }
    if monitors.is_empty() {
        // 一台显示器都读不到（远程桌面刚连上、驱动还没就绪）：
        // 这时候「可见性」无从判断，按可用处理——总比把窗口扔到角落强。
        return RestorePlan::Full(b);
    }
    if bounds_visible_on_any_monitor(&b, monitors) {
        RestorePlan::Full(b)
    } else {
        RestorePlan::Centered {
            width: b.width,
            height: b.height,
        }
    }
}

/// 落盘节流器。
///
/// 拖动 / 缩放窗口会连续触发几十个 `Moved` / `Resized` 事件，每帧写一次
/// SQLite 是拿磁盘换流畅度。这里攒着最新值，只有「距上次落盘 ≥
/// [`FLUSH_INTERVAL`]」或调用方强制（`CloseRequested`）时才真的写。
///
/// 时间由调用方注入（`now: Instant`），所以单测不用 sleep。
#[derive(Debug, Default)]
pub struct BoundsRecorder {
    pending: Option<WindowBounds>,
    last_flush: Option<Instant>,
}

impl BoundsRecorder {
    pub fn new() -> Self {
        Self::default()
    }

    /// 记一次几何。
    ///
    /// 返回值是「现在应该立刻落盘吗」——`true` 时调用方取 [`take`](Self::take)
    /// 拿值去写库。`force` 用于关闭窗口这种「最后一次必写」的场景。
    pub fn observe(&mut self, bounds: WindowBounds, now: Instant, force: bool) -> bool {
        self.pending = Some(bounds);
        let due = match self.last_flush {
            None => true,
            Some(t) => now.duration_since(t) >= FLUSH_INTERVAL,
        };
        if force || due {
            self.last_flush = Some(now);
            true
        } else {
            false
        }
    }

    /// 取走待落盘的值（取走后清空）。
    pub fn take(&mut self) -> Option<WindowBounds> {
        self.pending.take()
    }

    /// 还有没有没写下去的东西（供「关闭时补一次」判断）。
    pub fn has_pending(&self) -> bool {
        self.pending.is_some()
    }
}

/* ============================== 存取 ============================== */

/// 从 `ui_kv` 读回上次的几何。
///
/// 读失败 / JSON 坏掉一律当「没有记录」：窗口位置不值得让用户看到一个报错框。
pub fn load(state: &AppState) -> Option<WindowBounds> {
    let raw = state.with_store(|s| s.ui_get(BOUNDS_KEY)).ok().flatten()?;
    serde_json::from_str::<WindowBounds>(&raw).ok()
}

/// 写回 `ui_kv`。失败只记 warn —— 这次位置没记住而已，不该影响关闭窗口。
pub fn save(state: &AppState, b: &WindowBounds) -> AppResult<()> {
    let json = serde_json::to_string(b)?;
    state.with_store_mut(|s| s.ui_set(BOUNDS_KEY, &json))
}

/* ============================== 接到窗口上 ============================== */

/// 取所有显示器的矩形（物理像素，与 `outer_position` / `outer_size` 同一坐标系）。
fn monitor_rects(win: &tauri::WebviewWindow) -> Vec<(i32, i32, u32, u32)> {
    match win.available_monitors() {
        Ok(list) => list
            .into_iter()
            .map(|m| {
                let p = m.position();
                let s = m.size();
                (p.x, p.y, s.width, s.height)
            })
            .collect(),
        Err(e) => {
            log::warn!("读不到显示器列表：{e}");
            Vec::new()
        }
    }
}

/// 把窗口几何记忆接到应用上。**只应在 `.setup()` 里调用一次。**
///
/// 做两件事：
/// 1. 启动时按记录摆放窗口（见 [`plan_restore`]）；
/// 2. 监听 `Moved` / `Resized` / `CloseRequested` / `Destroyed`，节流落盘。
pub fn install(app: &tauri::AppHandle) {
    use tauri::{Manager, PhysicalPosition, PhysicalSize, WindowEvent};

    let Some(win) = app.webview_windows().into_values().next() else {
        log::warn!("窗口还没建好，跳过窗口几何记忆");
        return;
    };

    /* ---------------- 恢复 ---------------- */
    let state = app.state::<AppState>();
    let saved = load(&state);
    let monitors = monitor_rects(&win);
    // R12-P2-4：恢复出来的几何同时作为 `last_normal` 的初值。
    //
    // 不这么做的话：上次是「最大化 + 关闭」时，记录里只有最大化标记、
    // 没有非最大化几何（见上面 `usable_geometry` 的说明），`last_normal`
    // 从 `None` 起步；本次启动仍然最大化，用户点「还原」时 `Moved` 事件
    // 到来，`maximized` 已为假，于是真的读到窗口尺寸 —— 这条路径没问题。
    // 出问题的是**本次启动以非最大化恢复、但立刻又被用户最大化**：那时
    // `last_normal` 还是 `None`，关闭时落盘会拿到 `None` → 这一轮几何白记。
    // 把恢复值当初值堵住这个洞。
    let mut initial_last_normal: Option<WindowBounds> = None;
    match plan_restore(saved, &monitors) {
        RestorePlan::Nothing => {}
        RestorePlan::Centered { width, height } => {
            // 位置不可信（副屏拔了 / 记录损坏）：只保尺寸，位置交给系统居中。
            // 顺序很重要 —— 先 `set_size` 再 `center`，否则居中算的是旧尺寸。
            let _ = win.set_size(PhysicalSize::new(width, height));
            let _ = win.center();
        }
        RestorePlan::Full(b) => {
            let _ = win.set_size(PhysicalSize::new(b.width, b.height));
            let _ = win.set_position(PhysicalPosition::new(b.x, b.y));
            if b.maximized {
                let _ = win.maximize();
            }
            // 存的即便是最大化状态，`b` 里的宽高仍是上次的非最大化几何
            // （`usable_geometry` 拒绝记录假坐标时保留的最后一份好数据）。
            initial_last_normal = Some(WindowBounds {
                maximized: false,
                ..b
            });
        }
    }

    /* ---------------- 记录 ---------------- */
    // `last_normal`：上一次「非最大化」时的几何。最大化期间只用它，
    // 保证「最大化 → 关闭 → 再启动 → 取消最大化」能回到原来那个大小，
    // 而不是被全屏尺寸覆盖掉。
    let recorder = std::sync::Arc::new(std::sync::Mutex::new(BoundsRecorder::new()));
    let last_normal: std::sync::Arc<std::sync::Mutex<Option<WindowBounds>>> =
        std::sync::Arc::new(std::sync::Mutex::new(initial_last_normal));
    let handle = app.clone();

    win.on_window_event(move |event| {
        let force = matches!(
            event,
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
        );
        let interesting = force || matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_));
        if !interesting {
            return;
        }

        let Some(win) = handle.webview_windows().into_values().next() else {
            return;
        };
        // 1. 最小化时 Windows 报 (-32000,-32000)/(160,28)，一律不记
        let minimized = win.is_minimized().unwrap_or(false);
        if minimized && !force {
            return;
        }
        let maximized = win.is_maximized().unwrap_or(false);

        let geometry = if maximized || minimized {
            // 最大化（或关闭时刚好最小化）：沿用上次非最大化几何
            *last_normal.lock().unwrap_or_else(|p| p.into_inner())
        } else {
            let pos = win.outer_position().ok();
            let size = win.outer_size().ok();
            match (pos, size) {
                (Some(p), Some(s)) => {
                    let usable = usable_geometry(p.x, p.y, s.width, s.height, minimized);
                    if let Some((x, y, w, h)) = usable {
                        let b = WindowBounds {
                            x,
                            y,
                            width: w,
                            height: h,
                            maximized: false,
                        };
                        *last_normal.lock().unwrap_or_else(|e| e.into_inner()) = Some(b);
                        Some(b)
                    } else {
                        None
                    }
                }
                _ => None,
            }
        };

        let Some(mut b) = geometry else {
            // 没有任何可信几何（首次运行就最大化、且还没收到过非最大化尺寸）：
            // 宁可什么都不写，也别用假坐标覆盖掉上一次的好记录。
            log::debug!("窗口几何还不可信，跳过记录");
            return;
        };
        b.maximized = maximized;

        let now = std::time::Instant::now();
        let should_flush = recorder
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .observe(b, now, force);
        if !should_flush {
            return;
        }
        let pending = recorder.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(b) = pending {
            let st = handle.state::<AppState>();
            if let Err(e) = save(&st, &b) {
                log::warn!("保存窗口几何失败：{e}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn single_monitor() -> Vec<(i32, i32, u32, u32)> {
        vec![(0, 0, 1920, 1080)]
    }

    #[test]
    fn plausible_bounds_are_restored_as_is() {
        let b = WindowBounds {
            x: 200,
            y: 120,
            width: 1280,
            height: 860,
            maximized: false,
        };
        assert_eq!(
            plan_restore(Some(b), &single_monitor()),
            RestorePlan::Full(b)
        );
    }

    #[test]
    fn unplugged_second_monitor_falls_back_to_centered() {
        // 上次在主屏右侧的副屏上（x = 2400，副屏 2560 宽）
        let b = WindowBounds {
            x: 2400,
            y: 120,
            width: 1280,
            height: 860,
            maximized: false,
        };
        assert!(
            !bounds_visible_on_any_monitor(&b, &single_monitor()),
            "主屏只有 1920 宽，2400 处不该算可见"
        );
        assert_eq!(
            plan_restore(Some(b), &single_monitor()),
            RestorePlan::Centered {
                width: 1280,
                height: 860
            }
        );
    }

    #[test]
    fn second_monitor_still_attached_keeps_position() {
        let monitors = vec![(0, 0, 1920, 1080), (1920, 0, 2560, 1440)];
        let b = WindowBounds {
            x: 2400,
            y: 120,
            width: 1280,
            height: 860,
            maximized: false,
        };
        assert!(bounds_visible_on_any_monitor(&b, &monitors));
        assert_eq!(plan_restore(Some(b), &monitors), RestorePlan::Full(b));
    }

    #[test]
    fn minimized_fake_coordinates_are_rejected() {
        // Windows 最小化时报的就是这一对值
        assert_eq!(usable_geometry(-32000, -32000, 160, 28, true), None);
        // 就算 is_minimized() 因为时序没读到，坐标与尺寸也要能挡住
        assert_eq!(usable_geometry(-32000, -32000, 160, 28, false), None);
        assert_eq!(usable_geometry(-32000, -32000, 160, 28, false), None);
        // 正常值照常通过
        assert_eq!(
            usable_geometry(100, 100, 1280, 860, false),
            Some((100, 100, 1280, 860))
        );
    }

    #[test]
    fn too_small_bounds_are_rejected() {
        // 小于 minWidth/minHeight 说明记录坏了
        assert!(usable_geometry(100, 100, 300, 200, false).is_none());
        assert!(usable_geometry(100, 100, MIN_W, MIN_H, false).is_some());
    }

    #[test]
    fn negative_but_real_coordinates_are_kept() {
        // 主屏在右边、副屏在左边时 x 是负数（-1920 起步），必须照样记住
        let b = WindowBounds {
            x: -1600,
            y: 60,
            width: 1280,
            height: 860,
            maximized: false,
        };
        let monitors = vec![(-1920, 0, 1920, 1080), (0, 0, 1920, 1080)];
        assert!(b.is_plausible());
        assert!(bounds_visible_on_any_monitor(&b, &monitors));
    }

    #[test]
    fn self_heals_when_bounds_are_corrupt() {
        // 尺寸合法但坐标是假值 → 只保住尺寸、居中
        let b = WindowBounds {
            x: -32000,
            y: -32000,
            width: 1280,
            height: 860,
            maximized: false,
        };
        assert_eq!(
            plan_restore(Some(b), &single_monitor()),
            RestorePlan::Centered {
                width: 1280,
                height: 860
            }
        );
        // 尺寸也坏了 → 用最小可用尺寸，绝不把窗口还原成 160×28
        let b = WindowBounds {
            x: 10,
            y: 10,
            width: 160,
            height: 28,
            maximized: false,
        };
        assert_eq!(
            plan_restore(Some(b), &single_monitor()),
            RestorePlan::Centered {
                width: MIN_W,
                height: MIN_H
            }
        );
    }

    #[test]
    fn no_record_means_do_nothing() {
        assert_eq!(plan_restore(None, &single_monitor()), RestorePlan::Nothing);
    }

    #[test]
    fn empty_monitor_list_is_treated_as_usable() {
        // 远程桌面刚连上时 available_monitors() 可能是空的
        let b = WindowBounds {
            x: 5000,
            y: 5000,
            width: 1280,
            height: 860,
            maximized: false,
        };
        assert_eq!(plan_restore(Some(b), &[]), RestorePlan::Full(b));
    }

    #[test]
    fn maximized_flag_survives_round_trip() {
        let b = WindowBounds {
            x: 100,
            y: 100,
            width: 1280,
            height: 860,
            maximized: true,
        };
        let json = serde_json::to_string(&b).expect("序列化");
        assert!(json.contains("\"maximized\":true"), "{json}");
        let back: WindowBounds = serde_json::from_str(&json).expect("反序列化");
        assert_eq!(back, b);
    }

    #[test]
    fn recorder_throttles_but_always_lets_force_through() {
        let mut r = BoundsRecorder::new();
        let t0 = Instant::now();
        let mk = |x: i32| WindowBounds {
            x,
            y: 100,
            width: 1280,
            height: 860,
            maximized: false,
        };

        // 第一次：没有「上次落盘时间」，必须立刻写
        assert!(r.observe(mk(1), t0, false));
        assert_eq!(r.take().map(|b| b.x), Some(1));

        // 200ms 后：攒着不写
        let t1 = t0 + Duration::from_millis(200);
        assert!(!r.observe(mk(2), t1, false));
        assert!(r.has_pending());

        // 再 400ms（累计 600ms ≥ 500ms）：写
        let t2 = t0 + Duration::from_millis(600);
        assert!(r.observe(mk(3), t2, false));
        assert_eq!(r.take().map(|b| b.x), Some(3));

        // 紧接着 force（关闭窗口）：哪怕只过了 1ms 也要写
        let t3 = t2 + Duration::from_millis(1);
        assert!(r.observe(mk(4), t3, true));
        assert_eq!(r.take().map(|b| b.x), Some(4));
        assert!(!r.has_pending());
    }

    #[test]
    fn recorder_keeps_only_the_latest_value() {
        let mut r = BoundsRecorder::new();
        let t0 = Instant::now();
        let mk = |x: i32| WindowBounds {
            x,
            y: 100,
            width: 1280,
            height: 860,
            maximized: false,
        };
        assert!(r.observe(mk(1), t0, false));
        let _ = r.take();
        // 拖动过程中连续来三个事件，只有最后一个会落盘
        assert!(!r.observe(mk(7), t0 + Duration::from_millis(10), false));
        assert!(!r.observe(mk(8), t0 + Duration::from_millis(20), false));
        assert!(!r.observe(mk(9), t0 + Duration::from_millis(30), false));
        assert_eq!(r.take().map(|b| b.x), Some(9));
    }

    #[test]
    fn title_bar_probe_catches_mostly_offscreen_window() {
        // 窗口几乎全在屏幕上方之外，只有底部一条露在屏内 —— 第二条判据救命
        let b = WindowBounds {
            x: 100,
            y: -800,
            width: 1280,
            height: 860,
            maximized: false,
        };
        assert!(bounds_visible_on_any_monitor(&b, &single_monitor()));
        // 完全在屏幕下方之外
        let b = WindowBounds {
            x: 100,
            y: 1200,
            width: 1280,
            height: 860,
            maximized: false,
        };
        assert!(!bounds_visible_on_any_monitor(&b, &single_monitor()));
    }
}

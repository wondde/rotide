//! The macOS menu bar. Every rotide shortcut lives here so it is discoverable; picking an
//! item (or pressing its shortcut) sends the item id to the focused window as a "menu" event.

use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, EventTarget, Manager, Runtime};

fn item<R: Runtime>(
    app: &AppHandle<R>,
    id: &str,
    text: &str,
    accel: &str,
) -> tauri::Result<tauri::menu::MenuItem<R>> {
    MenuItemBuilder::with_id(id, text).accelerator(accel).build(app)
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let sep = || PredefinedMenuItem::separator(app);

    let app_menu = SubmenuBuilder::new(app, "rotide")
        .item(&PredefinedMenuItem::about(app, Some("rotide 정보"), None)?)
        .item(&sep()?)
        .item(&PredefinedMenuItem::hide(app, Some("rotide 가리기"))?)
        .item(&PredefinedMenuItem::hide_others(app, Some("기타 가리기"))?)
        .item(&PredefinedMenuItem::show_all(app, Some("모두 보기"))?)
        .item(&sep()?)
        .item(&PredefinedMenuItem::quit(app, Some("rotide 종료"))?)
        .build()?;

    let file = SubmenuBuilder::new(app, "파일")
        .item(&item(app, "open", "파일 열기…", "CmdOrCtrl+O")?)
        .item(&item(app, "open-folder", "폴더 열기…", "CmdOrCtrl+Shift+O")?)
        .item(&item(app, "quick-open", "파일 이름으로 찾기", "CmdOrCtrl+P")?)
        .item(&sep()?)
        .item(&item(app, "save", "저장", "CmdOrCtrl+S")?)
        .item(&sep()?)
        .item(&item(app, "close", "탭 닫기", "CmdOrCtrl+W")?)
        .item(&item(app, "close-window", "창 닫기", "CmdOrCtrl+Shift+W")?)
        .build()?;

    let edit = SubmenuBuilder::new(app, "편집")
        .item(&PredefinedMenuItem::undo(app, Some("실행 취소"))?)
        .item(&PredefinedMenuItem::redo(app, Some("실행 복귀"))?)
        .item(&sep()?)
        .item(&PredefinedMenuItem::cut(app, Some("오려두기"))?)
        .item(&PredefinedMenuItem::copy(app, Some("복사하기"))?)
        .item(&PredefinedMenuItem::paste(app, Some("붙여넣기"))?)
        .item(&PredefinedMenuItem::select_all(app, Some("전체 선택"))?)
        .item(&sep()?)
        .item(&item(app, "edit", "편집 모드 켜기/끄기", "CmdOrCtrl+E")?)
        .item(&item(app, "find", "파일 안에서 찾기", "CmdOrCtrl+F")?)
        .item(&item(app, "find-folder", "폴더 전체에서 찾기", "CmdOrCtrl+Shift+F")?)
        .build()?;

    let view = SubmenuBuilder::new(app, "보기")
        .item(&item(app, "sidebar", "사이드바 보기/가리기", "CmdOrCtrl+B")?)
        .item(&item(app, "terminal", "터미널 열기/닫기", "Ctrl+`")?)
        .item(&item(app, "new-terminal", "새 터미널", "Ctrl+Shift+`")?)
        .item(&item(app, "terminal-clear", "터미널 지우기", "CmdOrCtrl+K")?)
        .item(&sep()?)
        .item(&item(app, "wrap", "줄 바꿈", "Alt+Z")?)
        .item(&item(app, "theme", "테마 전환 (시스템 → 다크 → 라이트)", "CmdOrCtrl+Shift+L")?)
        .item(&sep()?)
        .item(&item(app, "font-up", "글자 크게", "CmdOrCtrl+=")?)
        .item(&item(app, "font-down", "글자 작게", "CmdOrCtrl+-")?)
        .item(&item(app, "font-reset", "원래 크기", "CmdOrCtrl+0")?)
        .item(&sep()?)
        .item(&item(app, "reload", "다시 읽기", "CmdOrCtrl+R")?)
        .build()?;

    let mut go = SubmenuBuilder::new(app, "이동")
        .item(&item(app, "next-tab", "다음 탭", "Ctrl+Tab")?)
        .item(&item(app, "prev-tab", "이전 탭", "Ctrl+Shift+Tab")?)
        .item(&sep()?);
    for n in 1..=8 {
        go = go.item(&item(app, &format!("tab-{n}"), &format!("{n}번째 탭"), &format!("CmdOrCtrl+{n}"))?);
    }
    let go = go.item(&item(app, "tab-9", "마지막 탭", "CmdOrCtrl+9")?).build()?;

    let window = SubmenuBuilder::new(app, "윈도우")
        .item(&PredefinedMenuItem::minimize(app, Some("최소화"))?)
        .item(&PredefinedMenuItem::maximize(app, Some("확대/축소"))?)
        .item(&sep()?)
        .item(&PredefinedMenuItem::fullscreen(app, Some("전체 화면"))?)
        .build()?;

    MenuBuilder::new(app).items(&[&app_menu, &file, &edit, &view, &go, &window]).build()
}

/// Send a menu command to the window the user is looking at.
pub fn dispatch<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let windows = app.webview_windows();
    let target = windows
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| windows.values().find(|w| w.is_visible().unwrap_or(false)))
        .or_else(|| windows.values().next());
    let Some(w) = target else { return };
    // Opening something from the menu should work even when the only window is put away.
    if matches!(id, "open" | "open-folder") && !w.is_visible().unwrap_or(true) {
        let _ = w.show();
        let _ = w.set_focus();
    }
    let _ = app.emit_to(EventTarget::webview_window(w.label()), "menu", id);
}

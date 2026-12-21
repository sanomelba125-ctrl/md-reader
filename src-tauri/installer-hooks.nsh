; MD 阅读器 NSIS 安装钩子（audit P0-7 第③条）
;
; 这个文件被 tauri.conf.json 的 bundle.windows.nsis.installerHooks 指到，
; tauri-bundler 会把它 include 进生成的 installer.nsi 里。
;
; ## 它被 include 的位置很关键
;
; tauri 模板的 include 点在 `!include "StrFunc.nsh"` 之后、`!define PRODUCTNAME` 之前
; （上游模板 crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi 的 :35-36）。
; 后果有两个，都踩过了：
;
;   1. **这里不能用 ${PRODUCTNAME} / ${MAINBINARYNAME} / ${UNINSTKEY}** —— 还没定义。
;      一律写死字面量，或者用自己的 !define。
;   2. **这里不能 insertmacro MUI_PAGE_*** —— MUI 的页面宏在模板后面才展开，
;      而且模板在 :133 还有 `!define MUI_ICON`；提前展开页面会让 MUI 内部
;      先锁死图标再被重定义，直接报 `!define: "MUI_ICON" already defined!`。
;
; 所以本文件**不添加任何安装页面**，只做两件事：
;   * POSTINSTALL：兜底补写文件关联（见下）
;   * POSTUNINSTALL：清理应用写在 HKCU 的注册表项（这是审计明确要求的）
;
; ## 关于「可选的文件关联勾选项」
;
; 审计原文要求「提供可选文件关联与桌面快捷方式勾选项」。实现方式是：
;
;   * **桌面快捷方式**：已经是 tauri 模板的内置功能 —— finish 页有个
;     「创建桌面快捷方式」复选框（MUI_FINISHPAGE_SHOWREADME，模板 :430-432，
;     语言串见 SimpChinese.nsh 的 `createDesktop`）。不需要我们造。
;   * **文件关联**：**故意不在安装器里加勾选框**。理由写在下面，这是有意的取舍，
;     不是漏做。
;
;     1. 应用自己会注册。`src/features/files/assoc.ts::maybeRegisterFileAssoc()`
;        在每次启动时跑一次（用 ui 偏好记标记，只做一次），写 ProgID +
;        `OpenWithProgids`，**绝不抢默认**。
;     2. 安装器若要提供勾选，只能是「全装」或「全不装」——而 true「可选」
;        需要 COMPONENTS 页面，那个页面加不进来（见上面第 2 条）。
;        用一个无法细调的开关去覆盖一套已经能细调的设置页，只会让两边打架：
;        用户装了、取消勾选、应用又自动注册回来，等于骗人。
;     3. 设置页已经有精确控制（「双击 .md 打开」「出现在打开方式列表」两行），
;        而且卸载时本 hook 会清干净，不留残渣。
;
;     结论：把「要不要关联」留在应用设置页，安装器只做「装完就能用」
;     （首启自注册）和「卸载不留垃圾」（本 hook）。这比在安装器里塞一个
;     半吊子复选框更诚实。
;
; ## 编码
;
; 本文件是 **UTF-8 无 BOM**。makensis 3.13 对无 BOM 的 UTF-8 会按 (ACP) 处理，
; 中文注释会被当成乱码 —— 但注释在编译期就被丢弃，**不影响产物**。
; 需要中国字面量（比如 DetailPrint 提示）时不要依赖它，保持注释即可；
; 真正写进注册表的字符串都在本文件里用纯 ASCII 表达。
;
; 注意：tauri 生成的 installer.nsi 自带 UTF-8 BOM；include 进来的本文件
; 不需要 BOM，也**不要**加 —— 加了会让 makensis 在 include 处切换解码状态。

; ---------------------------------------------------------------------------
; 应用写入 HKCU 的全部注册表位置（卸载时要清干净）
;
; 这份清单必须和 Rust 侧保持同步，任何一边新增键都要同时改另一边：
;   src-tauri/src/fileassoc.rs  ->  PROG_ID / EXTS / register()
;   src-tauri/src/shellmenu.rs  ->  MENU_KEY / classes_paths() / shell_keys()
;
; 关键：**这些键是「当前用户」范围的**，所以卸载用 HKCU，不能用 HKLM，
; 也不需要管理员权限（安装模式是 currentUser）。
; ---------------------------------------------------------------------------

; ProgID：Software\Classes\MDReader.md（含 DefaultIcon / shell\open\command / Application）
!define MDREADER_PROGID "MDReader.md"
!define MDREADER_MENUKEY "MDReader"

; ---------------------------------------------------------------------------
; POSTINSTALL：不需要做任何事。
;
; 曾经想在这里「顺手」把文件关联写进注册表，但那会绕过应用的
; `fileassoc.userDisabled` 标记：用户在设置页关掉关联、重装一次又被打开，
; 属于不尊重用户选择。首启自注册已经覆盖「装完就能双击打开」的诉求。
;
; 保留这个空宏而不是删掉它，是为了给未来留一个明确的挂载点，同时让
; 「安装器确实被 include 了」这件事可以用 /V3 日志验证。
; ---------------------------------------------------------------------------
!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "[md-reader] install hook executed"
!macroend

; ---------------------------------------------------------------------------
; PREUNINSTALL / POSTUNINSTALL
;
; 用 POSTUNINSTALL：此时 tauri 模板已经把 exe、快捷方式、自己的
; 卸载登记项都删完了（模板 :881-883 的插入点），我们再清只属于应用的键，
; 不会和它删到一半的状态打架。
;
; 为什么要写这个：`fileassoc.rs` 和 `shellmenu.rs` 直接写 HKCU\Software\Classes。
; tauri 模板的卸载段只清它自己记的那几项（UNINSTKEY / MANUPRODUCTKEY /
; HKCU Run），**完全不知道** Software\Classes 下还留着我们的 ProgID 和
; 右键菜单项。不清就是一个「卸了还在右键菜单里、点了报错」的经典烂尾。
; ---------------------------------------------------------------------------

; 递归删一个键，路径不存在也不报错（DeleteRegKey 对不存在的键本来就静默）
!macro MDREADER_DROP_KEY ROOT SUBKEY
  DeleteRegKey ${ROOT} "${SUBKEY}"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DetailPrint "[md-reader] cleaning HKCU file-association entries"

  ; --- 1. ProgID 整棵树 -------------------------------------------------
  ; Software\Classes\MDReader.md
  ;   \DefaultIcon
  ;   \shell\open\command
  ;   \Application
  ; 一次递归删掉，子键跟着没了。HKCU 和 HKLM 都试：老版本可能注册到 HKLM。
  !insertmacro MDREADER_DROP_KEY HKCU "Software\Classes\${MDREADER_PROGID}"
  !insertmacro MDREADER_DROP_KEY HKLM "Software\Classes\${MDREADER_PROGID}"

  ; --- 2. 四个扩展名的 OpenWithProgids 值 -------------------------------
  ; 值名是 ProgID，值是空字符串。只删值，**不能删 OpenWithProgids 整个键**
  ; —— 别的编辑器（VS Code / Typora）也往这里注册，删键会连带删掉别人的。
  DeleteRegValue HKCU "Software\Classes\.md\OpenWithProgids"       "${MDREADER_PROGID}"
  DeleteRegValue HKCU "Software\Classes\.markdown\OpenWithProgids" "${MDREADER_PROGID}"
  DeleteRegValue HKCU "Software\Classes\.mdown\OpenWithProgids"    "${MDREADER_PROGID}"
  DeleteRegValue HKCU "Software\Classes\.mkd\OpenWithProgids"      "${MDREADER_PROGID}"

  ; 键空了就顺手删掉（/ifempty 只在没有子键且没有值时删）。
  ; 这里同样只删空壳：如果别的程序还注册着，/ifempty 会保留它。
  DeleteRegKey /ifempty HKCU "Software\Classes\.md\OpenWithProgids"
  DeleteRegKey /ifempty HKCU "Software\Classes\.markdown\OpenWithProgids"
  DeleteRegKey /ifempty HKCU "Software\Classes\.mdown\OpenWithProgids"
  DeleteRegKey /ifempty HKCU "Software\Classes\.mkd\OpenWithProgids"

  ; --- 3. 若我们把某个扩展名的默认值改成了自己，也要还原 ----------------
  ; 只有当默认值确实是 MDReader.md 时才删（其余情况是别的编辑器的，
  ; 删了就是破坏用户环境）。NSIS 没有「条件删值」，所以先读再比。
  ;
  ; 四个扩展名逐个写开，不用 ${ForEach} 拼列表：这样读起来和
  ; EXTS 数组一一对应，改一处不会漏另一处。
  ReadRegStr $1 HKCU "Software\Classes\.md" ""
  ${If} $1 == "${MDREADER_PROGID}"
    DeleteRegValue HKCU "Software\Classes\.md" ""
  ${EndIf}

  ReadRegStr $1 HKCU "Software\Classes\.markdown" ""
  ${If} $1 == "${MDREADER_PROGID}"
    DeleteRegValue HKCU "Software\Classes\.markdown" ""
  ${EndIf}

  ReadRegStr $1 HKCU "Software\Classes\.mdown" ""
  ${If} $1 == "${MDREADER_PROGID}"
    DeleteRegValue HKCU "Software\Classes\.mdown" ""
  ${EndIf}

  ReadRegStr $1 HKCU "Software\Classes\.mkd" ""
  ${If} $1 == "${MDREADER_PROGID}"
    DeleteRegValue HKCU "Software\Classes\.mkd" ""
  ${EndIf}

  ; --- 4. 右键菜单：四个扩展名 + 目录 + 目录背景 ------------------------
  ; 与 shellmenu.rs::classes_paths() / shell_keys() 一一对应。
  ;
  ; **一定要带 .md 之外的三条**：旧版（v2）只写过
  ; SystemFileAssociations\.md 一条，老用户升级上来会残留；
  ; 新版写全四条。这里全清。
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.md\shell\${MDREADER_MENUKEY}"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.markdown\shell\${MDREADER_MENUKEY}"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.mdown\shell\${MDREADER_MENUKEY}"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.mkd\shell\${MDREADER_MENUKEY}"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\${MDREADER_MENUKEY}"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\${MDREADER_MENUKEY}"

  DetailPrint "[md-reader] HKCU cleanup done"
!macroend

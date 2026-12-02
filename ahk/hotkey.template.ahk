; Hotkey watcher template. Bindings and Toolbox PID are filled in at runtime.
; Requires AutoHotkey v2.
#Requires AutoHotkey v2.0
#SingleInstance Force
#NoTrayIcon
Persistent

stdout := FileOpen("*", "w `n")

; Only while the TERA window is in front, so typing the key in other programs does nothing.
#HotIf WinActive("ahk_exe TERA.exe")
{{BINDINGS}}
#HotIf

SetTimer CheckParent, 1000
CheckParent() {
    if !ProcessExist({{TOOLBOX_PID}})
        ExitApp
}

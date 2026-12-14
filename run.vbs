' Запуск обхода без окна. Его вызывает планировщик Windows каждые 15 минут.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run "cmd /c node radar.mjs scan", 0, True

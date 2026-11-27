@echo off
setlocal
set "CROSSNOTE_MANAGER_SCRIPT=%~dp0manager.ps1"
set "CROSSNOTE_MANAGER_CONFIG=%~f1"
start "" powershell.exe -NoProfile -STA -WindowStyle Hidden -Command "& ([scriptblock]::Create((Get-Content -LiteralPath $env:CROSSNOTE_MANAGER_SCRIPT -Raw -Encoding UTF8)))"

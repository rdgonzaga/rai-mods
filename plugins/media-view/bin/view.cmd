@echo off
rem view            shows the last image or video opened in this tab, or in any tab if this one has none
rem view <path>     opens a file, or everything in a folder
setlocal
set "V=%~dp0..\viewer.mjs"
rem Only a new pane takes the focus, so close this tab's viewer first.
node "%V%" --close | findstr /c:"Closed" >nul && ping -n 4 127.0.0.1 >nul
if "%~1"=="" (
  node "%V%" --pane --focus --last
) else (
  node "%V%" --pane --focus %*
)

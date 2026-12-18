@echo off
setlocal
set "PY=C:\Program Files\Freefall\brain\python\python.exe"
if not exist "%PY%" (
  echo Bundled Freefall Python not found at "%PY%"
  exit /b 1
)
"%PY%" -I -B "%~dp0server.py"

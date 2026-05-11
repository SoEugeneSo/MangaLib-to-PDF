@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where py >nul 2>&1 && (
  py -3 "%~dp0run.py"
  if errorlevel 1 goto :error
  goto :eof
)
where python >nul 2>&1 && (
  python "%~dp0run.py"
  if errorlevel 1 goto :error
  goto :eof
)

echo Установите Python 3 с https://www.python.org/downloads/
echo При установке отметьте "Add python.exe to PATH".
pause
exit /b 1

:error
echo.
pause
exit /b 1

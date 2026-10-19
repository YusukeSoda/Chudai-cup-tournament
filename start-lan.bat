@echo off
rem スマホや別のPCからも使うとき（操作には暗証番号が必要）
rem （日本語を含むフォルダでも動くように、このファイルは Shift-JIS で保存し chcp は使わない）
cd /d "%~dp0"
set "PY="
where py >nul 2>nul && set "PY=py -3"
if not defined PY where python >nul 2>nul && set "PY=python"
if not defined PY (
  echo Python が見つかりません。https://www.python.org/ からインストールしてください。
  pause
  exit /b 1
)
%PY% server.py --lan %*
pause

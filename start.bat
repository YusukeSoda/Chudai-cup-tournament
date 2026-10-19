@echo off
rem このパソコンだけで使うとき（運営画面と表示画面を同じPCで開く）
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
%PY% server.py  %*
pause

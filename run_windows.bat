@echo off
REM One-command launch for Windows: creates .venv on first run, then starts VoltTwin. (Not tested on Windows.)
cd /d "%~dp0"
if not exist .venv (
  echo First run: creating .venv and installing dependencies - needs internet once...
  py -3 -m venv .venv || python -m venv .venv
  .venv\Scripts\python -m pip install -r requirements.txt
)
.venv\Scripts\python launch.py %*

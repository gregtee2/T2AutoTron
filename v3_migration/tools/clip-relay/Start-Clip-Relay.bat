@echo off
title T2AutoTron Clip Relay
color 0B

REM Start the desktop clip relay. First run generates a token and saves it
REM to clip_relay_config.json — copy that token into the T2AutoTron add-on
REM option "clip_relay_token", and set clip_relay_url to this PC's LAN address
REM (e.g. http://192.168.1.50:5051).

python --version >nul 2>&1
if errorlevel 1 (
    echo.
    echo  ============================================
    echo     ERROR: Python is not installed!
    echo  ============================================
    echo.
    echo  The clip relay requires Python 3.8+.
    echo  Install from: https://www.python.org/downloads/
    echo  Make sure to check "Add Python to PATH".
    echo.
    pause
    exit /b 1
)

python "%~dp0clip_relay.py" %*

echo.
echo  Clip relay stopped.
pause

@echo off
setlocal EnableDelayedExpansion
title JMS - Reconnect Dashboard Data
cd /d "%~dp0"

rem Double-click this when the Vercel dashboard shows 0s.
rem It (re)starts whatever is down: the FastAPI backend (port 8000) and the ngrok tunnel.

set "NGROK_DOMAIN=diploma-eclair-emerald.ngrok-free.dev"
set "LOCAL_HEALTH=http://localhost:8000/health"
set "PUBLIC_HEALTH=https://%NGROK_DOMAIN%/health"

echo ========================================================
echo   JMS Showroom - reconnecting dashboard data
echo ========================================================
echo.

rem ================= 1. Backend =================
echo [1/3] Checking backend on port 8000...
call :http_code "%LOCAL_HEALTH%"
if "%CODE%"=="200" (
    echo       Backend is running.
    goto :check_ngrok
)

echo       Backend is down. Starting it...
if not exist ".venv\Scripts\python.exe" (
    echo       [X] .venv\Scripts\python.exe not found. Cannot start backend.
    goto :fail
)
rem Free port 8000 in case a hung process still holds it
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":8000 .*LISTENING"') do taskkill /PID %%P /F >nul 2>&1
start "JMS Backend (keep open)" cmd /k ".venv\Scripts\python.exe -m uvicorn app.main:app --host 0.0.0.0 --port 8000"

set /a TRIES=0
:wait_backend
ping -n 4 127.0.0.1 >nul
set /a TRIES+=1
call :http_code "%LOCAL_HEALTH%"
if "%CODE%"=="200" goto :backend_ok
if %TRIES% LSS 40 goto :wait_backend
echo       [X] Backend did not start within 2 minutes.
echo           Check the "JMS Backend" window for errors (is PostgreSQL running?).
goto :fail
:backend_ok
echo       Backend started.

rem ================= 2. ngrok tunnel =================
:check_ngrok
echo.
echo [2/3] Checking ngrok tunnel %NGROK_DOMAIN%...
call :http_code "%PUBLIC_HEALTH%"
if "%CODE%"=="200" (
    echo       Tunnel is online.
    goto :done
)

echo       Tunnel is offline. Restarting ngrok...
taskkill /IM ngrok.exe /F >nul 2>&1
ping -n 3 127.0.0.1 >nul
start "JMS ngrok tunnel (keep open)" ngrok http --url=%NGROK_DOMAIN% 8000

set /a TRIES=0
:wait_ngrok
ping -n 4 127.0.0.1 >nul
set /a TRIES+=1
call :http_code "%PUBLIC_HEALTH%"
if "%CODE%"=="200" goto :ngrok_ok
if %TRIES% LSS 15 goto :wait_ngrok
echo       [X] Tunnel did not come online. Check the "JMS ngrok tunnel" window for errors.
goto :fail
:ngrok_ok
echo       Tunnel online.

rem ================= 3. Done =================
:done
echo.
echo [3/3] All good. Refresh the dashboard with Ctrl+F5:
echo       https://jms-tech.vercel.app
echo.
echo Keep the "JMS Backend" and "JMS ngrok tunnel" windows open - closing them stops the data.
echo.
pause
exit /b 0

:fail
echo.
echo Something is still down - see the message above.
pause
exit /b 1

rem Sets CODE to the HTTP status of %1 (000 if unreachable)
:http_code
set "CODE=000"
for /f %%C in ('curl -s -m 8 -o nul -w "%%{http_code}" -H "ngrok-skip-browser-warning: true" "%~1" 2^>nul') do set "CODE=%%C"
exit /b 0

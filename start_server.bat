@echo off
setlocal EnableDelayedExpansion
title JMS - Reconnect Dashboard Data
cd /d "%~dp0"

rem Double-click this when the Vercel dashboard shows 0s.
rem It (re)starts whatever is down: the FastAPI backend (port 8000) and the Cloudflare
rem quick tunnel. A quick tunnel gets a NEW random URL each time it starts, so when the
rem tunnel is restarted this opens the dashboard with ?api=<new url>, which the dashboard
rem remembers in that browser (no Vercel redeploy needed).

set "DASHBOARD_URL=https://jms-tech.vercel.app"
set "LOCAL_HEALTH=http://localhost:8000/health"
set "URL_FILE=.tunnel_url"
set "LOG_FILE=.tunnel.log"
set "TUNNEL_URL="
set "NEW_TUNNEL=0"

echo ========================================================
echo   JMS Showroom - reconnecting dashboard data
echo ========================================================
echo.

rem ================= 1. Backend =================
echo [1/3] Checking backend on port 8000...
call :http_code "%LOCAL_HEALTH%"
if "%CODE%"=="200" (
    echo       Backend is running.
    goto :check_tunnel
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

rem ================= 2. Cloudflare tunnel =================
:check_tunnel
echo.
echo [2/3] Checking Cloudflare tunnel...
where cloudflared >nul 2>&1
if errorlevel 1 (
    echo       [X] cloudflared not found. Install it: winget install Cloudflare.cloudflared
    goto :fail
)

if exist "%URL_FILE%" set /p TUNNEL_URL=<"%URL_FILE%"
if defined TUNNEL_URL (
    call :http_code "!TUNNEL_URL!/health"
    if "!CODE!"=="200" (
        echo       Tunnel is online: !TUNNEL_URL!
        goto :done
    )
)

echo       Tunnel is offline. Starting a new quick tunnel...
taskkill /IM cloudflared.exe /F >nul 2>&1
ping -n 3 127.0.0.1 >nul
if exist "%LOG_FILE%" del "%LOG_FILE%"
if exist "%URL_FILE%" del "%URL_FILE%"
set "TUNNEL_URL="
start "JMS Cloudflare tunnel (keep open)" cloudflared tunnel --no-autoupdate --url http://localhost:8000 --logfile "%LOG_FILE%"

rem Wait for cloudflared to print its https://xxxx.trycloudflare.com address
set /a TRIES=0
:wait_url
ping -n 3 127.0.0.1 >nul
set /a TRIES+=1
for /f "usebackq delims=" %%U in (`powershell -NoProfile -Command "if (Test-Path '%LOG_FILE%') { (Select-String -Path '%LOG_FILE%' -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1).Matches.Value }"`) do set "TUNNEL_URL=%%U"
if defined TUNNEL_URL goto :got_url
if %TRIES% LSS 20 goto :wait_url
echo       [X] cloudflared did not report a URL. Check the "JMS Cloudflare tunnel" window.
goto :fail
:got_url
echo       Tunnel URL: !TUNNEL_URL!

rem The new hostname takes a few seconds to resolve
set /a TRIES=0
:wait_tunnel
ping -n 4 127.0.0.1 >nul
set /a TRIES+=1
call :http_code "!TUNNEL_URL!/health"
if "!CODE!"=="200" goto :tunnel_ok
if %TRIES% LSS 15 goto :wait_tunnel
echo       [X] Tunnel did not come online. Check the "JMS Cloudflare tunnel" window for errors.
goto :fail
:tunnel_ok
> "%URL_FILE%" echo !TUNNEL_URL!
set "NEW_TUNNEL=1"
echo       Tunnel online.

rem ================= 3. Done =================
:done
set "OPEN_URL=%DASHBOARD_URL%/?api=!TUNNEL_URL!"
echo.
echo [3/3] All good. Open the dashboard with this link (once per browser/device
echo       after each new tunnel URL; it is remembered afterwards):
echo.
echo       !OPEN_URL!
echo.
if "%NEW_TUNNEL%"=="1" start "" "!OPEN_URL!"
echo Keep the "JMS Backend" and "JMS Cloudflare tunnel" windows open - closing them stops the data.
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
for /f %%C in ('curl -s -m 8 -o nul -w "%%{http_code}" "%~1" 2^>nul') do set "CODE=%%C"
exit /b 0

@echo off
chcp 65001 > nul
title Telegram Mini App Tunnel - Бейни
echo ========================================================
echo   HTTPS-туннель для Telegram Mini App ресторана Бейни
echo ========================================================
echo.
echo Локальный веб-сервер бота работает на порту 3000.
echo Сейчас будет создан публичный защищенный HTTPS-адрес,
echo чтобы Mini App открывался на смартфонах внутри Telegram.
echo.
cd /d "%~dp0"
echo Скопируйте полученную ссылку и укажите в .env: WEBAPP_URL=https://...
echo.
call npx localtunnel --port 3000
pause

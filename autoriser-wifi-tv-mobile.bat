@echo off
title MDSK TV - Autoriser acces Wi-Fi (Telephone / Tablette / TV)
netsh http add urlacl url=http://+:5080/ user=Everyone
netsh advfirewall firewall add rule name="MDSK TV Port 5080" dir=in action=allow protocol=TCP localport=5080
echo.
echo Termine ! Relancez MDSK-TV.bat puis ouvrez l'adresse Wi-Fi affichee dans Parametres sur votre telephone, tablette ou TV.
pause

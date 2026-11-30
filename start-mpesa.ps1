# Run AFTER ngrok is running (ngrok http 8000)
$t = (Invoke-RestMethod http://127.0.0.1:4040/api/tunnels).tunnels | Where-Object { $_.proto -eq "https" } | Select-Object -First 1
if (-not $t) { Write-Host "ngrok isn't running. Start it: ngrok http 8000"; exit 1 }
. .\mpesa-keys.ps1
$env:MPESA_CALLBACK_BASE_URL = $t.public_url
Write-Host "Open the site at: $($t.public_url)"
python manage.py runserver
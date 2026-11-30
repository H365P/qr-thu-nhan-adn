# Script tự động tải file backup CSV + JSON từ server Render về máy mỗi 30 phút
$backupDir = Join-Path $PSScriptRoot "backups"
New-Item -ItemType Directory -Force $backupDir | Out-Null
$baseUrl = "https://qr-thu-nhan-adn.onrender.com"

Write-Host "Bắt đầu tự động backup mỗi 30 phút vào: $backupDir"
while ($true) {
    $stamp = Get-Date -Format "yyyyMMdd_HHmm"
    try {
        Invoke-WebRequest -Uri "$baseUrl/api/export.csv" -OutFile (Join-Path $backupDir "nghiem_thu_$stamp.csv") -TimeoutSec 45
        Invoke-WebRequest -Uri "$baseUrl/api/backup.json" -OutFile (Join-Path $backupDir "backup_$stamp.json") -TimeoutSec 45
        Write-Host "[$stamp] Backup thành công!"
    } catch {
        Write-Host "[$stamp] Lỗi backup: $($_.Exception.Message)"
    }
    Start-Sleep -Seconds 1800
}

# setup-cloudpc.ps1 - SSH (public key) + frp tunnel bootstrap for a TeleAgent Windows cloud PC
# ASCII only / CRLF / no BOM (Windows PowerShell 5.1 safe).
#
# Usage (elevated PowerShell on the cloud PC):
#   .\setup-cloudpc.ps1 -BaseUrl 'http://<PUBLIC_HOST>/dl-<RANDOM>' -PubKey 'ssh-ed25519 AAAA...'
#
# The BaseUrl directory must contain:
#   OpenSSH.zip        portable Win32-OpenSSH (sshd.exe, sftp-server.exe, ...)
#   hostkeys/ssh_host_ed25519_key(.pub), hostkeys/ssh_host_rsa_key(.pub)  (per-machine keys)
#   frpc.exe            frp client for Windows
#   frpc.json           see deploy/frpc.json.example
#   watchdog.ps1        restarts frpc when it dies (see deploy/README.md)
param(
  [Parameter(Mandatory=$true)][string]$BaseUrl,
  [Parameter(Mandatory=$true)][string]$PubKey
)
$ErrorActionPreference = 'Stop'
$Base = $BaseUrl.TrimEnd('/')
$Log  = 'C:\frp\setup.log'

New-Item -ItemType Directory -Force -Path 'C:\frp' | Out-Null
New-Item -ItemType Directory -Force -Path 'C:\ProgramData\ssh' | Out-Null
New-Item -ItemType Directory -Force -Path 'C:\ProgramData\ssh\logs' | Out-Null

function Log([string]$m) {
  $line = "{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  Write-Host $line
  Add-Content -LiteralPath $Log -Value $line -Encoding ASCII
}

function Get-WebFile([string]$rel, [string]$dst, [int]$timeoutSec = 180) {
  Log ('download ' + $Base + '/' + $rel + ' -> ' + $dst)
  Invoke-WebRequest -UseBasicParsing -Uri ($Base + '/' + $rel) -OutFile $dst -TimeoutSec $timeoutSec
}

# 0) admin check
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'ERROR: run this script in an elevated (Administrator) PowerShell.' -ForegroundColor Red
  exit 1
}
Log '=== setup start ==='

# 1) Defender exclusion (frpc is often flagged as HackTool)
try {
  Add-MpPreference -ExclusionPath 'C:\frp' -ErrorAction SilentlyContinue
  Log 'defender exclusion C:\frp set'
} catch {
  Log ('defender exclusion skipped: ' + $_.Exception.Message)
}

# 2) SSH public key (administrators read administrators_authorized_keys)
$ak = 'C:\ProgramData\ssh\administrators_authorized_keys'
$existing = ''
if (Test-Path -LiteralPath $ak) { $existing = [IO.File]::ReadAllText($ak) }
if ($existing.Contains($PubKey)) {
  Log 'authorized key already present'
} else {
  [IO.File]::AppendAllText($ak, $PubKey + "`r`n", (New-Object Text.ASCIIEncoding))
  Log 'authorized key appended'
}
icacls $ak /inheritance:r /grant:r "*S-1-5-18:F" /grant:r "*S-1-5-32-544:F" | Out-Null
Log 'acl set on administrators_authorized_keys'

# 3) portable OpenSSH
$sshdExe = 'C:\OpenSSH\sshd.exe'
if (-not (Test-Path -LiteralPath $sshdExe)) {
  Get-WebFile 'OpenSSH.zip' 'C:\frp\OpenSSH.zip' 240
  New-Item -ItemType Directory -Force -Path 'C:\OpenSSH' | Out-Null
  Expand-Archive -Path 'C:\frp\OpenSSH.zip' -DestinationPath 'C:\OpenSSH' -Force
  Log 'OpenSSH extracted to C:\OpenSSH'
} else {
  Log 'OpenSSH already present'
}

# host keys (generated per machine; copied only when missing)
$keys = @('ssh_host_ed25519_key','ssh_host_ed25519_key.pub','ssh_host_rsa_key','ssh_host_rsa_key.pub')
foreach ($k in $keys) {
  $dst = 'C:\ProgramData\ssh\' + $k
  if (-not (Test-Path -LiteralPath $dst)) {
    Get-WebFile ('hostkeys/' + $k) $dst 60
    Log ('hostkey downloaded: ' + $k)
  }
}
icacls 'C:\ProgramData\ssh\ssh_host_ed25519_key' /inheritance:r /grant:r "*S-1-5-18:F" /grant:r "*S-1-5-32-544:F" | Out-Null
icacls 'C:\ProgramData\ssh\ssh_host_rsa_key' /inheritance:r /grant:r "*S-1-5-18:F" /grant:r "*S-1-5-32-544:F" | Out-Null
Log 'host key acl set'

# sshd_config
$cfgLines = @(
  'Port 22',
  'AddressFamily any',
  'ListenAddress 0.0.0.0',
  'HostKey C:\ProgramData\ssh\ssh_host_ed25519_key',
  'HostKey C:\ProgramData\ssh\ssh_host_rsa_key',
  'PubkeyAuthentication yes',
  'PasswordAuthentication no',
  'PermitEmptyPasswords no',
  'Subsystem sftp sftp-server.exe',
  'Match Group administrators',
  '       AuthorizedKeysFile C:\ProgramData\ssh\administrators_authorized_keys'
)
Set-Content -LiteralPath 'C:\ProgramData\ssh\sshd_config' -Value $cfgLines -Encoding ASCII
Log 'sshd_config written'

# sshd service
$svc = Get-Service -Name sshd -ErrorAction SilentlyContinue
if ($svc) {
  if ($svc.Status -ne 'Stopped') { Stop-Service sshd -Force -ErrorAction SilentlyContinue }
  Set-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Services\sshd' -Name ImagePath -Value '"C:\OpenSSH\sshd.exe" -f "C:\ProgramData\ssh\sshd_config"'
  Set-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Services\sshd' -Name Start -Value 2
  Log 'sshd service updated'
} else {
  New-Service -Name sshd -BinaryPathName '"C:\OpenSSH\sshd.exe" -f "C:\ProgramData\ssh\sshd_config"' -DisplayName 'OpenSSH SSH Server' -StartupType Automatic | Out-Null
  sc.exe privs sshd SeAssignPrimaryTokenPrivilege/SeTcbPrivilege/SeBackupPrivilege/SeRestorePrivilege/SeImpersonatePrivilege | Out-Null
  Log 'sshd service created'
}
try {
  Start-Service sshd
  Log ('sshd status: ' + (Get-Service sshd).Status)
} catch {
  Log ('sshd start failed: ' + $_.Exception.Message)
  & C:\OpenSSH\sshd.exe -t -f C:\ProgramData\ssh\sshd_config 2>&1 | ForEach-Object { Log ('sshd -t: ' + $_) }
}

if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {
  try {
    New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
    Log 'firewall rule added'
  } catch { Log ('firewall rule skipped: ' + $_.Exception.Message) }
}

# Default shell = Windows PowerShell (same as a normal TeleAgent cloud PC)
Set-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -ErrorAction SilentlyContinue
Log 'DefaultShell set to PowerShell'

# 4) frp tunnel
Get-WebFile 'frpc.exe' 'C:\frp\frpc.exe' 300
Get-WebFile 'frpc.json' 'C:\frp\frpc.json' 60
Get-WebFile 'watchdog.ps1' 'C:\frp\watchdog.ps1' 60
Log 'frp files downloaded'

$task = Get-ScheduledTask -TaskName 'TA-frpc' -ErrorAction SilentlyContinue
if (-not $task) {
  $action = New-ScheduledTaskAction -Execute 'C:\frp\frpc.exe' -Argument '-c C:\frp\frpc.json'
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $taskPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName 'TA-frpc' -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Force | Out-Null
  Log 'task TA-frpc created'
} else {
  Log 'task TA-frpc already exists'
}
schtasks /create /tn TA-frpc-watchdog /tr "powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\frp\watchdog.ps1" /sc minute /mo 5 /ru SYSTEM /rl HIGHEST /f | Out-Null
$wd = Get-ScheduledTask -TaskName 'TA-frpc-watchdog'
$wd.Settings.ExecutionTimeLimit = 'PT0S'
Set-ScheduledTask -TaskName 'TA-frpc-watchdog' -Settings $wd.Settings | Out-Null
Log 'task TA-frpc-watchdog created'

Start-ScheduledTask -TaskName 'TA-frpc'
Start-Sleep -Seconds 8
$frpc = @(Get-Process frpc -ErrorAction SilentlyContinue)
Log ('frpc processes: ' + $frpc.Count)
if (Test-Path -LiteralPath 'C:\frp\frpc.log') {
  Log 'frpc.log tail:'
  Get-Content -LiteralPath 'C:\frp\frpc.log' -Tail 12 | ForEach-Object { Log ('  ' + $_) }
} else {
  Log 'frpc.log not created yet'
}
Log '=== setup done ==='

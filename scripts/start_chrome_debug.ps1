# Démarre (ou vérifie) Chrome avec le profil dédié TempProfile en mode debug (port 9222).
# Utile avant la veille quotidienne pour garantir une session prête et éviter l'erreur
# « TempProfile déjà ouvert sans mode debug ». Ne touche jamais au profil principal Chrome.
#
# Exemples :
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start_chrome_debug.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start_chrome_debug.ps1 -OpenLeboncoin
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start_chrome_debug.ps1 -InstallStartupTask
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start_chrome_debug.ps1 -RemoveStartupTask

param(
  [int]$Port = 9222,
  [string]$ProfileDir = (Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\TempProfile'),
  [switch]$OpenLeboncoin,
  [switch]$Minimized,
  [switch]$Quiet,
  [switch]$NoScheduledTask,
  [switch]$InstallStartupTask,
  [switch]$RemoveStartupTask
)

$ErrorActionPreference = 'Stop'
$startupTaskName = 'ImmoBrest - Chrome Debug Warmup'

function Write-Info([string]$Msg) {
  if (-not $Quiet) { Write-Host $Msg }
}

if ($RemoveStartupTask) {
  $existing = Get-ScheduledTask -TaskName $startupTaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Unregister-ScheduledTask -TaskName $startupTaskName -Confirm:$false
    Write-Info "Tâche « $startupTaskName » supprimée."
  } else {
    Write-Info "Aucune tâche « $startupTaskName » à supprimer."
  }
  exit 0
}

if ($InstallStartupTask) {
  $scriptPath = $MyInvocation.MyCommand.Path
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptPath`" -Minimized -Quiet -NoScheduledTask" `
    -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $trigger.Delay = 'PT30S'
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

  Register-ScheduledTask -TaskName $startupTaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Démarre le profil Chrome dédié ImmoBrest (TempProfile) en mode debug sur le port 9222 à la connexion.' -Force | Out-Null
  Write-Info "Tâche « $startupTaskName » installée (démarrage automatique 30s après ouverture de session)."
  exit 0
}

function Test-DebugPort([int]$DebugPort) {
  $tcp = $null
  try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $iar = $tcp.BeginConnect('127.0.0.1', $DebugPort, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(500, $false)) { return $false }
    $tcp.EndConnect($iar)
  } catch {
    return $false
  } finally {
    if ($tcp) { $tcp.Dispose() }
  }

  try {
    $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$DebugPort/json/version")
    $req.Timeout = 2000
    $req.Method = 'GET'
    $resp = $req.GetResponse()
    $resp.Close()
    return $true
  } catch {
    return $false
  }
}

function Get-ChromeExecutable {
  $candidates = @(
    $env:CHROME_BIN,
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  ) | Where-Object { $_ -and (Test-Path $_) }
  return ($candidates | Select-Object -First 1)
}

function Get-TempProfileChromeProcesses([string]$TargetProfileDir) {
  $norm = [Regex]::Escape($TargetProfileDir.TrimEnd('\'))
  $leaf = [Regex]::Escape((Split-Path -Leaf $TargetProfileDir.TrimEnd('\')))
  return Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $cmd = $_.CommandLine
    $cmd -and ($cmd -match '--user-data-dir=' ) -and (($cmd -match $norm) -or ($cmd -match $leaf))
  }
}

function Stop-NonDebugTempProfile([string]$TargetProfileDir, [int]$DebugPort) {
  $procs = @(Get-TempProfileChromeProcesses $TargetProfileDir)
  if ($procs.Count -eq 0) { return }

  $hasDebug = $procs | Where-Object { $_.CommandLine -match "--remote-debugging-port=$DebugPort" }
  if ($hasDebug) { return }

  Write-Info "Profil TempProfile détecté sans port debug $DebugPort : fermeture propre pour le relancer en mode debug..."
  $rootProcs = @($procs | Where-Object { $_.CommandLine -notmatch '--type=' })
  if ($rootProcs.Count -eq 0) { $rootProcs = $procs }

  foreach ($p in $rootProcs) {
    try {
      $proc = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
      if ($proc -and -not $proc.HasExited) {
        [void]$proc.CloseMainWindow()
      }
    } catch {}
  }

  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Milliseconds 800
    $remaining = @(Get-TempProfileChromeProcesses $TargetProfileDir)
    if ($remaining.Count -eq 0) {
      Write-Info 'Ancienne instance TempProfile fermée proprement.'
      return
    }
  }

  # Si des sous-processus TempProfile restent bloqués, on ne tue que ceux de TempProfile (jamais Profile 1).
  $remaining = @(Get-TempProfileChromeProcesses $TargetProfileDir)
  foreach ($p in $remaining) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
  Start-Sleep -Seconds 1
}

if (Test-DebugPort $Port) {
  Write-Info "Chrome en mode debug déjà actif sur le port $Port."
  if ($OpenLeboncoin) {
    try {
      $url = [Uri]::EscapeDataString('https://www.leboncoin.fr/my-searches')
      Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/new?$url" -Method Put -UseBasicParsing -TimeoutSec 5 | Out-Null
      Write-Info 'Onglet Leboncoin ouvert dans Chrome debug.'
    } catch {
      Write-Warning "Impossible d'ouvrir l'onglet Leboncoin : $_"
    }
  }
  exit 0
}

$chrome = Get-ChromeExecutable
if (-not $chrome) {
  throw 'Chrome introuvable (ni CHROME_BIN ni emplacement standard).'
}

New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null
Stop-NonDebugTempProfile -TargetProfileDir $ProfileDir -DebugPort $Port

# Si la tâche planifiée de préchauffage existe et qu'on utilise le port/profil par défaut,
# on la déclenche pour que Chrome tourne détaché dans la session Windows (survit à la fin d'un shell/agent).
$defaultProfileDir = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\TempProfile'
if (-not $NoScheduledTask -and $Port -eq 9222 -and ($ProfileDir.TrimEnd('\') -ieq $defaultProfileDir.TrimEnd('\'))) {
  $warmupTask = Get-ScheduledTask -TaskName $startupTaskName -ErrorAction SilentlyContinue
  if ($warmupTask -and $warmupTask.State -ne 'Disabled') {
    Write-Info "Démarrage détaché via la tâche Windows « $startupTaskName »..."
    try {
      Start-ScheduledTask -TaskName $startupTaskName -ErrorAction Stop
      for ($i = 0; $i -lt 15; $i++) {
        Start-Sleep -Seconds 1
        if (Test-DebugPort $Port) {
          Write-Info "Chrome debug prêt sur le port $Port (session détachée)."
          if ($OpenLeboncoin) {
            try {
              $url = [Uri]::EscapeDataString('https://www.leboncoin.fr/my-searches')
              Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/new?$url" -Method Put -UseBasicParsing -TimeoutSec 5 | Out-Null
              Write-Info 'Onglet Leboncoin ouvert dans Chrome debug.'
            } catch {}
          }
          exit 0
        }
      }
      Write-Info 'La tâche planifiée ne répond pas encore, bascule sur un lancement direct...'
    } catch {
      Write-Info "Impossible de déclencher la tâche planifiée ($($_.Exception.Message)), bascule sur un lancement direct..."
    }
  }
}

$argsList = @(
  "--remote-debugging-port=$Port",
  "--user-data-dir=`"$ProfileDir`"",
  '--no-first-run',
  '--no-default-browser-check'
)
if ($OpenLeboncoin) {
  $argsList += 'https://www.leboncoin.fr/my-searches'
}

$windowStyle = if ($Minimized -and -not $OpenLeboncoin) { 'Minimized' } else { 'Normal' }
Write-Info "Démarrage de Chrome (TempProfile) en mode debug sur le port $Port..."
$proc = Start-Process -FilePath $chrome -ArgumentList $argsList -WindowStyle $windowStyle -PassThru

$ready = $false
for ($i = 0; $i -lt 30 -and -not $ready; $i++) {
  Start-Sleep -Seconds 1
  $ready = Test-DebugPort $Port
}

if (-not $ready) {
  throw "Chrome n'expose pas le port $Port après 30s (vérifier si une autre application utilise le port $Port ou verrouille TempProfile)."
}

Write-Info "Chrome debug prêt sur le port $Port (PID $($proc.Id))."
exit 0

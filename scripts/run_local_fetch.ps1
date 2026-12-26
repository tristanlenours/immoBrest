# Fetch quotidien en local (Leboncoin + agences brestoises), puis mise à jour du site.
# Human est en pause : son site répond 403 aux scrapers, y compris depuis ce PC.
# Lancé par l'automatisation quotidienne Antigravity (« Veille quotidienne ImmoBrest »).
#
# Usage manuel :
#   powershell -File scripts\run_local_fetch.ps1 -Sources agencies                                                    # agences seules (7 sources)
#   powershell -File scripts\run_local_fetch.ps1 -Sources http_agencies                                               # agences sans Chrome (6 sources)
#   powershell -File scripts\run_local_fetch.ps1 -Sources leboncoin -RealEstateType maisons -Mode recent              # Leboncoin léger (nouveautés)
#   powershell -File scripts\run_local_fetch.ps1 -Sources leboncoin -RealEstateType appartements -Mode recent         # Leboncoin léger appartements
#   powershell -File scripts\run_local_fetch.ps1 -Sources leboncoin -RealEstateType maisons -Mode auto                # léger lun-sam, complet le dimanche
#   powershell -File scripts\run_local_fetch.ps1 -Sources leboncoin -RealEstateType maisons -Mode full                # Leboncoin complet (ventes)
#   powershell -File scripts\run_local_fetch.ps1 -Sources leboncoin -RealEstateType appartements -PriceMin 300000 -PriceMax 420000
#   powershell -File scripts\run_local_fetch.ps1 -KeepChromeOpen                                                      # laisse Chrome debug ouvert après la passe
#   powershell -File scripts\run_local_fetch.ps1 -DryRun                                                              # scrape sans rien écrire (base, git)

param(
  [switch]$DryRun,
  [ValidateSet('all', 'maisons', 'appartements')]
  [string]$RealEstateType = 'all',
  [ValidateSet('full', 'recent', 'auto')]
  [string]$Mode = 'full',
  [ValidateSet('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday')]
  [string]$FullDay = 'Sunday',
  [int]$PriceMin = 0,
  [int]$PriceMax = 0,
  [int]$MaxPages = 0,
  [string]$Sources = 'leboncoin,henry,barraine,luxior,laforet,century21,espaces_atypiques,foncia',
  [switch]$KeepChromeOpen
)

# Continue : git écrit sa progression sur stderr, ce que « Stop » traiterait comme une erreur.
$ErrorActionPreference = 'Continue'

# Recharge systématiquement le PATH complet (node, npm, git) pour les tâches planifiées et agents.
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($machinePath -or $userPath) {
  $env:Path = (@($machinePath, $userPath) | Where-Object { $_ }) -join ';'
}

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# Le dépôt est synchronisé entre plusieurs PC : seul le PC désigné fait le relevé, pour ne pas
# doubler les passages sur Leboncoin (contrôle anti-robot) ni se disputer les commits.
# Autre PC : définir la variable d'environnement IMMO_FETCH_HOST, ou modifier la valeur ci-dessous.
$fetchHost = if ($env:IMMO_FETCH_HOST) { $env:IMMO_FETCH_HOST } else { 'RAFIKII' }
if ($env:COMPUTERNAME -ne $fetchHost) {
  Write-Host "Relevé réservé au PC $fetchHost (ce PC : $env:COMPUTERNAME). Rien à faire."
  exit 0
}

$effectiveMode = $Mode
if ($Mode -eq 'auto') {
  $todayName = (Get-Date).DayOfWeek.ToString()
  $effectiveMode = if ($todayName -eq $FullDay) { 'full' } else { 'recent' }
}

$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
Get-ChildItem $logDir -Filter 'local_fetch_*.log' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Force
Get-ChildItem $logDir -Filter 'leboncoin_diag_*.jpg' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-14) } | Remove-Item -Force
$logSuffix = ''
if ($Sources -eq 'agencies' -or $Sources -eq 'http_agencies') { $logSuffix = "_$Sources" }
elseif ($RealEstateType -ne 'all') { $logSuffix = "_$RealEstateType" }
if ($effectiveMode -eq 'recent') { $logSuffix += '_recent' }
Start-Transcript -Path (Join-Path $logDir ('local_fetch_{0:yyyyMMdd_HHmmss}{1}.log' -f (Get-Date), $logSuffix)) | Out-Null

function Invoke-Native([string]$Exe, [string[]]$Arguments) {
  & $Exe @Arguments 2>&1 | Out-Host
  if ($LASTEXITCODE -ne 0) {
    throw "$Exe $($Arguments -join ' ') a échoué (code $LASTEXITCODE)"
  }
}

function Invoke-Git([string[]]$Arguments, [int]$MaxAttempts = 5) {
  $indexLock = Join-Path $root '.git\index.lock'
  for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    # Attend brièvement si un autre processus (IDE, synchro) détient .git/index.lock.
    $waitChecks = 0
    while ((Test-Path $indexLock) -and $waitChecks -lt 5) {
      Write-Host "Attente de la libération de .git/index.lock ($($waitChecks + 1)/5)..." -ForegroundColor Yellow
      Start-Sleep -Seconds 3
      $waitChecks++
    }

    $output = & git @Arguments 2>&1
    $code = $LASTEXITCODE
    $output | Out-Host
    if ($code -eq 0) { return }

    $joined = ($output | ForEach-Object { "$_" }) -join "`n"
    if ($attempt -lt $MaxAttempts -and $joined -match 'index\.lock|Another git process') {
      Write-Host "Contention git (index.lock), nouvelle tentative ($attempt/$MaxAttempts) dans 4s..." -ForegroundColor Yellow
      Start-Sleep -Seconds 4
      continue
    }
    throw "git $($Arguments -join ' ') a échoué (code $code)"
  }
}

function Test-DebugPort([int]$DebugPort = 9222) {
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

function Stop-TempProfileChrome([string]$TargetProfileDir) {
  $norm = [Regex]::Escape($TargetProfileDir.TrimEnd('\'))
  $leaf = [Regex]::Escape((Split-Path -Leaf $TargetProfileDir.TrimEnd('\')))
  $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $cmd = $_.CommandLine
    $cmd -and ($cmd -match '--user-data-dir=') -and (($cmd -match $norm) -or ($cmd -match $leaf))
  })
  if ($procs.Count -eq 0) { return }

  $rootProcs = @($procs | Where-Object { $_.CommandLine -notmatch '--type=' })
  if ($rootProcs.Count -eq 0) { $rootProcs = $procs }
  foreach ($p in $rootProcs) {
    try {
      $proc = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
      if ($proc -and -not $proc.HasExited) { [void]$proc.CloseMainWindow() }
    } catch {}
  }

  for ($i = 0; $i -lt 8; $i++) {
    Start-Sleep -Milliseconds 700
    $left = @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
      $cmd = $_.CommandLine
      $cmd -and ($cmd -match '--user-data-dir=') -and (($cmd -match $norm) -or ($cmd -match $leaf))
    })
    if ($left.Count -eq 0) { return }
  }

  foreach ($p in $procs) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
}

function Acquire-RunLock([string]$LockFile, [int]$MaxWaitSeconds = 300) {
  New-Item -ItemType Directory -Force (Split-Path -Parent $LockFile) | Out-Null
  $deadline = (Get-Date).AddSeconds($MaxWaitSeconds)
  while ($true) {
    if (-not (Test-Path $LockFile)) { break }
    $holderPid = $null
    try {
      $raw = (Get-Content $LockFile -Raw -ErrorAction SilentlyContinue).Trim()
      if ($raw -match '^(\d+)') { $holderPid = [int]$matches[1] }
    } catch {}

    $stillRunning = $false
    if ($holderPid -and $holderPid -ne $PID) {
      $proc = Get-Process -Id $holderPid -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -match 'powershell|pwsh') { $stillRunning = $true }
    }

    if (-not $stillRunning) {
      Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
      break
    }

    if ((Get-Date) -ge $deadline) {
      throw "Un autre relevé ImmoBrest (PID $holderPid) tourne déjà depuis plus de $MaxWaitSeconds s."
    }
    Write-Host "Autre relevé ImmoBrest actif (PID $holderPid), attente 5s..." -ForegroundColor Yellow
    Start-Sleep -Seconds 5
  }
  Set-Content -Path $LockFile -Value "$PID $(Get-Date -Format 'o')" -Encoding UTF8
}

$failed = $false
$lockFile = Join-Path $root '.cache\run_local_fetch.lock'
$lockAcquired = $false
$profileDir = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\TempProfile'
$chromeWasAlreadyRunning = $false
$weStartedChrome = $false
$leboncoinBlocked = $false
$statusFile = Join-Path $logDir 'last_fetch_status.json'
$runStartedAt = Get-Date

try {
  Acquire-RunLock -LockFile $lockFile
  $lockAcquired = $true

  $passLabel = if ($RealEstateType -ne 'all') { " [$RealEstateType]" } else { '' }
  $modeLabel = if ($Mode -eq 'auto') { " [mode=auto->$effectiveMode]" } elseif ($effectiveMode -eq 'recent') { ' [mode=recent]' } else { '' }
  Write-Host "=== Fetch local ImmoBrest $(Get-Date -Format 'yyyy-MM-dd HH:mm')$passLabel$modeLabel $(if ($DryRun) { '(DRY-RUN)' }) ==="

  # 1. Chrome en mode debug (profil dédié TempProfile) si une source Chrome est demandée
  $sourceList = $Sources.Split(',') | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ }
  $needsChrome = ($sourceList -contains 'leboncoin') -or ($sourceList -contains 'luxior') -or ($sourceList -contains 'agencies')
  if ($needsChrome) {
    $chromeWasAlreadyRunning = Test-DebugPort 9222
    if ($chromeWasAlreadyRunning) {
      Write-Host 'Chrome en mode debug déjà actif sur le port 9222 (réutilisation de la session).'
    } else {
      $chromeHelper = Join-Path $PSScriptRoot 'start_chrome_debug.ps1'
      & powershell -NoProfile -ExecutionPolicy Bypass -File $chromeHelper -Port 9222 -ProfileDir $profileDir 2>&1 | Out-Host
      if ($LASTEXITCODE -ne 0 -or -not (Test-DebugPort 9222)) {
        throw "Impossible de démarrer Chrome en mode debug sur le port 9222."
      }
      $weStartedChrome = $true
    }
  }

  # 2. Récupérer les commits du cloud avant de travailler
  if (-not $DryRun) {
    Invoke-Git @('pull', '--rebase', '--autostash', 'origin', 'main')
  }

  # 3. Fetch (le code de sortie est non nul si une source échoue ; on continue pour mettre le site à jour)
  $prevKeepTab = $env:LEBONCOIN_KEEP_TAB_ON_BLOCK
  $env:LEBONCOIN_KEEP_TAB_ON_BLOCK = '1'
  try {
    $fetchArgs = @('--env-file=.env', '.agents/skills/leboncoin_fetch/scripts/fetch_listings.js', "--sources=$Sources", "--real-estate-type=$RealEstateType", "--mode=$effectiveMode")
    if ($PriceMin -gt 0) { $fetchArgs += "--price-min=$PriceMin" }
    if ($PriceMax -gt 0) { $fetchArgs += "--price-max=$PriceMax" }
    if ($MaxPages -gt 0) { $fetchArgs += "--max-pages=$MaxPages" }
    if ($DryRun) { $fetchArgs += '--dry-run' }
    & node @fetchArgs 2>&1 | Tee-Object -Variable fetchOutput | Out-Host
    $fetchExitCode = $LASTEXITCODE
  } finally {
    $env:LEBONCOIN_KEEP_TAB_ON_BLOCK = $prevKeepTab
  }

  $fetchText = ($fetchOutput | ForEach-Object { "$_" }) -join "`n"
  $zeroResults = $fetchText -match '0 unique properties found'
  if ($fetchText -match 'CIRCUIT BREAKER|Vérification humaine / CAPTCHA') {
    $leboncoinBlocked = $true
  } elseif ((Test-Path $statusFile) -and (Get-Item $statusFile).LastWriteTime -ge $runStartedAt) {
    try {
      $statusObj = Get-Content $statusFile -Raw | ConvertFrom-Json
      if ($statusObj.leboncoinBlocked -or $statusObj.leboncoinCaptcha) { $leboncoinBlocked = $true }
    } catch {}
  }

  if ($fetchExitCode -ne 0) {
    $failed = $true
    Write-Host "Le fetch a signalé des erreurs (code $fetchExitCode) : voir immo_run_log." -ForegroundColor Yellow
  }

  # 4. Régénérer le site, commiter et déployer (inutile si le relevé a échoué avec 0 annonce)
  if (-not $DryRun) {
    if ($failed -and $zeroResults) {
      Write-Host 'Relevé en échec avec 0 annonce : régénération du site ignorée.' -ForegroundColor Yellow
    } else {
      Invoke-Native 'npm' @('run', 'generate')
      Invoke-Git @('add', '-A', 'docs', 'leboncoin_searches')
      & git diff --cached --quiet
      if ($LASTEXITCODE -ne 0) {
        $commitSuffix = if ($RealEstateType -ne 'all') { " ($RealEstateType, local)" } else { ' (local)' }
        Invoke-Git @('commit', '-m', "chore: actualiser les annonces du $(Get-Date -Format 'yyyy-MM-dd')$commitSuffix")
        Invoke-Git @('pull', '--rebase', '--autostash', 'origin', 'main')
        Invoke-Git @('push', 'origin', 'HEAD:main')
        Write-Host 'Site mis à jour et poussé.'
      } else {
        Write-Host 'Aucun changement à publier.'
      }
    }
  }
} catch {
  $failed = $true
  Write-Host "ERREUR : $_" -ForegroundColor Red
  if ((Test-Path (Join-Path $root '.git\rebase-merge')) -or (Test-Path (Join-Path $root '.git\rebase-apply'))) {
    & git rebase --abort 2>$null
  }
} finally {
  if ($weStartedChrome) {
    if ($KeepChromeOpen) {
      Write-Host 'Chrome (TempProfile) laissé ouvert sur le port 9222 (-KeepChromeOpen).'
    } elseif ($leboncoinBlocked) {
      Write-Host 'Leboncoin demande une vérification humaine : Chrome (TempProfile) et l''onglet Leboncoin sont laissés ouverts sur le port 9222 pour validation manuelle.' -ForegroundColor Yellow
    } else {
      # Fermeture propre pour préserver les cookies et éviter de corrompre TempProfile.
      Stop-TempProfileChrome -TargetProfileDir $profileDir
    }
  }
  if ($lockAcquired -and (Test-Path $lockFile)) {
    Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
  }
  Stop-Transcript | Out-Null
}

if ($failed) { exit 1 }

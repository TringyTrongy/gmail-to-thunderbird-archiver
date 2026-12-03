# Gmail to Thunderbird - setup for the current Windows user.
# Double-click Install.cmd (it runs this script), or run it in PowerShell.
#
#  1. Makes sure Node.js is installed (offers to install it with winget).
#  2. Registers the helper with Chrome, Edge, Firefox and Thunderbird (current user only, no admin).
#  3. Builds the Thunderbird add-on and the Firefox extension into dist\.
#  4. Walks you through loading the browser extension and the Thunderbird add-on.
#
# Safe to run again at any time, e.g. after moving this folder or updating it.
param([switch]$Quiet)  # -Quiet: register and build only, no guided steps

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$hostName = 'com.g2t.host'
$hostDir = Join-Path $root 'native-host'
$dist = Join-Path $root 'dist'
$chromeExtId = (Get-Content (Join-Path $root 'keys\extension-id.txt') -Raw).Trim()
$thunderbirdAddonId = 'gmail-to-thunderbird@local'
$firefoxExtId = 'gmail-to-thunderbird-archiver@tringytrongy'
$utf8 = New-Object System.Text.UTF8Encoding($false)   # browsers want JSON without a BOM

function Step($n, $text) { Write-Host ''; Write-Host "[$n] $text" -ForegroundColor Cyan }
function Pause-Step($text) { if (-not $Quiet) { Read-Host "    $text  (press Enter)" | Out-Null } }

# ---------- 1. Node.js ----------
Step 1 'Checking for Node.js'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Write-Host '    Node.js is not installed. The helper that connects your browser and Thunderbird needs it.'
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget -and -not $Quiet -and (Read-Host '    Install Node.js LTS now with winget? [Y/n]') -notmatch '^[nN]') {
    winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node -and (Test-Path "$env:ProgramFiles\nodejs\node.exe")) { $node = "$env:ProgramFiles\nodejs\node.exe" }
  }
  if (-not $node) { throw 'Node.js is required. Install the LTS version from https://nodejs.org, then run this again.' }
}
Write-Host "    Using $node"

# ---------- 2. Register the helper ----------
Step 2 'Registering the helper'
$bat = Join-Path $hostDir 'run-host.bat'
[IO.File]::WriteAllText($bat, "@echo off`r`n`"$node`" `"%~dp0host.js`" %*`r`n", [Text.Encoding]::ASCII)

$chromeJson = Join-Path $hostDir "$hostName.chrome.json"
$mozJson = Join-Path $hostDir "$hostName.mozilla.json"
$common = @{ name = $hostName; description = 'Gmail to Thunderbird helper'; path = $bat; type = 'stdio' }
[IO.File]::WriteAllText($chromeJson, (($common + @{ allowed_origins = @("chrome-extension://$chromeExtId/") }) | ConvertTo-Json), $utf8)
[IO.File]::WriteAllText($mozJson, (($common + @{ allowed_extensions = @($thunderbirdAddonId, $firefoxExtId) }) | ConvertTo-Json), $utf8)

$keys = @(
  @("HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName", $chromeJson),
  @("HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName", $chromeJson),
  @("HKCU:\Software\Mozilla\NativeMessagingHosts\$hostName", $mozJson))   # Firefox and Thunderbird
foreach ($pair in $keys) {
  New-Item -Path $pair[0] -Force | Out-Null
  Set-Item -Path $pair[0] -Value $pair[1]
}
New-Item -ItemType Directory -Force (Join-Path $root 'queue') | Out-Null
Write-Host '    Done (Chrome, Edge, Firefox, Thunderbird).'

# ---------- 3. Build ----------
Step 3 'Building the add-ons'
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
New-Item -ItemType Directory -Force $dist | Out-Null

# .xpi files are zips with forward-slash paths. $overrides: relative path -> text content.
function Build-Zip($srcDir, $outFile, $overrides = @{}) {
  if (Test-Path $outFile) { Remove-Item $outFile -Force }
  $zip = [IO.Compression.ZipFile]::Open($outFile, 'Create')
  try {
    Get-ChildItem $srcDir -Recurse -File | ForEach-Object {
      $rel = $_.FullName.Substring($srcDir.Length + 1).Replace('\', '/')
      if ($overrides.ContainsKey($rel)) {
        $entry = $zip.CreateEntry($rel)
        $w = New-Object IO.StreamWriter($entry.Open(), $utf8)
        try { $w.Write($overrides[$rel]) } finally { $w.Dispose() }
      } else {
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel) | Out-Null
      }
    }
  } finally { $zip.Dispose() }
}

$tbXpi = Join-Path $dist 'gmail-to-thunderbird.xpi'
Build-Zip (Join-Path $root 'thunderbird-addon') $tbXpi

# Firefox: same extension, different manifest (no Chrome "key", background
# scripts instead of a service worker, a Gecko add-on id).
$extDir = Join-Path $root 'extension'
$m = Get-Content (Join-Path $extDir 'manifest.json') -Raw | ConvertFrom-Json
$m.PSObject.Properties.Remove('key')
$m.background = [pscustomobject]@{ scripts = @('background.js') }
$m | Add-Member -NotePropertyName browser_specific_settings -NotePropertyValue ([pscustomobject]@{
    gecko = [pscustomobject]@{ id = $firefoxExtId; strict_min_version = '140.0'
      # Required by addons.mozilla.org for signing: this extension collects nothing.
      data_collection_permissions = [pscustomobject]@{ required = @('none') } }
    # Firefox for Android only understands data_collection_permissions from 142.
    gecko_android = [pscustomobject]@{ strict_min_version = '142.0' } }) -Force
$ffManifest = $m | ConvertTo-Json -Depth 10
$ffXpi = Join-Path $dist 'gmail-to-thunderbird-firefox.xpi'
Build-Zip $extDir $ffXpi @{ 'manifest.json' = $ffManifest }
# Unpacked copy too: Firefox's "Load Temporary Add-on" wants a manifest.json.
$ffDir = Join-Path $dist 'firefox'
if (Test-Path $ffDir) { Remove-Item $ffDir -Recurse -Force }
Copy-Item $extDir $ffDir -Recurse
[IO.File]::WriteAllText((Join-Path $ffDir 'manifest.json'), $ffManifest, $utf8)
Write-Host "    $tbXpi"
Write-Host "    $ffXpi"

if ($Quiet) { return }

# ---------- 4. Guided steps ----------
Step 4 'Add the extension to your browser'
Write-Host '    Chrome or Edge:'
Write-Host '      a. Open chrome://extensions (Edge: edge://extensions) and turn on "Developer mode".'
Write-Host '      b. Click "Load unpacked" and choose this folder (its path is now on your clipboard):'
Write-Host "         $extDir" -ForegroundColor Yellow
Write-Host "      c. The ID shown must be $chromeExtId."
Write-Host '    Firefox: see "Firefox" in README.md (it needs a signed copy for permanent use).'
Set-Clipboard -Value $extDir
Pause-Step 'Done with the browser?'

Step 5 'Add the add-on to Thunderbird'
Write-Host '      a. In Thunderbird press Ctrl+Shift+A (Add-ons and Themes).'
Write-Host '      b. Click the gear icon > "Install Add-on From File..." and pick:'
Write-Host "         $tbXpi" -ForegroundColor Yellow
Write-Host '      c. Accept the "full access" warning (needed to import into local archive folders).'
Write-Host '      d. Optional: open the add-on''s Options to choose where each Gmail account''s emails go.'
Start-Process explorer.exe "/select,`"$tbXpi`""
Pause-Step 'Done with Thunderbird?'

Write-Host ''
Write-Host 'All set. Reload any open Gmail tabs, tick some emails, and click the extension''s toolbar icon.' -ForegroundColor Green

# InDesignr Laser: bring in PiLight's newest code, build, and publish a release that the app's
# Help > Check for Updates finds (src-tauri/src/updater.rs reads blueman43-hash/InDesignr-Laser).
#
#   powershell -File scripts\indesignr-release.ps1                 # merge PiLight's main, build, release
#   powershell -File scripts\indesignr-release.ps1 -NoMerge        # release what is here, without PiLight's news
#   powershell -File scripts\indesignr-release.ps1 -Notes "What changed"
#
# Remotes: "upstream" is PiLight (github.com/stevemakeseverything/PiLight), "origin" is InDesignr-Laser.
# Roger, 2026-12-18: "I still need to able to check and update based on github updates".
param([switch]$NoMerge, [string]$Notes = "")
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"

function Step($t) { Write-Host "`n== $t" -ForegroundColor Cyan }
function Run($exe, [string[]]$a) { & $exe @a; if ($LASTEXITCODE -ne 0) { throw "$exe $($a -join ' ') failed ($LASTEXITCODE)" } }

if ((git branch --show-current) -ne "indesignr") { throw "Switch to the indesignr branch first." }
if (git status --porcelain --untracked-files=no) { throw "There are changes not committed yet. Commit them first." }

$before = git rev-parse HEAD
if (-not $NoMerge) {
  Step "Bringing in PiLight's newest code"
  Run git @("fetch", "upstream")
  & git merge --no-edit upstream/main
  if ($LASTEXITCODE -ne 0) {
    throw "PiLight's changes clash with InDesignr's (git status lists the files). Settle them, commit, and run this again with -NoMerge."
  }
}

# the version: PiLight's, and InDesignr's build on top of it
$ver = (Get-Content src-tauri\tauri.conf.json -Raw | ConvertFrom-Json).version
Run git @("fetch", "origin", "--tags")
$last = git tag --list "v$ver-ind.*" | ForEach-Object { [int]($_ -replace ".*-ind\.", "") } | Sort-Object | Select-Object -Last 1
$build = if ($last) { $last + 1 } else { 1 }
$tag = "v$ver-ind.$build"
Step "Making $tag"
$up = "src-tauri\src\updater.rs"
# read and write as UTF-8 without a BOM: Windows PowerShell 5's Get-Content / Set-Content would garble the file
$utf8 = New-Object System.Text.UTF8Encoding($false)
$upPath = (Resolve-Path $up).Path
$text = [System.IO.File]::ReadAllText($upPath, $utf8) -replace "pub const IND_BUILD: u64 = \d+;", "pub const IND_BUILD: u64 = $build;"
[System.IO.File]::WriteAllText($upPath, $text, $utf8)

Step "Checking"
Run npx @("tsc", "--noEmit", "-p", ".")
Run cargo @("test", "--release", "--bin", "pilight", "indesignr")
Run cargo @("test", "--release", "--bin", "pilight", "updater")

Step "Building the installer (about 6 minutes)"
Run npx @("tauri", "build", "--bundles", "nsis")
$built = Get-ChildItem "target\release\bundle\nsis\*-setup.exe" | Sort-Object LastWriteTime | Select-Object -Last 1
$asset = Join-Path $env:TEMP "InDesignr Laser_$($tag.TrimStart('v'))_x64-setup.exe"
Copy-Item $built.FullName $asset -Force

Step "Publishing"
if (-not $Notes) {
  $news = git log --no-merges --format="- %s" "$before..HEAD" | Select-Object -First 30
  $Notes = if ($news) { "What's new:`n`n" + ($news -join "`n") } else { "A new build of InDesignr Laser." }
}
git add $up
if (git diff --cached --name-only) {
  Run git @("commit", "-q", "-m", "InDesignr Laser $($tag.TrimStart('v'))", "-m", "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>")
}
Run git @("tag", $tag)
Run git @("push", "origin", "indesignr", $tag)
Run gh @("release", "create", $tag, $asset, "--repo", "blueman43-hash/InDesignr-Laser", "--title", "InDesignr Laser $($tag.TrimStart('v'))", "--notes", $Notes)
Write-Host "`nReleased $tag. Help > Check for Updates in InDesignr Laser now offers it." -ForegroundColor Green

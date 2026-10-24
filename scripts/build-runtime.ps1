<#
.SYNOPSIS
Build the original-HOD1 browser runtime (berrry-wine + patches) into runtime/dist.

.DESCRIPTION
Windows entry point for runtime/berrry/build.sh, which initialises the pinned
berrry-wine submodule with LF line endings, applies runtime/berrry/patches/series,
installs npm deps without install scripts or browser downloads, builds the wasm with
upstream's bash build (tools/build.sh), compiles the adapter and stages runtime/dist.

Upstream's build is a bash script, so this runs it under Git for Windows' bash. The
`bash` on PATH is often WSL's (C:\Windows\System32 or WindowsApps), which would see a
different Node and filesystem, so the Git Bash next to git.exe is used explicitly.

.EXAMPLE
pwsh -File scripts/build-runtime.ps1
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts\build-runtime.ps1 -ForceWasm
#>
param(
    [switch]$ForceWasm,
    [switch]$NoStage
)
$ErrorActionPreference = 'Stop'

$git = Get-Command git -ErrorAction SilentlyContinue
if (-not $git) { throw 'git (Git for Windows) is required' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js (>= 20) is required' }

# git.exe lives in <Git>\cmd or <Git>\bin (or mingw64\bin); bash.exe in <Git>\bin.
$bash = $null
$dir = Split-Path $git.Source -Parent
for ($i = 0; $i -lt 3 -and -not $bash; $i++) {
    $candidate = Join-Path $dir 'bin\bash.exe'
    if (Test-Path $candidate) { $bash = $candidate }
    $dir = Split-Path $dir -Parent
}
if (-not $bash) { throw "Git Bash not found near $($git.Source); install Git for Windows" }

$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$script = Join-Path $root 'runtime\berrry\build.sh'
$opts = @()
if ($ForceWasm) { $opts += '--force-wasm' }
if ($NoStage) { $opts += '--no-stage' }

Write-Host "[build-runtime] using $bash"
& $bash $script.Replace('\', '/') @opts
if ($LASTEXITCODE -ne 0) { throw "build-runtime failed (exit $LASTEXITCODE)" }

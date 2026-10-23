param([string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit')
$ErrorActionPreference = 'Stop'
$toolkitPath = [IO.Path]::GetFullPath($ToolkitRoot)
$projectPath = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
if ($toolkitPath -eq $projectPath -or $toolkitPath.StartsWith($projectPath + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Keep the external toolkit outside the project source repository.'
}
New-Item -ItemType Directory -Path (Join-Path $toolkitPath 'references'),(Join-Path $toolkitPath 'manifests') -Force | Out-Null
$references = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'reference-sources.lock.json') -Raw | ConvertFrom-Json).references
# Code/documentation snapshots, deliberately excluding binaries and game data.
$patterns = @(
    '*.md','*.txt','*.cs','*.csproj','*.props','*.targets','*.sln','*.slnx',
    '*.cpp','*.c','*.h','*.hpp','*.py','*.ts','*.tsx','*.js','*.jsx','*.mjs','*.cjs',
    '*.json','*.yaml','*.yml','*.toml','*.xml','*.html','*.css','*.scss',
    '*.glsl','*.hlsl','*.shader','*.sh','*.ps1','*.bat','*.cmd',
    'LICENSE*','COPYING*','NOTICE*','.gitignore','.gitattributes','Dockerfile','Makefile',
    '!**/UnityLibs/**','!**/thirdparty/**','!**/node_modules/**',
    '!/game/**','!/scenes/**','!/original/**','!/remaster-2x/**'
)
$records = @()
foreach ($referencePin in $references) {
    $repository = $referencePin.repository
    $slug = $repository.Replace('/','--')
    $destination = Join-Path (Join-Path $toolkitPath 'references') $slug
    if (Test-Path -LiteralPath $destination) {
        if (-not (Test-Path -LiteralPath (Join-Path $destination '.git'))) { throw "Existing non-Git target: $destination" }
        $existingRemote = git -C $destination remote get-url origin
        if ($LASTEXITCODE -ne 0 -or $existingRemote -ne "https://github.com/$repository.git") { throw "Unexpected existing checkout: $destination" }
        $existingCommit = git -C $destination rev-parse HEAD
        if ($LASTEXITCODE -ne 0 -or $existingCommit -ne $referencePin.commit) { throw "Existing reference differs from lock; preserve and inspect it: $repository" }
        Write-Output "Keeping existing pinned reference: $repository"
    } else {
        Write-Output "Downloading source reference: $repository"
        git clone --depth 1 --filter=blob:none --no-checkout "https://github.com/$repository.git" $destination
        if ($LASTEXITCODE -ne 0) { throw "Clone failed: $repository" }
        $downloadedCommit = git -C $destination rev-parse HEAD
        if ($LASTEXITCODE -ne 0) { throw "Cannot inspect cloned reference: $repository" }
        if ($downloadedCommit -ne $referencePin.commit) {
            git -C $destination fetch --depth 1 origin $referencePin.commit
            if ($LASTEXITCODE -ne 0) { throw "Cannot fetch locked commit: $repository" }
        }
        git -C $destination sparse-checkout init --no-cone
        if ($LASTEXITCODE -ne 0) { throw "Sparse checkout init failed: $repository" }
        $patterns | git -C $destination sparse-checkout set --no-cone --stdin
        if ($LASTEXITCODE -ne 0) { throw "Sparse patterns failed: $repository" }
        git -C $destination checkout --detach $referencePin.commit
        if ($LASTEXITCODE -ne 0) { throw "Source checkout failed: $repository" }
    }
    $headCommit = git -C $destination rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw "Cannot read checkpoint: $repository" }
    $files = @(Get-ChildItem -LiteralPath $destination -Recurse -File -Force | Where-Object { -not $_.FullName.StartsWith((Join-Path $destination '.git') + '\', [StringComparison]::OrdinalIgnoreCase) })
    $binaries = @($files | Where-Object { $_.Extension -in @('.exe','.dll','.zip','.7z','.bin','.assets','.bundle','.wav','.mp3','.ogg','.bank') })
    if ($binaries.Count -gt 0) { throw "Unexpected binary/game assets in reference snapshot: $repository" }
    $records += [pscustomobject]@{repository=$repository;url="https://github.com/$repository";commit=$headCommit;path=$destination;files=$files.Count;snapshot='Sparse code/documentation only; not a complete build checkout'}
}
[pscustomobject]@{createdUtc=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ');references=$records} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $toolkitPath 'manifests\references.json') -Encoding utf8
Write-Output "Reference manifest: $(Join-Path $toolkitPath 'manifests\references.json')"

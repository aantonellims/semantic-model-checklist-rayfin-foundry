<#
.SYNOPSIS
Puts the changes of this bundle on a new branch of your Git repository, pushes the branch and opens a pull request.

.DESCRIPTION
What it does, in this order:
  1. Checks git (and gh, unless -NoPr), the repository and the names of the branches. It refuses a working tree with uncommitted changes.
  2. Creates a new branch from the base branch.
  3. Commit "Baseline": makes the model folder equal to baseline/<model>.SemanticModel (the model as it was), when the repository does not hold exactly that yet.
  4. Commit with the changes: makes the model folder equal to proposed/<model>.SemanticModel, and stores change-set.json as .smc/change-sets/<model folder>.json.
  5. Commit "pipeline kit": adds the pipeline tool (.smc) and, for a GitHub repository, the workflow, when they are not in the repository yet.
  6. Pushes the branch and runs "gh pr create" with PR-BODY.md as the description.

It never deletes anything outside the model folder, never force-pushes and never touches another branch. Files that belong to a person's machine
(.gitignore, .pbi/localSettings.json and similar) are left alone. Nothing here changes the live model: that happens only when your pipeline runs.

.PARAMETER Repo
The top folder of a clone of your repository (the folder that holds .git). Required.

.PARAMETER Branch
Name of the new branch. Default: smc/<model>-<yyyymmddhhmm>.

.PARAMETER Base
The branch the new branch starts from and the pull request goes to. Default: the default branch of the repository.

.PARAMETER ModelFolder
Where the model folder is, relative to the top of the repository. Default: <model>.SemanticModel at the top.

.PARAMETER DryRun
Shows every step and changes nothing.

.PARAMETER NoPr
Does not use gh: the branch is pushed, and you open the pull request yourself (for Azure DevOps, for example).

.EXAMPLE
./apply-bundle.ps1 -Repo C:\src\my-models -DryRun

.EXAMPLE
./apply-bundle.ps1 -Repo C:\src\my-models
#>
[CmdletBinding()]
param(
    [string]$Repo,
    [string]$Branch,
    [string]$Base,
    [string]$ModelFolder,
    [switch]$DryRun,
    [switch]$NoPr
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
# A file or folder name is never a pattern for git.
$env:GIT_LITERAL_PATHSPECS = '1'

$BundleRoot = $PSScriptRoot
if (-not $BundleRoot) { $BundleRoot = Split-Path -Parent $MyInvocation.MyCommand.Path }
$Suffix = '.SemanticModel'
$WorkflowPath = '.github/workflows/apply-semantic-model.yml'
# Files that belong to a person's machine, not to the model: never copied, never removed. Lower case.
$LocalOnlyNames = @('.gitignore', '.gitattributes', '.ds_store', 'thumbs.db', 'desktop.ini')
$LocalOnlyPaths = @('.pbi/localsettings.json', '.pbi/cache.abf')

$script:RepoRoot = ''
$script:OriginalBranch = '<your branch>'
$script:Progress = New-Object System.Collections.Generic.List[string]

function Show([string]$Text) { Write-Host $Text }
function Plan([string]$Text) { if ($DryRun) { Write-Host "  would: $Text" } else { Write-Host "  $Text" } }

function Test-Tool([string]$Name) { return [bool](Get-Command $Name -ErrorAction SilentlyContinue) }

# Plain .NET, so that nothing depends on a module being found (Windows PowerShell started from PowerShell 7 can lose the module that holds its hashing cmdlet).
function Get-Sha256([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $stream = [System.IO.File]::OpenRead($Path)
        try { return [System.BitConverter]::ToString($sha.ComputeHash($stream)) } finally { $stream.Dispose() }
    }
    finally { $sha.Dispose() }
}

function Invoke-Native {
    param([string]$File, [string[]]$Arguments, [switch]$AllowFailure)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $all = @(& $File @Arguments 2>&1)
        $code = $LASTEXITCODE
    }
    finally { $ErrorActionPreference = $previous }
    # What a program prints on its standard output is its answer; what it prints on the error stream (warnings, hints) is only for a message.
    $answer = (@($all | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) -join "`n").Trim()
    $said = (@($all | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) -join "`n").Trim()
    $both = (@($said, $answer) | Where-Object { $_ }) -join "`n"
    if ($code -ne 0 -and -not $AllowFailure) { throw "$File $($Arguments -join ' ') failed (exit code $code).`n$both" }
    return [pscustomobject]@{ Code = $code; Text = $answer; Output = $both }
}

function Invoke-Git {
    param([string[]]$GitArguments, [switch]$AllowFailure)
    return Invoke-Native -File 'git' -Arguments (@('-C', $script:RepoRoot) + $GitArguments) -AllowFailure:$AllowFailure
}

function Test-LocalOnly([string]$Relative) {
    $lower = $Relative.ToLowerInvariant()
    if ($LocalOnlyPaths -contains $lower) { return $true }
    return ($LocalOnlyNames -contains $lower.Substring($lower.LastIndexOf('/') + 1))
}

# Every file below a folder, as relative path (with /) -> full path. A link inside the folder stops everything: nothing may be written or removed through it.
function Get-FolderFiles([string]$Root) {
    $files = @{}
    $rootPath = [System.IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    $pending = New-Object System.Collections.Generic.Stack[string]
    $pending.Push($rootPath)
    while ($pending.Count -gt 0) {
        $directory = $pending.Pop()
        foreach ($entry in [System.IO.Directory]::GetFileSystemEntries($directory)) {
            $attributes = [System.IO.File]::GetAttributes($entry)
            if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "$entry is a link. Links are not supported inside a model folder." }
            if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { $pending.Push($entry) }
            else { $files[$entry.Substring($rootPath.Length + 1).Replace('\', '/')] = $entry }
        }
    }
    return $files
}

function Get-OneModelFolder([string]$Parent) {
    $found = @()
    if (Test-Path -LiteralPath $Parent -PathType Container) {
        $found = @(Get-ChildItem -LiteralPath $Parent -Directory -Force | Where-Object { $_.Name.EndsWith($Suffix) })
    }
    if ($found.Count -ne 1) { throw "This does not look like an unzipped bundle: expected exactly one $Suffix folder in $Parent." }
    return $found[0]
}

function Assert-BranchName([string]$Name, [string]$Option) {
    if (-not $Name -or $Name.StartsWith('-')) { throw "$Option is not a usable branch name: '$Name'." }
    if ((Invoke-Git @('check-ref-format', '--branch', $Name) -AllowFailure).Code -ne 0) { throw "$Option is not a valid Git branch name: '$Name'." }
}

function ConvertTo-RelativeFolder([string]$Value) {
    $path = $Value.Trim()
    if ($path.StartsWith('/') -or $path.StartsWith('\') -or $path -match '^[A-Za-z]:') { throw '-ModelFolder must be relative to the top of the repository.' }
    $path = $path.Replace('\', '/').Trim('/')
    if (-not $path) { throw '-ModelFolder must name a folder inside the repository, not the repository itself.' }
    foreach ($segment in $path.Split('/')) {
        $plain = $segment.TrimEnd(' ', '.').ToLowerInvariant()
        if ($segment -eq '' -or $segment -eq '.' -or $segment -eq '..' -or $segment -match '[:*?"<>|]' -or $plain -eq '' -or $plain.StartsWith('.git') -or $plain -eq 'git~1') {
            throw "-ModelFolder is not a folder this script may write to: '$Value'."
        }
    }
    if (-not $path.EndsWith($Suffix)) { throw "-ModelFolder must end with $Suffix (the pipeline only looks for such folders): '$Value'." }
    return $path
}

# The full path of the model folder, after checks that nothing on the way is a link and that it stays inside the repository.
function Resolve-TargetFolder([string]$Relative) {
    $separator = [System.IO.Path]::DirectorySeparatorChar
    $root = $script:RepoRoot.TrimEnd('\', '/')
    $current = $root
    foreach ($segment in $Relative.Split('/')) {
        $current = $current + $separator + $segment
        if (Test-Path -LiteralPath $current) {
            if (([System.IO.File]::GetAttributes($current) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "$current is a link: the model folder must not be, or be inside, a link." }
            if (-not (Test-Path -LiteralPath $current -PathType Container)) { throw "$current exists and is not a folder." }
        }
    }
    $full = [System.IO.Path]::GetFullPath($current)
    if (-not $full.StartsWith($root + $separator, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'The model folder would be outside the repository.' }
    return $full
}

function Assert-Inside([string]$Folder, [string]$Path) {
    $separator = [System.IO.Path]::DirectorySeparatorChar
    $prefix = $Folder.TrimEnd('\', '/') + $separator
    if (-not [System.IO.Path]::GetFullPath($Path).StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Refusing to touch ${Path}: it is outside ${Folder}." }
}

# Makes $Target hold exactly the files of $Source (the files of a person's machine aside). Returns how many files are added, updated and removed.
function Sync-ModelFolder {
    param([string]$Source, [string]$Target, [switch]$PlanOnly)
    $from = Get-FolderFiles $Source
    $to = @{}
    if (Test-Path -LiteralPath $Target -PathType Container) { $to = Get-FolderFiles $Target }
    $added = 0; $updated = 0; $removed = 0
    $separator = [System.IO.Path]::DirectorySeparatorChar
    foreach ($relative in @($from.Keys | Sort-Object)) {
        if (Test-LocalOnly $relative) { continue }
        $destination = $Target.TrimEnd('\', '/') + $separator + $relative.Replace('/', $separator)
        $copy = $false
        if (-not $to.ContainsKey($relative)) { $added++; $copy = $true }
        elseif ((Get-Sha256 $from[$relative]) -ne (Get-Sha256 $to[$relative])) { $updated++; $copy = $true }
        if ($copy -and -not $PlanOnly) {
            Assert-Inside $Target $destination
            [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($destination))
            [System.IO.File]::Copy($from[$relative], $destination, $true)
        }
    }
    foreach ($relative in @($to.Keys | Sort-Object)) {
        if ((Test-LocalOnly $relative) -or $from.ContainsKey($relative)) { continue }
        $removed++
        if (-not $PlanOnly) {
            Assert-Inside $Target $to[$relative]
            [System.IO.File]::Delete($to[$relative])
        }
    }
    if ($removed -gt 0 -and -not $PlanOnly) {
        foreach ($directory in @([System.IO.Directory]::GetDirectories($Target, '*', [System.IO.SearchOption]::AllDirectories) | Sort-Object -Property Length -Descending)) {
            if (@([System.IO.Directory]::GetFileSystemEntries($directory)).Count -eq 0) { [System.IO.Directory]::Delete($directory) }
        }
    }
    return [pscustomobject]@{ Added = $added; Updated = $updated; Removed = $removed }
}

function Format-Counts($Counts) { return "$($Counts.Added) added, $($Counts.Updated) changed, $($Counts.Removed) removed" }

function Get-DefaultBranch {
    $head = Invoke-Git @('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD') -AllowFailure
    if ($head.Code -eq 0 -and $head.Text -match '^origin/(.+)$') { return $Matches[1] }
    $remote = Invoke-Git @('ls-remote', '--symref', 'origin', 'HEAD') -AllowFailure
    if ($remote.Code -eq 0 -and $remote.Text -match 'ref:\s+refs/heads/(\S+)\s+HEAD') { return $Matches[1] }
    foreach ($name in @('main', 'master')) {
        if ((Invoke-Git @('show-ref', '--verify', '--quiet', "refs/remotes/origin/$name") -AllowFailure).Code -eq 0) { return $name }
    }
    throw 'Could not tell which branch is the default one. Name it with -Base <branch>.'
}

# Stages what is below the given paths and commits it with the message in the file. Returns $false when there was nothing to commit.
function Save-Commit([string[]]$Paths, [string]$MessageFile) {
    [void](Invoke-Git (@('add', '-A', '--') + $Paths))
    if ((Invoke-Git @('diff', '--cached', '--quiet') -AllowFailure).Code -eq 0) { return $false }
    [void](Invoke-Git @('commit', '--quiet', '-F', $MessageFile))
    return $true
}

function Write-MessageFile([string]$Text) {
    $gitDirectory = (Invoke-Git @('rev-parse', '--absolute-git-dir')).Text
    $path = [System.IO.Path]::Combine($gitDirectory, 'SMC_COMMIT_MESSAGE')
    [System.IO.File]::WriteAllText($path, $Text, (New-Object System.Text.UTF8Encoding($false)))
    return $path
}

function Install-Kit {
    param([string]$KitRoot, [switch]$PlanOnly)
    $installed = New-Object System.Collections.Generic.List[string]
    $kept = New-Object System.Collections.Generic.List[string]
    $files = Get-FolderFiles $KitRoot
    $isGitHub = (Test-Path -LiteralPath (Join-Path $script:RepoRoot '.github')) -or ((Invoke-Git @('remote', 'get-url', 'origin') -AllowFailure).Text -match 'github\.com')
    $jobs = @()
    foreach ($relative in @($files.Keys | Sort-Object)) { $jobs += , @($files[$relative], ".smc/$relative") }
    if ($isGitHub -and $files.ContainsKey('github/apply-semantic-model.yml')) { $jobs += , @($files['github/apply-semantic-model.yml'], $WorkflowPath) }
    foreach ($job in $jobs) {
        $destination = [System.IO.Path]::GetFullPath((Join-Path $script:RepoRoot $job[1].Replace('/', [System.IO.Path]::DirectorySeparatorChar)))
        if (Test-Path -LiteralPath $destination) {
            if ((Get-Sha256 $job[0]) -ne (Get-Sha256 $destination)) { $kept.Add("$($job[1]) (differs from the one in this bundle; left as it is)") }
            continue
        }
        $installed.Add($job[1])
        if (-not $PlanOnly) {
            Assert-Inside $script:RepoRoot $destination
            [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($destination))
            [System.IO.File]::Copy($job[0], $destination, $false)
        }
    }
    return [pscustomobject]@{ Installed = @($installed); Kept = @($kept); GitHub = $isGitHub }
}

function Invoke-Main {
    if (-not $Repo) { throw 'Say where your clone is: -Repo <folder>. Add -DryRun to see what would happen without changing anything.' }

    foreach ($name in @('change-set.json', 'PR-BODY.md', 'COMMIT-MESSAGE.txt')) {
        if (-not (Test-Path -LiteralPath (Join-Path $BundleRoot $name) -PathType Leaf)) { throw "This does not look like an unzipped bundle: $name is missing next to the script." }
    }
    $proposed = Get-OneModelFolder (Join-Path $BundleRoot 'proposed')
    $baseline = Get-OneModelFolder (Join-Path $BundleRoot 'baseline')
    if ($proposed.Name -ne $baseline.Name) { throw 'The baseline and the proposed folder of this bundle have different names.' }
    $folderName = $proposed.Name
    $modelName = $folderName.Substring(0, $folderName.Length - $Suffix.Length)
    $kit = Join-Path $BundleRoot '.smc'
    if (-not (Test-Path -LiteralPath (Join-Path $kit 'model-ci.mjs') -PathType Leaf)) { throw 'This does not look like an unzipped bundle: .smc/model-ci.mjs is missing.' }

    if (-not (Test-Tool 'git')) { throw 'git is not installed (or not on the PATH). Install it from https://git-scm.com and run this script again.' }
    if (-not $NoPr) {
        if (-not (Test-Tool 'gh')) { throw 'The GitHub CLI (gh) is not installed. Install it from https://cli.github.com, or use -NoPr and open the pull request yourself.' }
        if ((Invoke-Native -File 'gh' -Arguments @('auth', 'status') -AllowFailure).Code -ne 0) { throw 'gh is not signed in. Run "gh auth login", or use -NoPr and open the pull request yourself.' }
    }

    if (-not (Test-Path -LiteralPath $Repo -PathType Container)) { throw "The folder given with -Repo does not exist: $Repo" }
    # Made by GetFullPath, like every path it is compared with later (that turns a short name such as C:\Users\JOHNDO~1 into the long one, and not doing it fails every check of "inside the repository").
    # Made by GetFullPath, like every path it is compared with later (that turns a short name such as C:\Users\JOHNDO~1 into the long one, and not doing it fails every check of "inside the repository").
    $script:RepoRoot = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $Repo).ProviderPath)
    $inside = Invoke-Git @('rev-parse', '--is-inside-work-tree') -AllowFailure
    if ($inside.Code -ne 0 -or $inside.Text -ne 'true') {
        $said = ''
        if ($inside.Output) { $said = "`ngit said: $($inside.Output)" }
        throw "$Repo is not a Git repository. Clone your repository first and give that folder.$said"
    }
    if ((Invoke-Git @('rev-parse', '--show-prefix')).Text) { throw "-Repo must be the top folder of the clone (the one that holds .git), and $Repo is inside it." }
    if ((Invoke-Git @('var', 'GIT_AUTHOR_IDENT') -AllowFailure).Code -ne 0) { throw 'Git does not know who you are. Run: git config --global user.name "Your Name"   and   git config --global user.email "you@example.com"' }
    $dirty = Invoke-Git @('status', '--porcelain')
    if ($dirty.Text) { throw "The working tree of $Repo has uncommitted changes. Commit or stash them first, so nothing of yours is mixed into this branch.`n$(($dirty.Text -split "`n" | Select-Object -First 8) -join "`n")" }

    $hasOrigin = @((Invoke-Git @('remote')).Text -split "`n") -contains 'origin'
    if (-not $hasOrigin -and -not $NoPr) { throw 'The repository has no remote called origin, so there is nowhere to push to or open a pull request in. Add one (git remote add origin <url>), or use -NoPr to only create the commits.' }
    if (-not $Base) {
        if ($hasOrigin) { $Base = Get-DefaultBranch }
        else {
            $current = Invoke-Git @('symbolic-ref', '--quiet', '--short', 'HEAD') -AllowFailure
            if ($current.Code -ne 0) { throw 'Could not tell which branch to start from. Name it with -Base <branch>.' }
            $Base = $current.Text
        }
    }
    Assert-BranchName $Base '-Base'
    $slug = ($modelName -replace '[^A-Za-z0-9]+', '-').Trim('-').ToLowerInvariant()
    if (-not $slug) { $slug = 'model' }
    if ($slug.Length -gt 40) { $slug = $slug.Substring(0, 40).Trim('-') }
    if (-not $Branch) { $Branch = "smc/$slug-" + [DateTime]::UtcNow.ToString('yyyyMMddHHmm') }
    Assert-BranchName $Branch '-Branch'
    if ((Invoke-Git @('show-ref', '--verify', '--quiet', "refs/heads/$Branch") -AllowFailure).Code -eq 0) { throw "The branch $Branch already exists in this clone. Choose another name with -Branch. Nothing was changed." }
    if ($hasOrigin -and (Invoke-Git @('ls-remote', '--exit-code', '--heads', 'origin', $Branch) -AllowFailure).Code -eq 0) { throw "The branch $Branch already exists on origin. Choose another name with -Branch. Nothing was changed." }
    $startPoint = $Base
    if ($hasOrigin) {
        $startPoint = "origin/$Base"
        if ((Invoke-Git @('ls-remote', '--exit-code', '--heads', 'origin', $Base) -AllowFailure).Code -ne 0) { throw "The base branch $Base was not found on origin. Name the right one with -Base <branch>." }
    }
    elseif ((Invoke-Git @('show-ref', '--verify', '--quiet', "refs/heads/$Base") -AllowFailure).Code -ne 0) { throw "The base branch $Base does not exist in this clone." }

    if ($ModelFolder) { $relative = ConvertTo-RelativeFolder $ModelFolder } else { $relative = $folderName }
    $target = Resolve-TargetFolder $relative
    if (Test-Path -LiteralPath $target -PathType Container) { [void](Get-FolderFiles $target) }
    [void](Get-FolderFiles $baseline.FullName)
    [void](Get-FolderFiles $proposed.FullName)
    $leaf = $relative.Substring($relative.LastIndexOf('/') + 1)
    $changeSetPath = ".smc/change-sets/$leaf.json"

    $originalBranch = (Invoke-Git @('symbolic-ref', '--quiet', '--short', 'HEAD') -AllowFailure).Text
    if (-not $originalBranch) { $originalBranch = '<your branch>' }
    $script:OriginalBranch = $originalBranch

    Show ''
    Show "Model:          $modelName"
    Show "Repository:     $script:RepoRoot"
    Show "Base branch:    $Base"
    Show "New branch:     $Branch"
    Show "Model folder:   $relative"
    if ($DryRun) { Show 'Dry run: nothing will be changed.' }

    Show ''
    Show '1. The branch'
    if ($DryRun) { Plan "create the branch $Branch from $startPoint" }
    else {
        if ($hasOrigin) { [void](Invoke-Git @('fetch', '--quiet', 'origin', $Base)) }
        [void](Invoke-Git @('checkout', '--quiet', '--no-track', '-b', $Branch, $startPoint))
        $script:Progress.Add("created the branch $Branch (it is checked out now)")
        Plan "created the branch $Branch from $startPoint"
    }

    Show ''
    Show '2. Commit "Baseline": the model as it was'
    $stamp = [regex]::Match((Get-Content -LiteralPath (Join-Path $BundleRoot 'change-set.json') -Raw -Encoding UTF8), '"createdAt":\s*"(\d{4}-\d{2}-\d{2})')
    $baselineDate = [DateTime]::UtcNow.ToString('yyyy-MM-dd')
    if ($stamp.Success) { $baselineDate = $stamp.Groups[1].Value }
    $baselineMessage = "Baseline: $modelName as of $baselineDate"
    if ($DryRun) {
        Plan ("make $relative equal to the baseline folder of the bundle (" + (Format-Counts (Sync-ModelFolder -Source $baseline.FullName -Target $target -PlanOnly)) + ', compared with your current checkout)')
    }
    else {
        [void](Sync-ModelFolder -Source $baseline.FullName -Target $target)
        if (Save-Commit @($relative) (Write-MessageFile ($baselineMessage + "`n"))) { $script:Progress.Add('committed the baseline'); Plan "committed: $baselineMessage" }
        else { Plan 'the repository already holds this baseline: no commit needed' }
    }

    Show ''
    Show '3. Commit with the changes'
    if ($DryRun) {
        Plan ("make $relative equal to the proposed folder of the bundle (" + (Format-Counts (Sync-ModelFolder -Source $proposed.FullName -Target $target -PlanOnly)) + ", compared with your current checkout) and add $changeSetPath")
    }
    else {
        [void](Sync-ModelFolder -Source $proposed.FullName -Target $target)
        $changeSetFile = [System.IO.Path]::GetFullPath((Join-Path $script:RepoRoot $changeSetPath.Replace('/', [System.IO.Path]::DirectorySeparatorChar)))
        Assert-Inside $script:RepoRoot $changeSetFile
        [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($changeSetFile))
        [System.IO.File]::Copy((Join-Path $BundleRoot 'change-set.json'), $changeSetFile, $true)
        if (-not (Save-Commit @($relative, $changeSetPath) (Join-Path $BundleRoot 'COMMIT-MESSAGE.txt'))) { throw 'The proposed model is the same as the one in the repository: there is nothing to put in a pull request.' }
        $script:Progress.Add('committed the changes')
        Plan 'committed the changes'
    }

    Show ''
    Show '4. Commit "pipeline kit": the tool that applies the change in your pipeline'
    $kitResult = Install-Kit -KitRoot $kit -PlanOnly:$DryRun
    foreach ($entry in $kitResult.Installed) { Plan "add $entry" }
    foreach ($entry in $kitResult.Kept) { Plan "keep $entry" }
    if (-not $kitResult.GitHub) { Plan 'no workflow added: this does not look like a GitHub repository. See .smc/README.md for Azure Pipelines and others' }
    if ($kitResult.Installed.Count -eq 0) { Plan 'nothing to add: the repository already has the kit' }
    elseif (-not $DryRun) {
        $kitMessage = Write-MessageFile "Add the pipeline kit for semantic models`n`nThe tool and the workflow that apply a semantic model change to Fabric after approval. See .smc/README.md.`n"
        if (Save-Commit $kitResult.Installed $kitMessage) { $script:Progress.Add('committed the pipeline kit') }
    }

    Show ''
    Show '5. Push'
    if (-not $hasOrigin) { Plan 'no remote called origin: the commits stay in this clone (-NoPr)' }
    elseif ($DryRun) { Plan "push $Branch to origin (never with force)" }
    else {
        [void](Invoke-Git @('push', '--set-upstream', 'origin', $Branch))
        $script:Progress.Add("pushed $Branch to origin")
        Plan "pushed $Branch to origin"
    }

    Show ''
    Show '6. Pull request'
    $title = (Get-Content -LiteralPath (Join-Path $BundleRoot 'COMMIT-MESSAGE.txt') -Encoding UTF8 -TotalCount 1)
    if (-not $title) { $title = "Improve semantic model $modelName" }
    if ($NoPr) { Plan "no pull request (-NoPr): open one from $Branch into $Base yourself, with PR-BODY.md as the description" }
    elseif ($DryRun) { Plan "gh pr create --base $Base --head $Branch --title '$title' --body-file PR-BODY.md" }
    else {
        $arguments = @('pr', 'create', '--base', $Base, '--head', $Branch, '--title', $title, '--body-file', (Join-Path $BundleRoot 'PR-BODY.md'))
        Push-Location -LiteralPath $script:RepoRoot
        try { $created = Invoke-Native -File 'gh' -Arguments $arguments -AllowFailure } finally { Pop-Location }
        if ($created.Code -ne 0) { throw "The branch was pushed, but the pull request could not be opened: $($created.Output)`nOpen it yourself from $Branch into $Base, with PR-BODY.md as the description." }
        Plan "opened: $($created.Text)"
    }

    Show ''
    if ($DryRun) { Show 'Dry run finished: nothing was changed.' }
    else { Show "Done. Review the pull request before it is merged: the live model changes only when your pipeline runs. To go back to your own branch: git switch $originalBranch" }
}

try {
    Invoke-Main
    exit 0
}
catch {
    Write-Host ''
    Write-Host "Stopped: $($_.Exception.Message)" -ForegroundColor Red
    if ($script:Progress.Count -gt 0) {
        Write-Host 'What was done before it stopped:'
        foreach ($entry in $script:Progress) { Write-Host "  - $entry" }
        Write-Host "Nothing outside the model folder was removed. To leave this work, switch back with: git switch $script:OriginalBranch"
    }
    exit 1
}

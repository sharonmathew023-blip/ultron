[CmdletBinding()]
param(
    [ValidateSet('Full','Audit','Test','Preflight','Deploy','Status')][string]$Mode = 'Full',
    [ValidateRange(0, 5)][int]$MaxRetries = 1,
    [string]$StateRoot = $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'ULTRON\autopilot' } else { Join-Path ([IO.Path]::GetTempPath()) 'ULTRON\autopilot' }),
    [string]$ManifestPath = $(if ($PSScriptRoot) { Join-Path $PSScriptRoot 'docs\ultron-autopilot-phases.json' } else { 'docs\ultron-autopilot-phases.json' }),
    [switch]$InspectOnly,
    [switch]$ConfirmDeploy,
    [switch]$IncludeFrontendPublish,
    [switch]$ForceDeploy,
    [switch]$SkipSelfTest,
    [switch]$NonInteractive,
    [ValidateRange(10, 3600)][int]$CommandTimeoutSeconds = 300
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Read-AutopilotManifest {
    param([Parameter(Mandatory)][string]$Path)
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'Autopilot phase manifest is missing.' }
    try { $manifest = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -ErrorAction Stop } catch { throw 'Autopilot phase manifest is invalid JSON.' }
    if ($manifest.version -ne 1 -or $manifest.phases -isnot [Array] -or $manifest.phases.Count -lt 1 -or $manifest.phases.Count -gt 20) { throw 'Autopilot phase manifest has an unsupported shape.' }
    $ids = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($phase in $manifest.phases) {
        if (!$phase.id -or $phase.id -notmatch '^[a-z0-9][a-z0-9-]{0,63}$' -or !$ids.Add([string]$phase.id)) { throw 'Autopilot phase IDs must be unique safe identifiers.' }
        if (!$phase.title -or !$phase.implementationPrompt -or $phase.completionChecks -isnot [Array] -or $phase.completionChecks.Count -lt 1) { throw "Phase '$($phase.id)' is incomplete." }
        if ($phase.tests -isnot [Array]) { throw "Phase '$($phase.id)' has an invalid test list." }
        foreach ($test in $phase.tests) { if ($test -cnotin @('powershell-issue-runner','powershell-autopilot','javascript-suite')) { throw "Phase '$($phase.id)' requests a non-allowlisted test." } }
        foreach ($check in $phase.completionChecks) { if (!$check.path -or !$check.pattern -or [IO.Path]::IsPathRooted([string]$check.path) -or [string]$check.path -match '(^|[\\/])\.\.([\\/]|$)') { throw "Phase '$($phase.id)' has an unsafe evidence check." } }
    }
    return $manifest
}

function Test-PhaseComplete {
    param([Parameter(Mandatory)]$Phase, [Parameter(Mandatory)][string]$RepositoryRoot)
    foreach ($check in $Phase.completionChecks) {
        $path = Resolve-AutopilotFile -RepositoryRoot $RepositoryRoot -RelativePath ([string]$check.path)
        if (!$path) { return $false }
        try { $content = [IO.File]::ReadAllText($path) } catch { return $false }
        if (!$content.Contains([string]$check.pattern)) { return $false }
    }
    return $true
}

function Resolve-AutopilotFile {
    param([Parameter(Mandatory)][string]$RepositoryRoot,[Parameter(Mandatory)][string]$RelativePath)
    if ([IO.Path]::IsPathRooted($RelativePath) -or $RelativePath -match '(^|[\\/])\.\.([\\/]|$)') { return $null }
    $root=[IO.Path]::GetFullPath($RepositoryRoot).TrimEnd([IO.Path]::DirectorySeparatorChar,[IO.Path]::AltDirectorySeparatorChar)
    try {$attr=[IO.File]::GetAttributes($root)} catch {return $null}
    if (($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) {return $null}
    $current=$root
    foreach($part in ($RelativePath -split '[\\/]')) {
        if(!$part -or $part -eq '.') {return $null}
        $current=[IO.Path]::GetFullPath((Join-Path $current $part))
        if(!$current.StartsWith(($root+[IO.Path]::DirectorySeparatorChar),[StringComparison]::OrdinalIgnoreCase)){return $null}
        try {$attr=[IO.File]::GetAttributes($current)} catch {return $null}
        if(($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0){return $null}
    }
    if([IO.Directory]::Exists($current)){return $null}
    return $current
}

function Get-NextAutopilotPhase {
    param([Parameter(Mandatory)]$Manifest, [Parameter(Mandatory)][string]$RepositoryRoot)
    foreach ($phase in $Manifest.phases) { if (!(Test-PhaseComplete -Phase $phase -RepositoryRoot $RepositoryRoot)) { return $phase } }
    return $null
}

function New-AutopilotPrompt {
    param([Parameter(Mandatory)]$Phase, [Parameter(Mandatory)][string]$Baseline)
    return @"
You are implementing one ULTRON repository phase in a detached disposable git worktree.
Task: $($Phase.title)
Plan (trusted checked-in phase manifest text; follow only within the safety rules):
$($Phase.implementationPrompt)

Safety boundary:
- Work only inside the current worktree. Do not inspect or modify parent paths.
- Never read or print environment variables, credentials, tokens, API keys, or secret files.
- Do not deploy, publish, push, create a PR, modify GitHub, or create commits/tags.
- Do not run destructive commands or weaken repository security policies.
- Do not install dependencies or access the network.
- Make the smallest focused changes needed for the phase.
- Add/adjust tests and documentation required by the phase.
- Return a concise JSON object with summary, changedFiles, implementationEvidence (path and line), testsAdded, and risks.
Base checkpoint: $Baseline
"@
}

function Get-AutopilotGit {
    param([Parameter(Mandatory)][string]$RepositoryRoot, [Parameter(Mandatory)][string[]]$Arguments, [switch]$AllowFailure)
    $res = Invoke-UltronCommand -FilePath 'git' -Arguments (@('-C', $RepositoryRoot) + $Arguments) -WorkingDirectory $RepositoryRoot -TimeoutSeconds 60
    if (!$res.Available -or ($res.ExitCode -ne 0 -and !$AllowFailure)) {
        $detail = if ($res.StdErr) { ' - ' + $res.StdErr.Trim() } else { '' }
        throw ("Git operation failed: git " + ($Arguments -join ' ') + $detail)
    }
    return [pscustomobject]@{ ExitCode = $res.ExitCode; Output = $res.StdOut }
}

function Save-AutopilotState {
    param([Parameter(Mandatory)]$State, [Parameter(Mandatory)][string]$Path)
    $parent = Split-Path -Parent $Path
    if (!(Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Path $parent -Force }
    $tmp = $Path + '.tmp'; $json = ConvertTo-Json -InputObject $State -Depth 12
    [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $Path) {
        $bak = $Path + '.bak.' + [Guid]::NewGuid().ToString('N')
        [IO.File]::Replace($tmp, $Path, $bak)
        Remove-Item -LiteralPath $bak -Force -ErrorAction SilentlyContinue
    } else {
        [IO.File]::Move($tmp, $Path)
    }
}

function Read-AutopilotState {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Baseline)
    if (!(Test-Path -LiteralPath $Path)) { return [pscustomobject]@{version=1;baseline=$Baseline;completed=@();active=$null;attempts=@();checkpoints=@();updatedAt=$null} }
    try { $state = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -ErrorAction Stop } catch { throw 'Autopilot state is corrupt; refusing to start a new run.' }
    if ($state.version -ne 1 -or !$state.baseline -or $state.completed -isnot [Array] -or $state.checkpoints -isnot [Array]) { throw 'Autopilot state has an unsupported shape.' }
    return $state
}

function Get-AutopilotPromptFromManifest {
    param([Parameter(Mandatory)]$Phase, [Parameter(Mandatory)][string]$Baseline)
    return New-AutopilotPrompt -Phase $Phase -Baseline $Baseline
}

function Invoke-AutopilotCodex {
    param([Parameter(Mandatory)][string]$WorkingDirectory, [Parameter(Mandatory)][string]$Prompt, [string]$CodexPath = $(if($env:APPDATA){Join-Path $env:APPDATA 'npm\codex.cmd'}else{'C:\Users\ADMIN\AppData\Roaming\npm\codex.cmd'}), [int]$TimeoutSeconds = 3600)
    if (!(Test-Path -LiteralPath $CodexPath -PathType Leaf)) { throw 'Codex CLI was not found at the configured installed path.' }
    $cmd = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $codexArgs = @('--sandbox','workspace-write','--ask-for-approval','never','exec','--config','approval_policy="never"','--ignore-user-config','--ephemeral','--config','sandbox_workspace_write.network_access=false','-')
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName=$cmd; $start.Arguments='/d /s /c "chcp 65001>nul & ""' + $CodexPath + '"" ' + ($codexArgs -join ' ' ) + '"'
    $start.WorkingDirectory=$WorkingDirectory; $start.UseShellExecute=$false; $start.CreateNoWindow=$true
    $start.RedirectStandardInput=$true; $start.RedirectStandardOutput=$true; $start.RedirectStandardError=$true
    $start.StandardOutputEncoding=New-Object Text.UTF8Encoding($false); $start.StandardErrorEncoding=New-Object Text.UTF8Encoding($false)
    $start.EnvironmentVariables['GH_CONFIG_DIR']=Join-Path $WorkingDirectory '.autopilot-empty-gh'
    foreach ($name in @($start.EnvironmentVariables.Keys)) { if ([string]$name -match '(?i)(TOKEN|API.?KEY|SECRET|PASSWORD|CREDENTIAL|AUTH|GITHUB|CLOUDFLARE|OWNER|EMAIL|^CF_)') { $start.EnvironmentVariables.Remove([string]$name) } }
    $proc=New-Object Diagnostics.Process; $proc.StartInfo=$start
    if (!$proc.Start()) { throw 'Could not start Codex CLI.' }
    $outTask=$proc.StandardOutput.ReadToEndAsync(); $errTask=$proc.StandardError.ReadToEndAsync()
    try {
        $proc.StandardInput.Write($Prompt); $proc.StandardInput.Close()
        if (!$proc.WaitForExit($TimeoutSeconds*1000)) { $killer=Join-Path $env:SystemRoot 'System32\taskkill.exe'; if(Test-Path $killer){& $killer /PID $proc.Id /T /F | Out-Null}; if(!$proc.HasExited){$proc.Kill()}; $proc.WaitForExit(); return [pscustomobject]@{ExitCode=124;Output='Codex timed out.'} }
        $text=$outTask.GetAwaiter().GetResult() + "`n" + $errTask.GetAwaiter().GetResult()
        if ($text.Length -gt 1000000) { return [pscustomobject]@{ExitCode=125;Output='Codex output exceeded the 1 MB limit.'} }
        return [pscustomobject]@{ExitCode=$proc.ExitCode;Output=$text}
    } finally { if(!$proc.HasExited){$proc.Kill();$proc.WaitForExit()};$proc.Dispose() }
}

function Invoke-AutopilotTests {
    param([Parameter(Mandatory)][string]$RepositoryRoot, [Parameter(Mandatory)][string[]]$TestIds)
    foreach ($testId in $TestIds) {
        if ($testId -ceq 'powershell-issue-runner') {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RepositoryRoot 'tests\issue-runner.test.ps1')
            if ($LASTEXITCODE -ne 0) { throw 'PowerShell issue-runner tests failed.' }
        } elseif ($testId -ceq 'powershell-autopilot') {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RepositoryRoot 'tests\autopilot.test.ps1')
            if ($LASTEXITCODE -ne 0) { throw 'PowerShell autopilot tests failed.' }
        } elseif ($testId -ceq 'javascript-suite') {
            $testFiles = @(Get-ChildItem -LiteralPath (Join-Path $RepositoryRoot 'tests') -Filter '*.test.mjs' -File | Sort-Object Name)
            foreach ($test in $testFiles) { & node $test.FullName; if ($LASTEXITCODE -ne 0) { throw "JavaScript test failed: $($test.Name)" } }
        } else { throw "Test '$testId' is not allowlisted." }
    }
}

function Get-AutopilotChangedPaths {
    param([Parameter(Mandatory)][string]$RepositoryRoot)
    $status=Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('status','--porcelain=v1','--untracked-files=all')
    $pathList=New-Object 'System.Collections.Generic.List[string]'
    foreach ($line in ($status.Output -split "`r?`n")) {
        if ($line.Length -lt 4) { continue }
        $path=$line.Substring(3)
        if ($path.StartsWith('"') -and $path.EndsWith('"')) { try {$path=ConvertFrom-Json -InputObject $path -ErrorAction Stop} catch {throw 'Changed path could not be decoded safely.'} }
        if ([IO.Path]::IsPathRooted($path) -or $path -match '(^|[\\/])\.\.([\\/]|$)') { throw 'Unsafe changed path detected.' }
        $pathList.Add([string]$path)
    }
    $paths=@($pathList.ToArray() | Select-Object -Unique)
    return $paths
}

function Test-AutopilotDiffSafety {
    param([Parameter(Mandatory)][string]$RepositoryRoot, [Parameter(Mandatory)][string[]]$ChangedPaths)
    $check=Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('diff','--check')
    $diff=Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('diff','--')
    $danger='(?im)^\+\s*(?:.*\b(?:git\s+(?:push|reset|clean|commit|tag|worktree\s+remove)|gh\s+pr\s+create|wrangler\s+deploy|npm\s+(?:publish|install|ci)|pip\s+install|Remove-Item|Clear-Content|Invoke-WebRequest|Start-BitsTransfer|curl|wget|rm\s+-rf)\b|.*\bInvoke-Expression\b)'
    if ($diff.Output -match $danger) { throw 'Security stop: potentially destructive or remote operation was added.' }
    $secret='(?i)(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["''][^"'']{8,}["'']|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{30,}|sk-[A-Za-z0-9]{20,}|ck_[A-Za-z0-9]{20,})\b'
    if ($diff.Output -match $secret) { throw 'Security stop: a possible credential value was added.' }
    foreach ($path in $ChangedPaths) {
        if ([IO.Path]::GetFileName($path) -match '(?i)(^\.env|secret|credential|id_rsa|id_ed25519)') { throw 'Security stop: a secret-like file was changed.' }
        $full=Join-Path $RepositoryRoot $path
        $rootFull=[IO.Path]::GetFullPath($RepositoryRoot).TrimEnd([IO.Path]::DirectorySeparatorChar)+[IO.Path]::DirectorySeparatorChar
        $fileFull=[IO.Path]::GetFullPath($full)
        if (!$fileFull.StartsWith($rootFull,[StringComparison]::OrdinalIgnoreCase) -or !(Test-Path -LiteralPath $fileFull -PathType Leaf)) { throw 'Security stop: changed file resolves outside the worktree or is unavailable.' }
        try { $attrs=[IO.File]::GetAttributes($fileFull) } catch { throw 'Security stop: changed file cannot be inspected.' }
        if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Security stop: changed file is a reparse point.' }
        $contents=[IO.File]::ReadAllText($fileFull)
        if ($contents -match $secret) { throw 'Security stop: a possible credential value was added.' }
        if ($contents -match '(?im)^\s*(?:git\s+(?:push|reset|clean)|gh\s+pr\s+create|wrangler\s+deploy|npm\s+publish|Remove-Item\s+.*-Recurse|rm\s+-rf)\b') { throw 'Security stop: a potentially destructive or remote command was added.' }
    }
    return $true
}

function Test-AutopilotPhaseEvidence {
    param([Parameter(Mandatory)]$Phase, [Parameter(Mandatory)][string]$RepositoryRoot)
    foreach ($check in $Phase.completionChecks) {
        $path=Resolve-AutopilotFile -RepositoryRoot $RepositoryRoot -RelativePath ([string]$check.path)
        if (!$path) { return $false }
        $text=[IO.File]::ReadAllText($path)
        if (!$text.Contains([string]$check.pattern)) { return $false }
    }
    return $true
}

function New-AutopilotCheckpoint {
    param([Parameter(Mandatory)][string]$RepositoryRoot, [Parameter(Mandatory)][string]$PhaseId, [Parameter(Mandatory)][string[]]$ChangedPaths, [Parameter(Mandatory)][string]$Tag)
    if (!$ChangedPaths -or $ChangedPaths.Count -eq 0) { throw 'No changes exist to checkpoint.' }
    $existing=Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('tag','--list',$Tag)
    if ($existing.Output.Trim()) { throw 'Checkpoint tag already exists; successful checkpoints are immutable.' }
    & git -C $RepositoryRoot add -- @ChangedPaths; if($LASTEXITCODE -ne 0){throw 'Could not stage verified changed files.'}
    & git -C $RepositoryRoot commit -m ("ULTRON autopilot checkpoint: " + $PhaseId) | Out-Null; if($LASTEXITCODE -ne 0){throw 'Could not create the local checkpoint commit.'}
    & git -C $RepositoryRoot tag -a $Tag -m ("Verified checkpoint for " + $PhaseId) | Out-Null; if($LASTEXITCODE -ne 0){throw 'Checkpoint commit exists but immutable tag creation failed; stop and inspect.'}
    return (Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('rev-parse','HEAD')).Output.Trim()
}

function Write-AutopilotReport {
    param([Parameter(Mandatory)]$State, [Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Outcome, [string]$Detail='')
    $report=[ordered]@{version=1;outcome=$Outcome;baseline=$State.baseline;completed=@($State.completed);checkpoints=@($State.checkpoints);attempts=@($State.attempts);detail=$Detail;finishedAt=[DateTime]::UtcNow.ToString('o')}
    [IO.File]::WriteAllText($Path,(ConvertTo-Json -InputObject $report -Depth 12),(New-Object Text.UTF8Encoding($false)))
}

function Assert-AutopilotDirectory {
    param([Parameter(Mandatory)][string]$Path)
    if (!(Test-Path -LiteralPath $Path)) { $null=New-Item -ItemType Directory -Path $Path -Force }
    $item=Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Autopilot state/worktree directory cannot be a link or reparse point.' }
}

function Write-AutopilotLog {
    param(
        [Parameter(Mandatory)][string]$Message,
        [ValidateSet('INFO','WARN','ERROR','PASS','FAIL')][string]$Level = 'INFO',
        [string]$LogPath = '',
        [hashtable]$Data = $null,
        [switch]$Quiet
    )
    $ts = [DateTime]::UtcNow.ToString('o')
    $entry = [ordered]@{
        timestamp = $ts
        level = $Level
        message = $Message
    }
    if ($Data) { $entry.data = $Data }
    if ($LogPath) {
        $parent = Split-Path -Parent $LogPath
        if ($parent -and !(Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Path $parent -Force }
        $line = (ConvertTo-Json -InputObject $entry -Depth 8 -Compress) + [Environment]::NewLine
        [IO.File]::AppendAllText($LogPath, $line, (New-Object Text.UTF8Encoding($false)))
    }
    if (!$Quiet) {
        [Console]::WriteLine(("[{0}] [{1}] {2}" -f $ts, $Level, $Message))
    }
}

function Format-ProcessArgument {
    param([Parameter(Mandatory)][string]$Arg)
    if ($Arg -eq '') { return '""' }
    if ($Arg -notmatch '[\s"]') { return $Arg }
    return '"' + ($Arg -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

function Invoke-UltronCommand {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [string[]]$Arguments = @(),
        [Parameter(Mandatory)][string]$WorkingDirectory,
        [int]$TimeoutSeconds = 300,
        [hashtable]$EnvironmentOverrides = $null,
        [int]$MaxOutputChars = 250000
    )
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $resolvedExe = $FilePath
    $cmdInfo = Get-Command -Name $FilePath -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmdInfo -and $cmdInfo.Source) { $resolvedExe = [string]$cmdInfo.Source }
    elseif (!(Test-Path -LiteralPath $FilePath -PathType Leaf)) {
        $sw.Stop()
        return [pscustomobject]@{
            Available = $false
            ExitCode = 127
            TimedOut = $false
            StdOut = ''
            StdErr = ("Command not found: {0}" -f $FilePath)
            DurationMs = [int]$sw.ElapsedMilliseconds
        }
    }

    $argList = @($Arguments)
    $start = New-Object Diagnostics.ProcessStartInfo
    if ($resolvedExe -match '\.(cmd|bat)$') {
        $cmdExe = Join-Path $env:SystemRoot 'System32\cmd.exe'
        $joined = (@($resolvedExe) + $argList | ForEach-Object { Format-ProcessArgument -Arg ([string]$_) }) -join ' '
        $start.FileName = $cmdExe
        $start.Arguments = '/d /s /c "' + $joined + '"'
    } else {
        $start.FileName = $resolvedExe
        $start.Arguments = ($argList | ForEach-Object { Format-ProcessArgument -Arg ([string]$_) }) -join ' '
    }
    $start.WorkingDirectory = $WorkingDirectory
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = New-Object Text.UTF8Encoding($false)
    $start.StandardErrorEncoding = New-Object Text.UTF8Encoding($false)
    if ($EnvironmentOverrides) {
        foreach ($key in $EnvironmentOverrides.Keys) {
            $val = $EnvironmentOverrides[$key]
            if ($null -eq $val) { $start.EnvironmentVariables.Remove([string]$key) }
            else { $start.EnvironmentVariables[[string]$key] = [string]$val }
        }
    }

    $proc = New-Object Diagnostics.Process
    $proc.StartInfo = $start
    if (!$proc.Start()) {
        $sw.Stop()
        return [pscustomobject]@{
            Available = $false
            ExitCode = 126
            TimedOut = $false
            StdOut = ''
            StdErr = ("Failed to start command: {0}" -f $FilePath)
            DurationMs = [int]$sw.ElapsedMilliseconds
        }
    }
    try { $proc.StandardInput.Close() } catch {}
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    try {
        if (!$proc.WaitForExit($TimeoutSeconds * 1000)) {
            $killer = Join-Path $env:SystemRoot 'System32\taskkill.exe'
            if (Test-Path -LiteralPath $killer) { & $killer /PID $proc.Id /T /F | Out-Null }
            if (!$proc.HasExited) { $proc.Kill() }
            $proc.WaitForExit()
            $sw.Stop()
            return [pscustomobject]@{
                Available = $true
                ExitCode = 124
                TimedOut = $true
                StdOut = ''
                StdErr = ("Command timed out after {0}s." -f $TimeoutSeconds)
                DurationMs = [int]$sw.ElapsedMilliseconds
            }
        }
        $stdout = if ($outTask.Wait(5000)) { [string]$outTask.Result } else { '' }
        $stderr = if ($errTask.Wait(5000)) { [string]$errTask.Result } else { '' }
        if ($stdout.Length -gt $MaxOutputChars) { $stdout = $stdout.Substring(0, $MaxOutputChars) + "`n[truncated]" }
        if ($stderr.Length -gt $MaxOutputChars) { $stderr = $stderr.Substring(0, $MaxOutputChars) + "`n[truncated]" }
        $sw.Stop()
        return [pscustomobject]@{
            Available = $true
            ExitCode = [int]$proc.ExitCode
            TimedOut = $false
            StdOut = $stdout
            StdErr = $stderr
            DurationMs = [int]$sw.ElapsedMilliseconds
        }
    } finally {
        if (!$proc.HasExited) { try { $proc.Kill(); $proc.WaitForExit() } catch {} }
        $proc.Dispose()
    }
}

function Get-UltronOpsPaths {
    param([Parameter(Mandatory)][string]$StateDirectory, [string]$RepositoryRoot = $PSScriptRoot)
    $rootFull = [IO.Path]::GetFullPath($RepositoryRoot)
    $rootPrefix = $rootFull.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    $stateFull = [IO.Path]::GetFullPath($StateDirectory)
    if ($stateFull.Equals($rootFull, [StringComparison]::OrdinalIgnoreCase) -or $stateFull.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Autopilot state and logs must be stored outside the source checkout.'
    }
    Assert-AutopilotDirectory -Path $stateFull
    $logsDir = Join-Path $stateFull 'logs'
    $reportsDir = Join-Path $stateFull 'reports'
    $deploysDir = Join-Path $stateFull 'deployments'
    Assert-AutopilotDirectory -Path $logsDir
    Assert-AutopilotDirectory -Path $reportsDir
    Assert-AutopilotDirectory -Path $deploysDir
    return [pscustomobject]@{
        StateRoot = $stateFull
        LogsDir = $logsDir
        ReportsDir = $reportsDir
        DeploysDir = $deploysDir
        AuditReport = (Join-Path $reportsDir 'audit-latest.json')
        TestReport = (Join-Path $reportsDir 'test-latest.json')
        PreflightReport = (Join-Path $reportsDir 'preflight-latest.json')
        LatestDeploy = (Join-Path $deploysDir 'latest-deploy.json')
    }
}

function Write-UltronJsonArtifact {
    param([Parameter(Mandatory)]$Data, [Parameter(Mandatory)][string]$Path)
    $parent = Split-Path -Parent $Path
    if ($parent -and !(Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Path $parent -Force }
    $tmp = $Path + '.tmp.' + [Guid]::NewGuid().ToString('N')
    $json = ConvertTo-Json -InputObject $Data -Depth 16
    [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $Path) {
        $bak = $Path + '.bak.' + [Guid]::NewGuid().ToString('N')
        [IO.File]::Replace($tmp, $Path, $bak)
        Remove-Item -LiteralPath $bak -Force -ErrorAction SilentlyContinue
    } else {
        [IO.File]::Move($tmp, $Path)
    }
}

function Read-UltronJsonArtifact {
    param([Parameter(Mandatory)][string]$Path)
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    try { return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -ErrorAction Stop) } catch { return $null }
}

function Get-WranglerCommandSpec {
    $wranglerCmd = Get-Command -Name 'wrangler' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($wranglerCmd) {
        return [pscustomobject]@{ Available = $true; FilePath = [string]$wranglerCmd.Source; BaseArgs = @() }
    }
    if ($env:LOCALAPPDATA) {
        $npxCache = Join-Path $env:LOCALAPPDATA 'npm-cache\_npx'
        if (Test-Path -LiteralPath $npxCache -PathType Container) {
            $cachedWrangler = Get-ChildItem -LiteralPath $npxCache -Directory -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName 'node_modules\wrangler\bin\wrangler.js' } |
                Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
                Select-Object -First 1
            $nodeCmd = Get-Command -Name 'node' -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($cachedWrangler -and $nodeCmd) {
                return [pscustomobject]@{ Available = $true; FilePath = [string]$nodeCmd.Source; BaseArgs = @([string]$cachedWrangler) }
            }
        }
    }
    $npxCmd = Get-Command -Name 'npx.cmd' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($npxCmd) {
        return [pscustomobject]@{ Available = $true; FilePath = [string]$npxCmd.Source; BaseArgs = @('--no-install', 'wrangler') }
    }
    return [pscustomobject]@{ Available = $false; FilePath = ''; BaseArgs = @() }
}

function Invoke-WranglerCli {
    param(
        [Parameter(Mandatory)][string]$WorkingDirectory,
        [Parameter(Mandatory)][string[]]$Arguments,
        [int]$TimeoutSeconds = 90,
        [scriptblock]$CommandRunner = $null
    )
    $spec = Get-WranglerCommandSpec
    if (!$spec.Available -and !$CommandRunner) {
        return [pscustomobject]@{
            Available = $false; ExitCode = 127; TimedOut = $false
            StdOut = ''; StdErr = 'Neither wrangler nor npx.cmd was found on PATH.'; DurationMs = 0
        }
    }
    $file = if ($spec.Available) { $spec.FilePath } else { 'wrangler' }
    $fullArgs = @($spec.BaseArgs) + @($Arguments)
    $envMap = @{ WRANGLER_HIDE_BANNER = 'true' }
    if ($CommandRunner) {
        return (& $CommandRunner -FilePath $file -Arguments $fullArgs -WorkingDirectory $WorkingDirectory -TimeoutSeconds $TimeoutSeconds -EnvironmentOverrides $envMap)
    }
    return Invoke-UltronCommand -FilePath $file -Arguments $fullArgs -WorkingDirectory $WorkingDirectory -TimeoutSeconds $TimeoutSeconds -EnvironmentOverrides $envMap
}

function Read-WranglerTomlSummary {
    param([Parameter(Mandatory)][string]$Path)
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) {
        return [pscustomobject]@{ Exists = $false; WorkerName = ''; CompatibilityDate = ''; HasAi = $false; Vars = @{}; RateLimits = @(); KvNamespaces = @(); DurableObjects = @(); Migrations = @() }
    }
    $raw = [IO.File]::ReadAllText($Path)
    $name = if ($raw -match '(?m)^\s*name\s*=\s*"([^"]+)"') { $Matches[1] } else { '' }
    $compat = if ($raw -match '(?m)^\s*compatibility_date\s*=\s*"([^"]+)"') { $Matches[1] } else { '' }
    $hasAi = ($raw -match '(?ms)^\[ai\]\s*binding\s*=\s*"AI"')
    $vars = @{}
    foreach ($varName in @('GOOGLE_CLIENT_ID', 'DEFAULT_MODEL', 'FALLBACK_MODELS', 'ULTRON_UNIFIED_AGENT')) {
        if ($raw -match ('(?m)^\s*' + [regex]::Escape($varName) + '\s*=\s*"([^"]*)"')) { $vars[$varName] = $Matches[1] }
    }
    $rateLimits = @()
    foreach ($m in [regex]::Matches($raw, '(?ms)\[\[ratelimits\]\]\s*name\s*=\s*"([^"]+)"\s*namespace_id\s*=\s*"([^"]+)"(?:\s*\[ratelimits\.simple\]\s*limit\s*=\s*(\d+)\s*period\s*=\s*(\d+))?')) {
        $rateLimits += [pscustomobject]@{ Name = $m.Groups[1].Value; NamespaceId = $m.Groups[2].Value; Limit = $m.Groups[3].Value; Period = $m.Groups[4].Value }
    }
    $kv = @()
    foreach ($m in [regex]::Matches($raw, '(?ms)\[\[kv_namespaces\]\]\s*binding\s*=\s*"([^"]+)"\s*id\s*=\s*"([^"]+)"')) {
        $kv += [pscustomobject]@{ Binding = $m.Groups[1].Value; Id = $m.Groups[2].Value }
    }
    $dos = @()
    foreach ($m in [regex]::Matches($raw, '(?ms)\[\[durable_objects\.bindings\]\]\s*name\s*=\s*"([^"]+)"\s*class_name\s*=\s*"([^"]+)"')) {
        $dos += [pscustomobject]@{ Name = $m.Groups[1].Value; ClassName = $m.Groups[2].Value }
    }
    $migrations = @()
    foreach ($m in [regex]::Matches($raw, '(?ms)\[\[migrations\]\]\s*tag\s*=\s*"([^"]+)"\s*new_sqlite_classes\s*=\s*\[([^\]]*)\]')) {
        $migrations += [pscustomobject]@{ Tag = $m.Groups[1].Value; NewSqliteClasses = $m.Groups[2].Value.Trim() }
    }
    return [pscustomobject]@{
        Exists = $true
        WorkerName = $name
        CompatibilityDate = $compat
        HasAi = $hasAi
        Vars = $vars
        RateLimits = @($rateLimits)
        KvNamespaces = @($kv)
        DurableObjects = @($dos)
        Migrations = @($migrations)
    }
}

function Invoke-HttpHealthProbe {
    param([Parameter(Mandatory)][string]$Url, [int]$TimeoutSeconds = 15, [string]$Method = 'GET', [string]$Body = '')
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        $req = [System.Net.HttpWebRequest]::Create($Url)
        $req.Method = $Method
        $req.Timeout = $TimeoutSeconds * 1000
        $req.ReadWriteTimeout = $TimeoutSeconds * 1000
        $req.AllowAutoRedirect = $false
        if ($Method -ne 'GET' -and -not [string]::IsNullOrEmpty($Body)) {
            $req.ContentType = 'application/json'
            $bytes = [Text.Encoding]::UTF8.GetBytes($Body)
            $req.ContentLength = $bytes.Length
            $stream = $req.GetRequestStream()
            try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
        }
        $resp = $null
        try {
            $resp = [System.Net.HttpWebResponse]$req.GetResponse()
        } catch [System.Net.WebException] {
            if ($_.Exception.Response) { $resp = [System.Net.HttpWebResponse]$_.Exception.Response } else { throw }
        }
        try {
            $status = [int]$resp.StatusCode
            $reader = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
            try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
            $sw.Stop()
            return [pscustomobject]@{ Reachable = $true; Status = $status; Body = $text.Substring(0, [Math]::Min(2000, $text.Length)); Error = ''; DurationMs = [int]$sw.ElapsedMilliseconds }
        } finally {
            $resp.Dispose()
        }
    } catch {
        $sw.Stop()
        return [pscustomobject]@{ Reachable = $false; Status = 0; Body = ''; Error = $_.Exception.Message; DurationMs = [int]$sw.ElapsedMilliseconds }
    }
}

function Get-GitWorkspaceSummary {
    param([Parameter(Mandatory)][string]$RepositoryRoot)
    $branch = (Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('branch', '--show-current')).Output.Trim()
    $head = (Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('rev-parse', 'HEAD')).Output.Trim()
    $originRes = Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('remote', 'get-url', 'origin') -AllowFailure
    $origin = if ($originRes.ExitCode -eq 0) { $originRes.Output.Trim() } else { '' }
    $statusRes = Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('status', '--porcelain=v1', '--untracked-files=all')
    $modified = New-Object 'System.Collections.Generic.List[string]'
    $staged = New-Object 'System.Collections.Generic.List[string]'
    $untracked = New-Object 'System.Collections.Generic.List[string]'
    $secretNamed = New-Object 'System.Collections.Generic.List[string]'
    foreach ($line in ($statusRes.Output -split "`r?`n")) {
        if ($line.Length -lt 4) { continue }
        $x = $line[0]; $y = $line[1]; $p = $line.Substring(3)
        if ($x -eq '?' -and $y -eq '?') { $untracked.Add($p) }
        else {
            if ($x -ne ' ') { $staged.Add($p) }
            if ($y -ne ' ') { $modified.Add($p) }
        }
        if ([IO.Path]::GetFileName($p) -match '(?i)(^\.env|secret|credential|id_rsa|id_ed25519)') { $secretNamed.Add($p) }
    }
    return [pscustomobject]@{
        Branch = $branch
        Head = $head
        Origin = $origin
        Clean = ($modified.Count -eq 0 -and $staged.Count -eq 0 -and $untracked.Count -eq 0)
        Modified = @($modified.ToArray())
        Staged = @($staged.ToArray())
        Untracked = @($untracked.ToArray())
        SecretNamedFiles = @($secretNamed.ToArray())
    }
}

function Get-WranglerLiveState {
    param(
        [Parameter(Mandatory)][string]$RepositoryRoot,
        [int]$TimeoutSeconds = 60,
        [scriptblock]$CommandRunner = $null,
        [string]$LogPath = '',
        [switch]$Quiet
    )
    Write-AutopilotLog -Message 'Checking Cloudflare Wrangler authentication (whoami)...' -LogPath $LogPath -Quiet:$Quiet
    $whoami = Invoke-WranglerCli -WorkingDirectory $RepositoryRoot -Arguments @('whoami') -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner
    $whoText = ($whoami.StdOut + "`n" + $whoami.StdErr).Trim()
    $authenticated = $whoami.Available -and ($whoami.ExitCode -eq 0) -and ($whoText -notmatch 'not authenticated|Please run `wrangler login`')
    $accountInfo = ''
    if ($authenticated) {
        $lines = @($whoText -split "`r?`n" | Where-Object { $_ -match 'Account|User|@' -and $_ -notmatch 'Credentials are stored' } | Select-Object -First 4)
        $accountInfo = ($lines -join ' | ').Trim()
    }

    $deployments = @()
    $deploymentsStatus = 'unverified_auth_required'
    $latestDeploymentId = ''
    if ($authenticated) {
        Write-AutopilotLog -Message 'Fetching Cloudflare Worker deployment history...' -LogPath $LogPath -Quiet:$Quiet
        $depRes = Invoke-WranglerCli -WorkingDirectory $RepositoryRoot -Arguments @('deployments', 'list', '--json') -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner
        if ($depRes.ExitCode -ne 0) {
            $depRes = Invoke-WranglerCli -WorkingDirectory $RepositoryRoot -Arguments @('deployments', 'list') -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner
        }
        if ($depRes.ExitCode -eq 0) {
            $deploymentsStatus = 'ok'
            $trimmed = $depRes.StdOut.Trim()
            $allDeps = @()
            try {
                $parsed = ConvertFrom-Json -InputObject $trimmed -ErrorAction Stop
                $items = if ($parsed -is [Array]) { $parsed } elseif ($parsed.PSObject.Properties['deployments']) { @($parsed.deployments) } else { @($parsed) }
                foreach ($item in $items) {
                    $idProp = if ($item.PSObject.Properties['id']) { [string]$item.id } elseif ($item.PSObject.Properties['version_id']) { [string]$item.version_id } else { '' }
                    $createdProp = if ($item.PSObject.Properties['created_on']) { [string]$item.created_on } elseif ($item.PSObject.Properties['createdOn']) { [string]$item.createdOn } else { '' }
                    if ($idProp) { $allDeps += [pscustomobject]@{ Id = $idProp; CreatedOn = $createdProp } }
                }
            } catch {
                foreach ($m in [regex]::Matches($trimmed, '\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b')) {
                    $allDeps += [pscustomobject]@{ Id = $m.Value; CreatedOn = '' }
                }
            }
            if ($allDeps.Count -gt 0) {
                $hasTimestamps = (@($allDeps | Where-Object { $_.CreatedOn }).Count -eq $allDeps.Count)
                if ($hasTimestamps) {
                    $deployments = @($allDeps | Sort-Object -Property CreatedOn -Descending | Select-Object -First 5)
                } else {
                    [Array]::Reverse($allDeps)
                    $deployments = @($allDeps | Select-Object -First 5)
                }
                $latestDeploymentId = [string]$deployments[0].Id
            }
        } else {
            $deploymentsStatus = 'error'
        }
    }

    $configuredSecretNames = @()
    $secretsStatus = 'unverified_auth_required'
    if ($authenticated) {
        Write-AutopilotLog -Message 'Checking configured Cloudflare Worker secrets (names only)...' -LogPath $LogPath -Quiet:$Quiet
        $secRes = Invoke-WranglerCli -WorkingDirectory $RepositoryRoot -Arguments @('secret', 'list', '--format', 'json') -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner
        if ($secRes.ExitCode -ne 0) {
            $secRes = Invoke-WranglerCli -WorkingDirectory $RepositoryRoot -Arguments @('secret', 'list') -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner
        }
        if ($secRes.ExitCode -eq 0) {
            $secretsStatus = 'ok'
            try {
                $parsedSec = ConvertFrom-Json -InputObject $secRes.StdOut.Trim() -ErrorAction Stop
                foreach ($item in @($parsedSec)) {
                    if ($item.PSObject.Properties['name'] -and $item.name) { $configuredSecretNames += [string]$item.name }
                }
            } catch {
                foreach ($m in [regex]::Matches($secRes.StdOut, '(?m)\b([A-Z][A-Z0-9_]{3,})\b')) {
                    $configuredSecretNames += $m.Groups[1].Value
                }
            }
            $configuredSecretNames = @($configuredSecretNames | Select-Object -Unique)
        } else {
            $secretsStatus = 'error'
        }
    }

    $requiredSecrets = @('GEMINI_API_KEY', 'ULTRON_OWNER_EMAIL', 'ULTRON_DEVICE_SIGNING_SECRET', 'ULTRON_DEVICE_AGENT_VERIFY_SECRET')
    $optionalSecrets = @('COMPOSIO_API_KEY', 'GROQ_API_KEY')
    $missingRequiredSecrets = @()
    $missingOptionalSecrets = @()
    if ($secretsStatus -eq 'ok') {
        $missingRequiredSecrets = @($requiredSecrets | Where-Object { $configuredSecretNames -notcontains $_ })
        $missingOptionalSecrets = @($optionalSecrets | Where-Object { $configuredSecretNames -notcontains $_ })
    } else {
        $missingRequiredSecrets = @($requiredSecrets)
        $missingOptionalSecrets = @($optionalSecrets)
    }

    return [pscustomobject]@{
        WranglerAvailable = $whoami.Available
        Authenticated = $authenticated
        AccountInfo = $accountInfo
        AuthDetail = if ($authenticated) { 'Authenticated' } elseif (!$whoami.Available) { 'Wrangler CLI unavailable' } else { 'Not authenticated (run wrangler login)' }
        DeploymentsStatus = $deploymentsStatus
        Deployments = @($deployments)
        LatestDeploymentId = $latestDeploymentId
        SecretsStatus = $secretsStatus
        ConfiguredSecretNames = @($configuredSecretNames)
        MissingRequiredSecrets = @($missingRequiredSecrets)
        MissingOptionalSecrets = @($missingOptionalSecrets)
    }
}

function Invoke-UltronAudit {
    param(
        [string]$RepositoryRoot = $PSScriptRoot,
        [string]$StateDirectory = $StateRoot,
        [int]$TimeoutSeconds = 60,
        [scriptblock]$CommandRunner = $null,
        [scriptblock]$HealthProbe = $null,
        [switch]$Quiet
    )
    $ops = Get-UltronOpsPaths -StateDirectory $StateDirectory -RepositoryRoot $RepositoryRoot
    $logPath = Join-Path $ops.LogsDir ('audit-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '.jsonl')
    Write-AutopilotLog -Message 'Starting ULTRON repository and deployment audit.' -LogPath $logPath -Quiet:$Quiet

    $git = Get-GitWorkspaceSummary -RepositoryRoot $RepositoryRoot
    $requiredFiles = @('AGENTS.md', 'index.html', 'worker.js', 'wrangler.toml', 'device-client.js', 'device-bridge.js', 'device-agent/agent.js', 'device-agent/server.js', 'device-agent/smoke.mjs', 'privacy.html')
    $missingFiles = @($requiredFiles | Where-Object { !(Test-Path -LiteralPath (Join-Path $RepositoryRoot $_) -PathType Leaf) })
    $wranglerCfg = Read-WranglerTomlSummary -Path (Join-Path $RepositoryRoot 'wrangler.toml')
    $workerSrc = if (Test-Path -LiteralPath (Join-Path $RepositoryRoot 'worker.js')) { [IO.File]::ReadAllText((Join-Path $RepositoryRoot 'worker.js')) } else { '' }
    $hasDoExport = ($workerSrc -match 'export\s+class\s+DeviceReplayGuard\b')
    $hasReplayMigration = (@($wranglerCfg.Migrations | Where-Object { $_.Tag -eq 'device-replay-v1' -and $_.NewSqliteClasses -match 'DeviceReplayGuard' }).Count -gt 0)
    $hasDoBinding = (@($wranglerCfg.DurableObjects | Where-Object { $_.Name -eq 'DEVICE_REPLAY_GUARD' -and $_.ClassName -eq 'DeviceReplayGuard' }).Count -gt 0)
    $hasVerifyLimiter = (@($wranglerCfg.RateLimits | Where-Object { $_.Name -eq 'ULTRON_DEVICE_VERIFY_LIMITER' -and $_.NamespaceId }).Count -gt 0)

    $live = Get-WranglerLiveState -RepositoryRoot $RepositoryRoot -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner -LogPath $logPath -Quiet:$Quiet
    $prodUrl = 'https://openclaude-api.sharonmathew023.workers.dev/health'
    $prodHealth = if ($HealthProbe) { & $HealthProbe -Url $prodUrl -Method 'GET' -Body $null } else { Invoke-HttpHealthProbe -Url $prodUrl -TimeoutSeconds 15 }

    $localAgentEnv = [ordered]@{
        ULTRON_AGENT_TOKEN_SET = ![string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable('ULTRON_AGENT_TOKEN'))
        ULTRON_DEVICE_AGENT_VERIFY_SECRET_SET = ![string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable('ULTRON_DEVICE_AGENT_VERIFY_SECRET'))
    }

    $doCompatStatus = if (!$hasDoExport -or !$hasDoBinding -or !$hasReplayMigration) { 'FAIL' }
        elseif ($live.Authenticated -and $live.DeploymentsStatus -eq 'ok') { 'CONFIGURED_CHECK_PLAN_ON_DEPLOY' }
        else { 'UNVERIFIED_AUTH_REQUIRED' }

    $report = [pscustomobject]@{
        Version = 1
        Mode = 'Audit'
        GeneratedAt = [DateTime]::UtcNow.ToString('o')
        RepositoryRoot = $RepositoryRoot
        LogPath = $logPath
        Git = $git
        MissingCoreFiles = @($missingFiles)
        WranglerConfig = $wranglerCfg
        DurableObjectCompatibility = [pscustomobject]@{
            ClassExported = $hasDoExport
            BindingDeclared = $hasDoBinding
            MigrationDeclared = $hasReplayMigration
            VerifyLimiterDeclared = $hasVerifyLimiter
            Status = $doCompatStatus
        }
        LocalEnvironmentPresence = [pscustomobject]$localAgentEnv
        Cloudflare = $live
        ProductionHealth = $prodHealth
    }
    Write-UltronJsonArtifact -Data $report -Path $ops.AuditReport
    Write-AutopilotLog -Message ("Audit complete. Git branch={0}, modified={1}, untracked={2}, wranglerAuth={3}, prodReachable={4}" -f $git.Branch, $git.Modified.Count, $git.Untracked.Count, $live.Authenticated, $prodHealth.Reachable) -LogPath $logPath -Quiet:$Quiet
    return $report
}

function Invoke-UltronTest {
    param(
        [string]$RepositoryRoot = $PSScriptRoot,
        [string]$StateDirectory = $StateRoot,
        [int]$TimeoutSeconds = 300,
        [switch]$SkipSelfTest,
        [switch]$IncludeWranglerDryRun = $true,
        [scriptblock]$CommandRunner = $null,
        [switch]$Quiet
    )
    $ops = Get-UltronOpsPaths -StateDirectory $StateDirectory -RepositoryRoot $RepositoryRoot
    $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
    $logPath = Join-Path $ops.LogsDir ("test-{0}.jsonl" -f $stamp)
    Write-AutopilotLog -Message 'Starting ULTRON verification test suite.' -LogPath $logPath -Quiet:$Quiet

    $steps = New-Object 'System.Collections.Generic.List[object]'
    $runStep = {
        param([string]$Name, [string]$FilePath, [string[]]$CommandArgs, [hashtable]$EnvOverrides = $null)
        Write-AutopilotLog -Message ("Running check: {0}" -f $Name) -LogPath $logPath -Quiet:$Quiet
        $res = if ($CommandRunner) {
            & $CommandRunner -FilePath $FilePath -Arguments $CommandArgs -WorkingDirectory $RepositoryRoot -TimeoutSeconds $TimeoutSeconds -EnvironmentOverrides $EnvOverrides
        } else {
            Invoke-UltronCommand -FilePath $FilePath -Arguments $CommandArgs -WorkingDirectory $RepositoryRoot -TimeoutSeconds $TimeoutSeconds -EnvironmentOverrides $EnvOverrides
        }
        $ok = $res.Available -and ($res.ExitCode -eq 0) -and (!$res.TimedOut)
        $stepLog = Join-Path $ops.LogsDir ("step-{0}-{1}.log" -f $stamp, ($Name -replace '[^A-Za-z0-9_-]+', '_'))
        [IO.File]::WriteAllText($stepLog, ($res.StdOut + "`n--- STDERR ---`n" + $res.StdErr), (New-Object Text.UTF8Encoding($false)))
        $record = [pscustomobject]@{
            Name = $Name
            ExitCode = $res.ExitCode
            TimedOut = $res.TimedOut
            Available = $res.Available
            Passed = $ok
            DurationMs = $res.DurationMs
            LogFile = $stepLog
        }
        $steps.Add($record)
        Write-AutopilotLog -Level $(if ($ok) { 'PASS' } else { 'FAIL' }) -Message ("{0}: exit={1} ({2} ms)" -f $Name, $res.ExitCode, $res.DurationMs) -LogPath $logPath -Quiet:$Quiet
        return $record
    }

    # 1. JS syntax checks
    $jsFiles = @('worker.js','device-client.js','device-bridge.js','device-registry.js','feature-flags.js','policy-engine.js','tool-registry.js','identity.js','memory.js','modes.js','skill-engine.js','skill-rules.js','builtin-skills.js','ultron-particles.js','device-agent/agent.js','device-agent/server.js','device-agent/adb.js','device-agent/smoke.mjs')
    $syntaxFail = $null
    foreach ($jf in $jsFiles) {
        $fullJf = Join-Path $RepositoryRoot $jf
        if (Test-Path -LiteralPath $fullJf -PathType Leaf) {
            $r = & $runStep ('syntax-' + $jf) 'node' @('--check', $jf) $null
            if (!$r.Passed) { $syntaxFail = $r; break }
        }
    }

    # 2. PowerShell 5.1 syntax validation
    $psFiles = @('ultron-autopilot.ps1','issue-runner/Invoke-UltronIssueRunner.ps1','issue-runner/RepositoryInventory.ps1','tests/issue-runner.test.ps1','tests/autopilot.test.ps1')
    $psParseErrors = @()
    foreach ($pf in $psFiles) {
        $fullPf = Join-Path $RepositoryRoot $pf
        if (Test-Path -LiteralPath $fullPf -PathType Leaf) {
            $toks = $null; $errs = $null
            [System.Management.Automation.Language.Parser]::ParseFile($fullPf, [ref]$toks, [ref]$errs) | Out-Null
            if ($errs -and $errs.Count -gt 0) { $psParseErrors += ($pf + ': ' + (($errs | ForEach-Object { $_.Message }) -join '; ')) }
        }
    }
    $psStep = [pscustomobject]@{
        Name = 'powershell-syntax'
        ExitCode = if ($psParseErrors.Count -eq 0) { 0 } else { 1 }
        TimedOut = $false; Available = $true
        Passed = ($psParseErrors.Count -eq 0)
        DurationMs = 0; LogFile = $logPath
    }
    $steps.Add($psStep)
    Write-AutopilotLog -Level $(if ($psStep.Passed) { 'PASS' } else { 'FAIL' }) -Message ("powershell-syntax: errors={0}" -f $psParseErrors.Count) -LogPath $logPath -Quiet:$Quiet

    # 3. Core Node.js suites
    $null = & $runStep 'inline-scripts' 'node' @('tests/inline-scripts.test.mjs') $null
    $null = & $runStep 'skill-engine' 'node' @('tests/skill-engine.test.mjs') $null
    $null = & $runStep 'security' 'node' @('tests/security.test.mjs') $null

    $unitTestFiles = @('modes.test.mjs','identity.test.mjs','memory.test.mjs')
    $testsDir = Join-Path $RepositoryRoot 'tests'
    if (Test-Path -LiteralPath $testsDir -PathType Container) {
        foreach ($tf in (Get-ChildItem -LiteralPath $testsDir -Filter '*.test.mjs' -File | Sort-Object Name)) {
            $unitTestFiles += ('tests/' + $tf.Name)
        }
    }
    $existingUnitFiles = @($unitTestFiles | Where-Object { Test-Path -LiteralPath (Join-Path $RepositoryRoot $_) -PathType Leaf })
    if ($existingUnitFiles.Count -gt 0) {
        $null = & $runStep 'node-unit-suites' 'node' (@('--test') + $existingUnitFiles) $null
    }
    if (Test-Path -LiteralPath (Join-Path $RepositoryRoot 'worker.test.mjs') -PathType Leaf) {
        $null = & $runStep 'worker-tests' 'node' @('--test', 'worker.test.mjs') $null
    }

    # 4. PowerShell suites
    if (Test-Path -LiteralPath (Join-Path $RepositoryRoot 'tests\issue-runner.test.ps1') -PathType Leaf) {
        $null = & $runStep 'ps-issue-runner' 'powershell.exe' @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'tests\issue-runner.test.ps1') $null
    }
    if (!$SkipSelfTest -and (Test-Path -LiteralPath (Join-Path $RepositoryRoot 'tests\autopilot.test.ps1') -PathType Leaf)) {
        $null = & $runStep 'ps-autopilot' 'powershell.exe' @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'tests\autopilot.test.ps1') $null
    }

    # 5. Wrangler dry-run
    if ($IncludeWranglerDryRun) {
        $spec = Get-WranglerCommandSpec
        if ($spec.Available -or $CommandRunner) {
            $wFile = if ($spec.Available) { $spec.FilePath } else { 'wrangler' }
            $wArgs = @($spec.BaseArgs) + @('deploy', '--dry-run')
            $null = & $runStep 'wrangler-dry-run' $wFile $wArgs @{ WRANGLER_HIDE_BANNER = 'true' }
        } else {
            $steps.Add([pscustomobject]@{ Name = 'wrangler-dry-run'; ExitCode = 127; TimedOut = $false; Available = $false; Passed = $false; DurationMs = 0; LogFile = $logPath })
            Write-AutopilotLog -Level 'FAIL' -Message 'wrangler-dry-run: wrangler CLI unavailable.' -LogPath $logPath -Quiet:$Quiet
        }
    }

    $failed = @($steps.ToArray() | Where-Object { !$_.Passed })
    $passed = ($failed.Count -eq 0)
    $report = [pscustomobject]@{
        Version = 1
        Mode = 'Test'
        GeneratedAt = [DateTime]::UtcNow.ToString('o')
        Passed = $passed
        TotalSteps = $steps.Count
        FailedCount = $failed.Count
        FailedSteps = @($failed | ForEach-Object { $_.Name })
        Steps = @($steps.ToArray())
        LogPath = $logPath
    }
    Write-UltronJsonArtifact -Data $report -Path $ops.TestReport
    return $report
}

function Test-CrossLayerDeviceRoundLimit {
    param([Parameter(Mandatory)][string]$RepositoryRoot)
    $workerPath = Join-Path $RepositoryRoot 'worker.js'
    $clientPath = Join-Path $RepositoryRoot 'device-client.js'
    $agentPath = Join-Path $RepositoryRoot 'device-agent/agent.js'
    if (!(Test-Path -LiteralPath $workerPath) -or !(Test-Path -LiteralPath $clientPath) -or !(Test-Path -LiteralPath $agentPath)) {
        return [pscustomobject]@{ Passed = $false; Detail = 'One or more device-limit layer files are missing.' }
    }
    $w = [IO.File]::ReadAllText($workerPath)
    $c = [IO.File]::ReadAllText($clientPath)
    $a = [IO.File]::ReadAllText($agentPath)
    $workerOk = ($w -match 'MAX_DEVICE_ROUNDS\s*=\s*4') -and ($w -match 'proof\.round\s*>\s*MAX_DEVICE_ACTIONS')
    $clientOk = ($c -match 'MAX_ACTIONS_PER_TURN\s*=\s*3') -and ($c -match 'request\.round\s*>\s*MAX_ACTIONS_PER_TURN')
    $agentOk = ($a -match 'proof\.round\s*<\s*1\s*\|\|\s*proof\.round\s*>\s*3')
    $passed = $workerOk -and $clientOk -and $agentOk
    return [pscustomobject]@{
        Passed = $passed
        WorkerEnforced = $workerOk
        BrowserEnforced = $clientOk
        AgentEnforced = $agentOk
        Detail = if ($passed) { '3-action / round 1..3 limit enforced in Worker, browser client, and local agent.' } else { "Layer check failed (worker=$workerOk, browser=$clientOk, agent=$agentOk)." }
    }
}

function Invoke-UltronPreflight {
    param(
        [string]$RepositoryRoot = $PSScriptRoot,
        [string]$StateDirectory = $StateRoot,
        [int]$TimeoutSeconds = 300,
        [switch]$SkipSelfTest,
        [scriptblock]$CommandRunner = $null,
        [scriptblock]$HealthProbe = $null,
        [switch]$Quiet
    )
    $ops = Get-UltronOpsPaths -StateDirectory $StateDirectory -RepositoryRoot $RepositoryRoot
    $logPath = Join-Path $ops.LogsDir ('preflight-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '.jsonl')
    Write-AutopilotLog -Message 'Starting ULTRON deployment preflight.' -LogPath $logPath -Quiet:$Quiet

    $audit = Invoke-UltronAudit -RepositoryRoot $RepositoryRoot -StateDirectory $StateDirectory -TimeoutSeconds ([Math]::Min(90, $TimeoutSeconds)) -CommandRunner $CommandRunner -HealthProbe $HealthProbe -Quiet:$Quiet
    $testRun = Invoke-UltronTest -RepositoryRoot $RepositoryRoot -StateDirectory $StateDirectory -TimeoutSeconds $TimeoutSeconds -SkipSelfTest:$SkipSelfTest -IncludeWranglerDryRun:$true -CommandRunner $CommandRunner -Quiet:$Quiet
    $roundCheck = Test-CrossLayerDeviceRoundLimit -RepositoryRoot $RepositoryRoot

    $indexHtml = if (Test-Path -LiteralPath (Join-Path $RepositoryRoot 'index.html')) { [IO.File]::ReadAllText((Join-Path $RepositoryRoot 'index.html')) } else { '' }
    $frontendWorkerMatch = ($indexHtml -match 'openclaude-api\.sharonmathew023\.workers\.dev') -and ($audit.WranglerConfig.WorkerName -eq 'openclaude-api')
    $sriOk = ($indexHtml -match 'cdnjs\.cloudflare\.com/ajax/libs/highlight\.js/' -and $indexHtml -match 'integrity="sha384-')
    $rollbackReady = ($audit.Git.Head -match '^[0-9a-fA-F]{40,64}$') -and ($audit.DurableObjectCompatibility.MigrationDeclared)

    $checklist = New-Object 'System.Collections.Generic.List[object]'
    $addCheck = {
        param([string]$Check, [string]$Status, [bool]$Critical, [string]$Detail)
        $checklist.Add([pscustomobject]@{ Check = $Check; Status = $Status; Critical = $Critical; Detail = $Detail })
        Write-AutopilotLog -Level $(if ($Status -eq 'PASS') { 'PASS' } elseif ($Status -eq 'WARN') { 'WARN' } else { 'FAIL' }) -Message ("Preflight [{0}] {1}: {2}" -f $Status, $Check, $Detail) -LogPath $logPath -Quiet:$Quiet
    }

    & $addCheck 'core-files-present' $(if ($audit.MissingCoreFiles.Count -eq 0) { 'PASS' } else { 'FAIL' }) $true $(if ($audit.MissingCoreFiles.Count -eq 0) { 'All core files present.' } else { 'Missing: ' + ($audit.MissingCoreFiles -join ', ') })
    & $addCheck 'git-secret-filename-scan' $(if ($audit.Git.SecretNamedFiles.Count -eq 0) { 'PASS' } else { 'FAIL' }) $true $(if ($audit.Git.SecretNamedFiles.Count -eq 0) { 'No secret-named files tracked/untracked.' } else { 'Secret-like files detected: ' + ($audit.Git.SecretNamedFiles -join ', ') })
    & $addCheck 'test-suite-and-dry-run' $(if ($testRun.Passed) { 'PASS' } else { 'FAIL' }) $true ("Tests/dry-run steps={0}, failed={1}" -f $testRun.TotalSteps, $testRun.FailedCount)
    & $addCheck 'device-round-limit-cross-layer' $(if ($roundCheck.Passed) { 'PASS' } else { 'FAIL' }) $true $roundCheck.Detail
    & $addCheck 'frontend-backend-compatibility' $(if ($frontendWorkerMatch -and $sriOk) { 'PASS' } else { 'FAIL' }) $true ("workerMatch={0}, sriPresent={1}" -f $frontendWorkerMatch, $sriOk)
    & $addCheck 'durable-object-migration-config' $(if ($audit.DurableObjectCompatibility.ClassExported -and $audit.DurableObjectCompatibility.BindingDeclared -and $audit.DurableObjectCompatibility.MigrationDeclared) { 'PASS' } else { 'FAIL' }) $true 'DEVICE_REPLAY_GUARD and device-replay-v1 declared.'
    & $addCheck 'verify-rate-limiter-binding' $(if ($audit.DurableObjectCompatibility.VerifyLimiterDeclared) { 'PASS' } else { 'FAIL' }) $true 'ULTRON_DEVICE_VERIFY_LIMITER declared in wrangler.toml.'
    & $addCheck 'cloudflare-authentication' $(if ($audit.Cloudflare.Authenticated) { 'PASS' } else { 'FAIL' }) $true $audit.Cloudflare.AuthDetail
    & $addCheck 'required-worker-secrets' $(if ($audit.Cloudflare.SecretsStatus -eq 'ok' -and $audit.Cloudflare.MissingRequiredSecrets.Count -eq 0) { 'PASS' } else { 'FAIL' }) $true $(if ($audit.Cloudflare.SecretsStatus -ne 'ok') { 'Unverified (Wrangler auth required). Required: ' + ($audit.Cloudflare.MissingRequiredSecrets -join ', ') } elseif ($audit.Cloudflare.MissingRequiredSecrets.Count -eq 0) { 'All required Worker secrets present (names verified).' } else { 'Missing required secrets: ' + ($audit.Cloudflare.MissingRequiredSecrets -join ', ') })
    & $addCheck 'production-migration-live-check' $(if ($audit.Cloudflare.Authenticated -and $audit.Cloudflare.DeploymentsStatus -eq 'ok') { 'PASS' } else { 'FAIL' }) $true $(if ($audit.Cloudflare.Authenticated -and $audit.Cloudflare.DeploymentsStatus -eq 'ok') { 'Live deployment history accessible; confirm Cloudflare Workers plan supports SQLite Durable Objects.' } else { 'Cannot confirm live production migration history without Cloudflare authentication.' })
    & $addCheck 'rollback-readiness' $(if ($rollbackReady) { 'PASS' } else { 'FAIL' }) $true ("HEAD={0}, device-replay-v1 intact" -f $audit.Git.Head)

    $criticalFails = @($checklist.ToArray() | Where-Object { $_.Critical -and $_.Status -ne 'PASS' })
    $ready = ($criticalFails.Count -eq 0)
    $report = [pscustomobject]@{
        Version = 1
        Mode = 'Preflight'
        GeneratedAt = [DateTime]::UtcNow.ToString('o')
        ReadyForDeploy = $ready
        Checklist = @($checklist.ToArray())
        CriticalFailures = @($criticalFails | ForEach-Object { $_.Check })
        Audit = $audit
        TestSummary = $testRun
        LogPath = $logPath
    }
    Write-UltronJsonArtifact -Data $report -Path $ops.PreflightReport
    return $report
}

function Get-DeployFingerprint {
    param([Parameter(Mandatory)][string]$RepositoryRoot, [Parameter(Mandatory)][string]$Head)
    $diffRes = Get-AutopilotGit -RepositoryRoot $RepositoryRoot -Arguments @('diff', '--', 'worker.js', 'wrangler.toml', 'modes.js', 'identity.js', 'index.html', 'device-client.js', 'privacy.html')
    $payload = $Head + "`n" + $diffRes.Output
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($payload))
        return ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Invoke-UltronDeploy {
    param(
        [string]$RepositoryRoot = $PSScriptRoot,
        [string]$StateDirectory = $StateRoot,
        [int]$TimeoutSeconds = 300,
        [switch]$ConfirmDeploy,
        [switch]$IncludeFrontendPublish,
        [switch]$ForceDeploy,
        [switch]$SkipSelfTest,
        [switch]$NonInteractive,
        [scriptblock]$CommandRunner = $null,
        [scriptblock]$HealthProbe = $null,
        [switch]$Quiet
    )
    $ops = Get-UltronOpsPaths -StateDirectory $StateDirectory -RepositoryRoot $RepositoryRoot
    $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
    $logPath = Join-Path $ops.LogsDir ("deploy-{0}.jsonl" -f $stamp)
    Write-AutopilotLog -Message 'Running mandatory preflight before deploy.' -LogPath $logPath -Quiet:$Quiet

    $preflight = Invoke-UltronPreflight -RepositoryRoot $RepositoryRoot -StateDirectory $StateDirectory -TimeoutSeconds $TimeoutSeconds -SkipSelfTest:$SkipSelfTest -CommandRunner $CommandRunner -HealthProbe $HealthProbe -Quiet:$Quiet
    if (!$preflight.ReadyForDeploy) {
        $msg = 'Deployment refused: preflight critical checks failed (' + ($preflight.CriticalFailures -join ', ') + ').'
        Write-AutopilotLog -Level 'FAIL' -Message $msg -LogPath $logPath -Quiet:$Quiet
        throw $msg
    }

    $fingerprint = Get-DeployFingerprint -RepositoryRoot $RepositoryRoot -Head $preflight.Audit.Git.Head
    $prevDeploy = Read-UltronJsonArtifact -Path $ops.LatestDeploy
    if (!$ForceDeploy -and $prevDeploy -and $prevDeploy.PSObject.Properties['Fingerprint'] -and $prevDeploy.Fingerprint -eq $fingerprint -and $prevDeploy.PSObject.Properties['Status'] -and $prevDeploy.Status -eq 'succeeded') {
        $dupMsg = "Duplicate deployment prevented: fingerprint $fingerprint was already deployed at $($prevDeploy.DeployedAt). Pass -ForceDeploy to override."
        Write-AutopilotLog -Level 'WARN' -Message $dupMsg -LogPath $logPath -Quiet:$Quiet
        throw $dupMsg
    }

    $deployPlan = [ordered]@{
        WorkerFiles = @('worker.js', 'wrangler.toml', 'modes.js', 'identity.js')
        FrontendFiles = @('index.html', 'device-client.js', 'privacy.html', 'skill-engine.js', 'skill-rules.js', 'builtin-skills.js', 'styles.css', 'skill-engine.css')
        WorkerName = $preflight.Audit.WranglerConfig.WorkerName
        IncludeFrontendPublish = [bool]$IncludeFrontendPublish
    }
    Write-AutopilotLog -Message ("Deploy plan: Worker={0} files=[{1}]; FrontendPublish={2}" -f $deployPlan.WorkerName, ($deployPlan.WorkerFiles -join ', '), $deployPlan.IncludeFrontendPublish) -LogPath $logPath -Quiet:$Quiet

    if (!$ConfirmDeploy) {
        if (!$NonInteractive -and [Environment]::UserInteractive -and ![Console]::IsInputRedirected) {
            $answer = Read-Host 'Type DEPLOY to confirm live Cloudflare deployment (no automatic rollback will run on failure)'
            if ($answer -cne 'DEPLOY') { throw 'Deployment cancelled by operator.' }
        } else {
            throw 'Deployment refused: explicit confirmation (-ConfirmDeploy) is required.'
        }
    }

    # 1. Deploy Cloudflare Worker first
    Write-AutopilotLog -Message 'Deploying Cloudflare Worker...' -LogPath $logPath -Quiet:$Quiet
    $deployRes = Invoke-WranglerCli -WorkingDirectory $RepositoryRoot -Arguments @('deploy') -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner
    if (!$deployRes.Available -or $deployRes.TimedOut -or $deployRes.ExitCode -ne 0) {
        $errRecord = [ordered]@{ Version = 1; Status = 'worker_deploy_failed'; Fingerprint = $fingerprint; DeployedAt = [DateTime]::UtcNow.ToString('o'); ExitCode = $deployRes.ExitCode; StdErr = $deployRes.StdErr; LogPath = $logPath }
        Write-UltronJsonArtifact -Data $errRecord -Path (Join-Path $ops.DeploysDir ("deploy-{0}.json" -f $stamp))
        throw ("Cloudflare Worker deployment failed (exit {0}): {1}" -f $deployRes.ExitCode, $deployRes.StdErr)
    }

    $deployedVersionId = ''
    if (($deployRes.StdOut + "`n" + $deployRes.StdErr) -match 'Current Version ID:\s*([0-9a-fA-F-]+)') {
        $deployedVersionId = $Matches[1]
    }

    # 2. Verify production health and /device/verify rejection behavior (no auto-rollback!)
    $healthUrl = 'https://openclaude-api.sharonmathew023.workers.dev/health'
    $verifyUrl = 'https://openclaude-api.sharonmathew023.workers.dev/device/verify'
    $postHealth = if ($HealthProbe) { & $HealthProbe -Url $healthUrl -Method 'GET' -Body $null } else { Invoke-HttpHealthProbe -Url $healthUrl -TimeoutSeconds 15 }
    $postVerify = if ($HealthProbe) { & $HealthProbe -Url $verifyUrl -Method 'POST' -Body '{}' } else { Invoke-HttpHealthProbe -Url $verifyUrl -TimeoutSeconds 15 -Method 'POST' -Body '{}' }
    $healthOk = $postHealth.Reachable -and ($postHealth.Status -eq 200)
    $verifyOk = $postVerify.Reachable -and ($postVerify.Status -in @(401, 403, 503))

    $frontendPublished = $false
    $frontendNote = 'Frontend publish skipped (pass -IncludeFrontendPublish on a clean committed branch when ready).'
    if ($IncludeFrontendPublish) {
        if (!$preflight.Audit.Git.Clean) {
            throw 'Frontend publish refused: working tree has uncommitted changes. Commit explicitly before publishing GitHub Pages.'
        }
        $pushRes = if ($CommandRunner) {
            & $CommandRunner -FilePath 'git' -Arguments @('-C', $RepositoryRoot, 'push', 'origin', 'main') -WorkingDirectory $RepositoryRoot -TimeoutSeconds $TimeoutSeconds -EnvironmentOverrides $null
        } else {
            Invoke-UltronCommand -FilePath 'git' -Arguments @('-C', $RepositoryRoot, 'push', 'origin', 'main') -WorkingDirectory $RepositoryRoot -TimeoutSeconds $TimeoutSeconds
        }
        if (!$pushRes.Available -or $pushRes.ExitCode -ne 0) {
            throw ("Frontend publish failed during git push: {0}" -f $pushRes.StdErr)
        }
        $frontendPublished = $true
        $frontendNote = 'Pushed main to origin for GitHub Pages.'
    }

    $statusLabel = if ($healthOk -and $verifyOk) { 'succeeded' } else { 'post_verify_failed' }
    $deployRecord = [pscustomobject]@{
        Version = 1
        Mode = 'Deploy'
        Status = $statusLabel
        Fingerprint = $fingerprint
        DeployedAt = [DateTime]::UtcNow.ToString('o')
        WorkerVersionId = $deployedVersionId
        PreviousVersionId = $preflight.Audit.Cloudflare.LatestDeploymentId
        PostDeployHealth = $postHealth
        PostDeployDeviceVerify = $postVerify
        FrontendPublished = $frontendPublished
        FrontendNote = $frontendNote
        ManualRollbackCommand = if ($preflight.Audit.Cloudflare.LatestDeploymentId) { "npx.cmd --no-install wrangler rollback $($preflight.Audit.Cloudflare.LatestDeploymentId)" } else { 'npx.cmd --no-install wrangler deployments list' }
        LogPath = $logPath
    }
    Write-UltronJsonArtifact -Data $deployRecord -Path (Join-Path $ops.DeploysDir ("deploy-{0}.json" -f $stamp))
    if ($statusLabel -eq 'succeeded') {
        Write-UltronJsonArtifact -Data $deployRecord -Path $ops.LatestDeploy
    } else {
        Write-AutopilotLog -Level 'ERROR' -Message ("Post-deploy verification failed (health={0}, deviceVerify={1}). Automatic rollback is disabled; inspect and run manual rollback if needed: {2}" -f $postHealth.Status, $postVerify.Status, $deployRecord.ManualRollbackCommand) -LogPath $logPath -Quiet:$Quiet
        throw ("Post-deploy verification failed (health={0}, deviceVerify={1})." -f $postHealth.Status, $postVerify.Status)
    }
    return $deployRecord
}

function Invoke-UltronStatus {
    param(
        [string]$RepositoryRoot = $PSScriptRoot,
        [string]$StateDirectory = $StateRoot,
        [int]$TimeoutSeconds = 60,
        [scriptblock]$CommandRunner = $null,
        [scriptblock]$HealthProbe = $null,
        [switch]$Quiet
    )
    $ops = Get-UltronOpsPaths -StateDirectory $StateDirectory -RepositoryRoot $RepositoryRoot
    $logPath = Join-Path $ops.LogsDir ('status-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '.jsonl')
    $audit = Invoke-UltronAudit -RepositoryRoot $RepositoryRoot -StateDirectory $StateDirectory -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner -HealthProbe $HealthProbe -Quiet:$Quiet
    $lastTest = Read-UltronJsonArtifact -Path $ops.TestReport
    $lastPreflight = Read-UltronJsonArtifact -Path $ops.PreflightReport
    $lastDeploy = Read-UltronJsonArtifact -Path $ops.LatestDeploy

    $readiness = if ($lastPreflight -and $lastPreflight.PSObject.Properties['ReadyForDeploy']) { [bool]$lastPreflight.ReadyForDeploy } else { $false }
    $missingCfg = @()
    if (!$audit.Cloudflare.Authenticated) { $missingCfg += 'Cloudflare Wrangler authentication (run wrangler login)' }
    if ($audit.Cloudflare.MissingRequiredSecrets.Count -gt 0) { $missingCfg += ('Required Worker secrets (names): ' + ($audit.Cloudflare.MissingRequiredSecrets -join ', ')) }
    if (!$audit.LocalEnvironmentPresence.ULTRON_AGENT_TOKEN_SET) { $missingCfg += 'Local env var: ULTRON_AGENT_TOKEN (only needed when running local device-agent)' }
    if (!$audit.LocalEnvironmentPresence.ULTRON_DEVICE_AGENT_VERIFY_SECRET_SET) { $missingCfg += 'Local env var: ULTRON_DEVICE_AGENT_VERIFY_SECRET (only needed when running local device-agent)' }

    Write-AutopilotLog -Message ("Status checked. ReadyForDeploy={0}, Branch={1}, LatestProdId={2}" -f $readiness, $audit.Git.Branch, $audit.Cloudflare.LatestDeploymentId) -LogPath $logPath -Quiet:$Quiet
    return [pscustomobject]@{
        Version = 1
        Mode = 'Status'
        GeneratedAt = [DateTime]::UtcNow.ToString('o')
        Git = $audit.Git
        CloudflareProduction = [pscustomobject]@{
            Authenticated = $audit.Cloudflare.Authenticated
            LatestDeploymentId = $audit.Cloudflare.LatestDeploymentId
            HealthReachable = $audit.ProductionHealth.Reachable
            HealthStatus = $audit.ProductionHealth.Status
        }
        MissingConfiguration = @($missingCfg)
        LatestTestResult = $lastTest
        LatestDeployment = $lastDeploy
        ReadyForDeploy = $readiness
        LogPath = $logPath
    }
}

function Invoke-UltronAutopilot {
    param(
        [ValidateSet('Full','Audit','Test','Preflight','Deploy','Status')][string]$RunMode='Full',
        [int]$RetryLimit=1,
        [string]$Root=$PSScriptRoot,
        [string]$StateDirectory=$StateRoot,
        [string]$Plans=$ManifestPath,
        [switch]$Preview,
        [switch]$ConfirmDeploy,
        [switch]$IncludeFrontendPublish,
        [switch]$ForceDeploy,
        [switch]$SkipSelfTest,
        [switch]$NonInteractive,
        [int]$TimeoutSeconds=300,
        [scriptblock]$CommandRunner=$null,
        [scriptblock]$HealthProbe=$null,
        [switch]$Quiet
    )
    if ($RunMode -ceq 'Audit') { return Invoke-UltronAudit -RepositoryRoot $Root -StateDirectory $StateDirectory -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner -HealthProbe $HealthProbe -Quiet:$Quiet }
    if ($RunMode -ceq 'Test') { return Invoke-UltronTest -RepositoryRoot $Root -StateDirectory $StateDirectory -TimeoutSeconds $TimeoutSeconds -SkipSelfTest:$SkipSelfTest -CommandRunner $CommandRunner -Quiet:$Quiet }
    if ($RunMode -ceq 'Preflight') { return Invoke-UltronPreflight -RepositoryRoot $Root -StateDirectory $StateDirectory -TimeoutSeconds $TimeoutSeconds -SkipSelfTest:$SkipSelfTest -CommandRunner $CommandRunner -HealthProbe $HealthProbe -Quiet:$Quiet }
    if ($RunMode -ceq 'Deploy') { return Invoke-UltronDeploy -RepositoryRoot $Root -StateDirectory $StateDirectory -TimeoutSeconds $TimeoutSeconds -ConfirmDeploy:$ConfirmDeploy -IncludeFrontendPublish:$IncludeFrontendPublish -ForceDeploy:$ForceDeploy -SkipSelfTest:$SkipSelfTest -NonInteractive:$NonInteractive -CommandRunner $CommandRunner -HealthProbe $HealthProbe -Quiet:$Quiet }
    if ($RunMode -ceq 'Status') { return Invoke-UltronStatus -RepositoryRoot $Root -StateDirectory $StateDirectory -TimeoutSeconds $TimeoutSeconds -CommandRunner $CommandRunner -HealthProbe $HealthProbe -Quiet:$Quiet }
    if ($RetryLimit -lt 0 -or $RetryLimit -gt 5) { throw 'RetryLimit must be between 0 and 5.' }
    $rootPath=[IO.Path]::GetFullPath($Root)
    $planFull=[IO.Path]::GetFullPath($Plans)
    $rootPrefix=$rootPath.TrimEnd([IO.Path]::DirectorySeparatorChar,[IO.Path]::AltDirectorySeparatorChar)+[IO.Path]::DirectorySeparatorChar
    if (!$planFull.StartsWith($rootPrefix,[StringComparison]::OrdinalIgnoreCase)) { throw 'Phase manifest must be inside the source repository.' }
    $planRelative=$planFull.Substring($rootPrefix.Length).Replace([IO.Path]::DirectorySeparatorChar,'/')
    $safePlan=Resolve-AutopilotFile -RepositoryRoot $rootPath -RelativePath $planRelative
    if (!$safePlan) { throw 'Phase manifest is missing or resolves through a reparse point.' }
    $manifest=Read-AutopilotManifest -Path $safePlan
    $origin=Get-AutopilotGit -RepositoryRoot $rootPath -Arguments @('remote','get-url','origin')
    if ($origin.Output.Trim() -notmatch '^(https://github\.com/sharonmathew023-blip/ultron(?:\.git)?|git@github\.com:sharonmathew023-blip/ultron(?:\.git)?)$') { throw 'Autopilot requires the pinned ULTRON origin.' }
    $baseline=(Get-AutopilotGit -RepositoryRoot $rootPath -Arguments @('rev-parse','HEAD')).Output.Trim()
    if ($baseline -notmatch '^[0-9a-fA-F]{40,64}$') { throw 'Could not resolve committed baseline.' }
    $rootPrefix=$rootPath.TrimEnd([IO.Path]::DirectorySeparatorChar,[IO.Path]::AltDirectorySeparatorChar)+[IO.Path]::DirectorySeparatorChar
    $stateFull=[IO.Path]::GetFullPath($StateDirectory)
    if ($stateFull.Equals($rootPath,[StringComparison]::OrdinalIgnoreCase) -or $stateFull.StartsWith($rootPrefix,[StringComparison]::OrdinalIgnoreCase)) { throw 'Autopilot state must be stored outside the source checkout.' }
    Assert-AutopilotDirectory -Path $stateFull
    $statePath=Join-Path $StateDirectory 'state.json'; $reportPath=Join-Path $StateDirectory 'latest-report.json'; $worktreeRoot=Join-Path $StateDirectory 'worktrees'
    Assert-AutopilotDirectory -Path $worktreeRoot
    $lockPath=Join-Path $StateDirectory 'autopilot.lock'; $lock=$null
    try {$lock=[IO.File]::Open($lockPath,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)} catch {throw 'Another autopilot run holds the state lock.'}
    try {
        $state=Read-AutopilotState -Path $statePath -Baseline $baseline
        $phaseRoot=$rootPath
        if ($state.checkpoints.Count -gt 0) {
            $lastCheckpoint=$state.checkpoints[$state.checkpoints.Count-1]
            $baseline=[string]$lastCheckpoint.commit
            if ($lastCheckpoint.worktree -and (Test-Path -LiteralPath ([string]$lastCheckpoint.worktree) -PathType Container)) { $phaseRoot=[string]$lastCheckpoint.worktree }
        }
        if ($state.active) {
            $state.attempts=@($state.attempts)+@([pscustomobject]@{phase=[string]$state.active.phase;attempt=[int]$state.active.attempt;outcome='interrupted';reason='Previous process ended before checkpoint persistence.';worktree=[string]$state.active.worktree})
            $state.active=$null; $state.updatedAt=[DateTime]::UtcNow.ToString('o'); Save-AutopilotState -State $state -Path $statePath
        }
        :PhaseLoop while ($true) {
        $phase=Get-NextAutopilotPhase -Manifest $manifest -RepositoryRoot $phaseRoot
        if (!$phase) { Write-AutopilotReport -State $state -Path $reportPath -Outcome 'complete' -Detail 'All manifest phases passed their independent completion checks.'; Save-AutopilotState -State $state -Path $statePath; return [pscustomobject]@{Outcome='complete';Phase=$null;Report=$reportPath} }
        if ($Preview) { return [pscustomobject]@{Outcome='preview';Phase=$phase.id;Prompt=(New-AutopilotPrompt -Phase $phase -Baseline $baseline)} }
        $prior=@($state.attempts | Where-Object {$_.phase -ceq $phase.id}).Count
        if ($prior -gt $RetryLimit) { throw "Retry limit exhausted for phase '$($phase.id)'; last successful checkpoint remains $baseline." }
        while ($prior -le $RetryLimit) {
            $attempt=$prior+1; $token=[Guid]::NewGuid().ToString('N'); $wt=Join-Path $worktreeRoot ("{0}-attempt-{1}-{2}" -f $phase.id,$attempt,$token)
            $state.active=[pscustomobject]@{phase=$phase.id;attempt=$attempt;worktree=$wt;baseline=$baseline;startedAt=[DateTime]::UtcNow.ToString('o')}; $state.updatedAt=[DateTime]::UtcNow.ToString('o'); Save-AutopilotState -State $state -Path $statePath
            try {
                & git -C $rootPath worktree add --detach $wt $baseline | Out-Null; if($LASTEXITCODE -ne 0){throw 'Could not create isolated detached worktree.'}
                $prompt=New-AutopilotPrompt -Phase $phase -Baseline $baseline; $execution=Invoke-AutopilotCodex -WorkingDirectory $wt -Prompt $prompt
                if ($execution.ExitCode -ne 0) { throw "Codex process failed with exit code $($execution.ExitCode)." }
                if (!(Test-AutopilotPhaseEvidence -Phase $phase -RepositoryRoot $wt)) { throw 'Independent phase evidence checks failed.' }
                $changed=@(Get-AutopilotChangedPaths -RepositoryRoot $wt)
                if (!(Test-AutopilotDiffSafety -RepositoryRoot $wt -ChangedPaths $changed)) { throw 'Independent diff verification failed.' }
                Invoke-AutopilotTests -RepositoryRoot $wt -TestIds @($phase.tests)
                $changed=@(Get-AutopilotChangedPaths -RepositoryRoot $wt)
                if (!(Test-AutopilotDiffSafety -RepositoryRoot $wt -ChangedPaths $changed)) { throw 'Independent diff verification failed.' }
                if (!(Test-AutopilotPhaseEvidence -Phase $phase -RepositoryRoot $wt)) { throw 'Phase evidence disappeared during verification.' }
                $tag='ultron-autopilot/' + $phase.id + '/' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
                $commit=New-AutopilotCheckpoint -RepositoryRoot $wt -PhaseId $phase.id -ChangedPaths $changed -Tag $tag
                $state.checkpoints=@($state.checkpoints)+@([pscustomobject]@{phase=$phase.id;commit=$commit;tag=$tag;worktree=$wt;createdAt=[DateTime]::UtcNow.ToString('o')})
                $state.completed=@($state.completed)+@($phase.id); $state.active=$null
                $state.attempts=@($state.attempts)+@([pscustomobject]@{phase=$phase.id;attempt=$attempt;outcome='checkpointed';worktree=$wt})
                Save-AutopilotState -State $state -Path $statePath
                Write-AutopilotReport -State $state -Path $reportPath -Outcome 'checkpointed' -Detail ("Verified phase $($phase.id); checkpoint $commit")
                $baseline=$commit; $phaseRoot=$wt
                continue PhaseLoop
            } catch {
                $message=$_.Exception.Message
                $state.attempts=@($state.attempts)+@([pscustomobject]@{phase=$phase.id;attempt=$attempt;outcome='failed';reason=$message;worktree=$wt})
                $state.active=$null; $state.updatedAt=[DateTime]::UtcNow.ToString('o'); Save-AutopilotState -State $state -Path $statePath
                Write-AutopilotReport -State $state -Path $reportPath -Outcome 'stopped' -Detail $message
                if ($message -match '(?i)security stop|destructive|unsafe|credential|secret-like|evidence checks failed|tag already exists') { throw }
                $prior++; if ($prior -gt $RetryLimit) { throw }
            }
        }
        }
    } finally { if($lock){$lock.Dispose()} }
}

if ($MyInvocation.InvocationName -ne '.') {
    $result = Invoke-UltronAutopilot -RunMode $Mode -RetryLimit $MaxRetries -Root $PSScriptRoot -StateDirectory $StateRoot -Plans $ManifestPath -Preview:$InspectOnly -ConfirmDeploy:$ConfirmDeploy -IncludeFrontendPublish:$IncludeFrontendPublish -ForceDeploy:$ForceDeploy -SkipSelfTest:$SkipSelfTest -NonInteractive:$NonInteractive -TimeoutSeconds $CommandTimeoutSeconds
    if ($Mode -ceq 'Full') {
        Write-Output ("Autopilot {0}: {1}" -f $result.Outcome, $result.Phase)
        if ($result.Outcome -ceq 'preview') { Write-Output $result.Prompt }
    } else {
        Write-Output (ConvertTo-Json -InputObject $result -Depth 10)
        if ($Mode -ceq 'Test' -and !$result.Passed) { exit 1 }
        if ($Mode -ceq 'Preflight' -and !$result.ReadyForDeploy) { exit 1 }
    }
}

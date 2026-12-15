$ErrorActionPreference = 'Stop'
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'ultron-autopilot.ps1'
$tokens = $null; $parseErrors = $null
[System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$parseErrors) | Out-Null
if ($parseErrors.Count) { throw ('Autopilot does not parse in Windows PowerShell 5.1: ' + ($parseErrors | ForEach-Object Message -join '; ')) }
. $scriptPath

$script:TotalTests = 0
$script:PassedTests = 0
$script:FailedTests = New-Object 'System.Collections.Generic.List[string]'
$script:PowerShellExe = if ($PSVersionTable.PSVersion.Major -ge 6) { (Get-Process -Id $PID).Path } else { 'powershell.exe' }

function Invoke-AutopilotTestCase {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Code,
        [int]$TimeoutSeconds = 30
    )
    $script:TotalTests++
    $idx = $script:TotalTests
    [Console]::WriteLine(("[RUN  {0}] {1}" -f $idx, $Name))
    $tempScript = Join-Path ([IO.Path]::GetTempPath()) ('ultron-ap-case-' + [Guid]::NewGuid().ToString('N') + '.ps1')
    $header = @(
        '$ErrorActionPreference = ''Stop'''
        ('function Assert-Auto([bool]$Condition, [string]$Message) {{ if (!$Condition) {{ throw ("ASSERT FAILED: " + $Message) }} }}')
        (". '{0}'" -f $scriptPath.Replace("'", "''"))
        ''
    ) -join "`r`n"
    [IO.File]::WriteAllText($tempScript, ($header + $Code), (New-Object Text.UTF8Encoding($false)))
    try {
        $res = Invoke-UltronCommand -FilePath $script:PowerShellExe -Arguments @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $tempScript) -WorkingDirectory (Split-Path -Parent $scriptPath) -TimeoutSeconds $TimeoutSeconds
        if ($res.Available -and !$res.TimedOut -and $res.ExitCode -eq 0) {
            $script:PassedTests++
            [Console]::WriteLine(("[PASS {0}] {1} ({2} ms)" -f $idx, $Name, $res.DurationMs))
        } else {
            $detail = ($res.StdErr + "`n" + $res.StdOut).Trim()
            if ($detail.Length -gt 800) { $detail = $detail.Substring(0, 800) + '...' }
            if ($res.TimedOut) { $detail = ("Timed out after {0}s. {1}" -f $TimeoutSeconds, $detail).Trim() }
            $script:FailedTests.Add(("{0} (exit {1}): {2}" -f $Name, $res.ExitCode, $detail))
            [Console]::WriteLine(("[FAIL {0}] {1} (exit {2}): {3}" -f $idx, $Name, $res.ExitCode, $detail))
        }
    } finally {
        Remove-Item -LiteralPath $tempScript -Force -ErrorAction SilentlyContinue
    }
}

$repoRoot = Split-Path -Parent $scriptPath
$escapedScript = $scriptPath.Replace("'", "''")
$escapedRoot = $repoRoot.Replace("'", "''")

Invoke-AutopilotTestCase -Name 'PowerShell version and Codex sandbox flags' -TimeoutSeconds 20 -Code @"
Assert-Auto (`$PSVersionTable.PSVersion.Major -ge 5) 'tests run under PowerShell 5.1 or newer'
`$autopilotSource = Get-Content '$escapedScript' -Raw
Assert-Auto (`$autopilotSource.Contains('sandbox_workspace_write.network_access=false')) 'Codex network access is disabled'
Assert-Auto (`$autopilotSource.Contains("'--sandbox','workspace-write'")) 'Codex receives only workspace-write sandbox, never unrestricted mode'
"@

Invoke-AutopilotTestCase -Name 'Manifest parsing, Full mode completion, and phase selector' -TimeoutSeconds 25 -Code @"
`$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ('ultron-ap-t2-' + [Guid]::NewGuid().ToString('N'))
`$null = [IO.Directory]::CreateDirectory(`$tempRoot)
try {
    `$manifest = Read-AutopilotManifest -Path (Join-Path '$escapedRoot' 'docs\ultron-autopilot-phases.json')
    Assert-Auto (`$manifest.phases.Count -ge 4) 'phase plans are available in the manifest'
    `$fullResult = Invoke-UltronAutopilot -RunMode Full -RetryLimit 0 -Root '$escapedRoot' -StateDirectory (Join-Path `$tempRoot 'full-state') -Plans (Join-Path '$escapedRoot' 'docs\ultron-autopilot-phases.json')
    Assert-Auto (`$fullResult.Outcome -ceq 'complete') 'Full mode recognizes all independently completed phases without launching Codex'
    `$phase = `$manifest.phases[0]
    Assert-Auto ((New-AutopilotPrompt -Phase `$phase -Baseline ('a'*40)).Contains('Do not deploy')) 'generated prompt contains the non-deployment boundary'
    `$incomplete = [pscustomobject]@{id='future-phase';completionChecks=@([pscustomobject]@{path='missing.txt';pattern='done'})}
    `$customManifest = [pscustomobject]@{phases=@(`$phase, `$incomplete)}
    Assert-Auto ((Get-NextAutopilotPhase -Manifest `$customManifest -RepositoryRoot `$tempRoot).id -ceq 'phase-1-repository-inventory') 'phase selector chooses the first incomplete phase'
    [IO.File]::WriteAllText((Join-Path `$tempRoot 'missing.txt'), 'done')
    `$customManifest = [pscustomobject]@{phases=@(`$incomplete)}
    Assert-Auto (`$null -eq (Get-NextAutopilotPhase -Manifest `$customManifest -RepositoryRoot `$tempRoot)) 'phase selector returns null after evidence completes'
} finally { Remove-Item -LiteralPath `$tempRoot -Recurse -Force -ErrorAction SilentlyContinue }
"@

Invoke-AutopilotTestCase -Name 'Isolated checkpoint immutability, diff safety scan, and state persistence' -TimeoutSeconds 30 -Code @'
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ('ultron-ap-t3-' + [Guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($tempRoot)
try {
    & git -C $tempRoot init | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'test git init failed' }
    & git -C $tempRoot config user.name 'ULTRON Autopilot Test' | Out-Null
    & git -C $tempRoot config user.email 'ultron-test@example.invalid' | Out-Null
    [IO.File]::WriteAllText((Join-Path $tempRoot 'sample.txt'), 'baseline')
    & git -C $tempRoot add -- sample.txt | Out-Null
    & git -C $tempRoot commit -m 'baseline' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'test baseline commit failed' }
    [IO.File]::WriteAllText((Join-Path $tempRoot 'sample.txt'), 'verified change')
    $changed = @(Get-AutopilotChangedPaths -RepositoryRoot $tempRoot)
    Assert-Auto ($changed -contains 'sample.txt') 'changed paths include tracked edits'
    Assert-Auto (Test-AutopilotDiffSafety -RepositoryRoot $tempRoot -ChangedPaths $changed) 'safe diff passes independent scan'
    $checkpoint = New-AutopilotCheckpoint -RepositoryRoot $tempRoot -PhaseId 'test-phase' -ChangedPaths $changed -Tag 'ultron-autopilot/test/immutable'
    Assert-Auto ($checkpoint -match '^[0-9a-f]{40,64}$') 'verified checkpoint returns immutable commit id'
    try { New-AutopilotCheckpoint -RepositoryRoot $tempRoot -PhaseId 'test-phase' -ChangedPaths $changed -Tag 'ultron-autopilot/test/immutable' | Out-Null; throw 'checkpoint tag overwrite accepted' }
    catch { Assert-Auto ($_.Exception.Message -match 'already exists') 'successful checkpoint cannot be overwritten' }

    [IO.File]::WriteAllText((Join-Path $tempRoot 'unsafe.ps1'), 'git push origin main')
    $unsafe = @(Get-AutopilotChangedPaths -RepositoryRoot $tempRoot)
    try { Test-AutopilotDiffSafety -RepositoryRoot $tempRoot -ChangedPaths $unsafe | Out-Null; throw 'destructive diff passed' }
    catch { Assert-Auto ($_.Exception.Message -match 'Security stop') 'destructive operation stops before checkpoint' }

    $statePath = Join-Path $tempRoot 'state.json'
    $state = [pscustomobject]@{version=1;baseline=('a'*40);completed=@();active=$null;attempts=@();checkpoints=@();updatedAt='test'}
    Save-AutopilotState -State $state -Path $statePath
    Assert-Auto ((Read-AutopilotState -Path $statePath -Baseline ('b'*40)).baseline -ceq ('a'*40)) 'persistent state reloads its original baseline'
} finally { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue }
'@

Invoke-AutopilotTestCase -Name 'Audit and Preflight unauthenticated fail-closed checks' -TimeoutSeconds 35 -Code @"
`$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ('ultron-ap-t4-' + [Guid]::NewGuid().ToString('N'))
`$null = [IO.Directory]::CreateDirectory(`$tempRoot)
try {
    `$unauthRunner = {
        param(`$FilePath, `$Arguments, `$WorkingDirectory, `$TimeoutSeconds, `$EnvironmentOverrides)
        `$joined = `$Arguments -join ' '
        if (`$FilePath -eq 'node' -and `$Arguments.Count -eq 0) { throw 'Node invoked with empty arguments!' }
        if (`$joined -match 'whoami') {
            return [pscustomobject]@{ Available=`$true; ExitCode=0; TimedOut=`$false; StdOut="Getting User settings...`nYou are not authenticated. Please run ``wrangler login``."; StdErr=''; DurationMs=5 }
        }
        return [pscustomobject]@{ Available=`$true; ExitCode=0; TimedOut=`$false; StdOut='ok'; StdErr=''; DurationMs=5 }
    }
    `$fakeHealthOk = {
        param(`$Url, `$Method, `$Body)
        if (`$Url -match '/device/verify') { return [pscustomobject]@{ Reachable=`$true; Status=401; Body='{"error":"auth"}'; Error=''; DurationMs=5 } }
        return [pscustomobject]@{ Reachable=`$true; Status=200; Body='{"ok":true}'; Error=''; DurationMs=5 }
    }
    `$auditUnauth = Invoke-UltronAutopilot -RunMode Audit -Root '$escapedRoot' -StateDirectory `$tempRoot -CommandRunner `$unauthRunner -HealthProbe `$fakeHealthOk -Quiet
    Assert-Auto (`$auditUnauth.Cloudflare.Authenticated -eq `$false) 'Audit handles unauthenticated Wrangler gracefully'
    Assert-Auto (`$auditUnauth.DurableObjectCompatibility.ClassExported -and `$auditUnauth.DurableObjectCompatibility.MigrationDeclared -and `$auditUnauth.DurableObjectCompatibility.VerifyLimiterDeclared) 'Audit verifies DO and rate-limit declarations'
    Assert-Auto (`$auditUnauth.Cloudflare.MissingRequiredSecrets -contains 'GEMINI_API_KEY') 'Audit reports missing required secret names when unauthenticated'

    `$preflightFail = Invoke-UltronAutopilot -RunMode Preflight -Root '$escapedRoot' -StateDirectory `$tempRoot -SkipSelfTest -CommandRunner `$unauthRunner -HealthProbe `$fakeHealthOk -Quiet
    Assert-Auto (`$preflightFail.ReadyForDeploy -eq `$false) 'Preflight refuses readiness when Wrangler is unauthenticated'
    Assert-Auto (`$preflightFail.CriticalFailures -contains 'cloudflare-authentication') 'Preflight identifies cloudflare-authentication failure'
    Assert-Auto ((@(`$preflightFail.Checklist | Where-Object { `$_.Check -eq 'device-round-limit-cross-layer' })[0]).Status -eq 'PASS') 'Preflight verifies cross-layer 3-action round limit'

    `$refused = `$false
    try { `$null = Invoke-UltronAutopilot -RunMode Deploy -Root '$escapedRoot' -StateDirectory `$tempRoot -SkipSelfTest -ConfirmDeploy -NonInteractive -CommandRunner `$unauthRunner -HealthProbe `$fakeHealthOk -Quiet }
    catch { `$refused = (`$_.Exception.Message -match 'Deployment refused') }
    Assert-Auto `$refused 'Deploy refuses when critical preflight checks fail'
} finally { Remove-Item -LiteralPath `$tempRoot -Recurse -Force -ErrorAction SilentlyContinue }
"@

Invoke-AutopilotTestCase -Name 'Deploy confirmation, duplicate protection, newest version, no auto-rollback, and Status' -TimeoutSeconds 60 -Code @"
`$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ('ultron-ap-t5-' + [Guid]::NewGuid().ToString('N'))
`$null = [IO.Directory]::CreateDirectory(`$tempRoot)
try {
    `$fakeHealthOk = {
        param(`$Url, `$Method, `$Body)
        if (`$Url -match '/device/verify') { return [pscustomobject]@{ Reachable=`$true; Status=401; Body='{"error":"auth"}'; Error=''; DurationMs=5 } }
        return [pscustomobject]@{ Reachable=`$true; Status=200; Body='{"ok":true}'; Error=''; DurationMs=5 }
    }
    `$deployOrder = New-Object 'System.Collections.Generic.List[string]'
    `$authRunner = {
        param(`$FilePath, `$Arguments, `$WorkingDirectory, `$TimeoutSeconds, `$EnvironmentOverrides)
        `$joined = `$Arguments -join ' '
        `$deployOrder.Add(`$FilePath + ' ' + `$joined)
        if (`$FilePath -eq 'node' -and `$Arguments.Count -eq 0) { throw 'Node invoked with empty arguments!' }
        if (`$joined -match 'whoami') {
            return [pscustomobject]@{ Available=`$true; ExitCode=0; TimedOut=`$false; StdOut='You are logged in with an OAuth Token, associated with the email owner@example.com'; StdErr=''; DurationMs=5 }
        }
        if (`$joined -match 'deployments list') {
            return [pscustomobject]@{ Available=`$true; ExitCode=0; TimedOut=`$false; StdOut='[{"id":"00000000-0000-0000-0000-000000000001","created_on":"2026-12-01T00:00:00Z"},{"id":"11111111-2222-3333-4444-555555555555","created_on":"2026-12-14T00:00:00Z"}]'; StdErr=''; DurationMs=5 }
        }
        if (`$joined -match 'secret list') {
            return [pscustomobject]@{ Available=`$true; ExitCode=0; TimedOut=`$false; StdOut='[{"name":"GEMINI_API_KEY"},{"name":"ULTRON_OWNER_EMAIL"},{"name":"ULTRON_DEVICE_SIGNING_SECRET"},{"name":"ULTRON_DEVICE_AGENT_VERIFY_SECRET"}]'; StdErr=''; DurationMs=5 }
        }
        if (`$joined -match '\bdeploy\b' -and `$joined -notmatch '--dry-run') {
            return [pscustomobject]@{ Available=`$true; ExitCode=0; TimedOut=`$false; StdOut="Uploaded openclaude-api`nCurrent Version ID: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"; StdErr=''; DurationMs=10 }
        }
        return [pscustomobject]@{ Available=`$true; ExitCode=0; TimedOut=`$false; StdOut='ok'; StdErr=''; DurationMs=5 }
    }

    `$confirmRefused = `$false
    try { `$null = Invoke-UltronAutopilot -RunMode Deploy -Root '$escapedRoot' -StateDirectory `$tempRoot -SkipSelfTest -NonInteractive -CommandRunner `$authRunner -HealthProbe `$fakeHealthOk -Quiet }
    catch { `$confirmRefused = (`$_.Exception.Message -match 'explicit confirmation') }
    Assert-Auto `$confirmRefused 'Deploy refuses without explicit confirmation'

    `$deployOrder.Clear()
    `$deployed = Invoke-UltronAutopilot -RunMode Deploy -Root '$escapedRoot' -StateDirectory `$tempRoot -SkipSelfTest -ConfirmDeploy -NonInteractive -CommandRunner `$authRunner -HealthProbe `$fakeHealthOk -Quiet
    Assert-Auto (`$deployed.Status -eq 'succeeded') 'Deploy succeeds when preflight passes and confirmation is given'
    Assert-Auto (`$deployed.WorkerVersionId -eq 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee') 'Deploy captures Worker version ID'
    Assert-Auto (`$deployed.PreviousVersionId -eq '11111111-2222-3333-4444-555555555555') 'Deploy selects newest previous version ID for rollback'

    `$dupBlocked = `$false
    try { `$null = Invoke-UltronAutopilot -RunMode Deploy -Root '$escapedRoot' -StateDirectory `$tempRoot -SkipSelfTest -ConfirmDeploy -NonInteractive -CommandRunner `$authRunner -HealthProbe `$fakeHealthOk -Quiet }
    catch { `$dupBlocked = (`$_.Exception.Message -match 'Duplicate deployment prevented') }
    Assert-Auto `$dupBlocked 'Deploy refuses duplicate deployment of identical fingerprint'

    `$badHealth = { param(`$Url, `$Method, `$Body) return [pscustomobject]@{ Reachable=`$true; Status=500; Body='err'; Error=''; DurationMs=5 } }
    `$deployOrder.Clear()
    `$postFail = `$false
    try { `$null = Invoke-UltronAutopilot -RunMode Deploy -Root '$escapedRoot' -StateDirectory `$tempRoot -SkipSelfTest -ConfirmDeploy -ForceDeploy -NonInteractive -CommandRunner `$authRunner -HealthProbe `$badHealth -Quiet }
    catch { `$postFail = (`$_.Exception.Message -match 'Post-deploy verification failed') }
    Assert-Auto `$postFail 'Deploy reports post-deploy health failure'
    Assert-Auto ((`$deployOrder -join "`n") -notmatch '\brollback\b') 'Deploy never executes automatic rollback'

    `$status = Invoke-UltronAutopilot -RunMode Status -Root '$escapedRoot' -StateDirectory `$tempRoot -CommandRunner `$authRunner -HealthProbe `$fakeHealthOk -Quiet
    Assert-Auto (`$status.CloudflareProduction.Authenticated -eq `$true) 'Status reports authenticated Cloudflare production summary'
    Assert-Auto (`$null -ne `$status.LatestTestResult) 'Status includes saved latest test result'
} finally { Remove-Item -LiteralPath `$tempRoot -Recurse -Force -ErrorAction SilentlyContinue }
"@

Invoke-AutopilotTestCase -Name 'Invoke-UltronCommand real subprocess args and timeout enforcement' -TimeoutSeconds 20 -Code @"
`$okRes = Invoke-UltronCommand -FilePath 'node' -Arguments @('--check', 'worker.js') -WorkingDirectory '$escapedRoot' -TimeoutSeconds 10
Assert-Auto (`$okRes.Available -and `$okRes.ExitCode -eq 0 -and !`$okRes.TimedOut) 'Invoke-UltronCommand passes args cleanly to node --check worker.js'
`$timeoutRes = Invoke-UltronCommand -FilePath 'node' -Arguments @('-e', 'setTimeout(() => {}, 5000)') -WorkingDirectory '$escapedRoot' -TimeoutSeconds 1
Assert-Auto (`$timeoutRes.TimedOut -eq `$true -and `$timeoutRes.ExitCode -eq 124) 'Invoke-UltronCommand enforces command timeout cleanly'
"@

if ($script:FailedTests.Count -gt 0) {
    $header = "FAILURES ({0}/{1}):" -f $script:FailedTests.Count, $script:TotalTests
    [Console]::WriteLine($header + "`n - " + ($script:FailedTests -join "`n - "))
    exit 1
}
Write-Output 'autopilot tests: PowerShell 5.1 parsing, phase selection, prompt boundaries, isolated checkpoint immutability, safety scan, and persistent state passed'

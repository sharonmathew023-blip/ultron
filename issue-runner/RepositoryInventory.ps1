# Read-only, bounded repository inventory for Windows PowerShell 5.1.
function Get-UltronRepositoryInventory {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Root, [int]$MaxDepth = 5, [int]$MaxFiles = 2000, [int]$MaxOutputBytes = 65536)
    if ($MaxDepth -lt 0 -or $MaxFiles -lt 1 -or $MaxOutputBytes -lt 512) { throw 'Inventory limits are invalid.' }
    $base = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
    if (!(Test-Path -LiteralPath $base -PathType Container)) { throw 'Inventory root is unavailable.' }
    $rootItem = Get-Item -LiteralPath $base -Force -ErrorAction Stop
    if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Inventory root cannot be a reparse point.' }
    $skipDirs = @('.git','node_modules','vendor','dist','build','coverage','target','out','.next','.cache','bin','obj')
    $skipFiles = @('.env','.env.local','.env.production','.npmrc','.pypirc','id_rsa','id_ed25519','credentials','secrets.json')
    $binaryExt = @('.png','.jpg','.jpeg','.gif','.webp','.ico','.pdf','.zip','.gz','.exe','.dll','.so','.woff','.woff2','.mp3','.mp4','.db','.sqlite')
    $files = New-Object 'System.Collections.Generic.List[object]'; $topFiles = New-Object 'System.Collections.Generic.List[string]'; $topDirs = New-Object 'System.Collections.Generic.List[string]'; $tests = New-Object 'System.Collections.Generic.List[string]'; $entries = New-Object 'System.Collections.Generic.List[string]'; $refs = New-Object 'System.Collections.Generic.List[string]'; $counts = @{}; $skipped = 0; $limited = $false
    $stack = New-Object 'System.Collections.Generic.Stack[object]'; $stack.Push([pscustomobject]@{Path=$base; Relative=''; Depth=0})
    while ($stack.Count -gt 0 -and $files.Count -lt $MaxFiles) {
        $node = $stack.Pop()
        try { $children = [IO.Directory]::GetFileSystemEntries($node.Path) } catch { $skipped++; continue }
        foreach ($child in $children) {
            if ($files.Count -ge $MaxFiles) { $limited=$true; break }
            $name = [IO.Path]::GetFileName($child); $rel = if ($node.Relative) { $node.Relative + '/' + $name } else { $name }
            try { $item = Get-Item -LiteralPath $child -Force -ErrorAction Stop } catch { $skipped++; continue }
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $skipped++; continue }
            $full = [IO.Path]::GetFullPath($child); $prefix = $base + [IO.Path]::DirectorySeparatorChar
            if (!$full.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) { $skipped++; continue }
            if ($item.PSIsContainer) {
                if ($name -match '(?i)(secret|credential|token|private.?key)' -or $name -match '^\.env($|\.)' -or $skipDirs -contains $name.ToLowerInvariant()) { $skipped++; continue }
                if ($node.Depth -eq 0) { $topDirs.Add($name) }
                if ($node.Depth -lt $MaxDepth) { $stack.Push([pscustomobject]@{Path=$full; Relative=$rel; Depth=$node.Depth+1}) } else { $limited=$true }
                continue
            }
            $lower = $name.ToLowerInvariant(); $ext = [IO.Path]::GetExtension($name).ToLowerInvariant()
            if ($lower -match '^\.env($|\.)' -or $skipFiles -contains $lower -or $lower -match '(secret|credential|token|private.?key)' -or $binaryExt -contains $ext) { $skipped++; continue }
            if ($node.Depth -eq 0) { $topFiles.Add($name) }
            $entry = [pscustomobject]@{path=$rel; extension=$ext}
            $files.Add($entry); if (!$counts.ContainsKey($ext)) {$counts[$ext]=0}; $counts[$ext]++
            if ($rel -match '(?i)(^|/)(test|tests|__tests__)(/|$)|\.(test|spec)\.[^.]+$') {$tests.Add($rel)}
            if ($rel -match '^(index\.html|worker\.js|src/(main|index)\.[^/]+|app\.(js|ts|py))$') {$entries.Add($rel)}
            if ($lower -in @('readme.md','readme.txt','ci.yml','ci.yaml') -or $rel -match '(?i)^\.github/workflows/.*\.ya?ml$') {
                if ($item.Length -gt 1048576) { $skipped++; continue }
                try { $content=[IO.File]::ReadAllText($full); $lineNumber=0; foreach($line in ($content -split "`r?`n")) { $lineNumber++; if ($line -match '(?i)test|npm run|node .*test|pytest|jest|vitest|powershell') { $refs.Add(($rel + ':' + $lineNumber)) } } } catch { $skipped++ }
            }
        }
    }
    if ($stack.Count -gt 0) {$limited=$true}
    $result=[ordered]@{version=1;root='.';topLevel=[ordered]@{files=@($topFiles.ToArray());directories=@($topDirs.ToArray())};tree=@($files.ToArray());fileCountsByExtension=$counts;testFiles=@($tests.ToArray());entryPoints=@($entries.ToArray());readmeAndCiTestReferences=@($refs.ToArray());skippedEntries=$skipped;truncated=$limited}
    $json=ConvertTo-Json -InputObject $result -Depth 8 -Compress
    while ([Text.Encoding]::UTF8.GetByteCount($json) -gt $MaxOutputBytes -and ($result.tree.Count -gt 0 -or $result.readmeAndCiTestReferences.Count -gt 0 -or $result.topLevel.files.Count -gt 0 -or $result.topLevel.directories.Count -gt 0)) {
        if ($result.tree.Count -gt 0) { $result.tree=@($result.tree | Select-Object -First ($result.tree.Count-1)) }
        elseif ($result.readmeAndCiTestReferences.Count -gt 0) { $result.readmeAndCiTestReferences=@($result.readmeAndCiTestReferences | Select-Object -First ($result.readmeAndCiTestReferences.Count-1)) }
        elseif ($result.topLevel.files.Count -gt 0) { $result.topLevel.files=@($result.topLevel.files | Select-Object -First ($result.topLevel.files.Count-1)) }
        else { $result.topLevel.directories=@($result.topLevel.directories | Select-Object -First ($result.topLevel.directories.Count-1)) }
        $result.truncated=$true
        $json=ConvertTo-Json -InputObject $result -Depth 8 -Compress
    }
    if ([Text.Encoding]::UTF8.GetByteCount($json) -gt $MaxOutputBytes) { throw 'Inventory metadata exceeds output-size limit.' }
    return $json
}

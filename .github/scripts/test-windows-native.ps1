$ErrorActionPreference = 'Stop'

if ($env:GITHUB_ACTIONS -ne 'true') {
    throw 'This disposable-account fixture is for GitHub-hosted Windows CI only.'
}

$workspace = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$nodeExecutable = (Get-Command node.exe).Source
$goExecutable = (Get-Command go.exe).Source
$gitExecutable = (Get-Command git.exe).Source
$gitDirectory = Split-Path (Split-Path $gitExecutable -Parent) -Parent
$accountName = 'sh-ci-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$testRoot = Join-Path $env:RUNNER_TEMP $accountName
$nodeDirectory = Join-Path $testRoot 'tools/node'
$copiedGitDirectory = Join-Path $testRoot 'tools/git'
$commandFile = Join-Path $testRoot 'run-native-tests.ps1'
$outputFile = Join-Path $testRoot 'output.log'
$errorFile = Join-Path $testRoot 'error.log'
$password = ConvertTo-SecureString ([Guid]::NewGuid().ToString('N') + 'aA!7') -AsPlainText -Force
$accountCreated = $false

function Quote-PowerShellString([string] $value) {
    return "'" + $value.Replace("'", "''") + "'"
}

try {
    New-LocalUser -Name $accountName -Password $password -AccountNeverExpires -PasswordNeverExpires | Out-Null
    $accountCreated = $true
    $usersGroup = Get-LocalGroup -SID 'S-1-5-32-545'
    Add-LocalGroupMember -Group $usersGroup -Member $accountName
    New-Item -ItemType Directory -Force -Path $nodeDirectory, $copiedGitDirectory | Out-Null

    # Sandboxed tests must not need WRITE_DAC on the runner's shared tool installations.
    Copy-Item -Path (Join-Path (Split-Path $nodeExecutable -Parent) '*') -Destination $nodeDirectory -Recurse -Force
    # Copy only the Git runtime directories. Root-level launchers, installer
    # metadata and license files on the hosted image cannot have their owner
    # changed, and none of them are needed by git.exe or sh.exe.
    foreach ($directoryName in @('cmd', 'etc', 'mingw64', 'usr')) {
        $sourceDirectory = Join-Path $gitDirectory $directoryName
        $destinationDirectory = Join-Path $copiedGitDirectory $directoryName
        & robocopy.exe $sourceDirectory $destinationDirectory /E /COPY:DAT /XJ /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -gt 7) { throw "Could not copy the disposable Git runtime directory: $directoryName." }
    }
    $commands = @(
        '$ErrorActionPreference = ''Stop''',
        'Get-ChildItem Env: | Where-Object Name -Match ''TOKEN|SECRET|PASSWORD|API_KEY'' | Remove-Item',
        '$env:USERPROFILE = [Environment]::GetFolderPath(''UserProfile'')',
        '$env:HOME = $env:USERPROFILE',
        '$env:APPDATA = [Environment]::GetFolderPath(''ApplicationData'')',
        '$env:LOCALAPPDATA = [Environment]::GetFolderPath(''LocalApplicationData'')',
        ('$env:TEMP = ' + (Quote-PowerShellString (Join-Path $testRoot 'temp'))),
        '$env:TMP = $env:TEMP',
        'New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null',
        ('$env:PATH = ' + (Quote-PowerShellString ($nodeDirectory + ';' + (Join-Path $copiedGitDirectory 'cmd') + ';')) + ' + $env:PATH'),
        ('$env:GOCACHE = ' + (Quote-PowerShellString (Join-Path $testRoot 'go-cache'))),
        ('$env:GOMODCACHE = ' + (Quote-PowerShellString (Join-Path $testRoot 'go-modules'))),
        ('Set-Location ' + (Quote-PowerShellString (Join-Path $workspace 'apps/stackharbor-desktop/native/windows-helper'))),
        ('& ' + (Quote-PowerShellString $goExecutable) + ' test ./...'),
        'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
        ('Set-Location ' + (Quote-PowerShellString $workspace)),
        ('& ' + (Quote-PowerShellString (Join-Path $nodeDirectory 'npm.cmd')) + ' run test:platform'),
        'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
        ('& ' + (Quote-PowerShellString (Join-Path $nodeDirectory 'npm.cmd')) + ' run test:isolation'),
        'exit $LASTEXITCODE'
    )
    & icacls.exe $testRoot /inheritance:r /grant:r "${accountName}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /T /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not set the disposable fixture ACL.' }
    # The disposable account owns the fixture root; copied tool files only
    # need the explicit ACL above and must retain the hosted-image owner.
    & icacls.exe $testRoot /setowner $accountName /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not set the disposable fixture root owner.' }
    # Create the child-user script after the fixture ACL is in place so it
    # inherits the disposable account's read permission rather than the
    # hosted runner's temporary-directory ACL.
    [IO.File]::WriteAllText($commandFile, ($commands -join "`r`n"), [Text.Encoding]::Unicode)
    & icacls.exe $commandFile /grant:r "${accountName}:R" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the disposable user access to the test script.' }

    $credential = [PSCredential]::new(".\$accountName", $password)
    $process = Start-Process powershell.exe -ArgumentList '-NoLogo', '-NoProfile', '-NonInteractive', '-File', $commandFile `
        -Credential $credential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden `
        -RedirectStandardOutput $outputFile -RedirectStandardError $errorFile
    if (Test-Path $outputFile) { Get-Content $outputFile }
    if (Test-Path $errorFile) { Get-Content $errorFile }
    if ($process.ExitCode -ne 0) { throw 'Non-elevated native Windows security tests failed.' }
} finally {
    Remove-Item $commandFile -Force -ErrorAction SilentlyContinue
    if ($accountCreated) { Remove-LocalUser -Name $accountName -ErrorAction SilentlyContinue }
}

[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Installer
)

$ErrorActionPreference = 'Stop'
$setup = Get-Item -LiteralPath $Installer
if ($setup.PSIsContainer -or $setup.Extension -ine '.exe') {
    throw 'Pass the Windows Metis setup executable.'
}
$target = & node -p "process.platform + '-' + process.arch"
if ($LASTEXITCODE -ne 0 -or $target -ne 'win32-x64') {
    throw 'Use a Windows x64 Node runtime for the installer checks.'
}

$process = Start-Process -FilePath $setup.FullName -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait -PassThru
if ($process.ExitCode -ne 0) {
    throw "Metis Setup exited with $($process.ExitCode)."
}

$previousApp = $env:METIS_PACKAGED_APP
$previousInstaller = $env:METIS_TEST_INSTALLER
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $env:METIS_PACKAGED_APP = Join-Path $env:LOCALAPPDATA 'Programs\Metis\Metis.exe'
    $env:METIS_TEST_INSTALLER = $setup.FullName
    & node --test desktop/window.test.mjs
    if ($LASTEXITCODE -ne 0) {
        throw "The installed desktop tests exited with $LASTEXITCODE."
    }
} finally {
    $env:METIS_PACKAGED_APP = $previousApp
    $env:METIS_TEST_INSTALLER = $previousInstaller
    Pop-Location
}

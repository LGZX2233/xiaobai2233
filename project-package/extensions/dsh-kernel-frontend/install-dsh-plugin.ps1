[CmdletBinding()]
param(
    [string]$DshCommand,
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Profile = 'desktop',
    [switch]$PrepareOnly
)

$ErrorActionPreference = 'Stop'
$bundle = $PSScriptRoot
$repoRoot = [IO.Path]::GetFullPath((Join-Path $bundle '../../..'))
$kernel = Join-Path $repoRoot 'project-package/kernel'
$sharedCatalog = Join-Path $repoRoot 'project-package/extensions/hannes-workbench/client/catalog.json'
$bundleManifest = Join-Path $repoRoot 'xiaobai-bundle.json'
$isCheckout = Test-Path (Join-Path $kernel 'pyproject.toml') -PathType Leaf
$isReleaseBundle = Test-Path $bundleManifest -PathType Leaf
if ((!$isCheckout -and !$isReleaseBundle) -or
    !(Test-Path $sharedCatalog -PathType Leaf)) {
    throw 'Run this installer from a complete xiaobai checkout or unpacked release bundle containing the Hannes shared client.'
}

$dshHome = if ($env:DSH_HOME) { [IO.Path]::GetFullPath($env:DSH_HOME) } else { Join-Path $HOME '.dsh' }
$profileDir = Join-Path $dshHome "profiles/$Profile"
$profileManifest = Join-Path $profileDir 'package.json'
$package = '@project-kernel/dsh-kernel-frontend'
$dataRoot = Join-Path $dshHome 'xiaobai-data'
$runtime = Join-Path $dataRoot 'runtime'
$runtimePython = Join-Path $runtime 'Scripts/python.exe'
$checkoutPython = Join-Path $repoRoot '.venv/Scripts/python.exe'
$probe = 'import sys; assert sys.version_info >= (3, 12); import mcp, project_kernel.interfaces.headless.mcp'

function Test-KernelPython([string]$Executable) {
    if (![IO.Path]::IsPathRooted($Executable) -or !(Test-Path -LiteralPath $Executable -PathType Leaf)) { return $false }
    try {
        & $Executable -B -c $probe 2>$null | Out-Null
        return $LASTEXITCODE -eq 0
    } catch { return $false }
}

function Resolve-DshCommand {
    param([switch]$Optional)
    if ($DshCommand) { return (Get-Command $DshCommand -CommandType Application -ErrorAction Stop).Source }

    $registeredCommands = @(
        Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation } |
            ForEach-Object { Join-Path $_.InstallLocation 'resources/runtime/cli/bin/dsh.cmd' }
    )
    $registeredCommands += Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'
    $startMenuLinks = @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('CommonPrograms')) |
        Where-Object { $_ } | ForEach-Object { Join-Path $_ 'DeepSeek Harness.lnk' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
    if ($startMenuLinks) {
        $shell = New-Object -ComObject WScript.Shell
        foreach ($link in $startMenuLinks) {
            $target = $shell.CreateShortcut($link).TargetPath
            if ($target -and (Split-Path -Leaf $target) -eq 'DeepSeek Harness.exe' -and
                (Test-Path -LiteralPath $target -PathType Leaf)) {
                $registeredCommands += Join-Path (Split-Path -Parent $target) 'resources/runtime/cli/bin/dsh.cmd'
            }
        }
    }
    $command = $registeredCommands | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if ($command) { return $command }
    $command = Get-Command dsh -All -CommandType Application -ErrorAction SilentlyContinue |
        Where-Object { $Profile -ne 'desktop' -or $_.Source -match '[/\\]resources[/\\]runtime[/\\]cli[/\\]bin[/\\]dsh\.cmd$' } |
        Select-Object -First 1
    if ($command) { return $command.Source }
    if (!$Optional) {
        throw 'Could not find the installed DSH CLI. Supply -DshCommand with the full path to resources/runtime/cli/bin/dsh.cmd.'
    }
}

function Get-ProfilePackage {
    if (!(Test-Path -LiteralPath $profileManifest -PathType Leaf)) { return $null }
    $manifest = Get-Content -LiteralPath $profileManifest -Raw | ConvertFrom-Json
    $spec = $manifest.dependencies.$package
    if (!$spec) { return $null }
    $source = if ($spec.StartsWith('link:')) {
        $path = $spec.Substring('link:'.Length)
        if (!$path -or $path -eq '~') { throw 'DSH recorded an invalid local xiaobai link.' }
        if ($path.StartsWith('~/') -or $path.StartsWith('~\')) { $path = Join-Path $HOME $path.Substring(2) }
        if (![IO.Path]::IsPathRooted($path)) { $path = Join-Path $profileDir $path }
        [IO.Path]::GetFullPath($path)
    }
    return [pscustomobject]@{
        Source = $source
        Activations = @($manifest.dsh.profile.bundles | Where-Object { $_ -eq $package }).Count
    }
}

$cli = Resolve-DshCommand -Optional:$PrepareOnly
if (!$PrepareOnly) {
    if ($Profile -eq 'desktop' -and !(Test-Path -LiteralPath $profileManifest -PathType Leaf)) {
        throw 'Open DeepSeek Harness Desktop once to initialize the desktop profile and then fully quit it.'
    }
    $installed = Get-ProfilePackage
    if ($installed -and $installed.Source -ne $bundle) {
        throw 'This profile already has xiaobai from another source. Resolve the existing installation in the DSH plugin manager before changing its source.'
    }
    if ($installed -and $installed.Activations -ne 1) {
        throw 'This profile has a xiaobai installation without exactly one activation. Review it in the DSH plugin manager.'
    }
}

if ($env:XIAOBAI_DSH_PYTHON) {
    if (!(Test-KernelPython $env:XIAOBAI_DSH_PYTHON)) {
        throw 'XIAOBAI_DSH_PYTHON must name an absolute Python 3.12+ interpreter that imports project-kernel[mcp].'
    }
} elseif (!(Test-KernelPython $runtimePython) -and !(Test-KernelPython $checkoutPython)) {
    if (!(Test-Path -LiteralPath $runtimePython -PathType Leaf)) {
        $launcher = Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue
        $python = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue
        $pythonVersion = 'import sys; assert sys.version_info >= (3, 12)'
        $bundledPython = if ($cli) {
            [IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $cli) '../../primary-runtime/dependencies/python/python.exe'))
        }
        if ($bundledPython -and (Test-Path -LiteralPath $bundledPython -PathType Leaf)) {
            & $bundledPython -B -m venv $runtime
        } elseif ($launcher) {
            & $launcher.Source -3 -B -c $pythonVersion
            if ($LASTEXITCODE -ne 0) { throw 'Install Python 3.12 or later to prepare xiaobai.' }
            & $launcher.Source -3 -B -m venv $runtime
        } elseif ($python) {
            & $python.Source -B -c $pythonVersion
            if ($LASTEXITCODE -ne 0) { throw 'Install Python 3.12 or later to prepare xiaobai.' }
            & $python.Source -B -m venv $runtime
        } else { throw 'Install Python 3.12 or later to prepare xiaobai.' }
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the xiaobai Python environment.' }
    }
    $previousBytecode = $env:PYTHONDONTWRITEBYTECODE
    try {
        $env:PYTHONDONTWRITEBYTECODE = '1'
        if ($isCheckout) {
            & $runtimePython -B -m pip install --no-compile --editable "$kernel[mcp]"
        } else {
            $bundleMeta = Get-Content -LiteralPath $bundleManifest -Raw | ConvertFrom-Json
            $wheelName = [string]$bundleMeta.wheel
            $expectedSha = ([string]$bundleMeta.wheel_sha256).ToLowerInvariant()
            if (!$wheelName -or $wheelName.Contains('..') -or $wheelName.Contains('/') -or $wheelName.Contains('\') -or !$expectedSha) {
                throw 'Invalid xiaobai-bundle.json wheel metadata.'
            }
            $wheelPath = Join-Path $repoRoot $wheelName
            if (!(Test-Path -LiteralPath $wheelPath -PathType Leaf)) {
                throw "Missing release wheel: $wheelName"
            }
            $actualSha = (Get-FileHash -LiteralPath $wheelPath -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($actualSha -ne $expectedSha) {
                throw "Release wheel SHA-256 mismatch for $wheelName"
            }
            & $runtimePython -B -m pip install --no-compile "$wheelPath[mcp]"
        }
        if ($LASTEXITCODE -ne 0 -or !(Test-KernelPython $runtimePython)) {
            throw 'Could not prepare project-kernel[mcp] in the xiaobai Python environment.'
        }
    } finally {
        $env:PYTHONDONTWRITEBYTECODE = $previousBytecode
    }
}

$spec = 'link:' + $bundle.Replace('\', '/')
if ($PrepareOnly) {
    Write-Output "Python ready. Use this local source in DSH Settings > Plugins > Add plugin: $spec"
    return
}

if (!$installed -or !(Test-Path (Join-Path $profileDir "node_modules/$package/package.json") -PathType Leaf)) {
    & $cli plugin --profile $Profile add $spec
    if ($LASTEXITCODE -ne 0) { throw "DSH could not add the local xiaobai bundle to profile '$Profile'." }
}
$installed = Get-ProfilePackage
if (!$installed -or $installed.Source -ne $bundle -or $installed.Activations -ne 1 -or
    !(Test-Path (Join-Path $profileDir "node_modules/$package/package.json") -PathType Leaf)) {
    throw 'DSH did not record and activate the expected xiaobai link exactly once.'
}
Write-Output "xiaobai is enabled in DSH profile '$Profile'. Project data: $dataRoot"

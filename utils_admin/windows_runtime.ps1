# Windows PowerShell 5.1 reads this file as UTF-8 with BOM.
param([switch]$SetupOnly)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$env:PYTHONUTF8 = '1'
$env:PYTHONNOUSERSITE = '1'
$env:PYTHONPATH = $root
$env:PYTHONHOME = $null
$embedded = Join-Path $root 'runtime\python\python.exe'
$managed = Join-Path $root 'runtime\venv\Scripts\python.exe'
$mirror = 'https://pypi.tuna.tsinghua.edu.cn/simple'

function Test-Python([string]$exe, [string[]]$options) {
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { return $false }
    try {
        # In Windows PowerShell 5.1 a redirected warning on stderr (e.g. no
        # ffmpeg) would otherwise terminate this function before the exit check.
        $ErrorActionPreference = 'Continue'
        & $exe @options *> $null
        return ($LASTEXITCODE -eq 0)
    } catch { return $false }
}

function Test-Version([string]$exe) {
    return Test-Python $exe @('-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)')
}

function Test-Ready([string]$exe) {
    return Test-Python $exe @('utils_admin\check_runtime.py')
}

function Install-Dependencies([string]$exe) {
    Write-Host '[EchoCore] 正在安装启动所需组件，首次安装可能需要几分钟，请勿关闭窗口。'
    foreach ($source in @('https://pypi.org/simple', $mirror)) {
        & $exe -m pip install --disable-pip-version-check --no-warn-script-location --retries 1 --timeout 20 -q -r requirements.txt -i $source | Out-Host
        if ($LASTEXITCODE -eq 0) { return (Test-Ready $exe) }
        if ($source -ne $mirror) { Write-Host '[EchoCore] 正在切换到国内镜像重试...' }
    }
    return $false
}

function Find-LocalPython {
    foreach ($exe in @($embedded, (Join-Path $root '.venv\Scripts\python.exe'), $managed)) {
        if (!(Test-Version $exe)) { continue }
        if ((Test-Python $exe @('-m','pip','--version')) -and
            ((Test-Ready $exe) -or (Install-Dependencies $exe))) { return $exe }
        Write-Host '[EchoCore] 原有环境不完整，正在尝试其他启动方式...'
    }
    foreach ($app in @(Get-Command python.exe -CommandType Application -All -ErrorAction SilentlyContinue)) {
        $exe = $app.Source
        if ($exe -like '*\WindowsApps\*' -or !(Test-Version $exe)) { continue }
        if (Test-Ready $exe) { return $exe }
        # Never install into the user's global Python.
        Write-Host '[EchoCore] 正在用本机 Python 创建插件专用环境...'
        & $exe -m venv 'runtime\venv' | Out-Host
        if ($LASTEXITCODE -eq 0 -and (Install-Dependencies $managed)) { return $managed }
    }
    return $null
}

function Get-VerifiedArchive($urls, $path, $hash) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    foreach ($url in $urls) {
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $path -TimeoutSec 90
            $sha = [Security.Cryptography.SHA256]::Create()
            try { $digest = $sha.ComputeHash([IO.File]::ReadAllBytes($path)) }
            finally { $sha.Dispose() }
            if ([BitConverter]::ToString($digest).Replace('-', '') -eq $hash) { return }
            Write-Host '[EchoCore] 文件校验失败，已拒绝使用。'
        } catch { Write-Host "[EchoCore] 无法下载 $url  $($_.Exception.Message)" }
    }
    throw '下载失败，请检查网络后重新双击启动。'
}

function Install-Embedded {
    if ((Test-Version $embedded) -and (Test-Python $embedded @('-m','pip','--version')) -and (Test-Ready $embedded)) { return }
    Write-Host '[EchoCore] 正在准备独立 Python 运行环境，请勿关闭窗口。'
    $runtime = Join-Path $root 'runtime'
    $dir = Split-Path -Parent $embedded
    $stage = Join-Path $runtime ('setup-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($stage)
    $pythonZip = Join-Path $stage 'python.zip'
    $pipZip = Join-Path $stage 'pip.zip'
    $pythonPath = '3.10.11/python-3.10.11-embed-amd64.zip'
    $pipPath = 'packages/44/3c/d717024885424591d5376220b5e836c2d5293ce2011523c9de23ff7bf068/pip-25.3-py3-none-any.whl'
    try {
        Get-VerifiedArchive @("https://www.python.org/ftp/python/$pythonPath", "https://mirrors.huaweicloud.com/python/$pythonPath") $pythonZip '608619F8619075629C9C69F361352A0DA6ED7E62F83A0E19C63E0EA32EB7629D'
        Get-VerifiedArchive @("https://files.pythonhosted.org/$pipPath", "https://pypi.tuna.tsinghua.edu.cn/$pipPath") $pipZip '9655943313a94722b7774661c21049070f6bbb0a1516bf02f7c8d5d9201514cd'
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($pythonZip, (Join-Path $stage 'python'))
        [IO.Compression.ZipFile]::ExtractToDirectory($pipZip, (Join-Path $stage 'python\Lib\site-packages'))
        # The embedded interpreter ignores PYTHONPATH when a ._pth file exists.
        @('python310.zip', '.', '..\..', 'Lib\site-packages', 'import site') |
            Set-Content -LiteralPath (Join-Path $stage 'python\python310._pth') -Encoding ASCII
        if (Test-Path -LiteralPath $dir) {
            $backup = 'python-old-' + [guid]::NewGuid().ToString('N')
            Rename-Item -LiteralPath $dir -NewName $backup
            Write-Host "[EchoCore] 已将原环境保留在 runtime\$backup"
        }
        [IO.Directory]::Move((Join-Path $stage 'python'), $dir)
    } finally {
        foreach ($archive in @($pythonZip,$pipZip)) { [IO.File]::Delete($archive) }
        if ([IO.Directory]::GetFileSystemEntries($stage).Length -eq 0) { [IO.Directory]::Delete($stage) }
    }
    if (!(Install-Dependencies $embedded)) {
        throw '组件安装或检查失败。请检查网络后再次双击 start.bat，仍失败请截图反馈。'
    }
}

try {
    $python = $null
    if (!$SetupOnly) { $python = Find-LocalPython }
    if (!$python) {
        Install-Embedded
        $python = $embedded
    }
    if ($SetupOnly) {
        Write-Host '[EchoCore] 环境已就绪，请双击 start.bat。'
        exit 0
    }
    Write-Host "[EchoCore] 正在启动，请保留此窗口。使用 $python"
    & $python manager.py --open-admin
    exit $LASTEXITCODE
} catch {
    Write-Host "[EchoCore] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

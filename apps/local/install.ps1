# Installs agentlab-local on Windows, then hands it the hub's command to do the rest, with no questions:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/local-v0.2.0/apps/local/install.ps1))) -Hub <address> -Agent <name> -Code <code>
# It downloads the binary from the release of its own tag ($tag), checks it against the release's SHA256SUMS, and puts it
# in %LOCALAPPDATA%\Programs\agentlab-local, on your PATH. When gh (GitHub CLI 2.55+) is installed it also checks the
# release's build provenance attestation and refuses a file that fails it; without gh it says so and installs on the
# checksum. AGENTLAB_LOCAL_BASE (a release's download folder), AGENTLAB_LOCAL_DIR (where it goes) and AGENTLAB_LOCAL_GH
# (the gh to use) change those. Errors are thrown, never `exit`: under iex that would close the window.
param([string]$Hub = '', [string]$Agent = '', [string]$Code = '')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repo = 'Radwan-Albahrani/agentlab'
$tag = 'local-v0.2.0'
$asset = 'agentlab-local-windows-x64.exe'
$base = $env:AGENTLAB_LOCAL_BASE
$dir = $env:AGENTLAB_LOCAL_DIR
if (-not $dir) { $dir = Join-Path $env:LOCALAPPDATA 'Programs\agentlab-local' }
if (-not $base) { $base = "https://github.com/$repo/releases/download/$tag" }
$gh = $env:AGENTLAB_LOCAL_GH
if (-not $gh) { $gh = 'gh' }

# gh's exit code and everything it printed; its stderr must not become an error under Stop
function Invoke-Gh([string[]]$ghArgs) {
  $ErrorActionPreference = 'Continue'
  $out = & $gh @ghArgs 2>&1 | Out-String
  @{ Code = $LASTEXITCODE; Out = $out }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $sums = Join-Path $tmp 'SHA256SUMS'
  $download = Join-Path $tmp $asset
  Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile $sums
  Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile $download
  $want = Get-Content $sums | ForEach-Object {
    $parts = $_ -split '\s+'
    if ($parts.Count -ge 2 -and $parts[1] -eq $asset) { $parts[0] }
  } | Select-Object -First 1
  if (-not $want) { throw "agentlab-local: SHA256SUMS lists no $asset" }
  $got = (Get-FileHash -Algorithm SHA256 -Path $download).Hash.ToLowerInvariant()
  if ($got -ne $want.ToLowerInvariant()) {
    throw "agentlab-local: the download's checksum doesn't match SHA256SUMS: not installing it"
  }

  # the build provenance: GitHub's attestation that this release workflow built this exact file. Checked with gh when it
  # can (no sign-in needed: the release carries the attestation); without a gh that can, the checksum is all there is
  if (-not (Get-Command $gh -ErrorAction SilentlyContinue)) {
    Write-Warning 'agentlab-local: no gh (GitHub CLI) found: installing on the checksum alone. With gh 2.55 or newer it also checks the build provenance.'
  } elseif ((Invoke-Gh @('attestation', 'verify', '--help')).Out -notmatch 'signer-workflow') {
    Write-Warning 'agentlab-local: this gh is too old to check build provenance (needs 2.55 or newer): installing on the checksum alone.'
  } else {
    $bundle = Join-Path $tmp 'attestations.jsonl'
    Invoke-WebRequest -UseBasicParsing -Uri "$base/attestations.jsonl" -OutFile $bundle
    $verify = Invoke-Gh @('attestation', 'verify', $download, '--repo', $repo, '--bundle', $bundle, '--signer-workflow', "$repo/.github/workflows/local-release.yml")
    if ($verify.Code -ne 0) {
      throw "agentlab-local: the download's build provenance doesn't verify: not installing it`n$($verify.Out)"
    }
    Write-Host "Verified the build provenance of $asset"
  }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $bin = Join-Path $dir 'agentlab-local.exe'
  # an older one that is running holds its file: stopped first, so the new one starts in its place
  if (Test-Path $bin) { try { & $bin stop | Out-Null } catch { } }
  Move-Item -Force -Path $download -Destination $bin
  # PowerShell on Linux or macOS (the tests) runs a file only when it is executable
  if ([Environment]::OSVersion.Platform -ne 'Win32NT') { & chmod +x $bin }
} finally {
  Remove-Item -Recurse -Force -Path $tmp -ErrorAction SilentlyContinue
}
Write-Host "Installed agentlab-local in $dir"

if ([Environment]::OSVersion.Platform -eq 'Win32NT') {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $dir)) {
    [Environment]::SetEnvironmentVariable('Path', (@($userPath, $dir) | Where-Object { $_ }) -join ';', 'User')
    Write-Host "Added $dir to your PATH; new windows find agentlab-local there."
  }
  if (-not (($env:Path -split ';') -contains $dir)) { $env:Path = "$env:Path;$dir" }
}

# it pairs, fetches its tunnel and starts in the background
$setup = @()
if ($Hub) { $setup += @('--hub', $Hub) }
if ($Agent) { $setup += @('--agent', $Agent) }
if ($Code) { $setup += @('--code', $Code) }
& $bin @setup
if ($LASTEXITCODE -ne 0) { throw "agentlab-local stopped with exit code $LASTEXITCODE" }

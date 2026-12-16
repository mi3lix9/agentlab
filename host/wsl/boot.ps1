# agentlab on WSL, the \agentlab\agentlab-boot task (at Windows startup): attach the disks in $Vhds, start the distro,
# mount $Mounts, then keep the distro up. Whenever WSL goes down (a crash, Windows killing it when RAM runs out, the
# watchdog's wsl --shutdown) it brings it all back, backing off to every 5 minutes while that keeps failing.
# The distro's own disk (its ext4.vhdx) is capped at $DiskSize bytes, [storage] budget + [wsl] disk_headroom (0: left
# alone): resizing needs the distro stopped, so it happens here, before each start and right after each compaction,
# when the disk's size differs. A cap below the disk file's bytes waits for a compaction; a failed resize is logged and
# the distro starts as it is.
# Weekly, or once agentctl asks (compact.request), it compacts that disk in the half hour from $CompactAt: fstrim,
# wsl --shutdown, wsl --manage --compact, then starts it all again. The task stays running throughout, so the watchdog
# sees a stopped distro and leaves it alone. Each compaction's result is one JSON line in compact.last.
# A fixed-size disk ($DiskFixed, [wsl] disk_type = "fixed", or a VHDX whose blocks are all allocated) is never resized
# or compacted: a resize would make it dynamic again or fail, and a compaction frees nothing.
# To keep WSL down on purpose (to compact or copy its disk), disable this task first, then stop it:
#   Disable-ScheduledTask -TaskPath '\agentlab\' -TaskName agentlab-boot (the watchdog leaves a disabled one alone)
# Log: boot.log in $Dir; boot.up there holds the time the distro's keepalive last started (gone while it is down).
$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = 1
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
New-Item -ItemType Directory -Force $Dir | Out-Null
$log = Join-Path $Dir 'boot.log'
$up = Join-Path $Dir 'boot.up'
$compactAsked = Join-Path $Dir 'compact.request'
$compactLast = Join-Path $Dir 'compact.last'
function Log($msg) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) { Move-Item $log "$log.old" -Force }
    "{0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $msg | Add-Content $log
}

# The distro's own disk, from WSL's registration of it ('' when it isn't found).
function Get-DistroDisk {
    $key = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue |
        Get-ItemProperty | Where-Object { $_.DistributionName -eq $Distro } | Select-Object -First 1
    if (-not $key) { return '' }
    $file = if ($key.VhdFileName) { $key.VhdFileName } else { 'ext4.vhdx' }
    return Join-Path ($key.BasePath -replace '^\\\\\?\\', '') $file
}

# A VHDX's virtual size in bytes and whether it is fixed (its blocks all allocated), from its metadata region (Get-VHD
# needs Hyper-V); Size 0 when it isn't a VHDX.
function Get-VhdxInfo($path) {
    $info = @{ Size = [uint64]0; Fixed = $false }
    $f = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite')
    try {
        $r = New-Object IO.BinaryReader($f)
        $f.Position = 192KB
        if ([Text.Encoding]::ASCII.GetString($r.ReadBytes(4)) -ne 'regi') { return $info }
        $null = $r.ReadUInt32(); $n = $r.ReadUInt32(); $null = $r.ReadUInt32()
        $base = 0
        for ($i = 0; $i -lt $n; $i++) {
            $id = New-Object Guid (, $r.ReadBytes(16)); $at = $r.ReadUInt64(); $null = $r.ReadUInt64()
            if ($id -eq [guid]'8B7CA206-4790-4B9A-B8FE-575F050F886E') { $base = $at }
        }
        if (-not $base) { return $info }
        $f.Position = $base
        if ([Text.Encoding]::ASCII.GetString($r.ReadBytes(8)) -ne 'metadata') { return $info }
        $null = $r.ReadUInt16(); $n = $r.ReadUInt16(); $f.Position = $base + 32
        $items = @{}
        for ($i = 0; $i -lt $n; $i++) {
            $id = New-Object Guid (, $r.ReadBytes(16)); $at = $r.ReadUInt32(); $null = $r.ReadUInt32(); $null = $r.ReadUInt64()
            $items["$id"] = $at
        }
        $sizeAt = $items['2fa54224-cd1b-4876-b211-5dbed83bf4b8'] # Virtual Disk Size
        if ($sizeAt) { $f.Position = $base + $sizeAt; $info.Size = $r.ReadUInt64() }
        $paramsAt = $items['caa16737-fa36-4d43-b3b6-33f0aa44e76b'] # File Parameters: block size, then flags
        if ($paramsAt) { $f.Position = $base + $paramsAt + 4; $info.Fixed = ($r.ReadUInt32() -band 1) -eq 1 }
        return $info
    }
    finally { $f.Close() }
}

# Whether the distro's disk is fixed-size: $DiskFixed, or its VHDX says so (read while the distro is stopped).
function Test-FixedDisk {
    if ($DiskFixed) { return $true }
    $vhdx = Get-DistroDisk
    if (-not $vhdx -or -not (Test-Path $vhdx)) { return $false }
    try { return (Get-VhdxInfo $vhdx).Fixed } catch { return $false }
}

# Cap the distro's disk at $DiskSize while it is stopped. agentctl never asks for less than what ext4 holds plus room
# (it writes 0 instead); here a cap below the bytes the disk's file takes on Windows is refused too, and so is any
# resize of a fixed disk.
function Set-DiskSize($fixed) {
    if (-not $DiskSize) { return }
    $vhdx = Get-DistroDisk
    if (-not $vhdx -or -not (Test-Path $vhdx)) { Log "disk size: no disk registered for $Distro"; return }
    try { $size = (Get-VhdxInfo $vhdx).Size } catch { Log "disk size: could not read ${vhdx}: $($_.Exception.Message)"; return }
    if (-not $size -or $size -eq $DiskSize) { return }
    if ($fixed) {
        Log ("disk size: {0} is a fixed {1:N0} GiB disk, left alone (the cap is {2:N0} GiB; a fixed disk changes size only by rebuilding it)" -f $vhdx, ($size / 1GB), ($DiskSize / 1GB))
        return
    }
    $file = (Get-Item $vhdx).Length
    if ($DiskSize -lt $size -and $DiskSize -lt $file) {
        Log ("disk size: not shrinking {0} to {1:N0} GiB: its file takes {2:N1} GiB; it waits for the next compaction (from {3})" -f $vhdx, ($DiskSize / 1GB), ($file / 1GB), $CompactAt)
        return
    }
    Log ("resizing {0} from {1:N0} GiB to {2:N0} GiB" -f $vhdx, ($size / 1GB), ($DiskSize / 1GB))
    $out = & $wsl --manage $Distro --resize "$([Math]::Floor($DiskSize / 1MB))MB" 2>&1 | Out-String
    if ($LASTEXITCODE -eq 0) { Log 'resized' }
    else { Log "FAIL: resizing failed (code $LASTEXITCODE), starting it as it is: $($out.Trim() -replace '\s+', ' ')" }
}

function Start-Distro {
    foreach ($vhd in $Vhds) {
        # a disk on another drive can take a moment to come online after boot
        for ($i = 0; -not (Test-Path $vhd) -and $i -lt 60; $i++) { Start-Sleep 2 }
        if (-not (Test-Path $vhd)) { Log "FAIL: $vhd not found after 120 s"; return $false }
        $out = & $wsl --mount --vhd $vhd --bare 2>&1 | Out-String
        if ($LASTEXITCODE -eq 0) { Log "attached $vhd" }
        elseif ($out -match 'ALREADY_ATTACHED|already') { Log "$vhd already attached" }
        else { Log "FAIL: attaching $vhd failed: $($out.Trim())"; return $false }
    }
    # Starting the distro boots systemd (Docker, agentlab's units); each of $Mounts is then mounted if it isn't yet.
    $check = 'for m; do findmnt -n $m >/dev/null || mount $m || { echo FAIL: $m is not mounted; exit 1; }; done; ' +
        'systemctl start docker; echo systemd $(systemctl is-system-running), docker $(systemctl is-active docker)'
    $out = & $wsl -d $Distro -u root --exec /bin/sh -c $check sh @Mounts 2>&1 | Out-String
    $ok = $LASTEXITCODE -eq 0
    Log "distro started: $($out.Trim() -replace '\s+', ' ')"
    return $ok
}

# Why the disk is compacted now ('' when it isn't): in the half hour from $CompactAt, at most once a day, when
# agentctl asked or the last try is a week old. Never a fixed disk: a request for one is dropped.
function Get-CompactDue($fixed) {
    $now = Get-Date
    $from = [datetime]::ParseExact($CompactAt, 'HH:mm', $null)
    if ($now -lt $from -or $now -ge $from.AddMinutes(30)) { return '' }
    if ($fixed) {
        if (Test-Path $compactAsked) {
            Log "compaction skipped, the disk is fixed: $("$(Get-Content $compactAsked -Raw)".Trim())"
            Remove-Item $compactAsked -Force -ErrorAction SilentlyContinue
        }
        return ''
    }
    $last = if (Test-Path $compactLast) { (Get-Item $compactLast).LastWriteTime } else { [datetime]::MinValue }
    if (($now - $last).TotalHours -lt 20) { return '' }
    if (Test-Path $compactAsked) { return "asked: $("$(Get-Content $compactAsked -Raw)".Trim())" }
    if (($now - $last).TotalDays -ge 7) { return 'weekly' }
    return ''
}

function Save-Compaction($ok, $why, $before, $after, $detail) {
    $at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $line = [ordered]@{ at = $at; ok = $ok; why = $why; before = $before; after = $after; detail = $detail } |
        ConvertTo-Json -Compress
    Set-Content $compactLast $line
    Remove-Item $compactAsked -Force -ErrorAction SilentlyContinue
    Log "compaction ($why): $(if ($ok) { 'done' } else { 'FAIL' }) $detail"
}

# Compact the distro's disk: fstrim inside, wsl --shutdown, wsl --manage --compact. Returns whether WSL was shut down
# for it; the loop then starts everything again.
function Compress-DistroDisk($why, $keepalive) {
    $vhdx = Get-DistroDisk
    if (-not $vhdx -or -not (Test-Path $vhdx)) { Save-Compaction $false $why 0 0 "no disk registered for $Distro"; return $false }
    $out = & $wsl -d $Distro -u root --exec /usr/sbin/fstrim -a 2>&1 | Out-String
    Log "compaction ($why): fstrim: $($out.Trim() -replace '\s+', ' ')"
    Log "compaction ($why): shutting WSL down"
    Remove-Item $up -Force -ErrorAction SilentlyContinue
    & $wsl --shutdown
    $keepalive.WaitForExit()
    $before = (Get-Item $vhdx).Length
    $out = & $wsl --manage $Distro --compact 2>&1 | Out-String
    $code = $LASTEXITCODE
    $ok = $code -eq 0
    $after = (Get-Item $vhdx).Length
    $detail = if ($ok) { "{0:N1} GiB -> {1:N1} GiB" -f ($before / 1GB), ($after / 1GB) } else { "code ${code}: $($out.Trim() -replace '\s+', ' ')" }
    Save-Compaction $ok $why $before $after $detail
    return $true
}

Log "=== boot task started for $Distro (Windows booted $((Get-CimInstance Win32_OperatingSystem).LastBootUpTime))"
$wait = 15
while ($true) {
    $started = Get-Date
    $fixed = Test-FixedDisk
    Set-DiskSize $fixed
    $compacted = $false
    if (Start-Distro) {
        Log 'keepalive started'
        Set-Content $up ((Get-Date).ToUniversalTime().ToString('o'))
        # WSL stops a distro once no wsl.exe client is attached; this one exits only when WSL goes down.
        $keepalive = Start-Process $wsl -ArgumentList @('-d', $Distro, '-u', 'root', '--exec', '/bin/sleep', 'infinity') `
            -WindowStyle Hidden -PassThru
        $null = $keepalive.Handle # so its exit code is kept
        while (-not $keepalive.WaitForExit(60000)) {
            $why = Get-CompactDue $fixed
            if ($why -and (Compress-DistroDisk $why $keepalive)) { $compacted = $true; break }
        }
        Remove-Item $up -Force -ErrorAction SilentlyContinue
        if ($compacted) { Log 'starting it again after the compaction'; $wait = 15; continue }
        Log "keepalive exited (code $($keepalive.ExitCode)): WSL went down"
    }
    # Back off while it keeps failing (up to 5 min); a run that lasted over 10 min starts again at 15 s.
    $wait = if (((Get-Date) - $started).TotalMinutes -gt 10) { 15 } else { [Math]::Min($wait * 2, 300) }
    Log "starting it again in $wait s"
    Start-Sleep $wait
}

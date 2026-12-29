#Requires -Version 5.1
<#
.SYNOPSIS
Assign the three running GameDock services to one local Windows job.
.DESCRIPTION
Pass the live Process objects returned by Start-Process -PassThru. The
aggregate limits are six logical CPUs' share of the host and 8 GiB of
committed memory. No monitor is installed. This job never kills its
members when the invoking shell closes. A stricter parent job still applies.
.EXAMPLE
& .\Limit-GameDock.ps1 -Processes @($poker, $guandan, $gateway)
.EXAMPLE
& .\Limit-GameDock.ps1 -Processes @($poker, $guandan, $gateway) -VerifyOnly
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateCount(3, 3)]
    [System.Diagnostics.Process[]] $Processes,
    [switch] $VerifyOnly,
    [ValidatePattern('\A[A-Za-z0-9_-]{1,48}\z')]
    [string] $Instance = 'Services'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or -not [Environment]::Is64BitProcess) {
    throw 'GameDock limits require 64-bit PowerShell on Windows.'
}

# Hold references to the original process handles throughout the operation.
# Never discover services by name or reopen an unverified numeric PID.
$remaining = @('pokerlab.exe', 'guandanlab.exe', 'gamedock.exe')
$handles = [IntPtr[]]::new(3)
$ids = [int[]]::new(3)
$privateBytes = [long]0
for ($i = 0; $i -lt $Processes.Count; $i++) {
    $item = $Processes[$i]
    if ($null -eq $item -or $item.MachineName -ne '.' -or $item.Id -le 4 -or
        $item.Id -eq $PID -or $ids -contains $item.Id -or $item.HasExited) {
        throw 'Expected three distinct, live, local GameDock processes.'
    }
    $handles[$i] = $item.Handle
    $ids[$i] = $item.Id
    $image = [IO.Path]::GetFileName($item.MainModule.FileName)
    if ($remaining -notcontains $image) {
        throw "Unexpected or duplicate service image '$image' for PID $($item.Id)."
    }
    $remaining = @($remaining | Where-Object { $_ -ne $image })
    $item.Refresh()
    $privateBytes += $item.PrivateMemorySize64
}
if (-not $VerifyOnly -and $privateBytes -ge 8GB) {
    throw 'Service memory already meets or exceeds the 8 GiB job budget.'
}

if (-not ('GameDock.Windows.Limits' -as [type])) {
    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace GameDock.Windows {
    public sealed class LimitReport {
        public string Name;
        public int[] ProcessIds;
        public uint ActiveProcesses, LogicalProcessors, CpuRate;
        public ulong MemoryLimitBytes;
        public bool Created, Verified, KillOnClose;
        public int Assigned;
        public double CpuPercent { get { return CpuRate / 100.0; } }
        public double CpuEquivalent { get { return CpuRate * LogicalProcessors / 10000.0; } }
    }

    public static class Limits {
        const uint JobMemory = 0x200, KillOnClose = 0x2000, EnableHardCap = 0x1 | 0x4;
        const uint QueryAccess = 0x4;
        const int AccountingInfo = 1, ExtendedInfo = 9, CpuInfo = 15;
        const int AlreadyExists = 183;
        const ulong Budget = 8UL << 30;
        [StructLayout(LayoutKind.Sequential)]
        struct Basic {
            public long PerProcessTime, PerJobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveLimit;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Extended {
            public Basic Basic;
            public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Cpu { public uint Flags, Rate; }
        [StructLayout(LayoutKind.Sequential)]
        struct Accounting {
            public long UserTime, KernelTime, PeriodUser, PeriodKernel;
            public uint PageFaults, Total, Active, Terminated;
        }
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll")]
        static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target,
            out IntPtr copy, uint access, bool inherit, uint options);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern uint GetActiveProcessorCount(ushort group);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool SetInformationJobObject(IntPtr job, int type, ref Extended data, int size);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool SetInformationJobObject(IntPtr job, int type, ref Cpu data, int size);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool QueryInformationJobObject(IntPtr job, int type, out Extended data, int size, IntPtr length);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool QueryInformationJobObject(IntPtr job, int type, out Cpu data, int size, IntPtr length);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool QueryInformationJobObject(IntPtr job, int type, out Accounting data, int size, IntPtr length);

        static void Check(bool ok, string operation) {
            if (ok) return;
            int error = Marshal.GetLastWin32Error();
            throw new Win32Exception(error, operation + " (Win32 " + error + "): " + new Win32Exception(error).Message);
        }
        static bool Member(IntPtr process, IntPtr job) {
            bool member;
            Check(IsProcessInJob(process, job, out member), "IsProcessInJob");
            return member;
        }
        static void VerifyPolicy(IntPtr job, uint rate, LimitReport report) {
            Extended memory;
            Cpu cpu;
            Check(QueryInformationJobObject(job, ExtendedInfo, out memory, Marshal.SizeOf(typeof(Extended)), IntPtr.Zero), "Read memory limit");
            Check(QueryInformationJobObject(job, CpuInfo, out cpu, Marshal.SizeOf(typeof(Cpu)), IntPtr.Zero), "Read CPU limit");
            report.KillOnClose = (memory.Basic.Flags & KillOnClose) != 0;
            report.MemoryLimitBytes = memory.JobMemory.ToUInt64();
            report.CpuRate = cpu.Rate;
            if (memory.Basic.Flags != JobMemory || report.MemoryLimitBytes != Budget ||
                cpu.Flags != EnableHardCap || cpu.Rate != rate) {
                throw new InvalidOperationException("Job has unexpected limits. No existing policy was changed.");
            }
        }
        public static LimitReport Apply(string name, IntPtr[] handles, int[] ids, bool verify) {
            uint count = GetActiveProcessorCount(0xffff);
            Check(count != 0, "Read CPU count");
            uint rate = Math.Min(10000u, 60000u / count);
            if (rate < 1) throw new InvalidOperationException("Unsupported processor count.");
            var result = new LimitReport {Name=name, ProcessIds=ids, LogicalProcessors=count};
            // JOB_OBJECT_QUERY suffices for the verification-only path.
            IntPtr job = verify ? OpenJobObject(QueryAccess, false, name) : CreateJobObject(IntPtr.Zero, name);
            int status = Marshal.GetLastWin32Error();
            Check(job != IntPtr.Zero, verify ? "Open GameDock job" : "Create GameDock job");
            try {
                result.Created = !verify && status != AlreadyExists;
                if (result.Created) {
                    var memory = new Extended {JobMemory = new UIntPtr(Budget)};
                    memory.Basic.Flags = JobMemory;
                    var cpu = new Cpu {Flags=EnableHardCap, Rate=rate};
                    Check(SetInformationJobObject(job, ExtendedInfo, ref memory, Marshal.SizeOf(typeof(Extended))), "Set job memory limit");
                    Check(SetInformationJobObject(job, CpuInfo, ref cpu, Marshal.SizeOf(typeof(Cpu))), "Set job CPU cap");
                }
                VerifyPolicy(job, rate, result);
                bool[] joined = Array.ConvertAll(handles, h => Member(h, job));
                if (!result.Created && !Array.Exists(joined, v => v))
                    throw new InvalidOperationException("This named job belongs to a different service group.");
                for (int i=0; i<handles.Length; i++) {
                    if (joined[i]) continue;
                    if (verify) throw new InvalidOperationException("Not in GameDock job: " + ids[i]);
                    if (!AssignProcessToJobObject(job, handles[i])) {
                        int error = Marshal.GetLastWin32Error();
                        throw new Win32Exception(error, "Assignment failed for PID " + ids[i] +
                            " (Win32 " + error + "). Already attached: " + result.Assigned +
                            ". Verify parent-job restrictions before retrying.");
                    }
                    result.Assigned++;
                    // Without an open handle, Windows drops the job's name
                    // even while members remain. Keep one non-inheritable,
                    // read-only job handle per newly attached service. The
                    // OS releases it when that service exits. A partial
                    // restart can reuse the same job without a watchdog.
                    IntPtr queryHandle;
                    Check(DuplicateHandle(GetCurrentProcess(), job, handles[i], out queryHandle,
                        QueryAccess, false, 0), "Keep job query handle in PID " + ids[i]);
                }
                foreach (IntPtr handle in handles)
                    if (!Member(handle, job)) throw new InvalidOperationException("GameDock membership verification failed.");
                Accounting info;
                Check(QueryInformationJobObject(job, AccountingInfo, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "Read job membership");
                result.ActiveProcesses = info.Active;
                if (info.Active < handles.Length) throw new InvalidOperationException("Service exited during assignment.");
                result.Verified = true;
                return result;
            } finally {
                CloseHandle(job);
            }
        }
    }
}
'@
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = "Local\GameDock.$sid.$Instance"
try {
    $report = [GameDock.Windows.Limits]::Apply($name, $handles, $ids, [bool]$VerifyOnly)
    foreach ($item in $Processes) {
        if ($item.HasExited) { throw "Service PID $($item.Id) exited during verification." }
    }
    $report
} finally {
    [GC]::KeepAlive($Processes)
}

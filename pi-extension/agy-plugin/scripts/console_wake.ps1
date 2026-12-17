param(
  [Parameter(Mandatory = $true)]
  [uint32]$TargetPid,
  [Parameter(Mandatory = $true)]
  [string]$TextBase64
)

$ErrorActionPreference = "Stop"

try {
  $rawBytes = [Convert]::FromBase64String($TextBase64)
  $text = [Text.Encoding]::UTF8.GetString($rawBytes)
} catch {
  [Environment]::Exit(2)
}

# Defense in depth: strip C0, DEL, and C1 control chars so only a clean single line is typed.
$cleanChars = New-Object System.Text.StringBuilder
foreach ($ch in $text.ToCharArray()) {
  if (-not [char]::IsControl($ch)) {
    [void]$cleanChars.Append($ch)
  }
}
$cleanText = $cleanChars.ToString().Trim()
if ($cleanText.Length -eq 0) {
  [Environment]::Exit(3)
}

$cs = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class RemotePiConsoleWake {
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUT_RECORD {
    [FieldOffset(0)] public ushort EventType;
    [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent;
  }

  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  public struct KEY_EVENT_RECORD {
    [FieldOffset(0)] public int bKeyDown;
    [FieldOffset(4)] public ushort wRepeatCount;
    [FieldOffset(6)] public ushort wVirtualKeyCode;
    [FieldOffset(8)] public ushort wVirtualScanCode;
    [FieldOffset(10)] public char UnicodeChar;
    [FieldOffset(12)] public uint dwControlKeyState;
  }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateFileW(
    string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool WriteConsoleInputW(
    IntPtr h, INPUT_RECORD[] buf, uint len, out uint written);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetNumberOfConsoleInputEvents(IntPtr h, out uint count);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr h);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool FreeConsole();

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AttachConsole(uint pid);

  private static bool WriteAll(IntPtr handle, INPUT_RECORD[] records) {
    int offset = 0;
    const int chunkSize = 32;
    while (offset < records.Length) {
      int count = Math.Min(chunkSize, records.Length - offset);
      var slice = new INPUT_RECORD[count];
      Array.Copy(records, offset, slice, 0, count);
      uint written = 0;
      if (!WriteConsoleInputW(handle, slice, (uint)count, out written) || written == 0) {
        return false;
      }
      offset += (int)written;
      if (offset < records.Length) Thread.Sleep(5);
    }
    return true;
  }

  public static int Send(uint pid, string text) {
    FreeConsole();
    if (!AttachConsole(pid)) return 10;
    try {
      IntPtr h = CreateFileW("CONIN$", 0xC0000000u, 3u, IntPtr.Zero, 3u, 0u, IntPtr.Zero);
      if (h == new IntPtr(-1)) return 11;
      try {
        uint pending = 0;
        if (GetNumberOfConsoleInputEvents(h, out pending) && pending > 0) {
          return 20;
        }
        var recs = new List<INPUT_RECORD>(text.Length * 2);
        foreach (char c in text) {
          recs.Add(new INPUT_RECORD {
            EventType = 1,
            KeyEvent = new KEY_EVENT_RECORD { bKeyDown = 1, wRepeatCount = 1, UnicodeChar = c }
          });
          recs.Add(new INPUT_RECORD {
            EventType = 1,
            KeyEvent = new KEY_EVENT_RECORD { bKeyDown = 0, wRepeatCount = 1, UnicodeChar = c }
          });
        }
        if (!WriteAll(h, recs.ToArray())) return 12;
        Thread.Sleep(80);
        var enter = new INPUT_RECORD[] {
          new INPUT_RECORD {
            EventType = 1,
            KeyEvent = new KEY_EVENT_RECORD { bKeyDown = 1, wRepeatCount = 1, wVirtualKeyCode = 0x0D, UnicodeChar = '\r' }
          },
          new INPUT_RECORD {
            EventType = 1,
            KeyEvent = new KEY_EVENT_RECORD { bKeyDown = 0, wRepeatCount = 1, wVirtualKeyCode = 0x0D, UnicodeChar = '\r' }
          },
        };
        if (!WriteAll(h, enter)) return 13;
        return 0;
      } finally {
        CloseHandle(h);
      }
    } finally {
      FreeConsole();
    }
  }
}
"@

try {
  Add-Type -TypeDefinition $cs
  $rc = [RemotePiConsoleWake]::Send($TargetPid, $cleanText)
  [Environment]::Exit($rc)
} catch {
  try { [Console]::Error.WriteLine($_.Exception.Message) } catch {}
  [Environment]::Exit(1)
}

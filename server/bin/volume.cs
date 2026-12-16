using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr pNotify);
  int UnregisterControlChangeNotify(IntPtr pNotify);
  int GetChannelCount(out uint pnChannelCount);
  int SetMasterVolumeLevel(float fLevelDB, IntPtr pguidEventContext);
  int SetMasterVolumeLevelScalar(float fLevel, IntPtr pguidEventContext);
  int GetMasterVolumeLevel(out float pfLevelDB);
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int SetChannelVolumeLevel(uint nChannel, float fLevelDB, IntPtr pguidEventContext);
  int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, IntPtr pguidEventContext);
  int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
  int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, IntPtr pguidEventContext);
  int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
  int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
  int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MMDeviceEnumeratorCom {}

public class VolumeCli {
  static IAudioEndpointVolume GetVol() {
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());
    IMMDevice dev;
    enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    object o;
    dev.Activate(ref iid, 23, IntPtr.Zero, out o);
    return (IAudioEndpointVolume)o;
  }

  public static int Main(string[] args) {
    if (args.Length == 0) {
      Console.Error.WriteLine("Usage: volume.exe <get|set <0-100>|up|down|mute|unmute>");
      return 1;
    }

    string cmd = args[0].ToLowerInvariant();
    var vol = GetVol();

    if (cmd == "set") {
      if (args.Length < 2) {
        Console.Error.WriteLine("Missing percent for set");
        return 1;
      }
      float pct;
      if (!float.TryParse(args[1], out pct)) {
        Console.Error.WriteLine("Invalid percent");
        return 1;
      }
      float clamped = Math.Max(0f, Math.Min(100f, pct)) / 100f;
      vol.SetMasterVolumeLevelScalar(clamped, IntPtr.Zero);
    } else if (cmd == "up") {
      float cur;
      vol.GetMasterVolumeLevelScalar(out cur);
      float next = Math.Min(1.0f, cur + 0.1f);
      vol.SetMasterVolumeLevelScalar(next, IntPtr.Zero);
    } else if (cmd == "down") {
      float cur;
      vol.GetMasterVolumeLevelScalar(out cur);
      float next = Math.Max(0.0f, cur - 0.1f);
      vol.SetMasterVolumeLevelScalar(next, IntPtr.Zero);
    } else if (cmd == "mute") {
      vol.SetMute(true, IntPtr.Zero);
    } else if (cmd == "unmute") {
      vol.SetMute(false, IntPtr.Zero);
    } else if (cmd != "get") {
      Console.Error.WriteLine("Unknown command: " + cmd);
      return 1;
    }

    float afterVol;
    bool afterMute;
    vol.GetMasterVolumeLevelScalar(out afterVol);
    vol.GetMute(out afterMute);
    int finalPct = (int)Math.Round(afterVol * 100f);
    Console.WriteLine("VOL:" + finalPct + "|MUTE:" + (afterMute ? "True" : "False"));
    return 0;
  }
}

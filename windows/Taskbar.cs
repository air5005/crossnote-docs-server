using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace CrossnoteDocs
{
    public sealed class TaskbarForm : Form
    {
        private readonly string iconFile;
        private readonly string launchFile;

        public TaskbarForm(string iconFile, string launchFile)
        {
            this.iconFile = iconFile;
            this.launchFile = launchFile;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Taskbar.SetIdentity(Handle, iconFile, launchFile);
        }

        protected override void DestroyHandle()
        {
            try
            {
                if (IsHandleCreated)
                    Taskbar.ClearIdentity(Handle);
            }
            finally
            {
                base.DestroyHandle();
            }
        }
    }

    public static class Taskbar
    {
        private const string AppId = "air5005.CrossnoteDocsServer";
        private const string DisplayName = "Crossnote Docs Server";
        private const uint RelaunchCommand = 2;
        private const uint RelaunchIconResource = 3;
        private const uint RelaunchDisplayNameResource = 4;
        private const uint AppUserModelId = 5;
        private const ushort WideString = 31; // VT_LPWSTR
        private static readonly Guid AppUserModelFormat = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");

        public static void SetIdentity(IntPtr hwnd, string iconFile, string launchFile)
        {
            string icon = File.Exists(iconFile) ? iconFile + ",0" : null;
            string command = File.Exists(launchFile) ? "\"" + launchFile + "\"" : null;
            UpdateIdentity(hwnd, icon, command, AppId);
        }

        public static void ClearIdentity(IntPtr hwnd)
        {
            UpdateIdentity(hwnd, null, null, null);
        }

        private static void UpdateIdentity(IntPtr hwnd, string icon, string command, string appId)
        {
            if (hwnd == IntPtr.Zero)
                return;

            IPropertyStore store = null;
            try
            {
                Guid iid = typeof(IPropertyStore).GUID;
                if (SHGetPropertyStoreForWindow(hwnd, ref iid, out store) < 0 || store == null)
                    return;

                SetString(store, RelaunchIconResource, icon);
                SetString(store, RelaunchCommand, command);
                SetString(store, RelaunchDisplayNameResource, command == null ? null : DisplayName);
                // Setting the ID tells Explorer to refresh the taskbar entry.
                SetString(store, AppUserModelId, appId);
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            catch (COMException) { }
            finally
            {
                if (store != null)
                    Marshal.ReleaseComObject(store);
            }
        }

        private static void SetString(IPropertyStore store, uint id, string text)
        {
            PropertyKey key = new PropertyKey { Format = AppUserModelFormat, Id = id };
            PropVariant value = new PropVariant();
            if (text != null)
            {
                value.Type = WideString;
                value.Text = Marshal.StringToCoTaskMemUni(text);
            }

            try
            {
                // A zero-initialized VT_EMPTY removes a property. The window store
                // copies any string value immediately so no Commit is needed.
                store.SetValue(ref key, ref value);
            }
            finally
            {
                Marshal.FreeCoTaskMem(value.Text);
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PropertyKey
        {
            public Guid Format;
            public uint Id;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PropVariant
        {
            public ushort Type;
            public ushort Reserved1, Reserved2, Reserved3;
            public IntPtr Text;
            public IntPtr Padding; // Native union occupies two pointer-sized slots.
        }

        [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPropertyStore
        {
            [PreserveSig] int GetCount(out uint count);
            [PreserveSig] int GetAt(uint index, out PropertyKey key);
            [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
            [PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant value);
        }

        [DllImport("shell32.dll", ExactSpelling = true)]
        private static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, out IPropertyStore store);
    }
}

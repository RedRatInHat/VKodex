// Compiled into the Windows supervisor. Neither the VK transport nor a model
// ever receives tab URLs, account identifiers or the contents of these files.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace VKodex.DesktopTabs
{
    // Field names and Unix timestamps are the on-disk v1 DPAPI format.
    internal sealed class Tab
    {
        public string chat { get; set; }
        public string tab { get; set; }
        public string url { get; set; }

        private static readonly Regex Address = new Regex(
            @"\A(https?)://([^/?#@%\\]+)(/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?\z",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        private static readonly Regex Sensitive = new Regex(
            @"(?:^|[?&#/;])(?:[^?&#/;=]*(?:token|password|passwd|credential|authorization|" +
            @"secret|signature|session|api[_-]?key|assertion|samlresponse|csrf|xsrf|ticket|" +
            @"signed|challenge|verifier)|code|sig|key|sid|jwt|otp|auth|pass|pwd|state)=" +
            @"|/(?:oauth2?|authorize|magic-?link|sign-?out|log-?out|reset-?password|" +
            @"password-?reset|callback|sso|one-?time)(?:[/?#]|$)|eyJ[\w-]+\.[\w-]+\.",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        internal static bool Id(string value)
        {
            Guid id;
            return Guid.TryParseExact(value, "D", out id) && value == id.ToString("D");
        }

        internal bool Safe()
        {
            Uri uri;
            if (!Id(chat) || String.IsNullOrEmpty(url) || url.Length > 2000 ||
                Regex.IsMatch(url, @"[\x00-\x20\x7f\\\u202a-\u202e\u2066-\u2069]") ||
                !Address.IsMatch(url) || !Uri.TryCreate(url, UriKind.Absolute, out uri) ||
                String.IsNullOrEmpty(uri.Host) || uri.Port == 0 || uri.UserInfo.Length != 0) return false;
            string decoded = Uri.UnescapeDataString(Uri.UnescapeDataString(url));
            return !Sensitive.IsMatch(decoded) && !Regex.IsMatch(decoded, @"[\x00-\x1f\x7f\\\u202a-\u202e\u2066-\u2069]");
        }

        internal string Link(string newId)
        {
            if (!Safe() || !Id(newId)) throw new InvalidDataException();
            return "codex://threads/" + chat + "?browserUrl=" + Uri.EscapeDataString(url) + "&browserTabId=" + newId;
        }

        // Preserve the original JSON spelling of the dispatch key. Re-encoding
        // a path with System.Uri would let a previously pending URL run twice.
        private static string Quote(string text)
        {
            var result = new StringBuilder("\"");
            foreach (char c in text)
            {
                if (c > 126) result.Append("\\u").Append(((int)c).ToString("x4"));
                else { if (c == '\\' || c == '"') result.Append('\\'); result.Append(c); }
            }
            return result.Append('"').ToString();
        }

        internal string Key()
        {
            var g = Address.Match(url).Groups;
            return "[" + String.Join(", ", new[] { chat, g[1].Value.ToLowerInvariant(), g[2].Value.ToLowerInvariant(),
                g[3].Length == 0 ? "/" : g[3].Value, g[4].Value, g[5].Value }.Select(Quote)) + "]";
        }

        internal string Receipt(string owner)
        {
            using (var sha = SHA256.Create())
            {
                byte[] digest = sha.ComputeHash(Encoding.UTF8.GetBytes("[" + Quote(owner) + ", " + Key() + "]"));
                return BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();
            }
        }
    }

    internal sealed class Snapshot
    {
        public string owner { get; set; }
        public double at { get; set; }
        public List<Tab> tabs { get; set; }
        internal bool Same(Snapshot other)
        {
            return other != null && owner == other.owner && tabs.Count == other.tabs.Count &&
                tabs.Zip(other.tabs, (a, b) => a.chat == b.chat && a.tab == b.tab && a.url == b.url).All(s => s);
        }
    }

    internal sealed class Vault
    {
        public int version { get; set; }
        public string owner { get; set; }
        public Snapshot live { get; set; }
        public List<Snapshot> changes { get; set; }
        public List<Snapshot> exits { get; set; }
        public Snapshot recovered { get; set; }
        public double? notice { get; set; }
        internal static Vault Empty()
        {
            return new Vault { version = 1, changes = new List<Snapshot>(), exits = new List<Snapshot>() };
        }

        private static void Keep(List<Snapshot> history, Snapshot item, int maximum)
        {
            if (item == null || item.tabs.Count == 0) return;
            history.RemoveAll(item.Same);
            history.Insert(0, item);
            if (history.Count > maximum) history.RemoveRange(maximum, history.Count - maximum);
        }

        internal bool Observe(Snapshot current)
        {
            if (owner == current.owner)
            {
                if (owner == Desktop.SignedOut || current.Same(live)) return false;
                Keep(changes, live, 24);
            }
            else if (live != null)
            {
                // Desktop can clear the right pane just before publishing logout.
                var previous = live;
                if (live.tabs.Count == 0 && current.at - live.at < 15 && changes.Count > 0 && changes[0].owner == owner)
                    previous = changes[0];
                if (previous.tabs.Count > 0)
                {
                    Keep(exits, new Snapshot { owner = owner, at = current.at, tabs = previous.tabs }, 10);
                    notice = current.at;
                }
            }
            owner = current.owner;
            live = owner == Desktop.SignedOut ? null : current;
            return true;
        }

        internal bool ShouldOffer()
        {
            if (notice == null || live == null || exits.Count == 0) return false;
            var open = new HashSet<string>(live.tabs.Select(t => t.Key()));
            return exits[0].tabs.Any(t => t.Safe() && !open.Contains(t.Key()));
        }
    }

    // System SQLite, opened strictly read-only. Use one read transaction for
    // the owner and routes, so a logout cannot mix two accounts in one copy.
    internal sealed class Database : IDisposable
    {
        private IntPtr db;
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_open_v2(byte[] name, out IntPtr db, int flags, IntPtr vfs);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_busy_timeout(IntPtr db, int ms);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int len, out IntPtr stmt, IntPtr tail);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_step(IntPtr stmt);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        private static extern IntPtr sqlite3_column_text16(IntPtr stmt, int column);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_column_bytes16(IntPtr stmt, int column);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_finalize(IntPtr stmt);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_close(IntPtr db);

        internal Database(string file)
        {
            try
            {
                if (sqlite3_open_v2(Encoding.UTF8.GetBytes(file + "\0"), out db, 1, IntPtr.Zero) != 0 ||
                    sqlite3_busy_timeout(db, 150) != 0) throw new IOException();
                Read("BEGIN", null);
            }
            catch { Dispose(); throw; }
        }
        private static string Column(IntPtr stmt, int index)
        {
            IntPtr text = sqlite3_column_text16(stmt, index);
            return text == IntPtr.Zero ? null : Marshal.PtrToStringUni(text, sqlite3_column_bytes16(stmt, index) / 2);
        }
        internal void Read(string sql, Action<string, string> row)
        {
            IntPtr stmt;
            if (sqlite3_prepare_v2(db, Encoding.UTF8.GetBytes(sql + "\0"), -1, out stmt, IntPtr.Zero) != 0)
                throw new IOException();
            try
            {
                int rc;
                while ((rc = sqlite3_step(stmt)) == 100) row(Column(stmt, 0), Column(stmt, 1));
                if (rc != 101) throw new IOException();
            }
            finally { sqlite3_finalize(stmt); }
        }
        public void Dispose()
        {
            if (db != IntPtr.Zero) sqlite3_close(db);
            db = IntPtr.Zero;
        }
    }

    internal sealed class Desktop
    {
        internal const string SignedOut = "signed-out";
        private const string Prefix = "thread-tab-routes-v1:";
        private readonly string home;
        internal Desktop(string home) { this.home = home; }
        internal static bool IsOwner(string value)
        {
            return value != null && Regex.IsMatch(value, @"\A[a-f0-9]{64}\z");
        }
        private string State { get { return Path.Combine(home, ".codex-global-state.sqlite"); } }
        private static string Stamp(string path)
        {
            var info = new FileInfo(path);
            return info.Exists ? info.LastWriteTimeUtc.Ticks + "/" + info.Length : "-";
        }
        internal string Revision() { return Stamp(State) + ":" + Stamp(State + "-wal"); }
        internal static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        internal Snapshot Read()
        {
            var snapshot = new Snapshot { at = (DateTime.UtcNow - Epoch).TotalSeconds, tabs = new List<Tab>() };
            using (var db = new Database(State))
            {
                db.Read("SELECT key,value FROM settings WHERE scope='global' AND key='electron-renderer-content-owner'",
                    (k, v) => { snapshot.owner = Store.Json().Deserialize<string>(v); });
                if (snapshot.owner == SignedOut) return snapshot;
                if (!IsOwner(snapshot.owner)) throw new InvalidDataException();
                db.Read("SELECT key,value FROM settings WHERE scope='atom' AND key GLOB '" + Prefix + "*' ORDER BY key",
                    (k, v) => Parse(k.Substring(Prefix.Length), v, snapshot.tabs));
            }
            return snapshot;
        }

        internal static void Parse(string chat, string json, List<Tab> tabs)
        {
            if (!Tab.Id(chat)) return;
            var obj = Store.Json().Deserialize<Dictionary<string, object>>(json);
            if (!Object.Equals(obj["version"], 1)) throw new InvalidDataException();
            var topology = (Dictionary<string, object>)obj["topology"];
            var right = (Dictionary<string, object>)topology["right"];
            var routes = ((System.Collections.IEnumerable)obj["routes"]).Cast<Dictionary<string, object>>()
                .ToDictionary(route => (string)route["tabId"]);
            foreach (string id in (System.Collections.IEnumerable)right["tabIds"])
            {
                Dictionary<string, object> route;
                if (!routes.TryGetValue(id, out route) || !Object.Equals(route["kind"], "browser")) continue;
                if (!Object.Equals(route["payloadVersion"], 1)) throw new InvalidDataException();
                var args = (Dictionary<string, object>)route["params"];
                object conversation, target, url;
                if (!Tab.Id(id) || !args.TryGetValue("browserTabId", out target) || !Object.Equals(target, id) ||
                    (args.TryGetValue("browserConversationId", out conversation) && !Object.Equals(conversation, chat)) ||
                    !args.TryGetValue("restoreUrl", out url)) continue;
                var tab = new Tab { chat = chat, tab = id, url = url as string };
                if (tab.Safe()) tabs.Add(tab);
            }
        }

        internal Dictionary<string, string> Names(IEnumerable<Tab> tabs)
        {
            var names = new Dictionary<string, string>();
            using (var db = new Database(Path.Combine(home, "state_5.sqlite")))
            {
                foreach (string chat in tabs.Select(t => t.chat).Where(Tab.Id).Distinct())
                    db.Read("SELECT id,substr(title,1,72) FROM threads WHERE archived=0 AND id='" + chat + "'",
                        (id, title) => { names[id] = Regex.Replace(title ?? id, @"\s+", " "); });
            }
            return names;
        }
    }

    internal sealed class Store
    {
        private readonly string root;
        private string VaultPath { get { return Path.Combine(root, "snapshots.dpapi"); } }
        private string ReceiptPath { get { return Path.Combine(root, "dispatch.dpapi"); } }
        internal static JavaScriptSerializer Json()
        {
            return new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024, RecursionLimit = 64 };
        }
        internal Store(string data) { root = Path.Combine(data, "browser-tabs"); }
        internal bool Enabled { get { return File.Exists(VaultPath); } }
        internal void Enable()
        {
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            foreach (var sid in new[] { WindowsIdentity.GetCurrent().User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
                acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            if (Directory.Exists(root)) throw new IOException();
            Directory.CreateDirectory(root, acl);
            Save(ReceiptPath, new Dictionary<string, string>(), false);
            Save(VaultPath, Vault.Empty(), false);
        }

        private void Check(string path)
        {
            if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0 ||
                (File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                throw new IOException();
        }

        private string Read(string path)
        {
            Check(path);
            if (new FileInfo(path).Length > 32 * 1024 * 1024) throw new InvalidDataException();
            var raw = ProtectedData.Unprotect(File.ReadAllBytes(path), null, DataProtectionScope.CurrentUser);
            return new UTF8Encoding(false, true).GetString(raw);
        }

        private void Save(string path, object data, bool replace)
        {
            if (replace) Check(path);
            var buffer = Encoding.UTF8.GetBytes(Json().Serialize(data));
            var encrypted = ProtectedData.Protect(buffer, null, DataProtectionScope.CurrentUser);
            Write(path, encrypted, replace);
        }
        private void Write(string path, byte[] buffer, bool replace)
        {
            if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0) throw new IOException();
            string temp = path + "." + Guid.NewGuid().ToString("N") + ".new";
            using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                file.Write(buffer, 0, buffer.Length);
                file.Flush(true);
            }
            if (replace) File.Replace(temp, path, null);
            else File.Move(temp, path);
        }

        internal Vault Load()
        {
            var json = Json();
            var fields = json.Deserialize<Dictionary<string, object>>(Read(VaultPath));
            var required = new[] { "version", "owner", "live", "changes", "exits", "recovered", "notice" };
            if (fields == null || fields.Count != required.Length || !required.All(fields.ContainsKey))
                throw new InvalidDataException();
            var v = json.ConvertToType<Vault>(fields);
            if (v.version != 1 || v.changes == null || v.exits == null ||
                (v.live == null ? v.owner != null && v.owner != Desktop.SignedOut : v.owner != v.live.owner || !Desktop.IsOwner(v.owner)))
                throw new InvalidDataException();
            foreach (var s in v.changes.Concat(v.exits).Concat(new[] { v.live, v.recovered }).Where(s => s != null))
                if (s.tabs == null || s.tabs.Any(t => t == null || t.url == null || t.chat == null) || s.at <= 0)
                    throw new InvalidDataException();
            return v;
        }
        internal void Save(Vault v) { Save(VaultPath, v, true); }
        internal void Status(string status, int count)
        {
            var path = Path.Combine(root, "status.json");
            if (File.Exists(path)) Check(path);
            int pid;
            using (var process = System.Diagnostics.Process.GetCurrentProcess()) pid = process.Id;
            var record = new { pid = pid,
                checkedAt = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture), status = status, saved = count };
            Write(path, Encoding.UTF8.GetBytes(Json().Serialize(record)), File.Exists(path));
        }
        internal void SaveReceipts(Dictionary<string, string> receipts) { Save(ReceiptPath, receipts, true); }
        internal Dictionary<string, string> Receipts(Snapshot current)
        {
            var pending = Json().Deserialize<Dictionary<string, string>>(Read(ReceiptPath));
            if (pending == null || pending.Any(p => !Desktop.IsOwner(p.Key) || !Tab.Id(p.Value))) throw new InvalidDataException();
            if (pending.Count == 0 || !Desktop.IsOwner(current.owner)) return pending;
            var ids = new HashSet<string>(current.tabs.Select(t => t.tab));
            var keys = new HashSet<string>(current.tabs.Select(t => t.Receipt(current.owner)));
            var done = pending.Where(p => ids.Contains(p.Value) || keys.Contains(p.Key)).Select(p => p.Key).ToList();
            foreach (var key in done) pending.Remove(key);
            if (done.Count > 0) SaveReceipts(pending);
            return pending;
        }
    }

    internal enum Result { Waiting, Restored, AlreadyOpen, Unknown, Changed, Unavailable, Redirect }

    internal sealed class Restore
    {
        private readonly Store store;
        private readonly string owner;
        private Tab waiting;
        private string id;
        internal Restore(Store store, string owner) { this.store = store; this.owner = owner; }

        internal Result Send(Tab tab, Func<Tab, bool> available, Func<Snapshot> read, Action<string> open)
        {
            if (waiting != null) return Result.Unknown;
            if (!tab.Safe() || !available(tab)) return Result.Unavailable;
            var current = read();
            if (!Desktop.IsOwner(owner) || current.owner != owner) return Result.Changed;
            if (current.tabs.Any(t => t.Key() == tab.Key())) return Result.AlreadyOpen;
            var receipts = store.Receipts(current);
            string key = tab.Receipt(owner);
            if (receipts.ContainsKey(key)) return Result.Unknown;
            id = Guid.NewGuid().ToString("D");
            string link = tab.Link(id);
            receipts.Add(key, id);
            // Persist before ShellExecute. A crash/timeout is not a safe retry.
            store.SaveReceipts(receipts);
            waiting = tab;
            open(link);
            return Result.Waiting;
        }

        internal Result Verify(Snapshot current)
        {
            if (current.owner != owner || !Desktop.IsOwner(owner)) return Result.Changed;
            if (waiting == null) return Result.Unknown;
            bool match = current.tabs.Any(t => t.Key() == waiting.Key());
            if (!match && !current.tabs.Any(t => t.chat == waiting.chat && t.tab == id)) return Result.Waiting;
            store.Receipts(current);
            waiting = null;
            return match ? Result.Restored : Result.Redirect;
        }
    }
}

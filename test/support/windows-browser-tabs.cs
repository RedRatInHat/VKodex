using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using VKodex.DesktopTabs;

// Standalone offline test entry point only. Never launches a URI or reads the
// real Desktop profile. The launcher itself has no test arguments.
internal static class BrowserTabsTest
{
    const string Chat = "11111111-2222-3333-4444-555555555555";
    const string Id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    static readonly string A = new string('a', 64), B = new string('b', 64);
    static void Check(bool ok, string what) { if (!ok) throw new Exception(what); }
    static Snapshot State(string owner, double at, params Tab[] tabs)
    {
        return new Snapshot { owner = owner, at = at, tabs = tabs.ToList() };
    }
    static Tab Page(string url) { return new Tab { chat = Chat, tab = Id, url = url }; }
    public static int Main(string[] args)
    {
        var desktop = new Desktop(args[0]);
        var live = desktop.Read();
        Check(live.owner == A && live.tabs.Count == 1 && live.tabs[0].tab == Id, "active browser routes only");
        Check(desktop.Names(live.tabs)[Chat] == "Fixture", "local thread");
        var page = live.tabs.Single();
        Check(page.Receipt(A) == "e65e256205c6d037445daa09eeea4dd1c63626ba49b4284e41da07d192944d8c", "v1 UTF8 receipt");
        Check(page.Link(Id).Contains("browserUrl=" + Uri.EscapeDataString(page.url) + "&browserTabId=" + Id), "deep link");
        foreach (var url in new[] { "file:///a", "javascript:alert(1)", "https://a:b@host/", "https://x/a?%2563ode=x",
            "https://x/oauth", "https://x/a#access_token=x", "https://a/p?signed=x", "https://z/%0d", "https://host:0/" })
            Check(!Page(url).Safe(), "unsafe URL");
        try { Desktop.Parse(Chat, "{\"version\":2}", live.tabs); throw new Exception("route version"); }
        catch (InvalidDataException) { }
        var v = Vault.Empty();
        Check(v.Observe(State(A, 1, page)) && !v.Observe(State(A, 2, page)), "stable");
        v.Observe(State(A, 3));
        v.Observe(State(Desktop.SignedOut, 4));
        Check(!v.ShouldOffer() && v.exits.Count == 1 && v.exits[0].tabs.Count == 1, "empty before logout");
        v.Observe(State(B, 5));
        Check(v.ShouldOffer(), "offer only after login");
        v.Observe(State(B, 6, page));
        Check(!v.ShouldOffer(), "no duplicates");
        v.Observe(State(A, 7));
        Check(v.exits[0].owner == B && v.ShouldOffer(), "direct switch");
        for (int i = 0; i < 80; ++i)
            v.Observe(State(i % 4 < 2 ? A : B, i + 8, Page("https://example.org/" + i)));
        Check(v.changes.Count == 24 && v.exits.Count == 10, "history bounds");
        string data = Path.Combine(args[0], "data");
        var store = new Store(data);
        Check(!store.Enabled, "opt in");
        store.Enable();
        v.recovered = State(null, 1, page);
        store.Save(v);
        Check(store.Load().recovered.Same(v.recovered) && store.Load().exits.Count == 10, "DPAPI roundtrip");
        int sends = 0;
        Action<string> launch = link => { sends++; };
        Func<Snapshot> empty = () => State(A, 9);
        var session = new Restore(store, A);
        Check(session.Send(page, t => false, empty, launch) == Result.Unavailable, "archived");
        Check(session.Send(page, t => true, () => State(B, 9), launch) == Result.Changed, "wrong owner");
        Check(session.Send(page, t => true, () => live, launch) == Result.AlreadyOpen, "open");
        Check(session.Send(page, t => true, empty, launch) == Result.Waiting, "dispatch");
        Check(session.Verify(empty()) == Result.Waiting && session.Verify(State(B, 10)) == Result.Changed, "unconfirmed");
        Check(new Restore(new Store(data), A).Send(page, t => true, empty, launch) == Result.Unknown && sends == 1, "restart");
        Check(session.Verify(live) == Result.Restored && store.Receipts(empty()).Count == 0, "acknowledged");
        session.Send(page, t => true, empty, launch);
        var other = Page("https://example.org/changed");
        other.tab = store.Receipts(empty()).Values.Single();
        Check(session.Verify(State(A, 12, other)) == Result.Redirect, "redirect");
        try { session.Send(page, t => true, empty, link => { throw new IOException(); }); }
        catch (IOException) { }
        Check(new Restore(store, A).Send(page, t => true, empty, launch) == Result.Unknown, "launch exception");
        var path = Path.Combine(data, "browser-tabs", "snapshots.dpapi");
        var raw = File.ReadAllBytes(path);
        raw[raw.Length - 1] ^= 1;
        File.WriteAllBytes(path, raw);
        try { store.Load(); throw new Exception("DPAPI corruption"); }
        catch (CryptographicException) { }
        Check(File.ReadAllBytes(path).SequenceEqual(raw), "no replacement on read failure");
        return 0;
    }
}

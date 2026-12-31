namespace A.B;
/// <summary>One</summary>
/// <remarks>two</remarks>
static class C
{
    /// a
    /// b
    static void M(object x, Svc? a)
    {
        var p = (P)Json.Read<P>(x);
        var n = (int)-Json.Read<int>(x);
        if (x is Mode.On || x is Mode.On.Off) a?.B(1)?.C(2).D(3);
        a?[F(1)]?.G();
        (a?.B)?.H();
        a?.B?.C.D(p?.Y(n?.W()));
    }
    extension<T>(List<T> s) { public int L() => F(s); }
    static int F(object o) => 1;
    void N( { }
}

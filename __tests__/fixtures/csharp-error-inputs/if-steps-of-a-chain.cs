class Sink
{
    int Last(List<int> all)
    {
        var last = all
#if NET6_0_OR_GREATER
            .MaxBy(m => m.Sequence);
#else
            .OrderByDescending(m => m.Sequence)
            .FirstOrDefault();
#endif
        return Use(last);
    }
    int Use(int n) => n;
}

class Processor
{
#if FEATURE_SPAN
    public void Process(string template, ReadOnlySpan<object?> values)
#else
    public void Process(string template, object?[] values)
#endif
    {
        Parse(template);
        Bind(values);
    }
    void Parse(string s) { }
}

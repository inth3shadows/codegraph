public static class Guard
{
    public static T Positive<T>(T value)
#if NET7_0_OR_GREATER
        where T : struct, INumber<T>
    {
        if (T.IsNegative(value)) Throw();
#else
        where T : struct, IComparable<T>
    {
        if (value.CompareTo(default(T)) < 0) Throw();
#endif
        return value;
    }
    static void Throw() { }
}

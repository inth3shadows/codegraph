class C
{
    void M()
    {
#if X
        if (a)
#elif Y
        if (b) { B(1); }
#else
        if (c)
#endif
        { Inside(); return; }
        if (d ||
#if X
            e)
#else
            f)
#endif
            After();
    }
    void Other() { }
#if Z
}
#endif

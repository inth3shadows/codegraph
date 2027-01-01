class C {
    void M(int i) {
        if (i > 0 ||
#if A
            i < 1) { var q = 1; }
        while (i < 3)
#else
            i < 2) { var q = 2; }
        while (i < 4)
#endif
        { i++; }
    }
    void Other() { }
}

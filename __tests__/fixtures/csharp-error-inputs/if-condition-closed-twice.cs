class C {
    void T(int i) {
        if (i > 0 ||
#if A
            i < 1)
#else
            i < 2)
#endif
        { return; }
        Join(i);
    }
    void Other() { }
    void Last() { }
}

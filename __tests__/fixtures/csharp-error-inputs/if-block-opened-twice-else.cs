class C {
    void S() {
#if X
        if (a) {
#else
        if (b) {
#endif
            R();
#if X
        }
#else
        } else { Z(); }
#endif
        AfterS();
    }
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
}

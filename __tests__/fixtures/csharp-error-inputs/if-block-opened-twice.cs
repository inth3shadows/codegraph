class C {
    void S() {
#if X
        using (a) {
#else
        var o = new B { X = 1 }; using (b) {
#endif
            R();
#if X
        }
#else
        }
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

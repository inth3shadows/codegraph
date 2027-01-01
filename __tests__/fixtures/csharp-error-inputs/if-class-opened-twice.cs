#if A
public class X {
#else
public class X : B {
    public int P2 => F2();
    public int M2() => F3();
#endif
    void M() { O(); }
}
class Z { void K() { } }

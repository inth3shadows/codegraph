class Commands
{
    void Send(string body)
    {
        Post(new Pair(
#if NET5_0_OR_GREATER
            "argument", body)
#else
            "argument", body ?? "")
#endif
        );
        Post(
#if NET
            A(1)
#else
            B(2)
#endif
        );
        Done();
    }
    void Done() { }
}

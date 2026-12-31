class Service
{
    static Version Http { get; set; }
#if NET5_0_OR_GREATER
        = new Version(2, 0);
#else
        = Version.Parse("1.1");
#endif
    void Run() { Start(Http); }
    void Start(Version v) { }
}

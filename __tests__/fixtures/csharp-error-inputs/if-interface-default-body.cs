public interface ILogger
{
    ILogger ForContext(int e)
#if FEATURE_DEFAULT_INTERFACE
        => new Logger(this, e);
#else
        ;
#endif
    void Write(int level)
#if FEATURE_DEFAULT_INTERFACE
    {
        Write(level, 0);
    }
#else
        ;
#endif
    void Write(int level, int e);
}

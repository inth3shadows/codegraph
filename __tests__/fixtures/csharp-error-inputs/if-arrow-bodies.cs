public class Mapper
{
    public bool HasSource
#if NET8_0_OR_GREATER
        => false;
#else
        => true;
#endif
    public void Map() { Apply(HasSource); }
    void Apply(bool b) { }
}

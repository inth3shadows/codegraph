class Generator
{
    void Run(object node)
    {
        if (node == null)
            throw new Exception(
                ""Root was not a unit, it was "" + node.GetType()
            );
        Emit(node);
    }
    void Emit(object n) { }
}

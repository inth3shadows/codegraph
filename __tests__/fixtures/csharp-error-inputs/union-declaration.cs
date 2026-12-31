namespace N;
public union Pet(Cat, Dog) : IPet
{
    public string Describe() => Name();
    string Name() => "x";
}
union Bare(Cat, Dog);
class Use { string Get(object p) => Describe(); }

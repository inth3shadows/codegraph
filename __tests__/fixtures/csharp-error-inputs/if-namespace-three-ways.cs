using System.Collections.Generic;
#if ASPNETCORE1
using WebMarkupMin.AspNetCore1.Internal;
namespace WebMarkupMin.AspNetCore1
#elif ASPNETCORE2
using WebMarkupMin.AspNetCore2.Internal;
namespace WebMarkupMin.AspNetCore2
#else
namespace WebMarkupMin.AspNetCore3
#endif
{
    public sealed class Options { public IList<string> Names { get; set; } = Load(); static IList<string> Load() => null; }
}

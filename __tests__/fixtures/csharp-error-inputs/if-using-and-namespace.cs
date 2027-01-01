using System;
#if LIGHT_EXPRESSION
using static FastExpressionCompiler.LightExpression.Expression;
namespace FastExpressionCompiler.LightExpression.IssueTests
#else
using static System.Linq.Expressions.Expression;
namespace FastExpressionCompiler.IssueTests
#endif
{
    public class Issue1 : ITest
    {
        public int Run() { Test(); return 1; }
        public void Test() { Lambda(Constant(1)); }
    }
}

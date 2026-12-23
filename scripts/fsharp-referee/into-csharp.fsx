// into-csharp.fsx ROOT SHARD SHARDS: for every ROOT/<project>, compile its Lib.cs, list what that declares by the
// id .NET gives it (declared.tsv), and then what the F# compiler says each name of Use.fs means, by the same ids
// (fs-uses.tsv), and its errors (fs-errors.tsv). Run by referee.sh, which references the SDK's own compilers.
open System
open System.IO
open Microsoft.CodeAnalysis
open Microsoft.CodeAnalysis.CSharp
open FSharp.Compiler.CodeAnalysis
open FSharp.Compiler.Symbols
open FSharp.Compiler.Diagnostics
let root = fsi.CommandLineArgs.[1]
let shard, shards = int fsi.CommandLineArgs.[2], int fsi.CommandLineArgs.[3]
let fw = Directory.GetFiles(Path.Combine(Directory.GetDirectories("/usr/share/dotnet/packs/Microsoft.NETCore.App.Ref").[0], "ref/net8.0"), "*.dll")
let core = Path.Combine(Path.GetDirectoryName(typeof<FSharpChecker>.Assembly.Location), "FSharp.Core.dll")
let mrefs = [ for r in fw -> MetadataReference.CreateFromFile(r) :> MetadataReference ]
let checker = FSharpChecker.Create(keepAssemblyContents = false)
for i, d in Directory.GetDirectories root |> Array.sort |> Array.filter (fun d -> File.Exists(Path.Combine(d, "Lib.cs"))) |> Array.indexed do
    if i % shards = shard then
        let lib = Path.Combine(d, "Lib.cs")
        let tree = CSharpSyntaxTree.ParseText(File.ReadAllText lib, path = lib)
        let comp = CSharpCompilation.Create("extra", [ tree ], mrefs, CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
        let dll = Path.Combine(d, "extra.dll")
        let emitted = comp.Emit dll
        File.WriteAllLines(Path.Combine(d, "library-errors.tsv"), [ for e in emitted.Diagnostics do if e.Severity = DiagnosticSeverity.Error then sprintf "%d\t%s" (e.Location.GetLineSpan().StartLinePosition.Line + 1) (e.GetMessage()) ])
        if emitted.Success then
            let model = comp.GetSemanticModel(tree, false)
            File.WriteAllLines(Path.Combine(d, "declared.tsv"),
                [ for n in tree.GetRoot().DescendantNodes() do
                    let s = match n with :? Syntax.MemberDeclarationSyntax -> model.GetDeclaredSymbol(n) | _ -> null
                    if not (isNull s) && s.Kind <> SymbolKind.Namespace then
                        sprintf "%s\t%s\t%d" (s.GetDocumentationCommentId()) (string s.Kind) (s.Locations.[0].GetLineSpan().StartLinePosition.Line + 1) ])
            let use' = Path.Combine(d, "Use.fs")
            let args = [| "-o:" + Path.Combine(d, "App.dll"); "--target:library"; "--noframework"; "--nowarn:3370,64"; "--targetprofile:netcore"; for r in fw do "-r:" + r
                          "-r:" + core; "-r:" + dll; use' |]
            let res = checker.ParseAndCheckProject(checker.GetProjectOptionsFromCommandLineArgs(Path.Combine(d, "App.fsproj"), args)) |> Async.RunSynchronously
            File.WriteAllLines(Path.Combine(d, "fs-errors.tsv"), [ for e in res.Diagnostics do if e.Severity = FSharpDiagnosticSeverity.Error then sprintf "Use.fs\t%d\t%s" e.StartLine (e.Message.Replace("\n", " ")) ])
            File.WriteAllLines(Path.Combine(d, "fs-uses.tsv"),
                [ for u in res.GetAllUsesOfAllSymbols() do
                    if u.IsFromUse then
                        let id = try (match u.Symbol with :? FSharpEntity as e -> e.XmlDocSig | :? FSharpMemberOrFunctionOrValue as m -> m.XmlDocSig | :? FSharpField as f -> f.XmlDocSig | _ -> "") with _ -> ""
                        if id <> "" then sprintf "%d\t%d\t%s\t%s\t%s" u.Range.StartLine u.Range.StartColumn u.Symbol.DisplayName (if u.Symbol.Assembly.SimpleName = "extra" then "Lib" else "ext") id ])
printfn "shard %d done" shard

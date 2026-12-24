// referee.fsx ROOT SHARD SHARDS: for every ROOT/<project> (its order.txt lists the .fs files in compile
// order), what the F# compiler says each name means, in uses.tsv, and its errors, in errors.tsv.
// Run by referee.sh, which references the SDK's own FSharp.Compiler.Service.
open System
open System.IO
open FSharp.Compiler.CodeAnalysis
open FSharp.Compiler.Symbols
open FSharp.Compiler.Diagnostics
let root = fsi.CommandLineArgs.[1]
let refs =
    let pack = Directory.GetDirectories("/usr/share/dotnet/packs/Microsoft.NETCore.App.Ref").[0]
    [| yield! Directory.GetFiles(Path.Combine(pack, "ref/net8.0"), "*.dll"); yield Path.Combine(Path.GetDirectoryName(typeof<FSharpChecker>.Assembly.Location), "FSharp.Core.dll") |]
let checker = FSharpChecker.Create(keepAssemblyContents = false)
let kindOf (s: FSharpSymbol) =
    match s with
    | :? FSharpEntity as e -> if e.IsNamespace then "namespace" elif e.IsFSharpModule then "module" else "type"
    | :? FSharpMemberOrFunctionOrValue as m ->
        if m.IsConstructor then "ctor" elif m.IsPropertyGetterMethod || m.IsPropertySetterMethod || m.IsProperty then "property"
        elif m.IsMember then "member" elif m.IsModuleValueOrMember then "let" else "local"
    | :? FSharpUnionCase -> "case"
    | :? FSharpField -> "field"
    | :? FSharpActivePatternCase -> "apcase"
    | :? FSharpGenericParameter -> "typar"
    | :? FSharpParameter -> "param"
    | _ -> s.GetType().Name
let shard, shards = int fsi.CommandLineArgs.[2], int fsi.CommandLineArgs.[3]
let projects = Directory.GetDirectories(root) |> Array.sort |> Array.filter (fun d -> File.Exists(Path.Combine(d, "order.txt"))) |> Array.indexed |> Array.filter (fun (i, _) -> i % shards = shard) |> Array.map snd
for d in projects do
    let files = File.ReadAllLines(Path.Combine(d, "order.txt")) |> Array.filter ((<>) "") |> Array.map (fun f -> Path.Combine(d, f))
    let extra = Path.Combine(d, "extra.dll")
    let args = [| "-o:" + Path.Combine(d, "App.dll"); "--target:library"; "--noframework"; "--nowarn:3370,64"; "--targetprofile:netcore"
                  for r in refs do "-r:" + r
                  if File.Exists extra then "-r:" + extra
                  yield! files |]
    let opts = checker.GetProjectOptionsFromCommandLineArgs(Path.Combine(d, "App.fsproj"), args)
    let res = checker.ParseAndCheckProject(opts) |> Async.RunSynchronously
    let rel (f: string) = if f.StartsWith(d + "/") then f.Substring(d.Length + 1) else "ext"
    let lines =
        [ for u in res.GetAllUsesOfAllSymbols() do
            let loc = u.Symbol.DeclarationLocation
            let target = match loc with Some r -> sprintf "%s\t%d\t%d" (rel r.FileName) r.StartLine r.StartColumn | None -> "none\t0\t0"
            let full = try u.Symbol.FullName with _ -> u.Symbol.DisplayName
            yield sprintf "%s\t%d\t%d\t%d\t%d\t%s\t%s\t%s\t%s\t%s" (rel u.FileName) u.Range.StartLine u.Range.StartColumn u.Range.EndLine u.Range.EndColumn (if u.IsFromDefinition then "def" else "use") (kindOf u.Symbol) (u.Symbol.DisplayName) full target ]
    File.WriteAllLines(Path.Combine(d, "uses.tsv"), lines)
    File.WriteAllLines(Path.Combine(d, "errors.tsv"), [ for e in res.Diagnostics do if e.Severity = FSharpDiagnosticSeverity.Error then yield sprintf "%s\t%d\t%d\t%s" (rel e.FileName) e.StartLine e.StartColumn (e.Message.Replace("\n", " ")) ])
printfn "%d projects" projects.Length

#!/bin/bash
# referee.sh ROOT [SCRIPT]: run the F# compiler over the projects in ROOT (see README.md), in Docker with no
# network, by SCRIPT, referee.fsx or into-csharp.fsx.
set -euo pipefail
root=$(realpath "$1"); here=$(dirname "$(realpath "$0")")
docker run --rm --network none -v "$here":/referee:ro -v "$root":"$root" mcr.microsoft.com/dotnet/sdk:8.0 bash -c '
  sdk=$(ls -d /usr/share/dotnet/sdk/8* | tail -1); roslyn=$sdk/Roslyn/bincore/Microsoft.CodeAnalysis
  for i in 0 1 2 3; do dotnet fsi --quiet -r:"$sdk/FSharp/FSharp.Compiler.Service.dll" -r:"$roslyn.dll" -r:"$roslyn.CSharp.dll" "/referee/$3" "$1" $i 4 & done; wait
  chown -R "$2" "$1"' _ "$root" "$(id -u):$(id -g)" "${2:-referee.fsx}"

#!/bin/bash
# referee.sh ROOT: run the F# compiler over the projects in ROOT (see README.md), in Docker with no network.
set -euo pipefail
root=$(realpath "$1"); here=$(dirname "$(realpath "$0")")
docker run --rm --network none -v "$here":/referee:ro -v "$root":"$root" mcr.microsoft.com/dotnet/sdk:8.0 bash -c '
  service=$(ls /usr/share/dotnet/sdk/*/FSharp/FSharp.Compiler.Service.dll | tail -1)
  for i in 0 1 2 3; do dotnet fsi --quiet -r:"$service" /referee/referee.fsx "$1" $i 4 & done; wait
  chown -R "$2" "$1"' _ "$root" "$(id -u):$(id -g)"

#!/usr/bin/env bash
# Build the original-HOD1 browser runtime (berrry-wine + patches) into runtime/dist. #
# The build itself is runtime/berrry/build.sh, which runtime/.gitattributes keeps LF.  #
# Every line here ends in a comment so a CRLF checkout (core.autocrlf=true) still runs. #
# Windows: run from Git Bash, or use scripts/build-runtime.ps1. See docs/RUNTIME.md.   #
exec bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../runtime/berrry/build.sh" "$@" #

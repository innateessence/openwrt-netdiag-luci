#!/bin/sh
set -eu
[ "$2" = check ]
cat "$1/probe.txt"

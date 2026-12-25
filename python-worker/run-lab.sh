#!/bin/sh
set -eu
cd "$(dirname "$0")"
project="wc-python-test-$$"
compose() { docker compose -p "$project" "$@"; }
cleanup() { compose down --volumes --remove-orphans; }
trap cleanup EXIT
compose build worker mock
compose up -d --wait mock
run() {
    echo "Experiment $*"
    compose run --rm --no-deps worker python main.py "$@"
}
compose run --rm --no-deps worker python -m unittest -v
if [ "$#" -gt 0 ]; then
    run "$@"
    exit
fi
run --run heavy --mode full --count 20
run --run overlay,overlay --mode full --count 8
run --run overlay,overlay --mode patch --count 8
run --run flat,flat --mode full --count 10
run --run flat,flat --fault drop --count 4
run --run flat,flat --fault retry --count 4
run --run heavy,heavy --mode full --count 25 --rounds 2
run --run heavy,heavy --count 25 --mode patch --rounds 2

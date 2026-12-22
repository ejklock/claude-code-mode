#!/usr/bin/env bash
# Model-checks the codemode child's lifecycle with TLC.
#
# Usage: scripts/tlc.sh [--mutants]
#
# Without a flag it exports the TLA+ module of the lifecycle view, checks the properties in
# proofs/tla against it and exits 0 only when TLC reports no error. With --mutants it adds one
# forbidden transition to a copy of the module, per mutant, and exits 0 only when each mutant
# violates the property that transition breaks.
#
# Environment: JAVA (java executable, default: java on PATH), XDG_CACHE_HOME (jar cache
# root, default: $HOME/.cache), LIVING_DOCS_BIN (default: living-docs on PATH).
#
# Fail direction: anything not positively verified is a failure. A jar whose digest differs
# from the pinned one never runs; a TLC run that neither reports "No error has been found"
# nor a property violation (parse error, crash) aborts the script, and a mutant that passes
# or breaks a property other than its own fails it.
set -euo pipefail

TLC_VERSION="v1.8.0"
TLC_JAR_SHA256="b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7"
TLC_JAR_URL="https://github.com/tlaplus/tlaplus/releases/download/$TLC_VERSION/tla2tools.jar"

VIEW="architecture/codemode-child-lifecycle"
MODULE="codemode_child_lifecycle"
PROPS_MODULE="CodemodeChildLifecycleProps"
PROPERTIES="EntersRunningOnlyFromSeccomped ConfinesInOrder RefusedNeverRuns EveryRunEnds"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
props_dir="$repo_root/proofs/tla"

# Scratch paths the exit trap removes; empty until created.
work=""
partial=""
JAR=""

cleanup() {
	[[ -z "$work" ]] || rm -rf "$work"
	[[ -z "$partial" ]] || rm -f "$partial"
}

die() {
	echo "tlc.sh: $*" >&2
	exit 1
}

sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print $1}'
	else
		shasum -a 256 "$1" | awk '{print $1}'
	fi
}

verify_digest() {
	local actual
	actual="$(sha256_of "$1")"
	if [[ "$actual" != "$TLC_JAR_SHA256" ]]; then
		die "digest of $1 differs: expected $TLC_JAR_SHA256, got $actual"
	fi
}

# Sets JAR to the verified jar path. The cache gets a jar only after its digest matched: the
# download lands under a temporary name, is checked there and is then renamed, so neither a
# bad download nor a racing call ever leaves an unverified or half-written jar in the cache.
ensure_jar() {
	local dir
	dir="${XDG_CACHE_HOME:-$HOME/.cache}/codemode-tlc/$TLC_VERSION"
	JAR="$dir/tla2tools.jar"
	if [[ ! -f "$JAR" ]]; then
		mkdir -p "$dir"
		partial="$(mktemp "$dir/.tla2tools.XXXXXX")"
		curl -fsSL --max-time 120 -o "$partial" "$TLC_JAR_URL" </dev/null ||
			die "could not download $TLC_JAR_URL"
		verify_digest "$partial"
		mv -f "$partial" "$JAR"
		partial=""
	fi
	verify_digest "$JAR"
}

# Runs TLC on the properties module in $1 with the config $2 and writes the output to $3.
# Prints pass, invariant, violated or error; the exit code alone is not trusted, TLC's own
# verdict line decides. A TypeOK failure is its own verdict, never a property violation.
run_tlc() {
	local dir="$1" config="$2" out="$3" status=0
	(cd "$dir" && "$JAVA" -XX:+UseParallelGC -Djava.io.tmpdir="$work" -cp "$JAR" tlc2.TLC \
		-nowarning -workers 1 -metadir "$dir/states" -config "$config" "$PROPS_MODULE" \
		</dev/null >"$out" 2>&1) || status=$?
	if [[ "$status" -eq 0 ]] && grep -q 'Model checking completed. No error has been found.' "$out"; then
		echo pass
	elif [[ "$status" -eq 12 ]] && grep -Eq '^Error: Invariant .* is violated' "$out"; then
		echo invariant
	elif [[ "$status" -eq 12 || "$status" -eq 13 ]] &&
		grep -Eq '^Error: (Temporal propert|Action propert).*violated' "$out"; then
		echo violated
	else
		echo error
	fi
}

# Copies the generated module and the properties module into the fresh directory $1.
stage_modules() {
	local dir="$1"
	mkdir -p "$dir"
	cp "$work/$MODULE.tla" "$dir/$MODULE.tla"
	cp "$props_dir/$PROPS_MODULE.tla" "$dir/$PROPS_MODULE.tla"
}

check_real_view() {
	local dir="$work/real" out="$work/real.out" verdict
	stage_modules "$dir"
	cp "$props_dir/$PROPS_MODULE.cfg" "$dir/$PROPS_MODULE.cfg"
	verdict="$(run_tlc "$dir" "$PROPS_MODULE.cfg" "$out")"
	if [[ "$verdict" != pass ]]; then
		cat "$out" >&2
		die "TLC did not pass the lifecycle view ($verdict)"
	fi
	grep -E 'No error has been found|distinct states found' "$out"
}

# Writes into $1 a copy of the generated module with one extra transition from state $2 to
# state $3, which the view does not allow.
write_mutated_module() {
	local target="$1" from="$2" to="$3"
	awk -v from="$from" -v to="$to" '
		/^Next == / {
			print "Mutation == state = \"" from "\" /\\ state\047 = \"" to "\"\n"
			$0 = "Next == Mutation \\/ " substr($0, 9)
		}
		{ print }
	' "$work/$MODULE.tla" >"$target"
	if ! grep -q '^Mutation == ' "$target" || ! grep -q '^Next == Mutation ' "$target"; then
		die "could not add the mutation to the generated module"
	fi
}

# check_mutant NAME FROM TO EXPECTED [ALSO]: the transition FROM -> TO must violate the
# property EXPECTED and no property outside EXPECTED and ALSO.
check_mutant() {
	local name="$1" from="$2" to="$3" expected="$4" also="${5:-}"
	local dir="$work/mutant-$name" violated="" prop verdict
	stage_modules "$dir"
	write_mutated_module "$dir/$MODULE.tla" "$from" "$to"
	for prop in $PROPERTIES; do
		printf 'SPECIFICATION Spec\nINVARIANT TypeOK\nPROPERTY %s\n' "$prop" >"$dir/$prop.cfg"
		verdict="$(run_tlc "$dir" "$prop.cfg" "$dir/$prop.out")"
		case "$verdict" in
		violated) violated="$violated $prop" ;;
		pass) ;;
		invariant)
			cat "$dir/$prop.out" >&2
			die "mutant $name ($from -> $to): TypeOK is violated, the mutation leaves the view's states"
			;;
		*)
			cat "$dir/$prop.out" >&2
			die "mutant $name: TLC failed on $prop without a verdict"
			;;
		esac
	done
	case " $violated " in
	*" $expected "*) ;;
	*) die "mutant $name ($from -> $to) passes $expected: violated =${violated:- none}" ;;
	esac
	for prop in $violated; do
		case " $expected $also " in
		*" $prop "*) ;;
		*) die "mutant $name ($from -> $to) also violates $prop: violated =$violated" ;;
		esac
	done
	echo "mutant $name ($from -> $to): violates$violated; expected $expected${also:+, allowed also $also}"
}

check_mutants() {
	local prop
	for prop in $PROPERTIES; do
		grep -q "^PROPERTY $prop\$" "$props_dir/$PROPS_MODULE.cfg" ||
			die "$PROPS_MODULE.cfg does not list PROPERTY $prop"
	done
	check_mutant skip-seccomp landlocked node_running EntersRunningOnlyFromSeccomped
	check_mutant refused-runs refused node_running RefusedNeverRuns EntersRunningOnlyFromSeccomped
	check_mutant run-loops node_running seccomped EveryRunEnds ConfinesInOrder
	check_mutant skip-confinement spawned seccomped ConfinesInOrder
	echo "every mutant fails exactly the property it breaks"
}

main() {
	local mode="${1:-}"
	case "$mode" in
	"" | --mutants) ;;
	*) die "usage: scripts/tlc.sh [--mutants]" ;;
	esac
	[[ $# -le 1 ]] || die "usage: scripts/tlc.sh [--mutants]"

	JAVA="${JAVA:-java}"
	command -v "$JAVA" >/dev/null 2>&1 || die "no java executable: set JAVA to one (JAVA='$JAVA')"
	trap cleanup EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM
	ensure_jar

	work="$(mktemp -d "${TMPDIR:-/tmp}/tlc.XXXXXX")"
	(cd "$repo_root" && "${LIVING_DOCS_BIN:-living-docs}" manage view "$VIEW" --export tla) \
		>"$work/$MODULE.tla" || die "could not export the TLA+ module of $VIEW"

	if [[ -z "$mode" ]]; then
		check_real_view
	else
		check_mutants
	fi
}

main "$@"

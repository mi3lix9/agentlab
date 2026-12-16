#!/bin/bash
# CI's time budgets: a check that runs past its budget is flagged with a warning (never a failure), after its own
# result is shown, so a slow check is visible without blocking CI.
# Each line also goes to the job's summary.
#   budget.sh <seconds> <name> -- <command...>   run a check against its budget
#   budget.sh setup                             the job so far (its setup) against SETUP_BUDGET (30 s); its wait in
#                                               the queue is reported (GH_TOKEN and JOB_ID: the job's check run)
set -uo pipefail
summary() { [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "$1" >>"$GITHUB_STEP_SUMMARY"; echo "$1"; }

if [ "${1:-}" = setup ]; then
  budget=${SETUP_BUDGET:-30}
  now=$(date +%s)  # setup ends here: gh's own first start below (1-3 s off a cold disk) is the budget's, not setup's
  times=$(gh api "repos/${GITHUB_REPOSITORY}/actions/jobs/${JOB_ID}" --jq '[.created_at, .started_at] | @tsv') || {
    echo "budget: cannot read this job's times"; exit 1; }
  read -r created started <<<"$times"
  wait_s=$(($(date -d "$started" +%s) - $(date -d "$created" +%s)))
  setup_s=$((now - $(date -d "$started" +%s)))
  summary "| ${GITHUB_JOB} | wait | ${wait_s} s | ${WAIT_BUDGET:-10} s |"
  summary "| ${GITHUB_JOB} | setup | ${setup_s} s | ${budget} s |"
  [ "$wait_s" -le "${WAIT_BUDGET:-10}" ] || echo "::warning::queued ${wait_s} s, over the ${WAIT_BUDGET:-10} s budget"
  [ "$setup_s" -le "$budget" ] || echo "::warning::setup took ${setup_s} s, over its ${budget} s budget"
  exit 0
fi

budget=$1 name=$2
shift 3  # <seconds> <name> --
start=$(date +%s%N)
"$@"
rc=$?
ms=$((($(date +%s%N) - start) / 1000000))
secs=$(printf '%d.%01d' $((ms / 1000)) $((ms % 1000 / 100)))
summary "| ${GITHUB_JOB:-local} | ${name} | ${secs} s | ${budget} s |"
[ "$ms" -le $((budget * 1000)) ] || echo "::warning::${name} took ${secs} s, over its ${budget} s budget"
exit "$rc"

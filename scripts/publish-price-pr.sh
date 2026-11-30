#!/usr/bin/env bash
# Publishes the weekly price check: one branch (price-watch), one draft pull request, updated in place each week.
# Reads report.md for the pull request body. Writes created=pr|branch|none to GITHUB_OUTPUT.
set -euo pipefail

if [[ ${GITHUB_REF:-} != refs/heads/main ]]; then
  echo "The price check must be collected from main." >&2
  exit 1
fi

git add -A scripts/price-watch.json scripts/price-history.json src/catalog.ts src/verified.ts src/billing.ts src/published.ts \
  README.md docs/reference.md web/src/data web/src/lib/recommend.ts
if git diff --cached --quiet; then
  echo "created=none" >> "$GITHUB_OUTPUT"
  exit 0
fi

today=$(date -u +%F)
if git diff --cached --quiet -- src/catalog.ts; then
  title="Price check $today: pricing pages changed, no catalog edit proposed"
else
  title="Price check $today: proposed catalog price update"
fi

branch=price-watch
git -c user.name="price-watch" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" commit -q -m "$title"
git push --force origin "HEAD:refs/heads/$branch"

open=$(gh pr list --head "$branch" --state open --json number -q '.[0].number')
if [[ -n "$open" ]]; then
  gh pr edit "$open" --title "$title" --body-file report.md
  echo "created=pr" >> "$GITHUB_OUTPUT"
elif gh pr create --draft --head "$branch" --base main --title "$title" --body-file report.md; then
  echo "created=pr" >> "$GITHUB_OUTPUT"
else
  # The repository does not let workflows open pull requests: leave the branch and a link to open one.
  compare="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/compare/main...$branch?expand=1"
  printf '\nThe edit is on branch `%s`. [Open the pull request](%s).\n' "$branch" "$compare" | tee -a report.md >> "$GITHUB_STEP_SUMMARY"
  echo "created=branch" >> "$GITHUB_OUTPUT"
fi

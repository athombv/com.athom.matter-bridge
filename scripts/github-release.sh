#!/usr/bin/env bash
# Run from a full checkout of master. Only PUBLISH=true permits GitHub writes.
set -euo pipefail

fail() {
  echo "$1" >&2
  exit 1
}

app=com.athom.matter-bridge
case "$CHANNEL" in
  test) state='test' ;;
  stable) state=live ;;
  *) fail 'Choose test or stable.' ;;
esac
[[ "$BUILD" =~ ^[1-9][0-9]*$ ]] || fail 'Expected a Homey build number.'
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail 'Supply the full upload commit SHA.'
git merge-base --is-ancestor "$COMMIT" origin/master || fail 'Commit is not on master.'

store=$(curl --fail --silent --show-error --retry 2 "https://apps-api.athom.com/api/v1/app/$app")
store_build=$(jq -e --arg state "$state" --argjson id "$BUILD" '
  .[$state + "Build"] | select(.id == $id and .state == $state)
' <<< "$store") || fail "Build $BUILD is not on the $CHANNEL channel."
version=$(jq -er '.version' <<< "$store_build")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Unexpected Store version.'
tag="v$version"
changed_at=$(jq -er '.stateChangedAt' <<< "$store_build")
published=$(date -d "$changed_at" +%s)
[[ $(git show -s --format=%ct "$COMMIT") -le $published ]] || fail 'Commit postdates the Store build.'

for manifest in .homeycompose/app.json app.json; do
  git show "$COMMIT:$manifest" | jq -e --arg app "$app" --arg version "$version" \
    '.id == $app and .version == $version' >/dev/null || fail "Store mismatch in $manifest."
done
notes=$(git show "$COMMIT:.homeychangelog.json" | jq -er --arg version "$version" '.[$version].en')
[[ -n "$notes" && "$notes" == "$(jq -er '.changelog.en' <<< "$store_build")" ]] || fail 'Store changelog mismatch.'

ref="refs/tags/$tag"
if git show-ref --verify --quiet "$ref"; then
  [[ $(git rev-parse "$ref^{commit}") == "$COMMIT" ]] || fail "$tag points to a different commit."
fi

release=$(gh api --paginate 'repos/{owner}/{repo}/releases?per_page=100' \
  --jq ".[] | select(.tag_name == \"$tag\")")
marker="Homey build $BUILD"
if [[ ${PUBLISH:-false} != true ]]; then
  echo 'Preview only. No changes will be made.'
fi
echo "### $tag · $marker · $CHANNEL"
echo "Source commit \`$COMMIT\`"
if [[ -n "$release" ]]; then
  git show-ref --verify --quiet "$ref" || fail 'Existing release has no matching tag in the checkout.'
  jq -e --arg marker "$marker" '
    .draft == false and (.body | split("\n") | index($marker) != null)
  ' <<< "$release" >/dev/null || fail 'Existing release is a draft or has a different build.'

  if [[ $(jq -r '.prerelease' <<< "$release") == false ]]; then
    [[ "$CHANNEL" == stable ]] || fail 'Refusing to downgrade a stable release.'
    echo 'Already released as stable.'
  elif [[ "$CHANNEL" == test ]]; then
    echo 'Already published as a prerelease.'
  else
    echo 'Promote the existing prerelease to Latest without changing the tag or notes.'
    if [[ ${PUBLISH:-false} == true ]]; then
      gh release edit "$tag" --prerelease=false --latest
    fi
  fi
  exit 0
fi

url="https://homey.app/en-us/app/$app/"
body="$notes

$marker

[Stable channel]($url) · [Test channel](${url}test/)"
flags=(--latest)
if [[ "$CHANNEL" == test ]]; then
  flags=(--prerelease --latest=false)
fi
printf 'Create a GitHub release with %s\n\n%s\n' "${flags[*]}" "$body"
if [[ ${PUBLISH:-false} == true ]]; then
  # Creating a ref fails on a concurrent tag creation. Never move an existing tag.
  if ! git show-ref --verify --quiet "$ref"; then
    gh api --method POST 'repos/{owner}/{repo}/git/refs' -f ref="$ref" -f sha="$COMMIT" --silent
  fi
  gh release create "$tag" --verify-tag --title "$tag" "${flags[@]}" --notes-file - <<< "$body"
fi

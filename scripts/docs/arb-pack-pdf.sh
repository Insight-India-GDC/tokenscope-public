#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
app="${ARB_PACK_APP:?set ARB_PACK_APP to the app name}"
wiki="${ARB_PACK_WIKI:-$root/docs/wiki}"
date_iso="$(date +%Y-%m-%d)"
sha="$(git -C "$wiki" rev-parse --short HEAD 2>/dev/null || echo unversioned)"
out="${1:-$root/tmp/arb-pack-$date_iso.pdf}"

pages=(ARB-Submission)
export ARB_PACK_WIKI_URL="${ARB_PACK_WIKI_URL:?set ARB_PACK_WIKI_URL to the published wiki, ending in /}"
sub="$(basename "$wiki")"
export ARB_PACK_WIKI_PREFIX="${ARB_PACK_WIKI_PREFIX-$([[ "$sub" == wiki ]] || echo "$sub-")}"
if [[ -n "${ARB_PACK_PAGE_LIST:-}" ]]; then read -r -a pages <<<"$ARB_PACK_PAGE_LIST"; fi

for p in "${pages[@]}"; do
  [[ -f "$wiki/$p.md" ]] || { echo "Missing page: $wiki/$p.md" >&2; exit 1; }
done
if [[ -n "$(git -C "$wiki" status --porcelain -- . 2>/dev/null)" ]]; then
  echo "Warning: uncommitted changes in $wiki; the pack is stamped $sha but includes them" >&2
fi

command -v pandoc >/dev/null || { echo "pandoc not found" >&2; exit 1; }
chrome="${CHROME:-$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)}"
[[ -n "$chrome" ]] || { echo "No Chrome or Chromium found; set CHROME" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cat >"$work/links.lua" <<'LUA'
local in_pack = {}
for p in (os.getenv("ARB_PACK_PAGES") or ""):gmatch("%S+") do in_pack[p] = true end
local function anchor(page, frag)
  if frag == "" then return "#page-" .. page end
  return "#" .. page .. "--" .. frag
end
-- GitHub's heading slug, counted per page (pandoc's own ids are counted across the
-- whole pack, so a repeated heading on a later page would get the wrong suffix).
local seen = {}
local function slug(page, h)
  local s = pandoc.utils.stringify(h.content):lower():gsub("[^%w%s_%-]", ""):gsub("%s", "-")
  local key = page .. "\0" .. s
  local n = seen[key]
  seen[key] = (n or -1) + 1
  if n then s = s .. "-" .. (n + 1) end
  return s
end
local function on_page(cur)
  return {
    Header = function(h)
      if cur then h.identifier = cur .. "--" .. slug(cur, h) end
      return h
    end,
    RawInline = function(r)
      if cur and r.format == "html" then
        r.text = r.text:gsub('(%s)id="([^"]+)"', function(sp, id) return sp .. 'id="' .. cur .. "--" .. id .. '"' end)
      end
      return r
    end,
    Link = function(el)
      local t = el.target
      if t:match("^https?:") or t:match("^mailto:") then return el end
      local page, frag = t:match("^([^#]*)%.md#?(.*)$")
      if page then
        local name = page:gsub("^.*/", "")
        if in_pack[name] then
          el.target = anchor(name, frag)
          return el
        end
        local dir = page:match("([^/]+)/[^/]*$")
        local prefix = dir and dir ~= ".." and (dir .. "-") or os.getenv("ARB_PACK_WIKI_PREFIX") or ""
        el.target = (os.getenv("ARB_PACK_WIKI_URL") or "") .. prefix .. name .. (frag ~= "" and ("#" .. frag) or "")
        return el
      end
      local same = t:match("^#(.+)$")
      if same then
        if cur then el.target = anchor(cur, same) end
        return el
      end
      return el.content
    end,
  }
end
function Pandoc(doc)
  local cur = nil
  local out = {}
  for _, b in ipairs(doc.blocks) do
    if b.t == "RawBlock" then
      local id = b.text:match('id="page%-([^"]+)"')
      if id then cur = id end
    end
    -- walk the block inside a list so a top-level Header is visited too
    for _, w in ipairs(pandoc.Blocks({ b }):walk(on_page(cur))) do out[#out + 1] = w end
  end
  doc.blocks = out
  return doc
end
LUA

export ARB_PACK_PAGES="${pages[*]}"
toc=""; (( ${#pages[@]} > 1 )) && toc="--toc --toc-depth=1"
{
  printf '%s\n' "---" "title: \"${app//\"/}: ARB briefing\"" "subtitle: \"$date_iso, commit $sha. The detail is in the ${app//\"/} wiki; links open it.\"" "---"
  for p in "${pages[@]}"; do
    printf '\n\n<div class="page" id="page-%s"></div>\n\n' "$p"
    cat "$wiki/$p.md"
  done
} >"$work/pack.md"

cat >"$work/pack.css" <<'CSS'
@page { size: A4; margin: 16mm 14mm; }
body { font: 10pt/1.45 "Segoe UI", "Helvetica Neue", Arial, sans-serif; color: #1a1a1a; max-width: none; }
h1 { font-size: 20pt; margin-top: 0; }
.page { page-break-before: always; }
header#title-block-header + .page, nav + .page { page-break-before: auto; }
header#title-block-header .title { font-size: 13pt; color: #555; }
h2 { font-size: 14pt; margin-top: 1.4em; break-after: avoid; page-break-after: avoid; }
h2 + p:has(img), p:has(img) { break-inside: avoid; break-before: avoid; }
img { max-height: 120mm; }
h3 { font-size: 11.5pt; }
table { border-collapse: collapse; width: 100%; font-size: 8.5pt; margin: .8em 0; page-break-inside: auto; }
th, td { border: 1px solid #ccc; padding: 3px 5px; vertical-align: top; text-align: left; }
th { background: #f2f2f2; }
tr { page-break-inside: avoid; }
code { font-size: 8.5pt; background: #f5f5f5; padding: 0 2px; }
pre { font-size: 8pt; background: #f5f5f5; padding: 6px; white-space: pre-wrap; }
img { max-width: 100%; }
a { color: #0b5394; text-decoration: none; }
header#title-block-header { margin-bottom: 2em; }
CSS

(cd "$wiki" && pandoc "$work/pack.md" --from gfm+yaml_metadata_block --to html5 --standalone \
  --lua-filter "$work/links.lua" $toc --self-contained \
  --css "$work/pack.css" --metadata title="$app: ARB briefing" -o "$work/pack.html")

mkdir -p "$(dirname "$out")"
rm -f "$out"
# why(security): Chrome cannot sandbox inside the dev container; it renders only our own wiki page.
"$chrome" --headless --disable-gpu --no-sandbox --no-pdf-header-footer \
  --print-to-pdf="$out" "file://$work/pack.html" >"$work/chrome.log" 2>&1 || true
[[ -s "$out" ]] || { echo "Chrome wrote no PDF:" >&2; tail -20 "$work/chrome.log" >&2; exit 1; }
echo "$out"

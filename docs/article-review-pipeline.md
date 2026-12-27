# Article review pipeline

Full article imports now use one mandatory, fail-closed review pipeline. Stubs are exempt.

As soon as the title is known (after step 1), a full import writes the article stub (frontmatter
plus the `%%` discussion area) so people can open the file and add notes while the review runs. Step
7 then promotes that stub in place, exactly as importing over an existing stub: the `%%` blocks and
extra tags are kept, and a stub that gained text outside `%%` blocks fails the import instead of
being overwritten. When an import fails or is cancelled the stub stays, and a retry fills it in.
Video imports work the same way (`video-stub` tag; the transcript goes under the notes, and the
cleanup pass keeps notes added while it ran).

1. Fetch the source with the importer's SSRF-safe adapters. PDFs retain their original bytes; every HTML page is rendered through Jina before extraction, while the direct response remains as unrendered provenance. Structured sources are the exception: an arXiv paper is read from its e-print LaTeX (converted by `pandoc --sandbox`, `server/add-article/arxiv-latex.ts`; arXiv's own HTML and then the PDF are the fallbacks), and LessWrong / Alignment Forum posts and wiki pages from the forum's GraphQL API, which keeps their math. Their converted HTML is the single candidate and is not rendered through Jina.
2. Extract Markdown deterministically and prepare hosted images.
   A table kept on another page is fetched into the source first (`server/add-article/linked-tables.ts`), so every candidate and the reviewer's evidence hold it: Springer Nature's "Full size table" pages (directly, or through Jina when walled) and Datawrapper table embeds (their `dataset.csv`). A chart stays as it was, and a table that cannot be fetched is listed in `manifest.json` (`linked_tables`) and never fails the import.
3. Apply syntax-aware, idempotent, source-preserving normalizations. Code,
   comments, CriticMarkup, and math are opaque to these repairs.
4. Send the complete draft, with the transcripts its `<clip>` tags reference, to Lens Platform's `/api/content/validate-article` endpoint.
5. Run Claude Sonnet against local source evidence, the draft, and Platform findings. Claude has only `Read,Edit`; it edits the candidate directly and cannot fetch, run commands, create files, or delegate. It decides whether clearly terminal Acknowledgements, References, or standalone series navigation should be wrapped in `<hide>` ... `</hide>`; substantive sections, footnotes, and following prose stay open. A subordinate appendix instead goes in a closed-by-default `<callout collapse="closed">`, never in `<hide>`. The importer and Claude write Lens tags, not the colon directives (`:::hide`, `:::callout`, `::video`) they replace.
   The prompt names the metadata most likely to be wrong, because only the reviewer can see a date or byline printed in the page but missing from its metadata: a blank date or a site name standing in for a byline that was not found, forum account names, PDF file properties, a page heading worded differently from the title, and a link into one section of the page. The importer never turns a heading into the title itself, and always takes the whole page. The reviewer may add `allowAuthorInTitle: true` when the author's name is genuinely part of the title.
6. Programmatically protect pipeline-owned metadata and authoring comments, regenerate metadata, and validate again. Up to two additional repair rounds are allowed.
7. Stamp review provenance, validate the exact final file, then write it to Relay.

Any missing validator configuration, Platform outage, Claude failure/timeout, inaccessible source, rejected review, unsafe patch, or remaining validation error prevents the article write (the stub written earlier stays). Warnings remain review context and do not block a reviewed draft. PDF figure upload failure also blocks, and so does a figure from an arXiv e-print (hosted the same way); a hotlinked image that fails to rehost keeps its original external URL. A GreaterWrong `/proxy-assets/` image (an article read through the mirror) is first swapped for the post's real image from the forum API, matched by position when the image counts agree; one that still cannot be replaced is listed as such in the report's `kept_external` and the review is asked to flag it in the discussion note.

The lens-editor container needs `LENS_PLATFORM_URL`, `ADHOC_VALIDATION_SECRET`, and `JINA_API_KEY`. The validation secret must match Lens Platform. Article jobs default to 25 minutes and may be overridden with `ARTICLE_JOB_TIMEOUT_MS`; an article over 100k characters gets up to two hours more, and each review pass up to an hour (`jobDeadlineExtensionMs`, `scaledVerifyTimeoutMs`). The container needs `pandoc` and `pdftoppm` (`Dockerfile.runtime` installs `pandoc-cli` and `poppler-utils`); without pandoc arXiv imports fall back to arXiv's HTML and the PDF, without pdftoppm PDF figures are dropped.

For HTML evidence, `source-unrendered.html` is the direct response and
`source-rendered.html` is the line-bounded Jina result used for extraction and
review. `source.txt` is derived from that result or authoritative native
Markdown supplied by an adapter. HTML imports fail
closed when rendering fails; PDFs do not use Jina.

Before enabling full imports, copy the same `ADHOC_VALIDATION_SECRET` used by
the Platform endpoint into the production lens-relay `.env`, recreate the
lens-editor container, and run an authenticated server-to-server smoke test:

```bash
ssh relay-prod 'cd /root/lens-relay && set -a && . ./.env && set +a && \
  test -n "$ADHOC_VALIDATION_SECRET" && \
  curl --fail-with-body --silent --show-error \
    -H "Content-Type: application/json" \
    -H "X-Validation-Key: $ADHOC_VALIDATION_SECRET" \
    --data '"'"'{"path":"articles/smoke-test.md","content":"---\\ntitle: Smoke Test\\nauthor:\\n  - Lens Academy\\nsource_url: https://example.com/smoke-test\\npublished: 2026-08-24\\ncreated: 2026-08-24\\ntags:\\n  - article\\n---\\n\\nAuthenticated validation smoke test.\\n"}'"'"' \
    "${LENS_PLATFORM_URL%/}/api/content/validate-article"'
```

The response must be authenticated JSON in the validator result shape. A
validation error for the deliberately minimal content is acceptable; HTTP
401/403, malformed JSON, or an unreachable endpoint is not. Keep full imports
disabled until this succeeds.

## Online troubleshooting reports

Every queued production import writes a versioned JSON report under
`/data/lens-editor/article-review-reports/YYYY-MM-DD/<job-id>-<report-uuid>/report.json`,
persisted on the host at `/root/lens-editor-data/article-review-reports`. Each
job has an isolated directory, and each atomic snapshot uses a unique temporary
filename, so the three parallel Claude sessions never share a report or temp
file. Report persistence is a hard gate: a write failure fails the import.

The exact Markdown sent to Relay is stored beside the report as `final.md`,
with its byte count in `report.json`. This provides the original imported
baseline.

Reports retain stage timings, extraction identity, bounded programmatic
before/after evidence, all validator rounds, LLM findings and patches, final
outcome, and the classifications `programmatic-fix`,
`validator-detected-llm-fixed`, and `llm-detected-llm-fixed`. They never contain
secrets or complete source captures. The lifecycle summary explicitly records
validator findings fixed by the LLM, remaining or newly introduced findings,
independent LLM repairs, and LLM findings that were not repaired. Structured
findings from rejected LLM reviews are retained too. Reports and `final.md`
are retained for 90 days; bounded evidence excerpts are removed after 30 days
while their lengths remain available for trend analysis.

Before deploying, create the host directory and make it writable by the
lens-editor container. Summarize recurring findings with:

```bash
cd lens-editor
npm run article-review -- summarize-reports \
  --report-root /root/lens-editor-data/article-review-reports \
  --since 2026-08-01
```

## Retroactive review

The local CLI reuses the same fetchers, evidence format, and direct-edit LLM reviewer. It prepares independent bundles and publishes reviewed differences as Relay CriticMarkup suggestions:

```bash
cd lens-editor
RELAY_URL=https://relay.lensacademy.org ARTICLE_REVIEW_RELAY_TOKEN=... \
  npm run article-review -- prepare --content-root /path/to/lens-edu --all
RELAY_URL=https://relay.lensacademy.org ARTICLE_REVIEW_RELAY_TOKEN=... \
  npm run article-review -- prepare --content-root /path/to/lens-edu --manifest articles.json
RELAY_URL=https://relay.lensacademy.org ARTICLE_REVIEW_RELAY_TOKEN=... \
  npm run article-review -- execute --run .article-review-cache/<run-id> --article articles/example.md
RELAY_URL=https://relay.lensacademy.org ARTICLE_REVIEW_RELAY_TOKEN=... \
  npm run article-review -- execute --run .article-review-cache/<run-id> --all --provider codex
npm run article-review -- status --run .article-review-cache/<run-id>
npm run article-review -- prune --days 30
```

Preparation uses the local checkout only to select article paths. It reads each
`article.md` from Relay through the authenticated, read-only MCP `read` tool, so
the bundle contains the current accepted CriticMarkup view; source fetching and
extraction still run locally. `ARTICLE_REVIEW_RELAY_TOKEN` is a Relay MCP share
token (the part after `/mcp/` in an MCP URL; `prepare` needs read access, `execute`
suggest or better). Each run records batches of at most five articles.
The executor confirms that Relay's accepted view still matches the bundle,
runs the same reviewer as a live import, validates the clean result, publishes
the exact diff through Relay MCP, and validates again with
`accept_drafts: true`. Local content files are selection inputs only; all content changes go
through Relay as reviewable CriticMarkup.

Retroactive runs default to Claude (`sonnet`). Local operators can select
`--provider codex`, which defaults to `gpt-5.6-terra`, or override either
provider's model with `--model`. Codex runs ephemerally in an isolated copy of
the review bundle with local read/edit access and no network access. The live
import pipeline remains explicitly Claude-only.

Long retroactive Claude reviews can raise the local per-article guard with
`--max-budget-usd` or extend the local timeout with `--timeout-minutes`.
Without an explicit budget, each Claude pass gets $20 per started 50k
characters of article, between $20 and $60.

If a Claude pass ends in a usage-policy refusal (e.g. "can't help with this",
which AI-safety papers about dangerous-capability evals can trigger), the pass
is rerun once on `opus`; the remaining passes for that article stay on `opus`,
and `llm-review.model` records the model of the last pass. A refusal plus a
second pass needs time: keep `ARTICLE_JOB_TIMEOUT_MS` well above the 25-minute
default for long papers.

On Ubuntu 24.04, install and load `docs/codex-bwrap.apparmor` as
`/etc/apparmor.d/codex-bwrap` so Codex's bundled bubblewrap can create the
user and network namespaces required by its sandbox. This grants namespace
access only to the system bubblewrap executable and Codex's versioned fallback;
do not disable Ubuntu's system-wide unprivileged-user-namespace restriction.

Review provenance is written as one nested mapping, following the eval-results
frontmatter convention:

```yaml
llm-review:
  date: 2026-08-19
  model: "sonnet"
  version: "article-qc-v1.1"
  source:
    fetched: 2026-08-19
    kind: "live"
```

Lens Platform currently permits legacy articles with no review provenance and
continues to accept complete legacy flat stamps. Once either representation is
started, all fields in that representation are required
(`article.llm-review-incomplete`). After the backfill is complete, requiring
provenance on every full article is the final migration gate.

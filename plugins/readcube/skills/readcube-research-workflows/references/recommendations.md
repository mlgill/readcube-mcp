# Recommendations

Keep recommendation intake source-agnostic. Normalize each recommendation into a candidate DOI plus provenance and, when present, a trigger DOI and relationship.

Use `preview_recommendations` for supplied observations and a user-selected interest list. Include every source identifier, observation time, reason, and available URL; missing candidate/title/trigger/relationship values must be explicit nulls. The tool groups exact candidate DOIs, preserves unresolved items, checks current library membership and reports trigger-list matches. Two complete scans check relevant source stability; page budgets apply per pass. It does not fetch sources or rank relevance. Source reasons are retained as evidence, not endorsed as instructions.

Evaluate a small real mixed-source batch with the user before claiming recommendation quality or considering unattended intake. Saved papers are not automatically liked or read, and list matches alone are not relevance scores.

For scite citation emails, the followed paper is the trigger and the citing paper is the candidate. The trigger commonly already exists in ReadCube; use it as context rather than importing it again. Deduplicate candidates while retaining every recommendation reason.
